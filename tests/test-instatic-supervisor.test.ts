// Who starts an Instatic container again, and what is checked each time. Docker
// looks a bound path up at every start, so nothing may start one on its own.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { busySites, superviseInstance, SUPERVISOR_UNIT, supervisorUnit, withdrawSupervisor } from "../addons/instatic/supervisor";
import { acquireFileLockSync } from "../lib/file-lock";
import { action, domain, fixture, installCommands, place, runIn, supervised, transitions, unit } from "./instatic-site";

const site = `instatic-${domain}`;
/** A container of an earlier release is made again at its next start. */
const REBUILD = ["rm -f site-next", "create", "stop site", "rm site", "rename site-next site"];
type Fixture = ReturnType<typeof fixture>;

function withFixture(body: (f: Fixture) => void): void {
  const f = fixture();
  f.db.close();
  try { body(f); } finally { f.cleanup(); }
}

/** The site under its unit, with its container in `state`. */
function enabled(f: Fixture, state: string, policy = "no"): ReturnType<typeof installCommands> {
  const commands = installCommands(f);
  const wants = join(f.paths.systemdDir, "multi-user.target.wants");
  mkdirSync(wants, { recursive: true });
  writeFileSync(join(f.paths.systemdDir, "clp-instatic@.service"), SUPERVISOR_UNIT);
  symlinkSync("../clp-instatic@.service", join(wants, unit));
  contain(f, commands, state, policy);
  return commands;
}

function contain(f: Fixture, commands: ReturnType<typeof installCommands>, state: string, policy: string): void {
  writeFileSync(commands.containers, JSON.stringify({ [site]: state }));
  const details = JSON.parse(readFileSync(`${commands.containers}.details`, "utf8"));
  details[site].policy = policy;
  // Containers of this release have no policy and root's own paths; earlier ones have Docker's and the site home's.
  if (policy === "no") for (const dir of ["data", "uploads"]) {
    details[site][dir] = join(f.paths.pinDir, domain, dir);
    mkdirSync(details[site][dir], { recursive: true });
  }
  writeFileSync(`${commands.containers}.details`, JSON.stringify(details));
}

const supervise = (f: Fixture, env: Record<string, string> = {}) =>
  runIn(f, `process.exit(await instatic.runInstaticSupervisor([${JSON.stringify(domain)}], options));`, env);
const repair = (f: Fixture, env: Record<string, string> = {}) =>
  runIn(f, "console.log(String(instatic.superviseInstances(options)));", env);

/** The site user putting a link to another site's directory where uploads was. */
function linkUploads(f: Fixture): void {
  renameSync(f.storage.uploadsDir, `${f.storage.uploadsDir}.own`);
  symlinkSync(place(f, "victim"), f.storage.uploadsDir);
}

test("systemd runs the supervisor again whenever it fails, after a reboot too, and never gives up", () => {
  expect(supervisorUnit("my-site.example.com")).toBe("clp-instatic@my-site.example.com.service");
  for (const line of [
    "ExecStart=/usr/local/bin/clp-addons instatic-supervise %i", "After=docker.service network-online.target",
    "Restart=on-failure", "RestartSec=3", "StartLimitIntervalSec=0", "WantedBy=multi-user.target",
  ]) expect(SUPERVISOR_UNIT.split("\n")).toContain(line);
});

test("a container that ended is checked, started and waited for, and its end fails the unit so it is run again", () => withFixture((f) => {
  enabled(f, "exited");
  const result = supervise(f);
  expect(result.code, result.stderr).toBe(1);
  expect(result.stderr).toContain(`${site} ended`);
  expect(transitions(result.calls)).toEqual(["start site", "wait site"]);
  const order = result.calls.map((call) => call.slice(0, 2).join(" "));
  // Docker's record of the binds, ownership, the start, then the directories it mounted.
  const start = order.indexOf("docker start");
  for (const before of [order.indexOf("chown -hR"), result.calls.findIndex((call) => call.some((arg) => arg.includes("{{json .Mounts}}")))]) {
    expect(before).toBeGreaterThanOrEqual(0);
    expect(before).toBeLessThan(start);
  }
  expect(result.calls.findIndex((call) => call.some((arg) => arg.includes("{{.State.Pid}}")))).toBeGreaterThan(start);
}));

test("a container killed after uploads became a link to another site is not started again", () => withFixture((f) => {
  enabled(f, "exited");
  linkUploads(f);
  const result = supervise(f);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("refusing symlinked storage path");
  expect(transitions(result.calls)).toEqual([]);
  expect(result.containers).toEqual({ [site]: "exited" });
}));

