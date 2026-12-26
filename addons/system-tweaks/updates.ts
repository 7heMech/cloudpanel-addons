/**
 * Automatic updates through the distro's own `unattended-upgrades`.
 *
 * System Tweaks writes one apt drop-in under `/etc/apt/apt.conf.d`, named to
 * sort after the distro's `20auto-upgrades` and `50unattended-upgrades`, so it
 * adds origins to their lists and wins their scalars while leaving every later
 * operator file the last word. For sub-daily schedules (`hourly` and `6h`) it
 * also writes systemd drop-ins for `apt-daily.timer` and
 * `apt-daily-upgrade.timer`; for `daily` or when switched off those drop-ins
 * are removed so the distro's own schedule applies. What the page reports is
 * read back from `apt-config dump` and `apt-cache policy`, never from what
 * this file meant to say.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync } from "node:fs";
import { compareAscii } from "../../lib/compare";
import { systemTimezone } from "../../lib/timezone";
import { basename, dirname, join } from "node:path";
import { failAction } from "../../lib/action";
import { commandOutput } from "../../lib/command";
import { writeFileAtomic, writeOrRemove } from "../../lib/atomic-write";
import { SYSTEMD_DIR } from "../../lib/paths";
import { present } from "../../lib/trusted-file";
import { aptInstall, installedVersion, systemRun, withDeadline, type Run } from "../../lib/apt";
import { INSTALL_DEADLINE_MS } from "./limits";
import { tweak } from "./tweak";
import type { UploadProgressOptions } from "./upload-progress";

/**
 * CloudPanel's apt repository for each architecture: the origin its Release
 * names, and the CDN host that serves it. Debian 13's Release has no Origin,
 * so there the host is all that tells it apart.
 */
const CLOUDPANEL_REPOS: Record<string, { origin: string; site: string }> = {
  x64: { origin: "packages-v1.cloudpanel.io", site: "d17k9fuiwb52nc.cloudfront.net" },
  arm64: { origin: "packages-arm-v1.cloudpanel.io", site: "d2xpdm4jldf31f.cloudfront.net" },
};
const MARKER = "// Managed by clp-addons System Tweaks. Switching automatic updates off there removes this file.";
const TIMER_MARKER = "# Managed by clp-addons System Tweaks. Switching automatic updates off there removes this file.";
const TIMER_DROP_IN_NAME = "52clp-addons.conf";
const TIMERS = ["apt-daily.timer", "apt-daily-upgrade.timer"];

export type UpdateSchedule = "hourly" | "6h" | "daily";
export const UPDATE_SCHEDULES = ["hourly", "6h", "daily"] as const;
export const SCHEDULE_ERROR = "schedule must be hourly, 6h or daily";

export function validUpdateSchedule(value: unknown): value is UpdateSchedule {
  return typeof value === "string" && (UPDATE_SCHEDULES as readonly string[]).includes(value);
}

/** What the operator chose. PHP and the distro's security origin are always in. */
export interface UpdateSettings {
  enabled: boolean;
  schedule: UpdateSchedule;
  nginx: boolean;
  database: boolean;
  panel: boolean;
  reboot: boolean;
  /** `now`, right after the run, or a 24-hour `HH:MM`. */
  rebootTime: string;
}

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  enabled: false,
  schedule: "hourly",
  nginx: true,
  database: false,
  panel: false,
  reboot: false,
  rebootTime: "now",
};

export const UPDATE_SETTING_KEYS = ["enabled", "nginx", "database", "panel", "reboot"] as const;

export const REBOOT_TIME_ERROR = "rebootTime must be now or HH:MM (00:00–23:59)";

export function validRebootTime(value: unknown): value is string {
  return value === "now" || (typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value));
}

interface UpdatesPaths {
  aptConfDir: string;
  aptConf: string;
  dropIn: string;
  systemdDir: string;
  rebootRequired: string;
  logFile: string;
  osRelease: string;
}

const DEFAULT_UPDATES_PATHS: UpdatesPaths = {
  aptConfDir: "/etc/apt/apt.conf.d",
  aptConf: "/etc/apt/apt.conf",
  dropIn: "/etc/apt/apt.conf.d/52clp-addons-unattended-upgrades",
  systemdDir: SYSTEMD_DIR,
  rebootRequired: "/var/run/reboot-required",
  logFile: "/var/log/unattended-upgrades/unattended-upgrades.log",
  osRelease: "/etc/os-release",
};

export interface UpdatesOptions {
  paths?: Partial<UpdatesPaths>;
  run?: Run;
  /** As `process.arch` names it; picks CloudPanel's repository for the drop-in. */
  arch?: string;
}

