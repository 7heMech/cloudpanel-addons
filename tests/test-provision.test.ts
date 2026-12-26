import { expect, test } from "bun:test";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { nginxLayout, PANEL_GROUP, SERVICE_GROUP, SERVICE_USER } from "../lib/paths";
import { ADDONS } from "../addons/catalog";
import {
  authUnits, ensurePanelSessionReadable, reconcileUnits, serviceUnit, vhostOwnerAccepted,
  warnIfPanelSessionUnreadable,
} from "../cli/provision";
// Other suites in this process mock.module("../cli/provision"); the query suffix keeps
// these assertions bound to the real implementation regardless of file order.
const realProvision = async (): Promise<typeof import("../cli/provision")> =>
  await import("../cli/provision?provision-test-real" as "../cli/provision");

const REPO = join(import.meta.dir, "..");

test("timer repair persistently enables a disabled timer without restarting an armed timer", () => {
  const root = mkdtempSync(join(tmpdir(), "timer-enable-test-"));
  const bin = join(root, "bin");
  const calls = join(root, "systemctl.calls");
  mkdirSync(bin);
  const systemctl = join(bin, "systemctl");
  writeFileSync(systemctl, `#!/bin/sh
printf '%s\n' "$*" >> "$SYSTEMCTL_CALLS"
if [ "$1" = "is-enabled" ]; then
  echo disabled
  exit 1
fi
if [ "$1" = "show" ]; then
  echo soon
fi
`);
  chmodSync(systemctl, 0o755);
  try {
    execFileSync(process.execPath, ["-e", `
      import { ensureTimerArmed } from "./cli/provision.ts";
      ensureTimerArmed("test-reconcile.timer", true);
    `], {
      cwd: REPO,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        SYSTEMCTL_CALLS: calls,
      },
    });
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "is-enabled test-reconcile.timer",
      "enable test-reconcile.timer",
      "show -p NextElapseUSecRealtime -p NextElapseUSecMonotonic --value test-reconcile.timer",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("path watcher repair restarts a watcher that stopped", () => {
  const root = mkdtempSync(join(tmpdir(), "path-watch-test-"));
  const bin = join(root, "bin");
  const calls = join(root, "systemctl.calls");
  mkdirSync(bin);
  const systemctl = join(bin, "systemctl");
  writeFileSync(systemctl, `#!/bin/sh
printf '%s\n' "$*" >> "$SYSTEMCTL_CALLS"
if [ "$1" = "is-enabled" ]; then echo enabled; fi
if [ "$1" = "restart" ]; then touch "$SYSTEMCTL_CALLS.restarted"; fi
if [ "$1" = "is-active" ]; then
  if [ -f "$SYSTEMCTL_CALLS.restarted" ]; then echo active; else echo inactive; exit 3; fi
fi
`);
  chmodSync(systemctl, 0o755);
  try {
    execFileSync(process.execPath, ["-e", `
      import { ensurePathWatching } from "./cli/provision.ts";
      ensurePathWatching("test-watch.path", true);
    `], { cwd: REPO, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, SYSTEMCTL_CALLS: calls } });
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "is-enabled test-watch.path",
      "is-active test-watch.path",
      "restart test-watch.path",
      "is-active test-watch.path",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native backup cron is installed, preserves custom schedules, and is removed on disable", () => {
  const root = mkdtempSync(join(tmpdir(), "instatic-cron-"));
  const path = join(root, "instatic-backup");
  try {
    // Other suites mock lib/log and lib/command; exercise real provisioning in
    // its own process so this checks the actual cron file lifecycle.
    const output = execFileSync(process.execPath, ["-e", `
      import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
      import { reconcileInstaticBackupCron } from './cli/provision.ts';
      const path = ${JSON.stringify(path)};
      reconcileInstaticBackupCron(true, path);
      const original = readFileSync(path, 'utf8');
      const mode = statSync(path).mode & 0o777;
      writeFileSync(path, 'custom schedule');
      reconcileInstaticBackupCron(true, path);
      const preserved = readFileSync(path, 'utf8');
      reconcileInstaticBackupCron(false, path);
      console.log(JSON.stringify({ original, mode, preserved, removed: !existsSync(path) }));
    `], { cwd: REPO, encoding: "utf8" });
    const result = JSON.parse(output);
    expect(result.original).toContain("30 3 * * * root /usr/local/bin/clp-addons action instatic backup");
    expect(result.mode).toBe(0o644);
    expect(result.preserved).toBe("custom schedule");
    expect(result.removed).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function serviceUserProbe(options: {
  dockerGroup: boolean;
  groups?: string[];
  primary?: string;
  failedCommand?: string;
}): { ok: boolean; error?: string; calls: Array<{ command: string; args: string[] }> } {
  const script = `
    import { PANEL_GROUP, SERVICE_GROUP, SERVICE_USER } from "./lib/paths.ts";
    import { ensureServiceUser } from "./cli/provision.ts";
    const options = ${JSON.stringify(options)};
    const calls = [];
    const groups = new Set(options.groups ?? [SERVICE_GROUP, PANEL_GROUP]);
    let primary = options.primary ?? SERVICE_GROUP;
    const runner = {
      run(command, args) {
        calls.push({ command, args: [...args] });
        return "";
      },
      tryRun(command, args) {
        calls.push({ command, args: [...args] });
        const invocation = command + " " + args.join(" ");
        if (invocation === options.failedCommand) return { ok: false, out: "permission denied" };
        if (command === "id" && args[0] === "-u") return { ok: true, out: "998" };
        if (command === "id" && args[0] === "-gn") return { ok: true, out: primary };
        if (command === "id" && args[0] === "-nG") return { ok: true, out: [...groups].join(" ") };
        if (command === "getent" && args[0] === "passwd") {
          return { ok: true, out: SERVICE_USER + ":x:998:998::/nonexistent:/usr/sbin/nologin" };
        }
        if (command === "getent" && args[0] === "group" && args[1] === SERVICE_GROUP) {
          return { ok: true, out: SERVICE_GROUP + ":x:998:" + SERVICE_USER };
        }
        if (command === "getent" && args[0] === "group" && args[1] === PANEL_GROUP) {
          return { ok: true, out: PANEL_GROUP + ":x:996:" + SERVICE_USER };
        }
        if (command === "getent" && args[0] === "group" && args[1] === "docker") {
          if (!options.dockerGroup) return { ok: false, out: "" };
          return { ok: true, out: "docker:x:999:" + (groups.has("docker") ? SERVICE_USER : "") };
        }
        if (command === "passwd" && args[0] === "-S") return { ok: true, out: SERVICE_USER + " L" };
        if (command === "passwd" && args[0] === "-l") return { ok: true, out: "" };
        if (command === "usermod" && args[0] === "--gid") {
          primary = args[1];
          groups.delete("docker");
          return { ok: true, out: "" };
        }
        if (command === "gpasswd" && args[0] === "--delete") {
          groups.delete("docker");
          return { ok: true, out: "" };
        }
        return { ok: true, out: "" };
      },
    };
    try {
      ensureServiceUser(true, runner);
      console.log(JSON.stringify({ ok: true, calls }));
    } catch (error) {
      console.log(JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        calls,
      }));
    }
  `;
  return JSON.parse(execFileSync(process.execPath, ["-e", script], {
    cwd: REPO,
    encoding: "utf8",
  }));
}

test("the account check is skipped only when the account files already show it all", async () => {
  const { serviceAccountReady } = await realProvision();
  const good = {
    passwd: `root:x:0:0::/root:/bin/bash\n${SERVICE_USER}:x:998:997::/nonexistent:/usr/sbin/nologin\n`,
    shadow: `${SERVICE_USER}:!:20000::::::\n`,
    group: `${SERVICE_GROUP}:x:997:\n${PANEL_GROUP}:x:996:other,${SERVICE_USER}\ndocker:x:999:other\n`,
  };
  const ready = (change: Partial<typeof good>): boolean => {
    const etc = mkdtempSync(join(tmpdir(), "account-files-"));
    try {
      for (const [name, text] of Object.entries({ ...good, ...change })) writeFileSync(join(etc, name), text);
      return serviceAccountReady(etc);
    } finally {
      rmSync(etc, { recursive: true, force: true });
    }
  };
  expect(ready({})).toBe(true);
  expect(ready({ group: good.group.replace(/docker.*\n/, "") })).toBe(true);
  expect(ready({ passwd: "" })).toBe(false);
  expect(ready({ passwd: good.passwd.replace("/usr/sbin/nologin", "/bin/bash") })).toBe(false);
  expect(ready({ shadow: `${SERVICE_USER}:$6$hash:20000::::::\n` })).toBe(false);
  expect(ready({ group: good.group.replace(`other,${SERVICE_USER}`, "other") })).toBe(false);
  expect(ready({ group: good.group.replace("999:other", `999:other,${SERVICE_USER}`) })).toBe(false);
  expect(ready({ group: good.group.replace("docker:x:999", "docker:x:997") })).toBe(false);
});

test("a managed file is rewritten only when its text, mode or owner is off", async () => {
  const { writeManaged } = await realProvision();
  const dir = mkdtempSync(join(tmpdir(), "managed-file-"));
  const path = join(dir, "stager.conf");
  const gid = process.getgid!();
  try {
    expect(writeManaged(path, "a\n", 0o640, gid)).toBe(true);
    const inode = lstatSync(path).ino;
    expect(writeManaged(path, "a\n", 0o640, gid)).toBe(false);
    expect(lstatSync(path).ino).toBe(inode);
    chmodSync(path, 0o666);
    expect(writeManaged(path, "a\n", 0o640, gid)).toBe(true);
    expect(lstatSync(path).mode & 0o7777).toBe(0o640);
    expect(writeManaged(path, "b\n", 0o640, gid)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("b\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removes an existing supplementary docker membership", () => {
  const result = serviceUserProbe({
    dockerGroup: true,
    groups: [SERVICE_GROUP, PANEL_GROUP, "docker"],
  });

  expect(result.ok).toBe(true);

  expect(result.calls).toContainEqual({
    command: "gpasswd",
    args: ["--delete", SERVICE_USER, "docker"],
  });
  expect(result.calls).not.toContainEqual({
    command: "usermod",
    args: ["--gid", SERVICE_GROUP, SERVICE_USER],
  });
});

test("leaves systems without a docker group unchanged", () => {
  const result = serviceUserProbe({ dockerGroup: false });

  expect(result.ok).toBe(true);

  expect(result.calls).not.toContainEqual({
    command: "gpasswd",
    args: ["--delete", SERVICE_USER, "docker"],
  });
  expect(result.calls.some(({ command, args }) => command === "id" && args[0] === "-gn")).toBe(false);
});

test("fails clearly when docker membership cannot be removed", () => {
  const result = serviceUserProbe({
    dockerGroup: true,
    groups: [SERVICE_GROUP, PANEL_GROUP, "docker"],
    failedCommand: `gpasswd --delete ${SERVICE_USER} docker`,
  });

  expect(result.ok).toBe(false);
  expect(result.error).toBe(
    `could not remove ${SERVICE_USER} from the docker group: permission denied`,
  );
});

function requiredUnitsProbe(options: {
  unit?: string;
  active?: boolean;
  dockerUnitLoaded?: boolean;
  downloadOk?: boolean;
  installOk?: boolean;
  enableOk?: boolean;
  restartOk?: boolean;
  modulesInstalled?: boolean;
  cyrusClient?: boolean;
  saslType?: string;
} = {}): { ok: boolean; error?: string; calls: Array<{ command: string; args: string[] }> } {
  const script = `
    import { ensureRequiredUnits } from "./cli/provision.ts";
    const options = ${JSON.stringify(options)};
    const spec = { name: "instatic", configFile: "", stateDir: "", targets: [], requiresUnits: [options.unit ?? "docker"] };
    const calls = [];
    let modulesInstalled = options.modulesInstalled ?? true;
    const runner = {
      run(command, args) { calls.push({ command, args: [...args] }); return ""; },
      tryRun(command, args) {
        calls.push({ command, args: [...args] });
        if (command === "systemctl" && args[0] === "is-active") {
          return { ok: options.active ?? false, out: options.active ? "active" : "inactive" };
        }
        if (command === "systemctl" && args[0] === "show") {
          return { ok: true, out: options.dockerUnitLoaded ?? false ? "loaded" : "not-found" };
        }
        if (command === "curl") return { ok: options.downloadOk ?? true, out: options.downloadOk === false ? "could not resolve host" : "" };
        if (command === "sh") return { ok: options.installOk ?? true, out: options.installOk === false ? "get-docker.sh exited 1" : "" };
        if (command === "dpkg-query") return { ok: modulesInstalled, out: modulesInstalled ? "install ok installed" : "" };
        if (command === "postconf" && args[0] === "-A") return { ok: true, out: options.cyrusClient === false ? "" : "cyrus" };
        if (command === "postconf" && args[0] === "-h") return { ok: true, out: options.saslType ?? "cyrus" };
        if (command === "env") { modulesInstalled = options.installOk ?? true; return { ok: options.installOk ?? true, out: options.installOk === false ? "apt-get exited 1" : "" }; }
        if (command === "systemctl" && args[0] === "enable") return { ok: options.enableOk ?? true, out: "" };
        if (command === "systemctl" && args[0] === "restart") return { ok: options.restartOk ?? true, out: "" };
        return { ok: true, out: "" };
      },
    };
    try {
      ensureRequiredUnits(spec, runner);
      console.log(JSON.stringify({ ok: true, calls }));
    } catch (error) {
      console.log(JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        calls,
      }));
    }
  `;
  // ensureRequiredUnits logs through the real lib/log.ts (unmocked here, to
  // exercise the genuine Docker-provisioning code path), so stdout carries
  // those step/ok lines ahead of the JSON result; only the last line is it.
  const output = execFileSync(process.execPath, ["-e", script], { cwd: REPO, encoding: "utf8" });
  return JSON.parse(output.trim().split("\n").pop() ?? "");
}

test("a required unit already active needs no Docker provisioning", () => {
  const result = requiredUnitsProbe({ active: true });

  expect(result.ok).toBe(true);
  expect(result.calls).toEqual([{ command: "systemctl", args: ["is-active", "docker"] }]);
});

test("installs Docker via get.docker.com when its unit is not loaded, then starts it", () => {
  const result = requiredUnitsProbe({ active: false, dockerUnitLoaded: false });

  expect(result.ok).toBe(true);
  expect(result.calls).toContainEqual({ command: "systemctl", args: ["show", "docker", "--property=LoadState", "--value"] });
  expect(result.calls.some(({ command, args }) =>
    command === "curl" && args.includes("https://get.docker.com"))).toBe(true);
  expect(result.calls.some(({ command }) => command === "sh")).toBe(true);
  expect(result.calls).toContainEqual({ command: "systemctl", args: ["enable", "--now", "docker"] });
});

test("starts Docker without reinstalling when its unit is already loaded (an orphaned CLI is not enough to skip provisioning)", () => {
  const result = requiredUnitsProbe({ active: false, dockerUnitLoaded: true });

  expect(result.ok).toBe(true);
  expect(result.calls.some(({ command }) => command === "curl" || command === "sh")).toBe(false);
  expect(result.calls).toContainEqual({ command: "systemctl", args: ["enable", "--now", "docker"] });
});

test("fails clearly when the Docker installer cannot be downloaded", () => {
  const result = requiredUnitsProbe({ active: false, dockerUnitLoaded: false, downloadOk: false });

  expect(result.ok).toBe(false);
  expect(result.error).toBe("could not download Docker: could not resolve host");
});

test("fails clearly when the Docker installer itself fails", () => {
  const result = requiredUnitsProbe({ active: false, dockerUnitLoaded: false, installOk: false });

  expect(result.ok).toBe(false);
  expect(result.error).toBe("Docker installation failed: get-docker.sh exited 1");
});

test("fails clearly when Docker still is not active after installing it", () => {
  const result = requiredUnitsProbe({ active: false, dockerUnitLoaded: true, enableOk: false });

  expect(result.ok).toBe(false);
  expect(result.error).toBe("docker is not active; installing it did not bring the service up");
});

test("a fresh Postfix install restarts after binding to loopback", () => {
  const result = requiredUnitsProbe({ unit: "postfix", active: false, dockerUnitLoaded: false });
  expect(result.ok).toBe(true);
  const commands = result.calls.map(({ command, args }) => `${command} ${args.join(" ")}`);
  expect(commands).toContain("env DEBIAN_FRONTEND=noninteractive apt-get install -y postfix libsasl2-modules");
  expect(commands.indexOf("postconf -e inet_interfaces=loopback-only")).toBeLessThan(commands.indexOf("systemctl restart postfix"));
  expect(commands.indexOf("systemctl restart postfix")).toBeLessThan(commands.indexOf("systemctl enable --now postfix"));
});

test.each([true, false])("existing Postfix (active %p) gets missing SASL modules without changing its listener", (active) => {
  const result = requiredUnitsProbe({ unit: "postfix", active, dockerUnitLoaded: true, modulesInstalled: false });
  expect(result.ok).toBe(true);
  expect(result.calls).toContainEqual({ command: "env", args: ["DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "libsasl2-modules"] });
  expect(result.calls).not.toContainEqual({ command: "postconf", args: ["-e", "inet_interfaces=loopback-only"] });
  expect(result.calls).not.toContainEqual({ command: "systemctl", args: ["restart", "postfix"] });
  expect(result.calls.some(({ command, args }) => command === "systemctl" && args[0] === "enable")).toBe(!active);
});

test("active Postfix with SASL ready needs no install", () => {
  const result = requiredUnitsProbe({ unit: "postfix", active: true });
  expect(result.ok).toBe(true);
  expect(result.calls.some(({ command }) => command === "env")).toBe(false);
  expect(result.calls).toContainEqual({ command: "postconf", args: ["-A"] });
});

test("inactive Postfix with SASL ready starts without reinstalling", () => {
  const result = requiredUnitsProbe({ unit: "postfix", active: false, dockerUnitLoaded: true });
  expect(result.ok).toBe(true);
  expect(result.calls.some(({ command }) => command === "env")).toBe(false);
  expect(result.calls).toContainEqual({ command: "systemctl", args: ["enable", "--now", "postfix"] });
});

test("Postfix without Cyrus client support fails before activating the addon", () => {
  const result = requiredUnitsProbe({ unit: "postfix", active: true, cyrusClient: false });
  expect(result.ok).toBe(false);
  expect(result.error).toContain("lacks Cyrus SASL support");
});

test("Postfix configured for another SASL client fails clearly", () => {
  const result = requiredUnitsProbe({ unit: "postfix", active: true, saslType: "dovecot" });
  expect(result.ok).toBe(false);
  expect(result.error).toContain("smtp_sasl_type must be cyrus");
});

test("missing SASL modules report an installation error", () => {
  const result = requiredUnitsProbe({ unit: "postfix", active: true, modulesInstalled: false, installOk: false });
  expect(result.ok).toBe(false);
  expect(result.error).toContain("authentication modules could not be installed");
});

test("a failed Postfix restart aborts provisioning", () => {
  const result = requiredUnitsProbe({ unit: "postfix", active: false, dockerUnitLoaded: false, restartOk: false });
  expect(result.ok).toBe(false);
  expect(result.error).toBe("Postfix could not be restarted on the loopback interface");
  expect(result.calls).not.toContainEqual({ command: "systemctl", args: ["enable", "--now", "postfix"] });
});

test("a non-docker required unit still fails fast with no provisioning attempt", () => {
  const result = requiredUnitsProbe({ unit: "postgresql", active: false });

  expect(result.ok).toBe(false);
  expect(result.error).toBe("postgresql is not active; install and start it before enabling instatic");
  expect(result.calls).toEqual([{ command: "systemctl", args: ["is-active", "postgresql"] }]);
});

function provisionProbe(): {
  identity: { primary: string; aliases: string[] } | null;
  unsafeIdentity: { primary: string; aliases: string[] } | null;
} {
  const script = `
    import { ADDONS } from "./addons/catalog.ts";
    import { panelIdentityFromVhost } from "./lib/panel-identity.ts";
    console.log(JSON.stringify({
      identity: panelIdentityFromVhost(
        "server { listen 8443 ssl; server_name PANEL.Example.Test. www.PANEL.Example.Test. *.panel.example.test; }",
      ),
      unsafeIdentity: panelIdentityFromVhost(
        "server { listen 8443 ssl; server_name panel.example.test ~^.+$; }",
      ),
    }));
  `;
  return JSON.parse(execFileSync(process.execPath, ["-e", script], {
    cwd: REPO,
    encoding: "utf8",
  }));
}

test("panel identity extraction normalizes exact, alias, and wildcard names", () => {
  const { identity } = provisionProbe();

  expect(identity).toEqual({
    primary: "panel.example.test",
    aliases: ["*.panel.example.test", "www.panel.example.test"],
  });
});

test("panel identity extraction rejects missing or unsafe names", () => {
  const { unsafeIdentity } = provisionProbe();
  expect(unsafeIdentity).toBeNull();
});

test("manager unit hardens its namespace with zero-sudo root gateway dispatch", () => {
  const unit = serviceUnit([ADDONS.instatic!, ADDONS.stager!]);

  expect(unit).toContain("ProtectSystem=full");
  expect(unit).toContain("ProtectHome=read-only");
  expect(unit).toContain("PrivateTmp=yes");
  expect(unit).toContain("ProtectKernelTunables=yes");
  expect(unit).toContain("RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6");
  expect(unit).toContain("NoNewPrivileges=yes");
  // Any other path here would undo ProtectSystem= or ProtectHome= for it.
  expect(unit.match(/^ReadWritePaths=(.*)$/m)?.[1]).toBe("/run/clp-addons");

  expect(unit).toContain("User=clp-addons");
  expect(unit).toContain("Group=clp-addons");
  expect(unit).toContain("SupplementaryGroups=clp");
  expect(unit).toContain("RuntimeDirectory=clp-addons");
  expect(unit).toContain("ExecStart=/usr/local/bin/clp-addons serve");
  expect(unit).toContain("Restart=always");
  expect(unit).not.toContain("ExecStartPre=+");
  expect(unit).not.toContain("hmac");
});

test("provisioning creates every project-owned writable directory", () => {
  const result = execFileSync(process.execPath, [
    "-e",
    `import { ADDONS } from "./addons/catalog.ts";
     import { ensureDirs } from "./cli/provision.ts";
     const created = [];
     const commands = { run: () => "0", tryRun: () => ({ ok: true, out: "" }) };
     const fs = { mkdir: (path) => created.push(path), exists: () => false, chmod: () => {}, chown: () => {} };
     ensureDirs([ADDONS.instatic, ADDONS.stager], false, commands, fs);
     console.log(JSON.stringify(created));`,
  ], { cwd: REPO, encoding: "utf8" });
  const created = JSON.parse(result) as string[];
  expect(created).toContain("/var/backups/clp-addons");
  expect(created).toContain("/run/clp-addons");
  expect(created).toContain("/run/lock/clp-addons");
  expect(created).toContain("/var/lib/clp-addons");
});

test("manager startup does not require lock directories erased by reboot, even with all addons disabled", () => {
  for (const specs of [[], [ADDONS.instatic!, ADDONS.stager!]]) {
    const unit = serviceUnit(specs);
    const runtime = unit.match(/^RuntimeDirectory=(.*)$/m)![1]!.split(" ").map((path) => `/run/${path}`);
    const writable = unit.match(/^ReadWritePaths=(.*)$/m)![1]!.split(" ");
    for (const path of writable.filter((path) => path.startsWith("/run/"))) {
      expect(runtime).toContain(path);
    }
    expect(writable).not.toContain("/run/lock/clp-addons");
    for (const directive of ["After", "Wants"]) {
      expect(unit.match(new RegExp(`^${directive}=(.*)$`, "m"))![1]!.split(" ")).toContain("clp-addons-auth.socket");
    }
  }
  const socket = authUnits().socket;
  expect(socket).toContain("DirectoryMode=0755");
  expect(socket).not.toContain("RuntimeDirectory=");
});

test.each([0o700, 0o750, 0o755, 0o770, 0o2750, 0o2770])("provisioning accepts safe panel session permissions %o without changing them", (mode) => {
  const sessionDir = mkdtempSync(`${tmpdir()}/panel-session-`);
  chmodSync(sessionDir, mode);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const gid = typeof process.getgid === "function" ? process.getgid() : 0;
  const calls: Array<{ command: string; args: string[] }> = [];
  try {
    ensurePanelSessionReadable({
      run: (command, args) => { calls.push({ command, args }); return ""; },
      tryRun: (command, args) => { calls.push({ command, args }); return { ok: true, out: "" }; },
    }, sessionDir, uid, gid);
    expect(calls).toEqual([]);
    expect(lstatSync(sessionDir).mode & 0o7777).toBe(mode);
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test("provisioning accepts a root-owned session directory readable by the root helper", () => {
  expect(() => ensurePanelSessionReadable({
    run: () => "",
    tryRun: () => ({ ok: true, out: "" }),
  }, "/usr", 12345, 12345)).not.toThrow();
});

test("provisioning rejects untrusted session directory writers and symlinks", () => {
  const directory = mkdtempSync(`${tmpdir()}/panel-session-unsafe-`);
  const sessionDir = join(directory, "sessions");
  mkdirSync(sessionDir);
  const uid = process.getuid!();
  const gid = process.getgid!();
  const commands = { run: () => "", tryRun: () => ({ ok: true, out: "" }) };
  try {
    chmodSync(sessionDir, 0o777);
    expect(() => ensurePanelSessionReadable(commands, sessionDir, uid, gid)).toThrow(/writable only/);
    chmodSync(sessionDir, 0o770);
    if (gid !== 0) {
      expect(() => ensurePanelSessionReadable(commands, sessionDir, uid, gid + 1)).toThrow(/writable only/);
    }
    chmodSync(sessionDir, 0o700);
    if (uid !== 0) {
      expect(() => ensurePanelSessionReadable(commands, sessionDir, uid + 1, gid)).toThrow(/owned by root or clp/);
    }
    const link = join(directory, "link");
    symlinkSync(sessionDir, link);
    expect(() => ensurePanelSessionReadable(commands, link, uid, gid)).toThrow(/not a regular directory/);
    const file = join(directory, "file");
    writeFileSync(file, "");
    expect(() => ensurePanelSessionReadable(commands, file, uid, gid)).toThrow(/not a regular directory/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("does not fail when the session directory has no live session yet", () => {
  const sessionDir = mkdtempSync(`${tmpdir()}/panel-session-empty-`);
  chmodSync(sessionDir, 0o770);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const gid = typeof process.getgid === "function" ? process.getgid() : 0;
  try {
    expect(() => ensurePanelSessionReadable({
      run: () => "",
      tryRun: () => ({ ok: true, out: "" }),
    }, sessionDir, uid, gid)).not.toThrow();
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test("provisioning probes the root auth helper without exposing session data", async () => {
  const { ensureAuthHelperReady } = await realProvision();
  const calls: Array<{ command: string; args: string[] }> = [];
  ensureAuthHelperReady({
    run: () => "",
    tryRun: (command, args) => {
      calls.push({ command, args });
      return { ok: true, out: '{"valid":false}\n' };
    },
  }, "/usr/bin/true");
  expect(calls).toEqual([{ command: "/usr/bin/true", args: ["action", "auth"] }]);
});

test("provisioning rejects an auth helper with the wrong probe contract", async () => {
  const { ensureAuthHelperReady } = await realProvision();
  expect(() => ensureAuthHelperReady({
    run: () => "",
    tryRun: () => ({ ok: true, out: '{"valid":true}\n' }),
  }, "/usr/bin/true")).toThrow(/invalid-session probe/);
});

// Run in a fresh subprocess (rather than in-process, like the tests above) so the
// console.warn capture below cannot be polluted by other test files in this suite that
// mock.module("../lib/log") to silence logging for their own purposes.
function panelSessionWarningProbe(sessionDir: string): { threw: boolean; warnings: string[] } {
  const script = `
    import { warnIfPanelSessionUnreadable } from "./cli/provision.ts";
    const warnings = [];
    console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
    const commands = { run: () => "", tryRun: () => ({ ok: true, out: "" }) };
    let threw = false;
    try {
      warnIfPanelSessionUnreadable(commands, ${JSON.stringify(sessionDir)}, process.getuid?.(), process.getgid?.());
    } catch {
      threw = true;
    }
    console.log(JSON.stringify({ threw, warnings }));
  `;
  return JSON.parse(execFileSync(process.execPath, ["-e", script], { cwd: REPO, encoding: "utf8" }));
}

test("warnIfPanelSessionUnreadable stays quiet when the session directory is empty", () => {
  const sessionDir = mkdtempSync(`${tmpdir()}/panel-session-empty-`);
  chmodSync(sessionDir, 0o770);
  try {
    const result = panelSessionWarningProbe(sessionDir);
    expect(result.threw).toBe(false);
    expect(result.warnings.some((line) => line.includes("panel session check failed"))).toBe(false);
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test("warnIfPanelSessionUnreadable never aborts, even when the session directory does not exist at all", () => {
  const missingDir = `${mkdtempSync(`${tmpdir()}/panel-session-missing-`)}/does-not-exist`;
  const result = panelSessionWarningProbe(missingDir);
  expect(result.threw).toBe(false);
  expect(result.warnings.some((line) => line.includes("panel session check failed"))).toBe(true);
});

test("the panel Nginx instance is detected from its tree, not a version string", () => {
  const root = mkdtempSync(`${tmpdir()}/nginx-layout-`);
  try {
    const distro = nginxLayout(`${root}/absent`);
    expect(distro).toEqual({
      sitesDir: "/etc/nginx/sites-enabled",
      configFile: null,
      service: "nginx",
      panelOwned: false,
    });

    const panelDir = `${root}/services/nginx`;
    mkdirSync(`${panelDir}/sites-enabled`, { recursive: true });
    // A sites-enabled directory alone is not the panel instance; its own
    // nginx.conf is what makes the tree a separately served config root.
    expect(nginxLayout(panelDir).service).toBe("nginx");

    writeFileSync(`${panelDir}/nginx.conf`, "user clp;\n");
    expect(nginxLayout(panelDir)).toEqual({
      sitesDir: `${panelDir}/sites-enabled`,
      configFile: `${panelDir}/nginx.conf`,
      service: "clp-nginx",
      panelOwned: true,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the path unit watches panel files, the custom domain's vhost and Cloudflare range replacements", () => {
  const unit = reconcileUnits().path;
  const watched = unit.split("\n").filter((line) => line.startsWith("PathChanged=")).map((line) => line.slice(12));
  expect(watched.some((path) => path.endsWith(".html.twig"))).toBe(true);
  // The proxy block lives in a panel-owned file, so a panel action can remove
  // it; the watcher is what makes the reconciler put it back promptly.
  expect(watched.some((path) => path.endsWith("/cloudpanel.conf"))).toBe(true);
  expect(watched).toContain("/etc/nginx/cloudflare/ips");
  expect(watched).toContain("/etc/nginx/cloudflare");
  // CloudPanel rewrites it in place, which a watch on its directory misses.
  expect(watched).toContain("/etc/nginx/sites-enabled/custom-domain.conf");
});

test("the panel vhost may be owned by root or the panel user, but never world-writable", () => {
  const panelUid = 999;
  expect(vhostOwnerAccepted(0, 0o644, panelUid)).toBe(true);
  expect(vhostOwnerAccepted(0, 0o666, panelUid)).toBe(false);
  // Group-writable is accepted: the CloudPanel tree is clp:clp 0770, and the
  // panel user is already inside the trust boundary (socket group, session
  // store). World-writable is the case that still means anyone can rewrite it.
  expect(vhostOwnerAccepted(0, 0o660, panelUid)).toBe(true);
  expect(vhostOwnerAccepted(panelUid, 0o770, panelUid)).toBe(true);
  expect(vhostOwnerAccepted(panelUid, 0o777, panelUid)).toBe(false);
  expect(vhostOwnerAccepted(panelUid + 1000, 0o644, panelUid)).toBe(false);
  // Without a panel account only root can own it.
  expect(vhostOwnerAccepted(panelUid, 0o644, null)).toBe(false);
});

test("a stock catch-all panel vhost yields an empty identity, not an install failure", () => {
  const script = `
    import { panelIdentityFromVhost, parsePanelIdentity, validateDomain } from "./lib/panel-identity.ts";
    const catchAll = panelIdentityFromVhost("server { listen 8443 ssl; server_name _; }");
    const named = panelIdentityFromVhost("server { listen 8443 ssl; server_name panel.example.test; }");
    const noDirective = panelIdentityFromVhost("server { listen 8443 ssl; root /var/www; }");
    let guardedCatchAll = "accepted";
    try {
      validateDomain("site.example.test", "");
    } catch (error) {
      guardedCatchAll = String(error);
    }
    console.log(JSON.stringify({
      catchAll,
      named,
      noDirective,
      roundTrip: parsePanelIdentity("PRIMARY=\\nALIASES=\\n"),
      rejectsGarbage: parsePanelIdentity("PRIMARY=not a host\\nALIASES=\\n"),
    }));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ["-e", script], { cwd: join(import.meta.dir, ".."), encoding: "utf8" }));
  expect(result.catchAll).toEqual({ primary: "", aliases: [] });
  expect(result.named).toEqual({ primary: "panel.example.test", aliases: [] });
  // A vhost with no server_name at all is not the file we think it is.
  expect(result.noDirective).toBeNull();
  expect(result.roundTrip).toEqual({ primary: "", aliases: [] });
  expect(result.rejectsGarbage).toBeNull();
});

test("the root auth helper is reached by socket activation, not sudo", () => {
  const { socket, service } = authUnits();
  expect(socket).toContain("ListenStream=/run/clp-addons/auth.sock");
  expect(socket).toContain("SocketUser=root");
  expect(socket).toContain("SocketGroup=clp-addons");
  expect(socket).toContain("SocketMode=0660");
  // Accept=no keeps the helper daemon resident to answer in ~1ms without
  // process startup latency.
  expect(socket).toContain("Accept=no");

  expect(service).toContain("ExecStart=/usr/local/bin/clp-addons action auth");
  expect(service).toContain("Requires=clp-addons-auth.socket");
  expect(service).toContain("After=clp-addons-auth.socket");
  expect(service).toContain("Restart=always");
  expect(service).toContain("RestartSec=1");
  // The reply must never carry helper diagnostics back to the caller.
  expect(service).toContain("StandardError=journal");
  expect(service).not.toContain("User=clp-addons");
});

test("directory provisioning applies ownership natively and resolves each account once", () => {
  // It used to spawn a chown and a chmod per path: fourteen processes for six
  // shared directories and two addons. The ownership applied has to be exactly
  // what those spawns applied, so the modes are asserted as numbers and the
  // accounts as the ones the unit files name.
  const result = execFileSync(process.execPath, [
    "-e",
    `import { SERVICE_USER, SERVICE_GROUP, SHARED_GROUP } from "./lib/paths.ts";
     import { ADDONS } from "./addons/catalog.ts";
     import { ensureDirs } from "./cli/provision.ts";
     const spawned = [];
     const chowned = [];
     const chmodded = [];
     const ids = { ["-u" + SERVICE_USER]: 900, ["-g" + SERVICE_GROUP]: 901, ["-g" + SHARED_GROUP]: 901 };
     const commands = {
       run: (cmd, args) => { spawned.push([cmd, ...args].join(" ")); return String(ids[args[0] + args[1]] ?? 0); },
       tryRun: () => ({ ok: true, out: "" }),
     };
     const fs = {
       mkdir: () => {},
       exists: () => false,
       chmod: (path, mode) => chmodded.push([path, mode]),
       chown: (path, uid, gid) => chowned.push([path, uid, gid]),
     };
     ensureDirs([ADDONS.maintenance, ADDONS.stager], false, commands, fs);
     console.log(JSON.stringify({ spawned, chowned, chmodded }));`,
  ], { cwd: REPO, encoding: "utf8" });
  const { spawned, chowned, chmodded } = JSON.parse(result) as {
    spawned: string[];
    chowned: [string, number, number][];
    chmodded: [string, number][];
  };

  expect(spawned.every((command) => command.startsWith("id "))).toBe(true);
  // clp-addons is both the service user and the service group, and the shared
  // group is the same name again: three resolutions, two lookups.
  expect(new Set(spawned).size).toBe(spawned.length);
  expect(spawned.length).toBeLessThanOrEqual(3);

  const modeOf = (path: string) => chmodded.find(([target]) => target === path)?.[1];
  expect(modeOf("/var/lib/clp-addons")).toBe(0o751);
  expect(modeOf("/var/lib/clp-addons/maintenance")).toBe(0o711);
  expect(modeOf("/var/lib/clp-addons/stager")).toBe(0o750);
  expect(modeOf("/run/clp-addons")).toBe(0o755);

  const ownerOf = (path: string) => chowned.find(([target]) => target === path)?.slice(1);
  expect(ownerOf("/usr/local/libexec/clp-addons")).toEqual([0, 0]);
  expect(ownerOf("/var/lib/clp-addons")).toEqual([0, 901]);
  expect(ownerOf("/run/clp-addons")).toEqual([900, 901]);
});

test("directory provisioning stops rather than guessing when an account has no id", () => {
  const result = execFileSync(process.execPath, [
    "-e",
    `import { ensureDirs } from "./cli/provision.ts";
     const commands = { run: () => "no such user", tryRun: () => ({ ok: true, out: "" }) };
     const fs = { mkdir: () => {}, exists: () => false, chmod: () => {}, chown: () => {} };
     try { ensureDirs([], false, commands, fs); console.log("no-error"); }
     catch (error) { console.log(error.message); }`,
  ], { cwd: REPO, encoding: "utf8" });
  expect(result.trim()).toContain("could not resolve");
});

test("a failed ownership change is not swallowed", () => {
  // The directories carry the project's access rules; a chown that silently
  // did nothing would leave a state directory readable by the wrong accounts.
  const result = execFileSync(process.execPath, [
    "-e",
    `import { ensureDirs } from "./cli/provision.ts";
     const commands = { run: () => "0", tryRun: () => ({ ok: true, out: "" }) };
     const fs = {
       mkdir: () => {}, exists: () => false, chmod: () => {},
       chown: () => { throw new Error("EPERM"); },
     };
     try { ensureDirs([], false, commands, fs); console.log("no-error"); }
     catch (error) { console.log(error.message); }`,
  ], { cwd: REPO, encoding: "utf8" });
  expect(result.trim()).toBe("EPERM");
});

test("repair removes the per-addon new-site units 1.5.x left and reloads systemd only when needed", () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-units-"));
  // SMTP Relay's old watcher, and Cloudflare IP Access's one-minute timer as 1.5.2 installed it.
  const legacy = [
    "clp-addons-smtp-reconcile.path", "clp-addons-smtp-reconcile.service",
    "clp-addons-cloudflare-ips-reconcile.timer", "clp-addons-cloudflare-ips-reconcile.service",
  ];
  for (const unit of legacy) writeFileSync(join(root, unit), "old unit");
  try {
    const output = execFileSync(process.execPath, ["-e", `
      import { mock } from "bun:test";
      const fs = await import("node:fs");
      const remove = fs.rmSync;
      mock.module("node:fs", () => ({ ...fs, rmSync: (path, options) => {
        if (!String(path).startsWith("/etc/sudoers.d/")) remove(path, options);
      } }));
      const paths = await import("./lib/paths.ts");
      mock.module("./lib/paths.ts", () => ({ ...paths, SYSTEMD_DIR: ${JSON.stringify(root)} }));
      const command = await import("./lib/command.ts");
      const calls = [];
      mock.module("./lib/command.ts", () => ({ ...command,
        run: (command, args) => calls.push([command, ...args]),
        tryRun: (command, args) => { calls.push([command, ...args]); return { ok: true, out: "" }; },
      }));
      const { removeLegacyUnits } = await import("./cli/provision.ts");
      removeLegacyUnits(true);
      const first = [...calls];
      calls.length = 0;
      removeLegacyUnits(true);
      console.log(JSON.stringify({ first, second: calls }));
    `], { cwd: REPO, encoding: "utf8" });
    const result = JSON.parse(output);
    expect(result.first).toEqual([
      ...legacy.map((unit) => ["systemctl", "disable", "--now", unit]),
      ["systemctl", "daemon-reload"],
    ]);
    expect(result.second).toEqual([]);
    for (const unit of legacy) expect(lstatSync(join(root, unit), { throwIfNoEntry: false })).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function probe(script: string, env: Record<string, string>): string {
  return execFileSync(process.execPath, ["-e", script], { cwd: REPO, encoding: "utf8", env: { ...process.env, ...env } });
}

test("services restart in one call, and are enabled only when one is not", () => {
  const root = mkdtempSync(join(tmpdir(), "start-units-test-"));
  const calls = join(root, "calls");
  try {
    writeFileSync(join(root, "systemctl"), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
[ "$1" = show ] && echo soon
[ "$1" = is-enabled ] && { shift; for unit; do echo "$STATE"; done; }
exit 0
`, { mode: 0o755 });
    const run = (state: string) => {
      rmSync(calls, { force: true });
      probe(`import { startUnits } from "./cli/provision.ts"; startUnits();`, { PATH: `${root}:${process.env.PATH}`, CALLS: calls, STATE: state });
      return readFileSync(calls, "utf8").trim().split("\n").map((line) => line.split(" ")[0]);
    };
    expect(run("enabled")).toEqual(["is-enabled", "restart", "is-enabled", "show"]);
    expect(run("disabled").slice(0, 3)).toEqual(["is-enabled", "enable", "restart"]);

    // An update passes what it changed on disk, and everything else keeps running.
    const restarted = (changes: Record<string, unknown>) => {
      rmSync(calls, { force: true });
      probe(`import { startUnits } from "./cli/provision.ts"; startUnits({ changes: ${JSON.stringify(changes)} });`, { PATH: `${root}:${process.env.PATH}`, CALLS: calls, STATE: "enabled" });
      return readFileSync(calls, "utf8").split("\n").filter((line) => /^(re)?start /.test(line));
    };
    const none = { manager: false, reconcile: false, newSites: null, certificates: null, firewall: null, auth: false, cron: false, systemd: false };
    expect(restarted(none)[0]).toBe("restart clp-addons-auth.service clp-addons.service");
    expect(restarted(none)[1]).toStartWith("start clp-addons-auth.socket clp-addons-reconcile.timer clp-addons-anchor.path");
    expect(restarted({ ...none, auth: true, reconcile: true, firewall: "added" })[0])
      .toBe("restart clp-addons-auth.socket clp-addons-auth.service clp-addons.service clp-addons-reconcile.timer clp-addons-anchor.path clp-addons-firewall.path");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the manager counts as started only once it answers, and at once as failed when its unit is", () => {
  const root = mkdtempSync(join(tmpdir(), "manager-state-test-"));
  try {
    writeFileSync(join(root, "systemctl"), `#!/bin/sh\necho "$STATE"\n`, { mode: 0o755 });
    const script = `
      import { mock } from "bun:test";
      const paths = await import("./lib/paths.ts");
      mock.module("./lib/paths.ts", () => ({ ...paths, SOCKET_PATH: process.env.SOCKET }));
      const { managerState } = await import("./cli/provision.ts");
      let answered = false;
      setTimeout(() => Bun.serve({ unix: process.env.SOCKET, fetch() { answered = true; return new Response("", { status: Number(process.env.REPLY), headers: { Location: "/login" } }); } }), 150);
      const state = await managerState(Number(process.env.WAIT));
      console.log(JSON.stringify({ state, answered }));
      process.exit(0);`;
    const state = (value: string, wait = "5000", reply = "302") => JSON.parse(probe(script, { PATH: `${root}:${process.env.PATH}`, SOCKET: join(root, `${reply}.sock`), STATE: value, WAIT: wait, REPLY: reply }));
    expect(state("active")).toEqual({ state: "active", answered: true });
    expect(state("failed")).toEqual({ state: "failed", answered: false });
    expect(state("active", "50")).toEqual({ state: "running but does not answer", answered: false });
    expect(state("active", "600", "500")).toEqual({ state: "running but does not answer", answered: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an update counts the template blocks in one line and still names the one that failed", () => {
  const lines = probe(`
    import { mock } from "bun:test";
    const inject = await import("./cli/inject.ts");
    const ok = (slug) => ({ addon: "manager", slug, state: "ok" });
    mock.module("./cli/inject.ts", () => ({ ...inject, purgeTwigCache() {}, reconcile: (list) => ({
      statuses: list.map(({ target }, index) => index ? ok(target.slug) : { ...ok(target.slug), state: "template-absent" }), changed: true, rebaselined: [] }) }));
    console.warn = console.log;
    (await import("./cli/reconcile.ts")).reconcileAnchors("count");`, {}).trim().split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain("template not found");
  expect(lines[1]).toMatch(/\d+ additions to CloudPanel's pages are in place/);
});
