import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareAscii, compareNatural } from "../lib/compare";
import { systemTimezone } from "../lib/timezone";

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
  test("prefers TZ, normalizes colon and zoneinfo prefixes, and collapses UTC aliases", () => {
    expect(systemTimezone({ tz: "Europe/Berlin" })).toBe("Europe/Berlin");
    expect(systemTimezone({ tz: ":America/New_York" })).toBe("America/New_York");
    expect(systemTimezone({ tz: ":/usr/share/zoneinfo/Asia/Tokyo" })).toBe("Asia/Tokyo");
    expect(systemTimezone({ tz: "Etc/UTC" })).toBe("UTC");
    expect(systemTimezone({ tz: "Etc/GMT" })).toBe("UTC");
  });

  test("reads /etc/localtime symlink before /etc/timezone and rejects traversal", () => {
    const dir = mkdtempSync(join(tmpdir(), "tz-test-"));
    dirs.push(dir);
    const localtime = join(dir, "localtime");
    const tzFile = join(dir, "timezone");
    symlinkSync("../usr/share/zoneinfo/Europe/Vienna", localtime);
    writeFileSync(tzFile, "America/Chicago\n");
    expect(systemTimezone({ tz: "", localtimePath: localtime, timezoneFile: tzFile })).toBe("Europe/Vienna");
    expect(systemTimezone({ tz: "../etc/passwd", localtimePath: localtime, timezoneFile: tzFile })).toBe("Europe/Vienna");
    expect(systemTimezone({ tz: "", localtimePath: join(dir, "missing"), timezoneFile: tzFile })).toBe("America/Chicago");
    expect(systemTimezone({ tz: "", localtimePath: join(dir, "missing"), timezoneFile: join(dir, "missing-tz") })).toBe("UTC");
  });
});
