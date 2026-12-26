// Stager's stale-job recovery, job-record expiry, and orphaned-vhost
// recovery (cmdPrune) was reachable only through an explicit
// `clp-addons action stager prune`. Nothing in provision.ts, no systemd unit,
// and not install.sh ever ran it, so a clone killed by OOM, `systemctl stop`,
// or a reboot left its job record stuck `running` forever -- and cmdClone
// refuses to clone into a target that already has a `queued` or `running`
// record, so the hostname was permanently blocked until a human ran prune by
// hand. These tests exercise the automatic entry point (repair) rather than
// calling cmdPrune directly.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const repo = join(import.meta.dir, "..");

// Everything here except addons/stager/action.ts is stubbed: cli/repair.ts's
// addon-agnostic repair machinery (service user, sudoers, systemd units, the
// master nginx vhost) genuinely touches the host, and this process is not
// actually root. Stager's own action module is left real in the first test
// so the job-state flip and the clone refusal are the real production code,
// not a stand-in for it.
const mockPrelude = String.raw`
  import { mock } from "bun:test";
  Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });

  const realPaths = await import("./lib/paths.ts");
  const __fs = await import("node:fs");
  const __lockDir = __fs.mkdtempSync((await import("node:os")).tmpdir() + "/clp-repair-lock-");
  process.on("exit", () => __fs.rmSync(__lockDir, { recursive: true, force: true }));
  mock.module("./lib/paths.ts", () => ({ ...realPaths, LOCK_DIR: __lockDir, CONFFILES_RELEASED_FLAG: __lockDir + "/conffiles-released" }));
  mock.module("./lib/php-guard.ts", () => ({ reconcilePhpGuard: () => {} }));
  mock.module("./lib/version.ts", () => ({ CLI_VERSION: "1.0.0", DEV_VERSION: "0.0.0-dev" }));
  mock.module("./cli/release.ts", () => ({
    fetchVerified: async () => [],
    loadLocal: () => [],
    resolveRelease: async () => ({ tag: "v1.0.0", assets: new Map() }),
    verifyAttestation: async () => {},
  }));
  const { daemonReload } = await import("./lib/systemd.ts");
  mock.module("./lib/systemd.ts", () => ({ unitActive: () => "active", daemonReload }));
  const __catalog = await import("./addons/catalog.ts");
  // Stager is enabled, and an addon whose config a test points at a file it wrote.
  const { existsSync: __exists } = await import("node:fs");
  const __enabled = (spec) => spec.name === "stager" || __exists(spec.configFile);
  mock.module("./addons/catalog.ts", () => ({ ...__catalog, addonEnabled: __enabled, enabledAddons: () => Object.values(__catalog.ADDONS).filter(__enabled) }));
  mock.module("./cli/provision.ts", () => ({
    ensureDirs: () => {},
    ensureAuthHelperReady: () => {},
    ensureRequiredUnits: () => {},
    ensureServiceUser: () => {},
    ensureTimerArmed: () => {},
    ensurePathWatching: () => {},
    hardenBackups: () => {},
    reconcilePanelIdentity: () => {},
    installUnits: () => ({ manager: false, reconcile: false, newSites: null, certificates: null, dns: null, auth: false, cron: false, systemd: false }),
    applyToggleUnits: () => {},
    platformProvisioned: () => true,
    purgeTwigCache: () => {},
    removeLegacyUnits: () => {},
    startUnits: () => {},
    stopUnits: () => {},
    unitActive: () => "active",
    managerSocketProblem: () => null,
    unitPid: () => null,
    warnIfPanelSessionUnreadable: () => {},
    writeConfig: () => {},
  }));
  const __maintenanceNginx0 = await import("./addons/maintenance/nginx.ts");
  mock.module("./addons/maintenance/nginx.ts", () => ({ ...__maintenanceNginx0, reconcileNginxMaintenance: () => ({ state: "missing", changed: false }) }));
  mock.module("./cli/inject.ts", () => ({
    inspectTemplates: () => [],
    inspect: () => ({ state: "ok" }),
    inspectNginxMaintenance: () => ({ state: "ok" }),
    inspectNginxProxy: () => ({ state: "ok" }),
    masterVhostHost: () => null,
    purgeTwigCache: () => {},
    reconcile: () => ({ statuses: [], changed: false, rebaselined: [] }),
    reconcileNginxProxy: () => ({ state: "ok", changed: false }),
  }));
  globalThis.__repairLog = [];
  class TestFatal extends Error {}
  const __realLog = await import("./lib/log.ts");
  mock.module("./lib/log.ts", () => ({
    ...__realLog,
    Fatal: TestFatal,
    fatal: (message) => { throw new TestFatal(message); },
    log: {
      step: () => {},
      ok: (m) => globalThis.__repairLog.push(["ok", m]),
      warn: (m) => globalThis.__repairLog.push(["warn", m]),
      err: (m) => globalThis.__repairLog.push(["err", m]),
      plain: () => {},
    },
    requireRoot: () => {},
  }));
  const __realCommand = await import("./lib/command.ts");
  mock.module("./lib/command.ts", () => ({
    ...__realCommand,
    run: () => "",
    tryRun: () => ({ ok: true, out: "" }),
  }));
  mock.module("./lib/panel-snapshot.ts", () => ({ generateSnapshot: () => {} }));
  const realSso = await import("./lib/sso-auth.ts");
  mock.module("./lib/sso-auth.ts", () => ({ ...realSso, authenticateRequest: async () => ({ response: null }) }));
  mock.module("./cli/auth-action.ts", () => ({ runAuthActionStdin: async () => 0 }));
  mock.module("./addons/instatic/app/index.ts", () => ({ handle: async () => new Response() }));
  mock.module("./addons/stager/app/index.ts", () => ({ handle: async () => new Response() }));
  mock.module("./lib/mount.ts", () => ({ splitMount: () => null }));
  const appHttp = await import("./lib/app-http.ts");
  const appUi = await import("./lib/app-ui.ts");
  // Spread the real modules: these mocks exist to keep the page cheap to
  // render, not to pin down what the manager is allowed to import from them.
  mock.module("./lib/app-http.ts", () => ({ ...appHttp, SECURITY_HEADERS: {}, esc: (v) => v, escJs: (v) => v }));
  mock.module("./lib/app-ui.ts", () => ({ ...appUi, renderLayout: () => "" }));
  const updateCheck = await import("./lib/update-check.ts");
  mock.module("./lib/update-check.ts", () => ({ ...updateCheck, savedUpdate: () => null, runDailyCheck: async () => null }));
`;

