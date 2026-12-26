/**
 * Sites with no role yet: which profiles their published records already fit,
 * and what an administrator decided about them. Nothing here writes at a
 * provider.
 */
import { createHash } from "node:crypto";
import type { PlanChange } from "../../lib/cloudflare/store";
import { isDmarcRow, isPublishedDmarc } from "./dmarc";
import type { Profile, RecordTemplate, SiteAssignment } from "./model";
import type { DnsRecord, RecordOp, RecordWrite } from "./provider";
import { isSpf } from "./spf";

/** How a site with no role compares with the profiles. */
export interface SiteFit {
  /** Every record is there, some are, or none. */
  state: "match" | "near" | "none";
  /** Whether its zone's records were read, rather than out of reach. */
  read: boolean;
  http: string | null;
  mail: string | null;
  /** What using the profiles would write. */
  changes: PlanChange[];
  /** Its records match and only Mailcow lacks it, so there is nothing to keep as a profile. */
  mailcowOnly?: true;
  /** How a near one differs, such as "Web, but no wildcard record". */
  title: string;
  /** Why one that fits nothing does not, such as where it points. */
  note: string;
}

/** Kept apart from the policy, so learning about a site never makes an open review stale. */
export interface Decisions {
  /** Whether DNS ever had a provider or was used before this file: any site not listed yet is then made later. */
  connected: boolean;
  /** The CloudPanel ID behind each name looked at, also of a site something was decided on that the last read lacked. */
  sites: Record<string, number>;
  /** Sites left with no role on purpose: never offered a profile, never taken over. */
  unmanaged: string[];
  /** Sites DNS never takes over by itself: those it has compared, and those that had a role. */
  offered: string[];
  /** The sites DNS took over and the roles it gave them, until undone or dismissed. */
  taken: { at: string; sites: Record<string, SiteAssignment> } | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Null for a damaged file, which then counts as one not written yet: every site is only offered a profile. */
export function parseDecisions(value: unknown): Decisions | null {
  if (!isObject(value) || !isObject(value.sites)) return null;
  const list = (entry: unknown) => Array.isArray(entry) ? [...new Set(entry.filter((item): item is string => typeof item === "string"))] : [];
  const { taken } = value;
  return {
    connected: value.connected === true,
    sites: Object.fromEntries(Object.entries(value.sites).filter((entry): entry is [string, number] => typeof entry[1] === "number")),
    unmanaged: list(value.unmanaged), offered: list(value.offered),
    taken: isObject(taken) && typeof taken.at === "string" && isObject(taken.sites)
      ? { at: taken.at, sites: Object.fromEntries(Object.entries(taken.sites).filter((entry): entry is [string, SiteAssignment] => isObject(entry[1]))) } : null,
  };
}

/** A profile against one site's zone, before anything is assigned. */
export interface Comparison {
  profile: Profile;
  state: SiteFit["state"];
  /** How many of its own records are there. */
  held: number;
  changes: PlanChange[];
  difference: string;
}

/** `v=spf1 mx ~all` is on every other mail server's domains too, so it says nothing about whose profile fits. */
const namesSenders = (record: Pick<RecordWrite, "type" | "content">): boolean =>
  record.type !== "TXT" || !isSpf(record.content) || /(?:include|ip4|ip6|exists|redirect)[:=]/i.test(record.content);

const sameValue = (op: RecordOp): boolean => op.action === "update" && op.current!.content === op.record.content;

/** A site with none of a profile's own records does not use it. `covered` counts its names a wildcard here serves. DMARC alone never tells, since any profile may add it. */
export function judge(profile: Profile, matched: readonly DnsRecord[], covered: number, ops: readonly RecordOp[], problems: readonly string[], changes: PlanChange[]): Comparison {
  const tells = (record: DnsRecord) => !isPublishedDmarc(record) && namesSenders(record);
  const held = matched.filter(tells).length + covered + ops.filter((op) => sameValue(op) && tells(op.current!)).length;
  const state = problems.length || !held ? "none" : ops.length ? "near" : "match";
  return { profile, state, held, changes, difference: state === "near" ? difference(ops) : "" };
}

/** The profile that fits best: every record before some, then the most records of its own, then the fewest changes. */
export function best(comparisons: readonly Comparison[]): Comparison | null {
  const rank = { match: 0, near: 1, none: 2 } as const;
  return comparisons.filter((entry) => entry.state !== "none")
    .sort((a, b) => rank[a.state] - rank[b.state] || b.held - a.held || a.changes.length - b.changes.length)[0] ?? null;
}

/** What sets a site apart from a profile, in the few words sites that differ alike share. */
function difference(ops: readonly RecordOp[]): string {
  const dmarc = ops.filter((op) => isDmarcRow(op.record) || (op.current !== undefined && isPublishedDmarc(op.current)));
  const rest = ops.filter((op) => !dmarc.includes(op));
  const parts = rest.length ? [ordinaryDifference(rest)] : [];
  if (dmarc.length) parts.push(dmarc.every((op) => op.action === "create") ? "no DMARC record" : "different DMARC");
  return parts.join(" and ");
}

function ordinaryDifference(ops: readonly RecordOp[]): string {
  const every = (test: (op: RecordOp) => boolean) => ops.every(test);
  if (every((op) => op.action === "create")) {
    if (every((op) => op.record.name.startsWith("*."))) return "no wildcard record";
    if (every((op) => op.record.type === "AAAA")) return "no IPv6 address";
    if (ops.length === 1) return `no ${ops[0]!.record.type} record`;
  }
  if (every((op) => op.record.type === "MX")) return "different MX records";
  if (every((op) => op.record.type === "TXT" && isSpf(op.record.content))) return "a different SPF record";
  if (every(sameValue)) {
    if (every((op) => op.current!.proxied !== op.record.proxied)) return every((op) => op.record.proxied) ? "not proxied" : "proxied";
    return "another TTL";
  }
  return ops.length === 1 ? "1 different record" : `${ops.length} different records`;
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` with a site's own name as `{domain}`, where it stands as a name of its own. */
export function withoutDomain(text: string, domain: string): string {
  return text.replace(new RegExp(`(?<![a-z0-9-])${escaped(domain)}(?![a-z0-9-])`, "gi"), "{domain}");
}

/** One key for sites that one decision covers: the same profiles and the same changes. */
export function decisionKey(fit: SiteFit, domain: string): string {
  return createHash("sha256").update(withoutDomain(JSON.stringify([fit.state, fit.http, fit.mail, fit.changes]), domain)).digest("hex").slice(0, 32);
}

export interface Addressing { domain: string; ipv4: string | null; ipv6: string | null; autoTtl: number }

/** A profile's row for a record as it is published at one site, so it fits every site published alike. */
function rowOf(record: DnsRecord, site: Addressing): RecordTemplate {
  const content = record.content === site.ipv4 && record.type === "A" ? "{ipv4}"
    : record.content === site.ipv6 && record.type === "AAAA" ? "{ipv6}" : withoutDomain(record.content, site.domain);
  return {
    type: record.type as RecordTemplate["type"], name: withoutDomain(record.name, site.domain), content,
    proxied: record.proxied, ttl: record.proxied || record.ttl === site.autoTtl ? 1 : record.ttl, priority: record.priority, apexOnly: false,
  };
}

/**
 * `rows` changed to what one site has: without what it lacks, with what it has
 * more, and with its own values. `rendered` is each row's record at that site.
 */
export function rowsAsPublished(
  rows: readonly RecordTemplate[], rendered: readonly (RecordWrite | null)[], ops: readonly RecordOp[], site: Addressing,
): RecordTemplate[] {
  const next: (RecordTemplate | null)[] = [...rows];
  const added: RecordTemplate[] = [];
  for (const op of ops) {
    if (op.action === "delete") { added.push(rowOf(op.current!, site)); continue; }
    const at = rendered.findIndex((record, index) => next[index] !== null && record !== null && record.type === op.record.type && record.name === op.record.name
      && (record.content === op.record.content || (record.type === "TXT" && isSpf(record.content) && isSpf(op.record.content)) || (isDmarcRow(record) && isDmarcRow(op.record))));
    if (at < 0) continue;
    next[at] = op.action === "create" ? null : { ...rowOf(op.current!, site), apexOnly: rows[at]!.apexOnly };
  }
  return [...next.filter((row): row is RecordTemplate => row !== null), ...added];
}
