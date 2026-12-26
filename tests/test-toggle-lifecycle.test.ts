import { expect, test } from "bun:test";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ADDONS } from "../addons/catalog";
import type { ManagerJobView } from "../manager/action";
import { disableLines } from "../lib/addon-changes";

/**
 * What a toggle is allowed to do.
 *
 * Enabling one addon used to re-run first-install work -- creating the service
 * user, probing the auth helper, sweeping legacy installs -- and then restart
 * the auth socket, the manager, the reconcile timer and the path watcher
 * whether or not anything about them had changed. These assertions are on the
 * exact command sequence rather than on the end state, because the end state
 * was already right; what was wrong was the cost of reaching it, and only the
 * sequence shows that.
 */

const repo = join(import.meta.dir, "..");

interface Run {
  calls: [string, string[]][];
  provision: string[];
  inject: string[];
  /** systemctl calls that change state; the is-active probes are left out. */
  systemd: string[];
  cron: boolean;
  /** What addon hooks ran through the CLI binary. */
  cli: string[];
  warnings: string[];
  /** Steps printed, each with how much provisioning had run by then. */
  said: [string, number][];
  /** The record of a job for several addons. */
  job?: ManagerJobView;
  error?: string;
}

const childScript = String.raw`
import { mock } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const root = process.env.CLP_TEST_ROOT;
writeFileSync(root + "/clp-addons", "#!/bin/sh\necho \"$*\" >> " + root + "/cli-calls\n", { mode: 0o755 });
const calls = [];
const failing = JSON.parse(process.env.CLP_TEST_FAILING ?? "[]");
const provision = [];
const inject = [];
const warnings = [];
const said = [];
const record = (bucket, name) => (...args) => { bucket.push(name); return undefined; };

// Only the paths are redirected. The catalog derives each addon's config file
// and state directory from these, so pointing them at the fixture is enough --
// there is no second list of addons to keep in step.
const realPaths = await import("./lib/paths.ts");
mock.module("./lib/paths.ts", () => ({
  ...realPaths,
  SYSTEMD_DIR: root + "/systemd",
  CONFIG_DIR: root + "/etc",
  STATE_DIR: root + "/state",
  // Spread from the real module, addonStateDir still resolves under the production STATE_DIR.
  addonStateDir: (addon) => root + "/state/" + addon,
  LIBEXEC_DIR: root + "/libexec",
  LOCK_DIR: root + "/lock",
  SOCKET_DIR: root + "/run",
  PHP_ROOT: root + "/php",
  PHP_FPM_BIN_DIR: root + "/sbin",
  INSTATIC_BACKUP_CRON: root + "/cron.d/instatic-backup",
  // What an addon's hooks run; nothing here may reach the real binary.
  CLI_BIN: root + "/clp-addons",
  // The fixture's files are the test's own, not root's.
  ROOT_UID: process.getuid(),
}));

const realLog = await import("./lib/log.ts");
class TestFatal extends Error {}
mock.module("./lib/log.ts", () => ({
  ...realLog,
  Fatal: TestFatal,
  fatal: (message) => { throw new TestFatal(message); },
  log: { step: (message) => { said.push([message, provision.length]); }, ok: () => {}, warn: (message) => { warnings.push(message); }, err: () => {}, plain: () => {} },
  requireRoot: () => {},
}));
const realCommand = await import("./lib/command.ts");
mock.module("./lib/command.ts", () => ({
  ...realCommand,
  run: (cmd, args) => { calls.push([cmd, args]); return cmd === "id" ? "0" : ""; },
  tryRun: (cmd, args) => {
    calls.push([cmd, args]);
    const line = [cmd, ...args].join(" ");
    const out = args[0] === "is-enabled" ? "enabled"
      : args[0] === "is-active" ? args.slice(1).map(() => "active").join("\n")
      : args.includes("NextElapseUSecRealtime") ? "1" : "";
    return { ok: !failing.some((needle) => line.includes(needle)), out };
  },
}));

// The real installUnits, applyToggleUnits, writeConfig, addonEnabled and
// platformProvisioned are under test. Everything replaced below either needs
// root or reaches outside the fixture; each records that it was reached, which
// is most of what these tests assert.
const realProvision = await import("./cli/provision.ts");
const realStartUnits = realProvision.startUnits;
const { daemonReload } = await import("./lib/systemd.ts");
mock.module("./lib/systemd.ts", () => ({ unitActive: () => "active", serviceInstalled: () => false, daemonReload }));
mock.module("./cli/provision.ts", () => ({
  ...realProvision,
  ensureDirs: record(provision, "ensureDirs"),
  ensureServiceUser: record(provision, "ensureServiceUser"),
  ensureAuthHelperReady: record(provision, "ensureAuthHelperReady"),
  ensureRequiredUnits: record(provision, "ensureRequiredUnits"),
  ensureTimerArmed: record(provision, "ensureTimerArmed"),
  hardenBackups: record(provision, "hardenBackups"),
  reconcilePanelIdentity: record(provision, "reconcilePanelIdentity"),
  removeLegacyUnits: record(provision, "removeLegacyUnits"),
  startUnits: record(provision, "startUnits"),
  stopUnits: record(provision, "stopUnits"),
  purgeTwigCache: record(provision, "purgeTwigCache"),
  warnIfPanelSessionUnreadable: () => {},
  unitActive: () => "active",
  unitPid: () => null,
}));
const __maintenanceNginx0 = await import("./addons/maintenance/nginx.ts");
mock.module("./addons/maintenance/nginx.ts", () => ({ ...__maintenanceNginx0, reconcileNginxMaintenance: ({ enabled }) => {
  inject.push("maintenance:" + enabled);
  if (failing.includes("maintenance:" + enabled)) throw new Error("global_settings is not writable");
  return { state: "ok", changed: false };
} }));
mock.module("./cli/inject.ts", () => ({
  inspectTemplates: () => [],
  inspect: () => ({ state: "ok" }),
  inspectNginxMaintenance: () => ({ state: "ok" }),
  inspectNginxProxy: () => ({ state: "ok" }),
  masterVhostHost: () => null,
  purgeTwigCache: record(inject, "purgeTwigCache"),
  reconcile: (injections) => {
    inject.push("reconcile:" + injections.length);
    if (failing.includes("templates")) throw new Error("template is not writable");
    return { statuses: [], changed: false, rebaselined: [] };
  },
  reconcileNginxProxy: () => { inject.push("proxy"); return { state: "ok", changed: false }; },
  findMasterVhost: () => null,
  panelVhostWatchPath: () => null,
}));
const realMaintenance = await import("./addons/maintenance/action.ts");
mock.module("./addons/maintenance/action.ts", () => ({
  ...realMaintenance,
  ensureMaintenanceData: () => {},
}));
const realSnapshot = await import("./lib/panel-snapshot.ts");
mock.module("./lib/panel-snapshot.ts", () => ({ ...realSnapshot, generateSnapshot: () => {} }));
const realSso = await import("./lib/sso-auth.ts");
mock.module("./lib/sso-auth.ts", () => ({
  ...realSso,
  authenticateRequest: async () => ({ response: null }),
  panelUserUid: () => 1000,
}));

const { ADDONS } = await import("./addons/catalog.ts");
for (const name of Object.keys(ADDONS)) if (failing.includes("activate:" + name)) ADDONS[name].activate = () => { throw new Error(name + " did not activate"); };
const cli = await import("./cli/toggle.ts");
let error;
let job;
try {
  for (const step of JSON.parse(process.env.CLP_TEST_STEPS)) {
    if (step.verb === "enable") await cli.applyEnable(step.addon);
    else if (step.verb === "disable") await cli.applyDisable(step.addon, step.refuse && (() => { throw new Error(step.refuse); }));
    else if (step.verb === "job") {
      const { readManagerJob, runManagerJob } = await import("./manager/action.ts");
      const id = "20261224T090000Z-aaaaaa";
      const dir = root + "/jobs/" + id;
      mkdirSync(dir, { recursive: true });
      const fields = { kind: step.kind, addon: "", state: "queued", addons: JSON.stringify(step.addons.map((name) => ({ name, state: "queued", error: "" }))) };
      for (const [field, value] of Object.entries(fields)) writeFileSync(dir + "/" + field, value + "\n");
      await runManagerJob(id, { enable: cli.applyEnable, disable: cli.applyDisable }, root + "/jobs", undefined, root + "/setup-checks.json");
      ({ job } = readManagerJob(id, root + "/jobs"));
    }
    else if (step.verb === "start") realStartUnits({ beforeManagerRestart: () => calls.push(["beforeManagerRestart", []]), ...(step.unitChanges ? { unitChanges: step.unitChanges } : {}) });
    else if (step.verb === "uninstall") (await import("./cli/uninstall.ts")).cmdSelfUninstall(["--yes"]);
    // A between-steps nudge, so a test can spoil a unit file the way something
    // outside this binary would and watch the next toggle put it back.
    else chmodSync(root + "/systemd/" + step.addon, step.mode);
  }
} catch (err) {
  error = err instanceof Error ? err.message : String(err);
}
console.log(JSON.stringify({
  calls,
  provision,
  inject,
  systemd: calls
    .filter(([cmd, args]) => cmd === "systemctl" && args[0] !== "is-active")
    .map(([, args]) => args.join(" ")),
  cron: existsSync(root + "/cron.d/instatic-backup"),
  cli: existsSync(root + "/cli-calls") ? readFileSync(root + "/cli-calls", "utf8").trim().split("\n") : [],
  warnings,
  said,
  job,
  error,
}));
`;

