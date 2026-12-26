import { errorMessage } from "../lib/errors";
import type { AddonSpec } from "../lib/addon-definition";
import { enabledAddons, phpGuardOptedOut } from "../addons/catalog";
import { cloudflareEdgeMigrationPending } from "../addons/firewall/migration";
import { redirectsMigrationPending } from "../addons/redirects/migration";
import { legacyDnsCloudflarePending } from "../lib/cloudflare/store";
import { resolveAddon, migrateOldAddonNames } from "./addons";
import { reconcileAnchors, reconcileNginx, reconcilePanelBlocks, runAnchorWork, versionReaderFrom } from "./reconcile";
import { panelVersion } from "../lib/cloudpanel-version";
import { reconcilePhpGuard } from "../lib/php-guard";
import { observeFactors } from "../manager/step-up";
import { runAddonRepairs, tendDisabledStager } from "./addon-hooks";
import { dailyCheck, pruneManagerJobs } from "../manager/action";
import { withOperationLock } from "../lib/operation-lock";
import { conffilesReleased } from "./conffiles";
import { CERTIFICATES_PATH, FIREWALL_PATH, MANAGER_UNIT, NEW_SITES_PATH, SYSTEMD_DIR } from "../lib/paths";
import {
  ensureAuthHelperReady, ensureDirs, ensurePathWatching, ensureServiceUser, ensureTimerArmed, hardenBackups,
  installUnits, managerSocketProblem, reconcilePanelIdentity, removeLegacyUnits, startUnits,
  warnIfPanelSessionUnreadable, writeConfig,
} from "./provision";
import { unitActive } from "../lib/systemd";
import { fatal, log, requireRoot } from "../lib/log";
import { parseFlags } from "./flags";
import { existsSync } from "node:fs";
const PANEL_BLOCKS_NOT_READY = "a change to CloudPanel's Nginx settings is not ready; fix the problem above, then run repair again";

export async function cmdRepair(argv: string[]): Promise<void> {
  requireRoot("repair");
  const { positional, flags } = parseFlags(argv);
  const anchorsOnly = flags["anchors-only"] === true;
  return withOperationLock(anchorsOnly ? "repair --anchors-only" : "repair", () => applyRepair(positional, flags));
}

async function applyRepair(positional: string[], flags: Record<string, string | true>): Promise<void> {
  const quiet = flags.quiet === true;
  if (conffilesReleased()) {
    // An unattended upgrade has the package's own text in Nginx's conffiles;
    // `apt-hook post` runs repair once it is done.
    if (!quiet) log.warn("an unattended upgrade is running; repair waits for it to finish");
    return;
  }
  if (flags["anchors-only"] === true) {
    // The watcher's fast path, for what this project injected into panel-owned
    // files. The Nginx proxy belongs here as much as the Twig anchors: the
    // panel user owns the vhost on the CloudPanel layout, so a panel action can
    // drop the /addons/ block at any time, and waiting up to fifteen minutes for
    // the timer would leave the manager unreachable in between. This runs on
    // every template write during a CloudPanel upgrade.
    reconcileAnchors(quiet);
    if (!reconcilePanelBlocks(quiet)) log.err(PANEL_BLOCKS_NOT_READY);
    if (!reconcileNginx(quiet)) log.err("Nginx proxy is not ready; run repair after checking the master vhost");
    await runAnchorWork(quiet);
    return;
  }
  let migrationFailed = false;
  try {
    // An earlier version's PHP Resources change is not waited for here; the next repair moves it.
    migrateOldAddonNames(quiet, 0);
  } catch (error) {
    migrationFailed = true;
    log.warn(`renamed addons were not moved yet: ${errorMessage(error)}`);
  }
  await repairAll(positional, flags, quiet, migrationFailed);
}

/**
 * Excludes DNS from repair hooks when startup migration failed while legacy
 * DNS state is still pending, so repair does not queue a DNS reconcile pass
 * that contends on `dns.lock` before migration completes.
 */
export function repairTargets(
  all: AddonSpec[],
  migrationFailed: boolean,
  dnsMigrationPending: () => boolean = () =>
    cloudflareEdgeMigrationPending() || legacyDnsCloudflarePending() || redirectsMigrationPending(),
): AddonSpec[] {
  if (!migrationFailed || !dnsMigrationPending()) return all;
  log.warn("DNS repair skipped until pending DNS migration completes");
  return all.filter((spec) => spec.name !== "dns");
}

