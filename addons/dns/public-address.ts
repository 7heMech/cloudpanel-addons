/**
 * Finds this server's IPv4 where its interfaces do not have it, as behind a
 * router. DNS's check and the gateway's watch run this and opening a page never
 * does: what it finds is saved for `lib/addresses.ts`. A wrong address would be
 * written into every site's DNS, so an answer is believed only once the next
 * look agrees, and a look that finds nothing changes nothing.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isPublicIpv4, lookFile, readLook, type Interfaces, type Kernel, type Look } from "../../lib/addresses";
import { readBoundedText } from "../../lib/app-http";
import { runCommandAsync } from "../../lib/command";
import { CLOUDFLARE_IPS_PATH } from "../../lib/paths";
import type { ApiFetch } from "../../lib/provider-http";
import { writeState } from "../../lib/root-state";
import { contains, parseCidr, readCloudflareRangesFrom } from "../firewall/cloud-firewall";

/** Cloudflare's two resolvers, by address: IPv4 for certain, no name to look up, and a certificate that covers both. */
const RESOLVERS = ["1.1.1.1", "1.0.0.1"];
const TRACE_MS = 5_000;
const MAX_TRACE_BYTES = 4 * 1024;

/** Two looks closer together than this are one. Less than the time between two of the gateway's. */
const APART_MS = 20_000;

type Answer = { ipv4: string } | { failed: string; misled?: true };

/** The interface this server's own traffic leaves by, and whether it is a tunnel's. */
interface Route { device: string; tunnel: boolean }

export interface LookOptions {
  interfaces?: Interfaces;
  /** The IPv4 CloudPanel shows. */
  panel?: string;
  kernel?: Kernel;
  fetch?: ApiFetch;
  route?: typeof outgoingRoute;
  /** Cloudflare's ranges, which are never this server's; null when they cannot be read. */
  cloudflare?: string[] | null;
}

/** Where DNS's settings and state are. */
export interface DnsFiles { configFile: string; stateDir: string; rootUid: number }

export function saveLook({ configFile, stateDir, rootUid }: DnsFiles, look: Look): void {
  const file = lookFile(stateDir);
  if (existsSync(configFile)) writeState(file, look, rootUid);
  // Disabling DNS deletes the file, also during a look or this write.
  if (!existsSync(configFile)) rmSync(file, { force: true });
}

/**
 * One look, and what it makes of the saved one. That is read once the answer is
 * there, for the caller to save at once: DNS's check and the gateway both look,
 * and neither is to go by what the other has replaced.
 */
export async function lookOutside({ stateDir, rootUid }: DnsFiles, now: () => number, options?: LookOptions): Promise<Look> {
  const answer = await askOutside(options);
  return settle(readLook(lookFile(stateDir), rootUid), answer, now());
}

/** Whether the last look has only just found the address. */
export function isFresh({ confirmedAt, next, failed }: Look, now: number): boolean {
  const age = now - Date.parse(confirmedAt ?? "");
  return !next && !failed && age >= 0 && age < APART_MS;
}

/** What `answer` makes of `look`. */
export function settle(look: Look, answer: Answer, now: number): Look {
  const { ipv4, confirmedAt, next } = look;
  if ("failed" in answer) {
    return { ipv4, confirmedAt, ...(next && { next }), failed: answer.failed, ...((answer.misled || look.misled) && { misled: true as const }) };
  }
  const at = new Date(now).toISOString();
  const waited = next?.ipv4 === answer.ipv4 ? now - Date.parse(next.at) : NaN;
  if (answer.ipv4 === ipv4 || waited >= APART_MS) return { ipv4: answer.ipv4, confirmedAt: at };
  // A first sighting in the future is from before the clock was set back.
  return { ipv4, confirmedAt, next: waited >= 0 ? next! : { ipv4: answer.ipv4, at } };
}

/** Follows policy routing, which `/proc/net/route` does not show and a VPN uses. */
export async function outgoingRoute(
  destination: string, ask = async (to: string) => (await runCommandAsync("ip", ["-j", "-4", "route", "get", to], TRACE_MS)).stdout, net = "/sys/class/net",
): Promise<Route | null> {
  try {
    const [route] = JSON.parse(await ask(destination)) as { dev?: unknown }[];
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

function isWithin(address: string, ranges: string[]): boolean {
  const own = parseCidr(address);
  return own !== null && ranges.some((raw) => { const range = parseCidr(raw); return range !== null && contains(range, own); });
}

/** The `key=value` lines of Cloudflare's trace, or null when it cannot be asked. */
async function readTrace(url: string, ask: ApiFetch): Promise<Map<string, string> | null> {
  try {
    // An empty User-Agent, because the request is to say nothing about who asks. A connection of its own, as one kept from the last look can stay on the line it was opened on.
    const reply = await ask(url, { headers: { "User-Agent": "" }, redirect: "error", keepalive: false, signal: AbortSignal.timeout(TRACE_MS) });
    if (reply.status !== 200) return null;
    const lines = (await readBoundedText(reply, MAX_TRACE_BYTES)).split("\n");
    const trace = new Map(lines.map((line): [string, string] => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]));
    return trace.has("ip") ? trace : null;
  } catch {
    return null;
  }
}

export async function askOutside({ route: routeTo = outgoingRoute, fetch: ask = fetch, cloudflare = cloudflareRanges() }: LookOptions = {}): Promise<Answer> {
  let connected = false;
  for (const resolver of RESOLVERS) {
    const route = await routeTo(resolver);
    if (!route) continue;
    connected = true;
    if (route.tunnel) return { failed: `its traffic leaves through ${route.device}, as with a VPN`, misled: true };
    const trace = await readTrace(`https://${resolver}/cdn-cgi/trace`, ask);
    if (!trace) continue;
    if (["warp", "gateway"].some((key) => (trace.get(key) ?? "off") !== "off")) return { failed: "its traffic leaves through Cloudflare WARP", misled: true };
    const ipv4 = trace.get("ip")!;
    if (!cloudflare) return { failed: "Cloudflare's address ranges could not be read" };
    if (!isPublicIpv4(ipv4) || isWithin(ipv4, cloudflare)) return { failed: "the address seen outside is not a public one of its own", misled: true };
    return { ipv4 };
  }
  return { failed: connected ? "Cloudflare could not be asked" : "it has no IPv4 connection" };
}
