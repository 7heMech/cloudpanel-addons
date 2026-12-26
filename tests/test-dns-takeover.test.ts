import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeDnsAction, type DnsReply } from "../addons/dns/action";
import { DNS_VERBS } from "../addons/dns/verbs";
import { handle } from "../addons/dns/app/index";
import { dashboardContent } from "../addons/dns/app/views";
import type { PanelSite } from "../addons/dns/engine";
import { decisionKey } from "../addons/dns/takeover";
import { appRequest } from "./app-request";
import { FakeCloudflare, FakeMailcow, MAILCOW_KEY, routed } from "./fixtures/dns-api";

const TOKEN = "cf-agency-token-0123456789abcdef";
const START = Date.parse("2026-10-18T10:00:00Z");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const site = (id: number, domain: string): PanelSite => ({ id, domain, type: "php", createdAt: START - 86_400_000, selfSigned: false, cloudflareOnly: false });

function setup(domains: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "dns-takeover-"));
  dirs.push(dir);
  writeFileSync(join(dir, "dns.conf"), "enabled");
  const cf = new FakeCloudflare();
  const agency = cf.account("Agency");
  cf.token(TOKEN, { owner: "user", accounts: [agency], zoneEdit: true });
  const sites = domains.map((domain, index) => site(index + 1, domain));
  const mc = new FakeMailcow();
  const fetch = routed(cf, mc);
  const env = {
    dir, cf, mc, agency, sites,
    unanswered: undefined as ((method: string, address: string) => boolean) | undefined,
    async act(verb: string, body?: unknown): Promise<DnsReply> {
      return await executeDnsAction([verb], {
        paths: {
          configFile: join(dir, "dns.conf"), stateDir: join(dir, "state"), smtpConfig: join(dir, "smtp.json"), lockFile: join(dir, "dns.lock"),
          panelTweaksConfig: join(dir, "panel-tweaks.conf"), panelTweaksFile: join(dir, "panel-tweaks.json"),
          panelDb: join(dir, "db.sq3"), rootUid: process.getuid!(), clpctl: "/bin/false",
        },
        processUid: 0, input: body === undefined ? undefined : JSON.stringify(body),
        fetch: async (address, init) => {
          if (env.unanswered?.(init?.method ?? "GET", String(address))) throw new TypeError("fetch failed");
          return fetch(address, init);
        },
        sites: () => sites, addresses: () => ({ ipv4: "203.0.113.10", ipv6: "2001:db8::10" }), now: () => START,
      }) as DnsReply;
    },
    connect: (): Promise<DnsReply> => env.act("save-connection", { token: TOKEN }),
    /** Keep as they are, answered from the page `seen` is. */
    async keep(domains: string[], seen?: DnsReply): Promise<DnsReply> {
      const { fit } = view(seen ?? await env.act("list"), domains[0]!);
      return env.act("keep-published", { domains, key: decisionKey(fit!, domains[0]!) });
    },
    async automatic(): Promise<DnsReply> {
      const { review } = await env.act("set-automatic", { automatic: true });
      return review ? env.act("confirm", { token: review.token }) : env.act("list");
    },
    /** A zone with what the Web profile writes, and `extra`. */
    web(zone: string, extra: Record<string, unknown>[] = [], without: (record: Record<string, unknown>) => boolean = () => false): void {
      if (!cf.zones.some((entry) => entry.name === zone)) cf.zone(zone, agency);
      const own = ["", "*."].flatMap((at) => [
        { type: "A", name: `${at}${zone}`, content: "203.0.113.10", proxied: true }, { type: "AAAA", name: `${at}${zone}`, content: "2001:db8::10", proxied: true },
      ]);
      for (const record of [...own.filter((entry) => !without(entry)), ...extra]) cf.record(zone, { ttl: 1, ...record });
    },
  };
  return env;
}

type Env = ReturnType<typeof setup>;

