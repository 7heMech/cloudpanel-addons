/**
 * Panel access's three levels, and what the request that opened the page
 * carried of how it came in. Shared by the page and root, so it imports
 * nothing root-only. Root alone reads a way in from it. See "Panel access" in
 * docs/decisions/firewall.md.
 */
import { isIP } from "node:net";
import { normalizeMappedIpv4 } from "../../lib/ip-address";
import { proxyHostFromRequest } from "../../lib/request-origin";

export type PanelLevel = "open" | "domain" | "access";
export const PANEL_LEVELS: readonly PanelLevel[] = ["open", "domain", "access"];

/** How the panel's domain reaches this server: through Cloudflare's proxy, a Cloudflare Tunnel, or straight to it. */
export type PanelRoute = "proxied" | "tunnel" | "direct";
const ROUTES: readonly PanelRoute[] = ["direct", "proxied", "tunnel"];

/** The addresses Panel access's Nginx rules count as this server, as `$realip_remote_addr` spells them. */
export const LOOPBACK = new Set(["127.0.0.1", "::1"]);

/**
 * What one request carried: the standard-port HTTPS host it came in at; `peer`,
 * the address that connected to the panel's Nginx, which cli/inject.ts sets;
 * `hop`, the key and address CloudPanel's custom-domain vhost sets when the
 * request came through it, which only root can check; and whether it had a
 * CF-Ray header.
 */
export interface PanelSeen { host: string | null; peer: string | null; hop: string | null; ray: boolean }

export const NOT_SEEN: PanelSeen = { host: null, peer: null, hop: null, ray: false };

const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** An address as `$realip_remote_addr` spells it, an IPv4-mapped one as IPv4. */
const address = (value: string | null | undefined) => {
  const text = value?.trim() ?? "";
  return text.length <= 45 && isIP(text) ? normalizeMappedIpv4(text) : null;
};

const HOP_RE = /^([0-9a-f]{64}) (\S{1,45})$/;

/** A hop's key and address, or null for any other shape. */
export function hopParts(value: string | null | undefined): { key: string; address: string } | null {
  const match = HOP_RE.exec(value?.trim() ?? "");
  const ip = match ? address(match[2]) : null;
  return ip ? { key: match![1]!, address: ip } : null;
}

const hopOf = (value: string | null | undefined) => {
  const parts = hopParts(value);
  return parts ? `${parts.key} ${parts.address}` : null;
};

export function seenFromRequest(req: Request): PanelSeen {
  return {
    host: proxyHostFromRequest(req),
    peer: address(req.headers.get("x-clp-addons-peer")),
    hop: hopOf(req.headers.get("x-clp-addons-hop")),
    ray: /^[0-9a-z-]{1,64}$/i.test(req.headers.get("cf-ray")?.trim() ?? ""),
  };
}

/** Root's reading of what the page sent; null for anything else. */
export function readSeen(value: unknown): PanelSeen | null {
  if (typeof value !== "object" || value === null) return null;
  const { host, peer, hop, ray } = value as Record<string, unknown>;
  if (typeof ray !== "boolean") return null;
  if (peer !== null && (typeof peer !== "string" || address(peer) !== peer)) return null;
  if (hop !== null && (typeof hop !== "string" || hopOf(hop) !== hop)) return null;
  if (host !== null && (typeof host !== "string" || host.length > 253 || !HOST_RE.test(host) || isIP(host))) return null;
  return { host, peer: peer as string | null, hop: hop as string | null, ray };
}

export function isRoute(value: unknown): value is PanelRoute {
  return typeof value === "string" && (ROUTES as readonly string[]).includes(value);
}

/**
 * Higher admits less: Open; the domain directly, or a name CloudPanel does not
 * serve, whose vhost is not ours to lock; CloudPanel's custom domain through
 * Cloudflare's proxy, then through a tunnel; then Cloudflare Access.
 */
export function strength(level: PanelLevel, route: PanelRoute | null, custom: boolean): number {
  if (level === "open") return 0;
  if (level === "access") return 4;
  if (!custom) return 1;
  return route === "tunnel" ? 3 : route === "proxied" ? 2 : 1;
}

/** The level-2 status line: how the domain reaches the panel. */
export function routeText(route: PanelRoute, domain: string): string {
  if (route === "tunnel") return `Through a Cloudflare Tunnel at ${domain}`;
  if (route === "proxied") return `Through Cloudflare's proxy at ${domain}`;
  return `Directly at ${domain}, not through Cloudflare`;
}
