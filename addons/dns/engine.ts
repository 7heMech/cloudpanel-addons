/**
 * One pass over Cloudflare and Mailcow: find what every connection can reach,
 * read the zones the fleet's sites live in, work out each site's plan, and --
 * once DNS is Automatic -- carry it out.
 *
 * Planning is synchronous over what was read, so the same pass can plan,
 * write, and plan again for its report without reading everything twice.
 */
import { errorMessage } from "../../lib/errors";
import { getDomain } from "tldts";
import type { Addresses } from "./addresses";
import type { TokenAccess } from "../../lib/cloudflare/access";
import { PERMISSIONS, type PermissionName } from "../../lib/cloudflare/tokens";
import {
  INACTIVE_ZONES, indexActiveZones, resolveZoneMatch, tokenHoldsPermissions, zoneMapKey, type PlanChange, type PlanLogEntry,
} from "../../lib/cloudflare/store";
export { zoneMapKey };
import { type ApiFetch, ProviderError } from "../../lib/provider-http";
import { failAction } from "../../lib/action";
import { CloudflareDnsProvider } from "./cloudflare-provider";
import { aclAllows, MailcowApi, type MailcowDkim } from "./mailcow";
import { dmarcLoss, dmarcParentLoss, isDmarcRow, isPublishedDmarc, readDmarc } from "./dmarc";
import { composeProfiles, type AccountRef, type Policy, type Profile, type Secrets } from "./model";
import { deleteRule, describePanelRule, PanelAcmeRules, recordsAndRules, ruleRemoval, type Refusals, type RuleRemoval, type TrackedRule } from "./panel-acme";
import { PowerDnsProvider } from "./powerdns";
import {
  PROVIDER_LABELS, type DnsAccount, type DnsProvider, type DnsRecord, type DnsZone, type ProviderKind,
  type RecordOp, type RecordWrite,
} from "./provider";
import {
  canonical, claimedBy, describeRecord, diffRecords, normalizeRenderedForProvider, renderProfile, sameRecord, ZoneRecordIndex,
  type Claim, type Diff, type Rendered, type SiteVars,
} from "./records";
import { isSpf, spfNames } from "./spf";
import { best, judge, rowsAsPublished, type Comparison, type SiteFit } from "./takeover";
import { recordsAtInLayers, wildcardSourceLayered, type RecordLayer } from "../../lib/dns-name";
import {
  isSafeVerificationTxtRecord, MAX_VERIFICATION_TXT_RECORDS, txtRecordKey,
} from "./verification-txt";

const RECORD_COMMENT = "Managed by CloudPanel DNS";

export interface PanelSite {
  id: number;
  domain: string;
  type: string;
  /** Its site user; absent for a DNS-only domain. */
  user?: string;
  /** When CloudPanel created it, in milliseconds. */
  createdAt: number;
  /** Still on the self-signed certificate CloudPanel creates a site with. */
  selfSigned: boolean;
  /** Certificate PEM from CloudPanel's `certificate` table when available. */
  certificatePem?: string | null;
  cloudflareOnly: boolean;
  /** Set for a domain an administrator added with no CloudPanel site, planned beside the sites. */
  dnsOnly?: true;
  /** Set for the panel hostname, planned beside the sites too. */
  panel?: true;
}

export interface ConnectionReport {
  id: string;
  label: string;
  provider?: ProviderKind;
  active: boolean;
  status: string;
  accounts: DnsAccount[];
  zones: number;
  /** Active or pending zone names this connection reaches, for picking a zone on the page. */
  zoneNames?: string[];
  error: string | null;
  /** What the token holds, read with the check; absent before its first one. */
  token?: TokenAccess;
  /** Permissions Cloudflare refused the token, by label. */
  refused?: string[];
  /** Permissions the run saw work, never stored. */
  allowed?: string[];
  /** The provider could not be asked, so the last check stands; never stored. */
  transient?: true;
}

interface ZoneRef {
  zone: DnsZone;
  connectionId: string;
  provider: ProviderKind;
}

interface ZoneView {
  id: string;
  name: string;
  status: string;
  nameServers: string[];
  account: string;
  connection: string;
  connectionId?: string;
  provider?: ProviderKind;
  /** The connection's token is known not to write its records. */
  readOnly?: true;
}

export type Change = PlanChange;

/** One write DNS made, for the page's change log. */
export interface LogEntry extends PlanLogEntry {
  /** What the write followed, where the cause of the run does not say it. */
  why?: string;
}

/** An address of this server that took another's place. */
export interface AddressMove {
  from: string;
  to: string;
  /** The server gave `from` up, so an SPF record is to name `to` instead. */
  gone: boolean;
}

export type PanelProxy = "record" | "wildcard" | "tunnel";

export interface SitePlan {
  domain: string;
  httpProfileId: string | null;
  mailProfileId: string | null;
  /** Whether DNS writes this plan: Automatic, or a review being confirmed. */
  mode: "report" | "enforce";
  zone: ZoneView | null;
  changes: Change[];
  /** What keeps this site from being planned or enforced at all. */
  problems: string[];
  /** Where two connections reach this site's zone and one has to be chosen. */
  zoneChoices: { zone: string; connectionId: string; zoneId: string; label: string }[];
  /** The names a certificate can be requested for once DNS is in place. */
  certificateNames: string[];
  /** The names its changes take off a Cloudflare Tunnel, for which all of them wait outside a review. */
  tunneled?: string[];
  /** A new site whose other changes wait for an administrator's review. */
  held?: true;
  /** The connection DNS would create this entry's zone through, while no connection reaches one. */
  newZoneIn?: string;
  /** No connection has its zone and none may create it, for certain: what only could not be read or is still to be chosen is not that. */
  noZone?: true;
  /** The panel hostname. */
  panel?: true;
  /** The zone wildcard that covers this entry's own address records, when explicit ones are omitted. */
  wildcard?: string;
  /** Why a matching wildcard in the zone cannot cover this entry (RFC 4592). */
  wildcardBlocked?: string;
  /** What proxies the panel hostname through Cloudflare now, before this plan's changes. */
  proxied?: PanelProxy;
  /** As planned, the panel hostname's record shows this server's address. */
  shows?: true;
  /** The DMARC the domain has, in a few words, once its zone is read. */
  dmarc?: string;
}

/** A plan's changes without its notes, which write nothing. */
export const writesOf = (plan: Pick<SitePlan, "changes">): Change[] => plan.changes.filter((change) => change.action !== "note");

/** Whether DNS has a zone to create through a connection, or is set to put new ones there; until then its token needs no permission for it. */
export function createsZones(policy: Pick<Policy, "createIn">, plans: Record<string, Pick<SitePlan, "newZoneIn">>, connectionId: string): boolean {
  return policy.createIn?.connectionId === connectionId || Object.values(plans).some((plan) => plan.newZoneIn === connectionId);
}

export interface ManagedRecords {
  zoneId: string;
  zoneName: string;
  connectionId: string;
  records: DnsRecord[];
  /** The rules for Let's Encrypt of the panel hostname, which the domain is or was. */
  rules?: TrackedRule[];
}

export interface RunContext {
  policy: Policy;
  secrets: Secrets;
  sites: PanelSite[];
  addresses: Addresses;
  moves?: AddressMove[];
  fetch?: ApiFetch;
  /** When each provider asked to be left alone until, carried between runs. */
  backoff: { cloudflare: number; mailcow: number; powerdns?: number };
  /** Whether CloudPanel serves an issued certificate for the panel hostname, so Cloudflare may proxy it. */
  panelProxied?: boolean;
  /** What Cloudflare refused of the panel hostname's rules when they were last tried, which the plan then goes without. */
  panelRefused?: Refusals;
  /** An administrator agreed that the panel hostname shows this server's address on Cloudflare. */
  panelShown?: boolean;
  /** CloudPanel's custom domain, whichever entry or profile row covers it. */
  panelDomain?: string;
  /** Each connection's token as the last check read it, for a run that does not read it again. */
  tokens?: Record<string, TokenAccess | undefined>;
  /** What DNS wrote or found as wanted at each domain, as last recorded. */
  managed?: Record<string, ManagedRecords>;
  /** Plan what an administrator is about to be shown, in which nothing waits for a review. */
  review?: boolean;
  /** Plan and enforce only the panel hostname without touching other sites or their zone settings (works in Ask first too). */
  panelOnly?: boolean;
}

export const PANEL_PROFILE_ID = "panel-hostname";

/** What the panel hostname is held to: its addresses here. Whether they are proxied is for its plan to say. */
export function panelProfile(): Profile {
  const row = (type: "A" | "AAAA", content: string) => ({ type, name: "{domain}", content, proxied: false, ttl: 1, priority: null, apexOnly: false });
  return {
    id: PANEL_PROFILE_ID, name: "CloudPanel's domain", role: "http", records: [row("A", "{ipv4}"), row("AAAA", "{ipv6}")], mailcow: false,
  };
}

interface ZoneState {
  ref: ZoneRef;
  records: DnsRecord[] | null;
  error: string | null;
  recordsIndex?: { source: DnsRecord[]; index: ZoneRecordIndex<DnsRecord> };
}

interface MailState {
  exists: boolean;
  dkim: MailcowDkim | null;
}

type Resolution =
  | { kind: "zone"; ref: ZoneRef }
  | { kind: "missing"; name: string; createIn: AccountRef | null; accounts: number }
  | { kind: "choose"; candidates: ZoneRef[]; name: string; lost?: boolean }
  | { kind: "unreachable"; reason: string };

