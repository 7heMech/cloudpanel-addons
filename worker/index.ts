// The Worker on clp.7he.dev: the daily update check every server makes, the
// opt-in usage it can carry, the private /stats dashboard with the release
// policy it edits, and the release files for servers that cannot reach GitHub. The
// landing page and install.sh are static assets from dist/site. See
// docs/decisions/releases.md.
//
// Wrangler bundles this file: it imports only `lib/semver` (which has zero
// imports of its own), staying isolated from addon code, and declares the
// Workers runtime types below instead of pulling them in as a dependency.
// worker/main.ts hands it the allowlist `bun run site` writes.

import { compareSemver } from "../lib/semver";
export { compareSemver };

interface Cache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  delete(request: Request): Promise<boolean>;
}

interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}

export interface D1 {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<{ meta: { changes: number } }[]>;
}

interface R2Meta { size: number; httpEtag: string; checksums?: { sha256?: ArrayBuffer } }

export interface R2 {
  get(key: string): Promise<(R2Meta & { body: ReadableStream }) | null>;
  head(key: string): Promise<R2Meta | null>;
  put(key: string, value: ReadableStream, options?: { sha256?: string }): Promise<{ size: number }>;
  list(options?: { cursor?: string }): Promise<{ objects: { key: string; size: number }[]; truncated: boolean; cursor?: string }>;
  delete(keys: string | string[]): Promise<void>;
}

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** Analytics Engine: one point per check, indexed by the day's address hash. */
  USAGE: { writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void };
  /** Holds each UTC day's random hashing key, which expires after two days. */
  SECRETS: KV;
  /** Opt-in rows per install ID and day, and the daily roll-up. */
  DB: D1;
  /** Release files copied from GitHub by the cron, named `<tag>/<file>`. */
  RELEASES: R2;
  /** Optional: lifts GitHub's unauthenticated rate limit for the release list. */
  GITHUB_TOKEN?: string;
  /** For /stats and the roll-up: the account and a token with Account Analytics: Read. */
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  /** For /stats: the Access team domain (`<team>.cloudflareaccess.com`) and the application's AUD tag. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

/** The names a report may carry: catalog addons and their counted actions. */
export interface Allowlist {
  addons: string[];
  actions: Record<string, string[]>;
}

export interface Deps {
  cache: Cache;
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  allowlist: Allowlist;
  now?: () => Date;
}

/** Workers runtime dependencies; `fetch` is wrapped so `deps.fetch(...)` does not pass `deps` as `this`. */
export function runtimeDeps(allowlist: Allowlist): Deps {
  return {
    cache: (globalThis as unknown as { caches: { default: Cache } }).caches.default,
    fetch: (input, init) => globalThis.fetch(input, init),
    allowlist,
  };
}

export const REPO = "7heMech/cloudpanel-addons";
export const DATASET = "clp_addons_usage";
const RELEASES_PAGE = 100;
const RELEASES_URL = `https://api.github.com/repos/${REPO}/releases?per_page=${RELEASES_PAGE}`;
const RELEASES_TTL_S = 300;
const DOWNLOAD_TIMEOUT_MS = 300_000;
/** Only this repository's release tags and asset names, so the route is no open proxy. */
export const RELEASE_TAG_RE = /^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}(?:-rc\.[0-9]{1,4})?$/;
export const RELEASE_FILE_RE = /^(?:SHA256SUMS(?:\.sig)?|attestations\.jsonl|cloudpanel\.json|install\.sh|clp-addons-linux-(?:x64|arm64))$/;
const RELEASES_STALE_S = 86_400;
const TAG_LOOKUP_TTL_S = 3600;
const POLICY_TTL_S = 60;
/** D1 takes a roll-up in batches of this many statements. */
const BATCH_STATEMENTS = 100;
const UPSTREAM_TIMEOUT_MS = 5000;
export const MAX_BODY_BYTES = 8192;
export const MAX_ACTION_COUNT = 10_000;
const SECRET_TTL_S = 2 * 86_400;
/** Opt-in rows are kept this long; the daily roll-up keeps their totals. */
export const REPORT_RETENTION_DAYS = 90;
const STATS_DAYS = 30;

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]{1,32})?$/;
const TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const CLOUDPANEL_RE = /^[0-9A-Za-z.-]{1,32}$/;
const ID_RE = /^[0-9a-f]{32}$/;
export const ARCHES = ["x64", "arm64"];

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const utcDay = (date: Date) => date.toISOString().slice(0, 10);
/** Keys come off the wire; a null prototype keeps `__proto__` an ordinary key. */
const nullObject = <T>() => Object.create(null) as Record<string, T>;

// ---- The contract lib/update-check.ts holds the other side of ----

export interface UsageReport {
  id: string;
  cloudpanel: string | null;
  addons: string[];
  activity: Record<string, Record<string, number>>;
}

export interface CheckRequest {
  version: string;
  channel: "stable" | "prerelease";
  arch: string;
  usage?: UsageReport;
}

export interface CheckAnswer {
  latest: string;
  update: boolean;
  urgent: boolean;
  usage: "saved" | "refused" | "none";
}

/**
 * The required fields must be right or the whole request is refused. Names the
 * allowlist does not know are dropped rather than refused: a pre-release cut
 * from dev can know an addon or action this Worker, deployed from main, does
 * not yet. A malformed `usage` is dropped and answered "refused".
 */
export function parseCheck(value: unknown, allow: Allowlist): { check: CheckRequest; usageMalformed: boolean } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const { version, channel, arch } = body;
  if (typeof version !== "string" || !VERSION_RE.test(version)) return null;
  if (channel !== "stable" && channel !== "prerelease") return null;
  if (typeof arch !== "string" || !ARCHES.includes(arch)) return null;
  const check: CheckRequest = { version, channel, arch };
  if (body.usage === undefined) return { check, usageMalformed: false };
  const usage = parseUsage(body.usage, allow);
  if (usage) check.usage = usage;
  return { check, usageMalformed: !usage };
}

export function parseUsage(value: unknown, allow: Allowlist): UsageReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (typeof body.id !== "string" || !ID_RE.test(body.id)) return null;
  if (body.cloudpanel !== null && (typeof body.cloudpanel !== "string" || !CLOUDPANEL_RE.test(body.cloudpanel))) return null;
  if (!Array.isArray(body.addons) || body.addons.length > 64) return null;
  if (!body.activity || typeof body.activity !== "object" || Array.isArray(body.activity)) return null;
  const addons = [...new Set(body.addons.filter((name): name is string => typeof name === "string" && allow.addons.includes(name)))].sort();
  const activity = nullObject<Record<string, number>>();
  for (const [addon, verbs] of Object.entries(body.activity as Record<string, unknown>)) {
    if (!Object.hasOwn(allow.actions, addon) || !verbs || typeof verbs !== "object" || Array.isArray(verbs)) continue;
    for (const [verb, count] of Object.entries(verbs as Record<string, unknown>)) {
      if (!allow.actions[addon]!.includes(verb) || typeof count !== "number" || !Number.isInteger(count) || count <= 0) continue;
      (activity[addon] ??= nullObject<number>())[verb] = Math.min(count, MAX_ACTION_COUNT);
    }
  }
  return { id: body.id, cloudpanel: body.cloudpanel, addons, activity };
}

/** The body's bytes, or null once they pass `limit`, which stops reading it. */
export async function readCapped(request: Request, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

async function readJson(request: Request): Promise<{ value: unknown } | Response> {
  if (request.method !== "POST") return text(405, "POST only\n", { Allow: "POST" });
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) return text(413, "too large\n");
  const bytes = await readCapped(request, MAX_BODY_BYTES).catch(() => new Uint8Array());
  if (!bytes) return text(413, "too large\n");
  try {
    return { value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return text(400, "bad request\n");
  }
}

// ---- Releases and what a server is told ----

export interface Release {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  /** The release's title on GitHub has the word "urgent", as in "v2.2.1 urgent". */
  urgent?: boolean;
}

const URGENT_TITLE_RE = /\burgent\b/i;

/** Just what the check reads, so a GitHub change cannot leak through. */
export function trimReleases(data: unknown): Release[] | null {
  if (!Array.isArray(data)) return null;
  const releases: Release[] = [];
  for (const entry of data as Record<string, unknown>[]) {
    if (!entry || typeof entry.tag_name !== "string") continue;
    const urgent = entry.urgent === true || (typeof entry.name === "string" && URGENT_TITLE_RE.test(entry.name));
    releases.push({ tag_name: entry.tag_name, draft: entry.draft === true, prerelease: entry.prerelease === true, ...(urgent ? { urgent } : {}) });
  }
  return releases;
}

export interface ReleasePolicy {
  /** Versions no server is offered. */
  hold?: string[];
  /** Versions offered to this percentage of servers, by the day's hash. */
  stage?: Record<string, number>;
  /** Versions a server below them is told are urgent. */
  urgent?: string[];
}

/** The most versions a policy names. */
export const MAX_POLICY_VERSIONS = 50;
const POLICY_VERSION_RE = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;
const isShare = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;

/** A stored policy, or null when it is not one this Worker would have saved. */
export function parsePolicy(value: unknown): ReleasePolicy | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { hold = [], stage = {}, urgent = [], ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length) return null;
  const versions = (list: unknown) => Array.isArray(list) && list.every((version) => typeof version === "string" && POLICY_VERSION_RE.test(version));
  if (!versions(hold) || !versions(urgent) || !stage || typeof stage !== "object" || Array.isArray(stage)) return null;
  if (!versions(Object.keys(stage)) || !Object.values(stage).every(isShare)) return null;
  return { hold: hold as string[], stage: Object.assign(nullObject<number>(), stage), urgent: urgent as string[] };
}

