/**
 * netcup's server firewall in front of this server, letting only Cloudflare
 * reach its web ports, and keeping the panel's port 8443 in line with the
 * Panel gate. netcup filters by policies, shared across the account's servers
 * and assigned per interface: the addon owns its role policies, found by name
 * and its mark in their description, the same as Hetzner's firewalls, and one
 * per server that keeps CloudPanel's Firewall rules open. See "netcup
 * firewall" in docs/decisions/firewall.md.
 */
import { networkInterfaces } from "node:os";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { ActionFailure, failAction } from "../../lib/action";
import { writeOrRemove } from "../../lib/atomic-write";
import { requireSuccess, runCommand, type CommandResult } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { compareAscii } from "../../lib/compare";
import { withFileLock, withFileLockSync } from "../../lib/file-lock";
import { addonStateDir, LOCK_DIR } from "../../lib/paths";
import { ProviderError, type ApiFetch } from "../../lib/provider-http";
import { readState, writeState } from "../../lib/root-state";
import {
  ANYONE, canonicalList, checkSwitchConfirmation, CLOUD_ROLES, contains, DEFAULT_HOST_PATHS, firmwareVendor, followLine,
  changePending, formatSyncSummary, gateClosedAfter, gateClosedNote, gateFollow, heldText, mayRewriteAt, OPEN_DESCRIPTION, panelPortView, parseCidr, planFor,
  readCloudflareRangesFrom, readPanelRules, readRangesAndPanel, readSync as readSyncFile, roleView, ROLES, RULE_DESCRIPTION,
  rulesName, rulesWanted, seenOnly, seenSwitch, serverRules, SITES_SWITCH, sshMissing, sshPlan, sshPorts, sshPortsToOpen, staleGateClosed, switchNotice, withoutPanelSwitch,
  type Access, type Cidr, type CloudConnectedView, type CloudflareRanges, type CloudReview, type CloudRole, type CloudSetupState, type Guard,
  type HostPaths, type Kept, type PanelRules, type Plan, type PlanContext, type ProviderWords, type SeenState, type SeenSwitch, type ServerRule,
} from "./cloud-firewall";
import {
  NETCUP_HOST, NetcupApi, NetcupAuth, NetcupError, TASK_FAILED, validRefreshToken,
  type NetcupFirewall, type NetcupInterface, type NetcupPolicy, type NetcupRule, type NetcupServer,
} from "./netcup-api";
import { withPanelGateLock, withPanelGateLocks, type GateOptions } from "./panel-gate";
import { panelGateOn } from "./panel-gate-state";

/** Marks a policy as the addon's; a policy with one of its names but not this is never changed. */
const OWNER_MARK = "Managed by clp-addons";
/**
 * When the writer's Cloudflare list was last refreshed, so a server with an older list leaves a newer one alone. Also
 * read as 2.2.0's release candidates wrote it: netcup now refuses an apostrophe in a description as unsafe HTML, so
 * nothing sent to it may have one, nor any other character special in HTML.
 */
const LIST_AT = /(?:, Cloudflare list|; Cloudflare's list) of (\d{1,12})$/;
const RULES_POLICY_DESCRIPTION = `${OWNER_MARK}, the rules on the Firewall page in CloudPanel`;
/** On a rules policy the SSH switch put on, with the only ports it holds. */
const SSH_POLICY = /^Managed by clp-addons, SSH on (\d{1,5}(?: \d{1,5})*) as the Firewall page in CloudPanel allows it$/;
const RULES_DESCRIPTION = "Firewall page in CloudPanel, kept current by clp-addons";

const WORDS: ProviderWords = {
  provider: "netcup",
  noun: "policy",
  console: "netcup's SCP console",
  nothingClosedYet: "No policy on this server has inbound rules yet, so netcup also closes every port the addon's policies do not open:",
  allOpenAgain: "no policy on this server has inbound rules any more, so netcup lets anyone reach every port again",
  closesMore: "netcup tracks only TCP connections: once it drops by default, replies to this server's own UDP traffic other than NTP to time.cloudflare.com and ptbtime1.ptb.de are dropped unless a policy allows them.",
};
const NO_TIMESYNCD = " This server does not keep time with systemd-timesyncd, so point its NTP client at those two servers, or its clock stops syncing.";

interface NetcupPaths extends HostPaths {
  tokenFile: string;
  /** A device sign-in in progress: its code, which only root reads. */
  deviceFile: string;
  syncFile: string;
  lockFile: string;
  /** Held while the refresh token is used and replaced, so two processes never spend the same one. */
  tokenLockFile: string;
  ranges: string;
  /** The firmware's vendor, which names netcup on its servers. */
  vendor: string;
  /** systemd-timesyncd's drop-in pointing it at the NTP servers the policies let replies in from. */
  timeSyncFile: string;
}

export const DEFAULT_NETCUP_PATHS: NetcupPaths = {
  ...DEFAULT_HOST_PATHS,
  tokenFile: `${addonStateDir("firewall")}/netcup-token.json`,
  deviceFile: `${addonStateDir("firewall")}/netcup-device.json`,
  syncFile: `${addonStateDir("firewall")}/netcup.json`,
  lockFile: `${LOCK_DIR}/firewall-netcup.lock`,
  tokenLockFile: `${LOCK_DIR}/firewall-netcup-token.lock`,
  timeSyncFile: "/etc/systemd/timesyncd.conf.d/zz-clp-addons-netcup.conf",
};

export interface NetcupOptions {
  paths?: Partial<NetcupPaths>;
  fetch?: ApiFetch;
  sleep?: (ms: number) => Promise<void>;
  resolve?: (host: string) => Promise<string[]>;
  run?: (command: string, args: string[]) => CommandResult;
  now?: () => number;
  /** This server's public IPv4 and global IPv6 addresses. */
  addresses?: () => string[];
  /** The MAC addresses of this server's interfaces. */
  macs?: () => string[];
  /** Where the Panel gate keeps its state, which 8443 here follows. */
  gate?: GateOptions;
}

function pathsOf(options: NetcupOptions): NetcupPaths {
  return { ...DEFAULT_NETCUP_PATHS, ...options.paths };
}

const nowOf = (options: NetcupOptions) => (options.now ?? Date.now)();
const addressesOf = (options: NetcupOptions) => (options.addresses ?? publicAddresses)();

/** How long a switch may wait for netcup's tasks, so it answers within the gateway's 240 seconds. */
const SWITCH_BUDGET_MS = 180_000;
/** How long a sign-in poll may spend scanning and locking after the grant, well under the gateway's 240 seconds. */
const POLL_BUDGET_MS = 90_000;
/** How long a page read may spend on netcup, well under `list`'s 60-second gateway timeout. */
const VIEW_BUDGET_MS = 25_000;
/** How long a no-match server scan is remembered, so page loads do not rescan every time. */
const UNMATCHED_FOR_MS = 15 * 60_000;

const TERMINAL_OAUTH_ERRORS = new Set([
  "access_denied", "expired_token", "invalid_grant", "invalid_client", "unauthorized_client", "invalid_request",
]);

function readCloudflareRanges(options: NetcupOptions, unchanged = "the netcup policies"): CloudflareRanges {
  return readCloudflareRangesFrom(pathsOf(options), unchanged);
}

/** Whether only the gate keeps 8443 closed here, as last recorded. */
export function netcupGateClosed(options: NetcupOptions = {}): boolean {
  return readSync(pathsOf(options)).gateClosed === true;
}

// --- Rules ------------------------------------------------------------------

/**
 * Inbound ICMP and ICMPv6 from anyone. Each of the addon's policies makes
 * netcup drop by default; IPv4 needs ICMP for path MTU discovery, and IPv6
 * stops working without neighbour discovery, router advertisements and Packet
 * Too Big, which would cut off a server with no IPv4.
 */
const ICMPV4: NetcupRule = {
  description: "ICMP, for path MTU discovery, kept by clp-addons", direction: "INGRESS", protocol: "ICMP", action: "ACCEPT", sources: [],
};
const ICMPV6: NetcupRule = {
  description: "ICMPv6, which IPv6 needs, kept by clp-addons", direction: "INGRESS", protocol: "ICMPv6", action: "ACCEPT", sources: [],
};
/**
 * netcup tracks only TCP, so replies to the server's NTP queries are new
 * inbound UDP, to any local port: ntpd queries from port 123. Source port 123
 * is what NTP reflection floods come from, so only these servers' replies are
 * let in, and timesyncd is pointed at the same addresses. DNS needs no rule:
 * netcup always lets its own resolvers through.
 */
export const NTP_SERVERS: Record<string, string[]> = {
  "time.cloudflare.com": ["162.159.200.1", "162.159.200.123", "2606:4700:f1::1", "2606:4700:f1::123"],
  "ptbtime1.ptb.de": ["192.53.103.108", "2001:638:610:be01::108"],
};
const NTP_ADDRESSES = Object.values(NTP_SERVERS).flat();
const NTP_SOURCES = NTP_ADDRESSES.map((address) => parseCidr(address)!.text);
const NTP_REPLIES: NetcupRule[] = [false, true].map((v6) => ({
  description: "NTP replies from the pinned time servers, kept by clp-addons", direction: "INGRESS", protocol: "UDP", action: "ACCEPT",
  sources: NTP_SOURCES.filter((source) => source.includes(":") === v6), sourcePorts: "123",
}));
const FIXED: NetcupRule[] = [ICMPV4, ICMPV6, ...NTP_REPLIES];
/** What `FIXED` lets in, which following the gate must not take off with the last of the addon's policies. */
const KEPT: Kept[] = [
  { what: "ICMP, which path MTU discovery needs", protocol: "icmp", families: [false] },
  { what: "ICMPv6, which IPv6 needs", protocol: "icmpv6", families: [true] },
  { what: "NTP replies from the pinned time servers", protocol: "udp", sourcePort: 123, families: [false, true] },
];
const isNtpReply = (rule: NetcupRule) => rule.protocol === "UDP" && rule.sourcePorts === "123" && !rule.destinationPorts
  && !rule.destinations?.length && Boolean(rule.sources?.length) && canonicalList(rule.sources).every((source) => NTP_SOURCES.includes(source));
/** Whether a rule admits its protocol from anyone in the family's `/0`, as an empty source list does. */
const fromAnyone = (rule: NetcupRule, family: string) => !rule.sourcePorts && !rule.destinationPorts && !rule.destinations?.length
  && (!rule.sources?.length || canonicalList(rule.sources).includes(family));

/** The rules of one of the addon's policies: a pure function of the list, one rule per port and address family. */
export function netcupRules(role: CloudRole, ranges: string[]): NetcupRule[] {
  const families = [ranges.filter((range) => !range.includes(":")), ranges.filter((range) => range.includes(":"))];
  return [...CLOUD_ROLES[role].ports.flatMap((port) => families.map((sources) => ({
    description: RULE_DESCRIPTION, direction: "INGRESS" as const, protocol: "TCP" as const, action: "ACCEPT" as const,
    sources: [...sources], destinationPorts: String(port),
  }))), ...FIXED.map((rule) => ({ ...rule, sources: [...rule.sources!] }))];
}

/** The rules of a role's policy open to anyone: fixed, so every server writes the same. */
export function netcupOpenRules(role: CloudRole): NetcupRule[] {
  return [...CLOUD_ROLES[role].ports.map((port) => ({
    description: OPEN_DESCRIPTION, direction: "INGRESS" as const, protocol: "TCP" as const, action: "ACCEPT" as const,
    sources: [], destinationPorts: String(port),
  })), ...FIXED.map((rule) => ({ ...rule, sources: [...rule.sources!] }))];
}

/**
 * The rules of this server's policy for CloudPanel's own rules: inbound
 * accepts only, one per port and address family, or one for both when the
 * rule is open to anyone. netcup tracks only TCP, but an inbound rule is all a
 * UDP service such as WireGuard needs; replies to the server's own UDP queries
 * are a different matter, and only NTP's are let in.
 */
export function netcupServerRules(rules: ServerRule[]): NetcupRule[] {
  return rules.flatMap((rule) => {
    const v4 = rule.sources.filter((source) => !source.includes(":"));
    const v6 = rule.sources.filter((source) => source.includes(":"));
    const base = { description: RULES_DESCRIPTION, direction: "INGRESS" as const, protocol: rule.protocol === "tcp" ? "TCP" as const : "UDP" as const, action: "ACCEPT" as const, destinationPorts: rule.port };
    if (v4.join() === ANYONE[0] && v6.join() === ANYONE[1]) return [{ ...base, sources: [] }];
    return [v4, v6].filter((sources) => sources.length).map((sources) => ({ ...base, sources }));
  });
}

/** Two rule sets with the same signature allow the same traffic, whatever order or spelling netcup returns. */
export function netcupSignature(rules: NetcupRule[] | undefined): string {
  return JSON.stringify((rules ?? []).map((rule) => JSON.stringify([
    rule.direction, rule.protocol, rule.action, rule.sourcePorts ?? "", rule.destinationPorts ?? "",
    canonicalList(rule.sources), canonicalList(rule.destinations), rule.description ?? "",
  ])).sort());
}

function descriptionFor(access: Access, refreshedAt: number): string {
  return access === "open" ? `${OWNER_MARK}, open to anyone` : `${OWNER_MARK}, Cloudflare list of ${refreshedAt}`;
}

/** A policy by what it lets reach this server, in netcup's order. A rule for another destination lets no client in. */
function guardOf(policy: NetcupPolicy, ours: Cidr[] = []): Guard {
  const hits = (dest: Cidr) => dest.prefix === 0 || ours.some((address) => contains(dest, address));
  return {
    name: policy.name,
    rules: (policy.rules ?? []).flatMap((rule) => {
      if (rule.direction !== "INGRESS") return [];
      const rawSources = rule.sources?.length ? rule.sources : ANYONE;
      let sources = rawSources;
      if (rule.destinations?.length) {
        const dests = rule.destinations.map(parseCidr).filter((cidr): cidr is Cidr => cidr !== null);
        const hitsV4 = dests.some((dest) => !dest.v6 && hits(dest));
        const hitsV6 = dests.some((dest) => dest.v6 && hits(dest));
        sources = rawSources.filter((src) => {
          const cidr = parseCidr(src);
          return cidr !== null && (cidr.v6 ? hitsV6 : hitsV4);
        });
        if (!sources.length) return [];
      }
      return [{
        protocol: rule.protocol.toLowerCase(),
        port: rule.destinationPorts || "any",
        sources,
        accept: rule.action === "ACCEPT",
        ...(rule.sourcePorts ? { sourcePorts: rule.sourcePorts } : {}),
      }];
    }),
  };
}

const hasIngress = (policy: NetcupPolicy) => (policy.rules ?? []).some((rule) => rule.direction === "INGRESS");

function ownerOf(policy: NetcupPolicy): { role: CloudRole; access: Access } | null {
  if (!(policy.description ?? "").startsWith(OWNER_MARK)) return null;
  for (const role of ROLES) {
    if (policy.name === CLOUD_ROLES[role].name) return { role, access: "cloudflare" };
    if (policy.name === CLOUD_ROLES[role].open) return { role, access: "open" };
  }
  return null;
}

/** Whether this is the addon's policy for this server's CloudPanel rules. */
function isRulesPolicy(policy: NetcupPolicy, serverId: number): boolean {
  return policy.name === rulesName(serverId) && (policy.description ?? "").startsWith(OWNER_MARK);
}

const sshOnlyOf = (policy: NetcupPolicy | null | undefined) => SSH_POLICY.exec(policy?.description ?? "")?.[1]!.split(" ").map(Number) ?? null;
const rulesDescription = (sshOnly: number[] | null) =>
  sshOnly ? `${OWNER_MARK}, SSH on ${sshOnly.join(" ")} as the Firewall page in CloudPanel allows it` : RULES_POLICY_DESCRIPTION;

function owned(policies: NetcupPolicy[], role: CloudRole, access: Access = "cloudflare"): NetcupPolicy[] {
  return policies.filter((policy) => ownerOf(policy)?.role === role && ownerOf(policy)?.access === access).sort((a, b) => a.id - b.id);
}

export function mayRewrite(policy: NetcupPolicy, refreshedAt: number, now = Date.now()): boolean {
  return mayRewriteAt(Number(LIST_AT.exec(policy.description ?? "")?.[1]), refreshedAt, now);
}

// --- This server ------------------------------------------------------------

const PRIVATE_V4 = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15",
].map((range) => parseCidr(range)!);

