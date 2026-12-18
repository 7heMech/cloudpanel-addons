import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CLI_ADDON_NAMES } from "../cli/addon-dispatch";
import { CLI_ARTIFACT } from "../lib/paths";
import { DEV_VERSION } from "../lib/version";
import { minifyAssetsPlugin } from "./browser-assets";
import { hostCompileTarget, noopDebugPlugin } from "./build";

const MAX_BINARY_BYTES = 64 * 1024 * 1024;

function fail(message: string): never {
  console.error(`[smoke:binary] FAIL: ${message}`);
  process.exit(1);
}

async function checkTrimBlockers(workDir: string): Promise<void> {
  const result = await Bun.build({
    entrypoints: ["cli/index.ts"],
    compile: {
      target: hostCompileTarget(),
      outfile: join(workDir, "trim-check.aot"),
      aot: true,
      runtime: false,
      explain: "trim",
      disallowCodeGenerationFromStrings: "strict",
    },
    minify: true,
    format: "esm",
    plugins: [await minifyAssetsPlugin(), noopDebugPlugin()],
    throw: true,
  });

  const trimLogs = result.logs.map((entry) => String(entry.message)).filter((msg) => msg.includes("trim:"));
  if (trimLogs.length === 0) {
    fail("AOT explain=trim produced no trim diagnostics");
  }

  const blocked = trimLogs.filter((msg) => msg.includes("blocked by"));
  const unexpected = blocked.filter(
    (msg) => !(msg.includes("blocked by native-code:") && msg.includes("(bun:ffi.dlopen)")),
  );
  if (unexpected.length > 0) {
    fail(`unexpected trim blockers:\n${unexpected.map((line) => `  - ${line}`).join("\n")}`);
  }
  console.log(`[smoke:binary] trim gate ok (${blocked.length} allowed blocker: bun:ffi.dlopen)`);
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

async function main(): Promise<void> {
  const binaryPath = resolve("dist", CLI_ARTIFACT);
  const expectedVersion = process.env.VERSION || DEV_VERSION;
  const workDir = mkdtempSync(join(tmpdir(), "clp-addons-smoke-"));

  try {
    await checkTrimBlockers(workDir);
    checkBinarySize(binaryPath);

    // Hostile working directory: disabled autoloadDotenv / autoloadBunfig must
    // ignore both files rather than poisoning env or trying to preload them.
    writeFileSync(
      join(workDir, ".env"),
      "CLP_ADDONS_TEST_POISON=1\nNODE_ENV=development\nPATH=/nonexistent\n",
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
      return stdout.includes("CloudPanel Addons v") && stdout.includes("Dashboard:")
        ? null
        : "missing expected overview lines";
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

    const bunBeBun = runBinary(binaryPath, ["-e", "1"], {
      cwd: workDir,
      env: { ...baseEnv, BUN_BE_BUN: "1" },
    });
    if (bunBeBun.exitCode !== 70) {
      fail(
        `BUN_BE_BUN=1 -e 1: expected exit code 70 (stripped CLI), got ${bunBeBun.exitCode}\n` +
        `stdout: ${bunBeBun.stdout}\nstderr: ${bunBeBun.stderr}`,
      );
    }

    console.log("[smoke:binary] runtime smoke checks ok (hostile .env/bunfig, de_DE locale, BUN_BE_BUN stripped)");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
