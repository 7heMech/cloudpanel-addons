import { existsSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { runCommand } from "./command";

const ZONEINFO_MARK = "zoneinfo/";
const UTC_ALIASES = new Set([
  "Etc/UTC", "Etc/UCT", "Etc/GMT", "Etc/GMT0", "Etc/GMT+0", "Etc/GMT-0",
  "Etc/Greenwich", "Etc/Universal", "Etc/Zulu",
  "GMT", "GMT0", "GMT+0", "GMT-0", "Greenwich", "UTC", "UCT", "Universal", "Zulu",
]);
const VALID_ZONE = /^[A-Za-z0-9][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._+-]*)*$/;
const POSIX_OFFSET_RE = /^[A-Za-z]{2,}[+-]?\d/;

function normalizeZone(raw: string | null | undefined, requireZoneinfo = false): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (value.startsWith(":")) value = value.slice(1).trim();
  const mark = value.lastIndexOf(ZONEINFO_MARK);
  if (requireZoneinfo && mark === -1) return null;
  if (mark !== -1) {
    value = value.slice(mark + ZONEINFO_MARK.length).replace(/^\/+/, "").replace(/^(?:posix|right)\/+/, "");
  }
  if (!value || !VALID_ZONE.test(value)) return null;
  if (UTC_ALIASES.has(value)) return "UTC";
  if (!value.includes("/") && POSIX_OFFSET_RE.test(value)) return null;
  return value;
}

function firstTimezoneLine(text: string): string | null {
  for (const rawLine of text.split("\n")) {
    const clean = rawLine.replace(/#.*$/, "").trim();
    if (clean) return clean;
  }
  return null;
}

/**
 * The server's IANA time zone name without touching ICU/Intl so trimmed
 * binaries can strip `intl` (`trim.remove: ["intl"]`). Checks `TZ`, then
 * `/etc/localtime`'s resolved `zoneinfo/` target and Debian/Ubuntu's
 * `/etc/timezone`, falling back to `"UTC"`.
 */
export function systemTimezone(
  options: { tz?: string; localtimePath?: string; timezoneFile?: string } = {},
): string {
  const fromEnv = normalizeZone(options.tz ?? process.env.TZ);
  if (fromEnv) return fromEnv;
  const localtime = options.localtimePath ?? "/etc/localtime";
  let linkTarget: string | null = null;
  try {
    linkTarget = String(realpathSync(localtime));
  } catch {
    try {
      linkTarget = String(readlinkSync(localtime));
    } catch { /* missing or not a symlink */ }
  }
  const fromLink = normalizeZone(linkTarget, true);
  if (fromLink) return fromLink;
  try {
    const text = String(readFileSync(options.timezoneFile ?? "/etc/timezone", "utf8"));
    const fromFile = normalizeZone(firstTimezoneLine(text));
    if (fromFile) return fromFile;
  } catch { /* absent on non-Debian layouts */ }
  return "UTC";
}

/** A time as people in that zone read it, "27 Dec 2026, 15:00 CET"; in UTC where the server does not know the zone. */
export function timeInZone(at: number, zone: string): string {
  const known = VALID_ZONE.test(zone) && existsSync(`/usr/share/zoneinfo/${zone}`) ? zone : "UTC";
  const result = runCommand("date", ["-d", `@${Math.floor(at / 1000)}`, "+%-d %b %Y, %H:%M %Z"], 5_000, { TZ: `:${known}`, LC_ALL: "C" });
  // Zones without a name of their own give a bare offset, such as "-03".
  return result.ok ? result.stdout.trim().replace(/ (?=[+-]\d+$)/, " UTC") : new Date(at).toUTCString();
}