export interface StoredPolicy {
  policy: ReleasePolicy;
  updatedBy: string;
  updatedAt: string;
}

/** The saved policy; null when none is saved, and an error when D1 or the row cannot be read. */
async function storedPolicy(env: Env): Promise<StoredPolicy | null> {
  const row = await env.DB.prepare("SELECT policy, updated_by, updated_at FROM release_policy WHERE id = 1")
    .first<{ policy: string; updated_by: string; updated_at: string }>();
  if (!row) return null;
  const policy = parsePolicy(JSON.parse(row.policy));
  if (!policy) throw new Error("the saved release policy is malformed");
  return { policy, updatedBy: row.updated_by, updatedAt: row.updated_at };
}

const policyKey = () => new Request("https://clp.7he.dev/__policy");

/**
 * What /check applies: with D1 down or the row unreadable, no policy at all.
 * Kept in the data center's cache for a minute; a save on /stats clears it there.
 */
async function checkPolicy(env: Env, ctx: Context, deps: Deps): Promise<ReleasePolicy> {
  try {
    const cached = await deps.cache.match(policyKey()).catch(() => undefined);
    const kept = cached ? parsePolicy(await cached.json()) : null;
    if (kept) return kept;
    const policy = (await storedPolicy(env))?.policy ?? {};
    ctx.waitUntil(deps.cache.put(policyKey(), new Response(JSON.stringify(policy), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${POLICY_TTL_S}` },
    })));
    return policy;
  } catch (error) {
    console.error("check: release policy", error);
    return {};
  }
}

/** `bucket` is 0–99, from the day's hash, so a staged release reaches a stable share of servers each day. */
/** Releases marked urgent in their GitHub title, alongside the ones /stats marks. */
export function githubUrgent(releases: Release[]): string[] {
  return releases.filter((release) => release.urgent && !release.draft && TAG_RE.test(release.tag_name)).map((release) => release.tag_name.replace(/^v/, ""));
}

export function decide(releases: Release[], check: CheckRequest, policy: ReleasePolicy, bucket: number): Omit<CheckAnswer, "usage"> {
  const bare = (tag: string) => tag.replace(/^v/, "");
  const offered = releases.filter((release) => {
    const version = bare(release.tag_name);
    if (release.draft || !TAG_RE.test(release.tag_name)) return false;
    if (check.channel === "stable" && (release.prerelease || version.includes("-"))) return false;
    if (policy.hold?.includes(version)) return false;
    const share = policy.stage?.[version];
    return typeof share !== "number" || bucket < share;
  }).map((release) => bare(release.tag_name)).sort((a, b) => compareSemver(b, a));
  const newest = offered[0];
  const update = newest !== undefined && compareSemver(newest, check.version) > 0;
  const latest = update ? newest! : check.version;
  const urgentVersions = [...policy.urgent ?? [], ...githubUrgent(releases)];
  const urgent = update && urgentVersions.some((version) =>
    compareSemver(version, check.version) > 0 && compareSemver(version, latest) <= 0);
  return { latest, update, urgent };
}

async function storedList(env: Env): Promise<Release[] | null> {
  try {
    const row = await env.DB.prepare("SELECT list FROM release_list WHERE id = 1").first<{ list: string }>();
    return row ? trimReleases(JSON.parse(row.list)) : null;
  } catch {
    return null;
  }
}

async function releaseList(env: Env, ctx: Context, deps: Deps): Promise<Release[] | null> {
  const key = new Request("https://clp.7he.dev/__releases");
  const cached = await deps.cache.match(key);
  const age = cached ? Number(cached.headers.get("X-Cached-At") ?? 0) : 0;
  if (cached && Date.now() - age < RELEASES_TTL_S * 1000) return trimReleases(await cached.json());
  try {
    const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "clp-addons-worker" };
    if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
    const upstream = await deps.fetch(RELEASES_URL, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    const list = upstream.ok ? trimReleases(await upstream.json()) : null;
    if (!list || !latestTag(list, true)) throw new Error(`GitHub answered ${upstream.status} with no usable release`);
    const toStore = new Response(JSON.stringify(list), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${RELEASES_STALE_S}`, "X-Cached-At": String(Date.now()) },
    });
    ctx.waitUntil(deps.cache.put(key, toStore));
    return list;
  } catch {
    // GitHub is down or rate-limiting: the last list is better than none.
    const stale = cached ? trimReleases(await cached.json()) : null;
    return stale?.length ? stale : storedList(env);
  }
}

/**
 * Whether `tag` is a published release. The list holds only the newest 100, so
 * a well-formed tag older than all of them is asked of GitHub by name, and the
 * answer cached for an hour; null when GitHub could not answer.
 */
async function isPublished(tag: string, releases: Release[], env: Env, ctx: Context, deps: Deps): Promise<boolean | null> {
  const listed = releases.find((release) => release.tag_name === tag);
  if (listed) return !listed.draft;
  if (releases.length < RELEASES_PAGE || !RELEASE_TAG_RE.test(tag)) return false;
  if (releases.some((release) => TAG_RE.test(release.tag_name) && compareSemver(release.tag_name, tag) < 0)) return false;
  const key = new Request(`https://clp.7he.dev/__release/${tag}`);
  const cached = await deps.cache.match(key);
  if (cached) return await cached.text() === "1";
  try {
    const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "clp-addons-worker" };
    if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
    const upstream = await deps.fetch(`https://api.github.com/repos/${REPO}/releases/tags/${tag}`, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    if (!upstream.ok && upstream.status !== 404) return null;
    const published = upstream.ok && (await upstream.json() as { draft?: unknown }).draft === false;
    ctx.waitUntil(deps.cache.put(key, new Response(published ? "1" : "0", { headers: { "Cache-Control": `public, max-age=${TAG_LOOKUP_TTL_S}` } })));
    return published;
  } catch {
    return null;
  }
}

/** The newest stable tag, or with `prerelease` the newest of any, for servers whose GitHub API calls fail. */
export function latestTag(releases: Release[], prerelease: boolean): string | null {
  return releases
    .filter((release) => !release.draft && RELEASE_TAG_RE.test(release.tag_name) && (prerelease || (!release.prerelease && !release.tag_name.includes("-"))))
    .map((release) => release.tag_name)
    .sort((a, b) => compareSemver(b, a))[0] ?? null;
}

async function latest(request: Request, env: Env, ctx: Context, deps: Deps): Promise<Response> {
  const releases = await releaseList(env, ctx, deps);
  if (!releases) return text(502, "releases unavailable\n");
  const tag = latestTag(releases, new URL(request.url).searchParams.get("channel") === "prerelease");
  return tag ? text(200, `${tag}\n`, { "Cache-Control": "public, max-age=300" }) : text(404, "no release\n");
}

/** The file from R2 when the cron has marked the whole release complete. */
async function fromMirror(request: Request, env: Env, tag: string, file: string): Promise<Response | null> {
  try {
    if (!await env.DB.prepare("SELECT 1 AS ok FROM mirrored WHERE tag = ?").bind(tag).first()) return null;
    const key = `${tag}/${file}`;
    const object = request.method === "HEAD" ? await env.RELEASES.head(key) : await env.RELEASES.get(key);
    if (!object) return null;
    const headers = { "Content-Type": "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable", "Content-Length": String(object.size), ETag: object.httpEtag };
    return new Response("body" in object ? object.body as ReadableStream : null, { headers });
  } catch {
    return null;
  }
}

/**
 * A release file fetched from GitHub once and kept in this data center's cache
 * for good, since a tag's files never change. Errors pass through uncached. A
 * cached file is still checked against the release list, so a yank stops it.
 */
