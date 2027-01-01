// A site as its own systemd unit: what the unit allows it, how it gets there
// from Docker, and what an operation that fails goes back to.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { siteEnvironment } from "../addons/instatic/systemd";
import { dataElsewhere } from "../addons/instatic/app/container";
import { FIRST_SERVER_TAG } from "../addons/instatic/app/tags";
import { acquireFileLockSync } from "../lib/file-lock";
import { action, domain, fixture, installCommands, key, listens, ownUnit, place, rows, runIn, serve, supervised, transitions } from "./instatic-site";

type Fixture = ReturnType<typeof fixture>;
const site = `instatic-${domain}`;
const recorded = (f: Fixture) => JSON.parse(readFileSync(f.meta, "utf8"));
const jobs = (f: Fixture) => existsSync(f.paths.jobsDir) ? readdirSync(f.paths.jobsDir).sort().map((id) => ({
  id, get: (field: string) => { const file = join(f.paths.jobsDir, id, field); return existsSync(file) ? readFileSync(file, "utf8").trim() : ""; },
})) : [];

function withFixture(body: (f: Fixture) => void): void {
  const f = fixture();
  f.db.close();
  try { body(f); } finally { f.cleanup(); }
}

/** A site in Docker at `tag`. */
function contained(f: Fixture, tag: string): void {
  installCommands(f);
  writeFileSync(f.meta, JSON.stringify({ ...recorded(f), tag }));
}

/** Has the site's container be another than its record says. */
function remake(f: Fixture, changed: Record<string, string>): void {
  const file = join(f.root, "containers.json.details");
  const details = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...details, [site]: { ...details[site], ...changed } }));
}

const queueMoves = (f: Fixture) => runIn(f, "console.log(String(instatic.queueMoves(options)));").stdout;

test("the unit runs Instatic as the site user, who can change only the site's data and uploads", () => withFixture((f) => {
  serve(f);
  const lines = ownUnit(f)!.split("\n");
  for (const line of [
    "User=site-user", `ExecStart=${f.paths.releaseDir}/1.1.0/instatic-server`, "Restart=always", "StartLimitIntervalSec=0",
    "ProtectSystem=strict", "ProtectHome=tmpfs", `BindReadOnlyPaths=${f.paths.homeDir}/site-user`,
    `ReadWritePaths=${f.storage.dataDir} ${f.storage.uploadsDir}`, "NoNewPrivileges=yes", "CapabilityBoundingSet=", "WantedBy=multi-user.target",
  ]) expect(lines).toContain(line);
  // Root reads the environment, so it is not where the site user could put another in its place.
  const file = join(f.state, "service.env");
  expect(lines).toContain(`EnvironmentFile=${file}`);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const environment = readFileSync(file, "utf8").split("\n");
  for (const line of ["HOST=127.0.0.1", "PORT=39000", key.trim(), `DATABASE_URL=sqlite:${f.dbFile}`, "MAIL_ALLOW_PRIVATE_HOSTS=1"]) expect(environment).toContain(line);
  expect(readFileSync(join(f.paths.dataBaseDir, "hosts"), "utf8")).toContain("127.0.0.25 smtp-relay\n");
}));

test("the site user can pass the directories above its data, which stay root's", () => withFixture((f) => {
  serve(f);
  const result = action(f, ["restart", "--domain", domain]);
  const passed = result.calls.filter((call) => call[0] === "chown" && call[1] === "-h");
  expect(passed.map((call) => call[2])).toEqual(["root:1500", "root:1500"]);
  for (const path of [join(f.storage.dataDir, ".."), join(f.storage.dataDir, "..", "..")]) expect(statSync(path).mode & 0o777).toBe(0o750);
}));

test("a server that ends at every start is given up on at once, for what ran before to serve", () => withFixture((f) => {
  serve(f);
  const result = action(f, ["update", "--domain", domain, "--tag", "1.2.0"], { HTTP_CODE: "000", UNIT_RESTARTS: "3" });
  expect(result.reply).toMatchObject({ ok: false, error: expect.stringContaining("health check failed") });
  expect(result.calls.filter((call) => call[0] === "curl")).toHaveLength(1);
}));

test("a site without a published home page is up when it answers 404 there", () => withFixture((f) => {
  serve(f);
  expect(action(f, ["update", "--domain", domain, "--tag", "1.2.0"], { HTTP_CODE: "404" }).reply).toMatchObject({ ok: true, data: { newTag: "1.2.0" } });
}));

test("a key that would be more than a value to systemd is refused", () => withFixture((f) => {
  for (const bad of ["a b", 'a"b', "a'b", "a\\b", "ключ"]) {
    expect(() => siteEnvironment(domain, { port: 39000, tag: "1.1.0" }, bad, f.storage, f.paths)).toThrow("characters no key has");
  }
}));

