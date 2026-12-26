import { guardMutation, jsonResponse, newCsrfToken, readBody, readMutation, safeDecodePathSegment } from "../lib/app-http";
import { callGatewayAction, streamGatewayAction, type ActionResult } from "../lib/gateway-client";
import { panelUpdateParts } from "../lib/panel-nav";
import { panelSessionId } from "../lib/sso-auth";
import { isTerminalJobState, jobEventStream, type JobWatcher } from "../lib/job-stream";
import { ADDON_NAMES, addonList } from "../addons/catalog";
import { JOB_ID_RE } from "../lib/job-store";
import type { ManagerJobView } from "./action";
import type { CliUpdateInfo } from "../lib/update-check";
import { accessGet, accessSave, managerAction, setupAction } from "./service";
import { PANEL_USER_NAME_RE } from "../lib/panel-users";
import { setupPanelHtml } from "./setup-view";
import { accessContent } from "./access-view";
import { applyRequestOrigin, asksUsageSharing, CACHE_MS, firstRunNeedsClosing, firstRunPending, proxyHostFromRequest, viewerBadge, type SetupView, type ViewerBadge } from "./setup";
import { finishedGuides } from "./setup-guides";
import { firstRunHtml, returnBarHtml } from "./first-run-view";
import { SETUP_GUIDE } from "../lib/app-ui";
import { CLI_VERSION } from "../lib/version";
import { CLOUDFLARE_ACTION_MS } from "../lib/cloudflare/store";

interface KeptState { badge: ViewerBadge; due?: SetupView }

/**
 * Each administrator's badge, with the view behind a pop-up that
 * is due, so every page can ask on every load without a root call each time.
 * Kept as long as root keeps its checks, and renewed by every answer from root.
 * Per proxy hostname too, which decides whether CloudPanel's domain is done. A new
 * release restarts this server.
 */
const quiet = new Map<string, KeptState & { until: number }>();
const QUIET_MS = CACHE_MS;
let quietEpoch = 0;

export function currentQuietEpoch(): number {
  return quietEpoch;
}

function quietKey(user: string, req: Request): string {
  return `${user}\0${proxyHostFromRequest(req) ?? ""}`;
}

/** Also stops answers root is still working on from being kept. */
function clearQuiet(user?: string): void {
  quietEpoch++;
  if (user === undefined) quiet.clear();
  else for (const key of quiet.keys()) if (key.startsWith(`${user}\0`)) quiet.delete(key);
}

/** Root's answers still on their way, which another page asking meanwhile shares unless a change came in between. */
const asking = new Map<string, { epoch: number; answer: ReturnType<typeof setupAction> }>();

function askSetup(user: string): ReturnType<typeof setupAction> {
  const running = asking.get(user);
  if (running?.epoch === quietEpoch) return running.answer;
  const entry = { epoch: quietEpoch, answer: setupAction(user) };
  asking.set(user, entry);
  const done = () => { if (asking.get(user) === entry) asking.delete(user); };
  entry.answer.then(done, done);
  return entry.answer;
}

function quietState(user: string, req: Request, now = Date.now()): KeptState | null {
  const key = quietKey(user, req);
  const kept = quiet.get(key);
  if (!kept) return null;
  if (kept.until <= now) {
    quiet.delete(key);
    return null;
  }
  return kept;
}

/** The badge as far as it is known without asking root, so the Addons page can open with it. */
export function keptBadge(user: string, req: Request): ViewerBadge | null {
  return quietState(user, req)?.badge ?? null;
}

function keepQuiet(user: string, view: SetupView, req: Request, epoch?: number, due = false): void {
  const now = Date.now();
  if (epoch !== undefined && epoch !== quietEpoch) return;
  const key = quietKey(user, req);
  const until = typeof view.checkedAt === "number" ? Math.min(now + QUIET_MS, view.checkedAt + CACHE_MS) : now + QUIET_MS;
  if (view.jobActive || until <= now) {
    quiet.delete(key);
    return;
  }
  quiet.set(key, { until, badge: viewerBadge(view, CLI_VERSION, user), ...due ? { due: view } : {} });
}

/** Root records what was seen through the same tunnel or proxy, which changes what Setup lists. */
function asSeen(change: string, req: Request): string[] {
  const host = proxyHostFromRequest(req);
  return [change, ...host ? [`--proxy-host=${host}`] : []];
}

/** Root's answer as this request sees it; a guide found finished in it is forgotten, so it cannot start again by itself. */
export function seenSetup(user: string, data: SetupView, req: Request): SetupView {
  const view = applyRequestOrigin(data, proxyHostFromRequest(req));
  if (finishedGuides(view).length) void setupAction(user, asSeen("--finished=1", req)).catch(() => {});
  return view;
}

