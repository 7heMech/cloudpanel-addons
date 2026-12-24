import type { BunPlugin } from "bun";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { minifyAssetsPlugin } from "./browser-assets";
import { noopDebugPlugin, packedTriePlugin, sigstorePlugin } from "./dependency-plugins";
import { CLOUDPANEL_RANGE, CLOUDPANEL_RANGE_ASSET } from "../lib/cloudpanel-version";
import { CLI_ARTIFACT, cliArtifactForArch, packedName } from "../lib/paths";

// AOT compiles only for the host platform, so release builds target the host
// and releases build each architecture on its own runner. recon showed avx2 on
// the x64 target CPU, so the standard glibc x64 target applies, not the
// baseline. Dev builds (--dev) disable AOT and trim so contributors can iterate
// quickly and cross-compile Linux x64/arm64 binaries from any workstation.
// VERSION, set by the release workflow, is the version the binary reports.

const TARGETS = { x64: "bun-linux-x64", arm64: "bun-linux-arm64" } as const;

export type BuildArch = keyof typeof TARGETS;

export interface BuildOptions {
  /** Fast non-AOT, untrimmed build written to `dist/dev/` for VM iteration. */
  dev?: boolean;
  /** Target Linux architecture (`x64` or `arm64`). Defaults to the host architecture. */
  arch?: BuildArch;
}

export interface BuildResult {
  outfile: string;
  artifact: string;
  arch: BuildArch;
}

export function isBuildArch(value: string): value is BuildArch {
  return Object.hasOwn(TARGETS, value);
}

export function compileTargetForArch(arch: BuildArch): (typeof TARGETS)[BuildArch] {
  return TARGETS[arch];
}

export function hostCompileTarget(): (typeof TARGETS)[BuildArch] {
  if (!isBuildArch(process.arch)) throw new Error(`unsupported build architecture: ${process.arch}`);
  return TARGETS[process.arch];
}

export function parseBuildArgs(argv: string[]): BuildOptions {
  let dev = false;
  let arch: BuildArch | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dev") {
      dev = true;
      continue;
    }
    if (arg.startsWith("--arch=")) {
      const value = arg.slice("--arch=".length);
      if (!isBuildArch(value)) throw new Error(`unsupported --arch '${value}': expected x64 or arm64`);
      arch = value;
      continue;
    }
    if (arg === "--arch") {
      const value = argv[++i] ?? "";
      if (!isBuildArch(value)) throw new Error(`unsupported --arch '${value}': expected x64 or arm64`);
      arch = value;
      continue;
    }
    throw new Error(`unknown build option '${arg}'`);
  }

  return { dev, ...(arch ? { arch } : {}) };
}

/**
 * `bun:ffi.dlopen` marks native-code active (oven-sh/bun#51169), so Bun keeps
 * these unused features conservatively unless listed in `remove`. `Bun.serve`
 * runs with `development: false`, so the dev-only `/bun:info` route is unused
 * (oven-sh/bun#51674).
 */
export const TRIM_OPTIONS: Bun.TrimOptions = {
  remove: [
    "intl", "interpreter", "test", "image", "temporal", "archive",
    "redis", "s3", "http3", "macros", "fs-router", "bun-info",
    "brotli", "web-crypto", "url-pattern", "hash", "profiler",
    "semver", "glob", "cookie", "crypto-hasher", "native-addons",
    "shadow-realm", "execve", "process-report", "ipc", "serialize",
    "source-maps", "dns",
  ],
};

/** What every build of the binary does to its sources and dependencies. */
export async function buildPlugins(): Promise<BunPlugin[]> {
  return Promise.all([minifyAssetsPlugin(), noopDebugPlugin(), packedTriePlugin(), sigstorePlugin()]);
}

/** Outside `dist/`, whose every file is checksummed as part of the release. */
export const SOURCE_MAP_DIR = "dist-maps";

/** Bun writes the map beside the executable, with a `.map.js` only Sentry reads. */
function moveSourceMap(outfile: string, artifact: string): void {
  mkdirSync(SOURCE_MAP_DIR, { recursive: true });
  renameSync(`${outfile}.map`, `${SOURCE_MAP_DIR}/${artifact}.map`);
  rmSync(`${outfile}.map.js`, { force: true });
}

export async function buildBinary(options: BuildOptions = {}): Promise<BuildResult> {
  const version = process.env.VERSION;
  const define: Record<string, string> = version
    ? { "process.env.CLP_ADDONS_VERSION": JSON.stringify(version) }
    : {};

  if (options.dev) {
    const arch: BuildArch = options.arch ?? (isBuildArch(process.arch)
      ? process.arch
      : (() => { throw new Error(`unsupported build architecture: ${process.arch}; pass --arch=x64 or --arch=arm64`); })());
    const artifact = cliArtifactForArch(arch);
    const outfile = `dist/dev/${artifact}`;
    mkdirSync("dist/dev", { recursive: true });
    await Bun.build({
      entrypoints: ["cli/index.ts"],
      compile: {
        target: compileTargetForArch(arch),
        outfile,
        aot: false,
        autoloadDotenv: false,
      },
      define,
      plugins: await buildPlugins(),
      throw: true,
    });
    return { outfile, artifact, arch };
  }

  if (process.platform !== "linux") {
    throw new Error(`AOT builds require a Linux host (this host is ${process.platform}/${process.arch}); use --dev for cross-OS builds`);
  }
  const target = hostCompileTarget();
  const arch = process.arch as BuildArch;
  if (options.arch && options.arch !== arch) {
    throw new Error(`AOT build for ${options.arch} requires a Linux ${options.arch} host (this host is linux/${arch}); use --dev for cross-arch builds`);
  }

  const outfile = `dist/${CLI_ARTIFACT}`;
  mkdirSync("dist", { recursive: true });
  await Bun.build({
    entrypoints: ["cli/index.ts"],
    sourcemap: "external",
    minify: { identifiers: true },
    compile: {
      target,
      outfile,
      aot: true,
      functionSource: false,
      autoloadDotenv: false,
      trim: TRIM_OPTIONS,
    },
    define,
    plugins: await buildPlugins(),
    throw: true,
  });
  moveSourceMap(outfile, CLI_ARTIFACT);

  // What install.sh and `clp-addons update` download.
  writeFileSync(packedName(outfile), Bun.gzipSync(await Bun.file(outfile).bytes(), { level: 12, library: "libdeflate" }));

  // The CloudPanel versions this release supports, published beside the binary
  // so `clp-addons update` can warn about a release before downloading it.
  writeFileSync(`dist/${CLOUDPANEL_RANGE_ASSET}`, `${JSON.stringify(CLOUDPANEL_RANGE)}\n`);
  return { outfile, artifact: CLI_ARTIFACT, arch };
}

if (import.meta.main) {
  await buildBinary(parseBuildArgs(process.argv.slice(2)));
}
