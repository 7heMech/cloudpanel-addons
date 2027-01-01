import { expect, test } from "bun:test";
import FOLLOW from "../addons/dns/inject/follow-domain.client.js" with { type: "text" };

/** Saves `name` on CloudPanel's page at panel.example.com; `loads` says each time whether the new domain opens. */
async function save(name: string, reply: () => Promise<unknown>, loads: () => boolean, hangs = false) {
  const seen = { url: "", said: [] as string[], sent: 0, native: true };
  const status = {
    className: "", text: "", setAttribute() {}, appendChild(node: { textContent: string }) { this.text += node.textContent; },
    set textContent(value: string) { this.text = value; }, get textContent() { return this.text; },
  };
  const button = { disabled: false };
  let submit = (_event: unknown) => {};
  const form = {
    action: "/admin/settings", querySelector: () => ({ value: name }), querySelectorAll: () => [button],
    addEventListener: (_type: string, run: (event: unknown) => void) => { submit = run; },
  };
  const element = () => ({ href: "", textContent: "" });
  const document = {
    querySelector: () => ({ closest: () => form, parentNode: { insertBefore() {} } }), createTextNode: (textContent: string) => ({ textContent }),
    createElement: (tag: string) => tag === "div" ? status : element(),
  };
  class Image { onload = () => {}; onerror = () => {}; set src(_url: string) { seen.said.push(status.text); if (loads()) this.onload(); else this.onerror(); } }
  class DOMParser { parseFromString(html: string) { return { querySelectorAll: () => html ? [{ textContent: ` ${html} ` }] : [] }; } }
  const location = { hostname: "panel.example.com", assign: (url: string) => { seen.url = url; } };
  const later = (run: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => { if (ms < 10_000 || (hangs && ms > 10_000)) queueMicrotask(() => run(...args)); };
  const fetch = (_url: string, init: { redirect: string }) => { seen.sent++; expect([init.redirect, button.disabled]).toEqual(["manual", true]); return reply(); };
  new Function("document", "location", "Image", "DOMParser", "FormData", "fetch", "setTimeout", FOLLOW)(document, location, Image, DOMParser, class {}, fetch, later);
  submit({ preventDefault: () => { seen.native = false; } });
  for (let turn = 0; turn < 1000; turn++) await Promise.resolve();
  return { ...seen, shown: status.text, look: status.className, busy: button.disabled };
}

const saved = async () => ({ type: "opaqueredirect" });
const answers = (html: string) => async () => ({ type: "basic", text: async () => html });

test("a saved custom domain is opened once it answers, not before", async () => {
  let tries = 0;
  const moved = await save(" New.example.com ", saved, () => ++tries === 3);
  expect([moved.url, moved.sent, tries]).toEqual(["https://new.example.com/admin/settings", 1, 3]);
  expect(moved.said[0]).toBe("Waiting for new.example.com to open.");
});

test("an answer that got lost is followed too, and a domain that never opens leaves the page where it is", async () => {
  expect((await save("new.example.com", () => Promise.reject(new Error("gone")), () => true)).url).toBe("https://new.example.com/admin/settings");
  expect((await save("new.example.com", answers(""), () => true)).url).toBe("https://new.example.com/admin/settings");
  expect((await save("new.example.com", () => new Promise(() => {}), () => true, true)).url).toBe("https://new.example.com/admin/settings");
  const closed = await save("new.example.com", saved, () => false);
  expect([closed.url, closed.shown, closed.busy]).toEqual(["", "new.example.com does not open from here yet.", false]);
});

test("what CloudPanel could not save is said on the page, which stays", async () => {
  const failed = await save("new.example.com", answers("new.example.com: no valid A record"), () => true);
  expect([failed.url, failed.shown, failed.look, failed.busy]).toEqual(["", "new.example.com: no valid A record", "alert alert-danger clp-dns-cd-feedback", false]);
});

test("the address the page is at, no domain and a malformed one are left to CloudPanel", async () => {
  for (const name of ["panel.example.com", "", "localhost", "a.example.com/x", "user@a.example.com"]) {
    const { native, sent, url } = await save(name, saved, () => true);
    expect([name, native, sent, url]).toEqual([name, true, 0, ""]);
  }
});
