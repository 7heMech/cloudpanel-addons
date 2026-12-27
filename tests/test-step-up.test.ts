// Step-up: switching a protection off from the panel needs a fresh second
// factor from that session, and a factor or administrator under a day old
// does not count.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAuthActionServer } from "../cli/auth-action";
import { actionItems, setupView } from "../manager/setup";
import { ADDON_VERBS } from "../lib/gateway-protocol";
import { acquireFileLockSync } from "../lib/file-lock";
import { ACCESS_STEP_UP_WORDING, lockDirection, STEP_UP_PROMPT, stepUpHeld, weakens } from "../lib/root-locks";
import { migrateLegacyFactorState, totp } from "../addons/security-keys/second-factor";
import { passkeyPin } from "../addons/security-keys/sign-ins";
import {
  NEW_FACTOR_MS, observeFactors, personalStepUpNotice, resetStepUp, rootCommandFor, seedLedger, seedsTrusted, STEP_UP_TTL_MS, stepUpAuth,
  stepUpListing, stepUpNotices, stepUpRefusal, stepUpRefusalAsync, trustStepUp, type StepUpPaths,
} from "../manager/step-up";

const uid = process.getuid?.() ?? 0;
const base = realpathSync(mkdtempSync(`${tmpdir()}/step-up-`));
const SECRET = "JBSWY3DPEHPK3PXP";
const USER = "redacted_user";
/** CloudPanel's sign-in stamp in the session fixture. */
const SIGNED_IN = 1893455900;
const binding = (session: string) => createHash("sha256").update(session).digest("hex");
const hold = (session: string, signedIn: number | null = SIGNED_IN) => ({ binding: binding(session), signedIn });
let paths: StepUpPaths;

afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeEach(() => {
  rmSync(`${base}/box`, { recursive: true, force: true });
  mkdirSync(`${base}/box/state`, { recursive: true });
  chmodSync(`${base}/box/state`, 0o755);
  mkdirSync(`${base}/box/sessions`);
  const session = readFileSync(join(import.meta.dir, "fixtures/session/authenticated.txt"), "utf8")
    .split(/\r?\n/).filter((line) => line.length > 0 && !line.startsWith("#")).join("");
  for (const id of ["live", "other"]) writeFileSync(`${base}/box/sessions/sess_${id}`, session);
  const db = new Database(`${base}/box/panel.sqlite`);
  db.run("CREATE TABLE user (id INTEGER, user_name TEXT, role TEXT, status INTEGER, mfa INTEGER, mfa_secret TEXT, password TEXT DEFAULT 'REDACTED_PASSWORD')");
  db.query("INSERT INTO user (id, user_name, role, status, mfa, mfa_secret) VALUES (?, ?, ?, ?, ?, ?)").run(1, USER, "ROLE_ADMIN", 1, 1, SECRET);
  db.close();
  paths = {
    panelDb: `${base}/box/panel.sqlite`,
    ledger: `${base}/box/state/step-up/factors.json`,
    lock: `${base}/box/locks/step-up.lock`,
    securityKeys: `${base}/box/security-keys`,
    factors: { dir: `${base}/box/state/second-factor`, lock: `${base}/box/locks/factor.lock`, securityKeys: `${base}/box/security-keys.conf` },
    rootUid: uid,
  };
  seedLedger(paths);
});

/** The ledger as the first install or update leaves it: every current factor trusted. */
function seedAgain(now = Date.now()): void {
  rmSync(dirname(paths.ledger), { recursive: true, force: true });
  seedLedger(paths, now);
}

function change(sql: string, ...values: (string | number)[]): void {
  const db = new Database(paths.panelDb);
  db.query(sql).run(...values);
  db.close();
}

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const publicKey = (x: string) => ({ alg: -7, jwk: { kty: "EC", crv: "P-256", x, y: "y" } });

/** Security Keys' store with these keys, each under the public key `keyOf` names, registered when `createdAt` says. */
function passkeys(keys: string[], keyOf: (id: string) => string = (id) => id, createdAt: (id: string) => string = () => ""): void {
  mkdirSync(paths.securityKeys, { recursive: true });
  const file = `${paths.securityKeys}/credentials.json`;
  rmSync(file, { force: true });
  const stored = keys.map((id) => ({
    id, name: id, publicKey: publicKey(keyOf(id)), origin: "https://panel.example.com", signCount: 0, synced: false, createdAt: createdAt(id), lastUsedAt: null,
  }));
  writeFileSync(file, JSON.stringify({ version: 1, users: { [USER]: { userId: 1, handle: "h", keys: stored } } }), { mode: 0o600 });
}

/** Passes step-up for `session` with the code the app shows now. */
function confirm(session = "live", now = Date.now()): unknown {
  const { challenge } = stepUpAuth("options", USER, { ...hold(session), seen: 1 }, {}, paths, now) as { challenge: string };
  return stepUpAuth("verify", USER, { ...hold(session), seen: 1 }, { challenge, code: totp(SECRET, Math.floor(now / 30_000)) }, paths, now);
}

