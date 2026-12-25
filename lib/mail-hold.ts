/**
 * The staging copies on record, and the one Postfix setting that holds their
 * mail while SMTP Relay is off: `authorized_submit_users` refuses their logins
 * wherever sendmail is run, by PHP's mail(), cron or a shell, and touches no
 * other site. Stager keeps the record. SMTP Relay reads it to take the copies
 * over when it is enabled and to hand them back when it is disabled.
 *
 * Every caller holds `MAIL_LOCK_FILE`, SMTP Relay's own lock, as both change
 * Postfix's main.cf.
 */
import { lstatSync, readFileSync } from "node:fs";
import { failAction } from "./action";
import { writeFileAtomic } from "./atomic-write";
import { commandOutput, runCommand, type CommandResult } from "./command";
import { addonStateDir, LOCK_DIR } from "./paths";
import { SITE_USER_RE } from "./site-accounts";
import { isTrustedFile, present } from "./trusted-file";

export const MAIL_HOLDS_FILE = `${addonStateDir("stager")}/mail-holds.json`;
export const MAIL_LOCK_FILE = `${LOCK_DIR}/smtp.lock`;

export interface CopyHold {
  /** CloudPanel's site id: a site made again at the same domain is another one. */
  id: number;
  domain: string;
  user: string;
  /** Whether Postfix is told to refuse its mail; false while SMTP Relay decides, and once an administrator let it send. */
  refused: boolean;
}

export interface MailHoldStore {
  file: string;
  rootUid: number;
  run?: (command: string, args: string[]) => CommandResult;
}

const SETTING = "authorized_submit_users";
const POSTFIX_DEFAULT = "static:anyone";

export function readCopyHolds({ file, rootUid }: MailHoldStore): CopyHold[] {
  if (!present(file)) return [];
  if (!isTrustedFile(lstatSync(file), rootUid)) failAction(`refusing untrusted file: ${file}`);
  let copies: unknown;
  try { copies = (JSON.parse(readFileSync(file, "utf8")) as { copies?: unknown }).copies; } catch { /* refused below */ }
  if (!Array.isArray(copies) || !copies.every((copy: Partial<CopyHold> | null) => Number.isInteger(copy?.id) &&
      typeof copy!.domain === "string" && typeof copy!.user === "string" && SITE_USER_RE.test(copy!.user) &&
      typeof copy!.refused === "boolean")) {
    failAction(`${file} is malformed`);
  }
  return copies as CopyHold[];
}

/** Saves the record and has Postfix refuse exactly its `refused` copies, whatever drifted. A failure never leaves a copy sending that is on record as refused. */
export function writeCopyHolds(store: MailHoldStore, next: CopyHold[]): void {
  const before = readCopyHolds(store);
  const save = (copies: CopyHold[]) =>
    writeFileAtomic(store.file, `${JSON.stringify({ copies }, null, 2)}\n`, { mode: 0o600, createParent: true });
  const refused = (copies: CopyHold[]) => [...new Set(copies.filter((copy) => copy.refused).map((copy) => copy.user))].sort();
  const old = refused(before);
  const users = refused(next);
  const changed = JSON.stringify(before) !== JSON.stringify(next);
  if (old.length || users.length) {
    // On record before Postfix has it, so a run cut off in between leaves no refusal nobody knows of.
    const added = users.some((user) => !old.includes(user));
    if (added) save([...next, ...before.filter((copy) => copy.refused && !users.includes(copy.user))]);
    try {
      refuseSubmissions(users, [...old, ...users], store.run ?? runCommand);
    } catch (error) {
      if (added) save(before);
      throw error;
    }
  }
  if (!changed) return;
  try {
    save(next);
  } catch (error) {
    // The record on disk still has every copy refused before or now, so Postfix must refuse them all.
    const recorded = [...new Set([...old, ...users])].sort();
    if (recorded.length) refuseSubmissions(recorded, recorded, store.run ?? runCommand);
    throw error;
  }
}

/** Puts `users` ahead of the operator's own value, taking out whichever of `ours` were there. */
function refuseSubmissions(users: string[], ours: string[], run: NonNullable<MailHoldStore["run"]>): void {
  const postconf = (...args: string[]): string => {
    const result = run("postconf", args);
    if (!result.ok) failAction(`postconf: ${commandOutput(result) || "command failed"}`);
    return result.stdout.trim();
  };
  const current = postconf("-h", SETTING);
  // What is left may be empty, which lets nobody send and must stay that way.
  const operators = current.replace(new RegExp(`(?<=^|[\\s,])!(?:${[...new Set(ours)].join("|")})(?:[\\s,]+|$)`, "g"), "");
  const value = [...users.map((user) => `!${user}`), ...(operators ? [operators] : [])].join(", ");
  if (value === current) return;
  if (value === POSTFIX_DEFAULT) postconf("-X", SETTING);
  else postconf("-e", `${SETTING}=${value}`);
}

/** The logins Postfix refuses, each with its copy, to name them where nothing is left to lift that. */
export function refusedLogins(): string[] {
  try {
    return readCopyHolds({ file: MAIL_HOLDS_FILE, rootUid: 0 }).filter((copy) => copy.refused).map((copy) => `${copy.user} (${copy.domain})`);
  } catch {
    return [];
  }
}
