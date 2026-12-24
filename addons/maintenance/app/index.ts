import {
  actionReply, authContext, clientIp, contentSecurityPolicy, decodedDomain, guardMutation, jsonResponse,
  readBody, readMutation, staticAssetResponse, type RequestAuth,
} from "../../../lib/app-http";
import { fleetView, fragment, layout, siteView } from "./views";
import { createSitePages } from "../../../lib/site-pages";
import ACE_MODE_HTML_PATH from "./ace-mode-html.js" with { type: "file" };
import { maintenanceService } from "./service";
import { MAX_BYPASS_IPS, MAX_TEMPLATE_BYTES } from "../action";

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
    title: `Maintenance: ${domain}`,
    content: siteView(page.site, template.data, clientIp(req), page.site.globalEnabled === true, access),
    context: page.context,
  };
}

const sitePages = createSitePages({
  addon: "maintenance",
  title: "Maintenance Mode",
  layout,
  fragment,
  // The template preview renders in a blob: iframe, and the editor loads the panel's own Ace.
  headers: { "Content-Security-Policy": contentSecurityPolicy({ "frame-src": "'self' blob:", "script-src": "'self' 'unsafe-inline'" }) },
  overview: async ({ req }) => fleetView(await maintenanceService.fleet(), clientIp(req)),
  site: (domain, access, { req }) => renderSite(domain, req, access),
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

  // The Ace module the panel does not ship, matching the core that it does.
  // Immutable: it is one pinned file, and the editor asks for it on every open.
  if (method === "GET" && path === "/ace/mode-html.js") {
    return staticAssetResponse(req, ACE_MODE_HTML_PATH, "text/javascript; charset=utf-8", {
      headers: { "Cache-Control": "public, max-age=31536000, immutable" },
    });
  }

  const page = await sitePages({ req, path, method, url, auth: auth ?? null, updateNotice: updateNotice ?? null, server: null });
  if (page) return page;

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
