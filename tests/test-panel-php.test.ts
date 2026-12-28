import { afterEach, expect, test } from "bun:test";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CommandResult } from "../lib/command";
import { fastCgiRequest, parseCgiResponse } from "../lib/fastcgi";
import {
  panelPhpLine, panelPhpRow, panelPhpStatus, reconcilePanelPhp, restorePanelPhp, setPanelPhp, withdrawPanelPhp, type PanelPhpOptions,
} from "../addons/system-tweaks/panel-php";

const ARGS = "-R -F -y /home/clp/services/php-fpm/fpm/php-fpm.conf -c /home/clp/services/php-fpm/fpm/php.ini";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

interface Box {
  options: PanelPhpOptions;
  commands: string[];
  dropIn: string;
  stateFile: string;
  /** Versions whose panel answers 500 after a restart. */
  broken: Set<string>;
  /** Versions whose `php-fpm -t` fails. */
  rejected: Set<string>;
  /** Versions systemd cannot start. */
  dead: Set<string>;
  /** Make `systemctl daemon-reload` fail. */
  reloadFails: boolean;
  configFile: string;
  releases: Record<string, [string, string]>;
  fragment: string;
  setStock(version: string): void;
  addDropIn(name: string, content: string): void;
}

function box(): Box {
  const root = mkdtempSync(join(tmpdir(), "panel-php-"));
  dirs.push(root);
  const bin = join(root, "sbin");
  const unitDir = join(root, "lib");
  const dropInDir = join(root, "etc", "clp-php-fpm.service.d");
  const proc = join(root, "proc");
  for (const dir of [bin, unitDir, join(proc, "4242")]) mkdirSync(dir, { recursive: true });
  for (const version of ["7.4", "8.1", "8.3", "8.4"]) writeFileSync(join(bin, `php-fpm${version}`), "");
  const fragment = join(unitDir, "clp-php-fpm.service");
  const extraDropIns: string[] = [];
  const setStock = (version: string) => writeFileSync(fragment,
    `[Unit]\nDescription=The CLP PHP ${version} FastCGI Process Manager\n\n[Service]\nType=notify\nExecStart=${bin}/php-fpm${version} ${ARGS}\nRestart=always\n`, { mode: 0o644 });
  setStock("8.1");
  const dropIn = join(dropInDir, "clp-addons-php.conf");
  const exe = join(proc, "4242", "exe");
  // As systemd reads them: drop-ins by file name, the last ExecStart winning.
  const effective = () => {
    let binary = /ExecStart=(\S+)/.exec(readFileSync(fragment, "utf8"))![1]!;
    for (const path of [...new Set([...extraDropIns, dropIn])].filter(existsSync).sort((a, b) => basename(a).localeCompare(basename(b)))) {
      binary = /ExecStart=(\S*php-fpm[0-9.]+)/.exec(readFileSync(path, "utf8"))?.[1] ?? binary;
    }
    return binary;
  };
  const start = () => { rmSync(exe, { force: true }); symlinkSync(effective(), exe); };
  start();

  const state: Box = {
    commands: [],
    dropIn,
    stateFile: join(root, "state", "panel-php.json"),
    broken: new Set(),
    rejected: new Set(),
    dead: new Set(),
    reloadFails: false,
    configFile: join(root, "system-tweaks.conf"),
    releases: { "8.1": ["8.1.34-1+clp-bookworm", "8.1.34-1+clp-bookworm"], "8.3": ["8.3.36-1", "8.3.36-1"], "8.4": ["8.4.25-1+clp-bookworm", "8.4.27-1+clp-bookworm"] },
    fragment,
    setStock,
    addDropIn(name, content) {
      mkdirSync(dropInDir, { recursive: true });
      writeFileSync(join(dropInDir, name), content, { mode: 0o644 });
      extraDropIns.push(join(dropInDir, name));
    },
    options: {} as PanelPhpOptions,
  };
  const ok = (stdout = ""): CommandResult => ({ ok: true, stdout, stderr: "" });
  const running = () => /php-fpm([0-9.]+)$/.exec(effective())![1]!;
  writeFileSync(state.configFile, "enabled\n");
  state.options = {
    paths: {
      dropInFile: dropIn, fpmBinDir: bin, stateFile: state.stateFile, lockFile: join(root, "panel-php.lock"),
      procRoot: proc, rootUid: process.getuid!(), configFile: state.configFile,
    },
    healthTimeoutMs: 0,
    sleep: async () => {},
    run(command, args) {
      state.commands.push([command, ...args].join(" "));
      if (command === "systemctl" && args[0] === "show" && args.includes("MainPID")) return ok("4242\n");
      if (command === "systemctl" && args[0] === "show") {
        const dropIns = [...extraDropIns, ...(existsSync(dropIn) ? [dropIn] : [])];
        return ok(`FragmentPath=${fragment}\nDropInPaths=${dropIns.join(" ")}\n`);
      }
      if (command === "systemctl" && args[0] === "restart") {
        if (state.dead.has(/php-fpm([0-9.]+)$/.exec(effective())![1]!)) return { ok: false, stdout: "", stderr: "Job failed" };
        start();
        return ok();
      }
      if (command === "systemctl" && args[0] === "is-active") return ok("active\n");
      if (command === "systemctl" && args[0] === "daemon-reload" && state.reloadFails) return { ok: false, stdout: "", stderr: "reload failed" };
      if (command === "systemctl") return ok();
      if (command === "apt-cache") {
        return ok(args.slice(1).map((pkg) => {
          const [installed, candidate] = state.releases[/php([0-9.]+)-fpm/.exec(pkg)![1]!] ?? ["(none)", "(none)"];
          return `${pkg}:\n  Installed: ${installed}\n  Candidate: ${candidate}\n  Version table:\n`;
        }).join(""));
      }
      const version = /php-fpm([0-9.]+)$/.exec(command)?.[1];
      if (version && args[0] === "-t") {
        return state.rejected.has(version) ? { ok: false, stdout: "", stderr: "ERROR: bad config" } : ok();
      }
      throw new Error(`unexpected command ${command} ${args.join(" ")}`);
    },
    async request(_socket, params) {
      expect(params.SCRIPT_FILENAME).toContain("/home/clp/htdocs/app/files/public/");
      return { status: state.broken.has(running()) ? 500 : 200, headers: {}, body: "" };
    },
  };
  return state;
}

