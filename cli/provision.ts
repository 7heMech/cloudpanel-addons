import { errorMessage } from "../lib/errors";
import { unitActive } from "../lib/systemd";
import { formatPanelIdentity, panelIdentityFromVhost } from "../lib/panel-identity";
import { writeFileAtomic } from "../lib/atomic-write";
import {
  chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ANCHOR_SERVICE, CLI_BIN, DISTRO_NGINX_SITES_DIR, NEW_SITES_PATH, NEW_SITES_SERVICE, CERTIFICATES_PATH,
  CERTIFICATES_SERVICE, NGINX_CERTIFICATES_DIR, FIREWALL_PATH, FIREWALL_SERVICE, UFW_RULE_FILES, NEW_SITE_ROWS_PATH,
  PANEL_DB_DIR, CONFIG_DIR, LIBEXEC_DIR, INSTATIC_BACKUP_CRON, LEGACY_UNITS, AUTH_SERVICE_UNIT, AUTH_SOCKET_PATH,
  AUTH_SOCKET_UNIT, CLOUDFLARE_STATE_DIR, LOCK_DIR, MANAGER_UNIT, PANEL_GROUP, PANEL_USER, RECONCILE_PATH, RECONCILE_SERVICE,
  RECONCILE_TIMER, SERVICE_GROUP, SERVICE_USER, SESSION_DIR, SHARED_GROUP, SOCKET_DIR, STATE_DIR, SOCKET_PATH,
  SYSTEMD_DIR, PANEL_IDENTITY_PATH, NGINX_GLOBAL_SETTINGS, CLOUDFLARE_IPS_PATH, APT_UPGRADE_DROPIN, UPDATE_MOTD_DIR,
  MAINTENANCE_INCLUDE_PATH,
} from "../lib/paths";
import { enabledAddons, templateWatchPaths } from "../addons/catalog";
import { type AddonSpec } from "../lib/addon-definition";
import { findMasterVhost, panelVhostWatchPath } from "./inject";
import { panelUserUid } from "../lib/sso-auth";
import { PANEL_CUSTOM_DOMAIN_VHOST } from "../lib/panel-custom-domain";
import { fatal, log } from "../lib/log";
import { run, tryRun } from "../lib/command";
import { groupGid, passwdGid, passwdUid } from "../lib/unix-ids";

const BACKUP_DIR = "/var/backups/clp-addons";

function instaticBackupCron(): string {
  return `# Instatic recovery snapshots for CloudPanel Remote Backups.
# Adjust this schedule to precede your Remote Backup schedule.
# CloudPanel's 04:15 create_backup.sh backs up the panel application itself.
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
30 3 * * * root ${CLI_BIN} action instatic backup
`;
}

/** Returns true when the cron file was created or removed by this call. */
export function reconcileInstaticBackupCron(enabled: boolean, path = INSTATIC_BACKUP_CRON): boolean {
  const present = existsSync(path);
  if (!enabled) {
    if (!present) return false;
    rmSync(path, { force: true });
    return true;
  }
  // Preserve an operator's schedule across update/repair.
  if (present) return false;
  writeFileAtomic(path, instaticBackupCron(), { mode: 0o644, createParent: true });
  return true;
}
interface ProvisionCommandRunner {
  run(command: string, args: string[]): string;
  tryRun(command: string, args: string[]): { ok: boolean; out: string };
}

interface DirectoryOperations {
  mkdir(path: string, options: { recursive: true }): void;
  exists(path: string): boolean;
  chmod(path: string, mode: number): void;
  chown(path: string, uid: number, gid: number): void;
}

const directoryOperations: DirectoryOperations = {
  mkdir: (path, options) => { mkdirSync(path, options); },
  exists: existsSync,
  chmod: (path, mode) => { chmodSync(path, mode); },
  chown: (path, uid, gid) => { chownSync(path, uid, gid); },
};

/**
 * Who may own the panel vhost we read the identity from, and inject the proxy
 * into.
 *
 * On the CloudPanel layout the panel owns its whole Nginx tree, config root
 * included, so requiring root would make the installer refuse every current
 * CloudPanel. Requiring it would also buy nothing: the panel user is already
 * inside this project's trust boundary, since the manager socket is group
 * `clp` mode 0660 so the panel can reach the daemon without going through
 * Nginx, and the session files `action auth` trusts are panel-owned, so the
 * panel user can mint a session that comes back ROLE_ADMIN. What is worth
 * refusing is a vhost any local user can rewrite.
 */
export function vhostOwnerAccepted(uid: number, mode: number, panelUid = panelUserUid()): boolean {
  if ((mode & 0o002) !== 0) return false;
  if (uid === 0) return true;
  return panelUid !== null && uid === panelUid;
}

function ensurePanelIdentity(quiet = false): void {
  const vhostPath = findMasterVhost();
  if (!vhostPath) fatal("CloudPanel master vhost was not found; refusing to install privileged actions");

  let content: string;
  let trustedOwner = false;
  let panelOwned = false;
  try {
    const stat = statSync(vhostPath);
    trustedOwner = stat.isFile() && vhostOwnerAccepted(stat.uid, stat.mode);
    panelOwned = stat.uid !== 0;
    content = readFileSync(vhostPath, "utf-8");
  } catch {
    fatal(`CloudPanel master vhost could not be read: ${vhostPath}`);
  }
  if (!trustedOwner) {
    fatal(`CloudPanel master vhost must be owned by root or ${PANEL_USER} and not world-writable: ${vhostPath}`);
  }
  if (panelOwned && !quiet) {
    log.warn(`${vhostPath} is owned by ${PANEL_USER}, not root: the panel can rewrite the /addons/ proxy at any time, and reconciliation is what restores it`);
  }

  const identity = panelIdentityFromVhost(content);
  if (!identity) {
    fatal(`CloudPanel master vhost has no valid panel identity: ${vhostPath}`);
  }

  writeManaged(PANEL_IDENTITY_PATH, formatPanelIdentity(identity), 0o600, 0);
  if (!quiet) log.ok(`panel identity recorded from ${vhostPath}`);
}

