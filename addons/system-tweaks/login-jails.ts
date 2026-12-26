/**
 * fail2ban jails for the panel login and for SSH. CloudPanel records only
 * successful logins, so the panel's own nginx sends each failed one to the
 * journal. fail2ban bans in its own nftables table, which `ufw reset` does not
 * touch. See "Login jails" in docs/decisions/system-tweaks.md.
 */
import { errorMessage } from "../../lib/errors";
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { failAction } from "../../lib/action";
import { commandOutput, type CommandResult } from "../../lib/command";
import { cloudflareRanges, nginxFileChange, trustedVhost, withNginxTransaction } from "../../lib/nginx-transaction";
import { CLOUDFLARE_IPS_PATH, ROOT_UID, nginxLayout } from "../../lib/paths";
import { afterPanelAccessLines } from "../../lib/panel-custom-domain";
import { writeOrRemove } from "../../lib/atomic-write";
import { present, regularText } from "../../lib/trusted-file";
import { panelUserGid, panelUserUid } from "../../lib/sso-auth";
import { aptInstall, installedVersion, systemRun, withDeadline, type Run } from "../../lib/apt";
import { INSTALL_DEADLINE_MS } from "./limits";
import { tweak, type TweakContext } from "./tweak";

export const PANEL_JAIL = "clp-addons-panel";
/** The panel through CloudPanel's custom domain, which the sites' nginx serves on 443. */
export const DOMAIN_JAIL = "clp-addons-domain";
const SSH_JAIL = "sshd";
export const LOGIN_JAILS = [PANEL_JAIL, DOMAIN_JAIL, SSH_JAIL] as const;
const PANEL_PORT = "8443";
const DOMAIN_PORT = "443";
const LOG_TAG = "clp_addons_panel";
const DOMAIN_TAG = "clp_addons_domain";
/** fail2ban, its journal reader, and nft for the bans. */
const LOGIN_JAIL_PACKAGES = ["fail2ban", "python3-systemd", "nftables"];
/** Proxies the panel trusts besides Cloudflare: a ban on one would shut out everyone behind it. */
const PRIVATE_PROXIES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
export const JAIL_LIMITS = { maxretry: 5, findtime: "1h", bantime: "1h" };
const HEADER = "# Written by clp-addons System Tweaks, which replaces it. Change the jails on its page.";

export interface LoginJailSettings {
  panel: boolean;
  ssh: boolean;
}

/** fail2ban.service as it was before System Tweaks first started it. */
export interface Fail2banBefore {
  enabled: boolean;
  active: boolean;
}

const DEFAULT_LOGIN_JAIL_PATHS = {
  fail2banDir: "/etc/fail2ban",
  /** The panel's own nginx.conf; null on a CloudPanel whose panel shares the sites' nginx. */
  panelConf: nginxLayout().configFile as string | null,
  panelUid: null as number | null,
  panelGid: null as number | null,
  cloudflareIps: CLOUDFLARE_IPS_PATH,
  /** CloudPanel's custom-domain vhost, which proxies the panel from the sites' nginx. */
  domainVhost: "/etc/nginx/sites-enabled/custom-domain.conf",
  /** The sites' nginx.conf, whose `user` writes the custom domain's lines. */
  sitesConf: "/etc/nginx/nginx.conf",
  passwd: "/etc/passwd",
  /** The sites' nginx worker account; null reads it from `sitesConf`. */
  domainUid: null as number | null,
  /** Who must own the custom domain's vhost. */
  rootUid: ROOT_UID,
  rootGid: 0,
};

export interface LoginJailOptions {
  paths?: Partial<typeof DEFAULT_LOGIN_JAIL_PATHS>;
  run?: Run;
}

export interface Ban {
  jail: string;
  ip: string;
  /** When fail2ban lifts it, as fail2ban prints it. */
  until: string;
}

export interface SshLogin {
  password: boolean;
  /** Keyboard-interactive through PAM, which asks for the password too. */
  keyboard: boolean;
  /** sshd's PermitRootLogin. */
  rootLogin: string;
}

