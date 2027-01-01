/**
 * From a profile's rows to the records one site should have, and from those to
 * what has to change in its zone.
 *
 * A row owns the records it could conflict with at its name, and nothing else:
 * an address row owns that address type and any CNAME, a Mail profile's CNAME
 * owns the whole name, an HTTP profile's only the addresses and CNAME there, and
 * a TXT row owns only TXT of its own kind (SPF, DKIM or DMARC), so a
 * verification TXT beside an SPF record is never touched. No mail row owns a
 * CNAME, since that is what serves the website, except at a name with a label
 * such as `_domainkey`, where none is and any row and CNAME replace each other. A DMARC row
 * only adds a missing record, unless its profile replaces the DMARC a name has.
 * Names no row renders are never read for changes at all.
 */
import { isIP } from "node:net";
import {
  dnsName, wildcardBlockerLayered, wildcardSource, wildcardSourceLayered, ZoneRecordIndex, type RecordLayer,
} from "../../lib/dns-name";
import { holdsDmarc, isDmarcName, isDmarcRow, isDmarcValue, isPublishedDmarc, sameDmarc } from "./dmarc";
import { PROXIABLE, type ComposedProfile, type Profile, type RecordTemplate } from "./model";
import {
  normalizeRecordForProvider, type DnsRecord, type ProviderCapabilities, type RecordOp, type RecordWrite,
} from "./provider";
import { isSpf, mergeSpf, movedSpf } from "./spf";

export { wildcardSource, ZoneRecordIndex, type RecordOp };

export interface SiteVars {
  domain: string;
  zone: string;
  /** Empty when the server has none of that family; null when it could not be told. */
  ipv4: string | null;
  ipv6: string | null;
  /** The IPv6 a name has already, which its own AAAA row keeps. */
  ipv6At?: (name: string) => string | null;
  mailcowHost: string;
  /** Null when the profile does not use Mailcow, or the selector is not known yet. */
  mailcowSelector: string | null;
  /** Null until Mailcow holds a key for this domain. */
  mailcowDkim: string | null;
}

type TxtKind = "spf" | "dkim" | "dmarc" | "other";

export interface Claim {
  name: string;
  type: string;
  /** For TXT: which values the row speaks for. */
  kind?: TxtKind;
  /** A CNAME of the HTTP profile, which leaves the name's mail and verification records alone. */
  web?: true;
}

export interface Rendered {
  zone: string;
  records: RecordWrite[];
  claims: Claim[];
  /** Names whose DKIM row waits for Mailcow's key, and must not lose the key they have meanwhile. */
  waitingDkim: string[];
  /** Names intentionally left untouched, such as a panel hostname behind a Cloudflare Tunnel, still protected from orphan cleanup. */
  skippedNames: string[];
  problems: string[];
  /** The names whose published DMARC the Mail profile's rows take the place of. */
  replacesDmarcAt: string[];
  /** Names with several DMARC rows of a saved profile, where DNS leaves DMARC as it is. */
  doubleDmarcAt: string[];
  /** The provider holds nothing else at a CNAME's name. */
  cnameStandsAlone?: boolean;
}

const DKIM_RE = /^v=DKIM1(?:;|\s|$)/i;
const PLACEHOLDER_RE = /\{([^{}]+)\}/g;
const MULTI_DOT_RE = /\.{2,}/g;
const EDGE_DOT_RE = /^\.|\.$/g;
const TRAILING_DOT_RE = /\.$/;
const WHITESPACE_RE = /\s+/;
const CAA_CHECK_RE = /^\d{1,3}\s+(issue|issuewild|iodef)\s+"?[^"\s]*"?$/i;
const CAA_PARSE_RE = /^(\d+)\s+(\S+)\s+"?(.*?)"?$/;
const PROXIABLE_SET = new Set<string>(PROXIABLE);

function txtKind(value: string): TxtKind {
  if (value.length >= 6) {
    const first = value.charCodeAt(0);
    if (first === 118 || first === 86) {
      if (isSpf(value)) return "spf";
      if (DKIM_RE.test(value)) return "dkim";
      if (isDmarcValue(value)) return "dmarc";
    }
  }
  return "other";
}

function subdomainPart(domain: string, zone: string): string {
  return domain === zone ? "" : domain.slice(0, -(zone.length + 1));
}

function lookupVar(token: string, vars: SiteVars, sub: string): string | null | undefined {
  switch (token) {
    case "domain": return vars.domain;
    case "zone": return vars.zone;
    case "sub": return sub;
    case "ipv4": return vars.ipv4;
    case "ipv6": return vars.ipv6;
    case "mailcow.host": return vars.mailcowHost;
    case "mailcow.selector": return vars.mailcowSelector;
    case "mailcow.dkim": return vars.mailcowDkim;
    default: return undefined;
  }
}

