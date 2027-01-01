import { existsSync } from "node:fs";

export const PANEL_IDENTITY_PATH = "/etc/clp-addons/panel-identity.conf";

export const REPO = "7heMech/cloudpanel-addons";
/** The clp.7he.dev Worker's copies of REPO's releases, for when GitHub cannot answer. */
export const RELEASE_FALLBACK = "https://clp.7he.dev/releases";
const CLI_ARTIFACTS: Partial<Record<NodeJS.Architecture, string>> = {
  x64: "clp-addons-linux-x64",
  arm64: "clp-addons-linux-arm64",
};

/** The release asset built for `arch`; releases ship x64 and arm64 only. */
export function cliArtifactForArch(arch: string = process.arch): string {
  const artifact = CLI_ARTIFACTS[arch as NodeJS.Architecture];
  if (!artifact) throw new Error(`no clp-addons release is built for ${arch}; releases cover x64 and arm64`);
  return artifact;
}

export const CLI_ARTIFACT = cliArtifactForArch();
/** The gzipped copy a release publishes beside a binary. */
export const packedName = (artifact: string) => `${artifact}.gz`;
export const CLI_BIN = "/usr/local/bin/clp-addons";
export const LIBEXEC_DIR = "/usr/local/libexec/clp-addons";
/** Sigstore's trusted keys, cached where only root can write. */
export const SIGSTORE_DIR = `${LIBEXEC_DIR}/sigstore`;
/** The GitHub CLI that older releases installed to verify updates. */
export const LEGACY_GH = `${LIBEXEC_DIR}/gh`;

export const SERVICE_USER = "clp-addons";
export const SERVICE_GROUP = "clp-addons";
export const PANEL_USER = "clp";
export const PANEL_GROUP = "clp";
export const SHARED_GROUP = SERVICE_GROUP;

export const SOCKET_DIR = "/run/clp-addons";
export const SOCKET_PATH = `${SOCKET_DIR}/manager.sock`;
export const SESSION_DIR = "/home/clp/htdocs/app/files/var/sessions";
/** The php.ini the panel's own FPM pool runs with, per clp-php-fpm.service. */
export const PANEL_PHP_INI = "/home/clp/services/php-fpm/fpm/php.ini";
/** Per-version PHP config root; each `<X.Y>/fpm/conf.d` is scanned by that FPM. */
export const PHP_ROOT = "/etc/php";
/** Where the `php-fpm<X.Y>` binaries live, used to test a config before reload. */
export const PHP_FPM_BIN_DIR = "/usr/sbin";
/** The panel's own PHP-FPM service. It scans its configured PHP version's
 *  `conf.d` (8.1 by default), so a drop-in written into every version reaches
 *  the panel and the root File Manager pool. */
export const PANEL_FPM_UNIT = "clp-php-fpm.service";
/** The platform's upload-progress guard, written into every `<X.Y>/fpm/conf.d`. */
export const PHP_GUARD_INI_NAME = "99-clp-addons-upload-progress.ini";

export const MANAGER_UNIT = "clp-addons.service";
export const AUTH_SOCKET_UNIT = "clp-addons-auth.socket";
export const AUTH_SERVICE_UNIT = "clp-addons-auth.service";
export const AUTH_SOCKET_PATH = `${SOCKET_DIR}/auth.sock`;
export const PANEL_DB = "/home/clp/htdocs/app/data/db.sq3";
/** The panel database's directory, where its rollback journal comes and goes with every write. */
export const PANEL_DB_DIR = "/home/clp/htdocs/app/data";
/** Site vhosts, which stay with the distro Nginx in both panel layouts. */
export const DISTRO_NGINX_SITES_DIR = "/etc/nginx/sites-enabled";
/** Where CloudPanel writes each site's certificate, `<domain>.crt`, which its vhost names. */
export const NGINX_CERTIFICATES_DIR = "/etc/nginx/ssl-certificates";
const PANEL_NGINX_DIR = "/home/clp/services/nginx";

interface NginxLayout {
  sitesDir: string;
  /** Config root to hand `nginx -t -c`, when the instance has its own. */
  configFile: string | null;
  service: string;
  /** The resolved tree is owned by the panel user rather than by root. */
  panelOwned: boolean;
}

/**
 * CloudPanel 6 moved the panel onto its own Nginx instance under
 * /home/clp/services/nginx, run by clp-nginx.service, and left the site vhosts
 * with the distro instance. Detect on the tree and unit rather than a panel
 * version string: both layouts are in the field, and the version does not say
 * which one an install has.
 */
export function nginxLayout(panelDir = PANEL_NGINX_DIR): NginxLayout {
  if (existsSync(`${panelDir}/nginx.conf`) && existsSync(`${panelDir}/sites-enabled`)) {
    return {
      sitesDir: `${panelDir}/sites-enabled`,
      configFile: `${panelDir}/nginx.conf`,
      service: "clp-nginx",
      panelOwned: true,
    };
  }
  return { sitesDir: DISTRO_NGINX_SITES_DIR, configFile: null, service: "nginx", panelOwned: false };
}
export const NGINX_PROXY_STATE_DIR = "/var/lib/clp-addons/nginx";
export const NGINX_GLOBAL_SETTINGS = "/etc/nginx/global_settings";
/** Maintenance Mode's check, which each site vhost includes. */
export const MAINTENANCE_INCLUDE_PATH = "/etc/nginx/clp-addons-maintenance.conf";
export const CLOUDFLARE_IPS_PATH = "/etc/nginx/cloudflare/ips";
export const NGINX_MAINTENANCE_STATE_DIR = "/var/lib/clp-addons/nginx-maintenance";

