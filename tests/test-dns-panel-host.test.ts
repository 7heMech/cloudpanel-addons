import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeDnsAction, type DnsReply, type PanelHostHelper } from "../addons/dns/action";
import { DNS_ADDON } from "../addons/dns/addon";
import { DnsRun, PANEL_PROFILE_ID, panelProfile, type PanelSite } from "../addons/dns/engine";
import { parsePolicy } from "../addons/dns/model";
import { seededPolicy } from "../addons/dns/presets";
import { dashboardContent } from "../addons/dns/app/views";
import { issuedFor } from "../lib/panel-custom-domain";
import { foundRedirect, redirectRuleState } from "../addons/redirects/rules";
import { parseRedirect } from "../addons/redirects/model";
import type { CfRuleset } from "../lib/cloudflare/api";
import { EMPTY_EDGE_DEFAULTS, planZoneEdge } from "../lib/cloudflare/edge";
import { FakeCloudflare, FakeMailcow, hexId, policy, routed } from "./fixtures/dns-api";

const TOKEN = "cf-agency-token-0123456789abcdef";
const CONFIG = "http_config_settings";
const REDIRECT = "http_request_dynamic_redirect";
const START = Date.parse("2026-10-18T10:00:00Z");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function site(id: number, domain: string): PanelSite {
  return { id, domain, type: "php", createdAt: START - 86_400_000, selfSigned: false, cloudflareOnly: false };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "dns-panel-host-"));
  dirs.push(dir);
  writeFileSync(join(dir, "dns.conf"), "enabled");
  const cf = new FakeCloudflare();
  const agency = cf.account("Agency");
  cf.token(TOKEN, { owner: "user", accounts: [agency], zoneEdit: true });
  cf.zone("example.com", agency);
  const sites: PanelSite[] = [site(1, "shop.example.com")];
  const custom: { current: { name: string; issued: boolean } | undefined } = { current: undefined };
  const mailcow = new FakeMailcow();
  const options = {
    paths: { configFile: join(dir, "dns.conf"), stateDir: join(dir, "state"), smtpConfig: join(dir, "smtp.json"), lockFile: join(dir, "dns.lock"), panelDb: join(dir, "db.sq3"), rootUid: process.getuid!(), clpctl: "/bin/false" },
    processUid: 0,
    fetch: routed(cf, mailcow),
    sites: () => sites,
    addresses: (): { ipv4: string | null; ipv6: string | null } => ({ ipv4: "203.0.113.10", ipv6: "2001:db8::10" }),
    customDomain: () => custom.current,
    now: () => env.time,
  };
  const env = {
    time: START,
    dir, cf, mailcow, sites, custom, options,
    act: async <T = DnsReply>(verb: string, body?: unknown): Promise<T> =>
      await executeDnsAction([verb], { ...options, input: body === undefined ? undefined : JSON.stringify(body) }) as T,
    /** Applies a change, through its review when it asks for one. */
    async apply(verb: string, body: unknown): Promise<DnsReply> {
      const reply = await env.act(verb, body);
      return reply.review ? env.act("confirm", { token: reply.review.token }) : reply;
    },
    async automatic(): Promise<DnsReply> {
      await env.act("save-connection", { token: TOKEN });
      return env.apply("set-automatic", { automatic: true });
    },
    /** Cloudflare refuses the token the SSL exception, so the name is unproxied until the certificate is there. */
    unprotected(): void { cf.deniedPhases.add(CONFIG); },
    rules: (phase: string) => (cf.rulesets.get(`${cf.zones[0]!.id}:${phase}`)?.rules ?? []) as { id: string; ref: string; expression: string; enabled: boolean; action_parameters: unknown }[],
    records: () => cf.recordsOf("example.com").map((record) => `${record.type} ${record.name} ${record.content}${record.proxied ? " proxied" : ""}`).sort(),
  };
  return env;
}

