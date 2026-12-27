/**
 * Hetzner Cloud Firewalls that let only Cloudflare reach this server's web
 * ports, and keep the panel's port 8443 in line with the Panel gate. The addon
 * owns firewalls per Hetzner project, found by label: one whose rules are
 * computed from CloudPanel's Cloudflare list the same way on every server,
 * and per role one open to anyone. Each server attaches them to itself alone,
 * with a firewall of its own that keeps CloudPanel's Firewall rules open. See
 * "Hetzner Cloud Firewall" in docs/decisions/firewall.md.
 */
import { existsSync, rmSync } from "node:fs";
import { ActionFailure, failAction } from "../../lib/action";
import type { CommandResult } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { withFileLock, withFileLockSync } from "../../lib/file-lock";
import { addonStateDir, LOCK_DIR } from "../../lib/paths";
import type { ApiFetch } from "../../lib/provider-http";
import { readState, writeState } from "../../lib/root-state";
import {
  ANYONE, canonicalList, checkSwitchConfirmation, CLOUD_ROLES, DEFAULT_HOST_PATHS, firmwareVendor, followLine, formatSyncSummary,
  changePending, gateClosedAfter, gateClosedNote, gateFollow, heldText, mayRewriteAt, OPEN_DESCRIPTION, panelPortView, planFor, readCloudflareRangesFrom, readPanelRules, readRangesAndPanel,
  readSync as readSyncFile, roleView, ROLES, RULE_DESCRIPTION, RULES_DESCRIPTION, rulesName, seenOnly, seenSwitch, serverRules, SITES_SWITCH,
  sshMissing, sshPlan, sshPorts, sshPortsToOpen, staleGateClosed, switchNotice, withoutPanelSwitch, writeSync as writeSyncFile,
  type Access, type CloudConnectedView, type CloudflareRanges, type CloudReview, type CloudRole, type CloudSetupState, type Guard,
  type HostPaths, type PanelRules, type Plan, type PlanContext, type ProviderWords, type SeenState, type SeenSwitch, type ServerRule,
} from "./cloud-firewall";
import {
  HetznerApi, HetznerError, hetznerHostname, hetznerServerId, refusedByHetzner, validToken, type HetznerFirewall, type HetznerRule, type HetznerServer,
} from "./hetzner-api";
import { withPanelGateLock, withPanelGateLocks, type GateOptions } from "./panel-gate";
import { panelGateOn } from "./panel-gate-state";

export { parseCidr, parseCloudflareRanges, sshPorts } from "./cloud-firewall";
export type HetznerRole = CloudRole;
export const HETZNER_ROLES = CLOUD_ROLES;
/** Hetzner applies at most this many firewalls to one server. */
const MAX_FIREWALLS = 5;
/** Kept back from a gate change's deadline for putting back what a failed one did. */
const ROLLBACK_MS = 20_000;
/** For repair's change to 8443, which holds the Panel gate's lock; others wait up to five minutes for that. */
const REPAIR_FOLLOW_MS = 180_000;
const OWNER_KEY = "managed-by";
const OWNER_VALUE = "clp-addons";
export const OWNER_SELECTOR = `${OWNER_KEY}=${OWNER_VALUE}`;
const ROLE_KEY = "clp-addons-role";
/** `open` on the firewalls open to anyone; the Cloudflare ones have none. */
const ACCESS_KEY = "clp-addons-access";
/** When the writer's Cloudflare list was last refreshed, so a server with an older list leaves a newer one alone. */
const RANGES_KEY = "clp-addons-ranges-at";
/** The server whose CloudPanel rules a `clp-addons-role=rules` firewall keeps open. */
const SERVER_KEY = "clp-addons-server";
/** On a rules firewall the SSH switch put on, the only ports it holds, as `22` or `22_2222`. */
const PORTS_KEY = "clp-addons-ports";

const WORDS: ProviderWords = {
  provider: "Hetzner",
  noun: "firewall",
  console: "Hetzner Console's web console",
  nothingClosedYet: "No firewall is attached to this server yet, so Hetzner also closes every port the addon's firewalls do not open:",
  allOpenAgain: "no firewall stays on this server, so Hetzner lets anyone reach every port again",
};

interface HetznerPaths extends HostPaths {
  tokenFile: string;
  syncFile: string;
  lockFile: string;
  ranges: string;
  /** The firmware's vendor, which is Hetzner on Hetzner Cloud. */
  vendor: string;
}

export const DEFAULT_HETZNER_PATHS: HetznerPaths = {
  ...DEFAULT_HOST_PATHS,
  tokenFile: `${addonStateDir("firewall")}/hetzner-token.json`,
  syncFile: `${addonStateDir("firewall")}/hetzner.json`,
  lockFile: `${LOCK_DIR}/firewall-hetzner.lock`,
};

export interface HetznerOptions {
  paths?: Partial<HetznerPaths>;
  fetch?: ApiFetch;
  sleep?: (ms: number) => Promise<void>;
  /** A hostname's A and AAAA addresses; none when it does not resolve. Throws when DNS cannot tell. */
  resolve?: (host: string) => Promise<string[]>;
  run?: (command: string, args: string[]) => CommandResult;
  now?: () => number;
  /** Where the Panel gate keeps its state, which 8443 here follows. */
  gate?: GateOptions;
}

function pathsOf(options: HetznerOptions): HetznerPaths {
  return { ...DEFAULT_HETZNER_PATHS, ...options.paths };
}

export function readCloudflareRanges(options: HetznerOptions = {}, unchanged = "the Hetzner firewalls"): CloudflareRanges {
  return readCloudflareRangesFrom(pathsOf(options), unchanged);
}

// --- Rules ------------------------------------------------------------------

/** The rules of one of the addon's firewalls: a pure function of the list, so every server computes the same. */
export function desiredRules(role: HetznerRole, ranges: string[]): HetznerRule[] {
  return HETZNER_ROLES[role].ports.map((port) => ({
    direction: "in", protocol: "tcp", port: String(port), source_ips: [...ranges], description: RULE_DESCRIPTION,
  }));
}

/** The rules of a role's firewall open to anyone: fixed, so every server writes the same. */
export function openRules(role: HetznerRole): HetznerRule[] {
  return HETZNER_ROLES[role].ports.map((port) => ({
    direction: "in", protocol: "tcp", port: String(port), source_ips: [...ANYONE], description: OPEN_DESCRIPTION,
  }));
}

