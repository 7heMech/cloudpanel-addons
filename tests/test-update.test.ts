import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";

// The mocks below are registered at import time. The full suite uses Bun's
// per-file isolation so these overrides cannot affect another test file.
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as realPaths from "../lib/paths";
import { ARTIFACT_MANIFEST_PATH, CLI_ARTIFACT, CLI_BIN, LIBEXEC_DIR } from "../lib/paths";
import * as realProvision from "../cli/provision";

const lockDir = nodeFs.mkdtempSync(join(tmpdir(), "clp-update-lock-"));
afterAll(() => nodeFs.rmSync(lockDir, { recursive: true, force: true }));
mock.module("../lib/paths", () => ({ ...realPaths, LOCK_DIR: lockDir, CONFFILES_RELEASED_FLAG: join(lockDir, "conffiles-released") }));

const { DEFAULT_INSTATIC_ACTION_PATHS: instaticPaths, holdSites, whileSitesMayMove } = await import("../addons/instatic/instance");
Object.assign(instaticPaths, { lockDir, dataBaseDir: join(lockDir, "instatic"), systemdDir: join(lockDir, "systemd"), procDir: join(lockDir, "proc") });

const calls: string[] = [];
/** What happens on the server while the release downloads, and while the installed copy runs. */
let whileDownloading = () => {};
let whileHandedOff = () => {};
mock.module("../lib/php-guard", () => ({ reconcilePhpGuard: () => calls.push("reconcilePhpGuard") }));
let hasInstalledAddon = true;
let artifactsAvailable = false;
let artifactTampered = false;
let resolvedReleaseTag = "v1.2.3";
let handoffFailure = false;
let handoffExit = 0;
let manifestWriteFailure = false;
let previousIsSecure = true;
let keepAsideFailure = false;
/** null leaves the kept-aside manifest unreadable, as an out-of-band install does. */
let previousChecksum: string | null = null;
let managerUnitState = "active";
/** The release's cloudpanel.json, or null for a release from before ranges. */
let releaseRange: string | null = null;
let installedPanel: string | null = "2.5.4-3+clp-bookworm";
/** The artifact manifest an install reads the installed release from; null when there is none. */
let installedManifest: string | null = null;
/** Whether the installed binary answers `--version`; false once it is uninstalled or broken. */
let installedRuns = true;

/** The operation the lock file names while it is held, if it is held. */
function lockedOperation(): string | null {
  try {
    return originalReadFileSync(join(lockDir, "operation.lock"), "utf8").split("\n")[0] || null;
  } catch {
    return null;
  }
}

const PREVIOUS_BIN = `${LIBEXEC_DIR}/clp-addons.previous`;
const PREVIOUS_MANIFEST = `${LIBEXEC_DIR}/artifacts.previous.json`;
const tracked = new Set([
  CLI_BIN, ARTIFACT_MANIFEST_PATH, PREVIOUS_BIN, PREVIOUS_MANIFEST,
  `${CLI_BIN}.rollback`, `${ARTIFACT_MANIFEST_PATH}.rollback`,
]);
/** Which of the tracked paths the box currently has. */
const present = new Set<string>();

function installedOnBox(binary: boolean, manifest = binary): void {
  present.clear();
  if (binary) present.add(CLI_BIN);
  if (manifest) present.add(ARTIFACT_MANIFEST_PATH);
}
function resetState(): void {
  whileDownloading = whileHandedOff = () => {};
  calls.length = 0;
  hasInstalledAddon = true;
  artifactsAvailable = false;
  artifactTampered = false;
  resolvedReleaseTag = "v1.2.3";
  handoffExit = 0;
  handoffFailure = false;
  resolveFailure = "";
  verificationFailure = "";
  handoffReport = null;
  restartFails = false;
  restoreFails = false;
  manifestWriteFailure = false;
  previousIsSecure = true;
  keepAsideFailure = false;
  previousChecksum = null;
  managerUnitState = "active";
  releaseRange = null;
  installedPanel = "2.5.4-3+clp-bookworm";
  installedManifest = null;
  installedRuns = true;
  installedOnBox(true);
}
beforeEach(resetState);

function record(name: string): (...args: unknown[]) => void {
  return (..._args: unknown[]) => calls.push(name);
}

const installedArtifacts = [
  { name: CLI_ARTIFACT, path: CLI_BIN },
];
const artifactBytes = new Map(installedArtifacts.map(({ path }) => [path, Buffer.from(path, "utf-8")]));
const artifactChecksums = Object.fromEntries(installedArtifacts.map(({ name, path }) => [
  name,
  Bun.CryptoHasher.hash("sha256", artifactBytes.get(path)!, "hex"),
]));
const artifactManifest = JSON.stringify({ version: 1, tag: "1.2.3", artifacts: artifactChecksums });
const originalLstatSync = nodeFs.lstatSync;
const originalReadFileSync = nodeFs.readFileSync;
const originalExistsSync = nodeFs.existsSync;
const originalMkdirSync = nodeFs.mkdirSync;
const originalRmSync = nodeFs.rmSync;
const originalLinkSync = nodeFs.linkSync;
const originalCopyFileSync = nodeFs.copyFileSync;
const originalRenameSync = nodeFs.renameSync;
class TestFatal extends Error {}
let resolveFailure = "";
let verificationFailure = "";
/** What the installed copy leaves for the outgoing process. */
let handoffReport: { warnings: string[]; error?: string } | null = null;
let restartFails = false;
let restoreFails = false;

