/**
 * Shared root-owned Cloudflare API connection store under
 * `/var/lib/clp-addons/cloudflare/`. DNS, Redirects and Firewall read and
 * manage the same connections here so none requires enabling the others, and
 * one token can serve all three without duplicate copies on disk.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { failAction } from "../action";
import { connectionId, secretText } from "../dns-name";
import { errorMessage } from "../errors";
import { withFileLock } from "../file-lock";
import { log } from "../log";
import { createFileRollback, parseJsonObject, restoreFile, snapshotFile, type SavedFile } from "../migration";
import { addonConfigFile, addonStateDir, CLOUDFLARE_STATE_DIR, LOCK_DIR, ROOT_UID } from "../paths";
import { type ApiFetch, type Backoff, isTransient, ProviderError, redact } from "../provider-http";
import { readState, writeState } from "../root-state";
import { oneLine } from "../validate";
import {
  accessView, grants, readAccess, selfReadPermission, targetFor, uncertain, type AccessView, type Reached, type TokenAccess,
} from "./access";
import { CloudflareApi, UnreadableToken, type CfAccount, type CfZone, type Verified } from "./api";
import { DEFAULT_EDGE_DEFAULTS, edgeDefaultsDigest, EMPTY_EDGE_DEFAULTS, parseEdgeDefaults, pendingRuleCleanup } from "./edge";
import {
  PERMISSIONS, TOKEN_SCOPES, type EdgePermissionNeeds, type PermissionName, type PermissionScopeOptions, type PermissionScopes, type TokenScope,
} from "./tokens";

export const MAX_CLOUDFLARE_CONNECTIONS = 12;
const LABEL_MAX = 40;
/**
 * Saving and checking wait this long for another change, then give Cloudflare
 * VERIFY_MS to answer, which together fit the manager's CLOUDFLARE_ACTION_MS.
 */
export const LOCK_WAIT_S = 30;
export const VERIFY_MS = 75_000;
export const CLOUDFLARE_ACTION_MS = 120_000;
const BUSY = "another Cloudflare connection change is running";
export const INACTIVE_ZONES = new Set(["moved", "deleted", "deactivated"]);

export function zoneMapKey(connectionId: string, zoneId: string): string {
  return `${connectionId}:${zoneId}`;
}

export function jsonHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value) ?? "null").digest("hex");
}

export interface PlanChange {
  action: "create" | "update" | "delete" | "note";
  subject: string;
  detail: string;
  before?: string;
  /** What gets worse, shown before anything is written. */
  warning?: string;
  /** Waits for an administrator: a new site's change beyond pointing its own names here, or a provider transition hold. */
  waits?: true;
}

export interface PlanLogEntry {
  at: string;
  /** The sites the write was for; empty for a zone-wide one. */
  sites: string[];
  zone: string;
  action: "create" | "update" | "delete";
  subject: string;
  detail: string;
  before?: string;
}

export interface PlanReview<TPlan> {
  token: string;
  title: string;
  text: string;
  sites: TPlan[];
  /** Planning found problems, so there is nothing that can be confirmed yet. */
  blocked: boolean;
  confirmLabel: string;
  danger: boolean;
}

/** Shared root-owned JSON file accessors for DNS and Redirects state directories. */
export class JsonStateDir<TPending, TLog> {
  constructor(
    protected readonly stateDir: string,
    protected readonly rootUid: number,
    private readonly maxLog: number,
  ) {}

  protected path(name: string): string {
    return `${this.stateDir}/${name}.json`;
  }

  protected read<T>(name: string, fallback: () => T): T {
    return readState<T>(this.path(name), this.rootUid, fallback);
  }

  protected write(name: string, value: unknown): void {
    writeState(this.path(name), value, this.rootUid);
  }

  pending(): TPending | null {
    return this.read<TPending | null>("pending", () => null);
  }

  savePending(pending: TPending | null): void {
    this.write("pending", pending);
  }

  log(): TLog[] {
    return this.read<TLog[]>("log", () => []);
  }

  appendLog(lines: TLog[]): void {
    if (!lines.length) return;
    this.write("log", [...lines.reverse(), ...this.log()].slice(0, this.maxLog));
  }
}

export function sameIdList(prev: readonly string[] | undefined, current: readonly string[]): boolean {
  return prev !== undefined && prev.length === current.length && prev.every((id, index) => id === current[index]);
}

/** Runs locked provider work, redacting secrets from any thrown error and flushing logs/backoff in finally. */
export function withRedactedActionLock<T>(
  options: {
    lockFile: string;
    wait: number;
    busyMessage: string;
    secrets: () => string[];
    after: () => Promise<void> | void;
  },
  work: () => Promise<T>,
): Promise<T> {
  return withFileLock(options.lockFile, options.wait, options.busyMessage, async () => {
    let failed = false;
    try {
      return await work();
    } catch (error) {
      failed = true;
      if (!(error instanceof Error)) throw error;
      // Redaction is best effort: state that cannot be read now must not
      // replace the failure the operator needs to see.
      let secretValues: string[];
      try { secretValues = options.secrets(); } catch { throw error; }
      const message = redact(error.message, secretValues);
      if (message === error.message) throw error;
      failAction(message);
    } finally {
      try {
        await options.after();
      } catch (afterError) {
        if (!failed) throw afterError;
      }
    }
  });
}

