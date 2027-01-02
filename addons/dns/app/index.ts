import { errorMessage } from "../../../lib/errors";
import {
  actionReply, authContext, errorBlock, htmlResponse, jsonResponse, newCsrfToken, readMutation, siteErrorStatus,
  validateDomain, type RequestAuth,
} from "../../../lib/app-http";
import { embedRedirect } from "../../../lib/shadow-embed";
import { dnsService } from "./service";
import { dashboardContent, dashboardView, layout } from "./views";
import { siteFragment, siteLayout, siteView } from "./site-view";
import type { WebVerb } from "../../../lib/gateway-protocol";
import type { ActionResult } from "../../../lib/gateway-client";
import type { SiteDnsDetail } from "../action";

const CHANGES: Record<string, WebVerb<"dns">> = {
  "/api/check": "check",
  "/api/profiles": "save-profile",
  "/api/profiles/delete": "delete-profile",
  "/api/automatic": "set-automatic",
  "/api/zone-account": "zone-account",
  "/api/assign": "assign",
  "/api/default": "set-default",
  "/api/confirm": "confirm",
  "/api/zone": "choose-zone",
  "/api/connections": "save-connection",
  "/api/connections/remove": "remove-connection",
  "/api/mailcow": "save-mailcow",
  "/api/mailcow/remove": "remove-mailcow",
  "/api/server": "save-server",
  "/api/panel-host": "set-panel-host",
  "/api/records/remove": "remove-records",
  "/api/records/forget": "forget-records",
  "/api/takeover/undo": "undo-takeover",
  "/api/takeover/dismiss": "dismiss-takeover",
  "/api/sites/leave": "leave-unmanaged",
  "/api/sites/keep": "keep-published",
  "/api/domains": "add-domain",
  "/api/domains/remove": "remove-domain",
};

function siteMutationReply(result: ActionResult<{ detail: SiteDnsDetail; notice: string }>, canWrite: boolean): Response {
  if (!result.ok || !result.data) return jsonResponse(result, { status: 400 });
  return jsonResponse({
    ok: true,
    data: result.data.detail,
    notice: result.data.notice,
    html: siteView(result.data.detail, { canWrite }),
  });
}

/**
 * `/api/session`, `/api/provision` and `/api/certificate` are routes a
 * non-administrator reaches, from CloudPanel's own page for a site they just
 * created; `/api/site` is another, from the site's SSL/TLS page. The action
 * checks that the site is theirs and answers with readiness, whether it has its
 * certificate, or the zone and its nameservers, only.
 */
async function provision(req: Request, auth: RequestAuth | null | undefined, certificate = false): Promise<Response> {
  const body = await readMutation(req, 4 * 1024);
  if (body instanceof Response) return body;
  const domain = validateDomain(body.domain);
  if (!domain) return jsonResponse({ ok: false, error: "invalid domain" }, { status: 400 });
  if (!auth?.user) return jsonResponse({ ok: false, error: "not found" }, { status: 404 });
  const admin = auth.roles.includes("ROLE_ADMIN");
  if (certificate) return actionReply(await dnsService.requestSsl(domain, admin ? undefined : auth.user));
  const result = await dnsService.provision(domain, { asUser: admin ? undefined : auth.user, ssl: body.ssl === true });
  if (!result.ok || !admin || body.ssl === true) return actionReply(result);
  const state = await dnsService.state();
  return jsonResponse({ ...state, provision: result.data, ...(state.ok && state.data ? { html: dashboardContent(state.data) } : {}) });
}

