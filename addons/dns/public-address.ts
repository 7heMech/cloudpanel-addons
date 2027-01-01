/**
 * Finds this server's IPv4 where its interfaces do not have it, as behind a
 * router, and follows a DDNS hostname where the operator gave one. DNS's check
 * runs this and no page ever does: what it finds is saved for
 * `lib/addresses.ts`, because a wrong address would be written into every
 * site's DNS. So an answer is believed only once a later look agrees, and a
 * look that finds nothing changes nothing.
 */
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import {
  isPublicIpv4, NO_LOOK, publicAddresses, type Interfaces, type Kernel, type Look, type SavedLooks,
} from "../../lib/addresses";
import { readBoundedText } from "../../lib/app-http";
import { runCommand } from "../../lib/command";
import { CLOUDFLARE_IPS_PATH } from "../../lib/paths";
import type { ApiFetch } from "../../lib/provider-http";
import { contains, parseCidr, readCloudflareRangesFrom } from "../firewall/cloud-firewall";
import { resolveAddresses } from "../firewall/resolve";

/** Cloudflare's two resolvers, by address: IPv4 for certain, no name to look up, and a certificate that covers both. */
const RESOLVERS = ["1.1.1.1", "1.0.0.1"];
const TRACE_MS = 5_000;
const MAX_TRACE_BYTES = 4 * 1024;

/** Less than the time between two checks, so the next one can agree, and more than a line needs to come back. */
const APART_MS = 10 * 60_000;
/** What a review that is still open shows stays known this long. */
const KEEP_MS = 60 * 60_000;

type Answer = { ipv4: string } | { failed: string; misled?: true };

/** The interface this server's own traffic leaves by, and whether it is a tunnel's. */
interface Route { device: string; tunnel: boolean }

export interface LookOptions {
  interfaces?: Interfaces;
  /** The IPv4 CloudPanel shows. */
  panel?: string;
  kernel?: Kernel;
  fetch?: ApiFetch;
  route?: (destination: string) => Route | null;
  resolve?: (host: string) => Promise<string[]>;
  /** Cloudflare's ranges, which are never this server's; null when they cannot be read. */
  cloudflare?: string[] | null;
}

/** What `answer` makes of `look`. An address that a review shows is believed the first time. */
export function settle(look: Look, answer: Answer, now: number, first: "believe" | "wait" = "wait"): Look {
  const { ipv4, confirmedAt, next } = look;
  if ("failed" in answer) {
    return { ipv4, confirmedAt, ...(next && { next }), failed: answer.failed, ...((answer.misled || look.misled) && { misled: true as const }) };
  }
  const at = new Date(now).toISOString();
  const waited = next?.ipv4 === answer.ipv4 ? now - Date.parse(next.at) : NaN;
  if (answer.ipv4 === ipv4 || waited >= APART_MS || (!ipv4 && first === "believe")) return { ipv4: answer.ipv4, confirmedAt: at };
  // A first sighting in the future is from before the clock was set back.
  return { ipv4, confirmedAt, next: waited >= 0 ? next! : { ipv4: answer.ipv4, at } };
}

/** Follows policy routing, which `/proc/net/route` does not show and a VPN uses. */
export function outgoingRoute(
  destination: string, ask = (to: string) => runCommand("ip", ["-j", "-4", "route", "get", to], TRACE_MS).stdout, net = "/sys/class/net",
): Route | null {
  try {
    const [route] = JSON.parse(ask(destination)) as { dev?: unknown }[];
    const device = String(route?.dev ?? "");
    if (!/^[\w.@-]+$/.test(device)) return null;
    // Ethernet, Wi-Fi, bridges and a container's own link are type 1; WireGuard, tun and PPP are not. A VPN's TAP is, but has flags of its own.
    return { device, tunnel: readFileSync(`${net}/${device}/type`, "utf8").trim() !== "1" || existsSync(`${net}/${device}/tun_flags`) };
  } catch {
    return null;
  }
}

function cloudflareRanges(): string[] | null {
  try { return readCloudflareRangesFrom({ ranges: CLOUDFLARE_IPS_PATH, rootUid: 0, panelUid: null }, "").ranges; } catch { return null; }
}

const NO_RANGES = "Cloudflare's address ranges could not be read";

