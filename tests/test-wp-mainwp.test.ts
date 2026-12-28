import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { configureMainwp, emptyMainwpState, mainwpAction, mainwpNeedsRepair, mainwpView, readMainwpState, requireMainwpSettled, saveMainwpState, syncMainwp, syncMainwpAll, type MainwpRun } from "../addons/wp-tools/mainwp";
import type { WpCommand } from "../addons/wp-tools/wp-cli";
import {
  GUARD_FILE, HOSTING_TOOLS_LOADER_PHP, LEGACY_GUARD, LEGACY_SIGN_IN, LOADER_FILE, MODULE_DIR, SIGN_IN_FILE,
} from "../addons/wp-tools/hosting-tools";
import { commandOutput } from "../addons/wp-tools/wp-cli";
import { handle } from "../addons/wp-tools/app/index";
import { dashboardView } from "../addons/wp-tools/app/views";

let root: string;
let run: MainwpRun;
let commands: WpCommand[];
const key = "a".repeat(64);
const snapshot = () => ({ options: {}, meta: { passwordAuth: null }, admin: 1, active: false, cron: {}, tables: [], uploads: false });
/** The site's must-use files by content: Hosting Tools' loader and modules, and an earlier release's guard and sign-in. */
interface MuPlugins { loader?: string; guard?: string; signIn?: boolean; extra?: boolean; legacyGuard?: string; legacySignIn?: boolean }
const status = () => ({ multisite: false, installed: false, files: false, active: false, key: "", securityId: "", admin: "owner", snapshot: snapshot(), auth: true, mu: {} as MuPlugins });
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** As the adapter's clp_mainwp_guard_digest. */
function guardDigest(mu: MuPlugins): string {
  if (mu.guard === undefined && mu.legacyGuard === undefined) return "";
  return sha256([mu.guard, mu.loader, mu.legacyGuard].map((file) => file === undefined ? "" : sha256(file)).join(" "));
}
let children: Record<string, ReturnType<typeof status>>;
let connections: Record<string, { id: number; key: string } | null>;
let fail: string;
let httpsReady: boolean;
let nextId: number;
const options = { runWpCommand: async (command: WpCommand) => {
  commands.push(command);
  const domain = command.argv.find((arg) => arg.startsWith("--url="))!.slice("--url=https://".length);
  if (command.argv.includes("install")) {
    if (fail === "install") throw new Error("download unavailable");
    if (fail === "partial-install") { children[domain]!.files = true; throw new Error("incomplete download"); }
    children[domain]!.installed = true; children[domain]!.files = true; return "installed";
  }
  const input = JSON.parse(command.stdin!);
  const child = children[domain];
  let reply: unknown = { ok: true };
  switch (input.op) {
    case "status": reply = { ...structuredClone(child), fingerprint: JSON.stringify([child!.snapshot, child!.auth, child!.securityId]), guard: guardDigest(child!.mu) }; break;
    case "snapshot": reply = { snapshot: structuredClone(child!.snapshot) }; break;
    case "dashboard-status": reply = { ok: true, sites: Object.fromEntries(input.domains.map((d: string) => [d, connections[d] || null])) }; break;
    case "dashboard-ready": reply = { ready: httpsReady }; break;
    case "prepare":
      if (fail === "prepare") throw new Error("activation unavailable");
      reply = { ok: true, released: child!.key ? { mainwp_child_pubkey: child!.key } : [] };
      child!.key = ""; child!.active = true; child!.auth = false; child!.securityId = input.token; break;
    case "give-back":
      if (!child!.key) child!.key = input.options.mainwp_child_pubkey; break;
    case "guard": {
      if (fail === "guard") throw new Error("read-only site");
      if (typeof input.code !== "string" || typeof input.loader !== "string" || !input.loader) {
        reply = { error: "invalid-input" };
        break;
      }
      const mu = child!.mu;
      if (input.code) {
        if (mu.loader !== undefined && mu.loader !== input.loader) {
          reply = { error: "loader-conflict" };
          break;
        }
        mu.guard = input.code; mu.loader = input.loader; delete mu.legacySignIn;
        if (fail === "guard-partial") throw new Error("legacy cleanup failed");
      } else {
        delete mu.guard;
        if (!mu.signIn && !mu.extra && mu.loader === input.loader) delete mu.loader;
      }
      delete mu.legacyGuard;
      break;
    }
    case "activate":
      if (fail === "activate") throw new Error("activation unavailable");
      child!.active = true; break;
    case "restore-auth":
      if (fail === "restore") throw new Error("interrupted");
      child!.auth = true;
      break;
    case "dashboard-reconnect": {
      const site = input.url.slice("https://".length);
      if (connections[site]?.id !== input.id) throw new Error("record changed");
      children[site]!.key = key;
      connections[site] = { id: input.id, key };
      break;
    }
    case "dashboard-add":
      if (fail === "refused") throw new Error("the Dashboard could not connect");
      children[input.name]!.key = key;
      connections[input.name] = { id: nextId++, key };
      if (fail === "add") throw new Error("interrupted after registration");
      break;
    case "cleanup":
      if (fail === "cleanup") throw new Error("site unavailable");
      if (child!.key && child!.key !== input.key) throw new Error("ownership changed");
      child!.key = ""; child!.securityId = ""; child!.auth = true;
      child!.active = input.snapshot.active;
      if (input.removePlugin) { child!.installed = false; child!.files = false; }
      break;
    case "dashboard-remove":
      for (const [domain, record] of Object.entries(connections)) if (record?.id === input.id && record?.key === input.key) delete connections[domain];
      break;
  }
  return `Notice from a must-use plugin\nCLP-ADDONS-MAINWP:${JSON.stringify(reply)}\nmore site output`;
} };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clp-mainwp-"));
  commands = []; children = {}; connections = {}; fail = ""; httpsReady = true; nextId = 2;
  run = { statePath: join(root, "mainwp.json"), runuser: "/usr/sbin/runuser", domains: new Set(["dashboard.test", "new.test", "manual.test", "connected.test", "network.test"]),
    sites: ["dashboard.test", "new.test", "manual.test", "connected.test", "network.test"].map((domain, i) => ({ domain, user: `wp${i}`, home: `/home/wp${i}`, root: join(root, domain), phpVersion: "8.3" })) };
  for (const site of run.sites) children[site.domain] = status();
  children["manual.test"]!.installed = true; children["manual.test"]!.files = true;
  children["connected.test"]!.installed = true; children["connected.test"]!.files = true; children["connected.test"]!.active = true; children["connected.test"]!.key = key;
  connections["connected.test"] = { id: 1, key };
  children["network.test"]!.multisite = true;
  for (const site of run.sites) for (const file of [CHILD_FILE, GUARD_FILE, LOADER_FILE]) filesChanged(site.domain, file);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
async function configured() { await configureMainwp(run, options, true, "dashboard.test"); commands = []; }
/** A Dashboard on this server with automation off: only an explicit Connect connects. */
async function paused() { await configureMainwp(run, options, false, "dashboard.test"); commands = []; }
const ops = () => commands.map((command) => command.stdin ? JSON.parse(command.stdin).op : command.argv.find((arg) => arg === "install"));
const CHILD_FILE = "wp-content/plugins/mainwp-child/mainwp-child.php";
/** Each write differs in size, as two can share a timestamp. */
let written = 0;
/** What the timer sees of a change to a site's files. */
function filesChanged(domain: string, file = LOADER_FILE) {
  mkdirSync(dirname(join(root, domain, file)), { recursive: true });
  writeFileSync(join(root, domain, file), "x".repeat(++written));
}
const guarded = () => Object.entries(children).filter(([, child]) => child.mu.guard).map(([domain]) => domain).sort();

test("defaults off; automation connects every site and guards it, and an operator's connection stays theirs", async () => {
  expect(readMainwpState(run.statePath).enabled).toBe(false);
  expect((await syncMainwp({ ...run, dueOnly: true }, options)).checked).toBe(0);
  expect(commands).toHaveLength(0);
  await configured();
  const result = await syncMainwp(run, options);
  expect(result).toMatchObject({ checked: 4, connected: 2, failed: [] });
  const state = readMainwpState(run.statePath);
  expect(state.sites["new.test"]).toMatchObject({ seen: true, status: "connected", ownedPlugin: true, ownedConnection: true, guard: true });
  expect(state.sites["manual.test"]).toMatchObject({ status: "connected", ownedPlugin: false, ownedConnection: true, guard: true });
  expect(state.sites["connected.test"]).toMatchObject({ status: "connected", ownedConnection: false, guard: true });
  expect(state.sites["network.test"]!.status).toBe("unsupported");
  expect(guarded()).toEqual(["connected.test", "manual.test", "new.test"]);
  expect(children["new.test"]!.auth).toBe(true);
  expect(statSync(run.statePath).mode & 0o777).toBe(0o600);
  const secretCommand = commands.find((c) => c.stdin?.includes('"op":"prepare"'))!;
  const token = JSON.parse(secretCommand.stdin!).token;
  expect(secretCommand.argv.join(" ")).not.toContain(token);
  expect(secretCommand.env).toEqual({ HOME: "/home/wp1", PATH: "/usr/local/bin:/usr/bin:/bin", WP_CLI_CONFIG_PATH: "/dev/null" });
  expect(secretCommand.argv).toContain("--skip-plugins");
  expect(secretCommand.argv).not.toContain("--allow-root");
  expect(JSON.stringify(mainwpView(state))).not.toContain(token);
  expect(JSON.stringify(mainwpView(state))).not.toContain("snapshot");
  // A guarded site is not written again.
  commands = [];
  await syncMainwp(run, options);
  expect(commands.some((c) => c.stdin?.includes('"op":"guard"'))).toBe(false);
});

