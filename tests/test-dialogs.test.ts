import { NO_STORAGE } from "./fixtures/storage";
// What every popup of the addon pages has in common.
import { describe, expect, test } from "bun:test";
import { BASE_CLIENT_JS, renderLayout } from "../lib/app-ui";
import { CLOUDFLARE_SCOPE_JS, cloudflareConnectDialogHtml } from "../lib/cloudflare/connect-dialog";
import { DIALOGS as DNS_DIALOGS } from "../addons/dns/app/views";
import DNS_CLIENT from "../addons/dns/app/views.client.js" with { type: "text" };
import FIREWALL_CLIENT from "../addons/firewall/app/views.client.js" with { type: "text" };
import { dashboardView as instaticView } from "../addons/instatic/app/views";
import { dashboardView as redirectsView } from "../addons/redirects/app/views";
import { dashboardView as resourceLimitsView } from "../addons/resource-limits/app/views";
import { dashboardView as smtpView } from "../addons/smtp/app/views";
import { dashboardView as terminalView } from "../addons/terminal/app/views";
import { providerReply } from "../addons/firewall/app/views";
import { type El, newPage } from "./page-dom";

const shell = renderLayout("Fleet", "", { base: "/addons/test", script: "" });
const pages: Record<string, string> = {
  shell: shell.slice(shell.indexOf('<dialog id="clp-confirm"'), shell.indexOf("</dialog>", shell.indexOf('<dialog id="clp-confirm"')) + 9),
  cloudflare: cloudflareConnectDialogHtml({ prefix: "x", onSubmit: "s(event)", copyFn: "c", clipboardIcon: "" }),
  dns: DNS_DIALOGS,
  netcup: providerReply("netcup", { state: "error", connected: true, error: "x" }).html,
  instatic: instaticView([], { tags: ["0.0.18"], source: "fallback", latest: "0.0.18" }),
  redirects: redirectsView({ redirects: [], connections: [], log: [], automatic: false } as unknown as Parameters<typeof redirectsView>[0]),
  "resource-limits": resourceLimitsView({ memory: { error: "Unavailable" }, storage: NO_STORAGE, categories: [], defaultCategoryId: null, sites: [] }),
  smtp: smtpView({ profiles: [], sites: [], skipped: [], defaultProfileId: null } as unknown as Parameters<typeof smtpView>[0]),
  terminal: terminalView([], { granted: false, problem: null }, "admin"),
};

function load(html: string) {
  const { page, document } = newPage();
  page.body.innerHTML = html;
  return { page, document, root: page.body };
}

const dialogsOf = (html: string) => load(html).root.querySelectorAll("dialog");

describe("every popup", () => {
  const all = Object.values(pages).flatMap(dialogsOf);

  test("has its title and, beside it, the plain button that closes it", () => {
    expect(all.length).toBeGreaterThan(20);
    for (const dialog of all) {
      const header = dialog.querySelectorAll(".dialog-header");
      expect(header.map((each) => each.children.filter((child) => child.tag !== "#text").map((child) => child.tag))).toEqual([["h2", "button"]]);
      expect(dialog.getAttribute("aria-labelledby")).toBe(header[0]!.querySelector("h2")!.id);
      const close = header[0]!.querySelector("button")!;
      // Not a submit button, or Enter in a field would press it.
      expect([close.className, close.getAttribute("type"), close.getAttribute("onclick")]).toEqual(["dialog-cancel", "button", "this.closest('dialog').close('cancel')"]);
      expect(["Cancel", "Close"]).toContain(close.textContent);
      // Said once: nothing at the bottom closes it again.
      expect(dialog.querySelectorAll(".dialog-actions button").filter((button) => /^(Cancel|Close|Done)$/.test(button.textContent.trim()))).toEqual([]);
    }
  });

  test("that is a form gives its first field or link the focus, which would go to Cancel", () => {
    // These two know their first field only once they open.
    const forms = all.filter((dialog) => !["redir-found-dialog", "smtp-site-dialog"].includes(dialog.id)).filter((dialog) => dialog.querySelectorAll("form").some((form) => form.hasAttribute("onsubmit")) || dialog.id === "nc-connect-dialog");
    expect(forms.length).toBeGreaterThan(9);
    for (const dialog of forms) {
      const first = dialog.querySelectorAll("a, input, select, textarea").find((el) => el.getAttribute("type") !== "hidden")!;
      expect([dialog.id, first.hasAttribute("autofocus")]).toEqual([dialog.id, true]);
    }
  });

  test("that only asks keeps Cancel focused", () => {
    for (const id of ["clp-confirm", "dns-review-dialog"]) {
      expect(all.find((dialog) => dialog.id === id)!.querySelectorAll("[autofocus]")).toEqual([]);
    }
  });
});