async function releaseFile(request: Request, env: Env, ctx: Context, deps: Deps, tag: string, file: string): Promise<Response> {
  const stored = await fromMirror(request, env, tag, file);
  if (stored) return stored;
  const releases = await releaseList(env, ctx, deps);
  if (releases && await isPublished(tag, releases, env, ctx, deps) === false) return text(404, "not found\n");
  const key = new Request(`https://clp.7he.dev/releases/${tag}/${file}`);
  let hit = await deps.cache.match(key);
  if (!hit) {
    let upstream: Response;
    try {
      upstream = await deps.fetch(`https://github.com/${REPO}/releases/download/${tag}/${file}`, {
        redirect: "follow",
        headers: { "User-Agent": "clp-addons-worker" },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch {
      return text(502, "GitHub unavailable\n");
    }
    if (upstream.status === 404) return text(404, "not found\n");
    if (!upstream.ok || !upstream.body) return text(502, `GitHub answered ${upstream.status}\n`);
    const headers: Record<string, string> = { "Content-Type": "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable" };
    const length = upstream.headers.get("Content-Length");
    if (length) headers["Content-Length"] = length;
    // Stored first and then read back, so a large file streams into the cache instead of through memory.
    try {
      await deps.cache.put(key, new Response(upstream.body, { headers }));
    } catch {
      return text(502, "download interrupted\n");
    }
    hit = await deps.cache.match(key);
    if (!hit) return text(502, "cache unavailable\n");
  }
  return request.method === "HEAD" ? new Response(null, { headers: hit.headers }) : hit;
}

// ---- Instatic's image, for servers that cannot reach ghcr.io ----

const GHCR = "https://ghcr.io";
/** The one image served, so the route is no open proxy. */
const IMAGE = "corebunch/instatic";
const IMAGE_PATH_RE = new RegExp(`^/v2/${IMAGE}/(?:tags/list|manifests/(?:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|sha256:[0-9a-f]{64})|blobs/sha256:[0-9a-f]{64})$`);
const IMAGE_TOKEN_URL = `${GHCR}/token?scope=repository:${IMAGE}:pull&service=ghcr.io`;
/** Where ghcr.io sends a layer's download; it has IPv6, which ghcr.io does not. */
const IMAGE_BLOBS = "https://pkg-containers.githubusercontent.com/";
const IMAGE_HEADERS = ["Content-Type", "Content-Length", "Docker-Content-Digest", "Docker-Distribution-Api-Version", "ETag"];

/** Passthrough for that one image's registry API. Clients fetch their own token via /token, and layers redirect to GitHub's IPv6 storage. */
async function image(request: Request, deps: Deps): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return text(405, "GET only\n", { Allow: "GET, HEAD" });
  const { pathname, search } = new URL(request.url);
  const isToken = pathname === "/token";
  if (!isToken && pathname !== "/v2/" && !IMAGE_PATH_RE.test(pathname)) return text(404, "not found\n");
  const isBlob = pathname.includes("/blobs/");
  const upstreamHeaders: Record<string, string> = {
    Accept: request.headers.get("Accept") ?? "*/*",
    "Accept-Encoding": "identity",
    "User-Agent": "clp-addons-worker",
  };
  const auth = !isToken ? request.headers.get("Authorization") : null;
  if (auth) upstreamHeaders.Authorization = auth;
  const target = isToken ? IMAGE_TOKEN_URL : `${GHCR}${pathname}${pathname.endsWith("/tags/list") ? search : ""}`;
  let upstream: Response;
  try {
    upstream = await deps.fetch(target, {
      method: request.method, redirect: "manual", headers: upstreamHeaders, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return text(502, "ghcr.io unavailable\n");
  }
  const location = upstream.headers.get("Location");
  if (isBlob && upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => {});
    if (!location?.startsWith(IMAGE_BLOBS)) return text(502, "ghcr.io did not say where the layer is\n");
    return new Response(null, {
      status: upstream.status,
      headers: { "Docker-Distribution-Api-Version": "registry/2.0", Location: location, "Cache-Control": "no-store" },
    });
  }
  if (isBlob && request.method === "GET" && upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    return text(502, "ghcr.io did not say where the layer is\n");
  }
  const headers = new Headers();
  for (const name of IMAGE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  const link = pathname.endsWith("/tags/list") ? upstream.headers.get("Link") : null;
  if (link) headers.set("Link", link.replaceAll(`${GHCR}/`, "/"));
  const wwwAuth = upstream.headers.get("WWW-Authenticate");
  if (wwwAuth) headers.set("WWW-Authenticate", wwwAuth.replace(`${GHCR}/token`, "https://clp.7he.dev/token"));
  if (request.method === "HEAD") {
    await upstream.body?.cancel().catch(() => {});
    return new Response(null, { status: upstream.status, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

// ---- Counting servers without identifying them ----

const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const keyMemo = new WeakMap<KV, Map<string, Promise<CryptoKey>>>();

/** A random key per UTC day, made by the first check of the day and expired by KV after two. */
async function dayKey(env: Env, day: string): Promise<CryptoKey> {
  let raw = await env.SECRETS.get(`hmac:${day}`);
  if (!raw) {
    raw = hex(crypto.getRandomValues(new Uint8Array(32)));
    await env.SECRETS.put(`hmac:${day}`, raw, { expirationTtl: SECRET_TTL_S });
  }
  const bytes = new Uint8Array(raw.match(/../g)!.map((pair) => parseInt(pair, 16)));
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/** An IPv4 address as it is; an IPv6 one cut to its /64, which is what one server holds. */
export function addressGroup(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = ip.includes("::") && tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export async function dailyHash(env: Env, ip: string, day: string): Promise<string> {
  let keys = keyMemo.get(env.SECRETS);
  if (!keys) keyMemo.set(env.SECRETS, keys = new Map());
  let key = keys.get(day);
  if (!key) {
    key = dayKey(env, day);
    keys.set(day, key);
    key.catch(() => keys!.delete(day));
    for (const old of keys.keys()) if (old < day) keys.delete(old);
  }
  return hex(await crypto.subtle.sign("HMAC", await key, new TextEncoder().encode(addressGroup(ip)))).slice(0, 32);
}

// ---- /check ----

interface CfMeta { country?: string; asn?: number; asOrganization?: string }

async function saveUsage(env: Env, usage: UsageReport, check: CheckRequest, hash: string, day: string, cf: CfMeta): Promise<boolean> {
  // One install ID per address a day: a sender making up IDs counts once.
  await env.DB.prepare("INSERT OR IGNORE INTO reporters (day, hash, id) VALUES (?, ?, ?)").bind(day, hash, usage.id).run();
  const owner = await env.DB.prepare("SELECT id FROM reporters WHERE day = ? AND hash = ?").bind(day, hash).first<{ id: string }>();
  if (owner?.id !== usage.id) return false;
  const before = await env.DB.prepare("SELECT activity FROM reports WHERE id = ? AND day = ?").bind(usage.id, day).first<{ activity: string }>();
  const activity = nullObject<Record<string, number>>();
  for (const [addon, verbs] of Object.entries(before ? JSON.parse(before.activity) as Record<string, Record<string, number>> : {})) {
    activity[addon] = Object.assign(nullObject<number>(), verbs);
  }
  for (const [addon, verbs] of Object.entries(usage.activity)) {
    for (const [verb, count] of Object.entries(verbs)) {
      const sum = (activity[addon] ??= nullObject<number>());
      sum[verb] = Math.min((sum[verb] ?? 0) + count, MAX_ACTION_COUNT);
    }
  }
  await env.DB.prepare(`INSERT INTO reports (id, day, version, channel, arch, cloudpanel, addons, activity, country, asn, network)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id, day) DO UPDATE SET version = excluded.version, channel = excluded.channel, arch = excluded.arch,
      cloudpanel = excluded.cloudpanel, addons = excluded.addons, activity = excluded.activity,
      country = excluded.country, asn = excluded.asn, network = excluded.network`)
    .bind(usage.id, day, check.version, check.channel, check.arch, usage.cloudpanel, JSON.stringify(usage.addons), JSON.stringify(activity),
      cf.country ?? null, cf.asn ?? null, cf.asOrganization ?? null)
    .run();
  return true;
}

async function check(request: Request, env: Env, ctx: Context, deps: Deps): Promise<Response> {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const parsed = parseCheck(body.value, deps.allowlist);
  if (!parsed) return text(400, "bad request\n");
  const [releases, policy] = await Promise.all([releaseList(env, ctx, deps), checkPolicy(env, ctx, deps)]);
  if (!releases) return text(502, "releases unavailable\n");
  const { check } = parsed;
  const known = await isPublished(`v${check.version}`, releases, env, ctx, deps);
  if (known === null) return text(502, "releases unavailable\n");
  if (!known) return text(400, "unknown version\n");

  const day = utcDay(deps.now?.() ?? new Date());
  const hash = await dailyHash(env, request.headers.get("CF-Connecting-IP") ?? "", day);
  const cf = ((request as unknown as { cf?: CfMeta }).cf) ?? {};
  let usage: CheckAnswer["usage"] = parsed.usageMalformed ? "refused" : "none";
  if (check.usage) {
    try {
      usage = await saveUsage(env, check.usage, check, hash, day, cf) ? "saved" : "refused";
    } catch (error) {
      console.error("check: D1", error);
      usage = "refused";
    }
  }
  // Only the day's hash, never the address: the dashboard counts distinct hashes per day.
  env.USAGE.writeDataPoint({ indexes: [hash], blobs: [check.version, check.channel, check.arch, usage === "saved" ? "opt-in" : "basic"], doubles: [1] });
  const bucket = parseInt(hash.slice(0, 4), 16) % 100;
  return json({ ...decide(releases, check, policy, bucket), usage } satisfies CheckAnswer);
}

// ---- Statistics: Analytics Engine, the daily roll-up and /stats ----

async function analytics(env: Env, deps: Deps, sql: string): Promise<Record<string, unknown>[]> {
  if (!env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN) throw new Error("CF_ACCOUNT_ID and CF_ANALYTICS_TOKEN are not set");
  const res = await deps.fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}` },
    body: sql,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Analytics Engine answered ${res.status}`);
  return ((await res.json()) as { data?: Record<string, unknown>[] }).data ?? [];
}

const DIMENSIONS = { version: "blob1", channel: "blob2", arch: "blob3", tier: "blob4" } as const;
const INSTALL_SCRIPT_EVENT = "install-script";

/** Distinct servers per UTC day, overall (`key` "") or split by one dimension. */
export async function serverCounts(env: Env, deps: Deps, from: string, to: string, dimension?: keyof typeof DIMENSIONS): Promise<{ day: string; key: string; servers: number }[]> {
  const column = dimension ? DIMENSIONS[dimension] : null;
  const rows = await analytics(env, deps, `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day, ${column ? `${column} AS key, ` : ""}count(DISTINCT index1) AS servers
    FROM ${DATASET}
    WHERE timestamp >= toDateTime('${from} 00:00:00') AND timestamp < toDateTime('${to} 00:00:00') AND blob4 IN ('basic', 'opt-in')
    GROUP BY day${column ? ", key" : ""} ORDER BY day FORMAT JSON`);
  return rows.map((row) => ({ day: String(row.day).slice(0, 10), key: column ? String(row.key) : "", servers: Number(row.servers) }));
}

/** Daily /install.sh visits (total GET 200 responses and distinct daily address hashes). */
export async function installScriptCounts(env: Env, deps: Deps, from: string, to: string): Promise<{ day: string; visits: number; unique: number }[]> {
  const rows = await analytics(env, deps, `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day, SUM(_sample_interval) AS visits, count(DISTINCT index1) AS unique_visitors
    FROM ${DATASET}
    WHERE timestamp >= toDateTime('${from} 00:00:00') AND timestamp < toDateTime('${to} 00:00:00') AND blob4 = '${INSTALL_SCRIPT_EVENT}'
    GROUP BY day ORDER BY day FORMAT JSON`);
  return rows.map((row) => ({ day: String(row.day).slice(0, 10), visits: Math.round(Number(row.visits)), unique: Number(row.unique_visitors) }));
}

interface ReportRow { id: string; day: string; addons: string; activity: string; country: string | null; asn: number | null; network: string | null }

const network = (row: ReportRow) => row.asn ? `AS${row.asn}${row.network ? ` ${row.network}` : ""}` : "unknown";

/** Opt-in totals for one set of rows, one row per ID. */
export function optInTotals(rows: ReportRow[]): { metric: string; key: string; value: number }[] {
  const out = new Map<string, number>();
  const add = (metric: string, key: string) => out.set(`${metric}\u0000${key}`, (out.get(`${metric}\u0000${key}`) ?? 0) + 1);
  for (const row of rows) {
    add("opt-in", "");
    for (const addon of JSON.parse(row.addons) as string[]) add("addon", addon);
    for (const addon of Object.keys(JSON.parse(row.activity) as Record<string, unknown>)) add("active", addon);
    add("country", row.country ?? "unknown");
    add("network", network(row));
  }
  return [...out].map(([key, value]) => {
    const [metric, name] = key.split("\u0000");
    return { metric: metric!, key: name!, value };
  });
}

function push<T>(lists: Map<string, T[]>, key: string, value: T): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

/** One of several reads run at once: with one failing, the others' rows are still used. */
const settle = <T>(read: Promise<T[]>): Promise<{ rows: T[]; error: string | null }> =>
  read.then((rows) => ({ rows, error: null }), (error) => ({ rows: [], error: error instanceof Error ? error.message : String(error) }));

const dayOffset = (day: string, days: number) => utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000));

/**
 * The cron: rolls the last seven finished days into `daily`, so history outlives
 * Analytics Engine's 90 days and opt-in rows' own, then prunes.
 */
export async function rollUp(env: Env, deps: Deps): Promise<void> {
  const today = utcDay(deps.now?.() ?? new Date());
  const from = dayOffset(today, -7);
  const statements: D1Statement[] = [];
  const upsert = (day: string, metric: string, key: string, value: number) =>
    statements.push(env.DB.prepare("INSERT INTO daily (day, metric, key, value) VALUES (?, ?, ?, ?) ON CONFLICT (day, metric, key) DO UPDATE SET value = excluded.value").bind(day, metric, key, value));
  const dimensions = Object.keys(DIMENSIONS) as (keyof typeof DIMENSIONS)[];
  const [{ results }, servers, installs, ...splits] = await Promise.all([
    env.DB.prepare("SELECT id, day, addons, activity, country, asn, network FROM reports WHERE day >= ? AND day < ?").bind(from, today).all<ReportRow>(),
    settle(serverCounts(env, deps, from, today)),
    settle(installScriptCounts(env, deps, from, today)),
    ...dimensions.map((dimension) => settle(serverCounts(env, deps, from, today, dimension))),
  ]);
  for (const row of servers.rows) upsert(row.day, "servers", "", row.servers);
  splits.forEach(({ rows }, at) => { for (const row of rows) upsert(row.day, dimensions[at]!, row.key, row.servers); });
  for (const row of installs.rows) {
    upsert(row.day, "install_script", "", row.visits);
    upsert(row.day, "install_script", "unique", row.unique);
  }
  const failed = [servers, ...splits, installs].find(({ error }) => error !== null);
  if (failed) console.error("roll-up: Analytics Engine", failed.error);
  const byDay = new Map<string, ReportRow[]>();
  for (const row of results) push(byDay, row.day, row);
  for (const [day, rows] of byDay) for (const total of optInTotals(rows)) upsert(day, total.metric, total.key, total.value);
  statements.push(env.DB.prepare("DELETE FROM reports WHERE day < ?").bind(dayOffset(today, -REPORT_RETENTION_DAYS)));
  statements.push(env.DB.prepare("DELETE FROM reporters WHERE day < ?").bind(today));
  // The totals are upserts and the deletes come last, so a batch that fails is made up by the next run.
  for (let at = 0; at < statements.length; at += BATCH_STATEMENTS) await env.DB.batch(statements.slice(at, at + BATCH_STATEMENTS));
}

// Access puts a signed JWT on every request it lets through; /stats checks it
// itself, so a route left open by mistake still shows nothing.
interface Jwk { kty: string; kid?: string; n?: string; e?: string; alg?: string }
let certs: { at: number; keys: Jwk[] } | null = null;

const b64url = (part: string) => Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=")), (c) => c.charCodeAt(0));

/** The verified Access token's identity, or null when the request carries no valid one. */
export async function accessIdentity(request: Request, env: Env, deps: Deps): Promise<{ email: string | null } | null> {
  // The reason goes to Workers Logs; never the token itself.
  const deny = (reason: string) => (console.warn(`access refused: ${reason}`), null);
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return deny("no Cf-Access-Jwt-Assertion header");
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return deny("ACCESS_TEAM_DOMAIN or ACCESS_AUD is not set");
  const [head, body, signature] = token.split(".");
  if (!head || !body || !signature) return deny("the token is not a JWT");
  try {
    const header = JSON.parse(new TextDecoder().decode(b64url(head))) as { kid?: string; alg?: string };
    const claims = JSON.parse(new TextDecoder().decode(b64url(body))) as { aud?: string | string[]; exp?: number; iss?: string; email?: unknown };
    if (header.alg !== "RS256") return deny(`alg ${header.alg}`);
    const now = (deps.now?.() ?? new Date()).getTime();
    if (!certs || now - certs.at > 3_600_000 || !certs.keys.some((key) => key.kid === header.kid)) {
      const res = await deps.fetch(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) });
      const keys = res.ok ? ((await res.json()) as { keys?: Jwk[] }).keys : undefined;
      if (!Array.isArray(keys)) return deny(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs answered ${res.status} with no keys`);
      certs = { at: now, keys };
    }
    const jwk = certs.keys.find((key) => key.kid === header.kid);
    if (!jwk) return deny(`no signing key ${header.kid} for ${env.ACCESS_TEAM_DOMAIN}`);
    const key = await crypto.subtle.importKey("jwk", jwk as never, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(signature), new TextEncoder().encode(`${head}.${body}`))) return deny("bad signature");
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(env.ACCESS_AUD)) return deny(`aud ${JSON.stringify(claims.aud)} does not include ACCESS_AUD`);
    if ((claims.exp ?? 0) * 1000 <= now) return deny("expired");
    if (claims.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return deny(`iss ${JSON.stringify(claims.iss)} is not https://${env.ACCESS_TEAM_DOMAIN}`);
    return { email: typeof claims.email === "string" && EMAIL_RE.test(claims.email) ? claims.email : null };
  } catch (error) {
    return deny(error instanceof Error ? error.message : String(error));
  }
}

export async function accessAllowed(request: Request, env: Env, deps: Deps): Promise<boolean> {
  return await accessIdentity(request, env, deps) !== null;
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

export interface Stats {
  /** The UTC day the stats were collected on. */
  today: string;
  days: { day: string; servers: number; optIn: number }[];
  installScript: { day: string; visits: number; unique: number }[];
  split: Record<"version" | "channel" | "arch", { key: string; servers: number }[]>;
  optInServers: number;
  addons: { addon: string; share: number }[];
  activity: { addon: string; share: number; median: number }[];
  countries: { key: string; servers: number }[];
  networks: { key: string; servers: number }[];
  policy: StoredPolicy | null;
  policyError: string | null;
  githubUrgent: string[];
  errors: string[];
}

/** Analytics Engine for the last 30 days, the roll-up before that, opt-in rows for the breakdowns. */
export async function collectStats(env: Env, deps: Deps): Promise<Stats> {
  const today = utcDay(deps.now?.() ?? new Date());
  const tomorrow = dayOffset(today, 1);
  const from = dayOffset(today, -STATS_DAYS);
  const errors: string[] = [];
  const days = new Map<string, { servers: number; optIn: number }>();
  const installScript = new Map<string, { visits: number; unique: number }>();
  const d1 = <T>(statement: D1Statement) => settle(statement.all<T>().then(({ results }) => results));
  const dimensions = ["version", "channel", "arch"] as const;
  const [history, saved, list, reports, servers, tiers, installs, ...splits] = await Promise.all([
    d1<{ day: string; metric: string; key: string; value: number }>(env.DB.prepare("SELECT day, metric, key, value FROM daily WHERE (metric = 'servers' OR (metric = 'tier' AND key = 'opt-in') OR metric = 'install_script') AND day >= ? ORDER BY day")
      .bind(dayOffset(today, -365))),
    settle(storedPolicy(env).then((policy) => [policy])),
    storedList(env),
    d1<ReportRow>(env.DB.prepare("SELECT id, day, addons, activity, country, asn, network FROM reports WHERE day >= ? ORDER BY day").bind(from)),
    settle(serverCounts(env, deps, from, tomorrow)),
    settle(serverCounts(env, deps, from, tomorrow, "tier")),
    settle(installScriptCounts(env, deps, from, tomorrow)),
    // The last finished day, so the split is not of a day half over.
    ...dimensions.map((dimension) => settle(serverCounts(env, deps, dayOffset(today, -1), today, dimension))),
  ]);
  if (history.error !== null) errors.push(`D1: ${history.error}`);
  for (const row of history.rows) {
    if (row.metric === "install_script") {
      const entry = installScript.get(row.day) ?? { visits: 0, unique: 0 };
      if (row.key === "unique") entry.unique = row.value;
      else entry.visits = row.value;
      installScript.set(row.day, entry);
      continue;
    }
    const entry = days.get(row.day) ?? { servers: 0, optIn: 0 };
    if (row.metric === "servers") entry.servers = row.value;
    else entry.optIn = row.value;
    days.set(row.day, entry);
  }
  const policy = saved.rows[0] ?? null;
  const policyError = saved.error;
  if (policyError !== null) errors.push(`Release policy: ${policyError}`);
  const marked = githubUrgent(list ?? []);
  const split: Stats["split"] = { version: [], channel: [], arch: [] };
  for (const row of servers.rows) days.set(row.day, { ...days.get(row.day) ?? { optIn: 0 }, servers: row.servers });
  for (const row of tiers.rows) {
    if (row.key === "opt-in") days.set(row.day, { ...days.get(row.day) ?? { servers: 0 }, optIn: row.servers });
  }
  for (const row of installs.rows) installScript.set(row.day, { visits: row.visits, unique: row.unique });
  dimensions.forEach((dimension, at) => {
    split[dimension] = splits[at]!.rows.map(({ key, servers }) => ({ key, servers })).sort((a, b) => b.servers - a.servers);
  });
  const failed = [servers, tiers, installs, ...splits].find(({ error }) => error !== null);
  if (failed) errors.push(`Analytics Engine: ${failed.error}`);
  if (reports.error !== null) errors.push(`D1: ${reports.error}`);

  // Each opted-in server's latest row, and its activity summed over the window.
  const latest = new Map<string, ReportRow>();
  const perServer = new Map<string, Map<string, number>>();
  for (const row of reports.rows) {
    latest.set(row.id, row);
    const sums = perServer.get(row.id) ?? new Map<string, number>();
    for (const [addon, verbs] of Object.entries(JSON.parse(row.activity) as Record<string, Record<string, number>>)) {
      sums.set(addon, (sums.get(addon) ?? 0) + Object.values(verbs).reduce((a, b) => a + b, 0));
    }
    perServer.set(row.id, sums);
  }
  const optInServers = latest.size;
  const totals = optInTotals([...latest.values()]);
  const ranked = (metric: string) => totals.filter((total) => total.metric === metric)
    .map((total) => ({ key: total.key, servers: total.value })).sort((a, b) => b.servers - a.servers);
  const used = new Map<string, number[]>();
  for (const sums of perServer.values()) for (const [addon, count] of sums) push(used, addon, count);
  return {
    today,
    days: [...days].map(([day, entry]) => ({ day, ...entry })).sort((a, b) => a.day.localeCompare(b.day)),
    installScript: [...installScript].map(([day, entry]) => ({ day, ...entry })).sort((a, b) => a.day.localeCompare(b.day)),
    split,
    optInServers,
    addons: ranked("addon").map(({ key, servers }) => ({ addon: key, share: optInServers ? servers / optInServers : 0 })),
    activity: [...used].map(([addon, counts]) => ({ addon, share: optInServers ? counts.length / optInServers : 0, median: median(counts) }))
      .sort((a, b) => b.share - a.share),
    countries: ranked("country"),
    networks: ranked("network").slice(0, 25),
    policy,
    policyError,
    githubUrgent: marked,
    errors,
  };
}

const esc = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const pct = (share: number) => `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`;

function shareTable(title: string, head: string[], rows: { label: string; share: number; cells: string[] }[]): string {
  if (!rows.length) return `<section><h2>${esc(title)}</h2><p class="muted">No data yet.</p></section>`;
  return `<section><h2>${esc(title)}</h2><table><thead><tr>${head.map((cell, i) => `<th${i ? ' class="num"' : ""}>${esc(cell)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) =>
    `<tr><td>${esc(row.label)}</td>${row.cells.map((cell) => `<td class="num">${esc(cell)}</td>`).join("")}<td class="bar"><span style="width:${Math.round(row.share * 100)}%"></span></td></tr>`).join("")}</tbody></table></section>`;
}

const CHART_DAYS = 90;

function dailyBarChart(
  items: { day: string; value: number; title: string; minOne?: boolean }[],
  ariaSubject: string,
): string {
  const max = Math.max(...items.map((item) => item.value), 1);
  const w = 720, h = 180, gap = 2, bar = Math.max(2, (w - gap * items.length) / items.length);
  const bars = items.map((item, i) => {
    const height = item.value || item.minOne ? Math.max(1, (item.value / max) * (h - 20)) : 0;
    return `<rect x="${(i * (bar + gap)).toFixed(1)}" y="${(h - height).toFixed(1)}" width="${bar.toFixed(1)}" height="${height.toFixed(1)}" rx="2"><title>${item.title}</title></rect>`;
  }).join("");
  return `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${ariaSubject}, last ${items.length} days, peak ${max}">${bars}</svg>
  <p class="axis"><span>${items[0]!.day}</span><span>peak ${max}</span><span>${items.at(-1)!.day}</span></p>`;
}

function serversChart(days: Stats["days"]): string {
  const recent = days.slice(-CHART_DAYS);
  if (!recent.length) return `<p class="muted">No checks counted yet.</p>`;
  return dailyBarChart(recent.map((day) => ({
    day: day.day,
    value: day.servers,
    minOne: true,
    title: `${day.day}: ${day.servers} servers${day.servers ? ` (${pct(day.optIn / day.servers)} opted in)` : ""}`,
  })), "Distinct servers per day");
}

function installScriptChart(days: Stats["installScript"], today: string): string {
  const earliest = dayOffset(today, -(CHART_DAYS - 1));
  const byDay = new Map<string, { visits: number; unique: number }>();
  let first = "";
  for (const entry of days) {
    if (entry.day < earliest || entry.day > today) continue;
    byDay.set(entry.day, { visits: entry.visits, unique: entry.unique });
    if (!first || entry.day < first) first = entry.day;
  }
  if (!first) return `<p class="muted">No install.sh visits counted yet.</p>`;
  const recent: { day: string; value: number; title: string }[] = [];
  for (let day = first; day <= today && recent.length < CHART_DAYS; day = dayOffset(day, 1)) {
    const entry = byDay.get(day);
    const visits = entry?.visits ?? 0;
    recent.push({ day, value: visits, title: `${day}: ${visits} visits (${entry?.unique ?? 0} unique)` });
  }
  return dailyBarChart(recent, "install.sh visits per day");
}

const POLICY_FIELD_RE = /^(version|hold|stage|urgent|remove)\.([0-9]{1,3})$/;

/** The policy the /stats form posts, or why it is refused. */
export function parsePolicyForm(form: URLSearchParams): ReleasePolicy | string {
  const rows = new Map<number, Record<string, string>>();
  for (const [name, value] of form) {
    const match = POLICY_FIELD_RE.exec(name);
    if (!match) return `unknown field ${name}`;
    const index = Number(match[2]);
    if (index > MAX_POLICY_VERSIONS) return `at most ${MAX_POLICY_VERSIONS} versions`;
    const row = rows.get(index) ?? nullObject<string>();
    if (Object.hasOwn(row, match[1]!)) return `${name} is sent twice`;
    row[match[1]!] = value;
    rows.set(index, row);
  }
  const policy: Required<ReleasePolicy> = { hold: [], stage: nullObject<number>(), urgent: [] };
  const seen = new Set<string>();
  for (const [, row] of [...rows].sort(([a], [b]) => a - b)) {
    for (const flag of ["hold", "urgent", "remove"]) if (row[flag] !== undefined && row[flag] !== "on") return `${flag} must be on or absent`;
    const version = (row.version ?? "").trim();
    const stage = (row.stage ?? "").trim();
    if (stage && (!/^[0-9]{1,3}$/.test(stage) || Number(stage) > 100)) return "a staged share is a whole percentage from 0 to 100";
    if (row.remove) continue;
    if (!version) {
      if (row.hold || row.urgent || stage) return "a row with a setting needs a version";
      continue;
    }
    if (!POLICY_VERSION_RE.test(version)) return `${version} is not a version such as 2.3.0`;
    if (seen.has(version)) return `${version} is listed twice`;
    if (!row.hold && !row.urgent && !stage) return `${version} sets nothing; tick Remove to drop it`;
    seen.add(version);
    if (row.hold) policy.hold.push(version);
    if (stage) policy.stage[version] = Number(stage);
    if (row.urgent) policy.urgent.push(version);
  }
  if (seen.size > MAX_POLICY_VERSIONS) return `at most ${MAX_POLICY_VERSIONS} versions`;
  return policy;
}

function policySection(stored: StoredPolicy | null, policyError: string | null, marked: string[]): string {
  const github = marked.length ? `\n<p>Urgent on GitHub: ${marked.map((version) => `<code>${esc(version)}</code>`).join(", ")}</p>` : "";
  if (policyError !== null) {
    const detail = policyError ? ` (${esc(policyError)})` : "";
    return `<section id="policy"><h2>Release policy</h2>
<p class="error">Could not load the saved release policy${detail}. Reload this page before editing so existing settings are not overwritten.</p>${github}</section>`;
  }
  const policy = stored?.policy ?? {};
  const versions = [...new Set([...policy.hold ?? [], ...Object.keys(policy.stage ?? {}), ...policy.urgent ?? []])].sort((a, b) => compareSemver(b, a));
  const box = (name: string, index: number, on: boolean, label: string) =>
    `<td class="flag"><input type="checkbox" name="${name}.${index}" aria-label="${esc(label)}"${on ? " checked" : ""}></td>`;
  const row = (version: string, index: number) => {
    const share = policy.stage?.[version];
    const versionCell = version
      ? `<td><input type="hidden" name="version.${index}" value="${esc(version)}"><code>${esc(version)}</code></td>`
      : `<td><input name="version.${index}" placeholder="Add a version" aria-label="Version to add" pattern="[0-9]{1,4}\\.[0-9]{1,4}\\.[0-9]{1,4}" size="10"></td>`;
    const subject = version || "the new version";
    return `<tr>${versionCell}${box("hold", index, policy.hold?.includes(version) ?? false, `Hold ${subject}`)}
<td><input type="number" name="stage.${index}" min="0" max="100" step="1" value="${share ?? ""}" aria-label="Staged percentage for ${esc(subject)}"></td>
${box("urgent", index, policy.urgent?.includes(version) ?? false, `${subject} is urgent`)}${version ? box("remove", index, false, `Remove ${version}`) : "<td></td>"}</tr>`;
  };
  const saved = stored ? ` Saved by ${esc(stored.updatedBy)}, ${esc(stored.updatedAt.replace("T", " ").slice(0, 16))} UTC.` : "";
  const rows = versions.length < MAX_POLICY_VERSIONS ? [...versions, ""] : versions;
  return `<section id="policy"><h2>Release policy</h2>
<p class="muted">Hold: offered to no server. Staged: offered to that percentage of servers, a different share each day. Urgent: servers below it are told the update is urgent; a GitHub release whose title has the word "urgent" counts too.${saved}</p>${github}
<form method="post" action="/stats/policy"><input type="hidden" name="expected_updated_at" value="${esc(stored?.updatedAt ?? "")}"><table class="policy"><thead><tr><th>Version</th><th>Hold</th><th>Staged %</th><th>Urgent</th><th>Remove</th></tr></thead>
<tbody>${rows.map(row).join("")}</tbody></table><p><button type="submit">Save policy</button></p></form></section>`;
}

export function statsHtml(stats: Stats): string {
  const yesterday = dayOffset(stats.today, -1);
  const windowStart = dayOffset(stats.today, -(STATS_DAYS - 1));
  const today = stats.days.find((entry) => entry.day === stats.today);
  const finished = stats.days.find((entry) => entry.day === yesterday);
  const installsToday = stats.installScript.find((entry) => entry.day === stats.today)?.visits ?? 0;
  const installsWindow = stats.installScript
    .filter((entry) => entry.day >= windowStart && entry.day <= stats.today)
    .reduce((sum, entry) => sum + entry.visits, 0);
  const total = (rows: { servers: number }[]) => rows.reduce((sum, row) => sum + row.servers, 0) || 1;
  const split = (title: string, rows: { key: string; servers: number }[]) =>
    shareTable(title, [title, "Servers", ""], rows.map((row) => ({ label: row.key, share: row.servers / total(rows), cells: [String(row.servers)] })));
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Addon usage</title><style>
:root{--bg:#f7f8fa;--card:#fff;--ink:#1d2127;--muted:#5f6670;--line:#e3e6ea;--mark:#257de0;--track:#e8eef7}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--card:#191919;--ink:#e8e8e8;--muted:#a0a4aa;--line:#2c2c2c;--mark:#338ced;--track:#24303d}}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,sans-serif}
main{max-width:960px;margin:0 auto;padding:24px 16px 48px}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:0 0 10px}
.muted,.axis{color:var(--muted)}.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:18px 0}
.tile,section{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:14px 16px}.tile b{display:block;font-size:24px}
section{margin-top:14px;overflow-x:auto}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:0 14px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:5px 6px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-weight:500}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}td.bar{width:35%}td.bar span{display:block;height:8px;border-radius:4px;background:var(--mark)}
td.bar{background:linear-gradient(var(--track),var(--track)) center/100% 8px no-repeat}
.chart{width:100%;height:auto;display:block}.chart rect{fill:var(--mark)}.axis{display:flex;justify-content:space-between;font-size:12px;margin:4px 0 0}
.error{color:#c62828}.policy td,.policy th{white-space:nowrap}.policy .flag{width:1%}.policy input[type=number]{width:5em}
input,button{font:inherit;color:inherit}input:not([type=checkbox]){background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:4px 6px}
button{background:var(--mark);color:#fff;border:0;border-radius:6px;padding:7px 14px;cursor:pointer}</style></head><body><main>
<h1>Addon usage</h1><p class="muted">Distinct servers per UTC day, counted by a daily hash; opt-in breakdowns cover the last ${STATS_DAYS} days, one row per install ID.</p>
${stats.errors.map((error) => `<p class="error">${esc(error)}</p>`).join("")}
<div class="tiles"><div class="tile"><b>${finished?.servers ?? 0}</b><span class="muted">servers, ${esc(yesterday)}</span></div>
<div class="tile"><b>${finished && finished.servers ? pct(finished.optIn / finished.servers) : "–"}</b><span class="muted">opt-in rate that day</span></div>
<div class="tile"><b>${stats.optInServers}</b><span class="muted">opted-in servers, ${STATS_DAYS} days</span></div>
<div class="tile"><b>${today?.servers ?? 0}</b><span class="muted">servers so far today</span></div>
<div class="tile"><b>${installsWindow}</b><span class="muted">install.sh visits, ${STATS_DAYS} days (${installsToday} today)</span></div></div>
<section><h2>Servers per day</h2>${serversChart(stats.days)}</section>
<section><h2>install.sh visits per day</h2>${installScriptChart(stats.installScript, stats.today)}</section>
<div class="grid">${split("Version", stats.split.version)}${split("Channel", stats.split.channel)}</div>
${split("Architecture", stats.split.arch)}
<div class="grid">${shareTable("Addons enabled", ["Addon", "Share", ""], stats.addons.map((row) => ({ label: row.addon, share: row.share, cells: [pct(row.share)] })))}
${shareTable("Activity per addon", ["Addon", "Servers using", "Median actions", ""], stats.activity.map((row) => ({ label: row.addon, share: row.share, cells: [pct(row.share), String(row.median)] })))}</div>
<div class="grid">${split("Country", stats.countries)}${split("Network", stats.networks)}</div>
${policySection(stats.policy, stats.policyError, stats.githubUrgent)}
</main></body></html>`;
}

function statsResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex", "X-Frame-Options": "DENY", "Content-Security-Policy": "frame-ancestors 'none'" },
  });
}

async function stats(request: Request, env: Env, deps: Deps): Promise<Response> {
  if (request.method !== "GET") return text(405, "GET only\n", { Allow: "GET" });
  if (!await accessAllowed(request, env, deps)) return text(403, "Cloudflare Access required\n");
  return statsResponse(statsHtml(await collectStats(env, deps)));
}

export const ORIGIN = "https://clp.7he.dev";
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

/**
 * The /stats form's save: the same Access token /stats needs, with an email to
 * record, and an Origin of this site, so a page elsewhere cannot post it.
 */
async function savePolicy(request: Request, env: Env, deps: Deps): Promise<Response> {
  if (request.method !== "POST") return text(405, "POST only\n", { Allow: "POST" });
  if (request.headers.get("Origin") !== ORIGIN) return text(403, "cross-origin request refused\n");
  const identity = await accessIdentity(request, env, deps);
  if (!identity) return text(403, "Cloudflare Access required\n");
  if (!identity.email) return text(403, "only a signed-in maintainer can change the release policy\n");
  if (request.headers.get("Content-Type")?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded") return text(415, "form data only\n");
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) return text(413, "too large\n");
  const bytes = await readCapped(request, MAX_BODY_BYTES).catch(() => null);
  if (!bytes) return text(413, "too large\n");
  const params = new URLSearchParams(new TextDecoder().decode(bytes));
  const expected = params.getAll("expected_updated_at");
  if (expected.length === 0) return text(400, "missing expected_updated_at\n");
  if (expected.length > 1) return text(400, "expected_updated_at is sent twice\n");
  const expectedUpdatedAt = expected[0]!;
  if (expectedUpdatedAt && !ISO_TIMESTAMP_RE.test(expectedUpdatedAt)) return text(400, "expected_updated_at must be empty or a saved timestamp\n");
  params.delete("expected_updated_at");
  const policy = parsePolicyForm(params);
  if (typeof policy === "string") return text(400, `${policy}\n`);
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const prevMs = expectedUpdatedAt ? Date.parse(expectedUpdatedAt) : NaN;
  const updatedAt = new Date(Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs).toISOString();
  try {
    const result = expectedUpdatedAt
      ? await env.DB.prepare("UPDATE release_policy SET policy = ?, updated_by = ?, updated_at = ? WHERE id = 1 AND updated_at = ?")
          .bind(JSON.stringify(policy), identity.email, updatedAt, expectedUpdatedAt).run()
      : await env.DB.prepare("INSERT OR IGNORE INTO release_policy (id, policy, updated_by, updated_at) VALUES (1, ?, ?, ?)")
          .bind(JSON.stringify(policy), identity.email, updatedAt).run();
    if (result.meta.changes === 0) {
      const current = await collectStats(env, deps);
      return statsResponse(statsHtml({
        ...current,
        errors: ["The release policy changed while this page was open. Review the current policy below and submit again.", ...current.errors],
      }), 409);
    }
  } catch (error) {
    console.error("stats: saving the release policy", error);
    return text(502, "the release policy could not be saved\n");
  }
  await deps.cache.delete(policyKey()).catch(() => false);
  return new Response(null, { status: 303, headers: { Location: "/stats#policy", "Cache-Control": "no-store" } });
}

const INSTALL_SCRIPT_GITHUB_URL = `https://github.com/${REPO}/releases/latest/download/install.sh`;
const INSTALL_SCRIPT_REDIRECT_PREFIX = `https://github.com/${REPO}/releases/download/`;
const INSTALL_PING_MEMO_LIMIT = 10_000;
let installPingMemo: { day: string; hashes: Set<string> } = { day: "", hashes: new Set() };

/** At most one background GitHub ping per daily hash per isolate, bounded to avoid amplification. */
function shouldPingGithub(day: string, hash: string): boolean {
  if (installPingMemo.day !== day) installPingMemo = { day, hashes: new Set() };
  if (installPingMemo.hashes.has(hash) || installPingMemo.hashes.size >= INSTALL_PING_MEMO_LIMIT) return false;
  installPingMemo.hashes.add(hash);
  return true;
}

/** Best-effort background hit so GitHub's release download counter tracks /install.sh visits. */
async function pingGithubInstallScript(deps: Deps): Promise<void> {
  const init = () => ({ redirect: "manual" as const, headers: { "User-Agent": "clp-addons-worker" }, signal: AbortSignal.timeout(5_000) });
  const first = await deps.fetch(INSTALL_SCRIPT_GITHUB_URL, init());
  await first.body?.cancel().catch(() => {});
  const next = first.status >= 300 && first.status < 400 ? first.headers.get("Location") : null;
  if (!next) return;
  const resolved = new URL(next, INSTALL_SCRIPT_GITHUB_URL).href;
  if (!resolved.startsWith(INSTALL_SCRIPT_REDIRECT_PREFIX)) return;
  const second = await deps.fetch(resolved, init());
  await second.body?.cancel().catch(() => {});
}

async function installScript(request: Request, env: Env, ctx: Context, deps: Deps): Promise<Response> {
  const res = await env.ASSETS.fetch(request);
  if (request.method === "GET" && res.status === 200) {
    const address = request.headers.get("CF-Connecting-IP") ?? "";
    const day = utcDay(deps.now?.() ?? new Date());
    ctx.waitUntil(
      dailyHash(env, address, day)
        .then((hash) => {
          env.USAGE.writeDataPoint({ indexes: [hash], blobs: ["", "", "", INSTALL_SCRIPT_EVENT], doubles: [1] });
          if (!shouldPingGithub(day, hash)) return;
          return pingGithubInstallScript(deps).catch((error) => {
            console.error("install.sh: github ping", error);
          });
        })
        .catch((error) => {
          console.error("install.sh: analytics", error);
        }),
    );
  }
  return res;
}

export async function handle(request: Request, env: Env, ctx: Context, deps: Deps): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith("/releases/")) {
    if (request.method !== "GET" && request.method !== "HEAD") return text(405, "GET only\n", { Allow: "GET, HEAD" });
    if (pathname === "/releases/latest") return latest(request, env, ctx, deps);
    const [, , tag = "", file = "", ...rest] = pathname.split("/");
    if (rest.length || !RELEASE_TAG_RE.test(tag) || !RELEASE_FILE_RE.test(file)) return text(404, "not found\n");
    return releaseFile(request, env, ctx, deps, tag, file);
  }
  if (pathname.startsWith("/v2/") || pathname === "/token") return image(request, deps);
  switch (pathname) {
    case "/install.sh":
      return installScript(request, env, ctx, deps);
    case "/check":
      return check(request, env, ctx, deps);
    case "/stats":
      return stats(request, env, deps);
    case "/stats/policy":
      return savePolicy(request, env, deps);
    default:
      return env.ASSETS.fetch(request);
  }
}

