/**
 * Relays CloudPanel sites' mail through named profiles, one SMTP account each.
 *
 * Postfix does the enforcing. Every site's Unix login may only use its own
 * domains as the envelope sender, and the envelope sender picks the profile's
 * relay and credential, so a site can only ever send through its own profile.
 * Loopback SMTP carries no login, so its unauthenticated relay is closed while
 * any site is routed.
 *
 * PHP's `mail()` additionally runs through `clp-addons smtp-submit`, set as
 * `sendmail_path` in each PHP version's conf.d, which only rewrites the From
 * header. Postfix cannot fix a From on another domain without a milter.
 */
import { addonConfigFile, addonStateDir, CLI_BIN, CLOUDFLARE_STATE_DIR, PANEL_DB } from "../../lib/paths";
import { compareAscii } from "../../lib/compare";
import { knownZones } from "../../lib/dns-zones";
import { SMTP_VERBS, type SmtpVerbResults } from "./verbs";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { ActionFailure, createVerbEmitter, failAction, readJsonRequest, replyToAction } from "../../lib/action";
import { errorMessage } from "../../lib/errors";
import { nameSlug, oneLine } from "../../lib/validate";
import { runCommand, type CommandResult } from "../../lib/command";
import { withRecoveryFailures } from "../../lib/nginx-transaction";
import { withFileLock } from "../../lib/file-lock";
import { withPanelDb, withoutStandIns } from "../../lib/panel-db";
import { log } from "../../lib/log";
import { writeFileAtomic } from "../../lib/atomic-write";
import { MAIL_HOLDS_FILE, MAIL_LOCK_FILE, readCopyHolds, writeCopyHolds, type CopyHold, type MailHoldStore } from "../../lib/mail-hold";
import { awaitMailVerdict, type MailVerdict } from "../../lib/mail-log";
import { stepUpHeld } from "../../lib/root-locks";
import { isTrustedFile } from "../../lib/trusted-file";
import { readUnixAccounts, siteAccountProblem, splitSharedUids, TRUSTED_LOGINS } from "../../lib/site-accounts";
import {
  DEFAULT_SENDER, envelopeGrants, FALLBACK_LOCAL, parseRelay, parseSenderTemplate, senderFor, siteName, smtpAddress, smtpDomain,
  submissionRule, type SmtpProfile, type SmtpRelay, type SmtpRewriteRule, type SmtpSubmissionRule,
} from "./config";
import { prepareSubmission, RULE_DIR, rulePathFor, SENDMAIL } from "./submit";

type SmtpVerb = keyof typeof SMTP_VERBS;
const VERBS = Object.keys(SMTP_VERBS) as SmtpVerb[];
const BODY_VERBS: SmtpVerb[] = ["save-profile", "delete-profile", "assign", "set-default", "save-grants", "test"];
const reply = createVerbEmitter<SmtpVerbResults>();

const POSTFIX_KEYS = [
  "smtp_sasl_auth_enable", "smtp_sender_dependent_authentication", "smtp_sasl_password_maps",
  "smtp_sasl_tls_security_options", "smtp_tls_policy_maps", "sender_dependent_default_transport_maps",
  "sender_canonical_maps", "local_login_sender_maps", "smtpd_relay_restrictions",
  "smtpd_sender_restrictions",
] as const;
type PostfixKey = (typeof POSTFIX_KEYS)[number];
const PHP_INI_NAME = "99-clp-addons-smtp.ini";
const PHP_INI = `; Managed by clp-addons SMTP Relay\nsendmail_path = ${CLI_BIN} smtp-submit -t -i\n`;
/** Discard is this one built-in profile, which Stager also assigns its staging copies to. */
const DONT_SEND: SmtpProfile = { id: "dont-send", name: "Don't send", relay: null, sender: DEFAULT_SENDER };
/** How long a test waits for Postfix's first delivery attempt. */
const DELIVERY_WAIT_MS = 8_000;
const NAME_MAX = 40;
const FROM_NAME_MAX = 100;
const MAX_GRANTS = 30;
const MAX_ASSIGN = 2_000;

export interface SmtpSiteRow {
  id: number;
  domain: string;
  user: string;
  uid: number;
  gid: number;
  type: string;
  /** Null for a site that does not run PHP. */
  phpVersion: string | null;
}

interface SmtpPolicy {
  version: 2;
  profiles: SmtpProfile[];
  defaultProfileId: string | null;
  /** Domain to profile id. A site that is absent is in no profile and its mail is not relayed. */
  assignments: Record<string, string>;
  /** Extra domains an administrator let a site send as. */
  grants: Record<string, string[]>;
  /** Domain to the display name for mail whose app chose none. */
  names: Record<string, string>;
  knownSiteIds: number[];
  /** The address root's own mail is sent as: System Tweaks' account emails. */
  server?: ServerSender;
}

/** Its profile, or null for straight from this server, which no site's route may change. */
export interface ServerSender { address: string; profileId: string | null }

export interface SmtpProfileView {
  id: string;
  name: string;
  relay: Omit<SmtpRelay, "password"> | null;
  sender: string;
  sites: number;
}
export interface SmtpSiteView {
  domain: string;
  user: string;
  type: string;
  phpVersion: string | null;
  profileId: string | null;
  /** The From template with {site} filled in, or null when the site's mail is not relayed. */
  sender: string | null;
  /** Which site and profile keep this one from being relayed, or from using its own domains when it is in no profile. */
  blocked: string | null;
  /** Its PHP-FPM pool sets its own sendmail_path, so its web requests go around the relay. */
  bypass: boolean;
  grants: string[];
  fromName: string;
}
export interface SmtpState {
  profiles: SmtpProfileView[];
  defaultProfileId: string | null;
  sites: SmtpSiteView[];
  skipped: { domain: string; reason: string }[];
  /** DNS zones to suggest as sending domains. */
  zones: string[];
  /** The domain the server's own mail is sent as, and the profile it takes. */
  server: { domain: string; profileId: string | null } | null;
}
export interface SmtpTestResult {
  queued: true;
  discarded: boolean;
  requested: string;
  sender: string;
  replyTo: string | null;
  recipient: string;
  /** Null for a discarded test, which is never delivered. */
  delivery: MailVerdict | null;
}

export interface SmtpPaths {
  panelDb: string;
  passwd: string;
  phpRoot: string;
  fpmBinDir: string;
  phpBinDir: string;
  stateFile: string;
  originalFile: string;
  lockFile: string;
  /** The staging copies Stager holds the mail of. */
  holdsFile: string;
  ruleDir: string;
  postfixDir: string;
  sendmailLink: string;
  /** Where the zones to suggest were last read from. */
  cloudflareDir: string;
  dnsDir: string;
  runuser: string;
  rootUid: number;
}
export interface SmtpActionOptions {
  paths?: Partial<SmtpPaths>;
  input?: string;
  emitReply?: boolean;
  run?: (command: string, args: string[]) => CommandResult;
  processUid?: number;
  /** Test fixtures may provide sites without a CloudPanel database. */
  sites?: SmtpSiteRow[];
  deliveryWaitMs?: number;
}
export const DEFAULT_SMTP_PATHS: SmtpPaths = {
  panelDb: PANEL_DB,
  passwd: "/etc/passwd",
  phpRoot: "/etc/php",
  fpmBinDir: "/usr/sbin",
  phpBinDir: "/usr/bin",
  stateFile: `${addonStateDir("smtp")}/config.json`,
  originalFile: `${addonStateDir("smtp")}/postfix-original.json`,
  lockFile: MAIL_LOCK_FILE,
  holdsFile: MAIL_HOLDS_FILE,
  ruleDir: RULE_DIR,
  postfixDir: "/etc/postfix",
  sendmailLink: "/usr/local/bin/sendmail",
  cloudflareDir: CLOUDFLARE_STATE_DIR,
  dnsDir: addonStateDir("dns"),
  runuser: "/usr/sbin/runuser",
  rootUid: 0,
};

type Run = (command: string, args: string[]) => CommandResult;
const commandError = (result: CommandResult): string => result.stderr.trim() || result.stdout.trim() || "command failed";
function runChecked(run: Run, command: string, args: string[]): string {
  const result = run(command, args);
  if (!result.ok) failAction(`${command}: ${commandError(result)}`);
  return result.stdout.trim();
}

