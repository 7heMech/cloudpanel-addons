import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PanelAppearance } from "../addons/panel-tweaks/action";
import { DEFAULT_BRANDING, type Branding } from "../addons/panel-tweaks/branding";
import { BRANDING_ASSET_PREFIX, handleBrandingAsset } from "../addons/panel-tweaks/app/branding-asset";
import { panelTweaksService } from "../addons/panel-tweaks/app/service";
import { panelAppSnippet } from "../addons/panel-tweaks/inject/panel-app";
import { PANEL_TWEAKS_TARGETS } from "../addons/panel-tweaks/inject/targets";
import { SECURITY_HEADERS } from "../lib/app-http";
import { renderLayout } from "../lib/app-ui";
import { forgetPanelLogos, refreshPanelLogos } from "../lib/panel-logos";

interface Manifest { name: string; start_url: string; scope: string; display: string; theme_color: string; icons: { src: string; sizes: string; type: string; purpose?: string }[] }

const original = { ...panelTweaksService };
let state: PanelAppearance = { logos: null, app: true };
const images = new Map<string, Buffer>();

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

const logos = (own: Partial<Branding["logos"]>): Branding["logos"] => ({ ...DEFAULT_BRANDING.logos, ...own });

beforeEach(() => {
  state = { logos: null, app: true };
  images.clear();
  panelTweaksService.appearance = async () => ({ ok: true, data: state });
  panelTweaksService.brandingAsset = async (name) => images.has(name)
    ? { ok: true, data: { type: "image/png", data: images.get(name)!.toString("base64") } }
    : { ok: false, error: "no such branding image" };
});
afterEach(() => { Object.assign(panelTweaksService, original); });

const get = (name: string, headers: Record<string, string> = {}, method = "GET") =>
  handleBrandingAsset(new Request(`http://x/addons${BRANDING_ASSET_PREFIX}${name}`, { headers, method }), `${BRANDING_ASSET_PREFIX}${name}`);

async function manifest(headers: Record<string, string> = {}): Promise<Manifest> {
  const reply = await get("app.webmanifest", { host: "cp.example.com", ...headers });
  expect(reply!.headers.get("Content-Type")).toBe("application/manifest+json");
  return await reply!.json() as Manifest;
}

test("the manifest covers the whole panel, names the host and follows the theme", async () => {
  const light = await manifest();
  expect(light).toMatchObject({ name: "CloudPanel cp.example.com", start_url: "/", scope: "/", display: "standalone", theme_color: "#ffffff" });
  expect(light.icons.map(({ sizes, purpose }) => [sizes, purpose])).toEqual([["512x512", undefined], ["512x512", "maskable"]]);
  expect((await manifest({ cookie: "a=b; theme=dark" })).theme_color).toBe("#25282f");
  expect((await manifest({ host: "cp.example.com:8443" })).name).toBe("CloudPanel cp.example.com:8443");
  expect((await manifest({ host: 'x"<script>' })).name).toBe("CloudPanel");
});

test("the icon is the mark, else the favicon, and only when a browser can install with it", async () => {
  const mark = `${"a".repeat(64)}.png`, favicon = `${"b".repeat(64)}.png`, drawn = `${"c".repeat(64)}.svg`;
  state.logos = logos({ markDark: mark, favicon });
  images.set(mark, png(256, 256)).set(favicon, png(512, 512));
  expect((await manifest()).icons).toEqual([{ src: mark, sizes: "256x256", type: "image/png" }]);
  images.set(mark, png(400, 200));
  expect((await manifest()).icons[0]!.src).toBe(favicon);
  images.set(favicon, png(32, 32));
  expect((await manifest()).icons[0]!.src).toBe("app-icon.png");
  images.clear();
  expect((await manifest()).icons[0]!.src).toBe("app-icon.png");
  state.logos = logos({ markLight: drawn });
  expect((await manifest()).icons).toEqual([{ src: drawn, sizes: "any", type: "image/svg+xml" }]);
});

