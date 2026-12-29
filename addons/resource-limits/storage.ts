/**
 * A storage limit per site, files and databases together. The kernel holds the
 * files, through Linux quotas; a check every minute sets those again as the
 * databases grow, and takes from a site's database users what adds data once it
 * is well over. See docs/decisions/resource-limits.md#storage-limits.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { failAction } from "../../lib/action";
import type { ActionNeeded } from "../../lib/addon-definition";
import { writeFileAtomic } from "../../lib/atomic-write";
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
import { databaseFiles, mysqlDataDir, readSitesOnDisk, STORAGE_STATE_FILE, type SiteOnDisk } from "../../lib/site-storage";
import { daemonReload } from "../../lib/systemd";
import { OWNER_ONLY, readTrustedJsonFile, regularText } from "../../lib/trusted-file";
import { countFiles, plannedChange, storageDisk, switchOff, switchOn, walkTree, type DiskChange, type StorageDisk, type StorageDiskOptions } from "./storage-disk";
import {
  asWeLeftIt, openDatabaseServer, sameUser, toGive, toTake, usableName, type DatabaseServer, type TakenRights,
} from "./storage-mysql";
import {
  FULL, hardLimit, levelOf, limitsOf, roomIn, shareOf, telling, usedText, withheld, worthAsking, type Right, type StorageLevel, type Told,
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
After=systemd-remount-fs.service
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
/** While MySQL does not answer. */
const TRY_AGAIN_MS = 5 * MINUTE;
/** Idle this long, a connection is one a program keeps, not a request between two queries. */
const KEPT_OPEN_S = 30;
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
  limit: number;
  level: StorageLevel;
  blocked: boolean;
  /** Free space inside its databases' files, when MySQL was asked, and the files then. */
  free: number;
  asked: number;
  askedStamp: string;
  /** The database users and what they go without, once that is done. */
  held?: string;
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
  problems: Partial<Record<"disk" | "mysql" | "sites", Problem>>;
  /** Connections from before a change, which keep the rights they were opened with. */
  older?: { ids: number[]; users: string[]; tries: number };
  /** Why the last try to switch it on failed. */
  failure?: string;
  mailTried?: number;
  mysqlTried?: number;
  /** Set while the addon is off, to go on when it is enabled again. */
  resume?: true;
}

export interface OverSite { domain: string; used: number; limit: number; /** Both, as the page says them. */ text: string }
const overSite = (domain: string, used: number, limit: number): OverSite => ({ domain, used, limit, text: usedText(used, limit) });
export interface CountJobView extends JobCommonFields, JobSiteProgress { id: string }
export interface StorageSiteView { files: number | null; databases: number | null; limit: number; level: StorageLevel; blocked: boolean; problem?: string }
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
    kernel: options.disk?.kernel ?? quotaKernel, server: options.server ?? (() => openDatabaseServer(run)),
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

const save = (file: string, value: unknown) => writeFileAtomic(file, `${JSON.stringify(value)}\n`, { mode: 0o600, createParent: true });
const writeState = (ctx: Context, state: State) => save(ctx.paths.stateFile, state);

function readRights(ctx: Context): TakenRights[] {
  const saved = trusted(ctx, ctx.paths.rightsFile);
  if (!saved) return [];
  if (saved.version !== 1 || !Array.isArray(saved.taken)) throw new Error(`${ctx.paths.rightsFile} is malformed`);
  return saved.taken as TakenRights[];
}

function writeRights(ctx: Context, taken: TakenRights[]): void {
  if (taken.length) save(ctx.paths.rightsFile, { version: 1, taken });
  else rmSync(ctx.paths.rightsFile, { force: true });
}

const underLock = <T>(ctx: Context, seconds: number, body: () => Promise<T>) =>
  withFileLock(ctx.paths.lockFile, seconds, "storage limits are being checked", body);

function note(ctx: Context, state: State, key: keyof State["problems"], why: string): void {
  if (!why) { delete state.problems[key]; return; }
  if (!state.problems[key]) log.warn(`storage limits: ${why}`);
  state.problems[key] = { since: state.problems[key]?.since ?? ctx.now, why };
}

// --- Measuring -------------------------------------------------------------

