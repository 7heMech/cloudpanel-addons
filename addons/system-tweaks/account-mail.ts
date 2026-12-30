/**
 * Emails people when their CloudPanel account changes, and administrators when
 * one is added or a new release of the addons is out. A timer compares CloudPanel's accounts with the last look every
 * minute, which sees a change whichever way it was made and never holds one up.
 * See docs/decisions/system-tweaks.md#account-emails.
 */
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { failAction } from "../../lib/action";
import type { ActionNeeded } from "../../lib/addon-definition";
import { writeFileAtomic } from "../../lib/atomic-write";
import { commandOutput, requireSuccess, runCommand, type CommandResult } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { withFileLockSync } from "../../lib/file-lock";
import { log } from "../../lib/log";
import { awaitMailVerdict, mailVerdict } from "../../lib/mail-log";
import { panelCustomDomain } from "../../lib/panel-custom-domain";
import { addonStateDir, CLI_BIN, LOCK_DIR, PANEL_DB, ROOT_UID, SYSTEMD_DIR } from "../../lib/paths";
import { panelUserUid } from "../../lib/sso-auth";
import { daemonReload } from "../../lib/systemd";
import { isTrustedFile, OWNER_ONLY, regularText } from "../../lib/trusted-file";
import { readSavedAnswer, UPDATE_ANSWER_FILE } from "../../lib/update-check";
import { CLI_VERSION } from "../../lib/version";
import { passkeyStore } from "../security-keys/sign-ins";
import { serverSenderState, setServerSender, type ServerSenderOptions } from "../smtp/action";
import { smtpAddress } from "../smtp/config";
import {
  ACCOUNT_MAIL_SWITCHES, ADMIN_HELP, administrators, compareAccounts, type AccountMailSwitches, type Fact, type KnownAccounts, type Notice, type Recipient,
} from "./account-changes";
import { accountMessage, plain } from "./account-message";
import { ACCOUNT_MAIL_ANNOUNCE_MS, ACCOUNT_MAIL_HANDOVER_MS, ACCOUNT_MAIL_TEST_MS, COMMAND_MS } from "./limits";
import { mailLogos } from "./mail-logo";
import { readPanelAccounts } from "./panel-accounts";
import { releaseNotice, untoldRelease, withRelease, type Release } from "./release-mail";
import { tweak, type TweakContext } from "./tweak";

const SERVICE = "clp-addons-account-mail.service";
const TIMER = "clp-addons-account-mail.timer";
export const ACCOUNT_MAIL_UNITS: Record<string, string> = {
  // Notice, not info: systemd's own start and stop lines every minute stay out of the journal, and what the command says does not.
  [SERVICE]: `[Unit]
Description=CloudPanel Addons account emails

[Service]
Type=oneshot
ExecStart=${CLI_BIN} account-mail
SyslogLevel=notice
LogLevelMax=notice
`,
  [TIMER]: `[Unit]
Description=CloudPanel Addons account emails

[Timer]
OnActiveSec=10s
OnUnitInactiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
`,
};

const DEFAULT_ACCOUNT_MAIL_PATHS = {
  stateFile: `${addonStateDir("system-tweaks")}/account-mail.json`,
  lockFile: `${LOCK_DIR}/account-mail.lock`,
  panelDb: PANEL_DB,
  securityKeys: addonStateDir("security-keys"),
  updateAnswer: UPDATE_ANSWER_FILE,
  systemdDir: SYSTEMD_DIR,
  sendmail: "/usr/sbin/sendmail",
  rootUid: ROOT_UID,
};

export interface AccountMailOptions {
  paths?: Partial<typeof DEFAULT_ACCOUNT_MAIL_PATHS>;
  run?: (command: string, args: string[], input?: string) => CommandResult;
  now?: () => number;
  /** The panel's name in the emails. */
  panel?: string;
  /** The addons' own version. */
  version?: string;
  smtp?: ServerSenderOptions;
  /** How long a test may take to be accepted. */
  testWaitMs?: number;
}

