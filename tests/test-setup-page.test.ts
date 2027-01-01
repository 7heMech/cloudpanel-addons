// The Setup page's own script against the markup the server really sends: where
// the keyboard focus lands after each button, and what the page says when a
// guide ends.
import { describe, expect, test } from "bun:test";
import SETUP_PAGE_JS from "../manager/setup-page.client.js" with { type: "text" };
import type { SetupItem, SetupView } from "../manager/setup";
import { setupPanelHtml } from "../manager/setup-view";
import { El, newPage } from "./page-dom";

const step = (id: string, state: SetupItem["state"] = "todo", over: Partial<SetupItem> = {}): SetupItem =>
  ({ id, title: `Title ${id}`, href: `/addons/x/#${id}`, addon: null, state, reason: "r", ...over });
const view = (over: Partial<SetupView> = {}): SetupView => ({ off: false, actions: [], steps: [step("login-jails"), step("updates"), step("phpmyadmin")], guides: ["secure"], enabledAddons: ["stager"], ...over });

/** Setup open in a browser tab; `click` presses a button and draws what the server answers then. */
function open(first: SetupView, hash = "") {
  const { page, document } = newPage();
  const access = new El("a", page);
  access.attrs.set("id", "clp-access-tab");
  page.body.appendChild(access);
  const root = new El("div", page);
  page.body.appendChild(root);
  root.attrs.set("id", "setup-page-root");
  root.innerHTML = setupPanelHtml(first);
  const notices: string[] = [];
  const posted: unknown[] = [];
  const tokenChecks: (() => { read: () => Promise<object>; paint: (data: object) => void })[] = [];
  let answer = first;
  const listeners: Record<string, (() => void)[]> = {};
  const globals = {
    CLP_ROOT: document, document,
    window: { matchMedia: () => ({ matches: true }), addEventListener: (type: string, fn: () => void) => { (listeners[type] ??= []).push(fn); }, innerHeight: 900 },
    location: { hash, pathname: "/addons/setup", search: "", hostname: "panel.example", port: "", protocol: "https:", origin: "https://panel.example" },
    navigator: {}, history: { replaceState() {} }, localStorage: { setItem() {} }, CSS: { escape: (value: string) => value },
    csrf: () => "tok", clpGuide: { badge() {} },
    cfAfterTokenEdit: (check: (typeof tokenChecks)[number]) => { tokenChecks.push(check); },
    notify: (message: string) => { notices.push(message); }, announce: () => {},
    repaintView: (holder: El, html: string) => { holder.innerHTML = html; },
    fetch: async (_url: string, init: { body?: string }) => {
      if (init.body) posted.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ ok: true, data: { html: setupPanelHtml(answer) } }) };
    },
  };
  const { setupSavePanelHost } = new Function(...Object.keys(globals), `${SETUP_PAGE_JS}\nreturn { setupSavePanelHost };`)(...Object.values(globals)) as { setupSavePanelHost: (event: unknown) => void };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return {
    page, root, notices, posted, access, tokenChecks,
    get host() { const form = root.querySelector("form")!; return { form, name: form.elements.namedItem("name")!, zone: form.elements.namedItem("zone")! }; },
    /** Fills in a field of CloudPanel's domain and leaves it. */
    fill(field: El, value: string) {
      field.value = value;
      for (const type of ["input", "change"]) for (const fn of root.listeners[type]!) fn({ target: field });
    },
    /** What Save sends, if anything. */
    async save() {
      posted.length = 0;
      setupSavePanelHost({ preventDefault() {}, currentTarget: root.querySelector("form") });
      await settle();
      return posted.map((body) => (body as { name: string }).name);
    },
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
    // Behind a skipped one it leads to its Undo, and the step that is open stays open.
    const behind = view({ steps: [step("login-jails", "skipped"), step("updates", "blocked", { requires: ["login-jails"], blockedBy: [{ id: "login-jails", title: "A" }] }), step("phpmyadmin")] });
    const skipped = open(behind);
    await skipped.click('[data-setup-jump="login-jails"]', behind);
    expect(skipped.focus).toBe("unskip=login-jails");
    expect(skipped.root.querySelector(".is-open")!.dataset.setupStep).toBe("phpmyadmin");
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
    // The title above the guides, since the page's own heading is not seen.
    expect(tab.page.active.attrs.get("id")).toBe("setup-picker-title");
    const kept = open(view());
    kept.root.querySelector('[data-setup-toggle="phpmyadmin"]')!.focus();
    await kept.back(view());
    expect(kept.focus).toBe("toggle=phpmyadmin");
    const away = open(view());
    await away.back(view());
    expect(away.focus).toBe("nowhere");
  });

  test("goes from the usage-sharing question to the switch that takes its place", async () => {
    const usage = (answered: boolean) => view({ usageSharing: { answered, enabled: answered, lastSentAt: null, payload: { version: "2.5.0", channel: "stable", arch: "x64" } } });
    const tab = open(usage(false));
    await tab.click('[data-setup-share="on"]', usage(true));
    expect(tab.page.active.attrs.get("aria-label")).toBe("Share addon usage");
  });
});

