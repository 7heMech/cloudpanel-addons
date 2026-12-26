/** Moves System Tweaks' firewall protocols to Firewall, after `cloudflare-ips` was renamed `firewall`. */
import { errorMessage } from "../../lib/errors";
import { addonConfigFile, addonStateDir, CLOUDFLARE_STATE_DIR } from "../../lib/paths";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../lib/atomic-write";
import {
  edgeDefaultsDigest, hasActiveEdgeDefaults, MAX_SKIP_IPS, SSL_LABELS, SSL_MODES, type EdgeDefaults, type SslMode,
} from "../../lib/cloudflare/edge";
import { readCloudflareConnections } from "../../lib/cloudflare/store";
import { withFileLockSync } from "../../lib/file-lock";
import { createFileRollback, parseJsonObject, restoreFile, snapshotFile, type SavedFile } from "../../lib/migration";
import { log } from "../../lib/log";
import { readState } from "../../lib/root-state";
import { ROOT_LOCKS_FILE, ROOT_LOCKS_LOCK, UntrustedLockFile, lockedAddons, writeLockedAddons } from "../../lib/root-locks";
import { DEFAULT_CLOUDFLARE_ACTION_PATHS } from "./action";
import { parseCidr } from "./cloud-firewall";
import { DEFAULT_EDGE_PATHS, serverDomains, type ServerDomains } from "./edge";
import { DEFAULT_FIREWALL_PATHS } from "./protocols";
import { DEFAULT_VISITOR_IP_PATHS, MAPS_MARKER } from "./visitor-ip";

export const LEGACY_PROTOCOLS_FILE = `${addonStateDir("system-tweaks")}/firewall.json`;
export const LEGACY_SYSTEM_TWEAKS_SETTINGS = `${addonStateDir("system-tweaks")}/settings.json`;

/** Disables a stale `autoEnableNewSites: true` left while Firewall was off before enabling Firewall. */
function enableFirewallWithoutAutoSites(
  policyPath: string,
  configPath: string,
  keep: (path: string) => void,
  enable: () => void,
  expectedUid: number,
  warning: string,
): void {
  const policy = snapshotFile(policyPath, expectedUid);
  // A policy that does not parse is the Firewall page's to report; the move goes ahead.
  const parsed = parseJsonObject(policy?.text);
  if (parsed?.autoEnableNewSites === true) {
    keep(policyPath);
    restoreFile({ ...policy!, text: `${JSON.stringify({ ...parsed, autoEnableNewSites: false }, null, 2)}\n` });
    log.warn(warning);
  }
  keep(configPath);
  enable();
}

/**
 * Returns an undo kept in memory only, or null when there was nothing to move.
 * Firewall is enabled where System Tweaks was applying a protocol, so those
 * rules keep their UDP. Enabling it then must not start Cloudflare-only on new
 * sites from a policy left behind while Cloudflare IP Access was disabled.
 * Choices System Tweaks had withdrawn arrive with the Protocol switch off, so
 * enabling Firewall does not bring them back.
 */
export function migrateFirewallProtocols(enable: () => void): (() => void) | null {
  let source: SavedFile | null;
  try {
    source = snapshotFile(LEGACY_PROTOCOLS_FILE);
  } catch (error) {
    log.warn(`System Tweaks' firewall protocols were not moved to Firewall: ${errorMessage(error)}`);
    return null;
  }
  if (!source) return null;
  const stored = parseJsonObject(source.text);
  const held = (value: unknown) => value !== null && typeof value === "object" && Object.keys(value).length > 0;
  const chosen = stored?.version === 2 && (held(stored.protocols) || held(stored.managed));
  const applied = chosen && existsSync(addonConfigFile("system-tweaks")) && stored?.withdrawn !== true;

  const target = DEFAULT_FIREWALL_PATHS.stateFile;
  const configPath = addonConfigFile("firewall");
  const { keep, undo } = createFileRollback(process.getuid?.() ?? 0, addonStateDir("firewall"));
  // The source goes last, so a migration cut short runs again in full.
  const text = applied ? source.text : `${JSON.stringify({ ...stored, withdrawn: true, off: true }, null, 2)}\n`;
  try {
    const existing = snapshotFile(target);
    if (!existing && applied && !existsSync(configPath)) {
      enableFirewallWithoutAutoSites(
        DEFAULT_CLOUDFLARE_ACTION_PATHS.policyFile,
        configPath,
        keep,
        enable,
        process.getuid?.() ?? 0,
        "Firewall's Enable on new sites was switched off: it was saved while Cloudflare IP Access was disabled",
      );
    }
    if (existing) {
      if (existing.text !== text) {
        log.warn(`System Tweaks' firewall protocols were dropped, not moved: Firewall keeps its own in ${target}`);
      }
    } else if (stored === null) {
      log.warn(`System Tweaks' firewall protocols file did not parse and was removed; System Tweaks was ignoring it`);
    } else if (chosen) {
      keep(target);
      restoreFile({ ...source, path: target, text });
    }
    keep(source.path);
    rmSync(source.path);
    return undo;
  } catch (error) {
    undo();
    log.warn(`System Tweaks' firewall protocols were not moved to Firewall: ${errorMessage(error)}`);
    return null;
  }
}

