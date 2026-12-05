import { handle } from "./app/index";
import { BRANDING_ASSET_PREFIX, handleBrandingAsset } from "./app/branding-asset";
import { panelTweaksUpkeep, runPanelTweaksAction, type PanelTweaksActionOptions } from "./action";
import { PANEL_TWEAKS_TARGETS } from "./inject/targets";
import type { AddonDefinition } from "../../lib/addon-definition";
import { PANEL_TWEAKS_SETUP } from "./setup";

export const PANEL_TWEAKS_ADDON: AddonDefinition = {
  name: "panel-tweaks",
  title: "Panel Tweaks",
  description: "UI improvements for CloudPanel: site search, sortable columns and CSV download, mobile layouts, SSL for new sites, and your own branding.",
  recommended: true,
  changed: [
    { in: "2.2.0", note: "With Search, sort and extra columns on, Redirects' stand-in sites are hidden from CloudPanel's Sites page. A Redirects (n) control counts them and, for administrators, links to Redirects." },
    { in: "2.2.0", note: "Panel Tweaks now splits into Sites, Appearance and Branding tabs, and aligns CloudPanel's Sites page margins with the rest of the panel." },
    { in: "2.0.0", note: "The PHP version CloudPanel itself runs on moved to System Tweaks." },
  ],
  targets: PANEL_TWEAKS_TARGETS,
  setup: PANEL_TWEAKS_SETUP,
  handler: handle,
  // Read by the script on CloudPanel's own Sites page, which every panel user
  // sees; root answers with the rows that page already drew for the caller.
  selfScopedRoutes: ["GET /api/panel"],
  action: runPanelTweaksAction,
  preGate: { prefix: BRANDING_ASSET_PREFIX, handle: handleBrandingAsset },
  // Measured site sizes ride the fifteen-minute repair timer rather than a
  // timer of their own; the sweep itself runs about every six hours.
  repair: {
    label: "panel tweaks",
    run: (options) => panelTweaksUpkeep((options ?? {}) as PanelTweaksActionOptions),
  },
};
