import { errorMessage } from "../../lib/errors";
import { PANEL_IDENTITY_PATH } from "../../lib/paths";
import { readPanelSiteDomains } from "../../lib/panel-db";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, cpSync, existsSync, fstatSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  at, copyFileAt, copyFileNoFollow, copyTreeNoFollow, mkdirNoFollow, openFileNoFollow, removeNoFollow, withDirNoFollow, type CopiedFiles,
} from "../../lib/no-follow";
import {
  ActionFailure, emitActionOk, failAction, parseActionFlags, parseDelegatedFlags, reportActionFailure, requireRoot,
} from "../../lib/action";
import { runCommand } from "../../lib/command";
import { diskShortage, diskUse } from "../../lib/disk-space";
import { validateDomain } from "../../lib/panel-identity";
import { availableSiteUser, replaceSiteUserPassword, siteUserTaken } from "../../lib/site-user";
import { isRegularFile, randomSitePassword, readable } from "../../lib/files";
import { validateFlag, validatePort, validateTag } from "../../lib/validate";
import { tryAcquireFileLockSync, withFileLock } from "../../lib/file-lock";
import {
  diagnostic, emitJob, forwardCommandOutput, isActiveJobState, jobCommonFields, jobDir, jobGet, jobIsLive, jobSet, jobTimestamp,
  jobViews, listJobIds, markJobDone, markJobRunning, pruneJobs, queueJob, recordJobFailure, requireJobDir,
  findOlderThan, setJobStep, startJobTranscript, validateJobId as validJobId, watchJob,
  type JobTranscript, type PruneJobsResult,
} from "../../lib/job-store";
import { INSTATIC_VERBS } from "./verbs";
import { dataElsewhere, type ContainerChange } from "./app/container";
import { FIRST_SERVER_TAG, serverRefusal } from "./app/tags";
import { authorizeDelegatedAction } from "../../lib/delegated-access";
import { ensureMailBridge, MAIL_PORT } from "./mail-bridge";
import { seedRelayConnector } from "./mail-setup";
import { endSupervision, hasOwnUnit, isSupervised, pauseSupervision, superviseInstance } from "./supervisor";
import {
  assertSafePath, checkStorage, enforceOwnership, homeStorage, instanceDir, instanceDomains, instanceStorage, isDirectory, legacyStorage, listInstanceDirs,
  binaryReplaced, commandCombinedOutput, panelSiteExists, pathsFor, privateStage, queryPanel, readMeta, resolveOwner, runDiagnostic, runtimeOf, secretKey, siteUserOf, waitForUpdate, whileSitesMayMove, writeMetaFile,
  writePrivateNoFollow, type InstanceStorage, type InstaticActionOptions, type InstaticActionPaths, type SnapshotSources,
} from "./instance";
import {
  changedContainer, containerChange, containerExists, containerName, containerState, containerStatus, containerStatuses, removeContainer, startInstance, stopContainer,
} from "./docker";
import { installSite, removeSite, siteLogs, siteRestarts, siteState, siteStates, startSite, unitRuns, type SiteRun } from "./systemd";
import { readSockets, socketAddress } from "./proc-net";
import { ensureRelease } from "./release";
import { dockerLeftover, keepDocker, removeDocker } from "./docker-leftover";

export { DEFAULT_INSTATIC_ACTION_PATHS, homeStorage, instanceStorage, type InstaticActionPaths } from "./instance";

const HEALTH_TIMEOUT = 60;
const CRASHES = 3;

// Creation records are kept as long as the stager's clone records, so the two
// addons expire their history on the same schedule.
const JOB_RETENTION_DAYS = 14;
const UPDATE_TURN = "instatic-updates.lock";

// A recovery archive holds the database, its key and the instance record, never uploads.
const RECOVERY_LIMITS = { archive: 512 * 1024 * 1024, database: 1024 * 1024 * 1024, text: 64 * 1024 };

const RECOVERY_READ_MS = 60_000;