describe("an error in a popup", () => {
  const run = (html: string) => {
    const at = load(html);
    const show = new Function("CLP_ROOT", "document", `${BASE_CLIENT_JS.slice(BASE_CLIENT_JS.indexOf("function showDialogError"), BASE_CLIENT_JS.indexOf("function openDialog"))}\nreturn showDialogError;`)(at.document, at.document) as (dialog: El, message: string, cls?: string) => void;
    return { ...at, show };
  };

  test("stands below the buttons, so the field in use stays where it is, and is said once", () => {
    const { root, show } = run(DNS_DIALOGS);
    const dialog = root.querySelector("#dns-server-dialog")!;
    show(dialog, "no", "x");
    show(dialog, "still no", "x");
    expect(dialog.querySelectorAll("[role]").map((el) => [el.getAttribute("role"), el.textContent])).toEqual([["alert", "still no"]]);
    expect(dialog.querySelector(".dialog-actions")!.children.at(-1)!.className).toBe("alert dialog-error x");
  });

  test("ends a popup without a row of buttons, and skips a row that is hidden", () => {
    const { root, show } = run(DNS_DIALOGS);
    const dialog = root.querySelector("#dns-connection-dialog")!;
    show(dialog, "no");
    expect(dialog.querySelector("form")!.children.at(-1)!.textContent).toBe("no");
  });

  test("moves to the panel in view, after one in the panel that is now hidden", () => {
    const { root, show } = run(DNS_DIALOGS);
    const dialog = root.querySelector("#dns-connection-dialog")!;
    const [cloudflare, powerdns] = ["#dns-provider-cloudflare", "#dns-provider-powerdns"].map((id) => root.querySelector(id)!);
    cloudflare!.hidden = true;
    powerdns!.hidden = false;
    show(dialog, "PowerDNS refused");
    expect(powerdns!.querySelectorAll(".dialog-error").map((box) => box.textContent)).toEqual(["PowerDNS refused"]);
    cloudflare!.hidden = false;
    powerdns!.hidden = true;
    show(dialog, "Cloudflare refused");
    expect(dialog.querySelectorAll(".dialog-error").map((box) => [box.textContent, box.closest("[hidden]")])).toEqual([["Cloudflare refused", null]]);
  });
});

describe("the confirmation", () => {
  const open = (options: object) => {
    const { root, document } = load(pages.shell!);
    const dialog = root.querySelector("#clp-confirm")! as El & { returnValue: string };
    const fire = (el: El, type: string, event: object = {}) => { for (const listener of [...el.listeners[type] ?? []]) listener({ preventDefault() {}, ...event }); };
    for (const el of root.querySelectorAll("*").concat(dialog, ...root.querySelectorAll("button"), ...root.querySelectorAll("input"))) {
      (el as unknown as { removeEventListener: unknown }).removeEventListener = (type: string, listener: (event: unknown) => unknown) => { el.listeners[type] = (el.listeners[type] ?? []).filter((each) => each !== listener); };
    }
    dialog.close = (value?: string) => { dialog.open = false; if (value !== undefined) dialog.returnValue = value; fire(dialog, "close"); };
    // What a browser does to an input's value.
    const typed = root.querySelector("#clp-confirm-typed")!;
    let word = "";
    Object.defineProperty(typed, "value", { get: () => word, set: (value: string) => { word = value; } });
    const confirmAction = new Function("CLP_ROOT", "document", `${BASE_CLIENT_JS.slice(BASE_CLIENT_JS.indexOf("function confirmAction"), BASE_CLIENT_JS.indexOf("let clpDialogDown"))}\nreturn confirmAction;`)(
      { getElementById: (id: string) => Object.assign(document.getElementById(id)!, { querySelector: (selector: string) => root.querySelector(selector) }) }, document) as (options: object) => Promise<boolean>;
    const answer = confirmAction(options);
    const press = (selector: string) => {
      const button = root.querySelector(selector)!;
      if (button.disabled) return;
      const inline = button.getAttribute("onclick");
      if (inline) new Function(inline).call({ closest: () => dialog });
      fire(button, "click");
    };
    return { dialog, answer, press, fire, typed, type: (value: string) => { word = value; fire(typed, "input"); } };
  };

  test("Cancel beside the title declines, and the button below accepts", async () => {
    const no = open({ title: "Remove?", danger: true });
    no.press(".dialog-cancel");
    expect(await no.answer).toBe(false);
    const yes = open({ title: "Remove?", danger: true });
    yes.press("#clp-confirm-accept");
    expect(await yes.answer).toBe(true);
  });

  test("Enter in the typed field accepts only the right word", async () => {
    const ask = open({ title: "Delete?", typed: "shop", danger: true });
    ask.fire(ask.typed, "keydown", { key: "Enter" });
    expect(ask.dialog.open).toBe(true);
    ask.type("shop");
    ask.fire(ask.typed, "keydown", { key: "Enter" });
    expect(await ask.answer).toBe(true);
  });
});

