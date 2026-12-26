// What Panel Tweaks adds to CloudPanel's own pages.
//
// The site-list tweaks -- the count, search, sorting and extra columns -- share
// one script and one toolbar placed above the sites table, which then edits the
// table it finds below it. Patching the heading, the table head, the loop body
// and the action cell separately would have been four more pieces of
// CloudPanel's markup to match exactly, and four more ways for a panel release
// to stop the addon.
//
// Most of what is here does not decide what is switched on: the script asks the
// addon for the current tweaks along with the site data, so a switch on the
// addon's page takes effect on the next panel page rather than at the next
// reconciliation. The layout switches that decide how a page is painted before
// any reply could arrive -- the login theme, the two narrow-screen layouts and
// the row menu -- are read here instead, which is why moving one of those
// renders the templates again. Automatic SSL (ssl.ts) and Theme & Branding
// (branding.ts) are read here too.

import MENU_STYLE_SOURCE from "./menu.css" with { type: "text" };
import SITES_SCRIPT_SOURCE from "./sites.client.js" with { type: "text" };
import { SELECT_WIDTH_JS } from "../../../lib/select-width";
import ADMIN_MOBILE_STYLE from "./admin-mobile.css" with { type: "text" };
import HEADER_STYLE from "./header.css" with { type: "text" };
import NEW_SITE_STYLE from "./new-site-pages.css" with { type: "text" };
import ENABLE_MFA_STYLE from "./enable-mfa.css" with { type: "text" };
import DESKTOP_SITE_JS from "./desktop-site.client.js" with { type: "text" };
import DEVICE_THEME_JS from "./device-theme.client.js" with { type: "text" };
import SITE_TABLES_STYLE from "./site-tables.css" with { type: "text" };
import SITE_TABLES_SCRIPT from "./site-tables.client.js" with { type: "text" };
import type { AddonTarget } from "../../../lib/addon-target";
import { headerWrapStyle } from "../../../lib/panel-nav";
import { MENU_ONLY_CLASS, ROW_ACTION_CLASS, ROW_MENU_CLASS } from "../../../lib/row-actions";
import {
  APPLICATION_LABELS, CERTIFICATE_LABELS, CERTIFICATE_SHORT_LABELS, SELF_SIGNED_CERTIFICATE,
  DEFAULT_TWEAKS, readTweaks, DEFAULT_PANEL_TWEAKS_PATHS,
} from "../action";
import type { PanelTweaks } from "../action";
import { sslTargets } from "./ssl";
import { brandingTargets } from "./branding";

/** Marker that the one-time device default has already been applied. */
const SEEDED_KEY = "clp_addons_device_theme";

// Give CloudPanel's unauthenticated pages a first-visit theme that follows the
// device.
//
// The panel already ships style-dark.css and renders `html.dark` server-side,
// but it derives that purely from a `theme` cookie: the value `dark` means
// dark and no cookie at all means light. There is no stored "light", so the
// only thing missing is the first-visit default. This records that visit and,
// for a dark device, writes the same cookie as the panel's theme switch.
// Afterward the panel owns the setting on every page.
//
// This one cannot ask the addon whether it is switched on: the login page has
// no session, and every route the manager serves is behind the administrator
// gate. So the switch decides whether the markup is there at all, and changing
// it renders the templates again.
const DEVICE_THEME_SCRIPT = `
          <script>${DEVICE_THEME_JS.split("SEEDED_KEY").join(SEEDED_KEY)}</script>`;

import SITES_STYLE from "./sites.css" with { type: "text" };

// The narrow-screen half, which is a switch of its own: it is the panel's own
// table it rearranges, and an operator who prefers to scroll it should be able
// to. Keyed on CloudPanel's own `table-sites` rather than on a class the script
// adds, so it is in force the moment the browser parses the page. Keyed on the
// added class, a phone would paint the panel's four-column table first and
// rearrange it into cards once the fetch came back, moving the layout under
// the reader for as long as the request took.
//
// The native cells are labelled as soon as the table exists; only the added
// columns need the fetched data.
import SITES_MOBILE_STYLE from "./sites-mobile.css" with { type: "text" };