test("status lists CloudPanel's own PHP and every newer installed one, with pending updates", () => {
  const { options } = box();
  expect(panelPhpStatus(options)).toEqual({
    wanted: "",
    stock: "8.1",
    running: "8.1",
    choices: [
      { version: "8.1", installed: "8.1.34-1+clp-bookworm" },
      { version: "8.3", installed: "8.3.36-1" },
      { version: "8.4", installed: "8.4.25-1+clp-bookworm", available: "8.4.27-1+clp-bookworm" },
    ],
  });
});

test("a new package revision of the same release counts as an update, and a replaced binary is still the running version", () => {
  const env = box();
  env.releases["8.4"] = ["8.4.25-1", "8.4.25-2"];
  expect(panelPhpStatus(env.options).choices.at(-1)).toEqual({ version: "8.4", installed: "8.4.25-1", available: "8.4.25-2" });
  const exe = join(env.options.paths!.procRoot!, "4242", "exe");
  rmSync(exe);
  symlinkSync(`${join(env.options.paths!.fpmBinDir!, "php-fpm8.1")} (deleted)`, exe);
  expect(panelPhpStatus(env.options).running).toBe("8.1");
});

test("choosing a version writes a drop-in with CloudPanel's own arguments and proves the panel answers", async () => {
  const env = box();
  const status = await setPanelPhp("8.4", env.options);
  expect(status.running).toBe("8.4");
  expect(status.wanted).toBe("8.4");
  const dropIn = readFileSync(env.dropIn, "utf8");
  expect(dropIn).toContain("ExecStart=\n");
  expect(dropIn).toContain(`/php-fpm8.4 ${ARGS}\n`);
  expect(env.commands.some((command) => /php-fpm8\.4 -t -R -F -y/.test(command))).toBe(true);
  expect(JSON.parse(readFileSync(env.stateFile, "utf8"))).toEqual({ version: 1, php: "8.4" });

  env.commands.length = 0;
  await setPanelPhp("8.4", env.options);
  expect(env.commands.filter((command) => command.includes("restart"))).toEqual([]);

  await setPanelPhp("", env.options);
  expect(existsSync(env.dropIn)).toBe(false);
  expect(panelPhpStatus(env.options).running).toBe("8.1");
});

