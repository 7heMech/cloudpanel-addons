import { describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createJobDir, createJobLog, diagnostic, failJob, JobFailure, jobCommonFields, jobDir, jobGet, jobSet,
  jobTimestamp, JOB_ID_RE, listJobIds, newJobId, pruneJobs, queueAddonPass, queueAddonPassAsync, queueJob, readJobLog,
  MAX_JOB_LOG_BYTES, recordJobFailure, setJobStep, startJobTranscript, startJobUnit,
} from "../lib/job-store";
import { runCommandAsync } from "../lib/command";
import { stdio } from "../lib/stdio";

function withJobsDir<T>(fn: (jobsDir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "clp-jobs-"));
  try {
    return fn(join(dir, "jobs"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function ageDir(path: string, milliseconds: number): void {
  const when = (Date.now() - milliseconds) / 1000;
  utimesSync(path, when, when);
}

describe("the shared job record", () => {
  it("mints ids the validators accept, newest sorting last by name", () => {
    const id = newJobId();
    expect(JOB_ID_RE.test(id)).toBe(true);
    // The id's stamp is what `listJobIds` sorts on, so it has to be the same
    // shape for every addon.
    expect(id.slice(0, 16)).toMatch(/^[0-9]{8}T[0-9]{6}Z$/);
    expect(jobTimestamp(true)).toMatch(/^[0-9]{8}T[0-9]{6}Z$/);
    expect(jobTimestamp()).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/);
  });

  it("writes fields owner-only and leaves no temporary behind", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      jobSet(dir, "state", "running");
      expect(jobGet(dir, "state")).toBe("running");
      expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(readdirSync(dir).filter((f) => f.includes(".tmp."))).toEqual([]);
      expect(statSync(createJobLog(dir)).mode & 0o777).toBe(0o600);
    });
  });

  it("reads a missing field as empty rather than throwing", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      expect(jobGet(dir, "error")).toBe("");
      expect(jobCommonFields(dir)).toEqual({
        state: "", step: "", error: "", createdAt: "", startedAt: "", finishedAt: "",
      });
    });
  });

  it("lists only real job directories, newest first", () => {
    withJobsDir((jobsDir) => {
      for (const id of ["20260911T160031Z-35e759", "20260910T080000Z-aaaaaa"]) createJobDir(jobsDir, id);
      // Neither of these is a job, and both have turned up in a jobs directory:
      // a stray file, and a directory whose name is not an id.
      writeFileSync(join(jobsDir, "notes.txt"), "");
      mkdirSync(join(jobsDir, "scratch"));
      expect(listJobIds(jobsDir)).toEqual(["20260911T160031Z-35e759", "20260910T080000Z-aaaaaa"]);
    });
  });

  it("has no opinion about a jobs directory that does not exist yet", () => {
    withJobsDir((jobsDir) => {
      expect(listJobIds(jobsDir)).toEqual([]);
      expect(pruneJobs({ addon: "instatic", jobsDir, retentionDays: 14, stuckMessage: "x" }))
        .toEqual({ removed: 0, stuck: 0 });
    });
  });

  it("reads fewer than the requested number of log lines", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      writeFileSync(join(dir, "log"), "first\nsecond\n");
      expect(readJobLog(dir, 5)).toBe("first\nsecond");
    });
  });

  it("reads only the requested number of lines from the end", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      writeFileSync(join(dir, "log"), "one\ntwo\nthree\nfour\nfive\n");
      expect(readJobLog(dir, 2)).toBe("four\nfive");
    });
  });

  it("returns an empty string for a missing log", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      expect(readJobLog(dir)).toBe("");
    });
  });

  it("keeps a final line that has no trailing newline", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      writeFileSync(join(dir, "log"), "one\ntwo");
      expect(readJobLog(dir, 1)).toBe("two");
    });
  });

  it("keeps a single line longer than one read chunk", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      const line = "x".repeat(70 * 1024);
      writeFileSync(join(dir, "log"), line);
      expect(readJobLog(dir, 1)).toBe(line);
    });
  });

  it("drops the partial first line at the read ceiling", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      writeFileSync(join(dir, "log"), `${"x".repeat(1024 * 1024)}\nwanted`);
      expect(readJobLog(dir)).toBe("wanted");
    });
  });

  it("shows what a progress display printed last, however long it printed no newline", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      writeFileSync(join(dir, "log"), `start\r\nstep 1\rstep 2\r\n${"10%\r".repeat(1024 * 1024)}99%\r`);
      expect(readJobLog(dir)).toBe("99%");
      writeFileSync(join(dir, "log"), "start\r\nstep 1\rstep 2\r\n10%\r99%");
      expect(readJobLog(dir)).toBe("start\nstep 2\n99%");
    });
  });
});

