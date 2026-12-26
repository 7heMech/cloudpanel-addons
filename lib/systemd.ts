import { existsSync } from "node:fs";
import { requireSuccess, tryRun, type CommandResult } from "./command";

const UNIT_DIRS = ["/etc/systemd/system", "/run/systemd/system", "/usr/local/lib/systemd/system", "/usr/lib/systemd/system", "/lib/systemd/system"];

/** Whether systemd has this service to start, read from disk so an unprivileged page can ask. */
export function serviceInstalled(name: string): boolean {
  return UNIT_DIRS.some((dir) => existsSync(`${dir}/${name}.service`));
}

export function unitActive(unit: string): string {
  return tryRun("systemctl", ["is-active", unit]).out || "unknown";
}

export function daemonReload(run: (command: string, args: string[]) => CommandResult): void {
  requireSuccess(run("systemctl", ["daemon-reload"]), "systemctl daemon-reload failed");
}