export interface CoverageRow {
  name: string;
  detail: string;
  /** Whether unattended-upgrades would install from it: every, none or some of its components. */
  covered: "all" | "none" | "some";
}

export interface LastRun {
  /** As the log wrote it, in the server's local time. */
  at: string;
  outcome: "upgraded" | "nothing" | "failed" | "unknown";
  packages: string[];
  message: string;
}

export interface UpdatesStatus {
  installed: boolean;
  version: string;
  /** The distro's own name for itself, `Debian` or `Ubuntu`, and its codename. */
  distro: { id: string; codename: string };
  /** System Tweaks' drop-in is in place. */
  managed: boolean;
  /** On in the settings, but its files are missing or differ from them. */
  stale?: true;
  /** Off in the settings, but some of its files are still there. */
  leftover?: true;
  /** Why apt's configuration could not be read; `enabled` is then false. */
  configUnknown?: string;
  /** unattended-upgrades will actually run. */
  enabled: boolean;
  /** The file that turns it on when System Tweaks does not, such as `20auto-upgrades`. */
  outsideSource: string;
  /** A file after System Tweaks' that turns it back off. */
  overriddenBy: string;
  listsUpdated: boolean;
  reboot: boolean;
  rebootTime: string;
  /** Off when apt is set to skip the reboot while someone is logged in. */
  rebootWithUsers: boolean;
  timezone: string;
  timer: { state: string; next: string };
  coverage: CoverageRow[];
  lastRun: LastRun | null;
  rebootRequired: { since: string; packages: string[] } | null;
}

interface Context {
  paths: UpdatesPaths;
  run: Run;
}

function contextOf(options: UpdatesOptions): Context {
  return {
    paths: { ...DEFAULT_UPDATES_PATHS, ...options.paths },
    run: options.run ?? systemRun,
  };
}

// --- reading apt's own view ------------------------------------------------

/** `apt-config dump` as a map; list items (`Key:: "v"`) collect under `Key`. */
export function parseAptConfig(dump: string): Map<string, string[]> {
  const config = new Map<string, string[]>();
  for (const line of dump.split("\n")) {
    const match = /^(\S+?)(::)? "(.*)";$/.exec(line.trim());
    if (!match) continue;
    const [, key, list, value] = match as unknown as [string, string, string | undefined, string];
    if (list) config.set(key, [...(config.get(key) ?? []), value]);
    else config.set(key, [value]);
  }
  return config;
}

function scalar(config: Map<string, string[]>, key: string): string {
  return config.get(key)?.at(-1) ?? "";
}

function truthy(value: string): boolean {
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/** Every pattern unattended-upgrades will allow, the legacy `Allowed-Origins` included, as it converts them. */
export function allowedPatterns(config: Map<string, string[]>): string[] {
  const legacy = (config.get("Unattended-Upgrade::Allowed-Origins") ?? []).map((entry) => {
    const parts = /(?<!\\):/.test(entry) ? entry.split(/(?<!\\):/) : entry.trim().split(/\s+/);
    const [id = "", codename = ""] = parts.map((part) => part.replace(/\\:/g, ":"));
    return `o=${id},a=${codename}`;
  });
  return [...legacy, ...(config.get("Unattended-Upgrade::Origins-Pattern") ?? [])];
}

interface AptSource {
  origin: string;
  label: string;
  archive: string;
  codename: string;
  component: string;
  site: string;
}

/** The package indexes `apt-cache policy` lists, with their Release fields. */
export function parsePolicy(output: string): AptSource[] {
  const sources: AptSource[] = [];
  const lines = output.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^Pinned packages:/.test(lines[i]!)) break;
    if (!/^\s*-?\d+\s+\S+:\/\/\S+\s+\S+/.test(lines[i]!)) continue;
    const release = /^\s+release (.*)$/.exec(lines[i + 1] ?? "")?.[1];
    if (release === undefined) continue;
    const fields: Record<string, string> = {};
    for (const part of release.split(",")) {
      const eq = part.indexOf("=");
      if (eq > 0) fields[part.slice(0, eq)] = part.slice(eq + 1);
    }
    const site = /^\s+origin (.*)$/.exec(lines[i + 2] ?? "")?.[1]?.trim() ?? "";
    sources.push({
      origin: fields.o ?? "",
      label: fields.l ?? "",
      archive: fields.a ?? "",
      codename: fields.n ?? "",
      component: fields.c ?? "",
      site,
    });
  }
  return sources;
}

