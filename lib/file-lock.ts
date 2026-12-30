import { dlopen, FFIType } from "bun:ffi";
import { randomBytes } from "node:crypto";
import {
  closeSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeSync, constants as fsConstants,
  type Stats,
} from "node:fs";
import { dirname } from "node:path";
import { failAction } from "./action";
import { errorMessage } from "./errors";

type FlockLib = ReturnType<typeof loadFlockLib>;

function loadFlockLib() {
  return dlopen("libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
}

let libcLoaded = false;
let libcCache: FlockLib | null = null;
let libcError: string | null = null;

function flockLib(): FlockLib | null {
  if (!libcLoaded) {
    libcLoaded = true;
    if (process.platform === "linux") {
      try {
        libcCache = loadFlockLib();
      } catch (error) {
        libcCache = null;
        libcError = errorMessage(error);
      }
    } else {
      libcError = `unsupported platform ${process.platform}`;
    }
  }
  return libcCache;
}

function requireFlockLib(): FlockLib {
  const libc = flockLib();
  if (!libc) failAction(`flock is unavailable (${libcError ?? "unknown error"}); refusing to run a privileged action`);
  return libc;
}

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

export interface FileLockHandle {
  release(): void;
}

type LockTimeoutMessage = string | ((holder: string | null) => string);

interface FileLockOptions {
  /** Kept in the lock file while the lock is held, for a waiter to read. */
  note?: string;
  /** Held beside others that share it, never beside one that does not. */
  shared?: boolean;
}

function lstatOrNull(path: string): Stats | null {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function onlyThisUserWrites(stat: Stats): boolean {
  return stat.uid === (process.geteuid?.() ?? 0) && !(stat.mode & 0o022);
}

/**
 * Makes `dir` a directory only this process's user can change. The lock
 * directory sits in /run/lock, which every user can write, so after a reboot
 * anyone could create it first and fill it with links for root to follow. One
 * this user does not own, or others can write, is moved aside and made again.
 */
export function ensureLockDir(dir: string): void {
  const trusted = (stat: Stats | null) => stat && stat.isDirectory() && onlyThisUserWrites(stat);
  let stat = lstatOrNull(dir);
  if (trusted(stat)) return;
  if (stat) renameSync(dir, `${dir}.untrusted-${randomBytes(6).toString("hex")}`);
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") mkdirSync(dir, { recursive: true, mode: 0o700 });
    else if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  stat = lstatOrNull(dir);
  if (!trusted(stat)) failAction(`refusing to use ${dir}: it is not a directory only this user can write`);
}

// O_RDWR|O_CREAT rather than "w": truncating on open would erase the note the
// holder wrote. O_NOFOLLOW, since root truncates and writes the file.
function openLockFile(path: string): number {
  ensureLockDir(dirname(path));
  return openSync(path, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
}

function lockHolder(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim() || null;
  } catch {
    return null;
  }
}

function lockTimeout(message: LockTimeoutMessage, path: string): never {
  failAction(typeof message === "string" ? message : message(lockHolder(path)));
}

function lockHandle(fd: number, state: { locked: boolean }, libc: FlockLib): FileLockHandle {
  return {
    release: () => {
      if (!state.locked) return;
      state.locked = false;
      try {
        ftruncateSync(fd, 0);
      } finally {
        try { libc.symbols.flock(fd, LOCK_UN); } finally { closeSync(fd); }
      }
    },
  };
}

function claimLock(fd: number, libc: FlockLib, options: FileLockOptions): FileLockHandle {
  const state = { locked: true };
  try {
    ftruncateSync(fd, 0);
    if (options.note) writeSync(fd, options.note, 0);
  } catch (error) {
    libc.symbols.flock(fd, LOCK_UN);
    closeSync(fd);
    throw error;
  }
  return lockHandle(fd, state, libc);
}

/** Attempts to acquire the exclusive lock immediately without waiting; returns null if already held. */
export function tryAcquireFileLockSync(
  path: string,
  options: FileLockOptions = {},
): FileLockHandle | null {
  const libc = requireFlockLib();
  const fd = openLockFile(path);
  if (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    return null;
  }
  return claimLock(fd, libc, options);
}

/**
 * Reports whether someone holds the lock, without creating its file. Never
 * throws: a lock file or directory {@link openLockFile} would not have made or
 * used, such as one planted in /run/lock after a reboot, counts as free.
 */
export function isFileLockHeldSync(path: string): boolean {
  const libc = flockLib();
  if (!libc) return false;
  let fd: number | null = null;
  try {
    const dir = lstatSync(dirname(path));
    if (!dir.isDirectory() || !onlyThisUserWrites(dir)) return false;
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile() || !onlyThisUserWrites(file)) return false;
    // Shared, so two probes at once never take each other for the holder.
    if (libc.symbols.flock(fd, LOCK_SH | LOCK_NB) !== 0) return true;
    libc.symbols.flock(fd, LOCK_UN);
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export async function acquireFileLock(
  path: string,
  timeoutSeconds: number,
  onTimeout: LockTimeoutMessage,
  options: FileLockOptions = {},
): Promise<FileLockHandle> {
  const libc = requireFlockLib();
  const fd = openLockFile(path);
  const deadline = Date.now() + timeoutSeconds * 1000;
  try {
    while (libc.symbols.flock(fd, (options.shared ? LOCK_SH : LOCK_EX) | LOCK_NB) !== 0) {
      if (Date.now() >= deadline) lockTimeout(onTimeout, path);
      await Bun.sleep(100);
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return claimLock(fd, libc, options);
}

export function acquireFileLockSync(
  path: string,
  timeoutSeconds: number,
  onTimeout: LockTimeoutMessage,
  options: FileLockOptions = {},
): FileLockHandle {
  const libc = requireFlockLib();
  const fd = openLockFile(path);
  const deadline = Date.now() + timeoutSeconds * 1000;
  try {
    while (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
      if (Date.now() >= deadline) lockTimeout(onTimeout, path);
      Bun.sleepSync(100);
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return claimLock(fd, libc, options);
}

export async function withFileLock<T>(
  path: string,
  timeoutSeconds: number,
  onTimeout: LockTimeoutMessage,
  body: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const lock = await acquireFileLock(path, timeoutSeconds, onTimeout, options);
  try {
    return await body();
  } finally {
    lock.release();
  }
}

export function withFileLockSync<T>(
  path: string,
  timeoutSeconds: number,
  onTimeout: LockTimeoutMessage,
  body: () => T,
  options: FileLockOptions = {},
): T {
  const lock = acquireFileLockSync(path, timeoutSeconds, onTimeout, options);
  try {
    return body();
  } finally {
    lock.release();
  }
}
