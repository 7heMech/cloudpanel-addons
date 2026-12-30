// Switches Linux quotas on for the disk that holds /home, without a reboot and
// without a change to /etc/fstab, and counts what is there already. See
// docs/decisions/resource-limits.md#quotas-without-fstab.
import { existsSync, readFileSync, realpathSync, readdirSync, readlinkSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join, relative } from "node:path";
import { requireSuccess, type CommandResult } from "../../lib/command";
import { deviceOf, emptyQuotaFile, homePlace, mountOf, QuotaError, quotaKernel, readMounts, type DiskMount, type HomePlace, type QuotaKernel } from "../../lib/quota";

const FILE = "aquota.user";

export interface StorageDiskOptions {
  kernel?: QuotaKernel;
  mounts?: () => DiskMount[];
  home?: string;
  run?: (command: string, args: string[]) => CommandResult;
  /** Test-only: whether this kernel can keep quotas on ext4. */
  module?: () => boolean;
  /** Test-only: whose folders count as root's. */
  rootUid?: number;
  /** Test-only: what is taken of the whole disk, and its files that have no name left. */
  taken?: () => number;
  nameless?: () => Nameless;
}

export interface StorageDisk {
  /** Where the whole disk is mounted. */
  target: string;
  device: string;
  /** Its number, as each of its mounts has it. */
  id: string;
  mounts: DiskMount[];
  rootUid?: number;
  /** What is taken of the disk, whoever has it. */
  taken: () => number;
  nameless: () => Nameless;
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
  const disk: StorageDisk = { target: mount.target, device, id: mount.id, mounts, rootUid: options.rootUid, state: kernel.state(device),
    taken: options.taken ?? (() => { const { blocks, bfree, bsize } = statfsSync(mount.target); return (blocks - bfree) * bsize; }),
    nameless: options.nameless ?? (() => namelessFiles(mount.id, run)),
  };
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
  /** Where the whole disk is mounted. */
  disk: string;
  roots: string[];
  /** Folders to leave out. */
  skip: string[];
}
type Walk = (tree: Tree, linked: Set<string>) => Promise<Map<number, Counted>>;

/** What `find` says of a file that went away, or of another disk that only its user may read. From anything else on the way to it, the same words are an error. */
const HARMLESS = /^find: .*: (?:No such file or directory|Permission denied|Transport endpoint is not connected|Stale file handle)$/;

/**
 * Mounts the disk once more, for this process alone and without what is mounted
 * on it. So a mount hides no files of its disk, a FUSE one of a site's user
 * cannot hold the walk up, and nothing is reached twice.
 */
const BARE = 'mount --bind "$1" /mnt && cd /mnt && shift && exec "$@"';

/** The walk of a tree, last in line for the disk and the processor. Only root can mount. */
export function treeCommand({ disk, roots, skip }: Tree, root = process.getuid!() === 0): string[] {
  const below = (path: string) => `./${relative(disk, path)}`.replace(/^\.\/$/, ".");
  const find = ["find", ...roots.map(below), "-xdev", ...skip.flatMap((path) => ["-path", below(path).replace(/[*?[\]\\]/g, "\\$&"), "-prune", "-o"]), "-printf", "%U %b %n %i %y\\n"];
  return [
    ...existsSync("/usr/bin/ionice") ? ["ionice", "-c", "3", "nice", "-n", "19"] : [],
    ...root ? ["unshare", "--mount", "sh", "-c", BARE, "sh", disk] : [], ...find,
  ];
}

/** Adds up what each user has in a tree. `linked` are the files with several names that were counted already. */
export const walkTree: Walk = async (tree, linked) => {
  const total = new Map<number, Counted>();
  if (!tree.roots.length) return total;
  const child = Bun.spawn(treeCommand(tree), { cwd: tree.disk, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, LC_ALL: "C" } });
  let trouble = "";
  const complaints = lines(child.stderr, (line) => { if (!HARMLESS.test(line)) trouble ||= line; });
  await lines(child.stdout, (row) => {
    const [uid, blocks, links, inode, type] = row.split(" ");
    const owner = Number(uid);
    if (type !== "d" && Number(links) > 1) {
      if (linked.has(inode!)) return;
      linked.add(inode!);
    }
    const sum = total.get(owner) ?? { used: 0, files: 0 };
    total.set(owner, { used: sum.used + Number(blocks) * 512, files: sum.files + 1 });
  });
  await complaints;
  const code = await child.exited;
  // Part of the files would pass for all of them.
  if (code > 1 || child.signalCode || (code && trouble)) throw new Error(`the files under ${tree.roots[0]} could not be counted${trouble ? `: ${trouble.replace(/^find: /, "").slice(0, 200)}` : ""}`);
  return total;
};

/** Files that were deleted and are still open, by inode: they take room, and no walk finds them. */
export type Nameless = Map<string, { uid: number; bytes: number }>;