const GLOBAL_V6 = parseCidr("2000::/3")!;

export function isPublicAddress(address: string): boolean {
  const cidr = parseCidr(address);
  return cidr !== null && (cidr.v6 ? contains(GLOBAL_V6, cidr) : !PRIVATE_V4.some((range) => contains(range, cidr)));
}

/** The public IPv4 and global IPv6 addresses on this server's interfaces, IPv4 first: netcup puts them there, with no NAT in between. */
export function publicAddresses(): string[] {
  const found = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (!entry.internal && isPublicAddress(entry.address)) found.add(entry.address);
    }
  }
  return [...found].sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")) || compareAscii(a, b));
}

export function interfaceMacs(): string[] {
  const found = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) if (!entry.internal && entry.mac && entry.mac !== "00:00:00:00:00:00") found.add(entry.mac.toLowerCase());
  }
  return [...found];
}

export function isNetcup(vendorFile: string): boolean {
  return firmwareVendor(vendorFile).toLowerCase().includes("netcup");
}

// --- Stored state -----------------------------------------------------------

interface NetcupSync extends SeenState {
  /** CloudPanel's Firewall rules as the last pass saw them, so the rules watcher asks netcup nothing until they change. */
  rulesHash?: string;
  /** Whether netcup dropped by default with no addon policy and no inbound rule of the operator's, as last seen. */
  dropsAnyway?: boolean;
  /** The SCP user id, which netcup's policy endpoints are under. */
  userId?: number;
  /** This server in the account, as found by its interface or address. */
  serverId?: number;
  mac?: string;
  serverName?: string;
  /** When the account last had no server matching this one. */
  unmatchedAt?: number;
  /** Whether one of the addon's policies, Cloudflare or open, was last seen on this server. */
  held?: boolean;
}

interface DeviceState {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresAt: number;
}

function readToken(paths: NetcupPaths): string | null {
  const stored = readState<{ refreshToken?: unknown } | null>(paths.tokenFile, paths.rootUid, () => null);
  return validRefreshToken(stored?.refreshToken) ? stored.refreshToken : null;
}

function readSync(paths: NetcupPaths): NetcupSync {
  return readSyncFile<NetcupSync>(paths.syncFile, paths.rootUid);
}

/** netcup.json, or null when it cannot be read; then no unlocked write trusts it, but a sign-in can still be used, replaced or removed. */
function readSyncOrNull(paths: NetcupPaths): NetcupSync | null {
  try { return readSync(paths); } catch { return null; }
}

/** Writes netcup.json whole, first removing one that cannot be read, which would refuse the write. */
function replaceSync(paths: NetcupPaths, value: NetcupSync): void {
  if (!readSyncOrNull(paths)) rmSync(paths.syncFile, { recursive: true, force: true });
  writeState(paths.syncFile, value, paths.rootUid);
}

function writeSync(paths: NetcupPaths, change: Partial<NetcupSync>): void {
  replaceSync(paths, { ...readSyncOrNull(paths), ...change });
}

async function withNetcupLock<T>(paths: NetcupPaths, body: () => Promise<T>, timeoutSeconds = 120): Promise<T> {
  return withFileLock(paths.lockFile, timeoutSeconds, "another netcup firewall change is running", body);
}

/** Runs `body` while no change at netcup is under way. */
export function holdNetcupLockSync(body: () => void, options: NetcupOptions = {}): void {
  const paths = pathsOf(options);
  if (existsSync(paths.tokenFile)) withFileLockSync(paths.lockFile, 120, "another netcup firewall change is running", body);
  else body();
}

// --- Time sync --------------------------------------------------------------

const TIMESYNCD = "systemd-timesyncd";
const TIME_SYNC = `# Managed by clp-addons Firewall: netcup's policies let NTP replies in only from these servers.
[Time]
NTP=
NTP=${NTP_ADDRESSES.join(" ")}
FallbackNTP=
`;

const runOf = (options: NetcupOptions) => options.run ?? ((command: string, args: string[]) => runCommand(command, args, 30_000));
const timesyncdState = (options: NetcupOptions) => runOf(options)("systemctl", ["is-active", TIMESYNCD]).stdout.trim();
// A restart that failed leaves timesyncd "failed"; it is still this server's NTP client.
const timesyncdInUse = (options: NetcupOptions) => ["active", "failed"].includes(timesyncdState(options));

