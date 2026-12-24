// The Setup page's own script against the markup the server really sends: where
// the keyboard focus lands after each button, and what the page says when a
// guide ends.
import { describe, expect, test } from "bun:test";
import SETUP_PAGE_JS from "../manager/setup-page.client.js" with { type: "text" };
import type { SetupItem, SetupView } from "../manager/setup";
import { setupPanelHtml } from "../manager/setup-view";

const VOID = new Set(["input", "br", "path", "circle", "rect", "option"]);
const unescape = (text: string) => text.replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** Just enough of an element for the page's script: attributes, the tree, simple selectors and focus. */
class El {
  children: El[] = [];
  parentNode: El | null = null;
  text = "";
  attrs = new Map<string, string>();
  listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  constructor(readonly tag: string, readonly page: Page) {}
  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); }
  get dataset() {
    const kebab = (key: string) => `data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
    return new Proxy({}, { get: (_target, key: string) => this.attrs.get(kebab(key)) }) as Record<string, string | undefined>;
  }
  get classList() {
    const names = () => new Set((this.attrs.get("class") ?? "").split(" ").filter(Boolean));
    const keep = (set: Set<string>) => { this.attrs.set("class", [...set].join(" ")); };
    return {
      add: (...added: string[]) => keep(names().union(new Set(added))),
      remove: (...gone: string[]) => keep(names().difference(new Set(gone))),
      toggle: (name: string, on: boolean) => { const set = names(); if (on) set.add(name); else set.delete(name); keep(set); },
      contains: (name: string) => names().has(name),
    };
  }
  get hidden() { return this.attrs.has("hidden"); }
  set hidden(on: boolean) { if (on) this.attrs.set("hidden", ""); else this.attrs.delete("hidden"); }
  get disabled() { return this.attrs.has("disabled"); }
  /** As a browser does, a control that is disabled loses the focus. */
  set disabled(on: boolean) {
    if (on) this.attrs.set("disabled", ""); else this.attrs.delete("disabled");
    if (on && this.page.active === this) this.page.active = this.page.body;
  }
  set tabIndex(value: number) { this.attrs.set("tabindex", String(value)); }
  get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(""); }
  set textContent(value: string) { this.children = []; this.text = value; }
  set innerHTML(html: string) {
    this.children = [];
    let at: El = this;
    for (const [, close, tag, rest, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)([^>]*)>|([^<]+)/g)) {
      if (text !== undefined) {
        const node = new El("#text", this.page);
        node.text = unescape(text);
        at.children.push(node);
      } else if (close) at = at === this ? at : at.parentNode!;
      else {
        const node = new El(tag!, this.page);
        node.parentNode = at;
        for (const [, name, value] of rest!.matchAll(/([a-zA-Z][\w:-]*)(?:="([^"]*)")?/g)) node.attrs.set(name!, unescape(value ?? ""));
        at.children.push(node);
        if (!VOID.has(tag!) && !rest!.endsWith("/")) at = node;
      }
    }
    if (!this.contains(this.page.active)) this.page.active = this.page.body;
  }
  contains(other: El | null): boolean { return other !== null && (other === this || this.contains(other.parentNode)); }
  matches(selector: string): boolean {
    return selector.split(/,\s*/).some((one) => {
      const parts = one.trim().match(/(?:[^\s[]|\[[^\]]*\])+/g)!;
      let at: El | null = this;
      if (!at.is(parts.pop()!)) return false;
      for (const part of parts.reverse()) {
        do at = at.parentNode; while (at && !at.is(part));
        if (!at) return false;
      }
      return true;
    });
  }
  is(simple: string): boolean {
    const tag = simple.match(/^[a-z][a-z0-9]*/)?.[0];
    if (tag && tag !== this.tag) return false;
    for (const [, name] of simple.replace(/\[[^\]]*\]/g, "").matchAll(/\.([\w-]+)/g)) if (!this.classList.contains(name!)) return false;
    for (const [, name, value] of simple.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      if (!this.attrs.has(name!) || (value !== undefined && this.attrs.get(name!) !== value)) return false;
    }
    return true;
  }
  closest(selector: string): El | null { return this.matches(selector) ? this : this.parentNode?.closest(selector) ?? null; }
  querySelectorAll(selector: string): El[] {
    return this.children.flatMap((child) => child.tag === "#text" ? [] : [...child.matches(selector) ? [child] : [], ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string): El | null { return this.querySelectorAll(selector)[0] ?? null; }
  getClientRects() { return this.closest("[hidden]") ? [] : [{}]; }
  getBoundingClientRect() { return { top: 100, bottom: 200 }; }
  focus() { if (!this.disabled && !this.closest("[hidden]")) this.page.active = this; }
  scrollIntoView() { this.page.scrolled.push(this); }
  addEventListener(type: string, listener: (event: unknown) => unknown) { (this.listeners[type] ??= []).push(listener); }
}

interface Page { body: El; active: El; scrolled: El[] }

const step = (id: string, state: SetupItem["state"] = "todo", over: Partial<SetupItem> = {}): SetupItem =>
  ({ id, title: `Title ${id}`, href: `/addons/x/#${id}`, addon: null, state, reason: "r", ...over });
const view = (over: Partial<SetupView> = {}): SetupView => ({ off: false, actions: [], steps: [step("login-jails"), step("updates"), step("phpmyadmin")], guides: ["secure"], enabledAddons: ["stager"], ...over });

/** Setup open in a browser tab; `click` presses a button and draws what the server answers then. */
function open(first: SetupView) {
  const page = { scrolled: [] } as unknown as Page;
  page.body = new El("body", page);
  page.active = page.body;
  const root = new El("div", page);
  root.parentNode = page.body;
  page.body.children.push(root);
  root.attrs.set("id", "setup-page-root");
  root.innerHTML = setupPanelHtml(first);
  const notices: string[] = [];
  const posted: unknown[] = [];
  let answer = first;
  const document = {
    body: page.body, get activeElement() { return page.active; },
    getElementById: (id: string) => page.body.querySelectorAll("[id]").find((el) => el.attrs.get("id") === id) ?? null,
    querySelector: (selector: string) => page.body.querySelector(selector),
    querySelectorAll: (selector: string) => page.body.querySelectorAll(selector),
  };
  const listeners: Record<string, (() => void)[]> = {};
  const globals = {
    CLP_ROOT: document, document,
    window: { matchMedia: () => ({ matches: true }), addEventListener: (type: string, fn: () => void) => { (listeners[type] ??= []).push(fn); }, innerHeight: 900 },
    location: { hash: "", pathname: "/addons/setup", search: "", hostname: "panel.example", port: "", protocol: "https:", origin: "https://panel.example" },
    navigator: {}, history: { replaceState() {} }, localStorage: { setItem() {} }, CSS: { escape: (value: string) => value },
    csrf: () => "tok", clpGuide: { badge() {} },
    notify: (message: string) => { notices.push(message); },
    repaintView: (holder: El, html: string) => { holder.innerHTML = html; },
    fetch: async (_url: string, init: { body?: string }) => {
      if (init.body) posted.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ ok: true, data: { html: setupPanelHtml(answer), show: true, attention: false } }) };
    },
  };
  new Function(...Object.keys(globals), SETUP_PAGE_JS)(...Object.values(globals));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return {
    page, root, notices, posted,
    async click(selector: string, then: SetupView) {
      const target = root.querySelector(selector);
      if (!target) throw new Error(`no ${selector}`);
      answer = then;
      target.focus();
      expect(page.active).toBe(target);
      for (const fn of root.listeners.click!) await fn({ target });
      await settle();
    },
    async back(then: SetupView) {
      answer = then;
      for (const fn of listeners.focus!) fn();
      await settle();
    },
    /** The focused element, by the attribute that names it. */
    get focus() { return page.active === page.body ? "nowhere" : page.active.attributes.find(({ name }) => name.startsWith("data-setup-"))?.name.slice(11) + "=" + page.active.attributes.find(({ name }) => name.startsWith("data-setup-"))?.value; },
  };
}

