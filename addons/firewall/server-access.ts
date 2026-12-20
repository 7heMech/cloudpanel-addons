/**
 * Server access: the Panel gate, and port 8443 at Hetzner and netcup, which
 * follows it. The gate changes first and the providers after, either way, so
 * 8443 never closes at the provider while the gate is off and never opens
 * there while it is on. A provider that fails leaves the gate as it is; repair
 * brings 8443 in line later. See "Port 8443 at the provider" in
 * docs/decisions/firewall.md.
 */
import { failAction } from "../../lib/action";
import { fatal, log } from "../../lib/log";
import { errorMessage } from "../../lib/errors";
import { followGateHetzner, hetznerSetupState, type HetznerOptions } from "./hetzner";
import { followGateNetcup, netcupSetupState, type NetcupOptions } from "./netcup";
import { cleanUpPanelGate, panelGateOffLocally, setPanelGate, type GateOptions, type GateReply } from "./panel-gate";

export interface ServerAccessOptions {
  gate?: GateOptions;
  hetzner?: HetznerOptions;
  netcup?: NetcupOptions;
  now?: () => number;
}

/** What the gateway leaves the switch in all: the gate's own wait, then the providers. */
const ACTION_BUDGET_MS = 225_000;
/** What disabling Firewall waits for its child process, less a margin. */
const CLEANUP_BUDGET_MS = 100_000;
/** A provider that starts with less time left than this waits for the next repair. */
const PROVIDER_MIN_MS = 60_000;

const sentence = (line: string) => /[.]$/.test(line) ? line : `${line}.`;

/** Brings 8443 at each connected provider in line with the gate as it is now; one line for each that changed or failed. */
export async function followPanelGate(options: ServerAccessOptions = {}, deadline = (options.now ?? Date.now)() + ACTION_BUDGET_MS): Promise<string[]> {
  const now = options.now ?? Date.now;
  const lines: string[] = [];
  const hetzner = { ...options.hetzner, gate: options.gate };
  const netcup = { ...options.netcup, gate: options.gate };
  const providers: [string, () => boolean, () => Promise<string | null>][] = [
    ["Hetzner", () => hetznerSetupState(hetzner).token, () => followGateHetzner(hetzner)],
    ["netcup", () => netcupSetupState(netcup).token, () => followGateNetcup(netcup, deadline)],
  ];
  for (const [name, connected, follow] of providers) {
    try { if (!connected()) continue; } catch { /* follow says what is wrong */ }
    if (deadline - now() < PROVIDER_MIN_MS) {
      lines.push(`Port 8443 at ${name} follows it at the next repair.`);
      continue;
    }
    try {
      const line = await follow();
      if (line) lines.push(sentence(line));
    } catch (error) {
      lines.push(`Port 8443 at ${name} does not follow it yet: ${errorMessage(error).replace(/\.$/, "")}; repair tries again.`);
    }
  }
  return lines;
}

/** The Panel gate switch, with 8443 at the providers following a change. */
export async function switchPanelGate(enabled: boolean, confirm: unknown, options: ServerAccessOptions = {}): Promise<GateReply> {
  const deadline = (options.now ?? Date.now)() + ACTION_BUDGET_MS;
  const reply = await setPanelGate(enabled, confirm, options.gate);
  if ("review" in reply) return reply;
  const lines = await followPanelGate(options, deadline);
  return { notice: [reply.notice, ...lines].join(" ") };
}

/**
 * Run by disabling Firewall, which turns the gate off: deletes what Cloudflare
 * still has of it, and opens 8443 at the providers again as the gate being off
 * calls for.
 */
export async function cleanUpServerAccess(options: ServerAccessOptions = {}): Promise<{ notice: string }> {
  const deadline = (options.now ?? Date.now)() + CLEANUP_BUDGET_MS;
  let notice = "";
  let failure: unknown = null;
  try { notice = (await cleanUpPanelGate(options.gate)).notice; } catch (error) { failure = error; }
  const lines = await followPanelGate(options, deadline);
  if (failure) failAction([errorMessage(failure), ...lines].join(" "));
  return { notice: [notice, ...lines].join(" ") };
}

/** `clp-addons firewall panel-gate off`: the way back in when Cloudflare is the problem. */
export async function runFirewallCommand(argv: string[]): Promise<void> {
  if (argv.join(" ") !== "panel-gate off") fatal("usage: clp-addons firewall panel-gate off");
  log.plain(await panelGateOffLocally());
  for (const line of await followPanelGate()) log.plain(line);
}
