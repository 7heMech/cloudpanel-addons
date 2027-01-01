/**
 * PHP-FPM process limits, kept as named categories a site is assigned to.
 *
 * CloudPanel writes one pool file per PHP site from a template with fixed
 * numbers -- `pm = ondemand`, `pm.max_children = 250`, `pm.max_requests = 100`
 * -- and offers nothing that changes them. Its own PHP Settings form writes
 * `memory_limit` and friends into the site's Nginx vhost as `PHP_VALUE`, and
 * never touches the pool. So the pool file is the panel's blind spot, and it is
 * the only PHP configuration this addon writes. Server memory limits live alongside it.
 *
 * A site's pool follows the category it is in: editing the category rewrites
 * every pool assigned to it. That is the whole point -- a fleet is tuned by
 * deciding what "busy site" means once, not by opening eighty forms.
 *
 * It rewrites the directives it manages and leaves every other line alone. The
 * pool's identity -- its `[name]`, `listen`, `user`, `group` and
 * `listen.allowed_clients` -- belongs to CloudPanel, which reads the file back
 * to find the next free port; changing any of it here would make the panel and
 * the running pool disagree about the same site.
 */
import { LOCK_DIR, addonConfigFile, addonStateDir, PANEL_DB } from "../../lib/paths";
import { compareAscii } from "../../lib/compare";
import {
  resourceMemoryState, restartResourceMysql, setResourceMemory, type ResourceMemoryOptions, type ResourceMemoryState,
} from "./memory-settings";
import { openPanelDatabase, tableColumns } from "../../lib/panel-db";
import { RESOURCE_LIMITS_VERBS } from "./verbs";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ActionFailure, replyToAction, failAction, readJsonRequest, REPLIED } from "../../lib/action";
import { errorMessage } from "../../lib/errors";
import { nameSlug, oneLine } from "../../lib/validate";
import { runCommand, type CommandResult } from "../../lib/command";
import { validateDomain } from "../../lib/panel-identity";
import { withFileLock } from "../../lib/file-lock";
import type { TmpCleanupOptions } from "../../lib/tmp-cleanup";
import { standInDomains } from "../../lib/stand-ins";
import { emitJob, jobIdArgument, watchJob } from "../../lib/job-store";
import { fatal } from "../../lib/log";
import {
  applyStorage, bootStorage, checkStorage, confirmOver, countJobsDir, mailStorage, readCountJob, resumeStorage, runCount, setStorage, storageOn, storageView, withdrawStorage,
  type StorageLimits, type StorageOptions, type StorageView,
} from "./storage";
import { mailNearSites } from "./storage-mail";
import { GB } from "./storage-rules";
import { writeFileAtomic } from "../../lib/atomic-write";
import { isTrustedFile } from "../../lib/trusted-file";

const POLICY_VERSION = 1;

type ResourceLimitsVerb = Exclude<keyof typeof RESOURCE_LIMITS_VERBS, "run" | "job" | "watch-job">;

/** The process manager modes php-fpm accepts. */
export const PM_MODES = ["static", "dynamic", "ondemand"] as const;
type PmMode = (typeof PM_MODES)[number];

/**
 * The directives this addon owns. Everything else in a pool file is either
 * CloudPanel's or the operator's, and is copied through untouched.
 */
export interface PoolProfile {
  pm: PmMode;
  maxChildren: number;
  /** `dynamic` only; php-fpm rejects them under the other two modes. */
  startServers: number;
  minSpareServers: number;
  maxSpareServers: number;
  /** `ondemand` only, in seconds. */
  processIdleTimeout: number;
  /** Requests a worker serves before it is recycled; 0 never recycles. */
  maxRequests: number;
  /** Seconds a single request may run before the worker is killed; 0 is off. */
  requestTerminateTimeout: number;
  rlimitFiles: number;
}

/**
 * What CloudPanel's PoolBuilder writes for every new site. Taking a site out of
 * a category restores exactly this, and a new category starts from it, so the
 * addon never invents a number the panel would not have written itself.
 */
export const STOCK_PROFILE: PoolProfile = {
  pm: "ondemand",
  maxChildren: 250,
  startServers: 2,
  minSpareServers: 1,
  maxSpareServers: 3,
  processIdleTimeout: 10,
  maxRequests: 100,
  requestTerminateTimeout: 7200,
  rlimitFiles: 131072,
};

export interface PoolCategory {
  id: string;
  name: string;
  description: string;
  profile: PoolProfile;
  /** GB for a site's files and databases together; 0 is no limit. */
  storage: number;
}

/**
 * The categories a server starts with, as a starting point rather than a
 * recommendation: what a site should run is the operator's call, and every one
 * of these can be edited, renamed or deleted.
 *
 * They differ in how many workers one site may run concurrently. Lite and
 * Standard start workers on demand and retire them after ten idle seconds. Pro
 * keeps a deliberately small warm pool: a category applies per site, so every
 * spare worker is multiplied by every site assigned to it. Workers are recycled
 * soon enough to bound application and extension growth, and a request cannot
 * hold one for CloudPanel's stock two hours.
 */
export const PRESET_CATEGORIES: PoolCategory[] = [
  {
    id: "lite",
    name: "Lite",
    description: "Most sites, and safe across a whole fleet.",
    profile: { ...STOCK_PROFILE, pm: "ondemand", maxChildren: 3, processIdleTimeout: 10, maxRequests: 200, requestTerminateTimeout: 300 },
    storage: 5,
  },
  {
    id: "standard",
    name: "Standard",
    description: "Sites with steady parallel traffic.",
    profile: { ...STOCK_PROFILE, pm: "ondemand", maxChildren: 8, processIdleTimeout: 10, maxRequests: 200, requestTerminateTimeout: 300 },
    storage: 10,
  },
  {
    id: "pro",
    name: "Pro",
    description: "Peak concurrency. Every site in it keeps workers running, so assign it sparingly.",
    profile: { ...STOCK_PROFILE, pm: "dynamic", maxChildren: 12, startServers: 2, minSpareServers: 1, maxSpareServers: 3, maxRequests: 200, requestTerminateTimeout: 300 },
    storage: 20,
  },
];

export const DEFAULT_CATEGORY_PROFILE: PoolProfile = { ...PRESET_CATEGORIES[0]!.profile };
export const DEFAULT_CATEGORY_STORAGE = PRESET_CATEGORIES[0]!.storage;

export interface PoolSiteState {
  domain: string;
  siteUser: string;
  /** CloudPanel's word for it, such as "php" or "nodejs". */
  type: string;
  /** Empty for a site without PHP, as is `poolFile`. */
  phpVersion: string;
  poolFile: string;
  /** CloudPanel PHP Settings; -1 is unlimited, null is unavailable. */
  memoryLimitMb: number | null;
  /** What the pool file holds now; null for a site without PHP. */
  current: PoolProfile | null;
  categoryId: string | null;
  categoryName: string | null;
  /** A site whose pool file no longer matches the category it is in. */
  drifted: boolean;
}

