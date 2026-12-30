/**
 * An Instatic site as this server keeps it: its record, its storage and its
 * account. Whatever runs it is in systemd.ts, or docker.ts for a site that has
 * not moved off Docker yet.
 */
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ActionCommandFailure, failAction } from "../../lib/action";
import { writeFileAtomic } from "../../lib/atomic-write";
import { runCommand } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { tryAcquireFileLockSync, withFileLock, type FileLockHandle } from "../../lib/file-lock";
import { isDirectory as isDir, isRegularFile, readable, readFlatJsonField } from "../../lib/files";
import { diagnostic, forwardCommandOutput } from "../../lib/job-store";
import { at, openFileNoFollow, readFileNoFollow, withDirNoFollow } from "../../lib/no-follow";
import { hasSite, withPanelDb } from "../../lib/panel-db";
import { addonStateDir, CLI_BIN, LOCK_DIR, PANEL_DB, PANEL_IDENTITY_PATH, SYSTEMD_DIR } from "../../lib/paths";
import { OPERATION_LOCK_ENV, runningOperation } from "../../lib/operation-lock";
import { hasOwnUnit } from "./supervisor";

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
  /** The Instatic versions the sites run, each once. Every site's account reads them. */
  releaseDir: string;
  /** What each site's server unpacks at its start. */
  cacheDir: string;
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
  releaseDir: "/opt/clp-addons/instatic",
  cacheDir: "/var/cache/clp-instatic",
};

export interface InstaticActionOptions {
  paths?: Partial<InstaticActionPaths>;
  /** Test-only process identity override; CLI and gateway callers omit it. */
  rootUid?: number;
  /** Test-only owner uid override for access.json verification; production always uses 0. */
  accessRootUid?: number;
  /** Test-only validator override for fixtures that cannot own a root-owned identity file. */
  domainValidator?: (value: string) => string;
}

export interface PanelSiteQuery {
  ok: boolean;
  exists: boolean;
}

export function pathsFor(options?: InstaticActionOptions): InstaticActionPaths {
  return { ...DEFAULT_INSTATIC_ACTION_PATHS, ...options?.paths };
}

export function instanceDir(domain: string, paths: InstaticActionPaths): string {
  return join(paths.dataBaseDir, domain);
}

