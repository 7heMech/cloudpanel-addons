import { LOCK_DIR, addonStateDir, PANEL_DB, DISTRO_NGINX_SITES_DIR } from "../../lib/paths";
import { writeFileAtomic } from "../../lib/atomic-write";
import { detectAddresses } from "../../lib/addresses";
import {
  cloudflareConnectionViews, firewallPermissionScopes, readFirewallEdgeNeeds, tokenScopePicks,
  type CloudflareConnectionView, type CloudflareStoreOptions, type TokenScopePicks,
} from "../../lib/cloudflare/store";
import { tokenTemplates, type TokenTemplates } from "../../lib/cloudflare/tokens";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "../../lib/errors";
import { replyToAction, failAction, requireRoot } from "../../lib/action";
import { runCommand, type CommandResult } from "../../lib/command";
import { validateFlag, HOSTNAME_RE } from "../../lib/validate";
import { withFileLock } from "../../lib/file-lock";
import { openPanelDatabase, tableColumns, withoutStandIns } from "../../lib/panel-db";
import { trustedVhost, withNginxTransaction, type NginxChange } from "../../lib/nginx-transaction";
import { SITE_LOG_DIR } from "../../lib/site-vhost";
import { FIREWALL_VERBS } from "./verbs";
import { firewallStatus, setProtocolsEnabled, setRuleProtocol, type FirewallOptions, type FirewallStatus } from "./protocols";
import type { CloudPendingView, CloudSetupState } from "./cloud-firewall";
import { connectHetzner, disconnectHetzner, hetznerConnected, hetznerSetupState, hetznerView, setHetznerSites, setHetznerSsh, type HetznerOptions, type HetznerView } from "./hetzner";
import {
  connectNetcup, disconnectNetcup, netcupConnected, netcupSetupState, netcupView, pollNetcup, setNetcupSites, setNetcupSsh, type NetcupOptions, type NetcupView,
} from "./netcup";
import { panelGateSummary, panelGateView, type GateOptions, type PanelGateView } from "./panel-gate";
import { PANEL_LEVELS, readSeen, type PanelLevel } from "./panel-access";
import { cleanUpServerAccess, switchPanelGate, syncProviders } from "./server-access";
import {
  checkCloudflareEdge, chooseCloudflareEdgeZone, confirmCloudflareEdge, edgePageView, reviewCloudflareEdgeZones,
  saveCloudflareEdge, type EdgeOptions, type EdgePageView,
} from "./edge";
import { checkPanelTunnel, panelTunnelSummary, panelTunnelView, queueTunnelCheck, setPanelTunnel, type TunnelOptions } from "./panel-tunnel";
import { realIpStatus, type RealIpOptions } from "../system-tweaks/real-ip";
import { setVisitorIpEnabled, visitorIpState, type VisitorIpOptions, type VisitorIpState } from "./visitor-ip";

const POLICY_VERSION = 1;
const MAX_SITES_PER_REQUEST = 10_000;
const CLOUDFLARE_INCLUDE = "include /etc/nginx/cloudflare/ips;";
const CLOUDFLARE_INCLUDE_LINE_RE = /^[ \t]*include \/etc\/nginx\/cloudflare\/ips;[ \t]*(?:\r?\n|$)/gm;

type FirewallVerb = keyof typeof FIREWALL_VERBS;

export interface CloudflareActionPaths {
  panelDb: string;
  nginxVhostDir: string;
  policyFile: string;
  lockFile: string;
  reloadLock?: string;
  nginx: string;
  systemctl: string;
  vhostUid: number;
  stateUid: number;
}

interface FirewallActionOptions {
  paths?: Partial<CloudflareActionPaths>;
  protocols?: FirewallOptions;
  hetzner?: HetznerOptions;
  netcup?: NetcupOptions;
  gate?: GateOptions;
  tunnel?: TunnelOptions;
  edge?: EdgeOptions;
  visitorIp?: VisitorIpOptions;
  realIp?: RealIpOptions;
  cloudflare?: CloudflareStoreOptions;
  input?: string;
  emitReply?: boolean;
  run?: (command: string, args: string[]) => CommandResult;
}

export interface FirewallCloudflareView {
  connections: CloudflareConnectionView[];
  templates: TokenTemplates;
  tokenScopes: TokenScopePicks;
  serverIps: string[];
}

