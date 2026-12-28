import { CLI_VERSION } from "../lib/version";
import { fatal, Fatal, log, requireRoot } from "../lib/log";
import { errorMessage } from "../lib/errors";
import { stdio } from "../lib/stdio";
import type { ManagerOps } from "../manager/action";
import {
  CLI_ADDON_NAMES,
  CLI_ADDON_USAGE,
  dispatchAddonAction,
  dispatchAddonCommand,
  enabledAddonNamesFast,
} from "./addon-dispatch";

function usage(): void {
  const addonUsage = CLI_ADDON_USAGE.map((line) => `  clp-addons ${line}`).join("\n");
  log.plain(`clp-addons ${CLI_VERSION} — CloudPanel Addons

  clp-addons
  clp-addons enable <addon>...
  clp-addons disable <addon>...
  clp-addons update [--version=vX.Y.Z] [--allow-prerelease] [--skip-attestation] [--verbose]
  clp-addons repair [<addon>] [--quiet] [--anchors-only] [--rebaseline]
  clp-addons status
  clp-addons setup on|off
  clp-addons share-usage on|off|status
${addonUsage}
  clp-addons lock [<addon>]
  clp-addons unlock <addon>
  clp-addons step-up [trust <user>|reset]
  clp-addons self-uninstall --yes
  clp-addons --version

Addons: ${CLI_ADDON_NAMES.join(", ")}`);
}

async function cmdAction(argv: string[]): Promise<number> {
  const [addon, ...rest] = argv;
  // Platform verbs, not addon verbs: the auth gateway and the manager are not
  // things an operator can enable, so they are dispatched before the catalog.
  if (addon === "auth") {
    const { runAuthActionStdin } = await import("./auth-action");
    return runAuthActionStdin(rest);
  }
  if (addon === "manager") {
    const [{ runManagerAction }, { panelHolds, reconcileAnchors }, { withOperationLockSync }] = await Promise.all([
      import("../manager/action"),
      import("./reconcile"),
      import("../lib/operation-lock"),
    ]);
    /**
     * `update` is `clp-addons update` with no arguments: the same resolver,
     * checksum and provenance verification and installer, so the panel's button
     * has no download path of its own to get right.
     */
    const ops: ManagerOps = {
      enable: async (name) => (await import("./toggle")).applyEnable(name),
      disable: async (name, check) => (await import("./toggle")).applyDisable(name, check),
      update: async (beforeManagerRestart, onStep, onProgress) =>
        (await import("./update")).cmdUpdate([], { beforeManagerRestart, onStep, onProgress }),
      // Short: this one answers a live request from the panel, so it refuses and
      // names the operation in the way rather than making the page wait it out.
      reconcile: () => withOperationLockSync("reconcile", () => {
        if (!reconcileAnchors(true)) fatal("could not safely patch the CloudPanel templates");
      }, { timeoutSeconds: 15 }),
      holds: panelHolds,
    };
    return runManagerAction(rest, ops);
  }

  return dispatchAddonAction(addon, rest);
}

async function cmdLock(argv: string[], lock: boolean): Promise<void> {
  const [addon, ...extra] = argv;
  if (extra.length || (!lock && !addon)) fatal(`usage: clp-addons ${lock ? "lock [<addon>]" : "unlock <addon>"}`);
  const { LOCKABLE_ADDONS, isLockable, lockedAddons } = await import("../lib/root-locks");
  let locked: string[];
  try {
    locked = lockedAddons();
  } catch (error) {
    const { lockFileProblem } = await import("../lib/lock-addon");
    fatal(lockFileProblem(error));
  }
  if (!addon) {
    log.plain(locked.length ? `Locked: ${locked.join(", ")}` : "Nothing is locked.");
    log.plain(`Lockable: ${LOCKABLE_ADDONS.join(", ")}`);
    return;
  }
  requireRoot(lock ? "lock" : "unlock");
  // An entry for an addon that no longer declares anything can still be unlocked.
  if (lock && !isLockable(addon)) fatal(`${addon} has nothing to lock; lockable: ${LOCKABLE_ADDONS.join(", ")}`);
  const [{ changeLock, lockFailure }, { withOperationLockSync }] = await Promise.all([
    import("../lib/lock-addon"),
    import("../lib/operation-lock"),
  ]);
  let changed: boolean;
  try {
    changed = withOperationLockSync(`${lock ? "lock" : "unlock"} ${addon}`, () => changeLock(addon, lock));
  } catch (error) {
    fatal(lockFailure(error));
  }
  if (!changed) {
    log.plain(`${addon} is already ${lock ? "locked" : "unlocked"}`);
    return;
  }
  log.ok(lock
    ? `${addon} is locked: the panel can switch its protections on, but not off, and cannot disable the addon`
    : `${addon} is unlocked: administrators can change it from the panel again`);
}

