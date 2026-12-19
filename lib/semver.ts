const DIGITS_RE = /^\d+$/;

function precedence(value: string): { core: number[]; pre: string[] } {
  const version = value.replace(/^v/, "").split("+")[0] ?? "";
  const hyphen = version.indexOf("-");
  const core = (hyphen < 0 ? version : version.slice(0, hyphen)).split(".").map((n) => parseInt(n, 10) || 0);
  return { core, pre: hyphen < 0 ? [] : version.slice(hyphen + 1).split(".") };
}

/**
 * Packs a clean release version (`v?major.minor.patch(+build)?`, no prerelease
 * `-`, each component <= 131071) into a single exact 51-bit safe integer so
 * comparing two release versions needs zero allocations or regexes.
 */
function parseCleanCore(value: string): number | null {
  const len = value.length;
  let i = len > 0 && value.charCodeAt(0) === 118 ? 1 : 0; // leading 'v'
  let major = 0;
  let minor = 0;
  let patch = 0;
  let part = 0;
  let digits = 0;
  while (i < len) {
    const ch = value.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      const digit = ch - 48;
      if (part === 0) major = major * 10 + digit;
      else if (part === 1) minor = minor * 10 + digit;
      else if (part === 2) patch = patch * 10 + digit;
      digits++;
    } else if (ch === 46) { // '.'
      if (digits === 0) return null;
      part++;
      digits = 0;
    } else if (ch === 43) { // '+'
      break;
    } else {
      return null;
    }
    i++;
  }
  if (digits === 0 || major > 0x1ffff || minor > 0x1ffff || patch > 0x1ffff) return null;
  return (major * 0x400000000) + (minor * 0x20000) + patch;
}

/** Pre-releases sort in semver's order: 2.0.0-rc.1 < 2.0.0-rc.2 < 2.0.0. */
export function compareSemver(a: string, b: string): number {
  if (a === b) return 0;
  const ca = parseCleanCore(a);
  if (ca !== null) {
    const cb = parseCleanCore(b);
    if (cb !== null) return ca - cb;
  }
  const pa = precedence(a);
  const pb = precedence(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (!pa.pre.length || !pb.pre.length) return pb.pre.length - pa.pre.length;
  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNum = DIGITS_RE.test(x);
    const yNum = DIGITS_RE.test(y);
    if (xNum && yNum) return Number(x) - Number(y);
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export const VERSION_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** A box running a pre-release follows pre-releases; one on a release sees releases only. */
export function isPrerelease(version: string): boolean {
  const hyphen = version.indexOf("-");
  if (hyphen < 0) return false;
  const plus = version.indexOf("+");
  return plus < 0 || hyphen < plus;
}

/** The newest published release by version, pre-releases included; GitHub's "latest" never is one. */
export function newestRelease<T extends { tag_name: string; draft: boolean }>(releases: T[]): T | undefined {
  return releases
    .filter((release) => !release.draft && VERSION_TAG_RE.test(release.tag_name))
    .sort((a, b) => compareSemver(b.tag_name, a.tag_name))[0];
}
