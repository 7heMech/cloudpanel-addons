// The privileged half of the Git addon: per-site configuration, the site's
// deploy key, and the deployment itself.
//
// Everything that touches a site's files runs as that site's user through
// `runuser`. Root reads the panel database to learn which user that is and
// writes this addon's own records; it never runs git, ssh-keygen or an
// operator's post-deploy command itself, so a repository cannot arrive with
// root's privileges attached to it.

import { LOCK_DIR, PANEL_DB, addonStateDir, CLI_BIN, PANEL_IDENTITY_PATH } from "../../lib/paths";
import { randomBytes } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync, readdirSync,
  rmSync, statSync, chmodSync, constants as fsConstants,
} from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../lib/atomic-write";
import { errorMessage } from "../../lib/errors";
import { isDirectory } from "../../lib/files";
import { secretEquals } from "../../lib/secret-equals";
import {
  diagnostic, emitJob, failJob as failStoredJob, JobFailure, jobCommonFields, jobDir, jobGet,
  jobViews, listJobIds, markJobDone, markJobRunning, pruneJobs, queueJob, readJobResult,
  jobTimestamp, recordJobFailure, requireJobDir, setJobStep, startJobTranscript, watchJob, writeJobResult,
} from "../../lib/job-store";
import {
  ActionFailure, DELEGATED_FLAG_NAMES, emitActionOk, failAction, parseActionFlags, parseDelegatedFlags,
  reportActionFailure, requireRoot,
} from "../../lib/action";
import { acquireFileLock, type FileLockHandle } from "../../lib/file-lock";
import { deletedSites, withPanelDb } from "../../lib/panel-db";
import { authorizeDelegatedAction } from "../../lib/delegated-access";
import { readable } from "../../lib/files";
import { runCommand } from "../../lib/command";
import { isActiveJobState } from "../../lib/job-id";
import { validateDomain } from "../../lib/panel-identity";
import { passwdUid } from "../../lib/unix-ids";
import { failureOf, roomShortage, siteRoom, type SiteRoom } from "../../lib/site-room";
import { present } from "../../lib/trusted-file";
import { validateJob } from "../../lib/validate";
import { GIT_VERBS } from "./verbs";

export const JOB_RETENTION_DAYS = 14;

/** Bounds on the stored configuration; every one of these reaches a command line. */
export const MAX_REMOTE_LENGTH = 512;
export const MAX_BRANCH_LENGTH = 255;
export const MAX_DIRECTORY_LENGTH = 255;
export const MAX_POST_DEPLOY_LENGTH = 512;

/** How long a fetch or a post-deploy command may run before it is killed. */
const GIT_TIMEOUT_MS = 10 * 60 * 1000;

/** The deploy key's name under the site user's `.ssh`, and its bound when read back. */
const KEY_NAME = "clp-addons-deploy";
const MAX_PUBLIC_KEY_BYTES = 4096;

/** The shape of a push-to-deploy token: 32 random bytes, base64url. */
export const WEBHOOK_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/**
 * The largest delivery this addon reads. A push payload is a few kilobytes and
 * GitHub caps its own at 25 MB, so this is generous; the manager holds the same
 * bound and this is the outer one, since the body arrives JSON-escaped inside
 * the payload the manager sends.
 */
export const MAX_HOOK_BODY_BYTES = 128 * 1024;
const MAX_HOOK_INPUT_BYTES = 4 * MAX_HOOK_BODY_BYTES;

type GitVerb = keyof typeof GIT_VERBS;

interface GitActionPaths {
  dataDir: string;
  sitesDir: string;
  jobsDir: string;
  lockDir: string;
  panelDb: string;
  panelIdentityFile: string;
  actionBinary: string;
  /** Where site users' home directories live; overridden by the tests. */
  homeDir: string;
  /** How a command is run as the site user; overridden by the tests. */
  runuser: string;
  accessFile?: string;
  emitReply?: boolean;
}

const DEFAULT_GIT_ACTION_PATHS: GitActionPaths = {
  dataDir: addonStateDir("git"),
  sitesDir: `${addonStateDir("git")}/sites`,
  jobsDir: `${addonStateDir("git")}/jobs`,
  lockDir: LOCK_DIR,
  panelDb: PANEL_DB,
  panelIdentityFile: PANEL_IDENTITY_PATH,
  actionBinary: CLI_BIN,
  homeDir: "/home",
  runuser: "runuser",
};

interface GitActionOptions {
  paths?: Partial<GitActionPaths>;
  emitReply?: boolean;
  /** Test-only process identity override; CLI and gateway callers omit it. */
  rootUid?: number;
  /** Test-only owner uid override for access.json verification; production always uses 0. */
  accessRootUid?: number;
  /** Test-only validator override for fixtures that cannot own a root-owned identity file. */
  domainValidator?: (value: string) => string;
  /** The settings `configure` takes; read from stdin when the caller passes none. */
  input?: string;
  /**
   * Test-only remote validator. Production always uses `validateRemote`, which
   * accepts nothing a fixture can serve from a temporary directory.
   */
  remoteValidator?: (value: unknown) => string;
  /** Test-only; production asks the kernel. */
  siteRoom?: SiteRoom;
}

/**
 * Push-to-deploy for one site: the token that stands in its URL, and what the
 * last delivery did, so the page can say whether the repository is reaching us.
 */
export interface GitWebhook {
  token: string;
  lastDeliveryAt: string;
  lastDelivery: string;
  /** The deployment the last delivery started, when it started one. */
  lastDeliveryJob: string;
}

/** What an operator saves for one site. */
export interface GitSiteConfig {
  domain: string;
  remote: string;
  branch: string;
  /** Subdirectory of the site's own directory, "" for the site directory itself. */
  directory: string;
  postDeploy: string;
  updatedAt: string;
  /** null when push-to-deploy is off, which is how a site starts. */
  webhook: GitWebhook | null;
}

/**
 * What one webhook delivery asks of this action.
 *
 * The manager is transport: it hands over the bytes the repository sent and the
 * one header that qualifies them, and reads nothing out of the body itself.
 * Which ref was pushed is decided here, where the token has just been checked,
 * so what is acted on is what was authenticated.
 */
export interface GitHookPayload {
  token: string;
  /** GitHub's `X-GitHub-Event`, so a ping is answered rather than deployed. */
  event: string;
  /** The raw payload, "" when there was none or it was over the bound. */
  body: string;
}

export interface GitHookResult {
  deployed: boolean;
  job: string;
  outcome: string;
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  committedAt: string;
  subject: string;
}

export interface GitDeployResult {
  branch: string;
  directory: string;
  commit: GitCommit | null;
  postDeploy: string;
  postDeployRan: boolean;
}

export interface GitJobView {
  id: string;
  kind: string;
  domain: string;
  /** "push" for a deployment a webhook delivery started, "operator" otherwise. */
  startedBy: string;
  state: string;
  step: string;
  error: string;
  createdAt: string;
  startedAt: string;
  finishedAt: string;
  result: GitDeployResult | null;
}

