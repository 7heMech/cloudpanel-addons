import { handle } from "./app/index";
import {
  restoreSystemTweaks, runSystemTweaksAction, systemTweaksLoginJails, systemTweaksPhpPools, systemTweaksBackupCompression, systemTweaksMaintenance,
  systemTweaksMotd, systemTweaksPhpGuardOff, systemTweaksPhpMyAdmin, systemTweaksVarnish, withdrawSystemTweaks,
} from "./action";
import { DEFAULT_REAL_IP_PATHS, REAL_IP_MARKER, releaseRealIp } from "./real-ip";
import { syncVarnishBackends } from "./varnish-backend";
import { fatal, log } from "../../lib/log";
import type { AddonDefinition } from "../../lib/addon-definition";
import { SYSTEM_TWEAKS_SETUP } from "./setup";
import { defaultServerCheck } from "./default-server";

export const SYSTEM_TWEAKS_ADDON: AddonDefinition = {
  name: "system-tweaks",
  title: "System Tweaks",
  description: "Server security, automatic updates, panel PHP, remote backup compression, SSH login message.",
  docs: "docs/system-tweaks.md",
  recommended: true,
  added: "2.0.0",
  changed: [
    { in: "2.2.0", note: "Switching a protection or automatic updates (or their Nginx, MySQL or CloudPanel option) off, moving the panel's PHP to an older version or disabling System Tweaks now asks for your 2FA code or a passkey. 2FA or an administrator added in the last 24 hours does not count until root runs clp-addons step-up trust <user>." },
    { in: "2.2.0", note: "Cloudflare visitor IPs moved to Firewall." },
    { in: "2.2.0", note: "System Tweaks now splits into Hardening, Failed logins, Updates, Panel PHP and Backups & SSH tabs. Setup's port 8443 certificate step is titled Port 8443 certificate." },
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
      run: (argv) => {
        if (argv.length) fatal("sync-varnish takes no arguments");
        const refused = syncVarnishBackends();
        if (refused.length) log.warn(`Varnish server refused, so these sites skip Varnish: ${refused.join(", ")}`);
      },
    },
    // Every PHP-FPM unit runs this before it starts, and before and after it reloads; its failure does not stop PHP-FPM.
    "sync-php-pools": {
      root: true,
      run: (argv) => {
        if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--before-reload")) fatal("sync-php-pools takes only --before-reload");
        systemTweaksPhpPools({}, argv[0] === "--before-reload");
      },
    },
  },
  conffiles: [
    { path: DEFAULT_REAL_IP_PATHS.nginxConf, marker: REAL_IP_MARKER, release: () => releaseRealIp() },
  ],
  phpGuardOff: () => systemTweaksPhpGuardOff(),
  deactivate: () => withdrawSystemTweaks(),
  activate: (wasEnabled) => restoreSystemTweaks({}, wasEnabled),
};
