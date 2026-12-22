import type { AddonTarget } from "../../../lib/addon-target";
import { NAMESERVER_NOTICE_JS } from "../../../lib/nameserver-notice";
import { siteTabTarget } from "../../../lib/site-tab-target";
import SCRIPT from "./nameservers.client.js" with { type: "text" };
import { ANCHORS, TEMPLATES } from "../../../lib/panel-anchors";
import { CUSTOM_DOMAIN_TARGET } from "./custom-domain";

/** Above the certificates card, where flash messages also sit, on every site's SSL/TLS tab. */
function nameserversSnippet(addonUrl: string): string {
  return `
        <div data-clp-dns-site data-domain="{{ site.domainName }}"></div>
        <script>${NAMESERVER_NOTICE_JS}\n${SCRIPT.replaceAll("DNS_ADDON_URL", JSON.stringify(addonUrl))}</script>`;
}

export const DNS_TARGETS: AddonTarget[] = [
  siteTabTarget("dns", { required: false }),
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
