/**
 * Step-up: switching a protection off from the panel needs a fresh second
 * factor from the session that asks, which then holds for that session for
 * five minutes. A factor or an administrator the addons first saw less than a
 * day ago does not count, so a stolen session cannot enrol its own.
 * See docs/decisions/security.md#step-up.
 */
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, type Stats } from "node:fs";
import { dirname } from "node:path";
import { failAction } from "../lib/action";
import type { ActionNeeded } from "../lib/addon-definition";
import { writeFileAtomic } from "../lib/atomic-write";
import { errorMessage } from "../lib/errors";
import { withFileLock, withFileLockSync } from "../lib/file-lock";
import { DEFAULT_STEP_UP_WORDING, type StepUpWording } from "../lib/root-locks";
import { SESSION_SIGNED_IN_ENV } from "../lib/gateway-protocol";
import { openPanelDatabase, panelTime } from "../lib/panel-db";
import { compareSemver } from "../lib/semver";
import { addonStateDir, LOCK_DIR, PANEL_DB, STATE_DIR } from "../lib/paths";
import {
  checkProof, clearFactorState, DEFAULT_FACTOR_STORAGE, migrateLegacyFactorState, openChallenge, stepUpHold, withFactorState, type FactorStorage,
} from "../addons/security-keys/second-factor";
import { isTrustedDirectory, isTrustedFile, OWNER_ONLY } from "../lib/trusted-file";
import { accountPasskeys, type Passkey } from "../addons/security-keys/sign-ins";
import { migrateRootGrants } from "../addons/terminal/root-access";
import { stdio } from "../lib/stdio";

export const STEP_UP_TTL_MS = 5 * 60_000;
/** How long a factor or an administrator must have been seen before it counts. */
export const NEW_FACTOR_MS = 24 * 3600_000;

export interface StepUpPaths {
  panelDb: string;
  /** When the addons first saw each administrator and each of its factors; root's alone. */
  ledger: string;
  lock: string;
  /** Security Keys' state directory. */
  securityKeys: string;
  factors: FactorStorage;
  /** Who must own the ledger, the factor state and Security Keys' state; root, except in tests. */
  rootUid: number;
}

export const DEFAULT_STEP_UP_PATHS: StepUpPaths = {
  panelDb: PANEL_DB, ledger: `${STATE_DIR}/step-up/factors.json`, lock: `${LOCK_DIR}/step-up.lock`,
  securityKeys: addonStateDir("security-keys"), factors: DEFAULT_FACTOR_STORAGE, rootUid: 0,
};

/** First-seen times in Unix milliseconds; 0 is trusted, by the first seed or by root. */
interface Seen {
  id: number;
  since: number;
  totp: { digest: string; since: number } | null;
  /** By passkeyPin: the same credential id under another public key is a new passkey. */
  keys: Record<string, number>;
}
type Ledger = Record<string, Seen>;
const LEDGER_VERSION = 2;
/** The first tag with step-up; 2.2.0-rc.1 and rc.2 shipped without it. */
const STEP_UP_SINCE = "2.2.0-rc.3";

/** The ledger or a directory above it is not root's alone, or it does not parse; nothing counts until root acts. */
export class UntrustedLedger extends Error {
  constructor(message: string, readonly parent = false) { super(message); }
}

