// Step-up: switching a protection off from the panel needs a fresh second
// factor from that session, and a factor or administrator under a day old
// does not count.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthActionServer } from "../cli/auth-action";
import { actionItems } from "../manager/setup";
import { ADDON_VERBS } from "../lib/gateway-protocol";
import { lockDirection, STEP_UP_PROMPT, stepUpHeld, weakens } from "../lib/root-locks";
import { totp } from "../addons/security-keys/second-factor";
import {
  NEW_FACTOR_MS, personalStepUpNotice, rootCommandFor, STEP_UP_TTL_MS, stepUpAuth, stepUpNotices, stepUpRefusal,
  trustStepUp, type StepUpPaths,
} from "../manager/step-up";

const uid = process.getuid?.() ?? 0;
const base = realpathSync(mkdtempSync(`${tmpdir()}/step-up-`));
const SECRET = "JBSWY3DPEHPK3PXP";
const USER = "redacted_user";
const binding = (session: string) => createHash("sha256").update(session).digest("hex");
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
  db.run("CREATE TABLE user (id INTEGER, user_name TEXT, role TEXT, status INTEGER, mfa INTEGER, mfa_secret TEXT)");
  db.query("INSERT INTO user VALUES (?, ?, ?, ?, ?, ?)").run(1, USER, "ROLE_ADMIN", 1, 1, SECRET);
  db.close();
  paths = {
    panelDb: `${base}/box/panel.sqlite`,
    ledger: `${base}/box/state/step-up/factors.json`,
    lock: `${base}/box/locks/step-up.lock`,
    securityKeys: `${base}/box/security-keys`,
    factors: { dir: `${base}/box/state/second-factor`, lock: `${base}/box/locks/factor.lock`, securityKeys: `${base}/box/security-keys.conf` },
    rootUid: uid,
  };
});

function change(sql: string, ...values: (string | number)[]): void {
  const db = new Database(paths.panelDb);
  db.query(sql).run(...values);
  db.close();
}

function passkeys(keys: string[], user = USER, userId = 1): void {
  mkdirSync(paths.securityKeys, { recursive: true });
  const file = `${paths.securityKeys}/credentials.json`;
  rmSync(file, { force: true });
  writeFileSync(file, JSON.stringify({ users: { [user]: { userId, keys: keys.map((id) => ({ id, name: id })) } } }), { mode: 0o600 });
}

/** Passes step-up for `session` with the code the app shows now. */
function confirm(session = "live", now = Date.now()): unknown {
  const { challenge } = stepUpAuth("options", USER, { binding: binding(session), seen: 1 }, {}, paths, now) as { challenge: string };
  return stepUpAuth("verify", USER, { binding: binding(session), seen: 1 }, { challenge, code: totp(SECRET, Math.floor(now / 30_000)) }, paths, now);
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
  expect(weakens("system-tweaks", "set-updates", [], '{"enabled":false}')).toBe("no");
  expect(weakens("firewall", "hetzner-switch", ["--role", "web", "--enabled", "yes"], "{}")).toBe("no");
  expect(weakens("firewall", "hetzner-switch", ["--role", "web", "--enabled", "no"], "{}")).toBe("yes");
  expect(weakens("firewall", "panel-gate-switch", ["--enabled", "yes", "--enabled", "no"], "{}")).toBe("yes");
  expect(weakens("firewall", "panel-gate-switch", ["--enabled=yes"], "{}")).toBe("yes");
  expect(weakens("firewall", "set", ["--enabled", "no"], "{}")).toBe("no");
  expect(weakens("manager", "disable", ["--addon=system-tweaks"], undefined)).toBe("yes");
  expect(weakens("manager", "disable", ["--addon", "firewall"], undefined)).toBe("yes");
  expect(weakens("manager", "disable", ["--addon=dns"], undefined)).toBe("no");
  expect(weakens("manager", "enable", ["--addon=system-tweaks"], undefined)).toBe("no");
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
});

test("switching on never asks, with or without a session", async () => {
  expect((await ask({ ...realIpOff, input: '{"enabled":true}', sessionId: undefined })).argv).not.toBeNull();
  expect((await ask({ kind: "action", addon: "firewall", verb: "panel-gate-switch", args: ["--enabled", "yes"], input: "{}" })).argv).not.toBeNull();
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
  expect(stepUpRefusal(USER, binding("live"), "x", paths, now + STEP_UP_TTL_MS - 1_000)).toBeNull();
  expect(stepUpRefusal(USER, binding("live"), "x", paths, now + STEP_UP_TTL_MS + 1_000)?.data).toEqual({ stepUp: true });
});

test("a code that was used already does not pass again", () => {
  const now = Date.now();
  confirm("live", now);
  const { challenge } = stepUpAuth("options", USER, { binding: binding("other"), seen: 1 }, {}, paths, now) as { challenge: string };
  expect(() => stepUpAuth("verify", USER, { binding: binding("other"), seen: 1 }, { challenge, code: totp(SECRET, Math.floor(now / 30_000)) }, paths, now))
    .toThrow("This code was used already");
  expect(stepUpRefusal(USER, binding("other"), "x", paths, now)?.data).toEqual({ stepUp: true });
});

test("a code from the sign-in's own steps does not pass, nor a challenge from another session", () => {
  const now = Date.now();
  const { challenge } = stepUpAuth("options", USER, { binding: binding("live"), seen: now }, {}, paths, now) as { challenge: string };
  expect(() => stepUpAuth("verify", USER, { binding: binding("live"), seen: now }, { challenge, code: totp(SECRET, Math.floor(now / 30_000)) }, paths, now))
    .toThrow("could be the one you signed in with");
  const other = (stepUpAuth("options", USER, { binding: binding("live"), seen: 1 }, {}, paths, now) as { challenge: string }).challenge;
  expect(() => stepUpAuth("verify", USER, { binding: binding("other"), seen: 1 }, { challenge: other, code: "123456" }, paths, now)).toThrow("expired");
});

