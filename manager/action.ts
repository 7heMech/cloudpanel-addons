// The manager's own privileged verbs, run as root and reached from the
// unprivileged web process through the gateway.
//
// Every addon already ships inside this binary: `ADDONS` is a compile-time
// record and each addon's injection targets are imported TypeScript values.
// "Enabling" one therefore fetches no code. It writes the addon's config file,
// injects its Twig anchors and reinstalls the units -- which is why it is root
// work, and why the web UI cannot do it directly.
//
// Updating is the one verb that does fetch: it is `clp-addons update` with the
// operator pressing the button instead of typing the command. Nothing here ever
// runs unattended. A release is only ever installed because a logged-in
// administrator asked for it, which is the whole reason this project notifies
// about new releases rather than applying them.
//
// All three verbs end by restarting the manager, which is the process that
// asked for them. So none of them answers the request that started it: the
// create path writes a job record, hands the work to a transient systemd unit
// that outlives the restart, and returns a job id. The browser follows that id
// and reconnects once the manager is back.

import { errorMessage } from "../lib/errors";
import { ActionFailure, readJsonRequest } from "../lib/action";
import {
  checkCloudflareConnections, cloudflareConnectionViews, firewallPermissionScopes, readFirewallEdgeNeeds, removeCloudflareConnection,
  saveCloudflareConnection, type CloudflareStorePaths,
} from "../lib/cloudflare/store";
import { tokenTemplates } from "../lib/cloudflare/tokens";
import type { ApiFetch } from "../lib/provider-http";
import { addonStateDir, CLI_BIN, LOCK_DIR, PANEL_DB } from "../lib/paths";
import { withPanelDb, withoutStandIns } from "../lib/panel-db";
import { listPanelUsers, PANEL_USER_NAME_RE, panelUserOwnsSite, panelUserRole } from "../lib/panel-users";
import {
  effectiveLevelMap, effectiveRoleGrants, parseAccessPolicy,
  policyWidensAccess, readAccessPolicy, writeAccessPolicy, type AccessLevel, type AccessPolicy, type EffectiveAccess,
} from "../lib/delegated-access";
import { DELEGATABLE_ADDONS, SITE_TAB_ADDONS, type DelegatableAddon } from "../lib/delegated-addons";
import { validateDomain } from "../lib/app-http";
import { writeFileAtomic } from "../lib/atomic-write";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { withFileLock, withFileLockSync } from "../lib/file-lock";
import { ACCESS_STEP_UP_WORDING, addonLocked, stepUpHeld } from "../lib/root-locks";
import { JOB_ID_RE } from "../lib/job-id";
import {
  jobCommonFields, jobDir, jobGet, jobIsLive, jobSet, jobTimestamp, listJobIds, markJobDone,
  markJobRunning, pruneJobs, readJobLog, recordQueuedJob, startJobUnit, watchJobRecord,
  type PruneJobsResult,
} from "../lib/job-store";
import { ADDONS, ADDON_NAMES, addonNews, addonNoticeKeys, addonEnabled, releaseLine } from "../addons/catalog";
import { CLI_VERSION } from "../lib/version";
import { OperationBusy } from "../lib/operation-lock";
import { type OnProgress, Fatal, collectWarnings, log, requireRoot } from "../lib/log";
import { enableNotice } from "../lib/addon-changes";
import type { PanelHold } from "../lib/panel-holds";
import { applyRequestOrigin, changeSetupPrefs, clearSetupChecksCache, firstRunIds, firstRunNeedsClosing, setupOff, setupStepIds, setupView, validProxyHost, type SetupChange, type SetupView, type StartedGuides } from "./setup";
import { finishedGuides, guideItems, hasOpenStep, manualStepIds, setupGuide } from "./setup-guides";
import { SESSION_BINDING_ENV, SESSION_SEEN_ENV } from "../lib/gateway-protocol";
import { sessionSignedIn, stepUpAuth, type StepUpPaths } from "./step-up";
import { saveUsageSharing, settleActivity, usageReport, usageSharingStatus } from "../lib/usage-share";
import { runDailyCheck } from "../lib/update-check";
import { stdio } from "../lib/stdio";

const MANAGER_STATE_DIR = addonStateDir("manager");
const MANAGER_JOBS_DIR = `${MANAGER_STATE_DIR}/jobs`;
/** The New and Changed badges opened, shared by every administrator. */
const NEWS_SEEN_FILE = `${MANAGER_STATE_DIR}/news-seen.json`;
/** The release this box ran before the installed one; badges cover what came after it. */
export const NEWS_SINCE_FILE = `${MANAGER_STATE_DIR}/news-since`;

/** Long enough to look at the failure in the UI, short enough not to pile up. */
const JOB_RETENTION_DAYS = 7;

type ManagerJobKind = "enable" | "disable" | "update";

/**
 * The privileged work, which lives in cli/toggle.ts and cli/update.ts, injected
 * rather than imported so the dependency points one way.
 */
export interface ManagerOps {
  enable(addon: string): Promise<void> | void;
  /** `check` throws to refuse, under the operation lock. */
  disable(addon: string, check: () => void): Promise<void> | void;
  update(
    beforeManagerRestart?: () => void,
    onStep?: (step: string) => void,
    onProgress?: OnProgress,
  ): Promise<string | void>;
  /** Render every installed addon's block into the panel's templates again. */
  reconcile(): void;
  /** What the addons are leaving alone in CloudPanel's files, for the Addons page. */
  holds(): PanelHold[];
}

