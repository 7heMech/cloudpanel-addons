// The certificates sites share, with a made-up Let's Encrypt and Cloudflare, a
// panel database as CloudPanel keeps it, and a clpctl that does to it what
// `site:install:certificate` does.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeDnsAction, type DnsReply, type ProvisionReply, type SiteDnsDetail } from "../addons/dns/action";
import { newKey, signingRequest } from "../addons/dns/acme-certificate";
import { missingRecords } from "../addons/dns/challenge-lookup";
import { certificateActions, savedCertificateActions } from "../addons/dns/setup";
import { endingCertificates, SharedCertificates, sharedNames } from "../addons/dns/shared-certificates";
import { writeAccessPolicy } from "../lib/delegated-access";
import { giveSiteCertificate } from "../lib/site-certificate";
import { levels } from "./fixtures/access-policy";
import { CA, FakeCa, signed, useCa } from "./fixtures/acme-ca";
import { FakeCloudflare, FakeMailcow, policy, routed } from "./fixtures/dns-api";

useCa();

const TOKEN = "cf-token-0123456789abcdefghijklmnop";
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Does what CloudPanel 2.5 does, and notes how it was called and what it could see. */
const CLPCTL = `#!${process.execPath}
const { Database } = require("bun:sqlite");
const { appendFileSync, existsSync, readFileSync, statSync } = require("node:fs");
const { dirname } = require("node:path");
const args = Object.fromEntries(process.argv.slice(3).map((arg) => { const at = arg.indexOf("="); return [arg.slice(2, at), arg.slice(at + 1)]; }));
const files = [args.privateKey, args.certificate, args.certificateChain];
appendFileSync(__dirname + "/clpctl.log", JSON.stringify({ verb: process.argv[2], domain: args.domainName, argv: process.argv.slice(2),
  modes: [dirname(files[0]), ...files].map((file) => (statSync(file).mode & 0o777).toString(8)) }) + "\\n");
if (existsSync(__dirname + "/refuse-" + args.domainName)) { console.error("The certificate is not valid."); process.exit(1); }
const db = new Database(__dirname + "/db.sq3");
const { id } = db.query("SELECT id FROM site WHERE domain_name = ?").get(args.domainName);
db.run("DELETE FROM certificate WHERE site_id = ? AND type != 1", [id]);
const added = db.run("INSERT INTO certificate (site_id, type, certificate) VALUES (?, 3, ?)", [id, readFileSync(args.certificate, "utf8")]);
db.run("UPDATE site SET certificate_id = ? WHERE id = ?", [added.lastInsertRowid, id]);
`;

