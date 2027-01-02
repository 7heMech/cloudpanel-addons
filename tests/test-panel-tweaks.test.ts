import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applicationLabel, DEFAULT_TWEAKS, DEFAULT_PANEL_TWEAKS_PATHS, executePanelTweaksAction,
  panelTweaksUpkeep,
  type MeasureJobView, type MeasureStarted, type PanelTweaksActionOptions, type PanelTweaksState, type ScanResult,
  type SetTweaksResult,
} from "../addons/panel-tweaks/action";
import {
  PANEL_TWEAKS_TARGETS, currentPageSnippet, currentPageStyle, deviceThemeSnippet, panelMobileSnippet, sitesSnippet,
} from "../addons/panel-tweaks/inject/targets";
import type { PanelTweaks } from "../addons/panel-tweaks/action";
import { DEFAULT_BRANDING } from "../addons/panel-tweaks/branding";
import { previewPage } from "../addons/panel-tweaks/app/preview";
import { handle as handlePanelTweaks } from "../addons/panel-tweaks/app/index";
import { panelTweaksService } from "../addons/panel-tweaks/app/service";
import {
  dashboardView as panelTweaksDashboardView, layout as panelTweaksLayout,
} from "../addons/panel-tweaks/app/views";
import { STAGER_TARGETS } from "../addons/stager/inject/targets";
import { MENU_ONLY_CLASS, MENU_ONLY_STYLE, ROW_ACTION_CLASS, ROW_MENU_CLASS } from "../lib/row-actions";
import { withFileLock } from "../lib/file-lock";
import { jobDir, jobGet, jobSet } from "../lib/job-store";
import { webVerb } from "../lib/gateway-protocol";
import { CLOUDFLARE_ORIGIN } from "./fixtures/certificates";

const sitesTarget = PANEL_TWEAKS_TARGETS.find((target) => target.slug === "sites-table")!;
const headerTargets = PANEL_TWEAKS_TARGETS.filter((target) => target.slug.startsWith("header-"));

function sites(wanted: Partial<PanelTweaks> = {}): string {
  return sitesSnippet("/addons/panel-tweaks", { ...DEFAULT_TWEAKS, ...wanted });
}

/** One named function out of the block's script, to run on stubs of what it touches. */
function snippetFunction(snippet: string, name: string): string {
  const start = snippet.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`the block has no function ${name}`);
  let depth = 0;
  for (let i = snippet.indexOf("{", start); i < snippet.length; i++) {
    if (snippet[i] === "{") depth++;
    else if (snippet[i] === "}" && --depth === 0) return snippet.slice(start, i + 1);
  }
  throw new Error(`function ${name} does not end`);
}

// --- the login page's device theme ---------------------------------------

interface Run {
  /** Whether the script put the page into dark mode. */
  dark: boolean;
  /** Everything written to document.cookie, in order. */
  cookies: string[];
  /** The local storage the script left behind. */
  store: Map<string, string>;
}

/**
 * Run the injected script against a minimal stand-in for the login page, so the
 * assertions below are about what a browser would actually do with it.
 */
function run(options: {
  cookie?: string;
  deviceDark?: boolean;
  https?: boolean;
  store?: Map<string, string>;
  noStorage?: boolean;
}): Run {
  const body = deviceThemeSnippet(true).replace(/^\s*<script>/, "").replace(/<\/script>\s*$/, "");
  const cookies: string[] = [];
  const store = options.store ?? new Map<string, string>();
  const classes = new Set<string>();
  let jar = options.cookie ?? "";
  const document = {
    get cookie() { return jar; },
    set cookie(value: string) { cookies.push(value); jar = value.split(";")[0] ?? ""; },
    documentElement: { classList: { add: (name: string) => { classes.add(name); } } },
  };
  const localStorage = options.noStorage
    ? { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } }
    : { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  const window = { matchMedia: (query: string) => ({ matches: query.includes("dark") && options.deviceDark === true }) };
  const location = { protocol: options.https === false ? "http:" : "https:" };
  new Function("document", "window", "localStorage", "location", body)(document, window, localStorage, location);
  return { dark: classes.has("dark"), cookies, store };
}

test("switching the device theme on puts the device query on the login page", () => {
  expect(deviceThemeSnippet(true)).toContain("prefers-color-scheme: dark");
});

// The login page has no session, so the switch cannot be read at request time
// the way the other three are: off has to mean the markup is not there.
test("switching the device theme off leaves no script on the login page", () => {
  expect(deviceThemeSnippet(false)).toBe("");
});

test("a dark device with no saved theme gets the panel's dark setting", () => {
  const result = run({ deviceDark: true });
  expect(result.dark).toBe(true);
  expect(result.cookies).toHaveLength(1);
  expect(result.cookies[0]).toStartWith("theme=dark;");
  expect(result.store.get("clp_addons_device_theme")).toBe("1");
});

test("a light first visit records the default without setting a cookie", () => {
  const result = run({ deviceDark: false });
  expect(result.dark).toBe(false);
  expect(result.cookies).toHaveLength(0);
  expect(result.store.get("clp_addons_device_theme")).toBe("1");
});

test("a later device change does not replace the first-visit default", () => {
  const first = run({ deviceDark: false });
  const later = run({ deviceDark: true, store: first.store });
  expect(later.dark).toBe(false);
  expect(later.cookies).toHaveLength(0);
});

test("the cookie carries the same attributes as the panel's own theme switch", () => {
  const https = run({ deviceDark: true }).cookies[0] ?? "";
  expect(https).toContain("; path=/");
  expect(https).toContain("; secure");
  const expires = /expires=([^;]+)/.exec(https)?.[1] ?? "";
  const days = (Date.parse(expires) - Date.now()) / 864e5;
  expect(days).toBeGreaterThan(179);
  expect(days).toBeLessThan(181);
  // The panel hardcodes `secure: true`, which a browser drops over plain HTTP;
  // omitting it there is the only deviation, so the value actually sticks.
  expect(run({ deviceDark: true, https: false }).cookies[0] ?? "").not.toContain("secure");
});

test("a saved choice wins over the device preference", () => {
  // The panel renders html.dark from the cookie itself, so the script has
  // nothing left to do once one exists, whichever way the device leans. The
  // visit is still recorded so a later switch to light remains authoritative.
  for (const cookie of ["theme=dark", "PHPSESSID=x; theme=dark; n=1", "theme="]) {
    for (const deviceDark of [true, false]) {
      const result = run({ cookie, deviceDark });
      expect(result.cookies).toHaveLength(0);
      expect(result.store.get("clp_addons_device_theme")).toBe("1");
    }
  }
});

test("switching a pre-existing dark choice to light is not overridden", () => {
  const first = run({ cookie: "theme=dark", deviceDark: true });
  const afterSwitch = run({ deviceDark: true, store: first.store });
  expect(afterSwitch.dark).toBe(false);
  expect(afterSwitch.cookies).toHaveLength(0);
});

test("switching to light survives a return to the login page on a dark device", () => {
  // Seeded on the first visit, then the panel's switch deleted the cookie for
  // light. Re-seeding here is what used to drag the user back into dark mode.
  const store = new Map([["clp_addons_device_theme", "1"]]);
  const result = run({ deviceDark: true, store });
  expect(result.dark).toBe(false);
  expect(result.cookies).toHaveLength(0);
});

test("unusable local storage leaves the panel's own default in place", () => {
  const result = run({ deviceDark: true, noStorage: true });
  expect(result.dark).toBe(false);
  expect(result.cookies).toHaveLength(0);
});

// --- the sites page block -------------------------------------------------

test("the sites block serves every panel user and degrades rather than blocking an install", () => {
  const snippet = sites();
  expect(sitesTarget.required).toBe(false);
  // The Sites page is everyone's, and the reply the script reads is narrowed to
  // the rows CloudPanel drew for whoever asked.
  expect(snippet).not.toContain("is_granted");
  expect(snippet).toContain("/addons/panel-tweaks/api/panel");
  // Drop CloudPanel's extra top gap so Sites lines up with Dashboard and Addons even when every table tweak is off.
  const minimal = sites({ sitesTable: false, sitesMobile: false, actionMenu: false });
  expect(minimal).toContain(".sites-container");
});

// The old block waited for its data before rearranging the table, so a phone
// painted CloudPanel's four columns and then jumped to cards when the reply
// landed. The rules are keyed on the panel's own class instead, and are in
// force from the moment the browser parses them.
// A phone's "Desktop site" lays the page out about 980px wide, inside the 1100px
// at which the table becomes cards. The cards' sheets are switched off when the
// page is wider than the screen, which only that mode does.
test("a phone's desktop mode keeps the desktop table", () => {
  const snippet = sites({ sitesMobile: true, actionMenu: true });
  expect(snippet.match(/<style data-clp-tweaks-narrow>/g)).toHaveLength(2);
  expect(snippet.indexOf("<style data-clp-tweaks-narrow>")).toBeLessThan(snippet.indexOf('id="clp-tweaks-toolbar"'));
  const at = snippet.search(/<script>[^<]*clientWidth > screen\.width/);
  expect(at).toBeGreaterThan(-1);
  const script = snippet.slice(at + "<script>".length, snippet.indexOf("</script>", at));
  const run = (clientWidth: number, screenWidth: number) => {
    const classes = new Set<string>();
    const sheets = [{ media: "" }, { media: "" }];
    new Function("document", "screen", script)({
      documentElement: { clientWidth, classList: { add: (name: string) => classes.add(name) } },
      querySelectorAll: () => sheets,
    }, { width: screenWidth });
    return { desktop: classes.has("clp-tweaks-desktop-site"), media: sheets.map((sheet) => sheet.media) };
  };
  expect(run(980, 412)).toEqual({ desktop: true, media: ["not all", "not all"] });
  expect(run(412, 412)).toEqual({ desktop: false, media: ["", ""] });
  expect(run(1000, 1920)).toEqual({ desktop: false, media: ["", ""] });
  expect(sites({ sitesMobile: false })).not.toContain("clientWidth > screen.width");
});

