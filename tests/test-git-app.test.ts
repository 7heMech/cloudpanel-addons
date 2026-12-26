import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { ADMIN_AUTH, appRequest as request } from "./app-request";
import { handle as gitHandle } from "../addons/git/app/index";
import { gitService, type GitSiteStatus } from "../addons/git/app/service";
import { siteView, fleetView } from "../addons/git/app/views";

afterEach(() => mock.restore());

const site: GitSiteStatus = {
  domain: "www.example.com", siteUser: "example", siteType: "php", path: "/home/example/htdocs/www.example.com",
  configured: true, publicKey: "ssh-ed25519 preview", commit: null, lastJob: null,
  config: {
    domain: "www.example.com", remote: "git@example.test:example/site.git", branch: "main", directory: "",
    postDeploy: "", updatedAt: "", webhook: null,
  },
};

function gitReader(shown = site) {
  return spyOn(gitService, "site").mockResolvedValue({
    site: shown, context: { domain: site.domain, user: site.siteUser, type: site.siteType, varnishCache: false },
  });
}

describe("Git view replies", () => {
  const cases = [
    ["config", "PUT", { remote: site.config!.remote, branch: "main" }, "configure"],
    ["config", "DELETE", undefined, "forget"],
    ["key", "POST", { replace: false }, "generateKey"],
    ["key", "POST", { replace: true }, "generateKey"],
    ["webhook", "POST", {}, "setWebhook"],
    ["webhook", "POST", { replace: true }, "setWebhook"],
    ["webhook", "DELETE", undefined, "setWebhook"],
  ] as const;

  for (const [action, method, body, service] of cases) {
    test(`${method} ${action} ${JSON.stringify(body)} returns the first-load renderer and keeps its data`, async () => {
      const read = gitReader();
      const change = spyOn(gitService, service).mockResolvedValue({ ok: true, data: {} } as never);
      const path = `/api/sites/${site.domain}/${action}`;
      const response = await gitHandle(request(path, method, body), path, undefined, undefined, ADMIN_AUTH);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, data: {}, html: siteView(site, "") });
      expect(read).toHaveBeenCalledTimes(1);
      expect(change).toHaveBeenCalledTimes(1);
    });
  }

  test("view API renders both the fleet and the embedded site without redirecting", async () => {
    gitReader();
    spyOn(gitService, "listSites").mockResolvedValue([site]);
    for (const [query, html] of [["", fleetView([site])], [`?domain=${site.domain}`, siteView(site, "")]]) {
      const response = await gitHandle(request("/api/view" + query), "/api/view", undefined, undefined, ADMIN_AUTH);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, html });
    }
    expect((await gitHandle(request("/api/view?domain=bad"), "/api/view", undefined, undefined, ADMIN_AUTH)).status).toBe(400);
  });

  test("a page showing its webhook URL tells Nginx and Cloudflare not to compress it; one without it does not", async () => {
    const hooked = { ...site, config: { ...site.config!, webhook: { token: "a".repeat(43), lastDeliveryAt: "", lastDelivery: "", lastDeliveryJob: "" } } } as GitSiteStatus;
    const ask = async (path: string) => {
      const response = await gitHandle(request(`${path}?domain=${site.domain}&embed=0`), path, undefined, undefined, ADMIN_AUTH);
      const shows = (await response.text()).includes("/git/hook/");
      return [shows, response.headers.get("Content-Encoding"), response.headers.get("Cache-Control")];
    };
    for (const path of ["/", "/fragment", "/api/view"]) {
      gitReader();
      expect(await ask(path), path).toEqual([false, null, "no-store"]);
      gitReader(hooked);
      expect(await ask(path), path).toEqual([true, "identity", "no-store, no-transform"]);
    }
  });

  test("a change that landed still succeeds when its view cannot be read", async () => {
    spyOn(gitService, "site").mockRejectedValue(new Error("panel info unavailable"));
    spyOn(gitService, "forget").mockResolvedValue({ ok: true, data: {} } as never);
    const path = `/api/sites/${site.domain}/config`;
    const response = await gitHandle(request(path, "DELETE"), path, undefined, undefined, ADMIN_AUTH);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: {} });
  });

  test("the site page names its site for the repaint, and the fleet page names none", () => {
    expect(siteView(site, "")).toContain(`data-git-domain="${site.domain}"`);
    expect(fleetView([site])).not.toContain("data-git-domain");
  });

  test("rejected and unguarded changes have no view and do not read status", async () => {
    const read = gitReader();
    const change = spyOn(gitService, "forget").mockResolvedValue({ ok: false, error: "refused" });
    const path = `/api/sites/${site.domain}/config`;
    const rejected = await gitHandle(request(path, "DELETE"), path, undefined, undefined, ADMIN_AUTH);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ ok: false, error: "refused" });
    const denied = await gitHandle(request(path, "DELETE", undefined, false), path, undefined, undefined, ADMIN_AUTH);
    expect(denied.status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(change).toHaveBeenCalledTimes(1);
  });
});

