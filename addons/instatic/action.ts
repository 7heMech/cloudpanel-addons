import { errorMessage } from "../../lib/errors";
import { CLI_BIN, LOCK_DIR, PANEL_DB, SYSTEMD_DIR, addonStateDir, PANEL_IDENTITY_PATH } from "../../lib/paths";
import { hasSite, readPanelSiteDomains, withPanelDb } from "../../lib/panel-db";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, cpSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { writeFileAtomic } from "../../lib/atomic-write";
import { basename, dirname, join } from "node:path";
import {
  at, copyFileAt, copyFileNoFollow, copyTreeNoFollow, mkdirNoFollow, openFileNoFollow, readFileNoFollow, removeNoFollow, withDirNoFollow, type CopiedFiles,
} from "../../lib/no-follow";
import {
  ActionCommandFailure, ActionFailure, emitActionOk, failAction, parseActionFlags, parseDelegatedFlags,
  reportActionFailure, requireRoot,
} from "../../lib/action";
import { commandFailure, runCommand } from "../../lib/command";
import { diskShortage, diskUse, type DiskNeed } from "../../lib/disk-space";
import { failureOf } from "../../lib/site-room";
import { normalizeIdentityHostname, validateDomain } from "../../lib/panel-identity";
import { availableSiteUser, replaceSiteUserPassword, siteUserTaken } from "../../lib/site-user";
import { isDirectory as isDir, isRegularFile, randomSitePassword, readable, readFlatJsonField } from "../../lib/files";
import { validateFlag, validatePort, validateTag } from "../../lib/validate";
import { tryAcquireFileLockSync, withFileLock } from "../../lib/file-lock";
import { unitActive } from "../../lib/systemd";
import {
  diagnostic, emitJob, forwardCommandOutput, jobCommonFields, jobDir, jobGet, jobIsLive, jobSet, jobTimestamp,
  jobViews, listJobIds, markJobDone, markJobRunning, pruneJobs, queueJob, recordJobFailure, requireJobDir,
  runStdoutAsDiagnostic, setJobStep, startJobTranscript, validateJobId as validJobId, watchJob,
  type JobTranscript, type PruneJobsResult,
} from "../../lib/job-store";
import { INSTATIC_VERBS } from "./verbs";
import { tagArchRefusal } from "./app/tags";
import { authorizeDelegatedAction } from "../../lib/delegated-access";
import { ensureMailBridge, ensureMailNetwork, MAIL_HOST, MAIL_NETWORK, seedRelayConnector } from "./mail-bridge";
import { endSupervision, installSupervisor, isSupervised, pauseSupervision, superviseInstance, supervisorUnit } from "./supervisor";

const REGISTRY_IMAGE = "ghcr.io/corebunch/instatic";
const CONTAINER_PORT = 3001;
const HEALTH_TIMEOUT = 60;
// Creation records are kept as long as the stager's clone records, so the two
// addons expire their history on the same schedule.
const JOB_RETENTION_DAYS = 14;
// A recovery archive holds the database, its key and the instance record, never uploads.
const RECOVERY_LIMITS = { archive: 512 * 1024 * 1024, database: 1024 * 1024 * 1024, text: 64 * 1024 };
const RECOVERY_READ_MS = 60_000;

