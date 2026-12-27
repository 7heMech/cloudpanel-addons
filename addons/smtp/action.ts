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
import { addonConfigFile, addonStateDir, CLI_BIN, PANEL_DB } from "../../lib/paths";
import { compareAscii } from "../../lib/compare";
import { SMTP_VERBS, type SmtpVerbResults } from "./verbs";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { ActionFailure, createVerbEmitter, failAction, readJsonRequest, replyToAction } from "../../lib/action";
import { errorMessage } from "../../lib/errors";
import { HOSTNAME_RE, nameSlug, oneLine } from "../../lib/validate";
import { runCommand, type CommandResult } from "../../lib/command";
import { withRecoveryFailures } from "../../lib/nginx-transaction";
import { withFileLock } from "../../lib/file-lock";
import { withPanelDb, withoutStandIns } from "../../lib/panel-db";
import { log } from "../../lib/log";
import { writeFileAtomic } from "../../lib/atomic-write";
import { MAIL_HOLDS_FILE, MAIL_LOCK_FILE, readCopyHolds, writeCopyHolds, type CopyHold, type MailHoldStore } from "../../lib/mail-hold";
import { isTrustedFile } from "../../lib/trusted-file";
import { readUnixAccounts, siteAccountProblem, splitSharedUids, TRUSTED_LOGINS } from "../../lib/site-accounts";
import {
  DEFAULT_SENDER, envelopeGrants, FALLBACK_LOCAL, parseRelay, parseSenderTemplate, senderFor, siteName, smtpAddress, smtpDomain,
  submissionRule, type SmtpProfile, type SmtpRelay, type SmtpRewriteRule, type SmtpSubmissionRule,
} from "./config";
import { checkSmtpLogin } from "./login-check";
import {
  apiLogin, hasSmtpPlugin, importedSender, inParallel, readSmtpPlugins, SMTP_PLUGINS, turnOffPlugin, type PluginAccount, type PluginReading,
} from "./plugins";
import { isWordPress, siteRoot, type WpOptions, type WpSite } from "../../lib/wp-cli";
import { prepareSubmission, RULE_DIR, rulePathFor, SENDMAIL } from "./submit";

type SmtpVerb = keyof typeof SMTP_VERBS;
const VERBS = Object.keys(SMTP_VERBS) as SmtpVerb[];
const BODY_VERBS: SmtpVerb[] = ["save-profile", "delete-profile", "assign", "set-default", "save-grants", "test", "import-plugins"];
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
const MAX_PROFILES = 200;
const NAME_MAX = 40;
const FROM_NAME_MAX = 100;
const MAX_GRANTS = 30;
const MAX_ASSIGN = 2_000;
/** The page waits for these, and a proxy in front of the panel gives up after 100 seconds. */
const FIND_PLUGINS_MS = 45_000;
/**
 * An import's: reading the plugins, then signing in, each until this long after
 * its start. Turning them off ends this long after it took the lock, and killing
 * a WordPress that hangs takes 5 more, within the 30 others wait for that lock.
 */
const IMPORT_READ_MS = 30_000;
const IMPORT_SIGN_IN_MS = 50_000;
const TURN_OFF_PLUGINS_MS = 20_000;
const WORDPRESS_AT_ONCE = 8;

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
}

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
}
interface SmtpDelivery {
  /** What Postfix's first attempt did, or `queued` when it had not tried within the wait. */
  state: "sent" | "deferred" | "bounced" | "queued";
  detail: string;
}
export interface SmtpTestResult {
  queued: true;
  discarded: boolean;
  requested: string;
  sender: string;
  replyTo: string | null;
  recipient: string;
  /** Null for a discarded test, which is never delivered. */
  delivery: SmtpDelivery | null;
}

/** A WordPress site with an active SMTP plugin, and what importing it would do. Never holds the password. */
export interface SmtpPluginSite {
  domain: string;
  /** Empty when WordPress could not be asked. */
  plugin: string;
  /** The account a profile is made from, or null when the site keeps the one it is in. */
  account: { host: string; /** Empty for an API key: a provider's username can be the key itself. */ username: string } | null;
  /** The address the plugin sends from. */
  from: string;
  /** The relay profile the site is already in: only the plugin is turned off then. */
  profile: string | null;
  note: string;
  /** Why it cannot be imported. */
  problem: string | null;
}
export interface SmtpImportResult {
  state: SmtpState;
  sites: { domain: string; error: string | null }[];
}

