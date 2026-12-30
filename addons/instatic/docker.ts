/**
 * The containers earlier releases ran Instatic in. Every site moves to its own
 * unit (systemd.ts); one stays here only while its version has no server of its
 * own, or its move failed. Nothing makes a new container except in place of one
 * that cannot be started safely. See "Sites still on Docker" in
 * docs/decisions/instatic.md; remove this file once no release upgrades from one
 * that used Docker.
 */
import { fstatSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ActionCommandFailure, failAction, reportActionFailure, requireRoot } from "../../lib/action";
import { commandFailure, runCommand } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { tryAcquireFileLockSync, withFileLock } from "../../lib/file-lock";
import { diagnostic, forwardCommandOutput } from "../../lib/job-store";
import { at, withDirNoFollow } from "../../lib/no-follow";
import { normalizeIdentityHostname } from "../../lib/panel-identity";
import { unitActive } from "../../lib/systemd";
import { validatePort, validateTag } from "../../lib/validate";
import {
  checkStorage, enforceOwnership, inodeOf, instanceDir, instanceDomains, instanceStorage, panelSiteExists, pathsFor, readMeta, resolveOwner,
  runDiagnostic, secretKey, withPrivateFile, writePrivateNoFollow, type BoundDirs, type InstanceStorage, type InstaticActionOptions,
  type InstaticActionPaths, type SnapshotSources,
} from "./instance";
import { ensureMailBridge, ensureMailNetwork, MAIL_HOST, MAIL_NETWORK } from "./mail-bridge";
import { installSupervisor, isSupervised, superviseInstance, supervisorUnit } from "./supervisor";

const REGISTRY_IMAGE = "ghcr.io/corebunch/instatic";

const CONTAINER_PORT = 3001;

export function containerName(domain: string): string {
  return `instatic-${domain}`;
}

/**
 * Whether Docker has container `name`. Throws while an installed Docker does
 * not answer: the container could be running, and serve where another would.
 */
export function containerExists(name: string): boolean {
  if (Bun.which("docker") === null) return false;
  const listed = runCommand("docker", ["ps", "-a", "--format", "{{.Names}}"]);
  if (!listed.ok) throw commandFailure("docker", listed);
  return listed.stdout.split(/\r?\n/).includes(name);
}

/** Whether container `name` is gone: removed here, or never made. A Docker that does not answer counts as still there. */
export function removeContainer(name: string): boolean {
  if (runDiagnostic("docker", ["rm", "-f", name])) return true;
  try { return !containerExists(name); }
  catch { return false; }
}

/** Returns what it wrote. */
function writeEnvFile(file: string, key: string, domain: string): string {
  const content = [
    `PORT=${CONTAINER_PORT}`,
    "NODE_ENV=production",
    "DATABASE_URL=sqlite:/app/data/instatic.db",
    "UPLOADS_DIR=/app/uploads",
    `INSTATIC_SECRET_KEY=${key}`,
    `PUBLIC_ORIGIN=https://${domain}`,
    `VITE_ALLOWED_ORIGIN=https://${domain}`,
    // Its SMTP connector may then name the mail bridge, a private address.
    "MAIL_ALLOW_PRIVATE_HOSTS=1",
    "",
  ].join("\n");
  writePrivateNoFollow(file, content);
  return content;
}

/** Returns the environment the container gets, which is the file's content without reading it again. */
function ensureEnvFile(storage: SnapshotSources, domain: string): string {
  checkStorage(storage);
  return writeEnvFile(storage.envFile, secretKey(storage.envFile), domain);
}

function command(name: string, ...args: string[]): void {
  const result = runCommand(name, args);
  if (!result.ok) throw commandFailure(name, result);
}

/**
 * What Docker is told to bind: paths only root can change, which lead to the
 * site's directories only while root starts the container. Never remove these
 * recursively: a start that was killed can leave the site's files mounted there.
 */
function pinnedDirs(domain: string, paths: InstaticActionPaths): Pick<SnapshotSources, "dataDir" | "uploadsDir"> {
  return { dataDir: join(paths.pinDir, domain, "data"), uploadsDir: join(paths.pinDir, domain, "uploads") };
}

function makePins(domain: string, paths: InstaticActionPaths): void {
  for (const pin of Object.values(pinnedDirs(domain, paths))) mkdirSync(pin, { recursive: true, mode: 0o700 });
}

