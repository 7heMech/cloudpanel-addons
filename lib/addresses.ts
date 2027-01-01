/**
 * What `{ipv4}` and `{ipv6}` are when the operator has not said, in this order:
 *
 * 1. The only public address of the family on the server's interfaces. What is
 *    sent to it arrives here, whatever way the server's own traffic leaves.
 * 2. With several public IPv4, the one CloudPanel shows, if it is one of them.
 * 3. With none, as behind a router, the address DNS's check found by asking
 *    outside (`addons/dns/public-address.ts`), and until it has settled on one,
 *    the one CloudPanel shows, unless the last look contradicts it.
 *
 * Several public IPv6 are a question for the operator, except behind a router,
 * where a PC gives itself more than one and any lasting one reaches it.
 *
 * An address that cannot be told is null, and stops the sites that use it.
 * Empty means the server has none of that family, so its records are removed;
 * an IPv4 is never taken to be missing, because a server behind a router has no
 * public IPv4 on any interface. Nothing here asks the network.
 */
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { canonicalIp } from "./ip-address";
import { readPanelPublicIp } from "./panel-public-ip";
import { addonStateDir } from "./paths";
import { readState } from "./root-state";

export interface Addresses {
  ipv4: string | null;
  ipv6: string | null;
  /** Several IPv6 that all reach this server: whichever its records have already stays, and `ipv6` is for those with none. */
  ipv6Any?: string[];
  /** The interfaces have only private IPv4, so the public one is a router's and can change. */
  behindRouter?: true;
  /** The last look did not confirm `ipv4`: it saw another address, or none (null). */
  unconfirmed?: { seen: string | null };
}

/** What looking for an IPv4 has found so far. */
export interface Look {
  /** The address in use; null until looks settle on one. */
  ipv4: string | null;
  /** When a look last found `ipv4`. */
  confirmedAt: string | null;
  /** Another address and when it was first seen; used once a later look finds it too. */
  next?: { ipv4: string; at: string };
  /** Why the last look found none. */
  failed?: string;
  /** What kept the last look from an answer, such as a VPN, misleads CloudPanel too. */
  misled?: true;
}

export interface SavedLooks {
  /** This server's address as a service outside sees it. */
  outside?: Look;
  /** What each DDNS hostname resolves to. */
  hosts?: Record<string, Look>;
}

export const NO_LOOK: Look = { ipv4: null, confirmedAt: null };

/** Private, shared (RFC 6598), reserved and multicast IPv4, and 25.0.0.0/8, which VPNs such as Hamachi give out; the ranges for documentation are left in, as nothing answers with one. */
const NOT_PUBLIC = /^(?:0|10|25|127|22[4-9]|2[3-5]\d)\.|^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|192\.0\.0|198\.1[89])\./;

export function isPublicIpv4(address: string): boolean {
  return isIP(address) === 4 && !NOT_PUBLIC.test(address);
}

function globalAddress(address: string): boolean {
  if (isIP(address) === 4) return isPublicIpv4(address);
  // Global unicast is 2000::/3; that leaves out link-local, unique-local, loopback and multicast.
  return /^[23][0-9a-f]{0,3}:/i.test(address) && !/^2001:db8:/i.test(address);
}

export type Interfaces = NodeJS.Dict<{ address: string; family: string; internal: boolean }[]>;

export function publicAddresses(family: "IPv4" | "IPv6", interfaces: Interfaces = networkInterfaces()): string[] {
  return [...new Set(Object.values(interfaces).flatMap((entries) => entries ?? [])
    .filter((entry) => !entry.internal && entry.family === family && globalAddress(entry.address))
    .map((entry) => canonicalIp(entry.address)))];
}

/** The kernel's own lists: they say of each IPv6 what `networkInterfaces` leaves out, and which interface leads to the router. */
export interface Kernel { ipv6: () => string; routes: () => string }
const KERNEL: Kernel = {
  ipv6: () => readFileSync("/proc/net/if_inet6", "latin1"),
  routes: () => readFileSync("/proc/net/route", "latin1"),
};
/** Temporary, a duplicate, deprecated or tentative: what privacy extensions made for a day, what ends with an old prefix, or what is not in use yet. */
const PASSING = 0x01 | 0x08 | 0x20 | 0x40;
/** Without an end, so set by hand. */
const PERMANENT = 0x80;

const rows = (text: string) => text.split("\n").map((line) => line.trim().split(/\s+/));

/** The interfaces of the IPv4 default route, so not a container bridge's; a VPN leaves it in place beside its own. Null when it cannot be read. */
function uplinksOf(kernel: Kernel): Set<string | undefined> | null {
  try {
    return new Set(rows(kernel.routes()).filter((row) => row[1] === "00000000" && row[7] === "00000000").map(([device]) => device));
  } catch {
    return null;
  }
}

