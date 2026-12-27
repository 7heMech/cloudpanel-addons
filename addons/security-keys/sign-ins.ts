/**
 * Passkey sign-ins, so the gateway can tell a session a passkey opened from
 * one that skipped CloudPanel's two-factor step: CloudPanel's /autologin
 * leaves no mark of its own. See docs/decisions/terminal.md#root.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openPanelDatabase } from "../../lib/panel-db";
import { writeFileAtomic } from "../../lib/atomic-write";
import { isTrustedFile, OWNER_ONLY } from "../../lib/trusted-file";

/** How long CloudPanel honours the sign-in token Security Keys writes. */
export const TOKEN_TTL_SECONDS = 60;
/** Older sign-ins are dropped; a session that outlives one signs in with the code for a root terminal. */
const KEEP_SECONDS = 30 * 24 * 3600;
const KEEP_PER_USER = 20;

interface SignIn {
  user: string;
  /** The credential id of the key that signed in. */
  key: string;
  /** Unix seconds when the sign-in token was written. */
  at: number;
  /** The account's 2FA secret then, as mfaMark gives it. */
  mfa: string | null;
}

export function mfaMark(panelDb: string, user: string): string | null {
  try {
    const db = openPanelDatabase(panelDb, true);
    try {
      const row = db.query<{ mfa: unknown; mfa_secret: unknown }, [string]>(
        "SELECT mfa, mfa_secret FROM user WHERE user_name = ?",
      ).get(user);
      if (!row || Number(row.mfa) !== 1 || typeof row.mfa_secret !== "string" || !row.mfa_secret) return null;
      return createHash("sha256").update(`clp-addons passkey sign-in\0${row.mfa_secret}`).digest("hex");
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function signInsPath(stateDir: string): string {
  return join(stateDir, "sign-ins.json");
}

function readSignIns(stateDir: string, stateUid = 0): SignIn[] {
  let fd: number;
  try {
    fd = openSync(signInsPath(stateDir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return [];
  }
  try {
    const info = fstatSync(fd);
    if (!isTrustedFile(info, stateUid, OWNER_ONLY)) return [];
    const stored = JSON.parse(readFileSync(fd, "utf8")) as { signIns?: unknown };
    if (!Array.isArray(stored?.signIns)) return [];
    return stored.signIns.filter((entry): entry is SignIn =>
      !!entry && typeof entry === "object" && typeof entry.user === "string" && typeof entry.key === "string"
      && Number.isSafeInteger(entry.at) && (entry.mfa === null || typeof entry.mfa === "string"));
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}

/** Run under the store lock, before the token is written. */
export function recordSignIn(stateDir: string, stateUid: number, signIn: SignIn): void {
  const kept = readSignIns(stateDir, stateUid).filter((entry) => entry.at > signIn.at - KEEP_SECONDS);
  const others = kept.filter((entry) => entry.user !== signIn.user);
  const own = [...kept.filter((entry) => entry.user === signIn.user), signIn].slice(-KEEP_PER_USER);
  writeFileAtomic(signInsPath(stateDir), `${JSON.stringify({ signIns: [...others, ...own] })}\n`,
    { mode: 0o600, owner: { uid: stateUid, gid: process.getgid?.() ?? 0 }, createParent: true });
}

/**
 * The key a session was opened with, when CloudPanel created it while that
 * user's passkey sign-in token was valid. CloudPanel stamps a session's
 * creation time when it signs someone in, /autologin included. The sign-in
 * counts only while the account has the 2FA secret it had then (`mfa`): with
 * 2FA on, a password sign-in in the same window carries CloudPanel's marker,
 * so the unmarked session is the passkey's.
 */
export function passkeyFor(user: string, sessionCreatedAt: number, mfa: string | null, stateDir: string, stateUid = 0): string | null {
  if (mfa === null) return null;
  const match = readSignIns(stateDir, stateUid).filter((entry) =>
    entry.user === user && entry.mfa === mfa
    && entry.at <= sessionCreatedAt + 1 && sessionCreatedAt <= entry.at + TOKEN_TTL_SECONDS + 1);
  // Sign-ins with two keys in one window cannot be told apart, so neither counts.
  const keys = new Set(match.map((entry) => entry.key));
  return keys.size === 1 ? [...keys][0]! : null;
}

export interface Passkey {
  id: string;
  name: string;
  /** passkeyPin of the key: the same id under another public key is another key. */
  pin: string;
  /** When it was registered, in Unix milliseconds, or null when the store does not say. */
  createdAt: number | null;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * What step-up and root's grants trust a passkey by: its credential id and its
 * public key together, since the client chooses the id.
 */
export function passkeyPin(id: string, publicKey: unknown): string {
  return createHash("sha256").update(`clp-addons passkey\0${id}\0${canonicalJson(publicKey)}`).digest("hex");
}

/**
 * The keys registered to this account now. A store that is missing, not root's
 * alone or unreadable lists none.
 */
export function accountPasskeys(stateDir: string, user: string, userId: number, stateUid = 0): Passkey[] {
  return passkeyStore(stateDir, stateUid)?.(user, userId) ?? [];
}

/** Every account's keys at one moment, or null without a store to trust. Needs no lock: the store is replaced in one rename. */
export function passkeyStore(stateDir: string, stateUid = 0): ((user: string, userId: number) => Passkey[]) | null {
  let fd: number;
  try {
    fd = openSync(join(stateDir, "credentials.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = fstatSync(fd);
    if (!isTrustedFile(info, stateUid, OWNER_ONLY)) return null;
    const stored = JSON.parse(readFileSync(fd, "utf8")) as { users?: Record<string, { userId?: unknown; keys?: unknown }> };
    const users = stored?.users;
    if (!users || typeof users !== "object") return null;
    return (user, userId) => {
      const entry = users[user];
      if (!entry || entry.userId !== userId || !Array.isArray(entry.keys)) return [];
      return entry.keys.flatMap((key: { id?: unknown; name?: unknown; publicKey?: unknown; createdAt?: unknown }) => {
        if (typeof key?.id !== "string" || typeof key.name !== "string" || !key.publicKey || typeof key.publicKey !== "object") return [];
        const created = typeof key.createdAt === "string" ? Date.parse(key.createdAt) : NaN;
        return [{ id: key.id, name: key.name, pin: passkeyPin(key.id, key.publicKey), createdAt: Number.isFinite(created) ? created : null }];
      });
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