export interface VisitorIpMigrationPaths {
  systemTweaksSettings: string;
  systemTweaksConfig: string;
  firewallConfig: string;
  firewallPolicy: string;
  firewallStateDir: string;
  visitorIpState: string;
  /** The Nginx map visitor IPs are applied with. */
  visitorIpMaps: string;
  /** Root's addon locks file, so a System Tweaks lock carries to Firewall. */
  locksFile: string;
  locksLock: string;
  rootUid: number;
  /** Whether Firewall was already enabled before earlier migrations in this pass created firewall.conf. */
  firewallWasEnabled?: boolean;
}

const DEFAULT_VISITOR_IP_MIGRATION_PATHS: VisitorIpMigrationPaths = {
  systemTweaksSettings: LEGACY_SYSTEM_TWEAKS_SETTINGS,
  systemTweaksConfig: addonConfigFile("system-tweaks"),
  firewallConfig: addonConfigFile("firewall"),
  firewallPolicy: DEFAULT_CLOUDFLARE_ACTION_PATHS.policyFile,
  firewallStateDir: addonStateDir("firewall"),
  visitorIpState: DEFAULT_VISITOR_IP_PATHS.stateFile,
  visitorIpMaps: DEFAULT_VISITOR_IP_PATHS.maps,
  locksFile: ROOT_LOCKS_FILE,
  locksLock: ROOT_LOCKS_LOCK,
  rootUid: process.getuid?.() ?? 0,
};

/**
 * System Tweaks applied visitor IPs by default and saved the setting only once
 * an operator changed one. Its map still on disk while Firewall has no choice
 * of its own is that default left behind, whether Firewall was already enabled
 * or not, so state and root's lock still carry over once.
 */
function appliedByDefault(p: VisitorIpMigrationPaths): boolean {
  if (!existsSync(p.systemTweaksConfig) || existsSync(p.visitorIpState)) return false;
  try {
    if (!lstatSync(p.visitorIpMaps).isFile()) return false;
    return readFileSync(p.visitorIpMaps, "utf8").startsWith(`${MAPS_MARKER}\n`);
  } catch {
    return false;
  }
}

/** Whether `migrateVisitorIp` has anything to move. */
export function visitorIpMigrationPending(paths: Partial<VisitorIpMigrationPaths> = {}): boolean {
  const p = { ...DEFAULT_VISITOR_IP_MIGRATION_PATHS, ...paths };
  try {
    const stored = parseJsonObject(readFileSync(p.systemTweaksSettings, "utf8"));
    if (stored && Object.hasOwn(stored, "cloudflareVisitorIp")) return true;
  } catch { /* no saved settings */ }
  return appliedByDefault(p);
}

/**
 * Moves System Tweaks' `cloudflareVisitorIp` setting to Firewall, or its
 * unsaved default where System Tweaks applied it. When System Tweaks was
 * enabled with visitor IPs on and Firewall was disabled, enables Firewall with
 * `autoEnableNewSites: false` so sites behind Cloudflare keep seeing real
 * visitor IPs without turning on Cloudflare-only site rules. Returns an
 * in-memory rollback closure, or null when there was nothing to move.
 */
