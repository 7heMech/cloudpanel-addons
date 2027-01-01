import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserName, compareAccounts, type AccountMailSwitches, type KnownAccounts, type Notice } from "../addons/system-tweaks/account-changes";
import { releaseNotice, untoldRelease as untold, withRelease, type Release } from "../addons/system-tweaks/release-mail";
import { ACCOUNT_MAIL_TWEAK, accountMailNeeds, checkAccounts, tellsOwners, undelivered, type AccountMailSettings } from "../addons/system-tweaks/account-mail";
import { accountMessage, plain } from "../addons/system-tweaks/account-message";
import { executeSystemTweaksAction, type SystemTweaksOptions } from "../addons/system-tweaks/action";
import { mailLogos, type MailLogos } from "../addons/system-tweaks/mail-logo";
import { accountMailCards, exampleLogo } from "../addons/system-tweaks/app/views";
import type { PanelAccount, PanelEvent } from "../addons/system-tweaks/panel-accounts";
import type { SystemTweaksState } from "../addons/system-tweaks/registry";
import { STEP_UP_ENV } from "../lib/gateway-protocol";
import { writeLockedAddons } from "../lib/root-locks";
import { NO_ACCOUNT_MAIL } from "./fixtures/account-mail";

const NOW = Date.parse("2026-12-25T13:32:00Z");
const ALL: AccountMailSwitches = { password: true, twoFactor: true, admins: true, signIns: true, updates: true };

// --- Who is told what ------------------------------------------------------

const account = (id: number, user: string, more: Partial<PanelAccount> = {}): PanelAccount => ({
  id, user, email: `${user}@example.com`, role: "ROLE_USER", active: true, password: `hash-${user}`, twoFactor: null, updatedAt: NOW - 5_000, timezone: "Europe/Berlin", ...more,
});
const anna = account(1, "anna", { role: "ROLE_ADMIN", twoFactor: "secret-a" });
const leo = account(2, "leo", { role: "ROLE_ADMIN" });
const mia = account(3, "mia");
const people = [anna, leo, mia];
const event = (id: number, name: string, by: string, more: Partial<PanelEvent> = {}): PanelEvent => ({ id, name, by, about: "", at: NOW - 5_000, address: "127.0.0.1", agent: "", ...more });

function after(accounts: PanelAccount[], options: { from?: KnownAccounts | null; events?: PanelEvent[]; on?: AccountMailSwitches; keys?: Record<string, string[]> | null; now?: number } = {}) {
  const now = options.now ?? NOW;
  const known = options.from === undefined ? compareAccounts(null, { accounts: people, events: [], passkeys: () => [], now }, ALL).known : options.from;
  return compareAccounts(known, { accounts, events: options.events ?? [], passkeys: ({ user }) => options.keys === null ? null : (options.keys?.[user] ?? []).map((pin) => ({ pin, name: `${pin}'s key` })), now }, options.on ?? ALL);
}
const told = (notices: Notice[]) => notices.map((notice) => `${notice.heading} > ${notice.to.map((to) => to.address).join(" ")}`);

test("the first look only remembers, and nothing changed tells nobody", () => {
  expect(after(people, { from: null }).notices).toEqual([]);
  expect(after(people).notices).toEqual([]);
});

test("a changed password, 2FA or passkey goes to the owner, and to the other administrators when it is an administrator's", () => {
  expect(told(after([anna, leo, { ...mia, password: "new" }]).notices)).toEqual(["Your password was changed > mia@example.com"]);
  expect(told(after([anna, { ...leo, password: "new" }, mia]).notices)).toEqual([
    "Your password was changed > leo@example.com", "leo's password was changed > anna@example.com",
  ]);
  expect(told(after([{ ...anna, twoFactor: null }, leo, mia]).notices)[0]).toBe("Your 2FA was turned off > anna@example.com");
  expect(told(after([{ ...anna, twoFactor: "other" }, leo, mia]).notices)[0]).toBe("Your 2FA was set up again > anna@example.com");
  expect(told(after([anna, leo, { ...mia, twoFactor: "first" }]).notices)).toEqual(["Your 2FA was turned on > mia@example.com"]);
  const passkey = after(people, { keys: { mia: ["pin"] } });
  expect(told(passkey.notices)).toEqual(["Your account got a new passkey > mia@example.com"]);
  const removed = after(people, { from: passkey.known }).notices;
  expect(told(removed)).toEqual(["Your account had a passkey removed > mia@example.com"]);
  expect(passkey.notices[0]!.facts).toEqual([["same", "Same password"], ["none", "No 2FA"], ["new", "New passkey, pin's key"]]);
  expect(removed[0]!.facts).toContainEqual(["gone", "Passkey removed, pin's key"]);
  // A key store that cannot be read is no change, then or once it can be again.
  const unread = after(people, { from: passkey.known, keys: null });
  expect(unread.notices).toEqual([]);
  expect(after(people, { from: unread.known, keys: { mia: ["pin"] } }).notices).toEqual([]);
});

test("an email says nothing about passkeys that were not read, or changed with their switch off", () => {
  const known = after(people, { keys: { mia: ["pin"] } }).known;
  const moved = [anna, leo, { ...mia, password: "new" }];
  const passkeyFact = (options: Parameters<typeof after>[1]) => after(moved, { from: known, ...options }).notices[0]!.facts.find(([, words]) => words.includes("passkey"));
  expect(passkeyFact({ keys: { mia: ["pin"] } })).toEqual(["same", "1 passkey as before"]);
  expect(passkeyFact({ keys: null })).toBeUndefined();
  const quiet = { ...ALL, twoFactor: false };
  expect(passkeyFact({ keys: { mia: ["pin"] }, on: quiet })).toEqual(["same", "1 passkey as before"]);
  expect(passkeyFact({ keys: { mia: ["pin", "another"] }, on: quiet })).toBeUndefined();
});

