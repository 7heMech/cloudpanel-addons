/**
 * Panel access's Nginx edits. The panel's own server on 8443 answers loopback
 * only, for the panel's domain, at both locked levels. CloudPanel's
 * custom-domain vhost asks for the origin-pull client certificate under
 * Cloudflare Access, or under Only through its domain admits only Cloudflare
 * or only this server; at every level it tells the panel who connected to it.
 * See "Panel access" in docs/decisions/firewall.md.
 */
import { nginxServers, type NginxBlock } from "../../lib/nginx-config";
import type { PanelRoute } from "./panel-access";

const SITES_TAG = "# clp-addons:panel-gate";
const SITES_LINE_RE = /^[ \t]*ssl_(?:client_certificate|verify_client)[ \t][^\n]*# clp-addons:panel-gate\n/gm;
const PANEL_BLOCK_RE = /^[ \t]*# clp-addons:panel-gate:start\n(?:.*\n)*?[ \t]*# clp-addons:panel-gate:end\n/gm;
const DOMAIN_BLOCK_RE = /^[ \t]*# clp-addons:panel-access:start\n(?:.*\n)*?[ \t]*# clp-addons:panel-access:end\n/gm;
const HOSTNAME_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
export const PEER_GEO_MARKER = "# clp-addons:panel-access";
const LOOPBACK_ONLY = '$realip_remote_addr !~ "^(?:(?:::ffff:)?127\\.0\\.0\\.1|::1)$"';

/**
 * Loopback only, and only for the gated hostname or a loopback name, so a
 * custom domain CloudPanel serves after the gate was turned on is refused
 * rather than proxied in past the gate. `$remote_addr` is X-Forwarded-For's
 * address for the panel's trusted peers, 127.0.0.1 among them; `$host` is the
 * Host header or HTTP/2's :authority, lower case and without the port.
 */
function panelBlock(hostname: string): string {
  return [
    "  # clp-addons:panel-gate:start",
    `  if (${LOOPBACK_ONLY}) {`,
    "    return 444;",
    "  }",
    `  if ($host !~* "^(?:${hostname.replaceAll(".", "\\.")}|127\\.0\\.0\\.1|localhost|\\[?::1\\]?)$") {`,
    "    return 444;",
    "  }",
    "  # clp-addons:panel-gate:end",
    "",
  ].join("\n");
}

const CERT_PATH_RE = /^\/[A-Za-z0-9._/-]+$/;

function servers(content: string): NginxBlock[] | null {
  try { return nginxServers(content); } catch { return null; }
}

const directive = (block: NginxBlock, name: string) => block.directives.filter((entry) => entry.words[0] === name);

/** The custom-domain vhost without either level's edit. */
export function withoutSitesGate(content: string): string {
  return content.replace(SITES_LINE_RE, "").replace(DOMAIN_BLOCK_RE, "");
}

/** The custom-domain vhost's one server block, for `hostname` alone, or why it is not. */
function domainServer(content: string, hostname: string): NginxBlock | string {
  const blocks = servers(content);
  if (!blocks) return "CloudPanel's custom-domain vhost could not be read as Nginx configuration";
  if (blocks.length !== 1) return `CloudPanel's custom-domain vhost has ${blocks.length} server blocks, not one`;
  const block = blocks[0]!;
  const names = directive(block, "server_name");
  if (names.length !== 1 || names[0]!.words.length !== 2 || names[0]!.words[1]!.toLowerCase() !== hostname) {
    return `CloudPanel's custom-domain vhost does not serve ${hostname} alone`;
  }
  return block;
}

/** `lines` right after the server's `server_name`, with its indent; `lines` takes that indent. */
function afterServerName(content: string, block: NginxBlock, lines: (indent: string) => string): string {
  const name = directive(block, "server_name")[0]!;
  const lineEnd = content.indexOf("\n", name.end);
  const at = lineEnd === -1 ? content.length : lineEnd + 1;
  const indent = /^[ \t]*/.exec(content.slice(content.lastIndexOf("\n", name.start) + 1))![0];
  return `${content.slice(0, at)}${lineEnd === -1 ? "\n" : ""}${lines(indent)}${content.slice(at)}`;
}

