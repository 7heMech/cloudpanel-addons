import type { BunPlugin } from "bun";
import { mkdirSync, writeFileSync } from "node:fs";
import { minifyAssetsPlugin } from "./browser-assets";
import { CLOUDPANEL_RANGE, CLOUDPANEL_RANGE_ASSET } from "../lib/cloudpanel-version";
import { CLI_ARTIFACT } from "../lib/paths";

// AOT compiles only for the host platform, so this builds for the host and
// releases build each architecture on its own runner. recon showed avx2 on the
// x64 target CPU, so the standard glibc x64 target applies, not the baseline.
// VERSION, set by the release workflow, is the version the binary reports.

const TARGETS = { x64: "bun-linux-x64", arm64: "bun-linux-arm64" } as const;

export function hostCompileTarget(): (typeof TARGETS)[keyof typeof TARGETS] {
  const target = TARGETS[process.arch as keyof typeof TARGETS];
  if (!target) throw new Error(`unsupported build architecture: ${process.arch}`);
  return target;
}

const NOOP_DEBUG_SOURCE = [
  "function createDebug() {",
  "  const fn = () => {};",
  "  fn.enabled = false;",
  "  fn.extend = () => fn;",
  "  fn.destroy = () => true;",
  "  return fn;",
  "}",
  "createDebug.enable = () => {};",
  'createDebug.disable = () => "";',
  "createDebug.enabled = () => false;",
  "createDebug.formatters = {};",
  "createDebug.names = [];",
  "createDebug.skips = [];",
  "createDebug.selectColor = () => 0;",
  "module.exports = createDebug;",
].join("\n");

/**
 * Replaces the `debug` package pulled in by `tuf-js` with a no-op CJS stub so
 * it does not trigger false `eval (Function)` and `dynamic-import` trim
 * blockers (oven-sh/bun#51168).
 */
export function noopDebugPlugin(): BunPlugin {
  return {
    name: "noop-debug",
    setup(build) {
      build.onResolve({ filter: /^debug$/ }, () => ({ path: "debug", namespace: "noop-debug" }));
      build.onLoad({ filter: /.*/, namespace: "noop-debug" }, () => ({
        contents: NOOP_DEBUG_SOURCE,
        loader: "js",
      }));
    },
  };
}

/**
 * `bun:ffi.dlopen` marks native-code active (oven-sh/bun#51169), so Bun keeps
 * these unused features conservatively unless listed in `remove`.
 */
export const TRIM_OPTIONS: Bun.TrimOptions = {
  locales: ["en"],
  remove: [
    "interpreter", "test", "image", "temporal", "archive",
    "redis", "s3", "http3", "macros", "fs-router",
  ],
};

export async function buildBinary(): Promise<void> {
  const version = process.env.VERSION;
  const define: Record<string, string> = version
    ? { "process.env.CLP_ADDONS_VERSION": JSON.stringify(version) }
    : {};

  mkdirSync("dist", { recursive: true });
  await Bun.build({
    entrypoints: ["cli/index.ts"],
    compile: {
      target: hostCompileTarget(),
      outfile: `dist/${CLI_ARTIFACT}`,
      aot: true,
      functionSource: false,
      autoloadDotenv: false,
      trim: TRIM_OPTIONS,
    },
    define,
    plugins: [await minifyAssetsPlugin(), noopDebugPlugin()],
    throw: true,
  });

  // The CloudPanel versions this release supports, published beside the binary
  // so `clp-addons update` can warn about a release before downloading it.
  writeFileSync(`dist/${CLOUDPANEL_RANGE_ASSET}`, `${JSON.stringify(CLOUDPANEL_RANGE)}\n`);
}

if (import.meta.main) {
  await buildBinary();
}
