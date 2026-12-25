import { errorMessage } from "../../../lib/errors";
import { stagerService, expandTarget, promoteBlocked } from "./service";
import { validateJobId } from "../../../lib/job-id";
import type { JobResult, JobView } from "./service";
import { layout, fragment, jobsView, mailCard, newCloneView, jobView, promoteView, siteStagingView } from "./views";
import {
  actionReply, authContext, errorBlock, htmlResponse, jsonResponse, newCsrfToken, readMutation, redirectResponse,
  safeDecodePathSegment, siteErrorStatus, validateExactDomain, type RequestAuth,
} from "../../../lib/app-http";
import { mountPath } from "../../../lib/mount";
import { getNextAvailablePort, type SanitizedSite } from "../../../lib/snapshot-reader";
// One way only: the Instatic addon knows nothing about this one.
import { instaticService } from "../../instatic/app/service";
import { jobApiRoute } from "../../../lib/job-stream";
import { embedRedirect } from "../../../lib/shadow-embed";
import { effectiveAddonAccess, primaryDelegatedRole, readAccessPolicy } from "../../../lib/delegated-access";

/**
 * A clone may reserve a port while the panel-data request runs. A failed clone
 * was rolled back, so its port is free.
 */
function portsSinceSnapshot(jobs: JobView[], snapshotTakenAt: string): number[] {
  const taken = Number(Date.parse(snapshotTakenAt));
  return jobs
    .filter((j) => j.port > 0 && j.state !== "failed")
    .filter((j) => {
      if (j.state === "queued" || j.state === "running") return true;
      const finished = Number(Date.parse(j.finishedAt));
      return Number.isNaN(finished) || Number.isNaN(taken) || finished >= taken;
    })
    .map((j) => j.port);
}

/**
 * The action validates its arguments before it reads stdin, so an oversized
 * field would be written into an unread pipe; anything past the 64 KiB pipe
 * buffer then fails the write with EPIPE on a stream tick no request promise
 * can catch, killing the process that serves every addon.
 *
 * 254 is the longest email address (RFC 5321) and what `validateEmail` allows,
 * 32 is the top of `validateMfa`'s range, and 256 is generous for a password
 * while staying far clear of the buffer.
 */