function fixture(options: { provisioned: boolean; enabled: string[] }): string {
  const root = mkdtempSync(join(tmpdir(), "toggle-test-"));
  for (const dir of ["etc", "state", "systemd", "cron.d", "libexec", "lock", "run"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  if (options.provisioned) {
    for (const unit of ["clp-addons.service", "clp-addons-auth.socket", "clp-addons-auth.service"]) {
      writeFileSync(join(root, "systemd", unit), "# placeholder\n");
    }
  }
  for (const name of options.enabled) {
    writeFileSync(join(root, "etc", `${name}.conf`), `# clp-addons: ${name}\nRUN_AS=clp-addons\n`);
    // An addon's own units are part of "already enabled": a disable has to
    // find them to stop and remove them.
    const units: Record<string, string[]> = {
      firewall: [
        "clp-addons-new-sites.path", "clp-addons-new-sites.service", "clp-addons-new-site-rows.path", "clp-addons-firewall.path", "clp-addons-firewall.service",
      ],
      smtp: ["clp-addons-new-sites.path", "clp-addons-new-sites.service", "clp-addons-new-site-rows.path"],
      stager: ["clp-addons-new-sites.path", "clp-addons-new-sites.service", "clp-addons-new-site-rows.path"],
      dns: ["clp-addons-new-sites.path", "clp-addons-new-sites.service", "clp-addons-new-site-rows.path"],
      "wp-tools": ["clp-addons-new-sites.path", "clp-addons-new-sites.service", "clp-addons-certificates.path", "clp-addons-certificates.service"],
    };
    for (const unit of units[name] ?? []) writeFileSync(join(root, "systemd", unit), "# placeholder\n");
  }
  return root;
}

/** Units enabled at boot, whichever way systemctl was asked. */
const enabledUnits = (run: Run) => run.systemd.filter((call) => call.startsWith("enable ")).flatMap((call) => call.split(" ").slice(1));

type Step =
  | { verb: "enable" | "disable"; addon: string; refuse?: string }
  | { verb: "job"; kind: "enable" | "disable"; addons: string[] }
  | { verb: "uninstall" }
  | { verb: "start"; unitChanges?: { manager: boolean; reconcile: boolean; newSites: "added" | "removed" | null; certificates: "added" | "removed" | null; firewall: "added" | "removed" | null; auth: boolean; cron: boolean; systemd: boolean } }
  | { verb: "chmod"; addon: string; mode: number };

function toggle(
  steps: Step[],
  options: { provisioned?: boolean; enabled?: string[]; failing?: string[]; root?: string; version?: string } = {},
): Run & { root: string } {
  // A caller may hand back a root a previous toggle left, so a test can spoil
  // what that toggle wrote and watch the next one find it.
  const root = options.root
    ?? fixture({ provisioned: options.provisioned ?? true, enabled: options.enabled ?? [] });
  const result = spawnSync(process.execPath, ["-e", childScript], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      CLP_TEST_ROOT: root,
      CLP_TEST_STEPS: JSON.stringify(steps),
      CLP_TEST_FAILING: JSON.stringify(options.failing ?? []),
      ...(options.version ? { CLP_ADDONS_VERSION: options.version } : {}),
    },
  });
  if (result.status !== 0) throw new Error(`child failed: ${result.stderr}`);
  const line = result.stdout.trim().split("\n").at(-1)!;
  return { ...(JSON.parse(line) as Run), root };
}

