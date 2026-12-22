/**
 * A Cloudflare Tunnel for the panel's domain, for a server that has none: one
 * way for the domain to reach the panel, beside Panel access, which decides
 * what else may. `cloudflared` runs it as a unit of ours straight to port
 * 8443, and the domain's DNS record moves to it last, once it is connected.
 * See "Cloudflare Tunnel" in docs/decisions/firewall.md.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { failAction } from "../../lib/action";
import { aptInstall, systemRun, withDeadline, type Run } from "../../lib/apt";
import { writeFileAtomic } from "../../lib/atomic-write";
import { commandOutput, requireSuccess } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { addonStateDir, PANEL_TUNNEL_UNIT, ROOT_UID, SYSTEMD_DIR } from "../../lib/paths";
import { ProviderError, type ApiFetch } from "../../lib/provider-http";
import { readState, writeState } from "../../lib/root-state";
import { tokenListUrl } from "../../lib/cloudflare/access";
import type { CfRecord, CloudflareApi, RecordWrite } from "../../lib/cloudflare/api";
import type { PermissionName } from "../../lib/cloudflare/tokens";
import {
  customDomain, gatePaths, reviewOf, unwind, withPanelGateLocks, type GateOptions, type GateReply, type GateReview, type PanelHere, type Undo,
} from "./panel-gate";
import { lockedHost, readGate } from "./panel-gate-state";
import { apiFor, connections, findZone, missingPermissions, type Found } from "./panel-cloudflare";

/** What the token must hold: the tunnel itself, and the domain's record. */
const TUNNEL_PERMISSIONS: PermissionName[] = ["tunnel", "dns"];
/** The panel's own Nginx; its certificate is self-signed, and the connection never leaves this server. */
const PANEL_SERVICE = "https://localhost:8443";
const TUNNEL_DOMAIN = ".cfargotunnel.com";
/** The first `cloudflared` that reads its token from a file. */
const MIN_CLOUDFLARED = [2025, 4, 0];
/** What the gateway leaves the change in all, less a margin. */
const BUDGET_MS = 215_000;
/** Kept of that for everything after the package is installed. */
const AFTER_INSTALL_MS = 120_000;
/** What installing the package needs, dpkg's lock included. */
const INSTALL_MS = 60_000;
const APT_LOCK_S = 30;
/** What removing it takes: the DNS, stopping it, and Cloudflare letting go of it. */
const REMOVE_MS = 90_000;
/** Kept of the budget to undo a set-up that fails late. */
const UNDO_MS = 45_000;
/** `cloudflared` tells systemd it is up once Cloudflare answered it. */
const START_S = 60;
/** It waits this long for open requests when stopped, even when there are none; its default, 30, outlasts the guard on `systemctl`. */
const GRACE_S = 5;
const STOP_S = 15;
const POLL_MS = 3_000;
const POLLS = 10;
const APT_KEY_URL = "https://pkg.cloudflare.com/cloudflare-main.gpg";

interface TunnelPaths {
  stateFile: string;
  /** Root-only; systemd hands the unit its own copy. */
  tokenFile: string;
  unitFile: string;
  aptKey: string;
  aptSource: string;
  /** Where the package, or an operator, puts `cloudflared`, that a unit without a home directory can run. */
  binaries: string[];
  rootUid: number;
  /** Ancestor check stops above this root in tests; production defaults to `/`. */
  trustedRoot?: string;
}

export const DEFAULT_TUNNEL_PATHS: TunnelPaths = {
  stateFile: `${addonStateDir("firewall")}/panel-tunnel.json`,
  tokenFile: "/etc/clp-addons/panel-tunnel/token",
  unitFile: `${SYSTEMD_DIR}/${PANEL_TUNNEL_UNIT}`,
  aptKey: "/usr/share/keyrings/cloudflare-main.gpg",
  aptSource: "/etc/apt/sources.list.d/cloudflared.list",
  binaries: ["/usr/bin/cloudflared", "/usr/local/bin/cloudflared"],
  rootUid: ROOT_UID,
};

