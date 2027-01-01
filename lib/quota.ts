// Linux disk quotas, asked for with quotactl(2) itself: CloudPanel servers do
// not have the `quota` package, whose services would also act on their own.
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";

const USER = 0;
const QFMT_VFS_V1 = 4;
const command = (sub: number) => ((sub << 8) | USER) | 0;
const Q_QUOTAON = command(0x800002);
const Q_QUOTAOFF = command(0x800003);
const Q_GETQUOTA = command(0x800007);
const Q_SETQUOTA = command(0x800008);
const Q_XGETQSTAT = command(0x5805);
const QIF_BLIMITS = 1;
const QIF_USAGE = 2 | 8;
const ACCOUNTED = 1;
const ENFORCED = 2;
/** struct if_dqblk: eight u64 and a u32. */
const DQBLK_BYTES = 72;
/** Limits are kept in these, the use in bytes. */
export const QUOTA_BLOCK = 1024;

const ERRNO: Record<number, string> = {
  1: "root may not do that here", 2: "the quota file is missing", 3: "this kernel has no support for the quota format", 5: "the quota file cannot be read",
  13: "the quota file cannot be used", 15: "the disk is not a block device", 16: "quotas are already on", 22: "the quota file is damaged or not allowed", 28: "the disk is full", 38: "this kernel has no quotas", 117: "the quota file is damaged",
};

/** What one user has on a disk; `hard` is 0 without a limit. All in bytes. */
export interface UserQuota { used: number; files: number; hard: number; soft: number }

/** The calls below, for a test to replace. `device` is the disk's node in /dev. */
export interface QuotaKernel {
  state(device: string): "off" | "counting" | "on";
  on(device: string, file: string): void;
  off(device: string): void;
  /** Null when the kernel does not say, as while quotas are off. */
  get(device: string, uid: number): UserQuota | null;
  /** Leaves the use as it is. */
  setHard(device: string, uid: number, limit: { hard: number; soft: number }): void;
  setUsed(device: string, uid: number, usage: { used: number; files: number }): void;
}

