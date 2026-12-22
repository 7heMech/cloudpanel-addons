import type { AddonTarget } from "./addon-target";
import { esc } from "./app-http";
import { DELEGATED_ADDONS, type SiteTabAddon } from "./delegated-addons";
import { ANCHORS, TEMPLATES } from "./panel-anchors";

/** Opens a Twig condition holding on these CloudPanel site types; close it with `{% endif %}`. */
export function twigSiteTypes(siteTypes: readonly string[]): string {
  return `{% if site.type in [${siteTypes.map((type) => `'${type}'`).join(", ")}] %}`;
}

/**
 * The addon's tab in CloudPanel's site pages, from its `DELEGATED_ADDONS` entry.
 * Administrators get it as it is; for anyone else it starts hidden, and the
 * site embed loader reveals it once `/addons/api/my-access` confirms a grant
 * on that site. `required: false` lets the addon install when CloudPanel's tab
 * strip cannot be patched.
 */
export function siteTabTarget(addon: SiteTabAddon, options: { required?: boolean } = {}): AddonTarget {
  const { siteManagerOnly, siteTab } = DELEGATED_ADDONS[addon];
  const { label, siteTypes } = siteTab!;
  const conditions = [
    ...(siteManagerOnly ? ["{% if is_granted('ROLE_ADMIN') or is_granted('ROLE_SITE_MANAGER') %}"] : []),
    ...(siteTypes ? [twigSiteTypes(siteTypes)] : []),
  ];
  return {
    slug: "site-tab",
    template: TEMPLATES.siteTabs,
    anchorAfter: ANCHORS.siteLogsTab,
    required: options.required ?? true,
    snippet: (url) => `
        ${conditions.join("")}<li{% if not is_granted('ROLE_ADMIN') %} data-clp-delegated-tab="${addon}" hidden{% endif %}>
          <a href="${url}?domain={{ site.domainName|url_encode }}">${esc(label)}</a>
        </li>${conditions.map(() => "{% endif %}").join("")}`,
  };
}