async function cmdStepUp(argv: string[]): Promise<void> {
  const [verb, user, ...extra] = argv;
  if (extra.length || (verb !== undefined && verb !== "trust" && verb !== "reset") || (verb === "trust") !== !!user) {
    fatal("usage: clp-addons step-up [trust <user>|reset]");
  }
  requireRoot("step-up");
  const { resetStepUp, stepUpListing, trustStepUp } = await import("../manager/step-up");
  try {
    if (!verb) {
      for (const line of stepUpListing()) log.plain(line);
      return;
    }
    if (verb === "reset") {
      resetStepUp();
      return log.ok("Every administrator's current 2FA counts in 24 hours; clp-addons step-up trust <user> makes one count now");
    }
    const trusted = trustStepUp(user!);
    log.ok(`${user}'s current 2FA can confirm switching protections off from now on`);
    for (const factor of trusted.length ? trusted : ["no 2FA yet"]) log.plain(`  ${factor}`);
  } catch (error) {
    fatal(errorMessage(error));
  }
}

async function cmdSetup(argv: string[]): Promise<void> {
  const [state, ...extra] = argv;
  if (extra.length || (state !== "on" && state !== "off")) fatal("usage: clp-addons setup on|off");
  requireRoot("setup");
  const { switchSetup } = await import("../manager/setup");
  const on = state === "on";
  if (!switchSetup(on)) log.plain(`Setup is already ${state}`);
  else log.ok(on ? "Setup is on: administrators see its guides and Action needed again" : "Setup is off: nothing is checked, and administrators get no guides, reminders or pop-ups from it");
}

async function cmdShareUsage(argv: string[]): Promise<void> {
  const [state, ...extra] = argv;
  if (extra.length || (state !== "on" && state !== "off" && state !== "status")) {
    fatal("usage: clp-addons share-usage on|off|status");
  }
  const { formatUsageSharingStatus, saveUsageSharing } = await import("../lib/usage-share");
  if (state === "status") {
    try {
      log.plain(formatUsageSharingStatus(enabledAddonNamesFast()));
    } catch (error) {
      fatal(errorMessage(error));
    }
    return;
  }
  requireRoot("share-usage");
  const enabled = state === "on";
  try {
    saveUsageSharing(enabled);
  } catch (error) {
    fatal(errorMessage(error));
  }
  if (enabled) return log.ok("Usage sharing is on: the daily update check also sends the usage shown by clp-addons share-usage status");
  log.ok("Usage sharing is off: the daily update check no longer sends usage");
}

async function cmdOverview(): Promise<void> {
  const { dashboardUrl } = await import("./dashboard");
  log.plain(`CloudPanel Addons v${CLI_VERSION.replace(/^v/, "")}`);
  log.plain(`Dashboard: ${dashboardUrl()}`);
  const enabled = enabledAddonNamesFast();
  log.plain(enabled.length ? `Enabled: ${enabled.join(", ")}` : "No addons enabled");
  log.plain("Run 'clp-addons status' for service and integration details.");
}

