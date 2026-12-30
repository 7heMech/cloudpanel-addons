import { join } from "node:path";
import { ActionFailure } from "./action";
import { readFileSync } from "node:fs";
import { acquireFileLock, acquireFileLockSync, isFileLockHeldSync, type FileLockHandle } from "./file-lock";
import { LOCK_DIR } from "./paths";
import { Fatal } from "./log";

// Enabling, disabling, repairing, updating and uninstalling all rewrite the
// config files, the units, the Twig templates and the Nginx fragments, none of
// it atomically across the set, and the panel, a root shell, the anchor path
// unit and the reconcile timer all start them. Each takes this one lock from
// beginning to end.

/** Generous: an enable that installs Postfix runs for minutes. */
const OPERATION_TIMEOUT_SECONDS = 900;

/**
 * Marks a re-exec as running inside its parent's lock.
 *
 * `clp-addons update` replaces the binary and then re-runs itself as the
 * installed copy. That child is the same operation, but it is a different
 * process, so flock would have it wait for its own parent.
 */
export const OPERATION_LOCK_ENV = "CLP_ADDONS_IN_OPERATION";

let held: string | null = process.env[OPERATION_LOCK_ENV] || null;

interface OperationLockOptions {
  timeoutSeconds?: number;
  lockDir?: string;
}

export function operationLockEnv(): NodeJS.ProcessEnv {
  return { ...process.env, [OPERATION_LOCK_ENV]: held ?? "1" };
}

function lockPath(lockDir: string): string {
  return join(lockDir, "operation.lock");
}

function note(operation: string): string {
  return `${operation}\n${new Date().toISOString()}\n`;
}

function busy(holder: string | null): string {
  const [operation, startedAt] = (holder ?? "").split("\n");
  if (!operation) return "another clp-addons operation is running; try again when it has finished";
  const since = startedAt ? `since ${startedAt}` : "already";
  return `clp-addons ${operation} has been running ${since}; try again when it has finished`;
}

/**
 * What holds the lock now: "" while its holder has not said so yet, null when
 * nothing does. What a holder that died left in the file says nothing.
 */
export function runningOperation(lockDir = LOCK_DIR): string | null {
  const path = lockPath(lockDir);
  if (!isFileLockHeldSync(path)) return null;
  try { return readFileSync(path, "utf8").split("\n")[0]!; } catch { return null; }
}

/** The lock was not to be had, so nothing of the operation has run. */
export class OperationBusy extends Fatal {}

function asFatal(error: unknown): never {
  if (error instanceof ActionFailure) throw new OperationBusy(error.message);
  throw error;
}

export async function withOperationLock<T>(
  operation: string,
  body: () => Promise<T>,
  options: OperationLockOptions = {},
): Promise<T> {
  if (held) return body();
  const path = lockPath(options.lockDir ?? LOCK_DIR);
  const timeout = options.timeoutSeconds ?? OPERATION_TIMEOUT_SECONDS;
  const lock = await acquireFileLock(path, timeout, busy, { note: note(operation) }).catch(asFatal);
  held = operation;
  try {
    return await body();
  } finally {
    held = null;
    lock.release();
  }
}

export function withOperationLockSync<T>(
  operation: string,
  body: () => T,
  options: OperationLockOptions = {},
): T {
  if (held) return body();
  const path = lockPath(options.lockDir ?? LOCK_DIR);
  const timeout = options.timeoutSeconds ?? OPERATION_TIMEOUT_SECONDS;
  let lock: FileLockHandle;
  try {
    lock = acquireFileLockSync(path, timeout, busy, { note: note(operation) });
  } catch (error) {
    asFatal(error);
  }
  held = operation;
  try {
    return body();
  } finally {
    held = null;
    lock.release();
  }
}
