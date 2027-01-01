/**
 * The Cloudflare permissions DNS, Redirects and Firewall know: the dashboard's
 * name, the API's names that grant it, and what uses it. Cloudflare's token-template URL
 * takes `key`/`type`; `config_settings`, `zone_waf`, `dynamic_redirect`, and `argotunnel` are
 * missing from the documented keys but are the dashboard's own. The form drops a key it does
 * not know, so the page lists every permission as well.
 * https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/
 * https://developers.cloudflare.com/fundamentals/api/reference/permissions/
 */
import { DEFAULT_EDGE_DEFAULTS, type EdgeDefaults, type EdgeRuleKey } from "./edge";

/**
 * Structural subset of Firewall's Cloudflare edge defaults needed for permission checks, plus the managed
 * rules still to be removed from some zone (`pendingRuleCleanup`).
 */
export type EdgePermissionNeeds = Pick<EdgeDefaults, "ssl" | "alwaysHttps" | "acmeFullSsl" | "webmailFullSsl" | "skipFirewallIps">
  & { cleanup?: readonly EdgeRuleKey[] };

export type PermissionConsumer = "dns" | "redirects" | "edge" | "panelGate" | "panelTunnel" | "shared";

export interface TokenTemplate {
  url: string;
  permissions: string[];
}

/** The Connect Cloudflare dialog's checkboxes, in the order a template key joins them. */
export const TOKEN_SCOPES = ["dns", "redirects", "edge", "panelGate", "panelTunnel"] as const;
export type TokenScope = typeof TOKEN_SCOPES[number];

type Subsets<T extends readonly string[]> = T extends readonly [infer Head extends string, ...infer Rest extends string[]]
  ? Subsets<Rest> | Head | `${Head}+${Subsets<Rest>}`
  : never;

/** The checked scopes joined with "+" in `TOKEN_SCOPES` order, such as "dns+panelGate". */
export type TokenTemplateKey = Subsets<typeof TOKEN_SCOPES>;
export type TokenTemplates = Record<TokenTemplateKey, TokenTemplate>;

export interface PermissionDef {
  key: string;
  type: "read" | "edit";
  label: string;
  consumer: PermissionConsumer;
  /** Permission group names, as a token's own policies name them, that grant it. */
  grantedBy: string[];
  /** What it is checked against: each zone the token reaches, each account, or the token's owner. */
  scope: "zone" | "account" | "user";
  /** What uses it, given Firewall's edge defaults; null when nothing requires it. */
  usedFor: (edge: EdgePermissionNeeds) => string | null;
  /** What it would enable when nothing requires it; listed as optional, never as missing. */
  enables?: (edge: EdgePermissionNeeds) => string | null;
}

const always = (text: string) => () => text;
const PANEL_GATE = "Firewall's Cloudflare Access";
const PANEL_TUNNEL = "Firewall's Cloudflare Tunnel to the panel";
const REDIRECTS = "Redirects";

/**
 * In the order the page lists them. The dialog's DNS scope asks for Zone: Edit
 * before DNS creates zones, so it works later with the token already pasted.
 */
