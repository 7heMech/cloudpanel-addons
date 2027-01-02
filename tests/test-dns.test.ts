import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionPermissions } from "../lib/cloudflare/access";
import { cloudflarePathsFor, saveCloudflareConnection } from "../lib/cloudflare/store";
import { seededPolicy } from "../addons/dns/presets";
import { dnsTokenHolds, executeDnsAction, panelSites, type DnsReply, type ProvisionReply, type SiteDnsStatus } from "../addons/dns/action";
import { detectAddresses, type Addresses } from "../addons/dns/addresses";
import { NO_LOOK } from "../lib/addresses";
import { tryAcquireFileLockSync } from "../lib/file-lock";
import { DNS_ADDON } from "../addons/dns/addon";
import { cloudflareEdgeMigrationPending, migrateCloudflareEdgeFromDns } from "../addons/firewall/migration";
import { readEdgeConfig } from "../addons/firewall/edge";
import { ADDONS } from "../addons/catalog";
import { repairTargets } from "../cli/repair";
import type { PanelSite, SitePlan } from "../addons/dns/engine";
import { MAX_ATTEMPTS, NEW_SITE_WINDOW, dueRequests, type SslRequest } from "../addons/dns/ssl";
import { dashboardContent } from "../addons/dns/app/views";
import { FakeCloudflare, FakeMailcow, MAILCOW_KEY, policy, routed } from "./fixtures/dns-api";

const TOKEN = "cf-agency-token-0123456789abcdef";
const SECOND_TOKEN = "cf-church-token-0123456789abcdef";
const START = Date.parse("2026-10-18T10:00:00Z");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function site(id: number, domain: string, extra: Partial<PanelSite> = {}): PanelSite {
  return { id, domain, type: "php", createdAt: START - 86_400_000, selfSigned: false, cloudflareOnly: false, ...extra };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "dns-test-"));
  dirs.push(dir);
  writeFileSync(join(dir, "dns.conf"), "enabled");
  const cf = new FakeCloudflare();
  const mc = new FakeMailcow();
  const agency = cf.account("Agency");
  const church = cf.account("Church");
  cf.token(TOKEN, { owner: "user", accounts: [agency], zoneEdit: true });
  cf.token(SECOND_TOKEN, { owner: "user", accounts: [church, agency] });
  cf.zone("example.com", agency);
  const sites: PanelSite[] = [site(1, "example.com"), site(2, "shop.example.com")];
  const issued: { domain: string; alternatives: string[] }[] = [];
  const clock = { now: START, issue: false };
  /** Milliseconds each token's Cloudflare calls take, to reorder concurrent reads. */
  const latency = new Map<string, number>();
  const fetch = routed(cf, mc);
  const addresses: Addresses = { ipv4: "203.0.113.10", ipv6: "2001:db8::10" };
  const env = {
    /** Requests that get no reply, as when Cloudflare hangs. */
    unanswered: undefined as ((method: string, address: string) => boolean) | undefined,
    /** Runs while CloudPanel's CLI would. */
    onIssue: undefined as ((domain: string) => Promise<void>) | undefined,
    dir, cf, mc, agency, church, sites, issued, clock, addresses, latency,
    setAutoSsl(addonEnabled: boolean, autoSsl: boolean, mode = 0o600): void {
      const configPath = join(dir, "panel-tweaks.conf");
      const tweaksPath = join(dir, "panel-tweaks.json");
      if (addonEnabled) writeFileSync(configPath, "enabled");
      else rmSync(configPath, { force: true });
      writeFileSync(tweaksPath, JSON.stringify({ version: 1, autoSsl }), { mode });
      chmodSync(tweaksPath, mode);
    },
    async act<T = DnsReply>(verb: string, body?: unknown, args: string[] = []): Promise<T> {
      return await executeDnsAction([verb, ...args], {
        paths: {
          configFile: join(dir, "dns.conf"), stateDir: join(dir, "state"), smtpConfig: join(dir, "smtp.json"),
          panelTweaksConfig: join(dir, "panel-tweaks.conf"), panelTweaksFile: join(dir, "panel-tweaks.json"),
          lockFile: join(dir, "dns.lock"), panelDb: join(dir, "db.sq3"), rootUid: process.getuid!(), clpctl: "/bin/false",
        },
        processUid: 0,
        input: body === undefined ? undefined : JSON.stringify(body),
        fetch: async (address, init) => {
          const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
          const delay = latency.get(token);
          if (delay) await Bun.sleep(delay);
          if (env.unanswered?.(init?.method ?? "GET", String(address))) throw new TypeError("fetch failed");
          return fetch(address, init);
        },
        sites: () => sites,
        addresses: () => ({ ...addresses }),
        issue: async (domain, alternatives) => {
          issued.push({ domain, alternatives });
          await env.onIssue?.(domain);
          return clock.issue;
        },
        now: () => clock.now,
      }) as T;
    },
    async connect(token = TOKEN): Promise<DnsReply> {
      return env.act("save-connection", { token });
    },
    /** Turn on Automatic through its review, as the page does. */
    async automatic(): Promise<DnsReply> {
      const reply = await env.act("set-automatic", { automatic: true });
      if (!reply.review) return reply;
      expect(reply.review.blocked).toBe(false);
      return env.act("confirm", { token: reply.review.token });
    },
    records(zone = "example.com") {
      return cf.recordsOf(zone).map((record) => `${record.type} ${record.name} ${record.content}${record.proxied ? " proxied" : ""}`).sort();
    },
  };
  return env;
}

test("repair queues DNS with a runtime bound and leaves a running pass alone", () => {
  const original = Bun.spawnSync;
  const calls: string[][] = [];
  let active = false;
  try {
    // @ts-expect-error test mock
    Bun.spawnSync = (args: string[]) => {
      calls.push(args);
      const ok = args[0] !== "systemctl" || active;
      return { success: ok, stdout: "", stderr: "", exitCode: ok ? 0 : 3 };
    };
    DNS_ADDON.repair!.run();
    expect(calls[1]).toContain("--unit=clp-addon-dns-reconcile");
    expect(calls[1]).toContain("--property=RuntimeMaxSec=1800");
    expect(calls[1]!.slice(-4)).toEqual(["/usr/local/bin/clp-addons", "action", "dns", "reconcile"]);
    active = true;
    calls.length = 0;
    DNS_ADDON.repair!.run();
    expect(calls).toEqual([["systemctl", "is-active", "--quiet", "clp-addon-dns-reconcile"]]);
  } finally {
    Bun.spawnSync = original;
  }
});

test("queued DNS work does nothing after DNS has been disabled", async () => {
  const env = setup();
  await env.connect();
  await env.act("assign", { domains: ["example.com"], profileId: "web" });
  await env.automatic();
  const before = readFileSync(join(env.dir, "state", "status.json"), "utf8");
  const calls = env.cf.calls.length;
  rmSync(join(env.dir, "dns.conf"));
  env.sites.push(site(3, "new.example.com"));
  await env.act("reconcile");
  await env.act("sync-sites");
  expect(env.cf.calls.length).toBe(calls);
  expect(readFileSync(join(env.dir, "state", "status.json"), "utf8")).toBe(before);
});

describe("connecting Cloudflare", () => {
  test("a first visit offers the seeded profiles and asks first", async () => {
    const env = setup();
    const state = await env.act("list");
    expect(state.profiles.map((profile) => profile.name)).toEqual(["Web", "Google Workspace", "DMARC"]);
    expect(state.presets.map((preset) => preset.id)).toEqual(["web", "google"]);
    expect(state.automatic).toBe(false);
    expect(state.connections).toEqual([]);
    expect(env.cf.calls).toEqual([]);
  });

  // Unconfigured DNS shows only the focused setup card; once connected, the Activity section shows the Change log empty state.
  test("a connection another addon made is used, without the guide or a token of its own", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "A", name: "example.com", content: "203.0.113.10", proxied: true });
    const paths = cloudflarePathsFor({ stateDir: join(env.dir, "state"), lockFile: join(env.dir, "dns.lock"), rootUid: process.getuid!() }, "/");
    const { id } = await saveCloudflareConnection({ token: TOKEN }, { paths, fetch: env.cf.fetch });
    const state = await env.act("list");
    expect(state.connections).toMatchObject([{ id, label: "Agency", active: true, zones: 1 }]);
    const html = dashboardContent(state);
    expect(html).not.toContain("Set up DNS");
    expect(html).toContain("Edit token ↗");
    const checked = await env.act("check");
    expect(checked.sites.every((site) => site.plan || site.fit?.read)).toBe(true);
  });

  test("first run hides empty sections, and once connected the change log says why it is empty", async () => {
    const env = setup();
    const fresh = await env.act("list");
    expect(fresh.log).toEqual([]);
    const unconfigured = dashboardContent(fresh);
    expect(unconfigured).toContain("Set up DNS");
    expect(unconfigured).not.toContain("<h2>Change log</h2>");
    expect(unconfigured).not.toContain("section-shell");

    await env.connect();
    const state = await env.act("list");
    const asking = dashboardContent(state);
    expect(asking).toContain("section-shell");
    for (const section of ["sites", "profiles", "mailcow", "settings", "activity"]) {
      expect(asking).toContain(`data-section-panel="${section}"`);
    }
    expect(asking).toContain('onclick="dnsCheck(this)">Check now</button>');
    expect(asking).toContain("<h2>Change log</h2>");
    expect(asking).toContain("DNS asks first, so it writes nothing until you turn on Automatic.");
    expect(asking).not.toContain("dns-log-table");
    const automatic = dashboardContent({ ...state, automatic: true });
    expect(automatic).toContain('<div class="empty">No changes yet.</div>');
  });

  test("a token is verified, its accounts and zones found, and it never comes back to the page", async () => {
    const env = setup();
    env.cf.zone("example.org", env.church);
    const reply = await env.connect(SECOND_TOKEN);
    expect(reply.connections).toHaveLength(1);
    expect(reply.connections[0]).toMatchObject({ label: "Church, Agency", active: true, zones: 2, hasToken: true });
    expect(reply.accounts.map((account) => account.label)).toEqual(["Church (Church, Agency)", "Agency (Church, Agency)"]);
    expect(JSON.stringify(reply)).not.toContain(SECOND_TOKEN);
    expect(JSON.stringify(await env.act("list"))).not.toContain(SECOND_TOKEN);
    const secrets = join(env.dir, "state", "cloudflare", "secrets.json");
    expect(statSync(secrets).mode & 0o777).toBe(0o600);
    expect(readFileSync(secrets, "utf8")).toContain(SECOND_TOKEN);
  });

  test("a token Cloudflare refuses is not saved, and the error does not repeat it", async () => {
    const env = setup();
    const bad = "cf-not-a-real-token-000000000";
    const error = await env.connect(bad).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(bad);
    expect((await env.act("list")).connections).toEqual([]);
  });
});

describe("Ask first and Automatic", () => {
  test("Ask first reads and writes nothing", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    const state = await env.act("check");
    expect(env.cf.writes()).toEqual([]);
    const plan = state.sites.find((entry) => entry.domain === "example.com")!.plan!;
    expect(plan.changes.map((change) => `${change.action} ${change.subject}`)).toContain("create A example.com");
  });

  test("Automatic starts only once its plan is confirmed, then makes it, keeps it and logs it", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    const review = await env.act("set-automatic", { automatic: true });
    expect(review.review!.sites.map((plan) => plan.domain)).toEqual(["example.com"]);
    expect(review.review!.confirmLabel).toBe("Apply and turn on Automatic");
    expect(review.automatic).toBe(false);
    expect(env.cf.writes()).toEqual([]);

    const confirmed = await env.act("confirm", { token: review.review!.token });
    expect(confirmed.automatic).toBe(true);
    expect(confirmed.log.map((line) => `${line.cause}: ${line.action} ${line.subject}`)).toContain("Confirmed review: create A example.com");
    expect(env.records()).toEqual([
      "A *.example.com 203.0.113.10 proxied", "A example.com 203.0.113.10 proxied",
      "AAAA *.example.com 2001:db8::10 proxied", "AAAA example.com 2001:db8::10 proxied",
    ]);
    // Whole-zone SSL/Always-HTTPS/rulesets belong to Firewall's Cloudflare edge section, not DNS profiles.
    const zone = env.cf.zones[0]!;
    expect(env.cf.settings.get(`${zone.id}:ssl`)).toBeUndefined();
    expect(env.cf.settings.get(`${zone.id}:always_use_https`)).toBeUndefined();
    expect(env.cf.rulesets.get(`${zone.id}:http_config_settings`)).toBeUndefined();

    const writes = env.cf.writes().length;
    const state = await env.act("check");
    expect(env.cf.writes().length).toBe(writes);
    expect(state.sites.find((entry) => entry.domain === "example.com")!.plan!.changes).toEqual([]);
    expect(state.log).toHaveLength(confirmed.log.length);

    // Asking first again is saved at once and writes nothing.
    const off = await env.act("set-automatic", { automatic: false });
    expect(off.review).toBeUndefined();
    expect(off.automatic).toBe(false);
    expect(env.cf.writes().length).toBe(writes);
  });

  test("Automatic deletes conflicting records at the names it writes, and nothing else", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "A", name: "example.com", content: "198.51.100.4" });
    env.cf.record("example.com", { type: "CNAME", name: "*.example.com", content: "old-host.example.net" });
    env.cf.record("example.com", { type: "TXT", name: "example.com", content: '"google-site-verification=abc"' });
    env.cf.record("example.com", { type: "MX", name: "example.com", content: "mx.elsewhere.example", priority: 5 });
    env.cf.record("example.com", { type: "A", name: "legacy.example.com", content: "198.51.100.4" });
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    const review = await env.act("set-automatic", { automatic: true });
    expect(review.review!.sites[0]!.changes.filter((change) => change.action === "delete").map((change) => change.subject)).toEqual(["CNAME *.example.com"]);
    await env.act("confirm", { token: review.review!.token });
    expect(env.records()).toEqual([
      "A *.example.com 203.0.113.10 proxied", "A example.com 203.0.113.10 proxied", "A legacy.example.com 198.51.100.4",
      "AAAA *.example.com 2001:db8::10 proxied", "AAAA example.com 2001:db8::10 proxied",
      "MX example.com mx.elsewhere.example", 'TXT example.com "google-site-verification=abc"',
    ]);
  });

  test("legacy zone property on a profile payload is ignored without error", async () => {
    const env = setup();
    await env.connect();
    const state = await env.act("list");
    const web = state.profiles.find((profile) => profile.id === "web")!;
    const saved = await env.act("save-profile", { ...web, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ["203.0.113.7"] } });
    expect(saved.profiles.find((profile) => profile.id === "web")).not.toHaveProperty("zone");
  });

  test("preserves unmigrated legacy zone blocks across DNS saves and gates DNS repair until migration succeeds", async () => {
    const env = setup();
    await env.connect();
    await env.act("set-default", { httpProfileId: "web" });

    // Inject a legacy `zone` block into dns/policy.json as if upgrade migration failed on dns.lock.
    const policyPath = join(env.dir, "state", "policy.json");
    const rawPolicy = JSON.parse(readFileSync(policyPath, "utf8"));
    rawPolicy.profiles = rawPolicy.profiles.map((profile: Record<string, unknown>) =>
      profile.id === "web"
        ? { ...profile, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ["203.0.113.7"] } }
        : profile);
    writeFileSync(policyPath, `${JSON.stringify(rawPolicy, null, 2)}\n`, { mode: 0o600 });

    // repairTargets excludes DNS when startup migration failed while edge migration is still pending.
    const pending = () => cloudflareEdgeMigrationPending({ dnsPolicy: policyPath });
    expect(pending()).toBe(true);
    const enabled = [ADDONS.dns!, ADDONS.firewall!];
    expect(repairTargets(enabled, true, pending).map((s) => s.name)).toEqual(["firewall"]);
    expect(repairTargets(enabled, false, pending).map((s) => s.name)).toEqual(["dns", "firewall"]);

    // Even if a DNS check runs before migration (adopting a new site and calling savePolicy),
    // the legacy `zone` block stays intact on disk until migrateCloudflareEdgeFromDns runs.
    env.sites.push(site(99, "new-before-mig.example.com", { createdAt: START }));
    await env.act("check");
    const afterCheck = JSON.parse(readFileSync(policyPath, "utf8"));
    expect(afterCheck.assignments["new-before-mig.example.com"]).toEqual({ http: "web", mail: null });
    expect(afterCheck.profiles.find((p: Record<string, unknown>) => p.id === "web").zone).toEqual({
      ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ["203.0.113.7"],
    });

    // Migration still finds and moves the legacy zone defaults into Firewall, then clears `zone`.
    const fwStateDir = join(env.dir, "firewall-state");
    const uid = process.getuid!();
    const undo = migrateCloudflareEdgeFromDns(() => {}, {
      dnsPolicy: policyPath,
      dnsConfig: join(env.dir, "dns.conf"),
      cloudflareStateDir: join(env.dir, "state", "cloudflare"),
      firewallConfig: join(env.dir, "firewall.conf"),
      firewallPolicy: join(fwStateDir, "policy.json"),
      firewallStateDir: fwStateDir,
      edgeConfig: join(fwStateDir, "cloudflare-edge.json"),
      visitorIpState: join(fwStateDir, "visitor-ip.json"),
      firewallWasEnabled: true,
      rootUid: uid,
    });
    expect(undo).not.toBeNull();
    const migratedEdge = readEdgeConfig({ paths: { stateDir: fwStateDir, rootUid: uid } });
    expect(migratedEdge.defaults).toEqual({
      ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ["203.0.113.7"],
    });
    expect(pending()).toBe(false);
    expect(repairTargets(enabled, true, pending).map((s) => s.name)).toEqual(["dns", "firewall"]);
  });

  test("records another current site writes at are never removed with a deleted site's", async () => {
    const env = setup();
    env.sites.push(site(3, "blog.example.com"));
    await env.connect();
    const state = await env.act("list");
    const web = state.profiles.find((profile) => profile.id === "web")!;
    // Both sites publish the same verification value at the zone's own name.
    await env.act("save-profile", { ...web, records: [...web.records, { type: "TXT", name: "_verify.{zone}", content: "token=1", ttl: 1 }] });
    await env.act("assign", { domains: ["blog.example.com", "shop.example.com"], profileId: "web" });
    const enforced = await env.automatic();
    // The second site finds the record the first one wrote, rather than creating it again.
    expect(enforced.sites.flatMap((entry) => entry.plan?.problems ?? [])).toEqual([]);
    expect(env.records().filter((record) => record.startsWith("TXT _verify."))).toEqual(['TXT _verify.example.com "token=1"']);
    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    const review = await env.act("remove-records", { domain: "shop.example.com" });
    expect(review.review!.sites[0]!.changes.map((change) => change.subject).sort()).toEqual(["A shop.example.com", "AAAA shop.example.com"]);
  });

  test("a dashboard edit to a managed record is put back by the next check", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.automatic();
    const a = env.cf.recordsOf("example.com").find((record) => record.type === "A" && record.name === "example.com")!;
    a.content = "198.51.100.99";
    a.proxied = false;
    await env.act("check");
    expect(env.records()).toContain("A example.com 203.0.113.10 proxied");
  });

  test("an address that can no longer be detected stops its sites rather than removing their records", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.automatic();
    const before = env.records();
    // CloudPanel's cached public IPv4 expired on a server behind NAT, and a second IPv6 appeared.
    env.addresses.ipv4 = null;
    env.addresses.ipv6 = null;
    const state = await env.act("check");
    expect(env.records()).toEqual(before);
    expect(state.sites.find((entry) => entry.domain === "example.com")!.plan!.problems[0]).toContain("IPv4 address could not be detected");
    // A server with no IPv6 at all is different: its AAAA records go.
    env.addresses.ipv4 = "203.0.113.10";
    env.addresses.ipv6 = "";
    await env.act("check");
    expect(env.records().filter((record) => record.startsWith("AAAA"))).toEqual([]);
  });

  test("editing a profile's records once Automatic is reviewed, renaming it is not", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.automatic();
    const web = (await env.act("list")).profiles.find((profile) => profile.id === "web")!;
    const renamed = await env.act("save-profile", { ...web, name: "Websites" });
    expect(renamed.review).toBeUndefined();
    expect(renamed.profiles.find((profile) => profile.id === "web")!.name).toBe("Websites");
    const changed = await env.act("save-profile", { ...web, records: [...web.records, { type: "TXT", name: "_dmarc.{domain}", content: "v=DMARC1; p=none", ttl: 1 }] });
    expect(changed.review!.sites[0]!.changes.map((change) => `${change.action} ${change.subject}`)).toEqual(["create TXT _dmarc.example.com"]);
    // A row taken out stops being kept; what it wrote stays.
    const fewer = await env.act("save-profile", { ...web, records: web.records.filter((record) => record.type === "A") });
    expect(fewer.review!.sites[0]!.changes).toEqual([]);
  });

  test("a plan that changed before it was confirmed is shown again instead of applied", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    const review = await env.act("set-automatic", { automatic: true });
    env.cf.record("example.com", { type: "CNAME", name: "*.example.com", content: "someone.example.net" });
    const again = await env.act("confirm", { token: review.review!.token });
    expect(again.notice).toContain("changed after the plan was shown");
    expect(again.review!.sites[0]!.changes.some((change) => change.subject === "CNAME *.example.com")).toBe(true);
    expect(env.cf.writes()).toEqual([]);
  });

  test("a review expires after fifteen minutes", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    const review = await env.act("set-automatic", { automatic: true });
    env.clock.now += 16 * 60_000;
    await expect(env.act("confirm", { token: review.review!.token })).rejects.toThrow("expired");
  });
});

