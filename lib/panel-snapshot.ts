// The port-collision check needs the panel's site list, but the panel database
// also holds password hashes and site credentials, and the app's site user
// cannot read /home/clp at all. So the root gateway daemon queries the panel
// database, reads non-secret columns only, and returns sanitized data over its
// UNIX domain socket. The app must never import this file.

import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { PANEL_DB, STATE_DIR } from "./paths";
import { STAND_INS_FILE, standInDomains } from "./stand-ins";
import { PORT_RANGE, type PanelSnapshot, type SanitizedSite } from "./snapshot-reader";
import { panelPublicIp, readPanelPublicIp } from "./panel-public-ip";
import { errorMessage } from "./errors";

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const PROXY_PORT_RE = /:(\d{2,5})(?:\/|$)/;

type SiteRow = {
  domain_name: string | number | null;
  user: string | number | null;
  type: string | number | null;
  varnish_cache: string | number | null;
  reverse_proxy_url: string | number | null;
};

type ValueRow = { value: string | number | null };

interface PanelDatabaseSnapshot {
  allocatedPorts: number[];
  sites: SanitizedSite[];
}

function emptyPanelDatabaseSnapshot(): PanelDatabaseSnapshot {
  return { allocatedPorts: [], sites: [] };
}

export { readPanelPublicIp };

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
}

function databaseExists(databasePath: string): boolean {
  try {
    statSync(databasePath);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw new Error(`cannot inspect panel database ${databasePath}: ${errorMessage(error)}`, { cause: error });
  }
}

function queryRows<ReturnType>(db: Database, sql: string, table: string, optional = false): ReturnType[] {
  try {
    return db.query<ReturnType, []>(sql).all();
  } catch (error) {
    const message = errorMessage(error);
    if (optional && (message === `no such table: ${table}` || message === `no such table: main.${table}`)) {
      // These tables vary between CloudPanel versions; an absent optional table contributes no data.
      return [];
    }
    const requiredness = optional ? "optional" : "required";
    throw new Error(`cannot read ${requiredness} panel table ${table}: ${message}`, { cause: error });
  }
}

/**
 * The site list, with Varnish capability when this CloudPanel version records
 * it, and reverse-proxy URLs in one scan of `site`. The Varnish column arrived
 * with Varnish support, so a panel without it reports no Varnish sites rather
 * than failing the whole snapshot the port allocator needs.
 */
function siteRowsWithVarnish(db: Database): SiteRow[] {
  try {
    return queryRows<SiteRow>(db, "SELECT domain_name, user, type, varnish_cache, reverse_proxy_url FROM site;", "site");
  } catch (error) {
    if (!/no such column: varnish_cache/.test(errorMessage(error))) throw error;
    return queryRows<SiteRow>(db, "SELECT domain_name, user, type, 0 AS varnish_cache, reverse_proxy_url FROM site;", "site");
  }
}

function asText(value: string | number | null): string {
  return value === null ? "" : String(value);
}

function addPort(ports: Set<number>, raw: string | number | null): void {
  const n = Number.parseInt(asText(raw).trim(), 10);
  if (Number.isInteger(n) && n > 0 && n < 65536) ports.add(n);
}

function closeDatabase(db: Database | undefined): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // The useful failure is the snapshot/open error; cleanup remains best effort.
  }
}

/**
 * Opens the panel database read-only inside one read transaction, so every
 * query sees the same committed snapshot (including committed WAL pages)
 * without copying the database file or modifying SQLite sidecars.
 */