test("an update keeps the site's data, and one that does not serve goes back to the version it was", () => {
  withFixture((f) => {
    serve(f);
    const result = action(f, ["update", "--domain", domain, "--tag", "1.2.0"]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true, data: { previousTag: "1.1.0", newTag: "1.2.0", status: "running" } });
    expect(recorded(f).tag).toBe("1.2.0");
    expect(ownUnit(f)).toContain("/1.2.0/instatic-server\n");
    expect(result.calls.some((call) => call[0] === "docker")).toBe(false);
  });
  for (const env of [{ FAIL_RUN: "1", FAIL_RUN_UPLOADS: "1" }, { FAIL_RUN: "1", WRITE_AT_STOP: "late media" }] as Record<string, string>[]) withFixture((f) => {
    serve(f);
    const result = action(f, ["update", "--domain", domain, "--tag", "1.2.0"], env);
    expect(result.reply).toMatchObject({ ok: false, data: { failedTag: "1.2.0", restoredTag: "1.1.0", logs: "what the server said" } });
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect(readdirSync(f.storage.uploadsDir)).toEqual([env.WRITE_AT_STOP ? "late.txt" : "photo.txt"]);
    expect(recorded(f).tag).toBe("1.1.0");
    expect(ownUnit(f)).toContain("/1.1.0/instatic-server\n");
    expect(supervised(f)).toBe(true);
    expect(action(f, ["status", "--domain", domain]).reply.data.state).toBe("running");
  });
});

test("a site stopped on purpose stays stopped through an update, also one that fails", () => {
  for (const env of [{}, { FAIL_RUN: "1" }] as Record<string, string>[]) withFixture((f) => {
    serve(f, "1.1.0", "stopped");
    const result = action(f, ["update", "--domain", domain, "--tag", "1.2.0"], env);
    expect(result.reply.ok).toBe(!env.FAIL_RUN);
    expect(recorded(f).tag).toBe(env.FAIL_RUN ? "1.1.0" : "1.2.0");
    expect(ownUnit(f)).toContain(`/${recorded(f).tag}/instatic-server\n`);
    expect(supervised(f)).toBe(false);
    expect(action(f, ["status", "--domain", domain]).reply.data.state).toBe("exited");
  });
});

test("a site is not started while something else has its port", () => withFixture((f) => {
  serve(f, "1.1.0", "stopped");
  const result = action(f, ["start", "--domain", domain], { PORT_TAKEN: "1" });
  expect(result.reply).toMatchObject({ ok: false, error: `${domain} could not be started: something else is listening on port 39000` });
  expect(transitions(result.calls)).not.toContain("unit start");
}), 20_000);

test("an answer on the port does not count while the site's own server is down", () => withFixture((f) => {
  serve(f);
  const result = action(f, ["update", "--domain", domain, "--tag", "1.2.0"], { UNIT_STATE: "activating" });
  expect(result.reply.ok).toBe(false);
  expect(result.stderr).toContain("answers, but not from example.com");
}));

test("an answer from another account's server on the site's port does not count", () => withFixture((f) => {
  serve(f);
  listens(f.paths.procDir, 1501);
  const result = action(f, ["update", "--domain", domain, "--tag", "1.2.0"], { UNIT_RESTARTS: "3" });
  expect(result.reply.ok).toBe(false);
  expect(result.stderr).toContain("answers, but not from example.com");
  expect(recorded(f).tag).toBe("1.1.0");
}));

test("a link in place of uploads is refused before the server starts, and gives root nothing to change", () => withFixture((f) => {
  serve(f);
  const victim = place(f, "victim");
  const mode = statSync(victim).mode;
  const result = action(f, ["update", "--domain", domain, "--tag", "1.2.0"], { SWAP_UPLOADS: "stop:link", VICTIM_DIR: victim });
  expect(result.reply.ok).toBe(false);
  expect(result.reply.error).toContain("refusing symlinked storage path");
  expect(statSync(victim).mode).toBe(mode);
  expect(lstatSync(f.storage.uploadsDir).isSymbolicLink()).toBe(true);
}));

test("start, stop, restart, the state and the log are the unit's, and none of them asks Docker", () => withFixture((f) => {
  serve(f);
  let seen = 0;
  const run = (...argv: string[]) => {
    const result = action(f, [...argv, "--domain", domain]);
    const done = transitions(result.calls.slice(seen));
    seen = result.calls.length;
    return { data: result.reply.data, done };
  };
  expect(run("stop").done).toEqual(["unit disable"]);
  expect(run("status").data.state).toBe("exited");
  expect(run("start").done).toEqual(["unit stop", "unit start", "unit enable"]);
  expect(run("restart").done).toEqual(["unit stop", "unit start", "unit enable"]);
  expect(run("logs").data.logs).toBe("what the server said");
  const list = action(f, ["list"]);
  expect(list.reply.data.instances).toEqual([expect.objectContaining({ domain, state: "running", mail: true, docker: false, tag: "1.1.0" })]);
  expect(action(f, ["list"], { UNIT_STATE: "activating" }).reply.data.instances[0].state).toBe("restarting");
  expect(list.calls.some((call) => call[0] === "docker")).toBe(false);
}));

test("deleting a site takes its unit, environment and cache with it", () => withFixture((f) => {
  serve(f);
  mkdirSync(join(f.paths.cacheDir, domain), { recursive: true });
  const result = action(f, ["delete", "--domain", domain, "--confirm", domain]);
  expect(result.reply, result.stderr).toMatchObject({ ok: true });
  expect(ownUnit(f)).toBeNull();
  expect(supervised(f)).toBe(false);
  expect(existsSync(f.state)).toBe(false);
  expect(existsSync(join(f.paths.cacheDir, domain))).toBe(false);
}));