test("enabling an addon restarts nothing that was already running", () => {
  const run = toggle([{ verb: "enable", addon: "maintenance" }]);
  expect(run.error).toBeUndefined();
  // The manager unit's text changes with the addon set, so systemd is told.
  expect(run.systemd).toEqual(["daemon-reload"]);
  // Not the auth socket, not the manager, not the armed reconcile timer.
  expect(run.systemd.join(" ")).not.toContain("restart");
  expect(run.provision).not.toContain("startUnits");
});

test("a toggle does not re-run first-install work", () => {
  const run = toggle([{ verb: "enable", addon: "stager" }]);
  for (const step of ["ensureServiceUser", "ensureAuthHelperReady", "removeLegacyUnits"]) {
    expect(run.provision).not.toContain(step);
  }
  // The addon's own dependencies are still checked: that is about this addon,
  // not about whether the box has ever been set up.
  expect(run.provision).toContain("ensureRequiredUnits");
});

test("enable says what the addon changes before changing anything, once, and does not wait for an answer", () => {
  const run = toggle([{ verb: "enable", addon: "maintenance" }, { verb: "enable", addon: "maintenance" }, { verb: "enable", addon: "stager" }]);
  expect(run.error).toBeUndefined();
  expect(run.said).toEqual(ADDONS.maintenance!.enabling!.map((line) => [line, 0]));

  const docker = toggle([{ verb: "enable", addon: "instatic" }]);
  expect(docker.said[0]).toEqual([expect.stringContaining("Docker is not installed."), 0]);
});

test("disable says what stays before taking anything away, and only when there is something to disable", () => {
  const run = toggle([{ verb: "disable", addon: "dns" }, { verb: "disable", addon: "dns" }], { enabled: ["dns"] });
  expect(run.error).toBeUndefined();
  expect(run.said).toEqual(disableLines(ADDONS.dns!).map((line) => [line, 0]));
});

