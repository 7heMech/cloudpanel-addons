import { expect, test } from "bun:test";
import HELPER from "../addons/dns/inject/custom-domain.client.js" with { type: "text" };

const NAME = "panel.example.com";

/** As much of an element as the helper uses. */
class El {
  children: El[] = []; parentNode: El | null = null; form: El | null = null;
  className = ""; value = ""; hidden = false; disabled = false; checked = false; open = false;
  private text = "";
  private readonly listeners: Record<string, ((event: unknown) => void)[]> = {};
  private readonly attributes: Record<string, string> = {};
  constructor(readonly tag: string) {}
  get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(""); }
  set textContent(value: string) { this.text = value; this.children = []; }
  get classList() { return { contains: (name: string) => this.className.split(" ").includes(name) }; }
  appendChild(child: El): El { this.children.push(child); child.parentNode = this; return child; }
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
  addEventListener(type: string, run: (event: unknown) => void): void { (this.listeners[type] ??= []).push(run); }
  fire(type: string, event: object = {}): void { for (const run of this.listeners[type] ?? []) run({ target: this, preventDefault() {}, stopImmediatePropagation() {}, ...event }); }
  querySelector(_selector: string): El | null { return null; }
  querySelectorAll(_selector: string): El[] { return []; }
  closest(_selector: string): El | null { return null; }
  scrollIntoView(): void {}
  focus(): void {}
  showModal(): void { this.open = true; }
  close(): void { this.open = false; this.fire("close"); }
}

const turns = async () => { for (let turn = 0; turn < 50; turn++) await Promise.resolve(); };

/** Saves CloudPanel's form and confirms the review, which DNS answers with `waitMs`. */
async function confirmWith(waitMs?: number) {
  const [root, box, form, group, input, save] = ["div", "div", "form", "div", "input", "button"].map((tag) => new El(tag)) as [El, El, El, El, El, El];
  group.className = "input-group";
  input.value = NAME;
  box.setAttribute("data-url", "/addons/dns");
  root.appendChild(box);
  save.form = form;
  box.closest = () => form;
  group.querySelector = () => input;
  form.querySelector = () => save;
  const seen = { saved: 0, timers: [] as { run: () => void; ms: number }[] };
  const page = new El("document");
  const made: El[] = [];
  const document = Object.assign(page, {
    cookie: "clp_addons_csrf=token", body: new El("body"), createTextNode: (text: string) => Object.assign(new El("text"), { textContent: text }),
    createElement: (tag: string) => { const element = new El(tag); made.push(element); return element; },
  });
  page.querySelector = () => box;
  const submit = () => page.fire("submit", { target: form, submitter: save, preventDefault: () => { seen.saved--; } });
  // The browser submits what nothing prevented.
  Object.assign(form, { requestSubmit: () => { seen.saved++; submit(); } });
  Object.assign(box, { previousElementSibling: group });
  const answers: Record<string, unknown> = {
    "/addons/dns/api/panel-host-helper": { connected: true, hasCloudflare: true, zones: ["example.com"] },
    "/addons/dns/api/panel-host": { review: { token: "t", sites: [] } },
    "/addons/dns/api/confirm": { waitMs, panelHost: { plan: { zone: { status: "active" }, problems: [], changes: [] } } },
  };
  const fetch = async (url: string) => ({ ok: true, json: async () => ({ ok: true, data: answers[url] ?? {} }) });
  new Function("document", "fetch", "setTimeout", HELPER)(document, fetch, (run: () => void, ms: number) => seen.timers.push({ run, ms }));
  await turns();
  seen.saved++;
  submit();
  await turns();
  const dialog = made.find(({ tag }) => tag === "dialog")!;
  const button = made.find(({ className }) => className.startsWith("btn "))!;
  const feedback = made.find(({ className }) => className === "clp-dns-cd-feedback")!;
  expect([dialog.open, seen.saved]).toEqual([true, 0]);
  button.fire("click");
  await turns();
  return { seen, dialog, button, feedback };
}

test("CloudPanel's form is sent only after the wait DNS asks for, and at once without one", async () => {
  const { seen, dialog, button } = await confirmWith(10_000);
  expect(seen.timers.map(({ ms }) => ms)).toEqual([10_000]);
  expect([seen.saved, dialog.open, button.textContent]).toEqual([0, true, "Waiting for Cloudflare"]);
  seen.timers[0]!.run();
  expect([seen.saved, dialog.open]).toEqual([1, false]);

  const now = await confirmWith();
  expect(now.seen.timers.map(({ ms }) => ms)).toEqual([0]);
  expect(now.button.textContent).not.toContain("Waiting");
  now.seen.timers[0]!.run();
  expect(now.seen.saved).toBe(1);
});

test("a confirmation dismissed during the wait saves nothing", async () => {
  const { seen, dialog, feedback } = await confirmWith(10_000);
  dialog.close();
  seen.timers[0]!.run();
  expect(seen.saved).toBe(0);
  expect(feedback.textContent).toBe("DNS confirmation was dismissed. Review and save again.");
});