test("repair queues the move of a site in Docker, and the job takes it out at its own version", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(queueMoves(f)).toBe("1");
  // One already waiting is not queued twice.
  expect(queueMoves(f)).toBe("0");
  const [job] = jobs(f);
  expect([job!.get("kind"), job!.get("domain"), job!.get("tag")]).toEqual(["move", domain, "1.1.0"]);
  const result = action(f, ["run", "--job", job!.id]);
  expect(result.reply, result.stderr).toMatchObject({ ok: true, data: { domain, tag: "1.1.0", status: "running" } });
  expect(job!.get("state")).toBe("done");
  expect(recorded(f)).toMatchObject({ runtime: "systemd", tag: "1.1.0" });
  expect(result.containers).toEqual({});
  expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
  // The same version runs on the same data, so nothing is copied for a way back.
  expect(existsSync(join(f.state, "snapshots"))).toBe(false);
  expect(queueMoves(f)).toBe("0");
}));

test("a move that does not serve gives the site back to its container, and is not tried again while its job is kept", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
  expect(queueMoves(f)).toBe("1");
  const [job] = jobs(f);
  const result = action(f, ["run", "--job", job!.id], { FAIL_RUN: "1" });
  expect(result.reply.ok).toBe(false);
  expect(job!.get("state")).toBe("failed");
  expect(result.containers).toEqual({ [site]: "running" });
  expect(supervised(f)).toBe(true);
  expect(ownUnit(f)).toBeNull();
  expect(recorded(f).runtime).toBeUndefined();
  expect(queueMoves(f)).toBe("0");
}));

test("a move whose download fails leaves the container running and is tried again a day later", () => withFixture((f) => {
  contained(f, "1.2.3");
  expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
  expect(queueMoves(f)).toBe("1");
  const [job] = jobs(f);
  const seen = action(f, ["status", "--domain", domain]).calls.length;
  const result = action(f, ["run", "--job", job!.id]);
  expect(result.reply.ok).toBe(false);
  expect(transitions(result.calls.slice(seen))).toEqual([]);
  expect(result.containers).toEqual({ [site]: "running" });
  expect(queueMoves(f)).toBe("0");
  const state = join(f.paths.jobsDir, job!.id, "state");
  const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(state, yesterday, yesterday);
  expect(queueMoves(f)).toBe("1");
}));

test("a move a reboot ended before its turn is queued again, and one another command made first does nothing", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(queueMoves(f)).toBe("1");
  writeFileSync(join(f.paths.jobsDir, jobs(f)[0]!.id, "state"), "failed");
  expect(queueMoves(f)).toBe("1");
  const waiting = jobs(f).find((job) => job.get("state") === "queued")!;
  // What a job waiting for the site's lock does not see.
  writeFileSync(f.meta, JSON.stringify({ ...recorded(f), runtime: "systemd" }));
  const seen = action(f, ["status", "--domain", domain]).calls.length;
  const result = action(f, ["run", "--job", waiting.id]);
  expect(result.reply, result.stderr).toMatchObject({ ok: true });
  expect([waiting.get("state"), transitions(result.calls.slice(seen))]).toEqual(["done", []]);
}));

test("a move refused before the site was touched is tried again a day later, in place of its failed record", () => {
  for (const legacy of [false, true]) {
    const f = fixture(legacy);
    f.db.close();
    try {
      contained(f, "1.1.0");
      expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
      expect(queueMoves(f)).toBe("1");
      const seen = action(f, ["status", "--domain", domain]).calls.length;
      const [job] = jobs(f);
      // Docker does not answer, or older storage has no room to be copied.
      const result = action(f, ["run", "--job", job!.id], legacy ? { DISK_FREE: "1000" } : { DOCKER_DOWN: "1" });
      expect([result.reply.ok, job!.get("state"), transitions(result.calls.slice(seen))]).toEqual([false, "failed", []]);
      expect(queueMoves(f)).toBe("0");
      const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
      utimesSync(join(f.paths.jobsDir, job!.id, "state"), yesterday, yesterday);
      expect(queueMoves(f)).toBe("1");
      expect(jobs(f).map((entry) => entry.get("state"))).toEqual(["queued"]);
    } finally { f.cleanup(); }
  }
});

test("a move systemd refuses to start waits a day too, and none is queued while Docker does not answer", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(runIn(f, "console.log(String(instatic.queueMoves(options)));", { DOCKER_DOWN: "1" }).stdout).toBe("0");
  expect(jobs(f)).toEqual([]);
  expect(runIn(f, "console.log(String(instatic.queueMoves(options)));", { FAIL_SYSTEMD_RUN: "1" }).stdout).toBe("0");
  expect(queueMoves(f)).toBe("0");
  expect(jobs(f).map((job) => job.get("state"))).toEqual(["failed"]);
}));