const PANEL_APP = "/home/clp/htdocs/app/files";
export const TEMPLATES_DIR = `${PANEL_APP}/templates`;
/** Where the panel keeps its sessions, cache and one-time sign-in tokens. */
export const PANEL_VAR_DIR = `${PANEL_APP}/var`;
export const TWIG_CACHE_DIR = `${PANEL_APP}/var/cache`;
/** Where Symfony's filesystem cache pool keeps the panel's own cached values. */
export const PANEL_CACHE_POOL_DIR = `${PANEL_APP}/var/cache/prod/pools/app`;

/** Who must own a file this project wrote as root for it to be trusted. */
export const ROOT_UID = 0;
export const CONFIG_DIR = "/etc/clp-addons";
export const STATE_DIR = "/var/lib/clp-addons";
/** Shared Cloudflare API connections, read by DNS, Redirects, Firewall and Setup. */
export const CLOUDFLARE_STATE_DIR = `${STATE_DIR}/cloudflare`;
/** An addon is enabled while this file exists. */
export const addonConfigFile = (addon: string) => `${CONFIG_DIR}/${addon}.conf`;
/** What an addon keeps, which disabling leaves in place. */
export const addonStateDir = (addon: string) => `${STATE_DIR}/${addon}`;
export const ARTIFACT_MANIFEST_PATH = `${STATE_DIR}/artifacts.json`;
export const TEMPLATE_STATE_DIR = `${STATE_DIR}/templates`;
export const LOCK_DIR = "/run/lock/clp-addons";
export const SYSTEMD_DIR = "/etc/systemd/system";
/** Runs `clp-addons apt-hook` around unattended-upgrades' daily run. */
export const APT_UPGRADE_DROPIN = "apt-daily-upgrade.service.d/50-clp-addons.conf";
/**
 * Present while edits to package conffiles are given back for an upgrade run.
 * Root-only: the manager owns /run/clp-addons, and root writes this flag.
 */
export const CONFFILES_RELEASED_FLAG = `${LOCK_DIR}/conffiles-released`;
/** Operator-editable schedule for Instatic's recovery snapshots. */
export const INSTATIC_BACKUP_CRON = "/etc/cron.d/clp-addons-instatic-backup";

export const RECONCILE_SERVICE = "clp-addons-reconcile.service";
export const RECONCILE_TIMER = "clp-addons-reconcile.timer";
export const RECONCILE_PATH = "clp-addons-anchor.path";
export const ANCHOR_SERVICE = "clp-addons-anchor.service";
export const NEW_SITES_SERVICE = "clp-addons-new-sites.service";
export const NEW_SITES_PATH = "clp-addons-new-sites.path";
export const CERTIFICATES_SERVICE = "clp-addons-certificates.service";
export const CERTIFICATES_PATH = "clp-addons-certificates.path";
export const FIREWALL_SERVICE = "clp-addons-firewall.service";
/** The Cloudflare Tunnel Firewall sets up for the panel's domain. It runs without clp-addons, so nothing else manages it. */
export const PANEL_TUNNEL_UNIT = "clp-addons-tunnel.service";
/** Runs beside it only while that one is replaced. */
export const PANEL_TUNNEL_NEXT_UNIT = "clp-addons-tunnel-next.service";
export const FIREWALL_PATH = "clp-addons-firewall.path";
/** ufw's own rule files, which CloudPanel's Firewall page rebuilds. */
export const UFW_DIR = "/etc/ufw";
export const UFW_RULE_FILES = [`${UFW_DIR}/user.rules`, `${UFW_DIR}/user6.rules`];
/** pam_motd runs these at SSH login; CloudPanel's upgrades empty it and add their banner. */
export const UPDATE_MOTD_DIR = "/etc/update-motd.d";
/** Started by `sync-sites` only while a new site's vhost waits for its row, or an addon waits for a new site. */
export const NEW_SITE_ROWS_PATH = "clp-addons-new-site-rows.path";
/** The site domains the new-site hooks last ran for. */
export const NEW_SITES_SEEN_FILE = `${STATE_DIR}/new-sites-seen.json`;

export const LEGACY_UNITS = [
  "clp-addons-php-resources.service",
  "clp-addons-php-resources-reconcile.service",
  "clp-addons-php-resources-reconcile.timer",
  "clp-addons-php-resources-reconcile.path",
  // SMTP Relay's own new-site watcher, before the shared one.
  "clp-addons-smtp-reconcile.path",
  "clp-addons-smtp-reconcile.service",
  // Cloudflare IP Access's one-minute check for new sites, before the shared watcher.
  "clp-addons-cloudflare-ips-reconcile.timer",
  "clp-addons-cloudflare-ips-reconcile.service",
];

