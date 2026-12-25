import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADDON_SITE_TABS, siteInfoHtml, siteTabs } from "../lib/site-context";
import { renderFragment, renderLayout, renderToolWindow } from "../lib/app-ui";
import { accessInUse } from "../lib/request-user";
import APP_UI_CSS from "../lib/assets/app-ui.css" with { type: "text" };
import { siteLayoutTarget } from "../lib/panel-nav";
import { TEMPLATES } from "../lib/panel-anchors";
import { DNS_TARGETS } from "../addons/dns/inject/nameservers";
import { GIT_TARGETS } from "../addons/git/inject/targets";
import { STAGER_TARGETS } from "../addons/stager/inject/targets";
import { MAINTENANCE_TARGETS } from "../addons/maintenance/inject/targets";
import { readPanelPublicIp } from "../lib/panel-snapshot";
import { panelPublicIp } from "../lib/panel-public-ip";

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
  expect(html).not.toContain('href="/addons/" aria-current="page"');
});

test("site information omits the instance address when the panel has none", () => {
  const html = siteInfoHtml(php);
  expect(html).toContain("<h3>Domain</h3>");
  expect(html).toContain("<h3>Site User</h3>");
  expect(html).not.toContain("IP Address");
});

/** Our own strip as a page draws it: its tabs in order, a hidden one in brackets, the current one starred. */
const strip = (html: string): string | null => {
  const nav = /<nav class="clp-addon-tabs addons-tabs[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1];
  if (nav === undefined) return null;
  return [...nav.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map(([, attributes, label]) =>
    `${/ hidden/.test(attributes!) ? `(${label})` : label}${attributes!.includes('aria-current="page"') ? "*" : ""}`).join(" ");
};
const page = (chrome: Partial<Parameters<typeof renderLayout>[2]> = {}) =>
  renderLayout("Fleet", "<p>content</p>", { base: "/addons/maintenance", script: "", ...chrome });

test("every administrator page of ours opens with our pages as tabs, an addon's under Addons", () => {
  const html = page();
  expect(strip(html)).toBe("Addons* (Access) Setup Updates");
  expect(html).not.toContain('aria-label="Site navigation"');
  expect(html).toContain('href="/addons/" aria-current="page"');
  const hrefs = [.../<nav class="clp-addon-tabs[\s\S]*?<\/nav>/.exec(html)![0].matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
  expect(hrefs).toEqual(["/addons/", "/addons/access", "/addons/setup", "/addons/update"]);
  // Outside the part a page repaints, so a repaint neither moves it nor loses its badge.
  expect(html.indexOf("addons-tabs")).toBeLessThan(html.indexOf('<div id="clp-content">'));
  expect(strip(page({ base: "/addons" }))).toBe("Addons* (Access) Setup Updates");
  expect(strip(page({ base: "/addons", tab: "setup" }))).toBe("Addons (Access) Setup* Updates");
  expect(strip(page({ base: "/addons", tab: "updates" }))).toBe("Addons (Access) Setup Updates*");
});

test("Access is among them while an addon others can be let into is on, and on its own page always", () => {
  expect(strip(accessInUse.run(() => true, page))).toBe("Addons* Access Setup Updates");
  expect(strip(accessInUse.run(() => false, page))).toBe("Addons* (Access) Setup Updates");
  expect(strip(accessInUse.run(() => false, () => page({ base: "/addons", tab: "access" })))).toBe("Addons Access* Setup Updates");
});

test("nobody but an administrator gets them, nor does a page that is part of something else", () => {
  accessInUse.run(() => true, () => {
    for (const [name, html] of Object.entries({
      "a site manager's page": page({ base: "/addons/instatic", admin: false }),
      "a site's page": page({ site: { ...php, activeSlug: "maintenance" } }),
      "a site's page for its site manager": page({ admin: false, site: { ...php, activeSlug: "maintenance" } }),
      "a fragment in CloudPanel's page": renderFragment("Fleet", "<p>content</p>", { base: "/addons/maintenance", script: "" }).html,
      "a tool window": renderToolWindow("Terminal", "<p>content</p>", { base: "/addons/terminal", script: "" }),
    })) {
      expect(strip(html), name).toBeNull();
      expect(html, name).not.toMatch(/href="\/addons\/(access|setup|update)"|id="clp-(access|setup)-tab"/);
    }
  });
});

test("the tabs keep one place and width on every page, and on a phone or tablet leave an addon's page to its own", () => {
  const css = APP_UI_CSS.replace(/\s+/g, " ");
  // A page with a menu of sections, or a short one, would otherwise move them.
  expect(css).not.toMatch(/main:has/);
  expect(css.match(/(?:^|[} ])main \{[^}]*max-width: ([^;]+);/)?.[1]).toBe("1200px");
  expect(css).toMatch(/html:has\(\.addons-tabs\) \{ overflow-y: scroll; \}/);
  // Not drawn at all there, which also keeps it from the keyboard and from screen readers.
  const rule = ".addons-tabs.is-addon { display: none; }";
  expect(css.split(rule)).toHaveLength(2);
  expect(css.slice(0, css.indexOf(rule)).match(/@media [^{]*/g)!.at(-1)!.trim()).toBe("@media (width <= 940px)");
  expect(page()).toContain('class="clp-addon-tabs addons-tabs is-addon"');
  for (const tab of [undefined, "access", "setup", "updates"] as const) expect(page({ base: "/addons", tab })).toContain('class="clp-addon-tabs addons-tabs"');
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