export interface CloudflareSiteView {
  domain: string;
  enabled: boolean;
}

export interface ReconcileResult {
  discovered: number;
  enabled: number;
  failed: { domain: string; error: string }[];
}

interface SiteRow {
  id: number;
  domain_name: string;
  user: string;
  allow_traffic_from_cloudflare_only: number | boolean;
}

interface Policy {
  version: 1;
  autoEnableNewSites: boolean;
  knownSiteIds: number[];
  excludedDomains: string[];
}

interface ParsedAction {
  verb: FirewallVerb;
  enabled: boolean | null;
  level?: PanelLevel;
}

export const DEFAULT_CLOUDFLARE_ACTION_PATHS: CloudflareActionPaths = {
  panelDb: PANEL_DB,
  nginxVhostDir: DISTRO_NGINX_SITES_DIR,
  policyFile: `${addonStateDir("firewall")}/policy.json`,
  lockFile: `${LOCK_DIR}/firewall-sites.lock`,
  nginx: "nginx",
  systemctl: "systemctl",
  vhostUid: 0,
  stateUid: 0,
};

function pathsFor(options: FirewallActionOptions): CloudflareActionPaths {
  return { ...DEFAULT_CLOUDFLARE_ACTION_PATHS, ...options.paths };
}

function emptyPolicy(): Policy {
  return { version: POLICY_VERSION, autoEnableNewSites: false, knownSiteIds: [], excludedDomains: [] };
}

function normalizeDomain(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 253) return null;
  let domain = value.toLowerCase();
  if (domain.endsWith(".")) domain = domain.slice(0, -1);
  const match = domain.match(HOSTNAME_RE);
  return match?.[0] === domain ? domain : null;
}

function stablePolicy(value: Policy): Policy {
  return {
    version: POLICY_VERSION,
    autoEnableNewSites: value.autoEnableNewSites,
    knownSiteIds: [...new Set(value.knownSiteIds.filter((id) => Number.isInteger(id) && id > 0))].sort((a, b) => a - b),
    excludedDomains: [...new Set(value.excludedDomains.map(normalizeDomain).filter((v): v is string => v !== null))].sort(),
  };
}

function readPolicy(path: string, expectedUid: number): Policy {
  if (!existsSync(path)) return emptyPolicy();
  let raw: unknown;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== expectedUid || (stat.mode & 0o022) !== 0) {
      failAction("the Cloudflare-only policy file is not a trusted regular file");
    }
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    failAction(`the Cloudflare-only policy could not be read: ${errorMessage(error)}`);
  }
  if (typeof raw !== "object" || raw === null) failAction("the Cloudflare-only policy is malformed");
  const policy = raw as Partial<Policy>;
  if (
    policy.version !== POLICY_VERSION || typeof policy.autoEnableNewSites !== "boolean" ||
    !Array.isArray(policy.knownSiteIds) || !policy.knownSiteIds.every(Number.isInteger) ||
    !Array.isArray(policy.excludedDomains) || !policy.excludedDomains.every((item) => typeof item === "string")
  ) failAction("the Cloudflare-only policy is malformed");
  return stablePolicy(policy as Policy);
}

function writePolicy(path: string, policy: Policy, expectedUid: number): void {
  let uid = expectedUid;
  let gid = process.getgid?.() ?? 0;
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== expectedUid || (stat.mode & 0o022) !== 0) {
      failAction("the Cloudflare-only policy file is not a trusted regular file");
    }
    uid = stat.uid;
    gid = stat.gid;
  }
  writeFileAtomic(path, `${JSON.stringify(stablePolicy(policy), null, 2)}\n`, { mode: 0o600, owner: { uid: uid, gid: gid }, createParent: true });
}

function siteRows(db: Database): SiteRow[] {
  try {
    return withoutStandIns(db.query<SiteRow, []>(
      "SELECT id, domain_name, user, allow_traffic_from_cloudflare_only FROM site ORDER BY domain_name;",
    ).all().map((row) => ({ ...row, id: Number(row.id), domain_name: String(row.domain_name), user: String(row.user) })));
  } catch (error) {
    failAction(`CloudPanel does not expose the required Cloudflare site setting: ${errorMessage(error)}`);
  }
}

