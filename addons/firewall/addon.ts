import { handle } from "./app/index";
import {
  DEFAULT_CLOUDFLARE_ACTION_PATHS, reconcileNewSites, runFirewallAction, type CloudflareActionPaths,
} from "./action";
import { FIREWALL_TARGETS } from "./inject/targets";
import { syncFirewall } from "./protocols";
import { hetznerListChanged, syncHetzner } from "./hetzner";
import { keepNetcupTimeSync, netcupListChanged, syncNetcup } from "./netcup";
import { FIREWALL_ACTIONS, FIREWALL_SETUP } from "./setup";
import { reconcileCloudflareEdge } from "./edge";
import { keepPanelGateNginx, repairPanelGate, withdrawPanelGate } from "./panel-gate";
import { panelGateOn } from "./panel-gate-state";
import { keepPanelTunnel, panelTunnelSummary } from "./panel-tunnel";
import { gateClosedAtProvider, providersInUse, runFirewallCommand, stopProviderSync } from "./server-access";
import {
  DEFAULT_VISITOR_IP_PATHS, UNTRUSTED_LOOPBACK, VISITOR_IP, keepVisitorIp, releaseVisitorIp, restoreVisitorIp, withdrawVisitorIp,
} from "./visitor-ip";
import { CLI_BIN, PANEL_TUNNEL_UNIT } from "../../lib/paths";
import { runCommand } from "../../lib/command";
import { queueAddonPass } from "../../lib/job-store";
import { OPERATION_LOCK_ENV } from "../../lib/operation-lock";
import { defineAddon } from "../../lib/addon-definition";
import { errorMessage } from "../../lib/errors";
import { log } from "../../lib/log";

async function limitNewSites(options?: Record<string, unknown>): Promise<string | null> {
  const paths = { ...DEFAULT_CLOUDFLARE_ACTION_PATHS, ...(options?.paths as Partial<CloudflareActionPaths> | undefined) };
  const result = await reconcileNewSites(paths);
  for (const failure of result.failed) log.warn(`Firewall: ${failure.error}`);
  return result.enabled ? `${result.enabled} new site${result.enabled === 1 ? "" : "s"} allow Cloudflare only` : null;
}

async function protectNewSites(options?: Record<string, unknown>): Promise<string | null> {
  const lines: string[] = [];
  const limited = await limitNewSites(options);
  if (limited) lines.push(limited);
  try {
    const edgeLine = await reconcileCloudflareEdge(undefined, true);
    if (edgeLine) lines.push(edgeLine);
  } catch (error) {
    log.warn(`Firewall Cloudflare edge: ${errorMessage(error)}`);
  }
  return lines.join("; ") || null;
}

/**
 * Disabling is synchronous and Cloudflare is not, so 8443 at Hetzner or
 * netcup is opened again, and the gate's Cloudflare objects deleted, by the
 * root action in a child process while the addon's config still exists. It
 * runs inside disabling's operation lock. What it cannot do is reported here.
 */
function cleanUpPanelGateNow(): void {
  const result = runCommand(CLI_BIN, ["action", "firewall", "panel-gate-cleanup"], 120_000, { [OPERATION_LOCK_ENV]: "disable firewall" });
  let reply: { ok?: boolean; error?: string } = {};
  try { reply = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}"); } catch { /* reported below */ }
  if (!result.ok || reply.ok === false) {
    log.warn(`Panel access is Open. ${reply.error ?? (result.stderr.trim() || "Port 8443 at Hetzner or netcup may still be closed, and Cloudflare may still have Cloudflare Access's objects.")}`);
  }
}

/** Cloudflare, Hetzner and netcup can each keep a request waiting, which repair's lock must not. */
function queueProviderSync(): void {
  queueAddonPass({ addon: "firewall", verb: "provider-sync", description: "Keep Cloudflare, Hetzner and netcup in line with Firewall", runtime: 1800 });
}

/** Repair: this server's own rules, each whatever the others do, then the queued pass for Cloudflare, Hetzner and netcup. */
async function repair(options?: Record<string, unknown>): Promise<string | null> {
  const lines: string[] = [];
  const failures: string[] = [];
  try {
    const line = await limitNewSites(options);
    if (line) lines.push(line);
  } catch (error) { failures.push(`Cloudflare-only sites: ${errorMessage(error)}`); }
  try {
    const changed = keepVisitorIp();
    if (changed) lines.push(changed);
  } catch (error) { failures.push(`Cloudflare visitor IPs: ${errorMessage(error)}`); }
  try {
    const changed = syncFirewall("apply");
    if (changed) lines.push(`protocols: ${changed}`);
  } catch (error) { failures.push(`protocols: ${errorMessage(error)}`); }
  try {
    const changed = repairPanelGate();
    if (changed) lines.push(changed);
  } catch (error) { failures.push(errorMessage(error)); }
  try {
    const changed = keepPanelTunnel();
    if (changed) lines.push(changed);
  } catch (error) { failures.push(errorMessage(error)); }
  try { if (providersInUse()) queueProviderSync(); }
  catch (error) { failures.push(errorMessage(error)); }
  if (failures.length) throw new Error([...failures, ...lines].join("; "));
  return lines.join("; ") || null;
}

