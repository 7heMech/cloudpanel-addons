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
function open(first: SetupView) {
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
    location: { hash: "", pathname: "/addons/setup", search: "", hostname: "panel.example", port: "", protocol: "https:", origin: "https://panel.example" },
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
  new Function(...Object.keys(globals), SETUP_PAGE_JS)(...Object.values(globals));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return {
    page, root, notices, posted, access, tokenChecks,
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
      return [el.dataset.setupEnded, el.parentNode!.parentNode!.querySelector("h3")?.textContent ?? el.closest("section")!.querySelector("h2")!.textContent, el.querySelector("path")!.attrs.get("stroke")];
    };
    expect(row([step("login-jails", "skipped"), step("updates", "skipped")])).toEqual(["skipped", "Skipped", "var(--muted)"]);
    expect(row([step("login-jails", "done"), step("updates", "skipped")])).toEqual(["finished", "Already set up", "var(--panel)"]);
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
