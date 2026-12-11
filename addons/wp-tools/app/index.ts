import { errorMessage } from "../../../lib/errors";
import { signInWindow } from "./sign-in-window";
import {
  errorBlock, BodyError, bodyErrorResponse, clientIp, guardMutation, validateDomain, htmlResponse, jsonResponse, readBoundedBytes, readJsonObject, newCsrfToken, safeDecodePathSegment, readBody,
} from "../../../lib/app-http";
import { jobApiRoute } from "../../../lib/job-stream";
import { MAX_NEW_SITE_PLUGINS, UPLOAD_ID_RE } from "../new-site-plugins";
import { defaultPluginList, type DefaultPlugin } from "../new-site-defaults";
import { panelSessionId } from "../../../lib/sso-auth";
import { DIRECTORY_SLUG_RE, MAX_UPLOAD_BYTES } from "../plugin-zip";
import { searchDirectory, searchTerm } from "./plugin-search";
import { wpToolsService, type NewSiteChoice } from "./service";
import { isPasswordManager, type WpNewSiteAccess } from "../new-site-access";
import { WP_ADMIN_USER_RE } from "../two-factor";
import { validateJobId } from "../../../lib/job-id";
import { dashboardBody, dashboardView, layout } from "./views";


/**
 * Who may choose plugins on the new-site form: an administrator, or a site
 * manager on their own account's behalf. Root holds the site manager to the
 * switch and their current role; anyone else is turned away here.
 */
function newSiteChooser(auth: { user: string; roles: string[] } | null | undefined): { asUser?: string } | null {
  if (auth?.roles.includes("ROLE_ADMIN")) return {};
  if (auth?.user && auth.roles.includes("ROLE_SITE_MANAGER")) return { asUser: auth.user };
  return null;
}

/**
 * The new-site form's choice, checked field by field; a string says what is
 * wrong. No plugins at all clears an earlier choice for that domain.
 */
function newSiteChoice(body: Record<string, unknown>): NewSiteChoice | string {
  const domain = validateDomain(typeof body.domain === "string" ? body.domain.trim().toLowerCase() : body.domain);
  if (!domain) return "enter the new site's domain name first";
  const list = (value: unknown) => Array.isArray(value) ? value as Record<string, unknown>[] : null;
  const plugins = list(body.plugins ?? []);
  const uploads = list(body.uploads ?? []);
  if (!plugins || !uploads) return "plugins and uploads must be lists";
  if (plugins.length + uploads.length > MAX_NEW_SITE_PLUGINS) return `a new site takes at most ${MAX_NEW_SITE_PLUGINS} plugins`;
  const valid = (item: Record<string, unknown>, key: string, pattern: RegExp) =>
    item && typeof item === "object" && typeof item[key] === "string" && pattern.test(item[key]) && typeof item.activate === "boolean";
  if (!plugins.every((item) => valid(item, "slug", DIRECTORY_SLUG_RE))) return "that is not a WordPress.org plugin slug";
  if (!uploads.every((item) => valid(item, "id", UPLOAD_ID_RE))) return "an uploaded plugin is no longer waiting; upload it again";
  const twoFactor = body.twoFactor as Record<string, unknown> | undefined;
  if (twoFactor !== undefined && (!twoFactor || typeof twoFactor.user !== "string" || !WP_ADMIN_USER_RE.test(twoFactor.user))) {
    return "enter the WordPress administrator's name first";
  }
  return {
    domain,
    plugins: plugins.map((item) => ({ slug: item.slug as string, activate: item.activate as boolean })),
    uploads: uploads.map((item) => ({ id: item.id as string, activate: item.activate as boolean })),
    ...(twoFactor ? { twoFactorUser: twoFactor.user as string } : {}),
  };
}

