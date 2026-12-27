/**
 * Firewall's Cloudflare edge defaults: zone-wide SSL/TLS mode, Always Use
 * HTTPS, Full SSL rules for Let's Encrypt HTTP-01 and webmail hosts, and WAF
 * skip IPs, backed by the shared Cloudflare connection store.
 *
 * Uses an approve-once model: before approval Firewall only reads and previews
 * changes; once approved, the zones that hold this server's sites, new ones
 * too, receive the approved defaults without per-site review holds. Destructive
 * changes (SSL downgrades, disabling Always Use HTTPS, removing rules or skip
 * IPs) and rule conflicts always hold for explicit confirmation review.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ActionFailure, failAction } from "../../lib/action";
import { compareAscii } from "../../lib/compare";
import type { ActionNeeded, SetupCheck } from "../../lib/addon-definition";
import { connectionPermissions } from "../../lib/cloudflare/access";
import { CloudflareApi, type CfRuleset, type CfZone } from "../../lib/cloudflare/api";
import {
  CONFIG_PHASE, DEFAULT_EDGE_DEFAULTS, EMPTY_EDGE_DEFAULTS, FIREWALL_PHASE, RULE_PHASES, describeEdgeDefaults, edgeDefaultsDigest,
  parseEdgeDefaults, pendingRuleCleanup, planZoneEdge, type EdgeDefaults, type EdgeRuleKey, type LiveZoneEdgeState, type PlannedEdgeChange,
  type ZoneCurrentSummary,
} from "../../lib/cloudflare/edge";
import {
  INACTIVE_ZONES, jsonHash, listCloudflareSecrets, readCloudflareStatus, readCloudflareStore, recordCloudflareReports, sharedBackoff,
  tokenHoldsPermissions, verifyCloudflareToken, zoneMapKey,
  type CloudflareConnectionReport, type CloudflareConnectionSecret, type CloudflareStorePaths,
} from "../../lib/cloudflare/store";
import { PERMISSIONS, type PermissionName } from "../../lib/cloudflare/tokens";
import { connectionId, cloudflareId, dnsName, hostname } from "../../lib/dns-name";
import { errorMessage } from "../../lib/errors";
import { withFileLock } from "../../lib/file-lock";
import { panelCustomDomain } from "../../lib/panel-custom-domain";
import { readPanelSites } from "../../lib/panel-db";
import { addonStateDir, CLOUDFLARE_STATE_DIR, LOCK_DIR, PANEL_DB, ROOT_UID } from "../../lib/paths";
import { type ApiFetch, type Backoff, isTransient, nearLimit, ProviderError, redact, waitClock, withOwnQuota } from "../../lib/provider-http";
import { readRedirectDomains } from "../../lib/redirect-domains";
import { LOWER_STEP_UP_WORDING, stepUpHeld } from "../../lib/root-locks";
import { readState, writeState } from "../../lib/root-state";
import { panelUserUid } from "../../lib/unix-ids";

const REVIEW_TTL_MS = 15 * 60_000;
const MAX_LOG_ENTRIES = 100;
const LOCK_WAIT_S = 60;
const LOCK_BUSY = "another Cloudflare edge check or update is running";

export interface EdgePaths {
  stateDir: string;
  lockFile: string;
  cloudflareDir: string;
  cloudflareLockFile: string;
  rootUid: number;
}

export const DEFAULT_EDGE_PATHS: EdgePaths = {
  stateDir: addonStateDir("firewall"),
  lockFile: `${LOCK_DIR}/firewall-edge.lock`,
  cloudflareDir: CLOUDFLARE_STATE_DIR,
  cloudflareLockFile: `${LOCK_DIR}/cloudflare.lock`,
  rootUid: ROOT_UID,
};

export interface EdgeOptions {
  paths?: Partial<EdgePaths>;
  fetch?: ApiFetch;
  now?: () => number;
  /** The domains whose zones this server may change. */
  domains?: () => ServerDomains;
  /** Where the gateway says whether the session passed step-up. */
  env?: Record<string, string | undefined>;
}

export interface EdgeZoneChoice {
  connectionId: string;
  zoneId: string;
}

export interface EdgeConfig {
  version: 1;
  defaults: EdgeDefaults;
  approved: boolean;
  approvedAt: string | null;
  approvedDigest: string | null;
  knownZones: string[];
  zoneChoices: Record<string, EdgeZoneChoice>;
  migrationNote: string | null;
  /** Domains DNS did not keep before these defaults moved here approved: a zone with only those asks first. */
  askFirst?: string[];
  /** The zones that do, by name, until each is confirmed, also when another site joins them. */
  askZones?: string[];
}

export interface EdgeChangeView {
  action: "create" | "update" | "delete";
  subject: string;
  detail: string;
  before?: string;
  destructive?: true;
  conflict?: true;
  reason?: string;
}

export type EdgeZoneRunState = "synced" | "pending" | "needs_review" | "conflict" | "error";

export interface EdgeZoneStatus {
  zoneKey: string;
  zoneId: string;
  zoneName: string;
  zoneStatus: string;
  connectionId: string;
  connectionLabel: string;
  accountName: string;
  accountId?: string;
  current: ZoneCurrentSummary;
  changes: EdgeChangeView[];
  conflicts: string[];
  error: string | null;
  status: EdgeZoneRunState;
  managedRules: EdgeRuleKey[];
  zoneChoices?: { connectionId: string; zoneId: string; label: string }[];
  /** When Cloudflare last answered for it. */
  checkedAt?: string;
  /** When Cloudflare was last asked for it, if it did not answer then. */
  triedAt?: string;
}

export interface EdgeLogEntry {
  at: string;
  cause: string;
  zone: string;
  action: "create" | "update" | "delete";
  subject: string;
  detail: string;
  before?: string;
}

interface EdgeStatusFile {
  version: 1;
  checkedAt: string | null;
  zones: EdgeZoneStatus[];
  /** How many reachable zones no check has read yet. */
  unread?: number;
  /** Managed rules tracked by Cloudflare zone ID until a successful ruleset read confirms each rule is gone. */
  trackedManagedRules?: Record<string, EdgeRuleKey[]>;
  /** The same for zones without a site here any more, tracked again once one is back. */
  leftRules?: Record<string, EdgeRuleKey[]>;
  /** Rules that may still be in zones nothing tracks: what was on when defaults were turned off, paused or moved from DNS. */
  cleanupKeys?: EdgeRuleKey[];
  /** When Cloudflare last refused a permission for a zone. */
  refusedAt?: string;
  log: EdgeLogEntry[];
}

interface EdgePendingReview {
  version: 1;
  token: string;
  digest: string;
  configHash: string;
  kind: "approve" | "defaults" | "zone";
  nextDefaults: EdgeDefaults;
  approve: boolean;
  /** The zones a review read, so that confirming reads the same ones. */
  zoneKeys?: string[];
  /** The names of the zones a review of all covered, which stop asking first. */
  reviewed?: string[];
  expiresAt: number;
}

export interface EdgePageView {
  connected: boolean;
  defaults: EdgeDefaults;
  approved: boolean;
  approvedAt: string | null;
  needsApproval: boolean;
  migrationNote: string | null;
  checkedAt: string | null;
  /** When Cloudflare's wait ends, as epoch ms. */
  waitUntil: number;
  zones: EdgeZoneStatus[];
  /** How many reachable zones are still to be read for the first time. */
  unread: number;
  log: EdgeLogEntry[];
}

export interface EdgeReviewZone {
  zoneKey: string;
  zoneName: string;
  connectionLabel: string;
  accountName: string;
  changes: EdgeChangeView[];
  conflicts: string[];
  error: string | null;
}

export interface EdgeReview {
  token: string;
  kind: "approve" | "defaults" | "zone";
  title: string;
  text: string;
  confirmLabel: string;
  danger: boolean;
  blocked: boolean;
  warnings: string[];
  zones: EdgeReviewZone[];
}

export interface EdgeReply {
  notice?: string;
  review?: EdgeReview;
}

// ---------------------------------------------------------------------------
// Paths & persistence
// ---------------------------------------------------------------------------

function resolvePaths(options?: EdgeOptions): EdgePaths {
  return { ...DEFAULT_EDGE_PATHS, ...options?.paths };
}

/** CloudPanel's sites, and beside them its own domain, whose certificate needs the Let's Encrypt rule, and those Redirects forwards. */
export interface ServerDomains { sites: string[]; others: string[] }

export function serverDomains(
  panelDb = PANEL_DB,
  redirects: Parameters<typeof readRedirectDomains>[0] = { rootUid: ROOT_UID },
  panelDomain = panelCustomDomain([ROOT_UID, panelUserUid() ?? ROOT_UID]),
): ServerDomains {
  return {
    sites: readPanelSites(panelDb, (raw) => hostname(raw, "a site")).map(({ domain }) => domain),
    others: [...readRedirectDomains(redirects).map(({ source }) => source), ...panelDomain ? [panelDomain] : []],
  };
}

/** The longest of `zones` that fits each of `domains`, with the domains it holds. */
function zonesHolding(domains: readonly string[], zones: Iterable<string>): Map<string, string[]> {
  const longestFirst = [...new Set(zones)].sort((a, b) => b.length - a.length);
  const held = new Map<string, string[]>();
  for (const domain of domains) {
    const zone = longestFirst.find((name) => domain === name || domain.endsWith(`.${name}`));
    if (zone !== undefined) held.set(zone, [...held.get(zone) ?? [], domain]);
  }
  return held;
}

function filesOf(paths: EdgePaths) {
  return {
    config: join(paths.stateDir, "cloudflare-edge.json"),
    status: join(paths.stateDir, "cloudflare-edge-status.json"),
    pending: join(paths.stateDir, "cloudflare-edge-pending.json"),
  };
}

function cfPathsOf(paths: EdgePaths): Partial<CloudflareStorePaths> {
  return { stateDir: paths.cloudflareDir, lockFile: paths.cloudflareLockFile, rootUid: paths.rootUid };
}

export function defaultEdgeConfig(): EdgeConfig {
  return {
    version: 1,
    defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: [...DEFAULT_EDGE_DEFAULTS.skipFirewallIps] },
    approved: false,
    approvedAt: null,
    approvedDigest: null,
    knownZones: [],
    zoneChoices: {},
    migrationNote: null,
  };
}

function parseZoneChoices(raw: unknown): Record<string, EdgeZoneChoice> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, EdgeZoneChoice> = {};
  for (const [zone, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!dnsName(zone) || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    try {
      const obj = entry as Record<string, unknown>;
      out[zone.toLowerCase()] = {
        connectionId: connectionId(obj.connectionId),
        zoneId: cloudflareId(obj.zoneId, "the zone identifier"),
      };
    } catch { /* skip malformed choice */ }
  }
  return out;
}

export function readEdgeConfig(options?: EdgeOptions): EdgeConfig {
  const paths = resolvePaths(options);
  const raw = readState<Partial<EdgeConfig> | null>(filesOf(paths).config, paths.rootUid, () => null);
  if (!raw || typeof raw !== "object") return defaultEdgeConfig();
  const defaults = parseEdgeDefaults(raw.defaults ?? DEFAULT_EDGE_DEFAULTS);
  const approved = raw.approved === true;
  const approvedAt = typeof raw.approvedAt === "string" && raw.approvedAt ? raw.approvedAt : null;
  const approvedDigest = typeof raw.approvedDigest === "string" && raw.approvedDigest ? raw.approvedDigest : null;
  const knownZones = Array.isArray(raw.knownZones)
    ? [...new Set(raw.knownZones.filter((entry): entry is string => typeof entry === "string" && entry.includes(":")))].sort()
    : [];
  const migrationNote = typeof raw.migrationNote === "string" && raw.migrationNote.trim() ? raw.migrationNote.trim() : null;
  return {
    version: 1,
    defaults,
    approved,
    approvedAt: approved ? approvedAt : null,
    approvedDigest: approved ? (approvedDigest ?? edgeDefaultsDigest(defaults)) : null,
    knownZones,
    zoneChoices: parseZoneChoices(raw.zoneChoices),
    migrationNote,
    ...(Array.isArray(raw.askFirst) ? { askFirst: raw.askFirst.filter((domain) => typeof domain === "string") } : {}),
    ...(Array.isArray(raw.askZones) ? { askZones: raw.askZones.filter((name) => typeof name === "string") } : {}),
  };
}

