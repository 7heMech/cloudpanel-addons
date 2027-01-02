/**
 * Whether the TXT records that prove a zone can be seen where Let's Encrypt
 * looks. A zone's own nameservers are asked, as a resolver would go on
 * answering from its cache.
 */
import { authoritativeTxt, resolveAddresses } from "../firewall/resolve";
import type { ApiFetch } from "../../lib/provider-http";
import type { ChallengeTxt } from "./acme-issue";

/**
 * Asked over HTTPS where a network lets no lookup through to the nameservers.
 * By name, as a server may have only IPv4 or only IPv6.
 */
const OVER_HTTPS = "https://cloudflare-dns.com/dns-query";
/** Long enough for the records to be out: a resolver that misses them keeps that for as long as the zone says. */
const BEFORE_HTTPS_MS = 30_000;
const TIMEOUT_MS = 5_000;

export interface LookupOptions {
  fetch?: ApiFetch;
  resolve?: (host: string) => Promise<string[]>;
  ask?: typeof authoritativeTxt;
}

type Held = Map<string, string[]>;

const lacks = (held: Held, records: ChallengeTxt[]): boolean => records.some(({ name, value }) => !held.get(name)?.includes(value));

/** What a nameserver has at `names`, by whichever of its addresses answers first; null when none does. */
async function heldBy(server: string, names: string[], signal: AbortSignal, { resolve = resolveAddresses, ask = authoritativeTxt }: LookupOptions): Promise<Held | null> {
  const addresses = await resolve(server).catch(() => []);
  const from = async (address: string): Promise<Held> => new Map(await Promise.all(names.map(async (name) => [name, await ask(address, name, signal)] as const)));
  return Promise.any(addresses.map(from)).catch(() => null);
}

async function overHttps(names: string[], signal: AbortSignal, fetcher: ApiFetch): Promise<Held> {
  return new Map(await Promise.all(names.map(async (name) => {
    const reply = await fetcher(`${OVER_HTTPS}?name=${encodeURIComponent(name)}&type=TXT`, {
      headers: { Accept: "application/dns-json" }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    const { Answer = [] } = await reply.json() as { Answer?: { data?: unknown }[] };
    return [name, Answer.map(({ data }) => String(data).replace(/^"|"$/g, ""))] as const;
  })));
}

/**
 * Null once every nameserver of `servers` that answers has all `records`, else
 * what is missing. One that answers nobody does not hold an order up, since
 * Let's Encrypt asks another as well. `waited` is how long they have been out.
 */
export async function missingRecords(
  servers: string[], records: ChallengeTxt[], waited: number, signal: AbortSignal, options: LookupOptions = {},
): Promise<string | null> {
  const names = [...new Set(records.map(({ name }) => name))];
  const held = await Promise.all(servers.map(async (server) => ({ server, held: await heldBy(server, names, signal, options) })));
  signal.throwIfAborted();
  const answered = held.filter((entry) => entry.held !== null);
  if (answered.length) {
    const behind = answered.find((entry) => lacks(entry.held!, records));
    return behind ? `${behind.server} does not have them yet` : null;
  }
  if (waited < BEFORE_HTTPS_MS) return "no nameserver answered";
  const seen = await overHttps(names, signal, options.fetch ?? fetch).catch(() => null);
  return !seen ? "no nameserver answered" : lacks(seen, records) ? "public DNS does not have them yet" : null;
}
