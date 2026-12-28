// Root shells: only administrators root allowed, and only while the account
// and its sign-in credentials are the ones root allowed.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { ActionFailure } from "../lib/action";
import {
  parseTerminalRequest, resolveTerminalTarget, runTerminalAction, type TerminalActionPaths,
} from "../addons/terminal/action";
import { rootAuth, totp } from "../addons/terminal/root-auth";
import { migrateRootGrants, readRootGrants, rootAccess } from "../addons/terminal/root-access";
import { clearFactorState } from "../addons/security-keys/second-factor";
import { passkeyPin } from "../addons/security-keys/sign-ins";
import { rootShellScript } from "../lib/root-shell";
import { TERMINAL_TARGETS } from "../addons/terminal/inject/targets";
import { renderLayout } from "../lib/app-ui";
import { ownerOf, TerminalSessions, type StreamOpener } from "../addons/terminal/app/sessions";
import { dashboardView, popupPage } from "../addons/terminal/app/views";
import { stdio } from "../lib/stdio";

const uid = process.getuid?.() ?? 0;
const base = realpathSync(mkdtempSync(`${tmpdir()}/terminal-root-`));
let paths: TerminalActionPaths;
const binding = "a".repeat(64);
const authStorage = { dir: `${base}/box/auth`, lock: `${base}/locks/auth.lock`, securityKeys: `${base}/box/security-keys.conf` };
/** `seen`, when the gateway first saw the session signed in, defaults to long ago. */
function auth(verb: "options" | "verify" | "consume", input: Record<string, unknown> = {}, now = Date.now(), session = binding, seen: number | null = 1, proof = "1") {
  return rootAuth(verb, "alice", { proof, binding: session, seen }, input, paths.rootAccess, now, authStorage) as any;
}
/** The code the app shows one step after a prompt opened at `opened`, entered then. */
function nextCode(opened: number, secret = SECRET) {
  const at = opened + 30_000;
  return { at, code: totp(secret, Math.floor(at / 30000)) };
}
const SECRET = "JBSWY3DPEHPK3PXP";
/** A well-formed code that none of the three accepted steps matches. */
function wrongCode(now: number) {
  const step = Math.floor(now / 30000);
  const valid = [step - 1, step, step + 1].map((n) => totp(SECRET, n));
  return ["000000", "000001", "000002", "000003"].find((code) => !valid.includes(code))!;
}
function ticket(now = Date.now()) {
  change("UPDATE user SET mfa_secret = 'JBSWY3DPEHPK3PXP' WHERE user_name = 'alice'");
  allow("alice");
  const next = nextCode(now);
  return auth("verify", { ...auth("options", {}, now), code: next.code }, next.at).ticket;
}

afterAll(() => rmSync(base, { recursive: true, force: true }));

function db(): Database {
  return new Database(paths.panelDb);
}

beforeEach(() => {
  rmSync(`${base}/box`, { recursive: true, force: true });
  mkdirSync(`${base}/box/etc`, { recursive: true });
  chmodSync(`${base}/box/etc`, 0o755);
  paths = {
    panelDb: `${base}/box/panel.sqlite`, passwd: `${base}/box/passwd`, runuser: "/usr/sbin/runuser", homes: `${base}/box/home`,
    rootAccess: { panelDb: `${base}/box/panel.sqlite`, grants: `${base}/box/etc/terminal-root.json`, securityKeys: `${base}/box/security-keys`, rootUid: uid },
  };
  const panel = db();
  panel.run(`CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER,
    password TEXT, mfa INTEGER, mfa_secret TEXT)`);
  panel.run(`INSERT INTO user VALUES (1, 'alice', 'ROLE_ADMIN', 1, '$2y$13$alice', 1, 'a'),
    (2, 'bob', 'ROLE_ADMIN', 1, '$2y$13$bob', 1, 'b')`);
  panel.close();
  writeFileSync(paths.passwd, "root:x:0:0:root:/root:/bin/bash\n");
});

const publicKey = (x: string) => ({ alg: -7, jwk: { kty: "EC", crv: "P-256", x, y: "y" } });
/** Security Keys' store for alice, each key under the public key `keyOf` names. */
function storeKeys(keys: string[], keyOf: (id: string) => string = (id) => id): void {
  mkdirSync(paths.rootAccess.securityKeys, { recursive: true });
  writeFileSync(`${paths.rootAccess.securityKeys}/credentials.json`,
    JSON.stringify({ version: 1, users: { alice: { userId: 1, handle: "h", keys: keys.map((id) => ({
      id, name: id, publicKey: publicKey(keyOf(id)), origin: "https://panel.example.com", signCount: 0, synced: false, createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null,
    })) } } }), { mode: 0o600 });
}

/** What `terminal root allow` writes: the account's id, a digest of its 2FA secret then, and its passkey "alice-key". */
function allow(...users: string[]): void {
  const panel = db();
  const grants = users.map((user) => {
    const { id, mfa_secret } = panel.query<{ id: number; mfa_secret: string }, [string]>("SELECT id, mfa_secret FROM user WHERE user_name = ?").get(user)!;
    return { user, id, mfa: createHash("sha256").update(`clp-addons terminal root\0${mfa_secret}`).digest("hex"), passkeys: [passkeyPin("alice-key", publicKey("alice-key"))] };
  });
  panel.close();
  writeFileSync(paths.rootAccess.grants, JSON.stringify({ users: grants }));
  chmodSync(paths.rootAccess.grants, 0o600);
}

const change = (sql: string) => { const panel = db(); panel.run(sql); panel.close(); };
const access = (user: string, session = "1") => rootAccess(user, paths.rootAccess, session);

test("only an administrator root allowed gets a root shell", () => {
  expect(access("alice")).toEqual({ granted: false, problem: null });
  allow("alice");
  expect(access("alice")).toEqual({ granted: true, problem: null });
  expect(access("bob")).toEqual({ granted: false, problem: null });
});

