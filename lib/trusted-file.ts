// Files root reads and acts on. A file another account could have written is
// one that account controls, so root trusts only a regular file whose owner is
// the expected one and whose mode lets nobody else write it.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { dirname } from "node:path";

const NO_OTHERS_WRITE = 0o022;
export const OWNER_ONLY = 0o077;

export type TrustedJsonRead =
  | { kind: "missing" }
  | { kind: "ok"; value: unknown }
  | { kind: "untrusted"; message: string; directory?: boolean }
  | { kind: "error"; error: unknown; stage: "dir" | "open" };

const parsed = new Map<string, { stamp: string; value: unknown }>();
/** File times tick every few milliseconds, so a file younger than this could change again under the same stamp. */
const SETTLED_MS = 1_000;

/**
 * `readTrustedJsonFile` for a file asked for on every request: owner, mode and
 * links are checked each time, and the text is read again only once the file
 * changed. The value is shared, so callers must not change it.
 */
export function readTrustedJsonFileKept(file: string, rootUid: number): TrustedJsonRead {
  return readTrustedJsonFile(file, rootUid, NO_OTHERS_WRITE, (info, read) => {
    const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const kept = parsed.get(file);
    if (kept?.stamp === stamp) return kept.value;
    const value = read();
    if (Date.now() - info.ctimeMs > SETTLED_MS) parsed.set(file, { stamp, value });
    else parsed.delete(file);
    return value;
  });
}

/**
 * Checks a root-owned JSON file and its parent directory through one O_NOFOLLOW
 * descriptor. Only ENOENT reports "missing"; symlinks, untrusted owner/mode, or
 * invalid JSON report "untrusted" so callers fail closed.
 */
export function readTrustedJsonFile(
  file: string,
  rootUid: number,
  forbidden = NO_OTHERS_WRITE,
  through: (info: Stats, read: () => unknown) => unknown = (_info, read) => read(),
): TrustedJsonRead {
  const dir = dirname(file);
  let dirInfo: Stats;
  try {
    dirInfo = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "missing" };
    return { kind: "error", error, stage: "dir" };
  }
  if (!isTrustedDirectory(dirInfo, rootUid, forbidden)) {
    return { kind: "untrusted", message: `${dir} is not a directory only root can write`, directory: true };
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    // O_NOFOLLOW refuses a link with ELOOP.
    if (code === "ELOOP") return { kind: "untrusted", message: `${file} is not a trusted regular file` };
    return { kind: "error", error, stage: "open" };
  }
  try {
    const info = fstatSync(fd);
    if (!isTrustedFile(info, rootUid, forbidden)) {
      return { kind: "untrusted", message: `${file} is not a trusted regular file` };
    }
    try {
      return { kind: "ok", value: through(info, () => JSON.parse(readFileSync(fd, "utf8"))) };
    } catch {
      return { kind: "untrusted", message: `${file} is not valid JSON` };
    }
  } finally {
    closeSync(fd);
  }
}

/** Given lstat's view, or fstat's of a descriptor opened with O_NOFOLLOW, a symlink never passes. */
export function isTrustedFile(info: Stats, uid: number, forbidden = NO_OTHERS_WRITE): boolean {
  return info.isFile() && info.uid === uid && (info.mode & forbidden) === 0;
}

export function isTrustedDirectory(info: Stats, uid: number, forbidden = NO_OTHERS_WRITE): boolean {
  return info.isDirectory() && info.uid === uid && (info.mode & forbidden) === 0;
}

export function trustedText(path: string, uid: number, forbidden = NO_OTHERS_WRITE): string | null {
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch {
    return null;
  }
  return isTrustedFile(info, uid, forbidden) ? readFileSync(path, "utf8") : null;
}

/** A regular file's text whoever owns it; null for anything else or on any error. */
export function regularText(path: string): string | null {
  try {
    return lstatSync(path).isFile() ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

/** Whether anything is at `path`, a dangling symlink included. */
export function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