test("a container with another image or other directories than its record stays in Docker, and the list says so", () => {
  for (const [changed, change] of [[{}, null], [{ image: "ghcr.io/corebunch/instatic:1.2.0" }, "version"], [{ data: "/srv/custom-data" }, "data"], [{ uploads: "/srv/media" }, "data"], [{ "data/instatic.db": "/srv/current.db" }, "data"]] as const) withFixture((f) => {
    contained(f, "1.1.0");
    remake(f, changed);
    expect(action(f, ["list"]).reply.data.instances[0].containerChange).toBe(change);
    expect(queueMoves(f)).toBe(change ? "0" : "1");
  });
});

test("repair sets up mail that failed in the move, and leaves the site running and one with mail alone", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(queueMoves(f)).toBe("1");
  const moved = action(f, ["run", "--job", jobs(f)[0]!.id], { FAIL_MAIL: "1" });
  expect(moved.reply.ok).toBe(true);
  expect(recorded(f).mailPort).toBeUndefined();
  let seen = moved.calls.length;
  const retry = (env: Record<string, string> = {}) => {
    const { calls } = runIn(f, "instatic.retryMail(options);", env);
    const made = calls.slice(seen);
    seen = calls.length;
    return [made.filter((call) => call[0] === "runuser").length, transitions(made)];
  };
  expect(retry({ FAIL_MAIL: "1" })).toEqual([1, []]);
  expect(retry()).toEqual([1, []]);
  expect(recorded(f)).toMatchObject({ mailPort: 525, mailConnected: true });
  expect(retry()).toEqual([0, []]);
}));

const moved = (f: Fixture) => runIn(f, "const { movedSites } = await import('./addons/instatic/instance.ts'); console.log(movedSites(options.paths).join());").stdout;

test("a move under way is seen from its start, and one left of a replaced release does nothing", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(queueMoves(f)).toBe("1");
  const run = ["run", "--job", jobs(f)[0]!.id];
  mkdirSync(join(f.paths.procDir, "self"));
  const exe = join(f.paths.procDir, "self", "exe");
  symlinkSync("/usr/local/bin/clp-addons (deleted)", exe);
  expect(action(f, run).reply).toMatchObject({ ok: false, error: expect.stringContaining("clp-addons was replaced") });
  expect(recorded(f).runtime).toBeUndefined();
  // Its page says so, and the installed release queues it again.
  expect([jobs(f)[0]!.get("state"), jobs(f)[0]!.get("error")]).toEqual(["failed", expect.stringContaining("clp-addons was replaced")]);
  // Nor does a repair that is left of it queue one, which a release before 2.6 would take for a creation.
  expect(queueMoves(f)).toBe("0");
  rmSync(exe);
  expect(queueMoves(f)).toBe("1");
  run[2] = jobs(f)[0]!.id;
  // As soon as it asks for the site's owner, before it downloads or copies anything.
  const result = runIn(f, `
    const { holdSites } = await import('./addons/instatic/instance.ts');
    const { spawnSync } = Bun; let held;
    Bun.spawnSync = (...args) => { held ??= holdSites(options.paths) === null; return spawnSync(...args); };
    await instatic.runInstaticAction(${JSON.stringify(run)}, options);
    const after = holdSites(options.paths); console.error('HELD ' + held + ' ' + (after !== null));`);
  expect(result.stderr).toContain("HELD true true");
  expect(moved(f)).toBe(domain);
}));

test("a container changed after its move was queued is left running", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
  expect(queueMoves(f)).toBe("1");
  remake(f, { image: "ghcr.io/corebunch/instatic:1.2.0" });
  const seen = action(f, ["status", "--domain", domain]).calls.length;
  const result = action(f, ["run", "--job", jobs(f)[0]!.id]);
  expect(result.reply).toMatchObject({ ok: false, error: expect.stringContaining("its container is not as recorded") });
  expect([transitions(result.calls.slice(seen)), result.containers, jobs(f)[0]!.get("untouched")]).toEqual([[], { [site]: "running" }, "yes"]);
}));

