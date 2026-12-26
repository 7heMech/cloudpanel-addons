import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bundleStyles, minifyAssetsPlugin, minifyScript, PREGZIPPED_VENDOR_ASSETS, ROOT, twigSafe } from "../tools/browser-assets";
import DNS_STYLE from "../addons/dns/app/views.css" with { type: "text" };

const glob = (pattern: string) => [...new Bun.Glob(pattern).scanSync({ absolute: true })].sort();
const scripts = glob("{cli,lib,manager,addons}/**/*.client.js");
const styles = glob("{cli,lib,manager,addons}/**/*.css");
const count = (text: string, word: string) => text.split(word).length - 1;
const TWIG_OPENER = /\{[{%#]/;
// Words the code swaps into an asset's text, found where it swaps them.
const placeholders = async () => {
  const words = new Set<string>();
  for (const path of glob("{cli,lib,manager,addons}/**/*.ts")) {
    for (const m of (await Bun.file(path).text()).matchAll(/\.(?:split|replace|replaceAll)\("([A-Z][A-Z0-9_]+)"/g)) words.add(m[1]!);
  }
  return [...words];
};
const counts = (text: string, words: string[]) => Object.fromEntries(words.map((word) => [word, count(text, word)]));

test("the build finds the browser assets", () => {
  expect(scripts.length).toBeGreaterThan(30);
  expect(styles.length).toBeGreaterThan(30);
});

test("the code swaps placeholders into assets", async () => {
  expect(await placeholders()).toEqual(expect.arrayContaining(["ADDON_URL", "STATUS_URL", "EMBED_MARKER", "ROW_MENU_CLASS"]));
});

test("minified scripts keep their top-level names and stay valid Twig text", async () => {
  const words = await placeholders();
  for (const path of scripts) {
    const source = await Bun.file(path).text();
    const minified = minifyScript(source);
    expect(() => minifyScript(minified)).not.toThrow();
    const names = [...source.matchAll(/^(?:async )?function (\w+)|^(?:const|let|var|class) (\w+)/gm)].map((m) => m[1] ?? m[2]);
    expect(() => new Function(minified)).not.toThrow();
    // Declaring a name again is a syntax error only where the script still declares it itself.
    const kept = names.filter((name) => { try { new Function(`${minified}\nlet ${name};`); return false; } catch { return true; } });
    expect({ path, kept }).toEqual({ path, kept: names });
    expect({ path, ...counts(minified, words) }).toEqual({ path, ...counts(source, words) });
    expect({ path, twig: TWIG_OPENER.test(minified) }).toEqual({ path, twig: false });
    expect(minified.length).toBeLessThanOrEqual(source.length);
    expect({ path, ascii: /^[\x00-\x7f]*$/.test(minified) }).toEqual({ path, ascii: true });
  }
});

test("minified stylesheets keep their placeholders and stay valid Twig text", async () => {
  const minified = await bundleStyles(styles, true);
  const words = await placeholders();
  for (const path of styles) {
    const source = await Bun.file(path).text();
    const out = minified.get(path)!;
    expect({ path, empty: out.trim() === "" }).toEqual({ path, empty: source.trim() === "" });
    expect({ path, ...counts(out, words) }).toEqual({ path, ...counts(source, words) });
    expect({ path, twig: TWIG_OPENER.test(out) }).toEqual({ path, twig: false });
    expect({ path, ascii: /^[\x00-\x7f]*$/.test(out) }).toEqual({ path, ascii: true });
  }
});

test("characters outside ASCII are escaped without changing what the script says", () => {
  const source = "const said = ['a … b', `✓ ${1}`, \"🔒\", /–/.test('–'), 'back\\\\'];";
  const script = minifyScript(source);
  expect(script).toContain("\\u2026");
  expect(script).toMatch(/\\ud83d\\udd12/i);
  expect(new Function(`${script} return said;`)()).toEqual(["a … b", "✓ 1", "🔒", true, "back\\"]);
  expect(() => minifyScript("const s = 'a\\…';")).not.toThrow();
});

test("a stylesheet's @import is inlined at runtime and in the build", async () => {
  expect(DNS_STYLE).not.toContain("@import");
  expect(DNS_STYLE).toContain('.fleet-table tbody tr[aria-selected="true"]');
  for (const [path, text] of await bundleStyles(styles, true)) expect({ path, imports: text.includes("@import") }).toEqual({ path, imports: false });
});

test("no code depends on a comment the minifier strips", async () => {
  for (const path of glob("{cli,lib,manager,addons}/**/*.ts")) {
    expect({ path, splitsOnComment: /\.split\(\s*["'`]\/\*/.test(await Bun.file(path).text()) }).toEqual({ path, splitsOnComment: false });
  }
});

test("a Twig opener is broken by a space, or the source is kept when it has its own", () => {
  expect(twigSafe("if (a) { { b(); } }", "if(a){{b()}}")).toBe("if(a){ {b()}}");
  expect(twigSafe("@media (x) { #a { b: c } }", "@media (x){#a{b:c}}")).toBe("@media (x){ #a{b:c}}");
  expect(twigSafe("const t = '{{ name }}';", "const t='{{ name }}'")).toBe("const t = '{{ name }}';");
});

test("minifyAssetsPlugin pre-gzips the large vendored JS files as file assets", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "clp-vendor-gzip-"));
  try {
    const entry = join(workDir, "entry.ts");
    const outdir = join(workDir, "out");
    const imports = PREGZIPPED_VENDOR_ASSETS.map((rel, idx) =>
      `import a${idx} from ${JSON.stringify(resolve(ROOT, rel))} with { type: "file" };`,
    );
    const exports = PREGZIPPED_VENDOR_ASSETS.map((rel, idx) => `${JSON.stringify(rel)}: a${idx}`);
    writeFileSync(entry, `${imports.join("\n")}\nexport default { ${exports.join(", ")} };\n`);

    await Bun.build({
      entrypoints: [entry],
      outdir,
      target: "bun",
      plugins: [await minifyAssetsPlugin()],
      throw: true,
    });

    const built = (await import(join(outdir, "entry.js"))).default as Record<string, string>;
    for (const rel of PREGZIPPED_VENDOR_ASSETS) {
      const emittedPath = resolve(outdir, built[rel]!);
      const gz = await Bun.file(emittedPath).bytes();
      const original = await Bun.file(resolve(ROOT, rel)).bytes();
      expect(gz.byteLength).toBeGreaterThan(2);
      expect(gz[0]).toBe(0x1f);
      expect(gz[1]).toBe(0x8b);
      expect(gz.byteLength).toBeLessThan(original.byteLength);
      expect(Bun.gunzipSync(gz)).toEqual(original);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