function readSiteRows(paths: CloudflareActionPaths): SiteRow[] {
  const db = openPanelDatabase(paths.panelDb, true);
  try { return siteRows(db); } finally { db.close(); }
}

function parseAction(argv: string[]): ParsedAction {
  const verb = argv[0] as FirewallVerb | undefined;
  if (!verb || !Object.hasOwn(FIREWALL_VERBS, verb)) {
    failAction(`unknown Firewall action '${verb ?? ""}'`);
  }
  let enabled: boolean | null = null;
  const switches = ["set", "policy", "set-protocols", "hetzner-switch", "hetzner-ssh", "netcup-switch", "netcup-ssh", "panel-tunnel"];
  if (verb === "panel-gate-switch") {
    const level = argv[2] as PanelLevel;
    if (argv.length !== 3 || argv[1] !== "--level" || !PANEL_LEVELS.includes(level)) failAction(`${verb} takes only --level ${PANEL_LEVELS.join("|")}`);
    return { verb, enabled: null, level };
  }
  if (switches.includes(verb)) {
    if (argv.length !== 3 || argv[1] !== "--enabled") failAction(`${verb} takes only --enabled yes|no`);
    enabled = validateFlag(argv[2]!, "enabled") === "yes";
  } else if (argv.length !== 1) {
    failAction(`${verb} takes no arguments`);
  }
  return { verb, enabled };
}

function readInput(verb: string, input: string | undefined): unknown {
  try {
    return JSON.parse(input ?? readFileSync(0, "utf8"));
  } catch {
    failAction(`${verb} input must be JSON`);
  }
}

function readInputObject(verb: string, input: string | undefined): Record<string, unknown> {
  const body = readInput(verb, input);
  if (typeof body !== "object" || body === null) failAction(`${verb} input must be a JSON object`);
  return body as Record<string, unknown>;
}

function readSwitchInput(verb: string, input: string | undefined): { confirm?: unknown; typed?: unknown } {
  const body = readInput(verb, input);
  return typeof body === "object" && body !== null ? body as { confirm?: unknown; typed?: unknown } : {};
}

function requestedDomains(input: string | undefined): string[] {
  const raw = readInput("set", input);
  const values = (raw as { domains?: unknown } | null)?.domains;
  if (!Array.isArray(values) || values.length === 0 || values.length > MAX_SITES_PER_REQUEST) {
    failAction(`set requires between 1 and ${MAX_SITES_PER_REQUEST} domains`);
  }
  const domains = values.map(normalizeDomain);
  if (domains.some((domain) => domain === null)) failAction("set input contains an invalid domain");
  return [...new Set(domains as string[])];
}

/** The site's access-log line in CloudPanel's or System Tweaks' log directory. */
function accessLogPattern(siteUser: string): RegExp {
  return new RegExp(
    `^([ \\t]*access_log[ \\t]+(?:/home/${RegExp.escape(siteUser)}/logs/nginx|${RegExp.escape(SITE_LOG_DIR)}/${RegExp.escape(siteUser)})/access\\.log[ \\t]+)(main|cloudflare)([ \\t]*;[ \\t]*)$`,
    "gm",
  );
}

/** Applies the same two rendered-vhost changes as CloudPanel's own form. */
export function transformVhost(content: string, siteUser: string, enabled: boolean): string {
  const access = accessLogPattern(siteUser);
  const matches = [...content.matchAll(access)];
  if (matches.length !== 1) failAction("the site's generated Nginx access-log marker is missing or ambiguous");

  let result = content.replace(access, `$1${enabled ? "cloudflare" : "main"}$3`);
  result = result.replace(CLOUDFLARE_INCLUDE_LINE_RE, "");
  if (enabled) {
    access.lastIndex = 0;
    result = result.replace(access, (line) => `${line}\n  ${CLOUDFLARE_INCLUDE}`);
  }
  return result;
}

/**
 * The stored vhost with the same change, once System Tweaks has put the
 * rendered log line in it; CloudPanel fills its own placeholder from the row.
 */
function transformStoredVhost(content: string, siteUser: string, enabled: boolean): string {
  return [...content.matchAll(accessLogPattern(siteUser))].length === 1 ? transformVhost(content, siteUser, enabled) : content;
}