test("a recreate takes a snapshot first when the container is not as recorded", () => {
  for (const changed of [false, true]) withFixture((f) => {
    contained(f, "1.1.0");
    if (changed) remake(f, { image: "ghcr.io/corebunch/instatic:1.2.0" });
    const result = action(f, ["recreate", "--domain", domain]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    const snapshots = join(f.state, "snapshots");
    expect(existsSync(snapshots) ? readdirSync(snapshots) : []).toEqual(changed ? [expect.stringMatching(/^pre-recreate-1\.1\.0-/)] : []);
    if (changed) expect(rows(join(snapshots, readdirSync(snapshots)[0]!, "data", "instatic.db"))).toEqual(["committed in WAL"]);
  });
});

test("a failed recreate or update starts the same container again when it runs another version than recorded", () => {
  for (const argv of [["recreate", "--domain", domain], UPDATE]) withFixture((f) => {
    contained(f, "1.1.0");
    remake(f, { image: "ghcr.io/corebunch/instatic:1.2.0" });
    const result = action(f, argv, { FAIL_RUN: "1" });
    expect(result.reply).toMatchObject({ ok: false, error: expect.stringContaining("previous instance preserved") });
    const done = transitions(result.calls);
    expect(done).not.toContain("create");
    expect(done).not.toContain("rm site");
    // The new version is stopped for good before the container starts on the same data.
    expect(done.lastIndexOf("unit disable")).toBeLessThan(done.lastIndexOf("start site"));
    expect([result.containers, ownUnit(f), recorded(f).runtime, supervised(f)]).toEqual([{ [site]: "running" }, null, undefined, true]);
  });
});

test("a container with its data elsewhere is never replaced or deleted, and what refuses says how to go on", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(action(f, ["backup", "--domain", domain]).reply.ok).toBe(true);
  expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
  remake(f, { data: place(f, "custom-data") });
  let seen = action(f, ["status", "--domain", domain]).calls.length;
  const as = () => [running(f), supervised(f), ownUnit(f), left(f), jobs(f)];
  for (const argv of [["recreate", "--domain", domain], ["recreate", "--domain", domain, "--from-backup"], UPDATE, [...UPDATE, "--async"], ["delete", "--domain", domain, "--confirm", domain]]) {
    const result = action(f, argv);
    expect(result.reply, argv.join(" ")).toMatchObject({ ok: false, error: dataElsewhere(domain) });
    expect(transitions(result.calls.slice(seen))).toEqual([]);
    expect(as()).toEqual(["running", true, null, [], []]);
    seen = action(f, ["status", "--domain", domain]).calls.length;
  }
  // What the message asks for.
  writeFileSync(join(f.root, "containers.json"), "{}");
  expect(action(f, ["recreate", "--domain", domain]).reply.ok).toBe(true);
  expect([running(f), recorded(f).runtime, rows(f.dbFile)]).toEqual(["running", "systemd", ["committed in WAL"]]);
}));

test("a container given other directories while an update prepared is not stopped", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
  const seen = action(f, ["status", "--domain", domain]).calls.length;
  const file = join(f.root, "containers.json.details");
  const details = JSON.parse(readFileSync(file, "utf8"));
  details[site].data = place(f, "custom-data");
  const result = runIn(f, `
    const { writeFileSync } = await import('node:fs');
    const { spawnSync } = Bun;
    Bun.spawnSync = (...args) => { if (JSON.stringify(args[0]).includes('"stop"')) writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify(details))}); return spawnSync(...args); };
    await instatic.runInstaticAction(${JSON.stringify(UPDATE)}, options);`);
  expect(JSON.parse(result.stdout).error).toContain(dataElsewhere(domain));
  expect(transitions(result.calls.slice(seen))).toEqual(["unit stop", "unit enable"]);
  expect([running(f), supervised(f), left(f)]).toEqual(["running", true, []]);
}));

test("a container that is gone when a killed recreate is undone is named, not taken for back", () => withFixture((f) => {
  contained(f, "1.1.0");
  interrupted(f, ["recreate", "--domain", domain], "after:docker stop");
  writeFileSync(join(f.root, "containers.json"), "{}");
  expect(repair(f).stderr).toContain(`Docker does not show ${site}; if it is gone, recreate the site`);
  expect([supervised(f), ownUnit(f)]).toEqual([false, null]);
}));

test("during an update of clp-addons a job and a change wait without the site's lock, and what only queues a job does not wait", () => {
  const held = (f: Fixture, argv: string[]) => {
    const lock = acquireFileLockSync(join(f.paths.lockDir, "operation.lock"), 1, "held", { note: "update\n" });
    try {
      const { stdout, stderr } = runIn(f, `
        const { isFileLockHeldSync } = await import('./lib/file-lock.ts');
        const began = Date.now(); let clock = began, siteLock = false;
        Date.now = () => clock;
        Bun.sleep = async (ms) => { clock += ms; siteLock ||= isFileLockHeldSync(options.paths.lockDir + '/${domain}.lock'); };
        await instatic.runInstaticAction(${JSON.stringify(argv)}, options);
        console.error('WAITED ' + JSON.stringify([Math.round((clock - began) / 1000), siteLock]));`);
      const reply = JSON.parse(stdout);
      return [...JSON.parse(stderr.split("WAITED ")[1]!), reply.ok ? "" : reply.error.split(";")[0]];
    } finally { lock.release(); }
  };
  const refused = "clp-addons is being updated";
  // A minute is what the panel gives a start, and five a recreate.
  for (const verb of ["start", "stop", "restart", "recreate"]) withFixture((f) => {
    serve(f);
    expect(held(f, [verb, "--domain", domain]), verb).toEqual([20, false, refused]);
  });
  for (const argv of [[...UPDATE, "--async"], ["snapshot", "--domain", domain, "--async"], ["delete", "--domain", domain, "--confirm", domain, "--async"]]) withFixture((f) => {
    serve(f);
    expect(held(f, argv), argv[0]).toEqual([0, false, ""]);
    expect(held(f, ["run", "--job", jobs(f)[0]!.id])).toEqual([300, false, refused]);
    expect(jobs(f)[0]!.get("state")).toBe("failed");
  });
});