test("a grant holds the 2FA the owner had: switched off it stops, and set up again it needs root again", () => {
  allow("alice");
  change("UPDATE user SET mfa = 0 WHERE user_name = 'alice'");
  expect(access("alice")).toEqual({ granted: true, problem: "A root terminal needs 2FA: turn it on in Account → Security, then ask root to allow you again." });
  // Whoever set it up again -- after a password reset, any administrator -- is not who root allowed.
  change("UPDATE user SET mfa = 1, mfa_secret = 'new' WHERE user_name = 'alice'");
  expect(access("alice").problem).toBe("alice's 2FA was set up again after root allowed it; root can run clp-addons terminal root allow alice again");
  allow("alice");
  expect(access("alice")).toEqual({ granted: true, problem: null });
});

test("a grant written without a 2FA digest lets nobody in", () => {
  writeFileSync(paths.rootAccess.grants, JSON.stringify({ users: [{ user: "alice", id: 1 }] }));
  chmodSync(paths.rootAccess.grants, 0o600);
  expect(access("alice")).toEqual({ granted: false, problem: null });
});

test("a password change, by the account or by another administrator, leaves the grant alone", () => {
  allow("alice");
  change("UPDATE user SET password = '$2y$13$reset' WHERE user_name = 'alice'");
  expect(access("alice").problem).toBeNull();
});

test("a name deleted and created again, a demotion or a deactivation is refused", () => {
  allow("alice");
  change("DELETE FROM user WHERE user_name = 'alice'; INSERT INTO user VALUES (3, 'alice', 'ROLE_ADMIN', 1, '$2y$13$alice', 1, 'a')");
  expect(access("alice").problem).toContain("is not the account root allowed");
  allow("alice");
  change("UPDATE user SET role = 'ROLE_SITE_MANAGER' WHERE user_name = 'alice'");
  expect(access("alice").problem).toContain("no longer an administrator");
  change("UPDATE user SET role = 'ROLE_ADMIN', status = 0 WHERE user_name = 'alice'");
  expect(access("alice").problem).toContain("deactivated");
});

test("a grants file others could write, or a link, lets nobody in", () => {
  allow("alice");
  chmodSync(paths.rootAccess.grants, 0o666);
  expect(() => readRootGrants(paths.rootAccess.grants, uid)).toThrow("not a trusted regular file");
  expect(access("alice").problem).toContain("cannot be trusted");
  chmodSync(paths.rootAccess.grants, 0o600);
  const link = `${base}/box/etc/link.json`;
  symlinkSync(paths.rootAccess.grants, link);
  expect(rootAccess("alice", { ...paths.rootAccess, grants: link }, "1").problem).toContain("cannot be trusted");
  expect(rootAccess("alice", { ...paths.rootAccess, rootUid: uid + 1 }, "1").problem).toContain("cannot be trusted");
  expect(rootAccess("alice", { ...paths.rootAccess, rootUid: uid + 1 }, "1").unreadable).toBeUndefined();
});

test("the worker takes --root in place of a domain, and resolves it only for an allowed administrator", () => {
  const request = parseTerminalRequest(["session", "--root", "--panel-user=alice", "--cols=80", "--rows=24"]);
  expect(request).toEqual({ domain: null, panelUser: "alice", cols: 80, rows: 24 });
  expect(() => parseTerminalRequest(["session", "--root", "--domain=a.test", "--panel-user=alice", "--cols=1", "--rows=1"],
    { domainValidator: (value) => value })).toThrow(ActionFailure);
  expect(() => parseTerminalRequest(["session", "--root=yes", "--panel-user=alice", "--cols=1", "--rows=1"])).toThrow(ActionFailure);
  expect(() => resolveTerminalTarget(request, paths)).toThrow("root has not allowed you a root shell");
  allow("alice");
  expect(resolveTerminalTarget(request, paths, "1")).toEqual({ user: "root", dir: "/root" });
  // The account has 2FA on, but this sign-in never passed it.
  expect(() => resolveTerminalTarget(request, paths, "0")).toThrow("This sign-in used neither your 2FA code nor a passkey");
});

test("an open root shell ends once its grant does", async () => {
  allow("alice");
  const audit: string[] = [];
  const calls: string[][] = [];
  const running = runTerminalAction(["session", "--root", "--panel-user=alice", "--cols=80", "--rows=24"], {
    paths, rootAuthStorage: authStorage, processUid: 0, env: { CLP_ADDONS_TICKET: ticket(), CLP_ADDONS_SESSION_BINDING: binding, CLP_ADDONS_DUPLEX_WORKER: "1", CLP_ADDONS_SESSION_2FA: "1" }, rootRecheckMs: 20,
    audit: (line) => audit.push(line),
    spawn: ((argv: string[]) => { calls.push(argv); return Bun.spawn(["sleep", "30"]); }) as unknown as typeof Bun.spawn,
  });
  await Bun.sleep(60);
  change("UPDATE user SET mfa = 0 WHERE user_name = 'alice'");
  await running;
  expect(calls).toEqual([[
    "/usr/sbin/runuser", "--login", "--whitelist-environment=TERM,CLP_SITE_DIR,CLP_PTY_SIZE,CLP_ROOT_SHELL",
    "--command=exec /usr/local/bin/clp-addons terminal-pty", "--", "root",
  ]]);
  expect(audit[0]).toBe("alice opened a root shell as root, verified with an authenticator code");
  expect(audit.some((line) => line.includes("root shell ended: A root terminal needs 2FA"))).toBe(true);
  expect(audit.at(-1)).toContain("alice closed a root shell as root");
});

function rootSession(extra: Record<string, unknown>, child: () => ReturnType<typeof Bun.spawn>) {
  const audit: string[] = [];
  const running = runTerminalAction(["session", "--root", "--panel-user=alice", "--cols=80", "--rows=24"], {
    paths, rootAuthStorage: authStorage, processUid: 0, env: { CLP_ADDONS_TICKET: ticket(), CLP_ADDONS_SESSION_BINDING: binding, CLP_ADDONS_DUPLEX_WORKER: "1", CLP_ADDONS_SESSION_2FA: "1" }, rootRecheckMs: 20,
    audit: (line) => audit.push(line),
    spawn: child as unknown as typeof Bun.spawn,
    ...extra,
  });
  return { audit, running };
}

