// Builds and deploys a dev (or --aot) binary to a contributor's CloudPanel VM
// over SSH, or locally with --local when running as root on the VM itself.
//
//   bun run deploy:dev -- --host=root@<vm>
//   bun run deploy:dev -- --local
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../lib/baseline";
import { AUTH_SERVICE_UNIT, AUTH_SOCKET_UNIT, CLI_BIN, MANAGER_UNIT, SYSTEMD_DIR } from "../lib/paths";
import { buildBinary, type BuildArch } from "./build";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANAGER_SERVICE_PATH = `${SYSTEMD_DIR}/${MANAGER_UNIT}`;
const ADDON_SLUG_RE = /^[a-z][a-z0-9-]*$/;

export interface DeployDevOptions {
  host?: string;
  key?: string;
  knownHosts?: string;
  local: boolean;
  aot: boolean;
  noRepair: boolean;
  addons: string[];
  help: boolean;
}

export function deployDevUsage(): string {
  return [
    "Usage:",
    "  bun run deploy:dev -- --host=root@<vm> [options]",
    "  bun run deploy:dev -- --local [options]",
    "",
    "Target options:",
    "  --host=root@<vm>       SSH destination (or set DEV_HOST)",
    "  --key=<path>           Optional SSH identity file (or set DEV_KEY; omit to use ssh-agent / ~/.ssh/config)",
    "  --known-hosts=<path>   Optional pinned known_hosts file (or set DEV_KNOWN_HOSTS)",
    "  --local                Install directly on this VM as root without SSH or rsync",
    "",
    "Build and deploy options:",
    "  --aot                  Build the full trimmed AOT binary (requires matching Linux host OS/arch)",
    "  --no-repair            Skip `clp-addons repair` on an existing install (faster UI/action loop)",
    "  --addons=a,b           Addons to enable on a fresh VM during `install --local`",
    "  --help, -h             Show this message",
  ].join("\n");
}

const MACHINE_ARCH_MAP: Record<string, BuildArch> = {
  x86_64: "x64",
  aarch64: "arm64",
  arm64: "arm64",
};

export function mapMachineArch(machine: string): BuildArch {
  const normalized = machine.trim();
  const arch = MACHINE_ARCH_MAP[normalized];
  if (!arch) {
    throw new Error(`unsupported target architecture '${normalized}': expected x86_64, aarch64, or arm64`);
  }
  return arch;
}

/** Brackets bare IPv6 host addresses for `rsync` and `scp` (`user@[addr]:path`). */
export function formatCopyHost(host: string): string {
  return host.replace(
    /^([^@]+@)?([0-9a-fA-F]*:[0-9a-fA-F:.]+)$/,
    (_, user = "", address) => `${user}[${address}]`,
  );
}

export function formatSha256Sums(artifact: string, digest: string): string {
  return `${digest}  ${artifact}\n`;
}

export function shellQuote(parts: readonly string[]): string {
  return parts.map((part) => `'${part.replaceAll("'", `'\\''`)}'`).join(" ");
}

export function buildSshOptions(options: { key?: string; knownHosts?: string; controlPath: string }): string[] {
  return [
    "-o", "BatchMode=yes",
    ...(options.knownHosts
      ? ["-o", `UserKnownHostsFile=${options.knownHosts}`, "-o", "StrictHostKeyChecking=yes"]
      : []),
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${options.controlPath}`,
    "-o", "ControlPersist=60",
    ...(options.key ? ["-i", options.key] : []),
  ];
}

function parseAddonsList(raw: string): string[] {
  const items = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (!items.length) throw new Error("--addons requires at least one addon name");
  for (const item of items) {
    if (!ADDON_SLUG_RE.test(item)) {
      throw new Error(`invalid addon name '${item}' in --addons`);
    }
  }
  return [...new Set(items)];
}