test("repair adds no mail setup to a restored site, whose backup had what it had", () => withFixture((f) => {
  serve(f);
  expect(action(f, ["backup", "--domain", domain]).reply.ok).toBe(true);
  expect(action(f, ["recreate", "--domain", domain, "--from-backup"], { FAIL_MAIL: "1" }).reply.ok).toBe(true);
  expect(recorded(f).mailPort).toBeUndefined();
  const setup = runIn(f, "instatic.retryMail(options);").calls.filter((call) => call[0] === "runuser").at(-1)!;
  // It still changes a connector's port, without a sender to add one for.
  expect(setup.at(-1)).toBe(f.dbFile);
  expect(recorded(f).mailPort).toBe(525);
}));

test("repair sets up mail that failed after an update, also when the version before it had none", () => withFixture((f) => {
  serve(f);
  writeFileSync(f.meta, JSON.stringify({ ...recorded(f), mailPort: 525, mailConnected: undefined }));
  expect(action(f, ["update", "--domain", domain, "--tag", "1.2.0"], { FAIL_MAIL: "1" }).reply.ok).toBe(true);
  expect(recorded(f).mailPort).toBeUndefined();
  runIn(f, "instatic.retryMail(options);");
  expect(recorded(f)).toMatchObject({ mailPort: 525, mailConnected: true });
}));

test("a version without a server of its own stays in Docker until it is updated or recreated", () => withFixture((f) => {
  contained(f, "0.0.18");
  expect(queueMoves(f)).toBe("0");
  expect(action(f, ["list"]).reply.data.instances[0].docker).toBe(true);
  expect(action(f, ["update", "--domain", domain, "--tag", "0.0.19"]).reply.error).toContain(`choose ${FIRST_SERVER_TAG} or later`);
  const result = action(f, ["recreate", "--domain", domain]);
  expect(result.reply, result.stderr).toMatchObject({ ok: true, data: { previousTag: "0.0.18", newTag: FIRST_SERVER_TAG } });
  // Another version may change the data, so there is a way back.
  expect(readdirSync(join(f.state, "snapshots"))).toEqual([expect.stringMatching(/^pre-update-0\.0\.18-/)]);
}));

test("nothing moves while Docker does not answer, as its container could still be serving", () => withFixture((f) => {
  contained(f, "1.1.0");
  const result = action(f, ["recreate", "--domain", domain], { DOCKER_DOWN: "1" });
  expect(result.reply.ok).toBe(false);
  expect(ownUnit(f)).toBeNull();
}));

const repair = (f: Fixture, env: Record<string, string> = {}) => runIn(f, "console.log(String(await instatic.settleSites(options)));", env);
const running = (f: Fixture) => action(f, ["status", "--domain", domain]).reply.data.state;
const left = (f: Fixture) => readdirSync(f.state).filter((name) => name === "change.json" || name.startsWith(".restore-"));
/** Runs `argv` in a process killed at `point`. */
function interrupted(f: Fixture, argv: string[], point: string, env: Record<string, string> = {}): void {
  const result = runIn(f, `await instatic.runInstaticAction(${JSON.stringify(argv)}, options);`, { ...env, KILL_JOB: point });
  expect(result.code).toBeNull();
  expect(existsSync(join(f.state, "change.json"))).toBe(true);
}
const write = (f: Fixture, body: string) => { const db = new Database(f.dbFile); db.run("INSERT INTO content VALUES (?)", [body]); db.close(); };
const UPDATE = ["update", "--domain", domain, "--tag", "1.2.0"];

