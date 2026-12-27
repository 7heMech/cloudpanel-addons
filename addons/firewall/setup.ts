import { existsSync } from "node:fs";
import type { ActionNeeded, ActionNeededCheck, SetupCheck, SetupStep } from "../../lib/addon-definition";
import { listCloudflareSecrets } from "../../lib/cloudflare/store";
import { tableColumns, withPanelDb } from "../../lib/panel-db";
import { addonConfigFile, PANEL_DB } from "../../lib/paths";
import type { CloudSetupState } from "./cloud-firewall";
import { hetznerSetupState } from "./hetzner";
import { netcupSetupState } from "./netcup";
import { edgeActionNeeded, edgeSetupCheck, NOT_BEHIND_CLOUDFLARE, type EdgeOptions } from "./edge";
import { cloudflareOnlyCheck, sitesProxiedCheck, type SiteDnsOptions } from "./site-dns";
import { panelTunnelActionNeeded, type TunnelOptions } from "./panel-tunnel";
import { panelGateActionNeeded, panelGateSummary, type GateOptions, type PanelGateView } from "./panel-gate";

const HETZNER = "Hetzner Cloud Firewall";
const NETCUP = "netcup firewall";
const SITES = "/addons/firewall/#sites";
const DNS_SITES = { href: "/addons/dns/#sites", linkLabel: "Open DNS" };
const CARD = "/addons/firewall/#hetzner-card";
const NETCUP_CARD = "/addons/firewall/#netcup-card";
const GATE_CARD = "/addons/firewall/#panel-gate-card";
const EDGE_CARD = "/addons/firewall/#fw-edge-card";
/** Repair reads the provider every 15 minutes and records when; this many missed in a row is a credential it refuses, or a provider that does not answer. */
export const HETZNER_QUIET_MS = 60 * 60_000;

interface ProviderText { absent: string; noCredential: string; provider: string }

/**
 * Whether this server uses Cloudflare as far as the addons know: a saved
 * connection, or a site already held to it. Steps only Cloudflare users need
 * stay listed as not applying until then, and open once it is true.
 */
export function usesCloudflare(panelDb = PANEL_DB): boolean {
  if (listCloudflareSecrets().length) return true;
  return withPanelDb(panelDb, (db) => tableColumns(db, "site").has("allow_traffic_from_cloudflare_only")
    && db.query("SELECT 1 FROM site WHERE allow_traffic_from_cloudflare_only = 1 LIMIT 1").get() !== null);
}

function providerCheck(state: CloudSetupState, text: ProviderText, cloudflare: () => boolean): SetupCheck {
  if (!state.cloud) return { state: "na", reason: text.absent };
  if (!state.seen.web && !cloudflare()) return { state: "na", listed: true, reason: NOT_BEHIND_CLOUDFLARE };
  if (!state.token) return { state: "todo", reason: text.noCredential };
  if (state.seen.web === undefined) return { state: "todo", reason: `Open Firewall to read ${text.provider}'s switch` };
  if (state.seen.web && state.seen.stillOpen) return { state: "todo", reason: `Another firewall at ${text.provider} still lets everyone reach the sites` };
  if (state.seen.web) return { state: "done", reason: "Only Cloudflare reaches the sites" };
  return { state: "todo", reason: "Visitors who go around Cloudflare still reach this server" };
}

/** Hours since the provider was last read, once that is an hour or more while a credential is saved. */
function quietHours(state: CloudSetupState, now: number): number | null {
  if (!state.token || state.seenAt === null || now - state.seenAt < HETZNER_QUIET_MS) return null;
  return Math.floor((now - state.seenAt) / (60 * 60_000));
}

const hours = (n: number) => `${n} hour${n === 1 ? "" : "s"}`;

export function hetznerCheck(state: CloudSetupState, cloudflare = usesCloudflare): SetupCheck {
  return providerCheck(state, { absent: "This server is not on Hetzner Cloud", noCredential: "No Hetzner token is saved", provider: "Hetzner" }, cloudflare);
}

export function hetznerActions(state: CloudSetupState, now = Date.now()): ActionNeeded[] {
  const quiet = quietHours(state, now);
  if (quiet === null) return [];
  return [{
    title: "Hetzner does not answer the saved token",
    reason: `Firewall last read Hetzner ${hours(quiet)} ago, so its firewalls stop following Cloudflare's list; connect a new token if Hetzner no longer accepts this one`,
    href: CARD,
  }];
}

export function netcupCheck(state: CloudSetupState, cloudflare = usesCloudflare): SetupCheck {
  return providerCheck(state, { absent: "This server is not at netcup", noCredential: "netcup is not connected", provider: "netcup" }, cloudflare);
}