export interface ManagerJobView {
  id: string;
  kind: string;
  addon: string;
  state: string;
  step: string;
  error: string;
  createdAt: string;
  startedAt: string;
  finishedAt: string;
  event?: string;
  /** What it could not do, or left for the administrator to do. */
  warnings?: string[];
  /** Of an enable or a disable, in the order they run. */
  addons?: AddonProgress[];
}

export interface AddonProgress {
  name: string;
  title: string;
  state: "queued" | "running" | "done" | "failed";
  error: string;
  /** Of a failed one: whether it is enabled now, as an addon whose last step failed is. */
  enabled?: boolean;
}

function newsRecord(options: CreateJobOptions): { since: string; seen: string[] } {
  const since = readNewsSince(options.sinceFile);
  return { since, seen: readNewsSeen(options.newsFile, options.version, since) };
}

/** Setup with the release notices the pop-up and the header badge are made from. */
async function setupWithNews(user: string, options: CreateJobOptions, fresh = false): Promise<SetupView> {
  const cache = { file: options.checksFile, fresh, jobActive: togglingAddon(options.jobsDir) };
  return { ...await setupView(user, options.setupFile, undefined, undefined, undefined, cache), news: newsRecord(options) };
}

/** Setup as the administrator saw it, through the tunnel or proxy the web server names. */
async function setupAsSeen(user: string, proxyHost: string | undefined, options: CreateJobOptions): Promise<SetupView> {
  const view = await setupWithNews(user, options);
  return proxyHost && validProxyHost(proxyHost) ? applyRequestOrigin(view, proxyHost) : view;
}

/** The web server's close of a release with nothing due, checked again here so a reset made since it looked stays. */
async function closingChange(user: string, proxyHost: string | undefined, release: string, options: CreateJobOptions): Promise<SetupChange | false> {
  const view = await setupAsSeen(user, proxyHost, options);
  return firstRunNeedsClosing(view, release) && { firstRun: "close", ids: firstRunIds(view, release), release, ifUnchanged: view.firstRun ?? null };
}

/** A guide begun again after it ended starts over; one stopped half-way goes on where it was. Null when `ids` names a guide there is not. */
function startedGuides(view: SetupView, ids: string[]): StartedGuides | null {
  const guides = ids.flatMap((id) => setupGuide(id) ?? []);
  if (guides.length !== ids.length) return null;
  const ended = guides.map((guide) => guideItems(view, guide)).filter((items) => !hasOpenStep(items));
  return { start: ids, reopen: ended.flat().map((item) => item.id) };
}

/** The pop-up's answer: what it listed is seen, and the guides picked in it start. */
async function answeredChange(start: string | undefined, user: string, proxyHost: string | undefined, release: string, options: CreateJobOptions): Promise<SetupChange | null> {
  const view = await setupAsSeen(user, proxyHost, options);
  const started = startedGuides(view, start === undefined ? [] : start.split(","));
  return started && { firstRun: "seen", ids: firstRunIds(view, release), release, ...started };
}

/** Forgets the guides the web server saw finished, checked again here. */
async function finishingChange(user: string, proxyHost: string | undefined, options: CreateJobOptions): Promise<SetupChange | false> {
  const view = await setupAsSeen(user, proxyHost, options);
  const finished = finishedGuides(view);
  return finished.length > 0 && { finished, given: view };
}

/**
 * The web side passes `--addon=stager`; the transient unit `startJobUnit`
 * builds passes `--job <id>`. Both arrive here.
 */
export function parseManagerFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) continue;
    const equals = arg.indexOf("=");
    if (equals !== -1) {
      flags[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[arg.slice(2)] = next;
      index++;
    }
  }
  return flags;
}

function reply(body: unknown, emit = true): number {
  if (emit) stdio.out(`${JSON.stringify(body)}\n`);
  return 0;
}

function failReply(error: string, data?: unknown, emit = true): number {
  if (emit) stdio.out(`${JSON.stringify({ ok: false, error, ...(data !== undefined ? { data } : {}) })}\n`);
  return 1;
}

/**
 * A box without the record was updated from a release that kept none, so every
 * notice up to the installed one is news.
 */
export function readNewsSince(file = NEWS_SINCE_FILE): string {
  return storedNewsSince(file) ?? "0.0.0";
}

function storedNewsSince(file: string): string | null {
  try {
    const since = readFileSync(file, "utf-8").trim();
    if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(since)) return since;
  } catch { /* none yet */ }
  return null;
}

/**
 * Called when the binary's release changes: `previous` is the one it replaced,
 * or null on a fresh install, where nothing on the installed release's line is
 * new to whoever installed it.
 * Only the first record counts, so a notice stays up through later updates
 * until someone reads it.
 */
export function recordNewsSince(previous: string | null, file = NEWS_SINCE_FILE, version = CLI_VERSION): void {
  if (storedNewsSince(file) !== null) return;
  const current = version.replace(/^v/, "");
  const since = previous === null ? releaseLine(current) : previous.replace(/^v/, "");
  if (previous !== null && since === current) return;
  try {
    writeFileAtomic(file, `${since}\n`, { mode: 0o644, createParent: true });
  } catch (error) {
    log.warn(`could not record the release the Addons page badges start after: ${errorMessage(error)}`);
  }
}

