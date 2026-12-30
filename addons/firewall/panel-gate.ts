/**
 * Panel access: who reaches CloudPanel's sign-in. Open is CloudPanel's own.
 * At both locked levels the panel's Nginx answers only loopback, for one
 * domain. Only through its domain then lets that domain's vhost admit only the
 * way the request that turned it on came in. Cloudflare Access (the gate)
 * has Cloudflare present a client certificate of our own for CloudPanel's
 * custom domain alone (per-hostname origin pulls), after an Access sign-in.
 * See "Panel access" in docs/decisions/firewall.md.
 */
import { X509Certificate, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { failAction } from "../../lib/action";
import { normalizeMappedIpv4 } from "../../lib/ip-address";
import { runCommand, type CommandResult } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { withFileLock, withFileLockSync } from "../../lib/file-lock";
import { withOperationLock, withOperationLockSync } from "../../lib/operation-lock";
import { nginxFileChange, trustedVhost, withNginxTransaction } from "../../lib/nginx-transaction";
import { panelCustomDomain, PANEL_CUSTOM_DOMAIN_FILE, PANEL_CUSTOM_DOMAIN_VHOST } from "../../lib/panel-custom-domain";
import { withPanelDb } from "../../lib/panel-db";
import { addonStateDir, CLOUDFLARE_IPS_PATH, CLOUDFLARE_STATE_DIR, LOCK_DIR, nginxLayout, PANEL_DB, ROOT_UID } from "../../lib/paths";
import { ProviderError, type ApiFetch } from "../../lib/provider-http";
import { readState, writeState } from "../../lib/root-state";
import { stepUpHeld } from "../../lib/root-locks";
import { panelUserGid, panelUserUid } from "../../lib/sso-auth";
import { tokenEditUrl } from "../../lib/cloudflare/access";
import { TOKEN_LACKS, type CloudflareApi } from "../../lib/cloudflare/api";
import { jsonHash } from "../../lib/cloudflare/store";
import { PERMISSIONS, type PermissionName } from "../../lib/cloudflare/tokens";
import { wildcardSource } from "../../lib/dns-name";
import { contains, parseCidr, readCloudflareRangesFrom } from "./cloud-firewall";
import {
  domainLockMisfit, hasDomainLock, hasHopMark, hasPanelGate, hasSitesGate, HOP_KEY_RE, hopMarkMisfit, panelGateMisfit, peerGeo, PEER_GEO_MARKER,
  servedName, sitesGateMisfit, withDomainLock, withHopMark, withoutHopMark, withoutPanelGate, withoutSitesGate, withPanelGate, withSitesGate,
} from "./panel-gate-nginx";
import type { PanelTunnelView } from "./panel-tunnel";
import { connectionFor, connections, findZone, lacksText, missingPermissions, NO_ACTIVE_TOKEN, pointsAtTunnel, type Found } from "./panel-cloudflare";
import { lockedHost, PANEL_GATE_STATE, readGate, type GateState } from "./panel-gate-state";
import { hopParts, isRoute, LOOPBACK, routeText, strength, type PanelLevel, type PanelRoute, type PanelSeen } from "./panel-access";

/** What Cloudflare must let the token do, beyond DNS's own. */
const GATE_PERMISSIONS: PermissionName[] = ["originPulls", "accessApps", "accessIdentity"];
/** What checking and deleting it needs. */
const KEEP_PERMISSIONS: PermissionName[] = ["originPulls", "accessApps"];
/** Names the Access objects the gate owns, so a run that lost its state finds them again; one pair per hostname in an account. */
const CERT_NAME = "clp-addons panel gate";
/** Cloudflare's states of an origin-pull certificate, or its use, that is on its way out. */
const GONE = /^(?:pending_deletion|deleted|deletion_timed_out)$/;
const markerFor = (hostname: string) => `CloudPanel ${hostname} (clp-addons panel gate)`;
const PANEL_ROLES = ["ROLE_ADMIN", "ROLE_SITE_MANAGER", "ROLE_USER"];
const EMAIL_RE = /^[^\s@"<>]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/;
const CERT_DAYS = 3650;
const DEPLOY_WAIT_MS = 150_000;
const DEPLOY_POLL_MS = 5_000;

interface GatePaths {
  stateFile: string;
  lockFile: string;
  /** Where the platform's operation lock lives, which cli/inject.ts holds while it rewrites the panel's vhost. */
  operationLockDir: string;
  certDir: string;
  cloudflareDir: string;
  cloudflareLockFile: string;
  panelDb: string;
  customDomain: string;
  customDomainVhost: string;
  /** Null takes CloudPanel's own panel vhost and config, as cli/inject.ts finds them. */
  panelVhost: string | null;
  panelConf: string | null;
  rootUid: number;
  rootGid: number;
  panelUid: number | null;
  panelGid: number | null;
  /** Level 2's map of who connected, beside the custom-domain vhost when null. */
  peerGeo: string | null;
  /** CloudPanel's list of Cloudflare's ranges, which its Cloudflare-only sites include. */
  cloudflareIps: string;
  nginx: string;
  systemctl: string;
  openssl: string;
}

export const DEFAULT_GATE_PATHS: GatePaths = {
  stateFile: PANEL_GATE_STATE,
  lockFile: `${LOCK_DIR}/firewall-panel-gate.lock`,
  operationLockDir: LOCK_DIR,
  certDir: "/etc/clp-addons/panel-gate",
  cloudflareDir: CLOUDFLARE_STATE_DIR,
  cloudflareLockFile: `${LOCK_DIR}/cloudflare.lock`,
  panelDb: PANEL_DB,
  customDomain: PANEL_CUSTOM_DOMAIN_FILE,
  customDomainVhost: PANEL_CUSTOM_DOMAIN_VHOST,
  panelVhost: null,
  panelConf: null,
  rootUid: ROOT_UID,
  rootGid: 0,
  panelUid: null,
  panelGid: null,
  peerGeo: null,
  cloudflareIps: CLOUDFLARE_IPS_PATH,
  nginx: "nginx",
  systemctl: "systemctl",
  openssl: "openssl",
};

export interface GateOptions {
  paths?: Partial<GatePaths>;
  fetch?: ApiFetch;
  run?: (command: string, args: string[]) => CommandResult;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Where the gateway's step-up verdict is read; the process's own by default. */
  env?: Record<string, string | undefined>;
}

export function gatePaths(options: GateOptions): GatePaths {
  return { ...DEFAULT_GATE_PATHS, ...options.paths };
}

const runOf = (options: GateOptions) => options.run ?? ((command: string, args: string[]) => runCommand(command, args, 60_000));

function levelOf(state: GateState): PanelLevel {
  return !state.on ? "open" : state.level === "domain" ? "domain" : "access";
}

/** A state with no level-2 fields, for Open or Cloudflare Access. */
function withoutDomain(state: GateState): GateState {
  const { level: _level, domain: _domain, route: _route, custom: _custom, ...rest } = state;
  return rest;
}

function writeGate(paths: GatePaths, state: GateState): void {
  writeState(paths.stateFile, state, paths.rootUid);
}

const certPath = (paths: GatePaths) => `${paths.certDir}/origin-pull.crt`;
const keyPath = (paths: GatePaths) => `${paths.certDir}/origin-pull.key`;

// --- Nginx ------------------------------------------------------------------

function panelTarget(paths: GatePaths) {
  const layout = nginxLayout();
  const config = paths.panelConf ?? layout.configFile ?? undefined;
  const owned = config !== undefined;
  const panelGid = paths.panelGid ?? panelUserGid();
  return {
    vhost: paths.panelVhost ?? `${layout.sitesDir}/cloudpanel.conf`,
    uid: owned ? [paths.panelUid ?? panelUserUid() ?? paths.rootUid, paths.rootUid] as const : paths.rootUid,
    groupWritable: owned ? [paths.rootGid, ...(panelGid === null ? [] : [panelGid])] : false,
    nginx: { nginx: paths.nginx, systemctl: paths.systemctl, config, service: config ? "clp-nginx" : "nginx" },
  };
}

/** What CloudPanel's custom-domain vhost carries: Cloudflare Access's certificate check, level 2's peer check, or neither. */
type CustomDomainEdit = { kind: "access"; hostname: string } | { kind: "domain"; hostname: string; route: Exclude<PanelRoute, "direct"> } | null;

const peerGeoPath = (paths: GatePaths) => paths.peerGeo ?? join(dirname(paths.customDomainVhost), "00-clp-addons-panel-access.conf");

/** Cloudflare's ranges from CloudPanel's list, read as strictly as the provider firewalls read it. */
function cloudflareList(paths: GatePaths): string[] {
  return readCloudflareRangesFrom({ ranges: paths.cloudflareIps, rootUid: paths.rootUid, panelUid: paths.panelUid }, "Panel access's Nginx rules").ranges;
}

/** The name CloudPanel's custom-domain vhost serves, from the vhost itself; undefined when it is missing or names no single one. */
function servedBy(paths: GatePaths): string | undefined {
  try { return existsSync(paths.customDomainVhost) ? servedName(trustedVhost(paths.customDomainVhost, paths.rootUid).content) : undefined; }
  catch { return undefined; }
}

/**
 * What the level in force puts in the custom-domain vhost while it serves
 * `served`: nothing once CloudPanel moved it to another name. A domain chosen
 * while CloudPanel served another name came straight to 8443 from this
 * server, so once CloudPanel serves it too, its vhost admits only this server.
 */
function customDomainEdit(state: GateState, served: string | undefined): CustomDomainEdit {
  if (!state.on) return null;
  const hostname = lockedHost(state);
  if (served !== undefined && served !== hostname) return null;
  if (state.level !== "domain") return { kind: "access", hostname };
  if (state.custom) return state.route && state.route !== "direct" ? { kind: "domain", hostname, route: state.route } : null;
  return served === hostname ? { kind: "domain", hostname, route: "tunnel" } : null;
}

const hopKeyPath = (paths: GatePaths) => join(dirname(paths.stateFile), "panel-hop.json");

/** The key the custom-domain vhost sends with who connected to it, or null before one was made. */
function readHopKey(paths: GatePaths): string | null {
  try {
    const stored = readState<{ key?: unknown } | null>(hopKeyPath(paths), paths.rootUid, () => null);
    return typeof stored?.key === "string" && HOP_KEY_RE.test(stored.key) ? stored.key : null;
  } catch { return null; }
}

/** The key, made once in root-only state; a client cannot read the vhost that sends it, so cannot send it. */
function hopKey(paths: GatePaths): string {
  const existing = readHopKey(paths);
  if (existing) return existing;
  rmSync(hopKeyPath(paths), { force: true });
  const key = randomBytes(32).toString("hex");
  writeState(hopKeyPath(paths), { key }, paths.rootUid);
  return key;
}

/** The address a hop names when it carries the key; any other hop counts as none. */
function trustedHop(hop: string | null, key: string | null): string | null {
  const parts = hopParts(hop);
  if (!parts || !key) return null;
  const sent = Buffer.from(parts.key);
  const ours = Buffer.from(key);
  return sent.length === ours.length && timingSafeEqual(sent, ours) ? parts.address : null;
}

/**
 * Puts one level's edit in CloudPanel's custom-domain vhost, or neither, with
 * the peer map Cloudflare's proxy needs, in one validated reload; false when
 * nothing changed. `mark`, while Firewall is enabled, keeps the line that
 * tells the panel who connected. A map clp-addons did not write is never
 * touched; one it wrote stays while CloudPanel's list cannot be read.
 */
export function applyCustomDomain(edit: CustomDomainEdit, options: GateOptions = {}, mark = true): boolean {
  const paths = gatePaths(options);
  const vhost = paths.customDomainVhost;
  if (edit && !existsSync(vhost)) failAction("CloudPanel's custom-domain vhost is missing");
  const proxied = edit?.kind === "domain" && edit.route === "proxied";
  return withNginxTransaction(null, { nginx: paths.nginx, systemctl: paths.systemctl }, runOf(options), (changes) => {
    const map = nginxFileChange(peerGeoPath(paths), null, paths.rootUid);
    const ours = map.backup.content === null || map.backup.content.startsWith(`${PEER_GEO_MARKER}\n`);
    if (!ours) {
      if (proxied) failAction(`${map.backup.path} was not written by clp-addons; move it away first`);
      map.content = map.backup.content;
    } else if (proxied) {
      let ranges: string[] | null = null;
      try { ranges = cloudflareList(paths); } catch (error) { if (map.backup.content === null) failAction(errorMessage(error)); }
      map.content = ranges ? peerGeo(ranges) : map.backup.content;
    }
    changes.push(map);
    if (!existsSync(vhost)) return;
    const change = nginxFileChange(vhost, null, paths.rootUid, false);
    const content = change.backup.content;
    if (content === null) return;
    let next: string;
    if (!edit) next = withoutSitesGate(content);
    else if (edit.kind === "access") {
      next = withSitesGate(content, edit.hostname, certPath(paths))
        ?? failAction(sitesGateMisfit(content, edit.hostname) ?? "CloudPanel's custom-domain vhost cannot take Cloudflare Access");
    } else {
      next = withDomainLock(content, edit.hostname, edit.route)
        ?? failAction(domainLockMisfit(content, edit.hostname) ?? "CloudPanel's custom-domain vhost cannot take Only through its domain");
    }
    change.content = mark ? withHopMark(next, hopKey(paths)) ?? withoutHopMark(next) : withoutHopMark(next);
    changes.push(change);
  }).changed;
}

/** Puts the custom domain's client-certificate check in or takes every edit out. */
export function applySitesGate(enabled: boolean, hostname: string | null, options: GateOptions = {}): boolean {
  return applyCustomDomain(enabled ? { kind: "access", hostname: hostname ?? "" } : null, options);
}

/** Puts the panel's loopback-only rule in or takes it out, tested with the panel's own config and reloaded. */
export function applyPanelGate(enabled: boolean, hostname: string | null, options: GateOptions = {}): boolean {
  const paths = gatePaths(options);
  const target = panelTarget(paths);
  if (!existsSync(target.vhost)) {
    if (enabled) failAction(`the panel's vhost ${target.vhost} is missing`);
    return false;
  }
  return withNginxTransaction(null, target.nginx, runOf(options), (changes) => {
    const change = nginxFileChange(target.vhost, null, target.uid, target.groupWritable);
    if (change.backup.content === null) return;
    change.content = enabled
      ? withPanelGate(change.backup.content, hostname ?? "") ?? failAction(panelGateMisfit(change.backup.content) ?? "the panel's vhost cannot take Panel access")
      : withoutPanelGate(change.backup.content);
    changes.push(change);
  }).changed;
}

/** 8443 as `state` has it: loopback only for its name, or open. */
function applyPanelFor(state: GateState, options: GateOptions): boolean {
  return state.on ? applyPanelGate(true, lockedHost(state), options) : applyPanelGate(false, null, options);
}

function panelDrift(paths: GatePaths, host: string): string[] {
  const target = panelTarget(paths);
  try {
    return hasPanelGate(trustedVhost(target.vhost, target.uid, target.groupWritable).content, host)
      ? [] : ["Port 8443 answers more than loopback; the next repair puts the rule back."];
  } catch (error) { return [`The panel's vhost could not be read: ${errorMessage(error)}`]; }
}

/** What is wrong with Cloudflare Access's Nginx edits on disk, while it is on. */
function nginxDrift(paths: GatePaths, state: GateState, domain: string | undefined): string[] {
  const drift: string[] = [];
  if (domain !== state.hostname) {
    drift.push(domain
      ? `CloudPanel's custom domain is now ${domain}, which Panel access refuses: the panel answers only at ${state.hostname} and through an SSH tunnel to 127.0.0.1:8443. Choose Open and then Cloudflare Access again to move it to ${domain}.`
      : `CloudPanel no longer has a custom domain; the panel answers only through an SSH tunnel to 127.0.0.1:8443.`);
  } else {
    try {
      if (!hasSitesGate(trustedVhost(paths.customDomainVhost, paths.rootUid).content, state.hostname!, certPath(paths))) {
        drift.push(`${state.hostname}'s vhost does not ask for Cloudflare's client certificate; the next repair puts it back.`);
      }
    } catch (error) { drift.push(`${state.hostname}'s vhost could not be read: ${errorMessage(error)}`); }
  }
  drift.push(...panelDrift(paths, state.hostname!));
  if (!existsSync(certPath(paths))) drift.push(`The origin-pull certificate ${certPath(paths)} is missing; Nginx will not start with Cloudflare Access's lines.`);
  return drift;
}

/** What is wrong with Only through its domain's Nginx edits on disk. */
function domainDrift(paths: GatePaths, state: GateState, current: string | undefined): string[] {
  const drift: string[] = [];
  const domain = state.domain ?? "";
  const edit = customDomainEdit(state, servedBy(paths));
  if (state.custom && current !== domain) {
    drift.push(current
      ? `CloudPanel's custom domain is now ${current}, which Panel access refuses: the panel answers only at ${domain} and through an SSH tunnel to 127.0.0.1:8443. Choose Open, through that tunnel if need be, then Only through its domain again from ${current} to move it there.`
      : `CloudPanel no longer has a custom domain; the panel answers only through an SSH tunnel to 127.0.0.1:8443.`);
  } else if (edit?.kind === "domain") {
    let ranges: string[] | null = null;
    if (edit.route === "proxied") {
      try { ranges = cloudflareList(paths); } catch (error) { drift.push(`${errorMessage(error)}.`); }
    }
    try {
      const content = trustedVhost(paths.customDomainVhost, paths.rootUid).content;
      const map = edit.route === "proxied" ? trustedVhost(peerGeoPath(paths), paths.rootUid).content : null;
      if (!hasDomainLock(content, domain, edit.route) || (ranges !== null && map !== peerGeo(ranges))) {
        drift.push(`${domain}'s vhost admits more than ${edit.route === "tunnel" ? "this server" : "Cloudflare"}; the next repair puts the rule back.`);
      }
    } catch (error) { drift.push(`${domain}'s vhost could not be read: ${errorMessage(error)}`); }
  }
  drift.push(...panelDrift(paths, domain));
  return drift;
}

// --- The certificate --------------------------------------------------------

function writeSecret(path: string, content: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, content); } finally { closeSync(fd); }
}

