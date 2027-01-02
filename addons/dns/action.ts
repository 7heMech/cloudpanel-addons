/**
 * DNS's privileged verbs. Only these read the Cloudflare tokens and the
 * Mailcow key, and nothing they return to the manager contains either.
 *
 * Changes that alter what DNS writes once it is Automatic -- turning that on
 * included -- are not saved straight away: they come back as a review of every
 * create, update and delete they would make, and only a confirmation of that
 * same plan saves and applies them.
 */
import { LOCK_DIR, addonConfigFile, addonStateDir, PANEL_DB, PANEL_IDENTITY_PATH } from "../../lib/paths";
import { compareAscii } from "../../lib/compare";
import { readPanelSites, withPanelDb } from "../../lib/panel-db";
import { DNS_VERBS } from "./verbs";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { getDomain } from "tldts";
import {
  ActionFailure, DELEGATED_FLAG_NAMES, failAction, parseActionFlags, parseDelegatedFlags, readJsonRequest,
  replyToAction, requireRoot,
} from "../../lib/action";
import { errorMessage } from "../../lib/errors";
import { nameSlug } from "../../lib/validate";
import { tryAcquireFileLockSync, withFileLock } from "../../lib/file-lock";
import { DEFAULT_SITE_VHOST_PATHS } from "../../lib/site-vhost";
import { panelUserOwnsSite, panelUserRole } from "../../lib/panel-users";
import { ACCESS_FILE, effectiveAddonAccess, levelSatisfies, readAccessPolicy } from "../../lib/delegated-access";
import { isSafeVerificationTxtRecord, parseVerificationTxtInput } from "./verification-txt";
import { DEFAULT_SMTP_PATHS, smtpRelayAccounts, type SmtpRelayAccount } from "../smtp/action";
import { DEFAULT_PANEL_TWEAKS_PATHS, readTweaks } from "../panel-tweaks/action";
import { detectAddresses, lookFile, NO_LOOK, publicAddresses, readLook, tokenAddresses, type Addresses, type Look } from "../../lib/addresses";
import { askOutside, isFresh, lookOutside, saveLook, type LookOptions } from "./public-address";
import {
  createsTxt, createsZones, DnsRun, MOVES_PANEL, readiness, writesOf, zoneMapKey, type AddressMove, type ConnectionReport, type LogEntry, type ManagedRecords,
  type PanelSite, type RunContext, type SitePlan,
} from "./engine";
import { describePanelRule, recordsAndRules, type Refusals, type RuleRemoval, type TrackedRule } from "./panel-acme";
import { type ApiFetch, redact } from "../../lib/provider-http";
import { dmarcSection, isMisplacedDmarc } from "./dmarc";
import { MailcowApi } from "./mailcow";
import {
  composeProfiles, connectionId, hostname, isMailcowLinked, legacyProfileZones, parseAccountRef, parseMailcow, parsePolicy, parsePowerDnsConnection, parseProfile,
  parseSecrets, profileEffect, profileId, providerId, secretText, ipAddress, EMPTY_MAILCOW, MAX_CONNECTIONS, withDmarcFields,
  MAX_DOMAINS, MAX_PROFILES, type HttpRole, type MailcowSettings, type Policy, type PowerDnsConnection, type Profile, type ProfileRole, type Secrets,
} from "./model";
import { parsePowerDnsApiKey, PowerDnsProvider } from "./powerdns";
import { PROVIDER_LABELS, type DnsRecord, type ProviderKind, type RecordOp } from "./provider";
import { mailcowSeededProfile, presetsFor, seededPolicy, type Preset } from "./presets";
import { decisionKey, parseDecisions, type Decisions, type SiteFit } from "./takeover";
import { canonical, describeRecord, recordsOwnedBy, renderProfile, sameRecord, ZoneRecordIndex } from "./records";
import { coveredHosts, readEdgeSources, readRedirectDomains, type RedirectDomain } from "../../lib/redirect-domains";
import { isStandInSite, readStandInMarks } from "../../lib/stand-ins";
import {
  type CertificateHost, covers, isPublicName, type OrderOptions, SharedCertificates, sharedNames, type Sharing, type SharingOf, sslLockPath,
} from "./shared-certificates";
import type { ChallengeDns, ChallengeTxt } from "./acme-issue";
import { missingRecords } from "./challenge-lookup";
import { clpctlIssue, type SiteCertificateResult } from "../../lib/site-certificate";
import { MANUAL_RETRY_COOLDOWN, NEW_SITE_WINDOW, requestSsl, beginAttempt, dueRequests, endAttempt, type Issue, type SslRequest } from "./ssl";
import { accessView, type AccessView } from "../../lib/cloudflare/access";
import {
  cloudflarePathsFor, cloudflareTokenHolds, tokenHoldsPermissions, hasSharedCloudflareStore, jsonHash, JsonStateDir,
  readCloudflareConnections, readCloudflareSecrets, readCloudflareStatus, readFirewallEdgeNeeds,
  recordCloudflareReports, removeCloudflareConnection, requirePendingReview, sameIdList, saveCloudflareConnection,
  withLastRead, withRedactedActionLock, type CloudflareStorePaths, type PlanReview,
} from "../../lib/cloudflare/store";
import { type PermissionName } from "../../lib/cloudflare/tokens";
import { panelCustomDomainCertificate } from "../../lib/panel-custom-domain";
import { panelUserUid } from "../../lib/sso-auth";
import { log } from "../../lib/log";
import { normalizeIdentityHostname, panelIdentityGuardForIdentity, readPanelIdentity } from "../../lib/panel-identity";

type DnsVerb = keyof typeof DNS_VERBS;

const VERBS = Object.keys(DNS_VERBS) as DnsVerb[];
const NO_BODY: DnsVerb[] = [
  "list", "panel-host-helper", "check", "provision", "new-certificate", "request-ssl", "site-status", "site-detail", "site-sync", "site-retry-ssl",
  "reconcile", "sync-sites", "sync-panel-host",
];
const MAX_BODY = 256 * 1024;
const REVIEW_LIFETIME = 15 * 60_000;
/** How many writes the change log keeps, newest first; the page is sent the first PAGE_LOG of them. */
const MAX_LOG = 1000;
const PAGE_LOG = 200;

const isPowerDnsReport = (entry: { id: string; provider?: ProviderKind }): boolean =>
  entry.provider === "powerdns" || entry.id.startsWith("pdns-");

function clearConnectionRefs(policy: Policy, connectionId: string): void {
  for (const [zone, choice] of Object.entries(policy.zoneChoices)) {
    if (choice.connectionId === connectionId) delete policy.zoneChoices[zone];
  }
  if (policy.createIn?.connectionId === connectionId) policy.createIn = null;
}

interface DnsPaths {
  configFile: string;
  panelDb: string;
  stateDir: string;
  /** Shared Cloudflare connection store; defaults to CLOUDFLARE_STATE_DIR in production. */
  cloudflareDir?: string;
  cloudflareLockFile?: string;
  /** SMTP Relay's configuration, read only for the relay accounts the Mailcow form offers. */
  smtpConfig: string;
  /** Redirects' saved redirects, stand-ins and status, read for warnings and its stand-ins; default to Redirects' own files. */
  redirectsPolicyFile?: string;
  standInsFile?: string;
  redirectsStatusFile?: string;
  /** Panel Tweaks' enable flag and switches, read only to see whether automatic SSL is enabled. */
  panelTweaksConfig?: string;
  panelTweaksFile?: string;
  lockFile: string;
  clpctl: string;
  sqlite3: string;
  nginxVhostDir: string;
  sslCertDir?: string;
  tempDir: string;
  accessFile?: string;
  /** The panel's own hostname and aliases, which no site action may act on. */
  panelIdentityFile?: string;
  rootUid: number;
}

export interface DnsActionOptions {
  paths?: Partial<DnsPaths>;
  input?: string;
  emitReply?: boolean;
  processUid?: number;
  fetch?: ApiFetch;
  /** Test fixtures may provide sites without a CloudPanel database. */
  sites?: () => PanelSite[];
  /** Test fixtures may say what was detected, which also stops DNS from looking. */
  addresses?: () => Addresses;
  look?: LookOptions;
  issue?: Issue;
  /** Test fixtures may stand in for Let's Encrypt, and for the nameservers that show a record. */
  acme?: CertificateHost["acme"] & { missing?: ChallengeDns["missing"] };
  now?: () => number;
  /** Test fixtures may stand in for CloudPanel's custom domain and its certificate. */
  customDomain?: () => { name: string; issued: boolean } | undefined;
}

const DEFAULT_DNS_PATHS: DnsPaths = {
  configFile: addonConfigFile("dns"),
  panelDb: PANEL_DB,
  stateDir: addonStateDir("dns"),
  smtpConfig: DEFAULT_SMTP_PATHS.stateFile,
  lockFile: `${LOCK_DIR}/dns.lock`,
  clpctl: "/usr/bin/clpctl",
  sqlite3: DEFAULT_SITE_VHOST_PATHS.sqlite3,
  nginxVhostDir: DEFAULT_SITE_VHOST_PATHS.nginxVhostDir,
  tempDir: DEFAULT_SITE_VHOST_PATHS.tempDir,
  rootUid: 0,
};

// ---------------------------------------------------------------------------
// What the page is sent
// ---------------------------------------------------------------------------

/** An automatic certificate request that was counted and is about to run. */
interface SslAttempt {
  siteId: number;
  alternativeNames: string[];
}

/** A manual Let's Encrypt retry between its checks and the certificate request. */
interface SslRetry {
  site: PanelSite;
  policy: Policy;
  plan: SitePlan;
  run: DnsRun;
  alternativeNames: string[];
}

export interface SiteView {
  domain: string;
  type: string;
  httpRole: HttpRole;
  httpProfileId: string | null;
  mailProfileId: string | null;
  plan: SitePlan | null;
  ssl: string | null;
  /** True when this domain's Mail role uses Mailcow while Mailcow is not connected. */
  mailcowMissing?: true;
  /** For a site with no role that nobody left so on purpose: how it compares with the profiles. */
  fit?: SiteFit;
  /** The redirect in Redirects whose source or hosts include this domain. */
  redirectedBy?: { source: string; target: string };
}

export type Review = PlanReview<SitePlan>;

/** A write DNS made, and what made it. */
type LogLine = LogEntry & { cause: string };

export type DnsConnectionView = Omit<ConnectionReport, "token" | "refused" | "zoneNames"> & {
  provider: ProviderKind;
  hasToken: boolean;
  access: AccessView | null;
  url?: string;
  serverId?: string;
  defaultTtl?: number;
  createZones?: boolean;
  nameservers?: string[];
};

export interface DnsState {
  automatic: boolean;
  createIn: Policy["createIn"];
  /** `dmarc` is the row the editor shows as fields, for a Mail profile that has one. */
  profiles: (Profile & { sites: number; dmarc: ReturnType<typeof dmarcSection> })[];
  defaultHttpProfileId: string | null;
  defaultMailProfileId: string | null;
  sites: SiteView[];
  connections: DnsConnectionView[];
  accounts: { connectionId: string; accountId: string; label: string }[];
  /** Active or pending zone names the connections reach, for picking a zone on the page. */
  zones: string[];
  mailcow: MailcowSettings & { hasKey: boolean; linked: boolean; affectedSites: string[] };
  /** SMTP Relay's accounts, which the Mailcow form can be filled from. */
  smtpRelays: SmtpRelayAccount[];
  /** `look` is what asking outside for the IPv4 last found. */
  server: Policy["server"] & { detected: Addresses; look: Look };
  /** What the page suggests limiting a Cloudflare token to. */
  tokenIps: string[];
  orphans: { domain: string; zone: string; records: number; rules?: number }[];
  checkedAt: string | null;
  waitUntil: number;
  firewallEnabled?: boolean;
  presets: Preset[];
  /** Newest first. */
  log: LogLine[];
  /** CloudPanel's custom domain, even when DNS does not manage a panel hostname yet. */
  customDomain: { name: string; issued: boolean } | null;
  panelHost: PanelHostView | null;
  /** The sites DNS took over that still have the roles it gave them, until undone or dismissed. */
  taken: { at: string; sites: number } | null;
}

export interface PanelHostView {
  name: string;
  /** What keeps DNS from managing it, such as a CloudPanel site of the same name. */
  problem: string | null;
  plan: SitePlan | null;
  /** CloudPanel's custom domain, if it has one. */
  customDomain: { name: string; issued: boolean } | null;
}

export type DnsReply = DnsState & {
  review?: Review; notice?: string; error?: string; zoneCreated?: boolean;
  /** How long CloudPanel should wait before it asks for the panel hostname's certificate, in milliseconds. */
  waitMs?: number;
};

/** Cloudflare applies a new rule within seconds, but does not say when it has everywhere. */
const RULE_SETTLE_MS = 10_000;

/** Local-only state for CloudPanel's Admin → Settings Custom Domain helper. */
export interface PanelHostHelper {
  connected: boolean;
  hasCloudflare: boolean;
  hasPowerDns: boolean;
  zones: string[];
  panelHost: string | null;
}

/** What a site's own pages may show anyone who can open them: its zone, and the nameservers it waits for. */
export interface SiteDnsStatus {
  zone: string | null;
  status: string | null;
  /** Only while the zone waits for them; an active zone needs nothing set. */
  nameServers: string[];
  /**
   * What happens to the certificate once the zone is active: DNS requests it,
   * the site's own users have to, or it already has a real one.
   */
  certificate: "automatic" | "manual" | "installed";
}

export interface SiteDnsRecordRow {
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  ttl: number;
  priority: number | null;
  status: "ok" | "missing" | "differs" | "extra";
  current?: string;
}

export interface VerificationTxtRecord {
  id: string;
  name: string;
  content: string;
  ttl: number;
}

export interface SiteDnsDetail {
  domain: string;
  siteType: string;
  httpRole: string | null;
  mailRole: string | null;
  managed: boolean;
  automatic: boolean;
  connected: boolean;
  zone: {
    name: string;
    status: string;
    nameServers: string[];
    provider: string;
  } | null;
  status: { label: string; tone: "ok" | "warn" | "bad" | "muted"; hint: string };
  ready: boolean;
  readyReason: string;
  wildcard: string | null;
  wildcardBlocked: string | null;
  records: SiteDnsRecordRow[];
  verificationTxt: VerificationTxtRecord[];
  ssl: {
    installed: boolean;
    state: string;
    canRetry: boolean;
    certificateNames: string[];
    /** How a certificate DNS gets is renewed, or why it was not. */
    note?: string;
    /** It is not renewed, so there is something to retry. */
    failing?: true;
  };
  problems: string[];
  checkedAt: string | null;
  liveRead: boolean;
}

export interface ProvisionReply {
  managed: boolean;
  ready: boolean;
  reason: string;
  /** Only while the site's zone waits for its nameservers, for the page to show them. */
  zone?: string;
  nameServers?: string[];
  /** Which provider owns `zone`, when `zone` is returned. */
  provider?: ProviderKind;
  /** True when provisioning created a brand-new zone that still needs registrar delegation. */
  zoneCreated?: boolean;
  certificateNames: string[];
  /** DNS gets this site's certificate itself: CloudPanel is not to ask for one that names it. */
  shared?: true;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

interface CreatedZoneRecord {
  at: number;
  nameServers: string[];
}

interface Status {
  checkedAt: string | null;
  connections: ConnectionReport[];
  plans: Record<string, SitePlan>;
  backoff: { cloudflare: number; mailcow: number; powerdns?: number };
  /** Whether the panel hostname was last planned proxied; only 2.5.0 writes it. */
  panelProxied?: boolean;
  /**
   * The panel hostname an administrator agreed may show this server's address
   * on Cloudflare, until it is proxied or another; null for none. Absent, 2.5.0
   * left it to what the last check found.
   */
  panelShown?: string | null;
  /** When a rule of the panel hostname was last written, in milliseconds. */
  panelRulesAt?: number;
  /** Cloudflare connection ids saved when DNS last looked; absent before it first did. */
  connectionIds?: string[];
  /** Zones recently created by DNS, keyed by `connectionId:zoneId`, so provision() after sync-sites knows the zone is new and its nameservers. */
  createdZones?: Record<string, CreatedZoneRecord>;
  /** How the sites with no role compared with the profiles when last read. */
  fits?: Record<string, SiteFit>;
  addresses?: Partial<Record<"ipv4" | "ipv6", AddressHistory>>;
}

/** The address the last check used and the one before it. */
interface AddressHistory {
  now: string;
  was?: string;
  by: "typed" | "detected";
  /** What the same source gave before, newest first: the server's own addresses until they changed. */
  earlier?: string[];
}

/** Enough changes for DNS to have missed while a provider could not be reached. */
const EARLIER_ADDRESSES = 5;

interface Pending {
  token: string;
  expiresAt: number;
  /** The policy the review was made against; a different one means the review no longer describes the change. */
  base: string;
  digest: string;
  domains: string[];
  policy?: Policy;
  /** A Mailcow key saved with `policy`, so it is not used before that policy is. */
  mailcowKey?: string;
  removal?: { domain: string; ids: string[] };
  /** Single-host panel hostname preparation (works in Ask first too without touching other sites). */
  panelOnly?: true;
  /** The panel hostname's rules this review goes without, as Cloudflare refused them. */
  panelRefused?: Refusals;
}

/** What removing a domain's leftover records and rules comes to. */
interface Removable {
  run: DnsRun;
  entry: ManagedRecords;
  /** A site, DNS-only domain or redirect has the domain, and its records are not left over. */
  inUse: boolean;
  ids: string[];
  published: DnsRecord[];
  rules: RuleRemoval[];
  plans: SitePlan[];
  /** The zone was deleted. */
  gone?: true;
}

const emptyStatus = (): Status => ({ checkedAt: null, connections: [], plans: {}, backoff: { cloudflare: 0, mailcow: 0, powerdns: 0 } });

function cloudflarePathsOf(paths: DnsPaths): CloudflareStorePaths {
  return cloudflarePathsFor(paths, DEFAULT_DNS_PATHS.stateDir);
}

/** Whether Panel Tweaks is enabled and its automatic SSL switch is on; untrusted or missing files read as off. */
function panelTweaksAutoSsl(paths: DnsPaths): boolean {
  const customState = paths.stateDir !== DEFAULT_DNS_PATHS.stateDir;
  const configFile = paths.panelTweaksConfig ?? (customState ? `${paths.stateDir}/panel-tweaks.conf` : addonConfigFile("panel-tweaks"));
  const tweaksFile = paths.panelTweaksFile ?? (customState ? `${paths.stateDir}/panel-tweaks-tweaks.json` : DEFAULT_PANEL_TWEAKS_PATHS.tweaksFile);
  if (!existsSync(configFile)) return false;
  try {
    return readTweaks({ ...DEFAULT_PANEL_TWEAKS_PATHS, tweaksFile, rootUid: paths.rootUid }).autoSsl;
  } catch {
    return false;
  }
}

class Files extends JsonStateDir<Pending, LogLine> {
  constructor(paths: DnsPaths, readonly cfPaths: CloudflareStorePaths) {
    super(paths.stateDir, paths.rootUid, MAX_LOG);
  }

  policy(): Policy {
    const raw = this.read<unknown>("policy", () => null);
    const parsed = raw === null ? seededPolicy() : parsePolicy(raw);
    const connections = hasSharedCloudflareStore(this.cfPaths) ? readCloudflareConnections(this.cfPaths) : parsed.connections;
    const powerdns = parsed.powerdns ?? [];
    const allIds = new Set([...connections.map((c) => c.id), ...powerdns.map((c) => c.id)]);
    const createIn = parsed.createIn && allIds.has(parsed.createIn.connectionId) ? parsed.createIn : null;
    return { ...parsed, connections, powerdns, createIn };
  }

  savePolicy(policy: Policy): void {
    // Cloudflare connections live in the shared store and zone-wide edge defaults
    // live in Firewall; keep dns/policy.json's legacy connections and per-profile
    // `zone` blocks intact until their migrations finish and strip them.
    const clean = parsePolicy(policy);
    const onDisk = this.read<unknown>("policy", () => null);
    let legacy: Policy["connections"] = [];
    if (!hasSharedCloudflareStore(this.cfPaths) && onDisk !== null) {
      legacy = parsePolicy(onDisk).connections;
    }
    const legacyZones = legacyProfileZones(onDisk);
    const profiles = legacyZones.size > 0
      ? clean.profiles.map((profile) => legacyZones.has(profile.id) ? { ...profile, zone: legacyZones.get(profile.id) } : profile)
      : clean.profiles;
    // Redirects not yet moved to the Redirects addon stay for its migration, which reads them from here.
    const raw = onDisk && typeof onDisk === "object" ? (onDisk as { redirects?: unknown }).redirects : undefined;
    const redirects = Array.isArray(raw) && raw.length ? { redirects: raw } : {};
    this.write("policy", { ...clean, profiles, connections: legacy, ...redirects });
  }

  secrets(): Secrets {
    const parsed = parseSecrets(this.read("secrets", () => ({})));
    const cloudflare = hasSharedCloudflareStore(this.cfPaths) ? readCloudflareSecrets(this.cfPaths) : parsed.cloudflare;
    return { cloudflare, powerdns: parsed.powerdns ?? {}, mailcowKey: parsed.mailcowKey };
  }

  saveSecrets(secrets: Secrets): void {
    // Cloudflare tokens live in the shared store; keep PowerDNS keys and Mailcow's key in dns/secrets.json,
    // without wiping unmigrated legacy Cloudflare tokens while the shared store does not exist yet.
    let legacy: Record<string, string> = {};
    if (!hasSharedCloudflareStore(this.cfPaths)) {
      legacy = parseSecrets(this.read("secrets", () => ({}))).cloudflare;
    }
    const powerdns = secrets.powerdns ?? {};
    this.write("secrets", {
      cloudflare: legacy,
      ...(Object.keys(powerdns).length ? { powerdns } : {}),
      mailcowKey: secrets.mailcowKey,
    });
  }

  status(): Status {
    const stored = { ...emptyStatus(), ...this.read<Partial<Status>>("status", emptyStatus) };
    const shared = hasSharedCloudflareStore(this.cfPaths);
    const { reports, backoffUntil } = readCloudflareStatus(this.cfPaths);
    const storedPdns = stored.connections.filter(isPowerDnsReport).map((entry) => ({ ...entry, provider: "powerdns" as const }));
    const storedCf = stored.connections.filter((entry) => !isPowerDnsReport(entry)).map((entry) => ({ ...entry, provider: "cloudflare" as const }));
    const cfReports = shared ? reports.map((entry) => ({ ...entry, provider: "cloudflare" as const })) : storedCf;
    return {
      ...stored,
      connections: [...cfReports, ...storedPdns],
      backoff: {
        cloudflare: Math.max(stored.backoff.cloudflare, backoffUntil),
        mailcow: stored.backoff.mailcow,
        powerdns: stored.backoff.powerdns ?? 0,
      },
    };
  }