function writeEdgeConfig(paths: EdgePaths, config: EdgeConfig): void {
  writeState(filesOf(paths).config, config, paths.rootUid);
}

const VALID_RULE_KEYS = new Set<EdgeRuleKey>(["acme", "webmail", "skip"]);

const parseRuleKeys = (list: readonly unknown[]): EdgeRuleKey[] =>
  [...new Set(list.filter((key): key is EdgeRuleKey => typeof key === "string" && VALID_RULE_KEYS.has(key as EdgeRuleKey)))].sort();

function parseTrackedManagedRules(raw: unknown): Record<string, EdgeRuleKey[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, EdgeRuleKey[]> = {};
  for (const [zoneId, list] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof zoneId !== "string" || !zoneId || !Array.isArray(list)) continue;
    const keys = parseRuleKeys(list);
    if (keys.length > 0) out[zoneId] = keys;
  }
  return out;
}

function trackedRulesMap(status: EdgeStatusFile): Map<string, Set<EdgeRuleKey>> {
  const map = new Map<string, Set<EdgeRuleKey>>();
  for (const [zoneId, keys] of Object.entries(status.trackedManagedRules ?? {})) {
    if (keys.length > 0) map.set(zoneId, new Set(keys));
  }
  for (const zone of status.zones) {
    if (!zone.zoneId || !zone.managedRules.length) continue;
    const set = map.get(zone.zoneId) ?? new Set<EdgeRuleKey>();
    for (const key of zone.managedRules) {
      if (VALID_RULE_KEYS.has(key)) set.add(key);
    }
    if (set.size > 0) map.set(zone.zoneId, set);
  }
  return map;
}

function prevManagedFor(status: EdgeStatusFile, zoneId: string): EdgeRuleKey[] {
  return [...new Set([...trackedRulesMap(status).get(zoneId) ?? [], ...status.cleanupKeys ?? []])].sort();
}

function turnedOffRuleKeys(prev: EdgeDefaults, next: EdgeDefaults): EdgeRuleKey[] {
  const removed: EdgeRuleKey[] = [];
  if (prev.acmeFullSsl && !next.acmeFullSsl) removed.push("acme");
  if (prev.webmailFullSsl && !next.webmailFullSsl) removed.push("webmail");
  if (prev.skipFirewallIps.length > 0 && next.skipFirewallIps.length === 0) removed.push("skip");
  return removed;
}

/**
 * The status a run starts from. Defaults moved from DNS, or paused by a version
 * that noted nothing, name rules that may be in zones nothing tracks.
 */
function statusFor(paths: EdgePaths, config: EdgeConfig): EdgeStatusFile {
  const status = readEdgeStatus(paths);
  const wasOn = !isApprovedActive(config) && (config.migrationNote !== null || config.knownZones.length > 0);
  if (wasOn && !status.cleanupKeys) status.cleanupKeys = turnedOffRuleKeys(config.defaults, EMPTY_EDGE_DEFAULTS);
  return status;
}

const withRules = (rules: Record<string, EdgeRuleKey[]>, zoneId: string, more: readonly EdgeRuleKey[]): Record<string, EdgeRuleKey[]> =>
  ({ ...rules, [zoneId]: parseRuleKeys([...rules[zoneId] ?? [], ...more]) });

/**
 * What a run leaves to track. Every zone it reached is tracked for the rules
 * that may be left, until a read settles it, except one without a site here any
 * more, whose rules stay as they are; a connection that could not be
 * read may hold more, so the rules stay noted until it can be, or is removed.
 */
function rulesAfter(status: EdgeStatusFile, discovery: DiscoveryResult, evaluated: readonly EvaluatedZone[], knownZones: readonly string[]): Pick<EdgeStatusFile, "trackedManagedRules" | "leftRules" | "cleanupKeys"> {
  const reached = [...discovery.zones, ...discovery.ambiguous.flatMap(({ candidates }) => candidates)].map(({ zoneKey }) => zoneKey);
  const keys = status.cleanupKeys ?? [];
  const tracked = Object.entries(updateTrackedManagedRules(status, evaluated, keys, [...knownZones, ...reached]));
  const left = ([zoneId]: [string, unknown]) => discovery.others.has(zoneId);
  return {
    trackedManagedRules: Object.fromEntries(tracked.filter((entry) => !left(entry))),
    leftRules: tracked.filter(left).reduce((all, [zoneId, rules]) => withRules(all, zoneId, rules), status.leftRules ?? {}),
    cleanupKeys: discovery.connectionErrors.length || discovery.noSites ? keys : [],
  };
}

/** Saves which rules a change of defaults leaves behind, and on which zones, before it takes effect. */
function rememberTurnedOff(paths: EdgePaths, status: EdgeStatusFile, config: EdgeConfig, next: EdgeDefaults, discovery?: DiscoveryResult): void {
  status.cleanupKeys = parseRuleKeys([...status.cleanupKeys ?? [], ...turnedOffRuleKeys(config.defaults, next)]);
  if (discovery) {
    const { trackedManagedRules, leftRules } = rulesAfter(status, discovery, [], config.knownZones);
    Object.assign(status, { trackedManagedRules, leftRules });
  }
  writeEdgeStatus(paths, status);
}

/**
 * Tracks the rules a run is about to write, before it writes any: one cut short
 * would otherwise leave a rule nothing knows of once its default is turned off.
 */
function trackBeforeWriting(paths: EdgePaths, status: EdgeStatusFile, evaluated: readonly EvaluatedZone[]): void {
  const map = trackedRulesMap(status);
  let added = false;
  for (const { discovered, changes, conflicts, error } of evaluated) {
    if (error !== null || conflicts.length > 0) continue;
    for (const change of changes) {
      const key = change.target as EdgeRuleKey;
      if (change.kind !== "rule" || change.action === "delete" || !VALID_RULE_KEYS.has(key)) continue;
      const set = map.get(discovered.zone.id) ?? new Set<EdgeRuleKey>();
      if (set.has(key)) continue;
      map.set(discovered.zone.id, set.add(key));
      added = true;
    }
  }
  if (!added) return;
  status.trackedManagedRules = Object.fromEntries([...map].map(([zoneId, keys]) => [zoneId, [...keys].sort()]));
  writeEdgeStatus(paths, status);
}

/** Only a rule read from Cloudflare ends the tracking of a zone, so one that could not be read keeps it. */
function updateTrackedManagedRules(
  status: EdgeStatusFile,
  evaluated: readonly EvaluatedZone[],
  removedKeys: readonly EdgeRuleKey[] = [],
  knownZones: readonly string[] = [],
): Record<string, EdgeRuleKey[]> {
  const map = trackedRulesMap(status);
  if (removedKeys.length > 0) {
    for (const zoneKey of knownZones) {
      const sep = zoneKey.indexOf(":");
      const zoneId = sep >= 0 ? zoneKey.slice(sep + 1) : "";
      if (!zoneId) continue;
      const set = map.get(zoneId) ?? new Set<EdgeRuleKey>();
      for (const key of removedKeys) set.add(key);
      map.set(zoneId, set);
    }
  }
  for (const entry of evaluated) {
    if (entry.error !== null) continue;
    const zoneId = entry.discovered.zone.id;
    const set = map.get(zoneId) ?? new Set<EdgeRuleKey>();
    for (const key of ["acme", "webmail", "skip"] as const) {
      if (!(RULE_PHASES[key] in entry.live.rulesets)) continue;
      if (entry.managedRules.includes(key)) set.add(key);
      else set.delete(key);
    }
    if (set.size > 0) map.set(zoneId, set);
    else map.delete(zoneId);
  }
  const out: Record<string, EdgeRuleKey[]> = {};
  for (const [zoneId, set] of [...map.entries()].sort(([a], [b]) => compareAscii(a, b))) {
    if (set.size > 0) out[zoneId] = [...set].sort();
  }
  return out;
}

function readEdgeStatus(paths: EdgePaths): EdgeStatusFile {
  const raw = readState<Partial<EdgeStatusFile> | null>(filesOf(paths).status, paths.rootUid, () => null);
  if (!raw || typeof raw !== "object") return { version: 1, checkedAt: null, zones: [], trackedManagedRules: {}, log: [] };
  return {
    version: 1,
    checkedAt: typeof raw.checkedAt === "string" ? raw.checkedAt : null,
    zones: Array.isArray(raw.zones) ? raw.zones as EdgeZoneStatus[] : [],
    ...(typeof raw.unread === "number" ? { unread: raw.unread } : {}),
    trackedManagedRules: parseTrackedManagedRules(raw.trackedManagedRules),
    ...(raw.leftRules ? { leftRules: parseTrackedManagedRules(raw.leftRules) } : {}),
    ...(Array.isArray(raw.cleanupKeys) ? { cleanupKeys: parseRuleKeys(raw.cleanupKeys) } : {}),
    ...(typeof raw.refusedAt === "string" ? { refusedAt: raw.refusedAt } : {}),
    log: Array.isArray(raw.log) ? (raw.log as EdgeLogEntry[]).slice(0, MAX_LOG_ENTRIES) : [],
  };
}

function writeEdgeStatus(paths: EdgePaths, status: EdgeStatusFile): void {
  writeState(filesOf(paths).status, {
    version: 1,
    checkedAt: status.checkedAt,
    zones: status.zones,
    ...(status.unread ? { unread: status.unread } : {}),
    trackedManagedRules: parseTrackedManagedRules(status.trackedManagedRules),
    ...(Object.keys(status.leftRules ?? {}).length ? { leftRules: status.leftRules } : {}),
    ...(status.cleanupKeys ? { cleanupKeys: status.cleanupKeys } : {}),
    ...(status.refusedAt ? { refusedAt: status.refusedAt } : {}),
    log: status.log.slice(0, MAX_LOG_ENTRIES),
  }, paths.rootUid);
}

function readPending(paths: EdgePaths): EdgePendingReview | null {
  const raw = readState<EdgePendingReview | null>(filesOf(paths).pending, paths.rootUid, () => null);
  if (!raw || typeof raw !== "object" || raw.version !== 1 || typeof raw.token !== "string") return null;
  return raw;
}

function writePending(paths: EdgePaths, pending: EdgePendingReview): void {
  writeState(filesOf(paths).pending, pending, paths.rootUid);
}

function clearPending(paths: EdgePaths): void {
  rmSync(filesOf(paths).pending, { force: true });
}

function configHashOf(config: EdgeConfig): string {
  return jsonHash({
    defaults: config.defaults,
    approved: config.approved,
    approvedDigest: config.approvedDigest,
    zoneChoices: config.zoneChoices,
  }).slice(0, 32);
}

function withEdgeLock<T>(paths: EdgePaths, body: () => Promise<T>): Promise<T> {
  return withFileLock(paths.lockFile, LOCK_WAIT_S, LOCK_BUSY, body);
}

function isApprovedActive(config: EdgeConfig): boolean {
  return config.approved && config.approvedDigest === edgeDefaultsDigest(config.defaults);
}

/**
 * Refuses what protects a zone less without step-up. An address new to the
 * skip list counts even where no zone changes now, since new zones take it
 * unasked; a downgrade of theirs waits for its own review, which asks here.
 * A zone with an error or a conflict is not written, so it does not count.
 */
