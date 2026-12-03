// Guardrails for delegated verification TXT records on a CloudPanel site.
//
// Delegated users with DNS Site Write may add or remove domain-verification TXT
// records (Google Search Console, Meta, Microsoft 365, Brevo, etc.) on their
// own site's domain or a single safe underscore verification sub-label under it.
// Mail-auth records (SPF, DKIM, DMARC, MTA-STS, TLS-RPT, BIMI), ACME challenge
// labels, wildcards, other record types, and records owned by the site's DNS
// roles are always refused here.
import { failAction } from "../../lib/action";
import type { DnsRecord } from "./provider";

export const MAX_VERIFICATION_TXT_RECORDS = 20;
export const MAX_VERIFICATION_TXT_LENGTH = 512;

/** Underscore sub-labels reserved for mail authentication, TLS, or ACME validation. */
export const BLOCKED_VERIFICATION_LABELS = new Set([
  "_dmarc",
  "_domainkey",
  "_acme-challenge",
  "_mta-sts",
  "_smtp",
  "_tls",
  "_bimi",
  "_spf",
  "_dkim",
  "_caa",
]);

const SAFE_SUB_LABEL_RE = /^_[a-z0-9][a-z0-9_-]{0,61}$/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;
const BLOCKED_VALUE_RE = /^v=(?:spf1|dkim1|dmarc1|stsv1|tlsrptv1|bimi1|mta-sts)(?:[;\s=]|$)/i;

function normalizeName(value: string): string {
  return value.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Whether `rawName` is a safe verification TXT hostname for `siteDomain`:
 * either the exact site domain or one non-reserved underscore sub-label
 * directly beneath it (such as `_google-site-verification.<domain>`).
 */
export function isSafeVerificationTxtName(rawName: string, siteDomain: string): boolean {
  const domain = normalizeName(siteDomain);
  const name = normalizeName(rawName);
  if (!domain || !name) return false;
  if (name === domain) return true;
  if (!name.endsWith(`.${domain}`)) return false;
  const sub = name.slice(0, -(domain.length + 1));
  if (!sub || sub.includes(".")) return false;
  if (!SAFE_SUB_LABEL_RE.test(sub)) return false;
  return !BLOCKED_VERIFICATION_LABELS.has(sub);
}

export function isSafeVerificationTxtValue(rawValue: string): boolean {
  const value = rawValue.trim();
  if (!value || value.length > MAX_VERIFICATION_TXT_LENGTH) return false;
  if (!PRINTABLE_ASCII_RE.test(value)) return false;
  return !BLOCKED_VALUE_RE.test(value);
}

/**
 * Normalizes and validates user input for creating a verification TXT record.
 * Accepts empty or `@` for the site's own domain, a relative underscore label
 * like `_verification`, or a full hostname under `siteDomain`.
 */
export function parseVerificationTxtInput(
  siteDomain: string,
  rawName: unknown,
  rawContent: unknown,
): { name: string; content: string } {
  const domain = normalizeName(siteDomain);
  if (rawName !== undefined && rawName !== null && typeof rawName !== "string") {
    failAction("Record name must be text");
  }
  if (typeof rawContent !== "string") {
    failAction("Record value must be text");
  }
  const entered = normalizeName(rawName ?? "");
  const name = !entered || entered === "@"
    ? domain
    : entered.includes(".")
      ? entered
      : `${entered}.${domain}`;

  if (!isSafeVerificationTxtName(name, domain)) {
    failAction(
      `Verification TXT name must be ${domain} or a single underscore label directly under it, excluding mail and ACME labels such as _dmarc, _domainkey, and _acme-challenge`,
    );
  }
  const content = rawContent.trim();
  if (!content) failAction("Enter a TXT record value");
  if (content.length > MAX_VERIFICATION_TXT_LENGTH) {
    failAction(`TXT record value may be at most ${MAX_VERIFICATION_TXT_LENGTH} characters`);
  }
  if (!PRINTABLE_ASCII_RE.test(content)) {
    failAction("TXT record value may contain printable ASCII characters only");
  }
  if (BLOCKED_VALUE_RE.test(content)) {
    failAction("SPF, DKIM, DMARC, MTA-STS, TLS-RPT, and BIMI records are managed through DNS roles, not verification TXT records");
  }
  return { name, content };
}

export function txtRecordKey(name: string, content: string): string {
  return `${normalizeName(name)}|${content.trim()}`;
}

/**
 * Whether a published DNS record may be viewed and deleted as a site's
 * verification TXT record. Excludes non-TXT records, reserved labels,
 * mail-auth values, other domains, and any TXT record managed by a DNS role.
 */
export function isSafeVerificationTxtRecord(
  record: Pick<DnsRecord, "type" | "name" | "content">,
  siteDomain: string,
  profileTxtKeys?: ReadonlySet<string>,
): boolean {
  if (record.type !== "TXT") return false;
  if (!isSafeVerificationTxtName(record.name, siteDomain)) return false;
  if (!isSafeVerificationTxtValue(record.content)) return false;
  if (profileTxtKeys?.has(txtRecordKey(record.name, record.content))) return false;
  return true;
}