function stagedVhost(paths: CloudflareActionPaths, site: SiteRow, enabled: boolean): NginxChange {
  const domain = normalizeDomain(site.domain_name);
  if (!domain || domain !== site.domain_name) failAction(`CloudPanel returned an invalid site domain '${site.domain_name}'`);
  try {
    const backup = trustedVhost(join(paths.nginxVhostDir, `${domain}.conf`), paths.vhostUid);
    return { backup, content: transformVhost(backup.content, site.user, enabled) };
  } catch (error) {
    failAction(`${domain}: ${errorMessage(error)}`);
  }
}

async function updateSites(
  paths: CloudflareActionPaths,
  domains: string[],
  enabled: boolean,
  command: (command: string, args: string[]) => CommandResult,
): Promise<{ changed: number; sites: SiteRow[] }> {
  const db = openPanelDatabase(paths.panelDb);
  try {
    return withNginxTransaction(db, paths, command, (changes) => {
      const allSites = siteRows(db);
      const wanted = new Set(domains);
      const selected = allSites.filter((site) => wanted.has(site.domain_name));
      const found = new Set(selected.map((site) => site.domain_name));
      const missing = domains.filter((domain) => !found.has(domain));
      if (missing.length) failAction(`no CloudPanel site found for: ${missing.join(", ")}`);

      const staged = selected.map((site) => stagedVhost(paths, site, enabled));
      const update = db.query("UPDATE site SET allow_traffic_from_cloudflare_only = ?, updated_at = CURRENT_TIMESTAMP WHERE domain_name = ?;");
      for (const site of selected) update.run(enabled ? 1 : 0, site.domain_name);
      if (tableColumns(db, "site").has("vhost_template")) {
        const stored = db.query<{ vhost_template: string | null }, [string]>("SELECT vhost_template FROM site WHERE domain_name = ?;");
        const store = db.query("UPDATE site SET vhost_template = ? WHERE domain_name = ?;");
        for (const site of selected) {
          const template = stored.get(site.domain_name)?.vhost_template ?? "";
          const next = transformStoredVhost(template, site.user, enabled);
          if (next !== template) store.run(next, site.domain_name);
        }
      }
      changes.push(...staged);

      return {
        changed: selected.filter((site) => Boolean(site.allow_traffic_from_cloudflare_only) !== enabled).length,
        sites: allSites.map((site) => wanted.has(site.domain_name)
          ? { ...site, allow_traffic_from_cloudflare_only: enabled ? 1 : 0 }
          : site),
      };
    }, { alwaysValidate: true }).value;
  } finally {
    db.close();
  }
}

function tryOr<T>(read: () => T, fallback: (message: string) => T): T {
  try { return read(); }
  catch (error) { return fallback(errorMessage(error)); }
}

async function tryOrAsync<T>(read: () => Promise<T>, fallback: (message: string) => T): Promise<T> {
  try { return await read(); }
  catch (error) { return fallback(errorMessage(error)); }
}

function cloudflareForFirewall(options?: CloudflareStoreOptions, edgeOptions?: EdgeOptions): FirewallCloudflareView {
  const files = { firewallDir: edgeOptions?.paths?.stateDir, rootUid: edgeOptions?.paths?.rootUid ?? options?.paths?.rootUid };
  let connections: CloudflareConnectionView[] = [];
  try {
    connections = cloudflareConnectionViews(readFirewallEdgeNeeds(files), firewallPermissionScopes(files), options?.paths).connections;
  } catch { /* unreadable store renders empty */ }
  let serverIps: string[] = [];
  try {
    const detected = detectAddresses();
    serverIps = [detected.ipv4, detected.ipv6].filter((ip): ip is string => Boolean(ip));
  } catch { /* best effort */ }
  return {
    connections,
    templates: tokenTemplates(),
    tokenScopes: tokenScopePicks("edge", files),
    serverIps,
  };
}

function siteViews(sites: SiteRow[]): CloudflareSiteView[] {
  return sites.map((site) => ({ domain: site.domain_name, enabled: Boolean(site.allow_traffic_from_cloudflare_only) }));
}

/** Whether Nginx takes any client's word for its address, which Cloudflare only then checks. */
function forgeable(options: FirewallActionOptions): boolean {
  return realIpStatus({ paths: { ...options.realIp?.paths, panelConf: null } }).trustsAnyAddress;
}