describe("Mailcow", () => {
  async function mailSetup() {
    const env = setup();
    env.mc.domains.add("example.net");
    env.mc.key("example.net", "dkim");
    env.mc.mailboxes.set("relay@example.net", { sender_acl: ["@example.net", "alerts@other.example"] });
    env.cf.record("example.com", { type: "TXT", name: "example.com", content: '"v=spf1 include:_spf.mlsend.com -all"' });
    await env.connect();
    await env.act("save-mailcow", {
      url: "https://mail.example.net", key: MAILCOW_KEY, host: "mail.example.net",
      dkimSource: "example.net", dkimSelector: "dkim", dkimBits: 2048, sharedMailbox: "relay@example.net",
    });
    await env.act("assign", { domains: ["example.com"], httpProfileId: "web", mailProfileId: "mailcow" });
    return env;
  }

  test("the domain is added, the shared key duplicated, the mailbox allowed, and DNS gets Mailcow's own key", async () => {
    const env = await mailSetup();
    await env.automatic();
    expect(env.mc.domains.has("example.com")).toBe(true);
    expect(env.mc.dkim.get("example.com")!.pubkey).toBe(env.mc.dkim.get("example.net")!.pubkey);
    expect(env.mc.mailboxes.get("relay@example.net")!.sender_acl).toEqual(["@example.net", "alerts@other.example", "@example.com"]);
    const dkim = env.cf.recordsOf("example.com").find((record) => record.name === "dkim._domainkey.example.com")!;
    expect(String(dkim.content).replace(/" "/g, "").replace(/"/g, "")).toBe(env.mc.dkim.get("example.com")!.dkim_txt);
    const records = env.records();
    expect(records).toContain('TXT example.com "v=spf1 include:_spf.mlsend.com mx -all"');
    expect(records).toContain("MX example.com mail.example.net");
    expect(records).toContain("SRV _autodiscover._tcp.example.com 0 443 mail.example.net");
    expect(records).toContain("CNAME webmail.example.com mail.example.net proxied");
    expect(env.mc.writes().some((call) => call.path.startsWith("/delete"))).toBe(false);
  });

  test("Ask first reads Mailcow and shows what it would do without doing it", async () => {
    const env = await mailSetup();
    const state = await env.act("check");
    const changes = state.sites.find((entry) => entry.domain === "example.com")!.plan!.changes.map((change) => change.subject);
    expect(changes).toEqual(expect.arrayContaining(["Mailcow domain", "Mailcow DKIM key", "Mailcow sender permission"]));
    expect(env.mc.writes()).toEqual([]);
  });

  test("a sender list this Mailcow does not report is left for a person, and nothing else waits for it", async () => {
    const env = await mailSetup();
    env.mc.reportsAcl = false;
    await env.automatic();
    expect(env.mc.writes().some((call) => call.path === "/edit/mailbox")).toBe(false);
    expect(env.records()).toContain("MX example.com mail.example.net");
  });

  test("a new Mailcow address and key are saved together, once their review is confirmed", async () => {
    const env = await mailSetup();
    await env.automatic();
    const secrets = () => readFileSync(join(env.dir, "state", "secrets.json"), "utf8");
    env.mc.apiKey = "MC-NEW-KEY-0123456789ABCDEF";
    const review = await env.act("save-mailcow", {
      url: "https://mail2.example.net", key: env.mc.apiKey, host: "mail.example.net",
      dkimSource: "example.net", dkimSelector: "dkim", dkimBits: 2048, sharedMailbox: "relay@example.net",
    });
    expect(review.mailcow.url).toBe("https://mail.example.net");
    expect(secrets()).toContain(MAILCOW_KEY);
    expect(secrets()).not.toContain(env.mc.apiKey);
    const confirmed = await env.act("confirm", { token: review.review!.token });
    expect(confirmed.mailcow.url).toBe("https://mail2.example.net");
    expect(secrets()).toContain(env.mc.apiKey);
  });

  test("a bare hostname is Mailcow's address and what {mailcow.host} is", async () => {
    const env = setup();
    env.mc.mailboxes.set("relay@example.net", { sender_acl: [] });
    const reply = await env.act("save-mailcow", { url: "mail.example.net", key: MAILCOW_KEY, sharedMailbox: "relay@example.net" });
    expect([reply.mailcow.url, reply.mailcow.host]).toEqual(["https://mail.example.net", "mail.example.net"]);
  });

  test("Mailcow is removed with its key, and its sites wait for it without anything being deleted", async () => {
    const env = await mailSetup();
    await env.automatic();
    const records = env.records();
    const reply = await env.act("remove-mailcow", {});
    expect(reply.mailcow).toMatchObject({ url: "", host: "", sharedMailbox: "", hasKey: false, linked: false, affectedSites: ["example.com"] });
    expect(readFileSync(join(env.dir, "state", "secrets.json"), "utf8")).not.toContain(MAILCOW_KEY);
    const affected = reply.sites.find((entry) => entry.domain === "example.com")!;
    expect(affected.mailcowMissing).toBe(true);
    expect(affected.plan!.problems.join(" ")).toContain("Mailcow is not connected");
    expect(env.records()).toEqual(records);
    expect(env.mc.writes().some((call) => call.path.startsWith("/delete"))).toBe(false);
    await expect(env.act("remove-mailcow", {})).rejects.toThrow("Mailcow is not set up");
  });

  test("SMTP Relay's accounts are offered to fill Mailcow from, without their passwords", async () => {
    const env = setup();
    const relay = { host: "mail.example.net", port: 587, username: "relay@example.net", password: "relay-password-0123" };
    writeFileSync(join(env.dir, "smtp.json"), JSON.stringify({
      version: 2, defaultProfileId: null, assignments: {}, grants: {}, knownSiteIds: [],
      profiles: [{ id: "dont-send", name: "Don't send", relay: null, sender: "noreply@{site}" }, { id: "mailcow", name: "Mailcow", relay, sender: "noreply@{site}" }],
    }));
    chmodSync(join(env.dir, "smtp.json"), 0o600);
    const state = await env.act("list");
    expect(state.smtpRelays).toEqual([{ profile: "Mailcow", host: "mail.example.net", username: "relay@example.net" }]);
    expect(JSON.stringify(state)).not.toContain(relay.password);
    chmodSync(join(env.dir, "smtp.json"), 0o666);
    expect((await env.act("list")).smtpRelays).toEqual([]);
  });
});

describe("what each token holds", () => {
  const ALL_ZONES = { "com.cloudflare.api.account.zone.*": "*" };
  const paths = (env: ReturnType<typeof setup>) => ({ stateDir: join(env.dir, "state"), rootUid: process.getuid!() });

  test("is read when a connection is saved and shown against what DNS uses, without a call on page load", async () => {
    const env = setup();
    env.cf.zone("example.org", env.church);
    env.cf.tokens.get(SECOND_TOKEN)!.policies = [
      policy(["DNS Write", "Zone Write", "Account Settings Read", "API Tokens Read"], ALL_ZONES),
      policy(["Dynamic URL Redirects Write"], { [`com.cloudflare.api.account.${env.agency}`]: ALL_ZONES }),
    ];
    const reply = await env.connect(SECOND_TOKEN);
    const access = reply.connections[0]!.access!;
    expect(access.reach).toBe("All zones");
    expect(access.editUrl).toBe(`https://dash.cloudflare.com/profile/api-tokens/${env.cf.tokens.get(SECOND_TOKEN)!.id}`);
    const held = Object.fromEntries(access.rows.map((row) => [row.label, row.detail ?? row.held]));
    expect(held).toMatchObject({ "DNS: Edit": "yes", "Zone: Edit": "yes", "Single Redirect: Edit": "Not on example.org", "API Tokens: Read": "yes" });
    expect(access.rows.find((row) => row.label === "Single Redirect: Edit")).toMatchObject({ usedFor: "Redirects, and CloudPanel's domain with port 80 closed", optional: true });
    // Firewall edge and Panel gate permissions are optional on the DNS page.
    expect(access.rows.find((row) => row.label === "Zone Settings: Edit")?.optional).toBe(true);
    expect(access.rows.find((row) => row.label === "Config Rules: Edit")?.optional).toBe(true);
    expect(access.rows.find((row) => row.label === "Zone WAF: Edit")?.optional).toBe(true);
    expect(held["Firewall Services: Edit"]).toBeUndefined();
    expect(JSON.stringify(reply)).not.toContain("grants");

    const calls = env.cf.calls.length;
    const page = await env.act("list");
    expect(env.cf.calls.length).toBe(calls);
    expect(page.connections[0]!.access).toEqual(access);
    // Single Redirect is Redirects', so DNS lists it as optional rather than as a problem.
    expect(dashboardContent(page)).not.toContain("Missing on some zones: Single Redirect");
  });

  test("lists missing DNS permissions and keeps edge and Panel gate permissions optional", async () => {
    const env = setup();
    env.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)];
    const connected = await env.connect();
    const missing = (state: typeof connected) => state.connections[0]!.access!.rows.filter((row) => row.held === "no" && !row.optional).map((row) => row.label);
    // DNS creates no zone yet, so a token that cannot is no fault.
    expect(missing(connected)).toEqual([]);
    expect(dashboardContent(connected)).not.toContain("Missing:");
    await env.act("zone-account", { createIn: { connectionId: connected.connections[0]!.id, accountId: env.agency } });
    const reply = await env.act("list");
    expect(missing(reply)).toEqual(["Zone: Edit", "Account Settings: Read"]);
    const html = dashboardContent(reply);
    expect(html).toContain("Missing: Zone: Edit, Account Settings: Read");
    expect(reply.connections[0]!.access!.rows.find((row) => row.label === "Single Redirect: Edit")).toMatchObject({ optional: true, held: "no" });
    expect(html).toContain('<span role="columnheader">Optional</span><span role="columnheader">Enables</span>');
    expect(html).toContain("Not added");
    expect(html).not.toMatch(/Missing:[^<]*Zone Settings/);
    expect(html).not.toMatch(/Missing:[^<]*Config Rules/);
    expect(html).not.toMatch(/Missing:[^<]*Zone WAF/);
  });

  test("a token made before API Tokens: Read is asked for it, and the check still works", async () => {
    const env = setup();
    const reply = await env.connect();
    expect(reply.connections[0]).toMatchObject({ active: true, zones: 1 });
    const access = reply.connections[0]!.access!;
    expect(access.reach).toBeNull();
    expect(access.note).toBe("Add API Tokens: Read to this token to see its permissions here");
    expect(access.rows.every((row) => row.held === "unknown")).toBe(true);
    const optional = { label: "Firewall Services: Edit", usedFor: "Cloudflare bans for login jails", held: "unknown" as const, optional: true as const };
    const html = dashboardContent({ ...reply, connections: [{ ...reply.connections[0]!, access: { ...access, rows: [...access.rows, optional] } }] });
    expect(html).not.toContain("Not added");
    expect(html).toContain("to see its permissions here.</span>");
    const long = dashboardContent({ ...reply, connections: [{ ...reply.connections[0]!, access: { ...access, note: `Its permissions could not be read: ${"x".repeat(300)}.` } }] });
    expect(long).toMatch(/x…<\/span>/);
    expect(long).not.toContain("..");
    expect(dnsTokenHolds(reply.connections[0]!.id, "dns", { id: env.cf.zones[0]!.id, accountId: env.agency }, paths(env))).toBeNull();
  });

  test("a token is read on a check of every site, and its read stands through checks of some sites and a read Cloudflare cannot answer", async () => {
    const env = setup();
    const token = env.cf.tokens.get(TOKEN)!;
    token.policies = [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)];
    const reads = () => env.cf.calls.filter((call) => call.path === `/user/tokens/${token.id}`).length;
    const verifies = () => env.cf.calls.filter((call) => call.path === "/user/tokens/verify").length;
    await env.connect();
    const [readsBefore, verifiesBefore] = [reads(), verifies()];
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    expect(verifies()).toBeGreaterThan(verifiesBefore);
    expect(reads()).toBe(readsBefore);
    const fetch = env.cf.fetch;
    env.cf.fetch = async (address, init) => new URL(address).pathname.endsWith(`/tokens/${token.id}`)
      ? new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Internal error" }] }), { status: 502 })
      : fetch(address, init);
    const reply = await env.act("check");
    expect(reply.connections[0]!.access).toMatchObject({ reach: "All zones", note: null });
  });

  test("a token no longer active keeps no read, and a read refused for another reason is shown", async () => {
    const env = setup();
    const token = env.cf.tokens.get(TOKEN)!;
    token.policies = [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)];
    const id = (await env.connect()).connections[0]!.id;
    const zone = { id: env.cf.zones[0]!.id, accountId: env.agency };
    const paths = { stateDir: join(env.dir, "state"), rootUid: process.getuid!() };
    expect(dnsTokenHolds(id, "dns", zone, paths)).toBe(true);
    const fetch = env.cf.fetch;
    env.cf.fetch = async (address, init) => new URL(address).pathname.endsWith(`/tokens/${token.id}`)
      ? new Response(JSON.stringify({ success: false, errors: [{ code: 1003, message: "Token not found" }] }), { status: 404 })
      : fetch(address, init);
    const missing = await env.act("check");
    expect(missing.connections[0]!.access!.note).toContain("Token not found");
    env.cf.fetch = fetch;
    token.status = "expired";
    const expired = await env.act("check");
    expect(expired.connections[0]!.access).toBeNull();
    expect(dnsTokenHolds(id, "dns", zone, paths)).toBeNull();
  });

  test("saving a connection keeps the connections in the policy's order", async () => {
    const env = setup();
    const first = (await env.connect()).connections[0]!.id;
    await env.act("save-connection", { token: SECOND_TOKEN, label: "Church" });
    await env.act("save-connection", { id: first, label: "Renamed" });
    const status = JSON.parse(readFileSync(join(env.dir, "state", "cloudflare", "status.json"), "utf8"));
    expect(status.connections.map((connection: { label: string }) => connection.label)).toEqual(["Renamed", "Church"]);
  });

  test("an account-owned token is asked for Account API Tokens: Read and edited at its account", async () => {
    const env = setup();
    const token = "cf-account-owned-0123456789abcdef";
    env.cf.token(token, { owner: "account", accounts: [env.agency], listAccounts: false });
    const before = await env.connect(token);
    expect(before.connections[0]!.access!.note).toBe("Add Account API Tokens: Read to this token to see its permissions here");
    expect(before.connections[0]!.access!.editUrl).toBe(`https://dash.cloudflare.com/${env.agency}/api-tokens`);
    env.cf.tokens.get(token)!.policies = [policy(["DNS Write", "Account API Tokens Read"], { [`com.cloudflare.api.account.${env.agency}`]: ALL_ZONES })];
    const after = await env.act("check");
    expect(after.connections[0]!.access!.reach).toBe("All zones in Agency");
    expect(after.connections[0]!.access!.rows.find((row) => row.label === "Account API Tokens: Read")).toMatchObject({ held: "yes" });
    const zone = { id: env.cf.zones[0]!.id, accountId: env.agency };
    const paths = { stateDir: join(env.dir, "state"), rootUid: process.getuid!() };
    expect(dnsTokenHolds(after.connections[0]!.id, "tokens", zone, paths)).toBe(true);
  });

  test("another addon can ask whether a token holds a permission on a zone, from the stored read", async () => {
    const env = setup();
    const zone = env.cf.zones[0]!;
    env.cf.tokens.get(TOKEN)!.policies = [
      policy(["DNS Write"], ALL_ZONES),
      policy(["Zone WAF Write", "Zone Write"], { [`com.cloudflare.api.account.zone.${zone.id}`]: "*" }),
      policy(["API Tokens Read"], { "com.cloudflare.api.user.0123": "*" }),
      policy(["DNS Write"], { [`com.cloudflare.api.account.zone.${"9".repeat(32)}`]: "*" }, "deny"),
    ];
    const id = (await env.connect()).connections[0]!.id;
    const calls = env.cf.calls.length;
    expect(dnsTokenHolds(id, "waf", { id: zone.id, accountId: env.agency }, paths(env))).toBe(true);
    expect(dnsTokenHolds(id, "waf", { id: "8".repeat(32), accountId: env.agency }, paths(env))).toBe(false);
    expect(dnsTokenHolds(id, "dns", { id: zone.id, accountId: env.agency }, paths(env))).toBe(true);
    expect(dnsTokenHolds(id, "dns", { id: "9".repeat(32), accountId: env.agency }, paths(env))).toBe(false);
    expect(dnsTokenHolds(id, "tokens", { id: zone.id, accountId: env.agency }, paths(env))).toBe(true);
    // Zone: Edit creates zones, so a grant on one zone does not hold it for the account.
    expect(dnsTokenHolds(id, "zone", { id: zone.id, accountId: env.agency }, paths(env))).toBe(false);
    expect(dnsTokenHolds("cf-unknown", "dns", { id: zone.id, accountId: env.agency }, paths(env))).toBeNull();
    expect(env.cf.calls.length).toBe(calls);
  });
});

