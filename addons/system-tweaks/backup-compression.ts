/**
 * CloudPanel's Remote Backup command makes an uncompressed tar, uploads it,
 * then deletes it. Change that one call so its filename and compressor move
 * together in the same PHP class. An already running backup keeps its class;
 * the next invocation sees the change. Database dumps and other tar users
 * keep CloudPanel's implementation.
 *
 * It goes by what CloudPanel's code does (`panel-code.ts`), not by its version
 * or bytes, which differ on every distro. The replacement is reversible without
 * a saved copy: removing our exact block must leave the checked code before we
 * write anything.
 */
import { errorMessage } from "../../lib/errors";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand, type CommandResult } from "../../lib/command";
import { writeFileAtomic } from "../../lib/atomic-write";
import { failAction } from "../../lib/action";
import { panelCodeFingerprint } from "./panel-code";
import { tweak } from "./tweak";

export interface BackupCompressionSettings { enabled: boolean; level: number; threads: number }
export const DEFAULT_BACKUP_COMPRESSION: BackupCompressionSettings = { enabled: false, level: 3, threads: 1 };
/** Past this, one thread is slow enough for a large site to meet CloudPanel's six-hour limit. */
export const MAX_BACKUP_LEVEL = 12;
export const BACKUP_COMPRESSION_ERROR = `enabled must be true or false, level an integer from 1 to ${MAX_BACKUP_LEVEL}, and threads an integer from 1 to 8`;

export function validBackupCompression(value: unknown): value is BackupCompressionSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const setting = value as BackupCompressionSettings;
  return Object.keys(value).every((key) => ["enabled", "level", "threads"].includes(key))
    && typeof setting.enabled === "boolean"
    && Number.isInteger(setting.level) && setting.level >= 1 && setting.level <= MAX_BACKUP_LEVEL
    && Number.isInteger(setting.threads) && setting.threads >= 1 && setting.threads <= 8;
}

export const DEFAULT_BACKUP_COMPRESSION_PATHS = {
  remoteCommand: "/home/clp/htdocs/app/files/src/Command/RemoteBackupCreateCommand.php",
  tarCreator: "/home/clp/htdocs/app/files/src/Backup/TarCreator.php",
  tarCommand: "/home/clp/htdocs/app/files/src/System/Command/TarCreateCommand.php",
  command: "/home/clp/htdocs/app/files/src/System/Command.php",
  commandExecutor: "/home/clp/htdocs/app/files/src/System/CommandExecutor.php",
  process: "/home/clp/htdocs/app/files/src/System/Process.php",
};

/** What the code this was checked against does, by file: the backup command, the call the block below stands in for, then what that block runs. */
const CHECKED_CODE: Record<keyof typeof DEFAULT_BACKUP_COMPRESSION_PATHS, string> = {
  remoteCommand: "0398d65259cf2cdbde1a5d94e2acbcc9fd5a61a25d40db3b3c75516d71a6440b",
  tarCreator: "2b6ac4b8a969e26d368e5c8948a23bb0cebebfc8f96c0f1d83d7e7749a72aa9a",
  tarCommand: "e1caac7d1f5cc55f89edc7e2ae36647ad25b3b1dbba90144ea0047bc7025504c",
  command: "3b4563d6a0ab80450f515a1b8fdf0bf245f20ffc18d8d99e565d24af402ac20d",
  commandExecutor: "e820b1b8909d2f97ed23563e4920038cf3c966f77cc47f5daa0dbcfab1c1800c",
  process: "5cc2b23226c63c418820cb9b84d1de05e107e9c99831d2d7a0bb6b202218b4eb",
};
const ORIGINAL_CALL = "$tarCreator->create($sources, $destinationFile, $excludes);";
const MARKER = "/* clp-addons:backup-zstd:";

export interface BackupCompressionOptions {
  paths?: Partial<typeof DEFAULT_BACKUP_COMPRESSION_PATHS>;
  run?: (command: string, args: string[]) => CommandResult;
  /** Fixture fingerprints; production uses CloudPanel's. */
  checkedCode?: typeof CHECKED_CODE;
}