export function migrateVisitorIp(
  enable: () => void,
  paths: Partial<VisitorIpMigrationPaths> = {},
): (() => void) | null {
  const p = { ...DEFAULT_VISITOR_IP_MIGRATION_PATHS, ...paths };
  let source: SavedFile | null;
  try {
    source = snapshotFile(p.systemTweaksSettings, p.rootUid);
  } catch (error) {
    log.warn(`System Tweaks' Cloudflare visitor IPs setting was not moved to Firewall: ${errorMessage(error)}`);
    return null;
  }
  const stored = parseJsonObject(source?.text);
  const saved = stored !== null && Object.hasOwn(stored, "cloudflareVisitorIp");
  if (!saved && !appliedByDefault(p)) return null;
  const systemTweaksOn = existsSync(p.systemTweaksConfig);
  // Disabling System Tweaks took the visitor IPs out of Nginx but kept the saved switch.
  const enabled = systemTweaksOn && (!saved || stored.cloudflareVisitorIp !== false);
  const rollback = createFileRollback(p.rootUid, p.firewallStateDir);
  let carriedLock = false;
  const undo = () => {
    if (carriedLock) {
      try {
        withFileLockSync(p.locksLock, 15, "another lock or unlock is still running", () => {
          const current = lockedAddons(p.locksFile, p.rootUid);
          if (current.includes("firewall")) {
            writeLockedAddons(current.filter((name) => name !== "firewall"), p.locksFile, p.rootUid);
          }
        });
      } catch (lockError) {
        log.warn(`Firewall lock could not be put back: ${errorMessage(lockError)}`);
      }
      carriedLock = false;
    }
    rollback.undo();
  };
  try {
    const existing = snapshotFile(p.visitorIpState, p.rootUid);
    // Root's System Tweaks lock used to protect set-visitor-ip. Firewall's only
    // lockable verb is set-visitor-ip, so carrying the lock to Firewall keeps
    // visitor IPs protected without freezing any other Firewall switch.
    if (systemTweaksOn && existsSync(p.locksFile)) {
      try {
        withFileLockSync(p.locksLock, 15, "another lock or unlock is still running", () => {
          const current = lockedAddons(p.locksFile, p.rootUid);
          if (current.includes("system-tweaks") && !current.includes("firewall")) {
            writeLockedAddons([...current, "firewall"], p.locksFile, p.rootUid);
            carriedLock = true;
          }
        });
      } catch (lockError) {
        // A damaged lock file already fails closed for every lockable addon, including Firewall.
        if (!(lockError instanceof UntrustedLockFile)) throw lockError;
      }
    }
    if (!existing && enabled && !existsSync(p.firewallConfig) && p.firewallWasEnabled !== true) {
      enableFirewallWithoutAutoSites(
        p.firewallPolicy,
        p.firewallConfig,
        rollback.keep,
        enable,
        p.rootUid,
        "Firewall's Enable on new sites was switched off: it was saved while Firewall was disabled",
      );
    }
    // The state, then the source, go last: until then a migration cut short runs again in full.
    if (!existing) {
      rollback.keep(p.visitorIpState);
      writeFileAtomic(p.visitorIpState, `${JSON.stringify({ version: 1, enabled }, null, 2)}\n`, { mode: 0o600, createParent: true });
    }
    if (saved && source) {
      const { cloudflareVisitorIp: _dropped, ...rest } = stored;
      rollback.keep(source.path);
      restoreFile({ ...source, text: `${JSON.stringify(rest, null, 2)}\n` });
    }
    return undo;
  } catch (error) {
    undo();
    log.warn(`System Tweaks' Cloudflare visitor IPs setting was not moved to Firewall: ${errorMessage(error)}`);
    return null;
  }
}

export interface CloudflareEdgeMigrationPaths {
  dnsPolicy: string;
  dnsConfig: string;
  cloudflareStateDir: string;
  firewallConfig: string;
  firewallPolicy: string;
  firewallStateDir: string;
  edgeConfig: string;
  visitorIpState: string;
  /** The domains Firewall will keep the zones of. */
  domains: () => ServerDomains;
  rootUid: number;
  /** Whether Firewall was already enabled before earlier migrations in this pass created firewall.conf. */
  firewallWasEnabled?: boolean;
}

const DEFAULT_EDGE_MIGRATION_PATHS: CloudflareEdgeMigrationPaths = {
  dnsPolicy: join(addonStateDir("dns"), "policy.json"),
  dnsConfig: addonConfigFile("dns"),
  cloudflareStateDir: CLOUDFLARE_STATE_DIR,
  firewallConfig: addonConfigFile("firewall"),
  firewallPolicy: DEFAULT_CLOUDFLARE_ACTION_PATHS.policyFile,
  firewallStateDir: addonStateDir("firewall"),
  edgeConfig: join(DEFAULT_EDGE_PATHS.stateDir, "cloudflare-edge.json"),
  visitorIpState: DEFAULT_VISITOR_IP_PATHS.stateFile,
  domains: serverDomains,
  rootUid: process.getuid?.() ?? 0,
};

