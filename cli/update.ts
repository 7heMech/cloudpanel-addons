import { errorMessage } from "../lib/errors";
import { rmSync } from "node:fs";
import { enabledAddons, phpGuardOptedOut } from "../addons/catalog";
import { migrateOldAddonNames, revertAddonRenames } from "./addons";
import {
  artifactNames, currentArtifactsMatch, installArtifacts, keepPreviousArtifacts, replaceArtifacts,
  rollbackUpdate,
} from "./artifacts";
import { reconcileAnchors, reconcileNginx, reconcilePanelBlocks, versionReaderFrom } from "./reconcile";
import { reconcilePhpGuard } from "../lib/php-guard";
import { type AddonSpec } from "../lib/addon-definition";
import { keepNewsSince, recordNewsSince } from "../manager/action";
import { operationLockEnv, withOperationLock } from "../lib/operation-lock";
import { CLI_BIN, LEGACY_GH, MANAGER_UNIT, packedName, RECONCILE_SERVICE } from "../lib/paths";
import {
  ensureAuthHelperReady, ensureDirs, ensureServiceUser, installUnits, reconcilePanelIdentity, removeLegacyUnits,
  startUnits, writeConfig,
} from "./provision";
import { unitActive } from "../lib/systemd";
import { CLI_VERSION } from "../lib/version";
import {
  type FetchedArtifact, fetchVerified, preloadVerification, resolveRelease, unpackArtifacts, verifyAttestation,
} from "./release";
import type { OnProgress } from "../lib/log";
import { fatal, log, requireRoot } from "../lib/log";
import { parseFlags } from "./flags";
import { run, tryRun } from "../lib/command";
import { compareSemver, isPrerelease, VERSION_TAG_RE } from "../lib/semver";
import { lockState } from "../lib/root-locks";
import { prepareStepUp } from "../manager/step-up";
import {
  CLOUDPANEL_RANGE_ASSET, describeRange, panelVersion, parseRange, rangeFit, readPanelVersion, unplacedPanelVersion,
} from "../lib/cloudpanel-version";

const UPDATE_STARTED_ENV = "CLP_ADDONS_UPDATE_STARTED_MS";

async function finalizeUpdate(
  updatedFrom: string,
  beforeManagerRestart?: () => void,
  verbose = false,
): Promise<AddonSpec[]> {
  // A failure from here on makes the binary that started this update restore
  // itself, and an earlier binary knows the renamed addons only by their old
  // names, so they go back first.
  const renames = migrateOldAddonNames(!verbose);
  try {
    const specs = enabledAddons();
    ensureServiceUser(!verbose);
    removeLegacyUnits(!verbose);
    ensureDirs(specs);
    ensureAuthHelperReady();
    for (const spec of specs) writeConfig(spec, true);
    reconcilePanelIdentity(!verbose);
    rmSync(LEGACY_GH, { force: true });
    const unitChanges = installUnits(specs);
    const version = panelVersion();
    reconcileAnchors(false, undefined, true, false, versionReaderFrom(version), !verbose);
    if (!reconcilePanelBlocks(false)) log.warn("A change to CloudPanel's Nginx settings needs manual repair");
    if (!reconcileNginx(false, true, false, versionReaderFrom(version))) log.warn("Nginx proxy needs manual repair");
    reconcilePhpGuard(true, false, { optedOut: phpGuardOptedOut() });
    const grants = prepareStepUp(log.warn, updatedFrom);
    if (grants) renames.push({ from: "terminal", to: "terminal", config: null, stateMoved: false, undo: grants });
    log.step("Restarting");
    startUnits({ beforeManagerRestart, unitChanges });
    // Last, just before the parent makes the same check: with the manager down
    // it rolls back, and a repair of this version left waiting for the lock
    // would migrate state again under the restored one. The queued reconcile
    // also runs dailyCheck() asynchronously once this update releases the lock.
    if (unitActive(MANAGER_UNIT) === "active") {
      tryRun("systemctl", ["start", "--no-block", RECONCILE_SERVICE]);
    } else {
      tryRun("systemctl", ["stop", RECONCILE_SERVICE]);
      if (renames.length > 0) revertAddonRenames(renames);
    }
    return specs;
  } catch (error) {
    // startUnits may have rearmed a timer that was due.
    tryRun("systemctl", ["stop", RECONCILE_SERVICE]);
    revertAddonRenames(renames);
    throw error;
  }
}

/**
 * Warns when the installed CloudPanel is outside the release's range, and
 * never refuses: the release's fixes are wanted on any CloudPanel, and the
 * template checks hold back any page that changed.
 */