test("no administrator left is a number without names", () => {
  expect(after([mia]).notices[0]!.facts).toEqual([["gone", "Deleted"], ["same", "0 administrators"]]);
});

test("several changes at once are one email that names each", () => {
  const [own] = after([anna, leo, { ...mia, password: "new", twoFactor: "new", email: "mia@new.example" }]).notices;
  expect(own).toMatchObject({ heading: "3 changes to your account", subject: ["3 changes to your account on", ""], about: "mia", to: [{ address: "mia@new.example" }] });
  expect(own!.facts).toEqual([["new", "New password"], ["new", "New address, mia@new.example"], ["new", "2FA on"]]);
});

test("a changed address is told at the old one too, which keeps getting the account's mail for seven days", () => {
  const moved = { ...leo, email: "intruder@evil.example" };
  const first = after([anna, moved, mia]);
  expect(told(first.notices)).toEqual([
    "Your email address was changed > intruder@evil.example", "Your email address was changed > leo@example.com", "leo's email address was changed > anna@example.com",
  ]);
  const day = 24 * 3600_000;
  const again = after([anna, { ...moved, password: "new" }, mia], { from: first.known, now: NOW + 6 * day });
  expect(told(again.notices)).toContain("Your password was changed > leo@example.com");
  expect(told(after([anna, { ...moved, password: "new" }, mia], { from: first.known, now: NOW + 8 * day }).notices)).not.toContain("Your password was changed > leo@example.com");
  // Back and forth, each address still gets one copy.
  const back = after(people, { from: first.known }).known;
  expect(told(after([anna, moved, mia], { from: back }).notices).filter((line) => line.endsWith("> leo@example.com"))).toHaveLength(1);
  // Changing it over and over does not push the owner's address out.
  let known = first.known;
  for (let turn = 0; turn < 30; turn++) known = after([anna, { ...leo, email: `x${turn}@evil.example` }, mia], { from: known }).known;
  const last = told(after([anna, { ...leo, email: "last@evil.example", password: "new" }, mia], { from: known }).notices).join();
  expect(last).toContain("leo@example.com");
  // Nor does a full list leave out the address just replaced.
  expect(last).toContain("x29@evil.example");
});

test("a new administrator is told to those there were before, whichever way it came about", () => {
  const mike = account(4, "mike", { role: "ROLE_ADMIN" });
  const second = account(5, "eve", { role: "ROLE_ADMIN" });
  const added = after([...people, mike, second], { events: [event(9, "ADMIN_USER_ADD", "leo", { about: "mike" })] }).notices;
  expect(told(added)).toEqual(["mike is now an administrator > anna@example.com leo@example.com", "eve is now an administrator > anna@example.com leo@example.com"]);
  expect(added[0]).toMatchObject({ about: "Added by leo", facts: [["new", "mike@example.com"], ["same", "3 other administrators: anna, leo, eve"]] });
  // Without an event, as after clpctl, nobody is named.
  expect(added[1]!.about).toBe("");
  // Many administrators are a number, not a list.
  const crowd = Array.from({ length: 12 }, (_, index) => account(20 + index, `admin${index}`, { role: "ROLE_ADMIN" }));
  const known = compareAccounts(null, { accounts: [...people, ...crowd], events: [], passkeys: () => [], now: NOW }, ALL).known;
  expect(after([...people, ...crowd, mike], { from: known }).notices[0]!.facts).toEqual([["new", "mike@example.com"], ["same", "14 other administrators"]]);
  expect(told(after([anna, leo, { ...mia, role: "ROLE_ADMIN" }]).notices)).toEqual(["mia is now an administrator > anna@example.com leo@example.com"]);
  expect(after([...people, account(6, "sam")]).notices).toEqual([]);
});

test("removing an administrator does not silence them", () => {
  const gone = ["leo is no longer an administrator > anna@example.com", "You are no longer an administrator > leo@example.com"];
  expect(told(after([anna, mia]).notices)).toEqual(gone);
  expect(told(after([anna, { ...leo, active: false }, mia]).notices)).toEqual(gone);
  expect(told(after([anna, { ...leo, role: "ROLE_USER" }, mia]).notices)).toEqual(gone);
  // One look later than a change of both administrators, each is still told at the address from before.
  const both = told(after([{ ...anna, email: "a@evil.example" }, mia]).notices).join("\n");
  expect(both).toContain("leo is no longer an administrator > a@evil.example anna@example.com");
});

test("each switch stops only its own emails", () => {
  const changed = [{ ...anna, password: "new", twoFactor: null }, leo, mia];
  const only = (on: Partial<AccountMailSwitches>) => told(after(changed, { on: { password: false, twoFactor: false, admins: false, signIns: false, updates: false, ...on } }).notices);
  expect(only({})).toEqual([]);
  expect(only({ password: true })).toEqual(["Your password was changed > anna@example.com"]);
  expect(only({ twoFactor: true })).toEqual(["Your 2FA was turned off > anna@example.com"]);
  expect(only({ admins: true })).toEqual(["2 changes to anna's account > leo@example.com"]);
  // A change nobody is told of is not called unchanged either.
  const facts = (on: Partial<AccountMailSwitches>) => after(changed, { on: { password: false, twoFactor: false, admins: false, signIns: false, updates: false, ...on } }).notices[0]!.facts;
  expect(facts({ password: true })).toEqual([["new", "New password"]]);
  expect(facts({ twoFactor: true })).toEqual([["gone", "2FA off"]]);
});

const FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";