export interface InstaticJobView {
  id: string;
  domain: string;
  port: number;
  tag: string;
  tls: boolean;
  /** Absent on records written before it was kept. */
  certificate?: "issued" | "failed" | "none";
  /** Records written before updates were jobs are creations. */
  kind: InstaticJobKind;
  /** Where a finished snapshot or deletion put its archive. */
  archive?: string;
  /** The version an update started from. */
  fromTag?: string;
  state: "queued" | "running" | "done" | "failed" | "unknown";
  step: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

type InstaticVerb = keyof typeof INSTATIC_VERBS;

interface ParsedInstaticAction {
  verb: InstaticVerb;
  domain: string;
  port: string;
  tag: string;
  confirm: string;
  tls: string;
  job: string;
  isAsync: boolean;
  fromBackup?: boolean;
  asUser: string;
  accessLevel: "" | "read" | "write";
}

interface SiteProxyCheck {
  ok: boolean;
  reason: string;
}

function validateJobId(id: string): string {
  if (!validJobId(id)) failAction(`'${id}' is not a valid job id`);
  return id;
}

function certificateOf(dir: string): Pick<InstaticJobView, "certificate"> {
  const value = jobGet(dir, "certificate");
  return value === "issued" || value === "failed" || value === "none" ? { certificate: value } : {};
}

const JOB_KINDS = { create: "the creation", update: "an update", snapshot: "a snapshot", delete: "the deletion", move: "the move off Docker" } as const;

type InstaticJobKind = keyof typeof JOB_KINDS;

/** Creations are recorded without a kind. */
function jobKind(dir: string): InstaticJobKind {
  const kind = jobGet(dir, "kind");
  return Object.hasOwn(JOB_KINDS, kind) ? kind as InstaticJobKind : "create";
}

function jobConflict(domain: string): (dir: string, state: string) => string | null {
  return (dir, state) => jobGet(dir, "domain") === domain ? `${JOB_KINDS[jobKind(dir)]} of ${domain} is already ${state}` : null;
}

/** Refuses at once what would otherwise wait for a running job's lock until the page gives up. */
function refuseWhileJobRuns(domain: string, paths: InstaticActionPaths): void {
  for (const id of listJobIds(paths.jobsDir)) {
    const dir = jobDir(paths.jobsDir, id);
    const refusal = jobConflict(domain)(dir, jobGet(dir, "state"));
    if (refusal && jobIsLive("instatic", paths.jobsDir, id)) failAction(refusal);
  }
}

function jobJson(dir: string, id: string): InstaticJobView {
  const common = jobCommonFields(dir);
  const state = (["queued", "running", "done", "failed"].includes(common.state)
    ? common.state
    : "unknown") as InstaticJobView["state"];
  return {
    id,
    domain: jobGet(dir, "domain"),
    port: Number(jobGet(dir, "port")) || 0,
    tag: jobGet(dir, "tag"),
    tls: jobGet(dir, "tls") === "yes",
    ...certificateOf(dir),
    kind: jobKind(dir),
    ...(jobGet(dir, "archive") ? { archive: jobGet(dir, "archive") } : {}),
    ...(jobGet(dir, "fromTag") ? { fromTag: jobGet(dir, "fromTag") } : {}),
    state,
    step: common.step,
    createdAt: common.createdAt,
    // Absent rather than empty: the UI renders a row per timestamp it has.
    startedAt: common.startedAt || undefined,
    finishedAt: common.finishedAt || undefined,
    error: common.error || undefined,
  };
}

function setStep(dir: string, step: string): void {
  setJobStep("instatic", dir, step);
}

function validateRunnableTag(tag: string): void {
  const refusal = serverRefusal(validateTag(tag));
  if (refusal) failAction(refusal);
}

function parseAction(argv: string[], paths: InstaticActionPaths, options?: InstaticActionOptions): ParsedInstaticAction {
  const checkDomain = (value: string) => (options?.domainValidator ? options.domainValidator(value) : validateDomain(value, paths.panelIdentityFile));
  if (argv.length === 0) {
    failAction("usage: clp-addons action instatic {list|create|update|recreate|start|stop|restart|delete|snapshot|backup|status|logs|job|watch-job|jobs|prune|run|docker|remove-docker|keep-docker} [options]");
  }
  const verb = argv[0] as string;
  const { values, booleans } = parseActionFlags(argv.slice(1), {
    values: ["--domain", "--port", "--tag", "--confirm", "--tls", "--job", "--as-user", "--access-level"],
    booleans: ["--from-backup", "--async"],
  });
  const domain = values["--domain"] ?? "";
  const port = values["--port"] ?? "";
  const tag = values["--tag"] ?? "";
  const confirm = values["--confirm"] ?? "";
  const tls = values["--tls"] ?? "no";
  const job = values["--job"] ?? "";
  const isAsync = Boolean(booleans["--async"]);
  const fromBackup = Boolean(booleans["--from-backup"]);
  const { asUser, accessLevel } = parseDelegatedFlags(values);

  let normalizedDomain = domain;
  if (fromBackup && verb !== "recreate") failAction("--from-backup is only valid with recreate");
  switch (verb) {
    case "list":
    case "jobs":
    case "prune":
    case "docker":
    case "remove-docker":
    case "keep-docker":
      break;
    case "backup":
      if (domain) normalizedDomain = checkDomain(domain);
      break;
    case "job":
    case "watch-job":
    case "run":
      if (!job) failAction(`${verb} requires --job`);
      validateJobId(job);
      break;
    case "create":
      normalizedDomain = checkDomain(domain);
      validatePort(port);
      validateRunnableTag(tag);
      validateFlag(tls, "tls");
      break;
    case "update":
      normalizedDomain = checkDomain(domain);
      validateRunnableTag(tag);
      break;
    case "start":
    case "stop":
    case "restart":
    case "recreate":
    case "snapshot":
    case "status":
    case "logs":
    case "delete":
      normalizedDomain = checkDomain(domain);
      break;
    default:
      failAction(`unknown verb: '${verb}'`);
  }

  switch (verb) {
    case "list":
    case "jobs":
    case "prune":
    case "docker":
    case "remove-docker":
    case "keep-docker":
      // This intentionally omits --tls, preserving the original clp-action-instatic
      // wrapper's accepted-but-ignored option for compatibility.
      if (domain || port || tag || confirm || job) failAction(`${verb} takes no arguments`);
      break;
    case "job":
    case "watch-job":
    case "run":
      if (domain || port || tag || confirm) failAction(`${verb} takes only --job`);
      break;
    case "update":
      if (port) failAction("update does not take --port");
      break;
    case "delete":
      if (port || tag) failAction("delete takes only --domain and --confirm");
      break;
    case "create":
      break;
    default:
      if (port || tag || confirm || job) failAction(`${verb} takes only --domain`);
      break;
  }

  if (verb === "backup" && (isAsync || tls !== "no")) failAction("backup takes only --domain");
  if (asUser && ["run", "prune", "backup", "docker", "remove-docker", "keep-docker"].includes(verb)) {
    failAction(`${verb} does not accept --as-user`);
  }
  return { verb: verb as InstaticVerb, domain: normalizedDomain, port, tag, confirm, tls, job, isAsync, fromBackup, asUser, accessLevel };
}

function removeStorage(storage: SnapshotSources): void {
  checkStorage(storage);
  for (const path of [storage.dataDir, storage.uploadsDir, storage.envFile]) removeNoFollow(path);
}

/** For an operation already failing, which a path that cannot be removed must not stop. */
function discardStorage(storage: SnapshotSources): void {
  for (const path of [storage.dataDir, storage.uploadsDir, storage.envFile]) {
    try {
      removeNoFollow(path);
    } catch (error) {
      diagnostic(`[instatic] WARN: could not remove ${path}: ${errorMessage(error)}\n`);
    }
  }
}

function requireEmptyStorage(storage: SnapshotSources): void {
  checkStorage(storage);
  for (const path of [storage.dataDir, storage.uploadsDir, storage.envFile]) {
    if (existsSync(path)) failAction(`storage already exists at ${path}; refusing to overwrite it`);
  }
}

function rejectOrphanedLegacyStorage(dir: string): void {
  for (const entry of ["data", "uploads", "instatic.env"]) {
    if (existsSync(join(dir, entry))) failAction(`existing application data at ${dir} has no metadata; restore its meta.json before recreating`);
  }
}

function panelSiteDomains(paths: InstaticActionPaths): { readable: boolean; domains: Set<string> } {
  return readPanelSiteDomains(paths.panelDb);
}

function siteIsOurProxy(domain: string, port: string | number, paths: InstaticActionPaths): SiteProxyCheck {
  if (!readable(paths.panelDb)) return { ok: false, reason: "the panel database could not be read" };
  try {
    const row = queryPanel(paths, (db) => db.query(
      "SELECT type, COALESCE(reverse_proxy_url, '') AS url FROM site WHERE domain_name = ?;",
    ).get(domain) as { type?: unknown; url?: unknown } | null);
    const type = typeof row?.type === "string" ? row.type : "";
    const url = typeof row?.url === "string" ? row.url : "";
    if (type !== "reverse-proxy") return { ok: false, reason: `it is a '${type}' site, not a reverse proxy` };
    const expected = `http://127.0.0.1:${String(port)}`;
    if (url !== expected) return { ok: false, reason: `it proxies '${url}' rather than ${expected}` };
    return { ok: true, reason: "" };
  } catch {
    return { ok: false, reason: "the panel database could not be read" };
  }
}

export function portHolder(port: number, self: string, paths: InstaticActionPaths): string | null {
  for (const domain of listInstanceDirs(paths.dataBaseDir)) {
    if (domain === self) continue;
    const meta = join(paths.dataBaseDir, domain, "meta.json");
    if (!isRegularFile(meta)) continue;
    if (readMeta("port", meta) === String(port)) return `the instance for ${domain}`;
  }

  const listening = runCommand("ss", ["-ltnH", `sport = :${port}`]);
  if (listening.stdout.trim()) return `something already listening on 127.0.0.1:${port}`;
  return null;
}

/** A site systemd cannot enable serves until it stops; repair tries again. */
function keepRunning(domain: string, paths: InstaticActionPaths): void {
  try {
    superviseInstance(domain, paths.systemdDir);
  } catch (error) {
    diagnostic(`[instatic] WARN: ${domain} will not start again after a crash or a reboot yet: ${errorMessage(error)}\n`);
  }
}

/** The mail listener, and the containers' network while a site still runs in one. Sites serve without it. */
export function keepMailBridge(paths: InstaticActionPaths = pathsFor()): void {
  if (!instanceDomains(paths).length) return;
  try {
    ensureMailBridge({ systemdDir: paths.systemdDir, containers: instanceDomains(paths, "docker").length > 0 });
  } catch (error) {
    diagnostic(`[instatic] WARN: Instatic mail cannot reach the server yet: ${errorMessage(error)}\n`);
  }
}

/**
 * Once per instance: the first time its Instatic has mail tables, an empty
 * mail setup gets the bridge as its connector. A connector the admin later
 * removes stays removed, and a restored site keeps what its backup had.
 * `mailPort` in the record says that no connector is left at a container's
 * port; repair tries again without it.
 */
function connectMail(domain: string, storage: SnapshotSources, metaFile: string, paths: InstaticActionPaths): void {
  keepMailBridge(paths);
  let recorded: Record<string, unknown>;
  try { recorded = JSON.parse(readFileSync(metaFile, "utf8")); } catch { return; }
  // Also when it adds none: a connector from a container has the port the bridge had there.
  const seeds = recorded.mailConnected !== true;
  try {
    const result = seedRelayConnector(siteUserOf(domain, paths) ?? "", join(storage.dataDir, "instatic.db"), seeds ? `noreply@${domain}` : "", paths.actionBinary);
    if (result === "seeded") diagnostic(`[instatic] email sends through smtp-relay as noreply@${domain}\n`);
    writeMetaFile(metaFile, JSON.stringify({ ...recorded, ...(seeds && result !== "no-mail" ? { mailConnected: true } : {}), mailPort: MAIL_PORT }, null, 2) + "\n");
  } catch (error) {
    diagnostic(`[instatic] WARN: could not set up email for ${domain}: ${errorMessage(error)}\n`);
  }
}

/** For repair: the mail setup of sites where it failed. It only writes to the site's database, so the site runs on. */
export function retryMail(options?: InstaticActionOptions): void {
  const paths = pathsFor(options);
  const panel = panelSiteDomains(paths);
  for (const domain of instanceDomains(paths, "systemd")) {
    const meta = join(instanceDir(domain, paths), "meta.json");
    if (!panel.domains.has(domain) || readMeta("mailPort", meta) === String(MAIL_PORT) || existsSync(changeFile(domain, paths))) continue;
    const lock = tryAcquireFileLockSync(join(paths.lockDir, `${domain}.lock`));
    if (!lock) continue;
    try {
      connectMail(domain, homeStorage(domain, paths), meta, paths);
    } catch (error) {
      diagnostic(`[instatic] WARN: ${domain}: ${errorMessage(error)}\n`);
    } finally {
      lock.release();
    }
  }
}

/** Upstream has no server for some older versions; a site on one of those goes to the first that has. */
function serverTag(tag: string): string {
  return serverRefusal(tag) ? FIRST_SERVER_TAG : tag;
}

/** A site's key, made with the site and never again. */
function ensureKey(storage: SnapshotSources, domain: string): void {
  checkStorage(storage);
  if (isRegularFile(storage.envFile)) return void secretKey(storage.envFile);
  if (isDirectory(storage.dataDir) && readdirSync(storage.dataDir).length > 0) {
    failAction(`missing encryption key for ${domain}; restore the original .instatic.env before starting`);
  }
  diagnostic(`[instatic] generating a master key for ${domain}\n`);
  writePrivateNoFollow(storage.envFile, `INSTATIC_SECRET_KEY=${randomBytes(32).toString("base64")}\n`);
}

/** What ran a site before an operation replaces it, for a failed one to go back to. */
interface PreviousRun {
  docker: boolean;
  present: boolean;
  state: string;
  /** Whether its container runs another version than recorded, which the data can be of. */
  otherVersion: boolean;
  /** After its unit was paused, which stops one that is not a container. */
  stop(): void;
  /** Makes it what runs the site again, and starts it if it ran before `change`. */
  restore(change: Change): Promise<void>;
}

function previousRun(domain: string, storage: InstanceStorage, paths: InstaticActionPaths): PreviousRun {
  if (runtimeOf(domain, paths) === "systemd") {
    const meta = storage.metaFile!;
    const run = recordedRun(meta);
    return {
      docker: false, present: true, state: siteState(domain), otherVersion: false,
      stop: () => {},
      restore: async ({ wasRunning }) => {
        if (wasRunning) await startSite(domain, run, storage, paths);
        else installSite(domain, run, storage, paths);
      },
    };
  }
  const name = containerName(domain);
  let present = false;
  try { present = containerExists(name); }
  // A restore onto a new server, whose Docker is off, has none.
  catch (error) { if (isRegularFile(join(instanceDir(domain, paths), "meta.json"))) throw error; }
  if (present && containerExists(`${name}-prev`)) failAction(`previous container ${name}-prev still exists; resolve the earlier operation before retrying`);
  // Refuses a container with the site's data elsewhere: replaced, that could be lost.
  const changed = (): ContainerChange | null => {
    const change = containerChange(domain, containerStatus(name), paths, storage);
    if (change === "data") failAction(dataElsewhere(domain));
    return change;
  };
  return {
    docker: true, present, state: present ? containerState(name) : "", otherVersion: present && changed() === "version",
    stop: () => {
      if (!present) return;
      // Again, as somebody can have made another one during a download.
      changed();
      stopContainer(name);
    },
    restore: async (change) => {
      removeSite(domain, paths);
      if (change.container && change.wasRunning) startInstance(name, domain, storage, paths);
    },
  };
}

/**
 * A replacement under way, kept in the instance's directory until it is over.
 * The job can be killed at any point, and what its site then runs is not what
 * its record says. See "Replacement and rollback" in docs/decisions/instatic.md.
 */
interface Change {
  /**
   * `changing` from when the data may differ, `starting` once it is the new version's, `serving` once that passed its
   * check. Going back, `undoing` until the data is as it was, and `restored` from then on.
   */
  phase: "stopping" | "changing" | "starting" | "serving" | "undoing" | "restored";
  /** What the instance's record becomes. */
  record: Record<string, unknown>;
  wasRunning: boolean;
  wasSupervised: boolean;
  keepStopped: boolean;
  /** A container has to go once the site serves without it. */
  container: boolean;
  /** Older storage is copied into the site's home, and stays until that serves. */
  migrates: boolean;
  /** The data from before an update. */
  snapshot: string;
  /** A restore's working directory, with the data from before it. */
  stage: string;
}

const changeFile = (domain: string, paths: InstaticActionPaths) => join(instanceDir(domain, paths), "change.json");

function saveChange(domain: string, change: Change, phase: Change["phase"], paths: InstaticActionPaths): void {
  change.phase = phase;
  writeMetaFile(changeFile(domain, paths), JSON.stringify(change, null, 2) + "\n");
}

function endChange(domain: string, paths: InstaticActionPaths): void {
  rmSync(changeFile(domain, paths), { force: true });
}

const changedRun = ({ record }: Change): SiteRun => ({ port: validatePort(String(record.port)), tag: validateTag(String(record.tag)) });

const previousData = (stage: string) => ({ dataDir: join(stage, "previous", "data"), envFile: join(stage, "previous", "instatic.env"), uploadsDir: join(stage, "previous", "uploads") });

/** Puts back the data and what ran before. Returns what could not be. */
async function undoChange(domain: string, change: Change, before: PreviousRun, storage: InstanceStorage, paths: InstaticActionPaths): Promise<string[]> {
  const { tag } = changedRun(change);
  const changed = change.phase !== "stopping" && change.phase !== "restored";
  // Disabled, not only stopped: a reboot must not start it on data that is half back.
  const [stuck] = await rollback([() => endSupervision(domain, paths.systemdDir)]);
  if (stuck) return [`${tag} could not be stopped: ${stuck}${change.container ? "; its container stays stopped, as both would use the site's data; start the site in Instatic CMS to try again" : ""}`];
  // The way back must not end for want of a note on it.
  const note = (phase: Change["phase"]) => {
    try { saveChange(domain, change, phase, paths); }
    catch (error) { diagnostic(`[instatic] WARN: ${errorMessage(error)}\n`); }
  };
  const problems = await rollback([
    changed && (() => {
      note("undoing");
      if (change.migrates) return discardStorage(homeStorage(domain, paths));
      if (change.stage) {
        checkStorage(storage, false);
        removeNoFollow(storage.dataDir);
        removeNoFollow(storage.envFile);
        copyStorage(previousData(change.stage), storage, false);
      } else if (change.snapshot) restoreLocalSnapshot(change.snapshot, storage);
      else return;
      enforceOwnership(storage, resolveOwner(domain, paths));
    }),
  ]);
  // From here the site takes changes again, which putting the data back once more would lose.
  if (changed && !problems.length) note("restored");
  // On data that did not come back, the old version could do more harm than a stopped site.
  if (!problems.length) problems.push(...await rollback([() => before.restore(change)]));
  if (problems.length) endFailedSupervision(domain, paths);
  else if (change.wasRunning || change.wasSupervised) keepRunning(domain, paths);
  return problems;
}

/** Makes the version that serves the site's own, and clears what it replaced. */
function completeChange(domain: string, change: Change, paths: InstaticActionPaths): { status: string; previousData: string } {
  const dir = instanceDir(domain, paths);
  const meta = join(dir, "meta.json");
  saveChange(domain, change, "serving", paths);
  writeMetaFile(meta, JSON.stringify(change.record, null, 2) + "\n");
  connectMail(domain, homeStorage(domain, paths), meta, paths);
  const removed = !change.container || dropContainer(domain);
  if (change.migrates && removed) {
    try { removeStorage(legacyStorage(domain, paths)); }
    catch (error) { diagnostic(`[instatic] WARN: migrated successfully but could not remove old storage: ${String(error)}\n`); }
  }
  pruneSnapshots(join(dir, "snapshots"));
  let status = "running";
  if (change.keepStopped) {
    try {
      endSupervision(domain, paths.systemdDir);
      status = "exited";
      diagnostic(`[instatic] ${domain} was stopped before, so it is stopped again at ${change.record.tag}; start it when you want it to serve\n`);
    } catch (error) {
      diagnostic(`[instatic] WARN: ${domain} was stopped before and could not be stopped again: ${errorMessage(error)}\n`);
    }
  } else keepRunning(domain, paths);
  const kept = change.stage ? keepPreviousData(dir, change.stage) : "";
  endChange(domain, paths);
  return { status, previousData: kept };
}

/** The data from before a restore, out of its working directory, which goes. Returns where it is. */
function keepPreviousData(dir: string, stage: string): string {
  const previous = join(stage, "previous");
  if (existsSync(previous)) {
    const retained = join(dir, `pre-restore-${dateStamp()}-${randomBytes(4).toString("hex")}`);
    try { renameSync(previous, retained); }
    catch {
      diagnostic(`[instatic] WARN: previous data retained at ${previous}\n`);
      return previous;
    }
    rmSync(stage, { recursive: true, force: true });
    return retained;
  }
  rmSync(stage, { recursive: true, force: true });
  return "";
}

/**
 * Finishes a replacement whose job was killed: a new version that serves stays,
 * with what its site was changed to since, and any other goes back. The caller
 * holds the site's lock. Returns whether there was one.
 */
async function settleChange(domain: string, paths: InstaticActionPaths): Promise<boolean> {
  const file = changeFile(domain, paths);
  if (!isRegularFile(file)) return false;
  const change = JSON.parse(readFileSync(file, "utf8")) as Change;
  const run = changedRun(change);
  diagnostic(`[instatic] the change of ${domain} to ${run.tag} was interrupted; finishing it\n`);
  let serves = change.phase === "serving";
  if (change.phase === "starting" && change.snapshot && !change.migrates && !unitRuns(domain, run.tag, paths)) {
    // Killed before it was installed: nothing touched the data but what ran before, also since a reboot.
    change.phase = "stopping";
  }
  if (change.phase === "starting") {
    const [problem] = await rollback([async () => {
      if (siteState(domain) !== "running") await startSite(domain, run, homeStorage(domain, paths), paths);
      serves = await healthCheck(run.port, domain, paths);
    }]);
    if (problem) diagnostic(`[instatic] ${problem}\n`);
  }
  if (serves) {
    completeChange(domain, change, paths);
    initialNativeBackup(domain, paths);
    return true;
  }
  // A restore's is the site's home, also with no record yet to say so.
  const storage = change.stage ? homeStorage(domain, paths) : instanceStorage(domain, paths);
  const before = previousRun(domain, storage, paths);
  before.stop();
  const problems = await undoChange(domain, change, before, storage, paths);
  // What is left is for an operator, whose work a second try could undo.
  endChange(domain, paths);
  if (problems.length) failAction(`the interrupted change of ${domain} to ${run.tag} could not be undone: ${problems.join("; ")}; its data from before is in ${change.snapshot || (change.stage ? join(change.stage, "previous") : "place")}`);
  if (change.stage) rmSync(change.stage, { recursive: true, force: true });
  return true;
}

/**
 * For repair: finishes what killed jobs left, has the sites that run or should
 * both run and start after a reboot, and lets go of those CloudPanel no longer has. A site being
 * worked on is left to that operation. Returns how many it changed.
 */
export async function settleSites(options?: InstaticActionOptions): Promise<number> {
  const paths = pathsFor(options);
  const panel = panelSiteDomains(paths);
  if (!panel.readable) return 0;
  // Stopped on purpose is neither.
  const uneven = (domain: string) => isSupervised(domain, paths.systemdDir) === (siteState(domain) === "exited");
  const wants = (domain: string) => existsSync(changeFile(domain, paths))
    || runtimeOf(domain, paths) === "systemd" && (panel.domains.has(domain) ? uneven(domain) : isSupervised(domain, paths.systemdDir));
  let settled = 0;
  // A restore onto a new server has no instance record yet.
  for (const domain of listInstanceDirs(paths.dataBaseDir).filter(wants)) {
    const lock = tryAcquireFileLockSync(join(paths.lockDir, `${domain}.lock`));
    if (!lock) continue;
    try {
      if (!panel.domains.has(domain)) endSupervision(domain, paths.systemdDir);
      else if (!(await settleChange(domain, paths)) && uneven(domain)) superviseInstance(domain, paths.systemdDir);
      settled++;
    } catch (error) {
      diagnostic(`[instatic] WARN: ${domain}: ${errorMessage(error)}\n`);
    } finally {
      lock.release();
    }
  }
  return settled;
}

function recordedRun(meta: string): SiteRun {
  return { port: validatePort(readMeta("port", meta)), tag: validateTag(readMeta("tag", meta)) };
}

/** After its site serves without it. One that stays is stopped, and repair tries again. */
function dropContainer(domain: string): boolean {
  if (removeContainer(containerName(domain))) return true;
  diagnostic(`[instatic] WARN: Docker could not remove the previous container of ${domain}; repair tries again\n`);
  return false;
}

/** Whether what listens on the site's port is the site: any account can take it while the site is down. */
function listensItself(port: number, domain: string, paths: InstaticActionPaths): boolean {
  const uid = Number(resolveOwner(domain, paths).split(":")[0]);
  return readSockets(paths.procDir).some((entry) => entry.state === "listening" && entry.local === socketAddress("127.0.0.1", port) && entry.uid === uid);
}

async function healthCheck(port: number, domain: string, paths: InstaticActionPaths): Promise<boolean> {
  // A site without a published home page answers 404 there, and works.
  let code = "";
  for (let i = 0; i < HEALTH_TIMEOUT; i++) {
    const result = runCommand("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "3", `http://127.0.0.1:${port}/`]);
    if (result.stderr) diagnostic(result.stderr);
    code = result.stdout.trim();
    if (/^[234]/.test(code) && listensItself(port, domain, paths)) break;
    // It ends at every start, and what ran before could serve meanwhile.
    if (siteRestarts(domain) >= CRASHES) break;
    await Bun.sleep(1000);
  }
  if (!/^[234]/.test(code)) {
    diagnostic(`[instatic] WARN: Instatic did not answer on 127.0.0.1:${port} (last: ${code || "none"})\n`);
    return false;
  }
  if (siteState(domain) !== "running" || !listensItself(port, domain, paths)) {
    diagnostic(`[instatic] WARN: 127.0.0.1:${port} answers, but not from ${domain}\n`);
    return false;
  }

  // Through Nginx, only an answer from the proxy failing to reach Instatic
  // counts against it. A site that allows Cloudflare only refuses this server's
  // own address with 403, and maintenance mode answers 503, both before proxying.
  // Instatic answers /health itself, so a 404 there is another site's.
  for (let i = 0; i < 15; i++) {
    const result = runCommand("curl", ["-sk", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5", "--resolve", `${domain}:443:127.0.0.1`, `https://${domain}/health`]);
    if (result.stderr) diagnostic(result.stderr);
    code = result.stdout.trim();
    if (/^(?:[23]\d\d|401|403|503)$/.test(code)) return true;
    await Bun.sleep(1000);
  }
  diagnostic(`[instatic] WARN: Instatic is up but nginx did not serve ${domain} (last: ${code || "none"})\n`);
  return false;
}

/** The regular files this process has open, as descriptor, device and inode. */
function openFiles(): string[] {
  return readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const stat = fstatSync(Number(fd));
      return stat.isFile() ? [`${fd}:${stat.dev}:${stat.ino}`] : [];
    } catch {
      return [];
    }
  });
}

/** Whether every regular file opened since `before` is `name` or its WAL or shared memory in directory `dir`. */
function openedOnly(before: Set<string>, dir: number, name: string): boolean {
  const allowed = new Set<string>();
  for (const file of [name, `${name}-wal`, `${name}-shm`]) {
    try {
      const stat = lstatSync(at(dir, file));
      if (stat.isFile()) allowed.add(`${stat.dev}:${stat.ino}`);
    } catch {}
  }
  return openFiles().every((file) => before.has(file) || allowed.has(file.slice(file.indexOf(":") + 1)));
}

/**
 * `within` names a source in a directory the site user can write.
 * SQLite opens it, its WAL and its shared memory by name, which a link there
 * could send elsewhere, so the files it actually opened are checked before
 * anything is copied.
 */
export function sqliteBackup(source: string, destination: string, within?: { dir: number; name: string }): boolean {
  let db: Database | undefined;
  let check: Database | undefined;
  try {
    // VACUUM INTO is SQLite's native consistent-backup operation. Opening the
    // live source read-only keeps the action from writing application state;
    // SQLite includes committed WAL pages in the resulting standalone file.
    const before = new Set(openFiles());
    db = new Database(source, { readonly: true });
    db.run("PRAGMA busy_timeout=5000");
    db.query("SELECT count(*) FROM sqlite_master;").get();
    if (within && !openedOnly(before, within.dir, within.name)) {
      diagnostic(`[instatic] WARN: ${within.name} led SQLite outside the data directory\n`);
      return false;
    }
    db.query("VACUUM INTO ?").run(destination);
    db.close(true);
    db = undefined;

    check = new Database(destination, { readonly: true });
    const result = check.query("PRAGMA integrity_check;").get() as { integrity_check?: string } | null;
    return result?.integrity_check === "ok";
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
    try { check?.close(); } catch {}
  }
}

const REQUIRED_INSTATIC_TABLES = [
  "schema_migrations", "roles", "users", "data_tables", "data_rows", "data_row_versions", "media_assets",
] as const;

const REQUIRED_INSTATIC_SEEDS = [
  ["schema_migrations", "001_baseline"],
  ["roles", "owner"],
  ["data_tables", "posts"],
  ["data_tables", "pages"],
  ["data_tables", "components"],
] as const;

function hasInstaticSchema(databasePath: string): boolean {
  let db: Database | undefined;
  try {
    db = new Database(databasePath, { readonly: true });
    const placeholders = REQUIRED_INSTATIC_TABLES.map(() => "?").join(", ");
    const tables = db.query(`
      SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN (${placeholders});
    `).all(...REQUIRED_INSTATIC_TABLES) as Array<{ name?: unknown }>;
    const present = new Set(tables.map((row) => row.name).filter((name): name is string => typeof name === "string"));
    if (REQUIRED_INSTATIC_TABLES.some((table) => !present.has(table))) return false;

    // These rows are seeded by Instatic's baseline migration. Their presence
    // separates an actual migrated application database from an arbitrary
    // SQLite file that merely happens to have similarly named tables.
    return REQUIRED_INSTATIC_SEEDS.every(([table, id]) =>
      db!.query(`SELECT 1 FROM ${table} WHERE id = ? LIMIT 1;`).get(id) !== null,
    );
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

function withUmask<T>(mask: number, body: () => T): T {
  const previous = process.umask(mask);
  try {
    return body();
  } finally {
    process.umask(previous);
  }
}

function fileHeader(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(15);
    const length = readSync(fd, buffer, 0, buffer.length, null);
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function snapshotData(dataDir: string, destination: string): boolean {
  return withDirNoFollow(dataDir, (data) => {
    for (const name of readdirSync(at(data))) {
      if (name.startsWith(".") || name.endsWith("-wal") || name.endsWith("-shm")) continue;
      const source = at(data, name);
      if (!isRegularFile(source)) continue;
      if (fileHeader(source) === "SQLite format 3") {
        if (!sqliteBackup(source, join(destination, name), { dir: data, name })) {
          diagnostic(`[instatic] WARN: sqlite backup failed for ${name}\n`);
          return false;
        }
      } else {
        copyFileAt(data, name, join(destination, name));
      }
    }
    return true;
  });
}

/** Moves the finished archive into the directory of `out`, which may be the site user's own. */
function publishSnapshot(archive: string, out: string): void {
  withDirNoFollow(dirname(out), (dir) => {
    const temporary = at(dir, `.${basename(out)}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      try {
        renameSync(archive, temporary);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        copyFileSync(archive, temporary, constants.COPYFILE_EXCL);
      }
      renameSync(temporary, at(dir, basename(out)));
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {}
      throw error;
    }
  });
}

/** A restore refuses more than these, so an archive over them must never replace one it accepts. */
function requireRecoverable(files: [path: string, what: string, limit: number][]): void {
  for (const [path, what, limit] of files) {
    if (existsSync(path) && statSync(path).size > limit) failAction(`its ${what} is larger than the ${limit} bytes a restore accepts`);
  }
}

/**
 * Staged under the instance's own root-owned directory `dir`, whatever directory `out` is in.
 * With `limits` it throws, leaving `out` as it was, when a restore would refuse the archive.
 */
export function makeSnapshot(dir: string, out: string, sources?: SnapshotSources, limits?: typeof RECOVERY_LIMITS): boolean {
  let stage: string;
  try {
    stage = mkdtempSync(join(dir, ".snapshot-"));
  } catch {
    return false;
  }

  const cleanup = () => rmSync(stage, { recursive: true, force: true });
  try {
    const payload = join(stage, "payload");
    mkdirSync(join(payload, "data"), { recursive: true });
    const dataDir = sources?.dataDir ?? join(dir, "data");
    if (isDirectory(dataDir) && !snapshotData(dataDir, join(payload, "data"))) return false;

    const uploads = sources?.uploadsDir ?? join(dir, "uploads");
    if (sources?.includeUploads !== false && isDirectory(uploads)) {
      withDirNoFollow(uploads, (from) => withDirNoFollow(payload, (into) => copyTreeNoFollow(from, into, "uploads")));
    }
    const env = sources?.envFile ?? join(dir, "instatic.env");
    if (isRegularFile(env)) copyFileNoFollow(env, join(payload, "instatic.env"));

    if (sources?.metaFile) {
      if (!isRegularFile(sources.metaFile)) return false;
      cpSync(sources.metaFile, join(payload, "meta.json"), { dereference: false });
    }
    if (limits) requireRecoverable([
      [join(payload, "data", "instatic.db"), "database", limits.database],
      [join(payload, "instatic.env"), "key file", limits.text],
      [join(payload, "meta.json"), "metadata", limits.text],
    ]);
    const temporary = join(stage, "snapshot.tar.gz");
    const result = withUmask(0o077, () => runCommand("tar", ["-czf", temporary, "-C", payload, "."]));
    forwardCommandOutput(result);
    if (!result.ok) {
      diagnostic(`[instatic] WARN: tar failed writing ${out}\n`);
      return false;
    }
    chmodSync(temporary, 0o600);
    if (limits) requireRecoverable([[temporary, "archive", limits.archive]]);
    publishSnapshot(temporary, out);
    return true;
  } catch (error) {
    if (error instanceof ActionFailure) throw error;
    return false;
  } finally {
    cleanup();
  }
}

/** Refuses when there is no room for a copy of an instance's data and uploads in each of `places`. */
function requireRoomFor(storage: SnapshotSources, places: string[]): void {
  const bytes = diskUse(storage.dataDir) + diskUse(storage.uploadsDir);
  const shortage = diskShortage(places.map((path) => ({ path, bytes })));
  if (shortage) failAction(`${shortage}; nothing was changed`);
}

/**
 * What a failed replacement goes back to: a directory of the data, the uploads
 * and the key. The uploads are copied while the site still serves, so once it
 * is stopped `finish` copies only what changed since, and compresses nothing.
 */
function startRollbackCopy(dir: string, storage: SnapshotSources): { finish(out: string): void; discard(): void } {
  const stage = mkdtempSync(join(dir, ".snapshot-"));
  const payload = join(stage, "payload");
  const copied: CopiedFiles = new Map();
  const discard = () => {
    try { rmSync(stage, { recursive: true, force: true }); }
    catch (error) { diagnostic(`[instatic] WARN: could not remove ${stage}, which repair tries again: ${errorMessage(error)}\n`); }
  };
  const copyUploads = () => {
    // The site's user may have put a link in the way since the last check.
    checkStorage(storage);
    if (isDirectory(storage.uploadsDir)) {
      withDirNoFollow(storage.uploadsDir, (from) => withDirNoFollow(payload, (into) => copyTreeNoFollow(from, into, "uploads", copied)));
    } else rmSync(join(payload, "uploads"), { recursive: true, force: true });
  };
  try {
    mkdirSync(payload, { mode: 0o700 });
    copyUploads();
  } catch (error) {
    discard();
    throw error;
  }
  return {
    finish(out) {
      copyUploads();
      mkdirSync(join(payload, "data"));
      if (!snapshotData(storage.dataDir, join(payload, "data"))) throw new Error("its database could not be copied");
      if (!copyFileNoFollow(storage.envFile, join(payload, "instatic.env"))) throw new Error("its key file is gone");
      renameSync(payload, out);
    },
    discard,
  };
}

export function pruneSnapshots(dir: string): void {
  if (!isDirectory(dir)) return;
  const files = readdirSync(dir)
    .filter((name) => !name.startsWith(".") && (name.endsWith(".tar.gz") || /^pre-(?:update|migration|recreate)-/.test(name)))
    .map((name) => {
      const path = join(dir, name);
      try {
        return { path, mtime: statSync(path).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((item): item is { path: string; mtime: number } => item !== null)
    .sort((a, b) => b.mtime - a.mtime);
  for (const file of files.slice(5)) rmSync(file.path, { recursive: true, force: true });
}

/** The server's local time as `date +%Y%m%d%H%M%S` writes it, for snapshot names; UTC for job records. */
export function dateStamp(utc = false, now = new Date()): string {
  if (utc) return jobTimestamp();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** Returns what an operator has to know is left, or "". The log may go with `dir`. */
function cleanupCreate(dir: string, domain: string, siteCreated: boolean, paths: InstaticActionPaths, storage?: SnapshotSources): string {
  diagnostic("[instatic] WARN: create failed, unwinding\n");
  try {
    removeSite(domain, paths);
  } catch (error) {
    return `its unit could not be removed, so the site and its storage were kept: ${errorMessage(error)}`;
  }
  let left = "";
  if (storage) discardStorage(storage);
  if (siteCreated) {
    diagnostic("[instatic] WARN: removing the CloudPanel site this run created\n");
    if (!runDiagnostic(paths.clpctl, ["site:delete", `--domainName=${domain}`, "--force"])) {
      left = `CloudPanel could not delete ${domain}, so check that it is gone and delete it if not`;
    }
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    diagnostic(`[instatic] WARN: could not remove ${dir}: ${errorMessage(error)}\n`);
  }
  return left;
}

/** Runs each step of a rollback whatever became of the ones before it. */
async function rollback(steps: Array<(() => void | Promise<void>) | false>): Promise<string[]> {
  const problems: string[] = [];
  for (const step of steps) {
    try {
      if (step) await step();
    } catch (error) {
      problems.push(errorMessage(error));
    }
  }
  return problems;
}

/** Returns the instance's directory. */
function assertCanCreate(domain: string, port: number, paths: InstaticActionPaths, portHint: string): string {
  const dir = instanceDir(domain, paths);
  if (existsSync(join(dir, "meta.json"))) failAction(`instance '${domain}' already exists`);
  rejectOrphanedLegacyStorage(dir);
  const holder = portHolder(port, domain, paths);
  if (holder) failAction(`port ${port} is already taken by ${holder}${portHint}`);
  return dir;
}

async function cmdCreate(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const { domain, tag, tls } = action;
  const port = validatePort(action.port);
  const dir = assertCanCreate(domain, port, paths, "; retry, or pick a hostname whose instance can have a port of its own");

  if (action.isAsync) {
    const id = queueJob({
      addon: "instatic",
      jobsDir: paths.jobsDir,
      fields: { domain, port: String(port), tag, tls },
      step: "queued",
      conflict: jobConflict(domain),
      description: `clp-addons: creating Instatic site ${domain}`,
      actionBinary: paths.actionBinary,
      name: "creation",
      forwardOutput: true,
    });
    emitActionOk({ job: id, domain, port, tag, siteCreatedByAddon: false, status: "queued" });
    return;
  }

  let transcript: JobTranscript | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o750 });
    const logPath = join(dir, "create.log");
    writeFileSync(logPath, "", { mode: 0o640 });
    transcript = startJobTranscript(logPath, { ownerOnly: false });
    await provisionInstance(domain, port, tag, tls, paths, {
      adoptHint: ". Delete it, or use a hostname of its own for this instance",
      healthStep: "health checking",
    });
  } finally {
    transcript?.stop();
  }
}

async function provisionInstance(
  domain: string,
  port: number,
  tag: string,
  tls: string,
  paths: InstaticActionPaths,
  options: { jobDir?: string; adoptHint?: string; healthStep: string },
): Promise<void> {
  const dir = instanceDir(domain, paths);
  const step = (text: string) => (options.jobDir ? setStep(options.jobDir, text) : diagnostic(`[instatic] ${text}\n`));
  let siteCreated = false;
  let cleanupActive = true;
  let storage: InstanceStorage | undefined;
  try {
    const existing = panelSiteExists(domain, paths);
    if (existing.ok && existing.exists) {
      const proxy = siteIsOurProxy(domain, port, paths);
      if (!proxy.ok) {
        failAction(`a CloudPanel site for ${domain} already exists and cannot be adopted: ${proxy.reason}${options.adoptHint ?? ""}`);
      }
      diagnostic(`[instatic] CloudPanel site ${domain} already exists as the right reverse proxy; adopting it\n`);
    } else {
      step(`creating CloudPanel reverse-proxy site for ${domain}`);
      const siteUser = availableSiteUser(domain, (user) => siteUserTaken(user, paths.panelDb));
      const result = runCommand(paths.clpctl, [
        "site:add:reverse-proxy",
        `--domainName=${domain}`,
        `--reverseProxyUrl=http://127.0.0.1:${port}`,
        `--siteUser=${siteUser}`,
        `--siteUserPassword=${randomSitePassword()}`,
      ]);
      forwardCommandOutput(result);
      if (!result.ok) failAction(`clpctl site:add:reverse-proxy failed for ${domain}`);
      siteCreated = true;
      const replaced = replaceSiteUserPassword(siteUser);
      forwardCommandOutput(replaced);
      if (!replaced.ok) failAction(`could not replace the password clpctl gave ${siteUser}`);
    }

    step("preparing instance storage");
    const destination = homeStorage(domain, paths);
    requireEmptyStorage(destination);
    storage = destination;
    mkdirSync(join(dir, "snapshots"), { recursive: true });
    chmodSync(dir, 0o750);
    chmodSync(join(dir, "snapshots"), 0o700);

    await ensureRelease(tag, paths, step);

    step("starting the site");
    ensureKey(storage, domain);
    await startSite(domain, { port, tag }, storage, paths);

    step(options.healthStep);
    if (!(await healthCheck(port, domain, paths))) failAction(`health check failed for ${domain}`);

    const siteUserFinal = siteUserOf(domain, paths) ?? "";
    const metaFile = join(dir, "meta.json");
    writeMetaFile(metaFile, JSON.stringify({
      domain, port, tag, runtime: "systemd", siteUser: siteUserFinal, storage: "site-home",
      siteCreatedByAddon: siteCreated, createdAt: dateStamp(true),
    }, null, 2) + "\n");
    connectMail(domain, storage, metaFile, paths);
    cleanupActive = false;
    keepRunning(domain, paths);
    initialNativeBackup(domain, paths);

    if (tls === "yes") {
      step(`requesting a Let's Encrypt certificate for ${domain}`);
      const certificate = runCommand(paths.clpctl, ["lets-encrypt:install:certificate", `--domainName=${domain}`]);
      forwardCommandOutput(certificate);
      if (!certificate.ok) {
        diagnostic(`[instatic] WARN: the certificate request failed; point ${domain} at this server and retry from Site -> SSL/TLS\n`);
      }
      if (options.jobDir) jobSet(options.jobDir, "certificate", certificate.ok ? "issued" : "failed");
    } else if (options.jobDir) {
      jobSet(options.jobDir, "certificate", "none");
    }

    if (options.jobDir) {
      setStep(options.jobDir, "instance created successfully");
      markJobDone(options.jobDir);
    }
    emitActionOk({ domain, port, tag, siteUser: siteUserFinal, siteCreatedByAddon: siteCreated, status: "running" });
  } catch (error) {
    const left = cleanupActive ? cleanupCreate(dir, domain, siteCreated, paths, storage) : "";
    if (left) failAction(`${errorMessage(error)}; ${left}`);
    throw error;
  }
}

function copyStorage(source: SnapshotSources, destination: SnapshotSources, uploads = true): void {
  checkStorage(source, uploads);
  checkStorage(destination, uploads);
  for (const [from, to] of [
    [source.dataDir, destination.dataDir],
    ...(uploads ? [[source.uploadsDir, destination.uploadsDir]] : []),
  ] as Array<[string, string]>) {
    withDirNoFollow(dirname(to), (into) => {
      if (isDirectory(from)) withDirNoFollow(from, (fd) => copyTreeNoFollow(fd, into, basename(to)));
    }, 0o750);
  }
  mkdirNoFollow(dirname(destination.envFile), 0o750);
  if (isRegularFile(source.envFile)) copyFileNoFollow(source.envFile, destination.envFile);
}

function restoreLocalSnapshot(snapshot: string, storage: SnapshotSources): void {
  removeStorage(storage);
  copyStorage({ dataDir: join(snapshot, "data"), uploadsDir: join(snapshot, "uploads"), envFile: join(snapshot, "instatic.env") }, storage);
}

/** After a rollback that did not finish: nothing starts the site until an operator has. */
function endFailedSupervision(domain: string, paths: InstaticActionPaths): void {
  try {
    endSupervision(domain, paths.systemdDir);
  } catch (error) {
    diagnostic(`[instatic] WARN: ${errorMessage(error)}\n`);
  }
}

interface Replacement {
  domain: string;
  /** The version an update goes to; left out, the site keeps its own. */
  tag?: string;
  /** Whether a site stopped on purpose is stopped again once its replacement was checked. */
  leaveStopped: boolean;
  /** Called right before the site is taken down. */
  stopping?: () => void;
}

/** Runs the site anew, at another version or off Docker, and goes back to what it was when that does not serve. */
async function replaceInstance(
  { domain, tag: wanted, leaveStopped, stopping }: Replacement,
  paths: InstaticActionPaths,
  step: (text: string) => void = (text) => diagnostic(`[instatic] ${text}\n`),
): Promise<void> {
  const dir = instanceDir(domain, paths);
  const meta = join(dir, "meta.json");
  if (!isRegularFile(meta)) failAction(`no such instance: ${domain}`);
  const { port, tag: previousTag } = recordedRun(meta);
  if (wanted === previousTag) failAction(`already running tag ${wanted}`);
  const tag = wanted ?? serverTag(previousTag);
  const updating = tag !== previousTag;
  const owner = resolveOwner(domain, paths);
  const proxy = siteIsOurProxy(domain, port, paths);
  if (!proxy.ok) failAction(`cannot run ${domain}: ${proxy.reason}`);

  const storage = instanceStorage(domain, paths);
  const destination = storage.legacy ? homeStorage(domain, paths) : storage;
  checkStorage(storage);
  secretKey(storage.envFile);
  if (storage.legacy) requireEmptyStorage(destination);
  const before = previousRun(domain, storage, paths);
  const wasRunning = before.state === "running";
  const wasSupervised = isSupervised(domain, paths.systemdDir);
  // One that crashes or restarts in a loop is not stopped on purpose, and the update may be its cure.
  const keepStopped = leaveStopped && !wasSupervised && (before.state === "exited" || before.state === "created");

  // A container's other version can have written what the recorded one does not read.
  const snapshots = updating || storage.legacy || before.otherVersion;
  // Moving older storage copies it once more, into the site user's home.
  if (snapshots) requireRoomFor(storage, storage.legacy ? [dir, dirname(dirname(dirname(destination.dataDir)))] : [dir]);
  await ensureRelease(tag, paths, step);

  let rollbackCopy: ReturnType<typeof startRollbackCopy> | undefined;
  if (snapshots) {
    step("copying the uploads");
    try { rollbackCopy = startRollbackCopy(dir, storage); }
    catch (error) { failAction(`could not copy the uploads of ${domain}: ${errorMessage(error)}; nothing was changed`); }
  }

  // Without `mailPort`, as another version can have mail to set up.
  const { container: _, mailPort: __, ...recorded } = JSON.parse(readFileSync(meta, "utf8")) as Record<string, unknown>;
  const change: Change = {
    phase: "stopping",
    record: { ...recorded, tag, runtime: "systemd", storage: "site-home", siteUser: siteUserOf(domain, paths) },
    wasRunning, wasSupervised, keepStopped, container: before.docker && before.present, migrates: storage.legacy, snapshot: "", stage: "",
  };
  let paused = false;
  let stopped = false;
  try {
    saveChange(domain, change, "stopping", paths);
    stopping?.();
    pauseSupervision(domain, paths.systemdDir);
    paused = true;
    before.stop();
    stopped = true;
    if (rollbackCopy) {
      step("snapshotting the stopped instance");
      const kept = join(dir, "snapshots");
      mkdirSync(kept, { recursive: true, mode: 0o700 });
      chmodSync(kept, 0o700);
      const name = `pre-${updating ? "update" : storage.legacy ? "migration" : "recreate"}-${previousTag}-${dateStamp()}`;
      let out = join(kept, name);
      for (let next = 2; existsSync(out); next++) out = join(kept, `${name}-${next}`);
      try { rollbackCopy.finish(out); }
      catch (error) { failAction(`could not snapshot ${domain}: ${errorMessage(error)}; refusing to continue`); }
      change.snapshot = out;
    }
    if (storage.legacy) {
      diagnostic("[instatic] migrating application data into the CloudPanel site home\n");
      saveChange(domain, change, "changing", paths);
      copyStorage(storage, destination);
    }
    saveChange(domain, change, "starting", paths);
    step(`starting ${tag}`);
    await startSite(domain, { port, tag }, destination, paths);
    step("waiting for health check");
    if (!(await healthCheck(port, domain, paths))) failAction(`health check failed for ${domain} at ${tag}`);
  } catch (error) {
    const logs = change.phase === "starting" ? siteLogs(domain) : "";
    const problems = stopped ? await undoChange(domain, change, before, storage, paths) : [];
    if (!stopped && paused && (wasRunning || wasSupervised)) keepRunning(domain, paths);
    endChange(domain, paths);
    if (problems.length) failAction(`${errorMessage(error)}; recovery failed: ${problems.join("; ")}; snapshot: ${change.snapshot || "none"}`, { logs });
    failAction(`${errorMessage(error)}; previous instance preserved`, { failedTag: tag, restoredTag: previousTag, logs });
  } finally {
    rollbackCopy?.discard();
  }

  const { status } = completeChange(domain, change, paths);
  initialNativeBackup(domain, paths);
  emitActionOk(updating
    ? { domain, previousTag, newTag: tag, status }
    : { domain, tag, port, owner, status });
}

async function cmdUpdate(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const { domain, tag } = action;
  if (!action.isAsync) return replaceInstance({ domain, tag, leaveStopped: true }, paths);
  const meta = join(instanceDir(domain, paths), "meta.json");
  if (!isRegularFile(meta)) failAction(`no such instance: ${domain}`);
  const fromTag = validateTag(readMeta("tag", meta));
  if (tag === fromTag) failAction(`already running tag ${tag}`);
  refuseDataElsewhere(domain, paths);
  const id = queueJob({
    addon: "instatic",
    jobsDir: paths.jobsDir,
    fields: { kind: "update", domain, port: readMeta("port", meta), tag, fromTag, instanceCreatedAt: readMeta("createdAt", meta) },
    step: "queued",
    conflict: jobConflict(domain),
    description: `clp-addons: updating Instatic site ${domain} to ${tag}`,
    actionBinary: paths.actionBinary,
    name: "update",
    forwardOutput: true,
    // Updating several sites at once would have them all down together, and slow each other's start past its health check.
    turnLock: join(paths.lockDir, UPDATE_TURN),
  });
  emitActionOk({ job: id, domain, tag, status: "queued" });
}

/** Whether a failed move is to be left alone for now: one that took the site down until its record expires, any other for a day. */
function waitsAfter(move: string): boolean {
  const started = jobGet(move, "startedAt") !== "";
  // One a reboot ended while it waited for its turn, not one systemd refused to run.
  if (!started && !jobGet(move, "error").startsWith("could not start")) return false;
  return started && jobGet(move, "untouched") !== "yes" || !findOlderThan(join(move, "state"), 60 * 60 * 1000, 23);
}

/**
 * Queues the move of every site still in Docker whose version has a server of
 * its own, one after the other. Returns how many.
 */
export function queueMoves(options?: InstaticActionOptions): number {
  const paths = pathsFor(options);
  // The installed release can be one that knows no moves.
  if (binaryReplaced(paths)) return 0;
  let queued = 0;
  for (const domain of instanceDomains(paths, "docker")) {
    const meta = join(instanceDir(domain, paths), "meta.json");
    try {
      const { port, tag } = recordedRun(meta);
      const site = panelSiteExists(domain, paths);
      // One with a unit of its own is what a rollback could not finish: its data is for an operator to see to.
      if (serverRefusal(tag) || !site.ok || !site.exists || hasOwnUnit(domain, paths.systemdDir)) continue;
      const jobs = listJobIds(paths.jobsDir).map((id) => jobDir(paths.jobsDir, id)).filter((dir) => jobGet(dir, "domain") === domain);
      if (jobs.some((dir) => isActiveJobState(jobGet(dir, "state")))) continue;
      const failed = jobs.filter((dir) => jobKind(dir) === "move" && jobGet(dir, "state") === "failed");
      // A Docker that does not answer throws, and no job is made that could only fail.
      if (failed.some(waitsAfter) || changedContainer(domain, paths)) continue;
      // This try takes the place of the last one, so a site that never can move keeps one record.
      for (const dir of failed) rmSync(dir, { recursive: true, force: true });
      queueJob({
        addon: "instatic",
        jobsDir: paths.jobsDir,
        fields: { kind: "move", domain, port: String(port), tag, instanceCreatedAt: readMeta("createdAt", meta) },
        step: "queued",
        conflict: jobConflict(domain),
        description: `clp-addons: moving Instatic site ${domain} off Docker`,
        actionBinary: paths.actionBinary,
        name: "move",
        turnLock: join(paths.lockDir, UPDATE_TURN),
      });
      queued++;
    } catch (error) {
      diagnostic(`[instatic] WARN: ${domain} stays in Docker for now: ${errorMessage(error)}\n`);
    }
  }
  return queued;
}

/** Removes the containers of sites that moved, which a Docker that did not answer kept. */
export function dropLeftContainers(options?: InstaticActionOptions): number {
  const names = instanceDomains(pathsFor(options), "systemd").map(containerName);
  try { return names.filter((name) => containerExists(name) && removeContainer(name)).length; }
  catch { return 0; }
}

/** Copying and compressing a site's uploads can outlast any web request. */
function queueArchiveJob(kind: "snapshot" | "delete", domain: string, paths: InstaticActionPaths): void {
  const meta = join(instanceDir(domain, paths), "meta.json");
  if (!isRegularFile(meta)) failAction(`no such instance: ${domain}`);
  const id = queueJob({
    addon: "instatic",
    jobsDir: paths.jobsDir,
    fields: { kind, domain, port: readMeta("port", meta), tag: readMeta("tag", meta), instanceCreatedAt: readMeta("createdAt", meta) },
    step: "queued",
    conflict: jobConflict(domain),
    description: `clp-addons: ${kind === "delete" ? "deleting" : "taking a snapshot of"} Instatic site ${domain}`,
    actionBinary: paths.actionBinary,
    name: kind === "delete" ? "deletion" : "snapshot",
    forwardOutput: true,
  });
  emitActionOk({ job: id, domain, status: "queued" });
}

/** By its creation time, as another instance can be made at this domain while a job waits. */
function requireQueuedInstance(jDir: string, domain: string, paths: InstaticActionPaths): void {
  if (readMeta("createdAt", join(instanceDir(domain, paths), "meta.json")) !== jobGet(jDir, "instanceCreatedAt")) {
    failAction(`${domain} is not the instance this was asked for; nothing was changed`);
  }
}

function runArchiveJob(jDir: string, kind: "snapshot" | "delete", paths: InstaticActionPaths): void {
  const domain = jobGet(jDir, "domain");
  const transcript = startJobTranscript(join(jDir, "log"));
  markJobRunning(jDir);
  const step = (text: string) => setStep(jDir, text);
  try {
    requireQueuedInstance(jDir, domain, paths);
    jobSet(jDir, "archive", kind === "delete"
      ? deleteInstaticInstance({ domain, confirm: domain }, paths, step)
      : takeSnapshot(domain, paths, step));
    setStep(jDir, kind === "delete" ? "deleted" : "snapshot saved");
    markJobDone(jDir);
    emitActionOk({ domain, archive: jobGet(jDir, "archive"), status: "done" });
  } catch (error) {
    recordJobFailure("instatic", jDir, errorMessage(error), { finishedAt: true });
    throw error;
  } finally {
    transcript.stop();
  }
}

async function runReplaceJob(jDir: string, kind: "update" | "move", paths: InstaticActionPaths): Promise<void> {
  const domain = jobGet(jDir, "domain");
  const tag = validateTag(jobGet(jDir, "tag"));
  const transcript = startJobTranscript(join(jDir, "log"));
  if (kind === "move") jobSet(jDir, "untouched", "yes");
  markJobRunning(jDir);
  const step = (text: string) => setStep(jDir, text);
  try {
    requireQueuedInstance(jDir, domain, paths);
    // By an update or a recreate while this waited.
    if (kind === "move" && runtimeOf(domain, paths) === "systemd") {
      step("runs without Docker");
      markJobDone(jDir);
      return emitActionOk({ domain, status: siteState(domain) });
    }
    const stopping = () => {
      if (changedContainer(domain, paths)) failAction("its container is not as recorded");
      jobSet(jDir, "untouched", "no");
    };
    await replaceInstance({ domain, leaveStopped: true, ...kind === "update" ? { tag } : { stopping } }, paths, step);
    step(kind === "update" ? `updated to ${tag}` : "runs without Docker");
    markJobDone(jDir);
  } catch (error) {
    const data = error instanceof ActionFailure ? error.data as { logs?: string } | undefined : undefined;
    if (data?.logs) diagnostic(`[instatic] what the new server said:\n${data.logs}\n`);
    recordJobFailure("instatic", jDir, errorMessage(error), { finishedAt: true });
    throw error;
  } finally {
    transcript.stop();
  }
}

async function cmdLifecycle(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const { verb, domain } = action;
  const name = containerName(domain);
  const docker = runtimeOf(domain, paths) === "docker";
  if (docker && !containerExists(name)) failAction(`no such instance: ${domain}`);
  let supervised = isSupervised(domain, paths.systemdDir);
  if (verb === "start" || verb === "restart") {
    const storage = instanceStorage(domain, paths);
    secretKey(storage.envFile);
    const run = recordedRun(storage.metaFile!);
    if (!docker) await ensureRelease(run.tag, paths);
    pauseSupervision(domain, paths.systemdDir);
    try {
      if (docker) {
        // One a rollback left would run beside the container, on the same data.
        removeSite(domain, paths);
        startInstance(name, domain, storage, paths, verb);
      }
      else await startSite(domain, run, storage, paths);
      supervised = true;
    } catch (error) {
      failAction(`${domain} could not be ${verb}ed: ${errorMessage(error)}`);
    } finally {
      if (supervised) keepRunning(domain, paths);
    }
  } else {
    endSupervision(domain, paths.systemdDir);
    try {
      if (docker) stopContainer(name);
    } catch (error) {
      if (supervised) keepRunning(domain, paths);
      failAction(`${domain} could not be stopped: ${errorMessage(error)}`);
    }
  }
  emitActionOk({ domain, action: verb });
}

async function cmdRecreate(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  if (action.fromBackup) await restoreNativeBackup(action, paths);
  else await replaceInstance({ domain: action.domain, leaveStopped: false }, paths);
}

/** What removes its container could lose the site's only data. */
function refuseDataElsewhere(domain: string, paths: InstaticActionPaths): void {
  if (runtimeOf(domain, paths) === "docker" && changedContainer(domain, paths) === "data") failAction(dataElsewhere(domain));
}

/** Returns the final archive's path. */
export function deleteInstaticInstance(
  action: Pick<ParsedInstaticAction, "domain" | "confirm">,
  paths: InstaticActionPaths,
  step: (text: string) => void = (text) => diagnostic(`[instatic] ${text}\n`),
): string {
  const { domain, confirm } = action;
  if (!confirm) failAction("missing --confirm");
  if (domain !== confirm) failAction("--confirm must equal --domain");

  const dir = instanceDir(domain, paths);
  const meta = join(dir, "meta.json");
  if (!isRegularFile(meta)) failAction(`no such instance: ${domain}`);

  let count: number;
  try {
    count = queryPanel(paths, (db) => Number((db.query("SELECT COUNT(*) AS count FROM site WHERE domain_name = ?;").get(domain) as { count?: number | string } | null)?.count ?? 0));
  } catch {
    failAction("cannot read CloudPanel sites; nothing was deleted");
  }
  if (count !== 0 && count !== 1) failAction("unexpected CloudPanel site count; nothing was deleted");
  const exists = count === 1;

  const created = readMeta("siteCreatedByAddon", meta) === "true";
  const portText = readMeta("port", meta);
  if (exists && created) {
    const proxy = siteIsOurProxy(domain, portText, paths);
    if (!proxy.ok) failAction(`refusing to delete a changed CloudPanel site: ${proxy.reason}`);
  }

  // The archive would be without that data.
  refuseDataElsewhere(domain, paths);
  step("archiving instance data before deletion");
  mkdirSync(paths.backupDir, { recursive: true });
  chmodSync(paths.backupDir, 0o700);
  const backup = join(paths.backupDir, `${domain}-deleted-${dateStamp()}.tar.gz`);
  const storage = instanceStorage(domain, paths);
  checkStorage(storage);
  const nativeArchive = storage.legacy ? null : nativeBackupPath(domain, paths);
  if (!makeSnapshot(dir, backup, storage)) failAction("final archive failed; nothing was deleted");

  const name = containerName(domain);
  // Before anything is removed: whether there is a container has to be known.
  const contained = runtimeOf(domain, paths) === "docker" && containerExists(name);
  const supervised = isSupervised(domain, paths.systemdDir);
  step("removing the site");
  endSupervision(domain, paths.systemdDir);
  if (contained && !removeContainer(name)) {
    if (supervised) keepRunning(domain, paths);
    failAction("container removal failed; data preserved");
  }
  removeSite(domain, paths);

  if (created && exists) {
    const removed = runCommand(paths.clpctl, ["site:delete", `--domainName=${domain}`, "--force"]);
    forwardCommandOutput(removed);
    if (!removed.ok) failAction("CloudPanel site deletion failed; archive and instance data preserved; retry Delete");
  }
  removeStorage(storage);
  if (nativeArchive) {
    assertSafePath(nativeArchive);
    removeNoFollow(nativeArchive);
  }
  rmSync(dir, { recursive: true, force: true });
  return backup;
}

function cmdDelete(action: ParsedInstaticAction, paths: InstaticActionPaths): void {
  if (action.isAsync) {
    if (action.domain !== action.confirm) failAction("--confirm must equal --domain");
    return queueArchiveJob("delete", action.domain, paths);
  }
  deleteInstaticInstance(action, paths);
  emitActionOk({ domain: action.domain, status: "deleted" });
}

function cmdSnapshot(action: ParsedInstaticAction, paths: InstaticActionPaths): void {
  const { domain } = action;
  if (action.isAsync) return queueArchiveJob("snapshot", domain, paths);
  emitActionOk({ domain, snapshot: takeSnapshot(domain, paths) });
}

function takeSnapshot(domain: string, paths: InstaticActionPaths, step: (text: string) => void = () => {}): string {
  const dir = instanceDir(domain, paths);
  if (!isDirectory(dir)) failAction(`no such instance: ${domain}`);
  const storage = instanceStorage(domain, paths);
  checkStorage(storage);
  // The copy, and the archive made of it.
  requireRoomFor(storage, [dir, dir]);
  mkdirSync(join(dir, "snapshots"), { recursive: true });
  chmodSync(join(dir, "snapshots"), 0o700);
  const out = join(dir, "snapshots", `snapshot-${dateStamp()}.tar.gz`);
  step("copying and compressing the site's data");
  if (!makeSnapshot(dir, out, storage)) failAction(`snapshot failed for ${domain}`);
  pruneSnapshots(join(dir, "snapshots"));
  return out;
}

/** Whether a process works in `dir`, as a tar that outlived the action that started it does. */
function inUse(dir: string, procDir: string): boolean {
  const within = realpathSync(dir);
  const leadsIn = (link: string) => {
    try {
      const target = readlinkSync(link);
      return target === within || target.startsWith(`${within}/`);
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  };
  try {
    return readdirSync(procDir).filter((pid) => /^\d+$/.test(pid)).some((pid) => {
      const process = join(procDir, pid);
      let files: string[] = [];
      try { files = readdirSync(join(process, "fd")); }
      catch (error) { if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
      return leadsIn(join(process, "cwd")) || files.some((fd) => leadsIn(join(process, "fd", fd)));
    });
  } catch {
    return true;
  }
}

/**
 * Removes the working copies of snapshots and rollbacks that were killed, and
 * answers how many. Never `.restore-*`: after a failed restore that holds the
 * only copy of the previous data.
 */
export function sweepUnfinishedCopies(options?: InstaticActionOptions): number {
  const paths = pathsFor(options);
  let removed = 0;
  for (const domain of listInstanceDirs(paths.dataBaseDir)) {
    const dir = join(paths.dataBaseDir, domain);
    const copies = () => readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\.(?:snapshot|rollback|run-env)-/.test(entry.name))
      .map((entry) => join(dir, entry.name));
    try {
      if (!copies().length) continue;
      const lock = tryAcquireFileLockSync(join(paths.lockDir, `${domain}.lock`));
      if (!lock) continue;
      try {
        for (const copy of copies()) {
          if (inUse(copy, paths.procDir)) continue;
          rmSync(copy, { recursive: true, force: true });
          removed++;
        }
      } finally {
        lock.release();
      }
    } catch (error) {
      diagnostic(`[instatic] WARN: could not clear an unfinished copy of ${domain}: ${errorMessage(error)}\n`);
    }
  }
  return removed;
}

export function nativeBackupPath(domain: string, paths: InstaticActionPaths): string {
  const storage = homeStorage(domain, paths);
  const home = dirname(dirname(dirname(storage.dataDir)));
  return join(home, "backups", "databases", `instatic-${domain}.tar.gz`);
}

export function makeNativeBackup(domain: string, paths: InstaticActionPaths, limits = RECOVERY_LIMITS): string {
  const dir = instanceDir(domain, paths);
  const storage = instanceStorage(domain, paths);
  if (storage.legacy) failAction(`recreate ${domain} to migrate its storage before enabling native backups`);
  checkStorage(storage);
  secretKey(storage.envFile);
  if (readMeta("domain", storage.metaFile!) !== domain) failAction(`instance metadata does not match ${domain}; previous backup preserved`);
  validateTag(readMeta("tag", storage.metaFile!));
  validatePort(readMeta("port", storage.metaFile!));
  const dbFile = join(storage.dataDir, "instatic.db");
  if (!isRegularFile(dbFile) || fileHeader(dbFile) !== "SQLite format 3") failAction(`no SQLite database to back up for ${domain}`);
  const backup = nativeBackupPath(domain, paths);
  assertSafePath(backup);
  mkdirNoFollow(dirname(backup), 0o750);
  let made = false;
  let reason = "";
  try {
    made = makeSnapshot(dir, backup, { ...storage, includeUploads: false }, limits);
  } catch (error) {
    reason = `: ${errorMessage(error)}`;
  }
  if (!made) failAction(`native backup failed for ${domain}${reason}; previous backup preserved`);
  return backup;
}

function initialNativeBackup(domain: string, paths: InstaticActionPaths): void {
  try {
    makeNativeBackup(domain, paths);
  } catch (error) {
    diagnostic(`[instatic] WARN: ${errorMessage(error)}\n`);
  }
}

async function cmdBackup(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const domains = action.domain ? [action.domain] : readdirSync(paths.dataBaseDir)
    .filter((entry) => isRegularFile(join(paths.dataBaseDir, entry, "meta.json"))).sort();
  const backups: Array<{ domain: string; snapshot: string }> = [];
  const failures: Array<{ domain: string; error: string }> = [];
  for (const entry of domains) {
    try {
      const domain = validateDomain(entry, paths.panelIdentityFile);
      await withFileLock(join(paths.lockDir, `${domain}.lock`), 300, `another operation is running for ${domain}`, async () => {
        await settleChange(domain, paths);
        backups.push({ domain, snapshot: makeNativeBackup(domain, paths) });
      });
    } catch (error) {
      const message = errorMessage(error);
      failures.push({ domain: entry, error: message });
      diagnostic(`[instatic] backup failed for ${entry}: ${message}\n`);
    }
  }
  if (failures.length) failAction("some Instatic backups failed", { backups, failures });
  emitActionOk({ backups });
}

function writeAll(fd: number, bytes: Uint8Array): void {
  for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written);
}

/**
 * Copies `archive`, which the site user can replace or grow at any time, to
 * `destination` through one descriptor; false when there is none.
 */
export function stageRecoveryArchive(archive: string, destination: string, maxBytes = RECOVERY_LIMITS.archive): boolean {
  const from = openFileNoFollow(archive);
  if (from === null) return false;
  try {
    const tooLarge = () => failAction(`the recovery archive is larger than ${maxBytes} bytes`);
    if (fstatSync(from).size > maxBytes) tooLarge();
    const to = openSync(destination, "wx", 0o600);
    try {
      const buffer = new Uint8Array(1024 * 1024);
      let copied = 0;
      for (let read; (read = readSync(from, buffer, 0, buffer.length, null)) > 0;) {
        if ((copied += read) > maxBytes) tooLarge();
        writeAll(to, buffer.subarray(0, read));
      }
    } finally {
      closeSync(to);
    }
    return true;
  } finally {
    closeSync(from);
  }
}

// Extract only fixed members to root-owned files via stdout. Never let an
// externally restored tar archive choose filesystem paths, symlinks or owners,
// or how much is written.
export async function extractRecoveryMember(archive: string, member: string, destination: string, maxBytes: number, timeoutMs = RECOVERY_READ_MS): Promise<void> {
  const fd = openSync(destination, "wx", 0o600);
  try {
    const tar = Bun.spawn(["tar", "-xOzf", archive, "--", member], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: timeoutMs, killSignal: "SIGKILL",
    });
    let written = 0;
    try {
      for await (const chunk of tar.stdout) {
        if ((written += chunk.length) > maxBytes) failAction(`${member} in the recovery archive is larger than ${maxBytes} bytes`);
        writeAll(fd, chunk);
      }
    } catch (error) {
      tar.kill("SIGKILL");
      await tar.exited;
      throw error;
    }
    await tar.exited;
    if (tar.signalCode) failAction(`reading ${member} from the recovery archive took too long`);
    if (tar.exitCode !== 0) failAction(`recovery archive is missing ${member}`);
  } finally {
    closeSync(fd);
  }
}

async function restoreNativeBackup(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const { domain } = action;
  const storage = homeStorage(domain, paths);
  const owner = resolveOwner(domain, paths);
  const archive = nativeBackupPath(domain, paths);
  const missing = `no recovery archive at ${archive}; restore it from CloudPanel first`;
  assertSafePath(archive);
  if (!isRegularFile(archive)) failAction(missing);
  checkStorage(storage);
  if (!isDirectory(storage.uploadsDir)) failAction(`restore uploads to ${storage.uploadsDir} before recreating from backup`);
  const dir = instanceDir(domain, paths);
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  const meta = join(dir, "meta.json");
  if (isRegularFile(meta) && instanceStorage(domain, paths).legacy) failAction("migrate the existing instance before restoring a site-home backup");
  const stage = privateStage(dir, ".restore-");
  let keepStage = false;
  try {
    const incoming = { dataDir: join(stage, "data"), envFile: join(stage, "instatic.env"), uploadsDir: storage.uploadsDir };
    mkdirSync(incoming.dataDir);
    // Read once: whatever the path names after this, all three members come from one archive.
    const staged = join(stage, "archive.tar.gz");
    if (!stageRecoveryArchive(archive, staged)) failAction(missing);
    await extractRecoveryMember(staged, "./meta.json", join(stage, "meta.json"), RECOVERY_LIMITS.text);
    await extractRecoveryMember(staged, "./instatic.env", incoming.envFile, RECOVERY_LIMITS.text);
    await extractRecoveryMember(staged, "./data/instatic.db", join(stage, "database"), RECOVERY_LIMITS.database);
    rmSync(staged);
    const recorded = JSON.parse(readFileSync(join(stage, "meta.json"), "utf8"));
    if (recorded.domain !== domain || recorded.storage !== "site-home") failAction("recovery archive does not match this site or storage layout");
    const recordedTag = validateTag(String(recorded.tag ?? ""));
    const tag = serverTag(recordedTag);
    if (tag !== recordedTag) diagnostic(`[instatic] Instatic ${recordedTag} runs only in Docker, so this is restored to ${tag}\n`);
    const port = validatePort(String(recorded.port ?? ""));
    const proxy = siteIsOurProxy(domain, port, paths);
    if (!proxy.ok) failAction(`restore the CloudPanel reverse proxy for port ${port} first: ${proxy.reason}`);
    secretKey(incoming.envFile);
    const stagedDatabase = join(stage, "database");
    if (fileHeader(stagedDatabase) !== "SQLite format 3"
      || !hasInstaticSchema(stagedDatabase)
      || !sqliteBackup(stagedDatabase, join(incoming.dataDir, "instatic.db"))) {
      failAction("recovery database is invalid; current data preserved");
    }
    const before = previousRun(domain, storage, paths);
    const wasRunning = before.state === "running";
    const wasSupervised = isSupervised(domain, paths.systemdDir);
    await ensureRelease(tag, paths);
    const oldMeta = isRegularFile(meta) ? readFileSync(meta, "utf8") : "";
    const change: Change = {
      phase: "stopping",
      record: {
        domain, port, tag, runtime: "systemd", siteUser: siteUserOf(domain, paths), storage: "site-home",
        // A home archive cannot confer authority to delete a CloudPanel site.
        siteCreatedByAddon: oldMeta ? JSON.parse(oldMeta).siteCreatedByAddon === true : false,
        createdAt: typeof recorded.createdAt === "string" ? recorded.createdAt : dateStamp(true),
        // What the backup has is the site's mail setup, also when that is none.
        mailConnected: true,
      },
      wasRunning, wasSupervised, keepStopped: false, container: before.docker && before.present, migrates: false, snapshot: "", stage,
    };
    let paused = false;
    let stopped = false;
    try {
      saveChange(domain, change, "stopping", paths);
      pauseSupervision(domain, paths.systemdDir);
      paused = true;
      before.stop();
      stopped = true;
      // Restores replace only the private database and key. Uploads remain in
      // htdocs and are already covered by CloudPanel's site-home archive.
      copyStorage(storage, previousData(stage), false);
      saveChange(domain, change, "changing", paths);
      removeNoFollow(storage.dataDir);
      removeNoFollow(storage.envFile);
      copyStorage(incoming, storage, false);
      saveChange(domain, change, "starting", paths);
      await startSite(domain, { port, tag }, storage, paths);
      if (!(await healthCheck(port, domain, paths))) failAction("health check failed after restoring backup");
    } catch (error) {
      const problems = stopped ? await undoChange(domain, change, before, storage, paths) : [];
      if (!stopped && paused && (wasRunning || wasSupervised)) keepRunning(domain, paths);
      endChange(domain, paths);
      if (problems.length) {
        keepStage = true;
        failAction(`${errorMessage(error)}; rollback failed: ${problems.join("; ")}. Previous data retained at ${stage}/previous`);
      }
      throw error;
    }
    keepStage = true;
    const done = completeChange(domain, change, paths);
    emitActionOk({ domain, port, tag, owner, status: done.status, restoredFrom: archive, ...(done.previousData ? { previousData: done.previousData } : {}) });
  } finally {
    if (!keepStage) rmSync(stage, { recursive: true, force: true });
  }
}

/** One its unit is about to start again looks stopped to Docker. */
function shownState(domain: string, state: string, paths: InstaticActionPaths): string {
  return (state === "exited" || state === "created") && isSupervised(domain, paths.systemdDir) ? "restarting" : state;
}

/** An instance's recorded fields as text, read once; "" for one missing or not a plain value. */
function readMetaFields(file: string): (key: string) => string {
  let fields: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>;
  } catch {}
  return (key) => {
    const value = Object.hasOwn(fields, key) ? fields[key] : "";
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "";
  };
}

function cmdStatus(action: ParsedInstaticAction, paths: InstaticActionPaths): void {
  const { domain } = action;
  if (runtimeOf(domain, paths) === "systemd") emitActionOk({ domain, state: siteState(domain) });
  else emitActionOk({ domain, state: Bun.which("docker") ? shownState(domain, containerState(containerName(domain)), paths) : "absent" });
}

function cmdList(paths: InstaticActionPaths, owned: "all" | Set<string> = "all"): void {
  const panel = panelSiteDomains(paths);
  const found = listInstanceDirs(paths.dataBaseDir).flatMap((entry) => {
    const file = join(paths.dataBaseDir, entry, "meta.json");
    if (!isRegularFile(file)) return [];
    const meta = readMetaFields(file);
    const domain = meta("domain");
    return domain && (owned === "all" || owned.has(domain.toLowerCase())) ? [{ domain, meta }] : [];
  });
  const inDocker = ({ meta }: { meta: (key: string) => string }) => meta("runtime") !== "systemd";
  const statuses = containerStatuses(found.filter(inDocker).map(({ domain }) => containerName(domain)));
  const states = siteStates(found.filter((entry) => !inDocker(entry)).map(({ domain }) => domain));
  const changeOf = (domain: string) => {
    const status = statuses.get(containerName(domain));
    try { return status ? containerChange(domain, status, paths) : null; }
    catch { return null; }
  };
  const instances: Array<Record<string, unknown>> = [];
  for (const entry of found) {
    const { domain, meta } = entry;
    const docker = inDocker(entry);
    const portText = meta("port");
    const port = /^\d+$/.test(portText) ? Number(portText) : 0;
    const { state, mail } = docker
      ? statuses.get(containerName(domain)) ?? { state: "absent", mail: false }
      : { state: states.get(domain) ?? "exited", mail: true };
    instances.push({
      domain,
      port,
      tag: meta("tag"),
      docker,
      containerChange: changeOf(domain),
      siteUser: meta("siteUser"),
      createdAt: meta("createdAt"),
      state: docker ? shownState(domain, state, paths) : state,
      mail,
      panelSite: panel.readable ? panel.domains.has(domain) : null,
    });
  }
  emitActionOk({ instances });
}

function cmdLogs(action: ParsedInstaticAction, paths: InstaticActionPaths): void {
  const { domain } = action;
  if (runtimeOf(domain, paths) === "systemd") return emitActionOk({ domain, logs: siteLogs(domain) });
  const name = containerName(domain);
  if (!containerExists(name)) failAction(`no such instance: ${domain}`);
  emitActionOk({ domain, logs: commandCombinedOutput("docker", ["logs", "--tail", "200", name]) });
}

async function cmdRun(action: ParsedInstaticAction, paths: InstaticActionPaths): Promise<void> {
  const id = action.job;
  const jDir = requireJobDir(paths.jobsDir, id);
  // A job runs once: by a second run, the domain can hold another instance.
  const state = jobGet(jDir, "state");
  if (state !== "queued") failAction(`the job is already ${state || "gone"}`);
  const kind = jobKind(jDir);
  if (kind === "update" || kind === "move") return runReplaceJob(jDir, kind, paths);
  if (kind !== "create") return runArchiveJob(jDir, kind, paths);
  const domain = jobGet(jDir, "domain");
  const port = Number(jobGet(jDir, "port"));
  const tag = jobGet(jDir, "tag");
  const tls = jobGet(jDir, "tls");
  if (!domain || !port || !tag) failAction(`corrupted job record: ${id}`);

  assertCanCreate(domain, port, paths, "");

  const transcript = startJobTranscript(join(jDir, "log"));
  markJobRunning(jDir);
  try {
    await provisionInstance(domain, port, tag, tls, paths, {
      jobDir: jDir,
      healthStep: "waiting for health check",
    });
  } catch (error) {
    recordJobFailure("instatic", jDir, errorMessage(error), { finishedAt: true });
    throw error;
  } finally {
    transcript.stop();
  }
}

// Creation records accumulate one directory per attempt. Reached from repair,
// on the reconciliation timer.
export function pruneInstaticJobs(options?: InstaticActionOptions): PruneJobsResult {
  return pruneJobs({
    addon: "instatic",
    jobsDir: pathsFor(options).jobsDir,
    retentionDays: JOB_RETENTION_DAYS,
    stuckMessage: "the job stopped without recording a result",
    warnStuck: true,
  });
}

function cmdPrune(paths: InstaticActionPaths): void {
  emitActionOk(pruneInstaticJobs({ paths }));
}

const INSTATIC_WRITE_VERBS = new Set<InstaticVerb>([
  "create", "update", "delete", "start", "stop", "restart", "recreate", "snapshot",
]);

/** Answered within a page request, which waiting for a job's lock would outlast. */
const LIFECYCLE_VERBS = new Set<InstaticVerb>(["start", "stop", "restart", "recreate"]);

function authorizeInstaticAction(
  action: ParsedInstaticAction,
  paths: InstaticActionPaths,
  options?: InstaticActionOptions,
): "all" | Set<string> {
  const auth = authorizeDelegatedAction({
    addon: "instatic",
    asUser: action.asUser,
    accessLevel: action.accessLevel,
    writeRequired: INSTATIC_WRITE_VERBS.has(action.verb),
    panelDb: paths.panelDb,
    accessFile: paths.accessFile,
    accessRootUid: options?.accessRootUid,
    domain: action.domain && action.verb !== "create" ? action.domain : undefined,
    jobDomain: action.verb === "job" || action.verb === "watch-job"
      ? () => jobGet(requireJobDir(paths.jobsDir, action.job), "domain")
      : undefined,
  });
  // Both create or remove a CloudPanel site, which a CloudPanel User may not do.
  if (auth.delegated && (action.verb === "create" || action.verb === "delete") && auth.role !== "ROLE_ADMIN" && auth.role !== "ROLE_SITE_MANAGER") {
    failAction(`${action.verb === "create" ? "creating" : "deleting"} Instatic sites requires Site Manager or Administrator`);
  }
  return auth.owned;
}

async function dispatch(
  action: ParsedInstaticAction,
  paths: InstaticActionPaths,
  owned: "all" | Set<string>,
): Promise<void> {
  switch (action.verb) {
    case "list": cmdList(paths, owned); return;
    case "create": await cmdCreate(action, paths); return;
    case "update": await cmdUpdate(action, paths); return;
    case "start":
    case "stop":
    case "restart": await cmdLifecycle(action, paths); return;
    case "recreate": await cmdRecreate(action, paths); return;
    case "delete": cmdDelete(action, paths); return;
    case "snapshot": cmdSnapshot(action, paths); return;
    case "backup": await cmdBackup(action, paths); return;
    case "status": cmdStatus(action, paths); return;
    case "logs": cmdLogs(action, paths); return;
    case "job": emitJob(paths.jobsDir, action.job, jobJson); return;
    case "watch-job": await watchJob(paths.jobsDir, action.job, jobJson); return;
    case "jobs": {
      const all = jobViews(paths.jobsDir, jobJson);
      emitActionOk({
        jobs: owned === "all" ? all : all.filter((entry) => owned.has(entry.domain.toLowerCase())),
      });
      return;
    }
    case "prune": cmdPrune(paths); return;
    case "docker": emitActionOk({ state: dockerLeftover(paths) }); return;
    case "remove-docker": removeDocker(paths); emitActionOk({ state: "gone" }); return;
    case "keep-docker": keepDocker(paths); emitActionOk({ state: "kept" }); return;
    case "run": await cmdRun(action, paths); return;
  }
}

export function validateInstaticDomain(value: string, identityPath = PANEL_IDENTITY_PATH): string {
  return validateDomain(value, identityPath);
}

export function parseInstaticAction(argv: string[], options?: InstaticActionOptions): ParsedInstaticAction {
  return parseAction(argv, pathsFor(options), options);
}

export async function runInstaticAction(argv: string[], options?: InstaticActionOptions): Promise<number> {
  try {
    requireRoot("instatic", options?.rootUid);
    const paths = pathsFor(options);
    const action = parseAction(argv, paths, options);
    mkdirSync(paths.dataBaseDir, { recursive: true });
    const owned = authorizeInstaticAction(action, paths, options);

    // `job` and `watch-job` read a log the running job is still appending to,
    // so they never take the job lock `run` holds for the whole creation. The
    // site's log is read whatever else is running.
    if (action.verb === "logs" || action.verb === "list" || action.verb === "jobs" || action.verb === "job" || action.verb === "watch-job" || action.verb === "prune" || action.verb === "backup"
      || action.verb === "docker" || action.verb === "remove-docker" || action.verb === "keep-docker") {
      await dispatch(action, paths, owned);
    } else if (action.verb === "run") {
      const lock = join(paths.lockDir, `job-${action.job}.lock`);
      await withFileLock(lock, 300, `job ${action.job} is already active`, async () => {
        const dir = requireJobDir(paths.jobsDir, action.job);
        const domain = validateDomain(jobGet(dir, "domain"), paths.panelIdentityFile);
        try {
          await waitForUpdate(paths, 300);
          // The job lock prevents duplicate runners; the domain lock also
          // serializes its initial backup with update, restore and deletion.
          await withFileLock(join(paths.lockDir, `${domain}.lock`), 300,
            `another operation is already running for ${domain}`, async () => {
              await whileSitesMayMove(paths, async () => {
                await settleChange(domain, paths);
                await dispatch(action, paths, owned);
              });
            });
        } catch (error) {
          // Refused before it ran, which its page would not say.
          if (jobGet(dir, "state") === "queued") recordJobFailure("instatic", dir, errorMessage(error), { finishedAt: true });
          throw error;
        }
      });
    } else {
      const refuse = () => {
        if (action.isAsync || action.verb === "update" || LIFECYCLE_VERBS.has(action.verb)) refuseWhileJobRuns(action.domain, paths);
      };
      refuse();
      const writes = INSTATIC_WRITE_VERBS.has(action.verb);
      const lifecycle = LIFECYCLE_VERBS.has(action.verb);
      // The job an --async verb queues waits itself.
      const changes = writes && (lifecycle || !action.isAsync);
      // Before the site's lock, which its supervisor needs to start a container that ended. The panel gives a start
      // or stop a minute, most of which is for the work.
      if (changes) await waitForUpdate(paths, lifecycle ? 20 : 300);
      const lock = join(paths.lockDir, `${action.domain}.lock`);
      await withFileLock(lock, 300, `another operation is already running for ${action.domain}`, async () => {
        // One may have been queued while this waited.
        refuse();
        const act = async () => {
          if (writes) await settleChange(action.domain, paths);
          await dispatch(action, paths, owned);
        };
        await (changes ? whileSitesMayMove(paths, act) : act());
      });
    }
    return 0;
  } catch (error) {
    return reportActionFailure("instatic", error);
  }
}