/** The rules of this server's firewall for CloudPanel's own rules. */
export function hetznerServerRules(rules: ServerRule[]): HetznerRule[] {
  return rules.map((rule) => ({ direction: "in", protocol: rule.protocol, port: rule.port, source_ips: [...rule.sources], description: RULES_DESCRIPTION }));
}

/** Two rule sets with the same signature allow the same traffic, whatever order or spelling Hetzner returns. */
export function rulesSignature(rules: HetznerRule[]): string {
  return JSON.stringify(rules.map((rule) => JSON.stringify([
    rule.direction, rule.protocol, rule.port ?? "", canonicalList(rule.source_ips), canonicalList(rule.destination_ips), rule.description ?? "",
  ])).sort());
}

/** A firewall by what it lets in: Hetzner's rules only allow, and any of them may let a source in. */
function guardOf(firewall: HetznerFirewall): Guard {
  return {
    name: firewall.name,
    rules: firewall.rules.filter((rule) => rule.direction === "in")
      .map((rule) => ({ protocol: rule.protocol, port: rule.port ?? "", sources: rule.source_ips ?? [], accept: true })),
  };
}

function roleOf(firewall: HetznerFirewall): HetznerRole | null {
  if (firewall.labels?.[OWNER_KEY] !== OWNER_VALUE) return null;
  const role = firewall.labels[ROLE_KEY];
  return role === "web" || role === "panel" ? role : null;
}

/** Whether this is the addon's firewall for a server's CloudPanel rules: this server's when `serverId` is given. */
function isRulesOf(firewall: HetznerFirewall, serverId?: number): boolean {
  return firewall.labels?.[OWNER_KEY] === OWNER_VALUE && firewall.labels[ROLE_KEY] === "rules"
    && (serverId === undefined || firewall.labels[SERVER_KEY] === String(serverId));
}

const isOwned = (firewall: HetznerFirewall) => roleOf(firewall) !== null || isRulesOf(firewall);

function rulesLabels(serverId: number, sshOnly: number[] | null = null): Record<string, string> {
  return { [OWNER_KEY]: OWNER_VALUE, [ROLE_KEY]: "rules", [SERVER_KEY]: String(serverId), ...(sshOnly ? { [PORTS_KEY]: sshOnly.join("_") } : {}) };
}

function sshOnlyOf(firewall: HetznerFirewall | null | undefined): number[] | null {
  const ports = firewall?.labels[PORTS_KEY];
  return ports && /^\d{1,5}(_\d{1,5})*$/.test(ports) ? ports.split("_").map(Number) : null;
}

function accessOf(firewall: HetznerFirewall): Access {
  return firewall.labels?.[ACCESS_KEY] === "open" ? "open" : "cloudflare";
}

function owned(firewalls: HetznerFirewall[], role: HetznerRole, access: Access = "cloudflare"): HetznerFirewall[] {
  return firewalls.filter((firewall) => roleOf(firewall) === role && accessOf(firewall) === access).sort((a, b) => a.id - b.id);
}

function openLabels(role: HetznerRole): Record<string, string> {
  return { [OWNER_KEY]: OWNER_VALUE, [ROLE_KEY]: role, [ACCESS_KEY]: "open" };
}

function labelsFor(role: HetznerRole, refreshedAt: number, current: Record<string, string> = {}): Record<string, string> {
  return { ...current, [OWNER_KEY]: OWNER_VALUE, [ROLE_KEY]: role, [RANGES_KEY]: String(refreshedAt) };
}

/** Whether a server whose list was refreshed at `refreshedAt` may rewrite this firewall's rules. */
export function mayRewrite(firewall: HetznerFirewall, refreshedAt: number, now = Date.now()): boolean {
  return mayRewriteAt(Number(firewall.labels?.[RANGES_KEY]), refreshedAt, now);
}

// --- Stored state -----------------------------------------------------------

function readToken(paths: HetznerPaths): string | null {
  const stored = readState<{ token?: unknown } | null>(paths.tokenFile, paths.rootUid, () => null);
  return validToken(stored?.token) ? stored.token : null;
}

interface SyncState extends SeenState {
  /** CloudPanel's Firewall rules as the last pass saw them, so the rules watcher asks Hetzner nothing until they change. */
  rulesHash?: string;
  /** This server's id, kept while a token is saved, for when the metadata service does not answer. */
  serverId?: number;
  /** Until when the page treats this server as not on Hetzner Cloud without asking again. */
  absentUntil?: number;
}

function readSync(paths: HetznerPaths): SyncState {
  return readSyncFile<SyncState>(paths.syncFile, paths.rootUid);
}

function writeSync(paths: HetznerPaths, change: Partial<SyncState>): void {
  writeSyncFile<SyncState>(paths.syncFile, paths.rootUid, change);
}

/** Keeps what Hetzner just said about this server's sites switch, and when. */
function remember(paths: HetznerPaths, seen: SeenSwitch, now: number): void {
  writeSync(paths, { seen, seenAt: now });
}

/** How long the page believes the metadata service's silence: it is quick to answer on Hetzner Cloud. */
const ABSENT_FOR_MS = 10 * 60_000;

/**
 * This server's id: the metadata service's answer, asked twice before giving
 * up, else the id kept when a token was connected, so a moment's silence
 * from the service does not look like a server off Hetzner Cloud.
 */
async function serverIdOf(paths: HetznerPaths, options: HetznerOptions): Promise<number | null> {
  const probed = await hetznerServerId(options.fetch) ?? await hetznerServerId(options.fetch);
  if (probed !== null) return probed;
  return readToken(paths) ? readSync(paths).serverId ?? null : null;
}

async function withHetznerLock<T>(paths: HetznerPaths, body: () => Promise<T>, timeoutSeconds = 120): Promise<T> {
  return withFileLock(paths.lockFile, timeoutSeconds, "another Hetzner firewall change is running", body);
}

/** Runs `body` while no change at Hetzner is under way. */
export function holdHetznerLockSync(body: () => void, options: HetznerOptions = {}): void {
  const paths = pathsOf(options);
  if (existsSync(paths.tokenFile)) withFileLockSync(paths.lockFile, 120, "another Hetzner firewall change is running", body);
  else body();
}

function apiFor(token: string, options: HetznerOptions, deadline?: number): HetznerApi {
  return new HetznerApi(token, options.fetch, options.sleep, deadline, options.now);
}

/** Whether the list changed since a pass last brought Hetzner in line with it, which the list watcher reads without asking Hetzner. */
export function hetznerListChanged(options: HetznerOptions = {}): boolean {
  const paths = pathsOf(options);
  return readToken(paths) !== null && readSync(paths).rangesHash !== readCloudflareRanges(options).hash;
}

