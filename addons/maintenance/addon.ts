import { handle } from "./app/index";
import { ensureMaintenanceData, pruneMaintenanceState, runMaintenanceAction } from "./action";
import { inspectNginxMaintenance, reconcileNginxMaintenance, releaseMaintenanceSettings } from "./nginx";
import { cmdMaintenance } from "./cli";
import { log } from "../../lib/log";
import { rebaselineNote } from "../../lib/panel-holds";
import { NGINX_GLOBAL_SETTINGS, addonStateDir } from "../../lib/paths";
import { MAINTENANCE_TARGETS } from "./inject/targets";
import { defineAddon } from "../../lib/addon-definition";

export const MAINTENANCE_ADDON = defineAddon({
  name: "maintenance",
  title: "Maintenance Mode",
  description: "Show a per-site maintenance page with instant toggles and IP bypasses.",
  enabling: ["Every site's Nginx setup gets a check for maintenance mode, and Nginx reloads. Only sites with maintenance on show the page; any that had it on when you last disabled the addon have it again."],
  disabling: ["Sites in maintenance go online at once. Enabling it again puts them back into maintenance."],
  changed: [
    { in: "2.2.0", note: "Administrators can now delegate per-site Read or Site Write Maintenance Mode access to Site Managers and Users under Addons -> Access (defaults to Off). Fleet controls, global maintenance, global bypasses, and the default page remain administrator-only." },
    { in: "2.2.0", note: "The default maintenance page can be edited once on the Maintenance Mode page; every site without its own page serves the edited default." },
    { in: "2.1.0", note: "Bypasses match visitors behind Cloudflare by their own IP; a tunnel's 127.0.0.1 no longer bypasses." },
    { in: "2.1.0", note: "An edit to /etc/nginx/global_settings holds maintenance updates until clp-addons repair --rebaseline." },
  ],
  targets: MAINTENANCE_TARGETS,
  // Nginx workers stat its flags and read its pages, without listing which sites have any.
  stateDirMode: 0o711,
  handler: handle,
  action: runMaintenanceAction,
  // A site deleted from CloudPanel leaves its state behind, and a site created
  // again under its name would otherwise come back serving the 503 page.
  panelBlock: {
    label: "Maintenance",
    reconcile: (enabled, quiet, accept) => {
      if (enabled) ensureMaintenanceData(addonStateDir("maintenance"));
      const result = reconcileNginxMaintenance({ enabled, accept });
      if (result.rebaselined) {
        log.ok(rebaselineNote(result.settingsPath, "its package", result.rebaselined.from, result.rebaselined.to));
      }
      if (result.state === "ok" || (!enabled && result.state === "missing")) {
        if (result.changed && !quiet) log.ok(enabled ? "Nginx maintenance check injected and verified" : "Nginx maintenance check removed and verified");
        return true;
      }
      log.err(`Nginx maintenance check: ${result.detail ?? result.state}`);
      return false;
    },
    inspect: () => {
      const status = inspectNginxMaintenance();
      if (status.state === "ok") return { ok: true, text: "Site Checks Injected & Verified ✓" };
      const refusal = status.refusal;
      return {
        ok: false,
        text: status.detail ?? "Needs repair",
        hold: refusal && {
          file: status.settingsPath, addons: ["Maintenance Mode"], reason: refusal.reason,
          package: refusal.package ?? "its package", recorded: refusal.recorded, installed: refusal.installed,
        },
      };
    },
  },
  commands: {
    maintenance: { usage: "maintenance <domain> [on|off|status]", root: true, enabledOnly: true, run: cmdMaintenance },
  },
  conffiles: [{ path: NGINX_GLOBAL_SETTINGS, marker: "# clp-addons:maintenance:start", release: () => releaseMaintenanceSettings() }],
  repair: {
    label: "maintenance state (prune)",
    run: async () => {
      const removed = pruneMaintenanceState();
      return removed.length ? `removed the state of ${removed.length} deleted site${removed.length === 1 ? "" : "s"}` : null;
    },
  },
});
