// What the SMTP plugins of WordPress sites hold, and turning those plugins off.
// The storage formats are recorded in docs/decisions/smtp.md, under Import from
// WordPress plugins.
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "../../lib/errors";
import { runWp, wpReply, type WpOptions, type WpSite } from "../../lib/wp-cli";
import { parseRelay, smtpAddress, type SmtpRelay } from "./config";

/** Plugin folders by what WordPress shows as the plugin's name. A Pro version keeps its settings where the free one does. */
export const SMTP_PLUGINS: Record<string, string> = {
  "wp-mail-smtp": "WP Mail SMTP",
  "wp-mail-smtp-pro": "WP Mail SMTP Pro",
  "easy-wp-smtp": "Easy WP SMTP",
  "easy-wp-smtp-pro": "Easy WP SMTP Pro",
  "fluent-smtp": "FluentSMTP",
  "post-smtp": "Post SMTP",
};

const MARKER = "CLP-ADDONS-SMTP-PLUGINS:";
// WP-CLI runs with --skip-plugins, so each plugin's settings are read and
// decrypted here rather than by its own code.
const READ_PHP = `
$say = function ($reply) { echo "\\n" . '${MARKER}' . wp_json_encode($reply); };
if (is_multisite()) { $say(array('multisite' => true, 'plugins' => array())); return; }
$folders = array();
foreach ((array) get_option('active_plugins', array()) as $file) { $folders[] = dirname((string) $file); }
$wpforms = function ($option, $prefix) {
  $all = get_option($option, array());
  $constant = function ($name) use ($prefix) {
    $on = defined($prefix . '_ON') && constant($prefix . '_ON') === true;
    return $on && defined($prefix . '_' . $name) ? constant($prefix . '_' . $name) : null;
  };
  $get = function ($group, $key, $name) use ($all, $constant) {
    if ($constant($name)) { return $constant($name); }
    $value = $all[$group][$key] ?? '';
    return is_string($value) ? stripslashes($value) : $value;
  };
  $pass = $constant('SMTP_PASS');
  if (!$pass) {
    $pass = (string) ($all['smtp']['pass'] ?? '');
    $sealed = (string) base64_decode($pass, true);
    $key = defined($prefix . '_CRYPTO_KEY') ? constant($prefix . '_CRYPTO_KEY') : base64_decode((string) get_option($option . '_mail_key', ''));
    if ($key && strlen($sealed) >= SODIUM_CRYPTO_SECRETBOX_NONCEBYTES + SODIUM_CRYPTO_SECRETBOX_MACBYTES) {
      try {
        $open = sodium_crypto_secretbox_open(substr($sealed, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES), substr($sealed, 0, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES), $key);
        if ($open !== false) { $pass = $open; }
      } catch (\\Throwable $e) {}
    }
    $pass = stripslashes($pass);
  }
  $mailer = $get('mail', 'mailer', 'MAILER') ?: 'mail';
  $user = $get('smtp', 'user', 'SMTP_USER');
  if ($mailer === 'sendgrid') { $pass = $get('sendgrid', 'api_key', 'SENDGRID_API_KEY'); }
  if ($mailer === 'resend') { $pass = $get('resend', 'api_key', 'RESEND_API_KEY'); }
  if ($mailer === 'postmark') { $pass = $get('postmark', 'server_api_token', 'POSTMARK_SERVER_API_TOKEN'); }
  if ($mailer === 'amazonses') {
    $user = $get('amazonses', 'client_id', 'AMAZONSES_CLIENT_ID');
    $pass = $get('amazonses', 'client_secret', 'AMAZONSES_CLIENT_SECRET');
  }
  return array(
    'mailer' => $mailer, 'host' => $get('smtp', 'host', 'SMTP_HOST'), 'port' => $get('smtp', 'port', 'SMTP_PORT'),
    'auth' => (bool) ($constant('SMTP_AUTH') ?? $all['smtp']['auth'] ?? false), 'user' => $user, 'pass' => $pass,
    'region' => $mailer === 'amazonses' ? $get('amazonses', 'region', 'AMAZONSES_REGION') : '',
    'stream' => $mailer === 'postmark' ? $get('postmark', 'message_stream', 'POSTMARK_MESSAGE_STREAM') : '',
    'from' => $get('mail', 'from_email', 'MAIL_FROM'), 'name' => $get('mail', 'from_name', 'MAIL_FROM_NAME'),
    'muted' => (bool) $get('general', 'do_not_send', 'DO_NOT_SEND'), 'connections' => 1,
  );
};
$fluent = function () {
  $all = get_option('fluentmail-settings', array());
  $connections = (array) ($all['connections'] ?? array());
  $default = $all['misc']['default_connection'] ?? '';
  $own = $connections[$default] ?? reset($connections);
  $own = is_array($own) ? (array) ($own['provider_settings'] ?? array()) : array();
  $mailer = $own['provider'] ?? '';
  // Each login's settings, and its constants for keys kept in wp-config.php.
  $logins = array(
    'smtp' => array('username', 'password', 'SMTP_USERNAME', 'SMTP_PASSWORD'), 'ses' => array('access_key', 'secret_key', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'),
    'sendgrid' => array('', 'api_key', '', 'SENDGRID_API_KEY'), 'postmark' => array('', 'api_key', '', 'POSTMARK_API_KEY'),
  );
  $login = $logins[$mailer] ?? array('', '', '', '');
  $user = $own[$login[0]] ?? '';
  $pass = $own[$login[1]] ?? '';
  $unseal = function ($pass) {
    $wp_key = defined('LOGGED_IN_KEY') && LOGGED_IN_KEY !== '' ? LOGGED_IN_KEY : 'this-is-a-fallback-key-but-not-secure';
    $wp_salt = defined('LOGGED_IN_SALT') && LOGGED_IN_SALT !== '' ? LOGGED_IN_SALT : 'this-is-a-fallback-salt-but-not-secure';
    $key = defined('FLUENTMAIL_ENCRYPT_KEY') ? FLUENTMAIL_ENCRYPT_KEY : $wp_key;
    $salt = defined('FLUENTMAIL_ENCRYPT_SALT') && FLUENTMAIL_ENCRYPT_SALT !== '' ? FLUENTMAIL_ENCRYPT_SALT : $wp_salt;
    $sealed = (string) base64_decode((string) $pass, true);
    foreach (array(array($key, $salt), array($wp_key, $wp_salt), array($key, $wp_salt), array($wp_key, $salt)) as $pair) {
      $open = openssl_decrypt(substr($sealed, 16), 'aes-256-ctr', $pair[0], 0, str_pad(substr($sealed, 0, 16), 16, "\\0"));
      if ($open && substr($open, -strlen($pair[1])) === $pair[1]) { return substr($open, 0, -strlen($pair[1])); }
    }
    return '';
  };
  if (($own['key_store'] ?? '') === 'wp_config') {
    $user = defined('FLUENTMAIL_' . $login[2]) ? constant('FLUENTMAIL_' . $login[2]) : '';
    $pass = defined('FLUENTMAIL_' . $login[3]) ? constant('FLUENTMAIL_' . $login[3]) : '';
    // As the plugin does: a login in wp-config.php goes only to the server named there.
    foreach (array('host', 'port') as $part) {
      $bound = 'FLUENTMAIL_SMTP_' . strtoupper($part);
      if ($mailer === 'smtp' && defined($bound) && strcasecmp(trim((string) constant($bound)), trim((string) ($own[$part] ?? ''))) !== 0) { $pass = ''; }
    }
  } elseif (!empty($all['use_encrypt']) && ($own['disable_encryption'] ?? '') !== 'yes') {
    if ($pass) { $pass = $unseal($pass); }
    // The access key is encrypted since version 2 of the stored settings.
    if ($user && $mailer === 'ses' && (int) ($all['encrypt_version'] ?? 1) >= 2) { $user = $unseal($user); }
  }
  return array(
    'mailer' => $mailer, 'region' => $own['region'] ?? '', 'stream' => $own['message_stream'] ?? '', 'host' => $own['host'] ?? '', 'port' => $own['port'] ?? '', 'auth' => ($own['auth'] ?? '') === 'yes',
    'user' => $user, 'pass' => $pass, 'from' => $own['sender_email'] ?? '', 'name' => $own['sender_name'] ?? '',
    'muted' => ($all['misc']['simulate_emails'] ?? '') === 'yes' || (defined('FLUENTMAIL_SIMULATE_EMAILS') && FLUENTMAIL_SIMULATE_EMAILS),
    'connections' => count($connections),
  );
};
$post = function () {
  $own = (array) get_option('postman_options', array());
  $mailer = $own['transport_type'] ?? 'smtp';
  $keys = array('sendgrid_api' => 'sendgrid_api_key', 'postmark_api' => 'postmark_api_key', 'resend_api' => 'resend_api_key');
  $pass = $own[$keys[$mailer] ?? 'basic_auth_password'] ?? '';
  $open = base64_decode((string) $pass, true);
  if ($open !== false) { $pass = $open; }
  $constant = isset($keys[$mailer]) ? 'POST_SMTP_API_KEY' : 'POST_SMTP_AUTH_PASSWORD';
  return array(
    'mailer' => $mailer === 'smtp' && ($own['auth_type'] ?? '') === 'oauth2' ? 'OAuth' : $mailer,
    'region' => $own['sendgrid_region'] ?? '', 'stream' => '',
    'host' => $own['hostname'] ?? '', 'port' => $own['port'] ?? '', 'auth' => ($own['auth_type'] ?? 'none') !== 'none',
    'user' => defined('POST_SMTP_AUTH_USERNAME') ? POST_SMTP_AUTH_USERNAME : ($own['basic_auth_username'] ?? ''),
    'pass' => defined($constant) ? constant($constant) : $pass,
    'from' => $own['sender_email'] ?? '', 'name' => $own['sender_name'] ?? '',
    'muted' => (defined('POST_SMTP_RUN_MODE') ? POST_SMTP_RUN_MODE : ($own['run_mode'] ?? 'production')) !== 'production', 'connections' => 1,
  );
};
$readers = array(
  'wp-mail-smtp' => function () use ($wpforms) { return $wpforms('wp_mail_smtp', 'WPMS'); },
  'easy-wp-smtp' => function () use ($wpforms) { return $wpforms('easy_wp_smtp', 'EASY_WP_SMTP'); },
  'fluent-smtp' => $fluent, 'post-smtp' => $post,
);
$found = array();
foreach ($readers as $base => $read) {
  foreach (array_intersect(array($base, $base . '-pro'), $folders, array('${Object.keys(SMTP_PLUGINS).join("', '")}')) as $folder) {
    $own = $read();
    foreach (array('mailer', 'host', 'port', 'user', 'pass', 'region', 'stream', 'from', 'name') as $key) { $own[$key] = is_scalar($own[$key]) ? (string) $own[$key] : ''; }
    $own['name'] = wp_specialchars_decode($own['name'], ENT_QUOTES);
    $found[] = array('folder' => $folder) + $own;
  }
}
$say(array('multisite' => false, 'plugins' => $found));`;

