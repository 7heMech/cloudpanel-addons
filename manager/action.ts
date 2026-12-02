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
// operator pressing the button instead of typing the command. A release is
// installed because an administrator asked for it, or, only while root allows
// it, because the daily check marked a patch of the running release urgent.
//
// All three verbs end by restarting the manager, which is the process that
// asked for them. So none of them answers the request that started it: the
// create path writes a job record, hands the work to a transient systemd unit
// that outlives the restart, and returns a job id. The browser follows that id
// and reconnects once the manager is back.

import { errorMessage } from "../lib/errors";
import { ActionFailure, readJsonRequest } from "../lib/action";
import {
  checkCloudflareConnections, cloudflareConnectionViews, readFirewallEdgeNeeds, removeCloudflareConnection,
  saveCloudflareConnection, type CloudflareStorePaths,
} from "../lib/cloudflare/store";
import { tokenTemplates } from "../lib/cloudflare/tokens";
import type { ApiFetch } from "../lib/provider-http";
import { addonStateDir, CLI_BIN, LOCK_DIR, PANEL_DB } from "../lib/paths";
import { withPanelDb, withoutStandIns } from "../lib/panel-db";
import { listPanelUsers, PANEL_USER_NAME_RE, panelUserOwnsSite, panelUserRole } from "../lib/panel-users";
import {
  DELEGATABLE_ADDONS, DELEGATED_ADDON_META, effectiveLevelMap, effectiveRoleGrants, parseAccessPolicy,
  policyWidensAccess, readAccessPolicy, writeAccessPolicy, type AccessLevel, type AccessPolicy, type DelegatableAddon, type EffectiveAccess,
} from "../lib/delegated-access";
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
import { archRefusal } from "../lib/addon-definition";
import { ADDONS, ADDON_NAMES, addonNews, addonNoticeKeys, addonEnabled, releaseLine } from "../addons/catalog";
import { CLI_VERSION } from "../lib/version";
import { compareSemver } from "../lib/semver";
import { type OnProgress, Fatal, log, requireRoot } from "../lib/log";
import type { PanelHold } from "../lib/panel-holds";
import { changeSetupPrefs, setupStepIds, setupView, type SetupChange } from "./setup";
import { SESSION_BINDING_ENV, SESSION_SEEN_ENV } from "../lib/gateway-protocol";
import { sessionSignedIn, stepUpAuth, type StepUpPaths } from "./step-up";
import { saveUsageSharing, settleActivity, usageReport, usageSharingStatus } from "../lib/usage-share";
import { readSavedAnswer, runDailyCheck } from "../lib/update-check";
import {
  readUrgentUpdates, recordUrgentAttempt, saveUrgentUpdates, urgentTarget, type UrgentAttempt, type UrgentUpdatesPaths,
} from "../lib/urgent-updates";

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
  disable(addon: string): Promise<void> | void;
  /** With `version`, that release; otherwise the newest, as Install update does. */
  update(
    beforeManagerRestart?: () => void,
    onStep?: (step: string) => void,
    onProgress?: OnProgress,
    version?: string,
  ): Promise<void>;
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
  /** An automatic urgent update's target release. */
  urgent?: string;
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
  if (emit) process.stdout.write(`${JSON.stringify(body)}\n`);
  return 0;
}