test("a sign-in is told only from a browser the account has not used, and not from its first", () => {
  expect(browserName(FIREFOX)).toBe("Firefox on Windows");
  expect(browserName(SAFARI)).toBe("Safari on iPhone");
  expect(browserName("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0")).toBe("Edge on Linux");
  expect(browserName("\r\nBcc: x")).toBe("An unknown browser");
  const login = (id: number, agent: string, address = "127.0.0.1") => event(id, "LOGIN", "anna", { agent, address });
  // Old sign-ins, read at the first look, are browsers the account knows.
  const known = after(people, { from: null, events: [login(1, FIREFOX)] }).known;
  expect(after(people, { from: known, events: [login(2, FIREFOX.replaceAll("140", "141"))] }).notices).toEqual([]);
  const seen = after(people, { from: known, events: [login(3, SAFARI), login(4, SAFARI)] });
  expect(told(seen.notices)).toEqual(["Sign-in from a new browser > anna@example.com"]);
  expect(seen.notices[0]).toMatchObject({ about: "anna", facts: [["new", "Safari on iPhone"], ["none", "2FA code not entered yet"]] });
  expect(after(people, { from: known, events: [login(3, SAFARI, "203.0.113.9")] }).notices[0]!.facts).toContainEqual(["new", "Safari on iPhone, 203.0.113.9"]);
  expect(after(people, { events: [login(5, FIREFOX)] }).notices).toEqual([]);
  // Off, browsers are still remembered, so switching it on later does not tell of old ones.
  const quiet = after(people, { from: known, events: [login(6, SAFARI)], on: { ...ALL, signIns: false } });
  expect(quiet.notices).toEqual([]);
  expect(after(people, { from: quiet.known, events: [login(7, SAFARI)] }).notices).toEqual([]);
});

// --- The message -----------------------------------------------------------

function decoded(message: string): { headers: string; text: string; html: string } {
  const [headers = "", ...rest] = message.split("\n\n");
  const parts = rest.join("\n\n").split(/^--clp-.*$/m).map((part) => part.split("\n\n")[1]).filter(Boolean).map((body) => Buffer.from(body!, "base64").toString("utf8"));
  return { headers, text: parts[0]!, html: parts[1]! };
}

test("text somebody else chose cannot add a header or HTML", () => {
  const name = "x\r\nBcc: victim@example.net\n\n<script>alert(1)</script>\u202e";
  const { headers, text, html } = decoded(accountMessage({
    subject: [`${name} on`, ""], heading: `${name} is now an administrator`, about: `Added by ${name}`, facts: [["new", name]], at: NOW,
  }, { address: "anna@example.com", timezone: "Europe/Berlin" }, { from: "security@example.com", panel: "panel.example.com", logos: null }, "id@example.com", NOW));
  expect(headers).not.toMatch(/^Bcc:/m);
  expect(headers.match(/^Subject: .*/m)![0]).toContain("x Bcc: victim@example.net");
  expect(headers).toContain('From: "panel.example.com" <security@example.com>\nTo: <anna@example.com>\n');
  expect(headers).toContain("Auto-Submitted: auto-generated");
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;script&gt;");
  expect(text).toContain("\n25 Dec 2026, 14:32 CET · These emails never have links.\n");
  expect(plain("a".repeat(400))).toHaveLength(300);
});

test("a subject in another script is encoded in short words", () => {
  const { headers } = decoded(accountMessage({ subject: ["Привет ".repeat(12), ""], heading: "x", about: "", facts: [], at: NOW },
    { address: "a@example.com", timezone: "nowhere" }, { from: "s@example.com", panel: "panel", logos: null }, "id@example.com", NOW));
  const subject = headers.match(/^Subject: (.*(?:\n .*)*)/m)![1]!;
  expect(subject.split("\n ").every((word) => word.length <= 75 && word.startsWith("=?UTF-8?B?"))).toBe(true);
  expect(Buffer.concat(subject.split("\n ").map((word) => Buffer.from(word.slice(10, -2), "base64"))).toString()).toContain("Привет Привет");
});

