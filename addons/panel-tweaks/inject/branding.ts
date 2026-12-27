// Theme & Branding on CloudPanel's own pages: one block in the head of each of
// its three layouts, and one in the footer.
//
// Everything the operator wrote is inside `{% verbatim %}`, and `branding.ts`
// refuses the one word that would end it, so none of it is read as Twig.
// Images are not inlined: the block names them under the addon's mount, where
// they are answered before the session gate because the login page has none.

import type { AddonTarget } from "../../../lib/addon-target";
import LOGO_SCRIPT from "./branding-logo.client.js" with { type: "text" };
import FOOTER_SCRIPT from "./branding-footer.client.js" with { type: "text" };
import { TEMPLATES } from "../../../lib/panel-anchors";
import { DEFAULT_PANEL_TWEAKS_PATHS, readTweaks } from "../action";
import { DEFAULT_BRANDING, readBranding, twigSafe, type Branding } from "../branding";

/** Every layout's own scripts follow its stylesheets, so this is after them. */
export const HEAD_ANCHOR = "{% block javascript %}";
const FOOTER_ANCHOR = "    </ul>\n  </div>\n</footer>";

/** CloudPanel's footer keeps its language selector; the operator's items replace its links. */
const FOOTER_STYLE = ".footer ul:has(> .clp-tweaks-footer) > li:not(.locale-selector):not(.clp-tweaks-footer ~ li) { display: none; }";

function verbatim(markup: string): string {
  return markup && twigSafe(markup) ? `{% verbatim %}${markup}{% endverbatim %}` : "";
}

function storedBranding(): { on: boolean; branding: Branding } {
  try {
    return { on: readTweaks(DEFAULT_PANEL_TWEAKS_PATHS).branding, branding: readBranding(DEFAULT_PANEL_TWEAKS_PATHS) };
  } catch {
    return { on: false, branding: DEFAULT_BRANDING };
  }
}

export function brandingHeadSnippet(url: string, branding: Branding): string {
  const asset = (name: string) => name ? `${url}/branding/${name}` : "";
  const { logos } = branding;
  let head = "";
  const css: string[] = [];
  if (branding.customLogo) {
    if (logos.favicon) {
      const type = logos.favicon.endsWith(".svg") ? "image/svg+xml" : logos.favicon.endsWith(".ico") ? "image/x-icon" : "image/png";
      head += `<link rel="icon" type="${type}" href="${asset(logos.favicon)}" data-clp-tweaks>`;
    }
    // iPhones draw no SVG here; without this link they take the installable app's icon.
    const touch = [logos.markLight, logos.markDark].find((name) => name && !name.endsWith(".svg"));
    if (touch) head += `<link rel="apple-touch-icon" href="${asset(touch)}">`;
    const json = JSON.stringify({
      header: [asset(logos.headerLight), asset(logos.headerDark)],
      mark: [asset(logos.markLight), asset(logos.markDark)],
    });
    if (Object.values(logos).some(Boolean)) head += `<script>${LOGO_SCRIPT.replace("LOGOS_JSON", json)}</script>`;
    css.push(".logo img.clp-tweaks-logo { width: auto; max-width: 100%; object-fit: contain; }",
      ".header .logo img.clp-tweaks-logo { height: 31px; }");
  }
  if (!branding.showFooter) css.push("body > footer.footer { display: none !important; }");
  else if (branding.footerHtml.trim()) css.push(FOOTER_STYLE);
  if (branding.customCss && branding.css.trim()) css.push(branding.css.replace(/<\/style/gi, "<\\/style"));
  if (css.length) head += `<style data-clp-tweaks-branding>${css.join("\n")}</style>`;
  return verbatim(head);
}

export function brandingFooterSnippet(branding: Branding): string {
  if (!branding.showFooter || !branding.footerHtml.trim()) return "";
  return verbatim(`<li class="clp-tweaks-footer" hidden></li>${branding.footerHtml}<script>${FOOTER_SCRIPT}</script>`);
}

export function brandingTargets(): AddonTarget[] {
  const head = [TEMPLATES.layout, TEMPLATES.adminLayout, TEMPLATES.loginLayout].map((template, index): AddonTarget => ({
    slug: ["branding-head", "branding-head-admin", "branding-head-login"][index]!,
    template,
    anchorBefore: HEAD_ANCHOR,
    // A panel release that moves this costs the branding, not the addon.
    required: false,
    snippet: (url) => {
      const { on, branding } = storedBranding();
      return on ? brandingHeadSnippet(url, branding) : "";
    },
  }));
  return [...head, {
    slug: "branding-footer",
    template: TEMPLATES.footer,
    anchorBefore: FOOTER_ANCHOR,
    required: false,
    snippet: () => {
      const { on, branding } = storedBranding();
      return on ? brandingFooterSnippet(branding) : "";
    },
  }];
}