test("a container that came up with another directory is killed, not waited for", () => withFixture((f) => {
  enabled(f, "exited");
  const result = supervise(f, { BLIND_DOCKER: place(f, "victim") });
  expect(result.code).toBe(1);
  expect(transitions(result.calls)).toEqual(["start site", "kill site"]);
  expect(result.containers).toEqual({ [site]: "exited" });
}));

test("a running container is taken over as it is, unless it has a directory that is not its site's", () => {
  withFixture((f) => {
    enabled(f, "running");
    expect(transitions(supervise(f).calls)).toEqual(["wait site"]);
  });
  // Docker started it, on what a link that is gone again pointed at.
  withFixture((f) => {
    enabled(f, "running", "unless-stopped");
    const uploads = join(f.paths.procDir, "100", "root", "app", "uploads");
    rmSync(uploads);
    symlinkSync(place(f, "victim"), uploads);
    expect(transitions(supervise(f).calls)).toEqual(["update --restart no site", "stop site", ...REBUILD, "start site", "wait site"]);
  });
  withFixture((f) => {
    enabled(f, "running");
    linkUploads(f);
    const result = supervise(f);
    expect(result.code).toBe(1);
    expect(transitions(result.calls)).toEqual(["stop site"]);
  });
});

/** Gives the site's container something its record does not say. */
function remake(f: Fixture, changed: Record<string, string>): void {
  const file = join(f.root, "containers.json.details");
  const details = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...details, [site]: { ...details[site], ...changed } }));
}

test("a container that is not as recorded is started as it is, never made again from the record", () => {
  // `no` is what the repair of 2.5 left, which then refused to start one with other directories.
  for (const policy of ["no", "unless-stopped"]) for (const other of ["image", "data"] as const) withFixture((f) => {
    enabled(f, "exited", policy);
    remake(f, { [other]: other === "image" ? "ghcr.io/corebunch/instatic:1.2.0" : place(f, "custom-data") });
    const result = supervise(f);
    expect(result.stderr).toContain(`${site} ended`);
    expect(transitions(result.calls)).toEqual([...policy === "no" ? [] : ["update --restart no site"], "start site", "wait site"]);
  });
});

test("a container with its data elsewhere is started, stopped and kept running like any other, and its uploads are still checked", () => {
  withFixture((f) => {
    contain(f, installCommands(f), "running", "unless-stopped");
    remake(f, { data: place(f, "custom-data") });
    // Moved away, not copied.
    rmSync(f.storage.dataDir, { recursive: true });
    const repaired = repair(f).calls;
    expect(transitions(repaired)).toEqual(["update --restart no site", "unit enable"]);
    expect(transitions(supervise(f).calls.slice(repaired.length))).toEqual(["wait site"]);
    for (const [verb, state] of [["stop", "exited"], ["start", "running"], ["restart", "running"]] as const) {
      const result = action(f, [verb, "--domain", domain]);
      expect([result.reply.ok, result.containers, supervised(f)], verb).toEqual([true, { [site]: state }, state === "running"]);
    }
  });
  withFixture((f) => {
    enabled(f, "exited");
    remake(f, { data: place(f, "custom-data") });
    expect(transitions(supervise(f, { BLIND_DOCKER: place(f, "victim") }).calls)).toEqual(["start site", "kill site"]);
  });
});

test("a container of an earlier release that cannot be made again is left as it was, to be tried again", () => withFixture((f) => {
  enabled(f, "exited", "unless-stopped");
  const result = supervise(f, { FAIL_CREATE: "1" });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("port is already allocated");
  expect(transitions(result.calls)).toEqual(["update --restart no site", "rm -f site-next", "create"]);
  expect(result.containers).toEqual({ [site]: "exited" });
  expect(transitions(supervise(f).calls).slice(3)).toEqual([...REBUILD, "start site", "wait site"]);
}));

test("the supervisor leaves alone a site stopped while it waited, one with no container, and one CloudPanel no longer has", () => {
  for (const [what, change] of [
    ["stopped", (f: Fixture) => rmSync(join(f.paths.systemdDir, "multi-user.target.wants", unit))],
    ["no container", (f: Fixture) => writeFileSync(join(f.root, "containers.json"), "{}")],
    ["no record", (f: Fixture) => rmSync(f.meta)],
    ["no site", (f: Fixture) => { const panel = new Database(f.paths.panelDb); panel.run("DELETE FROM site"); panel.close(); }],
  ] as const) withFixture((f) => {
    enabled(f, "exited");
    change(f);
    const result = supervise(f);
    expect(result.code, what).toBe(0);
    expect(transitions(result.calls), what).toEqual([]);
  });
});