function fill(template: string, vars: SiteVars, sub: string): string | null {
  const open = template.indexOf("{");
  if (open < 0) return template;
  if (open === 0 && template.charCodeAt(template.length - 1) === 125 && template.indexOf("{", 1) < 0) {
    const value = lookupVar(template.slice(1, -1), vars, sub);
    return value === null || value === undefined ? null : value;
  }
  let missing = false;
  const result = template.replace(PLACEHOLDER_RE, (_, token: string) => {
    const value = lookupVar(token, vars, sub);
    if (value === null || value === undefined) missing = true;
    return value ?? "";
  });
  return missing ? null : result;
}

/** A filled-in name with the dots an empty `{sub}` leaves behind tidied away. */
function recordName(template: string, vars: SiteVars, sub: string): string | null {
  const filled = fill(template, vars, sub);
  if (filled === null) return null;
  let out = filled.toLowerCase();
  if (out.includes("..")) out = out.replace(MULTI_DOT_RE, ".");
  if (out.length > 0 && (out.charCodeAt(0) === 46 || out.charCodeAt(out.length - 1) === 46)) {
    out = out.replace(EDGE_DOT_RE, "");
  }
  return out;
}

function contentProblem(type: string, content: string): string | null {
  if (type === "A" && isIP(content) !== 4) return "must be an IPv4 address";
  if (type === "AAAA" && isIP(content) !== 6) return "must be an IPv6 address";
  if ((type === "CNAME" || type === "MX") && (!dnsName(content.toLowerCase().replace(TRAILING_DOT_RE, "")) || content.startsWith("*"))) return "must be a hostname";
  if (type === "SRV") {
    const [weight, port, target, ...rest] = content.split(WHITESPACE_RE);
    const w = Number(weight);
    const p = Number(port);
    if (rest.length || !target || !Number.isInteger(w) || w < 0 || w > 65535 || !Number.isInteger(p) || p < 0 || p > 65535 || !dnsName(target.toLowerCase().replace(TRAILING_DOT_RE, ""))) {
      return "must be weight, port and target, such as 0 443 mail.example.com";
    }
  }
  if (type === "CAA" && !CAA_CHECK_RE.test(content)) return 'must be flags, tag and value, such as 0 issue "letsencrypt.org"';
  if (type === "TXT" && content.length > 2048) return "is longer than 2048 characters";
  return null;
}

export function canonical(type: string, content: string): string {
  if (type === "AAAA") return isIP(content) === 6 ? new URL(`http://[${content}]/`).hostname.slice(1, -1) : content;
  if (type === "CNAME" || type === "MX") {
    const lower = content.toLowerCase();
    return lower.endsWith(".") ? lower.slice(0, -1) : lower;
  }
  if (type === "SRV") return content.trim().toLowerCase().replace(TRAILING_DOT_RE, "").split(WHITESPACE_RE).join(" ");
  if (type === "CAA") {
    const trimmed = content.trim();
    const match = CAA_PARSE_RE.exec(trimmed);
    return match ? `${Number(match[1])} ${match[2]!.toLowerCase()} "${match[3]}"` : trimmed;
  }
  return content;
}

/** A name for a service, such as `_dmarc` or `s1._domainkey`, which serves no website. */
const isServiceName = (name: string): boolean => /(?:^|\.)_/.test(name);

function rowClaims(type: string, name: string, content: string, web: boolean): Claim {
  if (type === "TXT") return { name, type, kind: txtKind(content) };
  return type === "CNAME" && web && !isServiceName(name) ? { name, type, web } : { name, type };
}

const crowdedName = (name: string): string => `${name}: a CNAME cannot share its name with other records`;

/**
 * The records `profile` wants for one site. SPF rows are returned as written
 * here and merged with what is published once the zone has been read.
 */
