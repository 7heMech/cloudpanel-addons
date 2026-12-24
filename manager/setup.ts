// Setup, as root reads it: what the enabled addons need fixed now, each
// enabled addon's steps checked against the server, a disabled addon's steps
// offered with Enable, and the guides each administrator started and what they
// skipped or marked as done in them.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { ADDONS, ADDON_NAMES, addonEnabled, addonNews } from "../addons/catalog";
import { detectAddresses } from "../lib/addresses";
import { hasSharedCloudflareStore, readCloudflareStore } from "../lib/cloudflare/store";
import { parsePolicy, parseSecrets } from "../addons/dns/model";
import { SETUP_LEVELS, type ActionNeeded, type ActionNeededCheck, type SetupCheck, type SetupLevel, type SetupStep } from "../lib/addon-definition";
import { writeFileAtomic } from "../lib/atomic-write";
import { errorMessage } from "../lib/errors";
import { withFileLockSync } from "../lib/file-lock";
import { panelCustomDomainCertificate } from "../lib/panel-custom-domain";
import { withPanelDb } from "../lib/panel-db";
import { addonStateDir, CONFIG_DIR, PANEL_DB } from "../lib/paths";
import { readState } from "../lib/root-state";
import { panelUserUid } from "../lib/sso-auth";
import { usageSharingStatus } from "../lib/usage-share";
import type { CheckRequest } from "../lib/update-check";
import { DELEGATABLE_ADDONS } from "../lib/delegated-addons";
import { LOCKABLE_ADDONS } from "../lib/root-locks";
import { guideItems, manualStepIds, openGuides, orderSteps } from "./setup-guides";
import { personalStepUpNotice, stepUpNotices } from "./step-up";
import { proxyHostFromRequest, validProxyHost } from "../lib/request-origin";

export { proxyHostFromRequest, validProxyHost };

const PREFS_FILE = `${addonStateDir("manager")}/setup.json`;
/** The checks' last answer, before anyone's skips, so moving between pages does not run them all again. */
const CACHE_FILE = `${addonStateDir("manager")}/setup-checks.json`;
export const CACHE_MS = 60_000;
/** Root's switch for Setup as a whole: while it exists, nothing is checked, and there are no guides, reminders or pop-ups. */
export const SETUP_OFF_FILE = `${CONFIG_DIR}/setup-off`;
/** How long one check may take before it reads as not checked; the others go on without it. */
export const CHECK_LIMIT_MS = 10_000;

export interface SetupItem {
  id: string;
  level: SetupLevel;
  title: string;
  href: string;
  why?: string;
  /** Declared prerequisite step ids, preserved even after prerequisites complete so path ordering stays stable. */
  requires?: string[];
  /** The addon the step belongs to, offered with Enable while it is off and the step not done; null for one about CloudPanel itself. */
  addon: { name: string; title: string; enabled: boolean } | null;
  state: SetupCheck["state"] | "skipped" | "blocked";
  reason: string;
  /** The check's own reason before prerequisites overrode it with "Needs ... first". */
  ownReason?: string;
  /** Unmet prerequisite steps when state is `blocked`. */
  blockedBy?: { id: string; title: string }[];
}

export interface ActionItem extends ActionNeeded {
  id: string;
  addon: { name: string; title: string } | null;
  /** The administrator a notice is about, who reads it as `own` instead. */
  account?: string;
  own?: ActionNeeded;
  /** Nothing is broken: the Setup page lists it, but nothing leads there because of it. */
  quiet?: true;
}

/** Local server facts that let /addons/setup render guided inline flows without calling external APIs. */
export interface SetupContext {
  customDomain: { name: string; issued: boolean } | null;
  /** External HTTPS hostname detected on the current request when no CloudPanel custom domain exists, such as a Cloudflare Tunnel. */
  proxyHost?: string | null;
  dnsConnected: boolean;
  dnsAutomatic: boolean;
  dnsPanelHost: string | null;
  dnsZones: string[];
  serverIps: { ipv4: string | null; ipv6: string | null };
}