async function repairAll(
  positional: string[],
  flags: Record<string, string | true>,
  quiet: boolean,
  migrationFailed = false,
): Promise<void> {
  const all = enabledAddons();
  const named = positional[0] ? resolveAddon(positional[0]) : null;
  if (named && !all.includes(named)) fatal(`${named.name} is not enabled; run clp-addons enable ${named.name}`);
  // The accounts, units, templates and Nginx files are shared, so naming an
  // addon limits only the work that is one addon's own.
  const specs = named ? [named] : all;
  // An installation with every addon disabled still needs its timer, its Nginx
  // proxy and the panel's Addons entry reconciled -- that is the state the page
  // offering them back is served from. Only a box with no manager at all has
  // nothing to repair.
  if (all.length === 0 && !existsSync(`${SYSTEMD_DIR}/${MANAGER_UNIT}`)) {
    fatal("clp-addons is not installed; run install first");
  }

  ensureServiceUser(quiet);
  // Before the directories: stopping a legacy unit can take /run/clp-addons with it.
  removeLegacyUnits(quiet);
  ensureDirs(all);
  // Unattended (timer-driven) reconciliation must not abort just because nobody is
  // currently logged into the panel; unlike install, warn and keep repairing.
  warnIfPanelSessionUnreadable();
  try {
    ensureAuthHelperReady();
  } catch (error) {
    log.warn(`panel auth helper check failed, continuing without it: ${errorMessage(error)}`);
  }
  for (const spec of specs) {
    writeConfig(spec, true);
    hardenBackups(spec, quiet);
  }
  reconcilePanelIdentity(quiet);
  const unitChanges = installUnits(all);
  if (unitChanges.systemd || unitActive(MANAGER_UNIT) !== "active" || managerSocketProblem() !== null) startUnits();
  else {
    ensureTimerArmed("clp-addons-reconcile.timer", quiet);
    if (all.some((spec) => spec.newSites)) ensurePathWatching(NEW_SITES_PATH, quiet);
    if (all.some((spec) => spec.certificates)) ensurePathWatching(CERTIFICATES_PATH, quiet);
    if (all.some((spec) => spec.firewall)) ensurePathWatching(FIREWALL_PATH, quiet);
  }
  // --rebaseline: the operator has looked at a file CloudPanel's own upgrade
  // does not explain and vouches for it. It still has to fit.
  const accept = flags.rebaseline === true;
  const version = panelVersion();
  reconcileAnchors(quiet, undefined, true, accept, versionReaderFrom(version));
  if (!reconcilePanelBlocks(quiet, undefined, accept)) log.err(PANEL_BLOCKS_NOT_READY);
  if (!reconcileNginx(quiet, true, accept, versionReaderFrom(version))) log.err("Nginx proxy is not ready; run repair after checking the master vhost");
  reconcilePhpGuard(true, quiet, { optedOut: phpGuardOptedOut() });
  observeFactors(log.err);
  // After the master-vhost reconciliation: recovering a carried-over vhost does
  // its own `nginx -t` and skips the reload if that fails, so running this
  // while the master vhost might still be broken would leave a just-restored
  // site vhost on disk but unloaded until the next 15-minute cycle.
  await runAddonRepairs(repairTargets(specs, migrationFailed));
  await tendDisabledStager(all);
  await runManagerRepair();
  if (!quiet) log.ok(`repair complete (${specs.map((spec) => spec.name).join(", ") || "no addon enabled"})`);
}

/**
 * The manager's own job records need the same upkeep the addons' do: a runner
 * killed part-way (a reboot during an update) otherwise leaves a record that
 * says "running" forever, and the index page would keep following it.
 */
async function runManagerRepair(): Promise<void> {
  try {
    const { removed, stuck } = pruneManagerJobs();
    if (removed || stuck) log.ok(`manager job records: ${removed} expired, ${stuck} marked failed`);
  } catch (error) {
    log.warn(`manager (prune) failed: ${errorMessage(error)}`);
  }
  await dailyCheck();
}