// The menu uses the otherwise empty far-right end of the values. It is outside
// the grid, so it cannot change either detail column's starting position.
import MENU_MOBILE_STYLE from "./menu-mobile.css" with { type: "text" };
import VARIANT_SHARED_STYLE from "./variants/shared.css" with { type: "text" };
import VARIANT_1_STYLE from "./variants/v1.css" with { type: "text" };
import VARIANT_2_STYLE from "./variants/v2.css" with { type: "text" };
import VARIANT_3_STYLE from "./variants/v3.css" with { type: "text" };
import VARIANT_4_STYLE from "./variants/v4.css" with { type: "text" };
import VARIANTS_SCRIPT from "./variants/variants.client.js" with { type: "text" };
import { ANCHORS, TEMPLATES } from "../../../lib/panel-anchors";

/**
 * The action column's links, behind one button.
 *
 * The links are hidden by a class this snippet puts on <html> before the table
 * is parsed rather than by one the script adds once it has run: added later,
 * the reader would see the links and then watch them disappear. The script
 * takes the class off again if it cannot find the table, so a page it does not
 * recognise keeps its links rather than losing them to a menu that was never
 * built.
 *
 * An open menu is a child of <body>, not of the cell it belongs to: the table
 * sits in a horizontal scroller, which clips anything hanging out of it.
 */
const MENU_STYLE = MENU_STYLE_SOURCE.split("ROW_MENU_CLASS").join(ROW_MENU_CLASS);

// Written for the panel's page, not for an addon page: no shared client code
// reaches here, so this is plain ES5 with its own fetch and its own escaping.
// Everything it writes into a cell goes in as text or as an element it built,
// never as markup, because every value in it came out of somebody's database.
// The select-width helper is joined ahead of it, both inside one function so
// neither leaves a name on CloudPanel's page; joined rather than spliced in at
// a marker, because the build minifies both and a comment would not survive.
const SITES_SCRIPT = `(function () {\n${SELECT_WIDTH_JS}\n${SITES_SCRIPT_SOURCE
  .split("MENU_ONLY_CLASS").join(MENU_ONLY_CLASS)
  .split("ROW_ACTION_CLASS").join(ROW_ACTION_CLASS)
  .split("ROW_MENU_CLASS").join(ROW_MENU_CLASS)}\n})();`;

// Phone layouts being compared; the preview's ?variant picks one.
const VARIANT_STYLES = ["", VARIANT_1_STYLE, VARIANT_2_STYLE, VARIANT_3_STYLE, VARIANT_4_STYLE];

/** The toolbar's controls behind one button on a phone; on a wide screen the wrappers are not there. */
function variantToolbar(block: string, variant: number): string {
  if (!VARIANT_STYLES[variant]) return block;
  return block
    .replace('<select id="clp-tweaks-type"', `<button type="button" class="form-control clp-v-only clp-v-options" id="clp-v-options"
              aria-expanded="false" aria-controls="clp-v-panel" aria-label="${variant === 2 ? "Filter" : variant === 3 ? "Filter and sort" : variant === 4 ? "Sort and columns" : "Filter, sort and columns"}">
              <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"
                stroke-linecap="round"><path d="M2 4.5h6M12 4.5h2M2 11.5h2M8 11.5h6"/><circle cx="10" cy="4.5" r="1.8"/><circle cx="6" cy="11.5" r="1.8"/></svg>
            </button>
            <div class="clp-v-only clp-v-chips" id="clp-v-chips" role="group" aria-label="Filter"></div>
            <div class="clp-v-panel" id="clp-v-panel">
            <label class="clp-v-field"><span>Application</span><select id="clp-tweaks-type"`)
    .replace("</select>", `</select></label>
            <label class="clp-v-field clp-v-sort clp-v-only"><span>Sort by</span><select class="form-select" id="clp-v-sort"></select></label>
            <span class="clp-v-only clp-v-label">Columns</span>`)
    .replace('<span class="clp-tweaks-summary"', '</div>\n            <span class="clp-tweaks-summary"')
    .replace("<script>(function () {", () => `<script>(function () {\n${VARIANTS_SCRIPT}`);
}

/**
 * CloudPanel's header on a screen narrower than the desktop it was drawn on.
 *
 * The header is one non-wrapping flex row of a fixed 75px: a 235px logo, the
 * navigation, and the tools. It has no narrow-screen layout at all, so on a
 * phone the avatar and the Admin Area link sit off the right edge of the page
 * with nothing to scroll them back.
 *
 * What lets the row wrap at all is shared with the manager, which asks for the
 * same rules while an update notice is in the row. Everything else here is what
 * only a narrow screen wants. These rules carry a `body` in front to keep their
 * narrow-screen overrides strong. The manager's later update block repeats the
 * navigation row placement while a notice is present, so its shared flex
 * shorthand cannot collapse that row.
 */
