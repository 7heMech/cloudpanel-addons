// Takes from a site's database users what adds data, and gives it back. The
// only code that uses CloudPanel's MySQL master password: it is read when it is
// needed, stays in memory, reaches the client through a file without a name that
// exists only there, and is in no argument, environment or message. See
// docs/decisions/resource-limits.md#mysqls-master-password.
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, fchmodSync, writeSync } from "node:fs";
import { runCommand, type CommandResult } from "../../lib/command";
import type { Right } from "./storage-rules";

const CLPCTL = "/usr/bin/clpctl";
const CREDENTIALS_MS = 20_000;
const QUERY_MS = 15_000;
/** Below QUERY_MS, so a statement that waits for a lock has ended when its client is given up. */
const LOCK_WAIT_S = 10;

/** One database user's rights on one database, as its row in mysql.db has them. */
export interface GrantRow {
  /** The row's own spelling, in which `_` can be escaped. */
  pattern: string;
  user: string;
  host: string;
  /** Every right it has, such as "INSERT" and "SHOW VIEW", in order. */
  rights: string[];
}
export type GrantName = Pick<GrantRow, "pattern" | "user" | "host">;

export interface Connection { id: number; user: string; idle: boolean; seconds: number }

/** `lost`: the server as a whole did not answer, not only to this statement. */
export class DatabaseError extends Error {
  constructor(message: string, readonly kind: "lost" | "slow" | "refused") { super(message); }
}

/** What a check asks of the server, for a test to replace. */
export interface DatabaseServer {
  /** What of a database's files is free, for tables in files of these sizes. */
  free(database: string, tables: Map<string, number>): Promise<number>;
  /** The rows for this database and no pattern beyond it. */
  grants(database: string, users: string[]): Promise<GrantRow[]>;
  /** Whether the account is there; its row in mysql.db goes with its last right. */
  exists(user: string, host: string): Promise<boolean>;
  /** The names of the tables in these databases whose engine gives each a file. */
  tables(databases: string[]): Promise<{ database: string; table: string }[]>;
  /** About what these tables take, wherever they are. */
  size(database: string, tables: string[]): Promise<number>;
  /** Who can add data to a database now, and why. */
  writers(database: string, users: string[]): Promise<{ user: string; why: string }[]>;
  revoke(row: GrantRow, rights: Right[]): Promise<void>;
  grant(row: GrantRow, rights: Right[]): Promise<void>;
  connections(users: string[]): Promise<Connection[]>;
  end(id: number): Promise<void>;
}

const NAME = /^[A-Za-z0-9_.$-]{1,64}$/;
const HOST = /^[A-Za-z0-9_.%:/-]{1,255}$/;
const PATTERN = /^[A-Za-z0-9_.$\\%-]{1,128}$/;
export const usableName = (name: string) => NAME.test(name);
export const usableRow = ({ pattern, user, host }: GrantName) => PATTERN.test(pattern) && NAME.test(user) && HOST.test(host);

function quoted(value: string, allowed: RegExp): string {
  if (!allowed.test(value)) throw new Error("a database or its user has a name that cannot be used here");
  return value;
}
const list = (names: string[], allowed = NAME) => names.map((name) => `'${quoted(name, allowed)}'`).join(", ");
const account = (row: Pick<GrantName, "user" | "host">) => `'${quoted(row.user, NAME)}'@'${quoted(row.host, HOST)}'`;
const on = (row: GrantName) => `\`${quoted(row.pattern, PATTERN)}\`.*`;

interface Login { host: string; port: number; user: string; password: string }

/** Reads `clpctl db:show:master-credentials`, whose output must never reach a message. */
export function parseLogin(output: string): Login | null {
  const cell = (name: string) => new RegExp(`^\\|\\s*${name}\\s*\\| (.*?)\\s*\\|\\s*$`, "m").exec(output)?.[1] ?? "";
  const login = { host: cell("Host"), port: Number(cell("Port")), user: cell("User Name"), password: cell("Password") };
  return login.host && login.user && login.password && Number.isInteger(login.port) && login.port > 0 ? login : null;
}

/** As MySQL's option files want it: a bare " would end the value, and a # after it the line. */
const setting = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

