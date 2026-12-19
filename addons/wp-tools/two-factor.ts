// Two-factor sign-in for a new WordPress site's administrator, through the
// Two Factor plugin from WordPress.org: see "Two-factor sign-in for new sites"
// in docs/decisions/wp-tools.md.
//
// Root picks the TOTP secret when the form is submitted and hands it back to
// that browser once, for the page the site lands on. The job keeps it only
// until it has written it into WordPress, and gives it to WP-CLI on stdin.

import { randomBytes } from "node:crypto";
import qrcode from "qrcode-generator";
import { runWp, wpReply, type WpOptions, type WpSite } from "./wp-cli";

export const TWO_FACTOR_PLUGIN = "two-factor";
/** 160 bits, the plugin's own key size, in base32. */
export const TOTP_SECRET_RE = /^[A-Z2-7]{32}$/;
/** What CloudPanel's form accepts as the WordPress administrator's name. */
export const WP_ADMIN_USER_RE = /^[A-Za-z0-9._@-]{1,60}$/;

export interface TwoFactorPlan {
  user: string;
  secret: string;
}

/** What the browser that submitted the form is told, and nobody after it. */
export interface TwoFactorSetup {
  user: string;
  secret: string;
  uri: string;
  /** The QR code's rows, `1` for a dark module. */
  qr: string[];
}

export type TwoFactorOutcome = { status: "on"; error: "" } | { status: "failed"; error: string };

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function totpSecret(bytes: Uint8Array = randomBytes(20)): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function totpUri(domain: string, user: string, secret: string): string {
  const label = encodeURIComponent(`${domain}:${user}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(domain)}`;
}

export function qrRows(text: string): string[] {
  const code = qrcode(0, "M");
  code.addData(text, "Byte");
  code.make();
  const size = code.getModuleCount();
  return Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (_, column) => (code.isDark(row, column) ? "1" : "0")).join(""));
}

export function twoFactorSetup(domain: string, plan: TwoFactorPlan): TwoFactorSetup {
  const uri = totpUri(domain, plan.user, plan.secret);
  return { ...plan, uri, qr: qrRows(uri) };
}

const MARKER = "CLP-ADDONS-TWO-FACTOR:";
// The plugin's own meta keys and provider class, written directly: WP-CLI runs
// with --skip-plugins, so the plugin's classes are not loaded.
const ENABLE_PHP = `
$in = json_decode(stream_get_contents(STDIN), true);
$say = function ($reply) { echo "\\n" . '${MARKER}' . wp_json_encode($reply); };
$user = is_array($in) && is_string($in['user'] ?? null) ? get_user_by('login', $in['user']) : false;
if (!$user) { $say(array('error' => 'WordPress has no user with that name')); return; }
if (!in_array('administrator', (array) $user->roles, true) && !is_super_admin($user->ID)) {
  $say(array('error' => 'that user is not an administrator')); return;
}
update_user_meta($user->ID, '_two_factor_totp_key', (string) $in['secret']);
update_user_meta($user->ID, '_two_factor_enabled_providers', array('Two_Factor_Totp'));
update_user_meta($user->ID, '_two_factor_provider', 'Two_Factor_Totp');
$ok = get_user_meta($user->ID, '_two_factor_totp_key', true) === $in['secret']
  && get_user_meta($user->ID, '_two_factor_enabled_providers', true) === array('Two_Factor_Totp')
  && get_user_meta($user->ID, '_two_factor_provider', true) === 'Two_Factor_Totp';
$say(array('ok' => $ok));`;

export async function enableTwoFactor(
  run: { runuser: string; deadline: number }, site: WpSite, plan: TwoFactorPlan, options: WpOptions,
): Promise<void> {
  const reply = wpReply<{ ok?: unknown; error?: unknown }>(
    await runWp(run, site, ["eval", ENABLE_PHP], options, run.deadline, plan), MARKER,
  );
  if (typeof reply.error === "string") throw new Error(reply.error);
  if (reply.ok !== true) throw new Error("WordPress did not keep the two-factor key");
}