function refuseLoweringWithoutStepUp(config: EdgeConfig, next: EdgeDefaults, evaluated: readonly EvaluatedZone[], options: EdgeOptions): void {
  const inForce = isApprovedActive(config) ? config.defaults.skipFirewallIps : [];
  if (next.skipFirewallIps.every((ip) => inForce.includes(ip)) && !evaluated.some((entry) => !entry.error && !entry.conflicts.length && entry.changes.some((change) => change.lowers))) return;
  const held = stepUpHeld(options.env ?? process.env, LOWER_STEP_UP_WORDING.prompt);
  if (held) throw held;
}

function toChangeView(change: PlannedEdgeChange): EdgeChangeView {
  return {
    action: change.action,
    subject: change.subject,
    detail: change.detail,
    ...(change.before !== undefined ? { before: change.before } : {}),
    ...(change.destructive ? { destructive: true as const } : {}),
    ...(change.conflict ? { conflict: true as const } : {}),
    ...(change.reason ? { reason: change.reason } : {}),
  };
}

// ---------------------------------------------------------------------------
// Live Cloudflare discovery, reading, planning, and applying
// ---------------------------------------------------------------------------

interface DiscoveredZone {
  zoneKey: string;
  zone: CfZone;
  connection: CloudflareConnectionSecret;
  api: CloudflareApi;
  /** The shared wait, with this connection's own limit. */
  backoff: Backoff;
}

interface AmbiguousZone {
  zoneName: string;
  candidates: DiscoveredZone[];
  /** Set when an operator's saved zoneChoice is absent from the reachable candidates. */
  missingChoice?: EdgeZoneChoice;
}

interface DiscoveryResult {
  zones: DiscoveredZone[];
  ambiguous: AmbiguousZone[];
  /** Reachable zones that hold none of this server's domains, names by ID. */
  others: Map<string, string>;
  /** This server's domains by the name of the zone that holds them. */
  own: Map<string, string[]>;
  /** CloudPanel lists no site, as while it is being restored, so no zone counts as left. */
  noSites: boolean;
  connectionErrors: string[];
  reports: CloudflareConnectionReport[];
  checkedTokens: Record<string, string>;
  /** The wait every connection shares, and of the limits nearly used up the one that lasts longest. */
  backoff: Backoff;
}

/**
 * Discovers the non-inactive zones across saved Cloudflare connections that hold this server's domains.
 * When two connections reach the exact same zone ID, prefers the first whose
 * token has no missing edge permissions; when two connections hold different
 * zone IDs with the same zone name, requires `zoneChoices` disambiguation.
 */
async function discoverZones(
  paths: EdgePaths,
  config: EdgeConfig,
  options: EdgeOptions,
  defaults: EdgeDefaults,
  status: EdgeStatusFile,
): Promise<DiscoveryResult> {
  const { sites, others: rest } = (options.domains ?? serverDomains)();
  const secrets = listCloudflareSecrets(cfPathsOf(paths));
  const store = readCloudflareStore(cfPathsOf(paths));
  const shared = sharedBackoff(cfPathsOf(paths));
  const limits = new Map(secrets.map(({ id }) => [id, withOwnQuota(shared)]));
  const checkedTokens: Record<string, string> = {};
  const reports: CloudflareConnectionReport[] = [];
  const connectionErrors: string[] = [];
  const candidatesByName = new Map<string, DiscoveredZone[]>();

  const verified = await Promise.all(secrets.map(async (connection) => {
    checkedTokens[connection.id] = connection.token;
    const { report, zones } = await verifyCloudflareToken(connection.id, connection.label, connection.token, {
      fetch: options.fetch,
      backoff: limits.get(connection.id),
      readTokens: false,
    });
    return { connection, report, zones };
  }));

  for (const { connection, report, zones } of verified) {
    reports.push(report);
    if (!report.active) {
      if (report.error) connectionErrors.push(`${connection.label}: ${report.error}`);
      continue;
    }
    const backoff = limits.get(connection.id)!;
    const api = new CloudflareApi(connection.token, options.fetch, backoff);
    for (const zone of zones) {
      if (INACTIVE_ZONES.has(zone.status)) continue;
      const list = candidatesByName.get(zone.name) ?? [];
      list.push({ zoneKey: zoneMapKey(connection.id, zone.id), zone, connection, api, backoff });
      candidatesByName.set(zone.name, list);
    }
  }

  // A zone last seen through a connection that cannot be read now keeps its domains from falling to the zone above.
  const failed = new Set(reports.filter((report) => !report.active).map(({ id }) => id));
  const unread = status.zones
    .filter((zone) => failed.has(zone.connectionId) || zone.zoneChoices?.some((choice) => failed.has(choice.connectionId)))
    .map((zone) => zone.zoneName);
  const own = zonesHolding([...sites, ...rest], [...candidatesByName.keys(), ...unread]);
  const others = new Map<string, string>();
  for (const [name, list] of [...candidatesByName]) {
    if (own.has(name)) continue;
    candidatesByName.delete(name);
    if (sites.length) for (const { zone } of list) others.set(zone.id, name);
  }

  // Prefer a connection whose stored token report holds the required edge permissions.
  const needs = { ...defaults, cleanup: pendingRuleCleanup(defaults, status.trackedManagedRules ?? {}, status.cleanupKeys) };
  const connScore = (connId: string): number => {
    const stored = store.reports.find((entry) => entry.id === connId);
    if (!stored?.token?.readable) return 0;
    const { missing } = connectionPermissions(stored, needs, { includeDns: false, includeEdge: true, requirePanelGate: false });
    return missing.length === 0 ? 1 : -missing.length;
  };

  const selected: DiscoveredZone[] = [];
  const ambiguous: AmbiguousZone[] = [];

  for (const [zoneName, list] of [...candidatesByName.entries()].sort(([a], [b]) => compareAscii(a, b))) {
    const choice = config.zoneChoices[zoneName];
    if (choice) {
      const same = list.filter((entry) => entry.zone.id === choice.zoneId);
      const matched = same.find((entry) => entry.connection.id === choice.connectionId) ?? same[0];
      if (matched) {
        selected.push(matched);
      } else {
        ambiguous.push({ zoneName, candidates: list, missingChoice: choice });
      }
      continue;
    }
    // One that waits for a choice still does while a connection that holds it cannot be asked.
    const waiting = status.zones.find((zone) => zone.zoneName === zoneName)?.zoneChoices ?? [];
    if (waiting.some((option) => reports.some((report) => !report.active && report.id === option.connectionId))) continue;
    const uniqueZoneIds = new Set(list.map((entry) => entry.zone.id));
    if (uniqueZoneIds.size === 1) {
      const best = [...list].sort((a, b) => connScore(b.connection.id) - connScore(a.connection.id))[0]!;
      selected.push(best);
      continue;
    }
    ambiguous.push({ zoneName, candidates: list });
  }

  for (const { zone } of selected) {
    const left = status.leftRules?.[zone.id];
    if (!left) continue;
    status.trackedManagedRules = withRules(status.trackedManagedRules ?? {}, zone.id, left);
    delete status.leftRules![zone.id];
  }

  const backoff: Backoff = {
    get until() { return shared.until; },
    get quota() {
      return [...limits.values()].filter((limit) => nearLimit(limit)).map(({ quota }) => quota!)
        .sort((a, b) => b.resetAt - a.resetAt)[0];
    },
  };
  return { zones: selected, ambiguous, others, own, noSites: !sites.length, connectionErrors, reports, checkedTokens, backoff };
}

/** The names of the zones a review of all covers: those it shows, and those it says are read later, but not the ones it could not read. */
function reviewedZones(discovery: DiscoveryResult, evaluated: readonly EvaluatedZone[]): string[] {
  const unread = new Set(evaluated.filter(({ error }) => error !== null).map(({ discovered }) => discovered.zone.name));
  return discovery.zones.map(({ zone }) => zone.name).filter((name) => !unread.has(name));
}

/** What still asks first once the zones named `reviewed` were confirmed. */
function asksAfter({ askFirst, askZones }: EdgeConfig, { own }: DiscoveryResult, reviewed: readonly string[]): Pick<EdgeConfig, "askFirst" | "askZones"> {
  const domains = new Set(reviewed.flatMap((name) => own.get(name) ?? []));
  return {
    askFirst: askFirst?.filter((domain) => !domains.has(domain)),
    askZones: askZones?.filter((name) => !reviewed.includes(name)),
  };
}

/** Approving covers every zone with a site here, so it needs every connection; a change to approved defaults needs one that answers. */
function requireReadableConnections(discovery: DiscoveryResult, approving: boolean): void {
  if (!discovery.connectionErrors.length || (!approving && discovery.zones.length > 0)) return;
  failAction(`Cloudflare could not be read: ${discovery.connectionErrors.join("; ")}${approving && discovery.zones.length ? ". Fix or remove that connection first, so the review shows every zone" : ""}`);
}

function refuseWaiting(backoff: Backoff): never {
  failAction(`${waitText(backoff)}. Nothing was changed; try again ${askedToWait(backoff) || nearLimit(backoff) ? "after that" : "later"}.`);
}

function refuseWhileWaiting(backoff: Backoff): void {
  if (askedToWait(backoff)) refuseWaiting(backoff);
}

interface EvaluatedZone {
  discovered: DiscoveredZone;
  live: LiveZoneEdgeState;
  changes: PlannedEdgeChange[];
  conflicts: string[];
  managedRules: EdgeRuleKey[];
  current: ZoneCurrentSummary;
  error: string | null;
  /** Cloudflare could not be asked about it, rather than refusing. */
  unasked?: true;
  /** It was read, but Cloudflare did not answer a change. */
  unwritten?: true;
}

/**
 * Determines which settings and ruleset phases must be read for a zone so we
 * never query unused permissions (such as Zone WAF when no skip IPs exist)
 * while still detecting managed rules being disabled or removed.
 */
function neededReads(
  nextDefaults: EdgeDefaults,
  prevDefaults: EdgeDefaults | null,
  prevManaged: readonly EdgeRuleKey[],
): { settings: ("ssl" | "always_use_https")[]; phases: string[] } {
  const settings: ("ssl" | "always_use_https")[] = [];
  if (nextDefaults.ssl !== null || (prevDefaults?.ssl ?? null) !== null) settings.push("ssl");
  if (nextDefaults.alwaysHttps !== null || (prevDefaults?.alwaysHttps ?? null) !== null) settings.push("always_use_https");
  const phases: string[] = [];
  if (
    nextDefaults.acmeFullSsl || nextDefaults.webmailFullSsl
    || prevDefaults?.acmeFullSsl || prevDefaults?.webmailFullSsl
    || prevManaged.includes("acme") || prevManaged.includes("webmail")
  ) {
    phases.push(CONFIG_PHASE);
  }
  if (
    nextDefaults.skipFirewallIps.length > 0
    || (prevDefaults?.skipFirewallIps.length ?? 0) > 0
    || prevManaged.includes("skip")
  ) {
    phases.push(FIREWALL_PHASE);
  }
  return { settings, phases };
}

async function evaluateZone(
  discovered: DiscoveredZone,
  defaults: EdgeDefaults,
  prevDefaults: EdgeDefaults | null,
  prevManaged: readonly EdgeRuleKey[],
): Promise<EvaluatedZone> {
  const { api, zone, connection } = discovered;
  const { settings: readSettings, phases: readPhases } = neededReads(defaults, prevDefaults, prevManaged);
  const live: LiveZoneEdgeState = { settings: {}, rulesets: {} };
  try {
    const [settingValues, rulesetValues] = await Promise.all([
      Promise.all(readSettings.map((name) => api.setting(zone.id, name))),
      Promise.all(readPhases.map((phase) => api.entrypoint(zone.id, phase))),
    ]);
    readSettings.forEach((name, idx) => { live.settings[name] = settingValues[idx]!; });
    readPhases.forEach((phase, idx) => { live.rulesets[phase] = rulesetValues[idx]!; });
    const plan = planZoneEdge(defaults, live);
    return {
      discovered,
      live,
      changes: plan.changes,
      conflicts: plan.conflicts,
      managedRules: plan.managedRules,
      current: plan.current,
      error: null,
    };
  } catch (error) {
    return {
      discovered,
      live,
      changes: [],
      conflicts: [],
      managedRules: [...prevManaged],
      current: {},
      error: redact(errorMessage(error), [connection.token]),
      ...(isTransient(error) ? { unasked: true as const } : {}),
    };
  }
}

