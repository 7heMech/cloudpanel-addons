import { expect, test } from "bun:test";
import { panelCode, panelCodeFingerprint } from "../addons/system-tweaks/panel-code";

// One class as two runs of an obfuscator would write it.
const ONE = String.raw`<?php
 namespace App; class Backup { public function run(array $sites) : void { goto a1f00; b2f00: foreach ($sites as $site) { goto c3f00; c3f00: if (!(false === $site->excluded)) { goto d4f00; } goto e5f00; e5f00: $this->tar("\x2f\164\155\x70", 'it\'s', 21600); goto d4f00; d4f00: } goto f6f00; a1f00: $this->log("\163\x74\141\x72\164"); goto b2f00; f6f00: switch ($this->store) { case Store::S3: goto a7f00; b8f00: goto c9f00; goto d0f00; a7f00: $this->upload(3); goto b8f00; d0f00: default: $this->skip(); } c9f00: return; goto f7f00; f7f00: } }`;
const TWO = String.raw`<?php
 namespace App; class Backup { public function run(array $sites) : void { goto Ab001; Ab009: switch ($this->store) { case Store::S3: goto Ab010; Ab010: $this->upload(3); goto Ab011; Ab011: goto Ab012; goto Ab013; Ab013: default: $this->skip(); } goto Ab012; Ab001: $this->log("\x73\164\x61\162\x74"); goto Ab002; Ab012: return; goto Ab014; Ab002: foreach ($sites as $site) { goto Ab003; Ab005: $this->tar("\57\x74\x6d\160", "it's", 21600); goto Ab004; Ab003: if (!(false === $site->excluded)) { goto Ab004; } goto Ab005; Ab004: } goto Ab009; Ab014: } }`;

test("two obfuscations of the same code have one fingerprint", () => {
  expect(panelCode(TWO)).toBe(panelCode(ONE));
  expect(panelCode(ONE)).toContain('"/tmp"');
  // Layout and comments are not code.
  expect(panelCodeFingerprint(ONE.replace("class Backup", "/* note */ class\n  Backup // more\n"))).toBe(panelCodeFingerprint(ONE));
});

test("any change to what the code does changes the fingerprint", () => {
  const changes: [string, string][] = [
    ["21600", "2160"], ["false ===", "true ==="], ["===", "!=="], ["!(false", "(false"], [String.raw`\155`, String.raw`\156`],
    ["$this->tar(", "$this->rar("], ["Store::S3", "Store::FTP"], ["(array $sites)", "(array &$sites)"],
    // Where a jump leads: excluded sites backed up, a store skipped, the log after the loop.
    ["goto d4f00; } goto e5f00", "goto e5f00; } goto e5f00"], ["b8f00: goto c9f00", "b8f00: goto d0f00"], ["{ goto a1f00;", "{ goto b2f00;"],
  ];
  for (const [from, to] of changes) {
    const changed = ONE.replace(from, to);
    expect(changed, from).not.toBe(ONE);
    let same = false;
    try { same = panelCodeFingerprint(changed) === panelCodeFingerprint(ONE); } catch { /* refused is noticed too */ }
    expect(same, from).toBe(false);
  }
});

test("a string that reads like a jump, or an escape PHP reads differently, is not taken for code", () => {
  const php = (text: string) => panelCodeFingerprint(`<?php f(${text});`);
  expect(php('"goto a1;"')).not.toBe(php('"goto b2;"'));
  expect(php(String.raw`"\x01goto a1"`)).not.toBe(php(String.raw`"\x01goto b2"`));
  expect(php(String.raw`'\x41'`)).not.toBe(php(String.raw`"\x41"`));
  expect(php(String.raw`"\x41\102"`)).toBe(php("'AB'"));
  expect(php(String.raw`"\303\xa9"`)).toBe(php("'é'"));
});

test("PHP it cannot read is refused, never guessed at", () => {
  for (const source of ["", "text", "<?php f($a", "<?php }", "<?php { f();", '<?php f("$name");', "<?php f(<<<A\nA\n);", "<?php f(); ?> html", '<?php f("open);',
    String.raw`<?php f("\u{41}");`, "<?php f(`id`);", "<?php # note\nf();", "<?php function a() { return 1; b(); }"]) {
    expect(() => panelCode(source), source).toThrow();
  }
});

test("code PHP would run, or would not read, is never passed over as space or a comment", () => {
  const same = (one: string, two: string) => {
    try { return panelCodeFingerprint(one) === panelCodeFingerprint(two); } catch { return false; }
  };
  expect(same("<?php a(); // note\rb();", "<?php a();")).toBe(false);
  expect(same("<?php a(); // note\rb();", "<?php a(); b();")).toBe(true);
  expect(same("<?phpa();", "<?php a();")).toBe(false);
  // Part of the name in PHP, a space to JavaScript.
  expect(same("<?php f($a\u00a0);", "<?php f($a);")).toBe(false);
  for (const [one, two] of [
    ["switch($x) { case 1: f(); Default: g(); }", "switch($x) { case 1: f(); g(); }"],
    ["if ($a): f(); else: g(); endif;", "if ($a): f(); g(); endif;"],
    ["f((string)($x));", "f((/**/string)($x));"], ["f((string)($x));", "f((string\n)($x));"],
    ["if ($a) goto x; f(); x: g();", "if ($a) goto x; x: f(); g();"],
    ["if ($a) { h(); } else goto x; f(); x: g();", "if ($a) { h(); } else goto x; x: f(); g();"],
    ["switch($x) { case $a ? 1 : FOO: f(); }", "switch($x) { case $a ? 1 : BAR: f(); }"],
    ["switch(true) { case $a: goto x; case $b: g(); break; x: case $c: h(); break; }", "switch(true) { case $a: goto x; x: case $c: h(); break; case $b: g(); break; }"],
  ] as const) expect(same(`<?php ${one}`, `<?php ${two}`), one).toBe(false);
  expect(same("<?php f( (string) ($x) );", "<?php f((string)($x));")).toBe(true);
});