export interface SetupView {
  /** Root switched Setup off; nothing was checked. */
  off: boolean;
  actions: ActionItem[];
  steps: SetupItem[];
  context?: SetupContext;
  /** Enabled addon names on this server: whose release notices count, and which addons a guide marks as off. */
  enabledAddons?: string[];
  /** The guides this administrator started; one with nothing open left no longer counts, see `openGuides`. */
  guides?: string[];
  /** Step ids this administrator skipped, so request-time unblocking still honors skips. */
  skippedIds?: string[];
  /** Steps no check can judge that this administrator marked as done. */
  markedIds?: string[];
  /** Root's usage-sharing answer and the daily check's body as this server would send it. */
  usageSharing?: { answered: boolean; enabled: boolean; lastSentAt: string | null; payload: CheckRequest };
  /** Where this administrator left the pop-up a release opens with. */
  firstRun?: FirstRunState;
  /** The release notices' record: the release they count from, and the ones read on the Addons page. */
  news?: { since: string; seen: string[] };
  /** When root computed `actions` and `steps` (Unix ms), so the manager's quiet cache never outlives root's. */
  checkedAt?: number;
  /** An addon was being switched on or off, so this answer may not be kept. */
  jobActive?: true;
}

/** The pop-up after an install or update, per administrator. */
export interface FirstRunState {
  release: string;
  /** The release notices it had when they last dealt with it, so a later release shows only newer ones. */
  seen?: string[];
  /** Dealt with for this release, or there was nothing to show in it. */
  closed?: true;
  /** Ask later: not before this, and not again in this release after the second time. */
  laterUntil?: number;
  snoozes?: number;
}

export type FirstRunOutcome = "seen" | "later";
export const FIRST_RUN_LATER_MS = 24 * 60 * 60 * 1000;

interface UserPrefs { guides?: string[]; skipped?: string[]; marked?: string[]; firstRun?: FirstRunState }
type Prefs = Record<string, UserPrefs>;

/** CloudPanel's own Remote Backups, which no addon sets up. */
export function remoteBackupsCheck(config: Record<string, string>): SetupCheck {
  const enabled = ["1", "true"].includes((config.remote_backup_enabled ?? "").trim().toLowerCase());
  const provider = (config.remote_backup_storage_provider ?? "").trim();
  if (enabled && provider) return { state: "done", reason: `On, to ${provider}` };
  return { state: "todo", reason: provider ? "Set up but switched off" : "Sites are backed up on this server only" };
}

function panelConfig(panelDb: string): Record<string, string> {
  return withPanelDb(panelDb, (db) => {
    const out: Record<string, string> = {};
    for (const row of db.query<{ key: string; value: unknown }, []>("SELECT key, value FROM config WHERE key LIKE 'remote_backup_%'").all()) {
      out[row.key] = String(row.value ?? "");
    }
    return out;
  });
}

export const CORE_SETUP: SetupStep[] = [
  {
    id: "remote-backups",
    level: "sites",
    title: "Remote backups",
    href: "/admin/remote-backup",
    why: "Stores scheduled site backups off this server so a disk or host failure does not lose data.",
    check: (options) => remoteBackupsCheck(panelConfig(String(options?.panelDb ?? PANEL_DB))),
  },
];

/** Whether anything on this box asks for step-up: lockable or delegatable addons. */
function stepUpApplies(): boolean {
  return [...LOCKABLE_ADDONS, ...DELEGATABLE_ADDONS].some((name) => Object.hasOwn(ADDONS, name) && addonEnabled(ADDONS[name]!));
}

/** What the manager itself raises: a new administrator or 2FA, which cannot confirm step-up for a day. */
export const CORE_ACTIONS: ActionNeededCheck[] = [
  { id: "step-up", check: () => stepUpApplies() ? stepUpNotices() : [] },
];