/** The switch shows off when its last state cannot be read, so the card still offers to replace or remove the credential. */
const pendingView = (setup: () => CloudSetupState): CloudPendingView => ({ state: "pending", web: tryOr(() => Boolean(setup().seen.web), () => false) });

/** `later` leaves a provider with a saved credential unasked. */
function readHetzner({ hetzner, gate }: FirewallActionOptions, later = false): Promise<HetznerView | CloudPendingView> {
  return tryOrAsync(async () => later && hetznerConnected(hetzner)
    ? pendingView(() => hetznerSetupState(hetzner))
    : hetznerView({ ...hetzner, gate }), (error) => ({ state: "error" as const, connected: false, error: `Hetzner could not be read: ${error}` }));
}

function readNetcup({ netcup, gate }: FirewallActionOptions, later = false): Promise<NetcupView | CloudPendingView> {
  return tryOrAsync(async () => later && netcupConnected(netcup)
    ? pendingView(() => netcupSetupState(netcup))
    : netcupView({ ...netcup, gate }), (error) => ({ state: "error" as const, connected: false, error: `netcup could not be read: ${error}` }));
}

async function listState(paths: CloudflareActionPaths, options: FirewallActionOptions): Promise<{
  sites: CloudflareSiteView[]; autoEnableNewSites: boolean; visitorIp: VisitorIpState; forgeable: boolean; protocols: FirewallStatus | { error: string }; hetzner: HetznerView | CloudPendingView;
  netcup: NetcupView | CloudPendingView; panelGate: PanelGateView | { error: string }; cloudflareEdge: EdgePageView | { error: string }; cloudflare: FirewallCloudflareView;
}> {
  const { protocols, gate } = options;
  // A connected provider can take many seconds to answer, so the page asks for its card once it is drawn.
  const hetznerState = readHetzner(options, true);
  const netcupState = readNetcup(options, true);
  const gateState = tryOr<PanelGateView | { error: string }>(() => ({ ...panelGateSummary(gate), tunnel: panelTunnelSummary({ ...options.tunnel, gate }) }), (error) => ({ error: `Panel access could not be read: ${error}` }));
  const edgeState = tryOr<EdgePageView | { error: string }>(() => edgePageView(options.edge), (error) => ({ error: `Cloudflare edge defaults could not be read: ${error}` }));
  const visitorIp = tryOr<VisitorIpState>(() => visitorIpState(options.visitorIp), (problem) => ({ enabled: true, applied: false, problem }));
  const cloudflare = cloudflareForFirewall(options.cloudflare, options.edge);
  const policy = readPolicy(paths.policyFile, paths.stateUid);
  return {
    sites: siteViews(readSiteRows(paths)),
    autoEnableNewSites: policy.autoEnableNewSites,
    visitorIp,
    forgeable: forgeable(options),
    protocols: tryOr<FirewallStatus | { error: string }>(() => firewallStatus({ ...protocols, gate }), (error) => ({ error })),
    hetzner: await hetznerState,
    netcup: await netcupState,
    panelGate: gateState,
    cloudflareEdge: edgeState,
    cloudflare,
  };
}

async function withPolicyLock<T>(paths: CloudflareActionPaths, body: () => Promise<T>): Promise<T> {
  return withFileLock(paths.lockFile, 30, "another Cloudflare-only change is running", body);
}

async function setPolicy(paths: CloudflareActionPaths, enabled: boolean): Promise<Policy> {
  return withPolicyLock(paths, async () => {
    const policy = readPolicy(paths.policyFile, paths.stateUid);
    policy.autoEnableNewSites = enabled;
    if (enabled) policy.knownSiteIds = readSiteRows(paths).map((site) => site.id);
    writePolicy(paths.policyFile, policy, paths.stateUid);
    return stablePolicy(policy);
  });
}

