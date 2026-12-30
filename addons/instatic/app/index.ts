
import { errorMessage } from "../../../lib/errors";
import { instaticService, validateTag } from "./service";
import { validateJobId } from "../../../lib/job-id";
import { layout, dashboardView, newInstanceView, jobView, type InstaticDashboardOptions } from "./views";
import {
  actionReply, authContext, decodedExactDomain, errorBlock, guardMutation, htmlResponse, jsonResponse,
  newCsrfToken, readBody, readMutation, safeDecodePathSegment, validateExactDomain, type RequestAuth,
} from "../../../lib/app-http";
import { listAvailableTags } from "./tags";
import { jobApiRoute } from "../../../lib/job-stream";

async function dashboard(options: InstaticDashboardOptions): Promise<string> {
  const [instances, jobs, available, docker] = await Promise.all([
    instaticService.listInstancesOrThrow(),
    instaticService.listJobs(),
    listAvailableTags(),
    options.admin ? instaticService.dockerLeftover() : "",
  ]);
  return dashboardView(instances, available, jobs, { ...options, dockerUnused: docker === "unused" });
}

/** A change that landed is reported as landed, even when redrawing the list afterwards fails. */
async function change(result: { ok: boolean }, options: InstaticDashboardOptions): Promise<Response> {
  if (!result.ok) return jsonResponse(result, 400);
  const html = await dashboard(options).catch(() => undefined);
  return jsonResponse(html === undefined ? result : { ...result, html });
}

const JOB_TITLES = { create: "Creating", update: "Updating", snapshot: "Snapshot of", delete: "Deleting", move: "Moving" };

const MUTATING_VERBS = new Set(["start", "stop", "restart", "recreate", "delete", "snapshot", "update"]);

