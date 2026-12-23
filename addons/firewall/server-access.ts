/**
 * Server access: Panel access, and port 8443 in ufw and at Hetzner and netcup,
 * which follows it: closed at either locked level, open at Open. Panel access
 * changes first, then ufw and the providers, either way, so 8443 never closes at
 * the provider while it is Open and never opens there while it is locked; the
 * operation lock and the gate's are held throughout, so no other change comes
 * in between. A provider that fails leaves Panel access as it is; repair
 * brings 8443 in line later. See "Port 8443 at the provider" in
 * docs/decisions/firewall.md.
 */
import { failAction } from "../../lib/action";
import { fatal, log } from "../../lib/log";
import { errorMessage } from "../../lib/errors";
import { tryRun } from "../../lib/command";
import { cloudflareEdgeActive, reconcileCloudflareEdge, type EdgeOptions } from "./edge";
import { followGateHetzner, hetznerGateClosed, holdHetznerLockSync, hetznerSetupState, syncHetzner, type HetznerOptions } from "./hetzner";
import { followGateNetcup, holdNetcupLockSync, netcupGateClosed, netcupSetupState, syncNetcup, type NetcupOptions } from "./netcup";
import {
  cleanUpPanelGate, panelGateOffLocally, panelGateUsesCloudflare, setPanelGate, syncPanelGate, withPanelGateLocks, type GateOptions, type GateReply, type PanelFollowers,
} from "./panel-gate";
import { panelGateOn } from "./panel-gate-state";
import type { PanelLevel, PanelSeen } from "./panel-access";
import { FirewallTimeoutError, syncFirewall, type FirewallOptions } from "./protocols";

export interface ServerAccessOptions {
  gate?: GateOptions;
  hetzner?: HetznerOptions;
  netcup?: NetcupOptions;
  protocols?: FirewallOptions;
  edge?: EdgeOptions;
  now?: () => number;
}

/** What the gateway leaves the switch in all: the gate's own wait, then the providers. */
const ACTION_BUDGET_MS = 225_000;
/** What disabling Firewall waits for its child process, less a margin. */
const CLEANUP_BUDGET_MS = 100_000;
/** A provider that starts with less time left than this waits for the next repair. */
const PROVIDER_MIN_MS = 60_000;

const sentence = (line: string) => /[.]$/.test(line) ? line : `${line}.`;

/** Where 8443 does not follow yet: `error` is why, or null when time ran out before it was tried. */
export interface Unfollowed { name: string; error: string | null }

/** Brings 8443 in ufw and at each connected provider in line with the gate as it is now: a line for each provider that changed, and what it could not. */
export async function followPanelGate(
  options: ServerAccessOptions = {},
  deadline = (options.now ?? Date.now)() + ACTION_BUDGET_MS,
): Promise<{ lines: string[]; unfollowed: Unfollowed[] }> {
  const now = options.now ?? Date.now;
  const lines: string[] = [];
  const unfollowed: Unfollowed[] = [];
  try { syncFirewall("apply", { ...options.protocols, gate: options.gate, now: options.protocols?.now ?? now }, deadline); }
  catch (error) {
    unfollowed.push({
      name: "this server's ufw",
      error: error instanceof FirewallTimeoutError ? null : errorMessage(error).replace(/\.$/, ""),
    });
  }
  const hetzner = { ...options.hetzner, gate: options.gate };
  const netcup = { ...options.netcup, gate: options.gate };
  const providers: [string, () => boolean, () => Promise<string | null>][] = [
    ["Hetzner", () => hetznerSetupState(hetzner).token, () => followGateHetzner(hetzner, deadline)],
    ["netcup", () => netcupSetupState(netcup).token, () => followGateNetcup(netcup, deadline)],
  ];
  for (const [name, connected, follow] of providers) {
    try { if (!connected()) continue; } catch { /* follow says what is wrong */ }
    if (deadline - now() < PROVIDER_MIN_MS) {
      unfollowed.push({ name, error: null });
      continue;
    }
    try {
      const line = await follow();
      if (line) lines.push(sentence(line));
    } catch (error) {
      unfollowed.push({ name, error: errorMessage(error).replace(/\.$/, "") });
    }
  }
  return { lines, unfollowed };
}

const repairLine = ({ name, error }: Unfollowed) => error === null
  ? `Port 8443 at ${name} follows it at the next repair.`
  : `Port 8443 at ${name} does not follow it yet: ${error}; repair tries again.`;

/** What the review says of the providers, from what they last showed: only lines that are sure to hold. */
function followersOf(options: ServerAccessOptions): PanelFollowers {
  const followers: PanelFollowers = { on: [], closed: [] };
  const providers: [string, () => ReturnType<typeof hetznerSetupState>, () => boolean][] = [
    ["Hetzner", () => hetznerSetupState(options.hetzner), () => hetznerGateClosed(options.hetzner)],
    ["netcup", () => netcupSetupState(options.netcup), () => netcupGateClosed(options.netcup)],
  ];
  for (const [name, setup, closed] of providers) {
    try {
      const state = setup();
      if (!state.token) continue;
      if (state.seen.web) followers.on.push(name);
      if (closed()) followers.closed.push(name);
    } catch { /* the card says what is unreadable */ }
  }
  return followers;
}