describe("several connections", () => {
  test("a site is managed in the longest zone any connection reaches", async () => {
    const env = setup();
    env.cf.zone("shop.example.com", env.church);
    await env.connect();
    await env.act("save-connection", { token: SECOND_TOKEN, label: "Church" });
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    expect(env.records("shop.example.com")).toContain("A shop.example.com 203.0.113.10 proxied");
    expect(env.records("example.com")).toEqual([]);
  });

  test("a zone two connections reach is used through the first until another is chosen", async () => {
    const env = setup();
    await env.connect();
    await env.act("save-connection", { token: SECOND_TOKEN, label: "Church" });
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.automatic();
    expect(env.cf.writes().every((call) => env.cf.calls.find((entry) => entry === call)!.token === TOKEN)).toBe(true);
  });

  test("the first connection writes a shared zone even when another answers sooner", async () => {
    const env = setup();
    await env.connect();
    await env.act("save-connection", { token: SECOND_TOKEN, label: "Church" });
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    env.latency.set(TOKEN, 25);
    await env.automatic();
    expect(env.cf.writes().length).toBeGreaterThan(0);
    expect(env.cf.writes().every((call) => env.cf.calls.find((entry) => entry === call)!.token === TOKEN)).toBe(true);
  });

  test("a site whose zone DNS would create makes zone creation's permissions required, with no account chosen", async () => {
    const env = setup();
    env.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "API Tokens Read"], { "com.cloudflare.api.account.zone.*": "*" })];
    env.sites.push(site(3, "example.net"));
    const connected = await env.connect();
    const missing = (state: typeof connected) => state.connections[0]!.access!.rows.filter((row) => row.held === "no" && !row.optional).map((row) => row.label);
    expect(missing(connected)).toEqual([]);
    await env.act("assign", { domains: ["example.net"], profileId: "web" });
    const state = await env.act("list");
    expect(state.createIn).toBeNull();
    expect(missing(state)).toEqual(["Zone: Edit", "Account Settings: Read"]);
  });

  test("a zone only a failing connection reaches is not created again in another account", async () => {
    const env = setup();
    env.cf.zone("example.net", env.church);
    env.sites.push(site(3, "example.net"));
    await env.connect();
    await env.act("save-connection", { token: SECOND_TOKEN, label: "Church" });
    const state = await env.act("list");
    await env.act("zone-account", { createIn: { connectionId: state.connections[0]!.id, accountId: env.agency } });
    await env.act("assign", { domains: ["example.net"], profileId: "web" });
    env.cf.tokens.delete(SECOND_TOKEN);
    const reply = await env.act("set-automatic", { automatic: true });
    if (reply.review && !reply.review.blocked) await env.act("confirm", { token: reply.review.token });
    expect(env.cf.zones.filter((zone) => zone.name === "example.net")).toHaveLength(1);
  });

  test("two zones with one name must be chosen between, and the choice is where records go", async () => {
    const env = setup();
    const theirs = env.cf.zone("example.net", env.agency);
    const ours = env.cf.zone("example.net", env.church);
    env.sites.push(site(3, "example.net"));
    await env.connect();
    const second = await env.act("save-connection", { token: SECOND_TOKEN, label: "Church" });
    await env.act("assign", { domains: ["example.net"], profileId: "web" });
    const blocked = await env.act("set-automatic", { automatic: true });
    expect(blocked.review!.blocked).toBe(true);
    const plan = blocked.review!.sites[0]!;
    // The agency's zone is reachable through both tokens, so it is offered twice: once per connection.
    expect(plan.zoneChoices).toHaveLength(3);
    expect([...new Set(plan.zoneChoices.map((choice) => choice.zoneId))].sort()).toEqual([theirs.id, ours.id].sort());
    const church = second.connections.find((connection) => connection.label === "Church")!;
    await env.act("choose-zone", { zone: "example.net", connectionId: church.id, zoneId: ours.id });
    await env.automatic();
    expect(env.cf.records.get(ours.id)!.length).toBeGreaterThan(0);
    expect(env.cf.records.get(theirs.id)).toEqual([]);

    // With the chosen connection gone, the zone left over is not the one chosen.
    env.cf.tokens.delete(SECOND_TOKEN);
    await env.act("reconcile");
    expect(env.cf.records.get(theirs.id)).toEqual([]);
    const lost = (await env.act("list")).sites.find((entry) => entry.domain === "example.net")!.plan!;
    expect(lost.problems.join()).toContain("cannot be reached");
  });
});

