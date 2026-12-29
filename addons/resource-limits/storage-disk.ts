// Switches Linux quotas on for the disk that holds /home, without a reboot and
// without a change to /etc/fstab, and counts what is there already. See
// docs/decisions/resource-limits.md#quotas-without-fstab.
import { existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join, relative } from "node:path";
import { requireSuccess, type CommandResult } from "../../lib/command";
import { deviceOf, emptyQuotaFile, mountOf, QuotaError, quotaKernel, readMounts, type DiskMount, type QuotaKernel } from "../../lib/quota";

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
  if (existsSync("/sys/module/quota_v2") || ["", ".xz", ".zst", ".gz"].some((end) => existsSync(`${base}/kernel/fs/quota/quota_v2.ko${end}`))) return true;
  try { return readFileSync(`${base}/modules.builtin`, "utf8").includes("/quota_v2.ko"); } catch { return false; }
}
const noModule = () => `This server's kernel has no quotas. On Ubuntu, install linux-modules-extra-${release()}.`;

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
  if (!(options.module ?? hasModule)()) return { why: noModule() };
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
 * file, as does one that is damaged; the use has to be counted after either. A
 * kernel that cannot use the file at all leaves it and the mount alone.
 * Returns whether what the kernel knows of the use still holds.
 */
export function switchOn(disk: StorageDisk, change: DiskChange, run: (command: string, args: string[]) => CommandResult, fresh: boolean, options: StorageDiskOptions = {}): boolean {
  const kernel = options.kernel ?? quotaKernel;
  if (disk.state === "on") return !fresh;
  if (change.made === "limits") {
    kernel.on(disk.device, disk.target);
    return true;
  }
  if (change.made === null) throw new Error("quotas were switched off by something else");
  if (!(options.module ?? hasModule)()) throw new Error(noModule());
  const file = join(disk.target, FILE);
  const empty = () => {
    removeFile(file, run);
    writeFileSync(file, emptyQuotaFile(), { mode: 0o600, flag: "wx" });
  };
  const missing = fresh || !existsSync(file);
  if (missing) empty();
  requireSuccess(run("mount", ["-o", `remount,usrjquota=${FILE},jqfmt=vfsv1`, disk.target]), "quotas could not be switched on");
  try {
    kernel.on(disk.device, file);
    return !missing;
  } catch (error) {
    if (missing || !(error instanceof QuotaError && error.damagedFile)) throw error;
    empty();
    kernel.on(disk.device, file);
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
/** Which tree counted a file with several names, by inode, so that no other does. */
export type Linked = Map<string, Tree>;
type Walk = (tree: Tree, uids: Set<number>, linked: Linked) => Promise<Map<number, Counted>>;

/** What `find` says of a file that went away, or of another disk that only its user may read. */
const HARMLESS = /: (?:No such file or directory|Permission denied|Transport endpoint is not connected|Stale file handle)$/;

/** Walks a tree last in line for the disk and the processor, and adds up what each of `uids` has there. */
export const walkTree: Walk = async (tree, uids, linked) => {
  const total = new Map<number, Counted>();
  const roots = tree.roots.filter((root) => existsSync(root));
  if (!roots.length) return total;
  const skip = tree.skip.flatMap((path) => ["-path", path.replace(/[*?[\]\\]/g, "\\$&"), "-prune", "-o"]);
  const find = ["find", ...roots, "-xdev", ...skip, "-printf", "%U %b %n %i %y\\n"];
  const polite = existsSync("/usr/bin/ionice") ? ["ionice", "-c", "3", "nice", "-n", "19", ...find] : find;
  const child = Bun.spawn(polite, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, LC_ALL: "C" } });
  let trouble = "";
  const complaints = lines(child.stderr, (line) => { if (!HARMLESS.test(line)) trouble ||= line; });
  const seen = new Set<string>();
  await lines(child.stdout, (row) => {
    const [uid, blocks, links, inode, type] = row.split(" ");
    const owner = Number(uid);
    if (!uids.has(owner)) return;
    if (type !== "d" && Number(links) > 1) {
      if (seen.has(inode!) || (linked.get(inode!) ?? tree) !== tree) return;
      seen.add(inode!);
      linked.set(inode!, tree);
    }
    const sum = total.get(owner) ?? { used: 0, files: 0 };
    total.set(owner, { used: sum.used + Number(blocks) * 512, files: sum.files + 1 });
  });
  await complaints;
  const code = await child.exited;
  // Part of the files would pass for all of them.
  if (code > 1 || child.signalCode || (code && trouble)) throw new Error(`the files under ${roots[0]} could not be counted${trouble ? `: ${trouble.replace(/^find: /, "").slice(0, 200)}` : ""}`);
  return total;
};

