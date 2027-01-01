import { expect, test } from "bun:test";
import { BASE_CLIENT_JS, FLEET_ROW_SELECTION_JS, SITE_TABLE_JS, tableHeadHtml, THEME_INIT_JS } from "../lib/app-ui";
import APP_UI_JS from "../lib/assets/app-ui.client.js" with { type: "text" };

/** The selection alone, on a page that leaves the address alone; `picked()` is the count it hands to the script that draws it. */
const SELECTION_JS = `const CLP_MOUNT = CLP_ROOT;\nlet count = null; const picked = () => count; function paintPicking(chosen) { count = chosen; }\n${FLEET_ROW_SELECTION_JS}`;

// A phone shows ten sites of a long list until Show all; Select all and the
// bulk actions still reach every site the search leaves, not only those ten.
test("on a phone, Select all reaches the sites past the ten-site cut and search still deselects", () => {
  const el = (over: Record<string, unknown> = {}) => ({ textContent: "", dataset: {}, disabled: false, checked: false, indeterminate: false, hidden: false, ...over });
  const more = { ...el(), querySelector: () => el() };
  const find = el({ value: "" }) as ReturnType<typeof el> & { value: string };
  const byId: Record<string, unknown> = { "select-all-btn": el(), "fleet-find": find, "fleet-more": more };
  const rows = Array.from({ length: 14 }, (_, index) => {
    const box = el();
    const attributes = new Map<string, string>();
    return {
      box,
      hidden: false,
      dataset: { domain: `site${index}.test` },
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
      hasAttribute: (name: string) => attributes.has(name),
      toggleAttribute: (name: string, on: boolean) => { if (on) attributes.set(name, ""); else attributes.delete(name); },
      querySelector: (sel: string) => sel === ".site-checkbox" ? box : null,
    };
  });
  const root = {
    getElementById: (id: string) => byId[id] ?? null,
    querySelector: () => null,
    querySelectorAll: (sel: string) => sel === "tr[data-domain]" ? rows : [],
  };
  const window = { matchMedia: () => ({ matches: true, addEventListener: () => {} }) };
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const client = new Function("CLP_ROOT", "window", "plural", `${SELECTION_JS}\nreturn { toggleAllSites, filterFleet, paintFleetSelection, picked };`)(root, window, plural);

  expect(rows.filter((row) => row.hidden).length).toBe(4);
  expect(more.hidden).toBe(false);
  client.toggleAllSites();
  expect(rows.every((row) => row.box.checked)).toBe(true);
  expect(client.picked()).toBe(14);

  find.value = "site1";
  client.filterFleet();
  // site1, site10 to site13 match; the rest leave the list and the selection.
  expect(rows.filter((row) => row.box.checked).map((row) => row.dataset.domain))
    .toEqual(["site1.test", "site10.test", "site11.test", "site12.test", "site13.test"]);

  // A site that cannot be selected does not keep Select all from turning into Deselect all.
  rows[13]!.box.disabled = true;
  rows[13]!.box.checked = false;
  client.paintFleetSelection();
  expect([client.picked(), (byId["select-all-btn"] as { textContent: string }).textContent]).toEqual([4, "Deselect all"]);
  client.toggleAllSites();
  expect(rows.some((row) => row.box.checked)).toBe(false);
});

test("a page without the Show all button shows every site on a phone", () => {
  const el = () => ({ textContent: "", dataset: {}, disabled: false, checked: false, hidden: false });
  const byId: Record<string, unknown> = { "fleet-find": { ...el(), value: "" } };
  const rows = Array.from({ length: 14 }, (_, index) => ({
    hidden: false,
    dataset: { domain: `site${index}.test` },
    setAttribute: () => {},
    hasAttribute: () => false,
    toggleAttribute: () => {},
    querySelector: () => el(),
  }));
  const root = {
    getElementById: (id: string) => byId[id] ?? null,
    querySelector: () => null,
    querySelectorAll: (sel: string) => sel === "tr[data-domain]" ? rows : [],
  };
  const window = { matchMedia: () => ({ matches: true, addEventListener: () => {} }) };
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  new Function("CLP_ROOT", "window", "plural", SELECTION_JS)(root, window, plural);
  expect(rows.some((row) => row.hidden)).toBe(false);
});