/** A site with a PHP-FPM pool. */
export type PhpSiteState = PoolSiteState & { current: PoolProfile };
export const hasPool = (site: PoolSiteState): site is PhpSiteState => site.current !== null;

interface PoolState {
  categories: PoolCategory[];
  /** The category a site created from now on joins, or null for none. */
  defaultCategoryId: string | null;
  sites: PoolSiteState[];
}

export interface ResourceLimitsState extends PoolState {
  memory: ResourceMemoryState;
  storage: StorageView;
}

/** What a change answers with: the new state, and the sites it could not reach. */
export interface ResourceLimitsResult extends ResourceLimitsState {
  failures: string[];
}

interface Policy {
  version: 1;
  categories: PoolCategory[];
  defaultCategoryId: string | null;
  /** Domain to category id. A domain that is absent is in no category. */
  assignments: Record<string, string>;
  knownSiteIds: number[];
  /** Set once sites without PHP are in `knownSiteIds` too: only PHP sites could be in a category before storage limits. */
  everySite?: true;
}

interface SiteRow {
  id: number;
  domain: string;
  user: string;
  type: string;
  /** Empty for a site without PHP. */
  phpVersion: string;
  memoryLimitMb: number | null;
}

export interface ResourceLimitsActionPaths {
  panelDb: string;
  /** Root of the per-version PHP trees, `/etc/php/<version>/fpm/pool.d`. */
  phpRoot: string;
  /** Directory holding `php-fpm<version>`, used for the config test. */
  sbinDir: string;
  policyFile: string;
  lockFile: string;
  systemctl: string;
  /** Owner every file this action trusts and writes must have. */
  rootUid: number;
  /** System Tweaks' enabled record: while it exists, System Tweaks clears /tmp. */
  systemTweaksConfig: string;
}

export interface ResourceLimitsActionOptions extends ResourceMemoryOptions {
  storage?: StorageOptions;
  paths?: Partial<ResourceLimitsActionPaths>;
  input?: string;
  emitReply?: boolean;
  run?: (command: string, args: string[]) => CommandResult;
  /** Test-only process identity override; CLI and gateway callers omit it. */
  processUid?: number;
  /** Test-only validator override for fixtures with no panel identity file. */
  domainValidator?: (value: string) => string;
  /** Test-only /tmp, /proc and passwd for the temp-file cleanup. */
  tmpCleanup?: TmpCleanupOptions;
}

export const DEFAULT_RESOURCE_LIMITS_ACTION_PATHS: ResourceLimitsActionPaths = {
  panelDb: PANEL_DB,
  phpRoot: "/etc/php",
  sbinDir: "/usr/sbin",
  policyFile: `${addonStateDir("resource-limits")}/policy.json`,
  lockFile: `${LOCK_DIR}/resource-limits.lock`,
  systemctl: "systemctl",
  rootUid: 0,
  systemTweaksConfig: addonConfigFile("system-tweaks"),
};

function pathsFor(options: ResourceLimitsActionOptions): ResourceLimitsActionPaths {
  return { ...DEFAULT_RESOURCE_LIMITS_ACTION_PATHS, ...options.paths };
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

interface Bound {
  min: number;
  max: number;
}

/**
 * Ranges wide enough to hold anything a real box might want and narrow enough
 * that a typo cannot ask php-fpm for a number it will refuse to start with.
 * They are not a recommendation: what a site should run is the operator's call.
 */
const BOUNDS: Record<Exclude<keyof PoolProfile, "pm">, Bound> = {
  maxChildren: { min: 1, max: 10_000 },
  startServers: { min: 1, max: 10_000 },
  minSpareServers: { min: 1, max: 10_000 },
  maxSpareServers: { min: 1, max: 10_000 },
  processIdleTimeout: { min: 1, max: 86_400 },
  maxRequests: { min: 0, max: 10_000_000 },
  requestTerminateTimeout: { min: 0, max: 86_400 },
  rlimitFiles: { min: 64, max: 1_048_576 },
};

const FIELD_LABELS: Record<keyof PoolProfile, string> = {
  pm: "process manager",
  maxChildren: "max children",
  startServers: "start servers",
  minSpareServers: "min spare servers",
  maxSpareServers: "max spare servers",
  processIdleTimeout: "process idle timeout",
  maxRequests: "max requests",
  requestTerminateTimeout: "request terminate timeout",
  rlimitFiles: "open file limit",
};

function wholeNumber(value: unknown, field: Exclude<keyof PoolProfile, "pm">): number {
  const label = FIELD_LABELS[field];
  if (typeof value !== "number" || !Number.isInteger(value)) failAction(`${label} must be a whole number`);
  const bound = BOUNDS[field];
  if (value < bound.min || value > bound.max) {
    failAction(`${label} must be between ${bound.min} and ${bound.max}`);
  }
  return value;
}

export function parseProfile(value: unknown): PoolProfile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    failAction("a profile must be a JSON object");
  }
  const raw = value as Record<string, unknown>;
  const pm = raw.pm;
  if (typeof pm !== "string" || !PM_MODES.includes(pm as PmMode)) {
    failAction(`process manager must be one of ${PM_MODES.join(", ")}`);
  }
  // The three dynamic-only fields are kept whatever the mode is, so switching
  // to `dynamic` and back does not lose what was typed. They are only written
  // to the pool file when the mode uses them.
  const profile: PoolProfile = {
    pm: pm as PmMode,
    maxChildren: wholeNumber(raw.maxChildren ?? STOCK_PROFILE.maxChildren, "maxChildren"),
    startServers: wholeNumber(raw.startServers ?? STOCK_PROFILE.startServers, "startServers"),
    minSpareServers: wholeNumber(raw.minSpareServers ?? STOCK_PROFILE.minSpareServers, "minSpareServers"),
    maxSpareServers: wholeNumber(raw.maxSpareServers ?? STOCK_PROFILE.maxSpareServers, "maxSpareServers"),
    processIdleTimeout: wholeNumber(raw.processIdleTimeout ?? STOCK_PROFILE.processIdleTimeout, "processIdleTimeout"),
    maxRequests: wholeNumber(raw.maxRequests ?? STOCK_PROFILE.maxRequests, "maxRequests"),
    requestTerminateTimeout: wholeNumber(raw.requestTerminateTimeout ?? STOCK_PROFILE.requestTerminateTimeout, "requestTerminateTimeout"),
    rlimitFiles: wholeNumber(raw.rlimitFiles ?? STOCK_PROFILE.rlimitFiles, "rlimitFiles"),
  };
  // php-fpm refuses to start on either of these, so refuse here instead: a
  // rejected form is recoverable, a pool that will not come back is not.
  if (profile.pm === "dynamic") {
    if (profile.minSpareServers > profile.maxSpareServers) {
      failAction("min spare servers cannot be greater than max spare servers");
    }
    if (profile.startServers < profile.minSpareServers || profile.startServers > profile.maxSpareServers) {
      failAction("start servers must be between min spare servers and max spare servers");
    }
    if (profile.maxSpareServers > profile.maxChildren) {
      failAction("max spare servers cannot be greater than max children");
    }
  }
  return profile;
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