function trustedStat(path: string, uid: number): void {
  if (!isTrustedFile(lstatSync(path), uid)) failAction(`refusing untrusted SMTP file: ${path}`);
}

function trustedRead(path: string, uid: number): string | null {
  if (!existsSync(path)) return null;
  trustedStat(path, uid);
  return readFileSync(path, "utf8");
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/** Produced on read, so a read never writes. */
function seededPolicy(): SmtpPolicy {
  return { version: 2, profiles: [{ ...DONT_SEND }], defaultProfileId: null, assignments: {}, grants: {}, names: {}, knownSiteIds: [] };
}

function parseProfileId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) failAction("that is not a profile identifier");
  return value;
}

/** Whether mail can be sent as an address on this domain at all. */
function mailable(domain: string): boolean {
  try {
    smtpAddress(`${FALLBACK_LOCAL}@${domain}`);
    return true;
  } catch {
    return false;
  }
}

function parseGrants(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_GRANTS) failAction(`a site can send as at most ${MAX_GRANTS} extra domains`);
  const domains = value.map(smtpDomain);
  const long = domains.find((domain) => !mailable(domain));
  if (long) failAction(`${long} is too long for an email address`);
  return [...new Set(domains)].sort();
}

const fromName = (value: unknown): string => oneLine(value, "a From name", FROM_NAME_MAX, false);

function stablePolicy(policy: SmtpPolicy): SmtpPolicy {
  const ids = new Set(policy.profiles.map((profile) => profile.id));
  return {
    version: 2,
    profiles: policy.profiles,
    defaultProfileId: policy.defaultProfileId && ids.has(policy.defaultProfileId) ? policy.defaultProfileId : null,
    assignments: Object.fromEntries(Object.entries(policy.assignments)
      .filter(([, id]) => ids.has(id)).sort(([a], [b]) => compareAscii(a, b))),
    grants: Object.fromEntries(Object.entries(policy.grants)
      .filter(([, domains]) => domains.length > 0).sort(([a], [b]) => compareAscii(a, b))),
    names: Object.fromEntries(Object.entries(policy.names)
      .filter(([, name]) => name).sort(([a], [b]) => compareAscii(a, b))),
    knownSiteIds: [...new Set(policy.knownSiteIds.filter((id) => Number.isInteger(id) && id > 0))].sort((a, b) => a - b),
    ...(policy.server && (policy.server.profileId === null || ids.has(policy.server.profileId)) ? { server: policy.server } : {}),
  };
}

function readPolicy(paths: SmtpPaths): SmtpPolicy {
  const raw = trustedRead(paths.stateFile, paths.rootUid);
  if (raw === null) return seededPolicy();
  let value: unknown;
  try { value = JSON.parse(raw); } catch { failAction("SMTP configuration is malformed"); }
  const source = value as Partial<SmtpPolicy> | null;
  if (!source || typeof source !== "object" || source.version !== 2 || !Array.isArray(source.profiles) ||
      !source.assignments || typeof source.assignments !== "object" || !source.grants || typeof source.grants !== "object" ||
      !Array.isArray(source.knownSiteIds)) {
    failAction("SMTP configuration is malformed");
  }
  try {
    return withDontSend({
      version: 2,
      profiles: source.profiles.map((profile) => {
        const raw = profile as unknown as Record<string, unknown>;
        return {
          id: parseProfileId(raw.id),
          name: oneLine(raw.name, "a profile name", NAME_MAX, true),
          relay: raw.relay == null ? null : parseRelay(raw.relay),
          sender: parseSenderTemplate(raw.sender),
        };
      }),
      defaultProfileId: source.defaultProfileId == null ? null : parseProfileId(source.defaultProfileId),
      assignments: Object.fromEntries(Object.entries(source.assignments).map(([domain, id]) => [smtpDomain(domain), parseProfileId(id)])),
      grants: Object.fromEntries(Object.entries(source.grants).map(([domain, list]) => [smtpDomain(domain), parseGrants(list)])),
      names: Object.fromEntries(Object.entries(source.names ?? {}).map(([domain, name]) => [smtpDomain(domain), fromName(name)])),
      knownSiteIds: source.knownSiteIds,
      ...(source.server ? { server: { address: smtpAddress(source.server.address), profileId: source.server.profileId === null ? null : parseProfileId(source.server.profileId) } } : {}),
    });
  } catch (error) {
    if (error instanceof ActionFailure) throw error;
    failAction(`SMTP configuration is malformed: ${errorMessage(error)}`);
  }
}

export interface SmtpRelayAccount {
  profile: string;
  host: string;
  username: string;
}

/**
 * The relay accounts DNS offers to fill its Mailcow settings from: never a
 * password, and nothing at all when SMTP Relay's file is missing or not to be
 * trusted.
 */
export function smtpRelayAccounts(stateFile = DEFAULT_SMTP_PATHS.stateFile, rootUid = 0): SmtpRelayAccount[] {
  try {
    return readPolicy({ ...DEFAULT_SMTP_PATHS, stateFile, rootUid }).profiles
      .flatMap((profile) => profile.relay ? [{ profile: profile.name, host: profile.relay.host, username: profile.relay.username }] : []);
  } catch {
    return [];
  }
}

/** The profiles that relay mail, and the one new sites join, for the Setup checklist. */
export function smtpSetupState(paths: Partial<SmtpPaths> = {}): { relays: string[]; defaultProfile: { name: string; relays: boolean } | null } {
  const policy = readPolicy({ ...DEFAULT_SMTP_PATHS, ...paths });
  const chosen = policy.profiles.find((profile) => profile.id === policy.defaultProfileId);
  return {
    relays: policy.profiles.filter((profile) => profile.relay).map((profile) => profile.name),
    defaultProfile: chosen ? { name: chosen.name, relays: Boolean(chosen.relay) } : null,
  };
}

/** The sites in no profile, which send straight from this server, and how many sites there are, for Setup. */
export function unassignedSites(paths: Partial<SmtpPaths> = {}, fixture?: SmtpSiteRow[]): { total: number; direct: string[] } {
  const all = { ...DEFAULT_SMTP_PATHS, ...paths };
  const policy = readPolicy(all);
  const { sites } = panelSites(all, fixture);
  return { total: sites.length, direct: sites.map((site) => site.domain).filter((domain) => !policy.assignments[domain]) };
}

/**
 * Discard is `dont-send` and nothing else. A 1.5 file may hold other discard
 * profiles or a `dont-send` with a relay: a discard profile's sites move to `dont-send`,
 * a relay profile holding that id keeps its sites under an id of its own, and
 * a deleted `dont-send` comes back.
 */
function withDontSend(policy: SmtpPolicy): SmtpPolicy {
  const next = structuredClone(policy);
  const moved = new Map<string, string>();
  const ids = new Set(next.profiles.map((profile) => profile.id));
  for (const profile of next.profiles) {
    if (profile.id === DONT_SEND.id && profile.relay) {
      let base = "relay";
      try { base = nameSlug(profile.name, "a profile name"); } catch { /* keeps "relay" */ }
      let id = base;
      for (let n = 2; ids.has(id) || id === DONT_SEND.id; n++) id = `${base.slice(0, 36)}-${n}`;
      ids.add(id);
      moved.set(profile.id, id);
      profile.id = id;
    } else if (profile.id !== DONT_SEND.id && !profile.relay) {
      moved.set(profile.id, DONT_SEND.id);
    }
  }
  next.profiles = next.profiles.filter((profile) => profile.relay || profile.id === DONT_SEND.id);
  if (!next.profiles.some((profile) => profile.id === DONT_SEND.id)) next.profiles.push({ ...DONT_SEND });
  const to = (id: string): string => moved.get(id) ?? id;
  next.assignments = Object.fromEntries(Object.entries(next.assignments).map(([domain, id]) => [domain, to(id)]));
  if (next.defaultProfileId) next.defaultProfileId = to(next.defaultProfileId);
  return stablePolicy(next);
}

