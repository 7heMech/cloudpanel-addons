import { errorMessage } from "../lib/errors";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enabledAddons, phpGuardOptedOut } from "../addons/catalog";
import { migrateOldAddonNames, revertAddonRenames } from "./addons";
import {
  artifactNames, currentArtifactsMatch, installArtifacts, keepPreviousArtifacts, replaceArtifacts,
  rollbackUpdate,
} from "./artifacts";
import { reconcileAnchors, reconcileNginx, reconcilePanelBlocks } from "./reconcile";
import { reconcilePhpGuard } from "../lib/php-guard";
import { keepNewsSince, recordNewsSince } from "../manager/action";
import type { FileLockHandle } from "../lib/file-lock";
import { operationLockEnv, withOperationLock } from "../lib/operation-lock";
import { CLI_BIN, LEGACY_GH, MANAGER_UNIT, packedName, RECONCILE_SERVICE } from "../lib/paths";
import {
  ensureAuthHelperReady, ensureDirs, ensureServiceUser, installUnits, managerState, reconcilePanelIdentity,
  removeLegacyUnits, startUnits, writeConfig,
} from "./provision";
import { unitActive } from "../lib/systemd";
import { CLI_VERSION } from "../lib/version";
import { type FetchedArtifact, fetchRelease, resolveRelease } from "./release";
import { collectWarnings, fatal, log, noteWarning, type OnProgress, requireRoot } from "../lib/log";
import { parseFlags } from "./flags";
import { CommandError, run, tryRun } from "../lib/command";
import { compareSemver, isPrerelease, VERSION_TAG_RE } from "../lib/semver";
import { lockState } from "../lib/root-locks";
import { holdSites, movedSites } from "../addons/instatic/instance";
import { prepareStepUp } from "../manager/step-up";
import {
  CLOUDPANEL_RANGE, CLOUDPANEL_RANGE_ASSET, describeRange, panelRefusal, parseRange, rangeFit, readPanelVersion,
  unplacedPanelVersion,
} from "../lib/cloudpanel-version";

async function finalizeUpdate(updatedFrom: string, verbose: boolean, beforeManagerRestart?: () => void): Promise<void> {
  // A failure from here on makes the binary that started this update restore
  // itself, and an earlier binary knows the renamed addons only by their old
  // names, so they go back first.
  const renames = migrateOldAddonNames();
  try {
    const specs = enabledAddons();
    ensureServiceUser();
    ensureDirs(specs);
    ensureAuthHelperReady();
    for (const spec of specs) writeConfig(spec, true);
    reconcilePanelIdentity(!verbose);
    removeLegacyUnits(true);
    rmSync(LEGACY_GH, { force: true });
    const changes = installUnits(specs);
    ensureDirs(specs);
    reconcileAnchors(verbose ? false : "count");
    if (!reconcilePanelBlocks(false)) log.warn("CloudPanel's Nginx settings could not all be updated; fix the problem above, then run clp-addons repair");
    if (!reconcileNginx(false)) log.warn("The Nginx rule for the Addons page could not be updated; fix the problem above, then run clp-addons repair");
    reconcilePhpGuard(true, false, { optedOut: phpGuardOptedOut() });
    const grants = prepareStepUp(log.warn, updatedFrom);
    if (grants) renames.push({ from: "terminal", to: "terminal", config: null, stateMoved: false, undo: grants });
    log.step("Restarting the Addons services");
    startUnits({ beforeManagerRestart, changes });
    // Last, just before the parent makes the same check: with the manager down
    // it rolls back, and a repair of this version left waiting for the lock
    // would migrate state again under the restored one. The parent can be a
    // release that does not stop it itself.
    const state = await managerState();
    if (state !== "active") fatal(`the Addons manager did not come up (${MANAGER_UNIT} is ${state})`);
    // Addon upkeep, such as a changed guard System Tweaks installs, and the
    // daily update check would otherwise wait for the next quarter-hour; they
    // run once this update lets go of the lock.
    tryRun("systemctl", ["start", "--no-block", RECONCILE_SERVICE]);
  } catch (error) {
    // startUnits may have rearmed a timer that was due.
    tryRun("systemctl", ["stop", RECONCILE_SERVICE]);
    revertAddonRenames(renames);
    throw error;
  }
}