test("a panel that stops answering is put back on the previous PHP", async () => {
  const env = box();
  env.broken.add("8.4");
  await expect(setPanelPhp("8.4", env.options)).rejects.toThrow(
    "the panel did not come back on PHP 8.4: the login page answered 500; the panel is back on PHP 8.1");
  expect(existsSync(env.dropIn)).toBe(false);
  expect(panelPhpStatus(env.options)).toMatchObject({ wanted: "", running: "8.1" });

  await setPanelPhp("8.3", env.options);
  await expect(setPanelPhp("8.4", env.options)).rejects.toThrow("the panel is back on PHP 8.3");
  expect(readFileSync(env.dropIn, "utf8")).toContain("php-fpm8.3 ");
});

test("a config the new PHP rejects changes nothing", async () => {
  const env = box();
  env.rejected.add("8.4");
  await expect(setPanelPhp("8.4", env.options)).rejects.toThrow("PHP 8.4 rejected CloudPanel's FPM config: ERROR: bad config");
  expect(existsSync(env.dropIn)).toBe(false);
  expect(env.commands.some((command) => command.includes("restart"))).toBe(false);
  await expect(setPanelPhp("8.2", env.options)).rejects.toThrow("PHP 8.2 is not installed");
  await expect(setPanelPhp("8", env.options)).rejects.toThrow("choose a PHP version");
});

test("someone else's override is left alone and blocks a choice here", async () => {
  const env = box();
  env.addDropIn("override.conf", `[Service]\nExecStart=\nExecStart=/usr/sbin/php-fpm8.2 ${ARGS}\n`);
  expect(panelPhpStatus(env.options).overriddenBy).toEndWith("override.conf");
  await expect(setPanelPhp("8.4", env.options)).rejects.toThrow("override.conf already sets the panel's PHP");
  expect(existsSync(env.dropIn)).toBe(false);
});

test("repair reapplies the choice, records a failure once, and retries after an upgrade", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  rmSync(env.dropIn);
  env.commands.length = 0;
  expect(await reconcilePanelPhp(env.options)).toBe("panel runs on PHP 8.4");
  expect(await reconcilePanelPhp(env.options)).toBeNull();
  // A repair with no failure on record does not wait for apt.
  expect(env.commands.filter((command) => command.startsWith("apt-cache"))).toEqual([]);

  rmSync(env.dropIn);
  env.broken.add("8.4");
  await expect(reconcilePanelPhp(env.options)).rejects.toThrow("the panel is back on PHP 8.1");
  expect(panelPhpStatus(env.options).failure).toMatchObject({ php: "8.4", release: "8.4.25-1+clp-bookworm" });
  env.commands.length = 0;
  expect(await reconcilePanelPhp(env.options)).toBeNull();
  expect(env.commands.some((command) => command.includes("restart"))).toBe(false);

  env.broken.clear();
  env.releases["8.4"] = ["8.4.27-1+clp-bookworm", "8.4.27-1+clp-bookworm"];
  expect(await reconcilePanelPhp(env.options)).toBe("panel runs on PHP 8.4");
  expect(panelPhpStatus(env.options).failure).toBeUndefined();
});

test("a chosen PHP removed since puts the panel back on CloudPanel's own before its next restart", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  rmSync(join(env.options.paths!.fpmBinDir!, "php-fpm8.4"));
  env.releases["8.4"] = ["(none)", "8.4.27-1+clp-bookworm"];
  await expect(reconcilePanelPhp(env.options)).rejects.toThrow("PHP 8.4 is no longer installed, so the panel is back on PHP 8.1");
  expect(existsSync(env.dropIn)).toBe(false);
  expect(panelPhpStatus(env.options)).toMatchObject({ running: "8.1", failure: { php: "8.4" } });
  expect(await reconcilePanelPhp(env.options)).toBeNull();
});

