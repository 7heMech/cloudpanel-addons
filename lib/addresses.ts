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
 * An address that cannot be told is null, and stops the sites that use it.
 * Empty means the server has none of that family, so its records are removed;
 * an IPv4 is never taken to be missing, because a server behind a router has no
 * public IPv4 on any interface. Nothing here asks the network.
 */
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { readPanelPublicIp } from "./panel-public-ip";
import { addonStateDir } from "./paths";
import { readState } from "./root-state";

export interface Addresses {
  ipv4: string | null;
  ipv6: string | null;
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

/** Private, shared (RFC 6598), reserved and multicast IPv4; the ranges for documentation are left in, as nothing answers with one. */
const NOT_PUBLIC = /^(?:0|10|127|22[4-9]|2[3-5]\d)\.|^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|192\.0\.0|198\.1[89])\./;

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
    .map((entry) => entry.address.toLowerCase()))];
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

function detectIpv4(interfaces: Interfaces, panel: string | null, look: Look | undefined): Omit<Addresses, "ipv6"> {
  const own = publicAddresses("IPv4", interfaces);
  if (own.length === 1) return { ipv4: own[0]! };
  // One that no interface has is a VPN's or a proxy's.
  if (own.length) return { ipv4: panel && own.includes(panel) ? panel : null };
  const routed = Object.values(interfaces).some((entries) => entries?.some((entry) => !entry.internal && entry.family === "IPv4"));
  const router = routed ? { behindRouter: true as const } : {};
  if (look?.ipv4) return { ...settled(look), ...router };
  const contradicted = look?.misled || (look?.next && look.next.ipv4 !== panel);
  return { ipv4: contradicted ? null : panel, ...router };
}

export function detectAddresses(interfaces: Interfaces = networkInterfaces(), panel = readPanelPublicIp(), looks = readLooks()): Addresses {
  const ipv6 = publicAddresses("IPv6", interfaces);
  return {
    ...detectIpv4(interfaces, isPublicIpv4(panel) ? panel : null, looks.outside),
    ipv6: ipv6.length > 1 ? null : ipv6[0] ?? "",
  };
}

/** The addresses in use: the operator's own, typed or by a DDNS hostname, else what was detected. */
export function serverAddresses(
  server: { ipv4: string; ipv6: string; ddns?: string }, detected: Addresses = detectAddresses(), looks: SavedLooks = readLooks(),
): Addresses {
  const { unconfirmed, ...found } = detected;
  return {
    ...found,
    ...(server.ipv4 ? { ipv4: server.ipv4 }
      : server.ddns ? settled(looks.hosts?.[server.ddns] ?? NO_LOOK)
      : unconfirmed && { unconfirmed }),
    ipv6: server.ipv6 || detected.ipv6,
  };
}

/** The addresses an API token may be limited to. None behind a router: once its address changed, the token would refuse this server. */
export function tokenAddresses({ ipv4, ipv6, behindRouter }: Addresses): string[] {
  return behindRouter ? [] : [ipv4, ipv6].filter((address): address is string => Boolean(address));
}