// ---- The cron that copies releases into R2 ----

export const MIRROR_CRON = "*/15 * * * *";
/** The keep set is about 20 files; a copy costs a few of the Paid plan's 1000 subrequests. */
const COPIES_PER_RUN = 40;
const RUN_MS = 10 * 60_000;
/** No copy starts this close to the run's deadline. */
const LAST_COPY_MS = 60_000;
const LEASE_MS = RUN_MS + 2 * 60_000;

/** Assets SHA256SUMS cannot list; every other asset needs an entry. */
const UNSUMMED_RE = /^(?:SHA256SUMS(?:\.sig)?|attestations\.jsonl)$/;

const isStable = (release: Release) => !release.prerelease && !release.tag_name.includes("-");

/** The latest stable, the latest pre-release when newer than it, and the stable before the latest. */
export function keepSet(releases: Release[]): string[] {
  const usable = releases.filter((release) => !release.draft && RELEASE_TAG_RE.test(release.tag_name));
  const stable = usable.filter(isStable).map((release) => release.tag_name).sort((a, b) => compareSemver(b, a));
  const newest = latestTag(usable, true);
  const keep = stable.slice(0, 1);
  if (newest && (!stable[0] || compareSemver(newest, stable[0]) > 0)) keep.push(newest);
  if (stable[1]) keep.push(stable[1]);
  return keep;
}

