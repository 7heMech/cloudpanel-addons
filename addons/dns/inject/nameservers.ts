import type { AddonTarget } from "../../../lib/addon-target";
import { NAMESERVER_NOTICE_JS } from "../../../lib/nameserver-notice";
import { ADDON_SITE_TABS } from "../../../lib/site-context";
import SCRIPT from "./nameservers.client.js" with { type: "text" };
import { ANCHORS, TEMPLATES } from "../../../lib/panel-anchors";
import { CUSTOM_DOMAIN_TARGET } from "./custom-domain";

const TAB_LABEL = ADDON_SITE_TABS.find((tab) => tab.slug === "dns")!.label;

/** Above the certificates card, where flash messages also sit, on every site's SSL/TLS tab. */
function nameserversSnippet(addonUrl: string): string {
  return `
        <div data-clp-dns-site data-addon-url="${addonUrl}" data-domain="{{ site.domainName }}" data-status-url="${addonUrl}/api/site?domain={{ site.domainName|url_encode }}"></div>
        <script>${NAMESERVER_NOTICE_JS}\n${SCRIPT}</script>`;
}

export const DNS_TARGETS: AddonTarget[] = [
  {
    // Shares the Git, Maintenance and Staging tabs' anchor. anchorAfter
    // snippets insert in reverse addon order, giving Logs, DNS, Git,
    // Maintenance, Staging — matching ADDON_SITE_TABS.
    slug: "site-tab",
    template: TEMPLATES.siteTabs,
    anchorAfter: ANCHORS.siteLogsTab,
    required: false,
    snippet: (url) => `
        <li{% if not is_granted('ROLE_ADMIN') %} data-clp-delegated-tab="dns" hidden{% endif %}>
          <a href="${url}?domain={{ site.domainName|url_encode }}">${TAB_LABEL}</a>
        </li>`,
  },
  {
    slug: "site-nameservers",
    template: TEMPLATES.siteCertificates,
    anchorBefore: '<div class="card card-table">',
    // A panel release that changes this card costs the notice, not the addon.
    required: false,
    snippet: nameserversSnippet,
  },
  CUSTOM_DOMAIN_TARGET,
];