/** `path` has the mount prefix stripped: /addons/instatic/api/... arrives as /api/... . */
export async function handle(
  req: Request,
  path: string,
  updateNotice?: { current: string; latest: string } | null,
  _server?: unknown,
  auth?: RequestAuth | null,
): Promise<Response> {
  const method = req.method;
  const { admin, canWrite } = authContext(auth ?? null);
  // Creating or deleting an Instatic site creates or removes a CloudPanel site.
  const canCreate = canWrite && (admin || Boolean(auth?.roles.includes("ROLE_SITE_MANAGER")));
  const viewOpts: InstaticDashboardOptions = { admin, canWrite, canCreate, canDelete: canCreate };
  const page = (title: string, content: string) => layout(title, content, { notice: updateNotice, admin });

  // What a job page polls while the manager restarts (JOB_WATCH_JS). It
  // reports nothing about instances.
  if (path === "/health") return jsonResponse({ ok: true, service: "instatic-manager" });

  if (method === "GET" && (path === "/" || path === "/new")) {
    const csrf = newCsrfToken();
    try {
      if (path === "/") return htmlResponse(page("Instatic CMS", await dashboard(viewOpts)), { csrf });
      if (!canCreate) {
        return htmlResponse(
          page("Access denied", errorBlock("Creating new Instatic sites requires Site Manager or Administrator access with Site Write.")),
          { status: 403, csrf },
        );
      }
      const fromNewSite = new URL(req.url).searchParams.get("from") === "new-site";
      return htmlResponse(page("New Instatic site", newInstanceView(await listAvailableTags(), fromNewSite)), { csrf });
    } catch (err) {
      return htmlResponse(page("Error", errorBlock(err)), { status: 500, csrf });
    }
  }

  const jobPage = path.match(/^\/jobs\/([^/]+)$/);
  if (method === "GET" && jobPage) {
    const decoded = safeDecodePathSegment(jobPage[1]!);
    if (decoded === null) return new Response("Bad request", { status: 400 });
    const id = validateJobId(decoded);
    if (!id) return new Response("Not found", { status: 404 });
    const res = await instaticService.getJob(id);
    if (!res.ok || !res.data) return new Response("Job not found", { status: 404 });
    const job = res.data.job;
    return htmlResponse(page(`${JOB_TITLES[job.kind ?? "create"]} ${job.domain}`, jobView(job, res.data.log)), { csrf: newCsrfToken() });
  }

  if (path === "/api/instances" && method === "GET") return jsonResponse({ ok: true, instances: await instaticService.listInstances() });

  if (path === "/api/instances" && method === "POST") {
    if (!canCreate) {
      return jsonResponse({ ok: false, error: "creating new Instatic sites requires Site Manager or Administrator with Site Write" }, 403);
    }
    const body = await readMutation(req);
    if (body instanceof Response) return body;
    const domain = validateExactDomain(body.domain);
    const tag = validateTag(body.tag);
    if (!domain) return jsonResponse({ ok: false, error: "domain is not a valid hostname" }, 400);
    if (!tag) return jsonResponse({ ok: false, error: "tag must be an exact version such as 0.0.18" }, 400);
    return actionReply(await instaticService.createInstance(domain, tag, body.tls === true, true), 202);
  }

  if (path === "/api/dashboard" && method === "GET") {
    try {
      return jsonResponse({ ok: true, html: await dashboard(viewOpts) });
    } catch (error) {
      return jsonResponse({ ok: false, error: errorMessage(error) }, 500);
    }
  }

  if (path === "/api/docker" && method === "POST") {
    if (!admin) return jsonResponse({ ok: false, error: "administrators only" }, 403);
    const body = await readMutation(req);
    if (body instanceof Response) return body;
    if (typeof body.remove !== "boolean") return jsonResponse({ ok: false, error: "remove must be true or false" }, 400);
    return change(await instaticService.settleDocker(body.remove), viewOpts);
  }

  // A site that fails is named rather than stopping the rest.
  if (path === "/api/bulk" && method === "POST") {
    if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, 403);
    const body = await readMutation(req);
    if (body instanceof Response) return body;
    const verb = body.verb;
    if (verb !== "update" && verb !== "restart") return jsonResponse({ ok: false, error: "verb must be update or restart" }, 400);
    const tag = verb === "update" ? validateTag(body.tag) : null;
    if (verb === "update" && !tag) return jsonResponse({ ok: false, error: "tag must be an exact version such as 0.0.18" }, 400);
    if (!Array.isArray(body.domains) || body.domains.length === 0 || body.domains.length > 500) {
      return jsonResponse({ ok: false, error: "choose between 1 and 500 sites" }, 400);
    }
    const domains = body.domains.map((domain) => validateExactDomain(domain));
    if (domains.some((domain) => !domain)) return jsonResponse({ ok: false, error: "a domain is not a valid hostname" }, 400);
    const done: string[] = [];
    const failed: { domain: string; error: string }[] = [];
    for (const domain of domains as string[]) {
      const res = verb === "update" ? await instaticService.updateInstance(domain, tag!) : await instaticService.lifecycle(domain, "restart");
      if (res.ok) done.push(domain);
      else failed.push({ domain, error: res.error ?? "failed" });
    }
    return change({ ok: true, data: { done, failed } } as { ok: boolean }, viewOpts);
  }

  if (path === "/api/jobs" && method === "GET") return jsonResponse({ ok: true, jobs: await instaticService.listJobs() });

  const jobApi = await jobApiRoute({
    req, path, method, addon: "instatic",
    getJob: (jobId) => instaticService.getJob(jobId),
    watchJob: (jobId, handlers) => instaticService.watchJob(jobId, handlers),
  });
  if (jobApi) return jobApi;

  const m = path.match(/^\/api\/instances\/([^/]+)\/([a-z-]+)$/);
  if (m) {
    const domain = decodedExactDomain(m[1]!);
    const verb = m[2]!;
    if (!domain) return jsonResponse({ ok: false, error: "domain is not a valid hostname" }, 400);

    if (verb === "logs" && method === "GET") return actionReply(await instaticService.getLogs(domain));

    if (MUTATING_VERBS.has(verb) && method === "POST") {
      if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, 403);
      const blocked = guardMutation(req);
      if (blocked) return blocked;

      switch (verb) {
        case "start":
        case "stop":
        case "restart":
        case "recreate":
          return change(await instaticService.lifecycle(domain, verb), viewOpts);
        case "snapshot":
          return change(await instaticService.snapshotInstance(domain), viewOpts);
        case "delete":
          if (!canCreate) return jsonResponse({ ok: false, error: "deleting Instatic sites requires Site Manager or Administrator" }, 403);
          return change(await instaticService.deleteInstance(domain), viewOpts);
        case "update": {
          const body = await readBody(req);
          if (body instanceof Response) return body;
          const tag = validateTag(body.tag);
          if (!tag) return jsonResponse({ ok: false, error: "tag must be an exact version such as 0.0.18" }, 400);
          return change(await instaticService.updateInstance(domain, tag), viewOpts);
        }
      }
    }

    return jsonResponse({ ok: false, error: `unsupported ${method} on ${verb}` }, 405);
  }

  return jsonResponse({ ok: false, error: "not found" }, 404);
}
