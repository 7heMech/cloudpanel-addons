/**
 * Step-up: switching a protection off from the panel needs a fresh second
 * factor from the session that asks, which then holds for that session for
 * five minutes. A factor or an administrator the addons first saw less than a
 * day ago does not count, so a stolen session cannot enrol its own.
 * See docs/decisions/security.md#step-up.
 */
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, type Stats } from "node:fs";
import { dirname } from "node:path";
import { failAction } from "../lib/action";
import type { ActionNeeded } from "../lib/addon-definition";
import { writeFileAtomic } from "../lib/atomic-write";
import { errorMessage } from "../lib/errors";
import { withFileLockSync } from "../lib/file-lock";
import { STEP_UP_PROMPT } from "../lib/root-locks";
import { openPanelDatabase } from "../lib/panel-db";
import { addonStateDir, LOCK_DIR, PANEL_DB, STATE_DIR } from "../lib/paths";
import {
  checkProof, clearFactorState, DEFAULT_FACTOR_STORAGE, openChallenge, stepUpHolds, withFactorState, type FactorStorage,
} from "../addons/security-keys/second-factor";
import { isTrustedDirectory, isTrustedFile, OWNER_ONLY } from "../lib/trusted-file";
import { accountPasskeys } from "../addons/security-keys/sign-ins";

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

/** First-seen times in Unix milliseconds; 0 is trusted, seeded at upgrade or by root. */
interface Seen {
  id: number;
  since: number;
  totp: { digest: string; since: number } | null;
  keys: Record<string, number>;
}
type Ledger = Record<string, Seen>;

/** The ledger or its directory is not root's alone, or does not parse; nothing counts until root removes it. */
export class UntrustedLedger extends Error {}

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

/** Null only when the file or its directory is missing. Checked and read through one descriptor. */
function readLedger(paths: StepUpPaths): Ledger | null {
  const dir = dirname(paths.ledger);
  let info: Stats;
  try {
    if (!isTrustedDirectory(lstatSync(dirname(dir)), paths.rootUid)) throw new UntrustedLedger(`${dirname(dir)} is not a directory only root can write`);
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
    let stored: { accounts?: unknown } | null;
    try { stored = JSON.parse(readFileSync(fd, "utf8")); } catch { throw new UntrustedLedger(`${paths.ledger} is not valid JSON`); }
    const accounts = stored?.accounts;
    if (!accounts || typeof accounts !== "object" || Array.isArray(accounts) || !Object.values(accounts).every(validSeen)) {
      throw new UntrustedLedger(`${paths.ledger} is not a step-up ledger`);
    }
    return accounts as Ledger;
  } finally {
    closeSync(fd);
  }
}

function writeLedger(paths: StepUpPaths, ledger: Ledger): void {
  const dir = dirname(paths.ledger);
  if (mkdirSync(dir, { recursive: true })) chmodSync(dir, 0o700);
  writeFileAtomic(paths.ledger, `${JSON.stringify({ accounts: ledger }, null, 2)}\n`, { mode: 0o600 });
}

interface Admin { user: string; id: number; totp: string | null; keys: string[] }

/** Active administrators and the factors they have now; passkeys whether or not Security Keys is on. */
function admins(paths: StepUpPaths): Admin[] {
  const db = openPanelDatabase(paths.panelDb, true);
  let rows: { id: number; user_name: string; mfa: unknown; mfa_secret: unknown }[];
  try {
    rows = db.query<typeof rows[number], []>("SELECT id, user_name, mfa, mfa_secret FROM user WHERE role = 'ROLE_ADMIN' AND status = 1").all();
  } finally {
    db.close();
  }
  return rows.map((row) => ({
    user: String(row.user_name),
    id: Number(row.id),
    totp: Number(row.mfa) === 1 && typeof row.mfa_secret === "string" && row.mfa_secret ? totpDigest(row.mfa_secret) : null,
    keys: accountPasskeys(paths.securityKeys, String(row.user_name), Number(row.id), paths.rootUid).map((key) => key.id),
  }));
}

/**
 * Records what is new since the last look, under the ledger's lock; `edit`
 * may change the result before it is written. A missing ledger is seeded
 * with everything trusted: that is the first look after an upgrade or a
 * fresh install. A name whose `user.id` changed, an administrator demoted or
 * deactivated, and a factor removed are forgotten, so they count as new if
 * they come back.
 */
