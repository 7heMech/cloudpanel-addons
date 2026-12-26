import { errorMessage } from "../lib/errors";
import { enabledAddons, addonEnabled, phpGuardOptedOut } from "../addons/catalog";
import { resolveAddon } from "./addons";
import { reconcileAnchors, reconcileNginx, reconcilePanelBlocks } from "./reconcile";
import { reconcilePhpGuard, settlePhpGuard } from "../lib/php-guard";
import { type AddonSpec } from "../lib/addon-definition";
import { disableLines, enableNotice } from "../lib/addon-changes";
import { withOperationLock, withOperationLockSync } from "../lib/operation-lock";
import {
  applyToggleUnits, ensureAuthHelperReady, ensureDirs, ensureRequiredUnits, ensureServiceUser, installUnits,
  platformProvisioned, reconcilePanelIdentity, removeLegacyUnits, startUnits, writeConfig,
} from "./provision";
import { fatal, log, requireRoot } from "../lib/log";
import { MANAGER_UNIT, SYSTEMD_DIR } from "../lib/paths";
import { existsSync, rmSync } from "node:fs";
import { markNewsSeen } from "../manager/action";

/**
 * Accounts and directories before files, files before units, units before
 * anything is started. A toggle on a provisioned box does not run this:
 * re-creating the service user and probing the auth helper are most of what
 * would make a toggle slow.
 */
export function bootstrapProvision(specs: AddonSpec[]): void {
  ensureServiceUser();
  ensureDirs(specs, true);
  ensureAuthHelperReady();
  for (const item of specs) writeConfig(item, true);
  reconcilePanelIdentity();
  installUnits(specs);
  removeLegacyUnits(true);
  ensureDirs(specs);
  if (!reconcileAnchors(false)) fatal("could not safely patch the required CloudPanel templates");
  if (!reconcilePanelBlocks(false)) fatal("could not safely change CloudPanel's Nginx settings");
  if (!reconcileNginx(false)) fatal("could not safely inject the CloudPanel Nginx proxy");
  reconcilePhpGuard(true, false, { optedOut: phpGuardOptedOut() });
  startUnits();
}

export async function applyEnable(name: string): Promise<void> {
  requireRoot("enable");
  const spec = resolveAddon(name);
  await withOperationLock(`enable ${spec.name}`, () => enableAddon(spec));
}

/**
 * Takes back a first enable that failed before the addon was set up: its config
 * file alone would leave it enabled. Best effort; repair converges the rest.
 */
function undoEnable(spec: AddonSpec, before: AddonSpec[]): void {
  const steps: (() => unknown)[] = [() => removeConfig(spec)];
  // Without the units the failed enable changed nothing of the panel's yet.
  if (existsSync(`${SYSTEMD_DIR}/${MANAGER_UNIT}`)) {
    if (before.length === 0) steps.push(() => reconcilePanelIdentity(true, before));
    if (spec.targets.length > 0) steps.push(() => reconcileAnchors(true));
    if (spec.panelBlock) steps.push(() => spec.panelBlock!.reconcile(false, true));
    steps.push(() => applyToggleUnits(installUnits(before)));
  }
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      log.warn(`${spec.name}: ${errorMessage(error)}`);
    }
  }
}

/** Said before anything changes, and never waited on: scripts run these commands. */
export function sayEnabling(spec: AddonSpec): void {
  for (const line of enableNotice(spec).lines) log.step(line);
}

/** What changed before an addon was used here is no news to whoever enables it. An update that enables one leaves its notes unread, since they say why. */
export function readEarlierNotes(spec: AddonSpec): void {
  try {
    markNewsSeen([spec.name]);
  } catch (error) {
    log.warn(`${spec.name}: could not mark its earlier release notes as read: ${errorMessage(error)}`);
  }
}