function warnPanelRange(tag: string, target: string, fetched: FetchedArtifact[]): void {
  if (!fetched.length) return;
  const reading = readPanelVersion();
  const installed = reading.version;
  const range = parseRange(fetched[0]!.bytes.toString("utf-8"));
  if (!range) {
    log.warn(`${CLOUDPANEL_RANGE_ASSET} in release ${tag} is not a CloudPanel version range; updating without checking it`);
    return;
  }
  const fit = rangeFit(installed, range);
  if (fit === "below") log.warn(`clp-addons ${target} supports CloudPanel ${describeRange(range)}; this server runs ${installed}; updating CloudPanel with clp-update is recommended`);
  if (fit === "above") log.warn(`clp-addons ${target} was checked against CloudPanel ${describeRange(range)}; this server runs ${installed}, so a CloudPanel page that changed in a way the addons no longer fit stays paused until a release supports it`);
  if (fit === "unknown") log.warn(`${unplacedPanelVersion(reading)}; clp-addons ${target} supports CloudPanel ${describeRange(range)}`);
}

type UpdateOptions = {
  beforeManagerRestart?: () => void;
  onStep?: (step: string) => void;
  onProgress?: OnProgress;
};

/** If the binary moves, the installed copy re-runs this command and only that process provisions. */
export async function cmdUpdate(argv: string[], options: UpdateOptions = {}): Promise<void> {
  requireRoot("update");
  return withOperationLock("update", () => applyUpdate(argv, options));
}

/**
 * New installs lock System Tweaks; an update never does, since a box's
 * switches may be off on purpose, so it only says how. Reads, never writes.
 */
export function lockHint(enabled: boolean, file?: string, rootUid?: number, addon: "system-tweaks" | "firewall" = "system-tweaks"): string | null {
  const title = addon === "firewall" ? "Firewall's" : "System Tweaks'";
  return enabled && lockState(addon, file, rootUid) === "unlocked"
    ? `Tip: so the panel can switch ${title} protections on but never off, run clp-addons lock ${addon}`
    : null;
}

function suggestLock(): void {
  const enabled = enabledAddons().map((spec) => spec.name);
  for (const addon of ["system-tweaks", "firewall"] as const) {
    const hint = lockHint(enabled.includes(addon), undefined, undefined, addon);
    if (hint) log.plain(hint);
  }
}

function updateElapsed(): string {
  const raw = Number(process.env[UPDATE_STARTED_ENV]);
  if (!Number.isFinite(raw) || raw <= 0) return "";
  const ms = Math.max(0, Date.now() - raw);
  return ms < 1000 ? ` in ${(ms / 1000).toFixed(1)} s` : ` in ${Math.round(ms / 1000)} s`;
}

/** The release Resource Limits came in, as PHP Resources renamed. */
const RESOURCE_LIMITS_SINCE = "2.1.0-rc.1";
/** The release that split DNS into DNS, Firewall and Redirects, whose saved settings earlier ones cannot read. */
const DNS_SPLIT_SINCE = "2.2.0-rc.3";
const DNS_SPLIT_ADDONS = ["dns", "firewall", "redirects"];

/**
 * Why going from `current` to `target` must wait, or null. A release before
 * Resource Limits knows neither its config nor the MySQL, Redis and OOM
 * drop-ins it leaves, so they would stay with nothing to change or remove them.
 * One before the DNS split likewise leaves Firewall's and Redirects' work in
 * place, and its DNS stops on a policy it cannot read.
 */
export function downgradeRefusal(current: string, target: string, enabled: string[]): string | null {
  const before = (release: string) => compareSemver(current, release) >= 0 && compareSemver(target, release) < 0;
  if (before(RESOURCE_LIMITS_SINCE) && enabled.includes("resource-limits")) {
    return `clp-addons ${target} predates Resource Limits, which would leave its MySQL, Redis and OOM settings behind; run clp-addons disable resource-limits first`;
  }
  const split = before(DNS_SPLIT_SINCE) ? DNS_SPLIT_ADDONS.filter((name) => enabled.includes(name)) : [];
  if (!split.length) return null;
  return `clp-addons ${target} cannot read what ${current} saved for DNS, Firewall and Redirects; run clp-addons disable ${split.join(" ")} first, and leave DNS off until you update again`;
}