test("a search keystroke leaves the rows in their order; anything else sorts them again", () => {
  const el = () => ({ textContent: "", dataset: {}, disabled: false, checked: false, hidden: false });
  const find = { ...el(), value: "" };
  const byId: Record<string, unknown> = { "fleet-find": find };
  let moved = 0;
  const parent = { appendChild: () => { moved++; } };
  const rows = ["site10.test", "site2.test"].map((domain) => ({
    hidden: false, dataset: { domain }, parentNode: parent,
    setAttribute: () => {}, removeAttribute: () => {}, hasAttribute: () => false, toggleAttribute: () => {}, querySelector: () => null,
  }));
  const head = { dataset: { sort: "domain" }, setAttribute: () => {}, cellIndex: 0 };
  const root = {
    getElementById: (id: string) => byId[id] ?? null,
    querySelector: () => null,
    querySelectorAll: (sel: string) => sel === "tr[data-domain]" ? rows : sel.includes("th[data-sort]") ? [head] : [],
  };
  const window = { matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
  const client = new Function("CLP_ROOT", "window", "plural", `${SELECTION_JS}\nreturn { filterFleet, sortFleetBy };`)(root, window, String);
  client.sortFleetBy("domain");
  expect(moved).toBe(2);
  for (const value of ["s", "si", "site2"]) {
    find.value = value;
    client.filterFleet();
  }
  expect(moved).toBe(2);
  expect(rows.map((row) => row.hidden)).toEqual([true, false]);
  // A repaint puts new rows in the markup and filters them with the search as it was.
  client.filterFleet();
  expect(moved).toBe(4);
});

test("a repaint that removes #fleet-find while a search is active still sorts and wires headers", () => {
  const el = () => ({ textContent: "", dataset: {}, disabled: false, checked: false, hidden: false });
  const find = { ...el(), value: "" };
  const byId: Record<string, unknown> = { "fleet-find": find };
  let moved = 0;
  const parent = { appendChild: () => { moved++; } };
  const rows = ["site10.test", "site2.test"].map((domain) => ({
    hidden: false, dataset: { domain }, parentNode: parent,
    setAttribute: () => {}, removeAttribute: () => {}, hasAttribute: () => false, toggleAttribute: () => {}, querySelector: () => null,
  }));
  let head: Record<string, unknown> = { dataset: { sort: "domain" }, setAttribute: () => {}, cellIndex: 0 };
  const root = {
    getElementById: (id: string) => byId[id] ?? null,
    querySelector: () => null,
    querySelectorAll: (sel: string) => sel === "tr[data-domain]" ? rows : sel.includes("th[data-sort]") ? [head] : [],
  };
  const window = { matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
  const client = new Function("CLP_ROOT", "window", "plural", `${SELECTION_JS}\nreturn { filterFleet, sortFleetBy };`)(root, window, String);
  client.sortFleetBy("domain");
  expect(moved).toBe(2);
  find.value = "site2";
  client.filterFleet();
  expect(moved).toBe(2);
  // Repaint drops to <=5 rows (no #fleet-find) with a fresh <th> element.
  delete byId["fleet-find"];
  head = { dataset: { sort: "domain" }, setAttribute: () => {}, cellIndex: 0 };
  client.filterFleet();
  expect(moved).toBe(4);
  expect(typeof head.onclick).toBe("function");
  expect(typeof head.onkeydown).toBe("function");
  expect(head.tabIndex).toBe(0);
});

test("only a row a click can tick is selectable, also while busy holds the checkboxes", () => {
  const row = (box: { checked: boolean; disabled: boolean; dataset?: { clpHeld?: string } } | null) => {
    const attributes: Record<string, string> = { "aria-selected": "false" };
    return {
      attributes, box, hidden: false, hasAttribute: () => false, querySelector: () => box,
      setAttribute: (name: string, value: string) => { attributes[name] = value; },
      removeAttribute: (name: string) => { delete attributes[name]; },
    };
  };
  const rows = [
    row({ checked: false, disabled: false }),
    row({ checked: true, disabled: false }),
    row({ checked: false, disabled: true, dataset: { clpHeld: "0" } }),
    row({ checked: true, disabled: true, dataset: { clpHeld: "0" } }),
    row({ checked: false, disabled: true, dataset: { clpHeld: "1" } }),
    row({ checked: false, disabled: true }),
    row(null),
  ];
  const root = { querySelectorAll: () => [], getElementById: () => null };
  const paint = new Function("CLP_ROOT", `${SELECTION_JS}\nreturn paintFleetSelection;`)(root);
  paint(rows);
  expect(rows.map((each) => each.attributes["aria-selected"])).toEqual(["false", "true", "false", "true", undefined, undefined, undefined]);

  rows[5]!.box!.disabled = false;
  paint(rows);
  expect(rows[5]!.attributes).toEqual({ "aria-selected": "false" });
});

test("a search while a request is running does not switch the bulk buttons back on", () => {
  const el = (over: Record<string, unknown> = {}) => ({ textContent: "", dataset: {} as Record<string, string>, disabled: false, checked: false, hidden: false, ...over });
  const box = el({ checked: true, disabled: true, dataset: { clpHeld: "0" } });
  const bulk = el({ disabled: true, dataset: { clpHeld: "0" } });
  const all = el({ disabled: true, dataset: { clpHeld: "0" } });
  const find = el({ value: "shop" });
  const byId: Record<string, unknown> = { "select-all-btn": all, "fleet-find": find };
  const row = {
    hidden: false, dataset: { domain: "shop.test" }, setAttribute() {}, removeAttribute() {}, toggleAttribute() {},
    hasAttribute: () => false, querySelector: () => box,
  };
  const root = {
    getElementById: (id: string) => byId[id] ?? null, querySelector: () => null,
    querySelectorAll: (sel: string) => sel === "tr[data-domain]" ? [row] : sel === "[data-needs-selection]" ? [bulk] : [],
  };
  const window = { matchMedia: () => ({ matches: false, addEventListener() {} }) };
  const client = new Function("CLP_ROOT", "window", "plural", `${SELECTION_JS}\nreturn { filterFleet, picked };`)(root, window, String);
  expect([bulk.disabled, all.disabled]).toEqual([true, true]);
  expect(client.picked()).toBe(1);
  (find as { value?: string }).value = "blog";
  client.filterFleet();
  // What they go back to when the request ends: nothing is ticked or listed any more.
  expect([bulk.disabled, bulk.dataset.clpHeld, all.disabled, all.dataset.clpHeld]).toEqual([true, "1", true, "1"]);
});

test("Select starts picking, a click on a row picks it or else opens it, and Escape stops", () => {
  const el = (over: Record<string, unknown> = {}) => ({ textContent: "", dataset: {} as Record<string, string>, disabled: false, checked: false, hidden: false, focused: 0, focus() { this.focused++; }, ...over });
  let opened = "";
  const rows = ["a.test", "b.test"].map((domain) => {
    const box = { ...el(), click() { this.checked = !this.checked; client.paintFleetSelection(); } };
    const open = { tabIndex: 0, click: () => { opened = domain; } };
    const attributes = new Map<string, string>();
    return {
      box, open, attributes, hidden: false, dataset: { domain }, querySelectorAll: () => [open], closest: () => card.has("is-picking") ? card : null,
      setAttribute: (name: string, value: string) => attributes.set(name, value), removeAttribute: (name: string) => attributes.delete(name), hasAttribute: (name: string) => attributes.has(name),
      querySelector: (selector: string) => selector === ".line-open" ? open : box,
    };
  });
  const start = el();
  const parts: Record<string, ReturnType<typeof el>> = { ".pick-idle": el(), ".pick-count": el(), '[role="status"]': el() };
  const basket = { ...el(), style: { setProperty: () => {} }, querySelector: (selector: string) => parts[selector] };
  const card = new Set<string>();
  const head = {
    querySelector: (selector: string) => selector === ".pick-basket" ? basket : parts[selector],
    closest: () => ({ classList: { toggle: (name: string, on: boolean) => on ? card.add(name) : card.delete(name) } }),
  };
  const heard: Record<string, (event: unknown) => void> = {};
  const listen = (type: string, handler: (event: unknown) => void) => { heard[type] = handler; };
  const root = {
    addEventListener: listen, getElementById: (id: string) => id === "pick-start" ? start : null,
    querySelector: (selector: string) => selector.startsWith(".lines-head") ? head : null, querySelectorAll: (selector: string) => selector === "tr[data-domain]" ? rows : [],
  };
  const document = { addEventListener: listen, body: { style: { paddingBottom: "" } } };
  const client = new Function("CLP_ROOT", "document", "window", "plural", "Element", `const CLP_MOUNT = CLP_ROOT;\n${SITE_TABLE_JS}\nreturn { setPicking, paintFleetSelection };`)(root, document, { getSelection: () => "" }, String, Object);
  const click = (row: unknown, control: unknown = null) => heard.click!({ target: { closest: (selector: string) => selector.startsWith(".line-table") ? row : control } });

  expect([basket.hidden, card.size, start.disabled]).toEqual([true, 0, false]);
  click(rows[0], {});
  expect(opened).toBe("");
  click(rows[0]);
  expect([opened, rows[0]!.box.checked]).toEqual(["a.test", false]);

  opened = "";
  client.setPicking(true);
  expect([basket.hidden, parts[".pick-idle"]!.hidden, card.has("is-picking"), rows[0]!.box.focused]).toEqual([false, true, true, 1]);
  expect(parts[".pick-count"]!.textContent).toBe("0 selected");
  click(rows[1]);
  expect([opened, parts['[role="status"]']!.textContent, rows[1]!.attributes.get("aria-selected")]).toEqual(["", "1 selected", "true"]);
  // Of a row, the keyboard stops at the checkbox alone.
  expect([rows[1]!.attributes.has("tabindex"), rows[1]!.open.tabIndex]).toEqual([false, -1]);

  heard.keydown!({ key: "Escape", composedPath: () => [{ matches: () => false }] });
  expect([basket.hidden, rows[1]!.box.checked, card.size, start.focused]).toEqual([true, false, 0, 1]);
  // With no row to pick, Select would lead nowhere.
  rows.forEach((row) => { row.box.disabled = true; });
  client.paintFleetSelection();
  expect(start.disabled).toBe(true);
  expect(tableHeadHtml({ title: "Sites", count: 2, actions: "" })).toContain('<h2>Sites <span class="hint">2</span></h2>');
});

/** A list with a search, a "Type" and a "Status" filter and two columns, at `address`; `mounted` is inside CloudPanel's page. */
function listAt(address: string, options: { mounted?: boolean; typed?: string; refuses?: boolean } = {}) {
  const at = new URL(address, "https://panel.test");
  const location = { get pathname() { return at.pathname; }, get search() { return at.search; }, get hash() { return at.hash; } };
  const written: string[] = [];
  const history = {
    state: { kept: true },
    replaceState(state: unknown, _title: string, url: string) {
      if (options.refuses) throw new Error("SecurityError");
      expect(state).toBe(history.state);
      written.push(url);
      at.href = new URL(url, at).href;
    },
  };
  const rows = [["shop.test", "type-php live"], ["blog.test", "type-static down"], ["app.test", "type-php down"]].map(([domain, show]) => ({
    hidden: false, dataset: { domain: domain!, show: show! }, parentNode: { appendChild: (row: unknown) => { rows.push(...rows.splice(rows.indexOf(row as never), 1)); } },
    setAttribute() {}, removeAttribute() {}, hasAttribute: () => false, toggleAttribute() {}, querySelector: () => null, querySelectorAll: () => [],
  }));
  const boxes = [["type-php", "Type"], ["type-static", "Type"], ["down", "Status"]].map(([value, group]) =>
    ({ value: value!, checked: false, dataset: { group }, parentNode: { textContent: value! } }));
  const heads = ["domain", "status"].map((sort) => ({ dataset: { sort }, setAttribute() {}, cellIndex: 0 }));
  const find = { value: options.typed ?? "", dataset: {} };
  const root = {
    getElementById: (id: string) => id === "fleet-find" ? find : id === "fleet-show" ? { classList: { toggle() {} } } : null,
    querySelector: () => null,
    querySelectorAll: (sel: string) => sel === "tr[data-domain]" ? [...rows] : sel === "th[data-sort]" ? heads
      : sel === "#fleet-show input:checked" ? boxes.filter((box) => box.checked) : sel.startsWith("#fleet-show") ? boxes : [],
  };
  let popped = () => {};
  const window = {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (type: string, handler: () => void) => { if (type === "popstate") popped = handler; },
  };
  const client = new Function("CLP_ROOT", "CLP_MOUNT", "window", "plural", "location", "history",
    `function paintPicking() {}\n${FLEET_ROW_SELECTION_JS}\nreturn { filterFleet, sortFleetBy, pickFleetFilter, clearFleetFilters };`)(
    root, options.mounted ? root : undefined, window, String, location, history);
  return {
    ...client, find, written,
    address: () => at.pathname + at.search + at.hash,
    shown: () => rows.filter((row) => !row.hidden).map((row) => row.dataset.domain),
    type: (text: string) => { find.value = text; client.filterFleet(); },
    tick: (...values: string[]) => { for (const box of boxes) box.checked = values.includes(box.value); client.pickFleetFilter(); },
    go: (to: string) => { at.href = new URL(to, at).href; popped(); },
  };
}

test("search, filters and sort go in the address beside what is there, and defaults leave nothing", () => {
  const page = listAt("/addons/dns/?from=new%20site&many#sites");
  expect(page.written).toEqual([]);
  page.type(" Test ");
  expect(page.address()).toBe("/addons/dns/?from=new%20site&many&find=Test#sites");
  page.tick("type-php", "down");
  page.sortFleetBy("domain");
  page.sortFleetBy("domain");
  expect(page.address()).toBe("/addons/dns/?from=new%20site&many&find=Test&show=type-php&show=down&sort=-domain#sites");
  expect(page.shown()).toEqual(["app.test"]);

  // A repaint filters again without another write.
  const writes = page.written.length;
  page.filterFleet();
  expect(page.written.length).toBe(writes);

  page.type("");
  page.clearFleetFilters();
  expect(page.address()).toBe("/addons/dns/?from=new%20site&many&sort=-domain#sites");
  const plain = listAt("/addons/dns/#sites");
  plain.type("a");
  plain.type("");
  expect(plain.address()).toBe("/addons/dns/#sites");
});

test("the address opens the list it names, and what the page does not know is dropped", () => {
  const page = listAt("/addons/git/?find=TEST&show=type-php&sort=-domain");
  expect([page.find.value, page.shown(), page.written]).toEqual(["TEST", ["shop.test", "app.test"], []]);

  const odd = listAt("/addons/git/?domain=x&show=gone&sort=nope&show=down#a");
  expect([odd.shown(), odd.address()]).toEqual([["blog.test", "app.test"], "/addons/git/?domain=x&show=down#a"]);

  const word = "\u00fc & b=1 # +%";
  const typed = listAt("/addons/git/");
  typed.type(word);
  expect(listAt(typed.address()).find.value).toBe(word);

  // What was typed while the page loaded is searched for.
  expect(listAt("/addons/git/", { typed: "shop" }).address()).toBe("/addons/git/?find=shop");
});

test("Back and Forward between addresses of one page show the list of each, in its order", () => {
  const page = listAt("/addons/git/");
  page.sortFleetBy("domain");
  page.type("test");
  expect(page.shown()).toEqual(["app.test", "blog.test", "shop.test"]);
  page.go("/addons/git/#top");
  expect([page.find.value, page.shown(), page.address()]).toEqual(["", ["shop.test", "blog.test", "app.test"], "/addons/git/#top"]);
  page.go("/addons/git/?find=b&sort=-domain");
  expect([page.find.value, page.shown()]).toEqual(["b", ["blog.test"]]);
});

test("a page inside CloudPanel's own neither reads nor writes the address", () => {
  const page = listAt("/site/shop.test/settings?find=blog", { mounted: true });
  page.type("app");
  page.sortFleetBy("domain");
  expect([page.shown(), page.written]).toEqual([["app.test"], []]);
});

test("a list is still searched in a browser that refuses to change the address", () => {
  const page = listAt("/addons/git/", { refuses: true });
  page.type("blog");
  expect(page.shown()).toEqual(["blog.test"]);
});

test("a row's page leads back to the list it was opened from, once, and only from there", () => {
  const kept = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); },
  };
  /** Runs the script on a page, as one step of the browser's history. */
  const open = (link: unknown, step: { state: unknown }, mounted = false) => {
    const heard: ((event: unknown) => void)[] = [];
    const root = {
      addEventListener: (type: string, handler: (event: unknown) => void) => { if (type === "click") heard.push(handler); },
      getElementById: () => null, querySelector: (selector: string) => selector === "a[data-list-back]" ? link : null, querySelectorAll: () => [],
    };
    const location = { pathname: "/addons/maintenance/", search: "?find=shop&show=live", hash: "#sites" };
    const history = { get state() { return step.state; }, replaceState: (state: unknown) => { step.state = state; } };
    repainted = new Function("CLP_ROOT", "document", "window", "sessionStorage", "location", "history", `${mounted ? "const CLP_MOUNT = CLP_ROOT;\n" : ""}${SITE_TABLE_JS}\nreturn linkBackToList;`)(
      root, { addEventListener() {} }, { addEventListener() {} }, sessionStorage, location, history);
    return (keys = {}) => heard[0]!({ target: { closest: () => ({ textContent: "shop.test" }) }, ...keys });
  };
  let repainted = () => {};
  const back = (step: { state: unknown }, site = "shop.test", pathname = "/addons/maintenance/") => {
    const link = { dataset: { listBack: site }, pathname, href: pathname };
    open(link, step);
    // A repaint brings the link as the server wrote it.
    const first = link.href;
    link.href = pathname;
    repainted();
    expect(link.href).toBe(first);
    return first;
  };
  const list = "/addons/maintenance/?find=shop&show=live#sites";
  const click = open(null, { state: null });

  expect(back({ state: null })).toBe("/addons/maintenance/");
  click();
  const step = { state: null };
  expect(back(step)).toBe(list);
  // A reload has it still, another visit does not.
  expect(back(step)).toBe(list);
  expect(back({ state: null })).toBe("/addons/maintenance/");

  click();
  expect(back({ state: null }, "blog.test")).toBe("/addons/maintenance/");
  click();
  expect(back({ state: null }, "shop.test", "/addons/stager/new")).toBe("/addons/stager/new");
  // Another tab leaves the list open in this one, and a page of CloudPanel's has no list of ours.
  click({ ctrlKey: true });
  open(null, { state: null }, true)();
  expect(kept.size).toBe(0);
});