function policyText(policy: SmtpPolicy): string {
  const { names, ...rest } = stablePolicy(policy);
  return JSON.stringify(Object.keys(names).length ? { ...rest, names } : rest, null, 2) + "\n";
}

function writePolicy(paths: SmtpPaths, policy: SmtpPolicy): void {
  if (existsSync(paths.stateFile)) trustedStat(paths.stateFile, paths.rootUid);
  writeFileAtomic(paths.stateFile, policyText(policy), { mode: 0o600, createParent: true });
}

/** Whether the saved file is older than what reading it makes of it, as a 1.5 file with discard profiles is. */
function policyFileStale(paths: SmtpPaths, policy: SmtpPolicy): boolean {
  const raw = trustedRead(paths.stateFile, paths.rootUid);
  return raw !== null && raw !== policyText(policy);
}

function findProfile(policy: SmtpPolicy, id: string): SmtpProfile {
  const profile = policy.profiles.find((candidate) => candidate.id === id);
  if (!profile) failAction(`there is no profile called '${id}'`);
  return profile;
}

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

interface SiteSet {
  sites: SmtpSiteRow[];
  /** Sites SMTP cannot bind. Their logins keep only their bare names, and the other sites are still managed. */
  skipped: { id: number; domain: string; reason: string }[];
}

function checkedSites(rows: SmtpSiteRow[], skipped: SiteSet["skipped"] = []): SiteSet {
  const valid: SmtpSiteRow[] = [];
  for (const site of rows) {
    let domain: string | null = null;
    try { domain = smtpDomain(site.domain); } catch { /* reported as skipped */ }
    const reason = domain === null || !mailable(domain) ? "its domain is not one mail can use"
      : siteAccountProblem(site)
        ?? (site.phpVersion !== null && !/^[0-9]+\.[0-9]+$/.test(site.phpVersion) ? "its PHP version is unreadable" : null);
    if (reason) skipped.push({ id: site.id, domain: site.domain, reason });
    else valid.push({ ...site, domain: domain! });
  }
  const { unique, shared } = splitSharedUids(valid);
  for (const site of shared) skipped.push({ id: site.id, domain: site.domain, reason: `it shares Unix UID ${site.uid} with another site` });
  return { sites: unique, skipped };
}

/** Every CloudPanel site, whatever it runs: anything can call sendmail as its site user. */
function panelSites(paths: SmtpPaths, fixture?: SmtpSiteRow[]): SiteSet {
  if (fixture) return checkedSites(fixture);
  const accounts = readUnixAccounts(paths.passwd);
  return withPanelDb(paths.panelDb, (db) => {
    const rows = withoutStandIns(db.query<{ id: number; domain_name: string; user: string; type: string; php_version: string | null }, []>(
      `SELECT site.id, site.domain_name, site.user, site.type, php_settings.php_version
         FROM site LEFT JOIN php_settings ON php_settings.site_id = site.id
        ORDER BY site.domain_name`,
    ).all());
    const sites: SmtpSiteRow[] = [];
    const skipped: SiteSet["skipped"] = [];
    for (const row of rows) {
      const account = accounts.get(String(row.user));
      if (!account) {
        skipped.push({ id: Number(row.id), domain: String(row.domain_name), reason: "it has no Unix account" });
        continue;
      }
      sites.push({
        id: Number(row.id), domain: String(row.domain_name), user: String(row.user), uid: account.uid, gid: account.gid,
        type: String(row.type), phpVersion: row.php_version == null ? null : String(row.php_version),
      });
    }
    return checkedSites(sites, skipped);
  });
}

function requireSite(sites: SmtpSiteRow[], domain: string): SmtpSiteRow {
  const site = sites.find((candidate) => candidate.domain === domain);
  if (!site) failAction(`CloudPanel has no site ${domain}`);
  return site;
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

interface Route {
  site: SmtpSiteRow;
  /** Null when the site is in no profile, or is blocked. */
  profile: SmtpProfile | null;
  rule: SmtpRewriteRule;
  /** Envelope senders this site's login may use, as `@domain` or an exact address. */
  envelopes: string[];
  /** Why the site's login may send only as its bare name: it could send as `as`, which `owner` sends through `profile`. */
  blocked: { as: string; owner: string; profile: string | null } | null;
}

const domainOf = (pattern: string): string => pattern.slice(pattern.lastIndexOf("@") + 1);
const blockReason = ({ site, blocked }: Route): string =>
  `${site.domain} can send as ${blocked!.as}, which ${blocked!.owner} sends ${blocked!.profile === null ? "straight from this server" : `through the ${blocked!.profile} profile`}`;

/**
 * Each site's rule and envelope senders. A site that could send through
 * another profile's account is blocked instead: it is not relayed and its
 * login keeps only its bare name. Sites in a profile claim first, so a site in
 * none never displaces one that is.
 */
function routesFor(policy: SmtpPolicy, sites: SmtpSiteRow[]): Route[] {
  const names = new Set(sites.map((site) => site.domain));
  const profiles = new Map(policy.profiles.map((profile) => [profile.id, profile]));
  const routes = sites.map((site): Route => {
    const profile = profiles.get(policy.assignments[site.domain] ?? "") ?? null;
    const rule = submissionRule(site.domain, siteName(site.domain, names), profile?.sender ?? DEFAULT_SENDER,
      policy.grants[site.domain] ?? [], policy.names[site.domain]);
    try {
      return { site, profile, rule, envelopes: envelopeGrants(rule), blocked: null };
    } catch {
      failAction(`${site.domain} cannot use the ${profile?.name} profile: its From would be too long for an email address`);
    }
  });
  const claims = new Map<string, [string, Route][]>();
  // Sites sharing a fixed From all claim the same address; the first one stands for them.
  const claimed = new Set<string>();
  // The server's own address first, so no site can send as it through another account.
  const { server } = policy;
  if (server) {
    const profile = server.profileId === null ? null : serverProfile(policy)?.profile;
    if (profile !== undefined) claims.set(domainOf(server.address), [[server.address, { site: { domain: "System Tweaks" }, profile } as Route]]);
  }
  for (const route of [...routes.filter((route) => route.profile), ...routes.filter((route) => !route.profile)]) {
    for (const pattern of route.envelopes) {
      const clash = (claims.get(domainOf(pattern)) ?? []).find(([claimed, owner]) => owner.profile?.id !== route.profile?.id &&
        (claimed === pattern || claimed.startsWith("@") || pattern.startsWith("@")));
      if (!clash) continue;
      route.blocked = { as: pattern.replace(/^@/, ""), owner: clash[1].site.domain, profile: clash[1].profile?.name ?? null };
      route.profile = null;
      route.envelopes = [];
      break;
    }
    for (const pattern of route.profile ? route.envelopes : []) {
      const key = `${route.profile!.id} ${pattern}`;
      if (claimed.has(key)) continue;
      claimed.add(key);
      const owners = claims.get(domainOf(pattern));
      if (owners) owners.push([pattern, route]);
      else claims.set(domainOf(pattern), [[pattern, route]]);
    }
  }
  return routes;
}

function serverProfile({ server, profiles }: SmtpPolicy): { address: string; profile: SmtpProfile } | null {
  const profile = profiles.find((candidate) => candidate.id === server?.profileId);
  return profile?.relay ? { address: server!.address, profile } : null;
}

/** The first site `next` blocks that `before` did not, keyed with its profile so a blocked site moved elsewhere counts. */
function newBlock(before: SmtpPolicy, next: SmtpPolicy, sites: SmtpSiteRow[]): string | null {
  const blocks = (policy: SmtpPolicy) => new Map(routesFor(policy, sites).filter((route) => route.blocked)
    .map((route) => [`${route.site.domain} ${policy.assignments[route.site.domain] ?? ""}`, blockReason(route)]));
  const existing = blocks(before);
  return [...blocks(next)].find(([key]) => !existing.has(key))?.[1] ?? null;
}

// ---------------------------------------------------------------------------
// Postfix
// ---------------------------------------------------------------------------

interface OriginalPostfix { version: 1; values: Record<string, string | null> }

const regexEscape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
// Postfix regexp tables read $n in a result as a capture reference.
const regexpResult = (value: string): string => value.split("$").join("$$");
const relayDestination = (relay: SmtpRelay): string => `[${relay.host}]:${relay.port}`;
function senderPattern(entry: string): string {
  return entry.startsWith("@") ? `/@${regexEscape(entry.slice(1))}$/` : `/^${regexEscape(entry)}$/`;
}

function managedFiles(paths: SmtpPaths) {
  const file = (name: string) => join(paths.postfixDir, `clp-addons-${name}`);
  return {
    transports: file("transports"), credentials: file("sasl"), tls: file("tls-policy"),
    canonical: file("canonical"), senders: file("local-senders"), fallback: file("login-fallback"),
    smtpSenders: file("smtp-senders"), smtpLogins: file("smtp-logins"),
  };
}
const SMTP_SENDER_REFUSAL = "REJECT this server sends for that address only from its own site";
type ManagedMap = keyof ReturnType<typeof managedFiles>;
const HASH_MAPS: ManagedMap[] = ["canonical", "senders", "smtpLogins"];

function postfixMaps(routes: Route[], origin: string, own: ReturnType<typeof serverProfile>): Record<ManagedMap, string> {
  const claimed = new Map<string, SmtpProfile>();
  if (own) claimed.set(own.address, own.profile);
  for (const route of routes) {
    if (route.profile) for (const pattern of route.envelopes) claimed.set(pattern, route.profile);
  }
  // A regexp table stops at its first match, so exact addresses come before whole domains.
  const ordered = [...claimed].sort(([a], [b]) =>
    a.startsWith("@") === b.startsWith("@") ? compareAscii(a, b) : a.startsWith("@") ? 1 : -1);
  const lines = (entries: string[]) => entries.map((entry) => `${entry}\n`).join("");
  const relays = ordered.filter(([, profile]) => profile.relay);
  return {
    transports: lines(ordered.map(([pattern, profile]) =>
      `${senderPattern(pattern)} ${profile.relay ? `smtp:${relayDestination(profile.relay)}` : "discard:"}`)),
    credentials: lines(relays.map(([pattern, profile]) =>
      `${senderPattern(pattern)} ${regexpResult(profile.relay!.username)}:${regexpResult(profile.relay!.password)}`)),
    tls: lines([...new Set(relays.map(([, profile]) => relayDestination(profile.relay!)))].sort()
      .map((destination) => `/^${regexEscape(destination)}$/ secure match=nexthop`)),
    canonical: lines(routes.filter((route) => route.profile)
      .map((route) => `${route.site.user}@${origin} ${senderFor(route.rule.sender, route.rule.site)}`)),
    senders: lines([...TRUSTED_LOGINS.map((login) => `${login} *`),
      ...routes.map((route) => `${route.site.user} ${[route.site.user, ...route.envelopes].join(" ")}`)]),
    fallback: lines(["/^(.+)$/ $1"]),
    smtpSenders: lines(ordered.map(([pattern]) => `${senderPattern(pattern)} ${SMTP_SENDER_REFUSAL}`)),
    // Not a regexp: Postfix looks `login+extension` up as `login` in a hash table only, as it does for `canonical`.
    smtpLogins: lines(routes.filter((route) => route.profile).map((route) => `${route.site.user}@${origin} ${SMTP_SENDER_REFUSAL}`)),
  };
}

function explicitPostfixValue(explicit: string, key: string): string | null {
  const match = explicit.match(new RegExp(`(?:^|\\n)${key}[ \\t]*=[ \\t]*([^\\n]*)`));
  return match ? match[1]!.trim() : null;
}

function postfixSettings(explicit: string): Record<PostfixKey, string | null> {
  return Object.fromEntries(POSTFIX_KEYS.map((key) => [key, explicitPostfixValue(explicit, key)])) as Record<PostfixKey, string | null>;
}

function applyPostfixSettings(values: Record<string, string | null>, run: Run): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === null) runChecked(run, "postconf", ["-X", key]);
    else runChecked(run, "postconf", ["-e", `${key}=${value}`]);
  }
}