interface Measured {
  site: SiteOnDisk;
  record: SiteRecord;
  /** By uid. */
  used: Map<number, number>;
  /** All of its databases' files, and which of them can have room inside; null when they could not be read. */
  raw: number | null;
  stamp: string;
  big: Map<string, Record<string, number>>;
}

const sitesOf = (ctx: Context) => withPanelDb(ctx.paths.panelDb, (db) => readSitesOnDisk(db, readUnixAccounts(ctx.paths.passwd)));
const heldTo = (record: SiteRecord) => record.files === null || record.databases === null ? null : limitsOf(record.limit, { files: record.files, databases: record.databases });

function measure(ctx: Context, state: State, disk: StorageDisk | null, limits: StorageLimits, blocked: Set<string>): Measured[] {
  const dataDir = ctx.options.dataDir ?? mysqlDataDir(ctx.run);
  const dev = disk ? statSync(disk.target, { throwIfNoEntry: false })?.dev : undefined;
  const before = state.sites;
  const unread: string[] = [];
  const all = sitesOf(ctx).map((site): Measured => {
    const { free = 0, asked = 0, askedStamp = "", held, told, databases: last = null } = before[site.domain] ?? {};
    let problem = site.problem;
    let files: number | null = null;
    const used = new Map<number, number>();
    if (!problem && site.users.some((user) => { const home = statSync(user.home, { throwIfNoEntry: false }); return home && dev !== undefined && home.dev !== dev; })) {
      problem = "its files are not on the disk that holds /home";
    } else if (!problem && disk && state.counted) {
      for (const { uid } of site.users) used.set(uid, ctx.kernel.get(disk.device, uid)?.used ?? 0);
      files = [...used.values()].reduce((sum, each) => sum + each, 0);
    }
    let raw: number | null = 0;
    const stamps: string[] = [];
    const big: Measured["big"] = new Map();
    let databases: number | null = null;
    try {
      for (const database of site.databases) {
        const found = databaseFiles(dataDir, database.name);
        raw += found.bytes;
        stamps.push(found.stamp);
        if (Object.keys(found.big).length) big.set(database.name, found.big);
      }
      databases = Math.max(0, raw - free);
    } catch (error) {
      unread.push(`${site.domain}: ${errorMessage(error)}`);
      raw = null;
      databases = last;
      problem ||= "the size of its databases could not be read";
    }
    const record: SiteRecord = {
      files, databases, limit: limits.get(site.domain) ?? 0, level: "ok", blocked: blocked.has(site.domain), free, asked, askedStamp,
      ...held ? { held } : {}, ...told ? { told } : {}, ...problem ? { problem } : {},
    };
    return { site, record, used, raw, stamp: stamps.join(" "), big };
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
    const held = heldTo(record);
    if (held) record.level = levelOf(shareOf(held));
  }
}

const overOf = (all: Measured[]): OverSite[] => all.flatMap(({ site, record }) => {
  const held = heldTo(record);
  return held && shareOf(held) >= FULL ? [overSite(site.domain, record.files! + record.databases!, record.limit)] : [];
});

// --- The kernel's limits ---------------------------------------------------

function setLimits(ctx: Context, state: State, disk: StorageDisk, all: Measured[]): void {
  const wanted = new Map<string, { name: string; hard: number }>();
  const unknown = new Set<string>();
  for (const { site, record, used } of all) {
    const held = heldTo(record);
    const room = held && roomIn(held);
    for (const user of site.users) {
      if (!held) unknown.add(String(user.uid));
      else if (room !== null) wanted.set(String(user.uid), { name: user.name, hard: hardLimit(used.get(user.uid)!, room) });
    }
  }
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
      ctx.kernel.setHard(disk.device, Number(uid), limit.was);
      delete state.limits[uid];
    } else if (ctx.kernel.get(disk.device, Number(uid))?.hard !== next.hard) {
      ctx.kernel.setHard(disk.device, Number(uid), { hard: next.hard, soft: 0 });
      state.limits[uid] = { ...limit, ...next };
    }
  }
}

/** Nobody is held, while the count is made or for good. */
function lift(ctx: Context, state: State, device: string): void {
  for (const [uid, { was }] of Object.entries(state.limits)) ctx.kernel.setHard(device, Number(uid), was);
  state.limits = {};
}

// --- Database users --------------------------------------------------------