type Asset = { name: string; size: number };

function assetsOf(raw: unknown): Map<string, Asset[]> {
  const assets = new Map<string, Asset[]>();
  for (const entry of Array.isArray(raw) ? raw as Record<string, unknown>[] : []) {
    if (!entry || typeof entry.tag_name !== "string" || !Array.isArray(entry.assets)) continue;
    assets.set(entry.tag_name, (entry.assets as Record<string, unknown>[]).flatMap((asset) =>
      typeof asset?.name === "string" && RELEASE_FILE_RE.test(asset.name) && Number.isSafeInteger(asset.size) ? [{ name: asset.name, size: asset.size as number }] : []));
  }
  return assets;
}

interface Run {
  signal: AbortSignal;
  deadline: number;
  copies: number;
  now: () => number;
}

/** Holds only while the saved list is still the one this run wrote. */
const OURS = "EXISTS (SELECT 1 FROM release_list WHERE id = 1 AND list = ?)";

/**
 * Keeps the last good release list in D1 and the keep set's files in R2. A run
 * that cannot take the lease, read D1 or get a 200 with a usable list changes
 * nothing, since GitHub going away is not "no releases". A new list is accepted
 * only if it holds every release of the saved list's keep set, or lacks just one
 * that was yanked: the saved newest stable, or the saved newest pre-release once
 * GitHub also answers 404 for its tag. A yanked release is unserved with the new
 * list, its files removed by this run or a later one. Anything else outside the
 * keep set is pruned only once every keep-set release is complete.
 */