/** A certificate that names `names`, as somebody else would have got it. */
const certificateFor = (...names: string[]): string => certificateFrom({}, ...names);
const certificateFrom = (dates: { from?: number; days?: number }, ...names: string[]): string => signed(signingRequest(newKey(), names), dates).split(/(?<=-----END CERTIFICATE-----\n)/)[0]!;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "dns-certs-"));
  dirs.push(dir);
  writeFileSync(join(dir, "dns.conf"), "enabled");
  writeFileSync(join(dir, "clpctl"), CLPCTL, { mode: 0o755 });
  const db = new Database(join(dir, "db.sq3"));
  db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, created_at TEXT, certificate_id INTEGER, vhost_template TEXT)");
  db.run("CREATE TABLE certificate (id INTEGER PRIMARY KEY, site_id INTEGER, type INTEGER, certificate TEXT)");
  const cf = new FakeCloudflare();
  const account = cf.account("Agency");
  cf.token(TOKEN, { owner: "user", accounts: [account], zoneEdit: true });
  cf.zone("example.com", account);
  const txt = (name: string) => cf.recordsOf("example.com").filter((record) => record.type === "TXT" && record.name === name)
    .map((record) => String(record.content).replaceAll('"', ""));
  const ca = new FakeCa(txt);
  const clock = { now: Date.now() };
  ca.now = () => clock.now;
  const own: { domain: string; names: string[] }[] = [];
  const noSignal = { now: () => clock.now, sleep: async () => {}, limit: () => new AbortController().signal };
  const options = {
    paths: {
      configFile: join(dir, "dns.conf"), stateDir: join(dir, "state"), smtpConfig: join(dir, "smtp.json"), lockFile: join(dir, "dns.lock"),
      panelDb: join(dir, "db.sq3"), rootUid: process.getuid!(), clpctl: join(dir, "clpctl"), accessFile: join(dir, "access.json"),
      standInsFile: join(dir, "stand-ins.json"), redirectsStatusFile: join(dir, "redirects.json"), redirectsPolicyFile: join(dir, "redirects-policy.json"),
    },
    processUid: 0,
    fetch: routed(cf, new FakeMailcow()),
    addresses: () => ({ ipv4: "203.0.113.10", ipv6: "2001:db8::10" }),
    now: () => clock.now,
    issue: async (domain: string, others: string[]) => { own.push({ domain, names: [domain, ...others] }); return false; },
    acme: {
      directoryUrl: `${CA}/directory`, clock: noSignal, fetch: (url: string, init?: RequestInit) => ca.fetch(url, init!),
      missing: async (records: { name: string; value: string }[]) => records.every(({ name, value }) => txt(name).includes(value)) ? null : "not there",
    },
  };
  const env = {
    dir, db, cf, ca, clock, own, options, txt,
    act: async <T = DnsReply>(verb: string, body?: unknown, args: string[] = []) =>
      await executeDnsAction([verb, ...args], { ...options, input: body === undefined ? undefined : JSON.stringify(body) }) as T,
    /** A site with CloudPanel's placeholder, or a certificate of `type`. */
    site(domain: string, type = 1, pem = certificateFor(domain), { created = clock.now - 30 * DAY, vhost = `server {\n  server_name ${domain} www1.${domain};\n}` } = {}) {
      const { lastInsertRowid: id } = db.run("INSERT INTO site (domain_name, type, created_at, vhost_template) VALUES (?, 'php', ?, ?)", [domain, new Date(created).toISOString(), vhost]);
      env.certificate(domain, type, pem);
      return Number(id);
    },
    certificate(domain: string, type: number, pem: string) {
      const { id } = db.query<{ id: number }, [string]>("SELECT id FROM site WHERE domain_name = ?").get(domain)!;
      const added = db.run("INSERT INTO certificate (site_id, type, certificate) VALUES (?, ?, ?)", [id, type, pem]);
      db.run("UPDATE site SET certificate_id = ? WHERE id = ?", [added.lastInsertRowid, id]);
    },
    pem: (domain: string) => db.query<{ certificate: string }, [string]>("SELECT c.certificate FROM site s JOIN certificate c ON c.id = s.certificate_id WHERE s.domain_name = ?").get(domain)!.certificate,
    names: (domain: string) => new X509Certificate(env.pem(domain)).subjectAltName,
    installs: (): { verb: string; domain: string; argv: string[]; modes: string[] }[] =>
      existsSync(join(dir, "clpctl.log")) ? readFileSync(join(dir, "clpctl.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [],
    installed: () => env.installs().map(({ domain }) => domain),
    orders: () => ca.paths("/new-order").map(({ payload }) => ({
      names: (payload!.identifiers as { value: string }[]).map(({ value }) => value), replaces: payload!.replaces,
    })),
    store: () => JSON.parse(readFileSync(join(dir, "state", "certificates.json"), "utf8")),
    ending: () => endingCertificates(join(dir, "state"), process.getuid!(), clock.now),
    newCertificate: (domain: string, hosts = domain) => env.act<string>("new-certificate", undefined, [`--domain=${domain}`, `--hosts=${hosts}`]),
    async assign(...domains: string[]) {
      const { review } = await env.act("assign", { domains, profileId: "web" });
      if (review) await env.act("confirm", { token: review.token });
    },
    /** Gives bob, a panel user, these sites and Site Write on DNS. */
    bob(...domains: string[]) {
      db.run("CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER)");
      db.run("CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER)");
      db.run("INSERT INTO user VALUES (1, 'bob', 'ROLE_USER', 1)");
      for (const domain of domains) db.run("INSERT INTO user_sites SELECT 1, id FROM site WHERE domain_name = ?", [domain]);
      writeAccessPolicy({ version: 1, roles: { ROLE_SITE_MANAGER: levels(), ROLE_USER: levels({ dns: "write" }) }, users: {} },
        { file: options.paths.accessFile, lockFile: join(dir, "access.lock"), rootUid: process.getuid!(), serviceGid: null });
    },
    /** Edits what DNS saved, past the review a change on its page needs. */
    edit(file: string, change: (saved: any) => void) {
      const path = join(dir, "state", file);
      const saved = JSON.parse(readFileSync(path, "utf8"));
      change(saved);
      writeFileSync(path, JSON.stringify(saved));
    },
    async start(...domains: string[]) {
      await env.act("save-connection", { token: TOKEN });
      await env.assign(...domains);
      const { review } = await env.act("set-automatic", { automatic: true });
      if (review) await env.act("confirm", { token: review.token });
    },
  };
  return env;
}

/** Two sites on certificates CloudPanel got, moved to the shared one. */
async function moved() {
  const env = setup();
  env.site("shop.example.com", 2);
  env.site("blog.example.com", 2);
  await env.start("shop.example.com", "blog.example.com");
  env.clock.now += 45 * DAY;
  await env.act("reconcile");
  return env;
}

const refused = (detail = "no") => ({ status: 403, body: { type: "urn:ietf:params:acme:error:unauthorized", detail } });

test("no certificate ever names a subdomain by itself", () => {
  for (const domain of ["example.com", "www.example.com", "shop.example.com", "a.b.example.com", "x.a.b.example.com"]) {
    for (const name of sharedNames(domain, "example.com")) {
      expect(name === "example.com" || name.startsWith("*.")).toBe(true);
      if (domain !== "example.com") expect(name.split(".")).not.toContain(domain.split(".")[0]);
    }
  }
  expect(sharedNames("a.b.example.com", "example.com")).toEqual(["*.b.example.com"]);
  // A zone that is a subdomain is named for its own site, and not for those below it.
  expect(sharedNames("a.secret.example.com", "secret.example.com")).toEqual(["*.secret.example.com"]);
});

describe("a new site", () => {
  async function fresh(domain = "new.example.com") {
    const env = setup();
    env.site("example.com", 3);
    await env.start("example.com");
    env.site(domain, 1, undefined, { created: env.clock.now });
    await env.assign(domain);
    return env;
  }

  test("gets the shared certificate for its page at once, and the next one the same without an order", async () => {
    const env = await fresh();
    const args = ["--domain=new.example.com", "--ssl"];
    expect(await env.act<ProvisionReply>("provision", undefined, args)).toMatchObject({ ready: true, shared: true });
    expect(await env.act<{ installed: boolean }>("request-ssl", undefined, [args[0]!])).toEqual({ installed: true });
    expect(env.names("new.example.com")).toBe("DNS:example.com, DNS:*.example.com");
    expect(env.txt("_acme-challenge.example.com")).toEqual([]);
    env.site("next.example.com", 1, undefined, { created: env.clock.now });
    await env.assign("next.example.com");
    expect(await env.newCertificate("next.example.com")).toBe("issued");
    expect(env.orders()).toEqual([{ names: ["example.com", "*.example.com"], replaces: undefined }]);
    expect(env.own).toEqual([]);
  });

  test("keys reach clpctl in files of root alone, which are gone afterwards, and nothing else", async () => {
    const env = await fresh();
    await env.act("provision", undefined, ["--domain=new.example.com", "--ssl"]);
    const { installed } = await env.act<{ installed: boolean }>("request-ssl", undefined, ["--domain=new.example.com"]);
    expect(installed).toBe(true);
    const [install] = env.installs();
    expect(install!.modes).toEqual(["700", "600", "600", "600"]);
    expect(install!.argv.join(" ")).not.toContain("PRIVATE KEY");
    expect(readdirSync(join(env.dir, "state")).filter((name) => name.startsWith("install-"))).toEqual([]);
    expect(statSync(join(env.dir, "state", "certificates.json")).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(await env.act("list"))).not.toContain("PRIVATE KEY");
  });

  test("whose order fails is tried again by the check, and CloudPanel is never asked for a subdomain", async () => {
    const env = await fresh();
    env.ca.instead["/new-order"] = Array.from({ length: 12 }, () => refused());
    await env.act("provision", undefined, ["--domain=new.example.com", "--ssl"]);
    expect(await env.act<{ installed: boolean }>("request-ssl", undefined, ["--domain=new.example.com"])).toEqual({ installed: false });
    for (let hours = 0; hours < 80; hours++) {
      env.clock.now += 60 * MINUTE;
      await env.act("reconcile");
    }
    expect(env.orders()).toHaveLength(13);
    expect(env.installed()).toEqual(["new.example.com"]);
    expect(env.own).toEqual([]);
  });

  test("asked for by hand goes by what DNS has now, not by an older check that did not reach the zone", async () => {
    const env = await fresh();
    env.edit("status.json", ({ plans }) => { plans["new.example.com"].zone = null; });
    await env.act("site-retry-ssl", undefined, ["--domain=new.example.com"]);
    expect(env.own).toEqual([]);
    expect(env.names("new.example.com")).toBe("DNS:example.com, DNS:*.example.com");
  });

  test("at the zone itself goes back to CloudPanel's own method, which then names nothing new", async () => {
    const env = setup();
    env.site("other.example.com", 3);
    await env.start("other.example.com");
    env.site("example.com", 1, undefined, { created: env.clock.now });
    await env.assign("example.com");
    env.ca.instead["/new-order"] = [refused()];
    await env.act("provision", undefined, ["--domain=example.com", "--ssl"]);
    env.clock.now += 3 * MINUTE;
    await env.act("reconcile");
    expect(env.own).toHaveLength(1);
    // Neither side is asked every time the check runs.
    env.ca.instead["/new-order"] = Array.from({ length: 99 }, () => refused());
    for (let hours = 0; hours < 24; hours++) {
      env.clock.now += 60 * MINUTE;
      await env.act("reconcile");
    }
    expect(env.own.length).toBeGreaterThan(1);
    expect(env.own.length).toBeLessThan(5);
    expect(env.own[0]!.domain).toBe("example.com");
    expect(env.own[0]!.names.filter((name) => !["example.com", "www.example.com"].includes(name))).toEqual([]);
  });

  test("at the zone itself does not go back to it in a pause between orders", async () => {
    const env = await fresh("www.example.com");
    env.ca.instead["/new-order"] = [refused(), refused()];
    await env.act("provision", undefined, ["--domain=www.example.com", "--ssl"]);
    await env.act("request-ssl", undefined, ["--domain=www.example.com"]);
    env.clock.now += 6 * MINUTE;
    await env.act("reconcile");
    expect(env.own).toEqual([]);
    env.clock.now += 30 * MINUTE;
    await env.act("reconcile");
    expect(env.orders()).toHaveLength(2);
    expect(env.own).toHaveLength(1);
  });

  test("a deeper name shares the wildcard right above it, and keeps its address while that is proven", async () => {
    const env = await fresh("a.b.example.com");
    await env.act("provision", undefined, ["--domain=a.b.example.com", "--ssl"]);
    expect(await env.act<{ installed: boolean }>("request-ssl", undefined, ["--domain=a.b.example.com"])).toEqual({ installed: true });
    expect(env.orders().map(({ names }) => names)).toEqual([["*.b.example.com"]]);
  });

  test("an address that comes from a wildcard is written out before a record below ends it", async () => {
    const env = setup();
    for (const type of ["A", "AAAA"]) {
      for (const name of ["example.com", "*.example.com"]) env.cf.record("example.com", { type, name, content: type === "A" ? "203.0.113.10" : "2001:db8::10", proxied: true });
    }
    env.site("a.b.example.com", 1, undefined, { created: env.clock.now });
    await env.start("a.b.example.com");
    const own = () => env.cf.recordsOf("example.com").filter(({ type, name }) => type === "A" && name === "a.b.example.com").length;
    expect(own()).toBe(0);
    const proven = env.options.acme.missing;
    let during = 0;
    env.options.acme.missing = async (records) => { during = own(); return proven(records); };
    expect(await env.newCertificate("a.b.example.com")).toBe("issued");
    expect(during).toBe(1);
  });

  test("a CNAME where the record has to go is named and left alone", async () => {
    const env = await fresh();
    env.cf.record("example.com", { type: "CNAME", name: "_acme-challenge.example.com", content: "elsewhere.example.net" });
    expect(await env.newCertificate("new.example.com")).toBe("pending");
    expect(env.store().certificates["example.com"].failed.reason).toContain("_acme-challenge.example.com has a CNAME record");
    expect(env.orders()).toEqual([]);
    expect(env.cf.recordsOf("example.com").some(({ type }) => type === "CNAME")).toBe(true);
  });

  test("waits, and is not left to CloudPanel, while it is not settled who manages its zone", async () => {
    const twice = await fresh();
    const second = `${TOKEN}-second`;
    const other = twice.cf.account("Other");
    twice.cf.token(second, { owner: "user", accounts: [other], zoneEdit: true });
    twice.cf.zone("example.com", other);
    await twice.act("save-connection", { token: second });
    await twice.act("reconcile");
    expect(await twice.newCertificate("new.example.com")).toBe("pending");

    const failing = await fresh();
    failing.site("new.example.org", 1, undefined, { created: failing.clock.now });
    await failing.assign("new.example.org");
    failing.cf.zones = failing.cf.zones.filter(({ name }) => name !== "example.org");
    failing.cf.failOn = (method, path) => method === "POST" && path.endsWith("/zones");
    expect(await failing.newCertificate("new.example.org")).toBe("pending");

    const choose = await fresh();
    choose.cf.token(TOKEN, { owner: "user", accounts: [...choose.cf.accounts.keys(), choose.cf.account("Other")], zoneEdit: true });
    choose.site("new.example.org", 1, undefined, { created: choose.clock.now });
    choose.edit("policy.json", ({ assignments }) => { assignments["new.example.org"] = { http: "web", mail: null }; });
    expect(await choose.newCertificate("new.example.org")).toBe("pending");

    const unplanned = await fresh();
    unplanned.edit("policy.json", ({ profiles, assignments }) => {
      profiles.find(({ id }: { id: string }) => id === "google").records[0].content = "{mailcow.host}";
      assignments["new.example.com"].mail = "google";
    });
    await unplanned.act("reconcile");
    expect(await unplanned.newCertificate("new.example.com")).toBe("pending");

    const down = await fresh();
    down.cf.tokens.delete(TOKEN);
    await down.act("reconcile");
    expect(await down.newCertificate("new.example.com")).toBe("pending");

    const pending = await fresh();
    pending.cf.zones[0]!.status = "pending";
    await pending.act("reconcile");
    expect(await pending.newCertificate("new.example.com")).toBe("pending");
    for (const env of [twice, failing, choose, unplanned, down, pending]) {
      expect(env.orders()).toEqual([]);
      expect(env.own).toEqual([]);
    }
  });

  test("is left to CloudPanel in a zone no connection has or may create", async () => {
    const env = setup();
    env.cf.token(TOKEN, { owner: "user", accounts: [...env.cf.accounts.keys()], zoneEdit: false, policies: [
      policy(["Zone Read", "DNS Write", "Account Settings Read", "API Tokens Read"], { "com.cloudflare.api.account.zone.*": "*" }),
    ] });
    env.site("example.com", 3);
    await env.start("example.com");
    env.site("new.example.org", 1, undefined, { created: env.clock.now });
    env.edit("policy.json", ({ assignments }) => { assignments["new.example.org"] = { http: "web", mail: null }; });
    expect(await env.newCertificate("new.example.org")).toBe("own");
    const without = await fresh();
    await without.act("remove-connection", { id: (await without.act("list")).connections[0]!.id });
    expect(await without.newCertificate("new.example.com")).toBe("own");
  });

  test("at the zone itself does not wait for an unsettled zone, unless it serves a name that is not public yet", async () => {
    const env = await fresh("www.example.com");
    env.cf.zones[0]!.status = "pending";
    await env.act("reconcile");
    expect(await env.newCertificate("www.example.com", "www.example.com,example.com")).toBe("own");
    expect(await env.newCertificate("www.example.com", "www.example.com,shop.example.com")).toBe("pending");
  });

  test("is left to the next check for a caller others wait for", async () => {
    const env = await fresh();
    expect(await env.act<string>("new-certificate", undefined, ["--domain=new.example.com", "--later"])).toBe("pending");
    expect(env.orders()).toEqual([]);
    env.clock.now += 3 * MINUTE;
    await env.act("reconcile");
    expect(env.installed()).toEqual(["new.example.com"]);
  });

  test("below a name handed to other nameservers is not ordered for", async () => {
    const env = await fresh("a.b.example.com");
    env.cf.record("example.com", { type: "NS", name: "b.example.com", content: "ns1.example.net" });
    expect(await env.newCertificate("a.b.example.com")).toBe("pending");
    expect(env.orders()).toEqual([]);
  });

  test("asked for by hand without success is gone on with by the check, and only an administrator is told why", async () => {
    const env = await fresh();
    env.ca.instead["/new-order"] = [refused("CAA says no")];
    await expect(env.act("site-retry-ssl", undefined, ["--domain=new.example.com"])).rejects.toThrow("CAA says no");
    expect((await env.act<SiteDnsDetail>("site-detail", undefined, ["--domain=new.example.com"])).ssl.note).toContain("CAA says no");
    // However often it was tried before, also by CloudPanel's own method.
    env.edit("ssl.json", (requests) => { requests["new.example.com"].attempts = 5; });
    env.clock.now += 20 * MINUTE;
    env.ca.instead["/new-order"] = [refused()];
    await expect(env.act("site-retry-ssl", undefined, ["--domain=new.example.com"])).rejects.toThrow("DNS goes on trying");
    env.clock.now += 40 * MINUTE;
    await env.act("reconcile");
    expect(env.names("new.example.com")).toBe("DNS:example.com, DNS:*.example.com");
  });

  test("is taken up again when another addon asks for it after DNS had given up", async () => {
    const env = await fresh();
    await env.act("provision", undefined, ["--domain=new.example.com", "--ssl"]);
    env.edit("ssl.json", (requests) => { Object.assign(requests["new.example.com"], { attempts: 5, done: true }); });
    env.ca.instead["/new-order"] = [refused()];
    expect(await env.newCertificate("new.example.com")).toBe("pending");
    env.clock.now += 20 * MINUTE;
    await env.act("reconcile");
    expect(env.installed()).toEqual(["new.example.com"]);
  });

  test("that CloudPanel does not install is told to an administrator, until it does", async () => {
    const env = await fresh();
    const detail = async () => (await env.act<SiteDnsDetail>("site-detail", undefined, ["--domain=new.example.com"])).ssl;
    const refusal = join(env.dir, "refuse-new.example.com");
    writeFileSync(refusal, "");
    await expect(env.act("site-retry-ssl", undefined, ["--domain=new.example.com"])).rejects.toThrow("The certificate is not valid. DNS goes on trying.");
    await env.act("reconcile");
    expect((await detail()).note).toContain("The certificate is not valid.");
    rmSync(refusal);
    env.clock.now += 70 * MINUTE;
    await env.act("reconcile");
    expect(env.installed()).toEqual(Array(env.installed().length).fill("new.example.com"));
    expect((await detail()).note).toBe("Renews automatically through DNS.");
    env.certificate("new.example.com", 1, certificateFor("new.example.com"));
    expect((await detail()).note ?? "").not.toContain("not valid");
  });

  test("is asked for only by who owns it", async () => {
    const env = await fresh();
    env.bob();
    await env.act("provision", undefined, ["--domain=new.example.com", "--ssl"]);
    await expect(env.act("request-ssl", undefined, ["--domain=new.example.com", "--as-user=bob"])).rejects.toThrow("not one of yours");
    expect(env.orders()).toEqual([]);
  });

  test("has no name listed that the shared certificate lacks, such as a www below it", async () => {
    const env = await fresh();
    const web = (await env.act("list")).profiles.find(({ id }) => id === "web")!;
    const www = { type: "A", name: "www.{domain}", content: "{ipv4}", proxied: true, ttl: 1 };
    const { review } = await env.act("save-profile", { ...web, records: [...web.records, www] });
    await env.act("confirm", { token: review!.token });
    expect((await env.act<ProvisionReply>("provision", undefined, ["--domain=new.example.com"])).certificateNames).toEqual(["new.example.com"]);
  });

  test("is left to CloudPanel where it serves registered domains one certificate of DNS's cannot cover", async () => {
    const env = await fresh("www.example.com");
    expect(await env.newCertificate("www.example.com", "www.example.com,example.org")).toBe("own");
    expect(env.orders()).toEqual([]);
  });

  test("is left to CloudPanel where DNS asks first or its token may not write", async () => {
    const env = await fresh();
    await env.act("set-automatic", { automatic: false });
    expect(await env.newCertificate("new.example.com")).toBe("own");
    expect(env.orders()).toEqual([]);
    const reading = await fresh();
    reading.cf.token(TOKEN, { owner: "user", accounts: [...reading.cf.accounts.keys()], policies: [
      policy(["Zone Read", "DNS Read", "API Tokens Read"], { "com.cloudflare.api.account.zone.*": "*" }),
    ] });
    await reading.act("reconcile");
    expect(await reading.newCertificate("new.example.com")).toBe("own");
    expect(reading.orders()).toEqual([]);
  });
});

describe("sites that have a certificate", () => {
  test("one of CloudPanel's moves once a third of it is left, with one order for all", async () => {
    const env = setup();
    env.site("shop.example.com", 2);
    env.site("blog.example.com", 2);
    await env.start("shop.example.com", "blog.example.com");
    await env.act("reconcile");
    expect(env.installed()).toEqual([]);
    env.clock.now += 45 * DAY;
    await env.act("reconcile");
    expect(env.installed().sort()).toEqual(["blog.example.com", "shop.example.com"]);
    expect(env.orders()).toEqual([{ names: ["example.com", "*.example.com"], replaces: undefined }]);
    await env.act("reconcile");
    expect(env.installed()).toHaveLength(2);
  });

  test("an uploaded one is never replaced, in use or not, nor one that serves more than the shared one would", async () => {
    const env = setup();
    env.site("uploaded.example.com", 3);
    env.site("kept.example.com", 3);
    env.certificate("kept.example.com", 2, certificateFor("kept.example.com"));
    env.site("both.example.com", 2, certificateFor("both.example.com", "example.org"));
    env.site("alias.example.com", 2, undefined, { vhost: "server {\n  server_name alias.example.com alias.example.org;\n}" });
    env.site("line.example.com", 2, undefined, { vhost: "server { listen 80; server_name line.example.com www.example.org; }" });
    env.site("off.example.com", 1);
    const domains = ["uploaded.example.com", "kept.example.com", "both.example.com", "alias.example.com", "line.example.com", "off.example.com"];
    const before = domains.map(env.pem);
    await env.start(...domains);
    env.clock.now += 60 * DAY;
    await env.act("reconcile");
    expect(env.installed()).toEqual([]);
    expect(domains.map(env.pem)).toEqual(before);
    for (const domain of domains.slice(0, 2)) expect(await env.newCertificate(domain)).toBe("pending");
    expect(domains.map(env.pem)).toEqual(before);
  });

  test("many do not move in one check", async () => {
    const env = setup();
    const domains = Array.from({ length: 12 }, (_, index) => `site${index}.example.com`);
    for (const domain of domains) env.site(domain, 2);
    await env.start(...domains);
    env.clock.now += 45 * DAY;
    await env.act("reconcile");
    expect(env.installed()).toHaveLength(10);
    await env.act("reconcile");
    expect(env.installed().sort()).toEqual(domains.sort());
  });

  test("one uploaded while the order runs stays", async () => {
    const env = setup();
    env.site("shop.example.com", 2);
    await env.start("shop.example.com");
    env.clock.now += 45 * DAY;
    const uploaded = certificateFor("shop.example.com");
    const seen = env.options.acme.missing;
    env.options.acme.missing = async (records) => { env.certificate("shop.example.com", 3, uploaded); return seen(records); };
    await env.act("reconcile");
    expect(env.orders()).toHaveLength(1);
    expect(env.pem("shop.example.com")).toBe(uploaded);
  });
});

describe("renewal", () => {
  test("replaces the shared one on every site, names what it replaces, and goes on past a site that fails until that has it too", async () => {
    const env = await moved();
    const old = env.pem("shop.example.com");
    const { id } = env.store().certificates["example.com"].current;
    writeFileSync(join(env.dir, "refuse-shop.example.com"), "");
    env.clock.now += 50 * DAY;
    await env.act("reconcile");
    expect(env.orders().slice(1)).toEqual([{ names: ["example.com", "*.example.com"], replaces: id }]);
    expect(env.pem("shop.example.com")).toBe(old);
    expect(env.pem("blog.example.com")).not.toBe(old);
    // Once is no alarm.
    expect(env.ending()).toEqual([]);
    await env.act("reconcile");
    expect(env.ending()).toMatchObject([{ domain: "shop.example.com", reason: expect.stringContaining("The certificate is not valid.") }]);
    rmSync(join(env.dir, "refuse-shop.example.com"));
    await env.act("site-retry-ssl", undefined, ["--domain=shop.example.com"]);
    expect(env.ending()).toEqual([]);
    expect(env.pem("shop.example.com")).toBe(env.pem("blog.example.com"));
    expect(env.orders()).toHaveLength(2);
    expect(env.ending()).toEqual([]);
  });

  test("comes as soon as Let's Encrypt asks for it", async () => {
    const env = setup();
    env.site("shop.example.com", 2);
    await env.start("shop.example.com");
    env.clock.now += 45 * DAY;
    await env.act("reconcile");
    const path = `/renewal/${env.store().certificates["example.com"].current.id}`;
    env.ca.instead[path] = [{ body: { suggestedWindow: { start: new Date(env.clock.now - 2 * DAY).toISOString(), end: new Date(env.clock.now - DAY).toISOString() } } }];
    const before = env.pem("shop.example.com");
    env.clock.now += 7 * 60 * MINUTE;
    await env.act("reconcile");
    expect(env.pem("shop.example.com")).not.toBe(before);
  });

  test("that fails keeps the old one, tells two weeks before the end, and never asks CloudPanel for a subdomain", async () => {
    const env = await moved();
    const old = env.pem("shop.example.com");
    env.ca.instead["/new-order"] = Array.from({ length: 400 }, () => refused("CAA says no"));
    const issued = env.clock.now;
    for (let day = 44; day < 66; day++) {
      env.clock.now = issued + day * DAY;
      await env.act("reconcile");
      expect(env.ending()).toHaveLength(day < 50 ? 0 : 2);
    }
    const tried = env.orders().length;
    expect(tried).toBeGreaterThan(20);
    // After a week of failing, once a day is enough.
    env.clock.now += 7 * 60 * MINUTE;
    await env.act("reconcile");
    expect(env.orders()).toHaveLength(tried);
    expect(env.pem("shop.example.com")).toBe(old);
    expect(env.own).toEqual([]);
    expect(certificateActions(env.ending(), issued + 60 * DAY)).toMatchObject([{ reason: "shop.example.com's ends in 3 days; also blog.example.com: Let's Encrypt: CAA says no" }]);
    for (const { names } of env.orders()) for (const name of names) expect(name === "example.com" || name.startsWith("*.")).toBe(true);
  });

  test("that fails leaves new sites the one there is, while it is valid", async () => {
    const env = await moved();
    // Refused once for what it replaces, and once more without that.
    env.ca.instead["/new-order"] = [refused(), refused()];
    env.clock.now += 50 * DAY;
    env.site("new.example.com", 1, undefined, { created: env.clock.now });
    await env.assign("new.example.com");
    expect(await env.newCertificate("new.example.com")).toBe("issued");
    expect(env.pem("new.example.com")).toBe(env.pem("shop.example.com"));
  });

  test("that fails is not replaced by the one there is on a site with a certificate of its own, nor called done", async () => {
    const env = await moved();
    env.ca.instead["/new-order"] = Array.from({ length: 9 }, () => refused("CAA says no"));
    env.clock.now += 50 * DAY;
    const own = certificateFor("new.example.com");
    env.site("new.example.com", 2, own, { created: env.clock.now });
    await env.assign("new.example.com");
    expect(await env.newCertificate("new.example.com")).toBe("pending");
    expect(env.pem("new.example.com")).toBe(own);
    await env.act("reconcile");
    await expect(env.act("site-retry-ssl", undefined, ["--domain=shop.example.com"])).rejects.toThrow("CAA says no. DNS goes on trying.");
  });

  test("that fails keeps its reasons from a panel user, whose own retry does not hurry the next order", async () => {
    const env = await moved();
    env.ca.instead["/new-order"] = Array.from({ length: 9 }, () => refused("CAA says no"));
    env.clock.now += 50 * DAY;
    await env.act("reconcile");
    // Its own placeholder gets the same answer, as the one there is has ended.
    env.edit("certificates.json", ({ certificates }) => { certificates["example.com"].current.notAfter = env.clock.now; });
    env.site("new.example.com", 1, undefined, { created: env.clock.now });
    await env.assign("new.example.com");
    expect(await env.newCertificate("new.example.com")).toBe("pending");
    env.bob("shop.example.com", "new.example.com");
    const ordered = env.orders().length;
    for (const [domain, administrators] of [["shop.example.com", "Could not be renewed: Let's Encrypt: CAA says no"], ["new.example.com", "Let's Encrypt: CAA says no"]] as const) {
      const site = `--domain=${domain}`;
      expect((await env.act<SiteDnsDetail>("site-detail", undefined, [site])).ssl.note).toBe(administrators);
      expect(JSON.stringify(await env.act("site-detail", undefined, [site, "--as-user=bob"]))).not.toContain("CAA");
      const error = await env.act("site-retry-ssl", undefined, [site, "--as-user=bob"]).catch((error) => error);
      expect(error.message).toBe(`No certificate for ${domain} yet. DNS goes on trying.`);
      expect(env.orders()).toHaveLength(ordered);
    }
  });

  test("that Let's Encrypt puts off waits until then, also by hand", async () => {
    const env = await moved();
    env.ca.instead["/new-order"] = [{ ...refused("too many"), status: 429, headers: { "Retry-After": "7200" } }];
    env.clock.now += 50 * DAY;
    await env.act("reconcile");
    const ordered = env.orders().length;
    env.clock.now += 60 * MINUTE;
    await env.act("reconcile");
    await expect(env.act("site-retry-ssl", undefined, ["--domain=shop.example.com"])).rejects.toThrow("too many");
    expect(env.orders()).toHaveLength(ordered);
    env.clock.now += 61 * MINUTE;
    await env.act("reconcile");
    expect(env.ending()).toEqual([]);
    expect(env.orders()).toHaveLength(ordered + 1);
  });

  test("goes back to CloudPanel's own method at a registered domain alone while no connection answers", async () => {
    const env = setup();
    for (const domain of ["example.com", "shop.example.com"]) env.site(domain, 2);
    await env.start("example.com", "shop.example.com");
    env.clock.now += 45 * DAY;
    await env.act("reconcile");
    env.cf.tokens.delete(TOKEN);
    env.clock.now += 50 * DAY;
    await env.act("reconcile");
    expect(env.own).toEqual([]);
    env.clock.now += 10 * DAY;
    await env.act("reconcile");
    expect(env.own.map(({ domain }) => domain)).toEqual(["example.com"]);
  });

  test("says that DNS goes on only where it does", async () => {
    const env = await moved();
    rmSync(join(env.dir, "state", "certificates.json"));
    env.clock.now += 55 * DAY;
    await env.act("reconcile");
    const error = await env.act("site-retry-ssl", undefined, ["--domain=shop.example.com"]).catch((error) => error);
    expect(error.message).toContain("somebody uploaded");
    expect(error.message).not.toContain("goes on");
  });

  test("removes the records a check that died left behind, and only those", async () => {
    const env = await moved();
    const name = "_acme-challenge.example.com";
    for (const value of ["left", "theirs"]) env.cf.record("example.com", { type: "TXT", name, content: `"${value}"` });
    writeFileSync(join(env.dir, "state", "challenges.json"), JSON.stringify([{ name, value: "left", at: 0 }]), { mode: 0o600 });
    await env.act("reconcile");
    expect(env.txt(name)).toEqual(["theirs"]);
  });

  test("says so too once DNS no longer writes the zone", async () => {
    const env = await moved();
    await env.act("set-automatic", { automatic: false });
    env.clock.now += 55 * DAY;
    await env.act("reconcile");
    await env.act("reconcile");
    expect(env.ending()).toMatchObject([{ reason: "DNS is set to Ask first" }, { reason: "DNS is set to Ask first" }]);
    expect(env.orders()).toHaveLength(1);
    expect((await env.act<SiteDnsDetail>("site-detail", undefined, ["--domain=shop.example.com"])).ssl.note).toContain("Ask first");
  });

  test("stops rather than take its own certificates for uploaded ones when its record is damaged", async () => {
    const env = await moved();
    const before = env.pem("shop.example.com");
    writeFileSync(join(env.dir, "state", "certificates.json"), "{ half");
    env.site("new.example.com", 1, undefined, { created: env.clock.now });
    await env.assign("new.example.com");
    expect(await env.newCertificate("new.example.com")).toBe("pending");
    env.clock.now += 50 * DAY;
    await env.act("reconcile");
    expect(readFileSync(join(env.dir, "state", "certificates.json"), "utf8")).toBe("{ half");
    expect(env.pem("shop.example.com")).toBe(before);
    expect((await env.act<SiteDnsDetail>("site-detail", undefined, ["--domain=shop.example.com"])).ssl.installed).toBe(true);
    expect(savedCertificateActions(join(env.dir, "state"), process.getuid!())).toMatchObject([{ reason: expect.stringContaining("not valid JSON") }]);
  });

  test("tells of certificates like its own that it has no record of, and leaves them", async () => {
    const env = await moved();
    const before = env.pem("shop.example.com");
    rmSync(join(env.dir, "state", "certificates.json"));
    await env.act("reconcile");
    expect(existsSync(join(env.dir, "state", "certificates.json"))).toBe(false);
    env.clock.now += 55 * DAY;
    await env.act("reconcile");
    await env.act("reconcile");
    expect(env.ending().map(({ domain }) => domain)).toEqual(["shop.example.com", "blog.example.com"]);
    expect(env.pem("shop.example.com")).toBe(before);
  });

  test("survives a clock that was far ahead", async () => {
    const env = await moved();
    const then = env.clock.now;
    env.ca.instead["/new-order"] = [refused(), refused()];
    env.clock.now += 500 * DAY;
    await env.act("reconcile");
    await env.act("reconcile");
    env.clock.now = then + 50 * DAY;
    const before = env.pem("shop.example.com");
    await env.act("reconcile");
    expect(env.pem("shop.example.com")).not.toBe(before);
  });

  test("is asked about again although a clock that was ahead put that off", async () => {
    const env = await moved();
    const then = env.clock.now;
    env.clock.now += 20 * DAY;
    await env.act("reconcile");
    env.clock.now = then + DAY;
    const { current } = env.store().certificates["example.com"];
    env.ca.instead[`/renewal/${current.id}`] = [{ body: { suggestedWindow: { start: new Date(then - DAY).toISOString(), end: new Date(then).toISOString() } } }];
    await env.act("reconcile");
    expect(env.orders()).toHaveLength(2);
  });

  test("that fails does not bring the ending certificate to a site whose own still holds", async () => {
    const env = await moved();
    env.clock.now += 50 * DAY;
    const own = certificateFrom({ from: env.clock.now - 52 * DAY }, "late.example.com");
    env.site("late.example.com", 2, own);
    await env.assign("late.example.com");
    env.ca.instead["/new-order"] = [refused(), refused()];
    await env.act("reconcile");
    expect(env.pem("late.example.com")).toBe(own);
    env.clock.now += 20 * MINUTE;
    await env.act("reconcile");
    expect(env.pem("late.example.com")).toBe(env.pem("shop.example.com"));
  });

  test("is no reason to give a site one that ends before its own does", async () => {
    const env = await moved();
    env.clock.now += 40 * DAY;
    const own = certificateFrom({ from: env.clock.now - 61 * DAY, days: 90 }, "late.example.com");
    env.site("late.example.com", 2, own);
    await env.assign("late.example.com");
    await env.act("reconcile");
    expect(env.orders()).toHaveLength(1);
    expect(env.pem("late.example.com")).toBe(own);
  });

  test("can be asked for again by hand, and does not wait for the next scheduled try then", async () => {
    const env = await moved();
    env.ca.instead["/new-order"] = [refused("CAA says no"), refused("CAA says no")];
    env.clock.now += 50 * DAY;
    await env.act("reconcile");
    const { ssl } = await env.act<SiteDnsDetail>("site-detail", undefined, ["--domain=shop.example.com"]);
    expect(ssl).toMatchObject({ canRetry: true, failing: true, note: "Could not be renewed: Let's Encrypt: CAA says no" });
    const before = env.pem("shop.example.com");
    await env.act("site-retry-ssl", undefined, ["--domain=shop.example.com"]);
    expect(env.pem("shop.example.com")).not.toBe(before);
  });

  test("waits while the zone is not active", async () => {
    const env = await moved();
    env.cf.zones[0]!.status = "pending";
    env.clock.now += 50 * DAY;
    await env.act("reconcile");
    expect(env.orders()).toHaveLength(1);
    expect(env.store().behind["shop.example.com"].reason).toContain("zone example.com is pending");
  });

  test("asks Let's Encrypt when to renew no further once it does not answer", async () => {
    const env = await moved();
    env.site("a.b.example.com", 1);
    await env.assign("a.b.example.com");
    expect(await env.newCertificate("a.b.example.com")).toBe("issued");
    env.clock.now += DAY;
    let asked = 0;
    const answer = env.options.acme.fetch;
    env.options.acme.fetch = async (url, init) => {
      if (!url.includes("/renewal/")) return answer(url, init);
      asked++;
      throw new Error("no route");
    };
    await env.act("reconcile");
    // The client tries one question four times.
    expect(asked).toBe(4);
  });

  test("with no time left neither orders nor installs, and keeps the reason it failed for", async () => {
    const env = await moved();
    env.ca.instead["/new-order"] = [refused("CAA says no"), refused("CAA says no")];
    env.clock.now += 50 * DAY;
    await env.act("reconcile");
    const { stateDir, rootUid, lockFile, panelDb, clpctl } = env.options.paths;
    const never = () => { throw new Error("asked"); };
    const certificates = new SharedCertificates({ stateDir, rootUid, lockFile, panelDb, clpctl, now: () => env.clock.now, dns: never, checkPlace: never, acme: { ...env.options.acme, fetch: never } });
    const sharing = () => ({ names: ["example.com", "*.example.com"] });
    env.clock.now += DAY;
    await certificates.keep(sharing, { signal: new AbortController().signal, mayOrder: () => false });
    expect(env.store().behind["shop.example.com"].reason).toContain("CAA says no");
    env.certificate("shop.example.com", 1, certificateFor("shop.example.com"));
    const installs = env.installed().length;
    await expect(certificates.give("shop.example.com", sharing().names, { signal: AbortSignal.abort(), mayOrder: () => false })).rejects.toThrow("no time left");
    expect(env.installed()).toHaveLength(installs);
  });
});

test("another addon asks CloudPanel only when DNS says so, and not when DNS breaks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dns-asked-"));
  dirs.push(dir);
  const configFile = join(dir, "dns.conf");
  const command = join(dir, "clp-addons");
  const ask = (own = () => true) => giveSiteCertificate("new.example.com", own, undefined, { configFile, command });
  const never = () => { throw new Error("asked CloudPanel"); };
  expect(await ask()).toBe("issued");
  writeFileSync(configFile, "enabled");
  expect(await ask(never)).toBe("pending");
  const answer = (data: string) => writeFileSync(command, `#!/bin/sh\necho '{"ok":true,"data":"${data}"}'\n`, { mode: 0o755 });
  answer("issued");
  expect(await ask(never)).toBe("issued");
  answer("own");
  expect(await ask(() => false)).toBe("failed");
});