/** After CloudPanel rebuilds ufw: the protocols, then the provider firewalls that keep CloudPanel's rules open. */
async function firewallRules(): Promise<string | null> {
  const lines: string[] = [];
  const failures: string[] = [];
  try {
    const changed = syncFirewall("apply");
    if (changed) lines.push(changed);
  } catch (error) { failures.push(`protocols: ${errorMessage(error)}`); }
  for (const sync of [syncHetzner, syncNetcup]) {
    try {
      const changed = await sync("rules");
      if (changed) lines.push(changed);
    } catch (error) { failures.push(errorMessage(error)); }
  }
  if (failures.length) throw new Error([...failures, ...lines].join("; "));
  return lines.join("; ") || null;
}

export const FIREWALL_ADDON = defineAddon({
  name: "firewall",
  title: "Firewall",
  description: "Cloudflare-only sites, visitor IPs and edge defaults, Panel access, Hetzner or netcup firewalls, and UDP rules.",
  docs: "docs/firewall.md",
  enabling: ["For sites behind Cloudflare, Nginx's access logs and PHP (REMOTE_ADDR) show each visitor's own IP instead of Cloudflare's. Nginx reloads; a switch on Firewall's page turns this off."],
  disabling: [
    "Panel access is set to Open, and stays Open if you enable Firewall again: anyone can reach CloudPanel's sign-in at the server's IP on port 8443. Cloudflare visitor IPs stop, and UDP rules go back to TCP.",
    "Hetzner firewalls and netcup policies stay attached but no longer follow Cloudflare's IP list. Turn Sites through Cloudflare only off first, so they stop limiting your sites.",
    "A Cloudflare Tunnel that Firewall set up keeps running, as it may be your only way in. To remove it, use Remove under Panel access first.",
    "Cloudflare edge settings stay in Cloudflare, and sites set to Cloudflare only keep refusing everyone else. Turn that off for each site first if you do not want it.",
  ],
  changed: [
    { in: "2.2.0", note: "Cloudflare IP Access is now Firewall, split into Sites, Cloudflare edge, Panel access and Protocols tabs. It also sets each CloudPanel firewall rule's protocol (TCP, UDP or both), shares Cloudflare connections directly without enabling DNS, and can be locked by root with clp-addons lock firewall." },
    { in: "2.2.0", note: "Switching Cloudflare visitor IPs, a site's Cloudflare only, Enable on new sites or Sites through Cloudflare only at Hetzner or netcup off, lowering Panel access or moving it to another domain, or disabling Firewall, now asks for your 2FA code or a passkey. 2FA or an administrator added in the last 24 hours does not count until root runs clp-addons step-up trust <user>." },
    { in: "2.2.0", note: "Cloudflare visitor IPs moved here from System Tweaks and are on by default. Enabling Firewall points Nginx's access logs and PHP's REMOTE_ADDR (FastCGI) at the visitor's IP. Where System Tweaks applied visitor IPs, the upgrade enables Firewall to keep them with Enable on new sites off, and carries a System Tweaks root lock to Firewall so visitor IPs stays locked." },
    { in: "2.2.0", note: "Cloudflare zone-wide edge defaults (SSL/TLS mode, Always Use HTTPS, Let's Encrypt and webmail Full SSL rules, and WAF skip IPs) moved here from DNS profiles under the Cloudflare edge tab. Approve defaults once so new Cloudflare zones inherit them automatically without per-site review holds; destructive changes and rule conflicts still ask first. With many zones, one review reads only some of them; the checks after it apply safe changes to the others. Existing DNS profile options move here on upgrade and are not applied until you approve them, since they now cover every zone your tokens reach." },
    { in: "2.2.0", note: "Panel access, Open by default, chooses who reaches CloudPanel's sign-in. Only through its domain answers only at the domain you open the page at, admitting only Cloudflare or only a Cloudflare Tunnel when that is how the page came, with no Cloudflare token needed. Cloudflare Access adds an emailed-code sign-in for each active panel user. Either closes the server's IP on port 8443, which Hetzner and netcup then close too, as does ufw, where CloudPanel's Firewall page marks the rule Closed by Panel access. Disabling Firewall sets it to Open. A server without a Cloudflare Tunnel can set one up for the panel's domain under Other choices, with a token that holds Cloudflare Tunnel: Edit, DNS: Edit, and API Tokens: Read." },
    { in: "2.2.0", note: "Cloud firewalls: on a Hetzner Cloud or netcup server, connect your provider and turn on Sites through Cloudflare only to let only Cloudflare reach the sites (80, 443); port 8443 follows Panel access. While the switch is on and no firewall or policy of your own is attached, Firewall adds clp-addons-rules-<server id> to keep every rule on CloudPanel's Firewall page open (SSH, FTP, WireGuard and the like), reviews any port that would still close, and on netcup points systemd-timesyncd at time.cloudflare.com and ptbtime1.ptb.de while a policy is active." },
  ],
  targets: FIREWALL_TARGETS,
  setup: FIREWALL_SETUP,
  actionNeeded: FIREWALL_ACTIONS,
  handler: handle,
  action: runFirewallAction,
  newSites: { label: "Cloudflare-only sites", run: protectNewSites },
  // A site whose vhost was not ready when it was created is tried again here.
  repair: { label: "firewall", run: repair },
  firewall: { label: "firewall rules", run: firewallRules },
  // The anchor watcher sees CloudPanel's daily rewrite of /etc/nginx/cloudflare/ips.
  anchors: [
    { label: "Cloudflare visitor IPs", run: () => keepVisitorIp() },
    { label: "Panel access", run: () => keepPanelGateNginx() },
    { label: "Hetzner firewalls", run: () => { if (hetznerListChanged()) queueProviderSync(); return null; } },
    { label: "netcup policies", run: () => { if (netcupListChanged()) queueProviderSync(); return null; } },
  ],
  conffiles: [
    { path: DEFAULT_VISITOR_IP_PATHS.nginxConf, marker: [VISITOR_IP, UNTRUSTED_LOOPBACK], release: () => releaseVisitorIp("nginxConf") },
    { path: DEFAULT_VISITOR_IP_PATHS.fastcgiParams, marker: VISITOR_IP, release: () => releaseVisitorIp("fastcgiParams") },
  ],
  commands: {
    firewall: {
      usage: "firewall panel-gate off",
      root: true,
      run: runFirewallCommand,
    },
  },
  // CloudPanel's next change on its Firewall page rebuilds ufw without these rules anyway.
  deactivate: () => {
    // First, or a pass still running could close at a provider what is opened below.
    try { stopProviderSync(); }
    catch (error) { log.warn(`Firewall's last pass at Hetzner or netcup was left running: ${errorMessage(error)}`); }
    try { withdrawVisitorIp(); }
    catch (error) { log.warn(`Cloudflare visitor IPs could not be withdrawn: ${errorMessage(error)}`); }
    let leftover = false;
    try {
      const withdrawn = withdrawPanelGate();
      leftover = withdrawn.left;
      if (withdrawn.problem) log.warn(`Panel access is Open, but its lines stay in ${withdrawn.problem}; run clp-addons firewall panel-gate off.`);
    } catch (error) { log.warn(`Panel access's Nginx lines stay; run clp-addons firewall panel-gate off: ${errorMessage(error)}`); }
    // After Panel access, which ufw's 8443 follows.
    try { syncFirewall("withdraw"); }
    catch (error) { log.warn(`ufw still differs from CloudPanel's Firewall rules; save any rule there to rebuild it: ${errorMessage(error)}`); }
    // Even when the Nginx lines could not be taken off, Panel access already Open has 8443 at the provider opened again.
    try {
      if (leftover || (!panelGateOn() && gateClosedAtProvider())) cleanUpPanelGateNow();
    } catch (error) { log.warn(`Port 8443 at Hetzner or netcup may still be closed: ${errorMessage(error)}`); }
    // It may be the only way in, so it is never taken down on the side.
    try {
      const tunnel = panelTunnelSummary();
      if (tunnel) log.warn(`The Cloudflare Tunnel for ${tunnel.hostname} keeps running as ${PANEL_TUNNEL_UNIT}; to remove it, enable Firewall and remove it under Panel access.`);
    } catch (error) { log.warn(`Whether Firewall runs a Cloudflare Tunnel could not be read: ${errorMessage(error)}`); }
  },
  activate: () => {
    try { restoreVisitorIp(); }
    catch (error) { log.warn(`Cloudflare visitor IPs wait for the next repair: ${errorMessage(error)}`); }
    try { syncFirewall("restore"); }
    catch (error) { log.warn(`firewall protocols wait for the next repair: ${errorMessage(error)}`); }
    // Only a level still locked, as on a re-run of the installer; disabling set it to Open.
    try { keepPanelGateNginx(); }
    catch (error) { log.warn(`Panel access waits for the next repair: ${errorMessage(error)}`); }
    try { keepNetcupTimeSync(); }
    catch (error) { log.warn(`netcup time sync waits for the next repair: ${errorMessage(error)}`); }
  },
});