test("the timer puts back a removed Child on its Dashboard record; pausing takes the guards out and leaves it removed", async () => {
  await configured(); await syncMainwp(run, options);
  const id = connections["new.test"]!.id;
  children["new.test"]!.installed = false; children["new.test"]!.files = false; children["new.test"]!.key = "";
  filesChanged("new.test");
  commands = [];
  expect(await syncMainwp({ ...run, dueOnly: true }, options)).toMatchObject({ connected: 1, failed: [] });
  expect(children["new.test"]).toMatchObject({ installed: true, key });
  expect(connections["new.test"]!.id).toBe(id);
  expect(ops()).toContain("dashboard-reconnect");
  expect(ops()).not.toContain("dashboard-add");
  // It was the addon's record, and still is.
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ status: "connected", ownedPlugin: true, ownedConnection: true });

  await configureMainwp(run, options, false);
  expect(mainwpNeedsRepair(readMainwpState(run.statePath))).toBe(true);
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(guarded()).toEqual([]);
  expect(Object.values(readMainwpState(run.statePath).sites).some((record) => record.guard)).toBe(false);
  expect(mainwpNeedsRepair(readMainwpState(run.statePath))).toBe(false);
  children["new.test"]!.installed = false; children["new.test"]!.files = false; children["new.test"]!.key = "";
  await syncMainwp(run, options);
  expect(children["new.test"]!.installed).toBe(false);
});

test("the timer asks the Dashboard once for all connected sites and starts only those that changed, or once every six hours", async () => {
  await configured(); await syncMainwp(run, options);
  const timer = async () => {
    commands = [];
    const result = await syncMainwp({ ...run, dueOnly: true }, options);
    return { result, ops: ops() };
  };
  expect(await timer()).toMatchObject({ result: { checked: 0, failed: [] }, ops: ["dashboard-status"] });

  // Removed in the Dashboard, which has the site's Child deactivate itself.
  connections["manual.test"] = null; children["manual.test"]!.key = ""; children["manual.test"]!.active = false;
  expect((await timer()).result).toMatchObject({ checked: 1, connected: 1, failed: [] });
  expect(connections["manual.test"]).not.toBeNull();
  expect((await timer()).ops).toEqual(["dashboard-status"]);

  // Only the site's own database says so.
  children["new.test"]!.active = false;
  expect((await timer()).result.checked).toBe(0);
  const state = readMainwpState(run.statePath);
  state.sites["new.test"]!.checkedAt = new Date(Date.now() - 6.1 * 60 * 60_000).toISOString();
  saveMainwpState(run.statePath, state);
  expect((await timer()).result).toMatchObject({ checked: 1, connected: 1 });
  expect(children["new.test"]!.active).toBe(true);

  // A record written before this release says nothing about how the site was found.
  const older = readMainwpState(run.statePath);
  delete older.sites["new.test"]!.found;
  saveMainwpState(run.statePath, older);
  expect((await timer()).result.checked).toBe(1);

  // Check now still visits every site.
  expect((await syncMainwp(run, options)).checked).toBe(4);
});

test("a Dashboard that cannot be used is reported once and leaves connected sites as they were", async () => {
  await configured(); await syncMainwp(run, options);
  const failed = await syncMainwp({ ...run, dueOnly: true }, { runWpCommand: async () => 'CLP-ADDONS-MAINWP:{"error":"dashboard-unavailable"}' });
  expect(failed.checked).toBe(0);
  expect(failed.failed).toEqual([expect.stringContaining("dashboard.test: MainWP is not active on the Dashboard site")]);
  expect(readMainwpState(run.statePath).sites["new.test"]!.status).toBe("connected");
});

test("the timer visits a site whose Child file changed, through a link too, was missing, or changed during the last visit", async () => {
  await configured(); await syncMainwp(run, options);
  const visited = async (runWpCommand = options.runWpCommand) => {
    commands = [];
    await syncMainwp({ ...run, dueOnly: true }, { runWpCommand });
    return commands.filter((c) => c.stdin?.includes('"op":"status"')).map((c) => c.argv.find((arg) => arg.startsWith("--url="))!.slice("--url=https://".length));
  };
  expect(await visited()).toEqual([]);
  filesChanged("new.test", CHILD_FILE);
  expect(await visited()).toEqual(["new.test"]);
  expect(await visited()).toEqual([]);

  // A link's target is what WordPress loads.
  const file = join(root, "new.test", CHILD_FILE);
  renameSync(file, join(root, "child.php"));
  symlinkSync(join(root, "child.php"), file);
  expect(await visited()).toEqual(["new.test"]);
  expect(await visited()).toEqual([]);
  writeFileSync(join(root, "child.php"), "<?php // another release");
  expect(await visited()).toEqual(["new.test"]);

  // Where wp-config.php moves the plugins folder, nothing here tells whether the Child changed.
  rmSync(join(root, "child.php"));
  expect(await visited()).toEqual(["new.test"]);
  expect(await visited()).toEqual(["new.test"]);

  rmSync(file);
  filesChanged("new.test", CHILD_FILE);
  expect(await visited(async (command) => {
    const reply = await options.runWpCommand(command);
    if (command.stdin?.includes('"op":"status"')) filesChanged("new.test", CHILD_FILE);
    return reply;
  })).toEqual(["new.test"]);
  expect(await visited()).toEqual(["new.test"]);
  expect(await visited()).toEqual([]);
});

/** Adds 200 connected sites to those of the test. */
function manyConnected() {
  const state = readMainwpState(run.statePath);
  for (let i = 0; i < 200; i++) {
    const domain = `s${i}.test`;
    run.domains.add(domain);
    run.sites.push({ ...run.sites[1]!, domain });
    connections[domain] = { id: 1000 + i, key };
    state.sites[domain] = structuredClone(state.sites["new.test"]!);
  }
  return state;
}

test("a slow Dashboard leaves time to visit a changed site, and one that stops answering does not hold up a site it answered for", async () => {
  await configured(); await syncMainwp(run, options);
  const state = manyConnected();
  saveMainwpState(run.statePath, state);
  filesChanged("manual.test");
  let seconds = 10;
  let answers = Infinity;
  const slow = { runWpCommand: async (command: WpCommand) => {
    if (command.stdin?.includes('"op":"dashboard-status"')) {
      setSystemTime(Date.now() + seconds * 1000);
      if (JSON.parse(command.stdin).domains.length > 1 && answers-- <= 0) throw new Error("no answer");
    }
    return options.runWpCommand(command);
  } };
  try {
    expect(await syncMainwp({ ...run, dueOnly: true }, slow)).toMatchObject({ checked: 1, pending: 0, failed: [] });
    // Removed in the Dashboard, and first in turn to be asked about.
    connections["connected.test"] = null; children["connected.test"]!.key = "";
    const again = readMainwpState(run.statePath);
    again.sites["connected.test"]!.found!.asked = "";
    saveMainwpState(run.statePath, again);
    seconds = 1; answers = 1;
    expect(await syncMainwp({ ...run, dueOnly: true }, slow)).toMatchObject({ checked: 1, connected: 1, failed: ["dashboard.test: no answer"] });
    expect(connections["connected.test"]).toMatchObject({ key });
  } finally {
    setSystemTime();
  }
});

test("a slow Dashboard is asked about every site in turn, and an interrupted site's setting is restored before it", async () => {
  await configured(); await syncMainwp(run, options);
  const state = manyConnected();
  state.sites["manual.test"]!.phase = "connect";
  saveMainwpState(run.statePath, state);
  const asked = new Set<string>();
  // Each answer takes 10 of the pass's 25 seconds.
  const slow = { runWpCommand: async (command: WpCommand) => {
    const input = command.stdin ? JSON.parse(command.stdin) : {};
    if (input.op === "dashboard-status") {
      for (const domain of input.domains) asked.add(domain);
      setSystemTime(Date.now() + 10_000);
    }
    return options.runWpCommand(command);
  } };
  try {
    commands = [];
    await syncMainwp({ ...run, dueOnly: true }, slow);
    expect(ops().slice(0, 2)).toEqual(["restore-auth", "dashboard-status"]);
    expect(asked.size).toBeLessThan(200);
    for (let pass = 0; pass < 3; pass++) await syncMainwp({ ...run, dueOnly: true }, slow);
    expect(run.sites.filter((site) => site.domain.startsWith("s") && !asked.has(site.domain))).toEqual([]);
  } finally {
    setSystemTime();
  }
});

