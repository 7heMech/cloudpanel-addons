import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Database } from "bun:sqlite";
import { writeFileAtomic } from "../../lib/atomic-write";
import { errorMessage } from "../../lib/errors";
import { openPanelDatabase, withPanelDb } from "../../lib/panel-db";
import { HOSTNAME_RE, matchesEntire } from "../../lib/validate";
import { leastRecentlyChecked, pruneFleet } from "./fleet";
import { runWp, wpReply, type WpOptions, type WpSite } from "../../lib/wp-cli";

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
  /** Who owns the crontabs there: root. */
  cronUid: number;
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

/**
 * Disabling WordPress Tools while WP-Cron is off but still cleaning up would
 * leave those jobs and DISABLE_WP_CRON behind permanently.
 */
export function requireWpCronSettled(path: string): void {
  if (!existsSync(path)) return;
  let state: WpCronState;
  try {
    state = readWpCronState(path);
  } catch (error) {
    throw new Error(`${path} cannot be read (${errorMessage(error)}); restore or remove it after checking each site's Cron Jobs and wp-config.php, then retry`);
  }
  if (!state.enabled && Object.keys(state.sites).length > 0) {
    throw new Error("WP-Cron is still removing its cron jobs; wait for the cleanup pass or run clp-addons action wp-tools sync, then retry");
  }
}

// The job WordPress Tools writes for the site, with any PHP version or WP-CLI location: the site's PHP may change.
// The first release candidates of 2.2.0 wrote it without the start.
const OURS = /^(?:sleep \d{1,2}; flock -no ~ nice -n 10 )?\/usr\/bin\/php\d+\.\d+ \/usr(?:\/local)?\/bin\/wp (.*)$/;

function isOurs(command: string, site: WpCronSite): boolean {
  const args = OURS.exec(command)?.[1];
  if (!args) return false;
  const suffix = ` --url=https://${site.domain} cron event run --due-now --quiet`;
  if (!args.startsWith("--path=") || !args.endsWith(suffix)) return false;
  const path = args.slice("--path=".length, -suffix.length);
  if (path === site.root) return true;
  // Follow a CloudPanel root_directory rename under the same parent htdocs directory,
  // while leaving an operator's subfolder edit (such as .../blog) untouched.
  const folder = basename(path);
  return SAFE_PATH.test(path) && folder !== "." && folder !== ".." && !path.split("/").includes("..") && dirname(path) === dirname(site.root);
}
// Anything else that already runs this site's WP-Cron: `wp-cron.php` in the
// site's own folder or at its domain, or `cron event run` naming that folder or
// domain itself, not a WordPress in a subfolder.
function isOwnJob(command: string, site: WpCronSite): boolean {
  if (isOurs(command, site)) return false;
  const folder = `(?<![\\w.-])${escapeRegExp(`htdocs/${basename(site.root)}`)}`;
  const domain = `//${escapeRegExp(site.domain)}`;
  if (new RegExp(`(?:${folder}|${domain})/wp-cron\\.php`).test(command)) return true;
  return /\bcron event run\b/.test(command) && new RegExp(`(?:${folder}|${domain})/?(?=$|[\\s;&|'"])`).test(command);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;

/**
 * WP-CLI ignores WordPress's own lock, so `flock` on the user's home, which
 * leaves no file behind, skips a run while the last one is still going. `-o`
 * keeps the lock from a process a plugin leaves running in the background.
 * CloudPanel's form refuses `clp`, `root`, `ubuntu` and `www-data`, and its
 * column is 255 characters wide.
 */
export function wpCronCommand(site: WpCronSite, wpCli: string): string {
  if (!/^\d+\.\d+$/.test(site.phpVersion)) throw new Error("the site's PHP version is unavailable");
  if (!SAFE_PATH.test(site.root) || !SAFE_PATH.test(wpCli)) throw new Error("the site's path cannot go into a cron job");
  if (!matchesEntire(HOSTNAME_RE, site.domain)) throw new Error("the site's domain cannot go into a cron job");
  return `sleep ${domainHash(site.domain, 8) % 60}; flock -no ~ nice -n 10 /usr/bin/php${site.phpVersion} ${wpCli} --path=${site.root} --url=https://${site.domain} cron event run --due-now --quiet`;
}

const domainHash = (domain: string, at: number) => parseInt(createHash("sha256").update(domain).digest("hex").slice(at, at + 8), 16);

/** Every five minutes, at a minute of its own, and in it a second of its own, so a box's sites do not all start together. */
export function wpCronMinute(domain: string): string {
  return `${domainHash(domain, 0) % 5}-59/5`;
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
    "SELECT id, minute, hour, day, month, weekday, command FROM cron_job WHERE site_id = ? ORDER BY created_at DESC, id DESC;",
  ).all(siteId);
}

