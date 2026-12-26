// What an open tab keeps asking for: each request to a job or a fleet view
// starts a root process.
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handle as gitHandle } from "../addons/git/app/index";
import { gitService } from "../addons/git/app/service";
import { BASE_CLIENT_JS, JOB_PROGRESS_JS, JOB_WATCH_JS } from "../lib/app-ui";
import { ADMIN_AUTH, appRequest as request } from "./app-request";

afterEach(() => mock.restore());

const source = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

type Answer = { status?: number; body?: unknown; url?: string };

/** A page's scripts on a clock of their own; `answer` is what the server says to each request. */
function page(scripts: string, exported: string, answer: (path: string) => Answer, elements: Record<string, () => unknown> = {}) {
  const timers: { at: number; run: () => void }[] = [];
  let now = 0;
  const asked: { path: string; at: number }[] = [];
  const notices: string[] = [];
  const reloads: string[] = [];
  const visible: (() => void)[] = [];
  const streams: string[] = [];
  const document = {
    cookie: "", readyState: "complete", hidden: false, body: { style: {} },
    documentElement: { classList: { toggle: () => {}, contains: () => false } },
    getElementById: (id: string) => elements[`#${id}`]?.() ?? null,
    querySelector: (selector: string) => elements[selector]?.() ?? null,
    querySelectorAll: (selector: string) => elements[selector]?.() ?? [],
    createElement: () => ({ style: {}, append: () => {}, setAttribute: () => {} }),
    addEventListener: (type: string, listener: () => void) => { if (type === "visibilitychange") visible.push(listener); },
  };
  const fetch = async (url: string) => {
    asked.push({ path: url, at: now });
    const { status = 200, body = { ok: true }, url: landed } = answer(url);
    return { ok: status < 300, status, redirected: landed !== undefined, url: `https://panel.example.test${landed ?? url}`, json: async () => body };
  };
  const api = new Function("document", "window", "location", "CLP_BASE", "fetch", "setTimeout", "clearTimeout", "EventSource", "notified", "paint",
    `${BASE_CLIENT_JS}\n${scripts}
     notify = function (text, kind) { notified(kind + ": " + text); };
     repaintView = function (holder, html) { paint(html); };
     return ${exported};`)(
    document,
    { addEventListener: () => {}, scrollTo: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) },
    { pathname: "/addons/git/", origin: "https://panel.example.test", hash: "", reload: () => reloads.push("reload") },
    "/addons/git", fetch,
    (run: () => void, ms: number) => { timers.push({ at: now + ms, run }); return timers.length; }, () => {},
    class { constructor(url: string) { streams.push(url); } addEventListener() {} close() {} },
    (text: string) => notices.push(text), (html: string) => (elements["paint"] as ((html: string) => void) | undefined)?.(html),
  );
  /** Runs everything due within `ms`. */
  const pass = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      await Bun.sleep(0);
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0]!.at > until) break;
      const timer = timers.shift()!;
      now = timer.at;
      timer.run();
    }
    now = until;
  };
  const show = () => { document.hidden = false; visible.splice(0).forEach((listener) => listener()); };
  return { api, asked, notices, reloads, streams, document, pass, show };
}

describe("a repeated request", () => {
  const polling = (answer: () => Answer) => page("", "{ start: function (options) { return pollUntil(async function () { return (await call('/api/x')).end === true; }, 2000, options); } }", answer);

  test("comes less often while it fails, at most every 30 seconds, and as before once it works", async () => {
    let status = 500;
    const { api, asked, pass } = polling(() => ({ status }));
    api.start({ now: true });
    await pass(100_000);
    expect(asked.map(({ at }) => at)).toEqual([0, 4000, 12_000, 28_000, 58_000, 88_000]);
    status = 200;
    await pass(24_000);
    expect(asked.slice(6).map(({ at }) => at)).toEqual([118_000, 120_000, 122_000, 124_000]);
  });

  test("waits while the tab is hidden, and asks as soon as it is shown", async () => {
    const { api, asked, document, pass, show } = polling(() => ({}));
    api.start();
    await pass(2000);
    expect(asked).toHaveLength(1);
    document.hidden = true;
    await pass(3_600_000);
    expect(asked).toHaveLength(1);
    show();
    await pass(0);
    expect(asked).toHaveLength(2);
    await pass(2000);
    expect(asked).toHaveLength(3);
  });

  test("ends when told to, when its answer says so, and with the session", async () => {
    const stopped = polling(() => ({}));
    const stop = stopped.api.start();
    stop();
    await stopped.pass(60_000);
    expect(stopped.asked).toHaveLength(0);

    const ended = polling(() => ({ body: { ok: true, end: true } }));
    ended.api.start();
    await ended.pass(60_000);
    expect(ended.asked).toHaveLength(1);

    const signedOut = polling(() => ({ url: "/login", body: null }));
    signedOut.api.start();
    await signedOut.pass(60_000);
    expect(signedOut.asked).toHaveLength(1);
    expect(signedOut.notices).toEqual(["error: Your panel session ended. Reload the page to sign in again."]);
  });
});

