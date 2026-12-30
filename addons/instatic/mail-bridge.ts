/**
 * Instatic sites reach the server's Postfix through a listener on a loopback
 * address, and the ones still in Docker through one on the gateway of their own
 * network. See "Email" in docs/decisions/instatic.md.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { writeFileAtomic } from "../../lib/atomic-write";
import { commandOutput, runCommand, type CommandResult } from "../../lib/command";
import { CLI_BIN, SYSTEMD_DIR } from "../../lib/paths";

export const MAIL_NETWORK = "clp-instatic";
/** One only root can listen on: a site would hand its mail, password resets included, to any account that has the port while the bridge is off. */
export const MAIL_PORT = 525;
/** Where containers find it, on their network's gateway. */
export const CONTAINER_MAIL_PORT = 2525;
/** The name a site's SMTP connector uses for the listener. */
export const MAIL_HOST = "smtp-relay";
/** A loopback address of its own, so nothing on 127.0.0.1 is in the way. */
export const MAIL_ADDRESS = "127.0.0.25";
const SOCKET_UNIT = "clp-addons-instatic-mail.socket";
const SERVICE_UNIT = "clp-addons-instatic-mail@.service";

type Run = (command: string, args: string[]) => CommandResult;
const systemRun: Run = (command, args) => runCommand(command, args, 30_000);

export interface MailBridgeOptions {
  run?: Run;
  systemdDir?: string;
  /** Whether a site still runs in Docker and needs the network. */
  containers?: boolean;
}

/** The network's gateway address, or null while the network does not exist. */
export function mailGateway(run: Run = systemRun): string | null {
  const result = run("docker", ["network", "inspect", MAIL_NETWORK, "--format", "{{range .IPAM.Config}}{{.Gateway}} {{end}}"]);
  if (!result.ok) return null;
  return result.stdout.trim().split(/\s+/).find((address) => isIP(address) === 4) ?? null;
}

/** Creates the network on first use; its bridge interface has the network's name, which the firewall rule names. */
export function ensureMailNetwork(run: Run = systemRun): string {
  const existing = mailGateway(run);
  if (existing) {
    const bridge = run("docker", ["network", "inspect", MAIL_NETWORK, "--format", '{{index .Options "com.docker.network.bridge.name"}}']).stdout.trim();
    if (bridge !== MAIL_NETWORK) {
      throw new Error(`the ${MAIL_NETWORK} Docker network was not made by clp-addons (its bridge is ${bridge || "unnamed"}); remove it so it can be made again`);
    }
    return existing;
  }
  const created = run("docker", [
    "network", "create", "--driver", "bridge", "--label", "clp-addon=instatic",
    "--opt", `com.docker.network.bridge.name=${MAIL_NETWORK}`,
    // Instatic containers have no business with each other, and an admin's connector could otherwise reach them.
    "--opt", "com.docker.network.bridge.enable_icc=false", MAIL_NETWORK,
  ]);
  const gateway = mailGateway(run);
  if (!gateway) throw new Error(`docker could not create the ${MAIL_NETWORK} network: ${commandOutput(created) || "no gateway"}`);
  return gateway;
}

export function mailUnits(gateway: string | null): { socket: string; service: string } {
  return {
    socket: `[Unit]
Description=CloudPanel Addons mail from Instatic sites

[Socket]
ListenStream=${MAIL_ADDRESS}:${MAIL_PORT}
${gateway ? `ListenStream=${gateway}:${CONTAINER_MAIL_PORT}\n` : ""}FreeBind=yes
Accept=yes

[Install]
WantedBy=sockets.target
`,
    service: `[Unit]
Description=CloudPanel Addons mail from an Instatic site

[Service]
ExecStart=${CLI_BIN} instatic-mail
StandardInput=socket
StandardOutput=socket
StandardError=journal
# A session that never ends holds a root process; a 25 MiB message and sendmail's minute fit easily.
RuntimeMaxSec=600
`,
  };
}

