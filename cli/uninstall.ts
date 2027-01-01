import { enabledAddons } from "../addons/catalog";
import { busySites, withdrawSupervisor } from "../addons/instatic/supervisor";
import { purgeTwigCache } from "./inject";
import { withOperationLockSync } from "../lib/operation-lock";
import { CLI_BIN, LIBEXEC_DIR, PANEL_TUNNEL_NEXT_UNIT, PANEL_TUNNEL_UNIT, STATE_DIR, SYSTEMD_DIR } from "../lib/paths";
import { reconcilePhpGuard } from "../lib/php-guard";
import { reconcilePanelIdentity, stopUnits } from "./provision";
import { reconcileAnchors, reconcileNginx, reconcilePanelBlocks } from "./reconcile";
import { errorMessage } from "../lib/errors";
import { fatal, log, requireRoot } from "../lib/log";
import { refusedLogins } from "../lib/mail-hold";
import { parseFlags } from "./flags";
import { existsSync, rmSync } from "node:fs";

export function cmdSelfUninstall(argv: string[]): void {
  requireRoot("self-uninstall");
  const { positional, flags } = parseFlags(argv);
  if (positional.length > 0 || Object.keys(flags).some((flag) => flag !== "yes")) {
    fatal("self-uninstall takes only --yes; turn one addon off with clp-addons disable <addon>");
  }
  withOperationLockSync("uninstall", () => {
    const enabled = enabledAddons().map((spec) => spec.name);
    if (enabled.length > 0) {
      fatal(`disable every addon first, on the Addons page or with: clp-addons disable ${enabled.join(" ")}`);
    }
    // The second one is there only after a repair that was cut off; nothing starts it at boot.
    const tunnelKept = [PANEL_TUNNEL_UNIT, PANEL_TUNNEL_NEXT_UNIT].filter((unit) => existsSync(`${SYSTEMD_DIR}/${unit}`)).join(" and ");
    if (flags.yes !== true) {
      fatal(
        "self-uninstall removes\n" +
        `  - ${CLI_BIN}, its services and its CloudPanel changes\n` +
        `  - nothing in ${STATE_DIR}, where addon data is kept\n` +
        (tunnelKept ? `  - not ${tunnelKept}, which stays running so a tunneled panel stays reachable\n` : "") +
        "Re-run with --yes to proceed.",
      );
    }
    const busy = busySites();
    if (busy.length > 0) fatal(`Instatic is still working on ${busy.join(", ")}; try again when it has finished`);
    // Undone while the units still run, so a failure leaves an installation
    // repair can keep whole and this can be re-run.
    if (!reconcileAnchors(true, undefined, false) || !reconcilePanelBlocks(true, () => false) || !reconcileNginx(true, false)) {
      fatal("could not undo the CloudPanel changes; clp-addons is still installed, so fix the error above and re-run");
    }
    let unsupervised: string[];
    try {
      unsupervised = withdrawSupervisor();
    } catch (error) {
      fatal(`could not remove the units of the Instatic sites; clp-addons is still installed, so fix this and re-run: ${errorMessage(error)}`);
    }
    purgeTwigCache();
    stopUnits();
    if (unsupervised.length) log.warn(`nothing starts these Instatic sites again after a crash or a reboot now: ${unsupervised.join(", ")}`);
    if (tunnelKept) log.warn(`${tunnelKept} was left running because the panel may still be reached through it`);
    const refused = refusedLogins();
    if (refused.length) log.warn(`Postfix still refuses mail from these staging copies' logins, through authorized_submit_users in main.cf: ${refused.join(", ")}`);
    reconcilePanelIdentity(true, []);
    reconcilePhpGuard(false, true);
    rmSync(CLI_BIN, { force: true });
    rmSync(LIBEXEC_DIR, { recursive: true, force: true });
    log.ok(`clp-addons removed; addon data is kept in ${STATE_DIR}`);
  });
}
