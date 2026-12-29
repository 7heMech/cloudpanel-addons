import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../lib/command";
import { compareAscii, compareNatural } from "../lib/compare";
import { systemTimezone, timeInZone } from "../lib/timezone";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("compareAscii", () => {
  test("orders strings by UTF-16 code units identically across locales", () => {
    expect(["b", "a", "c", "a"].sort(compareAscii)).toEqual(["a", "a", "b", "c"]);
    expect(compareAscii("a", "a")).toBe(0);
    expect(compareAscii("a", "b")).toBe(-1);
    expect(compareAscii("b", "a")).toBe(1);
    expect(compareAscii("2026-01-02T00:00:00Z", "2026-10-01T00:00:00Z")).toBe(-1);
  });
});

describe("compareNatural", () => {
  test("orders embedded numbers numerically without ICU", () => {
    expect(["PHP 8.10", "PHP 8.2", "PHP 8.4", "PHP 7.4", "PHP 8.1"].sort(compareNatural)).toEqual([
      "PHP 7.4", "PHP 8.1", "PHP 8.2", "PHP 8.4", "PHP 8.10",
    ]);
    expect(["site-10", "site-2", "site-1", "site-02"].sort(compareNatural)).toEqual([
      "site-1", "site-02", "site-2", "site-10",
    ]);
  });

  test("compares text case-insensitively with deterministic tie-breaking", () => {
    expect(["beta", "Alpha", "gamma", "alpha"].sort(compareNatural)).toEqual([
      "Alpha", "alpha", "beta", "gamma",
    ]);
    expect(compareNatural("same", "same")).toBe(0);
    expect(compareNatural("site", "site-2")).toBe(-1);
  });
});

describe("systemTimezone", () => {
  test("prefers TZ, normalizes colon, zoneinfo, posix/right prefixes, and collapses UTC aliases", () => {
    expect(systemTimezone({ tz: "Europe/Berlin" })).toBe("Europe/Berlin");
    expect(systemTimezone({ tz: ":America/New_York" })).toBe("America/New_York");
    expect(systemTimezone({ tz: ":/usr/share/zoneinfo/Asia/Tokyo" })).toBe("Asia/Tokyo");
    expect(systemTimezone({ tz: "/usr/share/zoneinfo/posix/Europe/Berlin" })).toBe("Europe/Berlin");
    expect(systemTimezone({ tz: "/usr/share/zoneinfo/right/America/Chicago" })).toBe("America/Chicago");
    expect(systemTimezone({ tz: "/usr/share/zoneinfo//Europe/Paris" })).toBe("Europe/Paris");
    expect(systemTimezone({ tz: "Etc/UTC" })).toBe("UTC");
    expect(systemTimezone({ tz: "Etc/GMT" })).toBe("UTC");
    expect(systemTimezone({ tz: "Etc/GMT+0" })).toBe("UTC");
    expect(systemTimezone({ tz: "Etc/GMT-0" })).toBe("UTC");
    expect(systemTimezone({ tz: "Etc/Zulu" })).toBe("UTC");
    expect(systemTimezone({ tz: "Etc/GMT+5" })).toBe("Etc/GMT+5");
  });

  test("rejects degenerate segments and POSIX TZ offset specs and falls back cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "tz-test-"));
    dirs.push(dir);
    const missing = join(dir, "missing");
    for (const bad of [".", "./Europe/Berlin", "Europe/./Berlin", "../etc/passwd", "-", "CET-1CEST", "UTC0"]) {
      expect(systemTimezone({ tz: bad, localtimePath: missing, timezoneFile: missing })).toBe("UTC");
    }
  });

  test("follows chained /etc/localtime symlinks, requires zoneinfo/, and ignores comments in /etc/timezone", () => {
    const dir = mkdtempSync(join(tmpdir(), "tz-test-"));
    dirs.push(dir);
    const zoneDir = join(dir, "zoneinfo", "posix", "Europe");
    mkdirSync(zoneDir, { recursive: true });
    const zoneFile = join(zoneDir, "Vienna");
    writeFileSync(zoneFile, "");
    const hop = join(dir, "hop");
    const localtime = join(dir, "localtime");
    symlinkSync(zoneFile, hop);
    symlinkSync(hop, localtime);
    const tzFile = join(dir, "timezone");
    writeFileSync(tzFile, "# comment\n\nAmerica/Chicago # inline\n");
    expect(systemTimezone({ tz: "", localtimePath: localtime, timezoneFile: tzFile })).toBe("Europe/Vienna");

    // A symlink outside zoneinfo/ falls back to /etc/timezone rather than returning an arbitrary path.
    const nonZone = join(dir, "custom-link");
    symlinkSync("custom/tz", nonZone);
    expect(systemTimezone({ tz: "", localtimePath: nonZone, timezoneFile: tzFile })).toBe("America/Chicago");

    // A dangling zoneinfo/ symlink still resolves through readlinkSync.
    const dangling = join(dir, "dangling");
    symlinkSync("../usr/share/zoneinfo/Europe/Zurich", dangling);
    expect(systemTimezone({ tz: "", localtimePath: dangling, timezoneFile: tzFile })).toBe("Europe/Zurich");

    expect(systemTimezone({ tz: "", localtimePath: join(dir, "missing"), timezoneFile: join(dir, "missing-tz") })).toBe("UTC");
  });
});

describe("runCommand UTF-8 BOM preservation", () => {
  test("preserves a leading UTF-8 BOM in stdout", () => {
    const result = runCommand("printf", ["\\357\\273\\277hello"]);
    expect(result.ok).toBe(true);
    expect(result.stdout).toBe("\uFEFFhello");
  });
});

test("a time reads as in its zone, and in UTC where the zone is unknown", () => {
  const at = Date.UTC(2026, 6, 5, 21, 7, 30);
  expect(timeInZone(at, "Europe/Berlin")).toBe("5 Jul 2026, 23:07 CEST");
  expect(timeInZone(at, "America/New_York")).toBe("5 Jul 2026, 17:07 EDT");
  expect(timeInZone(at, "America/Sao_Paulo")).toBe("5 Jul 2026, 18:07 UTC-03");
  for (const zone of ["nowhere", "", "../../../etc/passwd", "Europe/Berlin\n"]) expect(timeInZone(at, zone)).toBe("5 Jul 2026, 21:07 UTC");
});