/** A file that is only in memory, has no name, and is gone with its last reader. */
function memoryFile(content: string): number {
  const libc = dlopen("libc.so.6", { memfd_create: { args: [FFIType.cstring, FFIType.u32], returns: FFIType.i32 } });
  const file = libc.symbols.memfd_create(Buffer.from("login\0"), 1);
  libc.close();
  if (file < 0) throw new Error("the MySQL login could not be handed over");
  try {
    // MySQL's client ignores a file that everyone may write.
    fchmodSync(file, 0o600);
    writeSync(file, content);
    return file;
  } catch (error) {
    closeSync(file);
    throw error;
  }
}

/** One batch of statements in a client of its own, which answers with the last one's rows. */
async function ask(login: Login, statements: string): Promise<Record<string, string>[]> {
  const PATH = process.env.PATH ?? "";
  const program = Bun.which("mysql", { PATH }) ?? Bun.which("mariadb", { PATH });
  if (!program) throw new DatabaseError("the mysql client is not installed", "lost");
  const file = memoryFile(`[client]\nhost=${setting(login.host)}\nport=${login.port}\nuser=${setting(login.user)}\npassword=${setting(login.password)}\n`);
  const start = () => {
    try {
      return Bun.spawn([program, "--defaults-file=/dev/fd/3", "--batch", "--connect-timeout=10"], {
        stdio: [Buffer.from(statements), "pipe", "pipe", file], env: { PATH, LC_ALL: "C" }, timeout: QUERY_MS, killSignal: "SIGKILL",
      });
    } finally {
      closeSync(file);
    }
  };
  const client = start();
  const [said, wrong, code] = await Promise.all([new Response(client.stdout).text(), new Response(client.stderr).text(), client.exited]);
  if (client.signalCode) throw new DatabaseError("MySQL did not answer: it took too long", "slow");
  if (code !== 0) {
    const why = wrong.split("\n").find((line) => /\bERROR\b/.test(line)) ?? "the client gave no reason";
    // 2xxx is the client's own trouble with the connection, and the others are the server turning everybody away.
    const lost = !/\bERROR (?!2\d{3}\b|1040\b|1045\b|1053\b|1129\b|1130\b|1203\b|1226\b)\d+/.test(why);
    throw new DatabaseError(`MySQL ${lost ? "did not answer" : "refused"}: ${why.replaceAll(login.password, "…").slice(0, 200)}`, lost ? "lost" : "refused");
  }
  const [head, ...rows] = said.split("\n").filter(Boolean).map((line) => line.split("\t").map((cell) => cell.replace(/\\([\\nt0])/g, (_, char: string) => ({ n: "\n", t: "\t", 0: "\0" })[char] ?? char)));
  return rows.map((row) => Object.fromEntries(head!.map((name, index) => [name, row[index] ?? ""])));
}

