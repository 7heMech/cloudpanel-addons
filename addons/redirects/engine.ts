/**
 * One pass over Cloudflare and local CloudPanel stand-in sites for Redirects:
 * discover connected Cloudflare zones, load rules and web records for redirect
 * hosts, plan every redirect synchronously, and apply changes when Automatic.
 *
 * Non-web DNS records (MX, TXT, SRV, CAA, and any other hostname) are never
 * claimed or deleted. Only web records (`A`, `AAAA`, `CNAME`) at the redirect's
 * own hosts are replaced with proxied `AAAA 100::` placeholders when Cloudflare
 * serves the redirect.
 */
import { isIP } from "node:net";
import { compareAscii } from "../../lib/compare";
import type { TokenAccess } from "../../lib/cloudflare/access";
import { CloudflareApi, type Verified, type CfRecord, type CfRuleset, type CfZone, type RecordWrite } from "../../lib/cloudflare/api";
import {
  discoverCloudflareApi, INACTIVE_ZONES, indexActiveZones, readTokenAccess, resolveZoneMatch, tokenHoldsPermissions, zoneMapKey,
  type CloudflareConnection, type CloudflareConnectionReport, type PlanChange, type PlanLogEntry,
} from "../../lib/cloudflare/store";
import { PERMISSIONS } from "../../lib/cloudflare/tokens";
import { wildcardSource } from "../../lib/dns-name";
import { errorMessage } from "../../lib/errors";
import { type ApiFetch, ProviderError, redact } from "../../lib/provider-http";
import type { Policy, Redirect } from "./model";
import {
  describeRedirect, foundRedirect, isOurRedirectRef, PLACEHOLDER, REDIRECT_PHASE, redirectAction, redirectHosts,
  losesTargetQuery, redirectRuleState, standInHosts, wantedRedirectRule, type FoundRedirect,
} from "./rules";
import type { StandIns } from "./stand-in";

const RECORD_COMMENT = "Managed by CloudPanel Redirects";
const WEB_TYPES = new Set(["A", "AAAA", "CNAME"]);
/** What a stand-in whose vhost was never written serves. */
const NOT_REDIRECTING = "A static site that does not redirect yet";

export interface ZoneView {
  id: string;
  name: string;
  status: string;
  nameServers: string[];
  account: string;
  connection: string;
  connectionId: string;
}

export type Change = PlanChange;
export type LogEntry = PlanLogEntry;

export interface RedirectPlan {
  domain: string;
  mode: "report" | "enforce";
  zone: ZoneView | null;
  changes: Change[];
  problems: string[];
  zoneChoices: { zone: string; connectionId: string; zoneId: string; label: string }[];
  held?: true;
  /** The real CloudPanel site at a host this redirect answers for, which replaces it. */
  replacedBy?: string;
}

/** The changes confirming a review applies: notes and changes held for their own review are left out. */
export function appliedChangeCount(plans: RedirectPlan[]): number {
  return plans.reduce((count, plan) => count + plan.changes.filter((change) => change.action !== "note" && !change.waits).length, 0);
}

export interface TrackedRedirectRule {
  connectionId: string;
  zoneId: string;
  zoneName: string;
  accountId?: string;
}

/**
 * Why no connection lists a tracked zone: `gone` when it is listed as deleted or a
 * token that certainly reaches it lists it no more; `unknown` when no token can
 * show that; `unreachable` when the tokens' own policies leave it out.
 */
type Unlisted = "gone" | "unknown" | "unreachable";

export interface RedirectsRunContext {
  policy: Policy;
  connections: CloudflareConnection[];
  tokens: Record<string, string>;
  /** Real CloudPanel sites (stand-ins excluded). */
  siteDomains: Set<string>;
  fetch?: ApiFetch;
  backoff: number;
  standIns?: StandIns;
  /** Cached token access from the last check, for runs that do not re-read policies. */
  storedTokens?: Record<string, TokenAccess | undefined>;
  /** Every zone where each redirect's rule was seen and not yet read gone. */
  tracked?: Record<string, TrackedRedirectRule[]>;
  /** Redirects an administrator is reviewing now, so a zone no token can show as deleted may be forgotten. */
  reviewed?: string[];
}

interface ZoneRef {
  zone: CfZone;
  connectionId: string;
}

interface ZoneRecordsIndex {
  source: CfRecord[];
  webByName: Map<string, CfRecord[]>;
  delegations: string[];
}

interface ZoneState {
  ref: ZoneRef;
  records: CfRecord[] | null;
  ruleset: CfRuleset | null;
  rulesetLoaded: boolean;
  error: string | null;
  recordsIndex?: ZoneRecordsIndex;
}

interface RecordOp {
  action: "create" | "update" | "delete";
  record: RecordWrite;
  current?: CfRecord;
}

interface PlaceholderDiff {
  ops: RecordOp[];
  problems: string[];
}

type FoundRule = { zone: ZoneView; rulesetId: string; rule: CfRuleset["rules"][number] };

/** What removing a redirect deletes: its Cloudflare rule, its placeholder records, and its stand-in site. */
export interface Removal {
  rule: FoundRule | null;
  records: { ref: ZoneRef; record: CfRecord }[];
  standIn: boolean;
  changes: Change[];
  problems: string[];
}

/** What a confirmation must find unchanged before it deletes: the rule as Cloudflare holds it and the placeholder records' ids. */
export function removalIdentity(removal: Removal | undefined): unknown {
  if (!removal) return null;
  const rule = removal.rule && {
    id: removal.rule.rule.id,
    ref: removal.rule.rule.ref,
    expression: removal.rule.rule.expression,
    action_parameters: removal.rule.rule.action_parameters,
    description: removal.rule.rule.description,
    enabled: removal.rule.rule.enabled,
  };
  return [rule, removal.records.map(({ record }) => record.id)];
}

type Resolution =
  | { kind: "zone"; ref: ZoneRef }
  | { kind: "local" }
  | { kind: "choose"; candidates: ZoneRef[]; name: string; lost?: boolean }
  | { kind: "unreachable"; reason: string };

function canonicalIpv6(value: string): string {
  return isIP(value) === 6 ? new URL(`http://[${value}]/`).hostname.slice(1, -1) : value;
}

function describeWebRecord(record: Pick<RecordWrite, "type" | "content" | "proxied" | "ttl">): string {
  const parts = [record.content, record.proxied ? "proxied" : "DNS only"];
  if (!record.proxied && record.ttl !== 1) parts.push(`TTL ${record.ttl}`);
  return parts.join(" · ");
}

function sameHosts(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((host, index) => host === right[index]);
}

