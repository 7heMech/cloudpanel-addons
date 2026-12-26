/**
 * CloudPanel's clp-agent records the dashboard's CPU, memory, load and disk
 * graphs, and once a day posts the server's ID and hardware, every site's
 * domain and every panel user's name and email to ing.cloudpanel.io. A
 * drop-in denies the unit every address but loopback, so the graphs keep
 * working and nothing leaves the server. The package ships the unit under
 * /lib, so the drop-in under /etc survives CloudPanel updates.
 */
import { errorMessage } from "../../lib/errors";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { runCommand, type CommandResult } from "../../lib/command";
import { writeFileAtomic } from "../../lib/atomic-write";
import { present } from "../../lib/trusted-file";
import { COMMAND_MS, TELEMETRY_GATEWAY_TIMEOUT_MS } from "./limits";
import { applyThenSave, tweak } from "./tweak";
import { badge, mismatchLine, statusLine, switchRow, unknown, type Status } from "./app/rows";
import { esc } from "../../lib/app-http";

const DEFAULT_TELEMETRY_PATHS = {
  dropIn: "/etc/systemd/system/clp-agent.service.d/zz-clp-addons-telemetry.conf",
  unit: "clp-agent.service",
  systemctl: "systemctl",
  systemdRun: "systemd-run",
  bash: "/bin/bash",
};

const TELEMETRY_DROP_IN = `# clp-addons System Tweaks: Block CloudPanel telemetry. Switching it off removes this file.
[Service]
IPAddressDeny=any
IPAddressAllow=localhost
`;

export interface TelemetryOptions {
  paths?: Partial<typeof DEFAULT_TELEMETRY_PATHS>;
  run?: (command: string, args: string[]) => CommandResult;
}

export interface TelemetryStatus {
  /** CloudPanel's clp-agent unit is installed. */
  agent: boolean;
  /** systemd has loaded the drop-in and this kernel enforces it, so the agent can reach only this server. */
  blocked: boolean;
  problem: string;
  /** Not in force, but some of it is still on the server. */
  leftover?: true;
}

/**
 * systemd ignores IPAddressDeny= where the kernel or a container manager offers
 * no cgroup BPF, so a unit with the same filter sends one UDP datagram to a
 * documentation address. The address is the first family this server routes
 * outside the filter, as an IPv6-only server refuses any IPv4 send before the
 * filter sees it. The filter is enforced when that send is then refused inside it.
 */
const PROBE_ADDRESSES = ["192.0.2.1", "2001:db8::1"];
const probeScript = (address: string) =>
  `if r=$({ echo > /dev/udp/${address}/9; } 2>&1); then echo clp-addons-probe:sent; else echo "clp-addons-probe:refused:$r"; fi`;
const FILTER = ["--quiet", "--wait", "--collect", "--pipe", "-p", "IPAddressDeny=any", "-p", "IPAddressAllow=localhost"];

type ProbeResult = "sent" | "refused" | "other";

function probe(result: CommandResult): ProbeResult | null {
  if (result.stdout.includes("clp-addons-probe:sent")) return "sent";
  const refused = result.stdout.match(/clp-addons-probe:refused:(.*)/);
  if (!refused) return null;
  return refused[1]!.includes("Operation not permitted") ? "refused" : "other";
}

const NOT_ENFORCED = "systemd loaded the block, but this kernel or container does not enforce IP filters, so clp-agent can still send";

function enforcementProblem(ctx: ReturnType<typeof context>): string {
  const address = PROBE_ADDRESSES.find((candidate) => probe(ctx.run(ctx.paths.bash, ["-c", probeScript(candidate)])) === "sent");
  if (!address) return "whether the block is enforced could not be checked: this server refuses a test send to IPv4 and IPv6 even outside the block";
  const filtered = ctx.run(ctx.paths.systemdRun, [...FILTER, ctx.paths.bash, "-c", probeScript(address)]);
  const inside = probe(filtered);
  if (inside === null) return `whether the block is enforced could not be checked: ${filtered.stderr.trim() || "systemd-run failed"}`;
  if (inside === "sent") return NOT_ENFORCED;
  if (inside === "other") return `whether the block is enforced could not be checked: ${filtered.stdout.trim()}`;
  return "";
}

function context(options: TelemetryOptions) {
  const paths = { ...DEFAULT_TELEMETRY_PATHS, ...options.paths };
  const run = options.run ?? ((command: string, args: string[]) => runCommand(command, args, COMMAND_MS));
  return { paths, run };
}

function show(ctx: ReturnType<typeof context>): { agent: boolean; loaded: boolean } {
  const result = ctx.run(ctx.paths.systemctl, ["show", ctx.paths.unit, "-p", "LoadState", "-p", "IPAddressDeny", "-p", "DropInPaths"]);
  if (!result.ok) throw new Error(`systemctl show ${ctx.paths.unit} failed: ${result.stderr.trim() || "no output"}`);
  const values = new Map(result.stdout.split("\n").map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1).trim()] as const;
  }));
  return {
    agent: values.get("LoadState") === "loaded",
    loaded: (values.get("IPAddressDeny") ?? "") !== "" && (values.get("DropInPaths") ?? "").split(/\s+/).includes(ctx.paths.dropIn),
  };
}