const heldKey = (site: SiteOnDisk, rights: Right[]) => JSON.stringify([rights, site.databases.map(({ name, users }) => [name, users])]);

/** What a site's database users are to go without; null where that cannot be told, so nothing changes. */
function wantedOf({ record }: Measured): Right[] | null {
  const held = heldTo(record);
  return held && withheld(shareOf(held), record.blocked);
}

/** Whether MySQL has to say how much of a site's files is in use before anything is decided. */
function toAsk(ctx: Context, each: Measured): boolean {
  const { record, raw, stamp } = each;
  if (record.files === null || raw === null) return false;
  if (!record.blocked && !worthAsking(shareOf(limitsOf(record.limit, { files: record.files, databases: raw })))) {
    Object.assign(record, { free: 0, asked: 0, askedStamp: "", databases: raw });
    return false;
  }
  if (!each.big.size) {
    Object.assign(record, { free: 0, asked: ctx.now, askedStamp: stamp, databases: raw });
    return false;
  }
  if (!record.asked) return true;
  if (stamp === record.askedStamp) return record.blocked && ctx.now - record.asked >= ASK_AGAIN_MS / 2;
  const wanted = wantedOf(each);
  const deciding = wanted !== null && (wanted.length > 0) !== record.blocked;
  return deciding || record.blocked || record.level === "full" || ctx.now - record.asked >= ASK_AGAIN_MS;
}

async function holdDatabases(ctx: Context, state: State, all: Measured[]): Promise<void> {
  const taken = readRights(ctx);
  const ask = all.filter((each) => toAsk(ctx, each));
  settleLevels(all);
  const bySite = new Map(all.map((each) => [each.site.domain, each]));
  const held = (each: Measured, wanted: Right[]) => each.record.held === heldKey(each.site, wanted);
  const goes = (record: TakenRights) => { const each = bySite.get(record.domain); return !each || wantedOf(each)?.length === 0; };
  const due = () => all.some((each) => { const wanted = wantedOf(each); return wanted?.length && each.site.databases.length && !held(each, wanted); });
  if (!ask.length && !due() && !taken.some(goes) && !state.older) return note(ctx, state, "mysql", "");

  if (state.problems.mysql && ctx.now - (state.mysqlTried ?? 0) < TRY_AGAIN_MS) return;
  state.mysqlTried = ctx.now;
  try {
    const server = await ctx.server();
    for (const each of ask) {
      let free = 0;
      for (const [database, tables] of each.big) if (usableName(database)) free += await server.free(database, tables);
      Object.assign(each.record, { free, asked: ctx.now, askedStamp: each.stamp, databases: Math.max(0, each.raw! - free) });
    }
    settleLevels(all);
    const changed = new Set<string>();
    for (const each of all) {
      const wanted = wantedOf(each);
      if (!wanted?.length || held(each, wanted)) continue;
      // Only on a size MySQL just told, never on one that includes free space or could not be read.
      if (each.raw === null || each.record.askedStamp !== each.stamp) continue;
      for (const user of await takeFrom(ctx, server, taken, each.site, wanted)) changed.add(user);
      each.record.held = heldKey(each.site, wanted);
    }
    for (const user of await giveBack(ctx, server, taken, goes)) changed.add(user);
    const blocked = new Set(taken.map((record) => record.domain));
    for (const { site, record } of all) {
      record.blocked = blocked.has(site.domain);
      if (!record.blocked && !wantedOf(bySite.get(site.domain)!)?.length) delete record.held;
    }
    await endOlder(state, server, changed);
    note(ctx, state, "mysql", "");
  } catch (error) {
    note(ctx, state, "mysql", `Databases are only counted now, not blocked or unblocked. ${errorMessage(error)}`);
  }
}

async function takeFrom(ctx: Context, server: DatabaseServer, taken: TakenRights[], site: SiteOnDisk, wanted: Right[]): Promise<string[]> {
  const changed: string[] = [];
  for (const database of site.databases) {
    if (!usableName(database.name)) continue;
    for (const row of await server.grants(database.name, database.users.map(({ name }) => name))) {
      const index = taken.findIndex((record) => sameUser(record, row));
      const { record, revoke } = toTake(row, wanted, taken[index], { domain: site.domain, database: database.name });
      if (index >= 0) taken.splice(index, 1);
      if (record) taken.push(record);
      writeRights(ctx, taken);
      if (!revoke.length) continue;
      await server.revoke(row, revoke);
      changed.push(row.user);
    }
  }
  if (changed.length) log.warn(`storage limits: the databases of ${site.domain} take no new data, as it is far over its storage`);
  return changed;
}

