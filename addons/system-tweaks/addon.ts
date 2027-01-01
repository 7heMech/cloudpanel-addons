import { handle } from "./app/index";
import {
  restoreSystemTweaks, runAccountMailCommand, systemTweaksAccountMailNeeds, runSyncPhpPoolsCommand, runSystemTweaksAction, systemTweaksLoginJails, systemTweaksBackupCompression, systemTweaksMaintenance,
  systemTweaksMotd, systemTweaksPhpGuardOff, systemTweaksPhpMyAdmin, systemTweaksVarnish, withdrawSystemTweaks,
} from "./action";
import { DEFAULT_REAL_IP_PATHS, REAL_IP_MARKER, releaseRealIp } from "./real-ip";
import { runSyncVarnishCommand } from "./varnish-backend";
import { defineAddon } from "../../lib/addon-definition";
import { SYSTEM_TWEAKS_SETUP } from "./setup";
import { defaultServerCheck } from "./default-server";

export const SYSTEM_TWEAKS_ADDON = defineAddon({
  name: "system-tweaks",
  title: "System Tweaks",
  description: "Server security, automatic updates, panel PHP, remote backup compression, SSH login message.",
  docs: "docs/system-tweaks.md",
  enabling: [
    "Its default protections for Nginx, PHP, phpMyAdmin, File Manager, clpctl and CloudPanel's sign-in switch on at once, CloudPanel's telemetry is blocked, and SSH logins show a server summary. Each has its own switch. Temp files PHP and ImageMagick left in /tmp are deleted once idle for 2 to 24 hours.",
    "Your browser may ask you to accept a new certificate on port 8443. Sites behind a public proxy other than Cloudflare stop seeing their visitors' IPs, and site users can no longer run clpctl db:import.",
    "If fail2ban is installed, it starts. Five failed logins within an hour at CloudPanel's custom domain then block that address from HTTPS on every site for an hour.",
  ],
  disabling: [
    "Its protections are taken off, the automatic updates it set up and account emails stop, and CloudPanel goes back to its own PHP version. If you limited MySQL to this server, that lasts until MySQL next restarts.",
    "The PHP upload-progress fix stays on, or comes back if you switched it off. The port 8443 certificate, fail2ban and backups already compressed stay too.",
  ],
  recommended: true,
  added: "2.0.0",
  changed: [
    { in: "2.5.1", note: "Emails people when their account changes, and administrators when one is added or a new addons version is out." },
    { in: "2.5.0", note: "Choose how often automatic updates run." },
    { in: "2.1.0", note: "Settings is now Hardening, and root can lock every protection on." },
  ],
  targets: [],
  setup: SYSTEM_TWEAKS_SETUP,
  actionNeeded: [
    { id: "default-server", check: () => defaultServerCheck() },
    { id: "account-emails", check: () => systemTweaksAccountMailNeeds() },
  ],
  handler: handle,
  action: runSystemTweaksAction,
  repair: {
    label: "system tweaks",
    run: () => systemTweaksMaintenance(),
  },
  newSites: {
    label: "system tweaks Varnish backends",
    run: () => systemTweaksVarnish(),
  },
  // Saving the panel's custom domain rewrites its vhost, then writes its certificate.
  certificates: {
    label: "login jails",
    run: () => systemTweaksLoginJails(),
  },
  // CloudPanel rewrites its phpMyAdmin vhost, replaces its app tree on an
  // update, and an upgrade empties /etc/update-motd.d and puts its banner back.
  anchors: [
    { label: "phpMyAdmin rules", run: () => systemTweaksPhpMyAdmin() },
    { label: "remote backup compression", run: () => systemTweaksBackupCompression() },
    { label: "SSH login message", run: () => systemTweaksMotd() },
  ],
  commands: {
    // nginx's unit runs this before it loads the vhosts; its failure does not stop the reload.
    "sync-varnish": {
      root: true,
      run: runSyncVarnishCommand,
    },
    // Every PHP-FPM unit runs this before it starts, and before and after it reloads; its failure does not stop PHP-FPM.
    "sync-php-pools": {
      root: true,
      run: runSyncPhpPoolsCommand,
    },
    // Its timer runs this every minute while an account email is on.
    "account-mail": {
      root: true,
      enabledOnly: true,
      run: runAccountMailCommand,
    },
  },
  conffiles: [
    { path: DEFAULT_REAL_IP_PATHS.nginxConf, marker: REAL_IP_MARKER, release: () => releaseRealIp() },
  ],
  phpGuardOff: () => systemTweaksPhpGuardOff(),
  deactivate: () => withdrawSystemTweaks(),
  activate: (wasEnabled) => restoreSystemTweaks({}, wasEnabled),
});
