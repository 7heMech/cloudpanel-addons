import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import { BRANDING_ASSET_PREFIX, handleBrandingAsset } from "../addons/panel-tweaks/app/branding-asset";
import { panelAppSnippet } from "../addons/panel-tweaks/inject/panel-app";
import { PANEL_TWEAKS_TARGETS } from "../addons/panel-tweaks/inject/targets";
import { SECURITY_HEADERS } from "../lib/app-http";
import { renderLayout } from "../lib/app-ui";
import { forgetPanelLogos, panelAppOn, refreshPanelLogos, type PanelAppearance } from "../lib/panel-logos";

interface Manifest { name: string; short_name: string; start_url: string; scope: string; display: string; theme_color: string; background_color: string; icons: PanelAppearance["icons"] }

/** What root last answered, as the manager keeps it. */
async function answer(own: Partial<PanelAppearance> = {}): Promise<void> {
  forgetPanelLogos();
  await refreshPanelLogos(true, async () => ({ ok: true, data: { logos: null, app: true, icons: [], ...own } }));
}

beforeEach(() => answer());
afterEach(forgetPanelLogos);

const get = (name: string, headers: Record<string, string> = {}, method = "GET") =>
  handleBrandingAsset(new Request(`http://x/addons${BRANDING_ASSET_PREFIX}${name}`, { headers, method }), `${BRANDING_ASSET_PREFIX}${name}`);

async function manifest(headers: Record<string, string> = {}): Promise<Manifest> {
  const reply = await get("app.webmanifest", { host: "cp.example.com", ...headers });
  expect(reply!.headers.get("Content-Type")).toBe("application/manifest+json");
  expect(reply!.headers.get("Cache-Control")).toStartWith("private");
  return await reply!.json() as Manifest;
}

test("the manifest covers the whole panel, names the host and follows the theme", async () => {
  const light = await manifest();
  expect(light).toMatchObject({ name: "CloudPanel cp.example.com", short_name: "CloudPanel", start_url: "/", scope: "/", display: "standalone", theme_color: "#006ad0", background_color: "#006ad0" });
  expect(light.icons.map(({ src, sizes, purpose }) => [src, sizes, purpose]))
    .toEqual([["app-icon.png", "512x512", undefined], ["app-icon-maskable.png", "512x512", "maskable"]]);
  expect((await manifest({ host: "cp.example.com:8443" })).name).toBe("CloudPanel cp.example.com:8443");
  expect((await manifest({ host: "cp.example.com:443" })).name).toBe("CloudPanel cp.example.com");
  expect(await manifest({ host: 'x"<script>' })).toMatchObject({ name: "CloudPanel", short_name: "CloudPanel" });
});

test("the operator's icon replaces the cloud, which only stands behind an SVG", async () => {
  const png = { src: `${"a".repeat(64)}.png`, sizes: "256x256", type: "image/png" };
  const svg = { src: `${"b".repeat(64)}.svg`, sizes: "any", type: "image/svg+xml" };
  const icons = async (own: PanelAppearance["icons"]) => { await answer({ icons: own }); return (await manifest()).icons.map(({ src }) => src); };
  expect(await icons([png])).toEqual([png.src]);
  expect(await icons([svg, png])).toEqual([svg.src, png.src]);
  expect(await icons([svg])).toEqual([svg.src, "app-icon.png"]);
  expect(await manifest()).toMatchObject({ theme_color: "#ffffff", background_color: "#f9fafb" });
  expect(await manifest({ cookie: "a=b; theme=dark" })).toMatchObject({ theme_color: "#25282f", background_color: "#0e1217" });
});

