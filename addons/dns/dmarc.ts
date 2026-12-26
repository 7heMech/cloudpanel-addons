/**
 * DMARC rows and records: which ones are DMARC, the parts of a row the profile
 * editor shows as fields, and what a domain loses when one replaces another.
 */
import type { DnsRecord } from "./provider";

export const DMARC_POLICIES = ["none", "quarantine", "reject"] as const;
export type DmarcPolicy = (typeof DMARC_POLICIES)[number];

const DMARC_RE = /^v\s*=\s*DMARC1(?:;|\s|$)/i;
const DMARC_NAME_RE = /^_dmarc\./i;
/** `v=DMARC1` here lets another domain's reports come to this one, and is no policy. */
const REPORT_NAME_RE = /\._report\._dmarc\./i;

export const isDmarcValue = (content: string): boolean => DMARC_RE.test(content.trim());

/** Whether a name is one mail servers read a DMARC policy at. The only names whose NS records DNS may ever replace. */
export const isDmarcName = (name: string): boolean => DMARC_NAME_RE.test(name);

/** Whether a row gives its name a DMARC policy: as TXT, or as a CNAME to a service that hosts it. */
export function isDmarcRow(row: { type: string; name: string; content: string }): boolean {
  return isDmarcName(row.name) && (row.type === "TXT" ? isDmarcValue(row.content) : row.type === "CNAME");
}

/** Whether a row holds a DMARC policy at a name nobody reads one at, such as {domain}. */
export function isMisplacedDmarc(row: { type: string; name: string; content: string }): boolean {
  return row.type === "TXT" && isDmarcValue(row.content) && !isDmarcName(row.name) && !REPORT_NAME_RE.test(row.name);
}

/** At or below a `_dmarc` name. */
const UNDER_DMARC_RE = /(?:^|\.)_dmarc\./i;

/** A DMARC value or a hosted service at any name. Wider than `isDmarcRow`: what is published at such a row's name is kept, wherever it is. */
export function holdsDmarc(row: { type: string; name: string; content: string }): boolean {
  return row.type === "TXT" ? isDmarcValue(row.content) : row.type === "CNAME" && UNDER_DMARC_RE.test(row.name);
}

/** Whether a published record is its name's DMARC, NS records that hand the name to a service included. */
export function isPublishedDmarc(record: Pick<DnsRecord, "type" | "name" | "content">): boolean {
  return holdsDmarc(record) || (record.type === "NS" && UNDER_DMARC_RE.test(record.name));
}

/** A value's tags in order, each with its text as written. */
function tagsOf(content: string): { key: string; value: string; text: string }[] {
  return content.split(";").map((text) => {
    const at = text.indexOf("=");
    return at < 0 ? { key: "", value: text.trim(), text } : { key: text.slice(0, at).trim().toLowerCase(), value: text.slice(at + 1).trim(), text };
  });
}

const policyOf = (value: string | undefined): DmarcPolicy | undefined =>
  DMARC_POLICIES.find((policy) => policy === value?.toLowerCase());

/** The address of a `mailto:` report target, without a size limit such as `!10m`; null for any other target. */
function mailtoAddress(target: string): string | null {
  const match = /^mailto:([^!]+)(?:!\d+[kmgt]?)?$/i.exec(target.trim());
  if (!match) return null;
  try { return decodeURIComponent(match[1]!).toLowerCase(); } catch { return null; }
}

export interface DmarcFields {
  policy: DmarcPolicy;
  /** The first report address, or empty. */
  reports: string;
  /** What else the value sets, as the editor lists it. */
  kept: string[];
}

/** A value's level and first report address; null when it has no level the editor knows. */
export function readDmarc(content: string): DmarcFields | null {
  if (!isDmarcValue(content)) return null;
  const tags = tagsOf(content);
  const policy = policyOf(tags.find((tag) => tag.key === "p")?.value);
  if (!policy) return null;
  let reports = "";
  const kept: string[] = [];
  let seenPolicy = false;
  for (const tag of tags) {
    if (tag.key === "v" || !tag.value) continue;
    if (tag.key === "p" && !seenPolicy) { seenPolicy = true; continue; }
    if (tag.key !== "rua") { kept.push(tag.text.trim()); continue; }
    for (const target of tag.value.split(",")) {
      const address = mailtoAddress(target);
      if (address && !reports) reports = address;
      else kept.push(`reports to ${address ?? target.trim()}`);
    }
  }
  return { policy, reports, kept };
}