describe("the panel hostname", () => {
  test("is kept in the policy, and a bad name is refused", () => {
    expect(seededPolicy().panelHost).toBeNull();
    expect(parsePolicy({ ...seededPolicy(), panelHost: "Panel.Example.com" }).panelHost).toBe("panel.example.com");
    expect(parsePolicy({ ...seededPolicy(), panelHost: undefined }).panelHost).toBeNull();
    expect(() => parsePolicy({ ...seededPolicy(), panelHost: "not a name" })).toThrow();
  });

  test("its profile points the name here", () => {
    const grey = panelProfile();
    expect(grey.id).toBe(PANEL_PROFILE_ID);
    expect(grey.records.map((row) => `${row.type} ${row.name} ${row.content} ${row.proxied}`)).toEqual(["A {domain} {ipv4} false", "AAAA {domain} {ipv6} false"]);
  });

  test("is planned beside the sites, and waits while a site has its name", () => {
    const base = { secrets: { cloudflare: {}, mailcowKey: "" }, addresses: { ipv4: "203.0.113.10", ipv6: null }, backoff: { cloudflare: 0, mailcow: 0 } };
    const policy = { ...seededPolicy(), panelHost: "panel.example.com" };
    const entries = (sites: PanelSite[], extra = {}) => new DnsRun({ ...base, policy: { ...policy, ...extra }, sites }).entries.map((entry) => `${entry.type} ${entry.domain}`);
    expect(entries([site(1, "shop.example.com")])).toEqual(["php shop.example.com", "panel panel.example.com"]);
    expect(entries([site(1, "panel.example.com")])).toEqual(["php panel.example.com"]);
  });

  test("without the SSL exception is written unproxied, then proxied once CloudPanel serves an issued certificate for it", async () => {
    const env = setup();
    env.unprotected();
    await env.automatic();
    const saved = await env.apply("set-panel-host", { name: "panel.example.com" });
    expect(saved.panelHost).toMatchObject({ name: "panel.example.com", problem: null, customDomain: null });
    expect(env.records()).toEqual(["A panel.example.com 203.0.113.10", "AAAA panel.example.com 2001:db8::10"]);
    const zone = env.cf.zones[0]!;
    expect(env.cf.rulesets.get(`${zone.id}:http_config_settings`)).toBeUndefined();
    expect(saved.panelHost!.plan!.certificateNames).toEqual([]);
    expect(dashboardContent(saved)).toContain("Next: enter panel.example.com under");

    // CloudPanel has the name but is still on its placeholder certificate.
    env.custom.current = { name: "panel.example.com", issued: false };
    expect(await DNS_ADDON.certificates!.run(env.options)).toBeNull();
    expect(env.records()).toEqual(["A panel.example.com 203.0.113.10", "AAAA panel.example.com 2001:db8::10"]);

    env.custom.current = { name: "panel.example.com", issued: true };
    expect(await DNS_ADDON.certificates!.run(env.options)).toBe("panel.example.com is proxied through Cloudflare");
    expect(env.records()).toEqual(["A panel.example.com 203.0.113.10 proxied", "AAAA panel.example.com 2001:db8::10 proxied"]);
    const state = await env.act("list");
    expect(state.panelHost).toMatchObject({ plan: { proxied: "record" }, customDomain: { name: "panel.example.com", issued: true } });
    expect(state.log.filter((line) => line.cause === "Panel certificate").map((line) => line.subject).sort()).toEqual(["A panel.example.com", "AAAA panel.example.com"]);

    // A renewal changes nothing, and does not reach Cloudflare.
    const calls = env.cf.calls.length;
    expect(await DNS_ADDON.certificates!.run(env.options)).toBeNull();
    expect(env.cf.calls.length).toBe(calls);
  });

  describe("a proxy that is on without a valid certificate", () => {
    const NAME = "panel.example.com";
    const PROXIED = ["A panel.example.com 203.0.113.10 proxied", "AAAA panel.example.com 2001:db8::10 proxied"];
    const GREY = ["A panel.example.com 203.0.113.10", "AAAA panel.example.com 2001:db8::10"];
    const proxyByHand = (env: ReturnType<typeof setup>, on = true, type?: string) => {
      for (const record of env.cf.recordsOf("example.com")) if (record.name === NAME && (!type || record.type === type)) record.proxied = on;
    };
    /** The name is written, and CloudPanel uses it on its placeholder certificate. */
    const waiting = async () => {
      const env = setup();
      env.unprotected();
      await env.automatic();
      await env.apply("set-panel-host", { name: NAME });
      env.custom.current = { name: NAME, issued: false };
      await env.act("check");
      return env;
    };
    const card = (state: DnsReply) => /<p class="dns-panel-host-next">(.*?)<\/p>/.exec(dashboardContent(state))![1]!;
    /** Whether a further check leaves everything as it is. */
    const settled = async (env: ReturnType<typeof setup>) => {
      const before = env.cf.writes().length;
      await env.act("check");
      return env.cf.writes().length === before;
    };

    test("turned on by hand, survives checks and a new server address", async () => {
      const env = await waiting();
      proxyByHand(env);
      const writes = env.cf.writes().length;
      await env.act("check");
      expect(env.records()).toEqual(PROXIED);
      await env.act("check");
      expect(env.cf.writes().length).toBe(writes);
      env.options.addresses = () => ({ ipv4: "203.0.113.99", ipv6: "2001:db8::10" });
      await env.act("check");
      expect(env.records()).toEqual(["A panel.example.com 203.0.113.99 proxied", "AAAA panel.example.com 2001:db8::10 proxied"]);
      expect(await settled(env)).toBe(true);
    });

    test("on one of the two addresses, covers both", async () => {
      const env = await waiting();
      proxyByHand(env, true, "AAAA");
      await env.act("check");
      expect(env.records()).toEqual(PROXIED);
      expect(await settled(env)).toBe(true);
    });

    test("turned on by DNS, stays when the certificate lapses", async () => {
      const env = await waiting();
      env.custom.current = { name: NAME, issued: true };
      expect(await DNS_ADDON.certificates!.run(env.options)).toBe(`${NAME} is proxied through Cloudflare`);
      env.custom.current = { name: NAME, issued: false };
      // With the proxy on, a certificate CloudPanel writes reaches nothing at Cloudflare.
      const calls = env.cf.calls.length;
      expect(await DNS_ADDON.certificates!.run(env.options)).toBeNull();
      env.custom.current = { name: NAME, issued: true };
      expect(await DNS_ADDON.certificates!.run(env.options)).toBeNull();
      expect(env.cf.calls.length).toBe(calls);
      env.custom.current = { name: NAME, issued: false };
      expect(await settled(env)).toBe(true);
      expect(env.records()).toEqual(PROXIED);
    });

    test("is not claimed by the watcher when Cloudflare refuses the change", async () => {
      const env = await waiting();
      env.custom.current = { name: NAME, issued: true };
      const { fetch } = env.options;
      const refusing = { ...env.options, fetch: (async (url: string, init?: RequestInit) => init?.method && init.method !== "GET" && String(url).includes("/dns_records")
        ? Response.json({ success: false, errors: [{ code: 9999, message: "refused" }], result: null }, { status: 400 })
        : fetch(url as never, init as never)) as typeof fetch };
      expect(await DNS_ADDON.certificates!.run(refusing)).toBeNull();
      expect(env.records()).toEqual(GREY);
    });

    test("is adopted with a record that was already there, a CNAME included", async () => {
      for (const record of [{ type: "A", content: "203.0.113.10" }, { type: "CNAME", content: "example.com" }]) {
        const env = setup();
        env.cf.record("example.com", { ...record, name: NAME, proxied: true });
        await env.automatic();
        await env.apply("set-panel-host", { name: NAME });
        expect(env.records()).toEqual(PROXIED);
        expect(await settled(env)).toBe(true);
      }
    });

    test("beside a proxied wildcard, keeps its own record until the certificate comes", async () => {
      const env = setup();
      env.unprotected();
      env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
      env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
      await env.automatic();
      await env.apply("set-panel-host", { name: NAME });
      const own = () => env.records().filter((record) => record.includes(NAME));
      expect(own()).toEqual(GREY);
      proxyByHand(env);
      await env.act("check");
      expect(own()).toEqual(PROXIED);
      expect(await settled(env)).toBe(true);

      // Issued, the wildcard takes over; lapsed, it goes on without a record of its own.
      env.custom.current = { name: NAME, issued: true };
      await env.act("check");
      expect(own()).toEqual([]);
      env.custom.current = { name: NAME, issued: false };
      expect(await settled(env)).toBe(true);
      expect(own()).toEqual([]);

      // Saving Custom Domain again does not take the name out from behind the proxy.
      await env.apply("set-panel-host", { name: NAME, prepareOnly: true });
      expect(own()).toEqual([]);
    });

    test("of a wildcard, goes over to the name's own records when a TXT record below it ends the wildcard", async () => {
      const env = setup();
      env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
      env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
      env.custom.current = { name: NAME, issued: true };
      env.sites.push(site(2, `a.${NAME}`));
      await env.automatic();
      await env.apply("set-panel-host", { name: NAME });
      env.custom.current = { name: NAME, issued: false };
      await env.act("check");
      await executeDnsAction(["site-txt-add", `--domain=a.${NAME}`], { ...env.options, input: JSON.stringify({ name: `_verify.a.${NAME}`, content: "token=1" }) });
      expect(env.records().filter((record) => record.includes(` ${NAME} `))).toEqual(PROXIED);
    });

    test("is not turned off by preparing the name again, only by hand", async () => {
      const env = await waiting();
      proxyByHand(env);
      const review = (await env.act("set-panel-host", { name: NAME, prepareOnly: true })).review!;
      expect(review.sites[0]!.changes.map((change) => change.action)).toEqual(["note"]);
      await env.act("confirm", { token: review.token });
      expect(env.records()).toEqual(PROXIED);
      proxyByHand(env, false);
      expect(await settled(env)).toBe(true);
      expect(env.records()).toEqual(GREY);
    });

    test("is told apart on the page from one that waits", async () => {
      const env = await waiting();
      expect(card(await env.act("list"))).toBe("Waiting for CloudPanel's certificate. Shows this server&#x27;s address for now, and the certificate needs port 80 open: the Cloudflare token lacks Config Rules: Edit.");
      proxyByHand(env);
      const kept = card(await env.act("check"));
      expect(kept).toContain("Proxied, but CloudPanel has no valid certificate. To request one, save the name again under");
      expect(kept).toContain("Certificate checks can fail at Cloudflare: the Cloudflare token lacks Config Rules: Edit.");
      expect(kept).not.toContain("Waiting for");
    });

    test("through a Cloudflare Tunnel is not offered a way out that would change nothing", async () => {
      const env = setup();
      env.cf.record("example.com", { type: "CNAME", name: NAME, content: "0b0e7a5e-0000.cfargotunnel.com", proxied: true });
      env.custom.current = { name: NAME, issued: false };
      await env.automatic();
      await env.apply("set-panel-host", { name: NAME });
      const text = card(await env.act("check"));
      expect(text).toContain("Proxied, but CloudPanel has no valid certificate.");
      expect(text).not.toContain("port 80");
    });
  });

  describe("behind Cloudflare's proxy from the start", () => {
    const NAME = "panel.example.com";
    const PROXIED = ["A panel.example.com 203.0.113.10 proxied", "AAAA panel.example.com 2001:db8::10 proxied"];
    const GREY = ["A panel.example.com 203.0.113.10", "AAAA panel.example.com 2001:db8::10"];
    const CHECK = `http.host eq "${NAME}" and starts_with(http.request.uri.path, "/.well-known/acme-challenge/")`;
    const ZONE_WIDE = {
      id: hexId(), ref: "clp_fw_acme", action: "set_config", enabled: true, description: "",
      expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")', action_parameters: { ssl: "full" },
    };
    const foreign = (host: string, parameters: unknown, action = "set_config") =>
      ({ id: hexId(), ref: hexId(), action, enabled: true, description: "", expression: `http.host eq "${host}"`, action_parameters: parameters });
    type Env = ReturnType<typeof setup>;
    const put = (env: Env, phase: string, ...rules: Record<string, unknown>[]) =>
      env.cf.rulesets.set(`${env.cf.zones[0]!.id}:${phase}`, { id: hexId(), rules });
    const prepare = async (env: Env, name = NAME) => (await env.act("set-panel-host", { name, prepareOnly: true })).review!;
    const lines = (review: { sites: { changes: { action: string; subject: string; detail: string }[] }[] }) =>
      review.sites[0]!.changes.map(({ action, subject, detail }) => `${action} ${subject}: ${detail}`);
    const note = (review: Parameters<typeof lines>[0]) => lines(review).filter((line) => line.startsWith("note "));
    const connected = async () => {
      const env = setup();
      await env.act("save-connection", { token: TOKEN });
      return env;
    };

    test("the review shows the rules, then the proxied record, and they are written in that order for that name alone", async () => {
      const env = await connected();
      const review = await prepare(env);
      expect(lines(review)).toEqual([
        `create Config rule: Full SSL for Let's Encrypt at ${NAME}`, `create Redirect rule: HTTPS for Let's Encrypt at ${NAME}`,
        `create A ${NAME}: 203.0.113.10 · proxied`, `create AAAA ${NAME}: 2001:db8::10 · proxied`,
      ]);
      expect(env.cf.writes()).toEqual([]);
      const confirmed = await env.act("confirm", { token: review.token });
      expect(env.cf.writes().map(({ path }) => path.split("/").at(-1))).toEqual(["rulesets", "rulesets", "dns_records", "dns_records"]);
      expect(env.rules(CONFIG)).toMatchObject([{ action: "set_config", expression: `(${CHECK})`, action_parameters: { ssl: "full" } }]);
      expect(env.rules(REDIRECT)).toMatchObject([{
        action: "redirect", expression: `(not ssl and ${CHECK})`,
        action_parameters: { from_value: { status_code: 302, target_url: { expression: 'concat("https://", http.host, http.request.uri.path)' } } },
      }]);
      expect(env.records()).toEqual(PROXIED);
      // A fresh rule takes Cloudflare some seconds; with nothing written there is nothing to wait for.
      expect(confirmed.waitMs).toBeGreaterThan(0);
      env.time += 60_000;
      const again = await prepare(env);
      expect(lines(again)).toEqual([]);
      expect((await env.act("confirm", { token: again.token })).waitMs).toBeUndefined();
    });

    test("the certificate that comes then reaches nothing at Cloudflare", async () => {
      const env = setup();
      await env.automatic();
      await env.apply("set-panel-host", { name: NAME });
      env.custom.current = { name: NAME, issued: true };
      const calls = env.cf.calls.length;
      expect(await DNS_ADDON.certificates!.run(env.options)).toBeNull();
      expect(env.cf.calls.length).toBe(calls);
    });

    test("leaves the zone's other rules as they are, and stays after one that sets another SSL mode", async () => {
      const env = await connected();
      const strict = foreign("shop.example.com", { ssl: "strict" });
      const redirect = foreign("old.example.com", { from_value: { status_code: 301, target_url: { value: "https://example.com/" } } }, "redirect");
      put(env, CONFIG, strict);
      put(env, REDIRECT, redirect);
      await env.act("confirm", { token: (await prepare(env)).token });
      expect(env.rules(CONFIG).map(({ id }) => id)).toEqual([strict.id, expect.any(String)]);
      expect(env.rules(CONFIG)[0]).toEqual(strict);
      expect(env.rules(REDIRECT)[0]).toEqual(redirect);

      const later = foreign("*", { ssl: "flexible" });
      env.cf.rulesets.get(`${env.cf.zones[0]!.id}:${CONFIG}`)!.rules.push(later);
      const own = env.rules(CONFIG)[1]!.id;
      const moved = await prepare(env);
      expect(lines(moved)).toEqual([`update Config rule: Full SSL for Let's Encrypt at ${NAME}`]);
      await env.act("confirm", { token: moved.token });
      expect(env.rules(CONFIG).map(({ id }) => id)).toEqual([strict.id, later.id, own]);
      expect(lines(await prepare(env))).toEqual([]);
    });

    test("needs no SSL rule of its own beside Firewall's for the whole zone, unless a later one undoes that", async () => {
      const env = await connected();
      put(env, CONFIG, ZONE_WIDE);
      expect(lines(await prepare(env)).map((line) => line.split(":")[0])).not.toContain("create Config rule");
      put(env, CONFIG, { ...ZONE_WIDE, expression: ` ${ZONE_WIDE.expression.replace(", ", ",  ")}` });
      expect(lines(await prepare(env)).map((line) => line.split(":")[0])).not.toContain("create Config rule");
      put(env, CONFIG, ZONE_WIDE, foreign("*", { ssl: "strict" }));
      expect(lines(await prepare(env)).map((line) => line.split(":")[0])).toContain("create Config rule");
    });

    test("is neither a default of Firewall's nor a redirect of Redirects'", async () => {
      const env = await connected();
      await env.act("confirm", { token: (await prepare(env)).token });
      const config = { id: hexId(), rules: env.rules(CONFIG) as unknown as CfRuleset["rules"] };
      const edge = (acmeFullSsl: boolean) => planZoneEdge({ ...EMPTY_EDGE_DEFAULTS, acmeFullSsl }, { settings: {}, rulesets: { [CONFIG]: config } });
      expect(edge(true)).toMatchObject({ conflicts: [], changes: [{ action: "create" }] });
      expect(edge(false)).toMatchObject({ conflicts: [], changes: [], managedRules: [] });
      const redirects = { id: hexId(), rules: env.rules(REDIRECT) as unknown as CfRuleset["rules"] };
      expect(foundRedirect(redirects.rules[0]!, "example.com")).toBeNull();
      const wanted = parseRedirect({ source: NAME, target: "https://example.org", status: 301, keepPath: false, keepQuery: false });
      expect(redirectRuleState(redirects, wanted, [NAME])).toEqual({ state: "create" });
    });

    test("edited to match more than its own check, is seen by Firewall and Redirects like any other rule", async () => {
      const env = await connected();
      await env.act("confirm", { token: (await prepare(env)).token });
      const edited = (phase: string, change: object) => ({ id: hexId(), rules: [{ ...env.rules(phase)[0]!, ...change }] as unknown as CfRuleset["rules"] });
      const config = edited(CONFIG, { expression: "(true)", action_parameters: { ssl: "strict" } });
      config.rules.unshift(ZONE_WIDE);
      const settings = { settings: {}, rulesets: { [CONFIG]: config } };
      expect(planZoneEdge({ ...EMPTY_EDGE_DEFAULTS, acmeFullSsl: true }, settings).conflicts).not.toEqual([]);
      const redirects = edited(REDIRECT, { expression: `(http.host eq "${NAME}")` });
      const wanted = parseRedirect({ source: NAME, target: "https://example.org", status: 301, keepPath: false, keepQuery: false });
      expect(redirectRuleState(redirects, wanted, [NAME]).state).not.toBe("create");
    });

    test("a check puts a missing rule back in Automatic, and only shows it in Ask first", async () => {
      const env = setup();
      await env.automatic();
      await env.apply("set-panel-host", { name: NAME });
      env.cf.rulesets.clear();
      await env.act("check");
      expect(env.rules(CONFIG)).toHaveLength(1);
      expect(env.rules(REDIRECT)).toHaveLength(1);
      await env.act("set-automatic", { automatic: false });
      env.cf.rulesets.clear();
      const writes = env.cf.writes().length;
      const state = await env.act("check");
      expect(state.panelHost!.plan!.changes.map(({ subject }) => subject)).toEqual(["Config rule", "Redirect rule"]);
      expect(env.cf.writes()).toHaveLength(writes);
    });

    test("is covered by a proxied wildcard, with rules of its own", async () => {
      const env = await connected();
      env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
      env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
      await env.act("confirm", { token: (await prepare(env)).token });
      expect(env.records().filter((record) => record.includes(NAME))).toEqual([]);
      expect(env.rules(CONFIG)).toHaveLength(1);
      const removed = await env.act("set-panel-host", { name: null });
      expect(removed.orphans).toEqual([{ domain: NAME, zone: "example.com", records: 0, rules: 2 }]);
      expect(dashboardContent(removed)).toContain("<span>2 rules in example.com</span>");
    });

    test("its rules go as its records do: kept until an administrator removes them, and only while unchanged", async () => {
      const env = await connected();
      await env.act("confirm", { token: (await prepare(env)).token });
      const other = foreign("shop.example.com", { ssl: "strict" });
      env.cf.rulesets.get(`${env.cf.zones[0]!.id}:${CONFIG}`)!.rules.unshift(other);
      // While DNS manages the name, nothing of it is offered for removal.
      expect((await env.act("remove-records", { domain: NAME })).review!.blocked).toBe(true);
      await env.act("confirm", { token: (await prepare(env, "new.example.com")).token });
      const list = await env.act("list");
      expect(list.orphans).toEqual([{ domain: NAME, zone: "example.com", records: 2, rules: 2 }]);
      expect(dashboardContent(list)).toContain("2 records and 2 rules in example.com");
      env.rules(REDIRECT).find((rule) => rule.expression.includes(NAME))!.enabled = false;
      const removal = (await env.act("remove-records", { domain: NAME })).review!;
      expect(removal.text).toContain("2 records and 1 rule in example.com will be deleted. 1 other was changed in Cloudflare");
      expect(lines(removal).at(-1)).toBe(`delete Config rule: Full SSL for Let's Encrypt at ${NAME}`);
      await env.act("confirm", { token: removal.token });
      expect(env.records()).toEqual(["A new.example.com 203.0.113.10 proxied", "AAAA new.example.com 2001:db8::10 proxied"]);
      expect(env.rules(CONFIG).map(({ expression }) => expression)).toEqual([other.expression, `(${CHECK.replace(NAME, "new.example.com")})`]);
      expect(env.rules(REDIRECT)).toHaveLength(2);
    });

    test("a rule that changed after the review asks again", async () => {
      const env = await connected();
      const review = await prepare(env);
      put(env, CONFIG, ZONE_WIDE);
      const again = await env.act("confirm", { token: review.token });
      expect(again.notice).toContain("Cloudflare changed after the plan was shown");
      expect(lines(again.review!)).toHaveLength(3);
      expect(env.cf.writes()).toEqual([]);
    });

    const SHOWS = `note ${NAME}: Shows this server's address`;
    test("without Config Rules the review says that the address shows, and why, whether Cloudflare or the token's policies tell", async () => {
      const refused = setup();
      refused.unprotected();
      const listed = setup();
      listed.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "Dynamic URL Redirects Write", "API Tokens Read"], { "com.cloudflare.api.account.zone.*": "*" })];
      for (const env of [refused, listed]) {
        await env.act("save-connection", { token: TOKEN });
        const review = await prepare(env);
        expect(note(review)).toEqual([`${SHOWS} for now, and the certificate needs port 80 open: the Cloudflare token lacks Config Rules: Edit`]);
        await env.act("confirm", { token: review.token });
        expect(env.records()).toEqual(GREY);
        expect(env.rules(REDIRECT)).toEqual([]);
      }
    });

    test("a permission added since the token was last read counts at once, and only a token that lacked one is read again", async () => {
      const everywhere = { "com.cloudflare.api.account.zone.*": "*" };
      const dns = ["DNS Write", "Dynamic URL Redirects Write", "API Tokens Read"];
      const tokenReads = (env: Env) => env.cf.calls.filter(({ path }) => path.includes("/tokens/") && !path.endsWith("/verify")).length;
      for (const prepareOnly of [true, false]) {
        const env = setup();
        env.cf.tokens.get(TOKEN)!.policies = [policy(dns, everywhere)];
        await env.automatic();
        env.cf.tokens.get(TOKEN)!.policies = [policy([...dns, "Config Settings Write"], everywhere)];
        const before = tokenReads(env);
        const first = await env.act("set-panel-host", { name: NAME, prepareOnly });
        const reply = first.review ? await env.act("confirm", { token: first.review.token }) : first;
        expect(reply.review).toBeUndefined();
        expect(env.records()).toEqual(PROXIED);
        expect(env.rules(CONFIG)).toHaveLength(1);
        expect(tokenReads(env)).toBeGreaterThan(before);
        // Read whole by the check, it is not read again for a review.
        await env.act("check");
        const read = tokenReads(env);
        await prepare(env);
        expect(tokenReads(env)).toBe(read);
      }
    });

    test("a token that may only read rules changes none, and the review that follows says why", async () => {
      const env = await connected();
      env.cf.readOnlyPhases.add(CONFIG);
      const reply = await env.act("confirm", { token: (await prepare(env)).token });
      expect(env.records()).toEqual([]);
      expect(note(reply.review!)).toEqual([`${SHOWS} for now, and the certificate needs port 80 open: the Cloudflare token lacks Config Rules: Edit`]);
      await env.act("confirm", { token: reply.review!.token });
      expect(env.records()).toEqual(GREY);
    });

    test("without Single Redirect stays proxied, and the review says that port 80 has to be open", async () => {
      const env = await connected();
      env.cf.deniedPhases.add(REDIRECT);
      const review = await prepare(env);
      expect(note(review)).toEqual([`note ${NAME}: The certificate needs port 80 open: the Cloudflare token lacks Single Redirect: Edit`]);
      await env.act("confirm", { token: review.token });
      expect(env.records()).toEqual(PROXIED);
      expect(env.rules(CONFIG)).toHaveLength(1);
    });

    test("in a zone that is not active is unproxied until it is", async () => {
      const env = setup();
      env.cf.zones[0]!.status = "pending";
      await env.automatic();
      const review = await prepare(env);
      expect(note(review)).toEqual([`${SHOWS} until example.com is active in Cloudflare`]);
      await env.act("confirm", { token: review.token });
      expect(env.records()).toEqual(GREY);
      env.cf.zones[0]!.status = "active";
      await env.act("check");
      expect(env.records()).toEqual(PROXIED);
      expect(env.rules(CONFIG)).toHaveLength(1);
    });

    test("at the limit of rules writes no record before a review says that the address shows", async () => {
      for (const apply of [(env: Env) => prepare(env), async (env: Env) => (await env.act("set-panel-host", { name: NAME })).review!]) {
        const env = setup();
        await env.automatic();
        await env.act("check");
        env.cf.maxRules = { [CONFIG]: 0 };
        const reply = await env.act("confirm", { token: (await apply(env)).token });
        expect(reply.error).toBe(`Some DNS changes for ${NAME} could not be applied yet.`);
        expect(note(reply.review!)[0]).toContain(`${SHOWS} for now, and the certificate needs port 80 open: Cloudflare refused the config rule (exceeded maximum number of rules`);
        // A check in between does not publish it either.
        await env.act("check");
        expect(env.records()).toEqual([]);
        await env.act("confirm", { token: reply.review!.token });
        expect(env.records()).toEqual(GREY);
        // Agreed to, it is no problem for the checks after it.
        const state = await env.act("check");
        expect(state.panelHost!.plan).toMatchObject({ problems: [], changes: [{ action: "note" }] });
        env.cf.maxRules = {};
        await env.act("check");
        expect(env.records()).toEqual(PROXIED);
      }
    });

    test("a rule that could not be read or written for now leaves the record unwritten", async () => {
      for (const method of ["GET", "POST"]) {
        const env = await connected();
        const failing = (wanted: string, path: string) => wanted === method && path.includes("/rulesets");
        if (method === "GET") {
          env.cf.failOn = failing;
          const review = await prepare(env);
          expect(review.blocked).toBe(true);
          expect(review.sites[0]!.problems).toEqual(["Cloudflare: Internal error (1000)"]);
          continue;
        }
        const { token } = await prepare(env);
        env.cf.failOn = failing;
        expect((await env.act("confirm", { token })).error).toContain("Internal error");
        expect(env.records()).toEqual([]);
      }
    });

    describe("shows the server's address only once an administrator agreed to that", () => {
      const addresses = (env: Env) => env.records().filter((record) => record.includes(` ${NAME} `));
      const wildcard = (env: Env, proxied: boolean) => {
        env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied });
        env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied });
      };
      const unwanted = (env: Env) => {
        for (const record of [...env.cf.recordsOf("example.com")]) if (record.name === NAME) env.cf.records.get(env.cf.zones[0]!.id)!.splice(env.cf.recordsOf("example.com").indexOf(record), 1);
      };
      const automatic = async (before: (env: Env) => void = () => {}) => {
        const env = setup();
        before(env);
        await env.automatic();
        await env.act("check");
        return env;
      };
      const confirmed = async (before?: (env: Env) => void) => {
        const env = await automatic(before);
        await env.act("confirm", { token: (await prepare(env)).token });
        return env;
      };
      /** A check writes nothing at the name and says on the page that a review is due, which then writes it. */
      const waits = async (env: Env, now: string[]) => {
        const state = await env.act("check");
        expect(addresses(env)).toEqual(now);
        const html = dashboardContent(state);
        expect(html).toContain('<span class="badge tone-warn">Waits for review</span>');
        expect(html).toContain(`onclick="dnsAdoptPanelHost('${NAME}')">Review</button>`);
        await env.act("check");
        expect(addresses(env)).toEqual(now);
      };
      /** What the page's Review posts, through each review it leads to. */
      const agree = async (env: Env) => {
        let reply = await env.act("set-panel-host", { name: NAME });
        while (reply.review) reply = await env.act("confirm", { token: reply.review.token });
        return reply;
      };

      test("not by pointing an unproxied record here at the limit of rules", async () => {
        const env = await automatic((fresh) => { fresh.cf.record("example.com", { type: "A", name: NAME, content: "198.51.100.9", proxied: false }); });
        env.cf.maxRules = { [CONFIG]: 0 };
        const reply = await env.act("confirm", { token: (await prepare(env)).token });
        expect(note(reply.review!)).toHaveLength(1);
        await waits(env, [`A ${NAME} 198.51.100.9`]);
        await agree(env);
        expect(addresses(env)).toEqual(GREY);
      });

      test("not below a proxied wildcard once the token loses Config Rules", async () => {
        const env = await confirmed((fresh) => wildcard(fresh, true));
        env.unprotected();
        await waits(env, []);
        await agree(env);
        expect(addresses(env)).toEqual(GREY);
      });

      test("not when a rule failed for now and the permission is gone later", async () => {
        const env = await automatic();
        const { token } = await prepare(env);
        env.cf.failOn = (method, path) => method === "POST" && path.includes("/rulesets");
        await env.act("confirm", { token });
        env.unprotected();
        await waits(env, []);
      });

      test("not by putting back a proxied record deleted at Cloudflare", async () => {
        const env = await confirmed();
        env.unprotected();
        unwanted(env);
        await waits(env, []);
        // Nor from when it was agreed to for a time before the proxy.
        const pending = await confirmed((fresh) => { fresh.cf.zones[0]!.status = "pending"; });
        expect(addresses(pending)).toEqual(GREY);
        pending.cf.zones[0]!.status = "active";
        await pending.act("check");
        expect(addresses(pending)).toEqual(PROXIED);
        pending.unprotected();
        unwanted(pending);
        await waits(pending, []);
      });

      test("nor for another name than the one agreed to", async () => {
        const env = await confirmed((fresh) => fresh.unprotected());
        await env.act("set-panel-host", { name: null });
        await env.act("set-automatic", { automatic: false });
        await env.act("set-panel-host", { name: "new.example.com" });
        const status = JSON.parse(readFileSync(join(env.dir, "state", "status.json"), "utf8"));
        expect(status.panelShown).toBeNull();
      });

      test("a second review has the sites its record takes a wildcard from, and cancelled it writes nothing", async () => {
        const below = `app.${NAME}`;
        const at = (env: Env, name: string) => env.records().filter((record) => record.includes(` ${name} `));
        const env = await automatic((fresh) => { wildcard(fresh, true); fresh.sites.push(site(2, below)); });
        await env.apply("assign", { domains: [below], httpProfileId: "web" });
        await env.act("check");
        env.cf.maxRules = { [CONFIG]: 0 };
        const first = (await env.act("set-panel-host", { name: NAME })).review!;
        expect(first.sites.map(({ domain }) => domain).sort()).toEqual([below, NAME]);
        const second = (await env.act("confirm", { token: first.token })).review!;
        expect(second).toMatchObject({ blocked: false });
        expect(second.sites.map(({ domain }) => domain).sort()).toEqual([below, NAME]);
        expect(second.sites.find(({ domain }) => domain === NAME)!.changes.at(-1)!.detail).toStartWith("Shows this server's address");

        // Left there, neither name changes, and the page offers the review again.
        const left = env.records();
        await waits(env, []);
        expect(env.records()).toEqual(left);
        const again = (await env.act("set-panel-host", { name: NAME })).review!;
        expect(again.sites.map(({ domain }) => domain).sort()).toEqual([below, NAME]);
        await agree(env);
        expect(addresses(env)).toEqual(GREY);
        expect(at(env, below).length).toBeGreaterThan(0);
      });

      test("agreed to, it follows a changed server address and is put back", async () => {
        const env = await confirmed((fresh) => fresh.unprotected());
        env.options.addresses = () => ({ ipv4: "203.0.113.99", ipv6: "2001:db8::10" });
        await env.act("check");
        expect(addresses(env)).toContain(`A ${NAME} 203.0.113.99`);
        unwanted(env);
        await env.act("check");
        expect(addresses(env)).toEqual([`A ${NAME} 203.0.113.99`, `AAAA ${NAME} 2001:db8::10`]);
      });

      test("what 2.5.0 left unproxied goes on following the server's address, by its records or a wildcard", async () => {
        for (const byWildcard of [false, true]) {
          const env = await confirmed((fresh) => { fresh.unprotected(); if (byWildcard) wildcard(fresh, false); });
          const file = join(env.dir, "state", "status.json");
          const { panelShown, ...status } = JSON.parse(readFileSync(file, "utf8"));
          expect(panelShown).toBe(NAME);
          for (const key of ["proxied", "shows"]) delete status.plans[NAME][key];
          writeFileSync(file, JSON.stringify({ ...status, panelProxied: false }), { mode: 0o600 });
          env.options.addresses = () => ({ ipv4: "203.0.113.99", ipv6: "2001:db8::10" });
          const state = await env.act("check");
          expect(addresses(env)).toContain(`A ${NAME} 203.0.113.99`);
          expect(state.panelHost!.plan!.changes.map(({ action }) => action)).toEqual(["note"]);
        }
      });

      test("what 2.5.0 had proxied is no such agreement", async () => {
        const env = await confirmed();
        const file = join(env.dir, "state", "status.json");
        const { panelShown: _, ...status } = JSON.parse(readFileSync(file, "utf8"));
        writeFileSync(file, JSON.stringify({ ...status, panelProxied: true }), { mode: 0o600 });
        env.unprotected();
        unwanted(env);
        await waits(env, []);
      });

      test("what 2.5.0 left unproxied is remembered from the first check on, also when its record could not be proxied", async () => {
        const env = await confirmed((fresh) => fresh.unprotected());
        const file = join(env.dir, "state", "status.json");
        const { panelShown: _, ...status } = JSON.parse(readFileSync(file, "utf8"));
        for (const key of ["proxied", "shows"]) delete status.plans[NAME][key];
        writeFileSync(file, JSON.stringify({ ...status, panelProxied: false }), { mode: 0o600 });
        env.cf.deniedPhases.clear();
        env.cf.failOn = (method, path) => method === "PATCH" && path.includes("/dns_records");
        await env.act("check");
        env.cf.rulesets.clear();
        env.unprotected();
        env.options.addresses = () => ({ ipv4: "203.0.113.99", ipv6: "2001:db8::10" });
        await env.act("check");
        expect(addresses(env)).toContain(`A ${NAME} 203.0.113.99`);
      });

      describe("nor by way of the wildcard that proxies it", () => {
        const rows = (proxied: boolean, names = ["{domain}", "*.{domain}"]) => names.flatMap((name) =>
          [["A", "{ipv4}"], ["AAAA", "{ipv6}"]].map(([type, content]) => ({ type, name, content, proxied })));
        /** example.com's profile writes a proxied wildcard, which covers the name CloudPanel uses without a valid certificate. */
        const covered = async () => {
          const env = setup();
          env.sites.push(site(2, "example.com"));
          await env.automatic();
          const profile = (await env.apply("save-profile", { name: "Wild", role: "http", records: rows(true) })).profiles.find(({ name }) => name === "Wild")!;
          await env.apply("assign", { domains: ["example.com"], httpProfileId: profile.id });
          env.custom.current = { name: NAME, issued: false };
          await env.act("confirm", { token: (await prepare(env)).token });
          await env.act("check");
          expect(addresses(env)).toEqual([]);
          const unproxy = { id: profile.id, name: "Wild", role: "http", records: rows(false) };
          return { env, unproxy };
        };
        /** Where the name leads at every request to Cloudflare, by its own records or else the wildcard. */
        const watched = (env: Env, fails: (method: string, path: string) => boolean = () => false) => {
          const seen = new Set<string>();
          const look = () => {
            const records = env.cf.recordsOf("example.com");
            const own = records.filter(({ name }) => name === NAME);
            const ended = records.some(({ name }) => String(name).endsWith(`.${NAME}`));
            const serving = own.length ? own : ended ? [] : records.filter(({ name }) => name === "*.example.com");
            seen.add(!serving.length ? "nowhere" : serving.every(({ proxied }) => proxied) ? "proxied" : "shown");
          };
          env.cf.failOn = (method, path) => { look(); return fails(method, path); };
          return () => { look(); return [...seen]; };
        };
        const wildcards = (env: Env) => env.records().filter((record) => record.includes(" *.example.com "));
        /** The profile as it is now wants the wildcard unproxied, as after its proxy was turned on by hand. */
        const wantUnproxied = (env: Env, { id, records }: { id: string; records: unknown[] }) => {
          const file = join(env.dir, "state", "policy.json");
          const saved = JSON.parse(readFileSync(file, "utf8"));
          saved.profiles.find((profile: { id: string }) => profile.id === id).records.forEach((row: { proxied: boolean }, at: number) => { row.proxied = (records[at] as { proxied: boolean }).proxied; });
          writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
        };

        for (const lacking of [true, false]) {
          const when = lacking ? "without Config Rules" : "with its rules";
          test(`${when}, as its profile is edited, put back by a check or synced by its site`, async () => {
            for (const way of ["edit", "check", "site-sync"]) {
              const { env, unproxy } = await covered();
              if (lacking) env.unprotected();
              if (way !== "edit") wantUnproxied(env, unproxy);
              const seen = watched(env);
              if (way === "edit") await env.apply("save-profile", unproxy);
              else if (way === "check") await env.act("check");
              else await executeDnsAction(["site-sync", "--domain=example.com"], env.options);
              expect({ way, seen: seen() }).toEqual({ way, seen: ["proxied"] });
              expect(addresses(env)).toEqual(PROXIED);
              expect(wildcards(env)).toEqual(["A *.example.com 203.0.113.10", "AAAA *.example.com 2001:db8::10"]);
              expect(JSON.parse(readFileSync(join(env.dir, "state", "managed.json"), "utf8"))[NAME].records).toHaveLength(2);
            }
          });

          test(`${when}, as a new site below the name ends it`, async () => {
            for (const way of ["sync-sites", "check", "provision"]) for (const used of [true, false]) {
              const { env } = await covered();
              if (!used) env.custom.current = undefined;
              const plain = (await env.apply("save-profile", { name: "Plain", role: "http", records: rows(false, ["{domain}"]) })).profiles.find(({ name }) => name === "Plain")!;
              await env.act("set-default", { role: "http", profileId: plain.id });
              if (lacking) env.unprotected();
              env.sites.push({ ...site(9, `app.${NAME}`), createdAt: START });
              const seen = watched(env);
              if (way === "provision") await executeDnsAction([way, `--domain=app.${NAME}`], env.options);
              else await env.act(way);
              expect({ way, used, seen: seen() }).toEqual({ way, used, seen: ["proxied"] });
              expect(env.records()).toContain(`A app.${NAME} 203.0.113.10`);
              expect(addresses(env)).toEqual(PROXIED);
            }
          });
        }

        test("when its own record cannot be written first, the wildcard stays as it is until a later check", async () => {
          const { env, unproxy } = await covered();
          const { review } = await env.act("save-profile", unproxy);
          let failed = false;
          const seen = watched(env, (method, path) => !failed && method === "POST" && path.includes("/dns_records") && (failed = true));
          const reply = await env.act("confirm", { token: review!.token });
          expect(seen()).toEqual(["proxied"]);
          expect(wildcards(env).every((record) => record.endsWith(" proxied"))).toBe(true);
          expect(reply.sites.find(({ domain }) => domain === "example.com")!.plan!.problems).toEqual(["Cloudflare: Internal error (1000)"]);
          await env.act("check");
          expect(addresses(env)).toEqual(PROXIED);
          expect(wildcards(env).some((record) => record.endsWith(" proxied"))).toBe(false);
        });

        test("agreed to, the wildcard is unproxied with nothing of its own in between", async () => {
          const { env, unproxy } = await covered();
          env.custom.current = undefined;
          env.unprotected();
          const { review } = await env.act("save-profile", unproxy);
          expect(review!.sites.find(({ domain }) => domain === NAME)!.shows).toBe(true);
          await env.act("confirm", { token: review!.token });
          expect(env.records().some((record) => record.endsWith(" proxied"))).toBe(false);
        });
      });

      /** The name is saved without that agreement, as when the review after a refusal is left. */
      const saved = (env: Env) => {
        const file = join(env.dir, "state", "policy.json");
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), panelHost: NAME }), { mode: 0o600 });
      };

      test("nor by a new site's unproxied wildcard: that alone waits, says why, and is written with the same agreement", async () => {
        for (const from of ["card", "site"]) {
          const env = await automatic((fresh) => fresh.unprotected());
          saved(env);
          const wild = { name: "Wild", role: "http", records: ["{domain}", "*.{domain}"].map((name) => ({ type: "A", name, content: "{ipv4}", proxied: false })) };
          const profile = (await env.apply("save-profile", wild)).profiles.find(({ name }) => name === "Wild")!;
          await env.act("set-default", { role: "http", profileId: profile.id });
          env.sites.push({ ...site(9, "example.com"), createdAt: START });
          await env.act("sync-sites");
          expect(env.records()).toEqual(["A example.com 203.0.113.10"]);
          await waits(env, []);
          const html = dashboardContent(await env.act("list"));
          expect(html).toContain("Would show this server&#x27;s address at CloudPanel&#x27;s domain");
          const reply = from === "card" ? await env.act("set-panel-host", { name: NAME })
            : await env.act("assign", { domains: ["example.com"], httpProfileId: profile.id });
          expect(reply.review!.sites.map(({ domain }) => domain).sort()).toEqual(["example.com", NAME]);
          await env.act("confirm", { token: reply.review!.token });
          expect(env.records()).toContain("A *.example.com 203.0.113.10");
          expect((await env.act("check")).sites.find(({ domain }) => domain === "example.com")!.plan!.changes).toEqual([]);
        }
      });

      test("nor by deleting its own record elsewhere, as a wildcard here covers it", async () => {
        const env = await automatic((fresh) => { fresh.unprotected(); wildcard(fresh, false); });
        env.cf.record("example.com", { type: "A", name: NAME, content: "198.51.100.9", proxied: false });
        saved(env);
        await waits(env, [`A ${NAME} 198.51.100.9`]);
        await agree(env);
        expect(addresses(env)).toEqual([]);
      });

      test("nor for a moment, as a CNAME makes way for its proxied record", async () => {
        const env = await automatic((fresh) => wildcard(fresh, false));
        env.cf.record("example.com", { type: "CNAME", name: NAME, content: "other.example.net", proxied: false });
        saved(env);
        await waits(env, [`CNAME ${NAME} other.example.net`]);
        expect((await env.act("list")).panelHost!.plan!.changes.at(-1)!.detail).toBe("Shows this server's address for a moment, until its record is replaced");
        await agree(env);
        expect(addresses(env)).toEqual(PROXIED);
        expect(JSON.parse(readFileSync(join(env.dir, "state", "status.json"), "utf8")).panelShown).toBeNull();
      });

      test("nor by deleting the TXT record that kept a wildcard from it", async () => {
        for (const lacking of [true, false]) {
          const env = await automatic((fresh) => {
            wildcard(fresh, false);
            fresh.sites.push(site(2, `a.${NAME}`));
            if (lacking) fresh.unprotected();
          });
          const txt = env.cf.record("example.com", { type: "TXT", name: `_verify.a.${NAME}`, content: '"token=1"' });
          saved(env);
          const removal = executeDnsAction(["site-txt-delete", `--domain=a.${NAME}`], { ...env.options, input: JSON.stringify({ id: txt.id }) });
          if (lacking) await expect(removal).rejects.toThrow(`That would change where ${NAME} leads`);
          else await removal;
          expect(addresses(env)).toEqual(lacking ? [] : PROXIED);
          expect(env.records().some((record) => record.startsWith("TXT"))).toBe(lacking);
        }
      });

      test("nor by way of a CNAME, its own or a wildcard, as the name of the zone it points at comes here unproxied", async () => {
        for (const name of [NAME, "*.example.com"]) for (const [content, proxied] of [["203.0.113.10", true], ["198.51.100.9", false]] as const) {
          const env = await automatic((fresh) => { fresh.unprotected(); fresh.sites.push(site(2, "example.com")); });
          const grey = { name: "Grey", role: "http", records: [{ type: "A", name: "{domain}", content: "{ipv4}", proxied: false }] };
          const profile = (await env.apply("save-profile", grey)).profiles.find((candidate) => candidate.name === "Grey")!;
          await env.apply("assign", { domains: ["example.com"], httpProfileId: profile.id });
          env.cf.records.set(env.cf.zones[0]!.id, []);
          env.cf.record("example.com", { type: "A", name: "example.com", content, proxied });
          env.cf.record("example.com", { type: "CNAME", name, content: "Example.com", proxied: false });
          saved(env);
          const records = env.records();
          const state = await env.act("check");
          expect(env.records()).toEqual(records);
          expect(state.sites.find(({ domain }) => domain === "example.com")!.plan!.changes).toMatchObject([{ action: "update", waits: "panel" }]);
          await agree(env);
          expect(env.records()).toContain("A example.com 203.0.113.10");
        }
      });

      test("in Ask first, a deleted site's wildcard goes, unless that shows the address, and the refusal names what helps", async () => {
        for (const helps of ["automatic", "wildcard first"]) {
          const env = setup();
          env.sites.push(site(2, "example.com"), site(3, `a.${NAME}`));
          await env.automatic();
          const wild = { name: "Wild", role: "http", records: ["A", "AAAA"].map((type) => ({ type, name: "*.{domain}", content: type === "A" ? "{ipv4}" : "{ipv6}", proxied: false })) };
          const profile = (await env.apply("save-profile", wild)).profiles.find(({ name }) => name === "Wild")!;
          await env.apply("assign", { domains: ["example.com"], httpProfileId: profile.id });
          await env.apply("assign", { domains: [`a.${NAME}`], httpProfileId: "web" });
          const tracked = readFileSync(join(env.dir, "state", "managed.json"), "utf8");
          await env.act("set-automatic", { automatic: false });
          saved(env);
          writeFileSync(join(env.dir, "state", "managed.json"), tracked, { mode: 0o600 });
          env.sites.splice(1);
          await env.act("check");
          const remove = async (domain: string) => env.act("confirm", { token: (await env.act("remove-records", { domain })).review!.token });
          // Below the name, they keep the wildcard from it.
          await expect(remove(`a.${NAME}`)).rejects.toThrow(`That would change where ${NAME} leads; turn on Automatic first`);
          if (helps === "automatic") await env.apply("set-automatic", { automatic: true });
          else await remove("example.com");
          await remove(`a.${NAME}`);
          expect(env.records().filter((record) => record.includes(`a.${NAME}`))).toEqual([]);
          expect(addresses(env)).toEqual(helps === "automatic" ? PROXIED : []);
        }
      });

      test("nor by removing the records of a deleted site below it", async () => {
        const env = await automatic((fresh) => { wildcard(fresh, false); fresh.sites.push(site(2, `a.${NAME}`)); fresh.unprotected(); });
        await env.apply("assign", { domains: [`a.${NAME}`], httpProfileId: "web" });
        saved(env);
        env.sites.pop();
        await env.act("check");
        const records = env.records();
        const { review, panelHost } = await env.act("remove-records", { domain: `a.${NAME}` });
        expect(panelHost!.plan!.changes.some((change) => change.waits)).toBe(true);
        await expect(env.act("confirm", { token: review!.token })).rejects.toThrow(`That would change where ${NAME} leads`);
        expect(env.records()).toEqual(records);
      });

      test("a proxied wildcard that ends leaves the name a proxied record", async () => {
        const env = await confirmed((fresh) => { wildcard(fresh, true); fresh.sites.push(site(2, `a.${NAME}`)); });
        env.unprotected();
        await executeDnsAction(["site-txt-add", `--domain=a.${NAME}`], { ...env.options, input: JSON.stringify({ name: `_verify.a.${NAME}`, content: "token=1" }) });
        expect(addresses(env)).toEqual(PROXIED);
      });
    });

    test("a new site's change still waits for the site's own review once it shows nothing of the name any more", async () => {
      const env = setup();
      env.unprotected();
      await env.automatic();
      const row = (name: string) => ({ type: "A", name, content: "{ipv4}", proxied: false, ttl: 1, priority: null, apexOnly: false });
      await env.apply("save-profile", { name: "Open", role: "http", records: [row("{domain}"), row("*.{domain}")] });
      env.cf.record("example.com", { type: "A", name: "*.sub.example.com", content: "198.51.100.9", proxied: false });
      const file = join(env.dir, "state", "policy.json");
      const policy = () => JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...policy(), defaultHttpProfileId: "open", panelHost: "panel.sub.example.com" }));
      env.sites.push({ ...site(2, "sub.example.com"), createdAt: START });
      const wildcard = async () => {
        await env.act("check");
        const { plan } = (await env.act("list")).sites.find((entry) => entry.domain === "sub.example.com")!;
        expect(env.records()).toContain("A *.sub.example.com 198.51.100.9");
        expect(policy().held).toEqual(["sub.example.com"]);
        return plan!.changes.find((change) => change.subject === "A *.sub.example.com")!.waits;
      };
      expect(await wildcard()).toBe("panel");
      expect((await env.act("set-panel-host", { name: "panel.sub.example.com" })).review!.text).toStartWith("2 changes will be made now");
      env.cf.deniedPhases.clear();
      expect(await wildcard()).toBe(true);
      expect(env.records()).toContain("A panel.sub.example.com 203.0.113.10 proxied");
      await env.apply("assign", { domains: ["sub.example.com"], httpProfileId: "open" });
      expect(env.records()).toContain("A *.sub.example.com 203.0.113.10");
    });

    test("given a proxied record as its wildcard ends, it has its rules first", async () => {
      const env = setup();
      env.unprotected();
      env.sites.push(site(2, `a.${NAME}`));
      for (const [type, content] of [["A", "203.0.113.10"], ["AAAA", "2001:db8::10"]] as const) env.cf.record("example.com", { type, name: "*.example.com", content, proxied: false });
      await env.automatic();
      const plain = { name: "Plain", role: "http", records: [["A", "{ipv4}"], ["AAAA", "{ipv6}"]].map(([type, content]) => ({ type, name: "{domain}", content, proxied: false })) };
      const profile = (await env.apply("save-profile", plain)).profiles.find(({ name }) => name === "Plain")!;
      await env.apply("assign", { domains: [`a.${NAME}`], httpProfileId: profile.id });
      await env.act("confirm", { token: (await prepare(env)).token });
      env.cf.deniedPhases.clear();
      const from = env.cf.calls.length;
      await executeDnsAction(["site-txt-add", `--domain=a.${NAME}`], { ...env.options, input: JSON.stringify({ name: `_verify.a.${NAME}`, content: "token=1" }) });
      expect(env.records().filter((record) => record.includes(` ${NAME} `))).toEqual(PROXIED);
      const own = env.cf.calls.slice(from).filter(({ method, path, body }) => method === "POST" && (path.endsWith("/rulesets") || (body as { name?: string }).name === NAME));
      expect(own.map(({ path }) => path.split("/").at(-1))).toEqual(["rulesets", "rulesets", "dns_records", "dns_records"]);
    });

    test("a run for another site takes its record as it is, and sees no clash in a profile that writes the same one", async () => {
      for (const unproxied of [false, true]) {
        const env = setup();
        if (unproxied) env.unprotected();
        env.sites.push(site(2, "example.com"));
        await env.automatic();
        await env.act("confirm", { token: (await prepare(env)).token });
        env.cf.calls.length = 0;
        const row = (type: string, content: string) => ({ type, name: "panel.{domain}", content, proxied: !unproxied });
        const saved = await env.apply("save-profile", { name: "With panel", role: "http", records: [row("A", "{ipv4}"), row("AAAA", "{ipv6}")] });
        const profile = saved.profiles.find(({ name }) => name === "With panel")!;
        const state = await env.apply("assign", { domains: ["example.com"], httpProfileId: profile.id });
        expect(env.cf.calls.some(({ path }) => path.includes("/rulesets"))).toBe(false);
        expect(state.sites.find(({ domain }) => domain === "example.com")!.plan!.problems).toEqual([]);
        expect(env.records()).toEqual(unproxied ? GREY : PROXIED);
      }
    });

    test("a zone deleted outside DNS takes its rules off the list too", async () => {
      const env = await connected();
      await env.act("confirm", { token: (await prepare(env)).token });
      for (const record of env.cf.recordsOf("example.com")) record.content = record.type === "A" ? "198.51.100.9" : "2001:db8::99";
      await env.act("set-panel-host", { name: null });
      env.cf.zones.length = 0;
      const state = await env.act("check");
      expect(state.log.find(({ detail }) => detail.startsWith("Deleted outside DNS"))!.detail).toBe(`Deleted outside DNS, with the 2 records and 2 rules DNS wrote for ${NAME}`);
    });

    test("removal leaves a rule the token may not touch, says so, and still offers it", async () => {
      const env = await connected();
      await env.act("confirm", { token: (await prepare(env)).token });
      await env.act("set-panel-host", { name: null });
      env.unprotected();
      const removal = (await env.act("remove-records", { domain: NAME })).review!;
      expect(removal.text).toContain("2 records and 1 rule in example.com will be deleted. The zone");
      expect(note(removal)).toEqual(["note Config rule: Stays: the Cloudflare token lacks Config Rules: Edit"]);
      const removed = await env.act("confirm", { token: removal.token });
      expect(removed.notice).toBe(`Removed 2 records and 1 rule of ${NAME}. 1 rule stays.`);
      expect(env.records()).toEqual([]);
      expect(env.rules(CONFIG)).toHaveLength(1);
      expect(removed.orphans).toEqual([{ domain: NAME, zone: "example.com", records: 0, rules: 1 }]);
      env.cf.deniedPhases.clear();
      await env.act("confirm", { token: (await env.act("remove-records", { domain: NAME })).review!.token });
      expect(env.rules(CONFIG)).toEqual([]);
      expect((await env.act("list")).orphans).toEqual([]);
    });

    test("its rules are still offered once the name is a DNS-only domain or a site, without that one's records", async () => {
      const http = seededPolicy().profiles.find((profile) => profile.role === "http")!;
      for (const use of ["domain", "site"]) {
        for (const verb of ["remove-records", "forget-records"]) {
          const env = setup();
          await env.automatic();
          await env.apply("set-panel-host", { name: NAME });
          await env.act("set-panel-host", { name: null });
          if (use === "site") env.sites.push(site(2, NAME));
          else await env.apply("add-domain", { domain: NAME });
          await env.apply("assign", { domains: [NAME], httpProfileId: http.id });
          const state = await env.act("check");
          expect(state.orphans).toEqual([{ domain: NAME, zone: "example.com", records: 0, rules: 2 }]);
          expect(dashboardContent(state)).toContain(">Remove rules</button>");
          const before = env.records();
          const reply = await env.act(verb, { domain: NAME });
          if (reply.review) {
            expect(reply.review.title).toBe(`Remove ${NAME}'s rules`);
            expect(reply.review.text).toBe("2 rules in example.com will be deleted. The zone and Mailcow are not touched.");
            await env.act("confirm", { token: reply.review.token });
          }
          expect(env.records()).toEqual(before);
          expect(env.rules(CONFIG)).toHaveLength(verb === "remove-records" ? 0 : 1);
          expect((await env.act("list")).orphans).toEqual([]);
          await expect(env.act("remove-records", { domain: NAME })).rejects.toThrow("is still a");
          // Its own records are tracked as before.
          if (use === "site") env.sites.pop();
          else await env.apply("remove-domain", { domain: NAME });
          expect((await env.act("list")).orphans[0]).toMatchObject({ domain: NAME, records: expect.any(Number) });
        }
      }
    });

    test("a ruleset someone else made in between takes the rule", async () => {
      const env = await connected();
      const { token } = await prepare(env);
      const theirs = foreign("shop.example.com", { ssl: "strict" });
      let once = true;
      env.cf.failOn = (method, path) => {
        if (once && method === "POST" && path.endsWith("/rulesets")) { once = false; put(env, CONFIG, theirs); }
        return false;
      };
      expect((await env.act("confirm", { token })).review).toBeUndefined();
      expect(env.rules(CONFIG).map(({ id }) => id)).toEqual([theirs.id, expect.any(String)]);
      expect(env.records()).toEqual(PROXIED);
    });

    test("a rule someone added to is not removed", async () => {
      const env = setup();
      await env.automatic();
      await env.apply("set-panel-host", { name: NAME });
      env.rules(CONFIG)[0]!.action_parameters = { ssl: "full", security_level: "high" };
      await env.act("check");
      await env.act("set-panel-host", { name: null });
      const removal = (await env.act("remove-records", { domain: NAME })).review!;
      expect(lines(removal).some((line) => line.includes("Config rule"))).toBe(false);
      await env.act("confirm", { token: removal.token });
      expect(env.rules(CONFIG)).toHaveLength(1);
    });

    test("a rule someone renamed or gave another ref is not removed", async () => {
      for (const change of [{ description: "Ours now" }, { ref: "theirs" }]) {
        const env = await connected();
        await env.act("confirm", { token: (await prepare(env)).token });
        await env.act("set-panel-host", { name: null });
        Object.assign(env.rules(CONFIG)[0]!, change);
        const removal = (await env.act("remove-records", { domain: NAME })).review!;
        expect(removal.text).toContain("2 records and 1 rule in example.com will be deleted. 1 other was changed");
        await env.act("confirm", { token: removal.token });
        expect([env.rules(CONFIG).length, env.rules(REDIRECT).length]).toEqual([1, 0]);
      }
    });

    test("its rules alone are removed also when the connection of the records is gone", async () => {
      const env = setup();
      await env.automatic();
      await env.apply("set-panel-host", { name: NAME });
      await env.act("set-panel-host", { name: null });
      env.sites.push(site(2, NAME));
      const file = join(env.dir, "state", "managed.json");
      const managed = JSON.parse(readFileSync(file, "utf8"));
      managed[NAME].connectionId = "cf-0000dead";
      writeFileSync(file, JSON.stringify(managed), { mode: 0o600 });
      const { review } = await env.act("remove-records", { domain: NAME });
      await env.act("confirm", { token: review!.token });
      expect([env.rules(CONFIG), env.rules(REDIRECT)]).toEqual([[], []]);
      expect((await env.act("list")).orphans).toEqual([]);
    });

    test("rules of a zone that was deleted and added again are dropped", async () => {
      for (const managed of [true, false]) {
        const env = setup();
        await env.automatic();
        await env.apply("set-panel-host", { name: NAME });
        const again = () => {
          const { account } = env.cf.zones.shift()!;
          env.cf.zone("example.com", account.id);
        };
        // While DNS manages the name, or once its records are in a zone of their own and it is removed.
        if (managed) again();
        else env.cf.zone(NAME, env.cf.zones[0]!.account.id);
        await env.act("check");
        await env.act("set-panel-host", { name: null });
        if (!managed) again();
        const removal = (await env.act("remove-records", { domain: NAME })).review!;
        expect(removal.text).toStartWith("2 records and 2 rules in");
        expect(removal.text).not.toContain("changed in");
        expect(removal.sites[0]!.changes.filter(({ action }) => action === "note")).toEqual([]);
        expect((await env.act("confirm", { token: removal.token })).orphans).toEqual([]);
      }
    });

    test("rules from an earlier zone are still offered once the zone of the records is gone", async () => {
      for (const way of ["check", "remove-records"]) {
        const env = setup();
        await env.automatic();
        await env.apply("set-panel-host", { name: NAME });
        env.cf.zone(NAME, env.cf.zones[0]!.account.id);
        await env.act("check");
        await env.act("set-panel-host", { name: null });
        expect((await env.act("list")).orphans).toEqual([{ domain: NAME, zone: NAME, records: 2, rules: 4 }]);
        env.cf.zones.splice(1, 1);
        const reply = await env.act(way, way === "check" ? undefined : { domain: NAME });
        expect(reply.log.find(({ detail }) => detail.startsWith("Deleted outside DNS"))!.detail).toBe(`Deleted outside DNS, with the 2 records and 2 rules DNS wrote for ${NAME}`);
        if (way !== "check") expect(reply.notice).toContain("2 rules in example.com can still be removed.");
        expect(reply.orphans).toEqual([{ domain: NAME, zone: "example.com", records: 0, rules: 2 }]);
        const { review } = await env.act("remove-records", { domain: NAME });
        await env.act("confirm", { token: review!.token });
        expect([env.rules(CONFIG), env.rules(REDIRECT)]).toEqual([[], []]);
        expect((await env.act("list")).orphans).toEqual([]);
      }
    });

    test("CloudPanel still waits for a rule written moments before, by a confirmation whose record failed", async () => {
      const env = await connected();
      env.cf.failOn = (method, path) => method === "POST" && path.endsWith("/dns_records");
      const failed = await env.act("confirm", { token: (await prepare(env)).token });
      expect(failed.error).toContain("Internal error");
      env.time += 4_000;
      expect((await env.act("confirm", { token: failed.review!.token })).waitMs).toBe(6_000);
    });

    test("a removal that failed halfway does not ask about what is gone", async () => {
      const env = await connected();
      await env.act("confirm", { token: (await prepare(env)).token });
      await env.act("set-panel-host", { name: null });
      const { token } = (await env.act("remove-records", { domain: NAME })).review!;
      env.cf.failOn = (method, path) => method === "DELETE" && path.includes("/rulesets");
      await expect(env.act("confirm", { token })).rejects.toThrow("Internal error");
      const again = (await env.act("remove-records", { domain: NAME })).review!;
      expect(again.text).toBe("2 rules in example.com will be deleted. The zone and Mailcow are not touched.");
      await env.act("confirm", { token: again.token });
      expect((await env.act("list")).orphans).toEqual([]);
    });

    test("the page says that the name is not proxied until it is, with a certificate just issued", async () => {
      const env = setup();
      env.unprotected();
      await env.automatic();
      await env.apply("set-panel-host", { name: NAME });
      env.custom.current = { name: NAME, issued: true };
      const html = dashboardContent(await env.act("list"));
      expect(html).toContain("CloudPanel's custom domain, pointed directly at this server.</p>");
      await DNS_ADDON.certificates!.run(env.options);
      expect(dashboardContent(await env.act("list"))).toContain("CloudPanel's custom domain, proxied through Cloudflare.");
    });

    test("the page says why the record it is about to write is unproxied", async () => {
      const env = await connected();
      env.unprotected();
      const html = dashboardContent(await env.act("set-panel-host", { name: NAME }));
      expect(html).toContain("once you turn on Automatic. Shows this server&#x27;s address for now, and the certificate needs port 80 open: the Cloudflare token lacks Config Rules: Edit.");
    });

    test("a tunnel's CNAME gets no rules, and its rules are not read", async () => {
      const env = await connected();
      env.cf.record("example.com", { type: "CNAME", name: NAME, content: "0b0e7a5e-0000.cfargotunnel.com", proxied: true });
      expect(lines(await prepare(env))).toEqual([]);
      expect(env.cf.calls.some(({ path }) => path.includes("/rulesets"))).toBe(false);
    });
  });

  test("behind a Cloudflare Tunnel keeps its record", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "CNAME", name: "panel.example.com", content: "0b0e7a5e-0000.cfargotunnel.com", proxied: true });
    await env.automatic();
    const saved = await env.apply("set-panel-host", { name: "panel.example.com" });
    expect(saved.panelHost!.plan).toMatchObject({ changes: [], problems: [] });
    env.custom.current = { name: "panel.example.com", issued: true };
    await DNS_ADDON.certificates!.run(env.options);
    expect(env.records()).toEqual(["CNAME panel.example.com 0b0e7a5e-0000.cfargotunnel.com proxied"]);
  });

  test("behind a Cloudflare Tunnel keeps its record as a DNS-only domain too", async () => {
    const env = setup();
    env.custom.current = { name: "panel.example.com", issued: true };
    env.cf.record("example.com", { type: "CNAME", name: "panel.example.com", content: "0b0e7a5e-0000.cfargotunnel.com", proxied: true });
    await env.automatic();
    const web = seededPolicy().profiles.find((profile) => profile.role === "http")!;
    await env.apply("add-domain", { domain: "panel.example.com", httpProfileId: web.id, mailProfileId: null });
    expect(env.records().filter((record) => record.includes(" panel.example.com "))).toEqual(["CNAME panel.example.com 0b0e7a5e-0000.cfargotunnel.com proxied"]);
  });

  test("behind a Cloudflare Tunnel keeps an uppercase tunnel target and needs no server IP", async () => {
    const env = setup();
    env.options.addresses = () => ({ ipv4: null, ipv6: null });
    env.cf.record("example.com", { type: "CNAME", name: "panel.example.com", content: "0b0e7a5e-0000.CFARGOTUNNEL.COM", proxied: true });
    await env.automatic();
    const saved = await env.apply("set-panel-host", { name: "panel.example.com" });
    expect(saved.panelHost!.plan).toMatchObject({ changes: [], problems: [] });
    expect(env.records()).toEqual(["CNAME panel.example.com 0b0e7a5e-0000.CFARGOTUNNEL.COM proxied"]);
  });

  test("behind a Cloudflare Tunnel stays protected when a removed site had tracked that CNAME", async () => {
    const env = setup();
    await env.automatic();
    const savedProfile = await env.act("save-profile", {
      name: "Old tunnel",
      role: "http",
      records: [{ type: "CNAME", name: "panel.{zone}", content: "0b0e7a5e-0000.cfargotunnel.com", proxied: true, ttl: 1, priority: null, apexOnly: false }],
    });
    const customId = savedProfile.profiles.find((p) => p.name === "Old tunnel")!.id;
    env.sites.push(site(2, "old.example.com"));
    await env.apply("assign", { domains: ["old.example.com"], httpProfileId: customId });
    expect(env.records()).toContain("CNAME panel.example.com 0b0e7a5e-0000.cfargotunnel.com proxied");
    // Remove old.example.com so its managed inventory becomes removable, then save panel.example.com as panel host.
    env.sites.splice(1, 1);
    await env.apply("set-panel-host", { name: "panel.example.com" });
    const removal = await env.act("remove-records", { domain: "old.example.com" });
    expect(removal.review?.blocked).toBe(true);
    expect(env.records()).toContain("CNAME panel.example.com 0b0e7a5e-0000.cfargotunnel.com proxied");
  });

  test("asks first like any other entry, and the certificate watcher leaves it alone then", async () => {
    const env = setup();
    await env.act("save-connection", { token: TOKEN });
    const saved = await env.act("set-panel-host", { name: "panel.example.com" });
    expect(saved.review).toBeUndefined();
    expect(saved.panelHost!.plan!.changes.map((change) => change.subject).sort()).toEqual(["A panel.example.com", "AAAA panel.example.com", "Config rule", "Redirect rule"]);
    expect(dashboardContent(saved)).toContain("DNS asks first, so this is written once you turn on Automatic.");
    env.custom.current = { name: "panel.example.com", issued: true };
    expect(await DNS_ADDON.certificates!.run(env.options)).toBeNull();
    expect(env.cf.writes()).toEqual([]);
  });

  test("is refused before any DNS provider is connected", async () => {
    const env = setup();
    await expect(env.act("set-panel-host", { name: "panel.example.com" })).rejects.toThrow("Add a DNS connection first");
  });

  test("is refused for a name a site has", async () => {
    const env = setup();
    await env.act("save-connection", { token: TOKEN });
    await expect(env.act("set-panel-host", { name: "shop.example.com" })).rejects.toThrow("shop.example.com is a CloudPanel site");
  });

  test("shows a site that took its name later as a problem without repeating it or showing Next", async () => {
    const env = setup();
    await env.act("save-connection", { token: TOKEN });
    await env.act("set-panel-host", { name: "panel.example.com" });
    env.sites.push(site(2, "panel.example.com"));
    const state = await env.act("list");
    expect(state.panelHost!.problem).toContain("CloudPanel has a site panel.example.com");
    expect(state.panelHost!.plan).toBeNull();
    const html = dashboardContent(state).replace(/<script[\s\S]*?<\/script>/, "");
    expect(html.split("CloudPanel has a site panel.example.com").length - 1).toBe(1);
    expect(html).not.toContain("Next: enter panel.example.com");
  });

  test("no site action reaches a name of the panel's, and a site there is given no role", async () => {
    const env = setup();
    const identity = join(env.dir, "panel-identity.json");
    writeFileSync(identity, "PRIMARY=cp.example.com\nALIASES=*.panel.example.com\n", { mode: 0o600 });
    const options = { ...env.options, paths: { ...env.options.paths, panelIdentityFile: identity } };
    await env.automatic();
    await env.apply("set-panel-host", { name: "clp.example.com" });
    const http = seededPolicy().profiles.find((profile) => profile.role === "http")!;
    await env.act("set-default", { httpProfileId: http.id });
    const before = env.records();
    env.sites.push(site(2, "clp.example.com"), site(3, "cp.example.com"), site(4, "x.panel.example.com"), site(5, "new.example.com"));

    for (const verb of ["provision", "site-status", "site-detail"]) {
      await expect(executeDnsAction([verb, "--domain=clp.example.com"], options)).rejects.toThrow("clp.example.com is the panel hostname");
      await expect(executeDnsAction([verb, "--domain=cp.example.com"], options)).rejects.toThrow("refusing to act on the CloudPanel panel site or alias");
      await expect(executeDnsAction([verb, "--domain=x.panel.example.com"], options)).rejects.toThrow("refusing to act on the CloudPanel panel site or alias");
    }
    await executeDnsAction(["sync-sites"], options);
    const policy = JSON.parse(readFileSync(join(env.dir, "state", "policy.json"), "utf8")) as { assignments: Record<string, unknown>; knownSiteIds: number[] };
    expect(Object.keys(policy.assignments)).toContain("new.example.com");
    for (const name of ["clp.example.com", "cp.example.com", "x.panel.example.com"]) expect(policy.assignments).not.toHaveProperty([name]);
    expect(policy.knownSiteIds).toEqual([1, 2, 3, 4, 5]);
    expect(env.records().filter((record) => !record.includes(" new.example.com ") && !record.includes(" www.new.example.com "))).toEqual(before);
  });

  test("exposes an existing CloudPanel custom domain for one-click adoption and keeps Ask-first notices accurate", async () => {
    const env = setup();
    await env.act("save-connection", { token: TOKEN });
    env.custom.current = { name: "cp.example.com", issued: true };
    const state = await env.act("list");
    expect(state.panelHost).toBeNull();
    expect(state.customDomain).toEqual({ name: "cp.example.com", issued: true });
    const html = dashboardContent(state);
    expect(html).toContain("cp.example.com");
    expect(html).toContain("Manage in Cloudflare");
    expect(html).toContain("dnsAdoptPanelHost");

    const saved = await env.act("set-panel-host", { name: "panel.example.com" });
    expect(saved.notice).toContain("Turn on Automatic");
    expect(saved.notice).not.toContain("point to this server");
  });

  test("removing it leaves its records in Cloudflare, listed with the records of deleted sites", async () => {
    const env = setup();
    env.unprotected();
    await env.automatic();
    await env.apply("set-panel-host", { name: "panel.example.com" });
    const removed = await env.act("set-panel-host", { name: null });
    expect(removed.panelHost).toBeNull();
    expect(removed.orphans).toEqual([{ domain: "panel.example.com", zone: "example.com", records: 2 }]);
    expect(env.records()).toEqual(["A panel.example.com 203.0.113.10", "AAAA panel.example.com 2001:db8::10"]);
    const status = JSON.parse(readFileSync(join(env.dir, "state", "status.json"), "utf8"));
    expect(status.plans["panel.example.com"]).toBeUndefined();
  });

  test("the certificate watcher does nothing while DNS is disabled", async () => {
    const env = setup();
    await env.automatic();
    await env.apply("set-panel-host", { name: "panel.example.com" });
    rmSync(join(env.dir, "dns.conf"));
    env.custom.current = { name: "panel.example.com", issued: true };
    const calls = env.cf.calls.length;
    expect(await DNS_ADDON.certificates!.run(env.options)).toBeNull();
    expect(env.cf.calls.length).toBe(calls);
  });

  test("hands off to an unobstructed proxied zone wildcard once CloudPanel's certificate is issued", async () => {
    const env = setup();
    env.unprotected();
    env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
    await env.automatic();
    const saved = await env.apply("set-panel-host", { name: "k7m2p9x4.example.com" });
    expect(saved.panelHost!.plan!.wildcard).toBeUndefined();
    // Unproxied records are created temporarily so Let's Encrypt reaches CloudPanel directly.
    expect(env.records()).toEqual([
      "A *.example.com 203.0.113.10 proxied", "A k7m2p9x4.example.com 203.0.113.10",
      "AAAA *.example.com 2001:db8::10 proxied", "AAAA k7m2p9x4.example.com 2001:db8::10",
    ]);

    env.custom.current = { name: "k7m2p9x4.example.com", issued: true };
    expect(await DNS_ADDON.certificates!.run(env.options)).toBe("k7m2p9x4.example.com is proxied through Cloudflare");
    expect(env.records()).toEqual([
      "A *.example.com 203.0.113.10 proxied", "AAAA *.example.com 2001:db8::10 proxied",
    ]);
    const state = await env.act("list");
    expect(state.panelHost!.plan!.wildcard).toBe("*.example.com");
    expect(dashboardContent(state)).toContain("via *.example.com");
    // The card has no Details, so it names what manages the hostname, with the connection once there are several.
    const second = { ...state.connections[0]!, id: "cf-2", label: "Second" };
    const card = (view: typeof state) => dashboardContent(view).split('<div class="dns-panel-host-status">')[1]!.split("</div>")[0]!;
    const connection = state.panelHost!.plan!.zone!.connection;
    expect(card(state)).toBe('<span class="badge tone-ok">In sync</span><span class="hint">*.example.com</span>');
    expect(card({ ...state, connections: [...state.connections, second] })).toContain(`>*.example.com · ${connection}</span>`);
    expect(card({ ...saved, connections: [...saved.connections, second] })).toContain(`>example.com · ${connection}</span>`);
    expect(state.log.filter((line) => line.cause === "Panel certificate" && line.action === "delete").map((line) => line.detail)).toEqual(
      expect.arrayContaining([expect.stringContaining("covered by *.example.com")]),
    );

    // Removing panelHost after wildcard handoff leaves no phantom orphans.
    const removed = await env.act("set-panel-host", { name: null });
    expect(removed.orphans).toEqual([]);
  });

  test("the page offers a Random button, zone suggestions, safe base detection and accurate pending copy", async () => {
    const env = setup();
    await env.automatic();
    const state = await env.act("list");
    expect(state.zones).toEqual(["example.com"]);
    expect("zoneNames" in state.connections[0]!).toBe(false);
    const html = dashboardContent(state);
    expect(html).toContain('placeholder="k7m2p9x4.example.com"');
    expect(html).toContain('<datalist id="dns-zone-list"><option value="example.com"></option></datalist>');
    expect(html).toContain('onclick="dnsRandomPanelHost()"');

    // While pending changes remain in Ask first, do not claim the custom domain is already proxied via the wildcard.
    const pendingHtml = dashboardContent({
      ...state,
      automatic: false,
      panelHost: {
        name: "k7m2p9x4.example.com", problem: null, customDomain: { name: "k7m2p9x4.example.com", issued: true },
        plan: {
          domain: "k7m2p9x4.example.com", httpProfileId: PANEL_PROFILE_ID, mailProfileId: null, mode: "report",
          zone: { id: "0".repeat(32), name: "example.com", status: "active", nameServers: [], account: "Agency", connection: "Agency" },
          changes: [{ action: "delete", subject: "A k7m2p9x4.example.com", detail: "203.0.113.10 · DNS only · covered by *.example.com" }],
          problems: [], zoneChoices: [], certificateNames: [], panel: true, wildcard: "*.example.com",
        },
      },
    });
    expect(pendingHtml).not.toContain("proxied through Cloudflare via *.example.com");
    expect(pendingHtml).toContain("DNS asks first");

    // Verify client-side random label and base domain helpers directly.
    const clientSource = readFileSync(join(import.meta.dir, "../addons/dns/app/views.client.js"), "utf8");
    const helperBlock = clientSource.slice(clientSource.indexOf("function dnsRandomLabel()"), clientSource.indexOf("function dnsRandomPanelHost()"));
    const makeHelpers = (dnsState: Record<string, unknown>) =>
      new Function("dnsState", "crypto", `${helperBlock}\nreturn { dnsRandomLabel, dnsPanelBase };`)(dnsState, crypto) as {
        dnsRandomLabel: () => string;
        dnsPanelBase: (value: string, savedBase: string) => string;
      };
    const { dnsRandomLabel, dnsPanelBase } = makeHelpers({ zones: ["example.com", "sub.example.org"], panelHost: null });
    for (let i = 0; i < 20; i++) expect(dnsRandomLabel()).toMatch(/^[a-hjkmnp-z][a-hjkmnp-z2-9]{7}$/);
    expect(dnsPanelBase("old.example.com", "")).toBe("example.com");
    expect(dnsPanelBase("a.sub.example.org", "")).toBe("sub.example.org");
    // Multi-part TLD without a matching connected zone keeps the full domain instead of dropping to co.uk.
    expect(dnsPanelBase("example.co.uk", "")).toBe("example.co.uk");
    expect(dnsPanelBase("k7m2p9x4.example.co.uk", "example.co.uk")).toBe("example.co.uk");
    expect(dnsPanelBase("https://example.com", "")).toBe("");
    expect(dnsPanelBase("a..b", "")).toBe("");
    expect(makeHelpers({ zones: ["only.example"], panelHost: null }).dnsPanelBase("", "")).toBe("only.example");
    expect(makeHelpers({ zones: ["a.example", "b.example"], panelHost: null }).dnsPanelBase("", "")).toBe("");
  });

  test("clearing one role from a site that keeps the other does not promise every record stays as it is", async () => {
    const clientSource = readFileSync(join(import.meta.dir, "../addons/dns/app/views.client.js"), "utf8");
    const block = clientSource.slice(clientSource.indexOf("async function dnsAssignSelected()"), clientSource.indexOf("async function dnsSetDefault("));
    const dialogText = async (automatic: boolean, row: Record<string, string>) => {
      const asked: string[] = [];
      const pickers: Record<string, { value: string }> = { "bulk-http": { value: "-" }, "bulk-mail": { value: "" } };
      const run = new Function("dnsState", "selectedRows", "CLP_ROOT", "notify", "confirmAction", "dnsPost", "dnsProfile", "plural",
        `${block}\nreturn dnsAssignSelected();`);
      await run({ automatic }, () => [{ dataset: { domain: "example.com", ...row } }], { getElementById: (id: string) => pickers[id] },
        () => {}, async (options: { text: string }) => { asked.push(options.text); return false; }, () => {},
        (id: string) => ({ name: id }), (n: number, word: string) => `${n} ${word}`);
      return asked[0];
    };
    expect(await dialogText(true, { httpProfileId: "web", mailProfileId: "google" })).toContain("DNS may ask to apply changes for the role a site keeps");
    expect(await dialogText(true, { httpProfileId: "web" })).toBe("Existing DNS records are left as they are.");
    expect(await dialogText(false, { httpProfileId: "web", mailProfileId: "google" })).toBe("Existing DNS records are left as they are.");
  });

  test("assigning a waiting site the role it already has asks for its review", async () => {
    const clientSource = readFileSync(join(import.meta.dir, "../addons/dns/app/views.client.js"), "utf8");
    const block = clientSource.slice(clientSource.indexOf("async function dnsAssignSelected()"), clientSource.indexOf("async function dnsSetDefault("));
    const env = setup();
    await env.act("save-connection", { token: TOKEN });
    await env.act("assign", { domains: ["shop.example.com"], httpProfileId: "web" });
    const state = await env.act("list");
    const assign = async (held: boolean) => {
      const site = { ...state.sites.find((entry) => entry.domain === "shop.example.com")! };
      if (held) site.plan = { ...site.plan!, held: true };
      const row = dashboardContent({ ...state, sites: [site] }).match(/<tr data-domain="shop\.example\.com"[^>]*>/)![0];
      // As the browser reads the row: a bare attribute is there, and empty.
      const dataset = Object.fromEntries([...row.matchAll(/ data-([a-z-]+)(?:="([^"]*)")?/g)].map(([, name, value]) => [name!.replace(/-(.)/g, (_all, letter: string) => letter.toUpperCase()), value ?? ""]));
      const posted: unknown[] = [], said: string[] = [];
      await new Function("dnsState", "selectedRows", "CLP_ROOT", "notify", "confirmAction", "dnsPost", "dnsProfile", "plural", "setPicking", `${block}\nreturn dnsAssignSelected();`)(
        { automatic: true }, () => [{ dataset }], { getElementById: (id: string) => ({ value: id === "bulk-http" ? "web" : "" }) },
        (text: string) => said.push(text), async () => true, (...call: unknown[]) => posted.push(call), (id: string) => ({ name: id }), String, () => {});
      return { posted, said };
    };
    expect(await assign(true)).toEqual({ posted: [["/api/assign", { domains: ["shop.example.com"], httpProfileId: "web" }]], said: [] });
    expect(await assign(false)).toEqual({ posted: [], said: ["Those sites already have those roles; nothing to change."] });
  });

  test("panel-host-helper answers from local state alone without calling Cloudflare", async () => {
    const env = setup();
    const before = await env.act<PanelHostHelper>("panel-host-helper");
    expect(before).toEqual({
      connected: false,
      hasCloudflare: false,
      hasPowerDns: false,
      zones: [],
      panelHost: null,
    });
    expect(env.cf.calls.length).toBe(0);

    await env.act("save-connection", { token: TOKEN });
    await env.act("set-panel-host", { name: "panel.example.com" });
    const callsBeforeHelper = env.cf.calls.length;
    const after = await env.act<PanelHostHelper>("panel-host-helper");
    expect(after).toEqual({
      connected: true,
      hasCloudflare: true,
      hasPowerDns: false,
      zones: ["example.com"],
      panelHost: "panel.example.com",
    });
    expect(env.cf.calls.length).toBe(callsBeforeHelper);
  });

  test("prepareOnly confirms and writes only the panel hostname in Ask first mode without touching other sites", async () => {
    const env = setup();
    await env.act("save-connection", { token: TOKEN });
    // Assign another site in the same zone to the Web profile (which wants ssl: strict, alwaysHttps: true, and its own A/AAAA records).
    const initial = await env.act("list");
    const webId = initial.profiles.find((p) => p.name === "Web")!.id;
    await env.act("assign", { domains: ["shop.example.com"], profileId: webId });
    expect(env.cf.writes()).toEqual([]);

    const prepared = await env.act("set-panel-host", { name: "panel.example.com", prepareOnly: true });
    expect(prepared.automatic).toBe(false);
    expect(prepared.review).toBeDefined();
    expect(prepared.review!.blocked).toBe(false);
    expect(prepared.review!.sites).toHaveLength(1);
    const plan = prepared.review!.sites[0]!;
    expect(plan.domain).toBe("panel.example.com");
    expect(plan.zone).toMatchObject({ name: "example.com", status: "active", nameServers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] });
    expect(plan.changes.map((c) => c.subject).sort()).toEqual(["A panel.example.com", "AAAA panel.example.com", "Config rule", "Redirect rule"]);
    expect(env.cf.writes()).toEqual([]);

    const confirmed = await env.act("confirm", { token: prepared.review!.token });
    expect(confirmed.automatic).toBe(false);
    expect(confirmed.panelHost).toMatchObject({ name: "panel.example.com", problem: null });
    expect(confirmed.panelHost!.plan!.zone).toMatchObject({ name: "example.com", status: "active", nameServers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] });
    expect(confirmed.panelHost!.plan!.problems).toEqual([]);
    expect(confirmed.panelHost!.plan!.changes).toEqual([]);
    // Only panel.example.com's rules and records were written; shop.example.com and whole-zone ssl/alwaysHttps were untouched.
    expect(env.records()).toEqual(["A panel.example.com 203.0.113.10 proxied", "AAAA panel.example.com 2001:db8::10 proxied"]);
    const zone = env.cf.zones[0]!;
    expect(env.cf.settings.has(`${zone.id}:ssl`)).toBe(false);
    expect(env.cf.settings.has(`${zone.id}:always_use_https`)).toBe(false);
    expect(confirmed.sites.find((s) => s.domain === "shop.example.com")!.plan).not.toBeNull();
  });

  test("prepareOnly without the SSL exception works in Automatic mode and lets an unproxied wildcard cover the name", async () => {
    const env = setup();
    env.unprotected();
    await env.automatic();
    const prepared = await env.act("set-panel-host", { name: "panel.example.com", prepareOnly: true });
    expect(prepared.review).toBeDefined();
    expect(prepared.review!.sites).toHaveLength(1);
    const confirmed = await env.act("confirm", { token: prepared.review!.token });
    expect(confirmed.automatic).toBe(true);
    expect(env.records()).toEqual(["A panel.example.com 203.0.113.10", "AAAA panel.example.com 2001:db8::10"]);

    // An unobstructed unproxied wildcard covers a new panel hostname with no A/AAAA creates.
    env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: false });
    env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: false });
    const wildPrepared = await env.act("set-panel-host", { name: "k7m2p9x4.example.com", prepareOnly: true });
    expect(wildPrepared.review!.blocked).toBe(false);
    expect(wildPrepared.review!.sites[0]!.wildcard).toBe("*.example.com");
    expect(wildPrepared.review!.sites[0]!.changes.map((change) => change.action)).toEqual(["note"]);
    const wildConfirmed = await env.act("confirm", { token: wildPrepared.review!.token });
    expect(wildConfirmed.panelHost!.plan!.wildcard).toBe("*.example.com");
    expect(wildConfirmed.panelHost!.plan!.zone!.status).toBe("active");
    expect(env.records().filter((r) => r.includes("k7m2p9x4.example.com"))).toEqual([]);
  });

  test("prepareOnly returns pending zone status and nameservers when the zone is not active", async () => {
    const env = setup();
    env.cf.zones[0]!.status = "pending";
    await env.act("save-connection", { token: TOKEN });

    const prepared = await env.act("set-panel-host", { name: "panel.example.com", prepareOnly: true });
    expect(prepared.review!.sites[0]!.zone).toMatchObject({
      name: "example.com",
      status: "pending",
      nameServers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
    });
    const confirmed = await env.act("confirm", { token: prepared.review!.token });
    expect(confirmed.panelHost!.plan!.zone).toMatchObject({
      name: "example.com",
      status: "pending",
      nameServers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
    });
    expect(env.records()).toEqual(["A panel.example.com 203.0.113.10", "AAAA panel.example.com 2001:db8::10"]);
  });

  test("prepareOnly refuses an empty name and re-reviews when Cloudflare changes before confirmation", async () => {
    const env = setup();
    await env.act("save-connection", { token: TOKEN });
    await expect(env.act("set-panel-host", { name: "", prepareOnly: true })).rejects.toThrow("Enter the panel hostname");

    const prepared = await env.act("set-panel-host", { name: "panel.example.com", prepareOnly: true });
    // Drift in Cloudflare between preview and confirm triggers a fresh single-host review.
    env.cf.record("example.com", { type: "A", name: "panel.example.com", content: "198.51.100.9", proxied: false });
    const drift = await env.act("confirm", { token: prepared.review!.token });
    expect(drift.review).toBeDefined();
    expect(drift.notice).toContain("Cloudflare changed");
    expect(drift.review!.sites).toHaveLength(1);
    expect(drift.review!.sites[0]!.changes.some((c) => c.action === "update" && c.subject === "A panel.example.com")).toBe(true);
  });

  test("prepareOnly blocks when writing the panel hostname would remove another site's wildcard coverage", async () => {
    const env = setup();
    env.unprotected();
    env.sites.push(
      { id: 10, domain: "shop.branch.example.com", type: "php", createdAt: START - 86_400_000, selfSigned: false, cloudflareOnly: false },
      { id: 11, domain: "ancestor.example.com", type: "php", createdAt: START - 86_400_000, selfSigned: false, cloudflareOnly: false },
    );
    await env.act("save-connection", { token: TOKEN });
    const list = await env.act("list");
    const webId = list.profiles.find((p) => p.name === "Web")!.id;
    // Publish a proxied wildcard that covers shop.branch.example.com and ancestor.example.com.
    env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
    await env.act("assign", { domains: ["shop.branch.example.com", "ancestor.example.com"], profileId: webId });

    // 1. Ancestor blocking: preparing unproxied branch.example.com would shadow *.example.com for shop.branch.example.com.
    const blockedDesc = await env.act("set-panel-host", { name: "branch.example.com", prepareOnly: true });
    expect(blockedDesc.review!.blocked).toBe(true);
    expect(blockedDesc.review!.token).toBe("");
    expect(blockedDesc.review!.sites[0]!.problems.join("\n")).toContain("shop.branch.example.com");

    // 2. ENT blocking: preparing unproxied deep.ancestor.example.com would turn ancestor.example.com into an ENT.
    const blockedAnc = await env.act("set-panel-host", { name: "deep.ancestor.example.com", prepareOnly: true });
    expect(blockedAnc.review!.blocked).toBe(true);
    expect(blockedAnc.review!.token).toBe("");
    expect(blockedAnc.review!.sites[0]!.problems.join("\n")).toContain("ancestor.example.com");

    // 3. An unrelated hostname does not affect any site's wildcard coverage and succeeds.
    const ok = await env.act("set-panel-host", { name: "k7m2p9x4.example.com", prepareOnly: true });
    expect(ok.review!.blocked).toBe(false);
    expect(ok.review!.token).not.toBe("");
  });

  test("prepareOnly panel-host planning never calls Mailcow for dependent wildcard sites", async () => {
    const env = setup();
    env.sites.splice(0, env.sites.length, site(1, "example.com"), site(2, "mail-sub.a.example.com"));
    const zone = env.cf.zones[0]!;
    await env.act("save-connection", { token: TOKEN });
    await env.act("save-mailcow", { url: "https://mail.example.net", key: env.mailcow.apiKey });
    await env.act("assign", { domains: ["example.com"], httpProfileId: "web" });
    await env.act("assign", { domains: ["mail-sub.a.example.com"], httpProfileId: "web", mailProfileId: "mailcow" });
    await env.act("check");
    const mailCallsBefore = env.mailcow.calls.length;

    const prepared = await env.act("set-panel-host", { name: "a.example.com", prepareOnly: true });
    expect(prepared.review).toBeDefined();
    expect(env.mailcow.calls.length).toBe(mailCallsBefore);
    expect(zone.name).toBe("example.com");
  });

  test("blocks panel preparation when neither IPv4 nor IPv6 address will remain (existing and missing zones)", async () => {
    const env = setup();
    env.options.addresses = () => ({ ipv4: "", ipv6: "" });
    env.cf.record("example.com", { type: "A", name: "panel.example.com", content: "198.51.100.4", proxied: false });
    await env.act("save-connection", { token: TOKEN });

    // Existing zone with an existing address must block instead of offering to delete it or Continue empty.
    const existingBlocked = await env.act("set-panel-host", { name: "panel.example.com", prepareOnly: true });
    expect(existingBlocked.review!.blocked).toBe(true);
    expect(existingBlocked.review!.token).toBe("");
    expect(existingBlocked.review!.sites[0]!.problems.join(" ")).toContain("no IPv4 or IPv6 address");

    // Missing zone with zone creation enabled must also block when neither address is available.
    const missingBlocked = await env.act("set-panel-host", { name: "panel.brandnew.example", prepareOnly: true });
    expect(missingBlocked.review!.blocked).toBe(true);
    expect(missingBlocked.review!.token).toBe("");
    expect(missingBlocked.review!.sites[0]!.problems.join(" ")).toContain("no IPv4 or IPv6 address");
  });
});

