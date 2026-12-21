/**
 * Panel access's three levels, and how the request that opened the page came
 * in. Shared by the page and root, so it imports nothing root-only. See
 * "Panel access" in docs/decisions/firewall.md.
 */
import { isIP } from "node:net";
import { proxyHostFromRequest } from "../../lib/request-origin";

export type PanelLevel = "open" | "domain" | "access";
export const PANEL_LEVELS: readonly PanelLevel[] = ["open", "domain", "access"];

/** How the panel's domain reaches this server: through Cloudflare's proxy, a Cloudflare Tunnel, or straight to it. */
export type PanelRoute = "proxied" | "tunnel" | "direct";
const ROUTES: readonly PanelRoute[] = ["direct", "proxied", "tunnel"];

/**
 * What one request shows: the standard-port HTTPS host it came in at,
 * whether Cloudflare passed it on (CF-Ray), and whether the panel's Nginx
 * took it from this server itself (its X-Real-IP, which cli/inject.ts sets).
 */
export interface PanelSeen { host: string | null; cloudflare: boolean; loopback: boolean }

const LOOPBACK = new Set(["127.0.0.1", "::1"]);
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function seenFromRequest(req: Request): PanelSeen {
  const ray = req.headers.get("cf-ray")?.trim() ?? "";
  return {
    host: proxyHostFromRequest(req),
    cloudflare: /^[0-9a-z-]{1,64}$/i.test(ray),
    loopback: LOOPBACK.has(req.headers.get("x-real-ip")?.trim() ?? ""),
  };
}

/** Root's reading of what the page sent; null for anything else. */
export function readSeen(value: unknown): PanelSeen | null {
  if (typeof value !== "object" || value === null) return null;
  const { host, cloudflare, loopback } = value as Record<string, unknown>;
  if (typeof cloudflare !== "boolean" || typeof loopback !== "boolean") return null;
  if (host === null) return { host, cloudflare, loopback };
  if (typeof host !== "string" || host.length > 253 || !HOST_RE.test(host) || isIP(host)) return null;
  return { host, cloudflare, loopback };
}

/**
 * Cloudflare and loopback is cloudflared on this server; Cloudflare from
 * anywhere else is its proxy, which admits loopback too, so a tunnel never
 * reads as stricter than it is. Without CF-Ray it came straight here.
 */
export function routeOf(seen: PanelSeen): PanelRoute {
  if (!seen.cloudflare) return "direct";
  return seen.loopback ? "tunnel" : "proxied";
}

export function isRoute(value: unknown): value is PanelRoute {
  return typeof value === "string" && (ROUTES as readonly string[]).includes(value);
}

/** Higher admits less: Open, then the domain directly, through Cloudflare's proxy, through a tunnel, then Cloudflare Access. */
export function strength(level: PanelLevel, route: PanelRoute | null): number {
  if (level === "open") return 0;
  if (level === "access") return ROUTES.length + 1;
  return ROUTES.indexOf(route ?? "direct") + 1;
}

/** The level-2 status line: how the domain reaches the panel. */
export function routeText(route: PanelRoute, domain: string): string {
  if (route === "tunnel") return `Through a Cloudflare Tunnel at ${domain}`;
  if (route === "proxied") return `Through Cloudflare's proxy at ${domain}`;
  return `Directly at ${domain}, not through Cloudflare`;
}
