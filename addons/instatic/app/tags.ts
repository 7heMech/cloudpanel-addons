// Resolved from the registry because a baked-in list goes stale the moment
// upstream tags a release. The registry is the one the action pins; only the
// tag crosses the privilege boundary.

import { IMAGE_FALLBACK } from "../../../lib/paths";
import { compareSemver } from "../../../lib/semver";

const REGISTRY = "https://ghcr.io";
const FALLBACK_REGISTRY = `https://${IMAGE_FALLBACK}`;
const REPOSITORY = "corebunch/instatic";
const TAGS_PATH = `/v2/${REPOSITORY}/tags/list`;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const CACHE_TTL_MS = 15 * 60 * 1000;
// An unreachable registry costs every page an 8 s timeout, so a failure is
// believed for a minute before it is tried again.
const FAILURE_TTL_MS = 60 * 1000;

// Stop following pages long before a runaway Link chain can hold the dashboard
// open. Far more than Instatic will have for years.
const MAX_PAGES = 20;

// So the New Site page still renders with no outbound network; the UI says
// when it falls back to this.
const FALLBACK = ["1.0.0"];

/** Upstream images are amd64 only before this one. */
const FIRST_ARM64_TAG = "1.0.0";

/** Why `tag` cannot run on `arch`, or null when it can. */
export function tagArchRefusal(tag: string, arch: string = process.arch): string | null {
  if (arch !== "arm64" || compareSemver(tag, FIRST_ARM64_TAG) >= 0) return null;
  return `Instatic ${tag} has no arm64 image; arm64 servers need ${FIRST_ARM64_TAG} or later`;
}

/** "Update available" must not be claimed on a guess. */
type TagSource = "registry" | "cache" | "fallback";

export interface AvailableTags {
  tags: string[];
  source: TagSource;
  /** Null when the list is a guess. */
  latest: string | null;
}

let cache: { at: number; tags: string[] } | null = null;
let failedAt = 0;

function unreachable(): AvailableTags {
  if (cache) return { tags: cache.tags, source: "cache", latest: cache.tags[0] ?? null };
  return { tags: FALLBACK, source: "fallback", latest: null };
}

export function resetTagCache(): void {
  cache = null;
  failedAt = 0;
}

function byVersionDesc(a: string, b: string): number {
  return compareSemver(b, a);
}

export function isNewerThan(candidate: string, current: string): boolean {
  if (!VERSION_RE.test(candidate) || !VERSION_RE.test(current)) return false;
  return byVersionDesc(candidate, current) < 0;
}

/**
 * The registry returns tags in push order, so once the repository crosses the
 * page limit the newest releases are on the last page. Ignoring Link would
 * keep offering an old version labelled "(latest)".
 */
function nextPageUrl(res: Response, registry: string): string | null {
  const link = res.headers.get("link");
  if (!link) return null;
  const m = link.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
  if (!m) return null;
  const expected = new URL(registry);
  let next: URL;
  try {
    next = new URL(m[1]!, expected);
  } catch {
    throw new Error("registry returned an invalid Link header");
  }
  if (next.origin !== expected.origin || next.pathname !== TAGS_PATH) {
    throw new Error(`registry Link header pointed outside ${expected.origin}${TAGS_PATH}`);
  }
  return next.toString();
}

async function fetchFromRegistry(registry: string): Promise<string[]> {
  const tokenRes = await fetch(`${registry}/token?scope=repository:${REPOSITORY}:pull&service=ghcr.io`, {
    signal: AbortSignal.timeout(8000),
  });
  if (!tokenRes.ok) throw new Error(`token endpoint returned ${tokenRes.status}`);
  const { token } = (await tokenRes.json()) as { token?: string };
  if (!token) throw new Error("token endpoint returned no token");

  let url: string | null = `${registry}${TAGS_PATH}?n=100`;
  const all: string[] = [];
  const seen = new Set<string>();

  for (let page = 0; url && page < MAX_PAGES; page++) {
    if (seen.has(url)) break;
    seen.add(url);
    const res: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`tags endpoint returned ${res.status}`);

    const { tags } = (await res.json()) as { tags?: string[] };
    all.push(...(tags ?? []));
    url = nextPageUrl(res, registry);
  }
  return all;
}

export async function listAvailableTags(): Promise<AvailableTags> {
  const fresh = cache && Date.now() - cache.at < CACHE_TTL_MS;
  if (fresh && cache) return { tags: cache.tags, source: "registry", latest: cache.tags[0] ?? null };
  if (Date.now() - failedAt < FAILURE_TTL_MS) return unreachable();

  try {
    const all = await fetchFromRegistry(REGISTRY).catch(() => fetchFromRegistry(FALLBACK_REGISTRY));
    const versions = all.filter((t) => VERSION_RE.test(t) && !tagArchRefusal(t)).sort(byVersionDesc);
    if (versions.length === 0) throw new Error("registry listed no version-shaped tags");

    cache = { at: Date.now(), tags: versions };
    failedAt = 0;
    return { tags: versions, source: "registry", latest: versions[0]! };
  } catch (err) {
    console.error("[tags] could not list registry tags:", err instanceof Error ? err.message : err);
    failedAt = Date.now();
    return unreachable();
  }
}