const MAX_EMAIL = 254;
const MAX_PASSWORD = 256;
const MAX_MFA = 32;
/** A newline in a credential would arrive at the action binary as a shorter one. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const INSTATIC_WRITE_REQUIRED = "Cloning or promoting Instatic sites also requires Instatic CMS Site Write access";

async function snapshotOrEmpty(): Promise<{ sites: SanitizedSite[]; age: number; takenAt: string }> {
  const snapshot = await stagerService.snapshot().catch(() => null);
  return {
    sites: snapshot?.snap.sites ?? [],
    age: snapshot?.ageSeconds ?? Infinity,
    takenAt: snapshot?.snap.updatedAt ?? "",
  };
}

function validateInstaticAccount(
  action: "cloning" | "promoting",
  what: string,
  email: unknown,
  password: unknown,
  code: unknown,
  strictCodeType: boolean,
): { email: string; password: string; mfaCode?: string } | Response {
  if (typeof email !== "string" || !email.trim()) {
    return jsonResponse({ ok: false, error: `${action} an Instatic site needs the ${what} admin email address` }, 400);
  }
  if (email.length > MAX_EMAIL) return jsonResponse({ ok: false, error: "that email address is too long" }, 400);
  if (typeof password !== "string" || !password) {
    return jsonResponse({ ok: false, error: `${action} an Instatic site needs the ${what} admin password` }, 400);
  }
  if (password.length > MAX_PASSWORD) {
    return jsonResponse({ ok: false, error: `the password may be at most ${MAX_PASSWORD} characters` }, 400);
  }
  // Rejected, not trimmed: a newline would arrive on stdin as a shorter
  // password, a 401 that spends the production account's lockout budget.
  if (CONTROL_CHARS.test(password)) {
    return jsonResponse({ ok: false, error: "the password may not contain a newline or a control character" }, 400);
  }
  if (strictCodeType && code !== undefined && typeof code !== "string") {
    return jsonResponse({ ok: false, error: "that authentication code is not a string" }, 400);
  }
  const mfa = typeof code === "string" ? code.trim() : "";
  if (mfa.length > MAX_MFA) return jsonResponse({ ok: false, error: "that authentication code is too long" }, 400);
  return { email: email.trim().toLowerCase(), password, ...(mfa ? { mfaCode: mfa } : {}) };
}

/** `path` has the mount prefix stripped: /addons/stager/api/... arrives as /api/... . */
export async function handle(
  req: Request,
  path: string,
  updateNotice?: { current: string; latest: string } | null,
  _server?: unknown,
  auth?: RequestAuth | null,
): Promise<Response> {
  const url = new URL(req.url);
  const method = req.method;
  const { admin, canWrite, tabs } = authContext(auth ?? null);
  const siteManager = Boolean(auth?.roles.includes("ROLE_SITE_MANAGER"));

  // What a job page polls while the manager restarts (JOB_WATCH_JS). It
  // reports nothing about any site.
  if (path === "/health") return jsonResponse({ ok: true, service: "stager-manager" });

  // Stager creates CloudPanel sites, so CloudPanel Users may never reach it.
  if (!admin && !siteManager) {
    return jsonResponse({ ok: false, error: "Stager is only available to Site Managers and Administrators" }, 403);
  }
  // An Instatic site's clone or promote is also Instatic work, so it needs that addon's Site Write too.
  const canWriteInstatic = () => admin
    || effectiveAddonAccess(readAccessPolicy(), primaryDelegatedRole(auth?.roles), auth?.user ?? "", "instatic").level === "write";
  const renderPage = (title: string, content: string, site?: Parameters<typeof layout>[2]["site"]) =>
    layout(title, content, { notice: updateNotice, site, admin });

  const renderSiteStaging = async (domain: string) => {
    const [page, snap] = await Promise.all([stagerService.sitePage(domain), snapshotOrEmpty()]);
    return {
      title: `Staging: ${domain}`,
      content: siteStagingView(page.context.domain, page.jobs, page.clonable, snap.age, snap.sites, snap.takenAt, { canWrite }),
      context: page.context,
    };
  };

  if (method === "GET" && path === "/") {
    const csrf = newCsrfToken();
    const selected = url.searchParams.get("domain");
    if (!selected && !admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const redirect = embedRedirect(selected, url, "stager", true);
    if (redirect) return redirect;
    if (selected) {
      const domain = validateExactDomain(selected);
      if (!domain) return htmlResponse(renderPage("Invalid site", errorBlock("That is not a valid hostname.")), { status: 400, csrf });
      try {
        const page = await renderSiteStaging(domain);
        return htmlResponse(renderPage(page.title, page.content, { ...page.context, ...tabs }), { csrf });
      } catch (err) {
        return htmlResponse(renderPage("Staging", errorBlock(err)), { status: siteErrorStatus(errorMessage(err), /Site Manager/i), csrf });
      }
    }
    try {
      const [jobs, snap, mail] = await Promise.all([stagerService.listJobs(), snapshotOrEmpty(), stagerService.copyMail()]);
      return htmlResponse(renderPage("Staging clones", jobsView(jobs, snap.age, snap.sites, snap.takenAt, mail)), { csrf });
    } catch (err) {
      return htmlResponse(renderPage("Error", errorBlock(err)), { status: 500, csrf });
    }
  }

  if (method === "GET" && path === "/fragment") {
    const csrf = newCsrfToken();
    const domain = validateExactDomain(url.searchParams.get("domain") ?? "");
    if (!domain) return jsonResponse({ ok: false, error: "that is not a valid hostname" }, 400);
    try {
      const page = await renderSiteStaging(domain);
      return jsonResponse(fragment(page.title, page.content), { csrf });
    } catch (err) {
      const message = errorMessage(err);
      return jsonResponse({ ok: false, error: message }, siteErrorStatus(message, /Site Manager/i));
    }
  }

  // The injected button lands here with its site, which is untrusted: the
  // action looks it up in the panel's own site table.
  if (method === "GET" && path === "/new") {
    const csrf = newCsrfToken();
    if (!canWrite) {
      return htmlResponse(renderPage("Access denied", errorBlock("Creating a staging site requires Site Write access to Stager.")), { status: 403, csrf });
    }
    try {
      const instaticAllowed = canWriteInstatic();
      const raw = url.searchParams.get("source");
      const sites = await stagerService.listSites();
      const allowed = sites.filter((site) => instaticAllowed || site.siteType !== "reverse-proxy");
      if (!raw) return htmlResponse(renderPage("New staging site", newCloneView(null, allowed, undefined, admin)), { csrf });
      const source = validateExactDomain(raw.toLowerCase());
      if (!source) return htmlResponse(renderPage("New staging site", newCloneView(null, allowed, "That is not a valid hostname.", admin)), { status: 400, csrf });
      // The listing applies every gate the action does, so a source it leaves
      // out is one a clone would refuse; describe says which gate.
      const summary = sites.find((site) => site.domain === source);
      if (!summary) {
        const detail = await stagerService.describe(source);
        return htmlResponse(renderPage("New staging site", newCloneView(null, allowed, detail.error ?? `Cannot clone ${source}.`, admin)), { status: 400, csrf });
      }
      if (summary.siteType === "reverse-proxy" && !instaticAllowed) {
        return htmlResponse(renderPage("New staging site", newCloneView(null, allowed, INSTATIC_WRITE_REQUIRED, admin)), { status: 403, csrf });
      }
      return htmlResponse(renderPage(`Clone ${source}`, newCloneView(summary, [], undefined, admin)), { csrf });
    } catch (err) {
      return htmlResponse(renderPage("Error", errorBlock(err)), { status: 500, csrf });
    }
  }

  const jobPage = path.match(/^\/jobs\/([^/]+)$/);
  if (method === "GET" && jobPage) {
    const csrf = newCsrfToken();
    const decoded = safeDecodePathSegment(jobPage[1]!);
    if (decoded === null) return htmlResponse(renderPage("Bad request", errorBlock("That address is not a valid job link.")), { status: 400, csrf });
    const id = validateJobId(decoded);
    if (!id) return htmlResponse(renderPage("Not found", errorBlock("No such job.")), { status: 404, csrf });
    const res = await stagerService.getJob(id);
    if (!res.ok || !res.data) return htmlResponse(renderPage("Not found", errorBlock(res.error ?? "No such job.")), { status: 404, csrf });
    const snap = await snapshotOrEmpty();
    const job = res.data.job;
    return htmlResponse(
      renderPage(
        job.kind === "promote" ? `Promote onto ${job.target}` : `Clone into ${job.target}`,
        jobView(job, res.data.log, snap.age, snap.sites, snap.takenAt, { canWrite, admin }),
      ),
      { csrf },
    );
  }

  // The pair of sites comes from the clone record, not the request, so a
  // promote can only put a staging site back onto the site it was cloned from.
  if (method === "GET" && path === "/promote") {
    const csrf = newCsrfToken();
    if (!canWrite) {
      return htmlResponse(renderPage("Access denied", errorBlock("Promoting a staging site requires Site Write access to Stager.")), { status: 403, csrf });
    }
    try {
      const id = validateJobId(url.searchParams.get("job") ?? "");
      if (!id) {
        if (admin) return redirectResponse(`${mountPath("stager")}/`);
        return htmlResponse(renderPage("Promote to live", errorBlock("Open a promote from the staging site's Staging tab.")), { status: 400, csrf });
      }
      const res = await stagerService.getJob(id);
      if (!res.ok || !res.data) return htmlResponse(renderPage("Not found", errorBlock(res.error ?? "No such job.")), { status: 404, csrf });
      const problem = promoteBlocked(res.data.job);
      if (problem) return htmlResponse(renderPage("Promote to live", promoteView(res.data.job, problem, admin)), { status: 400, csrf });
      if ((res.data.job.result as JobResult | null)?.siteType === "reverse-proxy" && !canWriteInstatic()) {
        return htmlResponse(renderPage("Promote to live", promoteView(res.data.job, INSTATIC_WRITE_REQUIRED, admin)), { status: 403, csrf });
      }
      return htmlResponse(renderPage(`Promote ${res.data.job.target}`, promoteView(res.data.job, undefined, admin)), { csrf });
    } catch (err) {
      return htmlResponse(renderPage("Error", errorBlock(err)), { status: 500, csrf });
    }
  }

  if (method === "GET" && path === "/api/sites") return jsonResponse({ ok: true, sites: await stagerService.listSites() });

  const jobApi = await jobApiRoute({
    req, path, method, addon: "stager",
    getJob: (jobId) => stagerService.getJob(jobId),
    watchJob: (jobId, handlers) => stagerService.watchJob(jobId, handlers),
  });
  if (jobApi) return jobApi;

  if (method === "POST" && path === "/api/mail") {
    if (!admin) return jsonResponse({ ok: false, error: "administrator role required" }, 403);
    const body = await readMutation(req);
    if (body instanceof Response) return body;
    const domain = validateExactDomain(typeof body.domain === "string" ? body.domain : null);
    if (!domain || typeof body.held !== "boolean") return jsonResponse({ ok: false, error: "that is not a staging copy and a choice" }, 400);
    const result = await stagerService.setCopyMail(domain, body.held);
    if (!result.ok || !result.data) return jsonResponse({ ok: false, error: result.error ?? "the change was not made" }, 400);
    return jsonResponse({ ok: true, html: mailCard(result.data.copies) });
  }

  if (method === "POST" && (path === "/api/promotions" || path === "/api/clones")) {
    if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, 403);
    const kind = path === "/api/promotions" ? "promote" : "clone";
    try {
      return await (kind === "promote" ? postPromote(req, canWriteInstatic()) : postClone(req, canWriteInstatic()));
    } catch (err) {
      const msg = errorMessage(err);
      console.error(`[stager] ${kind} request failed:`, msg);
      return jsonResponse({ ok: false, error: msg }, 500);
    }
  }

  return jsonResponse({ ok: false, error: "not found" }, 404);
}

