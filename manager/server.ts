// The long-lived process behind `clp-addons serve`: one Unix socket, one
// request gate, and every addon mounted behind it.
import type { Server } from "bun";
import { chmodSync, chownSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { ADDONS, ADDON_NAMES, addonHandler, addonEnabled } from "../addons/catalog";
import { MANAGER_UNIT, PANEL_GROUP, SERVICE_USER, SOCKET_PATH } from "../lib/paths";
import { CLI_VERSION } from "../lib/version";
import { fatal, log } from "../lib/log";
import { run } from "../lib/command";
import { jsonResponse, newCsrfToken, redirectResponse, validateDomain } from "../lib/app-http";
import { ADDONS_BASE_PATH, mountPath, splitMount } from "../lib/mount";
import { callGatewayAction, gatewayCaller, gatewaySession } from "../lib/gateway-client";
import { effectiveLevelMap, primaryDelegatedRole, readAccessPolicy } from "../lib/delegated-access";
import { DELEGATABLE_ADDONS, isDelegatableAddon } from "../lib/delegated-addons";
import { adminGate, authenticateRequest, panelSessionId } from "../lib/sso-auth";
import { refreshPanelLogos } from "../lib/panel-logos";
import { accessInUse, requestUser } from "../lib/request-user";
import { savedUpdate } from "../lib/update-check";
import { currentQuietEpoch, handleManagerRoute, keptBadge, seenSetup, setupOpened } from "./index";
import { accessGet, latestManagerJobView, panelHolds, seenNews, setupAction } from "./service";
import { renderAccessPreview } from "./access-preview";
import { accessErrorPage, accessPage, accessPreviewPage, indexPage, notFoundPage, setupErrorPage, setupPage, updatePage } from "./views";
import { PANEL_USER_NAME_RE } from "../lib/panel-users";

const PRE_GATE_ADDONS = ADDON_NAMES.filter((name) => Boolean(ADDONS[name]!.preGate));

/** Requests answered with JSON, a file or a stream, by the path under the manager or an addon; none draws the page header. */
const PAGELESS_RE = /^(?:\/[a-z][a-z0-9-]*)?\/(?:api|assets|branding|ace|health|fragment)(?:\/|$)/;

export function drawsPage(method: string, path: string): boolean {
  return method === "GET" && !PAGELESS_RE.test(path);
}

function internalPath(path: string): string {
  if (path === "/addons" || path === "/addons/") return "/";
  const trimmed = path.startsWith("/addons/") ? path.slice("/addons".length) : path;
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) end--;
  return end === 0 ? "/" : end === trimmed.length ? trimmed : trimmed.slice(0, end);
}

/**
 * Check only the matched addon's config file per request, so enabling an addon
 * needs no manager restart while avoiding statting every addon on every request.
 */
function candidateMountedAddons(path: string): string[] {
  const body = path.startsWith("/addons/") ? path.slice("/addons".length) : path;
  if (body.length <= 1 || body.charCodeAt(0) !== 47) return [];
  const slash = body.indexOf("/", 1);
  const name = slash === -1 ? body.slice(1) : body.slice(1, slash);
  if (!Object.hasOwn(ADDONS, name)) return [];
  const spec = ADDONS[name]!;
  return spec.handler && addonEnabled(spec) ? [name] : [];
}

/** Asked only when an administrator's page draws the header's menu, and like every addon's own check a look for its config file. */
const enabledNames = (): string[] => ADDON_NAMES.filter((name) => addonEnabled(ADDONS[name]!));

const delegatableAddonOn = (): boolean => DELEGATABLE_ADDONS.some((name) => addonEnabled(ADDONS[name]!));

export async function handleRequest(req: Request, server: Server<unknown>): Promise<Response> {
  const url = new URL(req.url);
  const path = internalPath(url.pathname);

  // An addon's route before the gate answers on a credential root checks, such
  // as a push-to-deploy token or a passkey's signature, and returns null for
  // anything else, which then meets the gate like any other request.
  for (let i = 0; i < PRE_GATE_ADDONS.length; i++) {
    const name = PRE_GATE_ADDONS[i]!;
    const spec = ADDONS[name]!;
    const preGate = spec.preGate!;
    if (!path.startsWith(preGate.prefix) || !spec.handler || !addonEnabled(spec)) continue;
    const answer = await gatewayCaller.run({ roles: null }, () => preGate.handle(req, path));
    if (answer) return answer;
  }

  // Nothing else is answered before this, not even the liveness probe: a route
  // decided ahead of the gate answers whoever can reach the panel.
  const gate = await authenticateRequest(req);
  // Sent as the gate built it, so a refusal here looks like the panel's own.
  if (gate.response) return gate.response;
  return gatewaySession.run(panelSessionId(req), () =>
    requestUser.run(gate.auth?.user, () =>
      accessInUse.run(delegatableAddonOn, () => handleSignedIn(req, server, url, path, gate))));
}