export function renderProfile(profile: ComposedProfile, vars: SiteVars, skipNames?: ReadonlySet<string>): Rendered {
  const rendered: Rendered = { zone: vars.zone, records: [], claims: [], waitingDkim: [], skippedNames: [], problems: [], replacesDmarcAt: [], doubleDmarcAt: [] };
  const mailFrom = profile.httpRows ?? 0;
  const webRows = profile.role === "http" ? profile.httpRows ?? profile.records.length : 0;
  let httpRecords: number | null = null;
  let httpClaims = 0;
  const sub = subdomainPart(vars.domain, vars.zone);
  const zoneSuffix = `.${vars.zone}`;
  const rows = profile.records;
  for (let index = 0; index < rows.length; index++) {
    const row: RecordTemplate = rows[index]!;
    if (index === mailFrom) { httpRecords = rendered.records.length; httpClaims = rendered.claims.length; }
    if (row.apexOnly && vars.domain !== vars.zone) continue;
    const name = recordName(row.name, vars, sub);
    if (name === null) {
      rendered.problems.push(`Record ${index + 1} (${row.type} ${row.name}): Mailcow's DKIM selector is not known; check the Mailcow settings`);
      continue;
    }
    if (skipNames?.has(name)) {
      if (!rendered.skippedNames.includes(name)) rendered.skippedNames.push(name);
      continue;
    }
    if (!dnsName(name) || (name !== vars.zone && !name.endsWith(zoneSuffix))) {
      rendered.problems.push(`Record ${index + 1} (${row.type} ${row.name}): ${name || "its name"} is not a name in the ${vars.zone} zone`);
      continue;
    }
    if (vars.ipv4 === null && row.content.includes("{ipv4}")) {
      rendered.problems.push(`Record ${index + 1} (${row.type} ${row.name}): this server's IPv4 address could not be detected; set it under Server addresses`);
      continue;
    }
    if (vars.ipv6 === null && row.content.includes("{ipv6}")) {
      rendered.problems.push(`Record ${index + 1} (${row.type} ${row.name}): this server's IPv6 address could not be detected; set it under Server addresses`);
      continue;
    }
    const content = fill(row.content, row.type === "AAAA" && vars.ipv6At ? { ...vars, ipv6: vars.ipv6At(name) ?? vars.ipv6 } : vars, sub);
    if (content === null) {
      // Only the DKIM key can be missing at this point; the selector was checked with the name.
      rendered.claims.push({ name, type: "TXT", kind: "dkim" });
      rendered.waitingDkim.push(name);
      continue;
    }
    const value = canonical(row.type, content.trim());
    rendered.claims.push(rowClaims(row.type, name, value, index < webRows));
    // An address row with no address to give still owns its name, so a stale address is removed.
    if ((row.type === "A" || row.type === "AAAA") && value === "") continue;
    const problem = contentProblem(row.type, value);
    if (problem) {
      rendered.problems.push(`Record ${index + 1} (${row.type} ${row.name}): its content ${problem}`);
      continue;
    }
    if (row.type === "CNAME" && value === name) {
      rendered.problems.push(`Record ${index + 1} (${row.type} ${row.name}): a CNAME cannot point to itself`);
      continue;
    }
    rendered.records.push({
      type: row.type,
      name,
      content: value,
      proxied: PROXIABLE_SET.has(row.type) && row.proxied,
      ttl: row.proxied ? 1 : row.ttl,
      priority: row.priority,
    });
  }
  const mailRecordsFrom = httpRecords ?? rendered.records.length;
  const mailDmarc = new Set(rendered.records.slice(mailRecordsFrom).filter(isDmarcRow).map((record) => record.name));
  if (mailDmarc.size) {
    // At one name the Mail profile's DMARC stands for the HTTP profile's, and only it may replace what is published.
    rendered.records = rendered.records.filter((record, index) => index >= mailRecordsFrom || !mailDmarc.has(record.name) || !isDmarcRow(record));
    rendered.claims = rendered.claims.filter((claim, index) => index >= httpClaims || !mailDmarc.has(claim.name) || (claim.type !== "CNAME" && claim.kind !== "dmarc"));
  }
  const dmarcTxt = new Set<string>();
  const unique = new Set<string>();
  let cnameNames: Set<string> | null = null;
  let firstSpfName: string | null = null;
  let spfNames: Set<string> | null = null;
  let duplicateSpf = false;
  for (let i = 0; i < rendered.records.length; i++) {
    const record = rendered.records[i]!;
    const key = `${record.type}\0${record.name.length}:${record.name}\0${record.content}`;
    if (unique.has(key)) rendered.problems.push(`${record.type} ${record.name}: remove the duplicate record row`);
    unique.add(key);
    if (record.type === "CNAME") {
      cnameNames ??= new Set();
      if (cnameNames.has(record.name)) rendered.problems.push(`${record.name}: only one CNAME row may write to a name`);
      cnameNames.add(record.name);
    } else if (isDmarcRow(record)) {
      if (dmarcTxt.has(record.name)) rendered.doubleDmarcAt.push(record.name);
      dmarcTxt.add(record.name);
    } else if (record.type === "TXT" && isSpf(record.content)) {
      if (firstSpfName === null) {
        firstSpfName = record.name;
      } else if (!duplicateSpf) {
        if (spfNames === null) {
          if (record.name === firstSpfName) duplicateSpf = true;
          else { spfNames = new Set([firstSpfName, record.name]); }
        } else if (spfNames.has(record.name)) {
          duplicateSpf = true;
        } else {
          spfNames.add(record.name);
        }
      }
    }
  }
  if (vars.domain !== vars.zone && mailDmarc.size) {
    // {domain} and {zone} are one name at the zone's own domain, whose site then leaves it alone; so does every other in the zone.
    const apex = rows.slice(mailFrom).filter((row) => row.type === "TXT" && isDmarcRow(row)).map((row) => recordName(row.name, { ...vars, domain: vars.zone }, ""));
    for (const name of mailDmarc) if (!rendered.doubleDmarcAt.includes(name) && apex.filter((at) => at === name).length > 1) rendered.doubleDmarcAt.push(name);
  }
  if (profile.replaceDmarc) rendered.replacesDmarcAt = [...mailDmarc].filter((name) => !rendered.doubleDmarcAt.includes(name));
  if (cnameNames !== null) {
    for (const name of cnameNames) {
      const own = rendered.records.find((record) => record.name === name && record.type === "CNAME")!;
      const web = rendered.claims.every((claim) => claim.name !== name || claim.type !== "CNAME" || claim.web);
      const shares = web && flattened(own, vars.zone);
      if (rendered.claims.some((claim) => claim.name === name && claim.type !== "CNAME" && !(shares && !ownsCname(claim)))) {
        rendered.problems.push(crowdedName(name));
      }
    }
  }
  if (duplicateSpf) rendered.problems.push("Only one SPF row may write to a name");
  return rendered;
}