/** Whether only the gate keeps 8443 closed here, as last recorded. */
export function hetznerGateClosed(options: HetznerOptions = {}): boolean {
  return readSync(pathsOf(options)).gateClosed === true;
}

// --- What the page shows ----------------------------------------------------

export type HetznerView =
  | { state: "absent" }
  /** `serverName` is the hostname the metadata service reports, the server's name when it was created. */
  | { state: "disconnected"; serverId: number; serverName: string | null }
  /** `connected` when a token is saved, which the page then offers to replace or remove. */
  | { state: "error"; connected: boolean; error: string }
  | CloudConnectedView;

/** Whether a token is saved, whatever hetzner.json says. */
export function hetznerConnected(options: HetznerOptions = {}): boolean {
  return readToken(pathsOf(options)) !== null;
}

/** What the Setup checklist reads, without asking Hetzner: whether this is Hetzner Cloud, a token, and the switch as last seen. */
export function hetznerSetupState(options: HetznerOptions = {}): CloudSetupState {
  const paths = pathsOf(options);
  const token = readToken(paths) !== null;
  const stored = token ? readSync(paths) : {};
  return { cloud: firmwareVendor(paths.vendor) === "Hetzner" || token, token, seen: seenOnly(stored.seen), seenAt: stored.seenAt ?? null };
}

export async function hetznerView(options: HetznerOptions = {}): Promise<HetznerView> {
  const paths = pathsOf(options);
  const now = (options.now ?? Date.now)();
  const token = readToken(paths);
  if (!token && (readSync(paths).absentUntil ?? 0) > now) return { state: "absent" };
  const serverId = token ? await serverIdOf(paths, options) : await hetznerServerId(options.fetch);
  if (serverId === null) {
    writeSync(paths, { absentUntil: now + ABSENT_FOR_MS });
    return { state: "absent" };
  }
  if (!token) return { state: "disconnected", serverId, serverName: await hetznerHostname(options.fetch) };
  const api = apiFor(token, options);
  try {
    const [server, firewalls] = await Promise.all([api.server(serverId), api.firewalls()]);
    const ctx = contextOf(paths, serverId, api, server, firewalls);
    const { list: ranges, rangesProblem, panel } = readRangesAndPanel(() => readCloudflareRanges(options), paths, false);
    const on = ctx.cloudflare.web;
    const current = !on || !ranges || rulesSignature(on.rules) === rulesSignature(desiredRules("web", ranges.ranges));
    const web = roleView("web", Boolean(on), (on ?? owned(firewalls, "web")[0])?.name ?? null, ctx.open.web?.name ?? null, current, ctx.others.map(guardOf), ranges, WORDS.noun);
    const planning = planContext(ctx, ranges?.ranges ?? [], panel, options);
    const follow = gateFollow(planning, paths, options);
    // Only while no change holds the lock, which records what it sees itself; only while the token is still
    // saved, so a read racing its removal does not bring hetzner.json back; and only when nothing recorded
    // since this read began, whose view would be newer.
    await withHetznerLock(paths, async () => {
      if (readToken(paths) && (readSync(paths).seenAt ?? 0) < now) remember(paths, seenSwitch(web.on, [...ctx.others, ...(ctx.open.web ? [ctx.open.web] : [])].map(guardOf), ranges, readSync(paths).seen), now);
    }, 0).catch(() => {});
    const mirror = ctx.rules;
    return {
      state: "connected", serverId, serverName: server.name, roles: { web },
      panel: panelPortView(planning, follow, follow && follow.plan.after.length > MAX_FIREWALLS ? tooMany(follow.plan) : null),
      others: ctx.others.map((firewall) => firewall.name),
      rules: mirror ? {
        name: mirror.name,
        current: !panel || rulesSignature(mirror.rules) === rulesSignature(rulesStandIn(ctx, panel, web.on).rules),
        ...(planning.sshOnly ? { ssh: { ports: planning.sshOnly, spare: !sshMissing(planning.sshOnly, ctx.others.map(guardOf)).length } } : {}),
      } : null,
      terminal: existsSync(paths.terminalConfig),
      sshClosed: ctx.attached.some((firewall) => roleOf(firewall)) ? sshMissing(sshPorts(options.run), [...ctx.others, ...(mirror ? [mirror] : [])].map(guardOf)) : [],
      rangesProblem,
    };
  } catch (error) {
    return { state: "error", connected: true, error: `Hetzner could not be read: ${api.clean(errorMessage(error))}` };
  }
}

// --- Changes ----------------------------------------------------------------

async function requireServer(options: HetznerOptions): Promise<number> {
  const serverId = await serverIdOf(pathsOf(options), options);
  if (serverId === null) failAction("This server is not a Hetzner Cloud server; Hetzner's metadata service does not answer here");
  return serverId;
}

function failureText(api: HetznerApi, error: unknown, doing: string): string {
  if (error instanceof ActionFailure) return error.message;
  if (error instanceof HetznerError && error.code === "unauthorized") return `Hetzner no longer accepts the saved token; connect a new one to ${doing}`;
  if (error instanceof HetznerError && error.code === "forbidden") return `The saved token is read-only; connect a Read & Write token to ${doing}`;
  return `Could not ${doing}: ${api.clean(errorMessage(error))}`;
}

function hetznerFailure(api: HetznerApi, error: unknown, doing: string): never {
  failAction(failureText(api, error, doing));
}

export async function connectHetzner(body: Record<string, unknown>, options: HetznerOptions = {}): Promise<{ notice: string }> {
  const paths = pathsOf(options);
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!validToken(token)) failAction("Paste the API token Hetzner showed you: letters and digits only");
  const serverId = await requireServer(options);
  const api = apiFor(token, options);
  let name: string;
  try {
    name = (await api.server(serverId)).name;
  } catch (error) {
    if (error instanceof HetznerError && error.code === "unauthorized") failAction("Hetzner did not accept this token");
    if (error instanceof HetznerError && error.code === "not_found") {
      failAction(`This token's project does not have this server (id ${serverId}); create the token in the project the server is in`);
    }
    failAction(`Could not check the token: ${api.clean(errorMessage(error))}`);
  }
  if (await api.readOnly()) failAction("This token is read-only; generate another with Read & Write");
  return withHetznerLock(paths, async () => {
    writeState(paths.tokenFile, { token }, paths.rootUid);
    writeSync(paths, { serverId, absentUntil: undefined });
    return { notice: `Connected to the Hetzner project of ${name}.` };
  });
}