// What a browser is given for each layout: the base sheet and, on a phone, the
// two it switches off for desktop mode.
const sheetsOf = (snippet: string) => ({
  base: /<style>([\s\S]*?)<\/style>/.exec(snippet)![1]!.replace(/\s+/g, " "),
  narrow: [...snippet.matchAll(/<style data-clp-tweaks-narrow>([\s\S]*?)<\/style>/g)].map((sheet) => sheet[1]).join(" ").replace(/\s+/g, " "),
});

test("on a phone every column has its own place, and one that says nothing alone is named", () => {
  const snippet = sites({ sitesMobile: true });
  const { narrow } = sheetsOf(snippet);
  const keys = [...snippet.matchAll(/\{ key: "(\w+)", label:/g)].map((column) => column[1]!);
  expect(keys).toHaveLength(8);
  const places = keys.map((key) => {
    const place = new RegExp(`td\\[data-col="${key}"\\] \\{ grid-column: span (\\d+); order: (\\d+)`).exec(narrow);
    return { key, span: Number(place?.[1]), order: Number(place?.[2]) };
  }).sort((a, b) => a.order - b.order);
  expect(new Set(places.map((place) => place.order)).size).toBe(8);
  // A 360px phone has 24 units, and all eight fill three lines of them.
  const lines: number[] = [0];
  for (const { span } of places) {
    if (lines.at(-1)! + span > 24) lines.push(0);
    lines[lines.length - 1]! += span;
  }
  expect(lines).toEqual([24, 22, 24]);
  expect(narrow).toContain('[data-col="user"]:before { content: "User "; }');
  expect(narrow).toContain('[data-col="created"]:before { content: "Created "; }');
  expect(narrow).toContain('.clp-tweaks-switch:before { content: attr(data-label) " on";');
  expect(narrow).toContain('.clp-tweaks-switch.clp-tweaks-muted:before { content: attr(data-label) " off";');
  expect(narrow).toContain('td[data-value="0"] > .clp-tweaks-badge:before { content: "No certificate";');
});

test("the phone's controls are only in the phone's sheets, so desktop mode keeps the toolbar", () => {
  const { base, narrow } = sheetsOf(sites({ sitesMobile: true, actionMenu: true }));
  expect(base).toContain(".clp-tweaks-options, .clp-tweaks-sort, .clp-tweaks-ssl-tab.clp-tweaks-ssl-tab { display: none; }");
  expect(base).toContain(".clp-tweaks-panel { display: contents !important; }");
  expect(base).toContain(".clp-tweaks-panel > label:not(.clp-tweaks-sort) { display: contents; }");
  // As heavy as the base sheet's, or the filter would lose its box on a phone.
  expect(narrow).toContain(".clp-tweaks-panel > label[data-label] { display: block;");
  expect(narrow).toContain(".clp-tweaks-panel[hidden] { display: none !important; }");
  expect(narrow).toContain("a.clp-tweaks-ssl-tab.clp-tweaks-ssl-tab { display: block; }");
  expect(sheetsOf(sites({ sitesMobile: false })).narrow).toBe("");
});

test("with the row menu off, the links stay in the row above the tap that opens the site", () => {
  const { narrow } = sheetsOf(sites({ sitesMobile: true, actionMenu: false }));
  expect(narrow).toContain("td.clp-tweaks-domain > a:after { content: \"\"; position: absolute; inset: 0; }");
  expect(narrow).toMatch(/td\.clp-tweaks-actions \{ position: relative; z-index: 1; grid-area: 3 \/ 1 \/ auto \/ -1;/);
  // The third line is held only until the values are there to push them down.
  expect(narrow).toContain('td[data-col="ssl"] ~ td.clp-tweaks-actions { grid-row: auto; }');
  expect(narrow).not.toContain("html.clp-tweaks-menu");
  expect(sheetsOf(sites({ sitesMobile: true, actionMenu: true })).narrow).toContain("html.clp-tweaks-menu table.table-sites td.clp-tweaks-actions { position: absolute;");
});

test("a row's certificates link is among its actions, for the site in that row", () => {
  const label = (on: boolean) => {
    const added: Record<string, unknown>[] = [];
    const cell = (text = "") => ({
      textContent: text, classList: { add: () => {} }, setAttribute: () => {},
      appendChild: (child: Record<string, unknown>) => { added.push(child); },
    });
    const heads = ["Domain", "Site User", "App", "Action"].map(cell);
    new Function("table", "document", "COLUMNS_ON", "rows", `var appHeading; ${snippetFunction(sites(), "headings")}
      ${snippetFunction(sites(), "certificatesUrl")} ${snippetFunction(sites(), "labelNativeCells")} labelNativeCells(rows);`)(
      { querySelectorAll: () => heads }, { createElement: () => ({}) }, on, [{ domain: "shop.example.com", el: { children: heads.map(() => cell()) } }]);
    return added;
  };
  expect(label(true)).toEqual([{ className: "clp-tweaks-ssl-tab", href: "/site/shop.example.com/certificates", textContent: "SSL/TLS" }]);
  expect(label(false)).toEqual([]);
});

test("a phone's SSL badge shortens Let's Encrypt, imported or not, and keeps another issuer's name", () => {
  const short = (certificate: { type: string; issuer?: string }) => {
    let phone = "";
    new Function("badge", "certificate", `${sites().match(/var CERTIFICATE_NAMES = [\s\S]*?var LETS_ENCRYPT = [^;]*;/)![0]}
      ${["cell", "certificatesUrl", "certificateName", "shortCertificateName", "sslCell"].map((name) => snippetFunction(sites(), name)).join("\n")}
      function daysUntil() { return 89; }
      var document = { createElement: function () { return { appendChild: function () {}, setAttribute: function () {} }; } };
      sslCell({ certificate: certificate }, "shop.example.com");`)((...parts: string[]) => { phone = parts[4]!; return {}; }, certificate);
    return phone;
  };
  expect(short({ type: "2" })).toBe("Let's Enc · 89d");
  expect(short({ type: "3", issuer: "Let's Encrypt" })).toBe("Let's Enc · 89d");
  expect(short({ type: "3", issuer: "ZeroSSL" })).toBe("ZeroSSL · 89d");
});

test("the options button opens its panel, and a tap outside or Escape closes it", () => {
  type Handler = (event: Record<string, unknown>) => void;
  const page: Record<string, Handler> = {};
  const inside = {};
  let press: Handler = () => {};
  let focused = 0;
  const attributes: Record<string, string> = {};
  const button = {
    setAttribute: (name: string, value: string) => { attributes[name] = value; },
    addEventListener: (_name: string, run: Handler) => { press = run; }, focus: () => { focused++; },
  };
  const menu = { hidden: true, contains: (node: unknown) => node === inside };
  const doc = { activeElement: null as unknown, addEventListener: (name: string, run: Handler) => { page[name] = run; } };
  new Function("document", "button", "menu", `${snippetFunction(sites(), "popover")}\npopover(button, menu);`)(doc, button, menu);
  const tap = () => press({ preventDefault() {}, stopPropagation() {} });
  tap();
  expect([menu.hidden, attributes["aria-expanded"]]).toEqual([false, "true"]);
  page.click!({ target: inside });
  expect(menu.hidden).toBe(false);
  page.click!({ target: {} });
  expect([menu.hidden, attributes["aria-expanded"], focused]).toEqual([true, "false", 0]);
  tap();
  doc.activeElement = inside;
  page.keydown!({ key: "Escape" });
  expect([menu.hidden, focused]).toEqual([true, 1]);
});

test("a phone sorts from a list, each choice the way round its name says", () => {
  const head = (key: string, text: string, numeric = false) => ({
    textContent: text, tabIndex: 0, classList: { contains: () => true, add: () => {}, remove: () => {} },
    getAttribute: (name: string) => name === "data-col" ? key || null : null, hasAttribute: () => numeric,
    setAttribute: () => {}, removeAttribute: () => {}, addEventListener: () => {},
  });
  const heads = [head("", "Domain"), head("ssl", "SSL", true), head("disk", "Disk", true), head("", "Action")];
  const row = (domain: string, ssl: string, disk: string) => {
    const cells = [{ hasAttribute: () => false, textContent: domain }, ...[ssl, disk].map((value) => ({ hasAttribute: () => true, getAttribute: () => value }))];
    return { domain, el: { domain, children: cells } };
  };
  const rows = [row("a.example.com", "100042", "5"), row("b.example.com", "0", "900"), row("c.example.com", "100005", "70")];
  let order: string[] = [];
  let choose = () => {};
  const listed: { text: string; value: string }[] = [];
  const sorter = { value: "0", add: (option: { text: string; value: string }) => { listed.push(option); }, addEventListener: (_name: string, run: () => void) => { choose = run; } };
  const at = new URL("https://panel.test/sites?tab=x&show=PHP&sort=-disk#top");
  const location = { get pathname() { return at.pathname; }, get search() { return at.search; }, get hash() { return at.hash; } };
  const history = { state: null, replaceState: (_state: unknown, _title: string, url: string) => { at.href = new URL(url, at).href; } };
  const fields: Record<string, { value: string }> = { "clp-tweaks-search": { value: "" }, "clp-tweaks-type": { value: "WordPress" } };
  const load = () => new Function("table", "tbody", "document", "Option", "rows", "location", "history", `var resort, sortedBy = "", following = true, asked = new URLSearchParams(location.search);
    ${snippetFunction(sites(), "remember")} ${snippetFunction(sites(), "sortKey")}
    ${snippetFunction(sites(), "makeSortable")} makeSortable(rows); return { remember };`)(
    { querySelectorAll: () => heads }, { appendChild: (el: { domain: string }) => { order.push(el.domain[0]!); } }, { getElementById: (id: string) => fields[id] ?? sorter },
    class { constructor(public text: string, public value: string) {} }, rows, location, history) as { remember: () => void };
  const { remember } = load();
  // The sort in the address is followed, and the address then says what the list does.
  expect([order.join(""), at.search]).toEqual(["bca", "?tab=x&show=WordPress&sort=-disk"]);
  fields["clp-tweaks-search"]!.value = " a&b ";
  fields["clp-tweaks-type"]!.value = "";
  remember();
  expect(at.href).toBe("https://panel.test/sites?tab=x&find=a%26b&sort=-disk#top");
  expect(listed.map((option) => option.text)).toEqual(["Domain", "SSL expiry", "Largest disk"]);
  const pick = (value: string) => { order = []; sorter.value = value; choose(); return order.join(""); };
  expect(pick("1")).toBe("bca");
  expect(pick("2")).toBe("bca");
  expect(pick("0")).toBe("abc");
  // Choosing the same one again does not turn it round, as a heading does.
  expect(pick("0")).toBe("abc");
  // An address nobody here wrote leaves the list as it is, and does not stop the script.
  for (const odd of ["__proto__", "constructor", "-"]) {
    order = [];
    at.search = `?sort=${odd}`;
    expect(load).not.toThrow();
    expect([odd, order.join("")]).toEqual([odd, ""]);
  }
});

// Which columns a screen has room for is a question about the screen, so the
// answer is the browser's rather than the box's -- and a column that is off is
// hidden by a rule written before the table is parsed rather than by an
// attribute set on cells that have already been painted.
test("the column picker is in the block, and a switched-off column is never painted", () => {
  const snippet = sites({ sitesTable: true });
  expect(snippet).toContain('id="clp-tweaks-columns-button"');
  expect(snippet).toContain('id="clp-tweaks-columns-menu"');
  expect(snippet).toContain("var COLUMNS_ON = true;");
  expect(snippet).toContain("clp_tweaks_columns_narrow");
  expect(snippet).toContain("clp_tweaks_columns_wide");
  // A phone starts with the hostname, the certificate and the size, and the
  // three a desktop has room for are there to be asked for.
  expect(snippet).toContain('{ key: "user", label: "Site user", wide: true, narrow: false, native: 2 }');
  expect(snippet).toContain('{ key: "app", label: "Application", wide: true, narrow: false, native: 3 }');
  expect(snippet).toContain('{ key: "runtime", label: "Runtime", wide: true, narrow: false }');
  // Off, the whole thing is inert: no choice is read and no rule is written.
  expect(sites({ sitesTable: false })).toContain("var COLUMNS_ON = false;");
  // Without the cards a narrow screen keeps the desktop table and its columns.
  expect(sites({ sitesMobile: true })).toContain('var NARROW_QUERY = true && !desktopSite ? "(max-width: 1100px)" : "not all";');
  expect(sites({ sitesMobile: false })).toContain('var NARROW_QUERY = false && !desktopSite ? "(max-width: 1100px)" : "not all";');
});

test("a page rendered before the switch moved follows the reply's switch", () => {
  const snippet = sites({ sitesTable: true });
  const removed: string[] = [];
  const head = { appendChild: () => {} };
  const run = new Function("document", "removed", `
    var COLUMNS = [{ key: "user", native: 2 }];
    var columnStyle = { textContent: "hidden", remove: function () { removed.push("style"); } };
    var tagged = false;
    var chosen = { user: false };
    function narrowNow() { return true; }
    function readChoice(narrow) { return { user: !narrow }; }
    ${snippetFunction(snippet, "paintColumns")}
    ${snippetFunction(snippet, "columnsFollow")}
    return { follow: columnsFollow, state: function () { return { css: columnStyle && columnStyle.textContent, chosen: chosen, tagged: tagged }; } };
  `)({ createElement: () => ({ remove: () => removed.push("style") }), head }, removed) as {
    follow(on: boolean): void; state(): { css: string | null; chosen: Record<string, boolean>; tagged: boolean };
  };
  run.follow(true);
  expect(run.state()).toEqual({ css: "hidden", chosen: { user: false }, tagged: false });
  run.follow(false);
  expect(run.state()).toMatchObject({ css: null, chosen: {} });
  expect(removed).toEqual(["style"]);
  run.follow(true);
  expect(run.state().chosen).toEqual({ user: false });
  expect(run.state().css).toBe('table.table-sites [data-col="user"] { display: none !important; }\n');
});

test("a site tab's streamed table is named once a frame, and only its new cells", () => {
  const snippet = panelMobileSnippet(true);
  const script = snippet.slice(snippet.indexOf("<script>") + "<script>".length, snippet.indexOf("</script>"));
  let writes = 0;
  const cell = (text = "") => {
    const attributes = new Map<string, string>();
    return { textContent: text, attributes, hasAttribute: (name: string) => attributes.has(name), setAttribute: (name: string, value: string) => { writes++; attributes.set(name, value); } };
  };
  const table = { tHead: { rows: [{ cells: [cell("Name"), cell("Expires")] }] } };
  const row = (count: number) => ({ cells: Array.from({ length: count }, () => cell()), closest: () => table });
  const rows = [row(2)];
  let queries = 0;
  let mutated = () => {};
  let ready = () => {};
  const frames: (() => void)[] = [];
  new Function("document", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame", script)(
    { documentElement: {}, querySelectorAll: () => { queries++; return rows; }, addEventListener: (_name: string, run: () => void) => { ready = run; } },
    class { constructor(run: () => void) { mutated = run; } observe() {} disconnect() {} },
    (run: () => void) => frames.push(run), () => {},
  );
  for (let chunk = 0; chunk < 50; chunk++) mutated();
  expect(frames).toHaveLength(1);
  frames.shift()!();
  expect(queries).toBe(1);
  expect(rows[0]!.cells.map((td) => td.attributes.get("data-label"))).toEqual(["Name", "Expires"]);

  // A row cut off between two chunks is finished with the next.
  rows.push(row(1));
  mutated();
  frames.shift()!();
  rows[1]!.cells.push(cell());
  ready();
  expect(rows[1]!.cells.map((td) => td.attributes.get("data-label"))).toEqual(["Name", "Expires"]);
  expect(writes).toBe(4);
});

// The download is the toolbar's, so it comes and goes with the Sites table
// switch, and a value a spreadsheet would run as a formula goes in as text.
test("the download sits in the toolbar and quotes formulas as text", async () => {
  expect(sites({ sitesTable: true })).toMatch(/<button type="button" class="form-control clp-tweaks-download" id="clp-tweaks-download"\s[^>]*Download the sites shown as CSV">/);
  expect(sites({ sitesTable: false })).toMatch(/id="clp-tweaks-download"[^>]* hidden>/);
  const snippet = sites({ sitesTable: true });
  let click = () => {};
  const button = { hidden: true, addEventListener: (_name: string, handler: () => void) => { click = handler; } };
  const blobs: Blob[] = [];
  const buildDownload = new Function(
    "document", "URL", "Blob", "Node", "location", "setTimeout", "applicationName", "certificateName",
    `${snippetFunction(snippet, "buildDownload")}\nreturn buildDownload;`,
  )(
    {
      getElementById: () => button,
      createElement: () => ({ click: () => {}, remove: () => {} }),
      body: { appendChild: () => {} },
    },
    { createObjectURL: (blob: Blob) => { blobs.push(blob); return "blob:x"; }, revokeObjectURL: () => {} },
    Blob, { DOCUMENT_POSITION_FOLLOWING: 4 }, { hostname: "panel.example.com" }, () => 0,
    (site: { application: string }) => site.application, (type: string) => type,
  );
  const site = {
    user: "=cmd", application: 'a"b', runtime: "PHP 8.3", disk: null,
    certificate: { type: "3", issuer: "ZeroSSL", expiresAt: "2027-06-01 10:00:00" } satisfies PanelTweaksState["sites"][number]["certificate"],
    createdAt: "", cloudflareOnly: false, varnish: false,
  };
  buildDownload([{ domain: "shop.example.com", site, el: { hidden: false, compareDocumentPosition: () => 4 } }], false);
  expect(button.hidden).toBe(false);
  click();
  const lines = (await blobs[0]!.text()).split("\r\n");
  expect(lines[1]).toBe('"shop.example.com","\'=cmd","a""b","PHP 8.3","ZeroSSL","2027-06-01 10:00:00","","no","no"');
});

// The addon's own page shows the panel's Sites page in a frame, so an operator
// can see what a switch does without leaving the addon.
test("the preview frame is the panel's own page, with the injected block over it", () => {
  const state: PanelTweaksState = {
    tweaks: { ...DEFAULT_TWEAKS },
    diskMeasuredAt: "",
    measuring: null,
    redirectsUrl: null,
    sites: Array.from({ length: 7 }, (_, index) => ({
      domain: `site${index}.example.com`, user: `site${index}`, type: "php", application: "WordPress",
      runtime: "PHP 8.3", createdAt: "2026-01-01 00:00:00", cloudflareOnly: false, varnish: false,
      certificate: null, disk: null,
    })),
  };
  const page = previewPage(state);
  // CloudPanel's own stylesheets, not a copy of them kept here.
  expect(page).toContain('href="/assets/css/style.css"');
  expect(page).toContain('href="/assets/css/style-dark.css"');
  // The card and the class its dark theme keys the cell colour to.
  expect(page).toContain('<div class="card-body card-body-no-padding">');
  expect(page).toContain('<table class="table table-sites">');
  // The block the templates carry, without the Twig that guards it there.
  expect(page).toContain('id="clp-tweaks-toolbar"');
  for (const sequence of ["{{", "{%", "{#"]) expect(page).not.toContain(sequence);
  // A preview, not the list: five rows, and it says what it left out.
  expect(page.match(/<tr>/g)?.length).toBe(6);
  expect(page).toContain("2 more sites on the real page.");
  // The frame is measured by this wrapper, so it has to be there to find.
  expect(page).toContain('id="clp-preview"');
  expect(page).toContain("new MutationObserver(syncTheme)");
  for (const match of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(() => new Function(match[1]!)).not.toThrow();

  // A stand-in rides along for the table to hide, rather than taking one of the five rows.
  const standIn = { ...state.sites[0]!, domain: "old.example.org", standIn: true as const };
  const withStandIn = previewPage({ ...state, sites: [standIn, ...state.sites] });
  expect(withStandIn).toContain("old.example.org");
  expect(withStandIn.match(/<tr>/g)?.length).toBe(7);
  expect(withStandIn).toContain("2 more sites on the real page.");
});

test("the addon page keeps switches beside wrapping labels on a phone", () => {
  const page = panelTweaksDashboardView({ tweaks: { ...DEFAULT_TWEAKS }, diskMeasuredAt: "", measuring: null, redirectsUrl: null, sites: [] });
  expect(page).toContain("CloudPanel mobile layout");
  expect(page).not.toContain("What it adds");
  expect(page).toContain('<li class="setting is-sub is-alone" id="tweak-diskUsage" data-parent="sitesTable">');
  expect(page).toContain("Measure now");
  expect(page).not.toContain("<h2>Measured sizes</h2>");
  // The Sites switches come first with their preview under them; the whole-panel
  // switches follow.
  expect(page.indexOf("<h2>Sites</h2>")).toBeLessThan(page.indexOf('id="preview-frame"'));
  expect(page.indexOf('id="preview-frame"')).toBeLessThan(page.indexOf("<h2>Whole panel</h2>"));
  expect(page.indexOf("<h2>Whole panel</h2>")).toBeLessThan(page.indexOf("CloudPanel mobile layout"));
  expect(page).toContain("Needs a panel domain with a valid certificate.");
  // Measured sizes is unreachable while the table enhancement it belongs to is off.
  const sizes = (html: string) => /<input id="tweak-diskUsage-switch"[^>]*>/.exec(html)![0];
  expect(sizes(page)).not.toContain("disabled");
  const tableOff = panelTweaksDashboardView({
    tweaks: { ...DEFAULT_TWEAKS, sitesTable: false }, diskMeasuredAt: "", measuring: null, redirectsUrl: null, sites: [],
  });
  expect(sizes(tableOff)).toContain(" disabled");
  const html = panelTweaksLayout("Panel Tweaks", page, { admin: true });
  expect(html).toContain("key === 'diskUsage' && wanted");
  expect(page).toContain("Files and databases, about every 6 hours.");
  expect(page).toContain('<span class="pt-measured">Not measured yet</span>');
  expect(html).toContain("parts.summary.textContent = result.measured + ' of ' + total");
  expect(html).toContain("sitesTable && sitesTable.checked && frame");
  expect(html).not.toContain("location.reload()");
  expect(html).toContain("'/preview?refresh=' + Date.now()");
  expect(html).toContain("classList.toggle('clp-preview-framed-phone'");
  for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(() => new Function(match[1]!)).not.toThrow();
});

// The block is rendered by Twig before a browser ever sees it, and Twig reads
// `{{`, `{%` and `{#` wherever they appear -- including inside a <script>.
test("nothing in the block is markup Twig would take for its own", () => {
  const body = sites({ actionMenu: true })
    .replace("{% if is_granted('ROLE_ADMIN') %}", "").replace("{% endif %}", "");
  for (const sequence of ["{{", "{%", "{#"]) expect(body).not.toContain(sequence);
});

// Each of these decides how the page is painted before any reply could arrive,
// so what the switch says has to be in the template rather than fetched.
test("the narrow-screen table, the row menu and the header are each in or out of the markup", () => {
  expect(sites({ sitesMobile: false })).not.toContain("table.table-sites, table.table-sites tbody");
  expect(sites({ sitesMobile: true })).toContain("table.table-sites, table.table-sites tbody");

  const off = sites({ actionMenu: false });
  expect(off).not.toContain('classList.add("clp-tweaks-menu")');
  expect(off).not.toContain("html.clp-tweaks-menu");
  const on = sites({ actionMenu: true });
  // The links are hidden by a class set before the table is parsed, not by one
  // the script adds once it has run, so nothing is seen and then taken away.
  expect(on).toContain('classList.add("clp-tweaks-menu")');
  expect(on).toContain("html.clp-tweaks-menu table.table-sites tbody td:last-child > a");
  expect(on.indexOf('classList.add("clp-tweaks-menu")'))
    .toBeLessThan(on.indexOf(String.raw`<div class="clp-tweaks-toolbar"`));

  expect(panelMobileSnippet(false)).toBe("");
  expect(panelMobileSnippet(true)).toContain("@media (width <= 760px)");
});

test("the header marks Dashboard or Sites by CloudPanel's own route, without the mobile layout", () => {
  expect(currentPageSnippet(false)).toBe("");
  const snippet = currentPageSnippet(true);
  expect(snippet).toContain("clp_addons_route == 'clp_dashboard' ? path('clp_dashboard')");
  expect(snippet).toContain("clp_addons_route starts with 'clp_site' ? path('clp_sites') : ''");
  expect(snippet).toContain('a[href="{{ clp_addons_page }}"]:not(:hover) { color: #212529; }');
  // Hover and Terminal's own link in that row keep their colours.
  for (const rule of currentPageStyle("/").match(/[^{}<>]+\{ color/g)!) expect(rule).toContain(":not(:hover)");
  expect(currentPageStyle("/").match(/html\.dark[^{]+/g)!.every((selector) => selector.includes(":not(.clp-root-shell-nav)"))).toBe(true);
});

// A site's own tabs -- certificates, databases, users, cron jobs, security --
// have tables wider than a phone, which cut off their last columns. They become
// one card per row, labelled from the table's own headings; the Admin area has
// none of them.
test("the mobile layout turns a site tab's tables into labelled cards", () => {
  const frontend = panelMobileSnippet(true);
  const script = frontend.slice(frontend.indexOf("<script>") + "<script>".length, frontend.lastIndexOf("</script>"));
  const cell = (label?: string) => {
    const attributes = new Map<string, string>(label ? [["data-label", label]] : []);
    return {
      attributes,
      hasAttribute: (name: string) => attributes.has(name),
      setAttribute: (name: string, value: string) => { attributes.set(name, value); },
    };
  };
  const head = { rows: [{ cells: [{ textContent: " Domain " }, { textContent: "Expires\n" }] }] };
  const row = { cells: [cell(), cell("kept")], closest: () => ({ tHead: head }) };
  let loaded = () => {};
  new Function("document", "MutationObserver", script)({
    documentElement: {},
    querySelectorAll: () => [row],
    addEventListener: (name: string, handler: () => void) => { if (name === "DOMContentLoaded") loaded = handler; },
  }, class { observe() {} disconnect() {} });
  loaded();
  expect(row.cells.map((c) => c.attributes.get("data-label"))).toEqual(["Domain", "kept"]);
  expect(panelMobileSnippet(true, true)).not.toContain("<script>");
});

// The new-site pages are a fixed 800px of two-column cards and unstacking
// halves, so the mobile layout fits those too: one centred column of cards,
// and whole-row fields below Bootstrap's own stacking point.
test("nothing in the mobile layout is markup Twig would take for its own", () => {
  for (const sequence of ["{{", "{%", "{#"]) expect(panelMobileSnippet(true)).not.toContain(sequence);
});

test("a panel build without the runtime or certificate tables still lists its sites", async () => {
  seedOlderPanel();
  const state = await act<PanelTweaksState>(["state"]);
  expect(state.sites.map((site) => site.domain)).toEqual(["docs.example.com", "shop.example.com"]);
  expect(state.sites.find((site) => site.domain === "shop.example.com")?.runtime).toBe("PHP 8.3");
  expect(state.sites.every((site) => site.certificate === null)).toBe(true);
});

// The columns those three report arrived with later CloudPanel releases, and a
// statement naming a column the table has not got fails the same way one naming
// a missing table does -- which would cost the whole list, not one column.
test("a panel whose site table predates those columns still lists its sites", async () => {
  const db = new Database(join(panelRoot(), "panel.sq3"), { create: true });
  db.exec(`
    DROP TABLE site;
    CREATE TABLE site (id INTEGER PRIMARY KEY, type TEXT, domain_name TEXT, root_directory TEXT,
      user TEXT, application TEXT, certificate_id INTEGER);
    INSERT INTO site VALUES (1, 'php', 'shop.example.com', 'shop.example.com', 'shop', 'WordPress', 7);
  `);
  db.close();
  const state = await act<PanelTweaksState>(["state"]);
  const shop = state.sites.find((site) => site.domain === "shop.example.com")!;
  expect(shop.runtime).toBe("PHP 8.3");
  expect(shop.createdAt).toBe("");
  expect(shop.cloudflareOnly).toBe(false);
  expect(shop.varnish).toBe(false);
});

// The menu is a surface two addons share: one draws it, another puts an action
// in it that must not be a link in every row when there is no menu to hold it.
test("a menu-only action is hidden by its own addon and shown by the menu", () => {
  const clone = STAGER_TARGETS.find((target) => target.slug === "site-list-action")!;
  const style = STAGER_TARGETS.find((target) => target.slug === "site-list-style")!;
  expect(clone.snippet("/addons/stager")).toContain(`class="${MENU_ONLY_CLASS}"`);
  // Stager's own, not this addon's: a box without Panel Tweaks must not be
  // shown the link either.
  expect(style.snippet("/addons/stager")).toContain(MENU_ONLY_STYLE);
  expect(sites({ actionMenu: true })).not.toContain(MENU_ONLY_STYLE);

  // `.clp-addons-row-menu > a` outranks `.clp-addons-menu-only`, so the link
  // reappears once the menu has moved it inside, whichever order they load in.
  const menu = sites({ actionMenu: true });
  expect(menu).toContain(`.${ROW_MENU_CLASS} > a`);
  // The menu reads top to bottom, so it restores the order the row reverses:
  // the panel's own actions, then the addons' links, then the menu-only ones
  // nobody asked to have in the row -- whatever order the templates were
  // patched in.
  const link = (name: string, className = "") => ({ name, classList: { contains: (c: string) => c === className } });
  const found = [link("rare", MENU_ONLY_CLASS), link("added", ROW_ACTION_CLASS), link("delete"), link("manage")];
  const lists: { className: string; items: { name: string }[] }[] = [];
  const element = () => {
    const el = { className: "", items: [] as { name: string }[], setAttribute: () => {}, addEventListener: () => {},
      appendChild: (child: { name: string }) => { el.items.push(child); } };
    return el;
  };
  const buildMenus = new Function("document", "window", `${snippetFunction(menu, "buildMenus")}\nreturn buildMenus;`)(
    {
      createElement: element,
      body: { appendChild: (list: { className: string; items: { name: string }[] }) => { lists.push(list); } },
      addEventListener: () => {},
    },
    { addEventListener: () => {} },
  );
  buildMenus([{ domain: "shop.example.com", el: { lastElementChild: { querySelectorAll: () => found, appendChild: () => {} } } }]);
  expect(lists.map((list) => [list.className, list.items.map((item) => item.name)]))
    .toEqual([[ROW_MENU_CLASS, ["delete", "manage", "added", "rare"]]]);

  // A row laid out as a grid would ignore the hidden attribute.
  expect(sheetsOf(sites({ sitesMobile: true })).narrow).toContain("table.table-sites tr:not([hidden]) { position: relative; display: grid;");
});

// Both of CloudPanel's headers open with the same tag, and neither may stop an
// install: a release that renames the header costs the rules, not the addon.
test("the header rules are not required", () => {
  expect(headerTargets.length).toBeGreaterThan(0);
  for (const target of headerTargets) expect(target.required).toBe(false);
});

test("the mobile switch adds the Admin layout only to the Admin header", async () => {
  const directory = mkdtempSync(join(tmpdir(), "clp-header-tweaks-"));
  const originalPaths = { ...DEFAULT_PANEL_TWEAKS_PATHS };
  const paths = { ...originalPaths, tweaksFile: join(directory, "tweaks.json"),
    lockFile: join(directory, "tweaks.lock"), rootUid: process.getuid?.() ?? 0 };
  const frontend = headerTargets.find((target) => target.slug === "header-frontend")!;
  const admin = headerTargets.find((target) => target.slug === "header-admin")!;
  Object.assign(DEFAULT_PANEL_TWEAKS_PATHS, paths);
  let layout = "";
  try {
    for (const on of [true, false]) {
      await executePanelTweaksAction(["set-tweaks"], { paths, processUid: 0, emitReply: false,
        input: JSON.stringify({ panelMobile: on, currentPage: false }) });
      const frontendSnippet = frontend.snippet("/addons/panel-tweaks");
      const adminSnippet = admin.snippet("/addons/panel-tweaks");
      if (on) {
        expect(frontendSnippet).toContain("body .header");
        expect(frontendSnippet).not.toContain("body #sidebar");
        expect(adminSnippet).toContain("body .header");
        expect(adminSnippet).toContain("body #sidebar");
      } else {
        // What keeps the page from moving sideways is under no switch.
        layout = frontendSnippet;
        expect(layout).toMatch(/^<style>[^<]*scrollbar-gutter: stable[^<]*<\/style>$/);
        expect(adminSnippet).toBe(layout);
      }
    }
    // The current page's switch works without the mobile layout, and not in the Admin Area.
    await executePanelTweaksAction(["set-tweaks"], { paths, processUid: 0, emitReply: false, input: JSON.stringify({ currentPage: true }) });
    expect(frontend.snippet("/addons/panel-tweaks")).toBe(layout + currentPageSnippet(true));
    expect(admin.snippet("/addons/panel-tweaks")).toBe(layout);
  } finally {
    Object.assign(DEFAULT_PANEL_TWEAKS_PATHS, originalPaths);
    rmSync(directory, { recursive: true, force: true });
  }
});

// Going from one to the other must not move the header or change the scrollbar.
test("CloudPanel's pages and ours keep the same room for the same scrollbar", async () => {
  const [panel, ours] = await Promise.all(["../addons/panel-tweaks/inject/layout.css", "../lib/assets/app-ui.css"]
    .map((path) => Bun.file(join(import.meta.dir, path)).text()));
  for (const css of [panel!, ours!]) {
    expect(css).toContain("html { scrollbar-gutter: stable; }");
    expect(css).toMatch(/@media \(forced-colors: none\) \{\s*\* \{ scrollbar-width: thin; \}/);
  }
  const drawn = [...panel!.matchAll(/scrollbar-color: (#\w+) transparent/g)].map((match) => match[1]);
  expect(drawn).toHaveLength(2);
  expect([...ours!.matchAll(/--scrollbar: (#\w+);/g)].map((match) => match[1])).toEqual(drawn);
});

// --- the privileged action ------------------------------------------------

// Made on first use rather than before every test: most of the tests in this
// file read a string the injected block is built from and never open a
// database, and seeding one for them put a temporary directory and two SQLite
// databases in the way of each, which is enough for a slow runner's disk to
// time the hook out and fail a test that touches neither.
let root = "";

function panelRoot(): string {
  if (!root) {
    root = mkdtempSync(join(tmpdir(), "clp-panel-tweaks-"));
    seedPanel();
    seedAccounts();
  }
  return root;
}

function options(extra: Partial<PanelTweaksActionOptions> = {}): PanelTweaksActionOptions {
  return {
    processUid: 0,
    emitReply: false,
    paths: {
      panelDb: join(panelRoot(), "panel.sq3"),
      tweaksFile: join(panelRoot(), "state", "tweaks.json"),
      diskFile: join(panelRoot(), "state", "disk-usage.json"),
      lockFile: join(panelRoot(), "panel-tweaks.lock"),
      scanLockFile: join(panelRoot(), "panel-tweaks-scan.lock"),
      jobsDir: join(panelRoot(), "state", "jobs"),
      jobsLockFile: join(panelRoot(), "panel-tweaks-jobs.lock"),
      actionBinary: "/usr/local/bin/clp-addons",
      mysqlDir: join(panelRoot(), "mysql"),
      passwd: join(panelRoot(), "passwd"),
      standInsFile: join(panelRoot(), "standins.json"),
      redirectsConfig: join(panelRoot(), "redirects.conf"),
      rootUid: process.getuid?.() ?? 0,
    },
    ...extra,
  };
}

/** A panel database with the columns this addon reads, and nothing else. */
function seedPanel(): void {
  const db = new Database(join(panelRoot(), "panel.sq3"), { create: true });
  db.exec(`
    CREATE TABLE site (id INTEGER PRIMARY KEY, type TEXT, domain_name TEXT, root_directory TEXT,
      user TEXT, application TEXT, certificate_id INTEGER, created_at TEXT,
      allow_traffic_from_cloudflare_only BOOLEAN, varnish_cache BOOLEAN);
    CREATE TABLE php_settings (id INTEGER PRIMARY KEY, site_id INTEGER, php_version TEXT);
    CREATE TABLE nodejs_settings (id INTEGER PRIMARY KEY, site_id INTEGER, nodejs_version TEXT);
    CREATE TABLE python_settings (id INTEGER PRIMARY KEY, site_id INTEGER, python_version TEXT);
    CREATE TABLE certificate (id INTEGER PRIMARY KEY, site_id INTEGER, type TEXT, expires_at TEXT,
      certificate TEXT);
    CREATE TABLE "database" (id INTEGER PRIMARY KEY, site_id INTEGER, name TEXT);
    INSERT INTO certificate VALUES (7, 1, '2', '2026-12-01 09:00:00', NULL);
    INSERT INTO site VALUES (1, 'php', 'shop.example.com', 'shop.example.com', 'shop', 'WordPress', 7,
      '2025-04-09 11:20:00', 1, 0);
    INSERT INTO site VALUES (2, 'static', 'docs.example.com', 'docs.example.com', 'docs', 'Static', NULL,
      '2026-02-14 08:00:00', 0, 1);
    INSERT INTO php_settings VALUES (1, 1, '8.3');
    INSERT INTO "database" VALUES (1, 1, 'shopdb');
    CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER);
    INSERT INTO user VALUES (1, 'boss', 'ROLE_ADMIN', 1);
    INSERT INTO user VALUES (2, 'shopkeeper', 'ROLE_USER', 1);
    INSERT INTO user VALUES (3, 'manager', 'ROLE_SITE_MANAGER', 1);
    INSERT INTO user VALUES (4, 'gone', 'ROLE_USER', 0);
    CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER);
    INSERT INTO user_sites VALUES (2, 1);
    INSERT INTO user_sites VALUES (4, 1);
  `);
  db.close();
}

/**
 * An older panel: no Python runtime table and no certificates at all. SQLite
 * will not prepare a statement naming a table the database has not got, so an
 * outer join is not what makes this survivable.
 */
function seedOlderPanel(): void {
  const db = new Database(join(panelRoot(), "panel.sq3"), { create: true });
  db.exec(`
    DROP TABLE python_settings;
    DROP TABLE certificate;
  `);
  db.close();
}

function seedAccounts(): void {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const lines = ["shop", "docs"].map((user) => `${user}:x:${uid}:${gid}::${join(panelRoot(), "home", user)}:/bin/sh`);
  writeFileSync(join(panelRoot(), "passwd"), `${lines.join("\n")}\n`);
  for (const user of ["shop", "docs"]) mkdirSync(join(panelRoot(), "home", user), { recursive: true });
  // What a WordPress install always has, and what the sign-in refuses without:
  // wp-content is the site's own, never something this creates from nothing.
  for (const directory of ["wp-includes", "wp-content"]) {
    mkdirSync(join(panelRoot(), "home", "shop", "htdocs", "shop.example.com", directory), { recursive: true });
  }
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

async function act<T>(argv: string[], extra: Partial<PanelTweaksActionOptions> = {}): Promise<T> {
  return await executePanelTweaksAction(argv, options(extra)) as T;
}

test("the site list carries what CloudPanel's own template cannot", async () => {
  const state = await act<PanelTweaksState>(["state"]);
  expect(state.tweaks).toEqual(DEFAULT_TWEAKS);
  expect(state.sites.map((site) => site.domain)).toEqual(["docs.example.com", "shop.example.com"]);
  const shop = state.sites.find((site) => site.domain === "shop.example.com")!;
  expect(shop.runtime).toBe("PHP 8.3");
  expect(shop.application).toBe("WordPress");
  expect(shop.certificate).toEqual({ type: "2", expiresAt: "2026-12-01 09:00:00" });
  expect(shop.createdAt).toBe("2025-04-09 11:20:00");
  expect(shop.cloudflareOnly).toBe(true);
  expect(shop.varnish).toBe(false);
  const docs = state.sites.find((site) => site.domain === "docs.example.com")!;
  expect(docs.runtime).toBe("");
  expect(docs.certificate).toBeNull();
  expect(docs.cloudflareOnly).toBe(false);
  expect(docs.varnish).toBe(true);
});

/** Puts a certificate of the given type on shop.example.com. */
function importCertificate(type: string, pem: string | null): void {
  const db = new Database(join(panelRoot(), "panel.sq3"));
  db.run("INSERT INTO certificate VALUES (8, 1, ?, '2041-02-07 10:00:00', ?);", [type, pem]);
  db.run("UPDATE site SET certificate_id = 8 WHERE id = 1;");
  db.close();
}

// CloudPanel records a type, not an issuer, so an uploaded certificate from
// Cloudflare's origin CA and one from a public authority are the same word to
// it. The certificate it stored says which.
test("an imported certificate is named by whoever issued it", async () => {
  importCertificate("3", CLOUDFLARE_ORIGIN);
  const state = await act<PanelTweaksState>(["state"]);
  const shop = state.sites.find((site) => site.domain === "shop.example.com")!;
  expect(shop.certificate)
    .toEqual({ type: "3", expiresAt: "2041-02-07 10:00:00", issuer: "CF Origin" });
});

test("a certificate the panel names itself is left with the panel's own name", async () => {
  // A self-signed certificate is issued in the site's own name and a Let's
  // Encrypt one in whichever intermediate signed it, so neither is read.
  importCertificate("1", CLOUDFLARE_ORIGIN);
  const selfSigned = await act<PanelTweaksState>(["state"]);
  expect(selfSigned.sites.find((site) => site.domain === "shop.example.com")!.certificate)
    .toEqual({ type: "1", expiresAt: "2041-02-07 10:00:00" });
});

test("an unreadable certificate falls back to the panel's own name", async () => {
  importCertificate("3", "-----BEGIN CERTIFICATE-----\nnonsense\n-----END CERTIFICATE-----");
  const state = await act<PanelTweaksState>(["state"]);
  expect(state.sites.find((site) => site.domain === "shop.example.com")!.certificate)
    .toEqual({ type: "3", expiresAt: "2041-02-07 10:00:00" });
});

// A table can predate one of its columns as easily as a database can predate a
// table, and one missing column must not cost the whole site list.
test("a panel that stores no certificate still lists its sites", async () => {
  const db = new Database(join(panelRoot(), "panel.sq3"));
  db.exec(`
    DROP TABLE certificate;
    CREATE TABLE certificate (id INTEGER PRIMARY KEY, site_id INTEGER, type TEXT, expires_at TEXT);
    INSERT INTO certificate VALUES (7, 1, '3', '2026-12-01 09:00:00');
  `);
  db.close();
  const state = await act<PanelTweaksState>(["state"]);
  expect(state.sites.find((site) => site.domain === "shop.example.com")!.certificate)
    .toEqual({ type: "3", expiresAt: "2026-12-01 09:00:00" });
});

// CloudPanel's own column prints the site type uppercased, so a reverse proxy
// reads as REVERSE-PROXY and a WordPress as PHP. The application it recorded is
// the more useful of the two, once the two run-together names are spaced out.
test("the applications CloudPanel records are named the way they are spelled", () => {
  expect(applicationLabel("ReverseProxy", "reverse-proxy")).toBe("Reverse Proxy");
  expect(applicationLabel("Nodejs", "nodejs")).toBe("Node.js");
  expect(applicationLabel("WooCommerce", "php")).toBe("WooCommerce");
  // An operator's own vhost template is a name this cannot know; it is printed
  // as they wrote it, and a site with no application falls back to its type.
  expect(applicationLabel("Acme Intranet", "php")).toBe("Acme Intranet");
  expect(applicationLabel("", "static")).toBe("static");
});

test("data switches take effect at request time and template switches reconcile", async () => {
  const sites = await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ diskUsage: true }) });
  expect(sites.tweaks.diskUsage).toBe(true);
  expect(sites.reinject).toBe(false);

  const theme = await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ deviceTheme: false }) });
  expect(theme.reinject).toBe(true);
  // The one that moved is saved beside the one that moved before it.
  expect(theme.tweaks).toEqual({ ...DEFAULT_TWEAKS, diskUsage: true, deviceTheme: false });
});

test("a switch still moves while a disk measurement runs", async () => {
  const paths = options().paths!;
  const result = await withFileLock(paths.scanLockFile!, 1, "scan locked", () =>
    act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ actionMenu: false }) }));
  expect(result.tweaks.actionMenu).toBe(false);
});

test("automatic SSL is opt-in, persisted independently of the site table, and reconciled", async () => {
  expect((await act<PanelTweaksState>(["state"])).tweaks.autoSsl).toBe(false);
  const on = await act<SetTweaksResult>(["set-tweaks"], {
    input: JSON.stringify({ autoSsl: true, sitesTable: false }),
  });
  expect(on.reinject).toBe(true);
  expect((await act<PanelTweaksState>(["state"])).tweaks.autoSsl).toBe(true);
  const unchanged = await act<SetTweaksResult>(["set-tweaks"], { input: '{"autoSsl":true}' });
  expect(unchanged.reinject).toBe(false);
  const off = await act<SetTweaksResult>(["set-tweaks"], { input: '{"autoSsl":false}' });
  expect(off.reinject).toBe(true);
  await expect(act(["set-tweaks"], { input: '{"autoSsl":"yes"}' })).rejects.toThrow("must be true or false");
});

test("measured sizes cannot outlive the sites table it belongs to", async () => {
  await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ diskUsage: true }) });
  const off = await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ sitesTable: false }) });
  expect(off.tweaks.diskUsage).toBe(false);
  // The toolbar and the hidden columns are in the template, so it is rendered again.
  expect(off.reinject).toBe(true);

  const asked = await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ diskUsage: true }) });
  expect(asked.tweaks.diskUsage).toBe(false);

  const back = await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ sitesTable: true }) });
  expect(back.tweaks.diskUsage).toBe(false);
});