export function cloudflarePathsFor(
  paths: { stateDir: string; lockFile: string; rootUid: number; cloudflareDir?: string; cloudflareLockFile?: string },
  defaultStateDir: string,
): CloudflareStorePaths {
  const customState = paths.stateDir !== defaultStateDir;
  return {
    stateDir: paths.cloudflareDir ?? (customState ? `${paths.stateDir}/cloudflare` : CLOUDFLARE_STATE_DIR),
    lockFile: paths.cloudflareLockFile ?? (customState ? `${paths.lockFile}.cloudflare` : `${LOCK_DIR}/cloudflare.lock`),
    rootUid: paths.rootUid,
  };
}

/** Validates an incoming confirmation token against a stored pending review and current policy hash. */
export function requirePendingReview<P extends { token: string; expiresAt: number; base: string }>(
  pending: P | null,
  token: unknown,
  currentPolicy: unknown,
  now: number,
): P {
  if (!pending || typeof token !== "string" || !token || pending.token !== token || pending.expiresAt < now) {
    failAction("This review has expired; make the change again to see a fresh plan");
  }
  if (pending.base !== jsonHash(currentPolicy)) {
    failAction("The settings changed after this review; make the change again to see a fresh plan");
  }
  return pending;
}

/** Whether a readable token holds every listed permission on `zone`; null when unknown or uncertain. */
export function tokenHoldsPermissions(
  token: TokenAccess | undefined,
  zone: { id: string; accountId: string },
  permissions: readonly PermissionName[],
): boolean | null {
  if (!token?.readable) return null;
  let known = true;
  for (const name of permissions) {
    const permission = PERMISSIONS[name];
    const held = grants(token.grants, permission, targetFor(permission, zone, token));
    if (uncertain(token.grants, permission, held ? "yes" : "no")) known = false;
    else if (!held) return false;
  }
  return known ? true : null;
}

export type ZoneMatchResult<R> =
  | { kind: "none" }
  | { kind: "zone"; ref: R }
  | { kind: "choose"; candidates: R[]; name: string; lost?: boolean };

/** Indexes active zones by name for O(labels) suffix lookup in `resolveZoneMatch`. */
export function indexActiveZones<R extends { zone: { name: string; status: string } }>(refs: readonly R[]): Map<string, R[]> {
  const byName = new Map<string, R[]>();
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i]!;
    if (INACTIVE_ZONES.has(ref.zone.status)) continue;
    let list = byName.get(ref.zone.name);
    if (!list) {
      list = [];
      byName.set(ref.zone.name, list);
    }
    list.push(ref);
  }
  return byName;
}

/**
 * Resolves `domain` to the longest active matching zone across connections,
 * honoring saved `zoneChoices`, same-zone fallback, and caller preference.
 */
export function resolveZoneMatch<R extends { connectionId: string; zone: { id: string; name: string; status: string } }>(
  domain: string,
  activeByName: ReadonlyMap<string, R[]>,
  zoneChoices: Record<string, { connectionId: string; zoneId: string }>,
  options: {
    prefer: (candidates: R[]) => R;
    sameZoneFilter?: (ref: R) => boolean;
    identityKey: (ref: R) => string;
  },
): ZoneMatchResult<R> {
  let candidates: R[] | undefined;
  for (let cur = domain;;) {
    const hit = activeByName.get(cur);
    if (hit) {
      candidates = hit;
      break;
    }
    const dot = cur.indexOf(".");
    if (dot < 0) break;
    cur = cur.slice(dot + 1);
  }
  if (!candidates || !candidates.length) return { kind: "none" };
  const name = candidates[0]!.zone.name;
  const choice = zoneChoices[name];
  const chosen = choice && candidates.find((ref) => ref.connectionId === choice.connectionId && ref.zone.id === choice.zoneId);
  if (chosen) return { kind: "zone", ref: chosen };
  const sameZone = choice
    ? candidates.filter((ref) => ref.zone.id === choice.zoneId && (!options.sameZoneFilter || options.sameZoneFilter(ref)))
    : [];
  if (sameZone.length) return { kind: "zone", ref: options.prefer(sameZone) };
  // The chosen zone is out of reach, and what is left is a zone the operator did not pick.
  if (choice) return { kind: "choose", candidates, name, lost: true };
  if (new Set(candidates.map(options.identityKey)).size === 1) return { kind: "zone", ref: options.prefer(candidates) };
  return { kind: "choose", candidates, name };
}

export interface CloudflareConnection {
  id: string;
  label: string;
}

export interface CloudflareConnectionReport {
  id: string;
  label: string;
  active: boolean;
  status: string;
  accounts: CfAccount[];
  zones: number;
  zoneNames?: string[];
  error: string | null;
  token?: TokenAccess;
  refused?: string[];
  /** Permissions the pass saw work, never stored: a full pass clears earlier refusals of these only. */
  allowed?: string[];
  /** The connection could not be asked, so its last read stands; never stored. */
  transient?: true;
}

export interface CloudflareConnectionView {
  id: string;
  label: string;
  active: boolean;
  status: string;
  accounts: CfAccount[];
  zones: number;
  error: string | null;
  hasToken: boolean;
  access: AccessView | null;
}

export interface CloudflareConnectionSecret {
  id: string;
  label: string;
  token: string;
}

export interface CloudflareStorePaths {
  stateDir: string;
  lockFile: string;
  rootUid: number;
}

