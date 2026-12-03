// Entry point for the Git addon's manager service.
//
// The manager router strips the /addons/git prefix before dispatching here, so
// a request for /addons/git/api/... arrives as /api/... .

import { errorMessage } from "../../../lib/errors";
import {
  errorBlock, guardMutation, validateDomain, htmlResponse, jsonResponse, newCsrfToken, redirectResponse, safeDecodePathSegment, readBody, readMutation,
} from "../../../lib/app-http";
import { jobApiRoute } from "../../../lib/job-stream";
import { embedLandingUrl } from "../../../lib/shadow-embed";
import { visibleAddonTabSlugs } from "../../../lib/delegated-access";
import { fleetView, fragment, layout, siteView } from "./views";
import { gitService, type GitSettings } from "./service";

async function sitePage(
  domain: string,
  canWrite: boolean,
): Promise<{ title: string; content: string; context: Awaited<ReturnType<typeof gitService.site>>["context"] }> {
  const page = await gitService.site(domain);
  let log = "";
  if (page.site.lastJob) {
    const record = await gitService.getJob(page.site.lastJob.id);
    if (record.ok && record.data) log = record.data.log;
  }
  return { title: `Git — ${domain}`, content: siteView(page.site, log, { canWrite }), context: page.context };
}

/** The change has landed even when its view cannot be drawn; the page then asks for the view again. */
async function change(domain: string, result: { ok: boolean }, canWrite: boolean): Promise<Response> {
  if (!result.ok) return jsonResponse(result, 400);
  const html = await sitePage(domain, canWrite).then((page) => page.content, () => undefined);
  return jsonResponse(html === undefined ? result : { ...result, html });
}

function settingsFrom(body: Record<string, unknown>): GitSettings | string {
  const text = (field: string): string | null => {
    const value = body[field];
    if (value === undefined || value === null) return "";
    return typeof value === "string" ? value : null;
  };
  const remote = text("remote");
  const branch = text("branch");
  const directory = text("directory");
  const postDeploy = text("postDeploy");
  if (remote === null || branch === null || directory === null || postDeploy === null) {
    return "every setting must be a string";
  }
  if (!remote.trim()) return "enter the repository URL";
  if (!branch.trim()) return "enter the branch to deploy";
  return { remote, branch, directory, postDeploy };
}

/** The one flag the deploy key and the webhook URL both take: mint a new one. */
async function readReplaceFlag(req: Request): Promise<boolean | Response> {
  const body = await readBody(req, 1024);
  if (body instanceof Response) return body;
  if (body.replace !== undefined && typeof body.replace !== "boolean") {
    return jsonResponse({ ok: false, error: "replace must be a boolean" }, 400);
  }
  return body.replace === true;
}