describe("zones and new sites", () => {
  test("a missing zone is created in the only account there is, and DNS is not ready until it is active", async () => {
    const env = setup();
    env.sites.push(site(3, "new-client.example.org"));
    await env.connect();
    await env.act("assign", { domains: ["new-client.example.org"], profileId: "web" });
    const review = await env.act("set-automatic", { automatic: true });
    expect(review.review!.sites[0]!.changes[0]).toMatchObject({ action: "create", subject: "Cloudflare zone" });
    const reply = await env.act("confirm", { token: review.review!.token });
    const zone = env.cf.zones.find((candidate) => candidate.name === "example.org")!;
    expect(zone.status).toBe("pending");
    expect(env.records("example.org")).toContain("A new-client.example.org 203.0.113.10 proxied");
    expect(reply.log.find((line) => line.subject === "Cloudflare zone")).toMatchObject({
      sites: ["new-client.example.org"], zone: "example.org", cause: "Confirmed review", detail: expect.stringContaining("ada.ns.cloudflare.com"),
    });
    const provision = await env.act<ProvisionReply>("provision", undefined, ["--domain=new-client.example.org"]);
    expect(provision.ready).toBe(false);
    expect(provision.reason).toContain("ada.ns.cloudflare.com");
  });

  test("with several accounts, a missing zone waits until one is chosen for new zones", async () => {
    const env = setup();
    env.sites.push(site(3, "new-client.example.org"));
    await env.connect();
    const second = await env.act("save-connection", { token: SECOND_TOKEN, label: "Church" });
    await env.act("assign", { domains: ["new-client.example.org"], profileId: "web" });
    const blocked = await env.act("set-automatic", { automatic: true });
    expect(blocked.review!.blocked).toBe(true);
    expect(blocked.review!.sites[0]!.problems).toEqual(["example.org is not in Cloudflare; choose the account for new zones under Settings"]);
    const first = second.connections.find((connection) => connection.label !== "Church")!;
    await env.act("zone-account", { createIn: { connectionId: first.id, accountId: env.agency } });
    await env.automatic();
    expect(env.cf.zones.find((candidate) => candidate.name === "example.org")!.account.id).toBe(env.agency);
    // A removed connection takes the choice with it.
    const after = await env.act("remove-connection", { id: first.id });
    expect(after.createIn).toBeNull();
  });

  test("a policy saved with a mode on each profile is Automatic only if every profile with sites enforced", async () => {
    const env = setup();
    const connected = await env.connect();
    const id = connected.connections[0]!.id;
    await env.act("set-automatic", { automatic: false });
    const policyFile = join(env.dir, "state", "policy.json");
    const saved = JSON.parse(readFileSync(policyFile, "utf8"));
    delete saved.automatic;
    delete saved.createIn;
    const webProfile = saved.profiles.find((profile: { id: string }) => profile.id === "web");
    const legacy = (modes: string[]) => ({
      ...saved,
      version: 1,
      profiles: [
        { ...webProfile, id: "web", name: "Web", mode: modes[0], zone: { ...webProfile.zone, createIn: null } },
        { ...webProfile, id: "web-mailcow", name: "Web and Mailcow", mailcow: true, mode: modes[1], zone: { ...webProfile.zone, createIn: { connectionId: id, accountId: env.agency } } },
      ],
    });
    const read = async (policy: unknown) => {
      writeFileSync(policyFile, JSON.stringify(policy));
      return env.act("list");
    };
    expect((await read({ ...legacy(["enforce", "report"]), assignments: { "example.com": "web" } })).automatic).toBe(true);
    const mixed = await read({ ...legacy(["enforce", "report"]), assignments: { "example.com": "web", "shop.example.com": "web-mailcow" } });
    expect(mixed.automatic).toBe(false);
    expect(mixed.createIn).toEqual({ connectionId: id, accountId: env.agency });
    expect((await read({ ...legacy(["enforce", "enforce"]), assignments: {} })).automatic).toBe(false);
  });

  test("a new site joins the default profile and is written at once; existing sites stay where they are", async () => {
    const env = setup();
    env.cf.zone("example.org", env.agency);
    env.sites.push(site(6, "example.org"));
    await env.connect();
    await env.act("assign", { domains: ["example.org"], profileId: "web" });
    await env.automatic();
    await env.act("set-default", { profileId: "web" });
    env.sites.push(site(7, "fresh.example.com", { createdAt: START }));
    const synced = await env.act<{ joined: string[] }>("sync-sites");
    expect(synced.joined).toEqual(["fresh.example.com"]);
    expect(env.records()).toContain("A fresh.example.com 203.0.113.10 proxied");
    const state = await env.act("list");
    expect(state.sites.find((entry) => entry.domain === "shop.example.com")!.httpProfileId).toBeNull();
    // A vhost rewrite can wake this repeatedly without adding a site.
    const calls = [env.cf.calls.length, env.mc.calls.length];
    const policyFile = join(env.dir, "state", "policy.json");
    const inode = statSync(policyFile).ino;
    for (let pass = 0; pass < 3; pass++) await env.act("sync-sites");
    expect([env.cf.calls.length, env.mc.calls.length]).toEqual(calls);
    expect(statSync(policyFile).ino).toBe(inode);
  });

  test("setting up a new site lists the Cloudflare zones once, and again only while its DNS is not ready", async () => {
    const env = setup();
    env.cf.zone("pending.org", env.agency, "pending");
    await env.connect();
    await env.act("set-default", { profileId: "web" });
    await env.automatic();
    const listed = async (domain: string) => {
      const calls = env.cf.calls.length;
      const reply = await env.act<ProvisionReply>("provision", undefined, [`--domain=${domain}`]);
      return { ready: reply.ready, lists: env.cf.calls.slice(calls).filter((call) => call.path === "/zones").length };
    };
    env.sites.push(site(7, "fresh.example.com", { createdAt: START }));
    expect(await listed("fresh.example.com")).toEqual({ ready: true, lists: 1 });
    expect(env.records()).toContain("A fresh.example.com 203.0.113.10 proxied");
    env.sites.push(site(8, "pending.org", { createdAt: START }));
    expect(await listed("pending.org")).toEqual({ ready: false, lists: 2 });
    // A site known before is checked anew.
    expect(await listed("fresh.example.com")).toEqual({ ready: true, lists: 1 });
  });

  test("a new site points its own names here at once; the rest of its profile waits for an administrator", async () => {
    const env = setup();
    env.cf.zone("client.org", env.agency);
    env.cf.record("client.org", { type: "CNAME", name: "client.org", content: "old-site.example" });
    env.cf.record("client.org", { type: "A", name: "*.client.org", content: "198.51.100.9" });
    await env.connect();
    await env.act("set-default", { profileId: "web" });
    await env.automatic();
    env.sites.push(site(8, "client.org", { createdAt: START }));
    await env.act("sync-sites");
    expect(env.records("client.org")).toContain("A client.org 203.0.113.10 proxied");
    expect(env.records("client.org").some((record) => record.startsWith("CNAME client.org"))).toBe(false);
    // Changing an existing *.client.org wildcard affects other subdomains, so it waits for review.
    expect(env.records("client.org")).toContain("A *.client.org 198.51.100.9");
    let plan = (await env.act("list")).sites.find((entry) => entry.domain === "client.org")!.plan!;
    expect(plan.held).toBe(true);
    expect(plan.changes.filter((change) => change.waits).map((change) => change.subject)).toEqual(["A *.client.org", "AAAA *.client.org"]);
    expect((await env.act<ProvisionReply>("provision", undefined, ["--domain=client.org"])).ready).toBe(true);
    // The repair pass keeps holding it.
    await env.act("reconcile");
    expect(env.records("client.org")).toContain("A *.client.org 198.51.100.9");

    const review = await env.act("assign", { domains: ["client.org"], profileId: "web" });
    expect(review.review!.blocked).toBe(false);
    await env.act("confirm", { token: review.review!.token });
    expect(env.records("client.org")).toContain("A *.client.org 203.0.113.10 proxied");
    plan = (await env.act("list")).sites.find((entry) => entry.domain === "client.org")!.plan!;
    expect(plan.held).toBeUndefined();
  });

  test("a new site's mail records wait for review where its name already has records", async () => {
    const env = setup();
    await env.connect();
    const web = (await env.act("list")).profiles.find((profile) => profile.id === "web")!;
    await env.act("save-profile", { ...web, records: [...web.records, { type: "MX", name: "{domain}", content: "mx.example.net", priority: 10, ttl: 1 }] });
    await env.act("set-default", { profileId: "web" });
    await env.automatic();
    env.cf.record("example.com", { type: "MX", name: "fresh.example.com", content: "mx.other.example", priority: 5 });
    env.sites.push(site(8, "fresh.example.com", { createdAt: START }));
    await env.act("sync-sites");
    const records = env.records().filter((record) => record.includes(" fresh.example.com "));
    expect(records.some((record) => record.startsWith("A "))).toBe(true);
    expect(records.filter((record) => record.startsWith("MX "))).toEqual([expect.stringContaining("mx.other.example")]);
    expect((await env.act("list")).sites.find((entry) => entry.domain === "fresh.example.com")!.plan!.held).toBe(true);
  });

  test("a site that would delete another's record at a name it leaves to the wildcard is a clash", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
    await env.connect();
    const web = (await env.act("list")).profiles.find((profile) => profile.id === "web")!;
    const extra = await env.act("save-profile", {
      name: "Apex and shop", records: [...web.records, { type: "TXT", name: "{domain}", content: "x=1", ttl: 1 }, { type: "MX", name: "shop.{zone}", content: "mx.example.net", priority: 10, ttl: 1 }, { type: "A", name: "shop.{zone}", content: "198.51.100.7", ttl: 1 }],
    });
    const id = extra.profiles.find((profile) => profile.name === "Apex and shop")!.id;
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.act("assign", { domains: ["example.com"], profileId: id });
    const problems = Object.fromEntries((await env.act("list")).sites.map((entry) => [entry.domain, entry.plan?.problems.join(" ") ?? ""]));
    expect(problems["example.com"]).toContain("shop.example.com also manages shop.example.com");
  });

  test("a sync whose DKIM key Mailcow does not have yet still gives the site above it an address", async () => {
    const env = setup();
    env.sites.push({ ...env.sites[0]!, id: 90, domain: "b.dev.example.com" }, { ...env.sites[0]!, id: 91, domain: "mail.b.dev.example.com" });
    env.cf.record("example.com", { type: "A", name: "*.dev.example.com", content: "203.0.113.10", proxied: true });
    env.cf.record("example.com", { type: "AAAA", name: "*.dev.example.com", content: "2001:db8::10", proxied: true });
    env.mc.domains.add("example.net");
    env.mc.key("example.net", "dkim");
    env.mc.mailboxes.set("relay@example.net", { sender_acl: ["@example.net"] });
    await env.connect();
    await env.act("save-mailcow", {
      url: "mail.example.net", key: MAILCOW_KEY, dkimSource: "example.net", dkimSelector: "dkim", dkimBits: 2048, sharedMailbox: "relay@example.net",
    });
    const saved = await env.act("save-profile", {
      name: "Only DKIM", role: "mail", mailcow: true, records: [{ type: "TXT", name: "{mailcow.selector}._domainkey.{domain}", content: "{mailcow.dkim}", ttl: 1 }],
    });
    const id = saved.profiles.find((profile) => profile.name === "Only DKIM")!.id;
    await env.act("assign", { domains: ["b.dev.example.com"], httpProfileId: "web", mailProfileId: null });
    await env.automatic();
    const policyFile = join(env.dir, "state", "policy.json");
    const policy = JSON.parse(readFileSync(policyFile, "utf8"));
    policy.assignments["mail.b.dev.example.com"] = { http: null, mail: id };
    writeFileSync(policyFile, JSON.stringify(policy), { mode: 0o600 });
    expect(env.records().some((record) => record.includes(" b.dev.example.com"))).toBe(false);
    await env.act("site-sync", undefined, ["--domain=mail.b.dev.example.com"]);
    expect(env.records().map((record) => record.split(" ").slice(0, 2).join(" ")).filter((record) => record.endsWith("b.dev.example.com")))
      .toEqual(["A b.dev.example.com", "AAAA b.dev.example.com", "TXT dkim._domainkey.mail.b.dev.example.com"]);
  });

  test("two sites sharing a zone-wide DKIM row are no clash while only one has Mailcow's key", async () => {
    const env = setup();
    env.mc.domains.add("example.net");
    env.mc.key("example.net", "dkim");
    env.mc.mailboxes.set("relay@example.net", { sender_acl: ["@example.net"] });
    env.mc.domains.add("example.com");
    env.mc.key("example.com", "dkim");
    await env.connect();
    await env.act("save-mailcow", {
      url: "mail.example.net", key: MAILCOW_KEY, dkimSource: "example.net", dkimSelector: "dkim", dkimBits: 2048, sharedMailbox: "relay@example.net",
    });
    const saved = await env.act("save-profile", {
      name: "Zone DKIM", role: "mail", mailcow: true, records: [{ type: "TXT", name: "{mailcow.selector}._domainkey.{zone}", content: "{mailcow.dkim}", ttl: 1 }],
    });
    const id = saved.profiles.find((profile) => profile.name === "Zone DKIM")!.id;
    await env.act("assign", { domains: ["example.com", "shop.example.com"], httpProfileId: null, mailProfileId: id });
    const plans = (await env.act("list")).sites.filter((entry) => ["example.com", "shop.example.com"].includes(entry.domain)).map((entry) => entry.plan!);
    expect(plans.map((plan) => plan.problems)).toEqual([[], []]);
  });

  test("a held new site waits for review before the shared mailbox may send as it", async () => {
    const env = setup();
    env.cf.zone("client.org", env.agency);
    env.cf.record("client.org", { type: "A", name: "*.client.org", content: "198.51.100.9" });
    env.mc.domains.add("example.net");
    env.mc.key("example.net", "dkim");
    env.mc.mailboxes.set("relay@example.net", { sender_acl: ["@example.net"] });
    await env.connect();
    await env.act("save-mailcow", {
      url: "mail.example.net", key: MAILCOW_KEY, dkimSource: "example.net", dkimSelector: "dkim", dkimBits: 2048, sharedMailbox: "relay@example.net",
    });
    await env.act("set-default", { httpProfileId: "web", mailProfileId: "mailcow" });
    await env.automatic();
    env.sites.push(site(8, "client.org", { createdAt: START }));
    await env.act("sync-sites");
    await env.act("reconcile");
    const plan = (await env.act("list")).sites.find((entry) => entry.domain === "client.org")!.plan!;
    expect(plan.held).toBe(true);
    expect(plan.changes.find((change) => change.subject === "Mailcow sender permission")).toMatchObject({ waits: true });
    expect(env.mc.mailboxes.get("relay@example.net")!.sender_acl).toEqual(["@example.net"]);

    // The sender permission alone never holds a new site.
    env.sites.push(site(9, "fresh.example.com", { createdAt: START }));
    await env.act("sync-sites");
    expect((await env.act("list")).sites.find((entry) => entry.domain === "fresh.example.com")!.plan!.held).toBeUndefined();
    expect(env.mc.mailboxes.get("relay@example.net")!.sender_acl).toEqual(["@example.net", "@fresh.example.com"]);

    const review = await env.act("assign", { domains: ["client.org"], httpProfileId: "web", mailProfileId: "mailcow" });
    await env.act("confirm", { token: review.review!.token });
    expect(env.mc.mailboxes.get("relay@example.net")!.sender_acl).toEqual(["@example.net", "@fresh.example.com", "@client.org"]);
  });

  test("a new site whose zone cannot be read yet stays held until a check can plan it", async () => {
    const env = setup();
    env.cf.zone("client.org", env.agency);
    env.cf.record("client.org", { type: "A", name: "*.client.org", content: "198.51.100.9" });
    await env.connect();
    await env.act("set-default", { profileId: "web" });
    await env.automatic();
    const token = env.cf.tokens.get(TOKEN)!;
    env.cf.tokens.delete(TOKEN);
    env.sites.push(site(8, "client.org", { createdAt: START }));
    await env.act("sync-sites");
    env.cf.tokens.set(TOKEN, token);
    await env.act("reconcile");
    expect(env.records("client.org")).toContain("A client.org 203.0.113.10 proxied");
    expect(env.records("client.org")).toContain("A *.client.org 198.51.100.9");
    expect((await env.act("list")).sites.find((entry) => entry.domain === "client.org")!.plan!.held).toBe(true);
  });

  test("a new site that only adds records and points its own names is not held", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.automatic();
    await env.act("set-default", { profileId: "web" });
    env.sites.push(site(7, "fresh.example.com", { createdAt: START }));
    await env.act("sync-sites");
    expect((await env.act("list")).sites.find((entry) => entry.domain === "fresh.example.com")!.plan!.held).toBeUndefined();
  });

  test("one empty read of the panel's sites leaves every assignment alone", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.automatic();
    await env.act("set-default", { profileId: "web" });
    const sites = env.sites.splice(0);
    await env.act("sync-sites");
    env.sites.push(...sites);
    await env.act("sync-sites");
    const state = await env.act("list");
    expect(state.sites.map((entry) => [entry.domain, entry.httpProfileId])).toEqual([["example.com", "web"], ["shop.example.com", null]]);
  });

  test("provisioning names www for a certificate only at the apex", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com", "shop.example.com"], profileId: "web" });
    await env.automatic();
    expect(await env.act<ProvisionReply>("provision", undefined, ["--domain=example.com"]))
      .toEqual({ managed: true, ready: true, reason: "DNS is in place", certificateNames: ["example.com", "www.example.com"], shared: true });
    expect((await env.act<ProvisionReply>("provision", undefined, ["--domain=shop.example.com"])).certificateNames).toEqual(["shop.example.com"]);
  });

  test("a site with no profile, or any site while DNS asks first, is not DNS's to hold up", async () => {
    const env = setup();
    await env.connect();
    expect(await env.act<ProvisionReply>("provision", undefined, ["--domain=example.com"])).toMatchObject({ managed: false });
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    expect(await env.act<ProvisionReply>("provision", undefined, ["--domain=example.com"])).toMatchObject({ managed: false });
    expect(env.cf.writes()).toEqual([]);
  });

  test("an ordinary panel user may provision only their own sites", async () => {
    const env = setup();
    const db = new Database(join(env.dir, "db.sq3"));
    db.exec(`CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER);
      CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT);
      CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER);
      INSERT INTO user VALUES (1, 'bob', 'ROLE_USER', 1);
      INSERT INTO site VALUES (1, 'example.com'), (2, 'shop.example.com');
      INSERT INTO user_sites VALUES (1, 2);`);
    db.close();
    env.sites[1]!.createdAt = env.clock.now - 60_000;
    await env.connect();
    await expect(env.act("provision", undefined, ["--domain=example.com", "--as-user=bob"])).rejects.toThrow("not one of yours");
    expect(await env.act<ProvisionReply>("provision", undefined, ["--domain=shop.example.com", "--as-user=bob"])).toMatchObject({ managed: false });

    // Why DNS is not ready can quote Cloudflare's errors; only an administrator reads it.
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    env.cf.tokens.delete(TOKEN);
    const admin = await env.act<ProvisionReply>("provision", undefined, ["--domain=shop.example.com"]);
    expect(admin).toMatchObject({ managed: true, ready: false });
    expect(admin.reason).toContain("Cloudflare could not be read");
    expect(await env.act<ProvisionReply>("provision", undefined, ["--domain=shop.example.com", "--as-user=bob"]))
      .toEqual({ managed: true, ready: false, reason: "an administrator can see why on the DNS page", certificateNames: [] });

    // What the owner can act on, such as a pending zone's nameservers, they still see.
    env.cf.token(TOKEN, { owner: "user", accounts: [env.agency], zoneEdit: true });
    env.cf.zones[0]!.status = "pending";
    const pending = await env.act<ProvisionReply>("provision", undefined, ["--domain=shop.example.com", "--as-user=bob"]);
    expect(pending.reason).toContain("set its nameservers at the registrar");
    expect(pending).toMatchObject({ zone: "example.com", nameServers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] });
  });

  test("a site's own pages see its zone's nameservers from the last check, and only the owner's", async () => {
    const env = setup();
    const db = new Database(join(env.dir, "db.sq3"));
    db.exec(`CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER);
      CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT);
      CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER);
      INSERT INTO user VALUES (1, 'bob', 'ROLE_USER', 1);
      INSERT INTO site VALUES (1, 'example.com'), (2, 'shop.example.com');
      INSERT INTO user_sites VALUES (1, 2);`);
    db.close();
    env.cf.zones[0]!.status = "pending";
    await env.connect();
    const status = (args: string[]) => env.act<SiteDnsStatus>("site-status", undefined, args);
    expect(await status(["--domain=shop.example.com", "--as-user=bob"])).toEqual({ zone: null, status: null, nameServers: [], certificate: "installed" });
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    const calls = env.cf.calls.length;
    expect(await status(["--domain=shop.example.com", "--as-user=bob"]))
      .toEqual({ zone: "example.com", status: "pending", nameServers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"], certificate: "installed" });
    expect(env.cf.calls.length).toBe(calls);
    await expect(status(["--domain=example.com", "--as-user=bob"])).rejects.toThrow("not one of yours");
    // Once active there is nothing to set.
    env.cf.zones[0]!.status = "active";
    await env.act("check");
    expect(await status(["--domain=shop.example.com"])).toEqual({ zone: "example.com", status: "active", nameServers: [], certificate: "installed" });
  });

  test("the nameserver notice promises a certificate only where DNS will request one", async () => {
    const env = setup();
    env.cf.zones[0]!.status = "pending";
    env.sites.push(site(9, "fresh.example.com", { createdAt: START - 60_000, selfSigned: true }));
    env.sites.push(site(10, "old.example.com", { selfSigned: true }));
    await env.connect();
    await env.act("assign", { domains: ["fresh.example.com", "old.example.com"], profileId: "web" });
    await env.automatic();
    // A site created with automatic SSL asked for has its request recorded; an older one has none.
    await env.act("provision", undefined, ["--domain=fresh.example.com", "--ssl"]);
    const certificate = async (domain: string) => (await env.act<SiteDnsStatus>("site-status", undefined, [`--domain=${domain}`])).certificate;
    expect(await certificate("fresh.example.com")).toBe("automatic");
    expect(await certificate("old.example.com")).toBe("manual");
  });
});