export const DEFAULT_CLOUDFLARE_STORE_PATHS: CloudflareStorePaths = {
  stateDir: CLOUDFLARE_STATE_DIR,
  lockFile: `${LOCK_DIR}/cloudflare.lock`,
  rootUid: ROOT_UID,
};

interface ConnectionsFile {
  version: 1;
  connections: CloudflareConnection[];
}

interface SecretsFile {
  version: 1;
  tokens: Record<string, string>;
}

interface StatusFile {
  version: 1;
  connections: CloudflareConnectionReport[];
  backoffUntil: number;
}

export interface CloudflareStoreSnapshot {
  connections: CloudflareConnection[];
  tokens: Record<string, string>;
  reports: CloudflareConnectionReport[];
  backoffUntil: number;
}

export interface CloudflareStoreOptions {
  paths?: Partial<CloudflareStorePaths>;
  fetch?: ApiFetch;
  /** Tests only: how long Cloudflare is given to answer. */
  verifyMs?: number;
}

function resolvePaths(paths?: Partial<CloudflareStorePaths>): CloudflareStorePaths {
  return { ...DEFAULT_CLOUDFLARE_STORE_PATHS, ...paths };
}

function filePaths(paths: CloudflareStorePaths) {
  return {
    connections: join(paths.stateDir, "connections.json"),
    secrets: join(paths.stateDir, "secrets.json"),
    status: join(paths.stateDir, "status.json"),
  };
}

function parseConnectionsList(value: unknown): CloudflareConnection[] {
  if (!Array.isArray(value)) return [];
  const out: CloudflareConnection[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    try {
      const id = connectionId(raw.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const label = oneLine(raw.label, "the connection name", LABEL_MAX, true);
      out.push({ id, label });
    } catch { /* skip malformed entry */ }
  }
  return out.slice(0, MAX_CLOUDFLARE_CONNECTIONS);
}

function parseTokensMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const tokens: Record<string, string> = {};
  for (const [id, token] of Object.entries(value as Record<string, unknown>)) {
    if (typeof token !== "string" || !token) continue;
    try { tokens[connectionId(id)] = token; } catch { /* skip malformed id */ }
  }
  return tokens;
}

/** Whether the shared Cloudflare store has been initialized on disk (even if all connections were later removed). */
export function hasSharedCloudflareStore(paths?: Partial<CloudflareStorePaths>): boolean {
  const files = filePaths(resolvePaths(paths));
  return existsSync(files.connections) || existsSync(files.secrets);
}

/**
 * Reads what Firewall's Cloudflare edge needs of a token, for permission
 * tables without importing `addons/firewall`: its approved defaults, and the
 * managed rules some zone still holds that they no longer want. Nothing while
 * they are not approved, since Firewall then writes nothing.
 */
export function readFirewallEdgeNeeds(options: { firewallDir?: string; rootUid?: number } = {}): EdgePermissionNeeds {
  const firewallDir = options.firewallDir ?? addonStateDir("firewall");
  const rootUid = options.rootUid ?? ROOT_UID;
  let defaults: ReturnType<typeof parseEdgeDefaults> | null = null;
  try {
    const raw = readState<{ defaults?: unknown; approved?: unknown; approvedDigest?: unknown } | null>(join(firewallDir, "cloudflare-edge.json"), rootUid, () => null);
    if (raw && typeof raw === "object" && raw.approved === true) {
      const saved = parseEdgeDefaults(raw.defaults ?? DEFAULT_EDGE_DEFAULTS);
      // As Firewall reads it: an approval saved without a digest covers the defaults saved with it.
      if (!raw.approvedDigest || raw.approvedDigest === edgeDefaultsDigest(saved)) defaults = saved;
    }
  } catch { /* nothing is known to be in use */ }
  if (!defaults) return EMPTY_EDGE_DEFAULTS;
  let tracked: Record<string, string[]> = {};
  let noted: string[] = [];
  try {
    const status = readState<{ trackedManagedRules?: unknown; cleanupKeys?: unknown } | null>(join(firewallDir, "cloudflare-edge-status.json"), rootUid, () => null);
    if (Array.isArray(status?.cleanupKeys)) noted = status.cleanupKeys.map(String);
    const raw = status?.trackedManagedRules;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      tracked = Object.fromEntries(Object.entries(raw).map(([zone, keys]) => [zone, Array.isArray(keys) ? keys.map((key) => String(key)) : []]));
    }
  } catch { /* no cleanup known */ }
  const cleanup = pendingRuleCleanup(defaults, tracked, noted);
  return cleanup.length ? { ...defaults, cleanup } : defaults;
}

/** The connection Cloudflare Access is on through or left something behind on that repair still deletes, and the one the panel's tunnel was set up with. */
function firewallPanelUse(options: { firewallDir?: string; rootUid?: number }): Partial<Record<"panelGate" | "panelTunnel", string>> {
  const read = <T>(name: string): T | null => {
    try { return readState<T | null>(join(options.firewallDir ?? addonStateDir("firewall"), name), options.rootUid ?? ROOT_UID, () => null); } catch { return null; }
  };
  const gate = read<{ on?: unknown; level?: unknown; leftover?: unknown; connectionId?: unknown }>("panel-gate.json");
  const tunnel = read<{ connectionId?: unknown }>("panel-tunnel.json");
  const usesAccess = gate?.leftover === true || (gate?.on === true && gate.level !== "domain");
  return {
    ...(usesAccess && typeof gate?.connectionId === "string" ? { panelGate: gate.connectionId } : {}),
    ...(typeof tunnel?.connectionId === "string" ? { panelTunnel: tunnel.connectionId } : {}),
  };
}

