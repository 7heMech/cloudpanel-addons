/**
 * A storage limit per site, files and databases together. The kernel holds the
 * files, through Linux quotas; a check every minute sets those again as the
 * databases grow, and takes from a site's database users what adds data once it
 * is well over. See docs/decisions/resource-limits.md#storage-limits.
 */
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { failAction } from "../../lib/action";
import type { ActionNeeded } from "../../lib/addon-definition";
import { syncPath, writeFileAtomic } from "../../lib/atomic-write";
import { requireSuccess, runCommand, type CommandResult } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { withFileLock } from "../../lib/file-lock";
import {
  jobCommonFields, jobDir, jobGet, jobIsLive, jobSet, jobSiteProgress, jobUnitName, listJobIds, pruneJobs, queueAddonPass, queueJob, runSiteJob, startJobUnit,
  type JobCommonFields, type JobSiteProgress,
} from "../../lib/job-store";
import { log } from "../../lib/log";
import { withPanelDb } from "../../lib/panel-db";
import { addonConfigFile, addonStateDir, CLI_BIN, LOCK_DIR, PANEL_DB, ROOT_UID, SYSTEMD_DIR } from "../../lib/paths";
import { quotaKernel } from "../../lib/quota";
import { readUnixAccounts } from "../../lib/site-accounts";
import { databaseFiles, mysqlDataDir, otherDatabases, readSitesOnDisk, STORAGE_STATE_FILE, tablesElsewhere, type SiteOnDisk } from "../../lib/site-storage";
import { daemonReload } from "../../lib/systemd";
import { OWNER_ONLY, readTrustedJsonFile, regularText } from "../../lib/trusted-file";
import { countFiles, holdsHome, plannedChange, storageDisk, switchOff, switchOn, walkTree, type DiskChange, type StorageDisk, type StorageDiskOptions } from "./storage-disk";
import {
  asWeLeftIt, DatabaseError, emptied, openDatabaseServer, reaches, sameUser, toGive, toTake, usableRow, type DatabaseServer, type GrantRow, type TakenRights,
} from "./storage-mysql";
import {
  FULL, gigabytes, hardLimit, levelOf, limitsOf, roomIn, shareOf, telling, usedText, withheld, worthAsking, type Right, type StorageLevel, type StorageLimit, type Told,
} from "./storage-rules";

const SERVICE = "clp-addons-storage.service";
const TIMER = "clp-addons-storage.timer";
const BOOT = "clp-addons-storage-boot.service";
export const STORAGE_UNITS: Record<string, string> = {
  // Notice, not info: systemd's own start and stop lines every minute stay out of the journal, and what the command says does not.
  [SERVICE]: `[Unit]
Description=CloudPanel Addons storage limits

[Service]
Type=oneshot
ExecStart=${CLI_BIN} storage-check
Nice=5
SyslogLevel=notice
LogLevelMax=notice
`,
  [TIMER]: `[Unit]
Description=CloudPanel Addons storage limits

[Timer]
OnActiveSec=10s
OnUnitInactiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
`,
  // Before anything can write as a site's user, so the kernel misses nothing. Nothing waits for it to succeed.
  [BOOT]: `[Unit]
Description=CloudPanel Addons storage limits at boot
DefaultDependencies=no
RequiresMountsFor=/home /var/lib/clp-addons /usr/local/bin
After=systemd-remount-fs.service run-lock.mount
Before=local-fs.target

[Service]
Type=oneshot
ExecStart=${CLI_BIN} storage-boot
TimeoutStartSec=30

[Install]
WantedBy=local-fs.target
`,
};

const JOB_DAYS = 7;
const COUNT_SECONDS = 12 * 3600;
const MINUTE = 60_000;
/** A check that has not run for this long has stopped. */
const STOPPED_MS = 10 * MINUTE;
/** A problem has to last this long before Setup shows it, so a restart of MySQL does not. */
const LASTING_MS = 5 * MINUTE;
/** How long an answer about free space stands for a site whose files change all the time. */
const ASK_AGAIN_MS = 10 * MINUTE;
const MAIL_AGAIN_MS = 10 * MINUTE;
/** After MySQL did not answer, or quotas could not be switched on. */
const TRY_AGAIN_MS = 5 * MINUTE;
/** After a count that failed, as each walks the whole disk. */
const COUNT_AGAIN_MS = 30 * MINUTE;
/** Between two looks for data that no site's count has. */
const LOOK_AGAIN_MS = 60 * MINUTE;
/** Less than this that counts for nobody is not worth a word. */
const WORTH_SAYING = 100 * 1024 ** 2;
/** Of one database, how many tables and how many databases are looked up at most. */
const LOOK_AT = 1000;
/** Idle this long, a connection is one a program keeps, not a request between two queries. */
const KEPT_OPEN_S = 30;
/** Checks after which a connection that never was idle is closed too. */
const END_TRIES = 10;

const DEFAULT_STORAGE_PATHS = {
  panelDb: PANEL_DB,
  stateFile: STORAGE_STATE_FILE,
  /** What was taken from database users. Apart from the state, which is written every minute. */
  rightsFile: `${addonStateDir("resource-limits")}/storage-rights.json`,
  lockFile: `${LOCK_DIR}/resource-limits-storage.lock`,
  jobsDir: `${addonStateDir("resource-limits")}/jobs`,
  enabledConfig: addonConfigFile("resource-limits"),
  systemdDir: SYSTEMD_DIR,
  passwd: "/etc/passwd",
  actionBinary: CLI_BIN,
  rootUid: ROOT_UID,
};

export interface StorageOptions {
  paths?: Partial<typeof DEFAULT_STORAGE_PATHS>;
  run?: (command: string, args: string[], timeoutMs?: number) => CommandResult;
  now?: () => number;
  disk?: StorageDiskOptions;
  walk?: typeof walkTree;
  server?: () => Promise<DatabaseServer>;
  dataDir?: string;
  wait?: (ms: number) => Promise<void>;
  /** Test-only; production hands these to systemd. */
  startJob?: typeof startJobUnit;
  queueMail?: () => void;
}

/** Each site's limit in bytes; one that is not there has none. */
export type StorageLimits = Map<string, number>;

type Stage = "off" | "counting" | "review" | "on";
interface Problem { since: number; why: string }

interface SiteRecord {
  /** Null while they cannot be told. */
  files: number | null;
  databases: number | null;
  /** All of the databases' files, when they were last read. */
  raw?: number;
  limit: number;
  level: StorageLevel;
  blocked: boolean;
  /** Free space inside its databases' files, when MySQL was asked, and the files then. */
  free: number;
  asked: number;
  askedStamp: string;
  /** What its databases took then. */
  exact?: number;
  /** Set while `databases` may be too much, as MySQL has not said how much of it is free, or no longer true, as it could not be read. */
  unsure?: true;
  /** The database users and what they go without, once that is done. */
  held?: string;
  /** Who can still add data to its databases, although they should take none. */
  open?: { at: number; why: string };
  told?: Told;
  problem?: string;
}

interface State {
  version: 1;
  stage: Stage;
  disk: DiskChange | null;
  /** Whether the kernel's count holds: false until all files were counted since quotas were last off. */
  counted: boolean;
  checkedAt: number;
  sites: Record<string, SiteRecord>;
  /** By uid: who has a limit from us, and what there was before. */
  limits: Record<string, { name: string; hard: number; was: { hard: number; soft: number } }>;
  problems: Partial<Record<"disk" | "count" | "limits" | "unseen" | "users" | "outside" | "mysql" | "sites" | "refused" | "open", Problem>>;
  /** By uid: every user a site has or had whose files are still there. */
  owners?: Record<string, Owner>;
  /** When to look again for data that counts for nobody. */
  lookAt?: number;
  /** What the rights file has, for when that one is lost. */
  taken?: TakenRights[];
  /** Connections from before a change, which keep the rights they were opened with, with the checks each has waited. `changed` are users whose connections nobody has looked at yet. */
  older?: { ids: Record<string, number>; users: string[]; changed?: string[] };
  /** By site: what MySQL refused there, which stops no other site. */
  refused?: Record<string, { at: number; why: string }>;
  /** Why the last try to switch it on failed. */
  failure?: string;
  mailTried?: number;
  mysqlTried?: number;
  diskTried?: number;
  countFailed?: number;
  /** Set while the addon is off, to go on when it is enabled again. */
  resume?: true;
}