function legacyProfilesWithZone(policy: Record<string, unknown> | null): Record<string, unknown>[] {
  if (!policy || !Array.isArray(policy.profiles)) return [];
  return policy.profiles.filter((entry): entry is Record<string, unknown> =>
    Boolean(entry) && typeof entry === "object" && !Array.isArray(entry) && Object.hasOwn(entry, "zone"));
}

/** This server's domains whose zones DNS did not write at its last check, by its own status file. Null when CloudPanel lists no site or cannot be read. */
function notKeptByDns(policy: Record<string, unknown>, p: CloudflareEdgeMigrationPaths): string[] | null {
  try {
    const { sites, others } = p.domains();
    if (!sites.length) return null;
    const redirects = (Array.isArray(policy.redirects) ? policy.redirects : []).map((entry) => String(entry?.source));
    const status = readState<{ plans?: Record<string, { profileId?: unknown; mode?: unknown; zone?: unknown; held?: unknown; problems?: unknown[] } | null> }>(
      join(dirname(p.dnsPolicy), "status.json"), p.rootUid, () => ({}));
    return [...new Set([...sites, ...others, ...redirects])].filter((domain) => {
      const plan = status.plans?.[domain];
      return !(plan?.profileId && plan.mode === "enforce" && plan.zone && !plan.held && plan.problems?.length === 0);
    });
  } catch {
    return null;
  }
}

/** Which connection and zone an administrator chose where two hold the same name. */
function chosenZones(policy: Record<string, unknown>): Record<string, unknown> {
  const choices = policy.zoneChoices;
  return choices && typeof choices === "object" && !Array.isArray(choices) ? choices as Record<string, unknown> : {};
}

/** Whether `migrateCloudflareEdgeFromDns` has legacy profile zone options to move. */
export function cloudflareEdgeMigrationPending(paths: Partial<CloudflareEdgeMigrationPaths> = {}): boolean {
  const p = { ...DEFAULT_EDGE_MIGRATION_PATHS, ...paths };
  try {
    const raw = parseJsonObject(readFileSync(p.dnsPolicy, "utf8"));
    return legacyProfilesWithZone(raw).length > 0;
  } catch {
    return false;
  }
}

/**
 * Moves Cloudflare whole-zone options (`ssl`, `alwaysHttps`, `acmeFullSsl`,
 * `webmailFullSsl`, `skipFirewallIps`) out of DNS's `policy.json` profiles
 * into Firewall's `/var/lib/clp-addons/firewall/cloudflare-edge.json`, keeping
 * live zones intact.
 *
 * - Prefers profiles assigned to sites/redirects (or the default profile),
 *   falling back to all profiles when none are assigned.
 * - If relevant profiles disagree on SSL/TLS mode or Always Use HTTPS, leaves
 *   the disagreeing setting unset (`null`) and says so in
 *   the migration note. Different WAF skip lists keep their union, with a note.
 * - Approved where DNS was on and Automatic with one set of options. The
 *   domains DNS did not write for are noted, and a zone with only those asks first.
 *   Otherwise an administrator approves them.
 * - Where DNS was applying them and Firewall was disabled, enables Firewall so
 *   the note is seen, with `autoEnableNewSites: false` and visitor IPs off
 *   (unless already configured) so upgrading changes no Nginx files.
 */