const askedToWait = (backoff: Backoff) => Date.now() < backoff.until;

function waitText(backoff: Backoff): string {
  return askedToWait(backoff)
    ? `Cloudflare asked this server to wait until ${waitClock(backoff.until)} UTC`
    : nearLimit(backoff) ? `Cloudflare's API limit is nearly used up until ${waitClock(backoff.quota!.resetAt)} UTC`
      : "Cloudflare answers too slowly";
}

/** What to wait for before confirming, which reads the zones again: a nearly used limit allows that for one zone only. */
function waitBeforeConfirming({ backoff }: DiscoveryResult, evaluated: EvaluatedZone[]): string | undefined {
  const near = evaluated.length > 1 && evaluated.some((entry) => nearLimit(entry.discovered.backoff));
  return askedToWait(backoff) || near ? waitText(backoff) : undefined;
}

/** When a review prepared or kept now expires: 15 minutes after any wait. */
function reviewExpiry(backoff: Backoff, now: number): number {
  const end = askedToWait(backoff) ? backoff.until : backoff.quota?.resetAt ?? 0;
  return now + Math.max(0, end - Date.now()) + REVIEW_TTL_MS;
}

/** Each zone takes up to four calls at once, and Cloudflare allows 200 a second from one address. */
const ZONES_AT_ONCE = 5;

/** How long a run keeps starting reads, so that reads that hang end well before the page's four minutes. Listing the zones is not counted. */
const READING_MS = 90_000;

/**
 * Reads zones until Cloudflare asks to wait or time is up, but for those of a connection
 * whose limit is near. A zone it did not get to is absent from the answer, not an error,
 * so it keeps its last status.
 */
async function readZones(
  zones: DiscoveredZone[],
  backoff: Backoff,
  status: EdgeStatusFile,
  defaults: EdgeDefaults,
  prevDefaults: EdgeDefaults | null,
  { decision = false, most = Infinity }: { decision?: boolean; most?: number } = {},
): Promise<EvaluatedZone[]> {
  const read = new Map<DiscoveredZone, EvaluatedZone>();
  const queue = zones.values();
  const end = Date.now() + READING_MS;
  // An operator's decision about one zone may use what is left of the limit.
  const useRest = decision && zones.length === 1;
  await Promise.all(Array.from({ length: ZONES_AT_ONCE }, async () => {
    while (!askedToWait(backoff) && Date.now() < end) {
      const { value: zone, done } = queue.next();
      if (done) return;
      if (!useRest && nearLimit(zone.backoff)) continue;
      // One left out above takes no place.
      if (most-- <= 0) return;
      const entry = await evaluateZone(zone, defaults, prevDefaults, prevManagedFor(status, zone.zone.id));
      if (!entry.unasked || !askedToWait(backoff)) read.set(zone, entry);
    }
  }));
  return zones.flatMap((zone) => read.get(zone) ?? []);
}

/** Leaves out the zones of a connection near its limit, so they take no place of those that can be read; all of them if none can. */
function readableZones(zones: DiscoveredZone[]): DiscoveredZone[] {
  const readable = zones.filter((zone) => !nearLimit(zone.backoff));
  return readable.length ? readable : zones;
}

/** The last status of the zones a run did not read, and how many never had one. */
function unreadZones(zones: DiscoveredZone[], evaluated: EvaluatedZone[], last: EdgeZoneStatus[]): { left: EdgeZoneStatus[]; unread: number } {
  const read = new Set(evaluated.map(({ discovered }) => discovered.zoneKey));
  const byKey = new Map(last.map((zone) => [zone.zoneKey, zone]));
  const missed = zones.filter(({ zoneKey }) => !read.has(zoneKey));
  const left = missed.flatMap(({ zoneKey }) => byKey.get(zoneKey) ?? []);
  return { left, unread: missed.length - left.length };
}

const GONE_ZONES = "The Cloudflare zones you picked are no longer reachable through a saved connection, or hold no site here any more";

/** `zones` with the statuses in `updated`, new ones too, by name. */
function withStatuses(zones: EdgeZoneStatus[], updated: EdgeZoneStatus[]): EdgeZoneStatus[] {
  const byKey = new Map([...zones, ...updated].map((zone) => [zone.zoneKey, zone]));
  return [...byKey.values()].sort((a, b) => compareAscii(a.zoneName, b.zoneName));
}

/** A review's calls, of the 1,200 Cloudflare allows in five minutes. */
const REVIEW_CALLS = 900;

/**
 * The zones a review reads: all, or as many as can be read, read again when it
 * is confirmed and written, counting as many writes as reads. Those that wait
 * for a decision go first, then those not known to match. The checks after it
 * read the rest and hold what would need confirming.
 */
function reviewZones(zones: DiscoveredZone[], status: EdgeStatusFile, defaults: EdgeDefaults, prevDefaults: EdgeDefaults): DiscoveredZone[] {
  const last = new Map(status.zones.map((zone) => [zone.zoneKey, zone.status]));
  const rank = ({ zoneKey }: DiscoveredZone) => {
    const state = last.get(zoneKey);
    return state === "needs_review" || state === "conflict" ? 0 : state === "synced" ? 2 : 1;
  };
  let calls = 0;
  return [...zones].sort((a, b) => rank(a) - rank(b)).filter(({ zone }) => {
    const { settings, phases } = neededReads(defaults, prevDefaults, prevManagedFor(status, zone.id));
    calls += 3 * (settings.length + phases.length);
    return calls <= REVIEW_CALLS;
  });
}

/** How long the checks take to read `count` more zones. */
const checksFor = (count: number) => `about ${Math.ceil(count / MAX_ZONES_PER_CHECK) * 15} minutes`;

function zoneStatusOf(evaluated: EvaluatedZone, approved: boolean, at: string): EdgeZoneStatus {
  const { discovered, changes, conflicts, managedRules, current, error } = evaluated;
  const hasGuarded = changes.some((change) => change.destructive || change.conflict);
  const status: EdgeZoneRunState = error
    ? "error"
    : conflicts.length > 0
      ? "conflict"
      : hasGuarded
        ? "needs_review"
        : changes.length > 0
          ? "pending"
          : "synced";
  // When unapproved, safe changes stay "pending" unless destructive/conflicting (still flagged "needs_review").
  const finalStatus = !approved && status === "pending" ? "pending" : status;
  return {
    zoneKey: discovered.zoneKey,
    zoneId: discovered.zone.id,
    zoneName: discovered.zone.name,
    zoneStatus: discovered.zone.status,
    connectionId: discovered.connection.id,
    connectionLabel: discovered.connection.label,
    accountName: discovered.zone.account.name || discovered.zone.account.id,
    accountId: discovered.zone.account.id,
    current,
    changes: changes.map(toChangeView),
    conflicts,
    error,
    status: finalStatus,
    managedRules,
    [evaluated.unasked || evaluated.unwritten ? "triedAt" : "checkedAt"]: at,
  };
}

/** After the defaults changed: what a check found in sync was compared with the old ones. */
function notCompared(zone: EdgeZoneStatus): EdgeZoneStatus {
  return zone.status === "synced" ? { ...zone, status: "pending" } : zone;
}

/** A zone Cloudflare could not be asked about: one that waits for a decision still does. */
function unaskedStatusOf(last: EdgeZoneStatus, error: string): EdgeZoneStatus {
  return { ...last, error, status: last.status === "needs_review" || last.status === "conflict" ? last.status : "error" };
}

function statusesOf(last: EdgeZoneStatus[], evaluated: EvaluatedZone[], approved: boolean, at: string): EdgeZoneStatus[] {
  const byKey = new Map(last.map((zone) => [zone.zoneKey, zone]));
  return evaluated.map((entry) => {
    const before = entry.unasked && byKey.get(entry.discovered.zoneKey);
    return before ? { ...unaskedStatusOf(before, entry.error!), triedAt: at } : zoneStatusOf(entry, approved, at);
  });
}

/**
 * The order a check reads zones in: new ones, then those Cloudflare did not answer for
 * and the ones asked for longest ago in turn, so that failing zones never keep
 * the others waiting, also when the limit ends the check early.
 */
function dueZones(zones: DiscoveredZone[], last: Map<string, EdgeZoneStatus>): DiscoveredZone[] {
  const age = ({ zoneKey }: DiscoveredZone) => last.get(zoneKey)?.triedAt ?? last.get(zoneKey)?.checkedAt ?? "";
  const byAge = [...zones].sort((a, b) => compareAscii(age(a), age(b)));
  const fresh = byAge.filter(({ zoneKey }) => !last.has(zoneKey));
  const unanswered = byAge.filter(({ zoneKey }) => last.get(zoneKey)?.triedAt).slice(0, MAX_ZONES_PER_CHECK / 2);
  const others = byAge.filter(({ zoneKey }) => last.has(zoneKey) && !last.get(zoneKey)!.triedAt);
  const inTurn = others.flatMap((zone, index) => [...unanswered.slice(index, index + 1), zone]);
  return [...new Set([...fresh, ...inTurn, ...unanswered, ...byAge])];
}

/** The last status of the zones whose connections could not be asked, or of all while CloudPanel lists no site, but for the names this check settled. */
function unaskedZones(last: EdgeZoneStatus[], { reports, own, noSites }: DiscoveryResult, settled: EdgeZoneStatus[]): EdgeZoneStatus[] {
  const errors = new Map(reports.filter((report) => !report.active).map((report) => [report.id, `${report.label}: ${report.error}`]));
  const names = new Set(settled.map((zone) => zone.zoneName));
  return last.flatMap((zone) => {
    const ids = [zone.connectionId, ...(zone.zoneChoices ?? []).map((choice) => choice.connectionId)];
    const id = ids.find((entry) => errors.has(entry));
    if (names.has(zone.zoneName) || (!noSites && !own.has(zone.zoneName))) return [];
    return id ? [unaskedStatusOf(zone, errors.get(id)!)] : noSites && reports.some((report) => ids.includes(report.id)) ? [zone] : [];
  });
}

function ambiguousStatusOf(ambiguous: AmbiguousZone): EdgeZoneStatus {
  return {
    zoneKey: `ambiguous:${ambiguous.zoneName}`,
    zoneId: "",
    zoneName: ambiguous.zoneName,
    zoneStatus: "ambiguous",
    connectionId: "",
    connectionLabel: ambiguous.missingChoice ? "Selected connection unavailable" : "Multiple connections",
    accountName: "",
    current: {},
    changes: [],
    conflicts: [
      ambiguous.missingChoice
        ? `${ambiguous.zoneName}'s selected Cloudflare zone is unavailable; waiting for its connection, or choose another connection.`
        : `${ambiguous.zoneName} exists in more than one Cloudflare account; choose which one Firewall should manage.`,
    ],
    error: null,
    status: "conflict",
    managedRules: [],
    zoneChoices: ambiguous.candidates.map((candidate) => ({
      connectionId: candidate.connection.id,
      zoneId: candidate.zone.id,
      label: `${candidate.connection.label} · ${candidate.zone.account.name || candidate.zone.account.id} (${candidate.zone.status})`,
    })),
  };
}

