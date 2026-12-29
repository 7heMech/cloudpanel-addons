import { expect, test } from "bun:test";
import { FLEET_ROW_SELECTION_JS, SITE_TABLE_JS, tableHeadHtml } from "../lib/app-ui";

/** The selection alone; `picked()` is the count it hands to the script that draws it. */
const SELECTION_JS = `let count = null; const picked = () => count; function paintPicking(chosen) { count = chosen; }\n${FLEET_ROW_SELECTION_JS}`;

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
  const client = new Function("CLP_ROOT", "document", "window", "plural", "Element", `${SITE_TABLE_JS}\nreturn { setPicking, paintFleetSelection };`)(root, document, { getSelection: () => "" }, String, Object);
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
