// The panel as an installed app: what the head of CloudPanel's pages and of
// ours says about it. Panel Tweaks serves the files and holds the switch.

import { mountPath } from "./mount";
import THEME_COLOR_JS from "./assets/theme-color.client.js" with { type: "text" };

export const PANEL_APP_MANIFEST = "app.webmanifest";

/** A manifest icon, its `src` a file under Theme & Branding's own path. */
export interface PanelAppIcon { src: string; sizes: string; type: string; purpose?: "maskable" }

/** Asked for with the cookies, or Cloudflare Access and basic auth would refuse it. */
export function panelAppHeadHtml(base = mountPath("panel-tweaks")): string {
  return `<link rel="manifest" href="${base}/branding/${PANEL_APP_MANIFEST}" crossorigin="use-credentials"><meta name="theme-color" content="#ffffff"><script>${THEME_COLOR_JS}</script>`;
}
