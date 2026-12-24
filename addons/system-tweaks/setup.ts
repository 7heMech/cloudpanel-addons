import type { SetupCheck, SetupStep } from "../../lib/addon-definition";
import { loginJailsStatus, PANEL_JAIL, type LoginJailsStatus } from "./login-jails";
import { panelCertStatus, type PanelCertStatus } from "./panel-cert";
import { phpMyAdminStatus, type PhpMyAdminStatus } from "./phpmyadmin";
import { realIpStatus, type RealIpStatus } from "./real-ip";
import { updatesSwitch, type UpdatesStatus } from "./updates";
import { systemRun, type Run } from "../../lib/apt";

const PAGE = "/addons/system-tweaks/";

/** Setup runs on every page an administrator opens, so a command it waits on gets far less than a change does. */
const quick: Run = (command, args, env) => systemRun(command, args, env, 5_000);

export function panelCertCheck(status: PanelCertStatus): SetupCheck {
  if (status.problem) return { state: "todo", reason: status.problem };
  if (status.kind === "unknown") return { state: "na", reason: "No panel certificate CloudPanel serves on 8443 was found" };
  if (status.kind === "shared") return { state: "todo", reason: "The panel serves CloudPanel's default certificate" };
  return { state: "done", reason: status.kind === "own" ? "The panel serves a certificate of its own" : "The panel serves a certificate made for this server" };
}

export function loginJailsCheck(status: LoginJailsStatus): SetupCheck {
  if (status.panelLog === null) return { state: "na", reason: "This CloudPanel has no panel Nginx to watch" };
  if (status.missing.length) return { state: "todo", reason: `${status.missing.join(" and ")} ${status.missing.length > 1 ? "are" : "is"} not installed` };
  if (status.service !== "active") return { state: "todo", reason: "fail2ban is not running" };
  if (!status.running.includes(PANEL_JAIL) || !status.panelLog) return { state: "todo", reason: "The panel's login jail is off" };
  return { state: "done", reason: status.running.includes("sshd") ? "Failed panel and SSH logins are banned" : "Failed panel logins are banned" };
}

export function realIpCheck(status: RealIpStatus): SetupCheck {
  if (status.problem) return { state: "todo", reason: status.problem };
  return status.trustsAnyAddress
    ? { state: "todo", reason: "Untrusted visitor IP headers are accepted" }
    : { state: "done", reason: "Visitor IP headers are trusted only from local and private proxies" };
}

export function phpMyAdminCheck(status: PhpMyAdminStatus): SetupCheck {
  if (status.problem) return { state: "todo", reason: status.problem };
  return status.active
    ? { state: "done", reason: "phpMyAdmin restrictions are active" }
    : { state: "todo", reason: "phpMyAdmin restrictions are off" };
}

export function updatesCheck(status: Pick<UpdatesStatus, "installed" | "enabled">): SetupCheck {
  if (!status.installed) return { state: "todo", reason: "unattended-upgrades is not installed" };
  return status.enabled
    ? { state: "done", reason: "Security updates install automatically" }
    : { state: "todo", reason: "Updates are installed by hand" };
}

export const SYSTEM_TWEAKS_SETUP: SetupStep[] = [
  {
    id: "panel-cert", level: "secure", title: "Port 8443 certificate", href: `${PAGE}#tweak-replacePanelCert`,
    why: "Replaces the default port 8443 certificate with one generated for this server.",
    check: () => panelCertCheck(panelCertStatus()),
  },
  {
    id: "login-jails", level: "secure", title: "Block failed logins", href: `${PAGE}#st-failed-logins`,
    why: "Bans repeated failed CloudPanel and SSH login attempts with fail2ban.",
    check: () => loginJailsCheck(loginJailsStatus({ run: quick }, { details: false })),
  },
  {
    id: "real-ip", level: "secure", title: "Forged visitor IPs", href: `${PAGE}#tweak-blockForgedRealIp`,
    why: "Restricts trusted visitor IP headers to local and private proxies so clients cannot spoof their IP.",
    check: () => realIpCheck(realIpStatus()),
  },
  {
    id: "phpmyadmin", level: "secure", title: "Lock down phpMyAdmin", href: `${PAGE}#tweak-protectPhpMyAdmin`,
    why: "Hardens phpMyAdmin access rules and hides unused phpMyAdmin files.",
    check: () => phpMyAdminCheck(phpMyAdminStatus()),
  },
  {
    id: "updates", level: "secure", title: "Automatic updates", href: `${PAGE}#st-updates`,
    why: "Installs distro and CloudPanel PHP security updates automatically via unattended-upgrades.",
    check: () => updatesCheck(updatesSwitch({ run: quick })),
  },
];