function updateLedger(paths: StepUpPaths, now: number, edit?: (ledger: Ledger) => void): Ledger {
  const current = admins(paths);
  return withFileLockSync(paths.lock, 15, "another step-up change is still running", () => {
    const stored = readLedger(paths);
    const first = stored === null ? 0 : now;
    const next: Ledger = {};
    for (const admin of current) {
      const known = stored?.[admin.user]?.id === admin.id ? stored[admin.user] : undefined;
      next[admin.user] = {
        id: admin.id,
        since: known?.since ?? first,
        totp: admin.totp === null ? null : { digest: admin.totp, since: known?.totp?.digest === admin.totp ? known.totp.since : first },
        keys: Object.fromEntries(admin.keys.map((key) => [key, known?.keys[key] ?? first])),
      };
    }
    edit?.(next);
    if (stored === null || JSON.stringify(next) !== JSON.stringify(stored)) writeLedger(paths, next);
    return next;
  });
}

/**
 * Run by install and update, which seed the ledger with today's factors as
 * trusted, and by repair, Setup and step-up itself, so a new factor's day
 * starts soon after it appears. A failure is said, never fatal.
 */
export function observeFactors(warn: (line: string) => void, paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): void {
  try {
    updateLedger(paths, now);
  } catch (error) {
    warn(`step-up could not record administrators' 2FA: ${errorMessage(error)}`);
  }
}

interface Standing {
  record: Seen | undefined;
  totp: "none" | "trusted" | "new";
  /** The passkeys that count now. */
  keys: string[];
  /** Whether the account has any second factor at all, trusted or not. */
  any: boolean;
  /** When its first factor counts, while none does. */
  until: number;
}

function standing(ledger: Ledger, user: string, paths: StepUpPaths, now: number): Standing {
  const record = Object.hasOwn(ledger, user) ? ledger[user] : undefined;
  if (!record) return { record, totp: "none", keys: [], any: false, until: 0 };
  const keysOn = existsSync(paths.factors.securityKeys);
  const old = (since: number) => now - since >= NEW_FACTOR_MS && now - record.since >= NEW_FACTOR_MS;
  const keySince = keysOn ? Object.values(record.keys) : [];
  const sinces = [...record.totp ? [record.totp.since] : [], ...keySince];
  return {
    record,
    totp: record.totp === null ? "none" : old(record.totp.since) ? "trusted" : "new",
    keys: keysOn ? Object.entries(record.keys).filter(([, since]) => old(since)).map(([key]) => key) : [],
    any: sinces.length > 0,
    until: Math.max(record.since, Math.min(...sinces)) + NEW_FACTOR_MS,
  };
}

/** Why this account cannot confirm a step-up now, or null when it can. `rootCommand` does the change from a shell. */
function problemOf(user: string, found: Standing, rootCommand: string | null, now: number): string | null {
  if (!found.record) return "Only an active administrator can switch protections off.";
  if (!found.any) {
    return `Switching this off needs 2FA, and ${user} has none. Turn it on in Account → Security, or run as root: ${rootCommand ?? "the same change from a shell"}`;
  }
  if (found.totp === "trusted" || found.keys.length) return null;
  const why = now - found.record.since < NEW_FACTOR_MS
    ? `${user} became an administrator less than 24 hours ago`
    : `${user}'s 2FA changed less than 24 hours ago`;
  return `${why}, so it cannot confirm switching protections off until ${time(found.until)}. If that was you, root can run: clp-addons step-up trust ${user}`;
}

function untrusted(error: UntrustedLedger, paths: StepUpPaths): string {
  return `${error.message}, so nothing can be switched off from the panel. Root can remove it with rm ${paths.ledger}, which trusts every administrator's current 2FA, then check clp-addons step-up`;
}

export interface StepUpRefusal { error: string; data?: { stepUp: true } }

/**
 * The gateway's check before a request that switches something off: null
 * while this session's step-up holds, otherwise the refusal, which asks for
 * the prompt only when the account has a factor that counts.
 */
export function stepUpRefusal(user: string, binding: string, rootCommand: string, paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): StepUpRefusal | null {
  try {
    if (stepUpHolds(user, binding, paths.rootUid, now, paths.factors)) return null;
    const problem = problemOf(user, standing(updateLedger(paths, now), user, paths, now), rootCommand, now);
    return problem ? { error: problem } : { error: STEP_UP_PROMPT, data: { stepUp: true } };
  } catch (error) {
    if (error instanceof UntrustedLedger) return { error: untrusted(error, paths) };
    return { error: `Step-up could not be checked: ${errorMessage(error)}` };
  }
}

/** What the gateway says of the panel session behind an own-account request. */
export interface StepUpSession { binding: string; seen: number | null }

