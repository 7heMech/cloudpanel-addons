import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOUDPANEL_RANGE } from "../lib/cloudpanel-version";

const ARTIFACTS = ["clp-addons-linux-x64", "clp-addons-linux-arm64"];

function bootstrap(
  version: string, checksum: "good" | "bad" = "good", addons = "instatic stager", machine = "x86_64",
  github: "up" | "down" | "missing" = "up", fallback: "up" | "down" = "up",
  /** What the binary already on the box answers to --version, or null for a new box. */
  installed: string | null = null,
  /** `plain` is a release from before the gzipped binary; `other` one whose gzipped file holds other bytes. */
  packed: "same" | "plain" | "other" = "same",
  /** CloudPanel's version and dpkg status, `ii ` when none is given; empty when dpkg knows none. */
  panel = "2.6.0-1+clp-bookworm",
): { status: number | null; events: string[]; output: string; replaced: boolean; left: string[] } {
  const root = mkdtempSync(`${tmpdir()}/installer-bootstrap-test-`);
  try {
    const bin = join(root, "bin");
    const fixtures = join(root, "fixtures");
    mkdirSync(bin);
    mkdirSync(fixtures);
    for (const cmd of ["bash", "gzip", "sha256sum", "mktemp", "head", "awk", "install", "rm", "cp", "cat", "mv", "sort", "tail", "tr"]) {
      const executable = Bun.which(cmd);
      if (!executable) throw new Error(`test needs ${cmd}`);
      symlinkSync(executable, join(bin, cmd));
    }
    const binary = '#!/bin/sh\n[ "$1" != --version ] || { echo 1.2.3; exit; }\n[ "$1" != --help ] || { printf "clp-addons 1.2.3\\n\\nCloudPanel: 2.6.0 or newer\\nAddons: instatic, stager, system-tweaks\\n"; exit; }\nprintf "clp:%s\\n" "$*" >> "$BOOTSTRAP_LOG"\n';
    const sum = checksum === "good" ? Bun.CryptoHasher.hash("sha256", binary, "hex") : "0".repeat(64);
    for (const artifact of ARTIFACTS) writeFileSync(join(fixtures, artifact), binary);
    const gz = Bun.gzipSync(packed === "other" ? `${binary}# changed\n` : binary);
    const gzSum = checksum === "good" ? Bun.CryptoHasher.hash("sha256", gz, "hex") : sum;
    for (const artifact of ARTIFACTS) writeFileSync(join(fixtures, `${artifact}.gz`), gz);
    writeFileSync(join(fixtures, "SHA256SUMS"), ARTIFACTS.map((artifact) => `${sum}  ${artifact}\n${packed === "plain" ? "" : `${gzSum}  ${artifact}.gz\n`}`).join(""));
    writeFileSync(join(fixtures, "latest"), "v1.2.3\n");
    if (installed !== null) writeFileSync(join(root, "clp-addons"), `#!/bin/sh\n${installed}\n`, { mode: 0o755 });

    // The architecture check and the download and install tail of the real
    // script, with fixture bytes in place of downloads and install without its
    // owner flags.
    const source = readFileSync(join(import.meta.dir, "..", "install.sh"), "utf8");
    const archStart = source.indexOf('case "$(uname -m)" in');
    const archEnd = source.indexOf("esac\n", archStart) + "esac\n".length;
    const start = source.indexOf('FALLBACK="https://clp.7he.dev/releases"');
    if (archStart === -1 || start === -1) throw new Error("installer architecture or download step was not found");
    const harness = `set -euo pipefail
REPO=7heMech/cloudpanel-addons
CLI_TARGET="$TEST_ROOT/clp-addons"
VERSION=${version}
ADDON_LIST=(${addons})
step() { :; }
ok() { :; }
warn() { printf '%s\\n' "$*" >&2; }
die() { printf '%s\\n' "$*" >&2; exit 1; }
dpkg-query() {
  [[ "$*" == '-W -f=\${Version}\\t\${db:Status-Abbrev} cloudpanel' ]] || { printf 'unexpected dpkg-query %s\\n' "$*" >&2; return 2; }
  [[ -n $TEST_PANEL ]] || return 1
  [[ $TEST_PANEL == *$'\\t'* ]] && printf '%s' "$TEST_PANEL" || printf '%s\\tii ' "$TEST_PANEL"
}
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
  [[ $url != https://github.com/* || $TEST_GITHUB != down ]] || return 7
  [[ $url != https://clp.7he.dev/* || $TEST_FALLBACK == up ]] || return 22
  if [[ -n $output ]]; then command cp "$TEST_ROOT/fixtures/\${url##*/}" "$output"; else command cat "$TEST_ROOT/fixtures/\${url##*/}"; fi
}
install() {
  local args=()
  while (( $# )); do
    case "$1" in
      -o|-g) shift 2 ;;
      *) args+=("$1"); shift ;;
    esac
  done
  command install "\${args[@]}"
}
` + source.slice(archStart, archEnd) + source.slice(start);
    const script = join(root, "bootstrap.sh");
    writeFileSync(script, harness);
    const log = join(root, "events");
    const result = spawnSync("/bin/bash", [script], {
      env: { PATH: bin, TEST_ROOT: root, BOOTSTRAP_LOG: log, TEST_MACHINE: machine, TEST_GITHUB: github, TEST_FALLBACK: fallback, TEST_PANEL: panel },
      encoding: "utf8",
      timeout: 10_000,
    });
    const events = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    const target = join(root, "clp-addons");
    return {
      status: result.status, events, output: result.stdout + result.stderr,
      replaced: existsSync(target) && readFileSync(target, "utf8") === binary,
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
  const result = bootstrap("latest");
  expect(result.status, result.output).toBe(0);
  const base = `${GITHUB}/latest/download`;
  expect(result.events.slice(0, 2)).toEqual([`get:${base}/SHA256SUMS`, `get:${base}/clp-addons-linux-x64.gz`]);
  expect(result.events.slice(2)).toHaveLength(1);
  expect(result.events[2]).toStartWith("clp:install instatic stager --local=");
});

test("an addon name the release does not have stops before anything is installed", () => {
  for (const addons of ["stagger", "stager stagger", "tweaks"]) {
    const result = bootstrap("latest", "good", addons);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("Available: instatic, stager, system-tweaks");
    expect(result.output).toContain(`unknown addon '${addons.split(" ").at(-1)}'; nothing was installed`);
    expect(result.replaced).toBe(false);
    expect(result.left).toEqual([]);
    expect(installs(result.events)).toEqual([]);
  }
  // One name with a space in it, as --addons="instatic stager" gives, is not two that happen to stand together in the list.
  for (const addons of ['"instatic stager"', '""', "stager ''"]) {
    const result = bootstrap("latest", "good", addons);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("nothing was installed");
    expect(result.replaced).toBe(false);
  }
  expect(bootstrap("latest", "good", "system-tweaks").status).toBe(0);
});

test("clp.7he.dev serves the latest release when GitHub cannot", () => {
  const result = bootstrap("latest", "good", "instatic stager", "x86_64", "down");
  expect(result.status, result.output).toBe(0);
  expect(result.events.slice(0, 4)).toEqual([
    `get:${GITHUB}/latest/download/SHA256SUMS`, `get:${FALLBACK}/latest`, `get:${FALLBACK}/v1.2.3/SHA256SUMS`, `get:${FALLBACK}/v1.2.3/clp-addons-linux-x64.gz`,
  ]);
  expect(installs(result.events)).toHaveLength(1);

  const neither = bootstrap("latest", "good", "", "x86_64", "down", "down");
  expect(neither.status).not.toBe(0);
  expect(installs(neither.events)).toEqual([]);
  expect(neither.output).toContain("neither GitHub nor clp.7he.dev");
});

test("--version downloads that tag, from clp.7he.dev when GitHub cannot, and refuses a prerelease before downloading", () => {
  const pinned = bootstrap("v1.2.3");
  expect(pinned.status, pinned.output).toBe(0);
  expect(pinned.events[0]).toBe(`get:${GITHUB}/download/v1.2.3/SHA256SUMS`);

  const fallback = bootstrap("v1.2.3", "good", "", "x86_64", "down");
  expect(fallback.status, fallback.output).toBe(0);
  expect(fallback.events.slice(0, 2)).toEqual([`get:${GITHUB}/download/v1.2.3/SHA256SUMS`, `get:${FALLBACK}/v1.2.3/SHA256SUMS`]);

  const candidate = bootstrap("v1.3.0-rc.1");
  expect(candidate.status).not.toBe(0);
  expect(candidate.events).toEqual([]);
  expect(candidate.output).toContain("not a stable release tag");
});

test("a 404 from GitHub is an answer and is not retried from clp.7he.dev", () => {
  const result = bootstrap("v1.2.3", "good", "", "x86_64", "missing");
  expect(result.status).not.toBe(0);
  expect(result.events).toEqual([`get:${GITHUB}/download/v1.2.3/SHA256SUMS`]);
  expect(installs(result.events)).toEqual([]);
});

test("a binary that does not match SHA256SUMS is never run, from either source", () => {
  const result = bootstrap("latest", "bad");
  expect(result.status).not.toBe(0);
  expect(installs(result.events)).toEqual([]);
  expect(result.events).toContain(`get:${FALLBACK}/v1.2.3/clp-addons-linux-x64.gz`);
  expect(result.output).toContain("checksum mismatch");
});

test("a release without a gzipped binary installs from the plain one, and a gzipped binary holding other bytes is never run", () => {
  const plain = bootstrap("v1.2.3", "good", "", "x86_64", "up", "up", null, "plain");
  expect(plain.status, plain.output).toBe(0);
  expect(plain.replaced).toBe(true);
  expect(plain.events.slice(0, 2)).toEqual([`get:${GITHUB}/download/v1.2.3/SHA256SUMS`, `get:${GITHUB}/download/v1.2.3/clp-addons-linux-x64`]);

  const other = bootstrap("v1.2.3", "good", "", "x86_64", "up", "up", null, "other");
  expect(other.status).not.toBe(0);
  expect(installs(other.events)).toEqual([]);
  expect(other.output).toContain("checksum mismatch for clp-addons-linux-x64");
});

test.each([
  ["echo 1.2.2", true], ["echo v1.2.3", true], ["echo 1.2.3-rc.10", true], ["echo 0.0.0-dev", true], ["exit 1", true],
  ["echo 1.2.4", false], ["echo 1.10.0", false], ["echo 2.2.0-rc.4", false],
])("a box whose binary runs `%s` is installed over: %p", (installed, allowed) => {
  const result = bootstrap("latest", "good", "", "x86_64", "up", "up", installed);
  expect(result.status === 0, result.output).toBe(allowed);
  expect(result.replaced).toBe(allowed);
  expect(installs(result.events)).toHaveLength(allowed ? 1 : 0);
  expect(result.left).toEqual([]);
  if (!allowed) expect(result.output).toContain("run clp-addons update --version=v1.2.3");
});

test.each([
  // Another version is an update: it needs the release's minimum CloudPanel.
  ["echo 1.2.2", "2.5.4-3+clp-bookworm", false], ["echo 1.2.2", "2.6.0-1+clp-bookworm", true], ["echo 1.2.2", "2.10.0-1+clp-bookworm", true],
  ["echo 1.2.2", "1:2.5.4-3+clp-bookworm", false], ["echo 1.2.2", "2.5.4-3+clp-bookworm\thi ", false],
  // dpkg gives no version to compare, or has not finished with the package.
  ["echo 1.2.2", "", true], ["echo 1.2.2", "2.5.4-3+clp-bookworm\tiU ", true], ["echo 1.2.2", "2.5.4-3+clp-bookworm\trc ", true],
  // The same release again, a broken binary and a new server.
  ["echo broken; exit 1", "2.5.4-3+clp-bookworm", true],
  ["echo 1.2.3", "2.5.4-3+clp-bookworm", true], ["exit 1", "2.5.4-3+clp-bookworm", true], [null, "2.5.4-3+clp-bookworm", true],
] as const)("over `%s` on CloudPanel '%s' the installer goes on: %p", (installed, panel, allowed) => {
  const result = bootstrap("latest", "good", "", "x86_64", "up", "up", installed, "same", panel);
  expect(result.status === 0, result.output).toBe(allowed);
  expect(result.replaced).toBe(allowed);
  expect(result.left).toEqual([]);
  if (!allowed) expect(result.output).toContain("clp-addons 1.2.3 needs CloudPanel 2.6.0 or newer, and this server runs 2.5.4; nothing was changed");
});

test("the binary's help has the lines the installer reads", () => {
  const { stdout } = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "cli/index.ts"), "--help"], { stdout: "pipe", stderr: "pipe" });
  expect(stdout.toString()).toMatch(new RegExp(`\\nCloudPanel: ${CLOUDPANEL_RANGE.min.replaceAll(".", "\\.")} or newer\\nAddons: [a-z0-9, -]+`));
});

test("with no addons named, only the binary and its services are installed", () => {
  const result = bootstrap("latest", "good", "");
  expect(result.status, result.output).toBe(0);
  expect(result.events[2]).toStartWith("clp:install --local=");
});

test("an aarch64 host downloads the arm64 binary", () => {
  const result = bootstrap("latest", "good", "", "aarch64");
  expect(result.status, result.output).toBe(0);
  expect(result.events[1]).toBe(`get:${GITHUB}/latest/download/clp-addons-linux-arm64.gz`);
  expect(result.events[2]).toStartWith("clp:install --local=");
});

test("an architecture no release is built for stops before downloading", () => {
  const result = bootstrap("latest", "good", "", "riscv64");
  expect(result.status).not.toBe(0);
  expect(result.events).toEqual([]);
  expect(result.output).toContain("unsupported architecture riscv64");
});