function readSetupContext(): SetupContext {
  const customDomain = panelCustomDomainCertificate([0, panelUserUid() ?? 0]) ?? null;
  let dnsConnected = false;
  let dnsAutomatic = false;
  let dnsPanelHost: string | null = null;
  let dnsZones: string[] = [];
  let overrideIpv4 = "";
  let overrideIpv6 = "";
  let sharedCf = false;
  try {
    sharedCf = hasSharedCloudflareStore();
    if (sharedCf) {
      const cf = readCloudflareStore();
      dnsConnected = cf.connections.some((connection) => Boolean(cf.tokens[connection.id]));
      dnsZones = [...new Set(cf.reports.flatMap((connection) => connection.zoneNames ?? []))].sort();
    }
  } catch { /* shared Cloudflare state unreadable; DNS's own policy is still read */ }
  try {
    const dir = addonStateDir("dns");
    const raw = readState<unknown>(`${dir}/policy.json`, 0, () => null);
    if (raw !== null) {
      const policy = parsePolicy(raw);
      if (!dnsConnected) {
        const secrets = parseSecrets(readState(`${dir}/secrets.json`, 0, () => ({})));
        dnsConnected = (!sharedCf && policy.connections.some((connection) => Boolean(secrets.cloudflare[connection.id])))
          || (policy.powerdns ?? []).some((connection) => Boolean(secrets.powerdns?.[connection.id]));
      }
      const status = readState<{ connections?: ({ id?: string; zoneNames?: string[] } | null)[] }>(`${dir}/status.json`, 0, () => ({}));
      const pdnsIds = new Set((policy.powerdns ?? []).map((connection) => connection.id));
      const statusZones = (status.connections ?? [])
        .filter((connection) => Boolean(connection) && (!sharedCf || (typeof connection?.id === "string" && pdnsIds.has(connection.id))))
        .flatMap((connection) => connection?.zoneNames ?? []);
      if (statusZones.length) dnsZones = [...new Set([...dnsZones, ...statusZones])].sort();
      dnsAutomatic = policy.automatic;
      dnsPanelHost = policy.panelHost;
      overrideIpv4 = policy.server.ipv4.trim();
      overrideIpv6 = policy.server.ipv6.trim();
    }
  } catch { /* DNS state unreadable or not initialized */ }
  let detected: { ipv4: string | null; ipv6: string | null } = { ipv4: null, ipv6: null };
  try { detected = detectAddresses(); } catch { /* best-effort */ }
  const serverIps = { ipv4: overrideIpv4 || detected.ipv4, ipv6: overrideIpv6 || detected.ipv6 };
  return { customDomain, dnsConnected, dnsAutomatic, dnsPanelHost, dnsZones, serverIps };
}

/** A check's answer, or why there is none: it threw, or it outlasted the limit. */
async function within<T>(run: () => T | Promise<T>, limitMs: number): Promise<{ value: T } | { error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ error: `took longer than ${Math.round(limitMs / 1000)} seconds` }), limitMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(run).then((value) => ({ value }), (error) => ({ error: errorMessage(error) })), late]);
  } finally {
    clearTimeout(timer);
  }
}

interface SetupSource {
  /** Each addon's steps and Action needed checks, in catalog order, and whether it is on. */
  addons: { name: string; title: string; enabled: boolean; steps: SetupStep[]; actions?: ActionNeededCheck[] }[];
  core: SetupStep[];
  coreActions?: ActionNeededCheck[];
}

function catalogSource(): SetupSource {
  return {
    addons: ADDON_NAMES.flatMap((name) => {
      const spec = ADDONS[name]!;
      if (!spec.setup?.length && !spec.actionNeeded?.length) return [];
      return [{ name, title: spec.title, enabled: addonEnabled(spec), steps: spec.setup ?? [], actions: spec.actionNeeded ?? [] }];
    }),
    core: CORE_SETUP,
    coreActions: CORE_ACTIONS,
  };
}

/**
 * What the enabled addons need fixed now. A check that fails or outlasts the
 * limit raises nothing: Action needed is for what is known to be wrong.
 */
export async function actionItems(source: SetupSource = catalogSource(), options: Record<string, unknown> = {}, limitMs = CHECK_LIMIT_MS): Promise<ActionItem[]> {
  const checks = [
    ...(source.coreActions ?? []).map((action) => ({ action, addon: null })),
    ...source.addons.filter((addon) => addon.enabled).flatMap((addon) => (addon.actions ?? []).map((action) => ({ action, addon }))),
  ];
  const found = await Promise.all(checks.map(async ({ action, addon }) => {
    const result = await within(() => action.check(options), limitMs);
    if ("error" in result) return [];
    return result.value.map((found, index): ActionItem => ({
      ...typeof found === "string"
        ? { title: action.title ?? "Action needed", reason: found, href: action.href ?? (addon ? `/addons/${addon.name}/` : "/addons/") }
        : found,
      id: index ? `${action.id}-${index}` : action.id, addon: addon && { name: addon.name, title: addon.title },
    }));
  }));
  return found.flat();
}