describe("automatic SSL", () => {
  /** CloudPanel's own method is for a zone DNS may not write, as the next check finds out. */
  const readOnly = (env: ReturnType<typeof setup>) => env.cf.token(TOKEN, { owner: "user", accounts: [env.agency], zoneEdit: true, policies: [
    policy(["Zone Read", "DNS Read", "API Tokens Read"], { "com.cloudflare.api.account.zone.*": "*" }),
  ] });
  async function pending() {
    const env = setup();
    env.cf.zones[0]!.status = "pending";
    env.sites.push(site(9, "brand-new.example.com", { createdAt: START - 60_000, selfSigned: true }));
    await env.connect();
    await env.act("assign", { domains: ["brand-new.example.com"], profileId: "web" });
    await env.automatic();
    const provision = await env.act<ProvisionReply>("provision", undefined, ["--domain=brand-new.example.com", "--ssl"]);
    expect(provision.ready).toBe(false);
    readOnly(env);
    return env;
  }

  test("is retried as root only once DNS is ready, and only a few times", async () => {
    const env = await pending();
    await env.act("reconcile");
    expect(env.issued).toEqual([]);
    env.cf.zones[0]!.status = "active";
    env.clock.now += 3 * 60_000;
    await env.act("reconcile");
    expect(env.issued).toEqual([{ domain: "brand-new.example.com", alternatives: [] }]);
    await env.act("reconcile");
    expect(env.issued).toHaveLength(1);
    for (const wait of [5, 15, 60, 360, 360, 360]) {
      env.clock.now += wait * 60_000 + 1;
      await env.act("reconcile");
    }
    expect(env.issued).toHaveLength(5);
    const state = await env.act("list");
    expect(state.sites.find((entry) => entry.domain === "brand-new.example.com")!.ssl).toContain("No certificate after 5 attempts");
  });

  const second = "brand-newer.example.com";
  /** Two sites whose certificates are both due at the next check. */
  async function twoDue() {
    const env = await pending();
    env.sites.push(site(10, second, { createdAt: START - 60_000, selfSigned: true }));
    const { review } = await env.act("assign", { domains: [second], profileId: "web" });
    await env.act("confirm", { token: review!.token });
    await env.act("provision", undefined, [`--domain=${second}`, "--ssl"]);
    env.cf.zones[0]!.status = "active";
    env.clock.now += 3 * 60_000;
    return env;
  }

  test("is requested without holding the DNS lock, and not once DNS stopped managing the site meanwhile", async () => {
    const env = await twoDue();
    const free: boolean[] = [];
    env.onIssue = async (domain) => {
      const lock = tryAcquireFileLockSync(join(env.dir, "dns.lock"));
      free.push(lock !== null);
      lock?.release();
      // An administrator's change made while the first one runs takes effect, and is kept.
      if (domain === "brand-new.example.com") await env.act("set-automatic", { automatic: false });
    };
    await env.act("reconcile");
    expect(free).toEqual([true]);
    expect(env.issued.map((entry) => entry.domain)).toEqual(["brand-new.example.com"]);
    expect((await env.act("list")).automatic).toBe(false);
  });

  test("goes by what DNS knows when its turn comes, not by the check that found it due", async () => {
    const env = await twoDue();
    const web = (await env.act("list")).profiles.find((entry) => entry.id === "web")!;
    env.onIssue = async (domain) => {
      if (domain === second) return;
      const { review } = await env.act("save-profile", { ...web, records: [...web.records, { type: "A", name: "www.{domain}", content: "{ipv4}", proxied: true, ttl: 1 }] });
      await env.act("confirm", { token: review!.token });
      readOnly(env);
      await env.act("check");
    };
    await env.act("reconcile");
    expect(env.issued).toEqual([
      { domain: "brand-new.example.com", alternatives: [] },
      { domain: second, alternatives: [`www.${second}`] },
    ]);
  });

  test("counts the wait for the next attempt from this one, and records one that could not even start", async () => {
    const env = await twoDue();
    const started = env.clock.now;
    env.onIssue = async () => { env.clock.now += 4 * 60_000; throw new Error("clpctl is missing"); };
    await env.act("reconcile");
    expect(env.issued).toHaveLength(2);
    const requests = JSON.parse(readFileSync(join(env.dir, "state", "ssl.json"), "utf8")) as Record<string, SslRequest>;
    expect(requests["brand-new.example.com"]).toMatchObject({ attempts: 1, nextAttemptAt: started + 5 * 60_000, state: "Attempt 1 of 5 failed; trying again later" });
    expect(requests[second]).toMatchObject({ attempts: 1, nextAttemptAt: started + 9 * 60_000, state: "Attempt 1 of 5 failed; trying again later" });
  });

  test("a request that comes due while the check reads DNS is made in that check", async () => {
    const env = await pending();
    env.cf.zones[0]!.status = "active";
    const start = env.clock.now;
    env.unanswered = () => { env.clock.now = start + 3 * 60_000; return false; };
    await env.act("reconcile");
    expect(env.issued.map((entry) => entry.domain)).toEqual(["brand-new.example.com"]);
  });

  test("ends without trying once a real certificate is installed", async () => {
    const env = await pending();
    env.cf.zones[0]!.status = "active";
    env.sites.find((entry) => entry.domain === "brand-new.example.com")!.selfSigned = false;
    env.clock.now += 3 * 60_000;
    await env.act("reconcile");
    expect(env.issued).toEqual([]);
  });

  test("is dropped once DNS no longer enforces the site", async () => {
    const env = await pending();
    await env.act("set-automatic", { automatic: false });
    await env.act("reconcile");
    expect((await env.act("list")).sites.find((entry) => entry.domain === "brand-new.example.com")!.ssl).toBeNull();
  });

  test("is not recorded for a site that was not just created", async () => {
    const env = setup();
    env.sites.push(site(9, "old.example.com", { createdAt: START - 3_600_000, selfSigned: true }));
    await env.connect();
    await env.act("assign", { domains: ["old.example.com"], profileId: "web" });
    await env.automatic();
    await env.act("provision", undefined, ["--domain=old.example.com", "--ssl"]);
    expect((await env.act("list")).sites.find((entry) => entry.domain === "old.example.com")!.ssl).toBeNull();
  });

  test("provision marks a brand-new Cloudflare zone with zoneCreated and clears it once Cloudflare activates the zone", async () => {
    const env = setup();
    await env.connect();
    await env.act("set-default", { profileId: "web" });
    await env.automatic();
    env.sites.push(site(9, "fresh-zone.example.org", { createdAt: env.clock.now, selfSigned: true }));

    const created = await env.act<ProvisionReply>("provision", undefined, ["--domain=fresh-zone.example.org", "--ssl"]);
    expect(created).toMatchObject({
      managed: true,
      ready: false,
      zone: "example.org",
      nameServers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
      provider: "cloudflare",
      zoneCreated: true,
      certificateNames: [],
    });

    // A subsequent read of a pending zone that omits nameservers still returns the nameservers from the recent creation record.
    env.cf.zones.find((z) => z.name === "example.org")!.name_servers = [];
    const recovered = await env.act<ProvisionReply>("provision", undefined, ["--domain=fresh-zone.example.org"]);
    expect(recovered).toMatchObject({
      managed: true,
      ready: false,
      zone: "example.org",
      nameServers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
      provider: "cloudflare",
      zoneCreated: true,
      certificateNames: [],
    });

    // Once Cloudflare verifies delegation and marks the zone active, createdZones clears immediately.
    env.cf.zones.find((z) => z.name === "example.org")!.status = "active";
    const active = await env.act<ProvisionReply>("provision", undefined, ["--domain=fresh-zone.example.org"]);
    expect(active).toEqual({
      managed: true,
      ready: true,
      reason: "DNS is in place",
      certificateNames: ["fresh-zone.example.org"],
      shared: true,
    });
  });

  test("sync-sites enqueues brand-new self-signed sites into ssl.json when Panel Tweaks automatic SSL is enabled", async () => {
    const env = setup();
    env.setAutoSsl(true, true);
    await env.connect();
    await env.act("set-default", { profileId: "web" });
    await env.automatic();

    // Site created via clpctl or whose browser completion tab closed early (no provision() call).
    env.sites.push(
      site(10, "cli-site.example.com", { createdAt: env.clock.now - 30_000, selfSigned: true }),
      site(11, "already-ssl.example.com", { createdAt: env.clock.now - 30_000, selfSigned: false }),
      site(12, "too-old.example.com", { createdAt: env.clock.now - NEW_SITE_WINDOW - 60_000, selfSigned: true }),
    );
    const synced = await env.act<{ joined: string[] }>("sync-sites");
    expect(synced.joined.sort()).toEqual(["already-ssl.example.com", "cli-site.example.com", "too-old.example.com"]);

    const state = await env.act("list");
    expect(state.sites.find((s) => s.domain === "cli-site.example.com")!.ssl).toBe("Waiting for the page that created the site");
    expect(state.sites.find((s) => s.domain === "already-ssl.example.com")!.ssl).toBeNull();
    expect(state.sites.find((s) => s.domain === "too-old.example.com")!.ssl).toBeNull();

    const status = await env.act<SiteDnsStatus>("site-status", undefined, ["--domain=cli-site.example.com"]);
    expect(status.certificate).toBe("automatic");

    // Reconcile retries Let's Encrypt automatically after FIRST_DELAY and stops once installed.
    readOnly(env);
    env.clock.now += 3 * 60_000;
    env.clock.issue = true;
    await env.act("reconcile");
    expect(env.issued).toEqual([{ domain: "cli-site.example.com", alternatives: [] }]);

    // If reconcile adopts a brand-new site before sync-sites runs, it still enqueues it for retry after FIRST_DELAY.
    env.sites.push(site(13, "raced.example.com", { createdAt: env.clock.now, selfSigned: true }));
    await env.act("reconcile");
    expect((await env.act("list")).sites.find((s) => s.domain === "raced.example.com")!.ssl).toBe("Waiting for the page that created the site");
    expect(env.issued.some((entry) => entry.domain === "raced.example.com")).toBe(false);
    env.clock.now += 3 * 60_000;
    await env.act("reconcile");
    expect(env.issued.some((entry) => entry.domain === "raced.example.com")).toBe(true);
  });

  test("sync-sites skips missed-SSL pickup when Panel Tweaks autoSsl is off, disabled, untrusted, or DNS is not Automatic", async () => {
    const env = setup();
    await env.connect();
    await env.act("set-default", { profileId: "web" });
    await env.automatic();

    // 1. Panel Tweaks enabled, autoSsl false.
    env.setAutoSsl(true, false);
    env.sites.push(site(20, "off.example.com", { createdAt: env.clock.now, selfSigned: true }));
    await env.act("sync-sites");
    expect((await env.act("list")).sites.find((s) => s.domain === "off.example.com")!.ssl).toBeNull();

    // 2. Panel Tweaks disabled (no panel-tweaks.conf), even though tweaks.json still says autoSsl: true.
    env.setAutoSsl(false, true);
    env.sites.push(site(21, "disabled.example.com", { createdAt: env.clock.now, selfSigned: true }));
    await env.act("sync-sites");
    expect((await env.act("list")).sites.find((s) => s.domain === "disabled.example.com")!.ssl).toBeNull();

    // 3. Untrusted tweaks.json (world-writable) is ignored without failing sync-sites.
    env.setAutoSsl(true, true, 0o666);
    env.sites.push(site(22, "untrusted.example.com", { createdAt: env.clock.now, selfSigned: true }));
    await env.act("sync-sites");
    expect((await env.act("list")).sites.find((s) => s.domain === "untrusted.example.com")!.ssl).toBeNull();

    // 4. DNS in Ask first mode does not enqueue automatic SSL even when autoSsl is on.
    env.setAutoSsl(true, true, 0o600);
    await env.act("set-automatic", { automatic: false });
    env.sites.push(site(23, "ask-first.example.com", { createdAt: env.clock.now, selfSigned: true }));
    await env.act("sync-sites");
    expect((await env.act("list")).sites.find((s) => s.domain === "ask-first.example.com")!.ssl).toBeNull();

    // 5. DNS Automatic with no default profile leaves unassigned sites out of ssl.json.
    await env.automatic();
    await env.act("set-default", { profileId: null });
    env.sites.push(site(24, "unassigned.example.com", { createdAt: env.clock.now, selfSigned: true }));
    await env.act("sync-sites");
    expect((await env.act("list")).sites.find((s) => s.domain === "unassigned.example.com")!.ssl).toBeNull();

    // 6. A site with only a Mail role has no HTTP records for a certificate, so it is not queued either.
    await env.act("set-default", { mailProfileId: "dmarc" });
    env.sites.push(site(25, "mail-only.example.com", { createdAt: env.clock.now, selfSigned: true }));
    await env.act("sync-sites");
    const sslFile = join(env.dir, "state", "ssl.json");
    const queued = (statSync(sslFile, { throwIfNoEntry: false }) ? JSON.parse(readFileSync(sslFile, "utf8")) : {}) as Record<string, unknown>;
    expect(Object.keys(queued)).not.toContain("mail-only.example.com");
  });
});

describe("sites CloudPanel no longer has", () => {
  test("cleanup preserves records whose proxy, TTL, priority or comment was edited", async () => {
    const env = setup();
    await env.connect();
    const { profiles } = await env.act("list");
    const web = profiles.find((profile) => profile.id === "web")!;
    await env.act("save-profile", { ...web, records: [
      ...web.records,
      { type: "MX", name: "{domain}", content: "mail.example.net", priority: 10, ttl: 300 },
      { type: "TXT", name: "{domain}", content: "verify-me", ttl: 300 },
    ] });
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.automatic();
    const records = env.cf.recordsOf("example.com");
    records.find((record) => record.type === "A" && record.name === "example.com")!.proxied = false;
    records.find((record) => record.type === "TXT")!.ttl = 600;
    records.find((record) => record.type === "MX")!.priority = 20;
    records.find((record) => record.type === "AAAA" && record.name === "example.com")!.comment = "Keep this record";
    env.sites.splice(0, 1);
    const review = await env.act("remove-records", { domain: "example.com" });
    expect(review.review!.sites[0]!.changes.map((change) => change.subject)).toEqual(["A *.example.com", "AAAA *.example.com"]);
  });

  test("cleanup refuses while a current site's record names cannot be planned safely", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.automatic();
    env.sites.push(site(3, "www.example.com"));
    const assignment = await env.act("assign", { domains: ["www.example.com"], profileId: "web" });
    await env.act("confirm", { token: assignment.review!.token });
    env.sites.splice(0, 1);
    env.addresses.ipv4 = null;
    env.addresses.ipv6 = null;
    const writes = env.cf.writes().length;
    await expect(env.act("remove-records", { domain: "example.com" })).rejects.toThrow("could not be planned");
    expect(env.cf.writes().length).toBe(writes);
  });

  test("their records are removed only after review, and only the unchanged ones", async () => {
    const env = setup();
    env.sites.push(site(3, "blog.example.com"));
    await env.connect();
    await env.act("assign", { domains: ["blog.example.com", "shop.example.com"], profileId: "web" });
    await env.automatic();
    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    expect((await env.act("list")).orphans).toEqual([{ domain: "shop.example.com", zone: "example.com", records: 2 }]);
    env.cf.recordsOf("example.com").find((record) => record.type === "AAAA" && record.name === "shop.example.com")!.content = "2001:db8::99";

    const review = await env.act("remove-records", { domain: "shop.example.com" });
    expect(review.review!.sites[0]!.changes.map((change) => change.subject)).toEqual(["A shop.example.com"]);
    expect(env.cf.writes().filter((call) => call.method === "DELETE")).toEqual([]);
    const done = await env.act("confirm", { token: review.review!.token });
    expect(done.orphans).toEqual([]);
    expect(env.records().filter((record) => record.includes("shop.example.com"))).toEqual(["AAAA shop.example.com 2001:db8::99 proxied"]);
    expect(env.records()).toContain("A blog.example.com 203.0.113.10 proxied");
  });

  test("a site owner's provision reaches Cloudflare only for a new site", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    const db = new Database(join(env.dir, "db.sq3"), { create: true });
    db.exec("CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER)");
    db.exec("INSERT INTO user VALUES (1, 'bob', 'ROLE_ADMIN', 1)");
    db.close();
    const calls = env.cf.calls.length;
    const old = await env.act<{ managed: boolean; ready: boolean }>("provision", undefined, ["--domain=shop.example.com", "--as-user=bob"]);
    expect(old.managed).toBe(true);
    expect(env.cf.calls.length).toBe(calls);
    env.sites.find((entry) => entry.domain === "shop.example.com")!.createdAt = env.clock.now - 60_000;
    await env.act("provision", undefined, ["--domain=shop.example.com", "--as-user=bob"]);
    expect(env.cf.calls.length).toBeGreaterThan(calls);
  });

  test("a site taken out of enforcing leaves no records to remove once it is deleted", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    await env.act("assign", { domains: ["shop.example.com"], profileId: null });
    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    expect((await env.act("list")).orphans).toEqual([]);
  });

  test("a zone deleted in Cloudflare is forgotten with its records, by Remove records or the next check", async () => {
    const deleted = async () => {
      const env = setup();
      env.sites.push(site(3, "blog.example.com"));
      await env.connect();
      await env.act("assign", { domains: ["blog.example.com", "shop.example.com"], profileId: "web" });
      await env.automatic();
      env.sites.splice(0, env.sites.length);
      env.cf.zones.splice(0, env.cf.zones.length);
      return { env, writes: env.cf.writes().length };
    };

    const removed = await deleted();
    const reply = await removed.env.act("remove-records", { domain: "shop.example.com" });
    expect(reply.review).toBeUndefined();
    expect(reply.notice).toBe("example.com is no longer in Cloudflare, so shop.example.com's records went with it.");
    expect(reply.orphans.map((orphan) => orphan.domain)).toEqual(["blog.example.com"]);
    expect(reply.log[0]).toMatchObject({ sites: ["shop.example.com"], action: "delete", subject: "Cloudflare zone" });
    expect(removed.env.cf.writes().length).toBe(removed.writes);

    const checked = await deleted();
    expect((await checked.env.act("check")).orphans).toEqual([]);
    expect(checked.env.cf.writes().length).toBe(checked.writes);
  });

  test("a connection that cannot be read forgets no records", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    env.cf.limit = { after: 0, retryAfter: "600" };
    await env.act("check").catch(() => undefined);
    env.cf.limit = null;
    env.clock.now += 3_600_000;
    expect((await env.act("list")).orphans.map((orphan) => orphan.domain)).toEqual(["shop.example.com"]);
  });

  test("a zone another connection still lists keeps its records tracked", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    await env.connect(SECOND_TOKEN);
    env.cf.tokens.get(TOKEN)!.accounts = [];
    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    expect((await env.act("check")).orphans.map((orphan) => orphan.domain)).toEqual(["shop.example.com"]);
  });

  test("Keep forgets them and changes nothing in Cloudflare", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    const writes = env.cf.writes().length;
    expect((await env.act("forget-records", { domain: "shop.example.com" })).orphans).toEqual([]);
    expect(env.cf.writes().length).toBe(writes);
  });
});

describe("limits and failures", () => {
  test("a write nobody answers ends its zone's writes for this check, and no other zone's", async () => {
    const env = setup();
    const other = env.cf.zone("example.org", env.agency);
    const domains = ["a.example.com", "b.example.com", "c.example.com", "example.org"];
    domains.forEach((domain, index) => env.sites.push(site(20 + index, domain)));
    await env.connect();
    await env.act("assign", { domains, profileId: "web" });
    const tried: string[] = [];
    env.unanswered = (method, address) => {
      if (method === "GET" || address.includes(other.id)) return false;
      tried.push(address);
      return true;
    };
    const down = await env.automatic();
    expect(tried).toHaveLength(1);
    const plan = (reply: DnsReply, domain: string) => reply.sites.find((entry) => entry.domain === domain)!.plan!;
    for (const domain of domains.slice(0, 3)) expect(plan(down, domain).problems).toEqual(["Cloudflare: the request failed; check the address and the network"]);
    expect(plan(down, "example.org")).toMatchObject({ problems: [], changes: [] });

    env.unanswered = undefined;
    const up = await env.act("check");
    for (const domain of domains) expect(plan(up, domain)).toMatchObject({ problems: [], changes: [] });
  });

  test("a token check that is rate limited remembers the wait even though nothing is saved", async () => {
    const env = setup();
    env.cf.limit = { after: 0, retryAfter: "600" };
    await expect(env.connect()).rejects.toThrow("asked to wait");
    const calls = env.cf.calls.length;
    await expect(env.connect()).rejects.toThrow("asked to wait");
    expect(env.cf.calls.length).toBe(calls);
    expect((await env.act("list")).waitUntil).toBeGreaterThan(Date.now());
  });

  test("a 429 is remembered between runs and no call is made until it passes", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    env.cf.limit = { after: 0, retryAfter: "600" };
    const state = await env.act("check");
    expect(state.waitUntil).toBeGreaterThan(Date.now());
    const calls = env.cf.calls.length;
    await env.act("check");
    expect(env.cf.calls.length).toBe(calls);
  });

  test("a check Cloudflare does not answer keeps each site's zone and the zones to pick from, until the token is refused", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    const before = await env.act("check");
    const zoneOf = (state: typeof before) => state.sites.find((entry) => entry.domain === "example.com")!.plan!.zone;
    expect(zoneOf(before)!.name).toBe("example.com");
    const inner = env.cf.fetch;
    env.cf.fetch = async () => new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: "Upstream outage" }] }), { status: 503 });
    const down = await env.act("check");
    expect(zoneOf(down)).toEqual(zoneOf(before));
    expect(down.sites.find((entry) => entry.domain === "example.com")!.plan!.problems[0]).toContain("Upstream outage");
    expect(down.zones).toEqual(before.zones);
    expect(down.connections[0]!).toMatchObject({ active: false, zones: before.connections[0]!.zones });

    env.cf.fetch = inner;
    env.cf.tokens.get(TOKEN)!.status = "disabled";
    const refused = await env.act("check");
    expect(zoneOf(refused)).toBeNull();
    expect(refused.zones).toEqual([]);
  });

  test("one zone that fails to read does not stop another", async () => {
    const env = setup();
    env.cf.zone("example.org", env.agency);
    env.sites.push(site(4, "example.org"));
    await env.connect();
    await env.act("assign", { domains: ["example.com", "example.org"], profileId: "web" });
    await env.automatic();
    const broken = env.cf.zones.find((zone) => zone.name === "example.org")!;
    const inner = env.cf.fetch;
    env.cf.fetch = async (url, init) => new URL(url).pathname.includes(`/zones/${broken.id}/dns_records`)
      ? new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Internal error" }] }), { status: 500 })
      : inner(url, init);
    env.cf.recordsOf("example.com").find((record) => record.type === "A" && record.name === "example.com")!.content = "198.51.100.1";
    const state = await env.act("check");
    expect(state.sites.find((entry) => entry.domain === "example.org")!.plan!.problems[0]).toContain("Internal error");
    expect(env.records()).toContain("A example.com 203.0.113.10 proxied");
  });
});

