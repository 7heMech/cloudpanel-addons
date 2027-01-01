/**
 * Redirect domains on Cloudflare: one Single Redirect rule per domain in the
 * zone's `http_request_dynamic_redirect` entrypoint, beside whatever else is
 * there.
 *
 * A rule another tool wrote is taken over in place. It is found by the hosts
 * its expression names, whether or not it has a `ref`, so a domain never gets
 * a second rule; a rule that names a domain's host in a way that cannot be
 * read as "this host, whole" stops the domain instead. Legacy `clp_dns_redirect_`
 * refs from before Redirects was extracted out of DNS are recognised as ours.
 */
import { createHash } from "node:crypto";
import type { CfRule, CfRuleset, RuleWrite } from "../../lib/cloudflare/api";
import { isPanelAcmeRule } from "../../lib/cloudflare/edge";
import { redirectHosts, standInHosts } from "../../lib/redirect-domains";
import { dnsName, REDIRECT_STATUSES, type Redirect, type RedirectStatus } from "./model";

export const REDIRECT_PHASE = "http_request_dynamic_redirect";

/** The placeholder a proxied redirect host points at: Cloudflare answers, so the address is never reached. */
export const PLACEHOLDER = "100::";

const ACME_EXCLUSION = / and not starts_with\(http\.request\.uri\.path, "\/\.well-known\/acme-challenge\/"\)$/;

export { redirectHosts, standInHosts };

function sourceHash(source: string): string {
  return createHash("sha256").update(source).digest("hex").slice(0, 16);
}

export function redirectRef(source: string): string {
  return `clp_redirect_${sourceHash(source)}`;
}

/** Legacy rule ref written before Redirects became a standalone addon. */
export function legacyDnsRedirectRef(source: string): string {
  return `clp_dns_redirect_${sourceHash(source)}`;
}

export function isOurRedirectRef(ref: string, source: string): boolean {
  return ref === redirectRef(source) || ref === legacyDnsRedirectRef(source);
}

function hostExpression(hosts: string[]): string {
  const tests = hosts.map((host) => `http.host eq "${host}"`);
  return tests.length === 1 ? tests[0]! : `(${tests.join(" or ")})`;
}

export function wantedRedirectRule(redirect: Redirect, hosts: string[]): RuleWrite {
  // Cloudflare's own switch would replace the target's query with the visitor's.
  const both = !redirect.keepPath && redirect.keepQuery && redirect.target.includes("?");
  return {
    ref: redirectRef(redirect.source),
    action: "redirect",
    enabled: true,
    expression: hostExpression(hosts),
    description: `CloudPanel Redirects: redirect ${redirect.source}`,
    action_parameters: {
      from_value: {
        status_code: redirect.status,
        target_url: redirect.keepPath ? { expression: `concat("${redirect.target}", http.request.uri.path)` }
          : both ? { expression: `concat("${redirect.target}&", http.request.uri.query)` } : { value: redirect.target },
        preserve_query_string: redirect.keepQuery && !both,
      },
    },
  };
}

/** One line for a redirect, as the page shows it. */
export function describeRedirect(redirect: Pick<Redirect, "target" | "status" | "keepPath" | "keepQuery">): string {
  const kept = [redirect.keepPath && "path", redirect.keepQuery && "query string"].filter(Boolean);
  return `${redirect.status} to ${redirect.target}${kept.length ? ` · keeps the ${kept.join(" and ")}` : ""}`;
}

function normalised(expression: string): string {
  return expression.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();
}

/** `text` without parentheses that wrap all of it. */
function unwrap(text: string): string {
  while (text.startsWith("(") && text.endsWith(")")) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      if (depth === 0 && i < text.length - 1) {
        wraps = false;
        break;
      }
    }
    if (!wraps) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

/**
 * The hosts an expression matches when it matches whole hosts and nothing else,
 * such as `(http.host eq "a" or http.host eq "www.a")`; Let's Encrypt's path
 * may be left out, as Terraform's rules did. Null for anything else.
 */