export interface BackupCompressionStatus extends BackupCompressionSettings {
  active: boolean;
  supported: boolean;
  installed: boolean;
  problem: string;
  /** The compressed command is in place, though not as the settings ask. */
  leftover?: true;
}

function context(options: BackupCompressionOptions) {
  return {
    paths: { ...DEFAULT_BACKUP_COMPRESSION_PATHS, ...options.paths },
    run: options.run ?? ((command: string, args: string[]) => runCommand(command, args, 5_000)),
    checked: options.checkedCode ?? CHECKED_CODE,
  };
}

/** Whether the file still does what was checked. One this cannot read counts as changed. */
function unchanged(source: string, fingerprint: string): boolean {
  try { return panelCodeFingerprint(source) === fingerprint; }
  catch { return false; }
}

/**
 * Fixed PHP and bounded integers only; no user-supplied shell options. A
 * 128 MiB window finds files repeated across the site; plain `zstd -d` reads
 * it. `long: false` is the block 2.0.0-rc.8 wrote, recognized so it upgrades.
 */
export function backupCompressionBlock(settings: BackupCompressionSettings, long = true): string {
  if (!validBackupCompression(settings)) throw new Error(BACKUP_COMPRESSION_ERROR);
  return `${MARKER}${settings.level}:${settings.threads} */
$destinationFile .= '.zst';
$clpAddonsTar = new \\App\\System\\Command\\TarCreateCommand();
$clpAddonsTar->setSources($sources);
$clpAddonsTar->setDestinationFile($destinationFile);
$clpAddonsTar->setExcludes($excludes);
$clpAddonsTar->addFlag('--use-compress-program', '/usr/bin/zstd -${settings.level} -T${settings.threads}${long ? " --long=27" : ""}');
(new \\App\\System\\CommandExecutor())->execute($clpAddonsTar, 21600);
/* clp-addons:backup-zstd:end */`;
}

function readSource(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1_000_000) throw new Error(`${path} is not a regular CloudPanel source file`);
  return { text: readFileSync(path, "utf8"), stat };
}

function inspect(options: BackupCompressionOptions) {
  const ctx = context(options);
  const source = readSource(ctx.paths.remoteCommand);
  let original = source.text;
  let applied: BackupCompressionSettings | null = null;
  if (original.includes(MARKER)) {
    const edited = new Error("the remote backup compression block was edited; the file is left in place");
    const found = /\/\* clp-addons:backup-zstd:(\d+):(\d+) \*\//.exec(original);
    const settings = { enabled: true, level: Number(found?.[1]), threads: Number(found?.[2]) };
    if (!validBackupCompression(settings)) throw edited;
    const long = [true, false].find((withLong) => original.split(backupCompressionBlock(settings, withLong)).length === 2);
    if (long === undefined) throw edited;
    applied = settings;
    original = original.replace(backupCompressionBlock(settings, long), ORIGINAL_CALL);
  }
  if (original.split(ORIGINAL_CALL).length !== 2 || !unchanged(original, ctx.checked.remoteCommand)) {
    throw new Error("CloudPanel's remote backup code is not what this tweak was checked against; the file is left in place");
  }
  return { ...ctx, source, original, applied };
}

function supportProblem(ctx: ReturnType<typeof inspect>): string {
  const helpers = ["tarCreator", "tarCommand", "command", "commandExecutor", "process"] as const;
  return helpers.every((name) => unchanged(readSource(ctx.paths[name]).text, ctx.checked[name]))
    ? "" : "CloudPanel's code for running tar has changed; compression is paused";
}

function replaceSource(ctx: ReturnType<typeof inspect>, next: string): void {
  // Do not replace a panel update or an operator's edit made during the check.
  if (readSource(ctx.paths.remoteCommand).text !== ctx.source.text) throw new Error("CloudPanel's backup command changed while checking it; retry after the panel update finishes");
  const { uid, gid, mode } = ctx.source.stat;
  writeFileAtomic(ctx.paths.remoteCommand, next, { mode: mode & 0o777, owner: { uid, gid } });
}

