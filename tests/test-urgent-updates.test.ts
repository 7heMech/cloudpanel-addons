import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUrgentUpdates, recordUrgentAttempt, saveUrgentUpdates, urgentTarget } from "../lib/urgent-updates";
import type { SavedAnswer } from "../lib/update-check";
import {
  installUrgentUpdate, readManagerJob, runManagerJob, urgentUpdatesView, type CreateJobOptions, type ManagerOps,
} from "../manager/action";
import { listJobIds } from "../lib/job-store";
import { weakens } from "../lib/root-locks";
import { rootCommandFor } from "../manager/step-up";
import { handleManagerRoute } from "../manager/index";
import { csrfCookieHeader, newCsrfToken } from "../lib/app-http";
import { urgentUpdatesCard } from "../manager/views";

const uid = process.getuid!();
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clp-urgent-updates-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const answer = (fields: Partial<SavedAnswer> = {}): SavedAnswer => ({
  day: "2026-12-02", checkedAt: "2026-12-02T04:00:00.000Z", version: "2.2.0", latest: "2.2.1", update: true, urgent: true,
  patch: null, source: "worker", failedAt: null, failedVersion: null, ...fields,
});

describe("urgentTarget", () => {
  test("only a Worker's urgent answer for the running stable release, to a patch of its line", () => {
    expect(urgentTarget(answer(), "2.2.0")).toBe("2.2.1");
    expect(urgentTarget(answer({ version: "2.2.9", latest: "2.2.10" }), "v2.2.9")).toBe("2.2.10");
    expect(urgentTarget(answer({ urgent: false }), "2.2.0")).toBeNull();
    expect(urgentTarget(answer({ update: false }), "2.2.0")).toBeNull();
    expect(urgentTarget(answer({ source: "github" }), "2.2.0")).toBeNull();
    expect(urgentTarget(answer({ version: "2.1.9" }), "2.2.0")).toBeNull();
    expect(urgentTarget(answer({ latest: "2.3.0" }), "2.2.0")).toBeNull();
    expect(urgentTarget(answer({ latest: "3.0.1" }), "2.2.0")).toBeNull();
    expect(urgentTarget(answer({ latest: "2.2.1-rc.1" }), "2.2.0")).toBeNull();
    expect(urgentTarget(answer({ latest: "2.2.0" }), "2.2.0")).toBeNull();
    expect(urgentTarget(answer({ version: "2.2.0-rc.1" }), "2.2.0-rc.1")).toBeNull();
    expect(urgentTarget(answer({ version: "0.0.0-dev" }), "0.0.0-dev")).toBeNull();
    // With a newer line offered, the Worker names the urgent patch on this one.
    expect(urgentTarget(answer({ latest: "2.3.0", patch: "2.2.1" }), "2.2.0")).toBe("2.2.1");
    expect(urgentTarget(answer({ latest: "2.3.0", patch: "2.3.1" }), "2.2.0")).toBeNull();
  });
});

test("the setting starts off and is kept in a root-only file with the last attempt", () => {
  const paths = { file: join(dir, "urgent-updates.json"), uid };
  expect(readUrgentUpdates(paths)).toEqual({ enabled: false, attempt: null, tried: [] });
  saveUrgentUpdates(true, paths);
  expect(readUrgentUpdates(paths)).toEqual({ enabled: true, attempt: null, tried: [] });
  expect(statSync(paths.file).mode & 0o777).toBe(0o600);
});

test("every attempted release is kept, and a damaged file is refused rather than reset", () => {
  const paths = { file: join(dir, "urgent-updates.json"), uid };
  const attempt = (version: string) => ({ version, from: "2.2.0", at: "2026-12-02T04:15:00.000Z", jobId: null, error: "failed" });
  recordUrgentAttempt(attempt("2.2.2"), paths);
  recordUrgentAttempt(attempt("2.2.1"), paths);
  expect(readUrgentUpdates(paths).tried).toEqual(["2.2.2", "2.2.1"]);
  writeFileSync(paths.file, "null\n", { mode: 0o600 });
  expect(() => readUrgentUpdates(paths)).toThrow("state is not an object");
});

test("switching on never needs step-up; switching off does, with the root command to run instead", () => {
  expect(weakens("manager", "set-urgent-updates", ["--enabled", "yes"], undefined)).toBe("no");
  expect(weakens("manager", "set-urgent-updates", ["--enabled", "no"], undefined)).toBe("yes");
  expect(weakens("manager", "set-urgent-updates", ["--enabled", "yes", "--enabled", "no"], undefined)).toBe("yes");
  expect(weakens("manager", "set-urgent-updates", [], undefined)).toBe("yes");
  expect(weakens("manager", "urgent-updates", [], undefined)).toBe("no");
  expect(rootCommandFor("manager", "set-urgent-updates", ["--enabled", "no"], undefined)).toBe("clp-addons urgent-updates off");
});