export function netcupActions(state: CloudSetupState, now = Date.now()): ActionNeeded[] {
  const quiet = quietHours(state, now);
  if (quiet === null) return [];
  return [{
    title: "netcup does not answer the saved sign-in",
    reason: `Firewall last read netcup ${hours(quiet)} ago, so its policies stop following Cloudflare's list; connect netcup again if it no longer accepts the sign-in`,
    href: NETCUP_CARD,
  }];
}

export function panelGateCheck(summary: Pick<PanelGateView, "level" | "hostname" | "domain">): SetupCheck {
  if (summary.level === "access") return { state: "done", reason: summary.hostname ? `Cloudflare Access sits in front of ${summary.hostname}` : "Cloudflare Access sits in front of CloudPanel" };
  if (summary.level === "domain") return { state: "done", reason: summary.domain ? `CloudPanel answers only through ${summary.domain}` : "CloudPanel answers only through its domain" };
  return { state: "todo", reason: "Anyone can reach CloudPanel's sign-in on port 8443" };
}

const siteDnsOptions = (options?: Record<string, unknown>): SiteDnsOptions => ({
  withPanel: () => hetznerSetupState().cloud || netcupSetupState().cloud, fresh: options?.fresh === true, ...options?.siteDns as Partial<SiteDnsOptions>,
});

/** The provider firewall that lets only Cloudflare reach every site. */
function providerCover(): string | null {
  const covers = ({ seen }: CloudSetupState) => Boolean(seen.web && !seen.stillOpen);
  return covers(hetznerSetupState()) ? HETZNER : covers(netcupSetupState()) ? NETCUP : null;
}

export const FIREWALL_SETUP: SetupStep[] = [
  {
    id: "sites-proxied", title: "Check that sites go through Cloudflare", href: SITES,
    why: "A site whose records are not proxied stops answering once direct visitors are refused. Skip this if some sites should stay reachable directly.",
    check: async (options) => ({ ...await sitesProxiedCheck(siteDnsOptions(options)), ...existsSync(addonConfigFile("dns")) ? DNS_SITES : {} }),
  },
  {
    id: "hetzner-firewall", title: HETZNER, href: CARD, hostSpecific: true,
    why: "If every site is proxied through Cloudflare, has Hetzner drop traffic that goes around it. Skip it if any site is not.",
    check: () => hetznerCheck(hetznerSetupState()),
  },
  {
    id: "netcup-firewall", title: NETCUP, href: NETCUP_CARD, hostSpecific: true,
    why: "If every site is proxied through Cloudflare, has netcup drop traffic that goes around it. Skip it if any site is not.",
    check: () => netcupCheck(netcupSetupState()),
  },
  {
    id: "sites-cloudflare-only", title: "Refuse visitors who go around Cloudflare", href: SITES,
    why: "Turn on Cloudflare only for each site that goes through Cloudflare. It then answers no one who comes to this server directly.",
    check: (options) => cloudflareOnlyCheck(siteDnsOptions(options), providerCover()),
  },
  {
    id: "cloudflare-edge", title: "Cloudflare edge defaults", href: EDGE_CARD, whileOff: "na",
    why: "Sets zone-wide SSL/TLS mode, Always Use HTTPS, Full SSL rules and WAF skip IPs once for the Cloudflare zones of your sites, new ones too.",
    check: (options) => edgeSetupCheck(options?.edge as EdgeOptions | undefined),
  },
  {
    id: "panel-gate", title: "Sign in only at CloudPanel's domain", href: GATE_CARD, requires: ["panel-hostname"],
    why: "Lets CloudPanel's sign-in answer only at its domain, optionally behind a Cloudflare Access email sign-in, and closes direct port 8443.",
    check: (options) => panelGateCheck(panelGateSummary(options?.gate as GateOptions | undefined)),
  },
];

export const FIREWALL_ACTIONS: ActionNeededCheck[] = [
  { id: "hetzner-token", check: () => hetznerActions(hetznerSetupState()) },
  { id: "netcup-sign-in", check: () => netcupActions(netcupSetupState()) },
  { id: "cloudflare-edge", check: (options) => edgeActionNeeded(options?.edge as EdgeOptions | undefined) },
  // Local files and the drift repair recorded; it never calls Cloudflare.
  { id: "panel-gate", title: "Panel access needs attention", href: GATE_CARD, check: (options) => panelGateActionNeeded(options?.gate as GateOptions | undefined) },
  { id: "panel-tunnel", title: "Cloudflare Tunnel needs attention", href: GATE_CARD, check: (options) => panelTunnelActionNeeded(options?.tunnel as TunnelOptions | undefined) },
];