async function ask(request: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<{ reply: any; argv: string[] | null; env: Record<string, string> }> {
  let argv: string[] | null = null;
  let env: Record<string, string> = {};
  const spawn = ((args: string[], options: Record<string, unknown>) => {
    argv = args;
    env = options.env as Record<string, string>;
    return Bun.spawn(["echo", '{"ok":true}'], options as never);
  }) as unknown as typeof Bun.spawn;
  const socketPath = `${base}/gw-${Math.random().toString(36).slice(2)}.sock`;
  const server = createAuthActionServer({
    enforcePeer: false, sessionDir: `${base}/box/sessions`, ownerUid: uid, panelDb: paths.panelDb, spawn, stepUpPaths: paths,
    locks: { file: `${base}/box/missing/locks.json`, rootUid: uid }, ...extra,
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    let received = "";
    const done = Promise.withResolvers<void>();
    const socket = await Bun.connect({
      unix: socketPath,
      socket: {
        data(_s, chunk) { received += Buffer.from(chunk).toString("utf8"); },
        close() { done.resolve(); },
        error() {},
      },
    });
    socket.write(JSON.stringify(request) + "\n");
    await done.promise;
    return { reply: JSON.parse(received), argv, env };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const realIpOff = { kind: "action", addon: "system-tweaks", verb: "set-real-ip", input: '{"enabled":false}', sessionId: "live" };

test("every verb a lock holds needs step-up for what the lock would refuse", () => {
  for (const [addon, verbs] of Object.entries(ADDON_VERBS)) {
    for (const verb of Object.keys(verbs)) {
      const direction = lockDirection(addon, verb);
      if (direction === "on") expect(weakens(addon, verb, [], '{"enabled":false}')).toBe("yes");
      if (direction === "newer") expect(weakens(addon, verb, [], '{"php":"8.1"}')).toBe("action");
    }
  }
});

test("only switching off needs step-up", () => {
  expect(weakens("system-tweaks", "set-real-ip", [], '{"enabled":true}')).toBe("no");
  expect(weakens("system-tweaks", "set-login-jails", [], '{"panel":true,"ssh":false}')).toBe("yes");
  expect(weakens("system-tweaks", "set-real-ip", [], undefined)).toBe("yes");
  expect(weakens("system-tweaks", "set-updates", [], '{"enabled":false}')).toBe("yes");
  expect(weakens("system-tweaks", "set-updates", [], '{"nginx":false}')).toBe("yes");
  expect(weakens("system-tweaks", "set-updates", [], '{"enabled":"false"}')).toBe("yes");
  expect(weakens("system-tweaks", "set-updates", [], '{"schedule":"daily","enabled":false}')).toBe("yes");
  expect(weakens("system-tweaks", "set-updates", [], "not json")).toBe("yes");
  expect(weakens("system-tweaks", "set-updates", [], '{"enabled":true}')).toBe("no");
  expect(weakens("system-tweaks", "set-updates", [], '{"schedule":"daily"}')).toBe("no");
  expect(weakens("system-tweaks", "set-updates", [], '{"reboot":false,"rebootTime":"03:00"}')).toBe("no");
  expect(weakens("firewall", "hetzner-switch", ["--enabled", "yes"], "{}")).toBe("no");
  expect(weakens("firewall", "hetzner-switch", ["--enabled", "no"], "{}")).toBe("yes");
  // Only root knows the level in force, so it decides whether a choice lowers Panel access.
  expect(weakens("firewall", "panel-gate-switch", ["--level", "access"], "{}")).toBe("action");
  expect(weakens("firewall", "panel-gate-switch", ["--level", "open"], "{}")).toBe("action");
  expect(weakens("firewall", "set", ["--enabled", "no"], '{"domains":["a.example"]}')).toBe("yes");
  expect(weakens("firewall", "set", ["--enabled", "yes"], '{"domains":["a.example"]}')).toBe("no");
  expect(weakens("firewall", "policy", ["--enabled", "no"], undefined)).toBe("yes");
  expect(weakens("firewall", "policy", ["--enabled", "yes"], undefined)).toBe("no");
  expect(weakens("manager", "disable", ["--addon=system-tweaks"], undefined)).toBe("yes");
  expect(weakens("manager", "disable", ["--addon", "firewall"], undefined)).toBe("yes");
  expect(weakens("manager", "disable", ["--addon=dns"], undefined)).toBe("no");
  expect(weakens("manager", "disable", ["--addon=dns", "--addon=git", "--addon=system-tweaks"], undefined)).toBe("yes");
  expect(weakens("manager", "disable", ["--addon=dns", "--addon=git"], undefined)).toBe("no");
  expect(weakens("manager", "enable", ["--addon=system-tweaks"], undefined)).toBe("no");
  expect(weakens("manager", "enable", ["--addon=dns", "--addon=system-tweaks"], undefined)).toBe("no");
  expect(weakens("manager", "access-save", [], "{}")).toBe("action");
});

test("the gateway refuses switching off without a fresh step-up, and asks for the prompt", async () => {
  const { reply, argv } = await ask(realIpOff);
  expect(reply).toEqual({ ok: false, error: STEP_UP_PROMPT, data: { stepUp: true } });
  expect(argv).toBeNull();
  // Without the session that asks, nothing can pass.
  expect((await ask({ ...realIpOff, sessionId: undefined })).reply.error).toBe("Switching this off needs the panel session that asks for it.");
  expect((await ask({ ...realIpOff, sessionId: "gone" })).argv).toBeNull();
  // Disabling an addon root could lock asks too.
  expect((await ask({ kind: "action", addon: "manager", verb: "disable", args: ["--addon=firewall"], sessionId: "live" })).reply.data).toEqual({ stepUp: true });
  // Among several, one is enough, wherever it is.
  for (const names of [["firewall", "dns"], ["dns", "firewall"]]) {
    const several = await ask({ kind: "action", addon: "manager", verb: "disable", args: names.map((name) => `--addon=${name}`), sessionId: "live" });
    expect(several.reply).toEqual({ ok: false, error: STEP_UP_PROMPT, data: { stepUp: true } });
    expect(several.argv).toBeNull();
  }
});

test("switching SMTP Relay off asks only while account emails go through it", async () => {
  const stateFile = `${base}/box/smtp.json`;
  const off = { kind: "action", addon: "manager", verb: "disable", args: ["--addon=dns", "--addon=smtp"], sessionId: "live" };
  const smtp = { smtp: { enabled: true, paths: { stateFile, rootUid: uid } } };
  const policy = (profileId: string | null) => writeFileSync(stateFile, JSON.stringify({
    version: 2, defaultProfileId: null, assignments: {}, grants: {}, knownSiteIds: [],
    profiles: [{ id: "post", name: "Post", relay: { host: "smtp.example.com", port: 587, username: "u", password: "p" }, sender: "{from.local}@{site}" }],
    server: { address: "security@example.com", profileId },
  }), { mode: 0o600 });
  policy(null);
  expect((await ask(off, smtp)).argv).not.toBeNull();
  policy("post");
  const held = await ask(off, smtp);
  expect(held.reply).toEqual({ ok: false, error: STEP_UP_PROMPT, data: { stepUp: true } });
  expect(held.argv).toBeNull();
  confirm();
  expect((await ask(off, smtp)).argv).not.toBeNull();
});

test("automatic updates and Cloudflare-only sites ask only when switched off, on the one-shot path alone", async () => {
  const updatesOff = { kind: "action", addon: "system-tweaks", verb: "set-updates", input: '{"enabled":false}', sessionId: "live" };
  const sitesOff = { kind: "action", addon: "firewall", verb: "set", args: ["--enabled", "no"], input: '{"domains":["a.example"]}', sessionId: "live" };
  const policyOff = { kind: "action", addon: "firewall", verb: "policy", args: ["--enabled", "no"], sessionId: "live" };
  for (const request of [updatesOff, sitesOff, policyOff]) {
    const { reply, argv } = await ask(request);
    expect(reply).toEqual({ ok: false, error: STEP_UP_PROMPT, data: { stepUp: true } });
    expect(argv).toBeNull();
    expect((await ask({ ...request, kind: "stream-action" })).reply).toEqual({ ok: false, error: "invalid verb" });
  }
  expect((await ask({ ...updatesOff, input: '{"schedule":"6h"}', sessionId: undefined })).argv).not.toBeNull();
  expect((await ask({ ...updatesOff, input: '{"reboot":false}', sessionId: undefined })).argv).not.toBeNull();
  expect((await ask({ ...sitesOff, args: ["--enabled", "yes"], sessionId: undefined })).argv).not.toBeNull();
  expect((await ask({ ...policyOff, args: ["--enabled", "yes"], sessionId: undefined })).argv).not.toBeNull();
  expect(confirm()).toMatchObject({ until: expect.any(Number) });
  expect((await ask(updatesOff)).argv!.slice(1)).toEqual(["action", "system-tweaks", "set-updates"]);
  expect((await ask(sitesOff)).argv!.slice(1)).toEqual(["action", "firewall", "set", "--enabled", "no"]);
  expect((await ask(policyOff)).argv!.slice(1)).toEqual(["action", "firewall", "policy", "--enabled", "no"]);
});

test("switching on never asks, with or without a session", async () => {
  expect((await ask({ ...realIpOff, input: '{"enabled":true}', sessionId: undefined })).argv).not.toBeNull();
  // Only root knows whether a level raises Panel access, so the gateway runs it and hands on the refusal for a lowering.
  const panelAccess = await ask({ kind: "action", addon: "firewall", verb: "panel-gate-switch", args: ["--level", "access"], input: "{}" });
  expect(panelAccess.argv).not.toBeNull();
  expect(stepUpHeld(panelAccess.env)?.message).toBe("Lowering this protection needs the panel session that asks for it.");
  expect((await ask({ kind: "action", addon: "manager", verb: "disable", args: ["--addon=dns"] })).argv).not.toBeNull();
  // A session on any other admin verb is still refused rather than ignored.
  expect((await ask({ kind: "action", addon: "system-tweaks", verb: "state", sessionId: "live" })).reply).toEqual({ ok: false, error: "invalid verb" });
});

test("a step-up holds for five minutes, for the session that passed it only", async () => {
  expect(confirm()).toMatchObject({ until: expect.any(Number) });
  const { reply, argv } = await ask(realIpOff);
  expect(reply).toEqual({ ok: true });
  expect(argv!.slice(1)).toEqual(["action", "system-tweaks", "set-real-ip"]);
  // The same account's other session has not passed it.
  expect((await ask({ ...realIpOff, sessionId: "other" })).reply.data).toEqual({ stepUp: true });
  const now = Date.now();
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now + STEP_UP_TTL_MS - 1_000)).toBeNull();
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now + STEP_UP_TTL_MS + 1_000)?.data).toEqual({ stepUp: true });
});