test("the icon is a 512px PNG", async () => {
  const reply = await get("app-icon.png");
  const bytes = Buffer.from(await reply!.arrayBuffer());
  expect(bytes.subarray(1, 4).toString()).toBe("PNG");
  expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([512, 512]);
});

interface FakeEvent { request: { mode: string; method: string }; respondWith(reply: Promise<Response>): void }

async function runWorker(source: string, onLine: boolean, request: { mode: string; method: string }): Promise<Response | null> {
  const listeners: Record<string, (event: FakeEvent) => void> = {};
  const self = { addEventListener: (type: string, listener: (event: FakeEvent) => void) => { listeners[type] = listener; } };
  new Function("self", "navigator", "fetch", source)(self, { onLine }, async () => { throw new Error("offline"); });
  let reply: Promise<Response> | null = null;
  listeners.fetch!({ request, respondWith: (given) => { reply = given; } });
  return reply;
}

test("the worker answers a page only while the device is offline, and keeps no copies", async () => {
  const served = (await get("app-worker.js"))!;
  expect(served.headers.get("Service-Worker-Allowed")).toBe("/");
  expect(served.headers.get("Cache-Control")).toBe("no-store");
  const source = await served.text();
  expect(source).not.toMatch(/\bcaches\b/);
  const page = { mode: "navigate", method: "GET" };
  expect(await runWorker(source, true, page)).toBeNull();
  expect(await runWorker(source, false, { mode: "navigate", method: "POST" })).toBeNull();
  expect(await runWorker(source, false, { mode: "cors", method: "GET" })).toBeNull();
  const offline = (await runWorker(source, false, page))!;
  expect(offline.status).toBe(503);
  expect(await offline.text()).toContain("No connection");
});

test("switched off, there is no manifest and the worker removes itself", async () => {
  state.app = false;
  expect(await get("app.webmanifest")).toBeNull();
  const source = await (await get("app-worker.js"))!.text();
  expect(source).toContain("unregister()");
  expect(source).not.toContain("fetch");
  expect(panelAppSnippet(false, "/addons/panel-tweaks")).toBe("");
});

test("nothing is answered without root's word, or to anything but a read", async () => {
  expect(await get("app.webmanifest", {}, "POST")).toBeNull();
  expect(await get("app.json")).toBeNull();
  panelTweaksService.appearance = async () => ({ ok: false, error: "the gateway did not answer" });
  expect(await get("app.webmanifest")).toBeNull();
  expect(await get("app-worker.js")).toBeNull();
});

test("all three of CloudPanel's layouts link the manifest, with cookies", () => {
  const snippet = panelAppSnippet(true, "/addons/panel-tweaks");
  expect(snippet).toContain('<link rel="manifest" href="/addons/panel-tweaks/branding/app.webmanifest" crossorigin="use-credentials">');
  expect(snippet).toContain("/addons/panel-tweaks/branding/app-worker.js");
  expect(snippet).not.toContain("WORKER_URL");
  expect(PANEL_TWEAKS_TARGETS.filter(({ slug }) => slug.startsWith("app-head")).map(({ template, required }) => [template, required])).toEqual([
    ["Frontend/layout.html.twig", false], ["Admin/layout.html.twig", false], ["Frontend/Login/layout.html.twig", false],
  ]);
  expect(SECURITY_HEADERS["Content-Security-Policy"]).toContain("manifest-src 'self'");
});

test("the addon pages link it too, only while it is switched on", async () => {
  const head = () => renderLayout("T", "", { base: "/addons/dns", script: "", user: "ops" }).split("</head>")[0]!;
  const linked = '<link rel="manifest" href="/addons/panel-tweaks/branding/app.webmanifest"';
  try {
    await refreshPanelLogos(true, async () => ({ ok: true, data: { logos: null, app: true } }));
    expect(head()).toContain(linked);
    await refreshPanelLogos(false);
    expect(head()).not.toContain(linked);
    await refreshPanelLogos(true, async () => ({ ok: true, data: { logos: null, app: false } }));
    expect(head()).not.toContain(linked);
  } finally {
    forgetPanelLogos();
  }
});
