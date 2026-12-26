import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADDON_SITE_TABS, siteInfoHtml, siteTabs } from "../lib/site-context";
import { renderFragment, renderLayout, renderToolWindow } from "../lib/app-ui";
import { accessInUse } from "../lib/request-user";
import APP_UI_CSS from "../lib/assets/app-ui.css" with { type: "text" };
import APP_UI_JS from "../lib/assets/app-ui.client.js" with { type: "text" };
import { siteLayoutTarget } from "../lib/panel-nav";
import { TEMPLATES } from "../lib/panel-anchors";
import { DNS_TARGETS } from "../addons/dns/inject/nameservers";
import { GIT_TARGETS } from "../addons/git/inject/targets";
import { STAGER_TARGETS } from "../addons/stager/inject/targets";
import { MAINTENANCE_TARGETS } from "../addons/maintenance/inject/targets";
import { readPanelPublicIp } from "../lib/panel-snapshot";
import { panelPublicIp } from "../lib/panel-public-ip";
import { type El, newPage } from "./page-dom";

const php = { domain: "shop.example.test", user: "shop", type: "php" };

test("the reproduced tab strip applies CloudPanel's own conditions", () => {
  const withVarnish = siteTabs({ ...php, varnishCache: true }).map((tab) => tab.label);
  expect(withVarnish).toEqual([
    "Settings", "Vhost", "Databases", "Varnish Cache", "SSL/TLS", "Security",
    "SSH/FTP", "File Manager", "Cron Jobs", "Logs",
    ...ADDON_SITE_TABS.map((tab) => tab.label),
  ]);

  // Varnish Cache is a PHP-with-Varnish tab; Databases is for anything but static.
  expect(siteTabs({ ...php, varnishCache: false }).map((tab) => tab.label)).not.toContain("Varnish Cache");
  expect(siteTabs({ ...php, type: "nodejs", varnishCache: true }).map((tab) => tab.label)).not.toContain("Varnish Cache");
  const staticTabs = siteTabs({ ...php, type: "static" }).map((tab) => tab.label);
  expect(staticTabs).not.toContain("Databases");
  expect(staticTabs).toContain("Settings");
  expect(staticTabs).toContain("Git");
  expect(staticTabs).toContain("Maintenance");
  expect(staticTabs).toContain("Staging");
  // Staging only where Clone works, as the injected tab's Twig has it.
  expect(siteTabs({ ...php, type: "nodejs" }).map((tab) => tab.label)).not.toContain("Staging");
  expect(siteTabs({ ...php, type: "reverse-proxy" }).map((tab) => tab.label)).toContain("Staging");
});

test("tab links point at the panel's own routes and mark the active one", () => {
  const tabs = siteTabs({ ...php, varnishCache: true }, "maintenance");
  const href = (slug: string) => tabs.find((tab) => tab.slug === slug)!.href;
  expect(href("settings")).toBe("/site/shop.example.test/settings");
  expect(href("certificates")).toBe("/site/shop.example.test/certificates");
  expect(href("users")).toBe("/site/shop.example.test/users");
  expect(href("file-manager")).toBe("/site/shop.example.test/file-manager");
  expect(href("cron-jobs")).toBe("/site/shop.example.test/cron-jobs");
  expect(href("varnish-cache")).toBe("/site/shop.example.test/varnish-cache");
  expect(href("maintenance")).toBe("/addons/maintenance?domain=shop.example.test");
  expect(tabs.filter((tab) => tab.active).map((tab) => tab.slug)).toEqual(["maintenance"]);
  expect(siteTabs(php).some((tab) => tab.active)).toBe(false);
});

test("a hostname needing escaping stays escaped in links and site information", () => {
  const hostile = { domain: '"><img src=x>.example.test', user: "<b>user</b>", type: "php" };
  const html = renderLayout("Site", "", {
    base: "/addons/test", script: "",
    site: { ...hostile, activeSlug: "maintenance" },
  });
  expect(html).not.toContain("<img src=x>");
  expect(html).not.toContain("<b>user</b>");
  expect(siteInfoHtml(hostile)).toContain("&lt;b&gt;user&lt;/b&gt;");
});