function dropInInPlace(path: string): boolean {
  return existsSync(path) && readFileSync(path, "utf8") === TELEMETRY_DROP_IN;
}

export function telemetryStatus(options: TelemetryOptions = {}): TelemetryStatus {
  const ctx = context(options);
  try {
    const { agent, loaded } = show(ctx);
    if (!agent || !loaded || !dropInInPlace(ctx.paths.dropIn)) {
      return { agent, blocked: false, problem: "", ...((loaded || present(ctx.paths.dropIn)) && { leftover: true as const }) };
    }
    const problem = enforcementProblem(ctx);
    return { agent, blocked: problem === "", problem };
  } catch (error) {
    return { agent: false, blocked: false, problem: errorMessage(error) };
  }
}

/** A running agent takes its address filter only when it starts. */
function reload(ctx: ReturnType<typeof context>): void {
  const daemon = ctx.run(ctx.paths.systemctl, ["daemon-reload"]);
  if (!daemon.ok) throw new Error(`systemctl daemon-reload failed: ${daemon.stderr.trim()}`);
  if (!show(ctx).agent) return;
  const restart = ctx.run(ctx.paths.systemctl, ["try-restart", ctx.paths.unit]);
  if (!restart.ok) throw new Error(`systemctl try-restart ${ctx.paths.unit} failed: ${restart.stderr.trim()}`);
}

/** Puts the drop-in in the wanted state; returns whether anything changed. */
export function applyTelemetryBlock(block: boolean, options: TelemetryOptions = {}): boolean {
  const ctx = context(options);
  if (!block) {
    if (!existsSync(ctx.paths.dropIn)) return false;
    rmSync(ctx.paths.dropIn, { force: true });
    reload(ctx);
    return true;
  }
  if (dropInInPlace(ctx.paths.dropIn)) {
    const { agent, loaded } = show(ctx);
    if (!agent || loaded) return false;
  } else {
    writeFileAtomic(ctx.paths.dropIn, TELEMETRY_DROP_IN, { mode: 0o644, createParent: true });
  }
  reload(ctx);
  return true;
}

type TelemetryState = TelemetryStatus & { enabled: boolean };

function telemetryLine(state: TelemetryState): Status {
  if (state.problem === NOT_ENFORCED) {
    return state.enabled ? { text: `${badge("Not working", "warn")} <span>This server cannot block it, so CloudPanel still gets the report.</span>`, why: state.problem }
      : mismatchLine(false, false, true);
  }
  if (state.problem) return unknown(state.problem);
  if (!state.agent) return "CloudPanel's clp-agent, which sends it, is not installed here, so nothing needs doing.";
  return mismatchLine(state.enabled, state.blocked, state.leftover);
}

/** Deny CloudPanel's clp-agent every address but loopback. */
export const TELEMETRY_TWEAK = tweak<{ blockTelemetry: boolean }, { telemetry?: TelemetryOptions }, { telemetry: TelemetryState }>()({
  defaults: { blockTelemetry: true },
  state: ({ options, settings }) => ({ telemetry: { ...telemetryStatus(options.telemetry), enabled: settings.blockTelemetry } }),
  switch: {
    verb: "set-telemetry",
    key: "blockTelemetry",
    timeout: TELEMETRY_GATEWAY_TIMEOUT_MS,
    set: applyThenSave("blockTelemetry", (on, options: { telemetry?: TelemetryOptions }) => applyTelemetryBlock(on, options.telemetry)),
  },
  repair: {
    block: {
      label: "CloudPanel telemetry",
      locked: true,
      run: ({ options, settings }) => settings.blockTelemetry && applyTelemetryBlock(true, options.telemetry) && "CloudPanel telemetry blocked again",
    },
  },
  withdraw: {
    run: ({ options }) => { applyTelemetryBlock(false, options.telemetry); },
    warning: (error) => `clp-agent is still blocked from the network: ${error}; remove ${DEFAULT_TELEMETRY_PATHS.dropIn}`,
  },
  restore: {
    run: ({ options, settings }) => { if (settings.blockTelemetry) applyTelemetryBlock(true, options.telemetry); },
    warning: (error) => `blocking CloudPanel telemetry waits for the next repair: ${error}`,
  },
  row: ({ telemetry }, locked) => switchRow("set-telemetry", {
    key: "blockTelemetry",
    title: "Block CloudPanel telemetry",
    description: "Stops the daily report to CloudPanel with the server's ID and hardware, every site's domain and every panel user's name and email.",
    checked: telemetry.enabled,
    extra: statusLine(telemetryLine(telemetry)),
  }, locked),
});