/** Every step, by level: CloudPanel's own first, then the addons' in catalog order, with dependents placed under a prerequisite of their level. */
export async function setupSteps(
  prefs: UserPrefs,
  source: SetupSource = catalogSource(),
  options: Record<string, unknown> = {},
  limitMs = CHECK_LIMIT_MS,
): Promise<SetupItem[]> {
  const skipped = new Set(prefs.skipped ?? []);
  const entries = [
    ...source.core.map((step) => ({ step, addon: null })),
    ...source.addons.flatMap((addon) => addon.steps.map((step) => ({ step, addon }))),
  ];
  const raw = await Promise.all(entries.map(async ({ step, addon }): Promise<{ item: SetupItem; step: SetupStep } | null> => {
    const off: SetupCheck | null = addon && !addon.enabled ? { state: "todo", reason: `${addon.title} is off` } : null;
    const checked = async (): Promise<SetupCheck> => {
      const result = await within(() => step.check(options), limitMs);
      return "error" in result ? { state: "todo", reason: `Could not be checked: ${result.error}` } : result.value;
    };
    const found = off && !step.whileOff && !step.hostSpecific ? off : await checked();
    const result = off && (found.state === "todo" || (step.whileOff === "na" && found.state !== "na")) ? off : found;
    if (step.hostSpecific && result.state === "na" && !result.listed) return null;
    const item: SetupItem = {
      id: step.id, level: step.level, title: step.title, href: result.href ?? step.href,
      ...(step.why ? { why: step.why } : {}),
      ...(step.requires?.length ? { requires: step.requires } : {}),
      addon: addon && { name: addon.name, title: addon.title, enabled: addon.enabled },
      state: result.state === "todo" && skipped.has(step.id) ? "skipped" : result.state,
      reason: result.reason,
    };
    return { item, step };
  }));
  const present = raw.filter((entry): entry is { item: SetupItem; step: SetupStep } => entry !== null);
  const byId = new Map(present.map((entry) => [entry.item.id, entry.item]));
  const items = present.map(({ item, step }): SetupItem => {
    if (!step.requires?.length || item.state === "done") return item;
    const unmet = step.requires
      .map((reqId) => byId.get(reqId))
      .filter((req): req is SetupItem => Boolean(req && req.state !== "done"));
    if (!unmet.length) return item;
    return {
      ...item,
      state: "blocked",
      ownReason: item.reason,
      blockedBy: unmet.map((req) => ({ id: req.id, title: req.title })),
      reason: `Needs ${unmet.map((req) => req.title).join(" and ")} first`,
    };
  });
  const order = Object.keys(SETUP_LEVELS) as SetupLevel[];
  return order.flatMap((level) => orderSteps(items.filter((item) => item.level === level)));
}

/** Only what this release keeps: a release candidate also stored Hide. */
function userPrefs(stored: unknown): UserPrefs {
  if (!stored || typeof stored !== "object") return {};
  const { guides, skipped, marked, firstRun } = stored as Record<string, unknown>;
  const ids = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  return idPrefs({ guides: ids(guides), skipped: ids(skipped), marked: ids(marked) }, storedFirstRun(firstRun));
}

function storedFirstRun(stored: unknown): FirstRunState | undefined {
  if (!stored || typeof stored !== "object") return undefined;
  const { release, seen, closed, laterUntil, snoozes } = stored as Record<string, unknown>;
  if (typeof release !== "string") return undefined;
  return {
    release,
    ...(Array.isArray(seen) ? { seen: seen.filter((key): key is string => typeof key === "string") } : {}),
    ...(closed === true ? { closed } : {}),
    ...(typeof laterUntil === "number" ? { laterUntil } : {}),
    ...(typeof snoozes === "number" ? { snoozes } : {}),
  };
}