function openConsistentSnapshot(databasePath: string): Database {
  let db: Database | undefined;
  try {
    db = new Database(databasePath, { readonly: true });
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    db.exec("BEGIN;");
    // Acquires the shared/WAL read snapshot immediately and validates the
    // SQLite header before table queries run.
    db.query("SELECT 1 FROM sqlite_master LIMIT 1;").get();
    const result = db;
    db = undefined;
    return result;
  } catch (error) {
    closeDatabase(db);
    throw new Error(`unable to create panel database snapshot ${databasePath}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

export function readPanelDatabase(databasePath = PANEL_DB, standInsFile = STAND_INS_FILE, rootUid = 0): PanelDatabaseSnapshot {
  if (!databaseExists(databasePath)) return emptyPanelDatabaseSnapshot();

  const db = openConsistentSnapshot(databasePath);
  const ports = new Set<number>();
  const sites: SanitizedSite[] = [];
  try {
    const standIns = standInDomains(standInsFile, rootUid, db);
    for (const row of siteRowsWithVarnish(db)) {
      const domain = asText(row.domain_name);
      if (domain && !standIns.has(domain)) {
        sites.push({
          domain,
          user: asText(row.user),
          type: asText(row.type),
          varnishCache: Boolean(Number(row.varnish_cache)),
        });
      }
      const proxyUrl = asText(row.reverse_proxy_url);
      if (proxyUrl) {
        const m = PROXY_PORT_RE.exec(proxyUrl);
        if (m) addPort(ports, m[1] ?? null);
      }
    }

    for (const row of queryRows<ValueRow>(
      db,
      "SELECT pool_port AS value FROM php_settings WHERE pool_port IS NOT NULL;",
      "php_settings",
      true,
    )) addPort(ports, row.value);
    for (const row of queryRows<ValueRow>(
      db,
      "SELECT port AS value FROM nodejs_settings WHERE port IS NOT NULL;",
      "nodejs_settings",
      true,
    )) addPort(ports, row.value);
    for (const row of queryRows<ValueRow>(
      db,
      "SELECT port AS value FROM python_settings WHERE port IS NOT NULL;",
      "python_settings",
      true,
    )) addPort(ports, row.value);
  } finally {
    try { db.exec("COMMIT;"); } catch {}
    closeDatabase(db);
  }

  return { allocatedPorts: [...ports].sort((a, b) => a - b), sites };
}

export function getLivePanelInfo(databasePath = PANEL_DB): PanelSnapshot {
  if (process.getuid && process.getuid() !== 0 && databasePath === PANEL_DB) {
    throw new Error("getLivePanelInfo must run as root; consumers query the root gateway daemon instead");
  }

  const panel = readPanelDatabase(databasePath);
  const ports = new Set<number>(panel.allocatedPorts);
  const sites = panel.sites;

  // Ports the addons have already handed out, which the panel does not know
  // about: an addon that runs instances records each one's port in
  // `<its state directory>/<instance>/meta.json`. A stopped instance still holds
  // its port but is not listening, so the `ss` scan below would miss it.
  let addonDirs: string[] = [];
  try {
    addonDirs = readdirSync(STATE_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${STATE_DIR}/${entry.name}`);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw new Error(`cannot read ${STATE_DIR}: ${errorMessage(error)}`, { cause: error });
  }
  for (const stateDir of addonDirs) {
    try {
      for (const entry of readdirSync(stateDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const meta = `${stateDir}/${entry.name}/meta.json`;
        if (!existsSync(meta)) continue;
        try {
          addPort(ports, String(JSON.parse(readFileSync(meta, "utf-8")).port));
        } catch {
          // A half-written meta file should not abort the whole snapshot.
        }
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") continue;
      throw new Error(`cannot read addon state directory ${stateDir}: ${errorMessage(error)}`, { cause: error });
    }
  }

  try {
    const ss = execFileSync("ss", ["-tlnH"], { encoding: "utf-8" });
    for (const m of ss.matchAll(/:(\d{2,5})\s/g)) addPort(ports, m[1] ?? null);
  } catch {
    // ss absent is survivable; the database and disk scans still apply.
  }

  const publicIp = panelPublicIp();
  return {
    updatedAt: new Date().toISOString(),
    portRange: PORT_RANGE,
    allocatedPorts: [...ports].sort((a, b) => a - b),
    sites,
    ...(publicIp ? { publicIp } : {}),
  };
}