test("a repair run picks up a choice saved while it waited for the lock", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  const request = env.options.request!;
  let reached!: () => void;
  let open!: () => void;
  const hit = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let first = true;
  env.options.request = async (socket, params) => {
    if (first) { first = false; reached(); await gate; }
    return request(socket, params);
  };
  const change = setPanelPhp("8.3", env.options);
  await hit;
  const repair = reconcilePanelPhp(env.options);
  open();
  await change;
  await repair;
  expect(readFileSync(env.dropIn, "utf8")).toContain("/php-fpm8.3 ");
  expect(panelPhpStatus(env.options)).toMatchObject({ wanted: "8.3", running: "8.3" });
});

test("a drop-in at our path that is not root's to trust is removed when none is wanted", async () => {
  const env = box();
  mkdirSync(dirname(env.dropIn), { recursive: true });
  const evil = "[Service]\nExecStart=\nExecStart=/tmp/evil\n";
  writeFileSync(env.dropIn, evil, { mode: 0o666 });
  chmodSync(env.dropIn, 0o666);
  expect(await reconcilePanelPhp(env.options)).toBe("panel runs on PHP 8.1");
  expect(existsSync(env.dropIn)).toBe(false);

  writeFileSync(env.dropIn, evil, { mode: 0o666 });
  chmodSync(env.dropIn, 0o666);
  withdrawPanelPhp(env.options);
  expect(existsSync(env.dropIn)).toBe(false);
  restorePanelPhp(env.options);

  writeFileSync(env.dropIn, evil, { mode: 0o666 });
  chmodSync(env.dropIn, 0o666);
  await setPanelPhp("", env.options);
  expect(existsSync(env.dropIn)).toBe(false);
});

test("once CloudPanel itself moves past the choice, the drop-in goes", async () => {
  const env = box();
  await setPanelPhp("8.3", env.options);
  env.setStock("8.4");
  expect(await reconcilePanelPhp(env.options)).toBe("panel runs on PHP 8.4");
  expect(existsSync(env.dropIn)).toBe(false);
  expect(panelPhpStatus(env.options).choices.map((choice) => choice.version)).toEqual(["8.4"]);
});

test("disabling the addon removes the drop-in and keeps the choice", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  withdrawPanelPhp(env.options);
  expect(existsSync(env.dropIn)).toBe(false);
  expect(panelPhpStatus(env.options)).toMatchObject({ wanted: "8.4", running: "8.1" });
});

test("disabling keeps the override when CloudPanel's own PHP cannot take the panel back", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  const dropIn = readFileSync(env.dropIn, "utf8");

  env.rejected.add("8.1");
  expect(() => withdrawPanelPhp(env.options)).toThrow("PHP 8.1 rejected CloudPanel's FPM config, so the panel keeps its PHP override");
  expect(readFileSync(env.dropIn, "utf8")).toBe(dropIn);

  env.rejected.clear();
  env.dead.add("8.1");
  expect(() => withdrawPanelPhp(env.options)).toThrow("did not come back on PHP 8.1; the override was put back");
  expect(readFileSync(env.dropIn, "utf8")).toBe(dropIn);
  expect(panelPhpStatus(env.options).running).toBe("8.4");
});

test("a change queued behind disabling cannot put the override back, and enabling allows it again", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  withdrawPanelPhp(env.options);
  await expect(setPanelPhp("8.3", env.options)).rejects.toThrow("System Tweaks is disabled");
  expect(await reconcilePanelPhp(env.options)).toBeNull();
  expect(existsSync(env.dropIn)).toBe(false);

  restorePanelPhp(env.options);
  expect(env.commands.at(-1)).toContain("clp-addons-reconcile.service");
  expect(await reconcilePanelPhp(env.options)).toBe("panel runs on PHP 8.4");
});