function idPrefs(lists: Record<"guides" | "skipped" | "marked", Iterable<string>>, firstRun?: FirstRunState): UserPrefs {
  const kept = Object.entries(lists).flatMap(([key, ids]) => {
    const sorted = [...new Set(ids)].sort();
    return sorted.length ? [[key, sorted] as const] : [];
  });
  return { ...Object.fromEntries(kept), ...(firstRun ? { firstRun } : {}) };
}

export function readSetupPrefs(file = PREFS_FILE): Prefs {
  try {
    const stored: unknown = JSON.parse(readFileSync(file, "utf-8"));
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored).map(([user, kept]) => [user, userPrefs(kept)]));
  } catch {
    return {};
  }
}

export function setupOff(file = SETUP_OFF_FILE): boolean {
  return existsSync(file);
}

/** `clp-addons setup on|off`: whether it changed anything. */
export function switchSetup(on: boolean, file = SETUP_OFF_FILE): boolean {
  if (on !== setupOff(file)) return false;
  if (on) rmSync(file, { force: true });
  else writeFileAtomic(file, "Setup is off; clp-addons setup on turns it back on.\n", { mode: 0o644, createParent: true });
  return true;
}

const CACHE_VERSION = 3;
interface Checked { v?: number; gen?: number; at: number; actions: ActionItem[]; steps: SetupItem[]; context?: SetupContext; enabledAddons?: string[] }

const generationFile = (file: string): string => `${file}.gen`;

function checksGeneration(file: string): number {
  try {
    const generation = Number(readFileSync(generationFile(file), "utf-8"));
    return Number.isSafeInteger(generation) && generation > 0 ? generation : 0;
  } catch {
    return 0;
  }
}

/** The generation goes first, so checks still running in another process never bring the old answer back. */
export function clearSetupChecksCache(file = CACHE_FILE): void {
  try { writeFileAtomic(generationFile(file), `${checksGeneration(file) + 1}\n`, { mode: 0o600, createParent: true }); } catch {}
  try { rmSync(file, { force: true }); } catch {}
}

interface SetupCacheOptions {
  file?: string;
  now?: number;
  fresh?: boolean;
  /** An addon is being switched on or off: what the checks find is not kept. */
  jobActive?: boolean;
}

/**
 * The checks' answer, from the cache while it is under a minute old unless
 * `fresh`: opening Setup asks fresh, so what it lists then is current.
 */
export async function cachedChecks(
  compute: () => Promise<Omit<Checked, "at" | "v" | "gen">>,
  cache: SetupCacheOptions = {},
): Promise<Omit<Checked, "v" | "gen">> {
  const file = cache.file ?? CACHE_FILE;
  const now = cache.now ?? Date.now();
  const gen = checksGeneration(file);
  if (!cache.fresh) {
    try {
      const stored = JSON.parse(readFileSync(file, "utf-8")) as Checked;
      if (stored.v === CACHE_VERSION && stored.gen === gen && now - stored.at >= 0 && now - stored.at < CACHE_MS && Array.isArray(stored.actions) && Array.isArray(stored.steps)) {
        return {
          at: stored.at,
          actions: stored.actions,
          steps: stored.steps,
          ...(stored.context ? { context: stored.context } : {}),
          ...(Array.isArray(stored.enabledAddons) ? { enabledAddons: stored.enabledAddons } : {}),
        };
      }
    } catch { /* none yet, or unreadable: check again */ }
  }
  const checked = await compute();
  if (!cache.jobActive && checksGeneration(file) === gen) {
    try {
      writeFileAtomic(file, `${JSON.stringify({ v: CACHE_VERSION, gen, at: now, ...checked })}\n`, { mode: 0o600, createParent: true });
    } catch { /* the answer stands without a cache */ }
  }
  return { at: now, ...checked };
}