const MAX_CATEGORIES = 24;
const NAME_MAX = 40;
const DESCRIPTION_MAX = 240;

/** A stable category id from the name it was created with; see nameSlug. */
function categoryIdFor(name: string): string {
  return nameSlug(name, "a category name", NAME_MAX);
}

function parseCategoryId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) {
    failAction("that is not a category identifier");
  }
  return value;
}

function findCategory(policy: Policy, id: string): PoolCategory {
  const category = policy.categories.find((candidate) => candidate.id === id);
  if (!category) failAction(`there is no category called '${id}'`);
  return category;
}

// ---------------------------------------------------------------------------
// Pool files
// ---------------------------------------------------------------------------

const MANAGED_KEYS = [
  "pm",
  "pm.max_children",
  "pm.start_servers",
  "pm.min_spare_servers",
  "pm.max_spare_servers",
  "pm.process_idle_timeout",
  "pm.max_requests",
  "request_terminate_timeout",
  "rlimit_files",
] as const;

const MANAGED = new Set<string>(MANAGED_KEYS);

function directiveKey(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("#") || trimmed.startsWith("[")) return null;
  const match = /^([A-Za-z0-9_.]+)\s*=/.exec(trimmed);
  return match ? match[1]! : null;
}

function directiveValue(line: string): string {
  return line.slice(line.indexOf("=") + 1).trim();
}

/** php-fpm durations: a bare number is seconds, a suffix scales it. */
function parseDuration(value: string, fallback: number): number {
  const match = /^([0-9]+)\s*([smhd])?$/i.exec(value.trim());
  if (!match) return fallback;
  const scale = { s: 1, m: 60, h: 3600, d: 86_400 }[(match[2] ?? "s").toLowerCase() as "s" | "m" | "h" | "d"];
  return Number(match[1]) * scale;
}

function parseInteger(value: string, fallback: number): number {
  return /^[0-9]+$/.test(value.trim()) ? Number(value.trim()) : fallback;
}

/**
 * What a pool file currently asks for.
 *
 * A directive the file does not set falls back to what php-fpm itself would
 * use, except for `pm` and `pm.max_children`, which php-fpm has no default for
 * and CloudPanel always writes; there the stock template's value stands in.
 */
export function readProfileFromPool(content: string): PoolProfile {
  const values = new Map<string, string>();
  for (const line of content.split("\n")) {
    const key = directiveKey(line);
    if (key && MANAGED.has(key)) values.set(key, directiveValue(line));
  }
  const pm = values.get("pm")?.trim().toLowerCase();
  return {
    pm: PM_MODES.includes(pm as PmMode) ? (pm as PmMode) : STOCK_PROFILE.pm,
    maxChildren: parseInteger(values.get("pm.max_children") ?? "", STOCK_PROFILE.maxChildren),
    startServers: parseInteger(values.get("pm.start_servers") ?? "", STOCK_PROFILE.startServers),
    minSpareServers: parseInteger(values.get("pm.min_spare_servers") ?? "", STOCK_PROFILE.minSpareServers),
    maxSpareServers: parseInteger(values.get("pm.max_spare_servers") ?? "", STOCK_PROFILE.maxSpareServers),
    processIdleTimeout: parseDuration(values.get("pm.process_idle_timeout") ?? "", 10),
    maxRequests: parseInteger(values.get("pm.max_requests") ?? "", 0),
    requestTerminateTimeout: parseDuration(values.get("request_terminate_timeout") ?? "", 0),
    rlimitFiles: parseInteger(values.get("rlimit_files") ?? "", STOCK_PROFILE.rlimitFiles),
  };
}

/**
 * The directives one profile writes, in pool-file order.
 *
 * A mode that does not use a directive does not get it: php-fpm warns on
 * `pm.start_servers` under `ondemand`, and a warning in the pool that serves a
 * customer's site is noise the operator did not ask for.
 */
function poolDirectives(profile: PoolProfile): Map<string, string> {
  const out = new Map<string, string>([
    ["pm", profile.pm],
    ["pm.max_children", String(profile.maxChildren)],
  ]);
  if (profile.pm === "dynamic") {
    out.set("pm.start_servers", String(profile.startServers));
    out.set("pm.min_spare_servers", String(profile.minSpareServers));
    out.set("pm.max_spare_servers", String(profile.maxSpareServers));
  }
  if (profile.pm === "ondemand") {
    out.set("pm.process_idle_timeout", `${profile.processIdleTimeout}s`);
  }
  out.set("pm.max_requests", String(profile.maxRequests));
  out.set("request_terminate_timeout", `${profile.requestTerminateTimeout}s`);
  out.set("rlimit_files", String(profile.rlimitFiles));
  return out;
}

/**
 * Whether two profiles write the same pool. A category keeps the spare-server
 * numbers it has under `ondemand`, which never reach the file.
 */
function sameDirectives(a: PoolProfile, b: PoolProfile): boolean {
  const left = poolDirectives(a);
  const right = poolDirectives(b);
  return left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);
}

/**
 * The pool file with this addon's directives set to `profile`, and every other
 * line exactly where it was.
 *
 * A managed directive already in the file is rewritten in place, so the file
 * keeps CloudPanel's ordering; one that no longer applies to the chosen process
 * manager is dropped; one that applies and is absent is put back beside the
 * directive that precedes it in a stock pool file, rather than appended to the
 * end. That matters because switching the mode away and back is the ordinary
 * way a directive goes missing, and the file it lands in should still read like
 * the one CloudPanel wrote.
 */