test("a refused disable leaves choosing the panel's PHP available", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  env.rejected.add("8.1");
  expect(() => withdrawPanelPhp(env.options)).toThrow("rejected");
  env.rejected.clear();
  await setPanelPhp("8.3", env.options);
  expect(readFileSync(env.dropIn, "utf8")).toContain("php-fpm8.3 ");
});

test("a change admitted before the addon's state was removed still finds the addon gone", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  withdrawPanelPhp(env.options);
  rmSync(env.configFile);
  rmSync(env.stateFile);
  await expect(setPanelPhp("8.3", env.options)).rejects.toThrow("System Tweaks is disabled");
  expect(existsSync(env.dropIn)).toBe(false);
});

test("a failed daemon-reload while disabling keeps the working override", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  const dropIn = readFileSync(env.dropIn, "utf8");
  env.reloadFails = true;
  expect(() => withdrawPanelPhp(env.options)).toThrow("did not come back on PHP 8.1");
  expect(readFileSync(env.dropIn, "utf8")).toBe(dropIn);
});

test("disabling expects the PHP an operator's own override selects", async () => {
  const env = box();
  await setPanelPhp("8.4", env.options);
  env.addDropIn("override.conf", `[Service]\nExecStart=\nExecStart=${env.options.paths!.fpmBinDir}/php-fpm8.3 ${ARGS}\n`);
  withdrawPanelPhp(env.options);
  expect(existsSync(env.dropIn)).toBe(false);
  expect(panelPhpStatus(env.options).running).toBe("8.3");
});

test("an unfamiliar CloudPanel unit is not touched", async () => {
  const env = box();
  writeFileSync(env.fragment, "[Service]\nExecStart=/opt/clp/php/sbin/php-fpm -y /etc/clp.conf\n", { mode: 0o644 });
  expect(panelPhpStatus(env.options)).toMatchObject({ stock: null, choices: [] });
  await expect(setPanelPhp("8.4", env.options)).rejects.toThrow("is not the CloudPanel PHP-FPM unit");
});