function removeCertificate(paths: GatePaths): void {
  rmSync(keyPath(paths), { force: true });
  rmSync(certPath(paths), { force: true });
}

/** Whether the custom-domain vhost may still ask Cloudflare for the certificate, so neither copy of it can go. */
function asksForCertificate(paths: GatePaths): boolean {
  try {
    return existsSync(paths.customDomainVhost) && trustedVhost(paths.customDomainVhost, paths.rootUid).content.includes(certPath(paths));
  } catch { return true; }
}

/** The certificate removed once the custom-domain vhost no longer asks for it, as after a rollback that could not take Access's lines out. */
function removeUnusedCertificate(paths: GatePaths): void {
  if (existsSync(certPath(paths)) && !asksForCertificate(paths)) removeCertificate(paths);
}

/** A new RSA key and self-signed client certificate, root-only. Cloudflare takes a leaf certificate, which Nginx then trusts as itself. */
function generateCertificate(paths: GatePaths, options: GateOptions): { cert: string; key: string } {
  mkdirSync(paths.certDir, { recursive: true, mode: 0o700 });
  const dir = lstatSync(paths.certDir);
  if (!dir.isDirectory() || dir.uid !== paths.rootUid || (dir.mode & 0o077) !== 0) failAction(`${paths.certDir} must be a directory only root can open`);
  removeCertificate(paths);
  const run = runOf(options);
  const generated = run(paths.openssl, ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"]);
  const key = /-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----\n?/.exec(generated.stdout)?.[0];
  if (!generated.ok || !key) failAction(`openssl could not make the origin-pull key: ${(generated.stderr || "no key in its output").trim()}`);
  writeSecret(keyPath(paths), key.endsWith("\n") ? key : `${key}\n`);
  const signed = run(paths.openssl, [
    "req", "-x509", "-new", "-key", keyPath(paths), "-days", String(CERT_DAYS), "-subj", `/CN=${CERT_NAME}`,
    "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "keyUsage=critical,digitalSignature", "-addext", "extendedKeyUsage=clientAuth",
  ]);
  const cert = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n?/.exec(signed.stdout)?.[0];
  if (!signed.ok || !cert) {
    removeCertificate(paths);
    failAction(`openssl could not make the origin-pull certificate: ${(signed.stderr || "no certificate in its output").trim()}`);
  }
  writeSecret(certPath(paths), cert.endsWith("\n") ? cert : `${cert}\n`);
  return { cert, key };
}

// --- Cloudflare -------------------------------------------------------------

function panelEmails(paths: GatePaths): string[] {
  if (!existsSync(paths.panelDb)) return [];
  const rows = withPanelDb(paths.panelDb, (db) => db.query<{ email: string | null }, string[]>(
    `SELECT email FROM user WHERE status = 1 AND role IN (${PANEL_ROLES.map(() => "?").join(", ")})`,
  ).all(...PANEL_ROLES));
  return [...new Set(rows.map((row) => String(row.email ?? "").trim().toLowerCase()).filter((email) => EMAIL_RE.test(email)))].sort();
}

export function customDomain(paths: GatePaths): string | undefined {
  return panelCustomDomain([paths.rootUid, paths.panelUid ?? panelUserUid() ?? paths.rootUid], paths.customDomain, paths.customDomainVhost);
}

interface GateCheck {
  hostname: string | null;
  /** Why the gate cannot be turned on; empty when it can. */
  problems: string[];
  notes: string[];
  emails: string[];
  found: Found | null;
  editUrl: string | null;
  connect?: boolean;
}

/**
 * Why Cloudflare Access cannot take a hostname that points at a Cloudflare
 * Tunnel, or null. Only Cloudflare's proxy presents the client certificate
 * the custom-domain vhost would ask for, so the tunnel has to go straight to
 * 8443, which a request that came through it without that vhost's mark shows.
 */
function tunnelMisfit(paths: GatePaths, hostname: string, seen: PanelSeen | null): string | null {
  const key = readHopKey(paths);
  if (seen?.host === hostname) {
    let content: string;
    try { content = trustedVhost(paths.customDomainVhost, paths.rootUid).content; } catch { return null; /* reported with the vhost */ }
    if (!key || !seen.peer || !hasHopMark(content, key)) {
      const misfit = hopMarkMisfit(content);
      return misfit ? `${misfit}, so Cloudflare Access cannot tell where ${hostname}'s Cloudflare Tunnel ends.` : NOT_MARKED;
    }
  }
  const through = seen?.host === hostname && seen.ray && seen.peer !== null && LOOPBACK.has(normalizeMappedIpv4(seen.peer));
  if (!through) return `${hostname} points at a Cloudflare Tunnel. Open this page at ${hostname} to show where the tunnel ends.`;
  return trustedHop(seen.hop, key) === null ? null
    : `${hostname}'s Cloudflare Tunnel ends at port 443, which Cloudflare Access would close to it. Point the tunnel at https://localhost:8443 with No TLS Verify on.`;
}

/** Everything turning the gate on decides from: local files, then what Cloudflare says, then how `seen` came in. Writes nothing. */
async function check(options: GateOptions, seen: PanelSeen | null): Promise<GateCheck> {
  const paths = gatePaths(options);
  const problems: string[] = [];
  const notes: string[] = [];
  const hostname = customDomain(paths) ?? null;
  const result: GateCheck = { hostname, problems, notes, emails: [], found: null, editUrl: null };
  if (!hostname) {
    problems.push("CloudPanel needs a custom domain in a Cloudflare zone. Add it in Admin → Settings.");
    return result;
  }
  try {
    const misfit = sitesGateMisfit(trustedVhost(paths.customDomainVhost, paths.rootUid).content, hostname);
    if (misfit) problems.push(`${misfit}.`);
  } catch (error) { problems.push(`CloudPanel's custom-domain vhost cannot be changed: ${errorMessage(error)}`); }
  const target = panelTarget(paths);
  try {
    const misfit = panelGateMisfit(trustedVhost(target.vhost, target.uid, target.groupWritable).content);
    if (misfit) problems.push(`${misfit[0]!.toUpperCase()}${misfit.slice(1)}.`);
  } catch (error) { problems.push(`The panel's vhost cannot be changed: ${errorMessage(error)}`); }
  try {
    result.emails = panelEmails(paths);
    if (!result.emails.length) problems.push("No active panel user has an email address for Cloudflare Access to send a code to.");
  } catch (error) { problems.push(`The panel users could not be read: ${errorMessage(error)}`); }

  const list = connections(paths);
  if (!list.length) {
    problems.push(`Needs a Cloudflare connection whose token reaches the zone of ${hostname}.`);
    return { ...result, connect: true };
  }
  const { candidates, errors } = await findZone(hostname, list, options);
  if (!candidates.length) {
    problems.push(errors.length
      ? `Cloudflare could not be read: ${errors.join("; ")}`
      : `No Cloudflare connection's token reaches a Cloudflare zone for ${hostname}.`);
    return result;
  }
  // The first connection whose token holds the gate's permissions; otherwise the first, whose lack is reported.
  const held = await Promise.allSettled(candidates.map(({ api, zone }) => missingPermissions(api, zone, GATE_PERMISSIONS)));
  const chosen = Math.max(0, held.findIndex((entry) => entry.status === "fulfilled" && !entry.value.missing.length));
  const found = candidates[chosen]!;
  const permissions = held[chosen]!;
  result.found = found;
  const { api, zone, connection } = found;
  const [records, mode] = await Promise.allSettled([api.recordsAt(zone.id, hostname), api.setting(zone.id, "ssl")]);
  let serving: { type: string; content: string }[] = [];
  if (records.status === "rejected") problems.push(`${hostname}'s records could not be read: ${errorMessage(records.reason)}`);
  else {
    const proxyable = records.value.filter((record) => ["A", "AAAA", "CNAME"].includes(record.type));
    serving = proxyable;
    if (proxyable.length) {
      if (proxyable.some((record) => !record.proxied)) problems.push(`${hostname} is not proxied through Cloudflare. Turn on the orange cloud for its record.`);
    } else if (records.value.length || hostname === zone.name) {
      // Exact records of another type at this name stop a wildcard from matching it (RFC 4592).
      problems.push(`${hostname} has no A, AAAA or CNAME record in Cloudflare.`);
    } else {
      try {
        const wildcard = wildcardSource(hostname, zone.name, await api.records(zone.id));
        const covered = wildcard ? wildcard.records.filter((record) => ["A", "AAAA", "CNAME"].includes(record.type)) : [];
        serving = covered;
        if (!covered.length) problems.push(`${hostname} has no A, AAAA or CNAME record in Cloudflare.`);
        else if (covered.some((record) => !record.proxied)) {
          problems.push(`${hostname} is covered by ${wildcard!.wildcard}, which is not proxied through Cloudflare. Turn on the orange cloud for its record.`);
        }
      } catch (error) {
        problems.push(`${hostname}'s records could not be read: ${errorMessage(error)}`);
      }
    }
  }
  // The request also shows a tunnel the record only leads to through another name.
  const throughVhost = seen?.host === hostname && seen.ray && LOOPBACK.has(trustedHop(seen.hop, readHopKey(paths)) ?? "");
  const misfit = serving.some(pointsAtTunnel) || throughVhost ? tunnelMisfit(paths, hostname, seen) : null;
  if (misfit) problems.push(misfit);
  if (permissions.status === "rejected") problems.push(`The token's permissions could not be read: ${errorMessage(permissions.reason)}`);
  else {
    const { missing, owner } = permissions.value;
    result.editUrl = tokenEditUrl(owner);
    if (missing.length) problems.push(lacksText(connection.label, missing));
  }
  if (mode.status === "rejected") {
    notes.push(`The zone's SSL mode could not be read; it must be Full or Full (strict), or the panel stops answering at ${hostname}.`);
  } else if (mode.value === "off" || mode.value === "flexible") {
    problems.push(`Zone ${zone.name} uses SSL mode ${mode.value === "off" ? "Off" : "Flexible"}, so Cloudflare reaches this server over plain HTTP. Set it to Full (strict).`);
  }
  return result;
}

// --- Turning it on and off --------------------------------------------------

/** A labelled list in a review, such as what changes or who can sign in. */
export interface ReviewList { label: string; items: string[] }

/** What a Panel access change would do, in the sections the cloud firewall review has. */
export interface GateReview {
  title: string;
  /** One short sentence: how this page came in, or what the level does. */
  text: string;
  lists: ReviewList[];
  /** What the level still lets through. */
  warnings: string[];
  /** How to get back in, or empty when nothing closes. */
  wayBack: string;
  confirmLabel: string;
  danger: boolean;
  digest: string;
}

/** Hetzner or netcup where port 8443 follows Panel access: `on` has the addon's firewall on, `closed` holds 8443 closed for a locked level. */
export interface PanelFollowers { on: string[]; closed: string[] }

const NO_FOLLOWERS: PanelFollowers = { on: [], closed: [] };
const WHAT_CHANGES = "What changes";

/** The digest covers `facts` too, such as level 2's way in, which two reviews can share every sentence without. */
export function reviewOf(enabled: boolean, fields: Omit<GateReview, "digest">, facts?: unknown): GateReview {
  return { ...fields, digest: jsonHash({ enabled, ...fields, ...facts === undefined ? {} : { facts } }).slice(0, 32) };
}

/** Where an operator deletes what the gate made, when its token cannot. */
const LEFTOVER_BY_HAND = (hostname: string | undefined) => `If the Cloudflare connection's token can no longer delete them, delete the Access applications and policies named ${hostname ? `“${markerFor(hostname)}” and “${acmeMarkerFor(hostname)}”` : "with “(clp-addons panel gate)” in them"} under Zero Trust → Access, and the certificate under SSL/TLS → Origin Server → Authenticated Origin Pulls for that hostname, in Cloudflare's dashboard.`;

function leftoverText(state: GateState): string {
  const what = [
    state.appId || state.acmeAppId ? "Access applications" : "", state.policyId || state.acmePolicyId ? "Access policies" : "",
    state.certId ? "origin-pull certificate" : "",
  ].filter(Boolean);
  return `Cloudflare still has Cloudflare Access's ${what.join(", ")}${state.hostname ? ` for ${state.hostname}` : ""}. Access still asks for a sign-in there, which nothing at this server enforces any more. While Firewall is enabled, its next repair (clp-addons repair firewall) deletes them.`;
}

const WAY_BACK = "Shut out? Over SSH, tunnel to 127.0.0.1:8443, or run clp-addons firewall panel-gate off as root.";

/** The gate locks this process holds, so a change that holds one across Hetzner and netcup takes it once. */
const gateLocksHeld = new Set<string>();
const GATE_BUSY = "another Panel access change is running";

async function withGateLock<T>(paths: GatePaths, body: () => Promise<T>): Promise<T> {
  if (gateLocksHeld.has(paths.lockFile)) return body();
  return withFileLock(paths.lockFile, 300, GATE_BUSY, async () => {
    gateLocksHeld.add(paths.lockFile);
    try { return await body(); } finally { gateLocksHeld.delete(paths.lockFile); }
  });
}

function withGateLockSync<T>(paths: GatePaths, body: () => T): T {
  if (gateLocksHeld.has(paths.lockFile)) return body();
  return withFileLockSync(paths.lockFile, 300, GATE_BUSY, () => {
    gateLocksHeld.add(paths.lockFile);
    try { return body(); } finally { gateLocksHeld.delete(paths.lockFile); }
  });
}

/**
 * For anything that edits the Nginx files: the platform's operation lock,
 * which repair and cli/inject.ts hold while they rewrite the panel's vhost,
 * then the gate's, in that order. A process already holding the operation
 * lock, such as repair, goes straight on.
 */
async function withNginxLocks<T>(paths: GatePaths, operation: string, body: () => Promise<T>): Promise<T> {
  return withOperationLock(operation, () => withGateLock(paths, body), { lockDir: paths.operationLockDir, timeoutSeconds: 200 });
}

function withNginxLocksSync<T>(paths: GatePaths, operation: string, body: () => T): T {
  return withOperationLockSync(operation, () => withGateLockSync(paths, body), { lockDir: paths.operationLockDir, timeoutSeconds: 200 });
}

/**
 * The operation lock and then the gate's, held by a gate change until 8443 at
 * Hetzner and netcup follows it, and by a confirmed sites switch, so the gate
 * stays as each read it. Hetzner's and netcup's own locks come after these.
 */
export function withPanelGateLocks<T>(operation: string, body: () => Promise<T>, options: GateOptions = {}): Promise<T> {
  return withNginxLocks(gatePaths(options), operation, body);
}

/** The gate's lock alone, for the pass repair queues, which edits no Nginx file: Panel access stays as `body` reads it. */
export function withPanelGateLock<T>(body: () => Promise<T>, options: GateOptions = {}): Promise<T> {
  return withGateLock(gatePaths(options), body);
}

/** Waits until Cloudflare presents the certificate for the hostname; Nginx must not ask for it sooner. */
async function waitDeployed(api: CloudflareApi, zoneId: string, hostname: string, certId: string, options: GateOptions): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = options.now ?? Date.now;
  const deadline = now() + DEPLOY_WAIT_MS;
  let polls = 0;
  for (;;) {
    let auth = null;
    try {
      auth = await api.hostnameAuth(zoneId, hostname);
    } catch (error) {
      // A rate limit, a 5xx or a dropped connection is asked again until the deadline.
      if (!(error instanceof ProviderError) || (error.status !== 0 && error.status !== 429 && error.status < 500)) throw error;
    }
    if (auth?.certId === certId && auth.enabled === true && auth.status === "active" && (!auth.certStatus || auth.certStatus === "active")) return;
    if (auth && /timed_out/.test(`${auth.status} ${auth.certStatus}`)) failAction("Cloudflare timed out deploying the origin-pull certificate; try again");
    // Polls are counted too, so a clock that does not move still ends the wait.
    if (now() >= deadline || ++polls > DEPLOY_WAIT_MS / DEPLOY_POLL_MS) {
      failAction("Cloudflare has not finished deploying the origin-pull certificate; try again in a few minutes");
    }
    await sleep(DEPLOY_POLL_MS);
  }
}