/** One active plugin's settings, as the site reports them: nothing in here is trusted beyond its type. */
export interface PluginAccount {
  folder: string;
  /** `smtp`, or the service whose API it sends through. */
  mailer: string;
  host: string;
  port: number;
  auth: boolean;
  user: string;
  pass: string;
  /** Where the provider keeps the account, and Postmark's message stream. */
  region: string;
  stream: string;
  from: string | null;
  name: string;
  /** Set to log or drop mail rather than send it. */
  muted: boolean;
  connections: number;
}

export interface PluginReading { multisite: boolean; plugins: PluginAccount[] }

export interface PluginRun extends WpOptions {
  runuser: string;
  deadline: number;
}

/** Whether a site has one of the plugins on disk, so WordPress is only started on those that may use one. */
export function hasSmtpPlugin(root: string): boolean {
  return Object.keys(SMTP_PLUGINS).some((folder) => existsSync(join(root, "wp-content/plugins", folder)));
}

function account(value: unknown): PluginAccount {
  const raw = (value ?? {}) as Record<string, unknown>;
  const text = (key: string, max: number): string => {
    const held = raw[key];
    if (typeof held !== "string" || held.length > max) throw new Error(`its SMTP plugin's ${key} setting cannot be read`);
    return held;
  };
  const folder = text("folder", 40);
  if (!Object.hasOwn(SMTP_PLUGINS, folder)) throw new Error("WordPress named an SMTP plugin that was not asked about");
  let from: string | null = null;
  try { from = smtpAddress(text("from", 254).trim()); } catch { /* the plugin has none of its own */ }
  return {
    folder, from,
    mailer: text("mailer", 60).replace(/[^\w .-]/g, ""), host: text("host", 253).trim(), port: Number(text("port", 10)),
    auth: raw.auth === true, user: text("user", 254), pass: text("pass", 1024), region: text("region", 1024), stream: text("stream", 100),
    name: text("name", 1000).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 100).trim(),
    muted: raw.muted === true, connections: Number(raw.connections) || 1,
  };
}