export async function openDatabaseServer(run: (command: string, args: string[], timeoutMs?: number) => CommandResult = runCommand): Promise<DatabaseServer> {
  const said = run(CLPCTL, ["db:show:master-credentials"], CREDENTIALS_MS);
  const login = said.ok ? parseLogin(said.stdout) : null;
  if (!login) throw new Error("CloudPanel did not give its MySQL login");
  if (!["127.0.0.1", "localhost", "::1"].includes(login.host)) throw new Error("CloudPanel's active database server is on another machine");
  const query = (statements: string) => ask(login, statements);
  // The disk has a change before it counts as made: MySQL may write it a second later, and a power cut would undo it.
  const change = (statement: string) => query(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S};\n${statement};\nFLUSH LOCAL ENGINE LOGS;`);
  return {
    async free(database, tables) {
      // Asked by name: only a table with a big file of its own has room to tell, and that keeps it quick with thousands.
      const names = [...tables.keys()].filter((name) => /^[^'"\\\0]{1,64}$/.test(name));
      let free = 0;
      for (let index = 0; index < names.length; index += 500) {
        // MySQL 8 otherwise tells sizes that are up to a day old. MariaDB skips the comment, and is always up to date.
        const rows = await query(`/*!80000 SET SESSION information_schema_stats_expiry = 0 */;
SELECT TABLE_NAME AS name, DATA_FREE AS free FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${list([database])} AND TABLE_NAME IN (${
          names.slice(index, index + 500).map((name) => `'${name}'`).join(", ")});`);
        for (const row of rows) free += Math.min(Number(row.free) || 0, tables.get(row.name!) ?? 0);
      }
      return free;
    },
    async grants(database, users) {
      const names = users.filter(usableName);
      if (!names.length) return [];
      const rows = await query(
        `SELECT d.* FROM mysql.db d JOIN mysql.user u ON u.User = d.User AND u.Host = d.Host WHERE d.User IN (${list(names)}) AND ${PLAIN("d")} = ${list([database])};`,
      );
      return rows.map((row) => ({
        pattern: row.Db!, user: row.User!, host: row.Host!,
        rights: Object.keys(row).filter((key) => key.endsWith("_priv") && row[key] === "Y").map(rightOf).sort(),
      }));
    },
    async exists(user, host) {
      return (await query(`SELECT 1 AS there FROM mysql.user WHERE User = ${list([user])} AND Host = '${quoted(host, HOST)}';`)).length > 0;
    },
    async tables(databases) {
      const names = databases.filter(usableName);
      if (!names.length) return [];
      // Without any size: those are what makes this table slow with thousands. In hex, as the client answers in ASCII.
      const rows = await query(`SELECT TABLE_SCHEMA AS db, HEX(TABLE_NAME) AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA IN (${list(names)}) AND TABLE_TYPE = 'BASE TABLE' AND ENGINE IN ('InnoDB', 'MyISAM', 'Aria');`);
      return rows.map((row) => ({ database: row.db!, table: Buffer.from(row.name!, "hex").toString() }));
    },
    async size(database, tables) {
      // As numbers, since a table's name can be anything.
      const names = tables.map((name) => `CONVERT(0x${Buffer.from(name).toString("hex")} USING utf8)`);
      const rows = await query(`/*!80000 SET SESSION information_schema_stats_expiry = 0 */;
SELECT SUM(DATA_LENGTH + INDEX_LENGTH) AS bytes FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${list([database])} AND TABLE_NAME IN (${names.join(", ")});`);
      return Number(rows[0]?.bytes) || 0;
    },
    async writers(database, users) {
      const names = users.filter(usableName);
      const told = new Map(users.filter((user) => !usableName(user)).map((user) => [user, "has a name that cannot be used here"]));
      // MariaDB skips the first comment, and MySQL the second.
      const given = await query(`SELECT '' AS role, '' AS user FROM DUAL WHERE 0
/*!80000 UNION ALL SELECT FROM_USER, TO_USER FROM mysql.role_edges */
/*M!100005 UNION ALL SELECT Role, User FROM mysql.roles_mapping */;`);
      const roles = new Map<string, string>();
      for (let more = names; more.length;) {
        const found = given.filter(({ role, user }) => more.includes(user!) && !roles.has(role!) && !names.includes(role!) && usableName(role!));
        for (const { role, user } of found) roles.set(role!, roles.get(user!) ?? user!);
        more = found.map(({ role }) => role!);
      }
      const name = list([database]);
      const all = [...names, ...roles.keys()];
      const known = all.length ? `IN (${list(all)})` : "IS NULL";
      const rows = await query(`SELECT 'all' AS how, User AS user FROM mysql.user WHERE User ${known} AND ${ADDING}
UNION SELECT 'own', d.User FROM mysql.db d WHERE ${PLAIN("d")} = ${name} AND ${ADDING}
UNION SELECT 'pattern', d.User FROM mysql.db d WHERE d.User ${known} AND ${ADDING} AND CAST(${name} AS BINARY) LIKE CAST(d.Db AS BINARY) AND ${PLAIN("d")} <> ${name}
  AND NOT EXISTS (SELECT 1 FROM mysql.db e WHERE e.User = d.User AND e.Host = d.Host AND ${PLAIN("e")} = ${name})
UNION SELECT 'table', User FROM mysql.tables_priv WHERE Db = ${name} AND (${["Insert", "Create", "Alter", "Index"].map((right) => `FIND_IN_SET('${right}', Table_priv)`).join(" OR ")} OR FIND_IN_SET('Insert', Column_priv));`);
      for (const { how, user } of rows) {
        const role = roles.get(user!);
        if (role) told.set(role, "has a role with rights to it");
        else told.set(user!, !names.includes(user!) ? "is not one of its users in CloudPanel" : how === "all" ? "has rights to all databases"
          : how === "table" ? "has rights to single tables" : how === "own" ? "has rights for another host" : "has rights through a pattern");
      }
      return [...told].map(([user, why]) => ({ user, why }));
    },
    async revoke(row, rights) { await change(`REVOKE ${rights.join(", ")} ON ${on(row)} FROM ${account(row)}`); },
    async grant(row, rights) { await change(`GRANT ${rights.join(", ")} ON ${on(row)} TO ${account(row)}`); },
    async connections(users) {
      return (await query("SHOW PROCESSLIST;")).filter((row) => users.includes(row.User!))
        .map((row) => ({ id: Number(row.Id), user: row.User!, idle: row.Command === "Sleep", seconds: Number(row.Time) || 0 }));
    },
    async end(id) {
      try { await query(`KILL ${Math.trunc(id)};`); }
      // Gone by itself is as good.
      catch (error) { if (!/\bERROR 1094\b/.test(String(error))) throw error; }
    },
  };
}

/** Whether a grant for `pattern` reaches a database, as MySQL's LIKE has it. */
export function reaches(pattern: string): (database: string) => boolean {
  const parts = pattern.match(/\\[^]|[^]/g) ?? [];
  const body = parts.map((part) => part === "_" ? "[^]" : part === "%" ? "[^]*" : part.at(-1)!.replace(/[^\w]/g, "\\$&")).join("");
  const whole = new RegExp(`^${body}$`);
  return (database) => whole.test(database);
}

/** A row's pattern as the name it spells, for a table called `row`. */
const PLAIN = (row: string) => `REPLACE(${row}.Db, CHAR(92), '')`;
const ADDING = "'Y' IN (Insert_priv, Create_priv, Alter_priv, Index_priv)";

/** A column of mysql.db, such as Show_view_priv, by the name of its right. */
const rightOf = (column: string) => column.slice(0, -"_priv".length).replaceAll("_", " ").toUpperCase();

// --- Taking and giving back ------------------------------------------------

/** What was taken from one user, saved before it is taken. */
export interface TakenRights extends GrantName {
  domain: string;
  database: string;
  /** Every right it had. */
  had: string[];
  taken: Right[];
}

export const sameUser = (a: GrantName, b: GrantName) => a.pattern === b.pattern && a.user === b.user && a.host === b.host;

const less = (rights: string[], gone: string[]) => rights.filter((right) => !gone.includes(right));

/** Whether nothing is left of a row, so that MySQL has none: such a user looks like one somebody took everything from. */
export const emptied = ({ had, taken }: TakenRights) => !less(had, taken).length;

/**
 * Whether a row is as one of our own statements can have left it: with every
 * right it had, without all we took, or without all but UPDATE, which goes last
 * and comes back first. Any other set is somebody's own.
 */
export function asWeLeftIt(row: GrantRow, { had, taken }: TakenRights): boolean {
  const now = [...row.rights].sort().join();
  return [had, less(had, taken), less(had, less(taken, ["UPDATE"]))].some((rights) => [...rights].sort().join() === now);
}

/** Whether a row has all we left it: as we did, or with rights somebody gave it since. With nothing left there is no telling a gift from another choice. */
const keepsOurs = (row: GrantRow, record: TakenRights) =>
  asWeLeftIt(row, record) || (!emptied(record) && !less(less(record.had, record.taken), row.rights).length);

export interface Change {
  /** Given back first, while the old record still stands. */
  grant: Right[];
  /** Saved next; null when nothing is missing. */
  record: TakenRights | null;
  revoke: Right[];
}

/** How a row comes to go without `wanted`, and nothing else of ours. What somebody gave it meanwhile it keeps; another change starts it anew, so that is what comes back. */
export function toTake(row: GrantRow, wanted: Right[], before: TakenRights | undefined, site: { domain: string; database: string }): Change {
  const ours: Pick<TakenRights, "had" | "taken"> = before && keepsOurs(row, before) ? { had: [...new Set([...before.had, ...row.rights])].sort(), taken: before.taken } : { had: row.rights, taken: [] };
  const revoke = wanted.filter((right) => row.rights.includes(right));
  const taken = wanted.filter((right) => ours.taken.includes(right) || revoke.includes(right));
  const { pattern, user, host } = row;
  return {
    grant: ours.taken.filter((right) => !wanted.includes(right) && !row.rights.includes(right)),
    record: taken.length ? { ...site, pattern, user, host, had: ours.had, taken } : null, revoke,
  };
}

/** What to give back to a row; nothing where somebody took more from the user, or chose its rights anew. */
export function toGive(row: GrantRow | undefined, taken: TakenRights): Right[] {
  return row && keepsOurs(row, taken) ? taken.taken.filter((right) => !row.rights.includes(right)) : [];
}