describe("the automatic install", () => {
  const NOOP_OPS: ManagerOps = { enable: () => {}, disable: () => {}, update: async () => {}, reconcile: () => {}, holds: () => [] };

  function fixture(saved: SavedAnswer = answer()) {
    const jobsDir = join(dir, "jobs");
    const lockDir = join(dir, "locks");
    mkdirSync(jobsDir);
    mkdirSync(lockDir);
    const answerFile = join(dir, "update-check.json");
    writeFileSync(answerFile, JSON.stringify(saved), { mode: 0o644 });
    const started: string[] = [];
    const urgentUpdates = { file: join(dir, "urgent-updates.json"), uid };
    const options: CreateJobOptions & { answerFile: string; now: Date } = {
      jobsDir, lockDir, answerFile, urgentUpdates, version: "2.2.0", now: new Date("2026-12-02T04:15:00Z"),
      startUnit: (unit) => { started.push(unit.description); return { ok: true, stdout: "", stderr: "" }; },
    };
    return { options, started, jobsDir, urgentUpdates };
  }

  test("does nothing while off", async () => {
    const t = fixture();
    expect(await installUrgentUpdate(t.options)).toBeNull();
    expect(t.started).toEqual([]);
  });

  test("starts one update job to the urgent patch, records it, and never starts that release again", async () => {
    const t = fixture();
    saveUrgentUpdates(true, t.urgentUpdates);
    expect(await installUrgentUpdate(t.options)).toBe("2.2.1");
    expect(t.started).toEqual(["clp-addons update --version=v2.2.1"]);
    const [id] = listJobIds(t.jobsDir);
    expect(readManagerJob(id!, t.jobsDir)?.job).toMatchObject({ kind: "update", urgent: "2.2.1", state: "queued" });
    expect(readUrgentUpdates(t.urgentUpdates).attempt).toEqual({ version: "2.2.1", from: "2.2.0", at: "2026-12-02T04:15:00.000Z", jobId: id!, error: null });

    // The runner installs that release, not the newest.
    const asked: (string | undefined)[] = [];
    expect(await runManagerJob(id!, { ...NOOP_OPS, update: async (_a, _b, _c, version) => { asked.push(version); throw new Error("SHA256SUMS does not match"); } }, t.jobsDir)).toBe(1);
    expect(asked).toEqual(["2.2.1"]);
    expect(urgentUpdatesView({ ...t.options })).toEqual({
      enabled: true,
      attempt: { version: "2.2.1", from: "2.2.0", at: "2026-12-02T04:15:00.000Z", jobId: id!, error: "SHA256SUMS does not match", outcome: "failed" },
    });

    expect(await installUrgentUpdate(t.options)).toBeNull();
    expect(t.started).toHaveLength(1);
  });

  test("reports installed once the release runs, and drops the attempt once a later one does", async () => {
    const t = fixture();
    saveUrgentUpdates(true, t.urgentUpdates);
    await installUrgentUpdate(t.options);
    expect(urgentUpdatesView({ ...t.options, version: "2.2.1" }).attempt?.outcome).toBe("installed");
    expect(urgentUpdatesView({ ...t.options, version: "2.2.2" }).attempt).toBeNull();
  });

  test("leaves a non-urgent, minor or GitHub answer to the administrator", async () => {
    for (const saved of [answer({ urgent: false }), answer({ latest: "2.3.0" }), answer({ source: "github" })]) {
      const t = fixture(saved);
      saveUrgentUpdates(true, t.urgentUpdates);
      expect(await installUrgentUpdate(t.options)).toBeNull();
      expect(t.started).toEqual([]);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
    }
  });

  test("a job that cannot start is recorded as failed and not retried", async () => {
    const t = fixture();
    saveUrgentUpdates(true, t.urgentUpdates);
    const options = { ...t.options, startUnit: () => ({ ok: false, stdout: "", stderr: "systemd-run: no bus" }) };
    expect(await installUrgentUpdate(options)).toBe("2.2.1");
    expect(urgentUpdatesView(options).attempt).toMatchObject({ outcome: "failed", error: "systemd-run: no bus", jobId: null });
    expect(await installUrgentUpdate(options)).toBeNull();
  });

  test("a job record naming no release is refused", async () => {
    const t = fixture();
    const jobDir = join(t.jobsDir, "20261202T041500Z-abcdef");
    mkdirSync(jobDir);
    for (const [field, value] of Object.entries({ kind: "update", urgent: "latest; rm -rf /", state: "queued" })) writeFileSync(join(jobDir, field), `${value}\n`);
    writeFileSync(join(jobDir, "log"), "");
    let ran = false;
    expect(await runManagerJob("20261202T041500Z-abcdef", { ...NOOP_OPS, update: async () => { ran = true; } }, t.jobsDir)).toBe(1);
    expect(ran).toBe(false);
  });
});

test("the card draws the switch and the last attempt; POST /api/urgent-updates needs CSRF and a boolean", async () => {
  const card = urgentUpdatesCard({ enabled: true, attempt: { version: "2.2.1", from: "2.2.0", at: "2026-12-02T04:15:00.000Z", jobId: null, error: "<x>", outcome: "failed" } });
  expect(card).toContain('id="urgent-updates-switch" type="checkbox" onchange="setUrgentUpdates(this)" checked');
  expect(card).toContain("v2.2.1 failed on 2026-12-02 04:15 UTC: &lt;x&gt;.");
  expect(urgentUpdatesCard(null, "gateway down")).not.toContain('id="urgent-updates-switch"');
  expect(urgentUpdatesCard(null, "gateway down")).toContain("gateway down");

  const request = (body: unknown, csrf: boolean) => {
    const token = newCsrfToken();
    return new Request("http://localhost/api/urgent-updates", {
      method: "POST",
      headers: {
        host: "localhost", origin: "http://localhost", "content-type": "application/json",
        ...(csrf ? { cookie: csrfCookieHeader(token), "x-clp-addons-csrf": token } : {}),
      },
      body: JSON.stringify(body),
    });
  };
  expect((await handleManagerRoute(request({ enabled: false }, false), "/api/urgent-updates", {} as never))?.status).toBe(403);
  const bad = await handleManagerRoute(request({ enabled: "no" }, true), "/api/urgent-updates", {} as never);
  expect(bad?.status).toBe(400);
  expect(await bad!.json()).toEqual({ ok: false, error: "expected enabled" });
});