/** Refuses a CloudPanel too old for the release. Otherwise only warns: a page that changed is left alone anyway. */
function checkPanelRange(current: string, target: string, text: string | null): void {
  if (text === null) return;
  const reading = readPanelVersion();
  const installed = reading.version;
  const range = parseRange(text);
  if (!range) return log.warn(`${CLOUDPANEL_RANGE_ASSET} in release v${target} is not a CloudPanel version range; updating without checking it`);
  const refusal = panelRefusal(target, range, installed, current);
  if (refusal) fatal(`${refusal}.\nNothing was changed: v${current} is still installed`);
  const fit = rangeFit(installed, range);
  if (fit === "below") log.warn(`clp-addons ${target} supports CloudPanel ${describeRange(range)}; this server runs ${installed}; update CloudPanel with clp-update`);
  if (fit === "above") log.warn(`clp-addons ${target} was checked against CloudPanel ${describeRange(range)}; this server runs ${installed}, so a CloudPanel page that changed in a way the addons no longer fit stays paused until a release supports it`);
  if (fit === "unknown") log.warn(`${unplacedPanelVersion(reading)}; clp-addons ${target} supports CloudPanel ${describeRange(range)}`);
}

type UpdateOptions = {
  beforeManagerRestart?: () => void;
  onStep?: (step: string) => void;
  onProgress?: OnProgress;
};

/** Set for the installed copy: when the update began, and where to leave what the outgoing process should know. */
const STARTED_ENV = "CLP_ADDONS_UPDATE_STARTED";
const REPORT_ENV = "CLP_ADDONS_UPDATE_REPORT";
interface HandoffReport { warnings: string[]; error?: string }

/**
 * If the binary moves, the installed copy re-runs this command and only that
 * process provisions. Resolves to how it ended, in one line.
 */
export async function cmdUpdate(argv: string[], options: UpdateOptions = {}): Promise<string> {
  requireRoot("update");
  const reportFile = process.env[REPORT_ENV];
  const update = () => withOperationLock("update", async () => {
    const holds: FileLockHandle[] = [];
    try { return await applyUpdate(argv, options, holds); }
    finally { for (const hold of holds) hold.release(); }
  });
  if (!reportFile) return update();
  const report: HandoffReport = { warnings: [] };
  try {
    return await collectWarnings(update, (warnings) => { report.warnings = warnings; });
  } catch (error) {
    report.error = errorMessage(error);
    // Its message has the command and what it said; the stack only hides them.
    if (error instanceof CommandError) fatal(report.error);
    throw error;
  } finally {
    try { writeFileSync(reportFile, JSON.stringify(report)); } catch {}
  }
}