export async function disconnectHetzner(options: HetznerOptions = {}): Promise<{ notice: string }> {
  const paths = pathsOf(options);
  return withHetznerLock(paths, async () => {
    const token = readToken(paths);
    if (!token) return { notice: "No Hetzner token is saved." };
    let unchecked = "";
    let staying = "";
    // The token must be removable even when hetzner.json, which goes with it, cannot be read.
    const serverId = await serverIdOf(paths, options).catch(() => {
      unchecked = " Hetzner's metadata service did not answer and hetzner.json could not be read, so which clp-addons firewalls stay attached to this server is unknown; check them in Hetzner Console.";
      return null;
    });
    if (serverId !== null) {
      const api = apiFor(token, options);
      try {
        const [server, firewalls] = await Promise.all([api.server(serverId), api.firewalls(OWNER_SELECTOR)]);
        const attached = new Set(server.firewalls.map((firewall) => firewall.id));
        const mine = firewalls.filter((firewall) => roleOf(firewall) && attached.has(firewall.id));
        const mirror = firewalls.find((firewall) => isRulesOf(firewall, serverId) && attached.has(firewall.id));
        const on = mine.filter((firewall) => accessOf(firewall) === "cloudflare");
        if (on.length) {
          const first = on.some((firewall) => roleOf(firewall) === "web") ? `Turn ${SITES_SWITCH} off first` : "Wait for the next repair, which takes it off, first";
          failAction(`${first}: ${on.map((firewall) => firewall.name).join(" and ")} would stay attached to this server and no longer follow Cloudflare's list`);
        }
        // Their rules never change, so they need no token; they keep what the switches promised open.
        const open = mine.map((firewall) => firewall.name);
        if (open.length) staying = ` ${open.join(" and ")} stay${open.length === 1 ? "s" : ""} attached, so those ports stay open to anyone; detach ${open.length === 1 ? "it" : "them"} in Hetzner Console if you no longer want that.`;
        if (mirror) staying += ` ${mirror.name} stays attached and no longer follows CloudPanel's Firewall rules; detach it in Hetzner Console with the others.`;
      } catch (error) {
        if (error instanceof ActionFailure) throw error;
        // A leaked or revoked token must always be removable; the operator is told what could not be checked.
        const refused = error instanceof HetznerError && (error.code === "unauthorized" || error.code === "forbidden" || error.code === "not_found");
        const why = refused ? "it refuses this token" : api.clean(errorMessage(error));
        unchecked = ` Hetzner could not be asked what is attached to this server (${why}); a clp-addons firewall still attached there stays, and no longer follows Cloudflare's list.`;
      }
    }
    const closed = gateClosedNote("Hetzner", () => readSync(paths));
    rmSync(paths.tokenFile, { force: true });
    rmSync(paths.syncFile, { force: true });
    return { notice: `The Hetzner token is removed. It stays valid in Hetzner until you delete it there.${staying}${unchecked}${closed}` };
  });
}

export type HetznerReview = CloudReview;

/** This server's firewalls as a change sees them: `firewalls` are all the project's. */
function contextOf(paths: HetznerPaths, serverId: number, api: HetznerApi, server: HetznerServer, firewalls: HetznerFirewall[]) {
  const attachedIds = new Set(server.firewalls.map((firewall) => firewall.id));
  const attached = firewalls.filter((firewall) => attachedIds.has(firewall.id));
  const byRole = (access: Access) => Object.fromEntries(ROLES.map((role) => [role, owned(attached, role, access)[0] ?? null])) as Record<HetznerRole, HetznerFirewall | null>;
  return {
    paths, serverId, serverName: server.name, api, firewalls, attached,
    others: attached.filter((firewall) => !isOwned(firewall)),
    cloudflare: byRole("cloudflare"),
    open: byRole("open"),
    rules: attached.find((firewall) => isRulesOf(firewall, serverId)) ?? null,
  };
}
type Context = ReturnType<typeof contextOf>;

/** Everything a change decides from, read once. */
async function context(options: HetznerOptions, deadline?: number): Promise<Context> {
  const paths = pathsOf(options);
  const serverId = await requireServer(options);
  const token = readToken(paths);
  if (!token) failAction("Connect a Hetzner token first");
  const api = apiFor(token, options, deadline);
  let server: HetznerServer;
  let firewalls: HetznerFirewall[];
  try {
    [server, firewalls] = await Promise.all([api.server(serverId), api.firewalls()]);
  } catch (error) {
    hetznerFailure(api, error, "read this server's firewalls");
  }
  return contextOf(paths, serverId, api, server, firewalls);
}

/** A firewall of the addon's as it will be, for checking a change before the firewall exists. */
function standIn(role: HetznerRole, access: Access, ranges: string[]): HetznerFirewall {
  return access === "open"
    ? { id: 0, name: HETZNER_ROLES[role].open, labels: openLabels(role), rules: openRules(role), applied_to: [] }
    : { id: 0, name: HETZNER_ROLES[role].name, labels: labelsFor(role, 0), rules: desiredRules(role, ranges), applied_to: [] };
}

/** Once the operator's own firewalls are off, the firewall for SSH alone has to hold the rest of CloudPanel's rules too. */
const sshOnlyHere = (ctx: Context) => ctx.others.length > 0 ? sshOnlyOf(ctx.rules) : null;

/** This server's firewall for CloudPanel's own rules as it will be. */
function rulesStandIn(ctx: Context, panel: PanelRules, webCloudflare: boolean, sshOnly = sshOnlyHere(ctx)): HetznerFirewall {
  const rules = hetznerServerRules(serverRules(panel.rows, webCloudflare, sshOnly));
  return { id: 0, applied_to: [], ...ctx.rules, name: rulesName(ctx.serverId), labels: rulesLabels(ctx.serverId, sshOnly), rules };
}

/** Once any firewall is attached, Hetzner drops all inbound traffic no attached firewall allows. */
function planContext(ctx: Context, ranges: string[], panel: PanelRules | null, options: HetznerOptions): PlanContext<HetznerFirewall> {
  const stored = readSync(ctx.paths);
  return {
    ...ctx, fallsOpenNow: !ctx.attached.length, guard: guardOf,
    fallsOpenAfter: (after) => !after.length,
    standIn: (role, access) => standIn(role, access, ranges),
    rulesStandIn: (webCloudflare) => panel ? rulesStandIn(ctx, panel, webCloudflare) : null,
    sshOnly: sshOnlyHere(ctx), gateOn: panelGateOn(options.gate), gateClosed: stored.gateClosed === true, pending: changePending(stored, Date.now()),
  };
}