const google = (zone: string) => [
  { type: "MX", name: zone, content: "smtp.google.com", priority: 1 },
  { type: "TXT", name: zone, content: "v=spf1 include:_spf.google.com ~all" },
];
const noWildcard = (record: Record<string, unknown>) => String(record.name).startsWith("*.");
const view = (reply: DnsReply, domain: string) => reply.sites.find((entry) => entry.domain === domain)!;
const roles = (reply: DnsReply, domain: string) => [view(reply, domain).httpProfileId, view(reply, domain).mailProfileId];

describe("sites that already match when a provider is connected", () => {
  test("are taken over with nothing written, and Undo leaves them alone for good", async () => {
    const env = setup(["alder.example", "birch.example", "shop.alder.example", "cedar.example"]);
    env.web("alder.example", google("alder.example"));
    env.web("birch.example");
    env.cf.zone("cedar.example", env.agency);
    env.cf.record("cedar.example", { type: "A", name: "cedar.example", content: "198.51.100.24" });
    await env.connect();
    const state = await env.act("list");
    expect(roles(state, "alder.example")).toEqual(["web", "google"]);
    expect(roles(state, "birch.example")).toEqual(["web", null]);
    // The zone's wildcard gives it its address.
    expect(roles(state, "shop.alder.example")).toEqual(["web", null]);
    expect(view(state, "alder.example").plan).toMatchObject({ changes: [], problems: [], dmarc: "None" });
    expect(view(state, "cedar.example")).toMatchObject({ httpProfileId: null, fit: { state: "none", note: "Points to 198.51.100.24" } });
    expect(state.taken).toMatchObject({ sites: 3 });
    expect(env.cf.writes()).toEqual([]);

    // One given another role since keeps it.
    await env.act("assign", { domains: ["birch.example"], mailProfileId: "google" });
    const undone = await env.act("undo-takeover", {});
    expect(undone.notice).toContain("2 sites are not managed again. Their records stay as they are.");
    expect(undone.taken).toBeNull();
    expect(roles(undone, "birch.example")).toEqual(["web", "google"]);
    for (let n = 0; n < 2; n++) {
      const after = await env.act("check");
      expect(roles(after, "alder.example")).toEqual([null, null]);
      expect(view(after, "alder.example").fit).toBeUndefined();
    }
    await expect(env.act("undo-takeover", {})).rejects.toThrow("nothing left to undo");
    expect(env.cf.writes()).toEqual([]);
  });

  test("a site set to None before stays so, whichever way it lost its roles", async () => {
    const env = setup(["alder.example", "birch.example", "cedar.example", "dune.example"]);
    for (const zone of ["alder.example", "birch.example", "cedar.example", "dune.example"]) env.web(zone);
    // Before any provider: None chosen for one that has none, and one cleared after it had a role.
    await env.act("assign", { domains: ["alder.example"], httpProfileId: null, mailProfileId: null });
    await env.act("assign", { domains: ["birch.example"], httpProfileId: "web" });
    await env.act("assign", { domains: ["birch.example"], httpProfileId: null });
    await env.act("save-profile", { role: "http", name: "Other", records: [{ type: "A", name: "{domain}", content: "{ipv4}", proxied: true }] });
    await env.act("assign", { domains: ["cedar.example"], httpProfileId: "other" });
    await env.act("delete-profile", { id: "other" });
    await env.connect();
    const state = await env.act("check");
    for (const domain of ["alder.example", "birch.example", "cedar.example"]) {
      expect(roles(state, domain)).toEqual([null, null]);
      expect(view(state, domain).fit).toBeUndefined();
    }
    expect(roles(state, "dune.example")).toEqual(["web", null]);
    // Choosing a role in its row takes it back.
    expect(roles(await env.act("assign", { domains: ["alder.example"], httpProfileId: "web" }), "alder.example")).toEqual(["web", null]);
  });

  test("on an upgrade every site is only offered its profile", async () => {
    const env = setup(["alder.example", "birch.example"]);
    env.web("alder.example");
    env.web("birch.example");
    await env.connect();
    await env.act("undo-takeover", {});
    // What a release before this one leaves: a policy and a connection, and nothing on these sites.
    rmSync(join(env.dir, "state", "takeover.json"));
    const state = await env.act("check");
    for (const domain of ["alder.example", "birch.example"]) {
      expect(roles(state, domain)).toEqual([null, null]);
      expect(view(state, domain).fit).toMatchObject({ state: "match", http: "web", title: "Web, every record matches", changes: [] });
    }
    expect(state.taken).toBeNull();
    const left = await env.act("leave-unmanaged", { domains: ["alder.example"] });
    expect(view(left, "alder.example").fit).toBeUndefined();
    expect(roles(await env.act("assign", { domains: ["birch.example"], httpProfileId: "web" }), "birch.example")).toEqual(["web", null]);
  });

  test.each([
    ["with the provider removed at the update", ["policy", "status"]],
    ["with a policy alone", ["policy"]],
    ["with a check but no policy", ["status"]],
  ])("an install used before is only offered them, %s", async (_name, left) => {
    const env = setup(["alder.example"]);
    env.web("alder.example");
    const { connections } = await env.connect();
    await env.act("undo-takeover", {});
    await env.act("remove-connection", { id: connections[0]!.id });
    for (const file of ["policy", "status", "takeover"]) if (!left.includes(file)) rmSync(join(env.dir, "state", `${file}.json`));
    await env.act("check");
    await env.connect();
    const state = await env.act("check");
    expect(view(state, "alder.example")).toMatchObject({ httpProfileId: null, fit: { state: "match", http: "web" } });
    expect(state.taken).toBeNull();
  });

  test("a site made again under a name is a new site to all that was decided", async () => {
    const env = setup(["alder.example", "birch.example", "cedar.example"]);
    for (const zone of ["alder.example", "birch.example"]) env.web(zone);
    env.web("cedar.example", [], noWildcard);
    await env.connect();
    await env.act("leave-unmanaged", { domains: ["cedar.example"] });
    expect(view(await env.act("list"), "cedar.example").fit).toBeUndefined();
    // Deleted and made again between two looks, so no look sees the name gone.
    env.sites[0] = site(11, "alder.example");
    env.sites[2] = site(13, "cedar.example");
    await env.act("assign", { domains: ["alder.example"], httpProfileId: "web" });
    const undone = await env.act("undo-takeover", {});
    expect(undone.notice).toBe("1 site is not managed again. Their records stay as they are.");
    expect(roles(undone, "alder.example")).toEqual(["web", null]);
    expect(roles(undone, "birch.example")).toEqual([null, null]);
    expect(view(await env.act("check"), "cedar.example").fit).toMatchObject({ state: "near" });
    // The same for one a look did see gone.
    const birch = env.sites.splice(1, 1)[0]!;
    await env.act("check");
    env.sites.push({ ...birch, id: 12 });
    expect(view(await env.act("check"), "birch.example")).toMatchObject({ httpProfileId: null, fit: { state: "match" } });
  });

  test.each([
    ["other ids after a restore, once connected", true, (env: Env) => { env.sites.forEach((entry, index) => { env.sites[index] = { ...entry, id: entry.id + 50 }; }); }, true],
    ["other ids after a restore, never connected", false, (env: Env) => { env.sites.forEach((entry, index) => { env.sites[index] = { ...entry, id: entry.id + 50 }; }); }, true],
    ["a read without it, once connected", true, (env: Env) => env.sites.splice(0, 1), false],
    ["a read without it, never connected", false, (env: Env) => env.sites.splice(0, 1), false],
    ["a new name, once connected", true, (env: Env) => { env.sites[0] = { ...env.sites[0]!, domain: "renamed.example" }; }, true],
    ["a new name, never connected", false, (env: Env) => { env.sites[0] = { ...env.sites[0]!, domain: "renamed.example" }; }, true],
  ])("a site left unmanaged is not taken over on connecting after %s", async (_name, before, change, asked) => {
    const env = setup(["alder.example", "birch.example"]);
    for (const zone of ["alder.example", "birch.example", "renamed.example"]) env.web(zone);
    if (before) {
      const { connections } = await env.connect();
      await env.act("undo-takeover", {});
      await env.act("remove-connection", { id: connections[0]!.id });
    } else await env.act("assign", { domains: ["alder.example", "birch.example"], httpProfileId: null, mailProfileId: null });
    const alder = env.sites[0]!;
    change(env);
    await env.act("check");
    if (!env.sites.some((entry) => entry.id === alder.id || entry.domain === alder.domain)) env.sites.unshift(alder);
    await env.connect();
    const state = await env.act("check");
    expect(state.taken).toBeNull();
    const { domain } = env.sites[0]!;
    expect(roles(state, domain)).toEqual([null, null]);
    expect(view(state, domain).fit?.state).toBe(asked ? "match" : undefined);
    expect(env.cf.writes()).toEqual([]);
  });

  test("a site that had a role is not taken over again when an older release cleared it", async () => {
    const env = setup(["alder.example", "birch.example"]);
    env.web("alder.example");
    await env.act("assign", { domains: ["birch.example"], httpProfileId: "web" });
    env.web("birch.example");
    await env.connect();
    expect(roles(await env.act("list"), "alder.example")).toEqual(["web", null]);
    const file = join(env.dir, "state", "policy.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), assignments: {} }));
    const state = await env.act("check");
    for (const domain of ["alder.example", "birch.example"]) expect(view(state, domain)).toMatchObject({ httpProfileId: null, fit: { state: "match" } });
  });

  test("an install set up before it had sites takes over those there when a provider is connected", async () => {
    const env = setup([]);
    await env.act("set-automatic", { automatic: true });
    env.sites.push(site(1, "alder.example"));
    env.web("alder.example");
    expect(roles(await env.connect(), "alder.example")).toEqual(["web", null]);
  });

  test("a first visit with Cloudflare already connected in Firewall takes them over", async () => {
    const env = setup(["alder.example"]);
    env.web("alder.example");
    await env.connect();
    for (const file of ["policy", "takeover", "status"]) rmSync(join(env.dir, "state", `${file}.json`), { force: true });
    const state = await env.act("check");
    expect(state.connections).toHaveLength(1);
    expect(roles(state, "alder.example")).toEqual(["web", null]);
  });

  test("a site made later is offered, not taken over, and its records changing to match does not change that", async () => {
    const env = setup(["alder.example", "birch.example"]);
    env.web("alder.example");
    env.web("birch.example", [], noWildcard);
    env.web("late.example");
    await env.connect();
    env.sites.push(site(9, "late.example"));
    let state = await env.act("check");
    expect(view(state, "late.example")).toMatchObject({ httpProfileId: null, fit: { state: "match" } });
    expect(view(state, "birch.example").fit).toMatchObject({ state: "near", title: "Web, but no wildcard record" });
    for (const [type, content] of [["A", "203.0.113.10"], ["AAAA", "2001:db8::10"]]) env.cf.record("birch.example", { type, name: "*.birch.example", content, proxied: true });
    state = await env.act("check");
    expect(view(state, "birch.example")).toMatchObject({ httpProfileId: null, fit: { state: "match" } });
  });

  test("a zone that could not be read is taken over once it can be", async () => {
    const env = setup(["alder.example", "birch.example"]);
    env.web("alder.example");
    env.web("birch.example");
    const zone = env.cf.zones.find((entry) => entry.name === "birch.example")!.id;
    env.unanswered = (method, address) => method === "GET" && address.includes(`${zone}/dns_records`);
    await env.connect();
    let state = await env.act("list");
    expect(roles(state, "alder.example")).toEqual(["web", null]);
    expect(view(state, "birch.example").fit).toBeUndefined();
    env.unanswered = undefined;
    state = await env.act("check");
    expect(roles(state, "birch.example")).toEqual(["web", null]);
    expect(state.taken).toMatchObject({ sites: 2 });
  });

  test("a zone in two connections, one still pending and one in none are said so and left open", async () => {
    const env = setup(["twice.example", "pending.example", "absent.example"]);
    const church = env.cf.account("Church");
    env.cf.token("cf-church-token-0123456789abcdef", { owner: "user", accounts: [church] });
    env.web("twice.example");
    env.cf.zone("twice.example", church);
    env.cf.zone("pending.example", env.agency, "pending");
    env.web("pending.example");
    await env.act("save-connection", { token: "cf-church-token-0123456789abcdef" });
    const state = await env.connect();
    const notes = () => env.sites.map(({ domain }) => view(state, domain).fit?.note);
    expect(notes()).toEqual(["In more than one connection", "Zone pending", "Not in Cloudflare"]);
    expect(state.taken).toBeNull();
    env.cf.zones.find((entry) => entry.name === "pending.example")!.status = "active";
    expect(roles(await env.act("check"), "pending.example")).toEqual(["web", null]);
  });

  test("in Automatic a later edit is put back, and nothing is written by taking over", async () => {
    const env = setup(["alder.example"]);
    await env.act("set-automatic", { automatic: true });
    env.web("alder.example");
    const state = await env.connect();
    expect(state.automatic).toBe(true);
    expect((await env.act("check")).sites[0]!.httpProfileId).toBe("web");
    expect(env.cf.writes()).toEqual([]);
    env.cf.recordsOf("alder.example")[0]!.content = "198.51.100.4";
    await env.act("check");
    expect(env.cf.recordsOf("alder.example").find((record) => record.type === "A" && record.name === "alder.example")!.content).toBe("203.0.113.10");
  });

  test("a subdomain served elsewhere is left alone though its zone's wildcard points here", async () => {
    const env = setup(["alder.example", "tunnel.alder.example", "other.alder.example", "own.alder.example", "shop.alder.example"]);
    env.web("alder.example", [
      { type: "CNAME", name: "tunnel.alder.example", content: "deadbeef.cfargotunnel.com", proxied: true },
      { type: "A", name: "other.alder.example", content: "198.51.100.4", proxied: true },
      { type: "A", name: "own.alder.example", content: "203.0.113.10", proxied: true },
    ]);
    await env.connect();
    const state = await env.act("check");
    expect(view(state, "tunnel.alder.example")).toMatchObject({ httpProfileId: null, fit: { state: "none", http: null, changes: [], note: "Points to deadbeef.cfargotunnel.com" } });
    expect(view(state, "other.alder.example")).toMatchObject({ httpProfileId: null, fit: { state: "none", http: null, changes: [], note: "Points to 198.51.100.4" } });
    // One with a record of its own that points here is only untidy.
    expect(view(state, "own.alder.example").fit).toMatchObject({ state: "near", http: "web" });
    expect(roles(state, "shop.alder.example")).toEqual(["web", null]);
  });

  test.each([
    ["A", "198.51.100.4"], ["AAAA", "2001:db8:ffff::4"], ["CNAME", "deadbeef.cfargotunnel.com"],
  ])("a site whose own %s points elsewhere is left alone though its wildcard points here", async (type, content) => {
    const env = setup(["alder.example", "deep.birch.example", "cedar.example"]);
    const own = (name: string) => (record: Record<string, unknown>) => record.name === name;
    env.web("alder.example", [{ type, name: "alder.example", content, proxied: true }, ...google("alder.example")], own("alder.example"));
    env.web("birch.example", [
      { type, name: "deep.birch.example", content, proxied: true }, { type: "A", name: "*.deep.birch.example", content: "203.0.113.10", proxied: true },
    ]);
    // One address here and one missing is still served here.
    env.web("cedar.example", [], (record) => record.name === "cedar.example" && record.type === "AAAA");
    await env.connect();
    const state = await env.act("check");
    for (const domain of ["alder.example", "deep.birch.example"]) {
      expect(view(state, domain)).toMatchObject({ httpProfileId: null, mailProfileId: null, fit: { state: "none", http: null, mail: null, changes: [], note: `Points to ${content}` } });
    }
    expect(view(state, "cedar.example").fit).toMatchObject({ state: "near", http: "web" });
    expect(state.taken).toBeNull();
  });

  test("Undo leaves a role given by hand, also when it is the one DNS gave", async () => {
    const env = setup(["alder.example", "birch.example"]);
    for (const zone of ["alder.example", "birch.example"]) env.web(zone);
    await env.connect();
    await env.act("assign", { domains: ["alder.example"], httpProfileId: null });
    const again = await env.act("assign", { domains: ["alder.example"], httpProfileId: "web" });
    expect(again.taken).toMatchObject({ sites: 1 });
    const undone = await env.act("undo-takeover", {});
    expect(roles(undone, "alder.example")).toEqual(["web", null]);
    expect(roles(undone, "birch.example")).toEqual([null, null]);
  });

  test("what DNS took over or saw with a role is remembered while a read lacks the site", async () => {
    const taken = setup(["alder.example", "birch.example"]);
    taken.web("alder.example");
    await taken.connect();
    const [alder] = taken.sites.splice(0, 1);
    await taken.act("leave-unmanaged", { domains: ["birch.example"] });
    taken.sites.unshift(alder!);
    expect(roles(await taken.act("undo-takeover", {}), "alder.example")).toEqual([null, null]);

    const offered = setup(["alder.example", "birch.example"]);
    offered.web("alder.example");
    await offered.act("assign", { domains: ["alder.example"], httpProfileId: "web" });
    const [gone] = offered.sites.splice(0, 1);
    await offered.act("leave-unmanaged", { domains: ["birch.example"] });
    offered.sites.unshift(gone!);
    const file = join(offered.dir, "state", "policy.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), assignments: {} }));
    await offered.connect();
    expect(view(await offered.act("check"), "alder.example")).toMatchObject({ httpProfileId: null, fit: { state: "match" } });
  });

  test("a damaged list of decisions breaks no page and gives no site a role", async () => {
    const env = setup(["alder.example", "birch.example"]);
    env.web("alder.example");
    await env.connect();
    await env.act("undo-takeover", {});
    await env.act("assign", { domains: ["birch.example"], httpProfileId: "web" });
    const file = join(env.dir, "state", "takeover.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    for (const damaged of [{}, [], "text", { ...saved, sites: [1] }, { ...saved, sites: null }, { ...saved, taken: { at: "2026-10-18T10:00:00Z", sites: { "birch.example": null } } }]) {
      await env.act("remove-connection", { id: (await env.act("list")).connections[0]!.id });
      writeFileSync(file, JSON.stringify(damaged));
      expect(roles(await env.act("list"), "alder.example")).toEqual([null, null]);
      await env.connect();
      const state = await env.act("check");
      expect(roles(state, "alder.example")).toEqual([null, null]);
      expect(state.taken).toBeNull();
    }
  });

  test("a provider counts as connected from the moment it is saved", async () => {
    const env = setup(["alder.example"]);
    await env.connect();
    expect(JSON.parse(readFileSync(join(env.dir, "state", "takeover.json"), "utf8")).connected).toBe(true);
  });

  test("a parked mail record or DMARC alone does not make a site anyone's", async () => {
    const env = setup(["alder.example"]);
    env.cf.zone("alder.example", env.agency);
    env.cf.record("alder.example", { type: "A", name: "alder.example", content: "198.51.100.4" });
    for (const record of [...google("alder.example"), { type: "TXT", name: "_dmarc.alder.example", content: "v=DMARC1; p=none" }]) env.cf.record("alder.example", record);
    await env.connect();
    expect(view(await env.act("check"), "alder.example")).toMatchObject({ httpProfileId: null, mailProfileId: null, fit: { state: "none", http: null, mail: null } });
  });
});

describe("keeping sites as they are published", () => {
  const nearby = async () => {
    const env = setup(["alder.example", "birch.example"]);
    for (const zone of ["alder.example", "birch.example"]) env.web(zone, google(zone), noWildcard);
    await env.connect();
    await env.act("check");
    return env;
  };

  test("saves one new profile for them, and writes nothing in either mode", async () => {
    const env = await nearby();
    const reply = await env.keep(["alder.example", "birch.example"]);
    expect(reply.notice).toBe("2 sites kept as published, with the new profile Web, no wildcard record.");
    const made = reply.profiles.find((profile) => profile.name === "Web, no wildcard record")!;
    expect(made.records.map((row) => `${row.type} ${row.name} ${row.content}`)).toEqual(["A {domain} {ipv4}", "AAAA {domain} {ipv6}"]);
    for (const domain of ["alder.example", "birch.example"]) {
      expect(roles(reply, domain)).toEqual([made.id, "google"]);
      expect(view(reply, domain).plan).toMatchObject({ changes: [], problems: [] });
    }
    await env.automatic();
    await env.act("check");
    expect(env.cf.writes()).toEqual([]);
  });

  test("stops when a site changed since it was compared, and changes nothing", async () => {
    const env = await nearby();
    env.cf.recordsOf("birch.example").find((record) => record.type === "A")!.content = "198.51.100.4";
    const before = readFileSync(join(env.dir, "state", "policy.json"), "utf8");
    await expect(env.keep(["alder.example", "birch.example"])).rejects.toThrow("changed since the last check");
    expect(readFileSync(join(env.dir, "state", "policy.json"), "utf8")).toBe(before);
    expect(env.cf.writes()).toEqual([]);
  });

  test.each([["one site", ["alder.example"]], ["a group that changed alike", ["alder.example", "birch.example"]]])("stops for %s with records the page never showed", async (_name, domains) => {
    const env = await nearby();
    const seen = await env.act("list");
    for (const domain of domains) env.cf.record(domain, { type: "MX", name: domain, content: "mx.other.example", priority: 5, ttl: 1 });
    await expect(env.keep(domains, seen)).rejects.toThrow("changed since the last check");
    // A check since then does not make the older page's answer good.
    await env.act("check");
    await expect(env.keep(domains, seen)).rejects.toThrow("changed since the last check");
    await expect(env.act("keep-published", { domains })).rejects.toThrow("changed since the last check");
    expect((await env.keep(domains)).notice).toContain("kept as published");
    expect(env.cf.writes()).toEqual([]);
  });

  test("keeps a DMARC record that says the same with other spacing and TTL", async () => {
    const env = setup(["alder.example"]);
    const mail = (await env.act("list")).profiles.find((profile) => profile.id === "google")!;
    await env.act("save-profile", { ...mail, replaceDmarc: true, records: [...mail.records, { type: "TXT", name: "_dmarc.{domain}", content: "v=DMARC1; p=none", proxied: false, ttl: 1, priority: null, apexOnly: true }] });
    env.web("alder.example", [...google("alder.example"), { type: "TXT", name: "_dmarc.alder.example", content: "v=DMARC1;p=none", ttl: 300 }]);
    await env.connect();
    expect(view(await env.act("list"), "alder.example").fit).toMatchObject({ state: "near", mail: "google" });
    const reply = await env.keep(["alder.example"]);
    expect(view(reply, "alder.example").plan).toMatchObject({ changes: [], problems: [] });
    expect(reply.profiles.find((profile) => profile.id === view(reply, "alder.example").mailProfileId)!.records.find((row) => row.name === "_dmarc.{domain}"))
      .toMatchObject({ content: "v=DMARC1;p=none", ttl: 300 });
    expect(env.cf.writes()).toEqual([]);
  });

  test("is not offered where only Mailcow is missing the site", async () => {
    const env = setup(["alder.example"]);
    env.mc.domains.add("relay.example");
    env.mc.key("relay.example", "dkim");
    env.mc.mailboxes.set("relay@relay.example", { sender_acl: ["@relay.example"] });
    await env.act("save-mailcow", {
      url: "https://mail.relay.example", key: MAILCOW_KEY, host: "mail.relay.example",
      dkimSource: "relay.example", dkimSelector: "dkim", dkimBits: 2048, sharedMailbox: "relay@relay.example",
    });
    env.web("alder.example", [
      { type: "MX", name: "alder.example", content: "mail.relay.example", priority: 10 }, { type: "TXT", name: "alder.example", content: "v=spf1 mx ~all" },
      { type: "CNAME", name: "autodiscover.alder.example", content: "mail.relay.example" }, { type: "CNAME", name: "autoconfig.alder.example", content: "mail.relay.example" },
      { type: "CNAME", name: "webmail.alder.example", content: "mail.relay.example", proxied: true },
      { type: "SRV", name: "_autodiscover._tcp.alder.example", content: "0 443 mail.relay.example", priority: 0 },
    ]);
    await env.connect();
    const state = await env.act("check");
    expect(view(state, "alder.example").fit).toMatchObject({ state: "near", http: "web", mail: "mailcow", title: "Web and Mailcow, but Mailcow is not set up for it" });
    const html = dashboardContent(state);
    expect(html).toContain("dnsDecide(this, 'use')");
    expect(html).not.toContain("dnsDecide(this, 'keep')");
  });

  test("keeps changed mail records with their own values", async () => {
    const env = setup(["alder.example"]);
    env.web("alder.example", [
      { type: "MX", name: "alder.example", content: "aspmx.l.google.com", priority: 1 }, { type: "MX", name: "alder.example", content: "alt1.aspmx.l.google.com", priority: 5 },
      { type: "TXT", name: "alder.example", content: "v=spf1 include:_spf.google.com ~all", ttl: 300 },
    ]);
    await env.connect();
    const fit = view(await env.act("list"), "alder.example").fit!;
    expect(fit).toMatchObject({ state: "near", http: "web", mail: "google" });
    const reply = await env.keep(["alder.example"]);
    expect(view(reply, "alder.example").plan).toMatchObject({ changes: [], problems: [] });
    await env.automatic();
    expect(env.cf.writes()).toEqual([]);
  });
});

test("only an administrator reaches what decides about sites, and the web cannot call it otherwise", async () => {
  for (const verb of ["undo-takeover", "dismiss-takeover", "leave-unmanaged", "keep-published"] as const) expect(DNS_VERBS[verb].web).toBe("admin");
  for (const path of ["/api/takeover/undo", "/api/takeover/dismiss", "/api/sites/leave", "/api/sites/keep"]) {
    for (const role of ["ROLE_USER", "ROLE_SITE_MANAGER"]) {
      const response = await handle(appRequest(path, "POST", { domains: ["example.com"] }), path, undefined, undefined, { user: "bob", roles: [role] });
      expect(response.status).toBe(403);
    }
  }
});

describe("the page", () => {
  const page = async () => {
    const env = setup(["alder.example", "birch.example", "cedar.example", "dune.example"]);
    env.web("alder.example", google("alder.example"));
    for (const zone of ["birch.example", "cedar.example"]) env.web(zone, [], noWildcard);
    await env.connect();
    return { env, html: dashboardContent(await env.act("check")) };
  };

  test("groups the sites to decide on by what sets them apart, and shows no checkbox", async () => {
    const { env, html } = await page();
    expect(html).toContain("<strong>DNS took over 1 site.</strong>");
    expect(html.match(/<details class="dns-group"/g)).toHaveLength(1);
    expect(html).toContain("<strong>Web, but no wildcard record</strong>");
    expect(html).toContain("birch.example, cedar.example");
    expect(html).toContain("A *.{domain}");
    expect(html).toContain('<span class="badge tone-muted">To decide</span>');
    expect(html).toContain('<span class="badge tone-muted">Not managed</span><span class="hint dns-clamp" title="Not in Cloudflare">');
    expect(html.match(/<input class="site-checkbox (?!visually-hidden)/g)).toBeNull();
    const decided = dashboardContent(await env.act("leave-unmanaged", { domains: ["birch.example", "cedar.example"] }));
    expect(decided).not.toContain("dns-group");
    expect(dashboardContent(await env.act("dismiss-takeover", {}))).not.toContain("DNS took over");
  });

  test("a changed profile takes back what was said of it until the next check", async () => {
    const { env } = await page();
    const web = (await env.act("list")).profiles.find((profile) => profile.id === "web")!;
    const saved = await env.act("save-profile", { ...web, records: web.records.filter((row) => !row.name.startsWith("*.")) });
    expect(view(saved, "birch.example").fit).toBeUndefined();
    expect(view(await env.act("check"), "birch.example").fit).toMatchObject({ state: "match" });
  });
});
