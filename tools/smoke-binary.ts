import type { BunPlugin } from "bun";
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CLI_ADDON_NAMES } from "../cli/addon-dispatch";
import { CLI_ARTIFACT } from "../lib/paths";
import { DEV_VERSION } from "../lib/version";
import { minifyAssetsPlugin } from "./browser-assets";
import { hostCompileTarget, noopDebugPlugin, TRIM_OPTIONS } from "./build";

const MAX_BINARY_BYTES = 58 * 1024 * 1024;
const ALLOWED_TRIM_BLOCKER = "bun:ffi.dlopen";
// Features in TRIM_OPTIONS.remove that Bun attributes to repo call sites via
// shared subsystems (e.g. fetch tagging s3, DecompressionStream("deflate-raw")
// tagging brotli, Bun.serve with development: false tagging bun-info per
// oven-sh/bun#51674), even though the removed feature is unused.
const ALLOWED_REMOVED_FALSE_POSITIVES = new Set([
  "s3@cli/release.ts",
  "brotli@addons/wp-tools/plugin-zip.ts",
  "bun-info@manager/server.ts",
]);
const REPO_PREFIXES = ["addons/", "cli/", "lib/", "manager/"];

class SmokeError extends Error {}

function fail(message: string): never {
  throw new SmokeError(message);
}

/**
 * Verifies the compiled module graph has only the expected `bun:ffi.dlopen`
 * trim blocker and that no repo file uses a feature listed in `TRIM_OPTIONS.remove`.
 */
async function checkTrimGate(workDir: string, assetsPlugin: BunPlugin): Promise<void> {
  const version = process.env.VERSION;
  const define: Record<string, string> = version
    ? { "process.env.CLP_ADDONS_VERSION": JSON.stringify(version) }
    : {};
  const result = await Bun.build({
    entrypoints: ["cli/index.ts"],
    compile: {
      target: hostCompileTarget(),
      outfile: join(workDir, "trim-check"),
      aot: true,
      runtime: false,
      functionSource: false,
      autoloadDotenv: false,
      explain: "trim",
    },
    define,
    plugins: [assetsPlugin, noopDebugPlugin()],
    throw: true,
  });

  const messages = result.logs.map((entry) => entry.message);
  const blocked = messages.filter((line) => line.includes("blocked by"));
  const unexpected = blocked.filter((line) => !line.includes(ALLOWED_TRIM_BLOCKER));
  if (blocked.length !== 1 || unexpected.length > 0) {
    fail(
      `unexpected trim blockers (expected 1 '${ALLOWED_TRIM_BLOCKER}', got ${blocked.length}):\n` +
      blocked.map((line) => `  - ${line}`).join("\n"),
    );
  }

  const removed = new Set<string>(TRIM_OPTIONS.remove ?? []);
  const usedRemoved: string[] = [];
  for (const line of messages) {
    const match = /\(([a-z0-9-]+)\): used .+ at ([^:\s]+):\d+:\d+/.exec(line);
    if (!match) continue;
    const [, feature, file] = match;
    if (!feature || !file || !removed.has(feature)) continue;
    const isRepo = REPO_PREFIXES.some((prefix) => file.startsWith(prefix));
    if (!isRepo && feature !== "intl") continue;
    if (!ALLOWED_REMOVED_FALSE_POSITIVES.has(`${feature}@${file}`)) {
      usedRemoved.push(`${feature} at ${file} (${line})`);
    }
  }
  if (usedRemoved.length > 0) {
    fail(`compiled graph uses feature(s) stripped by TRIM_OPTIONS.remove:\n${usedRemoved.map((line) => `  - ${line}`).join("\n")}`);
  }
  console.log(`[smoke:binary] trim gate ok (1 allowed blocker: ${ALLOWED_TRIM_BLOCKER}, 0 removed-feature uses)`);
}