test("a Dashboard whose WordPress is gone, or that fails beside an unsettled site, is asked at most once and leaves connected sites", async () => {
  await configured(); await syncMainwp(run, options);
  const connected = () => Object.values(readMainwpState(run.statePath).sites).filter((record) => record.status === "connected").length;
  const before = connected();
  commands = [];
  const gone = { ...run, sites: run.sites.filter((site) => site.domain !== "dashboard.test"), dueOnly: true };
  expect(await syncMainwp(gone, options)).toMatchObject({ checked: 0, failed: [expect.stringContaining("dashboard.test is not a WordPress site")] });
  expect(commands).toEqual([]);

  const state = readMainwpState(run.statePath);
  state.sites["manual.test"]!.status = "not-connected";
  saveMainwpState(run.statePath, state);
  let asked = 0;
  const failed = await syncMainwp({ ...run, dueOnly: true }, { runWpCommand: async (command: WpCommand) => {
    if (JSON.parse(command.stdin ?? "{}").op !== "dashboard-status") return options.runWpCommand(command);
    asked++;
    return 'CLP-ADDONS-MAINWP:{"error":"dashboard-unavailable"}';
  } });
  expect(asked).toBe(1);
  expect(failed.failed).toEqual([expect.stringContaining("manual.test: MainWP is not active")]);
  expect(connected()).toBe(before - 1);
});

test("a Child connected to another Dashboard is taken over, without recording that connection for cleanup", async () => {
  await configured();
  children["manual.test"]!.active = true; children["manual.test"]!.key = "b".repeat(64);
  expect(await syncMainwp({ ...run, dueOnly: true }, options)).toMatchObject({ failed: [] });
  expect(children["manual.test"]!.key).toBe(key);
  expect(readMainwpState(run.statePath).sites["manual.test"]).toMatchObject({ status: "connected", ownedConnection: true });
  const request = commands.find((c) => c.stdin?.includes('"op":"snapshot"') && c.argv.includes("wp2"))!;
  expect(JSON.parse(request.stdin!)).toMatchObject({ release: true });
});

test("a takeover whose registration does not land gives the Child back its connection", async () => {
  await paused(); fail = "refused";
  children["manual.test"]!.active = true; children["manual.test"]!.key = "b".repeat(64);
  expect((await syncMainwp({ ...run, domain: "manual.test" }, options)).failed).toHaveLength(1);
  expect(children["manual.test"]!.key).toBe("b".repeat(64));
  expect(children["manual.test"]!.auth).toBe(true);
  fail = "";
  await syncMainwp({ ...run, domain: "manual.test" }, options);
  expect(children["manual.test"]!.key).toBe(key);
});

test("a Child installed for an operator's record is the addon's to clean up, and the record stays", async () => {
  await configured();
  children["connected.test"] = { ...status(), admin: "owner" };
  await syncMainwp({ ...run, domain: "connected.test" }, options);
  expect(connections["connected.test"]).toEqual({ id: 1, key });
  expect(readMainwpState(run.statePath).sites["connected.test"]).toMatchObject({ ownedPlugin: true, ownedConnection: false });
  expect(mainwpView(readMainwpState(run.statePath)).connections).toBe(0);
  await syncMainwp(run, options, true);
  expect(children["connected.test"]!.installed).toBe(false);
  expect(connections["connected.test"]).toEqual({ id: 1, key });
});

test("guards come out even when the Dashboard cannot be used", async () => {
  await configured(); await syncMainwp(run, options);
  run.domains.delete("dashboard.test"); run.sites = run.sites.filter((s) => s.domain !== "dashboard.test");
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(guarded()).toEqual([]);
});

test("an operator's record whose Child lost its connection is reconnected in place and stays the operator's", async () => {
  await configured();
  children["connected.test"]!.key = "";
  expect(await syncMainwp({ ...run, domain: "connected.test" }, options)).toMatchObject({ connected: 1, failed: [] });
  expect(connections["connected.test"]).toEqual({ id: 1, key });
  expect(ops()).toContain("dashboard-reconnect");
  const record = readMainwpState(run.statePath).sites["connected.test"]!;
  expect(record).toMatchObject({ status: "connected", ownedPlugin: false, ownedConnection: false, guard: true });
  expect(record.snapshot).toBeUndefined(); expect(record.token).toBeUndefined(); expect(record.reconnect).toBeUndefined();
  expect(children["connected.test"]!.auth).toBe(true);
  // Cleanup leaves it connected, and takes out the guard.
  await syncMainwp(run, options, true);
  expect(connections["connected.test"]).toEqual({ id: 1, key });
  expect(children["connected.test"]!.key).toBe(key);
  expect(children["connected.test"]!.mu).toEqual({});
});

test("a guard that cannot be written is reported and tried again", async () => {
  await configured(); fail = "guard";
  const result = await syncMainwp(run, options);
  expect(result.failed.some((line) => line.startsWith("new.test: "))).toBe(true);
  expect(children["new.test"]!.key).toBe(key);
  fail = "";
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(guarded()).toEqual(["connected.test", "manual.test", "new.test"]);
});

test("the adapter places the guard where the sign-in and withdrawal look for it", () => {
  const adapter = readFileSync(join(import.meta.dir, "../addons/wp-tools/mainwp.php"), "utf8");
  for (const path of [LOADER_FILE, MODULE_DIR, GUARD_FILE, SIGN_IN_FILE, LEGACY_GUARD, ...LEGACY_SIGN_IN]) expect(adapter).toContain(`'${path}'`);
});

test("an earlier release's guard is replaced while enforcing, even on a site not connected, and removed when not", async () => {
  const legacy = (): MuPlugins => ({ legacyGuard: "<?php // an earlier release", legacySignIn: true });
  children["connected.test"]!.mu = legacy();
  children["new.test"]!.mu = legacy();
  await configured(); httpsReady = false;
  expect(await syncMainwp(run, options)).toMatchObject({ failed: [] });
  expect(readMainwpState(run.statePath).sites["new.test"]!.status).toBe("waiting-https");
  for (const domain of ["connected.test", "new.test"]) {
    expect(children[domain]!.mu).toEqual({ guard: expect.any(String), loader: HOSTING_TOOLS_LOADER_PHP });
  }
  // Once current, a guard is written only where a site newly connects.
  commands = []; httpsReady = true;
  await syncMainwp({ ...run, dueOnly: true }, options);
  const writes = commands.filter((c) => c.stdin?.includes('"op":"guard"'));
  expect(writes.map((c) => c.argv.find((arg) => arg.startsWith("--url=")))).toEqual(["--url=https://manual.test"]);

  // A site an earlier release guarded that has only that guard left.
  children["manual.test"]!.mu = { legacyGuard: "<?php // an earlier release" };
  await configureMainwp(run, options, false);
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(Object.values(children).map((child) => child.mu)).toEqual(Object.values(children).map(() => ({})));
  expect(Object.values(readMainwpState(run.statePath).sites).some((record) => record.guard)).toBe(false);
});

test("a guard whose loader is gone is written again on the next pass", async () => {
  await configured(); await syncMainwp(run, options);
  delete children["new.test"]!.mu.loader; filesChanged("new.test");
  commands = [];
  await syncMainwp({ ...run, dueOnly: true }, options);
  const writes = commands.filter((c) => c.stdin?.includes('"op":"guard"'));
  expect(writes.map((c) => c.argv.find((arg) => arg.startsWith("--url=")))).toEqual(["--url=https://new.test"]);
  expect(children["new.test"]!.mu).toMatchObject({ loader: HOSTING_TOOLS_LOADER_PHP });
});

test("an outdated guard is repaired even while the Dashboard fails, and written once when connected", async () => {
  await configured(); await syncMainwp(run, options);
  delete children["new.test"]!.mu.loader; filesChanged("new.test");
  children["connected.test"]!.mu = { legacyGuard: "<?php // an earlier release" }; filesChanged("connected.test");
  commands = [];
  const unavailable = { runWpCommand: async (command: WpCommand) => {
    if (command.stdin && JSON.parse(command.stdin).op === "dashboard-status") {
      return 'CLP-ADDONS-MAINWP:{"error":"dashboard-unavailable"}';
    }
    return options.runWpCommand(command);
  } };
  const failed = await syncMainwp({ ...run, dueOnly: true }, unavailable);
  expect(failed.failed).toHaveLength(2);
  expect(children["new.test"]!.mu).toEqual({ guard: expect.any(String), loader: HOSTING_TOOLS_LOADER_PHP });
  expect(children["connected.test"]!.mu).toEqual({ guard: expect.any(String), loader: HOSTING_TOOLS_LOADER_PHP });
  const writes = commands.filter((c) => c.stdin?.includes('"op":"guard"'));
  expect(writes.map((c) => c.argv.find((arg) => arg.startsWith("--url="))).sort()).toEqual(["--url=https://connected.test", "--url=https://new.test"]);

  // On a healthy pass, repairing an existing outdated guard on a connected site writes it only once.
  children["connected.test"]!.mu = { legacyGuard: "<?php // an earlier release" };
  commands = [];
  expect(await syncMainwp({ ...run, domain: "connected.test" }, options)).toMatchObject({ failed: [] });
  expect(commands.filter((c) => c.stdin?.includes('"op":"guard"'))).toHaveLength(1);
});