async function postClone(req: Request, canWriteInstatic: boolean): Promise<Response> {
  const body = await readMutation(req);
  if (body instanceof Response) return body;
  const { source: rawSource, target: rawTarget, tls, instaticEmail, instaticPassword, mfaCode } = body;

  const source = validateExactDomain(typeof rawSource === "string" ? rawSource.toLowerCase() : null);
  if (!source) return jsonResponse({ ok: false, error: "source is not a valid hostname" }, 400);

  const target = validateExactDomain(expandTarget(typeof rawTarget === "string" ? rawTarget : "", source));
  if (!target) return jsonResponse({ ok: false, error: "target is not a valid hostname" }, 400);
  if (target === source) return jsonResponse({ ok: false, error: "the target is the site being cloned" }, 400);

  // Whether the source is an Instatic site is settled by the action, not the
  // body; the listing applies every gate a clone does, and `describe` says
  // which one applied. Nothing here is ever logged.
  const summary = (await stagerService.listSites()).find((site) => site.domain === source);
  if (!summary) {
    const detail = await stagerService.describe(source);
    return jsonResponse({ ok: false, error: detail.error ?? `cannot clone ${source}` }, 400);
  }
  let instatic: { port: number; email: string; password: string; mfaCode?: string } | undefined;
  if (summary.siteType === "reverse-proxy") {
    if (!canWriteInstatic) return jsonResponse({ ok: false, error: INSTATIC_WRITE_REQUIRED }, 403);
    const account = validateInstaticAccount("cloning", "source's", instaticEmail, instaticPassword, mfaCode, false);
    if (account instanceof Response) return account;
    // A proposal, not a reservation: the action re-checks it under its lock.
    // Neither list may fail quietly, or an empty result would hand out a port
    // in use.
    const [jobs, instances, { snap: snapshot }] = await Promise.all([
      stagerService.listJobsOrThrow(),
      instaticService.listInstancesOrThrow(),
      stagerService.snapshot(),
    ]);
    instatic = {
      port: getNextAvailablePort(snapshot, [...portsSinceSnapshot(jobs, snapshot.updatedAt), ...instances.map((i) => i.port)]),
      ...account,
    };
  } else if (instaticEmail !== undefined || instaticPassword !== undefined || mfaCode !== undefined) {
    return jsonResponse({ ok: false, error: `${source} is not an Instatic site, so it takes no credentials` }, 400);
  }

  return actionReply(await stagerService.startClone(source, target, tls === true, instatic));
}

