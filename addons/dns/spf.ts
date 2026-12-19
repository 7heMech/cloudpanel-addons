/**
 * Merging a profile's SPF into the SPF a domain already publishes.
 *
 * The existing record keeps its senders, their order and how it ends (`all`,
 * `redirect=`, or nothing); the profile adds whatever senders it needs that
 * are not already there. What cannot be merged safely is reported instead of
 * rewritten. See RFC 7208.
 */
import { isIP } from "node:net";
import { dnsName } from "./model";

const IS_SPF_RE = /^v=spf1(?:\s|$)/i;
const WHITESPACE_RE = /\s+/;
const WHITESPACE_G_RE = /\s+/g;
const ADDRESS_KEY_RE = /^:([^/]+)(?:\/(\d{1,3}))?$/;
const HOST_KEY_RE = /^(?::([^/]+))?(?:\/(\d{1,2}))?(?:\/\/(\d{1,3}))?$/;
const MODIFIER_RE = /^([a-z][a-z0-9_.-]*)=(.*)$/i;
const MECHANISM_RE = /^([+?~-]?)(all|include|a|mx|ptr|ip4|ip6|exists)(.*)$/i;

export function isSpf(text: string): boolean {
  if (text.length < 6) return false;
  const first = text.charCodeAt(0);
  return (first === 118 || first === 86) && IS_SPF_RE.test(text);
}

interface Term {
  /** As written, so a merged record keeps the operator's spelling. */
  readonly text: string;
  /** What makes two terms the same sender. */
  readonly key: string;
}

interface ParsedSpf {
  readonly mechanisms: readonly Term[];
  readonly all: Term | null;
  readonly modifiers: readonly Term[];
  readonly endingKey: string;
}

type SpfMerge =
  | { ok: true; value: string; changed: boolean }
  | { ok: false; problem: string };

const LOOKUP_MECHANISMS = new Set(["include", "a", "mx", "ptr", "exists"]);
const MAX_LOOKUPS = 10;
const PARSE_CACHE_LIMIT = 256;
const parseCache = new Map<string, ParsedSpf | string>();

class SpfProblem extends Error {}

function domainSpec(value: string): string {
  const name = value.toLowerCase().replace(/\.$/, "");
  if (!dnsName(name) || name.startsWith("*.")) throw new SpfProblem(`"${value}" is not a domain`);
  return name;
}

function addressKey(kind: "ip4" | "ip6", rest: string): string {
  const match = ADDRESS_KEY_RE.exec(rest);
  const family = kind === "ip4" ? 4 : 6;
  const bits = Number(match?.[2] ?? (family === 4 ? 32 : 128));
  if (!match || isIP(match[1]!) !== family || bits > (family === 4 ? 32 : 128)) throw new SpfProblem(`"${kind}${rest}" is not an address`);
  const address = family === 4 ? match[1]! : new URL(`http://[${match[1]}]/`).hostname.slice(1, -1);
  return `${kind}:${address}/${bits}`;
}

function hostKey(kind: string, rest: string): string {
  const match = HOST_KEY_RE.exec(rest);
  if (!match) throw new SpfProblem(`"${kind}${rest}" is malformed`);
  const target = match[1] ? domainSpec(match[1]) : "";
  return `${kind}:${target}/${match[2] ?? 32}//${match[3] ?? 128}`;
}

function computeEnding(all: Term | null, modifiers: readonly Term[]): string {
  if (modifiers.length === 0) return all ? all.key : "";
  return JSON.stringify([all?.key ?? null, modifiers.map((term) => term.key).sort()]);
}

function parseUncached(record: string): ParsedSpf {
  if (record.includes("%")) throw new SpfProblem("it uses macros");
  const mechanisms: Term[] = [];
  let all: Term | null = null;
  const modifiers: Term[] = [];
  const tokens = record.trim().split(WHITESPACE_RE);
  for (let i = 1; i < tokens.length; i++) {
    const text = tokens[i]!;
    const modifier = MODIFIER_RE.exec(text);
    if (modifier) {
      const name = modifier[1]!.toLowerCase();
      if (modifiers.some((term) => term.key.startsWith(`${name}=`))) throw new SpfProblem(`it repeats ${name}=`);
      const value = name === "redirect" || name === "exp" ? domainSpec(modifier[2]!) : modifier[2]!;
      modifiers.push({ text, key: `${name}=${value}` });
      continue;
    }
    const mechanism = MECHANISM_RE.exec(text);
    if (!mechanism) throw new SpfProblem(`"${text}" is not an SPF term`);
    if (all) throw new SpfProblem("it has terms after all");
    const qualifier = mechanism[1] || "+";
    const kind = mechanism[2]!.toLowerCase();
    const rest = mechanism[3]!;
    if (kind === "all") {
      if (rest) throw new SpfProblem(`"${text}" is malformed`);
      all = { text, key: qualifier };
      continue;
    }
    // A fail or neutral term before a pass is order-sensitive; adding senders around it is not safe.
    if (qualifier !== "+") throw new SpfProblem(`"${text}" is not a pass term`);
    let key: string;
    if (kind === "ip4" || kind === "ip6") key = addressKey(kind, rest);
    else if (kind === "a" || kind === "mx") key = hostKey(kind, rest);
    else if (kind === "ptr" && !rest) key = "ptr";
    else if (rest.startsWith(":")) key = `${kind}:${domainSpec(rest.slice(1))}`;
    else throw new SpfProblem(`"${text}" needs a domain`);
    mechanisms.push({ text, key });
  }
  return { mechanisms, all, modifiers, endingKey: computeEnding(all, modifiers) };
}