describe("pruning job records", () => {
  const prune = (jobsDir: string, onStuck?: (id: string, state: string) => void) =>
    pruneJobs({
      addon: "instatic",
      jobsDir,
      retentionDays: 14,
      stuckMessage: "the creation job stopped without recording a result",
      onStuck,
    });

  it("drops a finished record once it is past its retention", () => {
    withJobsDir((jobsDir) => {
      const stale = createJobDir(jobsDir, "20260801T120000Z-aaaaaa");
      jobSet(stale, "state", "done");
      ageDir(stale, 20 * 24 * 60 * 60 * 1000);
      const fresh = createJobDir(jobsDir, "20260911T160031Z-35e759");
      jobSet(fresh, "state", "done");

      expect(prune(jobsDir)).toEqual({ removed: 1, stuck: 0 });
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    });
  });

  it("fails a record whose runner is gone, so the hostname is not blocked forever", () => {
    withJobsDir((jobsDir) => {
      // Nothing on this machine runs clp-addon-instatic-job-<id>, so the unit
      // check answers the same way it does for a job killed by a reboot.
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      jobSet(dir, "state", "running");
      ageDir(dir, 10 * 60 * 1000);

      const seen: string[] = [];
      expect(prune(jobsDir, (id, state) => seen.push(`${id}:${state}`)))
        .toEqual({ removed: 0, stuck: 1 });
      expect(seen).toEqual(["20260911T160031Z-35e759:running"]);
      expect(jobGet(dir, "state")).toBe("failed");
      expect(jobGet(dir, "error")).toBe("the creation job stopped without recording a result");
    });
  });

  it("gives a young record without a unit the benefit of the doubt", () => {
    withJobsDir((jobsDir) => {
      // systemd-run returns before the unit is necessarily visible, so a job
      // queued moments ago must not be declared dead.
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      jobSet(dir, "state", "queued");

      expect(prune(jobsDir)).toEqual({ removed: 0, stuck: 0 });
      expect(jobGet(dir, "state")).toBe("queued");
    });
  });

  it("ignores anything in the directory that is not a job", () => {
    withJobsDir((jobsDir) => {
      mkdirSync(jobsDir, { recursive: true });
      const loose = join(jobsDir, "README");
      writeFileSync(loose, "");
      ageDir(loose, 400 * 24 * 60 * 60 * 1000);
      // A directory, too: prune removes directories, and one that is not named
      // like a job is not this code's to delete however old it is.
      const scratch = join(jobsDir, "scratch");
      mkdirSync(scratch);
      ageDir(scratch, 400 * 24 * 60 * 60 * 1000);

      expect(prune(jobsDir)).toEqual({ removed: 0, stuck: 0 });
      expect(existsSync(loose)).toBe(true);
      expect(existsSync(scratch)).toBe(true);
      expect(existsSync(jobDir(jobsDir, "README"))).toBe(true);
    });
  });
});

describe("starting transient job units", () => {
  it("configures background resource limits via systemd properties", () => {
    const origSpawnSync = Bun.spawnSync;
    let capturedArgs: string[] = [];
    try {
      // @ts-expect-error test mock
      Bun.spawnSync = (args: string[]) => {
        capturedArgs = args;
        return { success: true, stdout: "", stderr: "", exitCode: 0 };
      };
      startJobUnit({
        addon: "stager",
        id: "20260911T160031Z-35e759",
        description: "test job",
        actionBinary: "/usr/local/bin/clp-addons",
      });
      expect(capturedArgs).toContain("--collect");
      expect(capturedArgs).toContain("--property=Type=exec");
      expect(capturedArgs).toContain("--property=CPUWeight=20");
      expect(capturedArgs).toContain("--property=Nice=19");
      expect(capturedArgs).toContain("--property=IOWeight=20");
      expect(capturedArgs).toContain("--property=IOSchedulingClass=best-effort");
      expect(capturedArgs).toContain("--property=IOSchedulingPriority=7");
      expect(capturedArgs).toContain("--property=OOMScoreAdjust=500");
      expect(capturedArgs.slice(capturedArgs.indexOf("--") + 1)[0]).toBe("/usr/local/bin/clp-addons");
      startJobUnit({ addon: "instatic", id: "20260911T160031Z-35e759", description: "test job", actionBinary: "/usr/local/bin/clp-addons", turnLock: "/run/turn.lock" });
      expect(capturedArgs.slice(capturedArgs.indexOf("--") + 1)).toEqual([
        "/usr/bin/flock", "--close", "/run/turn.lock", "/usr/local/bin/clp-addons", "action", "instatic", "run", "--job", "20260911T160031Z-35e759",
      ]);
    } finally {
      Bun.spawnSync = origSpawnSync;
    }
  });
});