/** One site's whole state: what is configured, what is checked out, what ran last. */
export interface GitSiteStatus {
  domain: string;
  siteUser: string;
  siteType: string;
  /** The absolute path the repository is checked out into. */
  path: string;
  configured: boolean;
  config: GitSiteConfig | null;
  /** "" on the fleet, which draws no key; `keyMissing` says what it needs. */
  publicKey: string;
  /** Set on the fleet: the remote needs the deploy key and the site user has none. */
  keyMissing?: boolean;
  commit: GitCommit | null;
  lastJob: GitJobView | null;
}

interface ParsedGitAction {
  verb: GitVerb;
  domain: string;
  job: string;
  replace: boolean;
  asUser: string;
  accessLevel: "" | "read" | "write";
  previewUser: string;
}

interface SiteRow {
  user: string;
  type: string;
}

function pathsFor(options?: GitActionOptions): GitActionPaths {
  const base = { ...DEFAULT_GIT_ACTION_PATHS, ...options?.paths };
  // sites/ and jobs/ live under the state directory, so a test that moves the
  // state directory alone must not leave them pointing at the installed one.
  if (options?.paths?.dataDir && !options.paths.sitesDir) base.sitesDir = join(base.dataDir, "sites");
  if (options?.paths?.dataDir && !options.paths.jobsDir) base.jobsDir = join(base.dataDir, "jobs");
  return { ...base, emitReply: options?.emitReply !== false };
}

function emitOk(paths: GitActionPaths, data: unknown): void {
  if (paths.emitReply !== false) emitActionOk(data);
}

function parseAction(argv: string[], paths: GitActionPaths, options: GitActionOptions): ParsedGitAction {
  const verb = argv[0] as GitVerb | undefined;
  if (!verb) {
    failAction("usage: clp-addons action git {sites|domains|status|configure|forget|keygen|webhook-enable|webhook-disable|hook|deploy|run|job|jobs|watch-job|prune} [options]");
  }
  const { values, booleans } = parseActionFlags(argv.slice(1), {
    values: ["--domain", "--job", ...DELEGATED_FLAG_NAMES],
    booleans: ["--replace"],
  });
  let domain = values["--domain"] ?? "";
  let job = values["--job"] ?? "";
  const replace = Boolean(booleans["--replace"]);
  const delegated = parseDelegatedFlags(values);

  const needsDomain: GitVerb[] = [
    "status", "configure", "forget", "keygen", "webhook-enable", "webhook-disable", "hook", "deploy",
  ];
  const needsJob: GitVerb[] = ["run", "job", "watch-job"];
  const takesNothing: GitVerb[] = ["sites", "domains", "jobs", "prune"];
  const adminOnly: GitVerb[] = ["sites", "jobs", "hook", "run", "prune"];

  if (needsDomain.includes(verb)) {
    if (job) failAction(`${verb} takes only --domain`);
    if (replace && verb !== "keygen" && verb !== "webhook-enable") {
      failAction("--replace applies only to keygen and webhook-enable");
    }
    domain = options.domainValidator
      ? options.domainValidator(domain)
      : validateDomain(domain, paths.panelIdentityFile);
  } else if (needsJob.includes(verb)) {
    if (domain || replace) failAction(`${verb} takes only --job`);
    job = validateJob(job);
  } else if (takesNothing.includes(verb)) {
    if (domain || job || replace) failAction(`${verb} takes no arguments`);
  } else {
    failAction(`unknown verb: '${verb}'`);
  }

  if (delegated.asUser && adminOnly.includes(verb)) failAction(`${verb} does not accept --as-user`);
  if (delegated.previewUser && verb !== "status" && verb !== "job") failAction(`${verb} does not accept --preview-user`);

  return { verb, domain, job, replace, ...delegated };
}

/* ------------------------------------------------------------------ values */

/**
 * What this addon will hand to `git remote add`.
 *
 * HTTPS and SSH only: a `file://`, `ext::` or bare local path remote would make
 * a site's deployment read whatever the site user can reach on this host, and
 * plain HTTP would carry the fetch in the clear. Userinfo is refused in an
 * HTTPS URL too, and a password in an SSH one -- a token pasted into the form would be stored in this addon's
 * config file and printed back into the page; the site's own deploy key is what
 * a private repository is meant to use.
 */
export function validateRemote(value: unknown): string {
  if (typeof value !== "string") failAction("the repository URL must be a string");
  const remote = value.trim();
  if (!remote) failAction("enter the repository URL");
  if (remote.length > MAX_REMOTE_LENGTH) failAction(`the repository URL may be at most ${MAX_REMOTE_LENGTH} characters`);
  if (remote.startsWith("-")) failAction("the repository URL may not start with '-'");
  if (!/^[A-Za-z0-9._~:/@%+-]+$/.test(remote)) failAction("the repository URL contains a character this addon will not put on a command line");
  if (remote.includes("..")) failAction("the repository URL may not contain '..'");

  const scheme = /^([a-z][a-z0-9+.-]*):\/\//.exec(remote)?.[1];
  if (scheme === "https" || scheme === "ssh") {
    const rest = remote.slice(scheme.length + 3);
    const slash = rest.indexOf("/");
    if (slash <= 0) failAction("the repository URL needs a path, such as https://host/owner/repo.git");
    const authority = rest.slice(0, slash);
    const host = authority.includes("@") ? authority.slice(authority.indexOf("@") + 1) : authority;
    if (scheme === "https" && authority.includes("@")) {
      failAction("a username or token in the URL is not accepted; use an SSH remote with this site's deploy key");
    }
    if (withoutPassword(remote) !== remote) {
      failAction("a password or token in the URL is not accepted; this site's deploy key is what signs in");
    }
    if (!/^[A-Za-z0-9._-]+(:[0-9]{1,5})?$/.test(host)) failAction("the repository URL has no usable hostname");
    return remote;
  }
  if (scheme) failAction(`this addon fetches over https and ssh only, not '${scheme}'`);
  // scp-like: user@host:path, which is what a provider's SSH URL looks like.
  if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[A-Za-z0-9._~/+-]+$/.test(remote)) {
    failAction("that is not a repository URL this addon recognises; use https://host/owner/repo.git or git@host:owner/repo.git");
  }
  return remote;
}

/**
 * Drops the password of every SSH URL in a text, `%3A` before it included, as
 * git decodes that. SSH never uses one, so one saved or logged before they were
 * refused leaves nothing broken by going wherever it is read.
 */
function withoutPassword(text: string): string {
  return text.replace(/(ssh:\/\/)([^\s/@]*)@/gi, (_, scheme: string, login: string) => {
    const user = login.split(/:|%3a/i, 1)[0];
    return user ? `${scheme}${user}@` : scheme;
  });
}

/** A job as it leaves root: logs written before passwords were refused name the URL too. */
function emitCleanJob(paths: GitActionPaths, data: unknown): void {
  const reply = data as { log?: unknown };
  emitOk(paths, typeof reply.log === "string" ? { ...reply, log: withoutPassword(reply.log) } : data);
}