export function parseDeployDevArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): DeployDevOptions {
  let host: string | undefined;
  let key: string | undefined;
  let knownHosts: string | undefined;
  let local = false;
  let aot = false;
  let noRepair = false;
  let addons: string[] = [];
  let help = false;

  const takeValue = (flag: string, next: string | undefined): string => {
    if (!next || next.startsWith("-")) throw new Error(`${flag} requires a value`);
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--local") {
      local = true;
      continue;
    }
    if (arg === "--aot") {
      aot = true;
      continue;
    }
    if (arg === "--no-repair") {
      noRepair = true;
      continue;
    }
    if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length).trim();
      continue;
    }
    if (arg === "--host") {
      host = takeValue("--host", argv[++i]).trim();
      continue;
    }
    if (arg.startsWith("--key=")) {
      key = arg.slice("--key=".length).trim();
      continue;
    }
    if (arg === "--key") {
      key = takeValue("--key", argv[++i]).trim();
      continue;
    }
    if (arg.startsWith("--known-hosts=")) {
      knownHosts = arg.slice("--known-hosts=".length).trim();
      continue;
    }
    if (arg === "--known-hosts") {
      knownHosts = takeValue("--known-hosts", argv[++i]).trim();
      continue;
    }
    if (arg.startsWith("--addons=")) {
      addons = parseAddonsList(arg.slice("--addons=".length));
      continue;
    }
    if (arg === "--addons") {
      addons = parseAddonsList(takeValue("--addons", argv[++i]));
      continue;
    }
    throw new Error(`unknown option '${arg}'. Run with --help for usage.`);
  }

  if (help) {
    return { local, aot, noRepair, addons, help: true };
  }

  if (local) {
    if (host || key || knownHosts) {
      throw new Error("--local cannot be combined with --host, --key, or --known-hosts");
    }
    return { local: true, aot, noRepair, addons, help: false };
  }

  host ||= env.DEV_HOST?.trim() || undefined;
  key ||= env.DEV_KEY?.trim() || undefined;
  knownHosts ||= env.DEV_KNOWN_HOSTS?.trim() || undefined;

  if (!host) {
    throw new Error("missing target: pass --host=root@<vm> (or set DEV_HOST), or pass --local on the VM");
  }

  const raw = {
    ...(host ? { host } : {}),
    ...(key ? { key } : {}),
    ...(knownHosts ? { knownHosts } : {}),
  };
  if (raw.host?.startsWith("-")) {
    throw new Error(`invalid --host '${raw.host}': must not start with '-'`);
  }
  if (raw.key?.includes("'")) {
    throw new Error("invalid --key path: single quotes are not supported");
  }
  if (raw.knownHosts?.includes("'")) {
    throw new Error("invalid --known-hosts path: single quotes are not supported");
  }

  return { host, key, knownHosts, local: false, aot, noRepair, addons, help: false };
}

export function swapScript(options: { stagedSource: string; repair: boolean }): string {
  const units = `${AUTH_SOCKET_UNIT} ${AUTH_SERVICE_UNIT} ${MANAGER_UNIT}`;
  const verifySteps = [
    `mv -f /usr/local/bin/.clp-addons.new ${CLI_BIN}`,
    `systemctl restart ${units}`,
    ...(options.repair ? ["clp-addons repair"] : []),
  ];
  return [
    "set -e",
    `install -m 0755 -o root -g root ${shellQuote([options.stagedSource])} /usr/local/bin/.clp-addons.new`,
    `if [ -e ${CLI_BIN} ]; then ln -f ${CLI_BIN} /root/clp-addons-previous; else rm -f /root/clp-addons-previous; fi`,
    `if ! (${verifySteps.join(" && ")}); then`,
    "  if [ -e /root/clp-addons-previous ]; then",
    "    ln -f /root/clp-addons-previous /usr/local/bin/.clp-addons.rollback",
    `    mv -f /usr/local/bin/.clp-addons.rollback ${CLI_BIN}`,
    "  fi",
    `  systemctl restart ${units}`,
    "  exit 1",
    "fi",
  ].join("\n");
}

export function freshInstallScript(options: { stageDir: string; artifact: string; addons: readonly string[] }): string {
  const binPath = `${options.stageDir}/${options.artifact}`;
  const installArgs = [binPath, "install", `--local=${options.stageDir}`, ...options.addons];
  return [
    "set -e",
    `chmod 0755 ${shellQuote([binPath])}`,
    shellQuote(installArgs),
  ].join("\n");
}

async function run(cmd: string[], cwd = REPO_ROOT): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if ((await proc.exited) !== 0) throw new Error(`${cmd.join(" ")} failed`);
}

async function output(cmd: string[], cwd = REPO_ROOT): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "inherit" });
  const text = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error(`${cmd.join(" ")} failed`);
  return text.trim();
}

function assertAotHostMatch(arch: BuildArch): void {
  if (process.platform !== "linux" || process.arch !== arch) {
    throw new Error(
      `--aot requires a Linux ${arch} host (this host is ${process.platform}/${process.arch}); drop --aot for a fast cross-built dev binary`,
    );
  }
}

async function uploadFile(
  sshOptions: string[],
  localFile: string,
  copyHost: string,
  remoteDest: string,
): Promise<void> {
  const cmd = Bun.which("rsync")
    ? ["rsync", "--inplace", "-e", shellQuote(["ssh", ...sshOptions]), "--", localFile, `${copyHost}:${remoteDest}`]
    : ["scp", ...sshOptions, "--", localFile, `${copyHost}:${remoteDest}`];
  await run(cmd);
}

