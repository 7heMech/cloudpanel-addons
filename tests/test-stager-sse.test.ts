import { describe, it, expect } from "bun:test";
import { handle as rawHandle } from "../addons/stager/app/index";
import { stagerService, type JobView } from "../addons/stager/app/service";
import { CLIENT_JS } from "../addons/stager/app/views";
import { JOB_WATCH_JS } from "../lib/app-ui";

const ADMIN = { user: "admin", roles: ["ROLE_ADMIN"] };
const handle = (req: Request, path: string) => rawHandle(req, path, undefined, undefined, ADMIN);

function mockJob(overrides: Partial<JobView> = {}): JobView {
  return {
    id: "20260910T093000Z-a1b2c3",
    kind: "clone",
    source: "example.com",
    target: "stg.example.com",
    port: 0,
    state: "running",
    step: "Copying files",
    error: "",
    panelSite: true,
    createdAt: "2026-09-10T09:30:00Z",
    startedAt: "2026-09-10T09:30:01Z",
    finishedAt: "",
    result: null,
    ...overrides,
  };
}

const toText = (val: unknown): string => {
  if (typeof val === "string") return val;
  if (val instanceof Uint8Array || val instanceof ArrayBuffer) {
    return new TextDecoder().decode(val);
  }
  return String(val ?? "");
};