describe("following a job without a stream", () => {
  test("a job page finishes once, and reloads when the session ended", async () => {
    const watch = "function (id, done, update) { EventSource = undefined; watchJob(id, null, done, update); }";
    let state = "running";
    const jobs = page(JOB_WATCH_JS, watch, () => ({ body: { ok: true, data: { job: { state }, log: "" } } }));
    const done: unknown[] = [];
    const seen: string[] = [];
    jobs.api("a", (job: unknown) => { done.push(job); }, (job: { state: string }) => { seen.push(job.state); });
    await jobs.pass(4000);
    state = "partial";
    await jobs.pass(60_000);
    expect(done).toEqual([{ state: "partial" }]);
    expect(jobs.asked).toHaveLength(4);
    expect(seen).toEqual(["running", "running", "running", "partial"]);

    const signedOut = page(JOB_WATCH_JS, watch, () => ({ url: "/login", body: null }));
    signedOut.api("a", () => {});
    await signedOut.pass(60_000);
    expect(signedOut.asked).toHaveLength(1);
    expect(signedOut.reloads).toEqual(["reload"]);
  });

  test("after the restart cut the stream, the job is asked for quickly at first, then every two seconds", async () => {
    const watch = `function (id, done) {
      EventSource = function () { const es = this; es.addEventListener = function () {}; es.close = function () {}; setTimeout(function () { es.onerror(); }, 0); };
      watchJob(id, null, done);
    }`;
    let state = "running";
    const jobs = page(JOB_WATCH_JS, watch, () => ({ body: { ok: true, data: { job: { state }, log: "" } } }));
    const done: unknown[] = [];
    jobs.api("a", (job: unknown) => { done.push(job); });
    const polls = () => jobs.asked.filter(({ path }) => path.includes("/api/jobs/")).length;
    await jobs.pass(1000);
    expect(polls()).toBeGreaterThanOrEqual(4);
    await jobs.pass(9000);
    const before = polls();
    await jobs.pass(20_000);
    expect(polls() - before).toBeLessThanOrEqual(10);
    state = "done";
    await jobs.pass(2000);
    expect(done).toEqual([{ state: "done" }]);
  });

  test("a progress bar backs off and ends with its job", async () => {
    let reply: Answer = { status: 500 };
    const jobs = page(JOB_PROGRESS_JS, "function (id, update, end) { EventSource = undefined; followJobStream(id, update, end); }", () => reply);
    const ended: unknown[] = [];
    jobs.api("a", () => {}, (job: unknown) => ended.push(job));
    await jobs.pass(60_000);
    expect(jobs.asked).toHaveLength(5);
    reply = { body: { ok: true, data: { job: { state: "failed" } } } };
    await jobs.pass(120_000);
    expect(ended).toEqual([{ state: "failed" }]);
    expect(jobs.asked).toHaveLength(6);
  });
});

test("Instatic's dashboard asks nothing while a dialog is open, and stops when no job runs", async () => {
  let dialog = false;
  let working = true;
  const card = { hasAttribute: () => working };
  const dashboard = page(`${JOB_WATCH_JS}\nfunction paintFleetSelection() {}\n${source("addons/instatic/app/views.client.js")}`, "{}", () => ({ body: { ok: true, html: "<p></p>" } }), {
    "#instatic-sites": () => card,
    "#instatic-sites[data-working]": () => working ? card : null,
    "dialog[open]": () => dialog ? {} : null,
  });
  await dashboard.pass(8000);
  expect(dashboard.asked).toHaveLength(2);
  dialog = true;
  await dashboard.pass(60_000);
  expect(dashboard.asked).toHaveLength(2);
  dialog = false;
  working = false;
  await dashboard.pass(60_000);
  expect(dashboard.asked).toHaveLength(3);
});

