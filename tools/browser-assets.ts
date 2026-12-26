import type { BunPlugin } from "bun";
import { dirname, resolve } from "node:path";
import { compress, embedFile } from "./embedded";

// What the code imports as text. A stylesheet's `@import`s are inlined
// everywhere; the binary's build also minifies scripts and stylesheets, and
// embeds every text in one compressed pack. Only a script's local names are
// shortened: page markup and other scripts call its top-level functions by name.

export const ROOT = resolve(import.meta.dir, "..");
/** Bun's types leave out `minify`, which also shortens local names and joins statements. */
const TRANSPILER_OPTIONS: Bun.TranspilerOptions & { minify: boolean } = { loader: "js", minify: true };
const transpiler = new Bun.Transpiler(TRANSPILER_OPTIONS);

/** Large vendored browser scripts embedded via `with { type: "file" }` and pre-gzipped with libdeflate, whose level 12 any gzip reader takes. */
export const PREGZIPPED_VENDOR_ASSETS = [
  "addons/terminal/app/vendor/xterm.js",
  "addons/terminal/app/vendor/addon-webgl.js",
  "addons/maintenance/app/ace-mode-html.js",
] as const;

const PREGZIPPED_VENDOR_PATHS = new Set(PREGZIPPED_VENDOR_ASSETS.map((rel) => resolve(ROOT, rel)));
const PREGZIPPED_VENDOR_FILTER = /addons\/(?:terminal\/app\/vendor\/(?:xterm|addon-webgl)|maintenance\/app\/ace-mode-html)\.js$/;