mock.module("node:fs", () => ({
  ...nodeFs,
  existsSync(path: string | URL) {
    const key = String(path);
    return tracked.has(key) ? present.has(key) : originalExistsSync(path);
  },
  mkdirSync(path: string | URL, options?: any) {
    const key = String(path);
    // The libexec directory is root-owned on a real box; the rest is the
    // temporary lock directory, which the test really does create.
    if (key.startsWith(LIBEXEC_DIR)) return undefined;
    return originalMkdirSync(path as any, options);
  },
  linkSync(from: string | URL, to: string | URL) {
    const source = String(from);
    const target = String(to);
    if (keepAsideFailure && target === PREVIOUS_BIN) throw new Error("no space left on device");
    if (!tracked.has(source) && !tracked.has(target)) return originalLinkSync(from, to);
    if (!present.has(source)) throw new Error(`no such file: ${source}`);
    calls.push(`link:${source}->${target}`);
    present.add(target);
  },
  copyFileSync(from: string | URL, to: string | URL) {
    const source = String(from);
    const target = String(to);
    if (keepAsideFailure && target === PREVIOUS_BIN) throw new Error("no space left on device");
    if (!tracked.has(source) && !tracked.has(target)) return originalCopyFileSync(from, to);
    if (!present.has(source)) throw new Error(`no such file: ${source}`);
    calls.push(`copy:${source}->${target}`);
    present.add(target);
  },
  renameSync(from: string | URL, to: string | URL) {
    const source = String(from);
    const target = String(to);
    if (!tracked.has(source) && !tracked.has(target)) return originalRenameSync(from, to);
    if (restoreFails && source.endsWith(".rollback")) throw new Error("disk full");
    calls.push(`rename:${source}->${target}`);
    present.delete(source);
    present.add(target);
  },
  rmSync(path: string | URL, options?: any) {
    const key = String(path);
    if (tracked.has(key)) {
      present.delete(key);
      return undefined;
    }
    if (key === `${LIBEXEC_DIR}/gh`) return void calls.push(`rm:${key}`);
    return originalRmSync(path as any, options);
  },
  lstatSync(path: string | URL, ...rest: unknown[]) {
    const key = String(path);
    if (artifactsAvailable && (key === ARTIFACT_MANIFEST_PATH || artifactBytes.has(key))) {
      return {
        isFile: () => true,
        uid: 0,
        mode: key === ARTIFACT_MANIFEST_PATH ? 0o100600 : 0o100755,
      } as ReturnType<typeof nodeFs.lstatSync>;
    }
    // The kept-aside pair is checked before it is restored, so the test has to
    // be able to say it is there and whether it is root-owned and unwritable.
    if (tracked.has(key) && present.has(key)) {
      return {
        isFile: () => true,
        uid: previousIsSecure ? 0 : 1000,
        mode: key.endsWith(".json") ? 0o100600 : 0o100755,
      } as ReturnType<typeof nodeFs.lstatSync>;
    }
    return originalLstatSync(path, ...(rest as Parameters<typeof originalLstatSync> extends [any, ...infer T] ? T : never));
  },
  readFileSync(path: string | URL | number, options?: any) {
    const key = String(path);
    if (installedManifest !== null && key === ARTIFACT_MANIFEST_PATH) return installedManifest;
    if (artifactsAvailable && key === ARTIFACT_MANIFEST_PATH) {
      return options === undefined || typeof options === "object" ? Buffer.from(artifactManifest) : artifactManifest;
    }
    if (previousChecksum !== null && key === PREVIOUS_MANIFEST) {
      const saved = JSON.stringify({ version: 1, tag: "1.1.0", artifacts: { [CLI_ARTIFACT]: previousChecksum } });
      return options === undefined || typeof options === "object" ? Buffer.from(saved) : saved;
    }
    if (previousChecksum !== null && key === PREVIOUS_BIN) {
      const kept = Buffer.from("kept-aside binary", "utf-8");
      return typeof options === "string" ? kept.toString(options as BufferEncoding) : kept;
    }
    const bytes = artifactsAvailable ? artifactBytes.get(key) : undefined;
    if (bytes) {
      const content = artifactTampered && key === CLI_BIN ? Buffer.from("tampered", "utf-8") : bytes;
      return typeof options === "string" ? content.toString(options as BufferEncoding) : content;
    }
    return originalReadFileSync(path as any, options as any);
  },
}));

mock.module("../lib/version", () => ({ CLI_VERSION: "1.2.3", DEV_VERSION: "0.0.0-dev" }));
const __cloudpanelVersion = await import("../lib/cloudpanel-version");
mock.module("../lib/cloudpanel-version", () => ({
  ...__cloudpanelVersion,
  panelVersion: () => installedPanel,
  readPanelVersion: () => (installedPanel === null ? { version: null, gap: "dpkg has not finished installing it" } : { version: installedPanel, gap: null }),
}));
mock.module("../cli/release", () => ({
  resolveRelease: async () => {
    calls.push("resolveRelease");
    if (resolveFailure) throw new Error(resolveFailure);
    return { tag: resolvedReleaseTag, assets: new Map<string, string>() };
  },
  fetchRelease: async (_release: unknown, names: string[], options: { skipAttestation?: boolean }) => {
    calls.push(options.skipAttestation ? "fetchRelease:unattested" : "fetchRelease");
    whileDownloading();
    if (verificationFailure) throw new Error(verificationFailure);
    return { artifacts: names.map((name) => ({ name, bytes: Buffer.from(name, "utf-8") })), range: releaseRange };
  },
  loadLocal: (_dir: string, names: string[]) => {
    calls.push("loadLocal");
    return names.map((name) => ({ name, bytes: Buffer.from(name, "utf-8") }));
  },
}));

const { daemonReload } = await import("../lib/systemd");
mock.module("../lib/systemd", () => ({ unitActive: () => managerUnitState, serviceInstalled: () => true, daemonReload }));
const __catalog = await import("../addons/catalog");
const __enabled = () => hasInstalledAddon;
// Every addon counts as enabled here, so the Nginx block one keeps in CloudPanel's files is left alone.
const __addons = Object.fromEntries(Object.entries(__catalog.ADDONS).map(([name, spec]) =>
  [name, spec.panelBlock ? { ...spec, panelBlock: { ...spec.panelBlock, reconcile: () => true } } : spec]));
mock.module("../addons/catalog", () => ({ ...__catalog, ADDONS: __addons, addonEnabled: __enabled, enabledAddons: () => Object.values(__addons).filter(__enabled) }));
mock.module("../cli/provision", () => ({
  ...realProvision,
  ensureDirs: record("ensureDirs"),
  ensureAuthHelperReady: () => calls.push("ensureAuthHelperReady"),
  ensureServiceUser: record("ensureServiceUser"),
  ensureTimerArmed: record("ensureTimerArmed"),
  hardenBackups: record("hardenBackups"),
  reconcilePanelIdentity: record("reconcilePanelIdentity"),
  installUnits: record("installUnits"),
  purgeTwigCache: record("purgeTwigCache"),
  removeLegacyUnits: record("removeLegacyUnits"),
  startUnits: (options?: { beforeManagerRestart?: () => void }) => {
    options?.beforeManagerRestart?.();
    calls.push("startUnits");
  },
  stopUnits: record("stopUnits"),
  unitActive: () => managerUnitState,
  managerState: async () => managerUnitState,
  unitPid: () => null,
  writeConfig: (spec: { name: string }) => calls.push(`writeConfig:${spec.name}`),
}));

mock.module("../cli/inject", () => ({
  inspectTemplates: () => [],
  inspect: () => ({ state: "ok" }),
  inspectNginxProxy: () => ({ state: "missing" }),
  masterVhostHost: () => null,
  purgeTwigCache: record("purgeInjectCache"),
  reconcile: () => {
    calls.push("reconcile");
    return { statuses: [], changed: false, rebaselined: [] };
  },
  reconcileNginxProxy: () => {
    calls.push("reconcileNginxProxy");
    return { state: "ok", changed: false };
  },
}));

