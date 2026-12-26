import type { AddonHandler, AddonRequestContext } from "./addon-definition";
import {
  authContext, createAddonApp, errorBlock, htmlResponse, jsonResponse, newCsrfToken, siteErrorStatus, validateDomain,
  type AddonAppConfig, type AuthContext,
} from "./app-http";
import type { AddonLayout } from "./app-ui";
import type { SiteTabAddon } from "./delegated-addons";
import { errorMessage } from "./errors";
import { embedRedirect, type EmbedFragment } from "./shadow-embed";
import type { SiteContext } from "./site-context";

export interface SitePage {
  title: string;
  content: string;
  /** From `fetchSiteContext(domain)`; draws CloudPanel's site header and tab strip around `?embed=0`. */
  context: SiteContext;
  /** Added to both of the site's answers, such as `UNCOMPRESSED`. */
  headers?: Record<string, string>;
}

export interface SitePagesConfig {
  addon: SiteTabAddon;
  title: string;
  /** Both from `createAddonChrome(chrome, addon)`. */
  layout: AddonLayout;
  fragment: (title: string, content: string) => EmbedFragment;
  /** `GET /` without `?domain=`, for administrators only. */
  overview: (ctx: AddonRequestContext) => Promise<string> | string;
  /** One site, for whoever the gate let in. The root action refuses a site that is not the caller's. */
  site: (domain: string, access: AuthContext, ctx: AddonRequestContext) => Promise<SitePage>;
  headers?: Record<string, string>;
}

/**
 * The two pages behind a site tab: `GET /`, the administrator's overview or,
 * with `?domain=`, one site; and `GET /fragment`, that site's page for the
 * loader in CloudPanel's own site pages. Answers null for any other request.
 */
export function createSitePages(config: SitePagesConfig): (ctx: AddonRequestContext) => Promise<Response | null> {
  const { addon, title, layout, fragment, headers } = config;
  return async (ctx) => {
    if (ctx.method !== "GET" || (ctx.path !== "/" && ctx.path !== "/fragment")) return null;
    const access = authContext(ctx.auth);
    const { admin, tabs } = access;
    const selected = ctx.url.searchParams.get("domain");
    const csrf = newCsrfToken();

    if (ctx.path === "/fragment") {
      const domain = validateDomain(selected ?? "");
      if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
      try {
        const page = await config.site(domain, access, ctx);
        return jsonResponse(fragment(page.title, page.content), { csrf, headers: page.headers });
      } catch (error) {
        const message = errorMessage(error);
        return jsonResponse({ ok: false, error: message }, siteErrorStatus(message));
      }
    }

    if (!selected && !admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const redirect = embedRedirect(selected, ctx.url, addon);
    if (redirect) return redirect;
    const chrome = { notice: ctx.updateNotice, admin };
    try {
      if (!selected) return htmlResponse(layout(title, await config.overview(ctx), chrome), { csrf, headers });
      const domain = validateDomain(selected);
      if (!domain) {
        return htmlResponse(layout("Invalid site", errorBlock("That is not a valid hostname."), chrome), { status: 400, csrf, headers });
      }
      const page = await config.site(domain, access, ctx);
      return htmlResponse(layout(page.title, page.content, { ...chrome, site: { ...page.context, ...tabs } }), { csrf, headers: { ...headers, ...page.headers } });
    } catch (error) {
      return htmlResponse(layout(title, errorBlock(error), chrome), { status: siteErrorStatus(errorMessage(error)), csrf, headers });
    }
  };
}

/** `createAddonApp()` for an addon with a site tab: its two pages, then the routes it declares. */
export function createSiteAddonApp(config: Omit<AddonAppConfig, "page"> & { pages: SitePagesConfig }): AddonHandler {
  const { pages, ...routes } = config;
  const sitePages = createSitePages(pages);
  const app = createAddonApp(routes);
  return async (req, path, updateNotice = null, server = null, auth = null) =>
    await sitePages({ req, path, method: req.method, url: new URL(req.url), auth, updateNotice, server })
      ?? app(req, path, updateNotice, server, auth);
}
