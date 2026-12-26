import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_TWEAKS } from "../addons/panel-tweaks/action";
import { sitesSnippet } from "../addons/panel-tweaks/inject/targets";
import { BASE_CLIENT_JS } from "../lib/app-ui";
import { SELECT_WIDTH_JS } from "../lib/select-width";
import { minifyScript } from "../tools/browser-assets";

type Fake = { style: Record<string, string>; options: { label: string }[]; attrs: Record<string, string> };

function run(appearance: string, labels: string[], boxSizing = "border-box", width = "auto") {
  const select: Fake & Record<string, unknown> = {
    style: {}, options: labels.map((label) => ({ label })), attrs: {},
    computedStyleMap: () => ({ get: (name: string) => (name === "width" ? { toString: () => width } : null) }),
    getAttribute(name: string) { return this.attrs[name] ?? null; },
    setAttribute(name: string, value: string) { this.attrs[name] = value; },
    removeAttribute(name: string) { delete this.attrs[name]; },
  };
  let layouts = 0;
  Object.defineProperty(select, "offsetWidth", { get() { layouts++; return 100; } });
  const computed = { appearance, boxSizing, fontStyle: "normal", fontWeight: "400", fontSize: "16px", fontFamily: "sans-serif",
    paddingLeft: "16px", paddingRight: "40px", borderLeftWidth: "1px", borderRightWidth: "1px" };
  const document = { createElement: () => ({ getContext: () => ({ font: "", measureText: (text: string) => ({ width: text.length * 8 }) }) }) };
  const hold = new Function("getComputedStyle", "document", `${SELECT_WIDTH_JS}\nreturn (select) => clpHoldEachSelect([select]);`)(() => computed, document);
  hold(select);
  return { minWidth: select.style.minWidth, layouts, select, hold, computed };
}

test("a select drawn like the menus is held at its widest option, padding and border included, without a layout", () => {
  const { minWidth, layouts } = run("base-select", ["All applications", "Static", "WordPress"]);
  // 16 characters at 8px, then 16 + 40 of padding and 2 of border.
  expect(minWidth).toBe("min(186px, 100vw - 32px)");
  expect(layouts).toBe(0);
  expect(run("base-select", ["All applications"], "content-box").minWidth).toBe("min(128px, 100vw - 32px)");
});

test("a native select, or one given a width such as a form's 100%, is left alone, and one held before is let go", () => {
  expect(run("none", ["All applications", "Static"]).minWidth).toBeUndefined();
  expect(run("base-select", ["All applications", "Static"], "border-box", "100%").minWidth).toBeUndefined();
  const held = run("base-select", ["All applications", "Static"]);
  held.computed.appearance = "none";
  held.hold(held.select);
  expect(held.select.style.minWidth).toBe("");
});

test("the addons' page script and the Sites page script each carry the one copy", () => {
  const sites = sitesSnippet("/addons/panel-tweaks", { ...DEFAULT_TWEAKS, sitesTable: true });
  for (const script of [BASE_CLIENT_JS, sites]) {
    expect(script.split("function clpHoldEachSelect(").length).toBe(2);
  }
});

test("the helper is joined to each script, not spliced in at a marker the build's minifier would strip", () => {
  for (const path of ["lib/assets/app-ui.client.js", "addons/panel-tweaks/inject/sites.client.js"]) {
    const source = readFileSync(path, "utf8");
    expect(source).toContain("clpHoldSelectWidths(");
    expect(source).not.toContain("function clpHoldSelectWidths(");
    expect(minifyScript(source)).toContain("clpHoldSelectWidths(");
  }
  // The Sites script runs whole: the helper, then the page's own function, in one scope.
  const sites = sitesSnippet("/addons/panel-tweaks", { ...DEFAULT_TWEAKS, sitesTable: true });
  const script = sites.slice(sites.lastIndexOf("<script>") + 8, sites.lastIndexOf("</script>"));
  expect(() => new Function(script)).not.toThrow();
  expect(script.indexOf("function clpHoldSelectWidths(")).toBeLessThan(script.indexOf("clpHoldSelectWidths(picker"));
});

test("several selects are read before any is written, and the same options are measured once", () => {
  const steps: string[] = [];
  let measured = 0;
  const select = (label: string) => ({
    style: new Proxy({} as Record<string, string>, { set: (target, key, value) => { steps.push("write"); target[String(key)] = value; return true; } }),
    options: [{ label }],
    computedStyleMap: () => ({ get: () => "auto" }),
    getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {},
  });
  const computed = { appearance: "base-select", boxSizing: "content-box", fontStyle: "normal", fontWeight: "400", fontSize: "16px", fontFamily: "serif" };
  const document = { createElement: () => ({ getContext: () => ({ font: "", measureText: (text: string) => { measured++; return { width: text.length * 8 }; } }) }) };
  const list = [select("Off"), select("Off"), select("Site Write")];
  new Function("getComputedStyle", "document", "list", `${SELECT_WIDTH_JS}\nclpHoldEachSelect(list);`)(() => { steps.push("read"); return computed; }, document, list);
  expect(steps).toEqual(["read", "read", "read", "write", "write", "write"]);
  expect(list.map((item) => item.style.minWidth)).toEqual(["min(24px, 100vw - 32px)", "min(24px, 100vw - 32px)", "min(80px, 100vw - 32px)"]);
  expect(measured).toBe(2);
});

test("a root the page replaced is let go, and the page's own listeners are added once", () => {
  const listeners: string[] = [];
  const document = {
    addEventListener: (type: string) => { listeners.push(type); },
    fonts: { addEventListener: (type: string) => { listeners.push(type); } },
  };
  const { hold, roots, remeasure } = new Function("getComputedStyle", "document", "window",
    `${SELECT_WIDTH_JS}\nreturn { hold: clpHoldSelectWidths, roots: () => clpSelectRoots, remeasure: clpRemeasureSelects };`,
  )(() => ({}), document, {});
  const root = () => ({ isConnected: true, querySelectorAll: () => [] });
  const page = root();
  hold(page);
  let section = root();
  hold(section);
  for (let repaint = 0; repaint < 3; repaint++) {
    section.isConnected = false;
    section = root();
    hold(section);
    hold(page);
    expect(roots()).toEqual([page, section]);
  }
  page.isConnected = section.isConnected = false;
  remeasure();
  expect(roots()).toEqual([]);
  hold(root());
  hold({ isConnected: false, querySelectorAll: () => [] });
  expect(roots()).toHaveLength(1);
  expect(listeners).toEqual(["loadingdone", "pointerdown", "focusin"]);
});