async function setSelected(
  paths: CloudflareActionPaths,
  domains: string[],
  enabled: boolean,
  command: (command: string, args: string[]) => CommandResult,
): Promise<{ changed: number; sites: SiteRow[] }> {
  return withPolicyLock(paths, async () => {
    const policy = readPolicy(paths.policyFile, paths.stateUid);
    const result = await updateSites(paths, domains, enabled, command);
    const excluded = new Set(policy.excludedDomains);
    for (const domain of domains) enabled ? excluded.delete(domain) : excluded.add(domain);
    policy.excludedDomains = [...excluded];
    policy.knownSiteIds.push(...result.sites.filter((site) => domains.includes(site.domain_name)).map((site) => site.id));
    try {
      writePolicy(paths.policyFile, policy, paths.stateUid);
    } catch (error) {
      failAction(`the sites were changed, but the new-site policy could not record it: ${errorMessage(error)}`);
    }
    return result;
  });
}

export async function reconcileNewSites(
  paths: CloudflareActionPaths = DEFAULT_CLOUDFLARE_ACTION_PATHS,
  command: (command: string, args: string[]) => CommandResult = runCommand,
): Promise<ReconcileResult> {
  return withPolicyLock(paths, async () => {
    const policy = readPolicy(paths.policyFile, paths.stateUid);
    if (!policy.autoEnableNewSites) return { discovered: 0, enabled: 0, failed: [] };

    const sites = readSiteRows(paths);
    const currentIds = new Set(sites.map((site) => site.id));
    const known = new Set(policy.knownSiteIds.filter((id) => currentIds.has(id)));
    const discovered = sites.filter((site) => !known.has(site.id));
    const excluded = new Set(policy.excludedDomains);
    const enable = discovered.filter((site) => !excluded.has(site.domain_name) && !Boolean(site.allow_traffic_from_cloudflare_only));

    // A vhost edited by hand fails alone: it stays unknown and is tried again
    // on the next pass. The rest go in one reload, or one at a time when Nginx
    // refuses them together.
    const failed: ReconcileResult["failed"] = [];
    const failedIds = new Set<number>();
    const attempt = async (group: SiteRow[], change: () => unknown): Promise<boolean> => {
      try {
        await change();
        return true;
      } catch (error) {
        if (group.length > 1) return false;
        const { id, domain_name: domain } = group[0]!;
        const message = errorMessage(error);
        failed.push({ domain, error: message.includes(domain) ? message : `${domain}: ${message}` });
        failedIds.add(id);
        return false;
      }
    };
    const readable: SiteRow[] = [];
    for (const site of enable) if (await attempt([site], () => stagedVhost(paths, site, true))) readable.push(site);
    const apply = (group: SiteRow[]) => attempt(group, () => updateSites(paths, group.map((site) => site.domain_name), true, command));
    if (readable.length && !await apply(readable) && readable.length > 1) {
      for (const site of readable) await apply([site]);
    }
    const knownSiteIds = sites.filter((site) => !failedIds.has(site.id)).map((site) => site.id);
    if (JSON.stringify(stablePolicy({ ...policy, knownSiteIds })) !== JSON.stringify(stablePolicy(policy))) {
      writePolicy(paths.policyFile, { ...policy, knownSiteIds }, paths.stateUid);
    }
    return { discovered: discovered.length, enabled: enable.length - failed.length, failed };
  });
}

/** Unless nothing changed; a change that failed may have been made part way. */
async function thenCheckTunnel<T extends object>(tunnel: TunnelOptions, change: Promise<T>): Promise<T> {
  let unchanged = false;
  try {
    const reply = await change;
    unchanged = "review" in reply || ("changed" in reply && reply.changed === null);
    return reply;
  } finally {
    if (!unchanged) queueTunnelCheck(tunnel);
  }
}