async function ensureIdentityProvider(api: CloudflareApi, accountId: string): Promise<string> {
  const existing = (await api.identityProviders(accountId)).find((idp) => idp.type === "onetimepin");
  return existing?.id ?? api.createIdentityProvider(accountId, "One-time PIN", "onetimepin");
}

const ACME_PATH = "/.well-known/acme-challenge";
const acmeMarkerFor = (hostname: string) => `${markerFor(hostname)}: Let's Encrypt`;

function acmeAppBody(hostname: string, policyId: string): Record<string, unknown> {
  return {
    name: acmeMarkerFor(hostname), domain: `${hostname}${ACME_PATH}`, type: "self_hosted",
    app_launcher_visible: false, policies: [{ id: policyId, precedence: 1 }],
  };
}

function appBody(hostname: string, idp: string, policyId: string): Record<string, unknown> {
  return {
    name: markerFor(hostname), domain: hostname, type: "self_hosted", session_duration: "24h",
    allowed_idps: [idp], auto_redirect_to_identity: true, app_launcher_visible: false,
    policies: [{ id: policyId, precedence: 1 }],
  };
}

function leftIn(state: GateState): boolean {
  return Boolean(state.certId || state.appId || state.policyId || state.acmeAppId || state.acmePolicyId);
}

/** `run` may return what it left undone without failing; a step that `stops` keeps every later step from running when it fails, and says why. */
export type Undo = { label: string; run: () => Promise<unknown> | unknown; stops?: string };