describe("the DNS connection popup", () => {
  const { root, document } = load(DNS_DIALOGS);
  const form = root.querySelector("#dns-connection-form")!;
  const named = (name: string) => {
    const el = form.querySelector(`[name="${name}"]`)!;
    if (!Object.getOwnPropertyDescriptor(el, "value")) Object.defineProperty(el, "value", { value: el.getAttribute("value") ?? "", writable: true });
    return el;
  };
  Object.assign(form, { elements: { namedItem: named }, reset() {} });
  const buttons = () => form.querySelectorAll("[data-connect]").map((button) => [button.closest("#dns-provider-powerdns") ? "powerdns" : "cloudflare", button.type, button.disabled, button.textContent]);
  const client = new Function("CLP_ROOT", "document", "dnsOpenStub",
    `function paintFleetSelection() {}\nfunction paintPicking() {}\nfunction clearDialogError() {}\n${CLOUDFLARE_SCOPE_JS}\n${DNS_CLIENT}\ndnsOpen = dnsOpenStub;\ndnsState = { connections: [{ id: "a", label: "Agency", provider: "powerdns" }], tokens: {}, server: { detected: {} } };\nreturn { dnsEditConnection, dnsSelectProvider };`)(
    document, document, () => {}) as { dnsEditConnection(id: string, provider?: string): void; dnsSelectProvider(provider: string): void };

  test("a review of the picked sites keeps them picked until it is applied, and any other review leaves them alone", async () => {
    const replies: unknown[] = [];
    let stopped = 0;
    const review = { data: { review: {} } };
    const page = new Function("CLP_ROOT", "document", "setPicking", "reply",
      `function paintFleetSelection() {}\nfunction paintPicking() {}\n${CLOUDFLARE_SCOPE_JS}\n${DNS_CLIENT}\ndnsPost = async function () { return reply(); };\nreturn { dnsPickedSent, dnsConfirm };`)(
      document, document, () => { stopped++; }, () => replies.shift()) as { dnsPickedSent(reply: unknown): void; dnsConfirm(): Promise<void> };
    replies.push({ data: {} }, null, review, { data: {} });
    await page.dnsConfirm();
    expect(stopped).toBe(0);
    page.dnsPickedSent(review);
    await page.dnsConfirm();
    await page.dnsConfirm();
    expect(stopped).toBe(0);
    await page.dnsConfirm();
    expect(stopped).toBe(1);
  });

  test("only the shown panel's Connect submits, as Enter presses a form's first submit button", () => {
    client.dnsEditConnection("");
    expect(buttons()).toEqual([["cloudflare", "submit", false, "Connect"], ["powerdns", "button", true, "Connect"]]);
    client.dnsSelectProvider("powerdns");
    expect(buttons()).toEqual([["cloudflare", "button", true, "Connect"], ["powerdns", "submit", false, "Connect"]]);
  });

  test("editing says Save on the button that is shown", () => {
    client.dnsEditConnection("a");
    expect(buttons().find(([, type]) => type === "submit")).toEqual(["powerdns", "submit", false, "Save"]);
  });
});

test("a risky switch's review shows its closing ports under their heading, and no empty lead", async () => {
  const { root, document } = load(`<dialog id="hz-review">${["title", "text", "lists", "warn", "way-back", "typed-field", "typed-word", "accept"].map((id) => `<div id="hz-review-${id}"></div>`).join("")}<input id="hz-review-typed"></dialog>`);
  const typed = root.querySelector("#hz-review-typed")!;
  Object.defineProperty(typed, "value", { value: "", writable: true });
  Object.defineProperty(root.querySelector("#hz-review-warn")!, "childElementCount", { get() { return (this as El).children.length; } });
  const review = new Function("CLP_ROOT", "document", `function paintFleetSelection() {}\nfunction siteRows() { return []; }\n${FIREWALL_CLIENT}\nreturn showReview;`)(document, { ...document, readyState: "loading" }) as (review: object) => Promise<boolean>;
  void review({ title: "T", text: "", listLabel: "", details: [], warnings: ["No effect yet: x.", "These ports close too"], closes: ["SSH and SFTP on port 22"], wayBack: "", typed: "", confirmLabel: "Turn on", danger: true });
  expect(root.querySelector("#hz-review-warn")!.children.map((el) => [el.tag, el.textContent])).toEqual([
    ["p", "No effect yet: x."], ["strong", "These ports close too"], ["ul", "SSH and SFTP on port 22"],
  ]);
  expect(root.querySelector("#hz-review-text")!.textContent).toBe("");
});
