/**
 * The privileged half of WordPress Tools (stable identifier: wp-tools).
 *
 * This is the only addon that puts its own code inside a site, which is why it is
 * an addon rather than a switch on Panel Tweaks: an operator who wants a
 * filterable site list should not have to install the code that can put a file
 * inside a customer's WordPress. Enabling this is the decision, and
 * disabling it takes the file back out of every site. Installing CLP Varnish
 * Cache is a separate opt-in; that plugin is WordPress's to manage and stays.
 *
 * Everything it writes or deletes in a site it does as the site's own user,
 * through `runuser`, into paths built from the account's home directory, and
 * WP-CLI runs the same way. Root never writes there itself: the site's user
 * controls every name under its root, so a symlink there would aim a root write
 * or `rm -rf` anywhere on the box. Requests carry a domain, fixed booleans and,
 * for a sign-in, the checked panel user and browser address -- no paths. The one
 * file content is a plugin zip chosen for a new site, which is staged in root's
 * own storage under an id root picks and handed to the site's user on stdin.
 */
import { LOCK_DIR, addonConfigFile, addonStateDir, CLI_BIN, NGINX_CERTIFICATES_DIR, PANEL_DB, DISTRO_NGINX_SITES_DIR } from "../../lib/paths";
import { openPanelDatabase } from "../../lib/panel-db";
import { PANEL_USER_NAME_RE, panelUserOwnsSite, panelUserRole } from "../../lib/panel-users";
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { normalizeMappedIpv4 } from "../../lib/ip-address";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { REPLIED, replyToAction, emitActionOk, failAction, parseJsonRequest } from "../../lib/action";
import { errorMessage } from "../../lib/errors";
import { validateDomain } from "../../lib/panel-identity";
import { withFileLock, withFileLockSync } from "../../lib/file-lock";
import { type CommandResult } from "../../lib/command";
import {
  isActiveJobState, jobDir, jobGet, jobIdArgument, jobSet, listJobIds, pruneJobs, readJobLog, validateJobId, watchJobRecord, type startJobUnit,
} from "../../lib/job-store";
import { readUnixAccounts, siteAccountProblem, splitSharedUids, type UnixAccount } from "../../lib/site-accounts";
import {
  DEFAULT_MAINTENANCE_ACTION_PATHS, addBypass, maintenanceBlocks, type MaintenanceActionPaths,
} from "../maintenance/action";
import {
  CLP_VARNISH_PLUGIN, pruneVarnishState, readVarnishState, saveVarnishState, syncVarnish,
  type VarnishRun, type VarnishSiteRecord, type VarnishOptions, type VarnishSyncResult, type WpVarnishState,
} from "./varnish";
import { DEFAULT_DOMAIN_LINK, readDomainLink, saveDomainLink, type WpDomainLink } from "./domain-link";
import {
  MAINWP_CHILD_PLUGIN, emptyMainwpState, mainwpAction, mainwpNeedsRepair, mainwpOwesSite, mainwpView, readMainwpState, syncMainwp, syncMainwpAll,
  type MainwpResult, type MainwpRun, type MainwpState,
} from "./mainwp";
import {
  JOB_BUDGET_MS, MAX_JOB_DOMAINS, WP_START_TASKS, activeWpJobs, newSiteJobs, policyOf, runWpJob, startWpJob, waitingNewSiteJobs, wpJobView,
  type WpJobs, type WpJobView,
} from "./jobs";
import {
  MAX_NEW_SITE_PLUGINS, UPLOAD_ID_RE, claimLink, claimUploads, discardUpload, parsePluginList, pruneUploads, releaseUploads, removeUploads,
  runNewSitePlugins, stageUploadPart, stagedUploads, type NewSiteLookup, type NewSiteOptions, type NewSitePlugin, type StagedUpload,
} from "./new-site-plugins";
import { DIRECTORY_SLUG_RE } from "./plugin-zip";
import { DEFAULT_NEW_SITE_ACCESS, isPasswordManager, readNewSiteAccess, saveNewSiteAccess, type WpNewSiteAccess } from "./new-site-access";
import { TWO_FACTOR_PLUGIN, TOTP_SECRET_RE, WP_ADMIN_USER_RE, totpSecret, twoFactorSetup, type TwoFactorPlan, type TwoFactorSetup } from "./two-factor";
import {
  accountDefault, adoptUploads, defaultPluginList, defaultZip, followServerZips, pruneDefaultZips, readPluginDefaults, savePluginDefaults,
  withAccountDefault, withKeptZips, type DefaultPlugin, type PluginDefaults,
} from "./new-site-defaults";
import {
  NEW_SITE_PENDING_MS, certificateStamp, noteSites, readNewSitesState, saveNewSitesState, wordpressInstalled,
  type NewSite, type NewSiteCheck, type NewSitesState,
} from "./new-sites";

import {
  GUARD_FILE, HOSTING_TOOLS_LOADER_PHP, LEGACY_GUARD, LEGACY_SIGN_IN, LEGACY_SIGN_IN_LOADER, LOADER_FILE, MODULE_DIR, SECRET_FILE, SIGN_IN_FILE,
} from "./hosting-tools";
import { basicAuthBlocks, basicAuthRewritable, withBasicAuthBypass, type reloadNginx } from "./basic-auth";
import { readWpCronState, saveWpCronState, syncWpCron, wpCronActive, type WpCronResult, type WpCronRun, type WpCronState } from "./wp-cron";
import { queueAddonPass } from "../../lib/job-store";
import { stdio } from "../../lib/stdio";

type WpToolsVerb =
  "sites" | "sign-in" | "site-kind" | "remove" | "sync" | "varnish-settings" | "varnish-install" | "varnish-sync" | "domain-link-settings"
  | "wp-cron-settings";
export type { WpJobs, WpJobView } from "./jobs";

/** How long a job's runner waits for a pass the timer started to finish. */
const JOB_LOCK_WAIT_SECONDS = 240;
const JOB_RETENTION_DAYS = 7;

/** The POST field the sign-in module reads the secret from. */
const WP_LOGIN_FIELD = "hosting_tools_login";
/** How long a minted sign-in is good for. One use, and a minute to make it. */
const WP_LOGIN_TTL_SECONDS = 60;

/**
 * The applications CloudPanel records for a WordPress-family site.
 *
 * For a PHP site the column holds the vhost template it was created from, so
 * this is a list of template names rather than a type. It decides only which
 * rows get a link on CloudPanel's own Sites page, where the answer has to come
 * out of Twig; what the addon will actually sign in to is decided by the files
 * on disk. A WordPress installed under the Generic template is missing from
 * that list and present on this addon's own page, which is the list that is
 * complete.
 */
export const WORDPRESS_APPLICATIONS = ["WordPress", "WooCommerce"];

export interface WpSiteView {
  domain: string;
  user: string;
  /** Whether the sign-in helper is in the site right now. */
  helper: boolean;
  varnishCache: boolean;
  varnishPlugin: VarnishSiteRecord | null;
}

export interface WpLoginResult {
  domain: string;
  url: string;
  /** The single-use secret, only ever returned to the operator's own browser. */
  token: string;
  field: string;
  /** Seconds the token is good for, so the page can say so. */
  expiresIn: number;
}

/**
 * What a sign-in answers instead when the site would show this browser its
 * maintenance page. No secret is minted; `canBypass` says whether this caller
 * may add `ip` to the site's bypasses and ask again. The wording is made here so
 * both pages that sign in say the same thing.
 */
export interface WpMaintenanceReply {
  maintenance: { ip: string; canBypass: boolean; message: string };
}

function maintenanceReply(domain: string, ip: string, admin: boolean): WpMaintenanceReply {
  const blocked = `${domain} is in maintenance mode, so WordPress would only show its maintenance page.`;
  if (!admin) return { maintenance: { ip, canBypass: false, message: `${blocked} An administrator can add your IP to its bypasses.` } };
  if (!ip) return { maintenance: { ip, canBypass: false, message: `${blocked} The panel could not tell your IP, so add a bypass in Maintenance Mode.` } };
  return { maintenance: { ip, canBypass: true, message: `${blocked} Add your IP ${ip} to its bypasses and sign in?` } };
}

export interface WpBasicAuthReply {
  basicAuth: { ip: string; canBypass: boolean; message: string };
}

function basicAuthReply(domain: string, ip: string, admin: boolean, rewritable: () => boolean): WpBasicAuthReply {
  const blocked = `${domain} is protected by CloudPanel basic authentication.`;
  if (!admin) return { basicAuth: { ip, canBypass: false, message: `${blocked} An administrator can allow your IP in Security → Basic Authentication.` } };
  if (!ip) return { basicAuth: { ip, canBypass: false, message: `${blocked} The panel could not tell your IP, so manage its allowlist in Security → Basic Authentication.` } };
  if (!rewritable()) return { basicAuth: { ip, canBypass: false, message: `${blocked} Its Nginx configuration has been customized, so allow your IP ${ip} in Security → Basic Authentication.` } };
  return { basicAuth: { ip, canBypass: true, message: `${blocked} Allow your IP ${ip} for the whole site and everyone sharing that IP, until removed in Security → Basic Authentication? Make sure System Tweaks' visitor IP protection is on; behind Cloudflare, your IP may not match.` } };
}

export interface WpRemoveResult {
  removed: number;
  /** `domain: reason` for each site whose loader could not be deleted. */
  failed: string[];
}

interface WpToolsActionPaths {
  configFile: string;
  panelDb: string;
  passwd: string;
  lockFile: string;
  runuser: string;
  /** Present while the Maintenance Mode addon is installed. */
  maintenanceConfig: string;
  maintenance: MaintenanceActionPaths;
  nginxVhostDir: string;
  nginx: string;
  systemctl: string;
  vhostUid: number;
  varnishState: string;
  varnishLockFile: string;
  domainLinkState: string;
  /** Whether site managers may choose plugins on the new-site form. */
  newSiteAccessState: string;
  /** The plugins that form starts with: the server's and each account's own. */
  pluginDefaultsState: string;
  pluginDefaultsLockFile: string;
  /** The zips among the server's default plugins, as `<upload id>.zip`. */
  defaultZipsDir: string;
  mainwpState: string;
  mainwpLockFile: string;
  wpCronState: string;
  wpCronLockFile: string;
  /** Where CloudPanel writes each site user's crontab, and who owns them. */
  cronDir: string;
  cronUid: number;
  jobsDir: string;
  /** Held while a job is recorded, so one policy never gets two. */
  jobsLockFile: string;
  /** The domains last seen and the new sites automation may still owe a check. */
  newSitesState: string;
  newSitesLockFile: string;
  /** Where CloudPanel writes each site's certificate as `<domain>.crt`. */
  certificatesDir: string;
  /** What systemd runs for a job. */
  actionBinary: string;
  /** Plugin zips waiting for the new-site form they were chosen on. */
  uploadsDir: string;
  /** Held while an upload is staged or a new site's plan is recorded. */
  pluginsLockFile: string;
}

