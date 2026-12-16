import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { writeFileAtomic } from "../../lib/atomic-write";
import { errorMessage } from "../../lib/errors";
import { openPanelDatabase } from "../../lib/panel-db";
import { leastRecentlyChecked, pruneFleet } from "./fleet";
import { runWp, wpReply, type WpOptions, type WpSite } from "./wp-cli";

/**
 * `server`: the site runs WordPress Tools' cron job. `own-job`: it has a
 * WP-Cron job of its own, which is left as it is. `multisite`: a network,
 * left alone, since each of its sites needs its own run.
 */
export type WpCronStatus = "server" | "own-job" | "multisite" | "error";

export interface WpCronSiteRecord {
  status: WpCronStatus;
  /** The id of the CloudPanel cron job WordPress Tools added. */
  job: number | null;
  /** Whether WordPress Tools set DISABLE_WP_CRON, so turning off takes it out again. */
  constant: boolean;
  checkedAt: string;
  error: string;
}

export interface WpCronState {
  enabled: boolean;
  sites: Record<string, WpCronSiteRecord>;
}

export interface WpCronSite extends WpSite {
  siteId: number;
  wordpress: boolean;
}

export interface WpCronRun {
  statePath: string;
  runuser: string;
  panelDb: string;
  /** Where CloudPanel writes each site user's crontab, `/etc/cron.d`. */
  cronDir: string;
  /** The WP-CLI the job runs. */
  wpCli: string;
  /** Every site the addon can act as; only WordPress ones get a job. */
  sites: WpCronSite[];
  domains: Set<string>;
  deadline?: number;
}

export interface WpCronResult {
  added: number;
  removed: number;
  checked: number;
  pending: number;
  failed: string[];
}

const STATUSES: WpCronStatus[] = ["server", "own-job", "multisite", "error"];

export function readWpCronState(path: string): WpCronState {
  if (!existsSync(path)) return { enabled: false, sites: {} };
  const state = JSON.parse(readFileSync(path, "utf8")) as WpCronState;
  if (typeof state.enabled !== "boolean" || !state.sites || typeof state.sites !== "object" || Array.isArray(state.sites)) {
    throw new Error("the WP-Cron settings are invalid");
  }
  for (const record of Object.values(state.sites)) {
    if (!record || !STATUSES.includes(record.status) || (record.job !== null && !Number.isInteger(record.job))
      || typeof record.constant !== "boolean" || typeof record.checkedAt !== "string" || typeof record.error !== "string") {
      throw new Error("a WP-Cron site record is invalid");
    }
  }
  return state;
}

export function saveWpCronState(path: string, state: WpCronState): void {
  writeFileAtomic(path, `${JSON.stringify(state)}\n`, { mode: 0o600, createParent: true });
}

/** Whether the pass has anything to do: the policy is on, or jobs it added are still to be removed. */
export function wpCronActive(state: WpCronState): boolean {
  return state.enabled || Object.keys(state.sites).length > 0;
}

// The job WordPress Tools writes, with any PHP version: the site's may change.
const OURS = /^\/usr\/bin\/php\d+\.\d+ \/usr(?:\/local)?\/bin\/wp --path=\S+ --url=https:\/\/\S+ cron event run --due-now --quiet$/;
// Anything else that already runs the site's WP-Cron.
const OWN = /wp-cron\.php|\bcron event run\b/;
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;

export function wpCronCommand(site: WpCronSite, wpCli: string): string {
  if (!/^\d+\.\d+$/.test(site.phpVersion)) throw new Error("the site's PHP version is unavailable");
  if (!SAFE_PATH.test(site.root) || !SAFE_PATH.test(wpCli)) throw new Error("the site's path cannot go into a cron job");
  return `/usr/bin/php${site.phpVersion} ${wpCli} --path=${site.root} --url=https://${site.domain} cron event run --due-now --quiet`;
}

/** Every five minutes, at a minute of its own, so a box's sites do not all start together. */
export function wpCronMinute(domain: string): string {
  return `${parseInt(createHash("sha256").update(domain).digest("hex").slice(0, 8), 16) % 5}-59/5`;
}

