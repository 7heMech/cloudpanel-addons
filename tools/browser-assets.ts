import type { BunPlugin } from "bun";
import { resolve } from "node:path";

// The browser scripts and stylesheets the code imports as text. A stylesheet's
// `@import`s are inlined everywhere; the binary's build also minifies both.
// Script names are kept: page markup and other scripts call the scripts'
// top-level functions by name.

export const ROOT = resolve(import.meta.dir, "..");
const transpiler = new Bun.Transpiler({ loader: "js", minifyWhitespace: true });

/** Large vendored browser scripts embedded via `with { type: "file" }` and pre-gzipped at level 9. */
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

/** Stylesheets are bundled before the build starts: a build inside a build's loader never finishes. */
export async function minifyAssetsPlugin(): Promise<BunPlugin> {
  const styles = await bundleStyles(stylesheetPaths(), true);
  return {
    name: "minify-assets",
    setup(build) {
      build.onLoad({ filter: /\.client\.js$/ }, async ({ path }) => ({ contents: minifyScript(await Bun.file(path).text()), loader: "text" }));
      build.onLoad({ filter: PREGZIPPED_VENDOR_FILTER }, async ({ path }) => {
        if (!PREGZIPPED_VENDOR_PATHS.has(resolve(path))) return undefined;
        const gz = Bun.gzipSync(await Bun.file(path).bytes(), { level: 9 });
        return { contents: gz, loader: "file" };
      });
      build.onLoad({ filter: /\.css$/ }, ({ path }) => {
        const contents = styles.get(path);
        if (contents === undefined) throw new Error(`${path} was not bundled before the build`);
        return { contents, loader: "text" };
      });
    },
  };
}
