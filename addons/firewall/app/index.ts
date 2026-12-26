import { actionReply, addonPageResponse, jsonResponse, newCsrfToken, readMutation } from "../../../lib/app-http";
import type { ActionResult } from "../../../lib/gateway-client";
import { lockState } from "../../../lib/root-locks";
import { FIREWALL_PROTOCOLS, ruleKey, type FirewallProtocol, type FirewallStatus } from "../protocols";
import { firewallService } from "./service";
import { cloudflareSitesCard, dashboardView, layout, panelGateCard, providerReply } from "./views";
import { PANEL_LEVELS, seenFromRequest, type PanelLevel } from "../panel-access";

/** What CloudPanel's Firewall pages read: whether to show a protocol, each rule's, and the rules Panel access holds closed. */
function protocolsReply(result: ActionResult<FirewallStatus>): Response {
  if (!result.ok || !result.data) return jsonResponse({ ok: false, error: result.error ?? "the firewall protocols are unavailable" }, 400);
  return jsonResponse({ ok: true, enabled: result.data.enabled, protocols: result.data.protocols, closed: result.data.closed });
}

const BOOL_TOGGLES: Record<string, (enabled: boolean) => Promise<ActionResult<unknown>>> = {
  "/api/policy": (enabled) => firewallService.setAutomatic(enabled),
  "/api/visitor-ip": (enabled) => firewallService.setVisitorIp(enabled),
  "/api/protocols": (enabled) => firewallService.setProtocols(enabled),
};

const SIMPLE_POSTS: Record<string, () => Promise<ActionResult<unknown>>> = {
  "/api/hetzner/token/remove": () => firewallService.disconnectHetzner(),
  "/api/netcup/connect": () => firewallService.connectNetcup(),
  "/api/netcup/poll": () => firewallService.pollNetcup(),
  "/api/netcup/remove": () => firewallService.disconnectNetcup(),
  "/api/edge/check": () => firewallService.checkEdge(),
};