test("a database that cannot be read is refused for a new shell, but an open one gets three checks first", async () => {
  allow("alice");
  const away = `${paths.panelDb}.away`;
  const unreadable = { ...paths, rootAccess: { ...paths.rootAccess, panelDb: away } };
  expect(rootAccess("alice", unreadable.rootAccess, "1")).toMatchObject({ granted: true, unreadable: true });
  expect(() => resolveTerminalTarget({ domain: null, panelUser: "alice", cols: 80, rows: 24 }, unreadable)).toThrow("cannot be read");
  let started = 0;
  const { audit, running } = rootSession({}, () => {
    renameSync(paths.panelDb, away);
    started = Date.now();
    return Bun.spawn(["sleep", "30"]);
  });
  await running;
  expect(Date.now() - started).toBeGreaterThanOrEqual(55);
  expect(audit.filter((line) => line.includes("root shell ended"))).toHaveLength(1);
  expect(audit.some((line) => line.includes("CloudPanel's user list cannot be read"))).toBe(true);
});

test("a revoked shell that ignores the hangup is killed", async () => {
  allow("alice");
  const { audit, running } = rootSession({ killAfterMs: 50 }, () => Bun.spawn(["sh", "-c", "trap '' TERM; sleep 30"]));
  await Bun.sleep(30);
  change("UPDATE user SET status = 0 WHERE user_name = 'alice'");
  await running;
  expect(audit.at(-1)).toContain("signal SIGKILL");
});

test("root-access, like every terminal verb, answers only root", async () => {
  allow("alice");
  const write = stdio.out;
  const errWrite = stdio.err;
  let printed = "";
  stdio.out = ((chunk: string) => { printed += chunk; }) as typeof stdio.out;
  stdio.err = () => {};
  try {
    expect(await runTerminalAction(["root-access", "--panel-user=alice"], { paths, processUid: 1000 })).toBe(1);
    expect(JSON.parse(printed).error).toBe("terminal actions must run as root");
    printed = "";
    expect(await runTerminalAction(["root-access", "--panel-user=alice"], { paths, processUid: 0, env: { CLP_ADDONS_SESSION_2FA: "1" } })).toBe(0);
    expect(JSON.parse(printed).data).toEqual({ granted: true, problem: null });
  } finally {
    stdio.out = write;
    stdio.err = errWrite;
  }
});

test("the manager asks for --root, and a ready line must agree on who the shell runs as", async () => {
  const opened: string[][] = [];
  let ready = { user: "root", dir: "/root" };
  const opener: StreamOpener = (request, handlers) => {
    opened.push([request.domain === null ? "--root" : `--domain=${request.domain}`]);
    queueMicrotask(() => handlers.onLine(JSON.stringify({ ready })));
    return { write() {}, close() {} };
  };
  const store = new TerminalSessions({ opener });
  const owner = ownerOf("alice", "s");
  expect((await store.open(owner, { domain: null, cols: 80, rows: 24, sessionId: "s" })).ok).toBe(true);
  ready = { user: "example", dir: "/home/example" };
  expect(await store.open(owner, { domain: null, cols: 80, rows: 24, sessionId: "s" }))
    .toEqual({ ok: false, error: "the terminal sent something unexpected" });
  ready = { user: "root", dir: "/root" };
  expect(await store.open(owner, { domain: "a.test", cols: 80, rows: 24, sessionId: "s" }))
    .toEqual({ ok: false, error: "the terminal sent something unexpected" });
  expect(opened[0]).toEqual(["--root"]);
});

test("the page's button opens a root shell only for an allowed administrator, and otherwise says why", () => {
  const allowed = dashboardView([], { granted: true, problem: null }, "alice");
  expect(allowed).toContain(`onclick="clpOpenTerminal(CLP_BASE, '', event.shiftKey)">Root terminal<`);
  expect(allowed).not.toContain("data-refusal");
  const refused = dashboardView([], { granted: true, problem: "A root terminal needs 2FA: turn it on in Account → Security." }, "alice");
  expect(refused).toContain('data-refusal="A root terminal needs 2FA: turn it on in Account → Security."');
  expect(refused).not.toContain("clpOpenTerminal(");
  const other = dashboardView([], { granted: false, problem: null }, "bob");
  expect(other).toContain('<pre>clp-addons terminal root allow bob</pre>');
  expect(other).toContain("copyText(this.previousElementSibling, 'Command')");
  // 2FA comes before the command, which refuses an account without it.
  expect(other.indexOf("Turn on 2FA for your account first")).toBeGreaterThan(-1);
  expect(other.indexOf("Turn on 2FA for your account first")).toBeLessThan(other.indexOf("<pre>clp-addons terminal root allow bob"));
  expect(other).not.toContain("clpOpenTerminal(");
  const popup = popupPage(null);
  expect(popup).toContain('data-domain=""');
  expect(popup).toContain('<span class="term-user is-root" id="term-user">as root</span>');
  expect(popup).toContain("<title>Root terminal</title>");
  expect(popupPage("www.example.com")).toContain("<title>www.example.com terminal</title>");
  expect(popup).toContain('<form class="factor-form card" id="root-auth-form" aria-labelledby="root-auth-title" novalidate>');
  expect(popup).toContain('aria-label="6-digit code from your authenticator app"');
  expect(popup).toContain('<input type="text" class="factor-code" id="root-auth-code" name="totp" inputmode="numeric" autocomplete="one-time-code" required spellcheck="false"');
  expect(popupPage(null, "alice")).toContain("<pre>clp-addons terminal root allow alice</pre>");
  expect(popup).not.toContain("root-auth-boxes");
  expect(popup).not.toContain(".root-auth-code");
  expect(popup).toContain("code.onchange = normalize;");
  // The GPU renderer, loaded after xterm and before the popup's own script uses it.
  expect(popup).toContain('<script src="/addons/terminal/assets/addon-webgl-0.19.0-mjs/addon-webgl.js"></script>');
  expect(popup).toContain("term.loadAddon(webgl);");
  // Back on the DOM renderer, cells measure differently, so the terminal is refitted.
  expect(popup).toContain("webgl.onContextLoss(function () { webgl.dispose(); fitAddon.fit(); });");
  // xterm loads after the page has drawn, so the window shows Connecting
  // rather than staying blank while it downloads; its stylesheet does not wait.
  const head = popup.slice(0, popup.indexOf("</head>"));
  expect(head).toContain('<link rel="stylesheet" href="/addons/terminal/assets/xterm-6.0.0/xterm.css">');
  expect(head).not.toContain("<script src=");
  const xterm = popup.indexOf('<script src="/addons/terminal/assets/xterm-6.0.0-mjs/xterm.js"></script>');
  expect(popup.indexOf('id="term-status" role="status">Connecting<')).toBeLessThan(xterm);
  expect(xterm).toBeLessThan(popup.indexOf("const CLP_BASE"));
});