for (const from of ["Docker", "its own unit"]) {
  const begin = (f: Fixture) => {
    if (from === "Docker") { contained(f, "1.1.0"); expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true); }
    else serve(f);
  };

  test(`an update from ${from} killed in its check stays at the new version with what was written since, when that serves`, () => withFixture((f) => {
    begin(f);
    interrupted(f, UPDATE, "before:curl");
    write(f, "written since");
    // Until then nothing moves it to the version its record still has.
    if (from === "Docker") expect(queueMoves(f)).toBe("0");
    expect(repair(f).stdout).toBe("1");
    expect(recorded(f)).toMatchObject({ tag: "1.2.0", runtime: "systemd" });
    expect(rows(f.dbFile)).toEqual(["committed in WAL", "written since"]);
    expect([running(f), supervised(f), left(f)]).toEqual(["running", true, []]);
    const after = repair(f);
    expect([after.stdout, after.containers]).toEqual(["0", {}]);
  }));

  test(`an update from ${from} killed in its check goes back with its data, when the new version does not serve`, () => withFixture((f) => {
    begin(f);
    interrupted(f, UPDATE, "after:systemctl start", { FAIL_RUN: "1", FAIL_RUN_UPLOADS: "1" });
    expect(rows(f.dbFile)).toEqual(["bad migration"]);
    expect(repair(f, { HTTP_CODE: "000", UNIT_RESTARTS: "3" }).stdout).toBe("1");
    expect(recorded(f).tag).toBe("1.1.0");
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect(readFileSync(join(f.storage.uploadsDir, "photo.txt"), "utf8")).toBe("original media");
    expect([running(f), supervised(f), left(f)]).toEqual(["running", true, []]);
    if (from === "Docker") expect(ownUnit(f)).toBeNull();
    else expect(ownUnit(f)).toContain("/1.1.0/instatic-server\n");
  }));

  for (const [when, point, env] of [
    ["once the site is stopped", from === "Docker" ? "after:docker stop" : "after:systemctl stop", {}],
    ["as its rollback begins", "after:systemctl disable", { FAIL_RUN: "1" }],
  ] as [string, string, Record<string, string>][]) test(`an update from ${from} killed ${when} leaves the site as it was after repair`, () => withFixture((f) => {
    begin(f);
    interrupted(f, UPDATE, point, env);
    expect(repair(f, env.FAIL_RUN ? { HTTP_CODE: "000", UNIT_RESTARTS: "3" } : {}).stdout).toBe("1");
    expect(recorded(f).tag).toBe("1.1.0");
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect([running(f), supervised(f), left(f)]).toEqual(["running", true, []]);
  }));

  test(`an update from ${from} killed while its rollback puts the data back starts nothing until repair has done the rest`, () => withFixture((f) => {
    begin(f);
    // The first is for the new version's start, the second for the data that is back.
    const result = runIn(f, `
      const { spawnSync } = Bun; let seen = 0;
      Bun.spawnSync = (...args) => { if (JSON.stringify(args[0]).includes('"-hR"') && ++seen === 2) process.kill(process.pid, 'SIGKILL'); return spawnSync(...args); };
      await instatic.runInstaticAction(${JSON.stringify(UPDATE)}, options);`, { FAIL_RUN: "1" });
    expect(result.code).toBeNull();
    expect(JSON.parse(readFileSync(join(f.state, "change.json"), "utf8")).phase).toBe("undoing");
    expect(supervised(f)).toBe(false);
    expect(repair(f).stdout).toBe("1");
    expect(recorded(f).tag).toBe("1.1.0");
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect([running(f), supervised(f), left(f)]).toEqual(["running", true, []]);
  }));
}

/** Runs `argv` in a process killed as it saves that its change is in `phase`, or once it has. */
function killedIn(f: Fixture, argv: string[], phase: string, env: Record<string, string> = {}): void {
  const result = runIn(f, `
    const files = await import("./lib/atomic-write.ts");
    const { writeFileAtomic } = files;
    mock.module("./lib/atomic-write.ts", () => ({ ...files, writeFileAtomic: (path, body, how) => {
      writeFileAtomic(path, body, how);
      if (path.endsWith("change.json") && JSON.parse(body).phase === "${phase}") process.kill(process.pid, "SIGKILL");
    } }));
    await instatic.runInstaticAction(${JSON.stringify(argv)}, options);`, env);
  expect(result.code).toBeNull();
  expect(JSON.parse(readFileSync(join(f.state, "change.json"), "utf8")).phase).toBe(phase);
}

test("what a site is sent once a rollback has it back survives the repair of that rollback", () => withFixture((f) => {
  serve(f);
  killedIn(f, UPDATE, "restored", { FAIL_RUN: "1" });
  expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
  write(f, "written since");
  expect(repair(f).stdout).toBe("1");
  expect(rows(f.dbFile)).toEqual(["committed in WAL", "written since"]);
  expect([recorded(f).tag, running(f), supervised(f), left(f)]).toEqual(["1.1.0", "running", true, []]);
}));

test("an update killed before its version was installed is not taken for done, and loses nothing written since", () => withFixture((f) => {
  serve(f);
  killedIn(f, UPDATE, "starting");
  // A reboot starts what is installed: the version from before.
  writeFileSync(join(f.paths.systemdDir, "active.json"), JSON.stringify([`clp-instatic@${domain}.service`]));
  write(f, "written since");
  expect(repair(f).stdout).toBe("1");
  expect(recorded(f).tag).toBe("1.1.0");
  expect(ownUnit(f)).toContain("/1.1.0/instatic-server\n");
  expect(rows(f.dbFile)).toEqual(["committed in WAL", "written since"]);
  expect([running(f), left(f)]).toEqual(["running", []]);
}));

test("systemd reads the unit again before it starts, also one a killed job wrote", () => withFixture((f) => {
  serve(f);
  interrupted(f, UPDATE, "before:systemctl daemon-reload");
  const seen = action(f, ["status", "--domain", domain]).calls.length;
  expect(recorded(f).tag).toBe("1.1.0");
  const result = repair(f);
  expect(result.stdout).toBe("1");
  const calls = result.calls.slice(seen).filter((call) => call[0] === "systemctl").map((call) => call[1]);
  expect(calls.indexOf("daemon-reload")).toBeGreaterThanOrEqual(0);
  expect(calls.indexOf("daemon-reload")).toBeLessThan(calls.indexOf("start"));
  expect(recorded(f).tag).toBe("1.2.0");
}));

