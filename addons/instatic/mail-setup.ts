/**
 * Makes the mail bridge a new site's default connector. The site user can put
 * anything where the database is, so root has this done as that user.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { commandOutput, runCommand, type CommandResult } from "../../lib/command";
import { CLI_BIN } from "../../lib/paths";
import { stdio } from "../../lib/stdio";
import { CONTAINER_MAIL_PORT, MAIL_HOST, MAIL_PORT } from "./mail-bridge";

const RESULTS = ["seeded", "configured", "no-mail"] as const;
export type SeedResult = (typeof RESULTS)[number];

/**
 * Adds the connector and makes it the default sender, as `from`, unless mail is
 * already set up or `from` is "". An Instatic without mail tables answers
 * "no-mail". One made in a container gets the port the bridge has outside.
 */
export function seedConnector(file: string, from: string): SeedResult {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    db.run("PRAGMA busy_timeout = 10000");
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('mail_connectors', 'mail_settings')").all();
    if (tables.length < 2) return "no-mail";
    db.query(`UPDATE mail_connectors SET config_json = json_set(config_json, '$.port', ?)
      WHERE kind = 'smtp' AND json_valid(config_json) AND json_extract(config_json, '$.host') = ? AND json_extract(config_json, '$.port') = ?`)
      .run(MAIL_PORT, MAIL_HOST, CONTAINER_MAIL_PORT);
    if (!from || db.query("SELECT 1 FROM mail_connectors LIMIT 1").get() || db.query("SELECT 1 FROM mail_settings LIMIT 1").get()) return "configured";
    const id = randomUUID();
    const now = new Date().toISOString();
    db.transaction(() => {
      // The row Instatic's own form writes.
      db.query("INSERT INTO mail_connectors (id, kind, label, config_json, created_at, updated_at) VALUES (?, 'smtp', 'SMTP Relay', ?, ?, ?)")
        .run(id, JSON.stringify({ host: MAIL_HOST, port: MAIL_PORT, username: "" }), now, now);
      db.query("INSERT INTO mail_settings (id, default_connector_id, from_address, from_name, reply_to, updated_at) VALUES ('default', ?, ?, '', '', ?)")
        .run(id, from, now);
    })();
    return "seeded";
  } finally {
    db.close();
  }
}

/** `clp-addons instatic-mail-setup <database> [<sender>]`, as the site user. */
export function runInstaticMailSetup(argv: string[]): number {
  const [file, from = "", ...rest] = argv;
  if (!file || rest.length || process.getuid?.() === 0) {
    stdio.err("[instatic] ERROR: instatic-mail-setup takes a database and a sender, and runs as the site user\n");
    return 1;
  }
  stdio.out(`${seedConnector(file, from)}\n`);
  return 0;
}

type Run = (command: string, args: string[]) => CommandResult;

export function seedRelayConnector(
  user: string, database: string, from: string, binary = CLI_BIN,
  run: Run = (command, args) => runCommand(command, args, 30_000, undefined, undefined, "/"),
): SeedResult {
  const result = run("runuser", ["-u", user, "--", binary, "instatic-mail-setup", database, ...from ? [from] : []]);
  const said = RESULTS.find((word) => word === result.stdout.trim());
  if (!result.ok || !said) throw new Error(commandOutput(result) || "the database did not answer");
  return said;
}