/** What Firewall requires of each connection's token. */
export function firewallPermissionScopes(options: { firewallDir?: string; rootUid?: number } = {}): (connectionId: string) => PermissionScopeOptions {
  const use = firewallPanelUse(options);
  return (id) => ({ includeDns: false, includeEdge: true, requirePanelGate: use.panelGate === id, requirePanelTunnel: use.panelTunnel === id });
}

/** Which of the Connect Cloudflare dialog's boxes start ticked. */
export interface TokenScopePicks {
  /** What the page and the other enabled addons use. Cloudflare Access and the tunnel, which reach the whole account, are never among them. */
  page: TokenScope[];
  /** What a saved connection serves besides, by id, so replacing its token does not lose it. */
  connections: Record<string, TokenScope[]>;
}

const SCOPE_ADDONS: Partial<Record<TokenScope, string>> = { dns: "dns", redirects: "redirects", edge: "firewall" };

export function tokenScopePicks(
  page: TokenScope,
  options: { firewallDir?: string; rootUid?: number; enabled?: (addon: string) => boolean } = {},
): TokenScopePicks {
  const enabled = options.enabled ?? ((addon: string) => existsSync(addonConfigFile(addon)));
  const connections: Record<string, TokenScope[]> = {};
  for (const [scope, id] of Object.entries(firewallPanelUse(options))) (connections[id] ??= []).push(scope as TokenScope);
  return { page: TOKEN_SCOPES.filter((scope) => scope === page || (SCOPE_ADDONS[scope] !== undefined && enabled(SCOPE_ADDONS[scope]))), connections };
}

/** Reads only saved Cloudflare connections metadata (never touches secrets.json). */
export function readCloudflareConnections(paths?: Partial<CloudflareStorePaths>): CloudflareConnection[] {
  const resolved = resolvePaths(paths);
  const connRaw = readState<Partial<ConnectionsFile> | null>(filePaths(resolved).connections, resolved.rootUid, () => null);
  return parseConnectionsList(connRaw?.connections);
}

/** Reads only saved Cloudflare API tokens from secrets.json. */
export function readCloudflareSecrets(paths?: Partial<CloudflareStorePaths>): Record<string, string> {
  const resolved = resolvePaths(paths);
  const secRaw = readState<Partial<SecretsFile> | null>(filePaths(resolved).secrets, resolved.rootUid, () => null);
  return parseTokensMap(secRaw?.tokens);
}

/** Reads only cached Cloudflare check reports and backoff (never touches secrets.json). */
export function readCloudflareStatus(paths?: Partial<CloudflareStorePaths>): { reports: CloudflareConnectionReport[]; backoffUntil: number } {
  const resolved = resolvePaths(paths);
  const statusRaw = readState<Partial<StatusFile> | null>(filePaths(resolved).status, resolved.rootUid, () => null);
  const reports = Array.isArray(statusRaw?.connections)
    ? statusRaw.connections.filter((entry): entry is CloudflareConnectionReport =>
      Boolean(entry) && typeof entry === "object" && typeof entry.id === "string" && Array.isArray(entry.accounts))
    : [];
  const backoffUntil = typeof statusRaw?.backoffUntil === "number" && Number.isFinite(statusRaw.backoffUntil) ? statusRaw.backoffUntil : 0;
  return { reports, backoffUntil };
}

/** Reads the shared Cloudflare store. Never throws on missing files. */
export function readCloudflareStore(paths?: Partial<CloudflareStorePaths>): CloudflareStoreSnapshot {
  const resolved = resolvePaths(paths);
  const connections = readCloudflareConnections(resolved);
  const tokens = readCloudflareSecrets(resolved);
  const { reports, backoffUntil } = readCloudflareStatus(resolved);
  return { connections, tokens, reports, backoffUntil };
}

function writeConnections(paths: CloudflareStorePaths, connections: CloudflareConnection[]): void {
  writeState(filePaths(paths).connections, { version: 1, connections } satisfies ConnectionsFile, paths.rootUid);
}

function writeSecrets(paths: CloudflareStorePaths, tokens: Record<string, string>): void {
  writeState(filePaths(paths).secrets, { version: 1, tokens } satisfies SecretsFile, paths.rootUid);
}

function writeStatus(paths: CloudflareStorePaths, reports: CloudflareConnectionReport[], backoffUntil: number): void {
  writeState(filePaths(paths).status, { version: 1, connections: reports, backoffUntil } satisfies StatusFile, paths.rootUid);
}

/** Runs writes to the store's files, putting every file back as it was when one of them fails. */
function commit(paths: CloudflareStorePaths, write: () => void): void {
  const files = filePaths(paths);
  const before = [files.secrets, files.connections, files.status].map((path) => ({ path, saved: snapshotFile(path, paths.rootUid) }));
  try {
    write();
  } catch (error) {
    for (const { path, saved } of before.reverse()) {
      try {
        if (saved) restoreFile(saved); else rmSync(path, { force: true });
      } catch (restoreError) {
        log.warn(`${path} could not be put back: ${errorMessage(restoreError)}`);
      }
    }
    throw error;
  }
}