/**
 * Why the custom-domain vhost cannot take Cloudflare Access, or null: one server block,
 * for `hostname` alone, on 443 with TLS, and no client certificate of its own.
 */
export function sitesGateMisfit(content: string, hostname: string): string | null {
  const block = domainServer(withoutSitesGate(content), hostname);
  if (typeof block === "string") return block;
  if (!directive(block, "listen").some((entry) => entry.words.includes("ssl") && /(?:^|:)443$/.test(entry.words[1] ?? ""))) {
    return "CloudPanel's custom-domain vhost does not listen on 443 with TLS";
  }
  if (directive(block, "ssl_verify_client").length || directive(block, "ssl_client_certificate").length) {
    return "CloudPanel's custom-domain vhost already checks client certificates";
  }
  return null;
}

/** The vhost with the two lines after its `server_name`; null when it does not fit. */
export function withSitesGate(content: string, hostname: string, certPath: string): string | null {
  if (!CERT_PATH_RE.test(certPath)) return null;
  const upstream = withoutSitesGate(content);
  if (sitesGateMisfit(upstream, hostname)) return null;
  return afterServerName(upstream, servers(upstream)![0]!, (indent) =>
    `${indent}ssl_client_certificate ${certPath}; ${SITES_TAG}\n${indent}ssl_verify_client on; ${SITES_TAG}\n`);
}

/** Whether the vhost holds the gate's lines for this certificate. */
export function hasSitesGate(content: string, hostname: string, certPath: string): boolean {
  return withSitesGate(content, hostname, certPath) === content;
}

/** Why the custom-domain vhost cannot take Only through its domain, or null. */
export function domainLockMisfit(content: string, hostname: string): string | null {
  const block = domainServer(withoutSitesGate(content), hostname);
  return typeof block === "string" ? block : null;
}

/**
 * The vhost refusing, with 444 before CloudPanel's own rewrite, any peer but
 * Cloudflare and this server, or any but this server. `$realip_remote_addr`
 * is the connection's own address, which a forwarded header cannot change.
 */
export function withDomainLock(content: string, hostname: string, route: Exclude<PanelRoute, "direct">): string | null {
  const upstream = withoutSitesGate(content);
  const block = domainServer(upstream, hostname);
  if (typeof block === "string") return null;
  const test = route === "tunnel" ? LOOPBACK_ONLY : "$clp_addons_panel_peer = direct";
  return afterServerName(upstream, block, (indent) => [
    "# clp-addons:panel-access:start", `if (${test}) {`, "  return 444;", "}", "# clp-addons:panel-access:end",
  ].map((line) => `${indent}${line}\n`).join(""));
}

export function hasDomainLock(content: string, hostname: string, route: Exclude<PanelRoute, "direct">): boolean {
  return withDomainLock(content, hostname, route) === content;
}

const HOP_TAG = "# clp-addons:panel-hop";
const HOP_LINE_RE = /^[ \t]*proxy_set_header X-Clp-Addons-Hop [^\n]*# clp-addons:panel-hop\n/gm;
export const HOP_KEY_RE = /^[0-9a-f]{64}$/;

export function withoutHopMark(content: string): string {
  return content.replace(HOP_LINE_RE, "");
}

/** The locations of the custom-domain vhost that pass requests on, or why there are none to mark. */
function proxyLocations(content: string): NginxBlock[] | string {
  const blocks = servers(content);
  if (!blocks) return "CloudPanel's custom-domain vhost could not be read as Nginx configuration";
  const found = blocks.flatMap((block) => block.children.filter((child) => child.words[0] === "location" && directive(child, "proxy_pass").length));
  if (!found.length) return "CloudPanel's custom-domain vhost has no location that passes requests to the panel";
  if (found.some((location) => !/^[ \t]*\n/.test(content.slice(location.open)))) {
    return "CloudPanel's custom-domain vhost has a location on one line";
  }
  // One line of its own would keep it from inheriting the headers it now sends.
  if (found.some((location) => !directive(location, "proxy_set_header").length)) {
    return "CloudPanel's custom-domain vhost has a location that passes requests on without proxy_set_header lines of its own";
  }
  return found;
}