describe("deployments on the Git fleet page", () => {
  type Job = { id: string; domain: string; state: string; error?: string; step?: string };

  function fleet(jobs: Job[], onList: () => Answer | void = () => {}) {
    const rows = () => jobs.filter(({ state }) => state === "running").map(({ id }) => ({ getAttribute: () => id }));
    return page(`${JOB_WATCH_JS}\n${source("addons/git/app/views.client.js")}`, "{ followGitJob: followGitJob }", (path) => path.endsWith("/api/jobs")
      ? onList() ?? { body: { ok: true, jobs } } : { body: { ok: true, html: "<p></p>" } }, { "tr[data-job]": rows });
  }

  test("are asked about together, with one refresh for those that ended since", async () => {
    const jobs: Job[] = Array.from({ length: 40 }, (_, index) => ({ id: `job${index}`, domain: `site${index}.example.com`, state: "running" }));
    const { asked, notices, streams, pass } = fleet(jobs);
    const count = (path: string) => asked.filter((entry) => entry.path === `/addons/git${path}`).length;
    await pass(8000);
    expect(streams).toEqual([]);
    expect([count("/api/jobs"), count("/api/view")]).toEqual([2, 0]);
    for (const job of jobs.slice(0, 30)) job.state = "done";
    await pass(4000);
    expect([count("/api/jobs"), count("/api/view")]).toEqual([3, 1]);
    for (const job of jobs.slice(30)) job.state = "done";
    jobs[39] = { ...jobs[39]!, state: "failed", error: "the fetch failed" };
    await pass(60_000);
    expect([count("/api/jobs"), count("/api/view")]).toEqual([4, 2]);
    expect(notices).toEqual(["ok: 30 deployments completed.", "error: Deployment failed for site39.example.com: the fetch failed"]);
  });

  test("one started later is followed again after the others ended", async () => {
    const jobs: Job[] = [];
    const { api, asked, notices, pass } = fleet(jobs);
    await pass(60_000);
    expect(asked).toEqual([]);
    for (const id of ["a", "b"]) {
      jobs.push({ id, domain: `${id}.example.com`, state: "done" });
      api.followGitJob(id);
      await pass(60_000);
    }
    expect(notices).toEqual(["ok: Deployment completed for a.example.com.", "ok: Deployment completed for b.example.com."]);
    expect(asked).toHaveLength(4);
  });

  test("one started while the list is on its way is followed until its own end", async () => {
    const jobs: Job[] = [{ id: "a", domain: "a.example.com", state: "done" }];
    const { api, notices, pass } = fleet(jobs, () => {
      if (jobs.length > 1) return;
      const body = { ok: true, jobs: [...jobs] };
      jobs.push({ id: "b", domain: "b.example.com", state: "running" });
      api.followGitJob("b");
      return { body };
    });
    api.followGitJob("a");
    await pass(8000);
    jobs[1]!.state = "done";
    await pass(4000);
    expect(notices).toEqual(["ok: Deployment completed for a.example.com.", "ok: Deployment completed for b.example.com."]);
  });

  test("one started after signing in again is followed", async () => {
    const jobs: Job[] = [{ id: "a", domain: "a.example.com", state: "running" }];
    let signedOut = true;
    const { api, asked, notices, pass } = fleet(jobs, () => signedOut ? { url: "/login", body: null } : undefined);
    await pass(60_000);
    expect(asked).toHaveLength(1);
    signedOut = false;
    jobs[0]!.state = "done";
    jobs.push({ id: "b", domain: "b.example.com", state: "done" });
    api.followGitJob("b");
    await pass(4000);
    expect(notices).toEqual(["error: Your panel session ended. Reload the page to sign in again.", "ok: 2 deployments completed."]);
  });

  test("their list names each job's outcome only, and only to an administrator", async () => {
    spyOn(gitService, "listJobs").mockResolvedValue([{
      id: "20260917T110500Z-ab12cd", kind: "deploy", domain: "www.example.com", startedBy: "push", state: "done", step: "", error: "",
      createdAt: "", startedAt: "", finishedAt: "", result: null,
    }]);
    const reply = await gitHandle(request("/api/jobs"), "/api/jobs", undefined, undefined, ADMIN_AUTH);
    expect(await reply.json()).toEqual({ ok: true, jobs: [{ id: "20260917T110500Z-ab12cd", domain: "www.example.com", state: "done", step: "", error: "" }] });
    const manager = { user: "manager", roles: ["ROLE_SITE_MANAGER"] };
    expect((await gitHandle(request("/api/jobs"), "/api/jobs", undefined, undefined, manager)).status).toBe(403);
  });
});