/** Rewrites an owned firewall's rules to the list unless they match, or a server with a newer list wrote them. */
async function bringCurrent(api: HetznerApi, role: HetznerRole, firewall: HetznerFirewall, list: CloudflareRanges, now = Date.now()): Promise<"current" | "rewritten" | "newer"> {
  const rules = desiredRules(role, list.ranges);
  if (rulesSignature(firewall.rules) === rulesSignature(rules)) return "current";
  if (!mayRewrite(firewall, list.refreshedAt, now)) return "newer";
  await api.setRules(firewall.id, rules);
  await api.setLabels(firewall.id, labelsFor(role, list.refreshedAt, firewall.labels));
  return "rewritten";
}

/** Puts an open firewall's fixed rules back unless they match. */
async function bringOpenCurrent(api: HetznerApi, role: HetznerRole, firewall: HetznerFirewall): Promise<boolean> {
  if (rulesSignature(firewall.rules) === rulesSignature(openRules(role))) return false;
  await api.setRules(firewall.id, openRules(role));
  return true;
}

/** One of the addon's firewalls as a change wants it on this server. */
interface Wanted {
  name: string;
  /** The account's firewall of the addon's that this is, if there is one. */
  find: (firewalls: HetznerFirewall[]) => HetznerFirewall | undefined;
  create: () => Promise<HetznerFirewall>;
  bringCurrent: (firewall: HetznerFirewall) => Promise<unknown>;
}

function roleWanted(role: HetznerRole, access: Access, ctx: { api: HetznerApi; serverId: number }, list: CloudflareRanges | null): Wanted {
  const name = access === "open" ? HETZNER_ROLES[role].open : HETZNER_ROLES[role].name;
  return {
    name,
    find: (firewalls) => owned(firewalls, role, access)[0],
    create: () => access === "open"
      ? ctx.api.create(name, openLabels(role), openRules(role), ctx.serverId)
      : ctx.api.create(name, labelsFor(role, list!.refreshedAt), desiredRules(role, list!.ranges), ctx.serverId),
    bringCurrent: (firewall) => access === "open" ? bringOpenCurrent(ctx.api, role, firewall) : bringCurrent(ctx.api, role, firewall, list!),
  };
}

function rulesWanted(ctx: { api: HetznerApi; serverId: number }, rules: HetznerRule[], sshOnly: number[] | null = null): Wanted {
  return {
    name: rulesName(ctx.serverId),
    find: (firewalls) => firewalls.filter((firewall) => isRulesOf(firewall, ctx.serverId)).sort((a, b) => a.id - b.id)[0],
    create: () => ctx.api.create(rulesName(ctx.serverId), rulesLabels(ctx.serverId, sshOnly), rules, ctx.serverId),
    // The label first: rules that then fail are what the next repair brings in line with it.
    bringCurrent: async (firewall) => {
      if (String(sshOnlyOf(firewall)) !== String(sshOnly)) await ctx.api.setLabels(firewall.id, rulesLabels(ctx.serverId, sshOnly));
      if (rulesSignature(firewall.rules) !== rulesSignature(rules)) await ctx.api.setRules(firewall.id, rules);
    },
  };
}

/** Attaches one of the addon's firewalls to this server, creating it if needed; returns it. */
async function attach(wanted: Wanted, ctx: { api: HetznerApi; serverId: number; firewalls: HetznerFirewall[] }): Promise<HetznerFirewall> {
  const { api, serverId } = ctx;
  const create = async () => {
    try {
      return await wanted.create();
    } catch (error) {
      if (error instanceof HetznerError && error.code === "uniqueness_error") return null;
      throw error;
    }
  };
  let existing = wanted.find(ctx.firewalls);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!existing) {
      const created = await create();
      if (created) return created;
      // Another server created it a moment ago, or a firewall of that name is not the addon's.
      existing = wanted.find(await api.firewalls(OWNER_SELECTOR));
      if (!existing) {
        failAction(`A firewall named ${wanted.name} already exists in this Hetzner project without the label ${OWNER_SELECTOR}; rename or delete it in Hetzner's console`);
      }
    }
    await wanted.bringCurrent(existing);
    try {
      await api.apply(existing.id, serverId);
      return existing;
    } catch (error) {
      if (error instanceof HetznerError && error.code === "firewall_already_applied") return existing;
      // Deleted by another server's repair between the read and now: create it again.
      if (error instanceof HetznerError && error.code === "not_found") { existing = undefined; continue; }
      throw error;
    }
  }
  failAction(`${wanted.name} was deleted by another server each time it was attached; try again`);
}

async function detach(ctx: Context, on: HetznerFirewall): Promise<void> {
  await takeOff(ctx, on);
  await deleteIfUnused(ctx.api, on.id);
}

/** Takes a firewall off this server and keeps it, so a change that fails later can put it back. */
async function takeOff(ctx: Context, on: HetznerFirewall): Promise<void> {
  const { api, serverId } = ctx;
  try {
    await api.remove(on.id, serverId);
  } catch (error) {
    if (error instanceof HetznerError && error.code === "firewall_managed_by_label_selector") {
      failAction(`${on.name} is applied to this server by a label selector, which the addon never uses; remove that in Hetzner's console`);
    }
    if (!(error instanceof HetznerError && error.code === "firewall_already_removed")) throw error;
  }
}

async function deleteIfUnused(api: HetznerApi, id: number): Promise<boolean> {
  try {
    const firewall = await api.firewall(id);
    if (firewall.applied_to.length || !isOwned(firewall)) return false;
    await api.delete(id);
    return true;
  } catch (error) {
    // Attached by another server in between, or already gone.
    if (error instanceof HetznerError && (error.code === "resource_in_use" || error.code === "not_found")) return false;
    throw error;
  }
}

interface Step { what: string; run: () => Promise<void>; undo: (api: HetznerApi) => Promise<void>; attaches: boolean; label?: true }

/**
 * Carries out a plan one firewall at a time. The firewall for CloudPanel's own
 * rules goes on first, so the ports it keeps open never close; then a
 * Cloudflare firewall the plan adds, and open firewalls go on before any
 * comes off. At Hetzner's limit there is no room for that, so firewalls come
 * off first and a refused attach follows them. A step Hetzner refused puts
 * back what the earlier ones did, with time of its own; one it may still carry
 * out puts back only what came off, since taking off what went on could close
 * what the plan keeps open, and leaves a new label for repair to follow. `gateClosed` is recorded before anything changes,
 * and put back only once nothing did. It is also recorded while the plan's open
 * firewall for 8443 has yet to go on, so repair still adds it when the change
 * stops half way and an attached firewall closes the port.
 */
