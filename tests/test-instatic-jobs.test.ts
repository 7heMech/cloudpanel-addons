import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sweepUnfinishedCopies } from "../addons/instatic/action";
import { tryAcquireFileLockSync } from "../lib/file-lock";
import { action, domain, fixture } from "./instatic-site";

function withFixture(body: (f: ReturnType<typeof fixture>) => void) {
  return () => {
    const f = fixture();
    try { body(f); } finally { f.cleanup(); }
  };
}

const archives = (f: ReturnType<typeof fixture>) => {
  const dir = join(f.state, "snapshots");
  return existsSync(dir) ? readdirSync(dir) : [];
};
const jobOf = (f: ReturnType<typeof fixture>, id: string) => action(f, ["job", "--job", id]).reply.data.job;

test("a snapshot from the web only queues a job, whose runner makes it and records where it is", withFixture((f) => {
  const queued = action(f, ["snapshot", "--domain", domain, "--async"]);
  expect(queued.reply, queued.stderr).toMatchObject({ ok: true, data: { domain, status: "queued" } });
  const id = queued.reply.data.job as string;
  expect(queued.calls.filter((call) => call[0] === "systemd-run")).toHaveLength(1);
  expect(archives(f)).toEqual([]);
  expect(jobOf(f, id)).toMatchObject({ kind: "snapshot", state: "queued", tag: "0.0.18" });

  for (const verb of [["snapshot"], ["delete", "--confirm", domain], ["update", "--tag", "1.0.0"]]) {
    const [name, ...rest] = verb;
    expect(action(f, [name!, "--domain", domain, ...rest, "--async"]).reply).toMatchObject({ ok: false, error: `a snapshot of ${domain} is already queued` });
  }

  // One queued earlier would undo it.
  expect(action(f, ["update", "--domain", domain, "--tag", "1.0.0"]).reply).toMatchObject({ ok: false, error: `a snapshot of ${domain} is already queued` });

  // Nor do the page's other buttons wait for the lock a running one holds; the log is still shown.
  const lock = tryAcquireFileLockSync(join(f.paths.lockDir, `${domain}.lock`))!;
  for (const verb of ["start", "stop", "restart", "recreate"]) {
    expect(action(f, [verb, "--domain", domain]).reply).toMatchObject({ ok: false, error: `a snapshot of ${domain} is already queued` });
  }
  expect(action(f, ["logs", "--domain", domain]).reply).toMatchObject({ ok: true });
  lock.release();

  const run = action(f, ["run", "--job", id]);
  expect(run.code, run.stderr).toBe(0);
  const [archive] = archives(f);
  expect(jobOf(f, id)).toMatchObject({ kind: "snapshot", state: "done", archive: join(f.state, "snapshots", archive!) });
}));

test("a deletion from the web is queued only when confirmed, and its runner archives, then deletes", withFixture((f) => {
  expect(action(f, ["delete", "--domain", domain, "--confirm", "other.example.com", "--async"]).reply).toMatchObject({ ok: false });
  expect(existsSync(f.paths.jobsDir) ? readdirSync(f.paths.jobsDir) : []).toEqual([]);
  const id = action(f, ["delete", "--domain", domain, "--confirm", domain, "--async"]).reply.data.job as string;
  expect(existsSync(f.dbFile)).toBe(true);
  f.db.close();
  const run = action(f, ["run", "--job", id]);
  expect(run.code, run.stderr).toBe(0);
  expect(existsSync(f.state)).toBe(false);
  const job = jobOf(f, id);
  expect(job).toMatchObject({ kind: "delete", state: "done" });
  expect(existsSync(job.archive)).toBe(true);
}));

test("a deletion runs once, and never on another instance made at its domain", withFixture((f) => {
  const queue = () => action(f, ["delete", "--domain", domain, "--confirm", domain, "--async"]).reply.data.job as string;
  const failed = queue();
  expect(action(f, ["run", "--job", failed], { FAIL_RM: "1" }).code).not.toBe(0);
  expect(action(f, ["run", "--job", failed]).reply).toMatchObject({ ok: false, error: "the job is already failed" });

  const id = queue();
  const meta = join(f.state, "meta.json");
  writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), createdAt: "20991231T000000Z" }));
  const before = action(f, ["jobs"]).calls.length;
  const run = action(f, ["run", "--job", id]);
  expect(run.reply).toMatchObject({ ok: false, error: `${domain} is not the instance this was asked for; nothing was changed` });
  expect(run.calls.slice(before).filter((call) => call[0] === "docker" && ["stop", "rm"].includes(call[1]!))).toEqual([]);
  expect(jobOf(f, id)).toMatchObject({ state: "failed" });
  expect(existsSync(f.dbFile)).toBe(true);
}));