/** Gives back what `goes`, and forgets it only then. */
async function giveBack(ctx: Context, server: DatabaseServer, taken: TakenRights[], goes: (record: TakenRights) => boolean): Promise<string[]> {
  const changed: string[] = [];
  for (const record of taken.filter(goes)) {
    const row = (await server.grants(record.database, [record.user])).find((each) => sameUser(each, record));
    const rights = toGive(row, record);
    if (row && rights.length) {
      await server.grant(row, rights);
      changed.push(row.user);
    } else if (row && !asWeLeftIt(row, record)) {
      log.warn(`storage limits: the database user ${record.user} was changed while its site was full, so its rights stay as they are now`);
    }
    taken.splice(taken.indexOf(record), 1);
    writeRights(ctx, taken);
  }
  return changed;
}

/**
 * An open connection keeps the rights it was opened with, so one that a program
 * keeps is closed after a change, and opens anew. The rest get a minute to end.
 */
async function endOlder(state: State, server: DatabaseServer, changed: Set<string>): Promise<void> {
  const before = state.older;
  delete state.older;
  if (!changed.size && !before) return;
  const users = [...new Set([...changed, ...before?.users ?? []])];
  const left: number[] = [];
  for (const { id, user, idle, seconds } of await server.connections(users)) {
    const waited = before?.ids.includes(id);
    if (!waited && !changed.has(user)) continue;
    if (idle && (waited || seconds >= KEPT_OPEN_S)) await server.end(id);
    else left.push(id);
  }
  const tries = changed.size ? 0 : (before?.tries ?? 0) + 1;
  if (left.length && tries < END_TRIES) state.older = { ids: left, users, tries };
}

// --- The check -------------------------------------------------------------

/** The disk with quotas on, put back on where they are off; null where they cannot be. */
function holdDisk(ctx: Context, state: State): StorageDisk | null {
  const disk = storageDisk(ctx.run, ctx.options.disk, state.disk);
  if ("why" in disk) { note(ctx, state, "disk", disk.why); return null; }
  if (state.disk && state.disk.target !== disk.target) { note(ctx, state, "disk", "/home is on another disk now. Switch storage limits off and on again."); return null; }
  if (!state.disk) return null;
  if (disk.state !== "on") {
    try {
      switchOn(disk, state.disk, ctx.run, false, ctx.kernel);
      // What was written while they were off is not in the kernel's count.
      if (state.disk.made === "file") state.counted = false;
      disk.state = "on";
    } catch (error) {
      note(ctx, state, "disk", `Quotas are off, so no files are held: ${errorMessage(error)}`);
      return null;
    }
  }
  note(ctx, state, "disk", "");
  return disk;
}