async function applyUpdate(argv: string[], options: UpdateOptions): Promise<void> {
  const { flags } = parseFlags(argv);
  const verbose = flags.verbose === true;
  const skipAttestation = flags["skip-attestation"] === true;
  const requested = typeof flags.version === "string" ? flags.version : "latest";
  const startedAt = Date.now();
  const step = options.onStep ?? log.step;
  const progress = options.onProgress ?? log.progress;
  // A box running a pre-release keeps following them; a release takes it back to releases.
  let resolved: Awaited<ReturnType<typeof resolveRelease>> | null = null;
  const resolve = async () => resolved ??= await resolveRelease(
    requested, flags["allow-prerelease"] === true || isPrerelease(CLI_VERSION), verbose,
  );
  // The handoff: the parent resolved and verified this release and installed
  // its files, so asking GitHub again could only fail the update, and roll it
  // back, on a rate limit or a network blip. Files that do not match still ask.
  const handedOff = flags["no-self-update"] === true && typeof flags["updated-from"] === "string" && VERSION_TAG_RE.test(requested)
    && currentArtifactsMatch(requested.replace(/^v/, ""));
  const current = CLI_VERSION.replace(/^v/, "");
  if (!handedOff) step(requested === "latest" ? "Checking for updates" : `Checking ${requested}`);
  const target = (handedOff ? requested : (await resolve()).tag).replace(/^v/, "");

  // Without a named version an update only moves forward, whatever GitHub lists.
  if (requested === "latest" && compareSemver(target, current) < 0) {
    log.ok(`Already up to date (v${current}; latest published is v${target})`);
    suggestLock();
    return;
  }
  const refusal = handedOff ? null : downgradeRefusal(current, target, enabledAddons().map((spec) => spec.name));
  if (refusal) fatal(refusal);
  const upToDate = current === target;
  const artifactsCurrent = upToDate && (handedOff || currentArtifactsMatch(target));
  // Nothing to install, and repair is the command that re-applies the panel side.
  if (artifactsCurrent && flags["no-self-update"] !== true) {
    log.ok(`Already up to date (v${current})`);
    suggestLock();
    return;
  }
  let artifacts: FetchedArtifact[] | undefined;
  if (!artifactsCurrent) {
    const release = await resolve();
    const sums = new Map<string, string>();
    const names = artifactNames();
    const wanted = names.map((name) => release.assets.has(packedName(name)) ? packedName(name) : name);
    try {
      preloadVerification(release, skipAttestation, undefined, verbose);
      const [range, fetched] = await Promise.all([
        release.assets.has(CLOUDPANEL_RANGE_ASSET)
          ? fetchVerified(release, [CLOUDPANEL_RANGE_ASSET], step, progress, { quiet: true, sums, verbose })
          : Promise.resolve([] as FetchedArtifact[]),
        fetchVerified(release, wanted, step, progress, { sums, verbose }),
      ]);
      warnPanelRange(release.tag, target, range);
      if (!skipAttestation) progress?.("Checking release signature", false);
      await verifyAttestation(release, [...range, ...fetched], skipAttestation, undefined, undefined, { verbose });
      step(`Installing ${release.tag}`);
      artifacts = unpackArtifacts(release, fetched, names, sums);
    } catch (error) {
      fatal(
        `Update to ${release.tag} failed: ${errorMessage(error)}. ` +
        `Nothing was installed; v${current} is still running. Try again or run 'clp-addons update --verbose' for details.`,
      );
    }
  }

  if (artifacts) {
    if (flags["no-self-update"] !== true) {
      // Re-enter the stable public command rather than a new private command:
      // an explicit downgrade can target a release from before this handoff
      // existed. Such a binary still knows how to update itself. The internal
      // flag bounds the handoff in current releases and is ignored safely by
      // older ones, whose installed version already equals the requested tag.
      const handoff = [
        "update",
        ...argv,
        `--version=${(await resolve()).tag}`,
        "--no-self-update",
        `--updated-from=${current}`,
      ];
      try {
        keepPreviousArtifacts();
      } catch (error) {
        fatal(`could not keep the running binary aside, so the update was not started: ${errorMessage(error)}`);
      }
      let failure: string | null = null;
      const restoreNewsSince = keepNewsSince();
      try {
        replaceArtifacts(artifacts, target);
        options.beforeManagerRestart?.();
        run(CLI_BIN, handoff, {
          inherit: true,
          env: { ...operationLockEnv(), [UPDATE_STARTED_ENV]: String(startedAt) },
        });
        const state = unitActive(MANAGER_UNIT);
        if (state !== "active") failure = `${MANAGER_UNIT} is ${state} after the update`;
      } catch (error) {
        failure = errorMessage(error);
      }
      if (failure) {
        restoreNewsSince();
        rollbackUpdate(current, failure, target);
      }
      return;
    }
    installArtifacts(artifacts, target);
  }
  if (current !== target) {
    fatal(`update handoff expected ${target} but the running process is ${current}`);
  }
  const updatedFrom = flags["no-self-update"] === true && typeof flags["updated-from"] === "string"
    ? flags["updated-from"].replace(/^v/, "")
    : current;
  const versionChanged = updatedFrom !== target;
  if (versionChanged) recordNewsSince(updatedFrom);
  const specs = await finalizeUpdate(updatedFrom, options.beforeManagerRestart, verbose);
  const elapsed = updateElapsed();
  const suffix = specs.length === 0 ? " (no addons enabled)" : "";
  log.ok(versionChanged
    ? `Updated from v${updatedFrom} to v${target}${elapsed}${suffix}`
    : `Reinstalled v${current}${elapsed}${suffix}`);
  suggestLock();
}
