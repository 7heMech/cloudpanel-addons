import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { ADMIN_AUTH, appRequest as request } from "./app-request";
import { handle as instaticHandle } from "../addons/instatic/app/index";
import { instaticService, type InstanceView } from "../addons/instatic/app/service";
import * as tags from "../addons/instatic/app/tags";
import { dashboardView as instaticView } from "../addons/instatic/app/views";

afterEach(() => mock.restore());

describe("Instatic dashboard replies", () => {
  const instances: InstanceView[] = [{
    domain: "pages.example.com", port: 39000, tag: "0.0.19", siteUser: "pages",
    createdAt: "", state: "running",
  }];
  const available = { tags: ["0.0.19"], latest: "0.0.19", source: "releases" as const };

  for (const verb of ["start", "stop", "restart", "recreate", "update", "delete"]) {
    test(`${verb} returns the same dashboard as GET`, async () => {
      spyOn(instaticService, "listInstancesOrThrow").mockResolvedValue(instances);
      spyOn(instaticService, "listJobs").mockResolvedValue([]);
      spyOn(tags, "listAvailableTags").mockResolvedValue(available);
      const method = verb === "update" ? "updateInstance" : verb === "delete" ? "deleteInstance" : "lifecycle";
      spyOn(instaticService, method).mockResolvedValue({ ok: true, data: { domain: instances[0]!.domain } } as never);
      const path = `/api/instances/pages.example.com/${verb}`;
      const response = await instaticHandle(request(path, "POST", verb === "update" ? { tag: "0.0.19" } : undefined), path, undefined, undefined, ADMIN_AUTH);
      const body = await response.json() as { html: string; data: { domain: string } };
      expect(response.status).toBe(200);
      expect(body.html).toBe(instaticView(instances, available, []));
      expect(body.data.domain).toBe("pages.example.com");
      const page = await (await instaticHandle(request("/"), "/", undefined, undefined, ADMIN_AUTH)).text();
      expect(page).toContain(body.html);
    });
  }

  test("a list that fails after a change leaves the page as it is rather than empty", async () => {
    spyOn(instaticService, "listInstancesOrThrow").mockRejectedValue(new Error("action unavailable"));
    spyOn(instaticService, "listJobs").mockResolvedValue([]);
    spyOn(tags, "listAvailableTags").mockResolvedValue(available);
    spyOn(instaticService, "lifecycle").mockResolvedValue({ ok: true, data: { domain: instances[0]!.domain } } as never);
    const path = "/api/instances/pages.example.com/stop";
    const body = await (await instaticHandle(request(path, "POST"), path, undefined, undefined, ADMIN_AUTH)).json() as { ok: boolean; html?: string };
    expect(body.ok).toBe(true);
    expect(body.html).toBeUndefined();
  });

  test("failure retains rollback details and skips rendering; CSRF still guards actions", async () => {
    const read = spyOn(instaticService, "listInstancesOrThrow");
    const result = { ok: false, error: "rolled back", data: { restoredTag: "0.0.18", logs: "container failed" } };
    const change = spyOn(instaticService, "updateInstance").mockResolvedValue(result as never);
    const path = "/api/instances/pages.example.com/update";
    const response = await instaticHandle(request(path, "POST", { tag: "0.0.19" }), path, undefined, undefined, ADMIN_AUTH);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(result);
    expect((await instaticHandle(request(path, "POST", { tag: "0.0.19" }, false), path, undefined, undefined, ADMIN_AUTH)).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(change).toHaveBeenCalledTimes(1);
  });
});

test("a site whose container is not as recorded says that it stays in Docker", () => {
  const site: InstanceView = { domain: "pages.example.com", port: 39000, tag: "1.1.0", siteUser: "pages", createdAt: "", state: "running", docker: true };
  const available = { tags: ["1.1.0"], latest: "1.1.0", source: "releases" as const };
  const newer = { tags: ["1.2.0", "1.1.0"], latest: "1.2.0", source: "releases" as const };
  const plain = instaticView([site], available, []);
  expect(plain).not.toContain("stays in Docker");
  const version = instaticView([{ ...site, containerChange: "version" }], newer, []);
  expect(version).toContain(", stays in Docker: its container runs another version</td>");
  // Neither can go well for a container that is not replaced, so the row has the way out instead.
  const data = instaticView([{ ...site, containerChange: "data" }], newer, []);
  expect(data).toContain(", stays in Docker: its container keeps its data elsewhere</td>");
  expect(data).toContain("docker rm -f instatic-pages.example.com");
  for (const offered of ["askUpdate('pages", "'recreate')", "takeSnapshot('pages", "askDelete('pages", "data-behind"]) expect([version.includes(offered), data.includes(offered)], offered).toEqual([true, false]);
});

describe("the New site page", () => {
  test("reads only the version list, so it cannot fail on a port lookup", async () => {
    const list = spyOn(instaticService, "listInstances");
    const strict = spyOn(instaticService, "listInstancesOrThrow");
    const snapshot = spyOn(instaticService, "snapshot");
    spyOn(tags, "listAvailableTags").mockResolvedValue({ tags: ["0.0.19"], latest: "0.0.19", source: "releases" });
    const response = await instaticHandle(request("/new"), "/new", undefined, undefined, ADMIN_AUTH);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('id="port"');
    for (const spy of [list, strict, snapshot]) expect(spy).not.toHaveBeenCalled();
  });
});

describe("an unreachable GitHub", () => {
  test("is asked once a minute, not once a page", async () => {
    tags.resetTagCache();
    let calls = 0;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      calls++;
      throw new Error("offline");
    }) as unknown as typeof fetch);
    spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await tags.listAvailableTags()).source).toBe("fallback");
      expect((await tags.listAvailableTags()).latest).toBeNull();
      expect(calls).toBe(1);
    } finally {
      fetchSpy.mockRestore();
      tags.resetTagCache();
    }
  });
});

