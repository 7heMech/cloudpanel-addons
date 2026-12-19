import { errorMessage } from "../../../lib/errors";
import {
  actionReply, authContext, clientIp, contentSecurityPolicy, decodedDomain, errorBlock, guardMutation, htmlResponse,
  jsonResponse, newCsrfToken, policyResponse, readBody, readMutation, siteErrorStatus, validateDomain, type RequestAuth,
} from "../../../lib/app-http";
import { fleetView, fragment, layout, siteView } from "./views";
import { embedRedirect } from "../../../lib/shadow-embed";
import ACE_MODE_HTML from "./ace-mode-html.js" with { type: "text" };
import { maintenanceService } from "./service";
import { MAX_BYPASS_IPS, MAX_TEMPLATE_BYTES } from "../action";

function html(body: string, csrf: string, status = 200): Response {
  // This addon renders a template preview into a blob: iframe, which the shared
  // policy's CSP does not allow; the override is the point of passing headers.
  const csp = contentSecurityPolicy({ "frame-src": "'self' blob:" });
  return htmlResponse(body, { status, csrf, headers: { "Content-Security-Policy": csp } });
}

/** The fleet page as it now stands, for a fleet change to repaint from; undefined if it cannot be read. */
async function fleetHtml(req: Request): Promise<string | undefined> {
  return maintenanceService.fleet().then((fleet) => fleetView(fleet, clientIp(req)), () => undefined);
}

/** The HTML of a template save, or the response refusing it. */
async function templateBody(req: Request): Promise<string | Response> {
  const body = await readBody(req, MAX_TEMPLATE_BYTES * 6 + 1024);
  if (body instanceof Response) return body;
  if (typeof body.html !== "string") return jsonResponse({ ok: false, error: "html must be a string" }, 400);
  if (Buffer.byteLength(body.html, "utf8") > MAX_TEMPLATE_BYTES) {
    return jsonResponse({ ok: false, error: `html may be at most ${MAX_TEMPLATE_BYTES} bytes` }, 400);
  }
  return body.html;
}

function bypassIps(body: Record<string, unknown>): string[] | Response {
  const ips = body.ips;
  if (!Array.isArray(ips) || ips.length > MAX_BYPASS_IPS || ips.some((ip: unknown) => typeof ip !== "string")) {
    return jsonResponse({ ok: false, error: `ips must contain at most ${MAX_BYPASS_IPS} addresses` }, 400);
  }
  return ips as string[];
}

async function renderSite(domain: string, req: Request, access: { canWrite: boolean; admin: boolean }) {
  const [page, template] = await Promise.all([maintenanceService.site(domain), maintenanceService.template(domain)]);
  if (!template.ok || !template.data) throw new Error(template.error ?? "maintenance template unavailable");
  return {
    title: `Maintenance — ${domain}`,
    content: siteView(page.site, template.data, clientIp(req), page.site.globalEnabled === true, access),
    context: page.context,
  };
}