/**
 * Puts timesyncd's drop-in in place, or takes it away, restarting timesyncd
 * when that changes it. The empty assignments clear servers set elsewhere,
 * and keep timesyncd off the pool, whose replies the policies drop. Other NTP
 * clients are left alone.
 */
function setTimeSync(options: NetcupOptions, on: boolean): string | null {
  const file = pathsOf(options).timeSyncFile;
  const state = timesyncdState(options);
  const want = on && ["active", "failed"].includes(state) ? TIME_SYNC : null;
  let have: string | null = null;
  try { have = readFileSync(file, "utf8"); } catch { /* none yet */ }
  if (have === want && !(want && state === "failed")) return null;
  if (have !== want) writeOrRemove(file, want, { mode: 0o644, createParent: true });
  const restarted = runOf(options)("systemctl", [state === "failed" ? "restart" : "try-restart", TIMESYNCD]);
  // Put back what timesyncd still runs with, so the next repair writes and restarts again.
  if (!restarted.ok && have !== want) try { writeOrRemove(file, have, { mode: 0o644, createParent: true }); } catch { /* reported below */ }
  requireSuccess(restarted, `restarting ${TIMESYNCD} failed`);
  const servers = Object.keys(NTP_SERVERS).join(" and ");
  return want ? `${TIMESYNCD} pointed at ${servers}` : `${TIMESYNCD} no longer pointed at ${servers}`;
}

/**
 * Points timesyncd at the pinned NTP servers while any of the addon's policies
 * was last seen on this server: an open one makes netcup drop by default too.
 * Without a sign-in or readable state nothing says whether they are still
 * there, so the drop-in stays as it is; the pinned servers keep time either way.
 */
export function keepNetcupTimeSync(options: NetcupOptions = {}): string | null {
  const paths = pathsOf(options);
  if (!readToken(paths)) return null;
  const stored = readSyncOrNull(paths);
  if (!stored) return null;
  return setTimeSync(options, stored.held === true);
}

function withdrawNetcupTimeSync(options: NetcupOptions = {}): string | null {
  return setTimeSync(options, false);
}

/** A notice's last sentence when time sync could not follow a change. */
function timeSyncFailed(error: unknown): string {
  return ` This server's time sync could not be changed (${errorMessage(error).replace(/\.$/, "")}); repair tries again.`;
}

/** Whether netcup refuses the saved sign-in for good, so only signing in again helps. */
function signInRefused(error: unknown): boolean {
  return error instanceof NetcupError && (error.code === "invalid_grant" || error.code === "unauthorized" || error.status === 401);
}

/**
 * An access token from the saved refresh token. Keycloak may rotate the
 * refresh token on every use, so the new one is saved before the access
 * token is used, under a lock so no two processes spend the same one.
 */
async function signIn(paths: NetcupPaths, options: NetcupOptions, deadline?: number, tokenLockSeconds = 30): Promise<{ api: NetcupApi; auth: NetcupAuth; access: string; accountId?: number | null }> {
  let auth = new NetcupAuth(options.fetch);
  let accountId: number | null | undefined;
  const access = await withFileLock(paths.tokenLockFile, tokenLockSeconds, "another netcup sign-in is being refreshed", async () => {
    const token = readToken(paths);
    if (!token) failAction("Connect netcup first");
    const stored = readSyncOrNull(paths);
    // null when netcup.json cannot be read, which no stored account matches.
    accountId = stored ? stored.userId : null;
    const left = deadline === undefined ? undefined : deadline - nowOf(options);
    if (left !== undefined && left <= 0) throw new NetcupError("the request timed out", 0, "timeout");
    auth = new NetcupAuth(options.fetch, left === undefined ? undefined : Math.min(15_000, left));
    const tokens = await auth.refresh(token);
    if (validRefreshToken(tokens.refresh_token) && tokens.refresh_token !== token) {
      writeState(paths.tokenFile, { refreshToken: tokens.refresh_token }, paths.rootUid);
    }
    return tokens.access_token;
  });
  return { api: new NetcupApi(access, options.fetch, { sleep: options.sleep, now: options.now, deadline }), auth, access, accountId };
}

interface Target { serverId: number; mac: string; serverName: string }

const isRoutedIp = (entry: { type?: string | null; destinationIp?: string | null }) =>
  entry.type === "ROUTED_IP" || Boolean(entry.destinationIp);

/** An IPv6 prefix netcup lists for an interface; `cidr` may be the whole prefix or only its length. */
function prefixOf(entry: { networkPrefix: string; cidr?: string }): Cidr | null {
  const cidr = entry.cidr ?? "";
  const prefix = parseCidr(cidr.includes("/") ? cidr : `${entry.networkPrefix}/${/^\d{1,3}$/.test(cidr) ? cidr : "64"}`);
  return prefix?.v6 && prefix.prefix >= 64 ? prefix : null;
}

/** Whether netcup's interface carries one of this server's non-routed IPv4 addresses or a /64+ IPv6 prefix holding one of its IPv6 addresses. */
function matchesAddress(entry: NetcupInterface, addresses: Cidr[]): boolean {
  if (entry.ipv4Addresses?.some((ip) => !isRoutedIp(ip) && addresses.some((address) => !address.v6 && parseCidr(ip.ip)?.text === address.text))) {
    return true;
  }
  return (entry.ipv6Addresses ?? []).some((net) => {
    if (isRoutedIp(net)) return false;
    const prefix = prefixOf(net);
    return prefix !== null && addresses.some((address) => contains(prefix, address));
  });
}

/**
 * This server in the account: MAC across all candidates first, preferring an
 * interface that also holds a public address over a private VLAN's, falling back to
 * non-routed addresses only when no MAC matches anywhere. Disabled servers and
 * a 4xx from one server's interfaces are skipped so one bad server never breaks
 * the search.
 */
async function findServer(api: NetcupApi, addresses: string[], macs: string[]): Promise<Target | null> {
  const ours = addresses.map(parseCidr).filter((cidr): cidr is Cidr => cidr !== null);
  const ourMacs = macs.map((mac) => mac.toLowerCase());
  const tried = new Set<number>();
  let byAddress: Target | null = null;
  const check = async (server: NetcupServer): Promise<Target | null> => {
    if (server.disabled || tried.has(server.id)) return null;
    tried.add(server.id);
    let interfaces: NetcupInterface[];
    try {
      interfaces = await api.interfaces(server.id);
    } catch (error) {
      if (error instanceof NetcupError && error.status >= 400 && error.status < 500 && error.status !== 401) return null;
      throw error;
    }
    const macHits = interfaces.filter((entry) => ourMacs.includes(entry.mac.toLowerCase()));
    const macHit = macHits.find((entry) => matchesAddress(entry, ours)) ?? macHits[0];
    if (macHit) return { serverId: server.id, mac: macHit.mac.toLowerCase(), serverName: server.nickname || server.name };
    if (!byAddress) {
      const addrHit = interfaces.find((entry) => matchesAddress(entry, ours));
      if (addrHit) byAddress = { serverId: server.id, mac: addrHit.mac.toLowerCase(), serverName: server.nickname || server.name };
    }
    return !ourMacs.length ? byAddress : null;
  };
  for (const address of addresses) {
    let servers: NetcupServer[];
    try {
      servers = await api.serversByIp(address);
    } catch (error) {
      if (address.includes(":") && error instanceof NetcupError && (error.status === 400 || error.status === 422)) continue;
      throw error;
    }
    for (const server of servers) {
      const found = await check(server);
      if (found) return found;
    }
  }
  for (const server of await api.servers()) {
    const found = await check(server);
    if (found) return found;
  }
  return byAddress;
}

/** Writes netcup.json, under the netcup lock unless the caller holds it; an unlocked read writes only for its own account. */
async function saveSync(paths: NetcupPaths, change: Partial<NetcupSync>, locked: boolean, accountId?: number | null): Promise<void> {
  if (locked) return writeSync(paths, change);
  await withNetcupLock(paths, async () => {
    if (readToken(paths) && readSync(paths).userId === accountId) writeSync(paths, change);
  }, 0).catch(() => {});
}

/** Where this server is in the account, kept from the last time it was found; null when no server there is this one. */
async function locate(paths: NetcupPaths, options: NetcupOptions, api: NetcupApi, locked: boolean, fresh = false, accountId?: number | null): Promise<Target | null> {
  const stored = readSyncOrNull(paths) ?? {};
  const sameAccount = locked || stored.userId === accountId;
  if (!fresh && sameAccount && stored.serverId && stored.mac && stored.serverName) {
    return { serverId: stored.serverId, mac: stored.mac, serverName: stored.serverName };
  }
  const now = nowOf(options);
  if (!fresh && sameAccount && stored.unmatchedAt && now >= stored.unmatchedAt && now - stored.unmatchedAt < UNMATCHED_FOR_MS) return null;
  const found = await findServer(api, addressesOf(options), (options.macs ?? interfaceMacs)());
  await saveSync(paths, found
    ? { serverId: found.serverId, mac: found.mac, serverName: found.serverName, unmatchedAt: undefined }
    : { serverId: undefined, mac: undefined, serverName: undefined, unmatchedAt: now }, locked, accountId);
  return found;
}

/**
 * The SCP user id the policy endpoints are under, which is not the customer
 * number: userinfo's `id` claim where the realm adds one and `GET /users/<id>`
 * confirms it; else a user that ran this account's tasks or this server's
 * logged actions under the signed-in username, checked the same way.
 */
async function findUserId(api: NetcupApi, auth: NetcupAuth, access: string, serverId?: number): Promise<number> {
  const { id, username } = await auth.userinfo(access);
  const same = (name?: string) => !username || name?.toLowerCase() === username.toLowerCase();
  const verify = async (candidate: number): Promise<boolean> => {
    try {
      return same((await api.user(candidate)).username);
    } catch (error) {
      if (error instanceof NetcupError && (error.status === 403 || error.status === 404)) return false;
      throw error;
    }
  };
  if (id && await verify(id)) return id;
  const candidates = new Set((await api.executingUsers(serverId)).filter((user) => user.id && user.id !== id && same(user.username)).map((user) => user.id!));
  for (const candidate of candidates) {
    if (await verify(candidate)) return candidate;
  }
  failAction("netcup did not say which SCP user this sign-in is: userinfo has no usable id, and no task or log of this account names one");
}