test("an update that waited for its turn leaves another instance made at its domain alone", withFixture((f) => {
  const id = action(f, ["update", "--domain", domain, "--tag", "1.0.0", "--async"]).reply.data.job as string;
  const meta = join(f.state, "meta.json");
  writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), createdAt: "20991231T000000Z" }));
  const run = action(f, ["run", "--job", id]);
  expect(run.reply).toMatchObject({ ok: false, error: `${domain} is not the instance this was asked for; nothing was changed` });
  expect(run.calls.filter((call) => call[0] === "docker" && ["pull", "stop"].includes(call[1]!))).toEqual([]);
  expect(jobOf(f, id)).toMatchObject({ state: "failed" });
}));

test("an update is refused when a job was queued while it waited for the site's lock", withFixture((f) => {
  // Queues a job as the panel does: recorded under the site's lock, which is then let go for the runner.
  const held = join(f.root, "held");
  const other = Bun.spawn([process.execPath, "-e", `
    const { acquireFileLockSync } = await import("./lib/file-lock.ts");
    const { recordQueuedJob } = await import("./lib/job-store.ts");
    const lock = acquireFileLockSync(${JSON.stringify(join(f.paths.lockDir, `${domain}.lock`))}, 5, "busy");
    await Bun.write(${JSON.stringify(held)}, "");
    await Bun.sleep(1500);
    recordQueuedJob(${JSON.stringify(f.paths.jobsDir)}, { kind: "update", domain: ${JSON.stringify(domain)}, tag: "1.0.1" }, "queued");
    lock.release();
  `], { cwd: join(import.meta.dir, ".."), stdout: "inherit", stderr: "inherit" });
  try {
    for (let i = 0; i < 100 && !existsSync(held); i++) Bun.sleepSync(50);
    const result = action(f, ["update", "--domain", domain, "--tag", "1.0.0"]);
    expect(result.reply).toMatchObject({ ok: false, error: `an update of ${domain} is already queued` });
    expect(result.calls.filter((call) => call[0] === "docker" && ["pull", "stop"].includes(call[1]!))).toEqual([]);
  } finally {
    other.kill();
  }
}));

test("a deletion that fails keeps the data and says why in its job", withFixture((f) => {
  const id = action(f, ["delete", "--domain", domain, "--confirm", domain, "--async"]).reply.data.job as string;
  expect(action(f, ["run", "--job", id], { FAIL_RM: "1" }).code).not.toBe(0);
  expect(jobOf(f, id)).toMatchObject({ state: "failed", error: "container removal failed; data preserved" });
  expect(existsSync(f.dbFile)).toBe(true);
}));

test("repair clears the copies a killed operation left, but nothing in use and never a restore's", withFixture((f) => {
  mkdirSync(join(f.paths.procDir, "200", "fd"), { recursive: true });
  const leave = (...names: string[]) => { for (const name of names) { mkdirSync(join(f.state, name, "payload"), { recursive: true }); writeFileSync(join(f.state, name, "payload", "file"), "x"); } };
  const left = () => readdirSync(f.state).filter((name) => name.startsWith(".")).sort();
  leave(".snapshot-a", ".snapshot-b", ".rollback-c", ".run-env-d", ".restore-e");

  const lock = tryAcquireFileLockSync(join(f.paths.lockDir, `${domain}.lock`))!;
  expect(sweepUnfinishedCopies({ paths: f.paths })).toBe(0);
  lock.release();
  expect(left()).toHaveLength(5);

  // A tar whose action was killed still writes here.
  symlinkSync(join(f.state, ".snapshot-a", "payload", "file"), join(f.paths.procDir, "200", "fd", "3"));
  symlinkSync(join(f.state, ".rollback-c"), join(f.paths.procDir, "200", "cwd"));
  expect(sweepUnfinishedCopies({ paths: f.paths })).toBe(2);
  expect(left()).toEqual([".restore-e", ".rollback-c", ".snapshot-a"]);
  expect(readFileSync(join(f.state, ".restore-e", "payload", "file"), "utf8")).toBe("x");

  // Without a readable process list nothing can be told to be unused.
  expect(sweepUnfinishedCopies({ paths: { ...f.paths, procDir: join(f.root, "none") } })).toBe(0);
  expect(left()).toHaveLength(3);
}));