export const PERMISSIONS = {
  dns: {
    key: "dns", type: "edit", label: "DNS: Edit", consumer: "dns",
    grantedBy: ["DNS Write"], scope: "zone", usedFor: always("Every profile's records"),
  },
  zone: {
    key: "zone", type: "edit", label: "Zone: Edit", consumer: "dns",
    grantedBy: ["Zone Write"], scope: "account", usedFor: always("Creating zones for new sites"),
  },
  accounts: {
    key: "account_settings", type: "read", label: "Account Settings: Read", consumer: "dns",
    grantedBy: ["Account Settings Read", "Account Settings Write"],
    scope: "account", usedFor: always("Listing the accounts new zones go in"),
  },
  redirects: {
    key: "dynamic_redirect", type: "edit", label: "Single Redirect: Edit", consumer: "redirects",
    grantedBy: ["Dynamic URL Redirects Write", "Single Redirect Write"],
    scope: "zone", usedFor: () => null, enables: always("Redirects, and CloudPanel's domain with port 80 closed"),
  },
  // Managed by Firewall's Cloudflare edge section; optional for DNS alone.
  zoneSettings: {
    key: "zone_settings", type: "edit", label: "Zone Settings: Edit", consumer: "edge",
    grantedBy: ["Zone Settings Write"], scope: "zone",
    usedFor: (edge) => {
      const items = [edge.ssl !== null && "SSL/TLS mode", edge.alwaysHttps !== null && "Always Use HTTPS"].filter(Boolean);
      return items.length ? `Cloudflare edge: ${items.join(" and ")}` : null;
    },
    enables: always("Firewall's Cloudflare edge SSL/TLS and Always Use HTTPS defaults"),
  },
  configRules: {
    key: "config_settings", type: "edit", label: "Config Rules: Edit", consumer: "edge",
    grantedBy: ["Config Settings Write"], scope: "zone",
    usedFor: (edge) => {
      const items = [edge.acmeFullSsl && "Let's Encrypt", edge.webmailFullSsl && "webmail"].filter(Boolean);
      if (items.length) return `Cloudflare edge: Full SSL for ${items.join(" and ")}`;
      return edge.cleanup?.some((key) => key !== "skip") ? "Cloudflare edge: removing Full SSL rules" : null;
    },
    enables: always("Firewall's Full SSL rules, and CloudPanel's domain proxied from the start"),
  },
  waf: {
    key: "zone_waf", type: "edit", label: "Zone WAF: Edit", consumer: "edge",
    grantedBy: ["Zone WAF Write"], scope: "zone",
    usedFor: (edge) => edge.skipFirewallIps.length > 0 ? "Cloudflare edge: WAF skip list"
      : edge.cleanup?.includes("skip") ? "Cloudflare edge: removing the WAF skip rule" : null,
    enables: always("Firewall's Cloudflare edge WAF skip list"),
  },
  // Required by Firewall's Panel gate; optional for DNS, Redirects and edge defaults.
  originPulls: {
    key: "ssl_and_certificates", type: "edit", label: "SSL and Certificates: Edit", consumer: "panelGate",
    grantedBy: ["SSL and Certificates Write"],
    scope: "zone", usedFor: () => null, enables: always(PANEL_GATE),
  },
  accessApps: {
    key: "access", type: "edit", label: "Access: Apps and Policies: Edit", consumer: "panelGate",
    grantedBy: ["Access: Apps and Policies Write"],
    scope: "account", usedFor: () => null, enables: always(PANEL_GATE),
  },
  accessIdentity: {
    key: "access_acct", type: "edit", label: "Access: Organizations, Identity Providers, and Groups: Edit", consumer: "panelGate",
    grantedBy: ["Access: Organizations, Identity Providers, and Groups Write"],
    scope: "account", usedFor: () => null, enables: always(PANEL_GATE),
  },
  // Only for setting up Firewall's tunnel, which also changes the panel's DNS record.
  tunnel: {
    key: "argotunnel", type: "edit", label: "Cloudflare Tunnel: Edit", consumer: "panelTunnel",
    grantedBy: ["Cloudflare Tunnel Write", "Cloudflare One Connector: cloudflared Write", "Cloudflare One Connectors Write"],
    scope: "account", usedFor: () => null, enables: always(PANEL_TUNNEL),
  },
  tokens: {
    key: "api_tokens", type: "read", label: "API Tokens: Read", consumer: "shared",
    grantedBy: ["API Tokens Read", "API Tokens Write", "Account API Tokens Read", "Account API Tokens Write"],
    scope: "user", usedFor: always("Showing these permissions"),
  },
} satisfies Record<string, PermissionDef>;

export type PermissionName = keyof typeof PERMISSIONS;

export interface ListedPermission {
  name: PermissionName;
  permission: PermissionDef;
  /** What uses it, or what it would enable when optional. */
  usedFor: string;
  optional: boolean;
}

export interface PermissionScopeOptions {
  /** Include DNS permissions as required (default true). */
  includeDns?: boolean;
  /** Include Firewall's Cloudflare edge permissions as required when active in edge defaults (default false). */
  includeEdge?: boolean;
  /** Require Redirects permissions (DNS: Edit and Single Redirect: Edit) instead of marking them optional (default false). */
  requireRedirects?: boolean;
  /** Require Panel gate permissions instead of marking them optional (default false). */
  requirePanelGate?: boolean;
  /** Require what changing or removing the panel's tunnel takes, DNS: Edit included, instead of marking it optional (default false). */
  requirePanelTunnel?: boolean;
  /** Require what creating a zone takes, while DNS does or would create one there, instead of marking it optional (default false). */
  requireZoneCreation?: boolean;
}

/** The permissions a caller has in use: the same for every connection, or by connection id. */
export type PermissionScopes = PermissionScopeOptions | ((connectionId: string) => PermissionScopeOptions);

/**
 * Permissions for a connection, required first then optional, in the page's
 * order. A caller requires only what a feature in use needs, so a token that
 * was never asked for the rest shows no fault: DNS its records, and zone
 * creation once it creates zones; Redirects its two once a redirect goes
 * through Cloudflare; Firewall its edge defaults once approved, and Cloudflare
 * Access and the tunnel on the connection they were set up with.
 */
