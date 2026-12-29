import { runCommand, type CommandResult } from "./command";
import { roomShortage, type SiteRoom, siteRoom } from "./site-room";

export interface DiskNeed {
  /** A directory that exists, on the disk the copy goes to. */
  path: string;
  bytes: number;
  /** The site's user it is written as, whose storage can be limited. */
  user?: string;
}

type Run = (command: string, args: string[]) => CommandResult;

/** What stays free for the database and every other site: 5% of the disk, and never less than this. */
const MIN_FREE_BYTES = 512 * 1024 * 1024;

/** What `path` takes on disk without `skip`, or 0 when it cannot be measured. */
export function diskUse(path: string, skip: string[] = [], run: Run = runCommand): number {
  // du counts a file once, so what it was given first is left out of the last total.
  // The final `/.` measures a folder that is a link, as the copy follows it too.
  const root = `${path}/.`;
  const totals = run("du", ["-0sB1", "--", ...skip, root]).stdout.split("\0").filter(Boolean);
  const [bytes, measured] = (totals.at(-1) ?? "").split("\t");
  return measured === root ? Number(bytes) || 0 : 0;
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** Why there is no room for `needs`, or "". They are estimates, so it is not promised that they fit. */
export function diskShortage(needs: DiskNeed[], run: Run = runCommand, room: SiteRoom = siteRoom): string {
  const disks = new Map<string, { target: string; size: number; free: number; need: number }>();
  for (const { path, bytes } of needs) {
    if (!bytes) continue;
    const row = run("df", ["-B1", "--output=size,avail,source,target", "--", path]).stdout.trim().split("\n").at(-1) ?? "";
    // Below zero once root has used the part an ext4 disk keeps for it.
    const [, size, free, source, target] = /^\s*(\d+)\s+(-?\d+)\s+(\S+)\s+(.+)$/.exec(row) ?? [];
    if (!source || !target) continue;
    // One device can be mounted in several places.
    const key = source.startsWith("/") ? source : target;
    const disk = disks.get(key) ?? { target, size: Number(size), free: Math.max(0, Number(free)), need: 0 };
    disk.need += bytes;
    disks.set(key, disk);
  }
  for (const { target, size, free, need } of disks.values()) {
    const keep = Math.max(size * 0.05, MIN_FREE_BYTES);
    if (free - need < keep) {
      return `not enough disk space: it needs about ${gigabytes(need)}, ${target} has ${gigabytes(free)} free, and ${gigabytes(keep)} of that has to stay free`;
    }
  }
  return needs.map(({ bytes, user }) => user ? roomShortage(user, bytes, room) : "").find(Boolean) ?? "";
}