export function hopMarkMisfit(content: string): string | null {
  const found = proxyLocations(withoutHopMark(content));
  return typeof found === "string" ? found : null;
}

/**
 * Each location that passes requests to the panel, first telling it who
 * connected to this vhost, after `key`, which no client can read here.
 * `proxy_set_header` replaces whatever the client sent under that name, and a
 * location's own `proxy_set_header` lines keep a server-level one from
 * applying, so it goes in the location.
 */
export function withHopMark(content: string, key: string): string | null {
  if (!HOP_KEY_RE.test(key)) return null;
  const upstream = withoutHopMark(content);
  const found = proxyLocations(upstream);
  if (typeof found === "string") return null;
  let marked = upstream;
  for (const location of [...found].sort((a, b) => b.open - a.open)) {
    const at = marked.indexOf("\n", location.open) + 1;
    const first = location.directives[0];
    const indent = first ? /^[ \t]*/.exec(marked.slice(marked.lastIndexOf("\n", first.start) + 1))![0] : "    ";
    marked = `${marked.slice(0, at)}${indent}proxy_set_header X-Clp-Addons-Hop "${key} $realip_remote_addr"; ${HOP_TAG}\n${marked.slice(at)}`;
  }
  return marked;
}

export function hasHopMark(content: string, key: string): boolean {
  return withHopMark(content, key) === content;
}

/** The one name the custom-domain vhost serves, from its own `server_name`; undefined when it has no single one. */
export function servedName(content: string): string | undefined {
  const blocks = servers(content);
  const names = blocks?.length === 1 ? directive(blocks[0]!, "server_name") : [];
  const name = names.length === 1 && names[0]!.words.length === 2 ? names[0]!.words[1]!.toLowerCase() : undefined;
  return name && HOSTNAME_RE.test(name) ? name : undefined;
}

/** The http-level map from the connection's address to local, cloudflare or direct, from CloudPanel's own list of Cloudflare's ranges. */
export function peerGeo(ranges: string[]): string {
  return [
    PEER_GEO_MARKER,
    "geo $realip_remote_addr $clp_addons_panel_peer {",
    "    default direct;",
    "    127.0.0.1 local;",
    "    ::1 local;",
    ...ranges.map((range) => `    ${range} cloudflare;`),
    "}",
    "",
  ].join("\n");
}

export function withoutPanelGate(content: string): string {
  return content.replace(PANEL_BLOCK_RE, "");
}

function panelServer(content: string): NginxBlock | string {
  const blocks = servers(content);
  if (!blocks) return "the panel's vhost could not be read as Nginx configuration";
  const panel = blocks.filter((block) => directive(block, "listen").some((entry) => /(?:^|:)8443$/.test(entry.words[1] ?? "")));
  if (panel.length !== 1) return `the panel's vhost has ${panel.length} server blocks on 8443, not one`;
  return panel[0]!;
}

export function panelGateMisfit(content: string): string | null {
  const found = panelServer(withoutPanelGate(content));
  return typeof found === "string" ? found : null;
}

/** The panel's vhost with the block first in its 8443 server, before any rewrite there can `break`. */
export function withPanelGate(content: string, hostname: string): string | null {
  if (!HOSTNAME_RE.test(hostname)) return null;
  const upstream = withoutPanelGate(content);
  const block = panelServer(upstream);
  if (typeof block === "string") return null;
  const lineEnd = upstream.indexOf("\n", block.open);
  const at = lineEnd === -1 ? upstream.length : lineEnd + 1;
  return `${upstream.slice(0, at)}${lineEnd === -1 ? "\n" : ""}${panelBlock(hostname)}${upstream.slice(at)}`;
}

export function hasPanelGate(content: string, hostname: string): boolean {
  return withPanelGate(content, hostname) === content;
}