test("unguarding sends the expected loader and leaves custom files and an unrelated loader alone", async () => {
  await configured(); await syncMainwp(run, options);
  children["new.test"]!.mu.extra = true;
  children["manual.test"]!.mu.loader = "<?php // site custom\n";
  await configureMainwp(run, options, false);
  commands = [];
  await syncMainwp({ ...run, dueOnly: true }, options);
  const unguards = commands.filter((c) => c.stdin?.includes('"op":"guard"')).map((c) => JSON.parse(c.stdin!));
  expect(unguards).toHaveLength(3);
  for (const input of unguards) expect(input).toEqual({ op: "guard", code: "", loader: HOSTING_TOOLS_LOADER_PHP });
  expect(children["connected.test"]!.mu).toEqual({});
  expect(children["new.test"]!.mu).toEqual({ loader: HOSTING_TOOLS_LOADER_PHP, extra: true });
  expect(children["manual.test"]!.mu).toEqual({ loader: "<?php // site custom\n" });

  // The adapter removes only empty modules folders and verifies the loader is a regular matching file.
  const adapter = readFileSync(join(import.meta.dir, "../addons/wp-tools/mainwp.php"), "utf8");
  expect(adapter).not.toContain("array_push($remove, CLP_MAINWP_LOADER, CLP_MAINWP_MODULES)");
  expect(adapter).toContain("@rmdir($modules)");
  expect(adapter).toContain("!is_link($loader) && is_file($loader)");
  expect(adapter).toContain("file_get_contents($loader) === $input['loader']");
});

test("invalid-input from the adapter maps to its own error message", async () => {
  await configured();
  const invalid = { runWpCommand: async () => 'CLP-ADDONS-MAINWP:{"error":"invalid-input"}' };
  await expect(syncMainwp({ ...run, domain: "new.test" }, invalid)).resolves.toMatchObject({
    failed: ["new.test: the MainWP request to WordPress was invalid"],
  });
});

test("guard installation refuses to overwrite a different hosting-tools.php", async () => {
  await configured();
  children["connected.test"]!.mu.loader = "<?php // site custom\n";
  const result = await syncMainwp({ ...run, domain: "connected.test" }, options);
  expect(result.failed).toEqual([
    "connected.test: wp-content/mu-plugins/hosting-tools.php already exists with different content, so the MainWP guard cannot be placed",
  ]);
  expect(children["connected.test"]!.mu).toEqual({ loader: "<?php // site custom\n" });

  // The PHP adapter checks for a conflicting loader before creating modules or writing the guard.
  const adapter = readFileSync(join(import.meta.dir, "../addons/wp-tools/mainwp.php"), "utf8");
  expect(adapter).toContain("clp_mainwp_fail('loader-conflict')");
  expect(adapter.indexOf("loader-conflict")).toBeLessThan(adapter.indexOf("clp_mainwp_put(ABSPATH . CLP_MAINWP_GUARD"));
});

test("guard intent is saved before a partial write so pausing still cleans up the leaked guard", async () => {
  await configured();
  fail = "guard-partial";
  const failed = await syncMainwp({ ...run, domain: "new.test" }, options);
  expect(failed.failed).toEqual(["new.test: legacy cleanup failed"]);
  expect(children["new.test"]!.mu.guard).toEqual(expect.any(String));
  expect(readMainwpState(run.statePath).sites["new.test"]!.guard).toBe(true);

  fail = "";
  await configureMainwp(run, options, false);
  expect(mainwpNeedsRepair(readMainwpState(run.statePath))).toBe(true);
  expect(await syncMainwp({ ...run, dueOnly: true }, options)).toMatchObject({ failed: [] });
  expect(children["new.test"]!.mu).toEqual({});
  expect(readMainwpState(run.statePath).sites["new.test"]!.guard).toBeUndefined();
});

test("guard intent clears when a failed write left no guard and automation pauses", async () => {
  await configured();
  fail = "guard";
  await syncMainwp({ ...run, domain: "new.test" }, options);
  expect(children["new.test"]!.mu).toEqual({});
  expect(readMainwpState(run.statePath).sites["new.test"]!.guard).toBe(true);

  fail = "";
  await configureMainwp(run, options, false);
  commands = [];
  expect(await syncMainwp({ ...run, dueOnly: true }, options)).toMatchObject({ failed: [] });
  expect(commands.some((c) => c.stdin?.includes('"op":"guard"'))).toBe(false);
  expect(readMainwpState(run.statePath).sites["new.test"]!.guard).toBeUndefined();
});

test("a new site waits for Dashboard-side HTTPS without intent or a failure, then the timer connects it", async () => {
  await configured(); httpsReady = false;
  const waiting = await syncMainwp({ ...run, dueOnly: true }, options);
  expect(waiting).toMatchObject({ connected: 0, failed: [] });
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ status: "waiting-https", seen: false, ownedPlugin: false, ownedConnection: false, error: "" });
  expect(readMainwpState(run.statePath).sites["new.test"]!.snapshot).toBeUndefined();
  expect(children["new.test"]!.installed).toBe(false);
  expect(commands.some((c) => c.argv.includes("install") || c.stdin?.includes('"op":"prepare"'))).toBe(false);
  const request = commands.find((c) => c.stdin?.includes('"op":"dashboard-ready"'))!;
  expect(request.argv).toContain("wp0");
  expect(JSON.parse(request.stdin!)).toEqual({ op: "dashboard-ready", url: "https://new.test" });
  expect(request.timeoutMs).toBeLessThanOrEqual(13_000);
  httpsReady = true; commands = [];
  expect(await syncMainwp({ ...run, dueOnly: true }, options)).toMatchObject({ connected: 2, failed: [] });
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ status: "connected", seen: true, ownedPlugin: true, ownedConnection: true });
});

test("an outright install failure restores intent and ownership so the next timer pass succeeds", async () => {
  await configured(); fail = "install";
  expect((await syncMainwp({ ...run, dueOnly: true }, options)).failed).toHaveLength(1);
  const record = readMainwpState(run.statePath).sites["new.test"]!;
  expect(record).toMatchObject({ status: "error", seen: false, ownedPlugin: false, ownedConnection: false });
  expect(record.snapshot).toBeUndefined(); expect(record.token).toBeUndefined(); expect(record.phase).toBeUndefined();
  expect(children["new.test"]!.installed).toBe(false);
  fail = "";
  expect(await syncMainwp({ ...run, dueOnly: true }, options)).toMatchObject({ connected: 1, failed: [] });
});

test("while paused, an unchanged failed row connection restores its previous ownership and still requires explicit Connect", async () => {
  await paused(); await syncMainwp(run, options); fail = "prepare";
  expect((await syncMainwp({ ...run, domain: "manual.test" }, options)).failed).toHaveLength(1);
  const record = readMainwpState(run.statePath).sites["manual.test"]!;
  expect(record).toMatchObject({ status: "error", seen: true, ownedPlugin: false, ownedConnection: false });
  expect(record.snapshot).toBeUndefined(); expect(record.phase).toBeUndefined();
  fail = "";
  expect((await syncMainwp({ ...run, dueOnly: true }, options)).checked).toBe(0);
  expect((await syncMainwp({ ...run, domain: "manual.test" }, options)).connected).toBe(1);
});

test("partial installation keeps its recovery journal; the next pass finishes it, or Retry while paused", async () => {
  await configured(); fail = "partial-install";
  expect((await syncMainwp({ ...run, dueOnly: true }, options)).failed).toHaveLength(1);
  const record = readMainwpState(run.statePath).sites["new.test"]!;
  expect(record).toMatchObject({ status: "error", seen: true, ownedPlugin: true, error: "incomplete download" });
  expect(record.phase).toBeUndefined();
  fail = ""; commands = [];
  expect(await syncMainwp({ ...run, dueOnly: true }, options)).toMatchObject({ connected: 1, failed: [] });
  expect(commands.find((c) => c.argv.includes("install"))!.argv).toContain("--force");

  children["manual.test"]!.key = ""; connections["manual.test"] = null;
  await paused(); fail = "partial-install";
  children["manual.test"]!.installed = false; children["manual.test"]!.files = false;
  await syncMainwp({ ...run, domain: "manual.test" }, options);
  fail = ""; commands = [];
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(ops()).not.toContain("install");
  expect((await syncMainwp({ ...run, domain: "manual.test" }, options)).connected).toBe(1);
});

