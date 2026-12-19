import { errorMessage } from "../../lib/errors";
import { CLI_BIN, LOCK_DIR, PANEL_DB, SYSTEMD_DIR, addonStateDir, PANEL_IDENTITY_PATH } from "../../lib/paths";
import { hasSite, withPanelDb } from "../../lib/panel-db";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, copyFileSync, cpSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, constants, openSync,
  readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { writeFileAtomic } from "../../lib/atomic-write";
import { basename, dirname, join } from "node:path";
import {
  at, copyFileAt, copyFileNoFollow, copyTreeNoFollow, mkdirNoFollow, openFileNoFollow, readFileNoFollow, removeNoFollow, withDirNoFollow,
} from "../../lib/no-follow";
import { ActionCommandFailure, ActionFailure, emitActionOk, failAction, reportActionFailure } from "../../lib/action";
import { commandFailure, runCommand } from "../../lib/command";
import { validateDomain } from "../../lib/panel-identity";
import { availableSiteUser, siteUserTaken } from "../../lib/site-user";
import { readable } from "../../lib/files";
import { validateFlag, validatePort, validateTag } from "../../lib/validate";
import { withFileLock } from "../../lib/file-lock";
import {
  diagnostic, emitJob, forwardCommandOutput, jobCommonFields, jobGet, jobSet, jobTimestamp,
  JOB_ID_RE, jobViews, markJobDone, markJobRunning, pruneJobs, queueJob, recordJobFailure, requireJobDir,
  runStdoutAsDiagnostic, setJobStep, startJobTranscript, watchJob, type JobTranscript, type PruneJobsResult,
} from "../../lib/job-store";
import { INSTATIC_VERBS } from "./verbs";
import { tagArchRefusal } from "./app/tags";
import { PANEL_USER_NAME_RE, panelUserRole, panelUserSites } from "../../lib/panel-users";
import { ACCESS_FILE, effectiveAddonAccess, levelSatisfies, readAccessPolicy } from "../../lib/delegated-access";
import { ensureMailBridge, ensureMailNetwork, MAIL_HOST, MAIL_NETWORK, seedRelayConnector } from "./mail-bridge";

const REGISTRY_IMAGE = "ghcr.io/corebunch/instatic";
const CONTAINER_PORT = 3001;
const HEALTH_TIMEOUT = 60;
// Creation records are kept as long as the stager's clone records, so the two
// addons expire their history on the same schedule.
const JOB_RETENTION_DAYS = 14;

export interface InstaticJobView {
  id: string;
  domain: string;
  port: number;
  tag: string;
  tls: boolean;
  /** Absent on records written before it was kept. */
  certificate?: "issued" | "failed" | "none";
  /** Records written before updates were jobs are creations. */
  kind: "create" | "update";
  /** The version an update started from. */
  fromTag?: string;
  state: "queued" | "running" | "done" | "failed" | "unknown";
  step: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface InstaticActionPaths {
  lockDir: string;
  dataBaseDir: string;
  backupDir: string;
  jobsDir: string;
  actionBinary: string;
  panelDb: string;
  clpctl: string;
  panelIdentityFile: string;
  homeDir: string;
  systemdDir: string;
  accessFile?: string;
}

export const DEFAULT_INSTATIC_ACTION_PATHS: InstaticActionPaths = {
  lockDir: LOCK_DIR,
  dataBaseDir: addonStateDir("instatic"),
  backupDir: "/var/backups/clp-addons/instatic",
  jobsDir: `${addonStateDir("instatic")}/jobs`,
  actionBinary: CLI_BIN,
  panelDb: PANEL_DB,
  clpctl: "/usr/bin/clpctl",
  panelIdentityFile: PANEL_IDENTITY_PATH,
  homeDir: "/home",
  systemdDir: SYSTEMD_DIR,
};

type InstaticVerb = keyof typeof INSTATIC_VERBS;

interface ParsedInstaticAction {
  verb: InstaticVerb;
  domain: string;
  port: string;
  tag: string;
  confirm: string;
  tls: string;
  job: string;
  isAsync: boolean;
  fromBackup?: boolean;
  asUser: string;
  accessLevel: "" | "read" | "write";
}

interface InstaticActionOptions {
  paths?: Partial<InstaticActionPaths>;
  /** Test-only process identity override; CLI and gateway callers omit it. */
  rootUid?: number;
  /** Test-only owner uid override for access.json verification; production always uses 0. */
  accessRootUid?: number;
  /** Test-only validator override for fixtures that cannot own a root-owned identity file. */
  domainValidator?: (value: string) => string;
}

interface SiteProxyCheck {
  ok: boolean;
  reason: string;
}

interface PanelSiteQuery {
  ok: boolean;
  exists: boolean;
}

function pathsFor(options?: InstaticActionOptions): InstaticActionPaths {
  return { ...DEFAULT_INSTATIC_ACTION_PATHS, ...options?.paths };
}

function requireRoot(options?: InstaticActionOptions): void {
  if ((options?.rootUid ?? process.getuid?.()) !== 0) failAction("instatic actions must run as root");
}

function validateJobId(id: string): string {
  if (!JOB_ID_RE.test(id)) failAction(`'${id}' is not a valid job id`);
  return id;
}

function certificateOf(dir: string): Pick<InstaticJobView, "certificate"> {
  const value = jobGet(dir, "certificate");
  return value === "issued" || value === "failed" || value === "none" ? { certificate: value } : {};
}

function jobJson(dir: string, id: string): InstaticJobView {
  const common = jobCommonFields(dir);
  const state = (["queued", "running", "done", "failed"].includes(common.state)
    ? common.state
    : "unknown") as InstaticJobView["state"];
  return {
    id,
    domain: jobGet(dir, "domain"),
    port: Number(jobGet(dir, "port")) || 0,
    tag: jobGet(dir, "tag"),
    tls: jobGet(dir, "tls") === "yes",
    ...certificateOf(dir),
    kind: jobGet(dir, "kind") === "update" ? "update" : "create",
    ...(jobGet(dir, "fromTag") ? { fromTag: jobGet(dir, "fromTag") } : {}),
    state,
    step: common.step,
    createdAt: common.createdAt,
    // Absent rather than empty: the UI renders a row per timestamp it has.
    startedAt: common.startedAt || undefined,
    finishedAt: common.finishedAt || undefined,
    error: common.error || undefined,
  };
}

function setStep(dir: string, step: string): void {
  setJobStep("instatic", dir, step);
}

function validateRunnableTag(tag: string): void {
  const refusal = tagArchRefusal(validateTag(tag));
  if (refusal) failAction(refusal);
}

function parseAction(argv: string[], paths: InstaticActionPaths, options?: InstaticActionOptions): ParsedInstaticAction {
  const checkDomain = (value: string) => (options?.domainValidator ? options.domainValidator(value) : validateDomain(value, paths.panelIdentityFile));
  argv = argv.flatMap((arg) => /^--(?:domain|port|tag|confirm|tls|job|as-user|access-level)=/.test(arg)
    ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg]);
  if (argv.length === 0) {
    failAction("usage: clp-addons action instatic {list|create|update|recreate|start|stop|restart|delete|snapshot|backup|status|logs|job|watch-job|jobs|prune|run} [options]");
  }

  const verb = argv[0] as string;
  let domain = "";
  let port = "";
  let tag = "";
  let confirm = "";
  let tls = "no";
  let job = "";
  let isAsync = false;
  let fromBackup = false;
  let asUser = "";
  let accessLevel: "" | "read" | "write" = "";

  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--from-backup") {
      fromBackup = true;
    } else if (flag === "--async") {
      isAsync = true;
    } else if (
      flag === "--domain" || flag === "--port" || flag === "--tag" || flag === "--confirm"
      || flag === "--tls" || flag === "--job" || flag === "--as-user" || flag === "--access-level"
    ) {
      if (i + 1 >= argv.length) failAction(`${flag} needs a value`);
      const value = argv[++i]!;
      if (flag === "--domain") domain = value;
      else if (flag === "--port") port = value;
      else if (flag === "--tag") tag = value;
      else if (flag === "--confirm") confirm = value;
      else if (flag === "--job") job = value;
      else if (flag === "--as-user") asUser = value;
      else if (flag === "--access-level") {
        if (value !== "read" && value !== "write") failAction("invalid access level");
        accessLevel = value;
      } else tls = value;
    } else {
      failAction(`unknown argument: '${flag}'`);
    }
  }
  if (asUser && !PANEL_USER_NAME_RE.test(asUser)) failAction("that is not a valid panel user name");
  if (accessLevel && !asUser) failAction("--access-level requires --as-user");

  let normalizedDomain = domain;
  if (fromBackup && verb !== "recreate") failAction("--from-backup is only valid with recreate");
  switch (verb) {
    case "list":
    case "jobs":
    case "prune":
      break;
    case "backup":
      if (domain) normalizedDomain = checkDomain(domain);
      break;
    case "job":
    case "watch-job":
    case "run":
      if (!job) failAction(`${verb} requires --job`);
      validateJobId(job);
      break;
    case "create":
      normalizedDomain = checkDomain(domain);
      validatePort(port);
      validateRunnableTag(tag);
      validateFlag(tls, "tls");
      break;
    case "update":
      normalizedDomain = checkDomain(domain);
      validateRunnableTag(tag);
      break;
    case "start":
    case "stop":
    case "restart":
    case "recreate":
    case "snapshot":
    case "status":
    case "logs":
      normalizedDomain = checkDomain(domain);
      break;
    case "delete":
      normalizedDomain = checkDomain(domain);
      break;
    default:
      failAction(`unknown verb: '${verb}'`);
  }

  switch (verb) {
    case "list":
    case "jobs":
    case "prune":
      // This intentionally omits --tls, preserving the original clp-action-instatic
      // wrapper's accepted-but-ignored option for compatibility.
      if (domain || port || tag || confirm || job) failAction(`${verb} takes no arguments`);
      break;
    case "job":
    case "watch-job":
    case "run":
      if (domain || port || tag || confirm) failAction(`${verb} takes only --job`);
      break;
    case "update":
      if (port) failAction("update does not take --port");
      break;
    case "delete":
      if (port || tag) failAction("delete takes only --domain and --confirm");
      break;
    case "create":
      // --confirm is accepted and ignored.
      break;
    default:
      if (port || tag || confirm || job) failAction(`${verb} takes only --domain`);
      break;
  }

  if (verb === "backup" && (isAsync || tls !== "no")) failAction("backup takes only --domain");
  if (asUser && (verb === "run" || verb === "prune" || verb === "backup")) {
    failAction(`${verb} does not accept --as-user`);
  }
  return { verb: verb as InstaticVerb, domain: normalizedDomain, port, tag, confirm, tls, job, isAsync, fromBackup, asUser, accessLevel };
}