test("a restore onto a new server that is killed puts back what was in the site's home", () => withFixture((f) => {
  serve(f);
  expect(action(f, ["backup", "--domain", domain]).reply.ok).toBe(true);
  write(f, "newer");
  expect(action(f, ["stop", "--domain", domain]).reply.ok).toBe(true);
  rmSync(f.meta);
  interrupted(f, ["recreate", "--domain", domain, "--from-backup"], "before:systemctl start");
  repair(f, { HTTP_CODE: "000", UNIT_RESTARTS: "3" });
  expect(rows(f.dbFile)).toEqual(["committed in WAL", "newer"]);
  expect(existsSync(join(f.state, "data"))).toBe(false);
}));

test("repair enables a site that runs and would not come back after a reboot", () => withFixture((f) => {
  serve(f);
  rmSync(join(f.paths.systemdDir, "multi-user.target.wants", `clp-instatic@${domain}.service`));
  expect([repair(f).stdout, supervised(f), running(f)]).toEqual(["1", true, "running"]);
  expect(repair(f).stdout).toBe("0");
}));

test("two updates within one second each keep their own snapshot", () => withFixture((f) => {
  serve(f);
  const again = (tag: string) => `await instatic.runInstaticAction(["update", "--domain", "${domain}", "--tag", "${tag}"], options);`;
  // The clock stands still.
  const result = runIn(f, `const { setSystemTime } = await import("bun:test"); setSystemTime(new Date("2026-12-30T00:00:00Z"));
    ${again("1.2.0")} ${again("1.1.0")} ${again("1.2.0")}`);
  expect(result.stdout.split("\n").map((line) => JSON.parse(line).ok), result.stderr).toEqual([true, true, true]);
  const names = readdirSync(join(f.state, "snapshots")).sort();
  expect(names).toHaveLength(3);
  expect(names[1]).toBe(`${names[0]}-2`);
}));

test("the next command finishes an interrupted change before its own", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
  interrupted(f, ["recreate", "--domain", domain], "before:curl");
  const result = action(f, ["start", "--domain", domain]);
  expect(result.reply, result.stderr).toMatchObject({ ok: true });
  // One server on the data, not the container beside it.
  expect(result.containers).toEqual({});
  expect([recorded(f).runtime, running(f), left(f)]).toEqual(["systemd", "running", []]);
}));

test("an interrupted move of older storage starts over, and can be made again", () => {
  const f = fixture(true);
  f.db.close();
  try {
    contained(f, "1.1.0");
    expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
    interrupted(f, ["recreate", "--domain", domain], "before:systemctl daemon-reload");
    expect(repair(f, { HTTP_CODE: "000", UNIT_RESTARTS: "3" }).stdout).toBe("1");
    expect(recorded(f).storage).toBeUndefined();
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect(running(f)).toBe("running");
    const result = action(f, ["recreate", "--domain", domain]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(recorded(f)).toMatchObject({ storage: "site-home", runtime: "systemd" });
    expect(existsSync(f.dbFile)).toBe(false);
  } finally { f.cleanup(); }
});

test("a restore killed while it replaces the data gives back the data from before it", () => withFixture((f) => {
  serve(f);
  expect(action(f, ["backup", "--domain", domain]).reply.ok).toBe(true);
  write(f, "newer");
  interrupted(f, ["recreate", "--domain", domain, "--from-backup"], "before:systemctl start");
  expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
  expect(repair(f, { HTTP_CODE: "000", UNIT_RESTARTS: "3" }).stdout).toBe("1");
  expect(rows(f.dbFile)).toEqual(["committed in WAL", "newer"]);
  expect([running(f), left(f)]).toEqual(["running", []]);
}));

test("repair starts a site left stopped, not one stopped on purpose, and stops starting one CloudPanel no longer has", () => withFixture((f) => {
  serve(f);
  const state = join(f.paths.systemdDir, "active.json");
  writeFileSync(state, "[]");
  expect([repair(f).stdout, running(f)]).toEqual(["1", "running"]);
  expect(action(f, ["stop", "--domain", domain]).reply.ok).toBe(true);
  expect([repair(f).stdout, running(f)]).toEqual(["0", "exited"]);
  expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
  const panel = new Database(f.paths.panelDb);
  panel.run("DELETE FROM site");
  panel.close();
  expect([repair(f).stdout, supervised(f)]).toEqual(["1", false]);
  expect(repair(f).stdout).toBe("0");
  // A panel that cannot be read says nothing about its sites.
  rmSync(f.paths.panelDb);
  expect(repair(f).stdout).toBe("0");
}));

test("a site whose rollback failed is not moved, and starts as its container alone", () => withFixture((f) => {
  contained(f, "1.1.0");
  expect(action(f, ["start", "--domain", domain]).reply.ok).toBe(true);
  expect(action(f, UPDATE, { FAIL_RUN: "1", FAIL_SECOND_STOP: "1" }).reply.error).toMatch(/could not be stopped: .*; its container stays stopped, .* start the site in Instatic CMS/s);
  expect(ownUnit(f)).not.toBeNull();
  expect(queueMoves(f)).toBe("0");
  // An older release would start that unit beside the container.
  expect(moved(f)).toBe(domain);
  const result = action(f, ["start", "--domain", domain]);
  expect(result.reply, result.stderr).toMatchObject({ ok: true });
  expect([ownUnit(f), result.containers]).toEqual([null, { [site]: "running" }]);
  expect(moved(f)).toBe("");
}));