export interface InstaticJobView {
  id: string;
  domain: string;
  port: number;
  tag: string;
  tls: boolean;
  /** Absent on records written before it was kept. */
  certificate?: "issued" | "failed" | "none";
  /** Records written before updates were jobs are creations. */
  kind: InstaticJobKind;
  /** Where a finished snapshot or deletion put its archive. */
  archive?: string;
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
  procDir: string;
  pinDir: string;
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
  procDir: "/proc",
  pinDir: "/run/clp-instatic",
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

function validateJobId(id: string): string {
  if (!validJobId(id)) failAction(`'${id}' is not a valid job id`);
  return id;
}

function certificateOf(dir: string): Pick<InstaticJobView, "certificate"> {
  const value = jobGet(dir, "certificate");
  return value === "issued" || value === "failed" || value === "none" ? { certificate: value } : {};
}

const JOB_KINDS = { create: "the creation", update: "an update", snapshot: "a snapshot", delete: "the deletion" } as const;
type InstaticJobKind = keyof typeof JOB_KINDS;

/** Creations are recorded without a kind. */
function jobKind(dir: string): InstaticJobKind {
  const kind = jobGet(dir, "kind");
  return Object.hasOwn(JOB_KINDS, kind) ? kind as InstaticJobKind : "create";
}

function jobConflict(domain: string): (dir: string, state: string) => string | null {
  return (dir, state) => jobGet(dir, "domain") === domain ? `${JOB_KINDS[jobKind(dir)]} of ${domain} is already ${state}` : null;
}

/** Refuses at once what would otherwise wait for a running job's lock until the page gives up. */
function refuseWhileJobRuns(domain: string, paths: InstaticActionPaths): void {
  for (const id of listJobIds(paths.jobsDir)) {
    const dir = jobDir(paths.jobsDir, id);
    const refusal = jobConflict(domain)(dir, jobGet(dir, "state"));
    if (refusal && jobIsLive("instatic", paths.jobsDir, id)) failAction(refusal);
  }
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
    kind: jobKind(dir),
    ...(jobGet(dir, "archive") ? { archive: jobGet(dir, "archive") } : {}),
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
  if (argv.length === 0) {
    failAction("usage: clp-addons action instatic {list|create|update|recreate|start|stop|restart|delete|snapshot|backup|status|logs|job|watch-job|jobs|prune|run} [options]");
  }
  const verb = argv[0] as string;
  const { values, booleans } = parseActionFlags(argv.slice(1), {
    values: ["--domain", "--port", "--tag", "--confirm", "--tls", "--job", "--as-user", "--access-level"],
    booleans: ["--from-backup", "--async"],
  });
  const domain = values["--domain"] ?? "";
  const port = values["--port"] ?? "";
  const tag = values["--tag"] ?? "";
  const confirm = values["--confirm"] ?? "";
  const tls = values["--tls"] ?? "no";
  const job = values["--job"] ?? "";
  const isAsync = Boolean(booleans["--async"]);
  const fromBackup = Boolean(booleans["--from-backup"]);
  const { asUser, accessLevel } = parseDelegatedFlags(values);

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

function checkStorage(storage: SnapshotSources, uploads = true): void {
  for (const path of [storage.dataDir, ...(uploads ? [storage.uploadsDir] : []), storage.envFile]) assertSafePath(path);
}

function removeStorage(storage: SnapshotSources): void {
  checkStorage(storage);
  for (const path of [storage.dataDir, storage.uploadsDir, storage.envFile]) removeNoFollow(path);
}

/** For an operation already failing, which a path that cannot be removed must not stop. */
function discardStorage(storage: SnapshotSources): void {
  for (const path of [storage.dataDir, storage.uploadsDir, storage.envFile]) {
    try {
      removeNoFollow(path);
    } catch (error) {
      diagnostic(`[instatic] WARN: could not remove ${path}: ${errorMessage(error)}\n`);
    }
  }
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

function isDirectory(path: string): boolean {
  return isDir(path, true);
}

function readMeta(key: string, file: string): string {
  return readFlatJsonField(file, key);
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
  return readPanelSiteDomains(paths.panelDb);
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

/** Whether container `name` is gone: removed here, or never made. A Docker that does not answer counts as still there. */
function removeContainer(name: string): boolean {
  if (runDiagnostic("docker", ["rm", "-f", name])) return true;
  const listed = runCommand("docker", ["ps", "-a", "--format", "{{.Names}}"]);
  return listed.ok && !listed.stdout.split(/\r?\n/).includes(name);
}

function runDiagnostic(command: string, args: string[]): boolean {
  const result = runCommand(command, args);
  forwardCommandOutput(result);
  return result.ok;
}

function listInstanceDirs(baseDir: string): string[] {
  try {
    return readdirSync(baseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export function portHolder(port: number, self: string, paths: InstaticActionPaths): string | null {
  for (const domain of listInstanceDirs(paths.dataBaseDir)) {
    if (domain === self) continue;
    const meta = join(paths.dataBaseDir, domain, "meta.json");
    if (!isRegularFile(meta)) continue;
    if (readMeta("port", meta) === String(port)) return `the instance for ${domain}`;
  }

  const listening = runCommand("ss", ["-ltnH", `sport = :${port}`]);
  if (listening.stdout.trim()) return `something already listening on 127.0.0.1:${port}`;
  return null;
}

/** Returns what it wrote. */
function writeEnvFile(file: string, key: string, domain: string): string {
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
  return content;
}

function secretKey(file: string): string {
  const content = isRegularFile(file) ? readFileNoFollow(file) : null;
  if (content === null) failAction(`missing encryption key file: ${file}; restore the original key before starting`);
  const key = content.split(/\r?\n/)
    .find((line) => line.startsWith("INSTATIC_SECRET_KEY="))?.slice("INSTATIC_SECRET_KEY=".length) ?? "";
  if (!key.trim()) failAction(`${file} has no INSTATIC_SECRET_KEY; refusing to generate a new one over existing data`);
  return key;
}

/** Returns the environment the container gets, which is the file's content without reading it again. */
function ensureEnvFile(storage: SnapshotSources, domain: string, fresh = false): string {
  const file = storage.envFile;
  checkStorage(storage);
  if (isRegularFile(file)) return writeEnvFile(file, secretKey(file), domain);
  if (!fresh || (isDirectory(storage.dataDir) && readdirSync(storage.dataDir).length > 0)) {
    failAction(`missing encryption key for ${domain}; restore the original .instatic.env before starting`);
  }
  diagnostic(`[instatic] generating a master key for ${domain}\n`);
  return writeEnvFile(file, randomBytes(32).toString("base64"), domain);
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

/** Which directories a container's binds must be, whatever their paths name later. */
interface BoundDirs {
  data: string;
  uploads: string;
}

function inodeOf(stat: { dev: bigint; ino: bigint }): string {
  return `${stat.dev}:${stat.ino}`;
}

/** Through open descriptors: the site user owns the directories above uploads and could swap any of them for a link. */
function enforceOwnership(storage: SnapshotSources, owner: string): BoundDirs {
  checkStorage(storage);
  const dirs = withDirNoFollow(storage.dataDir, (data) => withDirNoFollow(storage.uploadsDir, (uploads) => {
    if (!runDiagnostic("chown", ["-hR", owner, at(data, "."), at(uploads, ".")])) throw new ActionCommandFailure("chown");
    fchmodSync(data, 0o750);
    fchmodSync(uploads, 0o750);
    return { data: inodeOf(fstatSync(data, { bigint: true })), uploads: inodeOf(fstatSync(uploads, { bigint: true })) };
  }, 0o750), 0o750);
  const env = openFileNoFollow(storage.envFile);
  if (env === null) return dirs;
  try {
    fchmodSync(env, 0o600);
    if (!runDiagnostic("chown", [`root:${owner.split(":")[1]}`, at(env)])) throw new ActionCommandFailure("chown");
  } finally {
    closeSync(env);
  }
  return dirs;
}

/** A new 0700 directory in instance directory `dir`, which only root may be able to change. */
function privateStage(dir: string, prefix: string): string {
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.uid !== process.geteuid!()) failAction(`refusing ${dir}: it is not root's own directory`);
  if (parent.mode & 0o022) chmodSync(dir, 0o750);
  const stage = mkdtempSync(join(dir, prefix));
  chmodSync(stage, 0o700);
  return stage;
}

/** Runs `body` with `content` in a file only root can reach, which is gone when it returns. */
function withPrivateFile<T>(dir: string, content: string, body: (file: string) => T): T {
  const stage = privateStage(dir, ".run-env-");
  try {
    const file = join(stage, "env");
    writeFileSync(file, content, { mode: 0o600, flag: "wx" });
    return body(file);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function command(name: string, ...args: string[]): void {
  const result = runCommand(name, args);
  if (!result.ok) throw commandFailure(name, result);
}

/**
 * What Docker is told to bind: paths only root can change, which lead to the
 * site's directories only while root starts the container. Never remove these
 * recursively: a start that was killed can leave the site's files mounted there.
 */
function pinnedDirs(domain: string, paths: InstaticActionPaths): Pick<SnapshotSources, "dataDir" | "uploadsDir"> {
  return { dataDir: join(paths.pinDir, domain, "data"), uploadsDir: join(paths.pinDir, domain, "uploads") };
}

function makePins(domain: string, paths: InstaticActionPaths): void {
  for (const pin of Object.values(pinnedDirs(domain, paths))) mkdirSync(pin, { recursive: true, mode: 0o700 });
}

/** Runs `body` with the site's directories mounted, by descriptor, where Docker looks for them. */
function withPinnedDirs<T>(domain: string, storage: SnapshotSources, dirs: BoundDirs, paths: InstaticActionPaths, body: () => T): T {
  const pins = pinnedDirs(domain, paths);
  // Lazily, so what is mounted inside goes too; before mounting, for what a start that was killed left.
  const unpin = () => { for (const pin of Object.values(pins)) runCommand("umount", ["--lazy", pin]); };
  makePins(domain, paths);
  unpin();
  try {
    for (const [source, pin, inode] of [
      [storage.dataDir, pins.dataDir, dirs.data],
      [storage.uploadsDir, pins.uploadsDir, dirs.uploads],
    ] as const) {
      withDirNoFollow(source, (fd) => {
        // Canonicalized, the descriptor would become the path it was opened by. Private, so unmounting reaches nothing else.
        command("mount", "--no-canonicalize", "--rbind", "--make-rprivate", at(fd), pin);
      });
      if (inodeOf(statSync(pin, { bigint: true })) !== inode) failAction(`${source} was replaced while it was being checked`);
    }
    return body();
  } finally {
    unpin();
  }
}

/** Whether Docker looks up exactly these two paths when it starts `name`. */
function binds(name: string, wanted: Pick<SnapshotSources, "dataDir" | "uploadsDir">): boolean {
  let mounts: Array<{ Type?: unknown; Source?: unknown; Destination?: unknown }> = [];
  try {
    const listed: unknown = JSON.parse(runCommand("docker", ["inspect", "-f", "{{json .Mounts}}", name]).stdout);
    if (Array.isArray(listed)) mounts = listed;
  } catch {}
  return ([["/app/data", wanted.dataDir], ["/app/uploads", wanted.uploadsDir]] as const).every(([target, source]) => {
    const bound = mounts.filter((mount) => mount.Destination === target);
    return bound.length === 1 && bound[0]!.Type === "bind" && bound[0]!.Source === source;
  });
}

/** The directories the running container `name` has; null once it has ended. */
function mountedDirs(name: string, paths: InstaticActionPaths): BoundDirs | null {
  const pid = runCommand("docker", ["inspect", "-f", "{{.State.Pid}}", name]).stdout.trim();
  if (!/^[1-9]\d*$/.test(pid)) return null;
  const app = join(paths.procDir, pid, "root", "app");
  try {
    return {
      data: inodeOf(statSync(join(app, "data"), { bigint: true })),
      uploads: inodeOf(statSync(join(app, "uploads"), { bigint: true })),
    };
  } catch {
    return null;
  }
}

/** Kills a container that came up with any directories but `dirs`, as where Docker does not see this process's mounts. */
function startContainer(
  name: string, domain: string, storage: SnapshotSources, dirs: BoundDirs, paths: InstaticActionPaths, verb: "start" | "restart" = "start",
): void {
  const result = withPinnedDirs(domain, storage, dirs, paths, () => runCommand("docker", [verb, name]));
  forwardCommandOutput(result);
  if (!result.ok) throw commandFailure("docker", result);
  const mounted = mountedDirs(name, paths);
  if (mounted?.data === dirs.data && mounted.uploads === dirs.uploads) return;
  const killed = runDiagnostic("docker", ["kill", name]);
  if (!mounted) failAction(`${name} did not stay up long enough for its directories to be checked`);
  failAction(`${name} started with a directory that is not its site's, ${killed ? "so it was stopped" : "and Docker could not stop it"}`);
}

const docker = (...args: string[]) => command("docker", ...args);

/** Only the supervisor may start it again: Docker would, with nothing checked. */
function dropRestartPolicy(name: string): void {
  const [state, policy = "no"] = runCommand("docker", ["inspect", "-f", "{{.State.Status}} {{.HostConfig.RestartPolicy.Name}}", name]).stdout.trim().split(" ");
  if (policy !== "no") docker("update", "--restart", "no", name);
  // Docker may still make the restart it is waiting for.
  if (state === "restarting") docker("stop", name);
}

/**
 * Starts the existing container `name` with its site's own directories, or
 * leaves it stopped. One an earlier release made looks up paths in the site
 * home, which its site user can change at any moment, so it is made again.
 */
function startInstance(name: string, domain: string, storage: InstanceStorage, paths: InstaticActionPaths, verb: "start" | "restart" = "start"): void {
  dropRestartPolicy(name);
  const pinned = binds(name, pinnedDirs(domain, paths));
  if (!pinned && !binds(name, storage)) failAction(`${name} does not have its site's directories; recreate ${domain}`);
  if (pinned || storage.legacy) {
    startContainer(name, domain, storage, enforceOwnership(storage, resolveOwner(domain, paths)), paths, verb);
    return;
  }
  const next = `${name}-next`;
  removeContainer(next);
  const dirs = createContainer(next, validatePort(readMeta("port", storage.metaFile!)), validateTag(readMeta("tag", storage.metaFile!)), domain, storage, paths);
  docker("stop", name);
  docker("rm", name);
  docker("rename", next, name);
  startContainer(name, domain, storage, dirs, paths);
}

/** A site systemd cannot supervise serves until it stops; repair tries again. */
function keepRunning(domain: string, paths: InstaticActionPaths): void {
  try {
    superviseInstance(domain, paths.systemdDir);
  } catch (error) {
    diagnostic(`[instatic] WARN: ${domain} will not start again after a crash or a reboot yet: ${errorMessage(error)}\n`);
  }
}

function containerGateway(paths: InstaticActionPaths): string {
  try {
    return ensureMailBridge({ systemdDir: paths.systemdDir });
  } catch (error) {
    diagnostic(`[instatic] WARN: mail from this site cannot reach the server yet: ${errorMessage(error)}\n`);
    return ensureMailNetwork();
  }
}

function createContainer(name: string, port: number, tag: string, domain: string, storage: SnapshotSources, paths: InstaticActionPaths, fresh = false): BoundDirs {
  const owner = resolveOwner(domain, paths);
  // Before the storage is checked: it runs many commands, and the site user could swap a directory meanwhile.
  const gateway = containerGateway(paths);
  const env = ensureEnvFile(storage, domain, fresh);
  const dirs = enforceOwnership(storage, owner);
  const pins = pinnedDirs(domain, paths);
  makePins(domain, paths);
  const result = withPrivateFile(instanceDir(domain, paths), env, (envFile) => runCommand("docker", [
    "create",
    "--name", name,
    "--user", owner,
    "--restart", "no",
    "--label", "clp-addon=instatic",
    "--network", MAIL_NETWORK,
    "--add-host", `${MAIL_HOST}:${gateway}`,
    "-p", `127.0.0.1:${port}:${CONTAINER_PORT}`,
    "--env-file", envFile,
    // Unlike -v, refuses a missing source instead of creating it as root.
    "--mount", `type=bind,source=${pins.dataDir},target=/app/data`,
    "--mount", `type=bind,source=${pins.uploadsDir},target=/app/uploads`,
    `${REGISTRY_IMAGE}:${tag}`,
  ]));
  forwardCommandOutput(result);
  if (!result.ok) throw commandFailure("docker", result);
  if (!binds(name, pins)) failAction(`Docker did not give ${name} its site's directories`);
  return dirs;
}

/** Every caller removes the container when this fails. */
function runContainer(name: string, port: number, tag: string, domain: string, storage: SnapshotSources, paths: InstaticActionPaths, fresh = false): void {
  startContainer(name, domain, storage, createContainer(name, port, tag, domain, storage, paths, fresh), paths);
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

/** An instance writes as its site's user, so a full storage keeps it from starting. */
const unhealthy = (message: string, domain: string, paths: InstaticActionPaths) => failureOf(message, siteUserOf(domain, paths) ?? "");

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

/** A restore refuses more than these, so an archive over them must never replace one it accepts. */
function requireRecoverable(files: [path: string, what: string, limit: number][]): void {
  for (const [path, what, limit] of files) {
    if (existsSync(path) && statSync(path).size > limit) failAction(`its ${what} is larger than the ${limit} bytes a restore accepts`);
  }
}

/**
 * Staged under the instance's own root-owned directory `dir`, whatever directory `out` is in.
 * With `limits` it throws, leaving `out` as it was, when a restore would refuse the archive.
 */
export function makeSnapshot(dir: string, out: string, sources?: SnapshotSources, limits?: typeof RECOVERY_LIMITS): boolean {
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
    if (limits) requireRecoverable([
      [join(payload, "data", "instatic.db"), "database", limits.database],
      [join(payload, "instatic.env"), "key file", limits.text],
      [join(payload, "meta.json"), "metadata", limits.text],
    ]);
    const temporary = join(stage, "snapshot.tar.gz");
    const result = withUmask(0o077, () => runCommand("tar", ["-czf", temporary, "-C", payload, "."]));
    forwardCommandOutput(result);
    if (!result.ok) {
      diagnostic(`[instatic] WARN: tar failed writing ${out}\n`);
      return false;
    }
    chmodSync(temporary, 0o600);
    if (limits) requireRecoverable([[temporary, "archive", limits.archive]]);
    publishSnapshot(temporary, out);
    return true;
  } catch (error) {
    if (error instanceof ActionFailure) throw error;
    return false;
  } finally {
    cleanup();
  }
}

/** Refuses when there is no room for a copy of an instance's data and uploads in each of `places`. */
function requireRoomFor(storage: SnapshotSources, places: Omit<DiskNeed, "bytes">[]): void {
  const bytes = diskUse(storage.dataDir) + diskUse(storage.uploadsDir);
  const shortage = diskShortage(places.map((place) => ({ ...place, bytes })));
  if (shortage) failAction(`${shortage}; nothing was changed`);
}

/**
 * What a failed replacement goes back to: a directory of the data, the uploads
 * and the key. The uploads are copied while the site still serves, so once it
 * is stopped `finish` copies only what changed since, and compresses nothing.
 */
function startRollbackCopy(dir: string, storage: SnapshotSources): { finish(out: string): void; discard(): void } {
  const stage = mkdtempSync(join(dir, ".snapshot-"));
  const payload = join(stage, "payload");
  const copied: CopiedFiles = new Map();
  const discard = () => {
    try { rmSync(stage, { recursive: true, force: true }); }
    catch (error) { diagnostic(`[instatic] WARN: could not remove ${stage}, which repair tries again: ${errorMessage(error)}\n`); }
  };
  const copyUploads = () => {
    // The site's user may have put a link in the way since the last check.
    checkStorage(storage);
    if (isDirectory(storage.uploadsDir)) {
      withDirNoFollow(storage.uploadsDir, (from) => withDirNoFollow(payload, (into) => copyTreeNoFollow(from, into, "uploads", copied)));
    } else rmSync(join(payload, "uploads"), { recursive: true, force: true });
  };
  try {
    mkdirSync(payload, { mode: 0o700 });
    copyUploads();
  } catch (error) {
    discard();
    throw error;
  }
  return {
    finish(out) {
      copyUploads();
      mkdirSync(join(payload, "data"));
      if (!snapshotData(storage.dataDir, join(payload, "data"))) throw new Error("its database could not be copied");
      if (!copyFileNoFollow(storage.envFile, join(payload, "instatic.env"))) throw new Error("its key file is gone");
      renameSync(payload, out);
    },
    discard,
  };
}

export function pruneSnapshots(dir: string): void {
  if (!isDirectory(dir)) return;
  const files = readdirSync(dir)
    .filter((name) => !name.startsWith(".") && (name.endsWith(".tar.gz") || /^pre-(?:update|migration)-/.test(name)))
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
  for (const file of files.slice(5)) rmSync(file.path, { recursive: true, force: true });
}

/** The server's local time as `date +%Y%m%d%H%M%S` writes it, for snapshot names; UTC for job records. */
export function dateStamp(utc = false, now = new Date()): string {
  if (utc) return jobTimestamp();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** Returns what an operator has to know is left, or "". The log may go with `dir`. */
function cleanupCreate(name: string, dir: string, domain: string, siteCreated: boolean, paths: InstaticActionPaths, storage?: SnapshotSources): string {
  diagnostic("[instatic] WARN: create failed, unwinding\n");
  if (containerExists(name) && !runStdoutAsDiagnostic("docker", ["rm", "-f", name])) {
    return `Docker could not remove ${name}, so the site and its storage were kept`;
  }
  let left = "";
  if (storage) discardStorage(storage);
  if (siteCreated) {
    diagnostic("[instatic] WARN: removing the CloudPanel site this run created\n");
    if (!runDiagnostic(paths.clpctl, ["site:delete", `--domainName=${domain}`, "--force"])) {
      left = `CloudPanel could not delete ${domain}, so check that it is gone and delete it if not`;
    }
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    diagnostic(`[instatic] WARN: could not remove ${dir}: ${errorMessage(error)}\n`);
  }
  return left;
}

/** Runs each step of a rollback whatever became of the ones before it. */
function rollback(steps: Array<(() => void) | false>): string[] {
  return steps.flatMap((step) => {
    try {
      if (step) step();
      return [];
    } catch (error) {
      return [errorMessage(error)];
    }
  });
}

function restoreName(name: string): void {
  if (!runDiagnostic("docker", ["rename", `${name}-prev`, name])) throw new Error("could not rename previous container");
}

function assertCanCreate(domain: string, port: number, paths: InstaticActionPaths, portHint: string): { name: string; dir: string } {
  const name = containerName(domain);
  const dir = instanceDir(domain, paths);
  if (containerExists(name)) failAction(`container '${name}' already exists`);
  if (existsSync(join(dir, "meta.json"))) failAction(`instance '${domain}' already exists`);
  rejectOrphanedLegacyStorage(dir);
  const holder = portHolder(port, domain, paths);
  if (holder) failAction(`port ${port} is already taken by ${holder}${portHint}`);
  return { name, dir };
}

async function cmdCreate(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const { domain, tag, tls } = action;
  const port = validatePort(action.port);
  const { dir } = assertCanCreate(domain, port, paths, "; retry, or pick a hostname whose instance can have a port of its own");

  if (action.isAsync) {
    const id = queueJob({
      addon: "instatic",
      jobsDir: paths.jobsDir,
      fields: { domain, port: String(port), tag, tls },
      step: "queued",
      conflict: jobConflict(domain),
      description: `clp-addons: creating Instatic site ${domain}`,
      actionBinary: paths.actionBinary,
      name: "creation",
      forwardOutput: true,
    });
    emitActionOk({ job: id, domain, port, tag, siteCreatedByAddon: false, status: "queued" });
    return;
  }

  let transcript: JobTranscript | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o750 });
    const logPath = join(dir, "create.log");
    writeFileSync(logPath, "", { mode: 0o640 });
    transcript = startJobTranscript(logPath, { ownerOnly: false });
    await provisionInstance(domain, port, tag, tls, paths, {
      adoptHint: ". Delete it, or use a hostname of its own for this instance",
      healthStep: "health checking",
    });
  } finally {
    transcript?.stop();
  }
}

async function provisionInstance(
  domain: string,
  port: number,
  tag: string,
  tls: string,
  paths: InstaticActionPaths,
  options: { jobDir?: string; adoptHint?: string; healthStep: string },
): Promise<void> {
  const name = containerName(domain);
  const dir = instanceDir(domain, paths);
  const step = (text: string) => (options.jobDir ? setStep(options.jobDir, text) : diagnostic(`[instatic] ${text}\n`));
  let siteCreated = false;
  let cleanupActive = true;
  let storage: InstanceStorage | undefined;
  try {
    const existing = panelSiteExists(domain, paths);
    if (existing.ok && existing.exists) {
      const proxy = siteIsOurProxy(domain, port, paths);
      if (!proxy.ok) {
        failAction(`a CloudPanel site for ${domain} already exists and cannot be adopted: ${proxy.reason}${options.adoptHint ?? ""}`);
      }
      diagnostic(`[instatic] CloudPanel site ${domain} already exists as the right reverse proxy; adopting it\n`);
    } else {
      step(`creating CloudPanel reverse-proxy site for ${domain}`);
      const siteUser = availableSiteUser(domain, (user) => siteUserTaken(user, paths.panelDb));
      const result = runCommand(paths.clpctl, [
        "site:add:reverse-proxy",
        `--domainName=${domain}`,
        `--reverseProxyUrl=http://127.0.0.1:${port}`,
        `--siteUser=${siteUser}`,
        `--siteUserPassword=${randomSitePassword()}`,
      ]);
      forwardCommandOutput(result);
      if (!result.ok) failAction(`clpctl site:add:reverse-proxy failed for ${domain}`);
      siteCreated = true;
      const replaced = replaceSiteUserPassword(siteUser);
      forwardCommandOutput(replaced);
      if (!replaced.ok) failAction(`could not replace the password clpctl gave ${siteUser}`);
    }

    step("preparing instance storage");
    const destination = homeStorage(domain, paths);
    requireEmptyStorage(destination);
    storage = destination;
    mkdirSync(join(dir, "snapshots"), { recursive: true });
    chmodSync(dir, 0o750);
    chmodSync(join(dir, "snapshots"), 0o700);

    step(`pulling ${REGISTRY_IMAGE}:${tag}`);
    const pull = runCommand("docker", ["pull", `${REGISTRY_IMAGE}:${tag}`]);
    forwardCommandOutput(pull);
    if (!pull.ok) failAction(`failed to pull ${REGISTRY_IMAGE}:${tag}`);

    step(`starting ${name} on 127.0.0.1:${port}`);
    try {
      runContainer(name, port, tag, domain, storage, paths, true);
    } catch (error) {
      if (error instanceof ActionFailure) throw error;
      failAction(`failed to start container ${name}: ${errorMessage(error)}`);
    }

    step(options.healthStep);
    if (!(await healthCheck(port, domain))) failAction(unhealthy(`health check failed for ${domain}`, domain, paths));

    const siteUserFinal = siteUserOf(domain, paths) ?? "";
    const metaFile = join(dir, "meta.json");
    writeMetaFile(metaFile, JSON.stringify({
      domain, port, tag, container: name, siteUser: siteUserFinal, storage: "site-home",
      siteCreatedByAddon: siteCreated, createdAt: dateStamp(true),
    }, null, 2) + "\n");
    connectMail(name, domain, metaFile);
    cleanupActive = false;
    keepRunning(domain, paths);
    initialNativeBackup(domain, paths);

    if (tls === "yes") {
      step(`requesting a Let's Encrypt certificate for ${domain}`);
      const certificate = runCommand(paths.clpctl, ["lets-encrypt:install:certificate", `--domainName=${domain}`]);
      forwardCommandOutput(certificate);
      if (!certificate.ok) {
        diagnostic(`[instatic] WARN: the certificate request failed; point ${domain} at this server and retry from Site -> SSL/TLS\n`);
      }
      if (options.jobDir) jobSet(options.jobDir, "certificate", certificate.ok ? "issued" : "failed");
    } else if (options.jobDir) {
      jobSet(options.jobDir, "certificate", "none");
    }

    if (options.jobDir) {
      setStep(options.jobDir, "instance created successfully");
      markJobDone(options.jobDir);
    }
    emitActionOk({ domain, port, tag, container: name, siteUser: siteUserFinal, siteCreatedByAddon: siteCreated, status: "running" });
  } catch (error) {
    const left = cleanupActive ? cleanupCreate(name, dir, domain, siteCreated, paths, storage) : "";
    if (left) failAction(`${errorMessage(error)}; ${left}`);
    throw error;
  }
}

function copyStorage(source: SnapshotSources, destination: SnapshotSources, uploads = true): void {
  checkStorage(source, uploads);
  checkStorage(destination, uploads);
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

function restoreLocalSnapshot(snapshot: string, storage: SnapshotSources): void {
  removeStorage(storage);
  copyStorage({ dataDir: join(snapshot, "data"), uploadsDir: join(snapshot, "uploads"), envFile: join(snapshot, "instatic.env") }, storage);
}

/** After a rollback that did not finish: nothing starts the site until an operator has. */
function endFailedSupervision(domain: string, paths: InstaticActionPaths): void {
  try {
    endSupervision(domain, paths.systemdDir);
  } catch (error) {
    diagnostic(`[instatic] WARN: ${errorMessage(error)}\n`);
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
  const stateBefore = present ? containerState(name) : "";
  const wasRunning = stateBefore === "running";
  const wasSupervised = isSupervised(domain, paths.systemdDir);
  // One that crashes or restarts in a loop is not stopped on purpose, and the update may be its cure.
  const keepStopped = updating && !wasSupervised && (stateBefore === "exited" || stateBefore === "created");
  if (containerExists(`${name}-prev`)) failAction(`previous container ${name}-prev still exists; resolve the earlier operation before retrying`);

  // Moving older storage copies it once more, into the site user's home.
  const home = { path: dirname(dirname(dirname(destination.dataDir))), user: siteUserOf(domain, paths) ?? undefined };
  if (updating || storage.legacy) requireRoomFor(storage, storage.legacy ? [{ path: dir }, home] : [{ path: dir }]);
  if (updating) {
    step(`pulling ${REGISTRY_IMAGE}:${tag}`);
    const pull = runCommand("docker", ["pull", `${REGISTRY_IMAGE}:${tag}`]);
    forwardCommandOutput(pull);
    if (!pull.ok) failAction(`failed to pull ${REGISTRY_IMAGE}:${tag}`);
  }

  let rollbackCopy: ReturnType<typeof startRollbackCopy> | undefined;
  if (updating || storage.legacy) {
    step("copying the uploads");
    try { rollbackCopy = startRollbackCopy(dir, storage); }
    catch (error) { failAction(`could not copy the uploads of ${domain}: ${errorMessage(error)}; nothing was changed`); }
  }

  let snapshot = "";
  let renamed = false;
  let candidate = false;
  let copied = false;
  let paused = false;
  let stopped = false;
  try {
    pauseSupervision(domain, paths.systemdDir);
    paused = true;
    if (present) {
      const result = runCommand("docker", ["stop", name]);
      if (!result.ok) throw commandFailure("docker stop", result);
      stopped = true;
    }
    if (rollbackCopy) {
      step("snapshotting the stopped instance");
      const snapshots = join(dir, "snapshots");
      mkdirSync(snapshots, { recursive: true, mode: 0o700 });
      chmodSync(snapshots, 0o700);
      const out = join(snapshots, `pre-${updating ? "update" : "migration"}-${previousTag}-${dateStamp()}`);
      try { rollbackCopy.finish(out); }
      catch (error) { failAction(`could not snapshot ${domain}: ${errorMessage(error)}; refusing to continue`); }
      snapshot = out;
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
    if (!(await healthCheck(port, domain))) failAction(unhealthy(`health check failed for ${domain} at ${tag}`, domain, paths));
    const recorded = JSON.parse(readFileSync(meta, "utf8"));
    writeMetaFile(meta, JSON.stringify({ ...recorded, tag, storage: "site-home", siteUser: siteUserOf(domain, paths) }, null, 2) + "\n");
    connectMail(name, domain, meta);
  } catch (error) {
    const logs = candidate ? commandCombinedOutput("docker", ["logs", "--tail", "200", name]) : "";
    if (candidate && !removeContainer(name)) {
      endFailedSupervision(domain, paths);
      failAction(`replacement failed and the new container could not be removed; data and ${snapshot || "the previous container"} preserved`, { logs });
    }
    if (copied) discardStorage(destination);
    const problems = rollback([
      renamed && (() => restoreName(name)),
      !copied && candidate && updating && snapshot !== "" && (() => {
        restoreLocalSnapshot(snapshot, storage);
        enforceOwnership(storage, owner);
      }),
    ]);
    // On data that did not come back, the old version could do more harm than a stopped site.
    if (!problems.length && stopped && wasRunning) problems.push(...rollback([() => startInstance(name, domain, storage, paths)]));
    if (problems.length) {
      endFailedSupervision(domain, paths);
      failAction(`${errorMessage(error)}; recovery failed: ${problems.join("; ")}; snapshot: ${snapshot || "none"}`, { logs });
    }
    if (paused && (wasRunning || wasSupervised)) keepRunning(domain, paths);
    failAction(`${errorMessage(error)}; previous instance preserved`, { failedTag: tag, restoredTag: previousTag, logs });
  } finally {
    rollbackCopy?.discard();
  }

  const removed = !renamed || runDiagnostic("docker", ["rm", `${name}-prev`]);
  if (storage.legacy && removed) {
    try { removeStorage(storage); }
    catch (error) { diagnostic(`[instatic] WARN: migrated successfully but could not remove old storage: ${String(error)}\n`); }
  }
  else if (!removed) diagnostic("[instatic] WARN: previous container retained; remove it before the next replacement\n");
  pruneSnapshots(join(dir, "snapshots"));
  let status = "running";
  if (keepStopped) {
    if (runDiagnostic("docker", ["stop", name])) {
      status = "exited";
      diagnostic(`[instatic] ${domain} was stopped before the update, so it is stopped again at ${tag}; start it when you want it to serve\n`);
    } else diagnostic(`[instatic] WARN: ${domain} was stopped before the update and could not be stopped again; it is running at ${tag}\n`);
  } else keepRunning(domain, paths);
  initialNativeBackup(domain, paths);
  emitActionOk(updating
    ? { domain, previousTag, newTag: tag, status }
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
    fields: { kind: "update", domain, port: readMeta("port", meta), tag, fromTag, instanceCreatedAt: readMeta("createdAt", meta) },
    step: "queued",
    conflict: jobConflict(domain),
    description: `clp-addons: updating Instatic site ${domain} to ${tag}`,
    actionBinary: paths.actionBinary,
    name: "update",
    forwardOutput: true,
    // Updating several sites at once would have them all down together, and slow each other's start past its health check.
    turnLock: join(paths.lockDir, "instatic-updates.lock"),
  });
  emitActionOk({ job: id, domain, tag, status: "queued" });
}

/** Copying and compressing a site's uploads can outlast any web request. */
function queueArchiveJob(kind: "snapshot" | "delete", domain: string, paths: InstaticActionPaths): void {
  const meta = join(instanceDir(domain, paths), "meta.json");
  if (!isRegularFile(meta)) failAction(`no such instance: ${domain}`);
  const id = queueJob({
    addon: "instatic",
    jobsDir: paths.jobsDir,
    fields: { kind, domain, port: readMeta("port", meta), tag: readMeta("tag", meta), instanceCreatedAt: readMeta("createdAt", meta) },
    step: "queued",
    conflict: jobConflict(domain),
    description: `clp-addons: ${kind === "delete" ? "deleting" : "taking a snapshot of"} Instatic site ${domain}`,
    actionBinary: paths.actionBinary,
    name: kind === "delete" ? "deletion" : "snapshot",
    forwardOutput: true,
  });
  emitActionOk({ job: id, domain, status: "queued" });
}

/** By its creation time, as another instance can be made at this domain while a job waits. */
function requireQueuedInstance(jDir: string, domain: string, paths: InstaticActionPaths): void {
  if (readMeta("createdAt", join(instanceDir(domain, paths), "meta.json")) !== jobGet(jDir, "instanceCreatedAt")) {
    failAction(`${domain} is not the instance this was asked for; nothing was changed`);
  }
}

function runArchiveJob(jDir: string, kind: "snapshot" | "delete", paths: InstaticActionPaths): void {
  const domain = jobGet(jDir, "domain");
  const transcript = startJobTranscript(join(jDir, "log"));
  markJobRunning(jDir);
  const step = (text: string) => setStep(jDir, text);
  try {
    requireQueuedInstance(jDir, domain, paths);
    jobSet(jDir, "archive", kind === "delete"
      ? deleteInstaticInstance({ domain, confirm: domain }, paths, step)
      : takeSnapshot(domain, paths, step));
    setStep(jDir, kind === "delete" ? "deleted" : "snapshot saved");
    markJobDone(jDir);
    emitActionOk({ domain, archive: jobGet(jDir, "archive"), status: "done" });
  } catch (error) {
    recordJobFailure("instatic", jDir, errorMessage(error), { finishedAt: true });
    throw error;
  } finally {
    transcript.stop();
  }
}

async function runUpdateJob(jDir: string, paths: InstaticActionPaths): Promise<void> {
  const domain = jobGet(jDir, "domain");
  const tag = validateTag(jobGet(jDir, "tag"));
  const transcript = startJobTranscript(join(jDir, "log"));
  markJobRunning(jDir);
  try {
    requireQueuedInstance(jDir, domain, paths);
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
  let supervised = isSupervised(domain, paths.systemdDir);
  if (verb === "start" || verb === "restart") {
    const storage = instanceStorage(domain, paths);
    secretKey(storage.envFile);
    pauseSupervision(domain, paths.systemdDir);
    try {
      startInstance(name, domain, storage, paths, verb);
      supervised = true;
    } catch (error) {
      if (error instanceof ActionCommandFailure) failAction(`docker ${verb} failed for ${domain}`);
      throw error;
    } finally {
      if (supervised) keepRunning(domain, paths);
    }
  } else {
    endSupervision(domain, paths.systemdDir);
    if (!runDiagnostic("docker", [verb, name])) {
      if (supervised) keepRunning(domain, paths);
      failAction(`docker ${verb} failed for ${domain}`);
    }
  }
  emitActionOk({ domain, action: verb });
}

/** Whether running container `name` still has its site's directories, by the paths they have now. */
function hasOwnDirs(name: string, storage: SnapshotSources, paths: InstaticActionPaths): boolean {
  const mounted = mountedDirs(name, paths);
  try {
    const now = (path: string) => withDirNoFollow(path, (fd) => inodeOf(fstatSync(fd, { bigint: true })));
    return mounted?.data === now(storage.dataDir) && mounted.uploads === now(storage.uploadsDir);
  } catch {
    return false;
  }
}

/** False when there is nothing to supervise. */
function bringUp(domain: string, paths: InstaticActionPaths): boolean {
  const name = containerName(domain);
  // The unit may have been disabled while this waited for the lock.
  if (!isSupervised(domain, paths.systemdDir) || !isRegularFile(join(instanceDir(domain, paths), "meta.json"))) return false;
  const listed = runCommand("docker", ["ps", "-a", "--format", "{{.Names}}"]);
  if (!listed.ok) throw commandFailure("docker", listed);
  if (!listed.stdout.split(/\r?\n/).includes(name)) return false;
  const site = panelSiteExists(domain, paths);
  if (site.ok && !site.exists) return false;
  const storage = instanceStorage(domain, paths);
  if (containerState(name) === "running") {
    dropRestartPolicy(name);
    if (hasOwnDirs(name, storage, paths)) return true;
    diagnostic(`[instatic] ${name} runs with a directory that is not its site's now, so it is started again\n`);
    docker("stop", name);
  }
  startInstance(name, domain, storage, paths);
  return true;
}

/**
 * `clp-addons instatic-supervise <domain>`, which the site's systemd unit runs.
 * It fails once the container ends, and systemd runs it again. It holds the
 * site's lock only until the container is up.
 */
export async function runInstaticSupervisor(argv: string[], options?: InstaticActionOptions): Promise<number> {
  try {
    requireRoot("instatic", options?.rootUid);
    const paths = pathsFor(options);
    const [domain = "", ...rest] = argv;
    if (rest.length || normalizeIdentityHostname(domain) !== domain) failAction("usage: clp-addons instatic-supervise <domain>");
    const up = await withFileLock(join(paths.lockDir, `${domain}.lock`), 300, `another operation is still running for ${domain}`,
      async () => bringUp(domain, paths));
    if (!up) {
      diagnostic(`[instatic] nothing to keep running for ${domain}\n`);
      return 0;
    }
    const waiting = Bun.spawn(["docker", "wait", containerName(domain)], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    await waiting.exited;
    failAction(`${containerName(domain)} ended`);
  } catch (error) {
    if (error instanceof ActionCommandFailure && error.output) diagnostic(`${error.output.trimEnd()}\n`);
    return reportActionFailure("instatic", error, false);
  }
}

interface UnsettledInstance {
  domain: string;
  live: boolean;
  supervised: boolean;
  dockerRestarts: boolean;
}

/** The instances Docker still restarts, that run with no active unit, or whose unit is enabled and are not running. */
function unsettledInstances(domains: string[], paths: InstaticActionPaths): UnsettledInstance[] {
  const format = "{{.Name}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}}";
  // Docker prints the containers it has and fails for the rest.
  const listed = runCommand("docker", ["inspect", "--type", "container", "-f", format, ...domains.map(containerName)]);
  return listed.stdout.split("\n").flatMap((line) => {
    const [name = "", state = "", policy = "no"] = line.trim().split(/\s+/);
    const domain = domains.find((entry) => name === `/${containerName(entry)}`);
    if (!domain) return [];
    const live = ["running", "restarting", "paused"].includes(state);
    const supervised = isSupervised(domain, paths.systemdDir);
    const dockerRestarts = policy !== "no";
    const settled = live === supervised && (!live || unitActive(supervisorUnit(domain)) === "active");
    return dockerRestarts || !settled ? [{ domain, live, supervised, dockerRestarts }] : [];
  });
}

/**
 * Puts every instance that is meant to run under its unit, and takes Docker's
 * own restart policy from those an earlier release created. Returns how many
 * had one. An instance being worked on is left to that operation and the next repair.
 */
export function superviseInstances(options?: InstaticActionOptions): number {
  const paths = pathsFor(options);
  const domains = listInstanceDirs(paths.dataBaseDir).filter((entry) => isRegularFile(join(paths.dataBaseDir, entry, "meta.json")));
  if (!domains.length) return 0;
  installSupervisor(paths.systemdDir);
  let migrated = 0;
  for (const { domain } of unsettledInstances(domains, paths)) {
    const lock = tryAcquireFileLockSync(join(paths.lockDir, `${domain}.lock`));
    if (!lock) continue;
    try {
      const [found] = unsettledInstances([domain], paths);
      if (!found) continue;
      if (found.dockerRestarts) {
        dropRestartPolicy(containerName(domain));
        migrated++;
      }
      if (found.live || found.supervised) superviseInstance(domain, paths.systemdDir);
    } catch (error) {
      diagnostic(`[instatic] WARN: ${domain} is not supervised yet: ${errorMessage(error)}\n`);
    } finally {
      lock.release();
    }
  }
  return migrated;
}

async function cmdRecreate(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  if (action.fromBackup) await restoreNativeBackup(action, paths);
  else await replaceInstance(action, paths);
}

/** Returns the final archive's path. */
export function deleteInstaticInstance(
  action: Pick<ParsedInstaticAction, "domain" | "confirm">,
  paths: InstaticActionPaths,
  step: (text: string) => void = (text) => diagnostic(`[instatic] ${text}\n`),
): string {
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

  step("archiving instance data before deletion");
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
  const supervised = isSupervised(domain, paths.systemdDir);
  step("removing the site");
  endSupervision(domain, paths.systemdDir);
  if (containers.stdout.split(/\r?\n/).some((line) => line === name)) {
    const removed = runCommand("docker", ["rm", "-f", name]);
    forwardCommandOutput(removed);
    if (!removed.ok) {
      if (supervised) keepRunning(domain, paths);
      failAction("container removal failed; data preserved");
    }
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
  return backup;
}

function cmdDelete(action: ParsedInstaticAction, paths: InstaticActionPaths): void {
  if (action.isAsync) {
    if (action.domain !== action.confirm) failAction("--confirm must equal --domain");
    return queueArchiveJob("delete", action.domain, paths);
  }
  deleteInstaticInstance(action, paths);
  emitActionOk({ domain: action.domain, status: "deleted" });
}

function cmdSnapshot(action: ParsedInstaticAction, paths: InstaticActionPaths): void {
  const { domain } = action;
  if (action.isAsync) return queueArchiveJob("snapshot", domain, paths);
  emitActionOk({ domain, snapshot: takeSnapshot(domain, paths) });
}

function takeSnapshot(domain: string, paths: InstaticActionPaths, step: (text: string) => void = () => {}): string {
  const dir = instanceDir(domain, paths);
  if (!isDirectory(dir)) failAction(`no such instance: ${domain}`);
  const storage = instanceStorage(domain, paths);
  checkStorage(storage);
  // The copy, and the archive made of it.
  requireRoomFor(storage, [{ path: dir }, { path: dir }]);
  mkdirSync(join(dir, "snapshots"), { recursive: true });
  chmodSync(join(dir, "snapshots"), 0o700);
  const out = join(dir, "snapshots", `snapshot-${dateStamp()}.tar.gz`);
  step("copying and compressing the site's data");
  if (!makeSnapshot(dir, out, storage)) failAction(`snapshot failed for ${domain}`);
  pruneSnapshots(join(dir, "snapshots"));
  return out;
}

/** Whether a process works in `dir`, as a tar that outlived the action that started it does. */
function inUse(dir: string, procDir: string): boolean {
  const within = realpathSync(dir);
  const leadsIn = (link: string) => {
    try {
      const target = readlinkSync(link);
      return target === within || target.startsWith(`${within}/`);
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  };
  try {
    return readdirSync(procDir).filter((pid) => /^\d+$/.test(pid)).some((pid) => {
      const process = join(procDir, pid);
      let files: string[] = [];
      try { files = readdirSync(join(process, "fd")); }
      catch (error) { if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
      return leadsIn(join(process, "cwd")) || files.some((fd) => leadsIn(join(process, "fd", fd)));
    });
  } catch {
    return true;
  }
}

/**
 * Removes the working copies of snapshots and rollbacks that were killed, and
 * answers how many. Never `.restore-*`: after a failed restore that holds the
 * only copy of the previous data.
 */
export function sweepUnfinishedCopies(options?: InstaticActionOptions): number {
  const paths = pathsFor(options);
  let removed = 0;
  for (const domain of listInstanceDirs(paths.dataBaseDir)) {
    const dir = join(paths.dataBaseDir, domain);
    const copies = () => readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\.(?:snapshot|rollback|run-env)-/.test(entry.name))
      .map((entry) => join(dir, entry.name));
    try {
      if (!copies().length) continue;
      const lock = tryAcquireFileLockSync(join(paths.lockDir, `${domain}.lock`));
      if (!lock) continue;
      try {
        for (const copy of copies()) {
          if (inUse(copy, paths.procDir)) continue;
          rmSync(copy, { recursive: true, force: true });
          removed++;
        }
      } finally {
        lock.release();
      }
    } catch (error) {
      diagnostic(`[instatic] WARN: could not clear an unfinished copy of ${domain}: ${errorMessage(error)}\n`);
    }
  }
  return removed;
}

export function nativeBackupPath(domain: string, paths: InstaticActionPaths): string {
  const storage = homeStorage(domain, paths);
  const home = dirname(dirname(dirname(storage.dataDir)));
  return join(home, "backups", "databases", `instatic-${domain}.tar.gz`);
}

export function makeNativeBackup(domain: string, paths: InstaticActionPaths, limits = RECOVERY_LIMITS): string {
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
  let made = false;
  let reason = "";
  try {
    made = makeSnapshot(dir, backup, { ...storage, includeUploads: false }, limits);
  } catch (error) {
    reason = `: ${errorMessage(error)}`;
  }
  if (!made) failAction(`native backup failed for ${domain}${reason}; previous backup preserved`);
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

function writeAll(fd: number, bytes: Uint8Array): void {
  for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written);
}

/**
 * Copies `archive`, which the site user can replace or grow at any time, to
 * `destination` through one descriptor; false when there is none.
 */
export function stageRecoveryArchive(archive: string, destination: string, maxBytes = RECOVERY_LIMITS.archive): boolean {
  const from = openFileNoFollow(archive);
  if (from === null) return false;
  try {
    const tooLarge = () => failAction(`the recovery archive is larger than ${maxBytes} bytes`);
    if (fstatSync(from).size > maxBytes) tooLarge();
    const to = openSync(destination, "wx", 0o600);
    try {
      const buffer = new Uint8Array(1024 * 1024);
      let copied = 0;
      for (let read; (read = readSync(from, buffer, 0, buffer.length, null)) > 0;) {
        if ((copied += read) > maxBytes) tooLarge();
        writeAll(to, buffer.subarray(0, read));
      }
    } finally {
      closeSync(to);
    }
    return true;
  } finally {
    closeSync(from);
  }
}

// Extract only fixed members to root-owned files via stdout. Never let an
// externally restored tar archive choose filesystem paths, symlinks or owners,
// or how much is written.
export async function extractRecoveryMember(archive: string, member: string, destination: string, maxBytes: number, timeoutMs = RECOVERY_READ_MS): Promise<void> {
  const fd = openSync(destination, "wx", 0o600);
  try {
    const tar = Bun.spawn(["tar", "-xOzf", archive, "--", member], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: timeoutMs, killSignal: "SIGKILL",
    });
    let written = 0;
    try {
      for await (const chunk of tar.stdout) {
        if ((written += chunk.length) > maxBytes) failAction(`${member} in the recovery archive is larger than ${maxBytes} bytes`);
        writeAll(fd, chunk);
      }
    } catch (error) {
      tar.kill("SIGKILL");
      await tar.exited;
      throw error;
    }
    await tar.exited;
    if (tar.signalCode) failAction(`reading ${member} from the recovery archive took too long`);
    if (tar.exitCode !== 0) failAction(`recovery archive is missing ${member}`);
  } finally {
    closeSync(fd);
  }
}

async function restoreNativeBackup(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const { domain } = action;
  const storage = homeStorage(domain, paths);
  const owner = resolveOwner(domain, paths);
  const archive = nativeBackupPath(domain, paths);
  const missing = `no recovery archive at ${archive}; restore it from CloudPanel first`;
  assertSafePath(archive);
  if (!isRegularFile(archive)) failAction(missing);
  checkStorage(storage);
  if (!isDirectory(storage.uploadsDir)) failAction(`restore uploads to ${storage.uploadsDir} before recreating from backup`);
  const dir = instanceDir(domain, paths);
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  const meta = join(dir, "meta.json");
  if (isRegularFile(meta) && instanceStorage(domain, paths).legacy) failAction("migrate the existing instance before restoring a site-home backup");
  const stage = privateStage(dir, ".restore-");
  const name = containerName(domain);
  let recovery = "";
  try {
    const incoming = { dataDir: join(stage, "data"), envFile: join(stage, "instatic.env"), uploadsDir: storage.uploadsDir };
    mkdirSync(incoming.dataDir);
    // Read once: whatever the path names after this, all three members come from one archive.
    const staged = join(stage, "archive.tar.gz");
    if (!stageRecoveryArchive(archive, staged)) failAction(missing);
    await extractRecoveryMember(staged, "./meta.json", join(stage, "meta.json"), RECOVERY_LIMITS.text);
    await extractRecoveryMember(staged, "./instatic.env", incoming.envFile, RECOVERY_LIMITS.text);
    await extractRecoveryMember(staged, "./data/instatic.db", join(stage, "database"), RECOVERY_LIMITS.database);
    rmSync(staged);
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
    const wasSupervised = isSupervised(domain, paths.systemdDir);
    if (containerExists(`${name}-prev`)) failAction(`previous container ${name}-prev still exists; resolve it before restoring`);
    const pull = runCommand("docker", ["pull", `${REGISTRY_IMAGE}:${tag}`]);
    forwardCommandOutput(pull);
    if (!pull.ok) failAction(`could not pull the backed-up version ${tag}; current data preserved`);
    const previous = { dataDir: join(stage, "previous", "data"), envFile: join(stage, "previous", "instatic.env"), uploadsDir: join(stage, "previous", "uploads") };
    const oldMeta = isRegularFile(meta) ? readFileSync(meta, "utf8") : "";
    let renamed = false;
    let changed = false;
    let candidate = false;
    let paused = false;
    let stopped = false;
    try {
      pauseSupervision(domain, paths.systemdDir);
      paused = true;
      if (present) {
        if (!runDiagnostic("docker", ["stop", name])) failAction("could not stop container; current data preserved");
        stopped = true;
      }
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
      if (!(await healthCheck(port, domain))) failAction(unhealthy("health check failed after restoring backup", domain, paths));
      writeMetaFile(meta, JSON.stringify({
        domain, port, tag, container: name, siteUser: siteUserOf(domain, paths), storage: "site-home",
        // A home archive cannot confer authority to delete a CloudPanel site.
        siteCreatedByAddon: oldMeta ? JSON.parse(oldMeta).siteCreatedByAddon === true : false,
        createdAt: typeof recorded.createdAt === "string" ? recorded.createdAt : dateStamp(true),
      }, null, 2) + "\n");
    } catch (error) {
      if (candidate && !removeContainer(name)) {
        recovery = stage;
        endFailedSupervision(domain, paths);
        failAction(`restore failed; could not remove candidate container. Previous data retained at ${stage}/previous`);
      }
      const problems = rollback([
        renamed && (() => restoreName(name)),
        changed && (() => {
          checkStorage(storage, false);
          removeNoFollow(storage.dataDir);
          removeNoFollow(storage.envFile);
          copyStorage(previous, storage, false);
        }),
        changed && (() => { enforceOwnership(storage, owner); }),
      ]);
      if (!problems.length && stopped && wasRunning) problems.push(...rollback([() => startInstance(name, domain, storage, paths)]));
      if (problems.length) {
        recovery = stage;
        endFailedSupervision(domain, paths);
        failAction(`${errorMessage(error)}; rollback failed: ${problems.join("; ")}. Previous data retained at ${stage}/previous`);
      }
      if (paused && (wasRunning || wasSupervised)) keepRunning(domain, paths);
      throw error;
    }
    keepRunning(domain, paths);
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

/** One its unit is about to start again looks stopped to Docker. */
function shownState(domain: string, state: string, paths: InstaticActionPaths): string {
  return (state === "exited" || state === "created") && isSupervised(domain, paths.systemdDir) ? "restarting" : state;
}

/** Each container's state, and whether it is on the mail network, which one started before that existed is not. */
function containerStatuses(names: string[]): Map<string, { state: string; mail: boolean }> {
  if (!names.length) return new Map();
  // Docker prints the containers it has and fails for the rest, which are then absent.
  const result = runCommand("docker", ["inspect", "--type", "container", "-f", `{{.Name}} {{.State.Status}} {{if index .NetworkSettings.Networks "${MAIL_NETWORK}"}}mail{{end}}`, ...names]);
  return new Map(result.stdout.split("\n").flatMap((line) => {
    const [name = "", state = "", mail = ""] = line.trim().split(/\s+/);
    return name && state ? [[name.replace(/^\//, ""), { state, mail: mail === "mail" }] as const] : [];
  }));
}

/** An instance's recorded fields as text, read once; "" for one missing or not a plain value. */
function readMetaFields(file: string): (key: string) => string {
  let fields: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>;
  } catch {}
  return (key) => {
    const value = Object.hasOwn(fields, key) ? fields[key] : "";
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "";
  };
}

function cmdStatus(action: ParsedInstaticAction, paths: InstaticActionPaths): void {
  const domain = action.domain;
  const name = containerName(domain);
  emitActionOk({ domain, container: name, state: shownState(domain, containerState(name), paths) });
}

function cmdList(paths: InstaticActionPaths, owned: "all" | Set<string> = "all"): void {
  const panel = panelSiteDomains(paths);
  const found = listInstanceDirs(paths.dataBaseDir).flatMap((entry) => {
    const file = join(paths.dataBaseDir, entry, "meta.json");
    if (!isRegularFile(file)) return [];
    const meta = readMetaFields(file);
    const domain = meta("domain");
    return domain && (owned === "all" || owned.has(domain.toLowerCase())) ? [{ domain, meta }] : [];
  });
  const statuses = containerStatuses(found.map(({ domain }) => containerName(domain)));
  const instances: Array<Record<string, unknown>> = [];
  for (const { domain, meta } of found) {
    const portText = meta("port");
    const port = /^\d+$/.test(portText) ? Number(portText) : 0;
    const { state, mail } = statuses.get(containerName(domain)) ?? { state: "absent", mail: false };
    instances.push({
      domain,
      port,
      tag: meta("tag"),
      container: containerName(domain),
      siteUser: meta("siteUser"),
      createdAt: meta("createdAt"),
      state: shownState(domain, state, paths),
      mail,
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
  // A job runs once: by a second run, the domain can hold another instance.
  const state = jobGet(jDir, "state");
  if (state !== "queued") failAction(`the job is already ${state || "gone"}`);
  const kind = jobKind(jDir);
  if (kind === "update") return runUpdateJob(jDir, paths);
  if (kind !== "create") return runArchiveJob(jDir, kind, paths);
  const domain = jobGet(jDir, "domain");
  const port = Number(jobGet(jDir, "port"));
  const tag = jobGet(jDir, "tag");
  const tls = jobGet(jDir, "tls");
  if (!domain || !port || !tag) failAction(`corrupted job record: ${id}`);

  assertCanCreate(domain, port, paths, "");

  const transcript = startJobTranscript(join(jDir, "log"));
  markJobRunning(jDir);
  try {
    await provisionInstance(domain, port, tag, tls, paths, {
      jobDir: jDir,
      healthStep: "waiting for health check",
    });
  } catch (error) {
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

/** Answered within a page request, which waiting for a job's lock would outlast. */
const LIFECYCLE_VERBS = new Set<InstaticVerb>(["start", "stop", "restart", "recreate"]);

function authorizeInstaticAction(
  action: ParsedInstaticAction,
  paths: InstaticActionPaths,
  options?: InstaticActionOptions,
): "all" | Set<string> {
  const auth = authorizeDelegatedAction({
    addon: "instatic",
    asUser: action.asUser,
    accessLevel: action.accessLevel,
    writeRequired: INSTATIC_WRITE_VERBS.has(action.verb),
    panelDb: paths.panelDb,
    accessFile: paths.accessFile,
    accessRootUid: options?.accessRootUid,
    domain: action.domain && action.verb !== "create" ? action.domain : undefined,
    jobDomain: action.verb === "job" || action.verb === "watch-job"
      ? () => jobGet(requireJobDir(paths.jobsDir, action.job), "domain")
      : undefined,
  });
  // Both create or remove a CloudPanel site, which a CloudPanel User may not do.
  if (auth.delegated && (action.verb === "create" || action.verb === "delete") && auth.role !== "ROLE_ADMIN" && auth.role !== "ROLE_SITE_MANAGER") {
    failAction(`${action.verb === "create" ? "creating" : "deleting"} Instatic sites requires Site Manager or Administrator`);
  }
  return auth.owned;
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
    case "status": cmdStatus(action, paths); return;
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
    requireRoot("instatic", options?.rootUid);
    const paths = pathsFor(options);
    const action = parseAction(argv, paths, options);
    mkdirSync(paths.dataBaseDir, { recursive: true });
    const owned = authorizeInstaticAction(action, paths, options);

    // `job` and `watch-job` read a log the running job is still appending to,
    // so they never take the job lock `run` holds for the whole creation. The
    // container's log is read whatever else is running.
    if (action.verb === "logs" || action.verb === "list" || action.verb === "jobs" || action.verb === "job" || action.verb === "watch-job" || action.verb === "prune" || action.verb === "backup") {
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
      const refuse = () => {
        if (action.isAsync || action.verb === "update" || LIFECYCLE_VERBS.has(action.verb)) refuseWhileJobRuns(action.domain, paths);
      };
      refuse();
      const lock = join(paths.lockDir, `${action.domain}.lock`);
      await withFileLock(lock, 300, `another operation is already running for ${action.domain}`, async () => {
        // One may have been queued while this waited.
        refuse();
        await dispatch(action, paths, owned);
      });
    }
    return 0;
  } catch (error) {
    return reportActionFailure("instatic", error);
  }
}