export async function handle(
  req: Request,
  path: string,
  updateNotice?: { current: string; latest: string } | null,
  _server?: unknown,
  auth?: RequestAuth | null,
): Promise<Response> {
  const method = req.method;
  const url = new URL(req.url);
  const { admin, canWrite, tabs } = authContext(auth ?? null);

  // The Ace module the panel does not ship, matching the core that it does.
  // Immutable: it is one pinned file, and the editor asks for it on every open.
  if (method === "GET" && path === "/ace/mode-html.js") {
    return policyResponse(ACE_MODE_HTML, "text/javascript; charset=utf-8", {
      headers: { "Cache-Control": "public, max-age=31536000, immutable" },
    });
  }

  if (method === "GET" && path === "/") {
    const csrf = newCsrfToken();
    const selected = url.searchParams.get("domain");
    if (!selected && !admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const redirect = embedRedirect(selected, url, "maintenance");
    if (redirect) return redirect;
    try {
      if (!selected) return html(layout("Maintenance Mode", fleetView(await maintenanceService.fleet(), clientIp(req)), { notice: updateNotice, admin }), csrf);
      const domain = validateDomain(selected);
      if (!domain) return html(layout("Invalid site", errorBlock("That is not a valid hostname."), { notice: updateNotice, admin }), csrf, 400);
      const page = await renderSite(domain, req, { canWrite, admin });
      return html(layout(page.title, page.content, { notice: updateNotice, site: { ...page.context, ...tabs }, admin }), csrf);
    } catch (error) {
      const message = errorMessage(error);
      return html(layout("Maintenance Mode", errorBlock(message), { notice: updateNotice, admin }), csrf, siteErrorStatus(message));
    }
  }

  // The same page as GET /?domain=, without a document around it, for the
  // loader injected into CloudPanel's site pages.
  if (method === "GET" && path === "/fragment") {
    const csrf = newCsrfToken();
    const domain = validateDomain(url.searchParams.get("domain") ?? "");
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
    try {
      const page = await renderSite(domain, req, { canWrite, admin });
      return jsonResponse(fragment(page.title, page.content), { csrf });
    } catch (error) {
      const message = errorMessage(error);
      return jsonResponse({ ok: false, error: message }, siteErrorStatus(message));
    }
  }

  if (method === "POST" && path === "/api/global-toggle") {
    if (!admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "enabled must be a boolean" }, 400);
    const result = await maintenanceService.setGlobalEnabled(body.enabled);
    if (!result.ok) return jsonResponse({ ok: false, error: result.error ?? "failed to toggle global maintenance" }, 500);
    return jsonResponse({ ok: true, data: { global: body.enabled }, html: await fleetHtml(req) }, 200);
  }

  if (method === "PUT" && path === "/api/global-bypasses") {
    if (!admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const body = await readMutation(req, 16 * 1024);
    if (body instanceof Response) return body;
    const ips = bypassIps(body);
    if (ips instanceof Response) return ips;
    return actionReply(await maintenanceService.setGlobalBypasses(ips));
  }

  if (path === "/api/default-template" && (method === "PUT" || method === "DELETE")) {
    if (!admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const denied = guardMutation(req);
    if (denied) return denied;
    if (method === "PUT") {
      const body = await templateBody(req);
      if (body instanceof Response) return body;
      return actionReply(await maintenanceService.setDefaultTemplate(body));
    }
    return actionReply(await maintenanceService.resetDefaultTemplate());
  }

  // The selected sites, switched by one action call; a site that fails is named
  // in the reply rather than stopping the rest.
  if (method === "POST" && path === "/api/bulk-toggle") {
    if (!admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const body = await readMutation(req, 16 * 1024);
    if (body instanceof Response) return body;
    if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "enabled must be a boolean" }, 400);
    if (!Array.isArray(body.domains) || body.domains.length === 0) {
      return jsonResponse({ ok: false, error: "domains must list at least one site" }, 400);
    }
    const domains: string[] = [];
    for (const raw of body.domains as unknown[]) {
      const decoded = typeof raw === "string" ? decodedDomain(raw) : null;
      if (decoded === null) return jsonResponse({ ok: false, error: `invalid domain in domains list: ${raw}` }, 400);
      domains.push(decoded);
    }
    return jsonResponse({ ok: true, data: await maintenanceService.setManyEnabled(domains, body.enabled), html: await fleetHtml(req) }, 200);
  }

  const route = path.match(/^\/api\/sites\/([^/]+)\/(toggle|template|bypasses)$/);
  if (route && ["POST", "PUT", "DELETE"].includes(method)) {
    if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, 403);
    const denied = guardMutation(req);
    if (denied) return denied;
    const domain = decodedDomain(route[1]!);
    if (!domain) return jsonResponse({ ok: false, error: "invalid domain" }, 400);
    if (route[2] === "toggle" && method === "POST") {
      const body = await readBody(req, 1024);
      if (body instanceof Response) return body;
      if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "enabled must be a boolean" }, 400);
      const result = await maintenanceService.setEnabled(domain, body.enabled);
      // The fleet page repaints from the reply; the site page paints the one switch it has.
      if (result.ok && body.view === "fleet" && admin) return jsonResponse({ ...result, html: await fleetHtml(req) });
      return actionReply(result);
    }
    if (route[2] === "template" && method === "PUT") {
      const body = await templateBody(req);
      if (body instanceof Response) return body;
      return actionReply(await maintenanceService.setTemplate(domain, body));
    }
    if (route[2] === "template" && method === "DELETE") return actionReply(await maintenanceService.resetTemplate(domain));
    if (route[2] === "bypasses" && method === "PUT") {
      const body = await readBody(req, 16 * 1024);
      if (body instanceof Response) return body;
      const ips = bypassIps(body);
      if (ips instanceof Response) return ips;
      return actionReply(await maintenanceService.setBypasses(domain, ips));
    }
    return jsonResponse({ ok: false, error: "method not allowed" }, 405);
  }

  return jsonResponse({ ok: false, error: "not found" }, 404);
}