export async function unwind(undo: Undo[]): Promise<string[]> {
  const failures: string[] = [];
  const steps = undo.reverse();
  for (const [index, step] of steps.entries()) {
    try {
      const left = await step.run();
      if (typeof left === "string") failures.push(`${step.label}: ${left}`);
    } catch (error) {
      failures.push(`${step.label}: ${errorMessage(error)}`);
      if (step.stops) {
        failures.push(`kept, as ${step.stops}: ${steps.slice(index + 1).map((later) => later.label).join(", ")}`);
        break;
      }
    }
  }
  return failures;
}

/** Cloudflare Access on, from `base`, which a failure puts back: Open, or Only through its domain. */
async function turnOn(paths: GatePaths, base: GateState, found: Found, hostname: string, emails: string[], options: GateOptions): Promise<void> {
  const { api, zone, connection } = found;
  const accountId = zone.account.id;
  const state: GateState = { ...base, hostname, zoneId: zone.id, accountId, connectionId: connection.id, leftover: true };
  const undo: Undo[] = [];
  const save = () => writeGate(paths, state);
  const marker = markerFor(hostname);
  // Each undo is registered before its call, so a change Cloudflare made but whose reply was lost is still undone.
  try {
    const { cert, key } = generateCertificate(paths, options);
    undo.push({ label: "origin-pull certificate files", run: () => removeCertificate(paths) });
    undo.push({
      label: "Cloudflare origin-pull certificate",
      run: async () => {
        const ids = state.certId ? [state.certId]
          : (await api.hostnameCertificates(zone.id)).filter((entry) => entry.certificate.trim() === cert.trim()).map((entry) => entry.id);
        for (const id of ids) await api.deleteHostnameCertificate(zone.id, id);
        delete state.certId;
      },
    });
    state.certId = (await api.uploadHostnameCertificate(zone.id, cert, key)).id;
    save();
    const certId = state.certId;
    undo.push({
      label: "origin pulls for the hostname",
      run: async () => {
        const auth = await api.hostnameAuth(zone.id, hostname);
        if (auth?.certId === certId) await api.setHostnameAuth(zone.id, hostname, certId, null);
      },
    });
    await api.setHostnameAuth(zone.id, hostname, certId, true);
    await waitDeployed(api, zone.id, hostname, certId, options);

    const ensureAccessPair = async (spec: {
      policyLabel: string;
      appLabel: string;
      marker: string;
      domain: string;
      policyField: "policyId" | "acmePolicyId";
      appField: "appId" | "acmeAppId";
      ensurePolicy: () => Promise<{ id: string }>;
      buildApp: (policyId: string) => Record<string, unknown>;
    }) => {
      undo.push({
        label: spec.policyLabel,
        run: async () => {
          const id = state[spec.policyField] ?? (await api.accessPolicies(accountId)).find((entry) => entry.name === spec.marker)?.id;
          if (id) await api.deleteAccessPolicy(accountId, id);
          delete state[spec.policyField];
        },
      });
      const policy = await spec.ensurePolicy();
      state[spec.policyField] = policy.id;
      save();
      undo.push({
        label: spec.appLabel,
        run: async () => {
          const id = state[spec.appField] ?? (await api.accessApps(accountId, spec.domain)).find((entry) => entry.domain === spec.domain && entry.name === spec.marker)?.id;
          if (id) await api.deleteAccessApp(accountId, id);
          delete state[spec.appField];
        },
      });
      const existingApp = (await api.accessApps(accountId, spec.domain)).find((entry) => entry.domain === spec.domain && entry.name === spec.marker);
      if (existingApp) {
        state[spec.appField] = existingApp.id;
        save();
      }
      const body = spec.buildApp(policy.id);
      const app = existingApp ? await api.updateAccessApp(accountId, existingApp.id, body) : await api.createAccessApp(accountId, body);
      state[spec.appField] = app.id;
      save();
    };

    const idp = await ensureIdentityProvider(api, accountId);
    await ensureAccessPair({
      policyLabel: "Access policy", appLabel: "Access application", marker, domain: hostname,
      policyField: "policyId", appField: "appId",
      ensurePolicy: async () => {
        const policy = (await api.accessPolicies(accountId)).find((entry) => entry.name === marker)
          ?? await api.createAccessPolicy(accountId, marker, emails);
        if (policy.emails.join() !== emails.join()) await api.updateAccessPolicy(accountId, policy.id, marker, emails);
        return policy;
      },
      buildApp: (policyId) => appBody(hostname, idp, policyId),
    });

    // Let's Encrypt renews the custom domain's certificate over HTTP-01, which Access would otherwise turn away.
    const acmeMarker = acmeMarkerFor(hostname);
    await ensureAccessPair({
      policyLabel: "Let's Encrypt bypass policy", appLabel: "Let's Encrypt bypass application",
      marker: acmeMarker, domain: `${hostname}${ACME_PATH}`,
      policyField: "acmePolicyId", appField: "acmeAppId",
      ensurePolicy: async () => (await api.accessPolicies(accountId)).find((entry) => entry.name === acmeMarker && entry.decision === "bypass")
        ?? api.createBypassPolicy(accountId, acmeMarker),
      buildApp: (policyId) => acmeAppBody(hostname, policyId),
    });

    undo.push({
      label: `${hostname}'s vhost`,
      // Until the earlier level's lines are back, Access's check stays, never no rule, so nothing after may delete what it asks for.
      stops: "that vhost may still ask for the certificate",
      run: () => applyCustomDomain(customDomainEdit(base, servedBy(paths)), options),
    });
    applySitesGate(true, hostname, options);
    undo.push({ label: "the panel's vhost", run: () => applyPanelFor(base, options) });
    applyPanelGate(true, hostname, options);
    writeGate(paths, { ...withoutDomain(state), on: true, leftover: undefined, drift: [], lacking: undefined, checkedAt: new Date((options.now ?? Date.now)()).toISOString() });
  } catch (error) {
    const failures = await unwind(undo);
    state.leftover = leftIn(state) || undefined;
    try { writeGate(paths, state); } catch (saveError) { failures.push(`gate state: ${errorMessage(saveError)}`); }
    const reason = errorMessage(error).replace(/\.$/, "");
    failAction(failures.length
      ? `Cloudflare Access could not be turned on: ${reason}. Undoing it did not finish, so this is left: ${failures.join("; ")}.${state.leftover ? " Repair deletes what Cloudflare still has." : ""} An SSH tunnel to 127.0.0.1:8443 reaches the panel, and clp-addons firewall panel-gate off takes any Nginx line left out.`
      : `Cloudflare Access could not be turned on: ${reason}. Everything it had done is undone.`);
  }
}