/** Runs the installed copy. Its warnings count as this process's, and what stopped it is what this throws. */
function handOff(argv: string[], started: number): void {
  const dir = mkdtempSync(join(tmpdir(), "clp-addons-update-"));
  const file = join(dir, "report.json");
  const report = (): HandoffReport => {
    try { return JSON.parse(readFileSync(file, "utf-8")) as HandoffReport; } catch { return { warnings: [] }; }
  };
  try {
    run(CLI_BIN, argv, { inherit: true, timeoutMs: 15 * 60_000, env: { ...operationLockEnv(), [REPORT_ENV]: file, [STARTED_ENV]: String(started) } });
    report().warnings.forEach(noteWarning);
  } catch (error) {
    const { warnings, error: reason } = report();
    warnings.forEach(noteWarning);
    // A release from before the report only says that it failed.
    throw new Error(reason ?? (error instanceof CommandError && error.status !== null ? "its own setup failed" : errorMessage(error)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function updatedLine(from: string, to: string, started: number): string {
  const seconds = Math.max(1, Math.round((Date.now() - started) / 1000));
  return `${from === to ? `Installed v${to} again` : `Updated from v${from} to v${to}`}${started > 0 ? ` in ${seconds} s` : ""}`;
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

/** The release Resource Limits came in, as PHP Resources renamed. */
const RESOURCE_LIMITS_SINCE = "2.1.0-rc.1";
/** The release that split DNS into DNS, Firewall and Redirects, whose saved settings earlier ones cannot read. */
const DNS_SPLIT_SINCE = "2.2.0-rc.3";
const DNS_SPLIT_ADDONS = ["dns", "firewall", "redirects"];
/** Before every pre-release of 2.6.0, the release that runs Instatic sites without Docker. No 2.5 release knows such a site. */
const INSTATIC_MOVE_SINCE = "2.6.0-0";

/** Keeps Instatic sites where they run, for a target that must find none off Docker; or says why it cannot have that. */
function holdInstaticSites(target: string): { hold?: FileLockHandle; refusal?: string } {
  if (compareSemver(target, INSTATIC_MOVE_SINCE) >= 0) return {};
  let hold: FileLockHandle | null = null;
  try {
    hold = holdSites();
    if (!hold) return { refusal: `an Instatic site is being changed, and clp-addons ${target} cannot run one that moved off Docker; wait until that has finished, then try again` };
    const sites = movedSites();
    if (!sites.length) return { hold };
    hold.release();
    return { refusal: `clp-addons ${target} cannot run Instatic sites that moved off Docker: ${sites.join(", ")}; stay on 2.6.0 or later, or delete these sites in Instatic CMS first` };
  } catch (error) {
    hold?.release();
    return { refusal: `clp-addons ${target} cannot run Instatic sites that moved off Docker, and whether there are any could not be read: ${errorMessage(error)}` };
  }
}

/**
 * Why going from `current` to `target` must wait, or null. A release before
 * Resource Limits knows neither its config nor the MySQL, Redis and OOM
 * drop-ins it leaves, so they would stay with nothing to change or remove them.
 * One before the DNS split likewise leaves Firewall's and Redirects' work in
 * place, and its DNS stops on a policy it cannot read. One before the Instatic
 * move would run a container beside a moved site's server, on the same data;
 * sites run while the addon is off, and this build moves them whatever its own
 * version is, so neither `enabled` nor `current` counts there.
 */
export function downgradeRefusal(current: string, target: string, enabled: string[]): string | null {
  const instatic = holdInstaticSites(target);
  instatic.hold?.release();
  if (instatic.refusal) return instatic.refusal;
  const before = (release: string) => compareSemver(current, release) >= 0 && compareSemver(target, release) < 0;
  if (before(RESOURCE_LIMITS_SINCE) && enabled.includes("resource-limits")) {
    return `clp-addons ${target} predates Resource Limits, which would leave its MySQL, Redis and OOM settings behind; run clp-addons disable resource-limits first`;
  }
  const split = before(DNS_SPLIT_SINCE) ? DNS_SPLIT_ADDONS.filter((name) => enabled.includes(name)) : [];
  if (!split.length) return null;
  return `clp-addons ${target} cannot read what ${current} saved for DNS, Firewall and Redirects; run clp-addons disable ${split.join(" ")} first, and leave DNS off until you update again`;
}

/** For what fails before anything is replaced, so not in the installed copy. */
async function beforeInstalling<T>(current: string, handedOff: boolean, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (handedOff) throw error;
    fatal(`${errorMessage(error).replace(/\.$/, "")}.\nNothing was changed: v${current} is still installed`);
  }
}

/** `holds` are released once it is over, rolled back or not. */
async function applyUpdate(argv: string[], options: UpdateOptions, holds: FileLockHandle[]): Promise<string> {
  const { flags } = parseFlags(argv);
  const requested = typeof flags.version === "string" ? flags.version : "latest";
  const started = Date.now();
  const current = CLI_VERSION.replace(/^v/, "");
  // A box running a pre-release keeps following them; a release takes it back to releases.
  let resolved: Awaited<ReturnType<typeof resolveRelease>> | null = null;
  const resolve = async () => resolved ??= await beforeInstalling(current, flags["no-self-update"] === true, () => resolveRelease(
    requested, flags["allow-prerelease"] === true || isPrerelease(CLI_VERSION),
  ));
  // The handoff: the parent resolved and verified this release and installed
  // its files, so asking GitHub again could only fail the update, and roll it
  // back, on a rate limit or a network blip. Files that do not match still ask.
  const handedOff = flags["no-self-update"] === true && typeof flags["updated-from"] === "string" && VERSION_TAG_RE.test(requested)
    && currentArtifactsMatch(requested.replace(/^v/, ""));
  const updatedFrom = flags["no-self-update"] === true && typeof flags["updated-from"] === "string"
    ? flags["updated-from"].replace(/^v/, "")
    : current;
  // Releases 1.4.0 to 2.5.1 do not refuse, so the installed copy does and they roll back.
  const tooOld = panelRefusal(current, CLOUDPANEL_RANGE, readPanelVersion().version, updatedFrom);
  if (tooOld) fatal(tooOld);
  const step = options.onStep ?? log.step;
  if (!handedOff && requested === "latest") step("Looking for the latest release");
  const target = (handedOff ? requested : (await resolve()).tag).replace(/^v/, "");
  const unchanged = (line: string) => {
    log.ok(line);
    suggestLock();
    return line;
  };

  // Without a named version an update only moves forward, whatever GitHub lists.
  if (requested === "latest" && compareSemver(target, current) < 0) {
    return unchanged(`clp-addons ${current} is up to date; the newest published release is ${target}`);
  }
  const refusal = handedOff ? null : downgradeRefusal(current, target, enabledAddons().map((spec) => spec.name));
  if (refusal) fatal(refusal);
  const upToDate = current === target;
  const artifactsCurrent = upToDate && (handedOff || currentArtifactsMatch(target));
  // Nothing to install, and repair is the command that re-applies the panel side.
  if (artifactsCurrent && flags["no-self-update"] !== true) return unchanged(`clp-addons ${current} is up to date`);
  let artifacts: FetchedArtifact[] | undefined;
  if (!artifactsCurrent) {
    const release = await resolve();
    step(upToDate ? `Installing v${target} again` : `Updating v${current} to v${target}`);
    const verified = await beforeInstalling(current, flags["no-self-update"] === true, () => fetchRelease(release, artifactNames(), {
      skipAttestation: flags["skip-attestation"] === true, onProgress: options.onProgress,
    }));
    checkPanelRange(current, target, verified.range);
    artifacts = verified.artifacts;
    // Again, as a site can have moved during the download. From here none can until this is over.
    const { hold, refusal: moved } = holdInstaticSites(target);
    if (moved) fatal(`${moved}.\nNothing was changed: v${current} is still installed`);
    if (hold) holds.push(hold);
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
        fatal(`could not keep a copy of v${current} to go back to, so the update was not started: ${errorMessage(error)}`);
      }
      let failure: string | null = null;
      const restoreNewsSince = keepNewsSince();
      try {
        replaceArtifacts(artifacts, target);
        options.beforeManagerRestart?.();
        handOff(handoff, started);
        const state = unitActive(MANAGER_UNIT);
        if (state !== "active") failure = `the Addons manager did not start (${MANAGER_UNIT} is ${state})`;
      } catch (error) {
        failure = errorMessage(error);
      }
      if (failure) {
        restoreNewsSince();
        rollbackUpdate(current, target, failure);
      }
      return updatedLine(current, target, started);
    }
    installArtifacts(artifacts, target);
  }
  if (current !== target) {
    fatal(`update handoff expected ${target} but the running process is ${current}`);
  }
  if (updatedFrom !== target) recordNewsSince(updatedFrom);
  await finalizeUpdate(updatedFrom, flags.verbose === true, options.beforeManagerRestart);
  const line = updatedLine(updatedFrom, target, Number(process.env[STARTED_ENV]) || 0);
  log.ok(line);
  suggestLock();
  return line;
}