async function apply(ctx: Context, plan: Plan<HetznerFirewall>, list: CloudflareRanges | null, gateClosed: boolean): Promise<void> {
  const before = readSync(ctx.paths).gateClosed;
  const owes8443 = plan.open.has("panel") && !ctx.open.panel;
  if (gateClosed || owes8443) writeSync(ctx.paths, { gateClosed: true });
  const attached = new Set(ctx.attached.map((firewall) => firewall.name));
  const adding = (wanted: Wanted): Step => {
    let firewall: HetznerFirewall | null = null;
    return {
      what: `attach ${wanted.name}`, attaches: true,
      run: async () => { firewall = await attach(wanted, ctx); attached.add(wanted.name); },
      undo: async (api) => { await detach({ ...ctx, api }, firewall!); attached.delete(wanted.name); },
    };
  };
  const mirror = ctx.rules;
  const rewrite = (run: (api: HetznerApi) => Promise<void>, undo: (api: HetznerApi) => Promise<void>): Step =>
    ({ what: `update ${mirror!.name}`, attaches: false, run: () => run(ctx.api), undo });
  // The label first, as in `rulesWanted`.
  const rewriting: Step[] = plan.rules && mirror ? [
    ...(String(sshOnlyOf(mirror)) !== String(sshOnlyOf(plan.rules)) ? [rewrite(
      (api) => api.setLabels(mirror.id, rulesLabels(ctx.serverId, sshOnlyOf(plan.rules))), (api) => api.setLabels(mirror.id, mirror.labels))].map((step): Step => ({ ...step, label: true })) : []),
    ...(rulesSignature(mirror.rules) !== rulesSignature(plan.rules.rules) ? [rewrite(
      (api) => api.setRules(mirror.id, plan.rules!.rules), (api) => api.setRules(mirror.id, mirror.rules))] : []),
  ] : [];
  const removing = (firewall: HetznerFirewall): Step => ({
    what: `detach ${firewall.name}`, attaches: false,
    run: async () => { await takeOff(ctx, firewall); attached.delete(firewall.name); },
    undo: async (api) => { await api.apply(firewall.id, ctx.serverId); attached.add(firewall.name); },
  });
  const adds = [
    ...(plan.rules && !mirror ? [adding(rulesWanted(ctx, plan.rules.rules, sshOnlyOf(plan.rules)))] : []),
    ...[...plan.cloudflare].filter((each) => !ctx.cloudflare[each]).map((each) => adding(roleWanted(each, "cloudflare", ctx, list))),
    ...[...plan.open].filter((each) => !ctx.open[each]).map((each) => adding(roleWanted(each, "open", ctx, list))),
  ];
  const removed = [
    ...ROLES.filter((each) => ctx.cloudflare[each] && !plan.cloudflare.has(each)).map((each) => ctx.cloudflare[each]!),
    ...ROLES.filter((each) => ctx.open[each] && !plan.open.has(each)).map((each) => ctx.open[each]!),
    ...(mirror && !plan.rules ? [mirror] : []),
  ];
  const removes = removed.map(removing);
  const steps = ctx.attached.length + adds.length > MAX_FIREWALLS ? [...removes, ...adds, ...rewriting] : [...adds, ...rewriting, ...removes];
  const done: Step[] = [];
  for (const step of steps) {
    try {
      await step.run();
      done.push(step);
    } catch (error) {
      const failure = failureText(ctx.api, error, step.what);
      const refused = refusedByHetzner(error) || error instanceof ActionFailure;
      const rollback = ctx.api.extended(ROLLBACK_MS);
      const failed: string[] = [];
      let pending = !refused;
      // attach() may have created or rewritten a firewall it then could not apply; repair deletes one nothing uses.
      for (const back of done.reverse().filter((each) => refused || !(each.attaches || each.label))) {
        try { await back.undo(rollback); } catch (undoError) {
          failed.push(failureText(rollback, undoError, back.what));
          pending ||= !(refusedByHetzner(undoError) || undoError instanceof ActionFailure);
        }
      }
      if (pending) writeSync(ctx.paths, { pendingAt: Date.now() });
      if (failed.length) {
        failAction(`${failure}. Putting back what the change had done failed too (${failed.join("; ")}); attached to this server now: ${[...attached].join(", ") || "nothing"}.`);
      }
      if (!refused) {
        failAction(`${failure}. Hetzner may still carry it out${done.some((each) => each.attaches) ? ", so what the change attached stays" : ""}; reload the page in a minute to see what is attached.${owes8443 && !attached.has(CLOUD_ROLES.panel.open) ? " Port 8443 may be closed until the next repair opens it." : ""}`);
      }
      if (gateClosed || owes8443) writeSync(ctx.paths, { gateClosed: before });
      failAction(`${failure}. ${done.length ? "What the change had already done was put back." : "Nothing was attached or taken off."}`);
    }
  }
  // An earlier change Hetzner may still carry out can land after this one; while 8443's open firewall is listed and kept, that may be its removal.
  const prior = readSync(ctx.paths);
  const earlier = changePending(prior, Date.now());
  const stillClosing = earlier && ctx.open.panel !== null && plan.open.has("panel") && prior.gateClosed === true;
  writeSync(ctx.paths, { gateClosed: gateClosed || stillClosing || undefined, pendingAt: earlier ? prior.pendingAt : undefined });
  // Kept until every step held, so a failure could put them back; repair deletes any this misses.
  for (const firewall of removed) await deleteIfUnused(ctx.api, firewall.id).catch(() => false);
}

const tooMany = (plan: Plan<HetznerFirewall>) => `Hetzner allows at most ${MAX_FIREWALLS} firewalls on a server, and this change would leave ${plan.after.length}: ${plan.after.map((firewall) => firewall.name).join(", ")}. Detach one of your own in Hetzner Console first.`;

/**
 * The sites switch. Turning it on attaches the Cloudflare firewall to this
 * server after the safeguards pass and the operator confirmed the review; off
 * takes it off, likewise confirmed. Either also attaches or takes off the
 * open firewalls the plan calls for: those go on first, so a port the plan
 * keeps open is not closed in between. Each check runs here, never only in
 * the page.
 */
