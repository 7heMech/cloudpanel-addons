import { errorMessage } from "../../lib/errors";
import { LOCK_DIR, PANEL_DB, addonStateDir, CLI_BIN, PANEL_IDENTITY_PATH, DISTRO_NGINX_SITES_DIR } from "../../lib/paths";
import { hasSite, readPanelSiteDomains, withPanelDb, withoutStandIns } from "../../lib/panel-db";
import { connectedDatabase, databaseProblem, evaluatedDatabase, runForSite } from "./clone-database";
import { STAGER_VERBS } from "./verbs";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, readSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isCompleteZip } from "./complete-zip";
import { copyMail, holdCloneMail, setCopyMail, syncCopyMail, type CopyMailPaths, type FinishedClone } from "./mail";
import { writeFileAtomic } from "../../lib/atomic-write";
import { learnVhostMapContent, managedVhostLines, moveSiteRoot, renderVhostBodyResult, replaceSiteVhost, withCloudPanelPlaceholders } from "../../lib/site-vhost";
import {
  diagnostic, emitJob, failJob as failStoredJob, findOlderThan, forwardCommandOutput, isActiveJobState, isTerminalJobState,
  JobFailure, jobCommonFields, jobDir, jobGet, jobSet, jobTimestamp, listJobIds, markJobRunning, pruneJobs,
  queueJob, readJobResult, recordJobFailure, requireJobDir, runStdoutAsDiagnostic, setJobStep,
  startJobTranscript, jobViews, watchJob, writeJobResult,
} from "../../lib/job-store";
import {
  ActionFailure, DELEGATED_FLAG_NAMES, emitActionOk, failAction, parseActionFlags,
  parseDelegatedFlags, reportActionFailure, requireRoot,
} from "../../lib/action";
import { acquireFileLock, tryAcquireFileLockSync, type FileLockHandle } from "../../lib/file-lock";
import { dbNameFor, dbUserFor, replaceSiteUserPassword, siteUserFor, siteUserTaken } from "../../lib/site-user";
import { readPanelIdentity, validateDomain } from "../../lib/panel-identity";
import { isDirectory, isRegularFile, randomSitePassword, readable, readFlatJsonField } from "../../lib/files";
import { commandOutput, runCommand, type CommandResult } from "../../lib/command";
import { at, existsNoFollow, removeNoFollow } from "../../lib/no-follow";
import { diskShortage, diskUse, type DiskNeed } from "../../lib/disk-space";
import { failureOf } from "../../lib/site-room";
import { databaseFiles, mysqlDataDir } from "../../lib/site-storage";
import { validateEmail, validateFlag, validateJob, validateMfa, validatePort } from "../../lib/validate";
import { STAGER_SITE_TYPES } from "../../lib/delegated-addons";
import { serverRefusal } from "../instatic/app/tags";
import { newSiteStorage } from "../resource-limits/action";
import { usedText } from "../resource-limits/storage-rules";
import { ACCESS_FILE, authorizeDelegatedAction, effectiveAddonAccess, readAccessPolicy } from "../../lib/delegated-access";

export { learnVhostMapContent, renderVhostBodyResult, type VhostMapResult } from "../../lib/site-vhost";

const JOB_RETENTION_DAYS = 14;

type StagerVerb = keyof typeof STAGER_VERBS;

/**
 * What the live site owns and a promote must not replace with the staging
 * site's copy.
 *
 * The configuration files carry the live database credentials and key
 * material (the staging copy's would point the live site at the staging
 * database), and a document root with no `wp-config.php` is a WordPress that
 * offers its installer to whoever asks, so they are copied into the staged
 * root before it goes live. `wp-content/uploads` holds what visitors sent the
 * live site and can be gigabytes, so it is moved onto the new root after the
 * switch; a moment without it costs images, not a site.
 */
const PRESERVED_COPIED = ["wp-config.php", ".env"] as const;
const PRESERVED_MOVED = ["wp-content/uploads"] as const;
/** What `php artisan config:cache` writes. Laravel reads it instead of the `.env`, so it belongs to the site it was made on. */
const LARAVEL_CACHED_CONFIG = "bootstrap/cache/config.php";

export interface StagerActionPaths {
  lockDir: string;
  dataBaseDir: string;
  jobsDir: string;
  panelDb: string;
  clpctl: string;
  panelIdentityFile: string;
  nginxVhostDir: string;
  instaticDataDir: string;
  actionBinary: string;
  tempDir: string;
  sqlite3: string;
  /** Only for a test; the server says where it keeps its databases. */
  mysqlDir?: string;
  mail?: Partial<CopyMailPaths>;
  accessFile?: string;
  emitReply?: boolean;
}

const DEFAULT_STAGER_ACTION_PATHS: StagerActionPaths = {
  lockDir: LOCK_DIR,
  dataBaseDir: addonStateDir("stager"),
  jobsDir: `${addonStateDir("stager")}/jobs`,
  panelDb: PANEL_DB,
  clpctl: "/usr/bin/clpctl",
  panelIdentityFile: PANEL_IDENTITY_PATH,
  nginxVhostDir: DISTRO_NGINX_SITES_DIR,
  instaticDataDir: addonStateDir("instatic"),
  actionBinary: CLI_BIN,
  tempDir: "/tmp",
  sqlite3: "sqlite3",
};

interface ParsedStagerAction {
  verb: StagerVerb;
  source: string;
  target: string;
  domain: string;
  job: string;
  tls: string;
  port: string;
  email: string;
  targetEmail: string;
  /** Whether `set-mail` holds the copy's mail. */
  hold: string;
  asUser: string;
  accessLevel: "" | "read" | "write";
  previewUser: string;
}

interface StagerActionOptions {
  paths?: Partial<StagerActionPaths>;
  /** Defaults to true for CLI callers. */
  emitReply?: boolean;
  /** Test-only process identity override; CLI and gateway callers omit it. */
  rootUid?: number;
  /** Test-only owner uid override for access.json verification; production always uses 0. */
  accessRootUid?: number;
}

interface SiteRow {
  type: string;
  user: string;
  root: string;
  application: string;
}

interface InstaticBackend {
  port: string;
  tag: string;
}

let instaticReject = "";

interface JobResult {
  siteType: string;
  siteUser: string;
  phpVersion: string;
  vhostTemplate: string;
  vhostCarried: boolean;
  database: { source: string; name: string; user: string; password: string } | null;
  instatic: { port: number; tag: string; email: string; password: string } | null;
  notes: string[];
}

interface JobView {
  id: string;
  kind: string;
  source: string;
  target: string;
  port: number;
  state: string;
  step: string;
  error: string;
  createdAt: string;
  startedAt: string;
  finishedAt: string;
  result: unknown;
  panelSite: boolean | null;
  sourcePanelSite: boolean | null;
}

function pathsFor(options?: StagerActionOptions): StagerActionPaths {
  return {
    ...DEFAULT_STAGER_ACTION_PATHS,
    ...options?.paths,
    emitReply: options?.emitReply !== false,
  };
}

const mailPaths = (paths: StagerActionPaths): Partial<CopyMailPaths> => ({ panelDb: paths.panelDb, ...paths.mail });

function emitStagerOk(paths: StagerActionPaths, data: unknown): void {
  if (paths.emitReply !== false) emitActionOk(data);
}

function parseAction(argv: string[], paths: StagerActionPaths): ParsedStagerAction {
  if (argv.length === 0) {
    failAction("usage: clp-addons action stager {sites|describe|clone|run|job|watch-job|jobs|mail|set-mail|prune} [options]");
  }
  const verb = argv[0] as string;
  const { values } = parseActionFlags(argv.slice(1), {
    values: ["--source", "--target", "--domain", "--job", "--tls", "--port", "--email", "--target-email", "--hold", ...DELEGATED_FLAG_NAMES],
  });
  let source = values["--source"] ?? "";
  let target = values["--target"] ?? "";
  let domain = values["--domain"] ?? "";
  let job = values["--job"] ?? "";
  const tls = values["--tls"] ?? "no";
  const port = values["--port"] ?? "";
  const email = values["--email"] ?? "";
  const targetEmail = values["--target-email"] ?? "";
  const hold = values["--hold"] ?? "";
  const delegated = parseDelegatedFlags(values);

  switch (verb) {
    case "sites":
    case "jobs":
    case "mail":
    case "prune":
      break;
    case "describe":
      domain = validateDomain(domain, paths.panelIdentityFile, "domain");
      break;
    case "set-mail":
      domain = validateDomain(domain, paths.panelIdentityFile, "domain");
      validateFlag(hold, "hold");
      break;
    case "clone":
      source = validateDomain(source, paths.panelIdentityFile, "source");
      target = validateDomain(target, paths.panelIdentityFile, "target");
      validateFlag(tls, "tls");
      if (port) validatePort(port);
      if (email) validateEmail(email);
      break;
    case "promote":
      source = validateDomain(source, paths.panelIdentityFile, "source");
      target = validateDomain(target, paths.panelIdentityFile, "target");
      if (email) validateEmail(email);
      if (targetEmail) validateEmail(targetEmail);
      break;
    case "run":
    case "job":
    case "watch-job":
      job = validateJob(job);
      break;
    default:
      failAction(`unknown verb: '${verb}'`);
  }

  if (hold && verb !== "set-mail") failAction(`${verb} does not take --hold`);
  switch (verb) {
    case "clone":
      if (domain || job || targetEmail) {
        failAction("clone takes --source, --target, --tls and, for an Instatic site, --port and --email");
      }
      break;
    case "promote":
      if (domain || job || tls !== "no" || port) {
        failAction("promote takes --source, --target and, for an Instatic site, --email and --target-email");
      }
      break;
    case "describe":
      if (source || target || job || tls !== "no" || port || email || targetEmail) failAction("describe takes only --domain");
      break;
    case "set-mail":
      if (source || target || job || tls !== "no" || port || email || targetEmail) failAction("set-mail takes only --domain and --hold");
      break;
    case "run":
    case "job":
    case "watch-job":
      if (source || target || domain || tls !== "no" || port || email || targetEmail) failAction(`${verb} takes only --job`);
      break;
    case "sites":
    case "jobs":
    case "mail":
    case "prune":
      if (source || target || domain || job || tls !== "no" || port || email || targetEmail) {
        failAction(`${verb} takes no arguments`);
      }
      break;
  }

  if (delegated.asUser && ["prune", "run", "mail", "set-mail"].includes(verb)) failAction(`${verb} does not accept --as-user`);
  if (delegated.previewUser && verb !== "sites" && verb !== "jobs" && verb !== "job") {
    failAction(`${verb} does not accept --preview-user`);
  }

  return { verb: verb as StagerVerb, source, target, domain, job, tls, port, email, targetEmail, hold, ...delegated };
}

/**
 * Work inside a site's own tree runs as that site's user. Root acting by path
 * there would follow whatever links the site has put in it, so a staging copy
 * with `wp-content` pointing at another site could have root delete or write
 * that site's files.
 */
function asSiteUser(user: string, command: string, args: string[]): CommandResult {
  return runCommand("runuser", ["-u", user, "--", command, ...args]);
}

/** Asked as the site's user, whose links may lead through the path. */
function existsForSite(user: string, path: string): boolean {
  return asSiteUser(user, "test", ["-e", path, "-o", "-L", path]).ok;
}

function readAsSiteUser(user: string, path: string): string | null {
  const read = asSiteUser(user, "cat", ["--", path]);
  return read.ok ? read.stdout : null;
}

export function writeAsSiteUser(user: string, path: string, content: string): boolean {
  // Hardened sites keep their configuration read-only, and the copy keeps that mode.
  const readOnly = asSiteUser(user, "test", ["-f", path, "-a", "!", "-w", path]).ok;
  if (readOnly && !asSiteUser(user, "chmod", ["u+w", "--", path]).ok) return false;
  try {
    return Bun.spawnSync(["runuser", "-u", user, "--", "tee", "--", path], {
      stdin: Buffer.from(content), stdout: "ignore", stderr: "pipe", env: process.env,
    }).success;
  } catch {
    return false;
  } finally {
    if (readOnly) asSiteUser(user, "chmod", ["u-w", "--", path]);
  }
}