export interface LoginJailsStatus {
  /** Packages the jails need that are missing. */
  missing: string[];
  service: "active" | "inactive" | "masked";
  /** The login jails fail2ban runs now. */
  running: string[];
  /** Whether the panel's nginx sends failed logins to the journal; null without a panel nginx. */
  panelLog: boolean | null;
  /** CloudPanel's custom domain, and whether its vhost sends failed logins to the journal; null without one. */
  customDomain: { name: string; logged: boolean; supported: boolean } | null;
  bans: Ban[];
  sshd: SshLogin | null;
  problem: string;
  /** Why the running jails could not be read. */
  jailsUnknown?: string;
  /** The files are not what the settings ask for. */
  stale?: true;
  /** Whose files are still there though its switch is off. */
  leftover?: { panel?: true; ssh?: true };
}

interface Context {
  paths: typeof DEFAULT_LOGIN_JAIL_PATHS;
  run: Run;
}

function contextOf(options: LoginJailOptions): Context {
  return { paths: { ...DEFAULT_LOGIN_JAIL_PATHS, ...options.paths }, run: options.run ?? systemRun };
}

function files(paths: Context["paths"]) {
  return {
    defaults: `${paths.fail2banDir}/jail.d/00-clp-addons.conf`,
    jails: `${paths.fail2banDir}/jail.d/clp-addons.local`,
    filter: `${paths.fail2banDir}/filter.d/${PANEL_JAIL}.conf`,
  };
}

function output(result: CommandResult): string {
  return commandOutput(result, 3);
}

// --- The panel's nginx -----------------------------------------------------

const OFF_RE = /^([ \t]*)access_log[ \t]+off[ \t]*;[ \t]*$/gm;
const MARK = "#clp-addons:login-log ";
const MARKED_RE = /^([ \t]*)#clp-addons:login-log (access_log[ \t]+off[ \t]*;)[ \t]*$/gm;
const BLOCK_RE = /^[ \t]*# clp-addons:login-log:start\n(?:.*\n)*?[ \t]*# clp-addons:login-log:end\n/gm;

/**
 * A regex for every spelling of `path` that PHP's rawurldecode turns back into
 * it, which is what Symfony's router matches. nginx's `~*` makes it ignore case.
 */
export function anySpelling(path: string): string {
  return [...path].map((char) => {
    const literal = /[A-Za-z0-9/]/.test(char) ? char : `\\${char}`;
    return `(?:${literal}|%${char.charCodeAt(0).toString(16).padStart(2, "0")})`;
  }).join("");
}

/** Symfony takes `/index.php` off the front as the base URL, so `/index.php/login/mfa` reaches the same route. */
function routeRe(path: string): string {
  return `(?:${anySpelling("/index.php")})?${anySpelling(path)}(?:\\?.*)?$`;
}

/**
 * The maps that name a failed login, and its log format. A failed login is a
 * POST to /login sent back to /login, a POST to /login/mfa answered with the
 * form again, or a 401 to a request that named a basic-auth user. The line
 * names the address that opened the connection, which is what nftables sees.
 */
function loginMaps(): string[] {
  return [
    `map "$request_method $status $request_uri" $clp_addons_login_form {`,
    `    default "";`,
    `    "~*^POST 302 ${routeRe("/login")}" password;`,
    `    "~*^POST 200 ${routeRe("/login/mfa")}" mfa;`,
    "}",
    "map $sent_http_location $clp_addons_login_back {",
    `    default "";`,
    `    "~*^(?:https?://[^/]+)?${routeRe("/login")}" 1;`,
    "}",
    `map "$clp_addons_login_form $clp_addons_login_back $status $remote_user" $clp_addons_login_failed {`,
    `    default "";`,
    `    "~^password 1 " password;`,
    `    "~^mfa " mfa;`,
    `    "~^\\S* \\S* 401 \\S" basic-auth;`,
    "}",
    "log_format clp_addons_login escape=none '$clp_addons_login_failed login failed from $realip_remote_addr';",
  ];
}

function syslogLog(tag: string): string {
  return `access_log syslog:server=unix:/dev/log,facility=authpriv,severity=notice,tag=${tag},nohostname clp_addons_login if=$clp_addons_login_failed;`;
}

/** What takes the place of the panel's http-level `access_log off;`. */
function loginLogBlock(indent: string): string {
  const lines = [`${MARK}access_log off;`, "# clp-addons:login-log:start", ...loginMaps(), syslogLog(LOG_TAG), "# clp-addons:login-log:end"];
  return lines.map((line) => `${indent}${line}\n`).join("");
}

