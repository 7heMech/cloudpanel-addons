import { handle } from "./app/index";
import { BRANDING_ASSET_PREFIX, handleBrandingAsset } from "./app/branding-asset";
import { panelTweaksUpkeep, runPanelTweaksAction, type PanelTweaksActionOptions } from "./action";
import { PANEL_TWEAKS_TARGETS } from "./inject/targets";
import { defineAddon } from "../../lib/addon-definition";
import { tryRun } from "../../lib/command";
import { PANEL_TWEAKS_SETUP } from "./setup";

export const PANEL_TWEAKS_ADDON = defineAddon({
  name: "panel-tweaks",
  title: "Panel Tweaks",
  description: "UI improvements for CloudPanel: site search, sortable columns and CSV download, mobile layouts, SSL for new sites, and your own branding.",
  enabling: ["CloudPanel's own pages change for every panel user at once: a Sites table with search and sorting, phone layouts, and a light or dark theme that follows the device. Each has its own switch."],
  changed: [
    { in: "2.6.0", note: "CloudPanel can be installed as an app from your browser's menu, on a phone or a computer." },
    { in: "2.5.0", note: "A shorter Sites list on phones, and the header shows which page you are on." },
    { in: "2.0.0", note: "The panel's own PHP version moved to System Tweaks." },
  ],
  targets: PANEL_TWEAKS_TARGETS,
  setup: PANEL_TWEAKS_SETUP,
  handler: handle,
  // Read by the script on CloudPanel's own Sites page, which every panel user
  // sees; root answers with the rows that page already drew for the caller.
  selfScopedRoutes: ["GET /api/panel"],
  action: runPanelTweaksAction,
  preGate: { prefix: BRANDING_ASSET_PREFIX, handle: handleBrandingAsset },
  withdrawn: () => {
    tryRun("systemctl", ["stop", "clp-addon-panel-tweaks-scan"]);
  },
  // Measured site sizes ride the fifteen-minute repair timer rather than a
  // timer of their own; it queues the sweep about every six hours.
  repair: {
    label: "panel tweaks",
    run: (options) => panelTweaksUpkeep((options ?? {}) as PanelTweaksActionOptions),
  },
});
