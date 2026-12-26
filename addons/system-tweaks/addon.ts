import { handle } from "./app/index";
import {
  restoreSystemTweaks, runSyncPhpPoolsCommand, runSystemTweaksAction, systemTweaksLoginJails, systemTweaksBackupCompression, systemTweaksMaintenance,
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
    "Its default protections for Nginx, PHP, phpMyAdmin, File Manager, clpctl and CloudPanel's sign-in switch on at once, CloudPanel's telemetry is blocked, and SSH logins show a server summary. Each has its own switch.",
    "Your browser may ask you to accept a new certificate on port 8443. Sites behind a public proxy other than Cloudflare stop seeing their visitors' IPs, and site users can no longer run clpctl db:import.",
    "If fail2ban is installed, it starts. Five failed logins within an hour at CloudPanel's custom domain then block that address from HTTPS on every site for an hour.",
  ],
  disabling: [
    "Its protections are taken off, the automatic updates it set up stop, and CloudPanel goes back to its own PHP version. If you limited MySQL to this server, that lasts until MySQL next restarts.",
    "The PHP upload-progress fix stays on, or comes back if you switched it off. The port 8443 certificate, fail2ban and backups already compressed stay too.",
  ],
  recommended: true,
  added: "2.0.0",
  changed: [
    { in: "2.2.0", note: "Switching a protection or automatic updates (or their Nginx, MySQL or CloudPanel option) off, moving the panel's PHP to an older version or disabling System Tweaks now asks for your 2FA code or a passkey. 2FA or an administrator added in the last 24 hours does not count until root runs clp-addons step-up trust <user>." },
    { in: "2.2.0", note: "Cloudflare visitor IPs moved to Firewall." },
    { in: "2.2.0", note: "With site Nginx values checked, a site's Varnish server must be an IP address or localhost. A site that names another host is served without Varnish until you enter its IP address, and Hardening lists it." },
    { in: "2.2.0", note: "Restrict clpctl for site users now works on Debian 11, Ubuntu 22.04 and Ubuntu 26.04 too, where it stayed paused. Site users there can no longer run clpctl db:import." },
    { in: "2.2.0", note: "System Tweaks now splits into Updates, Hardening, Failed logins, Remote backups and SSH login tabs. Setup's port 8443 certificate step is titled Use a unique panel certificate, as in Hardening." },
    { in: "2.2.0", note: "Automatic updates now offer a schedule choice of every hour (default), every 6 hours, or once a day." },
    { in: "2.2.0", note: "Setup shows Action needed when the sites' Nginx answers hostnames it has no site for." },
    { in: "2.2.0", note: "Failed logins through the panel's custom domain count from seconds after you save it, not up to 15 minutes later." },
    { in: "2.1.0", note: "Lock settings moved into the Hardening card." },
    { in: "2.1.0", note: "Sites behind Cloudflare see the visitor's IP; move a vhost's port 8080 IP rules to its first server." },
    { in: "2.1.0", note: "Lock settings turns every protection on, and only root can unlock. New installs start locked; updates don't." },
    { in: "2.1.0", note: "SSH logins show a server summary instead of CloudPanel's banner." },
    { in: "2.1.0", note: "Settings is now Hardening, and adds MySQL on this server only, off by default." },
    { in: "2.1.0", note: "clp-agent no longer sends CloudPanel your domains and panel users." },
    { in: "2.0.0", note: "Adds default server hardening protections; accept the panel's new certificate once." },
  ],
  targets: [],
  setup: SYSTEM_TWEAKS_SETUP,
  actionNeeded: [{ id: "default-server", check: () => defaultServerCheck() }],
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
  },
  conffiles: [
    { path: DEFAULT_REAL_IP_PATHS.nginxConf, marker: REAL_IP_MARKER, release: () => releaseRealIp() },
  ],
  phpGuardOff: () => systemTweaksPhpGuardOff(),
  deactivate: () => withdrawSystemTweaks(),
  activate: (wasEnabled) => restoreSystemTweaks({}, wasEnabled),
});