const MAILCOW_PLACEHOLDER = /\{mailcow\./;
/** Why a delegated user may not, without naming CloudPanel's domain. */
export const MOVES_PANEL = "That would change where another name here leads; ask an administrator to do it";
const SENDER_PERMISSION = "Mailcow sender permission";

interface Waiting {
  ops: Set<RecordOp>;
  /** The names of those. */
  names: Set<string>;
  /** Some wait for more than what they show of the panel hostname. */
  holds: boolean;
}

interface EnforceOptions {
  createZones?: boolean;
  allowRecordName?: (name: string) => boolean;
  onSkippedRecord?: (op: RecordOp) => void;
}

interface SiblingPlan {
  zoneKey: string;
  zoneName: string;
  records: RecordWrite[];
  wildcardClaims: Claim[];
}

type Siblings = Map<string, SiblingPlan>;

interface ZoneSiblingIndex {
  index: ZoneRecordIndex<RecordWrite>;
  ownerOf: Map<RecordWrite, string>;
  wildcardClaims: { owner: string; claim: Claim }[];
}

interface IndexedSiblings {
  readonly indexed: true;
  readonly byZone: Map<string, ZoneSiblingIndex>;
}

/**
 * Per-site invariant inputs cached strictly for the three synchronous passes of
 * one `planAll()` call, then discarded. Nothing read here mutates during `planAll()`.
 */
interface SitePlanCache {
  http: Profile | null;
  mail: Profile | null;
  profile: Profile | null;
  resolved?: Resolution;
  renderedKey?: string;
  rendered?: Rendered;
  httpNames?: Set<string>;
}

function indexSiblings(siblings: Siblings | undefined): IndexedSiblings | undefined {
  if (!siblings || siblings.size === 0) return undefined;
  const byZone = new Map<string, ZoneSiblingIndex>();
  for (const [domain, sibling] of siblings) {
    if (sibling.records.length === 0 && sibling.wildcardClaims.length === 0) continue;
    let entry = byZone.get(sibling.zoneKey);
    if (!entry) {
      entry = { index: new ZoneRecordIndex(sibling.zoneName), ownerOf: new Map(), wildcardClaims: [] };
      byZone.set(sibling.zoneKey, entry);
    }
    for (let i = 0; i < sibling.records.length; i++) {
      let record = sibling.records[i]!;
      if (entry.ownerOf.has(record)) record = { ...record };
      entry.ownerOf.set(record, domain);
      entry.index.add(record);
    }
    for (let i = 0; i < sibling.wildcardClaims.length; i++) {
      entry.wildcardClaims.push({ owner: domain, claim: sibling.wildcardClaims[i]! });
    }
  }
  return byZone.size ? { indexed: true, byZone } : undefined;
}

/** A zone as it is, which its index is, or as some operations leave it. A planned record has no ID yet. */
type Zone = Pick<ZoneRecordIndex<RecordWrite & { id?: string }>, "zone" | "layers">;

/** Whether an operation touches only names that `allowed` accepts. */
const staysWithin = ({ record, current }: RecordOp, allowed: (name: string) => boolean = () => true): boolean => allowed(record.name) && (!current || allowed(current.name));

/** The write of a TXT record of which only the name matters. */
export const createsTxt = (name: string): RecordOp => ({ action: "create", record: { type: "TXT", name, content: "", proxied: false, ttl: 1, priority: null } });

const ADDRESS_TYPES = new Set(["A", "AAAA"]);
/** The records that lead a visitor somewhere. */
const WEB_TYPES = new Set(["A", "AAAA", "CNAME"]);
/** What a change that ends a tunnel for `names` says. */
export const offTunnel = (names: string[]): string => `Takes ${names.join(", ")} off the Cloudflare Tunnel`;

const isTunnel = ({ type, content }: RecordWrite): boolean => type === "CNAME" && canonical(type, content).endsWith(".cfargotunnel.com");

/** Whether Cloudflare answers for a record's name, so that what it leads to stays hidden. */
const isHidden = (record: RecordWrite): boolean => record.proxied || isTunnel(record);

/** More than any chain that works; one that is longer is a loop. */
const MAX_CNAMES = 10;

/** The web records that answer for `name`: its own, or else those of the wildcard that covers it. */
function answering(name: string, { zone, layers }: Zone): RecordWrite[] {
  const own = recordsAtInLayers(name, layers);
  const at = own.length ? own : wildcardSourceLayered(name, zone, layers)?.records ?? [];
  return at.filter(({ type }) => WEB_TYPES.has(type));
}

/** What answers for `name`, then for each name in the zone that a CNAME leads on to. */
function trail(name: string, zone: Zone, hops = MAX_CNAMES): RecordWrite[][] {
  const at = answering(name, zone);
  const target = at[0]?.type === "CNAME" ? canonical("CNAME", at[0].content) : "";
  return hops && (target === zone.zone || target.endsWith(`.${zone.zone}`)) ? [at, ...trail(target, zone, hops - 1)] : [at];
}

const onTunnel = (name: string, zone: Zone): boolean => trail(name, zone).flat().some(isTunnel);

/** The wildcard that gives `name` an address; one that only carries TXT or MX gives none. */
const addressWildcard = (name: string, zone: Zone): string | undefined => answering(name, zone).find((record) => record.name !== name)?.name;

/** How the panel hostname is written on a provider with a proxy, and what proxies it now. */
interface PanelProxying {
  by: PanelProxy | null;
  proxied: boolean;
  kept: boolean;
}

/** What proxies `name` through Cloudflare, if anything does. One proxied record proxies all of its name. */
function proxiedBy(name: string, zone: Zone): PanelProxy | null {
  const at = answering(name, zone);
  if (!at.some(isHidden)) return null;
  if (at[0]!.name !== name) return "wildcard";
  return at.some(isTunnel) ? "tunnel" : "record";
}

/** What anyone can look up for `name`: nothing while Cloudflare answers for it, by its proxy or a tunnel, and what its target shows for a CNAME within the zone. */
function shownAt(name: string, zone: Zone): string[] {
  const steps = trail(name, zone);
  return steps.flat().some(isHidden) ? [] : steps.at(-1)!.map((record) => canonical(record.type, record.content));
}

/** A zone once `ops` are written, laid over what it holds so that nothing is indexed again. */
function written({ zone, layers }: Zone, ops: readonly RecordOp[]): Zone {
  const gone = new Set(ops.map(({ current }) => current?.id));
  return { zone, layers: [
    ...layers.map((layer) => ({ ...layer, exclude: ({ id }: { id?: string }) => gone.has(id) })),
    { kind: "list", records: ops.filter(({ action }) => action !== "delete").map(({ record }) => record) },
  ] };
}

const webNamesOf = (ops: readonly RecordOp[]): string[] => ops.filter(({ record }) => WEB_TYPES.has(record.type)).map(({ record }) => record.name);

/** The states a zone goes through while `ops` are written in turn. */
const stages = (zone: Zone, ops: readonly RecordOp[]): Zone[] => ops.map((_, index) => written(zone, ops.slice(0, index + 1)));

/**
 * Whether writing `ops` in turn shows something at `name` that the zone does
 * not: the one rule no write may break for the panel hostname, unless an
 * administrator agreed.
 */
function newlyShows(name: string, zone: Zone, ops: readonly RecordOp[]): boolean {
  const before = new Set(shownAt(name, zone));
  return stages(zone, ops).some((then) => shownAt(name, then).some((content) => !before.has(content)));
}

function withProxy(rendered: Rendered, proxied = false): Rendered {
  return !proxied ? rendered : { ...rendered, records: rendered.records.map((record) => ({ ...record, proxied: true })) };
}

export class DnsRun {
  readonly connections: ConnectionReport[] = [];
  /** What this run wrote, in the order it was written. */
  readonly log: LogEntry[] = [];
  private readonly zoneRefs: ZoneRef[] = [];
  private zoneRefsIndexedLen = -1;
  private activeZonesByName = new Map<string, ZoneRef[]>();
  private readonly zones = new Map<string, ZoneState>();
  private readonly createdZoneInfo = new Map<string, string[]>();
  /** `ipv6For`'s answer for a zone as last read or written. */
  private readonly heldIpv6 = new WeakMap<DnsRecord[], string | null>();
  private readonly mail = new Map<string, MailState | { error: string }>();
  private readonly acl = new Map<string, string[] | null | { error: string }>();
  private sourceDkim: MailcowDkim | null | { error: string } | undefined;
  private readonly failures = new Map<string, string[]>();
  private readonly diffs = new Map<string, Diff>();
  /** The DMARC losses an administrator confirmed; null while their review is being planned. */
  private confirmed: Set<string> | null;
  /** The names an administrator confirmed to take off a Cloudflare Tunnel, whichever site's records do it. */
  private confirmedOff = new Set<string>();
  /**
   * Whether the panel hostname may show this server's address on Cloudflare
   * where it did not: in a plan for review, and after one that said so was
   * confirmed. Any other run leaves that for a review.
   */
  private mayShow: boolean;
  /** What of each entry's last plan waits for a review. */
  private readonly waiting = new Map<string, Waiting>();
  /** Names a planned site intentionally skipped (such as a tunneled panel CNAME), kept out of orphan deletion. */
  private readonly protectedNames = new Map<string, string[]>();
  private readonly providers = new Map<string, DnsProvider>();
  private readonly connectionMeta: { id: string; label: string; provider: ProviderKind }[];
  private readonly connectionMetaById: Map<string, { id: string; label: string; provider: ProviderKind }>;
  private readonly httpProfilesById: Map<string, Profile>;
  private readonly mailProfilesById: Map<string, Profile>;
  private readonly mailcow: MailcowApi | null;
  private readonly cloudflareBackoff: { until: number };
  private readonly powerdnsBackoff: { until: number };
  private readonly mailcowBackoff: { until: number };
  private readonly held: Set<string>;
  /** CloudPanel's sites, then the DNS-only domains. */
  readonly entries: PanelSite[];
  private readonly panelHost: string | null;
  /** The panel hostname's rules, once read: in an active Cloudflare zone, and with no tunnel at the name. */
  private panelRules: PanelAcmeRules | null = null;
  /** What Cloudflare refused of those rules, whether before this run or in it. */
  readonly panelRefused: Refusals;
  /** This run wrote one of those rules, which takes Cloudflare some seconds to apply everywhere. */
  panelRulesWritten = false;

  constructor(private readonly context: RunContext) {
    const siteDomains = new Set(context.sites.map((site) => site.domain));
    const dnsOnly = context.policy.domains.filter((domain) => !siteDomains.has(domain));
    const host = context.policy.panelHost;
    // A site or domain of the same name is that entry's, and the panel hostname waits.
    this.panelHost = host && !siteDomains.has(host) && !dnsOnly.includes(host) ? host : null;
    this.entries = [
      ...context.sites,
      ...dnsOnly.map((domain) => ({ id: 0, domain, type: "domain", createdAt: 0, selfSigned: false, cloudflareOnly: false, dnsOnly: true as const })),
      ...this.panelHost ? [{ id: 0, domain: this.panelHost, type: "panel", createdAt: 0, selfSigned: false, cloudflareOnly: false, panel: true as const }] : [],
    ];
    this.cloudflareBackoff = { until: context.backoff.cloudflare };
    this.powerdnsBackoff = { until: context.backoff.powerdns ?? 0 };
    this.mailcowBackoff = { until: context.backoff.mailcow };
    this.held = new Set(context.policy.held);
    this.panelRefused = { ...context.panelRefused };
    this.confirmed = context.review ? null : new Set();
    this.mayShow = Boolean(context.review || context.panelShown);
    const powerdnsConnections = context.policy.powerdns ?? [];
    this.connectionMeta = [
      ...context.policy.connections.map((connection) => ({ id: connection.id, label: connection.label, provider: "cloudflare" as const })),
      ...powerdnsConnections.map((connection) => ({ id: connection.id, label: connection.label, provider: "powerdns" as const })),
    ];
    this.connectionMetaById = new Map(this.connectionMeta.map((meta) => [meta.id, meta]));
    this.httpProfilesById = new Map();
    this.mailProfilesById = new Map();
    for (const profile of context.policy.profiles) {
      if (profile.role === "http" && !this.httpProfilesById.has(profile.id)) this.httpProfilesById.set(profile.id, profile);
      else if (profile.role === "mail" && !this.mailProfilesById.has(profile.id)) this.mailProfilesById.set(profile.id, profile);
    }
    for (const connection of context.policy.connections) {
      const token = context.secrets.cloudflare[connection.id];
      if (token) this.providers.set(connection.id, new CloudflareDnsProvider(token, context.fetch, this.cloudflareBackoff));
    }
    for (const connection of powerdnsConnections) {
      const apiKey = context.secrets.powerdns?.[connection.id];
      if (apiKey) this.providers.set(connection.id, new PowerDnsProvider(connection, apiKey, context.fetch, this.powerdnsBackoff));
    }
    const { url } = context.policy.mailcow;
    this.mailcow = url && context.secrets.mailcowKey
      ? new MailcowApi(url, context.secrets.mailcowKey, context.fetch, this.mailcowBackoff)
      : null;
  }

  /** The token each connection was read with, so its report is not kept for a token saved since. */
  get tokens(): Record<string, string> {
    return { ...this.context.secrets.cloudflare };
  }

  backoff(): { cloudflare: number; mailcow: number; powerdns: number } {
    return { cloudflare: this.cloudflareBackoff.until, mailcow: this.mailcowBackoff.until, powerdns: this.powerdnsBackoff.until };
  }

  /** The provider currently responsible for `domain`, after `discover()` has run. */
  resolvedProvider(domain: string): DnsProvider | null {
    const resolved = this.resolve(domain);
    if (resolved.kind === "zone") return this.providers.get(resolved.ref.connectionId) ?? null;
    if (resolved.kind === "missing" && resolved.createIn) return this.providers.get(resolved.createIn.connectionId) ?? null;
    return null;
  }

  /** Planned creation destination for a domain whose zone does not exist yet, after `discover()`. */
  creationTarget(domain: string): { connectionId: string; accountId: string; zoneName: string } | null {
    const resolved = this.resolve(domain);
    if (resolved.kind !== "missing" || !resolved.createIn) return null;
    return { connectionId: resolved.createIn.connectionId, accountId: resolved.createIn.accountId, zoneName: resolved.name };
  }

  // -------------------------------------------------------------------------
  // What every connection reaches
  // -------------------------------------------------------------------------

  /**
   * `readTokens` also reads each Cloudflare token's own permissions: on a check
   * of every site and when a connection is saved. `lacking` reads only those
   * that lacked one for the panel hostname's rules.
   */
  async discover(readTokens: boolean | "lacking" = false): Promise<void> {
    const reports = await Promise.all(this.connectionMeta.map(async (connection): Promise<ConnectionReport & { refs?: ZoneRef[] }> => {
      const report: ConnectionReport = {
        id: connection.id, label: connection.label, provider: connection.provider,
        active: false, status: "missing", accounts: [], zones: 0, error: null,
      };
      const provider = this.providers.get(connection.id);
      if (!provider) {
        return { ...report, error: connection.provider === "powerdns" ? "No API key is saved for this connection" : "No token is saved for this connection" };
      }
      const checked = await provider.discover(readTokens === "lacking" ? this.lacksRules(connection.id) : readTokens);
      if (!checked.active) return { ...report, status: checked.status, error: checked.error, ...(checked.transient ? { transient: true } : {}) };
      const zoneNames = [...new Set(checked.zones.filter((zone) => !INACTIVE_ZONES.has(zone.status)).map((zone) => zone.name))].sort();
      return {
        ...report,
        active: true,
        status: checked.status,
        accounts: checked.accounts,
        zones: checked.zones.length,
        zoneNames,
        ...(checked.token ? { token: checked.token } : {}),
        refs: checked.zones.map((zone) => ({ zone, connectionId: connection.id, provider: connection.provider })),
      };
    }));
    // In the configured order, not the order the reads finished: the first
    // connection reaching a zone is the one that writes it.
    for (const { refs, ...report } of reports) {
      if (refs) this.zoneRefs.push(...refs);
      this.connections.push(report);
    }
  }

  /** Whether a token, as last read, lacked a permission for the panel hostname's rules. */
  private lacksRules(connectionId: string): boolean {
    const token = this.context.tokens?.[connectionId];
    if (!token?.readable) return false;
    return [token.coverage.configRules, token.coverage.redirects].some((coverage) => coverage && coverage.held !== "yes");
  }

  /** Each connection's report, with the permissions Cloudflare refused it during this run. */
  reports(): ConnectionReport[] {
    return this.connections.map((report) => {
      const provider = this.providers.get(report.id);
      const refused = provider?.refusedPermissions?.() ?? [];
      const allowed = provider?.allowedPermissions?.() ?? [];
      return { ...report, ...(refused.length ? { refused } : {}), ...(allowed.length ? { allowed } : {}) };
    });
  }

  private connectionLabel(id: string): string {
    return this.connectionMetaById.get(id)?.label ?? id;
  }

  private connectionProvider(id: string): ProviderKind {
    return this.connectionMetaById.get(id)?.provider
      ?? (id.startsWith("pdns-") ? "powerdns" : "cloudflare");
  }

  private activeZoneMap(): Map<string, ZoneRef[]> {
    if (this.zoneRefsIndexedLen === this.zoneRefs.length) return this.activeZonesByName;
    this.activeZonesByName = indexActiveZones(this.zoneRefs);
    this.zoneRefsIndexedLen = this.zoneRefs.length;
    return this.activeZonesByName;
  }

  private publishedIndexFor(state: ZoneState): ZoneRecordIndex<DnsRecord> {
    const records = state.records!;
    if (state.recordsIndex && state.recordsIndex.source === records) return state.recordsIndex.index;
    const index = new ZoneRecordIndex(state.ref.zone.name, records);
    state.recordsIndex = { source: records, index };
    return index;
  }

  /** The longest zone, across every connection, that the domain is in or under. */
  private resolve(domain: string): Resolution {
    const matched = resolveZoneMatch(domain, this.activeZoneMap(), this.context.policy.zoneChoices, {
      // The first connection that can write the zone's records is used until another is chosen; one that only reads them never is.
      prefer: (candidates) => candidates.find((ref) => this.writesRecords(ref) !== false) ?? candidates[0]!,
      sameZoneFilter: (ref) => ref.provider === "cloudflare",
      identityKey: (ref) => (ref.provider === "cloudflare" ? `cf:${ref.zone.id}` : `${ref.connectionId}:${ref.zone.id}`),
    });
    if (matched.kind !== "none") return matched;
    const failed = this.connections.filter((connection) => !connection.active);
    if (!this.connections.length) return { kind: "unreachable", reason: "Add a DNS connection first" };
    // A zone only a failed connection reaches would look missing, and be created again elsewhere.
    if (failed.length) {
      const names = [...new Set(failed.map((connection) => PROVIDER_LABELS[connection.provider ?? "cloudflare"]))].join(" or ");
      return { kind: "unreachable", reason: `${names} could not be read: ${failed.map((c) => c.error).join("; ")}` };
    }
    const name = getDomain(domain, { allowPrivateDomains: false }) ?? domain;
    const accounts = this.connections.flatMap((connection) => connection.accounts.map((account) => ({
      connectionId: connection.id,
      accountId: account.id,
      key: connection.provider === "powerdns" ? `${connection.id}/${account.id}` : account.id,
    })));
    const unique = new Set(accounts.map((account) => account.key));
    return {
      kind: "missing",
      name,
      createIn: this.context.policy.createIn ?? (unique.size === 1 ? { connectionId: accounts[0]!.connectionId, accountId: accounts[0]!.accountId } : null),
      accounts: unique.size,
    };
  }

  /** Whether a connection's token holds a permission on the zone, DNS: Edit if none is named, from its own policies; null when not known. */
  private writesRecords(ref: ZoneRef, permission: PermissionName = "dns"): boolean | null {
    return ref.provider !== "cloudflare" || this.tokenHolds(ref.connectionId, { id: ref.zone.id, accountId: ref.zone.account.id }, permission);
  }

  private tokenHolds(connectionId: string, zone: { id: string; accountId: string }, permission: PermissionName): boolean | null {
    const token = this.connections.find((connection) => connection.id === connectionId)?.token ?? this.context.tokens?.[connectionId];
    return tokenHoldsPermissions(token, zone, [permission]);
  }

  private cannotCreate({ connectionId, accountId }: { connectionId: string; accountId: string }): boolean {
    return this.providers.get(connectionId)?.capabilities.createZone === false || this.tokenHolds(connectionId, { id: "", accountId }, "zone") === false;
  }

  plannedDomains(): string[] {
    return this.entries.filter((entry) => this.profilesOf(entry.domain).length > 0).map((entry) => entry.domain);
  }

  private roleProfiles(domain: string): { http: Profile | null; mail: Profile | null } {
    if (domain === this.panelHost) return { http: panelProfile(), mail: null };
    const assigned = this.context.policy.assignments[domain];
    const http = assigned?.http ? (this.httpProfilesById.get(assigned.http) ?? null) : null;
    const mail = assigned?.mail ? (this.mailProfilesById.get(assigned.mail) ?? null) : null;
    return { http, mail };
  }

  private profilesOf(domain: string): Profile[] {
    const { http, mail } = this.roleProfiles(domain);
    return [http, mail].filter((profile): profile is Profile => profile !== null);
  }

  private profileOf(domain: string): Profile | null {
    const { http, mail } = this.roleProfiles(domain);
    return composeProfiles(http, mail);
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  private async loadZone(ref: ZoneRef): Promise<void> {
    const provider = this.providers.get(ref.connectionId)!;
    const key = zoneMapKey(ref.connectionId, ref.zone.id);
    const state: ZoneState = this.zones.get(key) ?? { ref, records: null, error: null };
    this.zones.set(key, state);
    try {
      state.records ??= await provider.listRecords(ref.zone);
    } catch (error) {
      state.error = errorMessage(error);
    }
  }

  private dkimSelector(profile: Profile | null, mail: MailState | undefined): string | null {
    if (!profile?.mailcow) return null;
    if (mail?.dkim) return mail.dkim.selector;
    const settings = this.context.policy.mailcow;
    if (!settings.dkimSource) return settings.dkimSelector;
    return this.sourceDkim && !("error" in this.sourceDkim) ? this.sourceDkim.selector : null;
  }

  private async loadMail(domains: string[]): Promise<void> {
    if (!this.mailcow || this.context.panelOnly) return;
    const pending = [...new Set(domains)].filter((domain) => !this.mail.has(domain));
    if (!pending.length) return;
    const api = this.mailcow;
    const settings = this.context.policy.mailcow;
    await Promise.all([
      ...pending.map(async (domain) => {
        try {
          const [exists, dkim] = await Promise.all([api.hasDomain(domain), api.dkim(domain)]);
          this.mail.set(domain, { exists, dkim });
        } catch (error) {
          this.mail.set(domain, { error: errorMessage(error) });
        }
      }),
      (async () => {
        if (!settings.dkimSource || this.sourceDkim !== undefined) return;
        try {
          this.sourceDkim = await api.dkim(settings.dkimSource);
        } catch (error) {
          this.sourceDkim = { error: errorMessage(error) };
        }
      })(),
      (async () => {
        if (!settings.sharedMailbox || this.acl.has(settings.sharedMailbox)) return;
        try {
          this.acl.set(settings.sharedMailbox, await api.senderAcl(settings.sharedMailbox));
        } catch (error) {
          this.acl.set(settings.sharedMailbox, { error: errorMessage(error) });
        }
      })(),
    ]);
  }

  /** Reads what planning `domains` needs: their zones and Mailcow. */
  async load(domains: string[]): Promise<void> {
    const refs = new Map<string, ZoneRef>();
    const mailDomains: string[] = [];
    for (const domain of domains) {
      const profile = this.profileOf(domain);
      if (!profile) continue;
      const resolved = this.resolve(domain);
      if (resolved.kind === "zone") refs.set(zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id), resolved.ref);
      if (profile?.mailcow && !this.context.panelOnly) mailDomains.push(domain);
    }
    await Promise.all([
      ...[...refs.values()].map((ref) => this.loadZone(ref)),
      this.loadMail(mailDomains),
    ]);
    if (this.panelHost && domains.includes(this.panelHost)) await this.loadPanelRules(this.panelHost);
  }

  private async loadPanelRules(host: string): Promise<void> {
    const target = this.zoneStateFor(host);
    if (this.panelRules || !target?.provider.edge || target.ref.zone.status !== "active" || !target.state.records) return;
    if (proxiedBy(host, this.publishedIndexFor(target.state)) === "tunnel") return;
    this.panelRules = new PanelAcmeRules(host, target.ref.zone.id, target.provider.edge, (permission) => this.writesRecords(target.ref, permission), this.panelRefused);
    await this.panelRules.read();
  }

  /** Reads the zones of sites with no role, for `fit`. */
  async loadZones(domains: string[]): Promise<void> {
    const refs = new Map<string, ZoneRef>();
    for (const domain of domains) {
      const resolved = this.resolve(domain);
      if (resolved.kind === "zone" && resolved.ref.zone.status === "active") refs.set(zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id), resolved.ref);
    }
    await Promise.all([...refs.values()].map((ref) => this.loadZone(ref)));
  }

  // -------------------------------------------------------------------------
  // Sites with no role
  // -------------------------------------------------------------------------

  /** Null while nothing can be told: no connection reaches the site's zone, or it could not be read. */
  private compare(domain: string, profile: Profile): (Comparison & { ops: RecordOp[]; render: (rows: Profile["records"]) => RecordWrite[]; autoTtl: number }) | null {
    const resolved = this.resolve(domain);
    const state = resolved.kind === "zone" ? this.zones.get(zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id)) : undefined;
    if (resolved.kind !== "zone" || !state?.records || state.error) return null;
    const provider = this.providers.get(resolved.ref.connectionId)!;
    // Mailcow is asked only once the records point at it, so its key does not count here.
    const rows = profile.mailcow ? { ...profile, records: profile.records.filter((row) => !/\{mailcow\.(?:selector|dkim)\}/.test(row.name + row.content)) } : profile;
    const render = (records: Profile["records"]) => normalizeRenderedForProvider(
      renderProfile({ ...rows, records }, this.vars(domain, resolved.ref.zone.name, profile), this.tunneledPanelNames(state.records!)), provider);
    const rendered = render(rows.records);
    const diff = diffRecords(rendered, state.records, { publishedIndex: this.publishedIndexFor(state) });
    const changes = diff.ops.map((op) => this.recordChange(op, diff, provider.capabilities.proxy, zoneDmarc(resolved.ref.zone.name, state.records!)));
    // Records of its own are what serve a name, whatever a wildcard says.
    const elsewhere = (name: string) => {
      const web = (records: readonly RecordWrite[]) => records.filter((record) => record.name === name && WEB_TYPES.has(record.type));
      const own = web(this.publishedIndexFor(state).byName.get(name) ?? []);
      const wanted = web(rendered.records);
      return own.length > 0 && wanted.length > 0
        && !own.some((record) => wanted.some((row) => row.type === record.type && canonical(row.type, row.content) === canonical(record.type, record.content)));
    };
    return {
      ...judge(profile, diff.matched, Object.keys(diff.covered).filter((name) => !elsewhere(name)).length, diff.ops, diff.problems, changes),
      ...elsewhere(domain) && { state: "none" as const, difference: "" },
      ops: diff.ops, render: (records) => render(records).records, autoTtl: provider.capabilities.autoTtl ? 1 : provider.defaultTtl,
    };
  }

  /**
   * Which profiles the zone of a site with no role already holds. A site whose
   * web records fit none is left alone, whatever its mail: it is served
   * elsewhere. Null while its zone could not be read. Call after `loadZones`.
   */
  fit(domain: string, mailToo: boolean): SiteFit | null {
    const none = (note: string, read = false): SiteFit => ({ state: "none", read, http: null, mail: null, changes: [], title: "", note });
    const resolved = this.resolve(domain);
    if (resolved.kind === "unreachable") return null;
    if (resolved.kind === "choose") return none("In more than one connection");
    if (resolved.kind === "missing") {
      const kinds = new Set(this.connections.map((connection) => connection.provider ?? "cloudflare"));
      return none(`Not in ${kinds.size === 1 ? PROVIDER_LABELS[[...kinds][0]!] : "a connected DNS provider"}`);
    }
    if (resolved.ref.zone.status !== "active") return none(`Zone ${resolved.ref.zone.status}`);
    const state = this.zones.get(zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id));
    if (!state?.records || state.error) return null;
    const choose = (profiles: Iterable<Profile>) => best([...profiles].flatMap((profile) => {
      if (profile.mailcow && (!this.mailcow || !this.context.policy.mailcow.host)) return [];
      return this.compare(domain, profile) ?? [];
    }));
    const http = choose(this.httpProfilesById.values());
    if (!http) {
      const at = state.records.find((record) => record.name === domain && WEB_TYPES.has(record.type));
      return none(at ? `Points to ${at.content}` : "", true);
    }
    const mail = mailToo ? choose(this.mailProfilesById.values()) : null;
    const roles = [http, ...mail ? [mail] : []];
    const near = roles.filter((role) => role.state === "near");
    return {
      state: near.length ? "near" : "match", read: true, http: http.profile.id, mail: mail?.profile.id ?? null, note: "",
      changes: near.flatMap((role) => role.changes),
      title: `${(near.length ? near : roles).map((role) => role.profile.name).join(" and ")}, ${near.length ? `but ${near.map((role) => role.difference).join(" and ")}` : "every record matches"}`,
    };
  }

  /** `profile` changed to what a site has published, and how it differs; null once it does not come near. */
  asPublished(domain: string, profile: Profile): { profile: Profile; difference: string } | null {
    const compared = this.compare(domain, profile);
    if (!compared || compared.state === "none") return null;
    if (compared.state === "match") return { profile, difference: "" };
    const { ipv4, ipv6 } = this.vars(domain, domain, profile);
    const records = rowsAsPublished(profile.records, profile.records.map((row) => compared.render([row])[0] ?? null), compared.ops,
      { domain, ipv4, ipv6, autoTtl: compared.autoTtl });
    return { profile: { ...profile, records }, difference: compared.difference };
  }

  // -------------------------------------------------------------------------
  // Planning
  // -------------------------------------------------------------------------

  /**
   * Of several IPv6 that all reach this server, the one a name has already, or
   * else one that this server's own names have in the domain's zone. Another
   * would gain nothing, and the router may let in that one only.
   */
  private ipv6For(domain: string): Pick<SiteVars, "ipv6" | "ipv6At"> {
    const { ipv6, ipv6Any } = this.context.addresses;
    const resolved = ipv6Any && this.resolve(domain);
    const state = resolved?.kind === "zone" ? this.zones.get(zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id)) : undefined;
    if (!state?.records) return { ipv6 };
    const inUse = (records: DnsRecord[]) => {
      const published = new Set(records.filter(({ type }) => type === "AAAA").map(({ content }) => canonical("AAAA", content)));
      return [ipv6, ...ipv6Any!].find((address) => address && published.has(address)) ?? null;
    };
    let held = this.heldIpv6.get(state.records);
    if (held === undefined) {
      const names = new Set(this.entries.map((site) => site.domain));
      held = inUse(state.records.filter(({ name }) => names.has(name) || names.has(name.replace(/^(?:\*|www)\./, ""))));
      this.heldIpv6.set(state.records, held);
    }
    const { byName } = this.publishedIndexFor(state);
    return { ipv6: held ?? ipv6, ipv6At: (name) => inUse(byName.get(name) ?? []) };
  }

  private vars(domain: string, zoneName: string, profile: Profile | null): SiteVars {
    const mail = this.mail.get(domain);
    const state = mail && !("error" in mail) ? mail : undefined;
    return {
      domain,
      zone: zoneName,
      ipv4: this.context.policy.server.ipv4 || this.context.addresses.ipv4,
      ...(this.context.policy.server.ipv6 ? { ipv6: this.context.policy.server.ipv6 } : this.ipv6For(domain)),
      mailcowHost: this.context.policy.mailcow.host,
      mailcowSelector: this.dkimSelector(profile, state),
      mailcowDkim: profile?.mailcow ? state?.dkim?.txt ?? null : null,
    };
  }

  private zoneView(ref: ZoneRef): ZoneView {
    const { zone } = ref;
    return {
      id: zone.id, name: zone.name, status: zone.status, nameServers: zone.nameServers,
      account: zone.account.name || zone.account.id, connection: this.connectionLabel(ref.connectionId),
      connectionId: ref.connectionId, provider: ref.provider,
      ...(this.writesRecords(ref) === false && { readOnly: true as const }),
    };
  }

  private mailChanges(domain: string, profile: Profile, plan: SitePlan): void {
    const settings = this.context.policy.mailcow;
    if (!this.mailcow || !settings.host) {
      plan.problems.push("Mailcow is not connected; connect Mailcow or change this domain's Mail role");
      return;
    }
    const mail = this.mail.get(domain);
    if (!mail) return;
    if ("error" in mail) {
      plan.problems.push(mail.error);
      return;
    }
    if (!mail.exists) plan.changes.push({ action: "create", subject: "Mailcow domain", detail: domain });
    if (!mail.dkim) {
      if (settings.dkimSource && this.sourceDkim && "error" in this.sourceDkim) plan.problems.push(this.sourceDkim.error);
      else if (settings.dkimSource && !this.sourceDkim) plan.problems.push(`Mailcow has no DKIM key for ${settings.dkimSource} to share`);
      else plan.changes.push({
        action: "create",
        subject: "Mailcow DKIM key",
        detail: settings.dkimSource ? `The key of ${settings.dkimSource}` : `A new ${settings.dkimBits}-bit key, selector ${settings.dkimSelector}`,
      });
    }
    if (!settings.sharedMailbox) return;
    const acl = this.acl.get(settings.sharedMailbox);
    if (acl === undefined) return;
    if (acl === null) {
      plan.changes.push({ action: "note", subject: SENDER_PERMISSION, detail: `This Mailcow does not report ${settings.sharedMailbox}'s sender list; allow @${domain} there` });
    } else if ("error" in acl) {
      plan.changes.push({ action: "note", subject: SENDER_PERMISSION, detail: acl.error });
    } else if (!aclAllows(acl, domain)) {
      plan.changes.push({
        action: "update", subject: SENDER_PERMISSION, detail: `${settings.sharedMailbox} may send as @${domain}`, ...plan.held && { waits: true as const },
      });
    }
  }

  /**
   * Collects sibling layer and wildcard claims for `zoneKey` excluding
   * `exclude`, so a subdomain planned beside sibling entries sees planned
   * wildcards and any sibling record that would block a wildcard.
   */
  private siblingContext(
    siblings: Siblings | IndexedSiblings | undefined,
    zoneKey: string,
    exclude: string,
  ): { siblingLayer?: RecordLayer<RecordWrite>; zoneRecords?: RecordWrite[]; zoneClaims?: Claim[] } | undefined {
    if (!siblings) return undefined;
    if ("indexed" in siblings) {
      const entry = siblings.byZone.get(zoneKey);
      if (!entry) return undefined;
      const zoneClaims: Claim[] = [];
      for (let i = 0; i < entry.wildcardClaims.length; i++) {
        const item = entry.wildcardClaims[i]!;
        if (item.owner !== exclude) zoneClaims.push(item.claim);
      }
      return {
        siblingLayer: {
          kind: "index",
          index: entry.index,
          exclude: (record) => entry.ownerOf.get(record) === exclude,
        },
        zoneClaims,
      };
    }
    const zoneRecords: RecordWrite[] = [];
    const zoneClaims: Claim[] = [];
    for (const [domain, sibling] of siblings) {
      if (domain === exclude || sibling.zoneKey !== zoneKey) continue;
      zoneRecords.push(...sibling.records);
      zoneClaims.push(...sibling.wildcardClaims);
    }
    return { zoneRecords, zoneClaims };
  }

  /** What a problem-free entry contributes to sibling planning in its zone. */
  private recordSibling(
    out: Siblings | undefined,
    site: PanelSite,
    zoneKey: string,
    plan: SitePlan,
    rendered: Rendered,
    diff: Diff,
    allWanted: boolean,
  ): void {
    if (!out || plan.problems.length) return;
    const waiting = this.waiting.get(site.domain)?.names;
    const records: RecordWrite[] = [];
    for (const record of diff.wanted) {
      if (waiting?.has(record.name)) continue;
      if (record.name.startsWith("*.") || allWanted || !ADDRESS_TYPES.has(record.type)) {
        records.push(record);
      }
    }
    for (const dkim of rendered.waitingDkim) {
      records.push(createsTxt(dkim).record);
    }
    const wildcardClaims = rendered.claims.filter((claim) => claim.name.startsWith("*.") && !waiting?.has(claim.name));
    out.set(site.domain, { zoneKey, zoneName: rendered.zone, records, wildcardClaims });
  }

  /** The plan for one site or DNS-only domain, from what has been read. */
  planSite(
    site: PanelSite,
    siblings?: Siblings | IndexedSiblings,
    out?: Siblings,
    allWanted = false,
    planCache?: Map<string, SitePlanCache>,
  ): SitePlan {
    let cached = planCache?.get(site.domain);
    if (!cached) {
      const { http, mail } = this.roleProfiles(site.domain);
      cached = { http, mail, profile: composeProfiles(http, mail) };
      planCache?.set(site.domain, cached);
    }
    const { http, mail, profile } = cached;
    const plan: SitePlan = {
      domain: site.domain, httpProfileId: http?.id ?? null, mailProfileId: mail?.id ?? null,
      mode: this.context.policy.automatic || (site.panel && this.context.panelOnly) ? "enforce" : "report",
      zone: null,
      changes: [], problems: [], zoneChoices: [], certificateNames: [],
      ...site.panel && { panel: true as const },
    };
    this.diffs.delete(site.domain);
    this.waiting.delete(site.domain);
    this.protectedNames.delete(site.domain);
    if (!profile) return plan;
    if (this.held.has(site.domain)) plan.held = true;

    const resolved = cached.resolved ?? (cached.resolved = this.resolve(site.domain));
    if (resolved.kind === "unreachable") {
      plan.problems.push(resolved.reason);
      if (!this.connections.length) plan.noZone = true;
      return plan;
    }
    if (resolved.kind === "choose") {
      plan.problems.push(resolved.lost
        ? `The zone chosen for ${resolved.name} cannot be reached; check its connection, or choose again`
        : `${resolved.name} is reachable through more than one connection; choose which one manages it`);
      plan.zoneChoices = resolved.candidates.map((ref) => ({
        zone: resolved.name, connectionId: ref.connectionId, zoneId: ref.zone.id,
        label: ref.provider === "powerdns"
          ? `${this.connectionLabel(ref.connectionId)} · PowerDNS (${ref.zone.account.id})`
          : `${this.connectionLabel(ref.connectionId)} · ${ref.zone.account.name || ref.zone.account.id} (${ref.zone.status})`,
      }));
      return plan;
    }
    if (profile && profile.records.some((row) => MAILCOW_PLACEHOLDER.test(row.name + row.content)) && !profile.mailcow) {
      plan.problems.push("Rows use {mailcow.…} placeholders, but the profile does not set up Mailcow");
      return plan;
    }
    plan.problems.push(...this.failures.get(site.domain) ?? []);
    if (profile?.mailcow) this.mailChanges(site.domain, profile, plan);
    const render = (zoneName: string, provider: DnsProvider, skipNames?: ReadonlySet<string>): Rendered => {
      const skipKey = skipNames?.size ? [...skipNames].sort().join(",") : "";
      const renderKey = `${zoneName}:${provider.kind}:${skipKey}`;
      if (cached.rendered && cached.renderedKey === renderKey) return cached.rendered;
      const rendered = normalizeRenderedForProvider(renderProfile(profile, this.vars(site.domain, zoneName, profile), skipNames), provider);
      cached.renderedKey = renderKey;
      cached.rendered = rendered;
      return rendered;
    };

    if (resolved.kind === "missing") {
      const { createIn } = resolved;
      if (createIn) plan.newZoneIn = createIn.connectionId;
      if (createIn ? this.cannotCreate(createIn) : !resolved.accounts) plan.noZone = true;
      const account = createIn && this.connections.find((c) => c.id === createIn.connectionId)?.accounts.find((a) => a.id === createIn.accountId);
      const createProvider = createIn ? this.providers.get(createIn.connectionId) : undefined;
      if (!createIn) {
        const onlyCloudflare = this.connections.every((connection) => (connection.provider ?? "cloudflare") === "cloudflare");
        plan.problems.push(resolved.accounts
          ? `${resolved.name} is not in ${onlyCloudflare ? "Cloudflare" : "any connected DNS provider"}; choose the account for new zones under Settings`
          : `${resolved.name} is not in ${onlyCloudflare ? "Cloudflare" : "any connected DNS provider"}, and no connection reaches an account to create it in${onlyCloudflare ? `; that takes a token with ${PERMISSIONS.zone.label} and ${PERMISSIONS.accounts.label}` : ""}`);
      } else if (!account || !createProvider || !createProvider.capabilities.createZone) {
        plan.problems.push("The account for new zones is not reachable; choose another under Settings");
      } else {
        const providerLabel = PROVIDER_LABELS[createProvider.kind];
        plan.changes.push({ action: "create", subject: `${providerLabel} zone`, detail: `${resolved.name} in ${account.name || account.id}; then set its nameservers at the registrar` });
        const zoneKey = `missing:${resolved.name}`;
        const proxied = Boolean(site.panel && this.context.panelProxied && createProvider.capabilities.proxy);
        const rendered = withProxy(render(resolved.name, createProvider), proxied);
        const ctx = this.siblingContext(siblings, zoneKey, site.domain);
        // A new zone is empty, so everything the profile wants (other than what a sibling's wildcard covers) is a record to create.
        const diff = diffRecords(rendered, [], {
          allowWildcard: true,
          siblingLayer: ctx?.siblingLayer,
          zoneRecords: ctx?.zoneRecords,
          zoneClaims: ctx?.zoneClaims,
        });
        plan.problems.push(...diff.problems);
        this.checkConfirmed(diff, new ZoneRecordIndex(resolved.name), plan);
        this.noteWildcard(plan, diff, site.domain);
        this.checkPanelAddress(site, diff, plan);
        for (const op of diff.ops) plan.changes.push(this.recordChange(op, diff, createProvider.capabilities.proxy));
        if (site.panel) this.notePanel(plan, { name: resolved.name, status: "pending" }, createProvider, proxied);
        this.recordSibling(out, site, zoneKey, plan, rendered, diff, allWanted);
      }
      return plan;
    }

    const key = zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id);
    const state = this.zones.get(key);
    const provider = this.providers.get(resolved.ref.connectionId)!;
    plan.zone = this.zoneView(resolved.ref);
    if (!state?.records) {
      plan.problems.push(state?.error ?? "This zone has not been read yet");
      return plan;
    }
    if (state.error) plan.problems.push(state.error);
    const zoneKey = `zone:${key}`;
    const tunneled = this.tunneledPanelNames(state.records);
    const panel = site.panel ? this.panelProxying(site.domain, state) : null;
    const rendered = withProxy(render(resolved.ref.zone.name, provider, tunneled), panel?.proxied);
    const ctx = this.siblingContext(siblings, zoneKey, site.domain);
    const publishedIndex = this.publishedIndexFor(state);
    const diff = diffRecords(rendered, state.records, {
      // The name's own record is what tells that its proxy is on, so it stays.
      allowWildcard: !(panel?.kept && panel.by === "record"),
      publishedIndex,
      siblingLayer: ctx?.siblingLayer,
      zoneRecords: ctx?.zoneRecords,
      zoneClaims: ctx?.zoneClaims,
      moves: this.spfMoves(site.domain, plan.zone),
    });
    this.diffs.set(site.domain, diff);
    if (!site.panel) plan.dmarc = this.dmarcText(site.domain, resolved.ref.zone.name, publishedIndex, diff);
    if (rendered.skippedNames.length) this.protectedNames.set(site.domain, rendered.skippedNames);
    plan.problems.push(...diff.problems);
    this.checkConfirmed(diff, publishedIndex, plan);
    this.noteWildcard(plan, diff, site.domain);
    if (!http && !site.dnsOnly && !site.panel) this.noteWildcardEnds(site.domain, diff, publishedIndex, plan);
    if (!tunneled.has(site.domain)) this.checkPanelAddress(site, diff, plan);
    if (panel) {
      this.planPanel(plan, panel, diff, state, provider);
      this.recordSibling(out, site, zoneKey, plan, rendered, diff, allWanted);
      return plan;
    }
    for (const name of rendered.waitingDkim) {
      plan.changes.push({ action: "create", subject: `TXT ${name}`, detail: "Mailcow's DKIM key, once Mailcow holds it" });
    }
    const parent = zoneDmarc(resolved.ref.zone.name, state.records);
    const changes = diff.ops.map((op) => this.recordChange(op, diff, provider.capabilities.proxy, parent));
    const unseen = new Set(diff.ops.filter((op, index) => this.isUnseenLoss(plan, changes[index]!, op.record.name)).map((op) => op.record.name));
    const showing = plan.mode === "enforce" ? this.showingPanel(state, diff.ops) : null;
    const held = diff.ops.map((op) => unseen.has(op.record.name) || Boolean(plan.held && !pointsOwnName(site.domain, op, state.records!)));
    const goes = (_: unknown, index: number) => !held[index] && !showing?.has(diff.ops[index]!.record.name);
    const names = webNamesOf(diff.ops);
    let allWait = false;
    // A pass that only collects siblings does not use them.
    if (!out) {
      this.noteTunnel(plan, diff.ops, changes, publishedIndex, names);
      // Without the writes that wait anyway, the others can end a tunnel that all of them do not.
      allWait = this.noteTunnel(plan, diff.ops.filter(goes), changes.filter(goes), publishedIndex, names);
    }
    const waiting: Waiting = { ops: new Set(), names: new Set(), holds: false };
    for (const [index, op] of diff.ops.entries()) {
      const holds = allWait || held[index]!;
      // Its review then has the panel hostname in it, and settles the rest too, but for a held site's.
      const waits = showing?.has(op.record.name) ? "panel" : holds;
      plan.changes.push(waits ? { ...changes[index]!, waits } : changes[index]!);
      if (!waits) continue;
      waiting.ops.add(op);
      waiting.names.add(op.record.name);
      waiting.holds ||= holds;
    }
    this.waiting.set(site.domain, waiting);
    this.recordSibling(out, site, zoneKey, plan, rendered, diff, allWanted);
    // Only the HTTP role's address rows make a name ready for a certificate; the zone as a whole shows they are in place.
    let httpNames = tunneled.size ? undefined : cached.httpNames;
    if (!httpNames) {
      const httpClaims = http
        ? (mail === null ? rendered.claims : renderProfile(http, this.vars(site.domain, resolved.ref.zone.name, http), tunneled).claims)
        : [];
      httpNames = new Set<string>();
      for (let i = 0; i < httpClaims.length; i++) {
        const claim = httpClaims[i]!;
        if (claim.type === "A" || claim.type === "AAAA" || claim.type === "CNAME") httpNames.add(claim.name);
      }
      if (!tunneled.size) cached.httpNames = httpNames;
    }
    const addresses = diff.wanted.filter((record) => (record.type === "A" || record.type === "AAAA" || record.type === "CNAME") && httpNames.has(record.name));
    const www = `www.${site.domain}`;
    const ownWildcard = `*.${site.domain}`;
    let wwwByOwnWildcard = false;
    if (!waiting.names.has(ownWildcard) && addresses.some((record) => record.name === ownWildcard)) {
      const layers: RecordLayer<RecordWrite>[] = [
        ...publishedIndex.layers,
        { kind: "list", records: diff.wanted },
      ];
      if (ctx?.siblingLayer) layers.push(ctx.siblingLayer);
      else if (ctx?.zoneRecords?.length) layers.push({ kind: "list", records: ctx.zoneRecords });
      wwwByOwnWildcard = wildcardSourceLayered(www, resolved.ref.zone.name, layers)?.wildcard === ownWildcard;
    }
    plan.certificateNames = [
      ...(addresses.some((record) => record.name === site.domain) || (httpNames.has(site.domain) && diff.covered[site.domain]) ? [site.domain] : []),
      ...(addresses.some((record) => record.name === www) || (httpNames.has(www) && diff.covered[www]) || wwwByOwnWildcard ? [www] : []),
    ];
    return plan;
  }

  /** A domain's own DMARC, or else its zone's, which it follows. */
  private dmarcText(domain: string, zone: string, published: ZoneRecordIndex<DnsRecord>, diff: Diff): string {
    const at = (name: string) => published.byName.get(`_dmarc.${name}`)?.find(isPublishedDmarc);
    const own = at(domain);
    const record = own ?? at(zone);
    if (!record) return "None";
    const fields = readDmarc(record.content);
    const forSubdomains = own ? undefined : fields?.kept.find((tag) => /^sp\s*=/i.test(tag));
    const says = record.type !== "TXT" ? `Hosted at ${record.content}` : forSubdomains ?? (fields ? `p=${fields.policy}` : "No level");
    return says + (!own ? `, from ${zone}` : diff.kept.includes(own) ? ", the domain's own" : "");
  }

  private noteWildcard(plan: SitePlan, diff: Diff, domain: string): void {
    if (diff.covered[domain]) plan.wildcard = diff.covered[domain];
    else if (diff.blockedWildcard[domain]) {
      const blocked = diff.blockedWildcard[domain]!;
      plan.wildcardBlocked = `${blocked.wildcard} does not match ${domain} while ${blocked.by} exists, so explicit records are needed`;
    }
  }

  /**
   * Whether the panel hostname is written proxied: once Let's Encrypt gets
   * through, by its rules, or CloudPanel has its certificate. Else a proxy that
   * is on is `kept`: turning it off would publish this server's address. A
   * wildcard is not the name's own proxy until CloudPanel uses the name.
   */
  private panelProxying(domain: string, state: ZoneState): PanelProxying {
    if (!this.providers.get(state.ref.connectionId)!.capabilities.proxy) return { by: null, proxied: false, kept: false };
    const zone = this.publishedIndexFor(state);
    const by = proxiedBy(domain, zone);
    if (this.context.panelProxied || (state.ref.zone.status === "active" && this.passesProxy(domain, by, zone))) return { by, proxied: true, kept: false };
    const kept = by === "record" || (by === "wildcard" && this.context.panelDomain === domain);
    return { by, proxied: kept, kept };
  }

  /** Whether Let's Encrypt gets through. A run for other sites does not read the rules, and goes by what the name has. */
  private passesProxy(domain: string, by: PanelProxy | null, zone: Zone): boolean {
    if (this.panelRules) return !this.panelRules.plan().ssl;
    return by !== null || answering(domain, zone)[0]?.name !== domain;
  }

  /** The panel hostname's part of its plan: its rules, its records, which can wait for a review, and what to know about them. */
  private planPanel(plan: SitePlan, { by, proxied }: PanelProxying, diff: Diff, state: ZoneState, provider: DnsProvider): void {
    if (by) plan.proxied = by;
    const zone = this.publishedIndexFor(state);
    const changes = diff.ops.map((op) => this.recordChange(op, diff, provider.capabilities.proxy));
    const off = this.noteTunnel(plan, diff.ops, changes, zone, [plan.domain]);
    const shows = provider.capabilities.proxy && newlyShows(plan.domain, zone, diff.ops);
    const wait = off || (shows && !this.mayShow && plan.mode === "enforce");
    if (wait) this.waiting.set(plan.domain, { ops: new Set(diff.ops), names: new Set([plan.domain]), holds: true });
    this.planPanelRules(plan);
    for (const change of changes) plan.changes.push(wait ? { ...change, waits: true } : change);
    if (by !== "tunnel") this.notePanel(plan, state.ref.zone, provider, proxied, shows);
  }

  private planPanelRules(plan: SitePlan): void {
    if (!this.panelRules) return;
    if (this.panelRules.error) plan.problems.push(errorMessage(this.panelRules.error));
    plan.changes.push(...this.panelRules.plan().ops.map(({ action, subject, detail }) => ({ action, subject, detail })));
  }

  private notePanel(plan: SitePlan, zone: Pick<DnsZone, "name" | "status">, provider: DnsProvider, proxied: boolean, shows = false): void {
    if (shows || (!proxied && provider.capabilities.proxy)) plan.shows = true;
    const detail = shows && proxied ? "Shows this server's address for a moment, until its record is replaced"
      : this.panelNote(zone, provider, proxied, plan.changes.length > 0);
    if (detail) plan.changes.push({ action: "note", subject: plan.domain, detail });
  }

  /** When the panel hostname shows this server's address, or Let's Encrypt needs more than DNS could set up, and why. */
  private panelNote(zone: Pick<DnsZone, "name" | "status">, provider: DnsProvider, proxied: boolean, writes: boolean): string | null {
    const shows = "Shows this server's address";
    if (!provider.capabilities.proxy) return writes ? `${shows}: ${PROVIDER_LABELS[provider.kind]} has no proxy` : null;
    if (!proxied && zone.status !== "active") return `${shows} until ${zone.name} is active in Cloudflare`;
    const { ssl, https } = this.panelRules?.plan() ?? {};
    if (ssl && !proxied) return `${shows} for now, and the certificate needs port 80 open: ${ssl}`;
    if (ssl) return `Certificate checks can fail at Cloudflare: ${ssl}`;
    return https ? `The certificate needs port 80 open: ${https}` : null;
  }

  /** Names the panel answers at through a Cloudflare Tunnel: addresses in the tunnel's place would cut the panel off. */
  private tunneledPanelNames(published: DnsRecord[]): Set<string> {
    const kept = new Set<string>();
    for (const name of [this.panelHost, this.context.panelDomain]) {
      if (name && published.some((record) => record.name === name && isTunnel(record))) {
        kept.add(name);
      }
    }
    return kept;
  }

  /**
   * The names a Cloudflare Tunnel answers for now and not all the while `ops`
   * are written, as the next one can fail, each under the operation that ends
   * it: every site's, the panel's and `more`. All are compared, as a record can
   * end the tunnel for other names too: a wildcard's at and below each name above
   * the record that was empty (RFC 4592), and a CNAME's for those that lead to it.
   */
  takesOffTunnel(ops: RecordOp[], zone: ZoneRecordIndex<DnsRecord>, more: string[] = []): Map<number, string[]> {
    const losses = new Map<number, string[]>();
    if (!ops.length || ![...zone.byName.values()].some((records) => records.some(isTunnel))) return losses;
    const then = stages(zone, ops);
    for (const name of new Set([...this.entries.map((site) => site.domain), ...this.context.panelDomain ? [this.context.panelDomain] : [], ...more])) {
      const index = onTunnel(name, zone) ? then.findIndex((stage) => !onTunnel(name, stage)) : -1;
      if (index >= 0) losses.set(index, [...losses.get(index) ?? [], name]);
    }
    return losses;
  }

  /** Names in a plan, and in the change that does it, what its operations take off a Cloudflare Tunnel, and says whether all of them wait for that. */
  noteTunnel(plan: SitePlan, ops: RecordOp[], changes: Change[], published: ZoneRecordIndex<DnsRecord>, more?: string[]): boolean {
    const losses = this.takesOffTunnel(ops, published, more);
    for (const [index, names] of losses) changes[index]!.warning ??= offTunnel(names);
    if (losses.size) plan.tunneled = [...new Set([...plan.tunneled ?? [], ...[...losses.values()].flat()])];
    return this.leavesTunnel(plan);
  }

  /** Whether a plan takes a name off a tunnel that no review said. Any record at or below a name can end the tunnel's wildcard there, so all of the plan waits. */
  private leavesTunnel({ mode, tunneled = [] }: SitePlan): boolean {
    return mode === "enforce" && this.confirmed !== null && tunneled.some((name) => !this.confirmedOff.has(name));
  }

  /** Where an SPF record DNS keeps for `domain` still names an address the server gave up. One it never had there, or has beside the new one, may be another server's. */
  private spfMoves(domain: string, zone: ZoneView | null): { name: string; from: string; to: string }[] {
    const tracked = this.context.managed?.[domain];
    if (!tracked || !inZone(tracked, zone)) return [];
    const spf = tracked.records.filter((record) => record.type === "TXT" && isSpf(record.content));
    return (this.context.moves ?? []).filter((move) => move.gone)
      .flatMap(({ from, to }) => spf.filter((record) => spfNames(record.content, from) && !spfNames(record.content, to)).map(({ name }) => ({ name, from, to })));
  }

  /**
   * While the last look did not confirm this server's IPv4, DNS puts it nowhere
   * another address answers now, as a DDNS client may have been there first,
   * and deletes no such address beside it or under a wildcard; and it puts it
   * nowhere at all once the look saw another address.
   */
  private checkConfirmed(diff: Diff, zone: Zone, plan: SitePlan): void {
    const { ipv4, unconfirmed } = this.context.addresses;
    if (!ipv4 || !unconfirmed || plan.problems.length) return;
    // `203.0.113.1` is not in `203.0.113.10`.
    const has = (record: RecordWrite | undefined) => record?.content.split(/[^\d.]+/).includes(ipv4) ?? false;
    const settles = (name: string) => Boolean(diff.covered[name]) || diff.wanted.some((record) => record.type === "A" && record.name === name && has(record));
    for (const op of diff.ops) {
      if (op.action === "delete" ? op.record.type !== "A" || has(op.record) || !settles(op.record.name) : !has(op.record) || has(op.current)) continue;
      const now = op.record.type === "A" ? op.current ?? answering(op.record.name, zone)[0] : undefined;
      if (unconfirmed.seen) {
        plan.problems.push(`This server's IPv4 address seems to have changed from ${ipv4} to ${unconfirmed.seen}; DNS follows once it is found again`);
        return;
      }
      if (now && now.content !== ipv4) {
        plan.problems.push(`${now.name} points to ${now.content} instead of ${ipv4}, and the last check could not tell which is this server's; DNS leaves it until one can`);
        return;
      }
    }
  }

  /** Blocks panel hostname preparation when neither an explicit address nor a matching wildcard remains. */

  private checkPanelAddress(site: PanelSite, diff: Diff, plan: SitePlan): void {
    if (!site.panel || plan.problems.length) return;
    const hasAddress = diff.wanted.some((record) => record.name === site.domain && ADDRESS_TYPES.has(record.type))
      || Boolean(diff.covered[site.domain]);
    if (!hasAddress) {
      plan.problems.push("This server has no IPv4 or IPv6 address for the panel hostname; set one under Server addresses");
    }
  }

  /** Says when a site's mail records end the wildcard that is all that gives it an address, as any record at or below its name does. */
  private noteWildcardEnds(domain: string, diff: Diff, zone: Zone, plan: SitePlan): void {
    const created = diff.ops.filter((op) => op.action === "create");
    const source = created.length ? addressWildcard(domain, zone) : undefined;
    if (!source || addressWildcard(domain, written(zone, created))) return;
    plan.changes.push({ action: "note", subject: source, detail: `Stops answering for ${domain}, which then has no address; an HTTP role gives it one` });
  }

  private recordChange(op: RecordOp, diff?: Diff, proxy = true, parent?: { zone: string; record: DnsRecord }): Change {
    const subject = `${op.record.type} ${op.record.name}`;
    const opts = { proxy };
    const replacing = op.current && isPublishedDmarc(op.current) ? diff?.wanted.find((record) => record.name === op.current!.name && isDmarcRow(record)) : undefined;
    const loss = replacing ? dmarcLoss(op.current!, replacing)
      : parent && op.action === "create" && op.record.name !== parent.record.name && isDmarcRow(op.record) ? dmarcParentLoss(parent.zone, parent.record, op.record) : null;
    const warning = loss ? { warning: loss } : {};
    if (op.action === "update") return { action: "update", subject, detail: describeRecord(op.record, opts), before: describeRecord(op.current!, opts), ...warning };
    const covered = op.action === "delete" ? diff?.covered[op.record.name] : undefined;
    return { action: op.action, subject, detail: covered ? `${describeRecord(op.record, opts)} · covered by ${covered}` : describeRecord(op.record, opts), ...warning };
  }

  /** Marks the losses in `plans`, of DMARC or a tunnel, which an administrator was shown and confirmed, as theirs to write. */
  confirm(plans: SitePlan[]): void {
    const panel = plans.find((plan) => plan.panel);
    this.mayShow = panel ? Boolean(panel.shows) : Boolean(this.context.panelShown);
    this.confirmedOff = new Set(plans.flatMap((plan) => plan.tunneled ?? []));
    this.confirmed = new Set(plans.flatMap((plan) => plan.changes.filter((change) => change.warning).map((change) => lossKey(plan.domain, change))));
  }

  /**
   * Whether a change gives up DMARC that nobody confirmed. Where the record is
   * tracked as DNS's own, a change to it is an edit to put back.
   */
  private isUnseenLoss(plan: SitePlan, change: Change, name: string): boolean {
    if (!change.warning || plan.mode !== "enforce" || !this.confirmed || this.confirmed.has(lossKey(plan.domain, change))) return false;
    const own = this.context.managed?.[plan.domain];
    return !(own && inZone(own, plan.zone)
      && own.records.some((record) => record.name === name && isPublishedDmarc(record)));
  }

  /** Whether `ops` of another entry newly show the panel hostname, with no agreement to that, or take its address away while DNS can give it one. */
  private movesPanel(state: ZoneState, ops: readonly RecordOp[]): boolean {
    const host = this.panelHost;
    const { zone: { id }, connectionId, provider } = state.ref;
    if (!host || this.mayShow || !ops.length || provider === "powerdns" || this.zoneKeyOf(host) !== zoneMapKey(connectionId, id)) return false;
    const zone = this.publishedIndexFor(state);
    return newlyShows(host, zone, ops)
      || (this.context.policy.automatic && answering(host, zone).length > 0 && !answering(host, written(zone, ops)).length);
  }

  /** The names whose `ops` newly show the panel hostname, which no proxied record of its own can prevent, so they wait; null for none. */
  private showingPanel(state: ZoneState, ops: readonly RecordOp[]): ReadonlySet<string> | null {
    if (!this.movesPanel(state, ops)) return null;
    const host = this.panelHost!;
    const { by, proxied } = this.panelProxying(host, state);
    // Until its rules are read, as the write itself does, it may get one.
    if (by || proxied || (!this.panelRules && state.ref.zone.status === "active")) return null;
    const names = new Set<string>();
    const others: RecordOp[] = [];
    for (const op of ops) {
      if (newlyShows(host, this.publishedIndexFor(state), [...others, op])) names.add(op.record.name);
      else others.push(op);
    }
    return names;
  }

  /**
   * Gives the panel hostname a record of its own before `ops` of another entry
   * move it, proxied where Let's Encrypt gets through or the name was proxied
   * already, and answers what to write then. Refuses what moves it all the same.
   */
  private async keepPanel(state: ZoneState, ops: RecordOp[], delegated = false, again = () => ops): Promise<RecordOp[]> {
    if (!this.movesPanel(state, ops)) return ops;
    if (delegated) failAction(MOVES_PANEL);
    const host = this.panelHost!;
    await this.loadPanelRules(host);
    await this.giveAddresses([host], [host], zoneMapKey(state.ref.connectionId, state.ref.zone.id));
    const now = again();
    if (this.movesPanel(state, now)) {
      failAction(`That would change where ${host} leads; ${this.context.policy.automatic ? "review CloudPanel's domain under DNS's Settings" : "turn on Automatic"} first`);
    }
    return now;
  }

  /** The operations of a site's last plan that may be written now. */
  private writable(domain: string): RecordOp[] {
    return this.diffs.get(domain)?.ops.filter((op) => !this.waiting.get(domain)?.ops.has(op)) ?? [];
  }

  private markClashes(plans: SitePlan[]): void {
    const byZone = new Map<string, SitePlan[]>();
    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i]!;
      if (plan.zone && this.diffs.has(plan.domain)) {
        const key = zoneMapKey(plan.zone.connectionId ?? "", plan.zone.id);
        let group = byZone.get(key);
        if (!group) {
          group = [];
          byZone.set(key, group);
        }
        group.push(plan);
      }
    }
    for (const group of byZone.values()) {
      if (group.length < 2) continue;
      // Only pairs sharing at least one claimed record name can clash.
      const byName = new Map<string, number[]>();
      for (let i = 0; i < group.length; i++) {
        const { claims } = this.diffs.get(group[i]!.domain)!;
        for (let k = 0; k < claims.length; k++) {
          const name = claims[k]!.name;
          let indices = byName.get(name);
          if (!indices) {
            indices = [i];
            byName.set(name, indices);
          } else if (indices[indices.length - 1] !== i) {
            indices.push(i);
          }
        }
      }
      const pairKeys = new Set<number>();
      const pairs: [number, number][] = [];
      const stride = group.length;
      for (const indices of byName.values()) {
        if (indices.length < 2) continue;
        for (let a = 0; a < indices.length; a++) {
          const i = indices[a]!;
          for (let b = a + 1; b < indices.length; b++) {
            const j = indices[b]!;
            const key = i * stride + j;
            if (!pairKeys.has(key)) {
              pairKeys.add(key);
              pairs.push([i, j]);
            }
          }
        }
      }
      if (!pairs.length) continue;
      pairs.sort((left, right) => (left[0] - right[0]) || (left[1] - right[1]));
      for (let p = 0; p < pairs.length; p++) {
        const [i, j] = pairs[p]!;
        const clash = this.clash(group[i]!.domain, group[j]!.domain);
        if (!clash) continue;
        group[i]!.problems.push(`${group[j]!.domain} also manages ${clash} with different records`);
        group[j]!.problems.push(`${group[i]!.domain} also manages ${clash} with different records`);
      }
    }
  }

  /**
   * Dependent sites in `dependent` whose current wildcard coverage would be
   * removed if `name`'s planned panel-host records were written alone.
   */
  wildcardBlockedByPanel(name: string, dependent: string[]): string[] {
    if (!dependent.length) return [];
    const panelEntry = this.entries.find((site) => site.panel && site.domain === name);
    if (!panelEntry) return [];
    const panelResolved = this.resolve(name);
    if (panelResolved.kind !== "zone") return [];
    const panelRef = panelResolved.ref;
    const panelPlan = this.planSite(panelEntry);
    const panelDiff = this.diffs.get(name);
    if (!panelPlan.zone || panelPlan.problems.length || !panelDiff?.wanted.length) return [];
    if (!panelDiff.ops.some((op) => op.action === "create" || op.action === "update")) return [];
    const panelZoneKey = zoneMapKey(panelRef.connectionId, panelRef.zone.id);
    const panelSiblings: Siblings = new Map([[name, {
      zoneKey: `zone:${panelZoneKey}`,
      zoneName: panelRef.zone.name,
      records: panelDiff.wanted,
      wildcardClaims: [],
    }]]);
    const broken: string[] = [];
    for (const domain of dependent) {
      const entry = this.entries.find((site) => !site.panel && site.domain === domain);
      if (!entry) continue;
      const resolved = this.resolve(domain);
      if (resolved.kind !== "zone" || resolved.ref.connectionId !== panelRef.connectionId || resolved.ref.zone.id !== panelRef.zone.id) continue;
      this.planSite(entry);
      const beforeCovered = Object.keys(this.diffs.get(domain)?.covered ?? {});
      if (!beforeCovered.length) continue;
      this.planSite(entry, panelSiblings);
      const afterCovered = new Set(Object.keys(this.diffs.get(domain)?.covered ?? {}));
      if (beforeCovered.some((host) => !afterCovered.has(host))) broken.push(domain);
    }
    return broken;
  }

  /** Whether this run created the zone that `domain` resolves to. */
  zoneCreatedFor(domain: string): boolean {
    const resolved = this.resolve(domain);
    return resolved.kind === "zone" && this.createdZoneInfo.has(zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id));
  }

  /** Newly created zones from this run, keyed by `connectionId:zoneId`, with their nameservers. */
  newlyCreatedZones(): Map<string, string[]> {
    return new Map(this.createdZoneInfo);
  }

  /**
   * Plans every site and DNS-only domain, then marks those in one zone whose
   * profiles want different records at one name. With `live` true (or Ask
   * first), plans strictly against published records in Cloudflare. Otherwise
   * runs a two-pass sibling context so reviews and pre-enforce plans see both
   * planned wildcards and any non-covered sibling records that block them.
   */
  planAll(scope?: string[], live = false): SitePlan[] {
    if (live || !this.context.policy.automatic) {
      const plans = this.entries.map((site) => this.planSite(site));
      this.markClashes(plans);
      return plans;
    }
    const allowed = scope ? new Set(scope) : null;
    const planCache = new Map<string, SitePlanCache>();
    const pass0Out: Siblings = new Map();
    const pass0 = this.entries.map((site) => this.planSite(site, undefined, pass0Out, false, planCache));
    this.markClashes(pass0);
    const eligible = new Set(pass0
      .filter((plan) => !plan.problems.length && (!allowed || allowed.has(plan.domain)))
      .map((plan) => plan.domain));
    const pass1Siblings = indexSiblings(new Map([...pass0Out].filter(([domain]) => eligible.has(domain))));

    const pass1Out: Siblings = new Map();
    const pass1 = this.entries.map((site) => this.planSite(site, pass1Siblings, pass1Out, true, planCache));
    this.markClashes(pass1);
    const pass2Eligible = new Set(pass1
      .filter((plan) => eligible.has(plan.domain) && !plan.problems.length)
      .map((plan) => plan.domain));
    const pass2Siblings = indexSiblings(new Map([...pass1Out].filter(([domain]) => pass2Eligible.has(domain))));

    const plans = this.entries.map((site) => this.planSite(site, pass2Siblings, undefined, false, planCache));
    this.markClashes(plans);
    return plans;
  }

  private clash(a: string, b: string): string | null {
    const left = this.diffs.get(a)!;
    const right = this.diffs.get(b)!;
    const atName = (diff: Diff, name: string) => diff.wanted.filter((record) => record.name === name).map((record) => describeRecord(record)).sort().join("\n");
    const names = new Set(left.wanted.map((record) => record.name));
    for (const name of right.wanted.map((record) => record.name)) {
      if (names.has(name) && atName(left, name) !== atName(right, name)) return name;
    }
    // One that wants nothing at a name it speaks for, such as under a wildcard, would delete the other's record there.
    const deletes = (diff: Diff, other: Diff) => other.wanted.find((record) =>
      claimedBy(record, diff.claims) && !diff.waitingDkim.includes(record.name) && !diff.wanted.some((own) => own.name === record.name));
    return (deletes(left, right) ?? deletes(right, left))?.name ?? null;
  }

  // -------------------------------------------------------------------------
  // Enforcing
  // -------------------------------------------------------------------------

  private fail(domain: string, error: unknown): void {
    this.failures.set(domain, [...this.failures.get(domain) ?? [], errorMessage(error)]);
  }

  /**
   * Holds those of `domains` whose plans do more than point their own names
   * here and add records, or could not be planned yet, and answers which. Call
   * after `load`.
   */
  holdForReview(domains: string[]): string[] {
    return domains.filter((domain) => {
      const site = this.entries.find((candidate) => candidate.domain === domain);
      if (!site || this.held.has(domain)) return false;
      this.held.add(domain);
      if (this.holds(site)) return true;
      this.held.delete(domain);
      return false;
    });
  }

  /** Releases the held sites a clean plan shows have nothing beyond their own names to change, and answers which. */
  releaseHeld(): string[] {
    return [...this.held].filter((domain) => {
      const site = this.entries.find((candidate) => candidate.domain === domain);
      if (!site || this.holds(site)) return false;
      this.held.delete(domain);
      return true;
    });
  }

  /** Whether a held site has changes that wait for its own review. One whose zone could not be read is held until a check can say what it would change. */
  private holds(site: PanelSite): boolean {
    return this.planSite(site).problems.length > 0 || Boolean(this.waiting.get(site.domain)?.holds);
  }

  private writeOrder(plan: SitePlan): number {
    const diff = this.diffs.get(plan.domain);
    if (!diff) return 3;
    if (diff.wanted.some((record) => record.name.startsWith("*."))) return 0;
    if (plan.wildcard) return 3;
    const selfNonAddress = diff.wanted.some((record) => !ADDRESS_TYPES.has(record.type)
      && (record.name === plan.domain || record.name.endsWith(`.${plan.domain}`)));
    if (selfNonAddress || (diff.wanted.length > 0 && !plan.wildcardBlocked)) return 1;
    if (diff.wanted.length > 0) return 2;
    return 3;
  }

  /**
   * Makes the given sites and DNS-only domains match once DNS is Automatic.
   * Those with problems are left alone. When `allowRecordName` is provided,
   * record operations targeting any name it rejects are skipped before calling
   * the provider (used by delegated site sync so a role cannot touch apex or
   * sibling records outside the site).
   */
  async enforce(
    domains: string[],
    options: EnforceOptions = {},
  ): Promise<void> {
    const scope = new Set(domains);
    const ready = () => this.planAll(domains)
      .filter((plan) => plan.mode === "enforce" && !plan.problems.length && scope.has(plan.domain));

    if (options.createZones !== false) await this.createZones(ready());
    const targets = ready().filter((plan) => plan.zone);
    if (!targets.length) return;

    const planZoneKey = (plan: SitePlan) => zoneMapKey(plan.zone!.connectionId ?? "", plan.zone!.id);

    await this.enforceMail(targets.filter((plan) => this.profileOf(plan.domain)?.mailcow).map((plan) => plan.domain));

    const after = ready().filter((plan) => plan.zone);
    await Promise.all([...new Set(after.map(planZoneKey))].map(async (key) => {
      const state = this.zones.get(key)!;
      // One zone's writes go in order: wildcard writers first, then explicit/non-address writers (deepest first),
      // then wildcard-blocked explicit sites, then wildcard-covered sites that delete redundant records.
      const ordered = after.filter((candidate) => planZoneKey(candidate) === key)
        .sort((a, b) => (this.writeOrder(a) - this.writeOrder(b)) || (b.domain.length - a.domain.length));
      // Once a write gets no answer, the zone's other sites would each wait as long for theirs.
      let unanswered: ProviderError | null = null;
      for (const plan of ordered) {
        try {
          await this.writeEntry(plan, state, unanswered, options);
        } catch (error) {
          if (error instanceof ProviderError && error.unanswered) unanswered = error;
          this.fail(plan.domain, error);
        }
      }
    }));
  }

  private async writeEntry(plan: SitePlan, state: ZoneState, unanswered: ProviderError | null, options: EnforceOptions): Promise<void> {
    const entry = this.entries.find((site) => site.domain === plan.domain)!;
    if (entry.panel && !this.leavesTunnel(plan)) await this.writePanelRules(entry.domain, state.ref.zone.name);
    let ops = this.opsNow(entry, state, options);
    if (unanswered && ops.length) throw unanswered;
    // Planned again once the answer about the name's rules is in, as what shows it all the same then waits.
    if (!entry.panel) ops = await this.keepPanel(state, ops, Boolean(options.allowRecordName), () => this.opsNow(entry, state, options));
    await this.applyRecords(state, ops, entry.domain, this.diffs.get(entry.domain));
  }

  /** What to write for an entry, planned against live zone records only, so a subdomain site hands off only to a wildcard that is published and unobstructed. */
  private opsNow(entry: PanelSite, state: ZoneState, { allowRecordName, onSkippedRecord }: EnforceOptions): RecordOp[] {
    if (this.planSite(entry).problems.length) return [];
    const ops = this.writable(entry.domain);
    const allowed = ops.filter((op) => staysWithin(op, allowRecordName));
    if (allowed.length === ops.length) return ops;
    // Without the others, these can end a tunnel that the whole plan does not.
    const now = this.takesOffTunnel(allowed, this.publishedIndexFor(state), webNamesOf(allowed)).size ? [] : allowed;
    for (const op of ops) if (!now.includes(op)) onSkippedRecord?.(op);
    return now;
  }

  private async writePanelRules(domain: string, zone: string): Promise<void> {
    await this.panelRules?.write(({ action, subject, detail }) => {
      this.panelRulesWritten = true;
      this.logged([domain], zone, action, subject, detail);
    });
  }

  /**
   * Creates the addresses the given sites and DNS-only domains want at `names`,
   * before a write that ends their wildcard. Nothing else of theirs changes: no
   * other record, zone or Mailcow domain. Provider errors propagate so the
   * caller aborts the write that would end the wildcard.
   */
  async giveAddresses(domains: string[], names: string[], zoneKey?: string): Promise<void> {
    const scope = new Set(domains);
    const nameSet = new Set(names);
    // Two roles may want the same record, which the first one's write settles.
    const given = new Set<string>();
    for (const plan of this.planAll(domains, true)) {
      if (!scope.has(plan.domain) || plan.mode !== "enforce" || plan.problems.length || !plan.zone) continue;
      const planKey = zoneMapKey(plan.zone.connectionId ?? "", plan.zone.id);
      if (zoneKey && planKey !== zoneKey) continue;
      const state = this.zones.get(planKey);
      if (state?.records) await this.giveOwnAddresses(plan, state, nameSet, given);
    }
  }

  private async giveOwnAddresses(plan: SitePlan, state: ZoneState, names: ReadonlySet<string>, given: Set<string>): Promise<void> {
    const { zone, connectionId } = state.ref;
    const provider = this.providers.get(connectionId);
    const profile = this.profileOf(plan.domain);
    if (!provider || !profile) return;
    // A proxy this turns on needs them from the start.
    if (plan.panel && !plan.proxied) await this.writePanelRules(plan.domain, zone.name);
    const records = state.records!;
    const key = (record: RecordWrite) => `${record.type} ${record.name} ${describeRecord(record)}`;
    const planned = normalizeRenderedForProvider(renderProfile(profile, this.vars(plan.domain, zone.name, profile), this.tunneledPanelNames(records)), provider);
    // What proxied the panel hostname until now goes on in its own record.
    const proxied = plan.panel && (Boolean(plan.proxied) || this.panelProxying(plan.domain, state).proxied);
    const diff = diffRecords(withProxy(planned, proxied), records, { allowWildcard: false, publishedIndex: this.publishedIndexFor(state) });
    if (diff.problems.length) return;
    // A CNAME of the panel hostname's makes way for them.
    const ops = diff.ops
      .filter((op) => (plan.panel || op.action === "create") && WEB_TYPES.has(op.record.type) && names.has(op.record.name) && !given.has(key(op.record)));
    if (plan.panel && !this.mayShow && newlyShows(plan.domain, this.publishedIndexFor(state), ops)) return;
    for (const op of ops) given.add(key(op.record));
    await this.applyRecords(state, ops, plan.domain, diff);
  }

  /** The zone `domain` needs, when no connection has it. */
  missingZone(domain: string): string | null {
    const resolved = this.resolve(domain);
    return resolved.kind === "missing" ? resolved.name : null;
  }

  private async createZones(plans: SitePlan[]): Promise<void> {
    const wanted = new Map<string, { createIn: AccountRef; domains: string[] }>();
    const accountName = (ref: AccountRef) => this.connections.find((c) => c.id === ref.connectionId)?.accounts.find((a) => a.id === ref.accountId)?.name || ref.accountId;
    for (const plan of plans) {
      const resolved = this.resolve(plan.domain);
      if (resolved.kind !== "missing" || !resolved.createIn) continue;
      const entry = wanted.get(resolved.name) ?? { createIn: resolved.createIn, domains: [] };
      entry.domains.push(plan.domain);
      wanted.set(resolved.name, entry);
    }
    await Promise.all([...wanted].map(async ([name, { createIn, domains }]) => {
      try {
        const provider = this.providers.get(createIn.connectionId)!;
        if (!provider.createZone || !provider.capabilities.createZone) {
          throw new Error("The selected connection does not create zones");
        }
        const zone = await provider.createZone(name, createIn.accountId);
        const providerLabel = PROVIDER_LABELS[provider.kind];
        this.logged(domains, name, "create", `${providerLabel} zone`,
          `In ${accountName(createIn)}${zone.nameServers.length ? `; nameservers ${zone.nameServers.join(", ")}` : ""}`);
        const ref: ZoneRef = { zone, connectionId: createIn.connectionId, provider: provider.kind };
        const key = zoneMapKey(createIn.connectionId, zone.id);
        this.createdZoneInfo.set(key, [...zone.nameServers]);
        this.zoneRefs.push(ref);
        this.zones.set(key, { ref, records: null, error: null });
        await this.loadZone(ref);
      } catch (error) {
        for (const domain of domains) this.fail(domain, error);
      }
    }));
  }

  private async enforceMail(domains: string[]): Promise<void> {
    const api = this.mailcow;
    if (!api || !domains.length) return;
    const settings = this.context.policy.mailcow;
    const ok: string[] = [];
    await Promise.all(domains.map(async (domain) => {
      const state = this.mail.get(domain);
      if (!state || "error" in state) return;
      try {
        if (!state.exists) {
          await api.addDomain(domain);
          state.exists = await api.hasDomain(domain);
          if (!state.exists) throw new ProviderError("Mailcow", `did not keep the domain ${domain}`);
          this.logged([domain], "", "create", "Mailcow domain", domain);
        }
        if (!state.dkim) {
          if (settings.dkimSource) await api.duplicateDkim(settings.dkimSource, domain);
          else await api.generateDkim(domain, settings.dkimSelector, settings.dkimBits);
          state.dkim = await api.dkim(domain);
          if (!state.dkim) throw new ProviderError("Mailcow", `did not return the DKIM key it made for ${domain}`);
          this.logged([domain], "", "create", "Mailcow DKIM key",
            settings.dkimSource ? `Shared with ${settings.dkimSource}` : `${settings.dkimBits}-bit, selector ${settings.dkimSelector}`);
        }
        ok.push(domain);
      } catch (error) {
        this.fail(domain, error);
      }
    }));

    const mailbox = settings.sharedMailbox;
    if (!mailbox || !ok.length) return;
    try {
      const acl = await api.senderAcl(mailbox);
      if (acl === null) return;
      // The shared mailbox's sender list waits for a held site's review.
      const missing = ok.filter((domain) => !this.held.has(domain) && !aclAllows(acl, domain));
      if (!missing.length) return;
      await api.setSenderAcl(mailbox, [...acl, ...missing.map((domain) => `@${domain}`)]);
      this.logged(missing, "", "update", "Mailcow sender list", `${mailbox} may send as ${missing.map((domain) => `@${domain}`).join(", ")}`);
      const after = await api.senderAcl(mailbox);
      this.acl.set(mailbox, after);
      const refused = missing.filter((domain) => !after || !aclAllows(after, domain));
      for (const domain of refused) this.fail(domain, new ProviderError("Mailcow", `did not let ${mailbox} send as @${domain}`));
    } catch (error) {
      for (const domain of ok) this.fail(domain, error);
    }
  }

  private async applyRecords(state: ZoneState, ops: RecordOp[], domain: string, diff?: Diff): Promise<void> {
    if (!ops.length) return;
    const provider = this.providers.get(state.ref.connectionId)!;
    state.records = await provider.applyRecords(state.ref.zone, ops, state.records!, {
      comment: RECORD_COMMENT,
      onApplied: (op, records) => {
        state.records = records;
        const change = this.recordChange(op, diff, provider.capabilities.proxy);
        this.logged([domain], state.ref.zone.name, op.action, change.subject, change.detail, change.before, this.followsMove(domain, op));
      },
    });
  }

  /** Says so when a record DNS had left as it wanted changes only because this server's address did. */
  private followsMove(domain: string, { action, record, current }: RecordOp): string | undefined {
    const had = action === "update" && this.context.managed?.[domain]?.records.find((tracked) => tracked.id === current?.id);
    if (!had || !sameRecord(had, current!)) return undefined;
    const move = this.context.moves?.find(({ from, to }) => record.content !== current!.content && record.content === current!.content.replaceAll(from, to));
    return move && `address changed from ${move.from} to ${move.to}`;
  }

  private logged(sites: string[], zone: string, action: LogEntry["action"], subject: string, detail: string, before?: string, why?: string): void {
    this.log.push({ at: new Date().toISOString(), sites, zone, action, subject, detail, ...before !== undefined && { before }, ...why && { why } });
  }

  // -------------------------------------------------------------------------
  // What the run leaves behind
  // -------------------------------------------------------------------------

  /**
   * The records an enforcing site has exactly as wanted, to recognise them once
   * the site is gone. A DMARC record tracked in `earlier` stays tracked, unchanged,
   * after its profile's row was edited.
   */
  managed(plans: SitePlan[], earlier: Record<string, ManagedRecords> = {}): Record<string, ManagedRecords> {
    const result: Record<string, ManagedRecords> = {};
    for (const plan of plans) {
      const diff = this.diffs.get(plan.domain);
      if ((!this.context.policy.automatic && !(plan.panel && this.context.panelOnly)) || !plan.zone || !diff) continue;
      const tracked = earlier[plan.domain];
      const before = tracked && inZone(tracked, plan.zone) ? tracked.records : [];
      // One DNS is still to put back stays its own, so a write that failed is tried again rather than reviewed.
      const toPutBack = before.filter((record) => isPublishedDmarc(record) && diff.ops.some((op) => op.record.name === record.name) && !diff.matched.some((current) => current.name === record.name && isPublishedDmarc(current)));
      // Beside a loss that waits for a review, a record that matches is not DNS's own yet.
      const waiting = this.waiting.get(plan.domain)?.names;
      const matched = diff.matched.filter((record) => !waiting?.has(record.name) || !isPublishedDmarc(record));
      // Until an SPF update is written, the record tells which address DNS had there.
      const spfToMove = before.filter((record) => record.type === "TXT" && isSpf(record.content) && diff.ops.some((op) => op.action === "update" && op.current!.id === record.id));
      const records = [...matched, ...toPutBack, ...spfToMove, ...diff.kept.filter((record) => before.some((had) => had.id === record.id && sameRecord(record, had)))];
      const rules = plan.panel ? this.trackedRules(plan.zone, tracked?.rules) : tracked?.rules;
      if (!records.length && !rules?.length) continue;
      const state = this.zones.get(zoneMapKey(plan.zone.connectionId ?? "", plan.zone.id))!;
      result[plan.domain] = {
        zoneId: plan.zone.id,
        zoneName: plan.zone.name,
        connectionId: state.ref.connectionId,
        records: records.map((record) => ({ ...record })),
        ...rules?.length && { rules },
      };
    }
    return result;
  }

  /** Whether any current site's profile writes at a record's name, or the name holds a live panel tunnel CNAME, so removing an orphan never takes it. */
  stillWanted(record: Pick<DnsRecord, "name">): boolean {
    return [...this.diffs.values()].some((diff) => diff.names.includes(record.name))
      || [...this.protectedNames.values()].some((names) => names.includes(record.name))
      || [...this.zones.values()].some((state) => state.records !== null && this.tunneledPanelNames(state.records).has(record.name));
  }

  /**
   * Whether a zone some current site is in could not be read, so what its sites
   * want is unknown. For Cloudflare, matches the physical zone ID across all
   * tokens; for PowerDNS, matches the specific connection and zone.
   */
  unread(zoneId: string, connectionId?: string): boolean {
    const isPowerDns = Boolean(connectionId && this.connectionProvider(connectionId) === "powerdns");
    if (isPowerDns) {
      const state = this.zones.get(zoneMapKey(connectionId!, zoneId));
      return state !== undefined && (state.records === null || state.error !== null);
    }
    return [...this.zones.values()].some((candidate) =>
      candidate.ref.zone.id === zoneId
      && (!connectionId || candidate.ref.provider === "cloudflare")
      && (candidate.records === null || candidate.error !== null));
  }

  /**
   * Whether every connection, the one that wrote a site's records among them,
   * listed its zones and none listed that zone. Cloudflare answers a deleted
   * zone's reads with "Authentication error", so the listing tells it apart.
   */
  zoneGone(entry: Pick<ManagedRecords, "connectionId" | "zoneId">): boolean {
    return this.connections.some((connection) => connection.id === entry.connectionId)
      && this.connections.every((connection) => connection.active)
      && !this.zoneRefs.some((ref) => ref.zone.id === entry.zoneId && (ref.provider === "cloudflare" || ref.connectionId === entry.connectionId));
  }

  /** What is left of an entry whose zone is gone, which took the records along: rules from when the name was in another zone. */
  forgetZone(domain: string, entry: ManagedRecords): ManagedRecords | null {
    const rules = this.standingRules(entry.rules);
    const providerLabel = PROVIDER_LABELS[this.connectionProvider(entry.connectionId)];
    this.logged([domain], entry.zoneName, "delete", `${providerLabel} zone`,
      `Deleted outside DNS, with the ${recordsAndRules(entry.records.length, (entry.rules?.length ?? 0) - rules.length)} DNS wrote for ${domain}`);
    const first = rules[0];
    if (!first) return null;
    const zoneName = this.zoneRefs.find(({ zone }) => zone.id === first.zoneId)?.zone.name ?? entry.zoneName;
    return { zoneId: first.zoneId, zoneName, connectionId: first.connectionId, records: [], rules };
  }

  private zoneRecord(connectionId: string, zoneId: string, zoneName = ""): DnsZone {
    return this.zoneRefs.find((candidate) => candidate.connectionId === connectionId && candidate.zone.id === zoneId)?.zone
      ?? { id: zoneId, name: zoneName, status: "active", nameServers: [], account: { id: "", name: "" } };
  }

  /** The zone's records, read now, through the connection that tracked them. */
  async readZone(connectionId: string, zoneId: string, zoneName = ""): Promise<DnsRecord[]> {
    const provider = this.providers.get(connectionId);
    if (!provider) throw new Error("The connection these records were tracked through has been removed");
    return provider.listRecords(this.zoneRecord(connectionId, zoneId, zoneName));
  }

  async deleteRecords(domain: string, entry: ManagedRecords, ids: string[], published: DnsRecord[], deleted: Set<string>): Promise<void> {
    // With only rules to remove, the connection of the records can be gone.
    if (!ids.length) return;
    const provider = this.providers.get(entry.connectionId)!;
    const zone = this.zoneRecord(entry.connectionId, entry.zoneId, entry.zoneName);
    const ops: RecordOp[] = ids.map((id) => {
      const tracked = entry.records.find((record) => record.id === id)!;
      return { action: "delete", record: tracked, current: tracked };
    });
    const state = [...this.zones.values()].find(({ ref }) => ref.zone.id === entry.zoneId);
    if (state?.records) await this.keepPanel(state, ops);
    await provider.applyRecords(zone, ops, published, {
      onApplied: (op) => {
        if (op.current) deleted.add(op.current.id);
        this.logged([domain], entry.zoneName, "delete", `${op.record.type} ${op.record.name}`, describeRecord(op.record, { proxy: provider.capabilities.proxy }));
      },
    });
  }

  /** The panel hostname's rules in its zone, and those it still has in another. */
  private trackedRules(zone: ZoneView, earlier: TrackedRule[] = []): TrackedRule[] {
    if (!this.panelRules) return earlier;
    const here = (rule: TrackedRule) => rule.zoneId === zone.id;
    const at = { connectionId: zone.connectionId ?? "", zoneId: zone.id };
    return [...this.standingRules(earlier).filter((rule) => !here(rule)), ...this.panelRules.tracked(earlier.filter(here)).map((rule) => ({ ...rule, ...at }))];
  }

  /** Those of `rules` whose own zone is still there. */
  standingRules(rules: TrackedRule[] = []): TrackedRule[] {
    return rules.filter((rule) => !this.zoneGone(rule));
  }

  /** What removing `rules` comes to, without those that are gone or were changed. */
  async ruleRemovals(rules: TrackedRule[] = []): Promise<RuleRemoval[]> {
    const found = await Promise.all(rules.map((rule) => {
      const edge = this.providers.get(rule.connectionId)?.edge;
      if (!edge) return { ...rule, stays: "its Cloudflare connection was removed" };
      const ref = this.zoneRefs.find(({ connectionId, zone }) => connectionId === rule.connectionId && zone.id === rule.zoneId);
      return ruleRemoval(edge, rule, (permission) => ref ? this.writesRecords(ref, permission) : null);
    }));
    return found.filter((rule) => rule !== null);
  }

  /** Deletes those of `rules` the token may, adding their IDs to `deleted`. */
  async deleteRules(domain: string, zoneName: string, rules: RuleRemoval[], deleted: Set<string>): Promise<void> {
    for (const rule of rules) {
      if (rule.stays !== undefined || !await deleteRule(this.providers.get(rule.connectionId)!.edge!, rule, rule.rulesetId)) continue;
      deleted.add(rule.rule.id);
      const { subject, detail } = describePanelRule(domain, rule.phase);
      this.logged([domain], zoneName, "delete", subject, detail);
    }
  }

  /** Resolved zone state and provider for `domain`, or null when no unique zone exists. */
  zoneStateFor(domain: string): { ref: ZoneRef; state: ZoneState; provider: DnsProvider } | null {
    const resolved = this.resolve(domain);
    if (resolved.kind !== "zone") return null;
    const key = zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id);
    const state = this.zones.get(key);
    const provider = this.providers.get(resolved.ref.connectionId);
    if (!state || !provider) return null;
    return { ref: resolved.ref, state, provider };
  }

  /** Diff computed by the most recent plan for `domain`. */
  diffFor(domain: string): Diff | undefined {
    return this.diffs.get(domain);
  }

  /** TXT name|value keys any planned domain's DNS roles manage, so verification TXT actions never touch them. */
  profileTxtKeys(): Set<string> {
    const keys = new Set<string>();
    for (const diff of this.diffs.values()) {
      for (const record of diff.wanted) {
        if (record.type === "TXT") keys.add(txtRecordKey(record.name, record.content));
      }
    }
    return keys;
  }

  /** The name of the zone `domain` resolves to after `discover()`, or null when there is no single one. */
  zoneNameOf(domain: string): string | null {
    const resolved = this.resolve(domain);
    return resolved.kind === "zone" ? resolved.ref.zone.name : null;
  }

  /** The unique key of the zone `domain` resolves to after `discover()`, or null when there is no single one. */
  zoneKeyOf(domain: string): string | null {
    const resolved = this.resolve(domain);
    return resolved.kind === "zone" ? zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id) : null;
  }

  /**
   * Loads the zone covering `domain` even when the site has no DNS role assigned,
   * so delegated site views and verification TXT actions can inspect the zone.
   */
  async loadSiteZone(domain: string): Promise<{ ref: ZoneRef; state: ZoneState; provider: DnsProvider } | null> {
    const resolved = this.resolve(domain);
    if (resolved.kind !== "zone") return null;
    const key = zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id);
    if (!this.zones.has(key)) {
      this.zones.set(key, { ref: resolved.ref, records: null, error: null });
      await this.loadZone(resolved.ref);
    }
    return this.zoneStateFor(domain);
  }

  /** The nameservers of `domain`'s zone: those its provider gives, else its own NS records. */
  nameServersOf(domain: string): string[] {
    const target = this.zoneStateFor(domain);
    if (!target) return [];
    const { name, nameServers } = target.ref.zone;
    return nameServers.length ? nameServers : (target.state.records ?? []).filter((record) => record.type === "NS" && record.name === name)
      .map((record) => record.content.toLowerCase().replace(/\.$/, ""));
  }

  /** What adds `values` to the TXT records at `name`, or takes them away, leaving what else is there. */
  async challengeOps(name: string, values: string[], action: "create" | "delete"): Promise<RecordOp[]> {
    const { state: { records } } = await this.requireSiteZoneRecords(name);
    const at = records.filter((record) => record.name === name);
    if (action === "delete") return at.filter((record) => record.type === "TXT" && values.includes(record.content)).map((current) => ({ action, record: current, current }));
    const cut = records.find((record) => record.type === "NS" && record.name !== this.zoneNameOf(name) && name.endsWith(`.${record.name}`));
    if (cut) failAction(`${cut.name} is delegated to other nameservers by NS records, so a certificate cannot be proven here`);
    const other = at.find((record) => record.type === "CNAME" || record.type === "NS");
    if (other) failAction(`${name} has a ${other.type} record, which leaves no room for the TXT record a certificate needs`);
    const there = at.filter((record) => record.type === "TXT");
    // PowerDNS has one TTL for all records of a name and type.
    const ttl = there[0]?.ttl ?? 60;
    return values.filter((value) => !there.some((record) => record.content === value))
      .map((content) => ({ action, record: { type: "TXT", name, content, proxied: false, ttl, priority: null } }));
  }

  /** Writes what `challengeOps` gave. They are gone again in a minute, so the change log leaves them out. */
  async writeChallenge(name: string, ops: RecordOp[]): Promise<void> {
    if (!ops.length) return;
    const { ref, state, provider } = await this.requireSiteZoneRecords(name);
    // Taking them away only brings back what was there before.
    if (ops[0]!.action === "create") await this.keepPanel(state, ops);
    await provider.applyRecords(ref.zone, ops, state.records, { comment: RECORD_COMMENT, onApplied: (_, records) => { state.records = records; } });
  }

  private async requireSiteZoneRecords(domain: string): Promise<{ ref: ZoneRef; state: ZoneState & { records: DnsRecord[] }; provider: DnsProvider }> {
    const target = await this.loadSiteZone(domain);
    if (!target) failAction(`No DNS zone is connected for ${domain}`);
    if (!target.state.records) throw new Error(target.state.error ?? `The DNS zone for ${domain} could not be read`);
    return target as { ref: ZoneRef; state: ZoneState & { records: DnsRecord[] }; provider: DnsProvider };
  }

  private async applyVerificationTxt(
    domain: string,
    target: { ref: ZoneRef; state: ZoneState & { records: DnsRecord[] }; provider: DnsProvider },
    op: RecordOp,
    profileTxtKeys: ReadonlySet<string>,
    delegated: boolean,
    comment?: string,
  ): Promise<DnsRecord[]> {
    await this.keepPanel(target.state, [op], delegated);
    target.state.records = await target.provider.applyRecords(target.ref.zone, [op], target.state.records, {
      ...(comment ? { comment } : {}),
      onApplied: (applied, records) => {
        target.state.records = records;
        this.logged([domain], target.ref.zone.name, applied.action, `TXT ${applied.record.name}`, describeRecord(applied.record, { proxy: false }));
      },
    });
    return target.state.records.filter((entry) => isSafeVerificationTxtRecord(entry, domain, profileTxtKeys));
  }

  /** The names whose web addresses (A, AAAA, CNAME) `domain`'s roles would serve in its resolved zone, without calling Mailcow. */
  webNames(domain: string): string[] {
    const profile = this.profileOf(domain);
    if (!profile) return [];
    const resolved = this.resolve(domain);
    if (resolved.kind !== "zone") return [];
    const state = this.zones.get(zoneMapKey(resolved.ref.connectionId, resolved.ref.zone.id));
    const tunneled = state?.records ? this.tunneledPanelNames(state.records) : undefined;
    const base = this.vars(domain, resolved.ref.zone.name, profile);
    const rendered = renderProfile(profile, {
      ...base,
      ipv4: base.ipv4 ?? "0.0.0.0",
      ipv6: base.ipv6 ?? "::",
    }, tunneled);
    return [...new Set(rendered.records.filter((record) => WEB_TYPES.has(record.type)).map((record) => record.name))];
  }

  /** The names whose addresses `domain`'s last plan keeps, by a record of their own or a wildcard. */
  addressNames(domain: string): string[] {
    const diff = this.diffs.get(domain);
    return diff ? [...Object.keys(diff.covered), ...diff.wanted.filter((record) => WEB_TYPES.has(record.type)).map((record) => record.name)] : [];
  }

  /** What `domain`'s last plan writes now in its zone, plus DKIM records waiting for Mailcow's key. */
  plannedOps(domain: string, allowRecordName?: (name: string) => boolean): RecordOp[] {
    const diff = this.diffs.get(domain);
    if (!diff || !this.zoneStateFor(domain)?.state.records) return [];
    return [...this.writable(domain), ...diff.waitingDkim.map(createsTxt)].filter((op) => staysWithin(op, allowRecordName));
  }

  /**
   * Those of `names` that a wildcard in `domain`'s zone gives an address, and
   * that have none once `ops` are written; the panel hostname also when they
   * newly show it.
   */
  uncoveredBy(domain: string, ops: RecordOp[], names: string[]): string[] {
    const state = this.zoneStateFor(domain)?.state;
    if (!state?.records) return [];
    const zone = this.publishedIndexFor(state);
    const after = written(zone, ops);
    return names.filter((name) => (addressWildcard(name, zone) && !answering(name, after).length)
      || (name === this.panelHost && this.movesPanel(state, ops)));
  }

  /** Validates that `record` can be added as a verification TXT for `domain`, without writing. */
  async checkVerificationTxt(
    domain: string,
    record: { name: string; content: string },
    profileTxtKeys: ReadonlySet<string>,
  ): Promise<{ ref: ZoneRef; state: ZoneState & { records: DnsRecord[] }; provider: DnsProvider }> {
    const target = await this.requireSiteZoneRecords(domain);
    const existing = target.state.records.filter((entry) => isSafeVerificationTxtRecord(entry, domain, profileTxtKeys));
    if (existing.some((entry) => txtRecordKey(entry.name, entry.content) === txtRecordKey(record.name, record.content))) {
      failAction("That verification TXT record already exists");
    }
    if (existing.length >= MAX_VERIFICATION_TXT_RECORDS) {
      failAction(`At most ${MAX_VERIFICATION_TXT_RECORDS} verification TXT records may exist for ${domain}`);
    }
    return target;
  }

  /** Adds one validated verification TXT record for `domain` and logs the write. */
  async addVerificationTxt(
    domain: string,
    record: { name: string; content: string },
    profileTxtKeys: ReadonlySet<string>,
  ): Promise<DnsRecord[]> {
    const target = await this.checkVerificationTxt(domain, record, profileTxtKeys);
    const ttl = target.provider.capabilities.autoTtl ? 1 : target.provider.defaultTtl;
    const write: RecordWrite = { type: "TXT", name: record.name, content: record.content, proxied: false, ttl, priority: null };
    return this.applyVerificationTxt(domain, target, { action: "create", record: write }, profileTxtKeys, false, "Verification TXT via CloudPanel DNS");
  }

  /** Deletes one verification TXT record by provider id after re-checking every safety rule on the live record. */
  async deleteVerificationTxt(
    domain: string,
    id: string,
    profileTxtKeys: ReadonlySet<string>,
    delegated: boolean,
  ): Promise<DnsRecord[]> {
    const target = await this.requireSiteZoneRecords(domain);
    const current = target.state.records.find((entry) => entry.id === id);
    if (!current) failAction("Verification TXT record was not found");
    if (!isSafeVerificationTxtRecord(current, domain, profileTxtKeys)) {
      failAction("That DNS record cannot be deleted as a verification TXT record");
    }
    return this.applyVerificationTxt(domain, target, { action: "delete", record: current, current }, profileTxtKeys, delegated);
  }
}

