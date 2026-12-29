// A site deleted in CloudPanel leaves the addon holding a job record or a
// running container for something the panel no longer serves. Both addons say
// so the same way, from the same two sources: a live panelSite answer when the
// action could supply one, and the panel snapshot otherwise.
//
// The snapshot is the awkward half. It is rewritten every fifteen minutes, so
// a site created since is absent from it for reasons that have nothing to do
// with deletion, and a snapshot old enough to be stale cannot be trusted to
// report an absence at all.
import { describe, expect, test } from "bun:test";
import { dashboardView } from "../addons/instatic/app/views";
import type { InstanceView } from "../addons/instatic/app/service";
import { isSiteMissing, jobsView, jobView } from "../addons/stager/app/views";
import type { JobView } from "../addons/stager/app/service";

const SNAP_TIME = "2026-09-09T10:00:00Z";
const TAGS = { tags: ["0.0.18"], source: "registry" as const, latest: "0.0.18" };

const JOB: JobView = {
  id: "20260909T100000Z-112233",
  kind: "clone",
  source: "prod.example.com",
  target: "stg.example.com",
  port: 0,
  state: "done",
  step: "",
  createdAt: "2026-09-09T09:00:00Z",
  startedAt: "2026-09-09T09:00:01Z",
  finishedAt: "2026-09-09T09:05:00Z",
  error: "",
  result: {
    siteType: "php",
    siteUser: "stg-user",
    phpVersion: "",
    vhostCarried: false,
    vhostTemplate: "Generic",
    database: null,
    instatic: null,
    notes: [],
  },
};

const INSTANCE: InstanceView = {
  domain: "inst.example.com",
  port: 39001,
  tag: "0.0.18",
  container: "instatic-inst.example.com",
  siteUser: "inst_user",
  createdAt: "2026-09-09T09:00:00Z",
  state: "running",
};

const PROD_ONLY = [{ domain: "prod.example.com", user: "prod-user", type: "php" }];
const WITH_STAGING = [...PROD_ONLY, { domain: "stg.example.com", user: "stg-user", type: "php" }];

describe("a stager job's staging site", () => {
  test("is missing when a newer snapshot does not list it", () => {
    expect(isSiteMissing(JOB, 120, PROD_ONLY, SNAP_TIME)).toBe(true);
  });

  test("is not missing when the snapshot lists it", () => {
    expect(isSiteMissing(JOB, 120, WITH_STAGING, SNAP_TIME)).toBe(false);
  });

  test("is not missing when the clone finished after the snapshot was taken", () => {
    expect(isSiteMissing(JOB, 120, PROD_ONLY, "2026-09-09T09:02:00Z")).toBe(false);
  });

  test("is not missing on the word of a snapshot older than an hour", () => {
    expect(isSiteMissing(JOB, 3601, PROD_ONLY, SNAP_TIME)).toBe(false);
  });

  test("is not missing while the job has not finished", () => {
    for (const state of ["running", "queued", "failed"] as const) {
      expect(isSiteMissing({ ...JOB, state }, 120, PROD_ONLY, SNAP_TIME), state).toBe(false);
    }
  });

  // A live answer from the action outranks the snapshot in both directions.
  test("follows a live panelSite answer over the snapshot", () => {
    expect(isSiteMissing({ ...JOB, panelSite: false }, 10, WITH_STAGING, SNAP_TIME)).toBe(true);
    expect(isSiteMissing({ ...JOB, panelSite: true }, 10, [], SNAP_TIME)).toBe(false);
  });
});

describe("the stager's pages", () => {
  test("badge a missing site once", () => {
    const html = jobsView([JOB], 120, PROD_ONLY, SNAP_TIME);
    expect(html.match(/>Deleted</g)?.length).toBe(1);
  });

  test("date a job by its end, or by its start while it has none, and never as the day the site was deleted", () => {
    const row = (over: Partial<typeof JOB>) => jobsView([{ ...JOB, createdAt: "2025-09-15T23:59:00Z", startedAt: "2025-09-16T00:01:00Z", finishedAt: "2025-09-17T00:01:00Z", ...over }], 120, WITH_STAGING, SNAP_TIME);
    expect(row({})).toInclude('>Done</span> <span title="Finished 2025-09-17 00:01 UTC">Sep 17, 2025</span>');
    expect(row({ kind: "promote" })).toInclude('>Promoted</span> <span title="Finished 2025-09-17 00:01 UTC">');
    expect(row({ state: "failed", finishedAt: "" })).toInclude('>Failed</span> <span title="Started 2025-09-16 00:01 UTC">Sep 16, 2025</span>');
    expect(row({ state: "failed", startedAt: "", finishedAt: "" })).toInclude('<span title="Started 2025-09-15 23:59 UTC">Sep 15, 2025</span>');
    expect(row({ panelSite: false })).toInclude('>Deleted</span>, cloned <span title="Finished 2025-09-17 00:01 UTC">');
  });

  test("say nothing when the site is present", () => {
    expect(jobsView([JOB], 120, WITH_STAGING, SNAP_TIME)).not.toInclude(">Deleted<");
  });

  test("drop the link to a site that is gone and say so once", () => {
    const html = jobView(JOB, "all good", 120, PROD_ONLY, SNAP_TIME);
    expect(html).toInclude("This staging site has been deleted from CloudPanel.");
    expect(html.match(/deleted/g)?.length).toBe(1);
    expect(html).not.toInclude('href="https://stg.example.com"');
  });

  test("link to a site that is there", () => {
    const html = jobView(JOB, "all good", 120, WITH_STAGING, SNAP_TIME);
    expect(html).toInclude('href="https://stg.example.com"');
    expect(html).not.toInclude("This staging site has been deleted from CloudPanel.");
  });
});

describe("the instatic dashboard", () => {
  // The action reads the panel database for every list, so its answer is the
  // only one: an unknown answer (null) is not a deleted site.
  test("badges an instance the panel no longer has and offers the cleanup", () => {
    const html = dashboardView([{ ...INSTANCE, panelSite: false }], TAGS);
    expect(html).toInclude("Deleted</span>");
    expect(html).toInclude("askDelete(");
    expect(html).not.toInclude('href="https://inst.example.com"');
  });

  test("links to an instance whose site is present or unknown", () => {
    for (const panelSite of [true, null]) {
      const html = dashboardView([{ ...INSTANCE, panelSite }], TAGS);
      expect(html).not.toInclude("deleted</span>");
      expect(html).toInclude('href="https://inst.example.com"');
    }
  });
});

describe("a finished job's page", () => {
  const promoted = (siteType: string, preserved: string[]) => jobView({ ...JOB, kind: "promote", result: {
    siteType, siteUser: "live", preserved, previousRoot: "/home/live/htdocs/.clp-stager-prev", databaseBackup: null, contentBackup: null, notes: [],
  } }, "");

  test("says uploads are not in the replaced files only when they were moved", () => {
    expect(promoted("php", ["wp-config.php", "public/wp-content/uploads"])).toInclude("uploads moved to its new files");
    expect(promoted("php", ["content/uploads"])).toInclude("uploads moved to its new files");
    expect(promoted("php", ["wp-config.php"])).not.toInclude("uploads moved");
  });

  test("leaves out the finish time a failed job does not have", () => {
    expect(jobView(JOB, "")).toInclude("<dt>Finished</dt>");
    expect(jobView({ ...JOB, state: "failed", finishedAt: "", result: null }, "")).not.toInclude("<dt>Finished</dt>");
  });
});
