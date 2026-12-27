// `install-updates` installs one fixed package; no verb takes a package name, a path or an apt option.
// `lock` marks the protections `clp-addons lock system-tweaks` holds: while locked, the web may
// only switch them on, and move the panel's PHP only to a newer version.
// `lock-settings` switches every `"on"` protection on and then locks.
// `stepUp` marks what needs a fresh second factor: what the lock would refuse, and automatic updates switched off.
// Keep runtime imports out of this file; type-only imports are erased at build time.
import type { SystemTweaksState } from "./registry";

export const SYSTEM_TWEAKS_VERBS = {
  state: { web: "admin" },
  // Off for automatic updates or one of its origins; the schedule and reboot timing stay free.
  "set-updates": { web: "admin", stepUp: { offExcept: ["schedule", "reboot", "rebootTime"] } },
  "install-updates": { web: "admin" },
  "set-upload-guard": { web: "admin", lock: "on", stepUp: "off" },
  "set-real-ip": { web: "admin", lock: "on", stepUp: "off" },
  "set-panel-cert": { web: "admin", lock: "on", stepUp: "off" },
  "set-vhost-guard": { web: "admin", lock: "on", stepUp: "off" },
  "set-phpmyadmin": { web: "admin", lock: "on", stepUp: "off" },
  "set-file-manager-guard": { web: "admin", lock: "on", stepUp: "off" },
  "set-clpctl-guard": { web: "admin", lock: "on", stepUp: "off" },
  "set-backup-compression": { web: "admin" },
  "set-telemetry": { web: "admin", lock: "on", stepUp: "off" },
  "set-motd": { web: "admin" },
  "set-panel-php": { web: "admin", lock: "newer", stepUp: "older" },
  "set-php-pools": { web: "admin", lock: "on", stepUp: "off" },
  "set-login-jails": { web: "admin", lock: "on", stepUp: "off" },
  "set-account-mail": { web: "admin", lock: "on", stepUp: "off" },
  // Locked, it still sets up the first sender and sends a test from the one there is.
  "set-account-mail-sender": { web: "admin", lock: "newer", stepUp: "change" },
  "install-fail2ban": { web: "admin" },
  unban: { web: "admin" },
  "set-database-loopback": { web: "admin", lock: "on", stepUp: "off" },
  "lock-settings": { web: "admin" },
} as const;

export type SystemTweaksVerbResults = Record<keyof typeof SYSTEM_TWEAKS_VERBS, SystemTweaksState>;