  saveStatus(status: Status): void {
    const connections = hasSharedCloudflareStore(this.cfPaths) ? status.connections.filter(isPowerDnsReport) : status.connections;
    this.write("status", { ...status, connections });
  }

  /** Null until first written. */
  decisions(): Decisions | null {
    const raw = this.read<unknown>("takeover", () => null);
    return parseDecisions(raw);
  }
  /** Whether DNS ever saved a policy or a check, with a provider connected now or not. */
  usedBefore(): boolean { return ["policy", "status"].some((name) => this.read<unknown>(name, () => null) !== null); }
  saveDecisions(decisions: Decisions): void { this.write("takeover", decisions); }

  managed(): Record<string, ManagedRecords> { return this.read("managed", () => ({})); }
  saveManaged(managed: Record<string, ManagedRecords>): void { this.write("managed", managed); }
  ssl(): Record<string, SslRequest> { return this.read("ssl", () => ({})); }
  saveSsl(requests: Record<string, SslRequest>): void { this.write("ssl", requests); }
}

// ---------------------------------------------------------------------------
// CloudPanel's sites
// ---------------------------------------------------------------------------

/** CloudPanel stores UTC without saying so. */
export function panelSites(panelDb: string): PanelSite[] {
  return readPanelSites(panelDb, (raw) => hostname(raw, "a site"));
}

// ---------------------------------------------------------------------------
// One action invocation
// ---------------------------------------------------------------------------

/** Told to a delegated caller, who must not learn which other site it is. */
const ENDS_WILDCARD = "That would end the wildcard DNS record another site here relies on; ask an administrator to do it";

class Action {
  readonly files: Files;
  readonly cfPaths: CloudflareStorePaths;
  private cachedSites: PanelSite[] | null = null;
  private cachedRedirects: RedirectDomain[] | null = null;
  private cachedEdge: { panel: PanelSite[]; hidden: Set<string> } | null = null;
  private cachedAddresses: Addresses | null = null;
  private readonly runs: DnsRun[] = [];
  private mailcowTrial: MailcowApi | null = null;
  private cachedCertificates?: SharedCertificates;
  /** What the change log says made this invocation's writes. */
  cause = "Scheduled check";

  constructor(readonly paths: DnsPaths, readonly options: DnsActionOptions) {
    this.cfPaths = cloudflarePathsOf(paths);
    this.files = new Files(paths, this.cfPaths);
  }

  /** Asked anew each time: a wait for the lock or for a certificate takes minutes. */
  private get now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** CloudPanel's sites as the panel lists them, stand-ins included. */
  panelSites(fresh = false): PanelSite[] {
    if (!this.cachedSites || fresh) this.cachedSites = this.options.sites?.() ?? panelSites(this.paths.panelDb);
    return this.cachedSites;
  }

  /** CloudPanel's sites, without the stand-ins `edgeStandIns` names. */
  sites(fresh = false): PanelSite[] {
    const hidden = this.edgeStandIns(fresh);
    return this.panelSites().filter((site) => !hidden.has(site.domain));
  }

  /**
   * Redirects' stand-in sites whose redirect it serves at Cloudflare's edge,
   * such as during a move there, so DNS never writes over its placeholders.
   * Redirects' state that cannot be trusted leaves out every stand-in, or
   * every site at a redirect's source when the stand-ins cannot be told.
   * Read once per panel read, so one invocation sees one snapshot.
   */
  edgeStandIns(fresh = false): Set<string> {
    const panel = this.panelSites(fresh);
    if (!fresh && this.cachedEdge?.panel === panel) return this.cachedEdge.hidden;
    if (fresh) this.cachedRedirects = null;
    const marks = readStandInMarks(this.paths.standInsFile, this.paths.rootUid);
    const edge = readEdgeSources({ statusFile: this.paths.redirectsStatusFile, rootUid: this.paths.rootUid });
    const sources = marks ? null : new Set(this.redirects().map((redirect) => redirect.source));
    // One moved to this server is DNS's to point here, though its rule stays in Cloudflare until then.
    const moved = new Set(this.redirects().filter((redirect) => redirect.mode === "local").map((redirect) => redirect.source));
    const hidden = new Set(panel
      .filter((site) => (marks ? isStandInSite(marks[site.domain], site, this.now) : sources!.has(site.domain))
        && !moved.has(site.domain) && (edge === null || edge.has(site.domain)))
      .map((site) => site.domain));
    this.cachedEdge = { panel, hidden };
    return hidden;
  }

  /** The domains added with no CloudPanel site, as DNS plans them: a site at one is that site's. */
  dnsOnlyDomains(policy: Policy): string[] {
    const sites = new Set(this.sites().map((site) => site.domain));
    return policy.domains.filter((domain) => !sites.has(domain));
  }

  /** Every domain DNS plans roles for: the sites, then the DNS-only domains. */
  domainsOf(policy: Policy): string[] {
    return [...this.sites().map((site) => site.domain), ...this.dnsOnlyDomains(policy)];
  }

  /** Redirects' domains, read for the warning on DNS rows they cover. */
  redirects(): RedirectDomain[] {
    this.cachedRedirects ??= readRedirectDomains({
      policyFile: this.paths.redirectsPolicyFile, standInsFile: this.paths.standInsFile, rootUid: this.paths.rootUid,
    });
    return this.cachedRedirects;
  }

  addresses(): Addresses {
    const { interfaces, panel, kernel } = this.options.look ?? {};
    this.cachedAddresses ??= this.keepIpv6(this.options.addresses?.() ?? detectAddresses(interfaces, panel, this.savedLook(), kernel));
    return this.cachedAddresses;
  }

  /** Of several IPv6 that reach this server, the one in use stays: first one its records have, then the last check's. */
  private keepIpv6(found: Addresses): Addresses {
    const any = found.ipv6Any;
    if (!any) return found;
    const last = this.files.status().addresses?.ipv6?.now ?? "";
    const held = new Set(Object.values(this.files.managed()).flatMap((entry) => entry.records)
      .map((record) => record.type === "AAAA" ? canonical("AAAA", record.content) : ""));
    return { ...found, ipv6: [last, ...any].find((address) => any.includes(address) && held.has(address)) ?? (any.includes(last) ? last : found.ipv6) };
  }

  /** The addresses in use: the operator's own, else what was detected. */
  private addressesFor({ server }: Policy): Addresses {
    return {
      ...this.addresses(),
      ...server.ipv4 && { ipv4: server.ipv4, unconfirmed: undefined },
      ...server.ipv6 && { ipv6: server.ipv6 },
    };
  }

  private savedLook(): Look {
    return readLook(lookFile(this.paths.stateDir), this.paths.rootUid);
  }

  /** Looks for this server's IPv4 where nothing on it says, and remembers the addresses in use. */
  private async findAddresses(policy: Policy): Promise<void> {
    const look = this.savedLook();
    if (this.mustAsk(policy)) {
      // The gateway's look, which started this check; one more can only fail, and hold up the change.
      if (!isFresh(look, this.now)) saveLook(this.paths, await lookOutside(this.paths, () => this.now, this.options.look));
    } else if (!(this.now - Date.parse(look.confirmedAt ?? "") < REVIEW_LIFETIME)) {
      // Nothing keeps it current now, and no review that is still open shows it.
      rmSync(lookFile(this.paths.stateDir), { force: true });
    }
    this.cachedAddresses = null;
    const status = this.files.status();
    const known = this.addressHistory(policy, this.addressesFor(policy));
    if (JSON.stringify(known) !== JSON.stringify(status.addresses ?? {})) this.files.saveStatus({ ...status, addresses: known });
  }

  /** Whether only others can tell this server's IPv4. Without a provider nothing is written, so no one is asked. */
  private mustAsk({ connections, powerdns, server }: Policy): boolean {
    return !this.options.addresses && Boolean(connections.length || powerdns?.length) && !server.ipv4 && !this.hasPublicIpv4();
  }

  private hasPublicIpv4(): boolean {
    return publicAddresses("IPv4", this.options.look?.interfaces).length > 0;
  }

  /** The saved history with the addresses in use now. */
  private addressHistory({ server }: Policy, used: Addresses): NonNullable<Status["addresses"]> {
    const known = { ...this.files.status().addresses };
    for (const family of ["ipv4", "ipv6"] as const) {
      const now = used[family];
      const last = known[family];
      const by = server[family] ? "typed" : "detected";
      if (!now || (last?.now === now && last.by === by)) continue;
      const was = last?.now === now ? last.was : last?.now;
      const earlier = last && last.by === by && by !== "typed"
        ? [...new Set([last.now, ...last.earlier ?? []])].filter((address) => address !== now).slice(0, EARLIER_ADDRESSES) : [];
      known[family] = { now, by, ...was && { was }, ...earlier.length && { earlier } };
    }
    return known;
  }

  /** Looks outside as the IPv4 is left to DNS again, which no check did while it had another, so the review shows what it finds. */
  async checkOutside(policy: Policy): Promise<void> {
    if (!this.mustAsk(policy)) return;
    const answer = await askOutside(this.options.look);
    if ("failed" in answer) failAction(`This server's IPv4 address was not found: ${answer.failed}`);
    saveLook(this.paths, { ipv4: answer.ipv4, confirmedAt: new Date(this.now).toISOString() });
    this.cachedAddresses = null;
  }

  /** The addresses that took another's place, for a run to say so where it writes the new one. */
  private moves(policy: Policy, used: Addresses): AddressMove[] {
    const known = this.addressHistory(policy, used);
    const { interfaces } = this.options.look ?? {};
    const present = [...publicAddresses("IPv4", interfaces), ...publicAddresses("IPv6", interfaces)];
    return (["ipv4", "ipv6"] as const).flatMap((family) => {
      const to = used[family];
      const { was, earlier = [] } = known[family] ?? {};
      return to ? [...new Set([...was ? [was] : [], ...earlier])].map((from) => ({ from, to, gone: earlier.includes(from) && !present.includes(from) })) : [];
    });
  }

  site(domain: string): PanelSite {
    const site = this.sites().find((candidate) => candidate.domain === domain);
    if (!site) failAction(`CloudPanel has no site ${domain}`);
    return site;
  }

  private secretsWith(mailcowKey?: string): Secrets {
    const secrets = this.files.secrets();
    return mailcowKey === undefined ? secrets : { ...secrets, mailcowKey };
  }

  customDomain(): { name: string; issued: boolean } | undefined {
    if (this.options.customDomain) return this.options.customDomain();
    return panelCustomDomainCertificate([this.paths.rootUid, panelUserUid() ?? this.paths.rootUid]);
  }

  /** CloudPanel serves an issued certificate for the panel hostname, so Cloudflare may proxy it without breaking that certificate's first request. */
  panelProxied(policy: Policy): boolean {
    if (!policy.panelHost) return false;
    const custom = this.customDomain();
    return custom?.name === policy.panelHost && custom.issued;
  }

  /**
   * Whether the panel hostname may show this server's address on Cloudflare. A
   * host that 2.5.0 left unproxied there does already, by records of its own or
   * a wildcard, and goes on following the address.
   */
  private panelShown({ panelHost }: Policy, { panelShown, panelProxied, plans }: Status): boolean {
    if (!panelHost) return false;
    if (panelShown !== undefined) return panelShown === panelHost;
    const entry = this.files.managed()[panelHost];
    const plan = plans[panelHost];
    if (entry?.records.length) return providerOf(entry) === "Cloudflare" && entry.records.every((record) => !record.proxied);
    return Boolean(plan?.wildcard && plan.zone?.provider !== "powerdns" && !plan.proxied && !panelProxied);
  }

  run(policy: Policy, secrets = this.files.secrets(), overrides?: Pick<RunContext, "panelOnly" | "panelRefused" | "review">): DnsRun {
    const status = this.files.status();
    const addresses = this.addressesFor(policy);
    const run = new DnsRun({
      policy, secrets, sites: this.sites(), addresses, moves: this.moves(policy, addresses), fetch: this.options.fetch,
      backoff: status.backoff,
      panelProxied: this.panelProxied(policy),
      panelShown: this.panelShown(policy, status),
      ...overrides,
      managed: this.files.managed(),
      panelDomain: this.customDomain()?.name,
      tokens: Object.fromEntries(status.connections.filter((report) => report?.token).map((report) => [report.id, report.token])),
    });
    this.runs.push(run);
    return run;
  }

  /** Appends what every run wrote, so writes made before a failure are logged too. */
  writeLog(): void {
    this.files.appendLog(this.runs.flatMap((run) => run.log.splice(0)
      .map(({ why, ...entry }) => ({ ...entry, cause: why ? `${this.cause}: ${why}` : this.cause }))));
  }

  async rememberBackoff(): Promise<void> {
    if (!this.runs.length && !this.mailcowTrial) return;
    const status = this.files.status();
    const backoff = { cloudflare: status.backoff.cloudflare, mailcow: status.backoff.mailcow, powerdns: status.backoff.powerdns ?? 0 };
    for (const run of this.runs) {
      const observed = run.backoff();
      backoff.cloudflare = Math.max(backoff.cloudflare, observed.cloudflare);
      backoff.mailcow = Math.max(backoff.mailcow, observed.mailcow);
      backoff.powerdns = Math.max(backoff.powerdns, observed.powerdns);
    }
    backoff.mailcow = Math.max(backoff.mailcow, this.mailcowTrial?.http.backoff.until ?? 0);
    if (JSON.stringify(backoff) !== JSON.stringify(status.backoff)) {
      this.files.saveStatus({ ...status, backoff });
      if (backoff.cloudflare > status.backoff.cloudflare) {
        await recordCloudflareReports([], backoff.cloudflare, false, {}, this.cfPaths);
      }
    }
  }

  /**
   * Saves `next`, and forgets what was written for a current site it no longer
   * enforces: those records are the site's own again, as taking it out of a
   * profile promises, so they are never offered for removal once it is deleted.
   * A site taken out of one role, or moved to another profile in it, keeps only
   * the records its profiles now write at.
   */
  private savePolicy(next: Policy): void {
    let before: Policy | undefined;
    try { before = this.files.policy(); } catch { /* nothing to compare with */ }
    this.files.savePolicy(next);
    if (before && before.panelHost !== next.panelHost) this.files.saveStatus({ ...this.files.status(), panelShown: null });
    this.cleanupManagedForPolicy(next, before);
    this.noteCleared(next, before);
    this.forgetFits(next, before);
  }

  // -------------------------------------------------------------------------
  // Sites with no role
  // -------------------------------------------------------------------------

  private decisions(): Decisions {
    return this.files.decisions() ?? { connected: false, sites: {}, unmanaged: [], offered: [], taken: null };
  }

  /**
   * Brings what was decided in line with the panel's sites. Runs before anything
   * else can save a policy: before this version nothing told a site set to None
   * from one nobody looked at, so where DNS was used every site is only offered
   * a profile.
   */
  syncDecisions(): void {
    const panel = this.panelSites();
    const saved = this.files.decisions();
    const used = saved !== null || this.files.usedBefore();
    // An empty read is a panel database being restored, not every site deleted.
    if (used && !panel.length) return;
    const policy = this.files.policy();
    const { connections, powerdns } = policy;
    const decisions = saved ?? { ...this.decisions(), connected: used, offered: used ? panel.map((site) => site.domain) : [] };
    const connected = decisions.connected || connections.length + (powerdns?.length ?? 0) > 0;
    const sites = Object.fromEntries(panel.map((site) => [site.domain, site.id]));
    // Nothing decided about a deleted site holds for a new one with its name.
    const same = (domain: string) => domain in sites && (!saved || saved.sites[domain] === sites[domain]);
    // One read may lack a site for a moment, so what was decided on it is remembered with its ID.
    const kept = (domain: string) => !(domain in sites) || same(domain);
    const unmanaged = decisions.unmanaged.filter(kept);
    // Once a provider was connected, a site that comes back is offered anyway.
    const offered = decisions.offered.filter(connected ? same : kept);
    // Until a provider is connected, every site there is one to compare on connecting, unless its name or ID was decided on.
    const decided = new Set([...decisions.unmanaged, ...decisions.offered].flatMap((domain) => [domain, decisions.sites[domain]]));
    const later = Object.keys(sites).filter((domain) => !same(domain) && (connected || decided.has(domain) || decided.has(sites[domain])));
    const taken = takenStill(decisions.taken, policy, kept);
    const known = [...unmanaged, ...offered, ...Object.keys(taken?.sites ?? {})].map((domain) => [domain, decisions.sites[domain]]);
    const next: Decisions = { connected, sites: { ...Object.fromEntries(known), ...sites }, unmanaged, offered: [...offered, ...later], taken };
    if (JSON.stringify(next) !== JSON.stringify(saved)) this.files.saveDecisions(next);
  }

  /** A site whose last role is cleared was cleared on purpose, however that was done; one given a role is decided. */
  private noteCleared(next: Policy, before?: Policy): void {
    const sites = new Set(this.panelSites().map((site) => site.domain));
    const cleared = before ? Object.keys(before.assignments).filter((domain) => sites.has(domain) && hasRole(before, domain) && !hasRole(next, domain)) : [];
    this.leaveUnmanaged(cleared, next);
  }

  /** A comparison with a profile that changed says nothing any more; the next check makes a new one. */
  private forgetFits(next: Policy, before?: Policy): void {
    const status = this.files.status();
    const effect = (policy: Policy | undefined, id: string) => { const profile = policy?.profiles.find((candidate) => candidate.id === id); return profile && profileEffect(profile); };
    const stale = Object.entries(status.fits ?? {}).filter(([, fit]) => [fit.http, fit.mail].some((id) => id !== null && effect(before, id) !== effect(next, id)));
    if (!stale.length) return;
    const fits = { ...status.fits };
    for (const [domain] of stale) delete fits[domain];
    this.files.saveStatus({ ...status, fits });
  }

  /**
   * Adds `domains` to the sites left with no role on purpose. Those with a role
   * count as offered: an older release may clear it without saying so here. One
   * whose role changed is no longer among those taken over, so Undo leaves it.
   */
  leaveUnmanaged(domains: string[], policy = this.files.policy()): void {
    const decisions = this.decisions();
    const managed = this.panelSites().map((site) => site.domain).filter((domain) => hasRole(policy, domain));
    const unmanaged = [...new Set([...decisions.unmanaged, ...domains])].filter((domain) => !hasRole(policy, domain));
    const next: Decisions = { ...decisions, unmanaged, offered: [...new Set([...decisions.offered, ...managed])], taken: takenStill(decisions.taken, policy) };
    if (JSON.stringify(next) !== JSON.stringify(decisions)) this.files.saveDecisions(next);
  }

  /** The sites with no role that may be offered one: not those left so on purpose, nor any at the panel's own names. */
  private undecided(policy: Policy): string[] {
    const { unmanaged } = this.decisions();
    const servesPanel = this.panelNameTest(policy);
    return this.sites().map((site) => site.domain)
      .filter((domain) => !hasRole(policy, domain) && !unmanaged.includes(domain) && !servesPanel(domain));
  }

  /** How each of `domains` compares with the profiles, from zones `run` has read; a site that could not be read is left out. */
  private fits(run: DnsRun, domains: string[]): Record<string, SiteFit> {
    const marks = readStandInMarks(this.paths.standInsFile, this.paths.rootUid) ?? {};
    const fits: Record<string, SiteFit> = {};
    for (const domain of domains) {
      // A redirect's stand-in takes an HTTP role only; mail for it is added in DNS by hand.
      const fit = run.fit(domain, !isStandInSite(marks[domain], this.site(domain), this.now));
      if (fit) fits[domain] = fit;
    }
    return fits;
  }

  /**
   * Compares the sites with no role with the profiles, and gives a site the
   * roles its records already have the first time its zone is read, once a full
   * plan shows they change nothing. `policy` is the one `run` plans with.
   * Nothing is written at a provider. Answers the sites taken over.
   */
  private async takeOver(run: DnsRun, policy: Policy, undecided: string[]): Promise<string[]> {
    const status = this.files.status();
    const decisions = this.decisions();
    const read = this.fits(run, undecided);
    const matching = Object.keys(read).filter((domain) => read[domain]!.state === "match");
    for (const domain of matching) policy.assignments[domain] = { http: read[domain]!.http, mail: read[domain]!.mail };
    if (matching.length) await run.load(matching);
    const plans = matching.length ? new Map(run.planAll(matching, true).map((plan) => [plan.domain, plan])) : new Map<string, SitePlan>();
    const taken: string[] = [];
    for (const domain of matching) {
      const plan = plans.get(domain)!;
      const settled = !plan.problems.length && !plan.changes.length;
      if (settled && !decisions.offered.includes(domain)) { taken.push(domain); continue; }
      delete policy.assignments[domain];
      const fit = read[domain]!;
      if (plan.problems.length) read[domain] = { ...fit, state: "none", http: null, mail: null, title: "" };
      else if (plan.changes.length) read[domain] = { ...fit, state: "near", mailcowOnly: true, changes: plan.changes, title: fit.title.replace("every record matches", "but Mailcow is not set up for it") };
    }
    const fits = Object.fromEntries(undecided.flatMap((domain) => {
      const fit = read[domain] ?? status.fits?.[domain];
      return fit && !taken.includes(domain) ? [[domain, fit]] : [];
    }));
    this.files.saveStatus({ ...status, fits });
    if (taken.length) this.savePolicy(policy);
    const seen = Object.keys(read).filter((domain) => read[domain]!.read && !taken.includes(domain));
    const latest = this.decisions();
    const next: Decisions = {
      ...latest,
      offered: [...new Set([...latest.offered, ...seen])],
      taken: taken.length ? {
        at: new Date(this.now).toISOString(),
        sites: { ...latest.taken?.sites, ...Object.fromEntries(taken.map((domain) => [domain, { ...policy.assignments[domain]! }])) },
      } : latest.taken,
    };
    if (JSON.stringify(next) !== JSON.stringify(latest)) this.files.saveDecisions(next);
    return taken;
  }

  /** The sites taken over that still have the roles they were given. */
  private stillTaken(policy: Policy, taken: Decisions["taken"]): string[] {
    const sites = new Set(this.sites().map((site) => site.domain));
    return Object.keys(takenStill(taken, policy)?.sites ?? {}).filter((domain) => sites.has(domain));
  }