test("CloudPanel's sites are read with their certificate and creation time", () => {
  const dir = mkdtempSync(join(tmpdir(), "dns-panel-"));
  dirs.push(dir);
  const db = new Database(join(dir, "db.sq3"));
  db.exec(`CREATE TABLE certificate (id INTEGER PRIMARY KEY, type VARCHAR(64));
    CREATE TABLE site (id INTEGER PRIMARY KEY, certificate_id INTEGER, created_at DATETIME, type VARCHAR(64), domain_name VARCHAR(128),
      allow_traffic_from_cloudflare_only BOOLEAN);
    INSERT INTO certificate VALUES (1, '1'), (2, '2');
    INSERT INTO site VALUES (1, 1, '2026-10-18 09:59:00', 'wordpress', 'Example.com', 1), (2, 2, '2026-01-01 00:00:00', 'php', 'shop.example.com', 0),
      (3, NULL, '2026-01-01 00:00:00', 'php', 'not a domain', 0);`);
  db.close();
  expect(panelSites(join(dir, "db.sq3"))).toEqual([
    { id: 1, domain: "example.com", type: "wordpress", createdAt: Date.parse("2026-10-18T09:59:00Z"), selfSigned: true, cloudflareOnly: true },
    { id: 2, domain: "shop.example.com", type: "php", createdAt: Date.parse("2026-01-01T00:00:00Z"), selfSigned: false, cloudflareOnly: false },
  ]);
});

test("an address is detected only when it can be told, and an IPv4 is never taken to be missing", () => {
  const nic = (...addresses: string[]) => ({
    eth0: addresses.map((address) => ({ address, family: address.includes(":") ? "IPv6" : "IPv4", internal: false })),
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  });
  const router = { ipv6: () => "", routes: () => "eth0\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0" };
  expect(detectAddresses(nic("46.225.93.37", "2a01:4f8:c2c:7b9::1", "fe80::1"), "")).toEqual({ ipv4: "46.225.93.37", ipv6: "2a01:4f8:c2c:7b9::1" });
  // Behind NAT, once CloudPanel's cached address has expired and nothing was looked up.
  expect(detectAddresses(nic("10.0.0.5"), "", NO_LOOK, router)).toEqual({ ipv4: null, ipv6: "", behindRouter: true });
  expect(detectAddresses(nic("10.0.0.5"), "203.0.113.10", NO_LOOK, router)).toEqual({ ipv4: "203.0.113.10", ipv6: "", behindRouter: true });
  expect(detectAddresses(nic("203.0.113.10", "203.0.113.11", "2001:4860::1", "2001:4860::2"), "")).toEqual({ ipv4: null, ipv6: null });
});

test("an attempt cut short still counts toward the certificate limit", () => {
  const domain = "brand-new.example.com";
  const requests: Record<string, SslRequest> = {
    [domain]: { siteId: 7, requestedAt: START, attempts: MAX_ATTEMPTS, nextAttemptAt: 0, state: "Requesting a certificate", done: false },
  };
  const plan = {
    domain, httpProfileId: "web", mailProfileId: null, mode: "enforce", problems: [], changes: [], certificateNames: [domain],
    zone: { name: "example.com", status: "active", nameServers: [] },
  } as unknown as SitePlan;
  expect(dueRequests(requests, [plan], [site(7, domain, { selfSigned: true })], START)).toEqual([]);
  expect(requests[domain]).toMatchObject({ done: true, attempts: MAX_ATTEMPTS });
});

test("state that cannot be read while redacting does not hide the failure", async () => {
  const env = setup();
  await env.connect();
  chmodSync(join(env.dir, "state", "cloudflare", "secrets.json"), 0o666);
  await expect(env.act("set-automatic", { automatic: "sometimes" })).rejects.toThrow("Say whether DNS is Automatic");
});

describe("wildcard DNS", () => {
  test("apex and subdomain planned together write *.zone once and leave the subdomain covered", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com", "shop.example.com"], profileId: "web" });
    // In Ask first, before *.example.com exists, shop.example.com is not falsely reported as covered.
    const asking = await env.act("check");
    const askingShop = asking.sites.find((entry) => entry.domain === "shop.example.com")!.plan!;
    expect(askingShop.wildcard).toBeUndefined();
    expect(askingShop.changes.map((change) => change.subject)).toEqual(expect.arrayContaining(["A shop.example.com", "AAAA shop.example.com"]));

    const review = await env.act("set-automatic", { automatic: true });
    const reviewShop = review.review!.sites.find((plan) => plan.domain === "shop.example.com")!;
    expect(reviewShop.wildcard).toBe("*.example.com");
    expect(reviewShop.changes.filter((change) => /^(A|AAAA) /.test(change.subject))).toEqual([]);

    const applied = await env.act("confirm", { token: review.review!.token });
    expect(env.records()).toEqual([
      "A *.example.com 203.0.113.10 proxied", "A example.com 203.0.113.10 proxied",
      "AAAA *.example.com 2001:db8::10 proxied", "AAAA example.com 2001:db8::10 proxied",
    ]);
    expect(applied.sites.find((entry) => entry.domain === "shop.example.com")!.plan!.wildcard).toBe("*.example.com");
    // A site in sync shows nothing but that, whatever connects or covers it.
    const html = dashboardContent({
      ...applied,
      connections: [...applied.connections, { ...applied.connections[0]!, id: "cf-2", label: "Second" }],
    });
    expect(html.match(/<td class="dns-status"><span class="badge tone-ok">In sync<\/span><\/td>/g)).toHaveLength(2);

    // A new subdomain joining the default profile makes zero record writes and is ready immediately.
    await env.act("set-default", { profileId: "web" });
    env.sites.push(site(7, "fresh.example.com", { createdAt: START }));
    const writes = env.cf.writes().length;
    await env.act("sync-sites");
    expect(env.cf.writes().length).toBe(writes);
    const provision = await env.act<ProvisionReply>("provision", undefined, ["--domain=fresh.example.com"]);
    expect(provision).toEqual({ managed: true, ready: true, reason: "DNS is in place", certificateNames: ["fresh.example.com"], shared: true });
  });

  test("adding an apex wildcard creates *.zone before deleting redundant subdomain records and clears orphan tracking", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    expect(env.records()).toEqual(["A shop.example.com 203.0.113.10 proxied", "AAAA shop.example.com 2001:db8::10 proxied"]);

    const review = await env.act("assign", { domains: ["example.com"], profileId: "web" });
    expect(review.review!.sites.map((plan) => plan.domain).sort()).toEqual(["example.com", "shop.example.com"]);
    const shopReview = review.review!.sites.find((plan) => plan.domain === "shop.example.com")!;
    expect(shopReview.wildcard).toBe("*.example.com");
    expect(shopReview.changes.every((change) => change.action === "delete" && change.detail.includes("covered by *.example.com"))).toBe(true);

    const beforeWrites = env.cf.writes().length;
    await env.act("confirm", { token: review.review!.token });
    const recordWrites = env.cf.writes().slice(beforeWrites).filter((call) => call.path.includes("/dns_records"));
    const firstDelete = recordWrites.findIndex((call) => call.method === "DELETE");
    const lastCreate = recordWrites.map((call) => call.method).lastIndexOf("POST");
    expect(firstDelete).toBeGreaterThan(lastCreate);
    expect(env.records()).toEqual([
      "A *.example.com 203.0.113.10 proxied", "A example.com 203.0.113.10 proxied",
      "AAAA *.example.com 2001:db8::10 proxied", "AAAA example.com 2001:db8::10 proxied",
    ]);

    // Deleting the handed-off subdomain leaves no orphans; deleting the apex preserves *.example.com while another site relies on it.
    env.sites.push(site(3, "blog.example.com"));
    const blogAssign = await env.act("assign", { domains: ["blog.example.com"], profileId: "web" });
    await env.act("confirm", { token: blogAssign.review!.token });
    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    expect((await env.act("list")).orphans).toEqual([]);

    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "example.com"), 1);
    const removal = await env.act("remove-records", { domain: "example.com" });
    expect(removal.review!.sites[0]!.changes.map((change) => change.subject).sort()).toEqual(["A example.com", "AAAA example.com"]);
    expect(removal.review!.text).toContain("used by another site");
  });

  test("an obstructed subdomain falls back to explicit records with a reason, and www is dropped from certificateNames when obstructed", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "MX", name: "shop.example.com", content: "mail.example.net", priority: 10 });
    env.cf.record("example.com", { type: "CNAME", name: "www.example.com", content: "external.example.net" });
    await env.connect();
    await env.act("assign", { domains: ["example.com", "shop.example.com"], profileId: "web" });
    const applied = await env.automatic();
    const shopPlan = applied.sites.find((entry) => entry.domain === "shop.example.com")!.plan!;
    expect(shopPlan.wildcard).toBeUndefined();
    expect(shopPlan.wildcardBlocked).toBe("*.example.com does not match shop.example.com while MX shop.example.com exists, so explicit records are needed");
    expect(env.records()).toContain("A shop.example.com 203.0.113.10 proxied");
    expect(env.records()).toContain("AAAA shop.example.com 2001:db8::10 proxied");
    expect((await env.act<ProvisionReply>("provision", undefined, ["--domain=example.com"])).certificateNames).toEqual(["example.com"]);
  });

  test("a subdomain still gets explicit records when its apex cannot write the wildcard", async () => {
    const env = setup();
    await env.connect();
    // Link Mailcow to create the Mailcow Mail profile, assign example.com to Web + Mailcow, then remove Mailcow so enforce skips example.com.
    await env.act("save-mailcow", { url: "mail.example.net", key: MAILCOW_KEY });
    await env.act("assign", { domains: ["shop.example.com"], httpProfileId: "web" });
    await env.automatic();
    await env.act("remove-mailcow", {});
    await env.act("assign", { domains: ["example.com"], httpProfileId: "web", mailProfileId: "mailcow" });
    // Clear shop's records to verify reconcile writes explicit records for shop rather than assuming example.com wrote *.example.com.
    env.cf.records.set(env.cf.zones[0]!.id, []);
    await env.act("check");
    expect(env.records()).toEqual(["A shop.example.com 203.0.113.10 proxied", "AAAA shop.example.com 2001:db8::10 proxied"]);
  });

  test("Ask first recognises an existing foreign wildcard without relying on unapplied siblings", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
    await env.connect();
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    const asking = await env.act("check");
    const plan = asking.sites.find((entry) => entry.domain === "shop.example.com")!.plan!;
    expect(plan.wildcard).toBe("*.example.com");
    expect(plan.changes.filter((change) => /^(A|AAAA) /.test(change.subject))).toEqual([]);
  });

  test("a sibling TXT record or unproxied panel hostname below a covered subdomain keeps explicit records on the subdomain", async () => {
    const env = setup();
    env.sites.push(site(3, "b.example.com"), site(4, "sub.shop.example.com"));
    env.cf.deniedPhases.add("http_config_settings");
    await env.connect();
    const txtProfile = await env.act("save-profile", {
      name: "Verify",
      records: [{ type: "TXT", name: "{domain}", content: "verify=1" }],
      mailcow: false,
      zone: { ssl: null, alwaysHttps: null, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] },
    });
    const verifyId = txtProfile.profiles.find((p) => p.name === "Verify")!.id;
    await env.act("assign", { domains: ["example.com", "shop.example.com", "b.example.com"], profileId: "web" });
    await env.act("assign", { domains: ["sub.shop.example.com"], profileId: verifyId });
    await env.act("set-panel-host", { name: "k7m2p9x4.b.example.com" });

    const review = await env.act("set-automatic", { automatic: true });
    const shopReview = review.review!.sites.find((plan) => plan.domain === "shop.example.com")!;
    const bReview = review.review!.sites.find((plan) => plan.domain === "b.example.com")!;
    expect(shopReview.wildcardBlocked).toContain("TXT sub.shop.example.com");
    expect(bReview.wildcardBlocked).toContain("k7m2p9x4.b.example.com");

    await env.act("confirm", { token: review.review!.token });
    expect(env.records()).toEqual(expect.arrayContaining([
      "A *.example.com 203.0.113.10 proxied",
      "A shop.example.com 203.0.113.10 proxied",
      "AAAA shop.example.com 2001:db8::10 proxied",
      "TXT sub.shop.example.com \"verify=1\"",
      "A b.example.com 203.0.113.10 proxied",
      "AAAA b.example.com 2001:db8::10 proxied",
      "A k7m2p9x4.b.example.com 203.0.113.10",
    ]));
  });

  test("post-enforce plans stay live when an apex fails with diff problems, keeping orphan tracking and SSL readiness", async () => {
    const env = setup();
    // Duplicate SPF records with differing endings give example.com a diff.problem (not a render problem).
    env.cf.record("example.com", { type: "TXT", name: "example.com", content: '"v=spf1 include:a.example ~all"' });
    env.cf.record("example.com", { type: "TXT", name: "example.com", content: '"v=spf1 include:b.example -all"' });
    env.mc.domains.add("example.com");
    env.mc.key("example.com", "dkim");
    await env.connect();
    await env.act("save-mailcow", { url: "mail.example.net", key: MAILCOW_KEY });
    await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env.automatic();
    // Put example.com in Web + Mailcow via policy on disk (simulating a pre-existing broken apex during scheduled check).
    const policyPath = join(env.dir, "state", "policy.json");
    const saved = JSON.parse(readFileSync(policyPath, "utf8"));
    saved.assignments["example.com"] = { http: "web", mail: "mailcow" };
    writeFileSync(policyPath, JSON.stringify(saved));

    const checked = await env.act("check");
    const shopPlan = checked.sites.find((entry) => entry.domain === "shop.example.com")!.plan!;
    expect(shopPlan.wildcard).toBeUndefined();
    expect(shopPlan.changes).toEqual([]);
    expect(env.records()).toEqual(expect.arrayContaining(["A shop.example.com 203.0.113.10 proxied", "AAAA shop.example.com 2001:db8::10 proxied"]));
    expect((await env.act<ProvisionReply>("provision", undefined, ["--domain=shop.example.com"])).ready).toBe(true);
    // Orphan tracking for shop.example.com was not dropped.
    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    expect((await env.act("list")).orphans).toEqual([{ domain: "shop.example.com", zone: "example.com", records: 2 }]);
  });

  test("a held new apex site never splits or collides on an existing wildcard, and omits www from certificateNames while held", async () => {
    const env = setup();
    env.cf.zone("client.org", env.agency);
    env.cf.record("client.org", { type: "A", name: "*.client.org", content: "198.51.100.4", proxied: false });
    env.cf.zone("cname-wild.org", env.agency);
    env.cf.record("cname-wild.org", { type: "CNAME", name: "*.cname-wild.org", content: "other.example.net" });
    await env.connect();
    await env.act("set-default", { profileId: "web" });
    await env.automatic();

    env.sites.push(site(8, "client.org", { createdAt: START }), site(9, "cname-wild.org", { createdAt: START }));
    await env.act("sync-sites");

    // Existing A *.client.org stays untouched and no AAAA *.client.org is created beside it.
    expect(env.records("client.org")).toEqual([
      "A *.client.org 198.51.100.4",
      "A client.org 203.0.113.10 proxied",
      "AAAA client.org 2001:db8::10 proxied",
    ]);
    const provision = await env.act<ProvisionReply>("provision", undefined, ["--domain=client.org"]);
    expect(provision).toEqual({ managed: true, ready: true, reason: "DNS is in place", certificateNames: ["client.org"], shared: true });

    // Existing CNAME *.cname-wild.org is left untouched with no 81054 conflict error.
    expect(env.records("cname-wild.org")).toEqual([
      "A cname-wild.org 203.0.113.10 proxied",
      "AAAA cname-wild.org 2001:db8::10 proxied",
      "CNAME *.cname-wild.org other.example.net",
    ]);
    const cnameState = (await env.act("list")).sites.find((entry) => entry.domain === "cname-wild.org")!.plan!;
    expect(cnameState.problems).toEqual([]);
    expect(cnameState.held).toBe(true);
  });

  test("affected() pulls wildcard-covered ancestors when a descendant panel host is added, and keeps orphans when a profile drops rows", async () => {
    const env = setup();
    // Unproxied, the panel hostname needs a record of its own beside the proxied wildcard.
    env.cf.deniedPhases.add("http_config_settings");
    await env.connect();
    await env.act("assign", { domains: ["example.com", "shop.example.com"], profileId: "web" });
    await env.automatic();
    expect(env.records().some((record) => record.includes("shop.example.com"))).toBe(false);

    // Adding a panel hostname beneath shop.example.com brings shop.example.com into the review so it gets explicit A/AAAA at the same time.
    const review = await env.act("set-panel-host", { name: "sub.shop.example.com" });
    expect(review.review!.sites.map((plan) => plan.domain).sort()).toEqual(["shop.example.com", "sub.shop.example.com"]);
    await env.act("confirm", { token: review.review!.token });
    expect(env.records()).toEqual(expect.arrayContaining([
      "A shop.example.com 203.0.113.10 proxied",
      "AAAA shop.example.com 2001:db8::10 proxied",
      "A sub.shop.example.com 203.0.113.10",
    ]));

    // Removing all rows from a profile stops managing them without wiping orphan tracking for already-written records.
    const web = (await env.act("list")).profiles.find((profile) => profile.id === "web")!;
    const cleared = await env.act("save-profile", { ...web, records: [] });
    await env.act("confirm", { token: cleared.review!.token });
    env.sites.splice(env.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    expect((await env.act("list")).orphans).toEqual([{ domain: "shop.example.com", zone: "example.com", records: 2 }]);
  });

  test("wildcardAffected includes descendants of a non-wildcard intermediate ancestor, writeOrder handles zone-level non-address rows, and refresh keeps pending orphans", async () => {
    const env = setup();
    env.sites.push(site(3, "a.sub.example.com"));
    env.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    env.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
    env.cf.deniedPhases.add("http_config_settings");
    await env.connect();
    await env.act("assign", { domains: ["a.sub.example.com"], profileId: "web" });
    await env.automatic();
    expect(env.records().some((record) => record.includes("a.sub.example.com"))).toBe(false);

    // Adding a panel hostname at intermediate ancestor sub.example.com brings descendant a.sub.example.com into the review.
    const review = await env.act("set-panel-host", { name: "sub.example.com" });
    expect(review.review!.sites.map((plan) => plan.domain).sort()).toEqual(["a.sub.example.com", "sub.example.com"]);
    await env.act("confirm", { token: review.review!.token });
    expect(env.records()).toEqual(expect.arrayContaining([
      "A a.sub.example.com 203.0.113.10 proxied",
      "AAAA a.sub.example.com 2001:db8::10 proxied",
      "A sub.example.com 203.0.113.10",
    ]));

    // Zone-level non-address row (CAA {zone}) on a longer blocked subdomain must not outrank a shorter blocking sibling in writeOrder.
    const env2 = setup();
    env2.sites.push(site(3, "longname.sub.example.com"));
    env2.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    env2.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
    env2.cf.deniedPhases.add("http_config_settings");
    await env2.connect();
    const web = (await env2.act("list")).profiles.find((profile) => profile.id === "web")!;
    await env2.act("save-profile", { ...web, records: [...web.records, { type: "CAA", name: "{zone}", content: '0 issue "letsencrypt.org"', ttl: 1 }] });
    await env2.act("assign", { domains: ["longname.sub.example.com"], profileId: "web" });
    await env2.act("set-panel-host", { name: "b.sub.example.com" });
    await env2.automatic();
    expect(env2.records()).toEqual(expect.arrayContaining([
      "A longname.sub.example.com 203.0.113.10 proxied",
      "AAAA longname.sub.example.com 2001:db8::10 proxied",
      "A b.sub.example.com 203.0.113.10",
    ]));

    // A read-only refresh after a matching wildcard appears must not drop orphan tracking while explicit records are still pending deletion.
    const env3 = setup();
    await env3.connect();
    await env3.act("assign", { domains: ["shop.example.com"], profileId: "web" });
    await env3.automatic();
    env3.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    env3.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: true });
    // Trigger a read-only refresh (saving a second connection calls tryRefresh("all") without enforce()).
    await env3.connect(SECOND_TOKEN);
    env3.sites.splice(env3.sites.findIndex((entry) => entry.domain === "shop.example.com"), 1);
    expect((await env3.act("list")).orphans).toEqual([{ domain: "shop.example.com", zone: "example.com", records: 2 }]);
  });

  test("skips a Panel-gate-only token for DNS writes when a DNS-capable connection reaches the same zone, and preserves unmigrated legacy credentials", async () => {
    const env = setup();
    const gateOnlyToken = "cf-gate-only-token-0123456789abc";
    env.cf.token(gateOnlyToken, {
      owner: "user",
      accounts: [env.agency],
      policies: [policy(["DNS Read", "Zone Read", "SSL and Certificates Write", "API Tokens Read"], { "com.cloudflare.api.account.zone.*": "*" })],
    });
    // Connect Panel-gate-only first, DNS-capable second.
    await env.connect(gateOnlyToken);
    await env.connect(TOKEN);
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.automatic();
    expect(env.records()).toContain("A example.com 203.0.113.10 proxied");

    // Mutating Mailcow on an unmigrated legacy store does not wipe legacy Cloudflare connections/tokens.
    const legacy = setup();
    const stateDir = join(legacy.dir, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "policy.json"), JSON.stringify({
      ...seededPolicy(),
      connections: [{ id: "cf-legacy01", label: "Legacy" }],
      mailcow: { url: "https://mail.example.net", host: "mail.example.net", sharedMailbox: "" },
    }), { mode: 0o600 });
    writeFileSync(join(stateDir, "secrets.json"), JSON.stringify({
      cloudflare: { "cf-legacy01": TOKEN },
      mailcowKey: MAILCOW_KEY,
    }), { mode: 0o600 });
    await legacy.act("remove-mailcow", {});
    expect(JSON.parse(readFileSync(join(stateDir, "policy.json"), "utf8")).connections).toEqual([{ id: "cf-legacy01", label: "Legacy" }]);
    expect(JSON.parse(readFileSync(join(stateDir, "secrets.json"), "utf8"))).toEqual({
      cloudflare: { "cf-legacy01": TOKEN },
      mailcowKey: "",
    });
  });
});

