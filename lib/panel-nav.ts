import type { AddonTarget } from "./addon-target";
import { SITE_EMBED_SCRIPT, SITE_EMBED_STYLE } from "./shadow-embed";
import { esc, escJs } from "./app-http";
import { RELEASES_URL, UPDATE_STYLE, updateNoticeHtml } from "./update-ui";
import HEADER_WRAP_STYLE from "./assets/header-wrap.css" with { type: "text" };
import PANEL_UPDATE_STYLE from "./assets/panel-update.css" with { type: "text" };
import HEADER_UPDATE_SCRIPT from "./assets/header-update.client.js" with { type: "text" };
import ADDONS_BADGE_STYLE from "./assets/addons-badge.css" with { type: "text" };
import SETUP_GUIDE_LOADER from "./assets/setup-guide-loader.client.js" with { type: "text" };

export function headerUpdateScript(addonsUrl = "/addons/"): string {
  const baseUrl = addonsUrl.replace(/\/+$/, "");
  return HEADER_UPDATE_SCRIPT
    .replace("RELEASES_URL", () => escJs(RELEASES_URL))
    .replace("STATUS_URL", () => escJs(`${baseUrl}/api/update?panel=1`));
}

/**
 * CloudPanel lays its header out as one non-wrapping flex row of a fixed 75px,
 * sized for the three things in it: a 235px logo, the navigation, and the
 * tools. Nothing else fits, and nothing moves onto a second line. Flattening
 * the right-hand wrapper makes its children items of the header itself, which
 * is what lets the row wrap at all.
 */
export function headerWrapStyle(header: string): string {
  return HEADER_WRAP_STYLE.split(".HEADER_SCOPE").join(header);
}

// Scoped to the class the notice's own script adds, so a panel with no update
// waiting is shaped exactly as CloudPanel drew it. What a narrow screen wants
// from the header on any other day is a Panel Tweaks switch.
const PANEL_UPDATE_CSS = UPDATE_STYLE + headerWrapStyle(".header.clp-addons-has-update") + PANEL_UPDATE_STYLE;

/** What CloudPanel's header needs to draw a waiting update; the snippet asks for it rather than carrying it on every page. */
export function panelUpdateParts(): { css: string; html: string } {
  return { css: PANEL_UPDATE_CSS, html: updateNoticeHtml("") };
}

function updateSnippet(url: string): string {
  return `<script>${headerUpdateScript(url)}</script>`;
}

/** Asks on each of CloudPanel's pages for the Addons link's badge and whether the Setup guide has a pop-up or a way back to show; the guide itself loads only then. */
const GUIDE_SNIPPET = `<script>${SETUP_GUIDE_LOADER}clpGuide.start();</script>`;

/** Who CloudPanel drew the page for, so the loader draws no other administrator's badge. */
const VIEWER = "{{ app.user.userName|e('html_attr') }}";

export function headerTarget(): AddonTarget {
  return {
    slug: "header-nav",
    template: TEMPLATES.header,
    anchorAfter: `<a href="{{ path('clp_sites') }}" title="{% trans %}Sites{% endtrans %}">{% trans %}Sites{% endtrans %}</a>`,
    required: true,
    snippet: (url) => `
      {% if is_granted('ROLE_ADMIN') %}
      <a href="${esc(url)}" class="clp-addon-nav" data-user="${VIEWER}" title="Addons">Addons</a>
      <style>${ADDONS_BADGE_STYLE}</style>
      ${updateSnippet(url)}
      ${GUIDE_SNIPPET}
      {% endif %}`,
  };
}

// CloudPanel lays its site tabs out as inline blocks inside a 1200px-limited
// container, sized for exactly the tabs it ships. An addon's tab is the
// eleventh, and at 1280px it would wrap onto a second row.
//
// Widening the container only moves the break to the next addon, so the strip
// becomes one row that scrolls instead. The site-information blocks above it
// are the other half of the same problem: they are a non-wrapping flex row of
// 200px-minimum boxes, which overflows the page on a phone whatever the tabs
// do.
import SITE_LAYOUT_STYLE from "./assets/site-layout.css" with { type: "text" };
import SITE_LAYOUT_SCRIPT from "./assets/site-layout.client.js" with { type: "text" };
import { TEMPLATES } from "./panel-anchors";

/**
 * Injected by the manager rather than by the addon that adds the tab, so two
 * addons adding tabs cannot emit these rules twice.
 */
export function siteLayoutTarget(): AddonTarget {
  return {
    slug: "site-layout",
    template: TEMPLATES.siteTabs,
    anchorBefore: '<div class="tab-container">',
    required: true,
    snippet: () => `<style>${SITE_LAYOUT_STYLE}${SITE_EMBED_STYLE}</style>
<script>${SITE_LAYOUT_SCRIPT}
${SITE_EMBED_SCRIPT}</script>
`,
  };
}

/**
 * Tells an administrator without 2FA about the wait before setting it up. Under
 * the button rather than after the `endif`, which Security Keys' card anchors to.
 */
export function twoFactorTarget(): AddonTarget {
  return {
    slug: "two-factor-wait",
    template: TEMPLATES.accountSecurity,
    anchorAfter: `<a href="{{ path('clp_user_security_enable_mfa') }}" class="btn btn-blue btn-lg">{% trans %}Enable Two-Factor Authentication{% endtrans %}</a>`,
    required: false,
    snippet: () => `
            {% if is_granted('ROLE_ADMIN') %}
            <p style="margin:16px 0 0;font-size:14px;color:var(--clp-text-secondary,#6c757d)">New 2FA can confirm protected addon changes after 24 hours.</p>
            {% endif %}`,
  };
}

/** The Admin Area uses its own header without the frontend navigation. */
export function adminHeaderTarget(): AddonTarget {
  return {
    slug: "admin-header-update",
    template: TEMPLATES.adminHeader,
    anchorBefore: "</header>",
    required: false,
    snippet: (url) => `
      {% if is_granted('ROLE_ADMIN') %}
      ${updateSnippet(url)}
      ${GUIDE_SNIPPET}
      {% endif %}`,
  };
}