export interface AccountMailSettings extends AccountMailSwitches {
  /** The From address; empty until a test from it was accepted, and nothing is sent before. */
  from: string;
}
type Settings = { accountMail: AccountMailSettings };
type Options = { accountMail?: AccountMailOptions };
type Ctx = TweakContext<Settings, Options>;

const SWITCH_NAMES: Record<(typeof ACCOUNT_MAIL_SWITCHES)[number], string> = {
  password: "Changed passwords and email addresses", twoFactor: "Changed 2FA and passkeys", admins: "Changed administrators", signIns: "Sign-ins from a new browser",
  updates: "New versions of the addons",
};

export interface SentMail {
  title: string;
  to: string;
  at: number;
  state: "waiting" | "sent" | "failed";
  /** The other server's words, or why it was not sent. */
  detail: string;
}

interface StoredMail extends SentMail {
  id: string;
  /** An address the account no longer has, which may well be gone. */
  former?: true;
  /** Kept only until Postfix has it. */
  message?: string;
  tries: number;
  next: number;
}

interface State {
  version: 1;
  /** Null until the first look. */
  known: KnownAccounts | null;
  lastEvent: number;
  mail: StoredMail[];
  /** Releases of the addons that were told, or installed here. */
  releases?: Release[];
  unreadable?: { since: number; why: string };
}