export async function setHetznerSites(
  enabled: boolean,
  confirm: unknown,
  options: HetznerOptions = {},
  /** What the operator typed, checked here as well as in the page when the review asks for it. */
  typed?: unknown,
): Promise<{ review: HetznerReview } | { notice: string }> {
  const paths = pathsOf(options);
  const change = () => withHetznerLock(paths, async () => {
    const ctx = await context(options);
    const on = ctx.cloudflare.web;
    const stale = ctx.open.web;
    if (enabled && on && stale) {
      // Left by a change that failed half way; with the Cloudflare one attached it only lets everyone else in.
      try { await detach(ctx, stale); } catch (error) {
        if (error instanceof ActionFailure) throw error;
        hetznerFailure(ctx.api, error, `detach ${stale.name}`);
      }
      const { list } = readRangesAndPanel(() => readCloudflareRanges(options), paths, false);
      remember(paths, seenSwitch(true, ctx.others.map(guardOf), list, readSync(paths).seen), (options.now ?? Date.now)());
      return { notice: `${SITES_SWITCH} is on; ${stale.name} was still attached and is now off.` };
    }
    if (enabled && on) return { notice: `${SITES_SWITCH} is already on.` };
    if (!enabled && !on) return { notice: `${SITES_SWITCH} is already off.` };
    const { list, panel } = readRangesAndPanel(() => readCloudflareRanges(options), paths, enabled);
    const planning = planContext(ctx, list?.ranges ?? [], panel, options);
    const plan = planFor(planning, enabled);
    if (plan.after.length > MAX_FIREWALLS) failAction(`Refused: ${tooMany(plan)}`);
    const review = await checkSwitchConfirmation(enabled, confirm, typed, planning, plan, list, paths, options, WORDS);
    if (review) return { review };
    await apply(ctx, plan, list, gateClosedAfter(planning, plan));
    if (enabled) writeSync(paths, { rangesHash: list!.hash });
    remember(paths, seenSwitch(plan.cloudflare.has("web"), ctx.others.map(guardOf), list, readSync(paths).seen), (options.now ?? Date.now)());
    return { notice: switchNotice(enabled, ctx.others.map(guardOf), list?.ranges ?? null, WORDS, "is attached") };
  });
  // A confirmed change keeps the Panel gate as it read it until 8443 here is planned and carried out.
  return typeof confirm === "string" ? withPanelGateLocks("Hetzner firewall", change, options.gate) : change();
}

/** The SSH switch: opens SSH beside the operator's own firewalls that keep it closed, or takes that off again. */
export async function setHetznerSsh(enabled: boolean, options: HetznerOptions = {}): Promise<{ notice: string }> {
  const paths = pathsOf(options);
  return withHetznerLock(paths, async () => {
    const ctx = await context(options);
    const { panel } = readRangesAndPanel(() => readCloudflareRanges(options), paths, false);
    const planning = planContext(ctx, [], panel, options);
    const standInFor = (ports: number[]) => panel ? rulesStandIn(ctx, panel, ctx.cloudflare.web !== null, ctx.others.length > 0 ? ports : null) : null;
    const { plan, notice } = sshPlan(planning, enabled, sshPortsToOpen(options.run), standInFor, WORDS);
    if (!plan) return { notice };
    if (plan.after.length > MAX_FIREWALLS) failAction(`Refused: ${tooMany(plan)}`);
    await apply(ctx, plan, null, planning.gateClosed);
    return { notice };
  });
}

/** What brings 8443 here in line with the Panel gate, or null when it is. Refuses when that would close anything else. */
function planFollow(ctx: Context, options: HetznerOptions) {
  const { list, panel } = readRangesAndPanel(() => readCloudflareRanges(options), ctx.paths, false);
  const planning = planContext(ctx, list?.ranges ?? [], panel, options);
  const follow = gateFollow(planning, ctx.paths, options);
  if (!follow) {
    if (staleGateClosed(planning)) writeSync(ctx.paths, { gateClosed: undefined });
    return null;
  }
  if (follow.held.length) failAction(heldText(follow.held));
  if (follow.plan.after.length > MAX_FIREWALLS) failAction(tooMany(follow.plan));
  return { planning, plan: follow.plan, list };
}

/**
 * Brings 8443 here in line with the Panel gate, the sites switch as it is.
 * It needs no review: it closes nothing but 8443, which the gate already
 * keeps from anyone but loopback. The caller holds the gate's lock, so the
 * gate stays as this reads it.
 */
async function followGate(ctx: Context, options: HetznerOptions): Promise<string | null> {
  const behind = planFollow(ctx, options);
  if (!behind) return null;
  await apply(ctx, behind.plan, behind.list, gateClosedAfter(behind.planning, behind.plan));
  return followLine(behind.planning, behind.plan, "Hetzner", "attached");
}

/** After the Panel gate turns on or off: 8443 here follows it, while one of the addon's firewalls is attached. */
export async function followGateHetzner(options: HetznerOptions = {}, deadline?: number): Promise<string | null> {
  const paths = pathsOf(options);
  if (!existsSync(paths.tokenFile)) return null;
  return withHetznerLock(paths, async () => readToken(paths) ? followGate(await context(options, deadline === undefined ? undefined : deadline - ROLLBACK_MS), options) : null, 60);
}

/**
 * Keeps this server's firewall for CloudPanel's own rules in line with them:
 * on while any of the addon's role firewalls is, when nothing of the
 * operator's makes Hetzner drop by default, and current. One the SSH switch put
 * on holds SSH's ports alone until none of the operator's is left. Rules that
 * cannot be read leave it as it is. Returns what it did, for the pass's report.
 */
async function keepRules(api: HetznerApi, serverId: number, firewalls: HetznerFirewall[], attachedIds: Set<number>, panel: PanelRules | null): Promise<string | null> {
  const attached = firewalls.filter((firewall) => attachedIds.has(firewall.id));
  const mirror = attached.find((firewall) => isRulesOf(firewall, serverId));
  const roleOn = attached.some((firewall) => roleOf(firewall));
  if (mirror && !roleOn) {
    await api.remove(mirror.id, serverId).catch((error) => {
      if (!(error instanceof HetznerError && error.code === "firewall_already_removed")) throw error;
    });
    await deleteIfUnused(api, mirror.id);
    return `Hetzner firewall ${mirror.name} taken off with the last of the addon's firewalls`;
  }
  if (!roleOn || !panel) return null;
  const webCloudflare = owned(attached, "web").length > 0;
  const operators = [...attachedIds].some((id) => !attached.some((firewall) => firewall.id === id));
  const sshOnly = operators ? sshOnlyOf(mirror) : null;
  const rules = hetznerServerRules(serverRules(panel.rows, webCloudflare, sshOnly));
  if (mirror) {
    if (rulesSignature(mirror.rules) === rulesSignature(rules) && String(sshOnlyOf(mirror)) === String(sshOnly)) return null;
    await rulesWanted({ api, serverId }, rules, sshOnly).bringCurrent(mirror);
    return `Hetzner firewall ${mirror.name} set to CloudPanel's Firewall rules`;
  }
  // Only where the addon's firewalls are all that make Hetzner drop by default; they then leave room under the limit.
  if (operators) return null;
  const added = await attach(rulesWanted({ api, serverId }, rules), { api, serverId, firewalls });
  return `Hetzner firewall ${added.name} attached for CloudPanel's Firewall rules`;
}

