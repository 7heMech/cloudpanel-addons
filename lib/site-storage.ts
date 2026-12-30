// What a site has on the disk: the users its files belong to, and the folders
// MySQL keeps its databases in. Shared, so Resource Limits and Panel Tweaks say
// the same with either of them off.
import type { Database } from "bun:sqlite";
import { lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { runCommand, type CommandResult } from "./command";
import { tableColumns } from "./panel-db";
import { addonStateDir } from "./paths";
import { siteAccountProblem, type UnixAccount } from "./site-accounts";
import { readTrustedJsonFile } from "./trusted-file";

export interface SiteUser { name: string; uid: number; home: string }
export interface SiteDatabaseUser { name: string; /** Changes when CloudPanel writes the user anew. */ stamp: string }
export interface SiteDatabase { name: string; users: SiteDatabaseUser[] }

export interface SiteOnDisk {
  id: number;
  domain: string;
  type: string;
  /** The site's own user first, then its extra SSH and FTP users, which have uids of their own. */
  users: SiteUser[];
  /** Those on this server. */
  databases: SiteDatabase[];
  /** Why its files cannot be counted by user, or "". */
  problem: string;
}

/** Below this an account belongs to the system, never to a site. */
const FIRST_SITE_UID = 1000;
const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1"];

/** CloudPanel's sites with their users and databases. All that is known of those tables stands here. */
export function readSitesOnDisk(db: Database, accounts: Map<string, UnixAccount>): SiteOnDisk[] {
  const all = <T>(sql: string) => db.query<T, []>(sql).all();
  const has = (table: string, column: string) => tableColumns(db, table).has(column);
  const sites = all<{ id: number; domain_name: string; type: string; user: string }>("SELECT id, domain_name, type, user FROM site ORDER BY domain_name");
  const extra = new Map<number, string[]>();
  for (const table of ["ssh_user", "ftp_user"]) {
    if (!has(table, "user_name")) continue;
    for (const row of all<{ site_id: number; user_name: string }>(`SELECT site_id, user_name FROM ${table} ORDER BY id`)) {
      extra.set(row.site_id, [...extra.get(row.site_id) ?? [], row.user_name]);
    }
  }
  const databases = new Map<number, SiteDatabase[]>();
  if (has("database", "name")) {
    const servers = has("database_server", "host") && has("database", "database_server_id");
    const users = new Map<number, SiteDatabaseUser[]>();
    if (has("database_user", "user_name")) {
      for (const row of all<{ id: number; database_id: number; user_name: string; updated_at: string }>("SELECT id, database_id, user_name, updated_at FROM database_user ORDER BY id")) {
        users.set(row.database_id, [...users.get(row.database_id) ?? [], { name: row.user_name, stamp: `${row.id} ${row.updated_at}` }]);
      }
    }
    for (const row of all<{ id: number; site_id: number; name: string; host: string | null }>(
      `SELECT d.id, d.site_id, d.name, ${servers ? "s.host" : "NULL AS host"} FROM "database" d ${servers ? "LEFT JOIN database_server s ON s.id = d.database_server_id" : ""} ORDER BY d.id`,
    )) {
      if (row.host && !LOCAL_HOSTS.includes(row.host)) continue;
      databases.set(row.site_id, [...databases.get(row.site_id) ?? [], { name: row.name, users: users.get(row.id) ?? [] }]);
    }
  }
  const times = (uids: (number | undefined)[]) => {
    const counted = new Map<number | undefined, number>();
    for (const uid of uids) counted.set(uid, (counted.get(uid) ?? 0) + 1);
    return (uid: number) => counted.get(uid) ?? 0;
  };
  const accountsWith = times([...accounts.values()].map(({ uid }) => uid));
  const usersOf = (site: { id: number; user: string }) => [...new Set([site.user, ...extra.get(site.id) ?? []])];
  const sitesWith = times(sites.flatMap(usersOf).map((name) => accounts.get(name)?.uid));
  const siteUser = (name: string): SiteUser | null => {
    const account = accounts.get(name);
    return account && account.uid >= FIRST_SITE_UID && accountsWith(account.uid) === 1 && sitesWith(account.uid) === 1 && !siteAccountProblem({ user: name, ...account })
      ? { name, uid: account.uid, home: account.home } : null;
  };
  return sites.map((site) => {
    const own = siteUser(site.user);
    return {
      id: site.id, domain: site.domain_name.toLowerCase(), type: site.type,
      users: own ? usersOf(site).flatMap((name) => siteUser(name) ?? []) : [],
      databases: databases.get(site.id) ?? [],
      problem: own ? "" : `its Unix user ${site.user} is missing or not its own`,
    };
  });
}

// --- MySQL's files ---------------------------------------------------------

const DEFAULT_DATA_DIR = "/var/lib/mysql";
const PID_FILE = "/run/mysqld/mysqld.pid";

/**
 * Where MySQL, Percona or MariaDB keeps its databases. CloudPanel puts it in
 * /home/mysql on some systems. The server runs in that folder, so its own
 * process says it; a stopped one is asked for in its option files.
 */
export function mysqlDataDir(run: (command: string, args: string[]) => CommandResult = runCommand, pidFile = PID_FILE): string {
  try {
    const pid = readFileSync(pidFile, "utf8").trim();
    const folder = /^\d+$/.test(pid) ? readlinkSync(`/proc/${pid}/cwd`) : "";
    if (folder && statSync(join(folder, "mysql")).isDirectory()) return folder;
  } catch { /* not running */ }
  const said = run("my_print_defaults", ["mysqld", "mariadb", "mariadbd", "server"]).stdout.match(/^--datadir=(\/.*?)\/*$/gm)?.at(-1);
  return said ? said.slice("--datadir=".length).replace(/\/+$/, "") : DEFAULT_DATA_DIR;
}

/** MySQL spells other characters in a folder's or file's name as @ and four hex digits. */
export function mysqlFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9_$]/g, (char) => `@${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The table a file belongs to, or null where the name is not one we can read back. */
function tableOf(file: string): string | null {
  const name = /^(.+?)(?:#[pP]#.*)?\.(?:ibd|MYD)$/.exec(file)?.[1]?.replace(/@([0-9a-f]{4})/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  return name && !name.includes("@") ? name : null;
}

export interface DatabaseFiles {
  bytes: number;
  /** Changes when a file does. */
  stamp: string;
  /** Tables whose files are big enough to have room inside, with their size. */
  big: Map<string, number>;
  /** A table is being written anew, and is missing from the sum at the moment the new one takes its place. */
  rebuilding: boolean;
}

/** InnoDB gives free space back in pieces of 1 MB, so a smaller file has none to tell. */
const BIG_FILE = 2 * 1024 * 1024;
/** What ALTER and OPTIMIZE write beside a table and throw away; no table's own name has a bare # in front. */
const REBUILD = /^#sql|#(?:tmp|rel)#/i;
/** Untouched for this long, such a file is one a crash left behind. */
const REBUILD_MS = 2 * 60_000;

/** What a database's folder takes, without asking MySQL, leaving out a table being rebuilt. Throws when it cannot be read; one that is not there takes nothing. */
export function databaseFiles(dataDir: string, database: string): DatabaseFiles {
  const folder = join(dataDir, mysqlFileName(database));
  const found: DatabaseFiles = { bytes: 0, stamp: "", big: new Map(), rebuilding: false };
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return found;
    throw error;
  }
  let newest = 0;
  let count = 0;
  for (const name of names) {
    // A link leads to where a user of the database chose, which root does not follow.
    const file = lstatSync(join(folder, name), { throwIfNoEntry: false });
    if (!file) found.rebuilding = true;
    if (!file?.isFile()) continue;
    if (REBUILD.test(name)) {
      found.rebuilding ||= Date.now() - file.ctimeMs < REBUILD_MS;
      continue;
    }
    count++;
    const bytes = file.blocks * 512;
    found.bytes += bytes;
    newest = Math.max(newest, file.mtimeMs);
    const table = bytes >= BIG_FILE ? tableOf(name) : null;
    if (table) found.big.set(table, (found.big.get(table) ?? 0) + bytes);
  }
  found.stamp = `${count}:${found.bytes}:${newest}`;
  return found;
}

const SYSTEM = ["mysql", "sys", "performance_schema", "information_schema"];

/** The databases there are besides `known` ones and the server's own, by name. */
export function otherDatabases(dataDir: string, known: Set<string>): string[] {
  return readdirSync(dataDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^[\w$@]+$/.test(entry.name))
    .map(({ name }) => name.replace(/@([0-9a-f]{4})/g, (_, code: string) => String.fromCharCode(parseInt(code, 16))))
    .filter((name) => !name.includes("@") && !known.has(name) && !SYSTEM.includes(name)).sort();
}

/** Which of a database's tables have no file of their own in its folder, so that their data is somewhere else. */
export function tablesElsewhere(dataDir: string, database: string, tables: string[]): string[] {
  const folder = join(dataDir, mysqlFileName(database));
  const files = new Set(readdirSync(folder).flatMap((name) => {
    const stem = /^(.+?)(?:#[pP]#.*)?\.(?:ibd|MYD|MAD)$/.exec(name)?.[1]?.replace(/@@@$/, "");
    return stem && lstatSync(join(folder, name), { throwIfNoEntry: false })?.isFile() ? [stem] : [];
  }));
  // Letters beyond ASCII have a spelling of MySQL's own, so those names are only counted.
  const plain = (name: string) => /^[\0-\x7f]*$/.test(name);
  const others = tables.filter((name) => !plain(name));
  const spelled = [...files].filter((stem) => /@(?!00[0-7][0-9a-f])/.test(stem)).length;
  return [...tables.filter((name) => plain(name) && !files.has(mysqlFileName(name))), ...others.length > spelled ? others : []];
}

// --- What the last check found ---------------------------------------------

/** Written by Resource Limits every minute while storage limits are on. */
export const STORAGE_STATE_FILE = `${addonStateDir("resource-limits")}/storage.json`;
const FRESH_MS = 10 * 60_000;

export interface CountedSite { files: number; databases: number }

/** Each site's storage as Resource Limits last counted it, or null while it does not. */
export function countedSites(rootUid: number, now: number, file = STORAGE_STATE_FILE): { at: number; sites: Record<string, CountedSite> } | null {
  const read = readTrustedJsonFile(file, rootUid);
  if (read.kind !== "ok") return null;
  const state = read.value as { stage?: unknown; checkedAt?: unknown; sites?: Record<string, { files?: unknown; databases?: unknown }> } | null;
  const at = Number(state?.checkedAt);
  if (state?.stage === "off" || !(Math.abs(now - at) < FRESH_MS) || typeof state?.sites !== "object") return null;
  return {
    at,
    sites: Object.fromEntries(Object.entries(state.sites).flatMap(([domain, { files, databases }]) =>
      typeof files === "number" && typeof databases === "number" ? [[domain, { files, databases }]] : [])),
  };
}