export async function mirror(env: Env, deps: Deps): Promise<void> {
  const holder = crypto.randomUUID();
  const now = () => (deps.now?.() ?? new Date()).getTime();
  const start = now();
  try {
    const lease = await env.DB.prepare("INSERT INTO mirror_lease (id, holder, expires_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE mirror_lease.expires_at < ?")
      .bind(holder, new Date(start + LEASE_MS).toISOString(), new Date(start).toISOString()).run();
    if (lease.meta.changes !== 1) return;
  } catch {
    return;
  }
  try {
    await mirrorRun(env, deps, { signal: AbortSignal.timeout(RUN_MS), deadline: start + RUN_MS, copies: COPIES_PER_RUN, now });
  } catch {
    // The next run starts again from what is stored.
  } finally {
    await env.DB.prepare("DELETE FROM mirror_lease WHERE id = 1 AND holder = ?").bind(holder).run().catch(() => {});
  }
}

async function mirrorRun(env: Env, deps: Deps, run: Run): Promise<void> {
  const row = await env.DB.prepare("SELECT list FROM release_list WHERE id = 1").first<{ list: string }>();
  const saved = row ? trimReleases(JSON.parse(row.list)) : null;
  if (row && !saved) return;

  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "clp-addons-worker" };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  let raw: unknown;
  try {
    const upstream = await deps.fetch(RELEASES_URL, { headers, signal: AbortSignal.any([run.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]) });
    if (upstream.status !== 200) return;
    raw = await upstream.json();
  } catch {
    return;
  }
  const list = trimReleases(raw);
  const keep = list ? keepSet(list) : [];
  if (!list || !keep.length) return;

  const present = new Set(list.filter((release) => !release.draft).map((release) => release.tag_name));
  const missing = (saved ? keepSet(saved) : []).filter((tag) => !present.has(tag));
  const [gone] = missing;
  const yanked = missing.length === 1 && gone !== undefined && (gone === latestTag(saved ?? [], false)
    || (gone === latestTag(saved ?? [], true) && await tagGone(deps, headers, run, gone))) ? gone : null;
  if (missing.length && !yanked) return;

  const ours = JSON.stringify(list);
  const at = new Date(run.now()).toISOString();
  const save = row
    ? env.DB.prepare("UPDATE release_list SET list = ?, saved_at = ? WHERE id = 1 AND list = ?").bind(ours, at, row.list)
    : env.DB.prepare("INSERT OR IGNORE INTO release_list (id, list, saved_at) VALUES (1, ?, ?)").bind(ours, at);
  const [written] = await env.DB.batch(yanked ? [
    save,
    env.DB.prepare(`DELETE FROM mirrored WHERE tag = ? AND ${OURS}`).bind(yanked, ours),
    env.DB.prepare(`INSERT OR IGNORE INTO withdrawn (tag) SELECT ? WHERE ${OURS}`).bind(yanked, ours),
  ] : [save]);
  if (written?.meta.changes !== 1) return;

  const stored = new Map<string, number>();
  let cursor: string | undefined;
  do {
    const page = await env.RELEASES.list({ cursor });
    for (const object of page.objects) stored.set(object.key, object.size);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const { results: withdrawn } = await env.DB.prepare("SELECT tag FROM withdrawn").all<{ tag: string }>();
  for (const { tag } of withdrawn) {
    if (!keep.includes(tag)) await removeReleases(env, stored, (name) => name === tag);
    await env.DB.prepare("DELETE FROM withdrawn WHERE tag = ?").bind(tag).run();
  }

  const assets = assetsOf(raw);
  const complete: string[] = [];
  for (const tag of keep) if (await mirrorRelease(env, deps, run, tag, assets.get(tag) ?? [], stored)) complete.push(tag);
  for (const tag of keep) {
    await (complete.includes(tag)
      ? env.DB.prepare(`INSERT OR IGNORE INTO mirrored (tag, completed_at) SELECT ?, ? WHERE ${OURS}`).bind(tag, at, ours)
      : env.DB.prepare("DELETE FROM mirrored WHERE tag = ?").bind(tag)).run();
  }

  if (complete.length !== keep.length) return;
  await env.DB.prepare(`DELETE FROM mirrored WHERE tag NOT IN (SELECT value FROM json_each(?)) AND ${OURS}`).bind(JSON.stringify(keep), ours).run();
  if (!await env.DB.prepare(`SELECT 1 AS ok WHERE ${OURS}`).bind(ours).first()) return;
  await removeReleases(env, stored, (tag) => !keep.includes(tag));
}