test("both icons are 512px PNGs", async () => {
  for (const name of ["app-icon.png", "app-icon-maskable.png"]) {
    const bytes = Buffer.from(await (await get(name))!.arrayBuffer());
    expect(bytes.subarray(1, 4).toString()).toBe("PNG");
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([512, 512]);
    const head = await get(name, {}, "HEAD");
    expect([head!.status, (await head!.arrayBuffer()).byteLength]).toEqual([200, 0]);
  }
  expect(await get("constructor")).toBeNull();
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
  await answer({ app: false });
  expect(await get("app.webmanifest")).toBeNull();
  const source = await (await get("app-worker.js"))!.text();
  const listeners: Record<string, (event: { waitUntil(done: Promise<unknown>): void }) => void> = {};
  const calls: string[] = [];
  new Function("self", source)({
    addEventListener: (type: string, listener: (typeof listeners)[string]) => { listeners[type] = listener; },
    skipWaiting: () => { calls.push("skipWaiting"); },
    registration: { unregister: async () => { calls.push("unregister"); } },
  });
  expect(Object.keys(listeners)).toEqual(["install", "activate"]);
  listeners.install!({ waitUntil: () => {} });
  listeners.activate!({ waitUntil: () => {} });
  expect(calls).toEqual(["skipWaiting", "unregister"]);
  expect(panelAppSnippet(false, "/addons/panel-tweaks")).toBe("");
});

test("nothing is answered without root's word, or to anything but a read", async () => {
  expect(await get("app.webmanifest", {}, "POST")).toBeNull();
  expect(await get("app.json")).toBeNull();
  // No answer must not read as switched off, which would remove the worker.
  forgetPanelLogos();
  await refreshPanelLogos(true, async () => ({ ok: false, error: "the gateway did not answer" }));
  expect(await get("app.webmanifest")).toBeNull();
  expect(await get("app-worker.js")).toBeNull();
});

test("whoever waited for an answer from before a change gets the one after it", async () => {
  forgetPanelLogos();
  const old = Promise.withResolvers<void>();
  let asked = 0;
  const first = refreshPanelLogos(true, async () => {
    const app = ++asked > 1;
    if (!app) await old.promise;
    return { ok: true, data: { logos: null, app, icons: [] } };
  });
  await Promise.resolve();
  expect(asked).toBe(1);
  forgetPanelLogos();
  old.resolve();
  await first;
  expect([asked, panelAppOn()]).toEqual([2, true]);
});

test("a question that fails at once does not stop the next one", async () => {
  forgetPanelLogos();
  await refreshPanelLogos(true, () => { throw new Error("no socket"); });
  expect(panelAppOn()).toBe(false);
  setSystemTime(Date.now() + 6_000);
  try {
    await refreshPanelLogos(true, async () => ({ ok: true, data: { logos: null, app: true, icons: [] } }));
    expect(panelAppOn()).toBe(true);
  } finally {
    setSystemTime();
  }
});

test("the window's colour follows the panel's theme switch", async () => {
  const classes = new Set<string>();
  const meta = { content: "" };
  let changed = () => {};
  const observed: unknown[] = [];
  const documentElement = { classList: { contains: (name: string) => classes.has(name) } };
  const source = await Bun.file(join(import.meta.dir, "../lib/assets/theme-color.client.js")).text();
  new Function("document", "MutationObserver", source)(
    { documentElement, querySelector: () => meta },
    class { constructor(listener: () => void) { changed = listener; } observe(...args: unknown[]) { observed.push(...args); } });
  expect(observed).toEqual([documentElement, { attributeFilter: ["class"] }]);
  expect(meta.content).toBe("#ffffff");
  classes.add("dark");
  changed();
  expect(meta.content).toBe("#25282f");
});