test("enabling an addon marks its earlier release notes read, and only its own", () => {
  // Updated from 2.1.3: DNS and Git changed in 2.5.0, and Git is on already.
  const root = fixture({ provisioned: true, enabled: ["git"] });
  const manager = join(root, "state", "manager");
  // Not writable by others, or the lock sets the folder aside.
  mkdirSync(manager, { recursive: true, mode: 0o755 });
  writeFileSync(join(manager, "news-since"), "2.1.3\n");
  const seen = (): string[] => existsSync(join(manager, "news-seen.json")) ? JSON.parse(readFileSync(join(manager, "news-seen.json"), "utf8")) : [];
  const enable = (addon: string) => toggle([{ verb: "enable", addon }], { root, version: "2.5.0" });

  // Enabling what is on already is a repair, and its notes are news to someone.
  expect(enable("git").error).toBeUndefined();
  expect(seen()).toEqual([]);

  // The notes are a courtesy: one that cannot be saved does not fail the enable.
  mkdirSync(join(manager, "news-seen.json"));
  const failed = enable("dns");
  expect(failed.error).toBeUndefined();
  expect(existsSync(join(root, "etc", "dns.conf"))).toBe(true);
  expect(failed.warnings.join("\n")).toContain("dns: could not mark its earlier release notes as read");
  rmSync(join(manager, "news-seen.json"), { recursive: true });

  expect(toggle([{ verb: "disable", addon: "dns" }, { verb: "enable", addon: "dns" }], { root, version: "2.5.0" }).error).toBeUndefined();
  expect(seen().length).toBeGreaterThan(0);
  expect(seen().every((key) => key.startsWith("dns@"))).toBe(true);
}, 30_000);

test("an addon whose activation fails stays on with its earlier release notes read, which a retry would leave", () => {
  const root = fixture({ provisioned: true, enabled: [] });
  const manager = join(root, "state", "manager");
  mkdirSync(manager, { recursive: true, mode: 0o755 });
  writeFileSync(join(manager, "news-since"), "2.1.3\n");
  const run = toggle([{ verb: "enable", addon: "dns" }], { root, version: "2.5.0", failing: ["activate:dns"] });
  expect(run.error).toBe("dns did not activate");
  expect(existsSync(join(root, "etc", "dns.conf"))).toBe(true);
  expect(readFileSync(join(manager, "news-seen.json"), "utf8")).toContain('"dns@');
});

test("enabling on a box that was never installed runs the full bootstrap", () => {
  const run = toggle([{ verb: "enable", addon: "stager" }], { provisioned: false });
  expect(run.error).toBeUndefined();
  expect(run.provision).toContain("ensureServiceUser");
  expect(run.provision).toContain("ensureAuthHelperReady");
  expect(run.provision).toContain("startUnits");
  expect(run.inject).toContain("proxy");
  expect(readFileSync(join(run.root, "systemd", "apt-daily-upgrade.service.d", "50-clp-addons.conf"), "utf8")).toContain("apt-hook pre");
});

test("re-enabling an addon that is already on changes and reloads nothing", () => {
  const run = toggle([{ verb: "enable", addon: "maintenance" }, { verb: "enable", addon: "maintenance" }]);
  expect(run.error).toBeUndefined();
  // One daemon-reload for the first toggle, none for the second: the second
  // wrote the same manager unit text it found.
  expect(run.systemd).toEqual(["daemon-reload"]);
});

test("Firewall uses the shared new-site watcher, not a timer of its own, and brings the firewall watcher", () => {
  const on = toggle([{ verb: "enable", addon: "firewall" }]);
  expect(on.error).toBeUndefined();
  expect(enabledUnits(on)).toContain("clp-addons-new-sites.path");
  expect(enabledUnits(on)).toContain("clp-addons-firewall.path");

  const off = toggle([{ verb: "disable", addon: "firewall" }], { enabled: ["firewall"] });
  expect(off.error).toBeUndefined();
  expect(off.systemd).toContain("disable --now clp-addons-new-sites.path");
  expect(off.systemd).toContain("disable --now clp-addons-firewall.path");
  expect(existsSync(join(off.root, "systemd", "clp-addons-new-sites.path"))).toBe(false);
  expect(existsSync(join(off.root, "systemd", "clp-addons-firewall.path"))).toBe(false);
});