/** The SCP user id, kept in netcup.json once found; callers hold the netcup lock. */
async function userIdOf(paths: NetcupPaths, api: NetcupApi, auth: NetcupAuth, access: string, serverId?: number): Promise<number> {
  const stored = readSyncOrNull(paths)?.userId;
  if (stored) return stored;
  const userId = await findUserId(api, auth, access, serverId);
  writeSync(paths, { userId });
  return userId;
}

const unmatched = (options: NetcupOptions) => {
  const addresses = addressesOf(options);
  return `No server in this netcup account has this server's address${addresses.length ? ` (${addresses.join(", ")})` : ""}; connect the account that holds it`;
};

/** The interface's firewall, finding the server again once when netcup no longer knows the one kept; `missing` says why there is none. */
async function readFirewall(paths: NetcupPaths, options: NetcupOptions, api: NetcupApi, locked: boolean, accountId?: number | null): Promise<{ target: Target; firewall: NetcupFirewall } | { missing: string }> {
  for (let fresh = false; ; fresh = true) {
    const target = await locate(paths, options, api, locked, fresh, accountId);
    if (!target) return { missing: unmatched(options) };
    try {
      return { target, firewall: await api.firewall(target.serverId, target.mac) };
    } catch (error) {
      if (!(error instanceof NetcupError && error.status === 404)) throw error;
      if (fresh) return { missing: `netcup's firewall is not set up on ${target.serverName} yet: open Firewall for it in SCP and click Configure` };
    }
  }
}

async function firewallOf(paths: NetcupPaths, options: NetcupOptions, api: NetcupApi, locked: boolean): Promise<{ target: Target; firewall: NetcupFirewall }> {
  const read = await readFirewall(paths, options, api, locked);
  if ("missing" in read) failAction(read.missing);
  return read;
}

const OFF = "netcup's firewall is off for this server, so no policy has any effect. Turn it on under Firewall in SCP";

// --- What the page shows ----------------------------------------------------

export type NetcupView =
  | { state: "absent" }
  /** `address` is this server's public address, IPv4 first, for the operator to find the account that holds it. */
  | { state: "disconnected"; address: string | null }
  /** `connected` when a sign-in is saved, which the page then offers to replace or remove. */
  | { state: "error"; connected: boolean; error: string }
  | CloudConnectedView;

/** The policies on the interface, netcup's copied ones first, as one ordered list. */
function attachedOf(firewall: NetcupFirewall): (NetcupPolicy & { copied?: boolean })[] {
  return [...(firewall.copiedPolicies ?? []).map((policy) => ({ ...policy, copied: true })), ...(firewall.userPolicies ?? [])];
}

/** Whether the list changed since a pass last brought netcup in line with it, which the list watcher reads without asking netcup. */
export function netcupListChanged(options: NetcupOptions = {}): boolean {
  const paths = pathsOf(options);
  return readToken(paths) !== null && (readSyncOrNull(paths) ?? {}).rangesHash !== readCloudflareRanges(options).hash;
}

/** What the Setup checklist reads, without asking netcup. */
export function netcupSetupState(options: NetcupOptions = {}): CloudSetupState {
  const paths = pathsOf(options);
  const token = readToken(paths) !== null;
  const stored = token ? readSync(paths) : {};
  return { cloud: isNetcup(paths.vendor) || token, token, seen: seenOnly(stored.seen), seenAt: stored.seenAt ?? null };
}

/** Whether a sign-in is saved, whatever netcup.json says. */
export function netcupConnected(options: NetcupOptions = {}): boolean {
  return readToken(pathsOf(options)) !== null;
}

function seenOf(firewall: NetcupFirewall, others: Guard[], ranges: CloudflareRanges | null, before: SeenSwitch | undefined): SeenSwitch {
  const user = firewall.active ? firewall.userPolicies ?? [] : [];
  return seenSwitch(owned(user, "web").length > 0, others, ranges, before);
}

function heldOf(firewall: NetcupFirewall): boolean {
  const user = firewall.active ? firewall.userPolicies ?? [] : [];
  return ROLES.some((role) => owned(user, role).length > 0 || owned(user, role, "open").length > 0);
}

export async function netcupView(options: NetcupOptions = {}): Promise<NetcupView> {
  const paths = pathsOf(options);
  const now = nowOf(options);
  if (!readToken(paths)) {
    if (!isNetcup(paths.vendor)) return { state: "absent" };
    return { state: "disconnected", address: addressesOf(options)[0] ?? null };
  }
  const deadline = now + VIEW_BUDGET_MS;
  let clean = (text: string) => text;
  try {
    const { api, auth, accountId } = await signIn(paths, options, deadline, 5);
    clean = (text) => auth.clean(api.clean(text));
    const read = await readFirewall(paths, options, api, false, accountId);
    if ("missing" in read) {
      await withNetcupLock(paths, async () => {
        const stored = readSync(paths);
        if (readToken(paths) && stored.userId === accountId && (stored.seenAt ?? 0) < now) writeSync(paths, { seen: { web: false }, held: false, seenAt: now });
      }, 0).catch(() => {});
      return { state: "error", connected: true, error: `${read.missing}.` };
    }
    const { target, firewall } = read;
    const scene = sceneOf(paths, options, target, firewall);
    const otherGuards = scene.others.map(scene.guard);
    const mirror = scene.rules;
    const { list: ranges, rangesProblem, panel } = readRangesAndPanel(() => readCloudflareRanges(options), paths, false);
    const user = firewall.userPolicies ?? [];
    const on = scene.cloudflare.web;
    const current = !on || !ranges || netcupSignature(on.rules) === netcupSignature(netcupRules("web", ranges.ranges));
    const web = roleView("web", Boolean(on), CLOUD_ROLES.web.name, scene.open.web?.name ?? null, current, otherGuards, ranges, WORDS.noun);
    const planning = planContext(scene, ranges?.ranges ?? [], panel, options);
    await withNetcupLock(paths, async () => {
      const stored = readSync(paths);
      if (readToken(paths) && stored.userId === accountId && (stored.seenAt ?? 0) < now) writeSync(paths, { seen: seenOf(firewall, [...otherGuards, ...(scene.open.web ? [scene.guard(scene.open.web)] : [])], ranges, stored.seen), held: heldOf(firewall), seenAt: now });
    }, 0).catch(() => {});
    return {
      state: "connected", serverId: target.serverId, serverName: target.serverName, roles: { web },
      panel: panelPortView(planning, firewall.active ? gateFollow(planning, paths, options) : null),
      others: scene.others.map((policy) => policy.name),
      rules: mirror ? {
        name: mirror.name,
        current: !panel || netcupSignature(mirror.rules) === netcupSignature(planning.rulesStandIn(web.on)!.rules),
        ...(planning.sshOnly ? { ssh: { ports: planning.sshOnly, spare: !sshMissing(planning.sshOnly, otherGuards).length } } : {}),
      } : null,
      terminal: existsSync(paths.terminalConfig),
      sshClosed: firewall.active && user.some((policy) => ownerOf(policy)) ? sshMissing(sshPorts(options.run), [...otherGuards, ...(mirror ? [scene.guard(mirror)] : [])]) : [],
      rangesProblem,
      blocked: firewall.active ? null : `${OFF}.`,
    };
  } catch (error) {
    if (signInRefused(error)) return { state: "error", connected: true, error: "netcup no longer accepts the saved sign-in; connect again." };
    if (error instanceof ActionFailure) return { state: "error", connected: true, error: `${error.message}.` };
    return { state: "error", connected: true, error: `netcup could not be read: ${clean(errorMessage(error))}` };
  }
}

// --- Signing in -------------------------------------------------------------

export interface NetcupSignIn { userCode: string; verificationUri: string; interval: number; expiresIn: number }

/** Starts netcup's device sign-in: the page shows the link, and polls until the operator has granted access. */
export async function connectNetcup(options: NetcupOptions = {}): Promise<NetcupSignIn> {
  const paths = pathsOf(options);
  const auth = new NetcupAuth(options.fetch);
  let device;
  try {
    device = await auth.startDevice();
  } catch (error) {
    failAction(`Could not start netcup's sign-in: ${auth.clean(errorMessage(error))}`);
  }
  const link = device.verification_uri_complete || device.verification_uri;
  if (typeof link !== "string" || !link.startsWith(`${NETCUP_HOST}/`) || !/^[A-Z0-9-]{4,16}$/i.test(device.user_code ?? "")) {
    failAction("netcup's sign-in answered with an unexpected link or code");
  }
  const interval = Math.min(Math.max(Number(device.interval) || 5, 1), 60);
  const expiresIn = Math.min(Math.max(Number(device.expires_in) || 600, 60), 3600);
  writeState(paths.deviceFile, {
    deviceCode: device.device_code, userCode: device.user_code, verificationUri: link, interval, expiresAt: nowOf(options) + expiresIn * 1000,
  } satisfies DeviceState, paths.rootUid);
  return { userCode: device.user_code, verificationUri: link, interval, expiresIn };
}