// The injected script runs on a page every panel user sees, so the state it
// reads is narrowed to the rows CloudPanel would have drawn for that user.
test("a named panel user is answered with their own sites and no others", async () => {
  const all = await act<PanelTweaksState>(["state"]);
  expect(all.sites.map((site) => site.domain)).toEqual(["docs.example.com", "shop.example.com"]);

  const mine = await act<PanelTweaksState>(["state", "--as-user=shopkeeper"]);
  expect(mine.sites.map((site) => site.domain)).toEqual(["shop.example.com"]);
  // The switches are the box owner's, and are the same answer for everyone.
  expect(mine.tweaks).toEqual(all.tweaks);

  // The two roles CloudPanel does not narrow.
  for (const user of ["boss", "manager"]) {
    const every = await act<PanelTweaksState>(["state", `--as-user=${user}`]);
    expect(every.sites.map((site) => site.domain)).toEqual(["docs.example.com", "shop.example.com"]);
  }

  // Deactivated, and a name that is nobody: both are shown nothing rather than
  // everything, because a session outlives the status change that ended it.
  for (const user of ["gone", "ghost"]) {
    const none = await act<PanelTweaksState>(["state", `--as-user=${user}`]);
    expect(none.sites).toEqual([]);
  }

  await expect(act(["state", "--as-user=not a name"])).rejects.toThrow("not a valid panel user name");
  await expect(act(["scan", "--as-user=boss"])).rejects.toThrow("takes no --as-user");
});