mock.module("../lib/atomic-write", () => ({
  writeFileAtomic: (path: string) => {
    calls.push(`writeAtomic:${path}`);
    if (manifestWriteFailure && path === ARTIFACT_MANIFEST_PATH) throw new Error("manifest write failed");
    const operation = lockedOperation();
    if (operation) calls.push(`locked:${operation}:${path}`);
    if (tracked.has(path)) present.add(path);
  },
}));
const __realLog = await import("../lib/log");
mock.module("../lib/log", () => ({
  ...__realLog,
  Fatal: TestFatal,
  fatal: (message: string): never => { throw new Error(message); },
  log: { step: (msg: string) => { calls.push(`log.step:${msg}`); }, ok: (msg: string) => { calls.push(`log.ok:${msg}`); }, warn: (msg: string) => { calls.push(`log.warn:${msg}`); }, err: () => {}, plain: () => {} },
  requireRoot: () => {},
}));
const __realCommand = await import("../lib/command");
mock.module("../lib/command", () => ({
  ...__realCommand,
  run: (cmd: string, args: string[], options?: { env?: Record<string, string> }) => {
    calls.push(`run:${cmd} ${args.join(" ")}`);
    if (cmd === CLI_BIN && args[0] === "update") whileHandedOff();
    if (handoffReport) nodeFs.writeFileSync(options!.env!.CLP_ADDONS_UPDATE_REPORT!, JSON.stringify(handoffReport));
    if (handoffExit && cmd === CLI_BIN && args[0] === "update") throw new __realCommand.CommandError(`Command failed: ${cmd}`, handoffExit, "", "");
    if (handoffFailure && cmd === CLI_BIN && args[0] === "update") throw new Error("target handoff failed");
    return "";
  },
  tryRun: (cmd: string, args: string[]) => {
    if (cmd === CLI_BIN && args[0] === "--version") return { ok: installedRuns, out: "" };
    calls.push(`tryRun:${cmd} ${args.join(" ")}`);
    if (restartFails && args[0] === "restart") return { ok: false, out: "unit not found" };
    return { ok: true, out: "" };
  },
}));

mock.module("../lib/panel-snapshot", () => ({
  getLivePanelInfo: () => ({
    updatedAt: new Date().toISOString(),
    portRange: { min: 39000, max: 39999 },
    allocatedPorts: [],
    sites: [],
  }),
}));

const { cmdInstall } = await import("../cli/install");
const { applyEnable } = await import("../cli/toggle");
const { cmdUpdate } = await import("../cli/update");
const { NEWS_SINCE_FILE } = await import("../manager/action");
const QUEUE_RECONCILE = "tryRun:systemctl start --no-block clp-addons-reconcile.service";
const STOP_RECONCILE = "tryRun:systemctl stop clp-addons-reconcile.service";
const handoffCall = (tag: string, ...args: string[]) =>
  `run:${CLI_BIN} ${["update", ...args, `--version=${tag}`, "--no-self-update", "--updated-from=1.2.3"].join(" ")}`;

test("enable turns bundled addons on with no release checks or gh, even when all addons were disabled", async () => {
  for (const enabled of [true, false]) {
    resetState();
    hasInstalledAddon = enabled;
    await applyEnable("stager");
    expect(calls).not.toContain("resolveRelease");
    expect(calls).not.toContain("fetchRelease");
    expect(calls).not.toContain("loadLocal");
    expect(calls).not.toContain(`writeAtomic:${CLI_BIN}`);
    for (const name of ["ensureDirs", "ensureAuthHelperReady", "writeConfig:stager", "installUnits", "startUnits", "reconcile", "reconcileNginxProxy"]) {
      expect(calls).toContain(name);
    }
  }
});

test("bootstrap local artifacts are checked without invoking the remote verifier", async () => {
  await cmdInstall(["stager", "--local=/tmp/bootstrap"]);
  expect(calls).toContain("loadLocal");
  expect(calls).not.toContain("resolveRelease");
  expect(calls).not.toContain("fetchRelease");
  expect(calls).toContain(`writeAtomic:${CLI_BIN}`);
  expect(calls).toContain("startUnits");
});

test("install.sh says what its first addon changes before anything is installed, and not when it is already on", async () => {
  const said = __catalog.ADDONS.maintenance!.enabling!.map((line) => `log.step:${line}`);
  hasInstalledAddon = false;
  await cmdInstall(["maintenance", "--local=/tmp/bootstrap"]);
  expect(calls.filter((call) => said.includes(call))).toEqual(said);
  expect(calls.indexOf(said.at(-1)!)).toBeLessThan(calls.indexOf("loadLocal"));

  resetState();
  hasInstalledAddon = true;
  await cmdInstall(["maintenance", "--local=/tmp/bootstrap"]);
  expect(calls.filter((call) => said.includes(call))).toEqual([]);
});

test("an addon named to install.sh has its earlier release notes read, unless it was on already", async () => {
  const notes = spyOn(await import("../cli/toggle"), "readEarlierNotes").mockImplementation(() => {});
  try {
    hasInstalledAddon = false;
    await cmdInstall(["stager", "--local=/tmp/bootstrap"]);
    expect(notes.mock.calls.map(([spec]) => spec.name)).toEqual(["stager"]);
    notes.mockClear();
    hasInstalledAddon = true;
    await cmdInstall(["stager", "--local=/tmp/bootstrap"]);
    expect(notes).not.toHaveBeenCalled();
  } finally {
    notes.mockRestore();
  }
});

test("install.sh with no addons named provisions the platform with none enabled", async () => {
  hasInstalledAddon = false;
  await cmdInstall(["--local=/tmp/bootstrap"]);
  expect(calls).toContain(`writeAtomic:${CLI_BIN}`);
  expect(calls).toContain("startUnits");
  expect(calls.some((call) => call.startsWith("writeConfig:"))).toBe(false);
});

test("install without install.sh's binary points to enable", async () => {
  await expect(cmdInstall(["stager"])).rejects.toThrow("clp-addons enable");
  expect(calls).not.toContain("writeConfig:stager");
});

test("install.sh's binary is recorded once and then enables every addon", async () => {
  await cmdInstall(["stager", "terminal", "security-keys", "--local=/tmp/bootstrap"]);
  expect(calls.filter((call) => call === "loadLocal")).toHaveLength(1);
  expect(calls.indexOf("writeConfig:security-keys")).toBeGreaterThan(calls.indexOf(`writeAtomic:${CLI_BIN}`));
  expect(calls.some((call) => call.startsWith(`run:${CLI_BIN} install`))).toBe(false);
});