export function wholeHostHosts(expression: string): string[] | null {
  const text = unwrap(normalised(expression).replace(ACME_EXCLUSION, ""));
  const set = /^http\.host in \{((?: ?"[^"]+")+) ?\}$/.exec(text);
  const hosts = set
    ? [...set[1]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!)
    : text.split(" or ").map((part) => /^http\.host (?:eq|==) "([^"]+)"$/.exec(unwrap(part.trim()))?.[1] ?? "");
  const names = hosts.map((host) => host.toLowerCase());
  return names.length && names.every((name) => dnsName(name) && !name.startsWith("*.")) ? [...new Set(names)] : null;
}

/** The whole names in an expression's strings: `www.a.example` does not name `a.example`. */
function namesIn(expression: string): Set<string> {
  return new Set([...expression.toLowerCase().matchAll(/"((?:[^"\\]|\\.)*)"/g)].flatMap((match) => match[1]!.match(/[a-z0-9.-]+/g) ?? []));
}

/** `pattern` with every letter in either case: an `i` flag beside STRING's back-reference puts a 128 KiB case table in the binary. */
const anyCase = (pattern: string) => pattern.replace(/\\.|[a-z]/g, (part) => part.length > 1 ? part : `[${part}${part.toUpperCase()}]`);
const STRING = String.raw`(?:[rR](?<hash>#*)"(?<raw>[\s\S]*?)"\k<hash>|"(?<quoted>(?:[^"\\]|\\.)*)")`;
const HOST = anyCase(String.raw`(?:lower\(\s*)?(?:raw\.)?http\.host\)?`);
const URI = anyCase(String.raw`(?:lower\(\s*)?(?:raw\.)?http\.request\.full_uri\)?`);
type HostTest = (host: string) => boolean;
const PATTERN_TESTS: { pattern: RegExp; test: (value: string, field: string) => HostTest }[] = [
  { pattern: new RegExp(`(${HOST}|${URI})\\s+${anyCase(String.raw`(?:strict\s+)?wildcard`)}\\s+${STRING}`, "g"), test: (value, field) => /full_uri/i.test(field)
    ? (host) => uriWildcardReaches(value, host)
    : (host) => wildcardReaches(value, host, false) },
  { pattern: new RegExp(`(${HOST}|${URI})\\s+(?:${anyCase("matches")}|~)\\s+${STRING}`, "g"), test: (value, field) => {
    if (/full_uri/i.test(field)) return (host) => uriRegexReaches(value, host);
    try {
      const regex = new RegExp(value);
      return (host) => regex.test(host);
    } catch { return () => true; }
  } },
  { pattern: new RegExp(`(${anyCase("starts_with|ends_with")})\\(\\s*${HOST}\\s*,\\s*${STRING}\\s*\\)`, "g"), test: (value, fn) => {
    const wanted = value.toLowerCase();
    return fn.toLowerCase() === "starts_with" ? (host) => host.startsWith(wanted) : (host) => host.endsWith(wanted);
  } },
  { pattern: new RegExp(`(${HOST})\\s+${anyCase("contains")}\\s+${STRING}`, "g"), test: (value) => (host) => host.includes(value.toLowerCase()) },
];

/** Whether Cloudflare's `wildcard` operator could match `text`, or with `open` some string starting with `text`; `*` spans any characters. */
function wildcardReaches(pattern: string, text: string, open: boolean): boolean {
  const tokens: (string | null)[] = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\" && i + 1 < pattern.length) tokens.push(pattern[++i]!.toLowerCase());
    else tokens.push(pattern[i] === "*" ? null : pattern[i]!.toLowerCase());
  }
  const close = (states: Set<number>) => {
    for (const state of states) if (tokens[state] === null) states.add(state + 1);
    return states;
  };
  let states = close(new Set([0]));
  for (const char of text.toLowerCase()) {
    const next = new Set<number>();
    for (const state of states) {
      if (state >= tokens.length) continue;
      if (tokens[state] === null) next.add(state);
      else if (tokens[state] === char) next.add(state + 1);
    }
    states = close(next);
    if (!states.size) return false;
  }
  return open ? states.size > 0 : states.has(tokens.length);
}

/** The URI prefixes a request to `host` starts with: either scheme, then the end of the host or a port. */
function uriPrefixes(host: string): string[] {
  return ["https", "http"].flatMap((scheme) => [`${scheme}://${host}/`, `${scheme}://${host}:`]);
}

/** Whether a `full_uri` wildcard could match a request to `host`; `*` spans slashes, so the whole pattern is tested. */
function uriWildcardReaches(pattern: string, host: string): boolean {
  return uriPrefixes(host).some((prefix) => wildcardReaches(pattern, prefix, true));
}