/** The prompt (`options`) and its answer (`verify`), as root, for the caller's own account. */
export function stepUpAuth(verb: "options" | "verify", user: string, session: StepUpSession, input: Record<string, unknown>,
  paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): unknown {
  const { binding, seen } = session;
  if (!/^[a-f0-9]{64}$/.test(binding)) failAction("A verified panel session is required.");
  let found: Standing;
  try {
    found = standing(updateLedger(paths, now), user, paths, now);
  } catch (error) {
    if (error instanceof UntrustedLedger) failAction(untrusted(error, paths));
    throw error;
  }
  const problem = problemOf(user, found, null, now);
  if (problem) failAction(problem);
  return withFactorState(user, paths.rootUid, now, paths.factors, (state, save) => {
    if (verb === "options") {
      const challenge = openChallenge(state, binding, "step-up", now);
      save();
      return { challenge, keys: found.keys, code: found.totp === "trusted" };
    }
    const method = checkProof(state, save, {
      user, binding, purpose: "step-up", input, seen, panelDb: paths.panelDb, securityKeys: paths.securityKeys, uid: paths.rootUid,
      keys: () => found.keys, what: "step-up verification",
      acceptSecret: (secret) => {
        if (found.totp !== "trusted" || totpDigest(secret) !== found.record!.totp?.digest) {
          failAction(`${user}'s 2FA changed less than 24 hours ago, so it cannot confirm this yet. If that was you, root can run: clp-addons step-up trust ${user}`);
        }
      },
    }, now);
    const until = now + STEP_UP_TTL_MS;
    state.stepUp![binding] = until;
    save();
    process.stderr.write(`[step-up] ${user} confirmed with ${method}\n`);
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

/** Setup's notice to every administrator while an account or its 2FA is under a day old, so the owner sees a change they did not make. */
export function stepUpNotices(paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): ActionNeeded[] {
  const ledger = updateLedger(paths, now);
  const recent = (since: number) => since > 0 && now - since < NEW_FACTOR_MS;
  return Object.entries(ledger).flatMap(([user, seen]): ActionNeeded[] => {
    const trust = `If that was expected, root can run clp-addons step-up trust ${user}; otherwise remove the account or its 2FA.`;
    if (recent(seen.since)) {
      return [{ title: `New admin ${user}`, reason: `First seen ${time(seen.since)}; it cannot switch protections off for 24 hours. ${trust}`, href: "/admin/users" }];
    }
    const changed = [seen.totp?.since ?? 0, ...Object.values(seen.keys)].filter(recent);
    if (!changed.length) return [];
    return [{ title: `2FA changed for ${user}`, reason: `Changed ${time(Math.max(...changed))}; the new 2FA cannot switch protections off for 24 hours. ${trust}`, href: "/admin/users" }];
  });
}

/** Setup's notice to an administrator with no 2FA at all. */
export function personalStepUpNotice(user: string, paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): ActionNeeded | null {
  const found = standing(updateLedger(paths, now), user, paths, now);
  if (!found.record || found.any) return null;
  return { title: "Set up 2FA", reason: "Switching a protection off from the panel needs your 2FA code or a passkey, and your account has neither.", href: "/security" };
}

/** `clp-addons step-up`: each administrator's factors, and when new ones count. */
export function stepUpListing(paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): string[] {
  const ledger = updateLedger(paths, now);
  const when = (since: number) => since === 0 || now - since >= NEW_FACTOR_MS ? "counts" : `counts from ${time(since + NEW_FACTOR_MS)}`;
  const lines = Object.entries(ledger).map(([user, seen]) => {
    const parts = [
      ...seen.totp ? [`2FA code ${when(seen.totp.since)}`] : [],
      ...Object.values(seen.keys).map((since) => `passkey ${when(since)}`),
    ];
    const account = seen.since > 0 && now - seen.since < NEW_FACTOR_MS ? ` (new admin, ${when(seen.since)})` : "";
    return `${user}${account}: ${parts.length ? parts.join(", ") : "no 2FA"}`;
  });
  return lines.length ? lines : ["No active administrator."];
}

/** `clp-addons step-up trust <user>`: the account and its current factors count now, and its verification starts afresh. */
export function trustStepUp(user: string, paths = DEFAULT_STEP_UP_PATHS, now = Date.now()): void {
  updateLedger(paths, now, (ledger) => {
    const seen = Object.hasOwn(ledger, user) ? ledger[user] : undefined;
    if (!seen) failAction(`${user} is not an active administrator`);
    seen.since = 0;
    if (seen.totp) seen.totp.since = 0;
    for (const key of Object.keys(seen.keys)) seen.keys[key] = 0;
  });
  clearFactorState(user, paths.factors);
}