describe("a domain keeps the DMARC it has", () => {
  const STRICT = "v=DMARC1; p=reject; rua=mailto:reports@example.com";
  const dmarcOf = (env: ReturnType<typeof setup>, name = "_dmarc.example.com") =>
    env.cf.recordsOf("example.com").filter((record) => record.name === name).map((record) => `${record.type} ${String(record.content).replace(/^"|"$/g, "")}`).sort();
  const siteOf = (reply: DnsReply, domain = "example.com") => reply.sites.find((candidate) => candidate.domain === domain)!;

  test.each([
    ["a stricter record", { type: "TXT", content: STRICT }],
    ["a hosted CNAME", { type: "CNAME", content: "example.com.dmarc-host.example" }],
  ])("%s stays in Ask first, when assigned, in Automatic and when the row is edited", async (_, live) => {
    const env = setup();
    env.cf.record("example.com", { ...live, name: "_dmarc.example.com", ttl: 300, proxied: false });
    const before = dmarcOf(env);
    await env.connect();
    let reply = await env.act("assign", { domains: ["example.com"], mailProfileId: "dmarc" });
    expect(siteOf(reply).plan).toMatchObject({ changes: [], problems: [] });
    const review = await env.act("set-automatic", { automatic: true });
    expect(review.review!.sites.flatMap((plan) => plan.changes)).toEqual([]);
    await env.act("confirm", { token: review.review!.token });
    await env.act("check");
    const { profiles } = await env.act("list");
    const profile = profiles.find((candidate) => candidate.id === "dmarc")!;
    reply = await env.act("save-profile", { ...profile, records: [{ ...profile.records[0]!, content: "v=DMARC1; p=quarantine" }] });
    expect(reply.review!.sites.flatMap((plan) => plan.changes)).toEqual([]);
    await env.act("confirm", { token: reply.review!.token });
    await env.act("reconcile");
    expect(dmarcOf(env)).toEqual(before);
    expect(env.cf.writes()).toEqual([]);

    const detail = await env.act<{ records: { name: string; status: string }[] }>("site-detail", undefined, ["--domain=example.com"]);
    expect(detail.records.map(({ name, status }) => ({ name, status }))).toEqual([{ name: "_dmarc.example.com", status: "ok" }]);

    // Nothing here was DNS's own, so the deleted site leaves nothing to remove.
    env.sites.splice(0, 1);
    expect((await env.act("check")).orphans).toEqual([]);
  });

  test("a new site gets a missing record and keeps the one it has", async () => {
    const env = setup();
    await env.connect();
    await env.act("save-profile", { name: "Own DMARC", role: "mail", mailcow: false, records: [{ type: "TXT", name: "_dmarc.{domain}", content: "v=DMARC1; p=none", ttl: 1 }] });
    await env.act("set-default", { mailProfileId: "own-dmarc" });
    await env.automatic();
    env.cf.record("example.com", { type: "TXT", name: "_dmarc.kept.example.com", content: STRICT, ttl: 1 });
    env.sites.push(site(11, "kept.example.com", { createdAt: env.clock.now }), site(12, "bare.example.com", { createdAt: env.clock.now }));
    await env.act("sync-sites");
    expect(dmarcOf(env, "_dmarc.kept.example.com")).toEqual([`TXT ${STRICT}`]);
    expect(dmarcOf(env, "_dmarc.bare.example.com")).toEqual(["TXT v=DMARC1; p=none"]);
    const state = await env.act("list");
    expect(siteOf(state, "kept.example.com").plan).toMatchObject({ changes: [], problems: [] });
    expect(siteOf(state, "kept.example.com").plan!.held).toBeUndefined();
  });

  test("editing the row leaves the record DNS added, which a deleted site still offers for removal", async () => {
    const env = setup();
    await env.connect();
    const profile = (await env.act("list")).profiles.find((candidate) => candidate.id === "google")!;
    const records = (content: string) => [...profile.records, { type: "TXT", name: "_dmarc.{domain}", content, ttl: 1 }];
    await env.act("save-profile", { ...profile, records: records("v=DMARC1; p=none") });
    await env.act("assign", { domains: ["example.com"], mailProfileId: "google" });
    await env.automatic();
    expect(dmarcOf(env)).toEqual(["TXT v=DMARC1; p=none"]);
    const edited = await env.act("save-profile", { ...profile, records: records("v=DMARC1; p=reject") });
    expect(edited.review!.sites.flatMap((plan) => plan.changes)).toEqual([]);
    await env.act("confirm", { token: edited.review!.token });
    await env.act("check");
    expect(dmarcOf(env)).toEqual(["TXT v=DMARC1; p=none"]);

    env.sites.splice(0, 1);
    await env.act("check");
    const removal = await env.act("remove-records", { domain: "example.com" });
    expect(removal.review!.sites[0]!.changes.map((change) => change.subject)).toContain("TXT _dmarc.example.com");
    await env.act("confirm", { token: removal.review!.token });
    expect(dmarcOf(env)).toEqual([]);
  });

  test("a record edited after DNS added it is kept, and stays when the role or the site goes", async () => {
    const env = setup();
    await env.connect();
    await env.act("assign", { domains: ["example.com"], mailProfileId: "dmarc" });
    await env.automatic();
    env.cf.recordsOf("example.com").find((record) => record.name === "_dmarc.example.com")!.content = STRICT;
    expect(siteOf(await env.act("check")).plan).toMatchObject({ changes: [], problems: [] });
    expect(dmarcOf(env)).toEqual([`TXT ${STRICT}`]);
    await env.act("assign", { domains: ["example.com"], mailProfileId: null });
    expect(dmarcOf(env)).toEqual([`TXT ${STRICT}`]);
    env.sites.splice(0, 1);
    expect((await env.act("check")).orphans).toEqual([]);
  });

  test("two sites that disagree over a hosted CNAME's name block the review", async () => {
    const env = setup();
    env.sites.push({ ...env.sites[0]!, domain: "shop.example.com" });
    env.cf.record("example.com", { type: "CNAME", name: "_dmarc.example.com", content: "example.com.dmarc-host.example", ttl: 1, proxied: false });
    await env.connect();
    const save = (name: string, row: object) => env.act("save-profile", { name, role: "mail", mailcow: false, records: [{ name: "_dmarc.{zone}", ttl: 1, ...row }] });
    await save("Hosted", { type: "CNAME", content: "example.com.dmarc-host.example" });
    await save("Verify", { type: "TXT", content: "verify=1" });
    await env.act("assign", { domains: ["example.com"], mailProfileId: "hosted" });
    await env.act("assign", { domains: ["shop.example.com"], mailProfileId: "verify" });
    expect((await env.act("set-automatic", { automatic: true })).review!.blocked).toBe(true);
    expect(env.cf.writes()).toEqual([]);
    const reply = await env.act("check");
    expect(siteOf(reply).plan!.problems).toEqual([]);
    expect(siteOf(reply, "shop.example.com").plan!.problems).toHaveLength(1);
  });

  test("a Mailcow profile with a DMARC row sets up the rest and keeps a hosted CNAME", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "CNAME", name: "_dmarc.example.com", content: "example.com.dmarc-host.example", ttl: 1, proxied: false });
    await env.connect();
    await env.act("save-mailcow", { url: "mail.example.net", key: MAILCOW_KEY });
    const profile = (await env.act("list")).profiles.find((candidate) => candidate.id === "mailcow")!;
    await env.act("save-profile", { ...profile, records: [...profile.records, { type: "TXT", name: "_dmarc.{domain}", content: "v=DMARC1; p=none", ttl: 1 }] });
    await env.act("assign", { domains: ["example.com"], mailProfileId: "mailcow" });
    await env.automatic();
    expect(env.records()).toContain("MX example.com mail.example.net");
    expect(dmarcOf(env)).toEqual(["CNAME example.com.dmarc-host.example"]);
    expect(siteOf(await env.act("check")).plan).toMatchObject({ changes: [], problems: [] });
  });

  test("the page says so on a profile with a DMARC row, and only there", async () => {
    const env = setup();
    await env.connect();
    const state = await env.act("list");
    const row = (id: string, from = state) => {
      const html = dashboardContent(from);
      return html.slice(html.indexOf(`data-profile="${id}"`)).split("</li>")[0]!;
    };
    expect(row("dmarc")).toContain("DMARC p=none, added where a domain has none");
    expect(row("google")).not.toContain("DMARC");
    const profile = state.profiles.find((candidate) => candidate.id === "dmarc")!;
    expect(row("dmarc", await env.act("save-profile", { ...profile, replaceDmarc: true }))).toContain("DMARC p=none, replaces what a domain has");
  });
});