function indexZoneRecords(zoneName: string, published: CfRecord[]): ZoneRecordsIndex {
  const webByName = new Map<string, CfRecord[]>();
  const delegationSet = new Set<string>();
  for (let i = 0; i < published.length; i++) {
    const record = published[i]!;
    if (record.type === "NS" && record.name !== zoneName) {
      delegationSet.add(record.name);
    } else if (WEB_TYPES.has(record.type)) {
      let bucket = webByName.get(record.name);
      if (!bucket) {
        bucket = [];
        webByName.set(record.name, bucket);
      }
      bucket.push(record);
    }
  }
  return { source: published, webByName, delegations: [...delegationSet] };
}

/**
 * Computes web placeholder ops for `hosts` in `zoneName` without touching any
 * non-web records (MX, TXT, SRV, CAA, NS, SOA) or any other hostname.
 */
function diffPlaceholders(hosts: string[], zoneName: string, published: CfRecord[], index?: ZoneRecordsIndex): PlaceholderDiff {
  const idx = index ?? indexZoneRecords(zoneName, published);
  const problems: string[] = [];
  if (idx.delegations.length > 0) {
    for (let i = 0; i < idx.delegations.length; i++) {
      const name = idx.delegations[i]!;
      const suffix = `.${name}`;
      if (hosts.some((host) => host === name || host.endsWith(suffix))) {
        problems.push(`${name} is delegated to other nameservers by NS records`);
      }
    }
  }

  const pool: CfRecord[] = [];
  const seenHosts = new Set<string>();
  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[i]!;
    if (seenHosts.has(host)) continue;
    seenHosts.add(host);
    const bucket = idx.webByName.get(host);
    if (bucket) {
      for (let j = 0; j < bucket.length; j++) pool.push(bucket[j]!);
    }
  }
  const used = new Set<CfRecord>();
  const updates: RecordOp[] = [];
  const creates: RecordOp[] = [];

  for (let i = 0; i < hosts.length; i++) {
    const host = hosts[i]!;
    const wanted: RecordWrite = { type: "AAAA", name: host, content: PLACEHOLDER, proxied: true, ttl: 1, priority: null };
    const bucket = idx.webByName.get(host);
    const candidates = bucket ? bucket.filter((current) => !used.has(current) && current.type === "AAAA") : [];
    const exact = candidates.find((current) => canonicalIpv6(current.content) === PLACEHOLDER && current.proxied);
    if (exact) {
      used.add(exact);
      continue;
    }
    const sameContent = candidates.find((current) => canonicalIpv6(current.content) === PLACEHOLDER);
    const reusable = sameContent ?? candidates[0];
    if (reusable) {
      used.add(reusable);
      updates.push({ action: "update", record: wanted, current: reusable });
    } else {
      creates.push({ action: "create", record: wanted });
    }
  }

  const deletes: RecordOp[] = pool
    .filter((current) => !used.has(current))
    .map((current) => ({ action: "delete", record: current, current }));
  // Update existing AAAA first, delete conflicting A/AAAA/CNAME before creating AAAA placeholders.
  return { ops: [...updates, ...deletes, ...creates], problems };
}

function placeholdersAt(records: CfRecord[], hosts: string[]): CfRecord[] {
  return records.filter((record) =>
    record.type === "AAAA" && hosts.includes(record.name) && canonicalIpv6(record.content) === PLACEHOLDER && record.proxied);
}

export class RedirectsRun {
  readonly connections: CloudflareConnectionReport[] = [];
  readonly log: LogEntry[] = [];
  private readonly apis = new Map<string, CloudflareApi>();
  private readonly zoneRefs: ZoneRef[] = [];
  private zoneRefsIndexedLen = -1;
  private activeZonesByName = new Map<string, ZoneRef[]>();
  private readonly connectionLabels: Map<string, string>;
  private readonly zones = new Map<string, ZoneState>();
  private readonly failures = new Map<string, string[]>();
  private readonly diffs = new Map<string, PlaceholderDiff>();
  /** The selected zone, for redirects whose last plan found a rule there. */
  private readonly seen = new Map<string, ZoneRef>();
  private readonly verified = new Map<string, Verified>();
  private hostOwners: Map<string, string[]> | null = null;
  private readonly removals = new Map<string, Removal>();
  private readonly forgotten = new Set<string>();
  /** Redirects removed in this run because a site replaced them, by source, with that site. */
  readonly replaced = new Map<string, string>();
  private readonly cloudflareBackoff: { until: number };
  private readonly held: Set<string>;
  private readonly redirects: Map<string, Redirect>;

  constructor(private readonly context: RedirectsRunContext) {
    this.redirects = new Map(context.policy.redirects.map((redirect) => [redirect.source, redirect]));
    this.held = new Set(context.policy.held);
    this.cloudflareBackoff = { until: context.backoff };
    this.connectionLabels = new Map(context.connections.map((connection) => [connection.id, connection.label]));
    for (const connection of context.connections) {
      const token = context.tokens[connection.id];
      if (token) this.apis.set(connection.id, new CloudflareApi(token, context.fetch, this.cloudflareBackoff));
    }
  }

  get tokens(): Record<string, string> {
    return { ...this.context.tokens };
  }

  backoff(): number {
    return this.cloudflareBackoff.until;
  }

  async discover(readTokens = false): Promise<void> {
    this.hostOwners = null;
    const results = await Promise.all(this.context.connections.map(async (connection): Promise<CloudflareConnectionReport & { refs?: ZoneRef[] }> => {
      const base: CloudflareConnectionReport = {
        id: connection.id, label: connection.label, active: false, status: "missing", accounts: [], zones: 0, error: null,
      };
      const api = this.apis.get(connection.id);
      const token = this.context.tokens[connection.id];
      if (!api || !token) return { ...base, error: "No token is saved for this connection" };
      const checked = await discoverCloudflareApi(api, readTokens, [token]);
      if (checked.verified) this.verified.set(connection.id, checked.verified);
      if (!checked.active) return { ...base, status: checked.status, error: checked.error, ...(checked.transient ? { transient: true } : {}) };
      return {
        ...base,
        active: true,
        status: checked.status,
        accounts: checked.accounts,
        zones: checked.zones.length,
        zoneNames: checked.zoneNames,
        ...(checked.token ? { token: checked.token } : {}),
        refs: checked.zones.map((zone) => ({ zone, connectionId: connection.id })),
      };
    }));
    for (const { refs, ...report } of results) {
      if (refs) this.zoneRefs.push(...refs);
      this.connections.push(report);
    }
    if (!readTokens) await this.readTokensForAbsentZones();
  }

  /** A tracked zone no connection lists is judged by the tokens' current policies, never a cached grant. */
  private async readTokensForAbsentZones(): Promise<void> {
    if (this.discoveryFailure()) return;
    const absent = Object.values(this.context.tracked ?? {}).flat().some((entry) => !this.zoneRefs.some((ref) => ref.zone.id === entry.zoneId));
    if (!absent) return;
    await Promise.all(this.connections.map(async (report) => {
      const api = this.apis.get(report.id);
      const verified = this.verified.get(report.id);
      if (!api || !verified || report.token) return;
      report.token = await readTokenAccess(api, verified, {
        zones: this.zoneRefs.filter((ref) => ref.connectionId === report.id).map(({ zone }) => ({ id: zone.id, name: zone.name, accountId: zone.account.id })),
        accounts: report.accounts,
      });
    }));
  }

