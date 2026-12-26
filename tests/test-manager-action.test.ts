// The manager's own privileged verbs: enabling an addon that already ships in
// the binary, disabling one, and applying a release.
//
// Everything here is about the seam that makes those safe to offer from a web
// page: which verbs the root gateway will run at all, and the job record that
// carries the outcome across the manager restart each of them ends with.
import { afterEach, beforeEach, describe, test, expect, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthActionServer } from "../cli/auth-action";
import {
  activeManagerJob, createJob, type CreateJobOptions, latestManagerJob, markNewsSeen, parseManagerFlags, pruneManagerJobs,
  keepNewsSince, readManagerJob, readNewsSeen, readNewsSince, recordNewsSince, runManagerJob, type ManagerOps,
} from "../manager/action";
import { installedInjections } from "../cli/reconcile";
import { handleManagerRoute } from "../manager/index";
import { panelUpdateParts } from "../lib/panel-nav";
import type { CliUpdateInfo } from "../lib/update-check";
import { indexPage, updatePage } from "../manager/views";
import { ADDONS, addonNews } from "../addons/catalog";
import { diagnostic, listJobIds } from "../lib/job-store";
import { log } from "../lib/log";
import { stdio } from "../lib/stdio";
import { csrfCookieHeader, newCsrfToken, safeDecodePathSegment } from "../lib/app-http";

function makeJobsDir(): string {
  return mkdtempSync(join(tmpdir(), "clp-manager-jobs-"));
}

function writeJob(jobsDir: string, id: string, fields: Record<string, string>): string {
  const dir = join(jobsDir, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [field, value] of Object.entries(fields)) {
    writeFileSync(join(dir, field), `${value}\n`, { mode: 0o600 });
  }
  writeFileSync(join(dir, "log"), "", { mode: 0o600 });
  return dir;
}

function age(dir: string, minutes: number): void {
  const when = new Date(Date.now() - minutes * 60 * 1000);
  utimesSync(dir, when, when);
}