export interface SmtpPaths {
  panelDb: string;
  passwd: string;
  phpRoot: string;
  fpmBinDir: string;
  phpBinDir: string;
  /** There while the addon is enabled. */
  configFile: string;
  stateFile: string;
  originalFile: string;
  lockFile: string;
  /** The staging copies Stager holds the mail of. */
  holdsFile: string;
  ruleDir: string;
  postfixDir: string;
  sendmailLink: string;
  runuser: string;
  rootUid: number;
}
export interface SmtpActionOptions extends Pick<WpOptions, "runWpCommand"> {
  paths?: Partial<SmtpPaths>;
  input?: string;
  emitReply?: boolean;
  run?: (command: string, args: string[]) => CommandResult;
  processUid?: number;
  /** Test fixtures may provide sites without a CloudPanel database. */
  sites?: SmtpSiteRow[];
  /** And where their WordPress is. */
  wordpress?: WpSite[];
  checkLogin?: (relay: SmtpRelay) => Promise<void>;
  deliveryWaitMs?: number;
}
export const DEFAULT_SMTP_PATHS: SmtpPaths = {
  panelDb: PANEL_DB,
  passwd: "/etc/passwd",
  phpRoot: "/etc/php",
  fpmBinDir: "/usr/sbin",
  phpBinDir: "/usr/bin",
  configFile: addonConfigFile("smtp"),
  stateFile: `${addonStateDir("smtp")}/config.json`,
  originalFile: `${addonStateDir("smtp")}/postfix-original.json`,
  lockFile: MAIL_LOCK_FILE,
  holdsFile: MAIL_HOLDS_FILE,
  ruleDir: RULE_DIR,
  postfixDir: "/etc/postfix",
  sendmailLink: "/usr/local/bin/sendmail",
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
    // Postmark's username is its token, so it is a password too.
    return readPolicy({ ...DEFAULT_SMTP_PATHS, stateFile, rootUid }).profiles
      .flatMap((profile) => profile.relay && profile.relay.username !== profile.relay.password ? [{ profile: profile.name, host: profile.relay.host, username: profile.relay.username }] : []);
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
  blocked: { as: string; owner: string; profile: string } | null;
}

