// The Addons page itself: the card list, and the two client functions that act
// on a card. Disabling an addon is a decision, and it asks for one the way
// every other addon does -- through the shared dialog the shell ships, not the
// browser's confirm() in a box this project does not style.
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { ADDONS, releaseChanges } from "../addons/catalog";
import { disableLines } from "../lib/addon-changes";
import type { LockState } from "../lib/root-locks";
import type { ManagerJobView } from "../manager/action";
import ADDON_GROUPS_JS from "../manager/addon-groups.client.js" with { type: "text" };
import MANAGER_INDEX_JS from "../manager/views.client.js" with { type: "text" };
import { accessErrorPage, accessPreviewPage, indexPage, notFoundPage, setupErrorPage, setupPage, updatePage } from "../manager/views";
import { El, newPage } from "./page-dom";

let page = "";
let empty = "";
let setup = "";
let started = "";
let updates = "";

beforeAll(async () => {
  page = await indexPage(["instatic"]).text();
  empty = await indexPage([]).text();
  setup = await setupPage({ off: false, actions: [], steps: [], guides: [] }).text();
  const step = { id: "updates", title: "Updates", href: "/", addon: null, state: "todo" as const, reason: "r" };
  started = await setupPage({ off: false, actions: [], steps: [step], guides: ["secure"] }).text();
  updates = await updatePage(null, "2.5.0").text();
});

/** A client function's declaration as the page ships it, to run on its own. */
function fnSource(name: string): string {
  const named = page.indexOf(`function ${name}(`);
  if (named === -1) return "";
  const at = page.slice(named - 6, named) === "async " ? named - 6 : named;
  return page.slice(at, page.indexOf("\n}", at) + 2);
}

describe("the card list", () => {
  test("renders a card naming the addon and its mount", () => {
    expect(page).toInclude('<article class="addon-item is-on" id="addon-instatic"');
    expect(page).toInclude("Instatic");
    expect(page).toInclude("/addons/instatic");
    expect(page).toInclude('<a href="/addons/instatic/">Instatic CMS</a>');
  });

  // The badge used to be markup rather than state, so every addon read as
  // running whether or not anything was.
  test("does not hardcode a Live badge", () => {
    expect(page).not.toInclude("badge state-running");
    expect(page).not.toInclude("Live");
  });

  test("marks a recommended addon only while it is off", async () => {
    const off = await indexPage([], null, { available: ["system-tweaks", "instatic"] }).text();
    expect(off.match(/>Recommended</g)).toHaveLength(1);
    expect(await indexPage(["system-tweaks"]).text()).not.toInclude(">Recommended<");
  });

  test("says so when there is nothing to list", () => {
    expect(empty).toInclude("No addons are currently available.");
  });
});