/** Whom a uid's files are from, by the site's number in the panel. */
interface Owner { site: number; domain: string; name: string; /** Bytes, when they were last told. */ used: number; /** Somebody else has had the uid since, so it can only get less. */ mixed?: true }

export interface OverSite { domain: string; used: number; limit: number; /** Both, as the page says them. */ text: string }
const overSite = (domain: string, used: number, limit: number): OverSite => ({ domain, used, limit, text: usedText(used, limit) });
export interface CountJobView extends JobCommonFields, JobSiteProgress { id: string }
export interface StorageSiteView { files: number | null; databases: number | null; limit: number; level: StorageLevel; blocked: boolean; /** Why its databases still take new data. */ open?: string; problem?: string }
export interface StorageView {
  stage: Stage;
  /** Why this server cannot have them; only while they are off. */
  unsupported?: string;
  failure?: string;
  problems: string[];
  job: CountJobView | null;
  /** Counted again while they are on, so nobody is held meanwhile. */
  recounting: boolean;
  /** In review: the sites that would be over at once. */
  over: OverSite[];
  sites: Record<string, StorageSiteView>;
}

function context(options: StorageOptions = {}) {
  const run = options.run ?? ((command: string, args: string[], timeoutMs = 60_000) => runCommand(command, args, timeoutMs));
  return {
    options, paths: { ...DEFAULT_STORAGE_PATHS, ...options.paths }, run, now: (options.now ?? Date.now)(),
    kernel: options.disk?.kernel ?? quotaKernel, server: options.server ?? (() => openDatabaseServer(run)), wait: options.wait ?? Bun.sleep,
  };
}
type Context = ReturnType<typeof context>;

// --- State -----------------------------------------------------------------

const emptyState = (): State => ({ version: 1, stage: "off", disk: null, counted: false, checkedAt: 0, sites: {}, limits: {}, problems: {} });

function trusted(ctx: Context, file: string): Record<string, unknown> | null {
  const read = readTrustedJsonFile(file, ctx.paths.rootUid);
  if (read.kind === "missing") return null;
  if (read.kind !== "ok") throw new Error(read.kind === "untrusted" ? read.message : `${file} could not be read: ${errorMessage(read.error)}`);
  return read.value as Record<string, unknown> | null;
}

function readState(ctx: Context): State {
  const state = trusted(ctx, ctx.paths.stateFile) as unknown as State | null;
  if (!state) return emptyState();
  if (state.version !== 1 || !["off", "counting", "review", "on"].includes(state.stage)) throw new Error(`${ctx.paths.stateFile} is malformed`);
  return state;
}

const save = (file: string, value: unknown) => writeFileAtomic(file, `${JSON.stringify(value)}\n`, { mode: 0o600, createParent: true, sync: true });
const writeState = (ctx: Context, state: State) => save(ctx.paths.stateFile, state);

/** What was taken, from the state's copy where the file is lost or damaged: that is `healed`. With nothing taken the file is empty, so a missing one is a lost one. */
function savedRights(ctx: Context, state: State): { taken: TakenRights[]; healed: boolean } {
  const copy = state.taken ?? [];
  try {
    const saved = trusted(ctx, ctx.paths.rightsFile);
    if (!saved) return { taken: copy, healed: copy.length > 0 };
    if (saved.version !== 1 || !Array.isArray(saved.taken)) throw new Error(`${ctx.paths.rightsFile} is malformed`);
    return { taken: saved.taken as TakenRights[], healed: false };
  } catch (error) {
    log.warn(`storage limits: ${errorMessage(error)}, so the copy in its state counts`);
    return { taken: copy, healed: true };
  }
}

function readRights(ctx: Context, state: State): TakenRights[] {
  const { taken, healed } = savedRights(ctx, state);
  if (healed) writeRights(ctx, taken);
  return taken;
}

const writeRights = (ctx: Context, taken: TakenRights[]) => save(ctx.paths.rightsFile, { version: 1, taken });

/** Only once the state is saved without its copy, which would count for a file that is missing. */
function removeRights(ctx: Context): void {
  if (!existsSync(ctx.paths.rightsFile)) return;
  rmSync(ctx.paths.rightsFile, { force: true });
  syncPath(dirname(ctx.paths.rightsFile));
}

const BUSY = "storage limits are being checked";
const underLock = <T>(ctx: Context, seconds: number, body: () => Promise<T>) =>
  withFileLock(ctx.paths.lockFile, seconds, BUSY, body);

function note(ctx: Context, state: State, key: keyof State["problems"], why: string): void {
  if (!why) { delete state.problems[key]; return; }
  if (!state.problems[key]) log.warn(`storage limits: ${why}`);
  state.problems[key] = { since: state.problems[key]?.since ?? ctx.now, why };
}

// --- Measuring -------------------------------------------------------------

interface Measured {
  site: SiteOnDisk;
  record: SiteRecord;
  /** Whose files are held to the limit: its users, and removed ones that left files. */
  users: { uid: number; name: string }[];
  /** By uid, as the kernel has it. */
  used: Map<number, number>;
  /** All of its databases' files, and which of them can have room inside; null when they could not be read. */
  raw: number | null;
  stamp: string;
  big: Map<string, Map<string, number>>;
  /** The rights its database users go without now. */
  without: string[];
  /** The databases of all other sites in the panel. */
  others: () => string[];
  /** Changes with the names of all databases in the panel. */
  names: string;
}

const sitesOf = (ctx: Context) => withPanelDb(ctx.paths.panelDb, (db) => readSitesOnDisk(db, readUnixAccounts(ctx.paths.passwd)));
/** What a site's storage counts towards, as the page has it; null where that is not known. */
const countsTo = ({ limit, files, databases }: SiteRecord): StorageLimit[] | null =>
  !limit ? [] : files === null || databases === null ? null : limitsOf(limit, { files, databases });

/** What a site's files are held to; null where that cannot be told, so what holds stays. */
function heldTo({ record: { limit, files, databases, unsure, exact }, raw, big }: Measured): StorageLimit[] | null {
  if (!limit) return [];
  if (files === null || databases === null || raw === null) return null;
  if (!unsure) return limitsOf(limit, { files, databases });
  // No file is refused for what may be free space in a database.
  const roomy = [...big.values()].flatMap((tables) => [...tables.values()]).reduce((sum, bytes) => sum + bytes, 0);
  return limitsOf(limit, { files, databases: Math.min(databases, exact ?? raw - roomy) });
}

/**
 * CloudPanel removes an SSH or FTP user, not surely its files, and Linux gives
 * its uid to the next new user, also of another site. So what a removed user
 * left goes on counting for its site, and never for whoever has the uid next.
 */