const gateConnection = (paths: GatePaths, state: GateState, options: GateOptions) =>
  connectionFor(state, KEEP_PERMISSIONS, connections(paths), options);

/** Deletes what Cloudflare still has of the gate; what fails stays recorded for the next repair. */
async function cleanUpCloudflare(
  paths: GatePaths, state: GateState, options: GateOptions, found?: Awaited<ReturnType<typeof gateConnection>>,
): Promise<string[]> {
  if (!leftIn(state)) {
    if (state.leftover) writeGate(paths, { ...state, leftover: undefined });
    return [];
  }
  const reached = found ?? await gateConnection(paths, state, options);
  if (!("api" in reached) || !state.zoneId || !state.accountId) {
    if ("unanswered" in reached && reached.unanswered) return [reached.unanswered];
    return ["lacks" in reached && reached.lacks ? `no Cloudflare connection for that zone holds ${reached.lacks.join(" and ")}` : "no Cloudflare connection reaches the zone they are in"];
  }
  const { api } = reached;
  const failures: string[] = [];
  let unanswered = false;
  const step = async (label: string, run: () => Promise<unknown>, done: () => void = () => {}): Promise<boolean> => {
    if (unanswered) return false;
    try { await run(); done(); return true; }
    catch (error) {
      failures.push(`${label}: ${errorMessage(error)}`);
      unanswered = error instanceof ProviderError && error.status === 0;
      return false;
    }
  };
  // A run cut off right after making an application saved its policy alone, which Cloudflare keeps while the application uses it.
  const unsaved = async (domain: string, name: string) =>
    (await api.accessApps(state.accountId!, domain)).find((entry) => entry.domain === domain && entry.name === name)?.id;
  const { hostname } = state;
  const acmeKnown = !hostname || !state.acmePolicyId || await step("Let's Encrypt bypass application", async () => {
    state.acmeAppId ??= await unsaved(`${hostname}${ACME_PATH}`, acmeMarkerFor(hostname));
  });
  const appKnown = !hostname || !state.policyId || await step("Access application", async () => { state.appId ??= await unsaved(hostname, markerFor(hostname)); });
  if (state.acmeAppId) await step("Let's Encrypt bypass application", () => api.deleteAccessApp(state.accountId!, state.acmeAppId!), () => { delete state.acmeAppId; });
  if (state.acmePolicyId && acmeKnown && !state.acmeAppId) {
    await step("Let's Encrypt bypass policy", () => api.deleteAccessPolicy(state.accountId!, state.acmePolicyId!), () => { delete state.acmePolicyId; });
  }
  if (state.appId) await step("Access application", () => api.deleteAccessApp(state.accountId!, state.appId!), () => { delete state.appId; });
  if (state.policyId && appKnown && !state.appId) await step("Access policy", () => api.deleteAccessPolicy(state.accountId!, state.policyId!), () => { delete state.policyId; });
  if (state.certId && state.hostname && asksForCertificate(paths)) {
    failures.push("origin pulls: kept, as the custom domain's vhost still asks for the certificate");
  } else if (state.certId && state.hostname) {
    await step("origin pulls", async () => {
      const auth = await api.hostnameAuth(state.zoneId!, state.hostname!);
      if (auth?.certId === state.certId) await api.setHostnameAuth(state.zoneId!, state.hostname!, state.certId!, null);
      await api.deleteHostnameCertificate(state.zoneId!, state.certId!);
    }, () => { delete state.certId; });
  }
  state.leftover = leftIn(state) || undefined;
  writeGate(paths, state);
  return failures;
}

/** Takes every Nginx part out, panel first, without asking Cloudflare anything. */
function nginxOff(paths: GatePaths, options: GateOptions): void {
  applyPanelGate(false, null, options);
  applyCustomDomain(null, options);
  removeCertificate(paths);
}

const openState = (state: GateState): GateState =>
  ({ ...withoutDomain(state), on: false, leftover: leftIn(state) || undefined, drift: undefined, lacking: undefined, checkedAt: undefined });

/**
 * The way back in: 8443 opened, then the custom-domain vhost's lines taken
 * out, which stay while 8443 stays locked. Open is written once 8443 answers
 * again; the certificate stays while the vhost may still ask for it. `mark` as
 * for `applyCustomDomain`.
 */
function openLocally(paths: GatePaths, state: GateState, options: GateOptions, mark: boolean): { opened: boolean; changed: boolean; failures: string[] } {
  const failures: string[] = [];
  let opened = true;
  let cleared = true;
  let changed = false;
  try { changed = applyPanelGate(false, null, options); }
  catch (error) { opened = false; failures.push(`the panel's vhost: ${errorMessage(error).replace(/\.$/, "")}`); }
  if (!opened) return { opened, changed, failures };
  try { changed = applyCustomDomain(null, options, mark) || changed; }
  catch (error) { cleared = false; failures.push(`the custom domain's vhost: ${errorMessage(error).replace(/\.$/, "")}`); }
  if (state.on || leftIn(state)) writeGate(paths, openState(state));
  if (cleared) removeCertificate(paths);
  return { opened, changed, failures };
}

export type GateReply = { review: GateReview } | { notice: string };

const NOT_THROUGH_DOMAIN = "Open this page at the panel's domain to choose Only through its domain: only a request that came in through the domain shows that it reaches this panel.";
const STRAIGHT_TO_8443 = "This page came straight to port 8443, which Only through its domain closes to everything outside this server. Open it through CloudPanel's custom domain or a Cloudflare Tunnel to choose this.";
const NOT_MARKED = "This page did not show which address reached the panel. Run clp-addons repair as root, then reload this page.";
const OTHER_FORWARDER = "This page came through something on this server other than CloudPanel's custom domain or a Cloudflare Tunnel, which Only through its domain cannot tell apart.";

/** Level 2 as the request that asks for it came in: its host, how it came, and whether that host is CloudPanel's custom domain. */
export interface DomainPlan { domain: string; route: PanelRoute; custom: boolean }

/**
 * The way in, read from the addresses that connected to the panel's Nginx and
 * to CloudPanel's custom-domain vhost, each set by Nginx in place of whatever
 * the client sent; or why this request cannot lock to it. Only a request
 * from this server itself can be locked to, and a custom-domain vhost must
 * mark its hop first, so a request without the mark came straight to 8443.
 * CF-Ray tells a Cloudflare Tunnel from another forwarder on this server, and
 * Cloudflare's proxy is told only by its address.
 */
function readPlan(paths: GatePaths, seen: PanelSeen | null): DomainPlan | string {
  if (!seen?.host) return NOT_THROUGH_DOMAIN;
  if (!seen.peer) return NOT_MARKED;
  if (!LOOPBACK.has(normalizeMappedIpv4(seen.peer))) return STRAIGHT_TO_8443;
  const domain = seen.host;
  const custom = customDomain(paths) === domain;
  const key = readHopKey(paths);
  if (existsSync(paths.customDomainVhost)) {
    let content: string;
    try { content = trustedVhost(paths.customDomainVhost, paths.rootUid).content; }
    catch (error) { return `CloudPanel's custom-domain vhost cannot be read: ${errorMessage(error)}`; }
    if (!key || !hasHopMark(content, key)) {
      const misfit = hopMarkMisfit(content);
      return misfit ? `${misfit}, so Only through its domain cannot tell how this page came in.` : NOT_MARKED;
    }
  }
  // Only the vhost knows the key, so a hop sent through anything else, a tunnel straight to 8443 included, counts for nothing.
  const hop = trustedHop(seen.hop, key);
  if (!custom) {
    if (hop) return `This page came through CloudPanel's custom-domain vhost at ${domain}, which is not the name it serves.`;
    return { domain, route: seen.ray ? "tunnel" : "direct", custom };
  }
  if (!hop || LOOPBACK.has(hop)) return seen.ray ? { domain, route: "tunnel", custom } : OTHER_FORWARDER;
  const from = parseCidr(hop);
  if (!from) return `This page came through ${hop}, an address Only through its domain cannot read.`;
  let ranges: string[];
  try { ranges = cloudflareList(paths); } catch (error) { return `${errorMessage(error)}.`; }
  const cloudflare = ranges.some((range) => contains(parseCidr(range)!, from));
  return { domain, route: cloudflare ? "proxied" : "direct", custom };
}

/** What keeps Only through its domain from any request: the panel's own vhost. */
function domainProblems(paths: GatePaths): string[] {
  const target = panelTarget(paths);
  try {
    const misfit = panelGateMisfit(trustedVhost(target.vhost, target.uid, target.groupWritable).content);
    return misfit ? [`${misfit[0]!.toUpperCase()}${misfit.slice(1)}.`] : [];
  } catch (error) { return [`The panel's vhost cannot be changed: ${errorMessage(error)}`]; }
}

/** Refused unless the request came in at a domain, which proves it reaches this panel, the way in can be read, and the vhosts can take the lock. */
function planDomain(paths: GatePaths, seen: PanelSeen | null): DomainPlan {
  const plan = readPlan(paths, seen);
  if (typeof plan === "string") failAction(plan);
  const problems = domainProblems(paths);
  if (plan.custom && plan.route !== "direct") {
    try {
      const misfit = domainLockMisfit(trustedVhost(paths.customDomainVhost, paths.rootUid).content, plan.domain);
      if (misfit) problems.push(`${misfit}.`);
    } catch (error) { problems.push(`CloudPanel's custom-domain vhost cannot be changed: ${errorMessage(error)}`); }
  }
  if (problems.length) failAction(`Only through its domain cannot be turned on yet. ${problems.join(" ")}`);
  return plan;
}

/** A change that admits more than Panel access does now needs the session's fresh second factor, as switching a protection off does. */
function refuseWithoutStepUp(options: GateOptions): void {
  const held = stepUpHeld(options.env ?? process.env);
  if (held) throw held;
}

const CAME_THROUGH: Record<PanelRoute, string> = {
  tunnel: "This page came through a Cloudflare Tunnel.",
  proxied: "This page came through Cloudflare's proxy.",
  direct: "This page came straight to this server, not through Cloudflare.",
};