describe("a profile that replaces the DMARC domains have", () => {
  /** The seeded DMARC profile as another version saved it, past the checks a save makes now. */
  const storeProfile = async (env: ReturnType<typeof setup>, over: object) => {
    await save(env, {});
    const file = join(env.dir, "state", "policy.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.profiles = saved.profiles.map((profile: { id: string }) => profile.id === "dmarc" ? { ...profile, ...over } : profile);
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  };
  const STRICT = "v=DMARC1; p=reject; rua=mailto:reports@example.com";
  const dmarcOf = (env: ReturnType<typeof setup>, name = "_dmarc.example.com") =>
    env.cf.recordsOf("example.com").filter((record) => record.name === name).map((record) => `${record.type} ${String(record.content).replace(/^"|"$/g, "")}`).sort();
  const save = async (env: ReturnType<typeof setup>, body: object) => {
    const profile = (await env.act("list")).profiles.find((candidate) => candidate.id === "dmarc")!;
    return env.act("save-profile", { ...profile, ...body });
  };

  test("shows a weaker level before Automatic writes it, then keeps to its own", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "TXT", name: "_dmarc.example.com", content: STRICT, ttl: 300, proxied: false });
    await env.connect();
    await env.act("assign", { domains: ["example.com"], mailProfileId: "dmarc" });
    await env.automatic();
    expect(dmarcOf(env)).toEqual([`TXT ${STRICT}`]);

    const { review } = await save(env, { replaceDmarc: true });
    expect(env.cf.writes()).toEqual([]);
    expect(review).toMatchObject({ danger: true, sites: [{ domain: "example.com", changes: [
      { action: "update", subject: "TXT _dmarc.example.com", detail: "v=DMARC1; p=none", before: `${STRICT} · TTL 300`, warning: "Weaker DMARC: reject to none" },
    ] }] });
    expect(review!.text).toContain("DMARC gets weaker or leaves its host on 1 site, listed first.");
    await env.act("confirm", { token: review!.token });
    expect(dmarcOf(env)).toEqual(["TXT v=DMARC1; p=none"]);

    env.cf.recordsOf("example.com").find((record) => record.name === "_dmarc.example.com")!.content = STRICT;
    await env.act("check");
    expect(dmarcOf(env)).toEqual(["TXT v=DMARC1; p=none"]);

    // Off again, the domain keeps what it has by then.
    const off = await save(env, { replaceDmarc: false });
    expect(off.review!.sites.flatMap((plan) => plan.changes)).toEqual([]);
    await env.act("confirm", { token: off.review!.token });
    env.cf.recordsOf("example.com").find((record) => record.name === "_dmarc.example.com")!.content = STRICT;
    await env.act("check");
    expect(dmarcOf(env)).toEqual([`TXT ${STRICT}`]);
  });

  test("in Ask first writes nothing, and turning Automatic on shows what leaves its host", async () => {
    const env = setup();
    env.sites.push({ ...env.sites[0]!, id: 3, domain: "blog.example.com" });
    env.cf.record("example.com", { type: "CNAME", name: "_dmarc.example.com", content: "example.com.dmarc-host.example", ttl: 1, proxied: false });
    await env.connect();
    await env.act("assign", { domains: ["blog.example.com"], httpProfileId: "web" });
    await env.act("assign", { domains: ["example.com"], mailProfileId: "dmarc" });
    const saved = await save(env, { records: [], dmarcFields: { policy: "reject", reports: "dmarc@{domain}", row: null, index: null }, replaceDmarc: true });
    expect(saved.review).toBeUndefined();
    expect(saved.sites.find((candidate) => candidate.domain === "example.com")!.plan!.changes.map((change) => change.action)).toEqual(["delete", "create"]);
    const { review } = await env.act("set-automatic", { automatic: true });
    expect(env.cf.writes()).toEqual([]);
    expect(review!.sites[0]).toMatchObject({ domain: "example.com", changes: [{ action: "delete", warning: expect.stringContaining("example.com.dmarc-host.example") }, { action: "create" }] });
    await env.act("confirm", { token: review!.token });
    expect(dmarcOf(env)).toEqual(["TXT v=DMARC1; p=reject; rua=mailto:dmarc@example.com"]);
  });

  const NONE = { type: "TXT", name: "_dmarc.{domain}", content: "v=DMARC1; p=none", ttl: 1 };
  const planOf = (reply: DnsReply, domain = "example.com") => reply.sites.find((candidate) => candidate.domain === domain)!.plan!;

  test("never takes a delegation away for a DMARC row at another name", async () => {
    const env = setup();
    const ns = () => env.cf.recordsOf("example.com").filter((record) => record.type === "NS").map((record) => record.content);
    for (const content of ["ns1.other.example", "ns2.other.example"]) env.cf.record("example.com", { type: "NS", name: "shop.example.com", content, ttl: 1 });
    await env.connect();
    await storeProfile(env, { records: [{ ...NONE, name: "{domain}", proxied: false, priority: null, apexOnly: false }], replaceDmarc: true });
    await env.act("assign", { domains: ["shop.example.com"], mailProfileId: "dmarc" });
    const { review } = await env.act("set-automatic", { automatic: true });
    expect(review).toMatchObject({ blocked: true, sites: [{ problems: [expect.stringContaining("delegated to other nameservers")] }] });
    await env.act("check");
    expect(ns()).toEqual(["ns1.other.example", "ns2.other.example"]);
    expect(env.cf.writes()).toEqual([]);
  });

  test("a DMARC row at a name nobody reads it at is refused, unless its profile already had it", async () => {
    const env = setup();
    await env.connect();
    const misplaced = { ...NONE, name: "{domain}", proxied: false, priority: null, apexOnly: false };
    await expect(save(env, { records: [misplaced] })).rejects.toThrow("Record 1 is DMARC at {domain}, where no mail server looks for it; name it _dmarc.{domain}");
    await save(env, { records: [{ ...misplaced, name: "{domain}._report._dmarc.{zone}", content: "v=DMARC1" }] });
    await storeProfile(env, { records: [misplaced] });
    expect((await save(env, { name: "Renamed" })).profiles.find((profile) => profile.id === "dmarc")).toMatchObject({ name: "Renamed", records: [misplaced] });
  });

  const row = (over: object) => ({ ...NONE, proxied: false, priority: null, apexOnly: false, ...over });

  test.each([true, false])("two DMARC rows for one name are refused, and leave a saved profile's site managed otherwise (replacing: %p)", async (replaceDmarc) => {
    const env = setup();
    env.cf.record("example.com", { type: "TXT", name: "_dmarc.example.com", content: STRICT, ttl: 1 });
    await env.connect();
    const records = [row({}), row({ name: "_dmarc.{zone}", content: "v=DMARC1; p=quarantine" })];
    await expect(save(env, { records, replaceDmarc })).rejects.toThrow("only one DMARC row may write to a name");
    await storeProfile(env, { records, replaceDmarc });
    await env.act("assign", { domains: ["example.com", "shop.example.com"], httpProfileId: "web", mailProfileId: "dmarc" });
    await env.automatic();
    env.cf.recordsOf("example.com").find((record) => record.type === "A" && record.name === "example.com")!.content = "198.51.100.4";
    const plan = planOf(await env.act("check"));
    expect(plan).toMatchObject({ problems: [], changes: [], certificateNames: ["example.com", "www.example.com"] });
    expect(env.records()).toContain("A example.com 203.0.113.10 proxied");
    expect(dmarcOf(env)).toEqual([`TXT ${STRICT}`]);
    expect((await save(env, { name: "Renamed" })).review?.blocked ?? false).toBe(false);
  });

  test("a saved DMARC row at another name keeps what is published there, as an external report record does", async () => {
    const env = setup();
    const at = (name: string) => dmarcOf(env, name);
    const report = "example.com._report._dmarc.example.com";
    for (const content of ["v=DMARC1; p=reject", "v=DMARC1; p=quarantine"]) env.cf.record("example.com", { type: "TXT", name: "example.com", content, ttl: 1 });
    env.cf.record("example.com", { type: "TXT", name: report, content: "v=DMARC1; rua=mailto:a@example.com", ttl: 1 });
    await env.connect();
    for (const replaceDmarc of [false, true]) {
      await storeProfile(env, { records: [row({ name: "{domain}" }), row({ name: "{domain}._report._dmarc.{zone}", content: "v=DMARC1" }), row({})], replaceDmarc });
      await env.act("assign", { domains: ["example.com"], mailProfileId: "dmarc" });
      await env.automatic();
      expect(planOf(await env.act("check"))).toMatchObject({ problems: [], changes: [] });
      expect(at("example.com")).toEqual(["TXT v=DMARC1; p=quarantine", "TXT v=DMARC1; p=reject"]);
      expect(at(report)).toEqual(["TXT v=DMARC1; rua=mailto:a@example.com"]);
      expect(at("_dmarc.example.com")).toEqual(["TXT v=DMARC1; p=none"]);
      await env.act("set-automatic", { automatic: false });
    }
  });

  test("records that were not in the way of one that fails are not put back", async () => {
    const env = setup();
    for (const [content, priority] of [["mx1.old.example", 10], ["mx2.old.example", 20]]) env.cf.record("example.com", { type: "MX", name: "example.com", content, priority, ttl: 1 });
    await env.connect();
    await env.act("assign", { domains: ["example.com"], mailProfileId: "google" });
    // The first record created in each run is refused, and any after it is not.
    let refusals = 1;
    env.unanswered = (method, address) => method === "POST" && address.includes("/dns_records") && refusals-- > 0;
    await env.automatic();
    expect(env.records()).toEqual(["MX example.com smtp.google.com"]);
    refusals = 1;
    await env.act("check");
    expect(env.records()).toEqual(["MX example.com smtp.google.com"]);
  });

  test("an answer lost on the way does not say a record is gone when it is there", async () => {
    const lost = async (on: (method: string, path: string) => boolean) => {
      const env = setup();
      env.cf.record("example.com", { type: "CNAME", name: "_dmarc.example.com", content: "dmarc-host.example", ttl: 1 });
      await env.connect();
      await env.act("assign", { domains: ["example.com"], mailProfileId: "dmarc" });
      await env.automatic();
      const { review } = await save(env, { replaceDmarc: true });
      env.cf.loseReplyOn = on;
      const reply = await env.act("confirm", { token: review!.token });
      return [dmarcOf(env), planOf(reply).problems.join()];
    };
    expect(await lost((method, path) => method === "POST" && path.endsWith("/dns_records")))
      .toEqual([["TXT v=DMARC1; p=none"], expect.stringMatching(/The new record at _dmarc\.example\.com is there all the same$/)]);
  });

  test("a delete that fails leaves the record as it is, never twice", async () => {
    for (const refuse of [false, true]) {
      const env = setup();
      env.cf.record("example.com", { type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=reject", ttl: 1 });
      await env.connect();
      await env.act("assign", { domains: ["example.com"], mailProfileId: "dmarc" });
      await env.automatic();
      const { review } = await save(env, { records: [{ type: "CNAME", name: "_dmarc.{domain}", content: "dmarc-host.example", ttl: 1 }], replaceDmarc: true });
      const remove = (method: string, path: string) => method === "DELETE" && path.includes("/dns_records/");
      env.cf[refuse ? "failOn" : "loseReplyOn"] = remove;
      const reply = await env.act("confirm", { token: review!.token });
      expect(planOf(reply).problems).toHaveLength(1);
      expect(dmarcOf(env)).toEqual(refuse ? ["TXT v=DMARC1; p=reject"] : []);
      if (refuse) continue;
      await env.act("check");
      expect(dmarcOf(env)).toEqual(["CNAME dmarc-host.example"]);
    }
  });

  test("nameservers beside a record that matches wait until the review, however many checks run", async () => {
    const env = setup();
    env.sites.push(site(3, "late.example"));
    await env.connect();
    await save(env, { records: [NONE], replaceDmarc: true });
    await env.act("assign", { domains: ["late.example"], mailProfileId: "dmarc" });
    env.unanswered = (method, address) => method === "POST" && address.endsWith("/zones");
    await env.automatic();
    env.unanswered = undefined;
    env.cf.zone("late.example", env.agency);
    const tracked = join(env.dir, "state", "managed.json");
    env.cf.record("late.example", { type: "TXT", name: "_dmarc.late.example", content: "v=DMARC1; p=none", ttl: 1 });
    for (const content of ["ns1.dmarc-host.example", "ns2.dmarc-host.example"]) env.cf.record("late.example", { type: "NS", name: "_dmarc.late.example", content, ttl: 1 });
    for (let n = 0; n < 3; n++) {
      expect(planOf(await env.act("check"), "late.example").changes).toMatchObject([{ action: "delete", waits: true }, { action: "delete", waits: true }]);
      expect(env.cf.recordsOf("late.example")).toHaveLength(3);
      expect(readFileSync(tracked, "utf8")).not.toContain("_dmarc.late.example");
    }
    const { review } = await env.act("assign", { domains: ["late.example"], mailProfileId: "dmarc" });
    await env.act("confirm", { token: review!.token });
    expect(env.cf.recordsOf("late.example").map((record) => record.type)).toEqual(["TXT"]);
    expect(readFileSync(tracked, "utf8")).toContain("_dmarc.late.example");
  });

  test("the Mail profile's row stands for an HTTP profile's at the same name, which never replaces anything", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "TXT", name: "_dmarc.example.com", content: STRICT, ttl: 1 });
    await env.connect();
    const web = (await env.act("list")).profiles.find((candidate) => candidate.id === "web")!;
    await env.act("save-profile", { ...web, records: [...web.records, { ...NONE, name: "_dmarc.{zone}", content: "v=DMARC1; p=quarantine" }] });
    await save(env, { records: [NONE], replaceDmarc: true });
    await env.act("assign", { domains: ["shop.example.com"], httpProfileId: "web", mailProfileId: "dmarc" });
    await env.automatic();
    // The subdomain's HTTP row is at the zone's name, where only a Mail row may replace.
    expect(dmarcOf(env)).toEqual([`TXT ${STRICT}`]);
    expect(dmarcOf(env, "_dmarc.shop.example.com")).toEqual(["TXT v=DMARC1; p=none"]);
    const { review } = await env.act("assign", { domains: ["example.com"], httpProfileId: "web", mailProfileId: "dmarc" });
    await env.act("confirm", { token: review!.token });
    expect(dmarcOf(env)).toEqual(["TXT v=DMARC1; p=none"]);
  });

  test("a weaker level nobody was shown waits for a review, as does leaving a host", async () => {
    const env = setup();
    env.sites.push(site(3, "late.example"), site(4, "hosted.example"));
    await env.connect();
    await save(env, { records: [NONE], replaceDmarc: true });
    await env.act("assign", { domains: ["late.example", "hosted.example"], mailProfileId: "dmarc" });
    const { review } = await env.act("set-automatic", { automatic: true });
    expect(review!.sites.flatMap((plan) => plan.changes).some((change) => change.warning)).toBe(false);
    env.unanswered = (method, address) => method === "POST" && address.endsWith("/zones");
    await env.act("confirm", { token: review!.token });
    env.unanswered = undefined;
    env.cf.zone("late.example", env.agency);
    env.cf.zone("hosted.example", env.agency);
    env.cf.record("late.example", { type: "TXT", name: "_dmarc.late.example", content: STRICT, ttl: 1 });
    env.cf.record("hosted.example", { type: "CNAME", name: "_dmarc.hosted.example", content: "dmarc-host.example", ttl: 1 });
    const dmarcIn = (zone: string) => env.cf.recordsOf(zone).map((record) => `${record.type} ${String(record.content).replace(/^"|"$/g, "")}`);
    for (let n = 0; n < 2; n++) {
      const state = await env.act("check");
      expect(dmarcIn("late.example")).toEqual([`TXT ${STRICT}`]);
      expect(dmarcIn("hosted.example")).toEqual(["CNAME dmarc-host.example"]);
      expect(planOf(state, "late.example").changes).toMatchObject([{ action: "update", waits: true, warning: "Weaker DMARC: reject to none" }]);
      expect(planOf(state, "hosted.example").changes).toMatchObject([{ action: "delete", waits: true }, { action: "create", waits: true }]);
    }
    await env.act("provision", undefined, ["--domain", "late.example"]);
    expect(dmarcIn("late.example")).toEqual([`TXT ${STRICT}`]);

    // Giving it its roles again asks for the review.
    const again = await env.act("assign", { domains: ["late.example", "hosted.example"], mailProfileId: "dmarc" });
    expect(again.review).toMatchObject({ blocked: false, danger: true });
    await env.act("confirm", { token: again.review!.token });
    expect(dmarcIn("late.example")).toEqual(["TXT v=DMARC1; p=none"]);
    expect(dmarcIn("hosted.example")).toEqual(["TXT v=DMARC1; p=none"]);
    // From then on the record is DNS's own, so a later edit is put back, also after a write that failed.
    env.cf.recordsOf("late.example")[0]!.content = STRICT;
    env.unanswered = (method) => method === "PATCH";
    await env.act("check");
    env.unanswered = undefined;
    expect(dmarcIn("late.example")).toEqual([`TXT ${STRICT}`]);
    await env.act("check");
    expect(dmarcIn("late.example")).toEqual(["TXT v=DMARC1; p=none"]);
  });

  test("a subdomain that would leave its zone's stricter level waits too, and the page offers its review", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "TXT", name: "_dmarc.example.com", content: STRICT, ttl: 1 });
    await env.connect();
    await save(env, { records: [NONE] });
    await env.act("set-default", { mailProfileId: "dmarc" });
    await env.automatic();
    env.sites.push(site(12, "fresh.example.com", { createdAt: env.clock.now }));
    await env.act("sync-sites");
    const state = await env.act("check");
    expect(dmarcOf(env, "_dmarc.fresh.example.com")).toEqual([]);
    expect(planOf(state, "fresh.example.com").changes).toMatchObject([{ action: "create", waits: true, warning: "Weaker DMARC than example.com sets for its subdomains: reject to none" }]);
    expect(dashboardContent(state).split('data-domain="fresh.example.com"')[1]!.split("</tr>")[0]).toContain("data-waits");
    const { review } = await env.act("assign", { domains: ["fresh.example.com"], mailProfileId: "dmarc" });
    await env.act("confirm", { token: review!.token });
    expect(dmarcOf(env, "_dmarc.fresh.example.com")).toEqual(["TXT v=DMARC1; p=none"]);
  });

  test("a hosted record goes back when what replaces it cannot be written", async () => {
    const env = setup();
    env.cf.record("example.com", { type: "CNAME", name: "_dmarc.example.com", content: "dmarc-host.example", ttl: 1 });
    await env.connect();
    await env.act("assign", { domains: ["example.com"], mailProfileId: "dmarc" });
    await env.automatic();
    const refuse = (times: number) => { env.unanswered = (method, address) => method === "POST" && address.includes("/dns_records") && times-- > 0; };
    const replace = async () => {
      const { review } = await save(env, { replaceDmarc: true });
      return env.act("confirm", { token: review!.token });
    };
    refuse(1);
    const reply = await replace();
    expect(dmarcOf(env)).toEqual(["CNAME dmarc-host.example"]);
    expect(planOf(reply).problems).toEqual([expect.stringContaining("The CNAME _dmarc.example.com it was to replace is back in place")]);

    await save(env, { replaceDmarc: false }).then(({ review }) => env.act("confirm", { token: review!.token }));
    refuse(2);
    const lost = await replace();
    expect(dmarcOf(env)).toEqual([]);
    expect(planOf(lost).problems).toEqual([expect.stringMatching(/The CNAME _dmarc\.example\.com \(dmarc-host\.example.*\) it was to replace is gone, and could not be put back: /)]);
  });

  test("a new site with DMARC of its own waits for a review", async () => {
    const env = setup();
    await env.connect();
    await save(env, { records: [{ type: "TXT", name: "_dmarc.{domain}", content: "v=DMARC1; p=none", ttl: 1 }], replaceDmarc: true });
    await env.act("set-default", { mailProfileId: "dmarc" });
    await env.automatic();
    env.cf.record("example.com", { type: "TXT", name: "_dmarc.fresh.example.com", content: STRICT, ttl: 1 });
    env.sites.push(site(11, "fresh.example.com", { createdAt: env.clock.now }));
    await env.act("sync-sites");
    await env.act("check");
    expect(dmarcOf(env, "_dmarc.fresh.example.com")).toEqual([`TXT ${STRICT}`]);
    expect((await env.act("list")).sites.find((candidate) => candidate.domain === "fresh.example.com")!.plan)
      .toMatchObject({ held: true, changes: [{ waits: true, warning: "Weaker DMARC: reject to none" }] });
  });
});