function containerName(domain: string): string {
  return `instatic-${domain}`;
}

function instanceDir(domain: string, paths: InstaticActionPaths): string {
  return join(paths.dataBaseDir, domain);
}

interface InstanceStorage extends SnapshotSources {
  legacy: boolean;
}

// CloudPanel archives the whole site home. Keep private application state out
// of the document root; only media belongs in the File Manager's htdocs tree.
export function homeStorage(domain: string, paths: InstaticActionPaths): InstanceStorage {
  const metaFile = join(instanceDir(domain, paths), "meta.json");
  const user = siteUserOf(domain, paths) ?? readMeta("siteUser", metaFile);
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user) || user.trim() !== user || user === "clp") {
    failAction(`no valid CloudPanel site user for ${domain}`);
  }
  const home = join(paths.homeDir, user);
  return {
    legacy: false,
    dataDir: join(home, "instatic", domain, "data"),
    envFile: join(home, "instatic", domain, ".instatic.env"),
    uploadsDir: join(home, "htdocs", domain, "uploads"),
    metaFile,
  };
}

export function instanceStorage(domain: string, paths: InstaticActionPaths): InstanceStorage {
  const dir = instanceDir(domain, paths);
  const metaFile = join(dir, "meta.json");
  if (readMeta("storage", metaFile) === "site-home") return homeStorage(domain, paths);
  // Old instances keep working until their next recreate/update. Native
  // backups refuse these until migration puts uploads in the site home too.
  return { legacy: true, dataDir: join(dir, "data"), uploadsDir: join(dir, "uploads"), envFile: join(dir, "instatic.env"), metaFile };
}

function assertSafePath(path: string): void {
  for (let part = path; ; part = dirname(part)) {
    try {
      if (lstatSync(part).isSymbolicLink()) failAction(`refusing symlinked storage path: ${part}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (dirname(part) === part) break;
  }
}

function checkStorage(storage: SnapshotSources): void {
  for (const path of [storage.dataDir, storage.uploadsDir, storage.envFile]) assertSafePath(path);
}

function removeStorage(storage: SnapshotSources): void {
  checkStorage(storage);
  for (const path of [storage.dataDir, storage.uploadsDir, storage.envFile]) removeNoFollow(path);
}

function requireEmptyStorage(storage: SnapshotSources): void {
  checkStorage(storage);
  for (const path of [storage.dataDir, storage.uploadsDir, storage.envFile]) {
    if (existsSync(path)) failAction(`storage already exists at ${path}; refusing to overwrite it`);
  }
}

function rejectOrphanedLegacyStorage(dir: string): void {
  for (const entry of ["data", "uploads", "instatic.env"]) {
    if (existsSync(join(dir, entry))) failAction(`existing application data at ${dir} has no metadata; restore its meta.json before recreating`);
  }
}

function writeMetaFile(file: string, content: string): void {
  writeFileAtomic(file, content, { mode: 0o600 });
}

function isRegularFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function readMeta(key: string, file: string): string {
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return "";
  }
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`.*"${escapedKey}"\\s*:\\s*"?([^",}]*)"?[^\\n]*$`);
  for (const line of content.split("\n")) {
    const match = line.match(pattern);
    if (match) return match[1] ?? "";
  }
  return "";
}

function queryPanel<T>(paths: InstaticActionPaths, query: (db: Database) => T): T {
  return withPanelDb(paths.panelDb, query);
}

function panelSiteExists(domain: string, paths: InstaticActionPaths): PanelSiteQuery {
  try {
    return { ok: true, exists: queryPanel(paths, (db) => hasSite(db, domain)) };
  } catch {
    return { ok: false, exists: false };
  }
}

function panelSiteDomains(paths: InstaticActionPaths): { readable: boolean; domains: Set<string> } {
  if (!readable(paths.panelDb)) return { readable: false, domains: new Set() };
  try {
    const rows = queryPanel(paths, (db) => db.query("SELECT domain_name FROM site;").all() as Array<{ domain_name?: unknown }>);
    return {
      readable: true,
      domains: new Set(rows.map((row) => typeof row.domain_name === "string" ? row.domain_name : "")),
    };
  } catch {
    return { readable: true, domains: new Set() };
  }
}

function siteIsOurProxy(domain: string, port: string | number, paths: InstaticActionPaths): SiteProxyCheck {
  if (!readable(paths.panelDb)) return { ok: false, reason: "the panel database could not be read" };
  try {
    const row = queryPanel(paths, (db) => db.query(
      "SELECT type, COALESCE(reverse_proxy_url, '') AS url FROM site WHERE domain_name = ?;",
    ).get(domain) as { type?: unknown; url?: unknown } | null);
    const type = typeof row?.type === "string" ? row.type : "";
    const url = typeof row?.url === "string" ? row.url : "";
    if (type !== "reverse-proxy") return { ok: false, reason: `it is a '${type}' site, not a reverse proxy` };
    const expected = `http://127.0.0.1:${String(port)}`;
    if (url !== expected) return { ok: false, reason: `it proxies '${url}' rather than ${expected}` };
    return { ok: true, reason: "" };
  } catch {
    return { ok: false, reason: "the panel database could not be read" };
  }
}

export function siteUserOf(domain: string, paths: InstaticActionPaths): string | null {
  if (!readable(paths.panelDb)) return null;
  try {
    const user = queryPanel(paths, (db) => {
      const row = db.query("SELECT user FROM site WHERE domain_name = ?;").get(domain) as { user?: unknown } | null;
      return typeof row?.user === "string" ? row.user : "";
    });
    return user || null;
  } catch {
    return null;
  }
}

