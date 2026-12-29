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

/** One database user's rights on one database, as its row in mysql.db has them. */
export interface GrantRow {
  /** The row's own spelling, in which `_` can be escaped. */
  pattern: string;
  user: string;
  host: string;
  /** Every right it has, such as "INSERT" and "SHOW VIEW", in order. */
  rights: string[];
}

export interface Connection { id: number; user: string; idle: boolean; seconds: number }

/** What a check asks of the server, for a test to replace. */
export interface DatabaseServer {
  /** What of a database's files is free, for tables in files of these sizes. */
  free(database: string, tables: Record<string, number>): Promise<number>;
  grants(database: string, users: string[]): Promise<GrantRow[]>;
  revoke(row: GrantRow, rights: Right[]): Promise<void>;
  grant(row: GrantRow, rights: Right[]): Promise<void>;
  connections(users: string[]): Promise<Connection[]>;
  end(id: number): Promise<void>;
}

const NAME = /^[A-Za-z0-9_.$-]{1,64}$/;
const HOST = /^[A-Za-z0-9_.%:/-]{1,255}$/;
const PATTERN = /^[A-Za-z0-9_.$\\%-]{1,128}$/;
export const usableName = (name: string) => NAME.test(name);

function quoted(value: string, allowed: RegExp): string {
  if (!allowed.test(value)) throw new Error("a database or its user has a name that cannot be used here");
  return value;
}
const list = (names: string[], allowed = NAME) => names.map((name) => `'${quoted(name, allowed)}'`).join(", ");
const account = (row: GrantRow) => `'${quoted(row.user, NAME)}'@'${quoted(row.host, HOST)}'`;
const on = (row: GrantRow) => `\`${quoted(row.pattern, PATTERN)}\`.*`;

interface Login { host: string; port: number; user: string; password: string }

/** Reads `clpctl db:show:master-credentials`, whose output must never reach a message. */
export function parseLogin(output: string): Login | null {
  const cell = (name: string) => new RegExp(`^\\|\\s*${name}\\s*\\| (.*?)\\s*\\|\\s*$`, "m").exec(output)?.[1] ?? "";
  const login = { host: cell("Host"), port: Number(cell("Port")), user: cell("User Name"), password: cell("Password") };
  return login.host && login.user && login.password && Number.isInteger(login.port) && login.port > 0 ? login : null;
}

const setting = (value: string) => `"${value.replaceAll("\\", "\\\\")}"`;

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
  if (!program) throw new Error("the mysql client is not installed");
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
  if (code !== 0) {
    const why = client.signalCode ? "it took too long" : wrong.split("\n").find((line) => /\bERROR\b/.test(line)) ?? "the client gave no reason";
    throw new Error(`MySQL did not answer: ${why.replaceAll(login.password, "…").slice(0, 200)}`);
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
  return {
    async free(database, tables) {
      // Asked by name: only a table with a big file of its own has room to tell, and that keeps it quick with thousands.
      const names = Object.keys(tables).filter((name) => /^[^'"\\\0]{1,64}$/.test(name));
      let free = 0;
      for (let index = 0; index < names.length; index += 500) {
        // MySQL 8 otherwise tells sizes that are up to a day old. MariaDB skips the comment, and is always up to date.
        const rows = await query(`/*!80000 SET SESSION information_schema_stats_expiry = 0 */;
SELECT TABLE_NAME AS name, DATA_FREE AS free FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${list([database])} AND TABLE_NAME IN (${
          names.slice(index, index + 500).map((name) => `'${name}'`).join(", ")});`);
        for (const row of rows) free += Math.min(Number(row.free) || 0, tables[row.name!] ?? 0);
      }
      return free;
    },
    async grants(database, users) {
      const names = users.filter(usableName);
      if (!names.length) return [];
      const rows = await query(
        `SELECT d.* FROM mysql.db d JOIN mysql.user u ON u.User = d.User AND u.Host = d.Host WHERE d.User IN (${list(names)}) AND REPLACE(d.Db, CHAR(92), '') = ${list([database])};`,
      );
      return rows.map((row) => ({
        pattern: row.Db!, user: row.User!, host: row.Host!,
        rights: Object.keys(row).filter((key) => key.endsWith("_priv") && row[key] === "Y").map(rightOf).sort(),
      }));
    },
    async revoke(row, rights) { await query(`REVOKE ${rights.join(", ")} ON ${on(row)} FROM ${account(row)};`); },
    async grant(row, rights) { await query(`GRANT ${rights.join(", ")} ON ${on(row)} TO ${account(row)};`); },
    async connections(users) {
      return (await query("SHOW PROCESSLIST;")).filter((row) => users.includes(row.User!))
        .map((row) => ({ id: Number(row.Id), user: row.User!, idle: row.Command === "Sleep", seconds: Number(row.Time) || 0 }));
    },
    // Gone by itself is as good.
    async end(id) { await query(`KILL ${Math.trunc(id)};`).catch(() => []); },
  };
}

/** A column of mysql.db, such as Show_view_priv, by the name of its right. */
const rightOf = (column: string) => column.slice(0, -"_priv".length).replaceAll("_", " ").toUpperCase();

// --- Taking and giving back ------------------------------------------------

/** What was taken from one user, saved before it is taken. */
export interface TakenRights extends Pick<GrantRow, "pattern" | "user" | "host"> {
  domain: string;
  database: string;
  /** Every right it had. */
  had: string[];
  taken: Right[];
}

export const sameUser = (a: Pick<GrantRow, "pattern" | "user" | "host">, b: Pick<GrantRow, "pattern" | "user" | "host">) =>
  a.pattern === b.pattern && a.user === b.user && a.host === b.host;

/** Whether a row is as we left it, also halfway through taking or giving back. */
export function asWeLeftIt(row: GrantRow, taken: TakenRights): boolean {
  return row.rights.every((right) => taken.had.includes(right))
    && taken.had.every((right) => row.rights.includes(right) || (taken.taken as string[]).includes(right));
}

/** What to save and to take for a row whose site is to go without `wanted`. Someone's change meanwhile starts it anew, so that is what comes back. */
export function toTake(row: GrantRow, wanted: Right[], before: TakenRights | undefined, site: { domain: string; database: string }): { record: TakenRights | null; revoke: Right[] } {
  const had = before && asWeLeftIt(row, before) ? before.had : row.rights;
  const kept = had === row.rights ? [] : before!.taken;
  const revoke = wanted.filter((right) => row.rights.includes(right));
  const taken = [...new Set([...kept, ...revoke])];
  const { pattern, user, host } = row;
  return { record: taken.length ? { ...site, pattern, user, host, had, taken } : null, revoke };
}

/** What to give back to a row; nothing where somebody changed the user meanwhile. */
export function toGive(row: GrantRow | undefined, taken: TakenRights): Right[] {
  return row && asWeLeftIt(row, taken) ? taken.taken.filter((right) => !row.rights.includes(right)) : [];
}
