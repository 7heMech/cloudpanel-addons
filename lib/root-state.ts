/**
 * Root-only JSON state, such as DNS's policy and credentials or Firewall's
 * Hetzner token. Each file is written atomically with mode 0600, and one that
 * is not a root-owned regular file of that mode is refused rather than read.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { failAction } from "./action";
import { writeFileAtomic } from "./atomic-write";

const MAX_BYTES = 16 * 1024 * 1024;

function requireTrusted(path: string, uid: number): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_BYTES) {
    failAction(`refusing untrusted state: ${path}`);
  }
}

/** `damaged` answers for a trusted file that is not JSON, which otherwise is an error. */
export function readState<T>(path: string, uid: number, fallback: () => T, damaged: () => T = () => failAction(`state is not valid JSON: ${path}`)): T {
  if (!existsSync(path)) return fallback();
  requireTrusted(path, uid);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return damaged();
  }
}

/** Refuses to replace an untrusted file, but not a trusted one whose JSON is damaged. */
export function writeState(path: string, value: unknown, uid: number): void {
  if (existsSync(path)) requireTrusted(path, uid);
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, createParent: true });
}
