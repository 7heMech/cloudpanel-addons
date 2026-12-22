// Lightweight CloudPanel master vhost resolution shared by `cli/dashboard.ts`
// (for `clp-addons overview`) and `cli/inject.ts` (for Nginx proxy reconciliation),
// keeping overview free of template-injection and addon dependencies.
import { existsSync, readFileSync } from "node:fs";
import { nginxLayout } from "./paths";

export const NGINX_PROXY_BLOCK_RE = /\r?\n?[ \t]*# clp-addons:proxy:start[\s\S]*?[ \t]*# clp-addons:proxy:end\r?\n?/g;

export interface NginxVhostPaths {
  vhostPath?: string;
  sitesDir?: string;
}

export interface ServerBlock {
  /** Offset of the block's closing `}`, which is where the proxy block is spliced in. */
  end: number;
  /** The block with comments/strings blanked, for matching directives inside it. */
  maskedBody: string;
}

export type MasterVhostResolution =
  | { path: string; content: string; block: ServerBlock }
  | { state: "missing" | "ambiguous"; path?: string; detail: string };

export function stripNginxProxy(content: string): string {
  return content.replace(NGINX_PROXY_BLOCK_RE, "");
}

/**
 * `#` comments and `'`/`"` strings can hide braces and even the word "server",
 * as in a commented-out `# server { listen 8443; }`. Every scanner reads the
 * text with each character inside one blanked to a space. Newlines are kept,
 * so offsets found in the masked copy slice the original. Neither construct
 * survives end of line, matching Nginx.
 */
const NGINX_NOISE_RE = /#[^\n]*|"(?:\\.|[^"\\\n])*(?:"|\\)?|'(?:\\.|[^'\\\n])*(?:'|\\)?/g;

function maskNginxNoise(content: string): string {
  return content.replace(NGINX_NOISE_RE, (noise) => " ".repeat(noise.length));
}

function matchingBrace(masked: string, open: number): number | null {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    const ch = masked.charCodeAt(i);
    if (ch === 123) depth++;
    else if (ch === 125 && --depth === 0) return i;
  }
  return null;
}

function serverBlocks(content: string): ServerBlock[] {
  const masked = maskNginxNoise(content);
  const blocks: ServerBlock[] = [];
  const re = /\bserver\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(masked))) {
    const end = matchingBrace(masked, re.lastIndex - 1);
    if (end === null) continue;
    blocks.push({ end, maskedBody: masked.slice(match.index, end + 1) });
    re.lastIndex = end + 1;
  }
  return blocks;
}

export function listen8443Blocks(content: string): ServerBlock[] {
  return serverBlocks(stripNginxProxy(content))
    .filter((block) => /\blisten\s+[^;]*\b8443\b/.test(block.maskedBody));
}

function cloudpanelMasterVhost(): string {
  return `${nginxLayout().sitesDir}/cloudpanel.conf`;
}

export function masterVhostPath(options: NginxVhostPaths): { path: string } | { detail: string; path?: string } {
  const explicit = options.vhostPath || process.env.CLP_ADDONS_NGINX_VHOST;
  if (explicit) {
    if (!explicit.startsWith("/")) {
      return { path: explicit, detail: "CloudPanel master vhost path must be absolute" };
    }
    return { path: explicit };
  }

  if (options.sitesDir === undefined) return { path: cloudpanelMasterVhost() };
  const sitesDir = options.sitesDir;
  if (!sitesDir.startsWith("/")) {
    return { path: `${sitesDir}/cloudpanel.conf`, detail: "CloudPanel Nginx sites directory must be absolute" };
  }
  const normalizedDir = sitesDir.replace(/\/+$/, "");
  return { path: normalizedDir ? `${normalizedDir}/cloudpanel.conf` : "/cloudpanel.conf" };
}

export function resolveMasterVhost(options: NginxVhostPaths = {}): MasterVhostResolution {
  const candidate = masterVhostPath(options);
  if ("detail" in candidate) {
    return { state: "missing", ...candidate };
  }
  if (!existsSync(candidate.path)) {
    return {
      state: "missing",
      path: candidate.path,
      detail: `CloudPanel master vhost does not exist: ${candidate.path}`,
    };
  }

  let content: string;
  try {
    content = readFileSync(candidate.path, "utf-8");
  } catch {
    return {
      state: "missing",
      path: candidate.path,
      detail: `CloudPanel master vhost could not be read: ${candidate.path}`,
    };
  }

  const blocks = listen8443Blocks(content);
  if (blocks.length !== 1) {
    const reason = blocks.length === 0
      ? "no server block listening on port 8443"
      : `${blocks.length} server blocks listening on port 8443`;
    return {
      state: "ambiguous",
      path: candidate.path,
      detail: `CloudPanel master vhost is ambiguous: ${candidate.path} contains ${reason}`,
    };
  }
  return { path: candidate.path, content, block: blocks[0]! };
}

export function findMasterVhost(options: NginxVhostPaths = {}): string | null {
  const resolved = resolveMasterVhost(options);
  return "content" in resolved ? resolved.path : null;
}

export function masterVhostHost(options: NginxVhostPaths = {}): string | null {
  const resolved = resolveMasterVhost(options);
  if (!("content" in resolved)) return null;
  const match = resolved.block.maskedBody.match(/\bserver_name\s+([^;]+);/);
  if (!match) return null;
  return match[1]!.split(/\s+/).find((name) => name !== "_" && name !== "localhost") ?? null;
}