export interface WpToolsActionOptions extends VarnishOptions, Pick<NewSiteOptions, "fetch" | "waits" | "sleep"> {
  paths?: Partial<WpToolsActionPaths>;
  emitReply?: boolean;
  processUid?: number;
  now?: () => Date;
  run?: (command: string, args: string[]) => CommandResult;
  reloadNginx?: typeof reloadNginx;
  /** Test-only; production always guards against the panel's own hostname. */
  domainValidator?: (value: string) => string;
  /** Test-only; production hands a job to systemd. */
  startJob?: typeof startJobUnit;
  /** Test-only; production reads an upload part from stdin. */
  input?: string;
  /** Test-only; production reads the file's owner from disk. */
  fileOwner?: (path: string) => number;
  /** Test-only; production queues the policy pass with systemd. */
  queuePass?: () => boolean;
}

export const DEFAULT_WP_TOOLS_PATHS: WpToolsActionPaths = {
  configFile: addonConfigFile("wp-tools"),
  panelDb: PANEL_DB,
  passwd: "/etc/passwd",
  lockFile: `${LOCK_DIR}/wp-tools.lock`,
  runuser: "/usr/sbin/runuser",
  maintenanceConfig: addonConfigFile("maintenance"),
  maintenance: DEFAULT_MAINTENANCE_ACTION_PATHS,
  nginxVhostDir: DISTRO_NGINX_SITES_DIR,
  nginx: "nginx",
  systemctl: "systemctl",
  vhostUid: 0,
  varnishState: `${addonStateDir("wp-tools")}/varnish.json`,
  varnishLockFile: `${LOCK_DIR}/wp-varnish.lock`,
  domainLinkState: `${addonStateDir("wp-tools")}/domain-link.json`,
  newSiteAccessState: `${addonStateDir("wp-tools")}/new-site-access.json`,
  pluginDefaultsState: `${addonStateDir("wp-tools")}/plugin-defaults.json`,
  pluginDefaultsLockFile: `${LOCK_DIR}/wp-plugin-defaults.lock`,
  defaultZipsDir: `${addonStateDir("wp-tools")}/default-plugins`,
  mainwpState: `${addonStateDir("wp-tools")}/mainwp.json`,
  mainwpLockFile: `${LOCK_DIR}/wp-mainwp.lock`,
  wpCronState: `${addonStateDir("wp-tools")}/wp-cron.json`,
  wpCronLockFile: `${LOCK_DIR}/wp-cron.lock`,
  cronDir: "/etc/cron.d",
  cronUid: 0,
  jobsDir: `${addonStateDir("wp-tools")}/jobs`,
  jobsLockFile: `${LOCK_DIR}/wp-jobs.lock`,
  newSitesState: `${addonStateDir("wp-tools")}/new-sites.json`,
  newSitesLockFile: `${LOCK_DIR}/wp-new-sites.lock`,
  certificatesDir: NGINX_CERTIFICATES_DIR,
  actionBinary: CLI_BIN,
  uploadsDir: `${addonStateDir("wp-tools")}/uploads`,
  pluginsLockFile: `${LOCK_DIR}/wp-plugins.lock`,
};

function pathsFor(options: WpToolsActionOptions): WpToolsActionPaths {
  return { ...DEFAULT_WP_TOOLS_PATHS, ...options.paths };
}

// --- panel database -------------------------------------------------------

interface PanelSiteRow {
  id: number;
  domain_name: string;
  user: string;
  application: string | null;
  root_directory: string | null;
  type: string;
  varnish_cache: number | string | null;
  php_version: string | null;
  created_at: string | null;
}


/**
 * Whether a panel user may sign in to this site's WordPress.
 *
 * Asked here, as root, rather than in the manager: the manager cannot open
 * CloudPanel's database, and the answer has to be the same one the panel's own
 * Sites page is built from.
 */
function mayManageSite(paths: WpToolsActionPaths, userName: string, domain: string): boolean {
  const db = openPanelDatabase(paths.panelDb, true, 1000);
  try {
    return panelUserOwnsSite(db, userName, domain);
  } catch (error) {
    failAction(`CloudPanel could not say whose site that is: ${errorMessage(error)}`);
  } finally {
    db.close();
  }
}

/**
 * Holds a site manager's request for plugins on a new site to what an
 * administrator allowed: the switch on, and the account an active site
 * manager in CloudPanel's own database now, whatever its session said.
 * Administrators' requests carry no name and are not asked.
 */
function siteManagerMayChoose(paths: WpToolsActionPaths, userName: string): void {
  siteManagersAllowed(paths);
  if (accountRole(paths, userName) !== "ROLE_SITE_MANAGER") failAction("only administrators and site managers choose plugins for new sites");
}

function newSiteSettings(paths: WpToolsActionPaths): WpNewSiteAccess {
  try { return readNewSiteAccess(paths.newSiteAccessState); }
  catch { failAction("the new-site settings cannot be read; an administrator can save them again"); }
}

function siteManagersAllowed(paths: WpToolsActionPaths): void {
  if (!newSiteSettings(paths).siteManagers) failAction("an administrator has not let site managers choose plugins for new sites");
}

/** The account's role in CloudPanel's own database, or null when it is not an active account. */
function accountRole(paths: WpToolsActionPaths, userName: string): string | null {
  const db = openPanelDatabase(paths.panelDb, true, 1000);
  try { return panelUserRole(db, userName); }
  catch (error) { failAction(`CloudPanel could not say who you are: ${errorMessage(error)}`); }
  finally { db.close(); }
}

/** The newest entry in CloudPanel's event log, which a site manager's job reads past; -1 without a log. */
function latestEventId(paths: WpToolsActionPaths): number {
  const db = openPanelDatabase(paths.panelDb, true, 1000);
  try {
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event';").get();
    if (!table) return -1;
    return Number(db.query<{ id: number | null }, []>("SELECT MAX(id) AS id FROM event;").get()?.id ?? 0);
  } catch (error) {
    failAction(`CloudPanel's event log could not be read: ${errorMessage(error)}`);
  } finally {
    db.close();
  }
}

function asUserArgument(value: string | undefined): string {
  if (value === undefined) return "";
  if (!PANEL_USER_NAME_RE.test(value)) failAction("that is not a valid panel user name");
  return value;
}

function panelSites(paths: WpToolsActionPaths): PanelSiteRow[] {
  const db = openPanelDatabase(paths.panelDb, true, 1000);
  try {
    // Older panels have no Varnish column; their sites are never eligible for
    // plugin installation.
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(site);").all();
    const varnish = columns.some((column) => column.name === "varnish_cache") ? "varnish_cache" : "0 AS varnish_cache";
    const phpSettings = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'php_settings';").get();
    const php = phpSettings ? "(SELECT p.php_version FROM php_settings p WHERE p.site_id = site.id LIMIT 1)" : "NULL";
    const created = columns.some((column) => column.name === "created_at") ? "created_at" : "NULL AS created_at";
    return db.query<PanelSiteRow, []>(
      `SELECT id, domain_name, user, application, root_directory, type, ${varnish}, ${php} AS php_version, ${created} FROM site ORDER BY domain_name;`,
    ).all();
  } catch (error) {
    failAction(`CloudPanel site list could not be read: ${errorMessage(error)}`);
  } finally {
    db.close();
  }
}

// --- the accounts sites run as -------------------------------------------

interface SiteAccount {
  name: string;
  home: string;
}

function readAccounts(passwd: string): Map<string, UnixAccount> {
  try {
    return readUnixAccounts(passwd);
  } catch (error) {
    failAction(`the account database could not be read: ${errorMessage(error)}`);
  }
}

function siteRoot(account: SiteAccount, row: PanelSiteRow): string {
  // CloudPanel stores the root as a name under the account's htdocs, and falls
  // back to the domain when the column is empty.
  const directory = (row.root_directory ?? "").trim() || row.domain_name;
  if (directory.includes("/") || directory.includes("..")) {
    failAction(`the site root recorded for ${row.domain_name} is not a plain directory name`);
  }
  return join(account.home, "htdocs", directory);
}

/**
 * Whether a site root holds a WordPress this addon can sign in to.
 *
 * The files decide, not the application CloudPanel recorded: a WordPress
 * installed under the Generic template is still a WordPress, and a site whose
 * template says WordPress but whose files have been replaced is not.
 */
function isWordPress(root: string): boolean {
  return existsSync(join(root, "wp-includes")) && existsSync(join(root, "wp-content"));
}

/**
 * Every site, with the root the addon would act on, skipping what it cannot:
 * an account that is missing, belongs to the box, or shares its uid with
 * another site, the same refusals SMTP and Terminal make.
 */
function resolvedSites(
  paths: WpToolsActionPaths,
  panelRows: PanelSiteRow[] = panelSites(paths),
): { row: PanelSiteRow; account: SiteAccount; root: string; uid: number }[] {
  const accounts = readAccounts(paths.passwd);
  const rows = panelRows.flatMap((row) => {
    const account = accounts.get(row.user);
    return account ? [{ row, ...account }] : [];
  });
  const resolved: { row: PanelSiteRow; account: SiteAccount; root: string; uid: number }[] = [];
  for (const { row, uid, gid, home } of splitSharedUids(rows).unique) {
    if (siteAccountProblem({ user: row.user, uid, gid }) || !home.startsWith("/")) continue;
    const account = { name: row.user, home };
    try {
      resolved.push({ row, account, root: siteRoot(account, row), uid });
    } catch {
      // A site whose recorded root is not a plain directory name is left alone.
    }
  }
  return resolved;
}

function resolvedWordPressSites(paths: WpToolsActionPaths, panelRows?: PanelSiteRow[]) {
  return resolvedSites(paths, panelRows)
    .filter((site) => isWordPress(site.root))
    .map((site) => ({
      ...site,
      varnishCache: site.row.type === "php" && Boolean(Number(site.row.varnish_cache)),
    }));
}

function wordpressSites(paths: WpToolsActionPaths, state: WpVarnishState): WpSiteView[] {
  return resolvedWordPressSites(paths)
    .map((site) => ({
      domain: site.row.domain_name,
      user: site.row.user,
      helper: [SIGN_IN_FILE, LEGACY_SIGN_IN_LOADER].some((file) => existsSync(join(site.root, file))),
      varnishCache: site.varnishCache,
      varnishPlugin: state.sites[site.row.domain_name] ?? null,
    }));
}