/** Cloudflare's answer, or a refusal once `ms` has passed, so a slow Cloudflare cannot outlast the request. */
function withinDeadline<T>(work: Promise<T>, ms: number, timedOut: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try { resolve(timedOut()); } catch (error) { reject(error); }
    }, ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/** Server-side list of saved Cloudflare connections with their bearer tokens. Never send to the browser. */
export function listCloudflareSecrets(paths?: Partial<CloudflareStorePaths>): CloudflareConnectionSecret[] {
  const { connections, tokens } = readCloudflareStore(paths);
  const list: CloudflareConnectionSecret[] = [];
  for (const connection of connections) {
    const token = tokens[connection.id];
    if (token) list.push({ id: connection.id, label: connection.label, token });
  }
  // Include any token present in secrets without a matching label entry so nothing is silently lost.
  const known = new Set(connections.map((c) => c.id));
  for (const [id, token] of Object.entries(tokens)) {
    if (!known.has(id) && token) list.push({ id, label: id, token });
  }
  return list;
}

/** Browser-safe view of saved Cloudflare connections, with permission evaluation for the calling addon. */
export function cloudflareConnectionViews(
  edge: EdgePermissionNeeds = DEFAULT_EDGE_DEFAULTS,
  scopes: PermissionScopes = {},
  paths?: Partial<CloudflareStorePaths>,
): {
  connections: CloudflareConnectionView[];
  accounts: { connectionId: string; accountId: string; label: string }[];
  zones: string[];
  backoffUntil: number;
} {
  const store = readCloudflareStore(paths);
  const connections: CloudflareConnectionView[] = store.connections.map((connection) => {
    const stored = store.reports.find((entry) => entry.id === connection.id);
    const { token: _token, refused: _refused, zoneNames: _zoneNames, ...report } = stored ?? {
      id: connection.id, label: connection.label, active: false, status: "unchecked", accounts: [], zones: 0, error: null,
    };
    return {
      ...report,
      label: connection.label,
      hasToken: Boolean(store.tokens[connection.id]),
      access: stored?.active ? accessView(stored, edge, typeof scopes === "function" ? scopes(connection.id) : scopes) : null,
    };
  });
  const accounts = store.reports.flatMap((connection) => connection.accounts.map((account) => ({
    connectionId: connection.id,
    accountId: account.id,
    label: `${account.name || account.id} (${store.connections.find((c) => c.id === connection.id)?.label ?? connection.label})`,
  })));
  const zones = [...new Set(store.reports.flatMap((connection) => connection.zoneNames ?? []))].sort();
  return { connections, accounts, zones, backoffUntil: store.backoffUntil };
}

/** Reads a token's own policies and converts them to TokenAccess. */
export async function readTokenAccess(api: CloudflareApi, verified: Verified, reached: Reached): Promise<TokenAccess> {
  const owner = { owner: verified.owner, accountId: verified.accountId };
  if (!verified.id) return { ...owner, readable: false, reason: "Cloudflare did not say which token this is" };
  try {
    return readAccess(owner, await api.policies(owner, verified.id), reached);
  } catch (error) {
    if (error instanceof ProviderError && (error.status === 401 || error.status === 403)) {
      return { ...owner, readable: false, reason: `Add ${selfReadPermission(owner.owner)} to this token to see its permissions here` };
    }
    const transient = isTransient(error) && !(error instanceof UnreadableToken);
    return { ...owner, readable: false, reason: `Its permissions could not be read: ${errorMessage(error)}`, ...(transient ? { transient: true as const } : {}) };
  }
}

export interface CloudflareDiscoverResult {
  active: boolean;
  status: string;
  verified?: Verified;
  accounts: CfAccount[];
  zones: CfZone[];
  zoneNames: string[];
  token?: TokenAccess;
  error: string | null;
  transient?: true;
}

/** Verifies an existing CloudflareApi client, lists its zones/accounts, and optionally reads token policies. */
export async function discoverCloudflareApi(
  api: CloudflareApi,
  readTokens: boolean,
  redactSecrets: readonly string[],
): Promise<CloudflareDiscoverResult> {
  try {
    const verified = await api.verify();
    if (!verified.active) {
      return { active: false, status: verified.status, verified, accounts: [], zones: [], zoneNames: [], error: `Cloudflare reports this token as ${verified.status}` };
    }
    const [zones, accounts] = await Promise.all([api.zones(), api.accounts()]);
    const known = new Map(accounts.map((account) => [account.id, account]));
    for (const zone of zones) if (!known.has(zone.account.id)) known.set(zone.account.id, zone.account);
    const accountList = [...known.values()];
    const tokenAccess = readTokens
      ? await readTokenAccess(api, verified, {
          zones: zones.map((zone) => ({ id: zone.id, name: zone.name, accountId: zone.account.id })),
          accounts: accountList,
        })
      : undefined;
    const zoneNames = [...new Set(zones.filter((zone) => !INACTIVE_ZONES.has(zone.status)).map((zone) => zone.name))].sort();
    return {
      active: true, status: verified.status, verified, accounts: accountList, zones, zoneNames,
      ...(tokenAccess ? { token: tokenAccess } : {}), error: null,
    };
  } catch (error) {
    const message = errorMessage(error);
    return {
      active: false, status: "error", accounts: [], zones: [], zoneNames: [],
      error: redactSecrets.length ? redact(message, [...redactSecrets]) : message,
      ...(isTransient(error) ? { transient: true as const } : {}),
    };
  }
}

