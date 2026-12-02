import type { AddonTarget } from "../../../lib/addon-target";
import { ADDON_SITE_TABS } from "../../../lib/site-context";
import { ANCHORS, TEMPLATES } from "../../../lib/panel-anchors";

const LABEL = ADDON_SITE_TABS.find((tab) => tab.slug === "maintenance")!.label;

export const MAINTENANCE_TARGETS: AddonTarget[] = [
  {
    slug: "site-tab",
    template: TEMPLATES.siteTabs,
    anchorAfter: ANCHORS.siteLogsTab,
    required: true,
    snippet: (url) => `
        <li{% if not is_granted('ROLE_ADMIN') %} data-clp-delegated-tab="maintenance" hidden{% endif %}>
          <a href="${url}?domain={{ site.domainName|url_encode }}">${LABEL}</a>
        </li>`,
  },
];