/**
 * Keeps the addon's firewalls in this Hetzner project in line with the list,
 * writing only what differs. `rules` is the ufw watcher's pass, which asks
 * Hetzner nothing until CloudPanel's Firewall rules or their protocols
 * change; `repair` reads the firewalls and this server every
 * time, so a change made in Hetzner's console is put back, 8443 follows the
 * Panel gate, and the switch as last seen stays current.
 */
export async function syncHetzner(mode: "repair" | "rules", options: HetznerOptions = {}): Promise<string | null> {
  const paths = pathsOf(options);
  if (!existsSync(paths.tokenFile)) return null;
  const synced = await withHetznerLock(paths, async () => {
    const token = readToken(paths);
    if (!token) return null;
    const stored = readSync(paths);
    const dropped = withoutPanelSwitch(stored);
    if (dropped) writeSync(paths, dropped);
    if (mode === "rules") return syncRules(paths, token, stored, options);
    const problems: string[] = [];
    let list: CloudflareRanges | null = null;
    // Repair still keeps the rest without the list; only the Cloudflare firewall's rules need it.
    try { list = readCloudflareRanges(options, `the rules of ${HETZNER_ROLES.web.name}`); }
    catch (error) { problems.push(errorMessage(error)); }
    const api = apiFor(token, options);
    let rewritten = 0, reopened = 0, newer = 0, deleted = 0, stale = 0;
    let rulesLine: string | null = null;
    let behind = false;
    try {
      const firewalls = await api.firewalls(OWNER_SELECTOR);
      for (const firewall of firewalls) {
        if (isRulesOf(firewall)) {
          if (!firewall.applied_to.length && await deleteIfUnused(api, firewall.id)) deleted++;
          continue;
        }
        const role = roleOf(firewall);
        if (!role) continue;
        if (!firewall.applied_to.length) {
          if (await deleteIfUnused(api, firewall.id)) { deleted++; continue; }
        }
        if (accessOf(firewall) === "open") {
          if (await bringOpenCurrent(api, role, firewall)) reopened++;
          continue;
        }
        // 8443 follows the Panel gate, so the panel's Cloudflare firewall is only taken off.
        if (role === "panel" || !list) continue;
        const result = await bringCurrent(api, role, firewall, list, (options.now ?? Date.now)());
        if (result === "rewritten") rewritten++;
        if (result === "newer") newer++;
      }
      const serverId = await serverIdOf(paths, options);
      if (serverId !== null) {
        const attached = new Set((await api.server(serverId)).firewalls.map((firewall) => firewall.id));
        const web = owned(firewalls, "web").some((firewall) => attached.has(firewall.id));
        // An open firewall beside the Cloudflare one, left by a change that failed half way, only lets everyone else in.
        const open = owned(firewalls, "web", "open").find((firewall) => attached.has(firewall.id));
        if (web && open) {
          await api.remove(open.id, serverId).catch((error) => {
            if (!(error instanceof HetznerError && error.code === "firewall_already_removed")) throw error;
          });
          await deleteIfUnused(api, open.id);
          attached.delete(open.id);
          stale++;
        }
        let panel: PanelRules | null = null;
        try { panel = readPanelRules(paths); } catch (error) { problems.push(`${errorMessage(error)}; ${rulesName(serverId)} was not changed`); }
        rulesLine = await keepRules(api, serverId, firewalls, attached, panel);
        if (panel && panel.hash !== stored.rulesHash) writeSync(paths, { rulesHash: panel.hash });
        remember(paths, web ? { ...seenOnly(stored.seen), web } : { web }, (options.now ?? Date.now)());
        try {
          const [server, all] = await Promise.all([api.server(serverId), api.firewalls()]);
          const ctx = contextOf(paths, serverId, api, server, all);
          if (list) remember(paths, seenSwitch(web, ctx.others.map(guardOf), list), (options.now ?? Date.now)());
          behind = planFollow(ctx, options) !== null;
        } catch (error) {
          problems.push(failureText(api, error, "read this server's firewalls"));
        }
      }
    } catch (error) {
      throw new Error(`Hetzner firewalls: ${api.clean(errorMessage(error))}`);
    }
    if (list && stored.rangesHash !== list.hash) writeSync(paths, { rangesHash: list.hash });
    return { problems, counts: { rewritten, reopened, deleted, stale, newer }, rulesLine, behind };
  });
  if (synced === null || typeof synced === "string") return synced;
  const { problems, counts, rulesLine, behind } = synced;
  let followed: string | null = null;
  // The gate's lock comes before Hetzner's, so it is taken only now, and only when 8443 has to change.
  if (behind) {
    try { followed = await withPanelGateLock(() => followGateHetzner(options, (options.now ?? Date.now)() + REPAIR_FOLLOW_MS), options.gate); }
    catch (error) { problems.push(errorMessage(error)); }
  }
  const lines = formatSyncSummary("Hetzner firewall", "Hetzner firewalls", counts, [rulesLine, followed]);
  if (problems.length) throw new Error([...problems.map((problem) => `Hetzner firewalls: ${problem}`), ...lines].join("; "));
  return lines.join("; ") || null;
}

/** The ufw watcher's pass: brings this server's firewall for CloudPanel's rules current once those changed. */
async function syncRules(paths: HetznerPaths, token: string, stored: SyncState, options: HetznerOptions): Promise<string | null> {
  const serverId = await serverIdOf(paths, options);
  if (serverId === null) return null;
  let panel: PanelRules;
  try { panel = readPanelRules(paths); } catch (error) { throw new Error(`Hetzner firewalls: ${errorMessage(error)}; ${rulesName(serverId)} was not changed`); }
  if (stored.rulesHash === panel.hash) return null;
  const api = apiFor(token, options);
  let line: string | null;
  try {
    const [server, firewalls] = await Promise.all([api.server(serverId), api.firewalls(OWNER_SELECTOR)]);
    line = await keepRules(api, serverId, firewalls, new Set(server.firewalls.map((firewall) => firewall.id)), panel);
  } catch (error) {
    throw new Error(`Hetzner firewalls: ${api.clean(errorMessage(error))}`);
  }
  writeSync(paths, { rulesHash: panel.hash });
  return line;
}