const URI_REGEX_SCHEME = /^\^(?:https\??|http|\(\?:https\?\)|\(https\?\)):(?:\/|\\\/){2}/;

/**
 * Whether a `full_uri` regex could match a request to `host`. False only when
 * the regex is anchored to a scheme and a literal host start that rules it out.
 */
function uriRegexReaches(regex: string, host: string): boolean {
  const scheme = URI_REGEX_SCHEME.exec(regex);
  if (!scheme) return true;
  const rest = regex.slice(scheme[0].length);
  if (rest.includes("|")) return true;
  const units: string[] = [];
  let i = 0;
  for (;;) {
    const unit = /^(?:[a-z0-9-]|\\[.-]|\[[.-]\])/i.exec(rest.slice(i))?.[0];
    if (!unit) break;
    units.push(unit.length === 1 ? unit : unit[1]!);
    i += unit.length;
  }
  const next = rest.slice(i);
  if (/^[?*+{]/.test(next)) units.pop();
  const literal = units.join("").toLowerCase();
  return /^(?:\/|\\\/|:|\$)/.test(next) ? host === literal : host.startsWith(literal);
}

/** An expression's wildcard, regex, and prefix/suffix tests on the host or full URI. */
function hostTests(expression: string): HostTest[] {
  return PATTERN_TESTS.flatMap(({ pattern, test }) => [...expression.matchAll(pattern)].map((match) =>
    test(match.groups?.raw ?? (match.groups?.quoted ?? "").replace(/\\(.)/g, "$1"), match[1]!)));
}

/** Whether one of those tests could match a request to `host`. */
export function patternMatchesHost(expression: string, host: string): boolean {
  return hostTests(expression).some((test) => test(host));
}

/** A zone's rules by what `redirectRuleState` looks them up by, so a pass over many redirects reads each rule once. */
interface RuleIndex {
  /** Rule positions by `ref` and by each host-like name in a rule's strings. */
  refs: Map<string, number[]>;
  names: Map<string, number[]>;
  /** The enabled rules that test the host or full URI by pattern. */
  patterns: { at: number; tests: HostTest[] }[];
}

const indexes = new WeakMap<CfRule[], RuleIndex>();

/** Rules are read from Cloudflare and replaced as a whole, never changed in place, so an index holds for its array. */
function ruleIndex(rules: CfRule[]): RuleIndex {
  const known = indexes.get(rules);
  if (known) return known;
  const index: RuleIndex = { refs: new Map(), names: new Map(), patterns: [] };
  const add = (map: Map<string, number[]>, key: string, at: number) => {
    const list = map.get(key);
    if (list) list.push(at);
    else map.set(key, [at]);
  };
  rules.forEach((rule, at) => {
    // DNS's rule for Let's Encrypt at the panel hostname redirects no visitor.
    if (isPanelAcmeRule(rule)) return;
    add(index.refs, rule.ref, at);
    for (const name of namesIn(rule.expression)) add(index.names, name, at);
    const tests = rule.enabled ? hostTests(rule.expression) : [];
    if (tests.length) index.patterns.push({ at, tests });
  });
  indexes.set(rules, index);
  return index;
}

export interface RedirectAction {
  target: string;
  status: RedirectStatus;
  keepPath: boolean;
  keepQuery: boolean;
}

/** What a rule's redirect does, when it is a fixed URL or a fixed URL with the path appended. */
export function redirectAction(rule: Pick<CfRule, "action" | "action_parameters">): RedirectAction | null {
  if (rule.action !== "redirect") return null;
  const from = (rule.action_parameters as { from_value?: Record<string, unknown> } | undefined)?.from_value;
  if (!from || typeof from !== "object") return null;
  const status = REDIRECT_STATUSES.find((code) => code === Number(from.status_code ?? 301));
  const url = (from.target_url ?? {}) as { value?: unknown; expression?: unknown };
  if (!status) return null;
  const keepQuery = from.preserve_query_string === true;
  if (typeof url.value === "string") return { target: url.value, status, keepPath: false, keepQuery };
  const expression = typeof url.expression === "string" ? normalised(url.expression) : "";
  const both = keepQuery ? null : /^concat\("([^"\\]+\?[^"\\]*)&", ?http\.request\.uri\.query\)$/.exec(expression);
  if (both) return { target: both[1]!, status, keepPath: false, keepQuery: true };
  const concat = /^concat\("([^"\\]+)", ?http\.request\.uri\.path\)$/.exec(expression);
  return concat ? { target: concat[1]!, status, keepPath: true, keepQuery } : null;
}