  reports(): CloudflareConnectionReport[] {
    return this.connections.map((report) => {
      const api = this.apis.get(report.id);
      return api ? { ...report, refused: [...api.refused], allowed: [...api.allowed] } : report;
    });
  }

  private connectionLabel(id: string): string {
    return this.connectionLabels.get(id) ?? id;
  }

  private activeZoneMap(): Map<string, ZoneRef[]> {
    if (this.zoneRefsIndexedLen === this.zoneRefs.length) return this.activeZonesByName;
    this.activeZonesByName = indexActiveZones(this.zoneRefs);
    this.zoneRefsIndexedLen = this.zoneRefs.length;
    return this.activeZonesByName;
  }

  private recordsIndexFor(state: ZoneState): ZoneRecordsIndex {
    const records = state.records!;
    if (state.recordsIndex && state.recordsIndex.source === records) return state.recordsIndex;
    const idx = indexZoneRecords(state.ref.zone.name, records);
    state.recordsIndex = idx;
    return idx;
  }

  /** Whether the connection's token can write both the zone's placeholder records and its Single Redirect rule; null when unknown. */
  private writesRedirect(ref: ZoneRef): boolean | null {
    const token = this.connections.find((connection) => connection.id === ref.connectionId)?.token ?? this.context.storedTokens?.[ref.connectionId];
    return tokenHoldsPermissions(token, { id: ref.zone.id, accountId: ref.zone.account.id }, ["dns", "redirects"]);
  }

  /** The connection to a zone known to write both, else one not known to lack either, else the first. */
  private preferred(group: ZoneRef[]): ZoneRef {
    return group.find((ref) => this.writesRedirect(ref) === true)
      ?? group.find((ref) => this.writesRedirect(ref) === null)
      ?? group[0]!;
  }

  /** Why the zone inventory is incomplete: a connection that failed could hold a longer matching zone or another rule. */
  private discoveryFailure(): string | null {
    const failed = this.connections.filter((connection) => !connection.active);
    return failed.length ? `Cloudflare could not be read: ${failed.map((c) => c.error).join("; ")}` : null;
  }

  /** Resolves a redirect domain to a Cloudflare zone, a local stand-in site, a disambiguation choice, or a read error. */
  private resolve(redirect: Redirect): Resolution {
    if (redirect.mode === "local" || !this.context.connections.length) return { kind: "local" };
    const failure = this.discoveryFailure();
    if (failure) return { kind: "unreachable", reason: failure };
    const match = resolveZoneMatch(redirect.source, this.activeZoneMap(), this.context.policy.zoneChoices, {
      prefer: (group) => this.preferred(group),
      identityKey: (ref) => ref.zone.id,
    });
    return match.kind === "none" ? { kind: "local" } : match;
  }

  /** Whether `redirect` would be served by a local stand-in site. */
  resolvesLocally(redirect: Redirect): boolean {
    return this.resolve(redirect).kind === "local";
  }

  private async loadZone(ref: ZoneRef): Promise<void> {
    const api = this.apis.get(ref.connectionId)!;
    const key = zoneMapKey(ref.connectionId, ref.zone.id);
    const state: ZoneState = this.zones.get(key) ?? { ref, records: null, ruleset: null, rulesetLoaded: false, error: null };
    this.zones.set(key, state);
    try {
      const [records, ruleset] = await Promise.all([
        state.records ?? api.records(ref.zone.id, PERMISSIONS.dns.label),
        state.rulesetLoaded ? Promise.resolve(state.ruleset) : api.entrypoint(ref.zone.id, REDIRECT_PHASE),
      ]);
      state.records = records;
      state.ruleset = ruleset;
      state.rulesetLoaded = true;
    } catch (error) {
      state.error = errorMessage(error);
    }
  }

  /** Null while the zone is listed, or while the inventory is incomplete. */
  private unlisted(entry: TrackedRedirectRule): Unlisted | null {
    if (this.connections.length !== this.context.connections.length || this.discoveryFailure()) return null;
    const listed = this.zoneRefs.filter((ref) => ref.zone.id === entry.zoneId);
    if (listed.length) return listed.every((ref) => ref.zone.status === "deleted") ? "gone" : null;
    const tokenOf = (id: string) => this.connections.find((connection) => connection.id === id)?.token ?? this.context.storedTokens?.[id];
    const owner = tokenOf(entry.connectionId);
    const accountId = entry.accountId ?? (owner?.owner === "account" ? owner.accountId : null);
    let unknown = false;
    for (const connection of this.connections) {
      const token = tokenOf(connection.id);
      if (!token?.readable || !accountId) {
        unknown = true;
        continue;
      }
      if (!connection.accounts.some((account) => account.id === accountId)) continue;
      for (const name of ["dns", "redirects"] as const) {
        const held = tokenHoldsPermissions(token, { id: entry.zoneId, accountId }, [name]);
        if (held === null) unknown = true;
        else if (held) return "gone";
      }
    }
    return unknown ? "unknown" : "unreachable";
  }

  /** Whether `source`'s tracked zone is gone, or no token can tell and an administrator is reviewing it. */
  private forgets(source: string, entry: TrackedRedirectRule): boolean {
    const unlisted = this.unlisted(entry);
    return unlisted === "gone" || (unlisted === "unknown" && Boolean(this.context.reviewed?.includes(source)));
  }

  /** The zones still tracked for `source`, less those it forgets. */
  private liveTracked(source: string, tracked = this.context.tracked?.[source] ?? []): TrackedRedirectRule[] {
    return tracked.filter((entry) => !this.forgets(source, entry));
  }

  /** Whether a tracked zone of `source` no token can show as deleted waits for an administrator's review. */
  awaitsReview(source: string): boolean {
    return this.liveTracked(source).some((entry) => this.unlisted(entry) === "unknown");
  }

  private unlistedNotes(source: string): Change[] {
    return (this.context.tracked?.[source] ?? []).filter((entry) => this.unlisted(entry) === "unknown").map((entry) => ({
      action: "note",
      subject: "Cloudflare redirect rule",
      detail: `No Cloudflare connection lists ${entry.zoneName} any more, and no token shows whether it was deleted; once reviewed, its rule counts as gone with it`,
    }));
  }