const domainOf = (pattern: string): string => pattern.slice(pattern.lastIndexOf("@") + 1);
const blockReason = ({ site, blocked }: Route): string =>
  `${site.domain} can send as ${blocked!.as}, which ${blocked!.owner} sends through the ${blocked!.profile} profile`;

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
  for (const route of [...routes.filter((route) => route.profile), ...routes.filter((route) => !route.profile)]) {
    for (const pattern of route.envelopes) {
      const clash = (claims.get(domainOf(pattern)) ?? []).find(([claimed, owner]) => owner.profile!.id !== route.profile?.id &&
        (claimed === pattern || claimed.startsWith("@") || pattern.startsWith("@")));
      if (!clash) continue;
      route.blocked = { as: pattern.replace(/^@/, ""), owner: clash[1].site.domain, profile: clash[1].profile!.name };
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

function postfixMaps(routes: Route[], origin: string): Record<ManagedMap, string> {
  const claimed = new Map<string, SmtpProfile>();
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
function applyPostfix(paths: SmtpPaths, routes: Route[], run: Run): number {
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
  const maps = postfixMaps(routes, mailOrigin(run));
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
  if (!routes.some((route) => route.profile)) {
    withdrawAll(paths, run);
    return 0;
  }
  return applyPostfix(paths, routes, run) + syncRuleFiles(paths, routes) + syncPhpIni(paths, true, run) + syncSendmailLink(paths, true);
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
        blocked: route.blocked && `${route.blocked.owner} sends as ${route.blocked.as} through ${route.blocked.profile}`,
        bypass: route.profile !== null && poolSetsSendmail(paths, site) !== null,
        grants: policy.grants[site.domain] ?? [],
        fromName: policy.names[site.domain] ?? "",
      };
    }),
    skipped: skipped.map(({ domain, reason }) => ({ domain, reason })),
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
    if (next.profiles.length >= MAX_PROFILES) failAction(`a server can hold at most ${MAX_PROFILES} profiles`);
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

function namedDomains(body: Record<string, unknown>): string[] {
  if (!Array.isArray(body.domains) || body.domains.length === 0) failAction("no sites were named");
  if (body.domains.length > MAX_ASSIGN) failAction("too many sites were named at once");
  return [...new Set(body.domains.map(smtpDomain))];
}

function assignRequest(body: Record<string, unknown>): { domains: string[]; profileId: string | null } {
  return {
    domains: namedDomains(body),
    profileId: body.profileId == null ? null : parseProfileId(body.profileId),
  };
}

/**
 * Postfix's verdict on one message, found by its Message-ID in the mail log:
 * the first delivery attempt's status, or `queued` if none came within `waitMs`.
 */
function awaitDelivery(run: Run, messageId: string, since: number, waitMs: number): SmtpDelivery {
  const deadline = Date.now() + waitMs;
  const tagged = new RegExp(`: ([0-9A-Za-z]+): message-id=<${messageId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>`);
  let queueId: string | null = null;
  for (;;) {
    const log = run("journalctl", ["--since", `@${Math.floor(since / 1000) - 1}`, "--no-pager", "-q", "-o", "short", "SYSLOG_FACILITY=2"]);
    const lines = log.ok ? log.stdout.split("\n") : [];
    queueId ??= lines.map((line) => line.match(tagged)?.[1]).find(Boolean) ?? null;
    if (queueId) {
      const status = new RegExp(`: ${queueId}: to=<[^>]*>.*, status=(sent|deferred|bounced|expired) \\((.*)\\)\\s*$`);
      const found = lines.map((line) => line.match(status)).filter(Boolean).at(0);
      if (found) return { state: found[1] === "expired" ? "bounced" : found[1] as SmtpDelivery["state"], detail: found[2]! };
    }
    if (Date.now() >= deadline) return { state: "queued", detail: "" };
    Bun.sleepSync(500);
  }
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
    delivery: discarded ? null : awaitDelivery(run, messageId, since, waitMs),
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

/** The saved policy, the panel's sites, and the policy as it stands for them now. */
function currentPolicy(paths: SmtpPaths, options: SmtpActionOptions, run: Run) {
  const saved = readPolicy(paths);
  const siteSet = panelSites(paths, options.sites);
  const copies = readCopyHolds(holdStore(paths, run));
  return { saved, siteSet, copies, policy: withRefusedCopies(saved, copies, siteSet.sites) };
}

// ---------------------------------------------------------------------------
// Import from WordPress plugins: the account a site's SMTP plugin holds becomes
// its profile, and the plugin is turned off
// ---------------------------------------------------------------------------

const DISCARDED = "Its mail is discarded. Change that under Mail first.";
const HELD_COPY = "It is a staging copy whose mail is held. Change that under Mail first.";
const OWN_SENDMAIL = "Its PHP-FPM pool sets its own sendmail_path.";

interface PluginImport {
  view: SmtpPluginSite;
  wp: WpSite;
  folder: string;
  relay: SmtpRelay | null;
  sender: string;
  name: string;
}

/** The PHP sites whose files hold a WordPress and one of the plugins. */
function pluginSites(paths: SmtpPaths, sites: SmtpSiteRow[], fixture?: WpSite[]): WpSite[] {
  const php = new Map(sites.filter((site) => site.phpVersion !== null).map((site) => [site.domain, site]));
  if (fixture) return fixture.filter((site) => php.has(site.domain));
  const accounts = readUnixAccounts(paths.passwd);
  const roots = withPanelDb(paths.panelDb, (db) => new Map(db.query<{ domain_name: string; root_directory: string | null }, []>(
    "SELECT domain_name, root_directory FROM site",
  ).all().map((row) => [String(row.domain_name).toLowerCase(), row.root_directory])));
  return [...php.values()].flatMap(({ domain, user, phpVersion }) => {
    const home = accounts.get(user)?.home ?? "";
    const root = home.startsWith("/") ? siteRoot(home, domain, roots.get(domain) ?? null) : null;
    return root && isWordPress(root) && hasSmtpPlugin(root) ? [{ domain, user, root, home, phpVersion: phpVersion! }] : [];
  });
}

/** The relay a plugin's account makes. Throws what the relay cannot use about it. */
function pluginRelay(plugin: PluginAccount): SmtpRelay {
  if (!plugin.auth || !plugin.user) throw new Error("it signs in without a login, and the relay needs one");
  if (!plugin.pass) throw new Error("its password cannot be read");
  const host = plugin.host.replace(/^(?:ssl|tls):\/\//i, "");
  // Google shows an app password in groups and takes it with or without the spaces.
  const password = /^smtp\.g(?:oogle)?mail\.com$/i.test(host) ? plugin.pass.replace(/\s/g, "") : plugin.pass;
  if (!HOSTNAME_RE.test(host.toLowerCase())) throw new Error(`its server ${host || "(none)"} is not a full hostname`);
  return parseRelay({ host, port: plugin.port === 465 ? 587 : plugin.port, username: plugin.user, password });
}

function pluginImport(wp: WpSite, reading: PluginReading, route: Route, policy: SmtpPolicy, held: boolean, paths: SmtpPaths): PluginImport | null {
  const [plugin, second] = reading.plugins;
  if (!plugin && !reading.multisite) return null;
  const title = plugin ? SMTP_PLUGINS[plugin.folder]! : "";
  const assigned = policy.profiles.find((profile) => profile.id === policy.assignments[wp.domain]);
  const kept = assigned?.relay ? assigned.name : null;
  const notes: string[] = [];
  let relay: SmtpRelay | null = null;
  let problem: string | null = null;
  const smtp = plugin?.mailer === "smtp";
  const sender = importedSender(plugin?.from ?? null, route.rule.site);
  if (!plugin) problem = "It is a WordPress network. Set it up by hand.";
  else if (second) problem = `${title} and ${SMTP_PLUGINS[second.folder]} are both active. Turn one off in WordPress first.`;
  else if (plugin.muted) problem = `${title} is set not to send mail.`;
  else if (assigned && !assigned.relay) problem = DISCARDED;
  else if (held) problem = HELD_COPY;
  else if (route.blocked) problem = `Blocked: ${blockReason(route)}.`;
  else if (poolSetsSendmail(paths, route.site)) problem = OWN_SENDMAIL;
  else if (!kept) {
    try {
      try { parseSenderTemplate(sender); } catch { throw new Error("its From address is too long"); }
      relay = smtp ? pluginRelay(plugin) : apiLogin(plugin);
      if (!relay) problem = `${title} sends through ${plugin.mailer || "no mailer"}, not SMTP. Choose a profile under Mail; importing then only turns the plugin off.`;
      else if (!smtp) notes.push("Its API key becomes the SMTP login.");
      else if (plugin.port === 465) notes.push("Port 465 becomes 587.");
      // Amazon signs in a key that may not send, and refuses its mail.
      if (relay?.host.endsWith(".amazonaws.com") && !smtp) notes.push("Send a test after: Amazon checks the key's permission only then.");
      if (plugin.connections > 1) notes.push(`Only the default of its ${plugin.connections} connections.`);
    } catch (error) {
      problem = `Its account cannot be used: ${errorMessage(error)}.`;
    }
  }
  return {
    wp, relay, folder: plugin?.folder ?? "", sender,
    name: plugin && plugin.name !== "WordPress" ? plugin.name : "",
    view: {
      domain: wp.domain, plugin: title, account: relay && { host: relay.host, username: smtp ? relay.username : "" },
      from: plugin?.from ?? "", profile: kept, note: notes.join(" "), problem,
    },
  };
}

/** Every site with an active SMTP plugin, or those of `only`. A site WordPress cannot answer for is listed with why. */
async function pluginImports(paths: SmtpPaths, { policy, copies, siteSet: { sites } }: ReturnType<typeof currentPolicy>, options: SmtpActionOptions, budgetMs = FIND_PLUGINS_MS, only?: string[]): Promise<PluginImport[]> {
  const candidates = pluginSites(paths, sites, options.wordpress).filter((site) => !only || only.includes(site.domain));
  const run = { runuser: paths.runuser, deadline: Date.now() + budgetMs, runWpCommand: options.runWpCommand };
  const readings = await inParallel(candidates, WORDPRESS_AT_ONCE, (site) => readSmtpPlugins(run, site));
  const routes = new Map(routesFor(policy, sites).map((route) => [route.site.domain, route]));
  const held = new Set(refusedSites(copies, sites).map((site) => site.domain));
  return candidates.flatMap((wp, index): PluginImport[] => {
    const reading = readings[index]!;
    if (reading.ok) {
      const found = pluginImport(wp, reading.value, routes.get(wp.domain)!, policy, held.has(wp.domain), paths);
      return found ? [found] : [];
    }
    return [{
      wp, folder: "", relay: null, sender: "", name: "",
      view: { domain: wp.domain, plugin: "", account: null, from: "", profile: null, note: "", problem: `WordPress could not be asked: ${reading.error}.` },
    }];
  });
}

/** The profile with exactly this account and From, or a new one. Knowing the password is what lets a site into an existing profile. */
function importedProfile(policy: SmtpPolicy, relay: SmtpRelay, sender: string): string {
  const same = policy.profiles.find((profile) => profile.sender === sender && profile.relay?.host === relay.host &&
    profile.relay.port === relay.port && profile.relay.username === relay.username && profile.relay.password === relay.password);
  if (same) return same.id;
  if (policy.profiles.length >= MAX_PROFILES) failAction(`a server can hold at most ${MAX_PROFILES} profiles`);
  const named = relay.username.slice(0, NAME_MAX);
  // A profile's name needs a plain letter or digit, which an address in another script may lack.
  const base = named.includes("@") && /[a-z0-9]/i.test(named) ? named : relay.host.slice(0, NAME_MAX);
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base.slice(0, NAME_MAX - 4)} ${n}`;
    const id = nameSlug(name, "a profile name");
    if (policy.profiles.some((profile) => profile.id === id || profile.name.toLowerCase() === name.toLowerCase())) continue;
    policy.profiles.push({ id, name, relay, sender: parseSenderTemplate(sender) });
    return id;
  }
}

/**
 * Moves sites from their SMTP plugin to a relay profile. Each account is
 * signed in to first, the relay is in place before a plugin is turned off and
 * cannot be changed until it is, and one site's problem leaves the others alone.
 */
async function importPlugins(paths: SmtpPaths, domains: string[], options: SmtpActionOptions, run: Run): Promise<SmtpImportResult> {
  const errors = new Map<string, string>();
  const signInUntil = Date.now() + IMPORT_SIGN_IN_MS;
  const first = currentPolicy(paths, options, run);
  const applied = existsSync(paths.originalFile);
  const imports = await pluginImports(paths, first, options, IMPORT_READ_MS, domains);
  for (const { view } of imports) if (view.problem) errors.set(view.domain, view.problem);
  for (const domain of domains) if (!imports.some(({ view }) => view.domain === domain)) errors.set(domain, "It has no active SMTP plugin.");
  const logins = new Map<string, Promise<void>>();
  const signIn = (relay: SmtpRelay): Promise<void> => {
    const key = JSON.stringify(relay);
    if (!logins.has(key)) logins.set(key, (options.checkLogin ?? ((account) => checkSmtpLogin(account, { deadline: signInUntil })))(relay));
    return logins.get(key)!;
  };
  const checked = imports.filter(({ relay, view }) => relay && !view.problem);
  (await inParallel(checked, WORDPRESS_AT_ONCE, ({ relay }) => signIn(relay!))).forEach((result, index) => {
    if (!result.ok) errors.set(checked[index]!.view.domain, `The relay could not sign in to ${result.error}.`);
  });
  await withFileLock(paths.lockFile, 30, "SMTP configuration is busy", async () => {
    const turnOffUntil = Date.now() + TURN_OFF_PLUGINS_MS;
    // Disabling withdraws everything first and removes the config file after, so either one gone says it.
    if (!existsSync(paths.configFile) || (applied && !existsSync(paths.originalFile))) failAction("SMTP Relay was turned off meanwhile, so nothing was imported");
    const { saved, siteSet: { sites }, copies, policy } = currentPolicy(paths, options, run);
    const held = new Set(refusedSites(copies, sites).map((site) => site.domain));
    const roots = new Map(pluginSites(paths, sites.filter((site) => domains.includes(site.domain)), options.wordpress).map((site) => [site.domain, site.root]));
    let next = structuredClone(policy);
    const moved = imports.filter(({ wp, view: { domain }, relay, sender, name }) => {
      if (errors.has(domain)) return false;
      const candidate = structuredClone(next);
      try {
        const site = requireSite(sites, domain);
        const read = first.siteSet.sites.find((known) => known.domain === domain);
        if (read?.id !== site.id || read.user !== site.user) failAction("CloudPanel replaced this site meanwhile. Import it again.");
        if (roots.get(domain) !== wp.root) failAction("Its WordPress moved meanwhile. Import it again.");
        if (held.has(domain)) failAction(HELD_COPY);
        // What was read and signed in to holds only for the profile, or none, that the site was in then.
        if (candidate.assignments[domain] !== first.policy.assignments[domain]) failAction("Its profile changed meanwhile. Import it again.");
        if (poolSetsSendmail(paths, site)) failAction(OWN_SENDMAIL);
        if (relay) candidate.assignments[domain] = importedProfile(candidate, relay, sender);
        if (name && !candidate.names[domain]) candidate.names[domain] = name;
        candidate.knownSiteIds.push(site.id);
        const blocked = newBlock(next, candidate, sites);
        if (blocked) failAction(`${blocked}.`);
      } catch (error) {
        if (!(error instanceof ActionFailure)) throw error;
        errors.set(domain, errorMessage(error));
        return false;
      }
      next = candidate;
      return true;
    });
    if (!moved.length) return;
    commit(paths, policy, next, sites, run, saved);
    takeOverCopies(paths, copies, sites, run, policy);
    const wpRun = { runuser: paths.runuser, deadline: turnOffUntil, runWpCommand: options.runWpCommand };
    (await inParallel(moved, WORDPRESS_AT_ONCE, ({ wp, folder }) => turnOffPlugin(wpRun, wp, folder))).forEach((result, index) => {
      const { domain, plugin } = moved[index]!.view;
      if (!result.ok) errors.set(domain, `WordPress did not confirm that ${plugin} is off: ${result.error}. Check there; while it is on, it sends by itself instead of through the profile.`);
    });
  });
  const { policy, siteSet } = currentPolicy(paths, options, run);
  return { state: stateOf(paths, policy, siteSet), sites: domains.map((domain) => ({ domain, error: errors.get(domain) ?? null })) };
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
  const grants = verb === "save-grants" ? { domain: smtpDomain(body.domain), domains: parseGrants(body.domains ?? []), name: body.fromName === undefined ? null : fromName(body.fromName) } : null;
  if (verb === "find-plugins") {
    const imports = await pluginImports(paths, currentPolicy(paths, options, run), options);
    return reply.result(verb, { sites: imports.map(({ view }) => view) });
  }
  if (verb === "import-plugins") return reply.result(verb, await importPlugins(paths, namedDomains(body), options, run));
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
    const { saved, siteSet, copies, policy } = currentPolicy(paths, options, run);
    const { sites } = siteSet;
    if (verb === "list") return reply.result("list", stateOf(paths, policy, siteSet));
    if (verb === "test") return reply.result("test", sendTest(paths, policy, sites, body, run, options.deliveryWaitMs ?? DELIVERY_WAIT_MS));
    if (verb === "reconcile" || verb === "sync-sites") {
      const result = reconcile(paths, policy, siteSet, run, verb === "reconcile", saved);
      takeOverCopies(paths, copies, sites, run, policy);
      return reply.result(verb, result);
    }
    let next = structuredClone(policy);
    if (profile) next = saveProfile(policy, profile);
    if (verb === "delete-profile") {
      findProfile(next, target!);
      if (target === DONT_SEND.id) failAction("Don't send is built in and cannot be deleted");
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
      next.grants[grants.domain] = grants.domains;
      if (grants.name !== null) next.names[grants.domain] = grants.name;
    }
    commit(paths, policy, next, sites, run, saved);
    takeOverCopies(paths, copies, sites, run, policy, assignment?.domains);
    return reply.result(verb, stateOf(paths, stablePolicy(next), siteSet));
  });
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
