// The Setup guide: when the pop-up a release opens with is due, what it and
// the bar back to Setup show, and the step a link out of Setup carries.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import SETUP_GUIDE_LOADER from "../lib/assets/setup-guide-loader.client.js" with { type: "text" };
import {
  changeSetupPrefs, FIRST_RUN_LATER_MS, firstRunIds, firstRunNeedsClosing, firstRunPending, nextFirstRun, readSetupPrefs, setupView,
  type ActionItem, type SetupItem, type SetupView,
} from "../manager/setup";
import { returnHref, setupPanelHtml } from "../manager/setup-view";
import { firstRunHtml, returnBarHtml } from "../manager/first-run-view";

const NOW = Date.UTC(2026, 11, 20, 9);

function stepItem(id: string, state: SetupItem["state"] = "todo", over: Partial<SetupItem> = {}): SetupItem {
  return { id, level: "secure", title: `Title ${id}`, href: `/addons/x/#${id}`, addon: null, state, reason: `Reason ${id}`, ...over };
}

function actionItem(id: string, over: Partial<ActionItem> = {}): ActionItem {
  return { id, title: `Fix ${id}`, reason: `Broken ${id}`, href: "/addons/x/#card", addon: null, ...over };
}

function view(over: Partial<SetupView> = {}): SetupView {
  return { off: false, hidden: false, actions: [], steps: [], ...over };
}

const sharing = (answered: boolean): SetupView["usageSharing"] => ({
  answered, enabled: false, lastSentAt: null,
  payload: { v: 1, current: "2.2.0", arch: "x64", channel: "stable" } as unknown as NonNullable<SetupView["usageSharing"]>["payload"],
});