function failReply(error: string, data?: unknown, emit = true): number {
  if (emit) process.stdout.write(`${JSON.stringify({ ok: false, error, ...(data !== undefined ? { data } : {}) })}\n`);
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

export function markNewsSeen(addons: string[] = ADDON_NAMES, file = NEWS_SEEN_FILE, version = CLI_VERSION, since = readNewsSince()): string[] {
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

export interface UrgentUpdatesView {
  enabled: boolean;
  /** The last automatic install, while the running release is not past it. */
  attempt: (UrgentAttempt & { outcome: "installed" | "running" | "failed" }) | null;
}

export function urgentUpdatesView(options: Pick<CreateJobOptions, "jobsDir" | "urgentUpdates" | "version"> = {}): UrgentUpdatesView {
  const { enabled, attempt } = readUrgentUpdates(options.urgentUpdates);
  const running = (options.version ?? CLI_VERSION).replace(/^v/, "");
  if (!attempt || compareSemver(running, attempt.version) > 0) return { enabled, attempt: null };
  if (running === attempt.version) return { enabled, attempt: { ...attempt, outcome: "installed" } };
  const jobsDir = options.jobsDir ?? MANAGER_JOBS_DIR;
  const job = attempt.jobId ? readManagerJob(attempt.jobId, jobsDir)?.job : undefined;
  if (job && jobIsLive("manager", jobsDir, job.id)) return { enabled, attempt: { ...attempt, outcome: "running" } };
  return { enabled, attempt: { ...attempt, outcome: "failed", error: attempt.error ?? (job?.error || "the update did not finish") } };
}

/**
 * Run by the repair timer after the daily check: while root allows it, starts
 * the update job for an urgent patch the saved answer names, once per release.
 * A failed attempt is not retried; Install update still is. Never throws.
 */
export async function installUrgentUpdate(options: CreateJobOptions & { answerFile?: string; now?: Date } = {}): Promise<string | null> {
  try {
    const state = readUrgentUpdates(options.urgentUpdates);
    if (!state.enabled) return null;
    const running = (options.version ?? CLI_VERSION).replace(/^v/, "");
    const target = urgentTarget(readSavedAnswer(options.answerFile, options.urgentUpdates?.uid), running);
    if (!target || state.attempt?.version === target || state.tried.includes(target)) return null;
    if (activeManagerJob(options.jobsDir)) return null;
    const answers: { ok?: boolean; error?: string; data?: { jobId?: string; existing?: boolean } }[] = [];
    await createJob("update", "", { ...options, urgent: target, emitReply: false, onReply: (res) => answers.push(res) });
    const started = answers[0];
    if (started?.ok && started.data?.existing) return null;
    recordUrgentAttempt({
      version: target,
      from: running,
      at: (options.now ?? new Date()).toISOString(),
      jobId: started?.ok ? started.data?.jobId ?? null : null,
      error: started?.ok ? null : started?.error ?? "the update job did not start",
    }, options.urgentUpdates);
    log.ok(started?.ok ? `installing urgent update ${target} automatically` : `could not start urgent update ${target}: ${started?.error ?? "no answer"}`);
    return target;
  } catch (error) {
    log.warn(`automatic urgent update failed: ${errorMessage(error)}`);
    return null;
  }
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

export function latestManagerJob(jobsDir = MANAGER_JOBS_DIR): string | null {
  return listJobIds(jobsDir)[0] ?? null;
}

export function readManagerJob(id: string, jobsDir = MANAGER_JOBS_DIR): { job: ManagerJobView; log: string } | null {
  const dir = jobDir(jobsDir, id);
  if (!existsSync(dir)) return null;
  return {
    job: {
      id,
      kind: jobGet(dir, "kind"),
      addon: jobGet(dir, "addon"),
      ...jobCommonFields(dir),
      event: jobGet(dir, "event"),
      ...(jobGet(dir, "urgent") ? { urgent: jobGet(dir, "urgent") } : {}),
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
function rejectImpossible(kind: ManagerJobKind, addon: string, options: Pick<CreateJobOptions, "locks" | "arch">): string | null {
  if (kind === "update") return null;
  if (!ADDON_NAMES.includes(addon)) return `unknown addon '${addon}'`;
  if (kind === "disable") {
    const locked = disableLocked(addon, options.locks);
    if (locked) return locked;
  }
  const isEnabled = enabled(addon);
  if (kind === "enable" && isEnabled) return `${addon} is already enabled`;
  if (kind === "disable" && !isEnabled) return `${addon} is already disabled`;
  if (kind === "enable") return archRefusal(ADDONS[addon]!, options.arch);
  return null;
}

/** Enabling only adds protection, so a lock refuses disabling alone. */
function disableLocked(addon: string, locks?: CreateJobOptions["locks"]): string | null {
  return addonLocked(addon, locks?.file, locks?.rootUid) ? `root has locked ${addon}; run clp-addons unlock ${addon} on the server first` : null;
}

function describe(kind: ManagerJobKind, addon: string, urgent?: string): string {
  if (kind === "update") return urgent ? `clp-addons update --version=v${urgent}` : "clp-addons update";
  return `clp-addons ${kind} ${addon}`;
}

export interface CreateJobOptions {
  jobsDir?: string;
  newsFile?: string;
  setupFile?: string;
  sinceFile?: string;
  version?: string;
  stateDir?: string;
  lockDir?: string;
  startUnit?: typeof startJobUnit;
  emitReply?: boolean;
  onReply?: (res: any) => void;
  /** Tests only: a lock file of their own, owned by them. */
  locks?: { file: string; rootUid: number };
  /** Tests only: the architecture in place of this box's. */
  arch?: string;
  /** Tests only: JSON stdin for verbs that take a body. */
  input?: string;
  /** Tests only: step-up state and the gateway's environment. */
  stepUp?: { paths?: StepUpPaths; env: Record<string, string | undefined>; now?: number };
  /** Tests only: Cloudflare store paths and fetch override. */
  cloudflare?: { paths?: Partial<CloudflareStorePaths>; fetch?: ApiFetch };
  /** Tests only: delegated access policy file, lock, panel database, and enabled addons override. */
  access?: { file: string; lockFile?: string; rootUid: number; serviceGid?: number | null; panelDb?: string; enabledAddons?: readonly string[] };
  /** Tests only: the urgent-updates state file and its owner. */
  urgentUpdates?: UrgentUpdatesPaths;
  /** An update job that installs this release, started because the daily check marked it urgent. */
  urgent?: string;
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
  const tabs = enabledList
    .filter((addon) => {
      const slug = DELEGATED_ADDON_META[addon].tabSlug;
      if (!slug) return false;
      if (domain && domainOwned === false) return false;
      return admin || grants[addon] !== "off";
    })
    .map((addon) => DELEGATED_ADDON_META[addon].tabSlug!);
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
 * manager can be shown through this action.
 */
export async function createJob(
  kind: ManagerJobKind,
  addon: string,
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

  const refusal = rejectImpossible(kind, addon, options);
  if (refusal) return emitFail(refusal);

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

      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const urgent = kind === "update" ? options.urgent : undefined;
      const { id, dir } = recordQueuedJob(
        jobsDir,
        { kind, addon: kind === "update" ? "" : addon, ...(urgent ? { urgent } : {}) },
        kind === "update" ? "queued" : `queued: ${kind} ${addon}`,
      );
      const logPath = join(dir, "log");

      const started = startUnit({
        addon: "manager",
        id,
        description: describe(kind, addon, urgent),
        actionBinary: CLI_BIN,
        properties: [`StandardOutput=append:${logPath}`, `StandardError=append:${logPath}`],
      });
      if (!started.ok) {
        rmSync(dir, { recursive: true, force: true });
        return emitFail(started.stderr.trim() || started.stdout.trim() || "could not start the job");
      }
      return emitOk({ ok: true, data: { jobId: id, existing: false } });
    });
  } catch (error) {
    return emitFail(errorMessage(error));
  }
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
  id: string, ops: ManagerOps, jobsDir = MANAGER_JOBS_DIR, locks?: CreateJobOptions["locks"],
): Promise<number> {
  const dir = jobDir(jobsDir, id);
  if (!existsSync(dir)) return failReply(`no such job '${id}'`);
  const kind = jobGet(dir, "kind");
  const addon = jobGet(dir, "addon");

  markJobRunning(dir);
  try {
    if (kind === "enable") {
      jobSet(dir, "step", `enabling ${addon}`);
      await ops.enable(addon);
    } else if (kind === "disable") {
      // Again here: root may have locked it while the job waited to start.
      const locked = disableLocked(addon, locks);
      if (locked) throw new Fatal(locked);
      jobSet(dir, "step", `disabling ${addon}`);
      await ops.disable(addon);
    } else if (kind === "update") {
      const urgent = jobGet(dir, "urgent");
      if (urgent && !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(urgent)) throw new Fatal(`job '${id}' names no release to install`);
      jobSet(dir, "step", urgent ? `installing urgent update ${urgent}` : "installing the latest release");
      await ops.update(() => {
        jobSet(dir, "step", "restarting background services");
        jobSet(dir, "event", "restarting");
      }, (step) => {
        log.step(step);
        jobSet(dir, "step", step);
      }, (progress, done) => {
        if (done) log.step(progress);
        jobSet(dir, "step", progress);
      }, urgent || undefined);
    } else {
      throw new Fatal(`job '${id}' has no kind this binary knows how to run`);
    }
  } catch (error) {
    jobSet(dir, "event", "");
    jobSet(dir, "error", errorMessage(error));
    jobSet(dir, "finishedAt", jobTimestamp());
    jobSet(dir, "state", "failed");
    return 1;
  }
  jobSet(dir, "event", "");
  jobSet(dir, "step", kind === "update" ? "updated" : `${kind}d ${addon}`);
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
  const addon = flags.addon ?? "";
  const id = flags.job ?? flags.id ?? "";
  // Joined onto the jobs directory, so checked here too, not only by the web side.
  if (id && !JOB_ID_RE.test(id)) return failReply("not a valid job id", undefined, options.emitReply !== false);

  try {
    switch (verb) {
      case "enable":
      case "disable":
        if (!addon) return failReply(`'${verb}' needs --addon`, undefined, options.emitReply !== false);
        return await createJob(verb, addon, options);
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
      case "news-seen": {
        const since = readNewsSince(options.sinceFile);
        return reply({ ok: true, data: { since, seen: readNewsSeen(options.newsFile, options.version, since) } }, options.emitReply !== false);
      }
      case "mark-news-seen":
        if (addon && !ADDONS[addon]) return failReply(`unknown addon '${addon}'`, undefined, options.emitReply !== false);
        return reply({ ok: true, data: markNewsSeen(addon ? [addon] : undefined, options.newsFile, options.version, readNewsSince(options.sinceFile)) }, options.emitReply !== false);
      case "setup":
      case "setup-pref": {
        const user = flags.user ?? "";
        if (!PANEL_USER_NAME_RE.test(user)) return failReply("not a valid panel user", undefined, options.emitReply !== false);
        if (verb === "setup-pref") {
          const step = flags.skip ?? flags.unskip;
          if (step !== undefined && !setupStepIds().includes(step)) return failReply(`no Setup step '${step}'`, undefined, options.emitReply !== false);
          const change: SetupChange | null = flags.skip !== undefined ? { skip: flags.skip }
            : flags.unskip !== undefined ? { unskip: flags.unskip }
            : flags.hidden === "true" || flags.hidden === "false" ? { hidden: flags.hidden === "true" }
            : null;
          if (!change) return failReply("'setup-pref' needs --skip, --unskip or --hidden=true|false", undefined, options.emitReply !== false);
          changeSetupPrefs(user, change, options.setupFile);
        }
        return reply({ ok: true, data: await setupView(user, options.setupFile, undefined, undefined, undefined, { fresh: flags.fresh === "1" }) }, options.emitReply !== false);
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
          saveUsageSharing(flags.enabled === "true");
        }
        return reply({ ok: true, data: usageSharingStatus(enabledAddonNames()) }, options.emitReply !== false);
      }
      case "urgent-updates":
        return reply({ ok: true, data: urgentUpdatesView(options) }, options.emitReply !== false);
      // Switching off needs step-up, which the gateway asks for (`enabled-no`).
      case "set-urgent-updates":
        if (flags.enabled !== "yes" && flags.enabled !== "no") return failReply("'set-urgent-updates' takes --enabled yes|no", undefined, options.emitReply !== false);
        saveUrgentUpdates(flags.enabled === "yes", options.urgentUpdates);
        return reply({ ok: true, data: urgentUpdatesView(options) }, options.emitReply !== false);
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
            if (options.emitReply !== false) process.stdout.write(`${JSON.stringify(line)}\n`);
          },
        });
        return 0;
      }
      case "cloudflare-list": {
        const edge = readFirewallEdgeNeeds();
        const view = cloudflareConnectionViews(edge, { includeDns: false, includeEdge: true, requirePanelGate: true }, options.cloudflare?.paths);
        return reply({ ok: true, data: { ...view, templates: tokenTemplates(edge) } }, options.emitReply !== false);
      }
      case "cloudflare-save": {
        const body = await readJsonRequest(options.input, 32 * 1024);
        const saved = await saveCloudflareConnection(body, options.cloudflare);
        const edge = readFirewallEdgeNeeds();
        const view = cloudflareConnectionViews(edge, { includeDns: false, includeEdge: true, requirePanelGate: true }, options.cloudflare?.paths);
        return reply({ ok: true, data: { ...view, templates: tokenTemplates(edge), id: saved.id, notice: saved.notice } }, options.emitReply !== false);
      }
      case "cloudflare-remove": {
        const body = await readJsonRequest(options.input, 4 * 1024);
        const removed = await removeCloudflareConnection(String(body.id ?? ""), options.cloudflare);
        const edge = readFirewallEdgeNeeds();
        const view = cloudflareConnectionViews(edge, { includeDns: false, includeEdge: true, requirePanelGate: true }, options.cloudflare?.paths);
        return reply({ ok: true, data: { ...view, templates: tokenTemplates(edge), notice: removed.notice } }, options.emitReply !== false);
      }
      case "cloudflare-check": {
        await checkCloudflareConnections(options.cloudflare);
        const edge = readFirewallEdgeNeeds();
        const view = cloudflareConnectionViews(edge, { includeDns: false, includeEdge: true, requirePanelGate: true }, options.cloudflare?.paths);
        return reply({ ok: true, data: { ...view, templates: tokenTemplates(edge), notice: "Checked Cloudflare connections." } }, options.emitReply !== false);
      }
      case "run": {
        if (!id) return failReply("'run' needs --job", undefined, options.emitReply !== false);
        const jobsDir = options.jobsDir ?? MANAGER_JOBS_DIR;
        const code = await runManagerJob(id, ops, jobsDir, options.locks);
        return code === 0 ? reply({ ok: true, data: { jobId: id } }, options.emitReply !== false) : code;
      }
      default:
        return failReply(`unknown manager verb '${verb ?? ""}'`, undefined, options.emitReply !== false);
    }
  } catch (error) {
    return failReply(errorMessage(error), error instanceof ActionFailure ? error.data : undefined, options.emitReply !== false);
  }
}