export function keepNewsSince(file = NEWS_SINCE_FILE): () => void {
  let kept: string | null = null;
  try {
    kept = readFileSync(file, "utf-8");
  } catch { /* none yet */ }
  return () => {
    try {
      if (kept === null) rmSync(file, { force: true });
      else writeFileAtomic(file, kept, { mode: 0o644, createParent: true });
    } catch (error) {
      log.warn(`could not restore the release the Addons page badges start after: ${errorMessage(error)}`);
    }
  };
}

export function readNewsSeen(file = NEWS_SEEN_FILE, version = CLI_VERSION, since = readNewsSince()): string[] {
  let stored: unknown = [];
  try { stored = JSON.parse(readFileSync(file, "utf-8")); } catch { /* none yet */ }
  if (!Array.isArray(stored)) return [];
  const current = version.replace(/^v/, "");
  return stored.filter((key): key is string =>
    typeof key === "string" && addonNoticeKeys(key.split("@")[0]!, current, since).includes(key));
}

export function markNewsSeen(addons: string[], file = NEWS_SEEN_FILE, version = CLI_VERSION, since = readNewsSince()): string[] {
  const current = version.replace(/^v/, "");
  // Locked so two administrators reading different addons both keep their keys.
  return withFileLockSync(`${file}.lock`, 5, "another addon is being marked as read", () => {
    const seen = readNewsSeen(file, current, since);
    const keys = addons.flatMap((addon) => addonNews(addon, current, since, seen)?.keys ?? []);
    const fresh = keys.filter((key) => !seen.includes(key));
    if (!fresh.length) return seen;
    seen.push(...fresh);
    writeFileAtomic(file, `${JSON.stringify(seen)}\n`, { mode: 0o644, createParent: true });
    return seen;
  });
}

export function enabledAddonNames(): string[] {
  return ADDON_NAMES.filter(enabled);
}

/** The once-a-day update check, with the opt-in part while root said yes. Never throws. */
export async function dailyCheck(): Promise<void> {
  await runDailyCheck({
    usage: () => usageReport(enabledAddonNames()),
    onUsageSaved: (sent) => settleActivity(sent.activity, sent.id),
  });
}

function withManagerLock<T>(lockDir: string, onTimeout: string, body: () => Promise<T>): Promise<T> {
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  return withFileLock(join(lockDir, "manager.lock"), 30, onTimeout, body);
}

/**
 * A second click finds the first click's job and follows it rather than
 * starting a second enable. A job seconds old counts as live even when systemd
 * cannot show its unit yet.
 */
export function activeManagerJob(jobsDir = MANAGER_JOBS_DIR): string | null {
  return listJobIds(jobsDir).find((id) => jobIsLive("manager", jobsDir, id)) ?? null;
}

function togglingAddon(jobsDir?: string): boolean {
  const id = activeManagerJob(jobsDir);
  return id !== null && jobGet(jobDir(jobsDir ?? MANAGER_JOBS_DIR, id), "kind") !== "update";
}

export function latestManagerJob(jobsDir = MANAGER_JOBS_DIR): string | null {
  return listJobIds(jobsDir)[0] ?? null;
}

/** More than a page should list; the job's output has them all. */
const MAX_WARNINGS_BYTES = 32 * 1024;

/** Saves the warnings that fit whole, so the record always parses. */
function saveWarnings(dir: string, warnings: string[]): void {
  const kept: string[] = [];
  let bytes = 2;
  for (const warning of new Set(warnings)) {
    const size = Buffer.byteLength(JSON.stringify(warning)) + 1;
    if (bytes + size > MAX_WARNINGS_BYTES) continue;
    bytes += size;
    kept.push(warning);
  }
  if (kept.length) jobSet(dir, "warnings", JSON.stringify(kept));
}