  undoTakeover(): DnsReply {
    const { taken } = this.decisions();
    if (!taken) failAction("There is nothing left to undo");
    const policy = this.files.policy();
    const domains = this.stillTaken(policy, taken);
    const next = structuredClone(policy);
    for (const domain of domains) delete next.assignments[domain];
    next.held = next.held.filter((domain) => !domains.includes(domain));
    this.savePolicy(next);
    this.files.savePending(null);
    this.dismissTakeover();
    return this.reply({ notice: `${domains.length} site${domains.length === 1 ? " is" : "s are"} not managed again. Their records stay as they are.` });
  }

  dismissTakeover(): void {
    this.files.saveDecisions({ ...this.decisions(), taken: null });
  }

  /**
   * Saves what sites that differ alike have as profiles of their own, and gives
   * them those once a fresh read shows nothing would change. `key` is the
   * `decisionKey` of what the administrator was shown.
   */
  async keepAsPublished(domains: string[], key: unknown): Promise<DnsReply> {
    const policy = this.files.policy();
    const stale = "These sites changed since the last check. Choose Check now, then decide again";
    const undecided = new Set(this.undecided(policy));
    if (!domains.length || domains.some((domain) => !undecided.has(domain))) failAction(stale);
    const run = this.run(policy);
    await run.discover();
    await run.loadZones(domains);
    const fits = this.fits(run, domains);
    const first = fits[domains[0]!];
    if (!first || first.state !== "near" || domains.some((domain) => !fits[domain] || decisionKey(fits[domain]!, domain) !== key)) failAction(stale);

    const next = structuredClone(policy);
    const made: string[] = [];
    const roleAs = (id: string | null): string | null => {
      const profile = policy.profiles.find((candidate) => candidate.id === id);
      const own = profile && run.asPublished(domains[0]!, profile);
      if (!own) return null;
      if (!own.difference) return id;
      const same = next.profiles.find((candidate) => profileEffect(candidate) === profileEffect(own.profile));
      if (same) return same.id;
      if (next.profiles.length >= MAX_PROFILES) failAction(`At most ${MAX_PROFILES} profiles can be created; delete an unused profile first`);
      const taken = new Set(next.profiles.map((candidate) => candidate.id));
      const names = new Set(next.profiles.map((candidate) => candidate.name));
      const label = `${profile.name}, ${own.difference}`;
      let name = label.slice(0, 40).trimEnd();
      for (let n = 2; names.has(name); n++) name = `${label.slice(0, 36).trimEnd()} ${n}`;
      const base = nameSlug(name, "the profile name", 36);
      let newId = base;
      for (let n = 2; taken.has(newId); n++) newId = `${base}-${n}`;
      const saved = parseProfile({ ...own.profile, id: newId, name });
      this.checkProfile(saved, profile);
      next.profiles.push(saved);
      made.push(name);
      return newId;
    };
    const roles = { http: roleAs(first.http), mail: roleAs(first.mail) };
    for (const domain of domains) next.assignments[domain] = { ...roles };

    const check = this.run(next);
    await check.discover();
    await check.load(domains);
    const plans = check.planAll(domains, true).filter((plan) => domains.includes(plan.domain));
    const off = plans.find((plan) => plan.problems.length || plan.changes.length);
    if (off) failAction(off.problems.length ? `${off.domain}: ${off.problems[0]}` : `${off.domain}'s records cannot be kept as a profile; use a profile for it, or leave it unmanaged`);
    this.savePolicy(next);
    this.files.savePending(null);
    await this.record(check, check.planAll(domains, true), domains);
    return this.reply({ notice: `${domains.length === 1 ? domains[0] : `${domains.length} sites`} kept as published${made.length ? `, with the new profile ${made.join(" and ")}` : ""}.` });
  }

  private cleanupManagedForPolicy(next: Policy, before?: Policy): void {
    const managed = this.files.managed();
    const composed = (policy: Policy, domain: string) => {
      const assigned = policy.assignments[domain];
      const find = (id: string | null | undefined) => policy.profiles.find((profile) => profile.id === id) ?? null;
      return composeProfiles(find(assigned?.http), find(assigned?.mail));
    };
    let changed = false;
    let server: Parameters<typeof recordsOwnedBy>[4] | undefined;
    for (const domain of this.domainsOf(next)) {
      const entry = managed[domain];
      if (!entry) continue;
      const assigned = next.assignments[domain];
      // The rules are from when it was the panel hostname.
      const forget = () => {
        if (entry.rules) managed[domain] = { ...entry, records: [] };
        else delete managed[domain];
      };
      if (!next.automatic || !(assigned?.http || assigned?.mail)) {
        forget();
        changed = true;
        continue;
      }
      const was = before?.assignments[domain];
      if (!was || (was.http === assigned.http && was.mail === assigned.mail)) continue;
      const profile = composed(next, domain);
      if (!profile) continue;
      server ??= { ...this.addressesFor(next), mailcowHost: next.mailcow.host };
      const records = recordsOwnedBy(profile, domain, entry.zoneName, entry.records, server);
      if (records.length === entry.records.length) continue;
      if (records.length) managed[domain] = { ...entry, records };
      else forget();
      changed = true;
    }
    if (changed) this.files.saveManaged(managed);
  }

  /**
   * What a run could not read keeps the last read. A run over some sites adds its refusals to the ones the last full
   * check found, which only another full check clears: a call that succeeded
   * on one zone says nothing of the zones that refused it.
   */
  private withEarlier(run: DnsRun, earlier: ConnectionReport[], domains: string[] | "all"): ConnectionReport[] {
    return run.reports().map((report) => {
      const before = earlier.find((entry) => entry.id === report.id);
      const { refused: seen, allowed: _allowed, ...rest } = withLastRead(report, before);
      const refused = [...new Set([...domains === "all" ? [] : before?.refused ?? [], ...seen ?? []])];
      return { ...rest, ...(refused.length ? { refused } : {}) };
    });
  }

  /** Writes what a run found for `domains`, keeping what it did not look at. */
  async record(run: DnsRun, plans: SitePlan[], domains: string[] | "all"): Promise<void> {
    const status = this.files.status();
    const policy = this.files.policy();
    const checked = plans.filter((plan) => domains === "all" || domains.includes(plan.domain));
    const current = new Set(run.entries.map((site) => site.domain));
    const plansByDomain = domains === "all" ? {} : Object.fromEntries(Object.entries(status.plans).filter(([domain]) => current.has(domain)));
    const unasked = new Set(run.reports().filter((report) => report.transient).map((report) => report.id));
    for (const plan of plans) {
      if (domains !== "all" && !domains.includes(plan.domain)) continue;
      if (plan.httpProfileId || plan.mailProfileId) {
        const last = plan.zone || plan.zoneChoices.length ? null : status.plans[plan.domain]?.zone;
        plansByDomain[plan.domain] = last?.connectionId && unasked.has(last.connectionId) ? { ...plan, zone: last } : plan;
      }
      else delete plansByDomain[plan.domain];
    }
    const shared = hasSharedCloudflareStore(this.cfPaths);
    const nextConnections = run.connections.length || domains === "all" ? this.withEarlier(run, status.connections, domains) : status.connections;
    const storedConnections = shared ? nextConnections.filter(isPowerDnsReport) : nextConnections;
    const createdZones: Record<string, CreatedZoneRecord> = {};
    for (const [key, entry] of Object.entries(status.createdZones ?? {})) {
      if (entry && typeof entry.at === "number" && Array.isArray(entry.nameServers)
        && this.now - entry.at <= NEW_SITE_WINDOW && entry.at <= this.now + 60_000) {
        createdZones[key] = entry;
      }
    }
    const freshCreated = run.newlyCreatedZones();
    // A Cloudflare zone observed as active on a later run has already verified registrar delegation.
    for (const plan of plans) {
      if (!plan.zone || plan.zone.provider === "powerdns" || plan.zone.status !== "active") continue;
      const key = zoneMapKey(plan.zone.connectionId ?? "", plan.zone.id);
      if (!freshCreated.has(key)) delete createdZones[key];
    }
    for (const [key, nameServers] of freshCreated) {
      createdZones[key] = { at: this.now, nameServers };
    }
    const { createdZones: _previousCreated, ...restStatus } = status;
    this.files.saveStatus({
      ...restStatus,
      // Kept from the first run after 2.5.0, whose state tells it only until then.
      panelShown: !checked.some((plan) => plan.panel && plan.proxied) && this.panelShown(policy, status) ? policy.panelHost : null,
      ...run.panelRulesWritten && { panelRulesAt: this.now },
      checkedAt: domains === "all" ? new Date(this.now).toISOString() : status.checkedAt,
      connections: storedConnections,
      plans: plansByDomain,
      ...(Object.keys(createdZones).length ? { createdZones } : {}),
      backoff: run.backoff(),
    });
    const managed = this.files.managed();
    const tracked = run.managed(checked, managed);
    for (const plan of checked) {
      if (tracked[plan.domain]) managed[plan.domain] = tracked[plan.domain]!;
      // A settled enforcing entry handed off to a wildcard has no explicit records left to track.
      else if (plan.mode === "enforce" && plan.zone && !plan.problems.length && plan.wildcard && !writesOf(plan).length) {
        delete managed[plan.domain];
      }
    }
    for (const [domain, entry] of Object.entries(managed)) {
      if (current.has(domain) || !run.zoneGone(entry)) continue;
      const left = run.forgetZone(domain, entry);
      if (left) managed[domain] = left;
      else delete managed[domain];
    }
    this.files.saveManaged(managed);
    if (shared && (run.connections.length || domains === "all")) {
      const cfReports = run.reports().filter((report) => (report.provider ?? "cloudflare") === "cloudflare");
      await recordCloudflareReports(cfReports, run.backoff().cloudflare, domains === "all", run.tokens, this.cfPaths);
    }
  }

  state(): DnsState {
    const policy = this.files.policy();
    const secrets = this.files.secrets();
    const status = this.files.status();
    const ssl = this.files.ssl();
    const sites = this.sites();
    const dnsOnly = this.dnsOnlyDomains(policy);
    const hidden = this.edgeStandIns();
    const domains = new Set([...sites.map((site) => site.domain), ...dnsOnly, ...policy.panelHost ? [policy.panelHost] : []]);
    const accounts = status.connections.flatMap((connection) => connection.accounts.map((account) => ({
      connectionId: connection.id, accountId: account.id, label: `${account.name || account.id} (${connection.label})`,
    })));
    const managed = this.files.managed();
    const decisions = this.decisions();
    const fits = status.fits ?? {};
    const stillTaken = this.stillTaken(policy, decisions.taken).length;
    const mailcowLinked = isMailcowLinked(policy.mailcow, secrets);
    const mailcowAffected = mailcowLinked ? [] : this.mailcowSites(policy).sort();
    const mailcowAffectedSet = new Set(mailcowAffected);
    const redirectedBy = new Map<string, { source: string; target: string }>();
    for (const redirect of this.redirects()) {
      for (const host of [redirect.source, ...coveredHosts(redirect)]) {
        if (!redirectedBy.has(host)) redirectedBy.set(host, { source: redirect.source, target: redirect.target });
      }
    }
    const view = (domain: string, type: string, siteId: number | null): SiteView => {
      const assigned = policy.assignments[domain];
      const httpProfileId = assigned?.http ?? null;
      const mailProfileId = assigned?.mail ?? null;
      const plan = status.plans[domain];
      const request = ssl[domain];
      const redirect = redirectedBy.get(domain);
      const fit = siteId !== null && !httpProfileId && !mailProfileId && !decisions.unmanaged.includes(domain) ? fits[domain] : undefined;
      return {
        domain, type,
        httpRole: httpProfileId ? "site" : "dns-only",
        httpProfileId,
        mailProfileId,
        plan: plan && plan.httpProfileId === httpProfileId && plan.mailProfileId === mailProfileId ? plan : null,
        ssl: httpProfileId && siteId !== null && request && request.siteId === siteId ? request.state : null,
        ...(mailcowAffectedSet.has(domain) ? { mailcowMissing: true as const } : {}),
        ...(fit ? { fit } : {}),
        ...(redirect ? { redirectedBy: redirect } : {}),
      };
    };
    const edgeNeeds = readFirewallEdgeNeeds({ rootUid: this.paths.rootUid });
    const baseConnectionView = (id: string, provider: ProviderKind, label: string) => {
      const stored = status.connections.find((entry) => entry.id === id);
      const { token: _token, refused: _refused, zoneNames: _zoneNames, ...report } = stored ?? {
        id, provider, active: false, status: "unchecked", accounts: [], zones: 0, error: null,
      };
      return { stored, base: { ...report, provider, label } };
    };
    return {
      automatic: policy.automatic,
      createIn: policy.createIn,
      profiles: policy.profiles.map((profile) => ({
        ...profile,
        dmarc: profile.role === "mail" ? dmarcSection(profile.records) : null,
        sites: Object.entries(policy.assignments).filter(([domain, assigned]) =>
          domains.has(domain) && (profile.role === "http" ? assigned.http : assigned.mail) === profile.id).length,
      })),
      defaultHttpProfileId: policy.defaultHttpProfileId,
      defaultMailProfileId: policy.defaultMailProfileId,
      sites: [
        ...sites.map((site) => view(site.domain, site.type, site.id)),
        ...dnsOnly.map((domain) => view(domain, "domain", null)),
      ].sort((a, b) => compareAscii(a.domain, b.domain)),
      connections: [
        ...policy.connections.map((connection): DnsConnectionView => {
          const { stored, base } = baseConnectionView(connection.id, "cloudflare", connection.label);
          return {
            ...base,
            hasToken: Boolean(secrets.cloudflare[connection.id]),
            access: stored?.active ? accessView(stored, edgeNeeds, { requireZoneCreation: createsZones(policy, status.plans, connection.id) }) : null,
          };
        }),
        ...(policy.powerdns ?? []).map((connection): DnsConnectionView => {
          const { base } = baseConnectionView(connection.id, "powerdns", connection.label);
          return {
            ...base,
            url: connection.url, serverId: connection.serverId, defaultTtl: connection.defaultTtl,
            createZones: connection.createZones, nameservers: connection.nameservers,
            hasToken: Boolean(secrets.powerdns?.[connection.id]),
            access: null,
          };
        }),
      ],
      accounts,
      zones: [...new Set(status.connections.flatMap((connection) => connection.zoneNames ?? []))].sort(),
      mailcow: { ...policy.mailcow, hasKey: Boolean(secrets.mailcowKey), linked: mailcowLinked, affectedSites: mailcowAffected },
      smtpRelays: smtpRelayAccounts(this.paths.smtpConfig, this.paths.rootUid),
      server: { ...policy.server, detected: this.addresses(), look: this.hasPublicIpv4() ? NO_LOOK : this.savedLook() },
      tokenIps: tokenAddresses(this.addresses()),
      orphans: Object.entries(managed)
        // A domain in use again can still have the rules from when it was the panel hostname.
        .map(([domain, entry]) => ({
          domain, zone: entry.zoneName, records: domains.has(domain) || hidden.has(domain) ? 0 : entry.records.length,
          ...domain !== policy.panelHost && entry.rules && { rules: entry.rules.length },
        }))
        .filter(({ records, rules }) => records || rules),
      checkedAt: status.checkedAt,
      waitUntil: Math.max(status.backoff.cloudflare, status.backoff.mailcow, status.backoff.powerdns ?? 0),
      firewallEnabled: existsSync(addonConfigFile("firewall")),
      presets: presetsFor(mailcowLinked),
      log: this.files.log().slice(0, PAGE_LOG),
      customDomain: this.customDomain() ?? null,
      panelHost: this.panelHostView(policy, status.plans, sites, dnsOnly),
      taken: decisions.taken && stillTaken ? { at: decisions.taken.at, sites: stillTaken } : null,
    };
  }

  private panelHostView(policy: Policy, plans: Record<string, SitePlan>, sites: PanelSite[], dnsOnly: string[]): PanelHostView | null {
    const name = policy.panelHost;
    if (!name) return null;
    const custom = this.customDomain() ?? null;
    const problem = sites.some((site) => site.domain === name) ? `CloudPanel has a site ${name}; remove the panel hostname or delete the site`
      : dnsOnly.includes(name) ? `${name} is a DNS-only domain; remove the panel hostname or the domain` : null;
    const plan = plans[name];
    return { name, problem, plan: !problem && plan?.panel ? plan : null, customDomain: custom };
  }

  /** From local state alone, so opening Admin → Settings never reaches any DNS provider or waits for the lock. */
  panelHostHelper(): PanelHostHelper {
    const policy = this.files.policy();
    const hasCloudflare = policy.connections.length > 0;
    const hasPowerDns = (policy.powerdns?.length ?? 0) > 0;
    const zones = [...new Set(this.files.status().connections.flatMap((connection) => connection.zoneNames ?? []))].sort();
    return {
      connected: hasCloudflare || hasPowerDns,
      hasCloudflare,
      hasPowerDns,
      zones,
      panelHost: policy.panelHost,
    };
  }

  reply(extra: Partial<Omit<DnsReply, keyof DnsState>> = {}): DnsReply {
    this.writeLog();
    return { ...this.state(), ...extra };
  }

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  /** Reads and plans `domains` without writing anything. */
  async refresh(domains: string[] | "all"): Promise<void> {
    const policy = this.files.policy();
    const run = this.run(policy);
    const planned = run.plannedDomains();
    const chosen = domains === "all" ? planned : planned.filter((domain) => domains.includes(domain));
    if (!chosen.length && domains !== "all") return;
    await run.discover(domains === "all" || panelTokens(policy, chosen));
    await run.load(chosen);
    if (domains === "all") {
      const undecided = this.undecided(policy);
      await run.loadZones(undecided);
      await this.takeOver(run, policy, undecided);
    }
    await this.record(run, run.planAll(domains === "all" ? undefined : chosen, true), domains === "all" ? "all" : chosen);
  }

  /** Every site: read, write what Automatic writes, and record the result. */
  async check(): Promise<SitePlan[]> {
    const before = this.files.policy();
    await this.findAddresses(before);
    const policy = this.adoptNewSites(before);
    this.enqueueNewSiteSsl(before, policy);
    const run = this.run(policy);
    await run.discover(true);
    const planned = run.plannedDomains();
    const undecided = this.undecided(policy);
    await Promise.all([run.load(planned), run.loadZones(undecided)]);
    this.hold(run, policy, this.joined(before, policy).map((site) => site.domain));
    const released = run.releaseHeld();
    if (released.length) {
      policy.held = policy.held.filter((domain) => !released.includes(domain));
      this.savePolicy(policy);
    }
    await run.enforce(planned);
    await this.takeOver(run, policy, undecided);
    const plans = run.planAll(undefined, true);
    await this.record(run, plans, "all");
    return plans;
  }

  /**
   * Puts sites CloudPanel created since the last look into the default
   * HTTP/Mail roles. A site at a DNS-only domain takes it over, keeping its
   * roles and taking the default HTTP role if it has none. A site at one of
   * the panel's own names is given no role.
   */
  adoptNewSites(policy: Policy): Policy {
    const panel = this.panelSites();
    // An empty read is a panel database being restored, not every site deleted.
    if (!panel.length) return policy;
    this.syncDecisions();
    const sites = this.sites();
    const domains = new Set(sites.map((site) => site.domain));
    const hidden = this.edgeStandIns();
    const marks = readStandInMarks(this.paths.standInsFile, this.paths.rootUid) ?? {};
    const known = new Set(policy.knownSiteIds);
    const servesPanel = this.panelNameTest(policy);
    const next = structuredClone(policy);
    for (const site of sites) {
      const listed = next.domains.includes(site.domain);
      if (known.has(site.id) && !listed) continue;
      next.domains = next.domains.filter((domain) => domain !== site.domain);
      if (servesPanel(site.domain)) continue;
      const existing = next.assignments[site.domain] ?? (listed ? { http: null, mail: null } : null);
      // A redirect's stand-in takes the default HTTP role only; mail for it is added in DNS by hand.
      const mail = isStandInSite(marks[site.domain], site, this.now) ? null : next.defaultMailProfileId;
      if (!existing && (next.defaultHttpProfileId || mail)) {
        next.assignments[site.domain] = { http: next.defaultHttpProfileId, mail };
      } else if (existing && !existing.http && next.defaultHttpProfileId) {
        next.assignments[site.domain] = { ...existing, http: next.defaultHttpProfileId };
      }
    }
    for (const domain of Object.keys(next.assignments)) {
      // A stand-in left out while Redirects serves it at the edge keeps its roles for when it is back.
      if (!domains.has(domain) && !next.domains.includes(domain) && !hidden.has(domain)) delete next.assignments[domain];
    }
    next.knownSiteIds = panel.map((site) => site.id);
    next.held = next.held.filter((domain) => next.assignments[domain]);
    if (JSON.stringify(next) !== JSON.stringify(policy)) this.savePolicy(next);
    return next;
  }

  /** Tells the panel's own hostname and aliases, which no site action may act on, from site domains. */
  panelNameTest(policy: Policy): (domain: string) => boolean {
    const identity = readPanelIdentity(this.paths.panelIdentityFile ?? PANEL_IDENTITY_PATH, this.paths.rootUid);
    return (domain) => {
      if (domain === policy.panelHost) return true;
      if (!identity || normalizeIdentityHostname(domain) === null) return false;
      try {
        panelIdentityGuardForIdentity(domain, identity);
        return false;
      } catch {
        return true;
      }
    };
  }

  /** The sites `adoptNewSites` put in a role they lacked. */
  private joined(before: Policy, after: Policy): PanelSite[] {
    const known = new Set(before.knownSiteIds);
    return this.sites().filter((site) => {
      const had = before.assignments[site.domain];
      const has = after.assignments[site.domain];
      return !known.has(site.id) && Boolean((has?.http && !had?.http) || (has?.mail && !had?.mail));
    });
  }

  /**
   * Creating a site points its names here, so a new site's own address records
   * are written straight away. Anything more its profile would change in the
   * zone waits until an administrator reviews the site.
   */
  private hold(run: DnsRun, policy: Policy, domains: string[]): void {
    const held = run.holdForReview(domains);
    if (!held.length) return;
    policy.held = [...policy.held, ...held];
    this.savePolicy(policy);
  }

