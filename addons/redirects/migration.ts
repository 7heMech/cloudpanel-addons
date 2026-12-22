/**
 * Moves redirect domains, stand-in records, redirect review holds, and
 * matching Cloudflare zone choices out of `addons/dns` into the standalone
 * `redirects` addon on upgrade.
 *
 * Returns an in-memory rollback closure that restores every touched file
 * verbatim and removes newly created Redirects state/config if the update
 * rolls back.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readCloudflareConnections } from "../../lib/cloudflare/store";
import { errorMessage } from "../../lib/errors";
import { createFileRollback, parseJsonObject, restoreFile, snapshotFile, type SavedFile } from "../../lib/migration";
import { addonConfigFile, addonStateDir, ROOT_UID } from "../../lib/paths";
import { readState, writeState } from "../../lib/root-state";
import type { RedirectPlan } from "./engine";
import {
  cloudflareId, connectionId, emptyPolicy, hostname, parsePolicy, parseRedirect, parseRedirects,
  type Policy, type Redirect, type ZoneChoice,
} from "./model";
import { standInHosts } from "./rules";
import type { StandInRecord } from "./stand-in";

export interface RedirectsMigrationOptions {
  dnsDir?: string;
  redirectsDir?: string;
  dnsConfigFile?: string;
  redirectsConfigFile?: string;
  cloudflareStateDir?: string;
  rootUid?: number;
  /**
   * DNS's own upgrade of its saved policy, which turns each redirect's mail
   * profile into the domain's Mail role. Passed in so Redirects never imports
   * DNS; without it the redirects are dropped from DNS's policy as they are.
   */
  upgradeDnsPolicy?: (raw: unknown) => Record<string, unknown>;
  /** CloudPanel's own sites, read only when there are redirects to move. */
  siteDomains?: () => Iterable<string>;
}

export function redirectsMigrationPending(dnsDir = addonStateDir("dns")): boolean {
  if (existsSync(join(dnsDir, "standins.json"))) return true;
  try {
    const policyPath = join(dnsDir, "policy.json");
    if (existsSync(policyPath)) {
      const parsed = JSON.parse(readFileSync(policyPath, "utf8")) as { redirects?: unknown };
      if (Array.isArray(parsed?.redirects) && parsed.redirects.length > 0) return true;
    }
  } catch { /* ignore unreadable */ }
  return false;
}

/**
 * What DNS last saw of each redirect, so Redirects' first check notices one that
 * would move, and DNS leaves alone the stand-in of one served at Cloudflare.
 */
function carriedStatus(
  plans: Record<string, unknown>,
  sources: Set<string>,
  connections: { id: string; label: string }[],
): { checkedAt: null; plans: Record<string, RedirectPlan>; connectionIds: string[] } {
  const carried: Record<string, RedirectPlan> = {};
  for (const [domain, raw] of Object.entries(plans)) {
    if (!sources.has(domain) || !raw || typeof raw !== "object") continue;
    const plan = raw as Partial<RedirectPlan> & { zone?: (RedirectPlan["zone"] & { provider?: unknown }) | null };
    const zone = plan.zone && plan.zone.provider !== "powerdns" ? plan.zone : null;
    // 2.1 named a zone's connection by its label alone.
    const labelled = connections.filter((connection) => connection.label === zone?.connection);
    carried[domain] = {
      domain,
      mode: plan.mode === "enforce" ? "enforce" : "report",
      zone: zone && {
        id: zone.id, name: zone.name, status: zone.status, nameServers: zone.nameServers ?? [], account: zone.account, connection: zone.connection,
        connectionId: zone.connectionId ?? (labelled.length === 1 ? labelled[0]!.id : ""),
      },
      changes: Array.isArray(plan.changes) ? plan.changes : [],
      problems: Array.isArray(plan.problems) ? plan.problems : [],
      zoneChoices: [],
      ...(plan.held === true ? { held: true as const } : {}),
    };
  }
  return { checkedAt: null, plans: carried, connectionIds: connections.map((connection) => connection.id) };
}

function sameHosts(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((host, index) => host === right[index]);
}

/**
 * Migrates redirect domains, stand-ins, and holds out of DNS into the
 * standalone Redirects addon. Enables Redirects when DNS was
 * enabled so live redirects keep reconciling after upgrade.
 */