/** Whether a rule leaves the visitor's query to Cloudflare, which puts it in place of the target's own. */
export function losesTargetQuery(rule: Pick<CfRule, "action" | "action_parameters">): boolean {
  const action = redirectAction(rule);
  return !!action && !action.keepPath && action.keepQuery && action.target.includes("?") && preservesQuery(rule);
}

function preservesQuery(rule: Pick<CfRule, "action_parameters">): boolean {
  return (rule.action_parameters as { from_value?: { preserve_query_string?: unknown } } | undefined)?.from_value?.preserve_query_string === true;
}

function sameRule(current: CfRule, wanted: RuleWrite): boolean {
  const action = redirectAction(current);
  const want = redirectAction(wanted)!;
  return current.enabled && normalised(current.expression) === wanted.expression
    && action !== null && JSON.stringify(action) === JSON.stringify(want) && preservesQuery(current) === preservesQuery(wanted);
}

export type RedirectRuleState =
  | { state: "present"; rule: CfRule }
  | { state: "create" }
  | { state: "update"; rule: CfRule }
  | { state: "problem"; problem: string };

function ruleLabel(rule: CfRule): string {
  return rule.description ? `"${rule.description}"` : rule.expression.slice(0, 160);
}

/** Our rule for `redirect`, found by its `ref` or by the hosts it names, and whether it needs writing. */
export function redirectRuleState(ruleset: CfRuleset | null, redirect: Redirect, hosts: string[]): RedirectRuleState {
  const wanted = wantedRedirectRule(redirect, hosts);
  const rules = ruleset?.rules ?? [];
  const index = ruleIndex(rules);
  const relatedAt = new Set([
    ...[redirectRef(redirect.source), legacyDnsRedirectRef(redirect.source)].flatMap((ref) => index.refs.get(ref) ?? []),
    ...hosts.flatMap((host) => index.names.get(host) ?? []),
  ]);
  const covering = index.patterns
    .filter(({ at, tests }) => !relatedAt.has(at) && hosts.some((host) => tests.some((test) => test(host))))
    .map(({ at }) => rules[at]!);
  if (covering.length) {
    return {
      state: "problem",
      problem: `A rule in Cloudflare also matches ${hosts.join(" or ")} by pattern (${covering.map(ruleLabel).join("; ")}); change or delete it in Cloudflare`,
    };
  }
  const related = [...relatedAt].sort((a, b) => a - b).map((at) => rules[at]!);
  if (!related.length) return { state: "create" };
  if (related.length > 1) {
    return {
      state: "problem",
      problem: `${related.length} redirect rules in Cloudflare already match ${hosts.join(" or ")} (${related.map(ruleLabel).join("; ")}); delete all but one in Cloudflare`,
    };
  }
  const rule = related[0]!;
  if (!isOurRedirectRef(rule.ref, redirect.source)) {
    const ruleHosts = wholeHostHosts(rule.expression);
    if (!ruleHosts || !ruleHosts.includes(redirect.source) || ruleHosts.some((host) => !hosts.includes(host))) {
      return {
        state: "problem",
        problem: `A rule in Cloudflare already redirects ${redirect.source} in a way Redirects cannot take over (${ruleLabel(rule)}); change or delete it in Cloudflare`,
      };
    }
  }
  return sameRule(rule, wanted) ? { state: "present", rule } : { state: "update", rule };
}

export interface FoundRedirect extends RedirectAction {
  source: string;
  zone: string;
}

/**
 * A rule that redirects one whole host, or a zone's apex and its `www`, to a
 * fixed URL, read as the redirect domain it would be. Null for any other rule.
 */
export function foundRedirect(rule: CfRule, zone: string): FoundRedirect | null {
  const action = redirectAction(rule);
  const hosts = wholeHostHosts(rule.expression);
  if (!action || !hosts || !rule.enabled) return null;
  const inZone = hosts.every((host) => host === zone || host.endsWith(`.${zone}`));
  if (!inZone) return null;
  const sorted = [...hosts].sort((a, b) => a.length - b.length);
  if (sorted.length === 2 && !(sorted[0] === zone && sorted[1] === `www.${zone}`)) return null;
  if (sorted.length > 2) return null;
  return { source: sorted[0]!, zone, ...action };
}