describe("updates as jobs", () => {
  const instance: InstanceView = { domain: "pages.example.com", port: 39000, tag: "0.0.18", siteUser: "pages", createdAt: "", state: "running" };
  const available = { tags: ["0.0.19", "0.0.18"], latest: "0.0.19", source: "releases" as const };
  const job = {
    id: "20261025T120000Z-ab12cd", kind: "update" as const, domain: "pages.example.com", port: 39000, tag: "0.0.19", fromTag: "0.0.18",
    tls: false, state: "running" as const, step: "waiting for health check", createdAt: "2026-10-25T12:00:00Z",
  };

  test("a running update shows on its row, which cannot be selected meanwhile", () => {
    const html = instaticView([instance], available, [job]);
    expect(html).toContain("Updating");
    expect(html).toContain("waiting for health check");
    expect(html).toMatch(/aria-label="Select pages\.example\.com" disabled/);
    expect(html).toContain('data-working');
    expect(html).not.toContain("askUpdate('pages.example.com'");
  });

  test("a rolled-back update is named on the row until another replaces it", () => {
    const html = instaticView([instance], available, [{ ...job, state: "failed", step: "" }]);
    expect(html).toContain("Update to 0.0.19 failed");
    expect(html).not.toContain("data-working");
  });

  test("a bulk update starts one job a site and names any it could not start", async () => {
    spyOn(instaticService, "listInstancesOrThrow").mockResolvedValue([instance]);
    spyOn(instaticService, "listJobs").mockResolvedValue([]);
    spyOn(tags, "listAvailableTags").mockResolvedValue(available);
    const update = spyOn(instaticService, "updateInstance").mockImplementation(async (domain) =>
      domain === "pages.example.com" ? { ok: true, data: { job: job.id } } : { ok: false, error: "no such instance" });
    const path = "/api/bulk";
    const response = await instaticHandle(request(path, "POST", { verb: "update", tag: "0.0.19", domains: ["pages.example.com", "gone.example.com"] }), path, undefined, undefined, ADMIN_AUTH);
    const body = await response.json() as { data: { done: string[]; failed: { domain: string; error: string }[] }; html: string };
    expect(update).toHaveBeenCalledTimes(2);
    expect(body.data.done).toEqual(["pages.example.com"]);
    expect(body.data.failed).toEqual([{ domain: "gone.example.com", error: "no such instance" }]);
    expect(body.html).toContain("instatic-sites");
    expect((await instaticHandle(request(path, "POST", { verb: "delete", domains: ["pages.example.com"] }), path, undefined, undefined, ADMIN_AUTH)).status).toBe(400);
  });
});

describe("snapshots and deletions as jobs", () => {
  const instance: InstanceView = { domain: "pages.example.com", port: 39000, tag: "0.0.18", siteUser: "pages", createdAt: "", state: "running" };
  const available = { tags: ["0.0.19", "0.0.18"], latest: "0.0.19", source: "releases" as const };
  const job = (kind: "snapshot" | "delete" | "update", state: "running" | "failed" | "done", createdAt = "2026-10-25T12:00:00Z") => ({
    id: `20261025T120000Z-${kind}`, kind, domain: "pages.example.com", port: 39000, tag: kind === "update" ? "0.0.19" : "0.0.18", tls: false, state, step: "working", createdAt,
  });

  test("each shows on its site's row while it runs and when it failed, never as a creation", () => {
    for (const [kind, running, failed] of [["snapshot", "Taking snapshot", "Snapshot failed"], ["delete", "Deleting", "Delete failed"]] as const) {
      const html = instaticView([instance], available, [job(kind, "running")]);
      expect(html).toContain(running);
      expect(html).toContain("data-working");
      expect(html).toMatch(/aria-label="Select pages\.example\.com" disabled/);
      expect(html).not.toContain(">View</a>");
      // Root would refuse these until the job ends.
      expect(html).not.toMatch(/askDelete|askStop|askUpdate|takeSnapshot|act\('/);
      expect(html).toContain("showLogs('pages.example.com'");
      expect(instaticView([instance], available, [job(kind, "failed")])).toContain(failed);
      expect(instaticView([], available, [job(kind, "failed")])).not.toContain("pages.example.com");
    }
  });

  test("a job that runs is shown over one that failed within the same second, whichever is listed first", () => {
    const jobs = [job("snapshot", "failed"), job("update", "running")];
    for (const listed of [jobs, jobs.toReversed()]) {
      const html = instaticView([instance], available, listed);
      expect(html).toContain("Updating");
      expect(html).not.toMatch(/Snapshot failed|askDelete/);
    }
  });

  test("a later snapshot does not hide that an update was rolled back", () => {
    expect(instaticView([instance], available, [job("update", "failed"), job("snapshot", "done", "2026-10-25T13:00:00Z")])).toContain("Update to 0.0.19 failed");
  });
});
