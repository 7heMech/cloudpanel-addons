// Which CloudPanel is installed, and which CloudPanel versions this release
// supports. The range is the one place a release states it: `install` and
// `status` read it from the binary, and the build publishes it as the
// `cloudpanel.json` release asset so `update` can read a release's range
// before downloading the release itself.
import { readFileSync } from "node:fs";
import { run } from "./command";
import { compareSemver, VERSION_TAG_RE } from "./semver";

/**
 * Upstream versions, compared without the Debian revision: the oldest and the
 * newest CloudPanel this release was checked against. Raise `max` once a
 * release is checked on a newer CloudPanel. Below `min`, a new install and an
 * update to the release are refused; otherwise they only warn. Raising `min`
 * takes an entry in `previous`: the last release for the CloudPanel left behind,
 * and that release's own `min`.
 */
export const CLOUDPANEL_RANGE: CloudPanelRange = { min: "2.5.4", max: "2.5.4", previous: [] };

export const CLOUDPANEL_RANGE_ASSET = "cloudpanel.json";

export interface CloudPanelRange {
  min: string;
  max: string;
  previous?: PreviousRelease[];
}

/** The last clp-addons release, without its `v`, that runs on a CloudPanel from `min` up to the next entry's. */
export interface PreviousRelease {
  release: string;
  min: string;
}

const UPSTREAM_RE = /^\d+(?:\.\d+)*$/;

/** `2.5.4-3+clp-bookworm` → `2.5.4`; an epoch is dropped. */
export function upstreamVersion(version: string): string {
  const withoutEpoch = version.includes(":") ? version.slice(version.indexOf(":") + 1) : version;
  return withoutEpoch.split(/[-+~]/)[0] ?? "";
}

export function compareUpstream(a: string, b: string): number {
  const pa = upstreamVersion(a).split(".").map((part) => parseInt(part, 10) || 0);
  const pb = upstreamVersion(b).split(".").map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export type RangeFit = "within" | "below" | "above" | "unknown";

export function rangeFit(installed: string | null, range: CloudPanelRange = CLOUDPANEL_RANGE): RangeFit {
  if (!installed || !UPSTREAM_RE.test(upstreamVersion(installed))) return "unknown";
  if (compareUpstream(installed, range.min) < 0) return "below";
  if (compareUpstream(installed, range.max) > 0) return "above";
  return "within";
}

/** A range from a release asset; null for anything that is not one. */
export function parseRange(text: string): CloudPanelRange | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (typeof value !== "object" || value === null) return null;
  const { min, max, previous } = value as { min?: unknown; max?: unknown; previous?: unknown };
  if (typeof min !== "string" || typeof max !== "string" || !UPSTREAM_RE.test(min) || !UPSTREAM_RE.test(max)) return null;
  if (compareUpstream(min, max) > 0) return null;
  // Only an offer, so an entry that cannot be read is left out.
  const older = (Array.isArray(previous) ? previous : []).filter((entry: Partial<PreviousRelease> | null): entry is PreviousRelease =>
    typeof entry?.release === "string" && VERSION_TAG_RE.test(`v${entry.release}`) && typeof entry.min === "string" && UPSTREAM_RE.test(entry.min));
  return { min, max, ...(older.length ? { previous: older.map((entry) => ({ release: entry.release, min: entry.min })) } : {}) };
}

/**
 * Why `release` cannot go on this CloudPanel, and what to do instead, or null.
 * `current` is the clp-addons version it would replace; null on a new server.
 */
export function panelRefusal(release: string, range: CloudPanelRange, panel: string | null, current: string | null): string | null {
  if (rangeFit(panel, range) !== "below") return null;
  const installed = upstreamVersion(panel!);
  const fits = (range.previous ?? []).filter((entry) => compareUpstream(entry.min, installed) <= 0)
    .sort((a, b) => compareSemver(b.release, a.release))[0]?.release;
  const why = `clp-addons ${release} needs CloudPanel ${range.min} or newer, and this server runs ${installed}. Update CloudPanel with clp-update, then try again`;
  if (!fits || (current !== null && compareSemver(fits, current) <= 0)) return why;
  return current === null
    ? `${why}, or install the last release for CloudPanel ${installed}: curl -fsSL https://clp.7he.dev/install.sh | bash -s -- --version=v${fits}`
    : `${why}, or run clp-addons update --version=v${fits} for the last release that supports CloudPanel ${installed}`;
}

export function describeRange(range: CloudPanelRange = CLOUDPANEL_RANGE): string {
  return range.min === range.max ? range.min : `${range.min} to ${range.max}`;
}

export type PackageQuery = (args: string[]) => string;

const dpkgQuery: PackageQuery = (args) => run("dpkg-query", args, { timeoutMs: 10_000 });