export async function setupView(
  user: string,
  file = PREFS_FILE,
  source?: SetupSource,
  options?: Record<string, unknown>,
  offFile = SETUP_OFF_FILE,
  cache: SetupCacheOptions = {},
): Promise<SetupView> {
  const jobActive = cache.jobActive ? { jobActive: true as const } : {};
  // Which addons are on is no check, and their release notices still count.
  const enabled = source ? {} : { enabledAddons: Object.values(ADDONS).filter((spec) => addonEnabled(spec)).map((spec) => spec.name) };
  if (setupOff(offFile)) return { off: true, actions: [], steps: [], ...enabled, ...jobActive };
  const compute = async () => {
    const [actions, steps] = await Promise.all([actionItems(source, options), setupSteps({}, source, options)]);
    return {
      actions,
      steps,
      ...(!source ? { context: readSetupContext() } : {}),
      ...enabled,
    };
  };
  // A source given in place of the catalog is a test's, which the shared cache must not answer for.
  const checked = source ? { at: cache.now ?? Date.now(), ...await compute() } : await cachedChecks(compute, cache);
  // After the checks, which can take seconds: a change saved meanwhile counts.
  const prefs = readSetupPrefs(file)[user] ?? {};
  const skipped = new Set(prefs.skipped ?? []);
  const steps = checked.steps.map((step) => (step.state === "todo" || step.state === "blocked") && skipped.has(step.id) ? { ...step, state: "skipped" as const } : step);
  const usageSharing = source ? null : readUsageSharingView();
  const personal = source ? null : personalAction(user);
  const actions = checked.actions.map((item) => forViewer(item, user));
  return {
    off: false, actions: personal ? [personal, ...actions] : actions, steps,
    ...(checked.context ? { context: checked.context } : {}),
    ...(checked.enabledAddons ? { enabledAddons: checked.enabledAddons } : {}),
    ...(prefs.guides ? { guides: prefs.guides } : {}),
    ...(prefs.skipped ? { skippedIds: prefs.skipped } : {}),
    ...(prefs.marked ? { markedIds: prefs.marked } : {}),
    ...(usageSharing ? { usageSharing } : {}),
    ...(prefs.firstRun ? { firstRun: prefs.firstRun } : {}),
    checkedAt: checked.at,
    ...jobActive,
  };
}

/** An Action needed item's id where it sits beside step ids, which some share. */
export const actionKey = (id: string): string => `action:${id}`;

/** One addon in the update summary: what changed in it, or that it is new. */
export interface UpdateEntry { name: string; title: string; description: string; enabled: boolean; kind: "new" | "changed"; notes: string[]; keys: string[] }

/**
 * What the update summary lists: the enabled addons' unread notices, then the
 * addons added since that are off, which alone are no reason for a summary.
 * `all` keeps those this administrator dealt with in an earlier release. A
 * fresh install has none, since its notices start after the release it
 * installed.
 */
export function updateEntries(view: SetupView, release: string, all = false): UpdateEntry[] {
  const news = view.news;
  if (!news) return [];
  const seen = all ? news.seen : [...news.seen, ...view.firstRun?.seen ?? []];
  const on = new Set(view.enabledAddons ?? []);
  const entries = ADDON_NAMES.flatMap((name): UpdateEntry[] => {
    const found = addonNews(name, release.replace(/^v/, ""), news.since, seen);
    if (!found || (!on.has(name) && found.kind !== "new")) return [];
    const { title, description } = ADDONS[name]!;
    return [{ name, title, description, enabled: on.has(name), ...found }];
  });
  const enabled = entries.filter((entry) => entry.enabled);
  return enabled.length ? [...enabled, ...entries.filter((entry) => !entry.enabled)] : [];
}

/** The notices the pop-up covers, kept as seen once it is dealt with. */
export function firstRunIds(view: SetupView, release: string): string[] {
  return updateEntries(view, release, true).flatMap((entry) => entry.keys);
}

/** Dealt with for this release, or waiting: closed, snoozed twice, or inside an Ask later. */
function firstRunSettled(state: FirstRunState | undefined, release: string, now: number): boolean {
  return state?.release === release && (state.closed === true || (state.snoozes ?? 0) >= 2 || (state.laterUntil ?? 0) > now);
}

/** Whether a release's pop-up is due: unanswered usage sharing, or notices of an update this administrator has not dealt with. */
export function firstRunPending(view: SetupView, release: string, now = Date.now()): boolean {
  if (view.off || firstRunSettled(view.firstRun, release, now)) return false;
  if (view.usageSharing && !view.usageSharing.answered) return true;
  return updateEntries(view, release).length > 0;
}

/** Whether there is an update summary to show again, dealt with or not. Usage sharing alone is not one: Setup asks about it itself. */
export function firstRunHasItems(view: SetupView, release: string): boolean {
  return !view.off && updateEntries(view, release, true).length > 0;
}

