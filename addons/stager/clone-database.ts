// Which database a staging copy really uses, asked of PHP and WP-CLI rather
// than read from the text of its configuration.
import { randomBytes } from "node:crypto";
import { commandOutput, runCommand } from "../../lib/command";

const CHECK_TIMEOUT_MS = 60_000;

/**
 * Runs a `wp-config.php` as `wp-load.php` would, in the global scope and with
 * its `ABSPATH`, and prints the credentials it has set where it loads
 * WordPress, which is replaced by that answer. Nothing is connected to.
 * `__FILE__` and `__DIR__` are the file's own, as WP-CLI does it. The copy's
 * password comes on stdin and is compared here, so no answer holds one.
 */
const CONFIG_CHECK_PHP = `
function clp_addons_answer() {
  global $argv;
  static $mark = null, $own = null;
  if ($mark === null) { $mark = $argv[4]; $own = file_get_contents("php://stdin"); return 0; }
  while (ob_get_level() > 0 && @ob_end_clean());
  $value = static function ($name) { return defined($name) ? constant($name) : null; };
  echo "\\n", $mark, json_encode([$value("DB_NAME"), $value("DB_USER"), $value("DB_PASSWORD") === $own]), "\\n";
  return 0;
}
function clp_addons_config() {
  global $argv;
  [, $file, $root, $host] = $argv;
  $_SERVER["HTTP_HOST"] = $_SERVER["SERVER_NAME"] = $host;
  $_SERVER["HTTPS"] = "on";
  $_SERVER["REQUEST_URI"] = "/";
  $_SERVER["REQUEST_METHOD"] = "GET";
  $_SERVER["DOCUMENT_ROOT"] = $root;
  $_SERVER["SCRIPT_FILENAME"] = $root . "/index.php";
  chdir($root);
  set_include_path("." . PATH_SEPARATOR . dirname($file));
  if (is_file($root . "/wp-load.php")) define("ABSPATH", $root . "/");
  $code = "?>";
  $include = null;
  $named = "";
  $depth = 0;
  $before = 0;
  foreach (token_get_all(file_get_contents($file)) as $index => $token) {
    [$id, $text] = is_array($token) ? $token : [0, $token];
    // A strict_types declaration has to stay the first statement.
    if ($index === 0 && $id === T_OPEN_TAG) { $code = ""; continue; }
    if ($id === T_FILE) $text = var_export($file, true);
    if ($id === T_DIR) $text = var_export(dirname($file), true);
    if ($include === null) {
      // A method may be called include too.
      if (in_array($id, [T_REQUIRE, T_REQUIRE_ONCE, T_INCLUDE, T_INCLUDE_ONCE], true)
        && !in_array($before, [T_OBJECT_OPERATOR, T_DOUBLE_COLON, T_FUNCTION, defined("T_NULLSAFE_OBJECT_OPERATOR") ? T_NULLSAFE_OBJECT_OPERATOR : -1], true)) {
        [$include, $named, $depth] = [$text, "", 0];
        continue;
      }
      if (!in_array($id, [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)) $before = $id;
      $code .= $text;
      continue;
    }
    if ($text === "(") $depth++;
    if ($text === ")") $depth--;
    if ($text !== ";" && $id !== T_CLOSE_TAG && $depth >= 0) {
      $include .= $text;
      if ($id !== T_COMMENT && $id !== T_DOC_COMMENT) $named .= $text;
      continue;
    }
    $code .= (strpos($named, "wp-settings.php") === false ? $include : "exit(clp_addons_answer())") . $text;
    $include = null;
    $before = 0;
  }
  return $code . $include;
}
clp_addons_answer();
eval(clp_addons_config());
fwrite(STDERR, "it does not load wp-settings.php itself");
exit(1);
`;

/** `wp eval` takes no arguments of its own, so the mark, which is hex, is in the code. */
const connectionCheckPhp = (mark: string) => `global $wpdb; echo "\\n${mark}", json_encode([$wpdb->get_var("SELECT DATABASE()")]), "\\n";`;

export type DatabaseCheck = { ok: true; name: string | null; user: string | null; ownPassword: boolean } | { ok: false; reason: string };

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
    const [name, user, ownPassword] = JSON.parse(line!.slice(mark.length)) as unknown[];
    return { ok: true, name: typeof name === "string" ? name : null, user: typeof user === "string" ? user : null, ownPassword: ownPassword === true };
  } catch {
    return { ok: false, reason: "it ended without an answer" };
  }
}

/** Runs a command as the site's user with nothing of root's environment. The checks and the rewrite share it, so they see the same configuration. */
export function runForSite(user: string, args: string[], timeoutMs?: number, input?: string): ReturnType<typeof runCommand> {
  return runCommand("runuser", ["-u", user, "--", "env", "-i", `PATH=${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`, `HOME=/home/${user}`, ...args], timeoutMs, undefined, input);
}

/**
 * The database a `wp-config.php` gives a visitor of `host` whose site is served
 * from `root`, and whether its password is `password`, by running it as the site's user. This is PHP's command line, so
 * a file that asks for `PHP_SAPI` can still answer a web request differently.
 */
export function evaluatedDatabase(user: string, php: string, file: string, root: string, host: string, password: string): DatabaseCheck {
  const mark = randomBytes(12).toString("hex");
  return reply(runForSite(user, [php, "-d", "display_errors=stderr", "-r", CONFIG_CHECK_PHP, "--", file, root, host, mark], CHECK_TIMEOUT_MS, password), mark);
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
  const used = [
    check.name === own.name ? "" : `the database ${check.name ?? "(none)"}`,
    check.user === own.user ? "" : `the database user ${check.user ?? "(none)"}`,
    check.ownPassword ? "" : "another database password",
  ];
  if (!used.some(Boolean)) return null;
  return `the clone's ${file} still uses ${used.filter(Boolean).join(" and ")} after it was rewritten. ${advice}`;
}