export function migrateRedirectsFromDns(
  enableRedirects: () => void,
  options: RedirectsMigrationOptions = {},
): (() => void) | null {
  const dnsDir = options.dnsDir ?? addonStateDir("dns");
  const redirectsDir = options.redirectsDir ?? addonStateDir("redirects");
  const dnsConfigFile = options.dnsConfigFile ?? addonConfigFile("dns");
  const redirectsConfigFile = options.redirectsConfigFile ?? addonConfigFile("redirects");
  const uid = options.rootUid ?? ROOT_UID;

  const dnsPolicyPath = join(dnsDir, "policy.json");
  const dnsStatusPath = join(dnsDir, "status.json");
  const dnsStandInsPath = join(dnsDir, "standins.json");
  const redirPolicyPath = join(redirectsDir, "policy.json");
  const redirStatusPath = join(redirectsDir, "status.json");
  const redirStandInsPath = join(redirectsDir, "standins.json");

  let dnsPolicySnap: SavedFile | null;
  let dnsStatusSnap: SavedFile | null;
  let dnsStandInsSnap: SavedFile | null;
  try {
    dnsPolicySnap = snapshotFile(dnsPolicyPath, uid);
    dnsStatusSnap = snapshotFile(dnsStatusPath, uid);
    dnsStandInsSnap = snapshotFile(dnsStandInsPath, uid);
  } catch (error) {
    throw new Error(`DNS's redirect domains were not moved to Redirects: ${errorMessage(error)}`);
  }

  const dnsPolicyJson = parseJsonObject(dnsPolicySnap?.text);
  const dnsStatusJson = parseJsonObject(dnsStatusSnap?.text);
  const dnsStandInsJson = parseJsonObject(dnsStandInsSnap?.text) as Record<string, StandInRecord> | null;

  const rawLegacyRedirects = Array.isArray(dnsPolicyJson?.redirects) ? dnsPolicyJson!.redirects : [];
  if (!rawLegacyRedirects.length && !dnsStandInsSnap) return null;

  const configExisted = existsSync(redirectsConfigFile);
  let configCreated = false;
  const rollback = createFileRollback(uid, redirectsDir);
  const { keep } = rollback;
  const undo = () => {
    rollback.undo();
    if (configCreated) rmSync(redirectsConfigFile, { force: true });
  };

  try {
    const dnsZoneChoices = (dnsPolicyJson?.zoneChoices && typeof dnsPolicyJson.zoneChoices === "object" && !Array.isArray(dnsPolicyJson.zoneChoices))
      ? dnsPolicyJson.zoneChoices as Record<string, { connectionId?: unknown; zoneId?: unknown }>
      : {};
    const dnsPlans = (dnsStatusJson?.plans && typeof dnsStatusJson.plans === "object" && !Array.isArray(dnsStatusJson.plans))
      ? dnsStatusJson.plans as Record<string, { redirect?: unknown; zone?: { provider?: unknown } | null }>
      : {};

    const migratedRedirects: Redirect[] = [];
    for (const entry of rawLegacyRedirects) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const raw = entry as Record<string, unknown>;
      const parsed = parseRedirect({
        source: raw.source,
        target: raw.target,
        status: raw.status,
        keepPath: raw.keepPath,
        keepQuery: raw.keepQuery,
      });
      const source = parsed.source;
      const resolvedProvider = dnsPlans[source]?.zone?.provider;
      const onPowerDns = typeof resolvedProvider === "string"
        ? resolvedProvider === "powerdns"
        : Object.entries(dnsZoneChoices).some(([zone, choice]) =>
          (source === zone || source.endsWith(`.${zone}`))
          && typeof choice?.connectionId === "string"
          && choice.connectionId.startsWith("pdns-"));
      if (onPowerDns) parsed.mode = "local";
      const standInHostsSaved = dnsStandInsJson?.[source]?.hosts;
      if (Array.isArray(standInHostsSaved) && standInHostsSaved.length && !sameHosts(standInHostsSaved, standInHosts(source))) {
        try {
          const withHosts = parseRedirect({ ...parsed, hosts: standInHostsSaved });
          if (withHosts.hosts) parsed.hosts = withHosts.hosts;
        } catch { /* drop invalid host list */ }
      }
      migratedRedirects.push(parsed);
    }

    // DNS left a redirect and a site at one domain to the operator; Redirects would remove the redirect.
    const sites = new Set(migratedRedirects.length ? options.siteDomains?.() ?? [] : []);
    for (const redirect of migratedRedirects) {
      if ([redirect.source, `www.${redirect.source}`].some((host) => sites.has(host))) redirect.besideSite = true;
    }

    const migratedSources = new Set(migratedRedirects.map((redirect) => redirect.source));
    const dnsEnabled = existsSync(dnsConfigFile);
    const existingPolicyRaw = readState<unknown>(redirPolicyPath, uid, () => null);
    const existingPolicy: Policy = existingPolicyRaw === null ? emptyPolicy() : parsePolicy(existingPolicyRaw);
    const existingSources = new Set(existingPolicy.redirects.map((redirect) => redirect.source));
    const mergedRedirects = parseRedirects([
      ...existingPolicy.redirects,
      ...migratedRedirects.filter((redirect) => !existingSources.has(redirect.source)),
    ]);

    const legacyHeld = Array.isArray(dnsPolicyJson?.held)
      ? dnsPolicyJson!.held.filter((domain): domain is string => typeof domain === "string" && migratedSources.has(domain))
      : [];
    const mergedHeld = [...new Set([...existingPolicy.held, ...legacyHeld])];

    const mergedZoneChoices: Record<string, ZoneChoice> = { ...existingPolicy.zoneChoices };
    for (const [rawZone, rawChoice] of Object.entries(dnsZoneChoices)) {
      if (!rawChoice || typeof rawChoice.connectionId !== "string" || rawChoice.connectionId.startsWith("pdns-")) continue;
      try {
        const zone = hostname(rawZone, "a zone");
        if (mergedZoneChoices[zone]) continue;
        if (![...migratedSources].some((source) => source === zone || source.endsWith(`.${zone}`))) continue;
        mergedZoneChoices[zone] = {
          connectionId: connectionId(rawChoice.connectionId),
          zoneId: cloudflareId(rawChoice.zoneId, "a zone"),
        };
      } catch { /* skip non-Cloudflare or invalid choice */ }
    }

    const nextPolicy: Policy = {
      version: 1,
      automatic: existingPolicyRaw !== null ? existingPolicy.automatic : (dnsEnabled && dnsPolicyJson?.automatic === true),
      redirects: mergedRedirects,
      held: mergedHeld,
      zoneChoices: mergedZoneChoices,
    };

    if (mergedRedirects.length || existingPolicyRaw !== null) {
      keep(redirPolicyPath);
      writeState(redirPolicyPath, nextPolicy, uid);
    }

    if (mergedRedirects.length && !existsSync(redirStatusPath)) {
      let connections: { id: string; label: string }[] | null = null;
      try {
        connections = readCloudflareConnections({ ...(options.cloudflareStateDir ? { stateDir: options.cloudflareStateDir } : {}), rootUid: uid });
      } catch { /* Redirects reports a store it cannot read */ }
      if (connections) {
        keep(redirStatusPath);
        writeState(redirStatusPath, carriedStatus(dnsPlans, migratedSources, connections), uid);
      }
    }

    // Migrate standins.json (existing Redirects records win on duplicate domain).
    if (dnsStandInsJson && Object.keys(dnsStandInsJson).length > 0) {
      const existingStandIns = readState<Record<string, StandInRecord>>(redirStandInsPath, uid, () => ({}));
      keep(redirStandInsPath);
      writeState(redirStandInsPath, { ...dnsStandInsJson, ...existingStandIns }, uid);
    }

    // Enable Redirects when DNS was enabled and had redirect state.
    if (dnsEnabled && !configExisted && (migratedRedirects.length > 0 || (dnsStandInsJson && Object.keys(dnsStandInsJson).length > 0))) {
      enableRedirects();
      configCreated = existsSync(redirectsConfigFile);
    }

    // Clean migrated redirect state out of DNS files.
    if (dnsPolicySnap && dnsPolicyJson && rawLegacyRedirects.length > 0) {
      keep(dnsPolicyPath);
      const cleanedDnsPolicy = options.upgradeDnsPolicy ? options.upgradeDnsPolicy(dnsPolicyJson) : { ...dnsPolicyJson };
      const assignments = (cleanedDnsPolicy.assignments ?? {}) as Record<string, unknown>;
      // A held redirect's mail stays in DNS, so it waits for its review there too.
      const nextDnsHeld = Array.isArray(dnsPolicyJson.held)
        ? dnsPolicyJson.held.filter((domain) => typeof domain !== "string" || !migratedSources.has(domain) || Object.hasOwn(assignments, domain))
        : dnsPolicyJson.held;
      delete cleanedDnsPolicy.redirects;
      // A site at a redirect's domain keeps that redirect's mail as a site, not as a domain with none, which DNS would point here.
      if (Array.isArray(cleanedDnsPolicy.domains)) {
        cleanedDnsPolicy.domains = cleanedDnsPolicy.domains.filter((domain) => !migratedSources.has(domain) || !sites.has(domain));
      }
      if (nextDnsHeld !== undefined) cleanedDnsPolicy.held = nextDnsHeld;
      restoreFile({ ...dnsPolicySnap, text: `${JSON.stringify(cleanedDnsPolicy, null, 2)}\n` });
    }
    if (dnsStatusSnap && dnsStatusJson) {
      const nextDnsPlans: Record<string, unknown> = {};
      let droppedPlans = false;
      for (const [domain, plan] of Object.entries(dnsPlans)) {
        if (plan?.redirect === true || migratedSources.has(domain)) {
          droppedPlans = true;
          continue;
        }
        nextDnsPlans[domain] = plan;
      }
      if (droppedPlans) {
        keep(dnsStatusPath);
        restoreFile({ ...dnsStatusSnap, text: `${JSON.stringify({ ...dnsStatusJson, plans: nextDnsPlans }, null, 2)}\n` });
      }
    }
    if (dnsStandInsSnap) {
      keep(dnsStandInsPath);
      rmSync(dnsStandInsPath, { force: true });
    }

    return undo;
  } catch (error) {
    undo();
    throw new Error(`DNS's redirect domains were not moved to Redirects: ${errorMessage(error)}`);
  }
}
