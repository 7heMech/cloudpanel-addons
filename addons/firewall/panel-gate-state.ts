/**
 * Panel access as it is stored, for what follows it: port 8443 in ufw and at
 * Hetzner and netcup. It imports nothing of Firewall's that reads the gate, so
 * each of those can import it.
 */
import { addonStateDir, ROOT_UID } from "../../lib/paths";
import { readState } from "../../lib/root-state";
import { isRoute, type PanelRoute } from "./panel-access";

export const PANEL_GATE_STATE = `${addonStateDir("firewall")}/panel-gate.json`;

export interface GateState {
  /** Either locked level: 8443 answers only loopback, and Hetzner and netcup close it. */
  on: boolean;
  /** "domain" for Only through its domain; absent while on is Cloudflare Access. */
  level?: "domain";
  /** Level 2's domain, the way it came in, and whether it is CloudPanel's custom domain, whose vhost then admits only that way. */
  domain?: string;
  route?: PanelRoute;
  custom?: boolean;
  /** Cloudflare Access's hostname, and while it is not on, that of what Cloudflare still has of it. */
  hostname?: string;
  zoneId?: string;
  accountId?: string;
  connectionId?: string;
  certId?: string;
  policyId?: string;
  appId?: string;
  /** The application and Bypass policy that let Let's Encrypt reach /.well-known/acme-challenge/ past Access. */
  acmeAppId?: string;
  acmePolicyId?: string;
  /** Set while Cloudflare Access is not on but Cloudflare still has objects it made. */
  leftover?: boolean;
  /** What the last look at Cloudflare found wrong, and when. */
  drift?: string[];
  checkedAt?: string;
  /** What its token lacked then, and where that is edited; the page asks again, since it is the one thing fixed at Cloudflare in a moment. */
  lacking?: { text: string; editUrl: string };
}

export function readGate(paths: { stateFile: string; rootUid: number }): GateState {
  const raw = readState<Partial<GateState> | null>(paths.stateFile, paths.rootUid, () => null);
  if (!raw || typeof raw !== "object") return { on: false };
  const on = raw.on === true;
  if (on && raw.level === "domain") return { ...raw, on, level: "domain", route: isRoute(raw.route) ? raw.route : "direct" };
  return { ...raw, on, level: undefined };
}

/** The one name 8443 answers for while locked. */
export function lockedHost(state: GateState): string {
  return (state.level === "domain" ? state.domain : state.hostname) ?? "";
}

/** Whether either locked level is in force, which closes 8443 at Hetzner and netcup too. */
export function panelGateOn(options: { paths?: { stateFile?: string; rootUid?: number } } = {}): boolean {
  return readGate({ stateFile: options.paths?.stateFile ?? PANEL_GATE_STATE, rootUid: options.paths?.rootUid ?? ROOT_UID }).on;
}