  /**
   * When Panel Tweaks automatic SSL is enabled and DNS is Automatic, records
   * brand-new self-signed sites within NEW_SITE_WINDOW in ssl.json so sites
   * created via clpctl or whose browser completion tab closed early still get
   * automatic Let's Encrypt retries once DNS is ready.
   */
  private enqueueNewSiteSsl(before: Policy, after: Policy): void {
    if (!after.automatic || !panelTweaksAutoSsl(this.paths)) return;
    const known = new Set(before.knownSiteIds);
    const candidates = this.sites().filter((site) => !known.has(site.id) && Boolean(after.assignments[site.domain]?.http));
    if (!candidates.length) return;
    const requests = this.files.ssl();
    let changed = false;
    for (const site of candidates) {
      const had = requests[site.domain]?.siteId === site.id;
      if (requestSsl(requests, site, this.now) && !had) changed = true;
    }
    if (changed) this.files.saveSsl(requests);
  }

  private recentCreatedZone(key: string): CreatedZoneRecord | null {
    const entry = this.files.status().createdZones?.[key];
    if (!entry || typeof entry.at !== "number" || !Array.isArray(entry.nameServers)) return null;
    if (this.now - entry.at > NEW_SITE_WINDOW || entry.at > this.now + 60_000) return null;
    return entry;
  }

  private async syncSitesRun(): Promise<{ joined: string[]; createdZones: Set<string>; plans: SitePlan[] }> {
    const before = this.files.policy();
    const known = new Set(before.knownSiteIds);
    const added = this.sites().filter((site) => !known.has(site.id) || before.domains.includes(site.domain));
    const current = new Set([...this.domainsOf(before), ...this.edgeStandIns()]);
    const removed = Object.keys(before.assignments).some((domain) => !current.has(domain));
    if (!added.length && !removed) return { joined: [], createdZones: new Set(), plans: [] };
    const policy = this.adoptNewSites(before);
    this.enqueueNewSiteSsl(before, policy);
    const joined = this.joined(before, policy);
    if (!joined.length) return { joined: [], createdZones: new Set(), plans: [] };
    const joinedDomains = joined.map((site) => site.domain);
    const domains = this.wildcardAffected(policy, policy, joinedDomains);
    const run = this.run(policy);
    await run.discover();
    await run.load(domains);
    this.hold(run, policy, joinedDomains);
    await run.enforce(domains);
    const plans = run.planAll(domains, true);
    await this.record(run, plans, domains);
    return { joined: joinedDomains, createdZones: new Set(run.newlyCreatedZones().keys()), plans };
  }

  async syncSites(): Promise<string[]> {
    return (await this.syncSitesRun()).joined;
  }

  /**
   * Run whenever CloudPanel writes a certificate: proxies a panel hostname that
   * could not be before its own certificate was issued.
   */
  panelHostDue(): boolean {
    const policy = this.files.policy();
    const host = policy.panelHost;
    if (!host || !policy.automatic || !this.panelProxied(policy)) return false;
    const plan = this.files.status().plans[host];
    if (plan?.proxied || plan?.zone?.provider === "powerdns") return false;
    // A site or DNS-only domain with the name keeps it out of every run, so there is nothing to wait for the lock over.
    return !policy.domains.includes(host) && !this.sites().some((site) => site.domain === host);
  }

  async syncPanelHost(): Promise<string | null> {
    if (!this.panelHostDue()) return null;
    const policy = this.files.policy();
    const host = policy.panelHost!;
    const run = this.run(policy);
    if (!run.entries.some((entry) => entry.panel)) return null;
    await run.discover();
    await run.load([host]);
    await run.enforce([host]);
    const plans = run.planAll([host], true);
    await this.record(run, plans, [host]);
    const plan = plans.find((candidate) => candidate.domain === host);
    // What could not be written is on the page, and the next check tries it again.
    return plan?.proxied && !plan.problems.length ? `${host} is proxied through Cloudflare` : null;
  }

  /** `asUser` names a non-administrator, who is told whether DNS is ready but not why. */
  async provision(domain: string, ssl: boolean, asUser = ""): Promise<ProvisionReply> {
    const synced = await this.syncSitesRun();
    const policy = this.files.policy();
    // An administrator may apply a DNS-only domain's roles; anything else is a site's.
    const site = asUser || ssl || !this.dnsOnlyDomains(policy).includes(domain) ? this.site(domain) : null;
    const assigned = policy.assignments[domain];
    const hasAny = Boolean(assigned?.http || assigned?.mail);
    if (!hasAny || !policy.automatic) {
      return { managed: false, ready: false, reason: hasAny ? "DNS is set to Ask first" : "No DNS role is assigned to this site", certificateNames: [] };
    }
    if (ssl && !assigned?.http) {
      return { managed: false, ready: false, reason: "This site is DNS-only; DNS does not manage its HTTP records", certificateNames: [] };
    }
    // A site owner's call reaches the DNS provider only for a site made in the last
    // few minutes, the moment it is for; for any other the last check answers.
    // A new site was brought in line just above; one that is not ready yet is tried once more.
    let missingZone: string | null = null;
    let plan = synced.joined.includes(domain) ? synced.plans.find((candidate) => candidate.domain === domain) : undefined;
    const settled = readiness(plan).ready;
    const createdInCall = new Set(synced.createdZones);
    const checkedLive = !(asUser && site && this.now - site.createdAt > NEW_SITE_WINDOW);
    if (!checkedLive) {
      plan = this.files.status().plans[domain];
    } else {
      if (ssl) {
        const requests = this.files.ssl();
        if (site && requestSsl(requests, site, this.now)) this.files.saveSsl(requests);
      }
      if (!settled) {
        const domains = this.wildcardAffected(policy, policy, [domain]);
        const run = this.run(policy);
        await run.discover();
        await run.load(domains);
        await run.enforce(domains, { createZones: !asUser });
        for (const key of run.newlyCreatedZones().keys()) createdInCall.add(key);
        const plans = run.planAll(domains, true);
        await this.record(run, plans, domains);
        plan = plans.find((candidate) => candidate.domain === domain);
        if (asUser) missingZone = run.missingZone(domain);
      }
    }
    const ready = readiness(plan);
    // A plan's problems can name other customers' sites and quote provider
    // or Mailcow errors, which are an administrator's to read. The rest, such
    // as the nameservers a pending zone needs, are the site owner's to act on.
    if (asUser && plan?.problems.length) ready.reason = "an administrator can see why on the DNS page";
    else if (missingZone) ready.reason = zoneIsMissing(missingZone);
    const zone = plan?.zone ?? null;
    const provider = zone?.provider;
    let zoneCreated = false;
    let nameServers = ready.nameServers;
    if (zone && !plan?.problems.length && checkedLive && (ready.ready || zone.status !== "active")) {
      const key = zoneMapKey(zone.connectionId ?? "", zone.id);
      const recent = this.recentCreatedZone(key);
      if (createdInCall.has(key) || (recent && (provider === "powerdns" || zone.status !== "active"))) {
        zoneCreated = true;
        if (!nameServers?.length) {
          const servers = zone.nameServers.length ? zone.nameServers : (recent?.nameServers ?? []);
          if (servers.length) nameServers = servers;
        }
      }
    }
    if (zoneCreated && ready.ready && zone) {
      const servers = nameServers?.length ? `: ${nameServers.join(", ")}` : "";
      return {
        managed: true,
        ready: false,
        reason: `Zone ${zone.name} was just created; set its nameservers at the registrar${servers}`,
        zone: zone.name,
        ...(nameServers?.length ? { nameServers } : {}),
        ...(provider ? { provider } : {}),
        zoneCreated: true,
        certificateNames: [],
      };
    }
    return {
      managed: true,
      ...ready,
      ...(nameServers?.length ? { nameServers } : {}),
      ...(ready.zone && provider ? { provider } : {}),
      ...(zoneCreated ? { zoneCreated: true } : {}),
      certificateNames: ready.ready ? this.certificateNames(plan!) : [],
      ...(ready.ready && this.isShared(domain) ? { shared: true as const } : {}),
    };
  }

  /** From the last check alone, so opening a page never reaches Cloudflare. */
  siteStatus(domain: string): SiteDnsStatus {
    const site = this.site(domain);
    const policy = this.files.policy();
    const plan = this.files.status().plans[domain];
    const request = this.files.ssl()[domain];
    const assigned = policy.assignments[domain];
    const certificate = !site.selfSigned ? "installed"
      : policy.automatic && assigned?.http && request && request.siteId === site.id && !request.done ? "automatic"
      : "manual";
    const zone = assigned && plan && plan.httpProfileId === assigned.http && plan.mailProfileId === assigned.mail ? plan.zone : null;
    if (!zone) return { zone: null, status: null, nameServers: [], certificate };
    return { zone: zone.name, status: zone.status, nameServers: zone.status === "active" ? [] : zone.nameServers, certificate };
  }

  private siteRoleNames(policy: Policy, domain: string): { httpRole: string | null; mailRole: string | null } {
    const assigned = policy.assignments[domain];
    const httpRole = assigned?.http
      ? policy.profiles.find((profile) => profile.role === "http" && profile.id === assigned.http)?.name ?? null
      : null;
    const mailRole = assigned?.mail
      ? policy.profiles.find((profile) => profile.role === "mail" && profile.id === assigned.mail)?.name ?? null
      : null;
    return { httpRole, mailRole };
  }

  private sanitizeSiteProblems(problems: readonly string[], domain: string, zoneName: string | null, delegated: boolean): string[] {
    if (!delegated) return [...problems];
    const out: string[] = [];
    const safePrefix = [domain, `www.${domain}`, `*.${domain}`];
    const sensitive = /token|api|secret|mailcow|connection|account|settings|cloudflare|powerdns|http:|https:/i;
    let genericAdded = false;
    for (const problem of problems) {
      const mentionsOwn = safePrefix.some((name) => problem.toLowerCase().includes(name))
        || (zoneName !== null && problem.toLowerCase().includes(zoneName.toLowerCase()));
      const safeShape = mentionsOwn && !sensitive.test(problem)
        && /(?:delegated to other nameservers|cannot share its name|duplicate record|has (?:NS|SOA) records|not a name in the|wildcard)/i.test(problem);
      if (safeShape) {
        out.push(problem);
      } else if (!genericAdded) {
        genericAdded = true;
        out.push("DNS configuration needs administrator review. Contact an administrator to check DNS settings.");
      }
    }
    return out;
  }

  /**
   * Name filters scoped strictly to `domain`, excluding subdomains owned by
   * another CloudPanel site (including Redirects stand-ins), DNS-only domains,
   * and the panel hostname or aliases.
   */
  private siteRecordGuard(domain: string, policy: Policy, delegated: boolean): {
    ownRecordName: (name: string) => boolean;
    exactSiteName: (name: string) => boolean;
  } {
    const lowerDomain = domain.toLowerCase();
    const identity = readPanelIdentity(this.paths.panelIdentityFile ?? PANEL_IDENTITY_PATH, this.paths.rootUid);
    const otherOwners = [
      ...this.panelSites().map((candidate) => candidate.domain),
      ...this.dnsOnlyDomains(policy),
      ...(policy.panelHost ? [policy.panelHost] : []),
      ...(identity?.primary ? [identity.primary] : []),
      ...(identity?.aliases ?? []),
    ].map((name) => name.toLowerCase()).filter((name) => name !== lowerDomain && name.endsWith(`.${lowerDomain}`));
    const ownedByOther = (lower: string) => otherOwners.some((owner) => lower === owner || lower.endsWith(`.${owner}`));
    return {
      ownRecordName: (name: string) => {
        const lower = name.toLowerCase();
        const own = lower === lowerDomain || lower.endsWith(`.${lowerDomain}`);
        return own && !(delegated && ownedByOther(lower));
      },
      // Without a plan nothing says which names the site's roles own, so a
      // delegated caller sees only the site's own name and its www.
      exactSiteName: (name: string) => {
        const lower = name.toLowerCase();
        return (lower === lowerDomain || lower === `www.${lowerDomain}`) && !ownedByOther(lower);
      },
    };
  }

  private buildSiteDetail(
    site: PanelSite,
    policy: Policy,
    plan: SitePlan | undefined,
    run: DnsRun | null,
    delegated: boolean,
    liveRead: boolean,
  ): SiteDnsDetail {
    const domain = site.domain;
    const { httpRole, mailRole } = this.siteRoleNames(policy, domain);
    const managed = Boolean(httpRole || mailRole);
    const connected = policy.connections.length > 0 || (policy.powerdns?.length ?? 0) > 0;
    const request = this.files.ssl()[domain];
    const zoneState = run?.zoneStateFor(domain) ?? null;
    const zoneInfo = zoneState
      ? {
          name: zoneState.ref.zone.name,
          status: zoneState.ref.zone.status,
          nameServers: [...zoneState.ref.zone.nameServers],
          provider: PROVIDER_LABELS[zoneState.ref.provider],
        }
      : plan?.zone
        ? {
            name: plan.zone.name,
            status: plan.zone.status,
            nameServers: [...plan.zone.nameServers],
            provider: PROVIDER_LABELS[plan.zone.provider ?? "cloudflare"],
          }
        : null;

    const problems = this.sanitizeSiteProblems(plan?.problems ?? [], domain, zoneInfo?.name ?? null, delegated);
    const readyInfo = readiness(plan);
    let readyReason = readyInfo.reason;
    if (delegated && plan?.problems.length) {
      readyReason = problems[0] ?? "DNS configuration needs administrator review";
    }

    const { ownRecordName, exactSiteName } = this.siteRecordGuard(domain, policy, delegated);

    const records: SiteDnsRecordRow[] = [];
    const diff = run?.diffFor(domain);
    const supportsProxy = zoneState?.provider.capabilities.proxy ?? false;
    const toRow = (
      record: { type: string; name: string; content: string; proxied?: boolean; ttl: number; priority?: number | null },
      status: SiteDnsRecordRow["status"],
      current?: string,
    ): SiteDnsRecordRow => ({
      type: record.type, name: record.name, content: record.content,
      ...(supportsProxy ? { proxied: record.proxied } : {}),
      ttl: record.ttl, priority: record.priority ?? null, status,
      ...(current !== undefined ? { current } : {}),
    });
    if (diff) {
      for (const matched of [...diff.matched, ...diff.kept]) {
        if (ownRecordName(matched.name)) records.push(toRow(matched, "ok"));
      }
      for (const op of diff.ops) {
        if (!ownRecordName(op.record.name)) continue;
        records.push(toRow(
          op.record,
          op.action === "create" ? "missing" : op.action === "update" ? "differs" : "extra",
          op.current && op.action === "update" ? describeRecord(op.current, { proxy: supportsProxy }) : undefined,
        ));
      }
    } else if (zoneState?.state.records) {
      for (const published of zoneState.state.records) {
        if (delegated ? !exactSiteName(published.name) : !ownRecordName(published.name)) continue;
        if (published.type === "TXT" && isSafeVerificationTxtRecord(published, domain)) continue;
        records.push(toRow(published, "ok"));
      }
    }

    const profileTxtKeys = run?.profileTxtKeys() ?? new Set<string>();
    const verificationTxt: VerificationTxtRecord[] = (zoneState?.state.records ?? [])
      .filter((entry) => isSafeVerificationTxtRecord(entry, domain, profileTxtKeys))
      .map((entry) => ({ id: entry.id, name: entry.name, content: entry.content, ttl: entry.ttl }))
      .sort((a, b) => compareAscii(a.name, b.name) || compareAscii(a.content, b.content));

    const pendingChanges = plan ? writesOf(plan).filter((change) => !change.waits).length : 0;
    const waitingChanges = (plan?.changes ?? []).filter((change) => change.waits).length;
    const statusSummary: SiteDnsDetail["status"] = !connected
      ? { label: "Not configured", tone: "muted", hint: "An administrator has not connected a DNS provider yet." }
      : !managed
        ? { label: "Not managed", tone: "muted", hint: "No HTTP or Mail DNS role is assigned to this site." }
        : problems.length
          ? { label: "Needs attention", tone: "bad", hint: problems[0]! }
          : zoneInfo && zoneInfo.status !== "active"
            ? { label: `Zone ${zoneInfo.status}`, tone: "warn", hint: "Set these nameservers at the registrar." }
            : waitingChanges
              ? { label: "Waiting for review", tone: "warn", hint: "Additional zone changes are waiting for an administrator." }
              : pendingChanges
                ? { label: `${pendingChanges} ${pendingChanges === 1 ? "change" : "changes"} pending`, tone: "warn", hint: policy.automatic ? "Run Sync DNS to apply." : "DNS is set to Ask first." }
                : { label: "In sync", tone: "ok", hint: plan?.wildcard ? `Covered by ${plan.wildcard}` : (zoneInfo?.name ?? "") };

    const sslInstalled = !site.selfSigned;
    const certificate = this.certificateNote(site, delegated);
    const sslState = sslInstalled
      ? "Let's Encrypt or custom certificate installed"
      : request && request.siteId === site.id && request.state
        ? request.state
        : "Using self-signed placeholder certificate";
    const canRetrySsl = (!sslInstalled || Boolean(certificate.failing)) && Boolean(httpRole) && readyInfo.ready && (plan?.certificateNames.length ?? 0) > 0;

    return {
      domain,
      siteType: site.type,
      httpRole,
      mailRole,
      managed,
      automatic: policy.automatic,
      connected,
      zone: zoneInfo,
      status: statusSummary,
      ready: readyInfo.ready,
      readyReason,
      wildcard: plan?.wildcard ?? null,
      wildcardBlocked: plan?.wildcardBlocked
        ? delegated ? "Another DNS record prevents wildcard coverage; explicit records are used for this site." : plan.wildcardBlocked
        : null,
      records,
      verificationTxt,
      ssl: {
        installed: sslInstalled,
        state: sslState,
        canRetry: canRetrySsl,
        certificateNames: readyInfo.ready && plan ? this.certificateNames(plan) : [],
        ...certificate,
      },
      problems,
      checkedAt: this.files.status().checkedAt,
      liveRead,
    };
  }

  /**
   * Site-scoped DNS view for the embedded DNS tab and SSL/TLS card. Never exposes other sites, connections, or credentials.
   * `cached` answers from the last stored plan with no provider call, as does any provider backoff still running.
   */
  async siteDetail(domain: string, delegated: boolean, cached = false): Promise<SiteDnsDetail> {
    const site = this.site(domain);
    const policy = this.files.policy();
    const connected = policy.connections.length > 0 || (policy.powerdns?.length ?? 0) > 0;
    if (!connected) {
      return this.buildSiteDetail(site, policy, undefined, null, delegated, false);
    }
    const status = this.files.status();
    const waiting = Math.max(status.backoff.cloudflare, status.backoff.mailcow, status.backoff.powerdns ?? 0) > this.now;
    if (cached || waiting) {
      return this.buildSiteDetail(site, policy, status.plans[domain], null, delegated, false);
    }
    const run = this.run(policy);
    try {
      await run.discover(false);
      await run.load([domain]);
      await run.loadSiteZone(domain);
      const plans = run.planAll([domain], true);
      const plan = plans.find((candidate) => candidate.domain === domain);
      return this.buildSiteDetail(site, policy, plan, run, delegated, true);
    } catch {
      return this.buildSiteDetail(site, policy, status.plans[domain], null, delegated, false);
    } finally {
      await this.keepObservedBackoff(status.backoff);
    }
  }

  /** A read outside the DNS lock still keeps a provider's request to wait, so a 429 is never lost. */
  private async keepObservedBackoff(before: Status["backoff"]): Promise<void> {
    const raised = this.runs.some((run) => {
      const observed = run.backoff();
      return observed.cloudflare > before.cloudflare || observed.mailcow > before.mailcow || observed.powerdns > (before.powerdns ?? 0);
    });
    if (!raised) return;
    try {
      await withFileLock(this.paths.lockFile, 10, "DNS is busy", () => this.rememberBackoff());
    } catch (error) {
      log.warn(`DNS could not save a provider backoff: ${errorMessage(error)}`);
    }
  }

  /**
   * Runs provider work for a site action. A delegated caller sees validation
   * refusals as they are, but never a provider's own error text, which the
   * administrator finds in the journal instead.
   */
  private async providerWork<T>(domain: string, delegated: boolean, work: () => Promise<T>): Promise<T> {
    if (!delegated) return work();
    try {
      return await work();
    } catch (error) {
      if (error instanceof ActionFailure) throw error;
      log.warn(`DNS site action for ${domain} failed: ${errorMessage(error)}`);
      failAction("Could not update DNS right now. Contact an administrator if this continues.");
    }
  }

  /**
   * Enforces only `domain`'s own assigned DNS roles, leaving zone-wide settings
   * and other sites untouched. When its new records would end the wildcard that
   * gives another site its address, an administrator's sync gives that site one
   * of its own, and a delegated one is refused. A missing zone is a whole-zone
   * change, so only an administrator's sync creates it.
   */
  async siteSync(domain: string, delegated: boolean): Promise<{ detail: SiteDnsDetail; notice: string }> {
    const site = this.site(domain);
    const policy = this.files.policy();
    const assigned = policy.assignments[domain];
    if (!assigned?.http && !assigned?.mail) {
      failAction("No DNS role is assigned to this site");
    }
    if (!policy.automatic) {
      failAction("DNS is set to Ask first; ask an administrator to apply DNS changes");
    }
    return this.providerWork(domain, delegated, async () => {
      const run = this.run(policy);
      await run.discover(false);
      await run.load([domain]);
      const missingZone = delegated ? run.missingZone(domain) : null;
      if (missingZone) failAction(zoneIsMissing(missingZone));
      let skippedOutside = 0;
      const allowRecordName = delegated ? this.siteRecordGuard(domain, policy, true).ownRecordName : undefined;
      const before = run.planAll([domain], true).find((plan) => plan.domain === domain);
      if (before?.tunneled) {
        failAction(!delegated ? `That would take ${before.tunneled.join(", ")} off the Cloudflare Tunnel; review ${domain} on the DNS page first`
          : before.tunneled.some((name) => name !== domain) ? ENDS_WILDCARD : "These DNS changes wait for an administrator's review");
      }
      const ops = before && !before.problems.length ? run.plannedOps(domain, allowRecordName) : [];
      // A Mail role alone ends its own site's wildcard address by design, and its plan says so.
      const ended = await this.wildcardEnds(run, domain, ops, policy, delegated, !assigned?.http ? [domain] : []);
      if (ended.names.length) await run.giveAddresses(ended.owners, ended.names, run.zoneKeyOf(domain) ?? undefined);
      const beforeLog = run.log.length;
      await run.enforce([domain], allowRecordName ? {
        createZones: false,
        allowRecordName,
        onSkippedRecord: () => { skippedOutside++; },
      } : undefined);
      if (skippedOutside > 0 && run.log.length === beforeLog) {
        failAction("Pending DNS changes affect records outside this site; ask an administrator to sync DNS");
      }
      const touched = [...new Set([domain, ...ended.owners])];
      const plans = run.planAll(touched, true);
      await this.record(run, plans, touched);
      await run.loadSiteZone(domain);
      const plan = plans.find((candidate) => candidate.domain === domain);
      const detail = this.buildSiteDetail(site, policy, plan, run, delegated, true);
      const changes = run.log.filter((entry) => entry.sites.includes(domain)).length;
      const notice = changes
        ? `Synced DNS for ${domain} (${changes} ${changes === 1 ? "change" : "changes"}).${skippedOutside > 0 ? " Pending changes outside this site require an administrator." : ""}`
        : `DNS for ${domain} is already in sync.`;
      return { detail, notice };
    });
  }