for (const [label, act] of [
  ["root resets the ledger", (now: number) => resetStepUp(paths, now)],
  ["the ledger is gone", () => rmSync(paths.ledger)],
  ["2FA is switched off", () => change("UPDATE user SET mfa = 0")],
  ["2FA is set up again", () => change("UPDATE user SET mfa_secret = 'KRSXG5CTMVRXEZLU'")],
  ["the account is deleted and created again", () => change("UPDATE user SET id = 9")],
] as const) {
  test(`a step-up stops holding once ${label}`, () => {
    const now = Date.now();
    confirm("live", now);
    expect(stepUpRefusal(USER, hold("live"), "x", paths, now)).toBeNull();
    act(now);
    expect(stepUpRefusal(USER, hold("live"), "x", paths, now)).not.toBeNull();
  });
}

test("root trusting an account after a reset does not bring back a step-up from before it", () => {
  const now = Date.now();
  confirm("live", now);
  resetStepUp(paths, now);
  trustStepUp(USER, paths, now);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.data).toEqual({ stepUp: true });
});

test("a code that was used already does not pass again", () => {
  const now = Date.now();
  confirm("live", now);
  const { challenge } = stepUpAuth("options", USER, { ...hold("other"), seen: 1 }, {}, paths, now) as { challenge: string };
  expect(() => stepUpAuth("verify", USER, { ...hold("other"), seen: 1 }, { challenge, code: totp(SECRET, Math.floor(now / 30_000)) }, paths, now))
    .toThrow("This code was used already");
  expect(stepUpRefusal(USER, hold("other"), "x", paths, now)?.data).toEqual({ stepUp: true });
});