export function namelessFiles(id: string, run: (command: string, args: string[], timeoutMs?: number) => CommandResult): Nameless {
  const open = readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).flatMap((pid) => {
    try {
      return readdirSync(`/proc/${pid}/fd`).map((fd) => `/proc/${pid}/fd/${fd}`)
        .filter((path) => { try { return readlinkSync(path).endsWith(" (deleted)"); } catch { return false; } });
    } catch { return []; }
  });
  const [major, minor] = id.split(":").map(Number) as [number, number];
  const device = String(((major & 0xfff) << 8) | (minor & 0xff) | ((minor & ~0xff) << 12));
  const found: Nameless = new Map();
  for (let index = 0; index < open.length; index += 1000) {
    // In a command that can be given up, as one can be on a mount that never answers. Those that closed meanwhile fail it.
    for (const row of run("stat", ["-L", "--printf=%d %h %i %u %b\\n", "--", ...open.slice(index, index + 1000)], 20_000).stdout.split("\n")) {
      const [dev, names, inode, uid, blocks] = row.split(" ");
      if (dev === device && names === "0" && blocks) found.set(inode!, { uid: Number(uid), bytes: Number(blocks) * 512 });
    }
  }
  return found;
}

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
/** The disk's own bookkeeping, and what other programs do meanwhile, stay below this and this part of what is taken. */
const UNSEEN = { bytes: 1024 ** 3, part: 0.01 };

/**
 * Counts every site's files and tells the kernel, which goes on from there.
 * Nobody may have a limit meanwhile. What a site writes while it is walked is
 * counted by the kernel too, so when one wrote much all is walked once more: it
 * can have written anywhere, and moved a file with several names to where
 * another walk had been. Returns what is taken of the disk and was not found,
 * where that is more than the disk's own: a file can be moved out of a walk's
 * way, which nothing says but the sum.
 */
export async function countFiles(
  disk: StorageDisk, sites: { domain: string; users: { uid: number; /** "" where nobody knows it any more. */ home: string }[] }[],
  progress: (at: { completed: number; total: number; site: string }) => void, kernel: QuotaKernel = quotaKernel, walk: Walk = walkTree,
): Promise<number> {
  // One that cannot be found, or is on another disk, is left to the walk of the rest.
  const homes = new Map(sites.map((site) => [site, site.users.flatMap(({ home }) => {
    if (!home) return [];
    try { return onDisk(homePlace(home, disk.mounts, disk.rootUid), disk) ?? []; } catch { return []; }
  })]));
  // An FTP user's home is a folder in the site's, so one walk finds the files of both.
  const outer = new Set<string>();
  for (const home of [...new Set([...homes.values()].flat())].sort((a, b) => a.length - b.length)) {
    if (![...outer].some((other) => inside(home, other))) outer.add(home);
  }
  const homeTrees = sites.map((site): Tree => ({ name: site.domain, disk: disk.target, roots: homes.get(site)!.filter((home) => outer.delete(home)), skip: [] }));
  const trees: Tree[] = [...homeTrees, { name: "the rest of the disk", disk: disk.target, roots: [disk.target], skip: homeTrees.flatMap((tree) => tree.roots) }];
  const uids = new Set(sites.flatMap((site) => site.users.map(({ uid }) => uid)));
  const start = (each: Iterable<number>) => { for (const uid of each) kernel.setUsed(disk.device, uid, START); };
  start(uids);
  let open = uids;
  let unseen = 0;
  for (let round = 0; open.size && round < ROUNDS; round++) {
    const found: Map<number, Counted>[] = [];
    const linked = new Set<string>();
    const before = disk.taken();
    const nameless = disk.nameless();
    for (const [index, tree] of trees.entries()) {
      progress({ completed: index, total: trees.length, site: tree.name });
      found.push(await walk(tree, linked));
    }
    // One deleted meanwhile was found or not, which nobody can tell.
    const unsure = new Map<number, number>();
    for (const [inode, { uid, bytes }] of disk.nameless()) if (!nameless.has(inode)) unsure.set(uid, (unsure.get(uid) ?? 0) + bytes);
    const kept = new Map<number, Counted>();
    for (const { uid, bytes } of nameless.values()) kept.set(uid, { used: (kept.get(uid)?.used ?? 0) + bytes, files: (kept.get(uid)?.files ?? 0) + 1 });
    found.push(kept);
    const taken = Math.min(before, disk.taken());
    const missing = taken - found.flatMap((each) => [...each.values()]).reduce((sum, { used }) => sum + used, 0);
    unseen = missing > Math.max(UNSEEN.bytes, taken * UNSEEN.part) ? missing : 0;
    if (unseen && round < ROUNDS - 1) open = uids;
    const moved = new Set<number>();
    for (const uid of open) {
      const all = found.map((each) => each.get(uid));
      const sum = { used: all.reduce((total, each) => total + (each?.used ?? 0), 0), files: all.reduce((total, each) => total + (each?.files ?? 0), 0) };
      const now = kernel.get(disk.device, uid);
      if (!now) throw new Error("quotas were switched off while the files were counted");
      const change = now.used - START.used;
      if (round < ROUNDS - 1 && (unseen || Math.max(Math.abs(change), unsure.get(uid) ?? 0) > Math.max(MOVED, sum.used / 100))) {
        moved.add(uid);
        start([uid]);
      } else kernel.setUsed(disk.device, uid, sum);
    }
    open = moved;
  }
  return unseen;
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

/** The path of a home below the mount of the whole disk, where it is reached through a mount of a part of it; null on another disk. */
const onDisk = ({ path, mount }: HomePlace, disk: StorageDisk): string | null =>
  mount.id === disk.id ? join(disk.target, mount.root, relative(mount.target, path)) : null;

/** Whether a home is on this disk, by nothing its site can change. Throws when that cannot be told. */
export const holdsHome = (disk: StorageDisk, home: string): boolean => homePlace(home, disk.mounts, disk.rootUid).mount.id === disk.id;
