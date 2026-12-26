import type { BunPlugin } from "bun";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CLI_ADDON_NAMES } from "../cli/addon-dispatch";
import { CLI_ARTIFACT, packedName } from "../lib/paths";
import { DEV_VERSION } from "../lib/version";
import { embeddedTexts, ROOT, textReportSource } from "./browser-assets";
import { buildPlugins, hostCompileTarget, SOURCE_MAP_DIR, TRIM_OPTIONS } from "./build";
import { noopDebugPlugin, packedTriePlugin, sigstorePlugin } from "./dependency-plugins";
import { dependencyReport } from "./dependency-probe";

const ALLOWED_TRIM_BLOCKER = "bun:ffi.dlopen";
// Features in TRIM_OPTIONS.remove that Bun attributes to repo call sites via
// shared subsystems (e.g. fetch tagging s3, DecompressionStream("deflate-raw")
// tagging brotli, Bun.serve with development: false tagging bun-info per
// oven-sh/bun#51674, a `Bun.spawn` whose options are not literal tagging
// serialize, a value named `report` tagging process-report), even though the
// removed feature is unused.
const ALLOWED_REMOVED_FALSE_POSITIVES = new Set([
  "s3@cli/provision.ts",
  "s3@cli/release.ts",
  "brotli@addons/wp-tools/plugin-zip.ts",
  "bun-info@manager/server.ts",
  "process-report@lib/cloudflare/store.ts",
  "serialize@cli/auth-action.ts",
]);
/**
 * Runtime modules and packages the source and tools/dependency-plugins.ts keep
 * out of the binary. Any one use of `process.stdout`, `node:fs/promises` or a
 * whole `fs` module object brings the first group back, about 1 MiB.
 */
const ABSENT_MODULES = [
  "node:tty", "node:readline", "node:readline/promises", "internal:readline/interface", "internal:fs/glob", "internal:fs/streams",
  "node:fs/promises", "node:stream", "node:child_process", "node:dns/promises",
];
const ABSENT_PACKAGES = ["minimatch", "debug"];
const REPO_PREFIXES = ["addons/", "cli/", "lib/", "manager/"];

class SmokeError extends Error {}

function fail(message: string): never {
  throw new SmokeError(message);
}

/**
 * Verifies the compiled module graph has only the expected `bun:ffi.dlopen`
 * trim blocker and that no repo file uses a feature listed in `TRIM_OPTIONS.remove`.
 */