test("an administrator with no 2FA is refused, and told the root command", async () => {
  change("UPDATE user SET mfa = 0, mfa_secret = NULL");
  const { reply, argv } = await ask(realIpOff);
  expect(argv).toBeNull();
  expect(reply.data).toBeUndefined();
  expect(reply.error).toBe(`Switching this off needs 2FA, and ${USER} has none. Turn it on in Account → Security, or run as root: printf '%s' '{"enabled":false}' | clp-addons action system-tweaks set-real-ip`);
  expect(rootCommandFor("manager", "disable", ["--addon=system-tweaks"], undefined)).toBe("clp-addons disable system-tweaks");
  expect(() => stepUpAuth("options", USER, { binding: binding("live"), seen: 1 }, {}, paths)).toThrow("has none");
});

test("2FA set up again does not count for a day, unless root trusts it", async () => {
  const now = Date.now();
  expect(stepUpRefusal(USER, binding("live"), "x", paths, now)?.data).toEqual({ stepUp: true });
  change("UPDATE user SET mfa_secret = 'KRSXG5CTMVRXEZLU'");
  const refused = stepUpRefusal(USER, binding("live"), "x", paths, now);
  expect(refused?.data).toBeUndefined();
  expect(refused?.error).toContain(`${USER}'s 2FA changed less than 24 hours ago`);
  expect(refused?.error).toContain(`clp-addons step-up trust ${USER}`);
  expect(() => stepUpAuth("options", USER, { binding: binding("live"), seen: 1 }, {}, paths, now)).toThrow("2FA changed less than 24 hours ago");
  expect(stepUpNotices(paths, now).map((notice) => notice.title)).toEqual([`2FA changed for ${USER}`]);
  expect(stepUpRefusal(USER, binding("live"), "x", paths, now + NEW_FACTOR_MS)?.data).toEqual({ stepUp: true });
  expect(stepUpNotices(paths, now + NEW_FACTOR_MS)).toEqual([]);
  trustStepUp(USER, paths, now);
  expect(stepUpRefusal(USER, binding("live"), "x", paths, now)?.data).toEqual({ stepUp: true });
});

test("a new administrator's 2FA does not count for a day, unless root trusts it", async () => {
  const now = Date.now();
  stepUpRefusal(USER, binding("live"), "x", paths, now);
  change("INSERT INTO user VALUES (?, ?, ?, ?, ?, ?)", 2, "intruder", "ROLE_ADMIN", 1, 1, SECRET);
  expect(stepUpRefusal("intruder", binding("x"), "x", paths, now)?.error).toContain("intruder became an administrator less than 24 hours ago");
  expect(stepUpNotices(paths, now).map((notice) => notice.title)).toEqual(["New admin intruder"]);
  // A name deleted and created again is someone new.
  trustStepUp("intruder", paths, now);
  expect(stepUpRefusal("intruder", binding("x"), "x", paths, now)?.data).toEqual({ stepUp: true });
  change("UPDATE user SET id = 3 WHERE user_name = 'intruder'");
  expect(stepUpRefusal("intruder", binding("x"), "x", paths, now)?.error).toContain("became an administrator less than 24 hours ago");
  expect(() => trustStepUp("nobody", paths, now)).toThrow("nobody is not an active administrator");
});

test("a passkey added less than a day ago is not offered, and counts only while Security Keys is on", () => {
  const now = Date.now();
  passkeys(["old"]);
  stepUpRefusal(USER, binding("live"), "x", paths, now);
  passkeys(["old", "new"]);
  const offered = () => (stepUpAuth("options", USER, { binding: binding("live"), seen: 1 }, {}, paths, now + 1_000) as { keys: string[] }).keys;
  expect(offered()).toEqual([]);
  writeFileSync(paths.factors.securityKeys, "");
  expect(offered()).toEqual(["old"]);
  expect(stepUpNotices(paths, now).map((notice) => notice.title)).toEqual([`2FA changed for ${USER}`]);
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

test("a ledger root does not own alone refuses every step-up until root removes it", () => {
  stepUpRefusal(USER, binding("live"), "x", paths);
  chmodSync(paths.ledger, 0o644);
  const refused = stepUpRefusal(USER, binding("live"), "x", paths);
  expect(refused?.error).toContain("is not a trusted regular file, so nothing can be switched off from the panel");
  expect(refused?.data).toBeUndefined();
  rmSync(paths.ledger);
  // Removed, it is seeded again with today's factors trusted, as at upgrade.
  change("UPDATE user SET mfa_secret = 'KRSXG5CTMVRXEZLU'");
  expect(stepUpRefusal(USER, binding("live"), "x", paths)?.data).toEqual({ stepUp: true });
});

test("Setup asks an administrator with no 2FA to set it up, and tells every administrator of new ones", async () => {
  expect(personalStepUpNotice(USER, paths)).toBeNull();
  change("UPDATE user SET mfa = 0");
  expect(personalStepUpNotice(USER, paths)).toMatchObject({ title: "Set up 2FA", href: "/security" });
  change("INSERT INTO user VALUES (?, ?, ?, ?, ?, ?)", 2, "intruder", "ROLE_ADMIN", 1, 1, SECRET);
  const items = await actionItems({ addons: [], core: [], coreActions: [{ id: "step-up", check: () => stepUpNotices(paths) }] });
  expect(items).toEqual([expect.objectContaining({ id: "step-up", title: "New admin intruder", href: "/admin/users", addon: null })]);
});