export const WEB_TYPES = new Set(["A", "AAAA", "CNAME"]);
const ADDRESS_TYPES = new Set(["A", "AAAA"]);

/** Resolves proxy flags and Auto TTL against a provider's capabilities before diffing. */
export function normalizeRenderedForProvider(
  rendered: Rendered,
  provider: { capabilities: ProviderCapabilities; defaultTtl: number },
): Rendered {
  const records = rendered.records.map((record) => normalizeRecordForProvider(record, provider));
  const problems = [...rendered.problems];
  if (!provider.capabilities.autoTtl) {
    const seenTtl = new Map<string, number>();
    const reported = new Set<string>();
    for (const record of records) {
      const key = `${record.type}|${record.name}`;
      const prev = seenTtl.get(key);
      if (prev === undefined) seenTtl.set(key, record.ttl);
      else if (prev !== record.ttl && !reported.has(key)) {
        reported.add(key);
        problems.push(`${record.type} ${record.name} asks for different TTLs (${prev} and ${record.ttl}); PowerDNS requires one TTL per record set`);
      }
    }
  }
  return { ...rendered, records, problems, cnameStandsAlone: !provider.capabilities.cnameBesideOthers };
}

/**
 * Which of `records` a row of `profile` writes at for `domain`, whatever
 * Mailcow's key. A DKIM row counts for any selector, since Mailcow may name a
 * domain's own, and a TXT of no known kind counts when a row writes exactly
 * that value for `server`'s addresses and Mailcow host.
 */
export function recordsOwnedBy(
  profile: Profile, domain: string, zone: string, records: DnsRecord[],
  server: Pick<SiteVars, "ipv4" | "ipv6" | "mailcowHost">,
): DnsRecord[] {
  const rendered = renderProfile(profile, {
    domain, zone, ipv4: server.ipv4 ?? "", ipv6: server.ipv6 ?? "", mailcowHost: server.mailcowHost, mailcowSelector: null, mailcowDkim: null,
  });
  const anySelector = profile.records.some((row) => row.name.includes("{mailcow.selector}"));
  const exactTxt = new Set(rendered.records.filter((record) => record.type === "TXT").map((record) => `${record.name}\n${record.content}`));
  return records.filter((record) => claimedBy(record, rendered.claims)
    || (record.type === "TXT" && exactTxt.has(`${record.name}\n${record.content}`))
    || (anySelector && record.type === "TXT" && record.name.endsWith(`._domainkey.${domain}`) && txtKind(record.content) === "dkim"));
}

/** Whether a row owns a CNAME at its name: an address or CNAME takes its place, and at a service's name so does any record. */
const ownsCname = (claim: Claim): boolean => WEB_TYPES.has(claim.type) || isServiceName(claim.name);

/** Whether Cloudflare answers for a CNAME with addresses, as it does for a proxied one and at the zone's own name, so other records there are still found. */
const flattened = (cname: Pick<DnsRecord, "name" | "proxied">, zone: string): boolean => cname.proxied === true || cname.name === zone;

/** Whether a published record is one of the records `claims` speak for. */
export function claimedBy(record: Pick<DnsRecord, "name" | "type" | "content">, claims: Claim[]): boolean {
  return claims.some((claim) => {
    if (claim.name !== record.name) return false;
    if (claim.web) return WEB_TYPES.has(record.type) || PROTECTED.has(record.type);
    if (record.type === "CNAME") return ownsCname(claim);
    if (claim.type === "CNAME") return true;
    if (claim.type !== record.type) return false;
    if (claim.type !== "TXT") return true;
    return claim.kind !== "other" && claim.kind === txtKind(record.content);
  });
}

function sameRecordValue(current: Pick<DnsRecord, "type" | "content" | "proxied" | "ttl" | "priority">, wanted: RecordWrite): boolean {
  if (current.type !== wanted.type) return false;
  if (canonical(current.type, current.content) !== canonical(wanted.type, wanted.content)) return false;
  if (PROXIABLE_SET.has(wanted.type) && current.proxied !== wanted.proxied) return false;
  // Cloudflare reports a proxied record's TTL as Auto whatever was asked for.
  if (!wanted.proxied && current.ttl !== wanted.ttl) return false;
  return (current.priority ?? null) === (wanted.priority ?? null);
}