test("install refuses an unknown addon before installing any", async () => {
  await expect(cmdInstall(["stager", "nonesuch", "--local=/tmp/bootstrap"])).rejects.toThrow("unknown addon 'nonesuch'");
  expect(calls).not.toContain("writeConfig:stager");
});

test.each([
  { flags: ["--local"], message: "install is what install.sh runs; turn addons on with clp-addons enable <addon>" },
  { flags: ["--version=v1.2.3"], message: "install does not take --version; change version with clp-addons update --version" },
  { flags: ["--skip-attestation"], message: "install does not take --skip-attestation" },
])("install refuses $flags", async ({ flags, message }) => {
  await expect(cmdInstall(["stager", ...flags])).rejects.toThrow(message);
  expect(calls).not.toContain("writeConfig:stager");
});

test("an update hands provisioning to the installed target binary", async () => {
  await cmdUpdate(["--version=v1.2.3"]);

  expect(calls).toContain("fetchRelease");
  expect(calls).toContain(handoffCall("v1.2.3", "--version=v1.2.3"));
  expect(calls.indexOf(handoffCall("v1.2.3", "--version=v1.2.3"))).toBeGreaterThan(calls.indexOf(`writeAtomic:${CLI_BIN}`));
  expect(calls).not.toContain("reconcile");
  expect(calls).not.toContain("startUnits");
});

test("an update names the release tag it installs", async () => {
  resolvedReleaseTag = "v1.3.0";
  const steps: string[] = [];

  await cmdUpdate([], { onStep: (step) => steps.push(step) });

  expect(steps).toEqual(["Looking for the latest release", "Updating v1.2.3 to v1.3.0"]);
});

test("the update handoff pins a latest release to the version it installed", async () => {
  resolvedReleaseTag = "v1.3.0";

  await cmdUpdate([]);

  expect(calls).toContain(handoffCall("v1.3.0"));
  expect(calls).not.toContain("reconcile");
  expect(calls).not.toContain("startUnits");
});

test("a failed target-binary handoff rolls back without outgoing-process provisioning", async () => {
  resolvedReleaseTag = "v1.3.0";
  handoffFailure = true;

  try {
    await expect(cmdUpdate([])).rejects.toThrow("v1.2.3 is back. Run clp-addons repair");
  } finally {
    handoffFailure = false;
  }

  expect(calls).toContain(handoffCall("v1.3.0"));
  expect(calls).not.toContain("reconcile");
  expect(calls).not.toContain("startUnits");
  // The binary and the manifest go back together: restoring one without the
  // other leaves the box claiming a version it is not running.
  expect(calls).toContain(`rename:${CLI_BIN}.rollback->${CLI_BIN}`);
  expect(calls).toContain(`rename:${ARTIFACT_MANIFEST_PATH}.rollback->${ARTIFACT_MANIFEST_PATH}`);
  const restart = calls.indexOf("tryRun:systemctl restart clp-addons-auth.socket clp-addons-auth.service clp-addons.service");
  expect(calls[restart - 1]).toBe("tryRun:systemctl reset-failed clp-addons-auth.socket clp-addons-auth.service clp-addons.service");
  expect(present.has(CLI_BIN)).toBe(true);
  expect(present.has(ARTIFACT_MANIFEST_PATH)).toBe(true);
});

test("an update takes the operation lock before it writes anything, and releases it", async () => {
  resolvedReleaseTag = "v1.3.0";

  await cmdUpdate([]);

  expect(calls).toContain(`locked:update:${CLI_BIN}`);
  expect(calls.indexOf(`locked:update:${CLI_BIN}`)).toBeLessThan(calls.indexOf(handoffCall("v1.3.0")));
  expect(lockedOperation()).toBeNull();
});

test("the operation lock is released when the update fails", async () => {
  resolvedReleaseTag = "v1.3.0";
  handoffFailure = true;

  try {
    await expect(cmdUpdate([])).rejects.toThrow("v1.2.3 is back");
  } finally {
    handoffFailure = false;
  }

  expect(lockedOperation()).toBeNull();
});

test("an update keeps the replaced binary for the next rollback", async () => {
  resolvedReleaseTag = "v1.3.0";

  await cmdUpdate([]);

  expect(calls).toContain(`link:${CLI_BIN}->${LIBEXEC_DIR}/clp-addons.previous`);
  expect(calls.indexOf(`link:${CLI_BIN}->${LIBEXEC_DIR}/clp-addons.previous`))
    .toBeLessThan(calls.indexOf(`writeAtomic:${CLI_BIN}`));
  expect(present.has(`${LIBEXEC_DIR}/clp-addons.previous`)).toBe(true);
  expect(present.has(`${LIBEXEC_DIR}/artifacts.previous.json`)).toBe(true);
});

test("an update with no earlier binary says so rather than pretending to roll back", async () => {
  resolvedReleaseTag = "v1.3.0";
  handoffFailure = true;
  installedOnBox(false);

  try {
    await expect(cmdUpdate([])).rejects.toThrow("There is no usable copy of v1.2.3 to put back");
  } finally {
    handoffFailure = false;
  }

  expect(calls).not.toContain(`rename:${CLI_BIN}.rollback->${CLI_BIN}`);
});

test("a replacement that fails part-way rolls back as far as the handoff does", async () => {
  resolvedReleaseTag = "v1.3.0";
  manifestWriteFailure = true;

  try {
    await expect(cmdUpdate([])).rejects.toThrow("v1.2.3 is back. Run clp-addons repair");
  } finally {
    manifestWriteFailure = false;
  }

  // The binary was already swapped when the manifest write failed, so the box
  // must not be left on it.
  expect(calls).not.toContain(handoffCall("v1.3.0"));
  expect(calls).toContain(`rename:${CLI_BIN}.rollback->${CLI_BIN}`);
  expect(calls).toContain(`rename:${ARTIFACT_MANIFEST_PATH}.rollback->${ARTIFACT_MANIFEST_PATH}`);
});

test("a kept-aside binary that is not root-owned and unwritable is not restored", async () => {
  resolvedReleaseTag = "v1.3.0";
  handoffFailure = true;
  previousIsSecure = false;

  try {
    await expect(cmdUpdate([])).rejects.toThrow("There is no usable copy of v1.2.3 to put back");
  } finally {
    handoffFailure = false;
    previousIsSecure = true;
  }

  expect(calls).not.toContain(`rename:${CLI_BIN}.rollback->${CLI_BIN}`);
});