async function gatewayReply(request: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "clp-manager-gateway-"));
  const sockPath = join(dir, "gateway.sock");
  const server = createAuthActionServer();
  try {
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    return await new Promise<string>((resolve) => {
      let reply = "";
      Bun.connect({
        unix: sockPath,
        socket: {
          open(conn) { conn.write(request); },
          data(_conn, chunk) { reply += Buffer.from(chunk).toString("utf8"); },
          close() { resolve(reply); },
        },
      });
    });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const NOOP_OPS: ManagerOps = { enable: () => {}, disable: () => {}, update: async () => {}, reconcile: () => {}, holds: () => [] };

describe("the gateway's manager namespace", () => {
  // The runner is started by the transient unit the create path launches, and
  // by nothing else. Reaching it through the gateway would skip the check that
  // makes a second click follow the first click's job instead of starting a
  // second enable.
  test("will not run the job runner", async () => {
    const reply = await gatewayReply('{"kind":"action","addon":"manager","verb":"run","args":["--job","20260908T120000Z-aaaaaa"]}\n');
    expect(JSON.parse(reply)).toEqual({ ok: false, error: "invalid verb" });
  });

  test("will not be talked into an addon it does not know", async () => {
    const reply = await gatewayReply('{"kind":"action","addon":"constructor","verb":"enable"}\n');
    expect(JSON.parse(reply)).toEqual({ ok: false, error: "unknown addon" });
  });
});

describe("the two spellings this action is reached by", () => {
  // The manager builds `--addon=stager`; startJobUnit, shared with the addons,
  // builds `--job <id>`. Reading only the first spelling meant every job the
  // runner was handed arrived with no id at all.
  test("reads the job id systemd's transient unit passes", () => {
    expect(parseManagerFlags(["--job", "20260908T120000Z-aaaaaa"])).toEqual({ job: "20260908T120000Z-aaaaaa" });
  });

  test("reads the flags the manager builds", () => {
    expect(parseManagerFlags(["--addon=stager"])).toEqual({ addon: "stager" });
  });

  test("does not swallow the next flag as a value", () => {
    expect(parseManagerFlags(["--addon", "--id", "20260908T120000Z-aaaaaa"])).toEqual({ id: "20260908T120000Z-aaaaaa" });
  });
});

describe("the manager's job record", () => {
  test("runs the requested operation and records that it finished", async () => {
    const jobsDir = makeJobsDir();
    try {
      writeJob(jobsDir, "20260908T120000Z-aaaaaa", { kind: "enable", addon: "stager", state: "queued" });
      const enabled: string[] = [];
      const code = await runManagerJob("20260908T120000Z-aaaaaa", { ...NOOP_OPS, enable: (a) => { enabled.push(a); } }, jobsDir);
      expect(code).toBe(0);
      expect(enabled).toEqual(["stager"]);
      const read = readManagerJob("20260908T120000Z-aaaaaa", jobsDir);
      expect(read?.job.state).toBe("done");
      expect(read?.job.error).toBe("");
      expect(read?.job.finishedAt).not.toBe("");
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  test("keeps what an enable or a disable warned about, for the page to show, also when it fails", async () => {
    const jobsDir = makeJobsDir();
    const printed = [spyOn(console, "warn").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {}), spyOn(stdio, "err").mockImplementation(() => {})];
    try {
      log.warn("said by something else before the job");
      const work = async () => {
        log.warn("Port 8443 may still be closed");
        await Promise.resolve();
        log.err("two\nlines");
        diagnostic("[instatic] WARN: example.com is not supervised yet\n");
        diagnostic("[instatic] a step, not a warning\n");
      };
      const kept = ["Port 8443 may still be closed", "two\nlines", "example.com is not supervised yet"];
      for (const kind of ["enable", "disable"] as const) {
        for (const fails of [false, true]) {
          const id = `20260908T12000${fails ? 1 : 0}Z-${kind === "enable" ? "aaaaaa" : "bbbbbb"}`;
          writeJob(jobsDir, id, { kind, addon: "dns", state: "queued" });
          expect(await runManagerJob(id, { ...NOOP_OPS, [kind]: async () => { await work(); if (fails) throw new Error("no"); } }, jobsDir)).toBe(fails ? 1 : 0);
          expect(readManagerJob(id, jobsDir)?.job).toMatchObject({ state: fails ? "failed" : "done", warnings: kept });
        }
      }
    } finally {
      for (const spy of printed) spy.mockRestore();
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  test("keeps the warnings that fit when there are too many to save", async () => {
    const jobsDir = makeJobsDir();
    const printed = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const id = "20260908T120000Z-abcabc";
      writeJob(jobsDir, id, { kind: "disable", addon: "dns", state: "queued" });
      const many = Array.from({ length: 60 }, (_, i) => `${i} ${"é".repeat(500)}`);
      await runManagerJob(id, { ...NOOP_OPS, disable: () => { log.warn("x".repeat(40_000)); for (const line of many) log.warn(line); } }, jobsDir);
      const warnings = readManagerJob(id, jobsDir)!.job.warnings!;
      expect(warnings.length).toBeGreaterThan(20);
      expect(warnings).toEqual(many.slice(0, warnings.length));
    } finally {
      printed.mockRestore();
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  // The failure has to survive in the record: the process that asked for the
  // work is restarted by the work, so there is no connection left to answer.
  test("keeps the reason a failed operation failed", async () => {
    const jobsDir = makeJobsDir();
    try {
      writeJob(jobsDir, "20260908T120000Z-bbbbbb", { kind: "update", state: "queued" });
      const code = await runManagerJob("20260908T120000Z-bbbbbb", {
        ...NOOP_OPS,
        update: async () => { throw new Error("checksum mismatch for clp-addons-linux-x64"); },
      }, jobsDir);
      expect(code).toBe(1);
      const read = readManagerJob("20260908T120000Z-bbbbbb", jobsDir);
      expect(read?.job.state).toBe("failed");
      expect(read?.job.error).toBe("checksum mismatch for clp-addons-linux-x64");
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  test("marks the manager restart before handing an update to the service restart", async () => {
    const jobsDir = makeJobsDir();
    try {
      const id = "20260908T120000Z-eeeeee";
      writeJob(jobsDir, id, { kind: "update", state: "queued" });
      let markerSeen = "";
      let eventSeen = "";
      const code = await runManagerJob(id, {
        ...NOOP_OPS,
        update: async (beforeManagerRestart) => {
          beforeManagerRestart?.();
          markerSeen = readManagerJob(id, jobsDir)?.job.step ?? "";
          eventSeen = readManagerJob(id, jobsDir)?.job.event ?? "";
        },
      }, jobsDir);
      expect(code).toBe(0);
      expect(markerSeen).toBe("restarting background services");
      expect(eventSeen).toBe("restarting");
      expect(readManagerJob(id, jobsDir)?.job.state).toBe("done");
      expect(readManagerJob(id, jobsDir)?.job.event).toBe("");
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  test("records live update download progress in step while logging only the final download line", async () => {
    const jobsDir = makeJobsDir();
    const originalLog = console.log;
    const logged: string[] = [];
    console.log = (...args: unknown[]) => logged.push(args.join(" "));
    try {
      const id = "20260908T120000Z-ffffff";
      writeJob(jobsDir, id, { kind: "update", state: "queued" });
      const stepsSeen: string[] = [];
      const code = await runManagerJob(id, {
        ...NOOP_OPS,
        update: async (_beforeManagerRestart, onStep, onProgress) => {
          onStep?.("installing clp-addons v2.2.0");
          onStep?.("fetching checksums for v2.2.0");
          onProgress?.("downloading clp-addons-linux-arm64", false);
          stepsSeen.push(readManagerJob(id, jobsDir)?.job.step ?? "");
          onProgress?.("downloading clp-addons-linux-arm64: 42% (25.1 of 59.4 MB)", false);
          stepsSeen.push(readManagerJob(id, jobsDir)?.job.step ?? "");
          onProgress?.("downloading clp-addons-linux-arm64: 100% (59.4 of 59.4 MB)", true);
          stepsSeen.push(readManagerJob(id, jobsDir)?.job.step ?? "");
        },
      }, jobsDir);
      expect(code).toBe(0);
      expect(stepsSeen).toEqual([
        "downloading clp-addons-linux-arm64",
        "downloading clp-addons-linux-arm64: 42% (25.1 of 59.4 MB)",
        "downloading clp-addons-linux-arm64: 100% (59.4 of 59.4 MB)",
      ]);
      expect(logged.filter((line) => line.includes("downloading clp-addons-linux-arm64"))).toHaveLength(1);
      expect(logged.some((line) => line.includes("downloading clp-addons-linux-arm64: 100% (59.4 of 59.4 MB)"))).toBe(true);
    } finally {
      console.log = originalLog;
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  test("refuses a record whose kind this binary cannot run", async () => {
    const jobsDir = makeJobsDir();
    try {
      writeJob(jobsDir, "20260908T120000Z-cccccc", { kind: "reboot-everything", state: "queued" });
      expect(await runManagerJob("20260908T120000Z-cccccc", NOOP_OPS, jobsDir)).toBe(1);
      expect(readManagerJob("20260908T120000Z-cccccc", jobsDir)?.job.state).toBe("failed");
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  test("reads nothing for a job that was never written", () => {
    const jobsDir = makeJobsDir();
    try {
      expect(readManagerJob("20260908T120000Z-dddddd", jobsDir)).toBeNull();
      expect(latestManagerJob(jobsDir)).toBeNull();
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  test("treats the newest record as the one a reloaded page is following", () => {
    const jobsDir = makeJobsDir();
    try {
      writeJob(jobsDir, "20260908T120000Z-aaaaaa", { kind: "enable", state: "done" });
      writeJob(jobsDir, "20260909T090000Z-bbbbbb", { kind: "update", state: "running" });
      expect(latestManagerJob(jobsDir)).toBe("20260909T090000Z-bbbbbb");
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });
});

describe("one click, one job", () => {
  // A record seconds old counts as live even with no unit yet: systemd-run
  // returns before `systemctl is-active` can necessarily see the unit.
  test("a just-created job is what a second click finds", () => {
    const jobsDir = makeJobsDir();
    try {
      writeJob(jobsDir, "20260908T120000Z-aaaaaa", { kind: "enable", state: "queued" });
      expect(activeManagerJob(jobsDir)).toBe("20260908T120000Z-aaaaaa");
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  test("a finished job never blocks the next one", () => {
    const jobsDir = makeJobsDir();
    try {
      writeJob(jobsDir, "20260908T120000Z-aaaaaa", { kind: "enable", state: "done" });
      writeJob(jobsDir, "20260908T130000Z-bbbbbb", { kind: "update", state: "failed" });
      expect(activeManagerJob(jobsDir)).toBeNull();
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  // Without this, a reboot during an update leaves a record that says "running"
  // for ever, and the page keeps following a job nothing is working on.
  test("maintenance fails a job whose runner is gone and keeps the reason", () => {
    const jobsDir = makeJobsDir();
    try {
      const dir = writeJob(jobsDir, "20260908T120000Z-aaaaaa", { kind: "update", state: "running" });
      age(dir, 30);
      expect(activeManagerJob(jobsDir)).toBeNull();
      const { stuck } = pruneManagerJobs(jobsDir);
      expect(stuck).toBe(1);
      const read = readManagerJob("20260908T120000Z-aaaaaa", jobsDir);
      expect(read?.job.state).toBe("failed");
      expect(read?.job.error).toContain("runner is gone");
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
    }
  });

  test("concurrent create requests serialize and only create and start one job", async () => {
    const jobsDir = makeJobsDir();
    const lockDir = makeJobsDir();
    const startedUnits: any[] = [];
    const replies: any[] = [];

    try {
      const options: CreateJobOptions = {
        jobsDir,
        lockDir,
        startUnit: (opts) => {
          startedUnits.push(opts);
          return { ok: true, stdout: "", stderr: "" };
        },
        emitReply: false,
        onReply: (data) => replies.push(data),
      };

      const results = await Promise.all([
        createJob("enable", "stager", options),
        createJob("enable", "stager", options),
        createJob("enable", "stager", options),
      ]);

      expect(results).toEqual([0, 0, 0]);
      expect(startedUnits).toHaveLength(1);
      expect(listJobIds(jobsDir)).toHaveLength(1);
      expect(replies).toHaveLength(3);

      const created = replies.filter((r) => r.data?.existing === false);
      const reused = replies.filter((r) => r.data?.existing === true);
      expect(created).toHaveLength(1);
      expect(reused).toHaveLength(2);
      expect(reused[0].data.jobId).toBe(created[0].data.jobId);
      expect(reused[1].data.jobId).toBe(created[0].data.jobId);
    } finally {
      rmSync(jobsDir, { recursive: true, force: true });
      rmSync(lockDir, { recursive: true, force: true });
    }
  });
});

describe("the panel's Addons entry", () => {
  // It used to be derived from "at least one addon is enabled", which was the
  // same thing until an addon could be disabled from the page the entry leads
  // to. Disabling the last one then took the link away and left no way back to
  // the page that would offer the addons again.
  test("survives every addon being disabled", () => {
    const templates = installedInjections(undefined, true)
      .filter((injection) => injection.addon === "manager").map((injection) => injection.target.template);
    expect(templates).toContain("Frontend/Partial/header.html.twig");
    expect(templates).toContain("Admin/Partial/header.html.twig");
  });

  test("goes when the installation itself goes", () => {
    expect(installedInjections(undefined, false).some((injection) => injection.addon === "manager")).toBe(false);
  });
});

/**
 * Notices of a known shape, rather than whatever the catalog declares this
 * release: a DNS addon that is new in 2.0.0 and a Stager that changed in it.
 * Pruning the catalog's old notices is routine and must not break these.
 */
const STAGER_NOTE = "Staging copies no longer send mail.";

function noteKey(addon: string, release: string, note: string): string {
  return `${addon}@${release}#${createHash("sha256").update(note).digest("hex").slice(0, 8)}`;
}

function useFixtureNotices(): void {
  const original = { dns: ADDONS.dns!, stager: ADDONS.stager! };
  beforeEach(() => {
    ADDONS.dns = { ...original.dns, added: "2.0.0", changed: [] };
    ADDONS.stager = { ...original.stager, added: undefined, changed: [{ in: "2.0.0", note: STAGER_NOTE }] };
  });
  afterEach(() => {
    ADDONS.dns = original.dns;
    ADDONS.stager = original.stager;
  });
}

describe("opened badges", () => {
  useFixtureNotices();
  const stagerKey = noteKey("stager", "2.0.0", STAGER_NOTE);

  test("are recorded once per notice, and survive a reinstall", () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-news-"));
    const file = join(dir, "news-seen.json");
    try {
      expect(readNewsSeen(file, "2.0.0-rc.1", "1.5.2")).toEqual([]);
      expect(markNewsSeen(["dns"], file, "2.0.0-rc.1", "1.5.2")).toEqual(["dns@2.0.0"]);
      expect(markNewsSeen(["dns"], file, "v2.0.0-rc.1", "1.5.2")).toEqual(["dns@2.0.0"]);
      expect(markNewsSeen(["stager"], file, "2.0.0-rc.1", "1.5.2")).toEqual(["dns@2.0.0", stagerKey]);
      // Later rcs and the release itself keep what was read on the first rc.
      expect(readNewsSeen(file, "2.0.0-rc.4", "1.5.2")).toEqual(["dns@2.0.0", stagerKey]);
      expect(readNewsSeen(file, "2.0.0", "1.5.2")).toEqual(["dns@2.0.0", stagerKey]);
      // Once tracking starts at the release, the notice and its key go.
      expect(readNewsSeen(file, "2.0.1", "2.0.0")).toEqual([]);
      expect(markNewsSeen(["dns"], file, "2.0.1", "2.0.0")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("for a notice not shown, a key without the note's hash or an invalid file are ignored", () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-news-"));
    const file = join(dir, "news-seen.json");
    try {
      writeFileSync(file, JSON.stringify(["dns@2.0.0", "dns@2.0.0-rc.1", "stager@2.0.0", "stager@2.0.0-rc.1", "nope@2.0.0", 7, stagerKey]));
      expect(readNewsSeen(file, "2.0.0-rc.1", "1.5.2")).toEqual(["dns@2.0.0", stagerKey]);
      expect(readNewsSeen(file, "2.0.0-rc.1", "2.0.0")).toEqual([]);
      writeFileSync(file, "{not json");
      expect(readNewsSeen(file, "2.0.0-rc.1", "1.5.2")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("are all read at once, available addons included", () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-news-"));
    const file = join(dir, "news-seen.json");
    try {
      const seen = markNewsSeen(undefined, file, "2.0.0", "1.5.2");
      expect(seen).toContain("dns@2.0.0");
      expect(seen).toContain(stagerKey);
      expect(Object.keys(ADDONS).filter((name) => addonNews(name, "2.0.0", "1.5.2", seen))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cover the releases after the previous one through the installed release's line", () => {
    expect(addonNews("dns", "2.0.0-rc.1", "1.5.2")?.keys).toEqual(["dns@2.0.0"]);
    expect(addonNews("dns", "2.0.0-rc.4", "1.5.2")?.keys).toEqual(["dns@2.0.0"]);
    expect(addonNews("dns", "2.0.0", "1.5.2")?.kind).toBe("new");
    expect(addonNews("stager", "2.0.0", "1.5.2")?.kind).toBe("changed");
    // Every rc of the line, and the release itself, still offers what an earlier rc did.
    expect(addonNews("stager", "2.0.0-rc.3", "2.0.0-rc.2")?.notes).toEqual([STAGER_NOTE]);
    expect(addonNews("stager", "2.0.0", "2.0.0-rc.2")?.notes).toEqual([STAGER_NOTE]);
    expect(addonNews("dns", "2.0.0", "2.0.0")).toBeNull();
    expect(addonNews("dns", "2.0.1", "2.0.0")).toBeNull();
    expect(addonNews("dns", "1.5.2", "1.5.1")).toBeNull();
    expect(addonNews("dns", "1.9.0-rc.1", "1.5.2")).toBeNull();
  });

  test("add up across releases, newest first, and an unread New covers them", () => {
    const original = ADDONS.dns!;
    try {
      ADDONS.dns = { ...original, added: "2.0.0", changed: [{ in: "2.1.0", note: "First." }, { in: "2.2.0", note: "Second." }] };
      const first = noteKey("dns", "2.1.0", "First.");
      const second = noteKey("dns", "2.2.0", "Second.");
      expect(addonNews("dns", "2.2.0-rc.1", "2.0.0")).toEqual({ kind: "changed", keys: [second, first], notes: ["Second.", "First."] });
      expect(addonNews("dns", "2.2.0", "2.0.0", [second])).toEqual({ kind: "changed", keys: [first], notes: ["First."] });
      expect(addonNews("dns", "2.2.0", "1.5.2")?.kind).toBe("new");
      expect(addonNews("dns", "2.2.0", "1.5.2")?.keys).toEqual(["dns@2.0.0", first, second]);
      expect(addonNews("dns", "2.2.0", "1.5.2", ["dns@2.0.0", first, second])).toBeNull();
    } finally {
      ADDONS.dns = original;
    }
  });

  test("show a note a later rc adds to a release whose earlier notes were read", () => {
    const original = ADDONS.dns!;
    try {
      ADDONS.dns = { ...original, added: undefined, changed: [{ in: "2.2.0", note: "First." }] };
      const read = addonNews("dns", "2.2.0-rc.2", "2.1.0")!.keys;
      expect(addonNews("dns", "2.2.0-rc.2", "2.1.0", read)).toBeNull();
      ADDONS.dns = { ...original, added: undefined, changed: [{ in: "2.2.0", note: "Second." }, { in: "2.2.0", note: "First." }] };
      expect(addonNews("dns", "2.2.0-rc.3", "2.1.0", read)).toEqual({ kind: "changed", keys: [noteKey("dns", "2.2.0", "Second.")], notes: ["Second."] });
    } finally {
      ADDONS.dns = original;
    }
  });

  test("start after the installed release's line on a fresh install, and after the replaced release on an update", () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-news-"));
    const file = join(dir, "news-since");
    try {
      expect(readNewsSince(file)).toBe("0.0.0");
      recordNewsSince(null, file, "v2.0.0-rc.4");
      expect(readNewsSince(file)).toBe("2.0.0");
      expect(addonNews("dns", "2.0.0-rc.4", readNewsSince(file))).toBeNull();
      // Reinstalling the same release keeps the record.
      recordNewsSince("2.0.0-rc.4", file, "2.0.0-rc.4");
      expect(readNewsSince(file)).toBe("2.0.0");
      // A later update keeps it, so notices nobody has read stay up.
      recordNewsSince("2.0.0-rc.4", file, "2.0.1");
      expect(readNewsSince(file)).toBe("2.0.0");
      rmSync(file);
      recordNewsSince("2.0.0-rc.3", file, "2.0.0-rc.4");
      expect(readNewsSince(file)).toBe("2.0.0-rc.3");
      expect(addonNews("dns", "2.0.0-rc.4", readNewsSince(file))?.kind).toBe("new");
      writeFileSync(file, "garbage\n");
      expect(readNewsSince(file)).toBe("0.0.0");
      recordNewsSince("v1.5.2", file, "2.0.0");
      expect(readNewsSince(file)).toBe("1.5.2");
      // An update that rolls back leaves the record as it found it.
      writeFileSync(file, "2.0.0-rc.3\n");
      const restore = keepNewsSince(file);
      recordNewsSince("2.0.0-rc.4", file, "2.0.0-rc.5");
      restore();
      expect(readNewsSince(file)).toBe("2.0.0-rc.3");
      rmSync(file);
      const restoreNone = keepNewsSince(file);
      recordNewsSince("2.0.0-rc.4", file, "2.0.0-rc.5");
      restoreNone();
      expect(readNewsSince(file)).toBe("0.0.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a fresh notice appears after an update even when the previous release's was opened", async () => {
    const original = ADDONS.dns!;
    const dir = mkdtempSync(join(tmpdir(), "clp-news-"));
    try {
      for (const [previous, current, line] of [["2.0.0", "2.1.0-rc.1", "2.1.0"], ["2.0.0", "2.0.1", "2.0.1"]] as const) {
        const file = join(dir, `news-${current}.json`);
        ADDONS.dns = { ...original, added: previous, changed: [{ in: line, note: "New DNS controls." }] };
        const key = noteKey("dns", line, "New DNS controls.");
        const openedBefore = markNewsSeen(["dns"], file, previous, "1.5.2");
        expect(openedBefore).toEqual([`dns@${previous}`]);
        expect(readNewsSeen(file, current, previous)).toEqual([]);
        const render = (seen: string[]) => indexPage(["dns"], null, { version: current, since: previous, seen }).text();
        const fresh = await render(openedBefore);
        expect(fresh).not.toContain(">New<");
        expect(fresh).toContain(">Changed<");
        expect(fresh).toContain("New DNS controls.");
        expect(fresh).toContain(`data-news="${key}"`);
        const openedNow = markNewsSeen(["dns"], file, current, previous);
        expect(openedNow).toEqual([key]);
        const seen = await render(openedNow);
        expect(seen).not.toContain(">Changed<");
        expect(seen).not.toContain("New DNS controls.");
      }
    } finally {
      ADDONS.dns = original;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the manager index", () => {
  useFixtureNotices();
  async function render(...args: Parameters<typeof indexPage>): Promise<string> {
    return indexPage(...args).text();
  }

  test("offers an addon that is compiled in but not enabled", async () => {
    const html = await render(["instatic"], null, { available: ["stager"] });
    expect(html).toContain('<h2>Available <span class="hint">1</span></h2>');
    expect(html).toContain("enableAddon('stager', this)");
    expect(html).toContain('aria-label="Open Instatic CMS">Open</a>');
    // The slug the route takes, then the name the card shows, which is what
    // the dialog puts in its question.
    expect(html).toContain(`disableAddon('instatic', 'Instatic CMS', this)`);
  });

  test("shows a Locked button that tells how to unlock in place of Disable on an addon root has locked", async () => {
    const html = await render(["system-tweaks"], null, { locks: () => "locked" });
    expect(html).toMatch(/<button class="btn addon-quiet addon-locked" type="button" aria-disabled="true" [^>]*>Locked<\/button>/);
    expect(html).toContain('data-unlock="Root runs clp-addons unlock system-tweaks on the server to unlock."');
    expect(html).not.toContain("disableAddon('system-tweaks'");
  });

  test("shows new and changed notices declared since the box's previous release", async () => {
    for (const version of ["2.0.0-rc.1", "2.0.0-rc.4", "2.0.0"]) {
      const html = await render(["dns", "stager"], null, { version, since: "1.5.2" });
      expect(html.match(/>New</g)).toHaveLength(1);
      expect(html.match(/>Changed</g)).toHaveLength(1);
      expect(html).toContain('data-news="dns@2.0.0"');
      expect(html).toContain(`data-news="${noteKey("stager", "2.0.0", STAGER_NOTE)}"`);
      expect(html).toContain('<ul class="addon-changed">');
      expect(html).toContain("readAllNews(this)");
    }
    // A box tracking from the release, or installed fresh on a later one, sees none, opened or not.
    for (const since of ["2.0.0", "2.0.1"]) {
      const updated = await render(["dns"], null, { available: ["stager"], version: "2.0.1", since });
      expect(updated).not.toContain(">New<");
      expect(updated).not.toContain(">Changed<");
      expect(updated).not.toContain('data-news="');
      expect(updated).not.toContain('<ul class="addon-changed">');
      expect(updated).not.toContain("readAllNews(this)");
    }
  });

  test("an addon that is off shows that it is new, and nothing about what changed", async () => {
    const options = { version: "2.0.0", since: "1.5.2" };
    const changed = await render([], null, { available: ["stager"], ...options });
    for (const gone of [">Changed<", '<ul class="addon-changed">', 'data-news="', "readAllNews(this)", STAGER_NOTE]) expect(changed).not.toContain(gone);
    const added = await render([], null, { available: ["dns"], ...options });
    expect(added).toContain(">New<");
    expect(added).not.toContain('<ul class="addon-changed">');
  });

  test("names itself in the tab, and has Mark all read beside the search only while something is unread", async () => {
    const row = (html: string) => /<div class="addon-find">.*?<\/div>/.exec(html)![0].replace(/ (?:data-|on|aria-|placeholder)[^ >]*(?:="[^"]*")?/g, "");
    const unread = await render(["dns", "stager"], null, { version: "2.0.0", since: "1.5.2" });
    expect(unread).toContain('<div id="clp-content"><h1 class="visually-hidden">Addons</h1>');
    expect(row(unread)).toMatch(/<input [^>]*id="addon-find"[^>]*><button class="btn" type="button"[^>]*>Mark all read<\/button><\/div>/);
    expect(row(await render(["dns"], null, { version: "2.0.0", since: "2.0.0" }))).not.toContain("<button");
  });

  test("leaves out a badge an administrator has opened", async () => {
    const html = await render([], null, { available: ["dns"], version: "2.0.0-rc.1", since: "1.5.2", seen: ["dns@2.0.0"] });
    expect(html).not.toContain(">New<");
    expect(html).not.toContain("data-news=");
  });

  test("shows no Available section when every addon is on", async () => {
    const html = await render(["instatic", "stager"], null, { available: [] });
    expect(html).not.toContain("<h2>Available");
    // The handlers are always defined; what must be absent is anything calling them.
    expect(html).not.toContain("enableAddon('");
  });

  test("takes the operator to the update page without installing from the index", async () => {
    const withUpdate = await render(["instatic"], { current: "1.0.0", latest: "1.1.0" });
    expect(withUpdate).toContain('href="/addons/update"');
    expect(withUpdate).not.toContain('onclick="updateNow()"');
    expect(withUpdate).toContain("1.1.0");
    const withoutUpdate = await render(["instatic"], null);
    expect(withoutUpdate).toContain('href="/addons/update"');
    expect(withoutUpdate).not.toContain('id="clp-addons-update-notice"');
    expect(withoutUpdate).not.toContain('onclick="updateNow()"');
  });

  test("follows a job that is still going and hides the panel when none is", async () => {
    const job = {
      id: "20260908T120000Z-aaaaaa", kind: "enable", addon: "stager", state: "running",
      step: "enabling stager", error: "", createdAt: "", startedAt: "", finishedAt: "",
    };
    const running = await render(["instatic"], null, { available: ["stager"], job });
    expect(running).toContain("watchJob('20260908T120000Z-aaaaaa', managerJobTarget");
    expect(running).toContain("Enabling stager");
    expect(running).toContain('data-manager-job-card="stager"');
    expect(running).toContain('data-manager-job-status');
    expect(running).not.toContain('id="job-card"');
    expect(running.indexOf('data-manager-job-status')).toBeGreaterThan(running.indexOf('data-manager-job-card="stager"'));
    // Enabling an addon can spend minutes installing Docker, and what it is
    // doing is in the log. The card keeps it, closed.
    expect(running).toContain('<details class="job-log-details">');
    expect(running).toContain('<pre id="job-log">');

    // An update has no addon card to live in, so it takes a block of its own
    // rather than going unreported until the page reloads.
    const updating = await render(["instatic"], null, {
      job: { ...job, kind: "update", addon: "", step: "installing the latest release" },
    });
    expect(updating).toContain('data-manager-job-card="update"');
    expect(updating).toContain("Updating clp-addons");

    const idle = await render(["instatic"], null, { job: null });
    expect(idle).not.toContain('<div class="manager-job-status"');
    expect(idle).not.toContain("watchJob('");
  });

  test("reports a failure that happened while the page was gone", async () => {
    const html = await render(["instatic"], null, {
      job: {
        id: "20260908T120000Z-aaaaaa", kind: "update", addon: "", state: "failed",
        step: "", error: "checksum mismatch", createdAt: "", startedAt: "", finishedAt: "",
      },
    });
    expect(html).toContain("Updating clp-addons failed.");
    expect(html).toContain("checksum mismatch");
    expect(html).toContain("dismissFailure('20260908T120000Z-aaaaaa')");
  });

  test("shows what a finished disable warned about until it is dismissed", async () => {
    const job = {
      id: "20260908T120000Z-aaaaaa", kind: "disable", addon: "firewall", state: "done",
      step: "", error: "", createdAt: "", startedAt: "", finishedAt: "",
    };
    const html = await render(["instatic"], null, { job: { ...job, warnings: ["The tunnel for <panel> keeps running."] } });
    expect(html).toContain("Disabled Firewall, but check this:");
    expect(html).toContain("<li>The tunnel for &lt;panel&gt; keeps running.</li>");
    expect(html).toContain("dismissFailure('20260908T120000Z-aaaaaa')");
    expect(await render(["instatic"], null, { job: { ...job, warnings: [] } })).not.toContain('id="job-failure"');

    // Under a failure's reason too.
    const failed = await render(["instatic"], null, { job: { ...job, state: "failed", error: "Nginx refused it", warnings: ["Port 8443 may still be closed"] } });
    expect(failed).toMatch(/Disabling firewall failed\.<\/strong> Nginx refused it\s*<ul><li>Port 8443 may still be closed<\/li><\/ul>/);
  });

  // Serving nothing is a legitimate state now, so the page has to read as an
  // offer rather than as a dead end.
  test("offers the addons back when none is enabled", async () => {
    const html = await render([], null, { available: ["instatic", "stager"], setupOff: () => false });
    expect(html).toContain("No addons are enabled. Enable one below, or pick a guide in");
    // With Setup off there is no guide to pick.
    const off = await render([], null, { available: ["instatic", "stager"], setupOff: () => true });
    expect(off).toContain("No addons are enabled. Enable one below.</div>");
    expect(html).toContain("enableAddon('instatic', this)");
    expect(html).toContain("enableAddon('stager', this)");
  });

  test("still says so plainly when this binary carries no addon at all", async () => {
    const html = await render([], null, { available: [] });
    expect(html).toContain("No addons are currently available.");
  });

  test("sets the CSRF cookie the buttons have to echo back", async () => {
    const res = indexPage(["instatic"], null, { csrf: "token-value" });
    expect(res.headers.get("set-cookie")).toContain("clp_addons_csrf=token-value");
    expect(res.headers.get("set-cookie")).toContain("Secure");
    // Scoped to the whole panel, not to /addons: an addon page mounted into
    // one of CloudPanel's own site pages runs at that page's path, and could
    // not read a cookie scoped to /addons, so every mutation from there would
    // be refused as a mismatch.
    expect(res.headers.get("set-cookie")).toContain("Path=/;");
    expect(res.headers.get("set-cookie")).toContain("SameSite=Strict");

    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toContain("clp_addons_csrf=token-value");
  });
});

describe("the dedicated update page", () => {
  const release = { current: "1.0.0", latest: "1.1.0", hasUpdate: true };

  test("shows both versions and requires an explicit installation action", async () => {
    const response = updatePage(release, "1.0.0", { csrf: "update-token" });
    const html = await response.text();
    expect(html).toContain("v1.0.0");
    expect(html).toContain("v1.1.0");
    expect(html).toContain('onclick="updateNow(this)">Install update</button>');
    expect(html).toContain('href="https://github.com/7heMech/cloudpanel-addons/releases/tag/v1.1.0"');
    expect(response.headers.get("set-cookie")).toContain(csrfCookieHeader("update-token"));
    expect(response.headers.get("cache-control")).toBe("no-store");
    for (const script of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      expect(() => new Function(script[1]!)).not.toThrow();
    }
  });

  test("distinguishes up-to-date, offline, and development states without offering installation", async () => {
    const cases = [
      { info: { ...release, latest: "1.0.0", hasUpdate: false }, version: "1.0.0", message: "Up to date" },
      { info: null, version: "1.0.0", message: "Unable to check" },
      { info: null, version: "0.0.0-dev", message: "Development build" },
    ];
    for (const { info, version, message } of cases) {
      const html = await updatePage(info, version).text();
      expect(html).toContain(message);
      expect(html).not.toContain('onclick="updateNow()"');
      expect(html).not.toContain('id="clp-addons-update-notice"');
    }
  });

  test("links the changelog of the offered release, a pre-release included", async () => {
    const changelog = async (info: typeof release | null, version: string) =>
      (await updatePage(info, version).text()).match(/href="([^"]+)"[^>]*>Changelog</)?.[1];
    const releases = "https://github.com/7heMech/cloudpanel-addons/releases";
    expect(await changelog({ current: "2.0.0-rc.1", latest: "2.0.0-rc.2", hasUpdate: true }, "2.0.0-rc.1"))
      .toBe(`${releases}/tag/v2.0.0-rc.2`);
    expect(await changelog({ current: "2.0.0-rc.2", latest: "2.0.0-rc.2", hasUpdate: false }, "2.0.0-rc.2"))
      .toBe(`${releases}/tag/v2.0.0-rc.2`);
    expect(await changelog(null, "0.0.0-dev")).toBe(releases);
  });

  test("resumes progress after navigation and prevents a second installation while a job runs", async () => {
    const job = {
      id: "20260908T120000Z-aaaaaa", kind: "update", addon: "", state: "running",
      step: "Downloading release", error: "", createdAt: "", startedAt: "", finishedAt: "",
    };
    const html = await updatePage(release, "1.0.0", { job }).text();
    expect(html).toContain("watchJob('20260908T120000Z-aaaaaa', managerJobTarget");
    expect(html).toContain('onclick="updateNow(this)" disabled');
    expect(html).toContain('data-manager-job-status');
    expect(html).not.toContain('id="job-card"');
    expect(html.indexOf('data-manager-job-status')).toBeGreaterThan(html.indexOf('onclick="updateNow(this)" disabled'));

    // An enable is not what this card is about: it reports above, and the card
    // says why its own button is disabled.
    const enabling = await updatePage(release, "1.0.0", {
      job: { ...job, kind: "enable", addon: "stager", step: "enabling stager" },
    }).text();
    expect(enabling).toContain('data-manager-job-card="stager"');
    expect(enabling).toContain("Waiting for another addon operation to finish.");
    expect(enabling.indexOf('data-manager-job-status')).toBeLessThan(enabling.indexOf('onclick="updateNow(this)" disabled'));
    const failure = await updatePage(release, "1.0.0", { job: { ...job, state: "failed", error: "checksum mismatch" } }).text();
    expect(failure).toContain("checksum mismatch");
    expect(failure).toContain('onclick="updateNow(this)">Install update</button>');
  });

  test("highlights an urgent release on the update page and in its header", async () => {
    const html = await updatePage({ ...release, urgent: true }, "1.0.0").text();
    expect(html).toContain('class="badge tone-warn">Urgent update</span>');
    expect(html).toContain('class="notice">This release is marked urgent. Review the changelog and update soon.</p>');
    expect(html).toContain('id="clp-addons-update-notice" class="is-urgent"');
    expect(html).toContain("Addons · v1.1.0 urgent");
  });
});

describe("manager route decoding and safe segment decoder", () => {
  test("GET update status exposes the manager process's version comparison", async () => {
    const info = { current: "1.0.0", latest: "1.1.0", hasUpdate: true };
    const response = await handleManagerRoute(
      new Request("http://localhost/api/update"),
      "/api/update",
      {} as any,
      info,
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(response!.headers.get("cache-control")).toBe("no-store");
    expect(await response!.json()).toEqual({ ok: true, data: info });
  });

  test("CloudPanel's header gets the notice's style and markup only while an update waits", async () => {
    const ask = async (info: CliUpdateInfo | null) =>
      await (await handleManagerRoute(new Request("http://localhost/api/update?panel=1"), "/api/update", {} as any, info))!.json();
    const waiting = { current: "1.0.0", latest: "1.1.0", hasUpdate: true };
    expect(await ask(waiting)).toEqual({ ok: true, data: { ...waiting, panel: panelUpdateParts() } });
    const none = { current: "1.1.0", latest: "1.1.0", hasUpdate: false };
    expect(await ask(none)).toEqual({ ok: true, data: none });
    expect(await ask(null)).toEqual({ ok: true, data: null });
  });

  test("safeDecodePathSegment decodes valid percent encodings and normal strings", () => {
    expect(safeDecodePathSegment("stager")).toBe("stager");
    expect(safeDecodePathSegment("20260908T120000Z-aaaaaa")).toBe("20260908T120000Z-aaaaaa");
    expect(safeDecodePathSegment("hello%20world")).toBe("hello world");
    expect(safeDecodePathSegment("foo%2Dbar")).toBe("foo-bar");
  });

  test("safeDecodePathSegment catches URIError and returns null for malformed percent encoding", () => {
    expect(safeDecodePathSegment("%FF")).toBeNull();
    expect(safeDecodePathSegment("%E0%A4")).toBeNull();
    expect(safeDecodePathSegment("%c0%af")).toBeNull();
    expect(safeDecodePathSegment("%2")).toBeNull();
    expect(safeDecodePathSegment("%")).toBeNull();
  });

  test("handleManagerRoute returns HTTP 400 for malformed percent encoding in job routes", async () => {
    const fakeServer = {} as any;
    // Malformed job ID
    const resJob = await handleManagerRoute(
      new Request("http://localhost/api/jobs/%FF"),
      "/api/jobs/%FF",
      fakeServer,
    );
    expect(resJob).not.toBeNull();
    expect(resJob!.status).toBe(400);
    const bodyJob = (await resJob!.json()) as { ok: boolean; error: string };
    expect(bodyJob.ok).toBe(false);
    expect(bodyJob.error).toBe("not a valid job id");

    // Malformed job ID with /events
    const resEvents = await handleManagerRoute(
      new Request("http://localhost/api/jobs/%FF/events"),
      "/api/jobs/%FF/events",
      fakeServer,
    );
    expect(resEvents).not.toBeNull();
    expect(resEvents!.status).toBe(400);
    const bodyEvents = (await resEvents!.json()) as { ok: boolean; error: string };
    expect(bodyEvents.ok).toBe(false);
    expect(bodyEvents.error).toBe("not a valid job id");
  });

  test("handleManagerRoute returns HTTP 400 for malformed percent encoding in addon routes", async () => {
    const fakeServer = {} as any;
    const token = newCsrfToken();
    const req = new Request("http://localhost/api/addons/%FF/enable", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        cookie: csrfCookieHeader(token),
        "x-clp-addons-csrf": token,
      },
    });
    const res = await handleManagerRoute(req, "/api/addons/%FF/enable", fakeServer);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    const body = (await res!.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid addon name");
  });
});

test.skipIf(existsSync(ADDONS["system-tweaks"]!.configFile))("the manager enables an addon root has locked, since that only adds protection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-locks-"));
  try {
    const file = join(dir, "locks.json");
    writeFileSync(file, JSON.stringify({ addons: ["system-tweaks"] }));
    const replies: any[] = [];
    let started = false;
    const result = await createJob("enable", "system-tweaks", {
      jobsDir: join(dir, "jobs"), lockDir: join(dir, "lock"), newsFile: join(dir, "news"), sinceFile: join(dir, "since"), emitReply: false,
      startUnit: () => { started = true; return { ok: true, stdout: "", stderr: "" }; },
      onReply: (data) => replies.push(data),
      locks: { file, rootUid: process.getuid?.() ?? 0 },
    });
    expect(replies[0].error).toBeUndefined();
    expect(result).toBe(0);
    expect(started).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the manager refuses to disable an addon root has locked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-locks-"));
  try {
    const file = join(dir, "locks.json");
    writeFileSync(file, JSON.stringify({ addons: ["system-tweaks"] }));
    const replies: any[] = [];
    let started = false;
    const result = await createJob("disable", "system-tweaks", {
      jobsDir: join(dir, "jobs"), lockDir: join(dir, "lock"), emitReply: false,
      startUnit: () => { started = true; return { ok: true, stdout: "", stderr: "" }; },
      onReply: (data) => replies.push(data),
      locks: { file, rootUid: process.getuid?.() ?? 0 },
    });
    expect(result).not.toBe(0);
    expect(started).toBe(false);
    expect(replies[0].error).toBe("root has locked system-tweaks; run clp-addons unlock system-tweaks on the server first");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Queued before root locked it, a disable still must not run.
test("a queued disable is refused when it runs if root has locked the addon since", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-locks-"));
  try {
    const file = join(dir, "locks.json");
    writeFileSync(file, JSON.stringify({ addons: ["system-tweaks"] }));
    const jobsDir = join(dir, "jobs");
    mkdirSync(jobsDir);
    writeJob(jobsDir, "20260908T120000Z-dddddd", { kind: "disable", addon: "system-tweaks", state: "queued" });
    const disabled: string[] = [];
    const code = await runManagerJob("20260908T120000Z-dddddd", { ...NOOP_OPS, disable: (a) => { disabled.push(a); } }, jobsDir,
      { file, rootUid: process.getuid?.() ?? 0 });
    expect(code).toBe(1);
    expect(disabled).toEqual([]);
    expect(readManagerJob("20260908T120000Z-dddddd", jobsDir)?.job.error).toBe("root has locked system-tweaks; run clp-addons unlock system-tweaks on the server first");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