  /**
   * First half of a manual Let's Encrypt retry, under the DNS lock: checks the
   * site, its DNS and the cooldown, and records the attempt before the
   * certificate is requested outside the lock. An automatic request already
   * under way keeps its own schedule; with none, the record is finished so
   * the scheduled check never retries on its own.
   */
  async prepareSslRetry(domain: string, delegated: boolean): Promise<SslRetry> {
    const site = this.site(domain);
    if (!site.selfSigned && !this.certificateNote(site, delegated).failing) {
      failAction(`${domain} already has a certificate installed`);
    }
    const policy = this.files.policy();
    if (!policy.assignments[domain]?.http) {
      failAction("An HTTP DNS role must be assigned before retrying Let's Encrypt");
    }
    const requests = this.files.ssl();
    const existing = requests[domain]?.siteId === site.id ? requests[domain] : undefined;
    if (existing?.manualAttemptAt && this.now - existing.manualAttemptAt < MANUAL_RETRY_COOLDOWN) {
      failAction(`Let's Encrypt was just retried for ${domain}; wait a few minutes before trying again`);
    }
    return this.providerWork(domain, delegated, async () => {
      const run = this.run(policy);
      await run.discover(false);
      await run.load([domain]);
      await run.loadSiteZone(domain);
      const plans = run.planAll([domain], true);
      const plan = plans.find((candidate) => candidate.domain === domain);
      const ready = readiness(plan);
      if (!ready.ready || !plan) {
        const sanitized = this.sanitizeSiteProblems(plan?.problems ?? [], domain, plan?.zone?.name ?? null, delegated);
        failAction(delegated && plan?.problems.length ? sanitized[0]! : ready.reason);
      }
      requests[domain] = existing
        ? { ...existing, manualAttemptAt: this.now, state: "Requesting a certificate (manual retry)" }
        : {
            siteId: site.id, requestedAt: this.now, attempts: 0, nextAttemptAt: 0,
            state: "Requesting a certificate (manual retry)", done: true, manualAttemptAt: this.now,
          };
      this.files.saveSsl(requests);
      return { site, policy, plan, run, alternativeNames: plan.certificateNames.filter((name) => name !== domain) };
    });
  }

  /** Last half of a manual retry, under the DNS lock again: records the outcome and leaves any automatic schedule as it was. */
  finishSslRetry(domain: string, retry: SslRetry, issued: boolean, delegated: boolean): { detail: SiteDnsDetail; notice: string } {
    const refreshedSite = this.sites(true).find((candidate) => candidate.id === retry.site.id) ?? retry.site;
    const installed = issued && !refreshedSite.selfSigned;
    const requests = this.files.ssl();
    const current = requests[domain]?.siteId === retry.site.id ? requests[domain] : undefined;
    const shared = this.isShared(domain);
    if (current) {
      requests[domain] = installed
        ? { ...current, done: true, state: "Certificate installed" }
        : { ...current, state: "Manual retry did not install a certificate" };
      // The scheduled check goes on with one that nobody else gives the site.
      if (!installed && shared) Object.assign(requests[domain]!, { done: false, nextAttemptAt: 0, state: "No certificate yet; trying again later" });
      this.files.saveSsl(requests);
    }
    if (!installed && shared) {
      const reason = this.certificates.reason(sharedNames(domain, retry.plan.zone!.name));
      failAction(`No certificate for ${domain} yet${!delegated && reason ? `: ${reason}` : ""}. DNS goes on trying.`);
    }
    if (!installed) {
      failAction(`Let's Encrypt did not issue a certificate for ${domain}. Check that DNS has propagated and try again shortly.`);
    }
    const detail = this.buildSiteDetail(refreshedSite, retry.policy, retry.plan, retry.run, delegated, true);
    return { detail, notice: `Let's Encrypt certificate installed for ${domain}.` };
  }

  /** CloudPanel's own method, whose certificate names the site. */
  private issue(domain: string, alternativeNames: string[]): Promise<boolean> {
    return (this.options.issue ?? clpctlIssue(this.paths.clpctl))(domain, alternativeNames);
  }

  get certificates(): SharedCertificates {
    const { paths, options } = this;
    return this.cachedCertificates ??= new SharedCertificates({
      stateDir: paths.stateDir, rootUid: paths.rootUid, lockFile: paths.lockFile, panelDb: paths.panelDb, clpctl: paths.clpctl,
      now: () => this.now, dns: (domain) => this.challengeDns(domain), checkPlace: (names) => this.checkPlace(names), acme: { fetch: options.fetch, ...options.acme },
    });
  }

  /**
   * Which certificate each site shares, as of the last check or by newer `read`
   * plans. DNS gets it only where it writes the site's web records by itself, so
   * whoever creates a site has one for no zone DNS would not point here for them
   * anyway. CloudPanel's own method is for a site only once it is sure that DNS
   * does not manage it: whatever is not settled yet waits.
   */
  sharing(read: Record<string, SitePlan> = {}): SharingOf {
    const policy = this.files.policy();
    const status = this.files.status();
    const plans = { ...status.plans, ...read };
    const looked = new Set(this.sites().map((site) => site.domain));
    return (domain) => {
      if (!looked.has(domain) || domain === policy.panelHost) return undefined;
      const http = policy.assignments[domain]?.http;
      if (!http) return { own: "DNS has no HTTP role for it" };
      if (!policy.automatic) return { own: "DNS is set to Ask first" };
      const plan = plans[domain];
      return plan?.httpProfileId === http ? this.zoneSharing(plan, status) : { wait: "DNS has not checked it yet" };
    };
  }

  private zoneSharing(plan: SitePlan, { connections }: Status): Sharing {
    const { zone, domain, problems, zoneChoices, newZoneIn } = plan;
    if (!zone) {
      const creator = connections.find((connection) => connection.id === newZoneIn);
      const mayCreate = newZoneIn !== undefined && !creator?.accounts.every(({ id }) => tokenHoldsPermissions(creator.token, { id: "", accountId: id }, ["zone"]) === false);
      const unsettled = zoneChoices.length > 0 || mayCreate || connections.some((connection) => !connection.active);
      const reason = problems[0] ?? "its DNS zone is being created";
      return unsettled ? { wait: reason } : { own: reason };
    }
    if (zone.readOnly) return { own: `the Cloudflare token may not write ${zone.name}` };
    if (zone.status !== "active") return { wait: `zone ${zone.name} is ${zone.status}` };
    // PowerDNS calls a zone active from the start, whether or not its nameservers are set at the registrar.
    if (zone.provider === "powerdns" && this.recentCreatedZone(zoneMapKey(zone.connectionId ?? "", zone.id))) return { wait: `zone ${zone.name} was just created` };
    return { names: sharedNames(domain, zone.name) };
  }

  /** Whether DNS gets the site's certificate, now or once things are settled. */
  isShared(domain: string): boolean {
    const sharing = this.sharing()(domain);
    return sharing !== undefined && !("own" in sharing);
  }

  /** The names a certificate will have of those DNS gives an address. A shared one has no `www` below a subdomain. */
  private certificateNames({ domain, zone, certificateNames }: SitePlan): string[] {
    const names = zone && this.isShared(domain) ? sharedNames(domain, zone.name) : null;
    return certificateNames.filter((name) => !names || covers(names, name));
  }

  /** Before an order, which would fail for the same reasons later. */
  private async checkPlace(names: string[]): Promise<void> {
    const run = this.run(this.files.policy());
    await run.discover(false);
    for (const base of new Set(names.map((name) => name.replace("*.", "")))) await run.challengeOps(`_acme-challenge.${base}`, [], "create");
  }

  /** `domain` is the site an order is for; what runs that died left needs none. */
  challengeDns(domain?: string): ChallengeDns {
    let nameServers: string[] = [];
    let written = 0;
    const change = (records: ChallengeTxt[], action: "create" | "delete", signal: AbortSignal) => underDnsLock(this, this.paths, 50, async () => {
      // The wait for the lock can outlast the order.
      signal.throwIfAborted();
      nameServers = await this.changeChallenge(records, action, domain);
      written = this.now;
    });
    return {
      write: (records, signal) => change(records, "create", signal),
      remove: (records, signal) => change(records, "delete", signal),
      missing: this.options.acme?.missing
        ?? ((records, signal) => missingRecords(nameServers, records, this.now - written, signal, { fetch: this.options.fetch })),
    };
  }

  private async changeChallenge(records: ChallengeTxt[], action: "create" | "delete", domain?: string): Promise<string[]> {
    const policy = this.files.policy();
    const run = this.run(policy);
    await run.discover(false);
    const names = [...new Set(records.map(({ name }) => name))];
    for (const name of names) {
      const ops = await run.challengeOps(name, records.filter((record) => record.name === name).map(({ value }) => value), action);
      if (action === "create" && domain && name !== `_acme-challenge.${run.zoneNameOf(name)}`) await this.keepAddresses(run, domain, ops, policy);
      await run.writeChallenge(name, ops);
    }
    return run.nameServersOf(names[0]!);
  }

  /** A record below a name ends a wildcard's answers there, so each site that relies on them gets its own address first. */
  private async keepAddresses(run: DnsRun, domain: string, ops: RecordOp[], policy: Policy): Promise<void> {
    await run.load([domain]);
    run.planAll([domain], true);
    const target = run.zoneStateFor(domain);
    const tunneled = target?.state.records ? run.takesOffTunnel(ops, new ZoneRecordIndex(target.ref.zone.name, target.state.records)) : new Map();
    if (tunneled.size) failAction("the record it needs would end a Cloudflare Tunnel's record");
    const ended = await this.wildcardEnds(run, domain, ops, policy, false);
    if (!ended.names.length) return;
    await run.giveAddresses(ended.owners, ended.names, run.zoneKeyOf(domain) ?? undefined);
    const touched = [...new Set([domain, ...ended.owners])];
    await this.record(run, run.planAll(touched, true), touched);
  }

  /**
   * The one way a site gets a certificate: the one it shares where DNS writes
   * its zone, else CloudPanel's own. That names the site, where everyone can
   * look it up for good, so it stands in only for a registered domain itself.
   * Runs outside the DNS lock, as it takes minutes.
   */
  async giveCertificate(domain: string, alternativeNames: string[], options: OrderOptions & { quick?: boolean; plan?: SitePlan }): Promise<boolean> {
    const sharing = this.sharing(options.plan && { [domain]: options.plan })(domain);
    if (!sharing || "own" in sharing) return this.issue(domain, alternativeNames);
    if ("wait" in sharing) return false;
    const since = this.now;
    try {
      await this.certificates.give(domain, sharing.names, options);
      return true;
    } catch (error) {
      log.warn(`DNS certificate for ${domain}: ${errorMessage(error)}`);
      return !options.quick && !options.signal.aborted && this.fallBack(domain, sharing.names, alternativeNames, since);
    }
  }

  private async fallBack(domain: string, names: string[] | null, alternativeNames: string[], since: number): Promise<boolean> {
    return isPublicName(domain) && this.certificates.takeFallback(domain, names, since) && this.issue(domain, alternativeNames.filter(isPublicName));
  }

  /** Renews what the sites use. What fails until the end is near is an administrator's to look at. */
  async keepCertificates(options: OrderOptions): Promise<void> {
    await this.certificates.tidy(this.challengeDns());
    const since = this.now;
    const sharingOf = this.sharing();
    for (const domain of await this.certificates.keep(sharingOf, options)) {
      const sharing = sharingOf(domain);
      if (options.signal.aborted || !sharing || "wait" in sharing) continue;
      const lock = tryAcquireFileLockSync(sslLockPath(this.paths.lockFile, domain));
      if (!lock) continue;
      const others = this.files.status().plans[domain]?.certificateNames.filter((name) => name !== domain) ?? [];
      try { await this.fallBack(domain, "names" in sharing ? sharing.names : null, others, since); }
      finally { lock.release(); }
    }
  }

  /** What a site's own pages say of a certificate DNS gets. Only an administrator is told why there is none. */
  private certificateNote(site: PanelSite, delegated: boolean): Pick<SiteDnsDetail["ssl"], "note" | "failing"> {
    const { ours, problem } = this.certificates.statusOf(site.domain, site.certificatePem ?? "");
    if (problem) {
      return { failing: true, note: delegated ? "Could not be renewed yet. Contact an administrator if this continues." : `Could not be renewed: ${problem}` };
    }
    if (ours) return { note: "Renews automatically through DNS." };
    const sharing = site.selfSigned && !delegated ? this.sharing()(site.domain) : undefined;
    const reason = sharing && "names" in sharing && this.certificates.reason(sharing.names);
    return reason ? { note: reason } : {};
  }

  /** Lets a site's first request run now: whoever opened its page is waiting for it. */
  hurrySsl(domain: string): void {
    const requests = this.files.ssl();
    const request = requests[domain];
    if (!request || request.attempts || !this.isShared(domain)) return;
    request.nextAttemptAt = this.now;
    this.files.saveSsl(requests);
  }

  /** Has the scheduled check go on with a site that is still on its placeholder. */
  queueSsl(domain: string): void {
    const requests = this.files.ssl();
    if (requestSsl(requests, this.site(domain), this.now, true)) this.files.saveSsl(requests);
  }

  /**
   * Loads and plans every domain in `domain`'s zone, so a TXT record another
   * site's or DNS-only domain's role writes is protected too. A site with a
   * role that could not be planned is refused, since its own records are unknown.
   */
  private async verificationRun(domain: string, policy: Policy, delegated: boolean): Promise<{ run: DnsRun; plan: SitePlan | undefined }> {
    if (!policy.automatic) {
      failAction(delegated
        ? "DNS is set to Ask first; ask an administrator to change DNS records"
        : "DNS is set to Ask first; turn on Automatic to change TXT records here, or change them at your DNS provider");
    }
    const run = this.run(policy);
    await run.discover(false);
    const zone = run.zoneNameOf(domain);
    const zoneKey = run.zoneKeyOf(domain);
    const inZone = this.domainsUnder(zone, policy).filter((candidate) => {
      const candidateKey = run.zoneKeyOf(candidate);
      return !zoneKey || candidateKey === null || candidateKey === zoneKey;
    });
    // Load only `domain` plus its zone: DKIM labels and values are already blocked
    // as verification TXT records, so sibling Mailcow state is not needed here.
    await run.load([domain]);
    await run.loadSiteZone(domain);
    const plans = run.planAll([domain], true);
    for (const candidate of new Set([domain, ...inZone])) {
      const candidateAssigned = policy.assignments[candidate];
      if (!candidateAssigned?.http && !candidateAssigned?.mail) continue;
      const candidateKey = run.zoneKeyOf(candidate);
      if (zoneKey && candidateKey !== null && candidateKey !== zoneKey) continue;
      if (!run.diffFor(candidate)) {
        failAction(candidate === domain
          ? "This site's DNS roles could not be checked; ask an administrator to review DNS settings"
          : "DNS roles in this zone could not be checked; ask an administrator to review DNS settings");
      }
    }
    return { run, plan: plans.find((candidate) => candidate.domain === domain) };
  }

  private domainsUnder(zone: string | null, policy: Policy): string[] {
    return zone ? this.domainsOf(policy).filter((candidate) => candidate === zone || candidate.endsWith(`.${zone}`)) : [];
  }

  /** The names the panel itself is reached at. */
  private panelNames(policy: Policy): string[] {
    const identity = readPanelIdentity(this.paths.panelIdentityFile ?? PANEL_IDENTITY_PATH, this.paths.rootUid);
    return [policy.panelHost, this.customDomain()?.name, identity?.primary, ...identity?.aliases ?? []].filter((name) => name != null);
  }

  /**
   * The names whose wildcard address ends once `ops` are written in `domain`'s
   * zone, and the domains whose roles then give them one of their own. Refuses
   * when no role does, except at `expected` when no other domain or panel name
   * relies on that name, and for a delegated caller when it is not `domain`'s own.
   */
  private async wildcardEnds(
    run: DnsRun,
    domain: string,
    ops: RecordOp[],
    policy: Policy,
    delegated: boolean,
    expected: string[] = [],
  ): Promise<{ names: string[]; owners: string[] }> {
    const zoneKey = run.zoneKeyOf(domain);
    if (!zoneKey || !ops.length) return { names: [], owners: [] };
    const sameZone = run.entries.map((entry) => entry.domain).filter((candidate) => run.zoneKeyOf(candidate) === zoneKey);
    const webByDomain = new Map(sameZone.map((candidate) => [candidate, run.webNames(candidate)]));
    const panel = new Set(this.panelNames(policy));
    const candidates = [...new Set([
      ...this.panelSites().map((site) => site.domain),
      ...this.dnsOnlyDomains(policy),
      ...panel,
      ...[...webByDomain.values()].flat(),
    ])];
    const names = run.uncoveredBy(domain, ops, candidates);
    if (!names.length) return { names: [], owners: [] };

    const claimedByOther = (name: string) => panel.has(name)
      || sameZone.some((other) => other !== domain && webByDomain.get(other)!.includes(name));
    const exempt = new Set(expected.filter((name) => !claimedByOther(name)));
    const needed = names.filter((name) => !exempt.has(name));
    if (!needed.length) return { names: [], owners: [] };

    const neededSet = new Set(needed);
    const potentialGivers = delegated
      ? (webByDomain.get(domain)?.some((name) => neededSet.has(name)) ? [domain] : [])
      : sameZone.filter((candidate) => webByDomain.get(candidate)!.some((name) => neededSet.has(name)));
    if (!delegated && potentialGivers.length) await run.load(potentialGivers);

    const plans = run.planAll(potentialGivers.length ? potentialGivers : [domain], true);
    const own = delegated ? this.siteRecordGuard(domain, policy, true).ownRecordName : null;
    const giverSet = new Set(potentialGivers);
    const givers = plans.filter((plan) =>
      giverSet.has(plan.domain)
      && plan.mode === "enforce"
      && !plan.problems.length
      && plan.zone !== null
      && zoneMapKey(plan.zone.connectionId ?? "", plan.zone.id) === zoneKey
      && (!own || plan.domain === domain));
    const given = (plan: SitePlan) => run.addressNames(plan.domain).filter((name) => neededSet.has(name) && (!own || own(name)));
    const kept = new Set(givers.flatMap(given));
    const lost = needed.filter((name) => !kept.has(name));
    if (lost.length) {
      failAction(delegated ? lost.every((name) => name === policy.panelHost) ? MOVES_PANEL : ENDS_WILDCARD
        : `That would end the wildcard DNS record that serves ${lost.join(", ")}; give ${lost.length === 1 ? "it an address" : "them addresses"} in DNS first`);
    }
    return { names: [...kept], owners: givers.filter((plan) => given(plan).length).map((plan) => plan.domain) };
  }

  /** Adds a safe verification TXT record under `domain` and logs the change. */
  async siteTxtAdd(domain: string, body: Record<string, unknown>, delegated: boolean): Promise<{ detail: SiteDnsDetail; notice: string }> {
    const site = this.site(domain);
    const input = parseVerificationTxtInput(domain, body.name, body.content);
    const policy = this.files.policy();
    return this.providerWork(domain, delegated, async () => {
      const { run, plan } = await this.verificationRun(domain, policy, delegated);
      const profileTxt = run.profileTxtKeys();
      if (profileTxt.has(`${input.name}|${input.content}`)) {
        failAction("That TXT record is already managed by a DNS role");
      }
      const { ref, state } = await run.checkVerificationTxt(domain, input, profileTxt);
      const txt = [createsTxt(input.name)];
      const tunneled = [...run.takesOffTunnel(txt, new ZoneRecordIndex(ref.zone.name, state.records)).values()].flat();
      if (tunneled.length) {
        failAction(delegated ? ENDS_WILDCARD
          : `That would take ${tunneled.join(", ")} off the Cloudflare Tunnel; at your DNS provider, first give ${tunneled.length === 1 ? "it a CNAME" : "them CNAMEs"} to the tunnel`);
      }
      // A record under a name a wildcard answers for ends that answer, so each such site gets its own address first.
      const ended = await this.wildcardEnds(run, domain, txt, policy, delegated);
      if (ended.names.length) await run.giveAddresses(ended.owners, ended.names, run.zoneKeyOf(domain) ?? undefined);
      await run.addVerificationTxt(domain, input, profileTxt);
      let now = plan;
      if (ended.names.length) {
        const touched = [...new Set([domain, ...ended.owners])];
        const fresh = run.planAll(touched, true);
        await this.record(run, fresh, touched);
        now = fresh.find((candidate) => candidate.domain === domain);
      }
      const detail = this.buildSiteDetail(site, policy, now, run, delegated, true);
      return { detail, notice: `Added verification TXT record at ${input.name}.` };
    });
  }

  /** Deletes one safe verification TXT record by provider id after re-checking every safety rule. */
  async siteTxtDelete(domain: string, body: Record<string, unknown>, delegated: boolean): Promise<{ detail: SiteDnsDetail; notice: string }> {
    const site = this.site(domain);
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || id.length > 256) failAction("Missing verification TXT record id");
    const policy = this.files.policy();
    return this.providerWork(domain, delegated, async () => {
      const { run, plan } = await this.verificationRun(domain, policy, delegated);
      await run.deleteVerificationTxt(domain, id, run.profileTxtKeys(), delegated);
      const detail = this.buildSiteDetail(site, policy, plan, run, delegated, true);
      return { detail, notice: "Removed verification TXT record." };
    });
  }

  /** Sites whose certificate the scheduled check should request now. */
  dueSsl(plans: SitePlan[]): string[] {
    const requests = this.files.ssl();
    if (!Object.keys(requests).length) return [];
    const due = dueRequests(requests, plans, this.sites(true), this.now);
    this.files.saveSsl(requests);
    return due;
  }