/** Most of these land in CloudPanel's Twig templates, where `{{`, `{%` and `{#` open a tag. */
const TWIG_OPENER = /\{(?=[{%#])/;

/**
 * Minifying only joins code, so in a source without Twig openers every one in the
 * output is between tokens, where a space changes nothing. A source with one keeps
 * its text as written.
 */
export function twigSafe(source: string, minified: string): string {
  return TWIG_OPENER.test(source) ? source : breakTwigOpeners(minified);
}

function breakTwigOpeners(minified: string): string {
  return minified.replace(new RegExp(TWIG_OPENER, "g"), "{ ");
}

/**
 * One character past Latin-1 makes the engine keep a whole script or stylesheet
 * at two bytes a character. Twig leaves a backslash in template text alone. An
 * escape after an odd backslash would be read as that backslash's own, so such
 * a text is refused.
 */
function asciiOnly(text: string, escape: (char: string) => string): string {
  if (/(?<!\\)(?:\\\\)*\\[^\x00-\x7f]/.test(text)) throw new Error("a backslash before a character outside ASCII cannot be escaped");
  return text.replace(/[^\x00-\x7f]/gu, escape);
}

const scriptEscape = (char: string) => [...Array(char.length).keys()].map((at) => `\\u${char.charCodeAt(at).toString(16).padStart(4, "0")}`).join("");
/** The space ends the escape and is part of it. */
const styleEscape = (char: string) => `\\${char.codePointAt(0)!.toString(16)} `;

export function minifyScript(source: string): string {
  return asciiOnly(twigSafe(source, transpiler.transformSync(source)), scriptEscape);
}

export function stylesheetPaths(): string[] {
  return [...new Bun.Glob("{cli,lib,manager,addons}/**/*.css").scanSync({ cwd: ROOT, absolute: true })];
}

export async function bundleStyles(paths: string[], minify: boolean): Promise<Map<string, string>> {
  const bundled = new Map<string, string>();
  if (!paths.length) return bundled;
  const result = await Bun.build({ entrypoints: paths, minify, root: ROOT, throw: true });
  for (const output of result.outputs) {
    const path = resolve(ROOT, output.path);
    if (!paths.includes(path)) throw new Error(`no source for ${output.path}`);
    const text = await output.text();
    // Kept as written, a stylesheet would ship with its `@import`s unresolved.
    if (minify && TWIG_OPENER.test(await Bun.file(path).text())) throw new Error(`${path} has a Twig opener; put a space after its {`);
    bundled.set(path, minify ? asciiOnly(breakTwigOpeners(text), styleEscape) : text);
  }
  return bundled;
}

const TEXT_IMPORT = /\bfrom\s+"([^"]+)"\s+with\s*\{\s*type:\s*"text"\s*\}/g;
const TEXT_ASSET = /\.(?:client\.js|css|php|sh|html)$|\/vendor\/addon-fit\.js$/;

/** Every file the shipped code imports `with { type: "text" }`, similar ones side by side so they compress together. */
export async function textAssetPaths(): Promise<string[]> {
  const found = new Set<string>();
  for (const file of new Bun.Glob("{cli,lib,manager,addons}/**/*.ts").scanSync({ cwd: ROOT, absolute: true })) {
    for (const [, specifier] of (await Bun.file(file).text()).matchAll(TEXT_IMPORT)) found.add(resolve(dirname(file), specifier!));
  }
  const kind = (path: string) => path.slice(path.lastIndexOf("."));
  return [...found].sort((a, b) => kind(a).localeCompare(kind(b)) || a.localeCompare(b));
}

/** Each text as the binary holds it: scripts and stylesheets minified, everything else as written. */
export async function embeddedTexts(): Promise<Map<string, string>> {
  const paths = await textAssetPaths();
  const styles = await bundleStyles(paths.filter((path) => path.endsWith(".css")), true);
  const texts = new Map<string, string>();
  for (const path of paths) {
    if (!TEXT_ASSET.test(path)) throw new Error(`${path} is imported as text but TEXT_ASSET does not cover it`);
    const style = styles.get(path);
    const source = style ?? await Bun.file(path).text();
    texts.set(path, path.endsWith(".client.js") ? minifyScript(source) : source);
  }
  return texts;
}

/**
 * Unpacked for the first text a module graph asks for, and let go once that
 * graph has loaded, so the manager keeps the texts and not the pack as well.
 */
const UNPACK_SOURCE = `
import PACK from "embedded:texts.zst";
import { readFileSync } from "node:fs";
let texts;
export function unpack(start, end) {
  if (!texts) {
    texts = Bun.zstdDecompressSync(readFileSync(PACK));
    queueMicrotask(() => { texts = undefined; });
  }
  return texts.toString("utf8", start, end);
}
`;

/** A program that prints each embedded text's SHA-256 by path, to check a compiled pack against `embeddedTexts`. */
export async function textReportSource(): Promise<string> {
  const paths = await textAssetPaths();
  return `import { createHash } from "node:crypto";
${paths.map((path, index) => `import text${index} from ${JSON.stringify(path)} with { type: "text" };`).join("\n")}
const texts = { ${paths.map((path, index) => `${JSON.stringify(path)}: text${index}`).join(", ")} };
console.log(JSON.stringify(Object.fromEntries(Object.entries(texts).map(([path, text]) => [path, createHash("sha256").update(text).digest("hex")]))));`;
}

/** Everything is minified and packed before the build starts: a build inside a build's loader never finishes. */
export async function minifyAssetsPlugin(): Promise<BunPlugin> {
  const modules = new Map<string, string>();
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of await embeddedTexts()) {
    const bytes = Buffer.from(text, "utf8");
    modules.set(path, `import { unpack } from "clp-unpack"; export default unpack(${offset}, ${offset + bytes.byteLength});`);
    chunks.push(bytes);
    offset += bytes.byteLength;
  }
  const pack = compress(Buffer.concat(chunks));
  return {
    name: "minify-assets",
    setup(build) {
      embedFile(build, "texts.zst", pack);
      build.onResolve({ filter: /^clp-unpack$/ }, () => ({ path: "unpack", namespace: "clp-unpack" }));
      build.onLoad({ filter: /.*/, namespace: "clp-unpack" }, () => ({ contents: UNPACK_SOURCE, loader: "js" }));
      build.onLoad({ filter: TEXT_ASSET }, ({ path }) => {
        const contents = modules.get(path);
        if (contents === undefined) throw new Error(`${path} was not packed before the build`);
        return { contents, loader: "js" };
      });
      build.onLoad({ filter: PREGZIPPED_VENDOR_FILTER }, async ({ path }) => {
        if (!PREGZIPPED_VENDOR_PATHS.has(resolve(path))) return undefined;
        return { contents: Bun.gzipSync(await Bun.file(path).bytes(), { level: 12, library: "libdeflate" }), loader: "file" };
      });
    },
  };
}