/** Where the sign-in answers once Only through its domain is on, and what still gets there. */
function domainLines(plan: DomainPlan): { answers: string; warnings: string[] } {
  const at = `The sign-in answers only at https://${plan.domain}`;
  if (plan.route === "direct") return { answers: `${at}.`, warnings: ["Anyone who knows the name can still reach the sign-in."] };
  if (!plan.custom) return { answers: `${at}.`, warnings: [`Who reaches ${plan.domain} is up to the tunnel or proxy that forwards it here.`] };
  if (plan.route === "tunnel") return { answers: `${at}, through that tunnel.`, warnings: [] };
  return {
    answers: `${at}, and only from Cloudflare's addresses.`,
    warnings: ["Any Cloudflare account can send traffic from those addresses, so Cloudflare Access is stricter."],
  };
}

const namesOf = (names: string[]) => names.join(" and ");

/** Exported, like the two below, for the UI preview, which shows the reviews root sends. */
export function openReview(state: GateState, followers: PanelFollowers): GateReview {
  const current = levelOf(state);
  const locked = current === "domain" && state.custom && state.route !== "direct";
  return reviewOf(false, {
    title: "Set Panel access to Open?",
    text: "Anyone who can reach this server can open the panel's sign-in again.",
    lists: [{
      label: WHAT_CHANGES,
      items: [
        "The server's IP on port 8443 answers again.",
        ...current === "access" && state.hostname ? [`https://${state.hostname} no longer asks for a Cloudflare Access sign-in.`] : [],
        ...current === "access" ? ["Firewall deletes Cloudflare Access's applications and certificate from Cloudflare, and repair retries what fails."] : [],
        ...locked ? [`https://${state.domain} takes connections from anywhere again.`] : [],
        // The operator's own rule for 8443 there, if any, still decides it; Firewall never widens one.
        ...followers.closed.length ? [`Port 8443 at ${namesOf(followers.closed)} answers anyone again, unless a rule of your own there decides who reaches it.`] : [],
      ],
    }],
    warnings: [], wayBack: "", confirmLabel: "Set to Open", danger: false,
  });
}

export function domainReview(state: GateState, plan: DomainPlan, other: string | undefined, followers: PanelFollowers): GateReview {
  const current = levelOf(state);
  const { answers, warnings } = domainLines(plan);
  return reviewOf(true, {
    title: `Allow the panel only at ${plan.domain}?`,
    text: CAME_THROUGH[plan.route],
    lists: [{
      label: WHAT_CHANGES,
      items: [
        ...current === "access" ? ["Cloudflare Access turns off, and its applications and certificate are deleted from Cloudflare."] : [],
        ...current === "domain" ? [`Until now the sign-in answered only ${lowerFirst(routeText(state.route ?? "direct", state.domain ?? ""))}.`] : [],
        answers,
        "The server's IP on port 8443 stops answering.",
        ...other && other !== plan.domain ? [`CloudPanel's custom domain ${other} stops answering too.`] : [],
        ...current === "open" && followers.on.length ? [`Port 8443 closes at ${namesOf(followers.on)} too.`] : [],
      ],
    }],
    warnings, wayBack: WAY_BACK, confirmLabel: current === "open" ? "Turn on" : "Apply", danger: false,
  }, plan);
}

export function accessReview(state: GateState, hostname: string, emails: string[], notes: string[], followers: PanelFollowers): GateReview {
  const current = levelOf(state);
  return reviewOf(true, {
    title: "Turn on Cloudflare Access?",
    text: "Cloudflare Access emails a one-time code to a panel user before the sign-in shows.",
    lists: [
      {
        label: WHAT_CHANGES,
        items: [
          ...state.leftover && leftIn(state) ? [`Firewall first deletes what an earlier Cloudflare Access left in Cloudflare${state.hostname ? ` for ${state.hostname}` : ""}.`] : [],
          ...current === "domain" ? [`It replaces Only through its domain at ${state.domain}.`] : [],
          `The sign-in answers only at https://${hostname}, through Cloudflare.`,
          "The server's IP on port 8443 stops answering.",
          "A custom domain CloudPanel gets later is refused until you choose Open and then Cloudflare Access again.",
          ...current === "open" && followers.on.length ? [`Port 8443 closes at ${namesOf(followers.on)} too.`] : [],
        ],
      },
      { label: "Who can get a code", items: emails },
    ],
    warnings: notes, wayBack: WAY_BACK, confirmLabel: "Turn on", danger: false,
  });
}

/** The switch: Open, Only through its domain or Cloudflare Access. Each refusal is decided here; the page only shows the review and sends back its digest. */
export async function setPanelGate(
  level: PanelLevel, confirm: unknown, options: GateOptions = {}, seen: PanelSeen | null = null, followers: PanelFollowers = NO_FOLLOWERS,
): Promise<GateReply> {
  const paths = gatePaths(options);
  // The review changes nothing; only a confirmed change takes the operation lock as well.
  if (typeof confirm !== "string") return withGateLock(paths, () => switchGate(paths, level, null, seen, followers, options));
  return withNginxLocks(paths, "panel gate", () => switchGate(paths, level, confirm, seen, followers, options));
}

/** Whether someone else's certificate is in use for the hostname. One of the addon's own can be left when a gate's state was lost, or one Cloudflare no longer has. */
async function foreignCertificate(api: CloudflareApi, zoneId: string, hostname: string, ownId: string | undefined): Promise<boolean> {
  const auth = await api.hostnameAuth(zoneId, hostname);
  if (!auth?.certId || auth.enabled === null || auth.certId === ownId || GONE.test(auth.status) || GONE.test(auth.certStatus)) return false;
  const found = (await api.hostnameCertificates(zoneId)).find((entry) => entry.id === auth.certId);
  if (!found) return false;
  try { return new X509Certificate(found.certificate).subject !== `CN=${CERT_NAME}`; } catch { return true; }
}

async function switchGate(
  paths: GatePaths, level: PanelLevel, confirm: string | null, seen: PanelSeen | null, followers: PanelFollowers, options: GateOptions,
): Promise<GateReply> {
  const state = readGate(paths);
  const current = levelOf(state);
  if (level === "open") return switchOpen(paths, state, confirm, followers, options);
  if (level === "domain") return switchDomain(paths, state, planDomain(paths, seen), confirm, followers, options);
  if (current === "access") return { notice: "Cloudflare Access is already on." };
  const found = await check(options, seen);
  if (found.problems.length) failAction(`Cloudflare Access cannot be turned on yet. ${found.problems.join(" ")}`);
  const hostname = found.hostname!;
  if (current === "domain" && state.domain !== hostname) refuseWithoutStepUp(options);
  const { api, zone } = found.found!;
  if (await foreignCertificate(api, zone.id, hostname, state.certId)) {
    failAction(`${hostname} already has an origin-pull certificate of its own in Cloudflare, which Cloudflare Access would replace. Remove it from the hostname first, if nothing else needs it.`);
  }
  const review = accessReview(state, hostname, found.emails, found.notes, followers);
  if (confirm !== review.digest) return { review };
  if (state.leftover) {
    // Open has nothing that asks for a certificate; level 2 is put back as it is, without Access's lines.
    if (current === "open") nginxOff(paths, options);
    else applyCustomDomain(customDomainEdit(state, servedBy(paths)), options);
    // Turning on starts a new record, so what an earlier gate left must be gone from Cloudflare first.
    const failures = await cleanUpCloudflare(paths, state, options);
    if (failures.length) {
      failAction(`Cloudflare still has the Access application or origin-pull certificate of an earlier Cloudflare Access, which could not be deleted: ${failures.join("; ")}. ${LEFTOVER_BY_HAND(state.hostname)}`);
    }
  }
  await turnOn(paths, state, found.found!, hostname, found.emails, options);
  return { notice: `Cloudflare Access is on. CloudPanel answers only at https://${hostname}, after a Cloudflare Access sign-in.` };
}

async function switchOpen(paths: GatePaths, state: GateState, confirm: string | null, followers: PanelFollowers, options: GateOptions): Promise<GateReply> {
  const current = levelOf(state);
  if (current === "open") return { notice: "Panel access is already Open." };
  refuseWithoutStepUp(options);
  const review = openReview(state, followers);
  if (confirm !== review.digest) return { review };
  applyPanelGate(false, null, options);
  try {
    applyCustomDomain(null, options);
  } catch (error) {
    const reason = errorMessage(error).replace(/\.$/, "");
    try { applyPanelFor(state, options); } catch (undoError) {
      // 8443 answers again, so Open is in force; the vhost keeps its lines, and they their certificate, until repair.
      writeGate(paths, openState(state));
      failAction(`Panel access is Open on this server, but the custom domain's vhost keeps its lines: ${reason}. Repair takes them out. Putting port 8443 back did not finish either: ${errorMessage(undoError)}`);
    }
    failAction(`Panel access could not be set to Open: ${reason}. Port 8443 is locked again.`);
  }
  const next = openState(state);
  writeGate(paths, next);
  removeCertificate(paths);
  const failures = next.leftover ? await cleanUpCloudflare(paths, next, options) : [];
  return {
    notice: failures.length
      ? `Panel access is Open on this server. Cloudflare still has some of Cloudflare Access, which the next repair deletes: ${failures.join("; ")}`
      : "Panel access is Open.",
  };
}

async function switchDomain(
  paths: GatePaths, state: GateState, plan: DomainPlan, confirm: string | null, followers: PanelFollowers, options: GateOptions,
): Promise<GateReply> {
  const current = levelOf(state);
  const line = routeText(plan.route, plan.domain);
  if (current === "domain" && state.domain === plan.domain && state.route === plan.route && Boolean(state.custom) === plan.custom) {
    return { notice: `Only through its domain is already on: ${lowerFirst(line)}.` };
  }
  // Moving the locked name shuts out whoever used the old one, so it needs step-up as admitting more does.
  const moved = state.on && lockedHost(state) !== plan.domain;
  // The lock in force, which may be stricter than the one chosen once CloudPanel serves its name.
  const enforced = customDomainEdit(state, servedBy(paths));
  const held = Math.max(strength(current, state.route ?? null, Boolean(state.custom)), enforced?.kind === "domain" ? strength("domain", enforced.route, true) : 0);
  const weaker = strength("domain", plan.route, plan.custom) < held;
  if (weaker || moved) refuseWithoutStepUp(options);
  const review = domainReview(state, plan, customDomain(paths), followers);
  if (confirm !== review.digest) return { review };
  const next: GateState = {
    ...state, on: true, level: "domain", domain: plan.domain, route: plan.route, custom: plan.custom,
    leftover: leftIn(state) || undefined, drift: undefined, lacking: undefined, checkedAt: undefined,
  };
  // 8443 first, so no name but the domain gets in while the custom domain's vhost changes.
  applyPanelGate(true, plan.domain, options);
  try {
    applyCustomDomain(customDomainEdit(next, servedBy(paths)), options);
  } catch (error) {
    const failures: string[] = [];
    try { applyPanelFor(state, options); } catch (undoError) { failures.push(`the panel's vhost: ${errorMessage(undoError)}`); }
    failAction(`Only through its domain could not be turned on: ${errorMessage(error).replace(/\.$/, "")}.${failures.length ? ` Putting port 8443 back did not finish: ${failures.join("; ")}. clp-addons firewall panel-gate off sets Panel access to Open.` : ""}`);
  }
  writeGate(paths, next);
  if (current === "access") removeCertificate(paths);
  const failures = current === "access" && next.leftover ? await cleanUpCloudflare(paths, next, options) : [];
  return {
    notice: [
      `Only through its domain is on: ${lowerFirst(line)}.`,
      ...failures.length ? [`Cloudflare still has some of Cloudflare Access, which the next repair deletes: ${failures.join("; ")}`] : [],
    ].join(" "),
  };
}

