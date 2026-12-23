import { expect, test } from "bun:test";
import { commandHtml, commandsHtml, taskNotice } from "../lib/notices";

test("commands named in plain text become ones to copy, and the rest is escaped", () => {
  const html = commandsHtml("<b> changed; run clp-addons repair --rebaseline, then dpkg -l cloudpanel. The clp-addons lines stay.");
  expect(html).toContain("&lt;b&gt; changed; run ");
  expect(html).toContain("<code>clp-addons repair --rebaseline</code>");
  expect(html).toContain("<code>dpkg -l cloudpanel</code>");
  expect(html.match(/copy-chip/g)).toHaveLength(2);
  expect(commandsHtml("run clp-addons step-up trust <user>.")).toContain("<code>clp-addons step-up trust &lt;user&gt;</code>");
  expect(commandHtml("ssh root@<server>")).toContain("<code>ssh root@&lt;server&gt;</code>");
});

test("a notice says what is wrong, what to do, then gives the command, escaped", () => {
  const html = taskNotice({ title: "Wrong", items: ["a", "b"], text: "Do this:", command: "echo '<x>'" });
  const at = ["<strong>Wrong</strong>", "<li>a</li><li>b</li>", "<p>Do this:</p>", "<pre>echo"].map((part) => html.indexOf(part));
  expect(at).toEqual([...at].sort((x, y) => x - y));
  expect(at).not.toContain(-1);
  expect(html).toContain("&lt;x&gt;");
  expect(taskNotice({ title: "Only this" })).not.toContain("<p>");
});
