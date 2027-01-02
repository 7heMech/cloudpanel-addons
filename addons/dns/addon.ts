import { rmSync } from "node:fs";
import { defineAddon } from "../../lib/addon-definition";
import { queueAddonPass } from "../../lib/job-store";
import { tryRun } from "../../lib/command";
import { lookFile } from "../../lib/addresses";
import { executeDnsAction, runDnsAction, type DnsActionOptions } from "./action";
import { DNS_PASS } from "./address-watch";
import { handle } from "./app/index";
import { DNS_TARGETS } from "./inject/nameservers";
import { DNS_ACTIONS, DNS_SETUP } from "./setup";

export const DNS_ADDON = defineAddon({
  name: "dns",
  title: "DNS",
  description: "Keep each domain's HTTP and Mail DNS roles in sync across Cloudflare or PowerDNS, with optional Mailcow integration.",
  docs: "docs/dns.md",
  disabling: ["DNS records, zones and Mailcow domains stay as they are, and nothing keeps them in sync. For a deleted site's records, choose Remove records in DNS first; delete any others at your DNS provider.",
    "Certificates DNS got stay on their sites but are no longer renewed. Before they end, request a Let's Encrypt certificate under each site's SSL/TLS."],
  added: "2.0.0",
  changed: [
    { in: "2.7.0", note: "Sites whose DNS it writes share one certificate that names no subdomain, renewed through DNS." },
    { in: "2.6.0", note: "One Cloudflare token now serves every addon, and DNS finds and follows the public address of a server behind a router." },
    { in: "2.5.0", note: "PowerDNS is a new provider, web and mail have separate profiles, and DMARC is a setting." },
  ],
  targets: DNS_TARGETS,
  setup: DNS_SETUP,
  actionNeeded: DNS_ACTIONS,
  handler: handle,
  action: runDnsAction,
  // From the page a new site lands on and from its SSL/TLS page, by whoever
  // can open them; root refuses a site that is not the caller's.
  selfScopedRoutes: ["GET /api/session", "POST /api/provision", "POST /api/certificate", "GET /api/site"],
  withdrawn: () => {
    tryRun("systemctl", ["stop", "clp-addon-dns-reconcile"]);
    // Nothing keeps the address found current any more, and others read it.
    rmSync(lookFile(), { force: true });
  },
  newSites: {
    label: "DNS",
    run: async (options) => {
      const { joined } = await executeDnsAction(["sync-sites"], (options ?? {}) as DnsActionOptions) as { joined: string[] };
      return joined.length ? `${joined.join(", ")} joined the default DNS roles` : null;
    },
  },
  certificates: {
    label: "DNS",
    run: async (options) => {
      const { line } = await executeDnsAction(["sync-panel-host"], (options ?? {}) as DnsActionOptions) as { line: string | null };
      return line;
    },
  },
  repair: {
    label: "DNS",
    run: () => {
      queueAddonPass(DNS_PASS);
      return null;
    },
  },
});