export function withoutLoginLog(content: string): string {
  return content.replace(BLOCK_RE, "").replace(MARKED_RE, (_line, indent: string, directive: string) => `${indent}${directive}`);
}

/** The file with the block in place of its one `access_log off;`; null when it has none or several. */
export function withLoginLog(content: string): string | null {
  const upstream = withoutLoginLog(content);
  const found = [...upstream.matchAll(OFF_RE)];
  if (found.length !== 1) return null;
  const match = found[0]!;
  const end = match.index! + match[0].length + (upstream[match.index! + match[0].length] === "\n" ? 1 : 0);
  return `${upstream.slice(0, match.index)}${loginLogBlock(match[1]!)}${upstream.slice(end)}`;
}

const NO_ANCHOR = "the panel's nginx.conf has no single access_log off; line to log failed logins in place of";

function panelTarget(ctx: Context) {
  const conf = ctx.paths.panelConf;
  if (!conf || !existsSync(conf)) return null;
  const gid = ctx.paths.panelGid ?? panelUserGid();
  return {
    conf, uid: [ctx.paths.panelUid ?? panelUserUid() ?? ctx.paths.rootUid, ctx.paths.rootUid] as const,
    groups: [ctx.paths.rootGid, ...(gid === null ? [] : [gid])],
  };
}

function panelLogActive(ctx: Context): boolean | null {
  const target = panelTarget(ctx);
  if (!target) return null;
  const { content } = trustedVhost(target.conf, target.uid, target.groups);
  return withLoginLog(content) === content;
}

function applyLoginLog(enabled: boolean, options: LoginJailOptions = {}): boolean {
  const ctx = contextOf(options);
  const target = panelTarget(ctx);
  if (!target) return false;
  const wanted = (content: string) => enabled ? withLoginLog(content) ?? failAction(NO_ANCHOR) : withoutLoginLog(content);
  const current = readFileSync(target.conf, "utf8");
  if (wanted(current) === current) return false;
  const nginx = { nginx: "nginx", systemctl: "systemctl", config: target.conf, service: "clp-nginx" };
  return withNginxTransaction(null, nginx, (command, args) => ctx.run(command, args), (changes) => {
    const change = nginxFileChange(target.conf, null, target.uid, target.groups);
    if (change.backup.content === null) return;
    change.content = wanted(change.backup.content);
    changes.push(change);
  }).changed;
}

// --- The custom domain's vhost --------------------------------------------

const DOMAIN_LINE = "# clp-addons:login-log";
const DOMAIN_LINE_RE = /^[ \t]*access_log [^\n]*# clp-addons:login-log\n/gm;
const SERVER_NAME_RE = /^([ \t]*)server_name[ \t]+([^;\s]+)[^;]*;[ \t]*$/gm;

export function withoutDomainLog(content: string): string {
  return content.replace(BLOCK_RE, "").replace(DOMAIN_LINE_RE, "");
}

/**
 * CloudPanel's custom-domain vhost with the maps before its server block and
 * the log after its `server_name` and any Panel access lines; null when it
 * has no single server block.
 * The sites' nginx sees the client's own connection, where the panel sees only
 * this proxy's loopback one.
 */