/** Verifies one token against Cloudflare and reads its zones, accounts and permissions. */
export async function verifyCloudflareToken(
  id: string,
  label: string,
  token: string,
  options: { fetch?: ApiFetch; backoff?: Backoff; readTokens?: boolean } = {},
): Promise<{ report: CloudflareConnectionReport; zones: CfZone[]; backoffUntil: number }> {
  const backoff = options.backoff ?? { until: 0 };
  const api = new CloudflareApi(token, options.fetch, backoff);
  const discovered = await discoverCloudflareApi(api, options.readTokens !== false, [token]);
  const report: CloudflareConnectionReport = {
    id, label, active: discovered.active, status: discovered.status,
    accounts: discovered.accounts, zones: discovered.zones.length,
    ...(discovered.active ? { zoneNames: discovered.zoneNames } : {}),
    error: discovered.error,
    ...(discovered.transient ? { transient: true as const } : {}),
    ...(discovered.token ? { token: discovered.token } : {}),
  };
  return { report, zones: discovered.zones, backoffUntil: backoff.until };
}

/**
 * A report as it is stored: with what the last read found where this one could
 * not ask. A token Cloudflare calls inactive, or refuses, keeps nothing.
 */
export function withLastRead<T extends Pick<CloudflareConnectionReport, "active" | "zones" | "zoneNames" | "token" | "transient"> & { accounts: unknown[] }>(
  fresh: T,
  before: T | undefined,
): Omit<T, "transient"> {
  const { token: freshToken, transient, ...rest } = fresh;
  const stale = transient || (fresh.active && (!freshToken || (!freshToken.readable && freshToken.transient)));
  const token = stale && before?.token ? before.token : fresh.active ? freshToken : undefined;
  return {
    ...rest,
    ...(transient && before ? { accounts: before.accounts, zones: before.zones, ...(before.zoneNames ? { zoneNames: before.zoneNames } : {}) } : {}),
    ...(token ? { token } : {}),
  } as Omit<T, "transient">;
}

/** Cloudflare's shared wait, for a client whose run does not save it itself: a 429 is stored at once, so the next run of any addon honours it. */
export function sharedBackoff(paths?: Partial<CloudflareStorePaths>): Backoff {
  let saved = readCloudflareStatus(paths).backoffUntil;
  return {
    until: saved,
    save: async (until) => {
      // Requests already on their way each get their own 429.
      if (until < saved + 1000) return;
      saved = until;
      try { await recordCloudflareReports([], until, false, {}, paths); }
      catch (error) { log.warn(`The wait Cloudflare asked for was not saved: ${errorMessage(error)}`); }
    },
  };
}

/**
 * Merges fresh connection reports (such as from a DNS pass) into the shared
 * status.json without losing reports from connections the pass did not touch,
 * or refusals of permissions it did not use, which another addon found.
 * `checked` holds the token each report was made with; a report for a
 * connection whose token was replaced since is dropped.
 */
export function recordCloudflareReports(
  fresh: CloudflareConnectionReport[],
  backoffUntil: number,
  fullPass: boolean,
  checked: Record<string, string>,
  paths?: Partial<CloudflareStorePaths>,
): Promise<void> {
  const resolved = resolvePaths(paths);
  return withFileLock(resolved.lockFile, LOCK_WAIT_S, BUSY, async () => {
    if (!hasSharedCloudflareStore(resolved)) return;
    const store = readCloudflareStore(resolved);
    const merged = store.connections.flatMap((connection): CloudflareConnectionReport[] => {
      const before = store.reports.find((entry) => entry.id === connection.id);
      const next = fresh.find((entry) => entry.id === connection.id);
      if (!next || checked[connection.id] !== store.tokens[connection.id]) return before ? [before] : [];
      const { refused: seen, allowed, ...rest } = withLastRead(next, before);
      const refused = [...new Set([...(before?.refused ?? []).filter((label) => !fullPass || !allowed?.includes(label)), ...seen ?? []])];
      return [{ ...rest, label: connection.label, ...(refused.length ? { refused } : {}) }];
    });
    writeStatus(resolved, merged, Math.max(store.backoffUntil, backoffUntil));
  });
}