test("a code from the sign-in's own steps does not pass, nor a challenge from another session", () => {
  const now = Date.now();
  const { challenge } = stepUpAuth("options", USER, { ...hold("live"), seen: now }, {}, paths, now) as { challenge: string };
  expect(() => stepUpAuth("verify", USER, { ...hold("live"), seen: now }, { challenge, code: totp(SECRET, Math.floor(now / 30_000)) }, paths, now))
    .toThrow("could be the one you signed in with");
  const other = (stepUpAuth("options", USER, { ...hold("live"), seen: 1 }, {}, paths, now) as { challenge: string }).challenge;
  expect(() => stepUpAuth("verify", USER, { ...hold("other"), seen: 1 }, { challenge: other, code: "123456" }, paths, now)).toThrow("expired");
});

test("an administrator with no 2FA is refused, and told the root command", async () => {
  change("UPDATE user SET mfa = 0, mfa_secret = NULL");
  const { reply, argv } = await ask(realIpOff);
  expect(argv).toBeNull();
  expect(reply.data).toBeUndefined();
  expect(reply.error).toBe(`Switching this off needs 2FA, and ${USER} has none. Turn it on in Account → Security, or run as root: printf '%s' '{"enabled":false}' | clp-addons action system-tweaks set-real-ip`);
  expect(rootCommandFor("manager", "disable", ["--addon=system-tweaks"], undefined)).toBe("clp-addons disable system-tweaks");
  expect(rootCommandFor("manager", "disable", ["--addon=dns", "--addon=system-tweaks"], undefined)).toBe("clp-addons disable dns system-tweaks");
  expect(() => stepUpAuth("options", USER, { ...hold("live"), seen: 1 }, {}, paths)).toThrow("has none");
});

test("2FA set up again does not count for a day, unless root trusts it", async () => {
  const now = Date.now();
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.data).toEqual({ stepUp: true });
  change("UPDATE user SET mfa_secret = 'KRSXG5CTMVRXEZLU'");
  const refused = stepUpRefusal(USER, hold("live"), "x", paths, now);
  expect(refused?.data).toBeUndefined();
  expect(refused?.error).toContain(`${USER}'s 2FA changed less than 24 hours ago`);
  expect(refused?.error).toEndWith(`If that was not you, remove it in Account → Security. If it was, root can run: clp-addons step-up trust ${USER}`);
  expect(() => stepUpAuth("options", USER, { ...hold("live"), seen: 1 }, {}, paths, now)).toThrow("2FA changed less than 24 hours ago");
  expect(stepUpNotices(paths, now)).toEqual([]);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now + NEW_FACTOR_MS)?.data).toEqual({ stepUp: true });
  trustStepUp(USER, paths, now);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.data).toEqual({ stepUp: true });
});

test("a new administrator's 2FA does not count for a day, unless root trusts it", async () => {
  const now = Date.now();
  stepUpRefusal(USER, hold("live"), "x", paths, now);
  change("INSERT INTO user (id, user_name, role, status, mfa, mfa_secret) VALUES (?, ?, ?, ?, ?, ?)", 2, "intruder", "ROLE_ADMIN", 1, 1, SECRET);
  expect(stepUpRefusal("intruder", hold("x"), "x", paths, now)?.error).toContain("intruder became an administrator less than 24 hours ago");
  expect(stepUpNotices(paths, now).map((notice) => notice.title)).toEqual(["New admin intruder"]);
  // A name deleted and created again is someone new.
  trustStepUp("intruder", paths, now);
  expect(stepUpRefusal("intruder", hold("x"), "x", paths, now)?.data).toEqual({ stepUp: true });
  change("UPDATE user SET id = 3 WHERE user_name = 'intruder'");
  expect(stepUpRefusal("intruder", hold("x"), "x", paths, now)?.error).toContain("became an administrator less than 24 hours ago");
  expect(() => trustStepUp("nobody", paths, now)).toThrow("nobody is not an active administrator");
});