export interface InstanceStorage extends SnapshotSources {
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

/** Where releases before 1.1.3 kept a site. */
export function legacyStorage(domain: string, paths: InstaticActionPaths): InstanceStorage {
  const dir = instanceDir(domain, paths);
  return { legacy: true, dataDir: join(dir, "data"), uploadsDir: join(dir, "uploads"), envFile: join(dir, "instatic.env"), metaFile: join(dir, "meta.json") };
}

export function instanceStorage(domain: string, paths: InstaticActionPaths): InstanceStorage {
  if (readMeta("storage", join(instanceDir(domain, paths), "meta.json")) === "site-home") return homeStorage(domain, paths);
  // Old instances keep working until their next recreate/update. Native
  // backups refuse these until migration puts uploads in the site home too.
  return legacyStorage(domain, paths);
}

export function assertSafePath(path: string): void {
  for (let part = path; ; part = dirname(part)) {
    try {
      if (lstatSync(part).isSymbolicLink()) failAction(`refusing symlinked storage path: ${part}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (dirname(part) === part) break;
  }
}

export function checkStorage(storage: SnapshotSources, uploads = true): void {
  for (const path of [storage.dataDir, ...(uploads ? [storage.uploadsDir] : []), storage.envFile]) assertSafePath(path);
}

export function writeMetaFile(file: string, content: string): void {
  writeFileAtomic(file, content, { mode: 0o600 });
}

export function isDirectory(path: string): boolean {
  return isDir(path, true);
}

export function readMeta(key: string, file: string): string {
  return readFlatJsonField(file, key);
}

export function queryPanel<T>(paths: InstaticActionPaths, query: (db: Database) => T): T {
  return withPanelDb(paths.panelDb, query);
}

export function panelSiteExists(domain: string, paths: InstaticActionPaths): PanelSiteQuery {
  try {
    return { ok: true, exists: queryPanel(paths, (db) => hasSite(db, domain)) };
  } catch {
    return { ok: false, exists: false };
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

export function commandCombinedOutput(command: string, args: string[]): string {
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

export function runDiagnostic(command: string, args: string[]): boolean {
  const result = runCommand(command, args);
  forwardCommandOutput(result);
  return result.ok;
}

export function listInstanceDirs(baseDir: string): string[] {
  try {
    return readdirSync(baseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export function secretKey(file: string): string {
  const content = isRegularFile(file) ? readFileNoFollow(file) : null;
  if (content === null) failAction(`missing encryption key file: ${file}; restore the original key before starting`);
  const key = content.split(/\r?\n/)
    .find((line) => line.startsWith("INSTATIC_SECRET_KEY="))?.slice("INSTATIC_SECRET_KEY=".length) ?? "";
  if (!key.trim()) failAction(`${file} has no INSTATIC_SECRET_KEY; refusing to generate a new one over existing data`);
  return key;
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
export interface BoundDirs {
  data: string;
  uploads: string;
}

export function inodeOf(stat: { dev: bigint; ino: bigint }): string {
  return `${stat.dev}:${stat.ino}`;
}

/** Through open descriptors: the site user owns the directories above uploads and could swap any of them for a link. */
export function enforceOwnership(storage: SnapshotSources, owner: string): BoundDirs {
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
export function privateStage(dir: string, prefix: string): string {
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.uid !== process.geteuid!()) failAction(`refusing ${dir}: it is not root's own directory`);
  if (parent.mode & 0o022) chmodSync(dir, 0o750);
  const stage = mkdtempSync(join(dir, prefix));
  chmodSync(stage, 0o700);
  return stage;
}

/** Runs `body` with `content` in a file only root can reach, which is gone when it returns. */
export function withPrivateFile<T>(dir: string, content: string, body: (file: string) => T): T {
  const stage = privateStage(dir, ".run-env-");
  try {
    const file = join(stage, "env");
    writeFileSync(file, content, { mode: 0o600, flag: "wx" });
    return body(file);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export interface SnapshotSources {
  dataDir: string;
  uploadsDir: string;
  envFile: string;
  metaFile?: string;
  includeUploads?: boolean;
}

/** What runs a site: its own systemd unit, or a Docker container an earlier release made. */
export type Runtime = "systemd" | "docker";

export function runtimeOf(domain: string, paths: InstaticActionPaths): Runtime {
  return readMeta("runtime", join(instanceDir(domain, paths), "meta.json")) === "systemd" ? "systemd" : "docker";
}

/** The domains with an instance record. */
export function instanceDomains(paths: InstaticActionPaths, runtime?: Runtime): string[] {
  return listInstanceDirs(paths.dataBaseDir).filter((domain) =>
    isRegularFile(join(paths.dataBaseDir, domain, "meta.json")) && (!runtime || runtimeOf(domain, paths) === runtime));
}

const runtimeLock = (paths: InstaticActionPaths) => join(paths.lockDir, "instatic-runtime.lock");

/**
 * Runs what can take a site off Docker or make one without it. An update to a
 * release that knows no such site keeps this from starting until it is over,
 * and from going on in a process that is left of the replaced release. Nor does
 * this start during any other update, which can still go back to such a release;
 * one from 2.5 does not know the lock here. An update's own steps do not wait.
 */
export async function whileSitesMayMove<T>(paths: InstaticActionPaths, body: () => Promise<T>, waitSeconds = 300): Promise<T> {
  const deadline = Date.now() + waitSeconds * 1000;
  while (!process.env[OPERATION_LOCK_ENV] && ["", "update"].includes(runningOperation(paths.lockDir) ?? "none")) {
    if (Date.now() >= deadline) failAction("clp-addons is being updated; nothing was changed, so try again when that has finished");
    await Bun.sleep(100);
  }
  return withFileLock(runtimeLock(paths), Math.max(1, Math.ceil((deadline - Date.now()) / 1000)), "an older clp-addons release is being installed", async () => {
    let program = "";
    try { program = readlinkSync(join(paths.procDir, "self", "exe")); } catch {}
    if (program.endsWith(" (deleted)")) failAction("clp-addons was replaced while this waited; nothing was changed, so try again");
    return body();
  }, { shared: true });
}

/** Keeps every site where it runs until released; null while one is being moved, made or replaced. */
export function holdSites(paths: InstaticActionPaths = pathsFor()): FileLockHandle | null {
  return tryAcquireFileLockSync(runtimeLock(paths));
}

/**
 * The sites that run without Docker, are on their way there, or have a unit
 * left of a rollback that failed, which an older release would start beside the
 * container. Throws when a record cannot be read: what depends on this must not
 * take that for none.
 */
export function movedSites(paths: InstaticActionPaths = pathsFor()): string[] {
  const unlessMissing = <T>(read: () => T, missing: T): T => {
    try { return read(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return missing;
      throw error;
    }
  };
  return unlessMissing(() => readdirSync(paths.dataBaseDir, { withFileTypes: true }), [])
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .filter((domain) => {
      const file = (name: string) => join(paths.dataBaseDir, domain, name);
      const read = (name: string) => unlessMissing(() => readFileSync(file(name), "utf8"), null);
      if (hasOwnUnit(domain, paths.systemdDir) || read("change.json") !== null) return true;
      const meta = read("meta.json");
      try { return meta !== null && (JSON.parse(meta) as { runtime?: unknown }).runtime === "systemd"; }
      catch (error) { throw new Error(`${file("meta.json")}: ${errorMessage(error)}`); }
    })
    .sort();
}

/** Writes a file only root can read into a directory the site user may be able to change. */
export function writePrivateNoFollow(file: string, content: string): void {
  assertSafePath(file);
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