/** No ledger, or one of another version: nothing counts until root rebuilds it. */
export class MissingLedger extends Error {
  constructor() { super("This server has no record of administrators' 2FA"); }
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const totpDigest = (secret: string) => createHash("sha256").update(`clp-addons step-up\0${secret}`).digest("hex");
const time = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";

function validSeen(value: unknown): value is Seen {
  const seen = value as Seen;
  const instant = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  return !!seen && typeof seen === "object" && Number.isSafeInteger(seen.id) && instant(seen.since)
    && (seen.totp === null || (!!seen.totp && typeof seen.totp.digest === "string" && /^[0-9a-f]{64}$/.test(seen.totp.digest) && instant(seen.totp.since)))
    && !!seen.keys && typeof seen.keys === "object" && !Array.isArray(seen.keys) && Object.values(seen.keys).every(instant);
}

/**
 * Null when the file or its directory is missing, "other" for another
 * version's ledger. Checked and read through one descriptor.
 */
function readLedger(paths: StepUpPaths): Ledger | "other" | null {
  const dir = dirname(paths.ledger);
  let info: Stats;
  try {
    if (!isTrustedDirectory(lstatSync(dirname(dir)), paths.rootUid)) throw new UntrustedLedger(`${dirname(dir)} is not a directory only root can write`, true);
    info = lstatSync(dir);
  } catch (error) {
    if (errno(error) === "ENOENT") return null;
    throw error;
  }
  if (!isTrustedDirectory(info, paths.rootUid, OWNER_ONLY)) throw new UntrustedLedger(`${dir} is not root's alone`);
  let fd: number;
  try {
    fd = openSync(paths.ledger, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errno(error) === "ENOENT") return null;
    if (errno(error) === "ELOOP") throw new UntrustedLedger(`${paths.ledger} is not a trusted regular file`);
    throw error;
  }
  try {
    if (!isTrustedFile(fstatSync(fd), paths.rootUid, OWNER_ONLY)) throw new UntrustedLedger(`${paths.ledger} is not a trusted regular file`);
    let stored: { version?: unknown; accounts?: unknown } | null;
    try { stored = JSON.parse(readFileSync(fd, "utf8")); } catch { throw new UntrustedLedger(`${paths.ledger} is not valid JSON`); }
    if (stored?.version !== LEDGER_VERSION) return "other";
    const accounts = stored.accounts;
    if (!accounts || typeof accounts !== "object" || Array.isArray(accounts) || !Object.values(accounts).every(validSeen)) {
      throw new UntrustedLedger(`${paths.ledger} is not a step-up ledger`);
    }
    return accounts as Ledger;
  } finally {
    closeSync(fd);
  }
}

/** Written with every ledger, so a ledger removed later is never seeded as trusted again. */
const seededMarker = (paths: StepUpPaths) => `${dirname(paths.ledger)}/seeded`;

function seededBefore(paths: StepUpPaths): boolean {
  try {
    lstatSync(seededMarker(paths));
    return true;
  } catch (error) {
    if (errno(error) === "ENOENT") return false;
    throw error;
  }
}

function writeLedger(paths: StepUpPaths, ledger: Ledger): void {
  const dir = dirname(paths.ledger);
  if (mkdirSync(dir, { recursive: true })) chmodSync(dir, 0o700);
  if (!seededBefore(paths)) writeFileAtomic(seededMarker(paths), "", { mode: 0o600 });
  writeFileAtomic(paths.ledger, `${JSON.stringify({ version: LEDGER_VERSION, accounts: ledger }, null, 2)}\n`, { mode: 0o600 });
}

interface Admin { user: string; id: number; created: number | null; totp: string | null; keys: Passkey[] }

/** Active administrators and the factors they have now; passkeys whether or not Security Keys is on. */
function admins(paths: StepUpPaths): Admin[] {
  const db = openPanelDatabase(paths.panelDb, true);
  let rows: { id: number; user_name: string; created_at: unknown; mfa: unknown; mfa_secret: unknown }[];
  try {
    const created = db.query<{ name: string }, []>("PRAGMA table_info(user)").all().some((column) => column.name === "created_at") ? "created_at" : "NULL AS created_at";
    rows = db.query<typeof rows[number], []>(`SELECT id, user_name, ${created}, mfa, mfa_secret FROM user WHERE role = 'ROLE_ADMIN' AND status = 1`).all();
  } finally {
    db.close();
  }
  return rows.map((row) => ({
    user: String(row.user_name),
    id: Number(row.id),
    created: panelTime(row.created_at) || null,
    totp: Number(row.mfa) === 1 && typeof row.mfa_secret === "string" && row.mfa_secret ? totpDigest(row.mfa_secret) : null,
    keys: accountPasskeys(paths.securityKeys, String(row.user_name), Number(row.id), paths.rootUid),
  }));
}

/**
 * How a look treats the ledger: `look` refuses a missing one or one of
 * another version; `seed` records a missing one with everything trusted,
 * unless a ledger was written before; `reset` records everything as new,
 * replacing a ledger or directory root does not own alone.
 */
type LedgerMode = "look" | "seed" | "reset";

function storedLedger(paths: StepUpPaths, mode: LedgerMode): Ledger | null {
  try {
    const stored = readLedger(paths);
    if (mode === "reset") return null;
    if (stored === "other" || (stored === null && (mode === "look" || seededBefore(paths)))) throw new MissingLedger();
    return stored;
  } catch (error) {
    if (mode !== "reset" || !(error instanceof UntrustedLedger) || error.parent) throw error;
    rmSync(dirname(paths.ledger), { recursive: true, force: true });
    return null;
  }
}

const LOCK_WAIT_S = 15;
const LOCK_BUSY = "another step-up change is still running";

/**
 * Records what is new since the last look, under the ledger's lock; `edit`
 * may change the result before it is written. A name whose `user.id`
 * changed, an administrator demoted or deactivated, and a factor removed are
 * forgotten, so they count as new if they come back.
 */
function updateLedger(paths: StepUpPaths, now: number, mode: LedgerMode = "look", edit?: (ledger: Ledger) => void): Ledger {
  return withFileLockSync(paths.lock, LOCK_WAIT_S, LOCK_BUSY, ledgerUpdate(paths, now, mode, edit));
}

function ledgerUpdate(paths: StepUpPaths, now: number, mode: LedgerMode, edit?: (ledger: Ledger) => void): () => Ledger {
  const current = admins(paths);
  return () => {
    const stored = storedLedger(paths, mode);
    // A seed trusts what is there, except what was created in the last day, which keeps its own time.
    const first = (created: number | null = null) => stored !== null || mode !== "seed" ? now
      : created !== null && now - created < NEW_FACTOR_MS ? Math.min(created, now) : 0;
    const next: Ledger = {};
    for (const admin of current) {
      const known = stored?.[admin.user]?.id === admin.id ? stored[admin.user] : undefined;
      next[admin.user] = {
        id: admin.id,
        since: known?.since ?? first(admin.created),
        totp: admin.totp === null ? null : { digest: admin.totp, since: known?.totp?.digest === admin.totp ? known.totp.since : first() },
        keys: Object.fromEntries(admin.keys.map((key) => [key.pin, known?.keys[key.pin] ?? first(key.createdAt)])),
      };
    }
    edit?.(next);
    if (stored === null || JSON.stringify(next) !== JSON.stringify(stored)) writeLedger(paths, next);
    return next;
  };
}

/** Whether install or update from `from` (null on a new box) may seed a missing ledger as trusted. */
export function seedsTrusted(from: string | null): boolean {
  return from === null || compareSemver(from, STEP_UP_SINCE) < 0;
}

/**
 * Install and update from `from`: the root terminal's state and grants from
 * 2.1 carried over, and the ledger seeded with today's factors as trusted
 * when there is none and none was before, on a new box or one from before
 * step-up. Failures are said, never fatal. Returns what puts 2.1's grants back,
 * for an update that fails.
 */
export function prepareStepUp(warn: (line: string) => void, from: string | null): (() => void) | null {
  let undo: (() => void) | null = null;
  const steps: [string, () => void][] = [
    ["carry over the root terminal's verification state", () => migrateLegacyFactorState()],
    ["carry over the root terminal's grants", () => { undo = migrateRootGrants(warn); }],
    ["record administrators' 2FA", () => seedsTrusted(from) ? seedLedger() : updateLedger(DEFAULT_STEP_UP_PATHS, Date.now())],
  ];
  for (const [what, step] of steps) {
    try {
      step();
    } catch (error) {
      warn(error instanceof MissingLedger ? ledgerProblem(error, null) : `step-up could not ${what}: ${errorMessage(error)}`);
    }
  }
  return undo;
}

/** The first seed: a missing ledger is recorded with every current factor trusted, unless one was written before. */
export function seedLedger(paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): void {
  updateLedger(paths, now, "seed");
}

/** Repair's look, so a new factor's day starts soon after it appears; a missing ledger is left to Setup. */
export function observeFactors(warn: (line: string) => void, paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): void {
  try {
    updateLedger(paths, now);
  } catch (error) {
    if (!(error instanceof MissingLedger)) warn(`step-up could not record administrators' 2FA: ${errorMessage(error)}`);
  }
}

interface Standing {
  record: Seen | undefined;
  totp: "none" | "trusted" | "new";
  /** The passkeys that count now. */
  keys: string[];
  /** Whether the account has any second factor at all, trusted or not. */
  any: boolean;
  /** It has none but passkeys, which count only while Security Keys is enabled. */
  keysOff: boolean;
  /** When its first factor counts, while none does. */
  until: number;
}

function standing(ledger: Ledger, user: string, paths: StepUpPaths, now: number): Standing {
  const record = Object.hasOwn(ledger, user) ? ledger[user] : undefined;
  if (!record) return { record, totp: "none", keys: [], any: false, keysOff: false, until: 0 };
  const keysOn = existsSync(paths.factors.securityKeys);
  const old = (since: number) => now - since >= NEW_FACTOR_MS && now - record.since >= NEW_FACTOR_MS;
  const keySince = keysOn ? Object.values(record.keys) : [];
  const sinces = [...record.totp ? [record.totp.since] : [], ...keySince];
  return {
    record,
    totp: record.totp === null ? "none" : old(record.totp.since) ? "trusted" : "new",
    keys: keysOn ? Object.entries(record.keys).filter(([, since]) => old(since)).map(([key]) => key) : [],
    any: sinces.length > 0,
    keysOff: sinces.length === 0 && Object.keys(record.keys).length > 0,
    until: Math.max(record.since, Math.min(...sinces)) + NEW_FACTOR_MS,
  };
}

/** The factors that count now: the digest of the code's secret and each passkey's pin. */
const countingFactors = (found: Standing) => [...found.totp === "trusted" ? [found.record!.totp!.digest] : [], ...found.keys];

/** Why this account cannot confirm a step-up now, or null when it can. `rootCommand` does the change from a shell. */
function problemOf(
  user: string,
  found: Standing,
  rootCommand: string | null,
  now: number,
  wording: StepUpWording = DEFAULT_STEP_UP_WORDING,
): string | null {
  if (!found.record) {
    return wording === DEFAULT_STEP_UP_WORDING
      ? "Only an active administrator can switch protections off."
      : `Only an active administrator can confirm ${wording.action}.`;
  }
  if (!found.any) {
    const fix = found.keysOff
      ? `${user}'s passkeys count only while Security Keys is enabled. Enable Security Keys or set up a 2FA code in Account → Security`
      : `${user} has none. Turn it on in Account → Security`;
    return `${wording.subject} needs 2FA, and ${fix}, or run as root: ${rootCommand ?? "the same change from a shell"}`;
  }
  if (found.totp === "trusted" || found.keys.length) return null;
  const why = now - found.record.since < NEW_FACTOR_MS
    ? `${user} became an administrator less than 24 hours ago`
    : `${user}'s 2FA changed less than 24 hours ago`;
  return `${why}, so it cannot confirm ${wording.action} until ${time(found.until)}. If that was you, root can run: clp-addons step-up trust ${user}`;
}

/** Why nothing counts, what root runs to fix it, and the change from a shell when there is one. */
function ledgerProblem(
  error: UntrustedLedger | MissingLedger,
  rootCommand: string | null,
  wording: StepUpWording = DEFAULT_STEP_UP_WORDING,
): string {
  const fix = error instanceof UntrustedLedger && error.parent
    ? "Root can chown it root:root and chmod go-w it"
    : "Root can run clp-addons step-up reset, which records every administrator's current 2FA as new, then clp-addons step-up trust <user> for each it vouches for";
  return `${error.message}, so ${wording.ledgerRefusal}. ${fix}${rootCommand ? `, or run: ${rootCommand}` : ""}`;
}

const ledgerError = (error: unknown): error is UntrustedLedger | MissingLedger => error instanceof UntrustedLedger || error instanceof MissingLedger;

/** The sign-in stamp the gateway passed in SESSION_SIGNED_IN_ENV. */
export function sessionSignedIn(env: Record<string, string | undefined>): number | null {
  const at = Number(env[SESSION_SIGNED_IN_ENV] || NaN);
  return Number.isSafeInteger(at) && at > 0 ? at : null;
}

/** What step-up holds for: the panel session and the sign-in on it, so signing in again ends it. */
const holdKey = (binding: string, signedIn: number | null) => `${binding}:${signedIn ?? ""}`;

export interface StepUpRefusal { error: string; data?: { stepUp: true } }

/**
 * The gateway's check before a request that weakens a protection or raises
 * delegated access: null while this session's step-up holds, otherwise the
 * refusal, which asks for the prompt only when the account has a factor that
 * counts. A step-up stops holding once root resets the ledger, or the factor
 * it was passed with is gone.
 */
export function stepUpRefusal(user: string, session: Pick<StepUpSession, "binding" | "signedIn">, rootCommand: string,
  paths = DEFAULT_STEP_UP_PATHS, now = Date.now(), wording: StepUpWording = DEFAULT_STEP_UP_WORDING): StepUpRefusal | null {
  try {
    return judge(updateLedger(paths, now), user, session, rootCommand, paths, now, wording);
  } catch (error) {
    return unchecked(error, rootCommand, wording);
  }
}

/** `stepUpRefusal` for the gateway, whose other requests go on while this one waits for the ledger's lock. */
export async function stepUpRefusalAsync(user: string, session: Pick<StepUpSession, "binding" | "signedIn">, rootCommand: string,
  paths = DEFAULT_STEP_UP_PATHS, now = Date.now(), wording: StepUpWording = DEFAULT_STEP_UP_WORDING): Promise<StepUpRefusal | null> {
  try {
    const ledger = await withFileLock(paths.lock, LOCK_WAIT_S, LOCK_BUSY, async () => ledgerUpdate(paths, now, "look")());
    return judge(ledger, user, session, rootCommand, paths, now, wording);
  } catch (error) {
    return unchecked(error, rootCommand, wording);
  }
}

function judge(ledger: Ledger, user: string, session: Pick<StepUpSession, "binding" | "signedIn">, rootCommand: string,
  paths: StepUpPaths, now: number, wording: StepUpWording): StepUpRefusal | null {
  const found = standing(ledger, user, paths, now);
  const held = stepUpHold(user, holdKey(session.binding, session.signedIn), paths.rootUid, now, paths.factors);
  if (held && found.record?.id === held.id && countingFactors(found).includes(held.factor)) return null;
  const problem = problemOf(user, found, rootCommand, now, wording);
  return problem ? { error: problem } : { error: wording.prompt, data: { stepUp: true } };
}

function unchecked(error: unknown, rootCommand: string, wording: StepUpWording): StepUpRefusal {
  if (ledgerError(error)) return { error: ledgerProblem(error, rootCommand, wording) };
  return { error: `Your 2FA could not be checked: ${errorMessage(error)}` };
}

/** What the gateway says of the panel session behind an own-account request. */
export interface StepUpSession {
  binding: string;
  /** CloudPanel's sign-in stamp on the session, in Unix seconds, if it has one. */
  signedIn: number | null;
  /** When the gateway first saw this sign-in. */
  seen: number | null;
}

/** The prompt (`options`) and its answer (`verify`), as root, for the caller's own account. */
export function stepUpAuth(verb: "options" | "verify", user: string, session: StepUpSession, input: Record<string, unknown>,
  paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): unknown {
  const { binding, seen } = session;
  if (!/^[a-f0-9]{64}$/.test(binding)) failAction("A verified panel session is required.");
  // A prompt answers only in the sign-in that opened it, as the hold does.
  const signIn = holdKey(binding, session.signedIn);
  let found: Standing;
  try {
    found = standing(updateLedger(paths, now), user, paths, now);
  } catch (error) {
    if (ledgerError(error)) failAction(ledgerProblem(error, null));
    throw error;
  }
  const problem = problemOf(user, found, null, now);
  if (problem) failAction(problem);
  return withFactorState(user, paths.rootUid, now, paths.factors, (state, save) => {
    if (verb === "options") {
      const challenge = openChallenge(state, signIn, "step-up", now);
      save();
      const offered = found.keys.length ? accountPasskeys(paths.securityKeys, user, found.record!.id, paths.rootUid).filter((key) => found.keys.includes(key.pin)) : [];
      return { challenge, keys: offered.map((key) => key.id), code: found.totp === "trusted" };
    }
    const method = checkProof(state, save, {
      user, binding: signIn, purpose: "step-up", input, seen, panelDb: paths.panelDb, securityKeys: paths.securityKeys, uid: paths.rootUid,
      keys: () => found.keys, what: "step-up verification",
      acceptSecret: (secret) => {
        if (found.totp !== "trusted" || totpDigest(secret) !== found.record!.totp?.digest) {
          failAction(`${user}'s 2FA changed less than 24 hours ago, so it cannot confirm this yet. If that was you, root can run: clp-addons step-up trust ${user}`);
        }
      },
    }, now);
    const until = now + STEP_UP_TTL_MS;
    const factor = typeof input.code === "string" ? found.record!.totp!.digest
      : accountPasskeys(paths.securityKeys, user, found.record!.id, paths.rootUid).find((key) => key.id === input.id && found.keys.includes(key.pin))!.pin;
    state.held![signIn] = { expires: until, id: found.record!.id, factor };
    save();
    stdio.err(`[step-up] ${user} confirmed with ${method}\n`);
    return { until };
  });
}

/** Shell quoting for a command the refusal tells root to run. */
function shellWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The command that makes the same change from a root shell, which no lock or step-up holds. */
export function rootCommandFor(addon: string, verb: string, args: readonly string[], input: string | undefined): string {
  if (addon === "manager" && verb === "disable") {
    const at = args.findIndex((arg) => arg === "--addon" || arg.startsWith("--addon="));
    const name = at < 0 ? "" : args[at]!.startsWith("--addon=") ? args[at]!.slice("--addon=".length) : args[at + 1] ?? "";
    return `clp-addons disable ${shellWord(name)}`;
  }
  const command = ["clp-addons", "action", addon, verb, ...args].map(shellWord).join(" ");
  return input === undefined ? command : `printf '%s' ${shellWord(input)} | ${command}`;
}

/** A Setup notice about one administrator's account, which that administrator reads in their own words. */
export interface StepUpNotice extends ActionNeeded {
  account?: string;
  /** The same notice as the account's own administrator reads it. */
  own?: ActionNeeded;
}

const WHAT_2FA_CONFIRMS = "switching a protection off or raising delegated access";

/**
 * Setup's notice to every administrator while an account or its 2FA is under
 * a day old, so the owner sees a change they did not make, or while nothing
 * counts until root acts.
 */
export function stepUpNotices(paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): StepUpNotice[] {
  let ledger: Ledger;
  try {
    ledger = updateLedger(paths, now);
  } catch (error) {
    if (!ledgerError(error)) throw error;
    const fix = error instanceof UntrustedLedger && error.parent
      ? "In a root shell, chown it root:root and chmod go-w it"
      : "In a root shell, run clp-addons step-up reset, which counts every administrator's current 2FA as new. To skip the 24-hour wait for one, check its 2FA with clp-addons step-up, then run clp-addons step-up trust <user>";
    return [{ title: "Turning protections off is blocked", reason: `${error.message}, so the panel cannot confirm ${WHAT_2FA_CONFIRMS}. ${fix}.` }];
  }
  const recent = (since: number) => since > 0 && now - since < NEW_FACTOR_MS;
  const users = { href: "/admin/users", label: "Open Users" };
  const security = { href: "/security", label: "Open Account → Security" };
  return Object.entries(ledger).flatMap(([user, seen]): StepUpNotice[] => {
    if (recent(seen.since)) {
      const from = time(seen.since + NEW_FACTOR_MS);
      return [{
        account: user,
        title: `New admin ${user}`,
        reason: `Its 2FA cannot confirm ${WHAT_2FA_CONFIRMS} until ${from}. If you know this account, root can check its 2FA with clp-addons step-up and make it count now with clp-addons step-up trust ${user}; if not, remove it.`,
        ...users,
        own: {
          title: `Your 2FA counts from ${from}`,
          reason: `Your account became an administrator less than a day ago, so until then your 2FA cannot confirm ${WHAT_2FA_CONFIRMS}. Root can check your 2FA with clp-addons step-up and make it count now with clp-addons step-up trust ${user}.`,
        },
      }];
    }
    const changed = [seen.totp?.since ?? 0, ...Object.values(seen.keys)].filter(recent);
    if (!changed.length) return [];
    const at = Math.max(...changed);
    const from = time(at + NEW_FACTOR_MS);
    const keysOn = existsSync(paths.factors.securityKeys);
    const older = (seen.totp !== null && !recent(seen.totp.since)) || (keysOn && Object.values(seen.keys).some((since) => !recent(since)));
    return [{
      account: user,
      title: `2FA changed for ${user}`,
      reason: `The new 2FA cannot confirm ${WHAT_2FA_CONFIRMS} until ${from}. If ${user} added it, root can check it with clp-addons step-up and make it count now with clp-addons step-up trust ${user}; if not, remove the account or its 2FA.`,
      ...users,
      own: {
        title: "New 2FA was added to your account",
        reason: older
          ? `If that was you, ignore this: it goes away at ${from}, when the new 2FA can confirm ${WHAT_2FA_CONFIRMS}. Until then your older 2FA does. If it was not you, remove it in Account → Security.`
          : `If that was you, wait: this goes away at ${from}, when the new 2FA can confirm ${WHAT_2FA_CONFIRMS}. To use it now, root can check it with clp-addons step-up and make it count with clp-addons step-up trust ${user}. If it was not you, remove it in Account → Security.`,
        ...security,
      },
    }];
  });
}

/** Setup's notice to an administrator with no 2FA that counts: none at all, or only passkeys while Security Keys is off. */
export function personalStepUpNotice(user: string, paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): ActionNeeded | null {
  const found = standing(updateLedger(paths, now), user, paths, now);
  if (!found.record || found.any) return null;
  if (found.keysOff) {
    return {
      title: "Enable Security Keys or set up a 2FA code",
      reason: `Your 2FA code or a passkey confirms ${WHAT_2FA_CONFIRMS}, and your passkeys count only while Security Keys is enabled. A 2FA code you add now counts after 24 hours.`,
      href: "/addons/#addon-security-keys",
      label: "Open Addons",
    };
  }
  return {
    title: "Set up 2FA",
    reason: `Your 2FA code or a passkey confirms ${WHAT_2FA_CONFIRMS}, and your account has neither. 2FA you add counts after 24 hours.`,
    href: "/security",
    label: "Open Account → Security",
  };
}

/** A passkey as root knows it: its name and when it was registered. */
function passkeyLabel(key: Passkey | undefined): string {
  return `passkey ${JSON.stringify(key?.name ?? "unknown")}${key?.createdAt != null ? `, created ${time(key.createdAt)}` : ""}`;
}

/** `clp-addons step-up`: each administrator's factors, when each was first seen, and when new ones count. */
export function stepUpListing(paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): string[] {
  let ledger: Ledger;
  try {
    ledger = updateLedger(paths, now);
  } catch (error) {
    if (error instanceof MissingLedger) return [ledgerProblem(error, null)];
    throw error;
  }
  const keysOn = existsSync(paths.factors.securityKeys);
  const when = (since: number) => since === 0 || now - since >= NEW_FACTOR_MS ? "counts" : `counts from ${time(since + NEW_FACTOR_MS)}`;
  const seenAt = (since: number) => since > 0 ? `, first seen ${time(since)}` : "";
  const lines = Object.entries(ledger).flatMap(([user, seen]) => {
    const named = new Map(accountPasskeys(paths.securityKeys, user, seen.id, paths.rootUid).map((key) => [key.pin, key]));
    const factors = [
      ...seen.totp ? [`2FA code${seenAt(seen.totp.since)}: ${when(seen.totp.since)}`] : [],
      ...Object.entries(seen.keys).map(([pin, since]) =>
        `${passkeyLabel(named.get(pin))}${seenAt(since)}: ${when(since)}${keysOn ? "" : " once Security Keys is enabled"}`),
    ];
    const account = seen.since > 0 && now - seen.since < NEW_FACTOR_MS ? ` (new admin${seenAt(seen.since)}, ${when(seen.since)})` : "";
    return factors.length ? [`${user}${account}:`, ...factors.map((line) => `  ${line}`)] : [`${user}${account}: no 2FA`];
  });
  return lines.length ? lines : ["No active administrator."];
}

/**
 * `clp-addons step-up trust <user>`: the account and its current factors
 * count now, and its guess budget starts afresh. Returns the factors trusted.
 */
export function trustStepUp(user: string, paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): string[] {
  let trusted: Seen;
  try {
    updateLedger(paths, now, "look", (ledger) => {
      const seen = Object.hasOwn(ledger, user) ? ledger[user] : undefined;
      if (!seen) failAction(`${user} is not an active administrator`);
      seen.since = 0;
      if (seen.totp) seen.totp.since = 0;
      for (const key of Object.keys(seen.keys)) seen.keys[key] = 0;
      trusted = seen;
    });
  } catch (error) {
    if (error instanceof MissingLedger) failAction(`${error.message}: run clp-addons step-up reset first`);
    throw error;
  }
  clearFactorState(user, paths.factors);
  const named = new Map(accountPasskeys(paths.securityKeys, user, trusted!.id, paths.rootUid).map((key) => [key.pin, key]));
  return [...trusted!.totp ? ["2FA code"] : [], ...Object.keys(trusted!.keys).map((pin) => passkeyLabel(named.get(pin)))];
}

/**
 * `clp-addons step-up reset`: the ledger rebuilt with every administrator and
 * factor first seen now, so none counts for a day unless root trusts it.
 */
export function resetStepUp(paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): void {
  updateLedger(paths, now, "reset");
}