test("a passkey added less than a day ago is not offered, and counts only while Security Keys is on", () => {
  const now = Date.now();
  passkeys(["old"]);
  seedAgain();
  passkeys(["old", "new"]);
  const offered = () => (stepUpAuth("options", USER, { ...hold("live"), seen: 1 }, {}, paths, now + 1_000) as { keys: string[] }).keys;
  expect(offered()).toEqual([]);
  writeFileSync(paths.factors.securityKeys, "");
  expect(offered()).toEqual(["old"]);
  expect(stepUpNotices(paths, now)).toEqual([]);
});

test("the listing names each passkey and when it was registered, and says one does not count while Security Keys is off", () => {
  const now = Date.now();
  passkeys(["old"], undefined, () => "2026-01-02T03:04:00.000Z");
  seedAgain(now);
  expect(stepUpListing(paths, now)).toEqual([
    `${USER}:`, "  2FA code: counts", `  passkey "old", created 2026-01-02 03:04 UTC: counts once Security Keys is enabled`,
  ]);
  writeFileSync(paths.factors.securityKeys, "");
  passkeys(["old", "new"], undefined, () => "2026-01-02T03:04:00.000Z");
  change("UPDATE user SET mfa_secret = 'KRSXG5CTMVRXEZLU'");
  expect(stepUpListing(paths, now)).toEqual([
    `${USER}:`,
    `  2FA code, first seen ${stamp(now)}: counts from ${stamp(now + NEW_FACTOR_MS)}`,
    `  passkey "old", created 2026-01-02 03:04 UTC: counts`,
    `  passkey "new", created 2026-01-02 03:04 UTC, first seen ${stamp(now)}: counts from ${stamp(now + NEW_FACTOR_MS)}`,
  ]);
  expect(trustStepUp(USER, paths, now)).toEqual(["2FA code", `passkey "old", created 2026-01-02 03:04 UTC`, `passkey "new", created 2026-01-02 03:04 UTC`]);
});

test("a key registered again under a removed key's credential id is a new passkey", () => {
  const now = Date.now();
  writeFileSync(paths.factors.securityKeys, "");
  passkeys(["K"], () => "owner");
  seedAgain();
  const options = () => stepUpAuth("options", USER, { ...hold("live"), seen: 1 }, {}, paths, now) as { challenge: string; keys: string[] };
  expect(options().keys).toEqual(["K"]);
  // A stolen session removes the owner's key and registers its own key pair under the same id.
  passkeys(["K"], () => "intruder");
  expect(options().keys).toEqual([]);
  expect(stepUpListing(paths, now).join("\n")).toMatch(/passkey "K", first seen .*: counts from/);
  const { challenge } = options();
  const proof = { challenge, id: "K", clientDataJSON: "", authenticatorData: "", signature: "" };
  expect(() => stepUpAuth("verify", USER, { ...hold("live"), seen: 1 }, proof, paths, now)).toThrow("This passkey is not trusted for this check.");
});

test("a ledger of another version counts nothing, even at install or update, until root resets it", () => {
  const now = Date.now();
  passkeys(["old"]);
  seedAgain(now);
  const { accounts } = JSON.parse(readFileSync(paths.ledger, "utf8"));
  writeFileSync(paths.ledger, JSON.stringify({ accounts }), { mode: 0o600 });
  rmSync(`${dirname(paths.ledger)}/seeded`);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.error).toStartWith("This server has no record of administrators' 2FA");
  expect(() => seedLedger(paths, now)).toThrow("This server has no record of administrators' 2FA");
  resetStepUp(paths, now);
  expect(JSON.parse(readFileSync(paths.ledger, "utf8"))).toMatchObject({ version: 2, accounts: { [USER]: { since: now, keys: { [passkeyPin("old", publicKey("old"))]: now } } } });
});

test("only a new box or one from before step-up seeds a missing ledger as trusted", () => {
  expect(seedsTrusted(null)).toBe(true);
  expect(seedsTrusted("2.1.2")).toBe(true);
  expect(seedsTrusted("v2.1.0-rc.5")).toBe(true);
  expect(seedsTrusted("2.2.0-rc.1")).toBe(true);
  expect(seedsTrusted("v2.2.0-rc.2")).toBe(true);
  expect(seedsTrusted("2.2.0-rc.3")).toBe(false);
  expect(seedsTrusted("2.2.0")).toBe(false);
  expect(seedsTrusted("2.3.0")).toBe(false);
});