const FRESH_LOCK_NOTE = "Note: fresh installs lock system-tweaks. Run 'clp-addons unlock system-tweaks' on the VM to toggle protections off from the panel.";
const NO_REPAIR_NOTE = "Skipped clp-addons repair (--no-repair); Twig, Nginx, and systemd changes need a normal deploy or 'clp-addons repair'.";
const ADDONS_EXISTING_NOTE = "Note: --addons applies only on a fresh VM; enable addons on an existing install with 'clp-addons enable <addon>'.";

async function deployLocal(options: DeployDevOptions): Promise<void> {
  if (process.getuid?.() !== 0) {
    throw new Error("--local must run as root on the CloudPanel VM");
  }
  const arch = mapMachineArch(await output(["uname", "-m"]));
  if (options.aot) assertAotHostMatch(arch);

  const installed = existsSync(MANAGER_SERVICE_PATH);
  const built = await buildBinary({ dev: !options.aot, arch });
  const binaryPath = join(REPO_ROOT, built.outfile);

  if (!installed) {
    const stageDir = mkdtempSync(join(tmpdir(), "clp-addons-dev-install-"));
    try {
      const stagedBin = join(stageDir, built.artifact);
      copyFileSync(binaryPath, stagedBin);
      chmodSync(stagedBin, 0o755);
      const digest = sha256(readFileSync(stagedBin));
      writeFileSync(join(stageDir, "SHA256SUMS"), formatSha256Sums(built.artifact, digest), "utf8");
      await run([stagedBin, "install", `--local=${stageDir}`, ...options.addons]);
      console.log(FRESH_LOCK_NOTE);
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
    return;
  }

  await run(["sh", "-c", swapScript({ stagedSource: binaryPath, repair: !options.noRepair })]);
  if (options.addons.length) console.log(ADDONS_EXISTING_NOTE);
  if (options.noRepair) console.log(NO_REPAIR_NOTE);
}

async function deployRemote(options: DeployDevOptions): Promise<void> {
  const host = options.host!;
  const copyHost = formatCopyHost(host);
  const controlDir = mkdtempSync(join(tmpdir(), "clp-deploy-dev-"));
  const sshOptions = buildSshOptions({
    key: options.key,
    knownHosts: options.knownHosts,
    controlPath: join(controlDir, "s"),
  });

  try {
    const probe = await output([
      "ssh", ...sshOptions, "--", host,
      `uname -m && (test -f ${MANAGER_SERVICE_PATH} && echo installed || echo fresh)`,
    ]);
    const [rawMachine = "", state = ""] = probe.split("\n").map((line) => line.trim());
    const arch = mapMachineArch(rawMachine);
    const installed = state === "installed";

    if (options.aot) assertAotHostMatch(arch);
    const built = await buildBinary({ dev: !options.aot, arch });
    const binaryPath = join(REPO_ROOT, built.outfile);

    if (!installed) {
      const digest = sha256(readFileSync(binaryPath));
      const localSums = join(controlDir, "SHA256SUMS");
      writeFileSync(localSums, formatSha256Sums(built.artifact, digest), "utf8");
      const remoteStage = await output(["ssh", ...sshOptions, "--", host, "mktemp -d /tmp/clp-addons-dev-install.XXXXXX"]);
      try {
        await uploadFile(sshOptions, binaryPath, copyHost, `${remoteStage}/${built.artifact}`);
        await uploadFile(sshOptions, localSums, copyHost, `${remoteStage}/SHA256SUMS`);
        await run([
          "ssh", ...sshOptions, "--", host,
          freshInstallScript({ stageDir: remoteStage, artifact: built.artifact, addons: options.addons }),
        ]);
      } finally {
        await run(["ssh", ...sshOptions, "--", host, `rm -rf ${shellQuote([remoteStage])}`]).catch(() => {});
      }
      console.log(FRESH_LOCK_NOTE);
      return;
    }

    await uploadFile(sshOptions, binaryPath, copyHost, "/root/clp-addons-new");
    await run([
      "ssh", ...sshOptions, "--", host,
      swapScript({ stagedSource: "/root/clp-addons-new", repair: !options.noRepair }),
    ]);
    if (options.addons.length) console.log(ADDONS_EXISTING_NOTE);
    if (options.noRepair) console.log(NO_REPAIR_NOTE);
  } finally {
    Bun.spawnSync(["ssh", ...sshOptions, "-O", "exit", "--", host], { stdout: "ignore", stderr: "ignore" });
    rmSync(controlDir, { recursive: true, force: true });
  }
}

export async function runDeployDev(argv: string[]): Promise<void> {
  const options = parseDeployDevArgs(argv);
  if (options.help) {
    console.log(deployDevUsage());
    return;
  }
  process.chdir(REPO_ROOT);
  if (options.local) {
    await deployLocal(options);
  } else {
    await deployRemote(options);
  }
}

if (import.meta.main) {
  try {
    await runDeployDev(process.argv.slice(2));
  } catch (error) {
    console.error(`[deploy:dev] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