function makeRoot(): { root: string; jobsDir: string; jobDir: string } {
  const root = mkdtempSync(join(tmpdir(), "clp-repair-stager-"));
  const jobsDir = join(root, "jobs");
  const jobDir = join(jobsDir, "20260908T120000Z-aaaaaa");
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  chmodSync(jobDir, 0o700);
  for (const [field, value] of Object.entries({ target: "stg.example.com", state: "running", createdAt: "2026-09-08T12:00:00Z" })) {
    writeFileSync(join(jobDir, field), `${value}\n`, { mode: 0o600 });
    chmodSync(join(jobDir, field), 0o600);
  }
  // Ten minutes old: past the five-minute threshold cmdPrune checks against
  // the job directory's own mtime (findOlderThan), not a stored field.
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(jobDir, old, old);
  return { root, jobsDir, jobDir };
}

function stagerPaths(root: string, jobsDir: string, bin: string): Record<string, string> {
  return {
    lockDir: join(root, "locks"),
    dataBaseDir: join(root, "data"),
    jobsDir,
    panelDb: join(root, "panel.db"),
    clpctl: join(bin, "clpctl"),
    panelIdentityFile: join(root, "identity"),
    nginxVhostDir: join(root, "vhosts"),
    instaticDataDir: join(root, "instatic"),
    actionBinary: join(bin, "clp-addons"),
    tempDir: join(root, "tmp"),
    sqlite3: "sqlite3",
  };
}

