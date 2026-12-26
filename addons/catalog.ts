import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { TEMPLATES_DIR, addonConfigFile, addonStateDir } from "../lib/paths";
import type { AddonDefinition, AddonHandler, AddonNews, AddonSpec } from "../lib/addon-definition";
import { compareSemver } from "../lib/semver";
import { FIREWALL_ADDON } from "./firewall/addon";
import { DNS_ADDON } from "./dns/addon";
import { REDIRECTS_ADDON } from "./redirects/addon";
import { GIT_ADDON } from "./git/addon";
import { INSTATIC_ADDON } from "./instatic/addon";
import { MAINTENANCE_ADDON } from "./maintenance/addon";
import { PANEL_TWEAKS_ADDON } from "./panel-tweaks/addon";
import { SYSTEM_TWEAKS_ADDON } from "./system-tweaks/addon";
import { WP_TOOLS_ADDON } from "./wp-tools/addon";
import { RESOURCE_LIMITS_ADDON } from "./resource-limits/addon";
import { STAGER_ADDON } from "./stager/addon";
import { SMTP_ADDON } from "./smtp/addon";
import { TERMINAL_ADDON } from "./terminal/addon";
import { SECURITY_KEYS_ADDON } from "./security-keys/addon";

/**
 * Order is the order addons are listed and installed, and the order their
 * new-site work runs in: core server and security addons first, with Redirects
 * before DNS, so a site that replaces a redirect gets its DNS at once, and DNS
 * before SMTP Relay. Keep it deliberate.
 */
function specOf(definition: AddonDefinition): AddonSpec {
  return {
    ...definition,
    configFile: addonConfigFile(definition.name),
    stateDir: addonStateDir(definition.name),
  };
}

export const ADDONS: Record<string, AddonSpec> = {
  "system-tweaks": specOf(SYSTEM_TWEAKS_ADDON),
  firewall: specOf(FIREWALL_ADDON),
  redirects: specOf(REDIRECTS_ADDON),
  dns: specOf(DNS_ADDON),
  "security-keys": specOf(SECURITY_KEYS_ADDON),
  "panel-tweaks": specOf(PANEL_TWEAKS_ADDON),
  "resource-limits": specOf(RESOURCE_LIMITS_ADDON),
  smtp: specOf(SMTP_ADDON),
  "wp-tools": specOf(WP_TOOLS_ADDON),
  stager: specOf(STAGER_ADDON),
  maintenance: specOf(MAINTENANCE_ADDON),
  git: specOf(GIT_ADDON),
  instatic: specOf(INSTATIC_ADDON),
  terminal: specOf(TERMINAL_ADDON),
};

const ADDON_SPECS: AddonSpec[] = Object.values(ADDONS);

export const ADDON_NAMES: string[] = Object.keys(ADDONS);

/** A list of addons from a request: known names, each once, at least one. */
export function addonList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length) return null;
  return value.every((name): name is string => typeof name === "string" && ADDON_NAMES.includes(name)) ? value : null;
}

export function addonEnabled(spec: AddonSpec): boolean {
  return existsSync(spec.configFile);
}

export function enabledAddons(): AddonSpec[] {
  return ADDON_SPECS.filter(addonEnabled);
}

/** The stable release `version` belongs to: 2.5.0-rc.3 is on the 2.5.0 line. */
export function releaseLine(version: string): string {
  return version.replace(/^v/, "").split(/[-+]/)[0]!;
}

function changeKey(name: string, change: { in: string; note: string }): string {
  return `${name}@${change.in}#${createHash("sha256").update(change.note).digest("hex").slice(0, 8)}`;
}

function pendingChanges(spec: AddonSpec, version: string, since: string): { key: string; in: string; note: string }[] {
  const line = releaseLine(version);
  return (spec.changed ?? [])
    .filter((change) => compareSemver(change.in, since) > 0 && compareSemver(change.in, line) <= 0)
    .map((change) => ({ ...change, key: changeKey(spec.name, change) }));
}

function addedPending(spec: AddonSpec, version: string, since: string): boolean {
  return spec.added !== undefined && compareSemver(spec.added, since) > 0 && compareSemver(spec.added, releaseLine(version)) <= 0;
}

/** Whether `version` is on the minor release the addon came in, as 2.5.3 is for one added in 2.5.0. */
export function addedInThisMinor(name: string, version: string): boolean {
  const minor = (release: string) => releaseLine(release).split(".").slice(0, 2).join(".");
  const added = ADDONS[name]?.added;
  return added !== undefined && minor(added) === minor(version);
}

/** Notices count from the release after `since` through the stable line `version` is on, so every rc of a release shows its notes. */
export function addonNoticeKeys(name: string, version: string, since: string): string[] {
  const spec = ADDONS[name];
  if (!spec) return [];
  return [
    ...(addedPending(spec, version, since) ? [`${name}@${spec.added}`] : []),
    ...pendingChanges(spec, version, since).map((change) => change.key),
  ];
}

export function addonNews(name: string, version: string, since: string, seen: readonly string[] = []): AddonNews | null {
  const spec = ADDONS[name];
  const keys = addonNoticeKeys(name, version, since);
  if (!spec || !keys.some((key) => !seen.includes(key))) return null;
  const unread = pendingChanges(spec, version, since)
    .filter((change) => !seen.includes(change.key))
    .sort((a, b) => compareSemver(b.in, a.in));
  if (addedPending(spec, version, since) && !seen.includes(`${name}@${spec.added}`)) return { kind: "new", keys, notes: unread.map((change) => change.note) };
  return { kind: "changed", keys: unread.map((change) => change.key), notes: unread.map((change) => change.note) };
}

export interface ReleaseChanges { release: string; addons: { name: string; isNew: boolean; notes: string[] }[] }

/** Every notice of the newest release up to `version` that has one, whoever has read it; null when none has. */
export function releaseChanges(version: string): ReleaseChanges | null {
  const line = releaseLine(version);
  const release = ADDON_SPECS
    .flatMap((spec) => [...(spec.added ? [spec.added] : []), ...(spec.changed ?? []).map((change) => change.in)])
    .filter((found) => compareSemver(found, line) <= 0)
    .sort(compareSemver)
    .at(-1);
  if (!release) return null;
  const addons = ADDON_SPECS.flatMap((spec) => {
    const isNew = spec.added === release;
    const notes = (spec.changed ?? []).filter((change) => change.in === release).map((change) => change.note);
    return isNew || notes.length ? [{ name: spec.name, isNew, notes }] : [];
  });
  return { release, addons };
}

export function phpGuardOptedOut(): boolean {
  return enabledAddons().some((spec) => spec.phpGuardOff?.() ?? false);
}

export function addonHandler(name: string): AddonHandler | undefined {
  return ADDONS[name]?.handler;
}

export function templateWatchPaths(): string[] {
  const paths = new Set<string>();
  for (const spec of ADDON_SPECS) {
    for (const target of spec.targets) paths.add(`${TEMPLATES_DIR}/${target.template}`);
  }
  return [...paths].sort();
}
