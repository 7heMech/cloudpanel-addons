import { defineAddon } from "../../lib/addon-definition";
import { queueAddonPass } from "../../lib/job-store";
import { tryRun } from "../../lib/command";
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
    { in: "2.5.0", note: "DNS now splits into Sites, Profiles, Mailcow, Settings and Activity tabs (with a first-run card before a DNS provider is connected), and supports PowerDNS Authoritative API v1 alongside Cloudflare." },
    { in: "2.5.0", note: "DNS profiles now separate a domain's HTTP role (a profile, or DNS-only) from its independent Mail role (None, Mailcow, Google Workspace, DMARC, or custom record templates). Existing combined profiles such as Web and Mailcow split automatically on upgrade without changing live DNS records, and Mailcow has its own tab behind a Connect Mailcow card until linked." },
    { in: "2.5.0", note: "A domain keeps the DMARC it has. A Mail profile sets DMARC in a section of its own: the level and a report address, added only where a domain has none. It no longer replaces another policy, or a CNAME to a hosted DMARC service, unless you turn on Also replace DMARC that domains already have. A new record for a subdomain that is weaker than its zone's policy waits for your review." },
    { in: "2.5.0", note: "Redirects moved to the standalone Redirects addon. To keep mail at a domain with no site, add it under Sites with Add domain and give it a Mail role; a redirect that had mail becomes a DNS-only domain on upgrade." },
    { in: "2.5.0", note: "Cloudflare zone-wide edge settings (SSL/TLS mode, Always Use HTTPS, Let's Encrypt and webmail Full SSL rules, and WAF skip IPs) moved out of DNS profiles into Firewall's Cloudflare edge tab; on upgrade, approve them there once. Cloudflare connections are now shared across DNS, Redirects and Firewall, and each shows its token's permissions (a token made before 2.0.0-rc.10 needs API Tokens: Read in Cloudflare to show them)." },
    { in: "2.5.0", note: "Connect Cloudflare now asks for what the page you open it from and your other enabled addons use, and you can tick more. The Cloudflare Access and Tunnel permissions reach the whole account, not only the zones you pick, so they are asked for only when you set those up in Firewall. Saved tokens keep what they have." },
    { in: "2.5.0", note: "Each site now has a DNS tab and an upgraded SSL/TLS status card. Administrators can delegate site-scoped Read or Site Write DNS access (including safe verification TXT records and Let's Encrypt retries on self-signed sites) to Site Managers and Users under Addons -> Access." },
    { in: "2.5.0", note: "CloudPanel's domain: DNS points it at this server, proxies it (or hands off to a proxied wildcard) once the certificate is issued, and adds a Random button, zone suggestions, and an option to write the record first to CloudPanel's Admin -> Settings Custom Domain form." },
    { in: "2.5.0", note: "New installs' Web preset writes an apex-only *.{domain} wildcard instead of www, and DNS removes a subdomain site's own A, AAAA and CNAME records once an unobstructed matching wildcard covers it." },
    { in: "2.5.0", note: "With Panel Tweaks' automatic SSL on, a new site whose DNS zone was just created waits for its nameservers (shown to copy) instead of requesting a certificate that would fail. With DNS on Automatic, self-signed sites made outside Create Site in the last 15 minutes, such as with clpctl, are queued for a certificate once DNS is ready." },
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