describe("acting on a card", () => {
  test("the page carries the shared dialog and notice holder", () => {
    expect(page).toInclude('<dialog id="clp-confirm"');
    expect(page).toInclude('id="clp-flash"');
  });

  type Calls = { name: string; args: unknown[] }[];
  /**
   * The manager's own card functions, run against stand-ins for the shared
   * shell. confirm() and alert() throw: the shell keeps both as what it
   * degrades to, and these functions are not to reach for either.
   */
  const cardFunctions = (stubs: Record<string, unknown> = {}) => {
    const calls: Calls = [];
    const record = (name: string, reply?: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
      calls.push({ name, args });
      return reply?.(...args);
    };
    const globals: Record<string, unknown> = {
      confirmAction: record("confirmAction", async () => true),
      clearNotice: record("clearNotice"),
      busy: record("busy"),
      call: record("call", async () => ({ ok: true, data: { jobId: "job-1" } })),
      showJob: record("showJob"),
      watchJob: record("watchJob"),
      notify: record("notify"),
      managerJobFinished: () => {},
      confirm: () => { throw new Error("confirm() was called"); },
      alert: () => { throw new Error("alert() was called"); },
      CLP_ROOT: { querySelectorAll: () => [], querySelector: () => ({ parentNode: { insertBefore() {} } }) },
      document: { createElement: () => ({ setAttribute() {} }) },
      ...stubs,
    };
    const names = ["managerJobCard", "describeManagerJob", "startManagerJob"];
    const source = names.map(fnSource).join("\n");
    const fns = new Function(...Object.keys(globals), `${source}\nreturn { ${names.join(", ")} };`)(...Object.values(globals)) as {
      managerJobCard: (source: unknown, key: string, standalone?: boolean) => { attributes: Record<string, string> };
      startManagerJob: (path: string, title: string, source: unknown, key: string) => Promise<void>;
    };
    return { ...fns, calls, named: (name: string) => calls.filter((item) => item.name === name) };
  };

  const JOB = "20261021T120000Z-000001";
  const jobOf = (kind: string, names: string[], over: Partial<ManagerJobView> = {}): ManagerJobView => ({
    id: JOB, kind, addon: names.length === 1 ? names[0]! : "", state: "queued", step: "", error: "", createdAt: "", startedAt: "", finishedAt: "",
    addons: names.map((name) => ({ name, title: ADDONS[name]!.title, state: "queued", error: "" })), ...over,
  });

  /** The Addons page with its own scripts; `answer` is what the manager says to a click, and `next` the page after the job. */
  const addonsPage = (html: string, options: { accept?: boolean; answer?: (names: string[]) => unknown; next?: () => string | null; hash?: string; keeps?: string } = {}) => {
    const { page: tab, document } = newPage();
    const main = (source: string) => source.slice(source.indexOf("<main>"), source.indexOf("</main>"));
    tab.body.innerHTML = main(html);
    const asked: { title: string; text: string; details: string[]; confirmLabel: string; danger?: boolean }[] = [];
    const posted: { path: string; addons: string[] }[] = [];
    const watched: { id: string; done: (job: ManagerJobView) => Promise<void>; update: (job: ManagerJobView) => void }[] = [];
    const notices: string[] = [];
    const said: string[] = [];
    const read: string[] = [];
    let guideChecks = 0;
    let repaints = 0;
    const globals: Record<string, unknown> = {
      document, CLP_ROOT: document, CLP_BASE: "/addons", Element: El, location: { hash: options.hash ?? "", reload() {} }, window: { addEventListener() {} },
      localStorage: { getItem: () => null, setItem() {} }, sessionStorage: { getItem: () => null },
      IntersectionObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} }, clpGuide: { badge() {}, refresh() { guideChecks++; } },
      confirmAction: async (question: typeof asked[number]) => { asked.push(question); return options.accept ?? true; },
      call: async (path: string, init: { body: string }) => {
        const { addons } = JSON.parse(init.body) as { addons: string[] };
        posted.push({ path, addons });
        return { data: options.answer?.(addons) ?? { jobId: JOB, existing: false, job: jobOf(path.split("/").at(-1)!, addons) } };
      },
      watchJob: (id: string, _card: El, done: never, update: never) => { watched.push({ id, done, update }); },
      repaintPage: async () => {
        repaints++;
        const next = options.next?.();
        if (next) tab.body.innerHTML = main(next);
        if (options.keeps) document.getElementById(options.keeps)!.focus();
        return next !== null;
      },
      announce: (text: string) => { said.push(text); }, fetch: async (_url: string, init: { body: string }) => { read.push(...JSON.parse(init.body).addons); return { ok: true }; },
      notify: (text: string, kind: string) => { notices.push(`${kind}: ${text}`); },
      busy() {}, clearNotice() {}, flashTarget() {}, csrf: () => "", setTimeout() {},
    };
    const api = new Function(...Object.keys(globals), `${MANAGER_INDEX_JS}\n${ADDON_GROUPS_JS}\nreturn { changePicked, disableMode, clearPicked };`)(...Object.values(globals)) as {
      changePicked: (event: unknown, group: El) => Promise<void>; disableMode: (on: boolean) => void; clearPicked: (group: El) => void;
    };
    const group = (kind: string) => tab.body.querySelector(`[data-group="${kind}"]`)!;
    return {
      ...api, tab, asked, posted, watched, notices, said, read, group, counts: () => ({ repaints, guideChecks }),
      item: (name: string) => tab.body.querySelector(`#addon-${name}`)!,
      press: async (kind: "enable" | "disable", ...names: string[]) => {
        if (kind === "disable") api.disableMode(true);
        for (const name of names) tab.body.querySelector(`#addon-${name}`)!.querySelector(".addon-pick")!.checked = true;
        await api.changePicked({ preventDefault() {} }, group(kind));
      },
    };
  };

  const available = ["instatic", "smtp", "maintenance", "system-tweaks", "stager"];
  const listed = (installed: boolean, locks: () => LockState = () => "unlocked", over: Parameters<typeof indexPage>[2] = {}, enabled: string[] = []) =>
    indexPage(enabled, null, {
      available: available.filter((name) => !enabled.includes(name)), unitInstalled: () => installed,
      locks: (addon) => addon === "system-tweaks" ? locks() : "unlocked", ...over,
    }).text();

  test("disabling asks through the shared dialog what it does and does not do", async () => {
    const tab = addonsPage(page);
    await tab.press("disable", "instatic");
    expect(tab.asked).toHaveLength(1);
    expect(tab.asked[0]).toMatchObject({ title: "Disable Instatic CMS?", confirmLabel: "Disable", danger: true, details: disableLines(ADDONS.instatic!) });
    expect(tab.asked[0]!.details.join(" ")).toContain("Docker stays installed");
    expect(tab.posted).toEqual([{ path: "/api/addons/disable", addons: ["instatic"] }]);
  });

  test("enabling asks first only where it changes something at once", async () => {
    const html = await listed(true);
    const tab = addonsPage(html);
    await tab.press("enable", "maintenance");
    expect(tab.asked).toEqual([{
      title: "Enable Maintenance Mode?", text: "This happens as soon as you enable it:", details: ADDONS.maintenance!.enabling!, confirmLabel: "Enable",
    }]);
    expect(tab.posted).toEqual([{ path: "/api/addons/enable", addons: ["maintenance"] }]);

    const plain = addonsPage(html);
    await plain.press("enable", "stager", "smtp");
    expect(plain.asked).toEqual([]);
    expect(plain.posted).toEqual([{ path: "/api/addons/enable", addons: ["smtp", "stager"] }]);
  });

  test("several get one question, about only those that change something at once", async () => {
    const tab = addonsPage(await listed(false, () => "locked"));
    await tab.press("enable", "instatic", "smtp", "stager", "system-tweaks");
    expect(tab.asked).toHaveLength(1);
    const { title, details, confirmLabel } = tab.asked[0]!;
    expect(title).toBe("Enable System Tweaks, Instatic CMS, and 2 more?");
    expect(confirmLabel).toBe("Install Docker and Postfix and enable");
    expect([...new Set(details.map((line) => line.split(":")[0]))].sort()).toEqual(["Instatic CMS", "SMTP Relay", "System Tweaks"]);
    expect(details.join(" ")).toContain("get.docker.com");
    expect(details.find((line) => line.includes("clp-addons unlock system-tweaks"))).toStartWith("System Tweaks: ");
    expect(tab.posted).toHaveLength(1);
  });

  test("a damaged lock file counts as locked, but root locked nothing", async () => {
    const tab = addonsPage(await listed(true, () => "damaged"));
    await tab.press("enable", "system-tweaks");
    expect(tab.asked[0]!.details.at(-1)).toStartWith("Root's lock file cannot be read or trusted, so System Tweaks counts as locked:");
    expect(tab.asked[0]!.details.join(" ")).not.toContain("clp-addons unlock");
  });

  test("a declined dialog starts nothing", async () => {
    const tab = addonsPage(page, { accept: false });
    await tab.press("disable", "instatic");
    expect([tab.posted, tab.watched]).toEqual([[], []]);
  });

  test("a job for several shows how far each is, and the page is drawn anew once, when it has ended", async () => {
    const before = await listed(true);
    const error = "docker is not active";
    const ended = jobOf("enable", ["maintenance", "stager"], { state: "partial", error: `Stager: ${error}` });
    Object.assign(ended.addons![0]!, { state: "done" });
    Object.assign(ended.addons![1]!, { state: "failed", error, enabled: false });
    const after = await listed(true, undefined, { job: ended }, ["maintenance"]);
    const tab = addonsPage(before, { next: () => after });
    await tab.press("enable", "maintenance", "stager");
    const states = () => ["maintenance", "stager"].map((name) => tab.item(name).querySelector(".addon-state")?.textContent);
    const progress = () => tab.group("enable").querySelector("[data-progress]")!.textContent;
    expect([states(), progress()]).toEqual([["Waiting", "Waiting"], "Enabling 1 of 2"]);
    const running = structuredClone(ended);
    running.state = "running";
    Object.assign(running.addons![1]!, { state: "running", error: "" });
    tab.watched[0]!.update(running);
    expect([states(), progress()]).toEqual([["Enabled", "Enabling"], "Enabling 2 of 2"]);
    expect(tab.counts()).toEqual({ repaints: 0, guideChecks: 0 });

    await tab.watched[0]!.done(ended);
    expect(tab.counts()).toEqual({ repaints: 1, guideChecks: 1 });
    expect(tab.item("maintenance").className).toContain("is-on");
    expect(tab.item("stager").querySelector(".addon-state")!.textContent).toBe("Failed");
    // Picked still, to try again. The notice in view already says why, and is read out.
    expect(tab.item("stager").querySelector(".addon-pick")!.checked).toBe(true);
    expect(tab.notices).toEqual([]);
    expect(tab.said).toEqual([`Stager was not enabled. ${error} Maintenance Mode is on.`]);
    expect(tab.tab.active.id).toBe("job-failure");
  });

  test("after a job the focus is on the group the addons went to, unless something kept it", async () => {
    for (const keeps of [undefined, "addon-find"]) {
      const after = await listed(true, undefined, {}, ["stager"]);
      const tab = addonsPage(await listed(true), { next: () => after, keeps });
      await tab.press("enable", "stager");
      const job = jobOf("enable", ["stager"], { state: "done" });
      job.addons![0]!.state = "done";
      await tab.watched[0]!.done(job);
      expect(tab.tab.active.id || tab.tab.active.textContent).toBe(keeps ?? "Enabled");
    }
  });

  test("a job whose page cannot be drawn anew gives the buttons back, without what it already switched", async () => {
    for (const kind of ["enable", "disable"] as const) {
      const [first, second] = ["maintenance", "stager"] as const;
      const tab = addonsPage(await listed(true, undefined, {}, kind === "disable" ? [first, second] : []), { next: () => null });
      await tab.press(kind, first, second);
      const ended = jobOf(kind, [first, second], { state: "failed", error: "gone" });
      ended.addons![0]!.state = "done";
      ended.addons![1]!.state = "running";
      await tab.watched[0]!.done(ended);
      expect(tab.group(kind).querySelector(".addon-progress")!.hidden).toBe(true);
      expect(tab.group(kind).querySelector("[data-manager-job-status]")).toBeNull();
      expect(tab.item(first).querySelector(".addon-state")!.textContent).toBe(kind === "enable" ? "Enabled" : "Disabled");
      expect(tab.item(second).querySelector(".addon-state")).toBeNull();
      expect([first, second].map((name) => tab.item(name).querySelector(".addon-pick")!.disabled)).toEqual([true, false]);
      await tab.press(kind, second);
      expect(tab.posted.at(-1)!.addons).toEqual([second]);
    }
  });

  test("a click while another job runs shows that job, says so, and keeps what was picked", async () => {
    const html = await listed(true);
    const after = await listed(true, undefined, {}, ["smtp"]);
    const other = jobOf("enable", ["smtp"], { state: "running" });
    const tab = addonsPage(html, { answer: () => ({ jobId: JOB, existing: true, job: other }), next: () => after });
    await tab.press("enable", "stager");
    expect(tab.notices).toEqual(["warn: Another change is still running. Yours has not started: press Enable again once it has ended."]);
    expect(tab.item("smtp").querySelector(".addon-state")).not.toBeNull();
    expect(tab.item("stager").querySelector(".addon-state")).toBeNull();
    await tab.watched[0]!.done({ ...other, state: "done", addons: [{ ...other.addons![0]!, state: "done" }] });
    expect(tab.item("stager").querySelector(".addon-pick")!.checked).toBe(true);
    expect(tab.group("enable").querySelector("[data-picked]")!.textContent).toBe("1 selected");
    expect(tab.posted).toHaveLength(1);
  });

  test("what was picked here comes back without what another tab's job failed for", async () => {
    const other = jobOf("enable", ["smtp"], { state: "failed", error: "no" });
    Object.assign(other.addons![0]!, { state: "failed", error: "no", enabled: false });
    const after = await listed(true, undefined, { job: other });
    const tab = addonsPage(await listed(true), { answer: () => ({ jobId: JOB, existing: true, job: { ...other, state: "running" } }), next: () => after });
    await tab.press("enable", "stager");
    await tab.watched[0]!.done(other);
    expect(tab.group("enable").querySelectorAll(".addon-pick:checked").map((box) => box.value)).toEqual(["stager"]);
    expect(tab.item("smtp").querySelector(".addon-state")!.textContent).toBe("Failed");
  });

  test("Disable mode keeps each name without its link, and works when root has locked them all", async () => {
    const tab = addonsPage(await listed(true, () => "locked", {}, ["system-tweaks"]));
    const name = tab.item("system-tweaks").querySelector(".addon-name")!.querySelector("a")!;
    tab.disableMode(true);
    expect([name.textContent, name.getAttribute("href")]).toEqual(["System Tweaks", null]);
    expect(tab.tab.active.className).toBe("addon-lock");
    expect(tab.group("disable").querySelector("[data-picked]")!.textContent).toBe("");
    tab.disableMode(false);
    expect(name.getAttribute("href")).toBe("/addons/system-tweaks/");
  });

  test("Disable mode goes to the first row the search shows", async () => {
    const tab = addonsPage(await listed(true, undefined, {}, ["maintenance", "stager"]));
    tab.item("maintenance").hidden = true;
    tab.disableMode(true);
    expect(tab.tab.active.value).toBe("stager");
  });

  test("Enter on a row that is not picked picks it, and starts nothing", async () => {
    const tab = addonsPage(await listed(true));
    const box = tab.item("stager").querySelector(".addon-pick")!;
    let prevented = 0;
    let clicks = 0;
    Object.assign(box, { click: () => { clicks++; } });
    const enter = () => tab.tab.body.listeners.keydown!.forEach((listener) => listener({ key: "Enter", target: box, preventDefault: () => { prevented++; } }));
    enter();
    expect([prevented, clicks]).toEqual([1, 1]);
    box.checked = true;
    enter();
    expect([prevented, clicks]).toEqual([1, 1]);
  });

  test("a link to an addon's notes opens them, and only those are read", async () => {
    const html = await indexPage(["dns", "maintenance"], null, { version: "2.5.0", since: "2.1.3" }).text();
    const tab = addonsPage(html);
    expect(tab.read).toEqual([]);
    const pressed: (string | null)[] = [];
    const click = spyOn(El.prototype, "click").mockImplementation(function (this: El) { pressed.push(this.getAttribute("aria-controls")); });
    addonsPage(html, { hash: "#addon-maintenance" });
    expect(pressed).toEqual([]);
    addonsPage(html, { hash: "#addon-notes-maintenance" });
    expect(pressed).toEqual(["notes-of-maintenance"]);
    // The browser would jump to it once the script has placed the row.
    expect(html).not.toContain('id="addon-notes-');
    click.mockRestore();
  });

  test("a failed manager job reports in the page, not through alert()", async () => {
    const page = cardFunctions({ call: async () => { throw new Error("the manager is restarting"); } });
    await page.startManagerJob("/api/addons/git/enable", "Enabling git", null, "git");
    expect(page.named("notify").map((item) => item.args)).toEqual([["the manager is restarting", "error"]]);
    expect(page.named("busy").map((item) => item.args[0])).toEqual([true, false]);
    expect(page.named("watchJob")).toEqual([]);
  });

  test("a job already running is named by its own record, never by the click", async () => {
    const clicked = { closest: () => ({ clicked: true }) };
    const page = cardFunctions({
      call: async () => ({ ok: true, data: { jobId: "job-1", existing: true, job: { kind: "update" } } }),
    });
    await page.startManagerJob("/api/addons/git/disable", "Disabling git", clicked, "git");
    const [shown] = page.named("showJob");
    expect(shown!.args[0]).toBe("Updating clp-addons");
    expect(shown!.args[1]).not.toEqual({ clicked: true });
    expect(page.named("watchJob")[0]!.args[1]).toBe(shown!.args[1]);
  });

  test("a job whose card is not on the page gets one above the cards", async () => {
    const missing = await notFoundPage().text();
    for (const [html, first] of [[page, "H1 heading"], [setup, "Setup's own heading"], [started, "Setup's line"], [updates, "H1 of Updates"], [missing, "Page not found"]] as const) {
      const { page: tab, document } = newPage();
      tab.body.innerHTML = html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
      const card = cardFunctions({ CLP_ROOT: document, document }).managerJobCard(null, "somewhere-else", true) as unknown as El;
      expect(card.getAttribute("data-manager-job-card")).toBe("somewhere-else");
      const siblings = card.parentNode!.children.filter((child) => child.tag !== "#text");
      const before = siblings[siblings.indexOf(card) - 1]!;
      expect(before.matches(".page-lead, .page-heading, h1"), first).toBe(true);
      // Never inside the row a heading shares with its buttons.
      expect(card.closest(".page-heading, .page-lead"), first).toBeNull();
      expect(card.closest("#clp-content"), first).not.toBeNull();
      expect(siblings.length, first).toBeGreaterThan(siblings.indexOf(card) + 1);
    }
  });
});

