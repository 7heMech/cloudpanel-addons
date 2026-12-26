import { expect, test } from "bun:test";
import { commandHtml, commandsHtml, copyBlock, copyChip, jobLogBlock, taskNotice } from "../lib/notices";

test("commands named in plain text become ones to copy, and the rest is escaped", () => {
  const html = commandsHtml("<b> changed; run clp-addons repair --rebaseline, then dpkg -l cloudpanel. The clp-addons lines stay.");
  expect(html).toContain("&lt;b&gt; changed; run ");
  expect(html).toContain("<code>clp-addons repair --rebaseline</code>");
  expect(html).toContain("<code>dpkg -l cloudpanel</code>");
  expect(html.match(/copy-chip/g)).toHaveLength(2);
  expect(commandsHtml("run clp-addons step-up trust <user>.")).toContain("<code>clp-addons step-up trust &lt;user&gt;</code>");
  expect(commandHtml("ssh root@<server>")).toContain("<code>ssh root@&lt;server&gt;</code>");
});

test("only a whole command is offered to copy, never what a quoted message adds to it", () => {
  const chips = (text: string) => [...commandsHtml(text).matchAll(/<code>(.*?)<\/code>/g)].map((match) => match[1]);
  expect(commandsHtml('Run "clp-addons step-up trust alice" as root.')).toEndWith("</button>&quot; as root.");
  expect(chips('Run "clp-addons step-up trust alice" as root.')).toEqual(["clp-addons step-up trust alice"]);
  expect(chips("check it with clp-addons step-up and make it count with clp-addons step-up trust a.b@c.d.")).toEqual(["clp-addons step-up", "clp-addons step-up trust a.b@c.d"]);
  for (const text of ["clp-addons step-up trust $(id)", "clp-addons step-up trust a|sh", "apt upgradeable", "clp-addons repair --anchors-only", "clp-addons repair;id", "dpkg -l x`id`"]) {
    expect(chips(text), text).toEqual([]);
  }
});

test("a notice says what is wrong, what to do, then gives the command, escaped", () => {
  const html = taskNotice({ title: "Wrong", items: ["a", "b"], text: "Do this:", command: "echo '<x>'" });
  const at = ["<strong>Wrong</strong>", "<li>a</li><li>b</li>", "<p>Do this:</p>", "<pre>echo"].map((part) => html.indexOf(part));
  expect(at).toEqual([...at].sort((x, y) => x - y));
  expect(at).not.toContain(-1);
  expect(html).toContain("&lt;x&gt;");
  expect(taskNotice({ title: "Only this" })).not.toContain("<p>");
});

test("a block and a chip say what they copy, and an empty log is left truly empty", () => {
  const block = copyBlock("https://<x>", "Webhook URL", { id: "url", attributes: 'data-path="/a"' });
  expect(block).toContain('<pre id="url" data-path="/a">https://&lt;x&gt;</pre><button');
  expect(block).toContain("copyText(this.previousElementSibling, 'Webhook URL')");
  expect(block).toContain('title="Copy webhook URL"');
  expect(copyBlock("key", "Deploy key", { disabled: true })).not.toContain("onclick");
  expect(copyChip("/a/b", "Path")).toContain('aria-label="Copy path /a/b"');
  expect(jobLogBlock("")).toContain('<pre id="job-log" data-empty="(no output yet)"></pre>');
});