/** Asks netcup whether the operator granted access; once they have, keeps the refresh token and finds this server. */
export async function pollNetcup(options: NetcupOptions = {}): Promise<{ pending: true; interval: number } | { notice: string }> {
  const paths = pathsOf(options);
  const device = readState<DeviceState | null>(paths.deviceFile, paths.rootUid, () => null);
  if (!device) failAction("No netcup sign-in is waiting; connect again");
  if (device.expiresAt <= nowOf(options)) {
    rmSync(paths.deviceFile, { force: true });
    failAction("The code expired before access was granted; connect again");
  }
  const auth = new NetcupAuth(options.fetch);
  let reply;
  try {
    reply = await auth.pollDevice(device.deviceCode);
  } catch (error) {
    const code = error instanceof NetcupError ? error.code : "";
    // Anything else may pass, and the code stays good until it expires, so the page keeps asking.
    if (!TERMINAL_OAUTH_ERRORS.has(code)) return { pending: true, interval: device.interval };
    rmSync(paths.deviceFile, { force: true });
    if (code === "access_denied") failAction("Access was denied in netcup; connect again to retry");
    if (code === "expired_token") failAction("The code expired before access was granted; connect again");
    failAction(`netcup's sign-in failed: ${auth.clean(errorMessage(error))}; connect again`);
  }
  if ("pending" in reply) {
    const interval = reply.pending === "slow_down" ? Math.min(device.interval + 5, 60) : device.interval;
    if (interval !== device.interval) writeState(paths.deviceFile, { ...device, interval }, paths.rootUid);
    return { pending: true, interval };
  }
  rmSync(paths.deviceFile, { force: true });
  if (!validRefreshToken(reply.refresh_token)) failAction("netcup gave no refresh token; connect again and allow offline access");
  const refreshToken = reply.refresh_token;
  const deadline = nowOf(options) + POLL_BUDGET_MS;
  const api = new NetcupApi(reply.access_token, options.fetch, { sleep: options.sleep, now: options.now, deadline });
  let saved = false;
  let revoked = false;
  try {
    const found = await findServer(api, addressesOf(options), (options.macs ?? interfaceMacs)());
    if (!found && readToken(paths)) failAction(unmatched(options));
    const userId = await findUserId(api, auth, reply.access_token, found?.serverId);
    return await withNetcupLock(paths, async () => {
      const previous = await withFileLock(paths.tokenLockFile, 15, "another netcup sign-in is being refreshed", async () => {
        const current = readToken(paths);
        if (current && !found) failAction(unmatched(options));
        const before = readSyncOrNull(paths);
        // The same account and server: what the addon recorded about them, such as `gateClosed`, still holds.
        const same = found && before?.userId === userId && before.serverId === found.serverId && before.mac === found.mac ? before : {};
        writeState(paths.tokenFile, { refreshToken }, paths.rootUid);
        try {
          replaceSync(paths, found
            ? { ...same, userId, serverId: found.serverId, mac: found.mac, serverName: found.serverName }
            : { userId, unmatchedAt: nowOf(options) });
        } catch (syncError) {
          try {
            if (current) writeState(paths.tokenFile, { refreshToken: current }, paths.rootUid);
            else rmSync(paths.tokenFile, { force: true });
          } catch {
            // Revoked and gone before the token lock is released, so no refresh can spend it.
            revoked = await auth.revoke(refreshToken).then(() => true, () => false);
            try { rmSync(paths.tokenFile, { force: true }); } catch { /* already revoked */ }
            try { rmSync(paths.syncFile, { recursive: true, force: true }); } catch { /* nothing reads it without a token */ }
          }
          throw syncError;
        }
        saved = true;
        return current;
      });
      if (previous && previous !== refreshToken) await auth.revoke(previous).catch(() => {});
      return { notice: found ? `Connected to netcup; this server is ${found.serverName} there.` : `Connected to netcup. ${unmatched(options)}.` };
    }, 15);
  } catch (error) {
    if (!saved && !revoked) await auth.revoke(refreshToken).catch(() => {});
    if (error instanceof ActionFailure) throw error;
    failAction(`Signed in, but netcup could not be read: ${auth.clean(api.clean(errorMessage(error)))}`);
  }
}

export async function disconnectNetcup(options: NetcupOptions = {}): Promise<{ notice: string }> {
  const paths = pathsOf(options);
  return withNetcupLock(paths, async () => {
    rmSync(paths.deviceFile, { force: true });
    const token = readToken(paths);
    if (!token) return { notice: "No netcup sign-in is saved." };
    // Before finding the server, which replaces a netcup.json it cannot read.
    const closed = gateClosedNote("netcup", () => readSync(paths));
    let unchecked = "";
    let refused = false;
    let active = true;
    let mine: NetcupPolicy[] = [];
    let mirror: NetcupPolicy | undefined;
    let auth = new NetcupAuth(options.fetch);
    let clean = (text: string) => auth.clean(text);
    const uncheckedBecause = (why: string) => ` netcup could not be asked which policies this server has (${why}); a clp-addons policy still there stays, and no longer follows Cloudflare's list.`;
    try {
      const session = await signIn(paths, options);
      auth = session.auth;
      clean = (text) => session.auth.clean(session.api.clean(text));
      const read = await readFirewall(paths, options, session.api, true);
      if ("missing" in read) unchecked = uncheckedBecause(read.missing);
      else {
        active = read.firewall.active;
        mine = (read.firewall.userPolicies ?? []).filter((policy) => ownerOf(policy));
        mirror = (read.firewall.userPolicies ?? []).find((policy) => isRulesPolicy(policy, read.target.serverId));
      }
    } catch (error) {
      // A leaked or revoked sign-in must always be removable; any other failure may pass, and must not leave a policy behind unseen.
      if (!signInRefused(error)) {
        failAction(`Could not ask netcup which policies this server has: ${(error instanceof ActionFailure ? error.message : clean(errorMessage(error))).replace(/\.$/, "")}. Try again; disconnecting now would leave a clp-addons policy on this server that no longer follows Cloudflare's list`);
      }
      unchecked = uncheckedBecause("it refuses the saved sign-in");
      refused = true;
    }
    const on = mine.filter((policy) => ownerOf(policy)!.access === "cloudflare");
    if (on.length && active) {
      const first = on.some((policy) => ownerOf(policy)!.role === "web") ? `Turn ${SITES_SWITCH} off first` : "Wait for the next repair, which takes it off, first";
      failAction(`${first}: ${on.map((policy) => policy.name).join(" and ")} would stay on this server and no longer follow Cloudflare's list`);
    }
    const open = mine.filter((policy) => ownerOf(policy)!.access === "open").map((policy) => policy.name);
    const inactive = on.length
      ? ` ${on.map((policy) => policy.name).join(" and ")} stay${on.length === 1 ? "s" : ""} on this server while netcup's firewall is off, and will no longer follow Cloudflare's list; remove ${on.length === 1 ? "it" : "them"} in SCP before turning the firewall on again.`
      : "";
    const staying = `${open.length ? ` ${open.join(" and ")} stay${open.length === 1 ? "s" : ""} on this server, so those ports stay open to anyone; remove ${open.length === 1 ? "it" : "them"} in SCP if you no longer want that.` : ""}${mirror ? ` ${mirror.name} stays on this server and no longer follows CloudPanel's Firewall rules; remove it in SCP with the others.` : ""}`;
    // Under the token lock, so a refresh running now cannot write a rotated token back.
    const revoked = await withFileLock(paths.tokenLockFile, 30, "another netcup sign-in is being refreshed", async () => {
      const done = await auth.revoke(readToken(paths) ?? token).then(() => true, () => false);
      rmSync(paths.tokenFile, { force: true });
      rmSync(paths.syncFile, { recursive: true, force: true });
      return done;
    });
    let timeSync = "";
    // A refused sign-in shows nothing, and the addon's policies may still be there.
    if (!refused && !open.length && !on.length) {
      try { withdrawNetcupTimeSync(options); }
      catch (error) { timeSync = ` This server's time sync could not be put back (${errorMessage(error).replace(/\.$/, "")}); it stays pointed at time.cloudflare.com and ptbtime1.ptb.de.`; }
    }
    return { notice: `The netcup sign-in is removed${revoked ? " and revoked" : "; netcup could not be asked to revoke it, so it lapses once unused"}.${inactive}${staying}${unchecked}${closed}${timeSync}` };
  });
}

// --- Changes ----------------------------------------------------------------

function failureText(clean: (text: string) => string, error: unknown, doing: string): string {
  if (error instanceof ActionFailure) return error.message;
  if (signInRefused(error)) return `netcup no longer accepts the saved sign-in; connect again to ${doing}`;
  return `Could not ${doing}: ${clean(errorMessage(error))}`;
}

/** Whether netcup surely changed nothing for a write that failed: it refused it, or the write was never sent. */
const refusedByNetcup = (error: unknown) => error instanceof ActionFailure || (error instanceof ProviderError && error.status >= 400 && error.status < 500);

/** Why a write of this server's policies failed, and what it left: netcup took the change once it answered with a task, and changed nothing when it refused it. */
function writeFailure(clean: (text: string) => string, error: unknown, doing: string): string {
  const detail = error instanceof NetcupError ? clean(error.detail).replace(/\.$/, "") : "";
  if (error instanceof NetcupError && error.code === "running") {
    return `Could not wait for netcup to ${doing}: netcup ${detail}. Reload the page in a minute to see what this server has.`;
  }
  if (error instanceof NetcupError && TASK_FAILED.has(error.code)) return `Could not ${doing}: netcup ${detail}. See Firewall in SCP for what this server has now.`;
  return `${failureText(clean, error, doing)}. ${refusedByNetcup(error) ? "Nothing on this server was changed." : "netcup may have taken it anyway; reload the page to see what this server has."}`;
}

type Attached = NetcupPolicy & { copied?: boolean };

const copiedIds = (firewall: NetcupFirewall) => (firewall.copiedPolicies ?? []).map((policy) => policy.id);
const assigned = (firewall: NetcupFirewall) => JSON.stringify([firewall.active, (firewall.userPolicies ?? []).map((policy) => policy.id), copiedIds(firewall)]);

/** Asked right before each `setFirewall`, which would drop a policy put on in SCP since `read`, or turn a firewall switched off since back on. */
async function requireUnchanged(api: NetcupApi, target: Target, read: NetcupFirewall): Promise<void> {
  if (assigned(await api.firewall(target.serverId, target.mac)) !== assigned(read)) {
    failAction("This server's policies changed in netcup meanwhile; try again");
  }
}

/** The policies on the interface that are not the addon's. */
const othersOf = (attached: Attached[], serverId: number) => attached.filter((policy) => policy.copied || (!ownerOf(policy) && !isRulesPolicy(policy, serverId)));

const addonOn = (firewall: NetcupFirewall, serverId: number) => (firewall.userPolicies ?? []).some((policy) => ownerOf(policy) || isRulesPolicy(policy, serverId));

/**
 * Whether netcup drops by default with no inbound rule of the operator's: its
 * own policies did that, and keep doing it. Once an addon policy is on, netcup
 * drops for that reason too, so the answer is the one seen before it.
 */
function dropsAnyway(firewall: NetcupFirewall, serverId: number, seen?: boolean): boolean {
  if (othersOf(attachedOf(firewall), serverId).some((policy) => !policy.copied && hasIngress(policy))) return false;
  return addonOn(firewall, serverId) ? seen ?? false : firewall.ingressImplicitRule === "DROP_ALL";
}

/** Whether netcup lets in what the policies leave undecided, once only `after` is on the interface. */
const fallsOpenWith = (drops: boolean, after: Attached[]) => !drops && !after.some((policy) => !policy.copied && hasIngress(policy));

