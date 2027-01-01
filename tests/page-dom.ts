// Just enough of a browser page to run the pages' own scripts against the
// markup the server really sends.

const VOID = new Set(["input", "img", "source", "br", "path", "circle", "rect", "option"]);
const unescape = (text: string) => text.replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** Just enough of an element for the page's script: attributes, the tree, simple selectors and focus. */
export class El {
  children: El[] = [];
  parentNode: El | null = null;
  text = "";
  attrs = new Map<string, string>();
  listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  constructor(readonly tag: string, readonly page: Page) {}
  type = "";
  style = { setProperty() {} } as Record<string, unknown>;
  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); }
  hasAttribute(name: string) { return this.attrs.has(name); }
  removeAttribute(name: string) { this.attrs.delete(name); }
  get id() { return this.attrs.get("id") ?? ""; }
  get title() { return this.attrs.get("title") ?? ""; }
  set title(value: string) { this.attrs.set("title", value); }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(value: string) { this.attrs.set("class", value); }
  /** Of a text node. */
  get data() { return this.text; }
  set data(value: string) { this.text = value; }
  get value(): string {
    if (this.tag !== "select") return this.attrs.get("value") ?? "";
    return this.attrs.get("value") ?? (this.options.find((option) => option.hasAttribute("selected")) ?? this.options[0])?.value ?? "";
  }
  set value(value: string) { this.attrs.set("value", this.tag === "select" && !this.options.some((option) => option.value === value) ? "" : value); }
  /** Of a select. */
  get options() { return this.querySelectorAll("option"); }
  /** Of a form. */
  elements = { namedItem: (name: string) => this.querySelector(`[name="${name}"]`) };
  get name() { return this.attrs.get("name") ?? ""; }
  reportValidity() { return this.querySelectorAll("[required]").every((control) => control.value !== ""); }
  get checked() { return this.attrs.has("checked"); }
  set checked(on: boolean) { if (on) this.attrs.set("checked", ""); else this.attrs.delete("checked"); }
  get form() { return this.closest("form"); }
  get firstChild(): El | null { return this.children[0] ?? null; }
  get firstElementChild(): El | null { return this.children.find((child) => child.tag !== "#text") ?? null; }
  get nextSibling(): El | null { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] ?? null; }
  get isConnected(): boolean { return this.page.body.contains(this); }
  appendChild(child: El) { child.remove(); child.parentNode = this; this.children.push(child); return child; }
  insertBefore(child: El, next: El | null) {
    this.appendChild(child);
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, this.children.pop()!);
    return child;
  }
  append(child: El) { this.appendChild(child); }
  prepend(child: El) { this.insertBefore(child, this.firstChild); }
  replaceChildren(...next: El[]) { for (const child of [...this.children]) child.remove(); for (const child of next) this.appendChild(child); }
  /** Of a dialog. */
  open = false;
  showModal() { this.open = true; }
  close() { this.open = false; }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
  get dataset() {
    const kebab = (key: string) => `data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
    return new Proxy({}, {
      get: (_target, key: string) => this.attrs.get(kebab(key)),
      set: (_target, key: string, value) => { this.attrs.set(kebab(key), String(value)); return true; },
      deleteProperty: (_target, key: string) => { this.attrs.delete(kebab(key)); return true; },
    }) as Record<string, string | undefined>;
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
    html = html.replace(/<(script|style)>[\s\S]*?<\/\1>/g, "");
    for (const [, close, tag, rest, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)([^>]*)>|([^<]+)/g)) {
      if (text !== undefined) {
        const node = new El("#text", this.page);
        node.text = unescape(text);
        node.parentNode = at;
        at.children.push(node);
      } else if (close) at = at === this || VOID.has(tag!) ? at : at.parentNode!;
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
    if (simple === ":focus-visible") return this.page.active === this && !this.page.byMouse;
    for (const [, inner] of simple.matchAll(/:not\(([^)]*)\)/g)) if (this.is(inner!)) return false;
    simple = simple.replace(/:not\([^)]*\)/g, "");
    if (simple.includes(":checked") && !this.checked) return false;
    if (simple.includes(":disabled") && !this.disabled) return false;
    const tag = simple.match(/^[a-z][a-z0-9]*/)?.[0];
    if (tag && tag !== this.tag) return false;
    const id = /#([\w-]+)/.exec(simple.replace(/\[[^\]]*\]/g, ""))?.[1];
    if (id && id !== this.attrs.get("id")) return false;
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
  getBoundingClientRect() { return { top: 100, bottom: 200, left: 0 }; }
  focus() { if (!this.disabled && !this.closest("[hidden]")) this.page.active = this; }
  attachShadow() {}
  click() {}
  scrollIntoView() { this.page.scrolled.push(this); }
  addEventListener(type: string, listener: (event: unknown) => unknown) { (this.listeners[type] ??= []).push(listener); }
}

/** `byMouse`: a press gave `active` the focus, so it shows none. */
export interface Page { body: El; active: El; scrolled: El[]; byMouse?: boolean }

/** An empty page and the `document` a script sees. */
export function newPage() {
  const page = { scrolled: [] } as unknown as Page;
  page.body = new El("body", page);
  page.active = page.body;
  const document = {
    body: page.body, get activeElement() { return page.active; },
    createElement: (tag: string) => new El(tag, page),
    getElementById: (id: string) => page.body.querySelectorAll("[id]").find((el) => el.attrs.get("id") === id) ?? null,
    querySelector: (selector: string) => page.body.querySelector(selector),
    querySelectorAll: (selector: string) => page.body.querySelectorAll(selector),
    addEventListener: (type: string, listener: (event: unknown) => unknown) => page.body.addEventListener(type, listener),
  };
  return { page, document };
}
