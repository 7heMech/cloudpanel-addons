// The Setup guide: when the pop-up a release opens with is due, what it and
// the bar back to Setup show, and the step a link out of Setup carries.
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADDONS, addonNoticeKeys } from "../addons/catalog";
import SETUP_GUIDE_LOADER from "../lib/assets/setup-guide-loader.client.js" with { type: "text" };
import SETUP_GUIDE_SCRIPT from "../lib/assets/setup-guide.client.js" with { type: "text" };
import SETUP_CLIENT_JS from "../lib/assets/setup.client.js" with { type: "text" };
import SETUP_PAGE_JS from "../manager/setup-page.client.js" with { type: "text" };
import {
  changeSetupPrefs, FIRST_RUN_LATER_MS, firstRunHasItems, firstRunIds, firstRunNeedsClosing, firstRunPending, headerBadge, nextFirstRun,
  readSetupPrefs, setupView, updateEntries,
  type ActionItem, type SetupItem, type SetupView,
} from "../manager/setup";
import { runManagerAction, type ManagerOps } from "../manager/action";
import { returnHref, setupPanelHtml } from "../manager/setup-view";
import { firstRunHtml, returnBarHtml } from "../manager/first-run-view";
import { stdio } from "../lib/stdio";

const NOW = Date.UTC(2026, 11, 20, 9);

function stepItem(id: string, state: SetupItem["state"] = "todo", over: Partial<SetupItem> = {}): SetupItem {
  return { id, level: "secure", title: `Title ${id}`, href: `/addons/x/#${id}`, addon: null, state, reason: `Reason ${id}`, ...over };
}

function actionItem(id: string, over: Partial<ActionItem> = {}): ActionItem {
  return { id, title: `Fix ${id}`, reason: `Broken ${id}`, href: "/addons/x/#card", addon: null, ...over };
}

function view(over: Partial<SetupView> = {}): SetupView {
  return { off: false, actions: [], steps: [], ...over };
}

const sharing = (answered: boolean): SetupView["usageSharing"] => ({
  answered, enabled: false, lastSentAt: null,
  payload: { v: 1, current: "2.2.0", arch: "x64", channel: "stable" } as unknown as NonNullable<SetupView["usageSharing"]>["payload"],
});

// Real notices: 2.2.0 changed DNS and Git and added Redirects; 2.1.3 changed Git.
const updated = (over: Partial<SetupView> = {}, since = "2.1.3", seen: string[] = []) =>
  view({ usageSharing: sharing(true), enabledAddons: ["dns"], news: { since, seen }, ...over });
const fresh = (over: Partial<SetupView> = {}) => updated({ usageSharing: sharing(false), ...over }, "2.2.0");