export async function handle(
  req: Request,
  path: string,
  updateNotice?: { current: string; latest: string } | null,
  _server?: unknown,
  auth?: { user: string; roles: string[] } | null,
): Promise<Response> {
  const method = req.method;

  // The link injected into CloudPanel's Sites page is on a page this addon did
  // not render, so the browser may have no CSRF cookie yet and a non-adminis-
  // trator can never get one from an addon page. This hands out that pair and
  // nothing else: no state is read, and the token is only useful to a request
  // that can also send the session cookie from this origin.
  if (method === "GET" && path === "/api/session") {
    const csrf = newCsrfToken();
    return jsonResponse({ ok: true }, { csrf });
  }

  const windowPage = /^\/sign-in\/([^/]+)$/.exec(path);
  if (method === "GET" && windowPage) {
    const domain = validateDomain(safeDecodePathSegment(windowPage[1]!));
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
    return signInWindow(domain);
  }

  // The site pages' Domain box asks this, for every role that can open a site:
  // CloudPanel gives those pages no application to decide by. Held, as the
  // sign-in is, to the sites the caller's account has.
  if (method === "GET" && path === "/api/site-kind") {
    const domain = validateDomain(new URL(req.url).searchParams.get("domain"));
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
    const admin = auth?.roles.includes("ROLE_ADMIN") ?? false;
    if (!admin && !auth?.user) return jsonResponse({ ok: false, error: "not found" }, 404);
    const result = await wpToolsService.siteKind(domain, admin ? undefined : auth!.user);
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (method === "GET" && path === "/") {
    const csrf = newCsrfToken();
    try {
      const result = await wpToolsService.sites();
      if (!result.ok || !result.data) throw new Error(result.error ?? "the WordPress site list is unavailable");
      return htmlResponse(layout("WordPress Tools", dashboardView(result.data), updateNotice), { csrf });
    } catch (error) {
      return htmlResponse(
        layout("WordPress Tools", errorBlock(error), updateNotice),
        { status: 500, csrf },
      );
    }
  }

  if (method === "GET" && path === "/api/dashboard") {
    if (!auth?.roles.includes("ROLE_ADMIN")) return jsonResponse({ ok: false, error: "not found" }, 404);
    const result = await wpToolsService.sites();
    if (!result.ok || !result.data) return jsonResponse(result, 400);
    return jsonResponse({ ok: true, data: { html: dashboardBody(result.data), jobs: result.data.jobs } });
  }

  if (method === "GET" && path.startsWith("/api/jobs/")) {
    if (!auth?.roles.includes("ROLE_ADMIN")) return jsonResponse({ ok: false, error: "not found" }, 404);
    const routed = await jobApiRoute({
      req, path, method,
      getJob: (id) => wpToolsService.getJob(id),
      watchJob: (id, handlers) => wpToolsService.watchJob(id, handlers),
    });
    if (routed) return routed;
  }

  // The new-site form's search and the status its landing page follows, for an
  // administrator, or for a site manager while an administrator allows it.
  // The manager's gate lets a site manager reach these by name; root decides
  // the rest, so the switch is asked before the search runs. Its answer also
  // names the plugins automation installs, which the form does not offer.
  if (method === "GET" && (path === "/api/plugin-search" || path === "/api/new-site-status")) {
    const chooser = newSiteChooser(auth);
    if (!chooser) return jsonResponse({ ok: false, error: "not found" }, 404);
    const params = new URL(req.url).searchParams;
    if (path === "/api/new-site-status") {
      const id = validateJobId(params.get("job"));
      if (!id) return jsonResponse({ ok: false, error: "not a valid job id" }, 400);
      const result = await wpToolsService.newSiteStatus(id, chooser.asUser);
      return jsonResponse(result, result.ok ? 200 : 404);
    }
    const term = searchTerm(params.get("q"));
    if (!term) return jsonResponse({ ok: false, error: "type at least two characters" }, 400);
    const allowed = await wpToolsService.newSiteAccess(chooser.asUser);
    if (!allowed.ok) return jsonResponse(allowed, 403);
    try {
      return jsonResponse({ ok: true, data: { plugins: await searchDirectory(term), automatic: allowed.data?.automatic ?? [] } });
    } catch (error) {
      return jsonResponse({ ok: false, error: errorMessage(error) }, 502);
    }
  }

  // The form's default plugins: the server's, and the caller's own. Whose they
  // are is the gateway's answer from the panel session, not this process's.
  if (path === "/api/my-new-site-defaults") {
    const sessionId = newSiteChooser(auth) ? panelSessionId(req) : null;
    if (!sessionId || (method !== "GET" && method !== "POST")) return jsonResponse({ ok: false, error: "not found" }, 404);
    if (method === "GET") {
      const result = await wpToolsService.myNewSiteDefaults(sessionId);
      return jsonResponse(result, result.ok ? 200 : 403);
    }
    const denied = guardMutation(req);
    if (denied) return denied;
    let body: Record<string, unknown>;
    try { body = await readJsonObject(req, 16 * 1024); }
    catch (error) { return bodyErrorResponse(error); }
    let plugins: DefaultPlugin[] | null = null;
    if (body.reset !== true) {
      try { plugins = defaultPluginList(body.plugins); }
      catch (error) { return jsonResponse({ ok: false, error: errorMessage(error) }, 400); }
    }
    const result = await wpToolsService.saveMyNewSiteDefaults(sessionId, plugins);
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (method !== "POST") return jsonResponse({ ok: false, error: "not found" }, 404);
  const denied = guardMutation(req);
  if (denied) return denied;

  // Choosing plugins for a new site: an administrator, or a site manager for
  // whom root re-checks the switch and the role, and allows directory plugins
  // only. Nothing here is narrowed by site, since the site does not exist yet;
  // root refuses a domain CloudPanel already has.
  if (path === "/api/new-site") {
    const chooser = newSiteChooser(auth);
    if (!chooser) return jsonResponse({ ok: false, error: "not found" }, 404);
    let body: Record<string, unknown>;
    try { body = await readJsonObject(req, 16 * 1024); }
    catch (error) { return bodyErrorResponse(error); }
    const choice = newSiteChoice(body);
    if (typeof choice === "string") return jsonResponse({ ok: false, error: choice }, 400);
    if (chooser.asUser && choice.uploads.length) return jsonResponse({ ok: false, error: "only an administrator can upload plugins" }, 403);
    const result = await wpToolsService.newSite({ ...choice, ...(chooser.asUser ? { asUser: chooser.asUser } : {}) });
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  // A plugin zip is code that will run as the new site's user, so uploading
  // one stays an administrator's whoever else may pick plugins.
  if (path === "/api/plugin-upload" || path === "/api/plugin-discard") {
    if (!auth?.roles.includes("ROLE_ADMIN")) return jsonResponse({ ok: false, error: "not found" }, 404);
    if (path === "/api/plugin-upload") {
      let zip: Uint8Array;
      try { zip = await readBoundedBytes(req, MAX_UPLOAD_BYTES); }
      catch (error) {
        if (error instanceof BodyError && error.status === 413) {
          return jsonResponse({ ok: false, error: `a plugin zip may be at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB` }, 413);
        }
        return bodyErrorResponse(error);
      }
      if (zip.byteLength === 0) return jsonResponse({ ok: false, error: "choose a plugin zip" }, 400);
      const result = await wpToolsService.uploadPlugin(zip);
      return jsonResponse(result, result.ok ? 200 : 400);
    }
    let body: Record<string, unknown>;
    try { body = await readJsonObject(req, 4 * 1024); }
    catch (error) { return bodyErrorResponse(error); }
    if (typeof body.id !== "string" || !UPLOAD_ID_RE.test(body.id)) return jsonResponse({ ok: false, error: "that is not an upload" }, 400);
    const result = await wpToolsService.discardUpload(body.id);
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  // Reached both from this addon's own page and from the link injected into
  // CloudPanel's site pages, where a non-administrator reaches it too; the only
  // thing this side decides is whose request it is.
  if (path === "/api/sign-in") {
    const body = await readBody(req, 4 * 1024);
    if (body instanceof Response) return body;
    const domain = validateDomain(body.domain);
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
    const admin = auth?.roles.includes("ROLE_ADMIN") ?? false;
    if (!admin && !auth?.user) return jsonResponse({ ok: false, error: "not found" }, 404);
    // The address comes from the request, never the body: the page can only
    // agree to add the one it is being answered from.
    const result = await wpToolsService.signIn(domain, {
      asUser: admin ? undefined : auth!.user,
      clientIp: clientIp(req),
      addBypass: body.addBypass === true,
      allowBasicAuth: body.allowBasicAuth === true,
    });
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === "/api/remove") {
    const result = await wpToolsService.remove();
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path.startsWith("/api/mainwp-") || path.startsWith("/api/varnish-") || path === "/api/domain-link" || path === "/api/new-site-settings"
    || path === "/api/new-site-defaults" || path === "/api/wp-cron-settings") {
    // These are administrators' whatever other WP Tools routes the manager's
    // gate lets through by name. Keep that boundary explicit here as well.
    if (!auth?.roles.includes("ROLE_ADMIN")) return jsonResponse({ ok: false, error: "not found" }, 404);
    let body: Record<string, unknown>;
    // A batch connection names every site it is for; a default, up to twenty plugins.
    try { body = await readJsonObject(req, path === "/api/mainwp-connect" ? 128 * 1024 : path === "/api/new-site-defaults" ? 16 * 1024 : 4 * 1024); }
    catch (error) { return bodyErrorResponse(error); }
    let result;
    if (path === "/api/mainwp-settings") {
      if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "enabled must be true or false" }, 400);
      if (body.remote !== undefined && body.remote !== true) return jsonResponse({ ok: false, error: "remote must be true" }, 400);
      const dashboard = body.dashboard === undefined ? undefined : validateDomain(body.dashboard);
      if (dashboard === null) return jsonResponse({ ok: false, error: "choose a valid Dashboard hostname" }, 400);
      result = await wpToolsService.mainwpSettings(body.enabled, dashboard, body.remote === true);
    } else if (path === "/api/varnish-settings") {
      if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "enabled must be true or false" }, 400);
      result = await wpToolsService.varnishSettings(body.enabled);
    } else if (path === "/api/wp-cron-settings") {
      if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "enabled must be true or false" }, 400);
      result = await wpToolsService.wpCronSettings(body.enabled);
    } else if (path === "/api/domain-link") {
      if (typeof body.signIn !== "boolean") return jsonResponse({ ok: false, error: "signIn must be true or false" }, 400);
      result = await wpToolsService.domainLinkSettings(body.signIn);
      if (!result.ok) return jsonResponse(result, 400);
      // The setting is saved either way, and the page repaints with it; the
      // error says the panel's pages still show the old link.
      const rendered = await wpToolsService.renderPanelTemplates();
      if (!rendered.ok) {
        const why = rendered.error ?? "the CloudPanel templates could not be updated";
        return jsonResponse({ ok: false, error: `Saved, but CloudPanel's site pages still show the old link: ${why}`, data: result.data }, 500);
      }
    } else if (path === "/api/new-site-settings") {
      const change: Partial<WpNewSiteAccess> = {};
      for (const key of ["siteManagers", "twoFactor"] as const) {
        if (body[key] === undefined) continue;
        if (typeof body[key] !== "boolean") return jsonResponse({ ok: false, error: `${key} must be true or false` }, 400);
        change[key] = body[key];
      }
      if (body.passwordManager !== undefined) {
        if (!isPasswordManager(body.passwordManager)) return jsonResponse({ ok: false, error: "choose a password manager from the list" }, 400);
        change.passwordManager = body.passwordManager;
      }
      if (!Object.keys(change).length) return jsonResponse({ ok: false, error: "nothing to change" }, 400);
      result = await wpToolsService.newSiteSettings(change);
      if (!result.ok) return jsonResponse(result, 400);
      // What the form and the page a site lands on offer is decided in the
      // templates, as the domain link is: saved either way, and the page says
      // if they are stale.
      const rendered = await wpToolsService.renderPanelTemplates();
      if (!rendered.ok) {
        const why = rendered.error ?? "the CloudPanel templates could not be updated";
        return jsonResponse({ ok: false, error: `Saved, but CloudPanel's new-site form still shows the old choice: ${why}`, data: result.data }, 500);
      }
    } else if (path === "/api/new-site-defaults") {
      let plugins: DefaultPlugin[];
      try { plugins = defaultPluginList(body.plugins); }
      catch (error) { return jsonResponse({ ok: false, error: errorMessage(error) }, 400); }
      result = await wpToolsService.saveNewSiteDefaults(plugins);
    } else if (path === "/api/varnish-sync") result = await wpToolsService.startJob("varnish-check");
    else if (path === "/api/mainwp-sync") result = await wpToolsService.startJob("mainwp-check");
    else if (path === "/api/varnish-install") {
      const domain = validateDomain(body.domain);
      if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
      result = await wpToolsService.startJob("varnish-install", [domain]);
    } else if (path === "/api/mainwp-cleanup") {
      if (body.confirm !== true) return jsonResponse({ ok: false, error: "confirm MainWP cleanup" }, 400);
      result = await wpToolsService.startJob("mainwp-cleanup", [], "mainwp");
    } else if (path === "/api/mainwp-connect") {
      const domains = Array.isArray(body.domains) ? body.domains.map(validateDomain) : [];
      if (!domains.length || domains.some((domain) => !domain)) return jsonResponse({ ok: false, error: "choose the sites to connect" }, 400);
      if (body.confirm !== true) return jsonResponse({ ok: false, error: "confirm the MainWP connection" }, 400);
      result = await wpToolsService.startJob("mainwp-connect", domains as string[], "connect");
    }
    return result ? jsonResponse(result, result.ok ? 200 : 400) : jsonResponse({ ok: false, error: "not found" }, 404);
  }

  return jsonResponse({ ok: false, error: "not found" }, 404);
}