/** What Setup's buttons post, each with the step or guide it is about. */
const SETUP_CHANGES = ["skip", "unskip", "mark", "unmark", "start", "stop"] as const;

/** Whether this administrator's pop-up is due; a release with nothing new is closed for them. */
function firstRunDue(user: string, view: SetupView, req: Request, epoch?: number): boolean {
  const due = firstRunPending(view, CLI_VERSION);
  keepQuiet(user, view, req, epoch, due);
  if (firstRunNeedsClosing(view, CLI_VERSION)) void setupAction(user, asSeen("--first-run=close", req)).catch(() => {});
  return due;
}

/**
 * Setup lists the guides and asks about usage sharing itself, so an answer there
 * ends the first pop-up. Until then it stays due, and so does an update summary,
 * which Setup does not show.
 */
export function setupOpened(user: string, view: SetupView, req: Request, epoch: number): void {
  // The answer Setup opened with is newer than any begun before it, which no page may keep or share from here on.
  if (epoch === quietEpoch) epoch = ++quietEpoch;
  firstRunDue(user, view, req, epoch);
}

/** The pop-up's answer as root takes it: usage sharing and the guides picked, saved together. Null when it is not one. */
function popupAnswer({ share, start }: Record<string, unknown>, req: Request): string[] | null {
  if (share !== undefined && typeof share !== "boolean") return null;
  if (start !== undefined && !(Array.isArray(start) && start.every((id) => typeof id === "string" && /^[a-z-]{1,40}$/.test(id)))) return null;
  return [
    ...asSeen("--first-run=seen", req),
    ...typeof share === "boolean" ? [`--share=${share}`] : [],
    ...Array.isArray(start) && start.length ? [`--start=${start.join(",")}`] : [],
  ];
}

/** An answer from the pop-up names the release and administrator it was shown for; one from before an update or a sign-in as someone else is refused. */
function staleGuide(body: Record<string, unknown>, user: string): Response | null {
  if (body.release !== CLI_VERSION) return jsonResponse({ ok: false, error: "Addons were updated since this page opened. Reload it to see what is new." }, 409);
  if (body.user !== user) return jsonResponse({ ok: false, error: "This page opened for another administrator. Reload it." }, 409);
  return null;
}

const RETURN_ID_RE = /^[A-Za-z0-9:_-]{1,80}$/;

/**
 * Every route here is already behind the SSO gate and the administrator gate at
 * the socket boundary; `guardMutation` adds the same origin and CSRF check the
 * addons use, so a page on another origin cannot spend an administrator's
 * session on a binary replacement.
 */
