/**
 * What the provider firewalls in front of this server share, whichever
 * provider holds it: Cloudflare's list as rules, the two roles and their ports,
 * CloudPanel's own Firewall rules as rules, what a set of firewalls lets
 * through, which open-to-anyone firewalls a change needs and whether the one
 * for CloudPanel's rules is, how 8443 follows the Panel gate, the review the
 * sites switch shows, and what the Setup checklist keeps. Each
 * provider maps its own firewalls to `Guard`s and carries out the plan through
 * its API. See "Provider firewalls" in docs/decisions/firewall.md.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { failAction } from "../../lib/action";
import { compareAscii } from "../../lib/compare";
import { runCommand, type CommandResult } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { panelCustomDomain, PANEL_CUSTOM_DOMAIN_FILE, PANEL_CUSTOM_DOMAIN_VHOST } from "../../lib/panel-custom-domain";
import { withPanelDb } from "../../lib/panel-db";
import { addonConfigFile, CLOUDFLARE_IPS_PATH, DISTRO_NGINX_SITES_DIR, PANEL_DB, ROOT_UID, UFW_DIR } from "../../lib/paths";
import { readState, writeState } from "../../lib/root-state";
import { panelUserUid } from "../../lib/sso-auth";
import { trustedText } from "../../lib/trusted-file";
import { resolveAddresses } from "./resolve";
import { DEFAULT_FIREWALL_PATHS, ipv4, ipv6, panelRulePorts, type PanelRulePorts } from "./protocols";

export type CloudRole = "web" | "panel";
/**
 * `name` lets only Cloudflare reach the ports; `open` lets anyone. The sites
 * switch picks web's; 8443 follows the Panel gate, which admits it through no
 * firewall of the addon's, so the panel's `name` is only ever taken off.
 */
export const CLOUD_ROLES: Record<CloudRole, { name: string; open: string; ports: number[] }> = {
  web: { name: "clp-addons-cloudflare-web", open: "clp-addons-open-web", ports: [80, 443] },
  panel: { name: "clp-addons-cloudflare-panel", open: "clp-addons-open-panel", ports: [8443] },
};
/** The one switch a provider card has. */
export const SITES_SWITCH = "Sites through Cloudflare only";
export const ROLES = Object.keys(CLOUD_ROLES) as CloudRole[];
export type Access = "cloudflare" | "open";
export const RULE_DESCRIPTION = "Cloudflare, kept current by clp-addons";
export const OPEN_DESCRIPTION = "Anyone, kept by clp-addons";
export const ANYONE = ["0.0.0.0/0", "::/0"];
export const RULES_DESCRIPTION = "CloudPanel's Firewall page, kept current by clp-addons";
/** The addon's firewall that keeps CloudPanel's own rules open: one per server, since each server has its own rules. */
export const rulesName = (serverId: number) => `clp-addons-rules-${serverId}`;
const MAX_RANGES_BYTES = 64 * 1024;

// --- Address ranges ---------------------------------------------------------

export interface Cidr { v6: boolean; bits: bigint; prefix: number; text: string; hostBits: boolean }

function maskBits(bits: bigint, width: number, prefix: number): bigint {
  const shift = BigInt(width - prefix);
  return (bits >> shift) << shift;
}

/** An address or a CIDR, always written as `network/prefix`. */
export function parseCidr(raw: string): Cidr | null {
  const [address = "", prefixText, extra] = raw.trim().split("/");
  if (extra !== undefined || (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText))) return null;
  const v4 = ipv4(address);
  const v6 = v4 ? null : ipv6(address);
  if (!v4 && !v6) return null;
  const width = v4 ? 32 : 128;
  const prefix = prefixText === undefined ? width : Number(prefixText);
  if (prefix > width) return null;
  let bits = 0n;
  for (const group of v4 ?? v6!) bits = (bits << (v4 ? 8n : 16n)) | BigInt(group);
  const network = maskBits(bits, width, prefix);
  let text: string;
  if (v4) {
    text = [24n, 16n, 8n, 0n].map((shift) => String((network >> shift) & 255n)).join(".");
  } else {
    const groups = [112n, 96n, 80n, 64n, 48n, 32n, 16n, 0n].map((shift) => Number((network >> shift) & 0xffffn));
    let best = -1, length = 0;
    for (let i = 0; i < 8;) {
      if (groups[i] !== 0) { i++; continue; }
      let j = i;
      while (j < 8 && groups[j] === 0) j++;
      if (j - i > length) { best = i; length = j - i; }
      i = j;
    }
    const hex = groups.map((group) => group.toString(16));
    text = length < 2 ? hex.join(":") : `${hex.slice(0, best).join(":")}::${hex.slice(best + length).join(":")}`;
  }
  return { v6: !v4, bits: network, prefix, text: `${text}/${prefix}`, hostBits: network !== bits };
}

export function contains(outer: Cidr, inner: Cidr): boolean {
  const width = outer.v6 ? 128 : 32;
  return outer.v6 === inner.v6 && outer.prefix <= inner.prefix && maskBits(inner.bits, width, outer.prefix) === outer.bits;
}

function sortRanges(ranges: Cidr[]): string[] {
  return [...ranges].sort((a, b) => Number(a.v6) - Number(b.v6) || (a.bits < b.bits ? -1 : a.bits > b.bits ? 1 : a.prefix - b.prefix))
    .map((range) => range.text);
}

/** A list of addresses in canonical form, deduplicated and sorted, for comparing what two providers spell differently. */
export function canonicalList(list: string[] | null | undefined): string[] {
  return [...new Set((list ?? []).map((ip) => parseCidr(ip)?.text ?? ip))].sort();
}

/**
 * CloudPanel's `/etc/nginx/cloudflare/ips`: `allow <range>;` lines and a final
 * `deny all;`. Anything else in it is refused, since an empty or wrong list
 * here would shut out every visitor.
 */
export function parseCloudflareRanges(text: string): string[] {
  const ranges = new Map<string, Cidr>();
  for (const [index, line] of text.split("\n").entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || /^deny\s+all\s*;$/.test(trimmed)) continue;
    const raw = /^allow\s+(\S+?)\s*;$/.exec(trimmed)?.[1];
    const range = raw ? parseCidr(raw) : null;
    if (!raw || !range) throw new Error(`line ${index + 1} is not an allow line with an address range`);
    if (range.hostBits) throw new Error(`${raw} on line ${index + 1} is not a network address`);
    if (range.prefix < (range.v6 ? 16 : 8)) throw new Error(`${raw} on line ${index + 1} is wider than any Cloudflare range`);
    ranges.set(range.text, range);
  }
  const list = [...ranges.values()];
  if (!list.length) throw new Error("it lists no ranges");
  if (!list.some((range) => !range.v6)) throw new Error("it lists no IPv4 ranges");
  if (!list.some((range) => range.v6)) throw new Error("it lists no IPv6 ranges");
  return sortRanges(list);
}

export interface CloudflareRanges { ranges: string[]; refreshedAt: number; hash: string }

export interface RangesSource { ranges: string; rootUid: number; panelUid: number | null }

/**
 * The list, read only from a file root or the panel account owns and no one
 * else can write. `unchanged` names what a failure leaves alone.
 */
export function readCloudflareRangesFrom(source: RangesSource, unchanged: string): CloudflareRanges {
  const owners = [source.rootUid, source.panelUid ?? panelUserUid() ?? source.rootUid];
  let text: string;
  let refreshedAt: number;
  try {
    const fd = openSync(source.ranges, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > MAX_RANGES_BYTES || !owners.includes(info.uid) || (info.mode & 0o022) !== 0) {
        throw new Error("are not in a trusted regular file");
      }
      text = readFileSync(fd, "utf8");
      refreshedAt = Math.floor(info.mtimeMs / 1000);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(`Cloudflare's ranges in ${source.ranges} ${code === "ENOENT" ? "are missing" : code ? "cannot be read" : errorMessage(error)}; ${unchanged} were not changed`);
  }
  let ranges: string[];
  try { ranges = parseCloudflareRanges(text); }
  catch (error) { throw new Error(`Cloudflare's ranges in ${source.ranges} are unusable: ${errorMessage(error)}; ${unchanged} were not changed`); }
  return { ranges, refreshedAt, hash: createHash("sha256").update(ranges.join("\n")).digest("hex") };
}

/**
 * Whether a server whose list was refreshed at `refreshedAt` may rewrite rules
 * another wrote from a list of `written`. A time more than a day ahead of this
 * server's clock is not believed, so a writer with a wrong clock cannot hold
 * the rules for good.
 */
export function mayRewriteAt(written: number, refreshedAt: number, now = Date.now()): boolean {
  return !Number.isFinite(written) || written <= refreshedAt || written > now / 1000 + 86_400;
}

// --- CloudPanel's own rules -------------------------------------------------

/** One rule of the firewall for CloudPanel's own rules: `port` is a port or `from-to`, `sources` canonical and sorted. */
export interface ServerRule { protocol: "tcp" | "udp"; port: string; sources: string[] }

export interface PanelRules { rows: PanelRulePorts[]; hash: string }