export async function saveCloudflareConnection(
  body: Record<string, unknown>,
  options: CloudflareStoreOptions = {},
): Promise<{ id: string; label: string; isNew: boolean; report: CloudflareConnectionReport; notice: string }> {
  const resolved = resolvePaths(options.paths);
  return withFileLock(resolved.lockFile, LOCK_WAIT_S, BUSY, async () => {
    const store = readCloudflareStore(resolved);
    const existing = body.id ? store.connections.find((connection) => connection.id === connectionId(body.id)) : undefined;
    if (body.id && !existing) failAction("That connection no longer exists");
    if (!existing && store.connections.length >= MAX_CLOUDFLARE_CONNECTIONS) {
      failAction(`At most ${MAX_CLOUDFLARE_CONNECTIONS} Cloudflare connections can be added`);
    }
    const token = body.token ? secretText(body.token, "The API token") : existing ? store.tokens[existing.id] : undefined;
    if (!token) failAction("Paste the API token Cloudflare showed you");
    if (Object.entries(store.tokens).some(([id, saved]) => saved === token && id !== existing?.id)) {
      failAction("That token is already saved as another connection");
    }

    const id = existing?.id ?? `cf-${randomBytes(4).toString("hex")}`;
    const { report, backoffUntil } = await withinDeadline(
      verifyCloudflareToken(id, "Checking", token, { fetch: options.fetch, backoff: { until: store.backoffUntil }, readTokens: true }),
      options.verifyMs ?? VERIFY_MS,
      () => failAction("Cloudflare did not answer in time; try again in a moment"),
    );
    if (backoffUntil > store.backoffUntil) {
      writeStatus(resolved, store.reports, backoffUntil);
    }
    if (!report.active) {
      failAction(redact(`Cloudflare did not accept this token: ${(report.error ?? report.status).replace(/^Cloudflare: /, "")}`, [token]));
    }
    const named = oneLine(body.label, "the connection name", LABEL_MAX, false);
    const label = named || report.accounts.map((account) => account.name).filter(Boolean).join(", ").slice(0, LABEL_MAX) || "Cloudflare";

    const nextConnections = existing
      ? store.connections.map((connection) => connection.id === id ? { id, label } : connection)
      : [...store.connections, { id, label }];
    const nextTokens = { ...store.tokens, [id]: token };
    const saved: CloudflareConnectionReport = { ...report, id, label };
    const nextReports = nextConnections.flatMap((connection) =>
      connection.id === id ? [saved] : store.reports.filter((entry) => entry.id === connection.id));

    commit(resolved, () => {
      writeSecrets(resolved, nextTokens);
      writeConnections(resolved, nextConnections);
      writeStatus(resolved, nextReports, Math.max(store.backoffUntil, backoffUntil));
    });

    const zones = `${report.zones} zone${report.zones === 1 ? "" : "s"}`;
    const notice = `${label} reaches ${report.accounts.length} account${report.accounts.length === 1 ? "" : "s"} and ${zones}.`;
    return { id, label, isNew: !existing, report: saved, notice };
  });
}

export async function removeCloudflareConnection(
  id: string,
  options: CloudflareStoreOptions = {},
): Promise<{ id: string; label: string; remaining: number; notice: string }> {
  const validId = connectionId(id);
  const resolved = resolvePaths(options.paths);
  return withFileLock(resolved.lockFile, LOCK_WAIT_S, BUSY, async () => {
    const store = readCloudflareStore(resolved);
    const existing = store.connections.find((connection) => connection.id === validId);
    if (!existing) failAction("That connection no longer exists");
    const nextConnections = store.connections.filter((connection) => connection.id !== validId);
    const nextTokens = { ...store.tokens };
    delete nextTokens[validId];
    const nextReports = store.reports.filter((report) => report.id !== validId);
    commit(resolved, () => {
      writeSecrets(resolved, nextTokens);
      writeConnections(resolved, nextConnections);
      writeStatus(resolved, nextReports, store.backoffUntil);
    });
    return {
      id: validId,
      label: existing.label,
      remaining: nextConnections.length,
      notice: "Connection removed. Its token stays valid in Cloudflare until you delete it there.",
    };
  });
}

export async function checkCloudflareConnections(options: CloudflareStoreOptions = {}): Promise<CloudflareConnectionReport[]> {
  const resolved = resolvePaths(options.paths);
  return withFileLock(resolved.lockFile, LOCK_WAIT_S, BUSY, async () => {
    const store = readCloudflareStore(resolved);
    const backoff = { until: store.backoffUntil };
    const reports = await Promise.all(store.connections.map(async (connection): Promise<CloudflareConnectionReport> => {
      const token = store.tokens[connection.id];
      if (!token) {
        return { id: connection.id, label: connection.label, active: false, status: "missing", accounts: [], zones: 0, error: "No token is saved for this connection" };
      }
      const { report } = await withinDeadline(
        verifyCloudflareToken(connection.id, connection.label, token, { fetch: options.fetch, backoff, readTokens: true }),
        options.verifyMs ?? VERIFY_MS,
        () => ({ report: { id: connection.id, label: connection.label, active: false, status: "error", accounts: [], zones: 0, error: "Cloudflare did not answer in time", transient: true as const }, zones: [], backoffUntil: backoff.until }),
      );
      return withLastRead(report, store.reports.find((entry) => entry.id === connection.id));
    }));
    writeStatus(resolved, reports, Math.max(store.backoffUntil, backoff.until));
    return reports;
  });
}

/**
 * Whether a Cloudflare connection's token holds a permission on a zone, from the
 * last check's read of it, without calling Cloudflare. Null when unknown.
 */
export function cloudflareTokenHolds(
  id: string,
  permission: PermissionName,
  zone: { id: string; accountId: string },
  paths?: Partial<CloudflareStorePaths>,
): boolean | null {
  const store = readCloudflareStore(paths);
  const connection = store.reports.find((entry) => entry.id === id);
  return tokenHoldsPermissions(connection?.token, zone, [permission]);
}

// ---------------------------------------------------------------------------
// Migration from legacy addons/dns/ state into /var/lib/clp-addons/cloudflare/
// ---------------------------------------------------------------------------

export function legacyDnsCloudflarePending(dnsDir = addonStateDir("dns")): boolean {
  try {
    const policy = parseJsonObject(existsSync(join(dnsDir, "policy.json")) ? readFileSync(join(dnsDir, "policy.json"), "utf8") : null);
    if (Array.isArray(policy?.connections) && policy.connections.length > 0) return true;
  } catch { /* ignore unreadable */ }
  try {
    const secrets = parseJsonObject(existsSync(join(dnsDir, "secrets.json")) ? readFileSync(join(dnsDir, "secrets.json"), "utf8") : null);
    if (secrets?.cloudflare && typeof secrets.cloudflare === "object" && Object.keys(secrets.cloudflare).length > 0) return true;
  } catch { /* ignore unreadable */ }
  return false;
}

