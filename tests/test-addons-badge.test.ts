// The badge on the Addons link of the addon pages, and the reason beside Setup in
// its menu, with the pages' own scripts and markup.
import { describe, expect, test } from "bun:test";
import APP_UI_CSS from "../lib/assets/app-ui.css" with { type: "text" };
import SETUP_GUIDE_LOADER from "../lib/assets/setup-guide-loader.client.js" with { type: "text" };
import { renderLayout } from "../lib/app-ui";
import type { ManagerJobView } from "../manager/action";
import type { SetupItem, SetupView, ViewerBadge } from "../manager/setup";
import ADDON_GROUPS_JS from "../manager/addon-groups.client.js" with { type: "text" };
import MANAGER_INDEX_JS from "../manager/views.client.js" with { type: "text" };
import SETUP_PAGE_JS from "../manager/setup-page.client.js" with { type: "text" };
import { setupPanelHtml } from "../manager/setup-view";
import { indexPage, notFoundPage, setupPage, updatePage } from "../manager/views";
import { El, newPage } from "./page-dom";

const KEY = "clp-addons-badge";
const badge = (over: Partial<ViewerBadge> = {}): ViewerBadge => ({ actions: 0, steps: 0, news: false, user: "ops", ...over });
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A page of ours in a browser tab: the header's script with what the server knows of the badge, then the page's. */
async function open(response: Response, options: { kept?: ViewerBadge; answer?: unknown; script?: string } = {}) {
  const html = await response.text();
  const { page, document } = newPage();
  const storage: Record<string, string> = options.kept ? { [KEY]: JSON.stringify(options.kept) } : {};
  const requests: string[] = [];
  const sent: { url: string; body?: string; headers: Record<string, string> }[] = [];
  let accepts = true;
  let answer: unknown = options.answer ?? { ok: false };
  let readyState = "loading";
  let repainted = "";
  page.body.innerHTML = html.slice(html.indexOf("<body>") + 6, html.indexOf("</body>"));
  const documentElement = { classList: { contains: () => false } };
  const globals: Record<string, unknown> = {
    window: { addEventListener() {}, matchMedia: () => ({ matches: true }) },
    document: Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(document), readyState: { get: () => readyState }, documentElement: { value: documentElement } }),
    CLP_ROOT: document, CLP_BASE: "/addons", Element: El,
    location: { href: "https://panel.example/addons/", pathname: "/addons/", search: "", hash: "", hostname: "panel.example", port: "", protocol: "https:", origin: "https://panel.example" },
    history: { replaceState() {} }, localStorage: { getItem: () => null, setItem() {} }, CSS: { escape: (value: string) => value },
    sessionStorage: { getItem: (key: string) => storage[key] ?? null, setItem: (key: string, value: string) => { storage[key] = value; }, removeItem: (key: string) => { delete storage[key]; } },
    csrf: () => "tok", notify() {}, clearNotice() {}, flashTarget() {},
    repaintView: (holder: El, markup: string) => { holder.innerHTML = markup; },
    repaintPage: async () => { document.getElementById("clp-content")!.innerHTML = repainted; return true; },
    MutationObserver: class { observe() {} disconnect() {} }, announce() {},
    IntersectionObserver: class { observe() {} disconnect() {} },
    fetch: async (url: string, init: { body?: string; headers?: Record<string, string> } = {}) => {
      requests.push(url);
      sent.push({ url, body: init.body, headers: init.headers ?? {} });
      return { ok: accepts, json: async () => answer };
    },
  };
  // One scope, as one page has, with the header's inline script as the server wrote it.
  const loaderCall = html.includes("clpGuide.start();</script>") ? "clpGuide.start();" : "";
  const badgeCall = /clpGuide\.badge\(\{.*?\}\);(?=(?:clpGuide\.start\(\);)?<\/script>)/.exec(html)?.[0] ?? "";
  const link = () => page.body.querySelector(".clp-addon-nav")!;
  const drawn = (el: El | null) => {
    const mark = el?.querySelector(".clp-addons-badge");
    return mark ? `${mark.className.replace("clp-addons-badge is-", "")}${mark.textContent}` : null;
  };
  const state = () => {
    const setup = document.getElementById("clp-setup-tab");
    return { link: drawn(link()), label: link().getAttribute("aria-label"), setup: setup && (setup.getAttribute("aria-label") ?? setup.textContent), mark: drawn(setup) };
  };
  const during: ReturnType<typeof state>[] = [];
  const api = new Function(...Object.keys(globals), "during", `${SETUP_GUIDE_LOADER}${badgeCall}${loaderCall}\nduring();\n${options.script ?? ""}
    return { clpGuide, ${[options.script?.includes(MANAGER_INDEX_JS) && "managerJobFinished", options.script?.includes(ADDON_GROUPS_JS) && "toggleNotes, readAll", options.script?.includes(SETUP_PAGE_JS) && "setupRefresh"].filter(Boolean).join()} };`)(
    ...Object.values(globals), () => during.push(state())) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  readyState = "complete";
  const first = during[0]!;
  await settle();
  return {
    page, api, requests, sent, refuse: () => { accepts = false; }, state, storage, first,
    answer: (value: unknown) => { answer = value; },
    async repaint(next: Response) { repainted = /<div id="clp-content">([\s\S]*)<\/div><\/main>/.exec(await next.text())![1]!; },
  };
}

