// The long-lived process behind `clp-addons serve`: one Unix socket, one
// request gate, and every addon mounted behind it.
import type { Server } from "bun";
import { chmodSync, chownSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { ADDONS, ADDON_NAMES, addonHandler, addonEnabled, offeredAddonNames } from "../addons/catalog";
import { MANAGER_UNIT, PANEL_GROUP, SERVICE_USER, SOCKET_PATH } from "../lib/paths";
import { CLI_VERSION } from "../lib/version";
import { fatal, log } from "../lib/log";
import { jsonResponse, newCsrfToken } from "../lib/app-http";
import { mountPath, splitMount } from "../lib/mount";
import { gatewayCaller, gatewaySession } from "../lib/gateway-client";
import { adminGate, authenticateRequest, panelSessionId } from "../lib/sso-auth";
import { refreshPanelLogos } from "../lib/panel-logos";
import { checkCliUpdate } from "../lib/update-check";
import { handleManagerRoute } from "./index";
import { latestManagerJobView, panelHolds, seenNews, setupAction } from "./service";
import { applyRequestOrigin, proxyHostFromRequest } from "./setup";
import { indexPage, setupErrorPage, setupPage, updatePage } from "./views";
import { PANEL_USER_NAME_RE } from "../lib/panel-users";

function internalPath(path: string): string {
  if (path === "/addons" || path === "/addons/") return "/";
  if (path.startsWith("/addons/")) return path.slice("/addons".length).replace(/\/+$/, "") || "/";
  return path.replace(/\/+$/, "") || "/";
}

/**
 * Read from the config files per request, so enabling an addon needs no
 * manager restart. Serving nothing is a legitimate state: a manager with no
 * addon enabled is the page that offers them back.
 */
function mountedAddons(): string[] {
  return ADDON_NAMES.filter((name) => addonHandler(name) && addonEnabled(ADDONS[name]!));
}

export async function handleRequest(req: Request, server: Server<unknown>): Promise<Response> {
  const path = internalPath(new URL(req.url).pathname);

  // An addon's route before the gate answers on a credential root checks, such
  // as a push-to-deploy token or a passkey's signature, and returns null for
  // anything else, which then meets the gate like any other request.
  for (const name of ADDON_NAMES) {
    const preGate = ADDONS[name]!.preGate;
    if (!preGate || !path.startsWith(preGate.prefix) || !mountedAddons().includes(name)) continue;
    const answer = await gatewayCaller.run({ roles: null }, () => preGate.handle(req, path));
    if (answer) return answer;
  }

  // Nothing else is answered before this, not even the liveness probe: a route
  // decided ahead of the gate answers whoever can reach the panel.
  const gate = await authenticateRequest(req);
  // Sent as the gate built it, so a refusal here looks like the panel's own.
  if (gate.response) return gate.response;
  return gatewaySession.run(panelSessionId(req), () => handleSignedIn(req, server, path, gate));
}

async function handleSignedIn(req: Request, server: Server<unknown>, path: string, gate: Awaited<ReturnType<typeof authenticateRequest>>): Promise<Response> {
  if (req.method === "GET") await refreshPanelLogos(mountedAddons().includes("panel-tweaks"));

  // The manager is an administrative surface, so every route meets this gate
  // before update checks or addon code can run. The exceptions: a signed-in
  // non-administrator reaches an addon's self-scoped routes, and a site
  // manager all of an addon that declares `siteManager`, and only the verbs
  // declared for them.
  const denied = adminGate(gate.auth);
  if (denied) {
    const name = path.split("/")[1] ?? "";
    const addon = Object.hasOwn(ADDONS, name) ? ADDONS[name]! : null;
    const selfScoped = addon?.selfScopedRoutes?.includes(`${req.method} ${path.slice(name.length + 1) || "/"}`) ?? false;
    const siteManager = addon?.siteManager === true && (gate.auth?.roles.includes("ROLE_SITE_MANAGER") ?? false);
    if (!selfScoped && !siteManager) return denied;
    const scoped = splitMount(path, mountedAddons());
    if (!scoped) return denied;
    return await gatewayCaller.run(
      { roles: gate.auth?.roles ?? [] },
      () => addonHandler(scoped.addon)!(req, scoped.rest, null, server, gate.auth),
    );
  }

  // Site Settings cards already loaded and bookmarked pages still use the
  // /php-resources path; 308 preserves API methods and query strings.
  if (path === "/php-resources" || path.startsWith("/php-resources/")) {
    const query = new URL(req.url).search;
    return new Response(null, { status: 308, headers: { Location: `${mountPath("resource-limits")}${path.slice("/php-resources".length)}${query}` } });
  }

  // Polled while this process restarts; the gateway that validates the session
  // is a separate unit, so it keeps answering across the restart.
  if (path === "/health") {
    return jsonResponse({ ok: true, service: "clp-addons" });
  }

  const update = await checkCliUpdate(CLI_VERSION);
  const notice = update?.hasUpdate ? { current: update.current, latest: update.latest } : null;

  const managerRoute = await handleManagerRoute(req, path, server, update, gate.auth ?? null);
  if (managerRoute) return managerRoute;

  const hit = splitMount(path, mountedAddons());
  if (hit) return await addonHandler(hit.addon)!(req, hit.rest, notice, server, gate.auth);
  if (path === "/update" && req.method === "GET") {
    return updatePage(update, CLI_VERSION, { job: await latestManagerJobView(), csrf: newCsrfToken() });
  }
  if ((path === "/setup" || path === "/setup/") && req.method === "GET") {
    const user = gate.auth?.user ?? "";
    const csrf = newCsrfToken();
    const job = await latestManagerJobView();
    if (!PANEL_USER_NAME_RE.test(user)) {
      return setupErrorPage("No panel user for this session.", notice, { status: 400, job, csrf });
    }
    const result = await setupAction(user, [], true);
    if (!result.ok || !result.data) {
      return setupErrorPage(result.ok ? "Setup checks returned no answer." : result.error, notice, { status: 502, job, csrf });
    }
    const view = applyRequestOrigin(result.data, proxyHostFromRequest(req));
    return setupPage(view, notice, { job, csrf });
  }
  if (path === "/") {
    const enabled = ADDON_NAMES.filter((name) => addonEnabled(ADDONS[name]!));
    const [job, news, holds] = await Promise.all([latestManagerJobView(), seenNews(), panelHolds()]);
    return indexPage(enabled, notice, {
      available: offeredAddonNames().filter((name) => !enabled.includes(name)),
      job,
      holds,
      ...news,
      csrf: newCsrfToken(),
    });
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
    // Bun renders its own error page, stack trace included, unless NODE_ENV
    // is production, and the unit sets no NODE_ENV.
    development: false,
    // Bun's 10-second default drops a request whose gateway call takes
    // longer; Nginx and each call's own deadline bound the wait instead.
    // Its types offer idleTimeout to TCP servers only, and per-request
    // server.timeout() does not reach a Unix socket, but this does.
    ...({ idleTimeout: 0 } as object),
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
  const groupId = Number.parseInt(execFileSync("getent", ["group", PANEL_GROUP], { encoding: "utf-8" }).split(":")[2] ?? "", 10);
  if (!Number.isInteger(groupId)) throw new Error(`could not resolve group ${PANEL_GROUP}`);
  chownSync(SOCKET_PATH, -1, groupId);
  chmodSync(SOCKET_PATH, 0o660);
  log.plain(`[clp-addons] listening on ${socketDir}/manager.sock`);
  installCrashGuards();
  void server;
  return new Promise<never>(() => {});
}