describe("an issued custom-domain certificate", () => {
  const generate = (args: string[]): string => {
    const dir = mkdtempSync(join(tmpdir(), "panel-cert-"));
    dirs.push(dir);
    const result = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key"), "-out", join(dir, "cert"), "-days", "30", ...args]);
    if (!result.success) throw new Error(result.stderr.toString());
    return readFileSync(join(dir, "cert"), "utf8");
  };

  test("is not CloudPanel's self-signed placeholder, names the domain and has not expired", () => {
    const selfSigned = generate(["-subj", "/CN=panel.example.com", "-addext", "subjectAltName=DNS:panel.example.com"]);
    expect(issuedFor(selfSigned, "panel.example.com")).toBe(false);
    expect(issuedFor(null, "panel.example.com")).toBe(false);
    expect(issuedFor("not a certificate", "panel.example.com")).toBe(false);
  });

  test("is one a CA signed for that name", () => {
    const dir = mkdtempSync(join(tmpdir(), "panel-ca-"));
    dirs.push(dir);
    const run = (args: string[]) => {
      const result = Bun.spawnSync(["openssl", ...args], { cwd: dir });
      if (!result.success) throw new Error(result.stderr.toString());
    };
    run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "30", "-subj", "/CN=Test CA"]);
    run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=panel.example.com"]);
    writeFileSync(join(dir, "ext"), "subjectAltName=DNS:panel.example.com\n");
    run(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.crt", "-days", "30", "-extfile", "ext"]);
    const pem = readFileSync(join(dir, "leaf.crt"), "utf8");
    expect(issuedFor(pem, "panel.example.com")).toBe(true);
    expect(issuedFor(pem, "other.example.com")).toBe(false);
    expect(issuedFor(pem, "panel.example.com", Date.now() + 60 * 86_400_000)).toBe(false);
  });
});