function settleOwners(ctx: Context, state: State, disk: StorageDisk, sites: SiteOnDisk[]): void {
  const owners = state.owners ??= {};
  const users = new Map(sites.flatMap((site) => site.users.map(({ uid, name }) => [uid, { site: site.id, domain: site.domain, name, used: 0 }] as const)));
  const accounts = new Set([...readUnixAccounts(ctx.paths.passwd).values()].map(({ uid }) => uid));
  for (const uid of new Set([...users.keys(), ...Object.keys(owners).map(Number)])) {
    const used = ctx.kernel.get(disk.device, uid)?.used;
    if (used === undefined) continue;
    const [user, before] = [users.get(uid), owners[uid]];
    if (user && (!before?.used || before.site === user.site)) owners[uid] = { ...user, used };
    // What somebody else adds under this uid is not the removed user's.
    else if (user || before!.mixed || accounts.has(uid)) owners[uid] = { ...before!, used: Math.min(before!.used, used), mixed: true };
    else owners[uid] = { ...before!, used };
    if (!user && !owners[uid]!.used) delete owners[uid];
  }
  const mixed = [...users].flatMap(([uid, user]) => owners[uid] && owners[uid]!.site !== user.site && owners[uid]!.used >= WORTH_SAYING ? [{ user, left: owners[uid]! }] : []);
  note(ctx, state, "users", mixed.length ? `${some(mixed.map(({ user }) => user.name))} of ${mixed[0]!.user.domain} got the uid of a removed user of ${mixed[0]!.left.domain}, who left ${gigabytes(mixed[0]!.left.used)}. That does not count for ${mixed[0]!.user.domain}. Delete those files.` : "");
}

function measure(ctx: Context, state: State, disk: StorageDisk | null, limits: StorageLimits, taken: TakenRights[]): Measured[] {
  const dataDir = ctx.options.dataDir ?? mysqlDataDir(ctx.run);
  const before = state.sites;
  const unread: string[] = [];
  const sites = sitesOf(ctx);
  const names = createHash("sha256").update(sites.flatMap(({ databases }) => databases.map(({ name }) => name)).join()).digest("hex").slice(0, 16);
  const known = disk && state.counted;
  if (known) settleOwners(ctx, state, disk, sites);
  const inUse = new Set([...readUnixAccounts(ctx.paths.passwd).values()].map(({ uid }) => uid));
  const leftBy = Map.groupBy(Object.entries(state.owners ?? {}).map(([uid, owner]) => ({ uid: Number(uid), ...owner })), ({ site }) => site);
  const all = sites.map((site): Measured => {
    const { free = 0, asked = 0, askedStamp = "", exact, held, open, told, databases: last = null, raw: lastRaw = 0 } = before[site.domain] ?? {};
    let elsewhere = false;
    let lost = "";
    try { elsewhere = disk !== null && !site.users.every(({ home }) => holdsHome(disk, home)); }
    catch (error) { lost = `it could not be told which disk its files are on: ${errorMessage(error)}`; }
    // Its files cannot be told from others or are not here, so it has no limit rather than one that is never settled.
    const uncountable = site.problem || (elsewhere ? "its files are not on the disk that holds /home" : "");
    let problem = uncountable || lost;
    let files: number | null = null;
    const used = new Map<number, number>();
    const left = (leftBy.get(site.id) ?? []).filter((owner) => !site.users.some(({ uid }) => uid === owner.uid));
    const users = [...site.users, ...left.filter(({ uid }) => !inUse.has(uid))];
    if (!problem && known) {
      for (const { uid } of site.users) {
        const quota = ctx.kernel.get(disk.device, uid);
        if (quota) used.set(uid, quota.used);
      }
      // A part of its users is not the site.
      if (used.size < site.users.length) problem = "the kernel did not say how much its files take";
      else {
        const others = site.users.reduce((sum, { uid }) => sum + (state.owners?.[uid]?.site === site.id ? 0 : state.owners?.[uid]?.used ?? 0), 0);
        files = [...used.values()].reduce((sum, each) => sum + each, 0) - others + left.reduce((sum, owner) => sum + owner.used, 0);
        for (const { uid } of users) if (!used.has(uid)) used.set(uid, state.owners![uid]!.used);
      }
    }
    let raw: number | null = 0;
    const stamps: string[] = [];
    const big: Measured["big"] = new Map();
    let databases: number | null = null;
    let rebuilding = false;
    try {
      for (const database of site.databases) {
        const found = databaseFiles(dataDir, database.name);
        rebuilding ||= found.rebuilding;
        raw += found.bytes;
        stamps.push(found.stamp);
        if (found.big.size) big.set(database.name, found.big);
      }
      databases = Math.max(0, raw - free);
      if (rebuilding && raw < lastRaw) [raw, databases] = [null, last];
    } catch (error) {
      unread.push(`${site.domain}: ${errorMessage(error)}`);
      raw = null;
      databases = last;
      problem ||= "the size of its databases could not be read";
    }
    const without = [...new Set(taken.filter(({ domain }) => domain === site.domain).flatMap((each) => each.taken))];
    const record: SiteRecord = {
      files, databases, raw: raw ?? lastRaw, limit: uncountable ? 0 : limits.get(site.domain) ?? 0, level: "ok", blocked: without.length > 0, free, asked, askedStamp,
      ...exact === undefined ? {} : { exact }, ...held ? { held } : {}, ...open ? { open } : {}, ...told ? { told } : {}, ...problem ? { problem } : {},
    };
    return { site, record, users, used, raw, stamp: stamps.join(" "), big, without, names, others: () => sites.flatMap((each) => each === site ? [] : each.databases.map(({ name }) => name)) };
  });
  note(ctx, state, "sites", unread.length ? `The size of a database could not be read. ${unread[0]}` : "");
  // A list without a site is a panel being restored, never every site deleted.
  if (!all.length && Object.keys(before).length) throw new Error("CloudPanel lists no sites");
  state.sites = Object.fromEntries(all.map(({ site, record }) => [site.domain, record]));
  settleLevels(all);
  return all;
}

function settleLevels(all: Measured[]): void {
  for (const { record } of all) {
    const counts = countsTo(record);
    if (counts) record.level = levelOf(shareOf(counts));
  }
}

const overOf = (all: Measured[]): OverSite[] => all.flatMap(({ site, record }) => {
  const counts = countsTo(record);
  return counts && shareOf(counts) >= FULL ? [overSite(site.domain, record.files! + record.databases!, record.limit)] : [];
});

// --- The kernel's limits ---------------------------------------------------

function setLimits(ctx: Context, state: State, disk: StorageDisk, all: Measured[]): void {
  const wanted = new Map<string, { name: string; hard: number }>();
  const unknown = new Set<string>();
  for (const each of all) {
    const { users, used } = each;
    const held = heldTo(each);
    const room = held && roomIn(held);
    for (const user of users) {
      if (!held) unknown.add(String(user.uid));
      else if (room !== null) wanted.set(String(user.uid), { name: user.name, hard: hardLimit(used.get(user.uid)!, room) });
    }
  }
  const refused = refusals(ctx, disk.device);
  const saved = JSON.stringify(state.limits);
  for (const [uid, { name }] of wanted) {
    if (state.limits[uid]) continue;
    const { hard = 0, soft = 0 } = ctx.kernel.get(disk.device, Number(uid)) ?? {};
    state.limits[uid] = { name, hard: -1, was: { hard, soft } };
  }
  if (JSON.stringify(state.limits) !== saved) writeState(ctx, state);
  for (const [uid, limit] of Object.entries(state.limits)) {
    const next = wanted.get(uid);
    if (!next) {
      if (unknown.has(uid)) continue;
      if (refused.set(uid, limit.name, limit.was)) delete state.limits[uid];
    } else if (ctx.kernel.get(disk.device, Number(uid))?.hard !== next.hard) {
      if (refused.set(uid, next.name, { hard: next.hard, soft: 0 })) state.limits[uid] = { ...limit, ...next };
    }
  }
  note(ctx, state, "limits", refused.said());
}

