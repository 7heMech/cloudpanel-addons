/**
 * The units that start Instatic containers again after a crash, a kill or a
 * reboot. Docker's own restart policy would look the bound paths up as root
 * with nothing checked. See "Restarts" in docs/decisions/instatic.md.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { failAction } from "../../lib/action";
import { commandOutput, runCommand } from "../../lib/command";
import { isFileLockHeldSync } from "../../lib/file-lock";
import { jobGet } from "../../lib/job-store";
import { addonStateDir, CLI_BIN, LOCK_DIR, SYSTEMD_DIR } from "../../lib/paths";
import { writeUnit } from "./mail-bridge";

const TEMPLATE = "clp-instatic@.service";
const WANTED = "multi-user.target.wants";

/** One supervisor per site: it checks and starts the container, then waits for it to end. */
export const SUPERVISOR_UNIT = `[Unit]
Description=Instatic site %i
After=docker.service network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${CLI_BIN} instatic-supervise %i
StandardOutput=journal
StandardError=journal
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
`;

export function supervisorUnit(domain: string): string {
  return TEMPLATE.replace("@", `@${domain}`);
}

function systemctl(...args: string[]): void {
  const result = runCommand("systemctl", args);
  if (!result.ok) failAction(`systemctl ${args.join(" ")} failed: ${commandOutput(result) || `exit ${result.exitCode ?? "unknown"}`}`);
}

function installed(dir: string): boolean {
  return existsSync(join(dir, TEMPLATE));
}

/** Whether `domain` is meant to run. A site stopped on purpose is not. */
export function isSupervised(domain: string, dir = SYSTEMD_DIR): boolean {
  return existsSync(join(dir, WANTED, supervisorUnit(domain)));
}

export function installSupervisor(dir = SYSTEMD_DIR): void {
  if (writeUnit(join(dir, TEMPLATE), SUPERVISOR_UNIT)) systemctl("daemon-reload");
}

/** From now on, over reboots too. A container already running is left running. */
export function superviseInstance(domain: string, dir = SYSTEMD_DIR): void {
  installSupervisor(dir);
  systemctl("enable", "--now", supervisorUnit(domain));
}

/** Stops the unit, not its container, so nothing starts it while an operation works on it. */
export function pauseSupervision(domain: string, dir = SYSTEMD_DIR): void {
  if (installed(dir)) systemctl("stop", supervisorUnit(domain));
}

/** Leaves the container to whoever called, for good. */
export function endSupervision(domain: string, dir = SYSTEMD_DIR): void {
  if (installed(dir)) systemctl("disable", "--now", supervisorUnit(domain));
}

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** The sites an operation is working on, which would put their units back when it ends. */
export function busySites(stateDir = addonStateDir("instatic"), lockDir = LOCK_DIR): string[] {
  const jobs = join(stateDir, "jobs");
  // A site being created may have only its job yet.
  const domains = new Set([...entries(stateDir), ...entries(jobs).map((id) => jobGet(join(jobs, id), "domain"))]);
  return [...domains].filter((domain) => isFileLockHeldSync(join(lockDir, `${domain}.lock`))).sort();
}

/** Takes every unit out and leaves the containers running. Returns the sites that had one. */
export function withdrawSupervisor(dir = SYSTEMD_DIR): string[] {
  if (!installed(dir)) return [];
  const units = entries(join(dir, WANTED)).filter((name) => name.startsWith("clp-instatic@") && name !== TEMPLATE);
  if (units.length) systemctl("disable", "--now", ...units);
  rmSync(join(dir, TEMPLATE), { force: true });
  runCommand("systemctl", ["daemon-reload"]);
  return units.map((unit) => unit.slice("clp-instatic@".length, -".service".length));
}
