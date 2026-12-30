import { rmSync } from "node:fs";
import { defineAddon } from "../../lib/addon-definition";
import { queueAddonPass } from "../../lib/job-store";
import { tryRun } from "../../lib/command";
import { LOOKS_FILE } from "../../lib/addresses";
import { executeDnsAction, runDnsAction, type DnsActionOptions } from "./action";
import { handle } from "./app/index";
import { DNS_TARGETS } from "./inject/nameservers";
import { DNS_ACTIONS, DNS_SETUP } from "./setup";

export const DNS_ADDON = defineAddon({
  name: "dns",
  title: "DNS",
  description: "Keep each domain's HTTP and Mail DNS roles in sync across Cloudflare or PowerDNS, with optional Mailcow integration.",
  docs: "docs/dns.md",
  disabling: ["DNS records, zones and Mailcow domains stay as they are, and nothing keeps them in sync. For a deleted site's records, choose Remove records in DNS first; delete any others at your DNS provider."],
  added: "2.0.0",
  changed: [
    { in: "2.6.0", note: "Behind a router, DNS finds and follows the public IPv4 or a DDNS hostname. Sites on a Cloudflare Tunnel wait for your review." },
    { in: "2.5.0", note: "PowerDNS is a new provider, web and mail have separate profiles, and DMARC is a setting." },
  ],
  targets: DNS_TARGETS,
  setup: DNS_SETUP,
  actionNeeded: DNS_ACTIONS,
  handler: handle,
  action: runDnsAction,
  // From the page a new site lands on and from its SSL/TLS page, by whoever
  // can open them; root refuses a site that is not the caller's.
  selfScopedRoutes: ["GET /api/session", "POST /api/provision", "GET /api/site"],
  withdrawn: () => {
    tryRun("systemctl", ["stop", "clp-addon-dns-reconcile"]);
    // Nothing keeps the address found current any more, and others read it.
    rmSync(LOOKS_FILE, { force: true });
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
      queueAddonPass({ addon: "dns", verb: "reconcile", description: "Check and enforce DNS for CloudPanel sites", runtime: 1800 });
      return null;
    },
  },
});
