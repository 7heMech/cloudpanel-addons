// Which database a staging copy really uses, asked of PHP and WP-CLI rather
// than read from the text of its configuration.
import { randomBytes } from "node:crypto";
import { commandOutput, runCommand } from "../../lib/command";

const CHECK_TIMEOUT_MS = 60_000;

/**
 * Runs a `wp-config.php` up to the line that loads WordPress, included files
 * and conditions with it, and prints the constants it leaves. Nothing is
 * connected to. `__FILE__` and `__DIR__` are the file's own, as WP-CLI does it.
 */
const CONFIG_CHECK_PHP = `
[$file, $host, $mark] = array_slice($argv, 1);
$_SERVER["HTTP_HOST"] = $_SERVER["SERVER_NAME"] = $host;
$_SERVER["HTTPS"] = "on";
$_SERVER["REQUEST_URI"] = "/";
$_SERVER["REQUEST_METHOD"] = "GET";
chdir(dirname($file));
$code = "?>";
$statement = null;
$loads = false;
foreach (token_get_all(file_get_contents($file)) as $index => $token) {
  [$id, $text] = is_array($token) ? $token : [0, $token];
  // A strict_types declaration has to stay the first statement.
  if ($index === 0 && $id === T_OPEN_TAG) { $code = ""; continue; }
  if ($id === T_FILE) $text = var_export($file, true);
  if ($id === T_DIR) $text = var_export(dirname($file), true);
  if ($statement === null && in_array($id, [T_REQUIRE, T_REQUIRE_ONCE, T_INCLUDE, T_INCLUDE_ONCE], true)) $statement = "";
  if ($statement === null) { $code .= $text; continue; }
  if ($id !== T_COMMENT && $id !== T_DOC_COMMENT) $statement .= $text;
  if ($text !== ";" && $id !== T_CLOSE_TAG) continue;
  if (strpos($statement, "wp-settings.php") !== false) { $loads = true; $statement = $id === T_CLOSE_TAG ? "return ?>" : "return;"; }
  $code .= $statement;
  $statement = null;
}
if (!$loads) { fwrite(STDERR, "it does not load wp-settings.php itself"); exit(1); }
(static function () { eval(func_get_arg(0)); })($code);
echo "\\n", $mark, json_encode([defined("DB_NAME") ? DB_NAME : null, defined("DB_USER") ? DB_USER : null]), "\\n";
`;

/** `wp eval` takes no arguments of its own, so the mark, which is hex, is in the code. */
const connectionCheckPhp = (mark: string) => `global $wpdb; echo "\\n${mark}", json_encode([$wpdb->get_var("SELECT DATABASE()")]), "\\n";`;

export type DatabaseCheck = { ok: true; name: string | null; user: string | null } | { ok: false; reason: string };

/**
 * One line of what a failed command said, for a job that people who may only
 * read the site can open too. Quoted text is left out: PHP quotes the piece of
 * the configuration it stumbled on, which can be a password.
 */
function failureReason(result: ReturnType<typeof runCommand>): string {
  const lines = commandOutput(result).split("\n").map((line) => line.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim()).filter(Boolean);
  const said = lines.find((line) => /error/i.test(line)) ?? lines.at(-1) ?? "";
  return said.replace(/"[^"]*"?|'[^']*'?/g, "…").slice(0, 300) || `exit ${result.exitCode ?? "unknown"}`;
}

function reply(result: ReturnType<typeof runCommand>, mark: string): DatabaseCheck {
  if (!result.ok) return { ok: false, reason: failureReason(result) };
  const line = result.stdout.split("\n").findLast((text) => text.startsWith(mark));
  try {
    const [name, user] = JSON.parse(line!.slice(mark.length)) as unknown[];
    return { ok: true, name: typeof name === "string" ? name : null, user: typeof user === "string" ? user : null };
  } catch {
    return { ok: false, reason: "it ended without an answer" };
  }
}

/** Runs a command as the site's user with nothing of root's environment. The checks and the rewrite share it, so they see the same configuration. */
export function runForSite(user: string, args: string[], timeoutMs?: number): ReturnType<typeof runCommand> {
  return runCommand("runuser", ["-u", user, "--", "env", "-i", `PATH=${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`, `HOME=/home/${user}`, ...args], timeoutMs);
}

/** The database and user a `wp-config.php` gives a visitor of `host`, by running it as the site's user. */
export function evaluatedDatabase(user: string, php: string, file: string, host: string): DatabaseCheck {
  const mark = randomBytes(12).toString("hex");
  return reply(runForSite(user, [php, "-d", "display_errors=stderr", "-r", CONFIG_CHECK_PHP, "--", file, host, mark], CHECK_TIMEOUT_MS), mark);
}

/** The database WP-CLI's own connection is on, with the flags `runWpSearchReplace` uses. A drop-in can pick another than `wp-config.php` does. */
export function connectedDatabase(user: string, path: string): DatabaseCheck {
  const mark = randomBytes(12).toString("hex");
  return reply(runForSite(user, ["wp", `--path=${path}`, "--skip-plugins", "--skip-themes", "eval", connectionCheckPhp(mark)], CHECK_TIMEOUT_MS), mark);
}

/** Why a copy may not go on, unless its configuration was seen to use the copy's own database. */
export function databaseProblem(file: string, check: DatabaseCheck, own: { name: string; user: string }): string | null {
  const advice = "Set DB_NAME, DB_USER and DB_PASSWORD once each in wp-config.php itself, with define() and a quoted value";
  if (!check.ok) return `could not tell which database the clone's ${file} uses (${check.reason}). ${advice}`;
  if (check.name === own.name && check.user === own.user) return null;
  const used = [check.name === own.name ? "" : `the database ${check.name ?? "(none)"}`, check.user === own.user ? "" : `the database user ${check.user ?? "(none)"}`];
  return `the clone's ${file} still uses ${used.filter(Boolean).join(" and ")} after it was rewritten. ${advice}`;
}