/** The operator's values for every key this addon manages, recorded before it first changes one. */
function originalPostfix(paths: SmtpPaths, current: Record<PostfixKey, string | null>): Record<string, string | null> {
  const raw = trustedRead(paths.originalFile, paths.rootUid);
  const backup: OriginalPostfix = raw ? JSON.parse(raw) as OriginalPostfix : { version: 1, values: {} };
  if (backup.version !== 1 || !backup.values) failAction("Postfix backup is malformed");
  let changed = raw === null;
  for (const key of POSTFIX_KEYS) {
    if (key in backup.values) continue;
    backup.values[key] = current[key]?.includes("/clp-addons-") ? null : current[key];
    changed = true;
  }
  if (changed) writeFileAtomic(paths.originalFile, JSON.stringify(backup, null, 2) + "\n", { mode: 0o600, createParent: true });
  return backup.values;
}

/** Ours first, so a match in the operator's own table cannot take a routed sender. */
function chained(ours: string, theirs: string | null | undefined): string {
  return theirs ? `${ours}, ${theirs}` : ours;
}

/** The operator's relay restrictions without `permit_mynetworks`, which lets any local process relay as anyone. */
export function closedRelay(original: string | null | undefined): string {
  const rest = (original ?? "permit_mynetworks, permit_sasl_authenticated, defer_unauth_destination")
    .replace(/(^|[\s,])permit_mynetworks(?=$|[\s,])/g, "$1")
    .replace(/^[\s,]+|[\s,]+$/g, "").replace(/\s*,\s*,\s*/g, ", ");
  return rest || "permit_sasl_authenticated, defer_unauth_destination";
}

function mailOrigin(run: Run): string {
  let origin = runChecked(run, "postconf", ["-xh", "myorigin"]);
  if (origin.startsWith("/")) origin = (readFileSync(origin, "utf8").split("\n")[0] ?? "").trim();
  origin = origin.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(origin)) failAction(`Postfix myorigin is not a hostname: ${origin}`);
  return origin;
}

interface FileSnapshot { path: string; content: Buffer | null; mode: number }

function snapshotFiles(paths: SmtpPaths, files: string[]): FileSnapshot[] {
  return files.map((path) => {
    if (!existsSync(path)) return { path, content: null, mode: 0o644 };
    trustedStat(path, paths.rootUid);
    return { path, content: readFileSync(path), mode: lstatSync(path).mode & 0o777 };
  });
}

function restoreFiles(snapshot: FileSnapshot[]): void {
  for (const { path, content, mode } of snapshot) {
    if (content === null) rmSync(path, { force: true });
    else writeFileAtomic(path, content, { mode, createParent: true });
  }
}