/** Runs `body` with the site's directories mounted, by descriptor, where Docker looks for them. */
function withPinnedDirs<T>(domain: string, storage: SnapshotSources, dirs: BoundDirs, paths: InstaticActionPaths, body: () => T): T {
  const pins = pinnedDirs(domain, paths);
  // Lazily, so what is mounted inside goes too; before mounting, for what a start that was killed left.
  const unpin = () => { for (const pin of Object.values(pins)) runCommand("umount", ["--lazy", pin]); };
  makePins(domain, paths);
  unpin();
  try {
    for (const [source, pin, inode] of [
      [storage.dataDir, pins.dataDir, dirs.data],
      [storage.uploadsDir, pins.uploadsDir, dirs.uploads],
    ] as const) {
      withDirNoFollow(source, (fd) => {
        // Canonicalized, the descriptor would become the path it was opened by. Private, so unmounting reaches nothing else.
        command("mount", "--no-canonicalize", "--rbind", "--make-rprivate", at(fd), pin);
      });
      if (inodeOf(statSync(pin, { bigint: true })) !== inode) failAction(`${source} was replaced while it was being checked`);
    }
    return body();
  } finally {
    unpin();
  }
}

/** Whether `mounts`, as Docker prints them, look up exactly these two paths at a start. */
function bindsOnly(mounts: string, wanted: Pick<SnapshotSources, "dataDir" | "uploadsDir">): boolean {
  let listed: Array<{ Type?: unknown; Source?: unknown; Destination?: unknown }> = [];
  try {
    const parsed: unknown = JSON.parse(mounts);
    if (Array.isArray(parsed)) listed = parsed;
  } catch {}
  return ([["/app/data", wanted.dataDir], ["/app/uploads", wanted.uploadsDir]] as const).every(([target, source]) => {
    const bound = listed.filter((mount) => mount.Destination === target);
    return bound.length === 1 && bound[0]!.Type === "bind" && bound[0]!.Source === source;
  });
}

function binds(name: string, wanted: Pick<SnapshotSources, "dataDir" | "uploadsDir">): boolean {
  return bindsOnly(runCommand("docker", ["inspect", "-f", "{{json .Mounts}}", name]).stdout, wanted);
}

const recordedImage = (storage: InstanceStorage) => `${REGISTRY_IMAGE}:${readMeta("tag", storage.metaFile!)}`;

const otherDirs = (domain: string, mounts: string, storage: SnapshotSources, paths: InstaticActionPaths) =>
  !bindsOnly(mounts, pinnedDirs(domain, paths)) && !bindsOnly(mounts, storage);

/** Whether a container runs another image or other directories than its site's record says, as one remade by hand. */
export function containerDiffers(domain: string, { image, mounts }: ContainerStatus, paths: InstaticActionPaths): boolean {
  const storage = instanceStorage(domain, paths);
  return image !== recordedImage(storage) || otherDirs(domain, mounts, storage, paths);
}

/**
 * Docker's restart policy of a container somebody gave other directories, which
 * no unit can keep running; null for any other. Throws when Docker does not say.
 */
export function ownPolicy(domain: string, storage: SnapshotSources, paths: InstaticActionPaths): string | null {
  const name = containerName(domain);
  const status = containerStatuses([name]).get(name);
  if (!status) failAction(`Docker does not say what ${name} is`);
  if (!otherDirs(domain, status.mounts, storage, paths)) return null;
  return restartPolicy(name).policy;
}

/** Whether the site has a container and that differs. Throws while Docker does not say. */
export function containerChanged(domain: string, paths: InstaticActionPaths): boolean {
  const name = containerName(domain);
  if (!containerExists(name)) return false;
  const status = containerStatuses([name]).get(name);
  if (!status) failAction(`Docker does not say what ${name} is`);
  return containerDiffers(domain, status, paths);
}

/** The directories the running container `name` has; null once it has ended. */
function mountedDirs(name: string, paths: InstaticActionPaths): BoundDirs | null {
  const pid = runCommand("docker", ["inspect", "-f", "{{.State.Pid}}", name]).stdout.trim();
  if (!/^[1-9]\d*$/.test(pid)) return null;
  const app = join(paths.procDir, pid, "root", "app");
  try {
    return {
      data: inodeOf(statSync(join(app, "data"), { bigint: true })),
      uploads: inodeOf(statSync(join(app, "uploads"), { bigint: true })),
    };
  } catch {
    return null;
  }
}