test("the shared new-site watcher is started when its units appear and stopped when they go", () => {
  const on = toggle([{ verb: "enable", addon: "smtp" }]);
  expect(on.error).toBeUndefined();
  expect(enabledUnits(on)).toContain("clp-addons-new-sites.path");
  expect(on.systemd).toContain("restart clp-addons-new-sites.path");
  // Disable withdrew the saved policy, so enable puts it back.
  expect(on.cli).toEqual(["action smtp reconcile"]);
  const service = readFileSync(join(on.root, "systemd", "clp-addons-new-sites.service"), "utf8");
  // A row that comes after its vhost wakes the service through the rows watcher, not a second timed run.
  expect(service).toMatch(/\nExecStart=\/\S+ sync-sites\n$/);
  expect(service).not.toContain("sleep");
  // The rows watcher can start it several times in a few seconds; a start limit would fail it.
  expect(service).toContain("StartLimitIntervalSec=0");
  expect(readFileSync(join(on.root, "systemd", "clp-addons-new-sites.path"), "utf8")).toContain("PathChanged=/etc/nginx/sites-enabled");
  // The rows watcher is started by sync-sites while a vhost waits for its row, never at boot.
  const rows = readFileSync(join(on.root, "systemd", "clp-addons-new-site-rows.path"), "utf8");
  expect(rows).toContain("PathChanged=/home/clp/htdocs/app/data\nUnit=clp-addons-new-sites.service");
  expect(rows).not.toContain("[Install]");
  expect(on.systemd.join(" ")).not.toContain("clp-addons-new-site-rows.path");

  const off = toggle([{ verb: "disable", addon: "smtp" }], { enabled: ["smtp"] });
  expect(off.error).toBeUndefined();
  expect(off.cli).toEqual(["action smtp deactivate"]);
  expect(off.systemd).toContain("disable --now clp-addons-new-sites.path");
  expect(off.systemd).toContain("stop clp-addons-new-site-rows.path");
  expect(existsSync(join(off.root, "systemd", "clp-addons-new-sites.path"))).toBe(false);
  expect(existsSync(join(off.root, "systemd", "clp-addons-new-sites.service"))).toBe(false);
  expect(existsSync(join(off.root, "systemd", "clp-addons-new-site-rows.path"))).toBe(false);
});

test("new watchers are enabled before the one reload, and started after it", () => {
  const run = toggle([{ verb: "enable", addon: "firewall" }]);
  expect(run.error).toBeUndefined();
  expect(run.systemd.slice(0, 4)).toEqual([
    "enable --no-reload clp-addons-new-sites.path clp-addons-firewall.path",
    "daemon-reload",
    "restart clp-addons-new-sites.path",
    "restart clp-addons-firewall.path",
  ]);
  expect(run.systemd.filter((call) => call === "daemon-reload" || /^enable (?!--no-reload)/.test(call))).toEqual(["daemon-reload"]);
});

test("a watcher whose unit file changed is loaded and started again", () => {
  const run = toggle([
    { verb: "enable", addon: "smtp" },
    { verb: "chmod", addon: "clp-addons-new-sites.path", mode: 0o666 },
    { verb: "enable", addon: "smtp" },
  ]);
  const once = ["enable --no-reload clp-addons-new-sites.path", "daemon-reload", "restart clp-addons-new-sites.path"];
  expect(run.error).toBeUndefined();
  expect(run.systemd.filter((call) => call === "daemon-reload" || call.includes("new-sites.path"))).toEqual([...once, ...once]);
});

test("a watcher that could not be enabled without a reload is enabled the plain way", () => {
  const run = toggle([{ verb: "enable", addon: "smtp" }], { failing: ["enable --no-reload"] });
  expect(run.error).toBeUndefined();
  expect(run.systemd.slice(0, 4)).toEqual([
    "enable --no-reload clp-addons-new-sites.path", "daemon-reload", "enable clp-addons-new-sites.path", "restart clp-addons-new-sites.path",
  ]);
});

test("starting the platform enables every unit in one call, then restarts them with the auth helper first", () => {
  const run = toggle([{ verb: "start" }], { enabled: ["firewall", "wp-tools"] });
  expect(run.error).toBeUndefined();
  const units = [
    "clp-addons-auth.socket", "clp-addons-auth.service", "clp-addons.service", "clp-addons-reconcile.timer", "clp-addons-anchor.path",
    "clp-addons-new-sites.path", "clp-addons-certificates.path", "clp-addons-firewall.path",
  ];
  const calls = run.calls.map(([cmd, args]) => [cmd === "systemctl" ? "" : cmd, ...args].join(" ").trim());
  expect(calls.slice(0, 10)).toEqual([
    `enable ${units.join(" ")}`,
    ...units.slice(0, 2).map((unit) => `restart ${unit}`), "beforeManagerRestart", ...units.slice(2).map((unit) => `restart ${unit}`),
  ]);
  expect(calls.slice(10).some((call) => /^(enable|restart)/.test(call))).toBe(false);
});

test("update startUnits skips systemctl enable and active watcher restarts when unit files did not change", () => {
  const unchanged = { manager: false, reconcile: false, newSites: null, certificates: null, firewall: null, auth: false, cron: false, systemd: false };
  const run = toggle([{ verb: "start", unitChanges: unchanged }], { enabled: ["firewall", "wp-tools"] });
  expect(run.error).toBeUndefined();
  const cmds = run.calls.map(([cmd, args]) => [cmd === "systemctl" ? "" : cmd, ...args].join(" ").trim());
  expect(cmds.some((cmd) => cmd.startsWith("enable "))).toBe(false);
  expect(cmds.filter((cmd) => cmd.startsWith("restart "))).toEqual([
    "restart clp-addons-auth.service",
    "restart clp-addons.service",
  ]);
  expect(cmds.indexOf("beforeManagerRestart")).toBeLessThan(cmds.indexOf("restart clp-addons.service"));
});