// Redirects' stand-ins are hidden from the table; only an administrator is
// pointed at Redirects, and only while it is enabled.
test("a stand-in is marked, and only an administrator is given the link to Redirects", async () => {
  writeFileSync(join(panelRoot(), "standins.json"), JSON.stringify({
    "docs.example.com": { siteUser: "docs", siteId: 2, createdAt: 0 },
    "shop.example.com": { siteUser: "someone-else", siteId: 1, createdAt: 0 },
  }), { mode: 0o600 });
  const before = await act<PanelTweaksState>(["state"]);
  expect(before.sites.map((site) => [site.domain, site.standIn ?? false])).toEqual([
    ["docs.example.com", true], ["shop.example.com", false],
  ]);
  expect(before.redirectsUrl).toBeNull();

  writeFileSync(join(panelRoot(), "redirects.conf"), "");
  expect((await act<PanelTweaksState>(["state"])).redirectsUrl).toBe("/addons/redirects/");
  const manager = await act<PanelTweaksState>(["state", "--as-user=manager"]);
  expect(manager.sites.find((site) => site.domain === "docs.example.com")?.standIn).toBe(true);
  expect(manager.redirectsUrl).toBeNull();
});

test("the table hides stand-ins and counts them in a link only an administrator gets", () => {
  const snippet = sites({ sitesTable: true });
  expect(snippet).toContain('<a class="form-control clp-tweaks-redirects" id="clp-tweaks-redirects" hidden></a>');
  const control = {
    hidden: true, textContent: "", title: "", href: null as string | null,
    setAttribute(_name: string, value: string) { this.href = value; },
    removeAttribute() { this.href = null; },
  };
  const paintRedirects = new Function(
    "document", `${snippetFunction(snippet, "isStandIn")}\n${snippetFunction(snippet, "paintRedirects")}\nreturn paintRedirects;`,
  )({ getElementById: () => control });
  const rows = [{ site: { standIn: true } }, { site: {} }, { site: null }, { site: { standIn: true } }];
  expect(paintRedirects(rows, "/addons/redirects/")).toBe(2);
  expect(control).toMatchObject({ hidden: false, textContent: "Redirects (2)", href: "/addons/redirects/" });
  expect(paintRedirects(rows, null)).toBe(2);
  expect(control.href).toBeNull();
  expect(paintRedirects([{ site: {} }], null)).toBe(0);
  expect(control.hidden).toBe(true);
});