test("an enrollment cut off before its setting was restored is reported as interrupted while paused, and resumed by automation", async () => {
  await paused(); fail = "restore";
  await syncMainwp({ ...run, domain: "manual.test" }, options);
  connections["manual.test"] = null; children["manual.test"]!.key = "";
  fail = "";
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(readMainwpState(run.statePath).sites["manual.test"]).toMatchObject({ status: "error", error: "Enrollment was interrupted. Retry to continue." });
  expect(children["manual.test"]!.auth).toBe(true);
  await configured();
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(readMainwpState(run.statePath).sites["manual.test"]).toMatchObject({ status: "connected", ownedConnection: true });
});

test("row Connect owns the new connection but preserves an existing plugin and activation state on cleanup", async () => {
  await configured();
  expect((await mainwpAction(run, ["mainwp-connect", "--domain=manual.test", "--confirm=manual.test"], options, (d) => d) as { connected: number }).connected).toBe(1);
  expect(readMainwpState(run.statePath).sites["manual.test"]).toMatchObject({ ownedPlugin: false, ownedConnection: true });
  const result = await syncMainwp(run, options, true);
  expect(result.failed).toEqual([]);
  expect(children["manual.test"]).toMatchObject({ installed: true, active: false, key: "", auth: true });
  expect(connections["manual.test"]).toBeUndefined();
  expect(connections["connected.test"]).toEqual({ id: 1, key });
  expect(readMainwpState(run.statePath)).toMatchObject({ cleanup: false, enabled: false });
});

test("a crash after registration restores authentication and recovers ownership without creating a duplicate", async () => {
  await configured(); fail = "restore";
  const first = await syncMainwp({ ...run, domain: "new.test" }, options);
  expect(first.failed).toHaveLength(1);
  expect(children["new.test"]!.auth).toBe(false);
  expect(readMainwpState(run.statePath).sites["new.test"]!.phase).toBe("connect");
  await configureMainwp(run, options, false);
  fail = ""; commands = [];
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(children["new.test"]!.auth).toBe(true);
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ status: "connected", ownedConnection: true });
  expect(commands.some((c) => c.stdin?.includes('"op":"dashboard-add"'))).toBe(false);
});

test("cleanup is resumable; a failed child never hides its pending state or removes manual connections", async () => {
  await configured(); await syncMainwp(run, options);
  fail = "cleanup";
  expect((await syncMainwp(run, options, true)).failed).toHaveLength(2);
  expect(readMainwpState(run.statePath).cleanup).toBe(true);
  fail = "";
  expect((await syncMainwp(run, options, true)).failed).toEqual([]);
  expect(children["new.test"]!.installed).toBe(false);
  expect(connections["new.test"]).toBeUndefined();
  expect(children["connected.test"]!.key).toBe(key);
  expect(connections["connected.test"]).toEqual({ id: 1, key });
});

test("a row Connect takes over a Child connected elsewhere; switching Dashboard then requires cleanup", async () => {
  await paused();
  children["manual.test"]!.key = "b".repeat(64);
  expect((await syncMainwp({ ...run, domain: "manual.test" }, options)).failed).toEqual([]);
  expect(children["manual.test"]!.key).toBe(key);
  await expect(configureMainwp(run, options, true, "new.test")).rejects.toThrow("clean up");
});

test("an exclusion list left in the state is ignored and dropped on the next write", async () => {
  await configured();
  writeFileSync(run.statePath, JSON.stringify({ ...JSON.parse(readFileSync(run.statePath, "utf8")), excluded: ["new.test"] }));
  await syncMainwp(run, options);
  expect(children["new.test"]!.installed).toBe(true);
  expect(readFileSync(run.statePath, "utf8")).not.toContain("excluded");
  await expect(mainwpAction(run, ["mainwp-site", "--domain=new.test", "--excluded=true"], options, (d) => d)).rejects.toThrow("unknown MainWP action");
});

test("removed panel domains are pruned and their owned Dashboard records are retired safely", async () => {
  await configured(); await syncMainwp(run, options);
  run.domains.delete("new.test"); run.sites = run.sites.filter((s) => s.domain !== "new.test");
  await syncMainwp(run, options);
  expect(readMainwpState(run.statePath).sites["new.test"]).toBeUndefined();
  expect(connections["new.test"]).toBeUndefined();
});

test("invalid state and unconfirmed or malformed verbs fail closed", async () => {
  await configured();
  for (const argv of [["mainwp-cleanup"], ["mainwp-connect", "--domain=manual.test"], ["mainwp-settings", "--enabled=true", "--enabled=false"], ["mainwp-sync", "--domain=new.test"]]) await expect(mainwpAction(run, argv, options, (d) => d)).rejects.toThrow();
  const state = emptyMainwpState();
  state.sites["new.test"] = { status: "missing", seen: true, checkedAt: "", error: "", ownedPlugin: true, ownedConnection: false };
  saveMainwpState(run.statePath, state);
  expect(() => readMainwpState(run.statePath)).toThrow("record is invalid");
});