/** Kills a container that came up with any directories but `dirs`, as where Docker does not see this process's mounts. */
function startContainer(
  name: string, domain: string, storage: SnapshotSources, dirs: BoundDirs, paths: InstaticActionPaths, verb: "start" | "restart" = "start",
): void {
  const result = withPinnedDirs(domain, storage, dirs, paths, () => runCommand("docker", [verb, name]));
  forwardCommandOutput(result);
  if (!result.ok) throw commandFailure("docker", result);
  const mounted = mountedDirs(name, paths);
  if (mounted?.data === dirs.data && mounted.uploads === dirs.uploads) return;
  const killed = runDiagnostic("docker", ["kill", name]);
  if (!mounted) failAction(`${name} did not stay up long enough for its directories to be checked`);
  failAction(`${name} started with a directory that is not its site's, ${killed ? "so it was stopped" : "and Docker could not stop it"}`);
}

const docker = (...args: string[]) => command("docker", ...args);

function restartPolicy(name: string): { state: string; policy: string } {
  const found = runCommand("docker", ["inspect", "-f", "{{.State.Status}} {{.HostConfig.RestartPolicy.Name}}{{with .HostConfig.RestartPolicy.MaximumRetryCount}}:{{.}}{{end}}", name]);
  if (!found.ok) throw commandFailure("docker", found);
  const [state = "", policy] = found.stdout.trim().split(" ");
  return { state, policy: policy || "no" };
}

/** Only the supervisor may start it again: Docker would, with nothing checked. */
export function dropRestartPolicy(name: string): void {
  const { state, policy } = restartPolicy(name);
  if (policy !== "no") docker("update", "--restart", "no", name);
  // Docker may still make the restart it is waiting for.
  if (state === "restarting") docker("stop", name);
}

/**
 * Starts the existing container `name` with its site's own directories, or
 * leaves it stopped. One an earlier release made looks up paths in the site
 * home, which its site user can change at any moment, so it is made again,
 * unless its image is not the recorded one: the data can be of that version.
 */
export function startInstance(name: string, domain: string, storage: InstanceStorage, paths: InstaticActionPaths, verb: "start" | "restart" = "start"): void {
  const status = containerStatuses([name]).get(name);
  if (!status) failAction(`Docker does not say what ${name} is`);
  if (otherDirs(domain, status.mounts, storage, paths)) {
    failAction(`${name} has other directories than recorded: run docker update --restart unless-stopped ${name}, then docker start ${name}`);
  }
  dropRestartPolicy(name);
  if (bindsOnly(status.mounts, pinnedDirs(domain, paths)) || storage.legacy || status.image !== recordedImage(storage)) {
    startContainer(name, domain, storage, enforceOwnership(storage, resolveOwner(domain, paths)), paths, verb);
    return;
  }
  const next = `${name}-next`;
  removeContainer(next);
  const dirs = createContainer(next, validatePort(readMeta("port", storage.metaFile!)), validateTag(readMeta("tag", storage.metaFile!)), domain, storage, paths);
  docker("stop", name);
  docker("rm", name);
  docker("rename", next, name);
  startContainer(name, domain, storage, dirs, paths);
}

/** Started by hand, a container that has the site's directories gets empty ones. */
export function startAdvice(domain: string, policy: string | null): string {
  return policy === null ? "start the site in Instatic CMS" : `run docker start ${containerName(domain)}`;
}

/** Starts the very container that ran before, also one that is not as recorded. `policy` is its own, if no unit keeps it running. */
export function startPrevious(domain: string, storage: InstanceStorage, paths: InstaticActionPaths, policy: string | null): void {
  const name = containerName(domain);
  if (!containerExists(name)) failAction(`${name} is gone; recreate ${domain} to run it from its record`);
  try {
    if (policy === null) return startInstance(name, domain, storage, paths);
    const dirs = enforceOwnership(storage, resolveOwner(domain, paths));
    docker("update", "--restart", policy, name);
    // One of its two directories can still be the site's.
    withPinnedDirs(domain, storage, dirs, paths, () => docker("start", name));
    if (containerState(name) !== "running") failAction("it ended at once");
  } catch (error) {
    failAction(`${name} did not start again: ${errorMessage(error)}; see docker logs ${name}, then ${startAdvice(domain, policy)}`);
  }
}

