/**
 * An Instatic site as its own systemd unit: Instatic's server, run as the site
 * user, with nothing of the server writable but the site's data and uploads.
 * See "Running a site" in docs/decisions/instatic.md.
 */
import { existsSync, fchmodSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { ActionCommandFailure, failAction } from "../../lib/action";
import { runCommand } from "../../lib/command";
import { isRegularFile } from "../../lib/files";
import { writeFileAtomic } from "../../lib/atomic-write";
import { at, withDirNoFollow } from "../../lib/no-follow";
import {
  enforceOwnership, instanceDir, resolveOwner, runDiagnostic, secretKey, siteUserOf, type InstaticActionPaths, type SnapshotSources,
} from "./instance";
import { MAIL_ADDRESS, MAIL_HOST, writeUnit } from "./mail-bridge";
import { releasePath, SERVER } from "./release";
import { endSupervision, isSupervised, supervisorUnit, systemctl } from "./supervisor";

const PORT_WAIT_MS = 5_000;

export interface SiteRun {
  port: number;
  tag: string;
}

/** A unit of the site's own name comes before the containers' template of the same name. */
function unitFile(domain: string, paths: InstaticActionPaths): string {
  return join(paths.systemdDir, supervisorUnit(domain));
}

function envFile(domain: string, paths: InstaticActionPaths): string {
  return join(instanceDir(domain, paths), "service.env");
}

/** The site's own hosts file, so `smtp-relay` means the mail bridge to Instatic and to nothing else here. */
function hostsFile(paths: InstaticActionPaths): string {
  return join(paths.dataBaseDir, "hosts");
}

export function siteUnit(domain: string, user: string, tag: string, storage: SnapshotSources, paths: InstaticActionPaths): string {
  const release = releasePath(tag, paths);
  return `[Unit]
Description=Instatic site ${domain}
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=exec
User=${user}
WorkingDirectory=${release}
EnvironmentFile=${envFile(domain, paths)}
ExecStart=${join(release, SERVER)}
# Always: the site user can end it at any moment, also without an error.
Restart=always
RestartSec=3
TimeoutStopSec=30
LimitNOFILE=65536
LimitCORE=0
CacheDirectory=clp-instatic/${domain}
CacheDirectoryMode=0700
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
# Only its own site's home is there, and of that only its data and uploads can be changed.
ProtectHome=tmpfs
BindReadOnlyPaths=${join(paths.homeDir, user)}
InaccessiblePaths=-${join(paths.homeDir, user, ".ssh")}
ReadWritePaths=${storage.dataDir} ${storage.uploadsDir}
BindReadOnlyPaths=${hostsFile(paths)}:/etc/hosts
PrivateTmp=yes
PrivateDevices=yes
ProtectProc=invisible
ProtectControlGroups=yes
ProtectKernelModules=yes
ProtectKernelTunables=yes
ProtectKernelLogs=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
RestrictNamespaces=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
LockPersonality=yes

[Install]
WantedBy=multi-user.target
`;
}

export function siteEnvironment(domain: string, run: SiteRun, key: string, storage: SnapshotSources, paths: InstaticActionPaths): string {
  // systemd reads quotes, backslashes and line ends in here as its own syntax.
  if (!/^[\x21-\x7e]+$/.test(key) || /["'\\]/.test(key)) failAction(`the encryption key of ${domain} has characters no key has; restore the original`);
  return [
    "NODE_ENV=production",
    "HOST=127.0.0.1",
    `PORT=${run.port}`,
    `DATABASE_URL=sqlite:${join(storage.dataDir, "instatic.db")}`,
    `UPLOADS_DIR=${storage.uploadsDir}`,
    `STATIC_DIR=${join(releasePath(run.tag, paths), "dist")}`,
    // It runs programs it unpacks there, which a server's /tmp may not allow.
    `TMPDIR=${join(paths.cacheDir, domain)}`,
    `PUBLIC_ORIGIN=https://${domain}`,
    `VITE_ALLOWED_ORIGIN=https://${domain}`,
    // Its SMTP connector may then name the mail bridge, a private address.
    "MAIL_ALLOW_PRIVATE_HOSTS=1",
    `INSTATIC_SECRET_KEY=${key}`,
    "",
  ].join("\n");
}

/** Whatever answers on the site's port next has to be the site. */
async function requireFreePort(port: number): Promise<void> {
  for (const until = Date.now() + PORT_WAIT_MS; ;) {
    const listening = runCommand("ss", ["-ltnH", `sport = :${port}`]);
    if (listening.ok && !listening.stdout.trim()) return;
    if (Date.now() > until) failAction(listening.ok ? `something else is listening on port ${port}` : "could not see which ports are in use");
    await Bun.sleep(250);
  }
}

/** The two directories above the data are root's, and the site user has to pass them. A container had the data mounted without them. */
function openWay(storage: SnapshotSources, owner: string): void {
  const above = dirname(storage.dataDir);
  for (const path of [dirname(above), above]) {
    withDirNoFollow(path, (dir) => {
      if (!runDiagnostic("chown", ["-h", `root:${owner.split(":")[1]}`, at(dir, ".")])) throw new ActionCommandFailure("chown");
      fchmodSync(dir, 0o750);
    });
  }
}

/** Makes `run` what the site's unit starts. Whether it starts by itself after a reboot stays as it was. */
export function installSite(domain: string, run: SiteRun, storage: SnapshotSources, paths: InstaticActionPaths): void {
  const owner = resolveOwner(domain, paths);
  const user = siteUserOf(domain, paths)!;
  const environment = siteEnvironment(domain, run, secretKey(storage.envFile), storage, paths);
  if (!isRegularFile(join(releasePath(run.tag, paths), SERVER))) failAction(`Instatic ${run.tag} is not on this server; recreate ${domain}`);
  enforceOwnership(storage, owner);
  openWay(storage, owner);
  writeFileAtomic(hostsFile(paths), `127.0.0.1 localhost\n::1 localhost\n${MAIL_ADDRESS} ${MAIL_HOST}\n`, { mode: 0o644 });
  writeFileAtomic(envFile(domain, paths), environment, { mode: 0o600 });
  const supervised = isSupervised(domain, paths.systemdDir);
  const written = writeUnit(unitFile(domain, paths), siteUnit(domain, user, run.tag, storage, paths));
  // Also for one a killed job wrote, which systemd has not read.
  systemctl("daemon-reload");
  if (written) {
    // It was enabled by the containers' template, which this file now stands in for.
    if (supervised) systemctl("reenable", supervisorUnit(domain));
  }
}

/** Whether version `tag` is what the site's own unit starts. */
export function unitRuns(domain: string, tag: string, paths: InstaticActionPaths): boolean {
  const file = unitFile(domain, paths);
  return existsSync(file) && readFileSync(file, "utf8").includes(`\nExecStart=${join(releasePath(tag, paths), SERVER)}\n`);
}

/** Starts the site at `run`. What ran it before has to be stopped, and its port free. */
export async function startSite(domain: string, run: SiteRun, storage: SnapshotSources, paths: InstaticActionPaths): Promise<void> {
  installSite(domain, run, storage, paths);
  await requireFreePort(run.port);
  systemctl("start", supervisorUnit(domain));
}

/** Stops the site and takes out its unit, its environment and what it unpacked; its data stays. */
export function removeSite(domain: string, paths: InstaticActionPaths): void {
  if (existsSync(unitFile(domain, paths))) {
    endSupervision(domain, paths.systemdDir);
    rmSync(unitFile(domain, paths));
    systemctl("daemon-reload");
  }
  rmSync(envFile(domain, paths), { force: true });
  rmSync(join(paths.cacheDir, domain), { recursive: true, force: true });
}

/** Each site's state in the words the dashboard has: running, restarting or exited. */
export function siteStates(domains: string[]): Map<string, string> {
  if (!domains.length) return new Map();
  const shown = runCommand("systemctl", ["show", "-p", "Id", "-p", "ActiveState", ...domains.map(supervisorUnit)]);
  const states = new Map(shown.stdout.split(/\n\s*\n/).map((block) => {
    const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(block)?.[1] ?? "";
    return [field("Id"), field("ActiveState")] as const;
  }));
  return new Map(domains.map((domain) => {
    const state = states.get(supervisorUnit(domain)) ?? "";
    return [domain, state === "active" ? "running" : /^(?:activating|reloading|deactivating)$/.test(state) ? "restarting" : "exited"] as const;
  }));
}

export function siteState(domain: string): string {
  return siteStates([domain]).get(domain)!;
}

/** How often systemd has started the site again since it was last asked to. */
export function siteRestarts(domain: string): number {
  return Number(runCommand("systemctl", ["show", "-p", "NRestarts", "--value", supervisorUnit(domain)]).stdout.trim()) || 0;
}

export function siteLogs(domain: string): string {
  const shown = runCommand("journalctl", ["--no-pager", "-o", "cat", "-n", "200", "-u", supervisorUnit(domain)]);
  return (shown.stdout || shown.stderr).trimEnd();
}
