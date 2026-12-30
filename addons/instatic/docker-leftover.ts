/**
 * Earlier releases installed Docker for Instatic. Once no site runs in it and
 * nothing else does, an administrator can have it removed. See "Docker that is
 * left" in docs/decisions/instatic.md.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { failAction } from "../../lib/action";
import { commandOutput, runCommand, type CommandResult } from "../../lib/command";
import { serviceInstalled } from "../../lib/systemd";
import { instanceDomains, listInstanceDirs, type InstaticActionPaths } from "./instance";
import { MAIL_NETWORK, ensureMailBridge, hasMailBridge, withdrawMailBridge } from "./mail-bridge";

/** What Docker's own installer installs. A Docker from the distribution was not put here by clp-addons. */
const PACKAGES = [
  "docker-ce", "docker-ce-cli", "docker-ce-rootless-extras", "docker-buildx-plugin", "docker-compose-plugin", "docker-model-plugin", "containerd.io",
];
const IMAGE = "ghcr.io/corebunch/instatic";
const SOURCES = ["/etc/apt/sources.list.d/docker.list", "/etc/apt/sources.list.d/docker.sources", "/etc/apt/keyrings/docker.asc"];
const ENV = { DEBIAN_FRONTEND: "noninteractive" };

/** `unused` is the only state it can be removed in, and `kept` is the administrator's answer to that. */
export type DockerLeftover = "gone" | "needed" | "used" | "kept" | "unused";

type Run = (command: string, args: string[]) => CommandResult;

export interface LeftoverOptions {
  run?: Run;
  installed?: () => boolean;
  sources?: string[];
}

const systemRun: Run = (command, args) => runCommand(command, args, 180_000, ENV);
/** The page asks too, and must not wait for a Docker that hangs. */
const probe: Run = (command, args) => runCommand(command, args, 5_000);

const keptFile = (paths: InstaticActionPaths) => join(paths.dataBaseDir, "docker-kept");

/** The accounts with a Docker of their own, which the server's does not know of and whose programs would go with its packages. */
function rootless(run: Run, homeDir: string): string[] {
  const running = run("pgrep", ["-x", "rootlesskit"]).stdout.split("\n").filter(Boolean);
  return [...running, ...listInstanceDirs(homeDir).filter((user) => existsSync(join(homeDir, user, ".local", "share", "docker")))];
}

/** Everything Docker has that is not Instatic's own leftovers; null when any of it could not be read. */
function foreign(run: Run, homeDir: string): string[] | null {
  const lists: [args: string[], ours: (line: string) => boolean][] = [
    [["ps", "-aq"], () => false],
    [["volume", "ls", "-q"], () => false],
    [["network", "ls", "--format", "{{.Name}}"], (name) => ["bridge", "host", "none", MAIL_NETWORK].includes(name)],
    [["images", "--format", "{{.Repository}}"], (name) => name === IMAGE],
    [["info", "--format", "{{.Swarm.LocalNodeState}}"], (state) => state === "inactive"],
  ];
  const found = rootless(run, homeDir);
  for (const [args, ours] of lists) {
    const result = run("docker", args);
    if (!result.ok) return null;
    found.push(...result.stdout.split("\n").map((line) => line.trim()).filter((line) => line && !ours(line)));
  }
  // containerd can serve others than Docker, each in a namespace of its own.
  const namespaces = run("ctr", ["namespaces", "ls", "-q"]);
  if (!namespaces.ok) return null;
  return [...found, ...namespaces.stdout.split("\n").map((line) => line.trim()).filter((line) => line && line !== "moby")];
}

function installedPackages(run: Run): string[] {
  const listed = run("dpkg-query", ["-W", "-f=${Package} ${db:Status-Status}\n", ...PACKAGES]);
  return listed.stdout.split("\n").flatMap((line) => {
    const [name = "", status = ""] = line.trim().split(" ");
    return status === "installed" && PACKAGES.includes(name) ? [name] : [];
  });
}

export function dockerLeftover(paths: InstaticActionPaths, options: LeftoverOptions = {}): DockerLeftover {
  const run = options.run ?? probe;
  if (!(options.installed ?? (() => serviceInstalled("docker")))()) return "gone";
  if (instanceDomains(paths, "docker").length) return "needed";
  if (existsSync(keptFile(paths))) return "kept";
  if (!installedPackages(run).includes("docker-ce")) return "used";
  return foreign(run, paths.homeDir)?.length === 0 ? "unused" : "used";
}

export function keepDocker(paths: InstaticActionPaths): void {
  writeFileSync(keptFile(paths), "", { mode: 0o600 });
}

/** Removes Docker's packages, unless something needs them. Its settings in /etc/docker and /var/lib/docker stay. */
export function removeDocker(paths: InstaticActionPaths, options: LeftoverOptions = {}): void {
  const run = options.run ?? systemRun;
  const state = dockerLeftover(paths, options);
  if (state === "gone") return;
  if (state === "needed") failAction("an Instatic site still runs in Docker");
  // Asked for now, whatever was answered before.
  if (state !== "unused" && !(state === "kept" && foreign(run, paths.homeDir)?.length === 0)) failAction("something else on this server uses Docker, so it stays");
  const packages = installedPackages(run);
  if (!packages.includes("docker-ce")) failAction("this Docker was not installed by clp-addons, so it stays");
  const plan = run("apt-get", ["-s", "remove", ...packages]);
  const others = [...plan.stdout.matchAll(/^Remv (\S+)/gm)].map((match) => match[1]!.split(":")[0]!).filter((name) => !PACKAGES.includes(name));
  if (!plan.ok) failAction(`apt cannot remove Docker now: ${commandOutput(plan, 2)}`);
  if (others.length) failAction(`removing Docker would also remove ${others.join(", ")}, so it stays`);
  // Off the network that goes, without turning on what is off.
  if (hasMailBridge(paths.systemdDir)) (instanceDomains(paths).length ? ensureMailBridge : withdrawMailBridge)({ run, systemdDir: paths.systemdDir });
  const images = run("docker", ["images", "-q", IMAGE]).stdout.split("\n").filter(Boolean);
  if (images.length) run("docker", ["rmi", "-f", ...new Set(images)]);
  run("docker", ["network", "rm", MAIL_NETWORK]);
  const removed = run("apt-get", ["-o", "DPkg::Lock::Timeout=60", "remove", "-y", ...packages]);
  if (!removed.ok) failAction(`Docker could not be removed: ${commandOutput(removed, 2)}`);
  for (const file of options.sources ?? SOURCES) rmSync(file, { force: true });
}