/** CloudPanel's Firewall rules with the protocol Firewall keeps for each; throws when they cannot be read. */
export function readPanelRules(paths: { protocolsFile: string; panelDb: string; rootUid: number }): PanelRules {
  let rows: PanelRulePorts[];
  try {
    rows = panelRulePorts({ paths: { stateFile: paths.protocolsFile, panelDb: paths.panelDb, rootUid: paths.rootUid } });
  } catch (error) {
    throw new Error(`CloudPanel's Firewall rules could not be read: ${errorMessage(error)}`);
  }
  const sorted = rows.map((row) => JSON.stringify([row.portRange, row.source, row.protocols])).sort();
  return { rows, hash: createHash("sha256").update(sorted.join("\n")).digest("hex") };
}

/** The TCP ports the role firewalls govern, which the firewall for CloudPanel's rules leaves to them. */
const ROLE_PORTS = ROLES.flatMap((role) => CLOUD_ROLES[role].ports);
const PANEL_PORT = CLOUD_ROLES.panel.ports[0]!;

function cutPorts(from: number, to: number, holes: number[]): [number, number][] {
  const parts: [number, number][] = [];
  let start = from;
  for (const hole of [...holes].sort((a, b) => a - b)) {
    if (hole < start || hole > to) continue;
    if (hole > start) parts.push([start, hole - 1]);
    start = hole + 1;
  }
  if (start <= to) parts.push([start, to]);
  return parts;
}

/**
 * The rules of the firewall that keeps CloudPanel's own rules open: each rule's
 * ports, protocol and source, less TCP 80, 443 and 8443, which the role
 * firewalls govern. CloudPanel also opens UDP 443 to anyone for HTTP/3; that
 * stays open unless the sites answer only Cloudflare, which never reaches a
 * server over HTTP/3, so it would only let everyone else past Cloudflare. UDP
 * 443 from a limited source stays either way: it lets no one else past. A
 * rule whose source is not an address or a range is left out; the review
 * names its port if that closes. With `only`, just those TCP ports.
 */
export function serverRules(rows: PanelRulePorts[], webCloudflare: boolean, only: number[] | null = null): ServerRule[] {
  const groups = new Map<string, { protocol: "tcp" | "udp"; from: number; to: number; sources: Cidr[] }>();
  const add = (protocol: "tcp" | "udp", from: number, to: number, source: Cidr) => {
    const holes = protocol === "tcp" ? ROLE_PORTS : webCloudflare && source.prefix === 0 ? [443] : [];
    const parts = !only ? cutPorts(from, to, holes)
      : protocol === "tcp" ? only.filter((port) => from <= port && port <= to && !ROLE_PORTS.includes(port)).map((port): [number, number] => [port, port]) : [];
    for (const [start, end] of parts) {
      const key = `${protocol} ${start} ${end}`;
      const group = groups.get(key) ?? { protocol, from: start, to: end, sources: [] };
      group.sources.push(source);
      groups.set(key, group);
    }
  };
  for (const row of rows) {
    const source = parseCidr(row.source);
    const [from = 0, to = from] = row.portRange.split("-").map(Number);
    if (!source) continue;
    for (const protocol of row.protocols) add(protocol, from, to, source);
  }
  if (!webCloudflare && !only) for (const anyone of ANYONE) add("udp", 443, 443, parseCidr(anyone)!);
  return [...groups.values()]
    .sort((a, b) => compareAscii(a.protocol, b.protocol) || a.from - b.from || a.to - b.to)
    .map((group) => ({
      protocol: group.protocol,
      port: group.from === group.to ? String(group.from) : `${group.from}-${group.to}`,
      // A source another source of the rule already holds adds nothing.
      sources: sortRanges(group.sources.filter((source, index) => !group.sources.some((other, at) =>
        other !== source && contains(other, source) && (other.prefix < source.prefix || at < index)))),
    }));
}

// --- What a set of firewalls lets through -----------------------------------

/** One inbound rule, as every provider's maps to it. `port` is a port, a range, or `any`. */
export interface InboundRule {
  protocol: string;
  port: string;
  sources: string[];
  accept: boolean;
  /** Optional client source port or range; omitted or empty matches any source port. */
  sourcePorts?: string | null;
}

/** A firewall, or a policy, by what it lets in, in the order the provider applies its rules. */
export interface Guard { name: string; rules: InboundRule[] }

type IpInterval = [bigint, bigint];
const MAX_V4 = (1n << 32n) - 1n;
const MAX_V6 = (1n << 128n) - 1n;
const ALL_PORTS: [number, number] = [1, 65535];
/** The source ports clients connect from; a rule limited to lower ones lets no ordinary client in. */
const CLIENT_SOURCE_PORTS: [number, number] = [1024, 65535];

/** A port or a range; no connection uses port 0, so `0` covers nothing and `0-65535` every port. */
function parsePortRange(port: string): [number, number] | null {
  if (port === "any") return ALL_PORTS;
  const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(port);
  if (!match) return null;
  const from = Number(match[1]);
  const to = Number(match[2] ?? match[1]);
  return to <= 65535 && from <= to ? [Math.max(from, 1), to] : null;
}

/**
 * Whether a rule decides a connection to `port` from `sport`. A port or range
 * that cannot be read is taken the way that errs safe: with `leanOpen`, which
 * asks what is or was open, an unreadable accept matches and an unreadable drop
 * does not; otherwise, which asks what still connects, the reverse.
 */
function decides(rule: InboundRule, protocol: string, port: number, sport: number, leanOpen: boolean): boolean {
  if (rule.protocol !== protocol) return false;
  const ports = parsePortRange(rule.port);
  const sports = rule.sourcePorts ? parsePortRange(rule.sourcePorts) : ALL_PORTS;
  if ((ports && (port < ports[0] || port > ports[1])) || (sports && (sport < sports[0] || sport > sports[1]))) return false;
  return ports && sports ? true : rule.accept === leanOpen;
}

function portSlices(from: number, to: number, ranges: [number, number][]): [number, number][] {
  const cuts = new Set<number>([from, to + 1]);
  for (const [rFrom, rTo] of ranges) {
    if (rTo < from || rFrom > to) continue;
    cuts.add(Math.max(from, rFrom));
    cuts.add(Math.min(to, rTo) + 1);
  }
  const sorted = [...cuts].sort((a, b) => a - b);
  const slices: [number, number][] = [];
  for (let i = 0; i < sorted.length - 1; i++) slices.push([sorted[i]!, sorted[i + 1]! - 1]);
  return slices;
}

/** The ranges the rules of a protocol name, as `pick` reads them from each rule, for cutting into slices every rule matches whole or not at all. */
function rangesOf(guards: Guard[], protocol: string, pick: (rule: InboundRule) => string | null | undefined): [number, number][] {
  return guards.flatMap((guard) => guard.rules)
    .filter((rule) => rule.protocol === protocol)
    .map((rule) => { const text = pick(rule); return text ? parsePortRange(text) : null; })
    .filter((range): range is [number, number] => range !== null);
}

function cidrInterval(cidr: Cidr): IpInterval {
  const width = cidr.v6 ? 128 : 32;
  return [cidr.bits, cidr.bits + ((1n << BigInt(width - cidr.prefix)) - 1n)];
}

function subtractIntervals(from: IpInterval[], cut: IpInterval[]): IpInterval[] {
  let out = from;
  for (const [cs, ce] of cut) {
    if (!out.length) break;
    const next: IpInterval[] = [];
    for (const [s, e] of out) {
      if (ce < s || cs > e) { next.push([s, e]); continue; }
      if (cs > s) next.push([s, cs - 1n]);
      if (ce < e) next.push([ce + 1n, e]);
    }
    out = next;
  }
  return out;
}

function intersectIntervals(a: IpInterval[], b: IpInterval[]): IpInterval[] {
  const out: IpInterval[] = [];
  for (const [as, ae] of a) {
    for (const [bs, be] of b) {
      const s = as > bs ? as : bs;
      const e = ae < be ? ae : be;
      if (s <= e) out.push([s, e]);
    }
  }
  return out;
}

function ruleIntervals(rule: InboundRule, v6: boolean): IpInterval[] {
  const out: IpInterval[] = [];
  for (const raw of rule.sources) {
    const cidr = parseCidr(raw);
    if (cidr && cidr.v6 === v6) out.push(cidrInterval(cidr));
  }
  return out;
}

/** First-match-wins accepted IP intervals on one destination port and one source port. */
function acceptedOnSlice(guards: Guard[], fallsOpen: boolean, protocol: string, port: number, sport: number, v6: boolean, leanOpen: boolean): IpInterval[] {
  let undecided: IpInterval[] = [[0n, v6 ? MAX_V6 : MAX_V4]];
  const accepted: IpInterval[] = [];
  for (const guard of guards) {
    for (const rule of guard.rules) {
      if (!decides(rule, protocol, port, sport, leanOpen)) continue;
      const hit = intersectIntervals(undecided, ruleIntervals(rule, v6));
      if (!hit.length) continue;
      if (rule.accept) accepted.push(...hit);
      undecided = subtractIntervals(undecided, hit);
      if (!undecided.length) return accepted;
    }
  }
  if (fallsOpen && undecided.length) accepted.push(...undecided);
  return accepted;
}