test("MainWP routes require administrator, CSRF, and confirmation before reaching the gateway", async () => {
  for (const path of ["settings", "sync", "connect", "cleanup"]) {
    const response = await handle(new Request(`https://panel.test/addons/wp-tools/api/mainwp-${path}`, { method: "POST", headers: { Host: "panel.test", origin: "https://panel.test", cookie: `clp_addons_csrf=${"a".repeat(64)}`, "X-CLP-Addons-CSRF": "a".repeat(64), "Content-Type": "application/json" }, body: "{}" }), `/api/mainwp-${path}`, undefined, undefined, { user: "manager", roles: ["ROLE_SITE_MANAGER"] });
    expect(response.status).toBe(404);
  }
  const denied = await handle(new Request("https://panel.test/addons/wp-tools/api/mainwp-cleanup", { method: "POST", body: "{}" }), "/api/mainwp-cleanup", undefined, undefined, { user: "admin", roles: ["ROLE_ADMIN"] });
  expect(denied.status).toBe(403);
  const notRemote = await handle(new Request("https://panel.test/addons/wp-tools/api/mainwp-settings", { method: "POST", headers: { Host: "panel.test", origin: "https://panel.test", cookie: `clp_addons_csrf=${"a".repeat(64)}`, "X-CLP-Addons-CSRF": "a".repeat(64), "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true, remote: false }) }), "/api/mainwp-settings", undefined, undefined, { user: "admin", roles: ["ROLE_ADMIN"] });
  expect(notRemote.status).toBe(400);
});

test("the UI has a pause switch and explicit cleanup, and no secrets or batch connection while cleanup is pending", () => {
  const state = emptyMainwpState(); state.dashboard = "dashboard.test"; state.cleanup = true;
  state.sites["new.test"] = { status: "waiting-https", seen: false, checkedAt: "", error: "", ownedPlugin: false, ownedConnection: false };
  const html = dashboardView({ sites: run.sites.map((s) => ({ domain: s.domain, user: s.user, varnishCache: false, varnishPlugin: null })), varnish: { enabled: false, sites: {} }, varnishError: "", mainwp: mainwpView(state), mainwpError: "", domainLink: { signIn: true }, domainLinkError: "", jobs: { varnish: null, mainwp: null } });
  expect(html).toContain("Waiting for HTTPS"); expect(html).toContain("Cleanup pending"); expect(html).toContain("mainwp-automatic"); expect(html).not.toContain("Select all");
});

test("the page puts sites first and draws only the controls that do something", () => {
  const site = (domain: string, varnishCache = false) =>
    ({ domain, user: domain.split(".")[0]!, varnishCache, varnishPlugin: null });
  const page = (sites: ReturnType<typeof site>[], mainwp: ReturnType<typeof emptyMainwpState>, varnish = false) => dashboardView({
    sites, varnish: { enabled: varnish, sites: {} }, varnishError: "", mainwp: mainwpView(mainwp), mainwpError: "", domainLink: { signIn: true }, domainLinkError: "", jobs: { varnish: null, mainwp: null },
  });
  const sites = [site("dashboard.test"), site("new.test", true), site("manual.test")];

  // No Dashboard yet: no MainWP column, no MainWP switch, only the picker.
  const fresh = page(sites, emptyMainwpState());
  expect(fresh.indexOf("wp-site-table")).toBeLessThan(fresh.indexOf("Automation"));
  expect(fresh).not.toContain('<th scope="col">MainWP</th>');
  expect(fresh).not.toContain("mainwp-automatic");
  expect(fresh).toContain('id="mainwp-dashboard"');
  expect(fresh).not.toContain("Application");
  expect(fresh).toContain('<option value="">Choose a site</option><option value="@remote">On another server</option>');
  // A site without Varnish says so.
  expect(fresh).toContain('data-label="Varnish"><span title="Varnish Cache is off');

  const chosen = emptyMainwpState(); chosen.dashboard = "dashboard.test";
  const off = page(sites, chosen);
  const heads = [...off.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((match) => match[1]);
  expect(heads).toEqual(["Site", "User", "Varnish", "MainWP", ""]);
  expect(off).toContain('id="pick-start"');
  expect(off).toContain("mainwp-automatic");
  // An unchecked site gets its own Connect from a check; a batch can connect it before that.
  expect(off).not.toMatch(/data-domain="new.test"[^>]*onclick="connectMainwp/);
  expect(off).toContain('Connect all<span class="lines-wide"> unconnected</span> (2)');
  expect(off).toContain('aria-label="Select new.test">');
  expect(off).toContain('aria-label="Select dashboard.test" disabled>');
  // The picker says why it is locked only while cleaning up would unlock it.
  const locked = "To choose another Dashboard, turn off and clean up first.";
  expect(off).not.toContain(locked);
  const owned = emptyMainwpState(); owned.dashboard = "dashboard.test";
  owned.sites["new.test"] = { status: "connected", seen: true, checkedAt: "", error: "", ownedPlugin: false, ownedConnection: true };
  expect(page(sites, owned)).toContain(locked);
  owned.cleanup = true;
  expect(page(sites, owned)).not.toContain(locked);
  chosen.sites["new.test"] = { status: "not-connected", seen: true, checkedAt: "", error: "", ownedPlugin: false, ownedConnection: false };
  chosen.sites["manual.test"] = { status: "connected", seen: true, checkedAt: "", error: "", ownedPlugin: false, ownedConnection: false };
  const checked = page(sites, chosen);
  expect(checked).toMatch(/data-domain="new.test" onclick="connectMainwp\(this\)">Connect</);
  expect(checked).toContain('Connect all<span class="lines-wide"> unconnected</span> (1)');
  expect(checked).toContain('aria-label="Select manual.test" disabled>');
  // Why a check failed is behind a question mark, so the row stays one line.
  chosen.sites["new.test"] = { status: "error", seen: true, checkedAt: "", error: "it answered <b>403</b>", ownedPlugin: false, ownedConnection: false };
  expect(page(sites, chosen)).toMatch(/Check <span class="tip">failed<button [^>]*aria-describedby="wp-mainwp-new\.test-tip">\?<\/button><span role="tooltip" id="wp-mainwp-new\.test-tip">It answered &lt;b&gt;403&lt;\/b&gt;\.<\/span><\/span><\/span><button [^>]*>Retry</);
  // Ticking sites only connects them, so it goes once none is left to connect.
  chosen.sites["new.test"]!.status = "connected";
  const all = page(sites, chosen);
  expect(all).not.toContain('id="pick-start"');
  expect(all).not.toContain("connectMainwpAll()");
  chosen.sites["new.test"]!.status = "not-connected";
  // With both policies on, the only switches are theirs, WP-Cron's and CloudPanel's pages' three, and every row keeps its action.
  chosen.enabled = true;
  const on = page(sites, chosen, true);
  expect([...on.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((match) => match[1])).toEqual(heads);
  expect(on.match(/class="switch"/g)).toHaveLength(6);
  expect(on).toMatch(/data-domain="new.test" onclick="connectMainwp\(this\)">Connect</);
  // Varnish's Install, too, waits for a check to say the plugin is missing.
  expect(on).not.toContain("installPlugin(this)");
  expect(on).toContain('id="varnish-check"');

  // A deleted Dashboard leaves the Child plugins the addon installed for cleanup to remove,
  // and automation without a Dashboard reads as off.
  const orphaned = emptyMainwpState(); orphaned.enabled = true;
  orphaned.sites["new.test"] = { status: "inactive", seen: true, checkedAt: "", error: "", ownedPlugin: true, ownedConnection: false,
    snapshot: { options: {}, meta: {}, admin: 1, active: false, tables: [], cron: {}, uploads: false } };
  saveMainwpState(run.statePath, orphaned);
  const reread = readMainwpState(run.statePath);
  expect(reread.enabled).toBe(false);
  const leftover = page(sites, reread);
  expect(leftover).toContain("cleanupMainwp()");
  expect(leftover).not.toContain("mainwp-automatic");

  // The shared search appears from six sites.
  expect(fresh).not.toContain('id="fleet-find"');
  const many = ["a", "b", "c", "d", "e", "f"].map((name) => site(`${name}.test`));
  expect(page(many, emptyMainwpState())).toContain('id="fleet-find"');
});

test("the shared runner does not disclose secret-bearing stderr", async () => {
  const failure = await commandOutput({ argv: ["/bin/sh", "-c", "echo SECRET >&2; cat >&2; exit 1"], cwd: "/", env: {}, timeoutMs: 1000, stdin: "private", sensitive: true })
    .then(() => null, (error: Error) => error);
  expect(failure?.message).toContain("the WordPress operation failed");
  expect(failure?.message).not.toContain("SECRET");
  expect(failure?.message).not.toContain("private");
});

test("empty PHP arrays are valid baselines and registration interrupted before readback is recovered", async () => {
  await configured();
  children["new.test"]!.snapshot.options = [] as unknown as Record<string, string>;
  fail = "add";
  expect((await syncMainwp({ ...run, domain: "new.test" }, options)).failed).toHaveLength(1);
  fail = ""; commands = [];
  await syncMainwp({ ...run, domain: "new.test" }, options);
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ status: "connected", ownedConnection: true });
  expect(commands.some((c) => c.stdin?.includes('"op":"dashboard-add"'))).toBe(false);
});

test("pausing automation cannot prevent an interrupted site's authentication recovery", async () => {
  await configured(); fail = "restore";
  await syncMainwp({ ...run, domain: "new.test" }, options);
  await configureMainwp(run, options, false);
  fail = ""; commands = [];
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(children["new.test"]!.auth).toBe(true);
  expect(commands.filter((c) => c.stdin?.includes('"op":"status"'))).toHaveLength(1);
});

test("changing Dashboard while paused installs nothing and preserves the seen bit", async () => {
  await paused();
  const state = readMainwpState(run.statePath);
  state.sites["new.test"] = { status: "missing", seen: true, checkedAt: "", error: "", ownedPlugin: false, ownedConnection: false };
  saveMainwpState(run.statePath, state);
  await configureMainwp(run, options, false, "manual.test");
  await syncMainwp(run, options);
  expect(children["new.test"]!.installed).toBe(false);
  expect(readMainwpState(run.statePath).sites["new.test"]!.seen).toBe(true);
});

test("a large fleet leaves a bounded batch pending for the next pass", async () => {
  await configured();
  for (let i = 0; i < 80; i++) {
    const domain = `fleet${i}.test`;
    run.sites.push({ ...run.sites[1]!, domain }); run.domains.add(domain); children[domain] = status(); children[domain]!.installed = true;
  }
  const result = await syncMainwp(run, options);
  expect(result.pending).toBeGreaterThan(0);
  const request = commands.find((c) => c.stdin?.includes('"op":"dashboard-status"'))!;
  expect(JSON.parse(request.stdin!).domains.length).toBeLessThanOrEqual(64);
});

test("cleanup leaves a site connected since by someone else, and lets automation reinstall what it removed", async () => {
  await configured(); await syncMainwp(run, options);
  await mainwpAction(run, ["mainwp-connect", "--domain=manual.test", "--confirm=manual.test"], options, (d) => d);
  children["manual.test"]!.key = "b".repeat(64);
  const result = await syncMainwp(run, options, true);
  expect(result.failed).toEqual([]);
  expect(children["manual.test"]).toMatchObject({ installed: true, key: "b".repeat(64) });
  expect(children["new.test"]!.installed).toBe(false);
  const state = readMainwpState(run.statePath);
  expect(state.sites["manual.test"]).toMatchObject({ status: "not-connected", ownedConnection: false });
  expect(state.sites["manual.test"]!.snapshot).toBeUndefined();
  expect(state.sites["new.test"]).toMatchObject({ status: "missing", seen: false });
  expect(connections["manual.test"]).toBeUndefined();
});

test("a deleted Dashboard does not leave cleanup pending for ever", async () => {
  await configured(); await syncMainwp(run, options);
  run.domains.delete("dashboard.test"); run.sites = run.sites.filter((s) => s.domain !== "dashboard.test");
  expect((await syncMainwp(run, options, true)).failed).toEqual([]);
  expect(children["new.test"]!.installed).toBe(false);
  expect(readMainwpState(run.statePath)).toMatchObject({ cleanup: false, dashboard: "", enabled: false });
});

test("cleanup resumes after the Dashboard row disappears and preserves plugin removal intent", async () => {
  await configured();
  await syncMainwp(run, options);
  let artifact = true;
  let interrupted = true;
  const retryOptions = { runWpCommand: async (command: WpCommand) => {
    const reply = await options.runWpCommand(command);
    if (command.stdin && JSON.parse(command.stdin).op === "dashboard-remove") {
      if (interrupted) throw new Error("the Dashboard key file could not be removed");
      artifact = false;
    }
    return reply;
  } };
  expect((await syncMainwp(run, retryOptions, true)).failed).toHaveLength(2);
  expect(connections["new.test"]).toBeUndefined();
  expect(children["new.test"]!.installed).toBe(false);
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ seen: false, phase: "cleanup" });
  expect(artifact).toBe(true);
  interrupted = false;
  expect((await syncMainwp(run, retryOptions, true)).failed).toEqual([]);
  expect(artifact).toBe(false);
  expect(readMainwpState(run.statePath).cleanup).toBe(false);
  await configureMainwp(run, options, true);
  expect((await syncMainwp({ ...run, dueOnly: true }, options)).connected).toBe(2);
});

test("an unreadable MainWP state holds up disabling and says how to proceed", () => {
  writeFileSync(run.statePath, "{");
  expect(() => requireMainwpSettled(run.statePath)).toThrow(`${run.statePath} cannot be read`);
  expect(() => requireMainwpSettled(run.statePath)).toThrow("restore it from a backup and retry");
});

test("only an interrupted enrollment holds up disabling", async () => {
  await paused(); await syncMainwp(run, options);
  expect(() => requireMainwpSettled(run.statePath)).not.toThrow();
  fail = "restore";
  await syncMainwp({ ...run, domain: "manual.test" }, options);
  expect(() => requireMainwpSettled(run.statePath)).toThrow("interrupted");
  fail = "";
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(() => requireMainwpSettled(run.statePath)).not.toThrow();
  expect(readMainwpState(run.statePath).enabled).toBe(false);
});

test("cleanup restores children while the Dashboard is down and removes its records once it answers", async () => {
  await configured(); await syncMainwp(run, options);
  expect(connections["new.test"]).toBeDefined();
  const unavailable = { runWpCommand: async (command: WpCommand) => {
    if (command.stdin && JSON.parse(command.stdin).op === "dashboard-status") return 'CLP-ADDONS-MAINWP:{"error":"dashboard-unavailable"}';
    return options.runWpCommand(command);
  } };
  await syncMainwp(run, unavailable, true);
  expect(children["new.test"]).toMatchObject({ installed: false, key: "" });
  expect(readMainwpState(run.statePath).cleanup).toBe(true);
  expect(readMainwpState(run.statePath).retired.map((entry) => entry.domain).sort()).toEqual(["manual.test", "new.test"]);
  expect(connections["new.test"]).toBeDefined();
  await syncMainwp(run, options, true);
  expect(connections["new.test"]).toBeUndefined();
  expect(connections["connected.test"]).toEqual({ id: 1, key });
  expect(readMainwpState(run.statePath)).toMatchObject({ cleanup: false, retired: [] });
});

test("cleanup waits for the Dashboard when only it can name an unconfirmed enrollment's record", async () => {
  await configured(); fail = "add";
  await syncMainwp({ ...run, domain: "new.test" }, options);
  fail = "";
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ ownedConnection: false });
  expect(connections["new.test"]).toBeDefined();
  const unavailable = { runWpCommand: async (command: WpCommand) => {
    if (command.stdin && JSON.parse(command.stdin).op === "dashboard-status") return 'CLP-ADDONS-MAINWP:{"error":"dashboard-unavailable"}';
    return options.runWpCommand(command);
  } };
  expect((await syncMainwp(run, unavailable, true)).failed).toHaveLength(1);
  expect(readMainwpState(run.statePath).sites["new.test"]!.token).toBeDefined();
  expect(readMainwpState(run.statePath).cleanup).toBe(true);
  await syncMainwp(run, options, true);
  expect(connections["new.test"]).toBeUndefined();
  expect(readMainwpState(run.statePath)).toMatchObject({ cleanup: false, retired: [] });
});

test("restoring authentication permits withdrawal even while the Dashboard is unavailable", async () => {
  await configured();
  fail = "restore";
  await syncMainwp({ ...run, domain: "manual.test" }, options);
  expect(() => requireMainwpSettled(run.statePath)).toThrow("interrupted");
  fail = "";
  const unavailable = { runWpCommand: async (command: WpCommand) => {
    if (command.stdin && JSON.parse(command.stdin).op === "dashboard-status") {
      return 'CLP-ADDONS-MAINWP:{"error":"dashboard-unavailable"}';
    }
    return options.runWpCommand(command);
  } };
  await syncMainwp({ ...run, dueOnly: true }, unavailable);
  expect(children["manual.test"]!.auth).toBe(true);
  expect(() => requireMainwpSettled(run.statePath)).not.toThrow();
  expect(readMainwpState(run.statePath).sites["manual.test"]).toMatchObject({ phase: "restored", ownedConnection: true });
  commands = [];
  await syncMainwp({ ...run, dueOnly: true }, unavailable);
  expect(commands.some((command) => command.stdin?.includes('"op":"restore-auth"'))).toBe(false);
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(readMainwpState(run.statePath).sites["manual.test"]!.phase).toBeUndefined();
});

test("a Dashboard timeout cannot spend the budget before interrupted authentication is recovered", async () => {
  await configured();
  fail = "restore";
  await syncMainwp({ ...run, domain: "manual.test" }, options);
  fail = "";
  for (let index = 0; index < 80; index++) {
    const domain = `pending${index}.test`;
    run.sites.push({ ...run.sites[1]!, domain });
    run.domains.add(domain);
    children[domain] = status();
  }
  const realNow = Date.now;
  let elapsed = 0;
  const operations: string[] = [];
  const timeout = { runWpCommand: async (command: WpCommand) => {
    const operation = JSON.parse(command.stdin!).op;
    operations.push(operation);
    if (operation === "dashboard-status") {
      elapsed += 25_000;
      throw new Error("WP-CLI timed out");
    }
    return options.runWpCommand(command);
  } };
  try {
    Date.now = () => realNow() + elapsed;
    for (let pass = 0; pass < 3; pass++) {
      await syncMainwp({ ...run, dueOnly: true }, timeout);
      expect(children["manual.test"]!.auth).toBe(true);
      expect(() => requireMainwpSettled(run.statePath)).not.toThrow();
    }
  } finally {
    Date.now = realNow;
  }
  expect(operations[0]).toBe("restore-auth");
  expect(operations.filter((operation) => operation === "restore-auth")).toHaveLength(1);
});

test("a login the Dashboard would store is checked, and a site's own error text is never repeated", async () => {
  await configured();
  children["new.test"]!.admin = "<script>";
  expect((await syncMainwp({ ...run, domain: "new.test" }, options)).failed[0]).toContain("no administrator");
  expect(commands.some((c) => c.stdin?.includes('"op":"dashboard-add"'))).toBe(false);
  const spoofing = { runWpCommand: async () => `CLP-ADDONS-MAINWP:${JSON.stringify({ error: "token 0123 leaked" })}` };
  expect((await syncMainwp({ ...run, domain: "manual.test" }, spoofing)).failed[0]).not.toContain("leaked");
});


test("an unconfirmed registration ties the addon to its Dashboard until cleanup", async () => {
  await configured(); fail = "add";
  await syncMainwp({ ...run, domain: "new.test" }, options);
  fail = "";
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ ownedConnection: false });
  expect(mainwpView(readMainwpState(run.statePath)).connections).toBe(1);
  await expect(configureMainwp(run, options, false, "manual.test")).rejects.toThrow("clean up the MainWP connections");
  await expect(configureMainwp(run, options, false, undefined, true)).rejects.toThrow("clean up the MainWP connections");
});


