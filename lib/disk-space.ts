import { runCommand, type CommandResult } from "./command";

export interface DiskNeed {
  /** A directory that exists, on the disk the copy goes to. */
  path: string;
  bytes: number;
}

type Run = (command: string, args: string[]) => CommandResult;

/** What stays free for the database and every other site: 5% of the disk, and never less than this. */
const MIN_FREE_BYTES = 512 * 1024 * 1024;

/** What `path` takes on disk without `skip`, or 0 when it cannot be measured. */
export function diskUse(path: string, skip: string[] = [], run: Run = runCommand): number {
  // du counts a file once, so what it was given first is left out of the last total.
  const totals = run("du", ["-0sB1", "--", ...skip, path]).stdout.split("\0").filter(Boolean);
  const [bytes, measured] = (totals.at(-1) ?? "").split("\t");
  return measured === path ? Number(bytes) || 0 : 0;
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** Why there is no room for `needs`, or "". They are estimates, so it is not promised that they fit. */
export function diskShortage(needs: DiskNeed[], run: Run = runCommand): string {
  const disks = new Map<string, { size: number; free: number; need: number }>();
  for (const { path, bytes } of needs) {
    if (!bytes) continue;
    const row = run("df", ["-B1", "--output=size,avail,target", "--", path]).stdout.trim().split("\n").at(-1) ?? "";
    const [, size, free, target] = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row) ?? [];
    if (!target) continue;
    const disk = disks.get(target) ?? { size: Number(size), free: Number(free), need: 0 };
    disk.need += bytes;
    disks.set(target, disk);
  }
  for (const [target, { size, free, need }] of disks) {
    const keep = Math.max(size * 0.05, MIN_FREE_BYTES);
    if (free - need < keep) {
      return `not enough disk space: it needs about ${gigabytes(need)}, ${target} has ${gigabytes(free)} free, and ${gigabytes(keep)} of that has to stay free`;
    }
  }
  return "";
}