test("only a successful manager update reloads its replaced script", async () => {
  for (const [kind, state, reloads] of [["enable", "done", 0], ["disable", "done", 0], ["enable", "partial", 0], ["update", "failed", 0], ["update", "done", 1]] as const) {
    let navigations = 0;
    let repaints = 0;
    const notices: string[] = [];
    const said: string[] = [];
    let row: { getBoundingClientRect(): object } | null = null;
    const run = new Function("location", "repaintPage", "notify", "showBadge", "clpGuide", "CLP_ROOT", "announce", "window",
      `const listNames = (names) => names.join(" and ");\n${["describeManagerJob", "addonInView", "reportManagerJob", "managerJobFinished"].map(fnSource).join("\n")}\nreturn managerJobFinished;`)(
      { reload() { navigations++; } }, async () => { repaints++; return true; }, (message: string) => notices.push(message), () => {}, { refresh() {} },
      { getElementById: (id: string) => id === "addon-git" ? row : null }, (message: string) => said.push(message), { innerHeight: 900 },
    );
    const addons = kind === "update" ? undefined : [{ name: "git", title: "Git Deploy", state: "done" }];
    await run({ kind, state, addon: "git", error: "download failed", addons });
    expect(navigations).toBe(reloads);
    expect(repaints).toBe(reloads ? 0 : 1);
    if (!reloads) expect(notices[0]).toContain(state === "done" ? `${kind === "enable" ? "Enabled" : "Disabled"} Git Deploy.` : "download failed");
    if (reloads || state !== "done") continue;
    // The message sends the eye to the page's notice when there is something to check.
    expect(notices[0]).not.toContain("top of the page");
    await run({ kind, state, addon: "git", addons, warnings: ["The tunnel keeps running."] });
    expect(notices[1]).toContain("See what to check at the top of the page");
    // Its row is ringed, so in view that says it.
    row = { getBoundingClientRect: () => ({ top: 100, bottom: 140, height: 40 }) };
    await run({ kind, state, addon: "git", addons });
    expect([notices.length, said]).toEqual([2, [`${kind === "enable" ? "Enabled" : "Disabled"} Git Deploy.`]]);
  }
});