function ruleState(rule: CfRuleset["rules"][number] | undefined): string {
  if (!rule) return "";
  const { ref, action, expression, enabled, action_parameters: params } = rule;
  return JSON.stringify([ref, action, expression, enabled, params ?? null]);
}

/**
 * Applies planned changes to one zone: rules first (so ACME Full SSL is in
 * place before SSL switches to Full (strict)), then zone settings. A rule is
 * read again before it is updated or deleted, and the zone stops when it
 * changed since it was planned.
 */
async function applyZoneChanges(
  evaluated: EvaluatedZone,
  defaults: EdgeDefaults,
  cause: string,
  nowIso: string,
): Promise<{ evaluated: EvaluatedZone; logged: EdgeLogEntry[]; error: string | null; stopped: boolean }> {
  const { discovered, live, changes } = evaluated;
  const { api, zone, connection } = discovered;
  const logged: EdgeLogEntry[] = [];
  const ordered = [
    ...changes.filter((change) => change.kind === "rule"),
    ...changes.filter((change) => change.kind === "setting"),
  ];
  const plannedRules = new Map(Object.entries(live.rulesets)
    .flatMap(([phase, ruleset]) => (ruleset?.rules ?? []).map((rule) => [`${phase} ${rule.id}`, ruleState(rule)] as const)));
  let error: string | null = null;
  let unwritten = false;
  let stopped = false;
  try {
    for (const change of ordered) {
      if (change.kind === "rule") {
        const phase = change.phase!;
        const currentRuleset = live.rulesets[phase] ?? null;
        if (change.action !== "create" && currentRuleset && change.ruleId) {
          const reread = await api.entrypoint(zone.id, phase);
          const planned = plannedRules.get(`${phase} ${change.ruleId}`) ?? "";
          if (planned !== ruleState(reread?.rules.find((rule) => rule.id === change.ruleId))) {
            live.rulesets[phase] = reread;
            throw new Error(`${change.subject} changed in Cloudflare while Firewall was applying; check again to plan from the current rule.`);
          }
        }
        if (change.action === "delete") {
          if (!currentRuleset || !change.ruleId) continue;
          await api.deleteRule(zone.id, phase, currentRuleset.id, change.ruleId);
          live.rulesets[phase] = { ...currentRuleset, rules: currentRuleset.rules.filter((rule) => rule.id !== change.ruleId) };
        } else if (change.action === "create") {
          live.rulesets[phase] = currentRuleset
            ? await api.addRule(zone.id, phase, currentRuleset.id, change.rule!)
            : await api.createEntrypoint(zone.id, phase, [change.rule!], "CloudPanel Firewall");
        } else {
          if (!currentRuleset || !change.ruleId) continue;
          try {
            live.rulesets[phase] = await api.updateRule(zone.id, phase, currentRuleset.id, change.ruleId, change.rule!);
          } catch (updateError) {
            if (!(updateError instanceof ProviderError) || updateError.status !== 400 || !change.keepRef || change.keepRef === change.rule!.ref) {
              throw updateError;
            }
            live.rulesets[phase] = await api.updateRule(zone.id, phase, currentRuleset.id, change.ruleId, { ...change.rule!, ref: change.keepRef });
          }
        }
      } else if (change.kind === "setting") {
        await api.setSetting(zone.id, change.setting!, change.value!);
        live.settings[change.setting!] = change.value!;
      } else {
        continue;
      }
      logged.push({
        at: nowIso, cause, zone: zone.name,
        action: change.kind === "setting" ? "update" : change.action,
        subject: change.subject, detail: change.detail,
        ...(change.before !== undefined ? { before: change.before } : {}),
      });
    }
  } catch (caught) {
    error = redact(errorMessage(caught), [connection.token]);
    unwritten = isTransient(caught);
    // Cloudflare's wait is not the zone's error: what is left is written or confirmed after it.
    stopped = isTransient(caught) && caught.status === 429;
  }
  const freshPlan = planZoneEdge(defaults, live);
  return {
    evaluated: {
      ...evaluated,
      live,
      changes: freshPlan.changes,
      conflicts: freshPlan.conflicts,
      managedRules: freshPlan.managedRules,
      current: freshPlan.current,
      error: stopped ? null : error,
      ...(unwritten ? { unwritten: true as const } : {}),
    },
    logged,
    error: stopped ? null : error,
    stopped,
  };
}

/**
 * Stores what the tokens were refused. A refusal found earlier ends once every
 * zone answered after it, so a run that read only `evaluated` of all zones
 * passes `all`; without it nothing ends.
 */
async function mergeRefusedPermissions(
  paths: EdgePaths,
  discovery: DiscoveryResult,
  status: EdgeStatusFile,
  at: string,
  evaluated: EvaluatedZone[],
  all: boolean,
): Promise<void> {
  const answered = new Set(evaluated.filter((entry) => !entry.unasked && !entry.unwritten).map((entry) => entry.discovered.zoneKey));
  const last = new Map(status.zones.map((zone) => [zone.zoneKey, zone.checkedAt ?? ""]));
  const fullPass = all && discovery.zones.every(({ zoneKey }) => answered.has(zoneKey) || (last.get(zoneKey) ?? "") > (status.refusedAt ?? ""));
  if (discovery.zones.some(({ api }) => api.refused.size > 0)) {
    status.refusedAt = at;
    writeEdgeStatus(paths, status);
  }
  // Every zone of a connection shares its client.
  const apis = new Map(discovery.zones.map((discovered) => [discovered.connection.id, discovered.api]));
  const mergedReports = discovery.reports.map((report) => {
    const api = apis.get(report.id);
    return api ? { ...report, refused: [...api.refused], allowed: [...api.allowed] } : report;
  });
  await recordCloudflareReports(mergedReports, 0, fullPass, discovery.checkedTokens, cfPathsOf(paths));
}

// ---------------------------------------------------------------------------
// Review construction
// ---------------------------------------------------------------------------

/** What each change will write to, so a review never confirms against a rule replaced or edited since. */
function changeTargets(evaluated: EvaluatedZone[]): unknown[] {
  return evaluated.filter((entry) => entry.changes.length > 0).map((entry) => ({
    zoneId: entry.discovered.zone.id,
    changes: entry.changes.map((change) => ({
      setting: change.setting ?? null,
      value: change.value ?? null,
      phase: change.phase ?? null,
      rulesetId: change.rulesetId ?? null,
      ruleId: change.ruleId ?? null,
      rule: change.rule ?? null,
      live: change.phase && change.ruleId
        ? entry.live.rulesets[change.phase]?.rules.find((rule) => rule.id === change.ruleId) ?? null
        : null,
    })),
  }));
}

function reviewDigest(
  kind: EdgePendingReview["kind"],
  approve: boolean,
  nextDefaults: EdgeDefaults,
  zones: EdgeReviewZone[],
  targets: unknown[],
): string {
  // Sorted, because a review lists the zones that wait for a decision first and
  // confirming it reads them in another order.
  const byJson = (a: unknown, b: unknown) => compareAscii(JSON.stringify(a), JSON.stringify(b));
  return jsonHash({
    kind,
    approve,
    defaults: nextDefaults,
    zones: zones.map((zone) => ({
      zoneKey: zone.zoneKey,
      changes: zone.changes,
      conflicts: zone.conflicts,
      error: zone.error,
    })).sort(byJson),
    targets: [...targets].sort(byJson),
  }).slice(0, 32);
}

const laterText = (read: number, later: number) =>
  later > 0 ? ` Cloudflare's limit allows ${read} of these ${read + later} zones in one review; review the other ${later} after this.` : "";

const pickedName = (evaluated: readonly EvaluatedZone[]) => evaluated.length === 1 ? evaluated[0]!.discovered.zone.name : `${evaluated.length} zones`;

function buildReview(
  kind: EdgePendingReview["kind"],
  nextDefaults: EdgeDefaults,
  evaluated: EvaluatedZone[],
  ambiguous: AmbiguousZone[],
  options: { later?: number; wait?: string } = {},
): { review: EdgeReview; digest: string } {
  const { later = 0, wait } = options;
  const zones: EdgeReviewZone[] = [
    ...evaluated
      .filter((entry) => entry.changes.length > 0 || entry.conflicts.length > 0 || entry.error !== null)
      .map((entry) => ({
        zoneKey: entry.discovered.zoneKey,
        zoneName: entry.discovered.zone.name,
        connectionLabel: entry.discovered.connection.label,
        accountName: entry.discovered.zone.account.name || entry.discovered.zone.account.id,
        changes: entry.changes.map(toChangeView),
        conflicts: entry.conflicts,
        error: entry.error,
      })),
    ...(kind !== "zone" ? ambiguous.map((entry) => ({
      zoneKey: `ambiguous:${entry.zoneName}`,
      zoneName: entry.zoneName,
      connectionLabel: entry.missingChoice ? "Selected connection unavailable" : "Multiple connections",
      accountName: "",
      changes: [],
      conflicts: [
        entry.missingChoice
          ? `${entry.zoneName}'s selected Cloudflare zone is unavailable; skipped until its connection recovers or you choose another connection.`
          : `${entry.zoneName} exists in more than one Cloudflare account; skipped until you choose which connection manages it.`,
      ],
      error: null,
    })) : []),
  ];

  const actionableZones = zones.filter((zone) => zone.changes.length > 0 && zone.conflicts.length === 0 && !zone.error);
  const allChanges = actionableZones.flatMap((zone) => zone.changes);
  const destructiveCount = allChanges.filter((change) => change.destructive).length;
  const conflictChangeCount = allChanges.filter((change) => change.conflict).length;
  const blockingZones = zones.filter((zone) => zone.conflicts.length > 0 || zone.error !== null);
  const warnings: string[] = [];
  if (destructiveCount > 0) {
    warnings.push(`${destructiveCount} destructive change${destructiveCount === 1 ? "" : "s"} (such as an SSL downgrade, turning Always Use HTTPS off, or removing a rule or skip IP) require${destructiveCount === 1 ? "s" : ""} your confirmation.`);
  }
  if (conflictChangeCount > 0) {
    warnings.push(`${conflictChangeCount} change${conflictChangeCount === 1 ? "" : "s"} update a conflicting or disabled Cloudflare rule in place.`);
  }
  if (blockingZones.length > 0) {
    warnings.push(blockingZones.length === 1
      ? "1 zone has a blocking conflict or read error and will be skipped until it is resolved."
      : `${blockingZones.length} zones have blocking conflicts or read errors and will be skipped until resolved.`);
  }

  const danger = destructiveCount > 0 || conflictChangeCount > 0;
  const noneRead = evaluated.length > 0 && evaluated.every((entry) => entry.error !== null);
  const blocked = kind === "zone" ? actionableZones.length === 0 : noneRead;

  let title: string;
  let text: string;
  let confirmLabel: string;
  if (kind !== "zone" && noneRead) {
    title = "Cloudflare edge defaults cannot be reviewed";
    text = "No zone could be read, so there is nothing to review yet.";
    confirmLabel = "Approve and apply defaults";
  } else if (kind === "approve") {
    title = "Approve Cloudflare edge defaults";
    text = actionableZones.length > 0
      ? `${allChanges.length} change${allChanges.length === 1 ? "" : "s"} will apply across ${actionableZones.length} zone${actionableZones.length === 1 ? "" : "s"} now. Once approved, the zones of new sites get these defaults automatically; destructive changes and rule conflicts will still ask first.`
      : "No zone with a site here needs changes right now. Once approved, the zones of new sites get these defaults automatically; destructive changes and rule conflicts will still ask first.";
    confirmLabel = danger ? "Confirm and approve defaults" : "Approve and apply defaults";
  } else if (kind === "defaults") {
    title = danger ? "Confirm Cloudflare edge default changes" : "Update Cloudflare edge defaults";
    text = actionableZones.length > 0
      ? `${allChanges.length} change${allChanges.length === 1 ? "" : "s"} will apply across ${actionableZones.length} zone${actionableZones.length === 1 ? "" : "s"}, and the zones of new sites will get the updated defaults automatically.`
      : "Save the updated Cloudflare edge defaults for the zones of new sites.";
    confirmLabel = danger ? "Confirm and apply changes" : "Save and apply";
  } else {
    const one = evaluated.length === 1;
    title = `Confirm changes for ${pickedName(evaluated)}`;
    text = blocked
      ? !zones.length ? `${pickedName(evaluated)} ${one ? "is" : "are"} already in sync, so there is nothing left to apply.`
        : `${zones.length === 1 ? `${zones[0]!.zoneName} has` : `${zones.length} zones have`} a blocking conflict or read error that must be resolved in Cloudflare before Firewall can apply defaults.${zones.length < evaluated.length ? " The others are already in sync." : ""}`
      : `Apply ${allChanges.length} change${allChanges.length === 1 ? "" : "s"} to ${one ? pickedName(evaluated) : `${actionableZones.length} zone${actionableZones.length === 1 ? "" : "s"}`}.`;
    confirmLabel = danger ? "Confirm and apply" : "Apply changes";
  }

  if (later > 0 && kind === "zone") {
    text += laterText(evaluated.length, later);
  } else if (later > 0) {
    text += ` Cloudflare's limit allows ${evaluated.length} of your ${evaluated.length + later} zones in one review. The other ${later} are read over ${checksFor(later)} after you confirm: safe changes apply automatically, and destructive changes and conflicts wait for you under Cloudflare zones.`;
  }

  if (wait) text += ` ${wait}, so confirm after that.`;

  const digest = reviewDigest(kind, kind !== "zone", nextDefaults, zones, changeTargets(evaluated));
  const token = randomBytes(16).toString("hex");
  return {
    digest,
    review: {
      token, kind, title, text, confirmLabel, danger, blocked, warnings, zones,
    },
  };
}