/** `content` with another level and first report address, and everything else as written. */
export function editDmarc(content: string, policy: DmarcPolicy, reports: string): string {
  const tags = tagsOf(content);
  const level = tags.find((tag) => tag.key === "p");
  if (level && policyOf(level.value) !== policy) level.text = level.text.replace(/=.*$/s, `=${policy}`);
  const before = readDmarc(content)?.reports ?? "";
  if (before !== reports) {
    // Only what would end the address inside the tag is escaped, so {domain} stays a placeholder.
    const target = reports ? `mailto:${reports.replace(/[%!?]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)}` : "";
    const holder = tags.find((tag) => tag.key === "rua" && (!before || tag.value.split(",").some((entry) => mailtoAddress(entry) === before)));
    if (holder) {
      const targets = holder.value.split(",").filter((entry) => entry.trim());
      const at = before ? targets.findIndex((entry) => mailtoAddress(entry) === before) : 0;
      targets.splice(at, before ? 1 : 0, ...target ? [target] : []);
      if (targets.length) holder.text = holder.text.replace(/=.*$/s, `=${targets.join(",")}`);
      else tags.splice(tags.indexOf(holder), 1);
    } else if (target) {
      tags.splice((level ? tags.indexOf(level) : 0) + 1, 0, { key: "rua", value: target, text: ` rua=${target}` });
    }
  }
  return tags.map((tag) => tag.text).join(";");
}

/** The one row the editor shows as fields; null when there is none, several, or one it cannot show. */
export function dmarcSection(records: readonly { type: string; name: string; content: string }[]): (DmarcFields & { index: number }) | null {
  const rows = records.flatMap((row, index) => isDmarcRow(row) ? [index] : []);
  if (rows.length !== 1 || records[rows[0]!]!.type !== "TXT") return null;
  const fields = readDmarc(records[rows[0]!]!.content);
  return fields && { index: rows[0]!, ...fields };
}

const normalized = (content: string): string => tagsOf(content).filter((tag) => tag.key || tag.value)
  .map(({ key, value }) => `${key}=${["v", "p", "sp", "adkim", "aspf"].includes(key) ? value.toLowerCase() : value}`).sort().join(";");

/** Whether two values say the same, whatever their spacing and order. */
export const sameDmarc = (a: string, b: string): boolean => normalized(a) === normalized(b);

function strength(content: string): { policy: number; subdomains: number; percent: number } {
  const value = (key: string) => tagsOf(content).find((tag) => tag.key === key)?.value;
  const level = (text: string | undefined) => { const policy = policyOf(text); return policy ? DMARC_POLICIES.indexOf(policy) : -1; };
  const policy = Math.max(0, level(value("p")));
  const own = level(value("sp"));
  const percent = Number(value("pct") ?? 100);
  return { policy, subdomains: own < 0 ? policy : own, percent: Number.isInteger(percent) && percent >= 0 && percent < 100 ? percent : 100 };
}

/** What `domain` loses when `wanted` takes the place of its published DMARC; null when nothing gets weaker. */
export function dmarcLoss(current: Pick<DnsRecord, "type" | "content">, wanted: Pick<DnsRecord, "type" | "content">): string | null {
  if (current.type !== "TXT") return `Replaces DMARC hosted at ${current.content}, whose level DNS cannot read`;
  const was = strength(current.content);
  if (wanted.type !== "TXT") {
    return was.policy || was.subdomains ? `Replaces ${DMARC_POLICIES[Math.max(was.policy, was.subdomains)]} with DMARC hosted at ${wanted.content}, whose level DNS cannot read` : null;
  }
  const now = strength(wanted.content);
  if (now.policy < was.policy) return `Weaker DMARC: ${DMARC_POLICIES[was.policy]} to ${DMARC_POLICIES[now.policy]}`;
  if (now.subdomains < was.subdomains) return `Weaker DMARC for subdomains: ${DMARC_POLICIES[was.subdomains]} to ${DMARC_POLICIES[now.subdomains]}`;
  if (now.policy && now.policy === was.policy && now.percent < was.percent) return `Weaker DMARC: for ${now.percent}% of mail instead of ${was.percent}%`;
  return null;
}

/** What a name with no DMARC of its own loses when `wanted` takes the place of the level `zone` sets for its subdomains. */
export function dmarcParentLoss(zone: string, parent: Pick<DnsRecord, "content">, wanted: Pick<DnsRecord, "type" | "content">): string | null {
  const was = strength(parent.content).subdomains;
  if (!was) return null;
  if (wanted.type !== "TXT") return `Replaces ${DMARC_POLICIES[was]}, which ${zone} sets for its subdomains, with DMARC hosted at ${wanted.content}, whose level DNS cannot read`;
  const now = strength(wanted.content).policy;
  return now < was ? `Weaker DMARC than ${zone} sets for its subdomains: ${DMARC_POLICIES[was]} to ${DMARC_POLICIES[now]}` : null;
}