function parse(record: string): ParsedSpf {
  const cached = parseCache.get(record);
  if (cached !== undefined) {
    if (typeof cached === "string") throw new SpfProblem(cached);
    return cached;
  }
  try {
    const parsed = parseUncached(record);
    if (parseCache.size >= PARSE_CACHE_LIMIT) {
      const oldest = parseCache.keys().next().value;
      if (oldest !== undefined) parseCache.delete(oldest);
    }
    parseCache.set(record, parsed);
    return parsed;
  } catch (error) {
    if (error instanceof SpfProblem) {
      if (parseCache.size >= PARSE_CACHE_LIMIT) {
        const oldest = parseCache.keys().next().value;
        if (oldest !== undefined) parseCache.delete(oldest);
      }
      parseCache.set(record, error.message);
    }
    throw error;
  }
}

/**
 * `required` is the profile's SPF; `existing` is every SPF TXT value already
 * at that name. With none, the profile's record is used as it is written.
 */
export function mergeSpf(required: string, existing: string[]): SpfMerge {
  let wanted: ParsedSpf;
  try {
    wanted = parse(required);
  } catch (error) {
    return { ok: false, problem: `The profile's SPF cannot be used: ${(error as Error).message}` };
  }
  if (existing.length === 0) return { ok: true, value: required.trim().replace(WHITESPACE_G_RE, " "), changed: true };

  const current: ParsedSpf[] = [];
  try {
    for (let i = 0; i < existing.length; i++) current.push(parse(existing[i]!));
  } catch (error) {
    return { ok: false, problem: `The SPF already published needs a manual merge: ${(error as Error).message}` };
  }
  const first = current[0]!;
  if (current.length > 1) {
    for (let i = 1; i < current.length; i++) {
      if (current[i]!.endingKey !== first.endingKey) {
        return { ok: false, problem: `${existing.length} SPF records end differently; keep one of them in Cloudflare first` };
      }
    }
  }

  const mechanisms = new Map<string, string>();
  for (let i = 0; i < first.mechanisms.length; i++) {
    const term = first.mechanisms[i]!;
    if (!mechanisms.has(term.key)) mechanisms.set(term.key, term.text);
  }
  const firstUniqueCount = mechanisms.size;
  for (let c = 1; c < current.length; c++) {
    const list = current[c]!.mechanisms;
    for (let i = 0; i < list.length; i++) {
      const term = list[i]!;
      if (!mechanisms.has(term.key)) mechanisms.set(term.key, term.text);
    }
  }
  for (let i = 0; i < wanted.mechanisms.length; i++) {
    const term = wanted.mechanisms[i]!;
    if (!mechanisms.has(term.key)) mechanisms.set(term.key, term.text);
  }

  let count = 0;
  for (const key of mechanisms.keys()) {
    const colon = key.indexOf(":");
    const kind = colon < 0 ? key : key.slice(0, colon);
    if (LOOKUP_MECHANISMS.has(kind)) count++;
  }
  for (let i = 0; i < first.modifiers.length; i++) {
    if (first.modifiers[i]!.key.startsWith("redirect=")) count++;
  }
  if (count > MAX_LOOKUPS) return { ok: false, problem: `The merged SPF would need ${count} DNS lookups; SPF allows ${MAX_LOOKUPS}` };

  const parts = ["v=spf1"];
  for (const text of mechanisms.values()) parts.push(text);
  if (first.all) parts.push(first.all.text);
  for (let i = 0; i < first.modifiers.length; i++) parts.push(first.modifiers[i]!.text);
  const added = mechanisms.size > firstUniqueCount;
  return { ok: true, value: parts.join(" "), changed: existing.length > 1 || added };
}