function containerGateway(paths: InstaticActionPaths): string {
  try {
    return ensureMailBridge({ systemdDir: paths.systemdDir, containers: true }) ?? ensureMailNetwork();
  } catch (error) {
    diagnostic(`[instatic] WARN: mail from this site cannot reach the server yet: ${errorMessage(error)}\n`);
    return ensureMailNetwork();
  }
}

function createContainer(name: string, port: number, tag: string, domain: string, storage: SnapshotSources, paths: InstaticActionPaths): BoundDirs {
  const owner = resolveOwner(domain, paths);
  // Before the storage is checked: it runs many commands, and the site user could swap a directory meanwhile.
  const gateway = containerGateway(paths);
  const env = ensureEnvFile(storage, domain);
  const dirs = enforceOwnership(storage, owner);
  const pins = pinnedDirs(domain, paths);
  makePins(domain, paths);
  const result = withPrivateFile(instanceDir(domain, paths), env, (envFile) => runCommand("docker", [
    "create",
    "--name", name,
    "--user", owner,
    "--restart", "no",
    "--label", "clp-addon=instatic",
    "--network", MAIL_NETWORK,
    "--add-host", `${MAIL_HOST}:${gateway}`,
    "-p", `127.0.0.1:${port}:${CONTAINER_PORT}`,
    "--env-file", envFile,
    // Unlike -v, refuses a missing source instead of creating it as root.
    "--mount", `type=bind,source=${pins.dataDir},target=/app/data`,
    "--mount", `type=bind,source=${pins.uploadsDir},target=/app/uploads`,
    `${REGISTRY_IMAGE}:${tag}`,
  ]));
  forwardCommandOutput(result);
  if (!result.ok) throw commandFailure("docker", result);
  if (!binds(name, pins)) failAction(`Docker did not give ${name} its site's directories`);
  return dirs;
}

/** Whether running container `name` still has its site's directories, by the paths they have now. */
function hasOwnDirs(name: string, storage: SnapshotSources, paths: InstaticActionPaths): boolean {
  const mounted = mountedDirs(name, paths);
  try {
    const now = (path: string) => withDirNoFollow(path, (fd) => inodeOf(fstatSync(fd, { bigint: true })));
    return mounted?.data === now(storage.dataDir) && mounted.uploads === now(storage.uploadsDir);
  } catch {
    return false;
  }
}

/** False when there is nothing to supervise. */
function bringUp(domain: string, paths: InstaticActionPaths): boolean {
  const name = containerName(domain);
  // The unit may have been disabled while this waited for the lock.
  if (!isSupervised(domain, paths.systemdDir) || !instanceDomains(paths, "docker").includes(domain)) return false;
  if (!containerExists(name)) return false;
  const site = panelSiteExists(domain, paths);
  if (site.ok && !site.exists) return false;
  const storage = instanceStorage(domain, paths);
  const state = containerState(name);
  const policy = ownPolicy(domain, storage, paths);
  if (policy !== null) {
    if (state !== "running") startPrevious(domain, storage, paths, policy);
    return true;
  }
  if (state === "running") {
    dropRestartPolicy(name);
    if (hasOwnDirs(name, storage, paths)) return true;
    diagnostic(`[instatic] ${name} runs with a directory that is not its site's now, so it is started again\n`);
    docker("stop", name);
  }
  startInstance(name, domain, storage, paths);
  return true;
}

/**
 * `clp-addons instatic-supervise <domain>`, which the site's systemd unit runs.
 * It fails once the container ends, and systemd runs it again. It holds the
 * site's lock only until the container is up.
 */