test("the header control is in both of CloudPanel's headers and the addons' own, for administrators, hidden until root answers", () => {
  const headers = TERMINAL_TARGETS.filter((target) => target.slug.startsWith("root-shell"));
  expect(headers.map((target) => target.template)).toEqual([
    "Frontend/Partial/header.html.twig", "Admin/Partial/header.html.twig",
    "Frontend/Partial/header.html.twig", "Admin/Partial/header.html.twig",
    "Frontend/Partial/header.html.twig", "Admin/Partial/header.html.twig",
  ]);
  for (const target of headers) {
    const snippet = target.snippet("/addons/terminal");
    expect(snippet).toContain("{% if is_granted('ROLE_ADMIN') %}");
    // The account menu's copy, and the one at the end of the row under the
    // logo, ride on the header item's script.
    if (target.slug.endsWith("-menu")) {
      expect(snippet).toContain('data-clp-root-shell style="display: none;"');
      expect(snippet).toContain('<a class="dropdown-item" href="/addons/terminal/root"');
    } else if (target.slug.endsWith("-nav")) {
      expect(snippet).toContain('<a class="clp-root-shell-nav" data-clp-root-shell hidden href="/addons/terminal/root"');
      expect(snippet).toContain("&gt;_</span>Root</a>");
    } else {
      expect(snippet).toContain('data-clp-root-shell style="display: none;"');
      expect(snippet).toContain('fetch("/addons/terminal/api/root-access"');
    }
    // Twig would read these as its own tags.
    expect(snippet.replace("{% if is_granted('ROLE_ADMIN') %}", "").replace("{% endif %}", "")).not.toMatch(/\{[{%#]/);
  }
  const page = renderLayout("Terminal", "", { base: "/addons/terminal", script: "" });
  expect(page).toContain('id="clp-root-shell" data-clp-root-shell hidden');
  expect(page).toContain('class="clp-addon-primary-link clp-root-shell-nav" data-clp-root-shell hidden');
  expect(page).not.toContain("clp-root-shell-menu");
  expect(renderLayout("Terminal", "", { base: "/addons/terminal", script: "", admin: false })).not.toContain("data-clp-root-shell");
});

test("a root access check that fails says so, rather than that root never allowed the account", async () => {
  const { mock } = await import("bun:test");
  // Module mocks outlive the test in the same process, so the real client goes back after it.
  const realGateway = { ...(await import("../lib/gateway-client")) };
  let calls = 0;
  mock.module("../lib/gateway-client", () => ({
    ...realGateway,
    callGatewayAction: async () => [
      { ok: false, error: "gateway unavailable" },
      { ok: true, data: { granted: true, problem: "CloudPanel's user list cannot be read: database is locked", unreadable: true } },
      { ok: true, data: { granted: true, problem: null } },
    ][Math.min(calls++, 2)],
  }));
  try {
    const { handle } = await import("../addons/terminal/app/index");
    const ask = async () => (await (await handle(new Request("http://x/api/root-access", { headers: { cookie: "cloudpanel=abcdef0123456789abcdef01" } }),
      "/api/root-access", null, undefined, { user: "carol", roles: ["ROLE_ADMIN"] })).json() as { data: { granted: boolean; problem: string | null; unreadable?: true } }).data;
    expect(await ask()).toEqual({ granted: false, problem: "Root terminal access could not be checked: gateway unavailable" });
    // Neither failure is cached: each next look asks again.
    // Root's own read that failed says so, which the header takes as no answer.
    expect(await ask()).toEqual({ granted: true, problem: "CloudPanel's user list cannot be read: database is locked", unreadable: true });
    expect(await ask()).toEqual({ granted: true, problem: null });
  } finally {
    mock.module("../lib/gateway-client", () => realGateway);
  }
});

test("the header keeps the tab's grant through a check that could not read, and drops it on a refusal", async () => {
  const run = async (stored: string | null, reply: unknown) => {
    const items = [{ hidden: true, style: { display: "none" } }];
    const store = new Map<string, string>(stored === null ? [] : [["clp-root-shell", stored]]);
    const sessionStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    };
    const document = { readyState: "complete", querySelector: () => items[0], querySelectorAll: () => items, addEventListener: () => {} };
    const fetch = async () => reply instanceof Error ? Promise.reject(reply) : { ok: true, json: async () => reply };
    new Function("document", "sessionStorage", "fetch", rootShellScript("/addons/terminal"))(document, sessionStorage, fetch);
    await Bun.sleep(0);
    return { shown: !items[0]!.hidden, remembered: store.has("clp-root-shell") };
  };
  const unreadable = { ok: true, data: { granted: true, problem: "CloudPanel's user list cannot be read: database is locked", unreadable: true } };
  expect(await run("1", unreadable)).toEqual({ shown: true, remembered: true });
  expect(await run(null, unreadable)).toEqual({ shown: false, remembered: false });
  expect(await run(null, { ok: true, data: { granted: true, problem: null } })).toEqual({ shown: true, remembered: true });
  expect(await run("1", { ok: true, data: { granted: true, problem: "This passkey is no longer on your account." } })).toEqual({ shown: false, remembered: false });
  expect(await run("1", { ok: true, data: { granted: false, problem: null } })).toEqual({ shown: false, remembered: false });
  // A request that fails can be a session that signed out, so the grant goes.
  expect(await run("1", new Error("offline"))).toEqual({ shown: false, remembered: false });
});

test("signing out forgets the tab's grant, so the next account starts from its own answer", async () => {
  const store = new Map<string, string>([["clp-root-shell", "1"]]);
  const sessionStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  const clicks: ((event: unknown) => void)[] = [];
  const items = [{ hidden: true, style: { display: "none" } }];
  const document = {
    readyState: "complete", querySelector: () => items[0], querySelectorAll: () => items,
    addEventListener: (type: string, handler: (event: unknown) => void) => { if (type === "click") clicks.push(handler); },
  };
  const fetch = () => new Promise(() => {});
  new Function("document", "sessionStorage", "fetch", rootShellScript("/addons/terminal"))(document, sessionStorage, fetch);
  const link = (href: string) => ({ target: { closest: (selector: string) => selector === 'a[href$="/logout"]' && href.endsWith("/logout") ? {} : null } });
  for (const handler of clicks) handler(link("/sites"));
  expect(store.has("clp-root-shell")).toBe(true);
  for (const handler of clicks) handler(link("/logout"));
  expect(store.has("clp-root-shell")).toBe(false);
});

test("a passkey sign-in may ask for it while the account has that key", () => {
  allow("alice");
  const store = (keys: string[]) => storeKeys(keys);
  store(["alice-key", "added-later"]);
  expect(access("alice", "passkey:alice-key")).toEqual({ granted: true, problem: null });
  expect(access("alice", "passkey:added-later")).toEqual({ granted: true, problem: null });
  expect(access("alice", "0").problem).toContain("used neither your 2FA code nor a passkey");
  // Removed or revoked, the key no longer opens one, even from the session it signed in.
  store(["added-later"]);
  expect(access("alice", "passkey:alice-key").problem).toContain("no longer on your account");
});

test("signed in with a passkey root has not trusted, only the 2FA code or a trusted passkey verifies, and the prompt says why", () => {
  change(`UPDATE user SET mfa_secret = '${SECRET}' WHERE user_name = 'alice'`);
  allow("alice");
  writeFileSync(authStorage.securityKeys, "");
  storeKeys(["alice-key", "added-later"]);
  const now = Date.now();
  const as = (proof: string, verb: "options" | "verify" | "consume", input = {}, at = now) => auth(verb, input, at, binding, 1, proof);
  expect(as("passkey:added-later", "options")).toMatchObject({ keys: ["alice-key"], untrusted: true });
  expect(as("passkey:alice-key", "options").untrusted).toBeUndefined();
  expect(as("1", "options").untrusted).toBeUndefined();
  const { challenge } = as("passkey:added-later", "options");
  expect(() => as("passkey:added-later", "verify", { challenge, id: "added-later" })).toThrow("This passkey is not trusted for this check.");
  expect(() => as("passkey:added-later", "consume", { ticket: "" })).toThrow("Verify with 2FA");
  const next = nextCode(now);
  const { ticket: proof } = as("passkey:added-later", "verify", { ...as("passkey:added-later", "options"), code: next.code }, next.at);
  expect(as("passkey:added-later", "consume", { ticket: proof }, next.at)).toBe("an authenticator code");
  // A sign-in that passed neither still cannot ask at all.
  expect(() => as("0", "options")).toThrow("used neither");
});

test("a key registered again under a removed key's credential id opens no root shell", () => {
  allow("alice");
  writeFileSync(authStorage.securityKeys, "");
  storeKeys(["alice-key"]);
  expect(access("alice", "passkey:alice-key")).toEqual({ granted: true, problem: null });
  expect(auth("options").keys).toEqual(["alice-key"]);
  // A stolen session removes the pinned key and registers its own key pair under the same id.
  storeKeys(["alice-key"], () => "intruder");
  expect(auth("options").keys).toEqual([]);
  expect(auth("options", {}, Date.now(), binding, 1, "passkey:alice-key").untrusted).toBe(true);
});

test("update keeps a 2.1 grant's 2FA code, and its passkeys open nothing until root allows the account again", () => {
  const panel = db();
  const { mfa_secret } = panel.query<{ mfa_secret: string }, []>("SELECT mfa_secret FROM user WHERE user_name = 'alice'").get()!;
  panel.close();
  const mfa = createHash("sha256").update(`clp-addons terminal root\0${mfa_secret}`).digest("hex");
  writeFileSync(paths.rootAccess.grants, JSON.stringify({ users: [{ user: "alice", id: 1, mfa, keys: ["alice-key"] }, { user: "bob", id: 2, mfa, keys: [] }] }), { mode: 0o600 });
  storeKeys(["alice-key"]);
  const warnings: string[] = [];
  const before = readFileSync(paths.rootAccess.grants, "utf8");
  // An update that fails gives 2.1 its own file back.
  migrateRootGrants(() => {}, paths.rootAccess, `${base}/locks/grants.lock`)!();
  expect(readFileSync(paths.rootAccess.grants, "utf8")).toBe(before);
  // Less anyone root denied while it ran.
  const undo = migrateRootGrants(() => {}, paths.rootAccess, `${base}/locks/grants.lock`)!;
  const migrated = JSON.parse(readFileSync(paths.rootAccess.grants, "utf8"));
  writeFileSync(paths.rootAccess.grants, JSON.stringify({ users: migrated.users.filter((grant: { user: string }) => grant.user !== "bob") }), { mode: 0o600 });
  undo();
  expect(JSON.parse(readFileSync(paths.rootAccess.grants, "utf8")).users).toEqual(JSON.parse(before).users.filter((grant: { user: string }) => grant.user !== "bob"));
  writeFileSync(paths.rootAccess.grants, before, { mode: 0o600 });
  migrateRootGrants((line) => warnings.push(line), paths.rootAccess, `${base}/locks/grants.lock`);
  expect(readRootGrants(paths.rootAccess.grants, uid)).toEqual([{ user: "alice", id: 1, mfa, passkeys: [] }, { user: "bob", id: 2, mfa, passkeys: [] }]);
  expect(warnings).toEqual(["alice's root terminal passkeys from 2.1 no longer open a root shell; to trust them, run clp-addons terminal root allow alice. The 2FA code still works."]);
  writeFileSync(authStorage.securityKeys, "");
  expect(auth("options", {}, Date.now(), binding, 1, "passkey:alice-key")).toMatchObject({ keys: [], untrusted: true });
  expect(access("alice")).toEqual({ granted: true, problem: null });
  // Once migrated, a later update says nothing.
  expect(migrateRootGrants(() => warnings.push("again"), paths.rootAccess, `${base}/locks/grants.lock`)).toBeNull();
  expect(warnings).toHaveLength(1);
});

test("TOTP matches the RFC 6238 SHA-1 test vector", () => {
  expect(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1)).toBe("287082");
});
test("root verification tickets are bound to a session and single-use", () => {
  const proof = ticket();
  expect(() => auth("consume", { ticket: proof }, Date.now(), "b".repeat(64))).toThrow("Verify with 2FA");
  auth("consume", { ticket: proof });
  expect(() => auth("consume", { ticket: proof })).toThrow("Verify with 2FA");
});
test("expired tickets and challenges, replayed codes and revoked grants are refused", () => {
  const now = Date.now();
  const proof = ticket(now);
  const used = nextCode(now);
  expect(() => auth("consume", { ticket: proof }, used.at + 60001)).toThrow("Verify with 2FA");
  const challenge = auth("options", {}, now).challenge;
  expect(() => auth("verify", { challenge, code: used.code }, used.at)).toThrow("used already");
  const expired = auth("options", {}, now).challenge;
  expect(() => auth("verify", { challenge: expired, code: "123456" }, now + 300001)).toThrow("expired");
  change("UPDATE user SET mfa = 0 WHERE user_name = 'alice'");
  expect(() => auth("consume", { ticket: proof })).toThrow("needs 2FA");
});
test("the code showing counts at once, unless the session signed in with it", () => {
  change(`UPDATE user SET mfa_secret = '${SECRET}' WHERE user_name = 'alice'`);
  allow("alice");
  const now = Date.now();
  const step = Math.floor(now / 30000);
  // Signed in long ago: the code the app shows now works on a prompt that just opened.
  expect(auth("verify", { ...auth("options", {}, now), code: totp(SECRET, step) }, now).ticket).toBeString();
  rmSync(authStorage.dir, { recursive: true });
  // Signed in just now: any code CloudPanel could have taken, up to two steps ahead, is refused, however often.
  for (let i = 0; i < 3; i++) {
    for (const n of [step - 1, step, step + 1]) {
      expect(() => auth("verify", { ...auth("options", {}, now, binding, now), code: totp(SECRET, n) }, now, binding, now)).toThrow("the one you signed in with");
    }
  }
  // Not one of those spent the budget: a code from three steps on works once it shows.
  const later = (step + 3) * 30000;
  expect(auth("verify", { ...auth("options", {}, later, binding, now), code: totp(SECRET, step + 3) }, later, binding, now).ticket).toBeString();
  expect(() => auth("verify", { ...auth("options", {}, later, binding, now), code: totp(SECRET, step + 3) }, later, binding, now)).toThrow("used already");
});
test("without the gateway's sighting, the prompt's opening stands in for the sign-in", () => {
  change(`UPDATE user SET mfa_secret = '${SECRET}' WHERE user_name = 'alice'`);
  allow("alice");
  const now = Date.now();
  const step = Math.floor(now / 30000);
  const { challenge } = auth("options", {}, now, binding, null);
  expect(() => auth("verify", { challenge, code: totp(SECRET, step + 1) }, now + 30000, binding, null)).toThrow("signed in with");
  const later = (step + 3) * 30000;
  expect(auth("verify", { ...auth("options", {}, now, binding, null), code: totp(SECRET, step + 3) }, later, binding, null).ticket).toBeString();
  // A prompt opened before the session signed in again on the same id does not vouch for that sign-in's code.
  const opened = auth("options", {}, later + 30000, binding, 1);
  const again = later + 150_000;
  expect(() => auth("verify", { ...opened, code: totp(SECRET, Math.floor(again / 30000)) }, again, binding, again)).toThrow("signed in with");
});

test("without a sighting, a retry after a wrong code keeps the first prompt's opening", () => {
  change(`UPDATE user SET mfa_secret = '${SECRET}' WHERE user_name = 'alice'`);
  allow("alice");
  const step = Math.floor(Date.now() / 30000);
  const t0 = step * 30000;
  const first = auth("options", {}, t0, binding, null);
  expect(() => auth("verify", { ...first, code: "000000" }, t0 + 1000, binding, null)).toThrow();
  // The popup opens a fresh prompt two steps later; a code from three steps after the first still counts.
  const retry = auth("options", {}, t0 + 60_000, binding, null);
  expect(auth("verify", { ...retry, code: totp(SECRET, step + 3) }, (step + 3) * 30000, binding, null).ticket).toBeString();
  // Verified, the next prompt opens afresh.
  const next = auth("options", {}, (step + 4) * 30000, binding, null);
  expect(() => auth("verify", { ...next, code: totp(SECRET, step + 5) }, (step + 5) * 30000, binding, null)).toThrow("signed in with");
});

test("five wrong codes throttle the account across sessions; malformed ones do not count", () => {
  change(`UPDATE user SET mfa_secret = '${SECRET}' WHERE user_name = 'alice'`);
  allow("alice");
  expect(() => auth("verify", { ...auth("options"), code: "bad" })).toThrow("six-digit");
  for (let i = 0; i < 5; i++) {
    const now = Date.now();
    expect(() => auth("verify", { ...auth("options", {}, now), code: wrongCode(now) }, now)).toThrow("Invalid code");
  }
  expect(() => auth("options", {}, Date.now(), "b".repeat(64))).toThrow("Too many wrong tries. Try again in five minutes.");
});
test("a session opening prompt after prompt keeps only its latest, so cancelling never fills the cap", () => {
  change(`UPDATE user SET mfa_secret = '${SECRET}' WHERE user_name = 'alice'`);
  allow("alice");
  const now = Date.now();
  let first = "";
  for (let i = 0; i < 25; i++) {
    const { challenge } = auth("options", {}, now);
    if (i === 0) first = challenge;
  }
  const next = nextCode(now);
  // The first prompt was replaced; the latest still answers.
  expect(() => auth("verify", { challenge: first, code: next.code }, next.at)).toThrow("expired");
  expect(auth("verify", { ...auth("options", {}, now), code: next.code }, next.at).ticket).toBeString();
});

test("twenty wrong codes in a day throttle the account even when spread out", () => {
  change(`UPDATE user SET mfa_secret = '${SECRET}' WHERE user_name = 'alice'`);
  allow("alice");
  const start = Date.now();
  for (let i = 0; i < 20; i++) {
    const now = start + i * 100_000;
    expect(() => auth("verify", { ...auth("options", {}, now), code: wrongCode(now) }, now)).toThrow("Invalid code");
  }
  expect(() => auth("options", {}, start + 20 * 100_000)).toThrow("Too many wrong tries today. Try again in 24 hours.");
  expect(() => auth("options", {}, start + 86_400_000 - 60_000)).toThrow("Try again in an hour.");
  // Root allowing the account again lets its owner back in, but never with the code it used last.
  clearFactorState("alice", authStorage, { tickets: true });
  const next = nextCode(start + 20 * 100_000);
  expect(auth("verify", { ...auth("options", {}, start + 20 * 100_000), code: next.code }, next.at).ticket).toBeString();
  clearFactorState("alice", authStorage, { tickets: true });
  expect(() => auth("verify", { ...auth("options", {}, next.at), code: next.code }, next.at)).toThrow("used already");
});
test("only failed proofs spend the attempt budget", () => {
  change("UPDATE user SET mfa_secret = 'JBSWY3DPEHPK3PXP' WHERE user_name = 'alice'");
  allow("alice");
  const start = Date.now();
  for (let i = 0; i < 6; i++) {
    const now = start + i * 30_000;
    const next = nextCode(now);
    expect(auth("verify", { ...auth("options", {}, now), code: next.code }, next.at).ticket).toBeString();
  }
});
test("passkeys are offered only while Security Keys is on, and only those the account still has", () => {
  allow("alice");
  const store = (keys: string[]) => storeKeys(keys);
  store(["alice-key"]);
  expect(auth("options").keys).toEqual([]);
  writeFileSync(authStorage.securityKeys, "");
  expect(auth("options").keys).toEqual(["alice-key"]);
  store([]);
  expect(auth("options").keys).toEqual([]);
});
test("a challenge cannot be answered from a different session", () => {
  allow("alice");
  const challenge = auth("options").challenge;
  expect(() => auth("verify", { challenge, code: "123456" }, Date.now(), "b".repeat(64))).toThrow("expired");
});
test("a root worker refuses a direct request without fresh verification", async () => {
  allow("alice");
  let spawned = false;
  const result = await runTerminalAction(["session", "--root", "--panel-user=alice", "--cols=80", "--rows=24"], {
    paths, rootAuthStorage: authStorage, processUid: 0,
    env: { CLP_ADDONS_SESSION_BINDING: binding, CLP_ADDONS_DUPLEX_WORKER: "1", CLP_ADDONS_SESSION_2FA: "1" },
    spawn: (() => { spawned = true; throw new Error("must not spawn"); }) as any,
  });
  expect(result).toBe(1);
  expect(spawned).toBe(false);
});

test("verifyRoot binds handlers before options load, normalizes autofilled codes, and ignores stale completions on cancel or retry", async () => {
  const source = readFileSync(`${import.meta.dir}/../addons/terminal/app/popup.client.js`, "utf8");
  const shared = readFileSync(`${import.meta.dir}/../lib/assets/second-factor.client.js`, "utf8");
  const body = shared + source.slice(source.indexOf("async function verifyRoot()"), source.indexOf("\nasync function createSession()"));

  function harness() {
    const overlay = { hidden: true };
    const code = { value: "", readOnly: false, focused: 0, oninput: null as any, onchange: null as any, focus() { this.focused++; } };
    const key = { onclick: null as any, disabled: false, hidden: true, focus() {} };
    const submitBtn = { disabled: false };
    const cancel = { onclick: null as any };
    const errorText = { textContent: "" };
    const untrusted = { hidden: true };
    const boxes = Array.from({ length: 6 }, () => ({ on: false, classList: { toggle(_: string, on: boolean) { boxes[boxes.findIndex((box) => box.classList === this)]!.on = on; } } }));
    const form = { hidden: false, onsubmit: null as any, querySelectorAll: (selector: string) => selector === "i" ? boxes : [submitBtn, key], classList: new Set<string>() as Set<string> & { toggle(name: string, on: boolean): void; remove(name: string): void } };
    form.classList.toggle = (name, on) => { if (on) form.classList.add(name); else form.classList.delete(name); };
    form.classList.remove = (name) => { form.classList.delete(name); };
    const elements: Record<string, any> = {
      "root-auth": overlay, "root-auth-form": form, "root-auth-code": code, "root-auth-key": key,
      "root-auth-cancel": cancel, "root-auth-error": errorText, "root-auth-untrusted": untrusted,
    };
    const statuses: [string, string | undefined][] = [];
    const requests: { path: string; body: any; resolve: (v: any) => void; reject: (e: Error) => void }[] = [];
    const call = (path: string, init: { body: string }) => new Promise((resolve, reject) => {
      requests.push({ path, body: JSON.parse(init.body), resolve, reject });
    });
    const verifyRoot = new Function("document", "call", "setStatus", "term", "keysUsable", "keyError", "fromB64", "toB64", "navigator",
      `${body}\nreturn verifyRoot;`)(
      { getElementById: (id: string) => elements[id] },
      call,
      (label: string, kind?: string) => statuses.push([label, kind]),
      { focus() {} },
      () => false,
      (err: Error, fallback: string) => err?.message || fallback,
      () => new Uint8Array(),
      () => "",
      {},
    ) as () => Promise<string>;
    return { boxes, untrusted, overlay, code, form, cancel, errorText, submitBtn, statuses, requests, verifyRoot };
  }

  // 1. Submit while /api/root-auth-options is still in flight: prevents native GET, reuses the in-flight options request, normalizes spaces.
  const early = harness();
  const ticketPromise = early.verifyRoot();
  expect(early.overlay.hidden).toBe(false);
  // Which factors root takes decides the layout, so the form waits for the answer.
  expect(early.form.hidden).toBe(true);
  expect(typeof early.form.onsubmit).toBe("function");
  expect(typeof early.cancel.onclick).toBe("function");
  // Normalize behavior: spaced autofill, paste over existing digits, ignoring a 7th typed digit.
  early.code.value = "123 456";
  early.code.onchange();
  expect(early.code.value).toBe("123456");
  expect(early.boxes.map((box) => box.on)).toEqual([false, false, false, false, false, true]);
  early.code.value = "1234567";
  early.code.oninput();
  expect(early.code.value).toBe("123456");
  early.code.value = "123456987654";
  early.code.oninput();
  expect(early.code.value).toBe("987654");

  let prevented = false;
  early.form.onsubmit({ preventDefault() { prevented = true; } });
  expect(prevented).toBe(true);
  expect(early.code.readOnly).toBe(true);
  expect(early.requests.map((req) => req.path)).toEqual(["/api/root-auth-options"]);

  early.requests[0]!.resolve({ data: { challenge: "chal-1", keys: [] } });
  await Bun.sleep(0);
  expect(early.requests.map((req) => req.path)).toEqual(["/api/root-auth-options", "/api/root-auth-verify"]);
  expect(early.requests[1]!.body).toEqual({ challenge: "chal-1", code: "987654" });
  expect(early.form.hidden).toBe(false);
  expect(early.code.focused).toBe(1);
  early.requests[1]!.resolve({ data: { ticket: "tok-1" } });
  expect(await ticketPromise).toBe("tok-1");
  expect(early.overlay.hidden).toBe(true);

  // 2. Cancel while verify is in flight: rejects immediately, and late verify resolution/rejection does not mutate status or fetch fresh options.
  const cancelled = harness();
  const cancelPromise = cancelled.verifyRoot();
  cancelled.requests[0]!.resolve({ data: { challenge: "chal-2", keys: [] } });
  await Bun.sleep(0);
  cancelled.code.value = "654321";
  cancelled.form.onsubmit({ preventDefault() {} });
  await Bun.sleep(0);
  expect(cancelled.requests).toHaveLength(2);
  cancelled.cancel.onclick();
  await expect(cancelPromise).rejects.toThrow("Verification cancelled.");
  expect(cancelled.overlay.hidden).toBe(true);
  const statusCount = cancelled.statuses.length;
  cancelled.requests[1]!.resolve({ data: { ticket: "late-tok" } });
  await Bun.sleep(0);
  expect(cancelled.statuses).toHaveLength(statusCount);
  expect(cancelled.requests).toHaveLength(2);

  // 3. Second prompt on the same DOM (after retry/newSession): submitting during the second options fetch settles the second promise cleanly.
  const second = cancelled.verifyRoot();
  expect(cancelled.overlay.hidden).toBe(false);
  cancelled.code.value = "111 222";
  cancelled.form.onsubmit({ preventDefault() {} });
  cancelled.requests[2]!.resolve({ data: { challenge: "chal-3", keys: [] } });
  await Bun.sleep(0);
  expect(cancelled.requests[3]!.body).toEqual({ challenge: "chal-3", code: "111222" });
  cancelled.requests[3]!.resolve({ data: { ticket: "tok-3" } });
  expect(await second).toBe("tok-3");

  // Signed in with a passkey root has not allowed, the command that allows it shows, and only then.
  expect(cancelled.untrusted.hidden).toBe(true);
  const unlisted = harness();
  unlisted.verifyRoot().catch(() => {});
  unlisted.requests[0]!.resolve({ data: { challenge: "chal-u", keys: [], untrusted: true } });
  await Bun.sleep(0);
  expect(unlisted.untrusted.hidden).toBe(false);
  // An answer that arrives after Cancel leaves the next prompt's note alone.
  unlisted.cancel.onclick();
  const stale = unlisted.verifyRoot();
  expect(unlisted.untrusted.hidden).toBe(true);
  unlisted.cancel.onclick();
  await expect(stale).rejects.toThrow("Verification cancelled.");
  unlisted.verifyRoot().catch(() => {});
  unlisted.requests[2]!.resolve({ data: { challenge: "chal-v", keys: [] } });
  unlisted.requests[1]!.resolve({ data: { challenge: "chal-old", keys: [], untrusted: true } });
  await Bun.sleep(0);
  expect(unlisted.untrusted.hidden).toBe(true);

  // A slow answer does not keep the form away for good.
  const slow = harness();
  slow.verifyRoot().catch(() => {});
  await Bun.sleep(1050);
  expect(slow.form.hidden).toBe(false);
  slow.cancel.onclick();

  // 4. When root says no code counts, the code entry is hidden, and a browser without passkeys is told so.
  const codeless = harness();
  const codelessPromise = codeless.verifyRoot();
  codeless.requests[0]!.resolve({ data: { challenge: "chal-4", keys: ["k"], code: false } });
  await Bun.sleep(0);
  expect(codeless.form.classList.has("factor-passkey-only")).toBe(true);
  expect(codeless.errorText.textContent).toContain("Only a passkey can confirm this");
  codeless.cancel.onclick();
  await expect(codelessPromise).rejects.toThrow("Verification cancelled.");
  codeless.verifyRoot().catch(() => {});
  expect(codeless.form.classList.has("factor-passkey-only")).toBe(false);
});
