import type { BunPlugin } from "bun";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { minifyAssetsPlugin } from "./browser-assets";
import { CLOUDPANEL_RANGE, CLOUDPANEL_RANGE_ASSET } from "../lib/cloudpanel-version";
import { CLI_ARTIFACT } from "../lib/paths";

// This builds for the host, and releases build each architecture on its own
// runner. recon showed avx2 on the x64 target CPU, so the standard glibc x64
// target applies, not the baseline.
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
 * its optional `require("supports-color")` and formatting helpers do not
 * trigger `eval (Function)` and `dynamic-import` trim blockers.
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

export const TRIM_OPTIONS: Bun.TrimOptions = {
  locales: ["en"],
  remove: [
    "interpreter", "test", "image", "brotli", "temporal", "redis", "s3", "archive",
    "fs-router", "hash", "process-report", "source-maps", "url-pattern", "profiler",
    "http3", "macros", "shadow-realm", "bun-info", "native-addons", "udp", "ipc",
    "execve", "serialize",
  ],
};

const PGO_COMMANDS: readonly (readonly string[])[] = [
  ["--version"],
  ["help"],
  ["lock"],
];

const CLEAN_PGO_ENV = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
};

function recordAotOrderFiles(recorderBin: string, workDir: string): string[] {
  const orderFiles: string[] = [];
  for (let i = 0; i < PGO_COMMANDS.length; i++) {
    const args = PGO_COMMANDS[i]!;
    const orderFile = join(workDir, `order-${i}.order`);
    const result = Bun.spawnSync([recorderBin, ...args], {
      cwd: workDir,
      env: { ...CLEAN_PGO_ENV, BUN_AOT_ORDER_OUT: orderFile },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `PGO recording run '${args.join(" ")}' exited with code ${result.exitCode}\n` +
        `stdout: ${result.stdout.toString()}\nstderr: ${result.stderr.toString()}`,
      );
    }
    if (!existsSync(orderFile) || statSync(orderFile).size === 0) {
      throw new Error(`PGO recording run '${args.join(" ")}' did not write a non-empty order file at ${orderFile}`);
    }
    orderFiles.push(orderFile);
  }
  return orderFiles;
}

export async function buildBinary(): Promise<void> {
  const version = process.env.VERSION;
  const target = hostCompileTarget();
  const define: Record<string, string> = version ? { "process.env.CLP_ADDONS_VERSION": JSON.stringify(version) } : {};
  const assetsPlugin = await minifyAssetsPlugin();
  const debugPlugin = noopDebugPlugin();
  const pgoDir = mkdtempSync(join(tmpdir(), "clp-addons-pgo-"));

  try {
    // Pass 1: build a temporary AOT recording binary and capture startup order
    // files on representative one-shot commands.
    const recorderBin = join(pgoDir, CLI_ARTIFACT);
    await Bun.build({
      entrypoints: ["cli/index.ts"],
      compile: {
        target,
        outfile: recorderBin,
        aot: true,
        aotRecordOrder: true,
        functionSource: false,
        disallowCodeGenerationFromStrings: "strict",
        autoloadDotenv: false,
        autoloadBunfig: false,
      },
      minify: true,
      format: "esm",
      define,
      plugins: [assetsPlugin, debugPlugin],
      throw: true,
    });

    const orderFiles = recordAotOrderFiles(recorderBin, pgoDir);

    // Pass 2: build the trimmed, hardened, PGO-ordered release binary.
    mkdirSync("dist", { recursive: true });
    await Bun.build({
      entrypoints: ["cli/index.ts"],
      compile: {
        target,
        outfile: `dist/${CLI_ARTIFACT}`,
        aot: true,
        aotOrder: orderFiles,
        functionSource: false,
        disallowCodeGenerationFromStrings: "strict",
        autoloadDotenv: false,
        autoloadBunfig: false,
        trim: TRIM_OPTIONS,
      },
      minify: true,
      format: "esm",
      define,
      plugins: [assetsPlugin, debugPlugin],
      throw: true,
    });
  } finally {
    rmSync(pgoDir, { recursive: true, force: true });
  }

  // The CloudPanel versions this release supports, published beside the binary
  // so `clp-addons update` can warn about a release before downloading it.
  mkdirSync("dist", { recursive: true });
  writeFileSync(`dist/${CLOUDPANEL_RANGE_ASSET}`, `${JSON.stringify(CLOUDPANEL_RANGE)}\n`);
}

if (import.meta.main) {
  await buildBinary();
}
