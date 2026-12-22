// Every addon a non-administrator can be granted, and everything that follows
// from that: who may hold a grant, the Access page's words, and the site tab.
// Data only, with no imports, so any layer can read it.

export interface DelegatedAddon {
  /** Name on the Access page. */
  title: string;
  summary: string;
  /** What Read allows, one line each. */
  readActions: readonly string[];
  /** What Site Write adds, one line each. */
  writeActions: readonly string[];
  scopeNote?: string;
  userNote?: string;
  /** Refuses every grant to CloudPanel Users and leaves the site tab out of their pages. */
  siteManagerOnly?: true;
  /** What Site Managers hold until an administrator saves a policy naming this addon. Off when unset; CloudPanel Users always start at Off. */
  siteManagerDefault?: "read" | "write";
  /** A tab in CloudPanel's site pages, drawn by `siteTabTarget()`. `siteTypes` limits it to those CloudPanel site types. */
  siteTab?: { label: string; siteTypes?: readonly string[] };
  /** Offered on /addons/access/preview, which needs a renderer in manager/access-preview.ts. */
  previewable?: true;
}

/** The site types Stager clones. */
export const STAGER_SITE_TYPES = ["php", "static", "reverse-proxy"] as const;

/**
 * The only addons that may ever be delegated to non-administrators, in the
 * Access page's order. Server-wide addons (System Tweaks, Firewall, Resource
 * Limits, SMTP Relay, Terminal, Manager), Redirects, Panel Tweaks, Security
 * Keys and WP Tools never belong here.
 */
const TABLE = {
  dns: {
    title: "DNS",
    summary: "Zone status, DNS sync, SSL retries, and verification TXT records.",
    readActions: [
      "HTTP and Mail role names",
      "Zone status, nameservers, and site records",
      "SSL status and site diagnostics",
    ],
    writeActions: [
      "Sync assigned DNS roles",
      "Retry Let's Encrypt on a self-signed site",
      "Add or remove safe verification TXT records",
    ],
    siteTab: { label: "DNS" },
    previewable: true,
  },
  git: {
    title: "Git Deploy",
    siteManagerDefault: "write",
    summary: "Repository, deploys, keys, webhooks, and a post-deploy shell command.",
    readActions: [
      "Repository, branch, post-deploy command, and public deploy key",
      "Deployment output",
    ],
    writeActions: [
      "Configure the repository and deploy",
      "Set a post-deploy shell command, run as the site user",
      "Generate or replace deploy keys",
      "Turn push webhooks on or off, and view or rotate the secret URL",
      "Disconnect Git Deploy",
    ],
    siteTab: { label: "Git" },
    previewable: true,
  },
  maintenance: {
    title: "Maintenance Mode",
    summary: "Per-site switch, bypass IPs, and custom page. Global stays admin-only.",
    readActions: [
      "Site maintenance state and per-site bypass IPs",
      "Maintenance page preview",
    ],
    writeActions: [
      "Toggle site maintenance mode",
      "Edit per-site bypass IPs",
      "Edit or reset the site's custom page",
    ],
    scopeNote: "Global maintenance stays administrator-only.",
    siteTab: { label: "Maintenance" },
    previewable: true,
  },
  instatic: {
    title: "Instatic CMS",
    siteManagerDefault: "write",
    summary: "Owned instances, updates, and snapshots. Creating or deleting needs Site Manager.",
    readActions: [
      "Owned Instatic instances and container status",
      "Logs and jobs",
    ],
    writeActions: [
      "Start, stop, restart, update, recreate, and snapshot owned instances",
      "Create and delete Instatic sites (Site Manager or Administrator; deleting also removes the CloudPanel site)",
    ],
    userNote: "Users manage assigned Instatic sites only. Creating and deleting Instatic sites requires Site Manager.",
  },
  stager: {
    title: "Stager",
    summary: "Staging clones and live promotions. Site Manager only.",
    readActions: [
      "Staging copies and promotion history on sites",
    ],
    writeActions: [
      "Clone sites to staging",
      "Promote staging copies back to live",
      "See generated database passwords, hidden at Read",
    ],
    scopeNote: "Instatic sites also need Instatic CMS Site Write to clone, promote, or show their Instatic passwords.",
    siteManagerOnly: true,
    userNote: "Site Manager only. Stager creates new CloudPanel sites, which Users cannot open.",
    siteTab: { label: "Staging", siteTypes: STAGER_SITE_TYPES },
    previewable: true,
  },
} as const satisfies Record<string, DelegatedAddon>;

export type DelegatableAddon = keyof typeof TABLE;

type AddonsWith<Field extends keyof DelegatedAddon> = {
  [Name in DelegatableAddon]: (typeof TABLE)[Name] extends Record<Field, unknown> ? Name : never;
}[DelegatableAddon];

export type SiteTabAddon = AddonsWith<"siteTab">;
export type PreviewableAddon = AddonsWith<"previewable">;

export const DELEGATED_ADDONS: Readonly<Record<DelegatableAddon, DelegatedAddon>> = TABLE;
export const DELEGATABLE_ADDONS = Object.keys(TABLE) as DelegatableAddon[];

/** Addons with a site tab, by name: the order the injector gives snippets that share an anchor. */
export const SITE_TAB_ADDONS = DELEGATABLE_ADDONS
  .filter((addon): addon is SiteTabAddon => DELEGATED_ADDONS[addon].siteTab !== undefined)
  .sort((a, b) => a.localeCompare(b));

export const PREVIEWABLE_ADDONS = DELEGATABLE_ADDONS
  .filter((addon): addon is PreviewableAddon => DELEGATED_ADDONS[addon].previewable === true);

export function isDelegatableAddon(addon: string): addon is DelegatableAddon {
  return Object.hasOwn(TABLE, addon);
}