  /** Records an attempt for `domain`, or answers null when a change since the check means it is not due any more. */
  beginSslAttempt(domain: string): SslAttempt | null {
    // Earlier certificates may have taken minutes, so neither the plans nor the time of the check still hold.
    const { now } = this;
    const policy = this.files.policy();
    const plan = this.files.status().plans[domain];
    const requests = this.files.ssl();
    const request = requests[domain];
    if (!request || !policy.automatic || !plan?.httpProfileId || plan.httpProfileId !== policy.assignments[domain]?.http) return null;
    if (!dueRequests({ [domain]: request }, [plan], this.sites(true), now).length) return null;
    beginAttempt(request, now);
    this.files.saveSsl(requests);
    return { siteId: request.siteId, alternativeNames: plan.certificateNames.filter((name) => name !== domain) };
  }

  endSslAttempt(domain: string, attempt: SslAttempt, issued: boolean): void {
    const requests = this.files.ssl();
    const request = requests[domain];
    if (request?.siteId !== attempt.siteId) return;
    const installed = issued && this.sites(true).find((site) => site.id === attempt.siteId)?.selfSigned === false;
    endAttempt(request, installed, this.isShared(domain));
    this.files.saveSsl(requests);
  }

  // -------------------------------------------------------------------------
  // Reviews
  // -------------------------------------------------------------------------

  /** The sites and DNS-only domains whose records would change if `after` replaced `before`, once DNS is Automatic. */
  affected(before: Policy, after: Policy): string[] {
    if (!after.automatic) return [];
    const mailcowBefore = JSON.stringify(before.mailcow);
    const mailcowAfter = JSON.stringify(after.mailcow);
    const createIn = JSON.stringify(before.createIn) !== JSON.stringify(after.createIn);
    const rolesOf = (policy: Policy, domain: string): { http: Profile | null; mail: Profile | null } => {
      const assigned = policy.assignments[domain];
      const planned = policy === after ? afterDomains : beforeDomains;
      if (!planned.has(domain)) return { http: null, mail: null };
      return {
        http: assigned?.http ? policy.profiles.find((profile) => profile.role === "http" && profile.id === assigned.http) ?? null : null,
        mail: assigned?.mail ? policy.profiles.find((profile) => profile.role === "mail" && profile.id === assigned.mail) ?? null : null,
      };
    };
    const beforeDomains = new Set(this.domainsOf(before));
    const afterDomains = new Set(this.domainsOf(after));
    const domains = [...new Set([...beforeDomains, ...afterDomains, ...after.panelHost ? [after.panelHost] : []])];
    const direct = domains.filter((domain) => {
      if (domain === after.panelHost && !afterDomains.has(domain)) {
        return !before.automatic || createIn || before.panelHost !== domain || JSON.stringify(before.server) !== JSON.stringify(after.server)
          || Object.keys({ ...before.zoneChoices, ...after.zoneChoices }).some((zone) =>
            (domain === zone || domain.endsWith(`.${zone}`)) && JSON.stringify(before.zoneChoices[zone]) !== JSON.stringify(after.zoneChoices[zone]));
      }
      const next = rolesOf(after, domain);
      if (!next.http && !next.mail) return false;
      if (!before.automatic || createIn) return true;
      if (before.held.includes(domain) && !after.held.includes(domain)) return true;
      const zoneChoiceChanged = Object.keys({ ...before.zoneChoices, ...after.zoneChoices }).some((zone) =>
        (domain === zone || domain.endsWith(`.${zone}`)) && JSON.stringify(before.zoneChoices[zone]) !== JSON.stringify(after.zoneChoices[zone]));
      if (zoneChoiceChanged) return true;
      if (JSON.stringify(before.server) !== JSON.stringify(after.server)) return true;
      const previous = rolesOf(before, domain);
      if ((previous.http?.id ?? null) !== (next.http?.id ?? null)) return true;
      if ((previous.mail?.id ?? null) !== (next.mail?.id ?? null)) return true;
      if (next.http && (!previous.http || profileEffect(previous.http) !== profileEffect(next.http))) return true;
      if (next.mail && (!previous.mail || profileEffect(previous.mail) !== profileEffect(next.mail))) return true;
      if (next.mail?.mailcow && mailcowBefore !== mailcowAfter) return true;
      return false;
    });
    return this.wildcardAffected(before, after, direct);
  }

  /**
   * Expands `direct` with managed subdomains whose wildcard coverage could
   * change: subdomains under a changed wildcard writer (including `*.{zone}`),
   * managed subdomain ancestors that a new descendant would turn into an ENT,
   * and subdomains sharing an intermediate ancestor above the registrable base.
   */
  private wildcardAffected(before: Policy, after: Policy, direct: string[]): string[] {
    if (!direct.length) return [];
    const profilesOf = (policy: Policy, domain: string): Profile[] => {
      const assigned = policy.assignments[domain];
      const http = assigned?.http ? policy.profiles.find((profile) => profile.role === "http" && profile.id === assigned.http) : undefined;
      const mail = assigned?.mail ? policy.profiles.find((profile) => profile.role === "mail" && profile.id === assigned.mail) : undefined;
      return [http, mail].filter((profile): profile is Profile => Boolean(profile));
    };
    const registrable = (domain: string) => getDomain(domain, { allowPrivateDomains: false }) ?? domain;
    const hasWildcard = (profile: Profile) => profile.records.some((row) => row.name.startsWith("*."));
    const wildcardBases = new Set<string>();
    const wildcardHosts: string[] = [];
    for (const domain of direct) {
      const profiles = [...profilesOf(before, domain), ...profilesOf(after, domain)];
      if (!profiles.some(hasWildcard)) continue;
      wildcardHosts.push(domain);
      if (profiles.some((profile) => profile.records.some((row) => row.name.startsWith("*.") && row.name.includes("{zone}")))) {
        wildcardBases.add(registrable(domain));
      }
    }
    const intermediateAncestors = (domain: string): string[] => {
      const base = registrable(domain);
      const list: string[] = [];
      let current = domain;
      while (current !== base) {
        const dot = current.indexOf(".");
        if (dot < 0) break;
        current = current.slice(dot + 1);
        if (current !== base) list.push(current);
      }
      return list;
    };
    const directSet = new Set(direct);
    const directIntermediates = new Set(direct.flatMap(intermediateAncestors));
    const domains = [...new Set([...this.domainsOf(after), ...after.panelHost ? [after.panelHost] : []])];
    const set = new Set(direct);
    for (const domain of domains) {
      if (set.has(domain)) continue;
      if (!profilesOf(after, domain).length && domain !== after.panelHost) continue;
      const base = registrable(domain);
      if (domain === base) continue;
      if (wildcardHosts.some((root) => domain.endsWith(`.${root}`)) || wildcardBases.has(base)) {
        set.add(domain);
        continue;
      }
      if (direct.some((changed) => changed.endsWith(`.${domain}`))
        || intermediateAncestors(domain).some((ancestor) => directIntermediates.has(ancestor) || directSet.has(ancestor))) {
        set.add(domain);
      }
    }
    return [...set];
  }

  private digest(plans: SitePlan[], run?: DnsRun): string {
    return jsonHash(plans.map((plan) => [
      plan.domain,
      plan.zone ? [plan.zone.provider ?? "cloudflare", plan.zone.connectionId ?? "", plan.zone.id] : null,
      plan.zone ? null : (run?.creationTarget(plan.domain) ?? null),
      plan.changes,
      plan.problems,
      plan.tunneled ?? [],
    ]));
  }

  /** Saves `next`, and a new Mailcow key with it, straight away, or answers with the review it needs first. */
  async change(next: Policy, notice: string, refresh: string[] | "all" = [], mailcowKey?: string, waiting: string[] = []): Promise<DnsReply> {
    const before = this.files.policy();
    const domains = [...new Set([...this.affected(before, next), ...waiting])];
    if (!domains.length) {
      this.savePolicy(next);
      if (mailcowKey !== undefined) this.files.saveSecrets(this.secretsWith(mailcowKey));
      this.files.savePending(null);
      await this.tryRefresh(refresh);
      return this.reply({ notice });
    }
    return this.review(before, next, domains, undefined, mailcowKey);
  }

  /** The panel hostname, with the sites its record bears on, while that waits for a review. */
  panelWaiting(policy: Policy): string[] {
    const host = policy.panelHost;
    const { plans } = this.files.status();
    if (!host || !policy.automatic || !waits(plans[host])) return [];
    return [...this.wildcardAffected(policy, policy, [host]), ...this.domainsOf(policy).filter((domain) => waits(plans[domain], "panel"))];
  }

  /** Those of `domains` with changes that wait for a review, with the panel hostname where that is what they wait for. */
  waitingForReview(policy: Policy, domains: string[]): string[] {
    if (!policy.automatic) return [];
    const { plans } = this.files.status();
    const waiting = domains.filter((domain) => policy.assignments[domain] && waits(plans[domain]));
    return policy.panelHost && waiting.some((domain) => waits(plans[domain], "panel")) ? [...waiting, policy.panelHost] : waiting;
  }

  private async tryRefresh(domains: string[] | "all"): Promise<void> {
    try {
      await this.refresh(domains);
    } catch (error) {
      if (!(error instanceof ActionFailure)) throw error;
    }
  }

  /** What a review shows, planned the same way again when it is confirmed. */
  private async planReview(before: Policy, { policy, domains, panelOnly, mailcowKey, panelRefused }: Omit<Pending, "token" | "expiresAt" | "base" | "digest"> & { policy: Policy }): Promise<{ run: DnsRun; plans: SitePlan[] }> {
    const run = this.run(policy, this.secretsWith(mailcowKey), { review: true, panelOnly, panelRefused });
    await run.discover(panelTokens(policy, domains));
    if (panelOnly) return { run, plans: await this.planPanelHost(run, before, policy, domains[0]!) };
    await run.load(domains);
    return { run, plans: run.planAll(domains).filter((plan) => domains.includes(plan.domain)) };
  }

  private async review(before: Policy, next: Policy, domains: string[], notice?: string, mailcowKey?: string, error?: string, panelRefused?: Refusals): Promise<DnsReply> {
    const { run, plans } = await this.planReview(before, { policy: next, domains, mailcowKey, panelRefused });
    const blocked = plans.some((plan) => plan.problems.length > 0);
    const changes = plans.reduce((count, plan) => count + writesOf(plan).filter((change) => !change.waits).length, 0);
    const turningOn = !before.automatic;
    const weaker = plans.filter((plan) => plan.changes.some((change) => change.warning?.includes("DMARC")));
    const warned = plans.filter((plan) => plan.changes.some((change) => change.warning));
    return this.offer(before, { digest: this.digest(plans, run), domains, policy: next, mailcowKey, panelRefused }, {
      title: turningOn ? "Turn on Automatic" : `Apply to ${plans.length} site${plans.length === 1 ? "" : "s"}`,
      text: blocked
        ? "This cannot be applied while a site below has a problem. Fix it, or take the site out of its profile."
        : `${changes} change${changes === 1 ? "" : "s"} will be made now${turningOn
          ? ". From then on DNS keeps every site's records to its profile, and creates a missing zone, on its own"
          : ", and kept from then on"}. Records at names a profile does not write are left alone.${weaker.length
          ? ` DMARC gets weaker or leaves its host on ${weaker.length} site${weaker.length === 1 ? "" : "s"}, listed first.` : ""}${leavesTunnel(plans)}`,
      sites: [...warned, ...plans.filter((plan) => !warned.includes(plan))],
      blocked,
      confirmLabel: turningOn ? "Apply and turn on Automatic" : "Apply",
      danger: warned.length > 0 || plans.some((plan) => plan.changes.some((change) => change.action === "delete")),
    }, notice, error);
  }

  /** Shows a review, and keeps what confirming it does unless a problem blocks it. */
  private offer(before: Policy, pending: Omit<Pending, "token" | "expiresAt" | "base">, review: Omit<Review, "token">, notice?: string, error?: string): DnsReply {
    const { blocked } = review;
    const token = blocked ? "" : randomBytes(24).toString("hex");
    this.files.savePending(blocked ? null : { ...pending, token, expiresAt: this.now + REVIEW_LIFETIME, base: jsonHash(before) });
    return this.reply({ notice, ...(error ? { error } : {}), review: { ...review, token, ...(blocked ? { title: "Resolve these first" } : {}) } });
  }

  /**
   * Plans the panel hostname alone and blocks preparation if writing its
   * records would remove wildcard coverage another managed site relies on.
   */
  private async planPanelHost(run: DnsRun, before: Policy, next: Policy, name: string): Promise<SitePlan[]> {
    const dependent = this.wildcardAffected(before, next, [name]).filter((domain) => domain !== name);
    await run.load([name, ...dependent]);
    const plans = run.planAll([name], true).filter((plan) => plan.domain === name);
    const plan = plans[0];
    if (plan && !plan.problems.length && dependent.length) {
      for (const domain of run.wildcardBlockedByPanel(name, dependent)) {
        plan.problems.push(
          `Writing records at ${name} would remove wildcard coverage for ${domain}; choose another panel hostname or apply DNS changes from the DNS page`,
        );
      }
    }
    return plans;
  }

  /**
   * Plans only the panel hostname for single-host confirmation, in both
   * Automatic and Ask first modes, without touching other sites. `panelRefused`
   * is what Cloudflare refused when the last such review was written.
   */
  async preparePanelHost(before: Policy, next: Policy, name: string, notice?: string, error?: string, panelRefused?: Refusals): Promise<DnsReply> {
    const { run, plans } = await this.planReview(before, { policy: next, domains: [name], panelOnly: true, panelRefused });
    const plan = plans[0];
    const blocked = !plan || plan.problems.length > 0;
    const changes = plan ? writesOf(plan) : [];
    const text = blocked
      ? "DNS cannot prepare this hostname while the problem below remains."
      : !changes.length
        ? `${name} already matches${plan.wildcard ? ` (covered by ${plan.wildcard})` : ""}. Save it as the panel hostname and continue.`
        : `${changes.length} change${changes.length === 1 ? "" : "s"} will be written for ${name} before CloudPanel requests the certificate.${before.automatic ? "" : " DNS stays in Ask first mode, and no other sites are changed."}${leavesTunnel(plans)}`;
    return this.offer(before, { digest: this.digest(plans, run), domains: [name], policy: next, panelOnly: true, panelRefused }, {
      title: `Prepare DNS for ${name}`,
      text,
      sites: plans,
      blocked,
      confirmLabel: changes.length ? "Write DNS and save" : "Continue",
      danger: changes.some((change) => change.action === "delete"),
    }, notice, error);
  }

  /** How long a rule written just now still takes, whichever run wrote it. */
  private ruleWait(): Pick<DnsReply, "waitMs"> {
    const left = (this.files.status().panelRulesAt ?? 0) + RULE_SETTLE_MS - this.now;
    return left > 0 ? { waitMs: Math.min(left, RULE_SETTLE_MS) } : {};
  }

  async confirm(token: unknown): Promise<DnsReply> {
    const current = this.files.policy();
    const pending = requirePendingReview(this.files.pending(), token, current, this.now);
    if (pending.removal) return this.confirmRemoval(pending);
    const next = parsePolicy(pending.policy);
    const { domains, panelOnly, mailcowKey } = pending;
    const again = (before: Policy, notice: string, error?: string, panelRefused = pending.panelRefused) => panelOnly
      ? this.preparePanelHost(before, next, domains[0]!, notice, error, panelRefused)
      : this.review(before, next, domains, notice, mailcowKey, error, panelRefused);
    const { run, plans } = await this.planReview(current, { ...pending, policy: next });
    if (this.digest(plans, run) !== pending.digest) {
      return again(current, `${providerLabelFor(next)}${panelOnly ? "" : " or Mailcow"} changed after the plan was shown. This is the plan now.`);
    }
    const panel = await this.writeReviewed(run, plans, pending, next);
    const unfinished = panel && panelUnfinished(panel.shown, panel.after, panelOnly);
    if (unfinished) return again(next, `DNS could not prepare ${panel.shown.domain}.`, unfinished, run.panelRefused);
    const zoneCreated = panelOnly && run.zoneCreatedFor(domains[0]!);
    return this.reply({
      ...(zoneCreated ? { zoneCreated: true } : {}),
      ...this.ruleWait(),
      notice: panelOnly
        ? `DNS prepared ${domains[0]}.`
        : `Applied to ${domains.length} site${domains.length === 1 ? "" : "s"}.${current.automatic ? "" : " DNS is Automatic."}`,
    });
  }

  /** Saves what was confirmed and writes it. Answers what was shown of the panel hostname, if it was, and how it is now. */
  private async writeReviewed(run: DnsRun, plans: SitePlan[], { domains, panelOnly, mailcowKey }: Pending, next: Policy): Promise<{ shown: SitePlan; after?: SitePlan } | null> {
    this.savePolicy(next);
    if (mailcowKey !== undefined) this.files.saveSecrets(this.secretsWith(mailcowKey));
    this.files.savePending(null);
    this.cause = panelOnly ? "CloudPanel's domain" : "Confirmed review";
    run.confirm(plans);
    const shown = plans.find((plan) => plan.panel);
    if (shown) this.files.saveStatus({ ...this.files.status(), panelShown: shown.shows ? shown.domain : null });
    await run.enforce(domains);
    const afterPlans = run.planAll(domains, true);
    await this.record(run, afterPlans, domains);
    return shown ? { shown, after: afterPlans.find((plan) => plan.panel) } : null;
  }

  /** What has a domain now, so that its records are not left over; null when nothing does. */
  private inUse(domain: string, policy: Policy): string | null {
    if (this.sites().some((site) => site.domain === domain)) return `${domain} is still a CloudPanel site`;
    if (policy.domains.includes(domain)) return `${domain} is still a DNS-only domain`;
    return this.edgeStandIns().has(domain) ? `${domain} is still a redirect at Cloudflare` : null;
  }

  /** What DNS tracks for a domain and can be left over: all of it, or only the rules from when a domain in use was the panel hostname. */
  private leftover(domain: string, policy = this.files.policy()): { entry: ManagedRecords; inUse: boolean } {
    const entry = this.files.managed()[domain];
    if (!entry) failAction(`DNS tracks no records for ${domain}`);
    const inUse = this.inUse(domain, policy);
    if (inUse && (policy.panelHost === domain || !entry.rules?.length)) failAction(inUse);
    return { entry, inUse: inUse !== null };
  }

  /** Keeps only `records` and `rules` tracked for a domain. */
  private keepTracked(domain: string, entry: ManagedRecords, records: DnsRecord[], rules: TrackedRule[] = []): void {
    const managed = this.files.managed();
    const { rules: _, ...rest } = entry;
    if (records.length || rules.length) managed[domain] = { ...rest, records, ...rules.length && { rules } };
    else delete managed[domain];
    this.files.saveManaged(managed);
  }

  /** The records and rules stay at the provider, and are no longer offered for removal. */
  forgetRecords(domain: string): DnsReply {
    const { entry, inUse } = this.leftover(domain);
    this.keepTracked(domain, entry, inUse ? entry.records : []);
    return this.reply({ notice: `${domain}'s ${leftoverKind(entry, inUse)} are kept in ${providerOf(entry)} and no longer listed here.` });
  }

  /** The tracked records of a site CloudPanel no longer has, that are unchanged and no current site writes. */
  private async removableRecords(run: DnsRun, entry: ManagedRecords): Promise<{ ids: string[]; published: DnsRecord[] }> {
    await run.load(run.plannedDomains());
    const currentPlans = run.planAll(undefined, true);
    const isPowerDns = entry.connectionId.startsWith("pdns-");
    if (run.unread(entry.zoneId, entry.connectionId)) failAction(`${entry.zoneName} could not be read for the sites in it; check again before removing records`);
    const uncertain = currentPlans.some((plan) => (plan.httpProfileId || plan.mailProfileId) && plan.problems.length
      && (plan.zone
        ? plan.zone.id === entry.zoneId && (isPowerDns ? plan.zone.connectionId === entry.connectionId : plan.zone.provider !== "powerdns")
        : plan.domain === entry.zoneName || plan.domain.endsWith(`.${entry.zoneName}`)));
    if (uncertain) failAction(`${entry.zoneName} could not be planned for the sites in it; resolve their problems before removing records`);
    const published = await run.readZone(entry.connectionId, entry.zoneId, entry.zoneName);
    const ids = entry.records
      .filter((tracked) => published.some((record) => record.id === tracked.id && sameRecord(record, tracked)
        && record.comment === tracked.comment))
      .filter((tracked) => !run.stillWanted(tracked))
      .map((tracked) => tracked.id);
    return { ids, published };
  }

  private async removable(domain: string): Promise<Removable> {
    const policy = this.files.policy();
    const { entry: tracked, inUse } = this.leftover(domain, policy);
    const run = this.run(policy);
    await run.discover(tracked.rules ? "lacking" : false);
    if (!inUse && run.zoneGone(tracked)) return { run, entry: tracked, inUse, ids: [], published: [], rules: [], plans: [], gone: true };
    // Rules went with their zone, also where that was added again.
    const entry = { ...tracked, rules: run.standingRules(tracked.rules) };
    const none = { run, entry, inUse, ids: [], published: [], rules: [], plans: [] };
    const { ids, published } = inUse || !entry.records.length ? none : await this.removableRecords(run, entry);
    const rules = policy.panelHost === domain ? [] : await run.ruleRemovals(entry.rules);
    const proxy = !entry.connectionId.startsWith("pdns-");
    const ops = entry.records.filter((tracked) => ids.includes(tracked.id)).map((record) => ({ action: "delete" as const, record, current: record }));
    const plan: SitePlan = {
      domain, httpProfileId: null, mailProfileId: null, mode: "enforce", zone: null, problems: [], zoneChoices: [], certificateNames: [],
      changes: [
        ...ops.map(({ action, record }) => ({ action, subject: `${record.type} ${record.name}`, detail: describeRecord(record, { proxy }) })),
        ...rules.map(({ phase, stays }) => {
          const { subject, detail } = describePanelRule(domain, phase);
          return stays === undefined ? { action: "delete" as const, subject, detail } : { action: "note" as const, subject, detail: `Stays: ${stays}` };
        }),
      ],
    };
    run.noteTunnel(plan, ops, plan.changes, new ZoneRecordIndex(entry.zoneName, published));
    return { run, entry, inUse, ids, published, rules, plans: [plan] };
  }