describe("the keyboard focus on Setup", () => {
  test("goes to the open step after a skip, and to the step itself after its undo", async () => {
    const tab = open(view());
    await tab.click('[data-setup-skip="login-jails"]', view({ steps: [step("login-jails", "skipped"), step("updates"), step("phpmyadmin")] }));
    expect(tab.focus).toBe("toggle=updates");
    await tab.click('[data-setup-unskip="login-jails"]', view());
    expect(tab.focus).toBe("toggle=login-jails");
    // Another step is the open one, yet the one undone takes the focus.
    const later = open(view({ steps: [step("login-jails"), step("updates"), step("phpmyadmin", "skipped")] }));
    await later.click('[data-setup-unskip="phpmyadmin"]', view());
    expect(later.focus).toBe("toggle=phpmyadmin");
    // A locked step's button leads to what it waits on.
    const locked = open(view({ steps: [step("login-jails"), step("updates", "skipped")] }));
    await locked.click('[data-setup-unskip="updates"]', view({ steps: [step("login-jails"), step("updates", "blocked", { requires: ["login-jails"], blockedBy: [{ id: "login-jails", title: "A" }] })] }));
    expect(locked.focus).toBe("jump=login-jails");
  });

  test("does the same after a mark by hand and its undo", async () => {
    const staging = (over: Partial<SetupView> = {}) => view({ steps: [], guides: ["staging"], ...over });
    const tab = open(staging());
    await tab.click('[data-setup-mark="staging-copy"]', staging({ markedIds: ["staging-copy"] }));
    expect(tab.focus).toBe("toggle=staging-promote");
    const marked = open(staging({ markedIds: ["staging-copy"] }));
    await marked.click('[data-setup-toggle="staging-copy"]', staging());
    await marked.click('[data-setup-unmark="staging-copy"]', staging());
    expect(marked.focus).toBe("toggle=staging-copy");
  });

  test("goes to the guide's row once it ended or was stopped, and to its first open step once started", async () => {
    const one = open(view({ steps: [step("login-jails")] }));
    await one.click('[data-setup-skip="login-jails"]', view({ steps: [step("login-jails", "skipped")] }));
    expect(one.focus).toBe("start=secure");
    // With nothing to start again there is no button, so the row itself takes it.
    const inline = view({ steps: [step("phpmyadmin", "todo", { addon: { name: "system-tweaks", title: "System Tweaks", enabled: true } })] });
    const done = open(inline);
    await done.click("[data-setup-inline-url]", view({ steps: [step("phpmyadmin", "done")] }));
    expect(done.focus).toBe("pick=secure");
    expect(done.page.active.attrs.get("tabindex")).toBe("-1");

    const tab = open(view());
    await tab.click('[data-setup-stop="secure"]', view({ guides: [] }));
    expect(tab.focus).toBe("start=secure");
    await tab.click('[data-setup-start="secure"]', view({ steps: [step("login-jails", "done"), step("updates"), step("phpmyadmin")] }));
    expect(tab.focus).toBe("toggle=updates");
    expect(tab.page.scrolled.map((el) => el.attrs.get("id"))).toContain("setup-guide-secure");
    expect(tab.posted).toEqual([{ stop: "secure" }, { start: "secure" }]);
  });

  test("stays on Check again and on what a refresh draws anew, and elsewhere when it was not on the page", async () => {
    const tab = open(view());
    await tab.click("[data-setup-refresh]", view());
    expect(tab.focus).toBe("refresh=");
    await tab.click("[data-setup-refresh]", view({ guides: [] }));
    expect(tab.page.active.tag).toBe("h1");
    const kept = open(view());
    kept.root.querySelector('[data-setup-toggle="phpmyadmin"]')!.focus();
    await kept.back(view());
    expect(kept.focus).toBe("toggle=phpmyadmin");
    const away = open(view());
    await away.back(view());
    expect(away.focus).toBe("nowhere");
  });

  test("goes from the usage-sharing question to the switch that takes its place", async () => {
    const usage = (answered: boolean) => view({ usageSharing: { answered, enabled: answered, lastSentAt: null, payload: { version: "2.2.0", channel: "stable", arch: "x64" } } });
    const tab = open(usage(false));
    await tab.click('[data-setup-share="on"]', usage(true));
    expect(tab.page.active.attrs.get("aria-label")).toBe("Share addon usage");
  });
});