test("the rows of a list whose address has a search are held back until the page's script runs", () => {
  const held = (search: string) => {
    let on = false;
    const document = { cookie: "", documentElement: { classList: { toggle: (name: string, value: boolean) => { if (name === "is-finding") on = value; } } } };
    new Function("document", "location", THEME_INIT_JS)(document, { search });
    return on;
  };
  expect(["?find=a", "?many&show=live", "?sort=-domain", "", "?finder=1", "?domain=show.test"].map(held)).toEqual([true, true, true, false, false, false]);
  expect(BASE_CLIENT_JS).toContain("classList.toggle('is-finding', false)");
});

test("Back opens the section in the address, also where only popstate fires", () => {
  const start = APP_UI_JS.indexOf("window.addEventListener('hashchange'");
  const end = APP_UI_JS.indexOf("document.addEventListener('click'", start);
  const heard: Record<string, () => void> = {};
  const opened: unknown[] = [];
  const root = {};
  new Function("CLP_ROOT", "window", "initSectionShells", "flashTarget", "clpPickSection", APP_UI_JS.slice(start, end))(
    root, { addEventListener: (type: string, handler: () => void) => { heard[type] = handler; }, matchMedia: () => ({ addEventListener() {} }) },
    (at: unknown) => { opened.push(at); }, () => {}, () => {});
  heard.popstate!();
  expect(opened).toEqual([root]);
});