async function addonArgs(verb: string, argv: string[]) {
  if (argv.length === 0 || argv.some((arg) => arg.startsWith("-"))) fatal(`usage: clp-addons ${verb} <addon>...`);
  const { resolveAddon } = await import("./addons");
  return [...new Set(argv)].map((name) => resolveAddon(name));
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    if (stdio.isTerminal(0) && stdio.isTerminal(1) && process.getuid?.() === 0) {
      const { cmdMenu } = await import("./menu");
      await cmdMenu();
    } else {
      await cmdOverview();
    }
    return 0;
  }
  const [verb = "help", ...rest] = args;
  switch (verb) {
    case "overview": await cmdOverview(); return 0;
    case "--version":
    case "-v": log.plain(CLI_VERSION); return 0;
    case "install": {
      const { cmdInstall } = await import("./install");
      await cmdInstall(rest);
      return 0;
    }
    case "enable": {
      const specs = await addonArgs("enable", rest);
      const [{ addonEnabled }, { applyEnable }] = await Promise.all([
        import("../addons/catalog"),
        import("./toggle"),
      ]);
      for (const spec of specs) {
        if (addonEnabled(spec)) log.ok(`${spec.name} is already enabled`);
        else await applyEnable(spec.name);
      }
      return 0;
    }
    case "disable": {
      const specs = await addonArgs("disable", rest);
      const { applyDisable } = await import("./toggle");
      for (const spec of specs) await applyDisable(spec.name);
      return 0;
    }
    case "update": {
      const { cmdUpdate } = await import("./update");
      await cmdUpdate(rest);
      return 0;
    }
    case "recon": {
      const { runRecon } = await import("./recon");
      await runRecon();
      return 0;
    }
    case "repair": {
      const { cmdRepair } = await import("./repair");
      await cmdRepair(rest);
      return 0;
    }
    case "apt-hook": {
      const { cmdAptHook } = await import("./apt-hook");
      await cmdAptHook(rest);
      return 0;
    }
    case "sync-sites": {
      requireRoot("sync-sites");
      if (rest.length) fatal("sync-sites takes no arguments");
      const [{ enabledAddons }, { runSyncSites }] = await Promise.all([
        import("../addons/catalog"),
        import("./new-sites"),
      ]);
      await runSyncSites(enabledAddons());
      return 0;
    }
    case "sync-certificates": {
      requireRoot("sync-certificates");
      if (rest.length) fatal("sync-certificates takes no arguments");
      const [{ enabledAddons }, { runCertificateWork }] = await Promise.all([
        import("../addons/catalog"),
        import("./addon-hooks"),
      ]);
      await runCertificateWork(enabledAddons());
      return 0;
    }
    case "sync-firewall": {
      requireRoot("sync-firewall");
      if (rest.length) fatal("sync-firewall takes no arguments");
      const [{ enabledAddons }, { runFirewallWork }] = await Promise.all([
        import("../addons/catalog"),
        import("./addon-hooks"),
      ]);
      await runFirewallWork(enabledAddons());
      return 0;
    }
    case "status": {
      const { cmdStatus } = await import("./status");
      await cmdStatus();
      return 0;
    }
    // install.sh asks the binary it downloaded, naming the installed version if
    // there is one. Exit 3 is a refusal; a release from before this exits 2.
    case "check-cloudpanel": {
      const { CLOUDPANEL_RANGE, panelRefusal, readPanelVersion } = await import("../lib/cloudpanel-version");
      const refusal = panelRefusal(CLI_VERSION.replace(/^v/, ""), CLOUDPANEL_RANGE, readPanelVersion().version, rest[0]?.replace(/^v/, "") || null);
      if (refusal) log.plain(refusal);
      return refusal ? 3 : 0;
    }
    case "setup": await cmdSetup(rest); return 0;
    case "share-usage": await cmdShareUsage(rest); return 0;
    case "self-uninstall": {
      const { cmdSelfUninstall } = await import("./uninstall");
      cmdSelfUninstall(rest);
      return 0;
    }
    case "lock": await cmdLock(rest, true); return 0;
    case "unlock": await cmdLock(rest, false); return 0;
    case "step-up": await cmdStepUp(rest); return 0;
    case "action": return await cmdAction(rest);
    case "serve": {
      const { cmdServe } = await import("../manager/server");
      return await cmdServe();
    }
    case "help":
    case "--help":
    case "-h": usage(); return 0;
    default: {
      const code = await dispatchAddonCommand(verb, rest);
      if (code !== null) return code;
      log.err(`unknown command '${verb}'`);
      usage();
      return 2;
    }
  }
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (error) {
    if (error instanceof Fatal) {
      log.err(error.message);
      process.exit(1);
    }
    throw error;
  }
}