/** Whether the listener is set up, which it is not while the addon is off or has no site. */
export function hasMailBridge(dir = SYSTEMD_DIR): boolean {
  return existsSync(join(dir, SOCKET_UNIT));
}

function ufwActive(run: Run): boolean {
  return /^Status: active/m.test(run("ufw", ["status"]).stdout);
}

function ufwRule(gateway: string): string[] {
  return ["in", "on", MAIL_NETWORK, "to", gateway, "port", String(CONTAINER_MAIL_PORT), "proto", "tcp"];
}

/** ufw drops what containers send to the host unless a rule lets it in; CloudPanel's Firewall page rebuilds ufw without it. */
export function syncMailFirewall(run: Run = systemRun, dir = SYSTEMD_DIR): string | null {
  const gateway = listenedGateway(join(dir, SOCKET_UNIT));
  if (!gateway || !ufwActive(run)) return null;
  const result = run("ufw", ["allow", ...ufwRule(gateway), "comment", "clp-addons instatic mail"]);
  if (!result.ok) throw new Error(`ufw refused the Instatic mail rule: ${commandOutput(result)}`);
  return /^Rule(s)? added/m.test(result.stdout) ? `ufw lets containers reach ${gateway}:${CONTAINER_MAIL_PORT} again` : null;
}

export function writeUnit(path: string, body: string): boolean {
  if (existsSync(path) && readFileSync(path, "utf8") === body) return false;
  writeFileAtomic(path, body, { mode: 0o644, createParent: true });
  return true;
}

/** The containers' address the listener has besides its own. */
function listenedGateway(socketFile: string): string | null {
  if (!existsSync(socketFile)) return null;
  return [...readFileSync(socketFile, "utf8").matchAll(/^ListenStream=([\d.]+):\d+$/gm)].map((match) => match[1]!).find((address) => address !== MAIL_ADDRESS) ?? null;
}

/** The listener and, with `containers`, their network and firewall rule. Returns the network's gateway. */
export function ensureMailBridge(options: MailBridgeOptions = {}): string | null {
  const run = options.run ?? systemRun;
  const dir = options.systemdDir ?? SYSTEMD_DIR;
  const gateway = options.containers ? ensureMailNetwork(run) : null;
  const socketFile = join(dir, SOCKET_UNIT);
  const existed = existsSync(socketFile);
  const previous = listenedGateway(socketFile);
  if (previous && previous !== gateway && ufwActive(run)) run("ufw", ["delete", "allow", ...ufwRule(previous)]);
  const units = mailUnits(gateway);
  const changed = [writeUnit(socketFile, units.socket), writeUnit(join(dir, SERVICE_UNIT), units.service)].some(Boolean);
  if (changed) run("systemctl", ["daemon-reload"]);
  const enabled = run("systemctl", ["enable", "--now", SOCKET_UNIT]);
  if (!enabled.ok) throw new Error(`systemd could not start ${SOCKET_UNIT}: ${commandOutput(enabled)}`);
  // A socket already listening keeps its old addresses until it starts again.
  if (changed && existed) {
    const restarted = run("systemctl", ["restart", SOCKET_UNIT]);
    if (!restarted.ok) throw new Error(`systemd could not restart ${SOCKET_UNIT}: ${commandOutput(restarted)}`);
  }
  syncMailFirewall(run, dir);
  return gateway;
}

/** Leaves the network, which running containers are attached to. */
export function withdrawMailBridge(options: MailBridgeOptions = {}): void {
  const run = options.run ?? systemRun;
  const dir = options.systemdDir ?? SYSTEMD_DIR;
  const socketFile = join(dir, SOCKET_UNIT);
  if (!existsSync(socketFile)) return;
  const previous = listenedGateway(socketFile);
  run("systemctl", ["disable", "--now", SOCKET_UNIT]);
  rmSync(socketFile, { force: true });
  rmSync(join(dir, SERVICE_UNIT), { force: true });
  run("systemctl", ["daemon-reload"]);
  if (previous && ufwActive(run)) run("ufw", ["delete", "allow", ...ufwRule(previous)]);
}