test("Access in the menu follows an addon switched on in Setup, and an answer that names no addons leaves it", async () => {
  const tab = open(view({ enabledAddons: ["firewall"] }));
  expect(tab.access.hidden).toBe(true);
  await tab.back(view({ enabledAddons: ["firewall", "git"] }));
  expect(tab.access.hidden).toBe(false);
  await tab.back(view({ enabledAddons: undefined }));
  expect(tab.access.hidden).toBe(false);
});

describe("the name typed for CloudPanel's domain", () => {
  const at = (dnsZones: string[], dnsPanelHost: string | null = null) => view({
    guides: ["domain"], steps: [step("panel-hostname")],
    context: { customDomain: null, dnsConnected: true, dnsAutomatic: true, dnsPanelHost, dnsZones, serverIps: { ipv4: null, ipv6: null } },
  });

  test("is never saved as another name", async () => {
    for (const zones of [["example.com"], ["example.com", "example.org"]]) {
      // A connected domain itself, and one under it.
      for (const [typed, name, zone] of [["example.com", "example.com", "."], ["Panel.Example.com.", "panel", "example.com"], ["a.b.example.com", "a.b", "example.com"]] as const) {
        const tab = open(at(zones));
        tab.fill(tab.host.name, typed);
        expect([tab.host.name.value, tab.host.zone.value]).toEqual([name, zone]);
        expect(await tab.save()).toEqual([typed.toLowerCase().replace(/\.$/, "")]);
      }
      // With a dot it can be a whole name or one in front of the domain, so that is asked.
      for (const [choice, saved] of [[".", "panel.other.org"], ["example.com", "panel.other.org.example.com"]] as const) {
        const tab = open(at(zones));
        tab.fill(tab.host.zone, "example.com");
        tab.fill(tab.host.name, "panel.other.org");
        expect(tab.host.zone.value).toBe("");
        expect(await tab.save()).toEqual([]);
        tab.fill(tab.host.zone, choice);
        expect(await tab.save()).toEqual([saved]);
      }
    }
  });

  test("is asked about on Save too, as a page drawn anew says nothing of a change", async () => {
    const tab = open(at(["example.com"]));
    tab.host.name.value = "panel.other.org";
    expect(await tab.save()).toEqual([]);
    expect(tab.host.zone.value).toBe("");
    tab.host.name.value = "example.com";
    expect(await tab.save()).toEqual(["example.com"]);
  });

  test("goes back to the domain chosen before once a connected domain typed in its place is corrected", async () => {
    const tab = open(at(["example.com", "example.org"]));
    tab.fill(tab.host.zone, "example.org");
    tab.fill(tab.host.name, "example.com");
    expect(tab.host.zone.value).toBe(".");
    tab.fill(tab.host.name, "panel");
    expect(tab.host.zone.value).toBe("example.org");
    expect(await tab.save()).toEqual(["panel.example.org"]);
    tab.fill(tab.host.name, "example.com");
    tab.fill(tab.host.name, "a.b");
    expect(tab.host.zone.value).toBe("");
    expect(await tab.save()).toEqual([]);
    // Chosen by the person, it stays.
    tab.fill(tab.host.zone, ".");
    tab.fill(tab.host.name, "c.d");
    expect(tab.host.zone.value).toBe(".");
  });

  test("is split once, also when what is left ends in another connected domain", async () => {
    const tab = open(at(["example.com", "example.org"]));
    tab.fill(tab.host.name, "panel.example.com.example.org");
    expect([tab.host.name.value, tab.host.zone.value]).toEqual(["panel.example.com", "example.org"]);
    expect(await tab.save()).toEqual(["panel.example.com.example.org"]);
    // Typed anew after another name, it is a whole one again.
    tab.fill(tab.host.name, "other");
    tab.fill(tab.host.name, "panel.example.com");
    expect(await tab.save()).toEqual(["panel.example.com"]);
  });

  test("keeps its domain when the page is drawn anew before it is saved", async () => {
    const zones = at(["example.com", "example.org"]);
    for (const [name, zone] of [["a.b", "example.org"], ["panel.example.com.example.org", ""]] as const) {
      const tab = open(zones);
      tab.fill(tab.host.name, name);
      if (zone) tab.fill(tab.host.zone, zone);
      const typed = [tab.host.name.value, tab.host.zone.value] as const;
      await tab.back(zones);
      // As the browser's own repaint does for both fields.
      [tab.host.name.value, tab.host.zone.value] = typed;
      expect(await tab.save()).toEqual([`${typed[0]}.${typed[1]}`]);
    }
  });

  test("cannot be saved empty", () => {
    for (const zones of [[], ["example.com"]]) expect(open(at(zones)).host.name.hasAttribute("required")).toBe(true);
  });

  test("is not asked about while it is the saved one", async () => {
    const tab = open(at(["example.com"], "a.b.example.com"));
    tab.fill(tab.host.name, "a.b");
    expect(tab.host.zone.value).toBe("example.com");
    expect(tab.host.form.querySelector('[type="submit"]')!.hidden).toBe(true);
    expect(await tab.save()).toEqual([]);
  });

  test("keeps to its own field when the domains go, so a saved name is not cut short", () => {
    const id = (zones: string[]) => open(at(zones, "panel.example.com")).host.name.id;
    expect(id([])).not.toBe(id(["example.com"]));
  });
});