function matchCharClass(ch: string, pattern: string, start: number, end: number, negated: boolean): boolean {
  const code = ch.charCodeAt(0);
  let matched = false;
  for (let k = start; k < end; k++) {
    if (k + 2 < end && pattern[k + 1] === "-") {
      if (code >= pattern.charCodeAt(k) && code <= pattern.charCodeAt(k + 2)) {
        matched = true;
        break;
      }
      k += 2;
    } else if (pattern[k] === ch) {
      matched = true;
      break;
    }
  }
  return negated ? !matched : matched;
}

/** Python's `fnmatch.fnmatchcase`, which is what unattended-upgrades matches with on Linux. */
export function fnmatch(value: string, pattern: string): boolean {
  let vi = 0;
  let pi = 0;
  let starPi = -1;
  let starVi = 0;

  while (vi < value.length) {
    const p = pi < pattern.length ? pattern[pi] : undefined;
    if (p === "*") {
      starPi = pi++;
      starVi = vi;
    } else if (p === "?") {
      pi++;
      vi++;
    } else if (p === "[") {
      let j = pi + 1;
      const negated = j < pattern.length && pattern[j] === "!";
      if (negated) j++;
      const setStart = j;
      if (j < pattern.length && pattern[j] === "]") j++;
      const end = pattern.indexOf("]", j);
      if (end < 0) {
        if (value[vi] === "[") {
          pi++;
          vi++;
        } else if (starPi !== -1) {
          pi = starPi + 1;
          vi = ++starVi;
        } else {
          return false;
        }
      } else if (matchCharClass(value[vi]!, pattern, setStart, end, negated)) {
        pi = end + 1;
        vi++;
      } else if (starPi !== -1) {
        pi = starPi + 1;
        vi = ++starVi;
      } else {
        return false;
      }
    } else if (p !== undefined && p === value[vi]) {
      pi++;
      vi++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      vi = ++starVi;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

const MATCH_FIELDS: Record<string, keyof AptSource> = {
  o: "origin", origin: "origin", l: "label", label: "label", a: "archive", suite: "archive", archive: "archive",
  c: "component", component: "component", site: "site", n: "codename", codename: "codename",
};

/** unattended-upgrades' `match_whitelist_string`, with its `${distro_id}` and `${distro_codename}`. */
function matchesPattern(pattern: string, source: AptSource, distro: { id: string; codename: string }): boolean {
  const text = pattern.trim();
  if (!text) return false;
  for (const token of text.replace(/\\,/g, "%2C").split(",")) {
    const eq = token.indexOf("=");
    if (eq < 0) return false;
    const what = token.slice(0, eq).trim();
    const value = token.slice(eq + 1).trim().replace(/%2C/g, ",")
      .replaceAll("${distro_id}", distro.id).replaceAll("${distro_codename}", distro.codename);
    const field = MATCH_FIELDS[what];
    if (!field || !fnmatch(source[field], value)) return false;
  }
  return true;
}

function fromCloudPanel(source: AptSource): boolean {
  return Object.values(CLOUDPANEL_REPOS).some((repo) => source.origin === repo.origin || source.site === repo.site);
}

function sourceName(source: AptSource): { key: string; name: string; detail: string } {
  if (fromCloudPanel(source)) {
    const component = source.component;
    if (component.startsWith("php-")) return { key: "cp:php", name: "CloudPanel PHP", detail: "" };
    if (component === "main") return { key: "cp:main", name: "CloudPanel", detail: "main" };
    if (component === "nginx") return { key: "cp:nginx", name: "Nginx", detail: "nginx" };
    if (/^(percona|mysql|mariadb)/.test(component)) return { key: `cp:${component}`, name: "MySQL", detail: component };
    if (component.startsWith("varnish")) return { key: `cp:${component}`, name: "Varnish", detail: component };
    if (component === "proftpd") return { key: "cp:proftpd", name: "ProFTPD", detail: component };
    return { key: `cp:${component}`, name: component, detail: component };
  }
  // Ubuntu gives every pocket the release's codename and names the pocket in
  // the archive; Debian names it in the codename and gives the archive a role.
  const suite = source.archive.startsWith(source.codename) ? source.archive : source.codename || source.archive;
  return { key: `${source.origin}|${suite}`, name: `${source.origin || source.site} ${suite}`.trim(), detail: "" };
}

/** Each repository, grouped the way an operator thinks of it, and whether it is covered. */
export function coverageOf(sources: AptSource[], patterns: string[], distro: { id: string; codename: string }): CoverageRow[] {
  const groups = new Map<string, { name: string; detail: string; components: Set<string>; covered: number; total: number }>();
  const seen = new Set<string>();
  for (const source of sources) {
    const id = `${source.origin}|${source.site}|${source.archive}|${source.codename}|${source.component}|${source.label}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const { key, name, detail } = sourceName(source);
    const group = groups.get(key) ?? { name, detail, components: new Set<string>(), covered: 0, total: 0 };
    group.components.add(source.component);
    group.total++;
    if (patterns.some((pattern) => matchesPattern(pattern, source, distro))) group.covered++;
    groups.set(key, group);
  }
  const rank = (key: string) => ["cp:php", "cp:nginx", "cp:main"].indexOf(key) + 1 || (key.startsWith("cp:") ? 4 : 5);
  return [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b)).map(([key, group]) => ({
    name: group.name,
    detail: key === "cp:php"
      ? [...group.components].map((component) => component.slice(4)).sort(compareVersions).join(", ")
      : group.detail || [...group.components].filter(Boolean).sort(byComponent).join(", "),
    covered: group.covered === 0 ? "none" : group.covered === group.total ? "all" : "some",
  }));
}

// Debian's and Ubuntu's own order, so main always comes first.
const COMPONENT_ORDER = ["main", "restricted", "universe", "multiverse", "contrib", "non-free", "non-free-firmware"];

function byComponent(a: string, b: string): number {
  const rank = (component: string) => (COMPONENT_ORDER.indexOf(component) + 1) || COMPONENT_ORDER.length + 1;
  return rank(a) - rank(b) || compareAscii(a, b);
}

function compareVersions(a: string, b: string): number {
  const [aMajor = 0, aMinor = 0] = a.split(".").map(Number);
  const [bMajor = 0, bMinor = 0] = b.split(".").map(Number);
  return aMajor - bMajor || aMinor - bMinor;
}

function distroOf(ctx: Context): { id: string; codename: string } {
  let text = "";
  try { text = readFileSync(ctx.paths.osRelease, "utf8"); } catch {}
  const field = (name: string) => new RegExp(`^${name}=(["']?)([^"'\\n]*)\\1$`, "m").exec(text)?.[2] ?? "";
  const raw = field("ID");
  const release = { id: raw === "debian" ? "Debian" : raw === "ubuntu" ? "Ubuntu" : raw, codename: field("VERSION_CODENAME") };
  if (release.id && release.codename) return release;
  const id = ctx.run("lsb_release", ["-i", "-s"]);
  const codename = ctx.run("lsb_release", ["-c", "-s"]);
  return id.ok && codename.ok && id.stdout.trim() ? { id: id.stdout.trim(), codename: codename.stdout.trim() } : release;
}

/** The pattern for the distro's own security pocket, which Debian and Ubuntu label differently. */
function securityPattern(distroId: string): string | null {
  if (distroId === "Debian") return "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";
  if (distroId === "Ubuntu") return "origin=Ubuntu,archive=${distro_codename}-security";
  return null;
}

/**
 * Each CloudPanel component is matched twice: by origin, and by CDN host for
 * a Release without one, as on Debian 13.
 */
export function dropInFor(settings: UpdateSettings, distroId: string, arch: string = process.arch): string {
  if (!validUpdateSchedule(settings.schedule)) failAction(SCHEDULE_ERROR);
  if (!validRebootTime(settings.rebootTime)) failAction(REBOOT_TIME_ERROR);
  const periodic = settings.schedule === "daily" ? "1" : "always";
  const repo = CLOUDPANEL_REPOS[arch] ?? CLOUDPANEL_REPOS.x64!;
  const cloudpanel = (component: string) => [`origin=${repo.origin}`, `site=${repo.site}`]
    .map((match) => `${match},codename=\${distro_codename},component=${component}`);
  const patterns = [
    securityPattern(distroId),
    ...cloudpanel("php-*"),
    ...(settings.nginx ? cloudpanel("nginx") : []),
    ...(settings.database ? ["percona-*", "mysql-*", "mariadb-*"].flatMap(cloudpanel) : []),
    ...(settings.panel ? cloudpanel("main") : []),
  ].filter((pattern): pattern is string => pattern !== null);
  return [
    MARKER,
    `APT::Periodic::Update-Package-Lists "${periodic}";`,
    `APT::Periodic::Unattended-Upgrade "${periodic}";`,
    "Unattended-Upgrade::Origins-Pattern {",
    ...patterns.map((pattern) => `\t"${pattern}";`),
    "};",
    `Unattended-Upgrade::Automatic-Reboot "${settings.reboot ? "true" : "false"}";`,
    `Unattended-Upgrade::Automatic-Reboot-Time "${settings.rebootTime}";`,
    "",
  ].join("\n");
}

/** Every apt config file in the order apt reads them, the main file first. */
function configFiles(ctx: Context): string[] {
  const files = existsSync(ctx.paths.aptConf) ? [ctx.paths.aptConf] : [];
  if (!existsSync(ctx.paths.aptConfDir)) return files;
  // apt reads only names made of these characters, in byte order.
  const parts = readdirSync(ctx.paths.aptConfDir).filter((name) => /^[A-Za-z0-9_.-]+$/.test(name) && !name.endsWith(".dpkg-old")
    && !name.endsWith(".dpkg-dist") && !name.endsWith(".ucf-dist") && !name.endsWith(".disabled")).sort();
  return [...files, ...parts.map((name) => join(ctx.paths.aptConfDir, name))];
}

function periodicValues(path: string): string[] {
  let text = "";
  try {
    if (!statSync(path).isFile()) return [];
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(\/\/|#).*$/gm, "");
  return [...stripped.matchAll(/APT::Periodic::Unattended-Upgrade\s+"([^"]*)"/g)].map((match) => match[1]!);
}

/** Who has the last word on `APT::Periodic::Unattended-Upgrade`, besides this addon. */
function periodicSources(ctx: Context): { outside: string; overriddenBy: string } {
  let outside = "";
  let outsideOn = false;
  let overriddenBy = "";
  let afterOurs = false;
  for (const file of configFiles(ctx)) {
    if (file === ctx.paths.dropIn) { afterOurs = true; continue; }
    for (const value of periodicValues(file)) {
      const on = value !== "" && value !== "0";
      outside = basename(file);
      outsideOn = on;
      if (afterOurs) overriddenBy = on ? "" : basename(file);
    }
  }
  return { outside: outsideOn ? outside : "", overriddenBy };
}

function lastRunIn(text: string): LastRun | null {
  const start = text.lastIndexOf("Starting unattended upgrades script");
  if (start < 0) return null;
  const lineStart = text.lastIndexOf("\n", start) + 1;
  const run = text.slice(lineStart).split("\n");
  const at = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(run[0] ?? "")?.[1] ?? "";
  const packages = run.map((line) => /Packages that will be upgraded: (.*)$/.exec(line)?.[1])
    .filter((list): list is string => Boolean(list)).flatMap((list) => list.trim().split(/\s+/));
  const errors = run.filter((line) => / ERROR /.test(line)).map((line) => line.replace(/^.*? ERROR /, ""));
  if (errors.length) return { at, outcome: "failed", packages, message: [...new Set(errors)].join("\n") };
  if (run.some((line) => line.includes("All upgrades installed"))) return { at, outcome: "upgraded", packages, message: "" };
  if (run.some((line) => line.includes("No packages found that can be upgraded unattended"))) {
    return { at, outcome: "nothing", packages: [], message: "" };
  }
  return { at, outcome: "unknown", packages, message: "" };
}

/** The last run in the log, or in the month before it when logrotate has just emptied it. */
function lastRun(ctx: Context): LastRun | null {
  try {
    const current = lastRunIn(readFileSync(ctx.paths.logFile, "utf8"));
    if (current) return current;
  } catch {}
  try {
    return lastRunIn(new TextDecoder().decode(Bun.gunzipSync(readFileSync(`${ctx.paths.logFile}.1.gz`))));
  } catch {
    return null;
  }
}

function rebootRequired(ctx: Context): UpdatesStatus["rebootRequired"] {
  let since: Date;
  try {
    since = lstatSync(ctx.paths.rebootRequired).mtime;
  } catch {
    return null;
  }
  let packages: string[] = [];
  try {
    packages = [...new Set(readFileSync(`${ctx.paths.rebootRequired}.pkgs`, "utf8").split("\n").map((line) => line.trim()).filter(Boolean))];
  } catch {}
  return { since: since.toISOString(), packages };
}

function timersEnabled(ctx: Context): string {
  const states = TIMERS.map((timer) => ctx.run("systemctl", ["is-enabled", timer]).stdout.trim() || "missing");
  return states.find((value) => value !== "enabled" && value !== "static") ?? "enabled";
}

function nextRun(ctx: Context): string {
  const next = ctx.run("systemctl", ["show", "apt-daily-upgrade.timer", "-p", "NextElapseUSecRealtime", "--value"]).stdout.trim();
  return next === "n/a" ? "" : next;
}

function packageVersion(ctx: Context): string {
  return installedVersion(ctx.run, "unattended-upgrades");
}

export function unattendedUpgradesInstalled(options: UpdatesOptions = {}): boolean {
  return packageVersion(contextOf(options)) !== "";
}

function managed(ctx: Context): boolean {
  try {
    return readFileSync(ctx.paths.dropIn, "utf8").startsWith(MARKER);
  } catch {
    return false;
  }
}

function switchState(ctx: Context) {
  const version = packageVersion(ctx);
  const dump = ctx.run("apt-config", ["dump"]);
  const config = parseAptConfig(dump.ok ? dump.stdout : "");
  const periodic = scalar(config, "APT::Periodic::Unattended-Upgrade");
  const timers = timersEnabled(ctx);
  const enabled = version !== "" && periodic !== "" && periodic !== "0"
    && scalar(config, "APT::Periodic::Enable") !== "0" && timers === "enabled";
  return { version, config, timers, enabled, configUnknown: dump.ok ? "" : commandOutput(dump) || "apt-config dump failed" };
}

/** Only whether updates are on, without the slow reading of the package lists. */
export function updatesSwitch(options: UpdatesOptions = {}): Pick<UpdatesStatus, "installed" | "enabled"> {
  const { version, enabled } = switchState(contextOf(options));
  return { installed: version !== "", enabled };
}

function filesDiffer(ctx: Context, settings: UpdateSettings, distroId: string, arch: UpdatesOptions["arch"]): boolean {
  if (!settings.enabled) return [ctx.paths.dropIn, ...TIMERS.map((timer) => timerDropInPath(ctx, timer))].some(present);
  return readOptional(ctx.paths.dropIn) !== dropInFor(settings, distroId, arch)
    || TIMERS.some((timer) => readOptional(timerDropInPath(ctx, timer)) !== timerDropInFor(timer, settings.schedule));
}

/** `settings` also compares the files with what they ask for. */
export function updatesStatus(options: UpdatesOptions = {}, settings?: UpdateSettings): UpdatesStatus {
  const ctx = contextOf(options);
  const { version, config, timers, enabled, configUnknown } = switchState(ctx);
  const distro = distroOf(ctx);
  const sources = periodicSources(ctx);
  const policy = ctx.run("apt-cache", ["policy"]);
  const lists = scalar(config, "APT::Periodic::Update-Package-Lists");
  return {
    installed: version !== "",
    version,
    distro,
    managed: managed(ctx),
    ...(settings && version !== "" && filesDiffer(ctx, settings, distro.id, options.arch)
      && (settings.enabled ? { stale: true as const } : { leftover: true as const })),
    enabled,
    ...(configUnknown && { configUnknown }),
    outsideSource: sources.outside,
    overriddenBy: sources.overriddenBy,
    listsUpdated: lists !== "" && lists !== "0",
    reboot: truthy(scalar(config, "Unattended-Upgrade::Automatic-Reboot")),
    rebootTime: scalar(config, "Unattended-Upgrade::Automatic-Reboot-Time"),
    rebootWithUsers: scalar(config, "Unattended-Upgrade::Automatic-Reboot-WithUsers") === ""
      || truthy(scalar(config, "Unattended-Upgrade::Automatic-Reboot-WithUsers")),
    timezone: systemTimezone(),
    timer: { state: timers, next: nextRun(ctx) },
    coverage: coverageOf(policy.ok ? parsePolicy(policy.stdout) : [], allowedPatterns(config), distro),
    lastRun: lastRun(ctx),
    rebootRequired: rebootRequired(ctx),
  };
}

/**
 * The effective reboot policy, so a first switch-on keeps what the operator
 * had. A time this cannot express, such as `+15`, becomes right after the run.
 */
export function effectiveReboot(options: UpdatesOptions = {}): Pick<UpdateSettings, "reboot" | "rebootTime"> {
  const ctx = contextOf(options);
  const dump = ctx.run("apt-config", ["dump"]);
  const config = parseAptConfig(dump.ok ? dump.stdout : "");
  const time = scalar(config, "Unattended-Upgrade::Automatic-Reboot-Time");
  return { reboot: truthy(scalar(config, "Unattended-Upgrade::Automatic-Reboot")), rebootTime: validRebootTime(time) ? time : "now" };
}

// --- changing it -------------------------------------------------------------

function readOptional(path: string): string | null {
  try {
    return String(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function timerDropInPath(ctx: Context, timer: string): string {
  return join(ctx.paths.systemdDir, `${timer}.d`, TIMER_DROP_IN_NAME);
}

function timerDropInFor(timer: string, schedule: UpdateSchedule): string | null {
  if (schedule === "daily") return null;
  const calendar = timer === "apt-daily.timer"
    ? (schedule === "hourly" ? "hourly" : "0/6:00")
    : (schedule === "hourly" ? "*:20" : "0/6:20");
  return [
    TIMER_MARKER,
    "[Timer]",
    "OnCalendar=",
    `OnCalendar=${calendar}`,
    "RandomizedDelaySec=15m",
    "",
  ].join("\n");
}

function writeOrRemoveTimerDropIn(path: string, content: string | null): void {
  if (content === null) {
    rmSync(path, { force: true });
    try { rmdirSync(dirname(path)); } catch {}
  } else {
    writeFileAtomic(path, content, { mode: 0o644, createParent: true });
  }
}

/** Returns the timers this enabled, which switching off disables again. */
export function applyUpdates(settings: UpdateSettings, enabledTimers: string[], options: UpdatesOptions = {}): {
  changed: boolean;
  enabledTimers: string[];
} {
  const ctx = contextOf(options);
  if (settings.enabled && !validUpdateSchedule(settings.schedule)) failAction(SCHEDULE_ERROR);
  const before = readOptional(ctx.paths.dropIn);
  const timerDropIns = TIMERS.map((timer) => {
    const path = timerDropInPath(ctx, timer);
    return {
      path,
      before: readOptional(path),
      after: settings.enabled ? timerDropInFor(timer, settings.schedule) : null,
    };
  });
  const timerDropInsChanged = timerDropIns.some((entry) => entry.before !== entry.after);
  const restoreTimerDropIns = () => {
    if (!timerDropInsChanged) return;
    for (const entry of timerDropIns) {
      if (entry.before !== entry.after) {
        try { writeOrRemoveTimerDropIn(entry.path, entry.before); } catch {}
      }
    }
    ctx.run("systemctl", ["daemon-reload"]);
  };

  if (!settings.enabled) {
    if (timerDropInsChanged) {
      for (const entry of timerDropIns) {
        if (entry.before !== entry.after) writeOrRemoveTimerDropIn(entry.path, null);
      }
      const reload = ctx.run("systemctl", ["daemon-reload"]);
      if (!reload.ok) {
        restoreTimerDropIns();
        failAction(`systemctl daemon-reload failed: ${commandOutput(reload)}`);
      }
    }
    for (const timer of enabledTimers) ctx.run("systemctl", ["disable", "--now", timer]);
    if (before !== null) rmSync(ctx.paths.dropIn, { force: true });
    return { changed: before !== null || timerDropInsChanged || enabledTimers.length > 0, enabledTimers: [] };
  }

  if (!packageVersion(ctx)) failAction("unattended-upgrades is not installed");
  const states = TIMERS.map((timer) => ({ timer, state: ctx.run("systemctl", ["is-enabled", timer]).stdout.trim() }));
  const masked = states.find(({ state }) => state === "masked");
  if (masked) failAction(`${masked.timer} is masked; unmask it to use automatic updates`);

  const after = dropInFor(settings, distroOf(ctx).id, options.arch);
  const restore = (reloadTimers: boolean) => {
    if (before !== after) writeOrRemove(ctx.paths.dropIn, before, { mode: 0o644 });
    if (reloadTimers) restoreTimerDropIns();
  };
  if (before !== after) {
    writeFileAtomic(ctx.paths.dropIn, after, { mode: 0o644 });
    const check = ctx.run("apt-config", ["dump"]);
    if (!check.ok) {
      restore(false);
      failAction(`apt rejected the configuration: ${commandOutput(check)}`);
    }
  }
  if (timerDropInsChanged) {
    try {
      for (const entry of timerDropIns) {
        if (entry.before !== entry.after) writeOrRemoveTimerDropIn(entry.path, entry.after);
      }
    } catch (error) {
      restore(true);
      throw error;
    }
    const reload = ctx.run("systemctl", ["daemon-reload"]);
    if (!reload.ok) {
      restore(true);
      failAction(`systemctl daemon-reload failed: ${commandOutput(reload)}`);
    }
  }
  const enabledNow: string[] = [];
  for (const { timer, state } of states) {
    if (state !== "disabled") continue;
    const enable = ctx.run("systemctl", ["enable", "--now", timer]);
    if (!enable.ok) {
      for (const done of enabledNow) ctx.run("systemctl", ["disable", "--now", done]);
      restore(timerDropInsChanged);
      failAction(`${timer} could not be enabled: ${enable.stderr.trim()}`);
    }
    enabledNow.push(timer);
  }
  const timers = [...new Set([...enabledTimers, ...enabledNow])];
  return {
    changed: before !== after || timerDropInsChanged || timers.length !== enabledTimers.length,
    enabledTimers: timers,
  };
}

export function installUnattendedUpgrades(options: UpdatesOptions = {}): void {
  aptInstall(contextOf(options).run, ["unattended-upgrades"]);
}

interface Settings {
  updates: UpdateSettings;
  /** Timers this addon enabled because they were off, and disables again with the switch. */
  enabledTimers: string[];
}

type Options = { updates?: UpdatesOptions; uploadProgress?: UploadProgressOptions; now?: () => number };

/** unattended-upgrades as System Tweaks' drop-in sets it; the page has its own card for it. */
export const UPDATES_TWEAK = tweak<Settings, Options, { updates: UpdatesStatus; settings: UpdateSettings }>()({
  defaults: { updates: { ...DEFAULT_UPDATE_SETTINGS }, enabledTimers: [] },
  read(stored, settings) {
    const updates = (stored.updates ?? {}) as Record<string, unknown>;
    for (const key of UPDATE_SETTING_KEYS) if (typeof updates[key] === "boolean") settings.updates[key] = updates[key];
    if (validUpdateSchedule(updates.schedule)) settings.updates.schedule = updates.schedule;
    if (validRebootTime(updates.rebootTime)) settings.updates.rebootTime = updates.rebootTime;
    if (Array.isArray(stored.enabledTimers)) {
      settings.enabledTimers = stored.enabledTimers.filter((timer): timer is string => TIMERS.includes(timer));
    }
  },
  state: ({ options, settings }) => ({ updates: updatesStatus(options.updates, settings.updates), settings: settings.updates }),
  verbs: {
    async "set-updates"(ctx) {
      const body = await ctx.body();
      await ctx.locked(({ options, settings, save }) => {
        const wanted = { ...settings.updates };
        let named = 0;
        for (const key of UPDATE_SETTING_KEYS) {
          if (body[key] === undefined) continue;
          if (typeof body[key] !== "boolean") failAction(`${key} must be true or false`);
          wanted[key] = body[key];
          named++;
        }
        if (body.schedule !== undefined) {
          if (!validUpdateSchedule(body.schedule)) failAction(SCHEDULE_ERROR);
          wanted.schedule = body.schedule;
          named++;
        }
        if (body.rebootTime !== undefined) {
          if (!validRebootTime(body.rebootTime)) failAction(REBOOT_TIME_ERROR);
          wanted.rebootTime = body.rebootTime;
          named++;
        }
        if (named === 0) failAction("no setting was named");
        // The first switch-on keeps the reboot policy the box already had.
        if (wanted.enabled && !settings.updates.enabled) {
          const had = effectiveReboot(options.updates);
          if (body.reboot === undefined) wanted.reboot = had.reboot;
          if (body.rebootTime === undefined) wanted.rebootTime = had.rebootTime;
        }
        const applied = applyUpdates(wanted, settings.enabledTimers, options.updates);
        save({ updates: wanted, enabledTimers: applied.enabledTimers });
      });
      return ctx.state();
    },
    // One deadline for the install and the state read that answers it, which
    // the gateway's timeout is sized from.
    async "install-updates"(ctx) {
      const now = ctx.options.now ?? Date.now;
      const run = withDeadline(ctx.options.updates?.run ?? systemRun, now() + INSTALL_DEADLINE_MS, now);
      const bounded = { updates: { ...ctx.options.updates, run }, uploadProgress: { ...ctx.options.uploadProgress, run } };
      await ctx.exclusive(async () => installUnattendedUpgrades(bounded.updates));
      return ctx.state(bounded);
    },
  },
  repair: {
    upkeep: {
      label: null,
      locked: true,
      run: ({ options, settings, save }) => {
        if (!settings.updates.enabled || !unattendedUpgradesInstalled(options.updates)) return null;
        const applied = applyUpdates(settings.updates, settings.enabledTimers, options.updates);
        if (applied.enabledTimers.length !== settings.enabledTimers.length) save({ enabledTimers: applied.enabledTimers });
        return applied.changed ? "automatic updates config restored" : null;
      },
    },
  },
  withdraw: {
    run: ({ options, settings, save }) => {
      applyUpdates({ ...settings.updates, enabled: false }, settings.enabledTimers, options.updates);
      if (settings.enabledTimers.length) save({ enabledTimers: [] });
    },
  },
  restore: {
    run: ({ options, settings, save }) => {
      if (!settings.updates.enabled || !unattendedUpgradesInstalled(options.updates)) return;
      save({ enabledTimers: applyUpdates(settings.updates, settings.enabledTimers, options.updates).enabledTimers });
    },
  },
});