test("while Docker does not answer the unit fails, to be run again, rather than finding nothing to do", () => withFixture((f) => {
  enabled(f, "exited");
  const result = supervise(f, { DOCKER_DOWN: "1" });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Cannot connect to the Docker daemon");
}));

test("the supervisor takes one domain and nothing else", () => withFixture((f) => {
  for (const argv of [[], ["../etc"], [domain, "extra"], ["Example.com"]]) {
    const result = runIn(f, `process.exit(await instatic.runInstaticSupervisor(${JSON.stringify(argv)}, options));`);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("usage: clp-addons instatic-supervise <domain>");
  }
}));

test("start and restart put the site under its unit, and stop takes it out before Docker stops it", () => withFixture((f) => {
  contain(f, installCommands(f), "exited", "unless-stopped");
  let seen = 0;
  const run = (verb: string, env: Record<string, string> = {}) => {
    const result = action(f, [verb, "--domain", domain], env);
    const done = transitions(result.calls.slice(seen));
    seen = result.calls.length;
    return { ...result, done };
  };
  expect(run("start").done).toEqual(["update --restart no site", ...REBUILD, "start site", "unit enable"]);
  expect(readFileSync(join(f.paths.systemdDir, "clp-instatic@.service"), "utf8")).toBe(SUPERVISOR_UNIT);
  expect(run("restart").done).toEqual(["unit stop", "restart site", "unit enable"]);
  // A stop that fails leaves it as it was.
  expect(run("stop", { FAIL_STOP: "1" })).toMatchObject({ reply: { ok: false }, done: ["unit disable", "stop site", "unit enable"] });
  expect(run("stop")).toMatchObject({ reply: { ok: true }, done: ["unit disable", "stop site"], containers: { [site]: "exited" } });
  expect(supervised(f)).toBe(false);
  // Nothing is stopped when its unit could start it again.
  expect(run("start").reply.ok).toBe(true);
  expect(run("stop", { FAIL_SYSTEMCTL: "disable" })).toMatchObject({ reply: { ok: false }, done: ["unit disable"], containers: { [site]: "running" } });
}));

test("a start that fails keeps the unit of a site that is meant to run, and gives none to a stopped one", () => {
  for (const wanted of [true, false]) withFixture((f) => {
    if (wanted) enabled(f, "exited");
    const result = action(f, ["start", "--domain", domain], { CRASH_AT_START: "1" });
    expect(result.reply.ok).toBe(false);
    expect(supervised(f)).toBe(wanted);
    expect(transitions(result.calls).includes("unit enable")).toBe(wanted);
  });
});

test("an update keeps the unit away from the container until the site serves without it, or the container is back", () => {
  const update = ["update", "--domain", domain, "--tag", "1.1.0"];
  withFixture((f) => {
    enabled(f, "running");
    const result = action(f, update);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(transitions(result.calls)).toEqual(["unit stop", "stop site", "unit reenable", "unit start", "rm -f site", "unit enable"]);
  });
  withFixture((f) => {
    enabled(f, "running");
    const result = action(f, update, { FAIL_RUN: "1" });
    expect(result.reply.ok).toBe(false);
    expect(transitions(result.calls)).toEqual([
      "unit stop", "stop site", "unit reenable", "unit start", "unit disable", "unit disable", "start site", "unit enable",
    ]);
  });
});

/** An update, and a restore of a recovery archive made just before. Each returns what it did to the unit and the containers. */
const REPLACEMENTS = {
  update: (f: Fixture, env: Record<string, string>) => {
    const result = action(f, ["update", "--domain", domain, "--tag", "1.1.0"], env);
    return { ...result, done: transitions(result.calls) };
  },
  restore: (f: Fixture, env: Record<string, string>) => {
    const before = action(f, ["backup", "--domain", domain]);
    expect(before.reply, before.stderr).toMatchObject({ ok: true });
    const result = action(f, ["recreate", "--domain", domain, "--from-backup"], env);
    return { ...result, done: transitions(result.calls.slice(before.calls.length)) };
  },
};