export function backupCompressionStatus(settings: BackupCompressionSettings, options: BackupCompressionOptions = {}): BackupCompressionStatus {
  const installed = context(options).run("/usr/bin/zstd", ["--version"]).ok;
  try {
    const ctx = inspect(options);
    const problem = supportProblem(ctx);
    const active = !!ctx.applied && !problem && installed && ctx.applied.level === settings.level && ctx.applied.threads === settings.threads;
    return {
      ...settings, installed, supported: !problem, active,
      ...(ctx.applied && !active && { leftover: true as const }),
      problem: problem || (installed ? "" : "Install zstd on the server to enable compression"),
    };
  } catch (error) {
    return { ...settings, installed, active: false, supported: false, problem: errorMessage(error) };
  }
}

/** Returns whether the source changed. Off is a no-op on an untouched or absent panel. */
export function reconcileBackupCompression(settings: BackupCompressionSettings, options: BackupCompressionOptions = {}): boolean {
  if (!validBackupCompression(settings)) throw new Error(BACKUP_COMPRESSION_ERROR);
  const paths = context(options).paths;
  if (!settings.enabled) {
    let source: string;
    try { source = readSource(paths.remoteCommand).text; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    if (!source.includes(MARKER)) return false;
  }
  const ctx = inspect(options);
  let next = ctx.original;
  if (settings.enabled) {
    let problem: string;
    try {
      problem = supportProblem(ctx) || (ctx.run("/usr/bin/zstd", ["--version"]).ok ? "" : "Install zstd on the server to enable compression");
    } catch (error) { problem = errorMessage(error); }
    if (problem) {
      // A dependency changed while our known block was still installed. Give
      // backups their original command back, retaining the saved preference.
      if (ctx.applied) replaceSource(ctx, ctx.original);
      throw new Error(problem);
    }
    next = ctx.original.replace(ORIGINAL_CALL, backupCompressionBlock(settings));
  }
  if (next === ctx.source.text) return false;
  if (settings.enabled) {
    const dir = mkdtempSync(join(tmpdir(), "clp-backup-php-"));
    try {
      const file = join(dir, "RemoteBackupCreateCommand.php");
      writeFileSync(file, next, { mode: 0o600 });
      if (!ctx.run("/usr/bin/php8.1", ["-n", "-l", file]).ok) throw new Error("the compressed backup command failed PHP's syntax check; the file is left in place");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  replaceSource(ctx, next);
  return true;
}

type Options = { backupCompression?: BackupCompressionOptions };

/** Zstandard for CloudPanel's remote backups; the page has its own card for it. */
export const BACKUP_COMPRESSION_TWEAK = tweak<{ backupCompression: BackupCompressionSettings }, Options, { backupCompression: BackupCompressionStatus }>()({
  defaults: { backupCompression: { ...DEFAULT_BACKUP_COMPRESSION } },
  read(stored, settings) {
    if (validBackupCompression(stored.backupCompression)) settings.backupCompression = { ...stored.backupCompression };
  },
  state: ({ options, settings }) => ({ backupCompression: backupCompressionStatus(settings.backupCompression, options.backupCompression) }),
  verbs: {
    async "set-backup-compression"(ctx) {
      const body = await ctx.body();
      if (!validBackupCompression(body)) failAction(BACKUP_COMPRESSION_ERROR);
      await ctx.locked(({ options, settings, save }) => {
        save({ backupCompression: { ...body } });
        try { reconcileBackupCompression(body, options.backupCompression); }
        catch (error) { save({ backupCompression: settings.backupCompression }); throw error; }
      });
      return ctx.state();
    },
  },
  repair: {
    // Also the fast repair's, after a CloudPanel update replaces the backup command.
    command: {
      label: "remote backup compression",
      locked: true,
      run: ({ options, settings }) =>
        reconcileBackupCompression(settings.backupCompression, options.backupCompression) ? "remote backup compression reconciled" : null,
    },
  },
  withdraw: {
    // It refuses an edited backup command.
    run: ({ options, settings }) => { reconcileBackupCompression({ ...settings.backupCompression, enabled: false }, options.backupCompression); },
  },
  restore: {
    // It refuses backup code it does not recognize; activation must still finish.
    run: ({ options, settings }) => { reconcileBackupCompression(settings.backupCompression, options.backupCompression); },
    warning: (error) => `remote backup compression waits for the next repair: ${error}`,
  },
});
