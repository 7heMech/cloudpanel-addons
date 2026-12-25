/**
 * A PHP script CloudPanel's PHP-FPM prepends to one of its pools, as the
 * pool's `auto_prepend_file`, set by a pool file that reopens the pool's
 * section. CloudPanel's updates replace only its app, so both files stay;
 * deleting them is the whole undo. The vhost guard and the File Manager guard
 * are two of these.
 */
import { errorMessage } from "../../lib/errors";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { failAction } from "../../lib/action";
import { requireSuccess, runCommand, type CommandResult } from "../../lib/command";
import { withFileLock, withFileLockSync } from "../../lib/file-lock";
import { PANEL_FPM_UNIT, RECONCILE_SERVICE, ROOT_UID } from "../../lib/paths";
import { writeFileAtomic, writeOrRemove } from "../../lib/atomic-write";
import { present, regularText, trustedText } from "../../lib/trusted-file";
import { waitHealthy } from "./wait-healthy";
import { fastCgiRequest, type FastCgiResponse } from "../../lib/fastcgi";
import { DEFAULT_PANEL_PHP_PATHS } from "./panel-php";
import PANEL_SESSION from "./panel-session.php" with { type: "text" };

export const FPM_DIR = "/home/clp/services/php-fpm/fpm";

export interface PoolGuardPaths {
  script: string;
  pool: string;
  unit: string;
  panelRoot: string;
  /** The pool's own socket, which the probes ask. */
  socket: string;
  /** Held while the panel's FPM is reloaded, so a Panel PHP switch cannot run beside it. */
  lockFile: string;
  rootUid: number;
}

export const POOL_GUARD_PATH_DEFAULTS = {
  unit: PANEL_FPM_UNIT,
  panelRoot: DEFAULT_PANEL_PHP_PATHS.panelRoot,
  lockFile: DEFAULT_PANEL_PHP_PATHS.lockFile,
  rootUid: ROOT_UID,
};

export interface PoolGuardOptions<P extends PoolGuardPaths = PoolGuardPaths> {
  paths?: Partial<P>;
  run?: (command: string, args: string[]) => CommandResult;
  request?: (socket: string, params: Record<string, string>) => Promise<FastCgiResponse>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  healthTimeoutMs?: number;
  /** How long an install waits for a Panel PHP change to finish. */
  lockWaitSeconds?: number;
}

export interface PoolGuardContext<P extends PoolGuardPaths = PoolGuardPaths> {
  paths: P;
  run: (command: string, args: string[]) => CommandResult;
  request: (socket: string, params: Record<string, string>) => Promise<FastCgiResponse>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  healthTimeoutMs: number;
}

export interface PoolGuardStatus {
  active: boolean;
  /** Not in force, but some of it is still on the server. */
  leftover?: true;
  /** The running pool refuses, with a script this release did not write: an earlier release's, until the repair an update starts. */
  outdated?: true;
}

/** What a row says of an `outdated` guard that is on: not a fault, since an update that changes it leaves one for a moment. */
export const OUTDATED_GUARD = "An earlier or edited copy of this guard is in force. clp-addons replaces it at its next repair, right after an update or within 15 minutes.";

interface PoolGuardSpec<P extends PoolGuardPaths> {
  /** As failures name it: "the vhost guard". */
  name: string;
  defaults: P;
  script: string;
  pool: (paths: P) => string;
  /** Why the pool does not answer as it should with the guard, or null. */
  answering: (ctx: PoolGuardContext<P>) => Promise<string | null>;
  /** Whether the running pool refuses what only the guard refuses. */
  refusing: (ctx: PoolGuardContext<P>) => Promise<boolean>;
  /** Pool settings a reload does not apply to a socket FPM keeps: whether they hold, and putting them in place or back. */
  socket?: {
    held: (ctx: PoolGuardContext<P>) => boolean;
    apply: (ctx: PoolGuardContext<P>) => void;
    undo: (ctx: PoolGuardContext<P>) => void;
  };
}

const SESSION_INCLUDE = "require __DIR__ . '/panel-session.php'";

/** The guard as installed: the shared session reader in place of its include, so it is one file. */
function withPanelSession(script: string): string {
  if (!script.includes(SESSION_INCLUDE)) throw new Error("a guard script does not include panel-session.php");
  return script.replace(SESSION_INCLUDE, () => `(static function () {\n${PANEL_SESSION.replace(/^<\?php\n/, "").trimEnd()}\n})()`);
}

/** The file's text when it is root's and only root can write it, else null; a failed read is null too. */
function trusted(path: string, rootUid: number): string | null {
  try {
    return trustedText(path, rootUid);
  } catch {
    return null;
  }
}