/** Whether GitHub says it publishes no release under `tag`; any other answer, or none, is not a no. */
async function tagGone(deps: Deps, headers: Record<string, string>, run: Run, tag: string): Promise<boolean> {
  try {
    const upstream = await deps.fetch(`https://api.github.com/repos/${REPO}/releases/tags/${tag}`, { headers, signal: AbortSignal.any([run.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]) });
    await upstream.body?.cancel().catch(() => {});
    return upstream.status === 404;
  } catch {
    return false;
  }
}

async function removeReleases(env: Env, stored: Map<string, number>, doomed: (tag: string) => boolean): Promise<void> {
  const keys = [...stored.keys()].filter((key) => doomed(key.split("/")[0] ?? ""));
  for (let at = 0; at < keys.length; at += 1000) await env.RELEASES.delete(keys.slice(at, at + 1000));
  for (const key of keys) stored.delete(key);
}

/** The SHA-256 R2 checked when the object was put, if it was put with one. */
async function storedSha256(env: Env, key: string): Promise<string | null> {
  const sum = (await env.RELEASES.head(key))?.checksums?.sha256;
  return sum ? hex(sum) : null;
}

/** True only when SHA256SUMS lists every asset it can, and it and every asset are stored and verified. */
async function mirrorRelease(env: Env, deps: Deps, run: Run, tag: string, files: Asset[], stored: Map<string, number>): Promise<boolean> {
  const store = async ({ name, size }: Asset, sha256?: string) => {
    const key = `${tag}/${name}`;
    if (stored.get(key) === size && (!sha256 || await storedSha256(env, key) === sha256)) return true;
    if (run.copies <= 0 || run.now() > run.deadline - LAST_COPY_MS) return false;
    run.copies--;
    if (!await copy(env, deps, run.signal, key, `https://github.com/${REPO}/releases/download/${tag}/${name}`, size, sha256)) return false;
    stored.set(key, size);
    return true;
  };
  const listing = files.find((file) => file.name === "SHA256SUMS");
  if (!listing || !await store(listing)) return false;
  const object = await env.RELEASES.get(`${tag}/SHA256SUMS`);
  if (!object) return false;
  const sums = new Map<string, string>();
  for (const line of (await new Response(object.body).text()).split("\n")) {
    const match = /^([0-9a-fA-F]{64}) [ *](\S+)$/.exec(line.trim());
    if (match) sums.set(match[2]!, match[1]!.toLowerCase());
  }
  if (!sums.size || [...sums.keys()].some((name) => !files.some((file) => file.name === name))) return false;
  if (files.some((file) => !sums.has(file.name) && !UNSUMMED_RE.test(file.name))) return false;
  let whole = true;
  for (const file of files) if (!await store(file, sums.get(file.name))) whole = false;
  return whole;
}

/** One file streamed into R2 at GitHub's length and, when SHA256SUMS lists it, its SHA-256, which R2 checks before storing. */
async function copy(env: Env, deps: Deps, signal: AbortSignal, key: string, url: string, size: number, sha256: string | undefined): Promise<boolean> {
  try {
    const upstream = await deps.fetch(url, { redirect: "follow", headers: { "User-Agent": "clp-addons-worker", "Accept-Encoding": "identity" }, signal });
    if (!upstream.ok || !upstream.body || Number(upstream.headers.get("Content-Length")) !== size) {
      await upstream.body?.cancel().catch(() => {});
      return false;
    }
    const put = await env.RELEASES.put(key, upstream.body, sha256 ? { sha256 } : {});
    if (put.size === size) return true;
  } catch {
    return false;
  }
  await env.RELEASES.delete(key).catch(() => {});
  return false;
}
