import { errorMessage } from "./errors";
import { Database } from "bun:sqlite";
import { failAction } from "./action";
import { readable } from "./files";
import { standInDomains } from "./stand-ins";

export function withPanelDb<T>(path: string, read: (db: Database) => T): T {
  if (!readable(path)) throw new Error("panel database is not readable");
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return read(db);
  } finally {
    db.close();
  }
}

/** A CloudPanel `created_at`, stored as UTC without a zone, in Unix milliseconds; 0 when it does not parse. */
export function panelTime(value: unknown): number {
  const text = String(value ?? "").replace(" ", "T");
  const time = Date.parse(/Z$|[+-]\d\d:\d\d$/.test(text) ? text : `${text}Z`);
  return Number.isFinite(time) ? time : 0;
}

export function openPanelDatabase(path: string, readOnly = false, busyTimeoutMs = 5000): Database {
  try {
    const db = new Database(path, { create: false, ...(readOnly ? { readonly: true } : { readwrite: true }) });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    return db;
  } catch (error) {
    failAction(`CloudPanel database could not be opened: ${errorMessage(error)}`);
  }
}

export function hasSite(db: Database, domain: string): boolean {
  return db.query("SELECT 1 FROM site WHERE domain_name = ? LIMIT 1;").get(domain) != null;
}

/** Returns every site domain recorded in CloudPanel's database, with `readable: false` if the DB cannot be opened. */
export function readPanelSiteDomains(panelDb: string): { readable: boolean; domains: Set<string> } {
  if (!readable(panelDb)) return { readable: false, domains: new Set() };
  try {
    const rows = withPanelDb(panelDb, (db) => db.query("SELECT domain_name FROM site;").all() as Array<{ domain_name?: unknown }>);
    return {
      readable: true,
      domains: new Set(rows.map((row) => (typeof row.domain_name === "string" ? row.domain_name : ""))),
    };
  } catch {
    return { readable: true, domains: new Set() };
  }
}

const SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function tableColumns(db: Database, table: string): Set<string> {
  if (!SQL_IDENT_RE.test(table)) throw new Error(`invalid SQLite table name: ${table}`);
  return new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table});`).all().map((row) => row.name));
}

export interface PanelSiteRecord {
  id: number;
  domain: string;
  type: string;
  user?: string;
  createdAt: number;
  selfSigned: boolean;
  certificatePem?: string;
  cloudflareOnly: boolean;
}

/** Reads CloudPanel's `site` rows joined with `certificate`, filtering out invalid hostnames. */
export function readPanelSites(panelDb: string, normalizeDomain: (raw: string) => string): PanelSiteRecord[] {
  return withPanelDb(panelDb, (db) => {
    const site = tableColumns(db, "site");
    const certCols = site.has("certificate_id") ? tableColumns(db, "certificate") : new Set<string>();
    const certificate = certCols.has("type");
    const certPem = certificate && certCols.has("certificate");
    const rows = db.query<{
      id: number; domain_name: string; type: string; created_at: string | null; cf: number | null;
      cert: string | null; cert_pem: string | null; user: string | null;
    }, []>(
      `SELECT s.id, s.domain_name, s.type, ${site.has("user") ? "s.user" : "NULL"} AS user,
              ${site.has("created_at") ? "s.created_at" : "NULL"} AS created_at,
              ${site.has("allow_traffic_from_cloudflare_only") ? "s.allow_traffic_from_cloudflare_only" : "0"} AS cf,
              ${certificate ? "c.type" : "NULL"} AS cert,
              ${certPem ? "c.certificate" : "NULL"} AS cert_pem
         FROM site s ${certificate ? "LEFT JOIN certificate c ON c.id = s.certificate_id" : ""}
        ORDER BY s.domain_name`,
    ).all();
    const sites: PanelSiteRecord[] = [];
    for (const row of rows) {
      let domain: string;
      try { domain = normalizeDomain(row.domain_name); }
      catch { continue; }
      sites.push({
        id: Number(row.id),
        domain,
        type: String(row.type),
        ...(row.user ? { user: row.user } : {}),
        createdAt: panelTime(row.created_at),
        // CloudPanel's Certificate::TYPE_SELF_SIGNED.
        selfSigned: String(row.cert) === "1",
        ...(row.cert_pem ? { certificatePem: row.cert_pem } : {}),
        cloudflareOnly: Boolean(row.cf),
      });
    }
    return sites;
  });
}

/** Site rows less Redirects' stand-ins, which hold a domain for a site that is not there yet. */
export function withoutStandIns<T extends { domain_name?: unknown }>(rows: T[], standIns = standInDomains()): T[] {
  return rows.filter((row) => !standIns.has(String(row.domain_name)));
}
/**
 * Which of `domains` CloudPanel no longer has, for upkeep that removes what a
 * deleted site left behind. None when the panel database cannot be read or
 * lists no site at all: an outage or a half-restored panel must never read as
 * every site having been deleted.
 */
export function deletedSites(panelDb: string, domains: string[]): string[] {
  let present: Set<string>;
  try {
    const db = new Database(panelDb, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      present = new Set(db.query<{ domain_name: unknown }, []>("SELECT domain_name FROM site").all()
        .flatMap((row) => typeof row.domain_name === "string" ? [row.domain_name.toLowerCase()] : []));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
  if (present.size === 0) return [];
  return domains.filter((domain) => !present.has(domain.toLowerCase()));
}