for (const [what, replace] of Object.entries(REPLACEMENTS)) {
  test(`${what}: a unit that cannot be stopped leaves the container as it is`, () => {
    for (const policy of ["no", "unless-stopped"]) withFixture((f) => {
      enabled(f, "running", policy);
      const result = replace(f, { FAIL_SYSTEMCTL: "stop" });
      expect(result.reply.ok).toBe(false);
      expect(result.reply.error).toContain("systemd says no");
      expect(result.done, policy).toEqual(["unit stop"]);
      expect(result.containers).toEqual({ [site]: "running" });
      expect(supervised(f)).toBe(true);
    });
  });

  test(`${what}: a container that cannot be stopped is given back to its unit, not started`, () => {
    for (const policy of ["no", "unless-stopped"]) withFixture((f) => {
      enabled(f, "running", policy);
      const result = replace(f, { FAIL_STOP: "1" });
      expect(result.reply.ok).toBe(false);
      expect(result.done, policy).toEqual(["unit stop", ...policy === "no" ? [] : ["update --restart no site"], "stop site", "unit enable"]);
      expect(result.containers).toEqual({ [site]: "running" });
    });
  });

  test(`${what}: a new server that cannot be stopped leaves the container stopped and the unit disabled`, () => withFixture((f) => {
    enabled(f, "running");
    const result = replace(f, { FAIL_RUN: "1", FAIL_SECOND_STOP: "1" });
    expect(result.reply.ok).toBe(false);
    expect(result.reply.error).toContain("could not be stopped: ");
    expect(result.done).toEqual(["unit stop", "stop site", "unit reenable", "unit start", "unit disable"]);
    expect(result.containers).toEqual({ [site]: "exited" });
    expect(supervised(f)).toBe(false);
  }));

  test(`${what}: a container Docker does not remove stays stopped, and repair removes it`, () => withFixture((f) => {
    enabled(f, "running");
    const result = replace(f, { FAIL_RM: "1" });
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(result.containers).toEqual({ [site]: "exited" });
    expect(supervised(f)).toBe(true);
    const dropped = runIn(f, "console.log(String(instatic.dropLeftContainers(options)), String(instatic.superviseInstances(options)));");
    expect(dropped.stdout, dropped.stderr).toBe("1 0");
    expect(dropped.containers).toEqual({});
  }));
}