const index = (over: Parameters<typeof indexPage>[2] = {}, enabled = ["dns", "maintenance"]) =>
  indexPage(enabled, null, { available: ["stager"], version: "2.5.0", since: "2.5.0", user: "ops", locks: () => "unlocked", unitInstalled: () => true, setupOff: () => false, ...over });
const reply = (state: ViewerBadge) => ({ ok: true, badge: state });

describe("the header of an addon page", () => {
  const layout = (over: Partial<Parameters<typeof renderLayout>[2]> = {}) => renderLayout("T", "", { base: "/addons/dns", script: "", user: "ops", ...over });

  test("has Setup only in the Addons menu, with the badge's script right after it", () => {
    for (const html of [layout(), layout({ base: "/addons", tab: "setup" })]) {
      const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
      expect(header.match(/\/addons\/setup"/g)).toHaveLength(1);
      expect(html).not.toMatch(/clp-setup-(button|chip|nav|dot|shown)/);
      // After the whole menu, so Setup's own mark is there from the first paint too. No tooltip: it would cover the menu.
      expect(html).toMatch(/<button class="clp-addon-primary-link clp-addon-nav is-active"[^>]* data-user="ops">[^<]*<\/button>[\s\S]*?<\/div>\s*<\/div>\s*<script>/);
      expect(/<button [^>]*clp-addon-nav[^>]*>/.exec(html)![0]).not.toContain("title=");
      expect(html.split("var clpGuide =")).toHaveLength(2);
      // The root shell keeps its place at the end of the phone's row.
      expect(header).toMatch(/clp-root-shell-nav" data-clp-root-shell hidden/);
    }
    // Setup answers for itself; asking there too would open the pop-up it deals with.
    expect(layout()).toContain("clpGuide.start();</script>");
    expect(layout({ base: "/addons", tab: "setup" })).not.toContain("clpGuide.start();");
  });

  test("draws none of it for anyone but an administrator", () => {
    const html = layout({ admin: false });
    for (const gone of ["clp-addon-nav\"", "clpGuide", "clp-addons-badge", "data-user"]) expect(html).not.toContain(gone);
  });

  test("puts its links where CloudPanel does on a desktop, and leaves the phone's row alone", () => {
    // As the build rewrites it: everything outside a media query, and what each width adds.
    const css = APP_UI_CSS.replace(/\s+/g, " ");
    const nav = [...css.matchAll(/\.clp-addon-primary-nav \{[^}]*?\bgap: ([^;]+);/g)].map((match) => match[1]);
    expect(nav).toEqual(["14.45px", "0"]);
    expect(css).toMatch(/@media \(width >= 761px\) \{ \.clp-addon-primary-link \{ padding-top: 1px; \}/);
  });
});

describe("the badge on an addon page", () => {
  test("is there from the first paint, stays on the Addons page, and one request keeps it right", async () => {
    const tab = await open(index(), { kept: badge({ actions: 1 }), answer: reply(badge({ actions: 1 })) });
    expect(tab.first).toEqual({ link: "action!", label: "Addons menu: 1 item needs action", setup: "Setup: 1 needs action", mark: "action!" });
    expect(tab.state()).toEqual(tab.first);
    expect(tab.requests).toEqual(["/addons/api/setup/guide?addons=1"]);
    tab.answer(reply(badge()));
  });

  test("comes from the server where the tab knows nothing yet, and fades in only when it comes later", async () => {
    const known = await open(index({ badge: badge({ steps: 3 }) }), { answer: reply(badge({ steps: 3 })) });
    expect(known.first).toEqual({ link: "dot", label: "Addons menu: open Setup steps", setup: "Setup: 3 steps left", mark: "dot" });
    const later = await open(index(), { answer: reply(badge({ steps: 3 })) });
    expect(later.first).toEqual({ link: null, label: "Addons menu", setup: "Setup", mark: null });
    expect(later.state()).toEqual({ ...known.first, link: "dot is-entering", mark: "dot is-entering" });
  });

  test("cannot end the script the page carries it in", async () => {
    const html = await index({ badge: badge({ user: "</script><b>" }), user: "</script><b>" }).text();
    expect(html).toContain('clpGuide.badge({"actions":0,"steps":0,"news":false,"user":"\\u003c/script>\\u003cb>"})');
  });

  test("another administrator's is never drawn, on the link or the tab", async () => {
    const theirs = badge({ actions: 2, steps: 1, user: "second" });
    const none = { link: null, label: "Addons menu", setup: "Setup", mark: null };
    const kept = await open(index(), { kept: theirs, answer: reply(theirs) });
    expect([kept.first, kept.state()]).toEqual([none, none]);
    expect(kept.storage).toEqual({});
    expect((await open(index({ badge: theirs }))).first).toEqual(none);
    // A page that does not say whose it is draws nobody's.
    expect((await open(index({ user: undefined }), { kept: badge({ actions: 1 }) })).first).toEqual(none);
  });
});

describe("Setup in the menu", () => {
  test("says what needs action before the steps left, one or more, and nothing for release notes", async () => {
    const tab = async (over: Partial<ViewerBadge>) => { const { first } = await open(index(), { kept: badge(over) }); return [first.setup, first.mark, first.link]; };
    expect(await tab({ actions: 1, steps: 3, news: true })).toEqual(["Setup: 1 needs action", "action!", "action!"]);
    expect(await tab({ actions: 2 })).toEqual(["Setup: 2 need action", "action!", "action!"]);
    expect(await tab({ steps: 3, news: true })).toEqual(["Setup: 3 steps left", "dot", "dot"]);
    expect(await tab({ steps: 1 })).toEqual(["Setup: 1 step left", "dot", "dot"]);
    expect(await tab({ news: true })).toEqual(["Setup", null, "dot"]);
    expect(await tab({})).toEqual(["Setup", null, null]);
  });

  test("has it from the first paint on an addon's page and on each of our own, one that knows nothing yet included", async () => {
    const pages: Record<string, () => Response> = {
      addon: () => new Response(renderLayout("DNS", "<h1>DNS</h1>", { base: "/addons/dns", script: "", user: "ops" })),
      updates: () => updatePage(null, "2.5.0", { user: "ops" }),
      missing: () => notFoundPage(null, { user: "ops" }),
      setup: () => setupPage({ off: false, actions: [], steps: [], guides: [] }, null, { user: "ops" }),
    };
    const names: Record<string, string> = { updates: "Updates, Addons menu", setup: "Setup, Addons menu" };
    for (const [name, draw] of Object.entries(pages)) {
      const page = names[name] ?? "Addons menu";
      const { first } = await open(draw(), { kept: badge({ steps: 2 }) });
      expect(first, name).toEqual({ link: "dot", label: `${page}: open Setup steps`, setup: "Setup: 2 steps left", mark: "dot" });
      expect((await open(draw())).first, name).toEqual({ link: null, label: page, setup: "Setup", mark: null });
    }
  });

  test("goes back to plain once its reason is gone", async () => {
    const tab = await open(index(), { kept: badge({ steps: 1 }), answer: reply(badge()) });
    expect(tab.first.setup).toBe("Setup: 1 step left");
    expect(tab.state()).toEqual({ link: null, label: "Addons menu", setup: "Setup", mark: null });
  });
});

describe("the badge without a reload", () => {
  const unread = { since: "2.1.3" };
  const openAddons = () => open(index(unread), { kept: badge({ news: true }), answer: reply(badge({ news: true })), script: MANAGER_INDEX_JS + ADDON_GROUPS_JS });
  const press = async (tab: Awaited<ReturnType<typeof open>>, addon: string) => {
    const target = tab.page.body.querySelector(`[data-manager-job-card="${addon}"] .addon-name a`)!;
    for (const listener of tab.page.body.listeners.click!) listener({ target });
    await settle();
  };

  const marked = (tab: Awaited<ReturnType<typeof open>>) => tab.sent.filter(({ url }) => url.endsWith("/news-seen")).map(({ body }) => JSON.parse(body!).addons);

  test("goes with the last unread notes opened, and closing them takes their badge away, but never by opening the page or the addon", async () => {
    const tab = await openAddons();
    expect(tab.state().link).toBe("dot");
    expect(marked(tab)).toEqual([]);
    const notes = (name: string) => tab.page.body.querySelector(`#notes-of-${name}`)!;
    // Its notes were not seen, so opening the addon leaves them unread.
    await press(tab, "maintenance");
    expect(marked(tab)).toEqual([]);
    for (const [name, link] of [["dns", "dot"], ["maintenance", null]] as const) {
      const button = tab.page.body.querySelector(`#addon-${name}`)!.querySelector("[data-notes]")!;
      tab.api.toggleNotes!(button);
      await settle();
      expect([notes(name).hidden, button.getAttribute("aria-expanded")]).toEqual([false, "true"]);
      expect(tab.state().link).toBe(link);
      tab.api.toggleNotes!(button);
      expect(notes(name).hidden).toBe(true);
      expect(tab.page.body.querySelector(`#addon-${name}`)!.querySelector("[data-notes]")).toBeNull();
    }
    expect(marked(tab)).toEqual([["dns"], ["maintenance"]]);
    expect(tab.sent.at(-1)!.headers["X-CLP-Addons-CSRF"]).toBe("tok");
    expect(JSON.parse(tab.storage[KEY]!)).toEqual(badge());
  });

  test("goes at once with Mark all read, which each group has while it has something unread", async () => {
    const tab = await openAddons();
    const all = () => tab.page.body.querySelector("[data-read-all]");
    expect(tab.page.body.querySelectorAll("[data-read-all]")).toHaveLength(1);
    tab.api.readAll!(all()!.closest(".addon-group"));
    await settle();
    expect(marked(tab)).toEqual([["dns", "maintenance"]]);
    expect(tab.page.body.querySelector("[data-notes]")).toBeNull();
    expect([all(), tab.state().link]).toEqual([null, null]);
    const groups = async (enabled: string[], available: string[]) =>
      (await indexPage(enabled, null, { available, version: "2.5.0", since: "2.1.3" }).text()).split('<form class="card addon-group" data-group="').slice(1).map((group) => [group.split('"')[0], group.includes(" data-read-all ")]);
    // An addon that is off has only New.
    expect(await groups(["maintenance"], ["redirects", "stager"])).toEqual([["disable", true], ["enable", true]]);
    expect(await groups(["maintenance"], ["stager"])).toEqual([["disable", true], ["enable", false]]);
  });

  test("stays when the server did not take it", async () => {
    const tab = await openAddons();
    tab.refuse();
    tab.api.toggleNotes!(tab.page.body.querySelector("#addon-maintenance")!.querySelector("[data-notes]")!);
    await settle();
    expect(tab.page.body.querySelector("#addon-maintenance")!.hasAttribute("data-news")).toBe(true);
    expect(tab.state().link).toBe("dot");
  });

  test("is drawn again when an addon was switched and the list painted anew", async () => {
    const tab = await open(index(unread), { kept: badge({ news: true, steps: 2 }), answer: reply(badge({ news: true, steps: 2 })), script: MANAGER_INDEX_JS });
    await tab.repaint(index(unread, ["maintenance"]));
    await tab.api.managerJobFinished!({ kind: "disable", addon: "dns", state: "done" });
    expect(tab.state()).toMatchObject({ link: "dot", label: "Addons menu: unread changes and open Setup steps", setup: "Setup: 2 steps left", mark: "dot" });
    // The one addon with unread notes is off now, and with it the reason.
    await tab.repaint(index(unread, ["security-keys"]));
    await tab.api.managerJobFinished!({ kind: "disable", addon: "maintenance", state: "done" });
    expect(tab.state().label).toBe("Addons menu: open Setup steps");
  });

  test("drops what needed action in an addon that was switched off, once the server says so", async () => {
    const before = badge({ actions: 1 });
    const tab = await open(index({}), { kept: before, answer: reply(before), script: MANAGER_INDEX_JS });
    await tab.repaint(index({}, ["maintenance"]));
    tab.answer(reply(badge()));
    await tab.api.managerJobFinished!({ kind: "disable", addon: "dns", state: "done" });
    await settle();
    expect(tab.state()).toMatchObject({ link: null, setup: "Setup", mark: null });
    // Only the badge: the pop-up and the bar are asked for as a page opens.
    expect(tab.requests).toEqual(["/addons/api/setup/guide?addons=1", "/addons/api/setup/guide"]);
  });

  test("stays for unread notes when a job ends on a page without the addons' list", async () => {
    const news = badge({ news: true });
    const tab = await open(updatePage(null, "2.5.0", { user: "ops" }), { kept: news, answer: reply(news), script: MANAGER_INDEX_JS });
    await tab.repaint(updatePage(null, "2.5.0", { user: "ops" }));
    await tab.api.managerJobFinished!({ kind: "enable", addon: "maintenance", state: "done" });
    expect(tab.state()).toMatchObject({ link: "dot", label: "Updates, Addons menu: unread changes" });
    expect(JSON.parse(tab.storage[KEY]!)).toEqual(news);
  });

  const step = (id: string, state: SetupItem["state"] = "todo"): SetupItem => ({ id, title: id, href: "/x/", addon: null, state, reason: "r" });
  const view = (steps: SetupItem[], over: Partial<SetupView> = {}): SetupView => ({ off: false, actions: [], guides: ["secure"], steps, ...over });
  const onSetup = (first: SetupView) => open(setupPage(first, null, { user: "ops", version: "2.5.0" }), { script: SETUP_PAGE_JS });

  test("follows each change made on Setup, which asks nothing of its own", async () => {
    const tab = await onSetup(view([step("login-jails"), step("updates")]));
    expect(tab.requests).toEqual([]);
    expect(tab.state().link).toBe("dot");
    expect(JSON.parse(tab.storage[KEY]!)).toEqual(badge({ steps: 2 }));
    const change = async (body: unknown, then: SetupView) => {
      tab.answer({ ok: true, data: { html: setupPanelHtml(then, "2.5.0", "ops") } });
      await tab.api.setupRefresh!(body, false);
      return [tab.state().link?.replace(" is-entering", "") ?? null, (JSON.parse(tab.storage[KEY]!) as ViewerBadge).steps];
    };
    expect(await change({ skip: "login-jails" }, view([step("login-jails", "skipped"), step("updates")]))).toEqual(["dot", 1]);
    expect(await change({ skip: "updates" }, view([step("login-jails", "skipped"), step("updates", "skipped")]))).toEqual([null, 0]);
    expect(await change({ start: "secure" }, view([step("login-jails"), step("updates")]))).toEqual(["dot", 2]);
    expect(await change({ stop: "secure" }, view([step("login-jails"), step("updates")], { guides: [] }))).toEqual([null, 0]);
  });

  test("and Setup with its buttons stays in place when a job that ran as it opened ends", async () => {
    const before = view([step("login-jails"), step("updates")]);
    const job: ManagerJobView = { id: "20261021T120000Z-000001", kind: "enable", addon: "system-tweaks", state: "running", step: "Installing", error: "", createdAt: "", startedAt: "", finishedAt: "" };
    const tab = await open(setupPage(before, null, { user: "ops", version: "2.5.0", job }), { script: MANAGER_INDEX_JS + SETUP_PAGE_JS });
    const root = tab.page.body.querySelector("#setup-page-root")!;
    // What runs is said, and stays through a refresh in between.
    const running = () => tab.page.body.querySelector('[data-manager-job-card="system-tweaks"]');
    tab.answer({ ok: true, data: { badge: badge({ steps: 2 }), html: setupPanelHtml(before, "2.5.0", "ops") } });
    await tab.api.setupRefresh!(null, true);
    expect(running()!.textContent).toContain("Enabling system-tweaks");
    // A failed one keeps its card, whose log says why.
    tab.answer({ ok: true, data: { badge: badge({ steps: 2 }), html: setupPanelHtml(before, "2.5.0", "ops") } });
    await tab.api.managerJobFinished!({ kind: "enable", addon: "system-tweaks", state: "failed", error: "no space left" });
    expect(running()).not.toBeNull();
    const after = view([step("login-jails", "done"), step("updates")]);
    tab.answer({ ok: true, data: { badge: badge({ steps: 1 }), html: setupPanelHtml(after, "2.5.0", "ops") } });
    await tab.api.managerJobFinished!({ kind: "enable", addon: "system-tweaks", state: "done" });
    expect(tab.requests.some((url) => url.includes("/api/setup?fresh=1"))).toBe(true);
    expect(running()).toBeNull();
    // The element the clicks are bound to, with the new state in it.
    expect(tab.page.body.querySelector("#setup-page-root")).toBe(root);
    expect(root.listeners.click).toHaveLength(1);
    expect(tab.state().setup).toBe("Setup: 1 step left");
  });

  test("goes when a refresh of Setup answers for another administrator", async () => {
    const tab = await onSetup(view([step("login-jails")]));
    tab.answer({ ok: true, data: { html: setupPanelHtml(view([step("login-jails"), step("updates")]), "2.5.0", "second") } });
    await tab.api.setupRefresh!(null, true);
    expect(tab.state().link).toBeNull();
    expect(tab.storage).toEqual({});
  });
});