async function enableAddon(spec: AddonSpec): Promise<void> {
  const installed = enabledAddons();
  const wasEnabled = installed.some((item) => item.name === spec.name);
  if (!wasEnabled) sayEnabling(spec);
  ensureRequiredUnits(spec);
  const before = installed.filter((item) => item.name !== spec.name);
  const specs = [...before, spec];

  try {
    if (platformProvisioned()) provisionAddon(spec, before, specs);
    else bootstrapProvision(specs);
  } catch (error) {
    if (!wasEnabled) undoEnable(spec, before);
    throw error;
  }
  // An addon whose activation fails stays enabled: what it already changed on
  // the server is then still shown, repaired and withdrawn by a disable.
  // Its notes come first, as a retry finds it enabled already and leaves them.
  if (!wasEnabled) readEarlierNotes(spec);
  spec.activate?.(wasEnabled);
  log.ok(`${spec.name} enabled`);
}

function provisionAddon(spec: AddonSpec, before: AddonSpec[], specs: AddonSpec[]): void {
  // The panel identity is what lets a site action refuse to operate on the
  // panel's own hostname, and disabling the last addon removes it. Put it back
  // before anything that could accept a site action, which is the moment this
  // addon's config file exists.
  if (before.length === 0) reconcilePanelIdentity(true, specs);
  writeConfig(spec, true);
  ensureDirs(specs);
  const changes = installUnits(specs);
  if (spec.targets.length > 0 && !reconcileAnchors(false)) {
    fatal("could not safely patch the required CloudPanel templates");
  }
  if (spec.panelBlock && !spec.panelBlock.reconcile(true, false)) fatal("could not safely change CloudPanel's Nginx settings");
  applyToggleUnits(changes);
}

/** `check` throws to refuse, once no other operation can change what it looks at. */
export async function applyDisable(name: string, check?: () => void): Promise<void> {
  requireRoot("disable");
  const spec = resolveAddon(name);
  withOperationLockSync(`disable ${spec.name}`, () => {
    check?.();
    if (!addonEnabled(spec)) return log.ok(`${spec.name} is already disabled`);
    disableAddon(spec);
  });
}

function removeConfig(spec: AddonSpec): void {
  rmSync(spec.configFile, { force: true });
  rmSync(`${spec.configFile}.new`, { force: true });
}

function disableAddon(spec: AddonSpec): void {
  const remaining = enabledAddons().filter((item) => item.name !== spec.name);
  for (const line of disableLines(spec)) log.step(line);

  spec.deactivate?.();
  if (spec.withdraw) spec.withdraw(() => removeConfig(spec));
  else removeConfig(spec);
  try {
    spec.withdrawn?.();
  } catch (error) {
    // With the config gone a second disable would say it is done, and repair
    // skips a disabled addon, so the half-withdrawn addon is enabled again.
    const reason = errorMessage(error);
    try {
      writeConfig(spec, true);
    } catch (restore) {
      fatal(`${spec.name} could not be disabled (${reason}), nor enabled again (${errorMessage(restore)}). Run clp-addons enable ${spec.name}, then disable it again`);
    }
    fatal(`${spec.name} could not be disabled and is still enabled: ${reason}. Run clp-addons disable ${spec.name} again`);
  }
  // Even with no addon left the binary stays, and repair keeps the guard.
  settlePhpGuard({ optedOut: phpGuardOptedOut() });
  if (spec.targets.length > 0) reconcileAnchors(false);
  let blockLeft = false;
  if (spec.panelBlock) {
    try {
      blockLeft = !spec.panelBlock.reconcile(false, false);
    } catch (error) {
      log.err(errorMessage(error));
      blockLeft = true;
    }
  }
  ensureDirs(remaining);
  // Nothing of ours may act on a site once no addon is enabled.
  if (remaining.length === 0) reconcilePanelIdentity(true, remaining);
  const changes = installUnits(remaining);
  applyToggleUnits(changes);
  // Last: with the config gone the addon is disabled whatever happens to the
  // block, and stopping there would leave its units and the panel identity behind.
  if (blockLeft) fatal(`${spec.name} is disabled, but its change to CloudPanel's Nginx settings could not be removed; run clp-addons repair to try again`);
  log.ok(`${spec.name} disabled; its data is in ${spec.stateDir}`);
}