  /** A deleted zone took the records with it: there is nothing left to remove there. */
  private forgetGone(run: DnsRun, domain: string, entry: ManagedRecords): DnsReply {
    this.cause = "Remove records";
    const left = run.forgetZone(domain, entry);
    this.keepTracked(domain, left ?? entry, [], left?.rules);
    const stay = left ? ` ${recordsAndRules(0, left.rules!.length)} in ${left.zoneName} can still be removed.` : "";
    return this.reply({ notice: `${entry.zoneName} is no longer in ${providerOf(entry)}, so ${domain}'s records went with it.${stay}` });
  }

  async reviewRemoval(domain: string): Promise<DnsReply> {
    const { run, entry, inUse, ids, rules, plans, gone } = await this.removable(domain);
    if (gone) return this.forgetGone(run, domain, entry);
    const removing = rules.filter((rule) => rule.stays === undefined).length;
    const skipped = (inUse ? 0 : entry.records.length - ids.length) + (entry.rules?.length ?? 0) - rules.length;
    const token = randomBytes(24).toString("hex");
    this.files.savePending({
      token, expiresAt: this.now + REVIEW_LIFETIME, base: jsonHash(this.files.policy()), digest: this.digest(plans), domains: [], removal: { domain, ids },
    });
    const what = leftoverKind(entry, inUse);
    return this.reply({
      review: {
        token,
        title: `Remove ${domain}'s ${what}`,
        text: `${recordsAndRules(ids.length, removing)} in ${entry.zoneName} will be deleted.${skipped ? ` ${skipped} other${skipped === 1 ? " was" : "s were"} changed in ${providerOf(entry)} or ${skipped === 1 ? "is" : "are"} used by another site, and ${skipped === 1 ? "stays" : "stay"}.` : ""}${leavesTunnel(plans)} The zone and Mailcow are not touched.`,
        sites: plans,
        blocked: ids.length + removing === 0,
        confirmLabel: `Remove ${what}`,
        danger: true,
      },
    });
  }