/** Runs `clp-addons action manager` as root against a folder of its own, 2.1.3 updated to 2.2.0. */
async function asRoot(body: (run: (...argv: string[]) => Promise<SetupView>, files: { setupFile: string }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "clp-guide-root-"));
  const getuid = process.getuid;
  Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });
  const write = spyOn(stdio, "out").mockImplementation(() => {});
  try {
    const options = { setupFile: join(dir, "setup.json"), checksFile: join(dir, "checks.json"), newsFile: join(dir, "news-seen.json"), sinceFile: join(dir, "news-since"), version: "2.2.0" };
    writeFileSync(options.sinceFile, "2.1.3\n");
    await body(async (...argv) => {
      write.mockClear();
      const code = await runManagerAction(argv, {} as ManagerOps, options);
      const reply = JSON.parse(String(write.mock.calls.at(-1)![0])) as { data: SetupView; error?: string };
      if (code !== 0) throw new Error(reply.error);
      return reply.data;
    }, options);
  } finally {
    write.mockRestore();
    Object.defineProperty(process, "getuid", { value: getuid, configurable: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("when the pop-up is due", () => {
  test("a fresh install asks about usage sharing and nothing more, once", () => {
    const open = { steps: [stepItem("a")], actions: [actionItem("x")] };
    expect(firstRunPending(fresh(open), "2.2.0", NOW)).toBe(true);
    expect(firstRunPending(fresh({ ...open, usageSharing: sharing(true) }), "2.2.0", NOW)).toBe(false);
    expect(updateEntries(fresh(open), "2.2.0")).toEqual([]);
    // An rc's notices are on the line a fresh install already has.
    expect(updateEntries(fresh(), "v2.2.0-rc.5")).toEqual([]);
  });

  test("an update is due while an enabled addon has notices, and then lists new addons that are off too", () => {
    expect(firstRunPending(updated(), "2.2.0", NOW)).toBe(true);
    expect(updateEntries(updated({ enabledAddons: ["git", "dns"] }), "2.2.0").map((entry) => [entry.name, entry.kind, entry.enabled]))
      .toEqual([["dns", "changed", true], ["git", "changed", true], ["redirects", "new", false]]);
    // An addon that is off and only changed is news on the Addons page alone.
    expect(updateEntries(updated(), "2.2.0").map((entry) => entry.name)).toEqual(["dns", "redirects"]);
    expect(firstRunPending(updated({ news: undefined }), "2.2.0", NOW)).toBe(false);
    // An addon that is new and off opens nothing by itself.
    const added = updated({ enabledAddons: ["security-keys"] });
    expect(firstRunPending(added, "2.2.0", NOW)).toBe(false);
    expect(firstRunNeedsClosing(added, "2.2.0", NOW)).toBe(true);
    expect(firstRunHasItems(added, "2.2.0")).toBe(false);
    expect(firstRunHtml({ ...added, usageSharing: sharing(false) }, "2.2.0")).not.toInclude('data-guide-page="update"');
  });

  test("never while Setup is off", () => {
    expect(firstRunPending(updated({ off: true, usageSharing: sharing(false) }), "2.2.0", NOW)).toBe(false);
  });

  test("once dealt with, only a later release with a newer notice brings it back", () => {
    const seen = updated({ firstRun: nextFirstRun(undefined, "seen", firstRunIds(updated(), "2.2.0"), "2.2.0", NOW) });
    expect(seen.firstRun).toMatchObject({ release: "2.2.0", closed: true });
    expect(firstRunPending(seen, "2.2.0", NOW)).toBe(false);
    expect(firstRunPending(seen, "2.2.1", NOW)).toBe(false);
    expect(firstRunPending({ ...seen, steps: [stepItem("c")], actions: [actionItem("x")] }, "2.2.1", NOW)).toBe(false);
    const newer = { ...seen, enabledAddons: ["dns", "git"] };
    expect(firstRunPending(newer, "2.2.0", NOW)).toBe(false);
    expect(firstRunPending(newer, "2.2.1", NOW)).toBe(true);
    expect(updateEntries(newer, "2.2.1").map((entry) => entry.name)).toEqual(["git"]);
    // Dealt with is not read: it can still be shown again.
    expect(updateEntries(seen, "2.2.0", true).map((entry) => entry.name)).toEqual(["dns", "redirects"]);
    expect(firstRunHasItems(seen, "2.2.0")).toBe(true);
    // Disabling an addon across a later release close keeps its earlier seen keys.
    const disabledClosed = nextFirstRun(seen.firstRun, "seen", ["redirects@2.2.0"], "2.2.1", NOW);
    expect(disabledClosed.seen).toEqual(expect.arrayContaining(firstRunIds(updated(), "2.2.0")));
    expect(firstRunPending(updated({ firstRun: disabledClosed }), "2.2.2", NOW)).toBe(false);
  });

  test("notices read on the Addons page are not news to anyone", () => {
    const read = updated({}, "2.1.3", firstRunIds(updated(), "2.2.0"));
    expect(firstRunPending(read, "2.2.0", NOW)).toBe(false);
    expect(firstRunHasItems(read, "2.2.0")).toBe(false);
    expect(firstRunHasItems(updated({ ...read, usageSharing: sharing(false) }, "2.1.3", read.news!.seen), "2.2.0")).toBe(false);
  });

  test("Ask later waits a day, and a second time stops it for the release", () => {
    const open = updated();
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
    expect(firstRunPending(twice, "2.2.1", NOW + 10 * FIRST_RUN_LATER_MS)).toBe(true);
    expect(nextFirstRun(twice.firstRun, "later", [], "2.3.0", NOW).snoozes).toBe(1);
  });

  test("a second tab's Ask later neither spends the second snooze nor reopens a release", () => {
    const once = nextFirstRun(undefined, "later", [], "2.2.0", NOW);
    expect(nextFirstRun(once, "later", [], "2.2.0", NOW + 5000)).toEqual(once);
    const closed = nextFirstRun(once, "seen", ["a"], "2.2.0", NOW + 6000);
    expect(nextFirstRun(closed, "later", [], "2.2.0", NOW + 7000)).toEqual(closed);
  });

  test("the bar names an Action needed item, not a step of the same id", () => {
    const both = view({ steps: [stepItem("panel-gate", "todo", { title: "Panel gate" })], actions: [actionItem("panel-gate", { title: "Panel gate needs attention" })] });
    expect(returnBarHtml(both, "action:panel-gate")).toInclude("<strong>Panel gate needs attention</strong>");
    expect(returnBarHtml(both, "panel-gate")).toInclude("<strong>Panel gate</strong>");
  });

  test("a release with nothing due is closed, so what turns up later in it waits", () => {
    const quiet = view({ usageSharing: sharing(true), steps: [stepItem("a", "done")] });
    expect(firstRunNeedsClosing(quiet, "2.2.0", NOW)).toBe(true);
    expect(firstRunNeedsClosing({ ...quiet, firstRun: { release: "2.2.0", seen: [], closed: true } }, "2.2.0", NOW)).toBe(false);
    expect(firstRunNeedsClosing(updated(), "2.2.0", NOW)).toBe(false);
    expect(firstRunNeedsClosing(fresh(), "2.2.0", NOW)).toBe(false);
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
      changeSetupPrefs("admin", { firstRun: "seen", ids: ["dns@2.2.0#1"], release: "2.2.0", now: NOW }, file);
      changeSetupPrefs("admin", { firstRun: "later", ids: [], release: "2.2.0", now: NOW + 1000 }, file);
      changeSetupPrefs("admin", { skip: "one" }, file);
      expect(readSetupPrefs(file).admin).toEqual({ skipped: ["one"], firstRun: { release: "2.2.0", seen: ["dns@2.2.0#1"], closed: true } });
      expect((await setupView("admin", file, source)).firstRun).toEqual({ release: "2.2.0", seen: ["dns@2.2.0#1"], closed: true });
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

test("root answers with the release notices, and Got it keeps their keys for that administrator", async () => {
  await asRoot(async (run, { setupFile }) => {
    // The one enabled addon; root reads what it checks once a minute.
    const checks = join(setupFile, "../checks.json");
    writeFileSync(checks, JSON.stringify({ v: 3, gen: 0, at: Date.now(), actions: [], steps: [], enabledAddons: ["dns"] }));
    expect((await run("setup", "--user=ops")).news).toEqual({ since: "2.1.3", seen: [] });
    const after = await run("setup-pref", "--user=ops", "--first-run=seen");
    expect(after.firstRun).toMatchObject({ release: "2.2.0", closed: true });
    expect(after.firstRun!.seen).toContain("redirects@2.2.0");
    expect(after.news!.seen).toEqual([]);
    expect(Object.keys(JSON.parse(readFileSync(setupFile, "utf-8")) as object)).toEqual(["ops"]);
  });
}, 20_000);

test("root starts, finishes and starts a guide again, and takes only real steps and guides", async () => {
  await asRoot(async (run, { setupFile }) => {
    const pref = (user: string, change: string) => run("setup-pref", `--user=${user}`, change);
    const marks = ["staging-copy", "staging-promote"];
    // Marks count only while Stager is on; root reads what it checks once a minute.
    writeFileSync(join(setupFile, "../checks.json"), JSON.stringify({ v: 3, gen: 0, at: Date.now(), actions: [], steps: [stepItem("dns-connection"), stepItem("dns-automatic", "todo", { requires: ["dns-connection"] })], enabledAddons: ["stager"] }));
    expect((await pref("ops", "--start=staging-clones-live-dns")).guides).toEqual(["staging-clones-live-dns"]);
    expect((await run("setup", "--user=second")).guides).toBeUndefined();
    for (const id of ["dns-connection", "dns-automatic"]) await pref("ops", `--skip=${id}`);
    for (const id of marks) await pref("ops", `--mark=${id}`);
    // Nothing is open, which the web server sees; root checks it before it forgets the guide.
    const ended = await pref("ops", "--finished=1");
    expect(ended.guides).toBeUndefined();
    expect(ended.markedIds).toEqual(marks);
    // Undone later, it stays ended.
    expect((await pref("ops", "--unmark=staging-copy")).guides).toBeUndefined();
    // One step is open again, so starting goes on from there; with none open it starts over.
    expect((await pref("ops", "--start=staging-clones-live-dns")).markedIds).toEqual(["staging-promote"]);
    expect((await pref("ops", "--finished=1")).guides).toEqual(["staging-clones-live-dns"]);
    await pref("ops", "--mark=staging-copy");
    const over = await pref("ops", "--start=staging-clones-live-dns");
    expect([over.guides, over.markedIds, over.skippedIds]).toEqual([["staging-clones-live-dns"], undefined, undefined]);
    expect((await pref("ops", "--stop=staging-clones-live-dns")).guides).toBeUndefined();
    expect(readSetupPrefs(setupFile)).toEqual({});
    // A checked step is never marked by hand.
    for (const wrong of ["--mark=dns-connection", "--mark=nothing", "--start=nothing", "--stop=nothing", "--skip=nothing", "--hidden=true"]) {
      expect(await pref("ops", wrong).catch((error: Error) => error.message)).toBeString();
    }
    expect(readSetupPrefs(setupFile)).toEqual({});
  });
}, 20_000);

describe("what the pop-up shows", () => {
  const footOf = (html: string, page: string) => html.slice(html.indexOf("guide-foot", html.indexOf(`data-guide-page="${page}"`))).split("</section>")[0]!;

  test("a fresh install: usage sharing alone, its three answers in one row", () => {
    const html = firstRunHtml(fresh({ steps: [stepItem("a")], actions: [actionItem("x")] }), "v2.2.0", "ops");
    expect(html).toInclude('aria-labelledby="clp-guide-consent" data-release="v2.2.0" data-user="ops"');
    expect(html).toInclude("CloudPanel Addons v2.2.0 is installed.");
    expect(html).toInclude('data-guide-share="true"');
    expect(html).toInclude('data-guide-share="false"');
    expect(html.match(/data-guide-page=/g)).toHaveLength(1);
    expect(footOf(html, "consent")).toInclude('data-guide-finish="later">Ask later</button>');
    expect(footOf(html, "consent").match(/<(?:button|a) /g)).toHaveLength(3);
    for (const gone of ["Step 1 of 2", "Open Setup", "check it out", "What Setup has open", "What&#x27;s new"]) expect(html).not.toInclude(gone);
    expect(firstRunHtml(fresh({ usageSharing: sharing(true), steps: [stepItem("a")] }), "2.2.0")).toBe("");
  });

  test("an update: what changed, new addons last, and Got it", () => {
    const html = firstRunHtml(updated({ enabledAddons: ["dns", "git"] }), "2.2.0");
    expect(html).toInclude(">What&#x27;s new in v2.2.0</h2>");
    expect(html).not.toInclude("Step ");
    expect(html).not.toInclude('data-guide-page="consent"');
    const order = ["<strong>DNS</strong>", "<strong>Git Deploy</strong>", "<strong>Redirects</strong>"].map((title) => html.indexOf(title));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // New or changed, a row leads to its notes on the Addons page.
    for (const name of ["dns", "git", "redirects"]) expect(html).toInclude(`href="/addons/#addon-${name}"`);
    expect(html).toInclude('href="/addons/update#release-changes"');
    expect(footOf(html, "update")).toInclude('data-guide-finish="seen">Got it</button>');
    // Closing it is reading it; only the usage question is put off.
    expect(html).toInclude('data-guide-finish="seen" aria-label="Close"');
    expect(html).not.toInclude("later");
  });

  test("enabled addons that changed come before enabled new ones, then new ones that are off", () => {
    const titles = (enabledAddons: string[]) => [...firstRunHtml(updated({ enabledAddons }), "2.2.0").matchAll(/guide-row-head"><strong>([^<]+)</g)].map((match) => match[1]);
    // The catalog lists Redirects before DNS, so only the kind can put DNS first.
    expect(updateEntries(updated({ enabledAddons: ["dns", "redirects"] }), "2.2.0").map((entry) => entry.name)).toEqual(["redirects", "dns"]);
    expect(titles(["dns", "redirects"])).toEqual(["DNS", "Redirects"]);
    expect(titles(["dns"])).toEqual(["DNS", "Redirects"]);
    const all = titles(Object.keys(ADDONS));
    expect(all).toHaveLength(6);
    expect(all).not.toContain("Redirects");
  });

  test("Open Setup only while Setup has something open", () => {
    expect(firstRunHtml(updated({ guides: ["secure"], steps: [stepItem("a", "done"), stepItem("b", "skipped")] }), "2.2.0")).not.toInclude("Open Setup");
    expect(firstRunHtml(updated({ steps: [stepItem("a")] }), "2.2.0")).not.toInclude("Open Setup");
    expect(footOf(firstRunHtml(updated({ guides: ["secure"], steps: [stepItem("a")] }), "2.2.0"), "update")).toInclude('href="/addons/setup">Open Setup</a>');
    expect(footOf(firstRunHtml(updated({ actions: [actionItem("x")] }), "2.2.0"), "update")).toInclude("Open Setup");
  });

  test("Action needed leads the summary, each opening Setup at it", () => {
    const html = firstRunHtml(updated({ actions: ["a", "b", "c", "d"].map((id) => actionItem(id)) }), "2.2.0");
    expect(html).toInclude('href="/addons/setup#action%3Aa"');
    expect(html.indexOf("Fix a")).toBeLessThan(html.indexOf("<strong>DNS</strong>"));
    expect(html).not.toInclude("Fix d");
    expect(html).toInclude("And 1 more in Setup.");
  });

  test("usage sharing before an update's summary says a second step follows", () => {
    const html = firstRunHtml(updated({ usageSharing: sharing(false), steps: [stepItem("a")] }), "2.2.0");
    expect(html.indexOf('data-guide-page="consent"')).toBeLessThan(html.indexOf('data-guide-page="update"'));
    expect(html).toInclude("Step 1 of 2. What&#x27;s new in v2.2.0 comes next.");
    expect(html).toInclude("Step 2 of 2");
    expect(footOf(html, "consent")).not.toInclude("Open Setup");
  });

  test("a long list keeps the new addon and says how many more there are", () => {
    const html = firstRunHtml(updated({ enabledAddons: Object.keys(ADDONS).filter((name) => name !== "redirects") }), "2.2.0");
    const total = updateEntries(updated({ enabledAddons: Object.keys(ADDONS).filter((name) => name !== "redirects") }), "2.2.0").length;
    expect(total).toBeGreaterThan(6);
    expect(html).toInclude("<strong>Redirects</strong>");
    expect(html).toInclude(`And ${total - 6} more on the`);
  });

  test("new disabled addons use spare slots up to six when few enabled addons changed", () => {
    const empty = updated({ enabledAddons: ["dns"] }, "0.0.0");
    const entries = updateEntries(empty, "2.2.0");
    expect(entries.length).toBeGreaterThan(2);
    expect(entries.length).toBeLessThanOrEqual(6);
    const html = firstRunHtml(empty, "2.2.0");
    for (const entry of entries) expect(html).toInclude(`<strong>${entry.title}</strong>`);
    expect(html).not.toInclude("more on the");
  });

  test("the bar names the step and links back to it", () => {
    const bar = returnBarHtml(view({ steps: [stepItem("panel-gate", "todo", { title: "Panel <gate>" })] }), "panel-gate");
    expect(bar).toInclude("<strong>Panel &lt;gate&gt;</strong>");
    expect(bar).toInclude('href="/addons/setup#panel-gate"');
    expect(returnBarHtml(view(), "gone")).not.toInclude("<strong>");
    expect(bar).toInclude("Setup checks it again when you go back.");
    // Setup cannot check this one, so going back is when to say it is done.
    const byHand = returnBarHtml(view(), "staging-copy");
    expect(byHand).toInclude("<strong>Create a staging copy</strong>");
    expect(byHand).toInclude("Mark it as done when you go back.");
    expect(byHand).not.toInclude("checks it again");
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
      guides: ["secure"],
      actions: [actionItem("token-scope", { href: "/addons/dns/?a=1#card" })],
      steps: [stepItem("remote-backups", "todo", { href: "/admin/remote-backup" })],
    }));
    expect(html).toInclude('href="/addons/dns/?a=1&amp;clp-setup=action%3Atoken-scope#card"');
    expect(html).toInclude('href="/admin/remote-backup?clp-setup=remote-backups"');
  });

  test("so is the button that copies the hostname and opens Custom Domain", () => {
    const html = setupPanelHtml(view({
      guides: ["domain"],
      steps: [stepItem("panel-hostname", "todo", { level: "domain", href: "/admin/settings", addon: { name: "dns", title: "DNS", enabled: true } })],
      context: { customDomain: null, dnsConnected: true, dnsAutomatic: true, dnsPanelHost: "k7.example.com", dnsZones: ["example.com"], serverIps: { ipv4: null, ipv6: null } },
    }));
    expect(html).toInclude('data-setup-open-url="/admin/settings?clp-setup=panel-hostname"');
  });

  test("the loader is safe inside CloudPanel's Twig templates", () => {
    for (const delimiter of ["{{", "{%", "{#"]) expect(SETUP_GUIDE_LOADER).not.toInclude(delimiter);
  });
});

test("Setup offers the pop-up again only while there is an update summary to show", () => {
  const again = "data-setup-guide-again";
  expect(setupPanelHtml(updated(), "2.2.0")).toInclude(again);
  expect(setupPanelHtml(updated({ usageSharing: sharing(false) }), "2.2.0")).toInclude(again);
  expect(setupPanelHtml(fresh(), "2.2.0")).not.toInclude(again);
  expect(setupPanelHtml(fresh({ usageSharing: sharing(true), steps: [stepItem("a")], actions: [actionItem("x")] }), "2.2.0")).not.toInclude(again);
});

describe("the badge on CloudPanel's Addons link", () => {
  test("stands for Action needed and the guides this administrator started, never for steps nobody asked about", () => {
    const steps = [stepItem("a"), stepItem("off", "todo", { addon: { name: "firewall", title: "Firewall", enabled: false } })];
    const none = { actions: 0, setup: false, news: false };
    expect(headerBadge(view({ enabledAddons: ["git"], steps }), "2.2.0")).toEqual(none);
    expect(headerBadge(view({ enabledAddons: ["git"], steps, actions: [actionItem("x")] }), "2.2.0")).toEqual({ ...none, actions: 1 });
    expect(headerBadge(view({ guides: ["secure"], steps }), "2.2.0")).toEqual({ ...none, setup: true });
    expect(headerBadge(view({ guides: ["domain"], steps }), "2.2.0")).toEqual(none);
    expect(headerBadge(view({ guides: ["secure"], steps, off: true }), "2.2.0")).toEqual(none);
    expect(headerBadge(view({ guides: ["secure"], steps: [stepItem("a", "done"), stepItem("b", "skipped")] }), "2.2.0")).toEqual(none);
    expect(headerBadge(view({ guides: ["gone-since"], steps }), "2.2.0")).toEqual(none);
  });

  test("unread notices of enabled addons count until read on the Addons page, with Setup off too", () => {
    expect(headerBadge(updated({ off: true }), "2.2.0")).toEqual({ actions: 0, setup: false, news: true });
    // DNS, Git and more changed and Redirects is new, but none of them is on.
    expect(headerBadge(updated({ enabledAddons: ["security-keys"] }), "2.2.0").news).toBe(false);
    expect(headerBadge(updated({ enabledAddons: ["security-keys", "redirects"] }), "2.2.0").news).toBe(true);
    // Got it closes the pop-up for one administrator; the notices stay unread.
    expect(headerBadge(updated({ firstRun: { release: "2.2.0", seen: firstRunIds(updated(), "2.2.0"), closed: true } }), "2.2.0").news).toBe(true);
    const everything = Object.keys(ADDONS).flatMap((name) => addonNoticeKeys(name, "2.2.0", "2.1.3"));
    expect(headerBadge(updated({}, "2.1.3", everything), "2.2.0").news).toBe(false);
  });

  /** The loader on a CloudPanel page: a stand-in link, the tab's storage, and the server's answer. */
  async function load(answer: unknown, storage: Record<string, string> = {}, link = true, status = 200, viewer = "ops") {
    let mark: { className: string; textContent: string; setAttribute(): void; remove(): void } | null = null;
    const anchor = {
      title: "Addons", label: null as string | null,
      getAttribute: (name: string) => name === "data-user" ? viewer : null, querySelector: () => mark, appendChild: (child: typeof mark) => { mark = child; },
      setAttribute: (_name: string, value: string) => { anchor.label = value; }, removeAttribute: () => { anchor.label = null; },
    };
    const state = () => ({ badge: mark && `${mark.className}${mark.textContent}`, title: anchor.title, label: anchor.label });
    const listeners: Record<string, ((event: unknown) => void)[]> = {};
    const window = { addEventListener: (type: string, fn: (event: unknown) => void) => { (listeners[type] ??= []).push(fn); } } as Record<string, unknown>;
    const document = {
      body: { style: {} }, querySelector: (selector: string) => link && selector === ".header .clp-addon-nav" ? anchor : null,
      createElement: () => ({ className: "", textContent: "", setAttribute() {}, remove() { mark = null; } }),
    };
    const sessionStorage = { getItem: (key: string) => storage[key] ?? null, setItem: (key: string, value: string) => { storage[key] = value; }, removeItem: (key: string) => { delete storage[key]; } };
    const Element = { prototype: { attachShadow() {} } };
    const location = { href: "https://panel.example/sites", pathname: "/sites" };
    let nextAnswer = answer;
    const fetch = async () => ({ ok: status === 200, json: async () => nextAnswer });
    const guide = new Function("window", "document", "sessionStorage", "location", "history", "Element", "fetch", `${SETUP_GUIDE_LOADER}; return clpGuide;`)(
      window, document, sessionStorage, location, {}, Element, fetch) as { start(ask: boolean): Promise<unknown> };
    const before = state();
    await guide.start(true);
    const pageshow = async (persisted: boolean, reply: unknown) => {
      nextAnswer = reply;
      for (const fn of listeners.pageshow ?? []) fn({ persisted });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return state();
    };
    return { before, after: state(), storage, pageshow };
  }

  test("is amber for Action needed, a dot for the rest, and gone once clear", async () => {
    const amber = await load({ ok: true, badge: { actions: 2, setup: true, news: true, user: "ops" } });
    expect(amber.before.badge).toBeNull();
    expect(amber.after).toEqual({ badge: "clp-addons-badge is-action is-entering!", title: "Addons: 2 items need action", label: "Addons: 2 items need action" });
    expect((await load({ ok: true, badge: { actions: 1, setup: false, news: false, user: "ops" } })).after.title).toBe("Addons: 1 item needs action");
    const dot = await load({ ok: true, badge: { actions: 0, setup: true, news: true, user: "ops" } });
    expect(dot.after).toMatchObject({ badge: "clp-addons-badge is-dot is-entering", title: "Addons: unread changes and open Setup steps" });

    // The next page draws the tab's last answer at once, without the fade, then follows the server.
    const cleared = await load({ ok: true, badge: { actions: 0, setup: false, news: false, user: "ops" } }, amber.storage);
    expect(cleared.before).toMatchObject({ badge: "clp-addons-badge is-action!", title: "Addons: 2 items need action" });
    expect(cleared.after).toEqual({ badge: null, title: "Addons", label: null });
  });

  test("a refused answer clears the badge and the addon pages' Setup link", async () => {
    const kept = { "clp-addons-badge": JSON.stringify({ actions: 2, setup: true, news: false, user: "ops" }), "clp-setup-shown": "attention" };
    for (const [reply, status] of [[{ ok: false }, 200], [{ ok: false }, 502]] as const) {
      const page = await load(reply, { ...kept }, true, status);
      expect(page.before.badge).toBe("clp-addons-badge is-action!");
      expect(page.after).toEqual({ badge: null, title: "Addons", label: null });
      expect(page.storage).toEqual({});
    }
  });

  test("another administrator's badge is never drawn, from the tab or from a late answer", async () => {
    const kept = { "clp-addons-badge": JSON.stringify({ actions: 2, setup: true, news: false, user: "ops" }), "clp-setup-shown": "attention" };
    const mine = { ok: true, badge: { actions: 0, setup: true, news: false, user: "second" } };
    const page = await load(mine, { ...kept }, true, 200, "second");
    expect(page.before).toEqual({ badge: null, title: "Addons", label: null });
    expect(page.after.badge).toBe("clp-addons-badge is-dot is-entering");
    expect(page.storage).toEqual({ "clp-addons-badge": JSON.stringify(mine.badge) });
    // This page was drawn for ops, and the session has since become second's.
    const late = await load(mine, { ...kept });
    expect(late.after.badge).toBeNull();
    expect(late.storage).toEqual({});
  });

  test("a page without the link only keeps the state", async () => {
    const page = await load({ ok: true, badge: { actions: 1, setup: false, news: false, user: "ops" } }, {}, false);
    expect(page.after.badge).toBeNull();
    expect(JSON.parse(page.storage["clp-addons-badge"]!)).toEqual({ actions: 1, setup: false, news: false, user: "ops" });
  });

  test("an Admin Area page without the link clears the previous administrator's Setup link", async () => {
    const kept = { "clp-addons-badge": JSON.stringify({ actions: 2, setup: true, news: false, user: "ops" }), "clp-setup-shown": "attention" };
    const mine = { ok: true, badge: { actions: 0, setup: false, news: false, user: "second" } };
    const page = await load(mine, { ...kept }, false, 200, "second");
    expect(page.storage).toEqual({ "clp-addons-badge": JSON.stringify(mine.badge) });
  });

  test("setup.client.js drops another administrator's Setup chip before fetching and keeps the fresh reply", async () => {
    const storage: Record<string, string> = {
      "clp-addons-badge": JSON.stringify({ actions: 2, setup: true, news: false, user: "ops" }),
      "clp-setup-shown": "attention",
    };
    const makeNode = (user?: string) => ({
      hidden: true,
      classes: new Set<string>(),
      classList: {
        toggle(cls: string, on?: boolean) { if (on) this.add(cls); else this.delete(cls); },
        add(cls: string) { nodeClasses.add(cls); },
        delete(cls: string) { nodeClasses.delete(cls); },
      },
      getAttribute: (name: string) => name === "data-user" ? (user ?? null) : null,
    });
    const chip = makeNode("second");
    const nodeClasses = chip.classes;
    const byId: Record<string, ReturnType<typeof makeNode>> = { "clp-setup-chip": chip };
    const document = { getElementById: (id: string) => byId[id] ?? null };
    const sessionStorage = {
      getItem: (key: string) => storage[key] ?? null,
      setItem: (key: string, value: string) => { storage[key] = value; },
      removeItem: (key: string) => { delete storage[key]; },
    };
    const seen: string[] = [];
    let resolveFetch!: (value: unknown) => void;
    const badgeOrder: string[] = [];
    const clpGuide = {
      start: () => {},
      badge: (state: { user: string } | null) => {
        badgeOrder.push("badge");
        const prev = JSON.parse(storage["clp-addons-badge"] || "null") as { user?: string } | null;
        if (state && prev && prev.user && prev.user !== state.user) delete storage["clp-setup-shown"];
        if (state) storage["clp-addons-badge"] = JSON.stringify(state);
      },
    };
    const fetch = () => new Promise((resolve) => {
      resolveFetch = (value: unknown) => resolve({ ok: true, json: async () => value });
    });
    const wrapped = SETUP_CLIENT_JS.replace("clpSetupShow(reply.data.show, reply.data.attention, true);", "badgeOrder.push('show'); clpSetupShow(reply.data.show, reply.data.attention, true);");
    new Function("document", "sessionStorage", "clpGuide", "fetch", "badgeOrder", "seen", wrapped)(
      document, sessionStorage, clpGuide, fetch, badgeOrder, seen,
    );
    // Before fetch resolves, ops' cached Setup chip must already be cleared and stay hidden.
    expect(chip.hidden).toBe(true);
    expect(storage["clp-setup-shown"]).toBeUndefined();

    // Even if ops' badge was still sitting in storage until the reply arrives, badge() runs before clpSetupShow().
    storage["clp-addons-badge"] = JSON.stringify({ actions: 2, setup: true, news: false, user: "ops" });
    resolveFetch({ ok: true, data: { show: true, attention: false, badge: { actions: 0, setup: true, news: false, user: "second" }, firstRun: false } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(badgeOrder).toEqual(["badge", "show"]);
    expect(chip.hidden).toBe(false);
    expect(storage["clp-setup-shown"]).toBe("1");
    expect(JSON.parse(storage["clp-addons-badge"]!)).toEqual({ actions: 0, setup: true, news: false, user: "second" });
  });

  /** An administrator's page with the loader and setup.client.js running for real, `extra` after them. */
  function setupPage(options: { storage: Record<string, string>; viewer: string; current?: boolean; reply?: () => unknown; stateNode?: { textContent: string }; extra?: string }) {
    const { storage } = options;
    const chip = {
      hidden: true, classList: { toggle() {} },
      getAttribute: (name: string) => name === "data-user" ? options.viewer : name === "aria-current" && options.current ? "page" : null,
    };
    const sessionStorage = { getItem: (key: string) => storage[key] ?? null, setItem: (key: string, value: string) => { storage[key] = value; }, removeItem: (key: string) => { delete storage[key]; } };
    const root = {
      getElementById: (id: string) => id === "setup-page-root" ? { addEventListener() {} } : id === "clp-setup-state" ? options.stateNode ?? null : null,
      querySelector: () => null, querySelectorAll: () => [],
    };
    const globals = {
      window: { addEventListener() {}, matchMedia: () => ({ matches: true }) },
      document: { getElementById: (id: string) => id === "clp-setup-chip" ? chip : null, querySelector: () => null },
      location: { href: "https://panel.example/addons/", pathname: "/addons/", hostname: "panel.example", port: "", protocol: "https:", hash: "", origin: "https://panel.example" },
      Element: { prototype: { attachShadow() {} } },
      history: {}, sessionStorage, CLP_ROOT: root,
      repaintView: (_holder: unknown, html: string) => { options.stateNode!.textContent = html; },
      fetch: async () => options.reply ? { ok: true, json: async () => options.reply!() } : new Promise(() => {}),
    };
    const api = new Function(...Object.keys(globals), `${SETUP_GUIDE_LOADER}\n${SETUP_CLIENT_JS}\n${options.extra ?? "return {};"}`)(...Object.values(globals)) as Record<string, (...args: unknown[]) => Promise<unknown>>;
    return { chip, api };
  }

  test("a Setup link kept for no one or for someone else is never painted, and their badge goes too", () => {
    const badge = (user: string) => JSON.stringify({ actions: 0, setup: true, news: false, user });
    const paint = (storage: Record<string, string>) => ({ shown: !setupPage({ storage, viewer: "second" }).chip.hidden, storage });
    expect(paint({ "clp-setup-shown": "1", "clp-addons-badge": badge("second") }))
      .toEqual({ shown: true, storage: { "clp-setup-shown": "1", "clp-addons-badge": badge("second") } });
    expect(paint({ "clp-setup-shown": "1" })).toEqual({ shown: false, storage: {} });
    expect(paint({ "clp-setup-shown": "1", "clp-addons-badge": badge("ops") })).toEqual({ shown: false, storage: {} });
    expect(paint({ "clp-setup-shown": "1", "clp-addons-badge": JSON.stringify({ actions: 1, setup: true, news: false }) }))
      .toEqual({ shown: false, storage: {} });
  });

  test("refreshing Setup after another administrator signed in keeps the new one's link", async () => {
    const state = (user: string) => JSON.stringify({ show: true, attention: false, badge: { actions: 0, setup: true, news: false, user } });
    const storage: Record<string, string> = {};
    const { api } = setupPage({
      storage, viewer: "ops", current: true, stateNode: { textContent: state("ops") },
      reply: () => ({ ok: true, data: { show: true, attention: true, html: state("second") } }),
      extra: `${SETUP_PAGE_JS}\nreturn { setupRefresh };`,
    });
    expect(storage).toEqual({ "clp-setup-shown": "1", "clp-addons-badge": JSON.stringify({ actions: 0, setup: true, news: false, user: "ops" }) });
    await api.setupRefresh!(null, true);
    expect(storage).toEqual({ "clp-setup-shown": "attention", "clp-addons-badge": JSON.stringify({ actions: 0, setup: true, news: false, user: "second" }) });
  });

  test("bfcache pageshow refreshes the badge from the server", async () => {
    const page = await load({ ok: true, badge: { actions: 0, setup: false, news: true, user: "ops" } });
    expect(page.after.badge).toBe("clp-addons-badge is-dot is-entering");
    const afterBack = await page.pageshow(true, { ok: true, badge: { actions: 0, setup: false, news: false, user: "ops" } });
    expect(afterBack).toEqual({ badge: null, title: "Addons", label: null });
    expect(JSON.parse(page.storage["clp-addons-badge"]!)).toEqual({ actions: 0, setup: false, news: false, user: "ops" });
  });
});

describe("pop-up client transitions and busy locking", () => {
  function runPopup(
    pageSpecs: { id: string; closeOutcome: "later" | "seen"; closeLabel: string }[],
    responder: (url: string, body: Record<string, unknown>) => Promise<unknown>,
  ) {
    type FakeEl = {
      tag: string;
      dataset: Record<string, string>;
      attrs: Record<string, string>;
      className: string;
      textContent: string;
      disabled: boolean;
      hidden: boolean;
      id: string;
      open: boolean;
      children: FakeEl[];
      parent: FakeEl | null;
      listeners: Record<string, ((event: unknown) => void)[]>;
      classList: { add: (name: string) => void; remove: () => void };
      setAttribute: (name: string, value: string) => void;
      hasAttribute: (name: string) => boolean;
      addEventListener: (type: string, fn: (event: unknown) => void) => void;
      querySelector: (selector: string) => FakeEl | null;
      querySelectorAll: (selector: string) => FakeEl[];
      closest: (selector: string) => FakeEl | null;
      appendChild: (child: FakeEl) => FakeEl;
      replaceChildren: (...nodes: FakeEl[]) => void;
      remove: () => void;
      focus: () => void;
      scrollIntoView: () => void;
      showModal: () => void;
      close: () => void;
    };
    const makeEl = (tag: string, init: Partial<Pick<FakeEl, "className" | "dataset" | "attrs" | "id" | "textContent">> = {}): FakeEl => {
      const el: FakeEl = {
        tag, dataset: { ...init.dataset }, attrs: { ...init.attrs }, className: init.className ?? "",
        textContent: init.textContent ?? "", disabled: false, hidden: false, id: init.id ?? "", open: false,
        children: [], parent: null, listeners: {},
        classList: { add: (name) => { el.className = `${el.className} ${name}`.trim(); }, remove: () => {} },
        setAttribute: (name, value) => { el.attrs[name] = value; },
        hasAttribute: (name) => Object.hasOwn(el.attrs, name),
        addEventListener: (type, fn) => { (el.listeners[type] ??= []).push(fn); },
        querySelector: (sel) => el.querySelectorAll(sel)[0] ?? null,
        querySelectorAll: (sel) => {
          const matches: FakeEl[] = [];
          const hit = (node: FakeEl) => {
            if (sel === "[data-guide-page]") return Object.hasOwn(node.dataset, "guidePage");
            if (sel === "[data-guide-share]") return Object.hasOwn(node.dataset, "guideShare");
            if (sel.startsWith(".")) return node.className.split(" ").includes(sel.slice(1));
            return false;
          };
          const walk = (node: FakeEl) => {
            for (const child of node.children) {
              if (hit(child)) matches.push(child);
              walk(child);
            }
          };
          walk(el);
          return matches;
        },
        closest: (sel) => {
          let cur: FakeEl | null = el;
          while (cur) {
            if (sel === "button" && cur.tag === "button") return cur;
            if (sel === "a[href]" && cur.tag === "a" && cur.attrs.href) return cur;
            if (sel === "[data-guide-page]" && Object.hasOwn(cur.dataset, "guidePage")) return cur;
            cur = cur.parent;
          }
          return null;
        },
        appendChild: (child) => { child.parent = el; el.children.push(child); return child; },
        replaceChildren: (...nodes) => { el.children = []; for (const node of nodes) el.appendChild(node); },
        remove: () => { if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el); },
        focus: () => {},
        scrollIntoView: () => {},
        showModal: () => { el.open = true; },
        close: () => { el.open = false; },
      };
      return el;
    };

    const dialog = makeEl("dialog", { className: "guide-pop", dataset: { release: "2.2.0", user: "admin" } });
    const pages = pageSpecs.map((spec) => {
      const page = makeEl("section", { className: "guide-page", dataset: { guidePage: spec.id } });
      page.appendChild(makeEl("h2", { className: "guide-title", id: `clp-guide-${spec.id}` }));
      const x = makeEl("button", { className: "guide-x", dataset: { guideFinish: spec.closeOutcome }, attrs: { "aria-label": spec.closeLabel } });
      page.appendChild(x);
      page.appendChild(makeEl("div", { className: "guide-body" }));
      const foot = makeEl("div", { className: "guide-foot" });
      if (spec.id === "consent") {
        foot.appendChild(makeEl("button", { className: "guide-textbtn", dataset: { guideFinish: "later" } }));
        foot.appendChild(makeEl("button", { className: "btn", dataset: { guideShare: "false" } }));
        foot.appendChild(makeEl("button", { className: "btn", dataset: { guideShare: "true" } }));
      } else {
        foot.appendChild(makeEl("button", { className: "btn", dataset: { guideFinish: "seen" } }));
      }
      page.appendChild(foot);
      dialog.appendChild(page);
      return { page, x, foot };
    });

    const posts: { url: string; body: Record<string, unknown> }[] = [];
    const root = makeEl("div");
    const document = {
      cookie: "clp_addons_csrf=tok",
      createElement: (tag: string) => {
        if (tag === "div") {
          const box = makeEl("div");
          return Object.assign(box, { firstElementChild: dialog });
        }
        return makeEl(tag);
      },
    };
    const window = { dispatchEvent: () => true } as Record<string, unknown>;
    window.__clpGuide = { root, popup: "<dialog></dialog>", bar: "", arrived: false, id: "" };
    const fetch = async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      posts.push({ url, body });
      const data = await responder(url, body);
      return { ok: true, status: 200, json: async () => data };
    };
    const CustomEvent = function (type: string, init: { detail: unknown }) { return { type, detail: init.detail }; };
    new Function("window", "document", "location", "fetch", "CustomEvent", SETUP_GUIDE_SCRIPT)(
      window, document, { origin: "https://panel.example", pathname: "/sites", hash: "", href: "https://panel.example/sites" }, fetch, CustomEvent,
    );
    const click = (target: FakeEl) => { for (const fn of dialog.listeners.click ?? []) fn({ target, button: 0, preventDefault() {} }); };
    const cancel = () => { for (const fn of dialog.listeners.cancel ?? []) fn({ preventDefault() {} }); };
    return { dialog, pages, posts, click, cancel };
  }

  test("blocks concurrent Ask later or Esc while usage-sharing POST is in flight, and settles close button to seen when another admin already answered", async () => {
    let resolveShare!: (value: unknown) => void;
    const ui = runPopup([{ id: "consent", closeOutcome: "later", closeLabel: "Ask later" }], (url) => {
      if (url === "/addons/api/usage-sharing") return new Promise((resolve) => { resolveShare = resolve; });
      return Promise.resolve({ ok: true });
    });
    const shareBtn = ui.pages[0]!.page.querySelectorAll("[data-guide-share]")[1]!;
    ui.click(shareBtn);
    // While usage-sharing is in flight, pressing Esc or clicking × must not fire a concurrent firstRun=later POST.
    ui.cancel();
    ui.click(ui.pages[0]!.x);
    expect(ui.posts).toHaveLength(1);
    expect(ui.posts[0]!.url).toBe("/addons/api/usage-sharing");

    // Another admin already saved the opposite choice -> settle() switches × to seen/Close and replaces footer with Close.
    resolveShare({ ok: true, data: { enabled: false } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ui.pages[0]!.x.dataset.guideFinish).toBe("seen");
    expect(ui.pages[0]!.x.attrs["aria-label"]).toBe("Close");
    expect(ui.pages[0]!.foot.children[0]!.textContent).toBe("Close");

    // Pressing Esc now posts firstRun=seen rather than later.
    ui.cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ui.posts).toHaveLength(2);
    expect(ui.posts[1]).toEqual({ url: "/addons/api/setup", body: { firstRun: "seen", release: "2.2.0", user: "admin" } });
    expect(ui.dialog.open).toBe(false);
  });

  test("two-page upgrade advances from consent to update summary and closes with seen on Got it", async () => {
    const ui = runPopup(
      [
        { id: "consent", closeOutcome: "later", closeLabel: "Ask later" },
        { id: "update", closeOutcome: "seen", closeLabel: "Close" },
      ],
      (_url, body) => Promise.resolve({ ok: true, data: { enabled: body.enabled } }),
    );
    const shareBtn = ui.pages[0]!.page.querySelectorAll("[data-guide-share]")[1]!;
    ui.click(shareBtn);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ui.dialog.open).toBe(true);
    expect(ui.pages[1]!.page.hidden).toBe(false);
    expect(ui.dialog.attrs["aria-labelledby"]).toBe("clp-guide-update");

    ui.click(ui.pages[1]!.foot.children[0]!);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ui.posts.map((p) => [p.url, p.body.firstRun ?? p.body.enabled])).toEqual([
      ["/addons/api/usage-sharing", true],
      ["/addons/api/setup", "seen"],
    ]);
    expect(ui.dialog.open).toBe(false);
  });
});