/** This server's policies as a change sees them. */
function sceneOf(paths: NetcupPaths, options: NetcupOptions, target: Target, firewall: NetcupFirewall) {
  const attached: Attached[] = attachedOf(firewall);
  const user = firewall.userPolicies ?? [];
  const byRole = (access: Access) => Object.fromEntries(ROLES.map((role) => [role, owned(user, role, access)[0] ?? null])) as Record<CloudRole, NetcupPolicy | null>;
  const userIngress = user.some(hasIngress);
  const ours = addressesOf(options).map(parseCidr).filter((cidr): cidr is Cidr => cidr !== null);
  const stored = readSyncOrNull(paths);
  return {
    paths, firewall, attached,
    serverId: target.serverId,
    serverName: target.serverName,
    guard: (policy: NetcupPolicy) => guardOf(policy, ours),
    others: othersOf(attached, target.serverId),
    cloudflare: byRole("cloudflare"),
    open: byRole("open"),
    rules: user.find((policy) => isRulesPolicy(policy, target.serverId)) ?? null,
    fallsOpenNow: firewall.ingressImplicitRule ? firewall.ingressImplicitRule === "ACCEPT_ALL" : !userIngress,
    /** Dropping by default with no inbound rule of the operator's: netcup's own policies did that, and keep doing it. */
    dropsAnyway: dropsAnyway(firewall, target.serverId, stored?.dropsAnyway),
    gateClosed: stored?.gateClosed === true,
    pending: changePending(stored, nowOf(options)),
  };
}
type Scene = ReturnType<typeof sceneOf>;

type Session = Pick<Awaited<ReturnType<typeof signIn>>, "api" | "auth">;

function contextOf(paths: NetcupPaths, options: NetcupOptions, session: Session, target: Target & { userId: number }, firewall: NetcupFirewall, policies: NetcupPolicy[]) {
  const { api, auth } = session;
  return {
    ...sceneOf(paths, options, target, firewall),
    api, target, policies,
    now: nowOf(options),
    clean: (text: string) => auth.clean(api.clean(text)),
  };
}
type Context = ReturnType<typeof contextOf>;

/** Everything a change decides from, read once; a change other than following the gate needs netcup's firewall on. */
async function context(options: NetcupOptions, deadline: number, requireActive = true): Promise<Context> {
  const paths = pathsOf(options);
  if (!readToken(paths)) failAction("Connect netcup first");
  let session: Awaited<ReturnType<typeof signIn>>;
  let found: Awaited<ReturnType<typeof firewallOf>>;
  let userId: number;
  let policies: NetcupPolicy[];
  try {
    session = await signIn(paths, options, deadline);
    found = await firewallOf(paths, options, session.api, true);
    userId = await userIdOf(paths, session.api, session.auth, session.access, found.target.serverId);
    policies = await session.api.policies(userId);
  } catch (error) {
    failAction(failureText((text) => text, error, "read this server's policies"));
  }
  if (requireActive && !found.firewall.active) failAction(`${OFF} first`);
  return contextOf(paths, options, session, { ...found.target, userId }, found.firewall, policies);
}

/** This server's policy for CloudPanel's own rules as it will be. */
function rulesStandIn(ctx: Scene, panel: PanelRules, webCloudflare: boolean, sshOnly: number[] | null): NetcupPolicy {
  return {
    id: ctx.rules?.id ?? 0, name: rulesName(ctx.serverId), description: rulesDescription(sshOnly),
    rules: netcupServerRules(serverRules(panel.rows, webCloudflare, sshOnly)),
  };
}

/**
 * netcup drops by default once a policy on the interface has an inbound rule.
 * Whether netcup's copied policies count is not documented, so what they do
 * now is what they keep doing.
 */
function planContext(ctx: Scene, ranges: string[], panel: PanelRules | null, options: NetcupOptions): PlanContext<Attached> {
  const sshOnly = fallsOpenWith(ctx.dropsAnyway, ctx.others) ? null : sshOnlyOf(ctx.rules);
  return {
    ...ctx,
    fallsOpenAfter: (after) => fallsOpenWith(ctx.dropsAnyway, after),
    standIn: (role, access) => ({
      id: 0, name: access === "open" ? CLOUD_ROLES[role].open : CLOUD_ROLES[role].name,
      description: descriptionFor(access, 0), rules: access === "open" ? netcupOpenRules(role) : netcupRules(role, ranges),
    }),
    rulesStandIn: (webCloudflare) => panel ? rulesStandIn(ctx, panel, webCloudflare, sshOnly) : null,
    sshOnly, gateOn: panelGateOn(options.gate),
    keeps: KEPT,
  };
}

async function rewrite(api: NetcupApi, userId: number, policy: NetcupPolicy, description: string, rules: NetcupRule[]): Promise<void> {
  await api.updatePolicy(userId, policy.id, policy.name, description, rules,
    (answered) => answered.description === description && netcupSignature(answered.rules) === netcupSignature(rules));
}

/**
 * Whether a policy only lets Cloudflare reach the role's ports: TCP accepts
 * on exactly those ports, each from the same sources, both address families,
 * every source inside this server's list, ICMP and ICMPv6 from anyone, and NTP
 * replies from every pinned server and no other. A newer list that adds a range
 * fails this until this server's list catches up, and is then rewritten to this
 * server's list for a while; only Cloudflare stays let in throughout.
 */
function cloudflareOnly(role: CloudRole, rules: NetcupRule[] | undefined, ranges: string[]): boolean {
  const cloudflare = ranges.map(parseCidr).filter((cidr): cidr is Cidr => cidr !== null);
  const ports = CLOUD_ROLES[role].ports.map((port) => String(port));
  const sources = new Map<string, Set<string>>();
  const icmp = { ICMP: false, ICMPv6: false };
  const ntp = new Set<string>();
  for (const rule of rules ?? []) {
    if (rule.direction !== "INGRESS" || rule.action !== "ACCEPT") return false;
    if (rule.protocol === "ICMP" || rule.protocol === "ICMPv6") {
      icmp[rule.protocol as keyof typeof icmp] ||= fromAnyone(rule, rule.protocol === "ICMP" ? ANYONE[0]! : ANYONE[1]!);
      continue;
    }
    if (isNtpReply(rule)) {
      for (const source of canonicalList(rule.sources)) ntp.add(source);
      continue;
    }
    if (rule.protocol !== "TCP" || rule.sourcePorts || rule.destinations?.length || !rule.sources?.length) return false;
    if (!ports.includes(rule.destinationPorts ?? "")) return false;
    const set = sources.get(rule.destinationPorts!) ?? new Set<string>();
    for (const raw of rule.sources) {
      const cidr = parseCidr(raw);
      if (!cidr || !cloudflare.some((range) => contains(range, cidr))) return false;
      set.add(cidr.text);
    }
    sources.set(rule.destinationPorts!, set);
  }
  const each = ports.map((port) => [...(sources.get(port) ?? [])].sort());
  const first = each[0]!;
  return each.every((list) => list.join() === first.join()) && first.some((text) => !text.includes(":")) && first.some((text) => text.includes(":"))
    && icmp.ICMP && icmp.ICMPv6 && NTP_SOURCES.every((source) => ntp.has(source));
}

/**
 * Rewrites an owned policy's rules to the list unless they match, or a server
 * with a newer list wrote them and they still let only Cloudflare in.
 */
async function bringCurrent(api: NetcupApi, userId: number, role: CloudRole, policy: NetcupPolicy, list: CloudflareRanges, now = Date.now()): Promise<"current" | "rewritten" | "newer"> {
  const rules = netcupRules(role, list.ranges);
  if (netcupSignature(policy.rules) === netcupSignature(rules)) return "current";
  if (!mayRewrite(policy, list.refreshedAt, now) && cloudflareOnly(role, policy.rules, list.ranges)) return "newer";
  await rewrite(api, userId, policy, descriptionFor("cloudflare", list.refreshedAt), rules);
  return "rewritten";
}

/** Puts an open policy's fixed rules back unless they match. */
async function bringOpenCurrent(api: NetcupApi, userId: number, role: CloudRole, policy: NetcupPolicy): Promise<boolean> {
  if (netcupSignature(policy.rules) === netcupSignature(netcupOpenRules(role))) return false;
  await rewrite(api, userId, policy, descriptionFor("open", 0), netcupOpenRules(role));
  return true;
}

async function ensureOwnedPolicy(
  api: NetcupApi,
  userId: number,
  policies: NetcupPolicy[],
  name: string,
  existing: NetcupPolicy | undefined,
  create: () => Promise<NetcupPolicy>,
  sync: (full: NetcupPolicy) => Promise<unknown>,
): Promise<number> {
  if (!existing) {
    if (policies.some((policy) => policy.name === name)) {
      failAction(`A policy named ${name} already exists in this netcup account without "${OWNER_MARK}" in its description; rename or delete it in SCP`);
    }
    return (await create()).id;
  }
  await sync(await api.policy(userId, existing.id));
  return existing.id;
}

/** The role's policy of that access, current, creating it if the account has none; returns its id. */
function ensurePolicy(ctx: Context, role: CloudRole, access: Access, list: CloudflareRanges | null): Promise<number> {
  const { api, target } = ctx;
  const name = access === "open" ? CLOUD_ROLES[role].open : CLOUD_ROLES[role].name;
  return ensureOwnedPolicy(
    api, target.userId, ctx.policies, name, owned(ctx.policies, role, access)[0],
    () => api.createPolicy(target.userId, name, descriptionFor(access, list?.refreshedAt ?? 0), access === "open" ? netcupOpenRules(role) : netcupRules(role, list!.ranges)),
    (full) => access === "open" ? bringOpenCurrent(api, target.userId, role, full) : bringCurrent(api, target.userId, role, full, list!, ctx.now),
  );
}

/** This server's policy for CloudPanel's rules with these rules, creating it if the account has none; returns its id. */
function ensureRulesPolicy(api: NetcupApi, userId: number, serverId: number, policies: NetcupPolicy[], rules: NetcupRule[], description = RULES_POLICY_DESCRIPTION): Promise<number> {
  const name = rulesName(serverId);
  return ensureOwnedPolicy(
    api, userId, policies, name, policies.filter((policy) => isRulesPolicy(policy, serverId)).sort((a, b) => a.id - b.id)[0],
    () => api.createPolicy(userId, name, description, rules),
    async (full) => {
      if (netcupSignature(full.rules) !== netcupSignature(rules) || String(sshOnlyOf(full)) !== String(sshOnlyOf({ ...full, description }))) await rewrite(api, userId, full, description, rules);
    },
  );
}