test.each([
  { name: "agrees with", checksum: Bun.CryptoHasher.hash("sha256", Buffer.from("kept-aside binary", "utf-8"), "hex"), warns: false },
  { name: "disagrees with", checksum: "0".repeat(64), warns: true },
])("a kept-aside binary that $name its manifest is restored either way", async ({ checksum, warns }) => {
  resolvedReleaseTag = "v1.3.0";
  handoffFailure = true;
  previousChecksum = checksum;

  try {
    await expect(cmdUpdate([])).rejects.toThrow("v1.2.3 is back");
  } finally {
    handoffFailure = false;
    previousChecksum = null;
  }

  // Refusing on a mismatch would leave the box on the binary that just failed.
  expect(calls).toContain(`rename:${CLI_BIN}.rollback->${CLI_BIN}`);
  const warned = calls.some((call) => call.startsWith("log.warn:") && call.includes("does not match the checksum"));
  expect(warned).toBe(warns);
});

test("an update that cannot keep the running binary aside never starts", async () => {
  resolvedReleaseTag = "v1.3.0";
  keepAsideFailure = true;

  try {
    await expect(cmdUpdate([])).rejects.toThrow("could not keep a copy of v1.2.3 to go back to, so the update was not started");
  } finally {
    keepAsideFailure = false;
  }

  // Nothing was replaced, so there is nothing to roll back and nothing to say
  // about which version the box is running.
  expect(calls).not.toContain(`writeAtomic:${CLI_BIN}`);
  expect(calls).not.toContain(handoffCall("v1.3.0"));
  expect(calls).not.toContain(`rename:${CLI_BIN}.rollback->${CLI_BIN}`);
});

test("a handoff that leaves the manager down rolls back too", async () => {
  resolvedReleaseTag = "v1.3.0";
  managerUnitState = "failed";

  await expect(cmdUpdate([])).rejects.toThrow("v1.2.3 is back. Run clp-addons repair");

  expect(calls).toContain(handoffCall("v1.3.0"));
  expect(calls).toContain(`rename:${CLI_BIN}.rollback->${CLI_BIN}`);
  const stopped = calls.indexOf(STOP_RECONCILE);
  expect(stopped).toBeGreaterThan(calls.indexOf(handoffCall("v1.3.0")));
  expect(stopped).toBeLessThan(calls.indexOf(`rename:${CLI_BIN}.rollback->${CLI_BIN}`));
});

test("the target binary queues its repair last, and only with the manager up", async () => {
  artifactsAvailable = true;
  const handoff = ["--version=v1.2.3", "--no-self-update", "--updated-from=1.1.0"];

  await cmdUpdate(handoff);
  expect(calls.filter((call) => call.startsWith("tryRun:systemctl")).at(-1)).toBe(QUEUE_RECONCILE);
  expect(calls.indexOf(QUEUE_RECONCILE)).toBeGreaterThan(calls.indexOf("startUnits"));
  expect(calls).not.toContain(STOP_RECONCILE);

  // The outgoing release may not stop a waiting repair itself before it rolls back.
  calls.length = 0;
  managerUnitState = "failed";
  await cmdUpdate(handoff).catch(() => {});
  expect(calls).not.toContain(QUEUE_RECONCILE);
  expect(calls.indexOf(STOP_RECONCILE)).toBeGreaterThan(calls.indexOf("startUnits"));
});

test("a handoff whose installed files do not match asks GitHub again and reinstalls", async () => {
  artifactsAvailable = false;

  await cmdUpdate(["--version=v1.2.3", "--no-self-update", "--updated-from=1.1.0"]);

  expect(calls).toContain("resolveRelease");
  expect(calls).toContain("fetchRelease");
});

test("a handoff from a parent that names no earlier version still asks GitHub", async () => {
  artifactsAvailable = true;

  await cmdUpdate(["--version=v1.2.3", "--no-self-update"]);

  expect(calls).toContain("resolveRelease");
});

test("a downgrade below 2.1 waits until Resource Limits is disabled", async () => {
  const { downgradeRefusal } = await import("../cli/update");
  expect(downgradeRefusal("2.1.0", "2.0.0", ["resource-limits"])).toContain("run clp-addons disable resource-limits first");
  expect(downgradeRefusal("2.1.0-rc.5", "2.0.0", ["dns", "resource-limits"])).not.toBeNull();
  // Disabled, between 2.1 releases, or an older box moving among older releases: nothing to leave behind.
  expect(downgradeRefusal("2.1.0", "2.0.0", ["dns"])).toBeNull();
  expect(downgradeRefusal("2.1.0", "2.1.0-rc.4", ["resource-limits"])).toBeNull();
  expect(downgradeRefusal("1.2.3", "1.3.0", ["resource-limits"])).toBeNull();
});

test("a downgrade below 2.2 waits until the addons whose settings it cannot read are disabled", async () => {
  const { downgradeRefusal } = await import("../cli/update");
  expect(downgradeRefusal("2.2.0", "2.1.3", ["dns", "stager", "firewall"])).toContain("run clp-addons disable dns firewall first");
  expect(downgradeRefusal("2.2.0", "2.1.3", ["stager"])).toBeNull();
  expect(downgradeRefusal("2.2.1", "2.2.0", ["dns", "firewall", "redirects"])).toBeNull();
  expect(downgradeRefusal("2.1.3", "2.2.0", ["dns"])).toBeNull();
});

test("a downgrade to a release that knows no Instatic site without Docker is refused while there is one, also with the addon off", async () => {
  const { downgradeRefusal } = await import("../cli/update");
  const state = instaticPaths.dataBaseDir;
  const record = (domain: string, text: string, file = "meta.json") => {
    nodeFs.mkdirSync(join(state, domain), { recursive: true });
    nodeFs.writeFileSync(join(state, domain, file), text);
  };
  try {
    // No Instatic here, or only sites still in Docker.
    expect(downgradeRefusal("2.6.0", "2.5.1", [])).toBeNull();
    record("docker.example.com", "{}");
    expect(downgradeRefusal("2.6.0", "2.5.1", [])).toBeNull();
    record("b.example.com", JSON.stringify({ runtime: "systemd" }));
    // Its move is under way.
    record("a.example.com", "{}");
    record("a.example.com", "{}", "change.json");
    for (const [current, target] of [["2.6.0", "2.5.1"], ["2.6.0-rc.1", "2.5.1"], ["2.6.1", "2.5.0"], ["2.7.0", "2.5.2-rc.1"], ["2.5.1", "2.5.0"], ["0.0.0-dev", "2.5.1"]] as const) {
      expect(downgradeRefusal(current, target, [])).toContain("moved off Docker: a.example.com, b.example.com; stay on 2.6.0 or later, or delete these sites");
    }
    for (const target of ["2.6.0-rc.1", "2.6.0", "2.7.0"]) expect(downgradeRefusal("2.6.1", target, [])).toBeNull();
    hasInstalledAddon = false;
    await expect(cmdUpdate(["--version=v1.2.2"])).rejects.toThrow("a.example.com, b.example.com");
    expect(calls).not.toContain("fetchRelease");
    // A record that cannot be read is not taken for a site in Docker.
    record("b.example.com", "{");
    expect(downgradeRefusal("2.6.0", "2.5.1", [])).toContain(`could not be read: ${join(state, "b.example.com", "meta.json")}: `);
    expect(downgradeRefusal("2.6.0", "2.6.0-rc.1", [])).toBeNull();
  } finally {
    nodeFs.rmSync(state, { recursive: true, force: true });
  }
});