describe("Git pages", () => {
  const job = {
    id: "20260917T110500Z-ab12cd", kind: "deploy", domain: site.domain, startedBy: "push", state: "failed",
    step: "", error: "the post-deploy command failed", createdAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    startedAt: "", finishedAt: "", result: null,
  };

  test("one status card holds the checkout, the last deployment and Deploy now", () => {
    const html = siteView({ ...site, lastJob: job }, "log");
    const card = html.slice(html.indexOf('id="git-job-card"'), html.indexOf("git-settings"));
    expect(card).toContain('<span class="badge state-failed" id="job-state" data-running="Deploying" data-done="Deployed">Failed</span>');
    expect(card).toMatch(/4 minutes ago<\/time> · push/);
    expect(card).toContain('id="git-deploy"');
    expect(card).toContain('<pre id="job-log" data-empty="(no output yet)">log</pre>');
    expect(html).not.toContain("Deployment mode");
    expect(html).not.toContain("Latest deployment");
  });

  test("a site never deployed says what is left to do; one whose job record has expired is not called undeployed", () => {
    expect(siteView(site, "")).toContain("Add the deploy key below to your repository, then select Deploy now.");
    const keyless = siteView({ ...site, publicKey: "" }, "");
    expect(keyless).toContain("Generate the deploy key below, add it to your repository, then select Deploy now.");
    // Generating the key is the step to take, so Deploy now is not the solid button.
    expect(keyless).toContain('<button class="btn" id="git-deploy"');
    expect(siteView(site, "")).toContain('<button class="btn btn-primary" id="git-deploy"');
    expect(siteView(site, "")).toContain('id="git-deploy"');
    for (const state of ["queued", "running"]) {
      const first = siteView({ ...site, lastJob: { ...job, state } }, "");
      expect(first).toContain("First deployment in progress");
      expect(first).not.toContain("Not deployed yet");
      expect(first).not.toContain("then select Deploy now");
    }
    expect(siteView({ ...site, lastJob: job }, "")).toContain("Not deployed yet");
    expect(siteView({ ...site, lastJob: { ...job, createdAt: "" } }, "")).not.toContain("at an unknown time");
    const expired = siteView({ ...site, commit: { hash: "a", shortHash: "a", author: "Ada", committedAt: "", subject: "x" } }, "");
    expect(expired).toContain("No deployment in the last 14 days");
    expect(expired).not.toContain("Not deployed yet");
    expect(expired).toContain("a</span> by Ada, committed at an unknown time");
  });

  test("settings are one card of rows, the missing key first and open, the push switch on its row", () => {
    const missing = siteView({ ...site, publicKey: "" }, "");
    const settings = missing.slice(missing.indexOf("git-settings"));
    expect(settings.indexOf('id="git-deploy-key" open')).toBeGreaterThan(-1);
    expect(settings.indexOf('id="git-deploy-key"')).toBeLessThan(settings.indexOf('id="git-repository-settings"'));
    expect(settings).toContain('<div class="git-push-row">');
    expect(missing).not.toContain("git-dashboard");
    expect(missing).not.toContain("git-disclosure");

    const keyed = siteView({ ...site, commit: { hash: "a", shortHash: "a", author: "", committedAt: "", subject: "x" } }, "");
    expect(keyed.indexOf('id="git-repository-settings"')).toBeLessThan(keyed.indexOf('id="git-deploy-key"'));
    expect(keyed).not.toContain('id="git-deploy-key" open');

    const hooked = siteView({ ...site, config: { ...site.config!, webhook: { token: "A".repeat(43), lastDeliveryAt: "", lastDelivery: "", lastDeliveryJob: "" } } }, "");
    expect(hooked).toMatch(/<details class="disclosure git-push" id="git-webhook-setup">\s*<summary>.*Push to deploy.*id="git-webhook-toggle" type="checkbox" checked/s);
  });

  test("every repository field shows at once, and Stop deploying sits beside Save changes", () => {
    const html = siteView(site, "");
    expect(html).not.toContain("git-advanced");
    for (const id of ["git-remote", "git-branch", "git-post-deploy", "git-directory"]) expect(html).toContain(`id="${id}"`);
    expect(html).toMatch(/<div class="form-actions">\s*<button class="btn btn-danger"[^>]*>Stop deploying<\/button>\s*<button class="btn btn-primary" type="submit">Save changes/);
  });

  test("a fleet row says what is wrong with its site, and a long fleet names those sites above the table too", () => {
    const sites = [
      { ...site, lastJob: job },
      { ...site, domain: "key.example.com", keyMissing: true },
      { ...site, domain: "push.example.com", config: { ...site.config!, webhook: { token: "", lastDeliveryAt: "x", lastDelivery: "ignored: a deployment of push.example.com is already running", lastDeliveryJob: "" } } },
      { ...site, domain: "branch.example.com", config: { ...site.config!, webhook: { token: "", lastDeliveryAt: "x", lastDelivery: "ignored: the push was for refs/heads/dev, not main", lastDeliveryJob: "" } } },
    ];
    const html = fleetView(sites);
    const row = (domain: string) => html.slice(html.indexOf(`data-domain="${domain}"`)).split("</tr>")[0]!;
    expect(row("www.example.com")).toContain(">Failed</span>");
    expect(row("key.example.com")).toContain(">Deploy key missing</span>");
    expect(row("push.example.com")).toContain(">Last push not deployed</span>");
    expect(row("branch.example.com")).not.toContain("tone-warn");
    expect(row("branch.example.com")).toContain('<span class="badge">Not deployed</span>');

    const named = "Needs attention: www.example.com (the last deployment failed), key.example.com (its deploy key is missing), push.example.com (the last push was not deployed).";
    const healthy = ["a", "b", "c", "d", "e", "f"].map((name) => ({ ...site, domain: `${name}.example.com` }));
    expect(html).not.toContain(named);
    expect(fleetView([...sites, ...healthy])).toContain(named);
    expect(fleetView(healthy)).not.toContain('class="notice"');
    expect(html).not.toContain("git-metric");
    // The shared selection drives the bulk button.
    expect(html).toContain('data-needs-selection disabled onclick="deployGitSelected()"');
    expect(html).toContain('onclick="toggleSiteSelection(event, this)"');
  });

  test("a fleet row carries its branch for the phone's card, and marks a checkout that says no more than Not deployed", () => {
    const html = fleetView([site]);
    expect(html).toContain('<td class="type-cell">PHP</td>');
    expect(html).toContain('example/site<span class="git-card-branch">, <span class="visually-hidden">branch </span>main</span>');
    expect(html).toContain('class="commit-cell git-no-checkout"');
    expect(fleetView([{ ...site, commit: { hash: "a", shortHash: "a", author: "", committedAt: "", subject: "x" } }])).not.toContain("git-no-checkout");
  });

  test("a site whose job record has expired is not called undeployed, and one without readable settings says why", () => {
    const commit = { hash: "a", shortHash: "a", author: "", committedAt: "", subject: "x" };
    const expired = fleetView([{ ...site, commit }]);
    expect(expired).toContain("None in the last 14 days");
    expect(expired).not.toContain("Not deployed");
    const unreadable = fleetView([{ ...site, configured: false, config: null }]);
    expect(unreadable).toContain("Its settings cannot be read");
    expect(unreadable).toContain('data-sort-branch=""');
    expect(fleetView([{ ...site, siteType: "", configured: false, config: null }])).toContain("No longer in CloudPanel");
  });
});