test("the FastCGI client sends one request and reads the CGI reply", async () => {
  const root = mkdtempSync(join(tmpdir(), "fastcgi-"));
  dirs.push(root);
  const socket = join(root, "fpm.sock");
  let received = Buffer.alloc(0);
  const server = createServer((connection) => {
    connection.on("data", (data: Buffer) => {
      received = Buffer.concat([received, data]);
      // The request ends with an empty STDIN record.
      if (!received.subarray(-8).equals(Buffer.from([1, 5, 0, 1, 0, 0, 0, 0]))) return;
      const out = Buffer.from("Status: 302 Found\r\nLocation: /login\r\n\r\nmoved");
      const header = Buffer.from([1, 6, 0, 1, out.length >> 8, out.length & 255, 0, 0]);
      const end = Buffer.from([1, 3, 0, 1, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      connection.end(Buffer.concat([header, out, end]));
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    const reply = await fastCgiRequest(socket, { SCRIPT_FILENAME: "/srv/index.php", REQUEST_URI: "/x".repeat(100) });
    expect(reply).toEqual({ status: 302, headers: { status: "302 Found", location: "/login" }, body: "moved" });
    expect(received.includes(Buffer.from("SCRIPT_FILENAME/srv/index.php"))).toBe(true);
  } finally {
    server.close();
  }
  expect(parseCgiResponse("Content-Type: text/html\n\nok").status).toBe(200);
});

test("the page offers the installed versions and says what the panel runs on", () => {
  const status = {
    wanted: "8.4", stock: "8.1", running: "8.4",
    choices: [{ version: "8.1", installed: "8.1.34" }, { version: "8.4", installed: "8.4.25", available: "8.4.27" }],
  };
  const page = panelPhpRow(status);
  expect(page).toContain(`<option value="">PHP 8.1, CloudPanel&#x27;s own</option>`);
  expect(page).toContain(`<option value="8.4" selected>PHP 8.4</option>`);
  // Only the panel left on 8.1 is warned about.
  expect(page).not.toContain("no longer gets security fixes");
  expect(panelPhpRow({ ...status, wanted: "", running: "8.1" })).toContain('<span class="badge tone-warn">PHP 8.1 no longer gets security fixes.</span>');
  expect(panelPhpRow({ ...status, wanted: "", running: "8.1", choices: [status.choices[0]!] })).toContain("Install a newer PHP-FPM to choose it here.");
  expect(panelPhpLine(status)).toBe("An update is waiting: run apt upgrade as root.");
  expect(panelPhpLine({ ...status, running: "8.1", choices: [status.choices[0]!] })).toBe("Running on PHP 8.1.");
  // On CloudPanel's own 8.1 the page asks for a newer PHP instead of an 8.1 update.
  expect(panelPhpLine({ ...status, wanted: "", running: "8.1", choices: [{ ...status.choices[0]!, available: "8.1.35" }] })).toBe("");

  const gone = panelPhpRow({ ...status, wanted: "8.3" });
  expect(gone).toContain(`<option value="8.3" selected disabled>PHP 8.3 (unavailable)</option>`);
  expect(gone).not.toContain(`<option value="8.4" selected>`);
  expect(page).not.toContain("(unavailable)");

  const blocked = panelPhpRow({ ...status, wanted: "", running: "8.2", overriddenBy: "/etc/systemd/system/clp-php-fpm.service.d/override.conf" });
  expect(blocked).toContain(`onchange="setPanelPhp(this)" disabled>`);
  expect(blocked).toContain("override.conf sets this already. Remove it to choose here. Running on PHP 8.2.");
});

test("after an update replaces the binary the panel runs, repair reloads it, and only then", async () => {
  const b = box();
  expect(await reconcilePanelPhp(b.options)).toBeNull();
  expect(b.commands.some((command) => command.startsWith("systemctl reload"))).toBe(false);
  const exe = join(b.options.paths!.procRoot!, "4242", "exe");
  const binary = readFileSync(b.fragment, "utf8").match(/ExecStart=(\S+)/)![1]!;
  rmSync(exe);
  symlinkSync(`${binary} (deleted)`, exe);
  expect(await reconcilePanelPhp(b.options)).toBe("panel PHP reloaded onto its updated binary");
  expect(b.commands.filter((command) => command.startsWith("systemctl reload"))).toHaveLength(1);
});

test("under root's lock the panel only moves to a newer installed PHP than it runs", async () => {
  const env = box();
  const locked = () => "root has locked system-tweaks; run clp-addons unlock system-tweaks on the server";
  await setPanelPhp("8.3", env.options, locked);
  expect(panelPhpStatus(env.options).running).toBe("8.3");
  for (const older of ["8.1", "", "8.3", "7.4"]) {
    await expect(setPanelPhp(older, env.options, locked)).rejects.toThrow("root has locked system-tweaks");
  }
  await expect(setPanelPhp("8.5", env.options, locked)).rejects.toThrow("root has locked system-tweaks");
  expect(panelPhpStatus(env.options)).toMatchObject({ wanted: "8.3", running: "8.3" });
  await setPanelPhp("8.4", env.options, locked);
  expect(panelPhpStatus(env.options).running).toBe("8.4");
  // Unlocked, it goes back.
  await setPanelPhp("", env.options, () => null);
  expect(panelPhpStatus(env.options).running).toBe("8.1");
});

test("a reset is judged by the version it will start, another drop-in's included", async () => {
  const env = box();
  const refusal = () => "needs step-up";
  await setPanelPhp("8.3", env.options);
  env.setStock("8.4");
  env.addDropIn("override.conf", `[Service]\nExecStart=\nExecStart=${env.options.paths!.fpmBinDir}/php-fpm7.4 ${ARGS}\n`);
  await expect(setPanelPhp("", env.options, refusal)).rejects.toThrow("needs step-up");
  expect(existsSync(env.dropIn)).toBe(true);
  env.addDropIn("override.conf", `[Service]\nExecStart=\nExecStart=${env.options.paths!.fpmBinDir}/php-fpm8.4 ${ARGS}\n`);
  await setPanelPhp("", env.options, refusal);
  expect(existsSync(env.dropIn)).toBe(false);
});

test("a reset to another drop-in's PHP is config-tested and proven, and put back when the panel stops answering", async () => {
  const env = box();
  await setPanelPhp("8.3", env.options);
  const dropIn = readFileSync(env.dropIn, "utf8");
  env.addDropIn("00-override.conf", `[Service]\nExecStart=\nExecStart=${env.options.paths!.fpmBinDir}/php-fpm8.4 ${ARGS}\n`);
  env.rejected.add("8.4");
  await expect(setPanelPhp("", env.options, () => "needs step-up")).rejects.toThrow("PHP 8.4 rejected");
  expect(readFileSync(env.dropIn, "utf8")).toBe(dropIn);
  env.rejected.clear();
  env.broken.add("8.4");
  await expect(setPanelPhp("", env.options, () => "needs step-up")).rejects.toThrow(
    "the panel did not come back on PHP 8.4: the login page answered 500; the panel is back on PHP 8.3");
  expect(readFileSync(env.dropIn, "utf8")).toBe(dropIn);
  expect(panelPhpStatus(env.options)).toMatchObject({ wanted: "8.3", running: "8.3" });
  env.broken.clear();
  await setPanelPhp("", env.options, () => "needs step-up");
  expect(existsSync(env.dropIn)).toBe(false);
  expect(panelPhpStatus(env.options).running).toBe("8.4");
});

test("under root's lock the page offers only the version chosen and newer ones", () => {
  const status = {
    wanted: "8.3", stock: "8.1", running: "8.3",
    choices: [{ version: "8.1", installed: "8.1.34" }, { version: "8.3", installed: "8.3.36" }, { version: "8.4", installed: "8.4.25" }],
  };
  const page = panelPhpRow(status, true);
  expect(page).not.toContain("PHP 8.1");
  expect(page).toContain(`<option value="8.3" selected>PHP 8.3</option>`);
  expect(page).toContain(`<option value="8.4">PHP 8.4</option>`);
  expect(page).toContain(`onchange="setPanelPhp(this)">`);
  // Nothing newer to move to: the picker is read-only.
  expect(panelPhpRow({ ...status, wanted: "8.4", running: "8.4" }, true)).toContain(`onchange="setPanelPhp(this)" disabled>`);
});

// The chosen version removed and the panel back on 8.1: one newer choice is left, and set-panel-php accepts it.
test("under root's lock a single newer version stays choosable after a fallback", () => {
  const page = panelPhpRow({
    wanted: "8.2", stock: "8.1", running: "8.1",
    choices: [{ version: "8.1", installed: "8.1.34" }, { version: "8.3", installed: "8.3.36" }],
  }, true);
  expect(page).toContain(`<option value="8.3">PHP 8.3</option>`);
  expect(page).toContain(`onchange="setPanelPhp(this)">`);
  expect(page).toContain("PHP 8.2 (unavailable)");
});

test("the row says when the panel's PHP file and the choice disagree, and is quiet when they agree", async () => {
  const line = (env: ReturnType<typeof box>) => panelPhpLine({ ...panelPhpStatus(env.options), choices: [] });
  const drifted = "The file that sets this choice does not match it. Run clp-addons repair as root.";
  for (const chosen of ["", "8.4"]) {
    const env = box();
    await setPanelPhp(chosen, env.options);
    expect(line(env)).toBe("");
    // The running PHP is still right in each of these; the next restart would change it.
    if (chosen) rmSync(env.dropIn);
    else { mkdirSync(join(env.dropIn, ".."), { recursive: true }); writeFileSync(env.dropIn, "# left behind\n", { mode: 0o644 }); }
    expect(line(env)).toBe(drifted);
    writeFileSync(env.dropIn, "# edited\n", { mode: 0o644 });
    expect(line(env)).toBe(drifted);
  }
  const env = box();
  rmSync(join(env.options.paths!.procRoot!, "4242", "exe"));
  expect(line(env)).toBe("The PHP the panel runs on could not be read.");
});
