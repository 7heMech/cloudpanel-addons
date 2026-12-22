// Stat-keyed UID/GID lookups from /etc/passwd and /etc/group, so hot paths
// (gateway peer checks and session file reads) avoid re-reading and splitting
// the full account tables on every request while observing any edit at once.
import { readFileSync, statSync } from "node:fs";
import { PANEL_USER } from "./paths";

interface AccountFileCache {
  stamp: string;
  entries: Map<string, readonly [number, number]>;
}

const fileCaches = new Map<string, AccountFileCache>();

function fileStamp(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
}

function readAccountTable(path: string, hasGidField: boolean): Map<string, readonly [number, number]> | null {
  const stamp = fileStamp(path);
  if (stamp === null) {
    fileCaches.delete(path);
    return null;
  }
  const cached = fileCaches.get(path);
  if (cached && cached.stamp === stamp) return cached.entries;
  try {
    const entries = new Map<string, readonly [number, number]>();
    const text = readFileSync(path, "utf8");
    let start = 0;
    while (start < text.length) {
      let end = text.indexOf("\n", start);
      if (end === -1) end = text.length;
      const line = text.slice(start, end);
      start = end + 1;
      if (!line) continue;
      const c1 = line.indexOf(":");
      if (c1 <= 0) continue;
      const c2 = line.indexOf(":", c1 + 1);
      if (c2 < 0) continue;
      const c3 = line.indexOf(":", c2 + 1);
      const idStr = c3 < 0 ? line.slice(c2 + 1) : line.slice(c2 + 1, c3);
      const first = Number.parseInt(idStr, 10);
      if (!Number.isInteger(first) || first < 0) continue;
      let second = -1;
      if (hasGidField && c3 >= 0) {
        const c4 = line.indexOf(":", c3 + 1);
        const gidStr = c4 < 0 ? line.slice(c3 + 1) : line.slice(c3 + 1, c4);
        const parsed = Number.parseInt(gidStr, 10);
        if (Number.isInteger(parsed) && parsed >= 0) second = parsed;
      }
      const name = line.slice(0, c1);
      if (!entries.has(name)) entries.set(name, [first, second]);
    }
    fileCaches.set(path, { stamp, entries });
    return entries;
  } catch {
    return null;
  }
}

export function passwdUid(name: string, path = "/etc/passwd"): number | null {
  const pair = readAccountTable(path, true)?.get(name);
  return pair ? pair[0] : null;
}

export function passwdGid(name: string, path = "/etc/passwd"): number | null {
  const pair = readAccountTable(path, true)?.get(name);
  return pair && pair[1] >= 0 ? pair[1] : null;
}

export function groupGid(name: string, path = "/etc/group"): number | null {
  const pair = readAccountTable(path, false)?.get(name);
  return pair ? pair[0] : null;
}

export function panelUserUid(): number | null {
  return passwdUid(PANEL_USER);
}

/** The panel account's primary group need not have the same ID as its user. */
export function panelUserGid(): number | null {
  return passwdGid(PANEL_USER);
}