/** A release with nothing to pop up is closed at once, so something that turns up later in it waits for the next one. */
export function firstRunNeedsClosing(view: SetupView, release: string, now = Date.now()): boolean {
  return !view.off && !firstRunSettled(view.firstRun, release, now) && !firstRunPending(view, release, now);
}

/** `ids`: the notices the pop-up covers now, kept as seen. */
export function nextFirstRun(state: FirstRunState | undefined, outcome: FirstRunOutcome, ids: string[], release: string, now = Date.now()): FirstRunState {
  if (outcome === "seen") return { release, seen: [...new Set([...state?.seen ?? [], ...ids])], closed: true };
  const same = state?.release === release;
  // Another tab's Ask later, after this release was dealt with or while it waits, changes nothing.
  if (same && (state.closed || (state.laterUntil ?? 0) > now)) return state;
  return { release, ...(state?.seen ? { seen: state.seen } : {}), laterUntil: now + FIRST_RUN_LATER_MS, snoozes: (same ? state.snoozes ?? 0 : 0) + 1 };
}

/** The Action needed items that lead an administrator to Setup. */
export const pressingActions = (view: SetupView): ActionItem[] => view.actions.filter((item) => !item.quiet);

/** What the badge on CloudPanel's own Addons link stands for: Action needed items, else steps left in the guides the administrator started or unread release notices of enabled addons. */
export interface HeaderBadge { actions: number; steps: number; news: boolean }
export interface ViewerBadge extends HeaderBadge { user: string }

/** The unfinished steps of the started guides, as their progress counts them, each once however many list it. */
function stepsLeft(view: SetupView): number {
  const left = openGuides(view).flatMap((guide) => guideItems(view, guide)).filter((step) => step.state === "todo" || step.state === "blocked");
  return new Set(left.map((step) => step.id)).size;
}

export function headerBadge(view: SetupView, release: string): HeaderBadge {
  const news = view.news;
  return {
    actions: pressingActions(view).length,
    steps: stepsLeft(view),
    news: news !== undefined && (view.enabledAddons ?? []).some((name) => addonNews(name, release.replace(/^v/, ""), news.since, news.seen)),
  };
}

/** The badge as a page gets it: named for its administrator, so the tab never draws it for another one. */
export function viewerBadge(view: SetupView, release: string, user: string): ViewerBadge {
  return { ...headerBadge(view, release), user };
}

/** A notice about the viewer's own account in their words; anyone else's without them. */
function forViewer(item: ActionItem, user: string): ActionItem {
  const { account, own, ...shared } = item;
  return account === user && own ? { id: shared.id, addon: shared.addon, ...own } : shared;
}

/** This administrator's own: 2FA to set up before step-up can be confirmed, which the step-up prompt also says when it matters. Outside the shared cache, since it is theirs. */
function personalAction(user: string): ActionItem | null {
  try {
    const found = stepUpApplies() ? personalStepUpNotice(user) : null;
    return found && { ...found, id: "step-up-2fa", addon: null, quiet: true };
  } catch {
    return null;
  }
}

function readUsageSharingView(): SetupView["usageSharing"] | null {
  try {
    return usageSharingStatus(Object.values(ADDONS).filter(addonEnabled).map((spec) => spec.name));
  } catch {
    return null;
  }
}

/**
 * When CloudPanel has no built-in Custom Domain but the administrator reached
 * the panel over a trusted HTTPS hostname through a tunnel or reverse proxy,
 * mark Panel hostname done, unblock Passkeys (keeping its own reason), and keep
 * Panel access open with a reminder that Only through its domain closes 8443.
 */
