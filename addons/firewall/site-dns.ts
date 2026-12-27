// Whether the sites go through Cloudflare, for Setup: where public DNS sends
// each hostname they answer to, looked up a few seconds at a time and kept, so
// a check is quick on a server with many sites.
import type { SetupCheck } from "../../lib/addon-definition";
import { compareAscii } from "../../lib/compare";
import { named } from "../../lib/named";
import { withFileLockSync } from "../../lib/file-lock";
import { tableColumns, withoutStandIns, withPanelDb } from "../../lib/panel-db";
import { addonStateDir } from "../../lib/paths";
import { readState, writeState } from "../../lib/root-state";
import {
  customDomain, DEFAULT_HOST_PATHS, destinationOf, generatedAlias, hostnamesBySite, LOOKUPS_AT_ONCE, parseCidr, readCloudflareRangesFrom,
  type Cidr, type Destination, type HostOptions, type HostPaths, type SiteHostnames,
} from "./cloud-firewall";
import { resolveAddresses } from "./resolve";

interface SiteDnsPaths extends HostPaths { ranges: string; stateFile: string }

export interface SiteDnsOptions extends HostOptions {
  paths?: Partial<SiteDnsPaths>;
  now?: () => number;
  /** How long one check waits for lookups; those it did not start are asked first at the next. */
  budgetMs?: number;
  /** An administrator is looking at Setup, so what is not proxied is asked again. */
  fresh?: boolean;
  /** Also CloudPanel's own domain, which a provider's firewall refuses direct visitors of too. */
  withPanel: () => boolean;
  /** Redirects' stand-in sites, as read from its state unless a test gives them. */
  standIns?: Set<string>;
}

/** `at`: when it was last asked, answered or not, so a name whose DNS hangs waits its turn behind the others. */
type Known = Record<string, { destination: Destination; at: number }>;

const KEPT_MS = 10 * 60_000;
/** For what is not proxied while Setup is open: it is what the administrator is fixing. */
const FRESH_KEPT_MS = 20_000;
/** Well within what Setup gives a check, and Setup's page waits for it. */
const BUDGET_MS = 3_000;
/** For UDP and again for TCP, so the second nameserver still gets its turn when the first is down. */
const ASK_MS = 700;

/** What the lookups found; `unknown` for one that DNS did not settle in time, and nothing for one there was no time to ask. */
async function lookUp(hosts: string[], cloudflare: Cidr[], options: SiteDnsOptions): Promise<Map<string, Destination>> {
  const resolve = options.resolve ?? ((host: string) => resolveAddresses(host, { timeoutMs: ASK_MS }));
  const found = new Map<string, Destination>();
  const waiting = hosts.values();
  let over = false;
  const work = Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, async () => {
    for (const host of waiting) {
      if (over) return;
      found.set(host, "unknown");
      found.set(host, await destinationOf(host, cloudflare, resolve));
    }
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise((done) => { timer = setTimeout(done, options.budgetMs ?? BUDGET_MS); })]);
  over = true;
  clearTimeout(timer);
  return new Map(found);
}

interface SiteDns { sites: Map<string, SiteHostnames>; panel?: string; at: (host: string) => Destination }

const namesOf = (sites: Map<string, SiteHostnames>) => [...sites.values()].flatMap(({ hosts }) => hosts);

const readKnown = (paths: SiteDnsPaths): Known => readState<{ hosts?: Known }>(paths.stateFile, paths.rootUid, () => ({})).hosts ?? {};

function cloudflareRanges(paths: SiteDnsPaths): Cidr[] {
  try { return readCloudflareRangesFrom(paths, "the sites").ranges.map(parseCidr).filter((cidr): cidr is Cidr => cidr !== null); }
  catch { throw new Error("CloudPanel's list of Cloudflare's addresses could not be read"); }
}

async function readSiteDns(paths: SiteDnsPaths, options: SiteDnsOptions): Promise<SiteDns> {
  const now = (options.now ?? Date.now)();
  const sites = hostnamesBySite(paths);
  if (!sites.size) return { sites, at: () => "unknown" };
  const panel = options.withPanel() ? customDomain(paths) : undefined;
  const hosts = [...new Set([...namesOf(sites), ...(panel ? [panel] : [])])];
  const cloudflare = cloudflareRanges(paths);

  const stored = readKnown(paths);
  const age = (host: string) => { const at = stored[host]?.at; return at === undefined || at > now ? Infinity : now - at; };
  const due = hosts.filter((host) => age(host) >= (options.fresh && stored[host]?.destination !== "cloudflare" ? FRESH_KEPT_MS : KEPT_MS))
    .sort((a, b) => (age(a) === age(b) ? 0 : age(b) - age(a)));
  const found = due.length ? await lookUp(due, cloudflare, options) : new Map<string, Destination>();
  let known: Known = stored;
  if (found.size) {
    withFileLockSync(`${paths.stateFile}.lock`, 5, "another check of the sites' DNS is being saved", () => {
      // Another process may have looked some up meanwhile. A time ahead of now that was
      // there before is from a clock since set back.
      const latest = readKnown(paths);
      known = Object.fromEntries(hosts.flatMap((host) => {
        const destination = found.get(host);
        const last = latest[host];
        if (!destination || (last && last.at > now && last.at !== stored[host]?.at && last.destination !== "unknown")) return last ? [[host, last]] : [];
        // A lookup DNS could not settle leaves what an earlier one found.
        return [[host, { destination: destination === "unknown" ? last?.destination ?? destination : destination, at: now }]];
      }));
      writeState(paths.stateFile, { hosts: known }, paths.rootUid);
    });
  }
  return { sites, ...(panel ? { panel } : {}), at: (host) => known[host]?.destination ?? "unknown" };
}

