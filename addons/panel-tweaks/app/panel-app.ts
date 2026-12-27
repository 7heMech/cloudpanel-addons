// The files that make the panel an installable app. The login page links them
// too, so like the branding images they are answered before the session gate.

import { PANEL_APP_MANIFEST, type PanelAppIcon } from "../../../lib/panel-app";
import { panelAppearance } from "../../../lib/panel-logos";
import { SECURITY_HEADERS, readStaticAssetBytes } from "../../../lib/app-http";
import ICON_PATH from "./app-icon.png" with { type: "file" };
import WORKER_JS from "./app-worker.client.js" with { type: "text" };

const ICON = "app-icon.png";
export const PANEL_APP_WORKER = "app-worker.js";
const HOST_RE = /^[a-z0-9.:[\]-]{1,253}$/i;
/** For the browsers that installed the app before it was switched off. */
const RETIRED_WORKER_JS = "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>e.waitUntil(self.registration.unregister()));";

const CLOUD: PanelAppIcon = { src: ICON, sizes: "512x512", type: "image/png" };

export function panelAppManifest(req: Request, own: PanelAppIcon[]): Record<string, unknown> {
  const sent = (req.headers.get("host") ?? "").replace(/:443$/, "");
  const host = HOST_RE.test(sent) ? sent : "";
  const dark = /(?:^|;\s*)theme=dark(?:;|$)/.test(req.headers.get("cookie") ?? "");
  return {
    id: "/",
    // The host tells the panels of several servers apart, under an icon too.
    name: host ? `CloudPanel ${host}` : "CloudPanel",
    short_name: host || "CloudPanel",
    start_url: "/",
    scope: "/",
    display: "standalone",
    theme_color: dark ? "#25282f" : "#ffffff",
    background_color: dark ? "#0e1217" : "#f9fafb",
    icons: own.length
      ? [...own, ...(own.some(({ type }) => type === CLOUD.type) ? [] : [CLOUD])]
      // Only the cloud is known to fit the circle Android cuts out.
      : [CLOUD, { ...CLOUD, purpose: "maskable" }],
    shortcuts: [{ name: "Dashboard", url: "/dashboard" }, { name: "Sites", url: "/" }],
  };
}

function file(req: Request, body: string | Uint8Array<ArrayBuffer>, type: string, headers: Record<string, string>): Response {
  return new Response(req.method === "HEAD" ? null : body, { headers: { ...SECURITY_HEADERS, "Content-Type": type, ...headers } });
}

export async function handlePanelAppFile(req: Request, name: string): Promise<Response | null> {
  if (name === ICON) return file(req, await readStaticAssetBytes(ICON_PATH), "image/png", { "Cache-Control": "public, max-age=86400" });
  if (name !== PANEL_APP_MANIFEST && name !== PANEL_APP_WORKER) return null;
  const appearance = await panelAppearance();
  if (!appearance) return null;
  if (name === PANEL_APP_WORKER) {
    return file(req, appearance.app ? WORKER_JS : RETIRED_WORKER_JS, "text/javascript; charset=utf-8",
      // It sits below the addon's path and answers for the whole panel.
      // Cloudflare keeps a .js file for hours even with no-cache.
      { "Cache-Control": "no-store", "Service-Worker-Allowed": "/" });
  }
  if (!appearance.app) return null;
  return file(req, JSON.stringify(panelAppManifest(req, appearance.icons)), "application/manifest+json",
    { "Cache-Control": "private, max-age=60" });
}