function cronLine(user: string, row: CronRow): string {
  return `${row.minute} ${row.hour} ${row.day} ${row.month} ${row.weekday} ${user} ${row.command}`;
}

/** What CloudPanel writes to `/etc/cron.d/<user>` from the site's cron jobs. */
export function crontabContent(user: string, rows: CronRow[]): string {
  return `${['MAILTO=""', ...rows.map((row) => cronLine(user, row))].join("\n")}\n`;
}

// Root writes these rows: a schedule field that is not one token, or a line
// break anywhere, would let a row add a line of its own, run as anyone.
const SCHEDULE_FIELD = /^[0-9A-Za-z*,/-]{1,16}$/;
const CRON_LINE = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\S+)\s+(.+)$/;

function checkRows(rows: CronRow[]): void {
  for (const row of rows) {
    if (![row.minute, row.hour, row.day, row.month, row.weekday].every((field) => SCHEDULE_FIELD.test(field))
      || !row.command || /[\x00\n\x0b\x0c]/.test(row.command)) {
      throw new Error("one of the site's cron jobs cannot be written to its crontab; fix it in CloudPanel's Cron Jobs tab");
    }
  }
}

function isOursCronLine(line: string, site: WpCronSite): boolean {
  const match = CRON_LINE.exec(line.trim());
  return Boolean(match && match[1] === site.user && isOurs(match[2]!, site));
}

/** Only a file whose non-MAILTO lines all match known CloudPanel rows or our own command may be replaced. */
function replaceable(path: string, site: WpCronSite, uid: number, known: Set<string>): boolean {
  if (!existsSync(path)) return true;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== uid) return false;
  return readFileSync(path, "utf8").split("\n").every((line) =>
    !line || line === 'MAILTO=""' || known.has(line) || isOursCronLine(line, site));
}

/**
 * Changes a site's cron jobs as CloudPanel's Cron Jobs tab does: the rows in
 * its database, then the site user's crontab rewritten from them, in one write
 * transaction so CloudPanel's own edit cannot land in between.
 */