// ---------------------------------------------------------------------------
// Public API for Firewall action, repair, newSites, and Setup
// ---------------------------------------------------------------------------

/** Local-only read for Firewall's page load; makes zero Cloudflare calls. */
export function edgePageView(options?: EdgeOptions): EdgePageView {
  const paths = resolvePaths(options);
  const config = readEdgeConfig(options);
  const status = readEdgeStatus(paths);
  const connected = listCloudflareSecrets(cfPathsOf(paths)).length > 0;
  const approved = isApprovedActive(config);
  return {
    connected,
    defaults: config.defaults,
    approved,
    approvedAt: approved ? config.approvedAt : null,
    needsApproval: connected && !approved,
    migrationNote: config.migrationNote,
    checkedAt: status.checkedAt,
    waitUntil: connected ? readCloudflareStatus(cfPathsOf(paths)).backoffUntil : 0,
    zones: connected ? status.zones : [],
    unread: connected ? status.unread ?? 0 : 0,
    log: status.log,
  };
}

/**
 * Reading a zone takes up to four calls, and Cloudflare allows 1,200 in five
 * minutes for all of a user's tokens. Only zones it reads count. This leaves half for DNS and other servers.
 */
export const MAX_ZONES_PER_CHECK = 150;

/**
 * Checks the Cloudflare zones with a site here against Firewall's edge defaults, or
 * with `newOnly` those no check has seen, leaving the others as they are. Past
 * `MAX_ZONES_PER_CHECK` it takes the `dueZones` and keeps the others' status.
 * When approved, automatically applies safe (non-destructive, non-conflicting)
 * changes to new and drifted zones with no per-site review holds. Destructive
 * changes and conflicts are always held as `needs_review` or `conflict`. A new
 * zone waits while any connection cannot be read. While Cloudflare asks this
 * server to wait, nothing changes.
 */
export async function checkCloudflareEdge(
  options: EdgeOptions = {},
  cause = "Manual check",
  newOnly = false,
): Promise<{ notice: string; applied: number; held: number; conflicts: number; errors: number }> {
  const paths = resolvePaths(options);
  const now = options.now ?? Date.now;
  return withEdgeLock(paths, async () => {
    const config = readEdgeConfig(options);
    const status = statusFor(paths, config);
    const secrets = listCloudflareSecrets(cfPathsOf(paths));
    if (!secrets.length) {
      writeEdgeStatus(paths, {
        version: 1,
        checkedAt: null,
        zones: [],
        trackedManagedRules: status.trackedManagedRules,
        leftRules: status.leftRules,
        cleanupKeys: status.cleanupKeys,
        log: status.log,
      });
      return { notice: "Connect Cloudflare first to check zone edge defaults.", applied: 0, held: 0, conflicts: 0, errors: 0 };
    }
    const discovery = await discoverZones(paths, config, options, config.defaults, status);
    const known = new Set(config.knownZones.filter((zoneKey) => !discovery.others.has(zoneKey.slice(zoneKey.indexOf(":") + 1))));
    const last = new Map(status.zones.map((zone) => [zone.zoneKey, zone]));
    const due = dueZones(discovery.zones.filter(({ zoneKey }) => !newOnly || !last.has(zoneKey)), last);
    const evaluated = await readZones(due, discovery.backoff, status, config.defaults, null, { most: MAX_ZONES_PER_CHECK });
    if (!evaluated.length && (due.length > 0 || askedToWait(discovery.backoff))) {
      const { unread } = unreadZones(discovery.zones, [], status.zones);
      if (unread > (status.unread ?? 0)) writeEdgeStatus(paths, { ...status, unread });
      return { notice: `${waitText(discovery.backoff)}. Checks resume after that.`, applied: 0, held: 0, conflicts: 0, errors: 0 };
    }
    const { left, unread: neverRead } = unreadZones(discovery.zones, evaluated, status.zones);

    const approved = isApprovedActive(config);
    const nowIso = new Date(now()).toISOString();
    const newLogs: EdgeLogEntry[] = [];
    let appliedZones = 0;
    const finalEvaluated: EvaluatedZone[] = [];
    const held = new Set<string>();
    const askZones = new Set(config.askZones);
    if (approved) trackBeforeWriting(paths, status, evaluated);

    for (const entry of evaluated) {
      const zoneKey = entry.discovered.zoneKey;
      const isNewZone = !known.has(zoneKey);
      const hasGuarded = entry.changes.some((change) => change.destructive || change.conflict);
      // The connection that could not be read may hold a zone of the same name, which then needs a choice.
      const unsure = isNewZone && discovery.connectionErrors.length > 0 && !config.zoneChoices[entry.discovered.zone.name];
      const { name } = entry.discovered.zone;
      const asks = isNewZone && (config.askZones?.includes(name) || discovery.own.get(name)!.every((domain) => config.askFirst?.includes(domain)));
      if (asks && !discovery.noSites) askZones.add(name);
      if (asks && approved && !entry.error && entry.changes.length > 0) held.add(zoneKey);
      if (unsure || asks) {
        finalEvaluated.push(entry);
      } else if (approved && !entry.error && entry.conflicts.length === 0 && entry.changes.length > 0 && !hasGuarded) {
        if (askedToWait(discovery.backoff)) {
          finalEvaluated.push({ ...entry, unwritten: true });
          continue;
        }
        const applied = await applyZoneChanges(
          entry,
          config.defaults,
          // One an earlier run listed or left unread is not new, only not matched yet.
          isNewZone && !last.has(zoneKey) && !status.unread ? "New zone" : cause,
          nowIso,
        );
        newLogs.push(...applied.logged);
        const finished = !applied.error && !applied.stopped;
        if (finished && applied.logged.length > 0) appliedZones++;
        if (finished) known.add(zoneKey);
        finalEvaluated.push(applied.evaluated);
      } else {
        if (approved && !entry.error && entry.conflicts.length === 0 && entry.changes.length === 0) {
          known.add(zoneKey);
        }
        finalEvaluated.push(entry);
      }
    }

    await mergeRefusedPermissions(paths, discovery, status, nowIso, finalEvaluated, !newOnly);

    const seen = new Set(status.zones.map((zone) => zone.zoneName));
    const checked = [
      ...statusesOf(status.zones, finalEvaluated, approved, nowIso)
        .map((zone) => held.has(zone.zoneKey) && zone.status === "pending" ? { ...zone, status: "needs_review" as const } : zone),
      ...discovery.ambiguous.filter(({ zoneName }) => !newOnly || !seen.has(zoneName)).map(ambiguousStatusOf),
    ];
    const settled = new Set(checked.map((zone) => zone.zoneName));
    const otherNames = new Set(discovery.others.values());
    const kept = newOnly
      ? status.zones.filter((zone) => !settled.has(zone.zoneName) && !otherNames.has(zone.zoneName))
      : [...left, ...unaskedZones(status.zones, discovery, [...checked, ...left])];
    const zoneStatuses = [...checked, ...kept].sort((a, b) => compareAscii(a.zoneName, b.zoneName));

    const nextKnown = [...known].sort();
    if (nextKnown.join(",") !== config.knownZones.join(",") || askZones.size !== (config.askZones?.length ?? 0)) {
      writeEdgeConfig(paths, { ...config, knownZones: nextKnown, ...(askZones.size ? { askZones: [...askZones].sort() } : {}) });
    }
    writeEdgeStatus(paths, {
      version: 1,
      checkedAt: newOnly ? status.checkedAt : nowIso,
      zones: zoneStatuses,
      unread: neverRead,
      ...rulesAfter(status, discovery, finalEvaluated, config.knownZones),
      refusedAt: status.refusedAt,
      log: [...newLogs.reverse(), ...status.log].slice(0, MAX_LOG_ENTRIES),
    });

    const told = newOnly ? checked : zoneStatuses;
    const failedUnread = left.filter((zone) => zone.status === "error").length;
    const waiting = told.filter((zone) => zone.status === "needs_review").length;
    const conflicts = told.filter((zone) => zone.status === "conflict").length;
    const errors = finalEvaluated.filter((entry) => entry.error).length + (newOnly ? 0 : failedUnread) + discovery.connectionErrors.length;
    const synced = told.filter((zone) => zone.status === "synced").length;

    const parts: string[] = [];
    if (appliedZones > 0) parts.push(`applied approved defaults to ${appliedZones} zone${appliedZones === 1 ? "" : "s"}`);
    if (synced > 0 && appliedZones === 0) parts.push(`${synced} zone${synced === 1 ? "" : "s"} in sync`);
    if (!approved && told.some((zone) => zone.status === "pending")) {
      const pending = told.filter((zone) => zone.status === "pending").length;
      parts.push(`${pending} zone${pending === 1 ? "" : "s"} ready for approval`);
    }
    if (waiting > 0) parts.push(`${waiting} zone${waiting === 1 ? "" : "s"} need${waiting === 1 ? "s" : ""} confirmation review`);
    if (conflicts > 0) parts.push(`${conflicts} zone${conflicts === 1 ? "" : "s"} have rule conflicts`);
    if (errors > 0) parts.push(`${errors} error${errors === 1 ? "" : "s"}`);
    const unread = discovery.zones.length - evaluated.length + finalEvaluated.filter((entry) => entry.unwritten && !entry.error).length;
    if (unread > 0 && !newOnly) parts.push(`${unread} of ${discovery.zones.length} zones left for the next check, to stay under Cloudflare's limit`);
    const summary = parts.length ? `${parts[0]![0]!.toUpperCase()}${parts[0]!.slice(1)}${parts.length > 1 ? `; ${parts.slice(1).join("; ")}` : ""}.` : "No Cloudflare zone holds a site on this server.";
    return { notice: summary, applied: appliedZones, held: waiting, conflicts, errors };
  });
}

/** Whether there is anything to reconcile, without asking Cloudflare. */
export function cloudflareEdgeActive(options: EdgeOptions = {}): boolean {
  const paths = resolvePaths(options);
  return existsSync(filesOf(paths).config) && isApprovedActive(readEdgeConfig(options)) && listCloudflareSecrets(cfPathsOf(paths)).length > 0;
}