/** Sets limits, one the kernel refuses stopping no other. */
function refusals(ctx: Context, device: string) {
  const names: string[] = [];
  let why = "";
  return {
    set(uid: string, name: string, limit: { hard: number; soft: number }): boolean {
      try { ctx.kernel.setHard(device, Number(uid), limit); return true; }
      catch (error) { names.push(name); why ||= errorMessage(error); return false; }
    },
    said: () => names.length ? `${some(names)}: ${why}` : "",
  };
}

/** Nobody is held, while the count is made or for good. Returns who still is, and why. */
function lift(ctx: Context, state: State, device: string): string {
  const refused = refusals(ctx, device);
  for (const [uid, { name, was }] of Object.entries(state.limits)) if (refused.set(uid, name, was)) delete state.limits[uid];
  return refused.said();
}

// --- Database users --------------------------------------------------------

/** Another database in the panel can be one a user's pattern matches too, so with it every blocked site is looked at again. */
const heldKey = ({ site, names }: Measured, rights: Right[]) => JSON.stringify([rights, site.databases.map(({ name, users }) => [name, users]), names]);

/** What a site's database users are to go without; null where that cannot be told, so nothing changes. */
function wantedOf({ record, raw, stamp, without }: Measured): Right[] | null {
  if (!record.limit) return [];
  if (record.files === null || raw === null) return null;
  const files = record.files;
  const wanted = (databases: number) => withheld(shareOf(limitsOf(record.limit, { files, databases })), without);
  // The files take at least what is in use, so under with all of them is under.
  if (!wanted(raw).length) return [];
  return record.askedStamp === stamp ? wanted(record.databases!) : null;
}

/** Settles what a site's databases take, as far as that goes without MySQL. Returns whether MySQL has to say how much of their files is free. */
function toAsk(ctx: Context, each: Measured): boolean {
  const { record, raw, stamp, without } = each;
  const settle = (asked: number) => {
    Object.assign(record, { free: 0, asked, askedStamp: asked ? stamp : "", databases: raw });
    delete record.exact;
    return false;
  };
  if (raw === null) {
    record.unsure = true;
    return false;
  }
  if (!record.limit) return settle(0);
  if (record.files === null) return false;
  const share = (databases: number) => shareOf(limitsOf(record.limit, { files: record.files!, databases }));
  if (!worthAsking(share(raw))) return settle(0);
  if (!each.big.size) return settle(ctx.now);
  const waited = ctx.now - record.asked;
  const same = record.asked > 0 && stamp === record.askedStamp;
  // A blocked site is asked about again even so: MySQL frees the room of deleted rows a while later.
  const ask = same ? without.length > 0 && waited >= ASK_AGAIN_MS / 2
    : !record.asked || without.length > 0 || share(record.databases!) >= FULL || waited >= ASK_AGAIN_MS;
  if (ask && !same) record.unsure = true;
  return ask;
}

const some = (domains: string[]) => domains.length > 3 ? `${domains.slice(0, 3).join(", ")} and ${domains.length - 3} more` : [domains.slice(0, -1).join(", "), domains.at(-1)].filter(Boolean).join(" and ");

async function holdDatabases(ctx: Context, state: State, all: Measured[], taken: TakenRights[], ask: Set<Measured>): Promise<void> {
  const refused = state.refused ??= {};
  const has = (domain: string) => taken.some((record) => record.domain === domain);
  const sites = new Map(all.map((each) => [each.site.domain, each]));
  const due = (each: Measured) => {
    const wanted = wantedOf(each);
    return ask.has(each) || taken.some((record) => isStray(record, each)) || (wanted?.length ? toTakeFrom(ctx, each, wanted) : wanted !== null && has(each.site.domain));
  };
  // First those that get something back.
  const rank = (each: Measured) => wantedOf(each)?.length === 0 ? 0 : each.without.length ? 1 : 2;
  const domains = [...new Set(taken.map(({ domain }) => domain).filter((domain) => !sites.has(domain))), ...all.filter(due).sort((a, b) => rank(a) - rank(b)).map(({ site }) => site.domain)];
  for (const domain of Object.keys(refused)) if (!domains.includes(domain)) delete refused[domain];
  if (domains.length || state.older) await askServer();
  else note(ctx, state, "mysql", "");
  for (const { site, record } of all) {
    record.blocked = has(site.domain);
    if (wantedOf(sites.get(site.domain)!)?.length === 0) { delete record.held; delete record.open; }
    if (refused[site.domain]) record.problem ||= "MySQL gave no answer about its databases";
  }
  const names = Object.keys(refused);
  note(ctx, state, "refused", names.length ? `The databases of ${some(names)} stay as they are. ${refused[names[0]!]!.why}` : "");
  const open = all.filter(({ record }) => record.open);
  note(ctx, state, "open", open.length ? `${some(open.map(({ site }) => site.domain))} ${open.length === 1 ? "is" : "are"} far over the limit, but new data can still be added: ${open[0]!.record.open!.why}.` : "");

  async function askServer(): Promise<void> {
    if (state.problems.mysql && ctx.now - (state.mysqlTried ?? 0) < TRY_AGAIN_MS) return;
    const now = domains.filter((domain) => ctx.now - (refused[domain]?.at ?? 0) >= TRY_AGAIN_MS);
    if (!now.length && !state.older) return;
    state.mysqlTried = ctx.now;
    const changed = new Set(state.older?.changed);
    saveBefore(ctx, state, now, now.flatMap((domain) => [...taken.filter((record) => record.domain === domain).map(({ user }) => user), ...sites.get(domain)?.site.databases.flatMap(({ users }) => users.map(({ name }) => name)) ?? []]));
    try {
      const server = await ctx.server();
      let slow = 0;
      for (const domain of now) {
        try {
          await settleSite(ctx, server, taken, domain, sites.get(domain), ask, changed);
          delete refused[domain];
        } catch (error) {
          if (isLost(error) || (error instanceof DatabaseError && error.kind === "slow" && ++slow > 1)) throw error;
          refused[domain] = { at: ctx.now, why: errorMessage(error) };
        }
      }
      await endOlder(state, server, changed);
      note(ctx, state, "mysql", "");
    } catch (error) {
      if (changed.size) state.older = withChanged(state, changed);
      note(ctx, state, "mysql", `Databases are only counted now, not blocked or unblocked. ${errorMessage(error)}`);
    }
  }
}

const withChanged = ({ older }: State, users: Iterable<string>): State["older"] => ({ ids: {}, users: [], ...older, changed: [...new Set([...older?.changed ?? [], ...users])] });

/** Before MySQL is asked, which can take its time. Should this stop halfway, these sites and the connections of `users` are looked at anew. */
function saveBefore(ctx: Context, state: State, domains: string[], users: string[]): void {
  const sites = Object.fromEntries(Object.entries(state.sites).map(([domain, record]) => [domain, domains.includes(domain) ? { ...record, held: undefined } : record]));
  writeState(ctx, { ...state, sites, older: withChanged(state, users) });
}

const isLost = (error: unknown) => error instanceof DatabaseError && error.kind === "lost";
/** Of a database the site no longer has. */
const isStray = (record: TakenRights, { site }: Measured) => record.domain === site.domain && !site.databases.some(({ name }) => name === record.database);
const toTakeFrom = (ctx: Context, each: Measured, wanted: Right[]) =>
  each.site.databases.length > 0 && each.record.held !== heldKey(each, wanted) && ctx.now - (each.record.open?.at ?? 0) >= TRY_AGAIN_MS;