function generatedDbPassword(): string {
  return randomBytes(24).toString("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, 24);
}

function queryPanel<T>(paths: StagerActionPaths, query: (db: Database) => T): T {
  return withPanelDb(paths.panelDb, query);
}

function siteExists(paths: StagerActionPaths, domain: string): boolean {
  try {
    return queryPanel(paths, (db) => hasSite(db, domain));
  } catch {
    return false;
  }
}

function siteRow(paths: StagerActionPaths, domain: string): SiteRow | null {
  return queryPanel(paths, (db) => {
    const row = db.query(
      "SELECT type, user, root_directory, COALESCE(application, '') AS application FROM site WHERE domain_name = ?;",
    ).get(domain) as { type?: unknown; user?: unknown; root_directory?: unknown; application?: unknown } | null;
    if (!row) return null;
    return {
      type: typeof row.type === "string" ? row.type : "",
      user: typeof row.user === "string" ? row.user : "",
      root: typeof row.root_directory === "string" ? row.root_directory : "",
      application: typeof row.application === "string" ? row.application : "",
    };
  });
}

function siteColumn(paths: StagerActionPaths, domain: string, sql: string, col: string): string {
  return queryPanel(paths, (db) => {
    const row = db.query(sql).get(domain) as Record<string, unknown> | null;
    const value = row?.[col];
    return typeof value === "string" ? value : String(value ?? "");
  });
}

const phpVersionOf = (paths: StagerActionPaths, domain: string) =>
  siteColumn(paths, domain, "SELECT p.php_version FROM php_settings p JOIN site s ON s.id = p.site_id WHERE s.domain_name = ?;", "php_version");
const databasesOf = (paths: StagerActionPaths, domain: string): string[] =>
  queryPanel(paths, (db) => db.query<{ name: string }, [string]>(
    "SELECT d.name FROM database d JOIN site s ON s.id = d.site_id WHERE s.domain_name = ? ORDER BY d.id;",
  ).all(domain).map((row) => String(row.name)));
const vhostOf = (paths: StagerActionPaths, domain: string) =>
  siteColumn(paths, domain, "SELECT vhost_template FROM site WHERE domain_name = ?;", "vhost_template");
const applicationOf = (paths: StagerActionPaths, domain: string) =>
  siteColumn(paths, domain, "SELECT COALESCE(application, '') AS application FROM site WHERE domain_name = ?;", "application");
const reverseProxyUrlOf = (paths: StagerActionPaths, domain: string) =>
  siteColumn(paths, domain, "SELECT COALESCE(reverse_proxy_url, '') AS url FROM site WHERE domain_name = ?;", "url");

function panelDomains(paths: StagerActionPaths): { readable: boolean; domains: Set<string> } {
  return readPanelSiteDomains(paths.panelDb);
}

export function applicationOk(value: string): boolean {
  return /^[A-Za-z0-9]([A-Za-z0-9 ._-]{0,62}[A-Za-z0-9])?$/.test(value);
}

function typeIsClonable(type: string): boolean {
  return (STAGER_SITE_TYPES as readonly string[]).includes(type);
}

function instaticMeta(paths: StagerActionPaths, domain: string, field: string): string {
  return readFlatJsonField(join(paths.instaticDataDir, domain, "meta.json"), field);
}

/** The copy is a new instance, and those run only versions with a server of their own. */
function requireClonableInstatic(domain: string, backend: InstaticBackend): void {
  if (serverRefusal(backend.tag)) failAction(`${domain} runs Instatic ${backend.tag}, which new sites cannot run; update it first`);
}

function instaticBackendOf(paths: StagerActionPaths, domain: string): InstaticBackend | null {
  instaticReject = "";
  try {
    if ((statSync(paths.actionBinary).mode & 0o111) === 0) {
      instaticReject = "the Instatic addon is not installed on this server, so there is no supported way to duplicate the backend";
      return null;
    }
  } catch {
    instaticReject = "the Instatic addon is not installed on this server, so there is no supported way to duplicate the backend";
    return null;
  }
  const meta = join(paths.instaticDataDir, domain, "meta.json");
  if (!isRegularFile(meta)) {
    instaticReject = "its backend is not an Instatic instance this box manages; cloning would point the staging hostname at the live application";
    return null;
  }
  const port = instaticMeta(paths, domain, "port");
  const tag = instaticMeta(paths, domain, "tag");
  if (!/^[0-9]{1,5}$/.test(port) || !/^\d+\.\d+\.\d+$/.test(tag)) {
    instaticReject = `the Instatic record for ${domain} is incomplete`;
    return null;
  }
  let url = "";
  try {
    url = reverseProxyUrlOf(paths, domain);
  } catch {
    url = "";
  }
  if (url !== `http://127.0.0.1:${port}`) {
    instaticReject = `it proxies '${url}' rather than the Instatic instance recorded for it; cloning would point the staging hostname at whatever that is`;
    return null;
  }
  return { port, tag };
}

/**
 * Exclusive creation, not "w": between the unlink and the open, "w" would
 * follow a symlink left at that name, and curl would then write the response --
 * session cookies included -- wherever it pointed.
 */
export function tempSecretFile(path: string): void {
  rmSync(path, { force: true });
  closeSync(openSync(path, "wx", 0o600));
}

/**
 * Through the atomic writer because writeFileSync applies its mode only when it
 * creates the file: writing over an existing path keeps its old permissions,
 * and the password would sit in a file anyone could read until a chmod.
 */
export function writeSecretFile(path: string, value: string): void {
  writeFileAtomic(path, value, { mode: 0o600 });
}

function jsonField(path: string, field: string): string {
  return readFlatJsonField(path, field);
}

function logLine(value: string): void {
  diagnostic(`[stager] ${value}\n`);
}

function warnLine(value: string): void {
  diagnostic(`[stager] WARN: ${value}\n`);
}

function failJob(ctx: { dir: string; failed: boolean }, message: string): never {
  ctx.failed = true;
  failStoredJob("stager", ctx.dir, message, { finishedAt: false });
}

interface RunContext {
  id: string;
  dir: string;
  paths: StagerActionPaths;
  source: string;
  target: string;
  tls: string;
  port: string;
  email: string;
  mfa: string;
  step: string;
  rollbackActive: boolean;
  failed: boolean;
  siteCreated: boolean;
  siteViaInstatic: boolean;
  dbCreated: boolean;
  dumpFile: string;
  stgDbName: string;
  stgDbUser: string;
  stgDbPass: string;
  templateName: string;
  templateStage: string;
  templateFile: string;
  vhostStage: string;
  srcPort: string;
  srcTag: string;
  exportZip: string;
  srcUser: string;
  stgUser: string;
  srcType: string;
  srcRoot: string;
  srcApp: string;
  phpVersion: string;
  srcDb: string;
  cloneApplication: string;
  vhostCarried: boolean;
  notes: string[];
}

function setStep(ctx: { dir: string; step: string }, value: string): void {
  ctx.step = value;
  setJobStep("stager", ctx.dir, value);
}

function isHostChar(code: number): boolean {
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 45;
}

function isHostLeadChar(code: number): boolean {
  return isHostChar(code) || code === 46;
}

/** Replaces `domain` bounded on the left by `[^A-Za-z0-9.-]` and on the right by `[^A-Za-z0-9-]`. */
export function replaceHostname(text: string, domain: string, replacement: string): string {
  if (!domain) return text;
  let out = "";
  let cursor = 0;
  let at = 0;
  while ((at = text.indexOf(domain, at)) !== -1) {
    const end = at + domain.length;
    const beforeOk = at === 0 || !isHostLeadChar(text.charCodeAt(at - 1));
    const afterOk = end === text.length || !isHostChar(text.charCodeAt(end));
    if (beforeOk && afterOk) {
      out += text.slice(cursor, at) + replacement;
      cursor = end;
      at = end;
    } else {
      at += 1;
    }
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function hasHostnameLeak(line: string, lowerDomain: string): boolean {
  if (!lowerDomain) return false;
  const lowerLine = line.toLowerCase();
  let at = 0;
  while ((at = lowerLine.indexOf(lowerDomain, at)) !== -1) {
    const end = at + lowerDomain.length;
    const beforeOk = at === 0 || !isHostLeadChar(lowerLine.charCodeAt(at - 1));
    const afterOk = end === lowerLine.length || !isHostChar(lowerLine.charCodeAt(end));
    if (beforeOk && afterOk) return true;
    at += 1;
  }
  return false;
}

function stripTrailingNewlines(value: string): string {
  return value.replace(/\n+$/g, "");
}

function splitRedirectBlock(body: string): { redirect: string; rest: string; malformed: boolean } {
  const lines = body.split("\n");
  if (lines.length === 0 || !/^server \{/.test(lines[0]!)) return { redirect: "", rest: body, malformed: false };
  let depth = 1;
  let redirect = false;
  const block: string[] = [`${lines[0]}\n`];
  let index = 1;
  for (; index < lines.length; index++) {
    const line = lines[index]!;
    block.push(`${line}\n`);
    depth += (line.match(/\{/g) ?? []).length;
    depth -= (line.match(/\}/g) ?? []).length;
    if (line.includes("return 301")) redirect = true;
    if (depth === 0) {
      index++;
      break;
    }
  }
  if (depth !== 0) return { redirect: "", rest: "", malformed: true };
  return redirect
    ? { redirect: block.join("").replace(/\n+$/g, ""), rest: lines.slice(index).join("\n"), malformed: false }
    : { redirect: "", rest: block.join("") + lines.slice(index).join("\n"), malformed: false };
}

function stripRedirectBlock(body: string): string {
  return splitRedirectBlock(body).rest;
}

function takeRedirectBlock(body: string): string {
  return splitRedirectBlock(body).redirect;
}

const LEADING_WS_RE = /^(\s*)/;

export function foldServerName(body: string, domain: string, replacement: string): string {
  const apex = `server_name ${domain} www1.${domain};`;
  const subdomain = `server_name ${domain};`;
  return body.split("\n").map((line) => {
    const trimmed = line.trim();
    if (trimmed === apex || trimmed === subdomain) {
      return `${LEADING_WS_RE.exec(line)![1]}${replacement}`;
    }
    return line;
  }).join("\n");
}

function generatedServerName(body: string, domain: string): string {
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (line === `server_name ${domain};` || line === `server_name ${domain} www1.${domain};`) return line;
  }
  return "";
}

export function vhostShape(body: string, domain: string): string {
  const shaped = foldServerName(stripRedirectBlock(body), domain, "server_name {GENERATED};")
    .split("\n")
    .filter((line) => !/^\s*$/.test(line))
    .join("\n");
  return shaped;
}

function readVhostPair(paths: StagerActionPaths, source: string, target: string): [string, string] | null {
  try {
    return [stripTrailingNewlines(vhostOf(paths, source)), stripTrailingNewlines(vhostOf(paths, target))];
  } catch {
    return null;
  }
}

function vhostDiffers(paths: StagerActionPaths, source: string, target: string, srcUser: string, stgUser: string): boolean {
  const pair = readVhostPair(paths, source, target);
  if (!pair || !pair[0] || !pair[1]) return false;
  const left = vhostShape(withCloudPanelPlaceholders(pair[0], source), source);
  const right = vhostShape(withCloudPanelPlaceholders(pair[1], target), target);
  if (!left || !right) return false;
  return left.split(source).join(target).split(srcUser).join(stgUser) !== right;
}

let vhostTemplateReject = "";

function makeClpStage(paths: StagerActionPaths): string | null {
  try {
    const dir = mkdtempSync(join(paths.tempDir, "clp-stager-stage."));
    const owner = runCommand("chown", ["root:clp", dir]);
    if (!owner.ok) {
      rmSync(dir, { recursive: true, force: true });
      return null;
    }
    chmodSync(dir, 0o710);
    return dir;
  } catch {
    return null;
  }
}

function dropTemplateStage(ctx: RunContext): void {
  if (!ctx.templateStage) return;
  rmSync(ctx.templateStage, { recursive: true, force: true });
  ctx.templateStage = "";
  ctx.templateFile = "";
}

function dropVhostStage(ctx: RunContext): void {
  if (!ctx.vhostStage) return;
  rmSync(ctx.vhostStage, { recursive: true, force: true });
  ctx.vhostStage = "";
}

export function vhostTemplateBodyFromContent(body: string, source: string, target: string): string | null {
  if (!body) return null;
  let candidate = foldServerName(stripRedirectBlock(withCloudPanelPlaceholders(body, source)), source, "{{server_name}}");
  candidate = replaceHostname(candidate, source, target);
  return candidate || null;
}

function vhostTemplateBody(paths: StagerActionPaths, source: string, target: string): string | null {
  let body: string;
  try {
    body = stripTrailingNewlines(vhostOf(paths, source));
  } catch {
    return null;
  }
  return vhostTemplateBodyFromContent(body, source, target);
}

const VARNISH_PLACEHOLDER = "{{varnish_proxy_pass}}";
/** What CloudPanel falls back to for a site without a cache of its own. */
const GENERIC_VARNISH = { cacheLifetime: "604800", controller: "generic", excludes: [], excludedParams: ["__SID", "noCache"] };

/** A site's safe root inside its own directory, such as `public`, `""` when none, or `null` when unsafe. */
function subRootOf(root: string, domain: string): string | null {
  if (!root.startsWith(`${domain}/`)) return "";
  const sub = root.slice(domain.length + 1).replace(/\/+$/, "");
  if (!sub) return "";
  const safe = sub.split("/").every((part) => part !== "" && part !== "." && part !== ".." && /^[A-Za-z0-9._~@+\u0080-\u{10FFFF}-]+$/u.test(part));
  return safe ? sub : null;
}

/** Varnish settings CloudPanel keeps with a template; "Generic" stands in for one without any. */
function varnishSettingsOf(paths: StagerActionPaths, template: string): unknown {
  try {
    const row = queryPanel(paths, (db) => db.query<{ settings: string }, [string]>(
      `SELECT varnish_cache_settings AS settings FROM vhost_template
        WHERE name IN (?1, 'Generic') AND varnish_cache_settings <> '' ORDER BY name = ?1 DESC LIMIT 1`,
    ).get(template));
    if (row) return JSON.parse(row.settings);
  } catch {}
  return GENERIC_VARNISH;
}

/**
 * CloudPanel reads a template's root directory and whether its sites have
 * Varnish from a first line of `#` and JSON. Without it a copy is served from
 * its site directory, where a framework keeps its `.env`, and has no backend.
 */
export function vhostTemplateFile(body: string, subRoot: string, varnish: () => unknown): string {
  const settings = {
    ...(subRoot && { rootDirectory: subRoot }),
    ...(body.includes(VARNISH_PLACEHOLDER) && { varnishCacheSettings: varnish() }),
  };
  return `${Object.keys(settings).length ? `#${JSON.stringify(settings)}\n` : ""}${body}\n`;
}

function buildVhostTemplate(ctx: RunContext, baseTemplate: string): boolean {
  const candidate = vhostTemplateBody(ctx.paths, ctx.source, ctx.target);
  if (!candidate) return false;
  const stage = makeClpStage(ctx.paths);
  if (!stage) return false;
  const file = join(stage, "vhost.tpl");
  try {
    writeFileSync(file, vhostTemplateFile(candidate, subRootOf(ctx.srcRoot, ctx.source) ?? "", () => varnishSettingsOf(ctx.paths, baseTemplate)), { mode: 0o640 });
    const owner = runCommand("chown", ["root:clp", file]);
    if (!owner.ok) throw new Error("chown failed");
    chmodSync(file, 0o640);
  } catch {
    rmSync(stage, { recursive: true, force: true });
    return false;
  }
  ctx.templateStage = stage;
  ctx.templateFile = file;
  return true;
}

export function vhostTemplateExists(paths: StagerActionPaths, name: string): boolean {
  if (!applicationOk(name)) return false;
  try {
    const count = queryPanel(paths, (db) => {
      const row = db.query("SELECT COUNT(*) AS count FROM vhost_template WHERE name = ?;").get(name) as { count?: number | string } | null;
      return Number(row?.count ?? 0);
    });
    return count > 0;
  } catch {
    return false;
  }
}

function vhostTemplateOk(file: string, source: string, target: string): boolean {
  vhostTemplateReject = "";
  let body: string;
  try {
    body = readFileSync(file, "utf8");
  } catch {
    vhostTemplateReject = "the source's vhost could not be read";
    return false;
  }
  const result = validateVhostTemplateBody(body, source, target);
  vhostTemplateReject = result.reason;
  return result.ok;
}

function serverNameHosts(body: string): string[] {
  const hosts: string[] = [];
  let token = "";
  let naming = false;
  let quote = "";
  const flush = () => {
    if (!token) return;
    if (naming) hosts.push(token.toLowerCase());
    else if (token === "server_name") naming = true;
    token = "";
  };

  for (let index = 0; index < body.length; index++) {
    const character = body[index]!;
    if (quote) {
      if (character === "\\") {
        index++;
        token += body[index] ?? "";
        continue;
      }
      if (character === quote) {
        quote = "";
        continue;
      }
      token += character;
      continue;
    }
    if (character === '"' || character === "'") {
      if (token) return ["\u0001quote-inside-token"];
      quote = character;
      continue;
    }
    if (character === "#") {
      if (!token) {
        const newline = body.indexOf("\n", index);
        index = newline === -1 ? body.length : newline;
        continue;
      }
      token += character;
      continue;
    }
    if (character === ";" || character === "{" || character === "}") {
      flush();
      naming = false;
      continue;
    }
    if (character === " " || character === "\t" || character === "\r" || character === "\n") {
      flush();
      continue;
    }
    token += character;
  }
  flush();
  if (quote) hosts.push("\u0001unterminated-quote");
  return hosts;
}

let vhostReject = "";

function vhostBodyOk(body: string, source: string, target: string): boolean {
  vhostReject = "";
  const lowerSource = source.toLowerCase();
  const lines = body.split("\n");
  const leakedLines = lines.filter((line) => hasHostnameLeak(line, lowerSource)).length;
  if (leakedLines > 0) {
    vhostReject = `the source hostname still appears on ${leakedLines} line(s) after substitution`;
    return false;
  }

  const hosts = serverNameHosts(body);
  const normalizedTarget = target.toLowerCase();
  for (const token of hosts) {
    const host = token.startsWith("*.") ? token.slice(2) : token;
    if (host !== normalizedTarget && !host.endsWith(`.${normalizedTarget}`)) {
      vhostReject = `a server_name names '${token}', which is not ${target} or below it`;
      return false;
    }
  }
  return true;
}

export function validateVhostBody(body: string, source: string, target: string): { ok: boolean; reason: string } {
  const ok = vhostBodyOk(body, source, target);
  return { ok, reason: ok ? "" : vhostReject };
}

export function validateVhostTemplateBody(body: string, source: string, target: string): { ok: boolean; reason: string } {
  if (!body.includes("{{server_name}}")) {
    return {
      ok: false,
      reason: "the source's server_name is hand edited, so CloudPanel's {{server_name}} placeholder cannot be kept",
    };
  }
  return validateVhostBody(body, source, target);
}

function learnVhostMap(storedPath: string, renderedPath: string): Map<string, string> | null {
  try {
    return learnVhostMapContent(readFileSync(storedPath, "utf8"), readFileSync(renderedPath, "utf8")).map;
  } catch {
    return null;
  }
}

function renderVhostBody(body: string, mapping: Map<string, string>): string | null {
  return renderVhostBodyResult(body, mapping).value;
}

export function composeVhostBodyContent(sourceBodyInput: string, targetBodyInput: string, source: string, target: string): string | null {
  const sourceBody = stripTrailingNewlines(sourceBodyInput);
  const targetBody = stripTrailingNewlines(targetBodyInput);
  if (!sourceBody || !targetBody) return null;
  const nameLine = generatedServerName(targetBody, target);
  if (!nameLine) return null;

  let candidate = foldServerName(stripRedirectBlock(withCloudPanelPlaceholders(sourceBody, source)), source, nameLine);
  candidate = replaceHostname(candidate, source, target);
  for (const [placeholder, line] of managedVhostLines(targetBody, target)) {
    candidate = candidate.replaceAll(placeholder, () => line);
  }
  const lines = candidate.split("\n");
  while (lines.length && /^\s*$/.test(lines[0]!)) lines.shift();
  candidate = lines.join("\n").replace(/\n+$/g, "");
  if (!candidate) return null;

  const redirect = takeRedirectBlock(targetBody);
  return redirect ? `${redirect}\n\n${candidate}` : candidate;
}

function composeVhostBody(paths: StagerActionPaths, source: string, target: string): string | null {
  const pair = readVhostPair(paths, source, target);
  return pair ? composeVhostBodyContent(pair[0], pair[1], source, target) : null;
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

let panelWriteReject = "";

export function panelUpdateSite(ctx: RunContext, type: string, application: string, bodyFile = ""): boolean {
  panelWriteReject = "";
  if (!ctx.siteCreated) {
    panelWriteReject = "refusing to write the panel record of a site this job did not create";
    return false;
  }
  if (!readable(ctx.paths.panelDb)) {
    panelWriteReject = "the panel database is not readable";
    return false;
  }
  if (!applicationOk(application)) {
    panelWriteReject = `refusing to record '${application}' as the clone's application: not a name CloudPanel could have written`;
    return false;
  }
  if (bodyFile && !isRegularFile(bodyFile)) {
    panelWriteReject = "the composed vhost was not staged";
    return false;
  }

  const stage = makeClpStage(ctx.paths);
  if (!stage) {
    panelWriteReject = "a staging directory for the panel write could not be created";
    return false;
  }
  const appFile = join(stage, "application");
  try {
    // No trailing newline: this is compared byte-for-byte against SQLite.
    writeFileSync(appFile, application, { mode: 0o640 });
    const owner = runCommand("chown", ["root:clp", appFile]);
    if (owner.ok) chmodSync(appFile, 0o640);

    const setVhost = bodyFile ? `vhost_template = CAST(readfile(${sqlLiteral(bodyFile)}) AS TEXT), ` : "";
    const statement = [
      "PRAGMA busy_timeout=5000;",
      "UPDATE site",
      `   SET ${setVhost}application = CAST(readfile(${sqlLiteral(appFile)}) AS TEXT),`,
      "       updated_at = datetime('now')",
      ` WHERE domain_name = ${sqlLiteral(ctx.target)} AND type = ${sqlLiteral(type)};`,
    ].join("\n");
    // Keep the mutation in CloudPanel's clp-owned sqlite process. The panel
    // database uses rollback journals; a root-owned journal left by a crash
    // can prevent the clp-owned panel from recovering it. Readback below is
    // native Bun SQLite, so the CLI is needed only for this ownership boundary.
    const updated = runCommand("runuser", ["-u", "clp", "--", ctx.paths.sqlite3, ctx.paths.panelDb, statement]);
    if (updated.stderr) diagnostic(updated.stderr);
    if (!updated.ok) {
      panelWriteReject = "the panel database refused the update";
      return false;
    }

    const expectedVhost = bodyFile ? readFileSync(bodyFile, "utf8") : "";
    const check = queryPanel(ctx.paths, (db) => {
      const row = db.query(
        "SELECT application, vhost_template FROM site WHERE domain_name = ? AND type = ?;",
      ).get(ctx.target, type) as { application?: unknown; vhost_template?: unknown } | null;
      return row !== null
        && row.application === application
        && (!bodyFile || row.vhost_template === expectedVhost);
    });
    if (!check) {
      panelWriteReject = "the panel record does not read back as it was written";
      return false;
    }
    return true;
  } catch {
    panelWriteReject = "the panel database refused the update";
    return false;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function vhostBackupPath(paths: StagerActionPaths, domain: string): string {
  return join(paths.nginxVhostDir, `${domain}.conf.clp-stager-bak`);
}

export function carryVhost(ctx: RunContext, type: string, application: string): { ok: boolean; reason: string } {
  const conf = join(ctx.paths.nginxVhostDir, `${ctx.target}.conf`);
  if (!isRegularFile(conf)) return { ok: false, reason: "CloudPanel wrote no vhost file for the clone" };

  dropVhostStage(ctx);
  const stage = makeClpStage(ctx.paths);
  if (!stage) return { ok: false, reason: "a staging directory could not be created" };
  ctx.vhostStage = stage;
  const stock = join(stage, "stock.tpl");
  const body = join(stage, "body.tpl");
  const rendered = join(stage, "rendered.conf");
  const backup = vhostBackupPath(ctx.paths, ctx.target);

  const restore = (row: boolean, reason: string) => {
    try {
      copyFileSync(backup, conf);
      const owner = runCommand("chown", ["root:root", conf]);
      if (owner.ok) chmodSync(conf, 0o644);
    } catch {
      warnLine(`could not restore the stock vhost for ${ctx.target}`);
    }
    rmSync(backup, { force: true });
    if (row && !panelUpdateSite(ctx, type, application, stock)) {
      warnLine(`the panel record for ${ctx.target} may still hold the carried vhost; check Site -> Vhost`);
    }
    return reason;
  };

  let vhostTemplate: string;
  try {
    vhostTemplate = vhostOf(ctx.paths, ctx.target);
  } catch {
    return { ok: false, reason: "the clone's own stored vhost could not be queried" };
  }
  if (!vhostTemplate) {
    return { ok: false, reason: "the clone's own stored vhost could not be read back" };
  }
  try {
    writeFileSync(stock, vhostTemplate, { mode: 0o640 });
    const stockOwner = runCommand("chown", ["root:clp", stock]);
    if (stockOwner.ok) chmodSync(stock, 0o640);
  } catch {
    return { ok: false, reason: "the clone's stock vhost could not be written to disk" };
  }

  const mapping = learnVhostMap(stock, conf);
  if (!mapping) return { ok: false, reason: "the clone's stored and rendered vhosts could not be matched" };
  const composed = composeVhostBody(ctx.paths, ctx.source, ctx.target);
  if (composed === null) return { ok: false, reason: "the source and clone vhosts could not be composed" };
  writeFileSync(body, composed, { mode: 0o640 });
  const bodyOwner = runCommand("chown", ["root:clp", body]);
  if (bodyOwner.ok) chmodSync(body, 0o640);

  if (!vhostBodyOk(composed, ctx.source, ctx.target)) return { ok: false, reason: vhostReject };
  const renderedBody = renderVhostBody(composed, mapping);
  if (renderedBody === null) return { ok: false, reason: "the composed vhost uses a placeholder the clone did not render" };
  writeFileSync(rendered, `${renderedBody}\n`, { mode: 0o640 });
  const renderedOwner = runCommand("chown", ["root:root", rendered]);
  if (renderedOwner.ok) chmodSync(rendered, 0o644);

  try {
    copyFileSync(conf, backup);
    chmodSync(backup, 0o600);
  } catch {
    return { ok: false, reason: "the clone's vhost could not be backed up" };
  }

  try {
    copyFileSync(rendered, conf);
    const owner = runCommand("chown", ["root:root", conf]);
    if (!owner.ok) throw new Error("chown failed");
    chmodSync(conf, 0o644);
  } catch {
    return { ok: false, reason: restore(false, "the carried vhost could not be written to the clone") };
  }

  const checked = runCommand("nginx", ["-t"]);
  if (!checked.ok) {
    if (checked.stdout) diagnostic(checked.stdout);
    if (checked.stderr) diagnostic(checked.stderr);
    return { ok: false, reason: restore(false, "nginx rejected the carried config, so the clone keeps the stock one") };
  }

  if (!panelUpdateSite(ctx, type, application, body)) {
    return { ok: false, reason: restore(true, panelWriteReject) };
  }

  const reloaded = runCommand("systemctl", ["reload", "nginx"]);
  if (reloaded.stdout) diagnostic(reloaded.stdout);
  if (reloaded.stderr) diagnostic(reloaded.stderr);
  if (!reloaded.ok) {
    const reason = restore(true, "nginx would not reload the carried config, so the clone keeps the stock one");
    const restored = runCommand("systemctl", ["reload", "nginx"]);
    if (restored.stdout) diagnostic(restored.stdout);
    if (restored.stderr) diagnostic(restored.stderr);
    if (!restored.ok) warnLine(`nginx did not reload after restoring ${ctx.target}`);
    return { ok: false, reason };
  }
  rmSync(backup, { force: true });
  return { ok: true, reason: "" };
}

function jobStateFor(paths: StagerActionPaths, target: string): string {
  let entries: string[];
  try {
    entries = readdirSync(paths.jobsDir).sort().reverse();
  } catch {
    return "";
  }
  for (const entry of entries) {
    const dir = jobDir(paths.jobsDir, entry);
    if (!isDirectory(dir)) continue;
    if (jobGet(dir, "target") !== target) continue;
    if (jobGet(dir, "kind") === "promote") continue;
    return jobGet(dir, "state");
  }
  return "";
}

export function recoverCarriedVhosts(paths: StagerActionPaths): number {
  let entries: string[];
  try {
    entries = readdirSync(paths.nginxVhostDir).filter((name) => name.endsWith(".conf.clp-stager-bak"));
  } catch {
    return 0;
  }
  let recovered = 0;
  for (const entry of entries) {
    const backup = join(paths.nginxVhostDir, entry);
    if (!isRegularFile(backup)) continue;
    const domain = entry.slice(0, -".conf.clp-stager-bak".length);
    const state = jobStateFor(paths, domain);
    if (isActiveJobState(state)) continue;
    if (state === "done") {
      rmSync(backup, { force: true });
      continue;
    }
    warnLine(`restoring the stock vhost for ${domain}: a clone was interrupted while carrying one across`);
    try {
      copyFileSync(backup, join(paths.nginxVhostDir, `${domain}.conf`));
      const owner = runCommand("chown", ["root:root", join(paths.nginxVhostDir, `${domain}.conf`)]);
      if (!owner.ok) throw new Error("chown failed");
      chmodSync(join(paths.nginxVhostDir, `${domain}.conf`), 0o644);
      recovered++;
    } catch {
      warnLine(`could not restore the stock vhost for ${domain}`);
    }
    rmSync(backup, { force: true });
  }
  if (recovered > 0) {
    const checked = runCommand("nginx", ["-t"]);
    if (checked.ok) {
      const reloaded = runCommand("systemctl", ["reload", "nginx"]);
      if (!reloaded.ok) warnLine(`nginx did not reload after recovering ${recovered} vhost(s)`);
    } else {
      warnLine(`nginx still rejects its configuration after recovering ${recovered} vhost(s); not reloading`);
    }
  }
  return recovered;
}

function instaticError(path: string): string {
  try {
    return readFileSync(path, "utf8").slice(0, 400).replace(/[\u0000-\u001f]/g, "") || "no response body";
  } catch {
    return "no response body";
  }
}

function instaticBody(path: string, body: unknown): void {
  writeSecretFile(path, JSON.stringify(body));
}

function instaticPost(
  ctx: { dir: string },
  port: string,
  domain: string,
  jar: string,
  path: string,
  contentType: string,
  request: string,
  output: string,
): string {
  tempSecretFile(output);
  const result = runCommand("curl", [
    "-sS", "--max-time", "900", "-o", output, "-w", "%{http_code}",
    "-c", jar, "-b", jar, "-X", "POST", `http://127.0.0.1:${port}${path}`,
    "-H", `Origin: https://${domain}`, "-H", `Content-Type: ${contentType}`,
    // Streamed: --data-binary would hold a whole site bundle in memory. Without
    // Expect, curl does not wait for a go-ahead the server may never send.
    "-H", "Expect:", "-T", request,
  ]);
  if (result.stderr) diagnostic(result.stderr);
  // curl prints 000 for a failed connection. A failed process without that
  // status has the same meaning to the caller and must not become an empty reply.
  return result.stdout.trim() || "000";
}

/** Downloads `domain`'s site bundle; anything but a complete one fails the job. */
function downloadInstaticBundle(
  ctx: { dir: string; failed: boolean }, port: string, domain: string, jar: string, output: string, consequence = "",
): void {
  tempSecretFile(output);
  const result = runCommand("curl", [
    "-sS", "--max-time", "900", "-o", output, "-w", "%{http_code}",
    "-c", jar, "-b", jar, `http://127.0.0.1:${port}/admin/api/cms/export?includeSite=1&includeMedia=1`,
    "-H", `Origin: https://${domain}`,
  ]);
  if (result.stderr) diagnostic(result.stderr);
  const code = result.stdout.trim() || "000";
  let problem = "";
  // The status comes before the bundle, so a 200 can still be cut off.
  if (!/^2/.test(code)) problem = `${domain} refused the export (HTTP ${code}): ${instaticError(output)}`;
  else if (!result.ok) problem = `${domain}'s export was cut off: ${commandOutput(result, 1).slice(0, 400) || `curl exit ${result.exitCode ?? "unknown"}`}`;
  else if (!isCompleteZip(output)) problem = `${domain}'s export is not a complete zip`;
  if (problem) {
    rmSync(output, { force: true });
    failJob(ctx, problem + consequence);
  }
  logLine(`exported ${statSync(output).size} bytes of ${domain}'s content`);
}

function instaticJsonCall(
  ctx: { dir: string },
  port: string,
  domain: string,
  jar: string,
  path: string,
  payload: unknown,
  expectedCode: string,
  failureLabel: string,
  options: { freshJar?: boolean } = {},
): { ok: boolean; reason: string; response: string } {
  const request = join(ctx.dir, ".api-req");
  const output = join(ctx.dir, ".api-out");
  if (options.freshJar) tempSecretFile(jar);
  instaticBody(request, payload);
  const code = instaticPost(ctx, port, domain, jar, path, "application/json", request, output);
  rmSync(request, { force: true });
  if (code !== expectedCode) {
    const reason = `${failureLabel} (HTTP ${code}): ${instaticError(output)}`;
    rmSync(output, { force: true });
    return { ok: false, reason, response: "" };
  }
  let response = "";
  try { response = readFileSync(output, "utf8"); } catch { response = ""; }
  rmSync(output, { force: true });
  return { ok: true, reason: "", response };
}

function instaticLogin(
  ctx: { dir: string },
  port: string,
  domain: string,
  jar: string,
  email: string,
  password: string,
  mfa: string,
  what: string,
): { ok: boolean; reason: string } {
  const login = instaticJsonCall(
    ctx, port, domain, jar, "/admin/api/cms/login", { email, password }, "200", `${what} refused the login`, { freshJar: true },
  );
  if (!login.ok) return { ok: false, reason: login.reason };
  if (login.response.includes('"mfaRequired":true')) {
    if (!mfa) return { ok: false, reason: `${what} has multi-factor authentication enabled and no authentication code was supplied` };
    const verify = instaticJsonCall(
      ctx, port, domain, jar, "/admin/api/cms/auth/mfa/verify", { code: mfa }, "200", `${what} rejected the authentication code`,
    );
    if (!verify.ok) return { ok: false, reason: verify.reason };
  }
  return { ok: true, reason: "" };
}

function instaticLogout(ctx: { dir: string }, port: string, domain: string, jar: string): void {
  if (!isRegularFile(jar)) return;
  instaticJsonCall(ctx, port, domain, jar, "/admin/api/cms/logout", {}, "200", "logout");
  rmSync(jar, { force: true });
}

function instaticStepUp(
  ctx: { dir: string }, port: string, domain: string, jar: string, password: string, mfa: string,
): { ok: boolean; reason: string } {
  const { ok, reason } = instaticJsonCall(
    ctx, port, domain, jar, "/admin/api/cms/auth/step-up", mfa ? { password, mfaCode: mfa } : { password }, "200",
    "the clone refused to open a step-up window",
  );
  return { ok, reason };
}

function instaticSetup(
  ctx: { dir: string }, port: string, domain: string, jar: string, email: string, password: string,
): { ok: boolean; reason: string } {
  const { ok, reason } = instaticJsonCall(
    ctx, port, domain, jar, "/admin/api/cms/setup", { siteName: domain, email, password }, "201",
    "the clone would not bootstrap its owner", { freshJar: true },
  );
  return { ok, reason };
}

function exportInstaticSource(
  ctx: { dir: string; step: string; failed: boolean; exportZip: string },
  port: string,
  domain: string,
  zipPath: string,
): void {
  setStep(ctx, `exporting ${domain}'s content`);
  ctx.exportZip = zipPath;
  downloadInstaticBundle(ctx, port, domain, join(ctx.dir, "cookies-src"), zipPath);
  instaticLogout(ctx, port, domain, join(ctx.dir, "cookies-src"));
}

function importInstaticBundle(
  ctx: { dir: string; step: string; failed: boolean; exportZip: string; contentBackup?: string },
  port: string,
  domain: string,
  targetLabel: string,
  stepLabel: string,
  /** The site's user, where the instance keeps its files in the site's home. */
  user = "",
): { tables: string; rows: string; media: string } {
  setStep(ctx, stepLabel);
  const output = join(ctx.dir, ".api-out");
  const importCode = instaticPost(ctx, port, domain, join(ctx.dir, "cookies-dst"), "/admin/api/cms/import/archive?strategy=replace", "application/zip", ctx.exportZip, output);
  if (!/^2/.test(importCode)) {
    const kept = ctx.contentBackup ? `; ${ctx.contentBackup} is its content from just before` : "";
    const refused = `${targetLabel} refused the import (HTTP ${importCode}): ${instaticError(output)}`;
    failJob(ctx, `${user ? failureOf(refused, user) : refused}${kept}`);
  }
  const counts = {
    tables: jsonField(output, "tablesAffected") || "?",
    rows: jsonField(output, "rowsInserted") || "?",
    media: jsonField(output, "mediaImported") || "?",
  };
  logLine(`import: ${instaticError(output)}`);
  rmSync(output, { force: true });
  instaticLogout(ctx, port, domain, join(ctx.dir, "cookies-dst"));
  rmSync(ctx.exportZip, { force: true });
  ctx.exportZip = "";
  return counts;
}

/**
 * The URLs `wp search-replace` rewrites. WordPress keeps whichever scheme and
 * `www` form a link was typed with, so a single site has all of them moved;
 * the `www` form is left alone when another site here serves it. A network is
 * rewritten by bare hostname, which its own tables hold.
 */
export function urlReplacements(from: string, to: string, network: boolean, servedElsewhere: (domain: string) => boolean): [string, string][] {
  if (network) return [[from, to]];
  const other = from.startsWith("www.") ? from.slice(4) : `www.${from}`;
  const hosts = other === to || servedElsewhere(other)
    ? [from]
    : to.startsWith(other) ? [other, from] : [from, other];
  return hosts.flatMap((host): [string, string][] => [[`https://${host}`, `https://${to}`], [`http://${host}`, `https://${to}`]]);
}

/** Runs each replacement; `replaced` is how many WP-CLI reports in all. */
export function runWpSearchReplace(user: string, path: string, replacements: [string, string][], network: boolean): { ok: boolean; replaced: number } {
  let ok = true;
  let replaced = 0;
  for (const [from, to] of replacements) {
    const result = runForSite(user, ["wp", `--path=${path}`,
      "--skip-plugins", "--skip-themes", "search-replace", from, to, ...(network ? ["--network"] : [])]);
    forwardCommandOutput(result);
    if (!result.ok) ok = false;
    replaced += Number(/\bMade (\d+) replacement/.exec(result.stdout)?.[1] ?? 0);
  }
  return { ok, replaced };
}

/** A `define()` of `name` with a quoted literal value, in either quote and any spacing. */
function wpDefine(name: string, flags = "g"): RegExp {
  return new RegExp(`define\\(\\s*(['"])${name}\\1\\s*,\\s*(['"])((?:(?!\\2)[^\\\\]|\\\\.)*)\\2\\s*\\)\\s*;`, flags);
}

/** A comment's text can look like code, and a quoted one like a comment. */
function withoutPhpComments(content: string): string {
  return content.replace(/('(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*")|\/\*[\s\S]*?\*\/|(?:\/\/|#).*/g, (_, quoted?: string) => quoted ?? "");
}

/** The database an application's configuration names, or null when it names none this can read as one literal value. */
export function configuredDatabase(file: "wp-config.php" | ".env", content: string): string | null {
  let names: string[];
  if (file === "wp-config.php") {
    const code = withoutPhpComments(content);
    names = wpDefineMentions(code, "DB_NAME") === 1 ? [...code.matchAll(wpDefine("DB_NAME"))].map((match) => match[3]!) : [];
  } else {
    const read = (key: string) => [...content.matchAll(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=[ \\t]*(.*?)[ \\t]*$`, "gm"))]
      .map((match) => /^(["'])(.*?)\1/.exec(match[1]!)?.[2] ?? match[1]!.replace(/(?:^|\s)#.*$/, "").trim());
    // An SQLite path or a database URL is not a database CloudPanel has.
    if (read("DB_CONNECTION").includes("sqlite") || [...read("DATABASE_URL"), ...read("DB_URL")].some(Boolean)) return null;
    names = read("DB_DATABASE");
    if (!names.length) names = read("DB_NAME");
  }
  const only = new Set(names).size === 1 ? names[0]! : "";
  return /^[^\s/$\\]+$/.test(only) ? only : null;
}

/**
 * Which of a site's CloudPanel databases its application uses, by the
 * `wp-config.php` or `.env` in its root directory or above it. A site with one
 * database and no such file uses that one; naming one CloudPanel does not list
 * for the site, or having several and naming none, is refused rather than
 * copying or backing up the wrong one.
 */
export function chooseDatabase(domain: string, databases: string[], user: string, folders: ConfigFolders): string {
  if (!databases.length) return "";
  for (const name of configNames(folders)) {
    const file = folders[name].map((folder) => join(folder, name)).find(isRegularFile);
    const content = file ? readAsSiteUser(user, file) : null;
    const configured = content === null ? null : configuredDatabase(name, content);
    if (configured === null) continue;
    if (databases.includes(configured)) return configured;
    failAction(`${domain}'s ${name} uses the database ${configured}, which is not one of the site's databases in CloudPanel (${databases.join(", ")})`);
  }
  if (databases.length === 1) return databases[0]!;
  failAction(`${domain} has ${databases.length} databases in CloudPanel (${databases.join(", ")}), and no wp-config.php or .env names the one it uses`);
}

/** Where a site's applications may keep each configuration file, in the order they look, and its WordPress if it has one. */
type ConfigFolders = Record<"wp-config.php" | ".env", string[]> & { core: string | null };

/** The one the site uses first: without a WordPress to read it, a `wp-config.php` is only a leftover beside a `.env`. */
function configNames(folders: ConfigFolders): readonly ("wp-config.php" | ".env")[] {
  return folders.core ? ["wp-config.php", ".env"] : [".env", "wp-config.php"];
}

/** Every directory from a site's root directory up to its own, relative to that one, such as `app/public`, `app` and "". */
function rootLevels(root: string, domain: string): string[] {
  const parts = removePathPrefix(root, domain).split("/").filter(Boolean);
  if (parts.includes("..")) return [""];
  return [...parts.map((_, index) => parts.slice(0, parts.length - index).join("/")), ""];
}

/**
 * The directory of the WordPress a site serves: one below its root directory
 * that its `index.php` loads WordPress from, or its root directory, which may
 * still hold the files of one that has moved. Null when there is none.
 */
function wordpressCore(user: string, webRoot: string): string | null {
  const index = withoutPhpComments(readAsSiteUser(user, join(webRoot, "index.php")) ?? "");
  const named = [...index.matchAll(/\b(?:require|include)(?:_once)?\b[^;]*?['"]\/?([\w.-]+(?:\/[\w.-]+)*)\/wp-blog-header\.php['"]/g)].map((match) => match[1]!);
  return [...named.filter((below) => !below.split("/").includes("..")), ""].map((below) => join(webRoot, below))
    .find((folder) => existsForSite(user, join(folder, "wp-load.php"))) ?? null;
}

/**
 * WordPress reads its configuration beside itself or from one level above;
 * Laravel, whose root directory is `public`, reads the `.env` above that.
 */
export function configFolders(base: string, root: string, domain: string, user: string): ConfigFolders & { webRoot: string } {
  const levels = rootLevels(root, domain).map((level) => join(base, level));
  const webRoot = levels[0]!;
  const core = wordpressCore(user, webRoot);
  const wordpress = core && core !== webRoot ? [core, dirname(core), ...levels] : levels;
  return { webRoot, core, "wp-config.php": [...new Set(wordpress)], ".env": levels.length > 1 ? [levels[1]!, webRoot, ...levels.slice(2)] : levels };
}

function siteDatabase(paths: StagerActionPaths, domain: string, row: SiteRow): string {
  return chooseDatabase(domain, databasesOf(paths, domain), row.user, configFolders(join(htdocsOf(row.user), domain), row.root, domain, row.user));
}

function databaseFailure(error: unknown): string {
  return error instanceof ActionFailure ? error.message : "cannot read the panel database";
}

/** Every mention of `name` in a `define()`, so one the rewrite cannot read is noticed. */
function wpDefineMentions(content: string, name: string): number {
  return (content.match(new RegExp(`define\\(\\s*['"]${name}['"]`, "g")) ?? []).length;
}

/**
 * Points the clone's `wp-config.php` at its own database and hostname. The
 * clone keeps the live site's credentials until this succeeds, and the next
 * step runs `wp search-replace` against whatever database the file names, so a
 * credential this cannot rewrite fails the clone rather than leave the copy
 * writing to the live database. `corePath` is where WordPress lies under the
 * site's address, such as `/wp`. A file that is not the `main` one only has the
 * addresses changed that it already sets.
 */
export function rewriteWpConfig(content: string, target: string, db: { name: string; user: string; pass: string }, { corePath = "", main = true } = {}): string {
  const values: Record<string, string> = { DB_NAME: db.name, DB_USER: db.user, DB_PASSWORD: db.pass };
  for (const [name, value] of Object.entries(values)) {
    const mentions = wpDefineMentions(content, name);
    const literal = (content.match(wpDefine(name)) ?? []).length;
    if (mentions === 0 || literal !== mentions) {
      failAction(`wp-config.php does not set ${name} as one quoted value this clone can rewrite`);
    }
    content = content.replace(wpDefine(name), () => `define( '${name}', '${value}' );`);
  }
  const url = `https://${target}`;
  const missing: string[] = [];
  for (const [name, value] of [["WP_HOME", url], ["WP_SITEURL", `${url}${corePath}`]] as const) {
    const line = `define( '${name}', '${value}' );`;
    if (wpDefineMentions(content, name) > 0) content = content.replace(wpDefine(name), () => line);
    else missing.push(line);
  }
  if (main && missing.length) content = content.replace(wpDefine("DB_PASSWORD", ""), (match) => [match, ...missing].join("\n"));
  if (content.includes("DOMAIN_CURRENT_SITE")) {
    content = content.replace(wpDefine("DOMAIN_CURRENT_SITE"), () => `define( 'DOMAIN_CURRENT_SITE', '${target}' );`);
  }
  return content;
}

const DOTENV_KEYS = ["DB_DATABASE", "DB_USERNAME", "DB_PASSWORD"] as const;
const DOTENV_LINE_RES: Record<(typeof DOTENV_KEYS)[number], RegExp> = {
  DB_DATABASE: /^([ \t]*(?:export[ \t]+)?)DB_DATABASE[ \t]*=.*$/gm,
  DB_USERNAME: /^([ \t]*(?:export[ \t]+)?)DB_USERNAME[ \t]*=.*$/gm,
  DB_PASSWORD: /^([ \t]*(?:export[ \t]+)?)DB_PASSWORD[ \t]*=.*$/gm,
};

/** A `.env` line setting `key`, with or without `export` in front. */
function dotenvLine(key: (typeof DOTENV_KEYS)[number]): RegExp {
  const re = DOTENV_LINE_RES[key];
  re.lastIndex = 0;
  return re;
}

/** Why a `.env` cannot be pointed at the clone's database by its three DB_ keys, if it cannot. */
export function dotenvProblem(content: string): string | null {
  if (/^\s*(?:export\s+)?(?:DATABASE_URL|DB_URL)\s*=/m.test(content)) return "the .env sets a database URL, which this clone cannot rewrite";
  const missing = DOTENV_KEYS.filter((key) => !dotenvLine(key).test(content));
  return missing.length ? `the .env does not set ${missing.join(", ")}` : null;
}

/** Sets the three DB_ keys, keeping any `export` in front of each. */
export function rewriteDotenvContent(content: string, db: { name: string; user: string; pass: string }): string {
  const values: Record<(typeof DOTENV_KEYS)[number], string> = { DB_DATABASE: db.name, DB_USERNAME: db.user, DB_PASSWORD: db.pass };
  return DOTENV_KEYS.reduce((text, key) => text.replace(dotenvLine(key), (_line, prefix: string) => `${prefix}${key}=${values[key]}`), content);
}

function rewriteDotenv(file: string, ctx: RunContext): void {
  const original = readAsSiteUser(ctx.stgUser, file);
  if (original === null) failJob(ctx, `could not read the clone's .env`);
  const problem = dotenvProblem(original);
  if (problem) failJob(ctx, `${problem}, so the clone was removed before it could reach ${ctx.source}'s database`);
  const content = rewriteDotenvContent(original, { name: ctx.stgDbName, user: ctx.stgDbUser, pass: ctx.stgDbPass });
  if (!writeAsSiteUser(ctx.stgUser, file, content)) failJob(ctx, `could not write the clone's .env`);
}

/** `php artisan config:cache` keeps the live credentials in a file, and Laravel then never reads the `.env`. */
function dropCachedConfig(ctx: RunContext, folder: string): void {
  const cached = join(folder, LARAVEL_CACHED_CONFIG);
  if (!existsForSite(ctx.stgUser, cached)) return;
  if (!asSiteUser(ctx.stgUser, "rm", ["-f", "--", cached]).ok) failJob(ctx, "could not remove the clone's cached Laravel configuration, which holds the live site's credentials, so the clone was removed");
  ctx.notes.push("the clone's cached Laravel configuration held the live site's credentials, so it was removed; run php artisan config:cache on the clone if you want it cached");
}

/** Points the `wp-config.php` WordPress reads at the clone's database and URL, sees that PHP agrees, and returns what was written. */
function rewriteClonedWpConfig(file: string, ctx: RunContext, webRoot: string, core: string): string {
  const own = { name: ctx.stgDbName, user: ctx.stgDbUser, pass: ctx.stgDbPass };
  let rewritten: string;
  try {
    const original = readAsSiteUser(ctx.stgUser, file);
    if (original === null) failAction("could not read the clone's wp-config.php");
    rewritten = rewriteWpConfig(original, ctx.target, own, { corePath: core.slice(webRoot.length) });
  } catch (error) {
    failJob(ctx, `${errorMessage(error)}, so the clone was removed before it could reach ${ctx.source}'s database`);
  }
  if (!writeAsSiteUser(ctx.stgUser, file, rewritten)) failJob(ctx, "could not write the clone's wp-config.php, so the clone was removed");
  const problem = databaseProblem("wp-config.php", evaluatedDatabase(ctx.stgUser, `php${ctx.phpVersion}`, core, webRoot, ctx.target, own.pass), own);
  if (problem) failJob(ctx, `${problem}. The clone was removed before it could change ${ctx.source}'s database`);
  return rewritten;
}

/**
 * Points a configuration file beside the one the application reads at the
 * clone's database. It may be a part of that one, which is checked with it, or
 * belong to something else or to nothing, so one that names the live database
 * in a way this cannot rewrite is told and does not fail the clone.
 */
function rewriteOtherConfig(name: "wp-config.php" | ".env", file: string, folder: string, ctx: RunContext, corePath: string): void {
  const content = readAsSiteUser(ctx.stgUser, file) ?? "";
  const live = RegExp.escape(ctx.srcDb);
  const names = name === ".env"
    ? new RegExp(`^\\s*(?:export\\s+)?\\w*(?:DB|DATABASE|SQL|DSN)\\w*\\s*=.*(?<![\\w-])${live}(?![\\w-])`, "im")
    : new RegExp(`['"/]${live}['"?]`);
  if (!names.test(content)) return;
  if (configuredDatabase(name, content) === ctx.srcDb) {
    if (name === ".env") {
      if (!dotenvProblem(content)) return rewriteDotenv(file, ctx);
    } else {
      let rewritten: string | null = null;
      try { rewritten = rewriteWpConfig(content, ctx.target, { name: ctx.stgDbName, user: ctx.stgDbUser, pass: ctx.stgDbPass }, { corePath, main: false }); } catch {}
      if (rewritten !== null) {
        if (!writeAsSiteUser(ctx.stgUser, file, rewritten)) failJob(ctx, "could not write the clone's second wp-config.php, so the clone was removed");
        return;
      }
    }
  }
  ctx.notes.push(`${join(basename(folder), name)} on the clone also names ${ctx.source}'s database and could not be rewritten. Change it before anything on the clone uses it`);
}

/**
 * Points the clone at its own database, then rewrites a WordPress's URLs there.
 * The copied files name the live database until this is done, so nothing here
 * writes to a database that PHP, and then WP-CLI's own connection, did not
 * first say is the clone's.
 */
export function repointClone(ctx: RunContext, destination: string): void {
  setStep(ctx, "rewriting the application's database credentials");
  const folders = configFolders(destination, ctx.srcRoot, ctx.source, ctx.stgUser);
  const { webRoot } = folders;
  const core = folders.core ?? webRoot;
  for (const folder of folders[".env"]) dropCachedConfig(ctx, folder);
  const found = configNames(folders).flatMap((name) => folders[name].map((dir) => ({ name, dir, file: join(dir, name) }))).filter(({ file }) => isRegularFile(file));
  const main = found[0];
  if (!main) failJob(ctx, `found no wp-config.php or .env to point at the clone's database, so the clone was removed before it could reach ${ctx.source}'s database`);
  // The application reads the first.
  for (const { name, file, dir } of found.slice(1)) rewriteOtherConfig(name, file, dir, ctx, core.slice(webRoot.length));
  if (main.name === ".env") return rewriteDotenv(main.file, ctx);

  const rewritten = rewriteClonedWpConfig(main.file, ctx, webRoot, core);
  if (!Bun.which("wp", { PATH: process.env.PATH ?? "" })) {
    ctx.notes.push(`wp-cli is not installed, so URLs inside the database still name ${ctx.source}`);
    return;
  }
  setStep(ctx, "rewriting URLs with wp-cli");
  const connected = connectedDatabase(ctx.stgUser, core);
  if (!connected.ok) {
    ctx.notes.push(`wp-cli could not load the clone (${connected.reason}), so URLs inside the database still name ${ctx.source}`);
    return;
  }
  if (connected.name !== ctx.stgDbName) {
    failJob(ctx, `the clone's WordPress connects to the database ${connected.name ?? "(none)"} instead of its own, so the clone was removed before it could change ${ctx.source}'s database. Look for a wp-content/db.php that chooses the database`);
  }
  const network = rewritten.includes("DOMAIN_CURRENT_SITE");
  const urls = urlReplacements(ctx.source, ctx.target, network, (domain) => siteExists(ctx.paths, domain));
  const { ok, replaced } = runWpSearchReplace(ctx.stgUser, core, urls, network);
  if (!ok) ctx.notes.push("wp-cli search-replace reported problems; check the log");
  else if (!replaced) ctx.notes.push(`no URL in the database named ${ctx.source}, so none was rewritten; check that the clone's links do not lead to another address of the live site`);
}

/**
 * Read as the source's user and written as `owner`, who then owns every file.
 * Root reading by path would follow a site directory its user has replaced
 * with a link, and hand whatever it points at to `owner`. A file the source's
 * user cannot read is left out, and counted in `unread`. `skip` names paths
 * below `source` that are not copied.
 */
export async function runTarCopy(source: string, reader: string, destination: string, owner: string, skip: string[] = []): Promise<{ code: number; unread: number }> {
  let sender: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
  let receiver: Bun.Subprocess<ReadableStream, "pipe", "pipe"> | null = null;
  try {
    sender = Bun.spawn({
      cmd: ["runuser", "-u", reader, "--", "env", "LC_ALL=C", "tar", "--ignore-failed-read", "-C", source,
        "--anchored", "--no-wildcards", ...skip.map((path) => `--exclude=./${path}`), "-cf", "-", "."],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    receiver = Bun.spawn({
      cmd: ["runuser", "-u", owner, "--", "tar", "-xf", "-", "-C", destination, "--no-same-owner"],
      stdin: sender.stdout,
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    const [senderStderr, receiverStdout, receiverStderr, senderCode, receiverCode] = await Promise.all([
      sender.stderr.text(),
      receiver.stdout.text(),
      receiver.stderr.text(),
      sender.exited,
      receiver.exited,
    ]);
    if (senderStderr) diagnostic(senderStderr);
    if (receiverStdout) diagnostic(receiverStdout);
    if (receiverStderr) diagnostic(receiverStderr);
    // tar exits 1 for a non-fatal warning (a file changed while it was read);
    // only 2 or higher is a real failure.
    const unread = senderStderr.split("\n").filter((line) => line.includes(": Warning: Cannot ")).length;
    if (senderCode >= 2) return { code: senderCode, unread };
    if (receiverCode >= 2) return { code: receiverCode, unread };
    return { code: 0, unread };
  } catch {
    sender?.kill();
    receiver?.kill();
    return { code: 2, unread: 0 };
  }
}

/** What one of a site's databases takes on disk, or 0 when it cannot be measured. */
function databaseUse(mysqlDir: string, name: string): number {
  try { return name ? databaseFiles(mysqlDir, name).bytes : 0; } catch { return 0; }
}

/** What an Instatic site's database and uploads take, in its site user's home or where older versions kept them. */
function instaticUse(paths: StagerActionPaths, user: string, domain: string): number {
  const asUser = (command: string, args: string[]) => asSiteUser(user, command, args);
  const state = join(paths.instaticDataDir, domain);
  return diskUse(join(dirname(htdocsOf(user)), "instatic", domain), [], asUser) + diskUse(join(htdocsOf(user), domain, "uploads"), [], asUser)
    + diskUse(join(state, "data")) + diskUse(join(state, "uploads"));
}

function requireDiskSpace(ctx: { dir: string; step: string; failed: boolean }, needs: DiskNeed[]): void {
  const shortage = diskShortage(needs);
  if (shortage) failJob(ctx, `${shortage}; nothing was changed`);
}

/** A clone joins the category for new sites, maybe while it is still being filled. */
function requireNewSiteRoom(ctx: { dir: string; step: string; failed: boolean }, bytes: number): void {
  const limit = newSiteStorage();
  if (limit && bytes >= limit) failJob(ctx, `a new site gets too little storage for the copy (${usedText(bytes, limit)}), so raise that or choose another category for new sites in Resource Limits; nothing was changed`);
}

function unreadNote(unread: number, source: string): string {
  return `${unread} file(s) in ${source} could not be read as its site's user and were left out of the copy; the job log names them`;
}

function removePathPrefix(value: string, prefix: string): string {
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function callInstatic(
  ctx: RunContext,
  args: string[],
): { ok: boolean; data?: Record<string, unknown>; error: string } {
  const result = runCommand(ctx.paths.actionBinary, ["action", "instatic", ...args]);
  if (result.stderr) diagnostic(result.stderr);
  let reply: unknown = null;
  try {
    reply = JSON.parse(result.stdout.trim());
  } catch {
    reply = null;
  }
  if (!reply || typeof reply !== "object" || Array.isArray(reply) || typeof (reply as { ok?: unknown }).ok !== "boolean") {
    return { ok: false, error: "the Instatic addon returned a malformed reply" };
  }
  const record = reply as { ok: boolean; data?: unknown; error?: unknown };
  const data = record.data && typeof record.data === "object" && !Array.isArray(record.data)
    ? record.data as Record<string, unknown>
    : undefined;
  return {
    ok: record.ok && result.ok,
    ...(data ? { data } : {}),
    error: typeof record.error === "string" ? record.error : "the Instatic action failed",
  };
}

export function parseCloneCredentials(input: string): { password: string; mfa: string } {
  let supplied = input;
  // The service frames the channel with one final newline.
  if (supplied.endsWith("\n")) supplied = supplied.slice(0, -1);
  if ((supplied.match(/\n/g) ?? []).length !== 1) failAction("the credential channel takes exactly two lines");
  const separator = supplied.indexOf("\n");
  const password = supplied.slice(0, separator);
  const mfa = supplied.slice(separator + 1);
  if (!password) failAction("cloning an Instatic site needs the source instance's admin password on stdin");
  if (password.length > 256) failAction("the password is too long");
  if (mfa.includes("\n")) failAction("stdin holds more than a password and an authentication code");
  if (mfa) validateMfa(mfa);
  return { password, mfa };
}

function readCloneCredentials(): { password: string; mfa: string } {
  try {
    return parseCloneCredentials(readFileSync(0, "utf8"));
  } catch (error) {
    if (error instanceof ActionFailure) throw error;
    failAction("the credential channel takes exactly two lines");
  }
}

/**
 * Four lines, always: a promote signs in to export the staging copy and to
 * import into the live instance. A channel whose length varies cannot tell a
 * password containing a newline from a password followed by a code.
 */
export function parsePromoteCredentials(input: string): {
  password: string; mfa: string; targetPassword: string; targetMfa: string;
} {
  let supplied = input;
  if (supplied.endsWith("\n")) supplied = supplied.slice(0, -1);
  const lines = supplied.split("\n");
  if (lines.length !== 4) failAction("the credential channel takes exactly four lines");
  const [password, mfa, targetPassword, targetMfa] = lines as [string, string, string, string];
  if (!password) failAction("promoting an Instatic site needs the staging instance's admin password on stdin");
  if (!targetPassword) failAction("promoting an Instatic site needs the live instance's admin password on stdin");
  if (password.length > 256 || targetPassword.length > 256) failAction("the password is too long");
  if (mfa) validateMfa(mfa);
  if (targetMfa) validateMfa(targetMfa);
  return { password, mfa, targetPassword, targetMfa };
}

function readPromoteCredentials(): { password: string; mfa: string; targetPassword: string; targetMfa: string } {
  try {
    return parsePromoteCredentials(readFileSync(0, "utf8"));
  } catch (error) {
    if (error instanceof ActionFailure) throw error;
    failAction("the credential channel takes exactly four lines");
  }
}

function cmdSites(paths: StagerActionPaths): void {
  let rows: Array<{ domain_name?: unknown; type?: unknown; user?: unknown; php_version?: unknown; application?: unknown; databases?: unknown }>;
  try {
    rows = queryPanel(paths, (db) => db.query(`
      SELECT s.domain_name, s.type, s.user, COALESCE(p.php_version, '') AS php_version,
             COALESCE(s.application, '') AS application,
             (SELECT COUNT(*) FROM database d WHERE d.site_id = s.id) AS databases
        FROM site s LEFT JOIN php_settings p ON p.site_id = s.id
       WHERE s.type IN ('php','static','reverse-proxy')
       ORDER BY s.domain_name;
    `).all() as typeof rows);
  } catch {
    failAction("cannot read the panel database");
  }

  const sites: Array<Record<string, unknown>> = [];
  for (const row of withoutStandIns(rows)) {
    const domain = typeof row.domain_name === "string" ? row.domain_name : "";
    const type = typeof row.type === "string" ? row.type : "";
    if (!domain) continue;
    if (type === "reverse-proxy") {
      const backend = instaticBackendOf(paths, domain);
      if (!backend || serverRefusal(backend.tag)) continue;
    }
    sites.push({
      domain,
      siteType: type,
      siteUser: typeof row.user === "string" ? row.user : "",
      phpVersion: typeof row.php_version === "string" ? row.php_version : String(row.php_version ?? ""),
      application: typeof row.application === "string" ? row.application : String(row.application ?? ""),
      databases: Number(row.databases ?? 0) || 0,
    });
  }
  emitStagerOk(paths, { sites });
}

function cmdDescribe(paths: StagerActionPaths, domain: string): void {
  let row: SiteRow | null;
  try {
    row = siteRow(paths, domain);
  } catch {
    failAction("cannot read the panel database");
  }
  if (!row) failAction(`no CloudPanel site for ${domain}`);
  const type = row.type;
  if (!typeIsClonable(type)) {
    failAction(`${domain} is a '${type}' site; only ${STAGER_SITE_TYPES.join(" ")} sites can be cloned`);
  }

  let instatic = false;
  if (type === "reverse-proxy") {
    const backend = instaticBackendOf(paths, domain);
    if (!backend) failAction(`${domain} cannot be cloned: ${instaticReject || "its backend is not an Instatic instance this box manages"}`);
    requireClonableInstatic(domain, backend);
    instatic = true;
  }
  let php = "";
  if (type === "php") {
    try {
      php = phpVersionOf(paths, domain);
    } catch {
      failAction("cannot read the panel database");
    }
  }
  let database = "";
  try {
    database = siteDatabase(paths, domain, row);
  } catch (error) {
    failAction(databaseFailure(error));
  }

  emitStagerOk(paths, {
    domain,
    siteType: type,
    instatic,
    siteUser: row.user,
    phpVersion: php,
    application: row.application || "Generic",
    rootDirectory: row.root,
    database,
  });
}

const INSTATIC_WRITE_REQUIRED = "Cloning or promoting Instatic sites also requires Instatic CMS Site Write access";

function cmdClone(action: ParsedStagerAction, paths: StagerActionPaths, releaseLock: () => void, instaticWrite: boolean): void {
  const { source, target, tls, port, email } = action;
  if (source === target) failAction("the source and the target are the same site");
  if (!siteExists(paths, source)) failAction(`no CloudPanel site for ${source}`);
  if (siteExists(paths, target)) failAction(`a CloudPanel site for ${target} already exists`);

  let row: SiteRow | null;
  try {
    row = siteRow(paths, source);
  } catch {
    failAction("cannot read the panel database");
  }
  if (!row) failAction(`no CloudPanel site for ${source}`);
  const type = row.type;
  if (!typeIsClonable(type)) {
    failAction(`${source} is a '${type}' site; only ${STAGER_SITE_TYPES.join(" ")} sites can be cloned`);
  }

  let password = "";
  let mfa = "";
  let backend: InstaticBackend | null = null;
  if (type === "reverse-proxy") {
    if (!instaticWrite) failAction(INSTATIC_WRITE_REQUIRED);
    backend = instaticBackendOf(paths, source);
    if (!backend) failAction(`${source} cannot be cloned: ${instaticReject || "its backend is not an Instatic instance this box manages"}`);
    requireClonableInstatic(source, backend);
    if (!port) failAction("cloning an Instatic site needs --port for the clone's own instance");
    if (!email) failAction("cloning an Instatic site needs --email for the source instance's admin account");
    ({ password, mfa } = readCloneCredentials());
  } else if (port || email) {
    failAction("--port and --email apply only to cloning an Instatic site");
  }

  const stagingUser = siteUserFor(target);
  if (siteUserTaken(stagingUser, paths.panelDb)) failAction(`the site user ${stagingUser} already exists; ${target} may be half-created`);
  const id = queueJob({
    addon: "stager",
    jobsDir: paths.jobsDir,
    fields: {
      source, target, tls,
      ...(port ? { port } : {}),
      ...(email ? { email } : {}),
      ...(mfa ? { mfa } : {}),
      ...(password ? { srcPassword: password } : {}),
    },
    step: "queued",
    conflict: (dir, state) => jobGet(dir, "target") === target ? `a clone into ${target} is already ${state}` : null,
    // run acquires the same target lock. Releasing it before the unit starts is
    // the deliberate handoff that prevents the child from waiting on its parent.
    beforeStart: releaseLock,
    description: `clp-addons: cloning ${source} into ${target}`,
    actionBinary: paths.actionBinary,
    name: "clone",
    secrets: ["srcPassword", "mfa"],
    forwardOutput: true,
  });

  // `backend` only gates the preflight; the stored job is the source of truth for run.
  void backend;
  emitStagerOk(paths, { job: id, source, target });
}

/**
 * `source` is the staging copy and `target` is the live site, the opposite
 * direction from clone. The live database is never part of this: it holds what
 * the site's visitors created since the clone was taken.
 */
function cmdPromote(action: ParsedStagerAction, paths: StagerActionPaths, releaseLock: () => void, instaticWrite: boolean): void {
  const { source, target, email, targetEmail } = action;
  if (source === target) failAction("the staging site and the live site are the same site");
  if (!siteExists(paths, source)) failAction(`no CloudPanel site for ${source}`);
  if (!siteExists(paths, target)) failAction(`no CloudPanel site for ${target}`);

  let staging: SiteRow | null;
  let live: SiteRow | null;
  try {
    staging = siteRow(paths, source);
    live = siteRow(paths, target);
  } catch {
    failAction("cannot read the panel database");
  }
  if (!staging) failAction(`no CloudPanel site for ${source}`);
  if (!live) failAction(`no CloudPanel site for ${target}`);
  if (!typeIsClonable(staging.type)) {
    failAction(`${source} is a '${staging.type}' site; only ${STAGER_SITE_TYPES.join(" ")} sites can be promoted`);
  }
  if (staging.type !== live.type) {
    failAction(`${source} is a '${staging.type}' site and ${target} is a '${live.type}' site; a promote does not change a site's type`);
  }

  let password = "";
  let mfa = "";
  let targetPassword = "";
  let targetMfa = "";
  if (staging.type === "reverse-proxy") {
    if (!instaticWrite) failAction(INSTATIC_WRITE_REQUIRED);
    if (!instaticBackendOf(paths, source)) {
      failAction(`${source} cannot be promoted: ${instaticReject || "its backend is not an Instatic instance this box manages"}`);
    }
    if (!instaticBackendOf(paths, target)) {
      failAction(`${target} cannot receive a promote: ${instaticReject || "its backend is not an Instatic instance this box manages"}`);
    }
    if (!email) failAction("promoting an Instatic site needs --email for the staging instance's admin account");
    if (!targetEmail) failAction("promoting an Instatic site needs --target-email for the live instance's admin account");
    ({ password, mfa, targetPassword, targetMfa } = readPromoteCredentials());
  } else {
    if (email || targetEmail) failAction("--email and --target-email apply only to promoting an Instatic site");
    if (!staging.user || !live.user) failAction("both sites must have a site user recorded");
    const unfinished = unfinishedRoot(paths, target);
    if (unfinished) failAction(`an earlier promote of ${target} was interrupted and its uploads are still in ${unfinished}; run clp-addons repair to move them back, then try again`);
    const stagingRoot = `/home/${staging.user}/htdocs/${source}`;
    const liveRoot = `/home/${live.user}/htdocs/${target}`;
    if (!isDirectory(stagingRoot)) failAction(`staging directory not found: ${stagingRoot}`);
    if (!isDirectory(liveRoot)) failAction(`live directory not found: ${liveRoot}`);
  }

  const id = queueJob({
    addon: "stager",
    jobsDir: paths.jobsDir,
    fields: {
      kind: "promote", source, target,
      ...(email ? { email } : {}),
      ...(targetEmail ? { targetEmail } : {}),
      ...(mfa ? { mfa } : {}),
      ...(targetMfa ? { targetMfa } : {}),
      ...(password ? { srcPassword: password } : {}),
      ...(targetPassword ? { dstPassword: targetPassword } : {}),
    },
    step: "queued",
    conflict: (dir, state) => jobGet(dir, "target") === target || jobGet(dir, "source") === target
      ? `another stager job involving ${target} is already ${state}`
      : null,
    beforeStart: releaseLock,
    description: `clp-addons: promoting ${source} onto ${target}`,
    actionBinary: paths.actionBinary,
    name: "promote",
    secrets: ["srcPassword", "dstPassword", "mfa", "targetMfa"],
    forwardOutput: true,
  });
  emitStagerOk(paths, { job: id, source, target });
}

export function rollbackRun(ctx: RunContext): void {
  warnLine(`clone failed during '${ctx.step}', unwinding`);
  if (ctx.dumpFile) rmSync(ctx.dumpFile, { force: true });

  if (ctx.srcPort && isRegularFile(join(ctx.dir, "cookies-src"))) {
    warnLine(`revoking the session this run opened on ${ctx.source}`);
    try { instaticLogout(ctx, ctx.srcPort, ctx.source, join(ctx.dir, "cookies-src")); } catch { /* best effort */ }
  }
  if (ctx.port && isRegularFile(join(ctx.dir, "cookies-dst"))) {
    try { instaticLogout(ctx, ctx.port, ctx.target, join(ctx.dir, "cookies-dst")); } catch { /* best effort */ }
  }
  for (const name of ["srcPassword", "mfa", "site-bundle.zip", "cookies-src", "cookies-dst", ".api-req", ".api-out"]) {
    rmSync(join(ctx.dir, name), { force: true });
  }
  if (ctx.dbCreated) {
    warnLine("removing the staging database this run created");
    const removed = runCommand(ctx.paths.clpctl, ["db:delete", `--databaseName=${ctx.stgDbName}`, "--force"]);
    if (removed.stdout) diagnostic(removed.stdout);
    if (removed.stderr) diagnostic(removed.stderr);
  }
  dropTemplateStage(ctx);
  dropVhostStage(ctx);
  if (ctx.templateName) {
    runStdoutAsDiagnostic(ctx.paths.clpctl, ["vhost-template:delete", `--name=${ctx.templateName}`]);
    ctx.templateName = "";
  }
  let left = "";
  if (ctx.siteViaInstatic) {
    warnLine("removing the staging Instatic instance this run created");
    const removed = callInstatic(ctx, ["delete", "--domain", ctx.target, "--confirm", ctx.target]);
    if (!removed.ok) left = `the Instatic addon could not delete ${ctx.target} (${removed.error}), so check that it is gone and delete it if not`;
  } else if (ctx.siteCreated) {
    warnLine("removing the staging site this run created");
    const removed = runCommand(ctx.paths.clpctl, ["site:delete", `--domainName=${ctx.target}`, "--force"]);
    forwardCommandOutput(removed);
    if (!removed.ok) {
      left = `CloudPanel could not delete ${ctx.target}, so check that it is gone, and if not delete it or give ${ctx.stgUser} a new password`;
    }
  }
  if (left) warnLine(left);
  try {
    if (jobGet(ctx.dir, "state") !== "failed") {
      jobSet(ctx.dir, "error", `clone failed during '${ctx.step}'`);
      jobSet(ctx.dir, "state", "failed");
    }
    if (left) jobSet(ctx.dir, "error", `${jobGet(ctx.dir, "error")}; ${left}`);
  } catch {
  }
}

export function newRunContext(id: string, dir: string, paths: StagerActionPaths): RunContext {
  return {
    id, dir, paths,
    source: "", target: "", tls: "", port: "", email: "", mfa: "", step: "",
    rollbackActive: false, failed: false, siteCreated: false, siteViaInstatic: false,
    dbCreated: false, dumpFile: "", stgDbName: "", stgDbUser: "", stgDbPass: "",
    templateName: "", templateStage: "", templateFile: "", vhostStage: "",
    srcPort: "", srcTag: "", exportZip: "", srcUser: "", stgUser: "", srcType: "",
    srcRoot: "", srcApp: "", phpVersion: "", srcDb: "", cloneApplication: "",
    vhostCarried: false, notes: [],
  };
}

async function cmdRun(id: string, paths: StagerActionPaths): Promise<void> {
  const dir = requireJobDir(paths.jobsDir, id);
  // Records written before promote existed carry no kind, and they are all clones.
  if (jobGet(dir, "kind") === "promote") return cmdRunPromote(id, dir, paths);
  const transcript = startJobTranscript(join(dir, "log"));
  const ctx = newRunContext(id, dir, paths);
  try {
    ctx.source = jobGet(dir, "source");
    ctx.target = jobGet(dir, "target");
    ctx.tls = jobGet(dir, "tls");
    ctx.port = jobGet(dir, "port");
    ctx.email = jobGet(dir, "email");
    ctx.mfa = jobGet(dir, "mfa");
    if (!ctx.source || !ctx.target) failJob(ctx, "job record is incomplete");

    try {
      ctx.source = validateDomain(ctx.source, paths.panelIdentityFile, "source");
      ctx.target = validateDomain(ctx.target, paths.panelIdentityFile, "target");
      validateJob(id);
      if (ctx.port) validatePort(ctx.port);
      if (ctx.email) validateEmail(ctx.email);
      if (ctx.mfa) validateMfa(ctx.mfa);
    } catch (error) {
      failJob(ctx, error instanceof Error ? error.message : "invalid job record");
    }

    const state = jobGet(dir, "state");
    if (state !== "queued") failJob(ctx, `job ${id} is ${state}, not queued`);
    if (siteExists(paths, ctx.target)) {
      failJob(ctx, `a CloudPanel site for ${ctx.target} appeared after this clone was queued; nothing was changed`);
    }

    markJobRunning(dir);
    ctx.rollbackActive = true;

    let row: SiteRow | null;
    try {
      setStep(ctx, "reading the source site");
      row = siteRow(paths, ctx.source);
    } catch {
      failJob(ctx, "cannot read the panel database");
    }
    if (!row) failJob(ctx, `no CloudPanel site for ${ctx.source}`);
    ctx.srcType = row.type;
    ctx.srcUser = row.user;
    ctx.srcRoot = row.root;
    ctx.srcApp = row.application;
    if (!typeIsClonable(ctx.srcType)) {
      failJob(ctx, `${ctx.source} is a '${ctx.srcType}' site; only ${STAGER_SITE_TYPES.join(" ")} sites can be cloned`);
    }
    if (!ctx.srcUser) failJob(ctx, `${ctx.source} has no site user recorded`);
    if (ctx.srcType === "php") {
      try { ctx.phpVersion = phpVersionOf(paths, ctx.source); } catch { failJob(ctx, `cannot determine the PHP version of ${ctx.source}`); }
      if (!ctx.phpVersion) failJob(ctx, `cannot determine the PHP version of ${ctx.source}`);
    }
    try { ctx.srcDb = siteDatabase(paths, ctx.source, row); } catch (error) { failJob(ctx, databaseFailure(error)); }

    if (ctx.srcApp && !applicationOk(ctx.srcApp)) {
      ctx.notes.push(`${ctx.source} records an application name this addon will not put in a query or a command line, so the clone was built from Generic instead; check Site -> Vhost on ${ctx.source}`);
      warnLine(`${ctx.source} has an unusable site.application; falling back to Generic`);
      ctx.srcApp = "";
    }
    if (!ctx.srcApp) ctx.srcApp = "Generic";

    setStep(ctx, "checking the disk space");
    if (ctx.srcType === "reverse-proxy") {
      const bytes = instaticUse(paths, ctx.srcUser, ctx.source);
      requireNewSiteRoom(ctx, bytes);
      requireDiskSpace(ctx, [{ path: dir, bytes }, { path: "/home", bytes }]);
    } else {
      const mysqlDir = paths.mysqlDir ?? mysqlDataDir();
      const database = databaseUse(mysqlDir, ctx.srcDb);
      const files = diskUse(join(htdocsOf(ctx.srcUser), ctx.source), [], (command, args) => asSiteUser(ctx.srcUser, command, args));
      requireNewSiteRoom(ctx, files + database);
      // The dump is compressed, and is there until it has been imported.
      requireDiskSpace(ctx, [{ path: "/home", bytes: files }, { path: mysqlDir, bytes: database }, { path: dir, bytes: database / 2 }]);
    }

    if (ctx.srcType === "reverse-proxy") {
      const backend = instaticBackendOf(paths, ctx.source);
      if (!backend) failJob(ctx, `${ctx.source} cannot be cloned: ${instaticReject || "its backend is not an Instatic instance this box manages"}`);
      ctx.srcPort = backend.port;
      ctx.srcTag = backend.tag;
      if (!ctx.port) failJob(ctx, "no port was allocated for the clone's Instatic instance");
      if (!ctx.email) failJob(ctx, "cloning an Instatic site needs the source instance's admin email address");
      const passwordPath = join(dir, "srcPassword");
      if (!isRegularFile(passwordPath) || statSync(passwordPath).size === 0) {
        failJob(ctx, "cloning an Instatic site needs the source instance's admin password");
      }
      const sourcePassword = readFileSync(passwordPath, "utf8").replace(/\n+$/g, "");
      setStep(ctx, `signing in to ${ctx.source}`);
      const login = instaticLogin(ctx, ctx.srcPort, ctx.source, join(dir, "cookies-src"), ctx.email, sourcePassword, ctx.mfa, ctx.source);
      if (!login.ok) failJob(ctx, login.reason);
      rmSync(join(dir, "srcPassword"), { force: true });
      rmSync(join(dir, "mfa"), { force: true });
      ctx.mfa = "";
      exportInstaticSource(ctx, ctx.srcPort, ctx.source, join(dir, "site-bundle.zip"));
    } else {
      const sourceDir = `/home/${ctx.srcUser}/htdocs/${ctx.source}`;
      if (!isDirectory(sourceDir)) failJob(ctx, `source directory not found: ${sourceDir}`);
    }

    let baseTemplate = ctx.srcApp;
    let baseMissing = false;
    let templateRoute = false;
    let templateReject = "";
    let vhostTemplate = baseTemplate;
    if (ctx.srcType === "php") {
      if (!vhostTemplateExists(paths, baseTemplate)) {
        baseMissing = true;
        baseTemplate = "Generic";
        vhostTemplate = baseTemplate;
      }
      if (buildVhostTemplate(ctx, baseTemplate) && vhostTemplateOk(ctx.templateFile, ctx.source, ctx.target)) {
        const candidate = `clp-stager-${id}`;
        const added = runCommand(paths.clpctl, ["vhost-template:add", `--name=${candidate}`, `--file=${ctx.templateFile}`]);
        forwardCommandOutput(added);
        if (added.ok) {
          ctx.templateName = candidate;
          vhostTemplate = candidate;
          templateRoute = true;
          logLine(`carrying ${ctx.source}'s vhost across through CloudPanel's own template mechanism`);
        } else {
          templateReject = `CloudPanel would not accept a vhost template built from ${ctx.source}`;
        }
      } else {
        templateReject = vhostTemplateReject || "the stored vhost could not be read";
      }
      dropTemplateStage(ctx);
    }

    ctx.stgUser = siteUserFor(ctx.target);
    if (siteUserTaken(ctx.stgUser, ctx.paths.panelDb)) failJob(ctx, `the site user ${ctx.stgUser} already exists; ${ctx.target} may be half-created`);
    const stagingPassword = randomSitePassword();
    if (ctx.srcType === "php") {
      setStep(ctx, `creating the staging site ${ctx.target} on PHP ${ctx.phpVersion}`);
      const created = runCommand(paths.clpctl, [
        "site:add:php", `--domainName=${ctx.target}`, `--phpVersion=${ctx.phpVersion}`,
        `--vhostTemplate=${vhostTemplate}`, `--siteUser=${ctx.stgUser}`, `--siteUserPassword=${stagingPassword}`,
      ]);
      forwardCommandOutput(created);
      if (!created.ok) failJob(ctx, `clpctl site:add:php failed for ${ctx.target}`);
      ctx.siteCreated = true;
    } else if (ctx.srcType === "static") {
      setStep(ctx, `creating the staging site ${ctx.target}`);
      const created = runCommand(paths.clpctl, [
        "site:add:static", `--domainName=${ctx.target}`, `--siteUser=${ctx.stgUser}`, `--siteUserPassword=${stagingPassword}`,
      ]);
      forwardCommandOutput(created);
      if (!created.ok) failJob(ctx, `clpctl site:add:static failed for ${ctx.target}`);
      ctx.siteCreated = true;
    } else {
      setStep(ctx, `creating the staging Instatic instance ${ctx.target} on port ${ctx.port}`);
      const created = callInstatic(ctx, ["create", "--domain", ctx.target, "--port", ctx.port, "--tag", ctx.srcTag]);
      if (!created.ok) failJob(ctx, `the Instatic addon could not create an instance for ${ctx.target}`);
      ctx.siteViaInstatic = true;
      if (created.data?.siteCreatedByAddon === true) ctx.siteCreated = true;
      else ctx.notes.push(`the CloudPanel site for ${ctx.target} already existed and was adopted rather than created, so its vhost and panel record were left as they were`);
    }

    if (ctx.srcType !== "reverse-proxy") {
      const replaced = replaceSiteUserPassword(ctx.stgUser);
      forwardCommandOutput(replaced);
      if (!replaced.ok) failJob(ctx, `could not replace the password clpctl gave ${ctx.stgUser}`);
    }

    // Before anything is copied in: from here on the clone is a site that serves
    // the live site's code, and the new-site watcher would otherwise give it the
    // default profile's relay.
    await holdCloneMail(mailPaths(paths), ctx.target, ctx.notes);

    if (ctx.templateName) {
      const removed = runCommand(paths.clpctl, ["vhost-template:delete", `--name=${ctx.templateName}`]);
      if (removed.stdout) diagnostic(removed.stdout);
      if (removed.stderr) diagnostic(removed.stderr);
      if (!removed.ok) warnLine(`could not remove the temporary vhost template ${ctx.templateName}`);
      ctx.templateName = "";
    }

    try {
      const user = queryPanel(paths, (db) => {
        const result = db.query("SELECT user FROM site WHERE domain_name = ?;").get(ctx.target) as { user?: unknown } | null;
        return typeof result?.user === "string" ? result.user : "";
      });
      if (user) ctx.stgUser = user;
    } catch {
      // Falls back to the derived account name.
    }
    const destination = `/home/${ctx.stgUser}/htdocs/${ctx.target}`;
    if (!isDirectory(destination)) failJob(ctx, `CloudPanel did not create ${destination}`);

    try { ctx.cloneApplication = applicationOf(paths, ctx.target); } catch { ctx.cloneApplication = ""; }
    if (ctx.cloneApplication && !applicationOk(ctx.cloneApplication)) ctx.cloneApplication = "";
    if (!ctx.cloneApplication) ctx.cloneApplication = "Generic";
    if (ctx.srcType === "php") ctx.cloneApplication = baseTemplate;

    if (templateRoute) {
      ctx.vhostCarried = true;
      let currentApplication = "";
      try { currentApplication = applicationOf(paths, ctx.target); } catch { currentApplication = ""; }
      if (currentApplication !== ctx.cloneApplication && !panelUpdateSite(ctx, ctx.srcType, ctx.cloneApplication)) {
        ctx.notes.push(`the clone's Vhost tab still names the temporary template this job used: ${panelWriteReject}`);
      }
    } else {
      setStep(ctx, `carrying ${ctx.source}'s vhost onto the clone`);
      const carried = carryVhost(ctx, ctx.srcType, ctx.cloneApplication);
      if (carried.ok) {
        ctx.vhostCarried = true;
        logLine(`carried ${ctx.source}'s vhost across by writing the clone's panel record and rendering its file`);
      } else {
        ctx.notes.push(`${ctx.source}'s vhost was not carried across: ${carried.reason}. The clone keeps the stock ${ctx.cloneApplication} vhost; copy the edits across in Site -> Vhost`);
        if (templateReject) ctx.notes.push(`CloudPanel's own template route was not taken either: ${templateReject}`);
      }
      dropVhostStage(ctx);
    }
    if (ctx.srcType !== "reverse-proxy") {
      const wanted = subRootOf(ctx.srcRoot, ctx.source);
      if (wanted === null) {
        failJob(ctx, `the source's root directory '${ctx.srcRoot}' is invalid, so no files were copied`);
      }
      if (subRootOf(siteRow(paths, ctx.target)?.root ?? "", ctx.target) !== wanted) {
        try {
          moveSiteRoot(siteVhostPaths(paths), ctx.target, join(ctx.target, wanted));
        } catch (error) {
          failJob(ctx, `the copy could not be served from ${ctx.source}'s root directory, so no files were copied: ${errorMessage(error)}`);
        }
      }
    }
    if (baseMissing) ctx.notes.push(`${ctx.source} names a vhost template the panel no longer has, so ${baseTemplate} was used instead`);

    if (ctx.srcDb) {
      ctx.stgDbName = dbNameFor(ctx.target);
      ctx.stgDbUser = dbUserFor(ctx.target);
      ctx.stgDbPass = generatedDbPassword();
      ctx.dumpFile = join(dir, "dump.sql.gz");
      setStep(ctx, `exporting ${ctx.srcDb}`);
      const exported = runCommand(paths.clpctl, ["db:export", `--databaseName=${ctx.srcDb}`, `--file=${ctx.dumpFile}`]);
      forwardCommandOutput(exported);
      if (!exported.ok) failJob(ctx, `clpctl db:export failed for ${ctx.srcDb}`);
      chmodSync(ctx.dumpFile, 0o600);
      setStep(ctx, `creating the staging database ${ctx.stgDbName}`);
      const added = runCommand(paths.clpctl, [
        "db:add", `--domainName=${ctx.target}`, `--databaseName=${ctx.stgDbName}`,
        `--databaseUserName=${ctx.stgDbUser}`, `--databaseUserPassword=${ctx.stgDbPass}`,
      ]);
      forwardCommandOutput(added);
      if (!added.ok) failJob(ctx, `clpctl db:add failed for ${ctx.stgDbName}`);
      ctx.dbCreated = true;
      setStep(ctx, `importing into ${ctx.stgDbName}`);
      const imported = runCommand(paths.clpctl, ["db:import", `--databaseName=${ctx.stgDbName}`, `--file=${ctx.dumpFile}`]);
      forwardCommandOutput(imported);
      if (!imported.ok) failJob(ctx, `clpctl db:import failed for ${ctx.stgDbName}`);
      rmSync(ctx.dumpFile, { force: true });
      ctx.dumpFile = "";
    } else {
      logLine("the source site has no database; skipping the database steps");
    }

    if (ctx.srcType === "reverse-proxy") {
      logLine("the source is a reverse proxy; its content moves through the site bundle rather than through its document root");
    } else {
      setStep(ctx, "copying files");
      const sourceDir = `/home/${ctx.srcUser}/htdocs/${ctx.source}`;
      const copied = await runTarCopy(sourceDir, ctx.srcUser, destination, ctx.stgUser);
      if (copied.code >= 2) failJob(ctx, failureOf(`copying files failed (tar exit ${copied.code})`, ctx.stgUser));
      if (copied.unread) ctx.notes.push(unreadNote(copied.unread, ctx.source));
    }

    let instaticEmail = "";
    let instaticPassword = "";
    if (ctx.srcType === "reverse-proxy") {
      instaticEmail = `admin@${ctx.target}`;
      instaticPassword = randomSitePassword();
      setStep(ctx, "bootstrapping the clone's Instatic owner");
      const setup = instaticSetup(ctx, ctx.port, ctx.target, join(dir, "cookies-dst"), instaticEmail, instaticPassword);
      if (!setup.ok) failJob(ctx, setup.reason);
      setStep(ctx, "signing in to the clone");
      const login = instaticLogin(ctx, ctx.port, ctx.target, join(dir, "cookies-dst"), instaticEmail, instaticPassword, "", "the clone");
      if (!login.ok) failJob(ctx, login.reason);
      const stepUp = instaticStepUp(ctx, ctx.port, ctx.target, join(dir, "cookies-dst"), instaticPassword, "");
      if (!stepUp.ok) failJob(ctx, stepUp.reason);
      const { tables, rows, media } = importInstaticBundle(ctx, ctx.port, ctx.target, "the clone", `importing ${ctx.source}'s content into the clone`, ctx.stgUser);
      ctx.notes.push(
        `Publish ${ctx.target} once in its own admin before using it. Until then /_instatic/assets/* answers 404.`,
        `Compare its pages with ${ctx.source}'s. The import reported ${tables} table(s), ${rows} row(s) and ${media} media file(s), but an account without the content.manage capability exports only its own rows, with no error.`,
        "Enter integration secrets such as API keys and TOTP seeds again. They were not copied.",
        `Install ${ctx.source}'s plugins again. They were not copied.`,
        `Absolute links typed into a page still name ${ctx.source}.`,
      );
    }

    if (ctx.srcDb) repointClone(ctx, destination);

    if (ctx.vhostCarried && vhostDiffers(paths, ctx.source, ctx.target, ctx.srcUser, ctx.stgUser)) {
      ctx.notes.push(`${ctx.source}'s vhost still differs from the clone's after carrying it across. Compare them in Site -> Vhost`);
    }

    if (ctx.tls === "yes") {
      setStep(ctx, `requesting a Let's Encrypt certificate for ${ctx.target}`);
      const certificate = runCommand(paths.clpctl, ["lets-encrypt:install:certificate", `--domainName=${ctx.target}`]);
      forwardCommandOutput(certificate);
      if (!certificate.ok) ctx.notes.push(`the certificate request failed; point ${ctx.target} at this server and retry from Site -> SSL/TLS`);
    }
    setStep(ctx, "recording the result");
    const result: JobResult = {
      siteType: ctx.srcType,
      siteUser: ctx.stgUser,
      phpVersion: ctx.phpVersion,
      vhostTemplate: ctx.cloneApplication,
      vhostCarried: ctx.vhostCarried,
      database: ctx.srcDb ? { source: ctx.srcDb, name: ctx.stgDbName, user: ctx.stgDbUser, password: ctx.stgDbPass } : null,
      instatic: ctx.srcType === "reverse-proxy" ? { port: Number(ctx.port), tag: ctx.srcTag, email: instaticEmail, password: instaticPassword } : null,
      notes: ctx.notes,
    };
    writeJobResult(dir, result);
    jobSet(dir, "finishedAt", jobTimestamp());
    ctx.rollbackActive = false;
    logLine(`clone complete: ${ctx.target}`);
    jobSet(dir, "state", "done");
  } catch (error) {
    if (!(error instanceof JobFailure) && !ctx.failed) {
      const message = error instanceof Error ? error.message : "clone failed";
      recordJobFailure("stager", dir, message, { finishedAt: false });
    }
    // After the reason is on record, which it adds to when it leaves something behind.
    if (ctx.rollbackActive) {
      rollbackRun(ctx);
      await syncCopyMail(mailPaths(paths)).catch((reason) => warnLine(`the removed copy's mail hold is left for repair: ${errorMessage(reason)}`));
    }
    if (error instanceof JobFailure) throw error;
    throw new JobFailure(error instanceof Error ? error.message : "clone failed");
  } finally {
    transcript.stop();
  }
}

/** What the live site keeps: its real place in the document root, and the one it gets in the release. */
export interface PreservedPlace {
  from: string;
  to: string;
}

interface PromoteResult {
  siteType: string;
  siteUser: string;
  /** Kept for the job's retention. */
  previousRoot: string;
  preserved: string[];
  databaseBackup: string | null;
  contentBackup: string | null;
  notes: string[];
}

interface PromoteContext {
  id: string;
  dir: string;
  paths: StagerActionPaths;
  /** The staging copy. */
  source: string;
  /** The live site. */
  target: string;
  step: string;
  failed: boolean;
  rollbackActive: boolean;
  siteType: string;
  srcUser: string;
  dstUser: string;
  srcRoot: string;
  dstRoot: string;
  stageRoot: string;
  prevRoot: string;
  swapped: boolean;
  movedPreserved: PreservedPlace[];
  copiedPreserved: string[];
  dbBackup: string;
  contentBackup: string;
  exportZip: string;
  srcPort: string;
  dstPort: string;
  notes: string[];
}

export function newPromoteContext(id: string, dir: string, paths: StagerActionPaths): PromoteContext {
  return {
    id, dir, paths, source: "", target: "", step: "", failed: false, rollbackActive: false,
    siteType: "", srcUser: "", dstUser: "", srcRoot: "", dstRoot: "", stageRoot: "", prevRoot: "",
    swapped: false, movedPreserved: [], copiedPreserved: [], dbBackup: "", contentBackup: "", exportZip: "",
    srcPort: "", dstPort: "", notes: [],
  };
}

function htdocsOf(user: string): string {
  return `/home/${user}/htdocs`;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isLink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/** The user of a site whose document root, or one kept beside it, is `/home/<user>/htdocs/<name>`. */
const userOfRoot = (root: string) => basename(dirname(dirname(root)));

function moveRoot(user: string, from: string, to: string): boolean {
  const moved = asSiteUser(user, "mv", ["-T", "--", from, to]);
  if (!moved.ok) forwardCommandOutput(moved);
  return moved.ok;
}

/**
 * A rename, instant however large uploads have grown: both sides are in the
 * same site user's htdocs. The retained previous root therefore holds the
 * replaced code, not a second copy of the live site's user data.
 */
function movePreserved(origin: string, destination: string, user: string): "absent" | "moved" | "failed" {
  if (!pathExists(origin)) return "absent";
  return asSiteUser(user, "mkdir", ["-p", "--", dirname(destination)]).ok
    && asSiteUser(user, "rm", ["-rf", "--", destination]).ok
    && moveRoot(user, origin, destination) ? "moved" : "failed";
}

/** Moves what the live site owns onto a release that is live already, with what the site got there since beside it. */
function mergePreserved(from: string, to: string, user: string): "absent" | "moved" | "failed" {
  if (!pathExists(from) || !pathExists(to)) return movePreserved(from, to, user);
  if (isDirectory(from, true) && isDirectory(to, true)
    && asSiteUser(user, "cp", ["-rlP", "--backup=numbered", "--", `${to}/.`, from]).ok) return movePreserved(from, to, user);
  // They do not fit into each other, as where one is a link, so what the site made there is kept beside it.
  return asSiteUser(user, "mv", ["-T", "--backup=numbered", "--", from, to]).ok ? "moved" : "failed";
}

/** Records how far the switch got; a rollback goes on when even that cannot be written. */
function noteSwap(ctx: PromoteContext, state: "moved" | "rolled-back"): void {
  try { jobSet(ctx.dir, "swap", state); } catch (error) { warnLine(`could not record the switch as ${state}: ${errorMessage(error)}`); }
}

/** Where `path` in `root` really is, from `root`; null when a link on the way leads out of it. */
function placeIn(user: string, root: string, path: string): string | null {
  const [base, found] = asSiteUser(user, "realpath", ["-mz", "--", root, join(root, path)]).stdout.split("\0");
  if (!base || !found) return null;
  if (found === base) return ".";
  return found.startsWith(`${base}/`) ? found.slice(base.length + 1) : null;
}

/** Whether following `path` link by link ever comes to one of `roots`; `realpath` tells only where it ends. */
function passesThrough(user: string, path: string, roots: string[]): boolean {
  const names = path.split("/");
  let [at, links] = ["/", 0];
  while (names.length) {
    const name = names.shift()!;
    if (name === "" || name === ".") continue;
    const next = join(at, name);
    if (roots.some((root) => next === root || next.startsWith(`${root}/`))) return true;
    const link = name === ".." ? "" : asSiteUser(user, "readlink", ["-z", "--", next]).stdout.split("\0")[0];
    if (!link) {
      at = next;
      continue;
    }
    if (++links > 40) return true;
    if (link.startsWith("/")) at = "/";
    names.unshift(...link.split("/"));
  }
  return false;
}

/**
 * Whether the link at `place` leads to the same thing once the release is live:
 * straight to another of `places`, or out of the site for good. One that goes
 * through anything else in the site would meet the staging copy's there.
 */
function linkHolds(ctx: PromoteContext, place: PreservedPlace, places: PreservedPlace[]): boolean {
  const real = (path: string) => asSiteUser(ctx.dstUser, "realpath", ["-ez", "--", path]).stdout.split("\0")[0];
  const [base, htdocs] = [real(ctx.dstRoot), real(dirname(ctx.dstRoot))];
  if (!base || !htdocs) return false;
  const link = asSiteUser(ctx.dstUser, "readlink", ["-z", "--", join(base, place.from)]).stdout.split("\0")[0];
  const parts = link?.split("/") ?? [];
  // `..` after a name may leave a linked folder, which only the kernel resolves.
  if (!link || parts.slice(0, Math.max(0, parts.lastIndexOf(".."))).some((part) => !["", ".", ".."].includes(part))) return false;
  // A document root that is a link itself gives way to a real one beside it.
  const next = join(htdocs, basename(ctx.dstRoot));
  const [before, after] = [resolve(base, dirname(place.from), link), resolve(next, dirname(place.to), link)];
  // Another place that is a link too is checked on its own.
  return places.some((target) => target.from !== place.from
      && [base, ctx.dstRoot].some((root) => before === join(root, target.from))
      && [next, ctx.dstRoot].some((root) => after === join(root, target.to)))
    || (before === after && !passesThrough(ctx.dstUser, before, [base, next, ctx.dstRoot]));
}

/**
 * The real places of what a promote keeps, each once however many links lead to
 * it. They may differ on the two sides, as where `current` leads to another
 * release, but two that are one on the other side would lose files.
 */
export function preservedPlaces(ctx: PromoteContext, copied: string[], moved: string[]): { copied: PreservedPlace[]; moved: PreservedPlace[] } {
  const folders = new Map<string, string>();
  const placeOf = (path: string): PreservedPlace | null => {
    const [from, to] = [ctx.dstRoot, ctx.stageRoot].map((root) => placeIn(ctx.dstUser, root, dirname(path)));
    if (from == null || to == null || (folders.get(from) ?? to) !== to || [...folders].some(([other, its]) => its === to && other !== from)) return null;
    folders.set(from, to);
    return { from: join(from, basename(path)), to: join(to, basename(path)) };
  };
  const placesOf = (relatives: string[]) => {
    const places = new Map<string, PreservedPlace>();
    for (const path of relatives) {
      const place = placeOf(path);
      if (!place) failJob(ctx, `links lead to ${path} differently on ${ctx.target} than in the staging copy, or out of the site, so it could be lost; nothing was changed`);
      places.set(place.from, place);
    }
    return [...places.values()];
  };
  const present = new Set([...copied, ...moved].filter((path) => pathExists(join(ctx.dstRoot, path))));
  const places = { copied: placesOf(copied.filter((path) => present.has(path))), moved: placesOf(moved.filter((path) => present.has(path))) };
  const all = [...places.copied, ...places.moved];
  for (const place of all) {
    if (places.moved.some((outer) => place.from.startsWith(`${outer.from}/`) || place.to.startsWith(`${outer.to}/`))) {
      failJob(ctx, `${ctx.target}'s ${place.from} lies inside its uploads, so it could be lost; nothing was changed`);
    }
    if (isLink(join(ctx.dstRoot, place.from)) && !linkHolds(ctx, place, all)) {
      failJob(ctx, `${ctx.target}'s ${place.from} is a link that would lead elsewhere in the new release; nothing was changed`);
    }
  }
  // Uploads the live site first gets between here and the switch go along too. With none to lose yet, they refuse nothing.
  for (const path of moved) {
    const place = present.has(path) ? null : placeOf(path);
    const apart = (a: string, b: string) => a !== b && !a.startsWith(`${b}/`) && !b.startsWith(`${a}/`);
    if (place && [...places.copied, ...places.moved].every((other) => apart(place.from, other.from) && apart(place.to, other.to))) places.moved.push(place);
  }
  return places;
}

/** Refuses first when a link in the release leads out of it: what is there may be the live site's own. */
export function clearFromRelease(ctx: PromoteContext, relatives: string[]): void {
  for (const folder of new Set(relatives.map((relative) => dirname(relative)))) {
    if (placeIn(ctx.dstUser, ctx.stageRoot, folder) === null) {
      failJob(ctx, `${folder} in the staging copy is a link to a place outside it, so the live site's own files there cannot be kept apart; nothing was changed`);
    }
  }
  for (const relative of relatives) {
    if (!asSiteUser(ctx.dstUser, "rm", ["-rf", "--", join(ctx.stageRoot, relative)]).ok) {
      failJob(ctx, `could not clear ${relative} from the new release; nothing was changed`);
    }
  }
}

/** The staging copy's uploads, which a promote drops for the live site's own: in the site's directory and in its root directory. */
export function stagingUploads(root: string, domain: string): string[] {
  const sub = removePathPrefix(root, domain).replace(/^\/+|\/+$/g, "");
  const roots = sub && !sub.split("/").includes("..") ? ["", sub] : [""];
  return roots.flatMap((folder) => PRESERVED_MOVED.map((name) => join(folder, name)));
}

export function rollbackPromote(ctx: PromoteContext): void {
  warnLine(`promote failed during '${ctx.step}', unwinding`);
  for (const name of ["srcPassword", "dstPassword", "mfa", "targetMfa", "cookies-src", "cookies-dst", ".api-req", ".api-out"]) {
    rmSync(join(ctx.dir, name), { force: true });
  }
  if (ctx.exportZip) rmSync(ctx.exportZip, { force: true });

  if (ctx.swapped) {
    warnLine(`putting ${ctx.target}'s own document root back`);
    // The preserved paths were moved onto the new root; they belong to the
    // live site either way, so they go back with it.
    const stranded = ctx.movedPreserved
      .filter(({ from, to }) => movePreserved(join(ctx.dstRoot, to), join(ctx.prevRoot, from), ctx.dstUser) === "failed").map(({ to }) => to);
    // Derived from prevRoot, not from stageRoot: the successful swap cleared
    // stageRoot, and a discard path of ".discard" would be relative to nothing.
    const discard = `${ctx.prevRoot}.discard`;
    // Recorded for repair only when nothing of the live site is in it.
    if (!stranded.length) {
      try { jobSet(ctx.dir, "discard", discard); } catch (error) { warnLine(`could not record ${discard}: ${errorMessage(error)}`); }
    }
    if (moveRoot(ctx.dstUser, ctx.dstRoot, discard)) {
      noteSwap(ctx, "moved");
      if (moveRoot(ctx.dstUser, ctx.prevRoot, ctx.dstRoot)) {
        noteSwap(ctx, "rolled-back");
        ctx.swapped = false;
      }
    }
    if (ctx.swapped) {
      warnLine(`could not put ${ctx.dstRoot} back; ${ctx.prevRoot} still holds what was there before`);
    } else if (stranded.length) {
      warnLine(`could not move ${stranded.join(" or ")} back; it is still in ${discard}`);
    } else {
      try { removeNoFollow(discard); } catch (error) {
        if (!asSiteUser(ctx.dstUser, "rm", ["-rf", "--", discard]).ok) warnLine(`could not remove ${discard}: ${errorMessage(error)}`);
      }
    }
  } else if (ctx.prevRoot && pathExists(ctx.prevRoot) && !pathExists(ctx.dstRoot)) {
    if (moveRoot(ctx.dstUser, ctx.prevRoot, ctx.dstRoot)) noteSwap(ctx, "rolled-back");
    else warnLine(`could not put ${ctx.dstRoot} back; ${ctx.prevRoot} still holds what was there before`);
  }
  if (ctx.stageRoot) {
    try { removeNoFollow(ctx.stageRoot); } catch (error) {
      // Behind a linked htdocs, where root does not follow but its user may.
      if (!asSiteUser(ctx.dstUser, "rm", ["-rf", "--", ctx.stageRoot]).ok) warnLine(`could not remove ${ctx.stageRoot}: ${errorMessage(error)}`);
    }
  }

  if (jobGet(ctx.dir, "state") !== "failed") {
    try {
      jobSet(ctx.dir, "error", `promote failed during '${ctx.step}'`);
      jobSet(ctx.dir, "state", "failed");
    } catch {
    }
  }
}

/**
 * The directories of a release whose configuration and uploads are the live
 * site's own, which are those a clone looks in, on either site.
 */
export function liveOwnedRoots(ctx: PromoteContext, root: string): string[] {
  const levels = rootLevels(root, ctx.target);
  const looked = [ctx.dstRoot, ctx.stageRoot].flatMap((base) =>
    configFolders(base, root, ctx.target, ctx.dstUser)["wp-config.php"].map((folder) => folder.slice(base.length + 1)));
  return [...new Set([...levels.toReversed(), ...looked])]
    .filter((folder) => levels.includes(folder) || existsForSite(ctx.dstUser, join(ctx.stageRoot, folder)));
}

/**
 * Keeps Laravel's cached configuration out of a new release: the staging copy's
 * names the staging database, and the live site's was made from the code being
 * replaced. Laravel reads the live `.env` without one.
 */
export function leaveCachedConfig(ctx: PromoteContext, roots: string[]): void {
  for (const cached of roots.map((root) => join(root, LARAVEL_CACHED_CONFIG))) {
    const staged = join(ctx.stageRoot, cached);
    const had = existsForSite(ctx.dstUser, staged);
    if (had && !asSiteUser(ctx.dstUser, "rm", ["-f", "--", staged]).ok) failJob(ctx, `could not clear ${cached} from the new release; nothing was changed`);
    if (had || existsForSite(ctx.dstUser, join(ctx.dstRoot, cached))) {
      ctx.notes.push(`Laravel's cached configuration was left out, because it holds the credentials of the site it was made on; ${ctx.target} now reads its own .env, and php artisan config:cache there caches it again`);
    }
  }
}

async function promoteFiles(ctx: PromoteContext, live: SiteRow): Promise<void> {
  const paths = ctx.paths;
  ctx.srcRoot = join(htdocsOf(ctx.srcUser), ctx.source);
  ctx.dstRoot = join(htdocsOf(ctx.dstUser), ctx.target);
  if (!isDirectory(ctx.srcRoot)) failJob(ctx, `staging directory not found: ${ctx.srcRoot}`);
  if (!isDirectory(ctx.dstRoot)) failJob(ctx, `live directory not found: ${ctx.dstRoot}`);

  const uploads = stagingUploads(live.root, ctx.target);
  let liveDb = "";
  try { liveDb = siteDatabase(paths, ctx.target, live); } catch (error) { failJob(ctx, `${databaseFailure(error)}; nothing was changed`); }

  // Where they really are, as neither tar nor du finds them behind a link in the site.
  const skipped = uploads.flatMap((path) => {
    const folder = placeIn(ctx.srcUser, ctx.srcRoot, dirname(path));
    return folder === null ? [] : [join(folder, basename(path))];
  });
  setStep(ctx, "checking the disk space");
  requireDiskSpace(ctx, [
    { path: htdocsOf(ctx.dstUser), user: ctx.dstUser, bytes: diskUse(ctx.srcRoot, skipped.map((path) => join(ctx.srcRoot, path)), (command, args) => asSiteUser(ctx.srcUser, command, args)) },
    { path: ctx.dir, bytes: databaseUse(paths.mysqlDir ?? mysqlDataDir(), liveDb) / 2 },
  ]);

  // Taken before anything is touched, and taken even though this promote never
  // writes to the database: the code being promoted can run a destructive
  // migration on its first request, and by then the only copy of what the
  // database held is this one.
  if (liveDb) {
    setStep(ctx, `backing up the live database ${liveDb}`);
    const backup = join(ctx.dir, "live-db.sql.gz");
    const exported = runCommand(paths.clpctl, ["db:export", `--databaseName=${liveDb}`, `--file=${backup}`]);
    forwardCommandOutput(exported);
    if (!exported.ok) failJob(ctx, `clpctl db:export failed for ${liveDb}; nothing was changed`);
    chmodSync(backup, 0o600);
    ctx.dbBackup = backup;
  } else {
    logLine("the live site has no database, so there was nothing to back up");
  }

  setStep(ctx, "assembling the new release");
  ctx.stageRoot = join(htdocsOf(ctx.dstUser), `.clp-stager-promote-${ctx.id}`);
  jobSet(ctx.dir, "stageRoot", ctx.stageRoot);
  asSiteUser(ctx.dstUser, "rm", ["-rf", "--", ctx.stageRoot]);
  if (!asSiteUser(ctx.dstUser, "mkdir", ["-m", "755", "--", ctx.stageRoot]).ok) failJob(ctx, failureOf(`could not create ${ctx.stageRoot}; nothing was changed`, ctx.dstUser));
  const copy = await runTarCopy(ctx.srcRoot, ctx.srcUser, ctx.stageRoot, ctx.dstUser, skipped);
  if (copy.code >= 2) failJob(ctx, failureOf(`copying the staging files failed (tar exit ${copy.code})`, ctx.dstUser));
  if (copy.unread) ctx.notes.push(unreadNote(copy.unread, ctx.source));
  const roots = liveOwnedRoots(ctx, siteRow(ctx.paths, ctx.target)?.root ?? "");
  const copied = roots.flatMap((root) => PRESERVED_COPIED.map((name) => join(root, name)));
  const moved = roots.flatMap((root) => PRESERVED_MOVED.map((name) => join(root, name)));

  // Whatever the staging copy holds at these paths is dropped here rather than
  // after the switch, so the release that goes live never contains the staging
  // site's database credentials even for an instant.
  clearFromRelease(ctx, [...copied, ...moved]);
  const places = preservedPlaces(ctx, copied, moved);

  leaveCachedConfig(ctx, roots);

  // Then the live site's own copies go in, so the root that becomes live has
  // them from its first served request. A link is copied as one: its target
  // must not land in the new release under a configuration file's name.
  copyPreserved(ctx, places.copied);

  switchOver(ctx, places.moved);
  if (ctx.copiedPreserved.length === 0) {
    ctx.notes.push(`${ctx.target} had neither a wp-config.php nor a .env of its own, so the promoted release has none either; if the application needs one, write it with the live database's credentials`);
  }

  noteDatabase(ctx);
}

/** A site without a CloudPanel database may keep one in the files that were replaced. */
export function noteDatabase(ctx: PromoteContext): void {
  if (ctx.dbBackup) {
    ctx.notes.push(`The live database was not changed, so content edited in ${ctx.source}'s database is not on ${ctx.target}.`);
  } else if (ctx.siteType === "php") {
    ctx.notes.push(`CloudPanel lists no database for ${ctx.target}, so none was dumped. An SQLite database in its files was replaced with them, and is now only in the replaced files.`);
  }
}

export function copyPreserved(ctx: PromoteContext, copied: PreservedPlace[]): void {
  for (const { from, to } of copied) {
    const origin = join(ctx.dstRoot, from);
    if (!isRegularFile(origin) && !isLink(origin)) {
      warnLine(`${ctx.target}'s ${from} is not a file, so it was left where it is`);
      continue;
    }
    if (!asSiteUser(ctx.dstUser, "cp", ["-P", "--preserve=mode,timestamps", "--", origin, join(ctx.stageRoot, to)]).ok) {
      failJob(ctx, failureOf(`could not copy ${ctx.target}'s own ${from}; nothing was changed`, ctx.dstUser));
    }
    ctx.copiedPreserved.push(to);
    logLine(`kept the live site's own ${from}`);
  }
}

/** Puts the assembled release live and moves what the live site owns onto it. */
export function switchOver(ctx: PromoteContext, moved: PreservedPlace[]): void {
  setStep(ctx, `switching ${ctx.target} over`);
  ctx.prevRoot = join(dirname(ctx.dstRoot), `.clp-stager-prev-${ctx.target}-${ctx.id}`);
  jobSet(ctx.dir, "liveRoot", ctx.dstRoot);
  jobSet(ctx.dir, "prevRoot", ctx.prevRoot);
  // One path where both sides agree, as 2.2.0-rc.5 wrote and reads it.
  jobSet(ctx.dir, "preserved", JSON.stringify(moved.map((place) => place.from === place.to ? place.from : place)));
  // Before the root goes, so that one killed right after it is put back too.
  jobSet(ctx.dir, "swap", "moved");
  if (!moveRoot(ctx.dstUser, ctx.dstRoot, ctx.prevRoot)) failJob(ctx, `could not move ${ctx.dstRoot} aside; nothing was changed`);
  if (!moveRoot(ctx.dstUser, ctx.stageRoot, ctx.dstRoot)) failJob(ctx, `could not put the new release in place at ${ctx.dstRoot}`);
  ctx.swapped = true;
  ctx.stageRoot = "";

  setStep(ctx, "restoring what the live site owns");
  for (const place of moved) {
    const outcome = mergePreserved(join(ctx.prevRoot, place.from), join(ctx.dstRoot, place.to), ctx.dstUser);
    if (outcome === "failed") {
      failJob(ctx, `could not move ${ctx.target}'s own ${place.from} onto the new release; check that ${ctx.dstUser} owns it`);
    } else if (outcome === "moved") {
      ctx.movedPreserved.push(place);
      logLine(`kept the live site's own ${place.from}`);
    }
  }
  jobSet(ctx.dir, "swap", "done");
}

function promoteInstatic(ctx: PromoteContext, email: string, targetEmail: string): void {
  const dir = ctx.dir;
  const paths = ctx.paths;
  const sourceBackend = instaticBackendOf(paths, ctx.source);
  if (!sourceBackend) failJob(ctx, `${ctx.source} cannot be promoted: ${instaticReject || "its backend is not an Instatic instance this box manages"}`);
  const targetBackend = instaticBackendOf(paths, ctx.target);
  if (!targetBackend) failJob(ctx, `${ctx.target} cannot receive a promote: ${instaticReject || "its backend is not an Instatic instance this box manages"}`);
  ctx.srcPort = sourceBackend.port;
  ctx.dstPort = targetBackend.port;
  if (!email || !targetEmail) failJob(ctx, "promoting an Instatic site needs both instances' admin email addresses");

  const sourcePasswordPath = join(dir, "srcPassword");
  const targetPasswordPath = join(dir, "dstPassword");
  if (!isRegularFile(sourcePasswordPath) || statSync(sourcePasswordPath).size === 0) {
    failJob(ctx, "promoting an Instatic site needs the staging instance's admin password");
  }
  if (!isRegularFile(targetPasswordPath) || statSync(targetPasswordPath).size === 0) {
    failJob(ctx, "promoting an Instatic site needs the live instance's admin password");
  }
  const sourcePassword = readFileSync(sourcePasswordPath, "utf8").replace(/\n+$/g, "");
  const targetPassword = readFileSync(targetPasswordPath, "utf8").replace(/\n+$/g, "");
  const sourceMfa = jobGet(dir, "mfa");
  const targetMfa = jobGet(dir, "targetMfa");

  setStep(ctx, "checking the disk space");
  // Two bundles are kept with the job, and the live site takes one of them in.
  const staged = instaticUse(paths, ctx.srcUser, ctx.source);
  const siteHome = instaticMeta(paths, ctx.target, "storage") === "site-home";
  requireDiskSpace(ctx, [
    { path: dir, bytes: staged + instaticUse(paths, ctx.dstUser, ctx.target) },
    siteHome ? { path: htdocsOf(ctx.dstUser), bytes: staged, user: ctx.dstUser } : { path: paths.instaticDataDir, bytes: staged },
  ]);

  setStep(ctx, `signing in to ${ctx.source}`);
  const sourceLogin = instaticLogin(ctx, ctx.srcPort, ctx.source, join(dir, "cookies-src"), email, sourcePassword, sourceMfa, ctx.source);
  if (!sourceLogin.ok) failJob(ctx, sourceLogin.reason);
  rmSync(sourcePasswordPath, { force: true });
  exportInstaticSource(ctx, ctx.srcPort, ctx.source, join(dir, "site-bundle.zip"));

  setStep(ctx, `signing in to ${ctx.target}`);
  const targetLogin = instaticLogin(ctx, ctx.dstPort, ctx.target, join(dir, "cookies-dst"), targetEmail, targetPassword, targetMfa, ctx.target);
  if (!targetLogin.ok) failJob(ctx, targetLogin.reason);
  const stepUp = instaticStepUp(ctx, ctx.dstPort, ctx.target, join(dir, "cookies-dst"), targetPassword, targetMfa);
  if (!stepUp.ok) failJob(ctx, stepUp.reason);
  rmSync(targetPasswordPath, { force: true });
  rmSync(join(dir, "mfa"), { force: true });
  rmSync(join(dir, "targetMfa"), { force: true });

  // The import replaces the live instance's content wholesale, so its own
  // export is taken first. It is the only way back.
  setStep(ctx, `backing up ${ctx.target}'s current content`);
  const backup = join(dir, "live-bundle.zip");
  downloadInstaticBundle(ctx, ctx.dstPort, ctx.target, join(dir, "cookies-dst"), backup, "; nothing was changed");
  ctx.contentBackup = backup;

  const { tables, rows, media } = importInstaticBundle(ctx, ctx.dstPort, ctx.target, ctx.target, `importing ${ctx.source}'s content into ${ctx.target}`, siteHome ? ctx.dstUser : "");
  ctx.notes.push(
    `Publish ${ctx.target} once in its own admin before trusting it. The import brings no runtime assets.`,
    `The import replaced ${ctx.target}'s content with ${tables} table(s), ${rows} row(s) and ${media} media file(s). Anything written there since the staging copy was taken is only in the content export kept with this job.`,
    `Plugins and integration secrets are not copied. ${ctx.target} keeps its own, so install there any plugin you added on ${ctx.source}.`,
  );
}

async function cmdRunPromote(id: string, dir: string, paths: StagerActionPaths): Promise<void> {
  const transcript = startJobTranscript(join(dir, "log"));
  const ctx = newPromoteContext(id, dir, paths);
  try {
    ctx.source = jobGet(dir, "source");
    ctx.target = jobGet(dir, "target");
    const email = jobGet(dir, "email");
    const targetEmail = jobGet(dir, "targetEmail");
    if (!ctx.source || !ctx.target) failJob(ctx, "job record is incomplete");
    try {
      ctx.source = validateDomain(ctx.source, paths.panelIdentityFile, "source");
      ctx.target = validateDomain(ctx.target, paths.panelIdentityFile, "target");
      validateJob(id);
      if (email) validateEmail(email);
      if (targetEmail) validateEmail(targetEmail);
    } catch (error) {
      failJob(ctx, error instanceof Error ? error.message : "invalid job record");
    }

    const state = jobGet(dir, "state");
    if (state !== "queued") failJob(ctx, `job ${id} is ${state}, not queued`);

    markJobRunning(dir);
    ctx.rollbackActive = true;

    setStep(ctx, "reading both sites");
    let staging: SiteRow | null;
    let live: SiteRow | null;
    try {
      staging = siteRow(paths, ctx.source);
      live = siteRow(paths, ctx.target);
    } catch {
      failJob(ctx, "cannot read the panel database");
    }
    if (!staging) failJob(ctx, `no CloudPanel site for ${ctx.source}`);
    if (!live) failJob(ctx, `no CloudPanel site for ${ctx.target}`);
    if (!typeIsClonable(staging.type)) {
      failJob(ctx, `${ctx.source} is a '${staging.type}' site; only ${STAGER_SITE_TYPES.join(" ")} sites can be promoted`);
    }
    if (staging.type !== live.type) {
      failJob(ctx, `${ctx.source} is a '${staging.type}' site and ${ctx.target} is a '${live.type}' site; a promote does not change a site's type`);
    }
    ctx.siteType = staging.type;
    ctx.srcUser = staging.user;
    ctx.dstUser = live.user;
    if (!ctx.srcUser || !ctx.dstUser) failJob(ctx, "both sites must have a site user recorded");

    if (ctx.siteType === "reverse-proxy") {
      promoteInstatic(ctx, email, targetEmail);
    } else {
      await promoteFiles(ctx, live);
    }

    setStep(ctx, "recording the result");
    const result: PromoteResult = {
      siteType: ctx.siteType,
      siteUser: ctx.dstUser,
      previousRoot: ctx.prevRoot,
      preserved: [...ctx.copiedPreserved, ...ctx.movedPreserved.map(({ to }) => to)],
      databaseBackup: ctx.dbBackup || null,
      contentBackup: ctx.contentBackup || null,
      notes: ctx.notes,
    };
    writeJobResult(dir, result);
    jobSet(dir, "finishedAt", jobTimestamp());
    ctx.rollbackActive = false;
    logLine(`promote complete: ${ctx.source} onto ${ctx.target}`);
    jobSet(dir, "state", "done");
  } catch (error) {
    if (ctx.rollbackActive) rollbackPromote(ctx);
    if (!(error instanceof JobFailure) && !ctx.failed) {
      const message = error instanceof Error ? error.message : "promote failed";
      recordJobFailure("stager", dir, message, { finishedAt: false });
    }
    if (error instanceof JobFailure) throw error;
    throw new JobFailure(error instanceof Error ? error.message : "promote failed");
  } finally {
    transcript.stop();
  }
}

/** What a promote was to move onto its release and is still in the replaced root; null when its record does not say. */
function leftBehind(dir: string, prevRoot: string): PreservedPlace[] | null {
  let preserved: unknown;
  try { preserved = JSON.parse(jobGet(dir, "preserved")); } catch { return null; }
  if (!Array.isArray(preserved)) return null;
  return preserved
    .map((place) => typeof place === "string" ? { from: place, to: place } : place as PreservedPlace)
    .filter((place) => typeof place?.from === "string" && typeof place.to === "string" && pathExists(join(prevRoot, place.from)));
}

/** The replaced root that still holds uploads of `target`, after a promote that was cut off. Their place is in that promote's release. */
function unfinishedRoot(paths: StagerActionPaths, target: string): string | null {
  for (const id of listJobIds(paths.jobsDir)) {
    const dir = jobDir(paths.jobsDir, id);
    if (jobGet(dir, "kind") !== "promote" || jobGet(dir, "target") !== target || jobGet(dir, "swap") !== "moved") continue;
    const prevRoot = jobGet(dir, "prevRoot");
    if (prevRoot && leftBehind(dir, prevRoot)?.length) return prevRoot;
  }
  return null;
}

/**
 * Moves the uploads a promote that died after its second rename left in the
 * previous root. What the site got since is linked in beside them first.
 */
function finishPreserved(dir: string, liveRoot: string, prevRoot: string): boolean {
  const left = leftBehind(dir, prevRoot);
  if (!left) return false;
  const user = userOfRoot(liveRoot);
  for (const place of left) {
    const from = join(prevRoot, place.from);
    if (mergePreserved(from, join(liveRoot, place.to), user) !== "moved") {
      warnLine(`could not move ${from} onto ${liveRoot}, where a promote was interrupted; it is kept there`);
      return false;
    }
  }
  jobSet(dir, "swap", "done");
  return left.length > 0;
}

const stagerLock = (paths: Pick<StagerActionPaths, "lockDir">, target: string) => join(paths.lockDir, `stager-${target}.lock`);

/**
 * Every finished promote whose target nothing works on, with that target's
 * lock held. A failed one is recorded as such before it has rolled back, and
 * keeps the lock until it has.
 */
function* settledPromotes(paths: StagerActionPaths): Generator<{ id: string; dir: string }> {
  for (const id of listJobIds(paths.jobsDir)) {
    const dir = jobDir(paths.jobsDir, id);
    const target = jobGet(dir, "target");
    if (jobGet(dir, "kind") !== "promote" || !target) continue;
    const lock = tryAcquireFileLockSync(stagerLock(paths, target));
    if (!lock) continue;
    try {
      if (isTerminalJobState(jobGet(dir, "state"))) yield { id, dir };
    } finally {
      lock.release();
    }
  }
}

/**
 * Put back a document root whose promote died between the two renames. The
 * window is one rename wide, but a site with no document root is the worst
 * state this addon can leave behind.
 */
export function recoverInterruptedPromotions(paths: StagerActionPaths): number {
  let recovered = 0;
  for (const { dir } of settledPromotes(paths)) {
    if (jobGet(dir, "swap") !== "moved") continue;
    const liveRoot = jobGet(dir, "liveRoot");
    const prevRoot = jobGet(dir, "prevRoot");
    if (!liveRoot || !prevRoot) continue;
    if (!pathExists(prevRoot)) {
      // An operator already put it back, so nothing is left to recover.
      if (pathExists(liveRoot)) jobSet(dir, "swap", "done");
      continue;
    }
    if (pathExists(liveRoot)) {
      if (finishPreserved(dir, liveRoot, prevRoot)) recovered++;
      continue;
    }
    warnLine(`restoring ${liveRoot}: a promote was interrupted while switching it over`);
    if (moveRoot(userOfRoot(liveRoot), prevRoot, liveRoot)) {
      jobSet(dir, "swap", "rolled-back");
      recovered++;
    } else {
      warnLine(`could not restore ${liveRoot} from ${prevRoot}`);
    }
  }
  return recovered;
}

/** The replaced document root a promote's record names, while it is there. */
function retiredRoot(dir: string): string | null {
  const prevRoot = jobGet(dir, "prevRoot");
  return prevRoot.includes("/.clp-stager-prev-") && prevRoot.endsWith(`-${basename(dir)}`) && existsNoFollow(prevRoot) ? prevRoot : null;
}

/**
 * Driven from the records, not a directory scan, because the record is what
 * says which path this addon put there; so it runs before pruneJobs.
 */
export function dropExpiredPromoteRoots(paths: StagerActionPaths): number {
  let removed = 0;
  for (const { dir } of settledPromotes(paths)) {
    if (!findOlderThan(dir, 24 * 60 * 60 * 1000, JOB_RETENTION_DAYS)) continue;
    // An unfinished switch may still have the site's uploads there.
    if (jobGet(dir, "swap") === "moved") continue;
    const prevRoot = retiredRoot(dir);
    if (!prevRoot) continue;
    try {
      removeNoFollow(prevRoot);
      removed++;
    } catch (error) {
      warnLine(`could not remove ${prevRoot}: ${errorMessage(error)}`);
    }
  }
  return removed;
}

/** The release a killed promote was assembling, or the one its rollback had taken off: each a copy of the staging site. */
function promoteLeftovers(id: string, dir: string): string[] {
  // Until the live site has a document root again, nothing is thrown away.
  if (jobGet(dir, "kind") !== "promote" || jobGet(dir, "swap") === "moved") return [];
  const stageRoot = jobGet(dir, "stageRoot");
  const discard = jobGet(dir, "discard");
  return [
    stageRoot.endsWith(`/.clp-stager-promote-${id}`) ? stageRoot : "",
    discard.includes("/.clp-stager-prev-") && discard.endsWith(`-${id}.discard`) ? discard : "",
  ].filter((path) => path && existsNoFollow(path));
}

export function dropPromoteLeftovers(paths: StagerActionPaths): number {
  let removed = 0;
  for (const { id, dir } of settledPromotes(paths)) {
    for (const path of promoteLeftovers(id, dir)) {
      try { removeNoFollow(path); removed++; } catch (error) { warnLine(`could not remove ${path}: ${errorMessage(error)}`); }
    }
  }
  return removed;
}

type Redaction = { database: boolean; instatic: boolean };
const NO_REDACTION: Redaction = { database: false, instatic: false };

function redactJobResult(result: unknown, redact: Redaction): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const copy: Record<string, unknown> = { ...(result as Record<string, unknown>) };
  if (redact.database && copy.database && typeof copy.database === "object" && !Array.isArray(copy.database)) {
    copy.database = { ...(copy.database as Record<string, unknown>), password: "" };
  }
  if (redact.instatic && copy.instatic && typeof copy.instatic === "object" && !Array.isArray(copy.instatic)) {
    copy.instatic = { ...(copy.instatic as Record<string, unknown>), password: "" };
  }
  return copy;
}

function jobJson(
  paths: StagerActionPaths,
  dir: string,
  id: string,
  hasPanelDb: boolean,
  panelSites: Set<string>,
  redact: Redaction = NO_REDACTION,
): JobView {
  const target = jobGet(dir, "target");
  const source = jobGet(dir, "source");
  const done = hasPanelDb && jobGet(dir, "state") === "done";
  const panelSite = done && target ? panelSites.has(target) : null;
  const sourcePanelSite = done && source ? panelSites.has(source) : null;
  const portText = jobGet(dir, "port");
  const rawResult = readJobResult(dir);
  return {
    id,
    kind: jobGet(dir, "kind") || "clone",
    source,
    target,
    port: /^\d+$/.test(portText) ? Number(portText) || 0 : 0,
    ...jobCommonFields(dir),
    result: redactJobResult(rawResult, redact),
    panelSite,
    sourcePanelSite,
  };
}

function cmdJob(paths: StagerActionPaths, id: string, redact: Redaction = NO_REDACTION): void {
  emitJob(paths.jobsDir, id, (dir) => {
    const panel = panelDomains(paths);
    return jobJson(paths, dir, id, panel.readable, panel.domains, redact);
  }, (data) => emitStagerOk(paths, data));
}

async function cmdWatchJob(paths: StagerActionPaths, id: string, redactSecrets: () => Redaction): Promise<void> {
  // Only a finished clone is checked against the panel, so a running one
  // never opens its database.
  await watchJob(paths.jobsDir, id, (dir) => {
    const panel = jobGet(dir, "state") === "done"
      ? panelDomains(paths)
      : { readable: false, domains: new Set<string>() };
    return jobJson(paths, dir, id, panel.readable, panel.domains, redactSecrets());
  }, (data) => emitStagerOk(paths, data));
}

function cmdJobs(paths: StagerActionPaths, redact: Redaction = NO_REDACTION): void {
  const panel = panelDomains(paths);
  const jobs = jobViews(paths.jobsDir, (dir, id) => jobJson(paths, dir, id, panel.readable, panel.domains, redact));
  emitStagerOk(paths, { jobs });
}

function finishedClones(paths: StagerActionPaths): FinishedClone[] {
  return listJobIds(paths.jobsDir).map((id) => jobDir(paths.jobsDir, id))
    .filter((dir) => jobGet(dir, "kind") !== "promote" && jobGet(dir, "state") === "done")
    .map((dir) => ({ domain: jobGet(dir, "target"), user: readJobResult<JobResult>(dir)?.siteUser ?? "" }));
}

function cmdMail(paths: StagerActionPaths): void {
  emitStagerOk(paths, { copies: copyMail(mailPaths(paths), finishedClones(paths)) });
}

const siteVhostPaths = (paths: StagerActionPaths) =>
  ({ panelDb: paths.panelDb, sqlite3: paths.sqlite3, nginxVhostDir: paths.nginxVhostDir, tempDir: paths.tempDir });

const DIR_NOFOLLOW = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_NOFOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const PLACEHOLDER_READ_LIMIT = 4096;

/**
 * Verifies without following symlinks under `homeRoot` that `<user>/htdocs/<domain>/<sub>`
 * is a real directory and that `<domain>` holds only CloudPanel's placeholder page (or no
 * index page). Bounds `index.php` reads and uses `O_NONBLOCK` so a site user cannot hang
 * or OOM root during repair.
 */
function copyNeedsSubRoot(homeRoot: string, user: string, domain: string, sub: string): boolean {
  if (!/^[a-z][-a-z0-9_]*$/i.test(user)) return false;
  if (!domain || domain === "." || domain === ".." || domain.includes("/")) return false;
  if (!/^[\w-]+(?:\/[\w-]+)*$/.test(sub)) return false;

  const stepDir = (parentFd: number, parts: string[]): number => {
    let cur = parentFd;
    let ownsCur = false;
    try {
      for (const part of parts) {
        const next = openSync(at(cur, part), DIR_NOFOLLOW);
        if (ownsCur) closeSync(cur);
        cur = next;
        ownsCur = true;
      }
      return cur;
    } catch (error) {
      if (ownsCur) closeSync(cur);
      throw error;
    }
  };

  let homeFd = -1;
  let siteFd = -1;
  try {
    homeFd = openSync(homeRoot, constants.O_RDONLY | constants.O_DIRECTORY);
    siteFd = stepDir(homeFd, [user, "htdocs", domain]);
    const subFd = stepDir(siteFd, sub.split("/"));
    closeSync(subFd);

    try {
      lstatSync(at(siteFd, "index.html"));
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }

    let indexFd = -1;
    try {
      indexFd = openSync(at(siteFd, "index.php"), FILE_NOFOLLOW);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    try {
      if (!fstatSync(indexFd).isFile()) return false;
      const buf = Buffer.allocUnsafe(PLACEHOLDER_READ_LIMIT);
      const read = readSync(indexFd, buf, 0, PLACEHOLDER_READ_LIMIT, 0);
      return buf.subarray(0, read).toString("utf8").includes("Hello World :-)");
    } finally {
      closeSync(indexFd);
    }
  } catch {
    return false;
  } finally {
    if (siteFd !== -1) closeSync(siteFd);
    if (homeFd !== -1) closeSync(homeFd);
  }
}

/**
 * Copies made before 2.2 got neither their source's root directory nor its
 * backend: a framework's copy serves the directory its `.env` is in, and one
 * whose source has Varnish answers 403. The copy's own template says which
 * root it needs.
 */
export function repairCopies(paths: StagerActionPaths, homeRoot = "/home"): string[] {
  type Copy = { domain: string; user: string; root: string; varnish: number; body: string; sub: string };
  let copies: Copy[];
  try {
    copies = queryPanel(paths, (db) => db.query<Copy, []>(
      `SELECT s.domain_name AS domain, s.user, s.root_directory AS root, s.varnish_cache AS varnish, s.vhost_template AS body,
              COALESCE(t.root_directory, '') AS sub
         FROM site s LEFT JOIN vhost_template t ON t.name = s.application
        WHERE s.type = 'php' AND s.user LIKE 'addon-%' AND s.vhost_template <> ''`,
    ).all());
  } catch {
    return [];
  }
  return copies.flatMap(({ domain, user, root, varnish, body, sub }) => {
    if (paths.jobsDir && isActiveJobState(jobStateFor(paths, domain))) return [];
    const lostRoot = root === domain && copyNeedsSubRoot(homeRoot, user, domain, sub);
    const next = Number(varnish) === 1 ? body : body.replaceAll(VARNISH_PLACEHOLDER, "proxy_pass http://127.0.0.1:8080;");
    if (!lostRoot && next === body) return [];
    try {
      if (lostRoot) moveSiteRoot(siteVhostPaths(paths), domain, join(domain, sub));
      if (next !== body) replaceSiteVhost(siteVhostPaths(paths), domain, next);
      return [domain];
    } catch (error) {
      warnLine(`could not repair the copy ${domain}: ${errorMessage(error)}`);
      return [];
    }
  });
}

function cmdPrune(paths: StagerActionPaths): void {
  const expiredRoots = dropExpiredPromoteRoots(paths);
  const { removed, stuck } = pruneJobs({
    addon: "stager",
    jobsDir: paths.jobsDir,
    retentionDays: JOB_RETENTION_DAYS,
    stuckMessage: "the clone job stopped without recording a result",
    warnStuck: true,
    keep: (dir) => jobGet(dir, "kind") === "promote" && (jobGet(dir, "swap") === "moved" || retiredRoot(dir) !== null || promoteLeftovers(basename(dir), dir).length > 0),
  });
  // After pruneJobs, which marks a killed promote failed.
  const promotionsRecovered = recoverInterruptedPromotions(paths);
  const rootsRemoved = expiredRoots + dropPromoteLeftovers(paths);

  const vhostsRecovered = recoverCarriedVhosts(paths);
  try {
    for (const entry of readdirSync(paths.tempDir)) {
      if (!entry.startsWith("clp-stager-stage.")) continue;
      const path = join(paths.tempDir, entry);
      if (isDirectory(path) && findOlderThan(path, 60 * 1000, 1440)) rmSync(path, { recursive: true, force: true });
    }
  } catch {
  }
  const copiesRepaired = repairCopies(paths);
  if (copiesRepaired.length) logLine(`served from the right root directory and backend again: ${copiesRepaired.join(", ")}`);
  emitStagerOk(paths, { removed, stuck, vhostsRecovered, promotionsRecovered, rootsRemoved });
}

const STAGER_WRITE_VERBS = new Set<StagerVerb>(["clone", "promote"]);

function authorizeStagerAction(
  action: ParsedStagerAction,
  paths: StagerActionPaths,
  options?: StagerActionOptions,
): { redactSecrets: () => Redaction; instaticWrite: boolean } {
  const auth = authorizeDelegatedAction({
    addon: "stager",
    asUser: action.asUser,
    previewUser: action.previewUser,
    accessLevel: action.accessLevel,
    writeRequired: STAGER_WRITE_VERBS.has(action.verb),
    panelDb: paths.panelDb,
    accessFile: paths.accessFile,
    accessRootUid: options?.accessRootUid,
    requireRole: { role: "ROLE_SITE_MANAGER", message: "Stager is only available to Site Managers and Administrators" },
  });
  if (!auth.delegated) return { redactSecrets: () => NO_REDACTION, instaticWrite: true };
  return {
    // Read again for every snapshot of a watched job, so a grant lowered to Read
    // redacts the next one before the gateway's own recheck ends the stream.
    redactSecrets: () => {
      if (auth.readOnly) return { database: true, instatic: true };
      const latest = readAccessPolicy(paths.accessFile ?? ACCESS_FILE, options?.accessRootUid ?? 0);
      const database = effectiveAddonAccess(latest, auth.role, auth.targetUser, "stager").level !== "write";
      return { database, instatic: database || effectiveAddonAccess(latest, auth.role, auth.targetUser, "instatic").level !== "write" };
    },
    instaticWrite: effectiveAddonAccess(auth.policyState, auth.role, auth.targetUser, "instatic").level === "write",
  };
}

async function dispatch(
  action: ParsedStagerAction,
  paths: StagerActionPaths,
  releaseLock: () => void,
  redactSecrets: () => Redaction,
  instaticWrite: boolean,
): Promise<void> {
  switch (action.verb) {
    case "sites": cmdSites(paths); return;
    case "jobs": cmdJobs(paths, redactSecrets()); return;
    case "mail": cmdMail(paths); return;
    case "set-mail":
      await setCopyMail(mailPaths(paths), finishedClones(paths), action.domain, action.hold === "yes");
      cmdMail(paths);
      return;
    case "prune":
      try {
        await syncCopyMail(mailPaths(paths), finishedClones(paths));
      } catch (error) {
        warnLine(`the mail of staging copies could not be checked: ${errorMessage(error)}`);
      }
      cmdPrune(paths);
      return;
    case "describe": cmdDescribe(paths, action.domain); return;
    case "clone": cmdClone(action, paths, releaseLock, instaticWrite); return;
    case "promote": cmdPromote(action, paths, releaseLock, instaticWrite); return;
    case "run": await cmdRun(action.job, paths); return;
    case "job": cmdJob(paths, action.job, redactSecrets()); return;
    case "watch-job": await cmdWatchJob(paths, action.job, redactSecrets); return;
  }
}

export async function runStagerAction(argv: string[], options?: StagerActionOptions): Promise<number> {
  const emitReply = options?.emitReply !== false;
  try {
    requireRoot("stager", options?.rootUid);
    const paths = pathsFor(options);
    const action = parseAction(argv, paths);
    if (action.verb === "prune" && !readPanelIdentity(paths.panelIdentityFile)) {
      failAction("the CloudPanel panel identity is missing or malformed");
    }
    const { redactSecrets, instaticWrite } = authorizeStagerAction(action, paths, options);
    mkdirSync(paths.jobsDir, { recursive: true });
    chmodSync(paths.jobsDir, 0o700);

    let lock: FileLockHandle | null = null;
    const releaseLock = () => {
      lock?.release();
      lock = null;
    };
    try {
      if (action.verb === "clone" || action.verb === "promote") {
        lock = await acquireFileLock(
          stagerLock(paths, action.target),
          30,
          `another operation is already running for ${action.target}`,
        );
      } else if (action.verb === "run") {
        const target = jobGet(jobDir(paths.jobsDir, action.job), "target");
        if (target) {
          const normalized = validateDomain(target, paths.panelIdentityFile, "target");
          lock = await acquireFileLock(
            stagerLock(paths, normalized),
            30,
            `another operation is already running for ${normalized}`,
          );
        }
      }
      await dispatch(action, paths, releaseLock, redactSecrets, instaticWrite);
      return 0;
    } finally {
      releaseLock();
    }
  } catch (error) {
    if (error instanceof JobFailure) return 1;
    return reportActionFailure("stager", error, emitReply);
  }
}