describe("queueing an addon's periodic pass", () => {
  function queued(active: boolean[], started = true): { calls: string[][]; result: boolean } {
    const origSpawnSync = Bun.spawnSync;
    const calls: string[][] = [];
    try {
      // @ts-expect-error test mock
      Bun.spawnSync = (args: string[]) => {
        calls.push(args);
        const ok = args[0] === "systemctl" ? active.shift() ?? false : started;
        return { success: ok, stdout: "", stderr: ok ? "" : "already loaded", exitCode: ok ? 0 : 1 };
      };
      const result = queueAddonPass({ addon: "dns", verb: "reconcile", description: "DNS pass", runtime: 1800 });
      return { calls, result };
    } finally {
      Bun.spawnSync = origSpawnSync;
    }
  }

  it("starts the pass in a transient unit with a runtime bound and returns at once", () => {
    const { calls, result } = queued([false]);
    expect(result).toBe(true);
    const run = calls.find((args) => args[0] === "systemd-run")!;
    expect(run).toContain("--unit=clp-addon-dns-reconcile");
    expect(run).toContain("--no-block");
    expect(run).toContain("--property=RuntimeMaxSec=1800");
    expect(run.slice(run.indexOf("--") + 1)).toEqual(["/usr/local/bin/clp-addons", "action", "dns", "reconcile"]);
  });

  it("leaves a pass that is still running alone", () => {
    expect(queued([true])).toEqual({ calls: [["systemctl", "is-active", "--quiet", "clp-addon-dns-reconcile"]], result: false });
    expect(queued([false, true], false).result).toBe(false);
  });

  it("reports a pass systemd would not start", () => {
    expect(() => queued([false, false], false)).toThrow("could not queue clp-addon-dns-reconcile");
  });

  it("starts the same pass without blocking the caller, which systemd refuses while one runs", async () => {
    const pass = { addon: "dns", verb: "reconcile", description: "DNS pass", runtime: 1800 };
    const calls: string[][] = [];
    let exit = 0;
    const spawned = spyOn(Bun, "spawn").mockImplementation(((args: string[]) => {
      calls.push(args);
      return { stdout: new Blob().stream(), stderr: new Blob().stream(), exited: Promise.resolve(exit) };
    }) as never);
    try {
      expect(await queueAddonPassAsync(pass)).toBe(true);
      exit = 1;
      expect(await queueAddonPassAsync(pass)).toBe(false);
    } finally {
      spawned.mockRestore();
    }
    expect(calls[0]).toEqual(queued([false]).calls.find(([command]) => command === "systemd-run")!);
  });

  it("gives up on a command that hangs or is missing, while the caller goes on", async () => {
    expect(await runCommandAsync("sleep", ["5"], 20)).toMatchObject({ ok: false });
    expect(await runCommandAsync("/no/such/command", [], 20)).toMatchObject({ ok: false, exitCode: null });
    expect(await runCommandAsync("echo", ["hello"], 5_000)).toMatchObject({ ok: true, stdout: "hello\n" });
  });
});

function silencingStderr<T>(fn: (written: string[]) => T): T {
  const written: string[] = [];
  const origWrite = stdio.err;
  stdio.err = ((text: string) => { written.push(text); }) as typeof stdio.err;
  try {
    return fn(written);
  } finally {
    stdio.err = origWrite;
  }
}