export function sameRecord(current: Pick<DnsRecord, "type" | "name" | "content" | "proxied" | "ttl" | "priority">, wanted: RecordWrite): boolean {
  return current.name === wanted.name && sameRecordValue(current, wanted);
}

function wildcardMatchesAddresses(wildcard: string, wildcardRecords: readonly RecordWrite[], wanted: readonly RecordWrite[]): boolean {
  const candidates: RecordWrite[] = [];
  for (let i = 0; i < wildcardRecords.length; i++) {
    const record = wildcardRecords[i]!;
    if (WEB_TYPES.has(record.type)) candidates.push(record);
  }
  if (!candidates.length || candidates.length !== wanted.length) return false;
  const matched = new Set<number>();
  for (let w = 0; w < wanted.length; w++) {
    const record = wanted[w]!;
    let found = -1;
    for (let i = 0; i < candidates.length; i++) {
      if (!matched.has(i) && candidates[i]!.name === wildcard && sameRecordValue(candidates[i]!, record)) {
        found = i;
        break;
      }
    }
    if (found < 0) return false;
    matched.add(found);
  }
  return true;
}

export interface Diff {
  ops: RecordOp[];
  /** Records this site already has exactly as wanted, kept for the orphan inventory. */
  matched: DnsRecord[];
  /** The DMARC a name already had and keeps. */
  kept: DnsRecord[];
  /** The records wanted once SPF is merged, for comparing sites and reporting. */
  wanted: RecordWrite[];
  /** Every name the profile writes at or relies on, which no orphan removal may touch. */
  names: string[];
  /** The records the profile speaks for, including those it wants gone. */
  claims: Claim[];
  /** DKIM names waiting for Mailcow's key, whose records are left alone until then. */
  waitingDkim: string[];
  /** Subdomains whose address records are satisfied by an unobstructed wildcard, mapped to that wildcard. */
  covered: Record<string, string>;
  /** Subdomains where a matching wildcard exists in the zone but another record blocks it under RFC 4592. */
  blockedWildcard: Record<string, { wildcard: string; by: string }>;
  problems: string[];
}

export interface DiffOptions {
  /** Whether an unobstructed matching wildcard in the zone satisfies subdomain A/AAAA rows. Defaults to true. */
  allowWildcard?: boolean;
  /** Records other sites in the same zone are planning to hold in this run. */
  zoneRecords?: RecordWrite[];
  /** Claims of other sites in the same zone, so planned wildcard updates supersede stale published wildcards. */
  zoneClaims?: Claim[];
  /** Addresses of this server that took another's place, for a published SPF at `name` that still names the old one. */
  moves?: { name: string; from: string; to: string }[];
  /** Pre-indexed view of `published` records in `rendered.zone`, reused across sites in one pass. */
  publishedIndex?: ZoneRecordIndex<DnsRecord>;
  /** Pre-indexed sibling layer for `zoneRecords`, avoiding O(N^2) per-site array copies during fleet planning. */
  siblingLayer?: RecordLayer<RecordWrite>;
}

const PROTECTED = new Set(["NS", "SOA"]);

function syntheticTxt(name: string): RecordWrite {
  return { type: "TXT", name, content: "", proxied: false, ttl: 1, priority: null };
}

/**
 * Why a name cannot hold both its CNAME, the HTTP profile's or one published
 * that no row owns, and the other records there. Null where the provider keeps
 * both, and where nothing is left to write.
 */
function cnameProblem(name: string, rendered: Rendered, wanted: RecordWrite[], published: DnsRecord[], claims: Claim[]): string | null {
  if (!wanted.length || rendered.problems.includes(crowdedName(name))) return null;
  const foreign = published.filter((record) => !claimedBy(record, claims));
  const own = claims.some((claim) => claim.web) ? wanted.find((record) => record.type === "CNAME") : undefined;
  const cname = own ?? foreign.find((record) => record.type === "CNAME");
  if (!cname || (!rendered.cnameStandsAlone && flattened(cname, rendered.zone))) return null;
  const beside = [...new Set([...wanted, ...foreign].map((record) => record.type))].filter((type) => !WEB_TYPES.has(type) && !PROTECTED.has(type)).sort();
  if (!beside.length) return null;
  const there = (record: RecordWrite) => published.some((current) => current.type === record.type
    && (record.type === "CNAME" ? !flattened(current, rendered.zone) : canonical(current.type, current.content) === canonical(record.type, record.content)));
  if (wanted.every(there)) return null;
  const proxy = rendered.cnameStandsAlone ? "" : "proxy it, ";
  return own
    ? `${name}: the HTTP profile's CNAME cannot share its name with ${beside.join(" and ")} records; ${proxy}use A and AAAA rows instead, or remove those records`
    : `${name}: the CNAME to ${cname.content} cannot share its name with ${beside.join(" and ")} records; ${proxy}replace it with A and AAAA records, or remove it if nothing uses it`;
}