export function validateBranch(value: unknown): string {
  if (typeof value !== "string") failAction("the branch must be a string");
  const branch = value.trim();
  if (!branch) failAction("enter the branch to deploy");
  if (branch.length > MAX_BRANCH_LENGTH) failAction(`the branch name may be at most ${MAX_BRANCH_LENGTH} characters`);
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) failAction("that is not a valid branch name");
  // git's own refname rules, for the subset this accepts at all.
  if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".")
    || branch.includes("..") || branch.includes("//") || branch.endsWith(".lock")) {
    failAction("that is not a valid branch name");
  }
  return branch;
}

export function validateDirectory(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") failAction("the target directory must be a string");
  const directory = value.trim().replace(/^\/+|\/+$/g, "");
  if (!directory) return "";
  if (directory.length > MAX_DIRECTORY_LENGTH) failAction(`the target directory may be at most ${MAX_DIRECTORY_LENGTH} characters`);
  const segments = directory.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || !/^[A-Za-z0-9._-]+$/.test(segment)) {
      failAction("the target directory must be a plain subdirectory of the site directory");
    }
  }
  return segments.join("/");
}

export function validatePostDeploy(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") failAction("the post-deploy command must be a string");
  const command = value.trim();
  if (!command) return "";
  if (command.length > MAX_POST_DEPLOY_LENGTH) failAction(`the post-deploy command may be at most ${MAX_POST_DEPLOY_LENGTH} characters`);
  // Newlines and control characters: the command is stored in a JSON record and
  // written into the job log, and neither is improved by a carriage return.
  if (/[\x00-\x1f\x7f]/.test(command)) failAction("the post-deploy command may not contain a newline or a control character");
  return command;
}

/* ------------------------------------------------------------------- state */

function ensureState(paths: GitActionPaths): void {
  for (const directory of [paths.dataDir, paths.sitesDir, paths.jobsDir]) {
    if (existsSync(directory)) {
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) failAction(`unsafe git state path: ${directory}`);
    } else {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    chmodSync(directory, 0o700);
  }
}

function configPath(paths: GitActionPaths, domain: string): string {
  return join(paths.sitesDir, `${domain}.json`);
}

function readConfig(paths: GitActionPaths, domain: string): GitSiteConfig | null {
  const path = configPath(paths, domain);
  let raw: string;
  try {
    if (!lstatSync(path).isFile()) return null;
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const remote = withoutPassword(stringField(record, "remote"));
  const branch = stringField(record, "branch");
  if (!remote || !branch) return null;
  return {
    domain,
    remote,
    branch,
    directory: stringField(record, "directory"),
    postDeploy: stringField(record, "postDeploy"),
    updatedAt: stringField(record, "updatedAt"),
    webhook: readWebhook(record.webhook),
  };
}

function stringField(record: Record<string, unknown>, field: string): string {
  return typeof record[field] === "string" ? (record[field] as string) : "";
}

/** A stored webhook, or null for anything that is not one this addon minted. */
function readWebhook(value: unknown): GitWebhook | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const token = stringField(record, "token");
  if (!WEBHOOK_TOKEN_RE.test(token)) return null;
  return {
    token,
    lastDeliveryAt: stringField(record, "lastDeliveryAt"),
    lastDelivery: stringField(record, "lastDelivery"),
    lastDeliveryJob: stringField(record, "lastDeliveryJob"),
  };
}