function changeCronJobs<T>(run: WpCronRun, site: WpCronSite, change: (db: Database, rows: CronRow[]) => T): T | null {
  if (!/^[A-Za-z0-9_-]+$/.test(site.user) || site.user.startsWith("clp-addons")) throw new Error("the site user's name cannot be a crontab file");
  const path = join(run.cronDir, site.user);
  const db = openPanelDatabase(run.panelDb, false, 5000);
  // What the file held before this change, for a commit that fails after it was written.
  let previous: string | null | undefined;
  try {
    return db.transaction(() => {
      // The site may have gone, or its user been given to another, since the pass read the sites.
      const owners = db.query<{ id: number; domain_name: string }, [string]>("SELECT id, domain_name FROM site WHERE user = ?;").all(site.user);
      if (!owners.some((owner) => owner.id === site.siteId && owner.domain_name === site.domain)) return null;
      if (owners.length > 1) throw new Error("another site shares this site's user, so its crontab is left alone");
      const before = cronRows(db, site.siteId);
      checkRows(before);
      const result = change(db, before);
      const after = cronRows(db, site.siteId);
      checkRows(after);
      const content = crontabContent(site.user, after);
      const exists = existsSync(path);
      const changed = JSON.stringify(before) !== JSON.stringify(after);
      const hasOurs = after.some((row) => isOurs(row.command, site));
      if (changed || (hasOurs && (exists ? readFileSync(path, "utf8") !== content : after.length > 0))) {
        const known = new Set([...before, ...after].map((row) => cronLine(site.user, row)));
        if (!replaceable(path, site, run.cronUid, known)) throw new Error(`${path} is not this site's crontab, so it is left alone`);
        previous = exists ? readFileSync(path, "utf8") : null;
        writeFileAtomic(path, content, { mode: 0o644 });
      }
      return result;
    }).immediate();
  } catch (error) {
    if (previous === null) rmSync(path, { force: true });
    else if (previous !== undefined) writeFileAtomic(path, previous, { mode: 0o644 });
    throw error;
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
  // Only a committed change reaches the record; a rolled-back one leaves it as it was.
  const draft = { ...record };
  const added = changeCronJobs(run, site, (db, rows) => applyJob(run, site, draft, db, rows));
  if (added === null) throw new Error("CloudPanel no longer has this site");
  Object.assign(record, draft);
  return added;
}

function applyJob(run: WpCronRun, site: WpCronSite, record: WpCronSiteRecord, db: Database, rows: CronRow[]): boolean {
  // The recorded row, or one whose id was lost to an interrupted pass.
  const ours = rows.find((row) => row.id === record.job && isOurs(row.command, site)) ?? rows.find((row) => isOurs(row.command, site));
  record.job = ours?.id ?? null;
  for (const extra of rows.filter((row) => row !== ours && isOurs(row.command, site))) db.query("DELETE FROM cron_job WHERE id = ?;").run(extra.id);
  if (rows.some((row) => isOwnJob(row.command, site))) {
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
}

/** Every row of ours, the recorded one or one whose id an interrupted pass never saved. */
function removeJob(run: WpCronRun, site: WpCronSite): void {
  const removed = changeCronJobs(run, site, (db, rows) => {
    for (const row of rows.filter((row) => isOurs(row.command, site))) {
      db.query("DELETE FROM cron_job WHERE id = ?;").run(row.id);
    }
    return true;
  });
  if (removed === null) throw new Error("the site changed in CloudPanel during cleanup, so its cron job stays for the next pass");
}

interface CronSnapshot {
  /** The sites CloudPanel runs as each user. */
  owners: Map<string, { id: number; domain_name: string }[]>;
  jobs: Map<number, CronRow[]>;
}

/** Every site's cron jobs in one read, or null when the panel's database cannot give them. */
function cronSnapshot(panelDb: string): CronSnapshot | null {
  try {
    return withPanelDb(panelDb, (db) => ({
      owners: Map.groupBy(db.query<{ id: number; domain_name: string; user: string }, []>("SELECT id, domain_name, user FROM site;").all(), (row) => row.user),
      jobs: Map.groupBy(db.query<CronRow & { site_id: number }, []>(
        "SELECT site_id, id, minute, hour, day, month, weekday, command FROM cron_job ORDER BY created_at DESC, id DESC;",
      ).all(), (row) => row.site_id),
    }));
  } catch {
    return null;
  }
}

/** Whether `ensureJob` would change nothing, so the site needs no write transaction; one it could only refuse is not settled. */
function jobSettled(run: WpCronRun, site: WpCronSite, record: WpCronSiteRecord, snapshot: CronSnapshot): boolean {
  const owners = snapshot.owners.get(site.user) ?? [];
  if (owners.length !== 1 || owners[0]!.id !== site.siteId || owners[0]!.domain_name !== site.domain) return false;
  const rows = snapshot.jobs.get(site.siteId) ?? [];
  const ours = rows.filter((row) => isOurs(row.command, site));
  if (rows.some((row) => isOwnJob(row.command, site))) return !ours.length && record.status === "own-job" && record.job === null;
  try {
    checkRows(rows);
    return ours.length === 1 && record.status === "server" && record.job === ours[0]!.id
      && ours[0]!.command === wpCronCommand(site, run.wpCli)
      && readFileSync(join(run.cronDir, site.user), "utf8") === crontabContent(site.user, rows);
  } catch {
    return false;
  }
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

const CONFIG_WRITE_BUDGET_MS = 10_000;

/**
 * One pass. With the policy on, every WordPress site gets the job and
 * DISABLE_WP_CRON; one read finds the sites already done, only a site that
 * needs a change takes a write transaction, and WP-CLI runs only for a site
 * not yet checked or one that failed. With it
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
      const site = sites.get(domain);
      const needsConfigWrite = Boolean((record.constant || record.job !== null) && site?.wordpress);
      if (Date.now() > deadline - (needsConfigWrite ? CONFIG_WRITE_BUDGET_MS : 1_000)) { result.pending++; continue; }
      try {
        // WordPress starts its cron on visits again before the job goes. A
        // site that loses our job loses the constant too, whoever set it, or
        // nothing would run its cron: a Stager clone copies it, for one.
        if (record.constant || record.job !== null) {
          if (!site) throw new Error("the site's account cannot be resolved, so DISABLE_WP_CRON stays");
          if (site.wordpress) await removeConstant(run, site, options, deadline);
          record.constant = false;
        }
        if (record.job !== null && !site) throw new Error("the site's account cannot be resolved, so its cron job stays");
        // A setup that never finished may have added a row it did not record.
        if (site && (record.job !== null || record.status === "server" || record.status === "error")) removeJob(run, site);
        record.job = null;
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
  const ordered = leastRecentlyChecked(wordpress, state.sites);
  const snapshot = cronSnapshot(run.panelDb);
  for (let index = 0; index < ordered.length; index++) {
    const site = ordered[index]!;
    const previous = state.sites[site.domain];
    if (previous?.status === "multisite") continue;
    const before = JSON.stringify(previous ?? null);
    const record: WpCronSiteRecord = previous ?? { status: "error", job: null, constant: false, checkedAt: "", error: "" };
    const checked = previous && previous.status !== "error";
    if (!checked && Date.now() > deadline - 1_000) { result.pending++; continue; }
    if (!checked) options.onProgress?.({ completed: index, total: wordpress.length, site: site.domain });
    try {
      if (checked) {
        if (!(snapshot && jobSettled(run, site, record, snapshot)) && ensureJob(run, site, record)) result.added++;
      } else {
        const found = await siteStatus(run, site, options, deadline);
        if (found.multisite) {
          record.status = "multisite";
        } else {
          // Saved unfinished before the row is added, so a pass that stops
          // before recording it leaves switch-off a record to find it by.
          Object.assign(record, { status: "error", error: "the setup was interrupted; the next pass finishes it" });
          state.sites[site.domain] = record;
          save();
          // The job is recorded before WordPress stops starting its cron on visits.
          if (ensureJob(run, site, record)) result.added++;
          const status = record.status;
          if (!found.disabled) {
            // WP-CLI writes wp-config.php non-atomically; never risk SIGKILL mid-write near the deadline.
            if (Date.now() > deadline - CONFIG_WRITE_BUDGET_MS) {
              throw new Error("not enough time left in the pass to update wp-config.php; the next pass finishes it");
            }
            // Saved unfinished, with the constant marked as ours before WP-CLI
            // writes it: an interrupted setup is checked again, and switch-off
            // takes out a constant that may have landed.
            record.constant = true;
            Object.assign(record, { status: "error", error: "the setup was interrupted; the next pass finishes it" });
            state.sites[site.domain] = record;
            save();
            await runWp(run, site, ["config", "set", "DISABLE_WP_CRON", "true", "--raw", "--type=constant"], options, deadline);
          }
          record.status = status;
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