async function handleSignedIn(req: Request, server: Server<unknown>, url: URL, path: string, gate: Awaited<ReturnType<typeof authenticateRequest>>): Promise<Response> {
  const page = drawsPage(req.method, path);
  if (page) {
    const panelTweaks = ADDONS["panel-tweaks"];
    await refreshPanelLogos(Boolean(panelTweaks?.handler && addonEnabled(panelTweaks)));
  }

  // Any signed-in account may ask which delegated tabs and capabilities its
  // session holds; root verifies the session cookie and checks access.json.
  if (req.method === "GET" && path === "/api/my-access") {
    const sessionId = panelSessionId(req);
    if (!sessionId) return jsonResponse({ ok: false, error: "no panel session" }, 401);
    const rawDomain = url.searchParams.get("domain");
    const domain = rawDomain ? validateDomain(rawDomain) : null;
    if (rawDomain && !domain) return jsonResponse({ ok: false, error: "invalid domain" }, 400);
    const result = await gatewayCaller.run(
      { roles: gate.auth?.roles ?? [] },
      () => callGatewayAction("manager", "my-access", domain ? [`--domain=${domain}`] : [], undefined, { sessionId }),
    );
    return jsonResponse(result, result.ok ? 200 : 400);
  }

  // The manager is an administrative surface, so every route meets this gate
  // before update checks or addon code can run. The exceptions: a signed-in
  // non-administrator reaches an addon's self-scoped routes, or a delegatable
  // addon for which root-owned manager/access.json grants Read or Site Write.
  const denied = adminGate(gate.auth);
  if (denied) {
    const name = path.split("/")[1] ?? "";
    const addon = Object.hasOwn(ADDONS, name) ? ADDONS[name]! : null;
    const selfScoped = addon?.selfScopedRoutes?.includes(`${req.method} ${path.slice(name.length + 1) || "/"}`) ?? false;
    const role = primaryDelegatedRole(gate.auth?.roles);
    const state = readAccessPolicy();
    const grants = gate.auth ? effectiveLevelMap(state, role, gate.auth.user) : undefined;
    const level = addon && isDelegatableAddon(name) && grants ? grants[name] : "off";
    const delegated = level === "read" || level === "write";
    if (!selfScoped && !delegated) return denied;
    const scoped = splitMount(path, candidateMountedAddons(path));
    if (!scoped) return denied;
    const callerAuth = gate.auth ? { ...gate.auth, ...(delegated ? { accessLevel: level } : {}) } : null;
    return await gatewayCaller.run(
      { roles: gate.auth?.roles ?? [], grants },
      () => addonHandler(scoped.addon)!(req, scoped.rest, null, server, callerAuth),
    );
  }

  // Site Settings cards already loaded and bookmarked pages still use the
  // /php-resources path; 308 preserves API methods and query strings.
  if (path === "/php-resources" || path.startsWith("/php-resources/")) {
    return new Response(null, { status: 308, headers: { Location: `${mountPath("resource-limits")}${path.slice("/php-resources".length)}${url.search}` } });
  }

  // Polled while this process restarts; the gateway that validates the session
  // is a separate unit, so it keeps answering across the restart.
  if (path === "/health") {
    return jsonResponse({ ok: true, service: "clp-addons" });
  }

  const update = page || path === "/api/update" ? savedUpdate(CLI_VERSION) : null;
  const notice = update?.hasUpdate ? { current: update.current, latest: update.latest, ...(update.urgent ? { urgent: true } : {}) } : null;

  const managerRoute = await handleManagerRoute(req, path, server, update, gate.auth ?? null);
  if (managerRoute) return managerRoute;

  const hit = splitMount(path, candidateMountedAddons(path));
  const user = gate.auth?.user;
  const browser = page && Boolean(req.headers.get("accept")?.includes("text/html"));
  const missing = async () => notFoundPage(notice, { job: await latestManagerJobView(), csrf: newCsrfToken(), user });
  if (hit) {
    const answer = await addonHandler(hit.addon)!(req, hit.rest, notice, server, gate.auth);
    return browser && answer?.status === 404 && answer.headers.get("content-type")?.startsWith("application/json") ? await missing() : answer;
  }
  if (path === "/update" && req.method === "GET") {
    return updatePage(update, CLI_VERSION, { enabled: enabledNames(), job: await latestManagerJobView(), csrf: newCsrfToken(), user });
  }
  if ((path === "/access" || path === "/access/") && req.method === "GET") {
    const csrf = newCsrfToken();
    const [result, job] = await Promise.all([accessGet(), latestManagerJobView()]);
    if (!result.ok || !result.data) {
      return accessErrorPage(result.ok ? "Delegated access settings returned no answer." : result.error, notice, { status: 502, job, csrf, user });
    }
    return accessPage(result.data, notice, { job, csrf, user });
  }
  if (path === "/access/preview" && req.method === "GET") {
    const csrf = newCsrfToken();
    const result = await accessGet();
    if (!result.ok || !result.data) {
      return accessErrorPage(result.ok ? "Delegated access settings returned no answer." : result.error, notice, { status: 502, csrf, user });
    }
    const preview = await renderAccessPreview(result.data, {
      user: url.searchParams.get("user") ?? "",
      addon: url.searchParams.get("addon") ?? "",
      domain: url.searchParams.get("domain") ?? "",
    });
    return accessPreviewPage(preview.title, preview.html, preview.addonCss, notice, { status: preview.status, csrf, user });
  }
  if ((path === "/setup" || path === "/setup/") && req.method === "GET") {
    const setupUser = user ?? "";
    const csrf = newCsrfToken();
    if (!PANEL_USER_NAME_RE.test(setupUser)) {
      return setupErrorPage("No panel user for this session.", notice, { status: 400, job: await latestManagerJobView(), csrf, user });
    }
    const epoch = currentQuietEpoch();
    const [job, result] = await Promise.all([latestManagerJobView(), setupAction(setupUser, [], true)]);
    if (!result.ok || !result.data) {
      return setupErrorPage(result.ok ? "Setup checks returned no answer." : result.error, notice, { status: 502, job, csrf, user });
    }
    const view = seenSetup(setupUser, result.data, req);
    setupOpened(setupUser, view, req, epoch);
    return setupPage(view, notice, { job, csrf, user: setupUser });
  }
  if (path === "/") {
    const enabled = enabledNames();
    const enabledSet = new Set(enabled);
    const available = ADDON_NAMES.filter((name) => !enabledSet.has(name));
    const [job, news, holds] = await Promise.all([latestManagerJobView(), seenNews(), panelHolds()]);
    return indexPage(enabled, notice, {
      available,
      job,
      holds,
      ...news,
      badge: user ? keptBadge(user, req) : null,
      csrf: newCsrfToken(),
      user,
    });
  }
  if (browser) {
    const name = path.split("/")[1] ?? "";
    const spec = Object.hasOwn(ADDONS, name) ? ADDONS[name]! : null;
    // Its row on the Addons page, highlighted, is where it is switched on.
    if (spec?.handler && !addonEnabled(spec)) return redirectResponse(`${ADDONS_BASE_PATH}/#addon-${name}`, { status: 303 });
    return await missing();
  }
  return jsonResponse({ ok: false, error: "not found" }, { status: 404 });
}