/**
 * Background reconciliation run by the pass repair queues and the new-site hook.
 * Returns immediately with zero API calls when unapproved or no Cloudflare
 * connection exists.
 */
export async function reconcileCloudflareEdge(options: EdgeOptions = {}, newOnly = false): Promise<string | null> {
  if (!cloudflareEdgeActive(options)) return null;
  const result = await checkCloudflareEdge(options, newOnly ? "New zone" : "Scheduled check", newOnly);
  if (result.applied > 0 || result.held > 0 || result.conflicts > 0) {
    return `Cloudflare edge: ${result.notice}`;
  }
  return null;
}

/** Saves draft defaults, pauses automatic defaults, or prepares an approve-once / update review. */
export async function saveCloudflareEdge(body: Record<string, unknown>, options: EdgeOptions = {}): Promise<EdgeReply> {
  const paths = resolvePaths(options);
  const now = options.now ?? Date.now;
  return withEdgeLock(paths, async () => {
    const config = readEdgeConfig(options);
    const status = statusFor(paths, config);

    if (body.pause === true) {
      clearPending(paths);
      // A draft saved while paused no longer says what was on.
      if (isApprovedActive(config)) rememberTurnedOff(paths, status, config, EMPTY_EDGE_DEFAULTS);
      writeEdgeConfig(paths, { ...config, approved: false, approvedAt: null, approvedDigest: null });
      return { notice: "Automatic Cloudflare edge defaults paused. Existing zones are unchanged." };
    }

    const nextDefaults = parseEdgeDefaults(body.defaults ?? config.defaults);
    const approveRequested = body.approve === true;
    const currentlyApproved = isApprovedActive(config);

    if (!currentlyApproved && !approveRequested) {
      clearPending(paths);
      if (edgeDefaultsDigest(config.defaults) !== edgeDefaultsDigest(nextDefaults)) {
        writeEdgeStatus(paths, { ...status, zones: status.zones.map(notCompared) });
      }
      writeEdgeConfig(paths, { ...config, defaults: nextDefaults, approved: false, approvedAt: null, approvedDigest: null });
      return { notice: "Cloudflare edge draft saved. Review and approve defaults when ready." };
    }

    if (listCloudflareSecrets(cfPathsOf(paths)).length === 0) {
      failAction("Connect Cloudflare first before approving edge defaults");
    }

    const discovery = await discoverZones(paths, config, options, nextDefaults, status);
    refuseWhileWaiting(discovery.backoff);
    requireReadableConnections(discovery, !currentlyApproved);
    const scope = reviewZones(readableZones(discovery.zones), status, nextDefaults, config.defaults);
    const evaluated = await readZones(scope, discovery.backoff, status, nextDefaults, config.defaults, { decision: true });
    if (scope.length > 0 && !evaluated.length) refuseWaiting(discovery.backoff);
    const later = discovery.zones.length - evaluated.length;
    const nowIso = new Date(now()).toISOString();
    await mergeRefusedPermissions(paths, discovery, status, nowIso, evaluated, true);

    const hasAnyChangeOrConflict = evaluated.some((entry) => entry.changes.length > 0 || entry.conflicts.length > 0 || entry.error !== null)
      || discovery.ambiguous.length > 0 || later > 0;

    // When approving or updating defaults with zero zone changes and zero conflicts, approve directly.
    if (!hasAnyChangeOrConflict) {
      refuseLoweringWithoutStepUp(config, nextDefaults, evaluated, options);
      clearPending(paths);
      rememberTurnedOff(paths, status, config, nextDefaults, discovery);
      const knownZones = [...new Set([...config.knownZones, ...evaluated.map((entry) => entry.discovered.zoneKey)])].sort();
      writeEdgeConfig(paths, {
        ...config,
        defaults: nextDefaults,
        approved: true,
        approvedAt: nowIso,
        approvedDigest: edgeDefaultsDigest(nextDefaults),
        knownZones,
        migrationNote: null,
        ...asksAfter(config, discovery, reviewedZones(discovery, evaluated)),
      });
      const checked = statusesOf(status.zones, evaluated, true, nowIso);
      writeEdgeStatus(paths, {
        version: 1,
        checkedAt: nowIso,
        refusedAt: status.refusedAt,
        zones: [...checked, ...unaskedZones(status.zones, discovery, checked)].sort((a, b) => compareAscii(a.zoneName, b.zoneName)),
        ...rulesAfter(status, discovery, evaluated, config.knownZones),
        log: status.log,
      });
      return {
        notice: !currentlyApproved
          ? "Cloudflare edge defaults approved. Every zone with a site here already matches; the zones of new sites will get them automatically."
          : "Cloudflare edge defaults saved. Every zone with a site here already matches.",
      };
    }

    const kind: EdgePendingReview["kind"] = !currentlyApproved ? "approve" : "defaults";
    const { review, digest } = buildReview(kind, nextDefaults, evaluated, discovery.ambiguous, { later, wait: waitBeforeConfirming(discovery, evaluated) });
    writePending(paths, {
      version: 1,
      token: review.token,
      digest,
      configHash: configHashOf(config),
      kind,
      nextDefaults,
      approve: true,
      zoneKeys: evaluated.map((entry) => entry.discovered.zoneKey),
      reviewed: reviewedZones(discovery, evaluated),
      expiresAt: reviewExpiry(discovery.backoff, now()),
    });
    return { review };
  });
}

/** Prepares one confirmation for the held or pending zones an operator picked. */
export async function reviewCloudflareEdgeZones(zoneKeys: unknown, options: EdgeOptions = {}): Promise<EdgeReply> {
  if (!Array.isArray(zoneKeys) || !zoneKeys.length || !zoneKeys.every((key) => typeof key === "string" && key.includes(":"))) {
    failAction("zoneKeys must name the zones to review");
  }
  const paths = resolvePaths(options);
  const now = options.now ?? Date.now;
  return withEdgeLock(paths, async () => {
    const config = readEdgeConfig(options);
    if (!isApprovedActive(config)) {
      failAction("Approve Cloudflare edge defaults first before reviewing zones");
    }
    const status = statusFor(paths, config);
    const discovery = await discoverZones(paths, config, options, config.defaults, status);
    refuseWhileWaiting(discovery.backoff);
    const targets = discovery.zones.filter((entry) => zoneKeys.includes(entry.zoneKey));
    if (!targets.length) failAction(GONE_ZONES);

    const scope = targets.length > 1 ? reviewZones(readableZones(targets), status, config.defaults, config.defaults) : targets;
    const evaluated = await readZones(scope, discovery.backoff, status, config.defaults, null, { decision: true });
    if (!evaluated.length) refuseWaiting(discovery.backoff);
    const later = targets.length - evaluated.length;
    const nowIso = new Date(now()).toISOString();
    await mergeRefusedPermissions(paths, discovery, status, nowIso, evaluated, false);

    if (evaluated.every((entry) => !entry.error && !entry.conflicts.length && !entry.changes.length)) {
      writeEdgeStatus(paths, {
        ...status,
        checkedAt: nowIso,
        zones: withStatuses(status.zones, evaluated.map((entry) => zoneStatusOf(entry, true, nowIso))),
        trackedManagedRules: updateTrackedManagedRules(status, evaluated),
      });
      return { notice: `${pickedName(evaluated)} ${evaluated.length === 1 ? "is" : "are"} already in sync.${laterText(evaluated.length, later)}` };
    }

    const { review, digest } = buildReview("zone", config.defaults, evaluated, [], { later, wait: waitBeforeConfirming(discovery, evaluated) });
    writePending(paths, {
      version: 1,
      token: review.token,
      digest,
      configHash: configHashOf(config),
      kind: "zone",
      nextDefaults: config.defaults,
      approve: true,
      zoneKeys: evaluated.map((entry) => entry.discovered.zoneKey),
      expiresAt: reviewExpiry(discovery.backoff, now()),
    });
    return { review };
  });
}

/**
 * Confirms a pending review token after re-verifying live Cloudflare state and
 * digest. A refusal says `reviewEnded` once that review can no longer be
 * confirmed; without it, as during a wait, the page keeps it open.
 */
export async function confirmCloudflareEdge(token: string, options: EdgeOptions = {}): Promise<EdgeReply> {
  if (typeof token !== "string" || !/^[a-f0-9]{32}$/.test(token)) failAction("the review token is invalid", { reviewEnded: true });
  const paths = resolvePaths(options);
  return withEdgeLock(paths, async () => {
    try {
      return await confirmReview(paths, token, options);
    } catch (error) {
      if (!(error instanceof ActionFailure) || readPending(paths)?.token === token) throw error;
      throw new ActionFailure(error.message, { ...(error.data as object | undefined), reviewEnded: true });
    }
  });
}

