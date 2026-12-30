// Read from Instatic's releases because a baked-in list goes stale the moment
// upstream publishes one. Only the version crosses the privilege boundary; the
// action downloads from the same repository, which is fixed there.

import { compareSemver } from "../../../lib/semver";

const RELEASES_URL = "https://api.github.com/repos/CoreBunch/Instatic/releases?per_page=100";
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const CACHE_TTL_MS = 15 * 60 * 1000;
// An unreachable GitHub costs every page an 8 s timeout, so a failure is
// believed for a minute before it is tried again.
const FAILURE_TTL_MS = 60 * 1000;

/**
 * The first version whose own server runs everything a site can have. x64 has
 * downloads from 0.0.20, but plugins did not start in the ones before 0.0.24.
 */
const firstServerTag = (arch: string) => arch === "arm64" ? "1.1.0" : "0.0.24";
export const FIRST_SERVER_TAG = firstServerTag(process.arch);

// So the New Site page still renders with no outbound network; the UI says
// when it falls back to this.
const FALLBACK = ["1.1.0"];

/** Why `tag` cannot run here without Docker, or null when it can. */
export function serverRefusal(tag: string, first = FIRST_SERVER_TAG): string | null {
  return compareSemver(tag, first) >= 0 ? null : `Instatic ${tag} cannot run on this server; choose ${first} or later`;
}

/** "Update available" must not be claimed on a guess. */
type TagSource = "releases" | "cache" | "fallback";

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

interface Release { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: { name?: unknown }[] }

/** The versions in GitHub's answer that this server can run, newest first. One still being published has no download yet. */
export function runnableVersions(releases: Release[], arch: string = process.arch): string[] {
  return releases.flatMap((release) => {
    const version = typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : "";
    if (release.draft === true || release.prerelease === true || !VERSION_RE.test(version) || serverRefusal(version, firstServerTag(arch))) return [];
    return release.assets?.some((asset) => asset.name === `instatic-server-${version}-linux-${arch}.tar.gz`) ? [version] : [];
  }).sort(byVersionDesc);
}

export async function listAvailableTags(): Promise<AvailableTags> {
  const fresh = cache && Date.now() - cache.at < CACHE_TTL_MS;
  if (fresh && cache) return { tags: cache.tags, source: "releases", latest: cache.tags[0] ?? null };
  if (Date.now() - failedAt < FAILURE_TTL_MS) return unreachable();

  try {
    const res = await fetch(RELEASES_URL, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "clp-addons" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    const releases: unknown = await res.json();
    const versions = runnableVersions(Array.isArray(releases) ? releases as Release[] : []);
    if (versions.length === 0) throw new Error("GitHub listed no version this server can run");

    cache = { at: Date.now(), tags: versions };
    failedAt = 0;
    return { tags: versions, source: "releases", latest: versions[0]! };
  } catch (err) {
    console.error("[tags] could not list Instatic releases:", err instanceof Error ? err.message : err);
    failedAt = Date.now();
    return unreachable();
  }
}
