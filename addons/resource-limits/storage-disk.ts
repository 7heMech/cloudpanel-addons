// Switches Linux quotas on for the disk that holds /home, without a reboot and
// without a change to /etc/fstab, and counts what is there already. See
// docs/decisions/resource-limits.md#quotas-without-fstab.
import { existsSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { requireSuccess, type CommandResult } from "../../lib/command";
import { deviceOf, emptyQuotaFile, mountOf, quotaKernel, readMounts, type DiskMount, type QuotaKernel } from "../../lib/quota";

const FILE = "aquota.user";

export interface StorageDiskOptions {
  kernel?: QuotaKernel;
  mounts?: () => DiskMount[];
  home?: string;
  run?: (command: string, args: string[]) => CommandResult;
  /** Test-only: whether this kernel can keep quotas on ext4. */
  module?: () => boolean;
}

export interface StorageDisk {
  /** Where the whole disk is mounted. */
  target: string;
  device: string;
  mounts: DiskMount[];
  state: "off" | "counting" | "on";
}

/** What was done to a disk, kept from before it is done. "limits": the disk always counted, and only the limits were switched on. */
export interface DiskChange { target: string; made: "file" | "limits" | null }

const quotaOption = (option: string) => /^(usrquota|uquota|quota|usrjquota=.+|jqfmt=.+)$/.test(option);

function hasModule(): boolean {
  const base = `/lib/modules/${release()}`;
  return existsSync("/sys/module/quota_v2") || ["", ".xz", ".zst", ".gz"].some((end) => existsSync(`${base}/kernel/fs/quota/quota_v2.ko${end}`));
}

/** The disk storage limits are kept on, or why there can be none. */
export function storageDisk(run: (command: string, args: string[]) => CommandResult, options: StorageDiskOptions = {}, ours: DiskChange | null = null): StorageDisk | { why: string } {
  const kernel = options.kernel ?? quotaKernel;
  if (run("systemd-detect-virt", ["--container", "--quiet"]).ok) return { why: "This server is a container, whose disk belongs to the machine it runs on." };
  const mounts = (options.mounts ?? readMounts)();
  const holds = mountOf(options.home ?? realpathSync("/home"), mounts);
  const mount = holds && (holds.root === "/" ? holds : mounts.find((each) => each.id === holds.id && each.root === "/"));
  if (!mount) return { why: "The disk that holds /home could not be found." };
  if (!["ext4", "ext3", "xfs"].includes(mount.type)) return { why: `They need ext4, or XFS mounted with user quotas. /home is on ${mount.type}.` };
  if (mount.options.includes("ro")) return { why: `${mount.target} is read-only.` };
  const device = deviceOf(mount);
  const disk: StorageDisk = { target: mount.target, device, mounts, state: kernel.state(device) };
  if (disk.state === "on") return disk;
  if (mount.type === "xfs") return { why: `XFS has to be mounted with user quotas, and ${mount.target} is not: that takes uquota in /etc/fstab and a reboot.` };
  if (disk.state === "counting" || ours?.made === "file") return disk;
  if (mount.options.some(quotaOption) && !mount.options.every((option) => !quotaOption(option) || option === "jqfmt=vfsv1")) {
    return { why: `${mount.target} is mounted with quotas that something else set up and that are off.` };
  }
  if (!(options.module ?? hasModule)()) return { why: `This server's kernel has no quotas. On Ubuntu, install linux-modules-extra-${release()}.` };
  if (existsSync(join(mount.target, FILE))) return { why: `${join(mount.target, FILE)} is already there and is not ours.` };
  return disk;
}

/** What switching quotas on will do to this disk, to be saved before `switchOn`. */
export function plannedChange(disk: StorageDisk, ours: DiskChange | null): DiskChange {
  if (ours?.target === disk.target && ours.made) return ours;
  return { target: disk.target, made: disk.state === "on" ? null : disk.state === "counting" ? "limits" : "file" };
}

/**
 * Switches quotas on, with nobody limited yet. `fresh` starts from an empty
 * file, as does one the kernel refuses; the use has to be counted after either.
 * Returns whether what the kernel knows of the use still holds.
 */
export function switchOn(disk: StorageDisk, change: DiskChange, run: (command: string, args: string[]) => CommandResult, fresh: boolean, kernel: QuotaKernel = quotaKernel): boolean {
  if (disk.state === "on") return !fresh;
  const file = join(disk.target, FILE);
  if (change.made === "limits") {
    kernel.on(disk.device, disk.target);
    return true;
  }
  if (change.made === null) throw new Error("quotas were switched off by something else");
  const start = (empty: boolean) => {
    if (empty) {
      removeFile(file, run);
      writeFileSync(file, emptyQuotaFile(), { mode: 0o600, flag: "wx" });
    }
    requireSuccess(run("mount", ["-o", `remount,usrjquota=${FILE},jqfmt=vfsv1`, disk.target]), "quotas could not be switched on");
    kernel.on(disk.device, file);
  };
  const empty = fresh || !existsSync(file);
  try {
    start(empty);
    return !empty;
  } catch (error) {
    if (empty) throw error;
    start(true);
    return false;
  }
}

/** The kernel marks the file immutable while quotas are on, and a crash leaves the mark. */
function removeFile(file: string, run: (command: string, args: string[]) => CommandResult): void {
  if (!existsSync(file)) return;
  run("chattr", ["-i", file]);
  rmSync(file, { force: true });
}

/** Takes back what `switchOn` did. Every step can be repeated. */
export function switchOff(disk: StorageDisk, change: DiskChange, run: (command: string, args: string[]) => CommandResult, kernel: QuotaKernel = quotaKernel): void {
  if (change.made === null) return;
  if (kernel.state(disk.device) === "on") kernel.off(disk.device);
  if (change.made === "limits") return;
  requireSuccess(run("mount", ["-o", "remount,usrjquota=", disk.target]), "the disk's quota option could not be removed");
  removeFile(join(disk.target, FILE), run);
}

// --- Counting --------------------------------------------------------------

export interface Counted { used: number; files: number }
export interface Tree {
  /** What the progress says. */
  name: string;
  roots: string[];
  /** Folders to leave out. */
  skip: string[];
}
type Walk = (tree: Tree, uids: Set<number>) => Promise<Map<number, Counted>>;

/** Walks a tree last in line for the disk and the processor, and adds up what each of `uids` has there. */
export const walkTree: Walk = async (tree, uids) => {
  const total = new Map<number, Counted>();
  const roots = tree.roots.filter((root) => existsSync(root));
  if (!roots.length) return total;
  const skip = tree.skip.flatMap((path) => ["-path", path.replace(/[*?[\]\\]/g, "\\$&"), "-prune", "-o"]);
  const find = ["find", ...roots, "-xdev", ...skip, "-printf", "%U %b %n %i %y\\n"];
  const polite = existsSync("/usr/bin/ionice") ? ["ionice", "-c", "3", "nice", "-n", "19", ...find] : find;
  const child = Bun.spawn(polite, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const linked = new Set<string>();
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of child.stdout) {
    const rows = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = rows.pop()!;
    for (const row of rows) {
      const [uid, blocks, links, inode, type] = row.split(" ");
      const owner = Number(uid);
      if (!uids.has(owner)) continue;
      if (type !== "d" && Number(links) > 1) {
        if (linked.has(inode!)) continue;
        linked.add(inode!);
      }
      const sum = total.get(owner) ?? { used: 0, files: 0 };
      total.set(owner, { used: sum.used + Number(blocks) * 512, files: sum.files + 1 });
    }
  }
  // It also ends with 1 for a file that went away meanwhile, so only one that never ran is a failure.
  if (await child.exited > 1 || child.signalCode) throw new Error(`the files under ${roots[0]} could not be counted`);
  return total;
};

/** So high that a site's own deletes cannot take the kernel's count below 0, where it stops. */
const START: Counted = { used: 2 ** 50, files: 2 ** 40 };
/** A site that changed by more than this while it was counted is counted again. */
const MOVED = 64 * 1024 * 1024;
const ROUNDS = 3;

/**
 * Counts every site's files and tells the kernel, which goes on from there.
 * Nobody may have a limit meanwhile. What a site writes while it is walked is
 * counted by the kernel too, so a site that wrote much is walked once more.
 */
export async function countFiles(
  disk: StorageDisk, sites: { domain: string; users: { uid: number; home: string }[] }[],
  progress: (at: { completed: number; total: number; site: string }) => void, kernel: QuotaKernel = quotaKernel, walk: Walk = walkTree,
): Promise<void> {
  const on = statSync(disk.target).dev;
  const here = sites.map((site) => ({
    name: site.domain, uids: site.users.map(({ uid }) => uid), skip: [],
    roots: site.users.map(({ home }) => home).filter((home) => statSync(home, { throwIfNoEntry: false })?.dev === on),
  }));
  const uids = new Set(here.flatMap((tree) => tree.uids));
  const inside = (path: string) => disk.target === "/" ? path !== "/" : path.startsWith(`${disk.target}/`);
  const elsewhere: Tree = {
    name: "the rest of the disk", roots: [disk.target],
    // Another mount of this disk would count its files twice.
    skip: [...here.flatMap((tree) => tree.roots), ...disk.mounts.filter((mount) => inside(mount.target) && statSync(mount.target, { throwIfNoEntry: false })?.dev === on).map((mount) => mount.target)],
  };
  const start = (each: Iterable<number>) => { for (const uid of each) kernel.setUsed(disk.device, uid, START); };
  const found = new Map<Tree, Map<number, Counted>>();
  start(uids);
  let left: Tree[] = [...here, elsewhere];
  for (let round = 0; left.length && round < ROUNDS; round++) {
    for (const [index, tree] of left.entries()) {
      progress({ completed: index, total: left.length, site: tree.name });
      found.set(tree, await walk(tree, uids));
    }
    const moved = new Set<number>();
    for (const uid of uids) {
      const all = [...found.values()].map((tree) => tree.get(uid));
      const sum = { used: all.reduce((total, each) => total + (each?.used ?? 0), 0), files: all.reduce((total, each) => total + (each?.files ?? 0), 0) };
      const now = kernel.get(disk.device, uid);
      if (!now) throw new Error("quotas were switched off while the files were counted");
      // Counted in an earlier round and left alone since.
      if (round && !left.some((tree) => (tree as (typeof here)[number]).uids?.includes(uid))) continue;
      const change = now.used - START.used;
      if (Math.abs(change) > Math.max(MOVED, sum.used / 100)) moved.add(uid);
      if (moved.has(uid) && round < ROUNDS - 1) start([uid]);
      else kernel.setUsed(disk.device, uid, sum);
    }
    left = here.filter((tree) => tree.uids.some((uid) => moved.has(uid)));
  }
}