function commandCombinedOutput(command: string, args: string[]): string {
  let directory = "";
  let fd = -1;
  try {
    directory = mkdtempSync(join(tmpdir(), ".clp-addons-output-"));
    const output = join(directory, "output");
    fd = openSync(output, "w", 0o600);
    try {
      // One open file description for both streams keeps Docker's output in
      // order, as `2>&1` would, without a shell or output on stdout.
      Bun.spawnSync([command, ...args], {
        stdin: "ignore",
        stdout: fd,
        stderr: fd,
        env: process.env,
      });
    } catch {
      // Best effort: keep whatever output was written.
    }
    closeSync(fd);
    fd = -1;
    return readFileSync(output, "utf8").replace(/\n+$/g, "");
  } catch {
    return "";
  } finally {
    if (fd !== -1) closeSync(fd);
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

function containerExists(name: string): boolean {
  const result = runCommand("docker", ["ps", "-a", "--format", "{{.Names}}"]);
  if (!result.ok && result.stderr) diagnostic(result.stderr);
  return result.ok && result.stdout.split(/\r?\n/).some((line) => line === name);
}

function runDiagnostic(command: string, args: string[]): boolean {
  const result = runCommand(command, args);
  forwardCommandOutput(result);
  return result.ok;
}

export function portHolder(port: number, self: string, paths: InstaticActionPaths): string | null {
  let entries: string[] = [];
  try {
    entries = readdirSync(paths.dataBaseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  } catch {
    entries = [];
  }

  for (const domain of entries) {
    if (domain === self) continue;
    const meta = join(paths.dataBaseDir, domain, "meta.json");
    if (!isRegularFile(meta)) continue;
    if (readMeta("port", meta) === String(port)) return `the instance for ${domain}`;
  }

  const listening = runCommand("ss", ["-ltnH", `sport = :${port}`]);
  if (listening.stdout.trim()) return `something already listening on 127.0.0.1:${port}`;
  return null;
}

function generatedPassword(): string {
  const raw = randomBytes(24).toString("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, 16);
  return `Aa1${raw}!`;
}

function writeEnvFile(file: string, key: string, port: number, domain: string): void {
  assertSafePath(file);
  const content = [
    `PORT=${CONTAINER_PORT}`,
    "NODE_ENV=production",
    "DATABASE_URL=sqlite:/app/data/instatic.db",
    "UPLOADS_DIR=/app/uploads",
    `INSTATIC_SECRET_KEY=${key}`,
    `PUBLIC_ORIGIN=https://${domain}`,
    `VITE_ALLOWED_ORIGIN=https://${domain}`,
    // Its SMTP connector may then name the mail bridge, a private address.
    "MAIL_ALLOW_PRIVATE_HOSTS=1",
    "",
  ].join("\n");
  withDirNoFollow(dirname(file), (dir) => {
    const temporary = at(dir, `${basename(file)}.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        writeFileSync(fd, content);
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, at(dir, basename(file)));
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {}
      throw error;
    }
  }, 0o750);
}

function secretKey(file: string): string {
  const content = isRegularFile(file) ? readFileNoFollow(file) : null;
  if (content === null) failAction(`missing encryption key file: ${file}; restore the original key before starting`);
  const key = content.split(/\r?\n/)
    .find((line) => line.startsWith("INSTATIC_SECRET_KEY="))?.slice("INSTATIC_SECRET_KEY=".length) ?? "";
  if (!key.trim()) failAction(`${file} has no INSTATIC_SECRET_KEY; refusing to generate a new one over existing data`);
  return key;
}

function ensureEnvFile(storage: SnapshotSources, port: number, domain: string, fresh = false): void {
  const file = storage.envFile;
  checkStorage(storage);
  if (isRegularFile(file)) {
    writeEnvFile(file, secretKey(file), port, domain);
    return;
  }
  if (!fresh || (isDirectory(storage.dataDir) && readdirSync(storage.dataDir).length > 0)) {
    failAction(`missing encryption key for ${domain}; restore the original .instatic.env before starting`);
  }
  diagnostic(`[instatic] generating a master key for ${domain}\n`);
  writeEnvFile(file, randomBytes(32).toString("base64"), port, domain);
}

export function resolveOwner(domain: string, paths: InstaticActionPaths): string {
  const user = siteUserOf(domain, paths);
  if (!user) failAction(`no CloudPanel site user for ${domain}; the site must exist before the instance runs`);

  const uidResult = runCommand("id", ["-u", user]);
  const gidResult = runCommand("id", ["-g", user]);
  const uid = uidResult.ok ? uidResult.stdout.trim() : "";
  const gid = gidResult.ok ? gidResult.stdout.trim() : "";
  if (!/^\d+$/.test(uid) || !/^\d+$/.test(gid)) {
    failAction(`CloudPanel lists site user '${user}' for ${domain} but the account does not exist`);
  }
  if (user === "clp" || Number(uid) < 1000) {
    failAction(`refusing to run ${domain} as '${user}' (uid ${uid}): not a site account`);
  }
  return `${uid}:${gid}`;
}

/** Through open descriptors: the site user owns the directories above uploads and could swap any of them for a link. */
function enforceOwnership(storage: SnapshotSources, owner: string): void {
  checkStorage(storage);
  withDirNoFollow(storage.dataDir, (data) => withDirNoFollow(storage.uploadsDir, (uploads) => {
    if (!runDiagnostic("chown", ["-hR", owner, at(data, "."), at(uploads, ".")])) throw new ActionCommandFailure("chown");
    fchmodSync(data, 0o750);
    fchmodSync(uploads, 0o750);
  }, 0o750), 0o750);
  const env = openFileNoFollow(storage.envFile);
  if (env === null) return;
  try {
    fchmodSync(env, 0o600);
    if (!runDiagnostic("chown", [`root:${owner.split(":")[1]}`, at(env)])) throw new ActionCommandFailure("chown");
  } finally {
    closeSync(env);
  }
}

function runContainer(name: string, port: number, tag: string, domain: string, storage: SnapshotSources, paths: InstaticActionPaths, fresh = false): void {
  const owner = resolveOwner(domain, paths);
  ensureEnvFile(storage, port, domain, fresh);
  enforceOwnership(storage, owner);
  let gateway: string;
  try {
    gateway = ensureMailBridge({ systemdDir: paths.systemdDir });
  } catch (error) {
    diagnostic(`[instatic] WARN: mail from this site cannot reach the server yet: ${errorMessage(error)}\n`);
    gateway = ensureMailNetwork();
  }
  const result = runCommand("docker", [
    "run", "-d",
    "--name", name,
    "--user", owner,
    "--restart", "unless-stopped",
    "--label", "clp-addon=instatic",
    "--network", MAIL_NETWORK,
    "--add-host", `${MAIL_HOST}:${gateway}`,
    "-p", `127.0.0.1:${port}:${CONTAINER_PORT}`,
    "--env-file", storage.envFile,
    "-v", `${storage.dataDir}:/app/data`,
    "-v", `${storage.uploadsDir}:/app/uploads`,
    `${REGISTRY_IMAGE}:${tag}`,
  ]);
  forwardCommandOutput(result);
  if (!result.ok) throw commandFailure("docker", result);
}

/**
 * Once per instance: the first time its Instatic has mail tables, an empty
 * mail setup gets the bridge as its connector. A connector the admin later
 * removes stays removed.
 */
function connectMail(name: string, domain: string, metaFile: string): void {
  let recorded: Record<string, unknown>;
  try { recorded = JSON.parse(readFileSync(metaFile, "utf8")); } catch { return; }
  if (recorded.mailConnected === true) return;
  try {
    const result = seedRelayConnector(name, domain);
    if (result === "no-mail") return;
    if (result === "seeded") diagnostic(`[instatic] email sends through smtp-relay as noreply@${domain}\n`);
    writeMetaFile(metaFile, JSON.stringify({ ...recorded, mailConnected: true }, null, 2) + "\n");
  } catch (error) {
    diagnostic(`[instatic] WARN: could not set up email for ${domain}: ${errorMessage(error)}\n`);
  }
}

async function healthCheck(port: number, domain: string): Promise<boolean> {
  let code = "";
  for (let i = 0; i < HEALTH_TIMEOUT; i++) {
    const result = runCommand("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "3", `http://127.0.0.1:${port}/`]);
    if (result.stderr) diagnostic(result.stderr);
    code = result.stdout.trim();
    if (/^[23]/.test(code)) break;
    await Bun.sleep(1000);
  }
  if (!/^[23]/.test(code)) {
    diagnostic(`[instatic] WARN: container did not answer on 127.0.0.1:${port} (last: ${code || "none"})\n`);
    return false;
  }

  // Through Nginx, only an answer from the proxy failing to reach the container
  // counts against it. A site that allows Cloudflare only refuses this server's
  // own address with 403, and maintenance mode answers 503, both before proxying.
  for (let i = 0; i < 15; i++) {
    const result = runCommand("curl", ["-sk", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5", "--resolve", `${domain}:443:127.0.0.1`, `https://${domain}/`]);
    if (result.stderr) diagnostic(result.stderr);
    code = result.stdout.trim();
    if (/^(?:[23]\d\d|401|403|503)$/.test(code)) return true;
    await Bun.sleep(1000);
  }
  diagnostic(`[instatic] WARN: container is up but nginx did not serve ${domain} (last: ${code || "none"})\n`);
  return false;
}

/** The regular files this process has open, as descriptor, device and inode. */
function openFiles(): string[] {
  return readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const stat = fstatSync(Number(fd));
      return stat.isFile() ? [`${fd}:${stat.dev}:${stat.ino}`] : [];
    } catch {
      return [];
    }
  });
}

/** Whether every regular file opened since `before` is `name` or its WAL or shared memory in directory `dir`. */
function openedOnly(before: Set<string>, dir: number, name: string): boolean {
  const allowed = new Set<string>();
  for (const file of [name, `${name}-wal`, `${name}-shm`]) {
    try {
      const stat = lstatSync(at(dir, file));
      if (stat.isFile()) allowed.add(`${stat.dev}:${stat.ino}`);
    } catch {}
  }
  return openFiles().every((file) => before.has(file) || allowed.has(file.slice(file.indexOf(":") + 1)));
}

/**
 * `within` names a source in a directory the site's container can write.
 * SQLite opens it, its WAL and its shared memory by name, which a link there
 * could send elsewhere, so the files it actually opened are checked before
 * anything is copied.
 */
export function sqliteBackup(source: string, destination: string, within?: { dir: number; name: string }): boolean {
  let db: Database | undefined;
  let check: Database | undefined;
  try {
    // VACUUM INTO is SQLite's native consistent-backup operation. Opening the
    // live source read-only keeps the action from writing application state;
    // SQLite includes committed WAL pages in the resulting standalone file.
    const before = new Set(openFiles());
    db = new Database(source, { readonly: true });
    db.run("PRAGMA busy_timeout=5000");
    db.query("SELECT count(*) FROM sqlite_master;").get();
    if (within && !openedOnly(before, within.dir, within.name)) {
      diagnostic(`[instatic] WARN: ${within.name} led SQLite outside the data directory\n`);
      return false;
    }
    db.query("VACUUM INTO ?").run(destination);
    db.close(true);
    db = undefined;

    check = new Database(destination, { readonly: true });
    const result = check.query("PRAGMA integrity_check;").get() as { integrity_check?: string } | null;
    return result?.integrity_check === "ok";
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
    try { check?.close(); } catch {}
  }
}

const REQUIRED_INSTATIC_TABLES = [
  "schema_migrations", "roles", "users", "data_tables", "data_rows", "data_row_versions", "media_assets",
] as const;

const REQUIRED_INSTATIC_SEEDS = [
  ["schema_migrations", "001_baseline"],
  ["roles", "owner"],
  ["data_tables", "posts"],
  ["data_tables", "pages"],
  ["data_tables", "components"],
] as const;

function hasInstaticSchema(databasePath: string): boolean {
  let db: Database | undefined;
  try {
    db = new Database(databasePath, { readonly: true });
    const placeholders = REQUIRED_INSTATIC_TABLES.map(() => "?").join(", ");
    const tables = db.query(`
      SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN (${placeholders});
    `).all(...REQUIRED_INSTATIC_TABLES) as Array<{ name?: unknown }>;
    const present = new Set(tables.map((row) => row.name).filter((name): name is string => typeof name === "string"));
    if (REQUIRED_INSTATIC_TABLES.some((table) => !present.has(table))) return false;

    // These rows are seeded by Instatic's baseline migration. Their presence
    // separates an actual migrated application database from an arbitrary
    // SQLite file that merely happens to have similarly named tables.
    return REQUIRED_INSTATIC_SEEDS.every(([table, id]) =>
      db!.query(`SELECT 1 FROM ${table} WHERE id = ? LIMIT 1;`).get(id) !== null,
    );
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

function withUmask<T>(mask: number, body: () => T): T {
  const previous = process.umask(mask);
  try {
    return body();
  } finally {
    process.umask(previous);
  }
}

function fileHeader(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(15);
    const length = readSync(fd, buffer, 0, buffer.length, null);
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

interface SnapshotSources {
  dataDir: string;
  uploadsDir: string;
  envFile: string;
  metaFile?: string;
  includeUploads?: boolean;
}

function snapshotData(dataDir: string, destination: string): boolean {
  return withDirNoFollow(dataDir, (data) => {
    for (const name of readdirSync(at(data))) {
      if (name.startsWith(".") || name.endsWith("-wal") || name.endsWith("-shm")) continue;
      const source = at(data, name);
      if (!isRegularFile(source)) continue;
      if (fileHeader(source) === "SQLite format 3") {
        if (!sqliteBackup(source, join(destination, name), { dir: data, name })) {
          diagnostic(`[instatic] WARN: sqlite backup failed for ${name}\n`);
          return false;
        }
      } else {
        copyFileAt(data, name, join(destination, name));
      }
    }
    return true;
  });
}

/** Moves the finished archive into the directory of `out`, which may be the site user's own. */
function publishSnapshot(archive: string, out: string): void {
  withDirNoFollow(dirname(out), (dir) => {
    const temporary = at(dir, `.${basename(out)}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      try {
        renameSync(archive, temporary);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        copyFileSync(archive, temporary, constants.COPYFILE_EXCL);
      }
      renameSync(temporary, at(dir, basename(out)));
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {}
      throw error;
    }
  });
}

/** Staged under the instance's own root-owned directory `dir`, whatever directory `out` is in. */
export function makeSnapshot(dir: string, out: string, sources?: SnapshotSources): boolean {
  let stage: string;
  try {
    stage = mkdtempSync(join(dir, ".snapshot-"));
  } catch {
    return false;
  }

  const cleanup = () => rmSync(stage, { recursive: true, force: true });
  try {
    const payload = join(stage, "payload");
    mkdirSync(join(payload, "data"), { recursive: true });
    const dataDir = sources?.dataDir ?? join(dir, "data");
    if (isDirectory(dataDir) && !snapshotData(dataDir, join(payload, "data"))) return false;

    const uploads = sources?.uploadsDir ?? join(dir, "uploads");
    if (sources?.includeUploads !== false && isDirectory(uploads)) {
      withDirNoFollow(uploads, (from) => withDirNoFollow(payload, (into) => copyTreeNoFollow(from, into, "uploads")));
    }
    const env = sources?.envFile ?? join(dir, "instatic.env");
    if (isRegularFile(env)) copyFileNoFollow(env, join(payload, "instatic.env"));

    if (sources?.metaFile) {
      if (!isRegularFile(sources.metaFile)) return false;
      cpSync(sources.metaFile, join(payload, "meta.json"), { dereference: false });
    }
    const temporary = join(stage, "snapshot.tar.gz");
    const result = withUmask(0o077, () => runCommand("tar", ["-czf", temporary, "-C", payload, "."]));
    forwardCommandOutput(result);
    if (!result.ok) {
      diagnostic(`[instatic] WARN: tar failed writing ${out}\n`);
      return false;
    }
    chmodSync(temporary, 0o600);
    publishSnapshot(temporary, out);
    return true;
  } catch {
    return false;
  } finally {
    cleanup();
  }
}

export function pruneSnapshots(dir: string): void {
  if (!isDirectory(dir)) return;
  const files = readdirSync(dir)
    .filter((name) => !name.startsWith(".") && name.endsWith(".tar.gz"))
    .map((name) => {
      const path = join(dir, name);
      try {
        return { path, mtime: statSync(path).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((item): item is { path: string; mtime: number } => item !== null)
    .sort((a, b) => b.mtime - a.mtime);
  for (const file of files.slice(5)) rmSync(file.path, { force: true });
}

/** The server's local time as `date +%Y%m%d%H%M%S` writes it, for snapshot names; UTC for job records. */
export function dateStamp(utc = false, now = new Date()): string {
  if (utc) return jobTimestamp();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function cleanupCreate(name: string, dir: string, domain: string, siteCreated: boolean, paths: InstaticActionPaths, storage?: SnapshotSources): void {
  diagnostic("[instatic] WARN: create failed, unwinding\n");
  if (containerExists(name) && !runStdoutAsDiagnostic("docker", ["rm", "-f", name])) {
    diagnostic("[instatic] WARN: could not remove failed container; site and storage preserved\n");
    return;
  }
  if (storage) removeStorage(storage);
  if (siteCreated) {
    diagnostic("[instatic] WARN: removing the CloudPanel site this run created\n");
    runStdoutAsDiagnostic(paths.clpctl, ["site:delete", `--domainName=${domain}`, "--force"]);
  }
  rmSync(dir, { recursive: true, force: true });
}

async function cmdCreate(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const { domain, tag, tls } = action;
  const port = validatePort(action.port);
  const name = containerName(domain);
  const dir = instanceDir(domain, paths);
  if (containerExists(name)) failAction(`container '${name}' already exists`);
  if (existsSync(join(dir, "meta.json"))) failAction(`instance '${domain}' already exists`);
  rejectOrphanedLegacyStorage(dir);

  const holder = portHolder(port, domain, paths);
  if (holder) failAction(`port ${port} is already taken by ${holder}; retry, or pick a hostname whose instance can have a port of its own`);

  let siteCreated = false;
  let cleanupActive = true;
  let storage: InstanceStorage | undefined;

  if (action.isAsync) {
    const id = queueJob({
      addon: "instatic",
      jobsDir: paths.jobsDir,
      fields: { domain, port: String(port), tag, tls },
      step: "queued",
      conflict: (dir, state) => jobGet(dir, "domain") === domain ? `creation of ${domain} is already ${state}` : null,
      description: `clp-addons: creating Instatic site ${domain}`,
      actionBinary: paths.actionBinary,
      name: "creation",
      forwardOutput: true,
    });
    emitActionOk({ job: id, domain, port, tag, siteCreatedByAddon: siteCreated, status: "queued" });
    return;
  }

  let transcript: JobTranscript | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o750 });
    const logPath = join(dir, "create.log");
    writeFileSync(logPath, "", { mode: 0o640 });
    transcript = startJobTranscript(logPath, { ownerOnly: false });

    const existing = panelSiteExists(domain, paths);
    if (existing.ok && existing.exists) {
      const proxy = siteIsOurProxy(domain, port, paths);
      if (!proxy.ok) {
        failAction(`a CloudPanel site for ${domain} already exists and cannot be adopted: ${proxy.reason}. Delete it, or use a hostname of its own for this instance`);
      }
      diagnostic(`[instatic] CloudPanel site ${domain} already exists as the right reverse proxy; adopting it\n`);
    } else {
      diagnostic(`[instatic] creating CloudPanel reverse-proxy site for ${domain}\n`);
      const siteUser = availableSiteUser(domain, (user) => siteUserTaken(user, paths.panelDb));
      const password = generatedPassword();
      const result = runCommand(paths.clpctl, [
        "site:add:reverse-proxy",
        `--domainName=${domain}`,
        `--reverseProxyUrl=http://127.0.0.1:${port}`,
        `--siteUser=${siteUser}`,
        `--siteUserPassword=${password}`,
      ]);
      forwardCommandOutput(result);
      if (!result.ok) failAction(`clpctl site:add:reverse-proxy failed for ${domain}`);
      siteCreated = true;
    }

    diagnostic("[instatic] preparing instance storage\n");
    const destination = homeStorage(domain, paths);
    requireEmptyStorage(destination);
    storage = destination;
    mkdirSync(join(dir, "snapshots"), { recursive: true });
    chmodSync(dir, 0o750);
    chmodSync(join(dir, "snapshots"), 0o700);

    diagnostic(`[instatic] pulling ${REGISTRY_IMAGE}:${tag}\n`);
    const pull = runCommand("docker", ["pull", `${REGISTRY_IMAGE}:${tag}`]);
    forwardCommandOutput(pull);
    if (!pull.ok) failAction(`failed to pull ${REGISTRY_IMAGE}:${tag}`);

    diagnostic(`[instatic] starting ${name} on 127.0.0.1:${port}\n`);
    try {
      runContainer(name, port, tag, domain, storage, paths, true);
    } catch (error) {
      if (error instanceof ActionFailure) throw error;
      failAction(`failed to start container ${name}`);
    }

    diagnostic("[instatic] health checking\n");
    if (!(await healthCheck(port, domain))) failAction(`health check failed for ${domain}`);

    const siteUserFinal = siteUserOf(domain, paths) ?? "";
    const meta = [
      "{",
      `  \"domain\": ${JSON.stringify(domain)},`,
      `  \"port\": ${port},`,
      `  \"tag\": ${JSON.stringify(tag)},`,
      `  \"container\": ${JSON.stringify(name)},`,
      `  \"siteUser\": ${JSON.stringify(siteUserFinal)},`,
      '  "storage": "site-home",',
      `  \"siteCreatedByAddon\": ${siteCreated},`,
      `  \"createdAt\": ${JSON.stringify(dateStamp(true))}`,
      "}",
      "",
    ].join("\n");
    writeMetaFile(join(dir, "meta.json"), meta);
    connectMail(name, domain, join(dir, "meta.json"));
    cleanupActive = false;
    initialNativeBackup(domain, paths);

    if (tls === "yes") {
      diagnostic(`[instatic] requesting a Let's Encrypt certificate for ${domain}\n`);
      const certificate = runCommand(paths.clpctl, ["lets-encrypt:install:certificate", `--domainName=${domain}`]);
      forwardCommandOutput(certificate);
      if (!certificate.ok) {
        diagnostic(`[instatic] WARN: the certificate request failed; point ${domain} at this server and retry from Site -> SSL/TLS\n`);
      }
    }

    emitActionOk({ domain, port, tag, container: name, siteUser: siteUserFinal, siteCreatedByAddon: siteCreated, status: "running" });
  } catch (error) {
    if (cleanupActive) cleanupCreate(name, dir, domain, siteCreated, paths, storage);
    throw error;
  } finally {
    transcript?.stop();
  }
}

function copyStorage(source: SnapshotSources, destination: SnapshotSources, uploads = true): void {
  checkStorage(source);
  checkStorage(destination);
  for (const [from, to] of [
    [source.dataDir, destination.dataDir],
    ...(uploads ? [[source.uploadsDir, destination.uploadsDir]] : []),
  ] as Array<[string, string]>) {
    withDirNoFollow(dirname(to), (into) => {
      if (isDirectory(from)) withDirNoFollow(from, (fd) => copyTreeNoFollow(fd, into, basename(to)));
    }, 0o750);
  }
  mkdirNoFollow(dirname(destination.envFile), 0o750);
  if (isRegularFile(source.envFile)) copyFileNoFollow(source.envFile, destination.envFile);
}

function restoreLocalSnapshot(snapshot: string, storage: SnapshotSources, dir: string): void {
  const stage = mkdtempSync(join(dir, ".rollback-"));
  try {
    const restored = runCommand("tar", ["-xzf", snapshot, "-C", stage]);
    if (!restored.ok) throw commandFailure("tar", restored);
    removeStorage(storage);
    copyStorage({ dataDir: join(stage, "data"), uploadsDir: join(stage, "uploads"), envFile: join(stage, "instatic.env") }, storage);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function replaceInstance(
  action: ParsedInstaticAction,
  paths: InstaticActionPaths,
  step: (text: string) => void = (text) => diagnostic(`[instatic] ${text}\n`),
): Promise<void> {
  const { domain } = action;
  const updating = action.verb === "update";
  const name = containerName(domain);
  const dir = instanceDir(domain, paths);
  const meta = join(dir, "meta.json");
  if (!isRegularFile(meta)) failAction(`no such instance: ${domain}`);
  const previousTag = validateTag(readMeta("tag", meta));
  const tag = updating ? action.tag : previousTag;
  const port = validatePort(readMeta("port", meta));
  const owner = resolveOwner(domain, paths);
  const proxy = siteIsOurProxy(domain, port, paths);
  if (!proxy.ok) failAction(`cannot run ${domain}: ${proxy.reason}`);
  if (updating && tag === previousTag) failAction(`already running tag ${tag}`);

  const storage = instanceStorage(domain, paths);
  const destination = storage.legacy ? homeStorage(domain, paths) : storage;
  checkStorage(storage);
  secretKey(storage.envFile);
  if (storage.legacy) requireEmptyStorage(destination);
  const present = containerExists(name);
  const wasRunning = present && containerState(name) === "running";
  if (containerExists(`${name}-prev`)) failAction(`previous container ${name}-prev still exists; resolve the earlier operation before retrying`);

  if (updating) {
    step(`pulling ${REGISTRY_IMAGE}:${tag}`);
    const pull = runCommand("docker", ["pull", `${REGISTRY_IMAGE}:${tag}`]);
    forwardCommandOutput(pull);
    if (!pull.ok) failAction(`failed to pull ${REGISTRY_IMAGE}:${tag}`);
  }

  let snapshot = "";
  let renamed = false;
  let candidate = false;
  let copied = false;
  try {
    if (present) {
      const stopped = runCommand("docker", ["stop", name]);
      if (!stopped.ok) throw commandFailure("docker stop", stopped);
    }
    if (updating || storage.legacy) {
      step("snapshotting the stopped instance");
      const snapshots = join(dir, "snapshots");
      mkdirSync(snapshots, { recursive: true, mode: 0o700 });
      chmodSync(snapshots, 0o700);
      snapshot = join(snapshots, `pre-${updating ? "update" : "migration"}-${previousTag}-${dateStamp()}.tar.gz`);
      if (!makeSnapshot(dir, snapshot, storage)) failAction(`could not snapshot ${domain}; refusing to continue`);
    }
    if (present) {
      const result = runCommand("docker", ["rename", name, `${name}-prev`]);
      if (!result.ok) throw commandFailure("docker rename", result);
      renamed = true;
    }
    if (storage.legacy) {
      diagnostic("[instatic] migrating application data into the CloudPanel site home\n");
      copied = true;
      copyStorage(storage, destination);
    }
    candidate = true;
    step(`starting ${tag}`);
    runContainer(name, port, tag, domain, destination, paths);
    step("waiting for health check");
    if (!(await healthCheck(port, domain))) failAction(`health check failed for ${domain} at ${tag}`);
    const recorded = JSON.parse(readFileSync(meta, "utf8"));
    writeMetaFile(meta, JSON.stringify({ ...recorded, tag, storage: "site-home", siteUser: siteUserOf(domain, paths) }, null, 2) + "\n");
    connectMail(name, domain, meta);
  } catch (error) {
    const logs = candidate ? commandCombinedOutput("docker", ["logs", "--tail", "200", name]) : "";
    if (candidate && !runDiagnostic("docker", ["rm", "-f", name])) {
      failAction(`replacement failed and the new container could not be removed; data and ${snapshot || "the previous container"} preserved`, { logs });
    }
    try {
      if (copied) removeStorage(destination);
      else if (candidate && updating && snapshot) {
        restoreLocalSnapshot(snapshot, storage, dir);
        enforceOwnership(storage, owner);
      }
      if (renamed && !runDiagnostic("docker", ["rename", `${name}-prev`, name])) throw new Error("could not rename previous container");
      if (wasRunning && !runDiagnostic("docker", ["start", name])) throw new Error("could not restart previous container");
    } catch (rollbackError) {
      failAction(`replacement failed; recovery failed: ${String(rollbackError)}; snapshot: ${snapshot}`, { logs });
    }
    failAction(`${errorMessage(error)}; previous instance preserved`, { failedTag: tag, restoredTag: previousTag, logs });
  }

  const removed = !renamed || runDiagnostic("docker", ["rm", `${name}-prev`]);
  if (storage.legacy && removed) {
    try { removeStorage(storage); }
    catch (error) { diagnostic(`[instatic] WARN: migrated successfully but could not remove old storage: ${String(error)}\n`); }
  }
  else if (!removed) diagnostic("[instatic] WARN: previous container retained; remove it before the next replacement\n");
  pruneSnapshots(join(dir, "snapshots"));
  initialNativeBackup(domain, paths);
  emitActionOk(updating
    ? { domain, previousTag, newTag: tag, status: "running" }
    : { domain, tag, port, owner, status: "running" });
}

async function cmdUpdate(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  if (!action.isAsync) return replaceInstance(action, paths);
  const { domain, tag } = action;
  const meta = join(instanceDir(domain, paths), "meta.json");
  if (!isRegularFile(meta)) failAction(`no such instance: ${domain}`);
  const fromTag = validateTag(readMeta("tag", meta));
  if (tag === fromTag) failAction(`already running tag ${tag}`);
  const id = queueJob({
    addon: "instatic",
    jobsDir: paths.jobsDir,
    fields: { kind: "update", domain, port: readMeta("port", meta), tag, fromTag },
    step: "queued",
    conflict: (dir, state) => jobGet(dir, "domain") === domain
      ? `${jobGet(dir, "kind") === "update" ? "an update" : "the creation"} of ${domain} is already ${state}`
      : null,
    description: `clp-addons: updating Instatic site ${domain} to ${tag}`,
    actionBinary: paths.actionBinary,
    name: "update",
    forwardOutput: true,
  });
  emitActionOk({ job: id, domain, tag, status: "queued" });
}

async function runUpdateJob(jDir: string, paths: InstaticActionPaths): Promise<void> {
  const domain = jobGet(jDir, "domain");
  const tag = validateTag(jobGet(jDir, "tag"));
  const transcript = startJobTranscript(join(jDir, "log"));
  markJobRunning(jDir);
  try {
    await replaceInstance(
      { verb: "update", domain, port: "", tag, confirm: "", tls: "no", job: "", isAsync: false, asUser: "", accessLevel: "" },
      paths,
      (text) => setStep(jDir, text),
    );
    setStep(jDir, `updated to ${tag}`);
    markJobDone(jDir);
  } catch (error) {
    const data = error instanceof ActionFailure ? error.data as { logs?: string } | undefined : undefined;
    if (data?.logs) diagnostic(`[instatic] the new container's output:\n${data.logs}\n`);
    recordJobFailure("instatic", jDir, errorMessage(error), { finishedAt: true });
    throw error;
  } finally {
    transcript.stop();
  }
}


async function cmdLifecycle(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const { verb, domain } = action;
  const name = containerName(domain);
  if (!containerExists(name)) failAction(`no such container for ${domain}`);
  if (verb !== "stop") {
    const storage = instanceStorage(domain, paths);
    secretKey(storage.envFile);
    enforceOwnership(storage, resolveOwner(domain, paths));
  }
  const result = runCommand("docker", [verb, name]);
  forwardCommandOutput(result);
  if (!result.ok) failAction(`docker ${verb} failed for ${domain}`);
  emitActionOk({ domain, action: verb });
}

async function cmdRecreate(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  if (action.fromBackup) await restoreNativeBackup(action, paths);
  else await replaceInstance(action, paths);
}

export function deleteInstaticInstance(
  action: Pick<ParsedInstaticAction, "domain" | "confirm">,
  paths: InstaticActionPaths,
): void {
  const { domain, confirm } = action;
  if (!confirm) failAction("missing --confirm");
  if (domain !== confirm) failAction("--confirm must equal --domain");

  const name = containerName(domain);
  const dir = instanceDir(domain, paths);
  const meta = join(dir, "meta.json");
  if (!isRegularFile(meta)) failAction(`no such instance: ${domain}`);

  let count: number;
  try {
    count = queryPanel(paths, (db) => Number((db.query("SELECT COUNT(*) AS count FROM site WHERE domain_name = ?;").get(domain) as { count?: number | string } | null)?.count ?? 0));
  } catch {
    failAction("cannot read CloudPanel sites; nothing was deleted");
  }
  if (count !== 0 && count !== 1) failAction("unexpected CloudPanel site count; nothing was deleted");
  const exists = count === 1;

  const created = readMeta("siteCreatedByAddon", meta) === "true";
  const portText = readMeta("port", meta);
  if (exists && created) {
    const proxy = siteIsOurProxy(domain, portText, paths);
    if (!proxy.ok) failAction(`refusing to delete a changed CloudPanel site: ${proxy.reason}`);
  }

  diagnostic("[instatic] archiving instance data before deletion\n");
  mkdirSync(paths.backupDir, { recursive: true });
  chmodSync(paths.backupDir, 0o700);
  const backup = join(paths.backupDir, `${domain}-deleted-${dateStamp()}.tar.gz`);
  const storage = instanceStorage(domain, paths);
  checkStorage(storage);
  const nativeArchive = storage.legacy ? null : nativeBackupPath(domain, paths);
  if (!makeSnapshot(dir, backup, storage)) failAction("final archive failed; nothing was deleted");

  const containers = runCommand("docker", ["ps", "-a", "--format", "{{.Names}}"]);
  if (containers.stderr) diagnostic(containers.stderr);
  if (!containers.ok) failAction("cannot query Docker; data preserved");
  if (containers.stdout.split(/\r?\n/).some((line) => line === name)) {
    const removed = runCommand("docker", ["rm", "-f", name]);
    forwardCommandOutput(removed);
    if (!removed.ok) failAction("container removal failed; data preserved");
  }

  if (created && exists) {
    const removed = runCommand(paths.clpctl, ["site:delete", `--domainName=${domain}`, "--force"]);
    forwardCommandOutput(removed);
    if (!removed.ok) failAction("CloudPanel site deletion failed; archive and instance data preserved; retry Delete");
  }
  removeStorage(storage);
  if (nativeArchive) {
    assertSafePath(nativeArchive);
    removeNoFollow(nativeArchive);
  }
  rmSync(dir, { recursive: true, force: true });
}

function cmdDelete(action: ParsedInstaticAction, paths: InstaticActionPaths): void {
  deleteInstaticInstance(action, paths);
  emitActionOk({ domain: action.domain, status: "deleted" });
}

function cmdSnapshot(action: ParsedInstaticAction, paths: InstaticActionPaths): void {
  const { domain } = action;
  const dir = instanceDir(domain, paths);
  if (!isDirectory(dir)) failAction(`no such instance: ${domain}`);
  mkdirSync(join(dir, "snapshots"), { recursive: true });
  chmodSync(join(dir, "snapshots"), 0o700);
  const out = join(dir, "snapshots", `snapshot-${dateStamp()}.tar.gz`);
  const storage = instanceStorage(domain, paths);
  checkStorage(storage);
  if (!makeSnapshot(dir, out, storage)) failAction(`snapshot failed for ${domain}`);
  pruneSnapshots(join(dir, "snapshots"));
  emitActionOk({ domain, snapshot: out });
}

export function nativeBackupPath(domain: string, paths: InstaticActionPaths): string {
  const storage = homeStorage(domain, paths);
  const home = dirname(dirname(dirname(storage.dataDir)));
  return join(home, "backups", "databases", `instatic-${domain}.tar.gz`);
}

export function makeNativeBackup(domain: string, paths: InstaticActionPaths): string {
  const dir = instanceDir(domain, paths);
  const storage = instanceStorage(domain, paths);
  if (storage.legacy) failAction(`recreate ${domain} to migrate its storage before enabling native backups`);
  checkStorage(storage);
  secretKey(storage.envFile);
  if (readMeta("domain", storage.metaFile!) !== domain) failAction(`instance metadata does not match ${domain}; previous backup preserved`);
  validateTag(readMeta("tag", storage.metaFile!));
  validatePort(readMeta("port", storage.metaFile!));
  const dbFile = join(storage.dataDir, "instatic.db");
  if (!isRegularFile(dbFile) || fileHeader(dbFile) !== "SQLite format 3") failAction(`no SQLite database to back up for ${domain}`);
  const backup = nativeBackupPath(domain, paths);
  assertSafePath(backup);
  mkdirNoFollow(dirname(backup), 0o750);
  if (!makeSnapshot(dir, backup, { ...storage, includeUploads: false })) failAction(`native backup failed for ${domain}; previous backup preserved`);
  return backup;
}

function initialNativeBackup(domain: string, paths: InstaticActionPaths): void {
  try {
    makeNativeBackup(domain, paths);
  } catch (error) {
    diagnostic(`[instatic] WARN: ${errorMessage(error)}\n`);
  }
}

async function cmdBackup(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const domains = action.domain ? [action.domain] : readdirSync(paths.dataBaseDir)
    .filter((entry) => isRegularFile(join(paths.dataBaseDir, entry, "meta.json"))).sort();
  const backups: Array<{ domain: string; snapshot: string }> = [];
  const failures: Array<{ domain: string; error: string }> = [];
  for (const entry of domains) {
    try {
      const domain = validateDomain(entry, paths.panelIdentityFile);
      await withFileLock(join(paths.lockDir, `${domain}.lock`), 300, `another operation is running for ${domain}`, async () => {
        backups.push({ domain, snapshot: makeNativeBackup(domain, paths) });
      });
    } catch (error) {
      const message = errorMessage(error);
      failures.push({ domain: entry, error: message });
      diagnostic(`[instatic] backup failed for ${entry}: ${message}\n`);
    }
  }
  if (failures.length) failAction("some Instatic backups failed", { backups, failures });
  emitActionOk({ backups });
}

// Extract only fixed members to root-owned files via stdout. Never let an
// externally restored tar archive choose filesystem paths, symlinks or owners.
function extractRecoveryMember(archive: string, member: string, destination: string): void {
  const fd = openSync(destination, "wx", 0o600);
  try {
    const result = Bun.spawnSync(["tar", "-xOzf", archive, "--", member], { stdin: "ignore", stdout: fd, stderr: "pipe" });
    if (!result.success) failAction(`recovery archive is missing ${member}`);
  } finally {
    closeSync(fd);
  }
}

async function restoreNativeBackup(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const { domain } = action;
  const storage = homeStorage(domain, paths);
  const owner = resolveOwner(domain, paths);
  const archive = nativeBackupPath(domain, paths);
  assertSafePath(archive);
  if (!isRegularFile(archive)) failAction(`no recovery archive at ${archive}; restore it from CloudPanel first`);
  checkStorage(storage);
  if (!isDirectory(storage.uploadsDir)) failAction(`restore uploads to ${storage.uploadsDir} before recreating from backup`);
  const dir = instanceDir(domain, paths);
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  const meta = join(dir, "meta.json");
  if (isRegularFile(meta) && instanceStorage(domain, paths).legacy) failAction("migrate the existing instance before restoring a site-home backup");
  const stage = mkdtempSync(join(dir, ".restore-"));
  const name = containerName(domain);
  let recovery = "";
  try {
    const incoming = { dataDir: join(stage, "data"), envFile: join(stage, "instatic.env"), uploadsDir: storage.uploadsDir };
    mkdirSync(incoming.dataDir);
    extractRecoveryMember(archive, "./meta.json", join(stage, "meta.json"));
    extractRecoveryMember(archive, "./instatic.env", incoming.envFile);
    extractRecoveryMember(archive, "./data/instatic.db", join(stage, "database"));
    const recorded = JSON.parse(readFileSync(join(stage, "meta.json"), "utf8"));
    if (recorded.domain !== domain || recorded.storage !== "site-home") failAction("recovery archive does not match this site or storage layout");
    const tag = validateTag(String(recorded.tag ?? ""));
    const port = validatePort(String(recorded.port ?? ""));
    const proxy = siteIsOurProxy(domain, port, paths);
    if (!proxy.ok) failAction(`restore the CloudPanel reverse proxy for port ${port} first: ${proxy.reason}`);
    secretKey(incoming.envFile);
    const stagedDatabase = join(stage, "database");
    if (fileHeader(stagedDatabase) !== "SQLite format 3"
      || !hasInstaticSchema(stagedDatabase)
      || !sqliteBackup(stagedDatabase, join(incoming.dataDir, "instatic.db"))) {
      failAction("recovery database is invalid; current data preserved");
    }
    const present = containerExists(name);
    const wasRunning = present && containerState(name) === "running";
    if (containerExists(`${name}-prev`)) failAction(`previous container ${name}-prev still exists; resolve it before restoring`);
    const pull = runCommand("docker", ["pull", `${REGISTRY_IMAGE}:${tag}`]);
    forwardCommandOutput(pull);
    if (!pull.ok) failAction(`could not pull the backed-up version ${tag}; current data preserved`);
    const previous = { dataDir: join(stage, "previous", "data"), envFile: join(stage, "previous", "instatic.env"), uploadsDir: join(stage, "previous", "uploads") };
    const oldMeta = isRegularFile(meta) ? readFileSync(meta, "utf8") : "";
    let renamed = false;
    let changed = false;
    let candidate = false;
    try {
      if (present && !runDiagnostic("docker", ["stop", name])) failAction("could not stop container; current data preserved");
      // Restores replace only the private database and key. Uploads remain in
      // htdocs and are already covered by CloudPanel's site-home archive.
      copyStorage(storage, previous, false);
      if (present) {
        if (!runDiagnostic("docker", ["rename", name, `${name}-prev`])) failAction("could not preserve previous container");
        renamed = true;
      }
      changed = true;
      removeNoFollow(storage.dataDir);
      removeNoFollow(storage.envFile);
      copyStorage(incoming, storage, false);
      candidate = true;
      runContainer(name, port, tag, domain, storage, paths);
      if (!(await healthCheck(port, domain))) failAction("health check failed after restoring backup");
      writeMetaFile(meta, JSON.stringify({
        domain, port, tag, container: name, siteUser: siteUserOf(domain, paths), storage: "site-home",
        // A home archive cannot confer authority to delete a CloudPanel site.
        siteCreatedByAddon: oldMeta ? JSON.parse(oldMeta).siteCreatedByAddon === true : false,
        createdAt: typeof recorded.createdAt === "string" ? recorded.createdAt : dateStamp(true),
      }, null, 2) + "\n");
    } catch (error) {
      if (candidate && !runDiagnostic("docker", ["rm", "-f", name])) {
        recovery = stage;
        failAction(`restore failed; could not remove candidate container. Previous data retained at ${stage}/previous`);
      }
      try {
        if (changed) {
          checkStorage(storage);
          removeNoFollow(storage.dataDir);
          removeNoFollow(storage.envFile);
          copyStorage(previous, storage, false);
          enforceOwnership(storage, owner);
        }
        if (renamed && !runDiagnostic("docker", ["rename", `${name}-prev`, name])) throw new Error("could not rename previous container");
        if (wasRunning && !runDiagnostic("docker", ["start", name])) throw new Error("could not restart previous container");
      } catch (rollbackError) {
        recovery = stage;
        failAction(`restore failed; rollback failed: ${String(rollbackError)}. Previous data retained at ${stage}/previous`);
      }
      throw error;
    }
    if (renamed && !runDiagnostic("docker", ["rm", `${name}-prev`])) diagnostic("[instatic] WARN: previous stopped container retained\n");
    if (existsSync(previous.dataDir) || existsSync(previous.envFile)) {
      recovery = stage;
      try {
        const retained = join(dir, `pre-restore-${dateStamp()}-${randomBytes(4).toString("hex")}`);
        renameSync(dirname(previous.dataDir), retained);
        recovery = retained;
      } catch {
        diagnostic(`[instatic] WARN: previous data retained at ${stage}/previous\n`);
      }
    }
    emitActionOk({ domain, port, tag, owner, status: "running", restoredFrom: archive, ...(recovery ? { previousData: recovery === stage ? join(stage, "previous") : recovery } : {}) });
  } finally {
    if (recovery !== stage) rmSync(stage, { recursive: true, force: true });
  }
}

function containerState(name: string): string {
  const result = runCommand("docker", ["inspect", "-f", "{{.State.Status}}", name]);
  return result.stdout.replace(/\s/g, "") || "absent";
}

/** Its state, and whether it is on the mail network, which a container started before that existed is not. */
function containerStatus(name: string): { state: string; mail: boolean } {
  const result = runCommand("docker", ["inspect", "-f", `{{.State.Status}} {{if index .NetworkSettings.Networks "${MAIL_NETWORK}"}}mail{{end}}`, name]);
  const [state = "", mail = ""] = result.stdout.trim().split(/\s+/);
  return { state: state || "absent", mail: mail === "mail" };
}

function cmdStatus(action: ParsedInstaticAction): void {
  const domain = action.domain;
  const name = containerName(domain);
  emitActionOk({ domain, container: name, state: containerState(name) });
}

function cmdList(paths: InstaticActionPaths, owned: "all" | Set<string> = "all"): void {
  const panel = panelSiteDomains(paths);
  const instances: Array<Record<string, unknown>> = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(paths.dataBaseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    const meta = join(paths.dataBaseDir, entry, "meta.json");
    if (!isRegularFile(meta)) continue;
    const domain = readMeta("domain", meta);
    if (!domain) continue;
    if (owned !== "all" && !owned.has(domain.toLowerCase())) continue;
    const portText = readMeta("port", meta);
    const port = /^\d+$/.test(portText) ? Number(portText) : 0;
    instances.push({
      domain,
      port,
      tag: readMeta("tag", meta),
      container: containerName(domain),
      siteUser: readMeta("siteUser", meta),
      createdAt: readMeta("createdAt", meta),
      ...containerStatus(containerName(domain)),
      panelSite: panel.readable ? panel.domains.has(domain) : null,
    });
  }
  emitActionOk({ instances });
}

function cmdLogs(action: ParsedInstaticAction): void {
  const domain = action.domain;
  const name = containerName(domain);
  if (!containerExists(name)) failAction(`no such container for ${domain}`);
  const logs = commandCombinedOutput("docker", ["logs", "--tail", "200", name]);
  emitActionOk({ domain, logs });
}

async function cmdRun(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const id = action.job;
  const jDir = requireJobDir(paths.jobsDir, id);
  if (jobGet(jDir, "kind") === "update") return runUpdateJob(jDir, paths);
  const domain = jobGet(jDir, "domain");
  const port = Number(jobGet(jDir, "port"));
  const tag = jobGet(jDir, "tag");
  const tls = jobGet(jDir, "tls");
  if (!domain || !port || !tag) failAction(`corrupted job record: ${id}`);

  const name = containerName(domain);
  const dir = instanceDir(domain, paths);
  if (containerExists(name)) failAction(`container '${name}' already exists`);
  if (existsSync(join(dir, "meta.json"))) failAction(`instance '${domain}' already exists`);
  rejectOrphanedLegacyStorage(dir);

  const holder = portHolder(port, domain, paths);
  if (holder) failAction(`port ${port} is already taken by ${holder}`);

  const transcript = startJobTranscript(join(jDir, "log"));
  markJobRunning(jDir);

  let siteCreated = false;
  let cleanupActive = true;
  let storage: InstanceStorage | undefined;
  try {
    const existing = panelSiteExists(domain, paths);
    if (existing.ok && existing.exists) {
      const proxy = siteIsOurProxy(domain, port, paths);
      if (!proxy.ok) {
        failAction(`a CloudPanel site for ${domain} already exists and cannot be adopted: ${proxy.reason}`);
      }
      diagnostic(`[instatic] CloudPanel site ${domain} already exists as the right reverse proxy; adopting it\n`);
    } else {
      setStep(jDir, `creating CloudPanel reverse-proxy site for ${domain}`);
      const siteUser = availableSiteUser(domain, (user) => siteUserTaken(user, paths.panelDb));
      const password = generatedPassword();
      const result = runCommand(paths.clpctl, [
        "site:add:reverse-proxy",
        `--domainName=${domain}`,
        `--reverseProxyUrl=http://127.0.0.1:${port}`,
        `--siteUser=${siteUser}`,
        `--siteUserPassword=${password}`,
      ]);
      forwardCommandOutput(result);
      if (!result.ok) failAction(`clpctl site:add:reverse-proxy failed for ${domain}`);
      siteCreated = true;
    }

    setStep(jDir, "preparing instance storage");
    const destination = homeStorage(domain, paths);
    requireEmptyStorage(destination);
    storage = destination;
    mkdirSync(join(dir, "snapshots"), { recursive: true });
    chmodSync(dir, 0o750);
    chmodSync(join(dir, "snapshots"), 0o700);

    setStep(jDir, `pulling ${REGISTRY_IMAGE}:${tag}`);
    const pull = runCommand("docker", ["pull", `${REGISTRY_IMAGE}:${tag}`]);
    forwardCommandOutput(pull);
    if (!pull.ok) failAction(`failed to pull ${REGISTRY_IMAGE}:${tag}`);

    setStep(jDir, `starting ${name} on 127.0.0.1:${port}`);
    try {
      runContainer(name, port, tag, domain, storage, paths, true);
    } catch (error) {
      if (error instanceof ActionFailure) throw error;
      failAction(`failed to start container ${name}`);
    }

    setStep(jDir, "waiting for health check");
    if (!(await healthCheck(port, domain))) failAction(`health check failed for ${domain}`);

    const siteUserFinal = siteUserOf(domain, paths) ?? "";
    const meta = [
      "{",
      `  \"domain\": ${JSON.stringify(domain)},`,
      `  \"port\": ${port},`,
      `  \"tag\": ${JSON.stringify(tag)},`,
      `  \"container\": ${JSON.stringify(name)},`,
      `  \"siteUser\": ${JSON.stringify(siteUserFinal)},`,
      '  "storage": "site-home",',
      `  \"siteCreatedByAddon\": ${siteCreated},`,
      `  \"createdAt\": ${JSON.stringify(dateStamp(true))}`,
      "}",
      "",
    ].join("\n");
    writeMetaFile(join(dir, "meta.json"), meta);
    connectMail(name, domain, join(dir, "meta.json"));
    cleanupActive = false;
    initialNativeBackup(domain, paths);

    if (tls === "yes") {
      setStep(jDir, `requesting a Let's Encrypt certificate for ${domain}`);
      const certificate = runCommand(paths.clpctl, ["lets-encrypt:install:certificate", `--domainName=${domain}`]);
      forwardCommandOutput(certificate);
      if (!certificate.ok) {
        diagnostic(`[instatic] WARN: the certificate request failed; point ${domain} at this server and retry from Site -> SSL/TLS\n`);
      }
      jobSet(jDir, "certificate", certificate.ok ? "issued" : "failed");
    } else {
      jobSet(jDir, "certificate", "none");
    }

    setStep(jDir, "instance created successfully");
    markJobDone(jDir);

    emitActionOk({ domain, port, tag, container: name, siteUser: siteUserFinal, siteCreatedByAddon: siteCreated, status: "running" });
  } catch (error) {
    if (cleanupActive) cleanupCreate(name, dir, domain, siteCreated, paths, storage);
    recordJobFailure("instatic", jDir, errorMessage(error), { finishedAt: true });
    throw error;
  } finally {
    transcript.stop();
  }
}

// Creation records accumulate one directory per attempt. Reached from repair,
// on the reconciliation timer.
export function pruneInstaticJobs(options?: InstaticActionOptions): PruneJobsResult {
  return pruneJobs({
    addon: "instatic",
    jobsDir: pathsFor(options).jobsDir,
    retentionDays: JOB_RETENTION_DAYS,
    stuckMessage: "the job stopped without recording a result",
    warnStuck: true,
  });
}

function cmdPrune(paths: InstaticActionPaths): void {
  emitActionOk(pruneInstaticJobs({ paths }));
}

const INSTATIC_WRITE_VERBS = new Set<InstaticVerb>([
  "create", "update", "delete", "start", "stop", "restart", "recreate", "snapshot",
]);

function authorizeInstaticAction(
  action: ParsedInstaticAction,
  paths: InstaticActionPaths,
  options?: InstaticActionOptions,
): "all" | Set<string> {
  if (!action.asUser) return "all";
  let account: { role: string | null; owned: "all" | Set<string> | null };
  try {
    account = withPanelDb(paths.panelDb, (db) => ({
      role: panelUserRole(db, action.asUser),
      owned: panelUserSites(db, action.asUser),
    }));
  } catch {
    failAction("CloudPanel's site database could not be read");
  }
  if (!account.role || account.owned === null) failAction("access denied");
  const state = readAccessPolicy(paths.accessFile ?? ACCESS_FILE, options?.accessRootUid ?? 0);
  const eff = effectiveAddonAccess(state, account.role, action.asUser, "instatic");
  const required = INSTATIC_WRITE_VERBS.has(action.verb) ? "write" : "read";
  if (!levelSatisfies(eff.level, required)) failAction("access denied");
  // Both create or remove a CloudPanel site, which a CloudPanel User may not do.
  if ((action.verb === "create" || action.verb === "delete") && account.role !== "ROLE_ADMIN" && account.role !== "ROLE_SITE_MANAGER") {
    failAction(`${action.verb === "create" ? "creating" : "deleting"} Instatic sites requires Site Manager or Administrator`);
  }
  const owns = (domain: string): boolean => account.owned === "all" || account.owned!.has(domain.toLowerCase());
  if (action.domain && action.verb !== "create" && !owns(action.domain)) {
    failAction("That site is not one of yours");
  }
  if (action.verb === "job" || action.verb === "watch-job") {
    const jobDomain = jobGet(requireJobDir(paths.jobsDir, action.job), "domain");
    if (!jobDomain || !owns(jobDomain)) failAction("That site is not one of yours");
  }
  return account.owned;
}

async function dispatch(
  action: ParsedInstaticAction,
  paths: InstaticActionPaths,
  owned: "all" | Set<string>,
): Promise<void> {
  switch (action.verb) {
    case "list": cmdList(paths, owned); return;
    case "create": await cmdCreate(action, paths); return;
    case "update": await cmdUpdate(action, paths); return;
    case "start":
    case "stop":
    case "restart": await cmdLifecycle(action, paths); return;
    case "recreate": await cmdRecreate(action, paths); return;
    case "delete": cmdDelete(action, paths); return;
    case "snapshot": cmdSnapshot(action, paths); return;
    case "backup": await cmdBackup(action, paths); return;
    case "status": cmdStatus(action); return;
    case "logs": cmdLogs(action); return;
    case "job": emitJob(paths.jobsDir, action.job, jobJson); return;
    case "watch-job": await watchJob(paths.jobsDir, action.job, jobJson); return;
    case "jobs": {
      const all = jobViews(paths.jobsDir, jobJson);
      emitActionOk({
        jobs: owned === "all" ? all : all.filter((entry) => owned.has(entry.domain.toLowerCase())),
      });
      return;
    }
    case "prune": cmdPrune(paths); return;
    case "run": await cmdRun(action, paths); return;
  }
}

export function validateInstaticDomain(value: string, identityPath = PANEL_IDENTITY_PATH): string {
  return validateDomain(value, identityPath);
}

export function parseInstaticAction(argv: string[], options?: InstaticActionOptions): ParsedInstaticAction {
  return parseAction(argv, pathsFor(options), options);
}

export async function runInstaticAction(argv: string[], options?: InstaticActionOptions): Promise<number> {
  try {
    requireRoot(options);
    const paths = pathsFor(options);
    const action = parseAction(argv, paths, options);
    mkdirSync(paths.dataBaseDir, { recursive: true });
    const owned = authorizeInstaticAction(action, paths, options);

    // `job` and `watch-job` read a log the running job is still appending to,
    // so they never take the job lock `run` holds for the whole creation.
    if (action.verb === "list" || action.verb === "jobs" || action.verb === "job" || action.verb === "watch-job" || action.verb === "prune" || action.verb === "backup") {
      await dispatch(action, paths, owned);
    } else if (action.verb === "run") {
      const lock = join(paths.lockDir, `job-${action.job}.lock`);
      await withFileLock(lock, 300, `job ${action.job} is already active`, async () => {
        const dir = requireJobDir(paths.jobsDir, action.job);
        const domain = validateDomain(jobGet(dir, "domain"), paths.panelIdentityFile);
        // The job lock prevents duplicate runners; the domain lock also
        // serializes its initial backup with update, restore and deletion.
        await withFileLock(join(paths.lockDir, `${domain}.lock`), 300,
          `another operation is already running for ${domain}`, () => dispatch(action, paths, owned));
      });
    } else {
      const lock = join(paths.lockDir, `${action.domain}.lock`);
      await withFileLock(lock, 300, `another operation is already running for ${action.domain}`, () => dispatch(action, paths, owned));
    }
    return 0;
  } catch (error) {
    return reportActionFailure("instatic", error);
  }
}