test("a request that names no tweak, or names one with the wrong type, is refused", async () => {
  await expect(act(["set-tweaks"], { input: "{}" })).rejects.toThrow("no tweak was named");
  await expect(act(["set-tweaks"], { input: '{"diskUsage":"yes"}' })).rejects.toThrow("must be true or false");
  await expect(act(["set-tweaks"], { input: "not json" })).rejects.toThrow("must be JSON");
});

test("the sweep measures every site's home and its databases, and caches the answer", async () => {
  await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ diskUsage: true }) });
  mkdirSync(join(panelRoot(), "mysql", "shopdb"), { recursive: true });
  const asked: string[][] = [];
  const progress: { completed: number; total: number; site: string }[] = [];
  const result = await act<ScanResult>(["scan"], {
    onProgress: (event) => progress.push(event),
    run: (command, args) => {
      asked.push([command, ...args]);
      const path = args[args.length - 1] ?? "";
      const bytes = path.includes("mysql") ? 2048 : 4096;
      return { ok: true, stdout: `${bytes}\t${path}\n`, stderr: "", exitCode: 0 };
    },
  });
  expect(result.measured).toBe(2);
  expect(result.skipped).toBe(0);
  // The database directory is measured for the site that has one, and only for
  // that site: three `du` calls across two sites.
  expect(asked).toHaveLength(3);
  expect(progress.map(({ completed, total, site }) => ({ completed, total, site }))).toEqual([
    { completed: 0, total: 2, site: "docs.example.com" },
    { completed: 1, total: 2, site: "shop.example.com" },
  ]);

  const state = await act<PanelTweaksState>(["state"]);
  const shop = state.sites.find((site) => site.domain === "shop.example.com")!;
  expect(shop.disk).toEqual({ bytes: 4096, databaseBytes: 2048, measuredAt: result.measuredAt });
  const docs = state.sites.find((site) => site.domain === "docs.example.com")!;
  expect(docs.disk?.databaseBytes).toBe(0);
});