function writeConfig(paths: GitActionPaths, config: GitSiteConfig): void {
  writeFileAtomic(configPath(paths, config.domain), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function configuredDomains(paths: GitActionPaths): string[] {
  try {
    return readdirSync(paths.sitesDir)
      .filter((entry) => entry.endsWith(".json"))
      .map((entry) => entry.slice(0, -".json".length))
      .sort();
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------- panel */

/** CloudPanel's sites by lowercase domain: every one, or only `domain`. */
function siteRows(paths: GitActionPaths, domain?: string): Map<string, SiteRow> {
  try {
    return withPanelDb(paths.panelDb, (db) => {
      const select = "SELECT lower(domain_name) AS domain, user, type FROM site";
      const rows = domain === undefined
        ? db.query<{ domain: unknown; user: unknown; type: unknown }, []>(`${select};`).all()
        : db.query<{ domain: unknown; user: unknown; type: unknown }, [string]>(`${select} WHERE lower(domain_name) = ? LIMIT 1;`).all(domain);
      const text = (value: unknown) => typeof value === "string" ? value : "";
      return new Map(rows.map((row) => [text(row.domain), { user: text(row.user), type: text(row.type) }]));
    });
  } catch {
    failAction(readable(paths.panelDb) ? "CloudPanel's site database could not be read" : "CloudPanel's site database is unavailable");
  }
}

function requireSite(paths: GitActionPaths, domain: string): SiteRow {
  const row = siteRows(paths, domain).get(domain);
  if (!row) failAction(`CloudPanel site not found: '${domain}'`);
  if (!row.user) failAction(`${domain} has no site user recorded`);
  // The site user's name comes out of the panel database and then reaches a
  // `runuser -u` argument, so it is checked rather than trusted.
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(row.user)) failAction(`${domain} records a site user this addon will not run as`);
  return row;
}

function siteLockPath(paths: GitActionPaths, domain: string): string {
  return join(paths.lockDir, `git-${domain}.lock`);
}

/** The site's own directory: where CloudPanel puts a site's files. */
function siteRoot(paths: GitActionPaths, user: string, domain: string): string {
  return join(paths.homeDir, user, "htdocs", domain);
}

function deployPath(paths: GitActionPaths, user: string, domain: string, directory: string): string {
  const root = siteRoot(paths, user, domain);
  return directory ? join(root, directory) : root;
}

/* ---------------------------------------------------------------- commands */

function logLine(value: string): void {
  diagnostic(`[git] ${value}\n`);
}

/**
 * The argv that runs `command` as the site user.
 *
 * `env HOME=` because git reads its user configuration from it and `runuser`
 * without `-l` keeps root's, and `GIT_TERMINAL_PROMPT=0` because a remote that
 * wants a password must fail rather than wait for one nobody will type.
 */
function asSiteUser(paths: GitActionPaths, user: string, command: string, args: string[], keyPath?: string): string[] {
  const home = join(paths.homeDir, user);
  const environment = [
    `HOME=${home}`,
    "GIT_TERMINAL_PROMPT=0",
    "GIT_CONFIG_NOSYSTEM=1",
  ];
  if (keyPath) {
    // IdentitiesOnly so an agent or another key in the user's .ssh is not tried
    // instead, and accept-new so the first fetch does not stop on a host key
    // nobody is at a terminal to confirm.
    environment.push(
      `GIT_SSH_COMMAND=ssh -i ${keyPath} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes`,
    );
  }
  return ["-u", user, "--", "env", ...environment, command, ...args];
}

function runAsSiteUser(
  paths: GitActionPaths, user: string, command: string, args: string[], keyPath?: string, input?: string,
): { ok: boolean; stdout: string; stderr: string } {
  return runCommand(paths.runuser, asSiteUser(paths, user, command, args, keyPath), undefined, undefined, input, "/");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Run a command as the site user with its output going into the job log as it
 * arrives, rather than in one piece when it exits.
 *
 * A fetch of a large repository says nothing for a minute or two otherwise, and
 * a log that appears only at the end cannot be watched.
 *
 * Root enters the working directory before `runuser` drops its privileges, so
 * it is never one the site user could point elsewhere: a command that needs the
 * site's directory changes to it itself.
 */
async function streamAsSiteUser(
  paths: GitActionPaths, user: string, command: string, args: string[],
  options: { keyPath?: string } = {},
): Promise<boolean> {
  const child = Bun.spawn([paths.runuser, ...asSiteUser(paths, user, command, args, options.keyPath)], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    cwd: "/",
    env: process.env,
    timeout: GIT_TIMEOUT_MS,
  });
  const pump = async (stream: ReadableStream<Uint8Array> | null): Promise<void> => {
    if (!stream) return;
    const reader = stream.getReader();
    // One per stream, as a character can be split between two reads.
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      diagnostic(decoder.decode(value, { stream: true }));
    }
    diagnostic(decoder.decode());
  };
  const [, , exitCode] = await Promise.all([
    pump(child.stdout as ReadableStream<Uint8Array> | null),
    pump(child.stderr as ReadableStream<Uint8Array> | null),
    child.exited,
  ]);
  return exitCode === 0;
}

/* --------------------------------------------------------------- deploy key */

export function usesDeployKey(remote: string): boolean {
  return !remote.startsWith("https://");
}

function keyPathFor(paths: GitActionPaths, user: string): string {
  return join(paths.homeDir, user, ".ssh", KEY_NAME);
}

/**
 * Read back the public half of a key the site user owns.
 *
 * Root is reading a file inside a home directory the site user controls, so it
 * is opened without following a symlink, checked to be that user's own regular
 * file, bounded, and required to look like the ed25519 public key it claims to
 * be. Anything else reads as "no key" rather than as a line printed into the
 * panel.
 */
function readPublicKey(paths: GitActionPaths, user: string): string {
  const path = `${keyPathFor(paths, user)}.pub`;
  const expected = passwdUid(user);
  if (expected === null) return "";
  let fd: number | undefined;
  try {
    // O_NOFOLLOW, and every check made on the descriptor that was opened: a
    // symlink or a file swapped in between a stat and a read would otherwise
    // decide what this prints into the panel. O_NONBLOCK, so a FIFO there
    // does not hold the fleet page.
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== expected || stat.size > MAX_PUBLIC_KEY_BYTES) return "";
    const text = readFileSync(fd, "utf8").trim();
    return /^ssh-ed25519 [A-Za-z0-9+/=]+(\s\S.*)?$/.test(text) ? text : "";
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function generateKey(paths: GitActionPaths, user: string, domain: string, replace: boolean): string {
  const path = keyPathFor(paths, user);
  const existing = readPublicKey(paths, user);
  if (existing && !replace) return existing;

  const sshDir = join(paths.homeDir, user, ".ssh");
  const made = runAsSiteUser(paths, user, "mkdir", ["-p", "-m", "700", sshDir]);
  if (!made.ok) failAction(`could not prepare ${sshDir}: ${made.stderr.trim() || "mkdir failed"}`);
  if (replace) {
    const removed = runAsSiteUser(paths, user, "rm", ["-f", path, `${path}.pub`]);
    if (!removed.ok) failAction("could not remove the existing deploy key");
  }
  const generated = runAsSiteUser(paths, user, "ssh-keygen", [
    "-q", "-t", "ed25519", "-N", "", "-C", `clp-addons deploy key for ${domain}`, "-f", path,
  ]);
  if (!generated.ok) failAction(`ssh-keygen failed: ${generated.stderr.trim() || "no output"}`);
  const created = readPublicKey(paths, user);
  if (!created) failAction("the deploy key was generated but its public half could not be read back");
  return created;
}

/* -------------------------------------------------------------- repository */

/** Under the site user's home, outside every document root. */
const STORE_NAME = ".clp-addons-git";

function storePath(paths: GitActionPaths, user: string, domain: string, directory: string): string {
  return `${join(paths.homeDir, user, STORE_NAME, domain, directory)}.git`;
}

/**
 * Keeps the repository of a deploy directory ($1) in its store ($2), leaving a
 * `.git` file that names it, which git and its tools follow. What is already
 * there moves, across file systems too, and its submodules and worktrees are
 * pointed at the new place. A `.git` file naming another store came with a
 * copy of the site's files, so it is dropped for the directory's own. One the
 * site's user points elsewhere stays.
 */
const STORE_REPOSITORY = `set -e
cd -- "$1"
store=$2
(umask 077 && mkdir -p -- "\${store%/*}")
if [ -d .git ]; then
  from=$(realpath .git)
  if [ "$from" != "$(realpath -m "$store")" ]; then
    [ ! -e "$store" ] || mv -- "$store" "$store.replaced-$(date +%s)"
    mv -- "$from" "$store"
  fi
  rm -f .git
  printf 'gitdir: %s\\n' "$store" > .git
  if [ -d "$store/modules" ]; then
    find . -name .git -type f | while IFS= read -r file; do
      link=$(cat "$file")
      case "$link" in "gitdir: "*/.git/modules/*) ;; *) continue ;; esac
      module="$store/modules/\${link#*/.git/modules/}"
      [ -d "$module" ] || continue
      printf 'gitdir: %s\\n' "$module" > "$file"
      git config --file "$module/config" core.worktree "$(realpath "\${file%/.git}")"
    done
  fi
  git worktree repair > /dev/null 2>&1 || true
elif [ -f .git ]; then
  link=$(cat .git)
  case "$link" in */${STORE_NAME}/*) [ "$link" = "gitdir: $store" ] && [ -d "$store" ] || rm -f .git ;; esac
fi
[ -e .git ] || git init -q --separate-git-dir "$store"`;

const storeRepositoryArgs = (target: string, store: string): string[] => ["sh", "-c", STORE_REPOSITORY, "sh", target, store];

/**
 * CloudPanel's static vhost has no rule against `.git`, and its Nginx workers
 * read as root whatever the file's mode, so a static site's repository must not
 * be in its document root. Its other templates refuse `.git` or serve no files.
 */
function storesRepository(site: SiteRow): boolean {
  return site.type === "static";
}

/** Repair's pass over the static sites whose repository an earlier release, or the site's user, left in the document root. */
async function storeRepositories(paths: GitActionPaths): Promise<void> {
  const domains = configuredDomains(paths);
  if (!domains.length || !readable(paths.panelDb)) return;
  const rows = siteRows(paths);
  for (const domain of domains) {
    const site = rows.get(domain);
    const config = readConfig(paths, domain);
    if (!site || !config || !storesRepository(site)) continue;
    const target = deployPath(paths, site.user, domain, config.directory);
    if (!isDirectory(join(target, ".git"))) continue;
    let lock: FileLockHandle | null = null;
    try {
      requireSite(paths, domain);
      lock = await acquireFileLock(siteLockPath(paths, domain), 1, `${domain} is being deployed`);
      // A running deployment holds no lock, and moves the repository itself.
      if (isActiveJobState(latestJobs(paths).get(domain)?.state ?? "")) continue;
      const moved = runAsSiteUser(paths, site.user, "timeout", ["--signal=KILL", "300",
        ...storeRepositoryArgs(target, storePath(paths, site.user, domain, config.directory))]);
      if (!moved.ok) throw new Error(moved.stderr.trim() || "no output");
      logLine(`moved the repository of ${domain} out of its document root`);
    } catch (error) {
      logLine(`the repository of ${domain} is still in its document root: ${errorMessage(error)}`);
    } finally {
      lock?.release();
    }
  }
}

/* ------------------------------------------------------------------ commits */

const COMMIT_READ_SECONDS = 3;
/** How many sites the fleet page asks git about at once. */
const COMMIT_READS = 8;
const COMMIT_FORMAT = "%H%x1f%h%x1f%an%x1f%aI%x1f%s";

async function readCommit(paths: GitActionPaths, user: string, path: string): Promise<GitCommit | null> {
  if (!present(join(path, ".git"))) return null;
  // The site user can make git wait forever, as with a FIFO for HEAD, and every site's page would wait with it.
  let stdout: string;
  try {
    const child = Bun.spawn([paths.runuser, ...asSiteUser(paths, user, "timeout", ["--signal=KILL", String(COMMIT_READ_SECONDS), "git", "-C", path, "log", "-1", `--pretty=format:${COMMIT_FORMAT}`])],
      { cwd: "/", stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    stdout = await new Response(child.stdout).text();
    if (await child.exited !== 0) return null;
  } catch {
    return null;
  }
  const [hash, shortHash, author, committedAt, ...subject] = stdout.split("\x1f");
  if (!hash || !shortHash) return null;
  return {
    hash: hash.trim(),
    shortHash: shortHash.trim(),
    author: (author ?? "").trim(),
    committedAt: (committedAt ?? "").trim(),
    subject: subject.join("\x1f").split("\n")[0]!.trim(),
  };
}

/* --------------------------------------------------------------------- jobs */

function jobJson(dir: string, id: string): GitJobView {
  return {
    id,
    kind: jobGet(dir, "kind") || "deploy",
    domain: jobGet(dir, "domain"),
    startedBy: jobGet(dir, "startedBy") || "operator",
    ...jobCommonFields(dir),
    result: readJobResult<GitDeployResult>(dir),
  };
}

/**
 * The newest job for each site, which is all any page draws.
 *
 * Ids are newest first, and a record is ten small files, so every field of
 * every retained job is read only when `jobs` is asked for the whole list. Here
 * the one field that decides is read, and the rest only for the job that wins.
 */
function latestJobs(paths: GitActionPaths): Map<string, GitJobView> {
  const latest = new Map<string, GitJobView>();
  for (const id of listJobIds(paths.jobsDir)) {
    const dir = jobDir(paths.jobsDir, id);
    const domain = jobGet(dir, "domain");
    if (!domain || latest.has(domain)) continue;
    latest.set(domain, jobJson(dir, id));
  }
  return latest;
}

/* ------------------------------------------------------------------- verbs */

/**
 * One site's whole state. The caller passes the panel row it has already read,
 * because every path here has just looked the site up to decide what to do.
 */
async function siteStatus(
  paths: GitActionPaths, domain: string, site: SiteRow, jobs: Map<string, GitJobView>, fleet = false,
): Promise<GitSiteStatus> {
  const config = readConfig(paths, domain);
  const path = deployPath(paths, site.user, domain, config?.directory ?? "");
  // The fleet draws no key, so it reads one only for a remote that needs it.
  const needsKey = config !== null && usesDeployKey(config.remote);
  return {
    domain,
    siteUser: site.user,
    siteType: site.type,
    path,
    configured: config !== null,
    config,
    publicKey: fleet ? "" : readPublicKey(paths, site.user),
    ...(fleet ? { keyMissing: needsKey && !readPublicKey(paths, site.user) } : {}),
    commit: await readCommit(paths, site.user, path),
    lastJob: jobs.get(domain) ?? null,
  };
}

async function cmdStatus(paths: GitActionPaths, domain: string, redactSecret = false): Promise<void> {
  const status = await siteStatus(paths, domain, requireSite(paths, domain), latestJobs(paths));
  emitOk(paths, { site: redactSecret ? { ...status, config: withoutToken(status.config) } : status });
}

/**
 * Every configured site in one reply.
 *
 * One action call rather than one per site: the fleet page asks this question
 * about the whole list at once, and the gateway starts a process per call.
 */
async function cmdSites(paths: GitActionPaths): Promise<void> {
  const jobs = latestJobs(paths);
  const domains = configuredDomains(paths);
  const rows = domains.length ? siteRows(paths) : new Map<string, SiteRow>();
  const sites: GitSiteStatus[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(COMMIT_READS, domains.length) }, async () => {
    while (next < domains.length) {
      const index = next++;
      const domain = domains[index]!;
      const row = rows.get(domain);
      const status = row?.user
        ? await siteStatus(paths, domain, row, jobs, true)
        // A site deleted from CloudPanel: listed as configured-but-unreadable
        // rather than left out of the page.
        : {
          domain, siteUser: "", siteType: row?.type ?? "", path: "", configured: false,
          config: null, publicKey: "", commit: null, lastJob: jobs.get(domain) ?? null,
        };
      // The fleet page draws no webhook URL, so it is not given the tokens: only
      // the site's own page asks for a record it is going to print.
      sites[index] = { ...status, config: withoutToken(status.config) };
    }
  }));
  emitOk(paths, { sites });
}

function withoutToken(config: GitSiteConfig | null): GitSiteConfig | null {
  if (!config?.webhook) return config;
  return { ...config, webhook: { ...config.webhook, token: "" } };
}

/**
 * Which sites this addon deploys, and nothing else about them.
 *
 * `sites` answers the fleet page and costs a panel-database read and a
 * subprocess or two per site. CloudPanel's own site list asks a much smaller
 * question -- which of these rows should offer the link -- and asks it on a
 * page the panel serves constantly, so it gets the directory listing behind
 * the fleet view rather than the fleet view.
 */
function cmdDomains(paths: GitActionPaths, owned: "all" | Set<string> = "all"): void {
  emitOk(paths, {
    domains: configuredDomains(paths).filter(
      (domain) => readConfig(paths, domain) !== null && (owned === "all" || owned.has(domain.toLowerCase())),
    ),
  });
}

async function readSettings(options: GitActionOptions, maxBytes = 8192): Promise<Record<string, unknown>> {
  const raw = options.input !== undefined ? options.input : await Bun.stdin.text();
  if (raw.length > maxBytes) failAction("that configuration is too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    failAction("configure expects the settings as JSON on stdin");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    failAction("configure expects a JSON object");
  }
  return parsed as Record<string, unknown>;
}

async function cmdConfigure(paths: GitActionPaths, domain: string, options: GitActionOptions): Promise<void> {
  const site = requireSite(paths, domain);
  const body = await readSettings(options);
  const config: GitSiteConfig = {
    domain,
    remote: (options.remoteValidator ?? validateRemote)(body.remote),
    branch: validateBranch(body.branch),
    directory: validateDirectory(body.directory),
    postDeploy: validatePostDeploy(body.postDeploy),
    updatedAt: jobTimestamp(),
    // Editing the repository settings does not revoke a URL already pasted
    // into one; only the switch and Rotate do that.
    webhook: readConfig(paths, domain)?.webhook ?? null,
  };
  // The deploy directory is derived from the site user and a validated
  // subdirectory, so it cannot leave the site's own tree; this checks that the
  // tree itself is there before an operator is told the site is configured.
  const root = siteRoot(paths, site.user, domain);
  if (!isDirectory(root)) failAction(`the site directory ${root} does not exist`);
  writeConfig(paths, config);
  // An SSH remote cannot be fetched without a key, so saving one makes it
  // rather than leaving a button the operator has to find. The settings are
  // already saved, so a box where ssh-keygen fails keeps them and offers the
  // key again on the page.
  if (usesDeployKey(config.remote)) {
    try {
      generateKey(paths, site.user, domain, false);
    } catch (error) {
      if (!(error instanceof ActionFailure)) throw error;
    }
  }
  emitOk(paths, { site: await siteStatus(paths, domain, site, latestJobs(paths)) });
}

function cmdForget(paths: GitActionPaths, domain: string): void {
  // The key stays with the site user: this forgets the configuration, and a
  // key removed from here would still be on the provider's repository.
  rmSync(configPath(paths, domain), { force: true });
  emitOk(paths, { domain, configured: false });
}

function cmdKeygen(paths: GitActionPaths, domain: string, replace: boolean): void {
  const site = requireSite(paths, domain);
  const publicKey = generateKey(paths, site.user, domain, replace);
  emitOk(paths, { domain, siteUser: site.user, publicKey });
}

function startDeployment(
  paths: GitActionPaths, domain: string, releaseLock: () => void, startedBy: "operator" | "push",
): string {
  requireSite(paths, domain);
  const config = readConfig(paths, domain);
  if (!config) failAction(`${domain} has no repository configured yet`);

  return queueJob({
    addon: "git",
    jobsDir: paths.jobsDir,
    fields: { kind: "deploy", domain, startedBy },
    step: "queued",
    conflict: (dir, state) => jobGet(dir, "domain") === domain ? `a deployment of ${domain} is already ${state}` : null,
    // run takes the same per-site lock; releasing it before the unit starts is
    // what keeps the child from waiting on the process that started it.
    beforeStart: releaseLock,
    description: `clp-addons: deploying ${domain} from git`,
    actionBinary: paths.actionBinary,
    name: "deployment",
    forwardOutput: true,
  });
}

function cmdDeploy(paths: GitActionPaths, domain: string, releaseLock: () => void): void {
  emitOk(paths, { job: startDeployment(paths, domain, releaseLock, "operator"), domain });
}

/* ---------------------------------------------------------------- webhooks */

function newWebhookToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Turn push-to-deploy on or off for one site.
 *
 * `--replace` mints a new token for a site that already has one, which is what
 * rotation is; without it an enable is idempotent, the way `keygen` is.
 */
function cmdWebhook(paths: GitActionPaths, domain: string, enable: boolean, replace: boolean): void {
  requireSite(paths, domain);
  const config = readConfig(paths, domain);
  if (!config) failAction(`${domain} has no repository configured yet`);

  const keep = enable && config.webhook !== null && !replace;
  const webhook = keep ? config.webhook
    : enable ? { token: newWebhookToken(), lastDeliveryAt: "", lastDelivery: "", lastDeliveryJob: "" }
    : null;
  if (!keep && webhook !== config.webhook) writeConfig(paths, { ...config, webhook });
  emitOk(paths, { domain, webhook });
}

/** The ref a push names, for the branch filter. A plain `curl -X POST` has none. */
function pushedRef(body: string): string {
  if (!body.startsWith("{")) return "";
  try {
    const ref = (JSON.parse(body) as { ref?: unknown }).ref;
    return typeof ref === "string" && ref.length <= MAX_BRANCH_LENGTH ? ref : "";
  } catch {
    return "";
  }
}

/** Record what a delivery did, on a record re-read so a concurrent save stands. */
function recordDelivery(paths: GitActionPaths, domain: string, outcome: string, job: string): void {
  const config = readConfig(paths, domain);
  if (!config?.webhook) return;
  writeConfig(paths, {
    ...config,
    webhook: { ...config.webhook, lastDeliveryAt: jobTimestamp(), lastDelivery: outcome, lastDeliveryJob: job },
  });
}

/**
 * One webhook delivery.
 *
 * The token in the URL is the whole authentication for this route, and the
 * manager cannot read the `0600` record that holds it, so checking the token
 * and queueing the deployment are one round trip. Anything that fails before
 * the token matches is an error the manager turns into the gate's own login
 * redirect; everything after it is recorded on the site and answered, because
 * a refusal an operator cannot see is a webhook they cannot fix.
 */
async function cmdHook(
  paths: GitActionPaths, domain: string, options: GitActionOptions,
  lockSite: (domain: string) => Promise<void>, releaseLock: () => void,
): Promise<void> {
  const payload = await readSettings(options, MAX_HOOK_INPUT_BYTES) as GitHookPayload & Record<string, unknown>;
  const token = typeof payload.token === "string" ? payload.token : "";
  const matches = (): GitSiteConfig => {
    const found = readConfig(paths, domain);
    if (!found?.webhook || !secretEquals(token, found.webhook.token)) failAction("no delivery for this site");
    return found;
  };
  // Checked before the site's lock as well as after it: a request that does
  // not hold the token must not be able to keep a real deployment waiting.
  matches();
  await lockSite(domain);
  const config = matches();

  const text = (field: "event" | "body"): string =>
    typeof payload[field] === "string" ? payload[field] : "";
  const ref = pushedRef(text("body"));

  let job = "";
  let outcome: string;
  if (text("event") === "ping") {
    outcome = "the repository's ping arrived; the URL works";
  } else if (ref && ref !== config.branch && ref !== `refs/heads/${config.branch}`) {
    outcome = `ignored: the push was for ${ref}, not ${config.branch}`;
  } else {
    try {
      job = startDeployment(paths, domain, releaseLock, "push");
      outcome = "started a deployment";
    } catch (error) {
      // A delivery that arrives while the last one is still deploying, and a
      // site whose settings stopped being usable, are both reported rather
      // than retried: the repository has already been told the push landed.
      if (!(error instanceof ActionFailure)) throw error;
      outcome = `ignored: ${error.message}`;
    }
  }

  recordDelivery(paths, domain, outcome, job);
  emitOk(paths, { deployed: job !== "", job, outcome } satisfies GitHookResult);
}

function failJob(dir: string, message: string): never {
  failStoredJob("git", dir, message, { finishedAt: true });
}

function setStep(dir: string, value: string): void {
  setJobStep("git", dir, value);
}

/** What checking out the fetched commit adds to the files as they are now, in whole blocks. */
function checkoutGrowth(paths: GitActionPaths, user: string, target: string): number {
  const files = (commit: string) => new Map(runAsSiteUser(paths, user, "git", ["-C", target, "ls-tree", "-r", "-l", "-z", commit]).stdout.split("\0").flatMap((line) => {
    const [, id, size, path] = /^\S+ blob (\S+) +(\d+)\t([^]+)$/.exec(line) ?? [];
    return path ? [[path, { id, bytes: Math.ceil(Number(size) / 4096) * 4096 }] as const] : [];
  }));
  const [before, after] = [files("HEAD"), files("FETCH_HEAD")];
  // As the site's user, as every folder on the way can be a link of theirs.
  const sizes = runAsSiteUser(paths, user, "sh", ["-c", 'cd -- "$1" && exec xargs -0 -r stat --printf="%h %b %f\\t%n\\0" --', "sh", target], undefined,
    [...new Set([...before.keys(), ...after.keys()])].map((path) => `${path}\0`).join("")).stdout;
  const here = new Map(sizes.split("\0").flatMap((line) => {
    const [, links, blocks, mode, path] = /^(\d+) (\d+) ([0-9a-f]+)\t([^]+)$/.exec(line) ?? [];
    if (!path || (parseInt(mode!, 16) & 0o170000) !== 0o100000) return [];
    const bytes = Number(blocks) * 512;
    // One with another name stays on the disk when Git replaces it.
    return [[path, { bytes, freed: Number(links) > 1 ? 0 : bytes }] as const];
  }));
  let growth = 0;
  for (const [path, { id, bytes }] of after) {
    const now = here.get(path);
    // Git writes a file it did not change only where it is missing or cut short.
    if (before.get(path)?.id !== id || bytes > (now?.bytes ?? 0)) growth += bytes - (now?.freed ?? 0);
  }
  for (const path of before.keys()) if (!after.has(path)) growth -= here.get(path)?.freed ?? 0;
  return growth;
}

/**
 * The deployment itself: fetch the configured branch, move the working tree
 * onto it, then run the post-deploy command. Every step runs as the site user.
 *
 * `reset --hard` rather than a clean checkout, and no `git clean`: what is in
 * the repository is replaced, and what the site wrote for itself -- uploads, a
 * `.env`, a cache directory -- is left where it is. A deployment that swept
 * untracked files would take the site's own data with it.
 */
async function cmdRun(
  paths: GitActionPaths, id: string, options: GitActionOptions, releaseLock: () => void,
): Promise<void> {
  const dir = requireJobDir(paths.jobsDir, id);
  const transcript = startJobTranscript(join(dir, "log"));
  try {
    const domain = jobGet(dir, "domain");
    if (!domain) failJob(dir, "the job record names no site");
    const state = jobGet(dir, "state");
    if (state !== "queued") failJob(dir, `job ${id} is ${state}, not queued`);

    let site: SiteRow;
    try {
      site = requireSite(paths, domain);
    } catch (error) {
      failJob(dir, error instanceof Error ? error.message : `CloudPanel site not found: ${domain}`);
    }
    const config = readConfig(paths, domain);
    if (!config) failJob(dir, `${domain} has no repository configured`);
    // The record was validated when it was saved; a record that stopped being
    // valid since -- an older release's, or a file restored from a backup --
    // must fail the job rather than reach a command line unchecked.
    try {
      (options.remoteValidator ?? validateRemote)(config.remote);
      validateBranch(config.branch);
      validateDirectory(config.directory);
      validatePostDeploy(config.postDeploy);
    } catch (error) {
      failJob(dir, error instanceof Error ? error.message : "the saved settings are no longer valid");
    }

    markJobRunning(dir);
    // Held only to settle which runner owns this job; from here the `running`
    // record is what says so, and the duplicate-job guard reads it. Held for the
    // whole deployment, it would make a second deploy or delivery wait until the
    // gateway gave up, and the operator would be told the gateway failed rather
    // than that this site is already deploying.
    releaseLock();

    // The public half is read rather than stat'ed: what decides is whether this
    // account owns a key of the shape this addon generated, which is the same
    // question the panel's key block answers.
    const hasDeployKey = readPublicKey(paths, site.user) !== "";
    const useKey = hasDeployKey ? keyPathFor(paths, site.user) : undefined;
    const target = deployPath(paths, site.user, domain, config.directory);
    const root = siteRoot(paths, site.user, domain);
    if (!isDirectory(root)) failJob(dir, `the site directory ${root} does not exist`);
    const room = options.siteRoom ?? siteRoom;
    const failWrite = (message: string) => failJob(dir, failureOf(message, site.user, room));

    logLine(`deploying ${config.remote} (${config.branch}) into ${target} as ${site.user}`);

    if (config.directory && !isDirectory(target)) {
      setStep(dir, "creating the target directory");
      if (!await streamAsSiteUser(paths, site.user, "mkdir", ["-p", target])) {
        failWrite(`could not create ${target}`);
      }
    }

    if (storesRepository(site)) {
      setStep(dir, "preparing the repository");
      const store = storePath(paths, site.user, domain, config.directory);
      if (!await streamAsSiteUser(paths, site.user, "env", storeRepositoryArgs(target, store))) {
        failWrite(`the repository could not be kept outside ${target}, where visitors could read it`);
      }
    } else if (!present(join(target, ".git"))) {
      setStep(dir, "preparing the repository");
      if (!await streamAsSiteUser(paths, site.user, "git", ["-C", target, "init", "-q"])) {
        failWrite(`git init failed in ${target}`);
      }
    }

    setStep(dir, "pointing the repository at the remote");
    // set-url on an existing origin, add when there is none: either way the
    // remote is whatever the saved configuration says, not what a previous
    // deployment left behind.
    const existingRemote = runAsSiteUser(paths, site.user, "git", ["-C", target, "remote"]);
    const hasOrigin = existingRemote.ok && existingRemote.stdout.split("\n").some((line) => line.trim() === "origin");
    const pointed = await streamAsSiteUser(paths, site.user, "git",
      ["-C", target, "remote", hasOrigin ? "set-url" : "add", "origin", config.remote]);
    if (!pointed) failWrite("could not set the repository's remote");

    setStep(dir, `fetching ${config.branch}`);
    if (!await streamAsSiteUser(paths, site.user, "git",
      ["-C", target, "fetch", "--prune", "--no-tags", "origin", config.branch], { keyPath: useKey })) {
      const failed = `could not fetch ${config.branch} from the remote`;
      const why = failureOf(failed, site.user, room);
      // Git leaves the part it got behind, which would keep a full site full. Otherwise nothing
      // is deleted: a commit nothing points to is one somebody may still want back.
      if (why !== failed) runAsSiteUser(paths, site.user, "git", ["-C", target, "prune"]);
      failJob(dir, why === failed ? `${failed}; check the URL, the branch and the deploy key` : why);
    }

    setStep(dir, "updating the working tree");
    // A checkout that runs out of room leaves the site half old and half new.
    if (room(site.user) !== null) {
      const shortage = roomShortage(site.user, checkoutGrowth(paths, site.user, target), room);
      if (shortage) failJob(dir, `${shortage}; the site's files were not changed`);
    }
    if (!await streamAsSiteUser(paths, site.user, "git", ["-C", target, "reset", "--hard", "FETCH_HEAD"])) {
      failWrite("could not move the working tree onto the fetched commit");
    }
    if (!await streamAsSiteUser(paths, site.user, "git",
      ["-C", target, "submodule", "update", "--init", "--recursive"], { keyPath: useKey })) {
      logLine("submodules could not be updated; the rest of the deployment continued");
    }

    const commit = await readCommit(paths, site.user, target);
    if (commit) logLine(`now at ${commit.shortHash} ${commit.subject}`);

    let postDeployRan = false;
    if (config.postDeploy) {
      setStep(dir, "running the post-deploy command");
      logLine(`$ ${config.postDeploy}`);
      // A login shell loads the site's configured PATH, which is where user
      // installs such as Bun, Composer or custom toolchains are normally
      // exposed. The profile can change directory, so the command enters its own
      // again, and nothing in it runs when either cd fails.
      const postDeployScript = `cd -- ${shellQuote(target)} || exit; ${config.postDeploy}`;
      if (!await streamAsSiteUser(paths, site.user, "bash",
        ["-c", 'cd -- "$1" || exit; exec bash -lc "$2"', "bash", target, postDeployScript])) {
        failWrite("the post-deploy command failed; the files are deployed and the command did not finish");
      }
      postDeployRan = true;
    }

    const result: GitDeployResult = {
      branch: config.branch,
      directory: config.directory,
      commit,
      postDeploy: config.postDeploy,
      postDeployRan,
    };
    writeJobResult(dir, result);
    setStep(dir, "deployed");
    logLine("deployment finished");
    markJobDone(dir);
  } catch (error) {
    // An error no step expected still ends the job, rather than leaving it
    // running until the repair pass gives up on it.
    if (!(error instanceof JobFailure)) recordJobFailure("git", dir, errorMessage(error), { finishedAt: true });
    throw error;
  } finally {
    transcript.stop();
  }
}

function cmdJobs(paths: GitActionPaths): void {
  emitOk(paths, { jobs: jobViews(paths.jobsDir, jobJson) });
}

/**
 * Job upkeep, and the records of sites CloudPanel no longer has: a domain
 * created again must not inherit the old repository, command and webhook URL.
 */
async function cmdPrune(paths: GitActionPaths): Promise<void> {
  const forgotten = deletedSites(paths.panelDb, configuredDomains(paths));
  for (const domain of forgotten) rmSync(configPath(paths, domain), { force: true });
  const { removed, stuck } = pruneJobs({
    addon: "git",
    jobsDir: paths.jobsDir,
    retentionDays: JOB_RETENTION_DAYS,
    stuckMessage: "the deployment stopped without recording a result",
    warnStuck: true,
  });
  await storeRepositories(paths);
  emitOk(paths, { removed, stuck, forgotten });
}

/* ---------------------------------------------------------------- dispatch */

const GIT_WRITE_VERBS = new Set<GitVerb>([
  "configure", "forget", "keygen", "webhook-enable", "webhook-disable", "deploy",
]);

interface GitAccessContext {
  readOnly: boolean;
  owned: "all" | Set<string>;
}

function authorizeGitAction(
  action: ParsedGitAction,
  paths: GitActionPaths,
  options: GitActionOptions,
): GitAccessContext {
  const { readOnly, owned } = authorizeDelegatedAction({
    addon: "git",
    asUser: action.asUser,
    previewUser: action.previewUser,
    accessLevel: action.accessLevel,
    writeRequired: GIT_WRITE_VERBS.has(action.verb),
    panelDb: paths.panelDb,
    accessFile: paths.accessFile,
    accessRootUid: options.accessRootUid,
    domain: action.domain || undefined,
    jobDomain: action.verb === "job" || action.verb === "watch-job"
      ? () => jobGet(requireJobDir(paths.jobsDir, action.job), "domain")
      : undefined,
    previewJobDenied: `${action.previewUser} does not have access to that deployment`,
  });
  return { readOnly, owned };
}

async function dispatch(
  action: ParsedGitAction, paths: GitActionPaths, options: GitActionOptions,
  lockSite: (domain: string) => Promise<void>, releaseLock: () => void,
  access: GitAccessContext,
): Promise<void> {
  switch (action.verb) {
    case "sites": await cmdSites(paths); return;
    case "domains": cmdDomains(paths, access.owned); return;
    case "status": await cmdStatus(paths, action.domain, access.readOnly); return;
    case "configure": await cmdConfigure(paths, action.domain, options); return;
    case "forget": cmdForget(paths, action.domain); return;
    case "keygen": cmdKeygen(paths, action.domain, action.replace); return;
    case "webhook-enable": cmdWebhook(paths, action.domain, true, action.replace); return;
    case "webhook-disable": cmdWebhook(paths, action.domain, false, false); return;
    case "hook": await cmdHook(paths, action.domain, options, lockSite, releaseLock); return;
    case "deploy": cmdDeploy(paths, action.domain, releaseLock); return;
    case "run": await cmdRun(paths, action.job, options, releaseLock); return;
    case "job": emitJob(paths.jobsDir, action.job, jobJson, (data) => emitCleanJob(paths, data)); return;
    case "jobs": cmdJobs(paths); return;
    case "watch-job": await watchJob(paths.jobsDir, action.job, jobJson, (data) => emitCleanJob(paths, data)); return;
    case "prune": await cmdPrune(paths); return;
  }
}

export async function runGitAction(argv: string[], options?: GitActionOptions): Promise<number> {
  const emitReply = options?.emitReply !== false;
  const opts = options ?? {};
  try {
    requireRoot("git", opts.rootUid);
    const paths = pathsFor(opts);
    const action = parseAction(argv, paths, opts);
    ensureState(paths);
    mkdirSync(paths.lockDir, { recursive: true, mode: 0o700 });
    const access = authorizeGitAction(action, paths, opts);

    let lock: FileLockHandle | null = null;
    const releaseLock = () => {
      lock?.release();
      lock = null;
    };
    // A deployment and the record it reads must not overlap for one site.
    const lockSite = async (domain: string) => {
      lock = await acquireFileLock(siteLockPath(paths, domain), 30, `another deployment is already running for ${domain}`);
    };
    try {
      const locked = action.verb === "deploy" ? action.domain
        : action.verb === "run" ? jobGet(jobDir(paths.jobsDir, action.job), "domain")
        : "";
      if (locked) await lockSite(locked);
      await dispatch(action, paths, opts, lockSite, releaseLock, access);
      return 0;
    } finally {
      releaseLock();
    }
  } catch (error) {
    if (error instanceof JobFailure) return 1;
    return reportActionFailure("git", error, emitReply);
  }
}