function varnishRun(
  paths: WpToolsActionPaths,
  request: { domain?: string; targets?: string[]; dueOnly?: boolean; deadline?: number } = {},
): VarnishRun {
  const rows = panelSites(paths);
  return {
    statePath: paths.varnishState,
    runuser: paths.runuser,
    sites: resolvedWordPressSites(paths, rows).map((site) => ({
      domain: site.row.domain_name, user: site.row.user, root: site.root, home: site.account.home,
      phpVersion: String(site.row.php_version ?? ""),
      eligible: site.varnishCache,
    })),
    domains: new Set(rows.map((row) => row.domain_name)),
    ...request,
  };
}

/**
 * The page's pass, and the queued timer's with `dueOnly`, which checks only
 * sites automation can still act on and does not wait for a page's pass.
 */
export async function reconcileWpVarnish(
  options: WpToolsActionOptions = {},
  request: { dueOnly?: boolean } = {},
): Promise<VarnishSyncResult> {
  const paths = pathsFor(options);
  const wait = request.dueOnly ? 1 : 15;
  return withFileLock(paths.varnishLockFile, wait, "a WordPress Varnish change is still running", async () => {
    if (!existsSync(paths.configFile) || !readVarnishState(paths.varnishState).enabled) {
      return { installed: 0, checked: 0, pending: 0, failed: [] };
    }
    return syncVarnish(varnishRun(paths, request), options);
  });
}

/** MainWP works from the same sites; Varnish eligibility does not apply. */
function mainwpRun(paths: WpToolsActionPaths, request: { dueOnly?: boolean; deadline?: number; targets?: string[] } = {}): MainwpRun {
  const { targets, ...pass } = request;
  return { ...varnishRun(paths, pass), statePath: paths.mainwpState, ...(targets ? { targets } : {}) };
}

/** Every site the addon can act as, since turning off removes jobs from a site that is no longer WordPress too. */
function wpCronRun(paths: WpToolsActionPaths): WpCronRun {
  return {
    statePath: paths.wpCronState,
    runuser: paths.runuser,
    panelDb: paths.panelDb,
    cronDir: paths.cronDir,
    cronUid: paths.cronUid,
    wpCli: existsSync("/usr/bin/wp") ? "/usr/bin/wp" : "/usr/local/bin/wp",
    sites: resolvedSites(paths).map((site) => ({
      siteId: Number(site.row.id), domain: site.row.domain_name, user: site.row.user, root: site.root, home: site.account.home,
      phpVersion: String(site.row.php_version ?? ""), wordpress: site.row.type === "php" && isWordPress(site.root),
    })),
    domains: new Set(panelSites(paths).map((row) => row.domain_name)),
  };
}

/** The queued timer's WP-Cron pass does not wait for another one. */
export async function reconcileWpCron(options: WpToolsActionOptions = {}): Promise<WpCronResult> {
  const paths = pathsFor(options);
  return withFileLock(paths.wpCronLockFile, 1, "a WP-Cron change is still running", async () => {
    if (!existsSync(paths.configFile) || !wpCronActive(readWpCronState(paths.wpCronState))) {
      return { added: 0, removed: 0, checked: 0, pending: 0, failed: [] };
    }
    return syncWpCron(wpCronRun(paths), options);
  });
}

/** Whether the timer has anything to queue: automation is on, or MainWP or WP-Cron still owes a site work. */
export function wpPoliciesActive(options: WpToolsActionOptions = {}): boolean {
  const paths = pathsFor(options);
  // Each on its own: a damaged Varnish record must not keep MainWP's repair from being queued.
  const safely = (read: () => boolean): boolean => {
    try { return read(); } catch { return false; }
  };
  return safely(() => readVarnishState(paths.varnishState).enabled)
    || safely(() => mainwpNeedsRepair(readMainwpState(paths.mainwpState)))
    || safely(() => wpCronActive(readWpCronState(paths.wpCronState)));
}

/** The queued timer's MainWP pass does not wait for a page's pass. */
async function reconcileWpMainwp(options: WpToolsActionOptions = {}): Promise<MainwpResult> {
  const paths = pathsFor(options);
  return withFileLock(paths.mainwpLockFile, 1, "a MainWP change is still running", async () => {
    if (!existsSync(paths.configFile) || !mainwpNeedsRepair(readMainwpState(paths.mainwpState))) {
      return { checked: 0, installed: 0, connected: 0, removed: 0, pending: 0, failed: [] };
    }
    return syncMainwp(mainwpRun(paths, { dueOnly: true }), options);
  });
}

/** Run every policy even when one fails; systemd bounds the whole pass. */
async function syncPolicies(options: WpToolsActionOptions): Promise<unknown> {
  const failed: string[] = [];
  let varnish: VarnishSyncResult | undefined;
  let mainwp: MainwpResult | undefined;
  let wpCron: WpCronResult | undefined;
  try {
    varnish = await reconcileWpVarnish(options, { dueOnly: true });
    failed.push(...varnish.failed);
  } catch (error) {
    failed.push(errorMessage(error));
  }
  try {
    mainwp = await reconcileWpMainwp(options);
    failed.push(...mainwp.failed);
  } catch (error) {
    failed.push(errorMessage(error));
  }
  try {
    wpCron = await reconcileWpCron(options);
    failed.push(...wpCron.failed);
  } catch (error) {
    failed.push(errorMessage(error));
  }
  if (failed.length) failAction(failed.join("; "));
  return { varnish, mainwp, wpCron };
}

// --- new sites ------------------------------------------------------------

/**
 * What woke the new-site check: the sites changing (`sites`), the new-site
 * watcher waking again while a site waits for its WordPress (`wake`), a
 * certificate written (`certificates`), a WordPress Tools job ending (`job`),
 * or repair making sure there is a baseline (`seed`).
 */
export type WpNewSiteEvent = "sites" | "wake" | "certificates" | "job" | "seed";

export interface WpNewSitesResult {
  /** Domains the panel did not have last time. */
  added: string[];
  /** The checks queued now, with the sites each covers. */
  queued: Partial<Record<NewSiteCheck, string[]>>;
  /** New sites automation may still owe a check. */
  pending: string[];
  /** Pending sites whose WordPress CloudPanel is still installing. */
  waiting: string[];
  failed: string[];
}

/**
 * Queues the checks that pending sites are newly ready for, and drops the
 * sites automation owes nothing. A check is ready once CloudPanel has finished
 * installing the site's WordPress; MainWP's is ready again whenever the site's
 * certificate changes, since connecting needs the HTTPS the Dashboard will see.
 * A check already queued at the same readiness is not queued again, so a wake
 * that changes nothing for a site does nothing, and one that finds the
 * policy's job running leaves the site for that job's end.
 */
async function queueReadyChecks(
  paths: WpToolsActionPaths,
  state: NewSitesState,
  options: WpToolsActionOptions,
  result: WpNewSitesResult,
  panelRows?: PanelSiteRow[],
): Promise<void> {
  const safely = <T>(read: () => T): T | null => {
    try { return read(); } catch { return null; }
  };
  const varnish = safely(() => readVarnishState(paths.varnishState));
  const mainwp: MainwpState | null = safely(() => readMainwpState(paths.mainwpState));
  if (!varnish?.enabled && !mainwp?.enabled) {
    state.pending = [];
    return;
  }
  const sites = new Map(resolvedSites(paths, panelRows).map((site) => [site.row.domain_name, site]));
  const wanted = new Map<NewSiteCheck, { site: NewSite; ready: string }[]>();
  state.pending = state.pending.filter((pending) => {
    const site = sites.get(pending.domain);
    // An account not readable yet may still come.
    if (!site) {
      result.waiting.push(pending.domain);
      return true;
    }
    if (site.row.type !== "php" || !WORDPRESS_APPLICATIONS.includes(site.row.application ?? "")) return false;
    if (!pending.wordpress) {
      if (!wordpressInstalled(site.root, site.uid, options.fileOwner)) {
        result.waiting.push(pending.domain);
        return true;
      }
      pending.wordpress = true;
    }
    // CloudPanel removes a site's vhost and certificate before its row: without them it is being deleted.
    const certificate = certificateStamp(paths.certificatesDir, pending.domain);
    if (certificate === "none" || !existsSync(join(paths.nginxVhostDir, `${pending.domain}.conf`))) return true;
    const owed: NewSiteCheck[] = [];
    if (varnish?.enabled && Boolean(Number(site.row.varnish_cache)) && !varnish.sites[pending.domain]?.seen) owed.push("varnish-check");
    if (mainwp && mainwpOwesSite(mainwp, pending.domain)) owed.push("mainwp-check");
    if (!owed.length) return false;
    for (const task of owed) {
      const ready = task === "mainwp-check" ? certificate : "wordpress";
      if (pending.tried[task] !== ready) wanted.set(task, [...wanted.get(task) ?? [], { site: pending, ready }]);
    }
    return true;
  });
  if (!wanted.size) return;
  try {
    await withFileLock(paths.jobsLockFile, 5, "another WordPress Tools job is being started", async () => {
      const running = activeWpJobs(paths.jobsDir);
      for (const [task, ready] of wanted) {
        // Its end checks the pending sites again.
        if (running[task === "varnish-check" ? "varnish" : "mainwp"]) continue;
        const domains = ready.map(({ site }) => site.domain);
        try {
          startWpJob({ jobsDir: paths.jobsDir, task, domains, actionBinary: paths.actionBinary, start: options.startJob });
          for (const { site, ready: at } of ready) site.tried[task] = at;
          result.queued[task] = domains;
        } catch (error) {
          result.failed.push(errorMessage(error));
        }
      }
    });
  } catch (error) {
    result.failed.push(errorMessage(error));
  }
}

/**
 * Checks new sites as they become ready rather than at the next 15-minute
 * pass. When the panel's sites change, the domains it did not have before are
 * added to the pending list; every wake then re-checks that list and queues
 * the existing per-site checks as background jobs for the sites now ready.
 * Nothing here runs WordPress, so no caller is held up. When nothing waits on
 * it, a wake costs one read of the state file.
 */
export async function reconcileWpNewSites(options: WpToolsActionOptions = {}, event: WpNewSiteEvent = "sites"): Promise<WpNewSitesResult> {
  const paths = pathsFor(options);
  const result: WpNewSitesResult = { added: [], queued: {}, pending: [], waiting: [], failed: [] };
  if (event !== "sites" && event !== "seed") {
    const pending = readNewSitesState(paths.newSitesState)?.pending ?? [];
    // The watcher's wakes concern only sites still being installed; the others, any site still pending.
    if (!(event === "wake" ? pending.some((site) => !site.wordpress) : pending.length)) return result;
  }
  return withFileLock(paths.newSitesLockFile, 15, "new WordPress sites are still being checked", async () => {
    if (!existsSync(paths.configFile)) return result;
    const state = readNewSitesState(paths.newSitesState);
    if (event === "seed" && state) return result;
    const rows = panelSites(paths);
    const domains = rows.map((row) => row.domain_name);
    // A panel that lists no site at all is far likelier a bad read than every site deleted.
    if (!domains.length) return result;
    if (!state) {
      // The first look only learns what is there; the sites after it are new.
      saveNewSitesState(paths.newSitesState, { known: domains, pending: [] });
      return result;
    }
    const now = (options.now?.() ?? new Date()).getTime();
    const before = JSON.stringify(state);
    result.added = noteSites(state, domains, now);
    state.pending = state.pending.filter((site) => now - site.since < NEW_SITE_PENDING_MS);
    if (state.pending.length) await queueReadyChecks(paths, state, options, result, rows);
    if (JSON.stringify(state) !== before) saveNewSitesState(paths.newSitesState, state);
    result.pending = state.pending.map((site) => site.domain);
    return result;
  });
}