test("the open step for CloudPanel's domain says what is wrong, and not what its form already does", () => {
  const line = (reason: string, customDomain: { name: string; issued: boolean } | null = null) => open(view({
    guides: ["domain"], steps: [step("panel-hostname", "todo", { reason })],
    context: { customDomain, dnsConnected: true, dnsAutomatic: true, dnsPanelHost: null, dnsZones: ["example.com"], serverIps: { ipv4: null, ipv6: null } },
  })).root.querySelector(".setup-finding-line")?.textContent;
  expect(line("CloudPanel has no custom domain")).toBeUndefined();
  expect(line("panel.example.com is still on a self-signed certificate", { name: "panel.example.com", issued: false })).toBe("panel.example.com is still on a self-signed certificate");
  expect(line("Could not be checked: timed out")).toBe("Could not be checked: timed out");
});

describe("minimized guides", () => {
  const two = (over: Partial<SetupView> = {}) => view({ steps: [step("login-jails"), step("updates"), step("smtp-relay")], guides: ["secure", "mail"], ...over });
  const shown = (tab: ReturnType<typeof open>) => tab.root.querySelectorAll("[data-setup-guide]").map((guide) => {
    const isOpen = guide.querySelector("[data-setup-minimize]")!.attrs.get("aria-expanded") === "true";
    expect([guide.classList.contains("is-min"), Boolean(guide.querySelector("ol")!.hidden)]).toEqual([!isOpen, !isOpen]);
    return `${guide.dataset.setupGuide} ${isOpen ? "open" : "minimized"}`;
  });

  test("the first is open, and what a click changes stays when the page is drawn anew", async () => {
    const tab = open(two());
    expect(shown(tab)).toEqual(["secure open", "mail minimized"]);
    await tab.click('[data-setup-minimize="secure"]', two());
    await tab.click('[data-setup-minimize="mail"]', two());
    expect(shown(tab)).toEqual(["secure minimized", "mail open"]);
    await tab.back(two());
    expect(shown(tab)).toEqual(["secure minimized", "mail open"]);
  });

  test("the next one opens once the open one is over, and one just started opens", async () => {
    const tab = open(two());
    await tab.click('[data-setup-stop="secure"]', two({ guides: ["mail"] }));
    expect(shown(tab)).toEqual(["mail open"]);
    await tab.click('[data-setup-minimize="mail"]', two({ guides: ["mail"] }));
    await tab.click('[data-setup-start="secure"]', two());
    expect(shown(tab)).toEqual(["secure open", "mail minimized"]);
  });

  test("a link to a step opens its guide", () => {
    const tab = open(two(), "#smtp-relay");
    expect(shown(tab)).toEqual(["secure open", "mail open"]);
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

  test("its row says whether it was skipped whole, and can start again after any skip", () => {
    const row = (steps: SetupItem[]) => {
      const el = open(view({ steps })).root.querySelector('[data-setup-pick="secure"]')!;
      return [el.dataset.setupEnded, el.querySelector(".setup-note")?.textContent ?? el.closest("section")!.querySelector("h2")!.textContent, el.querySelector(".setup-end")!.textContent];
    };
    expect(row([step("login-jails", "skipped"), step("updates", "skipped")])).toEqual(["skipped", "Skipped", "Start again"]);
    expect(row([step("login-jails", "done"), step("updates", "skipped")])).toEqual(["finished", "Already set up", "Start again"]);
  });

  test("each guide and step button's name begins with the words on it", () => {
    const tab = open(view({ steps: [step("login-jails"), step("updates", "skipped"), step("smtp-relay"), step("php-limits", "skipped")], guides: ["secure"] }));
    expect(tab.root.querySelectorAll("[data-setup-start]").map((button) => button.attrs.get("aria-label"))).toEqual(
      ["Send site email through a mail service: start guide", "Start again: Set up new sites automatically"]);
    for (const button of tab.root.querySelectorAll("button[aria-label]")) {
      expect(button.attrs.get("aria-label")!.toLowerCase()).toStartWith(button.textContent.trim().toLowerCase());
    }
    expect(tab.root.querySelector('[data-setup-stop="secure"]')!.attrs.get("aria-label")).toBe("Stop guide: Secure this server");
  });
});

test("Edit token on Setup draws the page again once the token was read anew", async () => {
  const lacking = view({ actions: [{ id: "dns-permissions", title: "Token lacks DNS: Edit", reason: "r", href: "https://dash.cloudflare.com/profile/api-tokens", label: "Edit token ↗", cloudflareToken: true, addon: null }] });
  const tab = open(lacking);
  await tab.click("[data-setup-token]", view());
  expect(tab.tokenChecks).toHaveLength(1);
  expect(tab.root.querySelector("[data-setup-token]")).not.toBeNull();
  const check = tab.tokenChecks[0]!();
  // The page's own refresh on coming back started first, and is not drawn once the check has.
  const before = tab.root.children[0];
  const refresh = tab.back(view());
  const reply = check.read();
  await refresh;
  expect(tab.root.children[0]).toBe(before!);
  check.paint(await reply);
  expect(tab.root.querySelector("[data-setup-token]")).toBeNull();
  expect(tab.notices).toEqual([]);
});
