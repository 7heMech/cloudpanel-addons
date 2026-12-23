// The matcher behind Nginx's `include` lines and TUF's delegated path patterns.
import { CString, dlopen, FFIType, read, type Pointer } from "bun:ffi";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { minimatch } from "minimatch";
import { matchesGlob, matchesTargetSegment } from "../lib/glob";

/** The same run every time. */
function randomizer(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >>> 8) % below;
  };
}

test("wildcards, classes and escapes", () => {
  const cases: [name: string, pattern: string, matches: boolean][] = [
    ["example.conf", "*.conf", true], ["example.conf", "*", true], ["example.confx", "*.conf", false], [".conf", "*.conf", false],
    [".hidden.conf", ".*.conf", true], [".hidden", "?hidden", false], [".hidden", "[.]hidden", false],
    ["a", "?", true], ["", "?", false], ["ab", "?", false], ["é", "é", true], ["é", "?", false], ["é", "??", true],
    ["b", "[a-c]", true], ["d", "[a-c]", false], ["d", "[!a-c]", true], ["d", "[^a-c]", true], ["b", "[!a-c]", false],
    ["]", "[]a]", true], ["]", "[!]a]", false], ["-", "[a-]", true], ["-", "[-a]", true], ["b", "[a-]", false],
    ["*", "\\*", true], ["a", "\\*", false], ["a]", "a[]]", true], ["[", "[[]", true], ["\\", "[\\\\]", true], ["-", "[a\\-c]", true], ["b", "[a\\-c]", false],
    ["[ab", "[ab", true], ["a", "[ab", false], ["", "", true], ["a", "", false], ["", "*", false],
    ["aaa", "*a*a*a*", true], ["aa", "*a*a*a*", false], ["abcabd", "*ab?", true], ["abcabde", "*ab?", false], ["a.b", "a.b", true], ["axb", "a.b", false],
    ["root.json", "**", true], ["x{a,b}", "x{a,b}", true],
  ];
  for (const [name, pattern, matches] of cases) expect({ name, pattern, matches: matchesGlob(name, pattern) }).toEqual({ name, pattern, matches });
});

test("a pattern spans exactly its own directories", () => {
  expect(matchesGlob("/etc/nginx/sites-enabled/a.conf", "/etc/nginx/sites-enabled/*.conf")).toBe(true);
  expect(matchesGlob("/etc/nginx/sites-enabled/a/b.conf", "/etc/nginx/sites-enabled/*.conf")).toBe(false);
  expect(matchesGlob("/etc/nginx/x/a.conf", "/etc/nginx/*/a.conf")).toBe(true);
  expect(matchesGlob("/etc/nginx/a.conf", "/etc/nginx/*/a.conf")).toBe(false);
  expect(matchesGlob("/etc/nginx/x/y/a.conf", "/etc/nginx/**/a.conf")).toBe(false);
  // A class this cannot read matches nothing.
  expect(matchesGlob("a", "[[:alpha:]]")).toBe(false);
});

const libc = dlopen("libc.so.6", {
  glob: { args: [FFIType.cstring, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  globfree: { args: [FFIType.ptr], returns: FFIType.void },
});

/** The paths glob(3) lists: `glob_t` starts with their count and the array of them. */
function cGlob(pattern: string): string[] {
  const result = new BigUint64Array(16);
  libc.symbols.glob(Buffer.from(`${pattern}\0`), 0, null, result);
  const paths = Array.from({ length: Number(result[0]) }, (_, index) => new CString(read.ptr(Number(result[1]) as Pointer, index * 8) as Pointer).toString());
  libc.symbols.globfree(result);
  return paths;
}

test("what matches is what the C library's glob lists", () => {
  const dir = mkdtempSync(join(tmpdir(), "clp-glob-"));
  try {
    const names = ["a.conf", "b.conf", "ab.conf", "a-b.conf", ".hidden.conf", "a.conf.bak", "a]b", "a[b", "A.conf", "1.conf", "é.conf", "x y.conf", "conf", "!a", "^a", "a!"];
    for (const name of names) writeFileSync(join(dir, name), "");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "c.conf"), "");
    const paths = [...names, "sub", "sub/c.conf"];
    const patterns = [
      "*", "*.conf", "?.conf", "[ab].conf", "[!a].conf", "[a-c]*.conf", "a*", ".*.conf", "*/c.conf", "*/*", "s?b/*.conf", "a[]]b", "a[[]b", "[0-9].conf",
      "[!a-z].conf", "x\\ y.conf", "x y.conf", "*b*", "*.*.*", "a\\]b", "a[\\]]b", "[\\!]a", "[!!]a", "a.conf", "none*", "[a-c.conf", "*[!f]", "?", "????",
    ];
    for (const pattern of patterns) {
      const expected = cGlob(join(dir, pattern)).map((path) => path.slice(dir.length + 1)).sort();
      expect({ pattern, matched: paths.filter((path) => matchesGlob(path, pattern)).sort() }).toEqual({ pattern, matched: expected });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a TUF segment matches as minimatch would have it", () => {
  const pick = randomizer(415);
  const from = (pieces: string[], most: number) => Array.from({ length: 1 + pick(most) }, () => pieces[pick(pieces.length)]!).join("");
  let matched = 0;
  for (let round = 0; round < 20_000; round++) {
    const segment = from(["a", "b", "c", "-", "_", "1", ".", ".json", "é"], 6);
    const pattern = from(["a", "b", "c", "-", "1", "*", "?", ".json", "[ab]", "[!ab]", "[a-c]", "[^1]", "[-a]", ".", "[.]", "[.a]", "[!.]", "é"], 5);
    const expected = minimatch(segment, pattern);
    matched += Number(expected);
    expect({ segment, pattern, matches: matchesTargetSegment(segment, pattern) }).toEqual({ segment, pattern, matches: expected });
  }
  expect(matched).toBeGreaterThan(500);
  for (const segment of [".a", ".", "..", "...", ""]) {
    for (const pattern of ["*", "**", "?", "??", "?a", "[.]a", "[.]", ".*", ".?", ".a", ".", "..", "...", "..*", ".[.]", ""]) {
      // minimatch lets `**` stand for no segment at all, which one segment cannot be.
      if (segment === "" && pattern === "**") continue;
      expect({ segment, pattern, matches: matchesTargetSegment(segment, pattern) }).toEqual({ segment, pattern, matches: minimatch(segment, pattern) });
    }
  }
});

test("a TUF pattern only minimatch understands is refused, never read as no match", () => {
  for (const pattern of ["{a,b}", "a{1..3}", "}", "?(a)", "*(a)", "+(a|b)", "@(a)", "!(a)", "!a", "#a", "[[:alpha:]]", "[[.a.]]", "x[[=a=]]"]) {
    expect(() => matchesTargetSegment("a", pattern)).toThrow(`unsupported TUF path pattern: ${pattern}`);
  }
  expect(matchesTargetSegment("a!", "a!")).toBe(true);
  expect(matchesTargetSegment("a#", "a#")).toBe(true);
});

test("a hostile pattern takes no longer than its length allows", () => {
  const started = performance.now();
  expect(matchesTargetSegment("a".repeat(5_000), `${"*a".repeat(200)}b`)).toBe(false);
  expect(matchesTargetSegment("a".repeat(20_000), `${"*".repeat(20_000)}b`)).toBe(false);
  expect(performance.now() - started).toBeLessThan(2_000);
});