// --- the must-use plugin --------------------------------------------------

/**
 * The sign-in module of the Hosting Tools must-use plugin. Must-use rather
 * than a normal plugin because it has to be there when the request arrives and
 * must not be something a site owner can deactivate by accident, and because
 * WordPress loads it before the plugins that would otherwise redirect an
 * anonymous request away.
 *
 * It is inert on every request but the one. Without a secret file on disk it
 * returns immediately, and the secret file only exists between an operator
 * pressing the button and the browser arriving -- at most a minute, and it is
 * removed before it is even checked, so a second attempt with the same value
 * has nothing to compare against.
 *
 * The secret lives beside it in the modules' subdirectory, which WordPress does
 * not auto-load, and the loader includes modules by name, never the secret. It
 * is a `.php` file rather than plain data so that a request for it over HTTP
 * runs it and prints nothing, instead of serving the hash to whoever asked.
 */
const SIGN_IN_PHP = `<?php
defined('ABSPATH') || exit;
add_action('init', function () {
    if (empty($_POST['${WP_LOGIN_FIELD}']) || !is_string($_POST['${WP_LOGIN_FIELD}'])) {
        return;
    }
    $file = __DIR__ . '/token.php';
    if (!is_readable($file)) {
        return;
    }
    $secret = include $file;
    // Removed before it is checked, so a failed attempt spends it too.
    @unlink($file);
    if (!is_array($secret) || empty($secret['hash']) || empty($secret['expires'])) {
        return;
    }
    if (time() > (int) $secret['expires']) {
        return;
    }
    $given = hash('sha256', (string) $_POST['${WP_LOGIN_FIELD}']);
    if (!hash_equals((string) $secret['hash'], $given)) {
        return;
    }
    $administrators = get_users(array(
        'role' => 'administrator',
        'number' => 1,
        'orderby' => 'ID',
        'order' => 'ASC',
        'fields' => 'ID',
    ));
    if (empty($administrators)) {
        return;
    }
    $user = (int) $administrators[0];
    wp_set_current_user($user);
    wp_set_auth_cookie($user, false);
    wp_safe_redirect(admin_url());
    exit;
}, 1);
`;

/**
 * Creates the modules' directory `$1`, writes the loader `$3` to `$2` and the
 * sign-in module `$5` to `$4`, the secret from stdin to `$6`, and removes an
 * earlier release's files, `$7` on, in one `runuser` call. A file already
 * holding exactly its content is left alone, so its mtime holds and nothing
 * reindexes it; an existing loader with different content or a non-regular
 * loader path fails before writing anything.
 */
const INSTALL_SCRIPT = `set -eu
umask 022
if [ -e "$2" ] || [ -L "$2" ]; then
  if [ ! -f "$2" ] || [ -L "$2" ] || ! printf %s "$3" | cmp -s - "$2"; then
    printf %s 'wp-content/mu-plugins/hosting-tools.php already exists with different content' >&2
    exit 1
  fi
fi
mkdir -p -- "$1"
trap 'rm -f "\${t:-}"' EXIT
put() {
  t=$(mktemp "$1.XXXXXX")
  printf %s "$2" >"$t"
  chmod 644 "$t"
  if cmp -s "$t" "$1"; then rm -f "$t"; else mv -f "$t" "$1"; fi
}
put "$4" "$5"
put "$2" "$3"
t=$(mktemp "$6.XXXXXX")
cat >"$t"
mv -f "$t" "$6"
shift 6
rm -rf -- "$@"`;

/**
 * Removes one module's files, `$5` on, and once the other module `$1` is gone
 * too, removes the modules' directory `$4` only if empty and the loader `$2`
 * only if it is still a regular file matching `$3`.
 */
const REMOVE_SCRIPT = `set -eu
other=$1 loader=$2 code=$3 dir=$4
shift 4
rm -rf -- "$@"
if [ -e "$other" ] || [ -L "$other" ]; then exit 0; fi
rmdir -- "$dir" 2>/dev/null || true
if [ ! -e "$dir" ] && [ ! -L "$dir" ] && [ -f "$loader" ] && [ ! -L "$loader" ] && printf %s "$code" | cmp -s - "$loader"; then
  rm -f -- "$loader"
fi`;

/** Only `PATH`: whatever else root's environment holds is not the site's to read. */
const SITE_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" };