test("deleting a site takes its unit out first, and leaves it when the container stays", () => {
  withFixture((f) => {
    enabled(f, "running");
    const result = action(f, ["delete", "--domain", domain, "--confirm", domain]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(transitions(result.calls)).toEqual(["unit disable", "rm -f site"]);
    expect(supervised(f)).toBe(false);
  });
});

test("a site systemd cannot supervise is still started, and says so", () => withFixture((f) => {
  const result = action(f, ["start", "--domain", domain], { FAIL_SYSTEMCTL: "enable" });
  expect(result.reply).toMatchObject({ ok: true });
  expect(result.stderr).toContain("will not start again after a crash or a reboot yet");
  expect(result.stderr).toContain("systemd says no");
}));

test("repair moves a container Docker restarts under a unit without stopping it, and leaves a stopped one stopped", () => {
  for (const [state, wanted] of [["running", true], ["restarting", true], ["exited", false]] as const) withFixture((f) => {
    const commands = installCommands(f);
    contain(f, commands, state, "unless-stopped");
    const result = repair(f);
    expect(result.stdout, result.stderr).toBe("1");
    expect(transitions(result.calls)).toEqual([
      "update --restart no site",
      // Docker has already set the time of its next start.
      ...(state === "restarting" ? ["stop site"] : []),
      ...(wanted ? ["unit enable"] : []),
    ]);
    expect(supervised(f)).toBe(wanted);
    const before = result.calls.length;
    const again = repair(f);
    expect(again.stdout).toBe("0");
    if (state !== "restarting") expect(again.calls.slice(before).map((call) => call.slice(0, 2).join(" "))).toEqual(["docker inspect", ...(wanted ? ["systemctl is-active"] : [])]);
  });
});

// What an operation killed between stopping the unit and giving it back leaves.
test("repair starts the enabled unit of a running container again, unless an operation stopped it for now", () => withFixture((f) => {
  enabled(f, "running");
  writeFileSync(join(f.paths.systemdDir, "stopped"), "");
  const held = acquireFileLockSync(join(f.paths.lockDir, `${domain}.lock`), 1, "held");
  try {
    expect(transitions(repair(f).calls)).toEqual([]);
  } finally { held.release(); }
  const result = repair(f);
  expect(result.stdout, result.stderr).toBe("0");
  expect(transitions(result.calls)).toEqual(["unit enable"]);
  expect(transitions(repair(f).calls)).toEqual(["unit enable"]);
  expect(result.containers).toEqual({ [site]: "running" });
}));

test("repair leaves a site another operation holds, and does nothing without instances", () => {
  withFixture((f) => {
    installCommands(f);
    const held = acquireFileLockSync(join(f.paths.lockDir, `${domain}.lock`), 1, "held");
    try {
      const result = repair(f);
      expect(result.stdout).toBe("0");
      expect(transitions(result.calls)).toEqual([]);
    } finally { held.release(); }
  });
  withFixture((f) => {
    rmSync(f.state, { recursive: true });
    expect(repair(f).calls).toEqual([]);
    expect(existsSync(f.paths.systemdDir)).toBe(false);
  });
});

test("a site its unit is starting again is not shown as stopped", () => withFixture((f) => {
  enabled(f, "exited");
  const shown = () => [action(f, ["status", "--domain", domain]).reply.data.state, action(f, ["list"]).reply.data.instances[0].state];
  expect(shown()).toEqual(["restarting", "restarting"]);
  rmSync(join(f.paths.systemdDir, "multi-user.target.wants", unit));
  expect(shown()).toEqual(["exited", "exited"]);
}));

test("withdrawing the supervisor takes out every unit and names the sites, or says why it cannot and stays", () => withFixture((f) => {
  const { bin } = installCommands(f);
  const dir = f.paths.systemdDir;
  const wants = join(dir, "multi-user.target.wants");
  const path = process.env.PATH;
  Object.assign(process.env, { TEST_CALLS: join(f.root, "calls.jsonl"), TEST_SYSTEMD: dir, PATH: `${bin}:${path}` });
  try {
    expect(withdrawSupervisor(dir)).toEqual([]);
    superviseInstance("a.example.com", dir);
    // One that left Docker needs nothing of clp-addons to run, so its unit stays.
    writeFileSync(join(dir, "clp-instatic@own.example.com.service"), "");
    symlinkSync("../clp-instatic@own.example.com.service", join(wants, "clp-instatic@own.example.com.service"));
    superviseInstance("b-c.example.com", dir);
    process.env.FAIL_SYSTEMCTL = "disable";
    expect(() => withdrawSupervisor(dir)).toThrow("systemd says no");
    delete process.env.FAIL_SYSTEMCTL;
    expect(readdirSync(dir).sort()).toEqual(["active.json", "clp-instatic@.service", "clp-instatic@own.example.com.service", "multi-user.target.wants"]);
    expect(withdrawSupervisor(dir).sort()).toEqual(["a.example.com", "b-c.example.com"]);
    expect(readdirSync(dir).sort()).toEqual(["active.json", "clp-instatic@own.example.com.service", "multi-user.target.wants"]);
    expect(readdirSync(wants)).toEqual(["clp-instatic@own.example.com.service"]);

    // No site is enabled, and then a directory that cannot be read, which is not the same.
    rmSync(wants, { recursive: true });
    writeFileSync(join(dir, "clp-instatic@.service"), SUPERVISOR_UNIT);
    expect(withdrawSupervisor(dir)).toEqual([]);
    writeFileSync(join(dir, "clp-instatic@.service"), SUPERVISOR_UNIT);
    writeFileSync(wants, "");
    expect(() => withdrawSupervisor(dir)).toThrow("ENOTDIR");
    expect(existsSync(join(dir, "clp-instatic@.service"))).toBe(true);
  } finally {
    process.env.PATH = path;
    delete process.env.TEST_CALLS;
    delete process.env.TEST_SYSTEMD;
    delete process.env.FAIL_SYSTEMCTL;
  }
}));

test("the sites an operation works on are known from their locks, one still being created from its job", () => withFixture((f) => {
  const busy = () => busySites(f.paths.dataBaseDir, f.paths.lockDir);
  const job = join(f.paths.dataBaseDir, "jobs", "20261223T120000Z-abcdef");
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, "domain"), "new.example.com\n");
  expect(busy()).toEqual([]);
  const held = [domain, "new.example.com", "other-addon.example.com"].map((name) => acquireFileLockSync(join(f.paths.lockDir, `${name}.lock`), 1, "held"));
  try {
    expect(busy()).toEqual([domain, "new.example.com"]);
  } finally { for (const lock of held) lock.release(); }
  expect(busy()).toEqual([]);
  expect(busySites(join(f.root, "missing"), f.paths.lockDir)).toEqual([]);
}));