export interface AccountMailState extends AccountMailSettings {
  /** SMTP Relay's profile it goes through; null is straight from this server. */
  profileId: string | null;
  profiles: { id: string; name: string }[];
  /** The profile chosen while SMTP Relay is off, so not in use. */
  relayOff?: true;
  /** Where each administrator's test goes, by user name. */
  testTo: Record<string, string>;
  running: boolean;
  leftover: boolean;
  problem: string;
  /** Newest first. */
  mail: SentMail[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const KEEP_MAIL = 20;
const HANDOVER_TRIES = 10;
const HANDOVERS_PER_RUN = 50;
/** Postfix gives up after five days. */
const GIVE_UP_MS = 6 * 24 * HOUR;
const UNREADABLE_MS = 10 * MINUTE;
const FAILED_SHOWN_MS = 7 * 24 * HOUR;

const active = (settings: AccountMailSettings) => settings.from !== "" && ACCOUNT_MAIL_SWITCHES.some((key) => settings[key]);
const later = (now: number, tries: number) => now + Math.min(HOUR, MINUTE * 2 ** Math.max(0, tries - 1));

function context(options: AccountMailOptions = {}) {
  const run = options.run ?? ((command: string, args: string[], input?: string) => runCommand(command, args, COMMAND_MS, undefined, input));
  return {
    paths: { ...DEFAULT_ACCOUNT_MAIL_PATHS, ...options.paths }, run, now: (options.now ?? Date.now)(), smtp: options.smtp, version: (options.version ?? CLI_VERSION).replace(/^v/, ""),
    panel: options.panel ?? panelCustomDomain([ROOT_UID, panelUserUid() ?? ROOT_UID]) ?? hostname(),
  };
}
type Context = ReturnType<typeof context>;

// --- State -----------------------------------------------------------------

const emptyState = (): State => ({ version: 1, known: null, lastEvent: 0, mail: [] });

function readState({ paths }: Context): State {
  if (!existsSync(paths.stateFile)) return emptyState();
  if (!isTrustedFile(lstatSync(paths.stateFile), paths.rootUid, OWNER_ONLY)) throw new Error(`${paths.stateFile} is not root's alone`);
  const state = JSON.parse(readFileSync(paths.stateFile, "utf8")) as State;
  if (state?.version !== 1 || !Array.isArray(state.mail)) throw new Error(`${paths.stateFile} is malformed`);
  return state;
}

function writeState({ paths }: Context, state: State): void {
  let settled = 0;
  state.mail = state.mail.filter((mail) => mail.state === "waiting" || ++settled <= KEEP_MAIL);
  writeFileAtomic(paths.stateFile, `${JSON.stringify(state)}\n`, { mode: 0o600, createParent: true });
}

function underLock<T>(ctx: Context, body: () => T): T {
  return withFileLockSync(ctx.paths.lockFile, 30, "account emails are still being sent", body);
}

// --- Sending ---------------------------------------------------------------

function queue(ctx: Context, state: State, from: string, notice: Notice): StoredMail[] {
  const sender = { from, panel: ctx.panel, logos: mailLogos() };
  const queued = notice.to.map((to): StoredMail => {
    const mail: StoredMail = {
      id: `clp-account.${crypto.randomUUID()}@${from.slice(from.lastIndexOf("@") + 1)}`, title: plain(notice.title, 120), to: plain(to.address, 254), at: ctx.now,
      state: "waiting", detail: "", tries: 0, next: ctx.now, ...to.former ? { former: true as const } : {},
    };
    try {
      smtpAddress(to.address);
      mail.message = accountMessage(notice, to, sender, mail.id, ctx.now);
    } catch {
      Object.assign(mail, { state: "failed", detail: "This is not an address mail can be sent to" });
    }
    return mail;
  });
  state.mail.unshift(...queued);
  return queued;
}

/**
 * Hands waiting emails to Postfix, which keeps trying for five days, and saves
 * after each so none is lost or sent twice. With `until`, all of them, up to
 * then, giving up on none.
 */
function handOver(ctx: Context, state: State, from: string, until?: number): void {
  const waiting = state.mail.filter((mail) => mail.message !== undefined).reverse();
  for (const mail of until === undefined ? waiting.filter((each) => each.next <= ctx.now).slice(0, HANDOVERS_PER_RUN) : waiting) {
    if (until !== undefined && Date.now() > until) break;
    const result = ctx.run(ctx.paths.sendmail, ["-i", "-f", from, "--", mail.to], mail.message);
    mail.tries++;
    if (result.ok) {
      delete mail.message;
      Object.assign(mail, { tries: 0, next: ctx.now, detail: "" });
    } else {
      mail.detail = plain(commandOutput(result, 2)) || "Postfix did not take it";
      mail.next = later(ctx.now, mail.tries);
      if (until === undefined && mail.tries >= HANDOVER_TRIES) {
        mail.state = "failed";
        delete mail.message;
      }
    }
    writeState(ctx, state);
  }
}

function settle(ctx: Context, state: State): void {
  for (const mail of state.mail) {
    if (mail.state !== "waiting" || mail.message !== undefined || mail.next > ctx.now) continue;
    const verdict = mailVerdict(ctx.run, mail.id, mail.at);
    mail.tries++;
    mail.next = later(ctx.now, mail.tries);
    if (verdict.detail) mail.detail = plain(verdict.detail);
    if (verdict.state === "sent") mail.state = "sent";
    else if (verdict.state === "bounced") mail.state = "failed";
    else if (ctx.now - mail.at > GIVE_UP_MS) Object.assign(mail, { state: "failed", detail: mail.detail || "The mail log does not say what became of it" });
  }
}

// --- Looking ---------------------------------------------------------------

function look(ctx: Context, state: State, on: AccountMailSwitches): Notice[] {
  const passkeys = passkeyStore(ctx.paths.securityKeys, ctx.paths.rootUid);
  let read: ReturnType<typeof readPanelAccounts>;
  try {
    read = readPanelAccounts(ctx.paths.panelDb, state.known ? state.lastEvent : 0);
  } catch (error) {
    if (!state.unreadable) log.warn(`account emails cannot read CloudPanel's accounts: ${errorMessage(error)}`);
    state.unreadable = { since: state.unreadable?.since ?? ctx.now, why: errorMessage(error) };
    return [];
  }
  delete state.unreadable;
  const { known, notices } = compareAccounts(state.known, {
    ...read, now: ctx.now, passkeys: (account) => passkeys?.(account.user, account.id) ?? null,
  }, on);
  state.known = known;
  state.lastEvent = read.lastEvent;
  return notices;
}

/** The email about a new release, once there is somebody to tell. The first look only remembers, as does one without `wanted`. While the accounts cannot be read, who is still an administrator is not known, so it waits. */
function lookForRelease(ctx: Context, state: State, wanted: boolean): Notice[] {
  const tell = wanted && state.releases !== undefined;
  let known = state.releases ?? [];
  if (!known.some(({ version }) => version === ctx.version)) known = withRelease(known, { version: ctx.version, urgent: false });
  state.releases = known;
  if (tell && state.unreadable) return [];
  const release = untoldRelease(readSavedAnswer(ctx.paths.updateAnswer, ctx.paths.rootUid), ctx.version, known);
  const to = administrators(state.known ?? {}, ctx.now).filter(({ former }) => !former);
  if (!release || (tell && !to.length)) return [];
  state.releases = withRelease(known, release);
  return tell ? [releaseNotice(release, ctx.version, to, ctx.now)] : [];
}

function check(ctx: Context, state: State, settings: AccountMailSettings): void {
  notice(ctx, state, settings);
  handOver(ctx, state, settings.from);
  settle(ctx, state);
  writeState(ctx, state);
}

function notice(ctx: Context, state: State, settings: AccountMailSettings): void {
  for (const each of [...look(ctx, state, settings), ...lookForRelease(ctx, state, settings.updates)]) queue(ctx, state, settings.from, each);
  writeState(ctx, state);
}

/** What the timer runs. */
export function checkAccounts(settings: AccountMailSettings, options?: AccountMailOptions): void {
  if (!active(settings)) return;
  const ctx = context(options);
  underLock(ctx, () => check(ctx, readState(ctx), settings));
}

/** Starts from the accounts as they are, so nothing from before it was on is told. */
function startAfresh(ctx: Context): void {
  underLock(ctx, () => {
    const state = emptyState();
    try {
      const { mail, releases } = readState(ctx);
      Object.assign(state, { mail, releases });
    } catch { /* replaced below */ }
    look(ctx, state, { password: false, twoFactor: false, admins: false, signIns: false, updates: false });
    lookForRelease(ctx, state, false);
    writeState(ctx, state);
  });
}

/**
 * Sends what is still to be told, then this to every administrator, before a
 * change that could stop it. Throws when Postfix did not take them all.
 */
function lastWord(ctx: Context, settings: AccountMailSettings, last: Pick<Notice, "title" | "subject" | "heading" | "facts">, waitMs = 0): void {
  const sent = underLock(ctx, () => {
    const state = readState(ctx);
    notice(ctx, state, settings);
    const mails = queue(ctx, state, settings.from, {
      ...last, about: ["", ""], help: ADMIN_HELP, at: ctx.now, to: administrators(state.known ?? {}, ctx.now),
    });
    writeState(ctx, state);
    handOver(ctx, state, settings.from, Date.now() + ACCOUNT_MAIL_HANDOVER_MS);
    const stuck = state.mail.find((mail) => mail.message !== undefined);
    if (stuck) {
      // The change is off, so what would tell of it must not go out later.
      state.mail = state.mail.filter((mail) => !mails.includes(mail) || mail.message === undefined);
      writeState(ctx, state);
      failAction(`The administrators could not be told first, so nothing was changed: ${stuck.detail || "Postfix took too long"}`);
    }
    return mails.filter((mail) => mail.state === "waiting");
  });
  // Postfix picks the way out when it first tries, so that has to come before the change.
  const until = Date.now() + waitMs;
  for (const mail of sent) {
    if (Date.now() >= until) break;
    awaitMailVerdict(ctx.run, mail.id, mail.at, until - Date.now());
  }
}

// --- The timer -------------------------------------------------------------

function unitsInPlace({ paths }: Context): boolean {
  return Object.entries(ACCOUNT_MAIL_UNITS).every(([name, text]) => regularText(`${paths.systemdDir}/${name}`) === text);
}
const unitsLeft = ({ paths }: Context) => Object.keys(ACCOUNT_MAIL_UNITS).some((name) => existsSync(`${paths.systemdDir}/${name}`));
const timerRuns = (ctx: Context) => ctx.run("systemctl", ["is-active", TIMER]).ok;

/** Puts the timer in the wanted state; returns whether anything changed. */
function applyTimer(ctx: Context, on: boolean): boolean {
  if (on) {
    const write = !unitsInPlace(ctx);
    if (!write && timerRuns(ctx)) return false;
    if (write) {
      for (const [name, text] of Object.entries(ACCOUNT_MAIL_UNITS)) writeFileAtomic(`${ctx.paths.systemdDir}/${name}`, text, { mode: 0o644, createParent: true });
      daemonReload(ctx.run);
    }
    requireSuccess(ctx.run("systemctl", ["enable", TIMER]), "account emails could not be switched on");
    requireSuccess(ctx.run("systemctl", ["restart", TIMER]), "account emails could not be started");
    return true;
  }
  if (!unitsLeft(ctx)) return false;
  ctx.run("systemctl", ["disable", "--now", TIMER]);
  for (const name of Object.keys(ACCOUNT_MAIL_UNITS)) rmSync(`${ctx.paths.systemdDir}/${name}`, { force: true });
  daemonReload(ctx.run);
  return true;
}

// --- The page's changes ----------------------------------------------------

function save(ctx: Context, locked: Ctx, next: AccountMailSettings): void {
  const was = active(locked.settings.accountMail);
  if (active(next) && !was) startAfresh(ctx);
  applyTimer(ctx, active(next));
  locked.save({ accountMail: next });
}

function setSwitches(locked: Ctx, wanted: Partial<AccountMailSwitches>): void {
  const ctx = context(locked.options.accountMail);
  const before = locked.settings.accountMail;
  const next = { ...before, ...wanted };
  if (!before.from) failAction("send yourself a test first, so the emails are known to arrive");
  const off = ACCOUNT_MAIL_SWITCHES.filter((key) => before[key] && !next[key]);
  if (off.length) {
    lastWord(ctx, before, {
      title: "Account emails switched off", subject: ["Account emails were switched off on", ""], heading: "Account emails were switched off",
      facts: off.map((key): Fact => ["gone", SWITCH_NAMES[key]]),
    });
  }
  save(ctx, locked, next);
}

/** The address of the administrator who asked for a test. */
function testRecipient(ctx: Context, user: string): Recipient {
  const account = readPanelAccounts(ctx.paths.panelDb, Number.MAX_SAFE_INTEGER).accounts.find((each) => each.user === user && each.active && each.role === "ROLE_ADMIN");
  if (!account) failAction("the test goes to the administrator who asks for it");
  try { smtpAddress(account.email); } catch { failAction(`your own email address, ${plain(account.email)}, is not one mail can be sent to`); }
  return { address: account.email, timezone: account.timezone };
}

/** Saves the sender only once another server accepted a test from it. */
async function setSender(locked: Ctx, sender: { from: string; profileId: string | null; user: string }, refusal: () => ReturnType<typeof failAction> | void): Promise<void> {
  const ctx = context(locked.options.accountMail);
  const { from, profileId, user } = sender;
  const before = locked.settings.accountMail;
  const { server, enabled, profiles } = serverSenderState(ctx.smtp);
  const through = (id: string | null | undefined) => profiles.find((profile) => profile.id === id)?.name ?? "this server";
  const changed = before.from !== from || (enabled ? server?.profileId ?? null : null) !== profileId;
  // While SMTP Relay is off, a test of the sender there is keeps the profile it goes back to.
  const wanted = changed || !server ? { address: from, profileId } : { ...server, address: from };
  if (before.from && changed) refusal();
  const to = testRecipient(ctx, user);
  if (before.from && changed) {
    lastWord(ctx, before, {
      title: "Account emails sent another way", subject: ["Account emails are being changed on", ""], heading: "Account emails will be sent another way",
      facts: [["new", `From ${from}`], ["new", `Through ${through(profileId)}`]],
    }, ACCOUNT_MAIL_ANNOUNCE_MS);
  }
  const at = Date.now();
  const id = `clp-account.${crypto.randomUUID()}@${from.slice(from.lastIndexOf("@") + 1)}`;
  let said: string;
  await setServerSender(wanted, ctx.smtp);
  try {
    const message = accountMessage({
      subject: ["Account emails work on", ""], heading: "Account emails work", about: ["", ""], facts: [["new", `Sent through ${through(profileId)}`]], at,
    }, to, { from, panel: ctx.panel, logos: mailLogos() }, id);
    requireSuccess(ctx.run(ctx.paths.sendmail, ["-i", "-f", from, "--", to.address], message), "Postfix did not take the test");
    const verdict = awaitMailVerdict(ctx.run, id, at, locked.options.accountMail?.testWaitMs ?? ACCOUNT_MAIL_TEST_MS);
    said = plain(verdict.detail);
    if (verdict.state === "bounced") failAction(`The test was refused, so nothing was saved: ${said}`);
    if (verdict.state === "deferred") failAction(`The test was not accepted yet, so nothing was saved. Try again in a few minutes. ${said}`);
    if (verdict.state === "queued") failAction("The test was not accepted in time, so nothing was saved. Try again in a few minutes.");
    save(ctx, locked, { ...before, from });
  } catch (error) {
    await setServerSender(server, ctx.smtp);
    throw error;
  }
  // Saved by now, so a list that cannot be written undoes nothing.
  try {
    underLock(ctx, () => {
      const state = readState(ctx);
      state.mail.unshift({ id, title: "Test", to: to.address, at, state: "sent", detail: said, tries: 0, next: 0 });
      writeState(ctx, state);
    });
  } catch (error) {
    log.warn(`account emails could not list the test: ${errorMessage(error)}`);
  }
}

// --- What the page and Setup show ------------------------------------------

function unreadableLine(state: State, now: number): string {
  return state.unreadable && now - state.unreadable.since > UNREADABLE_MS ? state.unreadable.why : "";
}

function accountMailState(settings: AccountMailSettings, options?: AccountMailOptions): AccountMailState {
  const ctx = context(options);
  let state = emptyState();
  let problem = "";
  try {
    state = readState(ctx);
    problem = unreadableLine(state, ctx.now);
  } catch (error) { problem = errorMessage(error); }
  let sender: ReturnType<typeof serverSenderState> = { enabled: false, profiles: [], server: null };
  try { sender = serverSenderState(ctx.smtp); } catch (error) { problem ||= errorMessage(error); }
  const wanted = active(settings);
  let testTo: Record<string, string> = {};
  try {
    testTo = Object.fromEntries(readPanelAccounts(ctx.paths.panelDb, Number.MAX_SAFE_INTEGER).accounts
      .filter((account) => account.active && account.role === "ROLE_ADMIN").map((account) => [account.user, account.email]));
  } catch { /* the page names none, and the test itself says why */ }
  return {
    ...settings,
    profileId: sender.enabled ? sender.server?.profileId ?? null : null,
    profiles: sender.profiles,
    ...!sender.enabled && sender.server && settings.from ? { relayOff: true as const } : {},
    testTo,
    running: wanted && unitsInPlace(ctx) && timerRuns(ctx),
    leftover: !wanted && unitsLeft(ctx),
    problem,
    mail: state.mail.map(({ title, to, at, state, detail }) => ({ title, to, at, state, detail })),
  };
}

/** The newest email to each address still in use, where it failed or has waited an hour. */
export function undelivered(mail: readonly SentMail[], now: number): SentMail[] {
  const newest = new Map<string, SentMail>();
  for (const each of mail) if (!newest.has(each.to.toLowerCase())) newest.set(each.to.toLowerCase(), each);
  return [...newest.values()].filter((each) => now - each.at < FAILED_SHOWN_MS && (each.state === "failed" || (each.state === "waiting" && now - each.at > HOUR)));
}

/** Whether people are told of changes to their own account. */
export const tellsOwners = (settings: AccountMailSettings) => settings.from !== "" && (settings.password || settings.twoFactor);

export function accountMailNeeds(settings: AccountMailSettings, options?: AccountMailOptions): ActionNeeded[] {
  if (!active(settings)) return [];
  const ctx = context(options);
  const href = "/addons/system-tweaks/#account-emails";
  let state: State;
  try { state = readState(ctx); } catch (error) {
    return [{ title: "Account emails have stopped", reason: errorMessage(error), href }];
  }
  const unreadable = unreadableLine(state, ctx.now);
  if (unreadable) return [{ title: "Account emails have stopped", reason: `CloudPanel's accounts cannot be read: ${unreadable}`, href }];
  const used = new Set(Object.values(state.known ?? {}).map((account) => account.email.toLowerCase()));
  return undelivered(state.mail.filter((mail) => !mail.former && used.has(mail.to.toLowerCase())), ctx.now).slice(0, 3)
    .map((mail) => ({ title: "An account email did not arrive", reason: `${mail.title}, to ${mail.to}${mail.detail ? `: ${mail.detail}` : ""}`, href }));
}

export const ACCOUNT_MAIL_TWEAK = tweak<Settings, Options, { accountMail: AccountMailState }>()({
  defaults: { accountMail: { password: true, twoFactor: true, admins: true, signIns: false, updates: true, from: "" } },
  read(stored, settings) {
    const own = (stored.accountMail ?? {}) as Record<string, unknown>;
    for (const key of ACCOUNT_MAIL_SWITCHES) if (typeof own[key] === "boolean") settings.accountMail[key] = own[key];
    // Saved before there were emails about new versions: with every other one off, they stay off too.
    if (typeof own.updates !== "boolean") settings.accountMail.updates = ACCOUNT_MAIL_SWITCHES.some((key) => key !== "updates" && settings.accountMail[key]);
    try { settings.accountMail.from = own.from ? smtpAddress(own.from) : ""; } catch { /* never set up */ }
  },
  state: ({ options, settings }) => ({ accountMail: accountMailState(settings.accountMail, options.accountMail) }),
  verbs: {
    async "set-account-mail"(ctx) {
      const body = await ctx.body();
      const named = Object.keys(body);
      if (!named.length || !named.every((key) => (ACCOUNT_MAIL_SWITCHES as readonly string[]).includes(key) && typeof body[key] === "boolean")) {
        failAction("name each account email to switch as true or false");
      }
      await ctx.locked((locked) => setSwitches(locked, body as Partial<AccountMailSwitches>), { verb: "set-account-mail", values: Object.values(body) });
      return ctx.state();
    },
    async "set-account-mail-sender"(ctx) {
      const { from, profileId, user } = await ctx.body();
      let address: string;
      try { address = smtpAddress(typeof from === "string" ? from.trim() : from); } catch { failAction("From must be an email address"); }
      if (profileId !== null && typeof profileId !== "string") failAction("choose what to send through");
      if (typeof user !== "string") failAction("the test goes to the administrator who asks for it");
      await ctx.locked((locked) => setSender(locked, { from: address, profileId, user }, () => {
        const refusal = ctx.olderRefusal();
        if (typeof refusal === "string") failAction(refusal);
        if (refusal) throw refusal;
      }));
      return ctx.state();
    },
  },
  // Sign-ins and new versions stay as they are, and without a sender there is nothing to switch on.
  lockOn: {
    verb: "set-account-mail",
    run: (ctx) => { if (ctx.settings.accountMail.from) setSwitches(ctx, { password: true, twoFactor: true, admins: true }); },
  },
  raise: ({ accountMail }, defaults) => ({
    accountMail: { ...accountMail, ...Object.fromEntries(ACCOUNT_MAIL_SWITCHES.map((key) => [key, accountMail[key] || defaults.accountMail[key]])) },
  }),
  repair: {
    timer: {
      label: "account emails",
      locked: true,
      run: ({ options, settings }) => applyTimer(context(options.accountMail), active(settings.accountMail)) && "account emails timer put right",
    },
  },
  withdraw: {
    run: ({ options, settings }) => {
      const ctx = context(options.accountMail);
      try {
        if (active(settings.accountMail)) {
          lastWord(ctx, settings.accountMail, {
            title: "Account emails switched off", subject: ["Account emails were switched off on", ""], heading: "Account emails were switched off",
            facts: [["gone", "System Tweaks was disabled"]],
          });
        }
      } catch (error) {
        log.warn(`account emails could not tell the administrators that they stop: ${errorMessage(error)}`);
      }
      applyTimer(ctx, false);
    },
    warning: (error) => `the account emails timer is still there: ${error}; run systemctl disable --now ${TIMER}`,
  },
  restore: {
    run: ({ options, settings }) => {
      if (!active(settings.accountMail)) return;
      const ctx = context(options.accountMail);
      if (!unitsLeft(ctx)) startAfresh(ctx);
      applyTimer(ctx, true);
    },
    warning: (error) => `account emails wait for the next repair: ${error}`,
  },
});