function runAsSite(paths: WpToolsActionPaths, account: SiteAccount, command: string[], input?: string, timeoutMs = 30_000): void {
  const result = Bun.spawnSync([paths.runuser, "-u", account.name, "--", ...command], {
    cwd: "/",
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    env: SITE_ENV,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  if (!result.success) {
    const detail = result.stderr.toString().trim() || `exit ${result.exitCode}`;
    throw new Error(`${command[0]} as ${account.name} failed: ${detail}`);
  }
}

type ResolvedSite = ReturnType<typeof resolvedSites>[number];

function wordpressSite(paths: WpToolsActionPaths, domain: string): ResolvedSite {
  const site = resolvedSites(paths).find((candidate) => candidate.row.domain_name === domain);
  if (!site) failAction(`CloudPanel has no site called ${domain} with an account this addon can act as`);
  if (!isWordPress(site.root)) failAction(`${domain} does not look like a WordPress installation`);
  return site;
}

function mintWpLogin(
  paths: WpToolsActionPaths,
  site: ResolvedSite,
  options: WpToolsActionOptions,
): WpLoginResult {
  const domain = site.row.domain_name;

  const token = randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(token).digest("hex");
  const expires = Math.floor((options.now?.() ?? new Date()).getTime() / 1000) + WP_LOGIN_TTL_SECONDS;
  try {
    runAsSite(
      paths,
      site.account,
      [
        "/bin/sh", "-c", INSTALL_SCRIPT, "sh",
        join(site.root, MODULE_DIR), join(site.root, LOADER_FILE), HOSTING_TOOLS_LOADER_PHP,
        join(site.root, SIGN_IN_FILE), SIGN_IN_PHP, join(site.root, SECRET_FILE),
        ...LEGACY_SIGN_IN.map((file) => join(site.root, file)),
      ],
      `<?php return array('hash' => '${hash}', 'expires' => ${expires});\n`,
      10_000,
    );
  } catch (error) {
    failAction(`the sign-in could not be written into ${domain}: ${errorMessage(error)}`);
  }

  return {
    domain,
    url: `https://${domain}/wp-login.php`,
    token,
    field: WP_LOGIN_FIELD,
    expiresIn: WP_LOGIN_TTL_SECONDS,
  };
}

/**
 * Takes one module, and an earlier release's files for it, out of every site
 * that has them, and the loader with the last module if the folder is empty and
 * the loader is still ours. Callers hold `mainwpLockFile` and `lockFile` in
 * that order. A site that cannot be cleaned must not stop the sites after it.
 */
function removeModule(paths: WpToolsActionPaths, files: string[], other: string): WpRemoveResult {
  let removed = 0;
  const failed: string[] = [];
  for (const site of resolvedSites(paths)) {
    const has = (file: string) => existsSync(join(site.root, file));
    if (!files.some(has)) continue;
    try {
      const args = [
        join(site.root, other),
        join(site.root, LOADER_FILE),
        HOSTING_TOOLS_LOADER_PHP,
        join(site.root, MODULE_DIR),
        ...files.map((file) => join(site.root, file)),
      ];
      runAsSite(paths, site.account, ["/bin/sh", "-c", REMOVE_SCRIPT, "sh", ...args]);
      removed++;
    } catch (error) {
      failed.push(`${site.row.domain_name}: ${errorMessage(error)}`);
    }
  }
  return { removed, failed };
}

/**
 * Disabling the addon runs this: leaving the sign-in behind in somebody else's
 * site because the addon went away would make it something an operator cannot
 * fully withdraw.
 */
export function removeWpLogin(paths: WpToolsActionPaths = DEFAULT_WP_TOOLS_PATHS): WpRemoveResult {
  return removeModule(paths, [SIGN_IN_FILE, SECRET_FILE, ...LEGACY_SIGN_IN], GUARD_FILE);
}

/**
 * Withdrawing the addon runs this: nothing would enforce the connection any
 * more, and a Child no one can deactivate or see would be left behind.
 */
export function removeMainwpGuards(paths: WpToolsActionPaths = DEFAULT_WP_TOOLS_PATHS): WpRemoveResult {
  return removeModule(paths, [GUARD_FILE, LEGACY_GUARD], SIGN_IN_FILE);
}

// --- request parsing ------------------------------------------------------

interface ParsedAction {
  verb: WpToolsVerb;
  domain: string;
  /** The panel user the request is on behalf of, when it is not an admin's. */
  asUser: string;
  /** The browser's address as the panel saw it; empty when it could not tell. */
  clientIp: string;
  /** Add `clientIp` to the site's maintenance bypasses before signing in. */
  addBypass: boolean;
  allowBasicAuth: boolean;
  enabled?: boolean;
}

function parseAction(argv: string[], options: WpToolsActionOptions): ParsedAction {
  const [rawVerb, ...rest] = argv;
  const verbs: WpToolsVerb[] = [
    "sites", "sign-in", "site-kind", "remove", "sync", "varnish-settings", "varnish-install", "varnish-sync", "domain-link-settings",
    "wp-cron-settings",
  ];
  const verb = verbs.find((known) => known === rawVerb);
  if (!verb) failAction(`unknown WordPress Tools verb '${rawVerb ?? ""}'`);

  let domain = "";
  let asUser = "";
  let clientIp = "";
  let addBypass = false;
  let allowBasicAuth = false;
  let enabled: boolean | undefined;
  const seen = new Set<string>();
  for (const argument of rest) {
    const key = argument.split("=")[0]!;
    if (seen.has(key)) failAction(`duplicate argument '${key}'`);
    seen.add(key);
    if (argument.startsWith("--client-ip=")) {
      clientIp = argument.slice("--client-ip=".length);
      if (!isIP(clientIp)) failAction("that is not an IP address");
      clientIp = normalizeMappedIpv4(clientIp);
      continue;
    }
    if (argument === "--allow-basic-auth") {
      allowBasicAuth = true;
      continue;
    }
    if (argument === "--add-bypass") {
      addBypass = true;
      continue;
    }
    if (argument.startsWith("--domain=")) {
      domain = argument.slice("--domain=".length);
      continue;
    }
    if (argument.startsWith("--as-user=")) {
      asUser = argument.slice("--as-user=".length);
      continue;
    }
    if (/^--enabled=(true|false)$/.test(argument)) { enabled = argument.endsWith("=true"); continue; }
    failAction(`unexpected argument '${argument}'`);
  }
  if (verb === "site-kind" && (clientIp || addBypass || allowBasicAuth)) failAction("'site-kind' takes no --client-ip, --add-bypass or --allow-basic-auth");
  if (verb !== "sign-in" && verb !== "site-kind" && (asUser || clientIp || addBypass || allowBasicAuth)) {
    failAction(`'${verb}' takes no --as-user, --client-ip, --add-bypass or --allow-basic-auth`);
  }
  // Only an administrator may lift either Nginx gate for their request address.
  if ((addBypass || allowBasicAuth) && (asUser || !clientIp)) failAction("only an administrator's sign-in can add its address as a bypass");
  if (asUser && !PANEL_USER_NAME_RE.test(asUser)) failAction("that is not a valid panel user name");
  if (verb === "varnish-settings" || verb === "domain-link-settings" || verb === "wp-cron-settings" ? enabled === undefined : enabled !== undefined) failAction(`'${verb}' has invalid --enabled`);
  if (verb === "sign-in" || verb === "site-kind" || verb === "varnish-install") {
    // The panel's own hostname is refused here as it is everywhere else: the
    // panel is not a site, and nothing of ours writes into it.
    domain = (options.domainValidator ?? ((value: string) => validateDomain(value)))(domain);
  } else if (domain) {
    failAction(`'${verb}' takes no --domain`);
  }
  return { verb, domain, asUser, clientIp, addBypass, allowBasicAuth, enabled };
}

// --- background jobs ------------------------------------------------------

const JOB_CONFIRMATION: Partial<Record<(typeof WP_START_TASKS)[number], string>> = { "mainwp-connect": "connect", "mainwp-cleanup": "mainwp" };

/** `start --task=<task> [--domains=a,b] [--confirm=...]`, validated before anything is recorded. */
function parseJobStart(rest: string[], options: WpToolsActionOptions): { task: (typeof WP_START_TASKS)[number]; domains: string[] } {
  const fields: Record<string, string> = {};
  for (const argument of rest) {
    const match = /^--(task|domains|confirm)=(.*)$/.exec(argument);
    if (!match || fields[match[1]!] !== undefined) failAction(`unexpected argument '${argument}'`);
    fields[match[1]!] = match[2]!;
  }
  const task = WP_START_TASKS.find((known) => known === fields.task);
  if (!task) failAction("choose a job with --task");
  const validate = options.domainValidator ?? ((value: string) => validateDomain(value));
  const domains = fields.domains === undefined ? [] : [...new Set(fields.domains.split(",").map((domain) => validate(domain)))];
  // A check covers every site, or only the ones given: a new site's.
  const wanted = task === "varnish-install" ? "one" : task === "mainwp-connect" ? "some" : task.endsWith("-check") ? "any" : "none";
  if (wanted === "one" ? domains.length !== 1 : wanted === "some" ? domains.length === 0
    : wanted === "any" ? fields.domains !== undefined && domains.length === 0 : fields.domains !== undefined) {
    failAction(wanted === "none" ? `'${task}' takes no --domains` : wanted === "one" ? `'${task}' takes one domain` : `'${task}' needs --domains`);
  }
  if (domains.length > MAX_JOB_DOMAINS) failAction(`a job takes at most ${MAX_JOB_DOMAINS} sites`);
  const confirmation = JOB_CONFIRMATION[task];
  if (fields.confirm !== confirmation) {
    failAction(confirmation ? `confirm '${task}' with --confirm=${confirmation}` : `'${task}' takes no --confirm`);
  }
  return { task, domains };
}

async function startJob(paths: WpToolsActionPaths, rest: string[], options: WpToolsActionOptions): Promise<{ job: WpJobView }> {
  const { task, domains } = parseJobStart(rest, options);
  if (!existsSync(paths.configFile)) failAction("WordPress Tools must be enabled first");
  if (policyOf(task) === "mainwp" && task !== "mainwp-cleanup" && readMainwpState(paths.mainwpState).cleanup) {
    failAction("finish MainWP cleanup first");
  }
  return withFileLock(paths.jobsLockFile, 15, "another WordPress Tools job is being started", async () => ({
    job: startWpJob({ jobsDir: paths.jobsDir, task, domains, actionBinary: paths.actionBinary, start: options.startJob }),
  }));
}

// --- plugins for a new site ----------------------------------------------

/** The new site as CloudPanel has it so far, or null before it exists or while its database is busy. */
function newSiteLookup(paths: WpToolsActionPaths, domain: string, eventsAfter: number): NewSiteLookup | null {
  try {
    const rows = panelSites(paths);
    const row = rows.find((candidate) => candidate.domain_name.toLowerCase() === domain);
    if (!row) return null;
    const site = resolvedSites(paths, rows).find((candidate) => candidate.row.domain_name === row.domain_name);
    return {
      createdAt: String(row.created_at ?? ""),
      site: site ? {
        domain: row.domain_name, user: row.user, root: site.root, home: site.account.home, phpVersion: String(row.php_version ?? ""),
      } : null,
      creator: wordpressCreator(paths, domain, eventsAfter),
    };
  } catch {
    return null;
  }
}

/**
 * Who CloudPanel's event log says created this WordPress site after the entry
 * `eventsAfter`, the newest when the choice was saved; null when it records no
 * such creation yet. CloudPanel keeps no creator on the site itself; the log
 * is what its Events page shows, and its ids are AUTOINCREMENT, so a later
 * entry always has a greater one where whole-second times could not tell.
 */
function wordpressCreator(paths: WpToolsActionPaths, domain: string, eventsAfter: number): string | null {
  if (!Number.isSafeInteger(eventsAfter) || eventsAfter < 0) return null;
  const db = openPanelDatabase(paths.panelDb, true, 1000);
  try {
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event';").get();
    if (!table) return null;
    const rows = db.query<{ user_name: string; event_data: string | null }, [number]>(
      "SELECT user_name, event_data FROM event WHERE event_name = 'SITE_WORDPRESS_CREATE' AND id > ? ORDER BY id DESC;",
    ).all(eventsAfter);
    for (const row of rows) {
      let site: unknown;
      try { site = (JSON.parse(row.event_data ?? "") as { site?: unknown }).site; } catch { continue; }
      if (typeof site === "string" && site.toLowerCase() === domain) return row.user_name;
    }
    return null;
  } finally {
    db.close();
  }
}

/** `plugin-upload [--upload=<id>] --part=<n> [--last]`, one base64 part on stdin. */
async function uploadPart(paths: WpToolsActionPaths, rest: string[], input: string): Promise<unknown> {
  let id: string | undefined;
  let part = -1;
  let last = false;
  for (const argument of rest) {
    const upload = /^--upload=(.*)$/.exec(argument);
    const index = /^--part=(\d{1,3})$/.exec(argument);
    if (upload && id === undefined && UPLOAD_ID_RE.test(upload[1]!)) id = upload[1]!;
    else if (index && part < 0) part = Number(index[1]);
    else if (argument === "--last" && !last) last = true;
    else failAction(`unexpected argument '${argument}'`);
  }
  if (part < 0) failAction("an upload part needs --part");
  if (!existsSync(paths.configFile)) failAction("WordPress Tools must be enabled before uploading a plugin");
  return withFileLock(paths.pluginsLockFile, 15, "another plugin upload is being saved", async () => {
    try {
      return await stageUploadPart(paths.uploadsDir, { id, part, last }, input);
    } catch (error) {
      failAction(errorMessage(error));
    }
  });
}

function discard(paths: WpToolsActionPaths, rest: string[]): unknown {
  const id = rest.length === 1 ? /^--upload=([a-f0-9]{32})$/.exec(rest[0]!)?.[1] : undefined;
  if (!id) failAction("'plugin-discard' takes exactly --upload=<id>");
  return { discarded: discardUpload(paths.uploadsDir, id) };
}

/**
 * `new-site --domain=<d> [--plugins=slug:1,...] [--uploads=id:0,...] [--defaults=id:1,...] [--as-user=<u>]`:
 * the plugins chosen on CloudPanel's new-site form, recorded as a job that
 * waits for that site. Directory plugins go first, so an uploaded add-on finds
 * the plugin it extends already active. `--defaults` names zips an administrator
 * put among the server's default plugins, which each job gets a copy of.
 * `--as-user` names a site manager, held to the switch, to directory and default
 * plugins and to their own earlier choices.
 *
 * Any earlier choice still waiting for the same domain is replaced, and one
 * with no plugins only clears it: CloudPanel sent the form back, and it was
 * submitted again with a different choice, or none.
 */
async function recordNewSite(
  paths: WpToolsActionPaths, rest: string[], options: WpToolsActionOptions,
): Promise<{ job: WpJobView | null; twoFactor?: TwoFactorSetup }> {
  const fields: Record<string, string> = {};
  for (const argument of rest) {
    const match = /^--(domain|plugins|uploads|defaults|as-user|two-factor-user)=(.*)$/.exec(argument);
    if (!match || fields[match[1]!] !== undefined) failAction(`unexpected argument '${argument}'`);
    fields[match[1]!] = match[2]!;
  }
  const domain = (options.domainValidator ?? ((value: string) => validateDomain(value)))(fields.domain ?? "").toLowerCase();
  let directory: { key: string; activate: boolean }[];
  let uploads: { key: string; activate: boolean }[];
  let defaults: { key: string; activate: boolean }[];
  try {
    directory = parsePluginList(fields.plugins, DIRECTORY_SLUG_RE, "WordPress.org plugin slug");
    uploads = parsePluginList(fields.uploads, UPLOAD_ID_RE, "upload id");
    defaults = parsePluginList(fields.defaults, UPLOAD_ID_RE, "default plugin");
  } catch (error) {
    failAction(errorMessage(error));
  }
  const asUser = asUserArgument(fields["as-user"]);
  // A zip is code nobody has reviewed: only an administrator hands one to a site.
  if (asUser && uploads.length) failAction("only an administrator can upload plugins");
  if (!existsSync(paths.configFile)) failAction("WordPress Tools must be enabled first");
  if (asUser) siteManagerMayChoose(paths, asUser);
  const twoFactorUser = fields["two-factor-user"];
  let twoFactor: TwoFactorPlan | null = null;
  if (twoFactorUser !== undefined) {
    if (!WP_ADMIN_USER_RE.test(twoFactorUser)) failAction("that is not a WordPress administrator name");
    if (!newSiteSettings(paths).twoFactor) failAction("an administrator has turned off two-factor sign-in for new sites");
    twoFactor = { user: twoFactorUser, secret: totpSecret() };
    // Two Factor is installed with the other plugins, and has to be active.
    const chosen = directory.find((plugin) => plugin.key === TWO_FACTOR_PLUGIN);
    if (chosen) chosen.activate = true;
    else directory.push({ key: TWO_FACTOR_PLUGIN, activate: true });
  }
  const total = directory.length + uploads.length + defaults.length;
  if (total > MAX_NEW_SITE_PLUGINS) failAction(`a new site takes at most ${MAX_NEW_SITE_PLUGINS} plugins`);
  return withFileLock(paths.pluginsLockFile, 15, "another plugin choice is being saved", async () => {
    // Only a site that does not exist yet: this is no way into an existing one.
    if (total && panelSites(paths).some((row) => row.domain_name.toLowerCase() === domain)) {
      failAction(`CloudPanel already has a site called ${domain}; plugins are chosen here only for a new one`);
    }
    // The later choice is the one that counts, and it may name the same uploads.
    // A site manager replaces only their own; an administrator, anyone's.
    const replaced = waitingNewSiteJobs(paths.jobsDir, (view) => view.domains[0] === domain && (!asUser || view.chosenBy === asUser));
    const released = replaced.flatMap((view) => view.plugins.flatMap((plugin) => plugin.upload ? [plugin.upload] : []));
    // Everything that can refuse the new choice is checked before the earlier
    // one is superseded, so a refused resubmission leaves it waiting, uploads and all.
    const copies: StagedUpload[] = [];
    if (total) {
      let staged;
      try { staged = stagedUploads(paths.uploadsDir, uploads.map((upload) => upload.key), released); }
      catch (error) { failAction(errorMessage(error)); }
      const server = defaults.length ? storedDefaults(paths).server : [];
      const gone = "a default plugin is no longer on the server; remove it from the list, or reload the page";
      const zips = defaults.map(({ key }) => server.find((plugin) => plugin.zip === key) ?? failAction(gone));
      const slugs = [...directory.map((plugin) => plugin.key), ...zips.map((plugin) => plugin.slug), ...staged.map((upload) => upload.slug)].map((slug) => slug.toLowerCase());
      if (new Set(slugs).size !== slugs.length) failAction("the same plugin is chosen twice");
      const automatic = automaticPlugins(paths).find((slug) => slugs.includes(slug));
      if (automatic) failAction(`${automatic} is installed on new sites by WordPress Tools' automation; remove it from the list`);
      try {
        for (const { slug, name, zip } of zips) copies.push(claimLink(paths.uploadsDir, defaultZip(paths.defaultZipsDir, zip!), { slug, name }));
      } catch (error) {
        removeUploads(paths.uploadsDir, copies.map((copy) => copy.id));
        // An administrator may have removed it since the list was read.
        failAction((error as NodeJS.ErrnoException).code === "ENOENT" ? gone : `a default plugin's zip could not be read: ${errorMessage(error)}`);
      }
    }
    for (const view of replaced) jobSet(jobDir(paths.jobsDir, view.id), "superseded", "1");
    // What the new choice does not take over has no job left to delete it.
    removeUploads(paths.uploadsDir, released.filter((id) => !uploads.some((upload) => upload.key === id)));
    releaseUploads(paths.uploadsDir, released);
    if (!total) return { job: null };
    let claimed;
    try { claimed = claimUploads(paths.uploadsDir, uploads.map((upload) => upload.key)); }
    catch (error) {
      removeUploads(paths.uploadsDir, copies.map((copy) => copy.id));
      failAction(errorMessage(error));
    }
    const plan: NewSitePlugin[] = [
      ...directory.map(({ key, activate }) => ({ source: "wordpress.org" as const, slug: key, name: key, activate })),
      ...copies.map((copy, index) => ({
        source: "upload" as const, slug: copy.slug, name: copy.name, activate: defaults[index]!.activate, upload: copy.id,
      })),
      ...claimed.map((upload, index) => ({
        source: "upload" as const, slug: upload.slug, name: upload.name, activate: uploads[index]!.activate, upload: upload.id,
      })),
    ];
    try {
      return {
        job: startWpJob({
          jobsDir: paths.jobsDir, task: "new-site-plugins", domains: [domain], plugins: plan, chosenBy: asUser,
          // Under the lock, so a creation logged after this is the one this job waits for.
          ...(asUser ? { eventsAfter: String(latestEventId(paths)) } : {}),
          ...(twoFactor ? { twoFactor: JSON.stringify(twoFactor) } : {}),
          actionBinary: paths.actionBinary, start: options.startJob,
        }),
        ...(twoFactor ? { twoFactor: twoFactorSetup(domain, twoFactor) } : {}),
      };
    } catch (error) {
      releaseUploads(paths.uploadsDir, claimed.map((upload) => upload.id));
      removeUploads(paths.uploadsDir, copies.map((copy) => copy.id));
      throw error;
    }
  });
}

const NEW_SITE_SETTINGS_USAGE = "'new-site-settings' takes --site-managers=true|false, --two-factor=true|false and --password-manager=none|bitwarden";

/**
 * `new-site-settings [--site-managers=…] [--two-factor=…] [--password-manager=…]`:
 * an administrator's; what is not named keeps its value, and a file that
 * cannot be read is replaced from the defaults. The manager renders the
 * templates again once it is saved.
 */
function saveNewSiteSettings(paths: WpToolsActionPaths, rest: string[]): { newSiteAccess: WpNewSiteAccess } {
  const change: Partial<WpNewSiteAccess> = {};
  for (const argument of rest) {
    const match = /^--(site-managers|two-factor|password-manager)=(.*)$/.exec(argument);
    if (!match) failAction(NEW_SITE_SETTINGS_USAGE);
    const [, name, value] = match;
    if (name === "password-manager") {
      if (!isPasswordManager(value) || change.passwordManager !== undefined) failAction(NEW_SITE_SETTINGS_USAGE);
      change.passwordManager = value;
      continue;
    }
    const key = name === "site-managers" ? "siteManagers" : "twoFactor";
    if ((value !== "true" && value !== "false") || change[key] !== undefined) failAction(NEW_SITE_SETTINGS_USAGE);
    change[key] = value === "true";
  }
  if (!Object.keys(change).length) failAction(NEW_SITE_SETTINGS_USAGE);
  if (!existsSync(paths.configFile)) failAction("WordPress Tools must be enabled before changing the new-site settings");
  let current: WpNewSiteAccess = { ...DEFAULT_NEW_SITE_ACCESS };
  try { current = readNewSiteAccess(paths.newSiteAccessState); } catch { /* replaced below */ }
  const newSiteAccess = { ...current, ...change };
  saveNewSiteAccess(paths.newSiteAccessState, newSiteAccess);
  return { newSiteAccess };
}

/** What the page a new site lands on is told about its job: no upload ids, no log. */
export interface NewSiteStatus {
  id: string;
  domain: string;
  state: string;
  step: string;
  error: string;
  completed: number;
  total: number;
  site: string;
  result: WpJobView["result"];
}

/**
 * `new-site-status --job=<id> [--as-user=<u>]`. A site manager is told only
 * about a job they recorded themselves, which is the site they just created;
 * any other id reads as one that does not exist.
 */
function newSiteStatus(paths: WpToolsActionPaths, rest: string[]): { job: NewSiteStatus } {
  let id = "";
  let asUser = "";
  for (const argument of rest) {
    if (argument.startsWith("--job=") && !id) id = validateJobId(argument.slice("--job=".length)) ?? "";
    else if (argument.startsWith("--as-user=") && !asUser) asUser = asUserArgument(argument.slice("--as-user=".length));
    else failAction(`unexpected argument '${argument}'`);
  }
  if (!id) failAction("'new-site-status' takes --job=<id>");
  if (asUser) {
    const db = openPanelDatabase(paths.panelDb, true, 1000);
    try { if (panelUserRole(db, asUser) !== "ROLE_SITE_MANAGER") failAction("no such job"); }
    finally { db.close(); }
  }
  const view = wpJobView(paths.jobsDir, id);
  if (!view || view.task !== "new-site-plugins" || (asUser && view.chosenBy !== asUser)) failAction("no such job");
  const { state, step, error, completed, total, site, result } = view;
  return { job: { id, domain: view.domains[0] ?? "", state, step, error, completed, total, site, result } };
}

/**
 * `new-site-access [--as-user=<u>]`: whether this caller may use the form's
 * Plugins row, and upload to it. The manager asks before searching
 * WordPress.org for a site manager, since only root can read the switch.
 */
function newSiteAccess(paths: WpToolsActionPaths, rest: string[]): { uploads: boolean; automatic: string[] } {
  const asUser = rest.length === 1 && rest[0]!.startsWith("--as-user=") ? asUserArgument(rest[0]!.slice("--as-user=".length))
    : rest.length ? failAction("'new-site-access' takes only --as-user") : "";
  if (!existsSync(paths.configFile)) failAction("WordPress Tools is not enabled");
  if (asUser) siteManagerMayChoose(paths, asUser);
  return { uploads: !asUser, automatic: automaticPlugins(paths) };
}

/** Plugins an automation policy that is on installs on every new site, so the form does not offer them. */
function automaticPlugins(paths: WpToolsActionPaths): string[] {
  const safely = <T>(read: () => T): T | null => {
    try { return read(); } catch { return null; }
  };
  const varnish = safely(() => readVarnishState(paths.varnishState));
  const mainwp = safely(() => readMainwpState(paths.mainwpState));
  return [
    ...(varnish?.enabled ? [CLP_VARNISH_PLUGIN] : []),
    ...(mainwp?.enabled && !mainwp.cleanup ? [MAINWP_CHILD_PLUGIN] : []),
  ];
}

// --- default plugins for the new-site form --------------------------------

/** What one account's form starts with, and the plugins automation installs instead. */
export interface AccountPluginDefaults {
  server: DefaultPlugin[];
  /** The account's own default; null while it follows the server's. */
  account: DefaultPlugin[] | null;
  automatic: string[];
}

function storedDefaults(paths: WpToolsActionPaths): PluginDefaults {
  try { return readPluginDefaults(paths.pluginDefaultsState); }
  catch { failAction("the default plugins cannot be read; an administrator can save the server's default again"); }
}

/** A list to save as a default, without a plugin automation installs on every new site. */
function defaultsToSave(paths: WpToolsActionPaths, value: unknown): DefaultPlugin[] {
  let plugins: DefaultPlugin[];
  try { plugins = defaultPluginList(value); }
  catch (error) { failAction(errorMessage(error)); }
  const automatic = automaticPlugins(paths).find((slug) => plugins.some((plugin) => plugin.slug.toLowerCase() === slug));
  if (automatic) failAction(`${automatic} is installed on new sites by WordPress Tools' automation, so it cannot be a default while that is on`);
  return plugins;
}

/**
 * The account an own-account verb is for, named by the gateway from the panel
 * session itself: an active administrator, or an active site manager while an
 * administrator allows site managers the form's Plugins row.
 */
function defaultsAccount(paths: WpToolsActionPaths, verb: string, rest: string[]): string {
  const user = rest.length === 1 ? /^--panel-user=(.*)$/.exec(rest[0]!)?.[1] : undefined;
  if (user === undefined || !PANEL_USER_NAME_RE.test(user)) failAction(`'${verb}' takes only --panel-user`);
  if (!existsSync(paths.configFile)) failAction("WordPress Tools is not enabled");
  const role = accountRole(paths, user);
  if (role === "ROLE_SITE_MANAGER") siteManagersAllowed(paths);
  else if (role !== "ROLE_ADMIN") failAction("only administrators and site managers choose plugins for new sites");
  return user;
}

function accountView(paths: WpToolsActionPaths, state: PluginDefaults, user: string): AccountPluginDefaults {
  return { server: state.server, account: accountDefault(state, user), automatic: automaticPlugins(paths) };
}

/**
 * `save-my-new-site-defaults --panel-user=<u>`, with `{"plugins": [...]}` on
 * stdin for the account's own default, or `{"plugins": null}` to follow the
 * server's again.
 */
function saveMyNewSiteDefaults(paths: WpToolsActionPaths, rest: string[], input: string): AccountPluginDefaults {
  const user = defaultsAccount(paths, "save-my-new-site-defaults", rest);
  const body = parseJsonRequest(input, 16 * 1024);
  const plugins = body.plugins === null ? null : defaultsToSave(paths, body.plugins);
  return withFileLockSync(paths.pluginDefaultsLockFile, 15, "another default is being saved", () => {
    const stored = storedDefaults(paths);
    let own = plugins;
    try { own = plugins && defaultsToSave(paths, withKeptZips(plugins, stored.server)); }
    catch (error) { failAction(errorMessage(error)); }
    const state = withAccountDefault(stored, user, own);
    savePluginDefaults(paths.pluginDefaultsState, state);
    return accountView(paths, state, user);
  });
}

/** The default is saved by now, so what cannot be deleted is left for repair. */
function deleteLeftovers(remove: () => void): void {
  try { remove(); }
  catch (error) { stdio.err(`[wp-tools] WARN: old plugin zips were not deleted: ${errorMessage(error)}\n`); }
}

/**
 * `new-site-defaults`, with `{"plugins": [...]}` on stdin: the server's
 * default, an administrator's. A `zip` is one the default already has, or a
 * finished upload, which is kept from then on.
 */
function saveServerDefaults(paths: WpToolsActionPaths, rest: string[], input: string): { pluginDefaults: { server: DefaultPlugin[]; automatic: string[] } } {
  if (rest.length) failAction("'new-site-defaults' takes its plugins on stdin");
  if (!existsSync(paths.configFile)) failAction("WordPress Tools must be enabled before choosing default plugins");
  const wanted = defaultsToSave(paths, parseJsonRequest(input, 16 * 1024).plugins);
  return withFileLockSync(paths.pluginDefaultsLockFile, 15, "another default is being saved", () => {
    // Saving the server's default is also how an administrator replaces a file that cannot be read.
    let before: PluginDefaults = { server: [], accounts: [] };
    try { before = readPluginDefaults(paths.pluginDefaultsState); } catch { /* replaced below */ }
    const save = (adopted: DefaultPlugin[]) => {
      // Checked again, now with the zips' own folder names.
      const server = defaultsToSave(paths, withKeptZips(wanted, [...before.server, ...adopted]));
      const accounts = before.accounts.map(({ user, plugins }) => ({ user, plugins: followServerZips(plugins, server) }));
      savePluginDefaults(paths.pluginDefaultsState, { server, accounts });
      return { pluginDefaults: { server, automatic: automaticPlugins(paths) } };
    };
    const known = new Set(before.server.map((plugin) => plugin.zip));
    const fresh = wanted.flatMap((plugin) => plugin.zip && !known.has(plugin.zip) ? [plugin.zip] : []);
    try {
      const saved = fresh.length ? withFileLockSync(paths.pluginsLockFile, 15, "a plugin upload is still being saved", () => {
        const adopted = adoptUploads(wanted, before.server, paths.uploadsDir, paths.defaultZipsDir);
        try {
          const done = save(adopted);
          deleteLeftovers(() => removeUploads(paths.uploadsDir, fresh));
          return done;
        } catch (error) {
          for (const { zip } of adopted) rmSync(defaultZip(paths.defaultZipsDir, zip!), { force: true });
          throw error;
        }
      }) : save([]);
      deleteLeftovers(() => pruneDefaultZips(paths.defaultZipsDir, saved.pluginDefaults.server));
      return saved;
    } catch (error) {
      failAction(errorMessage(error));
    }
  });
}

/** Accounts CloudPanel no longer has lose their own default, so a new account of that name starts from the server's. */
function pruneAccountDefaults(paths: WpToolsActionPaths): void {
  if (!existsSync(paths.pluginDefaultsState) && !existsSync(paths.defaultZipsDir)) return;
  withFileLockSync(paths.pluginDefaultsLockFile, 15, "another default is being saved", () => {
    const state = readPluginDefaults(paths.pluginDefaultsState);
    pruneDefaultZips(paths.defaultZipsDir, state.server);
    if (!state.accounts.length) return;
    const db = openPanelDatabase(paths.panelDb, true, 1000);
    let users: Set<string>;
    try { users = new Set(db.query<{ user_name: string }, []>("SELECT user_name FROM user;").all().map((row) => row.user_name)); }
    finally { db.close(); }
    // A panel that lists no account is taken for a bad read.
    if (!users.size) return;
    const accounts = state.accounts.filter((entry) => users.has(entry.user));
    if (accounts.length !== state.accounts.length) savePluginDefaults(paths.pluginDefaultsState, { ...state, accounts });
  });
}

function runNewSiteJob(
  paths: WpToolsActionPaths, view: WpJobView, options: WpToolsActionOptions,
  onProgress: (progress: { completed: number; total: number; site: string }) => void, step: (text: string) => void,
) {
  const dir = jobDir(paths.jobsDir, view.id);
  const superseded = () => jobGet(dir, "superseded") === "1";
  const twoFactor = storedTwoFactor(jobGet(dir, "twoFactor"));
  // However the job ends, the secret has nothing left to do here.
  const forget = () => { if (twoFactor) jobSet(dir, "twoFactor", JSON.stringify({ user: twoFactor.user })); };
  if (!existsSync(paths.configFile)) {
    forget();
    failAction("WordPress Tools is not enabled");
  }
  return runNewSitePlugins({
    runuser: paths.runuser,
    uploadsDir: paths.uploadsDir,
    domain: view.domains[0]!,
    plugins: view.plugins,
    twoFactor,
    chosenAt: view.createdAt,
    chosenBy: view.chosenBy,
    lookup: () => newSiteLookup(paths, view.domains[0]!, Number.parseInt(jobGet(dir, "eventsAfter") || "-1", 10)),
    superseded,
    // Under the lock a later submission takes to supersede this one, so either
    // it sees this job installing, or this job sees it was replaced.
    begin: () => withFileLockSync(paths.pluginsLockFile, 30, "a plugin choice is still being saved", () => {
      if (superseded()) return false;
      jobSet(dir, "phase", "installing");
      return true;
    }),
    enabled: () => existsSync(paths.configFile),
    deadline: Date.now() + JOB_BUDGET_MS,
  }, options, onProgress, step).finally(forget);
}

/** A job's two-factor plan, or null once its secret is spent or it never had one. */
function storedTwoFactor(value: string): TwoFactorPlan | null {
  if (!value) return null;
  try {
    const plan = JSON.parse(value) as Partial<TwoFactorPlan>;
    return typeof plan.user === "string" && WP_ADMIN_USER_RE.test(plan.user) && typeof plan.secret === "string" && TOTP_SECRET_RE.test(plan.secret)
      ? { user: plan.user, secret: plan.secret } : null;
  } catch {
    return null;
  }
}

/** systemd's half: wait for the policy's lock, which a timer pass may hold, then do the work. */
async function runJob(paths: WpToolsActionPaths, id: string, options: WpToolsActionOptions): Promise<WpJobView | null> {
  await runWpJob(paths.jobsDir, id, async (view, onProgress, step) => {
    const { task, domains } = view;
    if (task === "new-site-plugins") return runNewSiteJob(paths, view, options, onProgress, step);
    const varnish = policyOf(task) === "varnish";
    const lock = varnish ? paths.varnishLockFile : paths.mainwpLockFile;
    const busy = varnish ? "a WordPress Varnish change is still running" : "a MainWP change is still running";
    return withFileLock(lock, JOB_LOCK_WAIT_SECONDS, busy, async () => {
      if (!existsSync(paths.configFile)) failAction("WordPress Tools is not enabled");
      const deadline = Date.now() + JOB_BUDGET_MS;
      const progressed = { ...options, onProgress };
      const targets = domains.length ? { targets: domains } : {};
      if (task === "varnish-check") return syncVarnish(varnishRun(paths, { deadline, ...targets }), progressed);
      if (task === "varnish-install") return syncVarnish(varnishRun(paths, { deadline, domain: domains[0] }), progressed);
      if (task === "mainwp-check") return syncMainwpAll(mainwpRun(paths, { deadline, ...targets }), progressed);
      if (task === "mainwp-connect") return syncMainwpAll({ ...mainwpRun(paths, { deadline, targets: domains }), connect: true }, progressed);
      return syncMainwpAll(mainwpRun(paths, { deadline }), progressed, true);
    });
  });
  // A new site this policy's job kept waiting, or one whose check this was, is checked again now.
  try {
    const { failed } = await reconcileWpNewSites(options, "job");
    for (const failure of failed) stdio.err(`[wp-tools] WARN: ${failure}\n`);
  } catch (error) {
    stdio.err(`[wp-tools] WARN: new sites were not checked again: ${errorMessage(error)}\n`);
  }
  return wpJobView(paths.jobsDir, id);
}

function scrubTwoFactorSecret(dir: string): void {
  const plan = storedTwoFactor(jobGet(dir, "twoFactor"));
  if (plan) jobSet(dir, "twoFactor", JSON.stringify({ user: plan.user }));
}

/** Expired job records and plugin uploads go, and a job whose runner died is marked failed. */
export function pruneWpJobs(options: WpToolsActionOptions = {}): void {
  const paths = pathsFor(options);
  pruneUploads(paths.uploadsDir);
  try {
    pruneAccountDefaults(paths);
  } catch (error) {
    stdio.err(`[wp-tools] WARN: default plugins were not pruned: ${errorMessage(error)}\n`);
  }
  pruneJobs({
    addon: "wp-tools",
    jobsDir: paths.jobsDir,
    retentionDays: JOB_RETENTION_DAYS,
    stuckMessage: "the job stopped without recording a result",
    onStuck: (id) => scrubTwoFactorSecret(jobDir(paths.jobsDir, id)),
  });
  for (const id of listJobIds(paths.jobsDir)) {
    const dir = jobDir(paths.jobsDir, id);
    if (!isActiveJobState(jobGet(dir, "state"))) scrubTwoFactorSecret(dir);
  }
}

export async function executeWpToolsAction(
  argv: string[],
  options: WpToolsActionOptions = {},
): Promise<unknown> {
  if ((options.processUid ?? process.getuid?.()) !== 0) failAction("WordPress Tools actions must run as root");
  const paths = pathsFor(options);
  if (argv[0] === "start") return startJob(paths, argv.slice(1), options);
  if (argv[0] === "new-site") return recordNewSite(paths, argv.slice(1), options);
  if (argv[0] === "new-site-status") return newSiteStatus(paths, argv.slice(1));
  if (argv[0] === "new-site-access") return newSiteAccess(paths, argv.slice(1));
  if (argv[0] === "my-new-site-defaults") {
    const user = defaultsAccount(paths, "my-new-site-defaults", argv.slice(1));
    return accountView(paths, storedDefaults(paths), user);
  }
  if (argv[0] === "save-my-new-site-defaults") return saveMyNewSiteDefaults(paths, argv.slice(1), options.input ?? await Bun.stdin.text());
  if (argv[0] === "new-site-defaults") return saveServerDefaults(paths, argv.slice(1), options.input ?? await Bun.stdin.text());
  // An administrator's; the manager renders the templates again once it is saved.
  if (argv[0] === "new-site-settings") return saveNewSiteSettings(paths, argv.slice(1));
  if (argv[0] === "plugin-upload") return uploadPart(paths, argv.slice(1), options.input ?? await Bun.stdin.text());
  if (argv[0] === "plugin-discard") return discard(paths, argv.slice(1));
  if (argv[0] === "run") return runJob(paths, jobIdArgument(argv.slice(1)), options);
  if (argv[0] === "job") {
    const id = jobIdArgument(argv.slice(1));
    const view = wpJobView(paths.jobsDir, id);
    if (!view) failAction(`no such job: ${id}`);
    return { job: view, log: readJobLog(jobDir(paths.jobsDir, id)) };
  }
  if (argv[0]?.startsWith("mainwp-")) {
    return withFileLock(paths.mainwpLockFile, 15, "a MainWP change is still running", () => {
      if (!existsSync(paths.configFile)) failAction("WordPress Tools must be enabled before a MainWP action");
      return mainwpAction(mainwpRun(paths), argv, options, options.domainValidator ?? ((value) => validateDomain(value)));
    });
  }
  const { verb, domain, asUser, clientIp, addBypass: bypass, allowBasicAuth, enabled } = parseAction(argv, options);
  if (verb === "sync") return syncPolicies(options);

  if (verb === "sites") {
    // The optional feature's state must not take sign-in down with it.
    let varnish: WpVarnishState = { enabled: false, sites: {} };
    let varnishError = "";
    try {
      varnish = readVarnishState(paths.varnishState);
    } catch (error) {
      varnishError = `${paths.varnishState} cannot be read: ${errorMessage(error)}`;
    }
    let mainwp = mainwpView(emptyMainwpState());
    let mainwpError = "";
    try {
      mainwp = mainwpView(readMainwpState(paths.mainwpState));
    } catch (error) {
      mainwpError = `${paths.mainwpState} cannot be read: ${errorMessage(error)}`;
    }
    let jobs: WpJobs = { varnish: null, mainwp: null };
    let newSites: WpJobView[] = [];
    try {
      jobs = activeWpJobs(paths.jobsDir);
      newSites = newSiteJobs(paths.jobsDir);
    } catch {
      // A job the page cannot see still finishes; the page only loses its progress.
    }
    let domainLink: WpDomainLink = { ...DEFAULT_DOMAIN_LINK };
    let domainLinkError = "";
    try {
      domainLink = readDomainLink(paths.domainLinkState);
    } catch (error) {
      domainLinkError = `${paths.domainLinkState} cannot be read: ${errorMessage(error)}`;
    }
    let newSiteAccess: WpNewSiteAccess = { ...DEFAULT_NEW_SITE_ACCESS };
    let newSiteAccessError = "";
    try {
      newSiteAccess = readNewSiteAccess(paths.newSiteAccessState);
    } catch (error) {
      newSiteAccessError = `${paths.newSiteAccessState} cannot be read: ${errorMessage(error)}`;
    }
    const pluginDefaults = { server: [] as DefaultPlugin[], automatic: automaticPlugins(paths) };
    let pluginDefaultsError = "";
    try {
      pluginDefaults.server = readPluginDefaults(paths.pluginDefaultsState).server;
    } catch (error) {
      pluginDefaultsError = `${paths.pluginDefaultsState} cannot be read: ${errorMessage(error)}`;
    }
    let wpCron: WpCronState = { enabled: false, sites: {} };
    let wpCronError = "";
    try {
      wpCron = readWpCronState(paths.wpCronState);
    } catch (error) {
      wpCronError = `${paths.wpCronState} cannot be read: ${errorMessage(error)}`;
    }
    return {
      sites: wordpressSites(paths, varnish), varnish, varnishError, mainwp, mainwpError, domainLink, domainLinkError, jobs, newSites,
      newSiteAccess, newSiteAccessError, pluginDefaults, pluginDefaultsError, wpCron, wpCronError,
    };
  }
  // The manager renders the templates again once this is saved; nothing here
  // touches them.
  if (verb === "domain-link-settings") {
    if (!existsSync(paths.configFile)) failAction("WordPress Tools must be enabled before changing the domain link");
    const domainLink = { signIn: enabled! };
    saveDomainLink(paths.domainLinkState, domainLink);
    return { domainLink };
  }
  if (verb === "varnish-sync") return reconcileWpVarnish(options);
  // Saved, then the pass is queued at once rather than at the next 15 minutes.
  if (verb === "wp-cron-settings") {
    const wpCron = await withFileLock(paths.wpCronLockFile, 15, "a WP-Cron change is still running", async () => {
      if (!existsSync(paths.configFile)) failAction("WordPress Tools must be enabled before changing WP-Cron");
      const state = readWpCronState(paths.wpCronState);
      state.enabled = enabled!;
      saveWpCronState(paths.wpCronState, state);
      return state;
    });
    let queued = false;
    try {
      queued = (options.queuePass ?? (() => queueAddonPass({ addon: "wp-tools", verb: "sync", description: "WordPress plugin policies", runtime: 180 })))();
    } catch {
      // The repair timer queues it within 15 minutes.
    }
    return { wpCron, queued };
  }
  if (verb === "varnish-settings" || verb === "varnish-install") {
    return withFileLock(paths.varnishLockFile, 15, "a WordPress Varnish change is still running", async () => {
      if (!existsSync(paths.configFile)) failAction("WordPress Tools must be enabled before a Varnish action");
      if (verb === "varnish-install") return syncVarnish(varnishRun(paths, { domain }), options);
      const state = readVarnishState(paths.varnishState);
      pruneVarnishState(state, varnishRun(paths).domains);
      state.enabled = enabled!;
      saveVarnishState(paths.varnishState, state);
      return { varnish: state };
    });
  }
  // Whether a site's pages should offer the sign-in. CloudPanel's site pages
  // have no application to go on, so they ask; the answer is the same disk
  // check a sign-in makes, for a site the caller could sign in to.
  if (verb === "site-kind") {
    if (!existsSync(paths.configFile)) failAction("WordPress Tools is not enabled");
    if (asUser && !mayManageSite(paths, asUser, domain)) failAction("that site is not yours to sign in to");
    const site = resolvedSites(paths).find((candidate) => candidate.row.domain_name === domain);
    return { wordpress: Boolean(site && isWordPress(site.root)) };
  }
  // Both writing paths take the sign-in lock: a sign-in that ran while the
  // addon was being withdrawn would put a loader back into a site it had just
  // left. Remove takes the MainWP lock first, matching withdrawal's lock order,
  // so it cannot remove the shared loader while a MainWP pass writes a guard.
  if (verb === "remove") {
    return withFileLock(paths.mainwpLockFile, 15, "a MainWP change is still running", () =>
      withFileLock(paths.lockFile, 30, "a WordPress sign-in change is still running", async () =>
        removeWpLogin(paths)));
  }
  // An administrator's request arrives without a name and is not narrowed;
  // every other session names itself and is held to the sites CloudPanel shows
  // it. The check is here rather than at the manager because only this side can
  // read the panel's database.
  if (asUser && !mayManageSite(paths, asUser, domain)) {
    failAction("that site is not yours to sign in to");
  }
  return withFileLock(paths.lockFile, 5, "a WordPress sign-in change is still running", async () => {
    if (!existsSync(paths.configFile)) failAction("WordPress Tools is not enabled");
    // Maintenance answers in Nginx, before WordPress could read the secret, so
    // a secret minted for a browser it turns away is one nobody can use.
    const site = wordpressSite(paths, domain);
    const maintenance = existsSync(paths.maintenanceConfig) && maintenanceBlocks(paths.maintenance, domain, clientIp);
    if (maintenance && !bypass) return maintenanceReply(domain, clientIp, !asUser);
    const basicAuth = basicAuthBlocks(paths, domain, clientIp);
    if (basicAuth && !allowBasicAuth) return basicAuthReply(domain, clientIp, !asUser, () => basicAuthRewritable(paths, domain));
    // Mint before taking CloudPanel's write lock; an unused token expires on its own.
    const login = mintWpLogin(paths, site, options);
    if (basicAuth) await withBasicAuthBypass(paths, domain, clientIp, options.run, options.reloadNginx);
    if (maintenance) await addBypass(paths.maintenance, domain, clientIp);
    return login;
  });
}

export async function runWpToolsAction(
  argv: string[],
  options: WpToolsActionOptions = {},
): Promise<number> {
  const emit = options.emitReply !== false;
  return replyToAction("wp-tools", emit, async () => {
    if (argv[0] !== "watch-job") return executeWpToolsAction(argv, options);
    if ((options.processUid ?? process.getuid?.()) !== 0) failAction("WordPress Tools actions must run as root");
    const paths = pathsFor(options);
    const id = jobIdArgument(argv.slice(1));
    const dir = jobDir(paths.jobsDir, id);
    if (!wpJobView(paths.jobsDir, id)) failAction(`no such job: ${id}`);
    await watchJobRecord({
      dir,
      read: () => ({ job: wpJobView(paths.jobsDir, id), log: readJobLog(dir) }),
      emit: (data) => { if (emit) emitActionOk(data); },
    });
    return REPLIED;
  });
}