test("WP Tools brings the certificate watcher with it, and takes it away again", () => {
  const on = toggle([{ verb: "enable", addon: "wp-tools" }]);
  expect(on.error).toBeUndefined();
  expect(enabledUnits(on)).toContain("clp-addons-certificates.path");
  expect(on.systemd).toContain("restart clp-addons-certificates.path");
  expect(enabledUnits(on)).toContain("clp-addons-new-sites.path");
  expect(readFileSync(join(on.root, "systemd", "clp-addons-certificates.path"), "utf8")).toContain("PathChanged=/etc/nginx/ssl-certificates");

  const off = toggle([{ verb: "disable", addon: "wp-tools" }], { enabled: ["wp-tools"] });
  expect(off.error).toBeUndefined();
  expect(off.systemd).toContain("disable --now clp-addons-certificates.path");
  expect(existsSync(join(off.root, "systemd", "clp-addons-certificates.path"))).toBe(false);
  expect(existsSync(join(off.root, "systemd", "clp-addons-certificates.service"))).toBe(false);
});

test("the watcher stays while SMTP still uses it, and disabling DNS stops its transient pass", () => {
  const on = toggle([{ verb: "enable", addon: "dns" }], { enabled: ["smtp"] });
  expect(on.error).toBeUndefined();

  const off = toggle([{ verb: "disable", addon: "dns" }], { enabled: ["smtp", "dns"] });
  expect(off.error).toBeUndefined();
  // Disabling stops a check that is running and changes nothing in Cloudflare.
  expect(off.systemd).toContain("stop clp-addon-dns-reconcile");
  expect(existsSync(join(off.root, "systemd", "clp-addons-new-sites.path"))).toBe(true);
  expect(off.cli).toEqual([]);
});

test("an addon with no panel markup does not touch the panel templates", () => {
  // SMTP Relay declares no injection targets, so there is nothing to patch
  // and no Twig cache to purge.
  const run = toggle([{ verb: "enable", addon: "smtp" }]);
  expect(run.error).toBeUndefined();
  expect(run.inject).toEqual([]);
});

test("an addon with panel markup reconciles the anchors once", () => {
  const run = toggle([{ verb: "enable", addon: "stager" }]);
  expect(run.inject.filter((entry) => entry.startsWith("reconcile:")).length).toBe(1);
});

test("the Instatic backup cron appears with the addon and goes with it", () => {
  const on = toggle([{ verb: "enable", addon: "instatic" }]);
  expect(on.cron).toBe(true);
  const off = toggle([{ verb: "disable", addon: "instatic" }], { enabled: ["instatic"] });
  expect(off.cron).toBe(false);
});

test("only the toggled addon's config file is rewritten", () => {
  const run = toggle([{ verb: "enable", addon: "stager" }], { enabled: ["instatic"] });
  const instatic = readFileSync(join(run.root, "etc", "instatic.conf"), "utf8");
  // Still the fixture's own bytes: an enable used to rewrite every installed
  // addon's config with force, which is an install's job, not a toggle's.
  expect(instatic).toBe("# clp-addons: instatic\nRUN_AS=clp-addons\n");
  expect(existsSync(join(run.root, "etc", "stager.conf"))).toBe(true);
});

test("the panel identity is reconciled only when the enabled set empties or fills", () => {
  const first = toggle([{ verb: "enable", addon: "stager" }]);
  expect(first.provision).toContain("reconcilePanelIdentity");

  const second = toggle([{ verb: "enable", addon: "stager" }], { enabled: ["instatic"] });
  expect(second.provision).not.toContain("reconcilePanelIdentity");

  const last = toggle([{ verb: "disable", addon: "stager" }], { enabled: ["stager"] });
  expect(last.provision).toContain("reconcilePanelIdentity");

  const notLast = toggle([{ verb: "disable", addon: "stager" }], { enabled: ["stager", "instatic"] });
  expect(notLast.provision).not.toContain("reconcilePanelIdentity");
});

test("disabling leaves the addon's state directory and removes only its config", () => {
  const run = toggle([{ verb: "disable", addon: "stager" }], { enabled: ["stager", "instatic"] });
  expect(existsSync(join(run.root, "etc", "stager.conf"))).toBe(false);
  expect(existsSync(join(run.root, "etc", "instatic.conf"))).toBe(true);
  expect(existsSync(join(run.root, "state"))).toBe(true);
});

test("the manager unit written by a toggle orders it after what the enabled set needs", () => {
  const unit = (enabled: string[]) =>
    readFileSync(join(toggle([{ verb: "enable", addon: "stager" }], { enabled }).root, "systemd", "clp-addons.service"), "utf8");
  expect(unit(["instatic"])).toMatch(/^After=.* docker\.service$/m);
  expect(unit(["maintenance"])).not.toContain("docker.service");
});