const lowerFirst = (text: string) => `${text[0]!.toLowerCase()}${text.slice(1)}`;

/** `clp-addons firewall panel-gate off`: the way back in when Cloudflare is the problem. Leaves Cloudflare's objects for repair to delete. */
export async function panelGateOffLocally(options: GateOptions = {}): Promise<string> {
  const paths = gatePaths(options);
  return withNginxLocks(paths, "firewall panel-gate off", async () => {
    const state = readGate(paths);
    const { opened, changed, failures } = openLocally(paths, state, options, true);
    if (!opened) failAction(`Port 8443 could not be opened, so Panel access stays as it was: ${failures.join("; ")}`);
    const cloudflare = leftIn(state) ? ` ${leftoverText(state)} ${LEFTOVER_BY_HAND(state.hostname)}` : "";
    const kept = failures.length ? ` Its lines could not be taken out of ${failures.join("; ")}; repair tries again.` : "";
    if (state.on) {
      const domain = state.level === "domain" ? state.domain : state.hostname;
      return `Panel access is Open on this server: port 8443 answers any address again${domain && !failures.length ? `, and ${domain} admits anyone again` : ""}.${kept}${cloudflare}`;
    }
    return `Panel access was already Open.${changed ? " Nginx lines it had left were removed." : ""}${kept}${cloudflare}`;
  });
}

// --- Keeping it --------------------------------------------------------------

/**
 * The Nginx parts put back as the level in force has them, for the anchor
 * watcher, which also sees CloudPanel rewrite its custom-domain vhost and its
 * list of Cloudflare's ranges, and repair. It never picks another level or
 * way in, and touches no custom-domain vhost once CloudPanel moved that
 * domain. At Open it keeps only the line that tells the panel who connected,
 * and opens an 8443 that a change cut off half way left locked.
 */
export function keepPanelGateNginx(options: GateOptions = {}): string | null {
  const paths = gatePaths(options);
  return withNginxLocksSync(paths, "repair --anchors-only", () => {
    const state = readGate(paths);
    const changed: string[] = [];
    const vhost = existsSync(paths.customDomainVhost);
    if (!state.on) {
      if (applyPanelGate(false, null, options)) changed.push("port 8443 open");
      if (vhost && applyCustomDomain(null, options)) changed.push("the custom domain's vhost as Open has it");
    } else {
      if (applyPanelGate(true, lockedHost(state), options)) changed.push("port 8443 loopback only");
      const served = servedBy(paths);
      const edit = vhost ? customDomainEdit(state, served) : null;
      if (!vhost) {
        // CloudPanel has no custom domain for the level's lines.
      } else if (edit?.kind === "domain") {
        if (applyCustomDomain(edit, options)) changed.push(`${edit.hostname} admits only ${edit.route === "tunnel" ? "this server" : "Cloudflare"}`);
      } else if (edit) {
        if (existsSync(certPath(paths)) && applySitesGate(true, edit.hostname, options)) changed.push(`${edit.hostname} asks for Cloudflare's certificate`);
      } else if (applyCustomDomain(null, options)) {
        // Nothing of either level belongs there now, nor in a vhost CloudPanel moved to another name, which 8443 refuses.
        changed.push(served && served !== lockedHost(state) ? `${served}'s vhost has none of Panel access's lines` : "the custom domain's vhost has no earlier level's lines");
      }
    }
    return changed.length ? `Panel access put back: ${changed.join(", ")}` : null;
  });
}

/** What the token Cloudflare Access is kept with lacks, for the page and Setup. */
async function gateLacking(state: GateState, { connection, api }: { connection: { label: string }; api: CloudflareApi }): Promise<GateState["lacking"]> {
  const zone = { id: state.zoneId!, name: "", status: "active", nameServers: [], account: { id: state.accountId!, name: "" } };
  const { missing, owner } = await missingPermissions(api, zone, GATE_PERMISSIONS);
  return missing.length ? { text: lacksText(connection.label, missing), editUrl: tokenEditUrl(owner) } : undefined;
}

/** What Cloudflare has of a gate that is on, against what it should; syncs the policy's emails with the panel users. `unread`: some of it Cloudflare did not say. */
async function cloudflareDrift(paths: GatePaths, state: GateState, options: GateOptions): Promise<Pick<GateState, "lacking"> & { drift: string[]; synced: boolean; unread?: boolean }> {
  const reached = await connectionFor(state, KEEP_PERMISSIONS, connections(paths), options);
  if (!("api" in reached)) {
    return { drift: [reached.lacks
      ? `No Cloudflare connection for ${state.hostname} holds ${reached.lacks.join(" and ")}, so Cloudflare cannot be checked.`
      : "The Cloudflare connection Cloudflare Access was turned on with is gone, so Cloudflare cannot be checked."], synced: false };
  }
  const { api } = reached;
  const drift: string[] = [];
  let synced = false;
  let unread = false;
  const unanswered = (what: string, error: unknown) => {
    const why = errorMessage(error);
    // A permission it lacks is an answer.
    if (!why.includes(TOKEN_LACKS)) unread = true;
    drift.push(`${what} could not be read: ${why}`);
  };
  let lacking: GateState["lacking"];
  try { lacking = await gateLacking(state, reached); }
  catch (error) { unanswered("The token's permissions", error); }
  try {
    const auth = await api.hostnameAuth(state.zoneId!, state.hostname!);
    if (auth?.certId !== state.certId || auth?.enabled !== true) drift.push(`Cloudflare no longer presents the origin-pull certificate for ${state.hostname}, so the panel does not answer there.`);
  } catch (error) { unanswered("Origin pulls", error); }
  try {
    const app = state.appId ? await api.accessApp(state.accountId!, state.appId) : null;
    if (!app) drift.push(`The Access application for ${state.hostname} is missing, so Cloudflare asks no one to sign in.`);
    else if (app.domain !== state.hostname || !app.policies.includes(state.policyId ?? "")) drift.push(`The Access application for ${state.hostname} was changed in Cloudflare.`);
    else if (app.policies.length > 1) drift.push(`The Access application for ${state.hostname} has another policy beside the one that lists the panel users, so others may get past Cloudflare Access.`);
    const policy = state.policyId ? await api.accessPolicy(state.accountId!, state.policyId) : null;
    if (!policy) drift.push("The Access policy that lists the panel users is missing.");
    else {
      if (policy.decision !== "allow" || policy.otherRules) drift.push("The Access policy that lists the panel users was changed in Cloudflare.");
      const emails = panelEmails(paths);
      if (emails.length && policy.emails.join() !== emails.join()) {
        await api.updateAccessPolicy(state.accountId!, policy.id, markerFor(state.hostname!), emails);
        synced = true;
      }
    }
  } catch (error) { unanswered("Cloudflare Access", error); }
  try {
    const acmeDomain = `${state.hostname}${ACME_PATH}`;
    const app = state.acmeAppId ? await api.accessApp(state.accountId!, state.acmeAppId) : null;
    const policy = state.acmePolicyId ? await api.accessPolicy(state.accountId!, state.acmePolicyId) : null;
    if (!app || app.domain !== acmeDomain || !app.policies.includes(state.acmePolicyId ?? "") || policy?.decision !== "bypass") {
      drift.push(`The Access application that lets Let's Encrypt reach ${acmeDomain} is missing or changed, so ${state.hostname}'s certificate cannot renew.`);
    }
  } catch (error) { unanswered("Cloudflare Access", error); }
  // What could not be read for want of a permission is said once, by the permission's name.
  const named = (line: string) => lacking && line.includes(TOKEN_LACKS)
    && (lacking.text.includes(NO_ACTIVE_TOKEN) || GATE_PERMISSIONS.some((name) => line.includes(`${TOKEN_LACKS}${PERMISSIONS[name].label}`) && lacking.text.includes(PERMISSIONS[name].label)));
  return { drift: [...new Set(drift)].filter((line) => !named(line)), synced, unread, lacking };
}

const NGINX_FAILURE = "Panel access's Nginx edits could not be put back";

/**
 * Repair's own half: the Nginx parts as the level in force has them, without
 * asking Cloudflare anything. Under Cloudflare Access a failure is also kept
 * as drift for the page.
 */
export function repairPanelGate(options: GateOptions = {}): string | null {
  const paths = gatePaths(options);
  let line: string | null = null;
  let failure: string | null = null;
  try { line = keepPanelGateNginx(options); }
  catch (error) { failure = `${NGINX_FAILURE}: ${errorMessage(error)}`; }
  if (existsSync(paths.stateFile)) {
    withNginxLocksSync(paths, "repair", () => {
      const state = readGate(paths);
      const level = levelOf(state);
      if (level === "access") {
        const others = (state.drift ?? []).filter((entry) => !entry.startsWith(NGINX_FAILURE));
        if (failure || others.length !== (state.drift ?? []).length) writeGate(paths, { ...state, drift: [...failure ? [failure] : [], ...others] });
      } else if (level === "domain") {
        if (!failure) removeUnusedCertificate(paths);
      } else {
        // A run that stopped part way may have left an edit that asks for a certificate Cloudflare is about to forget.
        try { nginxOff(paths, options); }
        catch (error) { throw new Error(`Panel access: its Nginx lines could not be taken out, so Cloudflare Access's objects are kept: ${errorMessage(error)}`); }
      }
    });
  }
  if (failure) throw new Error(`Panel access: ${failure}`);
  return line;
}