export interface TunnelOptions {
  paths?: Partial<TunnelPaths>;
  /** Panel access's own paths, locks and Cloudflare access, which this shares. */
  gate?: GateOptions;
  run?: Run;
  fetch?: ApiFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

type SavedRecord = RecordWrite & { comment: string | null };

interface TunnelState {
  hostname: string;
  zoneId: string;
  accountId: string;
  connectionId: string;
  /** The tunnel's name in Cloudflare, chosen first, so one whose creation was never answered is still found. */
  name: string;
  tunnelId?: string;
  /** The domain's address records before the tunnel, which removing it puts back. */
  records: SavedRecord[];
  /** The domain points at the tunnel; without it a set-up or a removal stopped part way. */
  ready?: boolean;
}

const pathsOf = (options: TunnelOptions): TunnelPaths => ({ ...DEFAULT_TUNNEL_PATHS, ...options.paths });
const sleepOf = (options: TunnelOptions) => options.sleep ?? ((ms: number) => Bun.sleep(ms));
const readTunnel = (paths: TunnelPaths) => readState<TunnelState | null>(paths.stateFile, paths.rootUid, () => null);
const saveTunnel = (paths: TunnelPaths, state: TunnelState) => writeState(paths.stateFile, state, paths.rootUid);
const apiOptions = (options: TunnelOptions) => ({ fetch: options.fetch ?? options.gate?.fetch });

const isAddress = (record: { type: string }) => ["A", "AAAA", "CNAME"].includes(record.type);
const pointsAtTunnel = (record: { type: string; content: string }) => record.type === "CNAME" && record.content.toLowerCase().endsWith(TUNNEL_DOMAIN);
const recordText = (record: { type: string; content: string }) => `${record.type} ${record.content}`;

// --- cloudflared on this server ---------------------------------------------

const MAX_SYMLINK_HOPS = 16;

function withinRoot(path: string, root: string): boolean {
  return root === "/" || path === root || path.startsWith(`${root}/`);
}

/**
 * Resolves `dir` component by component, requiring every directory and symlink
 * at or under `root` to be owned by `rootUid` and free of group/other write
 * bits. Prevents symlink escapes outside `root` when `root !== "/"`.
 */
function trustedDirectory(dir: string, rootUid: number, root: string, hops: { count: number }): string | null {
  let parts = resolve(dir).split("/").filter(Boolean);
  let cur = "/";
  if (withinRoot("/", root)) {
    const st = lstatSync("/");
    if (!st.isDirectory() || st.uid !== rootUid || (st.mode & 0o022) !== 0) return null;
  }
  while (parts.length) {
    const part = parts.shift()!;
    const next = cur === "/" ? `/${part}` : `${cur}/${part}`;
    const st = lstatSync(next);
    if (st.isSymbolicLink()) {
      if (++hops.count > MAX_SYMLINK_HOPS) return null;
      if (withinRoot(next, root) && st.uid !== rootUid) return null;
      const target = resolve(cur, readlinkSync(next));
      if (withinRoot(next, root) && !withinRoot(target, root)) return null;
      parts = [...target.split("/").filter(Boolean), ...parts];
      cur = "/";
      continue;
    }
    if (!st.isDirectory()) return null;
    if (withinRoot(next, root) && (st.uid !== rootUid || (st.mode & 0o022) !== 0)) return null;
    cur = next;
  }
  return withinRoot(cur, root) ? cur : null;
}

/**
 * Returns the validated canonical path of `path` only when every ancestor
 * directory, symlink, and the final regular file are owned by `rootUid` and
 * not writable by group or others.
 */
function trustedBinary(path: string, rootUid: number, trustedRoot = "/"): string | null {
  const root = resolve(trustedRoot);
  const hops = { count: 0 };
  let current = resolve(path);
  while (hops.count <= MAX_SYMLINK_HOPS) {
    const dir = trustedDirectory(dirname(current), rootUid, root, hops);
    if (!dir) return null;
    const candidate = join(dir, basename(current));
    if (/[\x00-\x1f\x7f]/.test(candidate)) return null;
    const stat = lstatSync(candidate);
    if (stat.uid !== rootUid) return null;
    if (!stat.isSymbolicLink()) {
      const kernel = statSync(candidate);
      return stat.isFile() && (stat.mode & 0o022) === 0 && stat.dev === kernel.dev && stat.ino === kernel.ino
        ? candidate
        : null;
    }
    if (++hops.count > MAX_SYMLINK_HOPS) return null;
    current = resolve(dir, readlinkSync(candidate));
  }
  return null;
}

function binaryOf(paths: TunnelPaths): string | null {
  for (const path of paths.binaries) {
    try {
      const resolved = trustedBinary(path, paths.rootUid, paths.trustedRoot);
      if (resolved) return resolved;
    } catch { /* missing or unreadable candidate */ }
  }
  return null;
}

/** Setting up a tunnel while Panel access is locked to another domain leaves 8443 refusing `hostname`, and Remove is blocked while locked. */
function lockConflict(hostname: string, options: TunnelOptions): string | null {
  const gate = readGate(gatePaths(options.gate ?? {}));
  if (!gate.on) return null;
  const host = lockedHost(gate);
  if (host === hostname) return null;
  return `Panel access is locked to ${host || "another domain"}, so port 8443 would refuse ${hostname}. Set Panel access to Open first.`;
}

/** Why the installed `cloudflared` cannot run the tunnel, or null. */
function versionProblem(binary: string, run: Run): string | null {
  const said = run(binary, ["--version"]).stdout;
  const version = /version (\d+)\.(\d+)\.(\d+)/.exec(said)?.slice(1).map(Number);
  if (!version) return `${binary} does not say which version it is.`;
  const older = version[0]! - MIN_CLOUDFLARED[0]! || version[1]! - MIN_CLOUDFLARED[1]! || version[2]! - MIN_CLOUDFLARED[2]!;
  return older < 0 ? `cloudflared ${version.join(".")} is too old; update it to ${MIN_CLOUDFLARED.join(".")} or later.` : null;
}

/** The package from Cloudflare's own apt repository, set up as Cloudflare documents; an existing source file is left as it is. */
async function installCloudflared(paths: TunnelPaths, run: Run, options: TunnelOptions): Promise<void> {
  const wrote: string[] = [];
  try {
    if (!existsSync(paths.aptSource)) {
      if (!existsSync(paths.aptKey)) {
        const reply = await (options.fetch ?? fetch)(APT_KEY_URL, { redirect: "error", signal: AbortSignal.timeout(15_000) });
        const key = new Uint8Array(await reply.arrayBuffer());
        // An OpenPGP public-key packet, in the old format or the new; anything else is an error page.
        if (!reply.ok || key.length > 64 * 1024 || ![0x98, 0x99, 0xc6].includes(key[0] ?? 0)) failAction("Cloudflare's package key could not be read");
        writeFileAtomic(paths.aptKey, key, { mode: 0o644, createParent: true });
        wrote.push(paths.aptKey);
      }
      writeFileAtomic(paths.aptSource, `deb [signed-by=${paths.aptKey}] https://pkg.cloudflare.com/cloudflared any main\n`, { mode: 0o644, createParent: true });
      wrote.push(paths.aptSource);
    }
    aptInstall(run, ["cloudflared"], APT_LOCK_S);
    if (!binaryOf(paths)) failAction("cloudflared was installed, but it is not where its package puts it");
  } catch (error) {
    for (const path of wrote) rmSync(path, { force: true });
    throw error;
  }
}

/** Formats an executable path for systemd `ExecStart=` per `systemd.syntax` (escaping `%`, and quoting if needed). */
function systemdExecArg(value: string): string {
  const escaped = value.replace(/%/g, "%%");
  if (!/[\s"'\\;]/.test(escaped)) return escaped;
  return `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Runs as a user made for it with no privileges; systemd hands it the token.
 * `auto` lets it use IPv6 where there is no IPv4. The empty config keeps an
 * operator's own /etc/cloudflared/config.yml out of it.
 */
function unitText(paths: TunnelPaths, binary: string): string {
  return `[Unit]
Description=Cloudflare Tunnel to CloudPanel (clp-addons)
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
TimeoutStartSec=${START_S}
TimeoutStopSec=${STOP_S}
DynamicUser=yes
LoadCredential=token:${paths.tokenFile}
Environment=TUNNEL_EDGE_IP_VERSION=auto TUNNEL_GRACE_PERIOD=${GRACE_S}s
ExecStart=${systemdExecArg(binary)} --no-autoupdate tunnel --config /dev/null run --token-file \${CREDENTIALS_DIRECTORY}/token
Restart=always
RestartSec=5
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
`;
}

function systemctl(run: Run, args: string[], timeoutMs?: number): void {
  requireSuccess(run("systemctl", args, undefined, timeoutMs), `systemctl ${args.join(" ")}`);
}

const active = (run: Run) => run("systemctl", ["is-active", PANEL_TUNNEL_UNIT]).stdout.trim() === "active";

function startConnector(run: Run, deadline = Infinity, now: () => number = Date.now): void {
  const step = (args: string[], capMs?: number) => {
    if (!Number.isFinite(deadline)) return systemctl(run, args, capMs);
    const remaining = deadline - now();
    if (remaining <= 0) failAction("cloudflared took too long to start.");
    systemctl(run, args, capMs === undefined ? Math.min(30_000, remaining) : Math.min(capMs, remaining));
  };
  step(["daemon-reload"]);
  step(["enable", PANEL_TUNNEL_UNIT]);
  step(["restart", PANEL_TUNNEL_UNIT], (STOP_S + START_S + 5) * 1000);
}

function installConnector(paths: TunnelPaths, token: string, run: Run, deadline: number, now: () => number = Date.now): void {
  const binary = binaryOf(paths) ?? failAction("cloudflared is not installed");
  mkdirSync(dirname(paths.tokenFile), { recursive: true, mode: 0o700 });
  writeFileAtomic(paths.tokenFile, token, { mode: 0o600 });
  writeFileAtomic(paths.unitFile, unitText(paths, binary), { mode: 0o644, createParent: true });
  startConnector(run, deadline, now);
}

function removeConnector(paths: TunnelPaths, run: Run, deadline = Infinity, now: () => number = Date.now): void {
  const step = (args: string[]) => {
    if (!Number.isFinite(deadline)) return systemctl(run, args);
    const remaining = deadline - now();
    if (remaining <= 0) failAction("stopping cloudflared ran out of time.");
    systemctl(run, args, Math.min(30_000, remaining));
  };
  if (existsSync(paths.unitFile)) step(["disable", "--now", PANEL_TUNNEL_UNIT]);
  rmSync(paths.unitFile, { force: true });
  rmSync(paths.tokenFile, { force: true });
  step(["daemon-reload"]);
}

// --- Cloudflare --------------------------------------------------------------

/** Waits until Cloudflare itself sees the tunnel connected: before that the domain must not point at it. */
async function waitConnected(api: CloudflareApi, state: TunnelState, options: TunnelOptions, deadline: number): Promise<void> {
  const now = options.now ?? Date.now;
  for (let poll = 0; poll < POLLS && now() < deadline; poll++) {
    try {
      const tunnel = await api.tunnelById(state.accountId, state.tunnelId!);
      if (tunnel?.status === "healthy" || tunnel?.status === "degraded") return;
    } catch (error) {
      // A rate limit, a 5xx or a dropped connection is asked again.
      if (!(error instanceof ProviderError) || (error.status !== 0 && error.status !== 429 && error.status < 500)) throw error;
    }
    await sleepOf(options)(POLL_MS);
  }
  failAction("cloudflared runs, but Cloudflare does not see it connected. Something may block outgoing port 7844");
}

/** Cloudflare refuses to delete a tunnel that is still connected, which it is for a moment after `cloudflared` stops. */
async function deleteTunnel(api: CloudflareApi, state: TunnelState, options: TunnelOptions, deadline = Infinity): Promise<void> {
  const now = options.now ?? Date.now;
  const tunnelId = state.tunnelId ?? (await api.tunnelNamed(state.accountId, state.name))?.id;
  if (!tunnelId) return;
  for (let poll = 1; ; poll++) {
    try { return await api.deleteTunnel(state.accountId, tunnelId); } catch (error) {
      if (!(error instanceof ProviderError) || error.status !== 400 || poll === POLLS || now() + POLL_MS >= deadline) throw error;
    }
    await sleepOf(options)(POLL_MS);
  }
}

const savedRecord = ({ type, name, content, proxied, ttl, priority, comment }: CfRecord): SavedRecord => ({ type, name, content, proxied, ttl, priority, comment });

/** The domain's records as they were; a record someone has since pointed elsewhere is left alone. False when nothing pointed at the tunnel. */
async function restoreRecords(api: CloudflareApi, state: TunnelState): Promise<boolean> {
  const target = `${state.tunnelId}${TUNNEL_DOMAIN}`.toLowerCase();
  const ours = (await api.recordsAt(state.zoneId, state.hostname)).filter((record) => record.type === "CNAME" && record.content.toLowerCase() === target);
  if (!ours.length) return false;
  await api.swapRecords(state.zoneId, ours.map((record) => record.id), state.records);
  return true;
}

/** The connection the tunnel was made with, or another whose token reaches the same zone and account. */
async function apiOf(state: TunnelState, options: TunnelOptions): Promise<CloudflareApi> {
  const list = connections(gatePaths(options.gate ?? {}));
  const made = list.find((connection) => connection.id === state.connectionId);
  if (made) return apiFor(made, apiOptions(options));
  const { candidates } = await findZone(state.hostname, list, apiOptions(options));
  const matching = candidates.filter(({ zone }) => zone.id === state.zoneId && zone.account.id === state.accountId);
  if (!matching.length) {
    failAction(`No Cloudflare connection reaches the zone of ${state.hostname}, where the tunnel is. Connect one first.`);
  }
  const held = await Promise.allSettled(matching.map(({ api, zone }) => missingPermissions(api, zone, TUNNEL_PERMISSIONS)));
  const ready = held.findIndex((entry) => entry.status === "fulfilled" && !entry.value.missing.length);
  if (ready !== -1) return matching[ready]!.api;
  const unknown = held.findIndex((entry) => entry.status === "rejected");
  if (unknown !== -1) return matching[unknown]!.api;
  const missing = matching.length === 1
    ? (held[0] as PromiseFulfilledResult<{ missing: string[] }>).value.missing.join(" and ")
    : "both Cloudflare Tunnel: Edit and DNS: Edit";
  failAction(`No Cloudflare connection for ${state.hostname} holds ${missing}. Update a token in Cloudflare first.`);
}

interface TunnelCheck { problems: string[]; warnings: string[]; found: Found | null; records: CfRecord[]; editUrl: string | null; connect?: boolean }

/** Everything setting the tunnel up decides from. Writes nothing. */
async function check(hostname: string, options: TunnelOptions): Promise<TunnelCheck> {
  const paths = pathsOf(options);
  const problems: string[] = [];
  const warnings: string[] = [];
  const result: TunnelCheck = { problems, warnings, found: null, records: [], editUrl: null };
  const conflict = lockConflict(hostname, options);
  if (conflict) problems.push(conflict);
  const binary = binaryOf(paths);
  const old = binary && versionProblem(binary, options.run ?? systemRun);
  if (old) problems.push(old);
  const list = connections(gatePaths(options.gate ?? {}));
  if (!list.length) {
    problems.push(`Needs a Cloudflare connection whose token reaches the zone of ${hostname}.`);
    return { ...result, connect: true };
  }
  const { candidates, errors } = await findZone(hostname, list, apiOptions(options));
  if (!candidates.length) {
    problems.push(errors.length ? `Cloudflare could not be read: ${errors.join("; ")}` : `No Cloudflare connection's token reaches a Cloudflare zone for ${hostname}.`);
    return result;
  }
  const held = await Promise.allSettled(candidates.map(({ api, zone }) => missingPermissions(api, zone, TUNNEL_PERMISSIONS)));
  const chosen = Math.max(0, held.findIndex((entry) => entry.status === "fulfilled" && !entry.value.missing.length));
  const found = candidates[chosen]!;
  const permissions = held[chosen]!;
  result.found = found;
  if (permissions.status === "rejected") problems.push(`The token's permissions could not be read: ${errorMessage(permissions.reason)}`);
  else {
    const { missing, owner } = permissions.value;
    if (owner) result.editUrl = tokenListUrl(owner);
    if (missing.length) problems.push(`The token of Cloudflare connection ${found.connection.label} lacks ${missing.join(", ")}. Add ${missing.length === 1 ? "it" : "them"} to the token in Cloudflare.`);
  }
  const [records, https] = await Promise.allSettled([found.api.recordsAt(found.zone.id, hostname), found.api.setting(found.zone.id, "always_use_https")]);
  if (records.status === "rejected") {
    problems.push(`${hostname}'s records could not be read: ${errorMessage(records.reason)}`);
    return result;
  }
  result.records = records.value.filter(isAddress);
  if (result.records.some(pointsAtTunnel)) {
    problems.push(`${hostname} already points at a Cloudflare Tunnel. Open this page at ${hostname}, and Panel access can lock to it.`);
  } else if (!result.records.some((record) => record.proxied) && hostname.slice(0, -found.zone.name.length - 1).includes(".")) {
    warnings.push(`Cloudflare's free certificate covers only names directly under ${found.zone.name}, so ${hostname} needs one of its own there.`);
  }
  // This server's own redirect from plain HTTP sits on port 80, which the tunnel goes past.
  if (https.status === "rejected") {
    warnings.push(`Whether Always Use HTTPS is on for ${found.zone.name} could not be read. Without it the sign-in answers over plain HTTP too.`);
  } else if (https.value !== "on") {
    warnings.push(`Always Use HTTPS is off for ${found.zone.name}, so the sign-in would answer over plain HTTP too. Turn it on in Cloudflare first.`);
  }
  return result;
}

// --- Setting it up and removing it ---------------------------------------------

/** Exported, like the one below, for the UI preview, which shows the reviews root sends. */
export function setUpReview(hostname: string, account: string, records: { id?: string; type: string; content: string }[], installs: boolean, warnings: string[]): GateReview {
  return reviewOf(true, {
    title: "Set up a Cloudflare Tunnel?",
    text: `${hostname} then reaches the panel over a connection this server opens to Cloudflare, so it needs no open port.`,
    lists: [{
      label: "What changes",
      items: [
        ...installs ? ["cloudflared is installed from Cloudflare's package repository."] : [],
        `A tunnel is made in the Cloudflare account ${account} and kept running here.`,
        records.length
          ? `${hostname} points at the tunnel instead of ${records.map(recordText).join(" and ")}.`
          : `${hostname} gets a DNS record that points at the tunnel.`,
      ],
    }],
    warnings, wayBack: "Removing the tunnel puts the DNS back as it is now.", confirmLabel: "Set up", danger: false,
  }, records.map(({ id }) => id));
}

export function removeReview(state: Pick<TunnelState, "hostname" | "records" | "tunnelId">): GateReview {
  return reviewOf(false, {
    title: "Remove the Cloudflare Tunnel?",
    text: `The panel no longer answers at ${state.hostname} through it.`,
    lists: [{
      label: "What changes",
      items: [
        state.records.length
          ? `${state.hostname} points at ${state.records.map(recordText).join(" and ")} again.`
          : `${state.hostname} loses its DNS record, as it had none before.`,
        "The tunnel is deleted from Cloudflare and stops running here. cloudflared stays installed.",
      ],
    }],
    warnings: [], wayBack: "If the panel then answers neither there nor at the server's IP on port 8443, tunnel to 127.0.0.1:8443 over SSH.", confirmLabel: "Remove", danger: true,
  }, state.tunnelId);
}

async function setUp(hostname: string, found: Found, records: CfRecord[], options: TunnelOptions, deadline: number): Promise<void> {
  const paths = pathsOf(options);
  const run = options.run ?? systemRun;
  const now = options.now ?? Date.now;
  const { api, zone, connection } = found;
  const accountId = zone.account.id;
  const state: TunnelState = {
    hostname, zoneId: zone.id, accountId, connectionId: connection.id,
    name: `CloudPanel ${hostname} (clp-addons ${randomBytes(3).toString("hex")})`, records: records.map(savedRecord),
  };
  const undo: Undo[] = [];
  let installed = false;
  // Each undo is registered before its call, so a change Cloudflare made but whose reply was lost is still undone.
  try {
    if (!binaryOf(paths)) {
      await installCloudflared(paths, withDeadline(run, deadline - AFTER_INSTALL_MS, options.now, "cloudflared"), options);
      installed = true;
    }
    const old = versionProblem(binaryOf(paths)!, run);
    if (old) failAction(old);
    saveTunnel(paths, state);
    undo.push({ label: "the tunnel in Cloudflare", run: () => deleteTunnel(api, state, options, deadline) });
    state.tunnelId = (await api.createTunnel(accountId, state.name)).id;
    saveTunnel(paths, state);
    await api.setTunnelRoute(accountId, state.tunnelId, hostname, PANEL_SERVICE);
    const token = await api.tunnelToken(accountId, state.tunnelId);
    undo.push({ label: PANEL_TUNNEL_UNIT, run: () => removeConnector(paths, run, deadline, now) });
    installConnector(paths, token, run, deadline - UNDO_MS, now);
    await waitConnected(api, state, options, deadline - UNDO_MS);
    undo.push({ label: `${hostname}'s DNS record`, run: () => restoreRecords(api, state), stops: `${hostname} may still point at the tunnel` });
    await api.swapRecords(zone.id, records.map((record) => record.id), [{
      type: "CNAME", name: hostname, content: `${state.tunnelId}${TUNNEL_DOMAIN}`, proxied: true, ttl: 1, priority: null, comment: "Managed by clp-addons (Firewall)",
    }]);
    saveTunnel(paths, { ...state, ready: true });
  } catch (error) {
    const failures = await unwind(undo);
    if (!failures.length) rmSync(paths.stateFile, { force: true });
    const reason = errorMessage(error).replace(/\.$/, "");
    failAction(failures.length
      ? `The tunnel could not be set up: ${reason}. Undoing it did not finish, so this is left: ${failures.join("; ")}. Remove it to try again.`
      : `The tunnel could not be set up: ${reason}. ${installed ? "cloudflared stays installed; everything else" : "Everything"} it had done is undone.`);
  }
}

/** The DNS first, so the domain never points at a tunnel that is gone; what fails stays recorded, and removing it again goes on from there. */
async function takeDown(state: TunnelState, options: TunnelOptions): Promise<void> {
  const paths = pathsOf(options);
  const api = await apiOf(state, options);
  if (state.tunnelId) await restoreRecords(api, state);
  saveTunnel(paths, { ...state, ready: undefined });
  removeConnector(paths, options.run ?? systemRun);
  await deleteTunnel(api, state, options);
  rmSync(paths.stateFile, { force: true });
}

/** The switch: the review first, then, with its digest, the change. */
export async function setPanelTunnel(enabled: boolean, confirm: unknown, options: TunnelOptions = {}): Promise<GateReply> {
  // From before the locks: the gateway counts the wait for them too.
  const deadline = (options.now ?? Date.now)() + BUDGET_MS;
  if (typeof confirm !== "string") return switchTunnel(enabled, null, options, deadline);
  // Panel access's own locks, so no level changes while the way in does.
  return withPanelGateLocks("panel tunnel", () => switchTunnel(enabled, confirm, options, deadline), options.gate);
}

/** Before anything changes: a change the gateway cuts off half way is worse than one asked for again. */
function requireTime(needed: number, deadline: number, options: TunnelOptions): void {
  if (deadline - (options.now ?? Date.now)() < needed) failAction("Another change on this server took too long. Try again; nothing was changed.");
}

async function switchTunnel(enabled: boolean, confirm: string | null, options: TunnelOptions, deadline: number): Promise<GateReply> {
  const paths = pathsOf(options);
  const state = readTunnel(paths);
  if (!enabled) {
    if (!state) return { notice: "Firewall runs no Cloudflare Tunnel." };
    if (readGate(gatePaths(options.gate ?? {})).on) {
      failAction("Panel access is locked, and removing the tunnel could leave no way in. Set Panel access to Open first.");
    }
    const review = removeReview(state);
    if (confirm !== review.digest) return { review };
    requireTime(REMOVE_MS, deadline, options);
    await takeDown(state, options);
    return { notice: "The Cloudflare Tunnel is removed." };
  }
  if (state?.ready) return { notice: `The Cloudflare Tunnel for ${state.hostname} is already set up.` };
  if (state) failAction("An earlier Cloudflare Tunnel was not removed completely. Remove it first.");
  const hostname = customDomain(gatePaths(options.gate ?? {}))
    ?? failAction("CloudPanel needs a custom domain in a Cloudflare zone. Add it in Admin → Settings.");
  const conflict = lockConflict(hostname, options);
  if (conflict) failAction(conflict);
  const { problems, warnings, found, records } = await check(hostname, options);
  if (problems.length) failAction(`The tunnel cannot be set up yet. ${problems.join(" ")}`);
  const review = setUpReview(hostname, found!.zone.account.name || found!.zone.account.id, records, !binaryOf(paths), warnings);
  if (confirm !== review.digest) return { review };
  requireTime(AFTER_INSTALL_MS + (binaryOf(paths) ? 0 : INSTALL_MS), deadline, options);
  await setUp(hostname, found!, records, options, deadline);
  return { notice: `The Cloudflare Tunnel is set up. Open the panel at https://${hostname} to lock Panel access to it.` };
}

/** Repair: the unit as this version writes it, and running. It asks Cloudflare nothing, and works while Firewall's other parts fail. */
export function keepPanelTunnel(options: TunnelOptions = {}): string | null {
  const paths = pathsOf(options);
  const run = options.run ?? systemRun;
  const state = readTunnel(paths);
  // An unfinished one with its unit in place may be what the domain points at, so it is kept too.
  if (!state?.ready && !(state && existsSync(paths.unitFile))) return null;
  const binary = binaryOf(paths);
  if (!binary) throw new Error("Cloudflare Tunnel: cloudflared is not installed any more; install the cloudflared package again");
  if (!existsSync(paths.tokenFile)) throw new Error("Cloudflare Tunnel: its token is gone; remove the tunnel under Panel access and set it up again");
  const unit = unitText(paths, binary);
  const same = existsSync(paths.unitFile) && readFileSync(paths.unitFile, "utf8") === unit;
  if (same && active(run)) return null;
  if (!same) writeFileAtomic(paths.unitFile, unit, { mode: 0o644, createParent: true });
  try { startConnector(run); }
  catch (error) { throw new Error(`Cloudflare Tunnel: ${errorMessage(error)}`); }
  return "Cloudflare Tunnel: started again";
}

// --- What the page shows -----------------------------------------------------

export interface PanelTunnelView {
  /** "unfinished" is one whose set-up or removal stopped part way, which only removing gets rid of. */
  state: "off" | "on" | "down" | "unfinished";
  hostname: string;
  /** While off: why it cannot be set up. While on: what is wrong with it. */
  problems: string[];
  editUrl?: string | null;
  /** No Cloudflare connection is saved, so the card offers to connect one. */
  connect?: boolean;
  /** Panel access is locked, so the tunnel cannot be removed. */
  locked?: boolean;
}

/** The tunnel Firewall runs, from this server alone; undefined when it runs none. */
export function panelTunnelSummary(options: TunnelOptions = {}): PanelTunnelView | undefined {
  const state = readTunnel(pathsOf(options));
  if (!state) return undefined;
  const { hostname } = state;
  const gate = gatePaths(options.gate ?? {});
  const locked = readGate(gate).on;
  if (!state.ready) return { state: "unfinished", hostname, locked, problems: [] };
  const custom = customDomain(gate);
  return {
    state: active(options.run ?? systemRun) ? "on" : "down", hostname, locked,
    problems: custom !== hostname ? [`CloudPanel's custom domain is ${custom ? `now ${custom}` : "gone"}, and the tunnel still serves ${hostname}. Remove it, then set it up again.`] : [],
  };
}

/** What an administrator must act on, without calling Cloudflare: for the Setup checklist. */
export function panelTunnelActionNeeded(options: TunnelOptions = {}): string[] {
  const tunnel = panelTunnelSummary(options);
  if (!tunnel) return [];
  if (tunnel.state === "unfinished") return [`The Cloudflare Tunnel for ${tunnel.hostname} was not set up or removed completely; remove it under Panel access.`];
  return [...tunnel.state === "down" ? [`The Cloudflare Tunnel is not running, so the panel does not answer at ${tunnel.hostname}. Repair starts it again.`] : [], ...tunnel.problems];
}

/** Also whether one can be set up, unless the page came through a tunnel already or CloudPanel has no domain for one. */
export async function panelTunnelView(here: PanelHere | undefined, options: TunnelOptions = {}): Promise<PanelTunnelView | undefined> {
  const summary = panelTunnelSummary(options);
  if (summary) return summary;
  if (here && "plan" in here && here.plan.route === "tunnel") return undefined;
  const hostname = customDomain(gatePaths(options.gate ?? {}));
  if (!hostname) return undefined;
  const { problems, editUrl, connect, records } = await check(hostname, options);
  // A tunnel of the operator's own serves the domain; opening the page there is all Panel access needs.
  if (records.some(pointsAtTunnel)) return undefined;
  return { state: "off", hostname, problems, editUrl, connect };
}