/** Setup runs its checks at once, and the two here ask the same. */
const running = new Map<string, Promise<SiteDns>>();

function siteDns(options: SiteDnsOptions): Promise<SiteDns> {
  const paths: SiteDnsPaths = { ...DEFAULT_HOST_PATHS, stateFile: `${addonStateDir("firewall")}/site-dns.json`, ...options.paths };
  const current = running.get(paths.stateFile);
  if (current) return current;
  const asked = readSiteDns(paths, options).finally(() => running.delete(paths.stateFile));
  running.set(paths.stateFile, asked);
  return asked;
}

const NO_SITES: SetupCheck = { state: "na", reason: "No sites yet" };
const unchecked = (hosts: string[]): SetupCheck => ({ state: "todo", reason: `The DNS of ${named(hosts)} could not be checked yet` });
const elsewhere = (destination: Destination) => destination.startsWith("resolves to ");

/** The wildcards and regular expressions among the names of sites that are otherwise done. */
const unread = (sites: SiteHostnames[]) => sites.flatMap(({ patterns }) => patterns).sort(compareAscii);

export async function sitesProxiedCheck(options: SiteDnsOptions): Promise<SetupCheck> {
  const { sites, panel, at } = await siteDns(options);
  if (!sites.size) return NO_SITES;
  const own = namesOf(sites);
  const hosts = [...new Set([...own, ...(panel ? [panel] : [])])].sort(compareAscii);
  const listed = (wanted: (host: string) => boolean) => hosts.filter(wanted).map((host) => host === panel ? `${host} (CloudPanel)` : host);
  const outside = listed((host) => elsewhere(at(host)));
  if (outside.length) return { state: "todo", reason: `${named(outside)} ${outside.length === 1 ? "does" : "do"} not go through Cloudflare` };
  const unknown = listed((host) => at(host) === "unknown");
  if (unknown.length) return unchecked(unknown);
  if (!own.some((host) => at(host) === "cloudflare")) return { state: "todo", reason: "No site has a DNS record yet" };
  const bare = hosts.filter((host) => at(host) === "nowhere" && !generatedAlias(host, hosts)).length;
  const patterns = unread([...sites.values()]);
  return { state: "done", reason: ["Every site with a DNS record goes through Cloudflare",
    ...(bare ? [`${bare} hostname${bare === 1 ? " has" : "s have"} none`] : []),
    ...(patterns.length ? [`${named(patterns)} cannot be looked up`] : [])].join("; ") };
}

/** `covered`: the provider firewall that already refuses direct visitors of every site. */
export async function cloudflareOnlyCheck(options: SiteDnsOptions, covered: string | null): Promise<SetupCheck> {
  if (covered) return { state: "done", reason: `The ${covered} does this for every site` };
  const { sites: all, at } = await siteDns(options);
  // Firewall leaves out Redirects' stand-ins.
  const sites = withoutStandIns([...all].map(([domain_name, names]) => ({ domain_name, ...names })), options.standIns);
  if (!sites.length) return NO_SITES;
  const only = withPanelDb(options.paths?.panelDb ?? DEFAULT_HOST_PATHS.panelDb, (db) => new Set(tableColumns(db, "site").has("allow_traffic_from_cloudflare_only")
    ? db.query<{ domain_name: string }, []>("SELECT domain_name FROM site WHERE allow_traffic_from_cloudflare_only = 1").all().map((row) => String(row.domain_name).toLowerCase()) : []));
  // A site one of whose hostnames goes around Cloudflare would stop answering there.
  const open = sites.filter(({ domain_name, hosts }) => !only.has(domain_name) && !hosts.some((host) => elsewhere(at(host))));
  const unknown = open.filter(({ hosts }) => hosts.some((host) => at(host) === "unknown"));
  const through = open.filter((site) => !unknown.includes(site) && site.hosts.some((host) => at(host) === "cloudflare"));
  const names = (list: typeof sites) => list.map(({ domain_name }) => domain_name);
  const lacking = names(through.filter(({ patterns }) => !patterns.length));
  if (lacking.length) return { state: "todo", reason: `${named(lacking)} also ${lacking.length === 1 ? "answers" : "answer"} visitors who go around Cloudflare` };
  if (unknown.length) return unchecked(names(unknown));
  if (through.length) {
    return { state: "todo", reason: `Check the DNS of ${named(unread(through))} first: only sites with every hostname on Cloudflare can refuse other visitors` };
  }
  if (!sites.some(({ domain_name }) => only.has(domain_name))) return { state: "na", reason: "No site goes through Cloudflare yet" };
  return { state: "done", reason: "Every site that goes through Cloudflare refuses other visitors" };
}