export async function handle(
  req: Request,
  path: string,
  updateNotice?: { current: string; latest: string } | null,
  _server?: unknown,
  auth?: { user: string; roles: string[]; accessLevel?: "read" | "write" } | null,
): Promise<Response> {
  const method = req.method;
  const url = new URL(req.url);
  const admin = auth === undefined ? true : Boolean(auth?.roles.includes("ROLE_ADMIN"));
  const canWrite = admin || auth?.accessLevel === "write";
  // The reproduced strip draws only the site tabs this user can reach.
  const slugs = visibleAddonTabSlugs(auth?.roles, auth?.user);
  const tabs = slugs ? { addonSlugs: slugs } : {};

  // What a job page polls while the manager restarts (JOB_WATCH_JS).
  if (path === "/health") return jsonResponse({ ok: true, service: "git-manager" });

  if (method === "GET" && path === "/") {
    const csrf = newCsrfToken();
    const selected = url.searchParams.get("domain");
    if (!selected && !admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    // A site-scoped page belongs to the panel's site page. Send a direct visit
    // there and let the injected loader pull this page into it; ?embed=0 keeps
    // the standalone page.
    if (selected && url.searchParams.get("embed") !== "0") {
      const target = validateDomain(selected);
      if (target) return redirectResponse(embedLandingUrl(target, "git"));
    }
    try {
      if (!selected) return htmlResponse(layout("Git Deploy", fleetView(await gitService.listSites()), updateNotice, undefined, admin), { csrf });
      const domain = validateDomain(selected);
      if (!domain) return htmlResponse(layout("Invalid site", errorBlock("That is not a valid hostname."), updateNotice, undefined, admin), { status: 400, csrf });
      const page = await sitePage(domain, canWrite);
      return htmlResponse(layout(page.title, page.content, updateNotice, { ...page.context, ...tabs }, admin), { csrf });
    } catch (error) {
      const message = errorMessage(error);
      const status = /not one of yours|access denied/i.test(message) ? 403 : /not found/i.test(message) ? 404 : 500;
      return htmlResponse(layout("Git Deploy", errorBlock(error), updateNotice, undefined, admin), { status, csrf });
    }
  }

  // The same page as GET /?domain=, without a document around it, for the
  // loader injected into CloudPanel's site pages.
  if (method === "GET" && path === "/fragment") {
    const csrf = newCsrfToken();
    const domain = validateDomain(url.searchParams.get("domain") ?? "");
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
    try {
      const page = await sitePage(domain, canWrite);
      return jsonResponse(fragment(page.title, page.content), { csrf });
    } catch (error) {
      const message = errorMessage(error);
      const status = /not one of yours|access denied/i.test(message) ? 403 : /not found/i.test(message) ? 404 : 500;
      return jsonResponse({ ok: false, error: message }, status);
    }
  }

  if (method === "GET" && path === "/api/view") {
    const selected = url.searchParams.get("domain");
    if (selected === null && !admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const domain = selected === null ? null : validateDomain(selected);
    if (selected !== null && !domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
    try {
      const content = domain ? (await sitePage(domain, canWrite)).content : fleetView(await gitService.listSites());
      return jsonResponse({ ok: true, html: content });
    } catch (error) {
      const message = errorMessage(error);
      return jsonResponse({ ok: false, error: message }, /not one of yours|access denied/i.test(message) ? 403 : 500);
    }
  }

  // Read by the link injected into CloudPanel's own site list: Twig cannot see
  // which sites this addon deploys, so the rows ask.
  if (method === "GET" && path === "/api/sites") {
    try {
      return jsonResponse({ ok: true, domains: await gitService.configuredDomains() });
    } catch (error) {
      return jsonResponse({ ok: false, error: errorMessage(error) }, 500);
    }
  }

  const jobApi = await jobApiRoute({
    req,
    path,
    method,
    addon: "git",
    getJob: (id) => gitService.getJob(id),
    watchJob: (id, handlers) => gitService.watchJob(id, handlers),
  });
  if (jobApi) return jobApi;

  const siteRoute = path.match(/^\/api\/sites\/([^/]+)\/(config|key|webhook)$/);
  if (siteRoute) {
    if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, 403);
    const denied = guardMutation(req);
    if (denied) return denied;
    const decoded = safeDecodePathSegment(siteRoute[1]!);
    const domain = decoded === null ? null : validateDomain(decoded);
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);

    if (siteRoute[2] === "config" && method === "PUT") {
      const body = await readBody(req, 8 * 1024);
      if (body instanceof Response) return body;
      const settings = settingsFrom(body);
      if (typeof settings === "string") return jsonResponse({ ok: false, error: settings }, 400);
      const result = await gitService.configure(domain, settings);
      return change(domain, result, canWrite);
    }
    if (siteRoute[2] === "config" && method === "DELETE") {
      const result = await gitService.forget(domain);
      return change(domain, result, canWrite);
    }
    // A mode, not an action: POST mints the URL, DELETE invalidates it, and
    // `replace` is what Rotate sends. The key works the same way.
    if (siteRoute[2] === "webhook" && method === "DELETE") {
      const result = await gitService.setWebhook(domain, false);
      return change(domain, result, canWrite);
    }
    if ((siteRoute[2] === "webhook" || siteRoute[2] === "key") && method === "POST") {
      const replace = await readReplaceFlag(req);
      if (replace instanceof Response) return replace;
      const result = siteRoute[2] === "webhook"
        ? await gitService.setWebhook(domain, true, replace)
        : await gitService.generateKey(domain, replace);
      return change(domain, result, canWrite);
    }
    return jsonResponse({ ok: false, error: "method not allowed" }, 405);
  }

  if (path === "/api/deployments") {
    if (method !== "POST") return jsonResponse({ ok: false, error: "method not allowed" }, 405);
    if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, 403);
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    const domain = validateDomain(body.domain);
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
    try {
      const result = await gitService.deploy(domain);
      return jsonResponse(result, result.ok ? 200 : 400);
    } catch (error) {
      const message = errorMessage(error);
      console.error("[git] deployment request failed:", message);
      return jsonResponse({ ok: false, error: message }, 500);
    }
  }

  return jsonResponse({ ok: false, error: "not found" }, 404);
}