async function lines(stream: ReadableStream<Uint8Array>, each: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const rows = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = rows.pop()!;
    rows.forEach(each);
  }
  if (rest) each(rest);
}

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
  const here = (path: string) => statSync(path, { throwIfNoEntry: false })?.dev === on;
  // Another mount of this disk would count its files twice.
  const again = disk.mounts.map(({ target }) => target).filter((target) => target !== disk.target && inside(target, disk.target) && here(target));
  const homes = new Map(sites.map((site) => [site, site.users.filter(({ home }) => here(home)).map(({ home }) => onDisk(realpathSync(home), disk))]));
  // An FTP user's home is a folder in the site's, so one walk finds the files of both.
  const outer = new Set<string>();
  for (const home of [...new Set([...homes.values()].flat())].sort((a, b) => a.length - b.length)) {
    if (![...outer].some((other) => inside(home, other))) outer.add(home);
  }
  const trees = sites.map((site) => {
    const roots = homes.get(site)!.filter((home) => outer.delete(home));
    return { name: site.domain, uids: site.users.map(({ uid }) => uid), roots, skip: again.filter((target) => !roots.includes(target)) };
  });
  const elsewhere: Tree = { name: "the rest of the disk", roots: [disk.target], skip: [...trees.flatMap((tree) => tree.roots), ...again] };
  const uids = new Set(trees.flatMap((tree) => tree.uids));
  const start = (each: Iterable<number>) => { for (const uid of each) kernel.setUsed(disk.device, uid, START); };
  const found = new Map<Tree, Map<number, Counted>>();
  const linked: Linked = new Map();
  start(uids);
  let open = uids;
  let left: Tree[] = [...trees, elsewhere];
  for (let round = 0; open.size && round < ROUNDS; round++) {
    for (const [index, tree] of left.entries()) {
      progress({ completed: index, total: left.length, site: tree.name });
      found.set(tree, await walk(tree, uids, linked));
    }
    const moved = new Set<number>();
    for (const uid of open) {
      const all = [...found.values()].map((tree) => tree.get(uid));
      const sum = { used: all.reduce((total, each) => total + (each?.used ?? 0), 0), files: all.reduce((total, each) => total + (each?.files ?? 0), 0) };
      const now = kernel.get(disk.device, uid);
      if (!now) throw new Error("quotas were switched off while the files were counted");
      const change = now.used - START.used;
      if (round < ROUNDS - 1 && Math.abs(change) > Math.max(MOVED, sum.used / 100)) {
        moved.add(uid);
        start([uid]);
      } else kernel.setUsed(disk.device, uid, sum);
    }
    open = moved;
    // It can have written anywhere, also in another site's home.
    left = [...trees.filter((tree) => tree.uids.some((uid) => moved.has(uid)) || [...moved].some((uid) => found.get(tree)!.has(uid))), elsewhere];
  }
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

/** The path of a home below the mount of the whole disk, where it is reached through a mount of a part of it. */
function onDisk(home: string, disk: StorageDisk): string {
  const mount = mountOf(home, disk.mounts);
  if (!mount || mount.target === disk.target) return home;
  const path = join(disk.target, mount.root, relative(mount.target, home));
  const [seen, same] = [path, home].map((each) => statSync(each, { throwIfNoEntry: false }));
  return seen && same && seen.dev === same.dev && seen.ino === same.ino ? path : home;
}
