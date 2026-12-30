import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ARTIFACTS = ["clp-addons-linux-x64", "clp-addons-linux-arm64"];

interface Setup {
  checksum?: "good" | "bad" | "unlisted";
  addons?: string;
  machine?: string;
  github?: "up" | "down" | "missing" | "busy";
  fallback?: "up" | "down";
  /** What the binary already on the box runs for --version, or null for a new box. */
  installed?: string | null;
  /** `plain` is a release from before the gzipped binary; `other` one whose gzipped file holds other bytes. */
  packed?: "same" | "plain" | "other";
  /** Whether the downloaded binary refuses to install itself. */
  refuses?: boolean;
}

function bootstrap(version: string, {
  checksum = "good", addons = "", machine = "x86_64", github = "up", fallback = "up", installed = null, packed = "same", refuses = false,
}: Setup = {}): { status: number | null; events: string[]; output: string; replaced: boolean; kept: boolean; left: string[] } {
  const root = mkdtempSync(`${tmpdir()}/installer-bootstrap-test-`);
  try {
    const bin = join(root, "bin");
    const fixtures = join(root, "fixtures");
    mkdirSync(bin);
    mkdirSync(fixtures);
    for (const cmd of ["bash", "gzip", "sha256sum", "mktemp", "grep", "chmod", "rm", "cp", "cat", "dpkg"]) {
      const executable = Bun.which(cmd);
      if (!executable) throw new Error(`test needs ${cmd}`);
      symlinkSync(executable, join(bin, cmd));
    }
    const binary = '#!/bin/sh\n[ "$1" != --version ] || { echo 1.2.3; exit; }\nprintf "clp:%s\\n" "$*" >> "$BOOTSTRAP_LOG"\n[ -z "$TEST_REFUSES" ] || { echo "needs a newer CloudPanel" >&2; exit 1; }\ncat "$0" > "$TEST_ROOT/clp-addons"\n';
    const sum = checksum === "good" ? Bun.CryptoHasher.hash("sha256", binary, "hex") : "0".repeat(64);
    for (const artifact of ARTIFACTS) writeFileSync(join(fixtures, artifact), binary);
    const gz = Bun.gzipSync(packed === "other" ? `${binary}# changed\n` : binary);
    const gzSum = checksum === "good" ? Bun.CryptoHasher.hash("sha256", gz, "hex") : sum;
    for (const artifact of ARTIFACTS) writeFileSync(join(fixtures, `${artifact}.gz`), gz);
    writeFileSync(join(fixtures, "SHA256SUMS"), checksum === "unlisted" ? `${sum}  install.sh\n` : ARTIFACTS.map((artifact) => `${sum}  ${artifact}\n${packed === "plain" ? "" : `${gzSum}  ${artifact}.gz\n`}`).join(""));
    writeFileSync(join(fixtures, "latest"), "v1.2.3\n");
    const before = installed === null ? null : `#!/bin/sh\n${installed}\n`;
    if (before !== null) writeFileSync(join(root, "clp-addons"), before, { mode: 0o755 });

    // The architecture check and the download and install tail of the real
    // script, with fixture bytes in place of downloads.
    const source = readFileSync(join(import.meta.dir, "..", "install.sh"), "utf8");
    const archStart = source.indexOf('case "$(uname -m)" in');
    const archEnd = source.indexOf("esac\n", archStart) + "esac\n".length;
    const start = source.indexOf('FALLBACK="https://clp.7he.dev/releases"');
    if (archStart === -1 || start === -1) throw new Error("installer architecture or download step was not found");
    const harness = `set -euo pipefail
{
REPO=7heMech/cloudpanel-addons
CLI_TARGET="$TEST_ROOT/clp-addons"
VERSION=${version}
ADDON_LIST=(${addons})
step() { :; }
ok() { :; }
warn() { printf '%s\\n' "$*" >&2; }
die() { printf '%s\\n' "$*" >&2; exit 1; }
uname() { printf '%s\\n' "$TEST_MACHINE"; }
curl() {
  local output= url=
  while (( $# )); do
    case "$1" in
      -o) output=$2; shift 2 ;;
      -w) shift 2 ;;
      -*) shift ;;
      *) url=$1; shift ;;
    esac
  done
  printf 'get:%s\\n' "$url" >> "$BOOTSTRAP_LOG"
  [[ $url != https://github.com/* || $TEST_GITHUB != missing ]] || { printf 404; return 22; }
  [[ $url != https://github.com/* || $TEST_GITHUB != busy ]] || { printf 503; return 22; }
  [[ $url != https://github.com/* || $TEST_GITHUB != down ]] || return 7
  [[ $url != https://clp.7he.dev/* || $TEST_FALLBACK == up ]] || return 22
  if [[ -n $output ]]; then command cp "$TEST_ROOT/fixtures/\${url##*/}" "$output"; else command cat "$TEST_ROOT/fixtures/\${url##*/}"; fi
}
` + source.slice(archStart, archEnd) + source.slice(start);
    const script = join(root, "bootstrap.sh");
    writeFileSync(script, harness);
    const log = join(root, "events");
    const result = spawnSync("/bin/bash", [script], {
      env: { PATH: bin, TEST_ROOT: root, BOOTSTRAP_LOG: log, TEST_MACHINE: machine, TEST_GITHUB: github, TEST_FALLBACK: fallback, TEST_REFUSES: refuses ? "1" : "" },
      encoding: "utf8",
      timeout: 10_000,
    });
    const events = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    const target = join(root, "clp-addons");
    const after = existsSync(target) ? readFileSync(target, "utf8") : null;
    return {
      status: result.status, events, output: result.stdout + result.stderr,
      replaced: after === binary, kept: after === before,
      left: readdirSync(root).filter((name) => name.startsWith("clp-addons.")),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const GITHUB = "https://github.com/7heMech/cloudpanel-addons/releases";
const FALLBACK = "https://clp.7he.dev/releases";
const installs = (events: string[]) => events.filter((event) => event.startsWith("clp:"));

test("the latest release comes from GitHub, is checked and handed every addon in one call", () => {
  const result = bootstrap("latest", { addons: "instatic stager" });
  expect(result.status, result.output).toBe(0);
  const base = `${GITHUB}/latest/download`;
  expect(result.events.slice(0, 2)).toEqual([`get:${base}/SHA256SUMS`, `get:${base}/clp-addons-linux-x64.gz`]);
  expect(result.events.slice(2)).toHaveLength(1);
  // Beside its target, not in /tmp, which can be mounted noexec.
  expect(result.events[2]).toMatch(/^clp:install instatic stager --local=.+\/clp-addons\.\w{6}$/);
});

test.each(["down", "busy"] as const)("clp.7he.dev serves the latest release when GitHub is %s", (github) => {
  const result = bootstrap("latest", { github });
  expect(result.status, result.output).toBe(0);
  expect(result.events.slice(0, 4)).toEqual([
    `get:${GITHUB}/latest/download/SHA256SUMS`, `get:${FALLBACK}/latest`, `get:${FALLBACK}/v1.2.3/SHA256SUMS`, `get:${FALLBACK}/v1.2.3/clp-addons-linux-x64.gz`,
  ]);
  expect(installs(result.events)).toHaveLength(1);

  const neither = bootstrap("latest", { github: "down", fallback: "down" });
  expect(neither.status).not.toBe(0);
  expect(installs(neither.events)).toEqual([]);
  expect(neither.output).toContain("neither GitHub nor clp.7he.dev");
});

test("--version downloads that tag, from clp.7he.dev when GitHub cannot, and refuses a prerelease before downloading", () => {
  const pinned = bootstrap("v1.2.3");
  expect(pinned.status, pinned.output).toBe(0);
  expect(pinned.events[0]).toBe(`get:${GITHUB}/download/v1.2.3/SHA256SUMS`);

  const fallback = bootstrap("v1.2.3", { github: "down" });
  expect(fallback.status, fallback.output).toBe(0);
  expect(fallback.events.slice(0, 2)).toEqual([`get:${GITHUB}/download/v1.2.3/SHA256SUMS`, `get:${FALLBACK}/v1.2.3/SHA256SUMS`]);

  const candidate = bootstrap("v1.3.0-rc.1");
  expect(candidate.status).not.toBe(0);
  expect(candidate.events).toEqual([]);
  expect(candidate.output).toContain("not a stable release tag");
});

test("a 404 from GitHub is an answer and is not retried from clp.7he.dev", () => {
  const result = bootstrap("v1.2.3", { github: "missing" });
  expect(result.status).not.toBe(0);
  expect(result.events).toEqual([`get:${GITHUB}/download/v1.2.3/SHA256SUMS`]);
  expect(installs(result.events)).toEqual([]);
});

test.each([["bad", ".gz"], ["unlisted", ""]] as const)("a binary whose checksum is %s is never run, from either source", (checksum, suffix) => {
  const result = bootstrap("latest", { checksum, installed: "echo 1.2.2" });
  expect(result.status).not.toBe(0);
  expect(installs(result.events)).toEqual([]);
  expect(result.kept).toBe(true);
  expect(result.events).toContain(`get:${FALLBACK}/v1.2.3/clp-addons-linux-x64${suffix}`);
  expect(result.output).toContain("checksum mismatch");
});

test("a release without a gzipped binary installs from the plain one, and a gzipped binary holding other bytes is never run", () => {
  const plain = bootstrap("v1.2.3", { packed: "plain" });
  expect(plain.status, plain.output).toBe(0);
  expect(plain.replaced).toBe(true);
  expect(plain.events.slice(0, 2)).toEqual([`get:${GITHUB}/download/v1.2.3/SHA256SUMS`, `get:${GITHUB}/download/v1.2.3/clp-addons-linux-x64`]);

  const other = bootstrap("v1.2.3", { packed: "other" });
  expect(other.status).not.toBe(0);
  expect(installs(other.events)).toEqual([]);
  expect(other.output).toContain("checksum mismatch for clp-addons-linux-x64");
});

test.each([
  ["echo 1.2.2", false], ["echo v1.2.4", false], ["echo 2.2.0-rc.4", false], ["echo 1.2.3", true], ["exit 1", true], ["exit 0", true], [null, true],
] as const)("--version over a binary that runs `%s` installs: %p; another version is left to update", (installed, allowed) => {
  const result = bootstrap("v1.2.3", { installed });
  expect(result.status === 0, result.output).toBe(allowed);
  expect(result.replaced).toBe(allowed);
  expect(result.left).toEqual([]);
  if (allowed) return;
  expect(result.kept).toBe(true);
  expect(result.events).toEqual([]);
  expect(result.output).toContain("run clp-addons update --version=v1.2.3");
});

test.each([
  ["1.2.4", false], ["1.2.10", false], ["1.3.0-rc.1", false], ["1.2.3", true], ["1.2.3-rc.4", true], ["1.2.2", true], ["0.0.0-dev", true],
] as const)("the latest release over an installed %s installs: %p; a newer one is left to update", (installed, allowed) => {
  const result = bootstrap("latest", { installed: `echo ${installed}` });
  expect([result.status === 0, result.replaced, installs(result.events).length, result.left], result.output).toEqual([allowed, allowed, allowed ? 1 : 0, []]);
  if (!allowed) expect(result.output).toContain("run clp-addons update --version=v1.2.3");
});

test("a binary that refuses to install leaves the server as it was", () => {
  for (const installed of [null, "echo 1.2.2"]) {
    const result = bootstrap("latest", { installed, refuses: true });
    expect(result.status).toBe(1);
    expect(result.output).toContain("needs a newer CloudPanel");
    expect(result.kept).toBe(true);
    expect(result.left).toEqual([]);
  }
});

test("with no addons named, only the binary and its services are installed", () => {
  const result = bootstrap("latest");
  expect(result.status, result.output).toBe(0);
  expect(result.events[2]).toStartWith("clp:install --local=");
});

test("an aarch64 host downloads the arm64 binary", () => {
  const result = bootstrap("latest", { machine: "aarch64" });
  expect(result.status, result.output).toBe(0);
  expect(result.events[1]).toBe(`get:${GITHUB}/latest/download/clp-addons-linux-arm64.gz`);
  expect(result.events[2]).toStartWith("clp:install --local=");
});

test("an architecture no release is built for stops before downloading", () => {
  const result = bootstrap("latest", { machine: "riscv64" });
  expect(result.status).not.toBe(0);
  expect(result.events).toEqual([]);
  expect(result.output).toContain("unsupported architecture riscv64");
});

test("a script cut off at any line runs nothing", () => {
  const lines = readFileSync(join(import.meta.dir, "..", "install.sh"), "utf8").trimEnd().split("\n");
  const parses = (count: number) => spawnSync("bash", ["-n"], { input: lines.slice(0, count).join("\n") }).status === 0;
  const opens = lines.findIndex((line) => line.startsWith("{ ")) + 1;
  expect(lines.slice(0, opens - 1).filter((line) => !/^(#|$)/.test(line))).toEqual(["set -euo pipefail"]);
  expect(lines.map((_, index) => index + 1).filter((count) => count >= opens && parses(count))).toEqual([lines.length]);
});