/**
 * Whether clients of the family reach the port: from some client source port
 * with `leanOpen`, which asks whether it was open, else from every one, which
 * asks whether it still connects.
 */
function allowsPort(guards: Guard[], fallsOpen: boolean, protocol: "tcp" | "udp", port: number, v6: boolean, leanOpen = false): boolean {
  const slices = portSlices(...CLIENT_SOURCE_PORTS, rangesOf(guards, protocol, (rule) => rule.sourcePorts));
  const accepts = ([sport]: [number, number]) => acceptedOnSlice(guards, fallsOpen, protocol, port, sport, v6, leanOpen).length > 0;
  return leanOpen ? slices.some(accepts) : slices.every(accepts);
}

/** Whether, from some client source port, clients of the family reached the port before and no longer do after. */
function lostOn(before: Guard[], beforeOpen: boolean, after: Guard[], afterOpen: boolean, protocol: "tcp" | "udp", port: number, v6: boolean): boolean {
  return portSlices(...CLIENT_SOURCE_PORTS, rangesOf([...before, ...after], protocol, (rule) => rule.sourcePorts)).some(([sport]) =>
    acceptedOnSlice(before, beforeOpen, protocol, port, sport, v6, true).length > 0
    && !acceptedOnSlice(after, afterOpen, protocol, port, sport, v6, false).length);
}

function anyTcpAllowed(guards: Guard[], port: number, leanOpen = false): boolean {
  return allowsPort(guards, false, "tcp", port, false, leanOpen) || allowsPort(guards, false, "tcp", port, true, leanOpen);
}

/**
 * Whether some source of the family can reach every port in `[from, to]`
 * through these guards, evaluated in assignment order at rule boundaries.
 * `fallsOpen` is what happens when no rule decides.
 */
export function allows(guards: Guard[], fallsOpen: boolean, protocol: "tcp" | "udp", from: number, to: number, v6: boolean): boolean {
  return portSlices(from, to, rangesOf(guards, protocol, (rule) => rule.port)).every(([port]) => allowsPort(guards, fallsOpen, protocol, port, v6));
}

export interface Opening { port: number; firewall: string; sources: string[] }

/**
 * What another guard still lets reach the role's ports from outside Cloudflare,
 * from any source port, excluding sources shadowed by earlier drops. Every
 * guard that lets a source in is named, not only the first, so the operator
 * sees all there is to change.
 */
export function openToOthers(role: CloudRole, others: Guard[], ranges: string[]): Opening[] {
  const cfV4: IpInterval[] = [];
  const cfV6: IpInterval[] = [];
  for (const raw of ranges) {
    const cidr = parseCidr(raw);
    if (cidr) (cidr.v6 ? cfV6 : cfV4).push(cidrInterval(cidr));
  }
  const found: Opening[] = [];
  for (const port of CLOUD_ROLES[role].ports) {
    // Each source, and whether no earlier drop takes any of it on some source port.
    const byGuard = others.map(() => new Map<string, boolean>());
    for (const [sport] of portSlices(...ALL_PORTS, rangesOf(others, "tcp", (rule) => rule.sourcePorts))) {
      let droppedV4: IpInterval[] = [];
      let droppedV6: IpInterval[] = [];
      for (let i = 0; i < others.length; i++) {
        for (const rule of others[i]!.rules) {
          if (!decides(rule, "tcp", port, sport, true)) continue;
          if (!rule.accept) {
            droppedV4 = [...droppedV4, ...ruleIntervals(rule, false)];
            droppedV6 = [...droppedV6, ...ruleIntervals(rule, true)];
            continue;
          }
          for (const raw of rule.sources) {
            const source = parseCidr(raw);
            if (!source) continue;
            const dropped = source.v6 ? droppedV6 : droppedV4;
            const cf = source.v6 ? cfV6 : cfV4;
            if (subtractIntervals(subtractIntervals([cidrInterval(source)], dropped), cf).length > 0) {
              const whole = !intersectIntervals([cidrInterval(source)], dropped).length;
              byGuard[i]!.set(source.text, Boolean(byGuard[i]!.get(source.text)) || whole);
            }
          }
        }
      }
    }
    for (let i = 0; i < others.length; i++) {
      if (byGuard[i]!.size) found.push({ port, firewall: others[i]!.name, sources: [...byGuard[i]!].map(([text, whole]) => whole ? text : `some of ${text}`) });
    }
  }
  return found;
}

export function describeOpenings(openings: Opening[], noun = "firewall"): string[] {
  return openings.map((opening) => {
    const anyone = opening.sources.some((source) => ANYONE.includes(source));
    return `${opening.port} is still open to ${anyone ? "anyone" : opening.sources.join(", ")} through ${noun} ${opening.firewall}.`;
  });
}

/** The ports sshd listens on that no guard allows from anywhere. */
export function sshMissing(ports: number[], others: Guard[]): number[] {
  return ports.filter((port) => !anyTcpAllowed(others, port));
}

// --- This server ------------------------------------------------------------

/**
 * The ports SSH is configured to listen on: those of an active `ssh.socket`,
 * as on Ubuntu 24.04, where `sshd -T` fails until the first login after a boot
 * and does not know a port set on the socket. Otherwise sshd's own, where
 * `ListenAddress` overrides `Port`. None when neither can be read.
 */
function configuredSshPorts(run: (command: string, args: string[]) => CommandResult): number[] {
  const socket = run("systemctl", ["show", "ssh.socket", "-p", "ActiveState", "-p", "Listen"]);
  const read = (text: string, line: RegExp) => [...new Set([...text.matchAll(line)].map((match) => Number(match[1])))];
  if (socket.ok && /^ActiveState=active$/m.test(socket.stdout)) {
    const ports = read(socket.stdout, /^Listen=\S*:(\d{1,5}) \(Stream\)$/gm);
    if (ports.length) return ports;
  }
  const config = run("sshd", ["-T"]);
  if (!config.ok) return [];
  const listed = (line: RegExp) => read(config.stdout, line);
  const addresses = listed(/^listenaddress \S*:(\d{1,5})(?:\s.*)?$/gm);
  return addresses.length ? addresses : listed(/^port (\d{1,5})$/gm);
}

/**
 * The TCP ports sshd listens on: those `ss` shows as sshd's, or as systemd's
 * for a socket-activated one; the configured ones when it shows none. A port
 * a user forwards with `ssh -R` is sshd's in `ss` too, so one that is not
 * configured counts only where no configured one listens or where a server and
 * not a session holds it, as with a second sshd, and never on loopback.
 */