describe("what Setup says when a guide ends", () => {
  test("finished, all skipped, and nothing once stopped", async () => {
    const steps = [step("login-jails", "done"), step("updates")];
    const finished = open(view({ steps }));
    await finished.click('[data-setup-skip="updates"]', view({ steps: [steps[0]!, step("updates", "skipped")] }));
    expect(finished.notices).toEqual(["You finished Secure this server."]);
    const skipped = open(view({ steps: [step("updates")] }));
    await skipped.click('[data-setup-skip="updates"]', view({ steps: [step("updates", "skipped")] }));
    expect(skipped.notices).toEqual(["You skipped every step of Secure this server."]);
    const stopped = open(view({ steps }));
    // Its last step was done meanwhile, so its row reads as finished too.
    await stopped.click('[data-setup-stop="secure"]', view({ guides: [], steps: [steps[0]!, step("updates", "skipped")] }));
    expect(stopped.notices).toEqual([]);
  });

  test("its row has the mark and words of a guide that was skipped whole", () => {
    const row = (steps: SetupItem[]) => {
      const el = open(view({ steps })).root.querySelector('[data-setup-pick="secure"]')!;
      return [el.dataset.setupEnded, el.querySelector(".setup-pick-meta")!.textContent, el.querySelector("path")!.attrs.get("stroke")];
    };
    expect(row([step("login-jails", "skipped"), step("updates", "skipped")])).toEqual(["skipped", "2 steps, all skipped", "var(--muted)"]);
    expect(row([step("login-jails", "done"), step("updates", "skipped")])).toEqual(["finished", "2 steps, 1 done, the rest skipped", "var(--panel)"]);
  });

  test("each guide and step button's name begins with the words on it", () => {
    const tab = open(view({ steps: [step("login-jails"), step("updates", "skipped")], guides: ["secure", "staging"], markedIds: ["staging-copy"] }));
    for (const button of tab.root.querySelectorAll("button[aria-label]")) {
      expect(button.attrs.get("aria-label")!.toLowerCase()).toStartWith(button.textContent.trim().toLowerCase());
    }
    expect(tab.root.querySelector('[data-setup-stop="secure"]')!.attrs.get("aria-label")).toBe("Stop guide: Secure this server");
  });
});