/** Runs under the edge lock. */
async function confirmReview(paths: EdgePaths, token: string, options: EdgeOptions): Promise<EdgeReply> {
  const now = options.now ?? Date.now;
  const pending = readPending(paths);
  if (!pending) failAction("No pending Cloudflare edge review was found; review again");
  const a = Buffer.from(pending.token, "utf8");
  const b = Buffer.from(token, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) failAction("That review is no longer current; review again");
  /** Keeps the review for after the wait. */
  const refuseForNow = (wait: Backoff): never => {
    writePending(paths, { ...pending, expiresAt: Math.max(pending.expiresAt, reviewExpiry(wait, now())) });
    return refuseWaiting(wait);
  };
  if (now() > pending.expiresAt) {
    const wait = sharedBackoff(cfPathsOf(paths));
    // Its time may have ended during the wait, which lasts minutes, but not long before it.
    if (askedToWait(wait) && now() <= pending.expiresAt + REVIEW_TTL_MS) refuseForNow(wait);
    clearPending(paths);
    failAction("That review expired; review again to see fresh changes");
  }

  const config = readEdgeConfig(options);
  if (configHashOf(config) !== pending.configHash) {
    clearPending(paths);
    failAction("Cloudflare edge settings changed since this review was prepared; review again");
  }
  if (pending.kind === "zone" && !isApprovedActive(config)) {
    clearPending(paths);
    failAction("Approve Cloudflare edge defaults first before applying changes to zones");
  }
  if (listCloudflareSecrets(cfPathsOf(paths)).length === 0) {
    failAction("Connect Cloudflare first before applying edge changes");
  }

  const status = statusFor(paths, config);
  const discovery = await discoverZones(paths, config, options, pending.nextDefaults, status);
  if (askedToWait(discovery.backoff)) refuseForNow(discovery.backoff);
  if (pending.kind !== "zone") requireReadableConnections(discovery, pending.kind === "approve");
  const scopeKeys = pending.zoneKeys ?? (pending.kind === "zone" ? [] : undefined);
  const scopedZones = scopeKeys ? discovery.zones.filter((entry) => scopeKeys.includes(entry.zoneKey)) : discovery.zones;
  const later = pending.kind === "zone" ? 0 : discovery.zones.length - scopedZones.length;
  if (pending.kind === "zone" && scopedZones.length === 0) {
    clearPending(paths);
    failAction(GONE_ZONES);
  }
  // Approving needs at least one zone read, unless there are none.
  if (scopedZones.length === 0 && later > 0) {
    clearPending(paths);
    failAction("None of the zones in this review can be reached any more; review again");
  }

  const prevDefaults = pending.kind === "zone" ? null : config.defaults;
  const evaluated = await readZones(scopedZones, discovery.backoff, status, pending.nextDefaults, prevDefaults, { decision: true });
  if (evaluated.length < scopedZones.length) refuseForNow(discovery.backoff);

  const fresh = buildReview(
    pending.kind,
    pending.nextDefaults,
    evaluated,
    pending.kind === "zone" ? [] : discovery.ambiguous,
    { later, wait: waitBeforeConfirming(discovery, evaluated) },
  );
  if (fresh.digest !== pending.digest) {
    writePending(paths, { ...pending, ...(pending.kind === "zone" ? { zoneKeys: evaluated.map(({ discovered }) => discovered.zoneKey) } : {}), reviewed: reviewedZones(discovery, evaluated), token: fresh.review.token, digest: fresh.digest, expiresAt: reviewExpiry(discovery.backoff, now()) });
    return { review: fresh.review };
  }
  if (fresh.review.blocked) {
    failAction(pending.kind === "zone" ? "Resolve the conflicting rules in Cloudflare before applying" : "No Cloudflare zone could be read; try again once they can");
  }
  refuseLoweringWithoutStepUp(config, pending.nextDefaults, evaluated, options);

  const nowIso = new Date(now()).toISOString();
  const cause = pending.kind === "approve" ? "Approved defaults"
    : pending.kind === "defaults" ? "Updated defaults"
      : "Confirmed review";
  const newLogs: EdgeLogEntry[] = [];
  const known = new Set(config.knownZones);
  const afterEvaluated: EvaluatedZone[] = [];
  let appliedZones = 0;
  let failedZones = 0;
  let firstFailure: string | null = null;
  let waitingZones = 0;
  let heldZones = 0;
  const countWaiting = ({ changes }: EvaluatedZone) => {
    if (changes.some((change) => change.destructive || change.conflict)) heldZones++;
    else waitingZones++;
  };

  trackBeforeWriting(paths, status, evaluated);
  for (const entry of evaluated) {
    if (entry.error || entry.conflicts.length > 0 || entry.changes.length === 0) {
      if (!entry.error && entry.conflicts.length === 0) known.add(entry.discovered.zoneKey);
      afterEvaluated.push(entry);
      continue;
    }
    if (askedToWait(discovery.backoff)) {
      countWaiting(entry);
      afterEvaluated.push({ ...entry, unwritten: true });
      continue;
    }
    const result = await applyZoneChanges(entry, pending.nextDefaults, cause, nowIso);
    if (pending.kind === "zone" && result.stopped && !failedZones && !newLogs.length && !result.logged.length) refuseForNow(discovery.backoff);
    newLogs.push(...result.logged);
    if (result.error) {
      failedZones++;
      firstFailure ??= `${entry.discovered.zone.name}: ${result.error}`;
    }
    else if (result.stopped) countWaiting(result.evaluated);
    else {
      if (result.logged.length > 0) appliedZones++;
      known.add(entry.discovered.zoneKey);
    }
    afterEvaluated.push(result.evaluated);
  }

  await mergeRefusedPermissions(paths, discovery, status, nowIso, afterEvaluated, pending.kind !== "zone");
  clearPending(paths);

  const approveNow = pending.kind === "zone" ? isApprovedActive(config) : true;
  const nextConfig: EdgeConfig = pending.kind === "zone"
    ? {
      ...config,
      knownZones: [...known].sort(),
      // One whose write failed, or whose guarded changes were not written, is asked about again.
      ...asksAfter(config, discovery, afterEvaluated.filter(({ error, conflicts, changes }) =>
        error === null && !conflicts.length && !changes.some(({ destructive, conflict }) => destructive || conflict)).map(({ discovered }) => discovered.zone.name)),
    }
    : {
      ...config,
      defaults: pending.nextDefaults,
      approved: true,
      approvedAt: nowIso,
      approvedDigest: edgeDefaultsDigest(pending.nextDefaults),
      knownZones: [...known].sort(),
      migrationNote: null,
      ...asksAfter(config, discovery, pending.reviewed ?? []),
    };
  if (pending.kind !== "zone") rememberTurnedOff(paths, status, config, pending.nextDefaults, discovery);
  writeEdgeConfig(paths, nextConfig);

  const updated = statusesOf(status.zones, afterEvaluated, approveNow, nowIso);
  const { left, unread } = unreadZones(discovery.zones, afterEvaluated, status.zones);
  const compared = edgeDefaultsDigest(config.defaults) === edgeDefaultsDigest(pending.nextDefaults);
  const carried = compared ? left : left.map(notCompared);
  const settled = [...updated, ...carried, ...discovery.ambiguous.map(ambiguousStatusOf)];
  const nextZoneStatuses = pending.kind === "zone"
    ? withStatuses(status.zones, updated)
    : [...settled, ...unaskedZones(status.zones, discovery, settled)].sort((a, b) => compareAscii(a.zoneName, b.zoneName));

  writeEdgeStatus(paths, {
    version: 1,
    checkedAt: nowIso,
    refusedAt: status.refusedAt,
    zones: nextZoneStatuses,
    unread: pending.kind === "zone" ? status.unread : unread,
    ...rulesAfter(status, discovery, afterEvaluated, config.knownZones),
    log: [...newLogs.reverse(), ...status.log].slice(0, MAX_LOG_ENTRIES),
  });

  const suffix = failedZones > 0 ? ` ${failedZones} zone${failedZones === 1 ? "" : "s"} had errors.` : "";
  const unwritten = [
    ...(waitingZones > 0 ? [`${waitingZones} zone${waitingZones === 1 ? " is" : "s are"} left for the next check`] : []),
    ...(heldZones > 0 ? [`${heldZones} zone${heldZones === 1 ? " needs" : "s need"} confirming again under Cloudflare zones`] : []),
  ];
  const waiting = unwritten.length ? ` ${waitText(discovery.backoff)}; ${unwritten.join(" and ")}.` : "";
  if (pending.kind === "zone" && afterEvaluated.length > 1) {
    const written = new Set(newLogs.map(({ zone }) => zone)).size;
    if (!written && firstFailure) failAction(`Could not apply changes to ${firstFailure}${failedZones > 1 ? ` (and ${failedZones - 1} more)` : ""}.${waiting}`);
    return { notice: `Applied ${newLogs.length} change${newLogs.length === 1 ? "" : "s"} to ${written} zone${written === 1 ? "" : "s"}.${waiting}${suffix}` };
  }
  if (pending.kind === "zone") {
    const name = afterEvaluated[0]!.discovered.zone.name;
    if (failedZones > 0) failAction(`Could not apply changes to ${name}: ${afterEvaluated[0]!.error}`);
    const rest = heldZones ? ` ${waitText(discovery.backoff)}; review the zone again after that for the rest.`
      : waitingZones ? ` ${waitText(discovery.backoff)}; the next check applies the rest.` : "";
    return { notice: `Applied ${newLogs.length} change${newLogs.length === 1 ? "" : "s"} to ${name}.${rest}` };
  }
  const lead = pending.kind === "approve"
    ? "Cloudflare edge defaults approved."
    : "Cloudflare edge defaults updated.";
  const appliedText = appliedZones > 0
    ? ` Applied changes to ${appliedZones} zone${appliedZones === 1 ? "" : "s"}; the zones of new sites will get these defaults automatically.`
    : " The zones of new sites will get these defaults automatically.";
  const rest = later > 0 ? ` The other ${later} zone${later === 1 ? " is" : "s are"} read over ${checksFor(later)}.` : "";
  return { notice: `${lead}${appliedText}${rest}${waiting}${suffix}` };
}

/** Picks which Cloudflare connection/zone manages an ambiguous zone name. */
export async function chooseCloudflareEdgeZone(
  body: Record<string, unknown>,
  options: EdgeOptions = {},
): Promise<EdgeReply> {
  const zone = typeof body.zone === "string" ? body.zone.trim().toLowerCase() : "";
  if (!dnsName(zone)) failAction("zone must be a valid domain name");
  const connId = connectionId(body.connectionId);
  const zId = cloudflareId(body.zoneId, "the zone identifier");
  const paths = resolvePaths(options);
  await withEdgeLock(paths, async () => {
    const config = readEdgeConfig(options);
    writeEdgeConfig(paths, {
      ...config,
      zoneChoices: { ...config.zoneChoices, [zone]: { connectionId: connId, zoneId: zId } },
    });
  });
  const checked = await checkCloudflareEdge(options, "Manual check");
  return { notice: `Selected connection for ${zone}. ${checked.notice}` };
}

// ---------------------------------------------------------------------------
// Setup checklist & Action needed (strictly local reads, zero network calls)
// ---------------------------------------------------------------------------

export const NOT_BEHIND_CLOUDFLARE = "Only for sites behind Cloudflare, which is not connected";

export function edgeSetupCheck(options?: EdgeOptions): SetupCheck {
  const paths = resolvePaths(options);
  const connected = listCloudflareSecrets(cfPathsOf(paths)).length > 0;
  if (!connected) return { state: "na", reason: NOT_BEHIND_CLOUDFLARE };
  const config = readEdgeConfig(options);
  if (isApprovedActive(config)) {
    return { state: "done", reason: describeEdgeDefaults(config.defaults) };
  }
  return { state: "todo", reason: "Review and approve Cloudflare edge defaults once, for the zones of your sites" };
}

export function edgeActionNeeded(options?: EdgeOptions): ActionNeeded[] {
  const paths = resolvePaths(options);
  const store = readCloudflareStore(cfPathsOf(paths));
  const secrets = listCloudflareSecrets(cfPathsOf(paths));
  if (!secrets.length) return [];
  const config = readEdgeConfig(options);
  const status = readEdgeStatus(paths);
  const items: ActionNeeded[] = [];

  if (config.migrationNote) {
    items.push({
      title: "Cloudflare edge defaults need approval",
      reason: "They moved here from your DNS profiles. Your zones keep what they have until you approve these for all your sites",
      href: "/addons/firewall/#fw-edge-card",
    });
  }

  if (isApprovedActive(config)) {
    for (const connection of store.connections) {
      if (!store.tokens[connection.id]) continue;
      const report = store.reports.find((entry) => entry.id === connection.id);
      if (!report?.active && !report?.token?.readable) continue;
      const zones = status.zones.filter((zone) => zone.connectionId === connection.id);
      if (status.checkedAt && !zones.length) continue;
      const needs = { ...config.defaults, cleanup: pendingRuleCleanup(config.defaults, status.trackedManagedRules ?? {}, status.cleanupKeys) };
      const missing = connectionPermissions(report, needs, {
        includeDns: false,
        includeEdge: true,
        requirePanelGate: false,
      }).missing.filter((label) => {
        // One missing only on zones without a site here is not needed.
        const name = (Object.keys(PERMISSIONS) as PermissionName[]).find((key) => PERMISSIONS[key].label === label);
        return !name || !zones.length || report.refused?.includes(label)
          || !zones.every((zone) => zone.accountId && tokenHoldsPermissions(report.token, { id: zone.zoneId, accountId: zone.accountId }, [name]));
      });
      if (!missing.length) continue;
      items.push({
        title: missing.length > 1 ? "Cloudflare token needs edge permissions" : "Cloudflare token needs an edge permission",
        reason: `${connection.label}'s token lacks ${missing.join(", ")}, which Firewall's Cloudflare edge defaults need; add ${missing.length > 1 ? "them" : "it"} to the token in Cloudflare`,
        href: "/addons/firewall/#fw-cf-card",
      });
    }
  }

  const guarded = isApprovedActive(config) ? status.zones.filter((zone) => zone.status === "needs_review" || zone.status === "conflict") : [];
  if (guarded.length > 0) {
    const names = guarded.slice(0, 3).map((zone) => zone.zoneName).join(", ");
    const more = guarded.length > 3 ? ` and ${guarded.length - 3} more` : "";
    items.push({
      title: "Cloudflare edge changes need review",
      reason: `${names}${more} ${guarded.length === 1 ? "has" : "have"} edge changes or rule conflicts waiting for confirmation`,
      href: "/addons/firewall/#fw-edge-zones-card",
    });
  }

  return items;
}