function groupNames(output: string): Set<string> {
  return new Set(output.trim().split(/\s+/).filter(Boolean));
}

function dockerGroupHasUser(output: string): boolean {
  const members = output.trim().split(":")[3] ?? "";
  return members.split(",").map((member) => member.trim()).includes(SERVICE_USER);
}

function enforceNoDockerMembership(commands: ProvisionCommandRunner): void {
  const docker = commands.tryRun("getent", ["group", "docker"]);
  if (!docker.ok) return;

  const before = commands.tryRun("id", ["-nG", SERVICE_USER]);
  if (!before.ok) {
    fatal(`could not inspect ${SERVICE_USER} group membership; refusing to continue`);
  }
  if (!groupNames(before.out).has("docker")) return;

  const primary = commands.tryRun("id", ["-gn", SERVICE_USER]);
  if (!primary.ok) {
    fatal(`could not inspect ${SERVICE_USER}'s primary group; refusing to continue`);
  }

  if (primary.out.trim() === "docker") {
    const moved = commands.tryRun("usermod", ["--gid", SERVICE_GROUP, SERVICE_USER]);
    if (!moved.ok) {
      fatal(`could not move ${SERVICE_USER} to its dedicated primary group: ${moved.out || "usermod failed"}`);
    }
  }

  if (dockerGroupHasUser(docker.out)) {
    const removed = commands.tryRun("gpasswd", ["--delete", SERVICE_USER, "docker"]);
    if (!removed.ok) {
      fatal(`could not remove ${SERVICE_USER} from the docker group: ${removed.out || "gpasswd failed"}`);
    }
  }

  const after = commands.tryRun("id", ["-nG", SERVICE_USER]);
  if (!after.ok || groupNames(after.out).has("docker")) {
    fatal(`security invariant failed: ${SERVICE_USER} is still a member of the docker group`);
  }
}

const DOCKER_INSTALL_SCRIPT_URL = "https://get.docker.com";

/**
 * The installer prints nothing until it is finished, which is minutes on a
 * fresh host and reads as a hung job in the panel's progress view. The lines
 * here are what that wait is spent on, and the captured output follows so the
 * log says which packages arrived.
 */