export function applyRequestOrigin(view: SetupView, proxyHost: string | null): SetupView {
  if (view.off || !proxyHost || view.context?.customDomain) return view;
  const skipped = new Set(view.skippedIds ?? []);
  const context: SetupContext = view.context
    ? { ...view.context, proxyHost }
    : { customDomain: null, proxyHost, dnsConnected: false, dnsAutomatic: false, dnsPanelHost: null, dnsZones: [], serverIps: { ipv4: null, ipv6: null } };
  const steps = view.steps.map((step): SetupItem => {
    if (step.id === "panel-hostname" && step.state !== "done") {
      return { ...step, state: "done", blockedBy: undefined, ownReason: undefined, reason: `CloudPanel answers at ${proxyHost} via a reverse proxy or tunnel` };
    }
    if (step.id === "panel-gate" && step.state !== "done") {
      return {
        ...step,
        state: skipped.has(step.id) ? "skipped" : "todo",
        blockedBy: undefined,
        ownReason: undefined,
        reason: `Reached via ${proxyHost}; choose Only through its domain to close direct port 8443`,
      };
    }
    if (step.state === "blocked" && step.blockedBy?.some((req) => req.id === "panel-hostname")) {
      const remaining = step.blockedBy.filter((req) => req.id !== "panel-hostname");
      if (remaining.length) {
        return { ...step, blockedBy: remaining, reason: `Needs ${remaining.map((req) => req.title).join(" and ")} first` };
      }
      const fallbackPasskeyReason = step.addon && !step.addon.enabled
        ? `${step.addon.title} is off`
        : "No administrator has a security key yet";
      const restored = step.ownReason;
      const reason = step.id === "passkeys"
        ? (restored && !restored.toLowerCase().includes("panel hostname") ? restored : fallbackPasskeyReason)
        : (restored ?? step.reason);
      return { ...step, state: skipped.has(step.id) ? "skipped" : "todo", blockedBy: undefined, ownReason: undefined, reason };
    }
    return step;
  });
  return { ...view, steps, context };
}

export type SetupChange = { skip: string } | { unskip: string } | { mark: string } | { unmark: string }
  /** `reopen`: the steps whose skip or mark goes, so a guide with nothing open starts over. */
  | { start: string; reopen: string[] } | { stop: string }
  /** Guides found finished in `given`; anything the administrator changed since wins. */
  | { finished: string[]; given: Pick<SetupView, "guides" | "skippedIds" | "markedIds"> }
  | { firstRun: FirstRunOutcome; ids: string[]; release: string; now?: number; ifUnchanged?: FirstRunState | null } | { firstRun: "reset" };

export function changeSetupPrefs(user: string, change: SetupChange, file = PREFS_FILE): void {
  withFileLockSync(`${file}.lock`, 5, "another Setup change is being saved", () => {
    const prefs = readSetupPrefs(file);
    const mine = prefs[user] ?? {};
    let firstRun = mine.firstRun;
    const guides = new Set(mine.guides);
    const skipped = new Set(mine.skipped);
    const marked = new Set(mine.marked);
    if ("skip" in change) skipped.add(change.skip);
    else if ("unskip" in change) skipped.delete(change.unskip);
    else if ("mark" in change) marked.add(change.mark);
    else if ("unmark" in change) marked.delete(change.unmark);
    else if ("start" in change) {
      guides.add(change.start);
      for (const id of change.reopen) {
        skipped.delete(id);
        marked.delete(id);
      }
    }
    else if ("stop" in change) guides.delete(change.stop);
    else if ("finished" in change) {
      const { guides: started, skippedIds, markedIds } = change.given;
      if (JSON.stringify([mine.guides, mine.skipped, mine.marked]) !== JSON.stringify([started, skippedIds, markedIds])) return;
      for (const id of change.finished) guides.delete(id);
    }
    // An automatic close read the record before taking the lock; a reset or answer since then wins.
    else if ("ifUnchanged" in change && JSON.stringify(firstRun ?? null) !== JSON.stringify(change.ifUnchanged)) return;
    else firstRun = change.firstRun === "reset" ? undefined : nextFirstRun(firstRun, change.firstRun, change.ids, change.release, change.now);
    const kept = idPrefs({ guides, skipped, marked }, firstRun);
    if (Object.keys(kept).length) prefs[user] = kept;
    else delete prefs[user];
    writeFileAtomic(file, `${JSON.stringify(prefs)}\n`, { mode: 0o600, createParent: true });
  });
}

/** Every step id an addon, CloudPanel or a guide declares, so a skip names a real one. */
export function setupStepIds(source: SetupSource = catalogSource()): string[] {
  return [...[...source.core, ...source.addons.flatMap((addon) => addon.steps)].map((step) => step.id), ...manualStepIds()];
}