/**
 * The request names a clone job, not two sites: accepting two free hostnames
 * would make this a general site-to-site overwrite.
 */
async function postPromote(req: Request, canWriteInstatic: boolean): Promise<Response> {
  const body = await readMutation(req);
  if (body instanceof Response) return body;
  const { job: rawJob, instaticEmail, instaticPassword, mfaCode, liveEmail, livePassword, liveMfaCode } = body;

  const jobId = validateJobId(typeof rawJob === "string" ? rawJob : null);
  if (!jobId) return jsonResponse({ ok: false, error: "that is not a valid job id" }, 400);
  const record = await stagerService.getJob(jobId);
  if (!record.ok || !record.data) return jsonResponse({ ok: false, error: record.error ?? "no such job" }, 404);
  const clone = record.data.job;
  const problem = promoteBlocked(clone);
  if (problem) return jsonResponse({ ok: false, error: problem }, 400);

  const staging = validateExactDomain(clone.target);
  const live = validateExactDomain(clone.source);
  if (!staging || !live) return jsonResponse({ ok: false, error: "that clone record does not name two valid hostnames" }, 400);

  const isInstatic = (clone.result as JobResult | null)?.siteType === "reverse-proxy";
  let instatic:
    | { email: string; password: string; mfaCode?: string; targetEmail: string; targetPassword: string; targetMfaCode?: string }
    | undefined;
  if (isInstatic) {
    if (!canWriteInstatic) return jsonResponse({ ok: false, error: INSTATIC_WRITE_REQUIRED }, 403);
    const sourceAcct = validateInstaticAccount("promoting", "staging instance's", instaticEmail, instaticPassword, mfaCode, true);
    if (sourceAcct instanceof Response) return sourceAcct;
    const targetAcct = validateInstaticAccount("promoting", "live instance's", liveEmail, livePassword, liveMfaCode, true);
    if (targetAcct instanceof Response) return targetAcct;
    instatic = {
      email: sourceAcct.email,
      password: sourceAcct.password,
      ...(sourceAcct.mfaCode ? { mfaCode: sourceAcct.mfaCode } : {}),
      targetEmail: targetAcct.email,
      targetPassword: targetAcct.password,
      ...(targetAcct.mfaCode ? { targetMfaCode: targetAcct.mfaCode } : {}),
    };
  } else if (
    instaticEmail !== undefined || instaticPassword !== undefined || mfaCode !== undefined
    || liveEmail !== undefined || livePassword !== undefined || liveMfaCode !== undefined
  ) {
    return jsonResponse({ ok: false, error: `${live} is not an Instatic site, so it takes no credentials` }, 400);
  }

  return actionReply(await stagerService.startPromote(staging, live, instatic));
}
