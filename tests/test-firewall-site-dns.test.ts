// Setup's two Cloudflare steps: which sites go through it, and which of those still answer visitors who go around it.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflareOnlyCheck, sitesProxiedCheck, type SiteDnsOptions } from "../addons/firewall/site-dns";

const CLOUDFLARE = ["104.16.1.1"];
const DIRECT = ["203.0.113.10"];
let dir: string;
let now: number;
let asked: string[];
let dns: Record<string, string[] | Error>;
let options: SiteDnsOptions;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clp-site-dns-"));
  now = 1_000_000_000;
  asked = [];
  dns = {};
  mkdirSync(join(dir, "nginx"));
  mkdirSync(join(dir, "state"), { mode: 0o700 });
  writeFileSync(join(dir, "ranges"), "allow 104.16.0.0/13;\nallow 2606:4700::/32;\n", { mode: 0o644 });
  const db = new Database(join(dir, "db.sq3"));
  db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, allow_traffic_from_cloudflare_only INTEGER DEFAULT 0)");
  db.close();
  options = {
    paths: {
      ranges: join(dir, "ranges"), panelDb: join(dir, "db.sq3"), nginxSitesDir: join(dir, "nginx"), stateFile: join(dir, "state/site-dns.json"),
      customDomain: join(dir, "none"), customDomainVhost: join(dir, "none"), rootUid: process.getuid!(), panelUid: process.getuid!(),
    },
    now: () => now, withPanel: () => false, standIns: new Set(),
    resolve: async (host) => {
      asked.push(host);
      const answer = dns[host] ?? [];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function site(domain: string, aliases: string[] = [], only = false, vhost = `server {\n  server_name ${[domain, ...aliases].join(" ")};\n}\n`): void {
  const db = new Database(join(dir, "db.sq3"));
  db.run("INSERT INTO site (domain_name, allow_traffic_from_cloudflare_only) VALUES (?, ?)", [domain, only ? 1 : 0]);
  db.close();
  writeFileSync(join(dir, `nginx/${domain}.conf`), vhost, { mode: 0o644 });
}

describe("whether the sites go through Cloudflare", () => {
  test("names the hostnames that do not, and is done once every one with a record does", async () => {
    expect(await sitesProxiedCheck(options)).toEqual({ state: "na", reason: "No sites yet" });
    site("a.test", ["www.a.test", "www1.a.test"]);
    expect(await sitesProxiedCheck(options)).toEqual({ state: "todo", reason: "No site has a DNS record yet" });
    now += 20_000;
    dns = { "a.test": CLOUDFLARE, "www.a.test": DIRECT };
    expect(await sitesProxiedCheck({ ...options, fresh: true })).toEqual({ state: "todo", reason: "www.a.test does not go through Cloudflare" });
    now += 20_000;
    delete dns["www.a.test"];
    // The www1 name CloudPanel adds by itself is not counted.
    expect(await sitesProxiedCheck({ ...options, fresh: true })).toEqual({ state: "done", reason: "Every site with a DNS record goes through Cloudflare; 1 hostname has none" });
  });

  test("keeps the answers, and asks again sooner while Setup is open for what is not proxied", async () => {
    site("a.test");
    site("b.test");
    dns = { "a.test": CLOUDFLARE, "b.test": DIRECT };
    await sitesProxiedCheck(options);
    now += 60_000;
    asked = [];
    await sitesProxiedCheck(options);
    expect(asked).toEqual([]);
    await sitesProxiedCheck({ ...options, fresh: true });
    expect(asked).toEqual(["b.test"]);
    now += 10 * 60_000;
    asked = [];
    await sitesProxiedCheck(options);
    expect(asked.sort()).toEqual(["a.test", "b.test"]);
  });

  test("a lookup that fails is not taken for a site outside Cloudflare, and does not undo an earlier answer", async () => {
    site("a.test");
    dns = { "a.test": new Error("SERVFAIL") };
    expect(await sitesProxiedCheck(options)).toEqual({ state: "todo", reason: "The DNS of a.test could not be checked yet" });
    now += 10 * 60_000;
    dns = { "a.test": CLOUDFLARE };
    expect((await sitesProxiedCheck(options)).state).toBe("done");
    now += 10 * 60_000;
    dns = { "a.test": new Error("SERVFAIL") };
    expect((await sitesProxiedCheck(options)).state).toBe("done");
  });

  test("stops waiting after its budget and goes on with the rest at the next check", async () => {
    for (let n = 0; n < 9; n++) site(`s${n}.test`);
    // Six hang, as many as are asked at once, and the other three get no turn.
    const hang = { ...options, fresh: true, budgetMs: 20, resolve: async (host: string) => { asked.push(host); await Bun.sleep(host < "s6" ? 200 : 0); return CLOUDFLARE; } };
    expect((await sitesProxiedCheck(hang)).reason).toBe("The DNS of s0.test, s1.test, s2.test and 6 more could not be checked yet");
    asked = [];
    expect((await sitesProxiedCheck(hang)).reason).toBe("The DNS of s0.test, s1.test, s2.test and 3 more could not be checked yet");
    expect(asked).toEqual(["s6.test", "s7.test", "s8.test"]);
    // Asked again only after a while, so they do not hold up every page.
    asked = [];
    await sitesProxiedCheck(hang);
    expect(asked).toEqual([]);
    now += 20_000;
    expect((await sitesProxiedCheck({ ...hang, budgetMs: 2_000 })).state).toBe("done");
  });

  test("keeps what another process looked up meanwhile", async () => {
    site("a.test");
    site("b.test");
    const file = join(dir, "state/site-dns.json");
    const meanwhile = { ...options, resolve: async (host: string) => {
      if (host === "b.test") writeFileSync(file, JSON.stringify({ hosts: { "b.test": { destination: "cloudflare", at: now + 1 } } }), { mode: 0o600 });
      return host === "a.test" ? CLOUDFLARE : DIRECT;
    } };
    expect((await sitesProxiedCheck(meanwhile)).state).toBe("done");
  });

  test("asks again and keeps the new answer after the clock was set back", async () => {
    site("a.test");
    dns = { "a.test": DIRECT };
    await sitesProxiedCheck(options);
    now -= 60 * 60_000;
    dns = { "a.test": CLOUDFLARE };
    expect((await sitesProxiedCheck(options)).state).toBe("done");
    asked = [];
    await sitesProxiedCheck(options);
    expect(asked).toEqual([]);
  });

  test("CloudPanel's own domain on Cloudflare does not stand for sites without DNS", async () => {
    site("a.test");
    writeFileSync(join(dir, "domain"), "panel.test\n");
    dns = { "panel.test": CLOUDFLARE };
    const withPanel = { ...options, withPanel: () => true, paths: { ...options.paths, customDomain: join(dir, "domain"), customDomainVhost: join(dir, "domain") } };
    expect(await sitesProxiedCheck(withPanel)).toEqual({ state: "todo", reason: "No site has a DNS record yet" });
    dns = { "a.test": CLOUDFLARE, "panel.test": DIRECT };
    now += 10 * 60_000;
    expect((await sitesProxiedCheck(withPanel)).reason).toBe("panel.test (CloudPanel) does not go through Cloudflare");
  });

  test("a missing list of Cloudflare's addresses is said plainly", async () => {
    site("a.test");
    rmSync(join(dir, "ranges"));
    await expect(sitesProxiedCheck(options)).rejects.toThrow("CloudPanel's list of Cloudflare's addresses could not be read");
  });
});

describe("whether sites behind Cloudflare refuse other visitors", () => {
  test("asks it only of sites that go through Cloudflare with every hostname", async () => {
    expect(await cloudflareOnlyCheck(options, null)).toEqual({ state: "na", reason: "No sites yet" });
    site("a.test");
    site("grey.test");
    site("mixed.test", ["direct.mixed.test"]);
    dns = { "a.test": CLOUDFLARE, "grey.test": DIRECT, "mixed.test": CLOUDFLARE, "direct.mixed.test": DIRECT };
    expect(await cloudflareOnlyCheck(options, null)).toEqual({ state: "todo", reason: "a.test also answers visitors who go around Cloudflare" });
    const db = new Database(join(dir, "db.sq3"));
    db.run("UPDATE site SET allow_traffic_from_cloudflare_only = 1 WHERE domain_name = 'a.test'");
    db.close();
    expect(await cloudflareOnlyCheck(options, null)).toEqual({ state: "done", reason: "Every site that goes through Cloudflare refuses other visitors" });
  });

  test("needs nothing of a site that is not behind Cloudflare, nor where the provider's firewall does it", async () => {
    site("grey.test");
    dns = { "grey.test": DIRECT };
    expect(await cloudflareOnlyCheck(options, null)).toEqual({ state: "na", reason: "No site goes through Cloudflare yet" });
    asked = [];
    expect(await cloudflareOnlyCheck(options, "netcup firewall")).toEqual({ state: "done", reason: "The netcup firewall does this for every site" });
    expect(asked).toEqual([]);
  });

  test("reads every way a vhost names a hostname, and never asks it of a site with one it cannot look up", async () => {
    site("dot.test", [], false, "server { server_name dot.test direct.dot.test.; }\n");
    site("lines.test", [], false, 'server {\n  server_name\n    lines.test # old.lines.test\n    "direct.lines.test";\n}\n');
    site("wild.test", ["*.wild.test"]);
    dns = { "dot.test": CLOUDFLARE, "direct.dot.test": DIRECT, "lines.test": CLOUDFLARE, "direct.lines.test": DIRECT, "wild.test": CLOUDFLARE };
    expect((await sitesProxiedCheck(options)).reason).toBe("direct.dot.test and direct.lines.test do not go through Cloudflare");
    expect(asked).not.toContain("old.lines.test");
    expect(await cloudflareOnlyCheck(options, null)).toEqual({ state: "todo", reason: "Check the DNS of *.wild.test first: only sites with every hostname on Cloudflare can refuse other visitors" });
    now += 10 * 60_000;
    dns = { ...dns, "direct.dot.test": CLOUDFLARE, "direct.lines.test": CLOUDFLARE };
    expect(await sitesProxiedCheck(options)).toEqual({ state: "done", reason: "Every site with a DNS record goes through Cloudflare; *.wild.test cannot be looked up" });
    expect((await cloudflareOnlyCheck(options, null)).reason).toBe("dot.test and lines.test also answer visitors who go around Cloudflare");
  });

  test("leaves out a stand-in for a redirect, which Firewall does not list", async () => {
    site("moved.test");
    dns = { "moved.test": CLOUDFLARE };
    expect(await cloudflareOnlyCheck({ ...options, standIns: new Set(["moved.test"]) }, null)).toEqual({ state: "na", reason: "No sites yet" });
  });

  test("both steps, asked at once, look each hostname up once", async () => {
    site("a.test");
    dns = { "a.test": CLOUDFLARE };
    await Promise.all([sitesProxiedCheck(options), cloudflareOnlyCheck(options, null)]);
    expect(asked).toEqual(["a.test"]);
  });
});