const PANEL_HEADER_STYLE = headerWrapStyle("body .header") + HEADER_STYLE;

/**
 * The switches as they stood when the templates were last rendered.
 *
 * Root work, and the only place the stored tweaks can be read from. An empty
 * snippet still leaves its marker pair behind, which is what lets the next
 * reconciliation notice a switch move back.
 */
function storedTweaks(): PanelTweaks {
  try {
    return readTweaks(DEFAULT_PANEL_TWEAKS_PATHS);
  } catch {
    return DEFAULT_TWEAKS;
  }
}

/**
 * The whole block, without the Twig that guards it on a panel page.
 *
 * The addon's own page renders this into the preview under its switches, where
 * there is no Twig and no administrator test to make: the route that serves it
 * is already behind the same gate as every other route the manager has.
 */
export function sitesBlock(url: string, tweaks: PanelTweaks = storedTweaks(), preview = false, variant = 0): string {
  // The cards' rules are sheets of their own, in the same cascade order, so a
  // phone's desktop mode can switch them off whole: see DESKTOP_SITE_JS.
  const narrow = (css: string) => `<style data-clp-tweaks-narrow>${css}</style>`;
  const style = `<style>${SITES_STYLE}</style>`
    + (tweaks.sitesMobile ? narrow(SITES_MOBILE_STYLE) : "")
    + (tweaks.actionMenu ? `<style>${MENU_STYLE}</style>` : "")
    + (tweaks.actionMenu && tweaks.sitesMobile ? narrow(MENU_MOBILE_STYLE) : "")
    + (VARIANT_STYLES[variant] ? narrow(VARIANT_SHARED_STYLE + VARIANT_STYLES[variant]) : "")
    + (tweaks.sitesMobile ? `<script>${DESKTOP_SITE_JS}</script>` : "");
  // Set here rather than when the script below runs, so the rule that hides the
  // panel's own action links is already in force when the table is parsed.
  const menuClass = tweaks.actionMenu
    ? `\n          <script>document.documentElement.classList.add("clp-tweaks-menu");</script>`
    : "";
  // Shown from the markup rather than when the reply lands: revealing it later
  // would push the table down, the largest layout shift on the page. The
  // script hides it again on a page whose table it does not recognise.
  const toolbarHidden = tweaks.sitesTable ? "" : " hidden";
  return variantToolbar(`
          ${style}${menuClass}
          <div class="clp-tweaks-toolbar" id="clp-tweaks-toolbar"${toolbarHidden}>
            <input type="search" id="clp-tweaks-search" class="form-control" placeholder="Search sites" aria-label="Search sites">
            <select id="clp-tweaks-type" class="form-select" aria-label="Filter by application">
              <option value="">All applications</option>
            </select>
            <div class="clp-tweaks-columns" id="clp-tweaks-columns"${toolbarHidden}>
              <button type="button" class="form-control clp-tweaks-columns-button" id="clp-tweaks-columns-button"
                aria-haspopup="true" aria-expanded="false">Columns<span class="clp-tweaks-columns-count" id="clp-tweaks-columns-count"></span></button>
              <div class="clp-tweaks-columns-menu" id="clp-tweaks-columns-menu" role="group" aria-label="Columns" hidden></div>
            </div>
            <button type="button" class="form-control clp-tweaks-download" id="clp-tweaks-download"
              title="Download the sites shown as CSV" aria-label="Download the sites shown as CSV"${toolbarHidden}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor"
                stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 13.5h11"/></svg>
            </button>
            <a class="form-control clp-tweaks-redirects" id="clp-tweaks-redirects" hidden></a>
            <span class="clp-tweaks-summary" id="clp-tweaks-summary" role="status"></span>
          </div>
          <script>${SITES_SCRIPT.split("ADDON_URL").join(url)
  .replace("CERTIFICATE_LABELS_JSON", JSON.stringify(CERTIFICATE_LABELS))
  .replace("CERTIFICATE_SHORT_LABELS_JSON", JSON.stringify(CERTIFICATE_SHORT_LABELS))
  .replace("APPLICATION_LABELS_JSON", JSON.stringify(APPLICATION_LABELS))
  .replace("SELF_SIGNED_JSON", JSON.stringify(SELF_SIGNED_CERTIFICATE))
  .replace("SITES_TABLE_JSON", JSON.stringify(tweaks.sitesTable))
  .replace("SITES_PREVIEW_JSON", JSON.stringify(preview))
  .replace("SITES_VARIANT_JSON", String(variant))
  .replace("SITES_MOBILE_JSON", JSON.stringify(tweaks.sitesMobile))}</script>`, variant);
}