function installDocker(commands: ProvisionCommandRunner): void {
  const tmpDir = mkdtempSync(join(tmpdir(), "clp-addons-docker-"));
  try {
    const script = join(tmpDir, "get-docker.sh");
    log.step(`downloading Docker's own installer from ${DOCKER_INSTALL_SCRIPT_URL}`);
    const download = commands.tryRun("curl", ["-fsSL", DOCKER_INSTALL_SCRIPT_URL, "-o", script]);
    if (!download.ok) fatal(`could not download Docker: ${download.out || "curl failed"}`);
    log.step("running get-docker.sh: it adds Docker's apt repository and installs Docker Engine,");
    log.plain("  the CLI, containerd and the compose plugin. This takes a few minutes on a fresh");
    log.plain("  server, and prints nothing until apt is done.");
    const install = commands.tryRun("sh", [script]);
    if (!install.ok) fatal(`Docker installation failed: ${install.out || "get-docker.sh failed"}`);
    if (install.out) log.plain(install.out);
    const version = commands.tryRun("docker", ["--version"]);
    if (version.ok && version.out) log.ok(version.out);
    // Not fatal: `systemctl enable --now docker` below is what decides whether
    // this install produced a usable daemon, and it says so itself.
    else log.warn(`Docker installed, but 'docker --version' did not answer: ${version.out || "no output"}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Runs before an enable or install touches any addon state. Postfix is set up
 * as a local queue and authenticated outbound relay, not as a listening mail
 * service for customer sites.
 */
export function ensureRequiredUnits(
  spec: AddonSpec,
  commands: ProvisionCommandRunner = { run, tryRun },
): void {
  for (const unit of spec.requiresUnits ?? []) {
    const active = commands.tryRun("systemctl", ["is-active", unit]).ok;
    if (active && unit !== "postfix") continue;
    if (unit === "postfix") {
      const loadState = active ? null : commands.tryRun("systemctl", ["show", "postfix", "--property=LoadState", "--value"]);
      const fresh = loadState !== null && loadState.out.trim() !== "loaded";
      const modules = commands.tryRun("dpkg-query", ["-W", "-f=${Status}", "libsasl2-modules"]);
      if (fresh || !modules.ok || modules.out.trim() !== "install ok installed") {
        log.step("installing Postfix and its SMTP authentication modules");
        const packages = fresh ? ["postfix", "libsasl2-modules"] : ["libsasl2-modules"];
        const install = commands.tryRun("env", ["DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", ...packages]);
        if (!install.ok) fatal(`Postfix SMTP authentication modules could not be installed: ${install.out || "apt-get failed"}`);
      }
      const installedModules = commands.tryRun("dpkg-query", ["-W", "-f=${Status}", "libsasl2-modules"]);
      if (!installedModules.ok || installedModules.out.trim() !== "install ok installed") {
        fatal("Postfix SMTP authentication requires the libsasl2-modules package");
      }
      const clients = commands.tryRun("postconf", ["-A"]);
      if (!clients.ok || !clients.out.split(/\s+/).includes("cyrus")) {
        fatal("Postfix SMTP client lacks Cyrus SASL support; install a Postfix build with Cyrus SASL client support");
      }
      const saslType = commands.tryRun("postconf", ["-h", "smtp_sasl_type"]);
      if (!saslType.ok || saslType.out.trim() !== "cyrus") {
        fatal("Postfix smtp_sasl_type must be cyrus for authenticated SMTP relay");
      }
      if (fresh) {
        const outboundOnly = commands.tryRun("postconf", ["-e", "inet_interfaces=loopback-only"]);
        if (!outboundOnly.ok) fatal(`Postfix could not be limited to local submissions: ${outboundOnly.out || "postconf failed"}`);
        if (!commands.tryRun("systemctl", ["restart", "postfix"]).ok) {
          fatal("Postfix could not be restarted on the loopback interface");
        }
      }
      if (!active && !commands.tryRun("systemctl", ["enable", "--now", "postfix"]).ok) {
        fatal("Postfix could not be started");
      }
      log.ok("Postfix and SMTP authentication ready");
      continue;
    }
    if (unit !== "docker") {
      fatal(`${unit} is not active; install and start it before enabling ${spec.name}`);
    }
    // `which docker` would pass for an orphaned CLI with no daemon behind
    // it -- the unit's load state is what actually decides whether
    // `enable --now` below has anything to start.
    const loadState = commands.tryRun("systemctl", ["show", "docker", "--property=LoadState", "--value"]);
    if (loadState.out.trim() !== "loaded") {
      log.step(`Docker is not installed on this server; ${spec.name} needs it to run containers`);
      installDocker(commands);
    }
    log.step("enabling and starting the docker service");
    if (!commands.tryRun("systemctl", ["enable", "--now", "docker"]).ok) {
      fatal("docker is not active; installing it did not bring the service up");
    }
    log.ok("Docker installed and started");
  }
}

/**
 * Whether the local account files already show everything `ensureServiceUser`
 * sets up. Anything else, such as an account another NSS source serves, gets
 * the full check.
 */
export function serviceAccountReady(etc = "/etc"): boolean {
  const entry = (file: string, name: string) =>
    readFileSync(`${etc}/${file}`, "utf8").split("\n").find((line) => line.startsWith(`${name}:`))?.split(":");
  const lists = (group: string[] | undefined) => (group?.[3] ?? "").split(",").includes(SERVICE_USER);
  try {
    const user = entry("passwd", SERVICE_USER);
    const docker = entry("group", "docker");
    return user?.[6] === "/usr/sbin/nologin"
      && /^[!*]/.test(entry("shadow", SERVICE_USER)?.[1] ?? "")
      && entry("group", SERVICE_GROUP) !== undefined
      && lists(entry("group", PANEL_GROUP))
      && !lists(docker) && docker?.[2] !== user[3];
  } catch {
    return false;
  }
}

export function ensureServiceUser(quiet = false, runner?: ProvisionCommandRunner): void {
  if (!runner && serviceAccountReady()) return;
  const commands = runner ?? { run, tryRun };
  const userExists = commands.tryRun("id", ["-u", SERVICE_USER]).ok;
  if (!userExists) {
    const userArgs = ["--system", "--no-create-home", "--shell", "/usr/sbin/nologin"];
    if (commands.tryRun("getent", ["group", SERVICE_GROUP]).ok) userArgs.push("--gid", SERVICE_GROUP);
    else userArgs.push("--user-group");
    userArgs.push(SERVICE_USER);
    commands.run("useradd", userArgs);
    if (!quiet) log.ok(`created system user ${SERVICE_USER}`);
  }
  if (!commands.tryRun("getent", ["group", SERVICE_GROUP]).ok) {
    commands.run("groupadd", ["--system", SERVICE_GROUP]);
  }

  const passwd = commands.tryRun("getent", ["passwd", SERVICE_USER]).out.split(":");
  if (passwd[6] !== "/usr/sbin/nologin") {
    commands.run("usermod", ["--shell", "/usr/sbin/nologin", SERVICE_USER]);
  }
  const status = commands.tryRun("passwd", ["-S", SERVICE_USER]).out.split(/\s+/);
  if (status[1] !== "L") commands.tryRun("passwd", ["-l", SERVICE_USER]);

  enforceNoDockerMembership(commands);

  if (!commands.tryRun("getent", ["group", PANEL_GROUP]).ok) {
    fatal(`CloudPanel group '${PANEL_GROUP}' was not found`);
  }
  const groups = [...groupNames(commands.tryRun("id", ["-nG", SERVICE_USER]).out)];
  if (!groups.includes(PANEL_GROUP)) {
    commands.run("usermod", ["-aG", PANEL_GROUP, SERVICE_USER]);
    if (!quiet) log.ok(`added ${SERVICE_USER} to ${PANEL_GROUP}`);
  }
}

/** From the local account file, or from NSS for an account kept elsewhere. */
function accountId(database: "passwd" | "group", name: string, runner?: ProvisionCommandRunner): number | null {
  const local = runner ? null : database === "passwd" ? passwdUid(name) : groupGid(name);
  if (local !== null) return local;
  const found = (runner ?? { tryRun }).tryRun("getent", [database, name]);
  const id = Number.parseInt(found.out.split(":")[2] ?? "", 10);
  return found.ok && Number.isInteger(id) ? id : null;
}

/**
 * A fresh install commonly has no live session file. The root helper checks
 * each request's regular-file, owner, size and expiry safeguards; this does
 * not expect the daemon to read the 0600 session files through its
 * supplementary group. Root traverses 0700, 0750 and 0755 directories alike,
 * so CloudPanel's permissions and live sessions are left untouched.
 */
export function ensurePanelSessionReadable(
  runner?: ProvisionCommandRunner,
  sessionDir = SESSION_DIR,
  expectedUid?: number,
  expectedGid?: number,
): void {
  let directory: ReturnType<typeof lstatSync>;
  try {
    directory = lstatSync(sessionDir);
  } catch {
    fatal(`CloudPanel session directory is missing or unreadable: ${sessionDir}`);
  }
  if (directory.isSymbolicLink() || !directory.isDirectory()) {
    fatal(`CloudPanel session path is not a regular directory: ${sessionDir}`);
  }

  const uid = expectedUid ?? accountId("passwd", PANEL_USER, runner);
  const gid = expectedGid ?? accountId("group", PANEL_GROUP, runner);
  if (uid === null || gid === null) {
    fatal(`could not resolve the ${PANEL_GROUP} owner required for CloudPanel sessions`);
  }
  const trustedOwner = directory.uid === uid || directory.uid === 0;
  const untrustedGroupWrite = (directory.mode & 0o020) !== 0 && directory.gid !== gid && directory.gid !== 0;
  if (!trustedOwner || untrustedGroupWrite || (directory.mode & 0o002) !== 0) {
    const mode = (directory.mode & 0o7777).toString(8).padStart(4, "0");
    fatal(`CloudPanel session directory must be owned by root or ${PANEL_USER} and writable only by root or ${PANEL_GROUP}: ${sessionDir} (found ${directory.uid}:${directory.gid} mode ${mode})`);
  }
}

export function ensureAuthHelperReady(
  commands: ProvisionCommandRunner = { run, tryRun },
  helperPath = CLI_BIN,
): void {
  let helper: ReturnType<typeof lstatSync>;
  try {
    helper = lstatSync(helperPath);
  } catch {
    fatal(`CloudPanel auth helper is missing: ${helperPath}`);
  }
  if (!helper.isFile() || helper.uid !== 0 || (helper.mode & 0o022) !== 0 || (helper.mode & 0o111) === 0) {
    fatal(`CloudPanel auth helper is not a root-owned, non-writable executable: ${helperPath}`);
  }
  const probe = commands.tryRun(helperPath, ["action", "auth"]);
  if (!probe.ok || probe.out.trim() !== '{"valid":false}') {
    fatal(`CloudPanel auth helper failed its invalid-session probe: ${helperPath}`);
  }
}

export function warnIfPanelSessionUnreadable(
  commands?: ProvisionCommandRunner,
  sessionDir = SESSION_DIR,
  expectedUid?: number,
  expectedGid?: number,
): void {
  try {
    ensurePanelSessionReadable(commands, sessionDir, expectedUid, expectedGid);
  } catch (error) {
    const message = errorMessage(error);
    log.warn(`panel session check failed, continuing without it: ${message}`);
  }
}

export function ensureDirs(
  specs: AddonSpec[] = [],
  verifySession = false,
  runner?: ProvisionCommandRunner,
  fs: DirectoryOperations = directoryOperations,
): void {
  const ids = new Map<string, number>();
  const resolve = (flag: "-u" | "-g", name: string): number => {
    const key = `${flag}${name}`;
    const cached = ids.get(key);
    if (cached !== undefined) return cached;
    const local = runner ? null : flag === "-u" ? passwdUid(name) : passwdGid(name);
    const value = local ?? Number.parseInt((runner ?? { run }).run("id", [flag, name]).trim(), 10);
    if (!Number.isInteger(value) || value < 0) fatal(`could not resolve ${name} to a numeric id`);
    ids.set(key, value);
    return value;
  };

  const managerDir = `${STATE_DIR}/manager`;
  for (const path of [LIBEXEC_DIR, CONFIG_DIR, STATE_DIR, managerDir, CLOUDFLARE_STATE_DIR, LOCK_DIR, SOCKET_DIR, BACKUP_DIR]) {
    fs.mkdir(path, { recursive: true });
  }
  for (const spec of specs) fs.mkdir(spec.stateDir, { recursive: true });

  const root = 0;
  fs.chown(LIBEXEC_DIR, root, root);
  fs.chmod(LIBEXEC_DIR, 0o755);
  fs.chown(CONFIG_DIR, root, root);
  fs.chmod(CONFIG_DIR, 0o755);
  fs.chown(STATE_DIR, root, resolve("-g", SHARED_GROUP));
  // An addon whose state directory Nginx workers traverse needs them to pass
  // through this one too; listing stays closed.
  fs.chmod(STATE_DIR, specs.some((spec) => (spec.stateDirMode ?? 0o750) & 0o001) ? 0o751 : 0o750);
  // Manager state holds access.json (0640 root:clp-addons), readable by the manager process.
  fs.chown(managerDir, root, resolve("-g", SHARED_GROUP));
  fs.chmod(managerDir, 0o750);
  fs.chown(CLOUDFLARE_STATE_DIR, root, root);
  fs.chmod(CLOUDFLARE_STATE_DIR, 0o700);
  fs.chown(SOCKET_DIR, resolve("-u", SERVICE_USER), resolve("-g", SERVICE_GROUP));
  fs.chmod(SOCKET_DIR, 0o755);
  fs.chown(BACKUP_DIR, root, root);
  fs.chmod(BACKUP_DIR, 0o755);
  for (const spec of specs) {
    fs.chown(spec.stateDir, root, root);
    fs.chmod(spec.stateDir, spec.stateDirMode ?? 0o750);
  }

  const snapshot = `${STATE_DIR}/snapshot.json`;
  if (fs.exists(snapshot)) {
    try {
      rmSync(snapshot, { force: true });
    } catch {}
  }
  if (verifySession) ensurePanelSessionReadable(runner);
}

export function hardenBackups(spec: AddonSpec, quiet = false): void {
  const dir = `/var/backups/clp-addons/${spec.name}`;
  if (!existsSync(dir)) return;

  let changed = 0;
  const fix = (path: string, mode: number) => {
    if ((statSync(path).mode & 0o777) === mode) return;
    chmodSync(path, mode);
    changed++;
  };
  fix(dir, 0o700);
  for (const entry of readdirSync(dir)) {
    const path = `${dir}/${entry}`;
    if (statSync(path).isFile()) fix(path, 0o600);
  }
  if (changed && !quiet) log.ok(`${dir}: tightened ${changed} path(s)`);
}

/**
 * Record who the panel is: the root action binary reads this to refuse
 * operating on the panel's own hostname.
 */
export function reconcilePanelIdentity(quiet = false, specs: AddonSpec[] = enabledAddons()): void {
  if (specs.length > 0) {
    ensurePanelIdentity(quiet);
  } else {
    rmSync(PANEL_IDENTITY_PATH, { force: true });
  }
  if (!quiet) log.ok("panel identity reconciled; the manager dispatches via the root gateway and holds no sudo rule");
}

function configBody(spec: AddonSpec): string {
  return `# clp-addons: ${spec.name}\nRUN_AS=${SERVICE_USER}\n`;
}

export function writeConfig(spec: AddonSpec, force = false): void {
  const body = configBody(spec);
  if (existsSync(spec.configFile) && !force) {
    if (readFileSync(spec.configFile, "utf-8") === body) return;
    writeFileAtomic(`${spec.configFile}.new`, body, { mode: 0o640, createParent: true });
    log.warn(`${spec.configFile} differs; wrote the managed defaults to .new`);
    return;
  }
  const gid = groupGid(SERVICE_GROUP);
  if (gid !== null) writeManaged(spec.configFile, body, 0o640, gid);
  else {
    writeFileAtomic(spec.configFile, body, { mode: 0o640, createParent: true });
    run("chown", [`root:${SERVICE_GROUP}`, spec.configFile]);
  }
  rmSync(`${spec.configFile}.new`, { force: true });
}

export function serviceUnit(specs: AddonSpec[]): string {
  const dependencies = [...new Set(specs.flatMap((spec) => spec.requiresUnits ?? []))];
  const after = ["network-online.target", AUTH_SOCKET_UNIT, ...dependencies.map((unit) => `${unit}.service`)];
  // The manager writes only its socket: every other change goes through the root
  // gateway, outside this namespace. A path listed here undoes ProtectSystem=
  // and ProtectHome= for it, and one missing after a reboot, such as
  // /run/lock/clp-addons, stops the service from starting.
  return `[Unit]
Description=CloudPanel Addons manager
After=${after.join(" ")}
Wants=${after.join(" ")}

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
SupplementaryGroups=${PANEL_GROUP}
RuntimeDirectory=clp-addons
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
ProtectSystem=full
ProtectHome=read-only
PrivateTmp=yes
ProtectKernelTunables=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
NoNewPrivileges=yes
ReadWritePaths=/run/clp-addons
ExecStart=/usr/local/bin/clp-addons serve
Restart=always
RestartSec=5
UMask=0007

[Install]
WantedBy=multi-user.target
`;
}

/**
 * The root side of session authentication, as systemd units rather than sudo.
 *
 * The manager is sandboxed with RestrictAddressFamilies= and
 * ProtectKernelTunables=, each of which implies NoNewPrivileges=yes, and
 * systemd does not let a unit turn that back off. Under NoNewPrivileges sudo
 * cannot escalate at all, so the daemon could never call the helper that way
 * without giving up its own sandbox.
 *
 * Socket activation inverts it: the manager connects as itself, and systemd
 * passes the listening socket to the resident root gateway with Accept=no.
 * The socket creates its parent directory before the manager takes ownership
 * through RuntimeDirectory; it must not independently manage that directory's
 * ownership or lifetime.
 */
export function authUnits(): { socket: string; service: string } {
  return {
    socket: `[Unit]
Description=CloudPanel Addons session authentication socket

[Socket]
ListenStream=${AUTH_SOCKET_PATH}
SocketUser=root
SocketGroup=${SERVICE_GROUP}
SocketMode=0660
Accept=no
DirectoryMode=0755

[Install]
WantedBy=sockets.target
`,
    service: `[Unit]
Description=CloudPanel Addons root gateway daemon
Requires=${AUTH_SOCKET_UNIT}
After=${AUTH_SOCKET_UNIT}

[Service]
Type=simple
ExecStart=${CLI_BIN} action auth
StandardError=journal
TimeoutStartSec=10
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target
`,
  };
}

export function reconcileUnits(): { service: string; timer: string; path: string; anchor: string } {
  return {
    service: `[Unit]
Description=CloudPanel Addons reconciliation
After=network.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/clp-addons repair --quiet
`,
    timer: `[Unit]
Description=CloudPanel Addons periodic reconciliation

[Timer]
OnCalendar=*:0/15
Persistent=true
RandomizedDelaySec=30

[Install]
WantedBy=timers.target
`,
    path: `[Unit]
Description=CloudPanel Addons configuration watcher

[Path]
${reconcileWatchPaths().map((path) => `PathChanged=${path}`).join("\n")}
Unit=${ANCHOR_SERVICE}

[Install]
WantedBy=paths.target
`,
    // The delay lets CloudPanel commit a new site's row after creating its vhost.
    anchor: `[Unit]
Description=CloudPanel Addons template reconciliation

[Service]
Type=oneshot
ExecStartPre=/bin/sleep 2
ExecStart=/usr/local/bin/clp-addons repair --anchors-only --quiet
`,
  };
}

/**
 * New sites need DNS and SMTP Relay quickly: DNS before automatic SSL asks for
 * a certificate, and SMTP because a site's login is refused any sender but its
 * bare name until the sender map lists it. CloudPanel writes a vhost for every
 * new site and commits its row afterwards, later still when its database is
 * busy. The vhost wakes the service; while a vhost and the rows disagree, or
 * an addon waits for a later step of a new site, `sync-sites` starts the
 * second path unit, which wakes it on every write to the panel database (see
 * `cli/new-sites.ts`). A write that adds or removes no site runs no hook.
 *
 * The rows watcher can start the service several times in a few seconds on a
 * busy panel, and systemd's default start limit would then fail the unit and
 * the watcher with it, so the service has none: each start is a read of the
 * database, and a path unit cannot start a service that is still running.
 */
function newSiteUnits(): { service: string; path: string; rows: string } {
  return {
    service: `[Unit]
Description=Apply addons to new CloudPanel sites
StartLimitIntervalSec=0

[Service]
Type=oneshot
TimeoutStartSec=15min
ExecStart=${CLI_BIN} sync-sites
`,
    path: `[Unit]
Description=Watch for new CloudPanel sites

[Path]
PathChanged=${DISTRO_NGINX_SITES_DIR}
Unit=${NEW_SITES_SERVICE}

[Install]
WantedBy=paths.target
`,
    rows: `[Unit]
Description=Watch for the rows of new CloudPanel sites

[Path]
PathChanged=${PANEL_DB_DIR}
Unit=${NEW_SITES_SERVICE}
`,
  };
}

/**
 * A site's certificate is a step of its creation too: whatever waits on its
 * HTTPS can act when CloudPanel writes it. Kept apart from the new-site watcher
 * because a certificate changes no domain, so `sync-sites` would run no hook for
 * it, and a path that changes while its service runs starts nothing. This one
 * is quick; it runs again three seconds later because the key and the
 * certificate are separate writes.
 */
export function certificateUnits(): { service: string; path: string } {
  return {
    service: `[Unit]
Description=Apply addons to new CloudPanel certificates

[Service]
Type=oneshot
TimeoutStartSec=5min
ExecStart=-${CLI_BIN} sync-certificates
ExecStart=/bin/sleep 3
ExecStart=${CLI_BIN} sync-certificates
`,
    path: `[Unit]
Description=Watch for new CloudPanel certificates

[Path]
PathChanged=${NGINX_CERTIFICATES_DIR}
Unit=${CERTIFICATES_SERVICE}

[Install]
WantedBy=paths.target
`,
  };
}

/**
 * CloudPanel's Firewall page rebuilds ufw from its own table on every change,
 * with `ufw reset` first. The service waits for the rebuild to settle itself;
 * see `addons/firewall/protocols.ts`.
 */
export function firewallUnits(): { service: string; path: string } {
  return {
    service: `[Unit]
Description=Apply addons to CloudPanel's firewall rules
StartLimitIntervalSec=0

[Service]
Type=oneshot
TimeoutStartSec=5min
ExecStart=${CLI_BIN} sync-firewall
`,
    path: `[Unit]
Description=Watch CloudPanel's firewall rules

[Path]
${UFW_RULE_FILES.map((path) => `PathChanged=${path}`).join("\n")}
Unit=${FIREWALL_SERVICE}

[Install]
WantedBy=paths.target
`,
  };
}

/**
 * CloudPanel's upgrades replace the SSH login message. The Cloudflare range
 * directory is watched as well as the file, for atomic replacements of the IP
 * list.
 */
function reconcileWatchPaths(): string[] {
  const vhost = panelVhostWatchPath();
  return [
    // A directory sees files come and go; CloudPanel rewrites the custom domain's vhost in place.
    ...templateWatchPaths(), ...(vhost ? [vhost] : []), DISTRO_NGINX_SITES_DIR, PANEL_CUSTOM_DOMAIN_VHOST,
    NGINX_GLOBAL_SETTINGS, MAINTENANCE_INCLUDE_PATH,
    CLOUDFLARE_IPS_PATH, dirname(CLOUDFLARE_IPS_PATH), UPDATE_MOTD_DIR,
  ];
}

/**
 * A toggle that changed no definition should reload nothing and restart
 * nothing, and one that only added the new-site watcher should start that
 * watcher and leave the armed reconcile timer and the auth socket alone.
 */
export interface UnitChanges {
  /** The manager unit's own text differs, so its next start will differ. */
  manager: boolean;
  /** Any shared reconcile/anchor definition was written differently. */
  reconcile: boolean;
  /** The shared new-site watcher was added or removed by this pass. */
  newSites: "added" | "removed" | null;
  /** The shared certificate watcher was added or removed by this pass. */
  certificates: "added" | "removed" | null;
  /** The firewall watcher was added or removed by this pass. */
  firewall: "added" | "removed" | null;
  /** The auth socket or service definition differs. */
  auth: boolean;
  /** The Instatic backup cron file was created or removed. */
  cron: boolean;
  /** Any managed systemd definition was created, changed or removed. */
  systemd: boolean;
}

/**
 * Content alone is not enough: a unit left group-writable, or replaced by a
 * symlink to a file that happens to hold the right text, must not survive
 * repair. Several managed units carry no `User=`, so systemd runs what they
 * name as root.
 */
function managedFileIntact(path: string, body: string, mode: number, gid?: number): boolean {
  try {
    const info = lstatSync(path);
    if (!info.isFile()) return false;
    if ((info.mode & 0o7777) !== mode) return false;
    if (info.uid !== process.getuid?.() || (gid !== undefined && info.gid !== gid)) return false;
    return readFileSync(path, "utf-8") === body;
  } catch {
    return false;
  }
}

export function writeManaged(path: string, body: string, mode = 0o644, gid?: number): boolean {
  if (managedFileIntact(path, body, mode, gid)) return false;
  const owner = gid === undefined ? undefined : { uid: process.getuid!(), gid };
  writeFileAtomic(path, body, { mode, owner, createParent: true });
  return true;
}

function removeManaged(path: string): boolean {
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

/** `trigger` is the unit that schedules the rest; any other path unit among them is started on demand, so it is stopped too. */
function syncAddonUnits(enabled: boolean, trigger: string, units: [string, string][]): "added" | "removed" | null {
  if (enabled) return units.map(([name, body]) => writeManaged(`${SYSTEMD_DIR}/${name}`, body)).some(Boolean) ? "added" : null;
  if (existsSync(`${SYSTEMD_DIR}/${trigger}`)) tryRun("systemctl", ["disable", "--now", trigger]);
  for (const [name] of units) {
    if (name !== trigger && name.endsWith(".path") && existsSync(`${SYSTEMD_DIR}/${name}`)) tryRun("systemctl", ["stop", name]);
  }
  return units.map(([name]) => removeManaged(`${SYSTEMD_DIR}/${name}`)).some(Boolean) ? "removed" : null;
}

/** See conffiles.ts: unattended-upgrades must never hold Nginx back over an edit of ours. */
export function aptUpgradeDropIn(): string {
  return `# clp-addons: Nginx conffiles get their package text back while unattended-upgrades runs.
[Service]
ExecStartPre=-${CLI_BIN} apt-hook pre
ExecStopPost=-${CLI_BIN} apt-hook post
`;
}

export function installUnits(specs: AddonSpec[]): UnitChanges {
  const cron = reconcileInstaticBackupCron(specs.some((spec) => spec.name === "instatic"));
  const units = reconcileUnits();
  const manager = writeManaged(`${SYSTEMD_DIR}/${MANAGER_UNIT}`, serviceUnit(specs));
  const reconcileWrites = [
    writeManaged(`${SYSTEMD_DIR}/${RECONCILE_SERVICE}`, units.service),
    writeManaged(`${SYSTEMD_DIR}/${RECONCILE_TIMER}`, units.timer),
    writeManaged(`${SYSTEMD_DIR}/${RECONCILE_PATH}`, units.path),
    writeManaged(`${SYSTEMD_DIR}/${ANCHOR_SERVICE}`, units.anchor),
    writeManaged(`${SYSTEMD_DIR}/${APT_UPGRADE_DROPIN}`, aptUpgradeDropIn()),
  ];
  const reconcileChanged = reconcileWrites.some(Boolean);

  const siteUnits = newSiteUnits();
  const newSites = syncAddonUnits(specs.some((spec) => spec.newSites), NEW_SITES_PATH, [
    [NEW_SITES_SERVICE, siteUnits.service], [NEW_SITES_PATH, siteUnits.path], [NEW_SITE_ROWS_PATH, siteUnits.rows],
  ]);
  const certUnits = certificateUnits();
  const certificates = syncAddonUnits(specs.some((spec) => spec.certificates), CERTIFICATES_PATH, [
    [CERTIFICATES_SERVICE, certUnits.service], [CERTIFICATES_PATH, certUnits.path],
  ]);
  const fwUnits = firewallUnits();
  const firewall = syncAddonUnits(specs.some((spec) => spec.firewall), FIREWALL_PATH, [
    [FIREWALL_SERVICE, fwUnits.service], [FIREWALL_PATH, fwUnits.path],
  ]);

  const auth = authUnits();
  const authWrites = [
    writeManaged(`${SYSTEMD_DIR}/${AUTH_SOCKET_UNIT}`, auth.socket),
    writeManaged(`${SYSTEMD_DIR}/${AUTH_SERVICE_UNIT}`, auth.service),
  ];

  const changes: UnitChanges = {
    manager,
    reconcile: reconcileChanged,
    newSites,
    certificates,
    firewall,
    auth: authWrites.some(Boolean),
    cron,
    systemd: manager || reconcileChanged || newSites !== null || certificates !== null || firewall !== null || authWrites.some(Boolean),
  };
  if (changes.systemd) {
    const added = addedWatchers(changes);
    // Before the reload: enabled after it, Ubuntu 24.04 and Debian 13 warn that every
    // unit on the server changed on disk until the next one.
    const enabled = added.length === 0 || tryRun("systemctl", ["enable", "--no-reload", ...added]).ok;
    run("systemctl", ["daemon-reload"]);
    if (!enabled) run("systemctl", ["enable", ...added]);
  }
  return changes;
}

function addedWatchers(changes: UnitChanges): string[] {
  return [
    ...changes.newSites === "added" ? [NEW_SITES_PATH] : [],
    ...changes.certificates === "added" ? [CERTIFICATES_PATH] : [],
    ...changes.firewall === "added" ? [FIREWALL_PATH] : [],
  ];
}

/**
 * Not `startUnits`, which restarts everything: restarting the auth socket
 * drops in-flight authentication, and restarting the reconcile timer disarms
 * and rearms a schedule the toggle had no opinion about.
 *
 * The manager is not restarted. Its unit text changes with the addon set only
 * in its `After=`/`Wants=` lines, which matter at the next start; which addons
 * it serves is read per request.
 */
export function applyToggleUnits(changes: UnitChanges): void {
  for (const unit of addedWatchers(changes)) run("systemctl", ["restart", unit]);
}

/**
 * An enable on a box where the platform was never set up, or a failed install
 * left it half done, gets the full install rather than a toggle's delta
 * applied to nothing. Not a drift check: repair converges drift.
 */
export function platformProvisioned(commands: ProvisionCommandRunner = { run, tryRun }): boolean {
  return existsSync(`${SYSTEMD_DIR}/${MANAGER_UNIT}`)
    && existsSync(`${SYSTEMD_DIR}/${AUTH_SOCKET_UNIT}`)
    && existsSync(`${SYSTEMD_DIR}/${AUTH_SERVICE_UNIT}`)
    && commands.tryRun("id", ["-u", SERVICE_USER]).ok
    // `bootstrapProvision` writes the files well before it calls `startUnits`,
    // and can fail in between; the manager running and the reconcile timer
    // armed are what `startUnits` leaves behind.
    && commands.tryRun("systemctl", ["is-active", "--quiet", MANAGER_UNIT]).ok
    && commands.tryRun("systemctl", ["is-active", "--quiet", RECONCILE_TIMER]).ok;
}

interface StartUnitsOptions {
  beforeManagerRestart?: () => void;
  unitChanges?: UnitChanges;
}

export function startUnits(options: StartUnitsOptions = {}): void {
  const watchers = [NEW_SITES_PATH, CERTIFICATES_PATH, FIREWALL_PATH].filter((path) => existsSync(`${SYSTEMD_DIR}/${path}`));
  const allUnits = [AUTH_SOCKET_UNIT, AUTH_SERVICE_UNIT, MANAGER_UNIT, RECONCILE_TIMER, RECONCILE_PATH, ...watchers];
  const changes = options.unitChanges;

  if (!changes) {
    // In one call, as each one reloads systemd.
    run("systemctl", ["enable", ...allUnits]);
    // Before the manager: without it every authenticated request fails closed.
    run("systemctl", ["restart", AUTH_SOCKET_UNIT]);
    run("systemctl", ["restart", AUTH_SERVICE_UNIT]);
    options.beforeManagerRestart?.();
    run("systemctl", ["restart", MANAGER_UNIT]);
    for (const unit of [RECONCILE_TIMER, RECONCILE_PATH, ...watchers]) run("systemctl", ["restart", unit]);
    ensureTimerArmed(RECONCILE_TIMER);
    return;
  }

  // Skip systemctl enable (which triggers a full daemon-reload) when unit files did not change and all are enabled.
  if (changes.systemd || !tryRun("systemctl", ["is-enabled", ...allUnits]).ok) {
    run("systemctl", ["enable", ...allUnits]);
  }
  if (changes.auth || unitActive(AUTH_SOCKET_UNIT) !== "active") {
    run("systemctl", ["restart", AUTH_SOCKET_UNIT]);
  }
  run("systemctl", ["restart", AUTH_SERVICE_UNIT]);
  options.beforeManagerRestart?.();
  run("systemctl", ["restart", MANAGER_UNIT]);

  const passive = [RECONCILE_TIMER, RECONCILE_PATH, ...watchers];
  const activeLines = tryRun("systemctl", ["is-active", ...passive]).out.trim().split(/\r?\n/);
  const changedPassive = new Set<string>([
    ...(changes.reconcile ? [RECONCILE_TIMER, RECONCILE_PATH] : []),
    ...(changes.newSites === "added" ? [NEW_SITES_PATH] : []),
    ...(changes.certificates === "added" ? [CERTIFICATES_PATH] : []),
    ...(changes.firewall === "added" ? [FIREWALL_PATH] : []),
  ]);
  const toRestart = passive.filter((unit, index) => changedPassive.has(unit) || activeLines[index]?.trim() !== "active");
  if (toRestart.length > 0) run("systemctl", ["restart", ...toRestart]);
  ensureTimerArmed(RECONCILE_TIMER);
}

export function stopUnits(): void {
  reconcileInstaticBackupCron(false);
  for (const unit of [MANAGER_UNIT, RECONCILE_TIMER, RECONCILE_PATH, NEW_SITES_PATH, CERTIFICATES_PATH, FIREWALL_PATH, NEW_SITE_ROWS_PATH,
    AUTH_SOCKET_UNIT, AUTH_SERVICE_UNIT]) {
    tryRun("systemctl", ["disable", "--now", unit]);
  }
  for (const unit of [MANAGER_UNIT, RECONCILE_SERVICE, RECONCILE_TIMER, RECONCILE_PATH, ANCHOR_SERVICE,
    NEW_SITES_SERVICE, NEW_SITES_PATH, CERTIFICATES_SERVICE, CERTIFICATES_PATH, FIREWALL_SERVICE, FIREWALL_PATH, NEW_SITE_ROWS_PATH,
    AUTH_SOCKET_UNIT, AUTH_SERVICE_UNIT]) {
    rmSync(`${SYSTEMD_DIR}/${unit}`, { force: true });
  }
  rmSync(`${SYSTEMD_DIR}/${APT_UPGRADE_DROPIN}`, { force: true });
  tryRun("systemctl", ["daemon-reload"]);
}

/**
 * A `serve` run by hand leaves a root-owned socket behind while the unit keeps
 * running on the one it replaced, so ownership is checked too.
 */
export function managerSocketProblem(): string | null {
  let socket: ReturnType<typeof lstatSync>;
  try {
    socket = lstatSync(SOCKET_PATH);
  } catch {
    return "missing";
  }
  const mode = socket.mode & 0o777;
  const details = `mode ${mode.toString(8).padStart(4, "0")}, owner ${socket.uid}:${socket.gid}`;
  if (!socket.isSocket()) return `not a socket (${details})`;
  if (mode !== 0o660) return `not ready (${details}; expected mode 0660)`;
  const serviceUid = accountId("passwd", SERVICE_USER);
  if (serviceUid === null) return `not ready (${details}; ${SERVICE_USER} has no uid)`;
  if (socket.uid !== serviceUid) return `not ready (${details}; expected owner ${SERVICE_USER})`;
  // The panel's Nginx reaches the socket through its group.
  if (socket.gid !== accountId("group", PANEL_GROUP)) return `not ready (${details}; expected group ${PANEL_GROUP})`;
  return null;
}

export function unitPid(unit: string): string | null {
  const pid = tryRun("systemctl", ["show", "-p", "MainPID", "--value", unit]).out.trim();
  return pid && pid !== "0" ? pid : null;
}

function timerNextElapse(unit: string): string | null {
  const values = tryRun("systemctl", [
    "show", "-p", "NextElapseUSecRealtime", "-p", "NextElapseUSecMonotonic", "--value", unit,
  ]).out.split(/\r?\n/).map((value) => value.trim());
  return values.find((value) => value && value !== "0" && value !== "infinity" && value !== "n/a") ?? null;
}

export function ensureTimerArmed(unit: string, quiet = false): void {
  const enabled = tryRun("systemctl", ["is-enabled", unit]);
  if (!enabled.ok || enabled.out.trim() !== "enabled") {
    if (!quiet) log.warn(`${unit} is not enabled; enabling it`);
    run("systemctl", ["enable", unit]);
  }
  if (timerNextElapse(unit)) return;
  if (!quiet) log.warn(`${unit} has no scheduled run; restarting it`);
  tryRun("systemctl", ["restart", unit]);
  if (!timerNextElapse(unit) && !quiet) log.err(`${unit} still has no scheduled run`);
}

/** A path unit only watches while it is active, and nothing else restarts one that stopped. */
export function ensurePathWatching(unit: string, quiet = false): void {
  const enabled = tryRun("systemctl", ["is-enabled", unit]);
  if (!enabled.ok || enabled.out.trim() !== "enabled") {
    if (!quiet) log.warn(`${unit} is not enabled; enabling it`);
    run("systemctl", ["enable", unit]);
  }
  if (unitActive(unit) === "active") return;
  if (!quiet) log.warn(`${unit} is not watching; restarting it`);
  tryRun("systemctl", ["restart", unit]);
  if (unitActive(unit) !== "active" && !quiet) log.err(`${unit} still is not watching`);
}

export function removeLegacyUnits(quiet = false): void {
  let removed = false;
  for (const unit of LEGACY_UNITS) {
    const path = `${SYSTEMD_DIR}/${unit}`;
    if (!existsSync(path)) continue;
    if (!quiet) log.warn(`removing legacy unit ${unit}`);
    tryRun("systemctl", ["disable", "--now", unit]);
    rmSync(path, { force: true });
    removed = true;
  }
  if (removed) run("systemctl", ["daemon-reload"]);
}
