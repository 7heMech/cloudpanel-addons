// Entry point for the Git addon's manager service.
//
// The manager router strips the /addons/git prefix before dispatching here, so
// a request for /addons/git/api/... arrives as /api/... .

import { errorMessage } from "../../../lib/errors";
import {
  actionReply, authContext, decodedDomain, guardMutation, jsonResponse, readBody, readMutation, UNCOMPRESSED, validateDomain,
  type RequestAuth,
} from "../../../lib/app-http";
import { jobApiRoute } from "../../../lib/job-stream";
import { createSitePages, type SitePage } from "../../../lib/site-pages";
import { fleetView, fragment, layout, siteView } from "./views";
import { gitService, type GitSettings } from "./service";

/** The page shows the webhook URL beside commit messages and deployment output, which whoever can push chooses. */
async function sitePage(domain: string, canWrite: boolean): Promise<SitePage> {
  const page = await gitService.site(domain);
  const record = page.site.lastJob ? await gitService.getJob(page.site.lastJob.id) : null;
  const log = record?.ok && record.data ? record.data.log : "";
  return {
    title: `Git: ${domain}`, content: siteView(page.site, log, { canWrite }), context: page.context,
    ...(canWrite && page.site.config?.webhook ? { headers: UNCOMPRESSED } : {}),
  };
}

/** The change has landed even when its view cannot be drawn; the page then asks for the view again. */
async function change(domain: string, result: { ok: boolean }, canWrite: boolean): Promise<Response> {
  if (!result.ok) return jsonResponse(result, 400);
  const page = await sitePage(domain, canWrite).catch(() => null);
  return jsonResponse(page ? { ...result, html: page.content } : result, { headers: UNCOMPRESSED });
}

function settingsFrom(body: Record<string, unknown>): GitSettings | string {
  const fields: Record<string, string> = {};
  for (const key of ["remote", "branch", "directory", "postDeploy"]) {
    const value = body[key];
    if (value === undefined || value === null) fields[key] = "";
    else if (typeof value === "string") fields[key] = value;
    else return "every setting must be a string";
  }
  if (!fields.remote!.trim()) return "enter the repository URL";
  if (!fields.branch!.trim()) return "enter the branch to deploy";
  return fields as unknown as GitSettings;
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

const sitePages = createSitePages({
  addon: "git",
  title: "Git Deploy",
  layout,
  fragment,
  overview: async () => fleetView(await gitService.listSites()),
  site: (domain, { canWrite }) => sitePage(domain, canWrite),
});

export async function handle(
  req: Request,
  path: string,
  updateNotice?: { current: string; latest: string } | null,
  _server?: unknown,
  auth?: RequestAuth | null,
): Promise<Response> {
  const method = req.method;
  const url = new URL(req.url);
  const { admin, canWrite } = authContext(auth ?? null);

  // What a job page polls while the manager restarts (JOB_WATCH_JS).
  if (path === "/health") return jsonResponse({ ok: true, service: "git-manager" });

  const page = await sitePages({ req, path, method, url, auth: auth ?? null, updateNotice: updateNotice ?? null, server: null });
  if (page) return page;

  if (method === "GET" && path === "/api/view") {
    const selected = url.searchParams.get("domain");
    if (selected === null && !admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const domain = selected === null ? null : validateDomain(selected);
    if (selected !== null && !domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
    try {
      if (!domain) return jsonResponse({ ok: true, html: fleetView(await gitService.listSites()) });
      const page = await sitePage(domain, canWrite);
      return jsonResponse({ ok: true, html: page.content }, { headers: page.headers });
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

  // What the fleet view asks while deployments run.
  if (method === "GET" && path === "/api/jobs") {
    if (!admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    try {
      const jobs = await gitService.listJobs();
      return jsonResponse({ ok: true, jobs: jobs.map(({ id, domain, state, step, error }) => ({ id, domain, state, step, error })) });
    } catch (error) {
      return jsonResponse({ ok: false, error: errorMessage(error) }, 500);
    }
  }

  const jobApi = await jobApiRoute({
    req, path, method, addon: "git",
    getJob: (id) => gitService.getJob(id),
    watchJob: (id, handlers) => gitService.watchJob(id, handlers),
  });
  if (jobApi) return jobApi;

  const siteRoute = path.match(/^\/api\/sites\/([^/]+)\/(config|key|webhook)$/);
  if (siteRoute) {
    if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, 403);
    const denied = guardMutation(req);
    if (denied) return denied;
    const domain = decodedDomain(siteRoute[1]!);
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);

    if (siteRoute[2] === "config" && method === "PUT") {
      const body = await readBody(req, 8 * 1024);
      if (body instanceof Response) return body;
      const settings = settingsFrom(body);
      if (typeof settings === "string") return jsonResponse({ ok: false, error: settings }, 400);
      return change(domain, await gitService.configure(domain, settings), canWrite);
    }
    if (siteRoute[2] === "config" && method === "DELETE") return change(domain, await gitService.forget(domain), canWrite);
    // A mode, not an action: POST mints the URL, DELETE invalidates it, and
    // `replace` is what Rotate sends. The key works the same way.
    if (siteRoute[2] === "webhook" && method === "DELETE") return change(domain, await gitService.setWebhook(domain, false), canWrite);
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
      return actionReply(await gitService.deploy(domain));
    } catch (error) {
      const message = errorMessage(error);
      console.error("[git] deployment request failed:", message);
      return jsonResponse({ ok: false, error: message }, 500);
    }
  }

  return jsonResponse({ ok: false, error: "not found" }, 404);
}