test("a seed keeps the real time of a passkey or administrator created in the last day", () => {
  const now = Date.now();
  const db = new Database(paths.panelDb);
  db.run("ALTER TABLE user ADD COLUMN created_at TEXT");
  db.query("UPDATE user SET created_at = ?").run(new Date(now - 3_600_000).toISOString().slice(0, 19).replace("T", " "));
  db.close();
  passkeys(["old", "new"], undefined, (id) => new Date(id === "new" ? now - 60_000 : now - 2 * NEW_FACTOR_MS).toISOString());
  seedAgain(now);
  const { accounts } = JSON.parse(readFileSync(paths.ledger, "utf8"));
  expect(accounts[USER]).toEqual({
    id: 1, since: Math.floor((now - 3_600_000) / 1000) * 1000, totp: { digest: expect.any(String), since: 0 },
    keys: { [passkeyPin("old", publicKey("old"))]: 0, [passkeyPin("new", publicKey("new"))]: now - 60_000 },
  });
  change("UPDATE user SET created_at = ?", new Date(now - 2 * NEW_FACTOR_MS).toISOString().slice(0, 19).replace("T", " "));
  seedAgain(now);
  expect(JSON.parse(readFileSync(paths.ledger, "utf8")).accounts[USER].since).toBe(0);
});

test("a root lock still wins over a fresh step-up", async () => {
  confirm();
  mkdirSync(`${base}/box/etc`, { mode: 0o755 });
  writeFileSync(`${base}/box/etc/locks.json`, JSON.stringify({ addons: ["system-tweaks"] }), { mode: 0o644 });
  const locks = { locks: { file: `${base}/box/etc/locks.json`, rootUid: uid } };
  const { reply, argv } = await ask(realIpOff, locks);
  expect(reply).toEqual({ ok: false, error: "root has locked system-tweaks; run clp-addons unlock system-tweaks on the server" });
  expect(argv).toBeNull();
  // Disabling it, from a session that has not passed step-up, gets the lock's answer rather than a prompt.
  expect((await ask({ kind: "action", addon: "manager", verb: "disable", args: ["--addon=system-tweaks"], sessionId: "other" }, locks)).reply)
    .toEqual({ ok: false, error: "root has locked system-tweaks; run clp-addons unlock system-tweaks on the server" });
  const among = await ask({ kind: "action", addon: "manager", verb: "disable", args: ["--addon=dns", "--addon=system-tweaks"], sessionId: "live" }, locks);
  expect(among.reply).toEqual({ ok: false, error: "root has locked system-tweaks; run clp-addons unlock system-tweaks on the server" });
  expect(among.argv).toBeNull();
});

test("Panel access is left to its action, which alone knows whether a level lowers it", async () => {
  const request = { kind: "action", addon: "firewall", verb: "panel-gate-switch", args: ["--level", "open"], input: "{}", sessionId: "live" };
  expect(JSON.parse((await ask(request)).env.CLP_ADDONS_STEP_UP!)).toEqual({ error: "Confirm with your 2FA code or a passkey to lower this protection.", data: { stepUp: true } });
  confirm();
  expect((await ask(request)).env.CLP_ADDONS_STEP_UP).toBe("1");
});

test("the panel's PHP is left to its action, which is told whether the session passed step-up", async () => {
  const request = { kind: "action", addon: "system-tweaks", verb: "set-panel-php", input: '{"php":"8.1"}', sessionId: "live" };
  const refused = (await ask(request)).env.CLP_ADDONS_STEP_UP!;
  expect(JSON.parse(refused)).toEqual({ error: STEP_UP_PROMPT, data: { stepUp: true } });
  expect(stepUpHeld({ CLP_ADDONS_STEP_UP: refused })).toMatchObject({ message: STEP_UP_PROMPT, data: { stepUp: true } });
  confirm();
  expect((await ask(request)).env.CLP_ADDONS_STEP_UP).toBe("1");
  expect(stepUpHeld({ CLP_ADDONS_STEP_UP: "1" })).toBeNull();
  // A root shell is held to nothing.
  expect(stepUpHeld({})).toBeNull();
  // Every other action is told it has not passed, whatever the gateway's own environment says.
  const process_ = process.env;
  process.env = { ...process_, CLP_ADDONS_STEP_UP: "1" };
  try {
    expect((await ask({ kind: "action", addon: "system-tweaks", verb: "state" })).env.CLP_ADDONS_STEP_UP).toBe("0");
  } finally {
    process.env = process_;
  }
});

test("delegated access saves are left to the action with access-specific step-up wording", async () => {
  const request = { kind: "action", addon: "manager", verb: "access-save", input: '{"version":1}', sessionId: "live" };
  const refused = (await ask(request)).env.CLP_ADDONS_STEP_UP!;
  expect(JSON.parse(refused)).toEqual({ error: ACCESS_STEP_UP_WORDING.prompt, data: { stepUp: true } });
  const noSession = (await ask({ ...request, sessionId: undefined })).env.CLP_ADDONS_STEP_UP!;
  expect(JSON.parse(noSession)).toEqual({ error: "Raising delegated access needs the panel session that asks for it." });
  change("UPDATE user SET mfa = 0, mfa_secret = NULL");
  const no2fa = (await ask(request)).env.CLP_ADDONS_STEP_UP!;
  expect(JSON.parse(no2fa).error).toStartWith(`Raising delegated access needs 2FA, and ${USER} has none.`);
  change("UPDATE user SET mfa = 1, mfa_secret = ?", SECRET);
  seedAgain();
  confirm();
  expect((await ask(request)).env.CLP_ADDONS_STEP_UP).toBe("1");
});