describe("Stager SSE job monitoring", () => {
  it("rejects invalid job IDs with 400 JSON", async () => {
    const req = new Request("http://localhost/api/jobs/../events");
    const res = await handle(req, "/api/jobs/../events");
    expect(res.status).toBe(400);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("not a valid job id");
  });

  it("returns 404 JSON if the job does not exist", async () => {
    const origGetJob = stagerService.getJob;
    stagerService.getJob = async () => ({ ok: false, error: "job not found" });
    try {
      const req = new Request("http://localhost/api/jobs/20260910T093000Z-000000/events");
      const res = await handle(req, "/api/jobs/20260910T093000Z-000000/events");
      expect(res.status).toBe(404);
      expect(res.headers.get("Content-Type")).toBe("application/json");
      const body = (await res.json()) as { ok: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe("job not found");
    } finally {
      stagerService.getJob = origGetJob;
    }
  });

  it("sets SSE response headers", async () => {
    const origGetJob = stagerService.getJob;
    stagerService.getJob = async (id: string) => ({
      ok: true,
      data: { job: mockJob({ id, state: "done", step: "" }), log: "completed" },
    });

    try {
      const req = new Request("http://localhost/api/jobs/20260910T093000Z-a1b2c3/events");
      const res = await handle(req, "/api/jobs/20260910T093000Z-a1b2c3/events");

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("text/event-stream");
      expect(res.headers.get("Cache-Control")).toBe("no-cache, no-transform");
      expect(res.headers.get("Connection")).toBe("keep-alive");
      expect(res.headers.get("X-Accel-Buffering")).toBe("no");
    } finally {
      stagerService.getJob = origGetJob;
    }
  });

  it("serves SSE when Accept: text/event-stream is sent to /api/jobs/:id", async () => {
    const origGetJob = stagerService.getJob;
    stagerService.getJob = async (id: string) => ({
      ok: true,
      data: { job: mockJob({ id, state: "done" }), log: "done" },
    });

    try {
      const req = new Request("http://localhost/api/jobs/20260910T093000Z-a1b2c3", {
        headers: { Accept: "text/event-stream" },
      });
      const res = await handle(req, "/api/jobs/20260910T093000Z-a1b2c3");
      expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    } finally {
      stagerService.getJob = origGetJob;
    }
  });

  it("emits a named reconnect event when a job requests a manager restart", async () => {
    const origGetJob = stagerService.getJob;
    stagerService.getJob = async (id: string) => ({
      ok: true,
      data: { job: mockJob({ id, event: "restarting" }), log: "verified" },
    });

    try {
      const req = new Request("http://localhost/api/jobs/20260910T093000Z-a1b2c3/events");
      const res = await handle(req, "/api/jobs/20260910T093000Z-a1b2c3/events");
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(toText(first.value)).toContain("event: restarting\n");
      await reader.cancel();
    } finally {
      stagerService.getJob = origGetJob;
    }
  });

  it("emits initial event and closes immediately when job is already done", async () => {
    const origGetJob = stagerService.getJob;
    stagerService.getJob = async (id: string) => ({
      ok: true,
      data: { job: mockJob({ id, state: "done", step: "" }), log: "All done!" },
    });

    try {
      const req = new Request("http://localhost/api/jobs/20260910T093000Z-a1b2c3/events");
      const res = await handle(req, "/api/jobs/20260910T093000Z-a1b2c3/events");
      expect(res.body).not.toBeNull();

      const reader = res.body!.getReader();
      const chunk1 = await reader.read();
      expect(chunk1.done).toBe(false);
      const text1 = toText(chunk1.value);
      expect(text1).toContain("data: ");
      const parsed = JSON.parse(text1.replace(/^data:\s*/, "").trim());
      expect(parsed.job.state).toBe("done");
      expect(parsed.log).toBe("All done!");

      const chunk2 = await reader.read();
      expect(chunk2.done).toBe(true);
    } finally {
      stagerService.getJob = origGetJob;
    }
  });

  it("streams job updates and keepalives until job completes", async () => {
    const origGetJob = stagerService.getJob;
    const origWatchJob = stagerService.watchJob;
    stagerService.getJob = async (id: string) => ({
      ok: true,
      data: { job: mockJob({ id, state: "running", step: "Copying files" }), log: "start\n" },
    });
    stagerService.watchJob = (id, handlers) => {
      const timers = [
        setTimeout(() => handlers.onSnapshot({ job: mockJob({ id, state: "running", step: "Copying files" }), log: "start\n" }), 5),
        setTimeout(() => handlers.onSnapshot({ job: mockJob({ id, state: "running", step: "Importing DB" }), log: "start\ndb\n" }), 10),
        setTimeout(() => handlers.onSnapshot({ job: mockJob({ id, state: "done", step: "" }), log: "start\ndb\ndone\n" }), 15),
      ];
      return { close: () => timers.forEach(clearTimeout) };
    };

    try {
      const req = new Request("http://localhost/api/jobs/20260910T093000Z-a1b2c3/events");
      const res = await handle(req, "/api/jobs/20260910T093000Z-a1b2c3/events");
      const reader = res.body!.getReader();

      // Chunk 1: initial event
      const c1 = await reader.read();
      expect(c1.done).toBe(false);
      const d1 = JSON.parse(toText(c1.value).replace(/^data:\s*/, "").trim());
      expect(d1.job.step).toBe("Copying files");

      // Wait for tick 1 (keepalive)
      const c2 = await reader.read();
      expect(c2.done).toBe(false);
      expect(toText(c2.value)).toContain(": keepalive\n\n");

      // Wait for tick 2 (step change)
      const c3 = await reader.read();
      expect(c3.done).toBe(false);
      const d3 = JSON.parse(toText(c3.value).replace(/^data:\s*/, "").trim());
      expect(d3.job.step).toBe("Importing DB");

      // Wait for tick 3 (done)
      const c4 = await reader.read();
      expect(c4.done).toBe(false);
      const d4 = JSON.parse(toText(c4.value).replace(/^data:\s*/, "").trim());
      expect(d4.job.state).toBe("done");

      // Stream should close now
      const c5 = await reader.read();
      expect(c5.done).toBe(true);
    } finally {
      stagerService.getJob = origGetJob;
      stagerService.watchJob = origWatchJob;
    }
  });

  it("stops watching the job when the browser closes the stream", async () => {
    const origGetJob = stagerService.getJob;
    const origWatchJob = stagerService.watchJob;
    let closed = 0;
    stagerService.getJob = async (id: string) => ({
      ok: true,
      data: { job: mockJob({ id, state: "running", step: "Copying files" }), log: "running..." },
    });
    stagerService.watchJob = () => ({ close: () => { closed++; } });

    try {
      const req = new Request("http://localhost/api/jobs/20260910T093000Z-a1b2c3/events");
      const res = await handle(req, "/api/jobs/20260910T093000Z-a1b2c3/events");
      const reader = res.body!.getReader();
      const c1 = await reader.read();
      expect(c1.done).toBe(false);
      expect(closed).toBe(0);

      await reader.cancel();
      expect(closed).toBe(1);
    } finally {
      stagerService.getJob = origGetJob;
      stagerService.watchJob = origWatchJob;
    }
  });

  it("the shared watcher follows the event stream and polls once the manager is back", async () => {
    const sources: { url: string; closed: boolean; listeners: Record<string, () => void>; onmessage?: (ev: { data: string }) => void; onerror?: () => void }[] = [];
    class FakeEventSource {
      url: string;
      closed = false;
      listeners: Record<string, () => void> = {};
      onmessage?: (ev: { data: string }) => void;
      onerror?: () => void;
      constructor(url: string) {
        this.url = url;
        sources.push(this);
      }
      addEventListener(event: string, cb: () => void) { this.listeners[event] = cb; }
      close() { this.closed = true; }
    }
    const fetched: string[] = [];
    const fetchStub = async (url: string) => {
      fetched.push(url);
      return { ok: true, redirected: false, json: async () => ({ ok: true }) };
    };
    const called: string[] = [];
    const callStub = async (path: string) => {
      called.push(path);
      return { data: { job: { state: "done", step: "" }, log: "finished" } };
    };
    const elements: Record<string, { textContent: string; className: string; dataset: Record<string, string> }> = {
      "#job-state": { textContent: "Deploying", className: "badge state-running", dataset: {} },
      "#job-step": { textContent: "", className: "", dataset: {} },
    };
    const root = { querySelector: (selector: string) => elements[selector] ?? null };
    const location = { href: "https://panel.example.test/addons/stager/", reload: () => { throw new Error("reloaded"); } };
    const { watchJob } = new Function(
      "EventSource", "fetch", "call", "pollUntil", "location", "setTimeout", "CLP_BASE", "CLP_ROOT", "busy", "notify",
      `${JOB_WATCH_JS}\nreturn { watchJob };`,
    )(FakeEventSource, fetchStub, callStub, (ask: () => unknown) => ask(), location, () => 0, "/addons/stager", null, () => {}, () => {});
    const finished: unknown[] = [];
    const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

    watchJob("20260910T093000Z-a1b2c3", root, (job: unknown) => finished.push(job));
    expect(sources.map((source) => source.url)).toEqual(["/addons/stager/api/jobs/20260910T093000Z-a1b2c3/events"]);
    const [source] = sources;

    source!.onmessage!({ data: JSON.stringify({ job: { state: "running", step: "Copying files" }, log: "" }) });
    expect(elements["#job-step"]!.textContent).toBe("Copying files");
    expect(elements["#job-state"]!.textContent).toBe("Deploying");

    source!.listeners.restarting!();
    expect(elements["#job-state"]!.textContent).toBe("Reconnecting");
    expect(fetched).toEqual([]);

    source!.onmessage!({ data: JSON.stringify({ job: { state: "running", step: "Copying files" }, log: "" }) });
    expect(elements["#job-state"]).toMatchObject({ textContent: "Deploying", className: "badge state-running" });

    source!.onerror!();
    expect(source!.closed).toBe(true);
    await settle();
    expect(fetched).toEqual(["/addons/stager/health"]);
    expect(called).toEqual(["/api/jobs/20260910T093000Z-a1b2c3"]);
    expect(finished).toEqual([{ state: "done", step: "" }]);
    expect(elements["#job-state"]).toMatchObject({ textContent: "Done", className: "badge state-done" });
  });

  it("waitForManager polls /health quickly at first and hands off to fast post-restart job polling", async () => {
    const healthDelays: number[] = [];
    const pollIntervals: number[] = [];
    let healthAttempt = 0;
    const fetchStub = async () => {
      healthAttempt++;
      return healthAttempt < 2
        ? { ok: false, redirected: false, json: async () => null }
        : { ok: true, redirected: false, json: async () => ({ ok: true }) };
    };
    const callStub = async () => ({ data: { job: { state: "done", step: "Updated" }, log: "" } });
    const scheduled: (() => void)[] = [];
    const setTimeoutStub = (fn: () => void, ms: number) => {
      healthDelays.push(ms);
      scheduled.push(fn);
      return 0;
    };
    const pollUntilStub = (ask: () => unknown, interval: number) => {
      pollIntervals.push(interval);
      return ask();
    };
    const { waitForManager } = new Function(
      "fetch", "call", "pollUntil", "location", "setTimeout", "CLP_BASE", "CLP_ROOT", "busy", "notify",
      `${JOB_WATCH_JS}\nreturn { waitForManager };`,
    )(fetchStub, callStub, pollUntilStub, { reload: () => {} }, setTimeoutStub, "/addons", null, () => {}, () => {});

    let finished = false;
    waitForManager("20260910T093000Z-a1b2c3", () => { finished = true; return true; }, () => true);
    await new Promise((r) => setTimeout(r, 0));
    expect(healthDelays).toEqual([150]);
    scheduled.shift()!();
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(pollIntervals).toEqual([200]);
    expect(finished).toBe(true);
  });

  it("updateJobUI goes on whatever classes the badge has", () => {
    const { updateJobUI } = new Function(`${JOB_WATCH_JS}\nreturn { updateJobUI };`)();
    const paint = (className: string, state: string) => {
      // As in a browser, a name with a space throws.
      const dataset = new Proxy({} as Record<string, string>, {
        set: (target, name, value) => { if (/\s/.test(String(name))) throw new Error(`invalid name ${String(name)}`); return Reflect.set(target, name, value); },
      });
      const badge = { className, textContent: "Deploying", dataset };
      const finished = updateJobUI({ state, step: "" }, "", { querySelector: (selector: string) => (selector === "#job-state" ? badge : null) });
      return [badge.textContent, finished];
    };
    expect(paint("badge state-running git-badge", "running")).toEqual(["Deploying", false]);
    expect(paint("badge state-running git-badge", "done")).toEqual(["Done", true]);
    expect(paint("badge", "running")).toEqual(["Running", false]);
  });

  it("updateJobUI auto-expands details when output arrives and respects user closure", () => {
    const fn = new Function(`${JOB_WATCH_JS}\nreturn { updateJobUI };`)();
    const { updateJobUI } = fn;

    const listeners: Record<string, (() => void)[]> = {};
    const details = {
      open: false,
      dataset: {} as Record<string, string>,
      addEventListener(event: string, cb: () => void) {
        (listeners[event] = listeners[event] || []).push(cb);
      },
    };
    const pre = {
      textContent: "",
      scrollHeight: 100,
      scrollTop: 0,
      closest(selector: string) {
        return selector === "details" ? details : null;
      },
    };
    const root = {
      querySelector(selector: string) {
        if (selector === "#job-log") return pre;
        return null;
      },
    };

    // 1. Initial snapshot with no output -> remains closed
    updateJobUI({ state: "running", step: "Starting" }, "", root);
    expect(details.open).toBe(false);

    // 2. Output arrives -> auto-expands
    updateJobUI({ state: "running", step: "Installing" }, "downloading package...", root);
    expect(details.open).toBe(true);
    expect(pre.textContent).toBe("downloading package...");

    // 3. User collapses the details manually
    details.open = false;
    for (const cb of listeners["toggle"] || []) cb();
    expect(details.dataset.userClosed).toBe("true");

    // 4. More output arrives -> does not re-open against user's choice
    updateJobUI({ state: "running", step: "Configuring" }, "downloading package...\nconfigured", root);
    expect(details.open).toBe(false);

    // 5. User re-opens manually
    details.open = true;
    for (const cb of listeners["toggle"] || []) cb();
    expect(details.dataset.userClosed).toBeUndefined();

    // 6. Final output -> remains open
    updateJobUI({ state: "done", step: "Finished" }, "downloading package...\nconfigured\ndone", root);
    expect(details.open).toBe(true);
  });

  it("updateJobUI registers toggle listener on empty updates and respects early user closure", () => {
    const fn = new Function(`${JOB_WATCH_JS}\nreturn { updateJobUI };`)();
    const { updateJobUI } = fn;

    const listeners: Record<string, (() => void)[]> = {};
    const details = {
      open: true,
      dataset: {} as Record<string, string>,
      addEventListener(event: string, cb: () => void) {
        (listeners[event] = listeners[event] || []).push(cb);
      },
    };
    const pre = {
      textContent: "",
      scrollHeight: 100,
      scrollTop: 0,
      closest(selector: string) {
        return selector === "details" ? details : null;
      },
    };
    const root = {
      querySelector(selector: string) {
        if (selector === "#job-log") return pre;
        return null;
      },
    };

    // 1. Empty update arrives; toggle listener is bound even with empty log
    updateJobUI({ state: "running", step: "Starting" }, "", root);

    // 2. Operator closes details before any output arrives
    details.open = false;
    for (const cb of listeners["toggle"] || []) cb();
    expect(details.dataset.userClosed).toBe("true");

    // 3. Output arrives later; it must not reopen because user closed it
    updateJobUI({ state: "running", step: "Step 1" }, "step 1 output", root);
    expect(details.open).toBe(false);
  });

  it("both halves of the page script parse together", () => {
    expect(() => new Function(`${JOB_WATCH_JS}\n${CLIENT_JS}`)).not.toThrow();
  });
});