export async function runInstaticSupervisor(argv: string[], options?: InstaticActionOptions): Promise<number> {
  try {
    requireRoot("instatic", options?.rootUid);
    const paths = pathsFor(options);
    const [domain = "", ...rest] = argv;
    if (rest.length || normalizeIdentityHostname(domain) !== domain) failAction("usage: clp-addons instatic-supervise <domain>");
    const up = await withFileLock(join(paths.lockDir, `${domain}.lock`), 300, `another operation is still running for ${domain}`,
      async () => bringUp(domain, paths));
    if (!up) {
      diagnostic(`[instatic] nothing to keep running for ${domain}\n`);
      return 0;
    }
    const waiting = Bun.spawn(["docker", "wait", containerName(domain)], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    await waiting.exited;
    failAction(`${containerName(domain)} ended`);
  } catch (error) {
    if (error instanceof ActionCommandFailure && error.output) diagnostic(`${error.output.trimEnd()}\n`);
    return reportActionFailure("instatic", error, false);
  }
}

interface UnsettledInstance {
  domain: string;
  live: boolean;
  supervised: boolean;
  dockerRestarts: boolean;
}

/** The instances Docker still restarts, that run with no active unit, or whose unit is enabled and are not running. */
function unsettledInstances(domains: string[], paths: InstaticActionPaths): UnsettledInstance[] {
  const format = "{{.Name}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}}";
  // Docker prints the containers it has and fails for the rest.
  const listed = runCommand("docker", ["inspect", "--type", "container", "-f", format, ...domains.map(containerName)]);
  return listed.stdout.split("\n").flatMap((line) => {
    const [name = "", state = "", policy = "no"] = line.trim().split(/\s+/);
    const domain = domains.find((entry) => name === `/${containerName(entry)}`);
    if (!domain) return [];
    const live = ["running", "restarting", "paused"].includes(state);
    const supervised = isSupervised(domain, paths.systemdDir);
    const dockerRestarts = policy !== "no";
    const settled = live === supervised && (!live || unitActive(supervisorUnit(domain)) === "active");
    return dockerRestarts || !settled ? [{ domain, live, supervised, dockerRestarts }] : [];
  });
}

/**
 * Puts every instance that is meant to run under its unit, and takes Docker's
 * own restart policy from those an earlier release created. Returns how many
 * had one. An instance being worked on is left to that operation and the next repair.
 */
export function superviseInstances(options?: InstaticActionOptions): number {
  const paths = pathsFor(options);
  const domains = instanceDomains(paths, "docker");
  if (!domains.length) return 0;
  installSupervisor(paths.systemdDir);
  let migrated = 0;
  for (const { domain } of unsettledInstances(domains, paths)) {
    const lock = tryAcquireFileLockSync(join(paths.lockDir, `${domain}.lock`));
    if (!lock) continue;
    try {
      const [found] = unsettledInstances([domain], paths);
      // One with other directories is left as whoever made it wants it.
      if (!found || ownPolicy(domain, instanceStorage(domain, paths), paths) !== null) continue;
      if (found.dockerRestarts) {
        dropRestartPolicy(containerName(domain));
        migrated++;
      }
      if (found.live || found.supervised) superviseInstance(domain, paths.systemdDir);
    } catch (error) {
      diagnostic(`[instatic] WARN: ${domain} is not supervised yet: ${errorMessage(error)}\n`);
    } finally {
      lock.release();
    }
  }
  return migrated;
}

export function containerState(name: string): string {
  const result = runCommand("docker", ["inspect", "-f", "{{.State.Status}}", name]);
  return result.stdout.replace(/\s/g, "") || "absent";
}

interface ContainerStatus {
  state: string;
  /** Whether it is on the mail network, which one started before that existed is not. */
  mail: boolean;
  image: string;
  /** As Docker's JSON. */
  mounts: string;
}

export function containerStatuses(names: string[]): Map<string, ContainerStatus> {
  if (!names.length) return new Map();
  // Docker prints the containers it has and fails for the rest, which are then absent.
  const result = runCommand("docker", ["inspect", "--type", "container", "-f", `{{.Name}} {{.State.Status}} {{if index .NetworkSettings.Networks "${MAIL_NETWORK}"}}mail{{end}} {{.Config.Image}} {{json .Mounts}}`, ...names]);
  return new Map(result.stdout.split("\n").flatMap((line) => {
    const [name = "", state = "", mail = "", image = "", ...mounts] = line.split(" ");
    return name && state ? [[name.replace(/^\//, ""), { state, mail: mail === "mail", image, mounts: mounts.join(" ") }] as const] : [];
  }));
}

/** Stops container `name` for good, or for its site's rollback to start again. One that does not stop gets `policy` back, which no unit makes up for. */
export function stopContainer(name: string, policy: string | null): void {
  try {
    dropRestartPolicy(name);
    if (!runDiagnostic("docker", ["stop", name])) failAction(`Docker could not stop ${name}`);
  } catch (error) {
    if (policy !== null) runDiagnostic("docker", ["update", "--restart", policy, name]);
    throw error;
  }
}