/** The Panel access choice, with 8443 at the providers following a confirmed change. */
export async function switchPanelGate(level: PanelLevel, confirm: unknown, options: ServerAccessOptions = {}, seen: PanelSeen | null = null): Promise<GateReply> {
  if (typeof confirm !== "string") return setPanelGate(level, confirm, options.gate, seen, followersOf(options));
  const deadline = (options.now ?? Date.now)() + ACTION_BUDGET_MS;
  return withPanelGateLocks("panel gate", async () => {
    const was = panelGateOn(options.gate);
    let reply: GateReply;
    try {
      reply = await setPanelGate(level, confirm, options.gate, seen, followersOf(options));
    } catch (error) {
      // Open can be in force although clearing the custom domain's vhost failed, and 8443 follows what is in force.
      if (was && !panelGateOn(options.gate)) await followPanelGate(options, deadline);
      throw error;
    }
    if ("review" in reply) return reply;
    const { lines, unfollowed } = await followPanelGate(options, deadline);
    return { notice: [reply.notice, ...lines, ...unfollowed.map(repairLine)].join(" ") };
  }, options.gate);
}

/** Whether Hetzner or netcup may still keep 8443 closed while Panel access is Open, which disabling Firewall then opens. */
export function gateClosedAtProvider(options: ServerAccessOptions = {}): boolean {
  try { return hetznerGateClosed(options.hetzner) || netcupGateClosed(options.netcup); } catch { return true; }
}

/**
 * Run by disabling Firewall, which sets Panel access to Open: opens 8443 at
 * the providers again as Open calls for, then deletes what Cloudflare still
 * has of Cloudflare Access. No repair follows, so what is left fails.
 */
export async function cleanUpServerAccess(options: ServerAccessOptions = {}): Promise<{ notice: string }> {
  const deadline = (options.now ?? Date.now)() + CLEANUP_BUDGET_MS;
  return withPanelGateLocks("panel-gate-cleanup", async () => {
    if (panelGateOn(options.gate)) failAction("Panel access is not Open; set it to Open first");
    const { lines, unfollowed } = await followPanelGate(options, deadline);
    const problems = unfollowed.map(({ name, error }) =>
      `Port 8443 at ${name} may still be closed${error ? `: ${error}` : ", as time ran out"}; open it there, or enable Firewall again to retry.`);
    let notice = "";
    try { notice = (await cleanUpPanelGate(options.gate)).notice; } catch (error) { problems.unshift(errorMessage(error)); }
    if (problems.length) failAction([...problems, ...lines].join(" "));
    return { notice: [notice, ...lines].join(" ") };
  }, options.gate);
}

/** Whether `syncProviders` has anyone to ask, read from this server alone; what cannot be read counts, so the pass reports it. */
export function providersInUse(options: ServerAccessOptions = {}): boolean {
  return [
    () => panelGateUsesCloudflare(options.gate),
    () => cloudflareEdgeActive(options.edge),
    () => hetznerSetupState(options.hetzner).token,
    () => netcupSetupState(options.netcup).token,
  ].some((used) => { try { return used(); } catch { return true; } });
}

/**
 * The part of repair that waits on Cloudflare, Hetzner and netcup, each
 * whatever the others do. Repair queues it, so it holds none of the locks
 * repair needs while a provider is slow. Panel access comes before the providers,
 * whose 8443 follows it.
 */
export async function syncProviders(options: ServerAccessOptions = {}): Promise<{ changed: string | null }> {
  const lines: string[] = [];
  const failures: string[] = [];
  const steps: [string, () => Promise<string | null>][] = [
    ["", () => syncPanelGate(options.gate)],
    ["Cloudflare edge: ", () => reconcileCloudflareEdge(options.edge)],
    ["", () => syncHetzner("repair", { ...options.hetzner, gate: options.gate })],
    ["", () => syncNetcup("repair", { ...options.netcup, gate: options.gate })],
  ];
  for (const [label, step] of steps) {
    try {
      const line = await step();
      if (line) lines.push(line);
    } catch (error) { failures.push(`${label}${errorMessage(error)}`); }
  }
  if (failures.length) failAction([...failures, ...lines].join("; "));
  return { changed: lines.join("; ") || null };
}

/**
 * Ends a pass repair queued, between two changes at Hetzner or netcup: one cut
 * off part way could still close 8443 there after it was opened again here, and
 * a refreshed netcup sign-in could be lost. A pass that keeps its lock is left
 * running, as it reads Panel access again before it touches 8443.
 */
export function stopProviderSync(options: ServerAccessOptions = {}): void {
  const unit = "clp-addon-firewall-provider-sync";
  // The caller holds the operation lock, without which none is queued.
  if (!tryRun("systemctl", ["is-active", "--quiet", unit]).ok) return;
  const stop = () => { tryRun("systemctl", ["stop", unit]); };
  holdHetznerLockSync(() => holdNetcupLockSync(stop, options.netcup), options.hetzner);
}

/** `clp-addons firewall panel-gate off`: Open, the way back in when a locked level shuts the operator out. */
export async function runFirewallCommand(argv: string[], options: ServerAccessOptions = {}): Promise<void> {
  if (argv.join(" ") !== "panel-gate off") fatal("usage: clp-addons firewall panel-gate off");
  await withPanelGateLocks("firewall panel-gate off", async () => {
    log.plain(await panelGateOffLocally(options.gate));
    const { lines, unfollowed } = await followPanelGate(options);
    for (const line of [...lines, ...unfollowed.map(repairLine)]) log.plain(line);
  }, options.gate);
}