test("the site shell draws the site's tabs and highlights Sites", () => {
  const html = renderLayout("Site", "<p>content</p>", {
    base: "/addons/maintenance",
    script: "",
    site: { ...php, varnishCache: false, publicIp: "203.0.113.10", activeSlug: "maintenance" },
  });
  expect(html).toContain('aria-label="Site navigation"');
  expect(html).toContain("<h3>Site User</h3>");
  expect(html).toContain("203.0.113.10");
  const sitesLink = html.slice(html.indexOf('href="/"'), html.indexOf('href="/addons/"'));
  expect(sitesLink).toContain('aria-current="page"');
  // As on CloudPanel's own site pages, Addons is a plain link there.
  expect(html).toMatch(/<a class="clp-addon-primary-link clp-addon-nav" href="\/addons\/"[^>]*>Addons<\/a>/);
  expect(html).not.toContain("clp-addons-menu\"");
});

test("site information omits the instance address when the panel has none", () => {
  const html = siteInfoHtml(php);
  expect(html).toContain("<h3>Domain</h3>");
  expect(html).toContain("<h3>Site User</h3>");
  expect(html).not.toContain("IP Address");
});

/** The header's Addons menu as a page draws it: what its button says, then its pages in order, a hidden one in brackets, the open one starred. */
const menu = (html: string): string | null => {
  const [, name, list] = /<button [^>]*id="clp-addons-button"[^>]*>([^<]*)<\/button>\s*<div [^>]*id="clp-addons-menu" hidden>([\s\S]*?)<\/div>/.exec(html) ?? [];
  if (list === undefined) return null;
  return `${name}: ` + [...list.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map(([, attributes, label]) =>
    `${/ hidden/.test(attributes!) ? `(${label})` : label}${attributes!.includes('aria-current="page"') ? "*" : ""}`).join(" ");
};
const page = (chrome: Partial<Parameters<typeof renderLayout>[2]> = {}) =>
  renderLayout("Fleet", "<p>content</p>", { base: "/addons/maintenance", script: "", ...chrome });

test("the header of every administrator page of ours has a menu of our pages, named after the one that is open", () => {
  const html = page();
  // An addon's page is none of the four.
  expect(menu(html)).toBe("Addons: Addons (Access) Setup Updates");
  expect(html).not.toContain('aria-label="Site navigation"');
  const hrefs = [.../id="clp-addons-menu"[\s\S]*?<\/div>/.exec(html)![0].matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
  expect(hrefs).toEqual(["/addons/", "/addons/access", "/addons/setup", "/addons/update"]);
  // Outside the part a page repaints, so a repaint neither closes it nor loses its badge.
  expect(html.indexOf("clp-addons-menu")).toBeLessThan(html.indexOf('<div id="clp-content">'));
  expect(menu(page({ base: "/addons" }))).toBe("Addons: Addons* (Access) Setup Updates");
  expect(menu(page({ base: "/addons", tab: "setup" }))).toBe("Setup: Addons (Access) Setup* Updates");
  expect(menu(page({ base: "/addons", tab: "updates" }))).toBe("Updates: Addons (Access) Setup Updates*");
  // What is read out starts with what is seen, and says what it opens.
  expect(html).toContain('aria-label="Addons menu"');
  expect(page({ base: "/addons", tab: "setup" })).toContain('aria-label="Setup, Addons menu"');
});

test("Access is among them while an addon others can be let into is on, and on its own page always", () => {
  expect(menu(accessInUse.run(() => true, page))).toBe("Addons: Addons Access Setup Updates");
  expect(menu(accessInUse.run(() => false, page))).toBe("Addons: Addons (Access) Setup Updates");
  expect(menu(accessInUse.run(() => false, () => page({ base: "/addons", tab: "access" })))).toBe("Access: Addons Access* Setup Updates");
});

test("nobody but an administrator gets it, nor does a page that is part of something else", () => {
  accessInUse.run(() => true, () => {
    for (const [name, html] of Object.entries({
      "a site manager's page": page({ base: "/addons/instatic", admin: false }),
      "a site's page": page({ site: { ...php, activeSlug: "maintenance" } }),
      "a site's page for its site manager": page({ admin: false, site: { ...php, activeSlug: "maintenance" } }),
      "a fragment in CloudPanel's page": renderFragment("Fleet", "<p>content</p>", { base: "/addons/maintenance", script: "" }).html,
      "a tool window": renderToolWindow("Terminal", "<p>content</p>", { base: "/addons/terminal", script: "" }),
    })) {
      expect(menu(html), name).toBeNull();
      expect(html, name).not.toMatch(/href="\/addons\/(access|setup|update)"|id="clp-(access|setup)-tab"/);
    }
  });
});

/** The header's menus with their own script; timers run when `wait` is called. */
function header() {
  const { page: tab, document } = newPage();
  const html = page();
  tab.body.innerHTML = html.slice(html.indexOf("<header"), html.indexOf("</header>") + 9) + '<main id="main"><a id="elsewhere" href="/x">x</a></main>';
  const timers = new Map<number, () => void>();
  let next = 0;
  const source = APP_UI_JS.slice(APP_UI_JS.indexOf("let clpOpenMenu"), APP_UI_JS.indexOf("function csrf"));
  const busySource = APP_UI_JS.slice(APP_UI_JS.indexOf("let clpBusyFocus"), APP_UI_JS.indexOf("const clpActiveSections"));
  const resized: (() => void)[] = [];
  const busy: (on: boolean) => void = new Function("CLP_ROOT", "document", "window", "setTimeout", "clearTimeout", `${source}${busySource}return busy;`)(document, document,
    { addEventListener: (type: string, listener: () => void) => { if (type === "resize") resized.push(listener); } },
    (fn: () => void) => { timers.set(++next, fn); return next; }, (id: number) => timers.delete(id));
  const get = (id: string) => document.getElementById(id)!;
  const fire = (el: El, type: string, event = {}) => { for (const listener of el.listeners[type] ?? []) listener({ target: el, pointerType: "mouse", ...event }); };
  const area = get("clp-addons-button").parentNode!;
  return {
    tab, get, area, busy,
    open: (name = "addons") => { expect(get(`clp-${name}-button`).getAttribute("aria-expanded")).toBe(String(!get(`clp-${name}-menu`).hidden)); return !get(`clp-${name}-menu`).hidden; },
    wait: () => { const due = [...timers.values()]; timers.clear(); for (const fn of due) fn(); },
    resize: () => { for (const listener of resized) listener(); },
    click: (id: string) => fire(get(id), "click"),
    on: (type: string, target: El, event = {}) => fire(tab.body, type, { target, ...event }),
    hover: (type: "pointerenter" | "pointerleave", pointerType = "mouse") => fire(area, type, { pointerType }),
  };
}

describe("the header's Addons menu", () => {
  test("opens and closes on a click, and closes on a press elsewhere or Tab leaving it", () => {
    const at = header();
    expect(at.open()).toBe(false);
    at.click("clp-addons-button");
    expect(at.open()).toBe(true);
    at.click("clp-addons-button");
    expect(at.open()).toBe(false);
    at.click("clp-addons-button");
    at.on("pointerdown", at.get("clp-setup-tab"));
    expect(at.open()).toBe(true);
    at.on("pointerdown", at.get("elsewhere"));
    expect(at.open()).toBe(false);
    // Tab goes on into it; a repaint hands the page its own focus back; Tab leaves it.
    const tabTo = (id: string) => { at.get(id).focus(); at.on("keyup", at.get(id), { key: "Tab" }); };
    at.click("clp-addons-button");
    tabTo("clp-setup-tab");
    at.get("elsewhere").focus();
    at.on("focusin", at.get("elsewhere"));
    expect(at.open()).toBe(true);
    tabTo("elsewhere");
    expect(at.open()).toBe(false);
  });

  test("works while a job has the page's buttons switched off, as the account's does", () => {
    const at = header();
    at.busy(true);
    expect(["clp-addons-button", "clp-account-button", "theme-switch"].map((id) => at.get(id).disabled)).toEqual([false, false, true]);
  });

  test("a mouse neither opens it over the account's menu nor closes it on the keyboard's focus inside", () => {
    const at = header();
    at.on("pointerover", at.get("elsewhere"));
    at.click("clp-account-button");
    at.hover("pointerenter");
    at.wait();
    expect([at.open("account"), at.open()]).toEqual([true, false]);
    at.click("clp-account-button");
    at.hover("pointerenter");
    at.wait();
    at.get("clp-setup-tab").focus();
    at.hover("pointerleave");
    at.wait();
    expect(at.open()).toBe(true);
  });

  test("a mouse closes it on a link a press gave the focus, as opening it in a new tab does", () => {
    const at = header();
    at.on("pointerover", at.get("elsewhere"));
    at.hover("pointerenter");
    at.wait();
    at.get("clp-setup-tab").focus();
    at.tab.byMouse = true;
    at.hover("pointerleave");
    at.wait();
    expect(at.open()).toBe(false);
  });

  test("one click or key closes it after the mouse left it to the keyboard", () => {
    const at = header();
    at.on("pointerover", at.get("elsewhere"));
    at.hover("pointerenter");
    at.wait();
    at.get("clp-setup-tab").focus();
    at.hover("pointerleave");
    at.wait();
    at.click("clp-addons-button");
    expect(at.open()).toBe(false);
  });

  test("opening either menu closes the other", () => {
    const at = header();
    at.click("clp-addons-button");
    at.click("clp-account-button");
    expect([at.open(), at.open("account")]).toEqual([false, true]);
    at.click("clp-addons-button");
    expect([at.open(), at.open("account")]).toEqual([true, false]);
  });

  test("closing it by hand forgets a mouse that was about to open it", () => {
    const at = header();
    at.on("pointerover", at.get("elsewhere"));
    at.hover("pointerenter");
    at.click("clp-addons-button");
    at.on("keydown", at.get("clp-addons-button"), { key: "Escape" });
    at.wait();
    expect(at.open()).toBe(false);
  });

  test("is placed at its button each time it opens, so a row that scrolled or wrapped is followed", () => {
    const at = header();
    const placed: Record<string, unknown> = {};
    const list = at.get("clp-addons-menu");
    list.style = { setProperty: (name: string, value: string) => { placed[name] = value; } };
    at.get("clp-addons-button").getBoundingClientRect = () => ({ top: 60, bottom: 104, left: 187 });
    list.closest(".clp-addon-header")!.getBoundingClientRect = () => ({ top: -10, bottom: 104, left: 0 });
    at.click("clp-addons-button");
    expect([placed["--clp-menu-x"], list.style.top]).toEqual(["187px", "114px"]);
    // Resized or turned while it is open, it follows its button; closed, it is left alone.
    at.get("clp-addons-button").getBoundingClientRect = () => ({ top: 20, bottom: 64, left: 300 });
    at.resize();
    expect([placed["--clp-menu-x"], list.style.top]).toEqual(["300px", "74px"]);
    at.click("clp-addons-button");
    at.get("clp-addons-button").getBoundingClientRect = () => ({ top: 60, bottom: 104, left: 187 });
    at.resize();
    expect(placed["--clp-menu-x"]).toBe("300px");
  });

  test("opens for a mouse that rests on it, and a click then keeps it open", () => {
    const at = header();
    at.on("pointerover", at.get("elsewhere"));
    at.hover("pointerenter");
    expect(at.open()).toBe(false);
    at.wait();
    expect(at.open()).toBe(true);
    at.hover("pointerleave");
    at.wait();
    expect(at.open()).toBe(false);
    // Only passing over it opens nothing.
    at.hover("pointerenter");
    at.hover("pointerleave");
    at.wait();
    expect(at.open()).toBe(false);
    at.hover("pointerenter");
    at.wait();
    at.click("clp-addons-button");
    at.hover("pointerleave");
    at.wait();
    expect(at.open()).toBe(true);
  });

  test("stays closed for a finger that lands on it, and for a mouse the page opened under", () => {
    const at = header();
    at.on("pointerover", at.get("clp-addons-button"));
    at.hover("pointerenter");
    at.wait();
    expect(at.open()).toBe(false);
    at.on("pointerover", at.get("elsewhere"));
    at.hover("pointerenter", "touch");
    at.wait();
    expect(at.open()).toBe(false);
  });

  test("closes on Escape, with the focus back on its button only if it was inside", () => {
    const at = header();
    at.click("clp-addons-button");
    at.get("clp-setup-tab").focus();
    at.on("keydown", at.get("clp-setup-tab"), { key: "Escape" });
    expect([at.open(), at.tab.active.id]).toEqual([false, "clp-addons-button"]);
    // Opened by the mouse, with the focus still in the page.
    at.get("elsewhere").focus();
    at.on("pointerover", at.get("elsewhere"));
    at.hover("pointerenter");
    at.wait();
    expect(at.open()).toBe(true);
    at.on("keydown", at.get("elsewhere"), { key: "Escape" });
    expect([at.open(), at.tab.active.id]).toEqual([false, "elsewhere"]);
  });

  test("leaves the account's menu to a click, which puts the focus on its first link", () => {
    const at = header();
    at.click("clp-account-button");
    expect([at.open("account"), at.open(), at.tab.active.textContent]).toEqual([true, false, "Settings"]);
    at.get("elsewhere").focus();
    at.on("keyup", at.get("elsewhere"), { key: "Tab" });
    expect(at.open("account")).toBe(false);
  });
});

test("the header's links stay where CloudPanel's are with a menu among them", () => {
  const css = APP_UI_CSS.replace(/\s+/g, " ");
  // The menu's button is the first in its own box, and must not take the first link's margin.
  expect(css).not.toMatch(/\.clp-addon-primary-nav \.clp-addon-primary-link:first-child/);
  expect(css.match(/(?:^|[} ])main \{[^}]*max-width: ([^;]+);/)?.[1]).toBe("1200px");
});

test("the shell ships one confirmation dialog and one notice holder for every addon", () => {
  const html = renderLayout("Fleet", "<p>content</p>", { base: "/addons/test", script: "" });
  expect(html.match(/id="clp-confirm"/g)).toHaveLength(1);
  expect(html.match(/id="clp-flash"/g)).toHaveLength(1);
  expect(html).toContain('id="clp-confirm-accept"');
});

test("a site manager's shell leaves out the administrator links", () => {
  const html = renderLayout("Instatic", "<p>content</p>", { base: "/addons/instatic", admin: false, script: "" });
  expect(html).toContain('href="/"');
  expect(html).not.toContain('href="/addons/"');
  expect(html).not.toContain('id="clp-admin-area"');
  const admin = renderLayout("Instatic", "", { base: "/addons/instatic", script: "" });
  expect(admin).toContain('href="/addons/"');
  expect(admin).toContain('id="clp-admin-area"');
});

test("the panel's own site strip keeps its column width outside a narrow screen", () => {
  const snippet = siteLayoutTarget().snippet("/addons/");
  expect(snippet.split("@media")[0]).not.toContain("min-width");
});

test("the site layout rule targets the same partial an addon adds its tab to", () => {
  const layout = siteLayoutTarget();
  expect(layout.template).toBe(TEMPLATES.siteTabs);
  expect(MAINTENANCE_TARGETS.some((target) => target.template === TEMPLATES.siteTabs)).toBe(true);
  // Anchored on the strip's own container, so it lands ahead of the tabs.
  expect(layout.anchorBefore).toBe('<div class="tab-container">');
  const snippet = layout.snippet("/addons/");
  expect(snippet).toContain("scrollIntoView");
  // Widening the panel's own limited-width container is what this rule avoids.
  expect(snippet).not.toContain(".container-limited-width");
});

test("the injected script waits for the strip it is injected ahead of", () => {
  const script = siteLayoutTarget().snippet("/addons/")
    .replace(/[\s\S]*<script>/, "").replace(/<\/script>[\s\S]*/, "");
  let queried = 0;
  const deferred: string[] = [];
  const document = {
    readyState: "loading",
    addEventListener: (event: string) => { deferred.push(event); },
    querySelector: () => { queried++; return null; },
  };
  new Function("document", "location", "window", script)(
    document,
    { pathname: "/site/shop.example.test/settings", search: "" },
    { addEventListener: () => {} },
  );

  // Reading the strip during parsing found nothing, so the active tab was never
  // revealed, the focus handler was never attached and no tab was mounted.
  expect(queried).toBe(0);
  // Both blocks: the layout rules and the loader's markup half.
  expect(deferred).toEqual(["DOMContentLoaded", "DOMContentLoaded"]);
});

test("every injected tab label matches the strip the addon reproduces", () => {
  // The panel's copy of the strip and the addon's reproduction of it are two
  // renderings of ADDON_SITE_TABS; a label typed into either by hand is how
  // they drift.
  const injected = [
    { slug: "dns", targets: DNS_TARGETS, url: "/addons/dns" },
    { slug: "git", targets: GIT_TARGETS, url: "/addons/git" },
    { slug: "maintenance", targets: MAINTENANCE_TARGETS, url: "/addons/maintenance" },
    { slug: "stager", targets: STAGER_TARGETS, url: "/addons/stager" },
  ];
  for (const { slug, targets, url } of injected) {
    const tab = ADDON_SITE_TABS.find((candidate) => candidate.slug === slug)!;
    const target = targets.find((candidate) => candidate.slug === "site-tab")!;
    expect(target.snippet(url)).toContain(`>${tab.label}</a>`);
  }

  // And in the same order at the end of the reproduced strip, which is the
  // order the injector produces in the panel's own copy.
  expect(siteTabs(php).slice(-ADDON_SITE_TABS.length).map((tab) => tab.label))
    .toEqual(ADDON_SITE_TABS.map((tab) => tab.label));
});

function poolItem(root: string, name: string, expiry: number, key: string, value: string): void {
  const directory = join(root, "a", "b");
  mkdirSync(directory, { recursive: true });
  // Symfony's filesystem pool: expiry, key, then the serialized value.
  writeFileSync(join(directory, name), `${expiry}\n${key}\na:1:{s:4:"hash";s:${value.length}:"${value}";}`);
}

test("the gateway walks the panel's cache for the address at most once a minute", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-pool-"));
  try {
    const now = Date.now() + 3_600_000;
    poolItem(root, "item", 0, "ipv4_public_ip", "198.51.100.7");
    expect(panelPublicIp(now, root)).toBe("198.51.100.7");
    poolItem(root, "item", 0, "ipv4_public_ip", "198.51.100.8");
    expect(panelPublicIp(now + 59_000, root)).toBe("198.51.100.7");
    expect(panelPublicIp(now + 60_000, root)).toBe("198.51.100.8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the instance address comes from the panel's own cache, or not at all", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-pool-"));
  try {
    expect(readPanelPublicIp(join(root, "absent"))).toBe("");

    const future = Math.floor(Date.now() / 1000) + 3600;
    poolItem(root, "item", future, "ipv4_public_ip", "198.51.100.7");
    expect(readPanelPublicIp(root)).toBe("198.51.100.7");

    // An entry the panel would itself refetch is not the panel's current answer.
    rmSync(join(root, "a"), { recursive: true, force: true });
    poolItem(root, "item", Math.floor(Date.now() / 1000) - 60, "ipv4_public_ip", "198.51.100.7");
    expect(readPanelPublicIp(root)).toBe("");

    // Some other cached value must not be mistaken for an address.
    rmSync(join(root, "a"), { recursive: true, force: true });
    poolItem(root, "item", future, "app_version", "198.51.100.7");
    expect(readPanelPublicIp(root)).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