export function withDomainLog(content: string): string | null {
  const upstream = withoutDomainLog(content);
  const names = [...upstream.matchAll(SERVER_NAME_RE)];
  if (names.length !== 1 || (upstream.match(/^[ \t]*server[ \t]*\{/gm) ?? []).length !== 1) return null;
  const at = afterPanelAccessLines(upstream, names[0]!.index! + names[0]![0].length + 1);
  const block = ["# clp-addons:login-log:start", ...loginMaps(), "# clp-addons:login-log:end", ""].join("\n");
  return `${block}${upstream.slice(0, at)}${names[0]![1]}${syslogLog(DOMAIN_TAG)} ${DOMAIN_LINE}\n${upstream.slice(at)}`;
}

export function customDomainName(content: string): string | null {
  const names = [...withoutDomainLog(content).matchAll(SERVER_NAME_RE)];
  return names.length === 1 ? names[0]![2]! : null;
}

/** Whether CloudPanel's custom-domain vhost lacks the failed-login log, read without the settings lock. */
export function domainLogMissing(options: LoginJailOptions = {}): boolean {
  try {
    const vhost = readDomainVhost(contextOf(options));
    const wanted = vhost === null ? null : withDomainLog(vhost);
    return wanted !== null && wanted !== vhost;
  } catch {
    return false;
  }
}

function readDomainVhost(ctx: Context): string | null {
  if (!existsSync(ctx.paths.domainVhost)) return null;
  return trustedVhost(ctx.paths.domainVhost, ctx.paths.rootUid).content;
}

/** The uid the sites' nginx workers run as, from its `user` line; nginx runs them as root on CloudPanel. */
function domainUid(ctx: Context): number | null {
  if (ctx.paths.domainUid !== null) return ctx.paths.domainUid;
  let user = "nobody";
  try {
    const match = /^[ \t]*user[ \t]+([^\s;]+)/m.exec(readFileSync(ctx.paths.sitesConf, "utf8"));
    if (match) user = match[1]!;
  } catch { return null; }
  if (user === "root") return 0;
  try {
    const line = readFileSync(ctx.paths.passwd, "utf8").split("\n").find((entry) => entry.startsWith(`${user}:`));
    const uid = Number.parseInt(line?.split(":")[2] ?? "", 10);
    return Number.isInteger(uid) ? uid : null;
  } catch { return null; }
}

function applyDomainLog(enabled: boolean, options: LoginJailOptions = {}): boolean {
  const ctx = contextOf(options);
  const current = readDomainVhost(ctx);
  if (current === null) return false;
  // A vhost this cannot place the log in is left as CloudPanel wrote it; the page says so.
  const wanted = (content: string) => enabled ? withDomainLog(content) ?? withoutDomainLog(content) : withoutDomainLog(content);
  if (wanted(current) === current) return false;
  const nginx = { nginx: "nginx", systemctl: "systemctl" };
  return withNginxTransaction(null, nginx, (command, args) => ctx.run(command, args), (changes) => {
    const change = nginxFileChange(ctx.paths.domainVhost, null, ctx.paths.rootUid);
    if (change.backup.content === null) return;
    change.content = wanted(change.backup.content);
    changes.push(change);
  }).changed;
}

// --- fail2ban's files ------------------------------------------------------

function sshPorts(config: Map<string, string>): string[] {
  const ports = [...config.entries()].filter(([key]) => key === "port" || key.startsWith("port#")).map(([, value]) => value);
  return ports.length ? ports : ["ssh"];
}

/** `sshd -T`, by lowercase key; ports repeat, so each `port` line is its own entry. */
function sshdConfig(ctx: Context): Map<string, string> {
  const result = ctx.run("sshd", ["-T"]);
  const config = new Map<string, string>();
  if (!result.ok) return config;
  let ports = 0;
  for (const line of result.stdout.split("\n")) {
    const [key = "", ...rest] = line.trim().split(/\s+/);
    if (!key) continue;
    config.set(key === "port" && ports++ ? `port#${ports}` : key, rest.join(" "));
  }
  return config;
}

function panelProxies(ctx: Context): string[] {
  return [...PRIVATE_PROXIES, ...cloudflareRanges(ctx.paths.cloudflareIps)];
}

function limits(): string[] {
  return [`maxretry = ${JAIL_LIMITS.maxretry}`, `findtime = ${JAIL_LIMITS.findtime}`, `bantime = ${JAIL_LIMITS.bantime}`];
}

/**
 * The three files, or null for one to remove. The `.local` sorts after the
 * operator's jail.local, so its `[sshd]` decides; the `[DEFAULT]` sorts before
 * it, so an operator's own ignoreip replaces the loopback default there.
 */
export function jailFiles(settings: LoginJailSettings, input: {
  panelUid: number | null; domainUid: number | null; proxies: string[]; sshPorts: string[];
}): {
  defaults: string | null; jails: string | null; filter: string | null;
} {
  if (!settings.panel && !settings.ssh) return { defaults: null, jails: null, filter: null };
  const sections: string[] = [];
  if (settings.panel && input.panelUid !== null) {
    sections.push([
      `[${PANEL_JAIL}]`,
      "enabled = true",
      `filter = ${PANEL_JAIL}`,
      // The panel's nginx runs as an ordinary account, and journald files that account's lines apart from the system's.
      "backend = systemd[journalflags=1]",
      `journalmatch = SYSLOG_IDENTIFIER=${LOG_TAG} _UID=${input.panelUid}`,
      `port = ${PANEL_PORT}`,
      "banaction = nftables-multiport",
      ...limits(),
      `ignoreip = %(known/ignoreip)s ${input.proxies.join(" ")}`,
    ].join("\n"));
  }
  if (settings.panel && input.domainUid !== null) {
    // A block here covers HTTPS for every site: nftables cannot tell which host a client asked for.
    sections.push([
      `[${DOMAIN_JAIL}]`,
      "enabled = true",
      `filter = ${PANEL_JAIL}`,
      "backend = systemd[journalflags=1]",
      `journalmatch = SYSLOG_IDENTIFIER=${DOMAIN_TAG} _UID=${input.domainUid}`,
      `port = ${DOMAIN_PORT}`,
      "banaction = nftables-multiport",
      ...limits(),
      `ignoreip = %(known/ignoreip)s ${input.proxies.join(" ")}`,
    ].join("\n"));
  }
  sections.push(settings.ssh
    ? ["[sshd]", "enabled = true", "backend = systemd", "banaction = nftables-multiport", `port = ${input.sshPorts.join(",")}`, ...limits()].join("\n")
    : "[sshd]\nenabled = false");
  return {
    defaults: `${HEADER}\n[DEFAULT]\nignoreip = 127.0.0.1/8 ::1\n`,
    jails: `${HEADER}\n${sections.join("\n\n")}\n`,
    filter: [
      HEADER,
      "[INCLUDES]",
      "before = common.conf",
      "[Definition]",
      "_daemon = clp_addons_(?:panel|domain)",
      "failregex = ^%(__prefix_line)s(?:password|mfa|basic-auth) login failed from <ADDR>$",
      "ignoreregex =",
      "",
    ].join("\n"),
  };
}

function wantedFiles(ctx: Context, settings: LoginJailSettings, sshd?: Map<string, string>): ReturnType<typeof jailFiles> {
  return jailFiles(settings, {
    panelUid: ctx.paths.panelUid ?? panelUserUid(),
    domainUid: domainUid(ctx),
    proxies: panelProxies(ctx),
    sshPorts: settings.ssh ? sshPorts(sshd ?? sshdConfig(ctx)) : [],
  });
}

/** Returns whether any file changed. */
function writeJailFiles(ctx: Context, settings: LoginJailSettings): boolean {
  const wanted = wantedFiles(ctx, settings);
  const paths = files(ctx.paths);
  const previous = new Map<string, string | null>();
  const put = (path: string, content: string | null) => writeOrRemove(path, content, { mode: 0o644 });
  for (const key of ["defaults", "jails", "filter"] as const) {
    const path = paths[key];
    const current = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (current === wanted[key]) continue;
    previous.set(path, current);
    put(path, wanted[key]);
  }
  if (!previous.size || wanted.jails === null) return previous.size > 0;
  const tested = ctx.run("fail2ban-client", ["-t"]);
  if (!tested.ok) {
    for (const [path, content] of previous) put(path, content);
    failAction(`fail2ban refused the jails: ${output(tested)}`);
  }
  return true;
}

// --- The service -----------------------------------------------------------

export function missingPackages(options: LoginJailOptions = {}): string[] {
  const { run } = contextOf(options);
  return LOGIN_JAIL_PACKAGES.filter((name) => !installedVersion(run, name));
}

/** Why the jails cannot run here now, or null: switched on, they would only be saved for later. */
export function loginJailsBlocked(options: LoginJailOptions = {}): string | null {
  if (missingPackages(options).length) return "fail2ban is not installed; install it under Failed logins first";
  return unitState(contextOf(options)).masked ? "fail2ban.service is masked" : null;
}

function unitState(ctx: Context): { enabled: boolean; active: boolean; masked: boolean } {
  const enabled = ctx.run("systemctl", ["is-enabled", "fail2ban"]).stdout.trim();
  const active = ctx.run("systemctl", ["is-active", "fail2ban"]).stdout.trim();
  return { enabled: enabled === "enabled", active: active === "active", masked: enabled.startsWith("masked") };
}

function runningJails(ctx: Context, result = ctx.run("fail2ban-client", ["status"])): string[] {
  const line = /Jail list:\s*(.*)$/m.exec(result.ok ? result.stdout : "");
  return line ? line[1]!.split(",").map((name) => name.trim()).filter(Boolean) : [];
}

function must(ctx: Context, command: string, args: string[]): void {
  const result = ctx.run(command, args);
  if (!result.ok) failAction(`${command} ${args.join(" ")} failed: ${output(result)}`);
}

/**
 * Puts fail2ban in the state the settings ask for. The first time it does,
 * it records the service as it was, and an SSH jail fail2ban already ran
 * stays on. With both jails off it puts the service back as recorded.
 */
export function applyLoginJails(settings: LoginJailSettings, before: Fail2banBefore | null, options: LoginJailOptions = {}): {
  before: Fail2banBefore | null; ssh: boolean; changed: boolean;
} {
  const ctx = contextOf(options);
  if (!settings.panel && !settings.ssh) {
    return { before: null, ssh: false, changed: releaseLoginJails(before, options) };
  }
  if (missingPackages(options).length) {
    const changed = applyLoginLog(false, options);
    return { before, ssh: settings.ssh, changed: applyDomainLog(false, options) || changed };
  }
  const state = unitState(ctx);
  if (state.masked) return { before, ssh: settings.ssh, changed: false };
  const recorded = before ?? { enabled: state.enabled, active: state.active };
  const wanted = { ...settings };
  if (before === null && state.active && runningJails(ctx).includes(SSH_JAIL)) wanted.ssh = true;
  let changed = applyLoginLog(wanted.panel, options);
  if (applyDomainLog(wanted.panel, options)) changed = true;
  const written = writeJailFiles(ctx, wanted);
  if (written || !state.active) {
    must(ctx, "systemctl", [state.active ? "reload" : "restart", "fail2ban"]);
    changed = true;
  }
  if (!state.enabled) must(ctx, "systemctl", ["enable", "fail2ban"]);
  return { before: recorded, ssh: wanted.ssh, changed };
}

/** Removes everything System Tweaks added and puts the service back as `before` says. */
export function releaseLoginJails(before: Fail2banBefore | null, options: LoginJailOptions = {}): boolean {
  const ctx = contextOf(options);
  let changed = applyLoginLog(false, options);
  if (applyDomainLog(false, options)) changed = true;
  if (writeJailFiles(ctx, { panel: false, ssh: false })) changed = true;
  if (!before) return changed;
  const state = unitState(ctx);
  if (before.active) {
    if (changed || !state.active) must(ctx, "systemctl", [state.active ? "reload" : "restart", "fail2ban"]);
  } else if (state.active) must(ctx, "systemctl", ["stop", "fail2ban"]);
  if (!before.enabled && state.enabled) must(ctx, "systemctl", ["disable", "fail2ban"]);
  return true;
}

export function installLoginJailPackages(options: LoginJailOptions = {}): void {
  const missing = missingPackages(options);
  if (missing.length) aptInstall(contextOf(options).run, missing);
}

// --- What the page shows ---------------------------------------------------

/** `fail2ban-client get <jail> banip --with-time`: `203.0.113.7 \t2026-11-04 11:18:24 + 3600 = 2026-11-04 12:18:24`. */
export function parseBans(jail: string, text: string): Ban[] {
  return text.split("\n").flatMap((line) => {
    const match = /^(\S+)\s+.*=\s*(.+?)\s*$/.exec(line.trim());
    return match && isIP(match[1]!) ? [{ jail, ip: match[1]!, until: match[2]! }] : [];
  });
}

export function sshLogin(config: Map<string, string>): SshLogin | null {
  if (!config.size) return null;
  return {
    password: config.get("passwordauthentication") === "yes",
    keyboard: config.get("usepam") === "yes" && config.get("kbdinteractiveauthentication") === "yes",
    rootLogin: config.get("permitrootlogin") ?? "",
  };
}

/** `details: false` leaves out who is banned and what sshd accepts, which take a command each. */
export function loginJailsStatus(
  options: LoginJailOptions = {},
  { details = true, config }: { details?: boolean; config?: Map<string, string> } = {},
): LoginJailsStatus {
  const ctx = contextOf(options);
  const problems: string[] = [];
  let panelLog: boolean | null = null;
  try { panelLog = panelLogActive(ctx); }
  catch (error) { problems.push(errorMessage(error)); }
  let customDomain: LoginJailsStatus["customDomain"] = null;
  try {
    const vhost = readDomainVhost(ctx);
    const name = vhost === null ? null : customDomainName(vhost);
    if (vhost !== null) {
      const wanted = withDomainLog(vhost);
      customDomain = { name: name ?? ctx.paths.domainVhost, logged: wanted === vhost, supported: wanted !== null };
    }
  } catch (error) { problems.push(errorMessage(error)); }
  const sshd = details ? sshLogin(config ?? sshdConfig(ctx)) : null;
  const missing = missingPackages(options);
  if (missing.includes("fail2ban")) {
    return { missing, service: "inactive", running: [], panelLog, customDomain, bans: [], sshd, problem: problems.join("; ") };
  }
  const state = unitState(ctx);
  const listed = state.active ? ctx.run("fail2ban-client", ["status"]) : null;
  const jailsUnknown = listed && !listed.ok ? `fail2ban did not say which jails it runs: ${output(listed)}` : "";
  const running = listed ? runningJails(ctx, listed).filter((name) => (LOGIN_JAILS as readonly string[]).includes(name)) : [];
  const bans = (details ? running : []).flatMap((jail) => {
    const result = ctx.run("fail2ban-client", ["get", jail, "banip", "--with-time"]);
    return result.ok ? parseBans(jail, result.stdout) : [];
  });
  return {
    missing, service: state.masked ? "masked" : state.active ? "active" : "inactive", running, panelLog, customDomain, bans, sshd,
    problem: problems.join("; "), ...(jailsUnknown && { jailsUnknown }),
  };
}

/** How the files on the server differ from the settings: `stale` for a jail that is on, `leftover` for one that is off. */
function fileDrift(ctx: Context, settings: LoginJailSettings, status: LoginJailsStatus, config: Map<string, string>): Pick<LoginJailsStatus, "stale" | "leftover"> {
  const paths = files(ctx.paths);
  const jails = regularText(paths.jails) ?? "";
  const logged = [ctx.paths.panelConf, ctx.paths.domainVhost].some((path) => path && regularText(path)?.includes("clp-addons:login-log"));
  const none = !settings.panel && !settings.ssh;
  const panel = !settings.panel && (logged || jails.includes("[clp-addons-") || (none && Object.values(paths).some(present)));
  const ssh = !settings.ssh && /^\[sshd\]\nenabled = true$/m.test(jails);
  const applies = !none && !status.missing.length && status.service !== "masked";
  const wanted = applies ? wantedFiles(ctx, settings, config) : null;
  const stale = wanted !== null && (["defaults", "jails", "filter"] as const).some((key) => regularText(paths[key]) !== wanted[key]);
  return { ...(stale && { stale }), ...((panel || ssh) && { leftover: { ...(panel && { panel }), ...(ssh && { ssh }) } }) };
}

export function unban(body: Record<string, unknown>, options: LoginJailOptions = {}): void {
  const { jail, ip } = body;
  if (!(LOGIN_JAILS as readonly unknown[]).includes(jail)) failAction(`jail must be one of ${LOGIN_JAILS.join(", ")}`);
  if (typeof ip !== "string" || !isIP(ip)) failAction("ip must be an IPv4 or IPv6 address");
  const result = contextOf(options).run("fail2ban-client", ["set", jail as string, "unbanip", ip]);
  if (!result.ok) failAction(`fail2ban could not unban ${ip}: ${output(result)}`);
}

interface Settings {
  /** fail2ban jails for the panel login and for SSH. */
  loginJails: LoginJailSettings;
  /** fail2ban.service before System Tweaks first started it, which turning both jails off puts back. */
  fail2banBefore: Fail2banBefore | null;
}

type Options = { loginJails?: LoginJailOptions; now?: () => number };

/** Applies the jails `wanted` asks for and saves what fail2ban was before them; returns whether fail2ban changed. */
function settle(ctx: TweakContext<Settings, Options>, wanted: Settings, options = ctx.options.loginJails): boolean {
  const applied = applyLoginJails(wanted.loginJails, wanted.fail2banBefore, options);
  const next = { loginJails: { ...wanted.loginJails, ssh: applied.ssh }, fail2banBefore: applied.before };
  const saved = { loginJails: ctx.settings.loginJails, fail2banBefore: ctx.settings.fail2banBefore };
  if (JSON.stringify(next) !== JSON.stringify(saved)) ctx.save(next);
  return applied.changed;
}

function loginJailsOrError(settings: LoginJailSettings, options: LoginJailOptions = {}): (LoginJailsStatus & LoginJailSettings) | { error: string } {
  try {
    const ctx = contextOf(options);
    const config = sshdConfig(ctx);
    const status = loginJailsStatus(options, { config });
    return { ...status, ...fileDrift(ctx, settings, status, config), ...settings };
  }
  catch (error) { return { error: errorMessage(error) }; }
}

/** The panel and SSH jails; the page has its own card for them. */
export const LOGIN_JAILS_TWEAK = tweak<Settings, Options, { loginJails: ReturnType<typeof loginJailsOrError> }>()({
  defaults: { loginJails: { panel: true, ssh: false }, fail2banBefore: null },
  read(stored, settings) {
    const jails = (stored.loginJails ?? {}) as Record<string, unknown>;
    if (jails.panel === false) settings.loginJails.panel = false;
    if (jails.ssh === true) settings.loginJails.ssh = true;
    const before = stored.fail2banBefore as Record<string, unknown> | null | undefined;
    if (typeof before?.enabled === "boolean" && typeof before.active === "boolean") {
      settings.fail2banBefore = { enabled: before.enabled, active: before.active };
    }
  },
  state: ({ options, settings }) => ({ loginJails: loginJailsOrError(settings.loginJails, options.loginJails) }),
  verbs: {
    async "set-login-jails"(ctx) {
      const body = await ctx.body();
      const named = (["panel", "ssh"] as const).filter((key) => body[key] !== undefined);
      if (!named.length) failAction("no jail was named");
      for (const key of named) if (typeof body[key] !== "boolean") failAction(`${key} must be true or false`);
      await ctx.locked((locked) => {
        settle(locked, { ...locked.settings, loginJails: { ...locked.settings.loginJails, ...Object.fromEntries(named.map((key) => [key, body[key] as boolean])) } });
      }, { verb: "set-login-jails", values: named.map((key) => body[key]) });
      return ctx.state();
    },
    // One deadline for the install and the state read that answers it, which
    // the gateway's timeout is sized from.
    async "install-fail2ban"(ctx) {
      const now = ctx.options.now ?? Date.now;
      const run = withDeadline(ctx.options.loginJails?.run ?? systemRun, now() + INSTALL_DEADLINE_MS, now, "fail2ban");
      const loginJails = { ...ctx.options.loginJails, run };
      await ctx.locked((locked) => {
        // Not there before, so not running before: switching the jails off stops and disables it.
        const before = locked.settings.fail2banBefore ?? (installedVersion(run, "fail2ban") ? null : { enabled: false, active: false });
        installLoginJailPackages(loginJails);
        settle(locked, { loginJails: locked.settings.loginJails, fail2banBefore: before }, loginJails);
      });
      return ctx.state({ loginJails });
    },
    async unban(ctx) {
      unban(await ctx.body(), ctx.options.loginJails);
      return ctx.state();
    },
  },
  // Both jails, which is safer than the defaults: Lock settings never leaves one off.
  lockOn: {
    verb: "set-login-jails",
    // Jails without fail2ban are only saved for later, which the lock would call on.
    blocked: (options) => loginJailsBlocked(options.loginJails),
    run: (ctx) => { settle(ctx, { ...ctx.settings, loginJails: { ...ctx.settings.loginJails, panel: true, ssh: true } }); },
  },
  raise: (settings, defaults) => ({
    loginJails: { panel: settings.loginJails.panel || defaults.loginJails.panel, ssh: settings.loginJails.ssh || defaults.loginJails.ssh },
  }),
  repair: {
    upkeep: { label: null, locked: true, run: (ctx) => settle(ctx, ctx.settings) && "login jails restored" },
  },
  withdraw: {
    run: ({ options, settings, save }) => {
      releaseLoginJails(settings.fail2banBefore, options.loginJails);
      if (settings.fail2banBefore) save({ fail2banBefore: null });
    },
  },
  restore: { run: (ctx) => { settle(ctx, ctx.settings); } },
});