test("a downgrade waits for a site being changed, checks again after the download, and lets none move until it is over", async () => {
  const { downgradeRefusal } = await import("../cli/update");
  const site = join(instaticPaths.dataBaseDir, "a.example.com");
  resolvedReleaseTag = "v1.2.2";
  try {
    await whileSitesMayMove(instaticPaths, async () => {
      expect(downgradeRefusal("2.6.0", "2.5.1", [])).toContain("wait until that has finished");
      expect(downgradeRefusal("2.6.1", "2.6.0", [])).toBeNull();
    });
    // Whether it goes well or is rolled back.
    for (const fails of [false, true]) {
      calls.length = 0;
      handoffFailure = fails;
      const free = () => { const hold = holdSites(); hold?.release(); return hold !== null; };
      let during: boolean | undefined;
      whileHandedOff = () => { during = free(); };
      const update = cmdUpdate(["--version=v1.2.2"]);
      await (fails ? expect(update).rejects.toThrow("v1.2.3 is back") : update);
      expect([during, free()]).toEqual([false, true]);
    }
    calls.length = 0;
    whileDownloading = () => {
      nodeFs.mkdirSync(site, { recursive: true });
      nodeFs.writeFileSync(join(site, "meta.json"), JSON.stringify({ runtime: "systemd" }));
    };
    await expect(cmdUpdate(["--version=v1.2.2"])).rejects.toThrow("a.example.com");
    expect(calls).toContain("fetchRelease");
    expect(calls.filter((call) => /^(link|copy|rename|write)/.test(call))).toEqual([]);
  } finally {
    nodeFs.rmSync(instaticPaths.dataBaseDir, { recursive: true, force: true });
  }
});

test("a site change waits while any update runs, not for another operation, a dead one's note or the update it is part of", async () => {
  const { acquireFileLockSync } = await import("../lib/file-lock");
  const { OPERATION_LOCK_ENV } = await import("../lib/operation-lock");
  const path = join(lockDir, "operation.lock");
  const exe = join(instaticPaths.procDir, "self", "exe");
  const change = () => whileSitesMayMove(instaticPaths, async () => "changed");
  const soon = (work: Promise<string>) => Promise.race([work, Bun.sleep(250).then(() => "waits")]);
  // Nobody holds it, whatever the file says.
  nodeFs.writeFileSync(path, "update\n");
  expect(await soon(change())).toBe("changed");
  const repair = acquireFileLockSync(path, 1, "held", { note: "repair\n" });
  expect(await soon(change())).toBe("changed");
  repair.release();
  // The holder of the second has not written its note yet.
  for (const note of ["update\n", undefined]) {
    const update = acquireFileLockSync(path, 1, "held", { note });
    try {
      const waiting = change();
      expect(await soon(waiting)).toBe("waits");
      await expect(whileSitesMayMove(instaticPaths, async () => "changed", 0.2)).rejects.toThrow("clp-addons is being updated; nothing was changed");
      process.env[OPERATION_LOCK_ENV] = "update";
      expect(await soon(change())).toBe("changed");
      delete process.env[OPERATION_LOCK_ENV];
      // It was rolled back, which replaces the binary this runs from.
      if (note) {
        nodeFs.mkdirSync(join(exe, ".."), { recursive: true });
        nodeFs.symlinkSync("/usr/local/bin/clp-addons (deleted)", exe);
      }
      update.release();
      await (note ? expect(waiting).rejects.toThrow("clp-addons was replaced") : expect(waiting).resolves.toBe("changed"));
    } finally {
      delete process.env[OPERATION_LOCK_ENV];
      update.release();
      nodeFs.rmSync(exe, { force: true });
    }
  }
});

test("the handed-off target binary finalizes all provisioning before restarting services", async () => {
  artifactsAvailable = true;

  await cmdUpdate(["--version=v1.2.3", "--no-self-update", "--updated-from=1.1.0"]);
  // The parent resolved and verified the release; asking GitHub again could only fail the update.
  expect(calls).not.toContain("resolveRelease");

  for (const name of [
    "ensureServiceUser",
    "ensureDirs",
    "reconcilePanelIdentity",
    "removeLegacyUnits",
    `rm:${LIBEXEC_DIR}/gh`,
    "installUnits",
    "reconcile",
    "reconcileNginxProxy",
    "startUnits",
  ]) {
    expect(calls).toContain(name);
  }
  expect(calls).toContain("writeConfig:instatic");
  expect(calls).toContain("writeConfig:stager");
  expect(calls.some((call) => call.startsWith(`run:${CLI_BIN} update`))).toBe(false);
  expect(calls).toContain("log.ok:Updated from v1.1.0 to v1.2.3");
  // The Addons page badges start after the release this update replaced.
  expect(calls).toContain(`writeAtomic:${NEWS_SINCE_FILE}`);
  expect(calls.indexOf("startUnits")).toBeGreaterThan(calls.indexOf("reconcile"));
  expect(calls.indexOf("startUnits")).toBeGreaterThan(calls.indexOf("reconcileNginxProxy"));
});

test("the update handoff invokes restart marker before spawning the target binary", async () => {
  resolvedReleaseTag = "v1.3.0";
  let markerCalls = 0;

  await cmdUpdate([], {
    beforeManagerRestart: () => {
      markerCalls++;
      calls.push("beforeManagerRestart");
    },
  });

  expect(markerCalls).toBe(1);
  expect(calls).toContain(handoffCall("v1.3.0"));
  expect(calls.indexOf("beforeManagerRestart")).toBeLessThan(calls.indexOf(handoffCall("v1.3.0")));
});

test("the update calls its restart marker immediately before service restart", async () => {
  artifactsAvailable = true;
  let markerCalls = 0;

  await cmdUpdate(
    ["--version=v1.2.3", "--no-self-update", "--updated-from=1.1.0"],
    { beforeManagerRestart: () => { markerCalls++; calls.push("beforeManagerRestart"); } },
  );

  expect(markerCalls).toBe(1);
  expect(calls.indexOf("beforeManagerRestart")).toBeLessThan(calls.indexOf("startUnits"));
});