/** Everything MySQL is needed for with one site, or with one that is gone. */
async function settleSite(ctx: Context, server: DatabaseServer, taken: TakenRights[], domain: string, each: Measured | undefined, ask: Set<Measured>, changed: Set<string>): Promise<void> {
  if (each && ask.has(each)) {
    let free = 0;
    for (const [database, tables] of each.big) free += await server.free(database, tables);
    const databases = Math.max(0, each.raw! - free);
    Object.assign(each.record, { free, asked: ctx.now, askedStamp: each.stamp, databases, exact: databases });
    delete each.record.unsure;
    settleLevels([each]);
  }
  const wanted = each ? wantedOf(each) : [];
  const goes = taken.filter((record) => record.domain === domain && (wanted?.length === 0 || (each && isStray(record, each))));
  await giveAll(ctx, server, taken, goes, changed);
  if (each && wanted?.length && toTakeFrom(ctx, each, wanted)) await takeFrom(ctx, server, taken, each, wanted, changed);
}

async function takeFrom(ctx: Context, server: DatabaseServer, taken: TakenRights[], each: Measured, wanted: Right[], changed: Set<string>): Promise<void> {
  const { site, record: known } = each;
  // Known again only at the end, as it may stop halfway with some of it done.
  delete known.held;
  const open = new Map<string, string>();
  let took = false;
  for (const { name: database, users } of site.databases) {
    const names = users.map(({ name }) => name);
    const others = each.others();
    const rows = await server.grants(database, names);
    for (const record of taken.filter((one) => one.domain === site.domain && one.database === database && !rows.some((row) => sameUser(row, one)))) {
      const row = await emptyRow(server, record);
      if (row) rows.push(row);
    }
    for (const row of rows) {
      const index = taken.findIndex((record) => sameUser(record, row));
      // Of another site, as anybody can make one the panel does not have, and so never be blocked.
      const shared = others.some(reaches(row.pattern));
      if (shared || !usableRow(row)) {
        const has = taken[index]?.had ?? row.rights;
        if (index >= 0) await giveBack(ctx, server, taken, taken[index]!, changed);
        if (wanted.some((right) => has.includes(right))) open.set(row.user, shared ? "has rights that also reach another site's database" : "has a host name that cannot be used here");
        continue;
      }
      const { grant, record, revoke } = toTake(row, wanted, taken[index], { domain: site.domain, database });
      if (grant.length || revoke.length) changed.add(row.user);
      if (grant.length) await server.grant(row, grant);
      const before = JSON.stringify(taken);
      if (index >= 0) taken.splice(index, 1, ...record ? [record] : []);
      else if (record) taken.push(record);
      if (JSON.stringify(taken) !== before) writeRights(ctx, taken);
      if (!revoke.length) continue;
      await server.revoke(row, revoke);
      took = true;
    }
    for (const { user, why } of await server.writers(database, names)) if (!open.has(user)) open.set(user, why);
  }
  if (took) log.warn(`storage limits: the databases of ${site.domain} take no new data, as it is far over its storage`);
  delete known.open;
  if (open.size) known.open = { at: ctx.now, why: [...open].slice(0, 3).map(([user, why]) => `${user} ${why}`).join("; ") };
  else known.held = heldKey(each, wanted);
}

/** The row of a user we took everything from, which MySQL has dropped. Undefined for one that is gone, or that somebody else took more from. */
async function emptyRow(server: DatabaseServer, record: TakenRights): Promise<GrantRow | undefined> {
  const { pattern, user, host } = record;
  return emptied(record) && await server.exists(user, host) ? { pattern, user, host, rights: [] } : undefined;
}

/** Gives back what one user lost, and forgets it only then. */
async function giveBack(ctx: Context, server: DatabaseServer, taken: TakenRights[], record: TakenRights, changed: Set<string>): Promise<void> {
  const row = (await server.grants(record.database, [record.user])).find((each) => sameUser(each, record)) ?? await emptyRow(server, record);
  const rights = toGive(row, record);
  if (row && rights.length) {
    changed.add(row.user);
    await server.grant(row, rights);
  } else if (row && !asWeLeftIt(row, record)) log.warn(`storage limits: the database user ${record.user} was changed while its site was full, so its rights stay as they are now`);
  taken.splice(taken.indexOf(record), 1);
  writeRights(ctx, taken);
}

/** Tries each, so one that MySQL refuses keeps no other waiting, and then throws the first error. */
async function giveAll(ctx: Context, server: DatabaseServer, taken: TakenRights[], goes: TakenRights[], changed: Set<string>): Promise<void> {
  const wrong: unknown[] = [];
  for (const record of goes) {
    try { await giveBack(ctx, server, taken, record, changed); }
    catch (error) {
      if (isLost(error)) throw error;
      wrong.push(error);
    }
  }
  if (wrong.length) throw wrong[0];
}

/**
 * An open connection keeps the rights it was opened with, so one that a program
 * keeps is closed after a change, and opens anew. The rest get ten minutes to
 * be idle once.
 */
async function endOlder(state: State, server: DatabaseServer, changed: Set<string>): Promise<void> {
  const before = state.older;
  if (!changed.size && !before) return;
  const users = [...new Set([...changed, ...before?.users ?? []])];
  const ids: Record<string, number> = {};
  for (const { id, user, idle, seconds } of await server.connections(users)) {
    const waited = before?.ids[id];
    if (waited === undefined && !changed.has(user)) continue;
    const tries = waited === undefined ? 0 : waited + 1;
    if (tries >= END_TRIES || (idle && (tries || seconds >= KEPT_OPEN_S))) await server.end(id);
    else ids[id] = tries;
  }
  if (Object.keys(ids).length) state.older = { ids, users };
  else delete state.older;
}

/** The same with no check to come: those that wait for their turn, and all of a user changed just now, get five seconds. */
async function endNow(ctx: Context, server: DatabaseServer, changed: Set<string>, older: State["older"]): Promise<void> {
  const users = [...new Set([...changed, ...older?.users ?? []])];
  const ids = new Set((await server.connections(users)).filter(({ id, user }) => changed.has(user) || older?.ids[id] !== undefined).map(({ id }) => id));
  for (let left = 10; ids.size && left >= 0; left--) {
    const open = (await server.connections(users)).filter(({ id }) => ids.has(id));
    for (const { id, idle, seconds } of open) if (!left || (idle && seconds > 1)) await server.end(id);
    if (!open.length || !left) return;
    await ctx.wait(500);
  }
}

// --- What counts for nobody -------------------------------------------------

/**
 * Data that a site's database user can keep where no count has it: a database
 * the grant's `_` reaches and the panel does not have, and tables in a shared
 * tablespace or another folder. Only said, once an hour: whose the first is
 * nobody can tell, and how much the second take MySQL only estimates.
 */