  private async confirmRemoval(pending: Pending): Promise<DnsReply> {
    const { domain } = pending.removal!;
    const { run, entry, inUse, ids, rules, published, plans, gone } = await this.removable(domain);
    if (gone) {
      this.files.savePending(null);
      return this.forgetGone(run, domain, entry);
    }
    if (this.digest(plans) !== pending.digest) return this.reviewRemoval(domain);
    this.files.savePending(null);
    this.cause = "Remove records";
    run.confirm(plans);
    const deleted = new Set<string>();
    const left = <T>(items: T[] | undefined, id: (item: T) => string) => items?.filter((item) => !deleted.has(id(item))) ?? [];
    try {
      await run.deleteRecords(domain, entry, ids, published, deleted);
      await run.deleteRules(domain, entry.zoneName, rules, deleted);
    } catch (error) {
      // What is gone is not asked about again.
      this.keepTracked(domain, entry, left(entry.records, ({ id }) => id), left(entry.rules, ({ rule }) => rule.id));
      throw error;
    }
    const staying = left(rules, ({ rule }) => rule.id).map(({ phase, rule, connectionId, zoneId }) => ({ phase, rule, connectionId, zoneId }));
    this.keepTracked(domain, entry, inUse ? entry.records : [], staying);
    const stay = staying.length ? ` ${recordsAndRules(0, staying.length)} ${staying.length === 1 ? "stays" : "stay"}.` : "";
    return this.reply({ notice: `Removed ${recordsAndRules(ids.length, deleted.size - ids.length)} of ${domain}.${stay}` });
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  /**
   * Checks rows the way a real site would use them, at an apex and in a
   * subdomain. A DMARC row that never works is refused, but one `before` already
   * has does not keep the rest from being saved.
   */
  checkProfile(profile: Profile, before: Profile | null = null): void {
    const misplaced = profile.records.findIndex((row) => isMisplacedDmarc(row) && !before?.records.some((had) => had.name === row.name && isMisplacedDmarc(had)));
    if (misplaced >= 0) failAction(`Record ${misplaced + 1} is DMARC at ${profile.records[misplaced]!.name}, where no mail server looks for it; name it _dmarc.{domain}`);
    for (const domain of ["example.com", "shop.example.com"]) {
      const render = (rows: Profile) => renderProfile(rows, {
        domain, zone: "example.com", ipv4: "192.0.2.10", ipv6: "2001:db8::10", mailcowHost: "mail.example.net",
        mailcowSelector: "dkim", mailcowDkim: "v=DKIM1;k=rsa;p=TUlJQklq",
      });
      const rendered = render(profile);
      const had = before ? render(before).doubleDmarcAt : [];
      const problem = rendered.problems[0] ?? rendered.doubleDmarcAt.filter((name) => !had.includes(name)).map((name) => `${name}: only one DMARC row may write to a name`)[0];
      if (problem) failAction(problem.replace(/example\.com/g, "the site's domain"));
    }
  }

  /**
   * Forgets zone choices whose Cloudflare connection is gone, whichever addon
   * removed it, and remembers the connections DNS last saw.
   */
  noticeConnections(): void {
    const currentIds = readCloudflareConnections(this.cfPaths).map((connection) => connection.id);
    const status = this.files.status();
    if (sameIdList(status.connectionIds, currentIds)) return;
    const shared = hasSharedCloudflareStore(this.cfPaths);
    const activeIds = new Set(currentIds);
    const policy = this.files.policy();
    const nextChoices = { ...policy.zoneChoices };
    let choicesChanged = false;
    if (shared) {
      for (const [zone, choice] of Object.entries(nextChoices)) {
        if (!activeIds.has(choice.connectionId) && !choice.connectionId.startsWith("pdns-")) {
          delete nextChoices[zone];
          choicesChanged = true;
        }
      }
    }
    if (choicesChanged) this.savePolicy({ ...policy, zoneChoices: nextChoices });
    const latest = this.files.status();
    this.files.saveStatus({
      ...latest,
      connections: shared ? latest.connections.filter(isPowerDnsReport) : latest.connections,
      connectionIds: currentIds,
    });
  }

  async saveConnection(body: Record<string, unknown>): Promise<DnsReply> {
    const isPowerDns = body.provider === "powerdns" || (typeof body.id === "string" && body.id.startsWith("pdns-"));
    if (isPowerDns) return this.savePowerDnsConnection(body);
    const saved = await saveCloudflareConnection(body, { paths: this.cfPaths, fetch: this.options.fetch });
    this.noticeConnections();
    this.syncDecisions();
    await this.tryRefresh("all");
    return this.reply({ notice: saved.notice });
  }

  private async savePowerDnsConnection(body: Record<string, unknown>): Promise<DnsReply> {
    const policy = this.files.policy();
    const secrets = this.files.secrets();
    const list = policy.powerdns ?? [];
    const existing = body.id ? list.find((connection) => connection.id === connectionId(body.id)) : undefined;
    if (body.id && !existing) failAction("That connection no longer exists");
    if (!existing && list.length >= MAX_CONNECTIONS) {
      failAction(`At most ${MAX_CONNECTIONS} PowerDNS connections can be added`);
    }
    const candidateId = existing?.id ?? `pdns-${randomBytes(4).toString("hex")}`;
    const parsed: PowerDnsConnection = parsePowerDnsConnection({ ...body, id: candidateId });
    const serverChanged = Boolean(existing && (existing.url !== parsed.url || existing.serverId !== parsed.serverId));
    // Pointing an entry at a different PowerDNS server starts a fresh identity so orphan records from the old server never match it.
    const id = serverChanged ? `pdns-${randomBytes(4).toString("hex")}` : candidateId;
    const connection: PowerDnsConnection = serverChanged ? { ...parsed, id } : parsed;
    const rawKey = body.apiKey ?? body.token;
    // Keep a saved key only for the PowerDNS URL it was saved with.
    const apiKey = rawKey
      ? parsePowerDnsApiKey(rawKey)
      : existing && existing.url === connection.url
        ? secrets.powerdns?.[existing.id] ?? ""
        : "";
    if (!apiKey) failAction("Enter the PowerDNS API key");

    const status = this.files.status();
    const backoff = { until: status.backoff.powerdns ?? 0 };
    const provider = new PowerDnsProvider(connection, apiKey, this.options.fetch, backoff);
    const checked = await provider.discover();
    if (backoff.until > (status.backoff.powerdns ?? 0)) {
      this.files.saveStatus({ ...status, backoff: { ...status.backoff, powerdns: backoff.until } });
    }
    if (!checked.active) {
      failAction(redact(`PowerDNS did not accept this connection: ${(checked.error ?? checked.status).replace(/^PowerDNS: /, "")}`, [apiKey]));
    }

    const next = structuredClone(policy);
    next.powerdns = existing
      ? (next.powerdns ?? []).map((entry) => entry.id === existing.id ? connection : entry)
      : [...(next.powerdns ?? []), connection];
    if (serverChanged && existing) clearConnectionRefs(next, existing.id);
    const previousSecrets = secrets;
    const savedSecrets: Secrets = { ...secrets, powerdns: { ...(secrets.powerdns ?? {}), [id]: apiKey } };
    this.files.saveSecrets(savedSecrets);
    try {
      this.files.savePolicy(next);
    } catch (error) {
      try { this.files.saveSecrets(previousSecrets); } catch { /* best-effort rollback */ }
      throw error;
    }
    if (serverChanged && existing) {
      const cleaned = { ...(savedSecrets.powerdns ?? {}) };
      delete cleaned[existing.id];
      this.files.saveSecrets({ ...savedSecrets, powerdns: cleaned });
    }
    this.cleanupManagedForPolicy(next);

    const report: ConnectionReport = {
      id,
      label: connection.label,
      provider: "powerdns",
      active: true,
      status: checked.status,
      accounts: checked.accounts,
      zones: checked.zones.length,
      zoneNames: [...new Set(checked.zones.map((zone) => zone.name))].sort(),
      error: null,
    };
    const latestStatus = this.files.status();
    this.files.saveStatus({
      ...latestStatus,
      connections: [...latestStatus.connections.filter((entry) => entry.id !== id && entry.id !== existing?.id), report],
      backoff: { ...latestStatus.backoff, powerdns: Math.max(latestStatus.backoff.powerdns ?? 0, backoff.until) },
    });

    this.syncDecisions();
    await this.tryRefresh("all");
    return this.reply({ notice: `${connection.label} reaches ${checked.zones.length} zone${checked.zones.length === 1 ? "" : "s"}.` });
  }

  async removeConnection(id: string): Promise<DnsReply> {
    const policy = this.files.policy();
    const pdnsExisting = (policy.powerdns ?? []).find((connection) => connection.id === id);
    if (pdnsExisting || id.startsWith("pdns-")) {
      if (!pdnsExisting) failAction("That connection no longer exists");
      const next = structuredClone(policy);
      next.powerdns = (next.powerdns ?? []).filter((connection) => connection.id !== id);
      clearConnectionRefs(next, id);
      const secrets = this.files.secrets();
      const nextPowerDnsSecrets = { ...(secrets.powerdns ?? {}) };
      delete nextPowerDnsSecrets[id];
      const status = this.files.status();
      this.savePolicy(next);
      this.files.saveSecrets({ ...secrets, powerdns: nextPowerDnsSecrets });
      this.files.saveStatus({ ...status, connections: status.connections.filter((connection) => connection.id !== id) });
      await this.tryRefresh("all");
      return this.reply({ notice: "Connection removed. Its API key stays valid in PowerDNS until you change it there." });
    }
    const removed = await removeCloudflareConnection(id, { paths: this.cfPaths });
    const next = structuredClone(policy);
    next.connections = next.connections.filter((connection) => connection.id !== id);
    clearConnectionRefs(next, id);
    this.savePolicy(next);
    const status = this.files.status();
    this.files.saveStatus({
      ...status,
      connections: hasSharedCloudflareStore(this.cfPaths)
        ? status.connections.filter(isPowerDnsReport)
        : status.connections.filter((connection) => connection.id !== id),
    });
    this.noticeConnections();
    await this.tryRefresh("all");
    return this.reply({ notice: removed.notice });
  }

  async saveMailcow(body: Record<string, unknown>): Promise<DnsReply> {
    const policy = this.files.policy();
    const secrets = this.files.secrets();
    const wasLinked = isMailcowLinked(policy.mailcow, secrets);
    const settings = parseMailcow(body);
    if (!settings.url) failAction("Enter Mailcow's hostname, such as mail.example.com");
    // Mailcow serves its API, webmail and mail on one hostname, so the address is also what {mailcow.host} is.
    settings.host = new URL(settings.url).hostname;
    // A saved key is kept only for the Mailcow it was saved for.
    const key = body.key ? secretText(body.key, "The Mailcow API key") : settings.url === policy.mailcow.url ? secrets.mailcowKey : "";
    if (!key) failAction("Enter Mailcow's API key");
    const api = new MailcowApi(settings.url, key, this.options.fetch, { until: this.files.status().backoff.mailcow });
    this.mailcowTrial = api;
    try {
      if (settings.sharedMailbox) await api.senderAcl(settings.sharedMailbox);
      else await api.hasDomain(settings.host);
    } catch (error) {
      failAction(redact(errorMessage(error), [key]));
    }
    const next = { ...structuredClone(policy), mailcow: settings };
    let capacityNotice = "";
    if (!wasLinked && !next.profiles.some((profile) => profile.mailcow)) {
      if (next.profiles.length < MAX_PROFILES) {
        const taken = new Set(next.profiles.map((profile) => profile.id));
        let id = "mailcow";
        for (let n = 2; taken.has(id); n++) id = `mailcow-${n}`;
        next.profiles.push(mailcowSeededProfile(id));
      } else {
        capacityNotice = ` All ${MAX_PROFILES} profile slots are in use, so the default Mailcow Mail profile was not added; delete an unused profile and create a Mail profile under Profiles.`;
      }
    }
    const baseNotice = wasLinked ? "Mailcow saved." : "Mailcow connected.";
    return this.change(next, `${baseNotice}${capacityNotice}`, this.mailcowSites(next), key);
  }

  /** Like a Cloudflare connection, straight away: domains whose Mail role needs Mailcow stop being applied, and nothing is deleted. */
  async removeMailcow(): Promise<DnsReply> {
    const policy = this.files.policy();
    const secrets = this.files.secrets();
    if (!policy.mailcow.url && !secrets.mailcowKey) failAction("Mailcow is not set up");
    const affected = this.mailcowSites(policy);
    this.files.saveSecrets({ ...secrets, mailcowKey: "" });
    this.savePolicy({ ...structuredClone(policy), mailcow: { ...EMPTY_MAILCOW } });
    await this.tryRefresh(affected);
    const warning = affected.length
      ? ` ${affected.length} ${affected.length === 1 ? "domain still assigns" : "domains still assign"} Mailcow as ${affected.length === 1 ? "its" : "their"} Mail role and will stay paused until you reconnect Mailcow or switch ${affected.length === 1 ? "its" : "their"} Mail role.`
      : "";
    return this.reply({ notice: `Mailcow removed.${warning} Its API key stays valid in Mailcow until you delete it there.` });
  }

  /** Its records stay in the DNS provider, listed with the records of deleted sites. */
  removePanelHost(next: Policy): DnsReply {
    const previous = this.files.policy().panelHost;
    const kind = previous && this.files.status().plans[previous]?.zone?.provider;
    const provider = kind ? PROVIDER_LABELS[kind] : providerLabelFor(next);
    this.savePolicy(next);
    const status = this.files.status();
    this.files.savePending(null);
    if (previous) {
      delete status.plans[previous];
      this.files.saveStatus(status);
    }
    return this.reply({ notice: `DNS no longer manages the panel hostname. What it wrote for it is left in ${provider}.` });
  }

  /** Direct save + read-only refresh for profile deletion (never writes to providers). */
  async deleteProfileDirect(next: Policy, affected: string[], notice: string): Promise<DnsReply> {
    this.savePolicy(next);
    this.files.savePending(null);
    await this.tryRefresh(affected);
    return this.reply({ notice });
  }

  private mailcowSites(policy: Policy): string[] {
    const uses = (id: string | null | undefined) => policy.profiles.find((profile) => profile.role === "mail" && profile.id === id)?.mailcow;
    const domains = new Set(this.domainsOf(policy));
    return [...domains].filter((domain) => uses(policy.assignments[domain]?.mail));
  }
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

function providerLabelFor(policy: Policy): string {
  const cf = policy.connections.length > 0;
  const pdns = (policy.powerdns?.length ?? 0) > 0;
  if (cf && !pdns) return PROVIDER_LABELS.cloudflare;
  if (pdns && !cf) return PROVIDER_LABELS.powerdns;
  return "your DNS provider";
}

/** What a review says of the names its changes take off a Cloudflare Tunnel. */
function leavesTunnel(plans: SitePlan[]): string {
  const names = [...new Set(plans.flatMap((plan) => plan.tunneled ?? []))];
  return names.length ? ` It takes ${names.join(", ")} off the Cloudflare Tunnel.` : "";
}

/** Whether changes of a saved plan wait for a review, or those that do for the panel hostname's. */
const waits = (plan: SitePlan | undefined, kind?: "panel"): boolean => plan?.changes.some((change) => kind ? change.waits === kind : change.waits) ?? false;

/** Which tokens to read again for `domains`: with the panel hostname among them, one that lacked what its rules take, as that may have been added since. */
const panelTokens = (policy: Policy, domains: string[]): "lacking" | false => policy.panelHost && domains.includes(policy.panelHost) ? "lacking" : false;

/** Why a confirmed review of the panel hostname needs another: what it said is not done, or something it did not say holds. */
function panelUnfinished(shown: SitePlan, after: SitePlan | undefined, panelOnly?: boolean): string | null {
  const note = (plan: SitePlan | undefined) => plan?.changes.find((change) => change.action === "note")?.detail;
  const surprise = note(after) && note(after) !== note(shown);
  if (!panelOnly && !surprise) return null;
  if (after?.problems.length) return after.problems.join("; ");
  return surprise || !after || writesOf(after).length ? `Some DNS changes for ${shown.domain} could not be applied yet.` : null;
}

const leftoverKind = (entry: ManagedRecords, inUse: boolean): string => entry.records.length && !inUse ? "records" : "rules";

const providerOf = (entry: ManagedRecords): string => entry.connectionId.startsWith("pdns-") ? PROVIDER_LABELS.powerdns : PROVIDER_LABELS.cloudflare;

function profileById(policy: Policy, id: unknown, role?: ProfileRole): Profile {
  const profile = policy.profiles.find((candidate) => candidate.id === profileId(id));
  if (!profile) failAction("That profile no longer exists");
  if (role && profile.role !== role) failAction(`"${profile.name}" is a ${profile.role === "http" ? "HTTP" : "Mail"} profile, not a ${role === "http" ? "HTTP" : "Mail"} profile`);
  return profile;
}

/** The sites DNS took over without those whose roles changed since, or that `keep` drops. */
function takenStill(taken: Decisions["taken"], policy: Policy, keep: (domain: string) => boolean = () => true): Decisions["taken"] {
  const left = Object.entries(taken?.sites ?? {}).filter(([domain, gave]) => {
    const has = policy.assignments[domain];
    return has && has.http === gave.http && has.mail === gave.mail && keep(domain);
  });
  return taken && left.length ? { at: taken.at, sites: Object.fromEntries(left) } : null;
}

const zoneIsMissing = (zone: string): string => `The DNS zone ${zone} does not exist yet; ask an administrator to add it`;

function hasRole(policy: Policy, domain: string): boolean {
  const assigned = policy.assignments[domain];
  return Boolean(assigned?.http || assigned?.mail);
}

function domainsUsing(policy: Policy, profile: Profile): string[] {
  return Object.entries(policy.assignments)
    .filter(([, assigned]) => profile.role === "http" ? assigned.http === profile.id : assigned.mail === profile.id)
    .map(([domain]) => domain);
}

function resolveRoleSelection(policy: Policy, body: Record<string, unknown>): {
  hasHttp: boolean;
  hasMail: boolean;
  httpId: string | null;
  mailId: string | null;
} {
  let hasHttp = Object.prototype.hasOwnProperty.call(body, "httpProfileId");
  let hasMail = Object.prototype.hasOwnProperty.call(body, "mailProfileId");
  let httpId = hasHttp && body.httpProfileId != null && body.httpProfileId !== "" ? profileById(policy, body.httpProfileId, "http").id : null;
  let mailId = hasMail && body.mailProfileId != null && body.mailProfileId !== "" ? profileById(policy, body.mailProfileId, "mail").id : null;
  if (!hasHttp && !hasMail && Object.prototype.hasOwnProperty.call(body, "profileId")) {
    if (body.profileId == null || body.profileId === "") {
      hasHttp = true;
      hasMail = true;
    } else {
      const chosen = profileById(policy, body.profileId);
      if (chosen.role === "http") { hasHttp = true; httpId = chosen.id; }
      else { hasMail = true; mailId = chosen.id; }
    }
  }
  return { hasHttp, hasMail, httpId, mailId };
}

async function changeVerb(action: Action, verb: DnsVerb, body: Record<string, unknown>): Promise<DnsReply> {
  const policy = action.files.policy();
  const next = structuredClone(policy);

  if (verb === "save-profile") {
    const existing = body.id ? profileById(policy, body.id) : null;
    if (existing && body.role !== undefined && body.role !== existing.role) {
      failAction("A profile's role cannot be changed after it is created");
    }
    const taken = new Set(policy.profiles.map((profile) => profile.id));
    let id = existing?.id ?? nameSlug(String(body.name ?? ""), "the profile name");
    for (let n = 2; !existing && taken.has(id); n++) id = `${nameSlug(String(body.name), "the profile name", 36)}-${n}`;
    if (!existing && policy.profiles.length >= MAX_PROFILES) failAction(`At most ${MAX_PROFILES} profiles can be created; delete an unused profile first`);
    const role = existing?.role ?? body.role;
    if (body.dmarcFields != null && role !== "mail") failAction("only a Mail profile has DMARC settings");
    const records = body.dmarcFields == null ? body.records : withDmarcFields(body.records, body.dmarcFields);
    const profile = parseProfile({ ...body, records, id, ...(role !== undefined ? { role } : {}) });
    action.checkProfile(profile, existing);
    if (existing) next.profiles = next.profiles.map((candidate) => candidate.id === id ? profile : candidate);
    else next.profiles.push(profile);
    return action.change(next, existing ? `Saved ${profile.name}.` : `Created ${profile.name}.`, domainsUsing(next, profile));
  }
  if (verb === "delete-profile") {
    const profile = profileById(policy, body.id);
    const affected = domainsUsing(policy, profile);
    next.profiles = next.profiles.filter((candidate) => candidate.id !== profile.id);
    for (const [domain, assigned] of Object.entries(next.assignments)) {
      if (profile.role === "http" && assigned.http === profile.id) assigned.http = null;
      if (profile.role === "mail" && assigned.mail === profile.id) assigned.mail = null;
      if (!assigned.http && !assigned.mail) delete next.assignments[domain];
    }
    if (profile.role === "mail") {
      if (next.defaultMailProfileId === profile.id) next.defaultMailProfileId = null;
    } else if (next.defaultHttpProfileId === profile.id) {
      next.defaultHttpProfileId = null;
    }
    return action.deleteProfileDirect(next, affected, `Deleted ${profile.name}. Its domains' DNS is left as it is.`);
  }
  if (verb === "set-automatic") {
    if (typeof body.automatic !== "boolean") failAction("Say whether DNS is Automatic");
    next.automatic = body.automatic;
    return action.change(next, body.automatic ? "DNS is Automatic." : `DNS asks first. Nothing in ${providerLabelFor(next)} or Mailcow was changed.`);
  }
  if (verb === "zone-account") {
    const ref = parseAccountRef(body.createIn);
    const known = new Set([...policy.connections.map((c) => c.id), ...(policy.powerdns ?? []).map((c) => c.id)]);
    if (ref && !known.has(ref.connectionId)) failAction("That connection no longer exists");
    next.createIn = ref;
    return action.change(next, "New zones go to the chosen account.", "all");
  }
  if (verb === "assign") {
    if (!Array.isArray(body.domains) || !body.domains.length) failAction("Select at least one site");
    const { hasHttp, hasMail, httpId, mailId } = resolveRoleSelection(policy, body);
    if (!hasHttp && !hasMail) failAction("Choose an HTTP or Mail role to assign");
    const domains = body.domains.map((domain) => hostname(domain, "a site"));
    const sites: string[] = [];
    const dnsOnly = action.dnsOnlyDomains(policy);
    for (const domain of domains) {
      if (!dnsOnly.includes(domain)) sites.push(action.site(domain).domain);
      const current = next.assignments[domain] ?? { http: null, mail: null };
      const updated = {
        http: hasHttp ? httpId : current.http,
        mail: hasMail ? mailId : current.mail,
      };
      if (updated.http || updated.mail) next.assignments[domain] = updated;
      else delete next.assignments[domain];
    }
    // Placing a site by hand is its review.
    next.held = next.held.filter((domain) => !domains.includes(domain));
    // A site placed by hand is not a new site for the default to claim.
    next.knownSiteIds = [...new Set([...next.knownSiteIds, ...sites.map((domain) => action.site(domain).id)])];
    const httpName = httpId ? next.profiles.find((profile) => profile.id === httpId)!.name : "DNS-only";
    const mailName = mailId ? next.profiles.find((profile) => profile.id === mailId)!.name : "None";
    const summary = hasHttp && hasMail
      ? (!httpId && !mailId ? "not managed" : `HTTP ${httpName}, Mail ${mailName}`)
      : hasHttp ? `HTTP ${httpName}` : `Mail ${mailName}`;
    const reply = await action.change(next, `Updated ${domains.length} ${domains.length === 1 ? "domain" : "domains"} (${summary}).`, domains, undefined, action.waitingForReview(next, domains));
    // None chosen for a site that had none is a decision too.
    const none = sites.filter((domain) => !next.assignments[domain]);
    if (!none.length) return reply;
    action.leaveUnmanaged(none);
    return { ...reply, ...action.state() };
  }
  if (verb === "set-default") {
    const { hasHttp, hasMail, httpId, mailId } = resolveRoleSelection(policy, body);
    if (hasHttp) next.defaultHttpProfileId = httpId;
    if (hasMail) next.defaultMailProfileId = mailId;
    // The sites that exist now are not new sites, so a default never reaches back over them.
    next.knownSiteIds = action.sites().map((site) => site.id);
    const hasDefault = Boolean(next.defaultHttpProfileId || next.defaultMailProfileId);
    return action.change(next, hasDefault ? "Updated defaults for new sites." : "New sites will not join any HTTP or Mail role.");
  }
  if (verb === "choose-zone") {
    const zone = hostname(body.zone, "the zone");
    next.zoneChoices[zone] = { connectionId: connectionId(body.connectionId), zoneId: providerId(body.zoneId, "the zone") };
    const inZone = [...action.domainsOf(next), ...(next.panelHost ? [next.panelHost] : [])]
      .filter((domain) => domain === zone || domain.endsWith(`.${zone}`));
    return action.change(next, `${zone} is managed through the chosen connection.`, inZone);
  }
  if (verb === "set-panel-host") {
    const prepareOnly = body.prepareOnly === true;
    const name = body.name == null || body.name === "" ? null : hostname(body.name, "The panel hostname");
    if (prepareOnly && !name) failAction("Enter the panel hostname");
    if (name && !policy.connections.length && !(policy.powerdns?.length ?? 0)) failAction("Add a DNS connection first");
    if (name && action.sites().some((site) => site.domain === name)) failAction(`${name} is a CloudPanel site; choose another name for the panel`);
    if (name && policy.domains.includes(name)) failAction(`${name} is a DNS-only domain; choose another name for the panel`);
    next.panelHost = name;
    if (!name) return action.removePanelHost(next);
    if (prepareOnly) return action.preparePanelHost(policy, next, name);
    const notice = next.automatic
      ? `DNS points ${name} at this server.`
      : `Saved ${name}. Turn on Automatic when you are ready for DNS to write the record.`;
    return action.change(next, notice, [name], undefined, name === policy.panelHost ? action.panelWaiting(next) : []);
  }
  if (verb === "add-domain") {
    const domain = hostname(body.domain, "The domain");
    if (action.panelSites().some((site) => site.domain === domain)) failAction(`${domain} is a CloudPanel site; it is already listed`);
    if (policy.domains.includes(domain)) failAction(`${domain} is already listed`);
    if (domain === policy.panelHost) failAction(`${domain} is the panel hostname`);
    if (policy.domains.length >= MAX_DOMAINS) failAction(`At most ${MAX_DOMAINS} DNS-only domains can be added`);
    const http = body.httpProfileId == null || body.httpProfileId === "" ? null : profileById(policy, body.httpProfileId, "http").id;
    const mail = body.mailProfileId == null || body.mailProfileId === "" ? null : profileById(policy, body.mailProfileId, "mail").id;
    next.domains.push(domain);
    if (http || mail) next.assignments[domain] = { http, mail };
    else delete next.assignments[domain];
    next.held = next.held.filter((held) => held !== domain);
    return action.change(next, `Added ${domain}.`, [domain]);
  }
  if (verb === "remove-domain") {
    const domain = hostname(body.domain, "The domain");
    if (!policy.domains.includes(domain)) failAction(`${domain} is not a DNS-only domain`);
    if (action.panelSites(true).some((site) => site.domain === domain)) failAction(`${domain} is a CloudPanel site now and keeps its roles as one`);
    next.domains = next.domains.filter((listed) => listed !== domain);
    delete next.assignments[domain];
    next.held = next.held.filter((held) => held !== domain);
    return action.change(next, `Removed ${domain}. Its records are left in ${providerLabelFor(next)}.`);
  }
  if (verb === "save-server") {
    next.server = { ipv4: ipAddress(body.ipv4, 4, "The IPv4 address"), ipv6: ipAddress(body.ipv6, 6, "The IPv6 address") };
    if (policy.server.ipv4) await action.checkOutside(next);
    return action.change(next, "Server addresses saved.", "all");
  }
  failAction(`unknown DNS change '${verb}'`);
}

function bodyOf(options: DnsActionOptions): Promise<Record<string, unknown>> {
  return readJsonRequest(options.input, MAX_BODY);
}

interface SiteVerbArguments {
  domain: string;
  asUser: string;
  accessLevel: string;
  previewUser: string;
  /** All the names a new site serves. */
  hosts: string[];
  later: boolean;
  ssl: boolean;
  cached: boolean;
}

function provisionArguments(args: string[]): SiteVerbArguments {
  const { values, booleans } = parseActionFlags(args, {
    values: ["--domain", "--hosts", ...DELEGATED_FLAG_NAMES],
    booleans: ["--ssl", "--cached", "--later"],
  });
  if (!values["--domain"]) failAction("this needs --domain");
  const domain = hostname(values["--domain"], "the site");
  const { asUser, accessLevel, previewUser } = parseDelegatedFlags(values);
  const hosts = values["--hosts"]?.split(",").map((host) => hostname(host, "a name of the site")) ?? [domain];
  return { domain, hosts, asUser, accessLevel, previewUser, later: Boolean(booleans["--later"]), ssl: Boolean(booleans["--ssl"]), cached: Boolean(booleans["--cached"]) };
}

const DELEGATED_SITE_VERBS = new Set<DnsVerb>(["site-detail", "site-sync", "site-retry-ssl", "site-txt-add", "site-txt-delete"]);
const DELEGATED_WRITE_VERBS = new Set<DnsVerb>(["site-sync", "site-retry-ssl", "site-txt-add", "site-txt-delete"]);

export async function executeDnsAction(argv: string[], options: DnsActionOptions = {}): Promise<unknown> {
  requireRoot("DNS", options.processUid);
  const [rawVerb, ...args] = argv;
  const verb = VERBS.find((candidate) => candidate === rawVerb);
  if (!verb) failAction(`usage: clp-addons action dns {${VERBS.join("|")}}`);
  const forSite = verb === "provision" || verb === "new-certificate" || verb === "request-ssl" || verb === "site-status" || DELEGATED_SITE_VERBS.has(verb);
  if (!forSite && args.length) failAction(`'${verb}' takes no arguments`);
  const paths = { ...DEFAULT_DNS_PATHS, ...options.paths };
  const provision = forSite ? provisionArguments(args) : null;
  const body = NO_BODY.includes(verb) ? {} : await bodyOf(options);
  const action = new Action(paths, options);
  if (verb === "list") return action.state();
  if (verb === "panel-host-helper") return action.panelHostHelper();

  if (provision?.previewUser && verb !== "site-detail") failAction("--preview-user is only for site-detail");
  if (provision?.cached && verb !== "site-detail") failAction("--cached is only for site-detail");
  if (provision) refusePanelHost(action, paths, provision.domain);
  const delegatedUser = provision?.asUser || provision?.previewUser || "";
  if (delegatedUser && provision) {
    const isPreview = Boolean(provision.previewUser);
    const check = withPanelDb(paths.panelDb, (db) => ({
      role: panelUserRole(db, delegatedUser),
      owns: panelUserOwnsSite(db, delegatedUser, provision.domain),
    }));
    if (!check.owns) {
      failAction(isPreview ? `${delegatedUser} does not have access to ${provision.domain}` : "That site is not one of yours");
    }
    if (isPreview || DELEGATED_SITE_VERBS.has(verb)) {
      const state = readAccessPolicy(paths.accessFile ?? ACCESS_FILE, paths.rootUid);
      const eff = effectiveAddonAccess(state, check.role, delegatedUser, "dns");
      const required = !isPreview && DELEGATED_WRITE_VERBS.has(verb) ? "write" : "read";
      if (!levelSatisfies(eff.level, required)) {
        failAction(isPreview ? `${delegatedUser} does not have DNS access` : "access denied");
      }
    }
  }
  if (verb === "site-status") return action.siteStatus(provision!.domain);
  if (verb === "site-detail") {
    return action.siteDetail(provision!.domain, Boolean(delegatedUser), provision!.cached);
  }
  if (verb === "site-retry-ssl") return retrySiteSsl(action, paths, provision!);
  if (verb === "new-certificate") return newCertificate(action, paths, provision!);
  if (verb === "request-ssl") return requestNow(action, paths, provision!.domain);
  if (verb === "reconcile") return reconcile(action, paths);
  // Every certificate CloudPanel writes wakes this, renewals included, so nothing waits for the lock unless there is work.
  if (verb === "sync-panel-host" && (!existsSync(paths.configFile) || !action.panelHostDue())) return { line: null };

  // Long enough for a check of the whole fleet; a page action waits less and says so.
  const wait = verb === "sync-sites" || verb === "sync-panel-host" || verb === "provision" ? 240 : 30;
  return underDnsLock(action, paths, wait, async () => {
    if ((verb === "sync-sites" || verb === "sync-panel-host") && !existsSync(paths.configFile)) return { checked: 0, joined: [], line: null };
    action.syncDecisions();
    action.noticeConnections();
    return perform(action, verb, body, provision);
  });
}

/** The panel's own hostname is never a site's to act on, even when a CloudPanel site carries its name. */
function refusePanelHost(action: Action, paths: DnsPaths, domain: string): void {
  if (domain === action.files.policy().panelHost) failAction(`${domain} is the panel hostname`);
  const identity = readPanelIdentity(paths.panelIdentityFile ?? PANEL_IDENTITY_PATH, paths.rootUid);
  if (identity) panelIdentityGuardForIdentity(domain, identity);
}

/** Runs `work` under the DNS lock, redacting saved secrets from its errors and keeping its log and any provider backoff. */
function underDnsLock<T>(action: Action, paths: DnsPaths, wait: number, work: () => Promise<T>): Promise<T> {
  return withRedactedActionLock({
    lockFile: paths.lockFile,
    wait,
    busyMessage: "DNS is busy checking your DNS provider; try again in a moment",
    secrets: () => {
      const secrets = action.files.secrets();
      return [...Object.values(secrets.cloudflare), ...Object.values(secrets.powerdns ?? {}), secrets.mailcowKey];
    },
    after: async () => {
      action.writeLog();
      await action.rememberBackoff();
    },
  }, work);
}

const MINUTE = 60_000;
/** Counted from the start of the check. An order takes at most a quarter of an hour, and the whole check is stopped after half an hour. */
const LAST_ORDER = 10 * MINUTE;
const CHECK_ORDERS = 25 * MINUTE;
/** What a page waits for an order. The scheduled check goes on with one that takes longer. */
const PAGE_ORDER = 2.5 * MINUTE;

/**
 * The scheduled check, then the certificates it found due, then the renewals.
 * As in a manual retry, they run with only the site's own lock held.
 */
async function reconcile(action: Action, paths: DnsPaths): Promise<{ checked: number }> {
  const started = Date.now();
  const options = { signal: AbortSignal.timeout(CHECK_ORDERS), mayOrder: () => Date.now() - started < LAST_ORDER };
  const { checked, due } = await underDnsLock(action, paths, 240, async () => {
    if (!existsSync(paths.configFile)) return { checked: 0, due: [] };
    action.syncDecisions();
    action.noticeConnections();
    const plans = await action.check();
    return { checked: action.sites().length, due: action.dueSsl(plans) };
  });
  for (const domain of due) if (!options.signal.aborted) await attemptSsl(action, paths, domain, options);
  if (existsSync(paths.configFile)) {
    await action.keepCertificates(options).catch((error) => log.warn(`DNS could not look after its certificates: ${errorMessage(error)}`));
  }
  return { checked };
}

/** One attempt at a recorded request, if it is still due. */
async function attemptSsl(action: Action, paths: DnsPaths, domain: string, options: Parameters<Action["giveCertificate"]>[2]): Promise<boolean> {
  const lock = tryAcquireFileLockSync(sslLockPath(paths.lockFile, domain));
  if (!lock) return false;
  let issued = false;
  try {
    const attempt = await underDnsLock(action, paths, 240, async () => (existsSync(paths.configFile) ? action.beginSslAttempt(domain) : null));
    if (!attempt) return false;
    try { issued = await action.giveCertificate(domain, attempt.alternativeNames, options); }
    catch (error) { log.warn(`DNS automatic SSL for ${domain} failed to run: ${errorMessage(error)}`); }
    await underDnsLock(action, paths, 240, async () => action.endSslAttempt(domain, attempt, issued));
  } catch (error) {
    log.warn(`DNS automatic SSL for ${domain} could not be recorded: ${errorMessage(error)}`);
  } finally {
    lock.release();
  }
  return issued;
}

/** The first attempt at a new site's certificate, for the page that created it. */
async function requestNow(action: Action, paths: DnsPaths, domain: string): Promise<{ installed: boolean }> {
  await underDnsLock(action, paths, 30, async () => action.hurrySsl(domain));
  return { installed: await attemptSsl(action, paths, domain, { signal: AbortSignal.timeout(PAGE_ORDER), quick: true }) };
}

/**
 * A certificate for a site another addon made, which serves `hosts`. "own" is
 * CloudPanel's own method: where DNS does not manage the site, and for
 * registered domains that one certificate of DNS's cannot cover. `later` leaves
 * a new site to the next check, for a caller that others wait for.
 */
async function newCertificate(action: Action, paths: DnsPaths, { domain, hosts, later }: SiteVerbArguments): Promise<SiteCertificateResult | "own"> {
  if (!existsSync(paths.configFile)) return "own";
  action.cause = "New site";
  try {
    // Brings the site's records in line first, as it can be newer than the last check.
    const { managed } = await underDnsLock(action, paths, 240, () => action.provision(domain, true));
    if (!managed) return "own";
    const sharing = action.sharing()(domain);
    if (!sharing || "own" in sharing) return "own";
    const names = "names" in sharing ? sharing.names : null;
    if (names && hosts.some((host) => !covers(names, host)) && hosts.every(isPublicName)) return "own";
    const now = names && !(later && action.site(domain).selfSigned);
    const installed = now && await withFileLock(sslLockPath(paths.lockFile, domain), 30, `a certificate for ${domain} is already being requested`, () =>
      action.giveCertificate(domain, [], { signal: AbortSignal.timeout(PAGE_ORDER), quick: true }));
    if (installed) return "issued";
  } catch (error) {
    if (!action.files.policy().automatic) return "own";
    log.warn(`DNS certificate for ${domain}: ${errorMessage(error)}`);
  }
  await underDnsLock(action, paths, 60, async () => action.queueSsl(domain)).catch((error) => log.warn(`DNS certificate for ${domain}: ${errorMessage(error)}`));
  return "pending";
}

/**
 * A manual Let's Encrypt retry. CloudPanel's CLI may take minutes, so the DNS
 * lock is held only to check and record the attempt and then to record its
 * outcome; a lock of the site's own keeps manual and automatic retries of one
 * site apart.
 */
async function retrySiteSsl(action: Action, paths: DnsPaths, provision: SiteVerbArguments): Promise<unknown> {
  const { domain, asUser } = provision;
  const delegated = Boolean(asUser);
  action.cause = asUser ? `delegated:${asUser}` : "Retry SSL";
  const sslLock = sslLockPath(paths.lockFile, domain);
  return withFileLock(sslLock, 1, `Let's Encrypt is already being retried for ${domain}`, async () => {
    const retry = await underDnsLock(action, paths, 30, () => action.prepareSslRetry(domain, delegated));
    let issued = false;
    try {
      issued = await action.giveCertificate(domain, retry.alternativeNames, { signal: AbortSignal.timeout(PAGE_ORDER), quick: true, manual: !delegated, plan: retry.plan });
    } catch (error) {
      log.warn(`DNS manual SSL retry for ${domain} failed to run: ${errorMessage(error)}`);
    }
    return underDnsLock(action, paths, 60, async () => action.finishSslRetry(domain, retry, issued, delegated));
  });
}

/** Current sites named in a request, each once. */
function siteList(action: Action, value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) failAction("Select at least one site");
  return [...new Set(value.map((domain) => action.site(hostname(domain, "a site")).domain))];
}

async function perform(
  action: Action, verb: DnsVerb, body: Record<string, unknown>, provision: SiteVerbArguments | null,
): Promise<unknown> {
  switch (verb) {
    case "check":
      action.cause = "Check now";
      await action.check();
      return action.reply({ notice: "Checked every site." });
    case "sync-sites":
      action.cause = "New site";
      return { joined: await action.syncSites() };
    case "sync-panel-host":
      action.cause = "Panel certificate";
      return { line: await action.syncPanelHost() };
    case "provision":
      action.cause = "New site";
      return action.provision(provision!.domain, provision!.ssl, provision!.asUser);
    case "site-sync":
      action.cause = provision!.asUser ? `delegated:${provision!.asUser}` : "Site sync";
      return action.siteSync(provision!.domain, Boolean(provision!.asUser));
    case "site-txt-add":
      action.cause = provision!.asUser ? `delegated:${provision!.asUser}` : "Verification TXT";
      return action.siteTxtAdd(provision!.domain, body, Boolean(provision!.asUser));
    case "site-txt-delete":
      action.cause = provision!.asUser ? `delegated:${provision!.asUser}` : "Verification TXT";
      return action.siteTxtDelete(provision!.domain, body, Boolean(provision!.asUser));
    case "undo-takeover":
      return action.undoTakeover();
    case "dismiss-takeover":
      action.dismissTakeover();
      return action.reply();
    case "leave-unmanaged":
      action.leaveUnmanaged(siteList(action, body.domains));
      return action.reply({ notice: "Left as they are. Choose a role in a site's row to have DNS manage it." });
    case "keep-published":
      return action.keepAsPublished(siteList(action, body.domains), body.key);
    case "confirm":
      return action.confirm(body.token);
    case "save-connection":
      return action.saveConnection(body);
    case "remove-connection":
      return action.removeConnection(connectionId(body.id));
    case "save-mailcow":
      return action.saveMailcow(body);
    case "remove-mailcow":
      return action.removeMailcow();
    case "remove-records":
      return action.reviewRemoval(hostname(body.domain, "the site"));
    case "forget-records":
      return action.forgetRecords(hostname(body.domain, "the site"));
    default:
      return changeVerb(action, verb, body);
  }
}

export async function runDnsAction(argv: string[], options: DnsActionOptions = {}): Promise<number> {
  return replyToAction("dns", options.emitReply !== false, () => executeDnsAction(argv, options));
}

/**
 * Whether a DNS connection's token holds a permission on a zone, from the last
 * check's read of it, without calling Cloudflare. Null when that is not known:
 * no such connection, not checked yet, a token no longer active or that cannot
 * read itself, or a policy not understood that could change the answer.
 */
export function dnsTokenHolds(connectionId: string, permission: PermissionName, zone: { id: string; accountId: string }, paths: Partial<DnsPaths> = {}): boolean | null {
  return cloudflareTokenHolds(connectionId, permission, zone, cloudflarePathsOf({ ...DEFAULT_DNS_PATHS, ...paths }));
}

export type { AccessView };