test("a ledger or directory root does not own alone refuses every step-up until root resets it", () => {
  const now = Date.now();
  chmodSync(paths.ledger, 0o644);
  const refused = stepUpRefusal(USER, hold("live"), "x", paths, now);
  expect(refused?.error).toContain("is not a trusted regular file, so nothing can be switched off from the panel. Root can run clp-addons step-up reset");
  expect(refused?.error).toEndWith(", or run: x");
  expect(refused?.data).toBeUndefined();
  // Reset records every current factor as new, so a 2FA an intruder set up does not count.
  resetStepUp(paths, now);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.error).toContain("became an administrator less than 24 hours ago");
  trustStepUp(USER, paths, now);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.data).toEqual({ stepUp: true });
  chmodSync(dirname(paths.ledger), 0o755);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.error).toContain("is not root's alone, so nothing can be switched off from the panel. Root can run clp-addons step-up reset");
  resetStepUp(paths, now);
  expect(statSync(dirname(paths.ledger)).mode & 0o777).toBe(0o700);
});

test("a missing ledger counts nothing until root rebuilds it; only install and update seed one", () => {
  const now = Date.now();
  rmSync(paths.ledger);
  const refused = stepUpRefusal(USER, hold("live"), "x", paths, now);
  expect(refused?.error).toStartWith("This server has no record of administrators' 2FA, so nothing can be switched off from the panel. Root can run clp-addons step-up reset");
  expect(refused?.data).toBeUndefined();
  expect(() => stepUpAuth("options", USER, { ...hold("live"), seen: 1 }, {}, paths, now)).toThrow("This server has no record");
  expect(() => trustStepUp(USER, paths, now)).toThrow("run clp-addons step-up reset first");
  expect(stepUpNotices(paths, now)).toEqual([{ title: "Turning protections off is blocked", reason: expect.stringContaining("clp-addons step-up reset") }]);
  observeFactors(() => {}, paths, now);
  expect(existsSync(paths.ledger)).toBe(false);
  // A ledger was written here before, so even install or update leaves it to root.
  expect(() => seedLedger(paths, now)).toThrow("This server has no record of administrators' 2FA");
  expect(existsSync(paths.ledger)).toBe(false);
  seedAgain(now);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.data).toEqual({ stepUp: true });
});

test("root trusting an account gives back its guess budget, not its last code or the step-ups it passed", () => {
  const now = Date.now();
  confirm("live", now);
  trustStepUp(USER, paths, now);
  const { challenge } = stepUpAuth("options", USER, { ...hold("other"), seen: 1 }, {}, paths, now) as { challenge: string };
  expect(() => stepUpAuth("verify", USER, { ...hold("other"), seen: 1 }, { challenge, code: totp(SECRET, Math.floor(now / 30_000)) }, paths, now))
    .toThrow("This code was used already");
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.data).toEqual({ stepUp: true });
});

test("verification state that is not an object refuses until root clears it", () => {
  const now = Date.now();
  const file = `${paths.factors.dir}/${createHash("sha256").update(USER).digest("hex")}.json`;
  for (const broken of ["null", "[]", '{"attempts":[],"challenges":{"x":null},"tickets":{}}']) {
    mkdirSync(paths.factors.dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, broken, { mode: 0o600 });
    expect(() => stepUpAuth("options", USER, { ...hold("live"), seen: 1 }, {}, paths, now)).toThrow("is not verification state");
    trustStepUp(USER, paths, now);
    expect(existsSync(file)).toBe(false);
    expect(confirm("live", now)).toMatchObject({ until: expect.any(Number) });
  }
});

test("signing in again on the same session ends its step-up", () => {
  const now = Date.now();
  confirm("live", now);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)).toBeNull();
  expect(stepUpRefusal(USER, hold("live", SIGNED_IN + 600), "x", paths, now)?.data).toEqual({ stepUp: true });
  // Nor does a prompt opened before signing in again answer after it.
  const { challenge } = stepUpAuth("options", USER, { ...hold("live"), seen: 1 }, {}, paths, now) as { challenge: string };
  expect(() => stepUpAuth("verify", USER, { ...hold("live", SIGNED_IN + 600), seen: 1 }, { challenge, code: "123456" }, paths, now)).toThrow("expired");
});

test("an administrator whose only 2FA is a passkey is told to enable Security Keys, not that it has none", () => {
  const now = Date.now();
  change("UPDATE user SET mfa = 0, mfa_secret = NULL");
  passkeys(["old"]);
  seedAgain(now);
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.error).toBe(
    `Switching this off needs 2FA, and ${USER}'s passkeys count only while Security Keys is enabled. Enable Security Keys or set up a 2FA code in Account → Security, or run as root: x`);
  expect(personalStepUpNotice(USER, paths, now)).toMatchObject({ title: "Enable Security Keys or set up a 2FA code", href: "/addons/#addon-security-keys" });
  writeFileSync(paths.factors.securityKeys, "");
  expect(stepUpRefusal(USER, hold("live"), "x", paths, now)?.data).toEqual({ stepUp: true });
  expect(personalStepUpNotice(USER, paths, now)).toBeNull();
});