test("a spoiled unit file is rewritten even though its text still matches", () => {
  // Before installUnits answered a delta, repair rewrote every unit whatever
  // its state, and so put a mode like this back as a side effect. The delta
  // has to keep doing it: nothing in clp-addons.service says User=, so systemd
  // runs what it names as root.
  const run = toggle([
    { verb: "enable", addon: "maintenance" },
    { verb: "chmod", addon: "clp-addons.service", mode: 0o666 },
    { verb: "enable", addon: "maintenance" },
  ]);
  expect(run.error).toBeUndefined();
  // Two reloads: the first toggle wrote the unit, the third put its mode back.
  expect(run.systemd).toEqual(["daemon-reload", "daemon-reload"]);
  expect(lstatSync(join(run.root, "systemd", "clp-addons.service")).mode & 0o7777).toBe(0o644);
});

test("a symlink standing in for a unit file is replaced by a real one", () => {
  const run = toggle([{ verb: "enable", addon: "stager" }]);
  const unit = join(run.root, "systemd", "clp-addons.service");
  const decoy = join(run.root, "decoy.service");
  writeFileSync(decoy, readFileSync(unit, "utf8"));
  rmSync(unit);
  symlinkSync(decoy, unit);

  const again = toggle([{ verb: "enable", addon: "stager" }], { root: run.root, enabled: ["stager"] });
  expect(again.error).toBeUndefined();
  expect(again.systemd).toContain("daemon-reload");
  expect(lstatSync(unit).isSymbolicLink()).toBe(false);
  // The decoy is untouched: a write through the link would have followed it.
  expect(readFileSync(decoy, "utf8")).toBe(readFileSync(unit, "utf8"));
});

test("a box whose manager never started is bootstrapped rather than deltaed", () => {
  // bootstrapProvision writes the unit files well before it calls startUnits,
  // so a run that failed in between leaves exactly these files behind. The
  // delta path starts nothing, and would have reported success over a box with
  // no manager running.
  const run = toggle([{ verb: "enable", addon: "stager" }], {
    failing: ["is-active --quiet clp-addons.service"],
  });
  expect(run.error).toBeUndefined();
  expect(run.provision).toContain("ensureServiceUser");
  expect(run.provision).toContain("startUnits");
});

test("a box whose reconcile timer is not armed is bootstrapped too", () => {
  const run = toggle([{ verb: "enable", addon: "stager" }], {
    failing: ["is-active --quiet clp-addons-reconcile.timer"],
  });
  expect(run.error).toBeUndefined();
  expect(run.provision).toContain("startUnits");
});

test("a first enable that fails part-way leaves the addon disabled, whatever its undo runs into", () => {
  const run = toggle([{ verb: "enable", addon: "stager" }], { failing: ["templates"] });
  expect(run.error).toBe("template is not writable");
  expect(existsSync(join(run.root, "etc", "stager.conf"))).toBe(false);
  expect(run.provision.filter((step) => step === "reconcilePanelIdentity")).toHaveLength(2);

  const block = toggle([{ verb: "enable", addon: "maintenance" }], { enabled: ["instatic"], failing: ["maintenance:true"] });
  expect(block.error).toBe("global_settings is not writable");
  expect(existsSync(join(block.root, "etc", "maintenance.conf"))).toBe(false);
  expect(existsSync(join(block.root, "etc", "instatic.conf"))).toBe(true);
  expect(block.inject).toContain("maintenance:false");
});

test("a disable refused under the operation lock changes nothing", () => {
  const run = toggle([{ verb: "disable", addon: "dns", refuse: "locked since" }], { enabled: ["dns"] });
  expect(run.error).toBe("locked since");
  expect(run.systemd).toEqual([]);
  expect(existsSync(join(run.root, "etc", "dns.conf"))).toBe(true);
});

test("one job for several undoes only the one that failed, and one whose last step failed stays on", () => {
  const { job, root, error } = toggle([{ verb: "job", kind: "enable", addons: ["maintenance", "dns", "git"] }], { failing: ["maintenance:true", "activate:dns"] });
  expect(error).toBeUndefined();
  expect(job!.state).toBe("partial");
  expect(job!.addons!.map(({ name, state, enabled, error }) => [name, state, enabled, error])).toEqual([
    ["maintenance", "failed", false, "global_settings is not writable"], ["dns", "failed", true, "dns did not activate"], ["git", "done", undefined, ""],
  ]);
  expect(["maintenance", "dns", "git"].map((name) => existsSync(join(root, "etc", `${name}.conf`)))).toEqual([false, true, true]);
  // DNS is on, so two of the three are.
  expect(job!.step).toBe("enabled 2 of 3 addons");
}, 30_000);