test("the update handoff refuses to provision from the outgoing process", async () => {
  resolvedReleaseTag = "v1.3.0";

  await expect(cmdUpdate(["--version=v1.3.0", "--no-self-update"])).rejects.toThrow(
    "update handoff expected 1.3.0 but the running process is 1.2.3",
  );
  expect(calls.some((call) => call.startsWith(`run:${CLI_BIN} update`))).toBe(false);
  expect(calls).not.toContain("startUnits");
});

test("an up-to-date update says so and changes nothing, with or without addons", async () => {
  for (const installed of [false, true]) {
    resetState();
    hasInstalledAddon = installed;
    artifactsAvailable = true;

    await cmdUpdate(["--version=v1.2.3"]);

    expect(calls).not.toContain("fetchRelease");
    expect(calls.some((call) => call.startsWith(`run:${CLI_BIN} update`))).toBe(false);
    expect(calls).not.toContain("reconcile");
    expect(calls).not.toContain("startUnits");
    expect(calls.filter((c) => c.startsWith("writeConfig:"))).toHaveLength(0);
    expect(calls).toContain("log.ok:clp-addons 1.2.3 is up to date");
  }
});

test("updating from a fully disabled state still hands off to the target binary", async () => {
  hasInstalledAddon = false;
  resolvedReleaseTag = "v1.3.0";

  await cmdUpdate(["--version=v1.3.0"]);

  expect(calls).toContain("fetchRelease");
  expect(calls).toContain(handoffCall("v1.3.0", "--version=v1.3.0"));
  expect(calls.filter((c) => c.startsWith("writeConfig:"))).toHaveLength(0);
  expect(calls.some((call) => call.startsWith("log.ok:Updated"))).toBe(false);
});

test("a same-version update repairs a changed installed artifact", async () => {
  artifactsAvailable = true;
  artifactTampered = true;

  await cmdUpdate(["--version=v1.2.3"]);

  expect(calls).toContain("fetchRelease");
  expect(calls).toContain(handoffCall("v1.2.3", "--version=v1.2.3"));
});

test("without --version an update never moves to an older version than the one installed", async () => {
  artifactsAvailable = true;
  resolvedReleaseTag = "v1.2.2";

  await cmdUpdate([]);

  expect(calls).not.toContain("fetchRelease");
  expect(calls.some((call) => call.startsWith(`run:${CLI_BIN} update`))).toBe(false);
  expect(calls).toContain("log.ok:clp-addons 1.2.3 is up to date; the newest published release is 1.2.2");
});

test("an update to a release whose minimum CloudPanel is newer than the installed one is refused before anything is replaced", async () => {
  releaseRange = '{"min":"2.6.0","max":"2.6.2"}';
  resolvedReleaseTag = "v1.3.0";
  for (const argv of [[], ["--version=v1.3.0"]]) {
    calls.length = 0;
    await expect(cmdUpdate(argv)).rejects.toThrow(
      "clp-addons 1.3.0 needs CloudPanel 2.6.0 or newer, and this server runs 2.5.4. Update CloudPanel with clp-update, then try again.\nNothing was changed: v1.2.3 is still installed",
    );
    expect(calls.some((call) => /^(writeAtomic|link|copy|rename|run):/.test(call))).toBe(false);
  }

  releaseRange = '{"min":"2.6.0","max":"2.6.2","previous":[{"release":"1.2.9","min":"2.5.4"}]}';
  await expect(cmdUpdate([])).rejects.toThrow(
    "then try again, or run clp-addons update --version=v1.2.9 for the last release that supports CloudPanel 2.5.4.\nNothing was changed: v1.2.3 is still installed",
  );

  installedPanel = "2.6.0-1+clp-bookworm";
  await cmdUpdate([]);
  expect(calls).toContain(handoffCall("v1.3.0"));
});

test("the installed release can be put back on a CloudPanel below its minimum", async () => {
  artifactsAvailable = true;
  artifactTampered = true;
  releaseRange = '{"min":"2.6.0","max":"2.6.2"}';
  await cmdUpdate(["--version=v1.2.3"]);
  expect(calls).toContain(handoffCall("v1.2.3", "--version=v1.2.3"));
  expect(calls.some((call) => call.startsWith("log.warn:clp-addons 1.2.3 supports CloudPanel 2.6.0 to 2.6.2"))).toBe(true);

  // The installed copy of the same release goes on too.
  artifactTampered = false;
  installedPanel = "2.5.3-1+clp-bookworm";
  await cmdUpdate(["--version=v1.2.3", "--no-self-update", "--updated-from=1.2.3"]);
  expect(calls).toContain("startUnits");
});

test("a new release handed over by one that only warns refuses an older CloudPanel before it changes anything", async () => {
  installedPanel = "2.5.3-1+clp-bookworm";
  for (const available of [true, false]) {
    artifactsAvailable = available;
    calls.length = 0;
    await expect(cmdUpdate(["--version=v1.2.3", "--no-self-update", "--updated-from=1.1.0"])).rejects.toThrow(
      `clp-addons 1.2.3 needs CloudPanel ${__cloudpanelVersion.CLOUDPANEL_RANGE.min} or newer, and this server runs 2.5.3`,
    );
    expect(calls).toEqual([]);
  }
});

test("an update to a release checked only against older CloudPanel warns and installs", async () => {
  releaseRange = '{"min":"2.5.0","max":"2.5.3"}';
  resolvedReleaseTag = "v1.3.0";
  await cmdUpdate([]);
  expect(calls.some((call) => call.startsWith("log.warn:clp-addons 1.3.0 was checked against CloudPanel 2.5.0 to 2.5.3"))).toBe(true);
  expect(calls).toContain(handoffCall("v1.3.0"));
});

test("an update cannot tell the CloudPanel version mid-upgrade, so it warns rather than refuses", async () => {
  releaseRange = '{"min":"2.6.0","max":"2.6.0"}';
  installedPanel = null;
  resolvedReleaseTag = "v1.3.0";
  await cmdUpdate([]);
  expect(calls.some((call) => call.startsWith("log.warn:could not read the CloudPanel version"))).toBe(true);
  expect(calls).toContain(handoffCall("v1.3.0"));
});

test("a release without a range, from before ranges, updates as before", async () => {
  resolvedReleaseTag = "v1.3.0";
  await cmdUpdate([]);
  expect(calls.some((call) => call.startsWith("log.warn:"))).toBe(false);
  expect(calls).toContain(handoffCall("v1.3.0"));
});

test("a malformed range only warns, and the update goes on", async () => {
  releaseRange = "{}";
  resolvedReleaseTag = "v1.3.0";
  await cmdUpdate([]);
  expect(calls).toContain("log.warn:cloudpanel.json in release v1.3.0 is not a CloudPanel version range; updating without checking it");
  expect(calls).toContain(handoffCall("v1.3.0"));
});