/** Returns how many maps and settings it changed. */
function applyPostfix(paths: SmtpPaths, routes: Route[], run: Run, own: ReturnType<typeof serverProfile>): number {
  const explicit = runChecked(run, "postconf", ["-n"]);
  if (explicitPostfixValue(explicit, "transport_maps")) {
    failAction("Postfix transport_maps can route mail around the SMTP relay; remove it before routing sites");
  }
  const current = postfixSettings(explicit);
  const files = managedFiles(paths);
  const localSenders = `hash:${files.senders}, regexp:${files.fallback}`;
  // A Postfix already running our sender map has passed this before.
  if (current.local_login_sender_maps !== localSenders &&
      !/^local_login_sender_maps\s*=/.test(runChecked(run, "postconf", ["-d", "local_login_sender_maps"]))) {
    failAction("Postfix 3.6 or newer is required for local sender restrictions");
  }
  const maps = postfixMaps(routes, mailOrigin(run), own);
  const tracked = [...Object.values(files), ...HASH_MAPS.map((name) => `${files[name]}.db`)];
  const snapshot = snapshotFiles(paths, tracked);
  const before = new Map(snapshot.map((item) => [item.path, item]));
  const original = originalPostfix(paths, current);
  const settings: Record<PostfixKey, string> = {
    smtp_sasl_auth_enable: "yes",
    smtp_sender_dependent_authentication: "yes",
    smtp_sasl_password_maps: chained(`regexp:${files.credentials}`, original.smtp_sasl_password_maps),
    smtp_sasl_tls_security_options: "noanonymous",
    smtp_tls_policy_maps: chained(`regexp:${files.tls}`, original.smtp_tls_policy_maps),
    sender_dependent_default_transport_maps: chained(`regexp:${files.transports}`, original.sender_dependent_default_transport_maps),
    sender_canonical_maps: chained(`hash:${files.canonical}`, original.sender_canonical_maps),
    local_login_sender_maps: localSenders,
    smtpd_relay_restrictions: closedRelay(original.smtpd_relay_restrictions),
    smtpd_sender_restrictions: chained(`check_sender_access regexp:${files.smtpSenders}, check_sender_access hash:${files.smtpLogins}`, original.smtpd_sender_restrictions),
  };
  const changedMaps = (Object.keys(files) as ManagedMap[])
    .filter((name) => before.get(files[name])!.content?.toString("utf8") !== maps[name]);
  const staleHashes = HASH_MAPS.filter((name) => {
    const db = before.get(`${files[name]}.db`)!;
    return changedMaps.includes(name) || db.content === null || lstatSync(files[name]).mtimeMs > lstatSync(`${files[name]}.db`).mtimeMs;
  });
  const changedSettings = POSTFIX_KEYS.filter((key) => current[key] !== settings[key]);
  const changes = new Set([...changedMaps, ...staleHashes]).size + changedSettings.length;
  if (!changes) return 0;
  try {
    for (const name of changedMaps) {
      writeFileAtomic(files[name], maps[name], { mode: name === "credentials" ? 0o600 : 0o644, createParent: true });
    }
    for (const name of staleHashes) {
      runChecked(run, "postmap", [`hash:${files[name]}`]);
      chmodSync(`${files[name]}.db`, 0o644);
    }
    for (const key of changedSettings) runChecked(run, "postconf", ["-e", `${key}=${settings[key]}`]);
    runChecked(run, "postfix", ["check"]);
    runChecked(run, "systemctl", ["reload", "postfix"]);
    return changes;
  } catch (error) {
    restoreFiles(snapshot);
    applyPostfixSettings(Object.fromEntries(changedSettings.map((key) => [key, current[key]])), run);
    runChecked(run, "postfix", ["check"]);
    runChecked(run, "systemctl", ["reload", "postfix"]);
    throw error;
  }
}

function withdrawPostfix(paths: SmtpPaths, run: Run): void {
  const raw = trustedRead(paths.originalFile, paths.rootUid);
  if (raw) {
    const backup = JSON.parse(raw) as OriginalPostfix;
    if (backup.version !== 1 || !backup.values) failAction("Postfix backup is malformed");
    applyPostfixSettings(backup.values, run);
    runChecked(run, "postfix", ["check"]);
    runChecked(run, "systemctl", ["reload", "postfix"]);
    rmSync(paths.originalFile);
  }
  const files = managedFiles(paths);
  for (const path of [...Object.values(files), ...HASH_MAPS.map((name) => `${files[name]}.db`)]) {
    if (existsSync(path)) trustedStat(path, paths.rootUid);
    rmSync(path, { force: true });
  }
}

// ---------------------------------------------------------------------------
// The PHP side: one conf.d file per PHP version, and one rule file per site
// ---------------------------------------------------------------------------

/** `present` is false for a PHP-FPM whose package was removed but whose conf.d was left behind. */
function phpIniTargets(paths: SmtpPaths): { version: string; sapi: string; path: string; present: boolean }[] {
  if (!existsSync(paths.phpRoot)) return [];
  return readdirSync(paths.phpRoot).filter((version) => /^[0-9]+\.[0-9]+$/.test(version)).sort()
    .flatMap((version) => ["fpm", "cli"]
      .filter((sapi) => existsSync(join(paths.phpRoot, version, sapi, "conf.d")))
      .map((sapi) => ({
        version, sapi, path: join(paths.phpRoot, version, sapi, "conf.d", PHP_INI_NAME),
        present: sapi !== "fpm" || existsSync(join(paths.fpmBinDir, `php-fpm${version}`)),
      })));
}

/** Installs or removes the conf.d file everywhere, testing and reloading each PHP-FPM it changed. */
function syncPhpIni(paths: SmtpPaths, install: boolean, run: Run): number {
  const changes = phpIniTargets(paths).flatMap((target) => {
    const before = existsSync(target.path) ? (trustedStat(target.path, paths.rootUid), readFileSync(target.path, "utf8")) : null;
    const after = install && target.present ? PHP_INI : null;
    return before === after ? [] : [{ ...target, before, after }];
  });
  const fpm = [...new Set(changes.filter((change) => change.sapi === "fpm" && change.present).map((change) => change.version))];
  const write = (path: string, content: string | null) => content === null
    ? rmSync(path, { force: true })
    : writeFileAtomic(path, content, { mode: 0o644 });
  const reloaded: string[] = [];
  try {
    for (const change of changes) write(change.path, change.after);
    for (const version of fpm) runChecked(run, join(paths.fpmBinDir, `php-fpm${version}`), ["-t"]);
    for (const version of fpm) {
      reloaded.push(version);
      runChecked(run, "systemctl", ["try-reload-or-restart", `php${version}-fpm`]);
    }
  } catch (error) {
    const failures: string[] = [];
    for (const change of changes) {
      try { write(change.path, change.before); }
      catch (rollbackError) { failures.push(`${change.path}: ${errorMessage(rollbackError)}`); }
    }
    for (const version of reloaded) run("systemctl", ["try-reload-or-restart", `php${version}-fpm`]);
    throw withRecoveryFailures(error, "PHP rollback failed", failures);
  }
  return changes.length;
}

/**
 * Every site gets one, whatever it runs: PHP's wrapper reads it, and so does
 * Instatic's bridge. A site that is not relayed still needs an envelope
 * sender Postfix accepts. Returns how many it changed.
 */
function syncRuleFiles(paths: SmtpPaths, routes: Route[]): number {
  const wanted = new Map(routes.map((route) => [rulePathFor(route.site.uid, paths.ruleDir), route]));
  let changed = 0;
  if (!existsSync(paths.ruleDir)) {
    if (!wanted.size) return 0;
    mkdirSync(paths.ruleDir, { recursive: true });
  }
  // Every site user must reach its own file, whatever the umask was.
  if ((lstatSync(paths.ruleDir).mode & 0o777) !== 0o755) {
    chmodSync(paths.ruleDir, 0o755);
    changed++;
  }
  for (const name of readdirSync(paths.ruleDir)) {
    const path = join(paths.ruleDir, name);
    if (/^[0-9]+\.json$/.test(name) && !wanted.has(path)) {
      rmSync(path, { force: true });
      changed++;
    }
  }
  for (const [path, route] of wanted) {
    const rule: SmtpSubmissionRule = route.profile ? route.rule
      : { ...route.rule, sender: null, allowed: route.blocked ? [] : route.rule.allowed };
    const content = JSON.stringify(rule) + "\n";
    if (existsSync(path)) {
      const stat = lstatSync(path);
      if (stat.isFile() && stat.uid === paths.rootUid && stat.gid === route.site.gid && (stat.mode & 0o777) === 0o640 &&
          readFileSync(path, "utf8") === content) continue;
    }
    writeFileAtomic(path, content, { mode: 0o640, owner: { uid: paths.rootUid, gid: route.site.gid } });
    changed++;
  }
  return changed;
}

/** The default PATH leaves out /usr/sbin, where apps that run `sendmail` by name, such as Nodemailer, would not find it. */
function syncSendmailLink(paths: SmtpPaths, install: boolean): number {
  let target: string | null = null;
  try {
    target = lstatSync(paths.sendmailLink).isSymbolicLink() ? readlinkSync(paths.sendmailLink) : "";
  } catch {}
  // Whatever else is already there is the operator's.
  if (install && target === null) symlinkSync(SENDMAIL, paths.sendmailLink);
  else if (!install && target === SENDMAIL) rmSync(paths.sendmailLink);
  else return 0;
  return 1;
}

// ---------------------------------------------------------------------------
// Applying a policy
// ---------------------------------------------------------------------------

