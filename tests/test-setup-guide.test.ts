// The Setup guide: when the pop-up a release opens with is due, what it and
// the bar back to Setup show, and the step a link out of Setup carries.
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADDONS, addonNoticeKeys } from "../addons/catalog";
import SETUP_GUIDE_LOADER from "../lib/assets/setup-guide-loader.client.js" with { type: "text" };
import SETUP_GUIDE_SCRIPT from "../lib/assets/setup-guide.client.js" with { type: "text" };
import {
  asksUsageSharing, changeSetupPrefs, closeFirstRun, firstRunHasItems, firstRunIds, firstRunNeedsClosing, firstRunPending, headerBadge,
  readSetupPrefs, setupView, updateEntries,
  type ActionItem, type SetupItem, type SetupView,
} from "../manager/setup";
import { runManagerAction, type ManagerOps } from "../manager/action";
import * as usageShare from "../lib/usage-share";
import { SETUP_GUIDES } from "../manager/setup-guides";
import { returnHref, setupPanelHtml } from "../manager/setup-view";
import { firstRunHtml, returnBarHtml } from "../manager/first-run-view";
import { stdio } from "../lib/stdio";
import { El, newPage } from "./page-dom";

function stepItem(id: string, state: SetupItem["state"] = "todo", over: Partial<SetupItem> = {}): SetupItem {
  return { id, title: `Title ${id}`, href: `/addons/x/#${id}`, addon: null, state, reason: `Reason ${id}`, ...over };
}

function actionItem(id: string, over: Partial<ActionItem> = {}): ActionItem {
  return { id, title: `Fix ${id}`, reason: `Broken ${id}`, href: "/addons/x/#card", addon: null, ...over };
}

function view(over: Partial<SetupView> = {}): SetupView {
  return { off: false, actions: [], steps: [], ...over };
}

const sharing = (answered: boolean): SetupView["usageSharing"] => ({
  answered, enabled: false, lastSentAt: null,
  payload: { v: 1, current: "2.5.0", arch: "x64", channel: "stable" } as unknown as NonNullable<SetupView["usageSharing"]>["payload"],
});

// Real notices: 2.5.0 changed DNS and Git and added Redirects; 2.1.3 changed Git.
const updated = (over: Partial<SetupView> = {}, since = "2.1.3", seen: string[] = []) =>
  view({ usageSharing: sharing(true), enabledAddons: ["dns"], news: { since, seen }, ...over });
const fresh = (over: Partial<SetupView> = {}) => updated({ usageSharing: sharing(false), ...over }, "2.5.0");