function jobWarnings(dir: string): string[] {
  try {
    const stored: unknown = JSON.parse(jobGet(dir, "warnings", MAX_WARNINGS_BYTES) || "[]");
    return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

const MAX_ADDON_ERROR = 1000;
const MAX_ADDONS_BYTES = 128 * 1024;

const storedAddons = (addons: AddonProgress[]): string => JSON.stringify(addons.map(({ title: _title, ...item }) => item));

/** Without a list, as in a record an earlier release queued, the job is for its one addon. */
function readAddons(dir: string): AddonProgress[] {
  const addon = jobGet(dir, "addon");
  let stored: unknown;
  try {
    stored = JSON.parse(jobGet(dir, "addons", MAX_ADDONS_BYTES));
  } catch {}
  if (!Array.isArray(stored)) stored = addon ? [{ name: addon, state: jobGet(dir, "state"), error: jobGet(dir, "error") }] : [];
  return (stored as AddonProgress[]).map((item) => ({ ...item, title: ADDONS[item.name]?.title ?? item.name }));
}

export function readManagerJob(id: string, jobsDir = MANAGER_JOBS_DIR): { job: ManagerJobView; log: string } | null {
  const dir = jobDir(jobsDir, id);
  if (!existsSync(dir)) return null;
  const kind = jobGet(dir, "kind");
  return {
    job: {
      id,
      kind,
      addon: jobGet(dir, "addon"),
      ...jobCommonFields(dir),
      event: jobGet(dir, "event"),
      warnings: jobWarnings(dir),
      ...(kind === "enable" || kind === "disable" ? { addons: readAddons(dir) } : {}),
    },
    log: readJobLog(dir),
  };
}

export function pruneManagerJobs(jobsDir = MANAGER_JOBS_DIR): PruneJobsResult {
  return pruneJobs({
    addon: "manager",
    jobsDir,
    retentionDays: JOB_RETENTION_DAYS,
    stuckMessage: "the job's runner is gone; it may have completed or failed part-way",
  });
}

function enabled(name: string): boolean {
  return addonEnabled(ADDONS[name]!);
}

/**
 * Disabling the last addon is not refused. `serve` keeps running with none
 * enabled, because every addon is compiled in and a manager with none of them
 * on is still the page that offers them back; the panel's Addons entry is kept
 * by `installedInjections` for the same reason. Taking the installation away
 * altogether is `clp-addons self-uninstall`.
 */
function rejectImpossible(kind: ManagerJobKind, addon: string, options: Pick<CreateJobOptions, "locks">): string | null {
  if (kind === "update") return null;
  if (!ADDON_NAMES.includes(addon)) return `unknown addon '${addon}'`;
  if (kind === "disable") {
    const locked = disableLocked(addon, options.locks);
    if (locked) return locked;
  }
  return null;
}

/** Asked after a running job, which may be what switched it. */
function alreadySwitched(kind: ManagerJobKind, addons: readonly string[]): string | null {
  const there = addons.find((name) => enabled(name) === (kind === "enable"));
  return there === undefined ? null : `${there} is already ${kind}d`;
}

/** Enabling only adds protection, so a lock refuses disabling alone. */
function disableLocked(addon: string, locks?: CreateJobOptions["locks"]): string | null {
  return addonLocked(addon, locks?.file, locks?.rootUid) ? `root has locked ${addon}; run clp-addons unlock ${addon} on the server first` : null;
}

/** Every `--addon`, as `namedAddons` in lib/root-locks.ts reads them for the gateway. */
function requestedAddons(argv: readonly string[]): string[] {
  return argv.flatMap((arg, index) => {
    if (arg.startsWith("--addon=")) return [arg.slice("--addon=".length)];
    const next = argv[index + 1];
    return arg === "--addon" && next !== undefined && !next.startsWith("--") ? [next] : [];
  });
}

/** Catalog order, with an addon that installs Docker or Postfix after those that are quick. */
function runOrder(kind: ManagerJobKind, addons: readonly string[], installed?: (unit: string) => boolean): string[] {
  const inCatalog = ADDON_NAMES.filter((name) => addons.includes(name));
  if (kind !== "enable") return inCatalog;
  const installs = (name: string) => enableNotice(ADDONS[name]!, { lock: "unlocked", installed }).installs !== "";
  return [...inCatalog.filter((name) => !installs(name)), ...inCatalog.filter(installs)];
}

export interface CreateJobOptions {
  jobsDir?: string;
  newsFile?: string;
  setupFile?: string;
  checksFile?: string;
  sinceFile?: string;
  version?: string;
  stateDir?: string;
  lockDir?: string;
  startUnit?: typeof startJobUnit;
  /** Tests only: which services have a unit file. */
  unitInstalled?: (unit: string) => boolean;
  emitReply?: boolean;
  onReply?: (res: any) => void;
  /** Tests only: a lock file of their own, owned by them. */
  locks?: { file: string; rootUid: number };
  /** Tests only: JSON stdin for verbs that take a body. */
  input?: string;
  /** Tests only: step-up state and the gateway's environment. */
  stepUp?: { paths?: StepUpPaths; env: Record<string, string | undefined>; now?: number };
  /** Tests only: Cloudflare store paths and fetch override. */
  cloudflare?: { paths?: Partial<CloudflareStorePaths>; fetch?: ApiFetch };
  /** Tests only: delegated access policy file, lock, panel database, and enabled addons override. */
  access?: { file: string; lockFile?: string; rootUid: number; serviceGid?: number | null; panelDb?: string; enabledAddons?: readonly string[] };
}

export interface MyAccessView {
  user: string;
  role: string | null;
  admin: boolean;
  grants: Record<DelegatableAddon, AccessLevel>;
  enabled: DelegatableAddon[];
  tabs: string[];
  domainOwned?: boolean;
}

export interface AccessUserRow {
  userName: string;
  role: string;
  active: boolean;
  sites: "all" | string[];
  overrides: Partial<Record<DelegatableAddon, AccessLevel>>;
  effective: Record<DelegatableAddon, EffectiveAccess>;
}

export interface AccessAdminView {
  policy: AccessPolicy;
  damaged: boolean;
  error?: string;
  enabled: DelegatableAddon[];
  sites: string[];
  users: AccessUserRow[];
}

function enabledDelegatable(override?: readonly string[]): DelegatableAddon[] {
  const list = override ?? enabledAddonNames();
  return DELEGATABLE_ADDONS.filter((addon) => list.includes(addon));
}

interface AccessPanelRecords {
  accounts: ReturnType<typeof listPanelUsers>;
  userRoles: Map<string, string>;
  sites: string[];
}

/**
 * Every panel record the Access page and its save use, in one read. A panel
 * database that cannot be read fails the request: an empty user list would
 * let the next save drop every per-user override.
 */
function readAccessPanel(panelDb: string): AccessPanelRecords {
  return withPanelDb(panelDb, (db) => {
    const userRoles = new Map<string, string>();
    for (const row of db.query<{ user_name: string; role: string | null }, []>("SELECT user_name, role FROM user;").all()) {
      if (row.role) userRoles.set(row.user_name, row.role);
    }
    const sites = withoutStandIns(db.query<{ domain_name: string }, []>("SELECT domain_name FROM site ORDER BY domain_name ASC;").all())
      .map((row) => row.domain_name);
    return { accounts: listPanelUsers(db), userRoles, sites };
  });
}

function buildAccessAdminView(options: CreateJobOptions["access"], panel: AccessPanelRecords): AccessAdminView {
  const state = readAccessPolicy(options?.file, options?.rootUid);
  const enabledList = enabledDelegatable(options?.enabledAddons);
  const users: AccessUserRow[] = panel.accounts.map((account) => ({
    userName: account.userName,
    role: account.role,
    active: account.active,
    sites: account.sites,
    overrides: Object.hasOwn(state.policy.users, account.userName) ? state.policy.users[account.userName]! : {},
    effective: effectiveRoleGrants(state, account.active ? account.role : null, account.userName),
  }));
  return {
    policy: state.policy,
    damaged: state.damaged,
    ...(state.error ? { error: state.error } : {}),
    enabled: enabledList,
    sites: panel.sites,
    users,
  };
}

function buildMyAccessView(user: string, domain: string, options: CreateJobOptions["access"]): MyAccessView {
  const panelDb = options?.panelDb ?? PANEL_DB;
  const state = readAccessPolicy(options?.file, options?.rootUid);
  const enabledList = enabledDelegatable(options?.enabledAddons);
  let role: string | null = null;
  let domainOwned: boolean | undefined;
  try {
    withPanelDb(panelDb, (db) => {
      role = panelUserRole(db, user);
      if (domain) domainOwned = panelUserOwnsSite(db, user, domain);
    });
  } catch {
    role = null;
    if (domain) domainOwned = false;
  }
  const admin = role === "ROLE_ADMIN";
  const grants = effectiveLevelMap(state, role, user);
  const tabs = domainOwned === false
    ? []
    : SITE_TAB_ADDONS.filter((addon) => enabledList.includes(addon) && (admin || grants[addon] !== "off"));
  return {
    user,
    role,
    admin,
    grants,
    enabled: enabledList,
    tabs,
    ...(domain ? { domainOwned: Boolean(domainOwned) } : {}),
  };
}

/**
 * The unit's StandardOutput= points at the job's log: the runner's progress is
 * whatever `clp-addons` prints, and systemd puts it in a file the unprivileged
 * manager can be shown through this action. It is one job for all the addons
 * named, and one that cannot be enabled or disabled refuses them all.
 */
export async function createJob(
  kind: ManagerJobKind,
  addons: string | readonly string[],
  options: CreateJobOptions = {},
): Promise<number> {
  const jobsDir = options.jobsDir ?? MANAGER_JOBS_DIR;
  const stateDir = options.stateDir ?? (options.jobsDir ? jobsDir : MANAGER_STATE_DIR);
  const lockDir = options.lockDir ?? LOCK_DIR;
  const startUnit = options.startUnit ?? startJobUnit;
  const emit = options.emitReply !== false;

  const emitOk = (data: unknown) => {
    options.onReply?.(data);
    return reply(data, emit);
  };
  const emitFail = (error: string, data?: unknown) => {
    options.onReply?.({ ok: false, error, ...(data !== undefined ? { data } : {}) });
    return failReply(error, data, emit);
  };

  const requested = kind === "update" ? [] : [addons].flat();
  const twice = requested.find((name, index) => requested.indexOf(name) !== index);
  if (twice !== undefined) return emitFail(`'${twice}' is named twice`);
  for (const name of requested) {
    const refusal = rejectImpossible(kind, name, options);
    if (refusal) return emitFail(refusal);
  }
  const names = runOrder(kind, requested, options.unitInstalled);
  const operation = [kind, ...names].join(" ");

  const running = activeManagerJob(jobsDir);
  if (running) {
    const existing = readManagerJob(running, jobsDir);
    return emitOk({ ok: true, data: { jobId: running, existing: true, job: existing?.job } });
  }

  try {
    return await withManagerLock(lockDir, "another manager operation is already starting", async () => {
      const lockedRunning = activeManagerJob(jobsDir);
      if (lockedRunning) {
        const existing = readManagerJob(lockedRunning, jobsDir);
        return emitOk({ ok: true, data: { jobId: lockedRunning, existing: true, job: existing?.job } });
      }

      const there = alreadySwitched(kind, names);
      if (there) return emitFail(there);

      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const { id, dir } = recordQueuedJob(
        jobsDir,
        {
          ...(names.length ? { addons: storedAddons(names.map((name) => ({ name, title: "", state: "queued", error: "" }))) } : {}),
          kind, addon: names.length === 1 ? names[0]! : "",
        },
        kind === "update" ? "queued" : `queued: ${operation}`,
      );
      const logPath = join(dir, "log");

      const started = startUnit({
        addon: "manager",
        id,
        description: `clp-addons ${operation}`,
        actionBinary: CLI_BIN,
        properties: [`StandardOutput=append:${logPath}`, `StandardError=append:${logPath}`],
      });
      if (!started.ok) {
        rmSync(dir, { recursive: true, force: true });
        return emitFail(started.stderr.trim() || started.stdout.trim() || "could not start the job");
      }
      return emitOk({ ok: true, data: { jobId: id, existing: false, job: readManagerJob(id, jobsDir)?.job } });
    });
  } catch (error) {
    return emitFail(errorMessage(error));
  }
}

/**
 * One addon after another, each as `clp-addons enable` or `disable` does it and
 * under its own operation lock. One that fails does not stop the ones after it,
 * unless another operation kept that lock: they would each wait as long for it.
 */
async function switchAddons(
  dir: string, kind: "enable" | "disable", ops: ManagerOps, keepWarnings: (warnings: string[]) => void, locks?: CreateJobOptions["locks"],
): Promise<{ state: "done" | "partial" | "failed"; error: string; step: string }> {
  const addons = readAddons(dir);
  const several = addons.length > 1;
  const save = () => jobSet(dir, "addons", storedAddons(addons));
  const warnings: string[] = [];
  for (const item of addons) {
    item.state = "running";
    item.error = "";
    save();
    jobSet(dir, "step", `${kind === "enable" ? "enabling" : "disabling"} ${item.name}`);
    let busy = false;
    try {
      // Again here: root may have locked it since the job was asked for.
      const check = () => {
        const locked = kind === "disable" ? disableLocked(item.name, locks) : null;
        if (locked) throw new Fatal(locked);
      };
      check();
      await collectWarnings(() => kind === "enable" ? ops.enable(item.name) : ops.disable(item.name, check), (found) => {
        warnings.push(...found.map((warning) => several ? `${item.title}: ${warning}` : warning));
        keepWarnings(warnings);
      });
      item.state = "done";
    } catch (error) {
      item.state = "failed";
      item.error = errorMessage(error).slice(0, MAX_ADDON_ERROR);
      item.enabled = enabled(item.name);
      busy = error instanceof OperationBusy;
      if (several) log.err(`${item.name}: ${errorMessage(error)}`);
    }
    save();
    if (busy) break;
  }
  const failed = addons.filter((item) => item.state === "failed");
  const done = addons.filter((item) => item.state === "done").length;
  // One whose last step failed is on all the same.
  const there = done + failed.filter((item) => item.enabled === (kind === "enable")).length;
  return {
    state: !failed.length ? "done" : done ? "partial" : "failed",
    error: failed.map((item) => several ? `${item.title}: ${item.error}` : item.error).join(" "),
    step: several ? `${kind}d ${there} of ${addons.length} addons` : failed.length ? jobGet(dir, "step") : `${kind}d ${addons[0]!.name}`,
  };
}

/**
 * The runner, started by systemd and by nothing else.
 *
 * It finishes by restarting the manager, so it cannot report back over the
 * connection that asked for the work. The record is the report: whatever
 * happens here, the state, the step and the error are on disk before this
 * process exits, and the page that comes back after the restart reads them.
 *
 * `jobsDir` is a test-only override; production always uses MANAGER_JOBS_DIR.
 */
export async function runManagerJob(
  id: string, ops: ManagerOps, jobsDir = MANAGER_JOBS_DIR, locks?: CreateJobOptions["locks"], checksCacheFile?: string,
): Promise<number> {
  const dir = jobDir(jobsDir, id);
  if (!existsSync(dir)) return failReply(`no such job '${id}'`);
  const kind = jobGet(dir, "kind");

  // Before the job reads as ended, so no answer after it comes from the old checks.
  const keepWarnings = (warnings: string[]) => saveWarnings(dir, warnings);
  const dropChecks = () => { if (kind === "enable" || kind === "disable") clearSetupChecksCache(checksCacheFile); };

  let ended = "";
  markJobRunning(dir);
  try {
    if (kind === "enable" || kind === "disable") {
      const { state, error, step } = await switchAddons(dir, kind, ops, keepWarnings, locks);
      dropChecks();
      jobSet(dir, "error", error);
      jobSet(dir, "step", step);
      jobSet(dir, "finishedAt", jobTimestamp());
      jobSet(dir, "state", state);
      return state === "done" ? 0 : 1;
    } else if (kind === "update") {
      jobSet(dir, "step", "Looking for the latest release");
      ended = await collectWarnings(() => ops.update(() => {
        jobSet(dir, "step", "Restarting the Addons services");
        jobSet(dir, "event", "restarting");
      }, (step) => {
        log.step(step);
        jobSet(dir, "step", step);
      }, (progress, done) => {
        if (done) log.step(progress);
        jobSet(dir, "step", progress);
      }), keepWarnings) ?? "";
    } else {
      throw new Fatal(`job '${id}' has no kind this binary knows how to run`);
    }
  } catch (error) {
    dropChecks();
    log.err(errorMessage(error));
    jobSet(dir, "event", "");
    // A field is one line.
    jobSet(dir, "error", errorMessage(error).replace(/\s*\n\s*/g, " "));
    jobSet(dir, "finishedAt", jobTimestamp());
    jobSet(dir, "state", "failed");
    return 1;
  }
  jobSet(dir, "event", "");
  jobSet(dir, "step", ended || "Updated");
  markJobDone(dir);
  return 0;
}

/**
 * `clp-addons action manager <verb>`.
 *
 * Every non-watch verb answers with one JSON object on stdout, because the
 * gateway reads exactly that. A watch emits one object per job change.
 */
export async function runManagerAction(
  argv: string[],
  ops: ManagerOps,
  options: CreateJobOptions = {},
): Promise<number> {
  requireRoot("manager");
  const [verb, ...rest] = argv;
  const flags = parseManagerFlags(rest);
  const id = flags.job ?? flags.id ?? "";
  // Joined onto the jobs directory, so checked here too, not only by the web side.
  if (id && !JOB_ID_RE.test(id)) return failReply("not a valid job id", undefined, options.emitReply !== false);

  try {
    switch (verb) {
      case "enable":
      case "disable":
        if (!requestedAddons(rest).length) return failReply(`'${verb}' needs --addon`, undefined, options.emitReply !== false);
        return await createJob(verb, requestedAddons(rest), options);
      case "update":
        return await createJob("update", "", options);
      // Not a job: rendering the templates restarts nothing, so the request
      // can wait for the answer. An addon whose markup depends on a setting
      // calls it the moment the setting moves.
      case "reconcile":
        ops.reconcile();
        return reply({ ok: true, data: { reconciled: true } }, options.emitReply !== false);
      case "job": {
        // Without --id, the newest record. The page that draws a job is the
        // one the manager restart reloads, and after that reload the browser
        // has no id to ask about -- but the record it was following is still
        // the newest one.
        const jobsDir = options.jobsDir ?? MANAGER_JOBS_DIR;
        const wanted = id || latestManagerJob(jobsDir);
        if (!wanted) return reply({ ok: true, data: null }, options.emitReply !== false);
        const found = readManagerJob(wanted, jobsDir);
        return found
          ? reply({ ok: true, data: found }, options.emitReply !== false)
          : failReply(`no such job '${wanted}'`, undefined, options.emitReply !== false);
      }
      case "holds":
        return reply({ ok: true, data: ops.holds() }, options.emitReply !== false);
      case "news-seen":
        return reply({ ok: true, data: newsRecord(options) }, options.emitReply !== false);
      case "mark-news-seen":
        if (!requestedAddons(rest).length) return failReply("'mark-news-seen' needs --addon", undefined, options.emitReply !== false);
        for (const name of requestedAddons(rest)) if (!ADDON_NAMES.includes(name)) return failReply(`unknown addon '${name}'`, undefined, options.emitReply !== false);
        return reply({ ok: true, data: markNewsSeen(requestedAddons(rest), options.newsFile, options.version, readNewsSince(options.sinceFile)) }, options.emitReply !== false);
      case "setup":
      case "setup-pref": {
        const user = flags.user ?? "";
        if (!PANEL_USER_NAME_RE.test(user)) return failReply("not a valid panel user", undefined, options.emitReply !== false);
        if (verb === "setup-pref") {
          const step = flags.skip ?? flags.unskip;
          if (step !== undefined && !setupStepIds().includes(step)) return failReply(`no Setup step '${step}'`, undefined, options.emitReply !== false);
          const manual = flags.mark ?? flags.unmark;
          if (manual !== undefined && !manualStepIds().includes(manual)) return failReply(`no Setup step to mark '${manual}'`, undefined, options.emitReply !== false);
          const firstRun = flags["first-run"];
          if (flags.share !== undefined && (firstRun !== "seen" || !/^(true|false)$/.test(flags.share))) return failReply("'--share=true|false' goes with --first-run=seen", undefined, options.emitReply !== false);
          // Else the pop-up's answer would be left out, and usage sharing saved without it.
          if (firstRun !== undefined && (step ?? manual) !== undefined) return failReply("'--first-run' goes without --skip, --unskip, --mark and --unmark", undefined, options.emitReply !== false);
          const release = options.version ?? CLI_VERSION;
          // Off, Setup lists nothing, and "seen" would forget what it listed before.
          if (firstRun !== undefined && setupOff()) return failReply("Setup is off", undefined, options.emitReply !== false);
          const change: SetupChange | false | null = flags.skip !== undefined ? { skip: flags.skip }
            : flags.unskip !== undefined ? { unskip: flags.unskip }
            : flags.mark !== undefined ? { mark: flags.mark }
            : flags.unmark !== undefined ? { unmark: flags.unmark }
            : firstRun === "seen" ? await answeredChange(flags.start, user, flags["proxy-host"], release, options)
            : flags.start !== undefined ? startedGuides(await setupAsSeen(user, flags["proxy-host"], options), [flags.start])
            : flags.stop !== undefined ? setupGuide(flags.stop) ? { stop: flags.stop } : null
            : flags.finished === "1" ? await finishingChange(user, flags["proxy-host"], options)
            : firstRun === "reset" ? { firstRun }
            : firstRun === "close" ? await closingChange(user, flags["proxy-host"], release, options)
            : null;
          if (change === null) return failReply("'setup-pref' needs --skip, --unskip, --mark, --unmark, --start=<guide>, --stop=<guide>, --finished=1 or --first-run=seen|close|reset", undefined, options.emitReply !== false);
          if (change) changeSetupPrefs(user, change, options.setupFile);
          // Last, since it is what ends the first pop-up: if anything before it failed, both steps are asked again.
          if (flags.share !== undefined) saveUsageSharing(flags.share === "true", {}, true);
        }
        return reply({ ok: true, data: await setupWithNews(user, options, flags.fresh === "1") }, options.emitReply !== false);
      }
      // Own-account: the gateway appended --panel-user and described the session in its environment.
      case "step-up-options":
      case "step-up-verify": {
        const user = flags["panel-user"] ?? "";
        if (!PANEL_USER_NAME_RE.test(user)) return failReply("missing panel user", undefined, options.emitReply !== false);
        const env = options.stepUp?.env ?? process.env;
        const seen = Number(env[SESSION_SEEN_ENV] || NaN);
        const input = verb === "step-up-verify" ? await readJsonRequest(options.input, 16 * 1024) : {};
        const data = stepUpAuth(verb === "step-up-options" ? "options" : "verify", user,
          { binding: env[SESSION_BINDING_ENV] ?? "", signedIn: sessionSignedIn(env), seen: Number.isSafeInteger(seen) && seen > 0 ? seen : null }, input,
          options.stepUp?.paths, options.stepUp?.now);
        return reply({ ok: true, data }, options.emitReply !== false);
      }
      case "my-access": {
        const user = flags["panel-user"] ?? "";
        if (!PANEL_USER_NAME_RE.test(user)) return failReply("missing panel user", undefined, options.emitReply !== false);
        const rawDomain = flags.domain ?? "";
        const domain = rawDomain ? validateDomain(rawDomain) : "";
        if (rawDomain && !domain) return failReply("invalid domain", undefined, options.emitReply !== false);
        return reply({ ok: true, data: buildMyAccessView(user, domain ?? "", options.access) }, options.emitReply !== false);
      }
      case "access-get":
        return reply({ ok: true, data: buildAccessAdminView(options.access, readAccessPanel(options.access?.panelDb ?? PANEL_DB)) }, options.emitReply !== false);
      case "access-save": {
        const body = await readJsonRequest(options.input, 64 * 1024);
        const panel = readAccessPanel(options.access?.panelDb ?? PANEL_DB);
        const nextPolicy = parseAccessPolicy(body, { userRoles: panel.userRoles, requireAllAddons: true });
        writeAccessPolicy(nextPolicy, {
          ...options.access,
          beforeWrite: (before) => {
            if (!policyWidensAccess(before, nextPolicy)) return;
            const held = stepUpHeld(options.stepUp?.env ?? process.env, ACCESS_STEP_UP_WORDING.prompt);
            if (held) throw held;
          },
        });
        return reply({ ok: true, data: buildAccessAdminView(options.access, panel) }, options.emitReply !== false);
      }
      case "usage-sharing": {
        if (flags.enabled !== undefined) {
          if (flags.enabled !== "true" && flags.enabled !== "false") return failReply("'usage-sharing' takes --enabled=true|false", undefined, options.emitReply !== false);
          saveUsageSharing(flags.enabled === "true", {}, flags.first === "true");
        }
        return reply({ ok: true, data: usageSharingStatus(enabledAddonNames()) }, options.emitReply !== false);
      }
      case "watch-job": {
        const jobsDir = options.jobsDir ?? MANAGER_JOBS_DIR;
        const wanted = id || latestManagerJob(jobsDir);
        if (!wanted) return failReply("no manager job to watch", undefined, options.emitReply !== false);
        if (!readManagerJob(wanted, jobsDir)) {
          return failReply(`no such job '${wanted}'`, undefined, options.emitReply !== false);
        }
        await watchJobRecord({
          dir: jobDir(jobsDir, wanted),
          read: () => ({ ok: true, data: readManagerJob(wanted, jobsDir) }),
          emit: (line) => {
            if (options.emitReply !== false) stdio.out(`${JSON.stringify(line)}\n`);
          },
        });
        return 0;
      }
      case "cloudflare-list": {
        const view = cloudflareConnectionViews(readFirewallEdgeNeeds(), firewallPermissionScopes(), options.cloudflare?.paths);
        return reply({ ok: true, data: { ...view, templates: tokenTemplates() } }, options.emitReply !== false);
      }
      case "cloudflare-save": {
        const body = await readJsonRequest(options.input, 32 * 1024);
        const saved = await saveCloudflareConnection(body, options.cloudflare);
        const view = cloudflareConnectionViews(readFirewallEdgeNeeds(), firewallPermissionScopes(), options.cloudflare?.paths);
        return reply({ ok: true, data: { ...view, templates: tokenTemplates(), id: saved.id, notice: saved.notice } }, options.emitReply !== false);
      }
      case "cloudflare-remove": {
        const body = await readJsonRequest(options.input, 4 * 1024);
        const removed = await removeCloudflareConnection(String(body.id ?? ""), options.cloudflare);
        const view = cloudflareConnectionViews(readFirewallEdgeNeeds(), firewallPermissionScopes(), options.cloudflare?.paths);
        return reply({ ok: true, data: { ...view, templates: tokenTemplates(), notice: removed.notice } }, options.emitReply !== false);
      }
      case "cloudflare-check": {
        await checkCloudflareConnections(options.cloudflare);
        const view = cloudflareConnectionViews(readFirewallEdgeNeeds(), firewallPermissionScopes(), options.cloudflare?.paths);
        return reply({ ok: true, data: { ...view, templates: tokenTemplates(), notice: "Checked Cloudflare connections." } }, options.emitReply !== false);
      }
      case "run": {
        if (!id) return failReply("'run' needs --job", undefined, options.emitReply !== false);
        const jobsDir = options.jobsDir ?? MANAGER_JOBS_DIR;
        const code = await runManagerJob(id, ops, jobsDir, options.locks, options.checksFile);
        return code === 0 ? reply({ ok: true, data: { jobId: id } }, options.emitReply !== false) : code;
      }
      default:
        return failReply(`unknown manager verb '${verb ?? ""}'`, undefined, options.emitReply !== false);
    }
  } catch (error) {
    return failReply(errorMessage(error), error instanceof ActionFailure ? error.data : undefined, options.emitReply !== false);
  }
}
