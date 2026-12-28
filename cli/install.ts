import { dashboardUrl, migrateOldAddonNames, resolveAddon, revertAddonRenames } from "./addons";
import { enabledAddons } from "../addons/catalog";
import { artifactNames, installArtifacts, installedTag } from "./artifacts";
import { bootstrapProvision, applyEnable, readEarlierNotes, sayEnabling } from "./toggle";
import { type AddonSpec } from "../lib/addon-definition";
import { dailyCheck, recordNewsSince } from "../manager/action";
import { withOperationLock } from "../lib/operation-lock";
import { ARTIFACT_MANIFEST_PATH, CLI_BIN } from "../lib/paths";
import { tryRun } from "../lib/command";
import { lstatSync } from "node:fs";
import { ensureDirs, ensureRequiredUnits, ensureServiceUser } from "./provision";
import { CLI_VERSION } from "../lib/version";
import { loadLocal } from "./release";
import { fatal, log, requireRoot } from "../lib/log";
import { setupOff } from "../manager/setup";
import { prepareStepUp } from "../manager/step-up";
import { CLOUDPANEL_RANGE, describeRange, panelRefusal, rangeFit, readPanelVersion, unplacedPanelVersion } from "../lib/cloudpanel-version";
import { compareSemver } from "../lib/semver";
import { parseFlags } from "./flags";
import { changeLock, lockFailure, type LockFiles } from "../lib/lock-addon";

/**
 * What install.sh runs: `--local` is where it downloaded this binary, which
 * puts itself in place before provisioning, with or without addons.
 * Changing version is `update`.
 */
export async function cmdInstall(argv: string[]): Promise<void> {
  requireRoot("install");
  const { positional, flags } = parseFlags(argv);
  const unknown = Object.keys(flags).find((flag) => flag !== "local");
  if (unknown) fatal(`install does not take --${unknown}${unknown === "version" ? "; change version with clp-addons update --version" : ""}`);
  const local = flags.local;
  if (typeof local !== "string") fatal("install is what install.sh runs; turn addons on with clp-addons enable <addon>");
  const chosen = [...new Set(positional)].map((name) => resolveAddon(name));
  const specs = [...chosen];
  return withOperationLock(`install ${positional.join(", ") || "clp-addons"}`, async () => {
    // The record outlives an uninstall, so it counts only while its binary runs.
    const current = tryRun(CLI_BIN, ["--version"]).ok ? installedTag() : null;
    const release = CLI_VERSION.replace(/^v/, "");
    // An older release cannot read all that a newer one saved.
    if (current && compareSemver(release, current) < 0) {
      fatal(`nothing was installed: clp-addons ${current} is newer than ${release}; to go back, run clp-addons update --version=v${release}`);
    }
    checkPanelRange(release, current);
    // Read before anything is installed, so a re-run of the installer is not mistaken for a first one.
    const fresh = freshBox();
    let artifactsInstalled = false;
    // Re-running the installer on an older box must not leave a renamed addon behind until repair.
    const renames = migrateOldAddonNames();
    try {
      lockNewInstall(fresh);
      applyLocal(specs.shift(), local, () => { artifactsInstalled = true; });
      for (const spec of specs) await applyEnable(spec.name);
    } catch (error) {
      // Once installArtifacts replaces the CLI binary, rolling back state migrations would leave the new CLI with legacy-only settings.
      if (renames.length && !artifactsInstalled) revertAddonRenames(renames);
      throw error;
    }
    log.plain();
    for (const line of nextSteps(chosen, dashboardUrl(), setupOff())) log.plain(line);
    await dailyCheck();
  });
}

/** How the installer ends: the chosen addons' own pages, or where to choose one. */
export function nextSteps(chosen: Pick<AddonSpec, "name" | "title">[], dashboard: string, withoutSetup = false): string[] {
  if (chosen.length) return chosen.map((spec) => `${spec.title}: ${dashboard}${spec.name}/`);
  return [
    `Choose your addons: ${dashboard}`,
    ...(withoutSetup ? [] : [`Optional guides, starting with securing the server: ${dashboard}setup`]),
  ];
}

/**
 * No release was ever installed: no artifact manifest, readable or not, and no
 * addon enabled. A manifest that cannot be read is still an existing box.
 */
export function freshBox(manifest = ARTIFACT_MANIFEST_PATH, enabled = enabledAddons().length): boolean {
  if (enabled > 0) return false;
  try {
    lstatSync(manifest);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * A new box, one with no release installed before, starts with System Tweaks
 * locked, so the panel can switch its protections on but never off. It is
 * written before any addon is enabled, so System Tweaks enabled now starts
 * from its defaults. An existing box is never locked here, since its switches
 * may be off on purpose. Enabling System Tweaks says it is locked. True when it
 * locked.
 */
export function lockNewInstall(fresh: boolean, files?: LockFiles): boolean {
  if (!fresh) return false;
  try {
    return changeLock("system-tweaks", true, files);
  } catch (error) {
    log.warn(`System Tweaks was not locked: ${lockFailure(error, files?.file)}`);
    return false;
  }
}

/**
 * Refuses a CloudPanel below the minimum, except to put the installed release
 * back. Above it only warns: a page that changed is left alone anyway.
 */
function checkPanelRange(release: string, current: string | null): void {
  const reading = readPanelVersion();
  const installed = reading.version;
  const fit = rangeFit(installed);
  if (fit === "within") return;
  const refusal = current === release ? null : panelRefusal(release, CLOUDPANEL_RANGE, installed, current);
  if (refusal) fatal(`nothing was installed: ${refusal}`);
  const range = describeRange(CLOUDPANEL_RANGE);
  if (fit === "unknown") return log.warn(`${unplacedPanelVersion(reading)}; this release supports CloudPanel ${range}`);
  log.warn(fit === "below"
    ? `CloudPanel ${installed} is older than this release supports (${range}); update CloudPanel with clp-update`
    : `CloudPanel ${installed} is newer than this release was checked against (${range}); a CloudPanel page that changed stays unpatched until a release supports it, and clp-addons status lists it`);
}

function applyLocal(spec: AddonSpec | undefined, dir: string, onInstalled?: () => void): void {
  const installed = enabledAddons();
  const wasEnabled = installed.some((item) => item.name === spec?.name);
  if (spec && !wasEnabled) sayEnabling(spec);
  if (spec) ensureRequiredUnits(spec);
  const specs = [...installed.filter((item) => item.name !== spec?.name), ...(spec ? [spec] : [])];
  const artifacts = loadLocal(dir, artifactNames());
  ensureServiceUser();
  ensureDirs(specs, true);
  const from = installedTag();
  recordNewsSince(from);
  installArtifacts(artifacts, CLI_VERSION.replace(/^v/, ""));
  onInstalled?.();
  bootstrapProvision(specs);
  prepareStepUp(log.warn, from);
  if (!spec) return log.ok("clp-addons installed");
  if (!wasEnabled) readEarlierNotes(spec);
  spec.activate?.(wasEnabled);
  log.ok(`${spec.name} installed`);
}