test("repair queues a sweep about every six hours, and never walks the disk itself", async () => {
  let measurements = 0;
  let queued = 0;
  const at = (iso: string) => options({
    now: () => new Date(iso),
    queueSweep: () => { queued++; return true; },
    run: () => {
      measurements++;
      return { ok: true, stdout: "512\t/x\n", stderr: "", exitCode: 0 };
    },
  });
  await panelTweaksUpkeep(at("2026-09-20T00:00:00Z"));
  expect(queued).toBe(0);
  await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ diskUsage: true }) });

  await panelTweaksUpkeep(at("2026-09-20T00:00:00Z"));
  expect([queued, measurements]).toEqual([1, 0]);
  expect(await act<ScanResult>(["scan"], at("2026-09-20T00:00:00Z"))).toMatchObject({ measured: 2 });
  expect(measurements).toBe(2);
  await panelTweaksUpkeep(at("2026-09-20T05:59:59Z"));
  expect(queued).toBe(1);
  await panelTweaksUpkeep(at("2026-09-20T06:00:00Z"));
  expect(queued).toBe(2);
});

test("a queued sweep does nothing once the switch is off", async () => {
  await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ diskUsage: false }) });
  expect(await act<ScanResult | null>(["scan"], { run: () => { throw new Error("measured"); } })).toBeNull();
});