export async function handle(
  req: Request,
  path: string,
  updateNotice?: { current: string; latest: string } | null,
): Promise<Response> {
  if (req.method === "GET" && path === "/") {
    return addonPageResponse("Firewall", layout, updateNotice, async () => {
      const result = await firewallService.state();
      if (!result.ok || !result.data) throw new Error(result.error ?? "the firewall state is unavailable");
      return dashboardView(result.data, lockState("firewall"));
    }, { admin: true });
  }

  // CloudPanel's Firewall pages: the protocols, and a CSRF cookie for the page that sets one.
  if (req.method === "GET" && path === "/api/session") return jsonResponse({ ok: true }, { csrf: newCsrfToken() });
  if (req.method === "GET" && path === "/api/protocols") return protocolsReply(await firewallService.protocols());
  if (req.method === "GET" && path === "/api/sites") {
    const result = await firewallService.state();
    return jsonResponse(result.ok && result.data ? { ...result, html: dashboardView(result.data, lockState("firewall")) } : result, result.ok ? 200 : 500);
  }
  if (req.method === "GET" && path === "/api/panel-gate") {
    const result = await firewallService.panelGate(seenFromRequest(req));
    const view = result.ok && result.data ? result.data : { error: result.error ?? "Panel access could not be read" };
    return jsonResponse({ ok: true, html: panelGateCard(view) });
  }

  if (req.method === "GET" && (path === "/api/hetzner" || path === "/api/netcup")) {
    const provider = path === "/api/hetzner" ? "hetzner" : "netcup";
    const result = await firewallService[provider]();
    const view = result.ok && result.data ? result.data : { state: "error" as const, connected: true, error: result.error ?? `${provider} could not be read` };
    return jsonResponse({ ok: true, ...providerReply(provider, view) });
  }

  if (req.method !== "POST") return jsonResponse({ ok: false, error: "not found" }, 404);

  if (SIMPLE_POSTS[path]) {
    const body = await readMutation(req);
    if (body instanceof Response) return body;
    return actionReply(await SIMPLE_POSTS[path]!());
  }

  if (BOOL_TOGGLES[path]) {
    const body = await readMutation(req);
    if (body instanceof Response) return body;
    if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "enabled must be boolean" }, 400);
    return actionReply(await BOOL_TOGGLES[path]!(body.enabled));
  }

  if (path === "/api/sites") {
    const body = await readMutation(req);
    if (body instanceof Response) return body;
    if (!Array.isArray(body.domains) || body.domains.length === 0
      || !body.domains.every((domain: unknown) => typeof domain === "string") || typeof body.enabled !== "boolean") {
      return jsonResponse({ ok: false, error: "domains must be a non-empty string array and enabled must be boolean" }, 400);
    }
    const result = await firewallService.setSites(body.domains as string[], body.enabled);
    return result.ok && result.data ? jsonResponse({ ...result, html: cloudflareSitesCard(result.data) }) : actionReply(result);
  }

  if (path === "/api/protocols/rule") {
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    const { portRange, source, protocol, id } = body;
    if (typeof portRange !== "string" || typeof source !== "string" || !ruleKey(portRange, source)) {
      return jsonResponse({ ok: false, error: "Port Range must be a port or a range such as 8000-8100, and Source an address or a CIDR" }, 400);
    }
    if (!FIREWALL_PROTOCOLS.includes(protocol as FirewallProtocol) || (id !== undefined && !Number.isSafeInteger(id))) {
      return jsonResponse({ ok: false, error: "a protocol of tcp, udp or both is required" }, 400);
    }
    return protocolsReply(await firewallService.setProtocol({ portRange, source, protocol: protocol as string, id: id as number | undefined }));
  }

  if (path === "/api/hetzner/token") {
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    if (typeof body.token !== "string" || !body.token.trim()) return jsonResponse({ ok: false, error: "Paste the API token Hetzner showed you" }, 400);
    return actionReply(await firewallService.connectHetzner(body.token));
  }

  const switched = /^\/api\/(hetzner|netcup)\/switch$/.exec(path);
  if (switched) {
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    const { enabled, confirm, typed } = body;
    if (typeof enabled !== "boolean" || (confirm !== undefined && typeof confirm !== "string") || (typed !== undefined && typeof typed !== "string")) {
      return jsonResponse({ ok: false, error: "enabled must be boolean" }, 400);
    }
    const set = switched[1] === "netcup" ? firewallService.setNetcup : firewallService.setHetzner;
    return actionReply(await set(enabled, confirm as string | undefined, typed as string | undefined));
  }

  const ssh = /^\/api\/(hetzner|netcup)\/ssh$/.exec(path);
  if (ssh) {
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    if (typeof body.enabled !== "boolean") return jsonResponse({ ok: false, error: "enabled must be boolean" }, 400);
    return actionReply(await firewallService.setProviderSsh(ssh[1] as "hetzner" | "netcup", body.enabled));
  }

  if (path === "/api/panel-gate") {
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    const { level, confirm } = body;
    if (!PANEL_LEVELS.includes(level as PanelLevel) || (confirm !== undefined && typeof confirm !== "string")) {
      return jsonResponse({ ok: false, error: `level must be one of ${PANEL_LEVELS.join(", ")}` }, 400);
    }
    return actionReply(await firewallService.setPanelGate(level as PanelLevel, seenFromRequest(req), confirm as string | undefined));
  }

  if (path === "/api/panel-tunnel") {
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    const { enabled, confirm } = body;
    if (typeof enabled !== "boolean" || (confirm !== undefined && typeof confirm !== "string")) {
      return jsonResponse({ ok: false, error: "enabled must be boolean" }, 400);
    }
    return actionReply(await firewallService.setPanelTunnel(enabled, confirm as string | undefined));
  }

  if (path === "/api/edge/defaults" || path === "/api/edge/zone-choice") {
    const body = await readMutation(req, path === "/api/edge/defaults" ? 8192 : 1024);
    if (body instanceof Response) return body;
    return actionReply(path === "/api/edge/defaults" ? await firewallService.saveEdge(body) : await firewallService.chooseEdgeZone(body));
  }

  if (path === "/api/edge/confirm" || path === "/api/edge/review-zone") {
    const body = await readMutation(req, 1024);
    if (body instanceof Response) return body;
    const field = path === "/api/edge/confirm" ? "token" : "zoneKey";
    const value = body[field];
    if (typeof value !== "string" || !value) {
      return jsonResponse({ ok: false, error: field === "token" ? "review token is required" : "zoneKey is required" }, 400);
    }
    return actionReply(field === "token" ? await firewallService.confirmEdge(value) : await firewallService.reviewEdgeZone(value));
  }

  return jsonResponse({ ok: false, error: "not found" }, 404);
}