test("a first enable that fails stops the watchers it added", () => {
  const run = toggle([{ verb: "enable", addon: "wp-tools" }], { failing: ["templates"] });
  expect(run.error).toBe("template is not writable");
  expect(existsSync(join(run.root, "systemd", "clp-addons-certificates.path"))).toBe(false);
});

test("enabling an enabled addon again keeps it enabled when that fails", () => {
  const run = toggle([{ verb: "enable", addon: "stager" }], { enabled: ["stager"], failing: ["templates"] });
  expect(run.error).toBe("template is not writable");
  expect(existsSync(join(run.root, "etc", "stager.conf"))).toBe(true);
});

test("a disable whose Nginx change cannot be removed still finishes, and says so", () => {
  const run = toggle([{ verb: "disable", addon: "maintenance" }], { enabled: ["maintenance"], failing: ["maintenance:false"] });
  expect(run.error).toContain("maintenance is disabled, but its change to CloudPanel's Nginx settings could not be removed");
  expect(existsSync(join(run.root, "etc", "maintenance.conf"))).toBe(false);
  expect(run.provision).toContain("reconcilePanelIdentity");
  expect(run.systemd).toContain("daemon-reload");
});

test("DNS can be disabled and re-enabled without SMTP, keeping its state", () => {
  const on = toggle([{ verb: "enable", addon: "dns" }]);
  expect(on.error).toBeUndefined();
  expect(enabledUnits(on)).toContain("clp-addons-new-sites.path");
  expect(on.calls.some(([cmd, args]) => cmd === "systemctl" && args.includes("postfix"))).toBe(false);
  const state = join(on.root, "state", "dns");
  mkdirSync(state, { recursive: true });
  const policy = join(state, "policy.json");
  writeFileSync(policy, "kept policy", { mode: 0o600 });
  const off = toggle([{ verb: "disable", addon: "dns" }], { root: on.root });
  expect(off.error).toBeUndefined();
  expect(off.systemd).toContain("stop clp-addon-dns-reconcile");
  expect(existsSync(join(off.root, "systemd", "clp-addons-new-sites.path"))).toBe(false);
  const again = toggle([{ verb: "enable", addon: "dns" }], { root: on.root });
  expect(again.error).toBeUndefined();
  expect(enabledUnits(again)).toContain("clp-addons-new-sites.path");
  expect(readFileSync(policy, "utf8")).toBe("kept policy");
});

// --- the PHP upload-progress guard ---------------------------------------------

/** One PHP-FPM, with System Tweaks enabled and its guard opted out. */
function optedOutFixture(alsoEnabled: string[] = []): { root: string; guard: string } {
  const root = fixture({ provisioned: true, enabled: ["system-tweaks", ...alsoEnabled] });
  mkdirSync(join(root, "php", "8.3", "fpm", "conf.d"), { recursive: true });
  mkdirSync(join(root, "sbin"), { recursive: true });
  writeFileSync(join(root, "sbin", "php-fpm8.3"), "");
  mkdirSync(join(root, "state", "system-tweaks"), { recursive: true });
  writeFileSync(join(root, "state", "system-tweaks", "settings.json"), JSON.stringify({ version: 1, uploadProgressGuard: false }), { mode: 0o600 });
  return { root, guard: join(root, "php", "8.3", "fpm", "conf.d", "99-clp-addons-upload-progress.ini") };
}

test("disabling System Tweaks puts its opted-out guard back, even with no addon left", () => {
  const { root, guard } = optedOutFixture();
  const run = toggle([{ verb: "disable", addon: "system-tweaks" }], { root });
  expect(run.error).toBeUndefined();
  expect(existsSync(guard)).toBe(true);
});

test("a guard that fails its config test does not stop a disable", () => {
  const { root, guard } = optedOutFixture(["maintenance"]);
  const run = toggle([{ verb: "disable", addon: "system-tweaks" }], { root, failing: ["php-fpm8.3 -t"] });
  expect(run.error).toBeUndefined();
  expect(existsSync(join(root, "etc", "system-tweaks.conf"))).toBe(false);
  expect(existsSync(guard)).toBe(false);
  expect(run.warnings.some((line) => line.includes("repair will retry"))).toBe(true);
});

test("self-uninstall refuses while an addon is enabled", () => {
  const { root, guard } = optedOutFixture();
  const run = toggle([{ verb: "uninstall" }], { root });
  expect(run.error).toContain("clp-addons disable system-tweaks");
  expect(existsSync(join(root, "etc", "system-tweaks.conf"))).toBe(true);
  expect(existsSync(guard)).toBe(false);
});

test("self-uninstall after the last disable removes the guard, the units and the binary", () => {
  const { root, guard } = optedOutFixture();
  writeFileSync(join(root, "clp-addons"), "");
  const run = toggle([{ verb: "disable", addon: "system-tweaks" }, { verb: "uninstall" }], { root });
  expect(run.error).toBeUndefined();
  expect(existsSync(guard)).toBe(false);
  expect(run.provision).toContain("stopUnits");
  expect(existsSync(join(root, "clp-addons"))).toBe(false);
});