test("install warns on a CloudPanel outside the release's range but installs", async () => {
  installedPanel = "2.6.1-1+clp-bookworm";
  await cmdInstall(["--local=/tmp/clp-addons-artifacts"]);
  expect(calls.some((call) => call.startsWith("log.warn:CloudPanel 2.6.1-1+clp-bookworm is newer than this release was checked against"))).toBe(true);
  expect(calls).toContain("loadLocal");
});

test("install refuses an unknown addon, and a release older than the installed one, before anything changes", async () => {
  for (const name of ["stagger", "instatic stager", ""]) {
    await expect(cmdInstall([name, "--local=/tmp/clp-addons-artifacts"])).rejects.toThrow(`unknown addon '${name}'`);
  }
  installedManifest = artifactManifest.replace('"tag":"1.2.3"', '"tag":"1.10.0-rc.1"');
  await expect(cmdInstall(["--local=/tmp/clp-addons-artifacts"])).rejects.toThrow("clp-addons 1.10.0-rc.1 is newer than 1.2.3; to go back, run clp-addons update --version=v1.2.3");
  expect(calls).toEqual([]);

  // What an uninstall or a broken binary leaves behind is not an installed release.
  installedRuns = false;
  await cmdInstall(["--local=/tmp/clp-addons-artifacts"]);
  expect(calls).toContain("loadLocal");
});

test("install refuses a CloudPanel below the minimum on a new server and over another release, and only warns over the same one", async () => {
  const { min, previous } = __cloudpanelVersion.CLOUDPANEL_RANGE;
  const older = artifactManifest.replace('"tag":"1.2.3"', '"tag":"1.1.0"');
  const update = "or run clp-addons update --version=v1.1.5";
  const install = "install.sh | bash -s -- --version=v1.1.5";
  __cloudpanelVersion.CLOUDPANEL_RANGE.previous = [{ release: "1.1.5", min: "2.5.0" }];
  try {
    // No manifest is a new server, and so is one whose binary is gone, even when it was this release.
    for (const [manifest, runs, command] of [[null, false, install], [older, true, update], [older, false, install], [artifactManifest, false, install]] as const) {
      resetState();
      installedPanel = "2.5.3-1+clp-bookworm";
      installedManifest = manifest;
      installedRuns = runs;
      const refusal = await cmdInstall(["--local=/tmp/clp-addons-artifacts"]).catch((error: Error) => error.message);
      expect(refusal).toStartWith(`nothing was installed: clp-addons 1.2.3 needs CloudPanel ${min} or newer, and this server runs 2.5.3`);
      expect(refusal).toContain(command);
      expect(calls).toEqual([]);
    }
  } finally {
    __cloudpanelVersion.CLOUDPANEL_RANGE.previous = previous;
  }

  resetState();
  installedPanel = "2.5.3-1+clp-bookworm";
  installedManifest = artifactManifest;
  await cmdInstall(["--local=/tmp/clp-addons-artifacts"]);
  expect(calls.some((call) => call.startsWith("log.warn:CloudPanel 2.5.3-1+clp-bookworm is older than this release supports"))).toBe(true);
  expect(calls).toContain("loadLocal");
});

test("a release that fails its checks is never written, and the message says nothing changed", async () => {
  resolvedReleaseTag = "v1.3.0";
  verificationFailure = "provenance verification failed for clp-addons-linux-x64: bad signature";
  await expect(cmdUpdate([])).rejects.toThrow(`${verificationFailure}.\nNothing was changed: v1.2.3 is still installed`);
  expect(calls.some((call) => /^(writeAtomic|link|copy|rename|run):/.test(call))).toBe(false);

  resolveFailure = "could not reach github.com or clp.7he.dev";
  await expect(cmdUpdate([])).rejects.toThrow("Nothing was changed: v1.2.3 is still installed");

  // The installed copy runs after the files were replaced.
  const installed = await cmdUpdate(["--version=v1.3.0", "--no-self-update"]).catch((error: Error) => error.message);
  expect(installed).toBe(resolveFailure);
});

test("only --skip-attestation skips the provenance check", async () => {
  resolvedReleaseTag = "v1.3.0";
  await cmdUpdate([]);
  expect(calls).toContain("fetchRelease");
  await cmdUpdate(["--skip-attestation"]);
  expect(calls).toContain("fetchRelease:unattested");
});

test("a failed handoff says what stopped the new release, and hands its warnings on", async () => {
  resolvedReleaseTag = "v1.3.0";
  handoffFailure = true;
  handoffReport = { warnings: ["stager: not ready"], error: "the Addons manager did not start (clp-addons.service is failed)" };
  let warnings: string[] = [];
  await expect(__realLog.collectWarnings(() => cmdUpdate([]), (found) => { warnings = found; })).rejects.toThrow(
    "v1.3.0 could not be installed: the Addons manager did not start (clp-addons.service is failed). v1.2.3 is back. Run clp-addons repair on the server to undo",
  );
  expect(warnings).toEqual(["stager: not ready"]);
  restartFails = true;
  await expect(cmdUpdate([])).rejects.toThrow("v1.2.3 is back, but its services did not restart (unit not found).");
  restoreFails = true;
  await expect(cmdUpdate([])).rejects.toThrow("(clp-addons.service is failed). v1.2.3 could not be put back: disk full. Run clp-addons repair");
});

test("a release from before the report only says that its setup failed", async () => {
  resolvedReleaseTag = "v1.3.0";
  handoffExit = 1;
  await expect(cmdUpdate([])).rejects.toThrow("v1.3.0 could not be installed: its own setup failed. v1.2.3 is back.");
});

test("a successful update says from what to what and how long it took, and keeps the new release's warnings", async () => {
  resolvedReleaseTag = "v1.3.0";
  handoffReport = { warnings: ["check this"] };
  let warnings: string[] = [];
  const line = await __realLog.collectWarnings(() => cmdUpdate([]), (found) => { warnings = found; });
  expect(line).toBe("Updated from v1.2.3 to v1.3.0 in 1 s");
  expect(warnings).toEqual(["check this"]);
});

test("the installed copy leaves its warnings and its error for the outgoing process", async () => {
  artifactsAvailable = true;
  managerUnitState = "failed";
  const file = join(lockDir, "report.json");
  process.env.CLP_ADDONS_UPDATE_REPORT = file;
  try {
    await expect(cmdUpdate(["--version=v1.2.3", "--no-self-update", "--updated-from=1.1.0"])).rejects.toThrow("did not come up");
  } finally {
    delete process.env.CLP_ADDONS_UPDATE_REPORT;
  }
  expect(JSON.parse(originalReadFileSync(file, "utf-8"))).toEqual({ warnings: [], error: "the Addons manager did not come up (clp-addons.service is failed)" });
  expect(calls.some((call) => call.startsWith("log.ok:Updated"))).toBe(false);
});