/** What it takes to turn `published` into what `rendered` wants, without touching anything it does not claim. */
export function diffRecords(rendered: Rendered, published: DnsRecord[], options: DiffOptions = {}): Diff {
  const pubIndex = options.publishedIndex;
  const claimsByName = new Map<string, Claim[]>();
  const claimedNames: string[] = [];
  for (let i = 0; i < rendered.claims.length; i++) {
    const claim = rendered.claims[i]!;
    let list = claimsByName.get(claim.name);
    if (!list) {
      list = [];
      claimsByName.set(claim.name, list);
      claimedNames.push(claim.name);
    }
    list.push(claim);
  }

  // When a pre-built ZoneRecordIndex is absent (single-site calls), avoid indexing
  // the whole zone; one pass over `published` collects claimed names, NS delegations,
  // and whether any wildcard exists.
  let publishedByName: Map<string, DnsRecord[]>;
  let delegations: Set<string> | null;
  let publishedHasWildcards: boolean;
  if (pubIndex) {
    publishedByName = pubIndex.byName;
    delegations = pubIndex.delegations.size > 0 ? pubIndex.delegations : null;
    publishedHasWildcards = pubIndex.hasWildcards;
  } else {
    publishedByName = new Map();
    delegations = null;
    publishedHasWildcards = false;
    for (let i = 0; i < published.length; i++) {
      const current = published[i]!;
      const name = current.name;
      if (!publishedHasWildcards && name.startsWith("*.")) publishedHasWildcards = true;
      if (current.type === "NS" && name !== rendered.zone) {
        delegations ??= new Set();
        delegations.add(name);
      }
      if (claimsByName.has(name)) {
        let bucket = publishedByName.get(name);
        if (!bucket) {
          bucket = [];
          publishedByName.set(name, bucket);
        }
        bucket.push(current);
      }
    }
  }

  const dmarcRows = rendered.records.filter(holdsDmarc);
  const kept: DnsRecord[] = [];
  const keptNames = new Set<string>();
  const replacedDmarc = new Set(rendered.replacesDmarcAt);
  /** NS and SOA stay whatever the rows say, but for a `_dmarc` name handed to a host, which the Mail profile takes back. */
  const mayDelete = (record: DnsRecord) => !PROTECTED.has(record.type) || (record.type === "NS" && isDmarcName(record.name) && replacedDmarc.has(record.name));
  for (const name of new Set(dmarcRows.map((row) => row.name))) {
    if (replacedDmarc.has(name)) continue;
    const existing = (publishedByName.get(name) ?? []).filter(isPublishedDmarc);
    if (!existing.length && !rendered.doubleDmarcAt.includes(name)) continue;
    keptNames.add(name);
    kept.push(...existing);
    claimsByName.set(name, claimsByName.get(name)!.filter((claim) => claim.kind !== "dmarc" && claim.type !== "CNAME"));
  }
  const yields = (record: RecordWrite) => keptNames.has(record.name) && holdsDmarc(record);
  const isWanted = (record: DnsRecord) => dmarcRows.some((row) => sameRecord(record, row));

  const diff: Diff = {
    ops: [], matched: kept.filter(isWanted), kept: kept.filter((record) => !isWanted(record)), wanted: [], names: [...claimedNames], waitingDkim: rendered.waitingDkim,
    claims: keptNames.size ? [...claimsByName.values()].flat() : rendered.claims,
    covered: {}, blockedWildcard: {}, problems: [...rendered.problems],
  };
  let wantedHasWildcards = false;
  for (let i = 0; i < rendered.records.length; i++) {
    const record = rendered.records[i]!;
    if (yields(record)) continue;
    if (!wantedHasWildcards && record.name.startsWith("*.")) wantedHasWildcards = true;
    if (record.type !== "TXT" || !isSpf(record.content)) {
      const same = record.type === "TXT" && replacedDmarc.has(record.name) && isDmarcRow(record)
        ? publishedByName.get(record.name)?.find((current) => current.type === "TXT" && isDmarcRow(current) && sameDmarc(current.content, record.content))
        : undefined;
      diff.wanted.push(same ? { ...record, content: same.content } : record);
      continue;
    }
    const atName = publishedByName.get(record.name);
    const existing: string[] = [];
    if (atName) {
      for (let j = 0; j < atName.length; j++) {
        const current = atName[j]!;
        if (current.type === "TXT" && isSpf(current.content)) existing.push(current.content);
      }
    }
    const moved = existing.map((value) => movedSpf(value, record.content, options.moves?.filter(({ name }) => name === record.name)));
    const merged = mergeSpf(record.content, moved);
    if (!merged.ok) {
      diff.problems.push(`${record.name}: ${merged.problem}`);
      continue;
    }
    // An SPF record that already lists every sender the profile needs is left exactly as written.
    diff.wanted.push({ ...record, content: merged.changed || moved.some((value, i) => value !== existing[i]) ? merged.value : existing[0]! });
  }

  if (options.allowWildcard !== false && !diff.problems.length) {
    let mayHaveWildcards = publishedHasWildcards || wantedHasWildcards;
    if (!mayHaveWildcards && options.siblingLayer) {
      mayHaveWildcards = options.siblingLayer.kind === "index"
        ? options.siblingLayer.index.hasWildcards
        : options.siblingLayer.records.some((record) => record.name.startsWith("*."));
    } else if (!mayHaveWildcards && options.zoneRecords?.length) {
      mayHaveWildcards = options.zoneRecords.some((record) => record.name.startsWith("*."));
    }
    if (mayHaveWildcards) {
      const wildcardClaims: Claim[] = [];
      for (let i = 0; i < rendered.claims.length; i++) {
        const claim = rendered.claims[i]!;
        if (claim.name.startsWith("*.")) wildcardClaims.push(claim);
      }
      const extraClaims = options.zoneClaims;
      if (extraClaims) {
        for (let i = 0; i < extraClaims.length; i++) {
          const claim = extraClaims[i]!;
          if (claim.name.startsWith("*.")) wildcardClaims.push(claim);
        }
      }
      const skipPublished = wildcardClaims.length > 0
        ? (record: RecordWrite) => record.name.startsWith("*.") && claimedBy(record, wildcardClaims)
        : undefined;
      // Ordered layers matching [...filteredPublished, ...diff.wanted, ...zoneRecords, ...waitingDkim]
      // without allocating or linearly rescanning a combined array on every claimed name.
      const layers: RecordLayer<RecordWrite>[] = [
        pubIndex
          ? { kind: "index", index: pubIndex as unknown as ZoneRecordIndex<RecordWrite>, exclude: skipPublished }
          : { kind: "list", records: published, exclude: skipPublished },
      ];
      if (diff.wanted.length) layers.push({ kind: "list", records: diff.wanted });
      if (options.siblingLayer) layers.push(options.siblingLayer);
      else if (options.zoneRecords?.length) layers.push({ kind: "list", records: options.zoneRecords });
      if (rendered.waitingDkim.length) layers.push({ kind: "list", records: rendered.waitingDkim.map(syntheticTxt) });

      let coveredNames: Set<string> | null = null;
      const zoneSuffix = `.${rendered.zone}`;
      for (let i = 0; i < claimedNames.length; i++) {
        const name = claimedNames[i]!;
        if (name === rendered.zone || !name.endsWith(zoneSuffix) || name.startsWith("*.")) continue;
        const claimsAtName = claimsByName.get(name)!;
        const addressClaims = claimsAtName.filter((claim) => ADDRESS_TYPES.has(claim.type));
        if (!addressClaims.length) continue;
        const wantedAddresses = diff.wanted.filter((record) => record.name === name && ADDRESS_TYPES.has(record.type));
        if (!wantedAddresses.length) continue;
        const ignore = (record: RecordWrite) => record.name === name && claimedBy(record, addressClaims);
        const onlyAddresses = claimsAtName.length === addressClaims.length;
        const source = onlyAddresses ? wildcardSourceLayered(name, rendered.zone, layers, ignore) : null;
        if (source && wildcardMatchesAddresses(source.wildcard, source.records, wantedAddresses)) {
          diff.covered[name] = source.wildcard;
          if (!diff.names.includes(source.wildcard)) diff.names.push(source.wildcard);
          coveredNames ??= new Set();
          coveredNames.add(name);
        } else if (!source) {
          const blocked = wildcardBlockerLayered(name, rendered.zone, layers, ignore);
          if (blocked && wildcardMatchesAddresses(blocked.wildcard, blocked.records, wantedAddresses)) {
            diff.blockedWildcard[name] = { wildcard: blocked.wildcard, by: `${blocked.by.type} ${blocked.by.name}` };
          }
        }
      }
      if (coveredNames !== null) {
        const coveredSet = coveredNames;
        diff.wanted = diff.wanted.filter((record) => !(coveredSet.has(record.name) && ADDRESS_TYPES.has(record.type)));
      }
    }
  }

  const waitingDkimSet = rendered.waitingDkim.length > 0 ? new Set(rendered.waitingDkim) : null;
  const pool: DnsRecord[] = [];
  const poolByName = new Map<string, DnsRecord[]>();
  for (let i = 0; i < claimedNames.length; i++) {
    const name = claimedNames[i]!;
    if (waitingDkimSet?.has(name)) continue;
    const atName = publishedByName.get(name);
    const claimsAtName = claimsByName.get(name)!;
    const crowded = cnameProblem(name, rendered, diff.wanted.filter((record) => record.name === name), atName ?? [], claimsAtName);
    if (crowded) diff.problems.push(crowded);
    if (!atName) continue;
    for (let j = 0; j < atName.length; j++) {
      const current = atName[j]!;
      const handedOff = current.type === "NS" && mayDelete(current);
      if (!handedOff && !claimedBy(current, claimsAtName)) continue;
      if (current.type === "CNAME" && !replacedDmarc.has(name) && isPublishedDmarc(current)) {
        diff.problems.push(`${name} has a CNAME to a hosted DMARC service, which cannot share its name with other records`);
        continue;
      }
      pool.push(current);
      let bucket = poolByName.get(name);
      if (!bucket) { bucket = []; poolByName.set(name, bucket); }
      bucket.push(current);
    }
  }
  const used = new Set<DnsRecord>();
  for (let i = 0; i < pool.length; i++) {
    const current = pool[i]!;
    if (!mayDelete(current)) {
      used.add(current);
      diff.problems.push(`${current.name} has ${current.type} records, which this addon does not replace`);
    }
  }
  // Below the zone's own apex, NS records hand a name to other nameservers, and records written here would never be seen.
  if (delegations !== null) {
    for (const name of delegations) {
      if (replacedDmarc.has(name)) continue;
      const suffix = `.${name}`;
      if (claimedNames.some((claimName) => (claimName === name || claimName.endsWith(suffix)) && claimsByName.get(claimName)!.length > 0)) {
        diff.problems.push(`${name} is delegated to other nameservers by NS records`);
      }
    }
  }

  const wanted = diff.wanted.map((record) => {
    const kind = record.type === "TXT" ? txtKind(record.content) : null;
    // A TXT value of no known kind is only ever looked for, among every TXT at its name.
    const source = kind === "other" ? publishedByName.get(record.name) : poolByName.get(record.name);
    const candidates: DnsRecord[] = [];
    if (source) {
      for (let i = 0; i < source.length; i++) {
        const current = source[i]!;
        if (kind === "other") {
          if (current.type === "TXT" && current.content === record.content) candidates.push(current);
        } else if (current.type === record.type && (kind === null || txtKind(current.content) === kind)) {
          candidates.push(current);
        }
      }
    }
    return { record, candidates };
  });
  // Exact matches first, then records that differ only in proxy, TTL or priority, then any other: Cloudflare refuses
  // a second record with the same content, so an update must never give one record another's content.
  const updates: RecordOp[] = [];
  let unmatched = wanted;
  for (let pass = 0; pass < 3 && unmatched.length > 0; pass++) {
    const next: typeof wanted = [];
    for (let i = 0; i < unmatched.length; i++) {
      const item = unmatched[i]!;
      const { record, candidates } = item;
      let match: DnsRecord | undefined;
      for (let c = 0; c < candidates.length; c++) {
        const candidate = candidates[c]!;
        if (used.has(candidate)) continue;
        if (pass === 0 ? sameRecord(candidate, record)
          : pass === 1 ? canonical(candidate.type, candidate.content) === canonical(record.type, record.content)
          : true) {
          match = candidate;
          break;
        }
      }
      if (!match) {
        next.push(item);
      } else {
        used.add(match);
        if (pass === 0) diff.matched.push(match);
        else updates.push({ action: "update", record, current: match });
      }
    }
    unmatched = next;
  }

  // In place first, so a merged SPF is saved before its duplicates go; then conflicts blocking creates, then creates, then wildcard-handoff deletes.
  const conflictDeletes: RecordOp[] = [];
  const coveredDeletes: RecordOp[] = [];
  for (let i = 0; i < pool.length; i++) {
    const current = pool[i]!;
    if (used.has(current) || !mayDelete(current)) continue;
    const op: RecordOp = { action: "delete", record: current, current };
    if (diff.covered[current.name]) coveredDeletes.push(op);
    else conflictDeletes.push(op);
  }
  if (updates.length || unmatched.length || conflictDeletes.length || coveredDeletes.length) {
    const creates: RecordOp[] = unmatched.map(({ record }) => ({ action: "create", record }));
    diff.ops = [...updates, ...conflictDeletes, ...creates, ...coveredDeletes];
  }
  return diff;
}

/** One line for a record, as the page shows it. */
export function describeRecord(record: RecordWrite, options: { proxy?: boolean } = {}): string {
  const parts = [record.content];
  if (record.priority !== null && record.priority !== undefined) parts.push(`priority ${record.priority}`);
  if (options.proxy !== false && PROXIABLE.includes(record.type as never)) parts.push(record.proxied ? "proxied" : "DNS only");
  if (!record.proxied && record.ttl !== 1) parts.push(`TTL ${record.ttl}`);
  return parts.join(" · ");
}