test.serial("repair's automatic entry point runs prune for real: a stuck job flips to failed and the target unblocks", () => {
  const { root, jobsDir, jobDir } = makeRoot();
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  // systemd-run is stubbed so the clone attempt below does not try to talk
  // to a real service manager; the point of this test is which record wins
  // the refusal check, not whether this sandbox can start a transient unit.
  writeFileSync(join(bin, "systemd-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(join(bin, "systemd-run"), 0o755);
  mkdirSync(join(root, "vhosts"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });

  const seedDb = String.raw`
    import { Database } from "bun:sqlite";
    const db = new Database(${JSON.stringify(join(root, "panel.db"))});
    db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, root_directory TEXT, application TEXT)");
    db.query("INSERT INTO site (id, domain_name, type, user, root_directory, application) VALUES (1, 'example.com', 'php', 'example', '/home/example/htdocs/example.com', '')").run();
    db.close();
  `;
  spawnSync(process.execPath, ["-e", seedDb], { cwd: repo, encoding: "utf8" });

  const paths = stagerPaths(root, jobsDir, bin);
  const script = `${mockPrelude}
    const realIdentity = await import("./lib/panel-identity.ts");
    mock.module("./lib/panel-identity.ts", () => ({
      ...realIdentity,
      readPanelIdentity: () => ({ primary: "panel.example.test", aliases: [] }),
    }));

    const paths = ${JSON.stringify(paths)};
    const { runAddonRepairs } = await import("./cli/addon-hooks.ts");
    const { STAGER_ADDON } = await import("./addons/stager/addon.ts");
    const stagerSpec = { ...STAGER_ADDON, configFile: "", stateDir: "" };
    const maintenanceOutput = [];
    const { stdio } = await import("./lib/stdio.ts");
    const originalWrite = stdio.out;
    stdio.out = (chunk) => {
      maintenanceOutput.push(chunk);
    };
    try {
      await runAddonRepairs([stagerSpec], { paths });
    } finally {
      stdio.out = originalWrite;
    }

    const { readFileSync } = await import("node:fs");
    const state = readFileSync(${JSON.stringify(jobDir)} + "/state", "utf8").trim();

    const { runStagerAction } = await import("./addons/stager/action.ts");
    const cloneCode = await runStagerAction(["clone", "--source", "example.com", "--target", "stg.example.com"], { paths });

    process.stdout.write(JSON.stringify({ state, cloneCode, maintenanceOutput: maintenanceOutput.join("") }));
  `;
  try {
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    expect(result.status, result.stderr).toBe(0);
    // The automatic repair path suppresses prune's action reply. The manual
    // clone action below still emits its normal reply before this summary.
    const lastLine = result.stdout.trim().split("\n").pop() ?? "";
    const output = JSON.parse(lastLine) as { state: string; cloneCode: number; maintenanceOutput: string };
    expect(output.state).toBe("failed");
    expect(output.cloneCode).toBe(0);
    expect(output.maintenanceOutput).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.serial("a throwing prune does not stop the rest of repair", () => {
  const { root, jobsDir } = makeRoot();
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const paths = stagerPaths(root, jobsDir, bin);

  const script = `${mockPrelude}
    const realAction = await import("./addons/stager/action.ts");
    globalThis.__pruneCalls = [];
    mock.module("./addons/stager/action.ts", () => ({
      ...realAction,
      runStagerAction: async (argv) => {
        globalThis.__pruneCalls.push(argv);
        throw new Error("stager maintenance exploded");
      },
    }));

    const { cmdRepair } = await import("./cli/repair.ts");
    let threw = false;
    try {
      await cmdRepair([]);
    } catch {
      threw = true;
    }
    process.stdout.write(JSON.stringify({
      threw,
      pruneCalls: globalThis.__pruneCalls,
      log: globalThis.__repairLog,
    }));
  `;
  try {
    const result = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout.trim()) as {
      threw: boolean;
      pruneCalls: string[][];
      log: [string, string][];
    };
    // Reachability: repair's automatic path really does call into the stager
    // action layer asking for "prune", with no other arguments.
    expect(output.pruneCalls).toEqual([["prune"]]);
    // Isolation: even though that call threw, cmdRepair itself did not, and
    // ran all the way to its final "repair complete" log line.
    expect(output.threw).toBe(false);
    expect(output.log.some(([level, message]) => level === "warn" && message.includes("prune"))).toBe(true);
    expect(output.log.some(([level, message]) => level === "ok" && message.includes("repair complete"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.serial("repair runs addon maintenance after the anchors and Nginx, and --anchors-only reconciles only those", () => {
  // Stager's prune recovers a vhost a killed clone carried over and runs its
  // own `nginx -t`; running it before the master vhost is repaired would test
  // a configuration that is still broken.
  const script = `${mockPrelude}
    globalThis.__order = [];
    const __maintenanceNginx1 = await import("./addons/maintenance/nginx.ts");
    mock.module("./addons/maintenance/nginx.ts", () => ({ ...__maintenanceNginx1, reconcileNginxMaintenance: () => { globalThis.__order.push("maintenance"); return { state: "missing", changed: false }; } }));
    mock.module("./cli/inject.ts", () => ({
      inspectTemplates: () => [],
      inspect: () => ({ state: "ok" }),
      inspectNginxMaintenance: () => ({ state: "ok" }),
      inspectNginxProxy: () => ({ state: "ok" }),
      masterVhostHost: () => null,
      purgeTwigCache: () => {},
      reconcile: () => { globalThis.__order.push("anchors"); return { statuses: [], changed: false, rebaselined: [] }; },
      reconcileNginxProxy: () => { globalThis.__order.push("nginx"); return { state: "ok", changed: false }; },
    }));
    const realAction = await import("./addons/stager/action.ts");
    mock.module("./addons/stager/action.ts", () => ({
      ...realAction,
      runStagerAction: async (argv) => { globalThis.__order.push(argv.join(" ")); return 0; },
    }));
    const realHooks = await import("./cli/addon-hooks.ts");
    mock.module("./cli/addon-hooks.ts", () => ({
      ...realHooks,
      runNewSiteWork: async () => { globalThis.__order.push("new-site hooks"); },
      tendDisabledStager: async (installed) => { globalThis.__order.push("held mail, " + installed.length + " enabled"); },
    }));
    const { cmdRepair } = await import("./cli/repair.ts");
    await cmdRepair([]);
    const full = globalThis.__order.splice(0);
    await cmdRepair(["--anchors-only"]);
    const anchorsOnly = globalThis.__order.splice(0);
    // There is no panel database here, so the hooks run.
    const { runSyncSites } = await import("./cli/new-sites.ts");
    await runSyncSites([]);
    process.stdout.write(JSON.stringify({ full, anchorsOnly, newSites: globalThis.__order }));
  `;
  const result = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout.trim().split("\n").pop() ?? "") as { full: string[]; anchorsOnly: string[]; newSites: string[] };
  // Stager's held copies are looked after here too, for when it is disabled.
  expect(output.full.at(-1)).toMatch(/^held mail, [1-9]/);
  expect(output.newSites).toEqual(["held mail, 0 enabled", "new-site hooks"]);
  expect(output.full.indexOf("prune")).toBeGreaterThan(output.full.lastIndexOf("anchors"));
  expect(output.full.indexOf("prune")).toBeGreaterThan(output.full.lastIndexOf("nginx"));
  expect(output.full.filter((step) => step === "prune")).toHaveLength(1);
  expect(output.anchorsOnly).toEqual(["anchors", "maintenance", "nginx"]);
});

test.serial("--anchors-only puts System Tweaks' phpMyAdmin rules and backup command back once it is installed", () => {
  const dir = mkdtempSync(join(tmpdir(), "clp-anchors-tweaks-"));
  const config = join(dir, "system-tweaks.conf");
  writeFileSync(config, "");
  const script = `${mockPrelude}
    globalThis.__order = [];
    const __maintenanceNginx2 = await import("./addons/maintenance/nginx.ts");
    mock.module("./addons/maintenance/nginx.ts", () => ({ ...__maintenanceNginx2, reconcileNginxMaintenance: () => ({ state: "missing", changed: false }) }));
    mock.module("./cli/inject.ts", () => ({
      inspectTemplates: () => [],
      inspect: () => ({ state: "ok" }),
      inspectNginxMaintenance: () => ({ state: "ok" }),
      inspectNginxProxy: () => ({ state: "ok" }),
      masterVhostHost: () => null,
      purgeTwigCache: () => {},
      reconcile: () => ({ statuses: [], changed: false, rebaselined: [] }),
      reconcileNginxProxy: () => ({ state: "ok", changed: false }),
    }));
    const realTweaks = await import("./addons/system-tweaks/action.ts");
    mock.module("./addons/system-tweaks/action.ts", () => ({
      ...realTweaks,
      systemTweaksPhpMyAdmin: () => { globalThis.__order.push("phpmyadmin"); return null; },
      systemTweaksBackupCompression: () => { globalThis.__order.push("backup"); return null; },
    }));
    const { ADDONS } = await import("./addons/catalog.ts");
    ADDONS["system-tweaks"].configFile = ${JSON.stringify(config)};
    const { cmdRepair } = await import("./cli/repair.ts");
    await cmdRepair(["--anchors-only"]);
    process.stdout.write(JSON.stringify(globalThis.__order));
  `;
  try {
    const result = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim().split("\n").pop() ?? "")).toEqual(["phpmyadmin", "backup"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.serial("repair leaves Nginx's conffiles alone while an unattended upgrade has them", () => {
  const script = `${mockPrelude}
    globalThis.__order = [];
    mock.module("./cli/conffiles.ts", () => ({ conffilesReleased: () => true }));
    const __maintenanceNginx3 = await import("./addons/maintenance/nginx.ts");
    mock.module("./addons/maintenance/nginx.ts", () => ({ ...__maintenanceNginx3, reconcileNginxMaintenance: () => { globalThis.__order.push("maintenance"); return { state: "missing", changed: false }; } }));
    mock.module("./cli/inject.ts", () => ({
      inspectTemplates: () => [],
      inspect: () => ({ state: "ok" }),
      inspectNginxMaintenance: () => ({ state: "ok" }),
      inspectNginxProxy: () => ({ state: "ok" }),
      masterVhostHost: () => null,
      purgeTwigCache: () => {},
      reconcile: () => { globalThis.__order.push("anchors"); return { statuses: [], changed: false, rebaselined: [] }; },
      reconcileNginxProxy: () => { globalThis.__order.push("nginx"); return { state: "ok", changed: false }; },
    }));
    const { cmdRepair } = await import("./cli/repair.ts");
    await cmdRepair([]);
    await cmdRepair(["--anchors-only"]);
    process.stdout.write(JSON.stringify(globalThis.__order));
  `;
  const result = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout.trim().split("\n").pop() ?? "")).toEqual([]);
});