interface CronRow {
  id: number;
  minute: string;
  hour: string;
  day: string;
  month: string;
  weekday: string;
  command: string;
}

function cronRows(db: Database, siteId: number): CronRow[] {
  return db.query<CronRow, [number]>(
    "SELECT id, minute, hour, day, month, weekday, command FROM cron_job WHERE site_id = ? ORDER BY id;",
  ).all(siteId);
}

/** What CloudPanel writes to `/etc/cron.d/<user>` from the site's cron jobs. */
export function crontabContent(user: string, rows: CronRow[]): string {
  return `${['MAILTO=""', ...rows.map((row) => `${row.minute} ${row.hour} ${row.day} ${row.month} ${row.weekday} ${user} ${row.command}`)].join("\n")}\n`;
}

/**
 * Changes a site's cron jobs as CloudPanel's Cron Jobs tab does: the rows in
 * its database, then the site user's crontab rewritten from them, in one write
 * transaction so CloudPanel's own edit cannot land in between.
 */
function changeCronJobs<T>(run: WpCronRun, site: WpCronSite, change: (db: Database, rows: CronRow[]) => T): T {
  if (!/^[A-Za-z0-9_-]+$/.test(site.user)) throw new Error("the site user's name cannot be a crontab file");
  const db = openPanelDatabase(run.panelDb, false, 5000);
  try {
    return db.transaction(() => {
      const result = change(db, cronRows(db, site.siteId));
      const path = join(run.cronDir, site.user);
      const content = crontabContent(site.user, cronRows(db, site.siteId));
      if (!existsSync(path) || readFileSync(path, "utf8") !== content) writeFileAtomic(path, content, { mode: 0o644 });
      return result;
    }).immediate();
  } finally {
    db.close();
  }
}