test("only the installed app registers the worker", () => {
  const source = /<script>((?:(?!<\/script>).)*serviceWorker(?:(?!<\/script>).)*)<\/script>/s.exec(panelAppSnippet(true, "/addons/panel-tweaks"))![1]!;
  const registered = (standalone: boolean) => {
    const calls: unknown[][] = [];
    const window = { addEventListener: (_: string, listener: () => void) => listener() };
    const navigator = { serviceWorker: { register: async (...args: unknown[]) => { calls.push(args); } } };
    new Function("window", "navigator", "matchMedia", source)(window, navigator, () => ({ matches: standalone }));
    return calls;
  };
  expect(registered(false)).toEqual([]);
  expect(registered(true)).toEqual([["/addons/panel-tweaks/branding/app-worker.js", { scope: "/" }]]);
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
  expect(head()).toContain(linked);
  await refreshPanelLogos(false);
  expect(head()).not.toContain(linked);
  await answer({ app: false });
  expect(head()).not.toContain(linked);
});

test("a press asks early for the panel's pages, and for no link that does something", () => {
  const rules = JSON.parse(/<script type="speculationrules">(.*?)<\/script>/s.exec(panelAppSnippet(true, "/addons/panel-tweaks"))![1]!) as
    { prefetch: { where: { and: [{ href_matches: string[] }, { not: { href_matches: string } }] }; eagerness: string }[] };
  const [{ where: { and: [pages, never] }, eagerness }] = rules.prefetch as [typeof rules.prefetch[number]];
  expect(eagerness).toBe("conservative");
  const matches = (path: string) => {
    const hit = (pattern: string) => new URLPattern({ pathname: pattern }).test(new URL(path, "https://cp.example.com").href);
    return pages.href_matches.some(hit) && !hit(never.not.href_matches);
  };
  for (const path of ["/", "/dashboard", "/site/example.com", "/site/example.com/settings", "/site/example.com/logs", "/admin/users",
    "/addons/", "/addons/dns", "/addons/dns/", "/addons/git/?domain=example.com"]) expect([path, matches(path)]).toEqual([path, true]);
  for (const path of ["/logout", "/admin/service/restart/nginx", "/admin/instance/restart", "/admin/user/delete/2", "/site/installed/wordpress",
    "/site/example.com/file-manager", "/site/example.com/certificate/delete/1", "/site/example.com/page-speed/purge", "/site/example.com/varnish-cache/purge",
    "/admin/notification/mark/read/1", "/addons/terminal/", "/addons/terminal/root", "/addons/wp-tools/api/login"]) expect([path, matches(path)]).toEqual([path, false]);
});

test("a press that opens nothing here drops the page it asked for", async () => {
  const source = await Bun.file(join(import.meta.dir, "../lib/assets/forget-press.client.js")).text();
  const press = (clicked: { ctrlKey?: boolean; altKey?: boolean; defaultPrevented?: boolean } | null, supported = true, target = "") => {
    const listeners: Record<string, (event: object) => void> = {};
    let removed = 0;
    const added: string[] = [];
    const old = { textContent: "rules", remove: () => { removed++; } };
    const document = {
      querySelectorAll: () => [old],
      createElement: () => ({ type: "", textContent: "" }),
      head: { append: (script: { textContent: string }) => { added.push(script.textContent); } },
    };
    new Function("addEventListener", "document", "setTimeout", "HTMLScriptElement", source)(
      (type: string, listener: (event: object) => void) => { listeners[type] = listener; }, document,
      // The click arrives between the release and the timer.
      (run: () => void) => { if (clicked) listeners.click!(clicked); run(); }, { supports: () => supported });
    if (!supported) return [Object.keys(listeners).length, added];
    listeners.pointerdown!({ target: { closest: () => ({ target }) } });
    listeners.pointerup!({});
    return [removed, added];
  };
  expect(press({})).toEqual([0, []]);
  expect(press(null)).toEqual([1, ["rules"]]);
  expect(press({ ctrlKey: true })).toEqual([1, ["rules"]]);
  expect(press({ altKey: true })).toEqual([1, ["rules"]]);
  expect(press({ defaultPrevented: true })).toEqual([1, ["rules"]]);
  expect(press({}, true, "_blank")).toEqual([1, ["rules"]]);
  expect(press(null, false)).toEqual([0, []]);
});
