import { callGatewayAction, type ActionResult } from "../../../lib/gateway-client";
import type { WebVerb } from "../../../lib/gateway-protocol";
import type { FirewallStatus } from "../protocols";
import type { FirewallCloudflareView } from "../action";
import type { CloudPendingView } from "../cloud-firewall";
import type { HetznerReview, HetznerView } from "../hetzner";
import type { NetcupSignIn, NetcupView } from "../netcup";
import type { GateReply, PanelGateView } from "../panel-gate";
import type { PanelLevel, PanelSeen } from "../panel-access";
import type { EdgePageView, EdgeReply } from "../edge";
import type { VisitorIpState } from "../visitor-ip";

export interface CloudflareSiteView {
  domain: string;
  enabled: boolean;
}

export interface FirewallPageState {
  sites: CloudflareSiteView[];
  autoEnableNewSites: boolean;
  visitorIp: VisitorIpState;
  /** Whether Nginx takes any client's word for its address, which Cloudflare only then checks. */
  forgeable: boolean;
  protocols: FirewallStatus | { error: string };
  hetzner: HetznerView | CloudPendingView;
  netcup: NetcupView | CloudPendingView;
  panelGate: PanelGateView | { error: string };
  cloudflareEdge: EdgePageView | { error: string };
  cloudflare: FirewallCloudflareView;
}

/** What the sites card shows after a change, without reading the rest of the page again. */
export type SitesReply = { changed: number } & Pick<FirewallPageState, "sites" | "forgeable" | "autoEnableNewSites">;
export type HetznerReply = { review: HetznerReview } | { notice: string };
export type NetcupPoll = { pending: true; interval: number } | { notice: string };

// Hetzner's and netcup's changes wait for their tasks to finish and for each site's DNS lookup.
// The gate waits for Cloudflare to deploy its certificate, and the tunnel for its package and connection; edge checks read across every zone.
const SLOW = new Set<WebVerb<"firewall">>([
  "hetzner-connect", "hetzner-disconnect", "hetzner-switch", "hetzner-ssh", "netcup-poll", "netcup-disconnect", "netcup-switch", "netcup-ssh",
  "panel-gate", "panel-gate-switch", "panel-tunnel", "edge-check", "edge-save", "edge-confirm", "edge-review-zones", "edge-zone-choice",
]);

async function call<T>(verb: WebVerb<"firewall">, args: string[] = [], input?: string): Promise<ActionResult<T>> {
  return callGatewayAction("firewall", verb, args, input, SLOW.has(verb) ? { timeout: 240_000 } : undefined);
}

export const firewallService = {
  async state(): Promise<ActionResult<FirewallPageState>> {
    return call<FirewallPageState>("list");
  },

  async setSites(domains: string[], enabled: boolean): Promise<ActionResult<SitesReply>> {
    return call<SitesReply>(
      "set",
      ["--enabled", enabled ? "yes" : "no"],
      JSON.stringify({ domains }),
    );
  },

  async setAutomatic(enabled: boolean): Promise<ActionResult<{ autoEnableNewSites: boolean }>> {
    return call<{ autoEnableNewSites: boolean }>("policy", ["--enabled", enabled ? "yes" : "no"]);
  },

  setVisitorIp(enabled: boolean): Promise<ActionResult<VisitorIpState>> {
    return call<VisitorIpState>("set-visitor-ip", [], JSON.stringify({ enabled }));
  },

  protocols(): Promise<ActionResult<FirewallStatus>> {
    return call<FirewallStatus>("protocols");
  },

  setProtocol(rule: { portRange: string; source: string; protocol: string; id?: number }): Promise<ActionResult<FirewallStatus>> {
    return call<FirewallStatus>("set-protocol", [], JSON.stringify(rule));
  },

  setProtocols(enabled: boolean): Promise<ActionResult<FirewallStatus>> {
    return call<FirewallStatus>("set-protocols", ["--enabled", enabled ? "yes" : "no"]);
  },

  hetzner(): Promise<ActionResult<HetznerView>> {
    return call<HetznerView>("hetzner");
  },

  netcup(): Promise<ActionResult<NetcupView>> {
    return call<NetcupView>("netcup");
  },

  /** The token reaches root on stdin only. */
  connectHetzner(token: string): Promise<ActionResult<HetznerReply>> {
    return call<HetznerReply>("hetzner-connect", [], JSON.stringify({ token }));
  },

  disconnectHetzner(): Promise<ActionResult<HetznerReply>> {
    return call<HetznerReply>("hetzner-disconnect");
  },

  connectNetcup(): Promise<ActionResult<NetcupSignIn>> {
    return call<NetcupSignIn>("netcup-connect");
  },

  pollNetcup(): Promise<ActionResult<NetcupPoll>> {
    return call<NetcupPoll>("netcup-poll");
  },

  disconnectNetcup(): Promise<ActionResult<HetznerReply>> {
    return call<HetznerReply>("netcup-disconnect");
  },

  setNetcup(enabled: boolean, confirm?: string, typed?: string): Promise<ActionResult<HetznerReply>> {
    return call<HetznerReply>("netcup-switch", ["--enabled", enabled ? "yes" : "no"], JSON.stringify({ confirm, typed }));
  },

  /** `seen` is how the asking request came in, which root reads the way in from. */
  panelGate(seen: PanelSeen): Promise<ActionResult<PanelGateView>> {
    return call<PanelGateView>("panel-gate", [], JSON.stringify({ seen }));
  },

  /** `seen` is how the asking request came in, which level 2 locks to. */
  setPanelGate(level: PanelLevel, seen: PanelSeen, confirm?: string): Promise<ActionResult<GateReply>> {
    return call<GateReply>("panel-gate-switch", ["--level", level], JSON.stringify({ confirm, seen }));
  },

  setPanelTunnel(enabled: boolean, confirm?: string): Promise<ActionResult<GateReply>> {
    return call<GateReply>("panel-tunnel", ["--enabled", enabled ? "yes" : "no"], JSON.stringify({ confirm }));
  },

  setHetzner(enabled: boolean, confirm?: string, typed?: string): Promise<ActionResult<HetznerReply>> {
    return call<HetznerReply>("hetzner-switch", ["--enabled", enabled ? "yes" : "no"], JSON.stringify({ confirm, typed }));
  },

  setProviderSsh(provider: "hetzner" | "netcup", enabled: boolean): Promise<ActionResult<{ notice: string }>> {
    return call(`${provider}-ssh`, ["--enabled", enabled ? "yes" : "no"]);
  },

  checkEdge(): Promise<ActionResult<{ notice: string; applied: number; held: number; conflicts: number; errors: number }>> {
    return call("edge-check");
  },

  saveEdge(body: Record<string, unknown>): Promise<ActionResult<EdgeReply>> {
    return call<EdgeReply>("edge-save", [], JSON.stringify(body));
  },

  confirmEdge(token: string): Promise<ActionResult<EdgeReply>> {
    return call<EdgeReply>("edge-confirm", [], JSON.stringify({ token }));
  },

  reviewEdgeZones(zoneKeys: unknown): Promise<ActionResult<EdgeReply>> {
    return call<EdgeReply>("edge-review-zones", [], JSON.stringify({ zoneKeys }));
  },

  chooseEdgeZone(body: Record<string, unknown>): Promise<ActionResult<EdgeReply>> {
    return call<EdgeReply>("edge-zone-choice", [], JSON.stringify(body));
  },
};