export function sshPorts(run: (command: string, args: string[]) => CommandResult = (command, args) => runCommand(command, args, 10_000)): number[] {
  const configured = configuredSshPorts(run);
  const ports = new Set<number>();
  const others: { port: number; pids: string[] }[] = [];
  const ss = run("ss", ["-Htlnp"]);
  for (const line of ss.ok ? ss.stdout.split("\n") : []) {
    const [, address = "", digits] = /^(.*):(\d{1,5})$/.exec(line.trim().split(/\s+/)[3] ?? "") ?? [];
    const port = Number(digits);
    const pids = [...line.matchAll(/\("sshd",pid=(\d+)/g)].map((match) => match[1]!);
    if (!(port > 0 && port < 65536) || (!pids.length && !/\("systemd",pid=/.test(line))) continue;
    if (configured.includes(port)) ports.add(port);
    else if (pids.length && !/^(127\.|\[::1\]|\[::ffff:127\.)/.test(address)) others.push({ port, pids });
  }
  if (!ports.size) return inOrder(others.length ? others.map(({ port }) => port) : configured);
  const servers = others.length ? sshdServers(run) : new Set<string>();
  for (const { port, pids } of others) if (pids.some((pid) => servers.has(pid))) ports.add(port);
  return inOrder(ports);
}

const inOrder = (ports: Iterable<number>) => [...new Set(ports)].sort((a, b) => a - b);

/** The sshd processes that are servers: OpenSSH titles one "sshd: … [listener] …", and a session after its user. */
function sshdServers(run: (command: string, args: string[]) => CommandResult): Set<string> {
  const listed = run("ps", ["-C", "sshd", "-o", "pid=,args="]);
  return new Set([...(listed.ok ? listed.stdout : "").matchAll(/^\s*(\d+) sshd: .*\[listener\]/gm)].map((match) => match[1]!));
}

/** The ports the SSH switch may open, only ever ones sshd's configuration names. */
export function sshPortsToOpen(run: (command: string, args: string[]) => CommandResult = (command, args) => runCommand(command, args, 10_000)): number[] {
  const configured = configuredSshPorts(run);
  return sshPorts(run).filter((port) => configured.includes(port));
}

/** sshd's ports, or 22 when neither ss nor its configuration names one, so a closing SSH is never missed. */
function sshPortsOr22(run?: (command: string, args: string[]) => CommandResult): number[] {
  const ports = sshPorts(run);
  return ports.length ? ports : [22];
}

/** Where public DNS sends a hostname's visitors; `unknown` when it could not be asked. */
export type Destination = "cloudflare" | "nowhere" | "unknown" | `resolves to ${string}`;

export async function destinationOf(host: string, cloudflare: Cidr[], resolve: (host: string) => Promise<string[]>): Promise<Destination> {
  const addresses = await resolve(host).catch(() => null);
  if (!addresses) return "unknown";
  if (!addresses.length) return "nowhere";
  const outside = addresses.filter((address) => {
    const cidr = parseCidr(address);
    return !cidr || !cloudflare.some((range) => contains(range, cidr));
  });
  // Sorted, so a resolver's rotating order does not change the review's digest.
  return outside.length ? `resolves to ${[...new Set(outside)].sort().join(", ")}` : "cloudflare";
}

/** A small resolver, such as dnsmasq or Unbound on this server, drops what it has no room for. */
export const LOOKUPS_AT_ONCE = 6;
/** Then no further lookup starts, so a dead resolver leaves the change itself time to finish. */
const LOOKUPS_BUDGET_MS = 45_000;

async function destinationsOf(
  hosts: string[], ranges: string[], resolve: (host: string) => Promise<string[]>,
): Promise<{ host: string; destination: Destination }[]> {
  const cloudflare = ranges.map(parseCidr).filter((cidr): cidr is Cidr => cidr !== null);
  const deadline = performance.now() + LOOKUPS_BUDGET_MS;
  const found: { host: string; destination: Destination }[] = [];
  const waiting = hosts.values();
  await Promise.all(Array.from({ length: LOOKUPS_AT_ONCE }, async () => {
    for (const host of waiting) {
      found.push({ host, destination: performance.now() < deadline ? await destinationOf(host, cloudflare, resolve) : "unknown" });
    }
  }));
  return found;
}

/** The files a review reads on this server. */
export interface HostPaths {
  panelDb: string;
  nginxSitesDir: string;
  customDomain: string;
  customDomainVhost: string;
  /** CloudPanel's Firewall page protocols, for the ports a change would close. */
  protocolsFile: string;
  /** ProFTPD's configuration, for its passive ports. */
  proftpdDir: string;
  /** ufw's configuration and rules, for whether it lets ProFTPD's ports in. */
  ufwDir: string;
  /** Present while the Terminal addon is enabled, which the page then offers as the way to a shell. */
  terminalConfig: string;
  rootUid: number;
  panelUid: number | null;
}

export const DEFAULT_HOST_PATHS: HostPaths & { ranges: string; vendor: string } = {
  ranges: CLOUDFLARE_IPS_PATH,
  panelDb: PANEL_DB,
  nginxSitesDir: DISTRO_NGINX_SITES_DIR,
  customDomain: PANEL_CUSTOM_DOMAIN_FILE,
  customDomainVhost: PANEL_CUSTOM_DOMAIN_VHOST,
  protocolsFile: DEFAULT_FIREWALL_PATHS.stateFile,
  proftpdDir: "/etc/proftpd",
  ufwDir: UFW_DIR,
  terminalConfig: addonConfigFile("terminal"),
  vendor: "/sys/class/dmi/id/sys_vendor",
  rootUid: ROOT_UID,
  panelUid: null,
};

export interface HostOptions {
  /** A hostname's A and AAAA addresses; none when it does not resolve. Throws when DNS cannot tell. */
  resolve?: (host: string) => Promise<string[]>;
  run?: (command: string, args: string[]) => CommandResult;
}

/** Every hostname the sites answer to. */
const siteHostnames = (paths: HostPaths): string[] => [...new Set([...hostnamesBySite(paths).values()].flatMap(({ hosts }) => hosts))];

/** `patterns`: the wildcards and regular expressions, which cannot be looked up. */
export interface SiteHostnames { hosts: string[]; patterns: string[] }

/** What each site answers to: its domain and the other names its vhost's server_name lists. */
export function hostnamesBySite(paths: HostPaths): Map<string, SiteHostnames> {
  if (!existsSync(paths.panelDb)) return new Map();
  const domains = withPanelDb(paths.panelDb, (db) => db.query("SELECT domain_name FROM site ORDER BY domain_name").all()
    .map((row) => String((row as { domain_name: unknown }).domain_name).toLowerCase()));
  return new Map(domains.map((domain) => {
    const hosts = new Set([domain]);
    const patterns = new Set<string>();
    const vhost = trustedText(`${paths.nginxSitesDir}/${domain}.conf`, paths.rootUid)?.replace(/(^|\s)#.*$/gm, "$1");
    for (const match of vhost?.matchAll(/(?:^|[\s;{}])server_name\s+([^;]+);/g) ?? []) {
      for (const name of match[1]!.trim().split(/\s+/)) {
        const host = name.replace(/^(["'])(.*)\1$/, "$2").toLowerCase().replace(/\.$/, "");
        if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) { if (!parseCidr(host)) hosts.add(host); }
        else if (/[*~]|^\./.test(host)) patterns.add(host);
      }
    }
    return [domain, { hosts: [...hosts], patterns: [...patterns] }];
  }));
}

/** Whether it is the `www1.` name CloudPanel adds to a site by itself, which nobody gives a DNS record. */
export const generatedAlias = (host: string, hosts: readonly string[]) => host.startsWith("www1.") && hosts.includes(host.slice(5));

export function customDomain(paths: HostPaths): string | undefined {
  return panelCustomDomain([paths.rootUid, paths.panelUid ?? panelUserUid() ?? paths.rootUid], paths.customDomain, paths.customDomainVhost);
}

/** A port range a review checks, for the address families (`true` for IPv6) that reach it now. */
interface Watched { protocol: "tcp" | "udp"; from: number; to: number; kind: "ssh" | "ftp" | "rule"; families: boolean[] }

/** The port ProFTPD listens on and its passive range, while it runs; nothing when it does not. */
export function ftpPorts(run: (command: string, args: string[]) => CommandResult, proftpdDir: string, rootUid = 0): [number, number][] {
  const ss = run("ss", ["-Htlnp"]);
  if (!ss.ok) return [];
  const ports = new Set<number>();
  for (const line of ss.stdout.split("\n")) {
    if (!/\("proftpd",pid=/.test(line)) continue;
    const port = Number(/:(\d{1,5})$/.exec(line.trim().split(/\s+/)[3] ?? "")?.[1]);
    if (port > 0 && port < 65536) ports.add(port);
  }
  if (!ports.size) return [];
  const found: [number, number][] = [...ports].map((port) => [port, port]);
  let files: string[] = [`${proftpdDir}/proftpd.conf`];
  try { files = [...files, ...readdirSync(`${proftpdDir}/conf.d`).filter((name) => name.endsWith(".conf")).map((name) => `${proftpdDir}/conf.d/${name}`)]; } catch { /* none */ }
  for (const file of files) {
    const text = trustedText(file, rootUid) ?? "";
    for (const match of text.matchAll(/^[ \t]*PassivePorts[ \t]+(\d{1,5})[ \t]+(\d{1,5})[ \t]*$/gim)) {
      const from = Number(match[1]), to = Number(match[2]);
      if (from >= 1 && from <= to && to <= 65535) found.push([from, to]);
    }
  }
  return found;
}

/** The TCP ports ufw lets in from somewhere: every port while ufw is not enabled, or its files cannot be read. */
export function ufwTcpPorts(ufwDir: string): [number, number][] {
  const all: [number, number][] = [[1, 65535]];
  let conf: string;
  try { conf = readFileSync(`${ufwDir}/ufw.conf`, "utf8"); } catch { return all; }
  if (!/^\s*ENABLED\s*=\s*yes\s*$/m.test(conf)) return all;
  const ranges: [number, number][] = [];
  for (const file of ["user.rules", "user6.rules"]) {
    let text = "";
    try { text = readFileSync(`${ufwDir}/${file}`, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return all;
    }
    for (const line of text.split("\n")) {
      const [action, proto, port, , , , direction] = /^### tuple ### (.*)$/.exec(line.trim())?.[1]!.split(" ") ?? [];
      if (action !== "allow" || (proto !== "tcp" && proto !== "any") || direction !== "in" || !port) continue;
      if (port === "any") return all;
      for (const part of port.split(",")) {
        const [from = 0, to = from] = part.split(":").map(Number);
        if (from >= 1 && from <= to && to <= 65535) ranges.push([from, to]);
      }
    }
  }
  return ranges;
}

/**
 * The ports sshd listens on, ProFTPD's where ufw lets them in, and those
 * CloudPanel's Firewall page opens; `unread` when the page's rules could not
 * be read. Behind the Panel gate, 8443 closing is what the gate asked for.
 */
function watchedPorts(paths: HostPaths, options: HostOptions, gateOn = false): { list: Watched[]; unread: boolean } {
  const watched = watchedAll(paths, options);
  if (!gateOn) return watched;
  const list = watched.list.flatMap((item) => item.protocol !== "tcp" ? [item]
    : cutPorts(item.from, item.to, [PANEL_PORT]).map(([from, to]) => ({ ...item, from, to })));
  return { list, unread: watched.unread };
}

function watchedAll(paths: HostPaths, options: HostOptions): { list: Watched[]; unread: boolean } {
  const both = [false, true];
  const list: Watched[] = sshPortsOr22(options.run).map((port) => ({ protocol: "tcp", from: port, to: port, kind: "ssh", families: both }));
  const covered = (protocol: string, from: number, to: number, v6: boolean) =>
    list.some((item) => item.protocol === protocol && item.from <= from && to <= item.to && item.families.includes(v6));
  const ftp = ftpPorts(options.run ?? ((command, args) => runCommand(command, args, 10_000)), paths.proftpdDir, paths.rootUid);
  if (ftp.length) {
    const open = ufwTcpPorts(paths.ufwDir);
    for (const [from, to] of ftp) {
      for (const [start, end] of open) {
        const a = Math.max(from, start), b = Math.min(to, end);
        if (a <= b && !covered("tcp", a, b, false)) list.push({ protocol: "tcp", from: a, to: b, kind: "ftp", families: both });
      }
    }
  }
  let rules: PanelRulePorts[];
  try {
    rules = readPanelRules(paths).rows;
  } catch {
    return { list, unread: true };
  }
  for (const rule of rules) {
    const [from = 0, to = from] = rule.portRange.split("-").map(Number);
    // ufw opens a rule only for its source's family; one that cannot be read is checked for both.
    const source = parseCidr(rule.source);
    for (const protocol of rule.protocols) {
      const families = (source ? [source.v6] : both).filter((v6) => !covered(protocol, from, to, v6));
      if (!families.length) continue;
      const same = list.find((item) => item.kind === "rule" && item.protocol === protocol && item.from === from && item.to === to);
      if (same) same.families = both.filter((v6) => same.families.includes(v6) || families.includes(v6));
      else list.push({ protocol, from, to, kind: "rule", families });
    }
  }
  return { list, unread: false };
}

// --- Planning a switch ------------------------------------------------------

/** A provider's firewalls on this server as a change sees them, with how to read each one as a `Guard`. */
export interface PlanContext<F> {
  serverName: string;
  attached: F[];
  /** The attached firewalls that are not the addon's. */
  others: F[];
  cloudflare: Record<CloudRole, F | null>;
  open: Record<CloudRole, F | null>;
  /** Whether the provider lets in what no attached rule decides, now. */
  fallsOpenNow: boolean;
  guard: (firewall: F) => Guard;
  /** Whether it would with only these attached. */
  fallsOpenAfter: (after: F[]) => boolean;
  /** One of the addon's firewalls as it will be, for checking a change before it exists. */
  standIn: (role: CloudRole, access: Access) => F;
  /** The addon's firewall for CloudPanel's own rules, while it is on this server. */
  rules: F | null;
  /** It as it will be, by whether the sites answer only Cloudflare; null while CloudPanel's rules cannot be read. */
  rulesStandIn: (webCloudflare: boolean) => F | null;
  /** The only ports `rules` holds, as the SSH switch opened them beside firewalls of the operator's that close the rest on purpose. */
  sshOnly: number[] | null;
  /** The Panel gate is on, so no firewall of the addon's admits 8443. */
  gateOn: boolean;
  /** Only the gate, or a change that stopped half way, keeps the open firewall for 8443 off here, so it goes on once the gate is off. */
  gateClosed: boolean;
  /** The provider may still be carrying out an earlier change, which what it shows may not include yet. */
  pending?: boolean;
  /** What the addon's own firewalls let in besides ports, such as ICMPv6, which following the gate must not take away. */
  keeps?: Kept[];
}

/** Traffic the addon's firewalls let in from every port's worth of a source, such as ICMP, or NTP replies from port 123. */
export interface Kept { what: string; protocol: string; sourcePort?: number; families: boolean[] }

export interface Plan<F> {
  /** The roles whose Cloudflare firewall is on this server afterwards. */
  cloudflare: Set<CloudRole>;
  /** The roles whose open firewall is on this server afterwards. */
  open: Set<CloudRole>;
  /** The firewall for CloudPanel's own rules on this server afterwards, as it will be. */
  rules: F | null;
  /** Every firewall on this server afterwards, the operator's first. */
  after: F[];
}

/** Whether the firewall for CloudPanel's own rules belongs beside a role firewall: it is there, or nothing of the operator's would otherwise make the provider drop by default. */
export const rulesWanted = (present: boolean, othersLeaveOpen: boolean): boolean => present || othersLeaveOpen;

/**
 * The addon's firewalls on this server with the sites switch `sites`. A role
 * without its Cloudflare firewall gets its open one where no other firewall
 * allows any of its ports and they would otherwise close: when nothing closed
 * them before, while its Cloudflare firewall comes off, or while the open one
 * is already there. 8443 has no Cloudflare firewall: behind the Panel gate it
 * gets none, and otherwise its open one also where only the gate kept it off.
 * A port another firewall closed on purpose stays closed. When
 * nothing left would close a port, nothing of the addon's stays. While any of
 * the role firewalls stays, so does the one for CloudPanel's own rules, added
 * when nothing of the operator's makes the provider drop by default.
 */
export function planFor<F>(ctx: PlanContext<F>, sites: boolean): Plan<F> {
  const cloudflare = new Set<CloudRole>(sites ? ["web"] : []);
  const open = new Set<CloudRole>();
  const base = [...ctx.others, ...[...cloudflare].map((each) => ctx.cloudflare[each] ?? ctx.standIn(each, "cloudflare"))];
  if (!ctx.fallsOpenAfter(base)) {
    const others = ctx.others.map(ctx.guard);
    const attached = ctx.attached.map(ctx.guard);
    for (const each of ROLES) {
      if (cloudflare.has(each) || (each === "panel" && ctx.gateOn)) continue;
      const ports = CLOUD_ROLES[each].ports;
      // Only when nothing of the operator's allows any of the ports: the open firewall opens them all.
      const needed = ports.every((port) => !anyTcpAllowed(others, port));
      const reachableNow = ctx.fallsOpenNow || ports.some((port) => anyTcpAllowed(attached, port, true))
        || (each === "panel" && ctx.gateClosed && addonAttached(ctx));
      if (needed && (ctx.open[each] || reachableNow)) open.add(each);
    }
  }
  const wanted = cloudflare.size + open.size > 0 && rulesWanted(ctx.rules !== null, ctx.fallsOpenAfter(ctx.others));
  // CloudPanel's rules that cannot be read leave the firewall as it is.
  const rules = wanted ? ctx.rulesStandIn(cloudflare.has("web")) ?? ctx.rules : null;
  const after = [...base, ...[...open].map((each) => ctx.open[each] ?? ctx.standIn(each, "open")), ...(rules ? [rules] : [])];
  return { cloudflare, open, rules, after };
}

/** Where CloudPanel opens ports, as the page links it. */
const PANEL_FIREWALL_PAGE = "Admin → Security → Firewall";

/**
 * The SSH switch: beside firewalls of the operator's that keep SSH closed, the
 * firewall for CloudPanel's own rules goes on with SSH's ports alone, open to
 * the sources those rules allow. A port a firewall of the operator's
 * already opens to someone is left to it. Refuses where that would not open SSH.
 */
export function sshPlan<F>(
  ctx: PlanContext<F>, enabled: boolean, ports: number[], standInFor: (ports: number[]) => F | null, words: ProviderWords,
): { plan: Plan<F>; notice: string } | { plan: null; notice: string } {
  const onHere = (firewalls: Record<CloudRole, F | null>) => new Set(ROLES.filter((role) => firewalls[role]));
  const kept = ctx.attached.filter((firewall) => firewall !== ctx.rules);
  const plan = (rules: F | null): Plan<F> => ({ cloudflare: onHere(ctx.cloudflare), open: onHere(ctx.open), rules, after: [...kept, ...(rules ? [rules] : [])] });
  const named = (list: number[]) => `port${list.length === 1 ? "" : "s"} ${list.join(" and ")}`;
  if (!enabled) {
    if (!ctx.rules || !ctx.sshOnly) return { plan: null, notice: `${words.provider} has no SSH rule of the addon's on this server.` };
    const closes = sshMissing(ctx.sshOnly, kept.map(ctx.guard)).length > 0;
    return { plan: plan(null), notice: closes ? `${words.provider} no longer lets SSH in.` : `The addon's SSH rule is off; a ${words.noun} of yours still lets SSH in.` };
  }
  if (!ports.length) failAction("The port sshd listens on could not be read from its configuration");
  if (!sshMissing(ports, ctx.attached.map(ctx.guard)).length) return { plan: null, notice: "SSH is already open." };
  if (!addonAttached(ctx)) failAction(`Turn on ${SITES_SWITCH} first`);
  const needed = sshMissing(ports, ctx.others.map(ctx.guard));
  const standIn = standInFor(needed);
  if (!standIn) failAction(`Refused: CloudPanel's Firewall rules could not be read. Check ${PANEL_FIREWALL_PAGE}, then try again.`);
  const unlisted = sshMissing(needed, [ctx.guard(standIn)]);
  if (unlisted.length) failAction(`CloudPanel's own firewall does not open SSH on ${named(unlisted)} either. Add a rule for it under ${PANEL_FIREWALL_PAGE} first.`);
  const after = plan(standIn);
  if (sshMissing(needed, after.after.map(ctx.guard)).length) {
    failAction(`Another ${words.noun} on this server blocks SSH on ${named(needed)} before the addon's could open it; change it at ${words.provider}.`);
  }
  if (ctx.rules && !ctx.sshOnly) failAction(`${ctx.guard(ctx.rules).name} differs from CloudPanel's Firewall rules, which open SSH; the next repair brings it up to date`);
  return { plan: after, notice: `${words.provider} lets SSH in again.` };
}

// --- The review -------------------------------------------------------------

export interface CloudReview {
  title: string;
  /** What changes, in a sentence or two; empty when the rest says it all. */
  text: string;
  /** Introduces `details`. */
  listLabel: string;
  /** The hostnames that stop answering. */
  details: string[];
  /** The hostnames without a DNS record, which nobody reaches now either. */
  unresolved?: string[];
  /** What leaves the change without effect. */
  warnings: string[];
  /** What anyone could reach before and nothing lets through afterwards. */
  closes: string[];
  /** How to reach the panel or a shell if that goes wrong. */
  wayBack: string;
  /** What the operator types to go ahead, when ports close; empty when nothing does. */
  typed: string;
  confirmLabel: string;
  danger: boolean;
  /** What the page sends back to go ahead; it changes when what the review says changes. */
  digest: string;
}

/** How a provider's reviews speak. */
export interface ProviderWords {
  /** "Hetzner", "netcup". */
  provider: string;
  /** What the provider calls one of the addon's firewalls. */
  noun: string;
  /** Where the provider still gives a root shell, as a sentence's subject. */
  console: string;
  /** Introduces the closing ports when nothing closed any before. */
  nothingClosedYet: string;
  /** Why anyone can reach every port once nothing of the addon's stays. */
  allOpenAgain: string;
  /** What else stops arriving once the provider drops by default, if anything. */
  closesMore?: string;
}

function reviewOf(enabled: boolean, fields: Omit<CloudReview, "digest">): CloudReview {
  const digest = createHash("sha256").update(JSON.stringify({ enabled, ...fields })).digest("hex").slice(0, 32);
  return { ...fields, digest };
}

/** What anyone could reach before the change and nothing lets through after it, in words; IPv4 and IPv6 apart. */
function closingLines<F>(ctx: PlanContext<F>, plan: Plan<F>, watched: Watched[]): { lines: string[]; ssh: boolean } {
  const before = ctx.attached.map(ctx.guard);
  const after = plan.after.map(ctx.guard);
  const afterOpen = ctx.fallsOpenAfter(plan.after);
  const both = [...before, ...after];
  const closing: (Watched & { only: string })[] = [];
  for (const item of watched) {
    const start = closing.length;
    for (const [from, to] of portSlices(item.from, item.to, rangesOf(both, item.protocol, (rule) => rule.port))) {
      const lost = item.families.filter((v6) => lostOn(before, ctx.fallsOpenNow, after, afterOpen, item.protocol, from, v6));
      if (!lost.length) continue;
      const only = lost.length === 1 ? (lost[0] ? " over IPv6" : " over IPv4") : "";
      const prev = closing.length > start ? closing.at(-1) : undefined;
      if (prev && prev.only === only && prev.to + 1 === from) {
        prev.to = to;
      } else {
        closing.push({ ...item, from, to, only });
      }
    }
  }
  const ports = (items: typeof closing) => {
    const names = items.map((item) => `${item.from === item.to ? item.from : `${item.from}-${item.to}`}${item.only}`);
    return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  };
  const ssh = closing.filter((item) => item.kind === "ssh");
  const ftp = closing.filter((item) => item.kind === "ftp");
  const lines = ssh.length ? [`SSH and SFTP on port${ssh.length === 1 ? "" : "s"} ${ports(ssh)}`] : [];
  if (ftp.length) lines.push(`FTP on port${ftp.length === 1 && ftp[0]!.from === ftp[0]!.to ? "" : "s"} ${ports(ftp)}`);
  for (const protocol of ["tcp", "udp"] as const) {
    const rest = closing.filter((item) => item.kind === "rule" && item.protocol === protocol);
    if (rest.length) lines.push(`${protocol.toUpperCase()} ${ports(rest)}, opened on CloudPanel's Firewall page`);
  }
  return { lines, ssh: ssh.length > 0 };
}

export const portsOf = (role: CloudRole) => {
  const ports = CLOUD_ROLES[role].ports;
  return `port${ports.length === 1 ? "" : "s"} ${ports.join(" and ")}`;
};

/** The open firewalls and the one for CloudPanel's own rules that a change attaches, in words. */
function opening<F>(ctx: PlanContext<F>, plan: Plan<F>, except?: CloudRole): string {
  const open = [...plan.open].filter((role) => role !== except && !ctx.open[role])
    .map((role) => ` ${portsOf(role)[0]!.toUpperCase()}${portsOf(role).slice(1)} stay${CLOUD_ROLES[role].ports.length === 1 ? "s" : ""} open to anyone through ${CLOUD_ROLES[role].open}.`).join("");
  const rules = plan.rules && !ctx.rules ? ` What CloudPanel's Firewall page opens stays open through ${ctx.guard(plan.rules).name}.` : "";
  return `${open}${rules}`;
}

/** Whether HTTP/3 straight to this server, UDP 443, reached it over one of the families before the change and no longer does. */
function http3Closes<F>(ctx: PlanContext<F>, plan: Plan<F>, families = [false, true]): boolean {
  const before = ctx.attached.map(ctx.guard);
  const after = plan.after.map(ctx.guard);
  return families.some((v6) => lostOn(before, ctx.fallsOpenNow, after, ctx.fallsOpenAfter(plan.after), "udp", 443, v6));
}

/** When ports close: what introduces them, what the operator must type, and the way back to a shell. */
function closingFields<F>(ctx: PlanContext<F>, plan: Plan<F>, paths: HostPaths, options: HostOptions, words: ProviderWords, also = "") {
  const watched = watchedPorts(paths, options, ctx.gateOn);
  const closes = closingLines(ctx, plan, watched.list);
  const after = plan.after.map(ctx.guard);
  const afterOpen = ctx.fallsOpenAfter(plan.after);
  const sshReachableAfter = watched.list
    .filter((item) => item.kind === "ssh")
    .some((item) => allows(after, afterOpen, "tcp", item.from, item.to, false) || allows(after, afterOpen, "tcp", item.from, item.to, true));
  const shell = !closes.ssh ? "" : existsSync(paths.terminalConfig)
    ? `${words.console} still gives a root shell, as does Terminal for administrators root has allowed.`
    : `${words.console} still gives a root shell.`;
  const lead = !closes.lines.length ? []
    : ctx.fallsOpenNow ? [words.nothingClosedYet] : [`These ports close${also}`];
  const unread = watched.unread ? ["CloudPanel's Firewall rules could not be read, so only SSH and FTP were checked."] : [];
  const more = words.closesMore && ctx.fallsOpenNow && !afterOpen ? [words.closesMore] : [];
  return {
    closes: closes.lines, lead: [...unread, ...more, ...lead], shell, ssh: closes.ssh, sshReachableAfter,
    typed: closes.lines.length ? ctx.serverName : "", unread: watched.unread,
  };
}

const UNKNOWN_NAMED = 5;

function unknownDns(hosts: string[]): string {
  const more = hosts.length - UNKNOWN_NAMED;
  const list = more > 0 ? `${hosts.slice(0, UNKNOWN_NAMED).join(", ")} and ${more} more` : hosts.join(", ");
  return `The DNS of ${list} could not be checked. ${hosts.length === 1 ? "If it does not resolve to Cloudflare, it stops answering." : "Those that do not resolve to Cloudflare stop answering."}`;
}

/** Why turning the sites switch on is refused, or what it would do. */
export async function enableReview<F>(
  ctx: PlanContext<F>, plan: Plan<F>, ranges: string[], paths: HostPaths, options: HostOptions, words: ProviderWords,
): Promise<CloudReview> {
  const resolve = options.resolve ?? resolveAddresses;
  const domain = customDomain(paths);
  const stillOpen = describeOpenings(openToOthers("web", ctx.others.map(ctx.guard), ranges), words.noun);
  const warnings = stillOpen.length ? [`No effect yet: ${stillOpen.join(" ")}`] : [];
  const closing = closingFields(ctx, plan, paths, options, words, " too");
  if (closing.unread) {
    failAction(`Refused: CloudPanel's Firewall rules could not be read, so what this would close is unknown. Check Admin → Security → Firewall, then try again.`);
  }
  const hosts = [...new Set([...siteHostnames(paths), ...(domain ? [domain] : [])])];
  // A name that does not resolve answers no one now, so only names that reach this server elsewhere are listed.
  const checked = await destinationsOf(hosts, ranges, resolve);
  const named = (host: string) => `${host}${host === domain ? " (CloudPanel)" : ""}`;
  const failing = checked
    .filter((entry) => entry.destination.startsWith("resolves to "))
    .map((entry) => `${named(entry.host)} ${entry.destination}`)
    .sort();
  const unresolved = checked.filter(({ host, destination }) => destination === "nowhere" && !generatedAlias(host, hosts))
    .map((entry) => named(entry.host)).sort();
  const answering = checked.some((entry) => entry.destination === "cloudflare");
  const unknown = checked.filter((entry) => entry.destination === "unknown").map((entry) => named(entry.host)).sort();
  if (unknown.length) warnings.push(unknownDns(unknown));
  const dnsSummary = failing.length || unknown.length || !hosts.length ? ""
    : !answering ? " No site has a DNS record yet, so none could be checked."
      : unresolved.length ? " Every site with a DNS record resolves to Cloudflare." : " Every site resolves to Cloudflare.";
  return reviewOf(true, {
    title: "Let only Cloudflare reach the sites?",
    // Only what the title and the lists do not say, so it may be empty.
    text: `${dnsSummary}${http3Closes(ctx, plan) ? " HTTP/3 straight to this server (UDP 443) stops; Cloudflare reaches the sites over TCP." : ""}${opening(ctx, plan, "web")}`.trim(),
    listLabel: failing.length ? `Not on Cloudflare, so ${failing.length === 1 ? "this stops" : "these stop"} answering` : "",
    details: failing, unresolved, warnings: [...warnings, ...closing.lead], closes: closing.closes, wayBack: closing.shell,
    typed: closing.typed, confirmLabel: "Turn on", danger: true,
  });
}

/** What turning the sites switch off would do. */
export function disableReview<F>(ctx: PlanContext<F>, plan: Plan<F>, paths: HostPaths, options: HostOptions, words: ProviderWords): CloudReview {
  const role: CloudRole = "web";
  const on = ctx.guard(ctx.cloudflare[role]!);
  const ports = portsOf(role);
  const removed = [
    ...(ctx.cloudflare.panel ? [ctx.guard(ctx.cloudflare.panel).name] : []),
    ...ROLES.filter((each) => ctx.open[each] && !plan.open.has(each)).map((each) => CLOUD_ROLES[each].open),
    ...(ctx.rules && !plan.rules ? [ctx.guard(ctx.rules).name] : []),
  ];
  const alsoOff = removed.length ? ` ${removed.join(" and ")} come${removed.length === 1 ? "s" : ""} off too.` : "";
  const others = ctx.others.map(ctx.guard);
  const text = plan.open.has(role)
    ? `Anyone can reach ${ports} again: ${CLOUD_ROLES[role].open} takes the place of ${on.name} on this server.`
    : ctx.fallsOpenAfter(plan.after)
      ? `${on.name} comes off, and ${words.allOpenAgain}.${alsoOff}`
      : `${on.name} comes off; ${ports} are then open as ${others.map((guard) => guard.name).join(", ")} allow${others.length === 1 ? "s" : ""}.${alsoOff}`;
  const closing = closingFields(ctx, plan, paths, options, words);
  return reviewOf(false, {
    title: `Turn off ${SITES_SWITCH}?`,
    text: `${text}${opening(ctx, plan, role)}`,
    listLabel: "", details: [], warnings: closing.lead,
    closes: closing.closes, wayBack: closing.shell, typed: closing.typed,
    confirmLabel: "Turn off", danger: closing.closes.length > 0,
  });
}

// --- What the page shows ----------------------------------------------------

export interface CloudRoleView {
  /** The role's Cloudflare firewall is attached here. */
  on: boolean;
  /** The role's Cloudflare firewall: the one attached, else the account's. */
  firewall: string | null;
  /** The role's firewall open to anyone, while it is attached here. */
  open: string | null;
  /** The rules match the current list. */
  current: boolean;
  /** Set while on: what other firewalls still let reach these ports from outside Cloudflare. */
  stillOpen: string[];
}

export interface CloudConnectedView {
  state: "connected";
  serverId: number;
  serverName: string;
  roles: { web: CloudRoleView };
  panel: PanelPortView;
  /** The other firewalls attached to this server. */
  others: string[];
  /** The addon's firewall for CloudPanel's own rules while it is on this server, and whether its rules match those. */
  rules: { name: string; current: boolean; /** The ports, while it holds SSH's alone, and whether another firewall opens them too. */ ssh?: { ports: number[]; spare: boolean } } | null;
  /** The Terminal addon is enabled, so the page offers it for a shell. */
  terminal: boolean;
  /** While one of the addon's firewalls is attached: the ports sshd listens on that no other firewall allows. */
  sshClosed: number[];
  rangesProblem: string | null;
  /** Why the switch cannot act here, when the provider's firewall itself is off. */
  blocked?: string | null;
}

/** Port 8443 here, which follows the Panel gate. */
export interface PanelPortView {
  /** The addon's firewall that lets anyone reach 8443, while it is on this server. */
  open: string | null;
  /** How 8443 differs from what the gate calls for, until repair brings it in line. */
  drift: string[];
}

/** What a page shows of one role: `firewall` is the Cloudflare one, attached here or not; `open` only while attached here. */
export function roleView(
  role: CloudRole, on: boolean, firewall: string | null, open: string | null, current: boolean,
  others: Guard[], ranges: CloudflareRanges | null, noun: string,
): CloudRoleView {
  return {
    on, firewall, open, current,
    stillOpen: on && ranges ? describeOpenings(openToOthers(role, others, ranges.ranges), noun) : [],
  };
}

// --- Port 8443 follows the Panel gate ---------------------------------------

/** Whether, on some port, a source let in before the change is no longer let in after it. */
function keptLost<F>(ctx: PlanContext<F>, plan: Plan<F>, kept: Kept): boolean {
  const before = ctx.attached.map(ctx.guard);
  const after = plan.after.map(ctx.guard);
  const afterOpen = ctx.fallsOpenAfter(plan.after);
  const sport = kept.sourcePort ?? CLIENT_SOURCE_PORTS[0];
  const ports = portSlices(...ALL_PORTS, rangesOf([...before, ...after], kept.protocol, (rule) => rule.port));
  return kept.families.some((v6) => ports.some(([port]) => subtractIntervals(
    acceptedOnSlice(before, ctx.fallsOpenNow, kept.protocol, port, sport, v6, true),
    acceptedOnSlice(after, afterOpen, kept.protocol, port, sport, v6, false),
  ).length > 0));
}

/** What an automatic change would close besides 8443, which it never does without a review. */
function closesUnreviewed<F>(ctx: PlanContext<F>, plan: Plan<F>, paths: HostPaths, options: HostOptions): string[] {
  const watched = watchedPorts(paths, options, ctx.gateOn);
  const { lines } = closingLines(ctx, plan, watched.list);
  // UDP 443 that CloudPanel's Firewall page lists for a family is among the lines already.
  const unlisted = [false, true].filter((v6) => !watched.list.some((item) => item.protocol === "udp" && item.from <= 443 && 443 <= item.to && item.families.includes(v6)));
  return [
    ...lines,
    ...http3Closes(ctx, plan, unlisted) ? ["HTTP/3 straight to this server (UDP 443)"] : [],
    ...(ctx.keeps ?? []).filter((kept) => keptLost(ctx, plan, kept)).map((kept) => kept.what),
    ...watched.unread && ctx.rules && !plan.rules && !ctx.fallsOpenAfter(plan.after) ? ["what CloudPanel's Firewall page opens, whose rules could not be read"] : [],
  ];
}

/** Said on disconnecting while `gateClosed` is recorded, as nothing opens 8443 there after. */
export const GATE_KEPT_CLOSED = (provider: string) => `Port 8443 stays closed at ${provider}, where Panel access closed it, and nothing opens it there again once Panel access is Open.`;

/** What disconnecting says of `gateClosed`, which never keeps the credential from going. */
export function gateClosedNote(provider: string, read: () => SeenState): string {
  try { return read().gateClosed ? ` ${GATE_KEPT_CLOSED(provider)}` : ""; }
  catch { return ` Whether Panel access keeps port 8443 closed at ${provider} could not be read; check it there.`; }
}

/** Whether any of the addon's firewalls is on this server; `gateClosed` means nothing without one. */
const addonAttached = <F>(ctx: PlanContext<F>) =>
  [...ROLES.flatMap((role) => [ctx.cloudflare[role], ctx.open[role]]), ctx.rules].some((firewall) => firewall !== null);

/**
 * A recorded `gateClosed` that no longer holds: the gate is off and 8443
 * followed it, or nothing of the addon's is here; never while a change the
 * provider took may still land.
 */
export const staleGateClosed = <F>(ctx: PlanContext<F>) => ctx.gateClosed && !ctx.pending && !(ctx.gateOn && addonAttached(ctx));

export interface GateFollow<F> {
  plan: Plan<F>;
  /** What it would close besides 8443; it waits for the operator while there is any. */
  held: string[];
}

/**
 * What bringing 8443 in line with the Panel gate changes on this server, the
 * sites switch as it is: null when 8443 already follows it, or nothing of the
 * addon's is attached here, which leaves 8443 to the operator's firewalls.
 */
export function gateFollow<F>(ctx: PlanContext<F>, paths: HostPaths, options: HostOptions): GateFollow<F> | null {
  if (!addonAttached(ctx)) return null;
  const plan = planFor(ctx, ctx.cloudflare.web !== null);
  if (!ctx.cloudflare.panel && plan.open.has("panel") === (ctx.open.panel !== null)) return null;
  return { plan, held: closesUnreviewed(ctx, plan, paths, options) };
}

export const heldText = (held: string[]) => `Port 8443 does not follow Panel access here yet, as that would also close ${held.join("; ")}.`;

/** `blocked` is why following cannot happen yet, besides `held`; the card then says that instead of promising a repair. */
export function panelPortView<F>(ctx: PlanContext<F>, follow: GateFollow<F> | null, blocked: string | null = null): PanelPortView {
  const drift: string[] = [];
  if (follow?.held.length) drift.push(heldText(follow.held));
  else if (follow && blocked) drift.push(`Port 8443 does not follow Panel access here yet. ${blocked}`);
  else if (follow) {
    if (ctx.cloudflare.panel) drift.push(`${ctx.guard(ctx.cloudflare.panel).name} still lets Cloudflare reach 8443; the next repair takes it off.`);
    if (ctx.open.panel && !follow.plan.open.has("panel")) drift.push(`${ctx.guard(ctx.open.panel).name} still lets anyone reach 8443; the next repair takes it off.`);
    if (!ctx.open.panel && follow.plan.open.has("panel")) drift.push("Port 8443 is closed here while Panel access is Open; the next repair opens it.");
  }
  return { open: ctx.open.panel ? ctx.guard(ctx.open.panel).name : null, drift };
}

/** Whether, once the plan is carried out, only the gate keeps the open firewall for 8443 off here. */
export function gateClosedAfter<F>(ctx: PlanContext<F>, plan: Plan<F>): boolean {
  const kept = plan.cloudflare.size + plan.open.size > 0 || plan.rules !== null;
  return ctx.gateOn && kept && planFor({ ...ctx, gateOn: false }, plan.cloudflare.has("web")).open.has("panel");
}

/** What following the gate did, for its notice and repair's report; `put` is the provider's word for attaching. */
export function followLine<F>(ctx: PlanContext<F>, plan: Plan<F>, provider: string, put: string): string {
  const name = (firewall: F) => ctx.guard(firewall).name;
  const added = [
    ...[...plan.open].filter((role) => !ctx.open[role]).map((role) => CLOUD_ROLES[role].open),
    ...(plan.rules && !ctx.rules ? [name(plan.rules)] : []),
  ];
  const removed = [
    ...ROLES.flatMap((role) => [
      ...(ctx.cloudflare[role] && !plan.cloudflare.has(role) ? [ctx.cloudflare[role]!] : []),
      ...(ctx.open[role] && !plan.open.has(role) ? [ctx.open[role]!] : []),
    ]),
    ...(ctx.rules && !plan.rules ? [ctx.rules] : []),
  ].map(name);
  return `${provider}: ${[...added.map((each) => `${each} ${put}`), ...removed.map((each) => `${each} taken off`)].join(", ")}, so port 8443 follows Panel access`;
}

// --- What the Setup checklist reads -----------------------------------------

/** The sites switch, and whether another firewall there still lets everyone reach the sites while it is on. */
export interface SeenSwitch { web?: boolean; stillOpen?: true }

/** Without Cloudflare's list, what was seen before stands. */
export const seenSwitch = (web: boolean, others: Guard[], list: CloudflareRanges | null, before?: SeenSwitch): SeenSwitch =>
  ({ web, ...(web && (list ? openToOthers("web", others, list.ranges).length : before?.stillOpen) ? { stillOpen: true as const } : {}) });

/** Without the panel switch 2.2.0's release candidates also kept. */
export const seenOnly = (seen: SeenSwitch | undefined): SeenSwitch => seen ? { web: seen.web, ...(seen.stillOpen ? { stillOpen: true } : {}) } : {};

/** Whether the sites switch was on when the provider was last read, and when. */
export interface SeenState {
  rangesHash?: string;
  seen?: SeenSwitch;
  seenAt?: number;
  /** See `PlanContext.gateClosed`. */
  gateClosed?: boolean;
  /** When the provider took a change without saying it was carried out. */
  pendingAt?: number;
}

/** How long a change the provider may still carry out keeps what it shows from settling `gateClosed`. */
const PENDING_MS = 15 * 60_000;

export const changePending = (stored: SeenState | null, now: number) =>
  stored?.pendingAt !== undefined && Math.abs(now - stored.pendingAt) < PENDING_MS;

/** `seen` without the panel switch 2.2.0's release candidates also kept; null when it has none. */
export function withoutPanelSwitch(stored: SeenState): Pick<SeenState, "seen"> | null {
  return stored.seen && "panel" in stored.seen ? { seen: { web: stored.seen.web === true } } : null;
}

export function readSync<T extends SeenState>(file: string, rootUid: number): T {
  return readState<T>(file, rootUid, () => ({}) as T);
}

export function writeSync<T extends SeenState>(file: string, rootUid: number, change: Partial<T>): void {
  writeState(file, { ...readSync<T>(file, rootUid), ...change }, rootUid);
}

/** A provider with a saved credential, before it is asked: `web` is the sites switch as last seen. */
export interface CloudPendingView { state: "pending"; web: boolean }

export interface CloudSetupState { cloud: boolean; token: boolean; seen: SeenSwitch; seenAt: number | null }

/** The firmware's vendor, which names the provider on its virtual servers; "" when it does not say. */
export function firmwareVendor(file: string): string {
  try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
}

/** Reads Cloudflare ranges (required or optional) and CloudPanel's rules (optional, never throws). */
export function readRangesAndPanel(
  readRanges: () => CloudflareRanges,
  paths: HostPaths,
  requireRanges: boolean,
): { list: CloudflareRanges | null; rangesProblem: string | null; panel: PanelRules | null } {
  let list: CloudflareRanges | null = null;
  let rangesProblem: string | null = null;
  try { list = readRanges(); } catch (error) {
    if (requireRanges) failAction(errorMessage(error));
    rangesProblem = errorMessage(error);
  }
  let panel: PanelRules | null = null;
  try { panel = readPanelRules(paths); } catch { /* left null so callers handle unread rules */ }
  return { list, rangesProblem, panel };
}

/** Builds a switch review and verifies `confirm` (and `typed` when ports close); returns the review when unconfirmed, null when confirmed. */
export async function checkSwitchConfirmation<F>(
  enabled: boolean,
  confirm: unknown,
  typed: unknown,
  planning: PlanContext<F>,
  plan: Plan<F>,
  list: CloudflareRanges | null,
  paths: HostPaths,
  options: HostOptions,
  words: ProviderWords,
): Promise<CloudReview | null> {
  const review = enabled
    ? await enableReview(planning, plan, list!.ranges, paths, options, words)
    : disableReview(planning, plan, paths, options, words);
  if (confirm !== review.digest) return review;
  if (review.typed && (typeof typed !== "string" || typed.trim() !== review.typed)) {
    failAction(`Type the server's name, ${review.typed}, to confirm`);
  }
  return null;
}

/** Formats the outcome notice after the sites switch has been applied. */
export function switchNotice(
  enabled: boolean,
  others: Guard[],
  ranges: string[] | null,
  words: ProviderWords,
  attachedPhrase: string,
  suffix = "",
): string {
  if (!enabled) return `${SITES_SWITCH} is off.${suffix}`;
  const stillOpen = describeOpenings(openToOthers("web", others, ranges!), words.noun);
  const lead = stillOpen.length
    ? `${CLOUD_ROLES.web.name} ${attachedPhrase}, but has no effect yet: ${stillOpen.join(" ")}`
    : `${words.provider} now lets only Cloudflare reach ${portsOf("web")}.`;
  return `${lead}${suffix}`;
}

/** Formats the pluralized sync summary lines shared by Hetzner and netcup. */
export function formatSyncSummary(
  singular: string,
  plural: string,
  counts: { rewritten?: number; reopened?: number; deleted?: number; stale?: number; newer?: number },
  extra: (string | null | undefined)[],
): string[] {
  const count = (n: number, prefix = "") => `${n} ${prefix}${n === 1 ? singular : plural}`;
  return [
    counts.rewritten ? `${count(counts.rewritten)} set to Cloudflare's list` : "",
    counts.reopened ? `${count(counts.reopened)} open to anyone put back` : "",
    counts.deleted ? `${count(counts.deleted, "unused ")} deleted` : "",
    counts.stale ? `${count(counts.stale)} open to anyone taken off beside a Cloudflare one` : "",
    counts.newer ? `${counts.newer} ${counts.newer === 1 ? `${singular} follows` : `${plural} follow`} a newer Cloudflare list from another server` : "",
    ...extra.filter((line): line is string => Boolean(line)),
  ].filter(Boolean);
}