const PIXELS = (width: number, height: number, more = 0) => {
  const bytes = Buffer.alloc(24 + more);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.write("IHDR", 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

test("the logo travels inside the email, and the owner's takes CloudPanel's place", () => {
  const written = (logos: MailLogos | null) => accountMessage({ subject: ["x on", ""], heading: "x", about: "anna, changed by leo", facts: [["new", "New password"], ["gone", "2FA off"]], at: NOW },
    { address: "a@example.com", timezone: "Europe/Berlin" }, { from: "s@example.com", panel: "panel.example.com", logos }, "id@example.com", NOW);
  const own = mailLogos(() => null)!;
  expect(own.light.bytes.subarray(1, 4).toString()).toBe("PNG");
  const message = written(own);
  const { text, html } = decoded(message);
  expect(message.match(/^Content-ID: .*$/gm)).toEqual(["Content-ID: <logo@account-mail>", "Content-ID: <logo-dark@account-mail>"]);
  expect(message).toContain('Content-Type: multipart/related; type="text/html"; boundary=');
  expect(html).toContain('src="cid:logo@account-mail"');
  expect(html).toContain('src="cid:logo-dark@account-mail"');
  expect(html).not.toMatch(/https?:|<a /);
  // The panel's name and addresses carry a mark that keeps mail programs from linking them.
  expect(html.match(/panel&zwnj;.example&zwnj;.com/g)).toHaveLength(1);
  expect(html).toContain("anna, changed by leo");
  expect(text).toBe("x\nanna, changed by leo\npanel.example.com\n\n* New password\n* 2FA off\n\n25 Dec 2026, 14:32 CET · These emails never have links.\n");
  expect(Math.max(...message.split("\n").map((each) => each.length))).toBeLessThan(200);

  const png = PIXELS(1000, 200);
  expect(mailLogos(() => [png, png])).toEqual({ light: { bytes: png, width: 150, height: 30 }, inset: 0, alt: "" });
  expect(mailLogos(() => [png, PIXELS(20, 10)])!.dark).toMatchObject({ width: 20, height: 10 });
  // One no mail program shows, one too large, one that is gone and settings that cannot be read leave the panel's name.
  for (const bad of [Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), PIXELS(10, 10, 200_000), PIXELS(0, 0), PIXELS(10, 10).fill(1, 12, 16), null]) expect(mailLogos(() => [png, bad])).toBeNull();
  expect(mailLogos(() => { throw new Error("not trusted"); })).toBeNull();
  const named = written(null);
  expect(named).not.toContain("Content-ID");
  expect(decoded(named).html).toContain("<b>panel&zwnj;.example&zwnj;.com</b>");
  expect(decoded(named).html).not.toContain("CloudPanel");
});

// --- On a server -----------------------------------------------------------

const dirs: string[] = [];
afterEach(() => {
  delete process.env[STEP_UP_ENV];
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Verdict = "sent" | "deferred" | "bounced" | "none";

function box(options: { set?: Partial<AccountMailSettings> | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "clp-account-mail-"));
  dirs.push(dir);
  const uid = process.getuid!();
  const panelDb = join(dir, "db.sq3");
  const db = new Database(panelDb, { create: true });
  db.exec(`CREATE TABLE timezone (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO timezone VALUES (1, 'Europe/Berlin');
    CREATE TABLE user (id INTEGER PRIMARY KEY AUTOINCREMENT, timezone_id INTEGER, updated_at TEXT, user_name TEXT, email TEXT, password TEXT, role TEXT, mfa BOOLEAN, mfa_secret TEXT, status BOOLEAN);
    CREATE TABLE event (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT, user_name TEXT, event_name TEXT, event_data TEXT, source_ip_address TEXT, user_agent TEXT);
    INSERT INTO user VALUES (1, 1, '2026-12-01 10:00:00', 'anna', 'anna@example.com', 'h1', 'ROLE_ADMIN', 0, 's1', 1), (2, 1, '2026-12-01 10:00:00', 'leo', 'leo@example.com', 'h2', 'ROLE_ADMIN', 0, 's2', 1), (3, 1, '2026-12-01 10:00:00', 'mia', 'mia@example.com', 'h3', 'ROLE_USER', 0, 's3', 1);`);
  const world = { verdict: "sent" as Verdict, sendmail: true, refuses: "", timer: false, clock: NOW, mail: [] as { from: string; to: string; message: string }[], log: [] as string[] };
  const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
  const run = (command: string, args: string[], input?: string) => {
    if (command === "journalctl") return ok(world.log.join("\n"));
    if (command === "systemctl") {
      if (args[0] === "restart") world.timer = true;
      if (args[0] === "disable") world.timer = false;
      return args[0] === "is-active" && !world.timer ? { ok: false, stdout: "inactive", stderr: "" } : ok();
    }
    if (!world.sendmail || args.at(-1) === world.refuses) return { ok: false, stdout: "", stderr: "Postfix is down" };
    const queue = `Q${world.mail.length}`;
    const [, , from, , to] = args as [string, string, string, string, string];
    world.mail.push({ from, to, message: input! });
    world.log.push(`x postfix/cleanup[1]: ${queue}: message-id=<${input!.match(/^Message-ID: <(.*)>$/m)![1]}>`);
    if (world.verdict !== "none") world.log.push(`x postfix/smtp[1]: ${queue}: to=<${to}>, relay=mx, delay=1, dsn=2, status=${world.verdict} (the server's words)`);
    return ok();
  };
  const settingsFile = join(dir, "settings.json");
  const units = join(dir, "units");
  mkdirSync(units);
  const tweaks: SystemTweaksOptions = {
    processUid: 0, paths: { settingsFile, lockFile: join(dir, "lock"), configFile: join(dir, "none"), rootUid: uid }, locks: { file: join(dir, "etc/locks.json"), rootUid: uid },
    accountMail: {
      run, now: () => world.clock, panel: "panel.example.com", testWaitMs: 0, version: "2.6.0", smtp: { enabled: false, paths: { stateFile: join(dir, "smtp.json"), lockFile: join(dir, "smtp.lock"), rootUid: uid } },
      paths: { stateFile: join(dir, "account-mail.json"), lockFile: join(dir, "mail.lock"), panelDb, securityKeys: join(dir, "keys"), systemdDir: units, updateAnswer: join(dir, "update-check.json"), rootUid: uid },
    },
  };
  const settings: AccountMailSettings = { password: true, twoFactor: true, admins: true, signIns: false, updates: true, from: "security@example.com", ...options.set };
  if (options.set !== null) writeFileSync(settingsFile, JSON.stringify({ version: 1, accountMail: settings }), { mode: 0o600 });
  return {
    dir, db, world, tweaks, units, settings, settingsFile, stateFile: join(dir, "account-mail.json"),
    look: (seconds = 60) => { world.clock += seconds * 1000; checkAccounts(settings, tweaks.accountMail); },
    /** What the daily check saved. */
    out: (latest: string, urgent = false, version = "2.6.0") => writeFileSync(join(dir, "update-check.json"), JSON.stringify({ version, latest, update: true, urgent }), { mode: 0o644 }),
    saved: () => JSON.parse(readFileSync(settingsFile, "utf8")).accountMail as AccountMailSettings,
    subjects: () => world.mail.map(({ to, message }) => `${to}: ${message.match(/^Subject: (.*)$/m)![1]}`),
  };
}
type Box = ReturnType<typeof box>;

/** Only the mail part of the page's state: the rest of System Tweaks is not in this fixture. */
async function act(b: Box, verb: string, input: unknown): Promise<SystemTweaksState["accountMail"]> {
  return (await executeSystemTweaksAction([verb], { ...b.tweaks, input: JSON.stringify(input) })).accountMail;
}
const sender = { from: "security@example.com", profileId: null, user: "anna" };

test("a change is told once, by one look after it, and the state keeps no secret", () => {
  const b = box();
  b.look();
  expect(b.world.mail).toEqual([]);
  b.db.exec("UPDATE user SET password = 'h3-new', updated_at = '2026-12-25 13:33:30' WHERE id = 3");
  b.look();
  b.look();
  expect(b.subjects()).toEqual(["mia@example.com: Your password on panel.example.com was changed"]);
  expect(b.world.mail[0]!.from).toBe("security@example.com");
  expect(decoded(b.world.mail[0]!.message).text).toContain("\n25 Dec 2026, 14:33 CET · ");
  const kept = readFileSync(b.stateFile, "utf8");
  expect(kept).not.toMatch(/h3|"s1"/);
  expect(statSync(b.stateFile).mode & 0o777).toBe(0o600);
  expect(JSON.parse(kept).mail).toMatchObject([{ title: "Password changed: mia", state: "sent" }]);
  expect(kept).not.toContain("Content-Type");
});

test("an email Postfix does not take is kept and tried again, and one refused is raised in Setup until a later one arrives", () => {
  const b = box();
  b.look();
  b.world.sendmail = false;
  b.db.exec("UPDATE user SET password = 'x' WHERE id = 3");
  b.look();
  expect(JSON.parse(readFileSync(b.stateFile, "utf8")).mail[0]).toMatchObject({ state: "waiting", detail: "Postfix is down" });
  b.world.sendmail = true;
  b.world.verdict = "bounced";
  b.look(120);
  expect(b.world.mail).toHaveLength(1);
  expect(accountMailNeeds(b.settings, b.tweaks.accountMail)).toEqual([
    { title: "An account email did not arrive", reason: "Password changed: mia, to mia@example.com: the server's words", href: "/addons/system-tweaks/#account-emails" },
  ]);
  b.world.verdict = "sent";
  b.db.exec("UPDATE user SET password = 'y' WHERE id = 3");
  b.look();
  expect(accountMailNeeds(b.settings, b.tweaks.accountMail)).toEqual([]);
});

test("one that waits is raised after an hour, and an old address that bounces is not", () => {
  const b = box();
  b.look();
  b.world.verdict = "deferred";
  b.db.exec("UPDATE user SET password = 'x' WHERE id = 3");
  b.look();
  expect(accountMailNeeds(b.settings, b.tweaks.accountMail)).toEqual([]);
  b.look(3700);
  expect(accountMailNeeds(b.settings, b.tweaks.accountMail)).toHaveLength(1);
  const moved = box();
  moved.look();
  moved.world.verdict = "bounced";
  moved.db.exec("UPDATE user SET email = 'mia@new.example' WHERE id = 3");
  moved.look();
  expect(accountMailNeeds(moved.settings, moved.tweaks.accountMail).map((need) => need.reason)).toEqual(["Email address changed: mia, to mia@new.example: the server's words"]);
  expect(undelivered([{ title: "x", to: "a@b.example", at: NOW - 8 * 24 * 3600_000, state: "failed", detail: "" }], NOW)).toEqual([]);
});

test("a panel database that cannot be read tells nobody anything, says so in Setup, and loses no change", () => {
  const b = box();
  b.look();
  b.db.exec("ALTER TABLE user RENAME TO other");
  b.look();
  expect(accountMailNeeds(b.settings, b.tweaks.accountMail)).toEqual([]);
  b.look(900);
  expect(accountMailNeeds(b.settings, b.tweaks.accountMail)[0]!.title).toBe("Account emails have stopped");
  b.db.exec("ALTER TABLE other RENAME TO user; UPDATE user SET password = 'x' WHERE id = 3");
  b.look();
  expect(b.subjects()).toHaveLength(1);
  expect(accountMailNeeds(b.settings, b.tweaks.accountMail)).toEqual([]);
  b.db.exec("DELETE FROM user");
  b.look();
  expect(b.subjects()).toHaveLength(1);
});

test("an address mail cannot go to is not handed to Postfix", () => {
  const b = box();
  b.look();
  b.db.exec("UPDATE user SET email = '-oQ/tmp x@example.com', password = 'x' WHERE id = 3");
  b.look();
  expect(b.world.mail.map(({ to }) => to)).toEqual(["mia@example.com"]);
});

test("the first test that is accepted sets it up, with all but sign-ins on", async () => {
  const b = box({ set: null });
  await expect(act(b, "set-account-mail", { signIns: true })).rejects.toThrow("send yourself a test first");
  b.world.verdict = "bounced";
  await expect(act(b, "set-account-mail-sender", sender)).rejects.toThrow("The test was refused, so nothing was saved: the server's words");
  b.world.verdict = "none";
  await expect(act(b, "set-account-mail-sender", sender)).rejects.toThrow("not accepted in time");
  expect(existsSync(b.settingsFile)).toBe(false);
  expect(existsSync(join(b.units, "clp-addons-account-mail.timer"))).toBe(false);
  b.world.verdict = "sent";
  await expect(act(b, "set-account-mail-sender", { ...sender, user: "mia" })).rejects.toThrow("the administrator who asks");
  const state = await act(b, "set-account-mail-sender", sender);
  expect(state).toMatchObject({ from: "security@example.com", password: true, twoFactor: true, admins: true, signIns: false, updates: true, running: true, testTo: { anna: "anna@example.com", leo: "leo@example.com" }, mail: [{ title: "Test", to: "anna@example.com", state: "sent" }] });
  expect(readFileSync(join(b.units, "clp-addons-account-mail.service"), "utf8")).toContain("ExecStart=/usr/local/bin/clp-addons account-mail\n");
  // What changed before it was on stays untold.
  b.look();
  expect(b.subjects().at(-1)).toContain("Account emails work on panel.example.com");
});

test("switching one off first sends what was still untold, then tells every administrator", async () => {
  const b = box();
  b.look();
  b.world.timer = true;
  b.db.exec("UPDATE user SET password = 'x' WHERE id = 3");
  await act(b, "set-account-mail", { password: false, admins: false, twoFactor: false, updates: false });
  const [first, ...rest] = b.subjects();
  expect(first).toBe("mia@example.com: Your password on panel.example.com was changed");
  expect(rest.sort()).toEqual([
    "anna@example.com: Account emails were switched off on panel.example.com", "leo@example.com: Account emails were switched off on panel.example.com",
  ]);
  expect(b.saved()).toMatchObject({ password: false, admins: false });
  expect(existsSync(join(b.units, "clp-addons-account-mail.timer"))).toBe(false);
});

test("what the administrators cannot be told first does not happen", async () => {
  const b = box();
  b.look();
  b.world.sendmail = false;
  b.db.exec("UPDATE user SET password = 'x' WHERE id = 3");
  await expect(act(b, "set-account-mail", { admins: false })).rejects.toThrow("The administrators could not be told first, so nothing was changed: Postfix is down");
  await expect(act(b, "set-account-mail-sender", { ...sender, from: "other@example.com" })).rejects.toThrow("could not be told first");
  expect(b.saved()).toMatchObject({ admins: true, from: "security@example.com" });
  // What did change is still told, and what did not is not.
  b.world.sendmail = true;
  b.look(3700);
  expect(b.subjects()).toEqual(["mia@example.com: Your password on panel.example.com was changed"]);
});

test("an email on its last try holds a change back too", async () => {
  const b = box();
  b.look();
  b.world.refuses = "mia@example.com";
  b.db.exec("UPDATE user SET password = 'x' WHERE id = 3");
  b.look();
  const state = JSON.parse(readFileSync(b.stateFile, "utf8"));
  state.mail[0].tries = 9;
  writeFileSync(b.stateFile, JSON.stringify(state), { mode: 0o600 });
  await expect(act(b, "set-account-mail", { admins: false })).rejects.toThrow("could not be told first");
  expect(b.saved().admins).toBe(true);
  b.world.refuses = "";
  b.look(3700);
  expect(b.subjects().at(-1)).toBe("mia@example.com: Your password on panel.example.com was changed");
});

test("another sender is announced with every email switched off too", async () => {
  const b = box({ set: { password: false, twoFactor: false, admins: false, updates: false } });
  await act(b, "set-account-mail-sender", { ...sender, from: "other@example.com" });
  expect(b.subjects().filter((line) => line.includes("are being changed")).sort()).toEqual([
    "anna@example.com: Account emails are being changed on panel.example.com", "leo@example.com: Account emails are being changed on panel.example.com",
  ]);
  expect(b.saved().from).toBe("other@example.com");
});

test("a test that is not accepted puts back the sender there was", async () => {
  const b = box();
  b.look();
  await act(b, "set-account-mail-sender", sender);
  const smtp = () => JSON.parse(readFileSync(join(b.dir, "smtp.json"), "utf8")).server;
  expect(smtp()).toEqual({ address: "security@example.com", profileId: null });
  b.world.verdict = "bounced";
  await expect(act(b, "set-account-mail-sender", { ...sender, from: "other@example.com" })).rejects.toThrow("The test was refused");
  expect(smtp().address).toBe("security@example.com");
  expect(b.saved().from).toBe("security@example.com");
});

test("another sender needs step-up, tells the administrators through the old one, and root's lock holds it", async () => {
  const b = box();
  b.look();
  process.env[STEP_UP_ENV] = JSON.stringify({ error: "Confirm with your 2FA code", data: { stepUp: true } });
  await expect(act(b, "set-account-mail-sender", { ...sender, from: "other@example.com" })).rejects.toThrow("Confirm with your 2FA code");
  expect(b.world.mail).toEqual([]);
  // A test from the sender there is changes nothing, so it asks nothing.
  await act(b, "set-account-mail-sender", sender);
  expect(b.world.mail).toHaveLength(1);
  process.env[STEP_UP_ENV] = "1";
  await act(b, "set-account-mail-sender", { ...sender, from: "other@example.com" });
  expect(b.world.mail.slice(1).map(({ from, to }) => `${from} ${to}`).sort()).toEqual(["other@example.com anna@example.com", "security@example.com anna@example.com", "security@example.com leo@example.com"]);
  writeLockedAddons(["system-tweaks"], b.tweaks.locks!.file, process.getuid!());
  await expect(act(b, "set-account-mail-sender", sender)).rejects.toThrow("root has locked system-tweaks");
  await expect(act(b, "set-account-mail", { password: false })).rejects.toThrow("root has locked system-tweaks");
  await act(b, "set-account-mail", { signIns: true });
  expect(b.saved().signIns).toBe(true);
});

test("an owner is told once there is a sender and one of their two emails is on", () => {
  const on = { password: true, twoFactor: false, admins: true, signIns: true, updates: true, from: "security@example.com" };
  expect(tellsOwners(on)).toBe(true);
  expect(tellsOwners({ ...on, password: false })).toBe(false);
  expect(tellsOwners({ ...on, from: "" })).toBe(false);
});

test("disabling System Tweaks tells the administrators and takes the timer away; enabling starts from the accounts as they are then", () => {
  const b = box();
  b.look();
  const ctx = { options: b.tweaks, settings: { accountMail: b.settings }, save: () => {} };
  ACCOUNT_MAIL_TWEAK.repair.timer.run(ctx);
  expect(ACCOUNT_MAIL_TWEAK.repair.timer.run(ctx)).toBe(false);
  ACCOUNT_MAIL_TWEAK.withdraw.run(ctx);
  expect(decoded(b.world.mail[0]!.message).text).toContain("* System Tweaks was disabled");
  expect(b.world.timer).toBe(false);
  expect(existsSync(join(b.units, "clp-addons-account-mail.service"))).toBe(false);
  b.db.exec("UPDATE user SET password = 'x' WHERE id = 3");
  ACCOUNT_MAIL_TWEAK.restore.run(ctx);
  expect(b.world.timer).toBe(true);
  b.look();
  expect(b.world.mail).toHaveLength(2);
  // The installer running again on an enabled addon forgets nothing it has not told.
  b.db.exec("UPDATE user SET password = 'y' WHERE id = 3");
  ACCOUNT_MAIL_TWEAK.restore.run(ctx);
  b.look();
  expect(b.subjects().at(-1)).toBe("mia@example.com: Your password on panel.example.com was changed");
});

test("a finished release newer than every one told or installed is told, and an urgent one whatever its number", () => {
  const out = (latest: string, urgent = false) => ({ version: "2.6.0", latest, update: true, urgent });
  const untoldRelease = (saved: ReturnType<typeof out>, known: Release[]) => untold(saved, "2.6.0", known);
  const known = [{ version: "2.7.0", urgent: false }, { version: "2.6.0", urgent: false }];
  expect(untoldRelease(out("2.6.0"), [])).toBeNull();
  expect(untoldRelease({ ...out("2.7.0"), update: false }, [])).toBeNull();
  // Going back from a release candidate silences nothing.
  expect(untoldRelease(out("2.6.1"), [{ version: "2.7.0-rc.1", urgent: false }])).toEqual({ version: "2.6.1", urgent: false });
  // Urgent for 2.6.0, but 2.6.1 may have the fix.
  expect(untold(out("2.7.0", true), "2.6.1", [])).toBeNull();
  expect(untoldRelease(out("2.7.0"), [])).toEqual({ version: "2.7.0", urgent: false });
  expect(untoldRelease(out("2.7.0"), known)).toBeNull();
  expect(untoldRelease(out("2.6.1"), known)).toBeNull();
  expect(untoldRelease(out("2.8.0-rc.1"), known)).toBeNull();
  expect(untoldRelease(out("2.10.0"), known)).toEqual({ version: "2.10.0", urgent: false });
  expect(untoldRelease(out("2.7.0", true), known)).toEqual({ version: "2.7.0", urgent: true });
  // 2.7.0 was held back again, and 2.6.1 is the fix.
  const fix = untoldRelease(out("2.6.1", true), known)!;
  expect(fix).toEqual({ version: "2.6.1", urgent: true });
  const after = withRelease(known, fix);
  for (const answer of [out("2.6.1", true), out("2.6.1"), out("2.7.0")]) expect(untoldRelease(answer, after)).toBeNull();
  expect(withRelease(known, { version: "2.7.0", urgent: true })).toEqual([{ version: "2.7.0", urgent: true }, { version: "2.6.0", urgent: false }]);
  const urgent = releaseNotice({ version: "2.7.0", urgent: true }, "2.6.0", [], NOW);
  expect([urgent.title, urgent.heading]).toEqual(["Urgent update: 2.7.0", "Urgent update for CloudPanel Addons"]);
  const written = (urgent: boolean) => decoded(accountMessage(releaseNotice({ version: "2.7.0", urgent }, "2.6.0", [], NOW), { address: "anna@example.com", timezone: "Europe/Berlin" },
    { from: "security@example.com", panel: "panel.example.com", logos: null }, "id@example.com", NOW)).html;
  expect(written(true)).toMatch(/<span class="warn"[^>]*>Urgent update<\/span> for CloudPanel Addons<\/h1>/);
  expect(written(false)).not.toContain('class="warn"');
  for (const words of ["2&zwnj;.6&zwnj;.0", "<b>2&zwnj;.7&zwnj;.0</b>", "Sign in and click <b>Update</b> at the top", "clp-addons update"]) expect(written(false)).toContain(words);
  expect(written(false)).not.toMatch(/https?:|<a /);
});

test("an administrator who has the address another one had is told of a release", () => {
  const b = box();
  b.db.exec("UPDATE user SET email = 'anna@example.com' WHERE id = 2");
  b.look();
  b.db.exec("UPDATE user SET email = 'leo@new.example' WHERE id = 2");
  b.look();
  b.world.mail.length = 0;
  b.out("2.7.0");
  b.look();
  expect(b.world.mail.map(({ to }) => to).sort()).toEqual(["anna@example.com", "leo@new.example"]);
});

test("the first look only remembers the release that is out", () => {
  const b = box();
  b.out("2.7.0");
  b.look();
  b.look();
  expect(b.subjects()).toEqual([]);
});

test("a release that was told is not told again after the emails were off", async () => {
  const b = box({ set: { password: false, twoFactor: false, admins: false } });
  b.look();
  b.out("2.7.0");
  b.look();
  expect(b.subjects()).toHaveLength(2);
  await act(b, "set-account-mail", { updates: false });
  b.out("2.6.0");
  await act(b, "set-account-mail", { updates: true });
  b.out("2.7.0");
  b.world.mail.length = 0;
  b.world.clock += 60_000;
  checkAccounts(b.saved(), b.tweaks.accountMail);
  expect(b.subjects()).toEqual([]);
});

test("a server that goes back to an older version is not told of the one it had", () => {
  const b = box();
  b.tweaks.accountMail!.version = "2.7.0";
  b.out("2.7.0", false, "2.7.0");
  b.look();
  b.tweaks.accountMail!.version = "2.6.0";
  b.look();
  b.out("2.7.0");
  b.look();
  expect(b.subjects()).toEqual([]);
});

test("a release that is out when its switch goes on is not told, with CloudPanel's accounts unreadable too", async () => {
  const b = box({ set: { password: false, twoFactor: false, admins: false, updates: false } });
  b.out("2.7.0");
  b.db.exec("ALTER TABLE user RENAME TO other");
  await act(b, "set-account-mail", { updates: true });
  const look = () => { b.world.clock += 60_000; checkAccounts(b.saved(), b.tweaks.accountMail); };
  b.out("2.8.0");
  look();
  expect(b.subjects()).toEqual([]);
  b.db.exec("ALTER TABLE other RENAME TO user");
  look();
  look();
  expect(b.subjects().map((line) => line.split(" of ")[0]).sort()).toEqual(["anna@example.com: New version 2.8.0", "leo@example.com: New version 2.8.0"]);
});

test("an administrator disabled just before CloudPanel's accounts became unreadable is not told of a release", () => {
  const b = box();
  b.look();
  b.db.exec("UPDATE user SET status = 0 WHERE id = 2");
  b.db.exec("ALTER TABLE user RENAME TO other");
  b.out("2.7.0");
  b.look();
  expect(b.subjects()).toEqual([]);
  b.db.exec("ALTER TABLE other RENAME TO user");
  b.look();
  b.look();
  expect(b.subjects().filter((line) => line.includes("New version"))).toEqual(["anna@example.com: New version 2.7.0 of the addons on panel.example.com"]);
});

test("settings from before the emails about new versions keep them off only with every other email off", () => {
  const read = (accountMail: Record<string, unknown>) => {
    const settings: { accountMail: AccountMailSettings } = structuredClone(ACCOUNT_MAIL_TWEAK.defaults);
    ACCOUNT_MAIL_TWEAK.read({ accountMail }, settings);
    return settings.accountMail.updates;
  };
  const off = { password: false, twoFactor: false, admins: false, signIns: false, from: "security@example.com" };
  expect(read(off)).toBe(false);
  expect(read({ ...off, updates: true })).toBe(true);
  expect(read({ ...off, signIns: true })).toBe(true);
  expect(read({ from: "security@example.com" })).toBe(true);
});

test("a new release is told to administrators only, one email each, and not to an address somebody left", () => {
  const b = box();
  b.look();
  b.db.exec("UPDATE user SET email = 'leo@new.example' WHERE id = 2");
  b.look();
  b.world.mail.length = 0;
  b.out("2.7.0");
  b.look();
  b.look();
  expect(b.subjects().sort()).toEqual(["anna@example.com: New version 2.7.0 of the addons on panel.example.com", "leo@new.example: New version 2.7.0 of the addons on panel.example.com"]);
  const { text } = decoded(b.world.mail[0]!.message);
  expect(text).toContain("New version of CloudPanel Addons");
  expect(text).toContain("This server has 2.6.0. New: 2.7.0.");
  expect(text).toContain("As root: clp-addons update");
});

test("a release from before the emails or their switch were on is not told", async () => {
  const b = box({ set: { updates: false } });
  b.look();
  b.out("2.7.0");
  b.look();
  await act(b, "set-account-mail", { updates: true });
  const on = () => { b.world.clock += 60_000; checkAccounts(b.saved(), b.tweaks.accountMail); };
  on();
  expect(b.subjects()).toEqual([]);
  b.out("2.8.0");
  on();
  expect(b.subjects()).toHaveLength(2);
  const late = box({ set: null });
  late.out("2.7.0");
  await act(late, "set-account-mail-sender", sender);
  checkAccounts(late.saved(), late.tweaks.accountMail);
  expect(late.subjects()).toEqual(["anna@example.com: Account emails work on panel.example.com"]);
});

test("the page is one card until a test was accepted, then says what does not work", () => {
  const card = (state: Partial<SystemTweaksState["accountMail"]>) => accountMailCards({ ...NO_ACCOUNT_MAIL, ...state }, false, NOW);
  expect(card({})).toContain("Send me a test and turn on");
  expect(card({})).toContain("An example email");
  expect(card({})).toContain("The test goes to your CloudPanel email address.");
  const own = accountMailCards({ ...NO_ACCOUNT_MAIL, testTo: { anna: "<anna>@example.com" } }, false, NOW, "anna");
  expect(own).toContain("The test goes to &lt;anna&gt;@example.com.");
  expect(accountMailCards(NO_ACCOUNT_MAIL, false, NOW, "constructor")).toContain("your CloudPanel email address");
  expect(card({})).not.toContain("setAccountMail(this)");
  const on = { from: "security@example.com", running: true };
  expect(card(on)).toContain("Save and send me a test");
  expect(card(on)).not.toContain("An example email");
  expect(card(on)).not.toContain("st-status");
  expect(card(on)).toContain("From security@example.com through this server");
  expect(card(on)).not.toContain("<h2>Sent</h2>");
  expect(card({ ...on, profileId: "p", profiles: [{ id: "p", name: "<Post>" }] })).toContain("through &lt;Post&gt;</span>");
  expect(card({ ...on, running: false })).toContain("Not applied");
  expect(card({ ...on, problem: "no such table: user" })).toContain("no change is noticed");
  expect(card({ ...on, relayOff: true })).toContain("SMTP Relay is off");
  const failed = card({ ...on, mail: [{ title: "Password changed: <b>", to: "leo@example.com", at: NOW, state: "failed", detail: "550 <no>" }] });
  expect(failed).toContain("Not delivered");
  expect(failed).toContain("Password changed: &lt;b&gt;");
  expect(failed).toContain("550 &lt;no&gt;");
  const detail = "host mx.example.net[203.0.113.25] said: 550 User unknown (in reply to RCPT TO command)";
  expect(card({ ...on, mail: [{ title: "Test", to: "leo@example.com", at: NOW, state: "failed", detail }] })).toContain(`title="${detail}">550 User unknown</span>`);
  expect(card({ ...on, mail: [{ title: "Test", to: "leo@example.com", at: NOW, state: "sent", detail }] })).not.toContain("User unknown");
});

test("under root's lock an account email that is on cannot be switched off on the page", () => {
  const html = accountMailCards({ ...NO_ACCOUNT_MAIL, from: "security@example.com", running: true, password: true, signIns: false }, true, NOW);
  const disabled = (key: string) => new RegExp(`data-setting="${key}"[^>]*disabled`).test(html);
  expect([disabled("password"), disabled("signIns")]).toEqual([true, false]);
});

test("the example email shows an owner's logo only where an email can", () => {
  const logos = (kind: string) => ({ header: [`/a.${kind}`, `/b.${kind}`] as [string, string], mark: null, favicon: "" });
  expect(exampleLogo(null)).toContain("<svg");
  expect(exampleLogo(logos("png"))).toContain('src="/a.png"');
  expect(exampleLogo(logos("svg"))).toBe("<b>panel.example.com</b>");
  // The picture for phones stands in for a missing header logo, never beside one.
  expect(exampleLogo({ ...logos("png"), header: null, mark: ["/m.png", "/m.png"] })).toContain('src="/m.png"');
  expect(exampleLogo({ ...logos("png"), mark: ["/m.svg", "/m.svg"] })).not.toContain("/m.svg");
});