const SERVER_INTL_CALL_RE = /\b(?:Intl\s*\.|localeCompare\s*\(|toLocale(?:String|DateString|TimeString|LowerCase|UpperCase)\s*\()/g;

/** Replaces embedded browser assets so only server-executed JS is scanned for removed Intl APIs. */
function stubBrowserAssetsPlugin(): BunPlugin {
  return {
    name: "stub-browser-assets",
    setup(build) {
      build.onLoad({ filter: /(?:\.client\.js|\.css|\/vendor\/.*|\/ace-mode-html\.js)$/ }, () => ({
        contents: "",
        loader: "text",
      }));
    },
  };
}

/**
 * Verifies neither repo server code nor bundled dependencies reference `Intl.*`,
 * `localeCompare`, or `toLocale*`, which abort or throw when `intl` is trimmed
 * even when Bun's trim explain omits a source location.
 */
async function checkNoServerIntl(): Promise<void> {
  const version = process.env.VERSION;
  const define: Record<string, string> = version
    ? { "process.env.CLP_ADDONS_VERSION": JSON.stringify(version) }
    : {};
  const result = await Bun.build({
    entrypoints: ["cli/index.ts"],
    target: "bun",
    minify: { whitespace: true, identifiers: false, syntax: false },
    define,
    plugins: [stubBrowserAssetsPlugin(), noopDebugPlugin()],
    throw: true,
  });
  const entry = result.outputs.find((output) => output.kind === "entry-point") ?? result.outputs[0]!;
  const code = await entry.text();
  const hits: string[] = [];
  for (const match of code.matchAll(SERVER_INTL_CALL_RE)) {
    const start = Math.max(0, match.index! - 40);
    const end = Math.min(code.length, match.index! + 60);
    hits.push(`${match[0].trim()} -> ${code.slice(start, end).replace(/\s+/g, " ")}`);
    if (hits.length >= 10) break;
  }
  if (hits.length > 0) {
    fail(`server bundle references Intl/locale APIs stripped by trim.remove=["intl"]:\n${hits.map((h) => `  - ${h}`).join("\n")}`);
  }
  console.log("[smoke:binary] server bundle intl scan ok (0 Intl/localeCompare/toLocale* calls)");
}

function checkBinarySize(binaryPath: string): void {
  try {
    accessSync(binaryPath, constants.X_OK);
  } catch {
    fail(`compiled binary is missing or not executable: ${binaryPath}`);
  }
  const { size } = statSync(binaryPath);
  const mib = (size / (1024 * 1024)).toFixed(2);
  if (size > MAX_BINARY_BYTES) {
    fail(`binary size ${mib} MiB (${size} bytes) exceeds budget of ${(MAX_BINARY_BYTES / (1024 * 1024)).toFixed(0)} MiB`);
  }
  console.log(`[smoke:binary] binary size ok: ${mib} MiB (${size.toLocaleString("en-US")} bytes)`);
}

interface RunOptions {
  cwd: string;
  env: Record<string, string>;
}

function runBinary(binaryPath: string, args: string[], options: RunOptions) {
  const proc = Bun.spawnSync([binaryPath, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function assertRun(
  label: string,
  result: { exitCode: number | null; stdout: string; stderr: string },
  expectedCode: number,
  check?: (stdout: string, stderr: string) => string | null,
): void {
  if (result.exitCode !== expectedCode) {
    fail(
      `${label}: expected exit code ${expectedCode}, got ${result.exitCode}\n` +
      `stdout: ${result.stdout}\nstderr: ${result.stderr}`,
    );
  }
  const problem = check?.(result.stdout, result.stderr);
  if (problem) {
    fail(`${label}: ${problem}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  }
}

/**
 * Compiles and runs a small probe with the exact `TRIM_OPTIONS` to verify
 * lazy-only runtime paths (`bun:ffi` `flock`/`getsockopt`, timezone resolution
 * without ICU/Intl, and disabled `.env` autoload) work under non-English
 * locales in the trimmed AOT runtime.
 */
async function checkTrimmedRuntimeProbe(workDir: string, env: Record<string, string>, assetsPlugin: BunPlugin): Promise<void> {
  const probeSrc = join(workDir, "probe.ts");
  const probeBin = join(workDir, "probe");
  const lockFile = join(workDir, "probe.lock");
  const comparePath = resolve("lib/compare.ts");
  const timezonePath = resolve("lib/timezone.ts");
  const appHttpPath = resolve("lib/app-http.ts");
  const aceModePath = resolve("addons/maintenance/app/ace-mode-html.js");
  writeFileSync(
    probeSrc,
    `import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";
import { compareAscii, compareNatural } from ${JSON.stringify(comparePath)};
import { systemTimezone } from ${JSON.stringify(timezonePath)};
import { staticAssetResponse } from ${JSON.stringify(appHttpPath)};
import ACE_MODE_HTML_PATH from ${JSON.stringify(aceModePath)} with { type: "file" };

if (process.env.CLP_ADDONS_SMOKE_POISON !== undefined) {
  throw new Error("dotenv poisoned process.env");
}
const libc = dlopen("libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.pointer, FFIType.pointer], returns: FFIType.i32 },
});
if (typeof libc.symbols.getsockopt !== "function") throw new Error("getsockopt symbol missing");
const fd = openSync(${JSON.stringify(lockFile)}, "w");
try {
  if (libc.symbols.flock(fd, 2 | 4) !== 0) throw new Error("flock LOCK_EX failed");
  if (libc.symbols.flock(fd, 8) !== 0) throw new Error("flock LOCK_UN failed");
} finally {
  closeSync(fd);
}
const tz = systemTimezone();
if (tz !== "Europe/Berlin") throw new Error("unexpected timezone: " + tz);
if (compareAscii("b", "a") <= 0) throw new Error("compareAscii failed");
if (compareNatural("PHP 8.2", "PHP 8.10") >= 0) throw new Error("compareNatural failed");

const rawAsset = await Bun.file(ACE_MODE_HTML_PATH).bytes();
if (rawAsset.byteLength < 2 || rawAsset[0] !== 0x1f || rawAsset[1] !== 0x8b) {
  throw new Error("embedded vendor asset is not gzipped");
}
const gzRes = await staticAssetResponse(
  new Request("https://panel.test/ace/mode-html.js", { headers: { "Accept-Encoding": "gzip, br" } }),
  ACE_MODE_HTML_PATH,
  "text/javascript; charset=utf-8",
);
if (gzRes.headers.get("Content-Encoding") !== "gzip" || gzRes.headers.get("Vary") !== "Accept-Encoding") {
  throw new Error("gzip asset response missing expected headers");
}
const gzBytes = new Uint8Array(await gzRes.arrayBuffer());
const gunzipped = new TextDecoder().decode(Bun.gunzipSync(gzBytes));
if (!gunzipped.includes('ace.define("ace/mode/html"')) throw new Error("gunzipped asset content invalid");
const plainRes = await staticAssetResponse(
  new Request("https://panel.test/ace/mode-html.js"),
  ACE_MODE_HTML_PATH,
  "text/javascript; charset=utf-8",
);
if (plainRes.headers.get("Content-Encoding") !== null || await plainRes.text() !== gunzipped) {
  throw new Error("plain asset fallback response invalid");
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  development: false,
  fetch: () => new Response("SERVE_OK"),
});
try {
  for (const target of [server.url, new URL("/bun:info", server.url)]) {
    const res = await fetch(target);
    const body = await res.text();
    if (res.status !== 200 || body !== "SERVE_OK") {
      throw new Error("unexpected serve response for " + target + ": " + res.status + " " + body);
    }
  }
} finally {
  server.stop(true);
}
console.log("PROBE_OK");
`,
  );

  await Bun.build({
    entrypoints: [probeSrc],
    compile: {
      target: hostCompileTarget(),
      outfile: probeBin,
      aot: true,
      functionSource: false,
      autoloadDotenv: false,
      trim: TRIM_OPTIONS,
    },
    plugins: [assetsPlugin],
    throw: true,
  });

  for (const locale of ["de_DE.UTF-8", "tr_TR.UTF-8"]) {
    assertRun(`trimmed runtime probe (${locale})`, runBinary(probeBin, [], { cwd: workDir, env: { ...env, LANG: locale, LC_ALL: locale } }), 0, (stdout) => {
      return stdout.trim() === "PROBE_OK" ? null : `expected PROBE_OK, got '${stdout.trim()}'`;
    });
  }
  console.log("[smoke:binary] trimmed runtime probe ok (bun:ffi, intl-free timezone/sort, dotenv isolated, Bun.serve without bun-info, pre-gzipped asset)");
}

async function main(): Promise<void> {
  const binaryPath = resolve("dist", CLI_ARTIFACT);
  const expectedVersion = process.env.VERSION || DEV_VERSION;
  const workDir = mkdtempSync(join(tmpdir(), "clp-addons-smoke-"));

  try {
    const assetsPlugin = await minifyAssetsPlugin();
    await checkTrimGate(workDir, assetsPlugin);
    await checkNoServerIntl();
    checkBinarySize(binaryPath);

    // Hostile working directory: disabled dotenv/bunfig autoload must ignore
    // both files. CLP_ADDONS_NGINX_VHOST is read by `overview` even in release
    // builds where VERSION is stamped via define; CLP_ADDONS_VERSION catches
    // dev builds; CLP_ADDONS_SMOKE_POISON is checked by the trimmed probe.
    const poisonVhost = join(workDir, "poison.conf");
    writeFileSync(poisonVhost, "server { listen 8443 ssl; server_name dotenv-poison.example; }\n");
    writeFileSync(
      join(workDir, ".env"),
      `CLP_ADDONS_VERSION=dotenv-poison\nCLP_ADDONS_NGINX_VHOST=${poisonVhost}\nCLP_ADDONS_SMOKE_POISON=1\n`,
    );
    writeFileSync(
      join(workDir, "bunfig.toml"),
      'preload = ["./does-not-exist.ts"]\n',
    );

    const baseEnv = {
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: "de_DE.UTF-8",
      LC_ALL: "de_DE.UTF-8",
      TZ: "Europe/Berlin",
    };

    assertRun("--version", runBinary(binaryPath, ["--version"], { cwd: workDir, env: baseEnv }), 0, (stdout) => {
      return stdout.trim() === expectedVersion
        ? null
        : `expected version '${expectedVersion}', got '${stdout.trim()}'`;
    });

    assertRun("help", runBinary(binaryPath, ["help"], { cwd: workDir, env: baseEnv }), 0, (stdout) => {
      if (!stdout.includes(`clp-addons ${expectedVersion}`)) return `missing version header '${expectedVersion}'`;
      for (const name of CLI_ADDON_NAMES) {
        if (!stdout.includes(name)) return `missing addon '${name}' in help output`;
      }
      return null;
    });

    assertRun("overview", runBinary(binaryPath, ["overview"], { cwd: workDir, env: baseEnv }), 0, (stdout) => {
      if (!stdout.includes("CloudPanel Addons v") || !stdout.includes("Dashboard:")) {
        return "missing expected overview lines";
      }
      if (stdout.includes("dotenv-poison.example")) {
        return "hostile .env leaked CLP_ADDONS_NGINX_VHOST into overview";
      }
      return null;
    });

    assertRun("lock", runBinary(binaryPath, ["lock"], { cwd: workDir, env: baseEnv }), 0, (stdout) => {
      return stdout.includes("Lockable:") ? null : "missing 'Lockable:' in lock output";
    });

    assertRun("share-usage status", runBinary(binaryPath, ["share-usage", "status"], { cwd: workDir, env: baseEnv }), 0, (stdout) => {
      return stdout.includes("Usage sharing:") ? null : "missing 'Usage sharing:' output";
    });

    assertRun("unknown command", runBinary(binaryPath, ["definitely-not-a-command"], { cwd: workDir, env: baseEnv }), 2, (_stdout, stderr) => {
      return stderr.includes("unknown command") ? null : "missing 'unknown command' on stderr";
    });

    assertRun(
      "BUN_BE_BUN=1 -e 1",
      runBinary(binaryPath, ["-e", "console.log(12345)"], { cwd: workDir, env: { ...baseEnv, BUN_BE_BUN: "1" } }),
      70,
      (stdout) => stdout.includes("12345") ? "BUN_BE_BUN executed JavaScript" : null,
    );

    await checkTrimmedRuntimeProbe(workDir, baseEnv, assetsPlugin);

    console.log("[smoke:binary] runtime smoke checks ok (hostile .env/bunfig, de_DE locale, BUN_BE_BUN stripped)");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof SmokeError) {
    console.error(`[smoke:binary] FAIL: ${error.message}`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
