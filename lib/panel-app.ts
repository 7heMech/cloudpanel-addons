// The panel as an installed app: what the head of CloudPanel's pages and of
// ours says about it. Panel Tweaks serves the files and holds the switch.

import { mountPath } from "./mount";
import FORGET_PRESS_JS from "./assets/forget-press.client.js" with { type: "text" };
import THEME_COLOR_JS from "./assets/theme-color.client.js" with { type: "text" };

export const PANEL_APP_MANIFEST = "app.webmanifest";

/** A manifest icon, its `src` a file under Theme & Branding's own path. */
export interface PanelAppIcon { src: string; sizes: string; type: string; purpose?: "maskable" }

/**
 * The pages a press on their link already asks for. Only these: some of
 * CloudPanel's plain links restart a service or delete something, and Terminal
 * opens a session.
 */
const PRESSED_PAGES = JSON.stringify({
  prefetch: [{
    where: { and: [
      { href_matches: [
        "/", "/dashboard",
        "/site/:domain{/(settings|vhost|databases|certificates|security|users|cron-jobs|logs)}?",
        "/admin/(users|events|services|remote-backup|firewall|settings)",
        "/addons/", "/addons/:page{/}?",
      ] },
      { not: { href_matches: "/addons/terminal*" } },
    ] },
    // On press rather than on hover, so the page is as fresh as the click.
    eagerness: "conservative",
  }],
});

/** Asked for with the cookies, or Cloudflare Access and basic auth would refuse it. */
export function panelAppHeadHtml(base = mountPath("panel-tweaks")): string {
  return `<link rel="manifest" href="${base}/branding/${PANEL_APP_MANIFEST}" crossorigin="use-credentials"><meta name="theme-color" content="#ffffff"><script>${THEME_COLOR_JS}</script><script type="speculationrules">${PRESSED_PAGES}</script><script>${FORGET_PRESS_JS}</script>`;
}