export function renderPool(content: string, profile: PoolProfile): string {
  const desired = poolDirectives(profile);
  const out: string[] = [];
  const at = new Map<string, number>();

  for (const line of content.split("\n")) {
    const key = directiveKey(line);
    if (key !== null && MANAGED.has(key)) {
      const value = desired.get(key);
      if (value === undefined) continue;
      out.push(`${key} = ${value}`);
      at.set(key, out.length - 1);
      continue;
    }
    out.push(line);
  }

  /** The end of the file, ignoring the blank line a trailing newline leaves. */
  const tail = (): number => {
    let index = out.length;
    while (index > 0 && out[index - 1]!.trim() === "") index--;
    return index;
  };

  const order = [...desired.keys()];
  for (const [position, key] of order.entries()) {
    const known = at.get(key);
    if (known !== undefined) continue;
    // After the nearest directive that comes before this one in a stock pool
    // file, or failing that before the nearest one that comes after it.
    let insertAt = -1;
    for (let before = position - 1; before >= 0 && insertAt === -1; before--) {
      const anchor = at.get(order[before]!);
      if (anchor !== undefined) insertAt = anchor + 1;
    }
    for (let after = position + 1; after < order.length && insertAt === -1; after++) {
      const following = at.get(order[after]!);
      if (following !== undefined) insertAt = following;
    }
    if (insertAt === -1) insertAt = tail();
    out.splice(insertAt, 0, `${key} = ${desired.get(key)}`);
    for (const [name, index] of at) if (index >= insertAt) at.set(name, index + 1);
    at.set(key, insertAt);
  }
  return out.join("\n");
}

interface TrustedFile {
  path: string;
  content: string;
  mode: number;
  uid: number;
  gid: number;
}

function trustedPoolFile(path: string, expectedUid: number): TrustedFile {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    failAction(`this site has no PHP-FPM pool file: ${path}`);
  }
  if (!isTrustedFile(stat, expectedUid)) {
    failAction(`refusing untrusted PHP-FPM pool file ${path}`);
  }
  return {
    path,
    content: readFileSync(path, "utf8"),
    mode: stat.mode & 0o777,
    uid: stat.uid,
    gid: stat.gid,
  };
}

function writeTrusted(file: TrustedFile, content: string): void {
  writeFileAtomic(file.path, content, { mode: file.mode, owner: { uid: file.uid, gid: file.gid } });
}

// ---------------------------------------------------------------------------
// Panel state
// ---------------------------------------------------------------------------


/** PHP ini shorthand; unknown or nonpositive limits cannot produce a budget. */
export function phpMemoryLimitMb(value: unknown): number | null {
  if (typeof value !== "string") return null;
  if (value.trim() === "-1") return -1;
  const match = /^([0-9]+)\s*([KMG]?)$/i.exec(value.trim());
  if (!match) return null;
  const scale = { "": 1 / 1048576, K: 1 / 1024, M: 1, G: 1024 }[match[2]!.toUpperCase()]!;
  const mb = Number(match[1]) * scale;
  return Number.isFinite(mb) && mb > 0 ? mb : null;
}

/**
 * Every site, without Redirects' stand-ins. One with a PHP-FPM pool has a PHP
 * version, from the row that decides which `/etc/php/<version>/fpm/pool.d` its
 * pool file is in.
 */
function siteRows(db: Database, paths: ResourceLimitsActionPaths): SiteRow[] {
  try {
    const memoryColumn = tableColumns(db, "php_settings").has("memory_limit") ? "php_settings.memory_limit" : "NULL";
    const standIns = standInDomains(undefined, paths.rootUid, db);
    return db.query<{ id: number; domain_name: string; user: string; type: string; php_version: string | null; memory_limit: string | null }, []>(
      `SELECT site.id AS id, site.domain_name AS domain_name, site.user AS user, site.type AS type,
              php_settings.php_version AS php_version, ${memoryColumn} AS memory_limit
         FROM site
         LEFT JOIN php_settings ON php_settings.site_id = site.id
        ORDER BY site.domain_name;`,
    ).all().filter((row) => !standIns.has(row.domain_name)).map((row) => ({
      id: Number(row.id),
      domain: String(row.domain_name).toLowerCase(),
      user: String(row.user),
      type: String(row.type),
      phpVersion: row.php_version ?? "",
      memoryLimitMb: row.php_version ? phpMemoryLimitMb(row.memory_limit) : null,
    }));
  } catch (error) {
    failAction(`CloudPanel does not expose its PHP settings: ${errorMessage(error)}`);
  }
}

/** Version strings name a directory under `/etc/php`, so bound them tightly. */
function validPhpVersion(value: string): boolean {
  return /^[0-9]+\.[0-9]+$/.test(value);
}

function poolFileFor(paths: ResourceLimitsActionPaths, site: SiteRow): string {
  if (!validPhpVersion(site.phpVersion)) {
    failAction(`CloudPanel recorded an unusable PHP version for ${site.domain}: '${site.phpVersion}'`);
  }
  return join(paths.phpRoot, site.phpVersion, "fpm/pool.d", `${site.domain}.conf`);
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/**
 * What a server that has never saved anything has: the preset categories, with
 * nothing assigned to them. Seeding on read rather than on install means a read
 * never writes, and deleting a preset makes it stay deleted -- by then the file
 * exists and says so.
 */
function seededPolicy(): Policy {
  return {
    version: POLICY_VERSION,
    categories: PRESET_CATEGORIES.map((category) => ({ ...category, profile: { ...category.profile } })),
    defaultCategoryId: null,
    assignments: {},
    knownSiteIds: [],
    everySite: true,
  };
}

function stablePolicy(value: Policy): Policy {
  const ids = new Set(value.categories.map((category) => category.id));
  return {
    version: POLICY_VERSION,
    categories: value.categories,
    defaultCategoryId: value.defaultCategoryId && ids.has(value.defaultCategoryId) ? value.defaultCategoryId : null,
    assignments: Object.fromEntries(
      Object.entries(value.assignments)
        .filter(([, id]) => ids.has(id))
        .sort(([a], [b]) => compareAscii(a, b)),
    ),
    knownSiteIds: [...new Set(value.knownSiteIds.filter((id) => Number.isInteger(id) && id > 0))].sort((a, b) => a - b),
    ...value.everySite ? { everySite: true as const } : {},
  };
}

function parseCategory(value: unknown): PoolCategory {
  if (typeof value !== "object" || value === null || Array.isArray(value)) failAction("a category must be a JSON object");
  const raw = value as Record<string, unknown>;
  return {
    id: parseCategoryId(raw.id),
    name: oneLine(raw.name, "a category name", NAME_MAX, true),
    description: oneLine(raw.description, "a category description", DESCRIPTION_MAX, false),
    profile: parseProfile(raw.profile),
    // A category saved before there were storage limits has none.
    storage: parseStorage(raw.storage) ?? 0,
  };
}

const MAX_STORAGE = 100_000;

function parseStorage(value: unknown): number | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_STORAGE) {
    failAction(`storage must be a whole number of GB up to ${MAX_STORAGE}, or 0 for no limit`);
  }
  return value;
}

