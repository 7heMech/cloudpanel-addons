import { existsSync, lstatSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { writeFileAtomic } from "./atomic-write";
import { isTrustedFile } from "./trusted-file";

export interface SavedFile {
  path: string;
  text: string;
  mode: number;
  uid: number;
  gid: number;
}

export function snapshotFile(path: string, expectedUid = process.getuid?.() ?? 0): SavedFile | null {
  if (!existsSync(path)) return null;
  const info = lstatSync(path);
  if (!isTrustedFile(info, expectedUid)) throw new Error(`refusing untrusted migration file ${path}`);
  return { path, text: readFileSync(path, "utf8"), mode: info.mode & 0o777, uid: info.uid, gid: info.gid };
}

export function restoreFile(file: SavedFile): void {
  writeFileAtomic(file.path, file.text, { mode: file.mode, owner: { uid: file.uid, gid: file.gid }, createParent: true });
}

export function parseJsonObject(text: string | null | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function createFileRollback(
  expectedUid = process.getuid?.() ?? 0,
  createdDir?: string,
): { keep(path: string): void; undo(): void } {
  const dirExisted = createdDir ? existsSync(createdDir) : true;
  const originals = new Map<string, SavedFile | null>();
  return {
    keep(path: string) {
      if (!originals.has(path)) originals.set(path, snapshotFile(path, expectedUid));
    },
    undo() {
      for (const [path, before] of [...originals].reverse()) {
        if (before) restoreFile(before);
        else rmSync(path, { force: true });
      }
      if (createdDir && !dirExisted && existsSync(createdDir)) {
        try { rmdirSync(createdDir); } catch { /* non-empty */ }
      }
    },
  };
}