async function lookOutside(ctx: Context, state: State, all: Measured[]): Promise<void> {
  if (ctx.now < (state.lookAt ?? 0)) return;
  state.lookAt = ctx.now + LOOK_AGAIN_MS;
  const held = all.filter(({ site, record }) => record.limit && site.databases.length);
  const found: { bytes: number; text: string }[] = [];
  try {
    const dataDir = ctx.options.dataDir ?? mysqlDataDir(ctx.run);
    const others = held.length ? otherDatabases(dataDir, new Set(all.flatMap(({ site }) => site.databases.map(({ name }) => name)))) : [];
    if (others.length) {
      const patterns = held.flatMap(({ site }) => site.databases.filter(({ name }) => name.includes("_")).map(({ name }) => ({ domain: site.domain, reaches: reaches(name) })));
      for (const name of others.slice(0, LOOK_AT)) {
        const domains = [...new Set(patterns.filter((pattern) => pattern.reaches(name)).map(({ domain }) => domain))];
        if (!domains.length) continue;
        const { bytes } = databaseFiles(dataDir, name);
        if (bytes >= WORTH_SAYING) found.push({ bytes, text: `${gigabytes(bytes)} in the database ${name}, which is not in CloudPanel and which ${some(domains)} can fill` });
      }
    }
    if (held.length) {
      const server = await ctx.server();
      const tables = new Map<string, string[]>();
      for (const { database, table } of await server.tables(held.flatMap(({ site }) => site.databases.map(({ name }) => name)))) {
        const list = tables.get(database);
        if (list) list.push(table);
        else tables.set(database, [table]);
      }
      for (const { site } of held) {
        let [bytes, count] = [0, 0];
        for (const { name } of site.databases) {
          const has = tables.get(name);
          if (!has) continue;
          try {
            const away = tablesElsewhere(dataDir, name, has);
            count += away.length;
            if (away.length) bytes += await server.size(name, away.slice(0, LOOK_AT));
          } catch (error) {
            // One database stops no other.
            if (isLost(error)) throw error;
            log.warn(`storage limits: ${name}: ${errorMessage(error)}`);
          }
        }
        // Whatever the size, which is a guess that a table's own options can keep too small.
        if (count) found.push({ bytes, text: `${count} ${count === 1 ? "table" : "tables"} of ${site.domain} outside its databases' folders, about ${gigabytes(bytes)}` });
      }
    }
  } catch (error) {
    // What was said stands until the next look.
    log.warn(`storage limits: could not look for data that counts for no site: ${errorMessage(error)}`);
    return;
  }
  found.sort((a, b) => b.bytes - a.bytes);
  note(ctx, state, "outside", found.length ? `This counts for no site: ${found.slice(0, 3).map(({ text }) => text).join("; ")}${found.length > 3 ? `; and ${found.length - 3} more` : ""}.` : "");
}

// --- The check -------------------------------------------------------------

/** What a site writes while quotas are off is not in the kernel's count, whatever becomes of them next. */
function miss(state: State): void {
  if (state.disk?.made === "file") state.counted = false;
}

/** The disk with quotas on, put back on where they are off; null where they cannot be. */
function holdDisk(ctx: Context, state: State): StorageDisk | null {
  const disk = storageDisk(ctx.run, ctx.options.disk, state.disk);
  if ("why" in disk) { note(ctx, state, "disk", disk.why); return null; }
  if (state.disk && state.disk.target !== disk.target) { note(ctx, state, "disk", "/home is on another disk now. Switch storage limits off and on again."); return null; }
  if (!state.disk) return null;
  if (disk.state !== "on") {
    if (state.problems.disk && ctx.now - (state.diskTried ?? 0) < TRY_AGAIN_MS) return null;
    state.diskTried = ctx.now;
    // Saved first, so that no crash can leave an empty count that passes for a good one.
    miss(state);
    writeState(ctx, state);
    try {
      switchOn(disk, state.disk, ctx.run, false, ctx.options.disk);
      disk.state = "on";
    } catch (error) {
      note(ctx, state, "disk", `Quotas are off, so no files are held: ${errorMessage(error)}`);
      return null;
    }
  }
  note(ctx, state, "disk", "");
  return disk;
}

/** Starts a count where one is missing; `disk` is null while quotas cannot be on, which a count would not change. */
function recount(ctx: Context, state: State, disk: StorageDisk | null): void {
  if (state.counted || state.stage === "off" || (state.disk && !disk) || ctx.now - (state.countFailed ?? 0) < COUNT_AGAIN_MS || liveJob(ctx)) return;
  try { queueCount(ctx); }
  catch (error) { countFailed(ctx, state, error); }
}

function countFailed(ctx: Context, state: State, error: unknown): void {
  state.countFailed = ctx.now;
  note(ctx, state, "count", `The files could not be counted, so no files are held: ${errorMessage(error)}`);
}

async function check(ctx: Context, state: State, limits: StorageLimits, databases: boolean): Promise<Measured[]> {
  const disk = holdDisk(ctx, state);
  // Limits from before belong to a count that no longer holds.
  if (disk && !state.counted) note(ctx, state, "limits", lift(ctx, state, disk.device));
  recount(ctx, state, disk);
  const taken = state.taken = readRights(ctx, state);
  const all = measure(ctx, state, disk, limits, taken);
  const ask = new Set(all.filter((each) => toAsk(ctx, each)));
  settleLevels(all);
  state.checkedAt = ctx.now;
  if (state.stage !== "on") { writeState(ctx, state); return all; }
  const holdFiles = () => { if (disk && state.counted) setLimits(ctx, state, disk, all); };
  holdFiles();
  if (databases) {
    await holdDatabases(ctx, state, all, taken, ask);
    holdFiles();
    // Saved first: it is the slower part, and nothing waits for it.
    writeState(ctx, state);
    await lookOutside(ctx, state, all);
  }
  tellOf(ctx, state, all);
  writeState(ctx, state);
  return all;
}

/** What the timer runs. A change on the page holds the lock only briefly, so it is not waited for long. */
export async function checkStorage(limits: () => StorageLimits, options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  await underLock(ctx, 10, async () => {
    const state = readState(ctx);
    if (state.stage !== "off") await check(ctx, state, limits(), true);
  });
}

/** After a change of limits: the files at once, the databases in the background. Never fails what was changed. */
export async function applyStorage(limits: StorageLimits, options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  try {
    await underLock(ctx, 5, async () => {
      const state = readState(ctx);
      if (state.stage !== "off") await check(ctx, state, limits, false);
    });
  } catch (error) {
    log.warn(`storage limits follow at the next check: ${errorMessage(error)}`);
  }
  kick(ctx);
}

const kick = (ctx: Context) => { if (existsSync(`${ctx.paths.systemdDir}/${SERVICE}`)) ctx.run("systemctl", ["start", "--no-block", SERVICE]); };

// --- Who would be over -----------------------------------------------------

/** Refuses a change of limits that puts sites over at once, naming them, unless each is in `known`. */
export function confirmOver(before: StorageLimits, after: StorageLimits, known: string[], options?: StorageOptions): void {
  const ctx = context(options);
  const state = readState(ctx);
  if (state.stage !== "on") return;
  const over = Object.entries(state.sites).flatMap(([domain, record]): OverSite[] => {
    const limit = after.get(domain) ?? 0;
    const was = before.get(domain) ?? 0;
    if (!limit || limit === was || record.files === null || record.databases === null) return [];
    const used = record.files + record.databases;
    // Raising the limit of a site that is over makes nothing worse.
    return used >= limit * FULL && !(was && limit > was) ? [overSite(domain, used, limit)] : [];
  });
  refuseUnknown(over, known);
}

function refuseUnknown(over: OverSite[], known: string[]): void {
  if (over.some(({ domain }) => !known.includes(domain))) {
    failAction(`over their storage at once: ${over.map(({ domain, text }) => `${domain} (${text})`).join(", ")}`, { over });
  }
}

// --- Telling the administrators --------------------------------------------

function tellOf(ctx: Context, state: State, all: Measured[]): void {
  let due = false;
  for (const { record } of all) {
    const counts = countsTo(record);
    if (!counts || record.unsure) continue;
    const { tell, told } = telling(record.told, shareOf(counts), ctx.now);
    due ||= tell;
    if (told) record.told = told;
    else delete record.told;
  }
  if (!due || ctx.now - (state.mailTried ?? 0) < MAIL_AGAIN_MS) return;
  state.mailTried = ctx.now;
  // In a unit of its own: nothing here waits for mail.
  try {
    (ctx.options.queueMail ?? (() => queueAddonPass({ addon: "resource-limits", verb: "mail-storage", description: "Tell the administrators of a site near its storage limit", runtime: 300 })))();
  } catch (error) { log.warn(`storage limits: ${errorMessage(error)}`); }
}

export interface NearSite extends OverSite { databases: number }