/** Null when the ranges cannot be read, so an address may be Cloudflare's. */
function isCloudflare(address: string, { cloudflare = cloudflareRanges() }: LookOptions): boolean | null {
  if (!cloudflare) return null;
  const own = parseCidr(address);
  return own !== null && cloudflare.some((raw) => { const range = parseCidr(raw); return range !== null && contains(range, own); });
}

/** The `key=value` lines of Cloudflare's trace, or null when it cannot be asked. */
async function readTrace(url: string, ask: ApiFetch): Promise<Map<string, string> | null> {
  try {
    // An empty User-Agent, because the request is to say nothing about who asks.
    const reply = await ask(url, { headers: { "User-Agent": "" }, redirect: "error", signal: AbortSignal.timeout(TRACE_MS) });
    if (reply.status !== 200) return null;
    const lines = (await readBoundedText(reply, MAX_TRACE_BYTES)).split("\n");
    const trace = new Map(lines.map((line): [string, string] => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]));
    return trace.has("ip") ? trace : null;
  } catch {
    return null;
  }
}

export async function askOutside(options: LookOptions = {}): Promise<Answer> {
  let connected = false;
  for (const resolver of RESOLVERS) {
    const route = (options.route ?? outgoingRoute)(resolver);
    if (!route) continue;
    connected = true;
    if (route.tunnel) return { failed: `its traffic leaves through ${route.device}, as with a VPN`, misled: true };
    const trace = await readTrace(`https://${resolver}/cdn-cgi/trace`, options.fetch ?? fetch);
    if (!trace) continue;
    if (["warp", "gateway"].some((key) => (trace.get(key) ?? "off") !== "off")) return { failed: "its traffic leaves through Cloudflare WARP", misled: true };
    const ipv4 = trace.get("ip")!;
    const cloudflare = isCloudflare(ipv4, options);
    if (cloudflare === null) return { failed: NO_RANGES };
    if (!isPublicIpv4(ipv4) || cloudflare) return { failed: "the address seen outside is not a public one of its own", misled: true };
    return { ipv4 };
  }
  return { failed: connected ? "Cloudflare could not be asked" : "it has no IPv4 connection" };
}

export async function resolveHost(host: string, options: LookOptions = {}): Promise<Answer> {
  let found: string[];
  try {
    found = (await (options.resolve ?? ((name) => resolveAddresses(name, { ipv4Only: true })))(host)).filter((address) => isIP(address) === 4);
  } catch {
    return { failed: `${host} could not be looked up` };
  }
  const [ipv4] = found;
  if (!ipv4) return { failed: `${host} has no IPv4 address` };
  if (found.length > 1) return { failed: `${host} has ${found.length} IPv4 addresses` };
  const cloudflare = isCloudflare(ipv4, options);
  if (cloudflare === null) return { failed: NO_RANGES };
  if (cloudflare) return { failed: `${host} is proxied by Cloudflare, which hides its address; turn the proxy off for it` };
  if (!isPublicIpv4(ipv4)) return { failed: `${host} resolves to ${ipv4}, which is not a public address` };
  return { ipv4 };
}

/**
 * One look, for what `server` needs: nothing with an address typed in or on an
 * interface, else the hostname it names, else the address seen outside.
 */
export async function look(
  server: { ipv4: string; ddns?: string }, saved: SavedLooks, now: number, options: LookOptions = {}, follow = resolveHost,
): Promise<SavedLooks> {
  const { ddns } = server;
  const recent = ({ confirmedAt }: Look) => now - Date.parse(confirmedAt ?? "") < KEEP_MS;
  const hosts = Object.fromEntries(Object.entries(saved.hosts ?? {}).filter(([host, known]) => host !== ddns && recent(known)));
  if (!server.ipv4 && ddns) hosts[ddns] = settle(saved.hosts?.[ddns] ?? NO_LOOK, await follow(ddns, options), now, "believe");
  const ask = !server.ipv4 && !ddns && !publicAddresses("IPv4", options.interfaces).length;
  const known = saved.outside ?? NO_LOOK;
  return {
    ...(ask ? { outside: settle(known, await askOutside(options), now) } : recent(known) && { outside: known }),
    ...(Object.keys(hosts).length && { hosts }),
  };
}
