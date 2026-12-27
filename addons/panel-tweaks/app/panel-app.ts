// The files that make the panel an installable app. The login page links them
// too, so like the branding images they are answered before the session gate.

import { PANEL_APP_MANIFEST } from "../../../lib/panel-app";
import { SECURITY_HEADERS, readStaticAssetBytes } from "../../../lib/app-http";
import ICON_PATH from "./app-icon.png" with { type: "file" };
import WORKER_JS from "./app-worker.client.js" with { type: "text" };
import { panelTweaksService } from "./service";

const ICON = "app-icon.png";
export const PANEL_APP_WORKER = "app-worker.js";
const HOST_RE = /^[a-z0-9.:[\]-]{1,253}$/i;
/** Chrome offers to install an app only with an icon at least this wide. */
const MIN_ICON_PX = 192;

/** For the browsers that installed the app before it was switched off. */
const RETIRED_WORKER_JS = "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>e.waitUntil(self.registration.unregister()));";

interface AppIcon { src: string; sizes: string; type: string; purpose?: "maskable" }

/** Theme & Branding's mark, else its favicon, else CloudPanel's cloud. */
async function appIcons(names: string[]): Promise<AppIcon[]> {
  for (const name of names) {
    if (name.endsWith(".svg")) return [{ src: name, sizes: "any", type: "image/svg+xml" }];
    if (!name.endsWith(".png")) continue;
    const image = await panelTweaksService.brandingAsset(name);
    if (!image.ok || !image.data) continue;
    const bytes = Buffer.from(image.data.data, "base64");
    if (bytes.length < 24) continue;
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (width === height && width >= MIN_ICON_PX) return [{ src: name, sizes: `${width}x${height}`, type: "image/png" }];
  }
  const cloud: AppIcon = { src: ICON, sizes: "512x512", type: "image/png" };
  // Only this one is known to keep its logo inside the circle Android cuts out.
  return [cloud, { ...cloud, purpose: "maskable" }];
}

export async function panelAppManifest(req: Request, names: string[]): Promise<Record<string, unknown>> {
  const host = (req.headers.get("host") ?? "").replace(/:443$/, "");
  const dark = /(?:^|;\s*)theme=dark(?:;|$)/.test(req.headers.get("cookie") ?? "");
  return {
    id: "/",
    // The host tells the panels of several servers apart.
    name: HOST_RE.test(host) ? `CloudPanel ${host}` : "CloudPanel",
    short_name: "CloudPanel",
    start_url: "/",
    scope: "/",
    display: "standalone",
    theme_color: dark ? "#25282f" : "#ffffff",
    background_color: dark ? "#0e1217" : "#f9fafb",
    icons: await appIcons(names),
    shortcuts: [{ name: "Dashboard", url: "/dashboard" }, { name: "Sites", url: "/" }],
  };
}

function file(req: Request, body: string | Uint8Array<ArrayBuffer>, type: string, headers: Record<string, string>): Response {
  return new Response(req.method === "HEAD" ? null : body, { headers: { ...SECURITY_HEADERS, "Content-Type": type, ...headers } });
}

export async function handlePanelAppFile(req: Request, name: string): Promise<Response | null> {
  if (name === ICON) return file(req, await readStaticAssetBytes(ICON_PATH), "image/png", { "Cache-Control": "public, max-age=86400" });
  if (name !== PANEL_APP_MANIFEST && name !== PANEL_APP_WORKER) return null;
  const appearance = await panelTweaksService.appearance();
  if (!appearance.ok || !appearance.data) return null;
  const { app, logos } = appearance.data;
  if (name === PANEL_APP_WORKER) {
    return file(req, app ? WORKER_JS : RETIRED_WORKER_JS, "text/javascript; charset=utf-8",
      // It sits below the addon's path and answers for the whole panel.
      // Cloudflare keeps a .js file for hours even with no-cache.
      { "Cache-Control": "no-store", "Service-Worker-Allowed": "/" });
  }
  if (!app) return null;
  const names = logos ? [logos.markLight, logos.markDark, logos.favicon].filter(Boolean) : [];
  return file(req, JSON.stringify(await panelAppManifest(req, names)), "application/manifest+json",
    { "Cache-Control": "private, max-age=3600" });
}