/** Sends one email about the sites nobody was told of. `send` returns whether it is on its way; when not, they are due again. */
export async function mailStorage(send: (sites: NearSite[]) => boolean, options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  const due = (state: State) => state.stage !== "on" ? [] : Object.entries(state.sites).flatMap(([domain, record]): NearSite[] => {
    const counts = countsTo(record);
    return counts && !record.unsure && telling(record.told, shareOf(counts), ctx.now).tell ? [{ ...overSite(domain, record.files! + record.databases!, record.limit), databases: record.databases! }] : [];
  });
  const sites = due(readState(ctx));
  if (!sites.length || !send(sites)) return;
  await underLock(ctx, 60, async () => {
    const state = readState(ctx);
    for (const { domain } of sites) if (state.sites[domain]) state.sites[domain].told = { at: ctx.now };
    writeState(ctx, state);
  });
}

// --- Counting, as a job ----------------------------------------------------

const countJob = (ctx: Context, id: string): CountJobView => {
  const dir = jobDir(ctx.paths.jobsDir, id);
  return { id, ...jobCommonFields(dir), ...jobSiteProgress(dir) };
};
export const readCountJob = (id: string, options?: StorageOptions) => {
  const job = countJob(context(options), id);
  return job.state ? job : null;
};
export const countJobsDir = (options?: StorageOptions) => context(options).paths.jobsDir;

/** With a job of ours that a test runs itself, only the record says whether it goes on. */
const liveJob = (ctx: Context) => listJobIds(ctx.paths.jobsDir).find((id) => ctx.options.startJob
  ? ["queued", "running"].includes(jobGet(jobDir(ctx.paths.jobsDir, id), "state")) : jobIsLive("resource-limits", ctx.paths.jobsDir, id));

function queueCount(ctx: Context): string {
  return queueJob({
    addon: "resource-limits", jobsDir: ctx.paths.jobsDir, fields: {}, description: "clp-addons: count every site's files for the storage limits",
    actionBinary: ctx.paths.actionBinary, runtimeSeconds: COUNT_SECONDS, start: ctx.options.startJob,
  });
}

/** systemd's half: switches quotas on, counts, and then holds the sites, unless one would be over at once. */
export async function runCount(id: string, limits: () => StorageLimits, options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  await runSiteJob(jobDir(ctx.paths.jobsDir, id), "Counting", async (progress) => {
    try {
      const disk = await underLock(ctx, 60, async () => {
        const state = readState(ctx);
        if (state.stage === "off") failAction("storage limits were switched off");
        const found = storageDisk(ctx.run, ctx.options.disk, state.disk);
        if ("why" in found) failAction(found.why);
        const first = !state.disk;
        state.disk = plannedChange(found, state.disk);
        state.counted = false;
        writeState(ctx, state);
        applyUnits(ctx, state);
        switchOn(found, state.disk, ctx.run, first, ctx.options.disk);
        found.state = "on";
        const still = lift(ctx, state, found.device);
        writeState(ctx, state);
        if (still) failAction(still);
        return { ...found, count: state.disk.made === "file", owners: state.owners ?? {} };
      });
      let unseen = 0;
      if (disk.count) {
        const sites = sitesOf(ctx);
        const users = new Set(sites.flatMap((site) => site.users.map(({ uid }) => uid)));
        const left = Object.keys(disk.owners).map(Number).filter((uid) => !users.has(uid)).map((uid) => ({ uid, home: "" }));
        unseen = await countFiles(disk, [...sites, ...left.length ? [{ domain: "removed users", users: left }] : []], progress, ctx.kernel, ctx.options.walk);
        // The state may be on another disk, and must not have the count before this one does.
        requireSuccess(ctx.run("sync", ["-f", disk.target]), "the count could not be saved");
      }
      ctx.now = (options?.now ?? Date.now)();
      await underLock(ctx, 60, async () => {
        const state = readState(ctx);
        if (state.stage === "off") failAction("storage limits were switched off");
        state.counted = true;
        delete state.failure;
        delete state.countFailed;
        note(ctx, state, "count", "");
        note(ctx, state, "unseen", unseen ? `The count did not find ${gigabytes(unseen)} of what is on the disk, so a site can have more than it shows. Files were moved while they were counted, or something else keeps them. To count again, switch the limits off and on.` : "");
        if (state.stage === "counting") {
          const all = measure(ctx, state, disk, limits(), []);
          state.stage = overOf(all).length ? "review" : "on";
        }
        await check(ctx, state, limits(), false);
      });
      kick(ctx);
      return {};
    } catch (error) {
      ctx.now = (options?.now ?? Date.now)();
      await underLock(ctx, 60, async () => {
        const state = readState(ctx);
        if (state.stage === "counting") return undo(ctx, state, { failure: errorMessage(error) });
        if (state.stage === "off") return;
        countFailed(ctx, state, error);
        writeState(ctx, state);
      });
      throw error;
    }
  });
}

// --- On and off ------------------------------------------------------------

const unitsWanted = (state: State) => state.stage === "off" ? [] : state.disk?.made ? [SERVICE, TIMER, BOOT] : [SERVICE, TIMER];

/** Puts the timer and the boot step in the state they belong; returns whether anything changed. */
function applyUnits(ctx: Context, state: State): boolean {
  const wanted = unitsWanted(state);
  const at = (name: string) => `${ctx.paths.systemdDir}/${name}`;
  const gone = Object.keys(STORAGE_UNITS).filter((name) => !wanted.includes(name) && existsSync(at(name)));
  const stale = wanted.filter((name) => regularText(at(name)) !== STORAGE_UNITS[name]);
  const idle = wanted.length > 0 && !ctx.run("systemctl", ["is-active", TIMER]).ok;
  if (!gone.length && !stale.length && !idle) return false;
  if (gone.length) {
    const enabled = gone.filter((name) => name !== SERVICE);
    if (enabled.length) ctx.run("systemctl", ["disable", "--now", ...enabled]);
    for (const name of gone) rmSync(at(name), { force: true });
  }
  for (const name of stale) writeFileAtomic(at(name), STORAGE_UNITS[name]!, { mode: 0o644, createParent: true });
  if (gone.length || stale.length) daemonReload(ctx.run);
  if (!wanted.length) return true;
  requireSuccess(ctx.run("systemctl", ["enable", ...wanted.filter((name) => name !== SERVICE)]), "the check for storage limits could not be switched on");
  requireSuccess(ctx.run("systemctl", ["restart", TIMER]), "the check for storage limits could not be started");
  return true;
}

function stopCount(ctx: Context): void {
  const id = liveJob(ctx);
  if (!id || id === ownJob()) return;
  ctx.run("systemctl", ["stop", jobUnitName("resource-limits", id)]);
  const dir = jobDir(ctx.paths.jobsDir, id);
  jobSet(dir, "error", "it was switched off");
  jobSet(dir, "state", "failed");
}
/** The job this process runs, which must not stop itself. */
const ownJob = () => /--job (\S+)/.exec(process.argv.join(" "))?.[1];

