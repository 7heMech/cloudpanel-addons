import { NO_ACCOUNT_MAIL } from "./fixtures/account-mail";
import { afterEach, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { X509Certificate } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCommand, type CommandResult } from "../lib/command";
import { inspectPhpGuard, reconcilePhpGuard, type PhpGuardOptions } from "../lib/php-guard";
import {
  executeSystemTweaksAction, lockSettingsStep, readSettings, restoreSystemTweaks, systemTweaksMaintenance, systemTweaksMotd, systemTweaksPhpGuardOff, systemTweaksPhpMyAdmin, systemTweaksPhpPools, systemTweaksUpkeep, withdrawSystemTweaks,
  type SystemTweaksOptions, type SystemTweaksPaths,
} from "../addons/system-tweaks/action";
import { LOCK_SETTINGS, type SystemTweaksState } from "../addons/system-tweaks/registry";
import {
  allowedPatterns, coverageOf, dropInFor, fnmatch, parseAptConfig, parsePolicy, updatesStatus, updatesSwitch,
  DEFAULT_UPDATE_SETTINGS, SCHEDULE_ERROR, UPDATE_SCHEDULES, validUpdateSchedule, type UpdatesStatus,
} from "../addons/system-tweaks/updates";
import { iniBoolean, iniSetting, phpDefaultUploadProgress, UPLOAD_GUARD_TWEAK, uploadProgressStatus, type FpmUploadProgress } from "../addons/system-tweaks/upload-progress";
import { settingLineHtml } from "../lib/app-ui";
import { PANEL_CERT_TWEAK } from "../addons/system-tweaks/panel-cert";
import { lockableRow, mismatchLine, reasonFold, statusLine } from "../addons/system-tweaks/app/rows";
import { dashboardView } from "../addons/system-tweaks/app/views";
import { isSwitchVerb } from "../addons/system-tweaks/app/service";
import { releaseRealIp } from "../addons/system-tweaks/real-ip";
import WRAPPER_SCRIPT from "../addons/system-tweaks/clpctl-wrapper.sh" with { type: "text" };
import { DEFAULT_BACKUP_COMPRESSION } from "../addons/system-tweaks/backup-compression";
import { panelCodeFingerprint } from "../addons/system-tweaks/panel-code";
import { MOTD_SCRIPT, applyMotd } from "../addons/system-tweaks/motd";
import { DATABASE_FILE } from "../addons/system-tweaks/database";
import { SYSTEM_TWEAKS_VERBS } from "../addons/system-tweaks/verbs";
import { VHOST_GUARD_SCRIPT } from "../addons/system-tweaks/vhost-guard";
import { FILE_MANAGER_GUARD_SCRIPT } from "../addons/system-tweaks/file-manager-guard";
import { SETTING_LINES_JS } from "../lib/app-ui";
import { RUN_REPAIR } from "../lib/notices";
import { lockedAddons } from "../lib/root-locks";

// CloudPanel's original /usr/bin/clpctlWrapper (cloudpanel 2.5.4-3), whose SHA-256
// is in KNOWN_ORIGINAL_SHA256, so the guard treats it as a known original.
const CLPCTL_ORIGINAL = Buffer.from(
  "IyEvYmluL2Jhc2gKYWRkc2xhc2hlcygpewogIGxvY2FsIGlucHV0PSIkMSIKICBsb2NhbCBlc2Nh" +
  "cGVkPSIke2lucHV0Ly9cXC9cXFxcfSIKICBlc2NhcGVkPSIke2VzY2FwZWQvL1xgL1xcXGB9Igog" +
  "IGVzY2FwZWQ9IiR7ZXNjYXBlZC8vXCgvXFxcKH0iCiAgZXNjYXBlZD0iJHtlc2NhcGVkLy9cKS9c" +
  "XFwpfSIKICBlc2NhcGVkPSIke2VzY2FwZWQvL1wkL1xcXCR9IgogIGVzY2FwZWQ9IiR7ZXNjYXBl" +
  "ZC8vXFxcIi9cXFxcXCJ9IgogIGVjaG8gIiRlc2NhcGVkIgp9CmlmIFsgIiQjIiAtZXEgMCBdOyB0" +
  "aGVuCiAgQ09NTUFORD0iL3Vzci9iaW4vcGhwOC4xIC1jIC9ob21lL2NscC9zZXJ2aWNlcy9waHAt" +
  "ZnBtL2NsaS9waHAuaW5pIC9ob21lL2NscC9odGRvY3MvYXBwL2ZpbGVzL2Jpbi9jbHBjdGwgJEAi" +
  "CmVsc2UKICBhcmdzPSQoYWRkc2xhc2hlcyAiJChwcmludGYgJyAiJXEiJyAiJEAiKSIpCiAgaWYg" +
  "ZWNobyAiJGFyZ3MiIHwgZ3JlcCAtcSAnXFxuJzt0aGVuCiAgICBlY2hvICJJbnZhbGlkIGNvbW1h" +
  "bmQiO2V4aXQKICBlbGlmIGVjaG8gIiRhcmdzIiB8IGdyZXAgLXEgJ1xccic7dGhlbgogICAgZWNo" +
  "byAiSW52YWxpZCBjb21tYW5kIjtleGl0CiAgZmkKICBDT01NQU5EPSIvdXNyL2Jpbi9waHA4LjEg" +
  "LWMgL2hvbWUvY2xwL3NlcnZpY2VzL3BocC1mcG0vY2xpL3BocC5pbmkgL2hvbWUvY2xwL2h0ZG9j" +
  "cy9hcHAvZmlsZXMvYmluL2NscGN0bCAkYXJncyIKZmkKc3UgLXMgL2Jpbi9iYXNoIC1jICIkQ09N" +
  "TUFORCIgY2xw",
  "base64",
).toString("utf8");