export function installCrashGuards(): void {
  process.on("uncaughtException", (error) => console.error("[clp-addons] uncaught exception:", error));
  process.on("unhandledRejection", (error) => console.error("[clp-addons] unhandled rejection:", error));
}

export function serveOptions(unix: string) {
  return {
    unix,
    // Bun.serve defaults to production; keep development off explicitly so
    // stack traces are never rendered even if NODE_ENV changes.
    development: false,
    // Bun's 10-second default drops a request whose gateway call takes
    // longer; Nginx and each call's own deadline bound the wait instead.
    idleTimeout: 0,
    error(error: Error) {
      console.error("[clp-addons] request failed:", error);
      return jsonResponse({ ok: false, error: "internal error" }, { status: 500 });
    },
    fetch: handleRequest,
  };
}

export async function cmdServe(): Promise<never> {
  // Run any other way, serve replaces the live daemon's socket with one the
  // auth gateway will not answer for, which takes every addon page down until a
  // restart. systemd sets the unit's cgroup, which an environment variable cannot fake.
  const cgroups = readFileSync("/proc/self/cgroup", "utf-8").split("\n");
  const inUnit = cgroups.some((line) => line.endsWith(`/${MANAGER_UNIT}`));
  if (!inUnit || userInfo().username !== SERVICE_USER) {
    fatal(`'serve' runs only as the ${MANAGER_UNIT} unit; to restart the manager: systemctl restart ${MANAGER_UNIT}`);
  }
  const socketDir = SOCKET_PATH.slice(0, SOCKET_PATH.lastIndexOf("/"));
  if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);
  const prevUmask = process.umask(0o007);
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve(serveOptions(SOCKET_PATH));
  } finally {
    process.umask(prevUmask);
  }

  chmodSync(SOCKET_PATH, 0o660);
  const groupId = Number.parseInt(run("getent", ["group", PANEL_GROUP]).split(":")[2] ?? "", 10);
  if (!Number.isInteger(groupId)) throw new Error(`could not resolve group ${PANEL_GROUP}`);
  chownSync(SOCKET_PATH, -1, groupId);
  chmodSync(SOCKET_PATH, 0o660);
  log.plain(`[clp-addons] listening on ${socketDir}/manager.sock`);
  installCrashGuards();
  void server;
  return new Promise<never>(() => {});
}