export async function readSmtpPlugins(run: PluginRun, site: WpSite): Promise<PluginReading> {
  // An input makes runWp keep what WordPress prints out of its errors: this reply holds a password.
  const reply = wpReply<{ multisite?: unknown; plugins?: unknown }>(await runWp(run, site, ["eval", READ_PHP], run, run.deadline, {}), MARKER);
  if (typeof reply.multisite !== "boolean" || !Array.isArray(reply.plugins)) throw new Error("WordPress did not say which SMTP plugin it uses");
  return { multisite: reply.multisite, plugins: reply.plugins.map(account) };
}

/** The SMTP password Amazon derives from an IAM secret key, as its SES guide sets out. */
export function sesPassword(secret: string, region: string): string {
  const sign = (key: string | Buffer, text: string): Buffer => createHmac("sha256", key).update(text).digest();
  const signature = [region, "ses", "aws4_request", "SendRawEmail"].reduce(sign, sign(`AWS4${secret}`, "11111111"));
  return Buffer.concat([Buffer.from([4]), signature]).toString("base64");
}

/** The SMTP login that a plugin's API key is, or null for a provider whose keys do not sign in to SMTP. */
export function apiLogin({ mailer, user, pass, region, stream }: PluginAccount): SmtpRelay | null {
  const provider = mailer.replace(/_api$/, "");
  if (!["sendgrid", "resend", "postmark", "amazonses", "ses"].includes(provider)) return null;
  if (!pass) throw new Error("its API key cannot be read");
  const relay = (host: string, username: string, password = pass): SmtpRelay => parseRelay({ host, port: 587, username, password });
  if (provider === "sendgrid") return relay(region.toLowerCase() === "eu" ? "smtp.eu.sendgrid.net" : "smtp.sendgrid.net", "apikey");
  if (provider === "resend") return relay("smtp.resend.com", "resend");
  if (provider === "postmark") {
    // Any other stream takes a header on every message, which Postfix does not add.
    if (stream && stream !== "outbound") throw new Error("it uses a Postmark message stream of its own, and the relay sends through the default one");
    return relay("smtp.postmarkapp.com", pass);
  }
  // Mainland China and Amazon's European sovereign cloud have hostnames of their own.
  if (!/^(?!cn-|eusc-)[a-z]{2}(?:-[a-z]+)+-\d$/.test(region)) throw new Error("its Amazon SES region is not one the relay knows");
  if (!user) throw new Error("its access key cannot be read");
  if (user.startsWith("ASIA")) throw new Error("its Amazon keys are temporary, which SMTP does not take");
  return relay(`email-smtp.${region}.amazonaws.com`, user, sesPassword(pass, region));
}

export async function turnOffPlugin(run: PluginRun, site: WpSite, folder: string): Promise<void> {
  await runWp(run, site, ["plugin", "deactivate", folder], run, run.deadline);
  const { plugins } = await readSmtpPlugins(run, site);
  if (plugins.some((plugin) => plugin.folder === folder)) throw new Error("WordPress kept it active");
}

/** The From template that sends as the plugin did: its own address, by {site} where that is the site's domain. */
export function importedSender(from: string | null, site: string): string {
  if (from === null) return "{from.local}@{site}";
  return from.endsWith(`@${site}`) ? `${from.slice(0, -site.length)}{site}` : from;
}

/** Runs `work` on every item, a few at a time, and gives each its own outcome. */
export async function inParallel<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<({ ok: true; value: R } | { ok: false; error: string })[]> {
  const results: ({ ok: true; value: R } | { ok: false; error: string })[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) {
      try { results[index] = { ok: true, value: await work(items[index]!) }; }
      catch (error) { results[index] = { ok: false, error: errorMessage(error) }; }
    }
  }));
  return results;
}