async function checkTrimGate(workDir: string, plugins: BunPlugin[]): Promise<void> {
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
    plugins,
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
    plugins: [stubBrowserAssetsPlugin(), noopDebugPlugin(), await packedTriePlugin(), await sigstorePlugin()],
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

/** The source map lists every module compiled into the binary, the runtime's own included. */
function checkCompiledModules(): void {
  const path = resolve(SOURCE_MAP_DIR, `${CLI_ARTIFACT}.map`);
  if (!existsSync(path)) fail(`no source map at ${path}; run 'bun run build' first`);
  const { sources } = JSON.parse(readFileSync(path, "utf8")) as { sources: string[] };
  if (!sources.includes("node:fs") || !sources.includes("cli/index.ts")) fail(`${path} no longer names the runtime's modules, so what the binary leaves out cannot be checked`);
  const present = sources.filter((source) => ABSENT_MODULES.includes(source) || ABSENT_PACKAGES.some((name) => source.includes(`node_modules/${name}/`)));
  if (present.length > 0) {
    fail(`the binary compiles in modules it should not need:\n${present.map((source) => `  - ${source}`).join("\n")}`);
  }
  console.log(`[smoke:binary] compiled modules ok (${sources.length} sources, none of ${ABSENT_MODULES.length + ABSENT_PACKAGES.length} unwanted ones)`);
}

/** `tools/sizes.ts` holds the sizes to their limits. */
function checkBinary(binaryPath: string): void {
  try {
    accessSync(binaryPath, constants.X_OK);
  } catch {
    fail(`compiled binary is missing or not executable: ${binaryPath}`);
  }
  const packed = packedName(binaryPath);
  if (!existsSync(packed) || !readFileSync(binaryPath).equals(Bun.gunzipSync(readFileSync(packed)))) fail(`${packed} does not hold the binary beside it`);
  console.log("[smoke:binary] binary and its gzipped copy ok");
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

/** Compiles a program the way `buildBinary` compiles the CLI. */
async function compileProbe(entrypoint: string, outfile: string, plugins: BunPlugin[]): Promise<void> {
  await Bun.build({
    entrypoints: [entrypoint],
    minify: { identifiers: true },
    compile: {
      target: hostCompileTarget(),
      outfile,
      aot: true,
      functionSource: false,
      autoloadDotenv: false,
      trim: TRIM_OPTIONS,
    },
    plugins,
    throw: true,
  });
}

/** Every embedded text, and every changed npm package, answers in a trimmed binary as it does from source. */
async function checkPackedProbes(workDir: string, env: Record<string, string>, plugins: BunPlugin[]): Promise<void> {
  const textSource = join(workDir, "texts.ts");
  writeFileSync(textSource, await textReportSource());
  const [textBin, dependencyBin] = [join(workDir, "texts"), join(workDir, "dependencies")];
  await Promise.all([compileProbe(textSource, textBin, plugins), compileProbe(resolve(ROOT, "tools/dependency-probe.ts"), dependencyBin, plugins)]);

  const texts = Object.fromEntries([...await embeddedTexts()].map(([path, text]) => [path, createHash("sha256").update(text).digest("hex")]));
  assertRun("embedded texts", runBinary(textBin, [], { cwd: workDir, env }), 0, (stdout) => {
    const packed = JSON.parse(stdout) as Record<string, string>;
    const wrong = Object.keys(texts).filter((path) => packed[path] !== texts[path]);
    return wrong.length || Object.keys(packed).length !== Object.keys(texts).length ? `differ from their sources: ${wrong.join(", ")}` : null;
  });
  const published = await dependencyReport(ROOT) as Record<string, unknown>;
  assertRun("dependencies", runBinary(dependencyBin, [ROOT], { cwd: workDir, env }), 0, (stdout) => {
    const compiled = JSON.parse(stdout) as Record<string, unknown>;
    const wrong = Object.keys({ ...published, ...compiled }).filter((part) => !Bun.deepEquals(compiled[part], JSON.parse(JSON.stringify(published[part])), true));
    return wrong.length ? `differ from the published packages in: ${wrong.join(", ")}` : null;
  });
  console.log(`[smoke:binary] packed content ok (${Object.keys(texts).length} texts, public suffix lookups, TUF and Sigstore verification)`);
}

/**
 * Compiles and runs a small probe with the exact `TRIM_OPTIONS` to verify
 * lazy-only runtime paths (`bun:ffi` `flock`/`getsockopt`, timezone resolution
 * without ICU/Intl, and disabled `.env` autoload) work under non-English
 * locales in the trimmed AOT runtime.
 */
async function checkTrimmedRuntimeProbe(workDir: string, env: Record<string, string>, plugins: BunPlugin[]): Promise<void> {
  const probeSrc = join(workDir, "probe.ts");
  const probeBin = join(workDir, "probe");
  const lockFile = join(workDir, "probe.lock");
  const comparePath = resolve("lib/compare.ts");
  const timezonePath = resolve("lib/timezone.ts");
  const appHttpPath = resolve("lib/app-http.ts");
  const aceModePath = resolve("addons/maintenance/app/ace-mode-html.js");
  const resolvePath = resolve("addons/firewall/resolve.ts");
  const stdioPath = resolve("lib/stdio.ts");
  writeFileSync(
    probeSrc,
    `import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";
import { connect } from "node:net";
import { compareAscii, compareNatural } from ${JSON.stringify(comparePath)};
import { systemTimezone } from ${JSON.stringify(timezonePath)};
import { staticAssetResponse } from ${JSON.stringify(appHttpPath)};
import { resolveAddresses } from ${JSON.stringify(resolvePath)};
import { stdio } from ${JSON.stringify(stdioPath)};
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
  // By name as well: the binary has no c-ares, and fetch must not need it.
  for (const target of [server.url, new URL("/bun:info", server.url), new URL("http://localhost:" + server.port)]) {
    const res = await fetch(target);
    const body = await res.text();
    if (res.status !== 200 || body !== "SERVE_OK") {
      throw new Error("unexpected serve response for " + target + ": " + res.status + " " + body);
    }
  }
  const greeting = Promise.withResolvers();
  const socket = connect(server.port!, "127.0.0.1", () => socket.write("GET / HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n"));
  socket.once("data", greeting.resolve).once("error", greeting.reject);
  if (!String(await greeting.promise).startsWith("HTTP/1.1 200")) throw new Error("node:net connect failed");
  socket.destroy();
} finally {
  server.stop(true);
}

// AAAA is answered over UDP. A is too long for it, so it is asked for again over TCP on the same port.
const asked: string[] = [];
const answer = (query: Buffer, flags: number, record = "") => {
  const reply = Buffer.concat([query, Buffer.from(record, "hex")]);
  reply.writeUInt16BE(flags, 2);
  reply.writeUInt16BE(record ? 1 : 0, 6);
  return reply;
};
const udpServer = () => Bun.udpSocket({
  hostname: "127.0.0.1",
  socket: {
    data(socket, query, port, address) {
      const isA = query[query.length - 3] === 1;
      asked.push(isA ? "udp A" : "udp AAAA");
      socket.send(isA ? answer(query, 0x8380) : answer(query, 0x8180, "c00c001c00010000000500102001" + "0db8".padEnd(28, "0")), port, address);
    },
  },
});
const tcpServer = (port: number) => Bun.listen({
  hostname: "127.0.0.1",
  port,
  socket: {
    data(socket, framed) {
      asked.push("tcp");
      const reply = answer(Buffer.from(framed.subarray(2)), 0x8180, "c00c00010001000000050004cb007107");
      socket.write(Buffer.concat([Buffer.from([reply.length >> 8, reply.length & 0xff]), reply]));
    },
  },
});
// The port UDP was given may be taken over TCP by another process.
const bothServers = async () => {
  for (let tries = 1; ; tries++) {
    const udp = await udpServer();
    try { return [udp, tcpServer(udp.port)] as const; } catch (error) { udp.close(); if (tries === 10) throw error; }
  }
};
const [dns, dnsTcp] = await bothServers();
const addresses = await resolveAddresses("www.example.test", { servers: ["127.0.0.1"], port: dns.port });
dns.close();
dnsTcp.stop(true);
if (addresses.join() !== "203.0.113.7,2001:db8::") throw new Error("unexpected DNS answer: " + addresses);
if (asked.sort().join() !== "tcp,udp A,udp AAAA") throw new Error("unexpected DNS queries: " + asked);

const original = { list: [{ deep: "é" }], at: new Date(0), map: new Map([["a", new Uint8Array([1, 2])]]) };
const copy = structuredClone(original);
if (copy === original || copy.at.getTime() !== 0 || copy.map.get("a")?.[1] !== 2 || copy.list[0]?.deep !== "é") throw new Error("structuredClone failed");
if (Bun.spawnSync(["sh", "-c", "exit 3"]).exitCode !== 3) throw new Error("Bun.spawnSync failed");
if (stdio.isTerminal(1) || stdio.columns(1) !== null) throw new Error("a pipe passed for a terminal");
stdio.out("PROBE_OK " + "x".repeat(200_000) + "\\n");
process.exit(0);
`,
  );

  await compileProbe(probeSrc, probeBin, plugins);

  for (const locale of ["de_DE.UTF-8", "tr_TR.UTF-8"]) {
    assertRun(`trimmed runtime probe (${locale})`, runBinary(probeBin, [], { cwd: workDir, env: { ...env, LANG: locale, LC_ALL: locale } }), 0, (stdout) => {
      return stdout === `PROBE_OK ${"x".repeat(200_000)}\n` ? null : `expected PROBE_OK and 200 kB, got ${stdout.length} characters: '${stdout.slice(0, 200)}'`;
    });
  }
  console.log("[smoke:binary] trimmed runtime probe ok (bun:ffi, intl-free timezone/sort, dotenv isolated, Bun.serve without bun-info, pre-gzipped asset, fetch by name, DNS over UDP and TCP, structuredClone, whole writes)");
}

async function main(): Promise<void> {
  const binaryPath = resolve("dist", CLI_ARTIFACT);
  const expectedVersion = process.env.VERSION || DEV_VERSION;
  const workDir = mkdtempSync(join(tmpdir(), "clp-addons-smoke-"));

  try {
    const plugins = await buildPlugins();
    await checkTrimGate(workDir, plugins);
    await checkNoServerIntl();
    checkBinary(binaryPath);
    checkCompiledModules();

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

    await checkTrimmedRuntimeProbe(workDir, baseEnv, plugins);
    await checkPackedProbes(workDir, baseEnv, plugins);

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