async function check(ctx: Context, state: State, limits: StorageLimits, databases: boolean): Promise<Measured[]> {
  const disk = holdDisk(ctx, state);
  if (!state.counted && state.stage !== "off" && !liveJob(ctx)) queueCount(ctx);
  const all = measure(ctx, state, disk, limits, new Set(readRights(ctx).map(({ domain }) => domain)));
  state.checkedAt = ctx.now;
  if (state.stage !== "on") { writeState(ctx, state); return all; }
  if (disk && state.counted) setLimits(ctx, state, disk, all);
  writeState(ctx, state);
  if (databases) {
    await holdDatabases(ctx, state, all);
    if (disk && state.counted) setLimits(ctx, state, disk, all);
  } else settleLevels(all);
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
    const held = heldTo(record);
    if (!held) continue;
    const { tell, told } = telling(record.told, shareOf(held), ctx.now);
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
    const held = heldTo(record);
    return held && telling(record.told, shareOf(held), ctx.now).tell ? [{ ...overSite(domain, record.files! + record.databases!, record.limit), databases: record.databases! }] : [];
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
        switchOn(found, state.disk, ctx.run, first, ctx.kernel);
        found.state = "on";
        lift(ctx, state, found.device);
        writeState(ctx, state);
        return { ...found, count: state.disk.made === "file" };
      });
      if (disk.count) await countFiles(disk, sitesOf(ctx), progress, ctx.kernel, ctx.options.walk);
      await underLock(ctx, 60, async () => {
        const state = readState(ctx);
        if (state.stage === "off") failAction("storage limits were switched off");
        state.counted = true;
        delete state.failure;
        if (state.stage === "counting") {
          const all = measure(ctx, state, disk, limits(), new Set());
          state.stage = overOf(all).length ? "review" : "on";
        }
        await check(ctx, state, limits(), false);
      });
      kick(ctx);
      return {};
    } catch (error) {
      await underLock(ctx, 60, async () => {
        const state = readState(ctx);
        if (state.stage === "counting") await undo(ctx, state, { failure: errorMessage(error) });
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
  const taken = readRights(ctx);
  if (taken.length) {
    try {
      const server = await ctx.server();
      const users = await giveBack(ctx, server, taken, () => true);
      await endOlder({ ...state }, server, new Set(users));
    } catch (error) {
      failAction(`${taken.length === 1 ? "A database user has" : `${taken.length} database users have`} rights to get back first, so storage limits stay on. ${errorMessage(error)}`);
    }
  }
  stopCount(ctx);
  const disk = storageDisk(ctx.run, ctx.options.disk, state.disk);
  if (!("why" in disk) && state.disk && disk.target === state.disk.target) {
    if (disk.state === "on") lift(ctx, state, disk.device);
    switchOff(disk, state.disk, ctx.run, ctx.kernel);
  }
  const next = { ...emptyState(), ...leave };
  applyUnits(ctx, next);
  writeState(ctx, next);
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
    if (state.stage !== "off" || readRights(ctx).length) await undo(ctx, state, state.stage !== "off" || state.resume ? { resume: true } : {});
  });
}

/** Whether there is anything to take back or to go on with, for the hooks that cannot wait for a promise. */
export function storageKept(options?: StorageOptions): "used" | "resume" | null {
  const ctx = context(options);
  const state = readState(ctx);
  return state.stage !== "off" || readRights(ctx).length ? "used" : state.resume ? "resume" : null;
}

/** After the addon is enabled again: counted anew, as nobody counted meanwhile. */
export async function resumeStorage(options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  await underLock(ctx, 60, async () => {
    const state = readState(ctx);
    if (state.stage === "off" && state.resume) start(ctx, state);
  });
}

/** Repair's part: the units, and rights left behind by a crash. */
export async function storageUpkeep(options?: StorageOptions): Promise<string | null> {
  const ctx = context(options);
  pruneJobs({ addon: "resource-limits", jobsDir: ctx.paths.jobsDir, retentionDays: JOB_DAYS, stuckMessage: "the count stopped without a result" });
  return underLock(ctx, 5, async () => {
    const state = readState(ctx);
    if (state.stage === "off" && readRights(ctx).length) {
      await undo(ctx, state, state.resume ? { resume: true } : {});
      return "database rights given back";
    }
    if (state.mysqlTried) {
      // Whoever repairs has put MySQL right, so the next check asks it at once.
      delete state.mysqlTried;
      writeState(ctx, state);
    }
    return applyUnits(ctx, state) ? "storage limits put right" : null;
  });
}

/** At boot, before anything writes as a site's user: quotas go on where they were, with the count they had. */
export async function bootStorage(options?: StorageOptions): Promise<void> {
  const ctx = context(options);
  const state = readState(ctx);
  if (state.stage === "off" || !state.disk) return;
  const disk = storageDisk(ctx.run, ctx.options.disk, state.disk);
  if ("why" in disk) throw new Error(disk.why);
  if (disk.state === "on" || disk.target !== state.disk.target) return;
  // Started by hand later on, it cannot know what was written before.
  const late = ctx.run("systemctl", ["is-active", "--quiet", "local-fs.target"]).ok;
  const holds = switchOn(disk, state.disk, ctx.run, false, ctx.kernel);
  if (state.disk.made === "file" && state.counted && (late || !holds)) {
    state.counted = false;
    writeState(ctx, state);
  }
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
    sites: Object.fromEntries(Object.entries(state.sites).map(([domain, { files, databases, limit, level, blocked, problem }]) =>
      [domain, { files, databases, limit, level, blocked, ...problem ? { problem } : {} }])),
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