/** Takes everything back: rights first, since only they can fail, and then nothing was changed. */
async function undo(ctx: Context, state: State, leave: Pick<State, "failure" | "resume"> = {}): Promise<void> {
  const taken = state.taken = readRights(ctx, state);
  if (taken.length || state.older) {
    const changed = new Set(state.older?.changed);
    const domains = taken.map(({ domain }) => domain);
    saveBefore(ctx, state, domains, taken.map(({ user }) => user));
    let why: unknown;
    try {
      const server = await ctx.server();
      await giveAll(ctx, server, taken, [...taken], changed).catch((error) => { why = error; });
      if (!taken.length) await endNow(ctx, server, changed, state.older);
    } catch (error) { why = error; }
    if (why && !taken.length) log.warn(`storage limits: a connection from before may keep its old rights until it ends: ${errorMessage(why)}`);
    if (taken.length) {
      // Those that got theirs back are looked at anew, as the limits stay on.
      for (const domain of domains) delete state.sites[domain]?.held;
      if (changed.size) state.older = withChanged(state, changed);
      writeState(ctx, state);
      failAction(`${taken.length === 1 ? "A database user has" : `${taken.length} database users have`} rights to get back first, so storage limits stay on. ${errorMessage(why)}`);
    }
  }
  stopCount(ctx);
  const disk = storageDisk(ctx.run, ctx.options.disk, state.disk);
  if (!("why" in disk) && state.disk && disk.target === state.disk.target) {
    const still = disk.state === "on" ? lift(ctx, state, disk.device) : "";
    if (still) throw new Error(still);
    switchOff(disk, state.disk, ctx.run, ctx.kernel);
  }
  const next = { ...emptyState(), ...leave };
  applyUnits(ctx, next);
  writeState(ctx, next);
  removeRights(ctx);
}

/** The switch. `known` names the sites whoever switches it on has seen to be over. */
export async function setStorage(on: boolean, known: string[], limits: StorageLimits, options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  await underLock(ctx, 60, async () => {
    if (!existsSync(ctx.paths.enabledConfig)) failAction("Resource Limits is disabled");
    const state = readState(ctx);
    if (!on) return state.stage === "off" ? undefined : undo(ctx, state);
    if (state.stage === "off") return start(ctx, state);
    if (state.stage !== "review") return;
    refuseUnknown(overOf(await check(ctx, state, limits, false)), known);
    state.stage = "on";
    await check(ctx, state, limits, false);
  });
  if (on) kick(ctx);
}

function start(ctx: Context, state: State): void {
  const disk = storageDisk(ctx.run, ctx.options.disk, state.disk);
  if ("why" in disk) failAction(`Storage limits are not possible here. ${disk.why}`);
  const next: State = { ...emptyState(), stage: "counting" };
  writeState(ctx, next);
  try {
    queueCount(ctx);
  } catch (error) {
    writeState(ctx, emptyState());
    throw error;
  }
}

/** Before the addon is disabled. Fails, and so keeps it enabled, when a database user could not get its rights back. */
export async function withdrawStorage(options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  await underLock(ctx, 60, async () => {
    const state = readState(ctx);
    if (state.stage !== "off" || savedRights(ctx, state).taken.length) await undo(ctx, state, state.stage !== "off" || state.resume ? { resume: true } : {});
  });
}

/** Whether there is anything to take back or to go on with, for the hooks that cannot wait for a promise. */
export function storageKept(options?: StorageOptions): "used" | "resume" | null {
  const ctx = context(options);
  const state = readState(ctx);
  return state.stage !== "off" || savedRights(ctx, state).taken.length ? "used" : state.resume ? "resume" : null;
}

/** Whether sites are held to their limits now. */
export const storageOn = (options?: StorageOptions): boolean => readState(context(options)).stage === "on";

/** After the addon is enabled again: counted anew, as nobody counted meanwhile. */
export async function resumeStorage(options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  await underLock(ctx, 60, async () => {
    const state = readState(ctx);
    if (state.stage === "off" && state.resume) start(ctx, state);
  });
}

/** Repair's part: the units, rights left behind by a crash, and limits that a disabling which then failed switched off. */
export async function storageUpkeep(options?: StorageOptions): Promise<string | null> {
  const ctx = context(options);
  pruneJobs({ addon: "resource-limits", jobsDir: ctx.paths.jobsDir, retentionDays: JOB_DAYS, stuckMessage: "the count stopped without a result" });
  try {
    return await underLock(ctx, 2, async () => {
      const state = readState(ctx);
      const { taken, healed } = savedRights(ctx, state);
      if (state.stage === "off" && taken.length) {
        await undo(ctx, state, state.resume ? { resume: true } : {});
        return "database rights given back";
      }
      if (state.stage === "off") {
        removeRights(ctx);
        if (state.resume && existsSync(ctx.paths.enabledConfig)) {
          start(ctx, state);
          return "storage limits are being switched on again";
        }
      } else {
        if (healed) writeRights(ctx, taken);
        // Whoever repairs has put right what stood in the way, so the next check tries everything at once.
        for (const key of ["mysqlTried", "diskTried", "refused", "lookAt"] as const) delete state[key];
        for (const { open } of Object.values(state.sites)) if (open) open.at = 0;
        writeState(ctx, state);
      }
      return applyUnits(ctx, state) ? "storage limits put right" : healed ? "the record of taken database rights put right" : null;
    });
  } catch (error) {
    // The check that is running does the same, and the next repair the rest.
    if (errorMessage(error) === BUSY) return null;
    throw error;
  }
}

/** At boot, before anything writes as a site's user: quotas go on where they were, with the count they had. */
export async function bootStorage(options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  await underLock(ctx, 10, async () => {
    const state = readState(ctx);
    if (state.stage === "off" || !state.disk) return;
    const disk = storageDisk(ctx.run, ctx.options.disk, state.disk);
    if (!("why" in disk) && (disk.state === "on" || disk.target !== state.disk.target)) return;
    // Started by hand later on, it cannot know what was written before.
    const late = ctx.run("systemctl", ["is-active", "--quiet", "local-fs.target"]).ok;
    const { counted } = state;
    miss(state);
    writeState(ctx, state);
    if ("why" in disk) throw new Error(disk.why);
    if (!switchOn(disk, state.disk, ctx.run, false, ctx.options.disk) || late || !counted) return;
    state.counted = true;
    writeState(ctx, state);
  });
}

// --- What the page and Setup show ------------------------------------------

export function storageView(options?: StorageOptions): StorageView {
  const ctx = context(options);
  let state: State;
  try { state = readState(ctx); } catch (error) {
    return { stage: "off", problems: [errorMessage(error)], unsupported: errorMessage(error), job: null, recounting: false, over: [], sites: {} };
  }
  const { stage } = state;
  const support = stage === "off" ? storageDisk(ctx.run, ctx.options.disk, state.disk) : null;
  const id = stage === "off" || state.counted ? undefined : liveJob(ctx);
  const problems = Object.values(state.problems).map(({ why }) => why);
  if (stage === "on" && ctx.now - state.checkedAt > STOPPED_MS && state.counted) problems.push("The check that runs every minute has stopped.");
  return {
    stage, problems, job: id ? countJob(ctx, id) : null, recounting: stage === "on" && !state.counted,
    ...support && "why" in support ? { unsupported: support.why } : {}, ...state.failure ? { failure: state.failure } : {},
    over: stage === "review" ? Object.entries(state.sites).flatMap(([domain, { files, databases, limit, level }]) => level === "full" ? [overSite(domain, files! + databases!, limit)] : []) : [],
    sites: Object.fromEntries(Object.entries(state.sites).map(([domain, { files, databases, limit, level, blocked, open, problem }]) =>
      [domain, { files, databases, limit, level, blocked, ...open ? { open: open.why } : {}, ...problem ? { problem } : {} }])),
  };
}

export function storageNeeds(options?: StorageOptions): ActionNeeded[] {
  const ctx = context(options);
  const href = "/addons/resource-limits/#storage-limits";
  let state: State;
  try { state = readState(ctx); } catch (error) { return [{ title: "Storage limits have stopped", reason: errorMessage(error), href }]; }
  if (state.stage !== "on") return [];
  if (ctx.now - state.checkedAt > STOPPED_MS) return [{ title: "Storage limits have stopped", reason: "Nothing has checked the sites for ten minutes.", href }];
  return Object.values(state.problems).filter(({ since }) => ctx.now - since >= LASTING_MS).map(({ why }) => ({ title: "Storage limits are not held", reason: why, href }));
}