export function poolGuard<P extends PoolGuardPaths>(spec: PoolGuardSpec<P>) {
  const script = withPanelSession(spec.script);

  function contextOf(options: PoolGuardOptions<P>): PoolGuardContext<P> {
    return {
      paths: { ...spec.defaults, ...options.paths },
      run: options.run ?? ((command, args) => runCommand(command, args, 30_000)),
      request: options.request ?? ((socket, params) => fastCgiRequest(socket, params)),
      sleep: options.sleep ?? ((ms) => Bun.sleep(ms)),
      now: options.now ?? Date.now,
      healthTimeoutMs: options.healthTimeoutMs ?? 20_000,
    };
  }

  function inPlace(ctx: PoolGuardContext<P>): { script: boolean; pool: boolean } {
    return {
      script: trusted(ctx.paths.script, ctx.paths.rootUid) === script,
      pool: trusted(ctx.paths.pool, ctx.paths.rootUid) === spec.pool(ctx.paths),
    };
  }

  const refuses = async (ctx: PoolGuardContext<P>): Promise<boolean> =>
    inPlace(ctx).pool && (spec.socket?.held(ctx) ?? true) && await spec.refusing(ctx).catch(() => false);

  async function enforced(ctx: PoolGuardContext<P>): Promise<boolean> {
    return inPlace(ctx).script && await refuses(ctx);
  }

  /** The binary and arguments the panel's FPM runs with, from systemd's merged view of its unit. */
  function fpmCommand(ctx: PoolGuardContext<P>): string[] {
    const shown = ctx.run("systemctl", ["show", "-p", "ExecStart", "--value", ctx.paths.unit]);
    const argv = /argv\[\]=([^;]+);/.exec(shown.stdout)?.[1]?.trim().split(/\s+/);
    if (!shown.ok || !argv?.[0] || !/\/php-fpm[0-9]+\.[0-9]+$/.test(argv[0])) {
      failAction(`${ctx.paths.unit} is not the CloudPanel PHP-FPM unit this addon knows`);
    }
    return argv;
  }

  function testAndReload(ctx: PoolGuardContext<P>): void {
    const [binary, ...args] = fpmCommand(ctx);
    requireSuccess(ctx.run(binary!, ["-t", ...args]), "the panel's PHP-FPM rejected its config");
    requireSuccess(ctx.run("systemctl", ["reload", ctx.paths.unit]), `reloading ${ctx.paths.unit} failed`);
  }

  /** Why the pool is not serving with the guard yet, or null once it is. */
  async function unhealthy(ctx: PoolGuardContext<P>): Promise<string | null> {
    try {
      const problem = await spec.answering(ctx);
      if (problem) return problem;
      return await spec.refusing(ctx) ? null : "the panel's PHP-FPM is not running the guard";
    } catch (error) {
      return errorMessage(error);
    }
  }

  return {
    script,

    /** Both files are in place as this release writes them, and the running pool refuses as they say. */
    async status(options: PoolGuardOptions<P> = {}): Promise<PoolGuardStatus> {
      const ctx = contextOf(options);
      if (await enforced(ctx)) return { active: true };
      const outdated = !inPlace(ctx).script && trusted(ctx.paths.script, ctx.paths.rootUid) !== null && await refuses(ctx);
      return { active: false, ...(outdated && { outdated }), ...((present(ctx.paths.pool) || present(ctx.paths.script)) && { leftover: true as const }) };
    },

    /**
     * Files already in place are left alone only while the running pool
     * enforces them, so an install that was interrupted before its reload, or
     * a script OPcache still holds an older copy of, is reloaded. Returns
     * whether it changed anything.
     */
    async install(options: PoolGuardOptions<P> = {}): Promise<boolean> {
      const ctx = contextOf(options);
      return withFileLock(ctx.paths.lockFile, options.lockWaitSeconds ?? 90, "a panel PHP change is still running", async () => {
        if (await enforced(ctx)) return false;
        if (!present(dirname(ctx.paths.pool))) failAction(`${dirname(ctx.paths.pool)} is missing, so CloudPanel's PHP-FPM is not the one this addon knows`);
        // A pool file of ours that CloudPanel's update chowned may be what the
        // running FPM loaded, so a failure puts it back; anything else is not ours to keep.
        const pool = spec.pool(ctx.paths);
        const beforePool = regularText(ctx.paths.pool) === pool ? pool : null;
        const beforeScript = beforePool === null ? null : regularText(ctx.paths.script);
        try {
          writeFileAtomic(ctx.paths.script, script, { mode: 0o644 });
          writeFileAtomic(ctx.paths.pool, pool, { mode: 0o644 });
          testAndReload(ctx);
          spec.socket?.apply(ctx);
          const problem = await waitHealthy(() => unhealthy(ctx), {
            now: ctx.now, sleep: ctx.sleep, timeoutMs: ctx.healthTimeoutMs, intervalMs: 500,
          });
          if (problem) failAction(`the panel did not come back with ${spec.name}: ${problem}`);
        } catch (error) {
          writeOrRemove(ctx.paths.pool, beforePool, { mode: 0o644 });
          writeOrRemove(ctx.paths.script, beforeScript, { mode: 0o644 });
          const undone = beforePool === null ? "it was removed again" : "the previous files were put back";
          const reloaded = ctx.run("systemctl", ["reload", ctx.paths.unit]).ok;
          if (beforePool === null) {
            try { spec.socket?.undo(ctx); } catch { /* the socket goes back to CloudPanel's at FPM's next restart */ }
          }
          failAction(`${errorMessage(error)}; ${reloaded ? undone : `${undone}, but ${ctx.paths.unit} did not reload`}`);
        }
        return true;
      });
    },

    /** Enabling is synchronous and cannot wait for the panel to answer, so repair installs it. */
    queue(options: PoolGuardOptions<P> = {}): void {
      contextOf(options).run("systemctl", ["start", "--no-block", RECONCILE_SERVICE]);
    },

    /** Synchronous, for disabling the addon; taking the guard away cannot stop the panel answering. */
    remove(options: PoolGuardOptions<P> = {}): boolean {
      const ctx = contextOf(options);
      if (!present(ctx.paths.pool) && !present(ctx.paths.script)) return false;
      return withFileLockSync(ctx.paths.lockFile, 90, "a panel PHP change is still running", () => {
        // The running FPM may still prepend the script after its pool file has
        // gone, so it reloads before the script goes, whichever file was left.
        const pool = regularText(ctx.paths.pool);
        rmSync(ctx.paths.pool, { force: true });
        try {
          testAndReload(ctx);
        } catch (error) {
          if (pool !== null) writeFileAtomic(ctx.paths.pool, pool, { mode: 0o644 });
          throw error;
        }
        rmSync(ctx.paths.script, { force: true });
        spec.socket?.undo(ctx);
        return true;
      });
    },
  };
}