/**
 * Carries out a plan in one write: netcup replaces the interface's policies
 * at once, so nothing is open or closed in between, and a refused write
 * changes nothing. The addon's policies go after the operator's, so a drop of
 * theirs still comes first. The policy for CloudPanel's rules is written
 * before that when it is not on the server yet, and after it when it is, so
 * the rules it already holds stay until the assignment is in place.
 */
async function apply(ctx: Context, plan: Plan<Attached>, list: CloudflareRanges | null, words: ApplyWords): Promise<void> {
  const ids = new Map<string, number>();
  const wanted: [CloudRole, Access][] = [...[...plan.cloudflare].map((each) => [each, "cloudflare"] as [CloudRole, Access]), ...[...plan.open].map((each) => [each, "open"] as [CloudRole, Access])];
  for (const [each, access] of wanted) {
    const kept = access === "open" ? ctx.open[each] : ctx.cloudflare[each];
    const name = access === "open" ? CLOUD_ROLES[each].open : CLOUD_ROLES[each].name;
    try {
      if (kept && each === words.refresh && access === "cloudflare") {
        await bringCurrent(ctx.api, ctx.target.userId, each, await ctx.api.policy(ctx.target.userId, kept.id), list!, ctx.now);
      }
      ids.set(name, kept?.id ?? await ensurePolicy(ctx, each, access, list));
    } catch (error) {
      failAction(`${failureText(ctx.clean, error, `prepare ${name}`)}. Nothing on this server was changed.`);
    }
  }
  const mirror = ctx.rules;
  if (plan.rules && !mirror) {
    try {
      ids.set(plan.rules.name, await ensureRulesPolicy(ctx.api, ctx.target.userId, ctx.target.serverId, ctx.policies, plan.rules.rules ?? [], plan.rules.description ?? undefined));
    } catch (error) {
      failAction(`${failureText(ctx.clean, error, `prepare ${plan.rules.name}`)}. Nothing on this server was changed.`);
    }
  } else if (plan.rules && mirror) {
    ids.set(mirror.name, mirror.id);
  }
  const user = ctx.firewall.userPolicies ?? [];
  const keep = new Set(ids.values());
  const operators = user.filter((policy) => !ownerOf(policy) && !isRulesPolicy(policy, ctx.target.serverId)).map((policy) => policy.id);
  const addons = [...user.filter((policy) => keep.has(policy.id)).map((policy) => policy.id),
    ...[...keep].filter((id) => !user.some((policy) => policy.id === id))];
  try {
    await requireUnchanged(ctx.api, ctx.target, ctx.firewall);
  } catch (error) {
    failAction(`${failureText(ctx.clean, error, "read this server's policies again")}. No policy was put on or taken off this server.`);
  }
  const wantedIds = [...operators, ...addons];
  // Only the rules policy's content changes, so there is nothing to assign.
  const same = String(wantedIds) === String(user.map((policy) => policy.id)) && !changePending(readSync(ctx.paths), ctx.now);
  // Recorded first: netcup may close 8443 even when the write fails to say it did.
  if (words.gateClosed) writeSync(ctx.paths, { gateClosed: true });
  try {
    if (!same) await ctx.api.setFirewall(ctx.target.serverId, ctx.target.mac, wantedIds, copiedIds(ctx.firewall));
  } catch (error) {
    if (words.gateClosed && refusedByNetcup(error)) writeSync(ctx.paths, { gateClosed: ctx.gateClosed || undefined });
    else if (!refusedByNetcup(error) && !(error instanceof NetcupError && TASK_FAILED.has(error.code))) writeSync(ctx.paths, { pendingAt: ctx.now });
    failAction(writeFailure(ctx.clean, error, words.doing));
  }
  // What the plan leaves on this server, which the time sync and the Setup checklist read.
  writeSync(ctx.paths, {
    dropsAnyway: ctx.dropsAnyway, seen: seenSwitch(plan.cloudflare.has("web"), ctx.others.map(ctx.guard), list, readSync(ctx.paths).seen), held: plan.cloudflare.size + plan.open.size > 0,
    seenAt: ctx.now, gateClosed: words.gateClosed || undefined, pendingAt: undefined,
  });
  if (plan.rules && mirror && (netcupSignature(mirror.rules) !== netcupSignature(plan.rules.rules) || String(sshOnlyOf(mirror)) !== String(sshOnlyOf(plan.rules)))) {
    try {
      await rewrite(ctx.api, ctx.target.userId, mirror, plan.rules.description ?? RULES_POLICY_DESCRIPTION, plan.rules.rules ?? []);
    } catch (error) {
      if (same || words.rulesOnly) failAction(writeFailure(ctx.clean, error, `update ${mirror.name}`));
      failAction(`${words.done}, but ${failureText(ctx.clean, error, `update ${mirror.name}`).replace(/^C/, "c")}; repair tries again.`);
    }
  }
}

interface ApplyWords {
  /** The role whose attached Cloudflare policy is brought current first. */
  refresh: CloudRole | null;
  /** What the write does, for its failure. */
  doing: string;
  /** What is true once the write held, for a later failure. */
  done: string;
  gateClosed: boolean;
  /** New rules in the policy are all the change is for. */
  rulesOnly?: boolean;
}

/**
 * The sites switch. Turning it on puts the Cloudflare policy on this server
 * after the safeguards pass and the operator confirmed the review; off takes
 * it off, likewise confirmed. Either also puts on or takes off the open
 * policies the plan calls for, in the same write. Each check runs here, never
 * only in the page.
 */
export async function setNetcupSites(
  enabled: boolean,
  confirm: unknown,
  options: NetcupOptions = {},
  typed?: unknown,
): Promise<{ review: CloudReview } | { notice: string }> {
  const paths = pathsOf(options);
  const deadline = nowOf(options) + SWITCH_BUDGET_MS;
  const change = () => withNetcupLock(paths, async () => {
    const ctx = await context(options, deadline);
    const on = ctx.cloudflare.web;
    const stale = ctx.open.web;
    if (enabled && on && !stale) return { notice: `${SITES_SWITCH} is already on.` };
    if (!enabled && !on) return { notice: `${SITES_SWITCH} is already off.` };
    const { list, panel } = readRangesAndPanel(() => readCloudflareRanges(options), paths, enabled);
    // Turning on reads the policy as it will be: an attached one is brought current first.
    const planning = planContext(enabled ? { ...ctx, cloudflare: { ...ctx.cloudflare, web: null } } : ctx, list?.ranges ?? [], panel, options);
    const plan = planFor(planning, enabled);
    const words = timesyncdInUse(options) ? WORDS : { ...WORDS, closesMore: `${WORDS.closesMore}${NO_TIMESYNCD}` };
    const review = await checkSwitchConfirmation(enabled, confirm, typed, planning, plan, list, paths, options, words);
    if (review) return { review };
    await apply(ctx, plan, list, {
      refresh: enabled ? "web" : null,
      doing: enabled ? `put ${CLOUD_ROLES.web.name} on this server` : `take ${CLOUD_ROLES.web.name} off this server`,
      done: `${SITES_SWITCH} is ${enabled ? "on" : "off"}`,
      gateClosed: gateClosedAfter(planning, plan),
    });
    if (enabled) writeSync(paths, { rangesHash: list!.hash });
    let timeSync = "";
    try { keepNetcupTimeSync(options); } catch (error) { timeSync = timeSyncFailed(error); }
    return { notice: switchNotice(enabled, ctx.others.map(ctx.guard), list?.ranges ?? null, WORDS, "is on this server", timeSync) };
  }, 60);
  // A confirmed change keeps the Panel gate as it read it until 8443 here is planned and carried out.
  return typeof confirm === "string" ? withPanelGateLocks("netcup firewall", change, options.gate) : change();
}

/** The SSH switch: opens SSH beside the operator's own policies that keep it closed, or takes that off again. */
export async function setNetcupSsh(enabled: boolean, options: NetcupOptions = {}): Promise<{ notice: string }> {
  const paths = pathsOf(options);
  const deadline = nowOf(options) + SWITCH_BUDGET_MS;
  return withNetcupLock(paths, async () => {
    const ctx = await context(options, deadline);
    const { panel } = readRangesAndPanel(() => readCloudflareRanges(options), paths, false);
    const planning = planContext(ctx, [], panel, options);
    const alone = fallsOpenWith(ctx.dropsAnyway, ctx.others);
    const standInFor = (ports: number[]) => panel ? rulesStandIn(ctx, panel, ctx.cloudflare.web !== null, alone ? null : ports) : null;
    const { plan, notice } = sshPlan(planning, enabled, sshPortsToOpen(options.run), standInFor, WORDS);
    if (!plan) return { notice };
    const name = rulesName(ctx.serverId);
    await apply(ctx, plan, null, {
      refresh: null, doing: enabled ? `put ${name} on this server` : `take ${name} off this server`,
      done: notice.replace(/\.$/, ""), gateClosed: planning.gateClosed, rulesOnly: enabled && ctx.rules !== null,
    });
    return { notice };
  }, 60);
}

/** What brings 8443 here in line with the Panel gate, or null when it is. Refuses when that would close anything else. */
function planFollow(ctx: Context, options: NetcupOptions) {
  const { list, panel } = readRangesAndPanel(() => readCloudflareRanges(options), ctx.paths, false);
  const planning = planContext(ctx, list?.ranges ?? [], panel, options);
  const follow = gateFollow(planning, ctx.paths, options);
  if (!follow) {
    if (staleGateClosed(planning)) writeSync(ctx.paths, { gateClosed: undefined });
    return null;
  }
  if (follow.held.length) failAction(heldText(follow.held));
  return { planning, plan: follow.plan, list };
}

/**
 * Brings 8443 here in line with the Panel gate, the sites switch as it is.
 * It needs no review: it closes nothing but 8443, which the gate already
 * keeps from anyone but loopback. The caller holds the gate's lock, so the
 * gate stays as this reads it.
 */
async function followGate(ctx: Context, options: NetcupOptions): Promise<string | null> {
  const behind = planFollow(ctx, options);
  if (!behind) return null;
  const done = "Port 8443 follows Panel access";
  await apply(ctx, behind.plan, behind.list, { refresh: null, doing: "make port 8443 follow Panel access", done, gateClosed: gateClosedAfter(behind.planning, behind.plan) });
  return followLine(behind.planning, behind.plan, "netcup", "put on");
}