function load() {
  return dlopen("libc.so.6", {
    quotactl: { args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  }).symbols;
}
let libc: ReturnType<typeof load> | null = null;

function call(sub: number, device: string, id: number, data: Uint8Array | null): number {
  libc ??= load();
  const path = Buffer.from(`${device}\0`);
  if (libc.quotactl(sub, ptr(path), id, data ? ptr(data) : null) === 0) return 0;
  return read.i32(libc.__errno_location()!, 0) || -1;
}

export class QuotaError extends Error {
  constructor(message: string, readonly errno: number) { super(message); }
  /** The kernel read the quota file and it is no good, rather than the kernel being unable to use one. */
  get damagedFile(): boolean { return [5, 22, 117].includes(this.errno); }
}

function must(error: number, what: string): void {
  if (error) throw new QuotaError(`${what}: ${ERRNO[error] ?? `error ${error}`}`, error);
}

function block(fill: (view: DataView) => void): Uint8Array {
  const data = new Uint8Array(DQBLK_BYTES);
  fill(new DataView(data.buffer));
  return data;
}

export const quotaKernel: QuotaKernel = {
  state(device) {
    const data = new Uint8Array(256);
    if (call(Q_XGETQSTAT, device, 0, data)) return "off";
    const flags = new DataView(data.buffer).getUint16(2, true);
    return flags & ENFORCED ? "on" : flags & ACCOUNTED ? "counting" : "off";
  },
  on: (device, file) => must(call(Q_QUOTAON, device, QFMT_VFS_V1, Buffer.from(`${file}\0`)), "quotas could not be switched on"),
  off: (device) => must(call(Q_QUOTAOFF, device, 0, null), "quotas could not be switched off"),
  get(device, uid) {
    const data = new Uint8Array(DQBLK_BYTES);
    if (call(Q_GETQUOTA, device, uid, data)) return null;
    const view = new DataView(data.buffer);
    const number = (index: number) => Number(view.getBigUint64(index * 8, true));
    return { hard: number(0) * QUOTA_BLOCK, soft: number(1) * QUOTA_BLOCK, used: number(2), files: number(5) };
  },
  setHard: (device, uid, { hard, soft }) => must(call(Q_SETQUOTA, device, uid, block((view) => {
    view.setBigUint64(0, BigInt(Math.floor(hard / QUOTA_BLOCK)), true);
    view.setBigUint64(8, BigInt(Math.floor(soft / QUOTA_BLOCK)), true);
    view.setUint32(64, QIF_BLIMITS, true);
  })), "a site's limit could not be set"),
  setUsed: (device, uid, { used, files }) => must(call(Q_SETQUOTA, device, uid, block((view) => {
    view.setBigUint64(16, BigInt(used), true);
    view.setBigUint64(40, BigInt(files), true);
    view.setUint32(64, QIF_USAGE, true);
  })), "a site's use could not be set"),
};

/** An empty quota file of the vfsv1 format: its header, and the root of a tree with nobody in it. */
export function emptyQuotaFile(): Uint8Array {
  const data = new Uint8Array(2 * 1024);
  const view = new DataView(data.buffer);
  // Magic, version, then the grace times (a week), flags, blocks and the two free lists.
  for (const [index, value] of [0xd9c01f11, 1, 604_800, 604_800, 0, 2, 0, 0].entries()) view.setUint32(index * 4, value, true);
  return data;
}

export interface DiskMount {
  /** Its number, as `major:minor`. */
  id: string;
  source: string;
  /** The folder of the disk that is mounted, `/` for all of it. */
  root: string;
  target: string;
  type: string;
  options: string[];
}

const unescape = (text: string) => text.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

export function readMounts(file = "/proc/self/mountinfo"): DiskMount[] {
  return readFileSync(file, "utf8").split("\n").flatMap((line) => {
    const [mount, disk] = line.split(" - ");
    const [, , id, root, target] = mount!.split(" ");
    const [type, source, options] = disk?.split(" ") ?? [];
    return id && root && target && type && source ? [{ id, source: unescape(source), root: unescape(root), target: unescape(target), type, options: (options ?? "").split(",") }] : [];
  });
}

/** The mount that holds `path`, which must be free of links; the last one wins, as it covers the others. */
export function mountOf(path: string, mounts: DiskMount[]): DiskMount | null {
  let best: DiskMount | null = null;
  for (const mount of mounts) {
    const inside = mount.target === "/" || path === mount.target || path.startsWith(`${mount.target}/`);
    if (inside && (!best || mount.target.length >= best.target.length)) best = mount;
  }
  return best;
}

/** One a user made without root, over a folder of their own. It says nothing of where a site's files are, and can hang or refuse whoever looks into it. */
const madeByUser = ({ type, options }: DiskMount) => type.startsWith("fuse") && options.some((option) => /^user_id=[1-9]/.test(option));

export interface HomePlace { path: string; mount: DiskMount }

/**
 * Where a home is, going only by what root alone can change: a link counts
 * where root's folder has it, and the way ends at the first folder that others
 * can write. An FTP user's home, which its site can replace, is so where the
 * site's own home is. That folder itself is never looked into.
 */
export function homePlace(home: string, mounts: DiskMount[], rootUid = 0): HomePlace {
  const users = new Set(mounts.filter(madeByUser).map(({ target }) => target));
  const roots = (uid: number) => uid === 0 || uid === rootUid;
  const only = (path: string, next: string) => {
    if (users.has(path)) return false;
    try {
      const folder = lstatSync(path);
      if (!roots(folder.uid)) return false;
      // In a sticky folder, such as /tmp, nobody else can replace what is root's.
      return !(folder.mode & 0o022) || (Boolean(folder.mode & 0o1000) && !users.has(next) && roots(lstatSync(next).uid));
    } catch { return false; }
  };
  let path = "/";
  let links = 0;
  const names = home.split("/");
  while (names.length) {
    const name = names.shift()!;
    if (!name || name === ".") continue;
    if (name === "..") { path = dirname(path); continue; }
    const next = join(path, name);
    if (!only(path, next)) break;
    let link: string;
    try { link = readlinkSync(next); } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "EINVAL" && code !== "ENOENT") throw error;
      path = next;
      continue;
    }
    if (++links > 40) throw new Error(`${home} is behind too many links`);
    if (link.startsWith("/")) path = "/";
    names.unshift(...link.split("/"));
  }
  const mount = mountOf(path, mounts.filter((each) => !madeByUser(each)));
  if (!mount) throw new Error(`the disk of ${home} could not be found`);
  return { path, mount };
}

/** A node for the disk: its source can be a name that does not exist, such as /dev/root. */
export function deviceOf(mount: DiskMount): string {
  const node = `/dev/block/${mount.id}`;
  return existsSync(node) ? node : mount.source;
}