/**
 * dpkg's abbreviated status is the wanted state, the current state and an
 * error flag. Only the current state matters: `i` with no error is fully
 * installed, whether the package is wanted (`ii`) or held (`hi`).
 */
const SETTLED_STATUS = /^\Si $/;

/** Unpacked, half-installed, half-configured, awaiting or holding triggers, or flagged for reinstall. */
const BUSY_STATUS = /^\S[HUFWt]|^\S\SR/;

/**
 * The installed version of a package, or null when dpkg cannot say or is
 * part-way through changing it: during an upgrade the package's files are
 * still being replaced, and nothing read then is what the upgrade leaves.
 */
export function packageVersion(pkg: string, query: PackageQuery = dpkgQuery): string | null {
  try {
    const [version, status] = query(["-W", "-f=${Version}\t${db:Status-Abbrev}", pkg]).split("\t");
    return version?.trim() && SETTLED_STATUS.test(status ?? "") ? version.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The MD5 dpkg records for one of a package's conffiles, as the package ships
 * it; null when the file is not one of its conffiles or dpkg cannot say.
 */
export function conffileMd5(pkg: string, path: string, query: PackageQuery = dpkgQuery): string | null {
  try {
    for (const line of query(["-W", "-f=${Conffiles}\n", pkg]).split("\n")) {
      const [file, md5] = line.trim().split(/\s+/);
      if (file === path && md5 && /^[0-9a-f]{32}$/.test(md5)) return md5;
    }
  } catch { /* not installed, or no dpkg */ }
  return null;
}

/** The installed CloudPanel package's version, as `packageVersion` gives it. */
export function panelVersion(query?: PackageQuery): string | null {
  return packageVersion("cloudpanel", query);
}

/** CloudPanel's version, or why there is none, from one dpkg query. */
export type PanelReading = { version: string; gap: null } | { version: null; gap: string };

/**
 * dpkg reports a package it is still changing the same way as one an
 * interrupted run left half-configured, so neither is called an update in
 * progress.
 */
export function readPanelVersion(query: PackageQuery = dpkgQuery): PanelReading {
  let output: string;
  try {
    output = query(["-W", "-f=${Version}\t${db:Status-Abbrev}", "cloudpanel"]);
  } catch (error) {
    // dpkg-query exits 1 for a package it has no record of; anything else, a
    // timeout included, leaves the package's state unknown.
    const absent = (error as { status?: unknown } | null)?.status === 1;
    return { version: null, gap: absent ? "dpkg does not list it as installed" : "dpkg-query did not answer" };
  }
  const [version = "", status = ""] = output.split("\t");
  if (version.trim() && SETTLED_STATUS.test(status)) return { version: version.trim(), gap: null };
  return { version: null, gap: BUSY_STATUS.test(status) ? "dpkg has not finished installing it" : "dpkg does not list it as installed" };
}

/** What to say when `rangeFit` cannot place the reading: no version, or one it cannot compare. */
export function unplacedPanelVersion(reading: PanelReading): string {
  return reading.version === null
    ? `could not read the CloudPanel version (${reading.gap})`
    : `could not compare CloudPanel version ${reading.version}`;
}

/**
 * dpkg lists the package but is part-way through changing it: unpacked,
 * half-installed or half-configured, awaiting or holding triggers, or flagged
 * for reinstall. Not listed, removed or purged is not busy.
 */
export function packageBusy(pkg: string, query: PackageQuery = dpkgQuery): boolean {
  try {
    return BUSY_STATUS.test(query(["-W", "-f=${db:Status-Abbrev}", pkg]));
  } catch {
    return false;
  }
}

/** Whether dpkg's own file list, which `dpkg-query -S` searches, gives `path` to this package. A diverted path is left to dpkg. */
function packageLists(pkg: string, path: string, dpkgDir: string): boolean {
  const has = (file: string) => readFileSync(`${dpkgDir}/${file}`, "utf8").split("\n").includes(path);
  try {
    return has(`info/${pkg}.list`) && !has("diversions");
  } catch {
    return false;
  }
}

/**
 * The package that installed `path`, such as `nginx-common` for
 * /etc/nginx/global_settings. `likely` is looked at first, since
 * `dpkg-query -S` reads the file list of every installed package.
 */
export function owningPackage(path: string, likely?: string, query: PackageQuery = dpkgQuery, dpkgDir = "/var/lib/dpkg"): string | null {
  if (likely && packageLists(likely, path, dpkgDir)) return likely;
  try {
    const line = query(["-S", path]).split("\n").find((entry) => entry.endsWith(`: ${path}`));
    return line?.slice(0, -`: ${path}`.length).split(",")[0]?.trim() || null;
  } catch {
    return null;
  }
}