async function followHere(paths: NetcupPaths, options: NetcupOptions, deadline = nowOf(options) + SWITCH_BUDGET_MS): Promise<string | null> {
  if (!readToken(paths)) return null;
  const ctx = await context(options, deadline, false);
  return ctx.firewall.active ? followGate(ctx, options) : null;
}

/** After the Panel gate turns on or off: 8443 here follows it, while one of the addon's policies is on this server. */
export async function followGateNetcup(options: NetcupOptions = {}, deadline?: number): Promise<string | null> {
  const paths = pathsOf(options);
  if (!existsSync(paths.tokenFile)) return null;
  return withNetcupLock(paths, async () => {
    const line = await followHere(paths, options, deadline);
    if (!line) return null;
    try { keepNetcupTimeSync(options); } catch (error) { return `${line}.${timeSyncFailed(error)}`; }
    return line;
  }, 60);
}

/**
 * Keeps this server's policy for CloudPanel's own rules in line with them: on
 * while any of the addon's role policies is, when no policy of the operator's
 * has inbound rules, and current. One the SSH switch put on holds SSH's ports
 * alone while a policy of the operator's makes netcup drop. Rules that cannot be
 * read leave it as it is.
 */
async function keepRules(api: NetcupApi, userId: number, target: Target, firewall: NetcupFirewall, policies: NetcupPolicy[], panel: PanelRules | null, drops: boolean): Promise<string | null> {
  if (!firewall.active) return null;
  const user = firewall.userPolicies ?? [];
  const copied = copiedIds(firewall);
  const mirror = user.find((policy) => isRulesPolicy(policy, target.serverId));
  const roleOn = user.some((policy) => ownerOf(policy));
  if (mirror && !roleOn) {
    await requireUnchanged(api, target, firewall);
    await api.setFirewall(target.serverId, target.mac, user.filter((policy) => policy !== mirror).map((policy) => policy.id), copied);
    return `netcup policy ${mirror.name} taken off with the last of the addon's policies`;
  }
  if (!roleOn || !panel) return null;
  const fallsOpen = fallsOpenWith(drops, othersOf(attachedOf(firewall), target.serverId));
  const sshOnly = fallsOpen ? null : sshOnlyOf(mirror);
  const rules = netcupServerRules(serverRules(panel.rows, owned(user, "web").length > 0, sshOnly));
  if (mirror) {
    const full = await api.policy(userId, mirror.id);
    if (netcupSignature(full.rules) === netcupSignature(rules) && String(sshOnlyOf(full)) === String(sshOnly)) return null;
    await rewrite(api, userId, full, rulesDescription(sshOnly), rules);
    return `netcup policy ${mirror.name} set to CloudPanel's Firewall rules`;
  }
  if (!rulesWanted(false, fallsOpen)) return null;
  const id = await ensureRulesPolicy(api, userId, target.serverId, policies, rules);
  await requireUnchanged(api, target, firewall);
  await api.setFirewall(target.serverId, target.mac, [...user.map((policy) => policy.id), id], copied);
  return `netcup policy ${rulesName(target.serverId)} put on this server for CloudPanel's Firewall rules`;
}

/** The ufw watcher's pass: brings this server's policy for CloudPanel's rules current once those changed. */
async function syncNetcupRules(paths: NetcupPaths, options: NetcupOptions): Promise<string | null> {
  const stored = readSyncOrNull(paths) ?? {};
  let panel: PanelRules;
  try { panel = readPanelRules(paths); } catch (error) {
    throw new Error(`netcup policies: ${errorMessage(error)}; ${stored.serverId ? rulesName(stored.serverId) : "the policy for them"} was not changed`);
  }
  if (stored.rulesHash === panel.hash) return null;
  let clean = (text: string) => text;
  let line: string | null = null;
  try {
    const { api, auth, access } = await signIn(paths, options);
    clean = (text) => auth.clean(api.clean(text));
    const userId = await userIdOf(paths, api, auth, access, stored.serverId);
    const read = await readFirewall(paths, options, api, true);
    if ("missing" in read || !read.firewall.active) return null;
    line = await keepRules(api, userId, read.target, read.firewall, await api.policies(userId), panel, dropsAnyway(read.firewall, read.target.serverId, stored.dropsAnyway));
  } catch (error) {
    throw new Error(signInRefused(error) ? "netcup policies: netcup no longer accepts the saved sign-in; connect again" : `netcup policies: ${clean(errorMessage(error))}`);
  }
  writeSync(paths, { rulesHash: panel.hash });
  return line;
}

/**
 * Keeps the addon's policies in this netcup account in line with the list,
 * writing only what differs. `rules` is the ufw watcher's pass, which asks
 * netcup nothing until CloudPanel's Firewall rules or their protocols
 * change; `repair` reads the policies and this server every
 * time, so a change made in SCP is put back, 8443 follows the Panel gate, and
 * the switch as last seen stays current. Policies are never deleted: netcup
 * does not say whether deleting one still in use takes it off the servers
 * that have it.
 */
export async function syncNetcup(mode: "repair" | "rules", options: NetcupOptions = {}): Promise<string | null> {
  const paths = pathsOf(options);
  if (!existsSync(paths.tokenFile)) return null;
  const synced = await withNetcupLock(paths, async () => {
    if (!readToken(paths)) return null;
    const dropped = withoutPanelSwitch(readSyncOrNull(paths) ?? {});
    if (dropped) writeSync(paths, dropped);
    if (mode === "rules") return syncNetcupRules(paths, options);
    const failures: string[] = [];
    let list: CloudflareRanges | null = null;
    // Repair still keeps the rest without the list; only the Cloudflare policy's rules need it.
    try { list = readCloudflareRanges(options, `the rules of ${CLOUD_ROLES.web.name}`); }
    catch (error) { failures.push(`netcup policies: ${errorMessage(error)}`); }
    const stored = readSyncOrNull(paths) ?? {};
    let clean = (text: string) => text;
    let rewritten = 0, reopened = 0, newer = 0, stale = 0;
    let missing = "";
    let rulesLine: string | null = null;
    let behind = false;
    let current = false;
    try {
      const { api, auth, access } = await signIn(paths, options);
      clean = (text) => auth.clean(api.clean(text));
      const userId = await userIdOf(paths, api, auth, access, stored.serverId);
      const policies = await api.policies(userId);
      for (const listed of policies) {
        const owner = ownerOf(listed);
        if (!owner) continue;
        const policy = await api.policy(userId, listed.id);
        if (owner.access === "open") {
          if (await bringOpenCurrent(api, userId, owner.role, policy)) reopened++;
          continue;
        }
        // 8443 follows the Panel gate, so the panel's Cloudflare policy is only taken off.
        if (owner.role === "panel" || !list) continue;
        const result = await bringCurrent(api, userId, owner.role, policy, list, nowOf(options));
        if (result === "rewritten") rewritten++;
        if (result === "newer") newer++;
      }
      current = true;
      const read = await readFirewall(paths, options, api, true);
      if ("missing" in read) {
        missing = read.missing;
        writeSync(paths, { seen: { web: false }, held: false, seenAt: nowOf(options) });
      } else {
        const { target, firewall } = read;
        const user = firewall.userPolicies ?? [];
        // An open policy beside the Cloudflare one only lets everyone else in.
        const extra = owned(user, "web").length ? owned(user, "web", "open") : [];
        if (extra.length && firewall.active) {
          const keep = user.filter((policy) => !extra.includes(policy)).map((policy) => policy.id);
          await requireUnchanged(api, target, firewall);
          await api.setFirewall(target.serverId, target.mac, keep, copiedIds(firewall));
          stale = extra.length;
        }
        const scene = sceneOf(paths, options, target, firewall);
        writeSync(paths, { seen: seenOf(firewall, scene.others.map(scene.guard), list, stored.seen), held: heldOf(firewall), seenAt: nowOf(options) });
        let panel: PanelRules | null = null;
        try { panel = readPanelRules(paths); } catch (error) { failures.push(`netcup policies: ${errorMessage(error)}; ${rulesName(target.serverId)} was not changed`); }
        const current = { ...firewall, userPolicies: user.filter((policy) => !extra.includes(policy)) };
        const drops = dropsAnyway(current, target.serverId, stored.dropsAnyway);
        if (!addonOn(current, target.serverId) && drops !== stored.dropsAnyway) writeSync(paths, { dropsAnyway: drops });
        rulesLine = await keepRules(api, userId, target, current, policies, panel, drops);
        if (panel && firewall.active) writeSync(paths, { rulesHash: panel.hash });
        if (firewall.active) {
          try {
            const [now, all] = await Promise.all([api.firewall(target.serverId, target.mac), api.policies(userId)]);
            if (now.active) behind = planFollow(contextOf(paths, options, { api, auth }, { ...target, userId }, now, all), options) !== null;
          } catch (error) {
            failures.push(`netcup policies: ${failureText(clean, error, "read this server's policies")}`);
          }
        }
      }
    } catch (error) {
      failures.push(signInRefused(error) ? "netcup policies: netcup no longer accepts the saved sign-in; connect again" : `netcup policies: ${clean(errorMessage(error))}`);
    }
    if (current && list && stored.rangesHash !== list.hash) writeSync(paths, { rangesHash: list.hash });
    return { failures, counts: { rewritten, reopened, stale, newer }, rulesLine, missing, behind };
  });
  if (synced === null || typeof synced === "string") return synced;
  const { failures, counts, rulesLine, missing, behind } = synced;
  let followed: string | null = null;
  // The gate's lock comes before netcup's, so it is taken only now, and only when 8443 has to change.
  if (behind) {
    try { followed = await withPanelGateLock(() => withNetcupLock(paths, () => followHere(paths, options), 60), options.gate); }
    catch (error) { failures.push(`netcup policies: ${errorMessage(error)}`); }
  }
  // Last, from the policies as last seen, so a repair that cannot reach netcup still puts the drop-in back.
  let timeSync: string | null = null;
  try { timeSync = await withNetcupLock(paths, async () => keepNetcupTimeSync(options), 60); }
  catch (error) { failures.push(`netcup time sync: ${errorMessage(error)}`); }
  const lines = formatSyncSummary("netcup policy", "netcup policies", counts, [rulesLine, followed, missing, timeSync]);
  if (failures.length) throw new Error([...failures, ...lines].join("; "));
  return lines.join("; ") || null;
}