/** Runs `clp-addons action manager` as root against a folder of its own, 2.1.3 updated to 2.5.0. */
async function asRoot(body: (run: (...argv: string[]) => Promise<SetupView>, files: { setupFile: string }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "clp-guide-root-"));
  const getuid = process.getuid;
  Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });
  const write = spyOn(stdio, "out").mockImplementation(() => {});
  try {
    const options = { setupFile: join(dir, "setup.json"), checksFile: join(dir, "checks.json"), newsFile: join(dir, "news-seen.json"), sinceFile: join(dir, "news-since"), version: "2.5.0" };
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
  test("a fresh install's is due until someone answers usage sharing, and then for nobody", () => {
    const open = { steps: [stepItem("login-jails")], actions: [actionItem("x")] };
    // Whatever an administrator closed before, such as in a release candidate or by opening Setup.
    const closed = { release: "2.5.0", seen: [], closed: true as const };
    expect(firstRunPending(fresh({ ...open, firstRun: closed }), "2.5.0")).toBe(true);
    expect([asksUsageSharing(fresh()), asksUsageSharing(fresh({ off: true })), asksUsageSharing(updated()), asksUsageSharing(view())]).toEqual([true, false, false, false]);
    expect(firstRunPending(fresh(open), "2.5.0")).toBe(true);
    expect(firstRunPending(fresh({ ...open, usageSharing: sharing(true) }), "2.5.0")).toBe(false);
    expect(updateEntries(fresh(open), "2.5.0")).toEqual([]);
    // An rc's notices are on the line a fresh install already has.
    expect(updateEntries(fresh(), "v2.5.0-rc.5")).toEqual([]);
  });

  test("an update is due while an enabled addon has notices, and then lists new addons that are off too", () => {
    expect(firstRunPending(updated(), "2.5.0")).toBe(true);
    expect(updateEntries(updated({ enabledAddons: ["maintenance", "dns"] }), "2.5.0").map((entry) => [entry.name, entry.kind, entry.enabled]))
      .toEqual([["dns", "changed", true], ["maintenance", "changed", true], ["redirects", "new", false]]);
    // An addon that is off and only changed is news on the Addons page alone.
    expect(updateEntries(updated(), "2.5.0").map((entry) => entry.name)).toEqual(["dns", "redirects"]);
    expect(firstRunPending(updated({ news: undefined }), "2.5.0")).toBe(false);
    // An addon that is new and off opens nothing by itself.
    const added = updated({ enabledAddons: ["security-keys"] });
    expect(firstRunPending(added, "2.5.0")).toBe(false);
    expect(firstRunNeedsClosing(added, "2.5.0")).toBe(true);
    expect(firstRunHasItems(added, "2.5.0")).toBe(false);
    expect(firstRunHtml({ ...added, usageSharing: sharing(false) }, "2.5.0")).not.toInclude('data-guide-page="update"');
  });

  test("never while Setup is off", () => {
    expect(firstRunPending(updated({ off: true, usageSharing: sharing(false) }), "2.5.0")).toBe(false);
  });

  test("once dealt with, only a later release with a newer notice brings it back", () => {
    const seen = updated({ firstRun: closeFirstRun(undefined, firstRunIds(updated(), "2.5.0"), "2.5.0") });
    expect(seen.firstRun).toMatchObject({ release: "2.5.0", closed: true });
    expect(firstRunPending(seen, "2.5.0")).toBe(false);
    expect(firstRunPending(seen, "2.5.1")).toBe(false);
    expect(firstRunPending({ ...seen, steps: [stepItem("c")], actions: [actionItem("x")] }, "2.5.1")).toBe(false);
    const newer = { ...seen, enabledAddons: ["dns", "maintenance"] };
    expect(firstRunPending(newer, "2.5.0")).toBe(false);
    expect(firstRunPending(newer, "2.5.1")).toBe(true);
    expect(updateEntries(newer, "2.5.1").map((entry) => entry.name)).toEqual(["maintenance"]);
    // Dealt with is not read: it can still be shown again.
    expect(updateEntries(seen, "2.5.0", true).map((entry) => entry.name)).toEqual(["dns", "redirects"]);
    expect(firstRunHasItems(seen, "2.5.0")).toBe(true);
    // Disabling an addon across a later release close keeps its earlier seen keys.
    const disabledClosed = closeFirstRun(seen.firstRun, ["redirects@2.5.0"], "2.5.1");
    expect(disabledClosed.seen).toEqual(expect.arrayContaining(firstRunIds(updated(), "2.5.0")));
    expect(firstRunPending(updated({ firstRun: disabledClosed }), "2.2.2")).toBe(false);
  });

  test("notices read on the Addons page are not news to anyone", () => {
    const read = updated({}, "2.1.3", firstRunIds(updated(), "2.5.0"));
    expect(firstRunPending(read, "2.5.0")).toBe(false);
    expect(firstRunHasItems(read, "2.5.0")).toBe(false);
    expect(firstRunHasItems(updated({ ...read, usageSharing: sharing(false) }, "2.1.3", read.news!.seen), "2.5.0")).toBe(false);
  });

  test("the bar names an Action needed item, not a step of the same id", () => {
    const both = view({ steps: [stepItem("panel-gate", "todo", { title: "Panel gate" })], actions: [actionItem("panel-gate", { title: "Panel gate needs attention" })] });
    expect(returnBarHtml(both, "action:panel-gate")).toInclude("<strong>Panel gate needs attention</strong>");
    expect(returnBarHtml(both, "panel-gate")).toInclude("<strong>Panel gate</strong>");
  });

  test("a release with nothing due is closed, so what turns up later in it waits", () => {
    const quiet = view({ usageSharing: sharing(true), steps: [stepItem("login-jails", "done")] });
    expect(firstRunNeedsClosing(quiet, "2.5.0")).toBe(true);
    expect(firstRunNeedsClosing({ ...quiet, firstRun: { release: "2.5.0", seen: [], closed: true } }, "2.5.0")).toBe(false);
    expect(firstRunNeedsClosing(updated(), "2.5.0")).toBe(false);
    expect(firstRunNeedsClosing(fresh(), "2.5.0")).toBe(false);
  });

  test("the record is the administrator's own, next to their skips", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-guide-"));
    try {
      const file = join(dir, "setup.json");
      const source = { core: [{ id: "one", title: "One", href: "/one", check: () => ({ state: "todo" as const, reason: "r" }) }], addons: [] };
      changeSetupPrefs("admin", { firstRun: "seen", ids: ["dns@2.5.0#1"], release: "2.5.0" }, file);
      changeSetupPrefs("admin", { skip: "one" }, file);
      expect(readSetupPrefs(file).admin).toEqual({ skipped: ["one"], firstRun: { release: "2.5.0", seen: ["dns@2.5.0#1"], closed: true } });
      expect((await setupView("admin", file, source)).firstRun).toEqual({ release: "2.5.0", seen: ["dns@2.5.0#1"], closed: true });
      expect((await setupView("ops", file, source)).firstRun).toBeUndefined();
      changeSetupPrefs("admin", { firstRun: "reset" }, file);
      expect(readSetupPrefs(file).admin).toEqual({ skipped: ["one"] });
      const stale = { release: "2.5.0", seen: ["one"], closed: true as const };
      changeSetupPrefs("admin", { firstRun: "close", ids: [], release: "2.5.0", ifUnchanged: stale }, file);
      expect(readSetupPrefs(file).admin).toEqual({ skipped: ["one"] });
      changeSetupPrefs("admin", { firstRun: "close", ids: [], release: "2.5.0", ifUnchanged: null }, file);
      expect(readSetupPrefs(file).admin?.firstRun).toEqual({ release: "2.5.0", seen: [], closed: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("root answers with the release notices, and Got it keeps their keys for that administrator", async () => {
  await asRoot(async (run, { setupFile }) => {
    // The one enabled addon; root reads what it checks once a minute.
    const checks = join(setupFile, "../checks.json");
    writeFileSync(checks, JSON.stringify({ v: 4, gen: 0, at: Date.now(), actions: [], steps: [], enabledAddons: ["dns"] }));
    expect((await run("setup", "--user=ops")).news).toEqual({ since: "2.1.3", seen: [] });
    const after = await run("setup-pref", "--user=ops", "--first-run=seen");
    expect(after.firstRun).toMatchObject({ release: "2.5.0", closed: true });
    expect(after.firstRun!.seen).toContain("redirects@2.5.0");
    expect(after.news!.seen).toEqual([]);
    expect(Object.keys(JSON.parse(readFileSync(setupFile, "utf-8")) as object)).toEqual(["ops"]);
  });
}, 20_000);

test("root starts, finishes and starts a guide again, and takes only real steps and guides", async () => {
  await asRoot(async (run, { setupFile }) => {
    const pref = (user: string, change: string) => run("setup-pref", `--user=${user}`, change);
    const marks = ["sites-cloudflare-only", "sites-proxied"];
    // Marks count only while DNS and Firewall are on; root reads what it checks once a minute.
    writeFileSync(join(setupFile, "../checks.json"), JSON.stringify({ v: 4, gen: 0, at: Date.now(), actions: [], steps: [stepItem("dns-connection"), stepItem("real-ip")], enabledAddons: ["dns", "firewall"] }));
    expect((await pref("ops", "--start=cloudflare")).guides).toEqual(["cloudflare"]);
    expect((await run("setup", "--user=second")).guides).toBeUndefined();
    for (const id of ["dns-connection", "real-ip"]) await pref("ops", `--skip=${id}`);
    for (const id of marks) await pref("ops", `--mark=${id}`);
    // Nothing is open, which the web server sees; root checks it before it forgets the guide.
    const ended = await pref("ops", "--finished=1");
    expect(ended.guides).toBeUndefined();
    expect(ended.markedIds).toEqual(marks);
    // Undone later, it stays ended.
    expect((await pref("ops", "--unmark=sites-proxied")).guides).toBeUndefined();
    // One step is open again, so starting goes on from there; with none open it starts over.
    expect((await pref("ops", "--start=cloudflare")).markedIds).toEqual(["sites-cloudflare-only"]);
    expect((await pref("ops", "--finished=1")).guides).toEqual(["cloudflare"]);
    await pref("ops", "--mark=sites-proxied");
    const over = await pref("ops", "--start=cloudflare");
    expect([over.guides, over.markedIds, over.skippedIds]).toEqual([["cloudflare"], undefined, undefined]);
    expect((await pref("ops", "--stop=cloudflare")).guides).toBeUndefined();
    expect(readSetupPrefs(setupFile)).toEqual({});
    // A checked step is never marked by hand.
    for (const wrong of ["--mark=dns-connection", "--mark=nothing", "--start=nothing", "--stop=nothing", "--skip=nothing", "--hidden=true"]) {
      expect(await pref("ops", wrong).catch((error: Error) => error.message)).toBeString();
    }
    expect(readSetupPrefs(setupFile)).toEqual({});
  });
}, 20_000);

test("root saves the pop-up's two answers together, and nothing of one it refuses", async () => {
  await asRoot(async (run, { setupFile }) => {
    writeFileSync(join(setupFile, "../checks.json"), JSON.stringify({ v: 4, gen: 0, at: Date.now(), actions: [], steps: [stepItem("login-jails"), stepItem("smtp-relay")], enabledAddons: ["dns"] }));
    const saved: unknown[] = [];
    let broken = false;
    const share = spyOn(usageShare, "saveUsageSharing").mockImplementation(((...args: unknown[]) => {
      // Last: while it is unanswered both steps are asked again, so nothing picked may still be missing after it.
      saved.push([args[0], args[2], readSetupPrefs(setupFile).ops?.guides]);
      if (broken) throw new Error("disk full");
    }) as unknown as typeof usageShare.saveUsageSharing);
    try {
      const answer = (...flags: string[]) => run("setup-pref", "--user=ops", "--first-run=seen", ...flags);
      for (const wrong of [["--share=true", "--start=secure,nothing"], ["--share=true", "--start=secure,,mail"], ["--share=true", "--start="], ["--share=true", "--skip=login-jails"], ["--unmark=staging-copy"], ["--share=maybe", "--start=secure"], ["--share=", "--start=secure"]]) {
        expect(await answer(...wrong).catch((error: Error) => error.message)).toBeString();
      }
      // Usage sharing is no part of any other change.
      expect(await run("setup-pref", "--user=ops", "--start=secure", "--share=true").catch((error: Error) => error.message)).toBeString();
      expect(readSetupPrefs(setupFile)).toEqual({});
      expect(saved).toEqual([]);

      broken = true;
      expect(await answer("--share=true", "--start=secure,mail").catch((error: Error) => error.message)).toBe("disk full");
      broken = false;
      const after = await answer("--share=true", "--start=secure,mail");
      // `true`: a prompt's answer, which keeps one another administrator gave first.
      expect(saved).toEqual([[true, true, ["mail", "secure"]], [true, true, ["mail", "secure"]]]);
      expect(after.guides).toEqual(["mail", "secure"]);
      expect(after.firstRun).toMatchObject({ release: "2.5.0", closed: true });
      expect((await run("setup", "--user=second")).guides).toBeUndefined();

      // No guide, and none stopped; a later update's summary says nothing of usage.
      expect((await answer("--share=false")).guides).toEqual(["mail", "secure"]);
      await answer();
      expect(saved.slice(2)).toEqual([[false, true, ["mail", "secure"]]]);
      // A guide picked again after every step in it was skipped starts over.
      await run("setup-pref", "--user=second", "--skip=login-jails");
      const again = await run("setup-pref", "--user=second", "--first-run=seen", "--start=secure");
      expect([again.guides, again.skippedIds]).toEqual([["secure"], undefined]);
    } finally {
      share.mockRestore();
    }
  });
}, 20_000);

describe("what the pop-up shows", () => {
  const footOf = (html: string, page: string) => html.slice(html.indexOf("guide-foot", html.indexOf(`data-guide-page="${page}"`))).split("</section>")[0]!;

  const pageOf = (html: string, page: string) => html.slice(html.indexOf(`data-guide-page="${page}"`)).split("</section>")[0]!;
  const buttonsOf = (html: string, page: string) => [...footOf(html, page).matchAll(/<button class="([^"]*)"[^>]*?( disabled)?>([^<]*)</g)].map(([, cls, disabled, text]) => [text, cls, Boolean(disabled)]);

  test("a fresh install: usage sharing, then the guides, each left only by its own buttons", () => {
    const html = firstRunHtml(fresh({ steps: [stepItem("login-jails")], actions: [actionItem("x")] }), "v2.5.0", "ops");
    expect(html).toInclude('aria-labelledby="clp-guide-consent" data-release="v2.5.0" data-user="ops"');
    expect(html).toInclude("CloudPanel Addons v2.5.0 is installed.");
    expect([...html.matchAll(/data-guide-page="(\w+)"/g)].map((match) => match[1])).toEqual(["consent", "guides"]);
    // Two answers as easy as each other.
    expect(buttonsOf(html, "consent")).toEqual([["Don't share", "btn", false], ["Share usage", "btn", false]]);
    expect(buttonsOf(html, "guides")).toEqual([["No guide, just let me look around", "btn", false], ["Start", "btn btn-primary", true]]);
    for (const [page, step] of [["consent", "Step 1 of 2"], ["guides", "Step 2 of 2"]] as const) {
      expect(pageOf(html, page)).toInclude(`id="clp-guide-step-${page}">${step}</p>`);
      expect(pageOf(html, page)).toMatch(new RegExp(`<h2 class="guide-title" id="clp-guide-${page}" aria-describedby="clp-guide-step-${page}">`));
    }
    for (const gone of ["guide-x", "Ask later", 'aria-label="Close"', "What&#x27;s new", "Fix x"]) expect(html).not.toInclude(gone);
    // Answered, by whoever it was, there is nothing to show.
    expect(firstRunHtml(fresh({ usageSharing: sharing(true), steps: [stepItem("login-jails")] }), "2.5.0")).toBe("");
  });

  test("the guides are Setup's six, none picked, and picking one changes nothing on the server", () => {
    const guides = pageOf(firstRunHtml(fresh({ steps: [stepItem("login-jails")] }), "2.5.0"), "guides");
    expect(guides).toInclude(">What do you want to do?</h2>");
    expect(guides).toInclude("A guide only shows its steps: nothing on this server changes until you act on one.");
    expect([...guides.matchAll(/<input type="checkbox" data-guide-pick="([\w-]+)"/g)].map((match) => match[1])).toEqual(SETUP_GUIDES.map((guide) => guide.id));
    expect(guides).not.toInclude("checked");
    for (const guide of SETUP_GUIDES) {
      expect(guides).toInclude(`<strong id="clp-guide-pick-${guide.id}">${guide.title}</strong><small id="clp-guide-pick-${guide.id}-about">${guide.description.replaceAll("'", "&#x27;")}`);
      expect(guides).toInclude(`aria-labelledby="clp-guide-pick-${guide.id}" aria-describedby="clp-guide-pick-${guide.id}-about"`);
    }
  });

  test("a guide already started, or with nothing left to do, says so", () => {
    const told = (over: Partial<SetupView>) => [...firstRunHtml(fresh(over), "2.5.0").matchAll(/id="clp-guide-pick-([\w-]+)-about">[^<]*<em>([^<]*)</g)].map((match) => [match[1], match[2]]);
    const steps = [stepItem("login-jails", "done"), stepItem("panel-hostname")];
    expect(told({ steps })).toEqual([["secure", "Nothing is left to do here."]]);
    expect(told({ steps, guides: ["domain"] })).toEqual([["secure", "Nothing is left to do here."], ["domain", "You already started this one."]]);
  });

  test("an update: what changed, new addons last, and Got it", () => {
    const html = firstRunHtml(updated({ enabledAddons: ["dns", "maintenance"] }), "2.5.0");
    expect(html).toInclude(">What&#x27;s new in v2.5.0</h2>");
    expect(html).not.toInclude("Step ");
    expect(html).not.toInclude('data-guide-page="consent"');
    const order = ["<strong>DNS</strong>", "<strong>Maintenance Mode</strong>", "<strong>Redirects</strong>"].map((title) => html.indexOf(title));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // An enabled one opens its notes on the Addons page; one that is off has none there.
    for (const name of ["notes-dns", "notes-maintenance", "redirects"]) expect(html).toInclude(`href="/addons/#addon-${name}"`);
    expect(html).toInclude('href="/addons/update#release-changes"');
    expect(footOf(html, "update")).toInclude("data-guide-finish>Got it</button>");
    // Closing it is reading it.
    expect(html).toInclude('data-guide-finish aria-label="Close"');
    expect(html).not.toInclude("step-by-step guides");
  });

  test("enabled addons that changed come before enabled new ones, then new ones that are off", () => {
    const titles = (enabledAddons: string[]) => [...firstRunHtml(updated({ enabledAddons }), "2.5.0").matchAll(/guide-row-head"><strong>([^<]+)</g)].map((match) => match[1]);
    // The catalog lists Redirects before DNS, so only the kind can put DNS first.
    expect(updateEntries(updated({ enabledAddons: ["dns", "redirects"] }), "2.5.0").map((entry) => entry.name)).toEqual(["redirects", "dns"]);
    expect(titles(["dns", "redirects"])).toEqual(["DNS", "Redirects"]);
    expect(titles(["dns"])).toEqual(["DNS", "Redirects"]);
    const all = titles(Object.keys(ADDONS));
    expect(all).toHaveLength(6);
    expect(all).not.toContain("Redirects");
  });

  test("Open Setup only while Setup has something open", () => {
    expect(firstRunHtml(updated({ guides: ["secure"], steps: [stepItem("login-jails", "done"), stepItem("updates", "skipped")] }), "2.5.0")).not.toInclude("Open Setup");
    expect(firstRunHtml(updated({ steps: [stepItem("login-jails")] }), "2.5.0")).not.toInclude("Open Setup");
    expect(footOf(firstRunHtml(updated({ guides: ["secure"], steps: [stepItem("login-jails")] }), "2.5.0"), "update")).toInclude('href="/addons/setup">Open Setup</a>');
    expect(footOf(firstRunHtml(updated({ actions: [actionItem("x")] }), "2.5.0"), "update")).toInclude("Open Setup");
  });

  test("Action needed leads the summary, each opening Setup at it", () => {
    const html = firstRunHtml(updated({ actions: ["a", "b", "c", "d"].map((id) => actionItem(id)) }), "2.5.0");
    expect(html).toInclude('href="/addons/setup#action%3Aa"');
    expect(html.indexOf("Fix a")).toBeLessThan(html.indexOf("<strong>DNS</strong>"));
    expect(html).not.toInclude("Fix d");
    expect(html).toInclude("And 1 more in Setup.");
  });

  test("usage sharing before an update's summary says a second step follows", () => {
    const html = firstRunHtml(updated({ usageSharing: sharing(false), steps: [stepItem("login-jails")] }), "2.5.0");
    expect(html.indexOf('data-guide-page="consent"')).toBeLessThan(html.indexOf('data-guide-page="update"'));
    expect(pageOf(html, "consent")).toInclude("Step 1 of 2");
    expect(pageOf(html, "consent")).toInclude("What&#x27;s new in v2.5.0 comes next.");
    expect(pageOf(html, "update")).toInclude("Step 2 of 2");
    expect(footOf(html, "consent")).not.toInclude("Open Setup");
    // Only the question must be answered; the summary closes as it always does, and has one line on the guides.
    expect(pageOf(html, "consent")).not.toInclude("guide-x");
    expect(pageOf(html, "update")).toInclude('class="guide-x"');
    expect(html).not.toInclude('data-guide-page="guides"');
    expect(pageOf(html, "update").match(/<a href="\/addons\/setup">Setup<\/a> has step-by-step guides/g)).toHaveLength(1);
  });

  test("an update with nothing new to show offers the guides after usage sharing", () => {
    const html = firstRunHtml(updated({ usageSharing: sharing(false), enabledAddons: [] }), "2.5.0");
    expect([...html.matchAll(/data-guide-page="(\w+)"/g)].map((match) => match[1])).toEqual(["consent", "guides"]);
  });

  test("a long list keeps the new addon and says how many more there are", () => {
    const html = firstRunHtml(updated({ enabledAddons: Object.keys(ADDONS).filter((name) => name !== "redirects") }), "2.5.0");
    const total = updateEntries(updated({ enabledAddons: Object.keys(ADDONS).filter((name) => name !== "redirects") }), "2.5.0").length;
    expect(total).toBeGreaterThan(6);
    expect(html).toInclude("<strong>Redirects</strong>");
    expect(html).toInclude(`And ${total - 6} more on the`);
  });

  test("new disabled addons use spare slots up to six when few enabled addons changed", () => {
    const empty = updated({ enabledAddons: ["dns"] }, "0.0.0");
    const entries = updateEntries(empty, "2.5.0");
    expect(entries.length).toBeGreaterThan(2);
    expect(entries.length).toBeLessThanOrEqual(6);
    const html = firstRunHtml(empty, "2.5.0");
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

  test("the bar on the Addons page says to enable the step's addon, by hand or not, and leads back to the step", () => {
    const addon = { name: "firewall", title: "Firewall", enabled: false };
    const bar = returnBarHtml(view({ steps: [stepItem("panel-gate", "todo", { title: "Panel gate", addon })] }), "enable:panel-gate");
    expect(bar).toInclude("<strong>Panel gate</strong>");
    expect(bar).toInclude("Once Firewall is on, go back to this step.");
    expect(bar).toInclude('href="/addons/setup#panel-gate"');
    const byHand = view({ enabledAddons: [] });
    expect(returnBarHtml(byHand, "enable:staging-copy")).toInclude("Once Stager is on, go back to this step.");
    expect(returnBarHtml(byHand, "enable:staging-copy")).not.toInclude("Mark it as done");
  });
});

describe("the tiles the guides are picked from", () => {
  // As written: an import is minified, which rewrites colours and selectors.
  const [APP_UI_CSS, SETUP_GUIDE_CSS] = ["app-ui.css", "setup-guide.css"].map((name) => readFileSync(join(import.meta.dir, "../lib/assets", name), "utf8")) as [string, string];
  /** What the rule with exactly this selector sets, the last one if there are more. */
  const rule = (selector: string, css = SETUP_GUIDE_CSS) => {
    const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const bodies = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((match) => match[1]!.trim() === selector).map((match) => match[2]!);
    if (!bodies.length) throw new Error(`no rule for ${selector}`);
    return Object.fromEntries(bodies.join(";").split(/;(?![^(]*\))/).map((line) => line.trim()).filter(Boolean).map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]));
  };
  type Rgb = [number, number, number];
  const themes = {
    light: rule(":root", APP_UI_CSS),
    dark: rule("html.dark", APP_UI_CSS),
  };
  /** A colour of the stylesheet as it looks on `under`. */
  const paint = (value: string, theme: keyof typeof themes, under: Rgb = [0, 0, 0]): Rgb => {
    const name = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
    if (name) return paint(themes[theme][name] ?? themes.light[name]!, theme, under);
    const mixed = /^rgb\((\d+) (\d+) (\d+) \/ (\d+)%\)$/.exec(value);
    if (mixed) return under.map((channel, at) => channel + (Number(mixed[at + 1]) - channel) * Number(mixed[4]) / 100) as Rgb;
    const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(value)?.[1];
    if (!hex) throw new Error(`cannot read ${value}`);
    return (hex.length === 3 ? [...hex].map((digit) => digit + digit) : hex.match(/../g)!).map((pair) => parseInt(pair, 16)) as Rgb;
  };
  const luminance = (color: Rgb) => color.map((channel) => channel / 255).map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    .reduce((total, channel, at) => total + channel * [0.2126, 0.7152, 0.0722][at]!, 0);
  const contrast = (one: Rgb, other: Rgb) => {
    const [dark, light] = [luminance(one), luminance(other)].sort((a, b) => a - b);
    return (light! + 0.05) / (dark! + 0.05);
  };
  const tile = rule(".guide-pick");
  const picked = rule(".guide-pick:has(input:checked)");
  const hovered = rule(".guide-pick:hover");
  const focused = rule(".guide-pick:has(input:focus-visible)");

  test("a tile is one label around its checkbox and texts, with no strip beside it that does nothing", () => {
    const html = firstRunHtml(fresh({ steps: [stepItem("login-jails")] }), "2.5.0");
    const tiles = [...html.matchAll(/<label class="guide-pick">([\s\S]*?)<\/label>/g)].map((match) => [...match[1]!.matchAll(/<(\w+)/g)].map((tag) => tag[1]).filter((tag) => tag !== "em").join(" "));
    expect(tiles).toEqual(SETUP_GUIDES.map(() => "input strong small"));
    // Every other label of ours has a margin under it, which no click reaches.
    expect(rule("label", APP_UI_CSS).margin).toBe("0 0 7px");
    expect(tile.margin).toBe("0");
  });

  test("the checkbox is out of sight, but still there for the keyboard and screen readers over the whole tile", () => {
    const box = rule(".guide-pick input");
    expect(box).toEqual({ position: "absolute", inset: "0", width: "100%", height: "100%", margin: "0", opacity: "0", cursor: "pointer" });
    // What it is stretched over.
    expect(tile.position).toBe("relative");
  });

  test("a tile keeps the thin border of the panel's buttons, picked or not", () => {
    expect(tile.border).toBe("1px solid var(--button-border)");
    expect(picked["border-color"]).toBe("var(--primary)");
  });

  test("forced colours drop the tint, so a picked tile gets a thick border there, which moves nothing", () => {
    expect(SETUP_GUIDE_CSS.match(/:checked\)::before/g)).toHaveLength(1);
    const thick = /@media \(forced-colors: active\) \{\s*\.guide-pick:has\(input:checked\)::before \{([^}]*)\}/.exec(SETUP_GUIDE_CSS)?.[1];
    expect(thick).toInclude("border: 3px solid Highlight;");
    // Drawn over the tile's own border, out of the flow and out of the pointer's way.
    for (const line of ['content: "";', "position: absolute;", "inset: -1px;", "pointer-events: none;"]) expect(thick).toInclude(line);
  });

  test("picked, under the pointer and focused look different, and none of them moves anything", () => {
    for (const state of [picked, hovered]) expect(Object.keys(state).sort()).toEqual(["background", "border-color"]);
    expect(picked["border-color"]).not.toBe(hovered["border-color"]);
    expect(picked.background).not.toBe(hovered.background);
    expect(Object.keys(focused).sort()).toEqual(["outline", "outline-offset"]);
    // Clear of the border, which is what a picked tile changes.
    expect(parseFloat(focused["outline-offset"]!)).toBeGreaterThan(0);
    // A touch screen has no pointer to leave the tile again.
    expect(SETUP_GUIDE_CSS).toMatch(/@media \(hover: hover\) \{\s*\.guide-pick:hover \{/);
    expect(SETUP_GUIDE_CSS.split("prefers-reduced-motion: reduce")[1]).toInclude(".guide-pick { transition: none; }");
  });

  test("its text can be read in both themes, whatever its state, and so can the edge of one picked, focused or under the pointer", () => {
    for (const theme of ["light", "dark"] as const) {
      const panel = paint("var(--panel)", theme);
      for (const tint of [panel, paint(picked.background!, theme, panel), paint(hovered.background!, theme, panel)]) {
        expect(contrast(paint(rule(".guide-pick small").color!, theme), tint)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(paint(rule(".guide-pick em").color!, theme), tint)).toBeGreaterThanOrEqual(4.5);
      }
      const last = (border: string) => border.split(" ").at(-1)!;
      for (const [edge, inside] of [[picked["border-color"]!, picked.background!], [hovered["border-color"]!, hovered.background!], [last(focused.outline!), "var(--panel)"]] as const) {
        expect(contrast(paint(edge, theme), panel)).toBeGreaterThanOrEqual(3);
        expect(contrast(paint(edge, theme), paint(inside, theme, panel))).toBeGreaterThanOrEqual(3);
      }
    }
  });

  test("reaches exactly to the dialog's edges, which are nearer where a dialog has less padding", () => {
    // The width each padding of a dialog begins at, in the pop-up's own rules and in those every dialog has.
    const widths = (css: string, selector: RegExp) => [...css.replace(/\/\*[\s\S]*?\*\//g, "").split(/^@media /m).slice(1)].filter((block) => selector.test(block)).map((block) => block.slice(0, block.indexOf("{")).trim());
    expect(widths(SETUP_GUIDE_CSS, /\.guide-body \{[^}]*margin: -20px;/)).toEqual(widths(APP_UI_CSS, /\n  dialog \{ padding: 20px;/));
  });

  test("what does not fit fades out at the bottom, and the fade takes no click", () => {
    const fade = rule(".guide-body::after");
    expect([fade.position, fade.bottom, fade["pointer-events"]]).toEqual(["sticky", "0", "none"]);
    // It is the page's own bottom margin, so at the end of the page it covers nothing.
    expect(fade.height).toBe("var(--guide-end)");
    expect([...SETUP_GUIDE_CSS.matchAll(/\.guide-body \{[^}]*?[; ]padding: ([^;]+);/g)].map((match) => match[1])).toEqual(["25px 30px 0", "20px 20px 0"]);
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
      steps: [stepItem("panel-hostname", "todo", { href: "/admin/settings", addon: { name: "dns", title: "DNS", enabled: true } })],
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
  expect(setupPanelHtml(updated(), "2.5.0")).toInclude(again);
  expect(setupPanelHtml(updated({ usageSharing: sharing(false) }), "2.5.0")).toInclude(again);
  expect(setupPanelHtml(fresh(), "2.5.0")).not.toInclude(again);
  expect(setupPanelHtml(fresh({ usageSharing: sharing(true), steps: [stepItem("login-jails")], actions: [actionItem("x")] }), "2.5.0")).not.toInclude(again);
});

describe("the badge on CloudPanel's Addons link", () => {
  test("stands for Action needed and the guides this administrator started, never for steps nobody asked about", () => {
    const steps = [stepItem("login-jails"), stepItem("updates", "todo", { addon: { name: "firewall", title: "Firewall", enabled: false } })];
    const none = { actions: 0, steps: 0, news: false };
    expect(headerBadge(view({ enabledAddons: ["git"], steps }), "2.5.0")).toEqual(none);
    expect(headerBadge(view({ enabledAddons: ["git"], steps, actions: [actionItem("x")] }), "2.5.0")).toEqual({ ...none, actions: 1 });
    expect(headerBadge(view({ guides: ["secure"], steps }), "2.5.0")).toEqual({ ...none, steps: 2 });
    expect(headerBadge(view({ guides: ["domain"], steps }), "2.5.0")).toEqual(none);
    expect(headerBadge(view({ guides: ["secure"], steps, off: true }), "2.5.0")).toEqual(none);
    expect(headerBadge(view({ guides: ["secure"], steps: [stepItem("login-jails", "done"), stepItem("updates", "skipped")] }), "2.5.0")).toEqual(none);
    expect(headerBadge(view({ guides: ["gone-since"], steps }), "2.5.0")).toEqual(none);
  });

  test("counts the steps left as the guides' own progress does, and one that two guides list once", () => {
    const steps = [
      stepItem("login-jails"), stepItem("phpmyadmin", "done"), stepItem("real-ip"), stepItem("updates", "skipped"), stepItem("netcup-firewall", "na"),
      stepItem("panel-hostname"),
      stepItem("panel-gate", "blocked", { requires: ["panel-hostname"], blockedBy: [{ id: "panel-hostname", title: "CloudPanel's domain" }] }),
    ];
    const left = (...guides: string[]) => headerBadge(view({ guides, steps, enabledAddons: ["dns", "firewall"], markedIds: ["sites-proxied"] }), "2.5.0").steps;
    expect(left("secure")).toBe(2);
    expect(left("domain")).toBe(2);
    // The Cloudflare guide lists forged visitor IPs too, beside a marked step and an open one.
    expect(left("cloudflare")).toBe(2);
    expect(left("secure", "cloudflare")).toBe(3);
    expect(left("secure", "domain", "cloudflare")).toBe(5);
  });

  test("unread notices of enabled addons count until read on the Addons page, with Setup off too", () => {
    expect(headerBadge(updated({ off: true }), "2.5.0")).toEqual({ actions: 0, steps: 0, news: true });
    // DNS, Git and more changed and Redirects is new, but none of them is on.
    expect(headerBadge(updated({ enabledAddons: ["security-keys"] }), "2.5.0").news).toBe(false);
    expect(headerBadge(updated({ enabledAddons: ["security-keys", "redirects"] }), "2.5.0").news).toBe(true);
    // Got it closes the pop-up for one administrator; the notices stay unread.
    expect(headerBadge(updated({ firstRun: { release: "2.5.0", seen: firstRunIds(updated(), "2.5.0"), closed: true } }), "2.5.0").news).toBe(true);
    const everything = Object.keys(ADDONS).flatMap((name) => addonNoticeKeys(name, "2.5.0", "2.1.3"));
    expect(headerBadge(updated({}, "2.1.3", everything), "2.5.0").news).toBe(false);
  });

  /** The loader on a CloudPanel page: a stand-in link, the tab's storage, and the server's answer. */
  async function load(answer: unknown, storage: Record<string, string> = {}, link = true, status = 200, viewer = "ops", pathname = "/sites") {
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
      body: { style: {} }, querySelector: (selector: string) => link && selector === ".clp-addon-nav" ? anchor : null, getElementById: () => null,
      createElement: () => ({ className: "", textContent: "", setAttribute() {}, remove() { mark = null; } }),
    };
    const sessionStorage = { getItem: (key: string) => storage[key] ?? null, setItem: (key: string, value: string) => { storage[key] = value; }, removeItem: (key: string) => { delete storage[key]; } };
    const Element = { prototype: { attachShadow() {} } };
    const location = { href: `https://panel.example${pathname}`, pathname };
    const requests: string[] = [];
    let nextAnswer = answer;
    const fetch = async (url: string) => { requests.push(url); return { ok: status === 200, json: async () => nextAnswer }; };
    const guide = new Function("window", "document", "sessionStorage", "location", "history", "Element", "fetch", `${SETUP_GUIDE_LOADER}; return clpGuide;`)(
      window, document, sessionStorage, location, {}, Element, fetch) as { start(): Promise<unknown> };
    const before = state();
    await guide.start();
    const pageshow = async (persisted: boolean, reply: unknown) => {
      nextAnswer = reply;
      for (const fn of listeners.pageshow ?? []) fn({ persisted });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return state();
    };
    return { before, after: state(), storage, pageshow, requests };
  }

  test("is amber for Action needed, a dot for the rest, and gone once clear", async () => {
    const amber = await load({ ok: true, badge: { actions: 2, steps: 1, news: true, user: "ops" } });
    expect(amber.before.badge).toBeNull();
    expect(amber.after).toEqual({ badge: "clp-addons-badge is-action is-entering!", title: "Addons: 2 items need action", label: "Addons: 2 items need action" });
    expect((await load({ ok: true, badge: { actions: 1, steps: 0, news: false, user: "ops" } })).after.title).toBe("Addons: 1 item needs action");
    const dot = await load({ ok: true, badge: { actions: 0, steps: 1, news: true, user: "ops" } });
    expect(dot.after).toMatchObject({ badge: "clp-addons-badge is-dot is-entering", title: "Addons: unread changes and open Setup steps" });

    // The next page draws the tab's last answer at once, without the fade, then follows the server.
    const cleared = await load({ ok: true, badge: { actions: 0, steps: 0, news: false, user: "ops" } }, amber.storage);
    expect(cleared.before).toMatchObject({ badge: "clp-addons-badge is-action!", title: "Addons: 2 items need action" });
    expect(cleared.after).toEqual({ badge: null, title: "Addons", label: null });
  });

  test("a refused answer clears the badge", async () => {
    const kept = { "clp-addons-badge": JSON.stringify({ actions: 2, steps: 1, news: false, user: "ops" }) };
    for (const [reply, status] of [[{ ok: false }, 200], [{ ok: false }, 502]] as const) {
      const page = await load(reply, { ...kept }, true, status);
      expect(page.before.badge).toBe("clp-addons-badge is-action!");
      expect(page.after).toEqual({ badge: null, title: "Addons", label: null });
      expect(page.storage).toEqual({});
    }
  });

  test("another administrator's badge is never drawn, from the tab or from a late answer", async () => {
    const kept = { "clp-addons-badge": JSON.stringify({ actions: 2, steps: 1, news: false, user: "ops" }) };
    const mine = { ok: true, badge: { actions: 0, steps: 1, news: false, user: "second" } };
    const page = await load(mine, { ...kept }, true, 200, "second");
    expect(page.before).toEqual({ badge: null, title: "Addons", label: null });
    expect(page.after.badge).toBe("clp-addons-badge is-dot is-entering");
    expect(page.storage).toEqual({ "clp-addons-badge": JSON.stringify(mine.badge) });
    // This page was drawn for ops, and the session has since become second's.
    const late = await load(mine, { ...kept });
    expect(late.after.badge).toBeNull();
    expect(late.storage).toEqual({});
  });

  test("only an addon page says it is one, which the usage-sharing question waits for", async () => {
    const badge = { actions: 0, steps: 0, news: false, user: "ops" };
    const asked = async (pathname: string) => (await load({ ok: true, badge }, {}, true, 200, "ops", pathname)).requests;
    expect(await asked("/addons/")).toEqual(["/addons/api/setup/guide?addons=1"]);
    expect(await asked("/addons/dns/")).toEqual(["/addons/api/setup/guide?addons=1"]);
    for (const native of ["/sites", "/site/example.com/settings", "/admin/settings"]) expect(await asked(native)).toEqual(["/addons/api/setup/guide"]);
  });

  test("a page without the link only keeps the state", async () => {
    const page = await load({ ok: true, badge: { actions: 1, steps: 0, news: false, user: "ops" } }, {}, false);
    expect(page.after.badge).toBeNull();
    expect(JSON.parse(page.storage["clp-addons-badge"]!)).toEqual({ actions: 1, steps: 0, news: false, user: "ops" });
  });

  test("an Admin Area page without the link replaces the previous administrator's state", async () => {
    const kept = { "clp-addons-badge": JSON.stringify({ actions: 2, steps: 1, news: false, user: "ops" }) };
    const mine = { ok: true, badge: { actions: 0, steps: 0, news: false, user: "second" } };
    const page = await load(mine, { ...kept }, false, 200, "second");
    expect(page.storage).toEqual({ "clp-addons-badge": JSON.stringify(mine.badge) });
  });

  test("bfcache pageshow refreshes the badge from the server", async () => {
    const page = await load({ ok: true, badge: { actions: 0, steps: 0, news: true, user: "ops" } });
    expect(page.after.badge).toBe("clp-addons-badge is-dot is-entering");
    const afterBack = await page.pageshow(true, { ok: true, badge: { actions: 0, steps: 0, news: false, user: "ops" } });
    expect(afterBack).toEqual({ badge: null, title: "Addons", label: null });
    expect(JSON.parse(page.storage["clp-addons-badge"]!)).toEqual({ actions: 0, steps: 0, news: false, user: "ops" });
  });
});

test("CloudPanel's pinned footer is hidden from the first paint while the bar back to Setup is there, and returns without it", async () => {
  const head: Record<string, unknown>[] = [];
  const document = {
    body: { style: {} as Record<string, string> }, head: { appendChild: (child: Record<string, unknown>) => head.push(child) },
    querySelector: () => null, getElementById: (id: string) => head.find((child) => child.id === id) ?? null,
    createElement: () => { const made: Record<string, unknown> = { remove: () => { head.splice(head.indexOf(made), 1); } }; return made; },
  };
  const run = (saved: string | null, reply: unknown = { ok: true }) => new Function("window", "document", "sessionStorage", "location", "history", "Element", "fetch", `${SETUP_GUIDE_LOADER}; return clpGuide;`)(
    { addEventListener() {} }, document, { getItem: (key: string) => key === "clp-setup-return" ? saved : null, setItem() {}, removeItem() {} },
    { href: "https://panel.example/security", pathname: "/security" }, {}, { prototype: { attachShadow() {} } }, async () => ({ ok: true, json: async () => reply }),
  ) as { start(): Promise<unknown> };
  run(null);
  expect(head).toEqual([]);
  // No bar comes back, as when the step has gone.
  const guide = run(JSON.stringify({ id: "passkeys", path: "/security" }));
  expect(head).toMatchObject([{ id: "clp-setup-bar-style", textContent: ".footer.fixed-bottom { display: none; }" }]);
  await guide.start();
  expect(head).toEqual([]);
  expect(SETUP_GUIDE_SCRIPT).toInclude("getElementById('clp-setup-bar-style')");
});

test("the bar back to Setup follows to CloudPanel's pages below the one a step opened, and nowhere else", async () => {
  const asks = async (path: string, pathname: string) => {
    const asked: string[] = [];
    const guide = new Function("window", "document", "sessionStorage", "location", "history", "Element", "fetch", `${SETUP_GUIDE_LOADER}; return clpGuide;`)(
      { addEventListener() {} }, { body: { style: {} }, head: { appendChild() {} }, querySelector: () => null, getElementById: () => null, createElement: () => ({}) },
      { getItem: (key: string) => key === "clp-setup-return" ? JSON.stringify({ id: "step", path }) : null, setItem() {}, removeItem() {} },
      { href: `https://panel.example${pathname}`, pathname }, {}, { prototype: { attachShadow() {} } },
      async (url: string) => { asked.push(url); return { ok: true, json: async () => ({ ok: true }) }; },
    ) as { start(): Promise<unknown> };
    await guide.start();
    return asked[0]!.includes("bar=step");
  };
  for (const page of ["/admin/remote-backup", "/admin/remote-backup/new/custom-rclone", "/admin/remote-backup/edit/dropbox"]) expect(await asks("/admin/remote-backup", page)).toBe(true);
  expect(await asks("/security", "/security/enable/mfa")).toBe(true);
  for (const page of ["/admin/settings", "/admin", "/admin/remote-backups", "/addons/"]) expect(await asks("/admin/remote-backup", page)).toBe(false);
  // Every addon is below the Addons page, which is not a step's own page.
  expect([await asks("/addons/", "/addons/"), await asks("/addons/", "/addons/dns/")]).toEqual([true, false]);
});

describe("the pop-up's own script", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  /** The pop-up the server sends for `shown`, open in a tab whose server answers with `answer`. */
  function open(shown: SetupView, answer: (body: Record<string, unknown>, signal: AbortSignal) => unknown = () => ({ ok: true, data: {} }), over: Record<string, unknown> = {}) {
    const { page, document } = newPage();
    const root = Object.defineProperty(new El("div", page), "activeElement", { get: () => page.active });
    root.parentNode = page.body;
    page.body.children.push(root);
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    const visited: string[] = [];
    const events: { changed: boolean }[] = [];
    const globals = {
      window: { __clpGuide: { root, popup: firstRunHtml(shown, "2.5.0", "ops"), bar: "", arrived: false, id: "" }, dispatchEvent: (event: { detail: { changed: boolean } }) => { events.push(event.detail); return true; } },
      document: Object.assign(document, { cookie: "clp_addons_csrf=tok" }),
      location: { origin: "https://panel.example", pathname: "/addons/", hash: "", href: "https://panel.example/addons/", assign: (href: string) => { visited.push(href); } },
      CustomEvent: function (this: Record<string, unknown>, _type: string, init: { detail: unknown }) { this.detail = init.detail; },
      fetch: async (url: string, init: { body: string; signal: AbortSignal }) => {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        posts.push({ url, body });
        const reply = await answer(body, init.signal) as { ok: boolean };
        return { ok: reply.ok, status: reply.ok ? 200 : 502, json: async () => reply };
      },
      ...over,
    };
    new Function(...Object.keys(globals), SETUP_GUIDE_SCRIPT)(...Object.values(globals));
    const dialog = root.querySelector("dialog")!;
    const fire = (type: string, event: Record<string, unknown> = {}) => {
      let prevented = false;
      for (const listener of dialog.listeners[type] ?? []) listener({ ...event, preventDefault: () => { prevented = true; } });
      return prevented;
    };
    const showing = () => dialog.querySelectorAll("[data-guide-page]").filter((each) => !each.hidden).map((each) => each.dataset.guidePage).join();
    const find = (selector: string) => {
      const found = dialog.querySelectorAll(selector).find((each) => !each.closest("[hidden]"));
      if (!found) throw new Error(`no ${selector}`);
      return found;
    };
    return {
      page, dialog, posts, visited, events, showing, find, fire,
      async click(selector: string, detail = 1) {
        const target = find(selector);
        if (target.disabled) throw new Error(`${selector} is disabled`);
        fire("click", { target, button: 0, detail });
        await settle();
      },
      pick(guide: string, on = true) { find(`[data-guide-pick="${guide}"]`).checked = on; fire("change"); },
      esc: () => { fire("cancel"); },
      tab: (shiftKey = false) => fire("keydown", { key: "Tab", shiftKey }),
    };
  }
  const first = (over: Partial<SetupView> = {}) => fresh({ steps: [stepItem("login-jails")], ...over });
  const answers = { url: "/addons/api/setup", body: { firstRun: "seen", release: "2.5.0", user: "ops" } };

  test("both steps are saved together, so leaving between them has answered neither", async () => {
    const ui = open(first());
    expect(ui.showing()).toBe("consent");
    expect(ui.dialog.open).toBe(true);
    expect(ui.page.active.attrs.get("id")).toBe("clp-guide-consent");
    await ui.click('[data-guide-share="false"]');
    expect(ui.posts).toEqual([]);
    expect(ui.showing()).toBe("guides");
    // The next step is named and has the focus.
    expect(ui.dialog.attrs.get("aria-labelledby")).toBe("clp-guide-guides");
    expect(ui.page.active.attrs.get("id")).toBe("clp-guide-guides");
    await ui.click("[data-guide-finish]");
    expect(ui.posts).toEqual([{ ...answers, body: { ...answers.body, share: false } }]);
    expect(ui.dialog.open).toBe(false);
    // Looking around is staying where one is.
    expect(ui.visited).toEqual([]);
    expect(ui.events.map((event) => event.changed)).toEqual([true]);
  });

  test("Start waits for a pick, starts what is picked and opens Setup", async () => {
    const ui = open(first());
    await ui.click('[data-guide-share="true"]');
    const start = ui.find("[data-guide-start]");
    expect(start.disabled).toBe(true);
    ui.pick("mail");
    ui.pick("secure");
    expect(start.disabled).toBe(false);
    ui.pick("mail", false);
    ui.pick("secure", false);
    expect(start.disabled).toBe(true);
    ui.pick("staging");
    ui.pick("secure");
    await ui.click("[data-guide-start]");
    expect(ui.posts).toEqual([{ ...answers, body: { ...answers.body, share: true, start: ["secure", "staging"] } }]);
    expect(ui.visited).toEqual(["https://panel.example/addons/setup"]);
  });

  test("Esc leaves neither step, and a browser that closes it anyway gets it back", async () => {
    const ui = open(first());
    for (const step of ["consent", "guides"]) {
      expect(ui.showing()).toBe(step);
      expect(ui.dialog.attrs.get("closedby")).toBe("none");
      ui.esc();
      ui.dialog.open = false;
      ui.fire("close");
      await settle();
      expect([ui.dialog.open, ui.showing(), ui.posts]).toEqual([true, step, []]);
      if (step === "consent") await ui.click('[data-guide-share="true"]');
    }
  });

  test("a double click on one step does not answer the next", async () => {
    const ui = open(first());
    await ui.click('[data-guide-share="false"]');
    await ui.click("[data-guide-finish]", 2);
    expect([ui.showing(), ui.posts]).toEqual(["guides", []]);
  });

  test("Tab goes round inside each step", async () => {
    const ui = open(first());
    const at = () => { const { active } = ui.page; return active.dataset.guidePick ?? active.textContent.trim(); };
    ui.find('[data-guide-share="true"]').focus();
    expect([ui.tab(), at()]).toEqual([true, "Show exactly what is sent"]);
    expect([ui.tab(true), at()]).toEqual([true, "Share usage"]);
    // In between, the browser moves it.
    ui.find('[data-guide-share="false"]').focus();
    expect(ui.tab()).toBe(false);
    await ui.click('[data-guide-share="true"]');
    // From the heading backwards, and past Start only once it can be used.
    expect([ui.tab(true), at()]).toEqual([true, "No guide, just let me look around"]);
    expect([ui.tab(), at()]).toEqual([true, "secure"]);
    ui.pick("secure");
    expect([ui.tab(true), at()]).toEqual([true, "Start"]);
  });

  test("an answer that cannot be saved says so, can be tried again, and can be closed for now", async () => {
    let works = false;
    const ui = open(first(), () => works ? { ok: true, data: {} } : { ok: false, error: "the gateway did not answer" });
    await ui.click('[data-guide-share="true"]');
    ui.pick("secure");
    await ui.click("[data-guide-start]");
    expect(ui.find(".guide-error").textContent).toBe("This could not be saved: the gateway did not answer. You can try again, or close this for now.");
    expect(ui.find(".guide-error").attrs.get("role")).toBe("alert");
    expect([ui.dialog.open, ui.visited]).toEqual([true, []]);
    await ui.click("[data-guide-start]");
    expect(ui.dialog.querySelectorAll("[data-guide-dismiss]")).toHaveLength(1);
    works = true;
    await ui.click("[data-guide-start]");
    expect(ui.visited).toEqual(["https://panel.example/addons/setup"]);

    const stuck = open(first(), () => ({ ok: false }));
    await stuck.click('[data-guide-share="true"]');
    // Its button takes room from the page, so the message is scrolled to with that already there.
    const { scrolled } = stuck.page;
    const roomTaken: number[] = [];
    scrolled.push = () => roomTaken.push(stuck.dialog.querySelectorAll("[data-guide-dismiss]").length);
    await stuck.click("[data-guide-finish]");
    expect(roomTaken).toEqual([1]);
    expect(stuck.find("[data-guide-dismiss]").textContent).toBe("Close for now");
    await stuck.click("[data-guide-dismiss]");
    expect(stuck.dialog.open).toBe(false);
    expect(stuck.posts).toHaveLength(1);
    expect(stuck.events.map((event) => event.changed)).toEqual([false]);
  });

  test("a request that never ends is given up, so it cannot hold the pop-up open, in a browser without AbortSignal.timeout too", async () => {
    const waits: [() => void, number][] = [];
    const ui = open(first(), (_body, signal) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); }),
      { AbortSignal: undefined, setTimeout: (run: () => void, after: number) => { waits.push([run, after]); } });
    await ui.click('[data-guide-share="true"]');
    await ui.click("[data-guide-finish]");
    expect(waits.map(([, after]) => after)).toEqual([20000]);
    waits[0]![0]();
    await settle();
    expect(ui.find(".guide-error").textContent).toBe("The server did not answer in time. You can try again, or close this for now.");
    await ui.click("[data-guide-dismiss]");
    expect(ui.dialog.open).toBe(false);
  });

  test("cannot be closed for now while another try may still be saved", async () => {
    let answer: () => unknown = () => ({ ok: false });
    let reply!: (value: unknown) => void;
    const ui = open(first(), () => answer());
    await ui.click('[data-guide-share="true"]');
    await ui.click("[data-guide-finish]");
    answer = () => new Promise((resolve) => { reply = resolve; });
    await ui.click("[data-guide-finish]");
    expect(ui.find("[data-guide-dismiss]").disabled).toBe(true);
    reply({ ok: false });
    await settle();
    expect(ui.find("[data-guide-dismiss]").disabled).toBe(false);
  });

  test("while one answer is on its way another click or Esc sends nothing", async () => {
    let reply!: (value: unknown) => void;
    const ui = open(updated(), () => new Promise((resolve) => { reply = resolve; }));
    await ui.click("[data-guide-finish]");
    ui.esc();
    await ui.click("[data-guide-finish]");
    expect(ui.posts).toEqual([answers]);
    reply({ ok: true, data: {} });
    await settle();
    expect(ui.dialog.open).toBe(false);
  });

  test("says when another administrator answered usage sharing first, and then goes on", async () => {
    const ui = open(first(), () => ({ ok: true, data: { sharing: false } }));
    await ui.click('[data-guide-share="true"]');
    ui.pick("secure");
    await ui.click("[data-guide-start]");
    expect(ui.find(".guide-said").textContent).toStartWith("Another administrator already answered the first step: usage is not shared.");
    expect([ui.dialog.open, ui.visited]).toEqual([true, []]);
    expect(ui.page.active.textContent).toBe("Continue");
    await ui.click("[data-guide-finish]");
    expect(ui.posts).toHaveLength(1);
    expect(ui.visited).toEqual(["https://panel.example/addons/setup"]);
    // The same answer needs no word.
    const same = open(first(), () => ({ ok: true, data: { sharing: true } }));
    await same.click('[data-guide-share="true"]');
    await same.click("[data-guide-finish]");
    expect(same.dialog.open).toBe(false);
  });

  test("after an update the summary is the second step, and closes with the first one's answer", async () => {
    for (const leave of ["[data-guide-finish]", ".guide-x", "esc", 'a[href="/addons/setup"]']) {
      const ui = open(updated({ usageSharing: sharing(false) }));
      ui.esc();
      await settle();
      expect([ui.showing(), ui.posts]).toEqual(["consent", []]);
      await ui.click('[data-guide-share="true"]');
      expect([ui.showing(), ui.dialog.attrs.get("closedby")]).toEqual(["update", "closerequest"]);
      if (leave === "esc") { ui.esc(); await settle(); } else {
        const link = ui.find(leave);
        Object.assign(link, { origin: "https://panel.example", pathname: "/addons/setup", hash: "", href: "https://panel.example/addons/setup" });
        await ui.click(leave);
      }
      expect([leave, ui.posts, ui.dialog.open]).toEqual([leave, [{ ...answers, body: { ...answers.body, share: true } }], false]);
      expect(ui.visited).toEqual(leave.startsWith("a") ? ["https://panel.example/addons/setup"] : []);
    }
  });

  test("a later update's summary is alone and closes with Esc, saying nothing of usage", async () => {
    const ui = open(updated());
    expect(ui.showing()).toBe("update");
    ui.esc();
    await settle();
    expect(ui.posts).toEqual([answers]);
    expect(ui.dialog.open).toBe(false);
    expect(ui.events.map((event) => event.changed)).toEqual([false]);
  });
});