describe("looking the records up", () => {
  const records = [{ name: "_acme-challenge.example.com", value: "one" }, { name: "_acme-challenge.example.com", value: "two" }];
  const { signal } = new AbortController();
  const look = (answers: Record<string, string[] | Error>, waited = 0, https: string[] | null = null) => missingRecords(Object.keys(answers), records, waited, signal, {
    resolve: async (server) => [`${server}/v4`, `${server}/v6`],
    ask: async (address) => {
      const answer = answers[address.split("/")[0]!]!;
      // Only one of its addresses can be reached from here.
      if (answer instanceof Error || address.endsWith("v4")) throw answer;
      return answer;
    },
    fetch: async () => { if (!https) throw new Error("blocked"); return Response.json({ Answer: https.map((data) => ({ data: `"${data}"` })) }); },
  });

  test("waits for every nameserver, and only for a while for one that stays silent", async () => {
    expect(await look({ a: ["two", "other", "one"], b: ["one", "two"] })).toBeNull();
    expect(await look({ a: ["one", "two"], b: ["one"] })).toBe("b does not have them yet");
    expect(await look({ a: ["one", "two"], b: new Error("no answer") })).toBe("b did not answer");
    expect(await look({ a: ["one", "two"], b: new Error("no answer") }, 31_000)).toBeNull();
  });

  test("asks over HTTPS only where no nameserver can be reached, and not before the records can be out", async () => {
    const none = { a: new Error("port 53 is blocked") };
    expect(await look(none, 5_000, ["one", "two"])).toBe("a did not answer");
    expect(await look(none, 31_000, ["one", "two"])).toBeNull();
    expect(await look(none, 31_000, ["one"])).toBe("public DNS does not have them yet");
    expect(await look(none, 31_000)).toBe("no nameserver answered");
  });
});