/**
 * A record a site CloudPanel just created may write before review: an address
 * at its own name or `www`, or a new record at a name that has no published
 * records yet (such as a missing `*.{domain}` wildcard).
 */
function pointsOwnName(domain: string, op: RecordOp, published: readonly DnsRecord[]): boolean {
  const address = (type: string | undefined) => type === "A" || type === "AAAA" || type === "CNAME";
  const own = (op.record.name === domain || op.record.name === `www.${domain}`) && address(op.record.type);
  if (op.action === "create") return own || !published.some((record) => record.name === op.record.name);
  return own && (!op.current || address(op.current.type));
}

/** The one DMARC value a zone publishes at its own name, which its subdomains follow. */
function zoneDmarc(zone: string, records: readonly DnsRecord[]): { zone: string; record: DnsRecord } | undefined {
  const found = records.filter((record) => record.type === "TXT" && record.name === `_dmarc.${zone}` && isPublishedDmarc(record));
  return found.length === 1 ? { zone, record: found[0]! } : undefined;
}

/** Whether tracked records are in `zone`. A PowerDNS zone's id is its name, which another server's zone can have too. */
const inZone = (tracked: ManagedRecords, zone: ZoneView | null): boolean =>
  tracked.zoneId === zone?.id && (zone.provider !== "powerdns" || tracked.connectionId === zone.connectionId);

