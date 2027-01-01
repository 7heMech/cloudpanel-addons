import { getNextAvailablePort, readPanelSnapshot, type PanelSnapshot } from "../../../lib/snapshot-reader";
import { createAddonAction, type ActionResult, type GatewayStream } from "../../../lib/gateway-client";
import { watchGatewayJob, type JobWatcher } from "../../../lib/job-stream";
import type { ContainerChange } from "./container";
export { type ActionResult };

// create downloads a version and waits on a health check; recreate may snapshot
// and migrate a legacy instance into its site home.
const callAction = createAddonAction("instatic", {
  timeouts: { create: 300_000, update: 300_000, recreate: 300_000, delete: 180_000, snapshot: 120_000, "remove-docker": 240_000 },
  defaultTimeout: 60_000,
  maxBuffer: 8 * 1024 * 1024,
});

// Mirrors the action's validation for a useful UI message; the action is the
// boundary and re-checks.
const TAG_RE = /^\d+\.\d+\.\d+$/;

export function validateTag(t: unknown): string | null {
  return typeof t === "string" && TAG_RE.test(t) ? t : null;
}

/** A view of the action's meta.json files and what runs; the manager keeps no copy. */
export interface InstanceView {
  domain: string;
  port: number;
  tag: string;
  /** Still in a container an earlier release made. */
  docker?: boolean;
  /** What of that container is not as the site's record says, so the site is not moved. */
  containerChange?: ContainerChange | null;
  siteUser: string;
  createdAt: string;
  state: string;
  /** Whether the site can reach the mail bridge; a container that predates it cannot. */
  mail?: boolean;
  panelSite?: boolean | null;
}

export interface InstaticJobView {
  id: string;
  domain: string;
  port: number;
  tag: string;
  tls: boolean;
  /** What came of the certificate; absent on records written before it was kept. */
  certificate?: "issued" | "failed" | "none";
  /** Absent on records written before updates were jobs, which are creations. */
  kind?: "create" | "update" | "snapshot" | "delete" | "move";
  /** Where a finished snapshot or deletion put its archive. */
  archive?: string;
  fromTag?: string;
  state: "queued" | "running" | "done" | "failed" | "unknown";
  step: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  event?: string;
}

// Asking takes several commands, and a page repaints every few seconds while a job runs.
const LEFTOVER_TTL_MS = 60_000;
let leftover = { at: 0, state: "" };

export const instaticService = {
  async snapshot(): Promise<{ snap: PanelSnapshot; ageSeconds: number }> {
    return readPanelSnapshot();
  },

  async listInstances(): Promise<InstanceView[]> {
    const res = await callAction<{ instances: InstanceView[] }>("list", []);
    if (!res.ok) {
      console.error("[instatic] could not list instances:", res.error);
      return [];
    }
    return res.data?.instances ?? [];
  },

  /** For the port allocator, where an empty list would hand out a port already in use. */
  async listInstancesOrThrow(): Promise<InstanceView[]> {
    const res = await callAction<{ instances: InstanceView[] }>("list", []);
    if (!res.ok) throw new Error(res.error ?? "the Instatic action could not list instances");
    return res.data?.instances ?? [];
  },

  /**
   * @throws If existing instances or panel allocations cannot be read, or no
   * reserved port is free.
   */
  async createInstance(
    domain: string,
    tag: string,
    tls = false,
    isAsync = false
  ): Promise<ActionResult<{ job?: string; domain?: string; port?: number; siteUser?: string }>> {
    const existing = await this.listInstancesOrThrow();
    if (existing.some((i) => i.domain === domain)) {
      return { ok: false, error: `an instance for ${domain} already exists` };
    }

    // A proposal, not a reservation: the action re-checks the port under a lock.
    const { snap } = await this.snapshot();
    const port = getNextAvailablePort(snap, existing.map((i) => i.port));
    const args = [
      "--domain", domain,
      "--port", String(port),
      "--tag", tag,
      "--tls", tls ? "yes" : "no",
    ];
    if (isAsync) args.push("--async");
    return callAction<{ job?: string; domain?: string; port?: number; siteUser?: string }>("create", args);
  },

  async getJob(id: string): Promise<ActionResult<{ job: InstaticJobView; log: string }>> {
    return callAction<{ job: InstaticJobView; log: string }>("job", ["--job", id]);
  },

  watchJob(id: string, handlers: Parameters<JobWatcher<InstaticJobView>>[1]): GatewayStream {
    return watchGatewayJob<InstaticJobView>("instatic", id, handlers);
  },

  async listJobs(): Promise<InstaticJobView[]> {
    const res = await callAction<{ jobs: InstaticJobView[] }>("jobs", []);
    if (!res.ok) {
      console.error("[instatic] could not list jobs:", res.error);
      return [];
    }
    return res.data?.jobs ?? [];
  },

  async updateInstance(domain: string, tag: string): Promise<ActionResult<{ job?: string }>> {
    return callAction<{ job?: string }>("update", ["--domain", domain, "--tag", tag, "--async"]);
  },

  /** `recreate` makes the site's unit and settings anew at the recorded version, off Docker if it was in it. */
  async lifecycle(domain: string, verb: "start" | "stop" | "restart" | "recreate"): Promise<ActionResult> {
    return callAction(verb, ["--domain", domain]);
  },

  async deleteInstance(domain: string): Promise<ActionResult<{ job?: string }>> {
    return callAction<{ job?: string }>("delete", ["--domain", domain, "--confirm", domain, "--async"]);
  },

  async snapshotInstance(domain: string): Promise<ActionResult<{ job?: string }>> {
    return callAction<{ job?: string }>("snapshot", ["--domain", domain, "--async"]);
  },

  /** What is left of the Docker earlier releases installed. "" when it cannot be read, which offers nothing. */
  async dockerLeftover(): Promise<string> {
    if (Date.now() - leftover.at < LEFTOVER_TTL_MS) return leftover.state;
    const res = await callAction<{ state: string }>("docker", []);
    leftover = { at: Date.now(), state: res.ok ? res.data?.state ?? "" : "" };
    return leftover.state;
  },

  async settleDocker(remove: boolean): Promise<ActionResult> {
    leftover.at = 0;
    return callAction(remove ? "remove-docker" : "keep-docker", []);
  },

  async getLogs(domain: string): Promise<ActionResult<{ logs: string }>> {
    return callAction<{ logs: string }>("logs", ["--domain", domain]);
  },
};