function withdrawAll(paths: SmtpPaths, run: Run): void {
  syncPhpIni(paths, false, run);
  syncRuleFiles(paths, []);
  syncSendmailLink(paths, false);
  withdrawPostfix(paths, run);
}

/** Converges the box on a policy; returns how many of its mail settings it had to put back. */
function applyConfiguration(paths: SmtpPaths, policy: SmtpPolicy, sites: SmtpSiteRow[], run: Run): number {
  const routes = routesFor(policy, sites);
  const own = serverProfile(policy);
  if (!own && !routes.some((route) => route.profile)) {
    withdrawAll(paths, run);
    return 0;
  }
  return applyPostfix(paths, routes, run, own) + syncRuleFiles(paths, routes) + syncPhpIni(paths, true, run) + syncSendmailLink(paths, true);
}

/** Saves a policy only once the box runs it, and puts the `saved` one back if it could not. */
function commit(paths: SmtpPaths, before: SmtpPolicy, next: SmtpPolicy, sites: SmtpSiteRow[], run: Run, saved: SmtpPolicy): number {
  // A site blocked already, say by a site created after a grant, does not stop unrelated changes.
  const blocked = newBlock(before, next, sites);
  if (blocked) failAction(blocked);
  try {
    const written = applyConfiguration(paths, next, sites, run);
    writePolicy(paths, next);
    return written;
  } catch (error) {
    try {
      applyConfiguration(paths, saved, sites, run);
    } catch (rollbackError) {
      failAction(`SMTP update failed (${errorMessage(error)}); restoring the previous settings also failed: ${errorMessage(rollbackError)}`);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Staging copies: Postfix refuses their logins while this addon is off, and
// Don't send discards their mail while it is on
// ---------------------------------------------------------------------------

const holdStore = (paths: SmtpPaths, run: Run): MailHoldStore => ({ file: paths.holdsFile, rootUid: paths.rootUid, run });
const sitesOf = (copies: CopyHold[], sites: SmtpSiteRow[]): SmtpSiteRow[] =>
  sites.filter((site) => copies.some((copy) => copy.id === site.id && copy.user === site.user));
const refusedSites = (copies: CopyHold[], sites: SmtpSiteRow[]): SmtpSiteRow[] => sitesOf(copies.filter((copy) => copy.refused), sites);

/** The sites whose mail is discarded, for Stager's list of staging copies: a blocked one's is not, wherever it is assigned. */
export function discardedSites(options: Partial<SmtpPaths> = {}): Set<string> {
  const paths = { ...DEFAULT_SMTP_PATHS, ...options };
  return new Set(routesFor(readPolicy(paths), panelSites(paths).sites)
    .filter(({ profile }) => profile?.id === DONT_SEND.id).map(({ site }) => site.domain));
}

/**
 * The policy with every copy Postfix refuses in Don't send, before a request is
 * applied. A copy that would take a site's senders from its profile there stays
 * out and refused, since the live site's mail comes first. The default for new
 * sites is for none of the copies, one that was let go included.
 */
function withRefusedCopies(policy: SmtpPolicy, copies: CopyHold[], sites: SmtpSiteRow[]): SmtpPolicy {
  const refused = refusedSites(copies, sites);
  const unknown = sitesOf(copies, sites).filter((site) => !policy.knownSiteIds.includes(site.id));
  if (!refused.length && !unknown.length) return policy;
  let next = structuredClone(policy);
  next.knownSiteIds.push(...unknown.map((site) => site.id));
  for (const site of refused) {
    const candidate = structuredClone(next);
    candidate.assignments[site.domain] = DONT_SEND.id;
    if (!newBlock(next, candidate, sites)) next = candidate;
    // Not in the profile it had before it was held either, or it would send through that.
    else delete next.assignments[site.domain];
  }
  return stablePolicy(next);
}

/**
 * Lifts Postfix's refusal of each copy the saved policy now decides for. One that
 * is blocked keeps it, and so does one in no profile that nobody `chose` to have
 * there: `before`, the policy the change began with, had to leave it out.
 */
function takeOverCopies(paths: SmtpPaths, copies: CopyHold[], sites: SmtpSiteRow[], run: Run, before: SmtpPolicy, chosen: string[] = []): void {
  const refused = new Set(refusedSites(copies, sites).map((site) => site.id));
  if (!refused.size) return;
  const policy = readPolicy(paths);
  const taken = new Set(routesFor(policy, sites)
    .filter(({ site, profile }) => refused.has(site.id) && (profile || (!policy.assignments[site.domain] &&
      (before.assignments[site.domain] === DONT_SEND.id || chosen.includes(site.domain)))))
    .map(({ site }) => site.id));
  writeCopyHolds(holdStore(paths, run), copies.map((copy) => taken.has(copy.id) ? { ...copy, refused: false } : copy));
}

/**
 * Has Postfix refuse the recorded copies that are in Don't send, all of them if
 * the policy cannot be read. Their assignment goes with that, so one let go
 * while this addon is off stays so; `withRefusedCopies` puts the others back.
 */
function handBackCopies(paths: SmtpPaths, fixture: SmtpSiteRow[] | undefined, run: Run): void {
  const store = holdStore(paths, run);
  if (!readCopyHolds(store).length) return;
  const { sites, skipped } = panelSites(paths, fixture);
  const live = new Set([...sites, ...skipped].map((site) => site.id));
  let policy: SmtpPolicy | null = null;
  try { policy = readPolicy(paths); } catch { /* unreadable */ }
  const copies = readCopyHolds(store).filter((copy) => !live.size || live.has(copy.id))
    .map((copy) => ({ ...copy, refused: copy.refused || !policy || policy.assignments[copy.domain] === DONT_SEND.id }));
  writeCopyHolds(store, copies);
  if (!policy) return;
  const next = structuredClone(policy);
  for (const copy of copies) if (next.assignments[copy.domain] === DONT_SEND.id) delete next.assignments[copy.domain];
  if (policyText(next) !== policyText(policy)) writePolicy(paths, next);
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

/** A pool's own sendmail_path wins over the conf.d one, so the site's web requests go around the relay. */
function poolSetsSendmail(paths: SmtpPaths, site: SmtpSiteRow): string | null {
  if (site.phpVersion === null) return null;
  const pool = join(paths.phpRoot, site.phpVersion, "fpm/pool.d", `${site.domain}.conf`);
  try {
    return /^\s*php_(?:admin_)?value\[sendmail_path\]/m.test(readFileSync(pool, "utf8")) ? pool : null;
  } catch {
    return null;
  }
}

function stateOf(paths: SmtpPaths, policy: SmtpPolicy, { sites, skipped }: SiteSet): SmtpState {
  const routes = new Map(routesFor(policy, sites).map((route) => [route.site, route]));
  const profiles = new Map(policy.profiles.map((profile) => [profile.id, profile]));
  const count = (id: string) => sites.filter((site) => policy.assignments[site.domain] === id).length;
  return {
    profiles: policy.profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      relay: profile.relay ? { host: profile.relay.host, port: profile.relay.port, username: profile.relay.username } : null,
      sender: profile.sender,
      sites: count(profile.id),
    })),
    defaultProfileId: policy.defaultProfileId,
    sites: sites.map((site) => {
      const route = routes.get(site)!;
      return {
        domain: site.domain, user: site.user, type: site.type, phpVersion: site.phpVersion,
        profileId: profiles.get(policy.assignments[site.domain] ?? "")?.id ?? null,
        sender: route.profile ? route.profile.sender.replaceAll("{site}", route.rule.site) : null,
        blocked: route.blocked && `${route.blocked.owner} sends as ${route.blocked.as} ${route.blocked.profile === null ? "straight from this server" : `through ${route.blocked.profile}`}`,
        bypass: route.profile !== null && poolSetsSendmail(paths, site) !== null,
        grants: policy.grants[site.domain] ?? [],
        fromName: policy.names[site.domain] ?? "",
      };
    }),
    skipped: skipped.map(({ domain, reason }) => ({ domain, reason })),
    zones: knownZones(paths),
    server: policy.server ? { domain: domainOf(policy.server.address), profileId: policy.server.profileId } : null,
  };
}

interface ProfileRequest {
  id: string | null;
  name: string;
  relay: (Omit<SmtpRelay, "password"> & { password: string }) | null;
  sender: string;
}

function profileRequest(body: Record<string, unknown>): ProfileRequest {
  let relay: ProfileRequest["relay"] = null;
  if (body.relay != null) {
    const raw = body.relay as Record<string, unknown>;
    if (typeof raw !== "object" || Array.isArray(raw)) failAction("relay must be an object");
    const password = raw.password ?? "";
    if (typeof password !== "string") failAction("SMTP password is invalid");
    // Validated with a placeholder so a blank password can keep the saved one.
    const checked = parseRelay({ ...raw, password: password || "unchanged" });
    relay = { host: checked.host, port: checked.port, username: checked.username, password };
  }
  return {
    id: body.id == null ? null : parseProfileId(body.id),
    name: oneLine(body.name, "a profile name", NAME_MAX, true),
    relay,
    sender: parseSenderTemplate(body.sender ?? DEFAULT_SENDER),
  };
}

function saveProfile(policy: SmtpPolicy, request: ProfileRequest): SmtpPolicy {
  if (request.id === DONT_SEND.id) failAction("Don't send is built in and cannot be changed");
  if (!request.relay) failAction("a profile needs an SMTP server");
  const next = structuredClone(policy);
  const clash = next.profiles.find((profile) => profile.id !== request.id && profile.name.toLowerCase() === request.name.toLowerCase());
  if (clash) failAction(`a profile called '${clash.name}' already exists`);
  let profile: SmtpProfile;
  if (request.id === null) {
    const id = nameSlug(request.name, "a profile name");
    if (next.profiles.some((candidate) => candidate.id === id)) failAction(`a profile called '${request.name}' already exists`);
    profile = { id, name: request.name, relay: null, sender: request.sender };
    next.profiles.push(profile);
  } else {
    profile = findProfile(next, request.id);
  }
  const saved = profile.relay;
  // A saved password goes only to the server and account it was saved for.
  const keeps = saved && request.relay && saved.host === request.relay.host && saved.username === request.relay.username;
  if (request.relay && !request.relay.password && saved && !keeps) failAction("enter the password again: the hostname or username changed");
  profile.name = request.name;
  profile.sender = request.sender;
  profile.relay = request.relay
    ? parseRelay({ ...request.relay, password: request.relay.password || (keeps ? saved.password : "") })
    : null;
  return next;
}

function assignRequest(body: Record<string, unknown>): { domains: string[]; profileId: string | null } {
  if (!Array.isArray(body.domains) || body.domains.length === 0) failAction("no sites were named");
  if (body.domains.length > MAX_ASSIGN) failAction("too many sites were named at once");
  return {
    domains: [...new Set(body.domains.map(smtpDomain))],
    profileId: body.profileId == null ? null : parseProfileId(body.profileId),
  };
}

function sendTest(paths: SmtpPaths, policy: SmtpPolicy, sites: SmtpSiteRow[], body: Record<string, unknown>, run: Run,
  waitMs: number): SmtpTestResult {
  const site = requireSite(sites, smtpDomain(body.domain));
  const route = routesFor(policy, sites).find((candidate) => candidate.site === site)!;
  if (route.blocked) failAction(`${site.domain} is not relayed: ${blockReason(route)}`);
  if (!route.profile) failAction(`${site.domain} is in no profile, so its mail is not relayed`);
  const recipient = smtpAddress(body.recipient);
  const php = site.phpVersion !== null;
  const requested = body.from ? smtpAddress(body.from)
    : php ? `wordpress@${route.rule.site}` : senderFor(route.rule.sender, route.rule.site);
  const path = php ? "PHP's mail()" : "sendmail";
  const pool = poolSetsSendmail(paths, site);
  if (pool) failAction(`${site.domain}'s PHP-FPM pool sets its own sendmail_path, so its web requests bypass the relay; remove it from ${pool}`);
  const subject = `CloudPanel SMTP relay test for ${site.domain}`;
  const text = `This message was sent as ${site.user} through ${path} and the ${route.profile.name} profile.\n`;
  const messageId = `clp-addons-test.${crypto.randomUUID()}@${route.rule.site}`;
  const message = Buffer.from(`To: ${recipient}\nFrom: ${requested}\nSubject: ${subject}\nMessage-ID: <${messageId}>\n\n${text}`);
  // Plain sendmail keeps the From the app wrote; Postfix maps only the envelope.
  let sender = requested;
  let replyTo: string | null = null;
  if (php) {
    const prepared = prepareSubmission(message, route.rule);
    sender = prepared.sender;
    replyTo = Buffer.from(prepared.message).toString("utf8").match(/^Reply-To: (.+)$/m)?.[1] ?? null;
  }
  // PHP itself, so the test also shows its sendmail_path reaches the wrapper.
  const command = php
    ? [join(paths.phpBinDir, `php${site.phpVersion}`), "-r",
      'exit(mail($argv[1], $argv[2], $argv[3], "From: " . $argv[4] . "\\r\\nMessage-ID: <" . $argv[5] . ">") ? 0 : 1);', "--",
      recipient, subject, text, requested, messageId]
    : [SENDMAIL, "-t", "-i"];
  const since = Date.now();
  const submit = Bun.spawnSync([paths.runuser, "-u", site.user, "--", ...command], {
    stdin: php ? "ignore" : message, stdout: "pipe", stderr: "pipe", maxBuffer: 64 * 1024, timeout: 30_000,
  });
  if (!submit.success) {
    const detail = Buffer.from(submit.stderr).toString("utf8").trim().replace(/^\[smtp\] /, "");
    failAction(`${site.domain}'s ${path} did not queue the test: ${detail || "submission failed"}`);
  }
  const discarded = route.profile.relay === null;
  return {
    queued: true, discarded, requested, sender, replyTo, recipient,
    delivery: discarded ? null : awaitMailVerdict(run, messageId, since, waitMs),
  };
}

/**
 * New sites join the default profile, and sites CloudPanel no longer has drop
 * out. With `repair`, an unchanged policy is applied again to undo drift;
 * one that is not the `saved` one, as it took over staging copies, is always written.
 */
function reconcile(paths: SmtpPaths, policy: SmtpPolicy, { sites, skipped }: SiteSet, run: Run, repair: boolean, saved: SmtpPolicy): { repaired: number; joined: number } {
  let next = structuredClone(policy);
  const live = new Set([...sites, ...skipped].map((site) => site.domain));
  for (const domain of Object.keys(next.assignments)) if (!live.has(domain)) delete next.assignments[domain];
  for (const domain of Object.keys(next.grants)) if (!live.has(domain)) delete next.grants[domain];
  for (const domain of Object.keys(next.names)) if (!live.has(domain)) delete next.names[domain];
  const known = new Set(policy.knownSiteIds);
  let joined = 0;
  for (const site of sites) {
    if (known.has(site.id) || next.defaultProfileId === null || next.assignments[site.domain]) continue;
    const candidate = structuredClone(next);
    candidate.assignments[site.domain] = next.defaultProfileId;
    // A new site whose senders another profile already uses, or whose From the profile cannot form, stays out.
    let blocks: string | null;
    try {
      blocks = newBlock(next, candidate, sites);
    } catch (error) {
      if (!(error instanceof ActionFailure)) throw error;
      continue;
    }
    if (blocks) continue;
    next = candidate;
    joined++;
  }
  // A site skipped for now keeps the choice already made for it once it is back.
  next.knownSiteIds = [...sites, ...skipped.filter((site) => known.has(site.id))].map((site) => site.id);
  // Only drift on an unchanged policy counts as repaired; a new site joining is reported as such.
  if (policy !== saved || JSON.stringify(stablePolicy(next)) !== JSON.stringify(stablePolicy(policy)) || policyFileStale(paths, policy)) {
    commit(paths, policy, next, sites, run, saved);
    return { repaired: 0, joined };
  }
  return { repaired: repair ? applyConfiguration(paths, next, sites, run) : 0, joined };
}

function inputBody(options: SmtpActionOptions): Promise<Record<string, unknown>> {
  return readJsonRequest(options.input, 256 * 1024);
}

export async function executeSmtpAction(argv: string[], options: SmtpActionOptions = {}): Promise<unknown> {
  if ((options.processUid ?? process.getuid?.()) !== 0) failAction("SMTP actions must run as root");
  const verb = argv[0] as SmtpVerb | undefined;
  if (argv.length !== 1 || !verb || !VERBS.includes(verb)) failAction(`usage: clp-addons action smtp {${VERBS.join("|")}}`);
  const paths = { ...DEFAULT_SMTP_PATHS, ...options.paths };
  const run = options.run ?? runCommand;
  const body = BODY_VERBS.includes(verb) ? await inputBody(options) : {};
  // Request data is checked before the lock; anything that depends on the
  // current policy or sites is checked under it.
  const profile = verb === "save-profile" ? profileRequest(body) : null;
  const assignment = verb === "assign" ? assignRequest(body) : null;
  if (verb === "save-grants" && body.domains === undefined && body.fromName === undefined) failAction("give the domains, a From name, or both");
  const grants = verb === "save-grants" ? { domain: smtpDomain(body.domain), domains: body.domains === undefined ? null : parseGrants(body.domains), name: body.fromName === undefined ? null : fromName(body.fromName) } : null;
  const target = verb === "delete-profile" ? parseProfileId(body.id)
    : verb === "set-default" ? (body.profileId == null ? null : parseProfileId(body.profileId)) : null;
  if (verb === "test") { smtpDomain(body.domain); smtpAddress(body.recipient); if (body.from) smtpAddress(body.from); }
  return withFileLock(paths.lockFile, 30, "SMTP configuration is busy", async () => {
    if (verb === "deactivate") {
      // First, so a copy's mail is held at every moment.
      handBackCopies(paths, options.sites, run);
      withdrawAll(paths, run);
      return reply.result("deactivate", { deactivated: true });
    }
    const saved = readPolicy(paths);
    const siteSet = panelSites(paths, options.sites);
    const { sites } = siteSet;
    const copies = readCopyHolds(holdStore(paths, run));
    const policy = withRefusedCopies(saved, copies, sites);
    if (verb === "list") return reply.result("list", stateOf(paths, policy, siteSet));
    if (verb === "test") return reply.result("test", sendTest(paths, policy, sites, body, run, options.deliveryWaitMs ?? DELIVERY_WAIT_MS));
    if (verb === "reconcile" || verb === "sync-sites") {
      const result = reconcile(paths, policy, siteSet, run, verb === "reconcile", saved);
      takeOverCopies(paths, copies, sites, run, policy);
      return reply.result(verb, result);
    }
    let next = structuredClone(policy);
    if (profile) {
      next = saveProfile(policy, profile);
      // Another account could swallow the emails that tell of a takeover.
      const relayOf = ({ profiles }: SmtpPolicy) => JSON.stringify(profiles.find((candidate) => candidate.id === policy.server?.profileId)?.relay ?? null);
      const refusal = relayOf(next) === relayOf(policy) ? null : stepUpHeld();
      if (refusal) throw refusal;
    }
    if (verb === "delete-profile") {
      findProfile(next, target!);
      if (target === DONT_SEND.id) failAction("Don't send is built in and cannot be deleted");
      if (target === next.server?.profileId) failAction("System Tweaks sends its account emails through this profile; choose another one there first");
      next.profiles = next.profiles.filter((candidate) => candidate.id !== target);
      for (const [domain, id] of Object.entries(next.assignments)) if (id === target) delete next.assignments[domain];
      if (next.defaultProfileId === target) next.defaultProfileId = null;
    }
    if (assignment) {
      const chosen = assignment.domains.map((domain) => requireSite(sites, domain));
      if (assignment.profileId) findProfile(next, assignment.profileId);
      for (const site of chosen) {
        if (assignment.profileId) next.assignments[site.domain] = assignment.profileId;
        else delete next.assignments[site.domain];
        // Choosing a site's profile, or none, is a decision the default for new sites must not undo.
        next.knownSiteIds.push(site.id);
      }
    }
    if (verb === "set-default") {
      if (target) findProfile(next, target);
      next.defaultProfileId = target;
      // The sites that exist now are not new sites, so a default never reaches back over them.
      if (target) next.knownSiteIds = [...sites, ...siteSet.skipped].map((site) => site.id);
    }
    if (grants) {
      requireSite(sites, grants.domain);
      if (grants.domains !== null) next.grants[grants.domain] = grants.domains;
      if (grants.name !== null) next.names[grants.domain] = grants.name;
    }
    commit(paths, policy, next, sites, run, saved);
    takeOverCopies(paths, copies, sites, run, policy, assignment?.domains);
    return reply.result(verb, stateOf(paths, stablePolicy(next), siteSet));
  });
}

export type ServerSenderOptions = Pick<SmtpActionOptions, "paths" | "run" | "sites"> & {
  /** Whether SMTP Relay is on; off, the choice is only kept. */
  enabled?: boolean;
};

const smtpEnabled = (options: ServerSenderOptions) => options.enabled ?? existsSync(addonConfigFile("smtp"));

/** The profiles the server's own mail can go through, none while SMTP Relay is off, and the one it has. */
export function serverSenderState(options: ServerSenderOptions = {}): { enabled: boolean; profiles: { id: string; name: string }[]; server: ServerSender | null } {
  const policy = readPolicy({ ...DEFAULT_SMTP_PATHS, ...options.paths });
  const enabled = smtpEnabled(options);
  return {
    enabled, server: policy.server ?? null,
    profiles: enabled ? policy.profiles.filter((profile) => profile.relay).map(({ id, name }) => ({ id, name })) : [],
  };
}

/** Makes `server` the address root's own mail is sent as, or with null forgets it. */
export async function setServerSender(server: ServerSender | null, options: ServerSenderOptions = {}): Promise<void> {
  const paths = { ...DEFAULT_SMTP_PATHS, ...options.paths };
  const run = options.run ?? runCommand;
  await withFileLock(paths.lockFile, 30, "SMTP configuration is busy", async () => {
    const saved = readPolicy(paths);
    if (JSON.stringify(saved.server ?? null) === JSON.stringify(server)) return;
    if (server && server.profileId !== null && !findProfile(saved, server.profileId).relay) failAction("choose a profile that sends mail");
    const change = ({ server: _, ...policy }: SmtpPolicy): SmtpPolicy => server ? { ...policy, server } : policy;
    if (!smtpEnabled(options)) return writePolicy(paths, change(saved));
    const { sites } = panelSites(paths, options.sites);
    const copies = readCopyHolds(holdStore(paths, run));
    const policy = withRefusedCopies(saved, copies, sites);
    const blocked = server?.profileId === null ? newBlock(policy, change(policy), sites) : null;
    if (blocked) failAction(`${blocked}: choose the profile that site uses, or another From address`);
    commit(paths, policy, change(policy), sites, run, saved);
    takeOverCopies(paths, copies, sites, run, policy);
  });
}

/** Whether switching SMTP Relay off would move account emails to another way out; a policy it cannot read counts as yes. */
export function carriesServerMail(options: ServerSenderOptions = {}): boolean {
  if (!smtpEnabled(options)) return false;
  try { return (serverSenderState(options).server?.profileId ?? null) !== null; } catch { return true; }
}

export async function runSmtpAction(argv: string[], options: SmtpActionOptions = {}): Promise<number> {
  return replyToAction("smtp", options.emitReply !== false, () => executeSmtpAction(argv, options));
}

/** Called by disable after the addon is no longer available to the UI. */
export function deactivateSmtp(): void {
  const result = runCommand(CLI_BIN, ["action", "smtp", "deactivate"]);
  if (!result.ok) failAction(`SMTP could not be deactivated: ${commandError(result)}`);
}

/** Called by enable, since disable withdrew the policy it kept; the repair timer retries a failure. */
export function activateSmtp(): void {
  const result = runCommand(CLI_BIN, ["action", "smtp", "reconcile"]);
  if (!result.ok) log.warn(`SMTP Relay could not reapply its profiles yet: ${commandError(result)}`);
}