test("each of our own pages is named in the header, with the heading left to screen readers and no way back beside it", async () => {
  const pages = {
    "Addons": [page, "Addons"], "Setup": [setup, "Setup"], "Setup's error": [await setupErrorPage("no answer").text(), "Setup"],
    "Updates": [updates, "Updates"], "Access's error": [await accessErrorPage("no answer").text(), "Access"],
    "a preview from Access": [await accessPreviewPage("Preview", "", "").text(), "Access"],
  } as const;
  for (const [name, [html, title]] of Object.entries(pages)) {
    expect(/id="clp-addons-button"[^>]*>([^<]*)</.exec(html)![1], name).toBe(title);
    expect(/id="clp-addons-menu"[\s\S]*?aria-current="page">([^<]*)</.exec(html)![1], name).toBe(title);
    expect(html, name).not.toInclude("Back to Addons");
    if (name !== "a preview from Access") expect(html.match(/<h1[^>]*>/g), name).toEqual(['<h1 class="visually-hidden">']);
  }
});

test("an unknown address is a page with a way back", async () => {
  const missing = notFoundPage();
  expect(missing.status).toBe(404);
  const html = await missing.text();
  expect(html).toInclude("<h1>Page not found</h1>");
  expect(html).toMatch(/id="clp-addons-menu" hidden><a href="\/addons\/"/);
});

