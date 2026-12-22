import { readFileSync, readlinkSync } from "node:fs";

const ZONEINFO_MARK = "zoneinfo/";
const UTC_ALIASES = new Set([
  "Etc/UTC", "Etc/UCT", "Etc/GMT", "Etc/GMT0", "Etc/Universal", "GMT", "UTC", "UCT", "Universal",
]);
const VALID_ZONE = /^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/;

function normalizeZone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (value.startsWith(":")) value = value.slice(1).trim();
  const mark = value.indexOf(ZONEINFO_MARK);
  if (mark !== -1) value = value.slice(mark + ZONEINFO_MARK.length);
  if (!value || value.includes("..") || !VALID_ZONE.test(value)) return null;
  return UTC_ALIASES.has(value) ? "UTC" : value;
}

/**
 * The server's IANA time zone name without touching ICU/Intl so trimmed
 * binaries can strip `intl` (`trim.remove: ["intl"]`). Checks `TZ`, then
 * `/etc/localtime`'s symlink target and Debian/Ubuntu's `/etc/timezone`,
 * falling back to `"UTC"`.
 */
export function systemTimezone(
  options: { tz?: string; localtimePath?: string; timezoneFile?: string } = {},
): string {
  const fromEnv = normalizeZone(options.tz ?? process.env.TZ);
  if (fromEnv) return fromEnv;
  try {
    const link = String(readlinkSync(options.localtimePath ?? "/etc/localtime"));
    const fromLink = normalizeZone(link);
    if (fromLink) return fromLink;
  } catch { /* missing or not a symlink */ }
  try {
    const text = String(readFileSync(options.timezoneFile ?? "/etc/timezone", "utf8"));
    const fromFile = normalizeZone(text);
    if (fromFile) return fromFile;
  } catch { /* absent on non-Debian layouts */ }
  return "UTC";
}