/**
 * Moves Cloudflare connections, tokens and cached reports out of `dns/` into
 * the shared `/var/lib/clp-addons/cloudflare/` store. Returns an in-memory
 * rollback closure, or null when there was nothing to move. Throws, with
 * everything put back, when the move fails: Panel gate reads only the shared
 * store, so an update must not finish with tokens left behind.
 */
export function migrateCloudflareFromDns(
  dnsDir = addonStateDir("dns"),
  paths?: Partial<CloudflareStorePaths>,
): (() => void) | null {
  const resolved = resolvePaths(paths);
  const uid = resolved.rootUid;
  const dnsPolicyPath = join(dnsDir, "policy.json");
  const dnsSecretsPath = join(dnsDir, "secrets.json");
  const dnsStatusPath = join(dnsDir, "status.json");
  const cfFiles = filePaths(resolved);

  let policySnap: SavedFile | null;
  let secretsSnap: SavedFile | null;
  let statusSnap: SavedFile | null;
  try {
    policySnap = snapshotFile(dnsPolicyPath, uid);
    secretsSnap = snapshotFile(dnsSecretsPath, uid);
    statusSnap = snapshotFile(dnsStatusPath, uid);
  } catch (error) {
    throw new Error(`DNS's Cloudflare connections were not moved to shared state: ${errorMessage(error)}`);
  }

  const policyJson = parseJsonObject(policySnap?.text);
  const secretsJson = parseJsonObject(secretsSnap?.text);
  const statusJson = parseJsonObject(statusSnap?.text);

  const legacyConns = parseConnectionsList(policyJson?.connections);
  const legacyTokens = parseTokensMap(secretsJson?.cloudflare);
  const legacyReports = Array.isArray(statusJson?.connections) ? statusJson.connections as CloudflareConnectionReport[] : [];
  if (!legacyConns.length && !Object.keys(legacyTokens).length) return null;

  const { keep, undo } = createFileRollback(uid, resolved.stateDir);

  try {
    const existing = readCloudflareStore(resolved);
    const mergedConns = [...existing.connections];
    const seenIds = new Set(mergedConns.map((c) => c.id));
    for (const conn of legacyConns) {
      if (!seenIds.has(conn.id)) {
        seenIds.add(conn.id);
        mergedConns.push(conn);
      }
    }
    for (const id of Object.keys(legacyTokens)) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        mergedConns.push({ id, label: id });
      }
    }
    if (mergedConns.length > MAX_CLOUDFLARE_CONNECTIONS) {
      throw new Error(`more than ${MAX_CLOUDFLARE_CONNECTIONS} Cloudflare connections exist across shared and legacy DNS state`);
    }
    const mergedTokens: Record<string, string> = { ...legacyTokens, ...existing.tokens };
    const existingReportIds = new Set(existing.reports.map((r) => r.id));
    const mergedReports: CloudflareConnectionReport[] = [
      ...existing.reports,
      ...legacyReports.filter((r) => r && typeof r.id === "string" && seenIds.has(r.id) && !existingReportIds.has(r.id)
        && legacyTokens[r.id] === mergedTokens[r.id]),
    ];
    const legacyBackoff = typeof (statusJson?.backoff as { cloudflare?: unknown } | undefined)?.cloudflare === "number"
      ? (statusJson!.backoff as { cloudflare: number }).cloudflare : 0;

    keep(cfFiles.connections);
    keep(cfFiles.secrets);
    keep(cfFiles.status);
    writeConnections(resolved, mergedConns);
    writeSecrets(resolved, mergedTokens);
    writeStatus(resolved, mergedReports, Math.max(existing.backoffUntil, legacyBackoff));

    if (policySnap && policyJson && Array.isArray(policyJson.connections) && policyJson.connections.length > 0) {
      keep(dnsPolicyPath);
      restoreFile({ ...policySnap, text: `${JSON.stringify({ ...policyJson, connections: [] }, null, 2)}\n` });
    }
    if (secretsSnap && secretsJson && secretsJson.cloudflare && typeof secretsJson.cloudflare === "object" && Object.keys(secretsJson.cloudflare).length > 0) {
      keep(dnsSecretsPath);
      restoreFile({ ...secretsSnap, text: `${JSON.stringify({ ...secretsJson, cloudflare: {} }, null, 2)}\n` });
    }
    if (statusSnap && statusJson && Array.isArray(statusJson.connections) && statusJson.connections.length > 0) {
      const kept = statusJson.connections.filter((entry) =>
        Boolean(entry) && typeof entry === "object" && typeof (entry as { provider?: unknown }).provider === "string"
        && (entry as { provider: string }).provider !== "cloudflare");
      if (kept.length !== statusJson.connections.length) {
        keep(dnsStatusPath);
        restoreFile({ ...statusSnap, text: `${JSON.stringify({ ...statusJson, connections: kept }, null, 2)}\n` });
      }
    }
    return undo;
  } catch (error) {
    undo();
    throw new Error(`DNS's Cloudflare connections were not moved to shared state: ${errorMessage(error)}`);
  }
}