const lossKey = (domain: string, change: Change): string => JSON.stringify([domain, change.action, change.subject, change.before ?? change.detail, change.warning]);

/** Whether a new site's certificate can be requested now, and if not, why. */
export function readiness(plan: SitePlan | undefined): { ready: boolean; reason: string; zone?: string; nameServers?: string[] } {
  if (!plan || (!plan.httpProfileId && !plan.mailProfileId)) return { ready: false, reason: "No DNS role is assigned to this site" };
  if (plan.mode !== "enforce") return { ready: false, reason: "DNS is set to Ask first" };
  if (plan.problems.length) return { ready: false, reason: plan.problems.join("; ") };
  if (!plan.zone) return { ready: false, reason: "Its DNS zone is being created" };
  if (plan.zone.status !== "active") {
    const servers = plan.zone.nameServers.length ? `: ${plan.zone.nameServers.join(", ")}` : "";
    return {
      ready: false, reason: `Zone ${plan.zone.name} is ${plan.zone.status}; set its nameservers at the registrar${servers}`,
      zone: plan.zone.name, nameServers: plan.zone.nameServers,
    };
  }
  if (plan.tunneled) return { ready: false, reason: "Its DNS changes would end a Cloudflare Tunnel's record, and wait for review" };
  if (writesOf(plan).some((change) => !change.waits)) return { ready: false, reason: "Some DNS changes have not been made yet" };
  if (plan.httpProfileId && !plan.certificateNames.includes(plan.domain)) return { ready: false, reason: "The HTTP role manages no address for this site" };
  return { ready: true, reason: "DNS is in place" };
}
