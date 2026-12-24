// Which database a staging copy really uses, asked of PHP and WP-CLI rather
// than read from the text of its configuration.
import { randomBytes } from "node:crypto";
import { runCommand } from "../../lib/command";

const CHECK_TIMEOUT_MS = 60_000;

/** Answers instead of `wp-settings.php`, and only the check: a visitor of the copy gets nothing meanwhile. */
const STAND_IN = `<?php if (function_exists("clp_addons_answer")) clp_addons_answer(); exit;`;

/**
 * Has WordPress's own `wp-load.php` find and run the configuration as for a
 * visitor, and prints the credentials it has set once it loads
 * `wp-settings.php`, where the stand-in is. Nothing is connected to. The
 * copy's password comes on stdin and is compared here, so no answer holds one.
 */
const CONFIG_CHECK_PHP = `
function clp_addons_answer() {
  global $argv;
  static $mark = null, $own = null;
  if ($mark === null) { $mark = $argv[4]; $own = file_get_contents("php://stdin"); return; }
  while (ob_get_level() > 0 && @ob_end_clean());
  $value = static function ($name) { return defined($name) ? constant($name) : null; };
  echo "\\n", $mark, json_encode([$value("DB_NAME"), $value("DB_USER"), $value("DB_PASSWORD") === $own]), "\\n";
}
function clp_addons_visit() {
  global $argv;
  $_SERVER["HTTP_HOST"] = $_SERVER["SERVER_NAME"] = $argv[3];
  $_SERVER["HTTPS"] = "on";
  $_SERVER["REQUEST_URI"] = "/";
  $_SERVER["REQUEST_METHOD"] = "GET";
  $_SERVER["DOCUMENT_ROOT"] = $argv[2];
  $_SERVER["SCRIPT_FILENAME"] = $argv[2] . "/index.php";
  chdir($argv[2]);
}
clp_addons_answer();
clp_addons_visit();
require $argv[1] . "/wp-load.php";
fwrite(STDERR, "it does not load wp-settings.php");
exit(1);
`;

/**
 * Puts the stand-in at `wp-settings.php` while the rest of the arguments run,
 * then puts WordPress's own back. The limit is inside, so that running into it
 * does not leave the stand-in there. A linked `wp-load.php` looks for the
 * others where it really is, as PHP does, and only the copy's own user's
 * WordPress is touched: a shared one may be serving other sites.
 */
const WITH_STAND_IN = `
cd -- "$1" || exit 1
aside=$2 stand_in=$3 locked=
shift 3
[ -f wp-load.php ] || { echo "there is no WordPress in its root directory" >&2; exit 1; }
cd -- "$(dirname -- "$(readlink -f wp-load.php)")" || exit 1
[ -O . ] || { echo "its WordPress lies outside the copy" >&2; exit 1; }
[ -w . ] || { chmod u+w . && locked=1; }
mv -- wp-settings.php "$aside" || { echo "its wp-settings.php could not be moved aside" >&2; exit 1; }
printf %s "$stand_in" > wp-settings.php
timeout -k 5 ${CHECK_TIMEOUT_MS / 1000 - 10} "$@"
code=$?
mv -f -- "$aside" wp-settings.php || exit 1
[ -z "$locked" ] || chmod u-w .
exit $code
`;

/** `wp eval` takes no arguments of its own, so the mark, which is hex, is in the code. */
const connectionCheckPhp = (mark: string) => `global $wpdb; echo "\\n${mark}", json_encode([$wpdb->get_var("SELECT DATABASE()")]), "\\n";`;

export type DatabaseCheck = { ok: true; name: string | null; user: string | null; ownPassword: boolean } | { ok: false; reason: string };

/** What a failed check may say in its own words, which hold nothing of the configuration's. */
const KNOWN_REASONS = [
  "there is no WordPress in its root directory", "its WordPress lies outside the copy", "its wp-settings.php could not be moved aside",
  "it does not load wp-settings.php", "Error establishing a database connection", "This does not seem to be a WordPress installation",
];

/**
 * Why a command failed, for a job that people who may only read the site can
 * open too. What PHP or a plugin says can quote a password, so of anything
 * else only the kind of error and its place are told.
 */
function failureReason(result: ReturnType<typeof runCommand>): string {
  const said = `${result.stderr}\n${result.stdout}`;
  const known = KNOWN_REASONS.find((reason) => said.includes(reason));
  if (known) return known;
  if (result.exitCode === 124) return "it took too long";
  const [, kind, file, line] = /\b(parse|fatal) error\b[^\n]*? in (?:[^\n]*\/)?([\w.-]+\.php)(?: on line |:)(\d+)/i.exec(said) ?? [];
  return kind ? `PHP stopped with a ${kind.toLowerCase()} error in ${file} on line ${line}` : `it stopped with exit code ${result.exitCode ?? "unknown"}`;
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
 * The database the WordPress in `core` gives a visitor of `host`, whose site is
 * served from `root`, and whether its password is `password`. This is PHP's
 * command line, run as the site's user: a file that asks for `PHP_SAPI`, or
 * settings only PHP-FPM gets from the vhost or a `.user.ini`, can still answer
 * a web request differently.
 */
export function evaluatedDatabase(user: string, php: string, core: string, root: string, host: string, password: string): DatabaseCheck {
  const mark = randomBytes(12).toString("hex");
  return reply(runForSite(user, [
    "sh", "-c", WITH_STAND_IN, "sh", core, `wp-settings.${mark}.php`, STAND_IN,
    php, "-d", "display_errors=stderr", "-r", CONFIG_CHECK_PHP, "--", core, root, host, mark,
  ], CHECK_TIMEOUT_MS, password), mark);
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