const dirs: string[] = [];
const listeners: { stop(): void }[] = [];
afterEach(() => {
  for (const listener of listeners.splice(0)) listener.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clp-system-tweaks-"));
  dirs.push(dir);
  return dir;
}

const DEBIAN_POLICY = `Package files:
 100 /var/lib/dpkg/status
     release a=now
1000 https://d17k9fuiwb52nc.cloudfront.net bookworm/php-8.3 amd64 Packages
     release o=packages-v1.cloudpanel.io,n=bookworm,c=php-8.3,b=amd64
     origin d17k9fuiwb52nc.cloudfront.net
1000 https://d17k9fuiwb52nc.cloudfront.net bookworm/php-8.1 amd64 Packages
     release o=packages-v1.cloudpanel.io,n=bookworm,c=php-8.1,b=amd64
     origin d17k9fuiwb52nc.cloudfront.net
1000 https://d17k9fuiwb52nc.cloudfront.net bookworm/nginx amd64 Packages
     release o=packages-v1.cloudpanel.io,n=bookworm,c=nginx,b=amd64
     origin d17k9fuiwb52nc.cloudfront.net
1000 https://d17k9fuiwb52nc.cloudfront.net bookworm/percona-server-server-8.0 amd64 Packages
     release o=packages-v1.cloudpanel.io,n=bookworm,c=percona-server-server-8.0,b=amd64
     origin d17k9fuiwb52nc.cloudfront.net
1000 https://d17k9fuiwb52nc.cloudfront.net bookworm/main amd64 Packages
     release o=packages-v1.cloudpanel.io,n=bookworm,c=main,b=amd64
     origin d17k9fuiwb52nc.cloudfront.net
 500 http://mirror.hetzner.com/debian/security bookworm-security/main amd64 Packages
     release v=12,o=Debian,a=oldstable-security,n=bookworm-security,l=Debian-Security,c=main,b=amd64
     origin mirror.hetzner.com
 500 http://mirror.hetzner.com/debian/packages bookworm-updates/main amd64 Packages
     release v=12-updates,o=Debian,a=oldstable-updates,n=bookworm-updates,l=Debian,c=main,b=amd64
     origin mirror.hetzner.com
 500 http://mirror.hetzner.com/debian/packages bookworm/main amd64 Packages
     release v=12.15,o=Debian,a=oldstable,n=bookworm,l=Debian,c=main,b=amd64
     origin mirror.hetzner.com
Pinned packages:
`;

const DEBIAN_STOCK_DUMP = `APT::Periodic::Update-Package-Lists "0";
APT::Periodic::Unattended-Upgrade "0";
Unattended-Upgrade::Origins-Pattern "";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename},label=Debian";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename},label=Debian-Security";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename}-security,label=Debian-Security";
`;

const debian = { id: "Debian", codename: "bookworm" };

function covered(rows: ReturnType<typeof coverageOf>): Record<string, string> {
  return Object.fromEntries(rows.map((row) => [row.name, row.covered]));
}

test("Debian's own patterns leave every CloudPanel repository uncovered", () => {
  const rows = coverageOf(parsePolicy(DEBIAN_POLICY), allowedPatterns(parseAptConfig(DEBIAN_STOCK_DUMP)), debian);
  expect(covered(rows)).toEqual({
    "CloudPanel PHP": "none",
    Nginx: "none",
    MySQL: "none",
    CloudPanel: "none",
    "Debian bookworm-security": "all",
    "Debian bookworm-updates": "none",
    "Debian bookworm": "all",
  });
  expect(rows.find((row) => row.name === "CloudPanel PHP")!.detail).toBe("8.1, 8.3");
});

// What apt-cache policy shows for CloudPanel's repositories on the other boxes:
// arm64 has its own origin and CDN host, and Debian 13's Release has no Origin.
const cloudPanelPolicy = (site: string, origin: string, codename: string, arch: string) =>
  ["php-8.3", "php-8.1", "nginx", "percona-server-server-8.0", "main"].map((component) =>
    `1000 https://${site} ${codename}/${component} ${arch} Packages
     release ${origin ? `o=${origin},` : ""}n=${codename},c=${component},b=${arch}
     origin ${site}
`).join("");

const CLOUDPANEL_BOXES = {
  "x64 Debian 12": { arch: "x64", codename: "bookworm", policy: cloudPanelPolicy("d17k9fuiwb52nc.cloudfront.net", "packages-v1.cloudpanel.io", "bookworm", "amd64") },
  "x64 Debian 13": { arch: "x64", codename: "trixie", policy: cloudPanelPolicy("d17k9fuiwb52nc.cloudfront.net", "", "trixie", "amd64") },
  "arm64 Debian 12": { arch: "arm64", codename: "bookworm", policy: cloudPanelPolicy("d2xpdm4jldf31f.cloudfront.net", "packages-arm-v1.cloudpanel.io", "bookworm", "arm64") },
  "arm64 Debian 13": { arch: "arm64", codename: "trixie", policy: cloudPanelPolicy("d2xpdm4jldf31f.cloudfront.net", "", "trixie", "arm64") },
};

test("the fixtures carry each box's own CloudPanel Release fields", () => {
  const [php] = parsePolicy(CLOUDPANEL_BOXES["arm64 Debian 13"].policy);
  expect(php).toEqual({ origin: "", label: "", archive: "", codename: "trixie", component: "php-8.3", site: "d2xpdm4jldf31f.cloudfront.net" });
  expect(parsePolicy(CLOUDPANEL_BOXES["arm64 Debian 12"].policy)[0]!.origin).toBe("packages-arm-v1.cloudpanel.io");
  expect(parsePolicy(CLOUDPANEL_BOXES["x64 Debian 13"].policy)[0]!.site).toBe("d17k9fuiwb52nc.cloudfront.net");
});

test("CloudPanel's repositories are recognised on every architecture and Debian release, and the drop-in covers them", () => {
  for (const [box, { arch, codename, policy }] of Object.entries(CLOUDPANEL_BOXES)) {
    const distro = { id: "Debian", codename };
    const sources = parsePolicy(policy);
    const ours = [...dropInFor({ ...DEFAULT_UPDATE_SETTINGS, enabled: true, panel: true }, "Debian", arch).matchAll(/^\t"(.*)";$/gm)].map((match) => match[1]!);
    expect([box, covered(coverageOf(sources, [], distro))]).toEqual([box, { "CloudPanel PHP": "none", Nginx: "none", CloudPanel: "none", MySQL: "none" }]);
    expect([box, covered(coverageOf(sources, ours, distro))]).toEqual([box, { "CloudPanel PHP": "all", Nginx: "all", CloudPanel: "all", MySQL: "none" }]);
  }
});

test("the drop-in names only the box's own CloudPanel repository", () => {
  const x64 = dropInFor(DEFAULT_UPDATE_SETTINGS, "Debian", "x64");
  expect(x64).toContain('\t"origin=packages-v1.cloudpanel.io,codename=${distro_codename},component=php-*";');
  expect(x64).toContain('\t"site=d17k9fuiwb52nc.cloudfront.net,codename=${distro_codename},component=php-*";');
  expect(x64).not.toContain("d2xpdm4jldf31f");
  const arm64 = dropInFor(DEFAULT_UPDATE_SETTINGS, "Debian", "arm64");
  expect(arm64).toContain('\t"origin=packages-arm-v1.cloudpanel.io,codename=${distro_codename},component=nginx";');
  expect(arm64).toContain('\t"site=d2xpdm4jldf31f.cloudfront.net,codename=${distro_codename},component=nginx";');
  expect(arm64).not.toContain("packages-v1.cloudpanel.io");
  const other = parsePolicy(` 500 https://example.cloudfront.net trixie/main arm64 Packages
     release n=trixie,c=main,b=arm64
     origin example.cloudfront.net
`);
  const patterns = [...arm64.matchAll(/^\t"(.*)";$/gm)].map((match) => match[1]!);
  expect(coverageOf(other, patterns, { id: "Debian", codename: "trixie" })).toEqual([{ name: "example.cloudfront.net trixie", detail: "main", covered: "none" }]);
});

test("CloudPanel's other repositories get product names and Debian's components keep their own order", () => {
  const source = (component: string, origin = "packages-v1.cloudpanel.io", n = "bookworm") =>
    ({ origin, label: "", archive: "", codename: n, component, site: "" });
  const rows = coverageOf([
    source("varnish-7"), source("proftpd"),
    ...["non-free", "contrib", "main", "non-free-firmware"].map((c) => source(c, "Debian", "bookworm-security")),
  ], [], debian);
  expect(rows.map((row) => [row.name, row.detail])).toEqual([
    ["Varnish", "varnish-7"], ["ProFTPD", "proftpd"], ["Debian bookworm-security", "main, contrib, non-free, non-free-firmware"],
  ]);
});

test("the drop-in adds PHP and Nginx by default, and the database and panel only when asked", () => {
  const patterns = (settings: typeof DEFAULT_UPDATE_SETTINGS) => [
    ...allowedPatterns(parseAptConfig(DEBIAN_STOCK_DUMP)),
    ...[...dropInFor(settings, "Debian", "x64").matchAll(/^\t"(.*)";$/gm)].map((match) => match[1]!),
  ];
  const sources = parsePolicy(DEBIAN_POLICY);
  const defaults = covered(coverageOf(sources, patterns({ ...DEFAULT_UPDATE_SETTINGS, enabled: true }), debian));
  expect(defaults["CloudPanel PHP"]).toBe("all");
  expect(defaults.Nginx).toBe("all");
  expect(defaults.MySQL).toBe("none");
  expect(defaults.CloudPanel).toBe("none");
  const everything = covered(coverageOf(sources, patterns({ ...DEFAULT_UPDATE_SETTINGS, enabled: true, database: true, panel: true }), debian));
  expect(everything.MySQL).toBe("all");
  expect(everything.CloudPanel).toBe("all");
  expect(dropInFor(DEFAULT_UPDATE_SETTINGS, "Debian")).toContain('Unattended-Upgrade::Automatic-Reboot "false";');
});

test("Ubuntu's Allowed-Origins and the drop-in's Ubuntu pattern both match its security pocket", () => {
  const sources = parsePolicy(` 500 http://security.ubuntu.com/ubuntu jammy-security/main amd64 Packages
     release v=22.04,o=Ubuntu,a=jammy-security,n=jammy,l=Ubuntu,c=main,b=amd64
     origin security.ubuntu.com
 500 http://archive.ubuntu.com/ubuntu jammy-backports/main amd64 Packages
     release v=22.04,o=Ubuntu,a=jammy-backports,n=jammy,l=Ubuntu,c=main,b=amd64
     origin archive.ubuntu.com
`);
  const ubuntu = { id: "Ubuntu", codename: "jammy" };
  const stock = allowedPatterns(parseAptConfig('Unattended-Upgrade::Allowed-Origins:: "${distro_id}:${distro_codename}-security";\n'));
  expect(stock).toEqual(["o=${distro_id},a=${distro_codename}-security"]);
  expect(coverageOf(sources, stock, ubuntu).map((row) => [row.name, row.covered])).toEqual([
    ["Ubuntu jammy-security", "all"],
    ["Ubuntu jammy-backports", "none"],
  ]);
  const ours = [...dropInFor(DEFAULT_UPDATE_SETTINGS, "Ubuntu").matchAll(/^\t"(.*)";$/gm)].map((match) => match[1]!);
  expect(coverageOf(sources, ours, ubuntu).map((row) => row.covered)).toEqual(["all", "none"]);
});

test("fnmatch follows Python's fnmatchcase", () => {
  expect(fnmatch("php-8.3", "php-*")).toBe(true);
  expect(fnmatch("php8.3", "php-*")).toBe(false);
  expect(fnmatch("PHP-8.3", "php-*")).toBe(false);
  expect(fnmatch("a.b", "a?b")).toBe(true);
  expect(fnmatch("axb", "a.b")).toBe(false);
  expect(fnmatch("c", "[abc]")).toBe(true);
  expect(fnmatch("c", "[!abc]")).toBe(false);
  expect(fnmatch("d", "[!abc]")).toBe(true);
  expect(fnmatch("5", "[0-9]")).toBe(true);
  expect(fnmatch("]", "[]a]")).toBe(true);
  expect(fnmatch("a[b", "a[b")).toBe(true);
  expect(fnmatch("a\nb", "a*b")).toBe(true);
  expect(fnmatch("a\nb", "a?b")).toBe(true);
  expect(fnmatch("abcc", "a*c*c")).toBe(true);
  expect(fnmatch("abc", "a*c*c")).toBe(false);
  expect(fnmatch("^", "[^a]")).toBe(true);
  expect(fnmatch("b", "[^a]")).toBe(false);
  expect(fnmatch("]", "[!]]")).toBe(false);
  expect(fnmatch("a", "[!]]")).toBe(true);
  expect(fnmatch("m", "[z-a]")).toBe(false);
  expect(fnmatch("m", "[!z-a]")).toBe(true);
  expect(fnmatch("-", "[a-]")).toBe(true);
  expect(fnmatch("a", "[a-]")).toBe(true);
});

// --- a fake box ---------------------------------------------------------------

interface Box {
  options: SystemTweaksOptions;
  /** What started the reconcile service, as a failed withdrawal does. */
  reconcile: string[];
  pools: { loaded: boolean; loads: number };
  aptDir: string;
  dropIn: string;
  systemdDir: string;
  dailyTimerDropIn: string;
  upgradeTimerDropIn: string;
  updatesFail: { aptConfig: boolean; daemonReload: boolean };
  commands: string[];
  timers: Map<string, string>;
  phpRoot: string;
  guardConfig: string;
  settingsFile: string;
  installed: { value: boolean };
  nginxConf: string;
  panelConf: string;
  cloudflareIps: string;
  nginx: { fail: boolean; failPanel: boolean; commands: string[] };
  fpm: { failTest: boolean; status: number; loaded: boolean; commands: string[] };
  vhostGuardPaths: { script: string; pool: string };
  fm: { failTest: boolean; status: number; loaded: boolean; commands: string[] };
  fileManagerGuardPaths: { script: string; pool: string; socket: string };
  valuesDb: string;
  varnish: { failDaemonReload: boolean };
  panelVhost: string;
  agent: { installed: boolean; loaded: boolean; probe: "refused" | "sent" | "unit-failed"; control: "refused" | "sent"; commands: string[] };
  agentDropIn: string;
  motdBanner: string;
  motdScript: string;
}

const VALUES_SCHEMA = `
CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, user TEXT, root_directory TEXT, reverse_proxy_url TEXT, basic_auth_id INTEGER, varnish_cache INTEGER DEFAULT 0, vhost_template TEXT DEFAULT '');
CREATE TABLE blocked_bot (id INTEGER PRIMARY KEY, site_id INTEGER, name TEXT);
CREATE TABLE blocked_ip (id INTEGER PRIMARY KEY, site_id INTEGER, ip TEXT);
CREATE TABLE basic_auth (id INTEGER PRIMARY KEY, whitelisted_ips TEXT);
CREATE TABLE php_settings (id INTEGER PRIMARY KEY, site_id INTEGER, additional_configuration TEXT);
CREATE TABLE nodejs_settings (id INTEGER PRIMARY KEY, site_id INTEGER, port INTEGER);
CREATE TABLE python_settings (id INTEGER PRIMARY KEY, site_id INTEGER, port INTEGER);
`;

const PANEL_NGINX_CONF = `http {
    real_ip_recursive on;

    set_real_ip_from 127.0.0.1;
    set_real_ip_from 10.0.0.0/8;
    set_real_ip_from 0.0.0.0/0;
    real_ip_header X-Forwarded-For;
}
`;

const PANEL_VHOST = `server {
  listen 8443 ssl;
  set $basicAuth "off";
  if (-f /home/clp/services/nginx/basic-auth/credentials) {
    set $basicAuth "on";
  }
  if ($request_uri ~ ^/phpmyadmin) {
    set $basicAuth "off";
  }
  auth_basic $basicAuth;
  auth_basic_user_file /home/clp/services/nginx/basic-auth/credentials;
}
`;

const CLOUDPANEL_NGINX_CONF = `http {
    real_ip_recursive on;

    set_real_ip_from 127.0.0.1;
    set_real_ip_from 10.0.0.0/8;
    set_real_ip_from 172.16.0.0/12;
    set_real_ip_from 192.168.0.0/16;
    set_real_ip_from 0.0.0.0/0;
    #real_ip_header X-Forwarded-For;
}
`;

/** apt-config dump over the box's files, enough of apt's syntax for these drop-ins. */
function dumpOf(aptDir: string): string {
  const out: string[] = [];
  for (const name of readdirSync(aptDir).sort()) {
    const text = readFileSync(join(aptDir, name), "utf8");
    let list = "";
    for (const line of text.split("\n")) {
      const open = /^(\S+) \{$/.exec(line.trim());
      if (open) { list = open[1]!; continue; }
      if (line.trim() === "};") { list = ""; continue; }
      const item = /^"(.*)";$/.exec(line.trim());
      if (list && item) { out.push(`${list}:: "${item[1]}";`); continue; }
      const scalar = /^(\S+) "(.*)";$/.exec(line.trim());
      if (scalar) out.push(`${scalar[1]} "${scalar[2]}";`);
    }
  }
  return out.join("\n");
}

function box(options: { installed?: boolean; timers?: Record<string, string>; failEnable?: string[]; log?: string } = {}): Box {
  const dir = tempDir();
  const aptDir = join(dir, "apt.conf.d");
  mkdirSync(aptDir);
  writeFileSync(join(aptDir, "20auto-upgrades"), 'APT::Periodic::Update-Package-Lists "0";\nAPT::Periodic::Unattended-Upgrade "0";\n');
  writeFileSync(join(aptDir, "50unattended-upgrades"), 'Unattended-Upgrade::Origins-Pattern {\n\t"origin=Debian,codename=${distro_codename}-security,label=Debian-Security";\n};\n');
  const phpRoot = join(dir, "php");
  const sbin = join(dir, "sbin");
  mkdirSync(sbin);
  for (const version of ["8.1", "8.3"]) {
    mkdirSync(join(phpRoot, version, "fpm", "conf.d"), { recursive: true });
    mkdirSync(join(phpRoot, version, "fpm", "pool.d"), { recursive: true });
    writeFileSync(join(phpRoot, version, "fpm", "php.ini"), "[Session]\n;session.upload_progress.enabled = On\n");
    writeFileSync(join(sbin, `php-fpm${version}`), "");
  }
  if (options.log) {
    mkdirSync(join(dir, "log"));
    writeFileSync(join(dir, "log", "unattended-upgrades.log"), options.log);
  }
  const timers = new Map(Object.entries(options.timers ?? { "apt-daily.timer": "enabled", "apt-daily-upgrade.timer": "enabled" }));
  const installed = { value: options.installed !== false };
  const updatesFail = { aptConfig: false, daemonReload: false };
  const commands: string[] = [];
  const reconcile: string[] = [];
  const ok = (stdout = ""): CommandResult => ({ ok: true, stdout, stderr: "" });
  const run = (command: string, args: string[]): CommandResult => {
    commands.push(`${command} ${args.join(" ")}`);
    if (command === "dpkg-query") return installed.value ? ok("install ok installed\t2.9.1+nmu3") : { ok: false, stdout: "", stderr: "" };
    if (command === "lsb_release") return ok(args[0] === "-i" ? "Debian\n" : "bookworm\n");
    if (command === "apt-config") {
      if (updatesFail.aptConfig) return { ok: false, stdout: "", stderr: "E: Syntax error" };
      return ok(dumpOf(aptDir));
    }
    if (command === "apt-cache") return ok(DEBIAN_POLICY);
    if (command === "apt-get") {
      if (args[0] === "install") installed.value = true;
      return ok();
    }
    if (command === "systemctl" && args[0] === "daemon-reload") {
      if (updatesFail.daemonReload) return { ok: false, stdout: "", stderr: "Failed to reload daemon" };
      return ok();
    }
    if (command === "systemctl" && args[0] === "is-enabled") return ok(`${timers.get(args[1]!) ?? ""}\n`);
    if (command === "systemctl" && args[0] === "enable") {
      if (options.failEnable?.includes(args[2]!)) return { ok: false, stdout: "", stderr: "Failed to enable unit" };
      timers.set(args[2]!, "enabled");
      return ok();
    }
    if (command === "systemctl" && args[0] === "disable") { timers.set(args[2]!, "disabled"); return ok(); }
    if (command === "systemctl" && args[0] === "show" && args[1] === "clp-php-fpm.service") {
      return ok(`{ path=${sbin}/php-fpm8.3 ; argv[]=${sbin}/php-fpm8.3 -R -F -y ${dir}/clp/php-fpm.conf -c ${dir}/clp/php.ini ; ignore_errors=no }`);
    }
    if (command === "systemctl" && args[0] === "show") return ok("Sat 2026-10-24 06:32:16 UTC\n");
    return ok();
  };
  mkdirSync(join(dir, "clp", "pool.d"), { recursive: true });
  writeFileSync(join(dir, "clp", "php.ini"), "");
  const guardConfig = join(dir, "system-tweaks.conf");
  writeFileSync(guardConfig, "");
  const settingsFile = join(dir, "state", "settings.json");
  const uid = process.getuid!();
  const nginxConf = join(dir, "nginx.conf");
  writeFileSync(nginxConf, CLOUDPANEL_NGINX_CONF, { mode: 0o644 });
  const panelConf = join(dir, "clp-nginx.conf");
  writeFileSync(panelConf, PANEL_NGINX_CONF);
  chmodSync(panelConf, 0o770);
  const cloudflareIps = join(dir, "cloudflare-ips");
  const panelVhost = join(dir, "cloudpanel.conf");
  writeFileSync(panelVhost, PANEL_VHOST);
  chmodSync(panelVhost, 0o770);
  writeFileSync(cloudflareIps, "allow 173.245.48.0/20;\nallow 2400:cb00::/32;\ndeny all;\n");
  const nginx = { fail: false, failPanel: false, commands: [] as string[] };
  const nginxRun = (command: string, args: string[]): CommandResult => {
    nginx.commands.push(`${command} ${args.join(" ")}`);
    if (command !== "nginx" || args[0] !== "-t") return ok();
    const panel = args[1] === "-c";
    const failing = panel ? nginx.failPanel : nginx.fail;
    return failing && readFileSync(panel ? panelConf : nginxConf, "utf8").includes("#clp-addons:untrusted") ? { ok: false, stdout: "", stderr: "emerg" } : ok();
  };
  // `loaded` is the pool file the fake FPM read at its last reload.
  const fpm = { failTest: false, status: 200, loaded: false, commands: [] as string[] };
  const fpmRun = (command: string, args: string[]): CommandResult => {
    fpm.commands.push(`${command} ${args.join(" ")}`);
    if (command === "systemctl" && args[0] === "show") {
      return ok(`{ path=${sbin}/php-fpm8.3 ; argv[]=${sbin}/php-fpm8.3 -R -F -y ${dir}/clp/php-fpm.conf -c ${dir}/clp/php.ini ; ignore_errors=no }`);
    }
    if (command.endsWith("php-fpm8.3") && fpm.failTest) return { ok: false, stdout: "", stderr: "ERROR: bad pool" };
    if (command === "systemctl" && args[0] === "reload") fpm.loaded = existsSync(vhostGuardPaths.pool);
    return ok();
  };
  const vhostGuardPaths = {
    script: join(dir, "clp", "clp-addons-vhost-guard.php"),
    pool: join(dir, "clp", "pool.d", "zz-clp-addons-vhost-guard.conf"),
    lockFile: join(dir, "panel-php.lock"),
    rootUid: uid,
  };
  // The File Manager pool reloads through its own fake, so the vhost guard's commands stay its own.
  const fm = { failTest: false, status: 200, loaded: false, commands: [] as string[] };
  const fmRun = (command: string, args: string[]): CommandResult => {
    fm.commands.push(`${command} ${args.join(" ")}`);
    if (command === "systemctl" && args[0] === "show") {
      return ok(`{ path=${sbin}/php-fpm8.3 ; argv[]=${sbin}/php-fpm8.3 -R -F -y ${dir}/clp/php-fpm.conf -c ${dir}/clp/php.ini ; ignore_errors=no }`);
    }
    if (command.endsWith("php-fpm8.3") && fm.failTest) return { ok: false, stdout: "", stderr: "ERROR: bad pool" };
    if (command === "systemctl" && args[0] === "reload") fm.loaded = existsSync(fileManagerGuardPaths.pool);
    return ok();
  };
  const fileManagerGuardPaths = {
    script: join(dir, "clp", "clp-addons-file-manager-guard.php"),
    pool: join(dir, "clp", "pool.d", "zz-clp-addons-file-manager-guard.conf"),
    socket: join(dir, "fm.sock"),
    lockFile: join(dir, "panel-php.lock"),
    rootUid: uid,
    panelUid: uid,
    panelGid: process.getgid!(),
  };
  listeners.push(Bun.listen({ unix: fileManagerGuardPaths.socket, socket: { data() {} } }));
  chmodSync(fileManagerGuardPaths.socket, 0o660);
  // CloudPanel's tables the stored-value check reads, with one clean site.
  const valuesDb = join(dir, "values.sq3");
  const values = new Database(valuesDb, { create: true });
  values.exec(VALUES_SCHEMA);
  values.exec("INSERT INTO site (id, domain_name, user, root_directory) VALUES (1, 'example.com', 'example', 'example.com');");
  values.close();
  const nginxUnit = join(dir, "nginx.service");
  writeFileSync(nginxUnit, "[Service]\nExecStartPre=/usr/sbin/nginx -t -q\nExecReload=/usr/sbin/nginx -s reload\n");
  const varnish = { failDaemonReload: false };
  const varnishRun = (command: string, args: string[]): CommandResult => {
    if (command === "systemctl" && args[0] === "show") return ok(`${nginxUnit}\n`);
    if (command === "systemctl" && args[0] === "daemon-reload" && varnish.failDaemonReload) return { ok: false, stdout: "", stderr: "Access denied" };
    return ok();
  };
  const tmpRoot = join(dir, "tmp-cleanup");
  mkdirSync(join(tmpRoot, "tmp"), { recursive: true });
  mkdirSync(join(tmpRoot, "proc"));
  writeFileSync(join(tmpRoot, "passwd"), "");
  const panelDb = join(tmpRoot, "db.sq3");
  const db = new Database(panelDb, { create: true });
  db.exec("CREATE TABLE site (id INTEGER PRIMARY KEY, user TEXT); CREATE TABLE php_settings (site_id INTEGER);");
  db.close();
  // nft as a flag: whether the PHP pool table is loaded.
  const pools = { loaded: false, loads: 0 };
  const poolsRun = (command: string, args: string[]): CommandResult => {
    if (command !== "nft") return ok();
    if (args[0] === "list") return pools.loaded ? ok() : { ok: false, stdout: "", stderr: "No such file or directory" };
    if (args[0] === "-f") { pools.loaded = true; pools.loads++; }
    if (args[0] === "delete") pools.loaded = false;
    return ok();
  };
  // systemd as two flags: whether clp-agent is installed and whether the drop-in is loaded.
  const agentDropIn = join(dir, "clp-agent.service.d", "zz-clp-addons-telemetry.conf");
  // `probe` is what the filtered test send meets; `control` the same send outside the filter.
  const agent = {
    installed: true, loaded: false, commands: [] as string[],
    probe: "refused" as "refused" | "sent" | "unit-failed", control: "sent" as "refused" | "sent",
  };
  const sendResult = (outcome: "refused" | "sent") =>
    ok(outcome === "sent" ? "clp-addons-probe:sent\n" : "clp-addons-probe:refused:/bin/bash: line 1: echo: write error: Operation not permitted\n");
  const agentRun = (command: string, args: string[]): CommandResult => {
    agent.commands.push(`${command} ${args.join(" ")}`);
    if (command === "systemd-run") {
      return agent.probe === "unit-failed"
        ? { ok: false, stdout: "", stderr: "Failed to start transient service unit: Operation not permitted" }
        : sendResult(agent.probe);
    }
    if (command === "/bin/bash") return sendResult(agent.control);
    if (args[0] === "daemon-reload") agent.loaded = existsSync(agentDropIn);
    if (args[0] !== "show") return ok();
    return ok([
      `LoadState=${agent.installed ? "loaded" : "not-found"}`,
      `IPAddressDeny=${agent.loaded ? "0.0.0.0/0 ::/0" : ""}`,
      `DropInPaths=${agent.loaded ? agentDropIn : ""}`,
    ].join("\n"));
  };
  writeFileSync(join(dir, "meminfo"), "MemTotal:        3911232 kB\n");
  const motdBanner = join(dir, "update-motd.d", "10-cloudpanel");
  const motdScript = join(dir, "update-motd.d", "10-clp-addons-server-info");
  mkdirSync(dirname(motdBanner));
  writeFileSync(motdBanner, "#!/bin/bash\necho CloudPanel\n", { mode: 0o775 });
  const phpGuard: PhpGuardOptions = {
    run: () => ({ ok: true, out: "" }),
    isActive: () => false,
    paths: { phpRoot, fpmBinDir: sbin, rootUid: uid },
  };
  const systemdDir = join(dir, "systemd");
  return {
    reconcile, pools, aptDir, systemdDir, updatesFail, commands, timers, phpRoot, guardConfig, settingsFile, installed, nginxConf, panelConf, cloudflareIps, nginx, fpm, panelVhost, vhostGuardPaths, valuesDb, varnish,
    fm, fileManagerGuardPaths, agent, agentDropIn, motdBanner, motdScript,
    dropIn: join(aptDir, "52clp-addons-unattended-upgrades"),
    dailyTimerDropIn: join(systemdDir, "apt-daily.timer.d", "52clp-addons.conf"),
    upgradeTimerDropIn: join(systemdDir, "apt-daily-upgrade.timer.d", "52clp-addons.conf"),
    options: {
      processUid: 0,
      reconcile: { run: (command, args) => { reconcile.push(`${command} ${args.join(" ")}`); return ok(); } },
      paths: { settingsFile, lockFile: join(dir, "lock"), rootUid: uid },
      updates: {
        run,
        arch: "x64",
        paths: {
          aptConfDir: aptDir, aptConf: join(dir, "apt.conf"), dropIn: join(aptDir, "52clp-addons-unattended-upgrades"),
          systemdDir,
          rebootRequired: join(dir, "reboot-required"), logFile: join(dir, "log", "unattended-upgrades.log"),
          osRelease: join(dir, "os-release"),
        },
      },
      uploadProgress: { run, paths: { phpRoot, fpmBinDir: sbin, panelUnit: "clp-php-fpm.service" } },
      phpGuard,
      panelPhp: {
        run: () => ({ ok: false, stdout: "", stderr: "no panel unit in this fixture" }),
        paths: {
          stateFile: join(dir, "panel-php.json"), lockFile: join(dir, "panel-php.lock"),
          dropInFile: join(dir, "panel-php.conf"), configFile: guardConfig,
          fpmBinDir: sbin, procRoot: join(dir, "proc"), rootUid: uid,
        },
      },
      realIp: { run: nginxRun, paths: { nginxConf, panelConf, cloudflareIps, panelUid: uid, panelGid: process.getgid!(), rootUid: uid, rootGid: process.getgid!() } },
      phpMyAdmin: { run: () => ok(), paths: { vhost: panelVhost, panelConf, panelUid: uid, panelGid: process.getgid!(), rootUid: uid, rootGid: process.getgid!() } },
      // No panel server block until a test writes one.
      panelCert: {
        run: (command, args) => command === "openssl" ? runCommand(command, args) : nginxRun(command, args),
        hostname: () => "panel", addresses: () => ["203.0.113.10"],
        paths: {
          vhost: join(dir, "cloudpanel.conf"), panelConf, cert: join(dir, "cert.crt"), key: join(dir, "private.key"),
          storedCert: join(dir, "state", "panel-cert.crt"), storedKey: join(dir, "state", "panel-cert.key"),
          customDomainVhost: join(dir, "custom-domain.conf"), panelUid: uid, rootUid: uid,
        },
      },
      vhostGuard: {
        run: fpmRun, paths: vhostGuardPaths, sleep: async () => {}, healthTimeoutMs: 0,
        request: async (_socket, params) => ({
          status: params.QUERY_STRING === "vhost-template=" ? (fpm.loaded ? 403 : 200) : fpm.status, headers: {}, body: "",
        }),
      },
      fileManagerGuard: {
        run: fmRun, paths: fileManagerGuardPaths, sleep: async () => {}, healthTimeoutMs: 0,
        request: async (_socket, params) => ({
          status: params.HTTP_COOKIE === "cloudpanel=../x" ? (fm.loaded ? 403 : 200) : fm.status, headers: {}, body: "",
        }),
      },
      vhostValues: { panelDb: valuesDb, homeRoot: join(dir, "home") },
      varnishBackend: {
        run: varnishRun,
        paths: {
          panelDb: valuesDb, homeRoot: join(dir, "home"), vhostDir: join(dir, "sites-enabled"),
          includeDir: join(dir, "varnish"), logDir: join(dir, "nginx-logs"), logrotateDir: join(dir, "logrotate.d"), passwdFile: join(dir, "passwd"), dropIn: join(dir, "nginx.service.d", "zz-clp-addons-varnish.conf"), vhostUid: uid,
        },
      },
      phpPools: {
        run: poolsRun,
        paths: {
          phpRoot, passwdFile: join(dir, "passwd"), nginxConf, systemdDir: join(dir, "systemd"),
          rulesFile: join(dir, "php-pools.nft"), bin: "/usr/local/bin/clp-addons",
        },
      },
      clpctlGuard: { paths: { wrapper: join(dir, "clpctlWrapper"), backup: join(dir, "clpctlWrapper.orig"), rootUid: uid } },
      telemetry: { run: agentRun, paths: { dropIn: agentDropIn } },
      motd: { paths: { banner: motdBanner, script: motdScript, marker: join(dir, "state", "motd-banner-off") } },
      tmpCleanup: { paths: { tmpDir: join(tmpRoot, "tmp"), procDir: join(tmpRoot, "proc"), passwd: join(tmpRoot, "passwd") }, panelDb },
      // Never set up in this fixture; tests/test-account-mail.test.ts covers it.
      accountMail: {
        run: () => ok(), panel: "panel.example.com", smtp: { enabled: false, paths: { stateFile: join(dir, "smtp.json"), rootUid: uid } },
        paths: { stateFile: join(dir, "account-mail.json"), lockFile: join(dir, "account-mail.lock"), systemdDir: join(dir, "account-mail-units"), panelDb, rootUid: uid },
      },
      // No fail2ban in this fixture; tests/test-login-jails.test.ts covers it.
      loginJails: {
        run: () => ({ ok: false, stdout: "", stderr: "not installed" }),
        paths: {
          fail2banDir: join(dir, "fail2ban"), panelConf: null, panelUid: uid, panelGid: process.getgid!(), rootGid: process.getgid!(), cloudflareIps,
          domainVhost: join(dir, "custom-domain.conf"), sitesConf: nginxConf, domainUid: 0, rootUid: uid,
        },
      },
      // No MySQL in this fixture; tests/test-system-tweaks-database.test.ts covers it.
      database: {
        run: () => ({ ok: false, stdout: "", stderr: "no MySQL in this fixture" }),
        paths: { confDirs: [join(dir, "mysql.conf.d")], checkFile: join(dir, "database-check.json") },
      },
    },
  };
}

async function act(b: Box, argv: string[], input?: unknown): Promise<SystemTweaksState> {
  return executeSystemTweaksAction(argv, { ...b.options, input: input === undefined ? undefined : JSON.stringify(input) }) as Promise<SystemTweaksState>;
}

for (const codename of ["jammy", "noble", "resolute"]) {
  test(`Ubuntu ${codename}: preserve stock security and ESM origins, add CloudPanel PHP, and restore either on or off`, async () => {
    for (const originallyOn of [true, false]) {
      const b = box();
      const periodic = `APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "${originallyOn ? 1 : 0}";\n`;
      const stock = 'Unattended-Upgrade::Allowed-Origins {\n' + [
        "${distro_id}:${distro_codename}", "${distro_id}:${distro_codename}-security",
        "${distro_id}ESMApps:${distro_codename}-apps-security", "${distro_id}ESM:${distro_codename}-infra-security",
      ].map((value) => `\t"${value}";`).join("\n") + '\n};\n';
      writeFileSync(join(b.aptDir, "20auto-upgrades"), periodic);
      writeFileSync(join(b.aptDir, "50unattended-upgrades"), stock);
      const baseRun = b.options.updates!.run!;
      const policy = [
        ["Ubuntu", codename], ["Ubuntu", `${codename}-security`], ["Ubuntu", `${codename}-updates`],
        ["Ubuntu", `${codename}-backports`], ["UbuntuESMApps", `${codename}-apps-security`],
        ["UbuntuESM", `${codename}-infra-security`],
      ].map(([origin, archive]) => ` 500 https://example.test/ubuntu ${archive}/main amd64 Packages\n     release o=${origin},a=${archive},n=${codename},l=${origin},c=main,b=amd64\n     origin example.test\n`).join("") +
        DEBIAN_POLICY.slice(DEBIAN_POLICY.indexOf("1000"), DEBIAN_POLICY.indexOf(" 500")).replaceAll("bookworm", codename);
      b.options.updates!.run = (command, args, env) => {
        if (command === "lsb_release") return { ok: true, stdout: args[0] === "-i" ? "Ubuntu" : codename, stderr: "" };
        if (command === "apt-cache") return { ok: true, stdout: policy, stderr: "" };
        return baseRun(command, args, env);
      };
      const before = await act(b, ["state"]);
      expect(before.updates.enabled).toBe(originallyOn);
      expect(before.updates.managed).toBe(false);
      const enabled = await act(b, ["set-updates"], { enabled: true });
      expect(enabled.updates.enabled).toBe(true);
      expect(covered(enabled.updates.coverage)).toMatchObject({
        [`Ubuntu ${codename}-security`]: "all",
        [`Ubuntu ${codename}-updates`]: "none",
        [`Ubuntu ${codename}-backports`]: "none",
        [`UbuntuESMApps ${codename}-apps-security`]: "all",
        [`UbuntuESM ${codename}-infra-security`]: "all",
        "CloudPanel PHP": "all", Nginx: "all", MySQL: "none", CloudPanel: "none",
      });
      const restored = await act(b, ["set-updates"], { enabled: false });
      expect(restored.updates.enabled).toBe(originallyOn);
      expect(restored.updates.coverage).toEqual(before.updates.coverage);
      expect(restored.updates.outsideSource).toBe(originallyOn ? "20auto-upgrades" : "");
      expect(readFileSync(join(b.aptDir, "20auto-upgrades"), "utf8")).toBe(periodic);
      expect(readFileSync(join(b.aptDir, "50unattended-upgrades"), "utf8")).toBe(stock);
      expect(b.timers.get("apt-daily-upgrade.timer")).toBe("enabled");
    }
  });
}

test("a box whose operator already turned updates on reads as configured outside System Tweaks", async () => {
  const b = box();
  writeFileSync(join(b.aptDir, "20auto-upgrades"), 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n');
  const state = await act(b, ["state"]);
  expect(state.updates.enabled).toBe(true);
  expect(state.updates.managed).toBe(false);
  expect(state.updates.outsideSource).toBe("20auto-upgrades");
  expect(state.settings.enabled).toBe(false);
  expect(rowOf(dashboardView(state), "enabled")).toContain("Updates already install by themselves, set up in 20auto-upgrades, outside System Tweaks.");
});

test("root's lock keeps the protections that are on, on, and leaves the rest of the page as it was", async () => {
  const state = await act(box(), ["state"]);
  const open = dashboardView(state);
  const locked = dashboardView(state, Date.now(), "locked");
  const damaged = dashboardView(state, Date.now(), "damaged");
  const switchOf = (html: string, key: string) => html.match(new RegExp(`data-setting="${key}"[^>]*>`))![0];
  expect(open).not.toContain("clp-addons unlock system-tweaks");
  expect(locked).toContain("<code>clp-addons unlock system-tweaks</code>");
  // On by default: read-only under a lock.
  for (const key of ["confineFileManager", "blockVhostInjection", "panel"]) {
    expect(switchOf(open, key)).not.toContain("disabled");
    expect(switchOf(locked, key)).toContain("disabled");
    expect(switchOf(damaged, key)).toContain("disabled");
  }
  // Off by default: it can still be switched on.
  expect(switchOf(locked, "ssh")).not.toContain("disabled");
  expect(switchOf(damaged, "ssh")).not.toContain("disabled");
  expect(switchOf(locked, "enabled")).not.toContain("disabled");
  expect(damaged).toContain("Root's lock file cannot be trusted");
  expect(damaged).toContain("<pre>clp-addons lock</pre>");
});

test("Hardening's header offers Lock settings until root's lock is there, then shows it", async () => {
  const state = await act(box(), ["state"]);
  const header = (html: string) => html.slice(html.indexOf("<h2>Hardening</h2>"), html.indexOf("</div>", html.indexOf("<h2>Hardening</h2>")));
  const pageHeading = (html: string) => html.slice(html.indexOf('<div class="page-heading">'), html.indexOf('<div class="card'));
  expect(header(dashboardView(state))).toContain('onclick="lockSettings(this)">Lock settings</button>');
  // The lock leaves the page's other settings alone, so it is not at the top of the page.
  expect(pageHeading(dashboardView(state))).not.toContain("lockSettings");
  for (const lock of ["locked", "damaged"] as const) {
    const html = dashboardView(state, Date.now(), lock);
    expect(html).not.toContain("lockSettings(this)");
    expect(header(html)).toContain("Locked by root</span>");
    expect(pageHeading(html)).not.toContain("notice");
    expect(html.indexOf(lock === "locked" ? 'class="lines-note"' : "Root's lock file cannot be trusted")).toBeGreaterThan(html.indexOf("<h2>Hardening</h2>"));
  }
});

test("switching on writes only the drop-in, and switching off restores the operator's own setup", async () => {
  const b = box();
  const before = readFileSync(join(b.aptDir, "20auto-upgrades"), "utf8");
  let state = await act(b, ["set-updates"], { enabled: true });
  expect(existsSync(b.dropIn)).toBe(true);
  expect(state.updates.enabled).toBe(true);
  expect(state.updates.managed).toBe(true);
  expect(state.updates.coverage.find((row) => row.name === "CloudPanel PHP")!.covered).toBe("all");
  expect(state.updates.coverage.find((row) => row.name === "MySQL")!.covered).toBe("none");

  state = await act(b, ["set-updates"], { enabled: false });
  expect(existsSync(b.dropIn)).toBe(false);
  expect(state.updates.enabled).toBe(false);
  expect(readFileSync(join(b.aptDir, "20auto-upgrades"), "utf8")).toBe(before);
});

test("the first switch-on keeps the reboot policy the box already had", async () => {
  const b = box();
  writeFileSync(join(b.aptDir, "60reboot"), 'Unattended-Upgrade::Automatic-Reboot "true";\n');
  const state = await act(b, ["set-updates"], { enabled: true });
  expect(state.settings.reboot).toBe(true);
  expect(readFileSync(b.dropIn, "utf8")).toContain('Automatic-Reboot "true"');
});

test("a later operator file that turns updates off is named", async () => {
  const b = box();
  await act(b, ["set-updates"], { enabled: true });
  writeFileSync(join(b.aptDir, "99local"), 'APT::Periodic::Unattended-Upgrade "0";\n');
  const state = await act(b, ["state"]);
  expect(state.updates.managed).toBe(true);
  expect(state.updates.enabled).toBe(false);
  expect(state.updates.overriddenBy).toBe("99local");
});

test("timers that were off are enabled with the switch and disabled again without it", async () => {
  const b = box({ timers: { "apt-daily.timer": "enabled", "apt-daily-upgrade.timer": "disabled" } });
  await act(b, ["set-updates"], { enabled: true });
  expect(b.timers.get("apt-daily-upgrade.timer")).toBe("enabled");
  expect(JSON.parse(readFileSync(b.settingsFile, "utf8")).enabledTimers).toEqual(["apt-daily-upgrade.timer"]);
  await act(b, ["set-updates"], { enabled: false });
  expect(b.timers.get("apt-daily-upgrade.timer")).toBe("disabled");
  expect(b.timers.get("apt-daily.timer")).toBe("enabled");
});

test("a masked timer is refused before anything is written or enabled", async () => {
  const b = box({ timers: { "apt-daily.timer": "disabled", "apt-daily-upgrade.timer": "masked" } });
  await expect(act(b, ["set-updates"], { enabled: true })).rejects.toThrow("apt-daily-upgrade.timer is masked");
  expect(existsSync(b.dropIn)).toBe(false);
  expect(b.timers.get("apt-daily.timer")).toBe("disabled");
  expect((await act(b, ["state"])).settings.enabled).toBe(false);
});

test("a timer that cannot be enabled undoes the drop-in and the timers enabled before it", async () => {
  const b = box({
    timers: { "apt-daily.timer": "disabled", "apt-daily-upgrade.timer": "disabled" },
    failEnable: ["apt-daily-upgrade.timer"],
  });
  await expect(act(b, ["set-updates"], { enabled: true })).rejects.toThrow("apt-daily-upgrade.timer could not be enabled");
  expect(existsSync(b.dropIn)).toBe(false);
  expect(b.timers.get("apt-daily.timer")).toBe("disabled");
  expect(existsSync(b.settingsFile)).toBe(false);
});

test("a panel refusal puts a half-edited sites file back exactly, without reopening what was closed", async () => {
  const b = box();
  const half = CLOUDPANEL_NGINX_CONF.replace("    set_real_ip_from 0.0.0.0/0;\n", "    #clp-addons:untrusted set_real_ip_from 0.0.0.0/0;\n    set_real_ip_from ::/0;\n");
  writeFileSync(b.nginxConf, half);
  b.nginx.failPanel = true;
  await expect(act(b, ["set-real-ip"], { enabled: true })).rejects.toThrow("Nginx validation failed");
  expect(readFileSync(b.nginxConf, "utf8")).toBe(half);
});

test("a panel Nginx that rejects the change takes the sites' half back too", async () => {
  const b = box();
  b.nginx.failPanel = true;
  await expect(act(b, ["set-real-ip"], { enabled: true })).rejects.toThrow("Nginx validation failed");
  expect(readFileSync(b.nginxConf, "utf8")).toBe(CLOUDPANEL_NGINX_CONF);
  expect(readFileSync(b.panelConf, "utf8")).toBe(PANEL_NGINX_CONF);
});

test("an upgrade run gets the sites' conffile back unreloaded, and the panel's file keeps its edit", async () => {
  const b = box();
  restoreSystemTweaks(b.options);
  b.nginx.commands.length = 0;
  expect(releaseRealIp(b.options.realIp)).toBe(true);
  expect(readFileSync(b.nginxConf, "utf8")).toBe(CLOUDPANEL_NGINX_CONF);
  expect(readFileSync(b.panelConf, "utf8")).toContain("#clp-addons:untrusted");
  expect(b.nginx.commands).toEqual([]);
  expect(systemTweaksUpkeep(b.options)).toBe("visitor-IP trust narrowed again");
  expect(readFileSync(b.nginxConf, "utf8")).toContain("#clp-addons:untrusted");
});

test("the gateway waits for the longest an install can take", async () => {
  const gatewayTimeouts: number[] = [];
  // Module mocks outlive the test in the same process, so the real client goes back after it.
  const realGateway = { ...(await import("../lib/gateway-client")) };
  mock.module("../lib/gateway-client", () => ({
    ...realGateway,
    callGatewayAction: async (_addon: string, _verb: string, _args: string[], _input?: string, options?: { timeout?: number }) => {
      gatewayTimeouts.push(options?.timeout ?? 60_000);
      return { ok: true };
    },
  }));
  const { systemTweaksService } = await import("../addons/system-tweaks/app/service");
  try {
    await systemTweaksService.installUpdates();
  } finally {
    mock.module("../lib/gateway-client", () => realGateway);
  }

  // Every command hangs until it is stopped, and the first install fails, so
  // the action takes the update and the retry too: as long as it ever can.
  const b = box({ installed: false });
  const base = b.options.updates!.run!;
  let clock = 0;
  let installs = 0;
  const hanging = (command: string, args: string[], env?: Record<string, string>, timeoutMs?: number): CommandResult => {
    clock += timeoutMs ?? (command === "apt-get" ? 280_000 : 30_000);
    if (command === "apt-get" && args[0] === "install" && installs++ === 0) return { ok: false, stdout: "", stderr: "404" };
    return base(command, args, env);
  };
  b.options = {
    ...b.options,
    now: () => clock,
    updates: { ...b.options.updates, run: hanging },
    uploadProgress: { ...b.options.uploadProgress, run: hanging },
  };
  await act(b, ["install-updates"]).catch(() => {});
  expect(clock).toBeGreaterThan(0);
  expect(clock).toBeLessThan(gatewayTimeouts[0]!);
});

/** The page's script against a stand-in DOM: each POST waits for `replies` to answer it. */
function systemTweaksClient() {
  // As the page has it: working() is shared, in SETTING_LINES_JS.
  const source = SETTING_LINES_JS + readFileSync(join(import.meta.dir, "../addons/system-tweaks/app/views.client.js"), "utf8");
  const events: string[] = [];
  const replies: { path: string; body: string; answer: (body: unknown) => void; fail: (error: Error) => void }[] = [];
  const lines: { textContent: string; removed: boolean }[] = [];
  const row = { append: (line: { textContent: string }) => events.push(`working: ${line.textContent}`) };
  const control = (label: string) => ({
    dataset: {} as Record<string, string>, type: "checkbox", checked: true, id: "",
    getAttribute: () => label, closest: (selector: string) => (selector === ".setting" ? row : null),
  });
  const document = {
    createElement: () => {
      const line = { textContent: "", removed: false, className: "", innerHTML: "", setAttribute() {},
        append(text: string) { line.textContent += text; }, remove() { line.removed = true; } };
      lines.push(line);
      return line;
    },
  };
  const client = new Function("call", "busy", "notify", "announce", "clearNotice", "repaintView", "CLP_ROOT", "clpFlashTimer", "document", "location", "confirmAction", "clearDialogError", "showDialogError", "releaseToast",
    `${source}\nreturn { installUpdates, setUpdates, setUpdateSchedule, setPanelPhp, setSwitch, lockSettings, setAccountMailSender };`)(
    (path: string, options: { body: string }) => new Promise((answer, fail) => {
      events.push(`POST ${path} ${options.body}`);
      replies.push({ path, body: options.body, answer, fail });
    }),
    (on: boolean) => events.push(on ? "busy" : "idle"),
    (message: string, kind: string) => events.push(`${kind}: ${message}`),
    (message: string) => events.push(`read out: ${message}`),
    () => {},
    (_holder: unknown, html: string) => events.push(`repaint: ${html}`),
    { getElementById: () => ({}), querySelector: () => null, querySelectorAll: () => [] },
    0,
    document,
    // The page is repainted from each reply; reloading it would lose the notice.
    { reload: () => events.push("reload") },
    async () => true,
    () => {},
    (_dialog: unknown, message: string) => events.push(`in the popup: ${message}`),
    () => events.push("toast gone"),
  ) as Record<"installUpdates" | "setUpdates" | "setUpdateSchedule" | "setPanelPhp" | "lockSettings" | "setAccountMailSender", (control: unknown) => Promise<void>> & { setSwitch: (control: unknown, name: string) => Promise<void> };
  return { client, control, events, replies, lines };
}

test("a change says it is running on its own row, and repaints the page from its reply", async () => {
  const { client, control, events, replies, lines } = systemTweaksClient();
  const pending = client.installUpdates(control("Install unattended-upgrades"));
  await Bun.sleep(0);
  expect(events).toEqual(["busy", "working: Installing unattended-upgrades…", 'POST /api/install-updates {}']);
  replies[0]!.answer({ ok: true, html: "<p>installed</p>" });
  await pending;
  expect(events.slice(3)).toEqual(["idle", "repaint: <p>installed</p>", "ok: unattended-upgrades is installed."]);
  expect(lines.every((line) => line.removed)).toBe(true);
});


test("every on/off switch on the page posts to a route that runs its verb", async () => {
  const names = [...dashboardView(await act(box(), ["state"])).matchAll(/setSwitch\(this, '([a-z-]+)'\)/g)].map((match) => match[1]!);
  expect(names).toContain("motd");
  expect(names.filter((name) => !isSwitchVerb(`set-${name}`))).toEqual([]);
  const { client, control, replies } = systemTweaksClient();
  const pending = client.setSwitch(control("Server info at SSH login"), "motd");
  await Bun.sleep(0);
  expect(replies[0]).toMatchObject({ path: "/api/motd", body: '{"enabled":true}' });
  replies[0]!.answer({ ok: true, html: "" });
  await pending;
});

test("a refused test email says so in the popup it was sent from, which waits and fails there", async () => {
  const { client, events, replies } = systemTweaksClient();
  const closing: (() => void)[] = [];
  let open = true;
  const dialog = { addEventListener: (_type: string, run: () => void) => closing.push(run), removeEventListener: (_type: string, run: () => void) => closing.splice(closing.indexOf(run), 1) };
  const button = { dataset: {}, type: "submit", closest: (selector: string) => (
    selector.includes(".dialog-actions") ? { after: (line: { textContent: string }) => events.push(`below the button: ${line.textContent}`) }
      : selector === ".setting" ? {}
      : selector === "dialog" || (selector === "dialog[open]" && open) ? dialog : null) };
  const form = { querySelector: () => button, elements: { from: { value: "security@example.com" }, profileId: { value: "" } } };
  const pending = client.setAccountMailSender({ preventDefault() {}, target: form });
  await Bun.sleep(650);
  replies[0]!.fail(new Error("The test was refused"));
  await pending;
  expect(events).toEqual([
    "busy", "below the button: Sending the test, which can take half a minute…",
    'POST /api/account-mail-sender {"from":"security@example.com","profileId":null}', "idle", "in the popup: The test was refused",
  ]);
  expect(closing).toEqual([]);

  // Closed while it works, the page says what it waits for, and then what went wrong.
  events.length = 0;
  const second = client.setAccountMailSender({ preventDefault() {}, target: form });
  await Bun.sleep(0);
  open = false;
  closing.forEach((run) => run());
  replies[1]!.fail(new Error("The test was refused"));
  await second;
  expect(events.slice(3)).toEqual(["warn: Sending the test, which can take half a minute… Other settings wait until it finishes.", "toast gone", "idle", "error: The test was refused"]);
});

// The header button is in no row, so its working line once had nowhere to go:
// the page froze with every control held and nothing posted.
test("Lock settings in Hardening's header posts and says it is running under the header", async () => {
  const { client, events, replies } = systemTweaksClient();
  const heading = { after: (line: { textContent: string }) => events.push(`heading: ${line.textContent}`) };
  const button = { dataset: {}, type: "button", closest: (selector: string) => (selector.includes(".lines-head") ? heading : null) };
  const pending = client.lockSettings(button);
  await Bun.sleep(0);
  expect(events).toEqual(["busy", "heading: Switching everything on, then locking…", "POST /api/lock-settings {}"]);
  replies[0]!.answer({ ok: true, html: "<p>locked</p>" });
  await pending;
  expect(events.slice(3)).toEqual(["idle", "repaint: <p>locked</p>", "ok: Hardening and Failed logins are on and locked."]);
});

// Switching updates on and then the panel's PHP, before the first answered, let
// the first reply repaint the PHP picker back as if its change had stopped.
test("a second change waits for the first, so neither reply repaints over the other", async () => {
  const { client, control, events, replies } = systemTweaksClient();
  const updates = control("Install updates automatically");
  const php = { ...control("Panel PHP"), type: "select-one", value: "8.4", selectedIndex: 0, options: [{ textContent: "PHP 8.4" }] };
  const first = client.setUpdates({ ...updates, dataset: { setting: "enabled" } });
  const second = client.setPanelPhp(php);
  await Bun.sleep(0);
  expect(replies.map((reply) => reply.path)).toEqual(["/api/updates"]);
  replies[0]!.answer({ ok: true, html: "<p>updates on</p>" });
  await first;
  await Bun.sleep(0);
  expect(replies.map((reply) => reply.path)).toEqual(["/api/updates", "/api/panel-php"]);
  expect(events).toContain("working: Switching the panel to PHP 8.4…");
  replies[1]!.answer({ ok: true, html: "<p>php 8.4</p>" });
  await second;
  expect(events.filter((event) => event.startsWith("repaint") || /^(ok|read out)/.test(event))).toEqual([
    "repaint: <p>updates on</p>", "read out: Saved.", "repaint: <p>php 8.4</p>", "ok: The panel answers on PHP 8.4.",
  ]);
});

test("a missing package is reported, refused, and installed only when asked", async () => {
  const b = box({ installed: false });
  let state = await act(b, ["state"]);
  expect(state.updates.installed).toBe(false);
  expect(b.commands.some((command) => command.startsWith("apt-get"))).toBe(false);
  await expect(act(b, ["set-updates"], { enabled: true })).rejects.toThrow("not installed");
  state = await act(b, ["install-updates"]);
  expect(b.commands).toContain("apt-get install -y -o DPkg::Lock::Timeout=120 unattended-upgrades");
  expect(state.updates.installed).toBe(true);
  expect(state.updates.enabled).toBe(false);
});

test("the last run and a pending reboot are read from the log and the flag file", async () => {
  const b = box({
    log: [
      "2026-10-22 06:10:01,100 INFO Starting unattended upgrades script",
      "2026-10-22 06:10:05,100 INFO No packages found that can be upgraded unattended and no pending auto-removals",
      "2026-10-23 06:12:01,123 INFO Starting unattended upgrades script",
      "2026-10-23 06:12:03,000 INFO Packages that will be upgraded: php8.3-cli php8.3-fpm",
      "2026-10-23 06:12:40,000 INFO All upgrades installed",
    ].join("\n"),
  });
  writeFileSync(b.options.updates!.paths!.rebootRequired!, "");
  writeFileSync(`${b.options.updates!.paths!.rebootRequired!}.pkgs`, "linux-image-6.1.0-53-amd64\nlinux-image-6.1.0-53-amd64\n");
  const status = updatesStatus(b.options.updates);
  expect(status.lastRun).toEqual({ at: "2026-10-23 06:12:01", outcome: "upgraded", packages: ["php8.3-cli", "php8.3-fpm"], message: "" });
  expect(status.rebootRequired?.packages).toEqual(["linux-image-6.1.0-53-amd64"]);
});

test("Setup learns whether updates are on without reading the package lists", async () => {
  const b = box();
  for (const enabled of [true, false]) {
    await act(b, ["set-updates"], { enabled });
    const status = updatesStatus(b.options.updates);
    b.commands.length = 0;
    expect(updatesSwitch(b.options.updates)).toEqual({ installed: status.installed, enabled: status.enabled });
    expect(b.commands.filter((command) => /^(apt-cache|lsb_release|systemctl show)/.test(command))).toEqual([]);
  }
});

test("the distro comes from os-release, and from lsb_release only without it", () => {
  const b = box();
  const { osRelease } = b.options.updates!.paths!;
  b.commands.length = 0;
  for (const quote of ["", '"', "'"]) {
    writeFileSync(osRelease!, `ID=${quote}ubuntu${quote}\nVERSION_CODENAME=${quote}noble${quote}\n`);
    expect(updatesStatus(b.options.updates).distro).toEqual({ id: "Ubuntu", codename: "noble" });
  }
  expect(b.commands.some((command) => command.startsWith("lsb_release"))).toBe(false);
  rmSync(osRelease!);
  expect(updatesStatus(b.options.updates).distro).toEqual({ id: "Debian", codename: "bookworm" });
});

test("disabling the addon withdraws the drop-in and enabling it again restores it", async () => {
  const b = box();
  await act(b, ["set-updates"], { enabled: true, database: true });
  withdrawSystemTweaks(b.options);
  expect(existsSync(b.dropIn)).toBe(false);
  restoreSystemTweaks(b.options);
  expect(readFileSync(b.dropIn, "utf8")).toContain("component=percona-*");
});

// --- X-Real-IP ---------------------------------------------------------------

test("forged visitor IPs are blocked by default and switching off restores CloudPanel's exact file", async () => {
  const b = box();
  expect((await act(b, ["state"])).realIp).toEqual({ blockForged: true, trustsAnyAddress: true, problem: "" });
  restoreSystemTweaks(b.options);
  const blocked = readFileSync(b.nginxConf, "utf8");
  expect(blocked).toContain("    #clp-addons:untrusted set_real_ip_from 0.0.0.0/0;\n");
  expect(blocked).toContain("    set_real_ip_from 10.0.0.0/8;\n");
  expect(blocked).toContain("    set_real_ip_from 127.0.0.1;\n");
  expect(readFileSync(b.panelConf, "utf8")).toContain([
    "    #clp-addons:untrusted set_real_ip_from 0.0.0.0/0;",
    "    # clp-addons:cloudflare-proxies:start",
    "    set_real_ip_from 173.245.48.0/20;",
    "    set_real_ip_from 2400:cb00::/32;",
    "    # clp-addons:cloudflare-proxies:end",
    "    real_ip_header X-Forwarded-For;\n",
  ].join("\n"));
  expect(blocked).not.toContain("cloudflare-proxies");
  expect(b.nginx.commands).toEqual([
    "nginx -t", "systemctl reload nginx", `nginx -t -c ${b.panelConf}`, "systemctl reload clp-nginx",
  ]);
  expect((await act(b, ["state"])).realIp.trustsAnyAddress).toBe(false);

  const off = await act(b, ["set-real-ip"], { enabled: false });
  expect(off.realIp).toEqual({ blockForged: false, trustsAnyAddress: true, problem: "" });
  expect(readFileSync(b.nginxConf, "utf8")).toBe(CLOUDPANEL_NGINX_CONF);
  expect(readFileSync(b.panelConf, "utf8")).toBe(PANEL_NGINX_CONF);
  b.nginx.commands.length = 0;
  expect(systemTweaksUpkeep(b.options)).toBeNull();
  expect(b.nginx.commands).toEqual([]);
});

test("repair narrows the trust again after CloudPanel rewrites nginx.conf, and disabling the addon puts it back", async () => {
  const b = box();
  await act(b, ["set-real-ip"], { enabled: true });
  writeFileSync(b.nginxConf, CLOUDPANEL_NGINX_CONF);
  expect(systemTweaksUpkeep(b.options)).toBe("visitor-IP trust narrowed again");
  expect(readFileSync(b.nginxConf, "utf8")).toContain("#clp-addons:untrusted set_real_ip_from 0.0.0.0/0;");
  withdrawSystemTweaks(b.options);
  expect(readFileSync(b.nginxConf, "utf8")).toBe(CLOUDPANEL_NGINX_CONF);
});

test("the panel follows CloudPanel's Cloudflare list, keeping only well-formed entries", async () => {
  const b = box();
  restoreSystemTweaks(b.options);
  writeFileSync(b.cloudflareIps, "allow 104.16.0.0/13;\nallow 999.1.1.1;\nallow 10.0.0.0/99;\ndeny all;\n");
  expect(systemTweaksUpkeep(b.options)).toBe("visitor-IP trust narrowed again");
  const panel = readFileSync(b.panelConf, "utf8");
  expect(panel).toContain("    set_real_ip_from 104.16.0.0/13;\n");
  expect(panel).not.toContain("173.245.48.0/20");
  expect(panel).not.toContain("999.1.1.1");
  expect(panel).not.toContain("10.0.0.0/99");
  expect(panel.match(/cloudflare-proxies:start/g)).toHaveLength(1);
  expect((await act(b, ["state"])).realIp.trustsAnyAddress).toBe(false);
});

test("a change Nginx rejects leaves the file and the saved choice as they were", async () => {
  const b = box();
  b.nginx.fail = true;
  await expect(act(b, ["set-real-ip"], { enabled: true })).rejects.toThrow("Nginx validation failed");
  expect(readFileSync(b.nginxConf, "utf8")).toBe(CLOUDPANEL_NGINX_CONF);
  expect(existsSync(b.settingsFile)).toBe(false);
});

// --- phpMyAdmin --------------------------------------------------------------

test("phpMyAdmin is locked down by default, comes back after CloudPanel rewrites its vhost, and goes with the addon", async () => {
  const b = box();
  expect((await act(b, ["state"])).phpMyAdmin).toEqual({ enabled: true, active: false, problem: "" });
  restoreSystemTweaks(b.options);
  expect(readFileSync(b.panelVhost, "utf8")).toContain("# clp-addons:phpmyadmin:start");
  expect((await act(b, ["state"])).phpMyAdmin.active).toBe(true);
  writeFileSync(b.panelVhost, PANEL_VHOST);
  expect(systemTweaksPhpMyAdmin(b.options)).toBe("phpMyAdmin rules put back");
  expect(systemTweaksPhpMyAdmin(b.options)).toBeNull();
  withdrawSystemTweaks(b.options);
  expect(readFileSync(b.panelVhost, "utf8")).toBe(PANEL_VHOST);
});

test("switching phpMyAdmin's lockdown off restores the vhost and repair leaves it off", async () => {
  const b = box();
  await act(b, ["set-phpmyadmin"], { enabled: true });
  const off = await act(b, ["set-phpmyadmin"], { enabled: false });
  expect(off.phpMyAdmin).toEqual({ enabled: false, active: false, problem: "" });
  expect(readFileSync(b.panelVhost, "utf8")).toBe(PANEL_VHOST);
  expect(systemTweaksPhpMyAdmin(b.options)).toBeNull();
  expect(readFileSync(b.panelVhost, "utf8")).toBe(PANEL_VHOST);
});

// --- Panel certificate ---------------------------------------------------------

/** A stand-in for CloudPanel's shared pair, made fresh so no key is committed. */
function sharedPanelCert(b: Box): { cert: string; key: string } {
  const paths = b.options.panelCert!.paths!;
  const made = runCommand("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
    "-days", "30", "-subj", "/CN=cloudpanel.clp", "-keyout", paths.key!, "-out", paths.cert!]);
  if (!made.ok) throw new Error(made.stderr);
  writeFileSync(paths.vhost!, `server {\n  listen 8443 ssl;\n  ssl_certificate_key ${paths.key};\n  ssl_certificate ${paths.cert};\n  set $basicAuth "off";\n  if (-f /home/clp/services/nginx/basic-auth/credentials) {\n    set $basicAuth "on";\n  }\n  if ($request_uri ~ ^/phpmyadmin) {\n    set $basicAuth "off";\n  }\n  auth_basic $basicAuth;\n  auth_basic_user_file /home/clp/services/nginx/basic-auth/credentials;\n}\n`);
  const cert = readFileSync(paths.cert!, "utf8");
  b.options.panelCert!.sharedFingerprint = new X509Certificate(cert).fingerprint256;
  return { cert, key: readFileSync(paths.key!, "utf8") };
}

test("the shared panel certificate is replaced on activation and repair, and off stops only that", async () => {
  const b = box();
  const shared = sharedPanelCert(b);
  const certFile = b.options.panelCert!.paths!.cert!;
  expect((await act(b, ["state"])).panelCert).toMatchObject({ kind: "shared", replace: true });
  restoreSystemTweaks(b.options);
  expect((await act(b, ["state"])).panelCert).toMatchObject({ kind: "generated", replace: true, names: ["panel", "203.0.113.10"] });
  const generated = readFileSync(certFile, "utf8");

  writeFileSync(certFile, shared.cert);
  writeFileSync(b.options.panelCert!.paths!.key!, shared.key);
  expect(await systemTweaksMaintenance(b.options)).toContain("panel's shared certificate replaced");
  expect(readFileSync(certFile, "utf8")).toBe(generated);

  // Neither switching off nor disabling puts the published key back.
  const off = await act(b, ["set-panel-cert"], { enabled: false });
  expect(off.panelCert).toMatchObject({ kind: "generated", replace: false });
  withdrawSystemTweaks(b.options);
  expect(readFileSync(certFile, "utf8")).toBe(generated);
  writeFileSync(certFile, shared.cert);
  writeFileSync(b.options.panelCert!.paths!.key!, shared.key);
  expect(await systemTweaksMaintenance(b.options) ?? "").not.toContain("certificate");
  expect(readFileSync(certFile, "utf8")).toBe(shared.cert);

  // Withdrawn, a change from the panel is refused, even one that waited on the settings lock; enabling again clears that.
  await expect(act(b, ["set-panel-cert"], { enabled: true })).rejects.toThrow("System Tweaks is disabled");
  expect(readFileSync(certFile, "utf8")).toBe(shared.cert);
  // An enable that wrote the config after the mark, then failed before activating, still leaves a working page.
  const configFile = join(dirname(b.settingsFile), "system-tweaks.conf");
  b.options.paths = { ...b.options.paths, configFile };
  writeFileSync(configFile, "enabled\n");
  const later = new Date(Date.now() + 5_000);
  utimesSync(configFile, later, later);
  expect((await act(b, ["set-panel-cert"], { enabled: false })).panelCert).toMatchObject({ replace: false });
  rmSync(configFile);
  await expect(act(b, ["set-panel-cert"], { enabled: true })).rejects.toThrow("System Tweaks is disabled");
  restoreSystemTweaks(b.options, true);
  expect((await act(b, ["set-panel-cert"], { enabled: true })).panelCert).toMatchObject({ kind: "generated", replace: true });
  expect(readFileSync(certFile, "utf8")).toBe(generated);
});

test("a panel certificate Nginx rejects keeps the switch where it was", async () => {
  const b = box();
  const shared = sharedPanelCert(b);
  await act(b, ["set-panel-cert"], { enabled: false });
  b.options.panelCert!.run = (command, args) => command === "openssl" ? runCommand(command, args)
    : { ok: command !== "nginx", stdout: "", stderr: "emerg" };
  await expect(act(b, ["set-panel-cert"], { enabled: true })).rejects.toThrow("Nginx validation failed");
  expect(readFileSync(b.options.panelCert!.paths!.cert!, "utf8")).toBe(shared.cert);
  expect(readSettings({ settingsFile: b.settingsFile, lockFile: "", rootUid: process.getuid!() }).replacePanelCert).toBe(false);
});

// --- Vhost injection guard ----------------------------------------------------

test("the vhost guard is on by default: repair installs it and reloads the panel's FPM once", async () => {
  const b = box();
  expect((await act(b, ["state"])).vhostGuard).toMatchObject({ enabled: true, active: false });
  restoreSystemTweaks(b.options);
  expect(b.fpm.commands).toEqual(["systemctl start --no-block clp-addons-reconcile.service"]);
  expect(existsSync(b.vhostGuardPaths.pool)).toBe(false);

  b.fpm.commands.length = 0;
  expect(await systemTweaksMaintenance(b.options)).toContain("vhost guard put back");
  expect(readFileSync(b.vhostGuardPaths.pool, "utf8")).toBe([
    "; Managed by clp-addons System Tweaks: checks panel input before CloudPanel writes it into a vhost.",
    "[clp]",
    `php_admin_value[auto_prepend_file] = ${b.vhostGuardPaths.script}`,
    "",
  ].join("\n"));
  expect(readFileSync(b.vhostGuardPaths.script, "utf8")).toStartWith("<?php\n// Managed by clp-addons System Tweaks");
  expect(VHOST_GUARD_SCRIPT).not.toContain("panel-session.php");
  expect(FILE_MANAGER_GUARD_SCRIPT).not.toContain("panel-session.php");
  expect(b.fpm.commands.slice(1)).toEqual([
    `${b.options.vhostGuard!.paths!.script!.replace(/clp\/clp-addons-vhost-guard.php$/, "sbin/php-fpm8.3")} -t -R -F -y ${b.vhostGuardPaths.pool.replace(/pool.d\/.*$/, "php-fpm.conf")} -c ${b.vhostGuardPaths.pool.replace(/pool.d\/.*$/, "php.ini")}`,
    "systemctl reload clp-php-fpm.service",
  ]);
  expect((await act(b, ["state"])).vhostGuard).toMatchObject({ enabled: true, active: true });

  b.fpm.commands.length = 0;
  expect(await systemTweaksMaintenance(b.options) ?? "").not.toContain("vhost guard");
  expect(b.fpm.commands).toEqual([]);
});

test("repair reloads after rewriting a changed script or a missing pool file, and when the files are right but not loaded", async () => {
  const b = box();
  await act(b, ["set-vhost-guard"], { enabled: true });
  for (const drift of [
    () => writeFileSync(b.vhostGuardPaths.script, "<?php\n"),
    () => rmSync(b.vhostGuardPaths.pool),
    // An install killed between writing the files and reloading.
    () => { b.fpm.loaded = false; },
  ]) {
    drift();
    b.fpm.commands.length = 0;
    expect(await systemTweaksMaintenance(b.options)).toContain("vhost guard put back");
    expect(b.fpm.commands.at(-1)).toBe("systemctl reload clp-php-fpm.service");
    expect(b.fpm.loaded).toBe(true);
  }
});

test("a pool file PHP-FPM rejects, or a panel that stops answering, is removed again", async () => {
  for (const fault of ["config", "health"] as const) {
    const b = box();
    if (fault === "config") b.fpm.failTest = true;
    else b.fpm.status = 500;
    await expect(act(b, ["set-vhost-guard"], { enabled: true })).rejects.toThrow(
      fault === "config" ? "the panel's PHP-FPM rejected its config: ERROR: bad pool; it was removed again"
        : "the panel did not come back with the vhost guard: the login page answered 500; it was removed again");
    expect(existsSync(b.vhostGuardPaths.pool)).toBe(false);
    expect(b.fpm.commands.at(-1)).toBe("systemctl reload clp-php-fpm.service");
    expect(existsSync(b.settingsFile)).toBe(false);
  }
});

test("a repair that fails puts back its own files, which the running FPM may still use, and nothing else", async () => {
  const b = box();
  await act(b, ["set-vhost-guard"], { enabled: true });
  const pool = readFileSync(b.vhostGuardPaths.pool, "utf8");
  // CloudPanel's update chowns /home/clp, which repair reads as untrusted.
  chmodSync(b.vhostGuardPaths.pool, 0o664);
  writeFileSync(b.vhostGuardPaths.script, "<?php // an earlier release\n");
  b.fpm.failTest = true;
  await expect(systemTweaksMaintenance(b.options)).rejects.toThrow("the previous files were put back");
  expect(readFileSync(b.vhostGuardPaths.pool, "utf8")).toBe(pool);
  expect(readFileSync(b.vhostGuardPaths.script, "utf8")).toBe("<?php // an earlier release\n");

  // A pool file that is not ours is not kept.
  writeFileSync(b.vhostGuardPaths.pool, "[clp]\nphp_admin_value[auto_prepend_file] = /elsewhere.php\n");
  await expect(systemTweaksMaintenance(b.options)).rejects.toThrow("it was removed again");
  expect(existsSync(b.vhostGuardPaths.pool)).toBe(false);
});

test("switching the vhost guard off removes both files and repair leaves it off; disabling the addon removes it too", async () => {
  const b = box();
  await act(b, ["set-vhost-guard"], { enabled: true });
  const off = await act(b, ["set-vhost-guard"], { enabled: false });
  expect(off.vhostGuard).toMatchObject({ enabled: false, active: false });
  expect(existsSync(b.vhostGuardPaths.pool)).toBe(false);
  expect(existsSync(b.vhostGuardPaths.script)).toBe(false);
  expect(await systemTweaksMaintenance(b.options) ?? "").not.toContain("vhost guard");
  expect(existsSync(b.vhostGuardPaths.pool)).toBe(false);

  await act(b, ["set-vhost-guard"], { enabled: true });
  withdrawSystemTweaks(b.options);
  expect(existsSync(b.vhostGuardPaths.pool)).toBe(false);
  expect(existsSync(b.vhostGuardPaths.script)).toBe(false);
});

test("the page says the guard is on only while the running pool refuses, and removal reloads even when the pool file has gone", async () => {
  const b = box();
  await act(b, ["set-vhost-guard"], { enabled: true });
  b.fpm.loaded = false;
  expect((await act(b, ["state"])).vhostGuard).toMatchObject({ enabled: true, active: false });
  b.fpm.loaded = true;
  rmSync(b.vhostGuardPaths.pool);
  b.fpm.commands.length = 0;
  withdrawSystemTweaks(b.options);
  expect(b.fpm.commands.at(-1)).toBe("systemctl reload clp-php-fpm.service");
  expect(existsSync(b.vhostGuardPaths.script)).toBe(false);
});

test("a reload that fails while removing the guard puts the pool file back and keeps the script", async () => {
  const b = box();
  await act(b, ["set-vhost-guard"], { enabled: true });
  b.fpm.failTest = true;
  await expect(act(b, ["set-vhost-guard"], { enabled: false })).rejects.toThrow("rejected its config");
  expect(existsSync(b.vhostGuardPaths.pool)).toBe(true);
  expect(existsSync(b.vhostGuardPaths.script)).toBe(true);
  expect((await act(b, ["state"])).vhostGuard).toMatchObject({ enabled: true, active: true });
});

test("Varnish backends that cannot be removed put the guard back, since the setting stays on", async () => {
  const b = box();
  await act(b, ["set-vhost-guard"], { enabled: true });
  b.varnish.failDaemonReload = true;
  await expect(act(b, ["set-vhost-guard"], { enabled: false })).rejects.toThrow("daemon-reload failed");
  expect(existsSync(b.vhostGuardPaths.pool)).toBe(true);
  expect(existsSync(b.vhostGuardPaths.script)).toBe(true);
  expect(readSettings({ settingsFile: b.settingsFile, lockFile: "", rootUid: process.getuid!() }).blockVhostInjection).toBe(true);
});

test("both guards install as one file each, with the shared session reader in place of its include", async () => {
  const b = box();
  await systemTweaksMaintenance(b.options);
  for (const path of [b.vhostGuardPaths.script, b.fileManagerGuardPaths.script]) {
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("panel-session.php");
    // One file: nothing beside it left to include, and the cookie is read in place.
    expect(text).not.toMatch(/\b(require|include)(_once)?\s*\(?\s*__DIR__/);
    expect(text).toContain("$_COOKIE['cloudpanel']");
  }
});

// --- File Manager guard -------------------------------------------------------

const socketMode = (b: Box) => lstatSync(b.fileManagerGuardPaths.socket).mode & 0o777;

test("the File Manager guard is on by default: repair installs it, leaves the socket to clp, and then has nothing to do", async () => {
  const b = box();
  expect((await act(b, ["state"])).fileManagerGuard).toEqual({ enabled: true, active: false });
  restoreSystemTweaks(b.options);
  expect(b.fm.commands).toEqual(["systemctl start --no-block clp-addons-reconcile.service"]);

  b.fm.commands.length = 0;
  expect(await systemTweaksMaintenance(b.options)).toContain("File Manager guard put back");
  expect(readFileSync(b.fileManagerGuardPaths.pool, "utf8")).toBe([
    "; Managed by clp-addons System Tweaks: keeps the File Manager in the site's home, and its socket to clp.",
    "[clp-file-manager]",
    `php_admin_value[auto_prepend_file] = ${b.fileManagerGuardPaths.script}`,
    "listen.owner = clp",
    "listen.mode = 0600",
    "",
  ].join("\n"));
  expect(readFileSync(b.fileManagerGuardPaths.script, "utf8")).toStartWith("<?php\n// Managed by clp-addons System Tweaks");
  expect(b.fm.commands.at(-1)).toBe("systemctl reload clp-php-fpm.service");
  expect(socketMode(b)).toBe(0o600);
  expect((await act(b, ["state"])).fileManagerGuard).toEqual({ enabled: true, active: true });

  b.fm.commands.length = 0;
  expect(await systemTweaksMaintenance(b.options) ?? "").not.toContain("File Manager guard");
  expect(b.fm.commands).toEqual([]);

  // A socket FPM made again from CloudPanel's own pool file.
  chmodSync(b.fileManagerGuardPaths.socket, 0o660);
  expect((await act(b, ["state"])).fileManagerGuard).toEqual({ enabled: true, active: false, leftover: true });
  expect(await systemTweaksMaintenance(b.options)).toContain("File Manager guard put back");
  expect(socketMode(b)).toBe(0o600);
});

test("switching the File Manager guard off removes it and gives the socket back to group clp; the vhost guard stays", async () => {
  const b = box();
  await systemTweaksMaintenance(b.options);
  const off = await act(b, ["set-file-manager-guard"], { enabled: false });
  expect(off.fileManagerGuard).toEqual({ enabled: false, active: false });
  expect(off.vhostGuard).toMatchObject({ enabled: true, active: true });
  expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(false);
  expect(existsSync(b.fileManagerGuardPaths.script)).toBe(false);
  expect(socketMode(b)).toBe(0o660);
  expect(await systemTweaksMaintenance(b.options) ?? "").not.toContain("File Manager guard");
  expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(false);

  expect((await act(b, ["set-file-manager-guard"], { enabled: true })).fileManagerGuard).toEqual({ enabled: true, active: true });
  withdrawSystemTweaks(b.options);
  expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(false);
  expect(socketMode(b)).toBe(0o660);
});

test("a File Manager guard the pool rejects, or that does not refuse, is removed again and the socket left as it was", async () => {
  for (const fault of ["config", "health"] as const) {
    const b = box();
    if (fault === "config") b.fm.failTest = true;
    else b.fm.status = 500;
    await expect(act(b, ["set-file-manager-guard"], { enabled: true })).rejects.toThrow(
      fault === "config" ? "the panel's PHP-FPM rejected its config: ERROR: bad pool; it was removed again"
        : "the panel did not come back with the File Manager guard: the File Manager answered 500; it was removed again");
    expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(false);
    expect(socketMode(b)).toBe(0o660);
    expect(readSettings({ settingsFile: b.settingsFile, lockFile: "", rootUid: process.getuid!() }).confineFileManager).toBe(true);
  }
});

test("switching the File Manager guard off records the opt-out first, and a removal that fails puts the setting back on", async () => {
  const b = box();
  await act(b, ["set-file-manager-guard"], { enabled: true });
  const settingsDir = join(b.settingsFile, "..");
  const confined = () => readSettings({ settingsFile: b.settingsFile, lockFile: "", rootUid: process.getuid!() }).confineFileManager;

  // A save that fails leaves both the guard and the setting on.
  chmodSync(settingsDir, 0o500);
  try {
    await expect(act(b, ["set-file-manager-guard"], { enabled: false })).rejects.toThrow();
  } finally {
    chmodSync(settingsDir, 0o700);
  }
  expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(true);
  expect(confined()).toBe(true);

  // A reload that fails keeps the guard, so the setting goes back to on.
  b.fm.failTest = true;
  await expect(act(b, ["set-file-manager-guard"], { enabled: false })).rejects.toThrow("rejected its config");
  expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(true);
  expect(confined()).toBe(true);
});

test("a withdrawal that fails after the File Manager guard is gone starts repair, which puts it back unless it was switched off", async () => {
  for (const confine of [true, false]) {
    const b = box();
    await act(b, ["set-vhost-guard"], { enabled: true });
    await act(b, ["set-file-manager-guard"], { enabled: confine });
    b.varnish.failDaemonReload = true;
    expect(() => withdrawSystemTweaks(b.options)).toThrow("daemon-reload failed");
    expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(false);
    expect(b.reconcile).toEqual(["systemctl start --no-block clp-addons-reconcile.service"]);
    await systemTweaksMaintenance(b.options).catch(() => null);
    expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(confine);
  }
});

test("repair still re-applies later guards when MySQL cannot be inspected", () => {
  const b = box();
  const guardPaths = { wrapper: join(tempDir(), "clpctlWrapper"), backup: join(tempDir(), "clpctlWrapper.orig"), rootUid: process.getuid!() };
  b.options.clpctlGuard = { paths: guardPaths };
  writeFileSync(guardPaths.wrapper, CLPCTL_ORIGINAL, { mode: 0o700 });
  mkdirSync(b.options.database!.paths!.confDirs![0]!, { recursive: true });
  mkdirSync(dirname(b.settingsFile), { recursive: true, mode: 0o700 });
  writeFileSync(b.settingsFile, JSON.stringify({ version: 1, databaseLoopback: true }), { mode: 0o600 });
  // The fixture's systemctl fails, as `systemctl show` does for a unit that is mid-restart.
  restoreSystemTweaks(b.options);
  expect(readFileSync(guardPaths.wrapper, "utf8")).toBe(WRAPPER_SCRIPT);
});

test("a withdrawal that fails after restoring the wrapper puts the hardened wrapper back", async () => {
  const b = box();
  const uid = process.getuid!();
  const guardPaths = { wrapper: join(tempDir(), "clpctlWrapper"), backup: join(tempDir(), "clpctlWrapper.orig"), rootUid: uid };
  b.options.clpctlGuard = { paths: guardPaths };
  // Start with our hardened wrapper installed over a saved known original.
  writeFileSync(guardPaths.wrapper, WRAPPER_SCRIPT, { mode: 0o700 });
  writeFileSync(guardPaths.backup, CLPCTL_ORIGINAL, { mode: 0o700 });
  // Install the Varnish backends so their removal is what fails during withdrawal,
  // after the wrapper has already been restored.
  await act(b, ["set-vhost-guard"], { enabled: true });
  b.varnish.failDaemonReload = true;
  expect(() => withdrawSystemTweaks(b.options)).toThrow();
  // The wrapper is hardened again, not left as CloudPanel's vulnerable original.
  expect(readFileSync(guardPaths.wrapper, "utf8")).toBe(WRAPPER_SCRIPT);
  expect(readFileSync(guardPaths.backup, "utf8")).toBe(CLPCTL_ORIGINAL);
});

test("a withdrawal that fails at PHP pool isolation queues the guards back and puts the hardened wrapper back", async () => {
  const b = box();
  const guardPaths = { wrapper: join(tempDir(), "clpctlWrapper"), backup: join(tempDir(), "clpctlWrapper.orig"), rootUid: process.getuid!() };
  b.options.clpctlGuard = { paths: guardPaths };
  writeFileSync(guardPaths.wrapper, WRAPPER_SCRIPT, { mode: 0o700 });
  writeFileSync(guardPaths.backup, CLPCTL_ORIGINAL, { mode: 0o700 });
  await act(b, ["set-vhost-guard"], { enabled: true });
  await act(b, ["set-php-pools"], { enabled: true });
  const run = b.options.phpPools!.run!;
  b.options.phpPools = { ...b.options.phpPools, run: (command, args) => command === "nft" && args[0] === "delete" ? { ok: false, stdout: "", stderr: "busy" } : run(command, args) };
  expect(() => withdrawSystemTweaks(b.options)).toThrow("nft could not remove the PHP pool rules");
  // Both guards were already removed, so repair runs now rather than at its next turn.
  expect(existsSync(b.vhostGuardPaths.pool)).toBe(false);
  expect(b.reconcile).toEqual(["systemctl start --no-block clp-addons-reconcile.service"]);
  expect(readFileSync(guardPaths.wrapper, "utf8")).toBe(WRAPPER_SCRIPT);
});

test("a withdrawal that fails at the login jails starts repair for the visitor-IP and phpMyAdmin rules it already removed", async () => {
  const b = box();
  await systemTweaksMaintenance(b.options).catch(() => null);
  expect(readFileSync(b.nginxConf, "utf8")).toContain("#clp-addons:untrusted");
  // fail2ban ran before System Tweaks, so withdrawing puts it back, which this fixture's systemctl refuses.
  mkdirSync(dirname(b.settingsFile), { recursive: true, mode: 0o700 });
  writeFileSync(b.settingsFile, JSON.stringify({ version: 1, fail2banBefore: { enabled: true, active: true } }), { mode: 0o600 });
  expect(() => withdrawSystemTweaks(b.options)).toThrow("systemctl restart fail2ban");
  expect(readFileSync(b.nginxConf, "utf8")).not.toContain("#clp-addons:untrusted");
  expect(b.reconcile).toEqual(["systemctl start --no-block clp-addons-reconcile.service"]);
  // The repair it starts narrows the trust again.
  await systemTweaksMaintenance(b.options).catch(() => null);
  expect(readFileSync(b.nginxConf, "utf8")).toContain("#clp-addons:untrusted");
});

test("repair keeps the timers it enables while it reconciles the login jails", async () => {
  const b = box();
  await act(b, ["set-updates"], { enabled: true });
  expect(JSON.parse(readFileSync(b.settingsFile, "utf8")).enabledTimers).toEqual([]);
  b.timers.set("apt-daily.timer", "disabled");
  systemTweaksUpkeep(b.options);
  expect(b.timers.get("apt-daily.timer")).toBe("enabled");
  expect(JSON.parse(readFileSync(b.settingsFile, "utf8")).enabledTimers).toEqual(["apt-daily.timer"]);
  // So switching updates off disables it again.
  await act(b, ["set-updates"], { enabled: false });
  expect(b.timers.get("apt-daily.timer")).toBe("disabled");
});

test("settings.json keeps its format and the state names its parts in a fixed order", async () => {
  const b = box();
  const state = await act(b, ["set-motd"], { enabled: false });
  const text = readFileSync(b.settingsFile, "utf8");
  const saved = JSON.parse(text);
  expect(text).toBe(`${JSON.stringify(saved, null, 2)}\n`);
  expect(Object.keys(saved)).toEqual([
    "version", "updates", "enabledTimers", "uploadProgressGuard", "blockForgedRealIp", "blockVhostInjection", "isolatePhpPools",
    "protectPhpMyAdmin", "confineFileManager", "replacePanelCert", "loginJails", "fail2banBefore", "databaseLoopback",
    "blockClpctlInjection", "blockTelemetry", "serverInfoMotd", "backupCompression", "accountMail",
  ]);
  expect(saved).toMatchObject({
    version: 1, enabledTimers: [], uploadProgressGuard: true, loginJails: { panel: true, ssh: false }, fail2banBefore: null,
    databaseLoopback: false, serverInfoMotd: false, backupCompression: DEFAULT_BACKUP_COMPRESSION,
  });
  expect(Object.keys(state)).toEqual([
    "updates", "settings", "uploadProgress", "realIp", "phpMyAdmin", "panelCert", "vhostGuard", "phpPools", "fileManagerGuard",
    "clpctlGuard", "panelPhp", "loginJails", "database", "backupCompression", "telemetry", "motd", "accountMail",
  ]);
});

/** One row of the page, so a status can be shown to be missing from it. */
function rowOf(html: string, key: string): string {
  const row = html.split(`id="tweak-${key}"`)[1]?.split('<li class="')[0];
  if (!row) throw new Error(`no row ${key}`);
  return row;
}

test("the page shows the vhost guard as on, waiting for repair, or off", () => {
  const html = (partial: Omit<SystemTweaksState["vhostGuard"], "homeLogs" | "ownLogrotate"> & { homeLogs?: string[]; ownLogrotate?: string[] }) => dashboardView({
    updates: updatesStatus({ run: () => ({ ok: false, stdout: "", stderr: "" }) }), settings: { ...DEFAULT_UPDATE_SETTINGS },
    uploadProgress: { guard: true, fpms: [] }, realIp: { blockForged: true, trustsAnyAddress: false, problem: "" }, accountMail: NO_ACCOUNT_MAIL, phpMyAdmin: { enabled: true, active: true, problem: "" }, vhostGuard: { homeLogs: [], ownLogrotate: [], ...partial }, phpPools: { enabled: true, active: true, problem: "" }, fileManagerGuard: { enabled: true, active: true }, panelCert: { kind: "generated" as const, replace: true }, backupCompression: { enabled: false, level: 3, threads: 1, active: false, supported: true, installed: true, problem: "" }, telemetry: { enabled: true, agent: true, blocked: true, problem: "" }, motd: { enabled: true, script: true, banner: false }, clpctlGuard: { error: "" }, panelPhp: { error: "" }, loginJails: { error: "" }, database: { error: "" },
  });
  const row = (enabled: boolean, active: boolean) => rowOf(html({ enabled, active, stored: [] }), "blockVhostInjection");
  expect(row(true, true)).not.toContain("st-status");
  expect(row(false, false)).not.toContain("st-status");
  expect(row(true, false)).toContain(`Not applied</span> <span>${RUN_REPAIR}`);
  expect(row(false, true)).toContain("Still on</span> <span>To remove it from the server, switch it on and off again.");
  const flagged = html({ enabled: true, active: true, stored: [{ domain: "shop.example.com", field: "Root Directory" }] });
  expect(flagged).toContain("<li>shop.example.com: Root Directory</li>");
  expect(html({ enabled: true, active: false, stored: [], homeLogs: ["shop.example.com"] }))
    .toContain('Not applied</span> <span>This is not fully in place; see below.</span>');
  expect(html({ enabled: true, active: false, stored: [], homeLogs: ["shop.example.com"] }))
    .toContain("<pre>chown root:root /etc/nginx/sites-enabled/shop.example.com.conf\nchmod 644 /etc/nginx/sites-enabled/shop.example.com.conf\nclp-addons repair</pre>");
  const unread = html({ enabled: true, active: true, stored: { error: "panel database is not readable" } });
  expect(unread).toContain("Could not check the site settings already saved.");
  expect(unread).toContain("<summary>Reason</summary><p class=\"hint\">panel database is not readable</p>");
});





test("PHP pool isolation switches from the page, repair puts it back, and the PHP-FPM hook follows the setting", async () => {
  const b = box();
  // On by default: repair loads it.
  await systemTweaksMaintenance(b.options).catch(() => null);
  expect(b.pools.loaded).toBe(true);
  const off = await act(b, ["set-php-pools"], { enabled: false });
  expect(off.phpPools).toEqual({ enabled: false, active: false, problem: "" });
  expect(b.pools.loaded).toBe(false);
  // A PHP-FPM reload while it is off loads nothing.
  expect(systemTweaksPhpPools(b.options)).toBe(false);
  expect(b.pools.loaded).toBe(false);
  const on = await act(b, ["set-php-pools"], { enabled: true });
  expect(on.phpPools).toEqual({ enabled: true, active: true, problem: "" });
  // After a reboot, the first PHP-FPM start loads it again.
  b.pools.loaded = false;
  expect(systemTweaksPhpPools(b.options)).toBe(true);
  expect(b.pools.loaded).toBe(true);
  withdrawSystemTweaks(b.options);
  expect(b.pools.loaded).toBe(false);
});

test("the page shows PHP pool isolation as on, waiting for repair, or off", () => {
  const html = (phpPools: SystemTweaksState["phpPools"]) => dashboardView({
    updates: updatesStatus({ run: () => ({ ok: false, stdout: "", stderr: "" }) }), settings: { ...DEFAULT_UPDATE_SETTINGS },
    uploadProgress: { guard: true, fpms: [] }, realIp: { blockForged: true, trustsAnyAddress: false, problem: "" },
    accountMail: NO_ACCOUNT_MAIL, phpMyAdmin: { enabled: true, active: true, problem: "" }, vhostGuard: { enabled: true, active: true, stored: [], homeLogs: [], ownLogrotate: [] }, phpPools, fileManagerGuard: { enabled: true, active: true }, panelCert: { kind: "generated" as const, replace: true }, backupCompression: { enabled: false, level: 3, threads: 1, active: false, supported: true, installed: true, problem: "" }, telemetry: { enabled: true, agent: true, blocked: true, problem: "" }, motd: { enabled: true, script: true, banner: false }, clpctlGuard: { error: "" }, panelPhp: { error: "" }, loginJails: { error: "" }, database: { error: "" },
  });
  expect(rowOf(html({ enabled: true, active: true, problem: "" }), "isolatePhpPools")).not.toContain("st-status");
  expect(rowOf(html({ enabled: true, active: false, problem: "" }), "isolatePhpPools")).toContain(RUN_REPAIR);
  expect(html({ enabled: true, active: false, problem: "nft is not installed." })).toContain("nft is not installed.");
  expect(rowOf(html({ enabled: false, active: false, problem: "" }), "isolatePhpPools")).not.toContain("st-status");
});

test("CloudPanel telemetry is blocked by default, switches off and back, and goes with the addon", async () => {
  const b = box();
  await systemTweaksMaintenance(b.options).catch(() => null);
  expect(readFileSync(b.agentDropIn, "utf8")).toContain("IPAddressDeny=any\nIPAddressAllow=localhost\n");
  expect(b.agent.commands).toContain("systemctl try-restart clp-agent.service");
  // Nothing to do once systemd has loaded it.
  b.agent.commands.length = 0;
  await systemTweaksMaintenance(b.options).catch(() => null);
  expect(b.agent.commands.filter((command) => !command.includes(" show "))).toEqual([]);

  const off = await act(b, ["set-telemetry"], { enabled: false });
  expect(off.telemetry).toEqual({ enabled: false, agent: true, blocked: false, problem: "" });
  expect(existsSync(b.agentDropIn)).toBe(false);
  expect(b.agent.commands.at(-2)).toBe("systemctl try-restart clp-agent.service");
  await systemTweaksMaintenance(b.options).catch(() => null);
  expect(existsSync(b.agentDropIn)).toBe(false);

  const on = await act(b, ["set-telemetry"], { enabled: true });
  expect(on.telemetry).toEqual({ enabled: true, agent: true, blocked: true, problem: "" });
  withdrawSystemTweaks(b.options);
  expect(existsSync(b.agentDropIn)).toBe(false);
  restoreSystemTweaks(b.options);
  expect((await act(b, ["state"])).telemetry.blocked).toBe(true);
});

test("a drop-in systemd has not loaded is reloaded, and a box without clp-agent restarts nothing", async () => {
  const b = box();
  await act(b, ["set-telemetry"], { enabled: true });
  b.agent.loaded = false;
  expect((await act(b, ["state"])).telemetry).toEqual({ enabled: true, agent: true, blocked: false, problem: "", leftover: true });
  b.agent.commands.length = 0;
  expect(await systemTweaksMaintenance(b.options).catch((error: Error) => error.message)).toContain("CloudPanel telemetry blocked again");
  expect(b.agent.commands).toContain("systemctl daemon-reload");

  const bare = box();
  bare.agent.installed = false;
  await act(bare, ["set-telemetry"], { enabled: true });
  expect(existsSync(bare.agentDropIn)).toBe(true);
  expect(bare.agent.commands.some((command) => command.includes("try-restart"))).toBe(false);
  expect((await act(bare, ["state"])).telemetry).toEqual({ enabled: true, agent: false, blocked: false, problem: "", leftover: true });
});

test("a loaded block the kernel does not enforce is not called blocked, and one that cannot be removed does not stop deactivation", async () => {
  const b = box();
  await act(b, ["set-telemetry"], { enabled: true });
  b.agent.probe = "sent";
  const state = (await act(b, ["state"])).telemetry;
  expect(state.blocked).toBe(false);
  expect(state.problem).toContain("does not enforce IP filters");
  // A unit that never ran proves nothing, even when its error reads like the filter's.
  b.agent.probe = "unit-failed";
  expect((await act(b, ["state"])).telemetry).toMatchObject({ blocked: false, problem: expect.stringContaining("could not be checked") });
  // Refused outside the filter too: something else refuses it.
  b.agent.probe = "refused";
  b.agent.control = "refused";
  expect((await act(b, ["state"])).telemetry).toMatchObject({ blocked: false, problem: expect.stringContaining("even outside the block") });

  b.agent.control = "sent";
  b.options.telemetry!.run = (command, args) => args[0] === "daemon-reload" ? { ok: false, stdout: "", stderr: "Access denied" } : { ok: true, stdout: "", stderr: "" };
  expect(() => withdrawSystemTweaks(b.options)).not.toThrow();
  expect(b.pools.loaded).toBe(false);
});

test("the page shows telemetry as blocked, waiting for repair, sending, or without an agent", () => {
  const html = (telemetry: SystemTweaksState["telemetry"]) => dashboardView({
    updates: updatesStatus({ run: () => ({ ok: false, stdout: "", stderr: "" }) }), settings: { ...DEFAULT_UPDATE_SETTINGS },
    uploadProgress: { guard: true, fpms: [] }, realIp: { blockForged: true, trustsAnyAddress: false, problem: "" },
    accountMail: NO_ACCOUNT_MAIL, phpMyAdmin: { enabled: true, active: true, problem: "" }, vhostGuard: { enabled: true, active: true, stored: [], homeLogs: [], ownLogrotate: [] }, phpPools: { enabled: true, active: true, problem: "" }, fileManagerGuard: { enabled: true, active: true }, panelCert: { kind: "generated" as const, replace: true }, backupCompression: { enabled: false, level: 3, threads: 1, active: false, supported: true, installed: true, problem: "" }, telemetry, motd: { enabled: true, script: true, banner: false }, clpctlGuard: { error: "" }, panelPhp: { error: "" }, loginJails: { error: "" }, database: { error: "" },
  });
  expect(rowOf(html({ enabled: true, agent: true, blocked: true, problem: "" }), "blockTelemetry")).not.toContain("st-status");
  expect(rowOf(html({ enabled: true, agent: true, blocked: false, problem: "" }), "blockTelemetry")).toContain("Not applied");
  const sending = rowOf(html({ enabled: false, agent: true, blocked: false, problem: "" }), "blockTelemetry");
  expect(sending).not.toContain("st-status");
  expect(html({ enabled: true, agent: false, blocked: false, problem: "" })).toContain("is not installed here, so nothing needs doing.");
});

test("server info replaces CloudPanel's login banner by default, survives its upgrades, and goes with the addon", async () => {
  const b = box();
  const mode = (path: string) => lstatSync(path).mode & 0o777;
  await systemTweaksMaintenance(b.options).catch(() => null);
  expect(readFileSync(b.motdScript, "utf8")).toBe(MOTD_SCRIPT);
  expect(mode(b.motdScript)).toBe(0o755);
  expect(mode(b.motdBanner)).toBe(0o644);
  expect((await act(b, ["state"])).motd).toEqual({ enabled: true, script: true, banner: false });

  // A CloudPanel upgrade empties the directory and puts its banner back.
  rmSync(b.motdScript);
  chmodSync(b.motdBanner, 0o775);
  expect((await act(b, ["state"])).motd).toEqual({ enabled: true, script: false, banner: true });
  expect(systemTweaksMotd(b.options)).toBe("server info at SSH login put back");
  expect(systemTweaksMotd(b.options)).toBeNull();

  const off = await act(b, ["set-motd"], { enabled: false });
  expect(off.motd).toEqual({ enabled: false, script: false, banner: true });
  expect(mode(b.motdBanner)).toBe(0o775);
  expect(systemTweaksMotd(b.options)).toBeNull();
  expect(existsSync(b.motdScript)).toBe(false);

  await act(b, ["set-motd"], { enabled: true });
  withdrawSystemTweaks(b.options);
  expect(existsSync(b.motdScript)).toBe(false);
  expect(mode(b.motdBanner)).toBe(0o775);
  restoreSystemTweaks(b.options);
  expect((await act(b, ["state"])).motd).toEqual({ enabled: true, script: true, banner: false });
});

test("a server-info script that cannot be written leaves CloudPanel's banner on", () => {
  const b = box();
  // A directory in the script's place makes the write fail.
  mkdirSync(join(b.motdScript, "x"), { recursive: true });
  expect(() => applyMotd(true, b.options.motd)).toThrow();
  expect(statSync(b.motdBanner).mode & 0o777).toBe(0o775);
  expect(existsSync(b.options.motd!.paths!.marker!)).toBe(false);
});

test("switching server info off leaves a banner the operator turned off alone", () => {
  const b = box();
  chmodSync(b.motdBanner, 0o644);
  expect(applyMotd(true, b.options.motd)).toBe(true);
  expect(applyMotd(false, b.options.motd)).toBe(true);
  expect(existsSync(b.motdScript)).toBe(false);
  expect(lstatSync(b.motdBanner).mode & 0o777).toBe(0o644);
});

test("the server info script is valid sh", () => {
  expect(runCommand("sh", ["-n", "-c", MOTD_SCRIPT]).ok).toBe(true);
});

test("the page shows the login message as server info, waiting for repair, or CloudPanel's banner", () => {
  const html = (motd: SystemTweaksState["motd"]) => dashboardView({
    updates: updatesStatus({ run: () => ({ ok: false, stdout: "", stderr: "" }) }), settings: { ...DEFAULT_UPDATE_SETTINGS },
    uploadProgress: { guard: true, fpms: [] }, realIp: { blockForged: true, trustsAnyAddress: false, problem: "" },
    accountMail: NO_ACCOUNT_MAIL, phpMyAdmin: { enabled: true, active: true, problem: "" }, vhostGuard: { enabled: true, active: true, stored: [], homeLogs: [], ownLogrotate: [] }, phpPools: { enabled: true, active: true, problem: "" }, fileManagerGuard: { enabled: true, active: true }, panelCert: { kind: "generated" as const, replace: true }, backupCompression: { enabled: false, level: 3, threads: 1, active: false, supported: true, installed: true, problem: "" }, telemetry: { enabled: true, agent: true, blocked: true, problem: "" }, motd, clpctlGuard: { error: "" }, panelPhp: { error: "" }, loginJails: { error: "" }, database: { error: "" },
  });
  expect(rowOf(html({ enabled: true, script: true, banner: false }), "serverInfoMotd")).not.toContain("st-status");
  expect(rowOf(html({ enabled: true, script: true, banner: true }), "serverInfoMotd")).toContain(RUN_REPAIR);
  expect(rowOf(html({ enabled: false, script: false, banner: true }), "serverInfoMotd")).not.toContain("st-status");
  expect(html({ enabled: false, script: false, banner: false })).toContain("chmod 775 /etc/update-motd.d/10-cloudpanel");
});

test("the page shows forged IPs as blocked, or as trusted and needing repair", async () => {
  const b = box();
  const state = await act(b, ["state"]);
  expect(rowOf(dashboardView(state), "blockForgedRealIp")).toContain(`Not applied</span> <span>${RUN_REPAIR}`);
  restoreSystemTweaks(b.options);
  const blocked = await act(b, ["state"]);
  expect(rowOf(dashboardView(blocked), "blockForgedRealIp")).not.toContain("st-status");
  const off = (trustsAnyAddress: boolean) => rowOf(dashboardView({ ...blocked, realIp: { blockForged: false, trustsAnyAddress, problem: "" } }), "blockForgedRealIp");
  expect(off(true)).not.toContain("st-status");
  expect(off(false)).toContain("Nginx already refuses forged visitor IPs without this");
});

// --- upload progress ----------------------------------------------------------

test("ini values are read the way PHP reads them", () => {
  expect(iniSetting("session.upload_progress.enabled = Off ; mitigated\n")).toBe("Off");
  expect(iniSetting('session.upload_progress.enabled="1"\n')).toBe("1");
  expect(iniSetting("[PATH=/var/www]\nsession.upload_progress.enabled = On\n")).toBeUndefined();
  expect(iniSetting("[PHP]\nsession.upload_progress.enabled = 0\n[Session]\nsession.upload_progress.enabled = yes\n")).toBe("yes");
  expect(["On", "1", "yes", "TRUE", "2"].map(iniBoolean)).toEqual([true, true, true, true, true]);
  expect(["Off", "0", "", "none", "false"].map(iniBoolean)).toEqual([false, false, false, false, false]);
});

test("each FPM's effective state says who set it, the panel's own FPM included", () => {
  const b = box();
  const conf = (version: string) => join(b.phpRoot, version, "fpm", "conf.d");
  writeFileSync(join(conf("8.1"), "99-clp-addons-upload-progress.ini"), "session.upload_progress.enabled = Off\n");
  writeFileSync(join(conf("8.1"), "30-custom.ini"), "session.upload_progress.enabled = Off\n");
  writeFileSync(join(conf("8.3"), "30-custom.ini"), "session.upload_progress.enabled = Off\n");
  // Sorted after the guard, so it wins.
  writeFileSync(join(conf("8.3"), "99-zz-local.ini"), "session.upload_progress.enabled = On\n");
  writeFileSync(join(b.phpRoot, "8.3", "fpm", "pool.d", "site.conf"), "[site]\nphp_admin_flag[session.upload_progress.enabled] = on\n");
  const rows = uploadProgressStatus(b.options.uploadProgress);
  expect(rows.map((row) => [row.label, row.enabled, row.setBy])).toEqual([
    ["PHP 8.1", false, "clp-addons"],
    ["PHP 8.3", true, "config"],
    ["CloudPanel (PHP 8.3)", true, "config"],
  ]);
  expect(rows[0]!.offWithoutGuard).toBe(true);
  expect(rows[1]!.source).toEndWith("99-zz-local.ini");
  expect(rows[1]!.poolsOn).toEqual(["site"]);
  expect(rows[2]!.poolsOn).toEqual([]);
});

test("with nothing set anywhere PHP's default leaves it on", () => {
  const b = box();
  expect(uploadProgressStatus(b.options.uploadProgress)[0]).toMatchObject({ enabled: true, setBy: "default", offWithoutGuard: false });
});

test("phpDefaultUploadProgress detects the CVE-2026-115560 built-in default flip and fails safe to On", () => {
  // Patched releases where PHP flipped the built-in default to Off.
  for (const version of [
    "8.2.36-1+clp-bookworm",
    "1:8.2.36-1+0~20261119.88+debian12~1.gbp123456",
    "8.2.37~rc1-1+clp-bookworm",
    "8.3.37-1+clp-bookworm",
    "8.4.28-1+clp-bookworm",
    "8.5.13-1+clp-bookworm",
    "8.6.0-1+clp-bookworm",
    "8.6.0-1~deb12u1",
    "8.6.1~rc1-1+clp-bookworm",
    "8.7.0~alpha1-1+clp-bookworm",
    "9.0.0-1+clp-bookworm",
  ]) {
    expect(phpDefaultUploadProgress(version)).toBe(false);
  }
  // Older/EOL, unpatched, pre-release before the flip, or missing/unparseable: fail safe to On.
  for (const version of [
    undefined,
    "",
    "not-a-version",
    "8.2",
    "7.4.33-1+clp-bookworm",
    "8.0.30-1+clp-bookworm",
    "8.1.34-2+clp-bookworm",
    "8.2.35-1+clp-bookworm",
    "8.2.36~rc1-1+clp-bookworm",
    "1:8.2.36~rc1-1+0~20261119",
    "8.3.36-1+clp-bookworm",
    "8.3.37~rc1-1+clp-bookworm",
    "8.4.27-1+clp-bookworm",
    "8.4.28~rc1-1+clp-bookworm",
    "8.5.12-1+clp-bookworm",
    "8.5.13~rc1-1+clp-bookworm",
    "8.6.0~rc7-1+clp-bookworm",
  ]) {
    expect(phpDefaultUploadProgress(version)).toBe(true);
  }
});

test("patched PHP versions default to Off with guard opted out and render cleanly", async () => {
  const b = box();
  const sbin = b.options.uploadProgress!.paths!.fpmBinDir!;
  for (const version of ["8.2", "8.4", "8.5", "8.6"]) {
    mkdirSync(join(b.phpRoot, version, "fpm", "conf.d"), { recursive: true });
    mkdirSync(join(b.phpRoot, version, "fpm", "pool.d"), { recursive: true });
    writeFileSync(join(b.phpRoot, version, "fpm", "php.ini"), "[Session]\n;session.upload_progress.enabled = On\n");
    writeFileSync(join(sbin, `php-fpm${version}`), "");
  }
  const dpkgCalls: string[][] = [];
  const pkgLines = [
    "php8.1-fpm\tinstall ok installed\t8.1.34-2+clp-bookworm",
    "php8.2-fpm\tinstall ok installed\t1:8.2.36-1+0~20261119.1+debian12~1.gbp000",
    "php8.3-fpm\tinstall ok installed\t8.3.37-1+clp-bookworm",
    "php8.4-fpm\tinstall ok installed\t8.4.28-1+clp-bookworm",
    "php8.5-fpm\tinstall ok installed\t8.5.13-1+clp-bookworm",
    "php8.6-fpm\tinstall ok installed\t8.6.0-1+clp-bookworm",
  ].join("\n") + "\n";
  const baseRun = b.options.uploadProgress!.run!;
  b.options.uploadProgress = {
    ...b.options.uploadProgress,
    run: (command, args) => {
      if (command === "dpkg-query") {
        dpkgCalls.push(args);
        return { ok: true, stdout: pkgLines, stderr: "" };
      }
      return baseRun(command, args);
    },
  };

  // Guard off: patched 8.2/8.3/8.4/8.5/8.6 and panel (8.3) are Off by PHP's default; EOL 8.1 stays On.
  const rows = uploadProgressStatus(b.options.uploadProgress);
  expect(dpkgCalls).toHaveLength(1);
  expect(dpkgCalls[0]).toEqual([
    "-W", "-f=${Package}\t${Status}\t${Version}\n",
    "php8.1-fpm", "php8.2-fpm", "php8.3-fpm", "php8.4-fpm", "php8.5-fpm", "php8.6-fpm",
  ]);
  expect(rows.map((row) => [row.label, row.enabled, row.setBy, row.offWithoutGuard])).toEqual([
    ["PHP 8.1", true, "default", false],
    ["PHP 8.2", false, "default", true],
    ["PHP 8.3", false, "default", true],
    ["PHP 8.4", false, "default", true],
    ["PHP 8.5", false, "default", true],
    ["PHP 8.6", false, "default", true],
    ["CloudPanel (PHP 8.3)", false, "default", true],
  ]);

  // Dashboard renders "PHP's default." with an Off badge (never "Set by your config in .") and mentions both CVEs.
  const rowHtml = (name: string, detail: string, stateBadge: string) =>
    `<tr><td><span class="st-name">${Bun.escapeHTML(name)}</span><span class="hint st-detail">${Bun.escapeHTML(detail)}</span></td>\n            <td class="st-state">${stateBadge}</td></tr>`;
  const state = await act(b, ["set-upload-guard"], { enabled: false });
  const html = dashboardView(state);
  expect(html).toContain("CVE-2026-109619");
  expect(html).toContain("CVE-2026-115560");
  expect(html).not.toContain("Set by your config in .");
  expect(html).toContain(rowHtml("PHP 8.4", "PHP's default.", '<span class="badge tone-ok">Off</span>'));
  expect(html).toContain(rowHtml("PHP 8.1", "PHP's default.", '<span class="badge tone-bad">On</span>'));

  // Guard on: patched version without operator config does NOT falsely say "and your own config".
  const guardedState = await act(b, ["set-upload-guard"], { enabled: true });
  const guardedHtml = dashboardView(guardedState);
  const php84 = guardedState.uploadProgress.fpms.find((row) => row.label === "PHP 8.4")!;
  expect(php84).toMatchObject({ enabled: false, setBy: "clp-addons", offWithoutGuard: true, offWithoutGuardBy: "default" });
  expect(guardedHtml).toContain(rowHtml("PHP 8.4", "Set by clp-addons (also PHP's default).", '<span class="badge tone-ok">Off</span>'));
  expect(guardedHtml).not.toContain('<span class="st-name">PHP 8.4</span><span class="hint st-detail">Set by clp-addons and your own config.');

  // Operator config explicitly turning it Off on a patched version still says "and your own config".
  writeFileSync(join(b.phpRoot, "8.4", "fpm", "conf.d", "30-custom.ini"), "session.upload_progress.enabled = Off\n");
  // Operator php.ini explicitly turning it On before the guard: without guard it would be On, so guard says only "Set by clp-addons.".
  writeFileSync(join(b.phpRoot, "8.5", "fpm", "php.ini"), "[Session]\nsession.upload_progress.enabled = On\n");
  const mixedHtml = dashboardView(await act(b, ["state"]));
  expect(mixedHtml).toContain(rowHtml("PHP 8.4", "Set by clp-addons and your own config.", '<span class="badge tone-ok">Off</span>'));
  expect(mixedHtml).toContain(rowHtml("PHP 8.5", "Set by clp-addons.", '<span class="badge tone-ok">Off</span>'));
});

test("patched PHP still reports On when operator ini or pool explicitly enables upload progress", async () => {
  const b = box();
  const sbin = b.options.uploadProgress!.paths!.fpmBinDir!;
  mkdirSync(join(b.phpRoot, "8.6", "fpm", "conf.d"), { recursive: true });
  mkdirSync(join(b.phpRoot, "8.6", "fpm", "pool.d"), { recursive: true });
  writeFileSync(join(b.phpRoot, "8.6", "fpm", "php.ini"), "[Session]\nsession.upload_progress.enabled = On\n");
  writeFileSync(join(sbin, "php-fpm8.6"), "");
  writeFileSync(join(b.phpRoot, "8.3", "fpm", "pool.d", "legacy.conf"), "[legacy]\nphp_admin_flag[session.upload_progress.enabled] = on\n");

  const baseRun = b.options.uploadProgress!.run!;
  b.options.uploadProgress = {
    ...b.options.uploadProgress,
    run: (command, args) => {
      if (command === "dpkg-query") {
        // Non-zero exit (one package missing) with stdout still listing installed packages.
        return {
          ok: false,
          stdout: [
            "php8.3-fpm\tinstall ok installed\t8.3.37-1+clp-bookworm",
            "php8.6-fpm\tinstall ok installed\t8.6.0-1+clp-bookworm",
          ].join("\n") + "\n",
          stderr: "dpkg-query: no packages found matching php8.1-fpm\n",
        };
      }
      return baseRun(command, args);
    },
  };

  const rows = uploadProgressStatus(b.options.uploadProgress);
  // Missing package (8.1) fails safe to On; 8.3 defaults Off with pool override; 8.6 explicitly On in php.ini.
  expect(rows.find((row) => row.label === "PHP 8.1")).toMatchObject({ enabled: true, setBy: "default", offWithoutGuard: false });
  expect(rows.find((row) => row.label === "PHP 8.3")).toMatchObject({ enabled: false, setBy: "default", offWithoutGuard: true, poolsOn: ["legacy"] });
  expect(rows.find((row) => row.label === "PHP 8.6")).toMatchObject({ enabled: true, setBy: "config", offWithoutGuard: false });

  const state = await act(b, ["set-upload-guard"], { enabled: false });
  const html = dashboardView(state);
  expect(html).toContain(
    `<tr><td><span class="st-name">PHP 8.3</span><span class="hint st-detail">${Bun.escapeHTML("PHP's default. On in pool legacy, set in its file under pool.d.")}</span></td>\n            <td class="st-state"><span class="badge tone-warn">Partly</span></td></tr>`,
  );
  expect(html).toContain(
    `<tr><td><span class="st-name">PHP 8.6</span><span class="hint st-detail">Set in ${join(b.phpRoot, "8.6", "fpm", "php.ini")}.</span></td>\n            <td class="st-state"><span class="badge tone-bad">On</span></td></tr>`,
  );
});

test("pre-release, unpatched, removed-config, and dpkg-query failure all fail safe to On", () => {
  const b = box();
  const sbin = b.options.uploadProgress!.paths!.fpmBinDir!;
  for (const version of ["8.2", "8.5", "8.6"]) {
    mkdirSync(join(b.phpRoot, version, "fpm", "conf.d"), { recursive: true });
    mkdirSync(join(b.phpRoot, version, "fpm", "pool.d"), { recursive: true });
    writeFileSync(join(b.phpRoot, version, "fpm", "php.ini"), "");
    writeFileSync(join(sbin, `php-fpm${version}`), "");
  }
  const baseRun = b.options.uploadProgress!.run!;
  b.options.uploadProgress = {
    ...b.options.uploadProgress,
    run: (command, args) => {
      if (command === "dpkg-query") {
        return {
          ok: true,
          stdout: [
            "php8.1-fpm\tinstall ok installed\t8.1.34-2+clp-bookworm",
            "php8.2-fpm\tinstall ok installed\t8.2.35-1+clp-bookworm",
            "php8.3-fpm\tdeinstall ok config-files\t8.3.37-1+clp-bookworm",
            "php8.5-fpm\tinstall ok installed\t8.5.12-1+clp-bookworm",
            "php8.6-fpm\tinstall ok installed\t8.6.0~rc7-1+clp-bookworm",
          ].join("\n") + "\n",
          stderr: "",
        };
      }
      return baseRun(command, args);
    },
  };

  for (const row of uploadProgressStatus(b.options.uploadProgress)) {
    expect(row).toMatchObject({ enabled: true, setBy: "default", offWithoutGuard: false });
  }

  // Complete dpkg-query failure also fails safe to On.
  b.options.uploadProgress = {
    ...b.options.uploadProgress,
    run: (command, args) => command === "dpkg-query" ? { ok: false, stdout: "", stderr: "dpkg-query: error" } : baseRun(command, args),
  };
  for (const row of uploadProgressStatus(b.options.uploadProgress)) {
    expect(row).toMatchObject({ enabled: true, setBy: "default", offWithoutGuard: false });
  }
});

// --- guard continuity ---------------------------------------------------------

function guardFile(b: Box, version: string): string {
  return join(b.phpRoot, version, "fpm", "conf.d", "99-clp-addons-upload-progress.ini");
}

/** What the platform passes the guard: System Tweaks' switch counts while its config exists, as the catalog asks it. */
function platformGuard(b: Box): PhpGuardOptions {
  return { ...b.options.phpGuard, optedOut: existsSync(b.guardConfig) && systemTweaksPhpGuardOff(b.options) };
}

test("an existing installation keeps the guard without System Tweaks", () => {
  const b = box();
  rmSync(b.guardConfig);
  reconcilePhpGuard(true, true, platformGuard(b));
  expect(existsSync(guardFile(b, "8.1"))).toBe(true);
  // A stored opt-out counts for nothing while System Tweaks is not enabled.
  mkdirSync(join(b.settingsFile, ".."), { recursive: true });
  writeFileSync(b.settingsFile, JSON.stringify({ version: 1, uploadProgressGuard: false }), { mode: 0o600 });
  reconcilePhpGuard(true, true, platformGuard(b));
  expect(existsSync(guardFile(b, "8.3"))).toBe(true);
  expect(inspectPhpGuard(platformGuard(b)).optedOut).toBe(false);
});

test("opting out in System Tweaks removes the guard, and repair keeps it removed", async () => {
  const b = box();
  reconcilePhpGuard(true, true, platformGuard(b));
  writeFileSync(join(b.phpRoot, "8.3", "fpm", "conf.d", "30-custom.ini"), "session.upload_progress.enabled = Off\n");
  const state = await act(b, ["set-upload-guard"], { enabled: false });
  expect(state.uploadProgress.guard).toBe(false);
  expect(existsSync(guardFile(b, "8.1"))).toBe(false);
  expect(state.uploadProgress.fpms.map((row) => [row.label, row.enabled, row.setBy])).toEqual([
    ["PHP 8.1", true, "default"],
    ["PHP 8.3", false, "config"],
    ["CloudPanel (PHP 8.3)", false, "config"],
  ]);
  reconcilePhpGuard(true, true, platformGuard(b));
  expect(existsSync(guardFile(b, "8.1"))).toBe(false);
  expect(inspectPhpGuard(platformGuard(b)).optedOut).toBe(true);

  // Without System Tweaks' config the opt-out no longer counts.
  rmSync(b.guardConfig);
  reconcilePhpGuard(true, true, platformGuard(b));
  expect(existsSync(guardFile(b, "8.1"))).toBe(true);

  // Enabling it again honours the stored opt-out.
  writeFileSync(b.guardConfig, "");
  restoreSystemTweaks(b.options);
  expect(existsSync(guardFile(b, "8.1"))).toBe(false);
});

test("a guard change that fails to reload keeps the previous setting", async () => {
  const b = box();
  reconcilePhpGuard(true, true, b.options.phpGuard);
  b.options.phpGuard = { ...b.options.phpGuard, run: () => ({ ok: false, out: "bad config" }) };
  await expect(act(b, ["set-upload-guard"], { enabled: false })).rejects.toThrow("rejected the config");
  expect(existsSync(guardFile(b, "8.1"))).toBe(true);
  expect(JSON.parse(readFileSync(b.settingsFile, "utf8")).uploadProgressGuard).toBe(true);
});

test("actions refuse to run as anyone but root", async () => {
  const b = box();
  await expect(executeSystemTweaksAction(["state"], { ...b.options, processUid: 1000 })).rejects.toThrow("must run as root");
  await expect(act(b, ["state", "--extra"])).rejects.toThrow("unexpected argument");
});


test("failed downloads retain the package URL in expandable details and escape the log", () => {
  const b = box({ log: `2026-10-23 16:11:29,000 INFO Starting unattended upgrades script
2026-10-23 16:12:44,000 ERROR An error occurred: 404 Not Found [IP: 2001:db8::1 443]
2026-10-23 16:12:44,001 ERROR The URI https://packages.example.test/php8.2-bcmath.deb failed to download, aborting <script>
` });
  const updates = updatesStatus(b.options.updates);
  expect(updates.lastRun?.outcome).toBe("failed");
  expect(updates.lastRun?.message).toContain("php8.2-bcmath.deb");
  const html = dashboardView({ updates, settings: { ...DEFAULT_UPDATE_SETTINGS }, uploadProgress: { guard: true, fpms: [] }, realIp: { blockForged: true, trustsAnyAddress: false, problem: "" }, accountMail: NO_ACCOUNT_MAIL, phpMyAdmin: { enabled: true, active: true, problem: "" }, vhostGuard: { enabled: true, active: true, stored: [], homeLogs: [], ownLogrotate: [] }, phpPools: { enabled: true, active: true, problem: "" }, fileManagerGuard: { enabled: true, active: true }, panelCert: { kind: "generated" as const, replace: true }, backupCompression: { enabled: false, level: 3, threads: 1, active: false, supported: true, installed: true, problem: "" }, telemetry: { enabled: true, agent: true, blocked: true, problem: "" }, motd: { enabled: true, script: true, banner: false }, clpctlGuard: { error: "" }, panelPhp: { error: "" }, loginJails: { error: "" }, database: { error: "" } });
  expect(html).toContain(`<span class="badge tone-bad">A package download failed (HTTP 404)</span>, 2026-10-23 16:11:29`);
  expect(html).toContain('<h2 id="last-run-title">Failure details</h2>');
  expect(html).toContain("php8.2-bcmath.deb failed to download, aborting &lt;script&gt;");
  expect(html).not.toContain("<script>");
});

test("the first switch-on copies the box's reboot time, and switching off gives the outside policy back", async () => {
  const b = box();
  const outside = 'Unattended-Upgrade::Automatic-Reboot "true";\nUnattended-Upgrade::Automatic-Reboot-Time "04:15";\n';
  writeFileSync(join(b.aptDir, "50unattended-upgrades"), outside);
  let state = await act(b, ["set-updates"], { enabled: true });
  expect(state.settings).toMatchObject({ reboot: true, rebootTime: "04:15" });
  expect(readFileSync(b.dropIn, "utf8")).toContain('Unattended-Upgrade::Automatic-Reboot-Time "04:15";');
  for (const time of ["00:00", "03:30", "23:59", "now"]) {
    state = await act(b, ["set-updates"], { rebootTime: time });
    expect(state.settings.rebootTime).toBe(time);
    expect(state.updates.rebootTime).toBe(time);
    expect(JSON.parse(readFileSync(b.settingsFile, "utf8")).updates.rebootTime).toBe(time);
    expect(readFileSync(join(b.aptDir, "50unattended-upgrades"), "utf8")).toBe(outside);
  }
  await act(b, ["set-updates"], { rebootTime: "03:30" });
  withdrawSystemTweaks(b.options);
  expect(updatesStatus(b.options.updates).rebootTime).toBe("04:15");
  restoreSystemTweaks(b.options);
  expect(updatesStatus(b.options.updates).rebootTime).toBe("03:30");
  state = await act(b, ["set-updates"], { enabled: false });
  expect(state.updates.rebootTime).toBe("04:15");
  expect(b.commands.some(command => /shutdown|reboot/.test(command))).toBe(false);
});

test("a reboot time this cannot express starts as right after the run, and a later apt file still wins", async () => {
  const b = box();
  writeFileSync(join(b.aptDir, "40operator"), 'Unattended-Upgrade::Automatic-Reboot-Time "+15";\n');
  let state = await act(b, ["set-updates"], { enabled: true, reboot: true });
  expect(state.settings.rebootTime).toBe("now");
  writeFileSync(join(b.aptDir, "90operator"), 'Unattended-Upgrade::Automatic-Reboot-Time "+15";\n');
  state = await act(b, ["set-updates"], { rebootTime: "02:00" });
  expect(state.updates.rebootTime).toBe("+15");
  const html = dashboardView(state);
  expect(html).toContain("Another apt file sets the reboot to 15 minutes after the run, and wins.");
  expect(html).toContain(`<span>${state.updates.timezone}</span>`);
});

test("invalid reboot times cannot change settings or inject apt directives", async () => {
  const b = box();
  await act(b, ["set-updates"], { enabled: true });
  const before = readFileSync(b.dropIn, "utf8");
  const settings = readFileSync(b.settingsFile, "utf8");
  for (const rebootTime of ["", null, "3:30", "24:00", "12:60", "+5", false, 330, '03:30";\nAPT::Periodic::Enable "0']) {
    await expect(act(b, ["set-updates"], { rebootTime })).rejects.toThrow("rebootTime must be");
    expect(readFileSync(b.dropIn, "utf8")).toBe(before);
    expect(readFileSync(b.settingsFile, "utf8")).toBe(settings);
  }
});

test("the reboot-time API validates input and returns replacement HTML from the action reply", async () => {
  const { handle } = await import("../addons/system-tweaks/app");
  const { systemTweaksService } = await import("../addons/system-tweaks/app/service");
  const b = box();
  const state = await act(b, ["set-updates"], { enabled: true, reboot: true, rebootTime: "03:30" });
  const original = systemTweaksService.setUpdates;
  const calls: unknown[] = [];
  systemTweaksService.setUpdates = async (body) => { calls.push(body); return { ok: true, data: state }; };
  const request = (rebootTime: unknown, csrf = true) => new Request("https://panel.example.com/addons/system-tweaks/api/updates", {
    method: "POST",
    headers: { Host: "panel.example.com", Origin: "https://panel.example.com", "Content-Type": "application/json",
      ...(csrf ? { Cookie: `clp_addons_csrf=${"a".repeat(64)}`, "X-CLP-Addons-CSRF": "a".repeat(64) } : {}) },
    body: JSON.stringify({ rebootTime }),
  });
  try {
    expect((await handle(request("03:30", false), "/api/updates")).status).toBe(403);
    expect((await handle(request("24:30"), "/api/updates")).status).toBe(400);
    expect((await handle(request(null), "/api/updates")).status).toBe(400);
    expect(calls).toEqual([]);
    for (const rebootTime of ["03:30", "now"]) {
      const response = await handle(request(rebootTime), "/api/updates");
      expect(response.status).toBe(200);
      expect((await response.json() as { html: string }).html).toBe(dashboardView(state));
    }
    expect(calls).toEqual([{ rebootTime: "03:30" }, { rebootTime: "now" }]);
  } finally { systemTweaksService.setUpdates = original; }
});

test("update schedules map hourly and 6h to always, daily to 1, and reject invalid values", () => {
  expect(UPDATE_SCHEDULES).toEqual(["hourly", "6h", "daily"]);
  for (const schedule of UPDATE_SCHEDULES) expect(validUpdateSchedule(schedule)).toBe(true);
  for (const bad of ["", "weekly", "1h", "12h", null, undefined, 6, true]) expect(validUpdateSchedule(bad)).toBe(false);

  for (const schedule of ["hourly", "6h"] as const) {
    const dropIn = dropInFor({ ...DEFAULT_UPDATE_SETTINGS, enabled: true, schedule }, "Debian");
    expect(dropIn).toContain('APT::Periodic::Update-Package-Lists "always";');
    expect(dropIn).toContain('APT::Periodic::Unattended-Upgrade "always";');
  }
  const daily = dropInFor({ ...DEFAULT_UPDATE_SETTINGS, enabled: true, schedule: "daily" }, "Debian");
  expect(daily).toContain('APT::Periodic::Update-Package-Lists "1";');
  expect(daily).toContain('APT::Periodic::Unattended-Upgrade "1";');
  expect(() => dropInFor({ ...DEFAULT_UPDATE_SETTINGS, enabled: true, schedule: "weekly" as never }, "Debian")).toThrow(SCHEDULE_ERROR);
});

test("enabling automatic updates defaults to hourly, switches cleanly between hourly, 6h and daily, and cleans up on disable", async () => {
  const b = box();
  const header = "# Managed by clp-addons System Tweaks. Switching automatic updates off there removes this file.";
  const dailyDir = dirname(b.dailyTimerDropIn);
  const upgradeDir = dirname(b.upgradeTimerDropIn);

  let state = await act(b, ["set-updates"], { enabled: true });
  expect(state.settings.schedule).toBe("hourly");
  expect(readFileSync(b.dropIn, "utf8")).toContain('APT::Periodic::Update-Package-Lists "always";');
  expect(readFileSync(b.dropIn, "utf8")).toContain('APT::Periodic::Unattended-Upgrade "always";');
  expect(readFileSync(b.dailyTimerDropIn, "utf8")).toBe(
    `${header}\n[Timer]\nOnCalendar=\nOnCalendar=hourly\nRandomizedDelaySec=15m\n`,
  );
  expect(readFileSync(b.upgradeTimerDropIn, "utf8")).toBe(
    `${header}\n[Timer]\nOnCalendar=\nOnCalendar=*:20\nRandomizedDelaySec=15m\n`,
  );
  expect(b.commands).toContain("systemctl daemon-reload");

  // Re-applying the same schedule is a no-op for timer drop-ins and does not run daemon-reload.
  b.commands.length = 0;
  await act(b, ["set-updates"], { schedule: "hourly" });
  expect(b.commands).not.toContain("systemctl daemon-reload");

  // Switching to 6h updates both timer drop-ins and keeps APT::Periodic at "always".
  b.commands.length = 0;
  state = await act(b, ["set-updates"], { schedule: "6h" });
  expect(state.settings.schedule).toBe("6h");
  expect(readFileSync(b.dropIn, "utf8")).toContain('APT::Periodic::Unattended-Upgrade "always";');
  expect(readFileSync(b.dailyTimerDropIn, "utf8")).toBe(
    `${header}\n[Timer]\nOnCalendar=\nOnCalendar=0/6:00\nRandomizedDelaySec=15m\n`,
  );
  expect(readFileSync(b.upgradeTimerDropIn, "utf8")).toBe(
    `${header}\n[Timer]\nOnCalendar=\nOnCalendar=0/6:20\nRandomizedDelaySec=15m\n`,
  );
  expect(b.commands).toContain("systemctl daemon-reload");

  // Switching to daily restores APT::Periodic to "1" and removes both timer drop-ins and empty .d dirs.
  b.commands.length = 0;
  state = await act(b, ["set-updates"], { schedule: "daily" });
  expect(state.settings.schedule).toBe("daily");
  expect(readFileSync(b.dropIn, "utf8")).toContain('APT::Periodic::Update-Package-Lists "1";');
  expect(readFileSync(b.dropIn, "utf8")).toContain('APT::Periodic::Unattended-Upgrade "1";');
  expect(existsSync(b.dailyTimerDropIn)).toBe(false);
  expect(existsSync(b.upgradeTimerDropIn)).toBe(false);
  expect(existsSync(dailyDir)).toBe(false);
  expect(existsSync(upgradeDir)).toBe(false);
  expect(b.commands).toContain("systemctl daemon-reload");

  // Switching back to hourly writes them again; another operator file in a .d dir keeps that dir on disable.
  await act(b, ["set-updates"], { schedule: "hourly" });
  const operatorDropIn = join(dailyDir, "99operator.conf");
  writeFileSync(operatorDropIn, "[Timer]\nAccuracySec=5m\n");
  b.commands.length = 0;
  await act(b, ["set-updates"], { enabled: false });
  expect(existsSync(b.dropIn)).toBe(false);
  expect(existsSync(b.dailyTimerDropIn)).toBe(false);
  expect(existsSync(b.upgradeTimerDropIn)).toBe(false);
  expect(existsSync(operatorDropIn)).toBe(true);
  expect(existsSync(upgradeDir)).toBe(false);
  expect(b.commands).toContain("systemctl daemon-reload");
});

test("missing schedule in stored settings defaults to hourly, and withdraw/restore manage timer drop-ins", async () => {
  const b = box();
  mkdirSync(dirname(b.settingsFile), { recursive: true });
  writeFileSync(b.settingsFile, JSON.stringify({
    version: 1,
    updates: { enabled: true, nginx: true, database: false, panel: false, reboot: false, rebootTime: "now" },
  }), { mode: 0o600 });
  expect((await act(b, ["state"])).settings.schedule).toBe("hourly");

  await act(b, ["set-updates"], { enabled: true, schedule: "6h" });
  b.commands.length = 0;
  withdrawSystemTweaks(b.options);
  expect(existsSync(b.dropIn)).toBe(false);
  expect(existsSync(b.dailyTimerDropIn)).toBe(false);
  expect(existsSync(b.upgradeTimerDropIn)).toBe(false);
  expect(b.commands).toContain("systemctl daemon-reload");

  b.commands.length = 0;
  restoreSystemTweaks(b.options);
  expect(readFileSync(b.dailyTimerDropIn, "utf8")).toContain("OnCalendar=0/6:00");
  expect(readFileSync(b.upgradeTimerDropIn, "utf8")).toContain("OnCalendar=0/6:20");
  expect(b.commands).toContain("systemctl daemon-reload");
});

test("apt-config, daemon-reload, or timer enable failures roll back apt and timer drop-ins", async () => {
  // apt-config dump failure on enable removes all newly written drop-ins and does not save settings.
  const onAptFail = box();
  onAptFail.updatesFail.aptConfig = true;
  await expect(act(onAptFail, ["set-updates"], { enabled: true })).rejects.toThrow("apt rejected the configuration");
  expect(existsSync(onAptFail.dropIn)).toBe(false);
  expect(existsSync(onAptFail.dailyTimerDropIn)).toBe(false);
  expect(existsSync(onAptFail.upgradeTimerDropIn)).toBe(false);
  expect(existsSync(onAptFail.settingsFile)).toBe(false);

  // daemon-reload failure on enable removes apt and timer drop-ins without saving settings.
  const onReloadEnable = box();
  onReloadEnable.updatesFail.daemonReload = true;
  await expect(act(onReloadEnable, ["set-updates"], { enabled: true })).rejects.toThrow("systemctl daemon-reload failed");
  expect(existsSync(onReloadEnable.dropIn)).toBe(false);
  expect(existsSync(onReloadEnable.dailyTimerDropIn)).toBe(false);
  expect(existsSync(onReloadEnable.upgradeTimerDropIn)).toBe(false);
  expect(existsSync(onReloadEnable.settingsFile)).toBe(false);

  // daemon-reload failure when switching from hourly to daily puts the hourly apt and timer drop-ins back.
  const onSwitch = box();
  await act(onSwitch, ["set-updates"], { enabled: true, schedule: "hourly" });
  const prevApt = readFileSync(onSwitch.dropIn, "utf8");
  const prevDaily = readFileSync(onSwitch.dailyTimerDropIn, "utf8");
  const prevUpgrade = readFileSync(onSwitch.upgradeTimerDropIn, "utf8");
  onSwitch.updatesFail.daemonReload = true;
  await expect(act(onSwitch, ["set-updates"], { schedule: "daily" })).rejects.toThrow("systemctl daemon-reload failed");
  expect(readFileSync(onSwitch.dropIn, "utf8")).toBe(prevApt);
  expect(readFileSync(onSwitch.dailyTimerDropIn, "utf8")).toBe(prevDaily);
  expect(readFileSync(onSwitch.upgradeTimerDropIn, "utf8")).toBe(prevUpgrade);
  expect((await act(onSwitch, ["state"])).settings.schedule).toBe("hourly");

  // daemon-reload failure on disable restores apt and timer drop-ins.
  await expect(act(onSwitch, ["set-updates"], { enabled: false })).rejects.toThrow("systemctl daemon-reload failed");
  expect(readFileSync(onSwitch.dropIn, "utf8")).toBe(prevApt);
  expect(readFileSync(onSwitch.dailyTimerDropIn, "utf8")).toBe(prevDaily);
  expect(readFileSync(onSwitch.upgradeTimerDropIn, "utf8")).toBe(prevUpgrade);
  expect((await act(onSwitch, ["state"])).settings.enabled).toBe(true);

  // systemctl enable failure rolls back apt drop-in, timer drop-ins, daemon-reload, and earlier enabled timers.
  const onEnableFail = box({
    timers: { "apt-daily.timer": "disabled", "apt-daily-upgrade.timer": "disabled" },
    failEnable: ["apt-daily-upgrade.timer"],
  });
  await expect(act(onEnableFail, ["set-updates"], { enabled: true })).rejects.toThrow("apt-daily-upgrade.timer could not be enabled");
  expect(existsSync(onEnableFail.dropIn)).toBe(false);
  expect(existsSync(onEnableFail.dailyTimerDropIn)).toBe(false);
  expect(existsSync(onEnableFail.upgradeTimerDropIn)).toBe(false);
  expect(onEnableFail.timers.get("apt-daily.timer")).toBe("disabled");
  expect(onEnableFail.commands.filter((cmd) => cmd === "systemctl daemon-reload")).toHaveLength(2);
});

test("repair restores missing or drifted timer drop-ins and removes stale ones on daily", async () => {
  const b = box();
  restoreSystemTweaks(b.options);
  await act(b, ["set-updates"], { enabled: true, schedule: "6h" });

  // No drift: upkeep leaves updates alone.
  b.commands.length = 0;
  expect(systemTweaksUpkeep(b.options)).toBeNull();
  expect(b.commands).not.toContain("systemctl daemon-reload");

  // Missing timer drop-in is restored by upkeep.
  rmSync(b.upgradeTimerDropIn);
  b.commands.length = 0;
  expect(systemTweaksUpkeep(b.options)).toBe("automatic updates config restored");
  expect(readFileSync(b.upgradeTimerDropIn, "utf8")).toContain("OnCalendar=0/6:20");
  expect(b.commands).toContain("systemctl daemon-reload");

  // Drifted timer drop-in is rewritten by upkeep.
  writeFileSync(b.dailyTimerDropIn, "[Timer]\nOnCalendar=daily\n");
  b.commands.length = 0;
  expect(systemTweaksUpkeep(b.options)).toBe("automatic updates config restored");
  expect(readFileSync(b.dailyTimerDropIn, "utf8")).toContain("OnCalendar=0/6:00");
  expect(b.commands).toContain("systemctl daemon-reload");

  // On daily, a stale timer drop-in is removed by upkeep.
  await act(b, ["set-updates"], { schedule: "daily" });
  mkdirSync(dirname(b.dailyTimerDropIn), { recursive: true });
  writeFileSync(b.dailyTimerDropIn, "[Timer]\nOnCalendar=hourly\n");
  b.commands.length = 0;
  expect(systemTweaksUpkeep(b.options)).toBe("automatic updates config restored");
  expect(existsSync(b.dailyTimerDropIn)).toBe(false);
  expect(b.commands).toContain("systemctl daemon-reload");
});

test("invalid update schedules are rejected by the action and /api/updates without changing files", async () => {
  const b = box();
  await act(b, ["set-updates"], { enabled: true });
  const beforeApt = readFileSync(b.dropIn, "utf8");
  const beforeDaily = readFileSync(b.dailyTimerDropIn, "utf8");
  const beforeSettings = readFileSync(b.settingsFile, "utf8");
  for (const schedule of ["", null, "weekly", "2h", false, 60]) {
    await expect(act(b, ["set-updates"], { schedule })).rejects.toThrow(SCHEDULE_ERROR);
    expect(readFileSync(b.dropIn, "utf8")).toBe(beforeApt);
    expect(readFileSync(b.dailyTimerDropIn, "utf8")).toBe(beforeDaily);
    expect(readFileSync(b.settingsFile, "utf8")).toBe(beforeSettings);
  }

  const { handle } = await import("../addons/system-tweaks/app");
  const { systemTweaksService } = await import("../addons/system-tweaks/app/service");
  const state = await act(b, ["state"]);
  const original = systemTweaksService.setUpdates;
  const calls: unknown[] = [];
  systemTweaksService.setUpdates = async (body) => { calls.push(body); return { ok: true, data: state }; };
  const request = (schedule: unknown) => new Request("https://panel.example.com/addons/system-tweaks/api/updates", {
    method: "POST",
    headers: {
      Host: "panel.example.com", Origin: "https://panel.example.com", "Content-Type": "application/json",
      Cookie: `clp_addons_csrf=${"a".repeat(64)}`, "X-CLP-Addons-CSRF": "a".repeat(64),
    },
    body: JSON.stringify({ schedule }),
  });
  try {
    for (const bad of ["weekly", "", null, 6]) {
      const response = await handle(request(bad), "/api/updates");
      expect(response.status).toBe(400);
      expect((await response.json() as { error: string }).error).toBe(SCHEDULE_ERROR);
    }
    expect(calls).toEqual([]);
    for (const schedule of UPDATE_SCHEDULES) {
      const response = await handle(request(schedule), "/api/updates");
      expect(response.status).toBe(200);
    }
    expect(calls).toEqual([{ schedule: "hourly" }, { schedule: "6h" }, { schedule: "daily" }]);
  } finally { systemTweaksService.setUpdates = original; }
});

test("the page renders the update schedule control, and setUpdateSchedule posts and reverts on error", async () => {
  const b = box();
  const offHtml = dashboardView(await act(b, ["state"]));
  expect(offHtml).toContain("The system's security updates and every CloudPanel PHP version.");
  expect(offHtml).not.toContain('id="update-schedule"');

  const expected: Record<"hourly" | "6h" | "daily", string> = {
    hourly: '<option value="hourly" selected>Every hour</option>',
    "6h": '<option value="6h" selected>Every 6 hours</option>',
    daily: '<option value="daily" selected>Once a day</option>',
  };
  for (const schedule of UPDATE_SCHEDULES) {
    const state = await act(b, ["set-updates"], { enabled: true, schedule });
    const html = dashboardView(state);
    expect(html).toContain(`<select id="update-schedule" aria-label="Update schedule" data-current="${schedule}" onchange="setUpdateSchedule(this)">`);
    expect(html).toContain(expected[schedule]);
  }

  const { client, control, events, replies } = systemTweaksClient();
  const select = { ...control("Update schedule"), type: "select-one", value: "6h", dataset: { current: "hourly" } };
  const okRun = client.setUpdateSchedule(select);
  await Bun.sleep(0);
  expect(events).toEqual(["busy", "working: Saving update schedule\u2026", 'POST /api/updates {"schedule":"6h"}']);
  replies[0]!.answer({ ok: true, html: "<p>6h</p>" });
  await okRun;
  expect(events.slice(3)).toEqual(["idle", "repaint: <p>6h</p>", "read out: Saved."]);

  const errSelect = { ...control("Update schedule"), type: "select-one", value: "daily", dataset: { current: "6h" } };
  const errRun = client.setUpdateSchedule(errSelect);
  await Bun.sleep(0);
  replies[1]!.fail(new Error("daemon-reload failed"));
  await errRun;
  expect(errSelect.value).toBe("6h");
  expect(events.at(-1)).toBe("error: daemon-reload failed");
});



test("System Tweaks exposes panel PHP state and validates its change action", async () => {
  const b = box();
  const state = await act(b, ["state"]);
  expect(state.panelPhp).toMatchObject({ wanted: "", stock: null, choices: [] });
  await expect(act(b, ["set-panel-php"], { php: 8.4 })).rejects.toThrow("php must be a version");
  await expect(act(b, ["set-panel-php"], { php: "8.4" })).rejects.toThrow("is not the CloudPanel PHP-FPM unit");
  expect(dashboardView(state)).toContain('<h3>Panel <span class="tip">PHP<button');
});

test("systemTweaksMaintenance still reconciles panel PHP when upkeep fails", async () => {
  const b = box();
  writeFileSync(b.nginxConf, CLOUDPANEL_NGINX_CONF);
  b.nginx.fail = true;
  writeFileSync(b.options.panelPhp!.paths!.stateFile!, JSON.stringify({ version: 1, php: "8.4" }), { mode: 0o600 });
  let phpCalled = false;
  b.options.panelPhp = {
    ...b.options.panelPhp,
    run: () => {
      phpCalled = true;
      return { ok: false, stdout: "", stderr: "no panel unit in this fixture" };
    },
  };
  await expect(systemTweaksMaintenance(b.options)).rejects.toThrow(
    "forged visitor IPs: Nginx validation failed: emerg; panel PHP: clp-php-fpm.service is not the CloudPanel PHP-FPM unit this addon knows",
  );
  expect(phpCalled).toBe(true);
});



test("systemTweaksMaintenance reports a /tmp cleanup that cannot read CloudPanel's sites, and still runs the rest", async () => {
  const b = box();
  writeFileSync(b.nginxConf, CLOUDPANEL_NGINX_CONF);
  b.nginx.fail = true;
  b.options.tmpCleanup = { ...b.options.tmpCleanup, panelDb: join(b.aptDir, "missing", "db.sq3") };
  await expect(systemTweaksMaintenance(b.options)).rejects.toThrow(/^\/tmp cleanup: .+; forged visitor IPs: Nginx validation failed: emerg/);
});

test("the page shows update options only once updates are on, and says what silently goes uncovered", () => {
  const updates: UpdatesStatus = {
    installed: true, version: "2.9.1", distro: { id: "Debian", codename: "bookworm" }, managed: false, enabled: true,
    outsideSource: "20auto-upgrades", overriddenBy: "", listsUpdated: true, reboot: false, rebootTime: "", rebootWithUsers: true, timezone: "UTC",
    timer: { state: "enabled", next: "" },
    coverage: [
      { name: "CloudPanel PHP", detail: "8.3", covered: "none" }, { name: "Debian bookworm-security", detail: "main", covered: "all" },
      { name: "Debian bookworm", detail: "main, contrib", covered: "some" },
    ],
    lastRun: null, rebootRequired: { since: "2026-10-01T00:00:00Z", packages: ["linux-image-6.1.0-53-amd64"] },
  };
  const state = {
    updates, settings: { ...DEFAULT_UPDATE_SETTINGS },
    uploadProgress: { guard: true, fpms: [{
      label: "PHP 8.2", version: "8.2", enabled: false, setBy: "clp-addons" as const,
      source: "/etc/php/8.2/fpm/conf.d/99-clp-addons-upload-progress.ini", offWithoutGuard: false, poolsOn: ["legacy.example.com"],
    }] }, realIp: { blockForged: true, trustsAnyAddress: false, problem: "" }, accountMail: NO_ACCOUNT_MAIL, phpMyAdmin: { enabled: true, active: true, problem: "" }, vhostGuard: { enabled: true, active: true, stored: [], homeLogs: [], ownLogrotate: [] }, phpPools: { enabled: true, active: true, problem: "" }, fileManagerGuard: { enabled: true, active: true }, panelCert: { kind: "generated" as const, replace: true }, backupCompression: { enabled: false, level: 3, threads: 1, active: false, supported: true, installed: true, problem: "" }, telemetry: { enabled: true, agent: true, blocked: true, problem: "" }, motd: { enabled: true, script: true, banner: false }, clpctlGuard: { error: "" }, panelPhp: { error: "" }, loginJails: { error: "" }, database: { error: "" },
  };
  const now = Date.parse("2026-10-25T00:00:00Z");
  const outside = dashboardView(state, now);
  expect(outside).not.toContain('data-setting="nginx"');
  expect(outside).toContain("Switch this on to include CloudPanel's PHP.");
  expect(outside).not.toContain("skip CloudPanel's PHP");
  // Partly covered is not covered, and a pool that turns upload progress back on is not Off.
  expect(outside).toContain("1 of 3 covered, 1 partly");
  expect(outside).toContain('<span class="badge tone-warn">Partly</span>');
  expect(rowOf(outside, "uploadProgressGuard")).toContain(`onclick="openDialog('tweak-uploadProgressGuard-details')">1 PHP pool turns it on again</button>`);
  expect(outside).toContain("Remove that setting from the pool named here, unless a site needs it.");
  expect(outside).toContain("<strong>The server still runs the old kernel</strong>");
  // Reboot when required is only on the page once updates are.
  expect(outside).toContain("switch on Install updates automatically, then Reboot when required.");
  expect(dashboardView(state, Date.parse("2026-10-03T00:00:00Z"))).not.toContain("still runs the old kernel");

  const managed = dashboardView({
    ...state,
    settings: { ...DEFAULT_UPDATE_SETTINGS, enabled: true, reboot: true },
    updates: { ...updates, managed: true, reboot: true, coverage: updates.coverage.map((row) => ({ ...row, covered: "all" as const })) },
  }, now);
  expect(managed).toContain('data-setting="nginx"');
  expect(managed).toContain('<option value="now" selected>Right after the update run</option>');
  expect(managed).not.toContain("skip CloudPanel's PHP");
  expect(managed).not.toContain("still runs the old kernel");
  expect(outside).not.toContain("The next update run");
  expect(managed).toContain("The next update run restarts the server.");

  // A required reboot says when the box restarts by itself.
  const rebootAt = (rebootTime: string, next = "Sat 2026-10-24 06:32:16 UTC", reboot = true) => dashboardView({
    ...state,
    settings: { ...DEFAULT_UPDATE_SETTINGS, enabled: true, reboot },
    updates: { ...updates, managed: true, reboot: true, rebootTime, timezone: "Europe/Berlin", timer: { state: "enabled", next } },
  }, now);
  expect(rebootAt("04:00")).toContain(
    "The next update run plans it for 04:00.");
  expect(rebootAt("04:00")).toContain("<span>Europe/Berlin</span>");
  // Another apt file turned it on, so no timezone stands beside the setting.
  expect(rebootAt("04:00", "", false)).toContain("The next update run plans it for 04:00 Europe/Berlin.");
  expect(rebootAt("04:00")).toContain("Next run 2026-10-24 06:32 UTC");
  expect(rebootAt("+15", "")).toContain("The server restarts 15 minutes after the next update run.");
  expect(rebootAt("04:00")).not.toContain("logged in");
  // apt can be told to skip the reboot while someone is logged in.
  expect(dashboardView({
    ...state,
    settings: { ...DEFAULT_UPDATE_SETTINGS, enabled: true, reboot: true },
    updates: { ...updates, managed: true, reboot: true, rebootTime: "now", rebootWithUsers: false },
  }, now)).toContain("restarts the server. It is skipped while anyone is logged in.");
});

test("set-login-jails stores the jails, and without fail2ban the page offers to install it", async () => {
  const b = box();
  expect(readSettings(b.options.paths as never).loginJails).toEqual({ panel: true, ssh: false });
  await expect(act(b, ["set-login-jails"], {})).rejects.toThrow("no jail was named");
  await expect(act(b, ["set-login-jails"], { ssh: "yes" })).rejects.toThrow("ssh must be true or false");
  const state = await act(b, ["set-login-jails"], { ssh: true });
  expect(state.loginJails).toMatchObject({ panel: true, ssh: true, missing: ["fail2ban", "python3-systemd", "nftables"], running: [] });
  expect(JSON.parse(readFileSync(b.settingsFile, "utf8"))).toMatchObject({ loginJails: { panel: true, ssh: true }, fail2banBefore: null });
  const html = dashboardView(state);
  expect(html).toContain("Install fail2ban");
  expect(html).toContain("These switches need fail2ban, python3-systemd and nftables.");
  expect(html).toContain("Install fail2ban below.");
});

test("the Failed logins card lists bans with an Unblock each, and warns about what sshd accepts", () => {
  const b = box();
  const base = {
    updates: updatesStatus(b.options.updates), settings: { ...DEFAULT_UPDATE_SETTINGS }, uploadProgress: { guard: true, fpms: [] },
    realIp: { blockForged: true, trustsAnyAddress: false, problem: "" }, accountMail: NO_ACCOUNT_MAIL, phpMyAdmin: { enabled: true, active: true, problem: "" }, vhostGuard: { enabled: true, active: true, stored: [], homeLogs: [], ownLogrotate: [] }, phpPools: { enabled: true, active: true, problem: "" }, fileManagerGuard: { enabled: true, active: true }, panelCert: { kind: "generated" as const, replace: true }, backupCompression: { enabled: false, level: 3, threads: 1, active: false, supported: true, installed: true, problem: "" }, telemetry: { enabled: true, agent: true, blocked: true, problem: "" }, motd: { enabled: true, script: true, banner: false }, clpctlGuard: { error: "" }, panelPhp: { error: "" }, database: { error: "" },
  };
  const jails = {
    panel: true, ssh: false, missing: [], service: "active" as const, running: ["clp-addons-panel", "clp-addons-domain"], panelLog: true, problem: "",
    customDomain: null as { name: string; logged: boolean; supported: boolean } | null,
    bans: [{ jail: "clp-addons-panel", ip: "203.0.113.7", until: "2026-11-04 12:18:24" }],
    sshd: { password: true, keyboard: false, rootLogin: "yes" },
  };
  const html = dashboardView({ ...base, loginJails: jails });
  expect(html).toContain(`data-jail="clp-addons-panel" data-ip="203.0.113.7" aria-label="Unblock 203.0.113.7" onclick="unban(this)">Unblock</button>`);
  expect(html).toContain("Panel, until 2026-11-04 12:18:24");
  expect(html).toContain('id="st-bans"');
  expect(html).toContain(`onclick="openDialog('ssh-passwords')">SSH accepts passwords, root&#x27;s too</button>`);
  expect(html).toContain(`<pre>${Bun.escapeHTML("printf '%s\\n' 'PasswordAuthentication no' 'PermitRootLogin prohibit-password' >> /etc/ssh/sshd_config.d/10-keys-only.conf\nsystemctl reload ssh")}</pre>`);
  const keyboard = dashboardView({ ...base, loginJails: { ...jails, sshd: { password: false, keyboard: true, rootLogin: "prohibit-password" } } });
  expect(keyboard).toContain(">SSH accepts passwords</button>");
  expect(keyboard).toContain(Bun.escapeHTML("'KbdInteractiveAuthentication no' >>"));
  expect(rowOf(html, "panel")).not.toContain("st-status");
  expect(rowOf(html, "ssh")).not.toContain("st-status");
  const quiet = dashboardView({ ...base, loginJails: { ...jails, bans: [], sshd: { password: false, keyboard: false, rootLogin: "prohibit-password" } } });
  expect(quiet).toContain("No address is blocked.");
  expect(quiet).not.toContain("SSH accepts");
  expect(dashboardView({ ...base, loginJails: { ...jails, panelLog: null } })).toContain("so failed logins cannot be counted");
  const domain = (customDomain: typeof jails.customDomain) => dashboardView({ ...base, loginJails: { ...jails, customDomain } });
  expect(domain({ name: "cp.example.com", logged: true, supported: true })).toContain("An address blocked through cp.example.com loses every site on this server too.");
  expect(domain({ name: "cp.example.com", logged: false, supported: true })).toContain("<strong>Logins through cp.example.com are not counted yet</strong>");
  expect(domain({ name: "cp.example.com", logged: false, supported: false })).toContain("more than one server block");
  // Which jails run is unknown, so nothing says this one does not.
  expect(dashboardView({ ...base, loginJails: { ...jails, running: [], jailsUnknown: "no answer", customDomain: { name: "cp.example.com", logged: true, supported: true } } })).not.toContain("are not counted yet");
  // The same reason under both rows, each with an expander of its own.
  const both = dashboardView({ ...base, loginJails: { ...jails, running: [], jailsUnknown: "no answer" } }).match(/id="st-why-[^"]*"/g);
  expect([both?.length, new Set(both).size]).toEqual([2, 2]);
  expect(dashboardView({ ...base, loginJails: { ...jails, panelLog: false } })).toContain(`Not running</span> <span>${RUN_REPAIR}`);
  expect(dashboardView({ ...base, loginJails: { ...jails, problem: "refusing /x: it is a symlink" } })).toContain("refusing /x: it is a symlink");
});


test("details a repaint has to keep open carry an id of their own", () => {
  const id = (why: string) => /id="([^"]+)"/.exec(reasonFold(why))![1];
  expect(id("one")).toBe(id("one"));
  expect(id("one")).not.toBe(id("two"));
});

test("while root's lock is on, a protection left on the server is removed after unlocking, not by switching it on", () => {
  const row = (locked: boolean) => lockableRow("set-vhost-guard", { key: "x", title: "x", checked: false, below: statusLine(mismatchLine(false, true)) }, locked);
  expect(row(false)).toContain("To remove it from the server, switch it on and off again.");
  expect(row(true)).not.toContain("server, switch it on");
  expect(row(true)).toContain("clp-addons unlock system-tweaks");
});

test("the upload-progress row counts PHP versions, not pools of one, and repairs its own edited file", () => {
  const fpm = (over: Partial<FpmUploadProgress>): FpmUploadProgress => ({ label: "PHP 8.4", version: "8.4", enabled: false, setBy: "clp-addons", source: "/etc/php/8.4/fpm/conf.d/99-clp-addons.ini", offWithoutGuard: false, poolsOn: [], ...over });
  const row = (fpms: FpmUploadProgress[]) => UPLOAD_GUARD_TWEAK.row!({ uploadProgress: { guard: true, fpms } } as Parameters<NonNullable<typeof UPLOAD_GUARD_TWEAK.row>>[0], false);
  const turnedOn = { enabled: true, setBy: "config" as const, overridden: true as const };
  expect(row([fpm({ version: "8.1" }), fpm(turnedOn), fpm({ ...turnedOn, label: "CloudPanel (PHP 8.4)" })])).toContain(">1 PHP version turns it on again</button>");
  expect(row([fpm({ enabled: true })])).toContain(`Not applied</span> <span>${RUN_REPAIR}`);
  expect(row([fpm({ enabled: true })])).not.toContain("on again");
});

test("remote backup compression saves only after validation, survives repair, and withdraws with the addon", async () => {
  const b = box();
  const dir = tempDir();
  const remoteCommand = join(dir, "RemoteBackupCreateCommand.php");
  const tarCommand = join(dir, "TarCreateCommand.php");
  const original = "<?php $tarCreator->create($sources, $destinationFile, $excludes);";
  writeFileSync(remoteCommand, original);
  writeFileSync(tarCommand, "<?php tar();");
  const tarSource = "<?php tar();";
  const helper = panelCodeFingerprint(tarSource);
  b.options.backupCompression = {
    paths: { remoteCommand, tarCreator: tarCommand, tarCommand, command: tarCommand, commandExecutor: tarCommand, process: tarCommand },
    checkedCode: { remoteCommand: panelCodeFingerprint(original), tarCreator: helper, tarCommand: helper, command: helper, commandExecutor: helper, process: helper },
    run: () => ({ ok: true, stdout: "", stderr: "" }),
  };
  const on = { enabled: true, level: 3, threads: 1 };
  writeFileSync(tarCommand, "<?php other();");
  await expect(act(b, ["set-backup-compression"], on)).rejects.toThrow("running tar has changed");
  expect(JSON.parse(readFileSync(b.settingsFile, "utf8")).backupCompression).toEqual(DEFAULT_BACKUP_COMPRESSION);
  expect(readFileSync(remoteCommand, "utf8")).toBe(original);
  writeFileSync(tarCommand, tarSource);
  const state = await act(b, ["set-backup-compression"], on);
  expect(state.backupCompression).toMatchObject({ ...on, active: true });
  const html = dashboardView(state);
  const tabWarns = (backupCompression: Partial<typeof state.backupCompression>) =>
    /data-section-tab="backups">[^<]*<span class="section-dot/.test(dashboardView({ ...state, backupCompression: { ...state.backupCompression, ...backupCompression } }));
  const unsupported = { active: false, supported: false, problem: "not a version this tweak supports" };
  expect(tabWarns({ ...unsupported, enabled: true })).toBe(true);
  expect(tabWarns({ ...unsupported, enabled: false })).toBe(false);
  expect(html).toContain("Compress remote backups with Zstandard");
  expect(html).toContain("Worker threads");
  expect(html).toContain("How to restore a backup</h2>");
  writeFileSync(remoteCommand, original);
  await systemTweaksMaintenance(b.options);
  expect(readFileSync(remoteCommand, "utf8")).toContain("clp-addons:backup-zstd:3:1");
  withdrawSystemTweaks(b.options);
  expect(readFileSync(remoteCommand, "utf8")).toBe(original);
  restoreSystemTweaks(b.options);
  expect(readFileSync(remoteCommand, "utf8")).toContain("clp-addons:backup-zstd:3:1");
  await act(b, ["set-backup-compression"], DEFAULT_BACKUP_COMPRESSION);
  await systemTweaksMaintenance(b.options);
  expect(readFileSync(remoteCommand, "utf8")).toBe(original);

  // A CloudPanel whose tar code changed gets the stock command back, and repair still finishes.
  await act(b, ["set-backup-compression"], on);
  writeFileSync(tarCommand, "<?php other();");
  restoreSystemTweaks(b.options);
  expect(readFileSync(remoteCommand, "utf8")).toBe(original);
  // An edited command stops withdrawal before any other protection comes off.
  writeFileSync(tarCommand, tarSource);
  restoreSystemTweaks(b.options);
  writeFileSync(remoteCommand, `${readFileSync(remoteCommand, "utf8")}\nedited();`);
  expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(true);
  expect(() => withdrawSystemTweaks(b.options)).toThrow();
  expect(existsSync(b.fileManagerGuardPaths.pool)).toBe(true);
});

test("the backup compression API forwards the validated selection and repaints its actual state", async () => {
  const { handle } = await import("../addons/system-tweaks/app");
  const { systemTweaksService } = await import("../addons/system-tweaks/app/service");
  const state = await act(box(), ["state"]);
  const original = systemTweaksService.setBackupCompression;
  const calls: unknown[] = [];
  systemTweaksService.setBackupCompression = async (settings) => { calls.push(settings); return { ok: true, data: state }; };
  const body = { enabled: true, level: 6, threads: 2 };
  const csrf = "a".repeat(64);
  try {
    const req = new Request("https://panel.example.com/addons/system-tweaks/api/backup-compression", {
      method: "POST", headers: { Host: "panel.example.com", Origin: "https://panel.example.com", "Content-Type": "application/json",
        Cookie: `clp_addons_csrf=${csrf}`, "X-CLP-Addons-CSRF": csrf }, body: JSON.stringify(body),
    });
    const response = await handle(req, "/api/backup-compression");
    expect(response.status).toBe(200);
    expect((await response.json() as { html: string }).html).toBe(dashboardView(state));
    expect(calls).toEqual([body]);
  } finally { systemTweaksService.setBackupCompression = original; }
});

// --- root's lock ------------------------------------------------------------------

const ALL_OFF = {
  version: 1, uploadProgressGuard: false, blockForgedRealIp: false, blockVhostInjection: false, isolatePhpPools: false,
  protectPhpMyAdmin: false, confineFileManager: false, replacePanelCert: false, loginJails: { panel: false, ssh: false },
  databaseLoopback: false, blockClpctlInjection: false, blockTelemetry: false, serverInfoMotd: false,
};

/** The box with root's lock file of its own, and with MySQL already bound to loopback, so switching that on restarts nothing. */
function lockableBox(): Box & { locks: { file: string; rootUid: number; lockFile: string } } {
  const b = box();
  const dir = dirname(b.settingsFile);
  mkdirSync(dir, { recursive: true });
  const confDir = b.options.database!.paths!.confDirs![0]!;
  mkdirSync(confDir, { recursive: true });
  writeFileSync(join(confDir, "zz-clp-addons-loopback.cnf"), DATABASE_FILE);
  b.options.database = {
    ...b.options.database,
    run: (command, args) => command === "ss" ? { ok: true, stdout: "", stderr: "" }
      : command === "systemctl" && args[0] === "show" ? { ok: true, stdout: "Id=mysql.service\nMainPID=2000\nTriggeredBy=\nActiveState=active\n", stderr: "" }
      : { ok: false, stdout: "", stderr: "no MySQL in this fixture" },
  };
  // A directory of their own: mkdtemp's is the user's alone, as a lock directory must be.
  const own = tempDir();
  const locks = { file: join(own, "etc", "locks.json"), rootUid: process.getuid!(), lockFile: join(own, "locks.lock") };
  b.options.locks = locks;
  // fail2ban installed and running, so the jails really come on.
  for (const sub of ["jail.d", "filter.d"]) mkdirSync(join(b.options.loginJails!.paths!.fail2banDir!, sub), { recursive: true });
  b.options.loginJails = {
    ...b.options.loginJails,
    run: (command, args) => ({
      ok: true, stderr: "",
      stdout: command === "dpkg-query" ? "install ok installed\t1.1.0-1" : command === "systemctl" && args[0] === "is-enabled" ? "enabled\n"
        : command === "systemctl" && args[0] === "is-active" ? "active\n" : command === "fail2ban-client" ? "Jail list:\t\n" : "",
    }),
  };
  writeFileSync(b.settingsFile, JSON.stringify(ALL_OFF), { mode: 0o600 });
  return Object.assign(b, { locks });
}

test("Lock settings switches every lockable switch on, then locks", async () => {
  const b = lockableBox();
  await act(b, ["lock-settings"]);
  const settings = readSettings(b.options.paths as SystemTweaksPaths);
  expect(settings).toMatchObject({
    uploadProgressGuard: true, blockForgedRealIp: true, blockVhostInjection: true, isolatePhpPools: true,
    protectPhpMyAdmin: true, confineFileManager: true, replacePanelCert: true, loginJails: { panel: true, ssh: true }, databaseLoopback: true,
    blockClpctlInjection: true, blockTelemetry: true,
  });
  // Not a protection, so not touched.
  expect(settings.serverInfoMotd).toBe(false);
  expect(lockedAddons(b.locks.file, b.locks.rootUid)).toEqual(["system-tweaks"]);
});

test("Lock settings covers every switch root's lock holds", () => {
  const turnsOn = [...LOCK_SETTINGS.first, ...LOCK_SETTINGS.last].map((tweak): string => lockSettingsStep(tweak).verb);
  const held = Object.entries(SYSTEM_TWEAKS_VERBS).filter(([, declared]) => (declared as { lock?: string }).lock === "on").map(([verb]) => verb);
  expect(turnsOn.sort()).toEqual(held.sort());
});

test("Lock settings refuses a lock file root cannot trust before it changes anything", async () => {
  const b = lockableBox();
  mkdirSync(dirname(b.locks.file), { mode: 0o755 });
  writeFileSync(b.locks.file, JSON.stringify({ addons: [] }), { mode: 0o666 });
  chmodSync(b.locks.file, 0o666);
  await expect(act(b, ["lock-settings"])).rejects.toThrow("not a trusted regular file");
  expect(readSettings(b.options.paths as SystemTweaksPaths).confineFileManager).toBe(false);
});

test("a switch that does not come on leaves nothing locked", async () => {
  const b = lockableBox();
  b.options.database = box().options.database;
  await expect(act(b, ["lock-settings"])).rejects.toThrow("nothing was locked, because not every setting could be switched on: database-loopback:");
  expect(existsSync(b.locks.file)).toBe(false);
  // The rest came on; only the lock waits.
  expect(readSettings(b.options.paths as SystemTweaksPaths)).toMatchObject({ confineFileManager: true, databaseLoopback: false });
});

// MySQL's restart cuts remote clients, so it is not spent on a lock that will be refused.
test("a switch that fails first leaves MySQL alone", async () => {
  const b = lockableBox();
  const database: string[] = [];
  const run = b.options.database!.run!;
  b.options.database = { ...b.options.database, run: (command, args) => { database.push(command); return run(command, args); } };
  b.options.telemetry = { ...b.options.telemetry, run: () => ({ ok: false, stdout: "", stderr: "Access denied" }) };
  await expect(act(b, ["lock-settings"])).rejects.toThrow(/^nothing was locked, because not every setting could be switched on: telemetry:[^;]*$/);
  expect(database).toEqual([]);
  expect(existsSync(b.locks.file)).toBe(false);
  expect(readSettings(b.options.paths as SystemTweaksPaths).databaseLoopback).toBe(false);
});

// Jails saved without fail2ban run nowhere, so the page would call them on and locked when they are not.
test("Lock settings without fail2ban changes and locks nothing", async () => {
  const b = lockableBox();
  b.options.loginJails = box().options.loginJails;
  await expect(act(b, ["lock-settings"])).rejects.toThrow("nothing was changed or locked: fail2ban is not installed");
  expect(existsSync(b.locks.file)).toBe(false);
  expect(readSettings(b.options.paths as SystemTweaksPaths)).toMatchObject({ confineFileManager: false, loginJails: { panel: false } });
});

test("under root's lock a switch goes on but not off, even asked at root's action directly", async () => {
  const b = lockableBox();
  await act(b, ["lock-settings"]);
  await expect(act(b, ["set-file-manager-guard"], { enabled: false })).rejects.toThrow("root has locked system-tweaks");
  await expect(act(b, ["set-login-jails"], { ssh: false })).rejects.toThrow("root has locked system-tweaks");
  expect(readSettings(b.options.paths as SystemTweaksPaths)).toMatchObject({ confineFileManager: true, loginJails: { ssh: true } });
  await act(b, ["set-file-manager-guard"], { enabled: true });
  // The rest of the page is not held.
  await act(b, ["set-motd"], { enabled: false });
});

test("System Tweaks enabled under root's lock starts from its defaults", () => {
  const b = lockableBox();
  mkdirSync(dirname(b.locks.file), { mode: 0o755 });
  writeFileSync(b.locks.file, JSON.stringify({ addons: ["system-tweaks"] }), { mode: 0o644 });
  writeFileSync(b.settingsFile, JSON.stringify({ ...ALL_OFF, databaseLoopback: true }), { mode: 0o600 });
  restoreSystemTweaks(b.options);
  expect(readSettings(b.options.paths as SystemTweaksPaths)).toMatchObject({
    uploadProgressGuard: true, blockForgedRealIp: true, blockVhostInjection: true, isolatePhpPools: true, protectPhpMyAdmin: true,
    confineFileManager: true, replacePanelCert: true, loginJails: { panel: true, ssh: false },
    // Off by default, but never switched off by this.
    databaseLoopback: true,
    blockClpctlInjection: true, blockTelemetry: true, serverInfoMotd: false,
  });

  // Unlocked, it keeps what was chosen.
  const open = lockableBox();
  restoreSystemTweaks(open.options);
  expect(readSettings(open.options.paths as SystemTweaksPaths).confineFileManager).toBe(false);
});

// Re-running the installer activates an addon that is already on; a switch root locked off stays off.
test("System Tweaks already on under root's lock keeps its switches when activated again", () => {
  const b = lockableBox();
  mkdirSync(dirname(b.locks.file), { mode: 0o755 });
  writeFileSync(b.locks.file, JSON.stringify({ addons: ["system-tweaks"] }), { mode: 0o644 });
  restoreSystemTweaks(b.options, true);
  expect(readSettings(b.options.paths as SystemTweaksPaths)).toMatchObject({ confineFileManager: false, isolatePhpPools: false });
});

test("on an IPv6-only server the block is checked with an IPv6 send", async () => {
  const b = box();
  await act(b, ["set-telemetry"], { enabled: true });
  const unreachable = "clp-addons-probe:refused:/bin/bash: connect: Network is unreachable\n";
  const sent = "clp-addons-probe:sent\n";
  const refused = "clp-addons-probe:refused:/bin/bash: line 1: echo: write error: Operation not permitted\n";
  const agentRun = b.options.telemetry!.run!;
  b.options.telemetry!.run = (command, args) => {
    const ipv6 = args.at(-1)!.includes("2001:db8::1");
    if (command === "/bin/bash") return { ok: true, stdout: ipv6 ? sent : unreachable, stderr: "" };
    if (command === "systemd-run") return { ok: true, stdout: ipv6 ? refused : unreachable, stderr: "" };
    return agentRun(command, args);
  };
  expect((await act(b, ["state"])).telemetry).toMatchObject({ blocked: true, problem: "" });
});

// --- a switch and the server disagreeing ----------------------------------------

/** A row with no warning says the server matches its switch, so every tweak goes through each state of the disk with its switch on and off. */
interface Drift {
  /** The row's key on the page. */
  row: string;
  verb: string;
  body?: Record<string, unknown>;
  /** The stored settings with the switch on or off. */
  stored(on: boolean): Record<string, unknown>;
  setup?(b: Box): void;
  /** States a sentence without a warning is right for, such as `off, partly applied: x`. */
  plain?: string[];
  /** After the tweak is in place: part of it gone or edited. */
  partly: Record<string, (b: Box) => void>;
  /** The state cannot be read, with the tweak in place or not. */
  unreadable: Record<string, (b: Box) => void>;
}

const failed = (stderr: string): CommandResult => ({ ok: false, stdout: "", stderr });
const passed = (stdout = ""): CommandResult => ({ ok: true, stdout, stderr: "" });
const append = (path: string, text = "\n# edited\n") => writeFileSync(path, readFileSync(path, "utf8") + text);
const flag = (key: string) => (on: boolean) => ({ [key]: on });

const DRIFT: Record<string, Drift> = {
  "automatic updates": {
    row: "enabled", verb: "set-updates",
    stored: (enabled) => ({ updates: { ...DEFAULT_UPDATE_SETTINGS, enabled } }),
    partly: {
      "edited": (b) => append(b.dropIn),
      "its marker gone": (b) => writeFileSync(b.dropIn, "// mine\n"),
      "only a timer left": (b) => rmSync(b.dropIn),
      "a timer gone": (b) => rmSync(b.dailyTimerDropIn),
    },
    unreadable: { "apt's configuration": (b) => { b.updatesFail.aptConfig = true; } },
  },
  "upload progress": {
    row: "uploadProgressGuard", verb: "set-upload-guard", stored: flag("uploadProgressGuard"),
    setup(b) {
      // PHP's own default is off, as in current releases, so only our file tells the two apart.
      for (const path of [join(b.phpRoot, "8.1"), join(b.options.uploadProgress!.paths!.fpmBinDir!, "php-fpm8.1")]) rmSync(path, { recursive: true });
      // The panel runs on it too, from the same files.
      mkdirSync(join(b.phpRoot, "8.4", "fpm", "conf.d"), { recursive: true });
      writeFileSync(join(b.options.uploadProgress!.paths!.fpmBinDir!, "php-fpm8.4"), "");
      const run = b.options.uploadProgress!.run!;
      b.options.uploadProgress!.run = (command, args) => command === "dpkg-query"
        ? passed(args.slice(2).map((name) => `${name}\tinstall ok installed\t${name.slice(3, 6)}.99-1\n`).join("")) : run(command, args);
    },
    partly: { "edited to on": (b) => writeFileSync(guardFile(b, "8.3"), "session.upload_progress.enabled = On\n"), "gone from one PHP": (b) => rmSync(guardFile(b, "8.3")) },
    unreadable: {},
  },
  "forged visitor IPs": {
    row: "blockForgedRealIp", verb: "set-real-ip", stored: flag("blockForgedRealIp"),
    partly: {
      "one file put back": (b) => writeFileSync(b.panelConf, PANEL_NGINX_CONF),
      "Cloudflare's block gone": (b) => writeFileSync(b.panelConf, readFileSync(b.panelConf, "utf8").replace(/^.*cloudflare-proxies:start\n(?:.*\n)*?.*cloudflare-proxies:end\n/m, "")),
    },
    unreadable: { "a file others can write": (b) => chmodSync(b.nginxConf, 0o666) },
  },
  "phpMyAdmin": {
    row: "protectPhpMyAdmin", verb: "set-phpmyadmin", stored: flag("protectPhpMyAdmin"),
    partly: {
      "edited": (b) => writeFileSync(b.panelVhost, readFileSync(b.panelVhost, "utf8").replace("return 404;", "return 403;")),
      "its end gone": (b) => writeFileSync(b.panelVhost, readFileSync(b.panelVhost, "utf8").replace("  # clp-addons:phpmyadmin:end\n", "")),
    },
    unreadable: { "a file others can write": (b) => chmodSync(b.panelVhost, 0o777), "no anchor": (b) => writeFileSync(b.panelVhost, "server {}\n") },
  },
  "vhost guard": {
    // It still refuses, as an earlier release's does until the repair an update starts.
    plain: ["on, partly applied: edited script"],
    row: "blockVhostInjection", verb: "set-vhost-guard", stored: flag("blockVhostInjection"),
    partly: {
      "edited script": (b) => append(b.vhostGuardPaths.script),
      "pool file gone": (b) => rmSync(b.vhostGuardPaths.pool),
      "only Varnish left": (b) => { rmSync(b.vhostGuardPaths.pool); rmSync(b.vhostGuardPaths.script); b.fpm.loaded = false; },
      "Varnish gone": (b) => rmSync(b.options.varnishBackend!.paths!.dropIn!),
      "not reloaded": (b) => { b.fpm.loaded = false; },
    },
    unreadable: { "the panel's database": (b) => rmSync(b.valuesDb) },
  },
  "PHP pools": {
    row: "isolatePhpPools", verb: "set-php-pools", stored: flag("isolatePhpPools"),
    partly: {
      "table flushed": (b) => { b.pools.loaded = false; },
      "a drop-in gone": (b) => rmSync(join(b.systemdDir, "php8.3-fpm.service.d"), { recursive: true }),
      "rules gone": (b) => rmSync(b.options.phpPools!.paths!.rulesFile!),
      "only the table left": (b) => {
        rmSync(b.options.phpPools!.paths!.rulesFile!);
        for (const version of ["8.1", "8.3"]) rmSync(join(b.systemdDir, `php${version}-fpm.service.d`), { recursive: true });
      },
    },
    unreadable: { "no nft": (b) => { b.options.phpPools!.run = () => failed("not found"); } },
  },
  "File Manager": {
    plain: ["on, partly applied: edited script"],
    row: "confineFileManager", verb: "set-file-manager-guard", stored: flag("confineFileManager"),
    partly: {
      "edited script": (b) => append(b.fileManagerGuardPaths.script),
      "script gone": (b) => rmSync(b.fileManagerGuardPaths.script),
      "socket open to the group": (b) => chmodSync(b.fileManagerGuardPaths.socket, 0o660),
    },
    unreadable: {},
  },
  "clpctl": {
    row: "blockClpctlInjection", verb: "set-clpctl-guard", stored: flag("blockClpctlInjection"),
    setup: (b) => writeFileSync(b.options.clpctlGuard!.paths!.wrapper!, CLPCTL_ORIGINAL, { mode: 0o700 }),
    partly: {
      "saved original missing": (b) => rmSync(b.options.clpctlGuard!.paths!.backup!),
      "saved original edited": (b) => append(b.options.clpctlGuard!.paths!.backup!),
      "wrapper edited": (b) => append(b.options.clpctlGuard!.paths!.wrapper!),
    },
    unreadable: {
      "a wrapper others can write": (b) => chmodSync(b.options.clpctlGuard!.paths!.wrapper!, 0o777),
      "no wrapper": (b) => rmSync(b.options.clpctlGuard!.paths!.wrapper!),
    },
  },
  "telemetry": {
    row: "blockTelemetry", verb: "set-telemetry", stored: flag("blockTelemetry"),
    partly: {
      "edited": (b) => append(b.agentDropIn),
      "not loaded": (b) => { b.agent.loaded = false; },
      "loaded but gone": (b) => rmSync(b.agentDropIn),
      "not enforced": (b) => { b.agent.probe = "sent"; },
    },
    unreadable: { "systemctl fails": (b) => { b.options.telemetry!.run = () => failed("Failed to connect to bus"); } },
  },
  "SSH login message": {
    row: "serverInfoMotd", verb: "set-motd", stored: flag("serverInfoMotd"),
    partly: { "script edited": (b) => append(b.motdScript), "banner back beside it": (b) => chmodSync(b.motdBanner, 0o775) },
    unreadable: {},
  },
  "MySQL": {
    // Nothing of ours is left, so MySQL may as well be bound there by its operator.
    plain: ["off, partly applied: file gone"],
    row: "databaseLoopback", verb: "set-database-loopback", stored: flag("databaseLoopback"),
    setup(b) {
      const conf = b.options.database!.paths!.confDirs![0]!;
      const proc = join(dirname(conf), "mysql-proc");
      mkdirSync(conf);
      mkdirSync(join(proc, "2000"), { recursive: true });
      writeFileSync(join(proc, "2000", "cmdline"), "/usr/sbin/mysqld\0");
      symlinkSync("/usr/sbin/mysqld", join(proc, "2000", "exe"));
      // Bound as its file said when it last started.
      let host = "*";
      const inPlace = () => existsSync(databaseFile(b));
      Object.assign(b.options.database!, {
        probe: async () => true, sleep: async () => {}, healthTimeoutMs: 0,
        run: (command: string, args: string[]): CommandResult => {
          if (command === "ss" && args[0] === "-Hltnp") return passed(`LISTEN 0 512 ${host}:3306 *:* users:(("mysqld",pid=2000,fd=47))`);
          if (command === "/usr/sbin/mysqld") return passed(`bind-address ${inPlace() ? "127.0.0.1" : "*"}\nmysqlx-bind-address ${inPlace() ? "127.0.0.1" : "*"}\n`);
          if (command === "systemctl" && args[0] === "show") return passed("Id=mysql.service\nMainPID=2000\nTriggeredBy=\nActiveState=active\n");
          if (command === "systemctl" && args[0] === "restart") host = inPlace() ? "127.0.0.1" : "*";
          return passed(command === "systemctl" ? "active\n" : "");
        },
      });
      Object.assign(b.options.database!.paths!, { procRoot: proc, rootUid: process.getuid!(), clients: [], socketFile: join(dirname(conf), "mariadb.socket.d", "zz.conf") });
    },
    partly: {
      "file gone": (b) => rmSync(databaseFile(b)),
      "edited": (b) => append(databaseFile(b)),
      "only a socket file left": (b) => {
        rmSync(databaseFile(b));
        const socket = b.options.database!.paths!.socketFile!;
        mkdirSync(dirname(socket));
        writeFileSync(socket, "edited\n");
      },
    },
    unreadable: { "ss fails": (b) => {
      const run = b.options.database!.run!;
      b.options.database!.run = (command, args) => command === "ss" ? failed("ss: not found") : run(command, args);
    } },
  },
  "panel logins": {
    row: "panel", verb: "set-login-jails", body: { panel: true }, stored: (panel) => ({ loginJails: { panel, ssh: false } }),
    setup: fakeFail2ban,
    partly: {
      "jail file edited": (b) => append(jailFile(b)),
      "files gone, still running": (b) => {
        const dir = b.options.loginJails!.paths!.fail2banDir!;
        for (const name of ["jail.d", "filter.d"]) { rmSync(join(dir, name), { recursive: true }); mkdirSync(join(dir, name)); }
      },
      "nginx log back to CloudPanel's": (b) => writeFileSync(b.options.loginJails!.paths!.panelConf!, LOGIN_NGINX_CONF),
      "fail2ban stopped": (b) => { b.options.loginJails!.run!("systemctl", ["stop", "fail2ban"]); },
      "only the jail file left": (b) => {
        const { fail2banDir, panelConf } = b.options.loginJails!.paths!;
        b.options.loginJails!.run!("systemctl", ["stop", "fail2ban"]);
        writeFileSync(panelConf!, LOGIN_NGINX_CONF);
        for (const name of ["jail.d", "filter.d"]) { rmSync(join(fail2banDir!, name), { recursive: true }); mkdirSync(join(fail2banDir!, name)); }
        writeFileSync(jailFile(b), "[sshd]\nenabled = false\n");
      },
    },
    unreadable: {
      "nginx.conf others can write": (b) => chmodSync(b.options.loginJails!.paths!.panelConf!, 0o777),
      "fail2ban does not answer": fail2banSilent,
    },
  },
  "SSH logins": {
    row: "ssh", verb: "set-login-jails", body: { ssh: true }, stored: (ssh) => ({ loginJails: { panel: true, ssh } }),
    setup: fakeFail2ban,
    partly: {
      "jail file edited": (b) => append(jailFile(b)),
      "fail2ban stopped": (b) => { b.options.loginJails!.run!("systemctl", ["stop", "fail2ban"]); },
    },
    unreadable: { "fail2ban does not answer": fail2banSilent },
  },
  "remote backups": {
    row: "backup-compression", verb: "set-backup-compression", body: { enabled: true, level: 3, threads: 1 },
    stored: (enabled) => ({ backupCompression: { enabled, level: 3, threads: 1 } }),
    setup(b) {
      const dir = tempDir();
      const remoteCommand = join(dir, "RemoteBackupCreateCommand.php");
      const tar = join(dir, "Tar.php");
      const original = "<?php $tarCreator->create($sources, $destinationFile, $excludes);";
      writeFileSync(remoteCommand, original);
      writeFileSync(tar, "<?php tar();");
      const helper = panelCodeFingerprint("<?php tar();");
      b.options.backupCompression = {
        paths: { remoteCommand, tarCreator: tar, tarCommand: tar, command: tar, commandExecutor: tar, process: tar },
        checkedCode: { remoteCommand: panelCodeFingerprint(original), tarCreator: helper, tarCommand: helper, command: helper, commandExecutor: helper, process: helper },
        run: () => passed(),
      };
    },
    partly: {
      "edited": (b) => replaceIn(remoteBackup(b), "-T1", "-T2"),
      "another level": (b) => writeFileSync(remoteBackup(b), readFileSync(remoteBackup(b), "utf8").replace("backup-zstd:3:1", "backup-zstd:5:1").replace("zstd -3", "zstd -5")),
      "zstd gone": (b) => { b.options.backupCompression!.run = () => failed("not found"); },
      "tar's code changed": (b) => writeFileSync(b.options.backupCompression!.paths!.tarCommand!, "<?php other();"),
    },
    unreadable: { "not a file": (b) => { rmSync(remoteBackup(b)); mkdirSync(remoteBackup(b)); } },
  },
};

const LOGIN_NGINX_CONF = "http {\n    access_log off;\n}\n";
const databaseFile = (b: Box) => join(b.options.database!.paths!.confDirs![0]!, "zz-clp-addons-loopback.cnf");
const remoteBackup = (b: Box) => b.options.backupCompression!.paths!.remoteCommand!;
const jailFile = (b: Box) => join(b.options.loginJails!.paths!.fail2banDir!, "jail.d", "clp-addons.local");
const replaceIn = (path: string, from: string, to: string) => writeFileSync(path, readFileSync(path, "utf8").replace(from, to));

/** fail2ban installed, running the jails its files named when it last loaded them. */
function fakeFail2ban(b: Box): void {
  const { paths } = b.options.loginJails!;
  for (const dir of ["jail.d", "filter.d"]) mkdirSync(join(paths!.fail2banDir!, dir), { recursive: true });
  const panelConf = join(tempDir(), "nginx.conf");
  writeFileSync(panelConf, LOGIN_NGINX_CONF);
  chmodSync(panelConf, 0o770);
  paths!.panelConf = panelConf;
  let active = false;
  let jails: string[] = [];
  b.options.loginJails!.run = (command, args) => {
    if (command === "dpkg-query") return passed("install ok installed\t1.0-1");
    if (command === "systemctl" && args[0] === "is-active") return passed(active ? "active\n" : "inactive\n");
    if (command === "systemctl" && args[0] === "is-enabled") return passed("enabled\n");
    if (command === "systemctl" && args[0] === "stop") active = false;
    if (command === "systemctl" && args[1] === "fail2ban" && (args[0] === "restart" || args[0] === "reload")) {
      active = true;
      jails = [...readFileSync(jailFile(b), "utf8").matchAll(/^\[(.+)\]\nenabled = true$/gm)].map((match) => match[1]!);
    }
    if (command === "fail2ban-client" && args[0] === "status") return passed(`Status\n\`- Jail list:\t${jails.join(", ")}\n`);
    return passed();
  };
}

function fail2banSilent(b: Box): void {
  const run = b.options.loginJails!.run!;
  b.options.loginJails!.run = (command, args) => command === "fail2ban-client" ? failed("Failed to access socket path")
    : args[0] === "is-active" ? passed("active\n") : run(command, args);
}

for (const [name, drift] of Object.entries(DRIFT)) {
  test(`${name}: a row is quiet only while the server matches its switch`, async () => {
    /** The row's page, with the disk in one state and the switch stored as `on`. */
    const row = async (applied: boolean, change: ((b: Box) => void | Promise<void>) | null, on: boolean) => {
      const b = box();
      drift.setup?.(b);
      if (applied) await act(b, [drift.verb], drift.body ?? { enabled: true });
      await change?.(b);
      const stored = existsSync(b.settingsFile) ? JSON.parse(readFileSync(b.settingsFile, "utf8")) : { version: 1 };
      mkdirSync(dirname(b.settingsFile), { recursive: true });
      writeFileSync(b.settingsFile, JSON.stringify({ ...stored, ...drift.stored(on) }), { mode: 0o600 });
      const html = rowOf(dashboardView(await act(b, ["state"])), drift.row);
      if (html.includes("switch it on and off again")) {
        await act(b, [drift.verb], drift.body ?? { enabled: true });
        await switchedOff(b);
        if (warns(rowOf(dashboardView(await act(b, ["state"])), drift.row))) wrong.push("switching it on and off again does not remove it");
      }
      return html;
    };
    const wrong: string[] = [];
    // Who reaches an open MySQL is a warning of its own, with nothing after it about the switch.
    const warns = (html: string) => /badge tone-(?:warn|bad)/.test(html.replace(/<span class="badge [^"]+">\w+<\/span> <span>(?:This server's firewall lets|The firewall lets|Could not tell whether the firewall) [^<]*<\/span>/, ""));
    const switchedOff = async (b: Box) => { await act(b, [drift.verb], { ...drift.body, [Object.keys(drift.body ?? { enabled: true })[0]!]: false }); };
    if (warns(await row(true, switchedOff, false))) wrong.push("switched on and off again: warns");
    for (const on of [true, false]) {
      const say = (state: string) => `${on ? "on" : "off"}, ${state}`;
      if (warns(await row(on, null, on))) wrong.push(`${say("as it should be")}: warns`);
      if (!warns(await row(!on, null, on))) wrong.push(`${say(on ? "not applied" : "still applied")}: silent`);
      for (const [state, change] of Object.entries(drift.partly)) {
        const html = await row(true, change, on);
        if (!warns(html) && !(drift.plain?.includes(say(`partly applied: ${state}`)) && html.includes("st-status"))) wrong.push(`${say(`partly applied: ${state}`)}: silent`);
      }
      for (const [state, change] of Object.entries(drift.unreadable)) {
        if (!warns(await row(true, change, on))) wrong.push(`${say(`applied and unreadable: ${state}`)}: silent`);
        // Never applied, so a plain sentence will do.
        if (!/st-status|role="alert"/.test(await row(false, change, on))) wrong.push(`${say(`unreadable: ${state}`)}: silent`);
      }
    }
    expect(wrong).toEqual([]);
  });
}

test("a guard script an earlier release wrote is no fault while the pool still refuses with it", async () => {
  const b = box();
  for (const [verb, key, script, fpm] of [
    ["set-vhost-guard", "blockVhostInjection", b.vhostGuardPaths.script, b.fpm],
    ["set-file-manager-guard", "confineFileManager", b.fileManagerGuardPaths.script, b.fm],
  ] as const) {
    await act(b, [verb], { enabled: true });
    append(script, "// 2.1.3\n");
    const row = async () => rowOf(dashboardView(await act(b, ["state"])), key);
    expect(await row()).toContain("Another copy of this protection is in force.");
    expect(await row()).not.toContain("badge tone-");
    chmodSync(script, 0o666);
    expect(await row()).toContain("Not applied</span>");
    chmodSync(script, 0o644);
    fpm.loaded = false;
    expect(await row()).toContain("Not applied</span>");
    fpm.loaded = true;
  }
  await systemTweaksMaintenance(b.options).catch(() => {});
  const html = dashboardView(await act(b, ["state"]));
  for (const key of ["blockVhostInjection", "confineFileManager"]) expect(rowOf(html, key)).not.toContain("st-status");
});

test("updates that lost their file say what the switch then shows, and a masked timer how to unmask it", async () => {
  const b = box();
  await act(b, ["set-updates"], { enabled: true });
  const row = async () => rowOf(dashboardView(await act(b, ["state"])), "enabled");
  append(b.dropIn);
  expect(await row()).toMatch(/ checked/);
  expect(await row()).toContain(`Not applied</span> <span>${RUN_REPAIR}`);
  rmSync(b.dropIn);
  expect(await row()).not.toMatch(/ checked/);
  expect(await row()).toContain("Its file is missing or changed. Switch this on again to put it back.");
  b.timers.set("apt-daily.timer", "masked");
  expect(await row()).toContain("systemctl unmask apt-daily.timer apt-daily-upgrade.timer");
});

test("an upload-progress file that no longer turns it off does not count, and one PHP is not some", async () => {
  const b = box();
  DRIFT["upload progress"]!.setup!(b);
  rmSync(join(b.options.uploadProgress!.paths!.fpmBinDir!, "php-fpm8.4"));
  await act(b, ["set-upload-guard"], { enabled: true });
  const row = async () => rowOf(dashboardView(await act(b, ["state"])), "uploadProgressGuard");
  const all = (await act(b, ["state"])).uploadProgress.fpms.length;
  expect(await row()).not.toContain("st-status");
  writeFileSync(guardFile(b, "8.3"), "");
  expect(await row()).toContain(`Not applied</span> <span>${RUN_REPAIR}`);
  expect(all).toBeGreaterThan(0);
});

test("the page asks sshd for its configuration once", async () => {
  const b = box();
  fakeFail2ban(b);
  await act(b, ["set-login-jails"], { ssh: true });
  const run = b.options.loginJails!.run!;
  let asked = 0;
  b.options.loginJails!.run = (command, args) => { if (command === "sshd") asked++; return run(command, args); };
  await act(b, ["state"]);
  expect(asked).toBe(1);
});

test("an sshd jail its operator runs is told apart from one System Tweaks left", async () => {
  const b = box();
  fakeFail2ban(b);
  const run = b.options.loginJails!.run!;
  b.options.loginJails!.run = (command, args) => args[0] === "is-active" ? passed("active\n")
    : command === "fail2ban-client" && args[0] === "status" ? passed("`- Jail list:\tsshd\n") : run(command, args);
  mkdirSync(dirname(b.settingsFile), { recursive: true });
  writeFileSync(b.settingsFile, JSON.stringify({ version: 1, loginJails: { panel: false, ssh: false } }), { mode: 0o600 });
  const ssh = async () => rowOf(dashboardView(await act(b, ["state"])), "ssh");
  expect(await ssh()).toContain("fail2ban already does this with an sshd jail of its own, so nothing needs doing.");
  writeFileSync(jailFile(b), "[sshd]\nenabled = true\n");
  expect(await ssh()).toContain("Still on</span>");
});

test("every Hardening switch and every other switch on the page is in the drift table", async () => {
  const html = dashboardView(await act(box(), ["state"]));
  const switches = [...html.matchAll(/type="checkbox"[^>]* data-setting="([^"]+)"/g)].map((match) => match[1]!);
  // Its row is about the certificate in use, below.
  const covered = [...Object.values(DRIFT).map((drift) => drift.row), "replacePanelCert"];
  // This fixture's MySQL cannot be asked, so its row is an error without a switch.
  expect(switches.filter((key) => !covered.includes(key))).toEqual([]);
  expect(switches.length).toBeGreaterThan(10);
});

test("the panel certificate's row has a status only for the shared certificate or one that cannot be read", async () => {
  const { panelCertDetails, panelCertLine } = await import("../addons/system-tweaks/panel-cert");
  for (const replace of [true, false]) {
    for (const kind of ["generated", "own"] as const) expect(panelCertLine({ kind, replace })).toBe("");
    expect(panelCertLine({ kind: "unknown", replace, problem: "unreadable" })).toMatchObject({ why: "unreadable" });
    expect(panelCertLine({ kind: "shared", replace })).toContain("The panel still uses CloudPanel's default certificate.");
    expect(panelCertDetails({ kind: "shared", replace })).toBe("");
    expect(panelCertDetails({ kind: "own", replace })).toContain("This is not CloudPanel's shared certificate, so it is left alone.");
  }
  expect(panelCertLine({ kind: "shared", replace: true })).toContain(RUN_REPAIR);
  expect(panelCertLine({ kind: "shared", replace: false })).toContain("Switch this on to replace it.");
  // Only the switch renews it.
  const expires = "2029-01-12T11:13:22.000Z";
  expect(panelCertDetails({ kind: "generated", replace: true, expires })).toContain("2029-01-12, replaced by itself before then");
  expect(panelCertDetails({ kind: "generated", replace: false, expires })).toContain("<dd>2029-01-12</dd>");
});

test("a setting is one line, and what is wrong with it stands outside its question mark", () => {
  const html = settingLineHtml({
    key: "x", title: "Block <it>", tip: "Stops tools.", note: "Leave it off here.", checked: true, onchange: "save(this)",
    details: { label: "2 pools", title: "Pools", html: "<p>a, b</p>", tone: "warn" }, below: statusLine(mismatchLine(true, false)),
  });
  expect(html).toContain('<li class="setting" id="tweak-x">');
  expect(html).toContain('<h3>Block <span class="tip">&lt;it&gt;<button type="button"');
  expect(html).toContain('<span role="tooltip" id="tweak-x-tip">Stops tools.</span>');
  expect(html).toContain("<p>Leave it off here.</p>");
  expect(html).toMatch(/<input id="tweak-x-switch" type="checkbox" data-setting="x" onchange="save\(this\)" checked/);
  expect(html).toContain(`<button class="badge tone-warn setting-more" type="button" aria-haspopup="dialog" onclick="openDialog('tweak-x-details')">2 pools</button>`);
  expect(html).toContain('<dialog id="tweak-x-details" aria-labelledby="tweak-x-details-title">');
  expect(html.split('<div class="setting-below">')[1]).toContain("Not applied</span>");
  const plain = settingLineHtml({ key: "y", title: "Y", control: "", sub: true });
  expect(plain).toContain('class="setting is-sub"');
  for (const part of ["tip", "<p>", "setting-side", "setting-below", "dialog", "checkbox"]) expect(plain).not.toContain(part);
});

test("no two parts of the page share an id, and every link to a setting still finds it", async () => {
  const b = box();
  fakeFail2ban(b);
  await act(b, ["set-login-jails"], { panel: true, ssh: true });
  await act(b, ["set-updates"], { enabled: true, reboot: true });
  const html = dashboardView({ ...await act(b, ["state"]), accountMail: { ...NO_ACCOUNT_MAIL, from: "security@example.com", running: true } });
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!);
  expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
  expect(ids).toEqual(expect.arrayContaining(["st-updates", "st-failed-logins", "account-emails", "tweak-replacePanelCert", "tweak-blockForgedRealIp", "tweak-protectPhpMyAdmin"]));
  expect([...html.matchAll(/openDialog\('([^']+)'\)/g)].map((match) => match[1]!).filter((id) => !ids.includes(id))).toEqual([]);
});

test("nothing that is wrong is said only behind a question mark", async () => {
  const b = box();
  const state = await act(b, ["state"]);
  /** What the page shows before anything is opened. */
  const shown = (change: Partial<SystemTweaksState>, lock: "unlocked" | "locked" | "damaged" = "unlocked") => dashboardView({ ...state, ...change }, Date.parse("2026-10-25T00:00:00Z"), lock)
    .replace(/<span role="tooltip"[\s\S]*?<\/span>/g, "").replace(/<dialog[\s\S]*?<\/dialog>/g, "").replace(/<details[\s\S]*?<\/details>/g, "");
  const updates = { ...state.updates, installed: true, enabled: true, managed: true, listsUpdated: true, stale: undefined, configUnknown: undefined };
  const php = { wanted: "8.4", stock: "8.1", running: "8.1", choices: [{ version: "8.1", installed: "8.1.34" }, { version: "8.4", installed: "8.4.25" }] };
  const guard = { enabled: true, active: true, stored: [], homeLogs: [], ownLogrotate: [] };
  const cases: [Partial<SystemTweaksState>, string][] = [
    [{ updates: { ...updates, installed: false } }, "Not installed"],
    [{ updates: { ...updates, listsUpdated: false } }, "Package lists are not refreshed automatically"],
    [{ updates: { ...updates, coverage: [{ name: "CloudPanel PHP", detail: "8.3", covered: "none" }] } }, "CloudPanel's PHP is not updated automatically"],
    [{ updates: { ...updates, enabled: false, overriddenBy: "99local" } }, "Another apt file, 99local, turns updates off again."],
    [{ updates: { ...updates, reboot: true, rebootTime: "05:00" }, settings: { ...state.settings, reboot: true, rebootTime: "03:30" } }, "Another apt file sets the reboot to 05:00, and wins."],
    [{ updates: { ...updates, reboot: false, rebootRequired: { since: "2026-10-20T00:00:00Z", packages: [] } } }, "Needed since 2026-10-20"],
    [{ updates: { ...updates, reboot: false, rebootRequired: { since: "2026-10-01T00:00:00Z", packages: ["linux-image"] } } }, "The server still runs the old kernel"],
    [{ updates: { ...updates, lastRun: { at: "2026-10-23", outcome: "failed", packages: [], message: "disk full" } as never } }, '<span class="badge tone-bad">Failed</span>'],
    [{ panelPhp: { ...php, failure: { php: "8.4", at: "2026-10-24T22:00:00Z", error: "no answer" } } as never }, "PHP 8.4 failed"],
    [{ panelPhp: { ...php, wanted: "" } as never }, "PHP 8.1 no longer gets security fixes."],
    [{ panelPhp: { error: "no systemd" } }, "no systemd"],
    [{ vhostGuard: { ...guard, stored: [{ domain: "a.example.com", field: "root" }] as never } }, "Some saved site settings would be refused now"],
    [{ vhostGuard: { ...guard, active: false, homeLogs: ["a.example.com"] } }, "1 site still keeps nginx logs in the site user's home"],
    [{ vhostGuard: { ...guard, ownLogrotate: ["a.example.com"] } }, "1 site still keeps a logrotate file edited by hand"],
    [{ panelCert: { kind: "shared", replace: true } }, "Shared</span>"],
    [{ panelCert: { kind: "generated", replace: true, expires: "2020-01-12T11:13:22.000Z" } }, "Expired 2020-01-12"],
    [{ loginJails: { error: "no answer from fail2ban" } }, "no answer from fail2ban"],
    [{ backupCompression: { ...state.backupCompression, enabled: true, active: false, supported: true, installed: false } }, "This needs zstd."],
  ];
  for (const [change, says] of cases) expect(shown(change)).toContain(says);
  expect(shown({}, "locked")).toContain("clp-addons unlock system-tweaks");
  expect(shown({}, "damaged")).toContain("Root's lock file cannot be trusted");
});

test("the certificate's state opens its details, whoever made it", () => {
  const row = (panelCert: SystemTweaksState["panelCert"]) => PANEL_CERT_TWEAK.row!({ panelCert } as SystemTweaksState, false);
  const link = (label: string) => `onclick="openDialog('tweak-replacePanelCert-details')">${label}</button>`;
  const expires = "2099-01-30T11:13:22.000Z";
  expect(row({ kind: "generated", replace: true, expires, fingerprint: "AA:BB" })).toContain(link("Valid until 2099-01-30"));
  expect(row({ kind: "own", replace: true, expires })).toContain(link("Valid until 2099-01-30"));
  expect(row({ kind: "own", replace: true })).toContain(link("Certificate details"));
  expect(row({ kind: "shared", replace: true })).not.toContain("openDialog");
  expect(row({ kind: "shared", replace: true, customDomain: "cp.example.com" })).toContain(link("Certificate details"));
});