const UNIT_OK = { ok: true, stdout: "", stderr: "" };
const du = (bytes: number) => () => ({ ok: true, stdout: `${bytes}\t/x\n`, stderr: "", exitCode: 0 });

test("Measure now records a background job, and pressing it again follows that one", async () => {
  const units: { addon: string; id: string; actionBinary: string }[] = [];
  const startJob = (unit: { addon: string; id: string; actionBinary: string }) => { units.push(unit); return UNIT_OK; };
  const first = await act<MeasureStarted>(["measure"], { startJob });
  expect(first.attached).toBe(false);
  expect(first.job.state).toBe("queued");
  expect(units).toEqual([expect.objectContaining({ addon: "panel-tweaks", id: first.job.id, actionBinary: "/usr/local/bin/clp-addons" })]);

  const again = await act<MeasureStarted>(["measure"], { startJob });
  expect(again).toEqual({ job: expect.objectContaining({ id: first.job.id }), attached: true });
  expect(units).toHaveLength(1);

  // The administrator's page draws it; a narrowed reader is not told which site it is on.
  expect((await act<PanelTweaksState>(["state"])).measuring?.id).toBe(first.job.id);
  expect((await act<PanelTweaksState>(["state", "--as-user=shopkeeper"])).measuring).toBeNull();
  expect((await act<{ job: MeasureJobView }>(["job", `--job=${first.job.id}`])).job.id).toBe(first.job.id);
});

test("a measurement systemd refuses to start is recorded as failed", async () => {
  await expect(act(["measure"], { startJob: () => ({ ok: false, stdout: "", stderr: "no bus" }) }))
    .rejects.toThrow("systemd-run refused to start the job: no bus");
  expect((await act<PanelTweaksState>(["state"])).measuring).toBeNull();
});

test("the job measures every site, recording which one it is on", async () => {
  const { job } = await act<MeasureStarted>(["measure"], { startJob: () => UNIT_OK });
  const dir = jobDir(options().paths!.jobsDir!, job.id);
  const steps: string[] = [];
  const done = await act<MeasureJobView>(["run", "--job", job.id], {
    run: (command, args) => {
      steps.push(jobGet(dir, "step"));
      return du(4096)();
    },
  });
  expect(steps).toEqual(["Measuring 1 of 2: docs.example.com", "Measuring 2 of 2: shop.example.com"]);
  expect(done).toEqual(expect.objectContaining({ state: "done", completed: 2, total: 2, site: "", step: "Finished" }));
  expect(done.result).toEqual({ measured: 2, skipped: 0, measuredAt: expect.any(String) });
  expect((await act<PanelTweaksState>(["state"])).diskMeasuredAt).toBe(done.result!.measuredAt);
  // A job runs once.
  await expect(act(["run", "--job", job.id])).rejects.toThrow("the job is already done");
  await expect(act(["run", "--job=20260101T000000Z-abcdef"])).rejects.toThrow("no such job");
  await expect(act(["run", "--job=../x"])).rejects.toThrow("a job takes exactly --job=<id>");
});