describe("what a runner writes", () => {
  it("sends diagnostics into the job's log while a transcript is open, and back to stderr after", () => {
    withJobsDir((jobsDir) => {
      const dir = createJobDir(jobsDir, "20260911T160031Z-35e759");
      const log = createJobLog(dir);
      const written = silencingStderr((written) => {
        const transcript = startJobTranscript(log);
        setJobStep("stager", dir, "copying files");
        transcript.stop();
        diagnostic("after\n");
        return written;
      });
      expect(readFileSync(log, "utf8")).toBe("[stager] copying files\n");
      expect(jobGet(dir, "step")).toBe("copying files");
      expect(written).toEqual(["after\n"]);
    });
  });

  it("keeps the newest output of a job that prints without end, in whole lines", () => {
    withJobsDir((jobsDir) => {
      const log = createJobLog(createJobDir(jobsDir, "20260911T160031Z-35e759"));
      const transcript = startJobTranscript(log);
      const lines = 700_000;
      try {
        for (let from = 0; from < lines; from += 5_000) {
          diagnostic(Array.from({ length: 5_000 }, (_, i) => `✓ line ${from + i}\n`).join(""));
          expect(statSync(log).size).toBeLessThanOrEqual(MAX_JOB_LOG_BYTES);
        }
        const kept = readFileSync(log, "utf8").trimEnd().split("\n");
        expect(kept.shift()).toContain("earlier output was removed");
        expect(kept.length).toBeGreaterThan(200_000);
        expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => `✓ line ${lines - kept.length + i}`));

        // A write that alone is over the half leaves nothing older before its own end.
        const large = Array.from({ length: 200_000 }, (_, i) => `new line ${String(i).padStart(20, "0")}\n`);
        diagnostic(large.join(""));
        const newest = readFileSync(log, "utf8").split("\n").slice(1, -1);
        expect(newest).toEqual(large.slice(-newest.length).map((line) => line.trimEnd()));
        // One a little under it is joined to whole older lines only.
        diagnostic(`${"x".repeat(MAX_JOB_LOG_BYTES / 2 - 40)}\n`);
        expect(readFileSync(log, "utf8").split("\n")[1]).toMatch(/^(new line \d{20}|x+)$/);

        // One write larger than the whole log, without a line break to cut at.
        diagnostic("✓".repeat(MAX_JOB_LOG_BYTES));
        const text = readFileSync(log, "utf8");
        expect(statSync(log).size).toBeLessThanOrEqual(MAX_JOB_LOG_BYTES);
        expect(text.endsWith("✓✓✓")).toBe(true);
        expect(text).not.toContain("\ufffd");
      } finally {
        transcript.stop();
      }
    });
  });

  it("records a failure, with a finish time only when asked", () => {
    withJobsDir((jobsDir) => {
      const plain = createJobDir(jobsDir, "20260911T160031Z-35e759");
      const stamped = createJobDir(jobsDir, "20260911T160032Z-35e75a");
      silencingStderr(() => {
        expect(() => failJob("git", plain, "fetch failed", { finishedAt: false })).toThrow(JobFailure);
        recordJobFailure("git", stamped, "fetch failed", { finishedAt: true });
      });
      expect(jobCommonFields(plain)).toMatchObject({ state: "failed", error: "fetch failed", finishedAt: "" });
      expect(jobGet(stamped, "state")).toBe("failed");
      expect(jobGet(stamped, "finishedAt")).not.toBe("");
    });
  });

  it("refuses a job that collides with one still queued or running, before writing anything", () => {
    withJobsDir((jobsDir) => {
      const done = createJobDir(jobsDir, "20260911T160031Z-35e759");
      jobSet(done, "domain", "a.example.test");
      jobSet(done, "state", "done");
      const options = {
        addon: "git", jobsDir, fields: { domain: "a.example.test" }, step: "queued",
        conflict: (dir: string, state: string) => jobGet(dir, "domain") === "a.example.test" ? `already ${state}` : null,
        description: "test", actionBinary: "/bin/false",
        start: () => ({ ok: true, stdout: "", stderr: "" }),
      };
      const first = queueJob(options);
      expect(jobCommonFields(jobDir(jobsDir, first))).toMatchObject({ state: "queued", step: "queued" });
      expect(() => queueJob(options)).toThrow("already queued");
      expect(listJobIds(jobsDir)).toHaveLength(2);
    });
  });
});