test("a Dashboard on another server: automation installs the Child inactive and touches nothing else", async () => {
  await configureMainwp(run, options, true, undefined, true);
  expect(readMainwpState(run.statePath)).toMatchObject({ remote: true, dashboard: "", enabled: true });
  commands = [];
  const result = await syncMainwp({ ...run, dueOnly: true }, options);
  expect(result).toMatchObject({ installed: 2, connected: 0, failed: [] });
  expect(children["new.test"]).toMatchObject({ installed: true, active: false, securityId: "", auth: true });
  const state = readMainwpState(run.statePath);
  expect(state.sites["new.test"]).toMatchObject({ status: "inactive", seen: true, ownedPlugin: true, ownedConnection: false });
  expect(state.sites["new.test"]!.phase).toBeUndefined();
  expect(state.sites["manual.test"]).toMatchObject({ status: "inactive", seen: true, ownedPlugin: false });
  expect(state.sites["connected.test"]).toMatchObject({ status: "connected" });
  expect(state.sites["network.test"]!.status).toBe("unsupported");
  expect(ops().filter((op) => /^(dashboard-|prepare|activate)/.test(String(op)))).toEqual([]);
  expect(mainwpView(state)).toMatchObject({ remote: true, connections: 0 });

  // Seen once, never reinstalled by automation.
  children["new.test"]!.installed = false; children["new.test"]!.files = false;
  commands = [];
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(ops()).not.toContain("install");
});