test("a measurement waits for a scheduled sweep, and that sweep's answer is its own", async () => {
  const { job } = await act<MeasureStarted>(["measure"], { startJob: () => UNIT_OK });
  const paths = options().paths!;
  const dir = jobDir(paths.jobsDir!, job.id);
  let measured = 0;
  const running = await withFileLock(paths.scanLockFile!, 1, "scan locked", async () => {
    const run = act<MeasureJobView>(["run", `--job=${job.id}`], { run: () => { measured++; return du(1)(); } });
    while (jobGet(dir, "step") !== "Waiting for the scheduled measurement to finish") await Bun.sleep(10);
    // The sweep that held the lock finishes and writes its answer.
    mkdirSync(join(panelRoot(), "state"), { recursive: true });
    writeFileSync(paths.diskFile!, JSON.stringify({
      version: 1, measuredAt: "2026-09-20T12:00:00.000Z", skipped: 1,
      sites: { "shop.example.com": { bytes: 9, databaseBytes: 0, measuredAt: "2026-09-20T12:00:00.000Z" } },
    }), { mode: 0o600 });
    // Wrapped, or the lock would be held until the run it is holding up ends.
    return { run };
  });
  const done = await running.run;
  expect(measured).toBe(0);
  expect(done.result).toEqual({ measured: 1, skipped: 1, measuredAt: "2026-09-20T12:00:00.000Z" });
});

test("the scheduled sweep leaves the disk to a measurement an operator started", async () => {
  await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ diskUsage: true }) });
  const { job } = await act<MeasureStarted>(["measure"], { startJob: () => UNIT_OK });
  let measurements = 0;
  const sweep = { run: () => { measurements++; return du(1)(); } };
  expect(await act<ScanResult | null>(["scan"], sweep)).toBeNull();
  jobSet(jobDir(options().paths!.jobsDir!, job.id), "state", "done");
  expect(await act<ScanResult>(["scan"], sweep)).toMatchObject({ measured: 2 });
  expect(measurements).toBe(2);
});

test("the page starts and follows a measurement through the gateway's job verbs only", async () => {
  expect(webVerb("panel-tweaks", "scan")).toBeNull();

  const original = { measure: panelTweaksService.measure, getJob: panelTweaksService.getJob };
  const token = "panel-tweaks-test-token";
  const headers = {
    host: "panel.example:8443",
    origin: "https://panel.example:8443",
    cookie: `clp_addons_csrf=${token}`,
    "x-clp-addons-csrf": token,
  };
  const job = {
    id: "20260920T150000Z-abcdef", state: "running", step: "Measuring 12 of 40: one.example.com", error: "",
    createdAt: "", startedAt: "", finishedAt: "", completed: 11, total: 40, site: "one.example.com", result: null,
  };
  try {
    panelTweaksService.measure = async () => ({ ok: true, data: { job, attached: true } });
    panelTweaksService.getJob = async (id) => ({ ok: true, data: { job: { ...job, id }, log: "" } });
    const started = await handlePanelTweaks(
      new Request("https://panel.example:8443/addons/panel-tweaks/api/measure", { method: "POST", headers }), "/api/measure", null);
    expect(await started.json()).toEqual({ ok: true, data: { job, attached: true } });
    const polled = await handlePanelTweaks(
      new Request(`https://panel.example:8443/addons/panel-tweaks/api/jobs/${job.id}`, { headers }), `/api/jobs/${job.id}`, null);
    expect(((await polled.json()) as { data: { job: { completed: number } } }).data.job.completed).toBe(11);
    const gone = await handlePanelTweaks(
      new Request("https://panel.example:8443/addons/panel-tweaks/api/scan", { method: "POST", headers }), "/api/scan", null);
    expect(gone.status).toBe(404);
  } finally {
    Object.assign(panelTweaksService, original);
  }
});

test("Theme & Branding is one card: its parts under its switch, the pictures in place and the texts in windows", () => {
  const page = panelTweaksDashboardView({ tweaks: { ...DEFAULT_TWEAKS, branding: true }, diskMeasuredAt: "", measuring: null, redirectsUrl: null, sites: [] },
    { ...DEFAULT_BRANDING, customCss: true, css: "a > b { color: red }", footerHtml: "<li>Us</li>", logos: { ...DEFAULT_BRANDING.logos, headerDark: `${"a".repeat(64)}.png` } });
  const card = page.slice(page.indexOf('id="pt-branding"'));
  for (const key of ["customLogo", "customCss", "showFooter"]) expect(card).toContain(`<li class="setting is-sub" id="tweak-${key}">`);
  expect(card).toMatch(/data-setting="customCss" onchange="setBrandingSwitch\(this\)" checked/);
  const tiles = [...card.matchAll(/<li class="branding-tile[\s\S]*?<\/li>/g)].map((match) => match[0]);
  expect(tiles.map((tile) => /data-slot="(\w+)"/.exec(tile)![1]!)).toEqual(Object.keys(DEFAULT_BRANDING.logos));
  // Reset is for a picture that is there, and the favicon takes ICO where the others take JPG.
  expect(tiles.map((tile) => / hidden>Reset/.test(tile))).toEqual([true, false, true, true, true]);
  expect(tiles.map((tile) => tile.includes("image/x-icon"))).toEqual([false, false, false, false, true]);
  expect(tiles.map((tile) => tile.includes("image/jpeg"))).toEqual([true, true, true, true, false]);
  for (const [id, name, value] of [["branding-css", "css", "a &gt; b { color: red }"], ["branding-footer", "footerHtml", "&lt;li&gt;Us&lt;/li&gt;"]] as const) {
    expect(card).toContain(`openDialog('${id}')`);
    const dialog = card.slice(card.indexOf(`<dialog id="${id}"`));
    expect(dialog).toContain(`<textarea name="${name}"`);
    expect(dialog).toContain(`>${value}</textarea>`);
  }
});

test("a running measurement is drawn in its row, and the page follows it", () => {
  const measuring = panelTweaksDashboardView({
    tweaks: { ...DEFAULT_TWEAKS, diskUsage: true }, diskMeasuredAt: "", sites: [], redirectsUrl: null,
    measuring: {
      id: "20260920T150000Z-abcdef", state: "running", step: "", error: "", createdAt: "", startedAt: "", finishedAt: "",
      completed: 11, total: 40, site: "one.example.com", result: null,
    },
  });
  expect(measuring).toContain('<span class="pt-measured" hidden>');
  expect(measuring).toContain('data-job="20260920T150000Z-abcdef"');
  expect(measuring).toContain("<strong>Measuring</strong><span class=\"job-progress-step hint\">12 of 40: one.example.com</span>");
  expect(measuring).toContain('<progress class="job-progress-bar" max="40" value="11">');
  expect(measuring).toContain('disabled>Measuring…</button>');
  const idle = panelTweaksDashboardView({ tweaks: { ...DEFAULT_TWEAKS, diskUsage: true }, diskMeasuredAt: "", sites: [], measuring: null, redirectsUrl: null });
  expect(idle).toContain('<div class="job-progress" data-job="" role="status" hidden>');
  expect(panelTweaksLayout("Panel Tweaks", idle, { admin: true })).toContain("followJobProgress(measurementFinished);");
});

test("a site whose account has gone is skipped rather than guessed at", async () => {
  await act<SetTweaksResult>(["set-tweaks"], { input: JSON.stringify({ diskUsage: true }) });
  writeFileSync(join(panelRoot(), "passwd"), `shop:x:${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}::${join(panelRoot(), "home", "shop")}:/bin/sh\n`);
  const result = await act<ScanResult>(["scan"], {
    run: () => ({ ok: true, stdout: "512\t/x\n", stderr: "", exitCode: 0 }),
  });
  expect(result.measured).toBe(1);
  expect(result.skipped).toBe(1);
});

test("an unknown verb, a stray argument and a non-root caller are all refused", async () => {
  await expect(act(["sweep"])).rejects.toThrow("unknown panel tweaks verb");
  await expect(act(["state", "--domain=shop.example.com"])).rejects.toThrow("unexpected argument");
  await expect(act(["state", "--all"])).rejects.toThrow("unexpected argument");
  await expect(executePanelTweaksAction(["state"], { ...options(), processUid: 1000 }))
    .rejects.toThrow("must run as root");
});

// /api/tweaks saves the switch and then writes the panel's templates. When only
// the second half fails it answers 500 with the saved state attached, so putting
// the switch back would show the operator the opposite of what is stored.
test("a tweak that saved but could not be reinjected keeps its switch", () => {
  const source = readFileSync(join(import.meta.dir, "../addons/panel-tweaks/app/views.client.js"), "utf-8");
  const load = (thrown: Error) => {
    const input = { checked: true, disabled: false, dataset: { setting: "actionMenu" } };
    const factory = new Function("document", "window", "CLP_BASE", "call", "busy", "notify", "clearNotice",
      "followJobProgress", "paintJobProgress", `${source}\nreturn { setTweak };`);
    const client = factory(
      { getElementById: () => null, querySelectorAll: () => [] },
      { matchMedia: () => ({ matches: false, addEventListener: () => {} }) },
      "/addons/panel-tweaks",
      async () => { throw thrown; },
      () => {}, () => {}, () => {}, () => {}, () => {},
    );
    return { input, run: () => client.setTweak(input) };
  };

  const saved: Error & { data?: unknown } = new Error("nginx could not be reloaded");
  saved.data = { reinject: true };
  const a = load(saved);
  return a.run().then(() => {
    // Saved: the switch stays where the operator put it.
    expect(a.input.checked).toBe(true);
    const b = load(new Error("that is not a tweak"));
    return b.run().then(() => {
      // Rejected outright: nothing was stored, so the switch goes back.
      expect(b.input.checked).toBe(false);
    });
  });
});

// A route that saved a change and then failed at something after it answers
// with the state it did reach. `call` rejects, so that state is only knowable
// from the error, and the Panel Tweaks switch reads it to decide whether to