export function migrateCloudflareEdgeFromDns(
  enable: () => void,
  paths: Partial<CloudflareEdgeMigrationPaths> = {},
): (() => void) | null {
  const p = { ...DEFAULT_EDGE_MIGRATION_PATHS, ...paths };
  let source: SavedFile | null;
  try {
    source = snapshotFile(p.dnsPolicy, p.rootUid);
  } catch (error) {
    throw new Error(`DNS's Cloudflare edge options were not moved to Firewall: ${errorMessage(error)}`);
  }
  if (!source) return null;
  const parsed = parseJsonObject(source.text);
  const profilesWithZone = legacyProfilesWithZone(parsed);
  if (!parsed || !profilesWithZone.length) return null;

  const allProfiles = (parsed.profiles as unknown[]).filter((entry): entry is Record<string, unknown> =>
    Boolean(entry) && typeof entry === "object" && !Array.isArray(entry));

  const activeIds = new Set<string>();
  if (parsed.assignments && typeof parsed.assignments === "object" && !Array.isArray(parsed.assignments)) {
    for (const entry of Object.values(parsed.assignments as Record<string, unknown>)) {
      if (typeof entry === "string" && entry) {
        activeIds.add(entry);
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const { http, mail } = entry as { http?: unknown; mail?: unknown };
        if (typeof http === "string" && http) activeIds.add(http);
        if (typeof mail === "string" && mail) activeIds.add(mail);
      }
    }
  }
  if (Array.isArray(parsed.redirects)) {
    for (const entry of parsed.redirects) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const { profileId } = entry as { profileId?: unknown };
      if (typeof profileId === "string" && profileId) activeIds.add(profileId);
    }
  }
  for (const key of ["defaultProfileId", "defaultHttpProfileId", "defaultMailProfileId"] as const) {
    const value = parsed[key];
    if (typeof value === "string" && value) activeIds.add(value);
  }

  const relevant = activeIds.size > 0
    ? allProfiles.filter((profile) => typeof profile.id === "string" && activeIds.has(profile.id))
    : allProfiles;
  const chosen = relevant.length > 0 ? relevant : allProfiles;
  // On v2, only DNS's save over a v1 file writes `zone`, and only from the v1 profiles
  // in use, so every profile still carrying one counts, including a redirect's HTTP
  // half that v2 no longer references; zone-less profiles are newer and do not.
  const withZone = parsed.version === 2 ? allProfiles.filter((profile) => Object.hasOwn(profile, "zone")) : [];
  const effective = withZone.length > 0 ? withZone : chosen;

  // DNS's v1-to-v2 save stores a list where legacy profiles with different zone blocks folded into one profile.
  const asZone = (zone: unknown): Record<string, unknown> =>
    zone && typeof zone === "object" && !Array.isArray(zone) ? zone as Record<string, unknown> : {};
  const zoneObjects = effective.flatMap((profile) =>
    Array.isArray(profile.zone) && profile.zone.length ? profile.zone.map(asZone) : [asZone(profile.zone)]);

  const sslValues = [...new Set(zoneObjects.map((zone) => SSL_MODES.find((mode) => mode === zone.ssl) ?? null))];
  const httpsValues = [...new Set(zoneObjects.map((zone) => typeof zone.alwaysHttps === "boolean" ? zone.alwaysHttps : null))];

  const notes: string[] = [];
  let ssl: SslMode | null = null;
  if (sslValues.length === 1) ssl = sslValues[0]!;
  else if (sslValues.length > 1) {
    const labels = sslValues.map((mode) => mode ? SSL_LABELS[mode] : "Leave as it is");
    notes.push(`Legacy DNS profiles disagreed on SSL/TLS mode (${labels.join(" vs ")}), so SSL/TLS was left unchanged.`);
  }
  let alwaysHttps: boolean | null = null;
  if (httpsValues.length === 1) alwaysHttps = httpsValues[0]!;
  else if (httpsValues.length > 1) {
    const labels = httpsValues.map((value) => value === null ? "Leave as it is" : value ? "On" : "Off");
    notes.push(`Legacy DNS profiles disagreed on Always Use HTTPS (${labels.join(" vs ")}), so it was left unchanged.`);
  }

  const panelHostSet = typeof parsed.panelHost === "string" && parsed.panelHost.trim().length > 0;
  const acmeFullSsl = zoneObjects.some((zone) => zone.acmeFullSsl === true) || panelHostSet;
  const webmailFullSsl = zoneObjects.some((zone) => zone.webmailFullSsl === true);
  for (const [key, on, rule] of [["acmeFullSsl", acmeFullSsl, "Let's Encrypt checks"], ["webmailFullSsl", webmailFullSsl, "webmail hosts"]] as const) {
    if (on && zoneObjects.some((zone) => zone[key] !== true)) notes.push(`Full SSL for ${rule} was not on in every DNS profile, and is on for all here.`);
  }
  const skipLists = zoneObjects.map((zone) => [...new Set(Array.isArray(zone.skipFirewallIps)
    ? zone.skipFirewallIps.filter((ip): ip is string => typeof ip === "string" && isIP(ip.trim()) !== 0)
      .map((ip) => parseCidr(ip)?.text.split("/")[0] ?? ip.trim().toLowerCase())
    : [])].sort());
  const allSkipIps = [...new Set(skipLists.flat())].sort();
  // Each legacy list applied only to its own zones, so a combined list would exempt IPs where they never were.
  const distinctSkipLists = new Set(skipLists.map((list) => list.join(" ")));
  if (allSkipIps.length > 0 && distinctSkipLists.size > 1) {
    notes.push(`Legacy DNS profiles had different WAF skip lists, so they were combined (${allSkipIps.join(", ")}).`);
  }
  if (allSkipIps.length > MAX_SKIP_IPS) {
    throw new Error(
      `DNS's Cloudflare edge options were not moved to Firewall: selected DNS profiles contain ${allSkipIps.length} distinct WAF skip IPs, which exceeds Firewall's limit of ${MAX_SKIP_IPS}. Reduce skipFirewallIps in ${p.dnsPolicy} to at most ${MAX_SKIP_IPS} distinct IPs and retry.`,
    );
  }
  const skipFirewallIps = allSkipIps;

  const defaults: EdgeDefaults = { ssl, alwaysHttps, acmeFullSsl, webmailFullSsl, skipFirewallIps };
  const inUse = notes.length > 0 || hasActiveEdgeDefaults(defaults);

  let sharedConnections = 0;
  try {
    sharedConnections = readCloudflareConnections({ stateDir: p.cloudflareStateDir, rootUid: p.rootUid }).length;
  } catch { /* ignore unreadable store */ }
  const hasCloudflare = sharedConnections > 0 || (Array.isArray(parsed.connections) && parsed.connections.length > 0);
  const applying = parsed.automatic === true && existsSync(p.dnsConfig) && hasCloudflare && inUse;
  const askFirst = notKeptByDns(parsed, p);
  const approved = applying && askFirst !== null && !notes.length && parsed.version === 1;
  const migrationNote = inUse && !approved
    ? [...notes, "Firewall applies these to the zones of all your sites, so it changes nothing until you approve them."].join(" ")
    : null;

  const { keep, undo } = createFileRollback(p.rootUid, p.firewallStateDir);

  try {
    const existingEdge = snapshotFile(p.edgeConfig, p.rootUid);
    // DNS's own copy goes last, so a migration cut short runs again in full.
    if (!existingEdge && applying && !existsSync(p.firewallConfig) && p.firewallWasEnabled !== true) {
      if (!snapshotFile(p.visitorIpState, p.rootUid)) {
        keep(p.visitorIpState);
        writeFileAtomic(p.visitorIpState, `${JSON.stringify({ version: 1, enabled: false }, null, 2)}\n`, {
          mode: 0o600,
          owner: { uid: p.rootUid, gid: process.getgid?.() ?? 0 },
          createParent: true,
        });
      }
      enableFirewallWithoutAutoSites(
        p.firewallPolicy,
        p.firewallConfig,
        keep,
        enable,
        p.rootUid,
        "Firewall's Enable on new sites was switched off: it was saved while Firewall was disabled",
      );
    }

    if (!existingEdge) {
      keep(p.edgeConfig);
      writeFileAtomic(p.edgeConfig, `${JSON.stringify({
        version: 1,
        defaults,
        approved,
        approvedAt: approved ? new Date().toISOString() : null,
        approvedDigest: approved ? edgeDefaultsDigest(defaults) : null,
        knownZones: [],
        zoneChoices: chosenZones(parsed),
        migrationNote,
        ...(approved && askFirst.length ? { askFirst } : {}),
      }, null, 2)}\n`, { mode: 0o600, owner: { uid: p.rootUid, gid: process.getgid?.() ?? 0 }, createParent: true });
    }

    const cleanedProfiles = (parsed.profiles as unknown[]).map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
      const { zone: _dropped, ...rest } = entry as Record<string, unknown>;
      return rest;
    });
    keep(source.path);
    restoreFile({ ...source, text: `${JSON.stringify({ ...parsed, profiles: cleanedProfiles }, null, 2)}\n` });

    return undo;
  } catch (error) {
    undo();
    throw new Error(`DNS's Cloudflare edge options were not moved to Firewall: ${errorMessage(error)}`);
  }
}