  private logForgotten(source: string): void {
    for (const entry of this.context.tracked?.[source] ?? []) {
      const key = `${source}:${entry.zoneId}`;
      if (this.forgotten.has(key) || !this.forgets(source, entry)) continue;
      this.forgotten.add(key);
      this.logged([source], entry.zoneName, "delete", "Cloudflare redirect rule", this.unlisted(entry) === "gone"
        ? `Cloudflare zone ${entry.zoneName} no longer exists; its rule is gone with it`
        : `No Cloudflare connection lists ${entry.zoneName} any more; reviewed as deleted, with its rule`);
    }
  }

  async load(domains: string[]): Promise<void> {
    const refs = new Map<string, ZoneRef>();
    for (const domain of domains) {
      const redirect = this.redirects.get(domain);
      if (!redirect) continue;
      if (this.replacingSite(redirect)) {
        for (const ref of this.deletionRefs(domain, this.context.tracked?.[domain] ?? [])) refs.set(zoneMapKey(ref.connectionId, ref.zone.id), ref);
        continue;
      }
      const resolved = this.resolve(redirect);
      if (resolved.kind === "zone") refs.set(zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id), resolved.ref);
      else if (redirect.mode !== "local") continue;
      for (const tracked of this.liveTracked(domain)) {
        if (resolved.kind === "zone" && tracked.zoneId === resolved.ref.zone.id) continue;
        const elsewhere = this.zoneRefs.filter((ref) => ref.zone.id === tracked.zoneId && !INACTIVE_ZONES.has(ref.zone.status));
        const ref = elsewhere.find((candidate) => candidate.connectionId === tracked.connectionId) ?? this.preferred(elsewhere);
        if (ref) refs.set(zoneMapKey(ref.connectionId, ref.zone.id), ref);
      }
    }
    await Promise.all([...refs.values()].map((ref) => this.loadZone(ref)));
  }

  /** Whether a clean read of `zoneId` shows no rule for `redirect`. */
  private ruleGone(redirect: Redirect, zoneId: string, zoneName: string): boolean {
    return [...this.zones.values()].some((state) => state.ref.zone.id === zoneId && state.rulesetLoaded && !state.error
      && redirectRuleState(state.ruleset, redirect, redirectHosts(redirect.source, zoneName)).state === "create");
  }

  /**
   * Where to track `source`'s rule after this run: the selected zone once a plan
   * found the rule there, plus every earlier zone until a read of that zone
   * shows its rule is gone, or the zone itself is.
   */
  trackedRules(source: string): TrackedRedirectRule[] {
    const redirect = this.redirects.get(source);
    const seen = this.seen.get(source);
    const at = seen && { connectionId: seen.connectionId, zoneId: seen.zone.id, zoneName: seen.zone.name, accountId: seen.zone.account.id };
    this.logForgotten(source);
    const kept = this.liveTracked(source)
      .filter((tracked) => tracked.zoneId !== at?.zoneId && (!redirect || !this.ruleGone(redirect, tracked.zoneId, tracked.zoneName)))
      .map((tracked) => {
        const accountId = tracked.accountId ?? this.zoneRefs.find((ref) => ref.zone.id === tracked.zoneId)?.zone.account.id;
        return accountId ? { ...tracked, accountId } : tracked;
      });
    return at ? [at, ...kept] : kept;
  }

  private zoneView(ref: ZoneRef): ZoneView {
    const { zone } = ref;
    return {
      id: zone.id,
      name: zone.name,
      status: zone.status,
      nameServers: zone.nameServers,
      account: zone.account.name || zone.account.id,
      connection: this.connectionLabel(ref.connectionId),
      connectionId: ref.connectionId,
    };
  }

  private standInHostsFor(redirect: Redirect): string[] {
    return redirect.hosts?.length ? redirect.hosts : standInHosts(redirect.source);
  }

  /** The hosts `redirect` answers for where it resolves now. */
  private effectiveHosts(redirect: Redirect, resolved: Resolution = this.resolve(redirect)): string[] {
    if (resolved.kind === "zone") return redirectHosts(redirect.source, resolved.ref.zone.name);
    if (resolved.kind === "choose") return redirectHosts(redirect.source, resolved.name);
    return this.standInHostsFor(redirect);
  }

  /** The real CloudPanel site at `redirect`'s source or at a host it answers for, here or through a rule still tracked elsewhere. */
  replacingSite(redirect: Redirect, resolved?: Resolution): string | null {
    if (this.context.siteDomains.size === 0) return null;
    if (this.context.siteDomains.has(redirect.source)) return redirect.source;
    const hosts = this.effectiveHosts(redirect, resolved);
    for (let i = 0; i < hosts.length; i++) {
      if (this.context.siteDomains.has(hosts[i]!)) return hosts[i]!;
    }
    const tracked = this.liveTracked(redirect.source);
    for (let i = 0; i < tracked.length; i++) {
      const trackedHosts = redirectHosts(redirect.source, tracked[i]!.zoneName);
      for (let j = 0; j < trackedHosts.length; j++) {
        if (this.context.siteDomains.has(trackedHosts[j]!)) return trackedHosts[j]!;
      }
    }
    return null;
  }

  /** One problem per other redirect that answers for any of `redirect`'s hosts. */
  private overlaps(redirect: Redirect, hosts: string[]): string[] {
    if (!this.hostOwners) {
      this.hostOwners = new Map();
      for (const entry of this.context.policy.redirects) {
        for (const host of this.effectiveHosts(entry)) {
          let owners = this.hostOwners.get(host);
          if (!owners) { owners = []; this.hostOwners.set(host, owners); }
          owners.push(entry.source);
        }
      }
    }
    const shared = new Map<string, string[]>();
    for (const host of hosts) {
      const owners = this.hostOwners.get(host);
      if (!owners) continue;
      for (const other of owners) {
        if (other !== redirect.source) {
          let names = shared.get(other);
          if (!names) { names = []; shared.set(other, names); }
          names.push(host);
        }
      }
    }
    return [...shared].map(([other, names]) =>
      `${redirect.source} and ${other} both answer for ${names.join(" and ")}; keep only one of these redirects`);
  }

  private planStandInChanges(redirect: Redirect, plan: RedirectPlan): void {
    const current = this.context.standIns?.current[redirect.source];
    const hosts = this.standInHostsFor(redirect);
    if (!current) {
      plan.changes.push({
        action: "create",
        subject: "Stand-in site",
        detail: `A static site on this server for ${hosts.join(" and ")}: ${describeRedirect(redirect)}`,
      });
    } else {
      const currentHosts = current.hosts ?? standInHosts(redirect.source);
      const hostsChanged = !sameHosts(currentHosts, hosts);
      if (current.incomplete || describeRedirect(current) !== describeRedirect(redirect) || hostsChanged) {
        plan.changes.push({
          action: "update",
          subject: "Stand-in site",
          detail: hostsChanged ? `${hosts.join(" and ")}: ${describeRedirect(redirect)}` : describeRedirect(redirect),
          before: current.incomplete
            ? NOT_REDIRECTING
            : hostsChanged
              ? `${currentHosts.join(" and ")}: ${describeRedirect(current)}`
              : describeRedirect(current),
        });
      }
    }
  }

  /**
   * The rule an earlier Cloudflare zone still holds for a redirect now served
   * from this server. It `waits` for the hosts whose placeholder is left there:
   * until DNS or the operator points them here, the rule is what answers. A
   * placeholder that only hides the source's own wildcard, with the same
   * addresses as the source, is `spent` and goes with the rule when the
   * stand-in serves its host too.
   */
  private leftoverRule(redirect: Redirect, planned = false): { state: ZoneState & { ruleset: CfRuleset }; rule: CfRuleset["rules"][number]; waits: string[]; spent: CfRecord[] } | null {
    if (redirect.mode !== "local") return null;
    for (const tracked of this.liveTracked(redirect.source)) {
      const state = [...this.zones.values()].find((candidate) => candidate.ref.zone.id === tracked.zoneId);
      if (!state?.ruleset || !state.records || state.error) continue;
      const hosts = redirectHosts(redirect.source, state.ref.zone.name);
      const found = redirectRuleState(state.ruleset, redirect, hosts);
      if (found.state !== "present" && found.state !== "update") continue;
      const placeholders = placeholdersAt(state.records, hosts);
      const others = state.records.filter((record) => !placeholders.includes(record));
      const addresses = (name: string) => others.filter((record) => record.name === name && ["A", "AAAA", "CNAME"].includes(record.type)).map((record) => `${record.type} ${record.content}`).sort().join();
      const own = `*.${redirect.source}`;
      const current = this.context.standIns?.current[redirect.source];
      const served = !planned && current ? current.hosts ?? standInHosts(redirect.source) : this.standInHostsFor(redirect);
      const spent = addresses(redirect.source) && addresses(redirect.source) === addresses(own)
        ? placeholders.filter((record) => record.name !== redirect.source && served.includes(record.name) && wildcardSource(record.name, state.ref.zone.name, others)?.wildcard === own) : [];
      return { state: { ...state, ruleset: state.ruleset }, rule: found.rule, waits: placeholders.filter((record) => !spent.includes(record)).map((record) => record.name), spent };
    }
    return null;
  }

  private planLeftoverRule(redirect: Redirect, plan: RedirectPlan): void {
    const leftover = this.leftoverRule(redirect, true);
    if (!leftover) return;
    const zone = leftover.state.ref.zone.name;
    if (leftover.waits.length) {
      plan.changes.push({ action: "note", subject: "Cloudflare redirect rule", detail: `Still answers in ${zone} until ${leftover.waits.join(" and ")} ${leftover.waits.length > 1 ? "point" : "points"} at this server there, then it is deleted` });
      return;
    }
    for (const record of leftover.spent) plan.changes.push({ action: "delete", subject: `${record.type} ${record.name}`, detail: describeWebRecord(record) });
    plan.changes.push({ action: "delete", subject: "Cloudflare redirect rule", detail: `In ${zone}: ${redirect.source} points at this server now` });
  }

  private planRedirectEntry(redirect: Redirect): RedirectPlan {
    const plan: RedirectPlan = {
      domain: redirect.source,
      mode: this.context.policy.automatic ? "enforce" : "report",
      zone: null,
      changes: [],
      problems: [],
      zoneChoices: [],
    };
    this.diffs.delete(redirect.source);
    this.seen.delete(redirect.source);
    const resolved = this.resolve(redirect);
    const site = this.replacingSite(redirect, resolved);
    if (site) {
      const removal = this.removal(redirect.source);
      this.removals.set(redirect.source, removal);
      plan.replacedBy = site;
      if (redirect.besideSite || this.awaitsReview(redirect.source)) plan.held = true;
      plan.zone = removal.rule?.zone ?? null;
      plan.changes.push(...removal.changes);
      plan.problems.push(...removal.problems, ...this.failures.get(redirect.source) ?? []);
      return plan;
    }
    if (this.held.has(redirect.source) || this.awaitsReview(redirect.source)) plan.held = true;
    plan.changes.push(...this.unlistedNotes(redirect.source));
    const served = this.effectiveHosts(redirect, resolved);
    plan.problems.push(...this.overlaps(redirect, served));
    plan.problems.push(...this.failures.get(redirect.source) ?? []);

    if (resolved.kind === "local") {
      this.planStandInChanges(redirect, plan);
      this.planLeftoverRule(redirect, plan);
      return plan;
    }
    if (resolved.kind === "unreachable") {
      plan.problems.push(resolved.reason);
      return plan;
    }
    if (resolved.kind === "choose") {
      plan.problems.push(resolved.lost
        ? `The zone chosen for ${resolved.name} cannot be reached; check its connection, or choose again`
        : `${resolved.name} is reachable through more than one connection; choose which one manages it`);
      plan.zoneChoices = resolved.candidates.map((ref) => ({
        zone: resolved.name,
        connectionId: ref.connectionId,
        zoneId: ref.zone.id,
        label: `${this.connectionLabel(ref.connectionId)} · ${ref.zone.account.name || ref.zone.account.id} (${ref.zone.status})`,
      }));
      return plan;
    }

    const key = zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id);
    const state = this.zones.get(key);
    plan.zone = this.zoneView(resolved.ref);
    if (!state?.records) {
      plan.problems.push(state?.error ?? "This zone has not been read yet");
      return plan;
    }
    if (state.error) plan.problems.push(state.error);

    const hosts = redirectHosts(redirect.source, resolved.ref.zone.name);
    if (state.rulesetLoaded) {
      const found = redirectRuleState(state.ruleset, redirect, hosts);
      const detail = `${hosts.join(" and ")}: ${describeRedirect(redirect)}`;
      if (found.state === "present" || found.state === "update") this.seen.set(redirect.source, resolved.ref);
      if (found.state === "problem") plan.problems.push(found.problem);
      else if (found.state === "create") plan.changes.push({ action: "create", subject: "Cloudflare redirect rule", detail });
      else if (found.state === "update") {
        const action = redirectAction(found.rule);
        const before = [
          action ? describeRedirect(action) : found.rule.expression,
          / and not starts_with\(http\.request\.uri\.path, "\/\.well-known\/acme-challenge\/"\)\s*$/.test(found.rule.expression) && "except Let's Encrypt checks",
          losesTargetQuery(found.rule) && "loses the target's own query",
          !found.rule.enabled && "disabled",
          !isOurRedirectRef(found.rule.ref, redirect.source) && "another tool's rule, taken over in place",
        ].filter(Boolean).join(" · ");
        plan.changes.push({ action: "update", subject: "Cloudflare redirect rule", detail, before });
      }
    }

    const diff = diffPlaceholders(hosts, resolved.ref.zone.name, state.records, this.recordsIndexFor(state));
    this.diffs.set(redirect.source, diff);
    plan.problems.push(...diff.problems);
    for (const op of diff.ops) {
      const subject = `${op.record.type} ${op.record.name}`;
      if (op.action === "update") {
        plan.changes.push({
          action: "update",
          subject,
          detail: describeWebRecord(op.record),
          before: describeWebRecord(op.current!),
        });
      } else {
        plan.changes.push({ action: op.action, subject, detail: describeWebRecord(op.record) });
      }
    }

    if (this.context.standIns?.current[redirect.source]) {
      plan.changes.push({
        action: "delete",
        subject: "Stand-in site",
        detail: resolved.ref.zone.status === "active"
          ? "Deleted once the redirect is in Cloudflare"
          : `Deleted once the redirect is in Cloudflare and ${resolved.ref.zone.name} is active`,
      });
    }
    return plan;
  }

  planRedirect(redirect: Redirect): RedirectPlan {
    const plan = this.planRedirectEntry(redirect);
    if (plan.held) {
      plan.changes = plan.changes.map((change) => change.action === "note" ? change : { ...change, waits: true });
    }
    return plan;
  }

  planAll(scope?: string[]): RedirectPlan[] {
    const allowed = scope ? new Set(scope) : null;
    const plans: RedirectPlan[] = [];
    for (const redirect of this.context.policy.redirects) {
      if ((allowed && !allowed.has(redirect.source)) || this.replaced.has(redirect.source)) continue;
      plans.push(this.planRedirect(redirect));
    }
    return plans;
  }

  /** Releases held redirects whose clean plan shows nothing left to change. */
  releaseHeld(): string[] {
    return [...this.held].filter((source) => {
      const redirect = this.redirects.get(source);
      if (!redirect || this.awaitsReview(source)) return false;
      const plan = this.planRedirect(redirect);
      if (plan.problems.length || plan.changes.some((change) => change.action !== "note")) return false;
      this.held.delete(source);
      return true;
    });
  }

  /** Holds `sources` in memory so `enforce` leaves them alone until reviewed. */
  hold(sources: string[]): void {
    for (const source of sources) this.held.add(source);
  }

  private fail(domain: string, error: unknown): void {
    this.failures.set(domain, [...this.failures.get(domain) ?? [], errorMessage(error)]);
  }

  /** The redirects a write failed for in this run. */
  failed(): string[] {
    return [...this.failures.keys()];
  }

  private logged(sites: string[], zone: string, action: LogEntry["action"], subject: string, detail: string, before?: string): void {
    this.log.push({ at: new Date().toISOString(), sites, zone, action, subject, detail, ...before !== undefined && { before } });
  }

  async enforce(domains: string[]): Promise<void> {
    const scope = new Set(domains);
    const targets = this.planAll(domains)
      .filter((plan) => plan.mode === "enforce" && !plan.problems.length && !plan.held && scope.has(plan.domain));
    for (const plan of targets) {
      const redirect = this.redirects.get(plan.domain)!;
      if (plan.replacedBy) {
        await this.enforceReplacement(redirect);
        continue;
      }
      if (!plan.zone) {
        await this.enforceStandIn(redirect);
        await this.removeLeftoverRule(redirect);
        continue;
      }
      const state = this.zones.get(zoneMapKey(plan.zone.connectionId, plan.zone.id));
      if (!state) continue;
      try {
        const fresh = this.planRedirect(redirect);
        if (fresh.problems.length || fresh.held) continue;
        // Write the Single Redirect rule first so the placeholder record never answers on its own.
        await this.enforceRedirectRule(state, redirect);
        const diff = this.diffs.get(redirect.source);
        if (diff?.ops.length) await this.applyRecords(state, diff.ops, redirect.source);
        await this.retireStandIn(state, redirect);
      } catch (error) {
        this.fail(redirect.source, error);
      }
    }
  }

  private async enforceReplacement(redirect: Redirect): Promise<void> {
    const fresh = this.planRedirect(redirect);
    const removal = this.removals.get(redirect.source);
    if (!fresh.replacedBy || fresh.problems.length || !removal) return;
    const detail = `Replaced by the site ${fresh.replacedBy}`;
    try {
      await this.remove(redirect.source, removal, detail);
      this.replaced.set(redirect.source, fresh.replacedBy);
      this.logged([redirect.source], "", "delete", "Redirect", detail);
    } catch (error) {
      this.fail(redirect.source, error);
    }
  }

  private async enforceRedirectRule(state: ZoneState, redirect: Redirect): Promise<void> {
    const api = this.apis.get(state.ref.connectionId)!;
    const zoneId = state.ref.zone.id;
    const hosts = redirectHosts(redirect.source, state.ref.zone.name);
    const ruleset = state.ruleset;
    const found = redirectRuleState(ruleset, redirect, hosts);
    if (found.state === "present" || found.state === "problem") return;
    const wanted = wantedRedirectRule(redirect, hosts);
    let updated: CfRuleset;
    if (!ruleset) updated = await api.createEntrypoint(zoneId, REDIRECT_PHASE, [wanted]);
    else if (found.state === "create") updated = await api.addRule(zoneId, REDIRECT_PHASE, ruleset.id, wanted);
    else {
      try {
        updated = await api.updateRule(zoneId, REDIRECT_PHASE, ruleset.id, found.rule.id, wanted);
      } catch (error) {
        // Should Cloudflare keep a rule's own ref, the rule is still found by its hosts on every check.
        if (!(error instanceof ProviderError) || error.status !== 400 || !found.rule.ref || found.rule.ref === wanted.ref) throw error;
        updated = await api.updateRule(zoneId, REDIRECT_PHASE, ruleset.id, found.rule.id, { ...wanted, ref: found.rule.ref });
      }
    }
    state.ruleset = updated;
    state.rulesetLoaded = true;
    const action = found.state === "update" ? redirectAction(found.rule) : null;
    const lost = found.state === "update" && losesTargetQuery(found.rule) ? " · loses the target's own query" : "";
    this.logged(
      [redirect.source],
      state.ref.zone.name,
      found.state,
      "Cloudflare redirect rule",
      `${hosts.join(" and ")}: ${describeRedirect(redirect)}`,
      action ? `${describeRedirect(action)}${lost}` : undefined,
    );
  }

  private async applyRecords(state: ZoneState, ops: RecordOp[], source: string): Promise<void> {
    const api = this.apis.get(state.ref.connectionId)!;
    let records = [...(state.records ?? [])];
    for (const op of ops) {
      if (op.action === "create") {
        const created = await api.createRecord(state.ref.zone.id, op.record, RECORD_COMMENT);
        records.push(created);
        this.logged([source], state.ref.zone.name, "create", `${op.record.type} ${op.record.name}`, describeWebRecord(op.record));
      } else if (op.action === "update") {
        const updated = await api.updateRecord(state.ref.zone.id, op.current!.id, op.record);
        records = records.map((entry) => entry.id === updated.id ? updated : entry);
        this.logged(
          [source],
          state.ref.zone.name,
          "update",
          `${op.record.type} ${op.record.name}`,
          describeWebRecord(op.record),
          describeWebRecord(op.current!),
        );
      } else {
        await api.deleteRecord(state.ref.zone.id, op.current!.id);
        records = records.filter((entry) => entry.id !== op.current!.id);
        this.logged([source], state.ref.zone.name, "delete", `${op.record.type} ${op.record.name}`, describeWebRecord(op.record));
      }
      state.records = records;
    }
  }

  private async retireStandIn(state: ZoneState, redirect: Redirect): Promise<void> {
    const standIns = this.context.standIns;
    if (!standIns?.current[redirect.source] || state.ref.zone.status !== "active") return;
    const plan = this.planRedirect(redirect);
    if (plan.problems.length || plan.changes.some((change) => change.action !== "note" && change.subject !== "Stand-in site")) return;
    await standIns.remove(redirect.source);
    delete standIns.current[redirect.source];
    this.logged([redirect.source], "", "delete", "Stand-in site", "The redirect is served by Cloudflare now");
  }

  private async removeLeftoverRule(redirect: Redirect): Promise<void> {
    const leftover = this.leftoverRule(redirect);
    if (!leftover || leftover.waits.length || !this.context.standIns?.current[redirect.source] || this.failures.has(redirect.source)) return;
    const { state: { ref, ruleset }, rule, spent } = leftover;
    const zone = this.zones.get(zoneMapKey(ref.connectionId, ref.zone.id))!;
    try {
      for (const record of spent) {
        await this.apis.get(ref.connectionId)!.deleteRecord(ref.zone.id, record.id);
        zone.records = zone.records!.filter((entry) => entry.id !== record.id);
        this.logged([redirect.source], ref.zone.name, "delete", `${record.type} ${record.name}`, "The redirect is served from this server now");
      }
      await this.apis.get(ref.connectionId)!.deleteRule(ref.zone.id, REDIRECT_PHASE, ruleset.id, rule.id);
      zone.ruleset = { ...ruleset, rules: ruleset.rules.filter((entry) => entry.id !== rule.id) };
      this.logged([redirect.source], ref.zone.name, "delete", "Cloudflare redirect rule", "The redirect is served from this server now");
    } catch (error) {
      this.fail(redirect.source, error);
    }
  }

  private async enforceStandIn(redirect: Redirect): Promise<void> {
    const standIns = this.context.standIns;
    if (!standIns) return;
    const current = standIns.current[redirect.source];
    const hosts = this.standInHostsFor(redirect);
    const currentHosts = current ? current.hosts ?? standInHosts(redirect.source) : [];
    const hostsChanged = Boolean(current) && !sameHosts(currentHosts, hosts);
    try {
      if (!current) await standIns.create(redirect, hosts);
      else if (current.incomplete || describeRedirect(current) !== describeRedirect(redirect) || hostsChanged) await standIns.update(redirect, hosts);
      else return;
      standIns.current[redirect.source] = {
        target: redirect.target,
        status: redirect.status,
        keepPath: redirect.keepPath,
        keepQuery: redirect.keepQuery,
        hosts,
      };
      const before = !current
        ? undefined
        : current.incomplete
          ? NOT_REDIRECTING
          : hostsChanged
            ? `${currentHosts.join(" and ")}: ${describeRedirect(current)}`
            : describeRedirect(current);
      const detail = hostsChanged ? `${hosts.join(" and ")}: ${describeRedirect(redirect)}` : describeRedirect(redirect);
      this.logged([redirect.source], "", current ? "update" : "create", "Stand-in site", detail, before);
    } catch (error) {
      this.fail(redirect.source, error);
    }
  }

  // -------------------------------------------------------------------------
  // Leftover Cloudflare rule cleanup & rule discovery
  // -------------------------------------------------------------------------

  /** Active Cloudflare zones that could hold a Single Redirect rule for `source`, deduplicated by physical zone ID. */
  private cloudflareRedirectZones(source: string, tracked: TrackedRedirectRule[]): ZoneRef[] {
    const matching = this.zoneRefs.filter((ref) =>
      !INACTIVE_ZONES.has(ref.zone.status) && (source === ref.zone.name || source.endsWith(`.${ref.zone.name}`)));
    if (!matching.length) return [];
    const longest = Math.max(...matching.map((ref) => ref.zone.name.length));
    const candidates = matching.filter((ref) => ref.zone.name.length === longest || tracked.some((entry) => entry.zoneId === ref.zone.id));
    const byZoneId = new Map<string, ZoneRef[]>();
    for (const ref of candidates) {
      byZoneId.set(ref.zone.id, [...byZoneId.get(ref.zone.id) ?? [], ref]);
    }
    return [...byZoneId.values()].map((group) =>
      group.find((ref) => tracked.some((entry) => entry.zoneId === ref.zone.id && entry.connectionId === ref.connectionId))
      ?? this.preferred(group)!);
  }

  /** One reference per distinct zone that could hold `source`'s rule: the selected zone, the longest matches, and the tracked zones. */
  private deletionRefs(source: string, tracked: TrackedRedirectRule[]): ZoneRef[] {
    const refs = new Map<string, ZoneRef>();
    const redirect = this.redirects.get(source);
    const resolved = redirect && this.resolve(redirect);
    if (resolved?.kind === "zone") refs.set(resolved.ref.zone.id, resolved.ref);
    for (const ref of this.cloudflareRedirectZones(source, tracked)) {
      if (!refs.has(ref.zone.id)) refs.set(ref.zone.id, ref);
    }
    return [...refs.values()];
  }

  /** Reads every Cloudflare zone needed to check whether deleting or replacing `source` must also remove a Single Redirect rule. */
  async loadRedirectDeletion(source: string, tracked: TrackedRedirectRule[]): Promise<void> {
    await Promise.all(this.deletionRefs(source, tracked).map((ref) => this.loadZone(ref)));
  }

  /**
   * The Cloudflare Single Redirect rule deleting or replacing `source` would remove;
   * null when every zone that could hold one was read and none does. Inspects the
   * selected zone, the longest matching zones and the tracked zones, even when
   * `mode === "local"` or a stand-in serves it.
   */
  redirectRuleOf(
    source: string,
    tracked: TrackedRedirectRule[],
  ): FoundRule | { problem: string } | null {
    const redirect = this.redirects.get(source);
    if (!redirect) return null;
    const failure = this.discoveryFailure();
    if (failure) return { problem: failure };
    const resolved = this.resolve(redirect);
    if (resolved.kind === "unreachable") return { problem: resolved.reason };
    if (resolved.kind === "choose") {
      return { problem: `${resolved.name} is reachable through more than one connection; choose which one manages it` };
    }
    const unreachable = tracked.find((entry) => this.unlisted(entry) === "unreachable");
    if (unreachable) {
      return {
        problem: `${unreachable.zoneName}, where the Cloudflare rule for ${source} was last seen, is not reachable through any Cloudflare connection; connect a token that reaches it so Redirects can check for the rule`,
      };
    }

    const hits: FoundRule[] = [];
    for (const ref of this.deletionRefs(source, tracked)) {
      const state = this.zones.get(zoneMapKey(ref.connectionId, ref.zone.id));
      if (!state?.rulesetLoaded || state.error) return { problem: state?.error ?? `${ref.zone.name} could not be read` };
      const found = redirectRuleState(state.ruleset, redirect, redirectHosts(source, ref.zone.name));
      if (found.state === "problem") return { problem: found.problem };
      if (found.state !== "create" && state.ruleset) hits.push({ zone: this.zoneView(ref), rulesetId: state.ruleset.id, rule: found.rule });
    }
    if (hits.length > 1) {
      return { problem: `Cloudflare redirect rules for ${source} exist in more than one zone (${hits.map((hit) => hit.zone.name).join(", ")}); remove the extra rule in Cloudflare first` };
    }
    return hits[0] ?? null;
  }

  /**
   * What removing `source` deletes, from zones `loadRedirectDeletion` or `load`
   * read: its rule, its placeholder records, and its stand-in.
   * A rule that cannot be read leaves a problem and nothing to delete.
   */
  removal(source: string): Removal {
    const tracked = this.context.tracked?.[source] ?? [];
    const standIn = Boolean(this.context.standIns?.current[source]);
    const removal: Removal = { rule: null, records: [], standIn, changes: this.unlistedNotes(source), problems: [] };
    const found = this.redirectRuleOf(source, tracked);
    if (found && "problem" in found) {
      removal.problems.push(found.problem);
      return removal;
    }
    if (found) {
      removal.rule = found;
      const params = found.rule.action_parameters as {
        from_value?: { status_code?: number; target_url?: { value?: string; expression?: string } };
      } | undefined;
      const fromValue = params?.from_value;
      const target = fromValue?.target_url?.value ?? fromValue?.target_url?.expression ?? "";
      const summary = fromValue?.status_code && target ? `${fromValue.status_code} to ${target}` : found.rule.description || found.rule.expression;
      removal.changes.push({ action: "delete", subject: "Cloudflare redirect rule", detail: summary });
    }
    // A placeholder is the redirect's only beside its rule, in the zone that holds it.
    const ruleRef = found && this.deletionRefs(source, tracked).find((ref) => ref.zone.id === found.zone.id);
    if (ruleRef) {
      const records = this.zones.get(zoneMapKey(ruleRef.connectionId, ruleRef.zone.id))?.records ?? [];
      for (const record of placeholdersAt(records, redirectHosts(source, ruleRef.zone.name))) {
        removal.records.push({ ref: ruleRef, record });
        removal.changes.push({ action: "delete", subject: `${record.type} ${record.name}`, detail: describeWebRecord(record) });
      }
    }
    if (standIn) {
      const hosts = this.context.standIns!.current[source]!.hosts ?? standInHosts(source);
      removal.changes.push({ action: "delete", subject: "Stand-in site", detail: `Static site on this server for ${hosts.join(" and ")}` });
    }
    return removal;
  }

  /** What replacing `source` deletes, as its plan found it. */
  replacementOf(source: string): Removal | undefined {
    return this.removals.get(source);
  }

  /**
   * Deletes what `removal` lists: placeholders, then the rule that marks them
   * the redirect's, so a failure leaves that mark for the retry; then the
   * stand-in. Never touches a site Redirects does not own.
   */
  async remove(source: string, removal: Removal, detail: string): Promise<void> {
    this.logForgotten(source);
    for (const { ref, record } of removal.records) {
      await this.apis.get(ref.connectionId)!.deleteRecord(ref.zone.id, record.id);
      const state = this.zones.get(zoneMapKey(ref.connectionId, ref.zone.id));
      if (state?.records) state.records = state.records.filter((entry) => entry.id !== record.id);
      this.logged([source], ref.zone.name, "delete", `${record.type} ${record.name}`, detail);
    }
    if (removal.rule) {
      const { zone, rulesetId, rule } = removal.rule;
      await this.apis.get(zone.connectionId)!.deleteRule(zone.id, REDIRECT_PHASE, rulesetId, rule.id);
      const state = this.zones.get(zoneMapKey(zone.connectionId, zone.id));
      if (state?.ruleset) state.ruleset = { ...state.ruleset, rules: state.ruleset.rules.filter((entry) => entry.id !== rule.id) };
      this.logged([source], zone.name, "delete", "Cloudflare redirect rule", detail);
    }
    const standIns = this.context.standIns;
    if (removal.standIn && standIns?.current[source]) {
      await standIns.remove(source);
      delete standIns.current[source];
      this.logged([source], "", "delete", "Stand-in site", detail);
    }
  }

  /** Whole-host redirect rules in every Cloudflare zone the connections reach, each zone read through the first connection that may. */
  async findRedirects(): Promise<{ redirects: FoundRedirect[]; notes: string[] }> {
    const zones = new Map<string, ZoneRef[]>();
    for (const ref of this.zoneRefs) {
      if (!INACTIVE_ZONES.has(ref.zone.status)) zones.set(ref.zone.id, [...zones.get(ref.zone.id) ?? [], ref]);
    }
    const read = await Promise.all([...zones.values()].map(async (refs): Promise<{ ref: ZoneRef; rules: CfRuleset["rules"] } | { ref: ZoneRef; error: string }> => {
      let first = "";
      for (const ref of refs) {
        try {
          return { ref, rules: (await this.apis.get(ref.connectionId)!.entrypoint(ref.zone.id, REDIRECT_PHASE))?.rules ?? [] };
        } catch (error) { first ||= errorMessage(error); }
      }
      return { ref: refs[0]!, error: first };
    }));
    const redirects = new Map<string, FoundRedirect>();
    const failed = new Map<string, string[]>();
    for (const entry of read) {
      if ("error" in entry) {
        failed.set(entry.error, [...failed.get(entry.error) ?? [], entry.ref.zone.name]);
        continue;
      }
      for (const rule of entry.rules) {
        const found = foundRedirect(rule, entry.ref.zone.name);
        if (found && !redirects.has(found.source)) redirects.set(found.source, found);
      }
    }
    return {
      redirects: [...redirects.values()].sort((a, b) => compareAscii(a.source, b.source)),
      notes: [...failed].map(([error, names]) => `${names.length === 1 ? names[0] : `${names.length} zones`} could not be read: ${error}`),
    };
  }
}