export async function handle(
  req: Request,
  path: string,
  notice?: { current: string; latest: string } | null,
  _server?: unknown,
  auth?: RequestAuth | null,
): Promise<Response> {
  const url = new URL(req.url);
  const { admin, canWrite, canRead: canReadSite, tabs } = authContext(auth ?? null);
  // Cached site reads are kept per viewer and access level, so one person's answer never reaches another.
  const viewer = admin ? "admin" : `user:${auth?.user ?? ""}:${auth?.accessLevel ?? ""}`;

  if (req.method === "GET" && path === "/api/session") return jsonResponse({ ok: true }, { csrf: newCsrfToken() });
  if (req.method === "POST" && path === "/api/provision") return provision(req, auth);
  if (req.method === "POST" && path === "/api/certificate") return provision(req, auth, true);
  if (req.method === "GET" && path === "/api/site") {
    const domain = validateDomain(url.searchParams.get("domain"));
    if (!domain) return jsonResponse({ ok: false, error: "invalid domain" }, { status: 400 });
    if (!auth?.user) return jsonResponse({ ok: false, error: "not found" }, { status: 404 });
    return actionReply(await dnsService.siteStatus(domain, admin ? undefined : auth.user));
  }

  // Delegated site-scoped DNS tab and SSL/TLS card routes.
  if (req.method === "GET" && path === "/api/site/detail") {
    if (!canReadSite) return jsonResponse({ ok: false, error: "access denied" }, { status: 403 });
    const domain = validateDomain(url.searchParams.get("domain"));
    if (!domain) return jsonResponse({ ok: false, error: "invalid domain" }, { status: 400 });
    return actionReply(await dnsService.siteDetail(domain, { viewer, cached: url.searchParams.get("cached") === "1" }));
  }
  if (req.method === "POST" && (path === "/api/site/sync" || path === "/api/site/retry-ssl")) {
    if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, { status: 403 });
    const body = await readMutation(req, 4 * 1024);
    if (body instanceof Response) return body;
    const domain = validateDomain(body.domain);
    if (!domain) return jsonResponse({ ok: false, error: "invalid domain" }, { status: 400 });
    const result = path === "/api/site/sync" ? await dnsService.siteSync(domain) : await dnsService.siteRetrySsl(domain);
    return siteMutationReply(result, canWrite);
  }
  if ((req.method === "POST" || req.method === "DELETE") && path === "/api/site/txt") {
    if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, { status: 403 });
    const body = await readMutation(req, 8 * 1024);
    if (body instanceof Response) return body;
    const domain = validateDomain(body.domain);
    if (!domain) return jsonResponse({ ok: false, error: "invalid domain" }, { status: 400 });
    const result = req.method === "POST"
      ? await dnsService.siteTxtAdd(domain, {
          name: typeof body.name === "string" ? body.name : "",
          content: typeof body.content === "string" ? body.content : "",
        })
      : await dnsService.siteTxtDelete(domain, typeof body.id === "string" ? body.id : "");
    return siteMutationReply(result, canWrite);
  }
  if (req.method === "GET" && path === "/fragment") {
    if (!canReadSite) return jsonResponse({ ok: false, error: "access denied" }, { status: 403 });
    const csrf = newCsrfToken();
    const domain = validateDomain(url.searchParams.get("domain"));
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, { status: 400 });
    const result = await dnsService.siteDetail(domain, { viewer });
    if (!result.ok || !result.data) {
      const message = result.error ?? "DNS status unavailable";
      return jsonResponse({ ok: false, error: message }, { status: /not one of yours|access denied/i.test(message) ? 403 : /no site/i.test(message) ? 404 : 400 });
    }
    return jsonResponse(siteFragment(`DNS: ${domain}`, siteView(result.data, { canWrite })), { csrf });
  }
  if (req.method === "GET" && path === "/") {
    const selected = url.searchParams.get("domain");
    if (selected) {
      if (!canReadSite) return jsonResponse({ ok: false, error: "access denied" }, { status: 403 });
      const csrf = newCsrfToken();
      const redirect = embedRedirect(selected, url, "dns");
      if (redirect) return redirect;
      const target = validateDomain(selected);
      if (!target) {
        return htmlResponse(siteLayout("Invalid site", errorBlock("That is not a valid hostname."), { notice, admin }), { status: 400, csrf });
      }
      try {
        const page = await dnsService.sitePage(target, { viewer });
        return htmlResponse(siteLayout(`DNS: ${target}`, siteView(page.detail, { canWrite }), { notice, site: { ...page.context, ...tabs }, admin }), { csrf });
      } catch (error) {
        const message = errorMessage(error);
        return htmlResponse(siteLayout("DNS", errorBlock(message), { notice, admin }), { status: siteErrorStatus(message, undefined, /no site/i), csrf });
      }
    }
    if (!admin) return jsonResponse({ ok: false, error: "administrator role required" }, { status: 403 });
    const csrf = newCsrfToken();
    const result = await dnsService.state();
    if (!result.ok || !result.data) {
      return htmlResponse(layout("DNS", errorBlock(result.error ?? "DNS state is unavailable"), { notice, admin: true }), { status: 500, csrf });
    }
    return htmlResponse(layout("DNS", dashboardView(result.data), { notice, admin: true }), { csrf });
  }

  // Everything below is strictly administrator-only (fleet, profiles, connections, DNS-only domains, Mailcow, panel host).
  if (!admin) return jsonResponse({ ok: false, error: "administrator role required" }, { status: 403 });

  if (req.method === "GET" && path === "/api/panel-host-helper") return actionReply(await dnsService.panelHostHelper());
  if (req.method === "POST" && CHANGES[path]) {
    const body = await readMutation(req, 256 * 1024);
    if (body instanceof Response) return body;
    const result = await dnsService.change(CHANGES[path]!, body);
    if (result.ok && result.data) return jsonResponse({ ...result, html: dashboardContent(result.data) });
    return jsonResponse(result, { status: 400 });
  }
  return jsonResponse({ ok: false, error: "not found" }, 404);
}