/** One of several IPv6 behind a router, the same as long as there is no better one; null when none is sure to last. */
function chooseIpv6(own: string[], kernel: Kernel): Pick<Addresses, "ipv6" | "ipv6Any"> {
  const uplinks = uplinksOf(kernel);
  let list: string[][];
  try { list = rows(kernel.ipv6()); } catch { return { ipv6: null, ipv6Any: own }; }
  if (!uplinks) return { ipv6: null, ipv6Any: own };
  const lasting = list.flatMap(([hex = "", , , , flags = "", device]) => {
    const address = canonicalIp(hex.replace(/.{4}(?=.)/g, "$&:"));
    const state = Number.parseInt(flags, 16);
    return own.includes(address) && !(state & PASSING) ? [{ address, rank: (uplinks.has(device) ? 0 : 2) + (state & PERMANENT ? 0 : 1) }] : [];
  }).sort((a, b) => a.rank - b.rank || (a.address < b.address ? -1 : 1));
  return lasting[0] && lasting[0].rank < 2 ? { ipv6: lasting[0].address, ipv6Any: lasting.map(({ address }) => address) } : { ipv6: null, ipv6Any: own };
}

function savedLook(value: unknown): Look {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<Look>;
  const ipv4 = (address: unknown): address is string => typeof address === "string" && isPublicIpv4(address);
  return {
    ipv4: ipv4(raw.ipv4) ? raw.ipv4 : null,
    confirmedAt: typeof raw.confirmedAt === "string" ? raw.confirmedAt : null,
    ...(raw.next && ipv4(raw.next.ipv4) && typeof raw.next.at === "string" && { next: { ipv4: raw.next.ipv4, at: raw.next.at } }),
    ...(typeof raw.failed === "string" && { failed: raw.failed }),
    ...(raw.misled === true && { misled: true as const }),
  };
}

export function parseLooks(value: unknown): SavedLooks {
  const raw = (value && typeof value === "object" ? value : {}) as { outside?: unknown; hosts?: unknown };
  const hosts = Object.entries(raw.hosts && typeof raw.hosts === "object" ? raw.hosts : {});
  return {
    ...(raw.outside ? { outside: savedLook(raw.outside) } : {}),
    ...(hosts.length ? { hosts: Object.fromEntries(hosts.map(([host, look]) => [host, savedLook(look)])) } : {}),
  };
}

export const LOOKS_FILE = `${addonStateDir("dns")}/public-address.json`;

/** A file that is damaged, or that this process may not read, counts as none: the next look starts over. */
export function readLooks(file = LOOKS_FILE, rootUid = 0): SavedLooks {
  try {
    return parseLooks(readState<unknown>(file, rootUid, () => null));
  } catch {
    return {};
  }
}

const settled = (look: Look): Pick<Addresses, "ipv4" | "unconfirmed"> => ({
  ipv4: look.ipv4,
  ...((look.next || look.failed) && { unconfirmed: { seen: look.next?.ipv4 ?? null } }),
});

function detectIpv4(interfaces: Interfaces, panel: string | null, look: Look | undefined, kernel: Kernel): Omit<Addresses, "ipv6"> {
  const own = publicAddresses("IPv4", interfaces);
  if (own.length === 1) return { ipv4: own[0]! };
  // One that no interface has is a VPN's or a proxy's.
  if (own.length) return { ipv4: panel && own.includes(panel) ? panel : null };
  // Without a default route a private IPv4 is a container bridge's, as on a server with IPv6 only.
  const routed = Object.values(interfaces).some((entries) => entries?.some((entry) => !entry.internal && entry.family === "IPv4")) && uplinksOf(kernel)?.size !== 0;
  const router = routed ? { behindRouter: true as const } : {};
  if (look?.ipv4) return { ...settled(look), ...router };
  const contradicted = look?.misled || (look?.next && look.next.ipv4 !== panel);
  return { ipv4: contradicted ? null : panel, ...router, ...(look?.failed && !contradicted && panel && { unconfirmed: { seen: null } }) };
}

export function detectAddresses(
  interfaces: Interfaces = networkInterfaces(), panel = readPanelPublicIp(), looks = readLooks(), kernel = KERNEL,
): Addresses {
  const ipv4 = detectIpv4(interfaces, isPublicIpv4(panel) ? panel : null, looks.outside, kernel);
  const ipv6 = publicAddresses("IPv6", interfaces);
  if (ipv6.length < 2) return { ...ipv4, ipv6: ipv6[0] ?? "" };
  return { ...ipv4, ...(ipv4.behindRouter ? chooseIpv6(ipv6, kernel) : { ipv6: null }) };
}

/** The addresses in use: the operator's own, typed or by a DDNS hostname, else what was detected. */
export function serverAddresses(
  server: { ipv4: string; ipv6: string; ddns?: string }, detected: Addresses = detectAddresses(), looks: SavedLooks = readLooks(),
): Addresses {
  const { unconfirmed, ipv6Any, ...found } = detected;
  return {
    ...found,
    ...(!server.ipv6 && ipv6Any && { ipv6Any }),
    ...(server.ipv4 ? { ipv4: server.ipv4 }
      : server.ddns ? settled(looks.hosts?.[server.ddns] ?? NO_LOOK)
      : unconfirmed && { unconfirmed }),
    ipv6: server.ipv6 || detected.ipv6,
  };
}

/** The addresses an API token may be limited to. None behind a router or with a DDNS hostname: once the address changed, the token would refuse this server. */
export function tokenAddresses({ ipv4, ipv6, behindRouter }: Addresses, { hosts } = readLooks()): string[] {
  return behindRouter || hosts ? [] : [ipv4, ipv6].filter((address): address is string => Boolean(address));
}