function panelNow(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

/**
 * Keeps the site's job: added when it has none, its command brought up to the
 * site's PHP version, and taken out again if a job of the site's own appears.
 * A schedule changed in CloudPanel is kept. Returns whether a job was added.
 */
function ensureJob(run: WpCronRun, site: WpCronSite, record: WpCronSiteRecord): boolean {
  return changeCronJobs(run, site, (db, rows) => {
    const ours = record.job === null ? undefined : rows.find((row) => row.id === record.job && OURS.test(row.command));
    if (!ours) record.job = null;
    if (rows.some((row) => row !== ours && OWN.test(row.command))) {
      if (ours) db.query("DELETE FROM cron_job WHERE id = ?;").run(ours.id);
      record.job = null;
      record.status = "own-job";
      return false;
    }
    record.status = "server";
    const command = wpCronCommand(site, run.wpCli);
    if (ours) {
      if (ours.command !== command) db.query("UPDATE cron_job SET command = ?, updated_at = ? WHERE id = ?;").run(command, panelNow(), ours.id);
      return false;
    }
    const now = panelNow();
    const inserted = db.query(
      "INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command) VALUES (?, ?, ?, ?, '*', '*', '*', '*', ?);",
    ).run(site.siteId, now, now, wpCronMinute(site.domain), command);
    record.job = Number(inserted.lastInsertRowid);
    return true;
  });
}

function removeJob(run: WpCronRun, site: WpCronSite, job: number): void {
  changeCronJobs(run, site, (db, rows) => {
    const ours = rows.find((row) => row.id === job && OURS.test(row.command));
    if (ours) db.query("DELETE FROM cron_job WHERE id = ?;").run(ours.id);
  });
}

const STATUS_MARKER = "CLP-ADDONS-WP-CRON:";
const STATUS_PHP = `echo "\\n" . '${STATUS_MARKER}' . wp_json_encode(array(
  'multisite' => is_multisite(),
  'disabled' => defined('DISABLE_WP_CRON') && DISABLE_WP_CRON
));`;

async function siteStatus(run: WpCronRun, site: WpCronSite, options: WpOptions, deadline: number): Promise<{ multisite: boolean; disabled: boolean }> {
  const reply = wpReply<{ multisite?: unknown; disabled?: unknown }>(await runWp(run, site, ["eval", STATUS_PHP], options, deadline), STATUS_MARKER);
  if (typeof reply.multisite !== "boolean" || typeof reply.disabled !== "boolean") {
    throw new Error("WP-CLI returned no WP-Cron status; check that the site loads in WordPress");
  }
  return { multisite: reply.multisite, disabled: reply.disabled };
}

async function removeConstant(run: WpCronRun, site: WpCronSite, options: WpOptions, deadline: number): Promise<void> {
  try {
    await runWp(run, site, ["config", "delete", "DISABLE_WP_CRON", "--type=constant"], options, deadline);
  } catch (error) {
    // Already gone from wp-config.php, which is what removing it was for.
    if (!/is not defined/.test(errorMessage(error))) throw error;
  }
}

/**
 * One pass. With the policy on, every WordPress site gets the job and
 * DISABLE_WP_CRON; a site already done costs one database transaction, and
 * WP-CLI runs only for a site not yet checked or one that failed. With it
 * off, what WordPress Tools added comes out again, site by site.
 */
export async function syncWpCron(run: WpCronRun, options: WpOptions & { now?: () => Date } = {}): Promise<WpCronResult> {
  const state = readWpCronState(run.statePath);
  const save = () => saveWpCronState(run.statePath, state);
  // CloudPanel deletes a deleted site's cron jobs with it.
  if (Object.keys(pruneFleet(state, run.domains)).length) save();
  const result: WpCronResult = { added: 0, removed: 0, checked: 0, pending: 0, failed: [] };
  const deadline = run.deadline ?? Date.now() + 45_000;
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const sites = new Map(run.sites.map((site) => [site.domain, site]));

  if (!state.enabled) {
    for (const [domain, record] of Object.entries(state.sites)) {
      if (Date.now() > deadline - 1_000) { result.pending++; continue; }
      const site = sites.get(domain);
      try {
        // WordPress starts its cron on visits again before the job goes.
        if (record.constant && site?.wordpress) await removeConstant(run, site, options, deadline);
        record.constant = false;
        if (record.job !== null) {
          if (!site) throw new Error("the site's account cannot be resolved, so its cron job stays");
          removeJob(run, site, record.job);
          record.job = null;
        }
        delete state.sites[domain];
        result.removed++;
      } catch (error) {
        Object.assign(record, { status: "error", checkedAt: now(), error: errorMessage(error) });
        result.failed.push(`${domain}: ${record.error}`);
      }
      save();
    }
    return result;
  }

  const wordpress = run.sites.filter((site) => site.wordpress);
  for (const [index, site] of leastRecentlyChecked(wordpress, state.sites).entries()) {
    const previous = state.sites[site.domain];
    if (previous?.status === "multisite") continue;
    const before = JSON.stringify(previous ?? null);
    const record: WpCronSiteRecord = previous ?? { status: "error", job: null, constant: false, checkedAt: "", error: "" };
    const checked = previous && previous.status !== "error";
    if (!checked && Date.now() > deadline - 1_000) { result.pending++; continue; }
    if (!checked) options.onProgress?.({ completed: index, total: wordpress.length, site: site.domain });
    try {
      if (checked) {
        if (ensureJob(run, site, record)) result.added++;
      } else {
        const found = await siteStatus(run, site, options, deadline);
        if (found.multisite) {
          record.status = "multisite";
        } else {
          // The job is recorded before WordPress stops starting its cron on visits.
          if (ensureJob(run, site, record)) result.added++;
          state.sites[site.domain] = record;
          save();
          if (!found.disabled) {
            await runWp(run, site, ["config", "set", "DISABLE_WP_CRON", "true", "--raw", "--type=constant"], options, deadline);
            record.constant = true;
          }
        }
        record.checkedAt = now();
        record.error = "";
        result.checked++;
      }
    } catch (error) {
      Object.assign(record, { status: "error", checkedAt: now(), error: errorMessage(error) });
      result.failed.push(`${site.domain}: ${record.error}`);
    }
    state.sites[site.domain] = record;
    if (JSON.stringify(record) !== before) save();
  }
  return result;
}
