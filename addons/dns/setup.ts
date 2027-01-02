import type { ActionNeeded, ActionNeededCheck, SetupCheck, SetupStep } from "../../lib/addon-definition";
import { connectionPermissions, tokenFix, type StoredAccess } from "../../lib/cloudflare/access";
import { hasSharedCloudflareStore, readCloudflareStore } from "../../lib/cloudflare/store";
import { panelCustomDomainCertificate } from "../../lib/panel-custom-domain";
import { addonStateDir, CLOUDFLARE_STATE_DIR } from "../../lib/paths";
import { errorMessage } from "../../lib/errors";
import { readState } from "../../lib/root-state";
import { panelUserUid } from "../../lib/sso-auth";
import { isMailcowLinked, parsePolicy, parseSecrets, type Policy } from "./model";
import { createsZones, type SitePlan } from "./engine";
import { seededPolicy } from "./presets";
import { endingCertificates, shorten } from "./shared-certificates";

const PAGE = "/addons/dns/";

interface DnsSetupState {
  policy: Policy;
  tokens: Set<string>;
  /** Each connection's last check, with what its token holds. */
  reports: ({ id: string; active: boolean; error: string | null } & StoredAccess)[];
  /** The last check's plans, which show whether DNS has a zone to create. */
  plans?: Record<string, Pick<SitePlan, "newZoneIn">>;
  /** Whether a Mailcow API key is saved alongside Mailcow's URL. */
  mailcowHasKey?: boolean;
}

function dnsState(stateDir = addonStateDir("dns"), rootUid = 0, cloudflareDir = CLOUDFLARE_STATE_DIR): DnsSetupState {
  const raw = readState<unknown>(`${stateDir}/policy.json`, rootUid, () => null);
  const policy = raw === null ? seededPolicy() : parsePolicy(raw);
  const cfPaths = { stateDir: cloudflareDir, rootUid };
  const hasSharedCf = hasSharedCloudflareStore(cfPaths);
  const cf = hasSharedCf ? readCloudflareStore(cfPaths) : null;
  const secrets = parseSecrets(readState(`${stateDir}/secrets.json`, rootUid, () => ({})));
  const status = readState<{ connections?: DnsSetupState["reports"]; plans?: DnsSetupState["plans"] }>(`${stateDir}/status.json`, rootUid, () => ({}));
  const statusReports = Array.isArray(status.connections) ? status.connections : [];
  const cfConnections = cf ? cf.connections : policy.connections;
  const cfTokens = cf ? cf.tokens : secrets.cloudflare;
  const cfReports = cf ? cf.reports : statusReports.filter((entry) => !entry.id.startsWith("pdns-"));
  const pdnsIds = new Set((policy.powerdns ?? []).map((connection) => connection.id));
  const pdnsReports = statusReports.filter((entry) => pdnsIds.has(entry.id));
  const tokens = new Set([
    ...Object.entries(cfTokens).filter(([, token]) => token).map(([id]) => id),
    ...Object.entries(secrets.powerdns ?? {}).filter(([, key]) => key).map(([id]) => id),
  ]);
  return {
    policy: { ...policy, connections: cfConnections },
    tokens,
    reports: [...cfReports, ...pdnsReports],
    plans: status.plans && typeof status.plans === "object" ? status.plans : {},
    mailcowHasKey: Boolean(secrets.mailcowKey),
  };
}

export function connectionCheck(state: DnsSetupState): SetupCheck {
  const savedCf = state.policy.connections.filter((connection) => state.tokens.has(connection.id));
  const savedPdns = (state.policy.powerdns ?? []).filter((connection) => state.tokens.has(connection.id));
  const saved = [...savedCf, ...savedPdns];
  if (!saved.length) return { state: "todo", reason: "No DNS connection yet" };
  const failing = saved.map((connection) => state.reports.find((report) => report.id === connection.id))
    .find((report) => report && !report.active && report.error);
  if (failing && saved.length === 1) return { state: "todo", reason: failing.error! };
  const parts = [
    savedCf.length ? `Cloudflare: ${savedCf.map((connection) => connection.label).join(", ")}` : "",
    savedPdns.length ? `PowerDNS: ${savedPdns.map((connection) => connection.label).join(", ")}` : "",
  ].filter(Boolean);
  return { state: "done", reason: parts.join("; ") };
}

export function panelHostCheck(custom: { name: string; issued: boolean } | undefined, panelHost: string | null, connected = true): SetupCheck {
  if (custom?.issued) return { state: "done", reason: `CloudPanel answers at ${custom.name}` };
  if (custom) {
    return {
      state: "todo",
      reason: `${custom.name} is still on a self-signed certificate`,
      ...(connected ? {} : { href: "/admin/settings" }),
    };
  }
  if (panelHost && connected) return { state: "todo", reason: `Enter ${panelHost} under Admin → Settings → Custom Domain in CloudPanel` };
  if (!connected) {
    return {
      state: "todo",
      reason: "Point a hostname at this server in DNS, then set Custom Domain in CloudPanel",
      href: "/admin/settings",
    };
  }
  return { state: "todo", reason: "CloudPanel has no custom domain" };
}

