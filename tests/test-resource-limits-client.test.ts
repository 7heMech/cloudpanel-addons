import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SETTING_LINES_JS } from "../lib/app-ui";

function resourceMemoryClient() {
  // As the page has it: working() is shared, in SETTING_LINES_JS.
  const source = SETTING_LINES_JS + ["memory.client.js", "storage.client.js", "views.client.js"].map((name) => readFileSync(join(import.meta.dir, "../addons/resource-limits/app", name), "utf8")).join("\n");
  const events: string[] = [];
  const replies: { path: string; body: string; answer: (body: unknown) => void }[] = [];
  const lines: { textContent: string; removed: boolean }[] = [];
  const row = { append: (line: { textContent: string }) => events.push(`working: ${line.textContent}`) };
  const control = (label: string) => ({
    dataset: {} as Record<string, string>, type: "checkbox", checked: true, id: "",
    getAttribute: () => label, closest: (selector: string) => (selector === ".setting" ? row : null),
  });
  const document = {
    createElement: () => {
      const line = { textContent: "", removed: false, className: "", innerHTML: "", setAttribute() {},
        append(text: string) { line.textContent += text; }, remove() { line.removed = true; } };
      lines.push(line);
      return line;
    },
  };
  const client = new Function("call", "busy", "notify", "clearNotice", "repaintView", "CLP_ROOT", "clpFlashTimer", "document",
    `function paintFleetSelection() {}\nfunction followJobProgress() {}\n${source}\nreturn { setMemory };`)(
    (path: string, options: { body: string }) => new Promise((answer) => {
      events.push(`POST ${path} ${options.body}`);
      replies.push({ path, body: options.body, answer });
    }),
    (on: boolean) => events.push(on ? "busy" : "idle"),
    (message: string, kind: string) => events.push(`${kind}: ${message}`),
    () => {},
    (_holder: unknown, html: string) => events.push(`repaint: ${html}`),
    { getElementById: () => ({}), querySelector: () => null, querySelectorAll: () => [] },
    0,
    document,
  ) as Record<"setMemory", (control: unknown) => Promise<void>>;
  return { client, control, events, replies, lines };
}

test("MySQL sizing keeps progress visible until the reply and explains that a restart is still needed", async () => {
  for (const checked of [true, false]) {
    const { client, control, events, replies, lines } = resourceMemoryClient();
    const input = { ...control("Size MySQL to this server"), dataset: { setting: "memory-mysql" }, checked };
    const pending = client.setMemory(input);
    await Bun.sleep(0);
    expect(replies.map(({ path, body }) => ({ path, body }))).toEqual([
      { path: "/api/memory", body: JSON.stringify({ mysql: checked }) },
    ]);
    expect(events).toContain(checked ? "working: Saving and checking MySQL sizes…" : "working: Restoring CloudPanel’s MySQL sizes…");
    expect(events).not.toContain("idle");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.removed).toBe(false);
    replies[0]!.answer({ ok: true, html: "<p>Pending restart</p>" });
    await pending;
    expect(lines[0]!.removed).toBe(true);
    expect(events.slice(-3)).toEqual([
      "repaint: <p>Pending restart</p>", "idle",
      checked ? "ok: Saved. MySQL uses these sizes at its next restart." : "ok: Saved. CloudPanel’s MySQL sizes return at its next restart.",
    ]);
  }
});

test("bulk assign counts a site that drifted from the chosen category as one that changes", async () => {
  const source = readFileSync(join(import.meta.dir, "../addons/resource-limits/app/views.client.js"), "utf8");
  const run = async (rows: Record<string, string>[], outcome = "ok") => {
    const notes: string[] = [], details: string[][] = [], sent: string[][] = [], picking: boolean[] = [];
    const picker = { value: "lite", selectedIndex: 0, options: [{ textContent: "Lite" }] };
    const stubs = `send = async (_path, body) => { sent.push(body.domains); return ${JSON.stringify(outcome)}; };`;
    await new Function("setPicking", "selectedRows", "sent", "notify", "confirmAction", "plural", "CLP_ROOT", "document",
      `function followStorage() {}\n${source}\n${stubs}\nreturn assignSelected();`)(
      (on: boolean) => picking.push(on), () => rows.map((dataset) => ({ dataset })), sent,
      (message: string) => notes.push(message),
      async (options: { details: string[] }) => { details.push(options.details); return true; },
      (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`,
      { getElementById: () => picker, querySelector: () => null, querySelectorAll: () => [] },
      { addEventListener() {} },
    );
    return { notes, details, sent, picking };
  };
  const drifted = { domain: "a.example.com", categoryId: "lite", drifted: "true" };
  const there = { domain: "b.example.com", categoryId: "lite", drifted: "false" };
  expect((await run([there])).notes).toEqual(["Those sites are already there; nothing to change."]);
  const one = await run([drifted]);
  expect(one.notes).toEqual([]);
  expect(one.sent).toEqual([["a.example.com"]]);
  // The sites stay picked while one of them could not be written.
  expect([one.picking, (await run([drifted], "warn")).picking]).toEqual([[false], []]);
  expect((await run([drifted, there])).details[0]![0]).toBe("1 of the 2 selected sites change; the rest are already there.");
});

test("a change that fills a site at once is sent again with its name once somebody agreed, and undone in the control when not", async () => {
  const source = ["storage.client.js", "views.client.js"].map((name) => readFileSync(join(import.meta.dir, "../addons/resource-limits/app", name), "utf8")).join("\n");
  const over = [{ domain: "shop.example.com", text: "6.2 of 5 GB" }];
  const run = async (agreed: boolean) => {
    const sent: unknown[] = [], said: string[] = [], asked: { title: string; details: string[] }[] = [];
    const control = { type: "checkbox", checked: true, dataset: {} };
    const done = await new Function("call", "confirmAction", "notify", "CLP_ROOT", "document",
      `function paintFleetSelection() {}\nfunction followJobProgress() {}\nfunction clearNotice() {}\nfunction hold() {}\nfunction working() { return function () {}; }
      function repaintView() {}\nfunction plural(count, noun) { return count + ' ' + noun + 's'; }\n${source.replace(/^followStorage\(\);$/m, "")}\nreturn send;`)(
      async (_path: string, { body }: { body: string }) => {
        const request = JSON.parse(body);
        sent.push(request);
        if (!request.over) throw Object.assign(new Error("over their storage at once"), { data: { over } });
        return { data: {} };
      },
      async (options: { title: string; details: string[] }) => { asked.push(options); return agreed; },
      (message: string) => said.push(message),
      { getElementById: () => ({}), querySelector: () => null, querySelectorAll: () => [] },
      { addEventListener() {} },
    )("/api/assign", { domains: ["shop.example.com"] }, "Moved.", control, "");
    return { done, sent, said, asked, checked: control.checked };
  };
  const yes = await run(true);
  expect(yes).toMatchObject({ done: "ok", said: ["Moved."], sent: [{ domains: ["shop.example.com"] }, { domains: ["shop.example.com"], over: ["shop.example.com"] }] });
  expect(yes.asked).toMatchObject([{ title: "shop.example.com would be full at once", details: ["shop.example.com: 6.2 of 5 GB"] }]);
  expect(await run(false)).toMatchObject({ done: false, said: [], checked: false, sent: [{ domains: ["shop.example.com"] }] });
});
