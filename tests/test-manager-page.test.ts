// The Addons page itself: the card list, and the two client functions that act
// on a card. Disabling an addon is a decision, and it asks for one the way
// every other addon does -- through the shared dialog the shell ships, not the
// browser's confirm() in a box this project does not style.
import { beforeAll, describe, expect, test } from "bun:test";
import { ADDONS, releaseChanges } from "../addons/catalog";
import { disableLines } from "../lib/addon-changes";
import type { LockState } from "../lib/root-locks";
import { accessErrorPage, accessPreviewPage, indexPage, notFoundPage, setupErrorPage, setupPage, updatePage } from "../manager/views";
import { El, newPage } from "./page-dom";

let page = "";
let empty = "";
let setup = "";
let updates = "";

beforeAll(async () => {
  page = await indexPage(["instatic"]).text();
  empty = await indexPage([]).text();
  setup = await setupPage({ off: false, actions: [], steps: [], guides: [] }).text();
  updates = await updatePage(null, "2.2.0").text();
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
    expect(page).toInclude("addon-row");
    expect(page).toInclude("Instatic");
    expect(page).toInclude("/addons/instatic");
    expect(page).toInclude('aria-label="Open Instatic CMS">Open</a>');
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
      CLP_ROOT: { querySelectorAll: () => [], querySelector: () => null },
      document: { createElement: () => ({ setAttribute() {} }) },
      ...stubs,
    };
    const names = ["managerJobCard", "describeManagerJob", "startManagerJob", "enableAddon", "disableAddon"];
    const source = names.map(fnSource).join("\n");
    const fns = new Function(...Object.keys(globals), `${source}\nreturn { ${names.join(", ")} };`)(...Object.values(globals)) as {
      managerJobCard: (source: unknown, key: string, standalone?: boolean) => { attributes: Record<string, string> };
      startManagerJob: (path: string, title: string, source: unknown, key: string) => Promise<void>;
      enableAddon: (name: string, source: unknown) => Promise<void>;
      disableAddon: (name: string, title: string, source: unknown) => Promise<void>;
    };
    return { ...fns, calls, named: (name: string) => calls.filter((item) => item.name === name) };
  };

  // The lines the server put on the row's Disable button.
  const disableButton = { get dataset() {
    return { disable: /data-disable="([^"]*)" onclick="disableAddon\('instatic'/.exec(page)![1]!.replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&") };
  } };

  test("disabling asks through the shared dialog what it does and does not do", async () => {
    const page = cardFunctions();
    await page.disableAddon("instatic", "Instatic CMS", disableButton);
    const [dialog] = page.named("confirmAction");
    const options = dialog!.args[0] as { title: string; details: string[]; confirmLabel: string; danger: boolean };
    expect(options.title).toBe("Disable Instatic CMS?");
    expect(options.confirmLabel).toBe("Disable");
    expect(options.danger).toBe(true);
    expect(options.details).toEqual(disableLines(ADDONS.instatic!));
    expect(options.details.join(" ")).toContain("Docker stays installed");
    expect(page.named("call").map((item) => item.args[0])).toEqual(["/api/addons/instatic/disable"]);
  });

  /** What the server put on a row's Enable button, read back as the browser would. */
  const enableData = (html: string, name: string): string | undefined => {
    const button = new RegExp(`<button[^>]*onclick="enableAddon\\('${name}', this\\)"`).exec(html)![0];
    return /data-enable="([^"]*)"/.exec(button)?.[1]?.replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
  };
  const available = ["instatic", "smtp", "maintenance", "system-tweaks", "stager"];
  const rows = (installed: boolean, locks: () => LockState = () => "unlocked") =>
    indexPage([], null, { available, unitInstalled: () => installed, locks: (addon) => addon === "system-tweaks" ? locks() : "unlocked" }).text();

  test("enabling asks first only where it changes something at once", async () => {
    const html = await rows(true);
    expect(available.filter((name) => enableData(html, name) !== undefined)).toEqual(["instatic", "maintenance", "system-tweaks"]);

    const page = cardFunctions();
    await page.enableAddon("maintenance", { dataset: { enable: enableData(html, "maintenance") } });
    expect(page.named("confirmAction").map((item) => item.args[0])).toEqual([{
      title: "Enable Maintenance Mode?", text: "This happens as soon as you enable it:",
      details: ADDONS.maintenance!.enabling, confirmLabel: "Enable",
    }]);
    expect(page.named("call").map((item) => item.args[0])).toEqual(["/api/addons/maintenance/enable"]);

    const declined = cardFunctions({ confirmAction: async () => false });
    await declined.enableAddon("maintenance", { dataset: { enable: enableData(html, "maintenance") } });
    expect(declined.calls).toEqual([]);

    const plain = cardFunctions();
    await plain.enableAddon("stager", { dataset: {} });
    expect(plain.named("confirmAction")).toEqual([]);
    expect(plain.named("call")).toHaveLength(1);
  });

  test("the same dialog says what gets installed and that root has locked the addon", async () => {
    const html = await rows(false, () => "locked");
    const docker = JSON.parse(enableData(html, "instatic")!);
    expect(docker.installs).toBe("Docker");
    expect(docker.lines.join(" ")).toContain("get.docker.com");
    expect(JSON.parse(enableData(html, "smtp")!).installs).toBe("Postfix");
    const locked = JSON.parse(enableData(html, "system-tweaks")!);
    expect(locked.lines.at(-1)).toContain("clp-addons unlock system-tweaks");
    expect(locked.lines).toHaveLength(ADDONS["system-tweaks"]!.enabling!.length + 1);

    // A damaged lock file locks it too, but root locked nothing.
    const damaged = JSON.parse(enableData(await rows(true, () => "damaged"), "system-tweaks")!).lines.at(-1);
    expect(damaged).toStartWith("Root's lock file cannot be read or trusted, so System Tweaks counts as locked:");
    expect(damaged).not.toContain("clp-addons unlock");

    const page = cardFunctions();
    await page.enableAddon("instatic", { dataset: { enable: enableData(html, "instatic") } });
    expect(page.named("confirmAction")).toHaveLength(1);
    expect((page.named("confirmAction")[0]!.args[0] as { confirmLabel: string }).confirmLabel).toBe("Install Docker and enable");
  });

  test("a declined dialog starts nothing", async () => {
    const page = cardFunctions({ confirmAction: async () => false });
    await page.disableAddon("instatic", "Instatic CMS", disableButton);
    expect(page.calls).toEqual([]);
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
    for (const [html, first] of [[page, "H1 heading"], [setup, "Setup's line"], [updates, "H1 of Updates"], [missing, "Page not found"]] as const) {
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
  for (const [kind, state, reloads] of [["enable", "done", 0], ["disable", "done", 0], ["update", "failed", 0], ["update", "done", 1]] as const) {
    let navigations = 0;
    let repaints = 0;
    const notices: string[] = [];
    const run = new Function("location", "repaintPage", "notify", "findAddons", "showBadge", "clpGuide", "CLP_ROOT",
      `${fnSource("managerJobFinished")}\nreturn managerJobFinished;`)(
      { reload() { navigations++; } }, async () => { repaints++; return true; }, (message: string) => notices.push(message), () => {}, () => {}, { refresh() {} }, { getElementById: () => null },
    );
    await run({ kind, state, addon: "git", error: "download failed" });
    expect(navigations).toBe(reloads);
    expect(repaints).toBe(reloads ? 0 : 1);
    if (!reloads) expect(notices[0]).toContain(state === "failed" ? "download failed" : "git");
    if (reloads || state === "failed") continue;
    // The message sends the eye to the page's notice when there is something to check.
    expect(notices[0]).not.toContain("top of the page");
    await run({ kind, state, addon: "git", warnings: ["The tunnel keeps running."] });
    expect(notices[1]).toContain("See what to check at the top of the page");
  }
});

test("each of our own pages is named by its tab, with the heading left to screen readers and no way back beside it", async () => {
  const pages = {
    "Addons": [page, "Addons"], "Setup": [setup, "Setup"], "Setup's error": [await setupErrorPage("no answer").text(), "Setup"],
    "Updates": [updates, "Updates"], "Access's error": [await accessErrorPage("no answer").text(), "Access"],
    "a preview from Access": [await accessPreviewPage("Preview", "", "").text(), "Access"],
  } as const;
  for (const [name, [html, tab]] of Object.entries(pages)) {
    const strip = /<nav class="clp-addon-tabs addons-tabs"[\s\S]*?<\/nav>/.exec(html)![0];
    expect(strip.match(/aria-current="page">([^<]*)</)![1], name).toBe(tab);
    expect(html, name).not.toInclude("Back to Addons");
    if (name !== "a preview from Access") expect(html.match(/<h1[^>]*>/g), name).toEqual(['<h1 class="visually-hidden">']);
  }
});

test("an unknown address is a page with a way back", async () => {
  const missing = notFoundPage();
  expect(missing.status).toBe(404);
  const html = await missing.text();
  expect(html).toInclude("<h1>Page not found</h1>");
  expect(html).toMatch(/<nav class="clp-addon-tabs addons-tabs"[^>]*><a class="clp-addon-nav-link" href="\/addons\/"/);
});

describe("what the installed release changed", () => {
  test("comes from the newest release up to the installed one that has notices", () => {
    const changes = releaseChanges("2.2.0-rc.5")!;
    expect(changes.release).toBe("2.2.0");
    expect(changes.addons.find((addon) => addon.name === "redirects")).toMatchObject({ isNew: true });
    expect(changes.addons.find((addon) => addon.name === "firewall")!.notes.length).toBeGreaterThan(0);
    // A patch release without notices still shows the last ones.
    expect(releaseChanges("2.2.1")!.release).toBe("2.2.0");
    expect(releaseChanges("2.1.0")?.release).not.toBe("2.2.0");
    expect(releaseChanges("0.0.1")).toBeNull();
  });

  test("the Updates page lists every note, read or not", async () => {
    const html = await updatePage(null, "2.2.0").text();
    expect(html).toInclude('id="release-changes"');
    expect(html).toInclude("What changed in v2.2.0");
    for (const { name, notes } of releaseChanges("2.2.0")!.addons) {
      expect(html).toInclude(`id="release-changes-${name}"`);
      for (const note of notes) expect(html).toInclude(Bun.escapeHTML(note));
    }
  });
});