export function automaticCheck(state: DnsSetupState): SetupCheck {
  const hasConnection = state.policy.connections.some((connection) => state.tokens.has(connection.id))
    || (state.policy.powerdns ?? []).some((connection) => state.tokens.has(connection.id));
  if (!hasConnection) return { state: "todo", reason: "Connect DNS first" };
  if (!state.policy.automatic) return { state: "todo", reason: "DNS asks before it changes records" };
  const http = state.policy.profiles.find((candidate) => candidate.role === "http" && candidate.id === state.policy.defaultHttpProfileId);
  const mail = state.policy.profiles.find((candidate) => candidate.role === "mail" && candidate.id === state.policy.defaultMailProfileId);
  const names = [http?.name, mail?.name].filter(Boolean).join(" + ");
  return names
    ? { state: "done", reason: `New sites get ${names}'s records` }
    : { state: "todo", reason: "New sites get no default role" };
}

/** One item per Cloudflare connection whose token lacks a permission DNS uses; optional ones never count. */
export function permissionActions(state: DnsSetupState): ActionNeeded[] {
  return state.policy.connections.flatMap((connection) => {
    const report = state.reports.find((entry) => entry.id === connection.id);
    if (!(report?.active || report?.token?.readable) || !state.tokens.has(connection.id)) return [];
    const { missing } = connectionPermissions(report, undefined, { requireZoneCreation: createsZones(state.policy, state.plans ?? {}, connection.id) });
    if (!missing.length) return [];
    return [{
      title: missing.length > 1 ? "Cloudflare token needs permissions" : "Cloudflare token needs a permission",
      reason: `${connection.label}'s token lacks ${missing.join(", ")}, which DNS needs`,
      ...tokenFix(report!, `${PAGE}#dns-connection`),
    }];
  });
}

/** Surfaces an Action needed item when Mailcow is unlinked while domains still assign Mailcow as their Mail role. */
export function mailcowActions(state: DnsSetupState): ActionNeeded[] {
  const linked = isMailcowLinked(state.policy.mailcow, { mailcowKey: state.mailcowHasKey ? "present" : "" });
  if (linked) return [];
  const mailcowIds = new Set(state.policy.profiles.filter((profile) => profile.role === "mail" && profile.mailcow).map((profile) => profile.id));
  if (!mailcowIds.size) return [];
  // Sites and DNS-only domains alike keep their Mail role in assignments.
  const affected = Object.entries(state.policy.assignments)
    .filter(([, assigned]) => assigned.mail && mailcowIds.has(assigned.mail))
    .map(([domain]) => domain)
    .sort();
  if (!affected.length) return [];
  return [{
    title: "Mailcow is not connected",
    reason: affected.length === 1
      ? `${affected[0]} assigns Mailcow as its Mail role, so its sync is paused until you reconnect Mailcow or switch its Mail role`
      : `${affected.length} domains assign Mailcow as their Mail role, so their sync is paused until you reconnect Mailcow or switch their Mail role`,
    href: `${PAGE}#mailcow`,
  }];
}

const NAMED = 5;

/** One item for all: what keeps one from being renewed mostly keeps the others. */
export function certificateActions(ending: ReturnType<typeof endingCertificates>, now = Date.now()): ActionNeeded[] {
  const [first] = ending;
  if (!first) return [];
  const days = Math.floor((first.until - now) / 86_400_000);
  const ends = days < 0 ? "has ended" : days === 0 ? "ends today" : `ends in ${days} ${days === 1 ? "day" : "days"}`;
  const others = ending.slice(1, NAMED).map(({ domain }) => domain);
  if (ending.length > NAMED) others.push(`${ending.length - NAMED} more`);
  return [{
    title: ending.length > 1 ? "Certificates could not be renewed" : "Certificate could not be renewed",
    reason: `${first.domain}'s ${ends}${others.length ? `; also ${others.join(", ")}` : ""}: ${shorten(first.reason, 300)}`,
    href: PAGE,
  }];
}

export function savedCertificateActions(stateDir = addonStateDir("dns"), rootUid = 0): ActionNeeded[] {
  try {
    return certificateActions(endingCertificates(stateDir, rootUid));
  } catch (error) {
    return [{ title: "Certificates are not renewed", reason: `DNS cannot read its record of them: ${errorMessage(error)}`, href: PAGE }];
  }
}

export const DNS_ACTIONS: ActionNeededCheck[] = [
  { id: "dns-certificates", check: () => savedCertificateActions() },
  { id: "dns-permissions", check: () => permissionActions(dnsState()) },
  { id: "dns-mailcow", check: () => mailcowActions(dnsState()) },
];

function panelHostContext(): { panelHost: string | null; connected: boolean } {
  try {
    const state = dnsState();
    return {
      panelHost: state.policy.panelHost,
      connected: state.policy.connections.some((connection) => state.tokens.has(connection.id))
        || (state.policy.powerdns ?? []).some((connection) => state.tokens.has(connection.id)),
    };
  } catch {
    return { panelHost: null, connected: false };
  }
}

export const DNS_SETUP: SetupStep[] = [
  {
    id: "dns-connection", title: "Connect DNS", href: `${PAGE}#dns-connection`,
    why: "Skip this to add DNS records yourself.",
    check: () => connectionCheck(dnsState()),
  },
  {
    id: "panel-hostname", title: "CloudPanel's domain", href: `${PAGE}#dns-panel-host`, whileOff: true,
    check: () => {
      const { panelHost, connected } = panelHostContext();
      return panelHostCheck(panelCustomDomainCertificate([0, panelUserUid() ?? 0]), panelHost, connected);
    },
  },
  {
    id: "dns-automatic", title: "Automatic DNS records", href: `${PAGE}#dns-mode`,
    requires: ["dns-connection"],
    check: () => automaticCheck(dnsState()),
  },
];