describe("what the installed release changed", () => {
  const newest = releaseChanges("99.0.0")!.release;
  const quietPatch = newest.replace(/\d+$/, (patch) => String(Number(patch) + 1));

  test("comes from the newest release up to the installed one that has notices", () => {
    const changes = releaseChanges("2.5.0-rc.5")!;
    expect(changes.release).toBe("2.5.0");
    expect(changes.addons.find((addon) => addon.name === "redirects")).toMatchObject({ isNew: true });
    expect(changes.addons.find((addon) => addon.name === "firewall")!.notes.length).toBeGreaterThan(0);
    // A patch release without notices still shows the last ones.
    expect(releaseChanges(quietPatch)!.release).toBe(newest);
    expect(releaseChanges("2.1.0")?.release).not.toBe("2.5.0");
    expect(releaseChanges("0.0.1")).toBeNull();
  });

  test("the Updates page lists every note, read or not", async () => {
    const html = await updatePage(null, "2.5.0").text();
    expect(html).toInclude('id="release-changes"');
    expect(html).toInclude("What changed in v2.5.0");
    // The installed release's changelog is linked once, with the list; a version that waits links its own.
    expect(html).toInclude('releases/tag/v2.5.0" target="_blank" rel="noopener noreferrer">Full changelog</a>');
    expect(html).not.toInclude(">Changelog</a>");
    expect(await updatePage({ current: "2.5.0", latest: "2.5.0", hasUpdate: false }, "2.5.0").text()).toInclude('<span class="update-state is-ok">Up to date</span>');
    // A release without news of its own lists an earlier one's, so it keeps a link to its own changelog.
    expect(await updatePage(null, quietPatch).text()).toInclude(`releases/tag/v${quietPatch}" target="_blank" rel="noopener noreferrer">Changelog</a>`);
    const waiting = await updatePage({ current: "2.5.0-rc.2", latest: "2.5.0", hasUpdate: true }, "2.5.0-rc.2").text();
    expect(waiting).toInclude('releases/tag/v2.5.0-rc.2" target="_blank" rel="noopener noreferrer">Full changelog</a>');
    expect(waiting).toInclude('releases/tag/v2.5.0" target="_blank" rel="noopener noreferrer">v2.5.0</a>');
    for (const { name, notes } of releaseChanges("2.5.0")!.addons) {
      expect(html).toInclude(`id="release-changes-${name}"`);
      for (const note of notes) expect(html).toInclude(Bun.escapeHTML(note));
    }
  });
});