describe("when the pop-up is due", () => {
  test("unanswered usage sharing, or anything open, on a first install", () => {
    expect(firstRunPending(view({ usageSharing: sharing(false) }), "2.2.0", NOW)).toBe(true);
    expect(firstRunPending(view({ steps: [stepItem("a")] }), "2.2.0", NOW)).toBe(true);
    expect(firstRunPending(view({ actions: [actionItem("x")] }), "2.2.0", NOW)).toBe(true);
    expect(firstRunPending(view({ usageSharing: sharing(true), steps: [stepItem("a", "done"), stepItem("b", "skipped")] }), "2.2.0", NOW)).toBe(false);
  });

  test("never while Setup is off or hidden", () => {
    expect(firstRunPending(view({ off: true, usageSharing: sharing(false), steps: [stepItem("a")] }), "2.2.0", NOW)).toBe(false);
    expect(firstRunPending(view({ hidden: true, actions: [actionItem("x")] }), "2.2.0", NOW)).toBe(false);
  });

  test("once dealt with, only a later release with something new brings it back", () => {
    const open = view({ usageSharing: sharing(true), steps: [stepItem("a"), stepItem("b")] });
    const seen = view({ ...open, firstRun: nextFirstRun(undefined, "seen", firstRunIds(open), "2.2.0", NOW) });
    expect(seen.firstRun).toEqual({ release: "2.2.0", seen: ["a", "b"], closed: true });
    expect(firstRunPending(seen, "2.2.0", NOW)).toBe(false);
    expect(firstRunPending(seen, "2.3.0", NOW)).toBe(false);
    expect(firstRunPending({ ...seen, steps: [...seen.steps, stepItem("c")] }, "2.2.0", NOW)).toBe(false);
    expect(firstRunPending({ ...seen, steps: [...seen.steps, stepItem("c")] }, "2.3.0", NOW)).toBe(true);
    expect(firstRunPending({ ...seen, actions: [actionItem("x")] }, "2.3.0", NOW)).toBe(true);
  });

  test("Ask me later waits a day, and a second time stops it for the release", () => {
    const open = view({ steps: [stepItem("a")] });
    const once = view({ ...open, firstRun: nextFirstRun(undefined, "later", [], "2.2.0", NOW) });
    expect(once.firstRun).toEqual({ release: "2.2.0", laterUntil: NOW + FIRST_RUN_LATER_MS, snoozes: 1 });
    expect(firstRunPending(once, "2.2.0", NOW + FIRST_RUN_LATER_MS - 1)).toBe(false);
    expect(firstRunPending(once, "2.2.0", NOW + FIRST_RUN_LATER_MS)).toBe(true);
    const twice = view({ ...open, firstRun: nextFirstRun(once.firstRun, "later", [], "2.2.0", NOW + FIRST_RUN_LATER_MS) });
    expect(twice.firstRun?.snoozes).toBe(2);
    expect(firstRunPending(twice, "2.2.0", NOW + 10 * FIRST_RUN_LATER_MS)).toBe(false);
    // Nor is the wait ending: closing would keep what it lists as seen.
    expect(firstRunNeedsClosing(twice, "2.2.0", NOW + 10 * FIRST_RUN_LATER_MS)).toBe(false);
    // Snoozing is not seeing: the next release still lists it.
    expect(firstRunPending(twice, "2.3.0", NOW + 10 * FIRST_RUN_LATER_MS)).toBe(true);
    expect(nextFirstRun(twice.firstRun, "later", [], "2.3.0", NOW).snoozes).toBe(1);
  });

  test("a second tab's Ask me later neither spends the second snooze nor reopens a release", () => {
    const once = nextFirstRun(undefined, "later", [], "2.2.0", NOW);
    expect(nextFirstRun(once, "later", [], "2.2.0", NOW + 5000)).toEqual(once);
    const closed = nextFirstRun(once, "seen", ["a"], "2.2.0", NOW + 6000);
    expect(nextFirstRun(closed, "later", [], "2.2.0", NOW + 7000)).toEqual(closed);
  });

  test("an Action needed item is not taken for a step of the same id", () => {
    const stepSeen = view({ steps: [stepItem("panel-gate")], firstRun: { release: "2.2.0", seen: ["panel-gate"], closed: true } });
    expect(firstRunIds(stepSeen)).toEqual(["panel-gate"]);
    const later = { ...stepSeen, steps: [stepItem("panel-gate", "done")], actions: [actionItem("panel-gate")] };
    expect(firstRunIds(later)).toEqual(["action:panel-gate"]);
    expect(firstRunPending(later, "2.3.0", NOW)).toBe(true);
    const both = view({ steps: [stepItem("panel-gate", "todo", { title: "Panel gate" })], actions: [actionItem("panel-gate", { title: "Panel gate needs attention" })] });
    expect(returnBarHtml(both, "action:panel-gate")).toInclude("<strong>Panel gate needs attention</strong>");
    expect(returnBarHtml(both, "panel-gate")).toInclude("<strong>Panel gate</strong>");
  });

  test("a release with nothing due is closed, so what turns up later in it waits", () => {
    const quiet = view({ usageSharing: sharing(true), steps: [stepItem("a", "done")] });
    expect(firstRunNeedsClosing(quiet, "2.2.0", NOW)).toBe(true);
    expect(firstRunNeedsClosing({ ...quiet, firstRun: { release: "2.2.0", seen: [], closed: true } }, "2.2.0", NOW)).toBe(false);
    expect(firstRunNeedsClosing(view({ steps: [stepItem("a")] }), "2.2.0", NOW)).toBe(false);
    expect(firstRunNeedsClosing({ ...quiet, hidden: true }, "2.2.0", NOW)).toBe(false);
    const snoozed = { ...quiet, firstRun: { release: "2.2.0", laterUntil: NOW + 1, snoozes: 1 } };
    expect(firstRunNeedsClosing(snoozed, "2.2.0", NOW)).toBe(false);
    expect(firstRunNeedsClosing(snoozed, "2.2.0", NOW + 2)).toBe(true);
  });

  test("the record is the administrator's own, next to their skips", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-guide-"));
    try {
      const file = join(dir, "setup.json");
      const source = { core: [{ id: "one", level: "secure" as const, title: "One", href: "/one", check: () => ({ state: "todo" as const, reason: "r" }) }], addons: [] };
      changeSetupPrefs("admin", { firstRun: "later", ids: [], release: "2.2.0", now: NOW }, file);
      changeSetupPrefs("admin", { firstRun: "seen", ids: firstRunIds(await setupView("admin", file, source)), release: "2.2.0", now: NOW }, file);
      changeSetupPrefs("admin", { firstRun: "later", ids: [], release: "2.2.0", now: NOW + 1000 }, file);
      changeSetupPrefs("admin", { skip: "one" }, file);
      expect(readSetupPrefs(file).admin).toEqual({ skipped: ["one"], firstRun: { release: "2.2.0", seen: ["one"], closed: true } });
      expect((await setupView("admin", file, source)).firstRun).toEqual({ release: "2.2.0", seen: ["one"], closed: true });
      expect((await setupView("ops", file, source)).firstRun).toBeUndefined();
      changeSetupPrefs("admin", { firstRun: "reset" }, file);
      expect(readSetupPrefs(file).admin).toEqual({ skipped: ["one"] });
      const stale = { release: "2.2.0", seen: ["one"], closed: true as const };
      changeSetupPrefs("admin", { firstRun: "seen", ids: [], release: "2.2.0", ifUnchanged: stale }, file);
      expect(readSetupPrefs(file).admin).toEqual({ skipped: ["one"] });
      changeSetupPrefs("admin", { firstRun: "seen", ids: [], release: "2.2.0", ifUnchanged: null }, file);
      expect(readSetupPrefs(file).admin?.firstRun).toEqual({ release: "2.2.0", seen: [], closed: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what the pop-up shows", () => {
  test("usage sharing first, only while unanswered", () => {
    const asking = firstRunHtml(view({ usageSharing: sharing(false), steps: [stepItem("a")] }), "v2.2.0");
    expect(asking).toInclude("Addons v2.2.0 is installed.");
    expect(asking.indexOf('data-guide-page="consent"')).toBeLessThan(asking.indexOf('data-guide-page="open"'));
    expect(asking).toInclude("data-guide-share=\"true\"");
    expect(firstRunHtml(view({ usageSharing: sharing(true), steps: [stepItem("a")] }), "2.2.0")).not.toInclude("data-guide-page=\"consent\"");
  });

  test("every row opens Setup at it: Action needed first, then what was not listed before", () => {
    const html = firstRunHtml(view({
      actions: [actionItem("token-scope")],
      steps: [stepItem("old"), stepItem("new"), stepItem("done", "done")],
      firstRun: { release: "2.1.0", seen: ["old"], closed: true },
    }), "2.2.0");
    expect(html).toInclude('href="/addons/setup#action%3Atoken-scope"');
    const order = ["#action%3Atoken-scope", "#new", "#old"].map((hash) => html.indexOf(`href="/addons/setup${hash}"`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).not.toInclude("#done");
    expect(html).not.toInclude("/addons/x/");
  });

  test("the steps of an addon still off share one row, and a lone one keeps its own title", () => {
    const off = { name: "system-tweaks", title: "System Tweaks", enabled: false };
    const html = firstRunHtml(view({ steps: [
      stepItem("cert", "todo", { addon: off }), stepItem("jails", "todo", { addon: off }), stepItem("skipped", "skipped", { addon: off }),
      stepItem("keys", "todo", { addon: { name: "security-keys", title: "Security Keys", enabled: false } }),
      stepItem("on-1", "todo", { addon: { name: "dns", title: "DNS", enabled: true } }), stepItem("on-2", "todo", { addon: { name: "dns", title: "DNS", enabled: true } }),
    ] }), "2.2.0");
    expect(html).toInclude("<strong>Enable System Tweaks</strong><small>Title cert, Title jails</small>");
    expect([...html.matchAll(/setup#([\w-]+)/g)].map((match) => match[1])).toEqual(["cert", "keys", "on-1", "on-2"]);
    expect(html).toInclude("<strong>Title keys</strong><small>Reason keys</small>");
  });

  test("a fresh server is offered its hardening before anything that needs a domain", () => {
    const html = firstRunHtml(view({ steps: [stepItem("connect", "todo", { level: "domain" }), stepItem("backups", "todo", { level: "sites" }), stepItem("cert")] }), "2.2.0");
    expect([...html.matchAll(/setup#([\w-]+)/g)].map((match) => match[1])).toEqual(["cert", "connect", "backups"]);
  });

  test("a long list ends with how many more Setup has, and nothing to show is empty", () => {
    const many = view({ steps: Array.from({ length: 8 }, (_, n) => stepItem(`s${n}`)) });
    expect(firstRunHtml(many, "2.2.0")).toInclude("And 2 more in Setup.");
    expect(firstRunHtml(view({ usageSharing: sharing(true) }), "2.2.0")).toBe("");
  });

  test("the bar names the step and links back to it", () => {
    const bar = returnBarHtml(view({ steps: [stepItem("panel-gate", "todo", { title: "Panel <gate>" })] }), "panel-gate");
    expect(bar).toInclude("<strong>Panel &lt;gate&gt;</strong>");
    expect(bar).toInclude('href="/addons/setup#panel-gate"');
    expect(returnBarHtml(view(), "gone")).not.toInclude("<strong>");
  });
});

describe("a link out of Setup", () => {
  test("carries its step to pages it opens, but not to Setup or other sites", () => {
    expect(returnHref("/addons/firewall/#hetzner-card", "hetzner-firewall")).toBe("/addons/firewall/?clp-setup=hetzner-firewall#hetzner-card");
    expect(returnHref("/admin/settings", "panel-hostname")).toBe("/admin/settings?clp-setup=panel-hostname");
    expect(returnHref("/addons/dns/?tab=mode#dns-mode", "dns-automatic")).toBe("/addons/dns/?tab=mode&clp-setup=dns-automatic#dns-mode");
    for (const href of ["/addons/setup#passkeys", "/addons/setup", "https://dash.cloudflare.com/", "//evil.example/"]) {
      expect(returnHref(href, "x")).toBe(href);
    }
  });

  test("Setup's step buttons and Fix buttons are tagged", () => {
    const html = setupPanelHtml(view({
      actions: [actionItem("token-scope", { href: "/addons/dns/?a=1#card" })],
      steps: [stepItem("remote-backups", "todo", { href: "/admin/remote-backup" })],
    }));
    expect(html).toInclude('href="/addons/dns/?a=1&amp;clp-setup=action%3Atoken-scope#card"');
    expect(html).toInclude('href="/admin/remote-backup?clp-setup=remote-backups"');
  });

  test("so is the button that copies the hostname and opens Custom Domain", () => {
    const html = setupPanelHtml(view({
      steps: [stepItem("panel-hostname", "todo", { level: "domain", href: "/admin/settings", addon: { name: "dns", title: "DNS", enabled: true } })],
      context: { customDomain: null, dnsConnected: true, dnsAutomatic: true, dnsPanelHost: "k7.example.com", dnsZones: ["example.com"], serverIps: { ipv4: null, ipv6: null } },
    }));
    expect(html).toInclude('data-setup-open-url="/admin/settings?clp-setup=panel-hostname"');
  });

  test("the loader is safe inside CloudPanel's Twig templates", () => {
    for (const delimiter of ["{{", "{%", "{#"]) expect(SETUP_GUIDE_LOADER).not.toInclude(delimiter);
  });
});

test("Setup offers the pop-up again only while it would list something", () => {
  const again = "data-setup-guide-again";
  expect(setupPanelHtml(view({ usageSharing: sharing(true), steps: [stepItem("a")] }))).toInclude(again);
  expect(setupPanelHtml(view({ usageSharing: sharing(false), steps: [stepItem("a", "done")] }))).toInclude(again);
  expect(setupPanelHtml(view({ usageSharing: sharing(true), steps: [stepItem("a", "done")] }))).not.toInclude(again);
  expect(setupPanelHtml(view({ usageSharing: sharing(true), steps: [stepItem("a")], hidden: true }))).not.toInclude(again);
});