function readPolicy(path: string, expectedUid: number): Policy {
  if (!existsSync(path)) return seededPolicy();
  let raw: unknown;
  try {
    const stat = lstatSync(path);
    if (!isTrustedFile(stat, expectedUid)) {
      failAction("the Resource limits policy file is not a trusted regular file");
    }
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof ActionFailure) throw error;
    failAction(`the Resource limits policy could not be read: ${errorMessage(error)}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) failAction("the Resource limits policy is malformed");
  const policy = raw as Partial<Policy>;
  if (policy.version !== POLICY_VERSION || !Array.isArray(policy.categories) ||
      typeof policy.assignments !== "object" || policy.assignments === null ||
      !Array.isArray(policy.knownSiteIds) || !policy.knownSiteIds.every(Number.isInteger)) {
    failAction("the Resource limits policy is malformed");
  }
  return stablePolicy({
    version: POLICY_VERSION,
    categories: policy.categories.map(parseCategory),
    defaultCategoryId: policy.defaultCategoryId == null ? null : parseCategoryId(policy.defaultCategoryId),
    assignments: Object.fromEntries(
      Object.entries(policy.assignments).map(([domain, id]) => [domain, parseCategoryId(id)]),
    ),
    knownSiteIds: policy.knownSiteIds,
    ...policy.everySite === true ? { everySite: true as const } : {},
  });
}

/** Each site's storage limit, from its category. */
function storageLimits(policy: Policy): StorageLimits {
  const sizes = new Map(policy.categories.map((category) => [category.id, category.storage * GB]));
  return new Map(Object.entries(policy.assignments).map(([domain, id]) => [domain, sizes.get(id) ?? 0]));
}

/** Sites without PHP that were there before they could be in a category are not new, so the default for new sites leaves them. */
function knowEverySite(policy: Policy, sites: SiteRow[]): void {
  if (policy.everySite) return;
  policy.knownSiteIds.push(...sites.filter((site) => !site.phpVersion).map((site) => site.id));
  policy.everySite = true;
}

/** The category new sites join, by name, or null for none. */
export function newSiteCategory(paths: Partial<ResourceLimitsActionPaths> = {}): string | null {
  const { policyFile, rootUid } = { ...DEFAULT_RESOURCE_LIMITS_ACTION_PATHS, ...paths };
  const policy = readPolicy(policyFile, rootUid);
  return policy.categories.find((category) => category.id === policy.defaultCategoryId)?.name ?? null;
}

/** The storage a new site is held to, in bytes; 0 for no limit, or when that cannot be told. */
export function newSiteStorage(options: Pick<ResourceLimitsActionOptions, "paths" | "storage"> = {}): number {
  const { policyFile, rootUid } = pathsFor(options);
  try {
    if (!storageOn(options.storage)) return 0;
    const policy = readPolicy(policyFile, rootUid);
    return (policy.categories.find((category) => category.id === policy.defaultCategoryId)?.storage ?? 0) * GB;
  } catch { return 0; }
}

function writePolicy(path: string, policy: Policy, expectedUid: number): void {
  let uid = expectedUid;
  let gid = process.getgid?.() ?? 0;
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (!isTrustedFile(stat, expectedUid)) {
      failAction("the Resource limits policy file is not a trusted regular file");
    }
    uid = stat.uid;
    gid = stat.gid;
  }
  writeFileAtomic(path, `${JSON.stringify(stablePolicy(policy), null, 2)}\n`, {
    mode: 0o600,
    owner: { uid, gid },
    createParent: true,
  });
}

async function withPolicyLock<T>(paths: ResourceLimitsActionPaths, body: () => Promise<T>): Promise<T> {
  return withFileLock(paths.lockFile, 30, "another Resource limits operation is running", body);
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

function commandError(label: string, result: CommandResult): string {
  return `${label} failed: ${(result.stderr || result.stdout || `exit ${result.exitCode ?? "unknown"}`).trim()}`;
}

/**
 * Check the whole of one PHP version's configuration, then reload its service.
 *
 * The test is what makes a bad number recoverable: `systemctl reload` signals
 * php-fpm, which refuses a configuration it cannot parse and carries on with
 * the old one, reporting success to systemd all the same. Testing first is the
 * only place a refusal can still be turned into an error the operator sees.
 *
 * A version whose service is not running is not an error and is not started
 * here. CloudPanel starts a PHP version's service when it moves a site onto it,
 * and until then the pool file is simply what that service will read; starting
 * it would put a daemon on the box that the panel did not ask for.
 */
function applyPhpVersion(
  paths: ResourceLimitsActionPaths,
  version: string,
  command: (command: string, args: string[]) => CommandResult,
): void {
  const binary = join(paths.sbinDir, `php-fpm${version}`);
  if (!existsSync(binary)) failAction(`PHP ${version} is not installed on this server`);
  const tested = command(binary, ["-t"]);
  if (!tested.ok) failAction(commandError(`PHP ${version} configuration test`, tested));
  const service = `php${version}-fpm`;
  if (!command(paths.systemctl, ["is-active", "--quiet", service]).ok) return;
  const reloaded = command(paths.systemctl, ["reload", service]);
  if (!reloaded.ok) failAction(commandError(`PHP ${version} reload`, reloaded));
}

interface ApplyOutcome {
  changed: Set<string>;
  failed: Map<string, string>;
}

/**
 * Write a profile to each site's pool file, then reload each PHP version once.
 *
 * Once per version, not once per site: assigning forty sites to a category is
 * one decision, and it should cost one reload of each service rather than
 * forty. The rollback is per version for the same reason -- `php-fpm -t` tests
 * a version's whole configuration, so a refusal is about all of the files
 * written for it, and leaving some of them on disk would mean the running pools
 * and the files no longer agree.
 */
function applyMany(
  paths: ResourceLimitsActionPaths,
  entries: { site: SiteRow; profile: PoolProfile }[],
  command: (command: string, args: string[]) => CommandResult,
): ApplyOutcome {
  const outcome: ApplyOutcome = { changed: new Set(), failed: new Map() };
  const byVersion = new Map<string, { site: SiteRow; profile: PoolProfile }[]>();
  for (const entry of entries) {
    if (!entry.site.phpVersion) continue;
    const group = byVersion.get(entry.site.phpVersion);
    if (group) group.push(entry);
    else byVersion.set(entry.site.phpVersion, [entry]);
  }

  for (const [version, group] of byVersion) {
    const written: { file: TrustedFile; domain: string }[] = [];
    for (const entry of group) {
      try {
        const file = trustedPoolFile(poolFileFor(paths, entry.site), paths.rootUid);
        const rendered = renderPool(file.content, entry.profile);
        if (rendered === file.content) continue;
        writeTrusted(file, rendered);
        written.push({ file, domain: entry.site.domain });
      } catch (error) {
        outcome.failed.set(entry.site.domain, errorMessage(error));
      }
    }
    if (!written.length) continue;
    try {
      applyPhpVersion(paths, version, command);
      for (const entry of written) outcome.changed.add(entry.domain);
    } catch (error) {
      const stuck = new Map<string, string>();
      for (const entry of written) {
        try { writeTrusted(entry.file, entry.file.content); }
        catch (restoreError) { stuck.set(entry.domain, errorMessage(restoreError)); }
      }
      // Put the running pools back with the files: leaving the old numbers on
      // disk while the rejected ones are still what php-fpm holds would be
      // worse than either outcome on its own. A second failure here has nothing
      // left to say that the first one does not.
      try { applyPhpVersion(paths, version, command); } catch { /* reported below */ }
      for (const entry of written) {
        const left = stuck.get(entry.domain);
        outcome.failed.set(entry.domain, `${errorMessage(error)}${left === undefined ? "" : `; its previous pool file could not be put back: ${left}`}`);
      }
    }
  }
  return outcome;
}

function failureLines(outcome: ApplyOutcome): string[] {
  return [...outcome.failed].map(([domain, why]) => `${domain}: ${why}`);
}

/**
 * The pool file's profile, or the stock one when there is nothing safe to read.
 * Display-only, so an unreadable file is reported as stock rather than refused:
 * the page still has to draw, and every write path checks the file again.
 */
function readableProfile(poolFile: string, expectedUid: number): PoolProfile {
  try {
    const stat = lstatSync(poolFile);
    if (!isTrustedFile(stat, expectedUid, 0)) return { ...STOCK_PROFILE };
    return readProfileFromPool(readFileSync(poolFile, "utf8"));
  } catch {
    return { ...STOCK_PROFILE };
  }
}

function stateFor(paths: ResourceLimitsActionPaths, site: SiteRow, policy: Policy): PoolSiteState {
  const assigned = policy.assignments[site.domain];
  const category = assigned ? policy.categories.find((candidate) => candidate.id === assigned) ?? null : null;
  const poolFile = site.phpVersion ? poolFileFor(paths, site) : "";
  const current = poolFile ? readableProfile(poolFile, paths.rootUid) : null;
  return {
    domain: site.domain,
    siteUser: site.user,
    type: site.type,
    phpVersion: site.phpVersion,
    memoryLimitMb: site.memoryLimitMb,
    poolFile,
    current,
    categoryId: category?.id ?? null,
    categoryName: category?.name ?? null,
    drifted: category !== null && current !== null && !sameDirectives(category.profile, current),
  };
}

function requireSite(rows: SiteRow[], domain: string): SiteRow {
  const site = rows.find((row) => row.domain === domain);
  if (!site) failAction(`no CloudPanel site was found for '${domain}'`);
  return site;
}

function panelSites(paths: ResourceLimitsActionPaths): SiteRow[] {
  const db = openPanelDatabase(paths.panelDb, true);
  try {
    return siteRows(db, paths);
  } finally {
    db.close();
  }
}

function stateOf(paths: ResourceLimitsActionPaths, policy: Policy, sites?: SiteRow[]): PoolState {
  return {
    categories: policy.categories,
    defaultCategoryId: policy.defaultCategoryId,
    sites: (sites ?? panelSites(paths)).map((site) => stateFor(paths, site, policy)),
  };
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

interface CategoryRequest {
  id: string | null;
  name: string;
  description: string;
  profile: PoolProfile;
  /** Null leaves what the category has. */
  storage: number | null;
}

/** What every change of limits answers with, less what the page also shows of the server. */
type PolicyResult = Omit<ResourceLimitsResult, "memory" | "storage">;

/**
 * Create a category, or change one and rewrite every pool assigned to it.
 *
 * Re-applying is the point of a category: an operator who decides a busy site
 * needs twenty workers rather than fifteen has decided it for all of them.
 */
async function saveCategory(
  paths: ResourceLimitsActionPaths,
  request: CategoryRequest,
  known: string[],
  command: (command: string, args: string[]) => CommandResult,
  options: ResourceLimitsActionOptions,
): Promise<PolicyResult> {
  return withPolicyLock(paths, async () => {
    const policy = readPolicy(paths.policyFile, paths.rootUid);
    const clash = policy.categories.find((candidate) =>
      candidate.id !== request.id && candidate.name.toLowerCase() === request.name.toLowerCase());
    if (clash) failAction(`a category called '${clash.name}' already exists`);
    const before = storageLimits(policy);

    let id: string;
    if (request.id === null) {
      if (policy.categories.length >= MAX_CATEGORIES) failAction(`a server can hold at most ${MAX_CATEGORIES} categories`);
      id = categoryIdFor(request.name);
      if (policy.categories.some((candidate) => candidate.id === id)) {
        failAction(`a category called '${request.name}' already exists`);
      }
      policy.categories.push({ id, name: request.name, description: request.description, profile: request.profile, storage: request.storage ?? 0 });
    } else {
      const category = findCategory(policy, request.id);
      id = category.id;
      category.name = request.name;
      category.description = request.description;
      category.profile = request.profile;
      category.storage = request.storage ?? category.storage;
    }
    confirmOver(before, storageLimits(policy), known, options.storage);

    const sites = panelSites(paths);
    const outcome = applyMany(
      paths,
      sites.filter((site) => policy.assignments[site.domain] === id).map((site) => ({ site, profile: request.profile })),
      command,
    );
    writePolicy(paths.policyFile, policy, paths.rootUid);
    await followStorage(before, policy, options);
    return { ...stateOf(paths, policy, sites), failures: failureLines(outcome) };
  });
}

/**
 * Remove a category, and give the sites that were in it CloudPanel's own
 * limits back -- leaving them on numbers nothing any longer claims would make
 * the page lie about what the box is running.
 */
async function deleteCategory(
  paths: ResourceLimitsActionPaths,
  id: string,
  command: (command: string, args: string[]) => CommandResult,
  options: ResourceLimitsActionOptions,
): Promise<PolicyResult> {
  return withPolicyLock(paths, async () => {
    const policy = readPolicy(paths.policyFile, paths.rootUid);
    const before = storageLimits(policy);
    findCategory(policy, id);
    const sites = panelSites(paths);
    const released = sites.filter((site) => policy.assignments[site.domain] === id);
    const outcome = applyMany(paths, released.map((site) => ({ site, profile: STOCK_PROFILE })), command);
    for (const site of released) {
      if (!outcome.failed.has(site.domain)) delete policy.assignments[site.domain];
    }
    // A category still holding sites it could not release is not removed: the
    // alternative is a pool file running numbers with no name attached to them.
    if (outcome.failed.size === 0) {
      policy.categories = policy.categories.filter((candidate) => candidate.id !== id);
      if (policy.defaultCategoryId === id) policy.defaultCategoryId = null;
    }
    writePolicy(paths.policyFile, policy, paths.rootUid);
    await followStorage(before, policy, options);
    return { ...stateOf(paths, policy, sites), failures: failureLines(outcome) };
  });
}

async function assignSites(
  paths: ResourceLimitsActionPaths,
  domains: string[],
  categoryId: string | null,
  known: string[],
  command: (command: string, args: string[]) => CommandResult,
  options: ResourceLimitsActionOptions,
): Promise<PolicyResult> {
  return withPolicyLock(paths, async () => {
    const policy = readPolicy(paths.policyFile, paths.rootUid);
    const before = storageLimits(policy);
    const profile = categoryId === null ? STOCK_PROFILE : findCategory(policy, categoryId).profile;
    const sites = panelSites(paths);
    const targets = domains.map((domain) => requireSite(sites, domain));
    const size = policy.categories.find((category) => category.id === categoryId)?.storage ?? 0;
    confirmOver(before, new Map([...before, ...targets.map((site): [string, number] => [site.domain, size * GB])]), known, options.storage);
    const outcome = applyMany(paths, targets.map((site) => ({ site, profile })), command);
    for (const site of targets) {
      if (outcome.failed.has(site.domain)) continue;
      if (categoryId === null) delete policy.assignments[site.domain];
      else policy.assignments[site.domain] = categoryId;
      // Assigning a site is a decision about it, including the decision to
      // leave it on CloudPanel's limits, so the default for new sites must not
      // reach it later.
      if (!policy.knownSiteIds.includes(site.id)) policy.knownSiteIds.push(site.id);
    }
    writePolicy(paths.policyFile, policy, paths.rootUid);
    await followStorage(before, policy, options);
    if (outcome.failed.size === targets.length && targets.length > 0) {
      failAction(`no site could be updated: ${failureLines(outcome).join("; ")}`);
    }
    return { ...stateOf(paths, policy, sites), failures: failureLines(outcome) };
  });
}

async function setDefaultCategory(
  paths: ResourceLimitsActionPaths,
  categoryId: string | null,
): Promise<PolicyResult> {
  return withPolicyLock(paths, async () => {
    const policy = readPolicy(paths.policyFile, paths.rootUid);
    if (categoryId !== null) findCategory(policy, categoryId);
    policy.defaultCategoryId = categoryId;
    const sites = panelSites(paths);
    // The sites that exist now are not new sites. Recording them here is what
    // keeps a default from reaching back over a fleet that did not ask for it.
    if (categoryId !== null) {
      policy.knownSiteIds = sites.map((site) => site.id);
      policy.everySite = true;
    }
    writePolicy(paths.policyFile, policy, paths.rootUid);
    return { ...stateOf(paths, policy, sites), failures: [] };
  });
}

export interface ReconcileResult {
  /** Sites seen for the first time since the default was set. */
  discovered: number;
  /** New sites that joined the default category. */
  applied: number;
  /** Assigned sites whose pool file had drifted and was written again. */
  repaired: number;
}

/**
 * Put new sites in the default category, and put back what an assigned site's
 * pool file lost.
 *
 * The second half is not housekeeping. Changing a site's PHP version in the
 * panel deletes its pool file and writes a fresh one from CloudPanel's fixed
 * template, so a site in a category silently returns to `pm.max_children = 250`
 * the moment somebody moves it from 8.2 to 8.3.
 */
async function reconcileResourceLimits(
  paths: ResourceLimitsActionPaths = DEFAULT_RESOURCE_LIMITS_ACTION_PATHS,
  command: (command: string, args: string[]) => CommandResult = runCommand,
  options: ResourceLimitsActionOptions = {},
): Promise<ReconcileResult> {
  return withPolicyLock(paths, async () => {
    const policy = readPolicy(paths.policyFile, paths.rootUid);
    const before = structuredClone(policy);
    if (policy.defaultCategoryId === null && Object.keys(policy.assignments).length === 0) {
      return { discovered: 0, applied: 0, repaired: 0 };
    }

    const sites = panelSites(paths);
    knowEverySite(policy, sites);
    const currentIds = new Set(sites.map((site) => site.id));
    const known = new Set(policy.knownSiteIds.filter((id) => currentIds.has(id)));
    const discovered = sites.filter((site) => !known.has(site.id));
    const byId = new Map(policy.categories.map((category) => [category.id, category]));

    const joining: SiteRow[] = [];
    const entries: { site: SiteRow; profile: PoolProfile }[] = [];
    for (const site of sites) {
      const assigned = policy.assignments[site.domain];
      if (assigned) {
        entries.push({ site, profile: byId.get(assigned)!.profile });
        continue;
      }
      if (known.has(site.id) || policy.defaultCategoryId === null) continue;
      joining.push(site);
      entries.push({ site, profile: byId.get(policy.defaultCategoryId)!.profile });
    }

    const outcome = applyMany(paths, entries, command);
    let applied = 0;
    const retry = new Set<number>();
    for (const site of joining) {
      // Left unknown, so the next pass tries the site again.
      if (outcome.failed.has(site.domain)) { retry.add(site.id); continue; }
      policy.assignments[site.domain] = policy.defaultCategoryId!;
      applied++;
    }
    const joined = new Set(joining.map((site) => site.domain));
    const repaired = [...outcome.changed].filter((domain) => !joined.has(domain)).length;

    // A site CloudPanel no longer has is an assignment nothing can be applied to.
    const live = new Set(sites.map((site) => site.domain));
    for (const domain of Object.keys(policy.assignments)) {
      if (!live.has(domain)) delete policy.assignments[domain];
    }
    policy.knownSiteIds = sites.filter((site) => !retry.has(site.id)).map((site) => site.id);
    if (JSON.stringify(stablePolicy(policy)) !== JSON.stringify(stablePolicy(before))) {
      writePolicy(paths.policyFile, policy, paths.rootUid);
      await followStorage(storageLimits(before), policy, options);
    }

    if (outcome.failed.size) failAction(`some sites could not be updated: ${failureLines(outcome).join("; ")}`);
    return { discovered: discovered.length, applied, repaired };
  });
}

/** Only a change of limits is worth a check of its own; the timer sees to the rest. */
async function followStorage(before: StorageLimits, policy: Policy, options: ResourceLimitsActionOptions): Promise<void> {
  const after = storageLimits(policy);
  const named = (limits: StorageLimits) => JSON.stringify([...limits].filter(([, bytes]) => bytes).sort(([a], [b]) => compareAscii(a, b)));
  if (named(before) !== named(after)) await applyStorage(after, options.storage);
}

interface ParsedAction {
  verb: ResourceLimitsVerb;
  domain: string;
}

const PER_SITE_VERBS: ResourceLimitsVerb[] = ["site"];
const FLEET_VERBS: ResourceLimitsVerb[] = ["list", "save-category", "delete-category", "assign", "set-default", "reconcile", "set-memory", "restart-mysql", "set-storage", "mail-storage", "withdraw-storage", "resume-storage"];

function parseAction(argv: string[], options: ResourceLimitsActionOptions): ParsedAction {
  const normalized = argv.flatMap((arg) => arg.startsWith("--domain=")
    ? ["--domain", arg.slice("--domain=".length)]
    : [arg]);
  const verb = normalized[0] as ResourceLimitsVerb | undefined;
  if (!verb || ![...PER_SITE_VERBS, ...FLEET_VERBS].includes(verb)) {
    failAction("usage: clp-addons action resource-limits {list|save-category|delete-category|assign|set-default|set-memory|restart-mysql|set-storage|reconcile} | site --domain <domain> | job --job <id>");
  }
  if (FLEET_VERBS.includes(verb)) {
    if (normalized.length > 1) failAction(`${verb} takes no arguments`);
    return { verb, domain: "" };
  }
  let domain = "";
  for (let i = 1; i < normalized.length; i++) {
    if (normalized[i] !== "--domain") failAction(`unknown argument: '${normalized[i]}'`);
    if (i + 1 >= normalized.length) failAction("--domain needs a value");
    domain = normalized[++i]!;
  }
  return {
    verb,
    domain: options.domainValidator ? options.domainValidator(domain) : validateDomain(domain),
  };
}

/** The largest request any verb takes: `assign` naming a whole fleet. */
const MAX_INPUT_BYTES = 256 * 1024;

function requestBody(options: ResourceLimitsActionOptions): Promise<Record<string, unknown>> {
  return readJsonRequest(options.input, MAX_INPUT_BYTES);
}

function categoryRequest(body: Record<string, unknown>): CategoryRequest {
  return {
    id: body.id == null ? null : parseCategoryId(body.id),
    name: oneLine(body.name, "a category name", NAME_MAX, true),
    description: oneLine(body.description, "a category description", DESCRIPTION_MAX, false),
    profile: parseProfile(body.profile),
    storage: parseStorage(body.storage),
  };
}

/** The most domains one assignment may name; a fleet, not an upload. */
const MAX_ASSIGN_DOMAINS = 2_000;

function assignRequest(
  body: Record<string, unknown>,
  options: ResourceLimitsActionOptions,
): { domains: string[]; categoryId: string | null } {
  if (!Array.isArray(body.domains)) failAction("a list of domains is required");
  if (body.domains.length === 0) failAction("no sites were named");
  if (body.domains.length > MAX_ASSIGN_DOMAINS) failAction("too many sites were named at once");
  const validate = options.domainValidator ?? ((value: string) => validateDomain(value));
  const domains = [...new Set(body.domains.map((domain) => {
    if (typeof domain !== "string") failAction("a domain must be text");
    return validate(domain);
  }))];
  return { domains, categoryId: body.categoryId == null ? null : parseCategoryId(body.categoryId) };
}

/** The sites whoever asks has seen to be over at once. */
function knownOver(body: Record<string, unknown>): string[] {
  return Array.isArray(body.over) ? body.over.filter((domain): domain is string => typeof domain === "string") : [];
}

export async function executeResourceLimitsAction(
  argv: string[],
  options: ResourceLimitsActionOptions = {},
): Promise<unknown> {
  if ((options.processUid ?? process.getuid?.()) !== 0) failAction("Resource limits actions must run as root");
  const paths = pathsFor(options);
  const command = options.run ?? runCommand;
  const limits = () => storageLimits(readPolicy(paths.policyFile, paths.rootUid));
  if (argv[0] === "run") return runCount(jobIdArgument(argv.slice(1)), limits, options.storage);
  const { verb, domain } = parseAction(argv, options);

  const complete = <T extends PoolState>(state: T) => ({ ...state, memory: resourceMemoryState(options), storage: storageView(options.storage) });
  const current = () => complete(stateOf(paths, readPolicy(paths.policyFile, paths.rootUid)));
  if (verb === "list") return current();
  if (verb === "reconcile") return reconcileResourceLimits(paths, command, options);
  if (verb === "mail-storage") return mailStorage(mailNearSites, options.storage);
  if (verb === "withdraw-storage") return withdrawStorage(options.storage);
  if (verb === "resume-storage") return resumeStorage(options.storage);
  if (verb === "site") {
    const policy = readPolicy(paths.policyFile, paths.rootUid);
    const site = requireSite(panelSites(paths), domain);
    if (!site.phpVersion) failAction(`'${domain}' has no PHP settings`);
    return stateFor(paths, site, policy);
  }
  if (verb === "restart-mysql") return restartResourceMysql(options);
  const body = await requestBody(options);
  if (verb === "set-memory") return setResourceMemory(body, options);
  if (verb === "set-storage") {
    if (typeof body.on !== "boolean") failAction("name whether storage limits are on");
    await setStorage(body.on, knownOver(body), limits(), options.storage);
    return current();
  }
  if (verb === "save-category") return complete(await saveCategory(paths, categoryRequest(body), knownOver(body), command, options));
  if (verb === "delete-category") return complete(await deleteCategory(paths, parseCategoryId(body.id), command, options));
  if (verb === "assign") {
    const request = assignRequest(body, options);
    return complete(await assignSites(paths, request.domains, request.categoryId, knownOver(body), command, options));
  }
  if (verb === "set-default") return complete(await setDefaultCategory(paths, body.categoryId == null ? null : parseCategoryId(body.categoryId)));
  verb satisfies never;
  failAction(`unknown Resource limits verb '${verb}'`);
}

export async function runResourceLimitsAction(
  argv: string[],
  options: ResourceLimitsActionOptions = {},
): Promise<number> {
  return replyToAction("resource-limits", options.emitReply !== false, async () => {
    if (argv[0] !== "job" && argv[0] !== "watch-job") return executeResourceLimitsAction(argv, options);
    if ((options.processUid ?? process.getuid?.()) !== 0) failAction("Resource limits actions must run as root");
    const id = jobIdArgument(argv.slice(1));
    const jobs = countJobsDir(options.storage);
    const view = () => readCountJob(id, options.storage);
    if (argv[0] === "job") emitJob(jobs, id, view);
    else await watchJob(jobs, id, view);
    return REPLIED;
  });
}

const savedLimits = () => storageLimits(readPolicy(DEFAULT_RESOURCE_LIMITS_ACTION_PATHS.policyFile, 0));

/** What the timer runs every minute while storage limits are on. */
export async function runStorageCheckCommand(argv: string[]): Promise<void> {
  if (argv.length) fatal("storage-check takes no arguments");
  await checkStorage(savedLimits);
}

/** What the boot unit runs, before anything writes as a site's user. */
export async function runStorageBootCommand(argv: string[]): Promise<void> {
  if (argv.length) fatal("storage-boot takes no arguments");
  try { await bootStorage(); } catch (error) { fatal(`storage limits: ${errorMessage(error)}`); }
}