export async function handleManagerRoute(
  req: Request,
  path: string,
  _server: unknown,
  update: CliUpdateInfo | null = null,
  auth: { user: string; roles: string[] } | null = null,
): Promise<Response | null> {
  if (path === "/api/setup" && (req.method === "GET" || req.method === "POST")) {
    const body = req.method === "POST" ? await readMutation(req, 4096) : null;
    if (body instanceof Response) return body;
    const user = auth?.user ?? "";
    if (!PANEL_USER_NAME_RE.test(user)) return jsonResponse({ ok: false, error: "no panel user for this session" }, 400);
    let change: string[] = [];
    const shares = body?.firstRun === "seen" && typeof body.share === "boolean";
    if (body) {
      const named = SETUP_CHANGES.find((name) => typeof body[name] === "string");
      change = body.firstRun === "seen" ? popupAnswer(body, req) ?? []
        : body.firstRun === "reset" ? asSeen("--first-run=reset", req)
        : named === "start" ? asSeen(`--start=${String(body.start)}`, req)
        : named ? [`--${named}=${String(body[named])}`]
        : [];
      if (!change.length) return jsonResponse({ ok: false, error: `expected ${SETUP_CHANGES.join(", ")} or firstRun` }, 400);
      const stale = body.firstRun === "seen" ? staleGuide(body, user) : null;
      if (stale) return stale;
    }
    const url = new URL(req.url);
    const fresh = req.method === "GET" && url.searchParams.get("fresh") === "1";
    const epoch = currentQuietEpoch();
    const result = change.length || fresh ? await setupAction(user, change, fresh) : await askSetup(user);
    if (!result.ok || !result.data) {
      // Root may have saved the change before it failed.
      if (change.length) clearQuiet(shares ? undefined : user);
      return jsonResponse({ ok: false, error: result.ok ? "no answer" : result.error }, 502);
    }
    const view = seenSetup(user, result.data, req);
    const before = quietState(user, req);
    let current = epoch;
    if (change.length) {
      // A change outdates every answer root began before it, this one too when another change got in first.
      const superseded = epoch !== quietEpoch;
      // Answered usage sharing ends every administrator's first pop-up.
      clearQuiet(shares ? undefined : user);
      if (!superseded) current = quietEpoch;
    }
    if (change[0] === "--first-run=reset" || firstRunPending(view, CLI_VERSION)) quiet.delete(quietKey(user, req));
    else if (before || change[0]?.startsWith("--first-run=")) keepQuiet(user, view, req, current);
    // Root keeps an answer another administrator gave first, which the pop-up then says.
    const sharing = shares ? { sharing: view.usageSharing?.enabled } : {};
    return jsonResponse({ ok: true, data: { badge: viewerBadge(view, CLI_VERSION, user), html: setupPanelHtml(view, CLI_VERSION, user), ...sharing } });
  }

  // The Setup guide for any page, CloudPanel's own included: the release's
  // pop-up when it is due, the bar back to Setup when `bar` names the step a
  // Setup link came from, and always the header badge. An addon page says so
  // with `addons`, since only there usage sharing is asked. The guide's buttons
  // post with the CSRF cookie this sets, which an administrator who has opened
  // only CloudPanel's pages lacks.
  if (path === "/api/setup/guide" && req.method === "GET") {
    const user = auth?.user ?? "";
    if (!PANEL_USER_NAME_RE.test(user)) return jsonResponse({ ok: false, error: "no panel user for this session" }, 400);
    const query = new URL(req.url).searchParams;
    const asked = query.get("bar") ?? "";
    const bar = RETURN_ID_RE.test(asked) ? asked : "";
    const kept = bar ? null : quietState(user, req);
    if (kept && !kept.due) return jsonResponse({ ok: true, badge: kept.badge });
    let view = kept?.due;
    let due = view !== undefined;
    if (!view) {
      const epoch = currentQuietEpoch();
      const result = await askSetup(user);
      if (!result.ok || !result.data) return jsonResponse({ ok: false, error: result.ok ? "no answer" : result.error }, 502);
      view = seenSetup(user, result.data, req);
      due = firstRunDue(user, view, req, epoch);
    }
    const popup = due && (query.get("addons") === "1" || !asksUsageSharing(view)) ? firstRunHtml(view, CLI_VERSION, user) : "";
    const back = bar && !view.off ? returnBarHtml(view, bar) : "";
    const badge = viewerBadge(view, CLI_VERSION, user);
    if (!popup && !back) return jsonResponse({ ok: true, badge });
    return jsonResponse({ ok: true, badge, ...SETUP_GUIDE, popup, bar: back }, { csrf: newCsrfToken() });
  }

  // The step-up prompt any page opens when a change it asked for needs a fresh second factor.
  const stepUp = path.match(/^\/api\/step-up\/(options|verify)$/);
  if (stepUp && req.method === "POST") {
    const body = await readMutation(req, 16 * 1024);
    if (body instanceof Response) return body;
    const sessionId = panelSessionId(req);
    if (!sessionId) return jsonResponse({ ok: false, error: "no panel session" }, 400);
    const result = await callGatewayAction("manager", stepUp[1] === "options" ? "step-up-options" : "step-up-verify", [], JSON.stringify(body), { sessionId });
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === "/api/cloudflare" && req.method === "GET") {
    const result = await managerAction("cloudflare-list");
    return jsonResponse(result, result.ok ? 200 : 400);
  }
  if (path === "/api/cloudflare" && req.method === "POST") {
    const denied = guardMutation(req);
    if (denied) return denied;
    const body = await readBody(req, 32 * 1024);
    if (body instanceof Response) return body;
    const result = await managerAction("cloudflare-save", [], JSON.stringify(body), CLOUDFLARE_ACTION_MS);
    return jsonResponse(result, result.ok ? 200 : 400);
  }
  if (path === "/api/cloudflare/remove" && req.method === "POST") {
    const denied = guardMutation(req);
    if (denied) return denied;
    const body = await readBody(req, 4 * 1024);
    if (body instanceof Response) return body;
    const result = await managerAction("cloudflare-remove", [], JSON.stringify(body));
    return jsonResponse(result, result.ok ? 200 : 400);
  }
  if (path === "/api/cloudflare/check" && req.method === "POST") {
    const denied = guardMutation(req);
    if (denied) return denied;
    const result = await managerAction("cloudflare-check", [], undefined, CLOUDFLARE_ACTION_MS);
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === "/api/access" && req.method === "GET") {
    const result = await accessGet();
    return jsonResponse(result, result.ok ? 200 : 500);
  }
  if (path === "/api/access" && req.method === "POST") {
    const body = await readMutation(req, 64 * 1024);
    if (body instanceof Response) return body;
    const result = await accessSave(body);
    if (!result.ok || !result.data) return jsonResponse(result, 400);
    return jsonResponse({ ok: true, data: result.data, html: accessContent(result.data) });
  }

  if (path === "/api/usage-sharing" && req.method === "POST") {
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "expected enabled" }, 400);
    const result = await managerAction("usage-sharing", [`--enabled=${body.enabled}`, ...(body.first === true ? ["--first=true"] : [])]);
    clearQuiet();
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === "/api/update" && req.method === "GET") {
    const panel = update?.hasUpdate && new URL(req.url).searchParams.has("panel") ? { panel: panelUpdateParts() } : {};
    return jsonResponse({ ok: true, data: update && { ...update, ...panel } });
  }

  const several = path.match(/^\/api\/addons\/(enable|disable)$/);
  if (several && req.method === "POST") {
    const body = await readMutation(req, 4096);
    if (body instanceof Response) return body;
    const names = addonList(body.addons);
    if (!names) return jsonResponse({ ok: false, error: "expected addons: known names, each once" }, 400);
    const result = await managerAction(several[1] === "enable" ? "enable" : "disable", names.map((name) => `--addon=${name}`));
    clearQuiet();
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  const addonRoute = path.match(/^\/api\/addons\/([^/]+)\/(enable|disable)$/);
  if (addonRoute && req.method === "POST") {
    const denied = guardMutation(req);
    if (denied) return denied;
    const name = safeDecodePathSegment(addonRoute[1]!);
    if (!name) return jsonResponse({ ok: false, error: "invalid addon name" }, 400);
    if (!ADDON_NAMES.includes(name)) return jsonResponse({ ok: false, error: "unknown addon" }, 404);
    const result = await managerAction(addonRoute[2] === "enable" ? "enable" : "disable", [`--addon=${name}`]);
    clearQuiet();
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  const newsRoute = path.match(/^\/api\/addons(?:\/([^/]+))?\/news-seen$/);
  if (newsRoute && req.method === "POST") {
    const denied = guardMutation(req);
    if (denied) return denied;
    const name = newsRoute[1] === undefined ? "" : safeDecodePathSegment(newsRoute[1]);
    if (name !== "" && (!name || !ADDON_NAMES.includes(name))) return jsonResponse({ ok: false, error: "unknown addon" }, 404);
    // Read for every administrator, so nobody's kept badge still counts it. Dropped
    // before root answers too: the addon's page that opens meanwhile asks for the badge.
    clearQuiet();
    const result = await managerAction("mark-news-seen", name ? [`--addon=${name}`] : []);
    clearQuiet();
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  if (path === "/api/update" && req.method === "POST") {
    const denied = guardMutation(req);
    if (denied) return denied;
    const result = await managerAction("update");
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  const jobRoute = path.match(/^\/api\/jobs\/([^/]+?)(\/events)?$/);
  if (jobRoute && req.method === "GET") {
    const id = safeDecodePathSegment(jobRoute[1]!);
    if (!id || !JOB_ID_RE.test(id)) return jsonResponse({ ok: false, error: "not a valid job id" }, 400);
    // A finished job may have turned an addon on or off since its request dropped what was kept.
    const settle = (reply: ActionResult<{ job: ManagerJobView; log: string }>) => {
      if (reply.ok && reply.data && isTerminalJobState(reply.data.job.state)) clearQuiet();
    };
    const getJob = async (jobId: string) => {
      const reply = await managerAction<{ job: ManagerJobView; log: string }>("job", [`--id=${jobId}`]);
      settle(reply);
      return reply;
    };
    const watchJob = (jobId: string, handlers: Parameters<JobWatcher<ManagerJobView>>[1]) => {
      let ended = false;
      const close = (error?: string) => {
        if (ended) return;
        ended = true;
        handlers.onClose(error);
      };
      return streamGatewayAction({
        addon: "manager",
        verb: "watch-job",
        args: [`--id=${jobId}`],
        onReply(reply: ActionResult<{ job: ManagerJobView; log: string }>) {
          settle(reply);
          if (reply.ok && reply.data) handlers.onSnapshot(reply.data);
          else if (!reply.ok) close(reply.error);
          else close("gateway returned an empty job snapshot");
        },
        onClose: close,
      });
    };
    if (jobRoute[2] || req.headers.get("accept")?.includes("text/event-stream")) {
      return jobEventStream({ id, req, getJob, watchJob });
    }
    const result = await getJob(id);
    return jsonResponse(result, result.ok ? 200 : 404);
  }

  return null;
}