/**
 * Emitted for every panel user, not only administrators: the Sites page is one
 * CloudPanel shows them all, and the reply the script reads is narrowed to the
 * rows the page already drew for the reader.
 */
function sitesSnippet(url: string, tweaks: PanelTweaks = storedTweaks()): string {
  return `
          ${sitesBlock(url, tweaks)}`;
}

export function deviceThemeSnippet(on: boolean): string {
  return on ? DEVICE_THEME_SCRIPT : "";
}

/**
 * The frontend's rules also turn the tables on a site's own tabs into cards,
 * with the script that labels their cells; the Admin area has its sidebar instead.
 */
export function panelMobileSnippet(on: boolean, adminArea = false): string {
  if (!on) return "";
  if (adminArea) return `<style>${PANEL_HEADER_STYLE}${NEW_SITE_STYLE}${ADMIN_MOBILE_STYLE}</style>`;
  return `<style>${PANEL_HEADER_STYLE}${NEW_SITE_STYLE}${ENABLE_MFA_STYLE}${SITE_TABLES_STYLE}</style><script>${SITE_TABLES_SCRIPT}</script>`;
}

/**
 * CloudPanel draws every header link alike: all grey, or all white in the dark
 * theme. `href` is the current one's, or "" on a page that is under neither.
 */
export function currentPageStyle(href: string): string {
  const link = ".header .nav-link-container > a";
  return `<style>html.dark body ${link}:not(.clp-root-shell-nav):not(:hover) { color: var(--clp-text-secondary); }
          body ${link}[href="${href}"]:not(:hover) { color: #212529; }
          html.dark body ${link}[href="${href}"]:not(.clp-root-shell-nav):not(:hover) { color: var(--clp-text); }</style>`;
}

/** Only for the frontend's header; the Admin Area's has no such links. */
export function currentPageSnippet(on: boolean): string {
  if (!on) return "";
  return `
          {% set clp_addons_route = app.request.attributes.get('_route')|default('') %}
          {% set clp_addons_page = clp_addons_route == 'clp_dashboard' ? path('clp_dashboard') : (clp_addons_route starts with 'clp_site' ? path('clp_sites') : '') %}
          ${currentPageStyle("{{ clp_addons_page }}")}`;
}

/** Both headers carry the same opening tag; only Admin gets the sidebar rules. */
const HEADER_TEMPLATES = [TEMPLATES.header, TEMPLATES.adminHeader];

export { sitesSnippet };

export const PANEL_TWEAKS_TARGETS: AddonTarget[] = [
  ...sslTargets(() => storedTweaks().autoSsl),
  {
    slug: "login-device-theme",
    template: TEMPLATES.loginLayout,
    // The shared layout every unauthenticated page extends (login, two-factor).
    // Injecting into its <head> runs before the stylesheets load, so a dark
    // device never paints the white default first.
    anchorBefore: "{% block stylesheets %}",
    required: true,
    snippet: () => deviceThemeSnippet(storedTweaks().deviceTheme),
  },
  {
    slug: "sites-table",
    template: TEMPLATES.sites,
    anchorBefore: ANCHORS.sitesTable,
    // Not required: a CloudPanel release that renames this card should cost the
    // sites table its enhancements, not stop the addon -- and with it the login
    // theme -- from being enabled at all.
    required: false,
    snippet: (url) => sitesSnippet(url),
  },
  ...HEADER_TEMPLATES.map((template, index) => ({
    slug: index === 0 ? "header-frontend" : "header-admin",
    template,
    // Ahead of the header rather than inside it, so one anchor serves both of
    // CloudPanel's headers and neither depends on what is in them.
    anchorBefore: '<header class="header d-flex">',
    required: false,
    snippet: () => {
      const { panelMobile, currentPage } = storedTweaks();
      return panelMobileSnippet(panelMobile, index === 1) + currentPageSnippet(currentPage && index === 0);
    },
  })),
  ...brandingTargets(),
];