export async function runFirewallAction(argv: string[], options: FirewallActionOptions = {}): Promise<number> {
  return replyToAction("firewall", options.emitReply !== false, async () => {
    requireRoot("Firewall");
    const paths = pathsFor(options);
    const action = parseAction(argv);
    const command = options.run ?? runCommand;
    const protocols = { ...options.protocols, gate: options.gate };
    const tunnel = { ...options.tunnel, gate: options.gate };
    switch (action.verb) {
      case "list": return listState(paths, options);
      case "policy": return { autoEnableNewSites: (await setPolicy(paths, action.enabled!)).autoEnableNewSites };
      case "set-visitor-ip": {
        const body = readInput("set-visitor-ip", options.input);
        if (typeof body !== "object" || body === null || typeof (body as { enabled?: unknown }).enabled !== "boolean") {
          failAction("set-visitor-ip input must be JSON with a boolean enabled field");
        }
        return setVisitorIpEnabled((body as { enabled: boolean }).enabled, options.visitorIp);
      }
      case "set": {
        const { changed, sites } = await setSelected(paths, requestedDomains(options.input), action.enabled!, command);
        return { changed, sites: siteViews(sites), autoEnableNewSites: readPolicy(paths.policyFile, paths.stateUid).autoEnableNewSites, forgeable: forgeable(options) };
      }
      case "reconcile": return reconcileNewSites(paths, command);
      case "protocols": return firewallStatus(protocols);
      case "set-protocol":
        setRuleProtocol(readInputObject("set-protocol", options.input), protocols);
        return firewallStatus(protocols);
      case "set-protocols":
        setProtocolsEnabled(action.enabled!, protocols);
        return firewallStatus(protocols);
      case "hetzner": return readHetzner(options);
      case "hetzner-connect": return connectHetzner(readInputObject("hetzner-connect", options.input), options.hetzner);
      case "hetzner-disconnect": return disconnectHetzner(options.hetzner);
      case "hetzner-switch": {
        const { confirm, typed } = readSwitchInput("hetzner-switch", options.input);
        return thenCheckTunnel(tunnel, setHetznerSites(action.enabled!, confirm, { ...options.hetzner, gate: options.gate }, typed));
      }
      case "hetzner-ssh": return thenCheckTunnel(tunnel, setHetznerSsh(action.enabled!, { ...options.hetzner, gate: options.gate }));
      case "netcup": return readNetcup(options);
      case "netcup-connect": return connectNetcup(options.netcup);
      case "netcup-poll": return pollNetcup(options.netcup);
      case "netcup-disconnect": return disconnectNetcup(options.netcup);
      case "netcup-switch": {
        const { confirm, typed } = readSwitchInput("netcup-switch", options.input);
        return thenCheckTunnel(tunnel, setNetcupSites(action.enabled!, confirm, { ...options.netcup, gate: options.gate }, typed));
      }
      case "netcup-ssh": return thenCheckTunnel(tunnel, setNetcupSsh(action.enabled!, { ...options.netcup, gate: options.gate }));
      case "panel-gate": {
        const view = await panelGateView(options.gate, readSeen((readSwitchInput("panel-gate", options.input) as { seen?: unknown }).seen));
        return { ...view, tunnel: await panelTunnelView(view.here, tunnel) };
      }
      case "panel-tunnel": return setPanelTunnel(action.enabled!, readSwitchInput("panel-tunnel", options.input).confirm, tunnel);
      case "panel-gate-cleanup": return cleanUpServerAccess({ gate: options.gate, hetzner: options.hetzner, netcup: options.netcup, protocols: options.protocols });
      case "provider-sync": return thenCheckTunnel(tunnel, syncProviders({ gate: options.gate, hetzner: options.hetzner, netcup: options.netcup, edge: options.edge }));
      case "panel-gate-switch": {
        const { confirm, seen } = readSwitchInput("panel-gate-switch", options.input) as { confirm?: unknown; seen?: unknown };
        return thenCheckTunnel(tunnel, switchPanelGate(action.level!, confirm, { gate: options.gate, hetzner: options.hetzner, netcup: options.netcup, protocols: options.protocols }, readSeen(seen)));
      }
      case "tunnel-check": return checkPanelTunnel(tunnel);
      case "edge-check": return checkCloudflareEdge(options.edge);
      case "edge-save": return saveCloudflareEdge(readInputObject("edge-save", options.input), options.edge);
      case "edge-confirm": {
        const token = readSwitchInput("edge-confirm", options.input) as { token?: unknown };
        if (typeof token.token !== "string") failAction("edge-confirm requires a review token");
        return confirmCloudflareEdge(token.token, options.edge);
      }
      case "edge-review-zones": return reviewCloudflareEdgeZones(readInputObject("edge-review-zones", options.input).zoneKeys, options.edge);
      case "edge-zone-choice": return chooseCloudflareEdgeZone(readInputObject("edge-zone-choice", options.input), options.edge);
    }
    action.verb satisfies never;
    failAction(`unknown Firewall action '${action.verb}'`);
  });
}
