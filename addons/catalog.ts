// Compiled-in addon registry shared by CLI, manager, and tests: declares addon
// order, derives config/state paths, checks enablement and arch support, and
// evaluates New/Changed notices.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { TEMPLATES_DIR, addonConfigFile, addonStateDir } from "../lib/paths";
import { addonSupportsArch, type AddonDefinition, type AddonHandler, type AddonNews, type AddonSpec } from "../lib/addon-definition";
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
const DEFINITIONS: AddonDefinition[] = [
  SYSTEM_TWEAKS_ADDON,
  FIREWALL_ADDON,
  REDIRECTS_ADDON,
  DNS_ADDON,
  SECURITY_KEYS_ADDON,
  PANEL_TWEAKS_ADDON,
  RESOURCE_LIMITS_ADDON,
  SMTP_ADDON,
  WP_TOOLS_ADDON,
  STAGER_ADDON,
  MAINTENANCE_ADDON,
  GIT_ADDON,
  INSTATIC_ADDON,
  TERMINAL_ADDON,
];

function specOf(definition: AddonDefinition): AddonSpec {
  return {
    ...definition,
    configFile: addonConfigFile(definition.name),
    stateDir: addonStateDir(definition.name),
  };
}

export const ADDONS: Record<string, AddonSpec> = Object.fromEntries(
  DEFINITIONS.map((definition) => [definition.name, specOf(definition)]),
);

export const ADDON_NAMES: string[] = DEFINITIONS.map((definition) => definition.name);

export function addonEnabled(spec: AddonSpec): boolean {
  return existsSync(spec.configFile);
}

/** What can be offered on `arch`: those it supports, and any already enabled, which can still be disabled. */
export function offeredAddonNames(arch: string = process.arch, specs: AddonSpec[] = ADDON_NAMES.map((name) => ADDONS[name]!)): string[] {
  return specs.filter((spec) => addonSupportsArch(spec, arch) || addonEnabled(spec)).map((spec) => spec.name);
}

export function enabledAddons(): AddonSpec[] {
  return Object.values(ADDONS).filter(addonEnabled);
}

/** The stable release `version` belongs to: 2.2.0-rc.3 is on the 2.2.0 line. */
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
  if (addedPending(spec, version, since) && !seen.includes(`${name}@${spec.added}`)) return { kind: "new", keys, notes: [] };
  const unread = pendingChanges(spec, version, since)
    .filter((change) => !seen.includes(change.key))
    .sort((a, b) => compareSemver(b.in, a.in));
  return { kind: "changed", keys: unread.map((change) => change.key), notes: unread.map((change) => change.note) };
}

export function phpGuardOptedOut(): boolean {
  return enabledAddons().some((spec) => spec.phpGuardOff?.() ?? false);
}

export function addonHandler(name: string): AddonHandler | undefined {
  return ADDONS[name]?.handler;
}

export function templateWatchPaths(): string[] {
  const paths = new Set<string>();
  for (const spec of Object.values(ADDONS)) {
    for (const target of spec.targets) paths.add(`${TEMPLATES_DIR}/${target.template}`);
  }
  return [...paths].sort();
}