export function listedPermissions(
  edge: EdgePermissionNeeds = DEFAULT_EDGE_DEFAULTS,
  options: PermissionScopeOptions = {},
): ListedPermission[] {
  const includeDns = options.includeDns !== false;
  const includeEdge = options.includeEdge === true;
  const requirePanelGate = options.requirePanelGate === true;
  const requirePanelTunnel = options.requirePanelTunnel === true;
  const requireRedirects = options.requireRedirects === true;
  const required: ListedPermission[] = [];
  const optional: ListedPermission[] = [];

  for (const name of Object.keys(PERMISSIONS) as PermissionName[]) {
    const permission: PermissionDef = PERMISSIONS[name];
    if (permission.consumer === "shared") {
      const usedFor = permission.usedFor(edge);
      if (usedFor) required.push({ name, permission, usedFor, optional: false });
      continue;
    }
    if (permission.consumer === "panelGate") {
      const usedFor = permission.enables?.(edge) ?? PANEL_GATE;
      if (requirePanelGate) required.push({ name, permission, usedFor, optional: false });
      else optional.push({ name, permission, usedFor, optional: true });
      continue;
    }
    if (permission.consumer === "panelTunnel") {
      (requirePanelTunnel ? required : optional).push({ name, permission, usedFor: PANEL_TUNNEL, optional: !requirePanelTunnel });
      continue;
    }
    if (permission.consumer === "redirects") {
      if (requireRedirects) required.push({ name, permission, usedFor: "Redirect domains", optional: false });
      else optional.push({ name, permission, usedFor: permission.enables?.(edge) ?? REDIRECTS, optional: true });
      continue;
    }
    if (permission.consumer === "edge") {
      const usedFor = permission.usedFor(edge);
      const enables = permission.enables?.(edge) ?? usedFor;
      if (includeEdge) {
        if (usedFor) required.push({ name, permission, usedFor, optional: false });
        else if (enables) optional.push({ name, permission, usedFor: enables, optional: true });
      } else if (enables) {
        optional.push({ name, permission, usedFor: enables, optional: true });
      }
      continue;
    }
    // DNS consumer
    const usedFor = permission.usedFor(edge);
    if (includeDns) {
      if ((name === "zone" || name === "accounts") && !options.requireZoneCreation) optional.push({ name, permission, usedFor: usedFor!, optional: true });
      else if (usedFor) required.push({ name, permission, usedFor, optional: false });
      else {
        const enables = permission.enables?.(edge);
        if (enables) optional.push({ name, permission, usedFor: enables, optional: true });
      }
    } else if (name === "dns" && requireRedirects) {
      required.push({ name, permission, usedFor: "Placeholder records for redirects", optional: false });
    } else if (name === "dns" && requirePanelTunnel) {
      required.push({ name, permission, usedFor: "Pointing the panel's domain at its tunnel", optional: false });
    } else if (name === "dns") {
      // Panel gate reads DNS records to verify the custom domain is proxied; DNS Read or Write satisfies it,
      // and DNS: Edit also unlocks DNS management later.
      optional.push({ name, permission, usedFor: "DNS records and zones", optional: true });
    }
  }
  return [...required, ...optional];
}

const EDGE_READ_EXTRAS: { key: string; type: "read" | "edit"; label: string }[] = [
  { key: "zone", type: "read", label: "Zone: Read" },
];

const PANEL_GATE_READ_EXTRAS: { key: string; type: "read" | "edit"; label: string }[] = [
  { key: "zone", type: "read", label: "Zone: Read" },
  { key: "dns", type: "read", label: "DNS: Read" },
  { key: "zone_settings", type: "read", label: "Zone Settings: Read" },
];

/**
 * Everything the chosen scopes can use, whatever the settings use today, so
 * a later change of settings never sends the operator back to edit the token.
 */
export function tokenTemplate(scopes: Partial<Record<TokenScope, boolean>>): TokenTemplate {
  const { dns, redirects, edge, panelGate, panelTunnel } = scopes;
  const asked = Object.entries(PERMISSIONS as Record<string, PermissionDef>)
    .filter(([name, { consumer }]) => consumer === "shared" || scopes[consumer] || (name === "dns" && (redirects || panelTunnel))
      // For CloudPanel's domain, which DNS proxies from the start.
      || (dns && (name === "configRules" || name === "redirects")))
    .map(([, { key, type, label }]) => ({ key, type, label }));
  const extras = panelGate || panelTunnel ? PANEL_GATE_READ_EXTRAS : edge || redirects ? EDGE_READ_EXTRAS : [];
  const items = [...extras.filter((extra) => !asked.some((item) => item.key === extra.key)), ...asked];
  const keys = encodeURIComponent(JSON.stringify(items.map(({ key, type }) => ({ key, type }))));
  const firewall = edge || panelGate || panelTunnel;
  const title = [dns, redirects, firewall].filter(Boolean).length > 1
    ? "CloudPanel Addons"
    : firewall
      ? "CloudPanel Firewall"
      : redirects
        ? "CloudPanel Redirects"
        : "CloudPanel DNS";
  return {
    url: `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${keys}&accountId=%2A&zoneId=all&name=${encodeURIComponent(title)}`,
    permissions: items.map((permission) => permission.label),
  };
}

/** Templates for every combination of the Connect Cloudflare dialog's scope checkboxes. */
export function tokenTemplates(): TokenTemplates {
  const templates: Partial<TokenTemplates> = {};
  for (let mask = 1; mask < 1 << TOKEN_SCOPES.length; mask++) {
    const chosen = TOKEN_SCOPES.filter((_, index) => mask & (1 << index));
    templates[chosen.join("+") as TokenTemplateKey] = tokenTemplate(Object.fromEntries(chosen.map((scope) => [scope, true])));
  }
  return templates as TokenTemplates;
}