test("update carries the root terminal's last used step and failed attempts into the shared state", () => {
  const legacy = `${base}/box/state/terminal-root-auth`;
  mkdirSync(legacy, { mode: 0o700 });
  const name = `${createHash("sha256").update(USER).digest("hex")}.json`;
  const now = Date.now();
  writeFileSync(`${legacy}/${name}`, JSON.stringify({ attempts: [now - 2_000], usedStep: 100, challenges: {}, tickets: {} }));
  mkdirSync(paths.factors.dir, { mode: 0o700 });
  writeFileSync(`${paths.factors.dir}/${name}`, JSON.stringify({ attempts: [now - 1_000], usedStep: 90, challenges: {}, tickets: {} }), { mode: 0o600 });
  migrateLegacyFactorState(legacy, paths.factors, uid);
  expect(JSON.parse(readFileSync(`${paths.factors.dir}/${name}`, "utf8"))).toMatchObject({ attempts: [now - 2_000, now - 1_000], usedStep: 100 });
  expect(existsSync(legacy)).toBe(false);
  // Run again, there is nothing left to carry.
  migrateLegacyFactorState(legacy, paths.factors, uid);
});

test("the gateway's check waits for the ledger's lock without holding up its other requests", async () => {
  confirm();
  const held = acquireFileLockSync(paths.lock, 1, "busy");
  let answered = false;
  const check = stepUpRefusalAsync(USER, hold("live"), "x", paths).finally(() => { answered = true; });
  try {
    await Bun.sleep(30);
    expect(answered).toBe(false);
  } finally {
    held.release();
  }
  expect(await check).toBeNull();
  const now = Date.now();
  expect(await stepUpRefusalAsync(USER, hold("other"), "x", paths, now)).toEqual(stepUpRefusal(USER, hold("other"), "x", paths, now));
  writeFileSync(paths.ledger, "{");
  expect(await stepUpRefusalAsync(USER, hold("live"), "x", paths, now)).toEqual(stepUpRefusal(USER, hold("live"), "x", paths, now));
});

test("two workers sending the same code at once: one passes, and only its session holds", async () => {
  const now = Date.now();
  const code = totp(SECRET, Math.floor(now / 30_000));
  const sessions = ["live", "other"];
  const challenges = sessions.map((session) =>
    (stepUpAuth("options", USER, { ...hold(session), seen: 1 }, {}, paths, now) as { challenge: string }).challenge);
  const worker = `${base}/worker.ts`;
  writeFileSync(worker, [
    `import { stepUpAuth } from ${JSON.stringify(join(import.meta.dir, "../manager/step-up"))};`,
    "const [paths, binding, challenge, code, start] = process.argv.slice(2);",
    "while (Date.now() < Number(start)) {}",
    "try {",
    `  stepUpAuth("verify", ${JSON.stringify(USER)}, { binding, signedIn: ${SIGNED_IN}, seen: 1 }, { challenge, code }, JSON.parse(paths));`,
    '  console.log("ok");',
    "} catch (error) {",
    "  console.log((error as Error).message);",
    "}",
  ].join("\n"));
  const start = String(Date.now() + 1_000);
  const results = await Promise.all(sessions.map(async (session, i) => {
    const proc = Bun.spawn([process.execPath, worker, JSON.stringify(paths), binding(session), challenges[i]!, code, start], { stdout: "pipe", stderr: "ignore" });
    return (await new Response(proc.stdout).text()).trim();
  }));
  expect(results.filter((result) => result === "ok")).toHaveLength(1);
  expect(results.find((result) => result !== "ok")).toContain("This code was used already");
  const winner = sessions[results.indexOf("ok")]!;
  expect(stepUpRefusal(USER, hold(winner), "x", paths)).toBeNull();
  expect(stepUpRefusal(USER, hold(sessions.find((session) => session !== winner)!), "x", paths)?.data).toEqual({ stepUp: true });
});

test("Setup asks an administrator with no 2FA to set it up, and tells every administrator of new ones", async () => {
  expect(personalStepUpNotice(USER, paths)).toBeNull();
  change("UPDATE user SET mfa = 0");
  expect(personalStepUpNotice(USER, paths)).toMatchObject({ title: "Set up 2FA", href: "/security" });
  change("INSERT INTO user (id, user_name, role, status, mfa, mfa_secret) VALUES (?, ?, ?, ?, ?, ?)", 2, "intruder", "ROLE_ADMIN", 1, 1, SECRET);
  const items = await actionItems({ addons: [], core: [], coreActions: [{ id: "step-up", check: () => stepUpNotices(paths) }] });
  expect(items).toEqual([expect.objectContaining({ id: "step-up", title: "New admin intruder", href: "/admin/users", addon: null })]);
});

test("Setup tells the other administrators of a new one, and not the new one about itself", async () => {
  stepUpRefusal(USER, hold("live"), "x", paths);
  change("INSERT INTO user (id, user_name, role, status, mfa, mfa_secret) VALUES (?, ?, ?, ?, ?, ?)", 2, "eve", "ROLE_ADMIN", 1, 1, SECRET);
  const source = { addons: [], core: [], coreActions: [{ id: "step-up", check: () => stepUpNotices(paths) }] };
  const seenBy = async (viewer: string) => (await setupView(viewer, `${base}/setup.json`, source, {}, `${base}/setup-off`)).actions;
  expect(await seenBy(USER)).toEqual([{ id: "step-up", addon: null, title: "New admin eve", reason: expect.stringContaining("if not, remove it."), href: "/admin/users", label: "Open Users" }]);
  expect(await seenBy("eve")).toEqual([]);
});