/** Whether `syncPanelGate` has anything to ask Cloudflare. */
export function panelGateUsesCloudflare(options: GateOptions = {}): boolean {
  const paths = gatePaths(options);
  if (!existsSync(paths.stateFile)) return false;
  const state = readGate(paths);
  return levelOf(state) === "access" || Boolean(state.leftover);
}

/**
 * Under Cloudflare Access, `state`: the policy's emails and the drift the page shows, unless the level changed
 * meanwhile. With `opened`, for a page, what Cloudflare said last stands when it does not answer all of it now.
 */
async function syncAccess(paths: GatePaths, state: GateState, options: GateOptions, opened = false): Promise<string | null> {
  let found: Awaited<ReturnType<typeof cloudflareDrift>>;
  try { found = await cloudflareDrift(paths, state, options); }
  catch (error) { found = { drift: [`Cloudflare could not be checked: ${errorMessage(error)}`], synced: false, unread: true }; }
  if (opened && found.unread) return null;
  return withGateLock(paths, async () => {
    const current = readGate(paths);
    const changed = levelOf(current) !== "access"
      || (["connectionId", "hostname", "zoneId", "appId", "policyId", "certId", "acmeAppId", "acmePolicyId"] as const).some((key) => current[key] !== state[key]);
    if (changed) return null;
    const nginx = (current.drift ?? []).filter((entry) => entry.startsWith(NGINX_FAILURE));
    writeGate(paths, { ...current, drift: [...nginx, ...found.drift], lacking: found.lacking, checkedAt: new Date((options.now ?? Date.now)()).toISOString() });
    return found.synced ? "Panel access: Access policy follows the panel users" : null;
  });
}

/**
 * The Cloudflare half, queued by repair: under Cloudflare Access, the Access
 * policy's emails and the drift the page shows; otherwise what Cloudflare still
 * has of an Access turned off. It never takes the operation lock, and reads
 * Cloudflare before it takes the gate's, which repair waits for.
 */
export async function syncPanelGate(options: GateOptions = {}): Promise<string | null> {
  const paths = gatePaths(options);
  if (!panelGateUsesCloudflare(options)) return null;
  const state = readGate(paths);
  if (levelOf(state) === "access") return syncAccess(paths, state, options);
  // Before the lock, so Cloudflare not answering keeps nothing else waiting.
  const reached = leftIn(state) ? await gateConnection(paths, state, options) : undefined;
  let unanswered = reached && "unanswered" in reached ? reached.unanswered : null;
  if (reached && "api" in reached) {
    try { await reached.api.accounts(); }
    catch (error) { if (error instanceof ProviderError && error.status === 0) unanswered = errorMessage(error); }
  }
  if (unanswered) throw new Error(`Panel access: Cloudflare still has some of Cloudflare Access: ${unanswered}`);
  return withGateLock(paths, async () => {
    const current = readGate(paths);
    if (levelOf(current) === "access" || !current.leftover) return null;
    // Another Access was turned on and off meanwhile: the next repair deletes what is left of that one.
    if ((["connectionId", "hostname", "zoneId", "accountId"] as const).some((key) => current[key] !== state[key])) return null;
    if (asksForCertificate(paths)) {
      throw new Error("Panel access: the custom domain's vhost may still ask for Cloudflare's certificate, so Cloudflare Access's objects are kept until repair takes that out");
    }
    const failures = await cleanUpCloudflare(paths, current, options, reached);
    if (failures.length) throw new Error(`Panel access: Cloudflare still has some of Cloudflare Access: ${failures.join("; ")}`);
    return "Panel access: Cloudflare Access's objects are deleted";
  });
}

/**
 * Disabling Firewall sets Panel access to Open: the Nginx parts now, the
 * custom-domain vhost's mark included, and what Cloudflare has of Cloudflare
 * Access recorded for `cleanUpPanelGate`: `left` when it has some. Throws
 * when 8443 stays locked; `problem` names a vhost whose lines stay.
 * Enabling Firewall again leaves it Open until the operator chooses again.
 */
export function withdrawPanelGate(options: GateOptions = {}): { left: boolean; problem: string | null } {
  const paths = gatePaths(options);
  return withNginxLocksSync(paths, "disable firewall", () => {
    const state = readGate(paths);
    const { opened, failures } = openLocally(paths, state, options, false);
    if (!opened) throw new Error(failures.join("; "));
    return { left: leftIn(state), problem: failures.length ? failures.join("; ") : null };
  });
}

/** Deletes what Cloudflare still has of a gate that is off; the failures, for `panel-gate-cleanup`. */
export async function cleanUpPanelGate(options: GateOptions = {}): Promise<{ notice: string }> {
  const paths = gatePaths(options);
  if (!existsSync(paths.stateFile)) return { notice: "Cloudflare Access left nothing in Cloudflare." };
  return withGateLock(paths, async () => {
    const state = readGate(paths);
    if (state.on) failAction("Panel access is not Open; set it to Open first");
    const failures = await cleanUpCloudflare(paths, state, options);
    if (failures.length) failAction(`${leftoverText(state)} They could not be deleted now: ${failures.join("; ")}. ${LEFTOVER_BY_HAND(state.hostname)}`);
    return { notice: "Cloudflare Access left nothing in Cloudflare." };
  });
}

// --- What the page shows ----------------------------------------------------

/** `elsewhere` when opening the page at CloudPanel's custom domain instead could help. */
export type PanelHere = { plan: DomainPlan } | { problem: string; elsewhere: boolean };

export interface PanelGateView {
  level: PanelLevel;
  /** Either locked level, which closes 8443 at Hetzner and netcup too. */
  on: boolean;
  /** Cloudflare Access's hostname: the one it is on for, or CloudPanel's custom domain. */
  hostname: string | null;
  /** Level 2's domain, the way it came in, and whether it was CloudPanel's custom domain. */
  domain: string | null;
  route: PanelRoute | null;
  custom?: boolean;
  customDomain: string | null;
  /** How the page's own request came in, as root reads it: level 2's plan, or why it cannot lock to it. Absent until the page asks with it. */
  here?: PanelHere;
  /** What keeps level 2 from being chosen, whichever way the page came in. */
  domainProblems: string[];
  /** While Cloudflare Access is not on: why it cannot be turned on. */
  problems: string[];
  /** While locked: what differs from what the level set up. */
  drift: string[];
  checkedAt: string | null;
  /** Cloudflare still has objects of a Cloudflare Access no longer on. */
  leftover: boolean;
  /** Where the DNS connection's token is edited, when known. */
  editUrl: string | null;
  /** What Cloudflare Access needs, not read from Cloudflare yet. */
  pending?: boolean;
  /** No Cloudflare connection is saved, so the card offers to connect one. */
  connect?: boolean;
  /** The tunnel Firewall runs for the panel's domain, or whether it can set one up; absent when there is nothing to offer. */
  tunnel?: PanelTunnelView;
}

/** What an administrator must act on while a level is locked, without calling Cloudflare: for the Setup checklist. */
export function panelGateActionNeeded(options: GateOptions = {}): string[] {
  const paths = gatePaths(options);
  const state = readGate(paths);
  if (!state.on) return [];
  if (state.level === "domain") return domainDrift(paths, state, customDomain(paths));
  return [...nginxDrift(paths, state, customDomain(paths)), ...state.lacking ? [state.lacking.text] : [], ...state.drift ?? []];
}

/** The card as the page first draws it, without Cloudflare; what Cloudflare Access needs is then read by `panelGateView`. */
export function panelGateSummary(options: GateOptions = {}): PanelGateView {
  const paths = gatePaths(options);
  const state = readGate(paths);
  const level = levelOf(state);
  const custom = customDomain(paths) ?? null;
  const base = {
    level, on: state.on, domain: null, route: null, customDomain: custom, domainProblems: level === "domain" ? [] : domainProblems(paths),
    problems: [], drift: [], checkedAt: null, leftover: Boolean(state.leftover), editUrl: null,
  };
  // Pending at every level: the page then asks again with its own request, which root reads the way in from.
  if (level === "access") {
    return { ...base, hostname: state.hostname ?? null, drift: panelGateActionNeeded(options), checkedAt: state.checkedAt ?? null, leftover: false, editUrl: state.lacking?.editUrl ?? null, pending: true };
  }
  if (level === "domain") {
    return {
      ...base, hostname: custom, domain: state.domain ?? null, route: state.route ?? null, custom: Boolean(state.custom),
      drift: panelGateActionNeeded(options), pending: true,
    };
  }
  return { ...base, hostname: custom, pending: true };
}

/**
 * The card once the token was asked again whether it still lacks something; if that changed, all that could not be
 * read for want of it is checked. An answer that cannot be had changes nothing.
 */
async function relackedSummary(paths: GatePaths, options: GateOptions): Promise<PanelGateView> {
  try {
    const state = readGate(paths);
    const reached = await connectionFor(state, KEEP_PERMISSIONS, connections(paths), options);
    if ("api" in reached) {
      const lacking = await gateLacking(state, reached);
      // Nothing to write, and no reason to wait for a change that holds the lock.
      const changed = jsonHash(lacking ?? null) !== jsonHash(state.lacking ?? null);
      // Of a token that cannot read its own permissions, only what Cloudflare refuses shows whether one was added.
      if (changed || state.drift?.some((line) => line.includes(TOKEN_LACKS))) await syncAccess(paths, state, options, true);
    }
  } catch { /* the last look stands */ }
  return panelGateSummary(options);
}

/** The card in full: what Cloudflare Access needs, and how `seen`, the page's own request, came in. */
export async function panelGateView(options: GateOptions = {}, seen: PanelSeen | null = null): Promise<PanelGateView> {
  const summary = panelGateSummary(options);
  const paths = gatePaths(options);
  let here: PanelHere;
  try {
    const plan = readPlan(paths, seen);
    if (typeof plan !== "string") here = { plan };
    else if (plan === NOT_THROUGH_DOMAIN) here = { problem: "Open this page at the panel's domain to choose this; that shows the domain reaches this panel.", elsewhere: true };
    else here = { problem: plan, elsewhere: plan === STRAIGHT_TO_8443 };
  } catch (error) { here = { problem: errorMessage(error), elsewhere: false }; }
  if (summary.level === "access") return { ...summary.editUrl ? await relackedSummary(paths, options) : summary, here, pending: undefined };
  const found = await check(options, seen);
  return { ...summary, here, hostname: found.hostname, problems: found.problems, editUrl: found.editUrl, connect: found.connect, pending: undefined };
}
