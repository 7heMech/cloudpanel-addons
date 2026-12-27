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
    now: () => now, withPanel: () => false,
    resolve: async (host) => {
      asked.push(host);
      const answer = dns[host] ?? [];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function site(domain: string, aliases: string[] = [], only = false): void {
  const db = new Database(join(dir, "db.sq3"));
  db.run("INSERT INTO site (domain_name, allow_traffic_from_cloudflare_only) VALUES (?, ?)", [domain, only ? 1 : 0]);
  db.close();
  writeFileSync(join(dir, `nginx/${domain}.conf`), `server {\n  server_name ${[domain, ...aliases].join(" ")};\n}\n`, { mode: 0o644 });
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
    const slow = { ...options, budgetMs: 20, resolve: async (host: string) => { asked.push(host); await Bun.sleep(host < "s6" ? 0 : 60); return CLOUDFLARE; } };
    expect(await sitesProxiedCheck(slow)).toEqual({ state: "todo", reason: "The DNS of s6.test, s7.test and s8.test could not be checked yet" });
    asked = [];
    expect((await sitesProxiedCheck({ ...slow, budgetMs: 2_000 })).state).toBe("done");
    expect(asked.sort()).toEqual(["s6.test", "s7.test", "s8.test"]);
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

  test("both steps, asked at once, look each hostname up once", async () => {
    site("a.test");
    dns = { "a.test": CLOUDFLARE };
    await Promise.all([sitesProxiedCheck(options), cloudflareOnlyCheck(options, null)]);
    expect(asked).toEqual(["a.test"]);
  });
});