test("for a Dashboard elsewhere a failed download is retried, and an interrupted one needs Retry", async () => {
  await configureMainwp(run, options, true, undefined, true);
  fail = "install";
  expect((await syncMainwp({ ...run, dueOnly: true }, options)).failed).toHaveLength(2);
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ status: "error", seen: false, ownedPlugin: false });
  expect(readMainwpState(run.statePath).sites["new.test"]!.snapshot).toBeUndefined();
  fail = "";

  const state = readMainwpState(run.statePath);
  state.sites["new.test"] = { status: "missing", seen: true, checkedAt: "", error: "", ownedPlugin: true, ownedConnection: false, phase: "child", snapshot: snapshot() };
  saveMainwpState(run.statePath, state);
  expect(() => requireMainwpSettled(run.statePath)).not.toThrow();
  await syncMainwp({ ...run, dueOnly: true }, options);
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ status: "error", error: "Installation was interrupted. Retry to continue." });
  expect(readMainwpState(run.statePath).sites["new.test"]!.phase).toBeUndefined();
  expect(children["new.test"]!.installed).toBe(false);
  expect((await syncMainwp({ ...run, domain: "new.test" }, options)).installed).toBe(1);
  expect(children["new.test"]).toMatchObject({ installed: true, active: true });
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ status: "not-connected", ownedPlugin: true });
});

test("activating for a remote Dashboard changes no authentication, and cleanup undoes only what it did", async () => {
  await configureMainwp(run, options, false, undefined, true);
  expect((await mainwpAction(run, ["mainwp-connect", "--domain=new.test", "--confirm=new.test"], options, (d) => d) as { installed: number }).installed).toBe(1);
  await mainwpAction(run, ["mainwp-connect", "--domain=manual.test", "--confirm=manual.test"], options, (d) => d);
  expect(children["new.test"]).toMatchObject({ installed: true, active: true, securityId: "", auth: true });
  expect(children["manual.test"]).toMatchObject({ active: true, securityId: "", auth: true });
  expect(readMainwpState(run.statePath).sites["manual.test"]).toMatchObject({ status: "not-connected", ownedPlugin: false });
  expect(ops()).toContain("activate");
  expect(ops()).not.toContain("prepare");

  // Someone connects one of them from their Dashboard.
  children["new.test"]!.key = key;
  expect((await syncMainwp(run, options, true)).failed).toEqual([]);
  expect(children["new.test"]).toMatchObject({ installed: true, key });
  expect(children["manual.test"]).toMatchObject({ installed: true, active: false });
  const state = readMainwpState(run.statePath);
  expect(state).toMatchObject({ cleanup: false, remote: true });
  expect(state.sites["new.test"]).toMatchObject({ status: "connected", ownedPlugin: false });
  expect(state.sites["manual.test"]!.status).toBe("inactive");
});

test("a Dashboard on another server needs this one's connections cleaned up first, but not the reverse", async () => {
  await configured();
  await mainwpAction(run, ["mainwp-connect", "--domain=manual.test", "--confirm=manual.test"], options, (d) => d);
  await expect(configureMainwp(run, options, false, undefined, true)).rejects.toThrow("clean up the MainWP connections");
  await syncMainwp(run, options, true);
  await configureMainwp(run, options, false, undefined, true);
  await syncMainwp({ ...run, domain: "new.test" }, options);
  expect(readMainwpState(run.statePath).sites["new.test"]).toMatchObject({ ownedPlugin: true, ownedConnection: false });
  const local = await configureMainwp(run, options, true, "dashboard.test");
  expect(local).toMatchObject({ remote: false, dashboard: "dashboard.test" });
  for (const argv of [["--remote=false"], ["--remote=true", "--dashboard=dashboard.test"]]) {
    await expect(mainwpAction(run, ["mainwp-settings", "--enabled=true", ...argv], options, (d) => d)).rejects.toThrow("either");
  }
});

test("the page offers a Dashboard on another server and Install or Activate per site", () => {
  const state = { ...emptyMainwpState(), remote: true, enabled: true };
  state.sites["new.test"] = { status: "inactive", seen: true, checkedAt: "", error: "", ownedPlugin: true, ownedConnection: false };
  state.sites["connected.test"] = { status: "connected", seen: true, checkedAt: "", error: "", ownedPlugin: false, ownedConnection: false };
  const page = dashboardView({ sites: run.sites.map((site) => ({ domain: site.domain, user: site.user, varnishCache: false, varnishPlugin: null })),
    varnish: { enabled: false, sites: {} }, varnishError: "", mainwp: mainwpView(state), mainwpError: "", domainLink: { signIn: true }, domainLinkError: "", jobs: { varnish: null, mainwp: null } });
  expect(page).toContain('<option value="@remote" selected>On another server</option>');
  expect(page).not.toContain("Choose a site");
  expect(page).toContain('<th scope="col" data-sort="mainwp"');
  expect(page).toContain("Install MainWP Child automatically");
  expect(page).not.toContain("Keep every site connected");
  expect(page).toMatch(/data-domain="new.test" data-remote onclick="connectMainwp\(this\)">Activate</);
  expect(page).not.toMatch(/data-domain="manual.test"[^>]*onclick="connectMainwp/);
  // A Dashboard elsewhere connects each site itself, so there is no batch connection.
  expect(page).not.toContain("connectMainwpAll()");
  expect(page).not.toContain("site-checkbox");
  expect(page).not.toMatch(/data-domain="connected.test"[^>]*onclick="connectMainwp/);
  expect(page).not.toContain(">Connect<");
  // With the Dashboard elsewhere, a site named dashboard.test is just another site.
  state.sites["dashboard.test"] = { status: "missing", seen: false, checkedAt: "", error: "", ownedPlugin: false, ownedConnection: false };
  const checked = dashboardView({ sites: run.sites.map((site) => ({ domain: site.domain, user: site.user, varnishCache: false, varnishPlugin: null })),
    varnish: { enabled: false, sites: {} }, varnishError: "", mainwp: mainwpView(state), mainwpError: "", domainLink: { signIn: true }, domainLinkError: "", jobs: { varnish: null, mainwp: null } });
  expect(checked).toMatch(/data-domain="dashboard.test" data-remote onclick="connectMainwp\(this\)">Install</);
});


test("a batch connects the chosen sites, leaves connected ones alone and reports the rest", async () => {
  await configureMainwp(run, options, false, "dashboard.test"); commands = [];
  const progress: string[] = [];
  const result = await syncMainwpAll({ ...run, targets: ["new.test", "manual.test", "connected.test", "dashboard.test", "gone.test"], connect: true },
    { ...options, onProgress: (p) => progress.push(`${p.completed}/${p.total} ${p.site}`) });
  expect(result).toMatchObject({ checked: 3, connected: 2 });
  expect(result.failed).toEqual([
    "dashboard.test: that is not a WordPress site MainWP can manage", "gone.test: that is not a WordPress site MainWP can manage",
  ]);
  const state = readMainwpState(run.statePath);
  // With automation off, choosing a site connects it whether or not it already had a Child.
  expect(state.sites["new.test"]).toMatchObject({ status: "connected", ownedPlugin: true, ownedConnection: true });
  expect(state.sites["manual.test"]).toMatchObject({ status: "connected", ownedPlugin: false, ownedConnection: true });
  expect(state.sites["connected.test"]).toMatchObject({ status: "connected", ownedConnection: false });
  expect(state.sites["network.test"]).toBeUndefined();
  expect(progress).toHaveLength(3);
  expect(progress[0]).toStartWith("0/3 ");
});

test("a job's check reaches every site in as many Dashboard-sized passes as it takes", async () => {
  const many = Array.from({ length: 70 }, (_, i) => `site${i}.test`);
  for (const domain of many) children[domain] = { ...status(), installed: true, files: true };
  const fleet = { ...run, domains: new Set([...run.domains, ...many]),
    sites: [...run.sites, ...many.map((domain, i) => ({ domain, user: `s${i}`, home: `/home/s${i}`, root: `/home/s${i}/htdocs/${domain}`, phpVersion: "8.3" }))] };
  await configureMainwp(fleet, options, false, "dashboard.test"); commands = [];
  const seen: number[] = [];
  const result = await syncMainwpAll(fleet, { ...options, onProgress: (p) => seen.push(p.completed) });
  expect(result).toMatchObject({ checked: 74, connected: 0, pending: 0 });
  expect(commands.filter((c) => c.stdin?.includes('"op":"dashboard-status"'))).toHaveLength(2);
  expect(seen.at(-1)).toBe(73);
  expect(Object.keys(readMainwpState(fleet.statePath).sites)).toHaveLength(74);
});

test("a batch waits for a pending cleanup", async () => {
  saveMainwpState(run.statePath, { ...emptyMainwpState(), dashboard: "dashboard.test", cleanup: true });
  await expect(syncMainwpAll({ ...run, targets: ["new.test"], connect: true }, options)).rejects.toThrow("finish MainWP cleanup");
});
