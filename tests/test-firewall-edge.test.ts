import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_EDGE_DEFAULTS, edgeDefaultsDigest, EMPTY_EDGE_DEFAULTS, parseEdgeDefaults, planZoneEdge, type EdgeDefaults,
} from "../lib/cloudflare/edge";
import {
  checkCloudflareConnections, cloudflareConnectionViews, readCloudflareStatus, removeCloudflareConnection, saveCloudflareConnection,
  type CloudflareStorePaths,
} from "../lib/cloudflare/store";
import { connections, findZone } from "../addons/firewall/panel-cloudflare";
import {
  MAX_ZONES_PER_CHECK, checkCloudflareEdge, chooseCloudflareEdgeZone, confirmCloudflareEdge, defaultEdgeConfig, edgeActionNeeded, edgePageView,
  edgeSetupCheck, readEdgeConfig, reconcileCloudflareEdge, reviewCloudflareEdgeZones, saveCloudflareEdge, serverDomains,
  type EdgeOptions, type EdgeZoneStatus, type ServerDomains,
} from "../addons/firewall/edge";
import { cloudflareEdgeMigrationPending, migrateCloudflareEdgeFromDns } from "../addons/firewall/migration";
import { esc } from "../lib/app-http";
import { CLIENT_JS, dashboardView } from "../addons/firewall/app/views";
import { FakeCloudflare, hexId, policy } from "./fixtures/dns-api";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const uid = process.getuid!();
const TOKEN = "cf-edge-token-0123456789abcdef";
const TOKEN_2 = "cf-edge-token-fedcba9876543210";
const ALL_ZONES = { "com.cloudflare.api.account.zone.*": "*" };

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "clp-fw-edge-"));
  dirs.push(dir);
  const cf = new FakeCloudflare();
  const agency = cf.account("Agency");
  cf.token(TOKEN, {
    owner: "user",
    accounts: [agency],
    policies: [policy([
      "Zone Read", "Zone Settings Write", "Config Settings Write", "Zone WAF Write", "API Tokens Read",
    ], ALL_ZONES)],
  });
  const cfPaths: CloudflareStorePaths = {
    stateDir: join(dir, "cloudflare"),
    lockFile: join(dir, "cloudflare.lock"),
    rootUid: uid,
  };
  let now = Date.parse("2026-11-27T12:00:00Z");
  const options: EdgeOptions = {
    paths: {
      stateDir: join(dir, "firewall"),
      lockFile: join(dir, "firewall-edge.lock"),
      cloudflareDir: cfPaths.stateDir,
      cloudflareLockFile: cfPaths.lockFile,
      rootUid: uid,
    },
    fetch: cf.fetch,
    now: () => now,
    // Every zone holds a site unless a test says otherwise.
    domains: () => ({ sites: cf.zones.map((zone) => zone.name), others: [] }),
  };
  const connect = (token = TOKEN, label = "Agency") =>
    saveCloudflareConnection({ token, label }, { paths: cfPaths, fetch: cf.fetch });
  return {
    dir,
    cf,
    agency,
    cfPaths,
    options,
    connect,
    advance: (ms: number) => { now += ms; },
  };
}

describe("Cloudflare edge planner (lib/cloudflare/edge.ts)", () => {
  test("parses, normalizes, and validates edge defaults", () => {
    expect(parseEdgeDefaults({
      ssl: "strict",
      alwaysHttps: true,
      acmeFullSsl: true,
      webmailFullSsl: false,
      skipFirewallIps: ["203.0.113.7", "2001:DB8:0:0::1", "2001:db8::1", "203.0.113.7", "::ffff:203.0.113.7"],
    })).toEqual({
      ssl: "strict",
      alwaysHttps: true,
      acmeFullSsl: true,
      webmailFullSsl: false,
      skipFirewallIps: ["2001:db8::1", "203.0.113.7"],
    });
    expect(() => parseEdgeDefaults({ ssl: "invalid" })).toThrow("SSL/TLS mode");
    expect(() => parseEdgeDefaults({ skipFirewallIps: ["not-an-ip"] })).toThrow("not an IP address");
    const tooMany = Array.from({ length: 21 }, (_, i) => `198.51.100.${i + 1}`);
    expect(() => parseEdgeDefaults({ skipFirewallIps: tooMany })).toThrow("at most 20");
  });

  test("marks SSL upgrades, enabling Always HTTPS, and missing rules as safe; adopts legacy clp_dns_* and equivalent rules", () => {
    const safe = planZoneEdge(DEFAULT_EDGE_DEFAULTS, {
      settings: { ssl: "full", always_use_https: "off" },
      rulesets: { http_config_settings: null },
    });
    expect(safe.conflicts).toEqual([]);
    expect(safe.changes.map((c) => `${c.action} ${c.target}`)).toEqual(["update ssl", "update always_use_https", "create acme"]);
    expect(safe.changes.some((c) => c.destructive || c.conflict)).toBe(false);

    // Legacy clp_dns_acme and equivalent third-party webmail rule produce zero writes.
    const adopted = planZoneEdge({ ...DEFAULT_EDGE_DEFAULTS, webmailFullSsl: true, skipFirewallIps: ["203.0.113.7"] }, {
      settings: { ssl: "strict", always_use_https: "on" },
      rulesets: {
        http_config_settings: {
          id: hexId(),
          rules: [
            {
              id: hexId(), ref: "clp_dns_acme", action: "set_config", enabled: true,
              expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
              description: "Legacy DNS ACME", action_parameters: { ssl: "full" },
            },
            {
              id: hexId(), ref: "tf_webmail", action: "set_config", enabled: true,
              expression: 'starts_with(http.host, "webmail.")',
              description: "Terraform webmail", action_parameters: { ssl: "full" },
            },
          ],
        },
        http_request_firewall_custom: {
          id: hexId(),
          rules: [{
            id: hexId(), ref: "clp_dns_skip", action: "skip", enabled: true,
            expression: "ip.src in {203.0.113.7}",
            description: "Legacy skip",
            action_parameters: { phases: ["http_request_firewall_managed", "http_request_sbfm"] },
          }],
        },
      },
    });
    expect(adopted.changes).toEqual([]);
    expect(adopted.conflicts).toEqual([]);
    expect(adopted.managedRules).toEqual(["acme", "skip"]);
  });

  test("flags SSL downgrades, disabling Always HTTPS, removing skip IPs, deleting managed rules, and rule conflicts", () => {
    const destructive = planZoneEdge(
      { ssl: "full", alwaysHttps: false, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: ["203.0.113.7"] },
      {
        settings: { ssl: "strict", always_use_https: "on" },
        rulesets: {
          http_config_settings: {
            id: hexId(),
            rules: [{
              id: hexId(), ref: "clp_fw_acme", action: "set_config", enabled: true,
              expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
              description: "Managed ACME", action_parameters: { ssl: "full" },
            }],
          },
          http_request_firewall_custom: {
            id: hexId(),
            rules: [{
              id: hexId(), ref: "clp_fw_skip", action: "skip", enabled: true,
              expression: "ip.src in {198.51.100.4 203.0.113.7}",
              description: "Managed skip",
              action_parameters: { phases: ["http_request_sbfm", "http_request_firewall_managed"] },
            }],
          },
        },
      },
    );
    expect(destructive.changes.map((c) => [c.target, c.action, Boolean(c.destructive)])).toEqual([
      ["ssl", "update", true],
      ["always_use_https", "update", true],
      ["acme", "delete", true],
      ["skip", "update", true],
    ]);

    // Single exact-expression foreign rule is a confirmable conflict; compound foreign rule is a blocking conflict.
    const conflictSingle = planZoneEdge(DEFAULT_EDGE_DEFAULTS, {
      settings: { ssl: "strict", always_use_https: "on" },
      rulesets: {
        http_config_settings: {
          id: hexId(),
          rules: [{
            id: hexId(), ref: "custom_acme", action: "set_config", enabled: false,
            expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
            description: "Disabled ACME", action_parameters: { ssl: "flexible" },
          }],
        },
      },
    });
    expect(conflictSingle.conflicts).toEqual([]);
    expect(conflictSingle.changes).toEqual([expect.objectContaining({ target: "acme", action: "update", conflict: true })]);

    const conflictCompound = planZoneEdge(DEFAULT_EDGE_DEFAULTS, {
      settings: { ssl: "strict", always_use_https: "on" },
      rulesets: {
        http_config_settings: {
          id: hexId(),
          rules: [{
            id: hexId(), ref: "custom_mix", action: "set_config", enabled: true,
            expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/") and http.host eq "a.example.com"',
            description: "Custom host ACME", action_parameters: { ssl: "flexible" },
          }],
        },
      },
    });
    expect(conflictCompound.changes).toEqual([]);
    expect(conflictCompound.conflicts[0]).toContain("Custom host ACME");
  });

  test("detects competing foreign rules beside a matching managed or equivalent rule while keeping zero-write adoption alone", () => {
    // Managed clp_fw_acme (Full SSL) plus a competing foreign ACME rule (Flexible SSL).
    const managedWithCompetitor = planZoneEdge(DEFAULT_EDGE_DEFAULTS, {
      settings: { ssl: "strict", always_use_https: "on" },
      rulesets: {
        http_config_settings: {
          id: hexId(),
          rules: [
            {
              id: hexId(), ref: "clp_fw_acme", action: "set_config", enabled: true,
              expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
              description: "Managed ACME", action_parameters: { ssl: "full" },
            },
            {
              id: hexId(), ref: "foreign_flex", action: "set_config", enabled: true,
              expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
              description: "Foreign ACME Flexible", action_parameters: { ssl: "flexible" },
            },
          ],
        },
      },
    });
    expect(managedWithCompetitor.changes).toEqual([]);
    expect(managedWithCompetitor.conflicts).toHaveLength(1);
    expect(managedWithCompetitor.conflicts[0]).toContain("Foreign ACME Flexible");

    // Equivalent foreign ACME rule (Full SSL) plus a competing foreign ACME rule (Flexible SSL).
    const equivalentWithCompetitor = planZoneEdge(DEFAULT_EDGE_DEFAULTS, {
      settings: { ssl: "strict", always_use_https: "on" },
      rulesets: {
        http_config_settings: {
          id: hexId(),
          rules: [
            {
              id: hexId(), ref: "tf_acme", action: "set_config", enabled: true,
              expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
              description: "Terraform ACME", action_parameters: { ssl: "full" },
            },
            {
              id: hexId(), ref: "foreign_flex", action: "set_config", enabled: true,
              expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
              description: "Dashboard ACME Flexible", action_parameters: { ssl: "flexible" },
            },
          ],
        },
      },
    });
    expect(equivalentWithCompetitor.changes).toEqual([]);
    expect(equivalentWithCompetitor.conflicts).toHaveLength(1);
    expect(equivalentWithCompetitor.conflicts[0]).toContain("Dashboard ACME Flexible");

    // Equivalent foreign rule with no competitors still adopts cleanly with zero writes and zero conflicts.
    const equivalentAlone = planZoneEdge(DEFAULT_EDGE_DEFAULTS, {
      settings: { ssl: "strict", always_use_https: "on" },
      rulesets: {
        http_config_settings: {
          id: hexId(),
          rules: [{
            id: hexId(), ref: "tf_acme", action: "set_config", enabled: true,
            expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
            description: "Terraform ACME", action_parameters: { ssl: "full" },
          }],
        },
      },
    });
    expect(equivalentAlone.changes).toEqual([]);
    expect(equivalentAlone.conflicts).toEqual([]);
  });

  test("treats a later hostname-only rule that sets another SSL mode as competing with the ACME rule", () => {
    const acme = (ref: string) => ({
      id: hexId(), ref, action: "set_config", enabled: true,
      expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
      description: "ACME", action_parameters: { ssl: "full" },
    });
    const host = (ssl: string) => ({
      id: hexId(), ref: "blog_ssl", action: "set_config", enabled: true,
      expression: 'http.host eq "blog.example.com"', description: "Blog SSL", action_parameters: { ssl },
    });
    const plan = (rules: Record<string, unknown>[]) => planZoneEdge(DEFAULT_EDGE_DEFAULTS, {
      settings: { ssl: "strict", always_use_https: "on" },
      rulesets: { http_config_settings: { id: hexId(), rules: rules as never } },
    });
    for (const ref of ["clp_fw_acme", "tf_acme"]) {
      const after = plan([acme(ref), host("strict")]);
      expect(after.changes).toEqual([]);
      expect(after.conflicts).toHaveLength(1);
      expect(after.conflicts[0]).toContain("Blog SSL");
      expect(plan([host("strict"), acme(ref)]).conflicts).toEqual([]);
      expect(plan([acme(ref), host("full")]).conflicts).toEqual([]);
    }
    const flexible = { ...acme("dash_acme"), description: "Dashboard ACME", action_parameters: { ssl: "flexible" } };
    const blocked = plan([flexible, host("flexible")]);
    expect(blocked.changes).toEqual([]);
    expect(blocked.conflicts).toHaveLength(1);
    expect(blocked.conflicts[0]).toContain("Blog SSL");
    expect(plan([flexible]).changes).toEqual([expect.objectContaining({ target: "acme", action: "update", conflict: true })]);
  });
});

describe("Firewall approve-once Cloudflare edge defaults", () => {
  test("a check reads no more zones than Cloudflare's limit allows, new and longest unread ones first", async () => {
    const env = makeEnv();
    const zones = Array.from({ length: MAX_ZONES_PER_CHECK + 10 }, (_, i) => env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency));
    await env.connect();
    const approve = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" } }, env.options);
    await confirmCloudflareEdge(approve.review!.token, env.options);
    /** The zones whose settings a check read. */
    const readBy = async (check: () => Promise<unknown>) => {
      env.advance(15 * 60_000);
      const from = env.cf.calls.length;
      await check();
      return new Set(env.cf.calls.slice(from).flatMap(({ path }) => /\/zones\/([^/]+)\/settings\/ssl/.exec(path)?.[1] ?? []));
    };
    const first = await readBy(() => reconcileCloudflareEdge(env.options));
    expect(first.size).toBe(MAX_ZONES_PER_CHECK);
    const missed = zones.filter((zone) => !first.has(zone.id));
    env.cf.settings.set(`${missed[0]!.id}:ssl`, "strict");

    const added = env.cf.zone("new.example", env.agency);
    // A new site reads only the zone it brought, and once.
    expect(await readBy(() => reconcileCloudflareEdge(env.options, true))).toEqual(new Set([added.id]));
    expect((await readBy(() => reconcileCloudflareEdge(env.options, true))).size).toBe(0);

    const second = await readBy(() => reconcileCloudflareEdge(env.options));
    expect(second.size).toBe(MAX_ZONES_PER_CHECK);
    expect(missed.every((zone) => second.has(zone.id))).toBe(true);
    const view = edgePageView(env.options);
    expect(view.zones).toHaveLength(zones.length + 1);
    expect(view.zones.find((zone) => zone.zoneName === missed[0]!.name)!.status).toBe("needs_review");
    // What waits for a decision still does when it is not read again.
    env.advance(15 * 60_000);
    expect((await checkCloudflareEdge(env.options)).notice).toContain("11 of 161 zones left for the next check");
    expect(edgePageView(env.options).zones.filter((zone) => zone.status === "needs_review")).toHaveLength(1);
  });

  test("approving more zones than Cloudflare's limit allows at once reads some, and the checks after it do the rest", async () => {
    const env = makeEnv();
    const zones = Array.from({ length: 320 }, (_, i) => env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency));
    const [last, strict] = [zones.at(-1)!, zones.at(-2)!];
    await env.connect();
    // Cloudflare's own limit, refilled every five minutes.
    const window = () => { env.cf.limit = { after: 1200, retryAfter: "300" }; };
    const four = { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" as const, skipFirewallIps: ["203.0.113.7"] };
    window();
    const { review } = await saveCloudflareEdge({ approve: true, defaults: four }, env.options);
    expect(review!.zones).toHaveLength(75);
    expect(review!.text).toContain("allows 75 of your 320 zones in one review. The other 245 are read over about 30 minutes after you confirm");
    env.cf.settings.set(`${strict.id}:ssl`, "strict");
    // Zones added since do not change what was reviewed.
    env.cf.zone("aaa.example", env.agency);
    const { notice } = await confirmCloudflareEdge(review!.token, { ...env.options, env: { CLP_ADDONS_STEP_UP: "1" } });
    expect(notice).toContain("Applied changes to 75 zones");
    expect(notice).toContain("The other 246 zones are read over about 30 minutes.");
    expect(notice).not.toContain("errors");
    expect(edgePageView(env.options)).toMatchObject({ approved: true, unread: 246, waitUntil: 0 });

    for (let check = 0; check < 2; check++) {
      env.advance(15 * 60_000);
      window();
      await reconcileCloudflareEdge(env.options);
    }
    const view = edgePageView(env.options);
    expect(view.unread).toBe(0);
    expect(view.zones).toHaveLength(321);
    expect(env.cf.settings.get(`${last.id}:always_use_https`)).toBe("on");
    // What would lower a zone the review did not show still waits.
    expect(view.zones.filter((zone) => zone.status !== "synced").map((zone) => [zone.zoneName, zone.status])).toEqual([[strict.name, "needs_review"]]);
    expect(env.cf.settings.get(`${strict.id}:ssl`)).toBe("strict");
  });

  test("a review of zones in different states is confirmed once", async () => {
    const env = makeEnv();
    const [, second] = ["a.example", "b.example"].map((name) => env.cf.zone(name, env.agency));
    await env.connect();
    const full = { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" as const };
    const { review: approval } = await saveCloudflareEdge({ approve: true, defaults: full }, env.options);
    await confirmCloudflareEdge(approval!.token, env.options);
    env.cf.settings.set(`${second!.id}:ssl`, "strict");
    env.advance(15 * 60_000);
    await checkCloudflareEdge(env.options);
    expect(edgePageView(env.options).zones.map((zone) => zone.status)).toEqual(["synced", "needs_review"]);

    const { review } = await saveCloudflareEdge({ approve: true, defaults: { ...full, webmailFullSsl: true } }, env.options);
    expect(review!.zones.map((zone) => zone.zoneName)).toEqual(["b.example", "a.example"]);
    const reply = await confirmCloudflareEdge(review!.token, { ...env.options, env: { CLP_ADDONS_STEP_UP: "1" } });
    expect("review" in reply).toBe(false);
  });

  test("a review whose zones are all gone approves nothing", async () => {
    const env = makeEnv();
    for (let i = 0; i < 100; i++) env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency);
    await env.connect();
    const four = { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] };
    const { review } = await saveCloudflareEdge({ approve: true, defaults: four }, env.options);
    const read = new Set(review!.zones.map((zone) => zone.zoneName));
    env.cf.zones = env.cf.zones.filter((zone) => !read.has(zone.name));
    expect(env.cf.zones).toHaveLength(25);
    await expect(confirmCloudflareEdge(review!.token, env.options)).rejects.toThrow("review again");
    expect(edgePageView(env.options).approved).toBe(false);
  });

  test("zones that keep failing do not keep the others waiting when the limit cuts a check short", async () => {
    const env = makeEnv();
    const zones = Array.from({ length: 40 }, (_, i) => env.cf.zone(`site${String(i).padStart(2, "0")}.example`, env.agency));
    await env.connect();
    const broken = new Set(zones.slice(0, 30).map((zone) => zone.id));
    const failing: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => {
        const reply = await env.cf.fetch(address, init);
        const id = /\/zones\/([^/?]+)\//.exec(String(address))?.[1];
        return id && broken.has(id) ? new Response("{}", { status: 503, headers: reply.headers }) : reply;
      },
    };
    await checkCloudflareEdge(failing);
    const firstRead = edgePageView(env.options).zones.find((zone) => zone.zoneName === "site39.example")!.checkedAt;
    // Room for about ten zones in each check.
    for (let check = 0; check < 6; check++) {
      env.advance(15 * 60_000);
      env.cf.quota = { left: 330, of: 1200 };
      await checkCloudflareEdge(failing);
    }
    const healthy = edgePageView(env.options).zones.filter((zone) => zone.zoneName >= "site30.example");
    expect(healthy).toHaveLength(10);
    expect(healthy.filter((zone) => zone.checkedAt === firstRead)).toEqual([]);
  });

  test("new defaults do not leave a zone that was not read as in sync", async () => {
    const env = makeEnv();
    for (let i = 0; i < 100; i++) env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency);
    await env.connect();
    const first = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    await confirmCloudflareEdge(first.review!.token, env.options);
    env.advance(15 * 60_000);
    await reconcileCloudflareEdge(env.options);
    expect(edgePageView(env.options).zones.every((zone) => zone.status === "synced")).toBe(true);

    const { review } = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] } }, env.options);
    expect(review!.zones).toHaveLength(75);
    await confirmCloudflareEdge(review!.token, env.options);
    const states = () => edgePageView(env.options).zones.map((zone) => zone.status);
    expect(states().filter((state) => state === "synced")).toHaveLength(75);
    env.advance(15 * 60_000);
    await reconcileCloudflareEdge(env.options);
    expect(states().every((state) => state === "synced")).toBe(true);
  });

  test("a connection that returns between review and confirm does not change what is confirmed", async () => {
    const env = makeEnv();
    env.cf.zone("a.example", env.agency);
    await env.connect();
    const { review: approval } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    await confirmCloudflareEdge(approval!.token, env.options);
    const { review } = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, webmailFullSsl: true } }, env.options);
    for (let i = 0; i < 320; i++) env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency);
    env.cf.limit = { after: 1200, retryAfter: "300" };
    const reply = await confirmCloudflareEdge(review!.token, env.options);
    expect("notice" in reply && reply.notice).toContain("The other 320 zones are read over about 45 minutes.");
    expect(env.cf.limit.after).toBeGreaterThan(1100);
  });

  test("zone reads that hang stop a check in time and keep what was read", async () => {
    const env = makeEnv();
    for (let i = 0; i < 100; i++) env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency);
    await env.connect();
    const start = Date.now();
    let clock = start;
    setSystemTime(start);
    try {
      const slow: EdgeOptions = {
        ...env.options,
        fetch: (address, init) => {
          if (/\/zones\/[^/?]+\//.test(String(address))) setSystemTime(clock += 1000);
          return env.cf.fetch(address, init);
        },
      };
      expect((await checkCloudflareEdge(slow)).notice).toContain("of 100 zones left for the next check");
      expect(clock - start).toBeLessThan(110_000);
      const { zones, unread } = edgePageView(env.options);
      expect(zones.length).toBeGreaterThan(20);
      expect(zones.length + unread).toBe(100);
      await expect(saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, slow)).resolves.toHaveProperty("review");
    } finally { setSystemTime(); }
  });

  test("one zone can be reviewed and confirmed while the limit is nearly used up", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("a.example", env.agency);
    await env.connect();
    const full = { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" as const };
    const { review: approval } = await saveCloudflareEdge({ approve: true, defaults: full }, env.options);
    await confirmCloudflareEdge(approval!.token, env.options);
    env.cf.settings.set(`${zone.id}:ssl`, "strict");
    await checkCloudflareEdge(env.options);
    env.cf.quota = { left: 200, of: 1200 };
    const reviewed = await reviewCloudflareEdgeZones([edgePageView(env.options).zones[0]!.zoneKey], env.options);
    await confirmCloudflareEdge(reviewed.review!.token, { ...env.options, env: { CLP_ADDONS_STEP_UP: "1" } });
    expect(env.cf.settings.get(`${zone.id}:ssl`)).toBe("full");
  });

  test("the zones an operator picks are reviewed and confirmed together, and the others left alone", async () => {
    const env = makeEnv();
    const a = env.cf.zone("a.example", env.agency);
    const b = env.cf.zone("b.example", env.agency);
    const c = env.cf.zone("c.example", env.agency);
    const d = env.cf.zone("d.example", env.agency);
    await env.connect();
    const full = { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" as const, acmeFullSsl: true };
    const { review: approval } = await saveCloudflareEdge({ approve: true, defaults: full }, env.options);
    await confirmCloudflareEdge(approval!.token, env.options);
    const loosen = async () => {
      for (const zone of [a, b, c, d]) env.cf.settings.set(`${zone.id}:ssl`, "strict");
      await checkCloudflareEdge(env.options);
    };
    const states = () => edgePageView(env.options).zones.map((zone) => zone.status);
    const keys = (...names: string[]) => edgePageView(env.options).zones.filter((zone) => names.includes(zone.zoneName)).map((zone) => zone.zoneKey);

    await loosen();
    expect(states()).toEqual(["needs_review", "needs_review", "needs_review", "needs_review"]);
    const { review } = await reviewCloudflareEdgeZones([...keys("a.example", "c.example"), "cf-gone:gone"], env.options);
    expect(review).toMatchObject({ title: "Confirm changes for 2 zones", text: "Apply 2 changes to 2 zones.", danger: true, blocked: false });
    expect(review!.zones.map((zone) => zone.zoneName)).toEqual(["a.example", "c.example"]);
    expect((await confirmCloudflareEdge(review!.token, env.options)).notice).toBe("Applied 2 changes to 2 zones.");
    expect(states()).toEqual(["synced", "needs_review", "synced", "needs_review"]);
    expect(env.cf.settings.get(`${b.id}:ssl`)).toBe("strict");

    // A zone that came to match meanwhile takes no change, and all of them matching needs no review.
    env.cf.settings.set(`${b.id}:ssl`, "full");
    expect((await reviewCloudflareEdgeZones(keys("b.example", "d.example"), env.options)).review!.text).toBe("Apply 1 change to 1 zone.");
    env.cf.settings.set(`${d.id}:ssl`, "full");
    expect(await reviewCloudflareEdgeZones(keys("b.example", "d.example"), env.options)).toEqual({ notice: "2 zones are already in sync." });
    expect(states()).toEqual(["synced", "synced", "synced", "synced"]);

    // One with a conflict to resolve in Cloudflare is skipped, and says so.
    await loosen();
    const rules = env.cf.rulesets.get(`${d.id}:http_config_settings`)!;
    env.cf.rulesets.set(`${d.id}:http_config_settings`, { id: hexId(), rules: [1, 2].map((n) => ({
      id: hexId(), ref: `theirs_${n}`, action: "set_config", enabled: true, action_parameters: { ssl: "off" },
      expression: `starts_with(http.request.uri.path, "/.well-known/acme-challenge/") and http.host ne "${n}.d.example"`,
    })) } as never);
    const mixed = (await reviewCloudflareEdgeZones(keys("c.example", "d.example"), env.options)).review!;
    expect(mixed).toMatchObject({ text: "Apply 1 change to 1 zone.", blocked: false });
    expect(mixed.warnings.at(-1)).toContain("1 zone has a blocking conflict or read error and will be skipped");
    const configFile = join(env.dir, "firewall", "cloudflare-edge.json");
    writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), askFirst: ["c.example", "d.example"], askZones: ["c.example", "d.example"] }), { mode: 0o600 });
    expect((await confirmCloudflareEdge(mixed.token, env.options)).notice).toBe("Applied 1 change to 1 zone.");
    // It was not reviewed, so it still asks first.
    expect(readEdgeConfig(env.options)).toMatchObject({ askFirst: ["d.example"], askZones: ["d.example"] });
    expect(states()).toEqual(["needs_review", "needs_review", "synced", "conflict"]);
    env.cf.settings.set(`${c.id}:ssl`, "full");
    expect((await reviewCloudflareEdgeZones(keys("c.example", "d.example"), env.options)).review).toMatchObject({
      blocked: true, text: "d.example has a blocking conflict or read error that must be resolved in Cloudflare before Firewall can apply defaults. The others are already in sync.",
    });
    env.cf.rulesets.set(`${d.id}:http_config_settings`, rules);

    // A write that fails names its zone.
    await loosen();
    const asks = (askFirst: string[]) => writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), askFirst, askZones: askFirst }), { mode: 0o600 });
    asks(["a.example", "b.example"]);
    const failing = (await reviewCloudflareEdgeZones(keys("a.example", "b.example"), env.options)).review!;
    await expect(confirmCloudflareEdge(failing.token, {
      ...env.options,
      fetch: async (address, init) => init.method === "GET" ? env.cf.fetch(address, init)
        : Response.json({ success: false, errors: [{ code: 1, message: "Write refused" }] }, { status: 400 }),
    })).rejects.toThrow(/^Could not apply changes to a\.example: .*Write refused.*\(and 1 more\)\./);
    // Neither got its change, so both still ask first.
    expect(readEdgeConfig(env.options)).toMatchObject({ askFirst: ["a.example", "b.example"], askZones: ["a.example", "b.example"] });

    // Cloudflare asks to wait after the first zone: the other one needs confirming again.
    await loosen();
    const cut = (await reviewCloudflareEdgeZones(keys("a.example", "b.example"), env.options)).review!;
    let writes = 1;
    const { notice } = await confirmCloudflareEdge(cut.token, {
      ...env.options,
      fetch: (address, init) => {
        if (init.method !== "GET" && writes-- <= 0) env.cf.limit ??= { after: 0, retryAfter: "240" };
        return env.cf.fetch(address, init);
      },
    });
    expect(notice).toMatch(/^Applied 1 change to 1 zone\. Cloudflare asked this server to wait until .*; 1 zone needs confirming again/);
    expect(states()).toEqual(["synced", "needs_review", "needs_review", "needs_review"]);
    expect(readEdgeConfig(env.options)).toMatchObject({ askFirst: ["b.example"], askZones: ["b.example"] });
  });

  test("a review shown again for fewer zones confirms only those, even when the others are back", async () => {
    const env = makeEnv();
    const a = env.cf.zone("a.example", env.agency);
    const b = env.cf.zone("b.example", env.agency);
    await env.connect();
    const { review: approval } = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" } }, env.options);
    await confirmCloudflareEdge(approval!.token, env.options);
    for (const zone of [a, b]) env.cf.settings.set(`${zone.id}:ssl`, "strict");
    await checkCloudflareEdge(env.options);
    const { review } = await reviewCloudflareEdgeZones(edgePageView(env.options).zones.map((zone) => zone.zoneKey), env.options);
    const all = env.cf.zones;
    env.cf.zones = [a];
    const again = await confirmCloudflareEdge(review!.token, env.options);
    expect(again.review?.title).toBe("Confirm changes for a.example");
    env.cf.zones = all;
    expect((await confirmCloudflareEdge(again.review!.token, env.options)).notice).toBe("Applied 1 change to a.example.");
    expect(env.cf.settings.get(`${b.id}:ssl`)).toBe("strict");
  });

  test("picking too many zones reviews what the limit allows", async () => {
    const env = makeEnv();
    const names = Array.from({ length: 90 }, (_, index) => `z${String(index).padStart(2, "0")}.example`);
    const zones = names.map((name) => env.cf.zone(name, env.agency));
    await env.connect();
    const defaults = { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" as const, acmeFullSsl: true, skipFirewallIps: ["203.0.113.7"] };
    const { review: approval } = await saveCloudflareEdge({ approve: true, defaults }, env.options);
    await confirmCloudflareEdge(approval!.token, { ...env.options, env: { CLP_ADDONS_STEP_UP: "1" } });
    await checkCloudflareEdge(env.options);
    const all = zones.map((zone) => `${edgePageView(env.options).zones[0]!.connectionId}:${zone.id}`);
    for (const zone of zones) env.cf.settings.set(`${zone.id}:ssl`, "strict");
    const { review } = await reviewCloudflareEdgeZones(all, env.options);
    expect(review!.zones.length).toBeLessThan(90);
    expect(review!.text).toContain(`Cloudflare's limit allows ${review!.zones.length} of these 90 zones in one review; review the other ${90 - review!.zones.length} after this.`);
    for (const zone of zones) env.cf.settings.set(`${zone.id}:ssl`, "full");
    expect((await reviewCloudflareEdgeZones(all, env.options)).notice).toMatch(/^\d+ zones are already in sync\. Cloudflare's limit allows \d+ of these 90 zones in one review; review the other \d+ after this\.$/);
    await expect(reviewCloudflareEdgeZones([], env.options)).rejects.toThrow("zoneKeys must name the zones");
    await expect(reviewCloudflareEdgeZones(["cf-gone:gone"], env.options)).rejects.toThrow("no longer reachable");
  });

  test("a wait that starts at a write keeps what is left to confirm, without an error", async () => {
    const env = makeEnv();
    const zones = ["a.example", "b.example", "c.example"].map((name) => env.cf.zone(name, env.agency));
    await env.connect();
    const full = { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" as const };
    const { review: approval } = await saveCloudflareEdge({ approve: true, defaults: full }, env.options);
    await confirmCloudflareEdge(approval!.token, env.options);
    const stepUp = { CLP_ADDONS_STEP_UP: "1" };
    /** Lets `writes` changes through before Cloudflare asks to wait. */
    const stopAfter = (writes: number): EdgeOptions => ({
      ...env.options,
      env: stepUp,
      fetch: (address, init) => {
        if (init.method !== "GET" && writes-- <= 0) env.cf.limit ??= { after: 0, retryAfter: "240" };
        return env.cf.fetch(address, init);
      },
    });
    const statusFile = join(env.cfPaths.stateDir, "status.json");
    const resume = () => {
      env.cf.limit = null;
      writeFileSync(statusFile, JSON.stringify({ ...JSON.parse(readFileSync(statusFile, "utf8")), backoffUntil: 0 }));
      env.advance(15 * 60_000);
    };
    const states = () => edgePageView(env.options).zones.map((zone) => [zone.status, zone.error]);

    // One zone: nothing written, so the same review is confirmed after the wait.
    env.cf.settings.set(`${zones[0]!.id}:ssl`, "strict");
    await checkCloudflareEdge(env.options);
    const key = edgePageView(env.options).zones[0]!.zoneKey;
    const one = (await reviewCloudflareEdgeZones([key], env.options)).review!;
    const refused = await confirmCloudflareEdge(one.token, stopAfter(0)).catch((error) => error);
    expect(refused.message).toMatch(/asked this server to wait until \d\d:\d\d UTC\. Nothing was changed/);
    expect(refused.data).toBeUndefined();
    expect(states()[0]).toEqual(["needs_review", null]);
    resume();
    expect((await confirmCloudflareEdge(one.token, { ...env.options, env: stepUp })).notice).toBe("Applied 1 change to a.example.");
    // A review that is over says so, which closes it.
    expect((await confirmCloudflareEdge(one.token, env.options).catch((error) => error)).data).toEqual({ reviewEnded: true });

    // One zone, written in part.
    env.cf.settings.set(`${zones[0]!.id}:ssl`, "strict");
    env.cf.settings.set(`${zones[0]!.id}:always_use_https`, "off");
    await checkCloudflareEdge(env.options);
    const part = (await reviewCloudflareEdgeZones([key], env.options)).review!;
    expect((await confirmCloudflareEdge(part.token, stopAfter(1))).notice).toMatch(/^Applied 1 change to a\.example\. Cloudflare asked this server to wait until/);
    expect(states()[0]![1]).toBeNull();
    resume();

    // A check: the safe change is left for the next one.
    env.cf.settings.set(`${zones[0]!.id}:ssl`, "full");
    env.cf.settings.set(`${zones[0]!.id}:always_use_https`, "on");
    await checkCloudflareEdge(env.options);
    env.cf.settings.set(`${zones[1]!.id}:always_use_https`, "off");
    const checked = await checkCloudflareEdge(stopAfter(0));
    expect(checked).toMatchObject({ applied: 0, errors: 0 });
    expect(checked.notice).toContain("1 of 3 zones left for the next check");
    expect(states()).toEqual([["synced", null], ["pending", null], ["synced", null]]);
    resume();
    await checkCloudflareEdge(env.options);
    expect(states().every(([status]) => status === "synced")).toBe(true);

    // Every zone: the one that met the wait and those after it need confirming again.
    const flexible = { ...full, ssl: "flexible" as const };
    const { review } = await saveCloudflareEdge({ approve: true, defaults: flexible }, env.options);
    const { notice } = await confirmCloudflareEdge(review!.token, stopAfter(1));
    expect(notice).toContain("Applied changes to 1 zone;");
    expect(notice).toContain("2 zones need confirming again under Cloudflare zones");
    expect(notice).not.toContain("errors");
    expect(states()).toEqual([["synced", null], ["needs_review", null], ["needs_review", null]]);
  });

  test("a draft with other defaults leaves no zone as in sync", async () => {
    const env = makeEnv();
    env.cf.zone("a.example", env.agency);
    await env.connect();
    const { review } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    await confirmCloudflareEdge(review!.token, env.options);
    await saveCloudflareEdge({ pause: true }, env.options);
    await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    expect(edgePageView(env.options).zones[0]!.status).toBe("synced");
    await saveCloudflareEdge({ defaults: { ...DEFAULT_EDGE_DEFAULTS, webmailFullSsl: true } }, env.options);
    expect(edgePageView(env.options).zones[0]!.status).toBe("pending");
  });

  test("a connection near its limit keeps its zones waiting, not those of another", async () => {
    const env = makeEnv();
    const second = env.cf.account("Second");
    env.cf.token(TOKEN_2, {
      owner: "user", accounts: [second],
      policies: [policy(["Zone Read", "Zone Settings Write", "Config Settings Write", "Zone WAF Write", "API Tokens Read"], ALL_ZONES)],
    });
    // More than a check or a review takes, and before the others in every order.
    for (let i = 0; i < MAX_ZONES_PER_CHECK + 10; i++) env.cf.zone(`a${String(i).padStart(3, "0")}.example`, env.agency);
    for (let i = 0; i < 4; i++) env.cf.zone(`b${i}.example`, second);
    await env.connect();
    await env.connect(TOKEN_2, "Second");
    const read: string[] = [];
    const near: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => {
        const first = new Headers(init.headers).get("authorization") === `Bearer ${TOKEN}`;
        const zone = /\/zones\/([^/?]+)\//.exec(String(address))?.[1];
        if (zone) read.push(env.cf.zones.find(({ id }) => id === zone)!.name);
        const reply = await env.cf.fetch(address, init);
        reply.headers.set("Ratelimit", `"default";r=${first ? 100 : 1100};t=60`);
        reply.headers.set("Ratelimit-Policy", '"default";q=1200;w=300');
        return reply;
      },
    };
    expect((await checkCloudflareEdge(near)).notice).toContain("160 of 164 zones left for the next check");
    expect([...new Set(read)].sort()).toEqual(["b0.example", "b1.example", "b2.example", "b3.example"]);
    const { review } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, near);
    expect(review!.zones.map((zone) => zone.zoneName)).toEqual(["b0.example", "b1.example", "b2.example", "b3.example"]);
  });

  test("a rule left by a run cut short is found after its default is turned off", async () => {
    const env = makeEnv();
    for (let i = 0; i < 200; i++) env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency);
    await env.connect();
    const skip = { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] };
    const { review } = await saveCloudflareEdge({ approve: true, defaults: skip }, env.options);
    await confirmCloudflareEdge(review!.token, env.options);
    const config = join(env.dir, "firewall", "cloudflare-edge.json");
    const status = join(env.dir, "firewall", "cloudflare-edge-status.json");
    const before = [config, status].map((file) => readFileSync(file, "utf8"));
    env.advance(15 * 60_000);
    await reconcileCloudflareEdge(env.options);
    const late = env.cf.zones.at(-1)!;
    expect(env.cf.rulesets.get(`${late.id}:http_request_firewall_custom`)!.rules).toHaveLength(1);
    for (const draftFirst of [false, true]) {
      // The run wrote the rules but not what it had done.
      [config, status].forEach((file, index) => writeFileSync(file, before[index]!));
      if (draftFirst) {
        await saveCloudflareEdge({ pause: true }, env.options);
        await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
      }
      const { review: cleared } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
      expect(cleared!.zones.map((zone) => zone.zoneName)).not.toContain(late.name);
      await confirmCloudflareEdge(cleared!.token, { ...env.options, env: { CLP_ADDONS_STEP_UP: "1" } });
      env.advance(15 * 60_000);
      await reconcileCloudflareEdge(env.options);
      expect(edgePageView(env.options).zones.find((zone) => zone.zoneName === late.name)).toMatchObject({
        status: "needs_review", changes: [{ action: "delete" }],
      });
      // Removing it still waits for the operator.
      expect(env.cf.rulesets.get(`${late.id}:http_request_firewall_custom`)!.rules).toHaveLength(1);
    }
  });

  test("a rule is tracked before it is written, so no cut-short run loses it, also through a draft or a failed read", async () => {
    const env = makeEnv();
    env.cf.zone("a.example", env.agency);
    await env.connect();
    const skip = { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] };
    const { review } = await saveCloudflareEdge({ approve: true, defaults: skip }, env.options);
    await confirmCloudflareEdge(review!.token, env.options);
    const added = env.cf.zone("new.example", env.agency);
    const files = ["cloudflare-edge.json", "cloudflare-edge-status.json"].map((name) => join(env.dir, "firewall", name));
    const written = () => env.cf.rulesets.get(`${added.id}:http_request_firewall_custom`)?.rules.length ?? 0;
    // What is on disk when the rule reaches Cloudflare is all a run cut short leaves.
    let left: string[] = [];
    await reconcileCloudflareEdge({
      ...env.options,
      fetch: async (address, init) => {
        const reply = await env.cf.fetch(address, init);
        if (!left.length && written()) left = files.map((file) => readFileSync(file, "utf8"));
        return reply;
      },
    });
    const stepUp = { CLP_ADDONS_STEP_UP: "1" };
    const failing: EdgeOptions = {
      ...env.options,
      env: stepUp,
      fetch: (address, init) => String(address).includes(`/zones/${added.id}/`) ? Promise.resolve(new Response("{}", { status: 503 })) : env.cf.fetch(address, init),
    };
    const paths: (() => Promise<unknown>)[] = [
      // Turned off in a draft, then approved.
      async () => {
        await saveCloudflareEdge({ pause: true }, env.options);
        await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
        const draft = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, failing);
        await confirmCloudflareEdge(draft.review!.token, failing);
      },
      // Turned off while the zone cannot be read.
      async () => {
        const cleared = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, failing);
        await confirmCloudflareEdge(cleared.review!.token, failing);
      },
    ];
    // Also with nothing tracked for the zone, as a version that did not track first left it.
    const untracked = left.map((text) => {
      const { trackedManagedRules, ...rest } = JSON.parse(text);
      return JSON.stringify(trackedManagedRules ? { ...rest, trackedManagedRules: {} } : rest);
    });
    expect(untracked).not.toEqual(left);
    for (const [turnOff, saved] of paths.flatMap((path) => [[path, left], [path, untracked]] as const)) {
      files.forEach((file, index) => writeFileSync(file, saved[index]!));
      await turnOff();
      env.advance(15 * 60_000);
      await reconcileCloudflareEdge(env.options);
      expect(edgePageView(env.options).zones.find((zone) => zone.zoneName === "new.example")).toMatchObject({
        status: "needs_review", changes: [{ action: "delete" }],
      });
      expect(written()).toBe(1);
    }
  });

  test("a rule DNS wrote is found when a draft turns it off before the first approval", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("a.example", env.agency);
    await env.connect();
    env.cf.rulesets.set(`${zone.id}:http_request_firewall_custom`, {
      id: hexId(),
      rules: [{
        id: hexId(), ref: "clp_dns_skip", action: "skip", enabled: true, expression: "ip.src in {203.0.113.7}", description: "Skip",
        action_parameters: { phases: ["http_request_firewall_managed", "http_request_sbfm"] },
      }],
    } as never);
    mkdirSync(join(env.dir, "firewall"), { recursive: true, mode: 0o700 });
    writeFileSync(join(env.dir, "firewall", "cloudflare-edge.json"), JSON.stringify({
      ...readEdgeConfig(env.options), defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] }, migrationNote: "Moved from DNS",
    }), { mode: 0o600 });
    await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    const { review } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    expect(review!.zones[0]!.changes).toContainEqual(expect.objectContaining({ action: "delete", destructive: true }));
  });

  test("a rule turned off while a connection is down is found once it is back", async () => {
    const env = makeEnv();
    const second = env.cf.account("Second");
    env.cf.token(TOKEN_2, {
      owner: "user", accounts: [second],
      policies: [policy(["Zone Read", "Zone Settings Write", "Config Settings Write", "Zone WAF Write", "API Tokens Read"], ALL_ZONES)],
    });
    env.cf.zone("a.example", env.agency);
    await env.connect();
    await env.connect(TOKEN_2, "Second");
    const { review } = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] } }, env.options);
    await confirmCloudflareEdge(review!.token, env.options);
    const files = ["cloudflare-edge.json", "cloudflare-edge-status.json"].map((name) => join(env.dir, "firewall", name));
    const before = files.map((file) => readFileSync(file, "utf8"));
    env.cf.zone("late.example", second);
    await reconcileCloudflareEdge(env.options);
    files.forEach((file, index) => writeFileSync(file, before[index]!));
    const down: EdgeOptions = {
      ...env.options, env: { CLP_ADDONS_STEP_UP: "1" },
      fetch: (address, init) => new Headers(init.headers).get("authorization") === `Bearer ${TOKEN_2}`
        ? Promise.resolve(new Response("{}", { status: 503 })) : env.cf.fetch(address, init),
    };
    const { review: cleared } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, down);
    await confirmCloudflareEdge(cleared!.token, down);
    await reconcileCloudflareEdge(down);
    await reconcileCloudflareEdge(env.options);
    expect(edgePageView(env.options).zones.find((zone) => zone.zoneName === "late.example")!.changes).toContainEqual(expect.objectContaining({ action: "delete" }));
    expect(JSON.parse(readFileSync(files[1]!, "utf8")).cleanupKeys).toEqual([]);
  });

  test("an automatic check of one new zone leaves a nearly used limit alone and counts the zone as unread", async () => {
    const env = makeEnv();
    env.cf.zone("a.example", env.agency);
    await env.connect();
    const { review } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    await confirmCloudflareEdge(review!.token, env.options);
    const added = env.cf.zone("new.example", env.agency);
    env.cf.quota = { left: 200, of: 1200 };
    const from = env.cf.calls.length;
    const before = edgePageView(env.options);
    await reconcileCloudflareEdge(env.options, true);
    expect(env.cf.calls.slice(from).filter(({ path }) => path.includes(`/zones/${added.id}/`))).toEqual([]);
    expect(edgePageView(env.options)).toEqual({ ...before, unread: 1 });
  });

  test("a review kept through a wait can still be confirmed when its own time is over", async () => {
    const env = makeEnv();
    env.cf.zone("a.example", env.agency);
    await env.connect();
    const { review } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    env.advance(12 * 60_000);
    env.cf.limit = { after: 0, retryAfter: "300" };
    await expect(confirmCloudflareEdge(review!.token, env.options)).rejects.toThrow("try again after that");
    env.cf.limit = null;
    const status = join(env.cfPaths.stateDir, "status.json");
    writeFileSync(status, JSON.stringify({ ...JSON.parse(readFileSync(status, "utf8")), backoffUntil: 0 }));
    // Its own time passes during another wait.
    env.advance(20 * 60_000);
    writeFileSync(status, JSON.stringify({ ...JSON.parse(readFileSync(status, "utf8")), backoffUntil: Date.now() + 60_000 }));
    await expect(confirmCloudflareEdge(review!.token, env.options)).rejects.toThrow("try again after that");
    writeFileSync(status, JSON.stringify({ ...JSON.parse(readFileSync(status, "utf8")), backoffUntil: 0 }));
    env.advance(14 * 60_000);
    expect((await confirmCloudflareEdge(review!.token, env.options)).notice).toContain("approved");

    // One that ended long before a wait is over.
    const { review: old } = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, webmailFullSsl: true } }, env.options);
    env.advance(72 * 3_600_000);
    writeFileSync(status, JSON.stringify({ ...JSON.parse(readFileSync(status, "utf8")), backoffUntil: Date.now() + 60_000 }));
    await expect(confirmCloudflareEdge(old!.token, env.options)).rejects.toThrow("expired");
  });

  test("a review cut short by Cloudflare's wait says until when, and is confirmed after it", async () => {
    const env = makeEnv();
    for (let i = 0; i < 20; i++) env.cf.zone(`a${String(i).padStart(2, "0")}.example`, env.agency);
    await env.connect();
    env.cf.limit = { after: 40, retryAfter: "240" };
    const { review } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    expect(review!.zones.length).toBeGreaterThan(0);
    expect(review!.zones.length).toBeLessThan(20);
    expect(review!.zones.every((zone) => zone.error === null)).toBe(true);
    expect(review!.text).toMatch(/Cloudflare asked this server to wait until \d\d:\d\d UTC, so confirm after that\.$/);
    env.cf.limit = null;
    const status = join(env.cfPaths.stateDir, "status.json");
    writeFileSync(status, JSON.stringify({ ...JSON.parse(readFileSync(status, "utf8")), backoffUntil: 0 }));
    expect((await confirmCloudflareEdge(review!.token, env.options)).notice).toContain("approved");
  });

  test("zones skipped once their connection nears its limit during a check take no place of others", async () => {
    const env = makeEnv();
    const second = env.cf.account("Second");
    env.cf.token(TOKEN_2, {
      owner: "user", accounts: [second],
      policies: [policy(["Zone Read", "Zone Settings Write", "Config Settings Write", "Zone WAF Write", "API Tokens Read"], ALL_ZONES)],
    });
    for (let i = 0; i < MAX_ZONES_PER_CHECK + 10; i++) env.cf.zone(`a${String(i).padStart(3, "0")}.example`, env.agency);
    for (let i = 0; i < 4; i++) env.cf.zone(`b${i}.example`, second);
    await env.connect();
    await env.connect(TOKEN_2, "Second");
    let left = 340;
    await checkCloudflareEdge({
      ...env.options,
      fetch: async (address, init) => {
        const first = new Headers(init.headers).get("authorization") === `Bearer ${TOKEN}`;
        const reply = await env.cf.fetch(address, init);
        reply.headers.set("Ratelimit", `"default";r=${first ? --left : 1100};t=60`);
        reply.headers.set("Ratelimit-Policy", '"default";q=1200;w=300');
        return reply;
      },
    });
    const names = edgePageView(env.options).zones.map((zone) => zone.zoneName);
    expect(names.filter((name) => name.startsWith("a")).length).toBeGreaterThan(5);
    expect(names.filter((name) => name.startsWith("b"))).toHaveLength(4);
    expect(names.length).toBeLessThan(30);
  });

  test("the zones a turned-off rule may be left on are saved before the new defaults are", async () => {
    const env = makeEnv();
    for (let i = 0; i < 200; i++) env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency);
    await env.connect();
    const { review } = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] } }, env.options);
    await confirmCloudflareEdge(review!.token, env.options);
    const { review: cleared } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    const config = join(env.dir, "firewall", "cloudflare-edge.json");
    // The new defaults cannot be saved, so what is on disk is what came before them.
    await expect(confirmCloudflareEdge(cleared!.token, {
      ...env.options, env: { CLP_ADDONS_STEP_UP: "1" },
      fetch: (address, init) => {
        if (/\/zones\/[^/?]+\//.test(String(address)) && statSync(config).isFile()) { rmSync(config); mkdirSync(config); }
        return env.cf.fetch(address, init);
      },
    })).rejects.toThrow();
    const saved = JSON.parse(readFileSync(join(env.dir, "firewall", "cloudflare-edge-status.json"), "utf8"));
    expect(env.cf.zones.filter((zone) => saved.trackedManagedRules[zone.id]?.includes("skip"))).toHaveLength(200);
  });

  test("a review that uses up the limit says until when to wait before confirming", async () => {
    const env = makeEnv();
    for (let i = 0; i < 10; i++) env.cf.zone(`a${i}.example`, env.agency);
    await env.connect();
    env.cf.quota = { left: 325, of: 1200 };
    const { review } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    expect(review!.text).toMatch(/Cloudflare's API limit is nearly used up until \d\d:\d\d UTC, so confirm after that\.$/);
    await expect(confirmCloudflareEdge(review!.token, env.options)).rejects.toThrow("try again after that");
    // So does the review that replaces it when Cloudflare changed meanwhile.
    env.cf.settings.set(`${env.cf.zones[0]!.id}:ssl`, "strict");
    env.cf.quota = { left: 325, of: 1200 };
    const { review: updated } = await confirmCloudflareEdge(review!.token, env.options);
    expect(updated!.text).toContain("so confirm after that.");
    env.cf.quota = { left: 1100, of: 1200 };
    expect((await confirmCloudflareEdge(updated!.token, env.options)).notice).toContain("approved");
  });

  test("a wait or a nearly used limit leaves zones as they were, says until when, and reads few at once", async () => {
    const env = makeEnv();
    for (let i = 0; i < 40; i++) env.cf.zone(`site${String(i).padStart(2, "0")}.example`, env.agency);
    await env.connect();
    let running = 0;
    let most = 0;
    const slow: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => {
        most = Math.max(most, ++running);
        await Bun.sleep(1);
        try { return await env.cf.fetch(address, init); } finally { running--; }
      },
    };
    await checkCloudflareEdge(slow);
    // Five zones, each two settings and one ruleset.
    expect(most).toBe(15);
    const before = edgePageView(env.options);
    expect(before.zones).toHaveLength(40);

    // A quarter of the limit stays for DNS and other servers.
    env.advance(60_000);
    env.cf.quota = { left: 340, of: 1200 };
    expect((await checkCloudflareEdge(env.options)).notice).toContain("of 40 zones left for the next check");
    expect(env.cf.quota.left).toBeGreaterThan(280);
    expect(edgePageView(env.options).zones.map((zone) => zone.status)).toEqual(before.zones.map((zone) => zone.status));
    const near = edgePageView(env.options);
    expect((await checkCloudflareEdge(env.options)).notice).toMatch(/^Cloudflare's API limit is nearly used up until \d\d:\d\d UTC/);
    await expect(saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options)).rejects.toThrow("Nothing was changed; try again after that");
    expect(edgePageView(env.options)).toEqual(near);

    // A review confirmed while Cloudflare asks to wait can be confirmed after it.
    env.cf.quota = null;
    const { review } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    env.cf.limit = { after: 30, retryAfter: "240" };
    await expect(confirmCloudflareEdge(review!.token, env.options)).rejects.toThrow(/Cloudflare asked this server to wait until \d\d:\d\d UTC\. Nothing was changed/);
    const calls = env.cf.calls.length;
    expect((await checkCloudflareEdge(env.options)).notice).toContain("Checks resume after that");
    await expect(saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options)).rejects.toThrow("asked this server to wait");
    expect(env.cf.calls.length).toBe(calls);
    const waiting = edgePageView(env.options);
    expect(waiting.waitUntil).toBeGreaterThan(Date.now());
    expect(waiting.zones).toEqual(near.zones);

    env.cf.limit = null;
    const status = join(env.cfPaths.stateDir, "status.json");
    writeFileSync(status, JSON.stringify({ ...JSON.parse(readFileSync(status, "utf8")), backoffUntil: 0 }));
    // Writes Cloudflare stops wait for the next check without turning into errors.
    env.cf.limit = { after: 170, retryAfter: "240" };
    const { notice } = await confirmCloudflareEdge(review!.token, env.options);
    expect(notice).toMatch(/Cloudflare asked this server to wait until \d\d:\d\d UTC; \d+ zones are left for the next check/);
    env.cf.limit = null;
    writeFileSync(status, JSON.stringify({ ...JSON.parse(readFileSync(status, "utf8")), backoffUntil: 0 }));
    env.advance(15 * 60_000);
    await reconcileCloudflareEdge(env.options);
    expect(edgePageView(env.options).zones.every((zone) => zone.status === "synced")).toBe(true);
  });

  test("zones that wait or fail take their turn like others, and a refused permission stays while its zone is unread", async () => {
    const env = makeEnv();
    const zones = Array.from({ length: MAX_ZONES_PER_CHECK + 10 }, (_, i) => env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency));
    await env.connect();
    const answer = (status: number, matches: (path: string) => boolean): EdgeOptions => ({
      ...env.options,
      fetch: async (address, init) => matches(new URL(address).pathname)
        ? new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "No" }] }), { status })
        : env.cf.fetch(address, init),
    });
    const check = (options = env.options, newOnly = false) => {
      env.advance(15 * 60_000);
      return checkCloudflareEdge(options, "Scheduled check", newOnly);
    };
    const statusOf = (id: string) => edgePageView(env.options).zones.find((zone) => zone.zoneId === id);
    // Before the defaults are approved no zone is known, and all are still read in turn.
    await check();
    expect(edgePageView(env.options).zones).toHaveLength(MAX_ZONES_PER_CHECK);
    await check();
    expect(edgePageView(env.options).zones).toHaveLength(zones.length);

    const approve = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" } }, env.options);
    await confirmCloudflareEdge(approve.review!.token, env.options);
    for (const zone of zones) env.cf.settings.set(`${zone.id}:ssl`, "strict");
    await check();
    expect((await check()).held).toBe(zones.length);

    // One zone refuses a permission the others grant.
    const bad = zones[0]!;
    const refused = () => readCloudflareStatus(env.cfPaths).reports[0]!.refused ?? [];
    const refusing = answer(403, (path) => path.includes(bad.id) && path.includes("/rulesets/"));
    for (let i = 0; i < 2 && statusOf(bad.id)!.status !== "error"; i++) await check(refusing);
    expect(refused()).toHaveLength(1);
    expect((await check(refusing)).errors).toBe(1);
    expect(refused()).toHaveLength(1);
    await check();
    await check();
    expect(statusOf(bad.id)!.status).toBe("needs_review");
    expect(refused()).toEqual([]);

    // A zone that got no answer is read again by the next check.
    const oldest = [...edgePageView(env.options).zones].sort((a, b) => a.checkedAt! < b.checkedAt! ? -1 : 1)[0]!;
    await check(answer(503, (path) => path.includes(oldest.zoneId)));
    expect(statusOf(oldest.zoneId)!.error).not.toBeNull();
    await check();
    expect(statusOf(oldest.zoneId)!.error).toBeNull();

    // As many as fill a check never answer, and the others are still read.
    const silent = new Set([...edgePageView(env.options).zones].sort((a, b) => a.checkedAt! < b.checkedAt! ? -1 : 1).slice(0, MAX_ZONES_PER_CHECK).map((zone) => zone.zoneId));
    const others = zones.filter((zone) => !silent.has(zone.id));
    const down = answer(503, (path) => [...silent].some((id) => path.includes(id)));
    await check(down);
    for (const zone of others) env.cf.settings.set(`${zone.id}:ssl`, "full");
    await check(down);
    expect(others.map((zone) => statusOf(zone.id)!.status)).toEqual(others.map(() => "synced"));
  });

  test("a new site's check leaves the zones it does not read as they are, and says nothing about them", async () => {
    const env = makeEnv();
    env.cf.zone("calm.example", env.agency);
    const strict = env.cf.zone("strict.example", env.agency);
    await env.connect();
    const approve = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" } }, env.options);
    await confirmCloudflareEdge(approve.review!.token, env.options);
    env.cf.settings.set(`${strict.id}:ssl`, "strict");
    await checkCloudflareEdge(env.options);
    const before = edgePageView(env.options).zones;
    expect(before.map((zone) => zone.status)).toEqual(["synced", "needs_review"]);
    expect(await reconcileCloudflareEdge(env.options, true)).toBeNull();
    const down: EdgeOptions = { ...env.options, fetch: async () => new Response("{}", { status: 503 }) };
    expect(await reconcileCloudflareEdge(down, true)).toBeNull();
    expect(edgePageView(env.options).zones).toEqual(before);
  });

  test("while one of two connections is down, its zones and choices stay, also when the defaults change", async () => {
    const env = makeEnv();
    const other = env.cf.account("Branch Account");
    env.cf.token(TOKEN_2, {
      owner: "user", accounts: [other],
      policies: [policy(["Zone Read", "Zone Settings Write", "Config Settings Write", "Zone WAF Write", "API Tokens Read"], ALL_ZONES)],
    });
    const mine = env.cf.zone("mine.example", env.agency);
    const theirs = env.cf.zone("theirs.example", other);
    const picked = env.cf.zone("picked.example", other);
    for (const name of ["picked.example", "twice.example"]) env.cf.zone(name, env.agency);
    env.cf.zone("twice.example", other);
    await env.connect();
    const branch = await env.connect(TOKEN_2, "Branch");
    const base: EdgeDefaults = { ssl: "full", alwaysHttps: null, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] };
    await chooseCloudflareEdgeZone({ zone: "picked.example", connectionId: branch.id, zoneId: picked.id }, env.options);
    const approve = await saveCloudflareEdge({ approve: true, defaults: base }, env.options);
    await confirmCloudflareEdge(approve.review!.token, env.options);
    env.cf.settings.set(`${theirs.id}:ssl`, "strict");
    await checkCloudflareEdge(env.options);
    const view = () => edgePageView(env.options).zones;
    const before = view();
    expect(before.map((zone) => [zone.zoneName, zone.status])).toEqual([
      ["mine.example", "synced"], ["picked.example", "synced"], ["theirs.example", "needs_review"], ["twice.example", "conflict"],
    ]);

    const down: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => (new Headers(init?.headers).get("authorization") ?? "").includes(TOKEN_2)
        ? new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: "Upstream outage" }] }), { status: 503 })
        : env.cf.fetch(address, init),
    };
    expect(await reconcileCloudflareEdge(down, true)).toBeNull();
    expect(view()).toEqual(before);

    const stillWaiting = () => {
      expect(view().map((zone) => zone.zoneName)).toEqual(before.map((zone) => zone.zoneName));
      expect(view().find((zone) => zone.zoneName === "theirs.example")!.status).toBe("needs_review");
      expect(view().find((zone) => zone.zoneName === "twice.example")).toMatchObject({ status: "conflict", zoneChoices: before[3]!.zoneChoices });
    };
    await checkCloudflareEdge(down);
    stillWaiting();
    const change = await saveCloudflareEdge({ defaults: { ...base, alwaysHttps: true } }, down);
    await confirmCloudflareEdge(change.review!.token, down);
    expect(env.cf.settings.get(`${mine.id}:always_use_https`)).toBe("on");
    stillWaiting();
  });

  test("a refusal a review found outlasts checks that did not read its zone, and an unanswered write is tried first", async () => {
    const env = makeEnv();
    const zones = Array.from({ length: MAX_ZONES_PER_CHECK + 10 }, (_, i) => env.cf.zone(`site${String(i).padStart(3, "0")}.example`, env.agency));
    await env.connect();
    const approve = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" } }, env.options);
    await confirmCloudflareEdge(approve.review!.token, env.options);
    const answer = (status: number, matches: (path: string, method: string) => boolean): EdgeOptions => ({
      ...env.options,
      fetch: async (address, init) => matches(new URL(address).pathname, init?.method ?? "GET")
        ? new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "No" }] }), { status })
        : env.cf.fetch(address, init),
    });
    const check = (options = env.options) => { env.advance(15 * 60_000); return checkCloudflareEdge(options); };
    const viewOf = (id: string) => edgePageView(env.options).zones.find((zone) => zone.zoneId === id)!;
    const refused = () => readCloudflareStatus(env.cfPaths).reports[0]!.refused ?? [];

    const last = zones.at(-1)!;
    env.cf.settings.set(`${last.id}:ssl`, "strict");
    await check();
    await check();
    expect(viewOf(last.id).status).toBe("needs_review");
    env.advance(60_000);
    await reviewCloudflareEdgeZones([viewOf(last.id).zoneKey], answer(403, (path) => path.includes(last.id) && path.includes("/rulesets/")));
    expect(refused()).toHaveLength(1);
    await check();
    expect(refused()).toHaveLength(1);
    await check();
    await check();
    expect(refused()).toEqual([]);

    const oldest = [...edgePageView(env.options).zones].sort((a, b) => a.checkedAt! < b.checkedAt! ? -1 : 1)[0]!;
    env.cf.settings.set(`${oldest.zoneId}:ssl`, "flexible");
    await check(answer(503, (path, method) => method === "PATCH" && path.includes(oldest.zoneId)));
    expect(viewOf(oldest.zoneId).status).toBe("error");
    await check();
    expect(env.cf.settings.get(`${oldest.zoneId}:ssl`)).toBe("full");
  });

  test("stays read-only before approval, approves once, and applies to new zones automatically with no review hold", async () => {
    const env = makeEnv();
    const zone1 = env.cf.zone("example.com", env.agency);
    await env.connect();

    // Unapproved: check previews changes, writes nothing, reconcile is a zero-API-call no-op.
    const checked = await checkCloudflareEdge(env.options);
    expect(checked.applied).toBe(0);
    expect(env.cf.writes()).toEqual([]);
    const beforeCalls = env.cf.calls.length;
    expect(await reconcileCloudflareEdge(env.options)).toBeNull();
    expect(env.cf.calls.length).toBe(beforeCalls);

    const unapprovedView = edgePageView(env.options);
    expect(unapprovedView.approved).toBe(false);
    expect(unapprovedView.needsApproval).toBe(true);
    expect(unapprovedView.zones[0]!.status).toBe("pending");
    expect(edgeSetupCheck(env.options).state).toBe("todo");

    // Draft save changes defaults without touching Cloudflare.
    const draft = await saveCloudflareEdge({
      approve: false,
      defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] },
    }, env.options);
    expect(draft.review).toBeUndefined();
    expect(env.cf.writes()).toEqual([]);

    // Approve-once flow returns a review, writes nothing until confirmed.
    const reviewed = await saveCloudflareEdge({
      approve: true,
      defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] },
    }, env.options);
    expect(reviewed.review).toBeDefined();
    expect(reviewed.review!.kind).toBe("approve");
    expect(reviewed.review!.danger).toBe(false);
    expect(env.cf.writes()).toEqual([]);

    const confirmed = await confirmCloudflareEdge(reviewed.review!.token, env.options);
    expect(confirmed.notice).toContain("approved");
    expect(env.cf.settings.get(`${zone1.id}:ssl`)).toBe("strict");
    expect(env.cf.settings.get(`${zone1.id}:always_use_https`)).toBe("on");
    expect(env.cf.rulesets.get(`${zone1.id}:http_config_settings`)!.rules.map((r) => r.ref)).toEqual(["clp_fw_acme"]);
    expect(env.cf.rulesets.get(`${zone1.id}:http_request_firewall_custom`)!.rules.map((r) => r.ref)).toEqual(["clp_fw_skip"]);

    // Rules are written before zone settings so ACME Full SSL is in place before Full (strict).
    const writePaths = env.cf.writes().map((call) => call.path);
    expect(writePaths.findIndex((p) => p.endsWith("/rulesets"))).toBeLessThan(writePaths.findIndex((p) => p.includes("/settings/")));

    expect(edgeSetupCheck(env.options).state).toBe("done");
    expect(statSync(join(env.dir, "firewall", "cloudflare-edge.json")).mode & 0o777).toBe(0o600);

    // New Cloudflare zone added later inherits approved defaults automatically with zero review hold.
    const zone2 = env.cf.zone("new-site.example", env.agency, "pending");
    const reconciled = await reconcileCloudflareEdge(env.options, true);
    expect(reconciled).toContain("Applied approved defaults to 1 zone");
    expect(env.cf.settings.get(`${zone2.id}:ssl`)).toBe("strict");
    expect(env.cf.settings.get(`${zone2.id}:always_use_https`)).toBe("on");
    expect(env.cf.rulesets.get(`${zone2.id}:http_config_settings`)!.rules.map((r) => r.ref)).toEqual(["clp_fw_acme"]);
    expect(env.cf.rulesets.get(`${zone2.id}:http_request_firewall_custom`)!.rules.map((r) => r.ref)).toEqual(["clp_fw_skip"]);

    // Idempotent: a follow-up reconcile writes nothing.
    const writesAfter = env.cf.writes().length;
    expect(await reconcileCloudflareEdge(env.options)).toBeNull();
    expect(env.cf.writes().length).toBe(writesAfter);

    const view = edgePageView(env.options);
    expect(view.approved).toBe(true);
    expect(view.zones.every((z) => z.status === "synced")).toBe(true);
    expect(view.log.some((entry) => entry.cause === "New zone" && entry.zone === "new-site.example")).toBe(true);
  });

  test("holds destructive changes and conflicts for explicit confirmation even after approval", async () => {
    const env = makeEnv();
    const safeZone = env.cf.zone("fresh.example", env.agency);
    env.cf.settings.set(`${safeZone.id}:ssl`, "flexible");
    await env.connect();

    // Approve defaults with SSL = full (so upgrading flexible -> full is safe, but downgrading strict -> full is destructive).
    const approveReview = await saveCloudflareEdge({
      approve: true,
      defaults: { ssl: "full", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: [] },
    }, env.options);
    await confirmCloudflareEdge(approveReview.review!.token, env.options);
    expect(env.cf.settings.get(`${safeZone.id}:ssl`)).toBe("full");

    // Add a strict zone (downgrade!) and a zone with a disabled managed ACME rule (conflict!).
    const strictZone = env.cf.zone("strict.example", env.agency);
    env.cf.settings.set(`${strictZone.id}:ssl`, "strict");
    env.cf.settings.set(`${strictZone.id}:always_use_https`, "on");
    env.cf.rulesets.set(`${strictZone.id}:http_config_settings`, {
      id: hexId(),
      rules: [{
        id: hexId(), ref: "clp_fw_acme", action: "set_config", enabled: true,
        expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
        description: "Managed ACME", action_parameters: { ssl: "full" },
      }],
    });

    const disabledRuleZone = env.cf.zone("disabled.example", env.agency);
    env.cf.settings.set(`${disabledRuleZone.id}:ssl`, "full");
    env.cf.settings.set(`${disabledRuleZone.id}:always_use_https`, "on");
    env.cf.rulesets.set(`${disabledRuleZone.id}:http_config_settings`, {
      id: hexId(),
      rules: [{
        id: hexId(), ref: "clp_fw_acme", action: "set_config", enabled: false,
        expression: 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")',
        description: "Managed ACME", action_parameters: { ssl: "full" },
      }],
    });

    const writesBefore = env.cf.writes().length;
    const check = await checkCloudflareEdge(env.options);
    expect(check.applied).toBe(0);
    expect(check.held).toBe(2);
    expect(env.cf.writes().length).toBe(writesBefore);
    // Strict zone stayed strict; disabled rule stayed disabled.
    expect(env.cf.settings.get(`${strictZone.id}:ssl`)).toBe("strict");

    // Setup Action needed flags the held zones.
    const actions = edgeActionNeeded(env.options);
    expect(actions.some((item) => item.title === "Cloudflare edge changes need review" && item.reason.includes("strict.example"))).toBe(true);

    // Explicit per-zone confirmation review applies the destructive change once confirmed.
    const strictKey = edgePageView(env.options).zones.find((z) => z.zoneName === "strict.example")!.zoneKey;
    const zoneReview = await reviewCloudflareEdgeZones([strictKey], env.options);
    expect(zoneReview.review!.danger).toBe(true);
    expect(zoneReview.review!.zones[0]!.changes[0]).toMatchObject({ subject: "SSL/TLS mode", destructive: true });
    await confirmCloudflareEdge(zoneReview.review!.token, env.options);
    expect(env.cf.settings.get(`${strictZone.id}:ssl`)).toBe("full");

    // Editing approved defaults to turn off ACME deletes managed rules only after explicit destructive confirmation.
    const editReview = await saveCloudflareEdge({
      defaults: { ssl: "full", alwaysHttps: true, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] },
    }, env.options);
    expect(editReview.review!.danger).toBe(true);
    expect(editReview.review!.zones.some((z) => z.changes.some((c) => c.action === "delete" && c.destructive))).toBe(true);
    await confirmCloudflareEdge(editReview.review!.token, env.options);
    expect(env.cf.rulesets.get(`${safeZone.id}:http_config_settings`)!.rules).toEqual([]);
  });

  test("a check Cloudflare does not answer keeps what waits for review, and its 429 is remembered", async () => {
    const env = makeEnv();
    env.cf.zone("calm.example", env.agency);
    const strict = env.cf.zone("strict.example", env.agency);
    await env.connect();
    await saveCloudflareEdge({
      approve: true,
      defaults: { ssl: "full", alwaysHttps: null, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] },
    }, env.options);
    env.cf.settings.set(`${strict.id}:ssl`, "strict");
    await checkCloudflareEdge(env.options);
    const zone = (name: string) => edgePageView(env.options).zones.find((entry) => entry.zoneName === name)!;
    const waiting = () => edgeActionNeeded(env.options).some((item) => item.reason.includes("strict.example"));
    expect(zone("strict.example").status).toBe("needs_review");

    // The token and its zones answer, but one zone does not.
    const answer = (status: number, matches: (path: string) => boolean): EdgeOptions => ({
      ...env.options,
      fetch: async (address, init) => matches(new URL(address).pathname)
        ? new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: "Upstream outage" }] }), { status })
        : env.cf.fetch(address, init),
    });
    await checkCloudflareEdge(answer(503, (path) => path.includes(strict.id)));
    expect(zone("strict.example")).toMatchObject({ status: "needs_review", error: expect.stringContaining("Upstream outage") });
    expect(zone("calm.example").status).toBe("synced");

    // Nothing answers.
    const down = await checkCloudflareEdge(answer(503, () => true));
    expect(down).toMatchObject({ held: 1, errors: 1 });
    expect(waiting()).toBe(true);
    expect(zone("strict.example").changes).toHaveLength(1);
    expect(zone("calm.example")).toMatchObject({ status: "error", error: expect.stringContaining("Upstream outage") });
    expect(cloudflareConnectionViews(undefined, {}, env.cfPaths).zones).toEqual(["calm.example", "strict.example"]);
    const report = () => readCloudflareStatus(env.cfPaths).reports[0]!;
    expect(report()).toMatchObject({ active: false, zones: 2, token: { readable: true } });
    expect(report()).not.toHaveProperty("transient");

    // A 429 while the zones are read, after the token was checked, stops the next run.
    await checkCloudflareEdge(answer(429, (path) => path.includes("/settings/")));
    expect(readCloudflareStatus(env.cfPaths).backoffUntil).toBeGreaterThan(Date.now());
    const calls = env.cf.calls.length;
    const [connection] = connections({ cloudflareDir: env.cfPaths.stateDir, cloudflareLockFile: env.cfPaths.lockFile, rootUid: uid });
    expect((await findZone("strict.example", [connection!], { fetch: env.cf.fetch })).errors[0]).toContain("asked to wait");
    expect(env.cf.calls.length).toBe(calls);
    expect(waiting()).toBe(true);
  });

  test("Panel access's 429 is remembered, and a revoked token keeps nothing", async () => {
    const env = makeEnv();
    env.cf.zone("calm.example", env.agency);
    await env.connect();
    const list = () => connections({ cloudflareDir: env.cfPaths.stateDir, cloudflareLockFile: env.cfPaths.lockFile, rootUid: uid });
    env.cf.limit = { after: 0, retryAfter: "600" };
    await findZone("calm.example", list(), { fetch: env.cf.fetch });
    expect(readCloudflareStatus(env.cfPaths).backoffUntil).toBeGreaterThan(Date.now() + 500_000);

    const status = join(env.cfPaths.stateDir, "status.json");
    writeFileSync(status, JSON.stringify({ ...JSON.parse(readFileSync(status, "utf8")), backoffUntil: 0 }));
    env.cf.limit = null;
    env.cf.tokens.get(TOKEN)!.status = "disabled";
    await checkCloudflareConnections({ paths: env.cfPaths, fetch: env.cf.fetch });
    const report = readCloudflareStatus(env.cfPaths).reports[0]!;
    expect(report).toMatchObject({ active: false, status: "disabled", zones: 0, accounts: [] });
    expect(report.token).toBeUndefined();
  });

  test("lowering a zone, or letting another address skip the WAF, needs step-up; raising does not", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("example.com", env.agency);
    env.cf.settings.set(`${zone.id}:ssl`, "flexible");
    await env.connect();
    const as = (level: "0" | "1") => ({ ...env.options, env: { CLP_ADDONS_STEP_UP: level } });
    const refused = async (promise: Promise<unknown>) => promise.then(() => null, (error) => error.data);
    const save = async (defaults: Partial<EdgeDefaults>) =>
      (await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, ...defaults } }, as("0"))).review!.token;

    await confirmCloudflareEdge(await save({}), as("0"));
    expect(env.cf.settings.get(`${zone.id}:ssl`)).toBe("strict");

    const writes = env.cf.writes().length;
    for (const lower of [{ ssl: "off" as const }, { alwaysHttps: false }, { skipFirewallIps: ["198.51.100.66"] }]) {
      expect(await refused(confirmCloudflareEdge(await save(lower), as("0")))).toEqual({ stepUp: true });
    }
    expect(env.cf.writes()).toHaveLength(writes);
    // The same review goes through once the session confirmed.
    const token = await save({ skipFirewallIps: ["198.51.100.66", "198.51.100.67"] });
    expect(await refused(confirmCloudflareEdge(token, as("0")))).toEqual({ stepUp: true });
    await confirmCloudflareEdge(token, as("1"));
    expect(readEdgeConfig(env.options).defaults.skipFirewallIps).toEqual(["198.51.100.66", "198.51.100.67"]);

    // Taking an address off again protects more.
    await confirmCloudflareEdge(await save({ skipFirewallIps: ["198.51.100.66"] }), as("0"));
    expect(readEdgeConfig(env.options).defaults.skipFirewallIps).toEqual(["198.51.100.66"]);
  });

  test("a zone the change leaves alone does not ask for step-up, nor does taking addresses off someone else's rule", async () => {
    const env = makeEnv();
    const blocked = env.cf.zone("blocked.com", env.agency);
    const raised = env.cf.zone("raised.com", env.agency);
    env.cf.settings.set(`${blocked.id}:ssl`, "strict");
    env.cf.settings.set(`${raised.id}:ssl`, "flexible");
    const acme = 'starts_with(http.request.uri.path, "/.well-known/acme-challenge/")';
    env.cf.rulesets.set(`${blocked.id}:http_config_settings`, { id: hexId(), rules: [1, 2].map((n) => ({
      id: hexId(), ref: `theirs_${n}`, action: "set_config", enabled: true, expression: `${acme} and http.host ne "${n}.blocked.com"`, action_parameters: { ssl: "off" },
    })) } as never);
    await env.connect();
    const as = { ...env.options, env: { CLP_ADDONS_STEP_UP: "0" } };
    const review = (await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, ssl: "full" } }, as)).review!;
    await confirmCloudflareEdge(review.token, as);
    expect(env.cf.settings.get(`${blocked.id}:ssl`)).toBe("strict");
    expect(env.cf.settings.get(`${raised.id}:ssl`)).toBe("full");

    const skip = (rule: object) => planZoneEdge({ ...DEFAULT_EDGE_DEFAULTS, acmeFullSsl: false, skipFirewallIps: ["203.0.113.7"] }, {
      settings: { ssl: "strict", always_use_https: "on" },
      rulesets: { http_request_firewall_custom: { id: hexId(), rules: [{
        id: hexId(), ref: "theirs", action: "skip", enabled: true, expression: "ip.src in {198.51.100.4 203.0.113.7}", description: "Theirs",
        action_parameters: { phases: ["http_request_firewall_managed", "http_request_sbfm"] }, ...rule,
      }] } },
    }).changes.map((change) => [change.target, change.conflict, change.lowers]);
    expect(skip({})).toEqual([["skip", true, undefined]]);
    for (const more of [{ enabled: false }, { expression: "ip.src in {198.51.100.4}" }, { action_parameters: { phases: ["http_request_sbfm"] } }]) {
      expect(skip(more)).toEqual([["skip", true, true]]);
    }
  });

  test("an address new zones would let skip the WAF needs step-up where no zone changes now", async () => {
    const env = makeEnv();
    await env.connect();
    const save = (level: "0" | "1") => saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["198.51.100.66"] } },
      { ...env.options, env: { CLP_ADDONS_STEP_UP: level } });
    expect(await save("0").then(() => null, (error) => error.data)).toEqual({ stepUp: true });
    expect(readEdgeConfig(env.options).approved).toBe(false);
    expect((await save("1")).notice).toContain("approved");
  });

  test("stale review digest re-prompts instead of applying changed state, and pause stops automatic enforcement", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("shift.example", env.agency);
    await env.connect();

    const review = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    // Cloudflare changes behind our back before confirm.
    env.cf.settings.set(`${zone.id}:ssl`, "flexible");
    const retried = await confirmCloudflareEdge(review.review!.token, env.options);
    expect(retried.review).toBeDefined();
    expect(env.cf.writes()).toEqual([]);

    // Confirming the refreshed token succeeds.
    await confirmCloudflareEdge(retried.review!.token, env.options);
    expect(env.cf.settings.get(`${zone.id}:ssl`)).toBe("strict");

    // Pause switches off automatic enforcement with no writes.
    await saveCloudflareEdge({ pause: true }, env.options);
    expect(edgePageView(env.options).approved).toBe(false);
    const zoneAfterPause = env.cf.zone("paused.example", env.agency);
    expect(await reconcileCloudflareEdge(env.options)).toBeNull();
    expect(env.cf.settings.get(`${zoneAfterPause.id}:ssl`)).toBeUndefined();
  });

  test("a review to delete a managed rule re-prompts when Cloudflare replaced that rule before confirmation", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("swap.example", env.agency);
    await env.connect();
    const approve = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    await confirmCloudflareEdge(approve.review!.token, env.options);
    const key = `${zone.id}:http_config_settings`;
    const original = env.cf.rulesets.get(key)!.rules[0]!;

    const review = await saveCloudflareEdge({ defaults: { ...DEFAULT_EDGE_DEFAULTS, acmeFullSsl: false } }, env.options);
    expect(review.review!.zones[0]!.changes.some((c) => c.action === "delete")).toBe(true);
    const replacement = { ...original, id: hexId(), description: "Replaced elsewhere" };
    env.cf.rulesets.get(key)!.rules = [replacement];

    const writesBefore = env.cf.writes().length;
    const retried = await confirmCloudflareEdge(review.review!.token, env.options);
    expect(retried.review).toBeDefined();
    expect(env.cf.writes().length).toBe(writesBefore);
    expect(env.cf.rulesets.get(key)!.rules.map((rule) => rule.id)).toEqual([replacement.id]);

    await confirmCloudflareEdge(retried.review!.token, env.options);
    expect(env.cf.rulesets.get(key)!.rules).toEqual([]);
  });

  test("never writes a planned WAF skip list over a rule Cloudflare changed after it was read", async () => {
    const env = makeEnv();
    const zoneA = env.cf.zone("alpha.example", env.agency);
    const zoneB = env.cf.zone("beta.example", env.agency);
    await env.connect();
    const approve = await saveCloudflareEdge({ approve: true, defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] } }, env.options);
    await confirmCloudflareEdge(approve.review!.token, env.options);

    const skipKey = (id: string) => `${id}:http_request_firewall_custom`;
    let firstWrite: string | null = null;
    const wrapped: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => {
        const path = new URL(String(address)).pathname;
        const response = await env.cf.fetch(address, init);
        if (!firstWrite && init?.method === "PATCH" && path.includes("/rules/")) {
          firstWrite = path.includes(zoneA.id) ? zoneA.id : zoneB.id;
          const other = env.cf.rulesets.get(skipKey(firstWrite === zoneA.id ? zoneB.id : zoneA.id))!;
          other.rules = other.rules.map((rule) => ({ ...rule, expression: "ip.src in {203.0.113.7 198.51.100.9}" }));
        }
        return response;
      },
    };
    const review = await saveCloudflareEdge({ defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7", "203.0.113.8"] } }, wrapped);
    await confirmCloudflareEdge(review.review!.token, wrapped);

    const otherId = firstWrite === zoneA.id ? zoneB.id : zoneA.id;
    expect(env.cf.rulesets.get(skipKey(firstWrite!))!.rules[0]!.expression).toBe("ip.src in {203.0.113.7 203.0.113.8}");
    expect(env.cf.rulesets.get(skipKey(otherId))!.rules[0]!.expression).toBe("ip.src in {203.0.113.7 198.51.100.9}");
    const other = edgePageView(env.options).zones.find((zone) => zone.zoneId === otherId)!;
    expect(other.status).toBe("error");
    expect(other.error).toContain("WAF skip rule changed in Cloudflare");
  });

  test("never writes a planned rule over one Cloudflare changed after planning, even when an earlier write returned the change", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("gamma.example", env.agency);
    await env.connect();
    const both = { ...DEFAULT_EDGE_DEFAULTS, webmailFullSsl: true };
    const approve = await saveCloudflareEdge({ approve: true, defaults: both }, env.options);
    await confirmCloudflareEdge(approve.review!.token, env.options);
    const key = `${zone.id}:http_config_settings`;
    expect(env.cf.rulesets.get(key)!.rules).toHaveLength(2);
    env.cf.rulesets.get(key)!.rules = env.cf.rulesets.get(key)!.rules.map((rule) => ({ ...rule, enabled: false }));

    let firstId: string | null = null;
    const wrapped: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => {
        const path = new URL(String(address)).pathname;
        if (!firstId && init?.method === "PATCH" && path.includes("/rules/")) {
          firstId = path.split("/").pop()!;
          const ruleset = env.cf.rulesets.get(key)!;
          ruleset.rules = ruleset.rules.map((rule) => rule.id === firstId ? rule : { ...rule, description: "Edited elsewhere", expression: `${rule.expression} and true` });
        }
        return env.cf.fetch(address, init);
      },
    };
    const review = await saveCloudflareEdge({ defaults: both }, wrapped);
    expect(review.review!.zones[0]!.changes.filter((change) => change.action === "update")).toHaveLength(2);
    await confirmCloudflareEdge(review.review!.token, wrapped);

    const other = env.cf.rulesets.get(key)!.rules.find((rule) => rule.id !== firstId)!;
    expect(String(other.expression)).toEndWith(" and true");
    expect(other.enabled).toBe(false);
    const view = edgePageView(env.options).zones.find((entry) => entry.zoneId === zone.id)!;
    expect(view.status).toBe("error");
    expect(view.error).toContain("changed in Cloudflare");
  });

  test("confirming after the last Cloudflare connection is removed neither renews the review nor approves", async () => {
    const env = makeEnv();
    env.cf.zone("solo.example", env.agency);
    const connected = await env.connect();
    const review = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    expect(review.review!.zones.length).toBe(1);
    await removeCloudflareConnection(connected.id, { paths: env.cfPaths });

    await expect(confirmCloudflareEdge(review.review!.token, env.options)).rejects.toThrow("Connect Cloudflare first");
    await expect(confirmCloudflareEdge(review.review!.token, env.options)).rejects.toThrow("Connect Cloudflare first");
    expect(readEdgeConfig(env.options).approved).toBe(false);
  });

  test("confirming an approval while Cloudflare cannot be read neither renews the review nor approves", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("down.example", env.agency);
    await env.connect();
    const review = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    expect(review.review!.zones.length).toBe(1);

    let down = true;
    const wrapped: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => down
        ? new Response(JSON.stringify({ success: false, errors: [{ code: 500, message: "Upstream outage" }] }), { status: 503 })
        : env.cf.fetch(address, init),
    };
    await expect(confirmCloudflareEdge(review.review!.token, wrapped)).rejects.toThrow("Cloudflare could not be read");
    await expect(confirmCloudflareEdge(review.review!.token, wrapped)).rejects.toThrow("Cloudflare could not be read");
    expect(readEdgeConfig(env.options).approved).toBe(false);

    down = false;
    await confirmCloudflareEdge(review.review!.token, wrapped);
    expect(readEdgeConfig(env.options).approved).toBe(true);
    expect(env.cf.settings.get(`${zone.id}:ssl`)).toBe("strict");
  });

  test("with one connection down, nothing is approved and a new zone waits for it", async () => {
    const env = makeEnv();
    const account2 = env.cf.account("Secondary");
    env.cf.token(TOKEN_2, { owner: "user", accounts: [account2] });
    env.cf.zone("one.example", env.agency);
    await env.connect(TOKEN, "Agency");
    await env.connect(TOKEN_2, "Secondary");
    let down = true;
    const options: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => down && (new Headers(init?.headers).get("authorization") ?? "").includes(TOKEN_2)
        ? new Response(JSON.stringify({ success: false, errors: [{ code: 500, message: "Upstream outage" }] }), { status: 503 })
        : env.cf.fetch(address, init),
    };
    const approve = () => saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, options);
    await expect(approve()).rejects.toThrow("Fix or remove that connection first");
    down = false;
    const review = await approve();
    down = true;
    await expect(confirmCloudflareEdge(review.review!.token, options)).rejects.toThrow("Fix or remove that connection first");
    down = false;
    await confirmCloudflareEdge(review.review!.token, options);

    const added = env.cf.zone("two.example", env.agency);
    const ssl = () => env.cf.settings.get(`${added.id}:ssl`);
    const before = ssl();
    down = true;
    await checkCloudflareEdge(options);
    expect(ssl()).toBe(before);
    expect(edgePageView(options).zones.find((zone) => zone.zoneName === "two.example")!.status).toBe("pending");
    down = false;
    await checkCloudflareEdge(options);
    expect(ssl()).toBe("strict");
  });

  test("defaults cannot be approved while no zone can be read", async () => {
    const env = makeEnv();
    env.cf.zone("one.example", env.agency);
    await env.connect();
    const options: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => String(address).includes("/settings/")
        ? new Response(JSON.stringify({ success: false, errors: [{ code: 500, message: "Upstream outage" }] }), { status: 500 })
        : env.cf.fetch(address, init),
    };
    const { review } = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, options);
    expect(review!.blocked).toBe(true);
    await expect(confirmCloudflareEdge(review!.token, options)).rejects.toThrow("No Cloudflare zone could be read");
    expect(readEdgeConfig(options).approved).toBe(false);
  });

  test("disambiguates duplicate zone names across two Cloudflare accounts", async () => {
    const env = makeEnv();
    const account2 = env.cf.account("Secondary");
    env.cf.token(TOKEN_2, { owner: "user", accounts: [account2] });
    const z1 = env.cf.zone("shared.example", env.agency);
    const z2 = env.cf.zone("shared.example", account2);
    const c1 = await env.connect(TOKEN, "Agency");
    await env.connect(TOKEN_2, "Secondary");

    const check1 = await checkCloudflareEdge(env.options);
    expect(check1.conflicts).toBe(1);
    const ambiguous = edgePageView(env.options).zones.find((z) => z.zoneName === "shared.example")!;
    expect(ambiguous.status).toBe("conflict");
    expect(ambiguous.zoneChoices).toHaveLength(2);

    await chooseCloudflareEdgeZone({ zone: "shared.example", connectionId: c1.id, zoneId: z1.id }, env.options);
    const chosen = edgePageView(env.options).zones.find((z) => z.zoneName === "shared.example")!;
    expect(chosen.zoneId).toBe(z1.id);
    expect(chosen.zoneId).not.toBe(z2.id);
    expect(chosen.status).toBe("pending");
  });

  test("holds a zone when its chosen account is temporarily unavailable instead of falling back to another account", async () => {
    const env = makeEnv();
    const account2 = env.cf.account("Secondary");
    env.cf.token(TOKEN_2, { owner: "user", accounts: [account2] });
    const z1 = env.cf.zone("shared.example", env.agency);
    const z2 = env.cf.zone("shared.example", account2);
    env.cf.settings.set(`${z1.id}:ssl`, "flexible");
    env.cf.settings.set(`${z2.id}:ssl`, "flexible");
    await env.connect(TOKEN, "Agency");
    const c2 = await env.connect(TOKEN_2, "Secondary");

    await chooseCloudflareEdgeZone({ zone: "shared.example", connectionId: c2.id, zoneId: z2.id }, env.options);
    const approveReview = await saveCloudflareEdge({ approve: true, defaults: DEFAULT_EDGE_DEFAULTS }, env.options);
    await confirmCloudflareEdge(approveReview.review!.token, env.options);
    expect(env.cf.settings.get(`${z2.id}:ssl`)).toBe("strict");
    expect(env.cf.settings.get(`${z1.id}:ssl`)).toBe("flexible");

    // Simulate Secondary connection temporarily failing while Agency still returns shared.example.
    let secondaryDown = true;
    const baseFetch = env.cf.fetch;
    const wrappedOptions: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        if (secondaryDown && auth.includes(TOKEN_2)) {
          return new Response(JSON.stringify({ success: false, errors: [{ code: 500, message: "Upstream error" }] }), { status: 503 });
        }
        return baseFetch(address, init);
      },
    };
    const writesBefore = env.cf.writes().length;
    const checkDown = await checkCloudflareEdge(wrappedOptions);
    expect(checkDown.conflicts).toBe(1);
    expect(checkDown.applied).toBe(0);
    expect(env.cf.writes().length).toBe(writesBefore);
    // Agency's zone was NEVER touched.
    expect(env.cf.settings.get(`${z1.id}:ssl`)).toBe("flexible");
    const held = edgePageView(wrappedOptions).zones.find((z) => z.zoneName === "shared.example")!;
    expect(held.status).toBe("conflict");
    expect(held.conflicts[0]).toContain("selected Cloudflare zone is unavailable");

    // Once Secondary recovers, Firewall resolves back to Secondary automatically.
    secondaryDown = false;
    const checkRecovered = await checkCloudflareEdge(wrappedOptions);
    expect(checkRecovered.conflicts).toBe(0);
    expect(edgePageView(wrappedOptions).zones.find((z) => z.zoneName === "shared.example")!.zoneId).toBe(z2.id);
  });

  test("rejects per-zone review and confirmation before approval and hides the Review button in UI", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("strict.example", env.agency);
    env.cf.settings.set(`${zone.id}:ssl`, "strict");
    env.cf.settings.set(`${zone.id}:always_use_https`, "on");
    await env.connect();

    // Save draft with SSL = full against a strict zone without approving.
    await saveCloudflareEdge({
      approve: false,
      defaults: { ssl: "full", alwaysHttps: true, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] },
    }, env.options);
    await checkCloudflareEdge(env.options);

    const view = edgePageView(env.options);
    expect(view.approved).toBe(false);
    expect(view.zones[0]!.status).toBe("needs_review");

    // UI hides the per-zone Review button while unapproved.
    const html = dashboardView({
      sites: [],
      autoEnableNewSites: false,
      visitorIp: { enabled: true, applied: true, problem: "" },
      forgeable: false,
      protocols: { available: true, enabled: true, protocols: {}, udpPorts: [], closed: [] },
      hetzner: { state: "absent" as const },
      netcup: { state: "absent" as const },
      panelGate: { error: "not read" },
      cloudflare: { connections: [{ id: "cf-1", label: "Agency", active: true, status: "active", accounts: [], zones: 1, error: null, hasToken: true, access: null }], serverIps: [] },
      cloudflareEdge: view,
    });
    expect(html).not.toContain("fwReviewEdgeZone");

    // Server refuses per-zone review while unapproved and makes zero writes.
    await expect(reviewCloudflareEdgeZones([view.zones[0]!.zoneKey], env.options)).rejects.toThrow("Approve Cloudflare edge defaults first");
    expect(env.cf.settings.get(`${zone.id}:ssl`)).toBe("strict");

    // If a per-zone review was prepared while approved and defaults are then paused, confirm also refuses.
    const approved = await saveCloudflareEdge({
      approve: true,
      defaults: { ssl: "strict", alwaysHttps: true, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] },
    }, env.options);
    if (approved.review) await confirmCloudflareEdge(approved.review.token, env.options);
    // Simulate zone switching to strict while approved defaults are full (after editing) -> actually prepare a review, then pause.
    const edit = await saveCloudflareEdge({
      defaults: { ssl: "full", alwaysHttps: true, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] },
    }, env.options);
    await confirmCloudflareEdge(edit.review!.token, env.options);
    // Switch zone back to strict so per-zone review sees a destructive downgrade.
    env.cf.settings.set(`${zone.id}:ssl`, "strict");
    const zoneReview = await reviewCloudflareEdgeZones([view.zones[0]!.zoneKey], env.options);
    expect(zoneReview.review).toBeDefined();
    await saveCloudflareEdge({ pause: true }, env.options);
    await expect(confirmCloudflareEdge(zoneReview.review!.token, env.options)).rejects.toThrow();
    expect(env.cf.settings.get(`${zone.id}:ssl`)).toBe("strict");
  });

  test("skips Zone Settings reads for rule-only defaults when prevDefaults is absent", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("rules-only.example", env.agency);
    const baseFetch = env.cf.fetch;
    const ruleOnlyOptions: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => {
        if (new URL(address).pathname.includes("/settings/")) {
          return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status: 403 });
        }
        return baseFetch(address, init);
      },
    };
    await env.connect();

    // Save rule-only draft (both SSL and Always Use HTTPS unset) and check.
    const ruleOnlyDefaults: EdgeDefaults = { ssl: null, alwaysHttps: null, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: [] };
    await saveCloudflareEdge({ approve: false, defaults: ruleOnlyDefaults }, ruleOnlyOptions);

    const checked = await checkCloudflareEdge(ruleOnlyOptions);
    expect(checked.errors).toBe(0);
    expect(env.cf.calls.some((call) => call.path.includes("/settings/"))).toBe(false);

    const reviewed = await saveCloudflareEdge({ approve: true, defaults: ruleOnlyDefaults }, ruleOnlyOptions);
    expect(reviewed.review).toBeDefined();
    await confirmCloudflareEdge(reviewed.review!.token, ruleOnlyOptions);
    expect(env.cf.calls.some((call) => call.path.includes("/settings/"))).toBe(false);
    expect(env.cf.rulesets.get(`${zone.id}:http_config_settings`)!.rules.map((r) => r.ref)).toEqual(["clp_fw_acme"]);

    // Subsequent approved check also never queries Zone Settings.
    const recheck = await checkCloudflareEdge(ruleOnlyOptions);
    expect(recheck.errors).toBe(0);
    expect(env.cf.calls.some((call) => call.path.includes("/settings/"))).toBe(false);
  });

  test("retains managed-rule cleanup tracking across temporary connection outages until a ruleset read confirms removal", async () => {
    const env = makeEnv();
    const account2 = env.cf.account("Branch");
    env.cf.token(TOKEN_2, {
      owner: "user",
      accounts: [account2],
      policies: [policy(["Zone Read", "Zone Settings Write", "Config Settings Write", "Zone WAF Write", "API Tokens Read"], ALL_ZONES)],
    });
    const zoneA = env.cf.zone("alpha.example", env.agency);
    const zoneB = env.cf.zone("beta.example", account2);
    await env.connect(TOKEN, "Agency");
    await env.connect(TOKEN_2, "Branch");

    // Approve defaults with a WAF skip IP so both zones get clp_fw_skip.
    const initial = await saveCloudflareEdge({
      approve: true,
      defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] },
    }, env.options);
    await confirmCloudflareEdge(initial.review!.token, env.options);
    expect(env.cf.rulesets.get(`${zoneA.id}:http_request_firewall_custom`)!.rules.map((r) => r.ref)).toEqual(["clp_fw_skip"]);
    expect(env.cf.rulesets.get(`${zoneB.id}:http_request_firewall_custom`)!.rules.map((r) => r.ref)).toEqual(["clp_fw_skip"]);

    // Branch connection goes temporarily unavailable while operator clears skipFirewallIps.
    let branchDown = true;
    const baseFetch = env.cf.fetch;
    const wrapped: EdgeOptions = {
      ...env.options,
      fetch: async (address, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        if (branchDown && auth.includes(TOKEN_2)) {
          return new Response(JSON.stringify({ success: false, errors: [{ code: 500, message: "Upstream outage" }] }), { status: 503 });
        }
        return baseFetch(address, init);
      },
    };
    const clearReview = await saveCloudflareEdge({
      defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: [] },
    }, wrapped);
    expect(clearReview.review).toBeDefined();
    await confirmCloudflareEdge(clearReview.review!.token, wrapped);

    // Alpha's skip rule is removed; Beta cannot be asked, so it keeps its place and stays tracked for cleanup.
    expect(env.cf.rulesets.get(`${zoneA.id}:http_request_firewall_custom`)!.rules).toEqual([]);
    expect(edgePageView(wrapped).zones.map((z) => [z.zoneName, z.status])).toEqual([["alpha.example", "synced"], ["beta.example", "error"]]);
    const statusRaw = JSON.parse(readFileSync(join(env.dir, "firewall", "cloudflare-edge-status.json"), "utf8"));
    expect(statusRaw.trackedManagedRules[zoneB.id]).toContain("skip");
    expect(statusRaw.trackedManagedRules[zoneA.id] ?? []).not.toContain("skip");

    // Branch recovers: check reads Beta's WAF phase, detects leftover clp_fw_skip, and holds it as needs_review (NOT synced).
    branchDown = false;
    const afterRecovery = await checkCloudflareEdge(wrapped);
    expect(afterRecovery.held).toBe(1);
    const betaView = edgePageView(wrapped).zones.find((z) => z.zoneName === "beta.example")!;
    expect(betaView.status).toBe("needs_review");
    expect(betaView.changes.some((c) => c.action === "delete" && c.subject === "WAF skip rule")).toBe(true);

    // Confirming per-zone review deletes Beta's stale WAF skip rule and clears its cleanup marker.
    const betaReview = await reviewCloudflareEdgeZones([betaView.zoneKey], wrapped);
    await confirmCloudflareEdge(betaReview.review!.token, wrapped);
    expect(env.cf.rulesets.get(`${zoneB.id}:http_request_firewall_custom`)!.rules).toEqual([]);
    const statusAfterCleanup = JSON.parse(readFileSync(join(env.dir, "firewall", "cloudflare-edge-status.json"), "utf8"));
    expect(statusAfterCleanup.trackedManagedRules[zoneB.id] ?? []).not.toContain("skip");

    // Next check skips the WAF phase for both zones.
    const wafCallsBefore = env.cf.calls.filter((c) => c.path.includes("http_request_firewall_custom")).length;
    await checkCloudflareEdge(wrapped);
    expect(env.cf.calls.filter((c) => c.path.includes("http_request_firewall_custom")).length).toBe(wafCallsBefore);
  });

  test("renders focused first-run card when unconfigured and full edge controls once connected, with valid client JS", () => {
    const base = {
      sites: [],
      autoEnableNewSites: false,
      visitorIp: { enabled: true, applied: true, problem: "" },
      forgeable: false,
      protocols: { available: true, enabled: true, protocols: {}, udpPorts: [], closed: [] },
      hetzner: { state: "absent" as const },
      netcup: { state: "absent" as const },
      panelGate: { error: "not read" },
      cloudflare: { connections: [], serverIps: [] },
    };
    const unconfigured = dashboardView({
      ...base,
      cloudflareEdge: {
        connected: false, defaults: DEFAULT_EDGE_DEFAULTS, approved: false, approvedAt: null,
        needsApproval: false, migrationNote: null, checkedAt: null, waitUntil: 0, unread: 0, zones: [], log: [],
      },
    });
    expect(unconfigured).toContain("Cloudflare edge defaults");
    expect(unconfigured).not.toContain('id="fw-edge-form"');
    expect(unconfigured).not.toContain('id="fw-edge-zones-card"');

    const midSetup = dashboardView({
      ...base,
      cloudflare: { ...base.cloudflare, connections: [{ id: "cf-1", label: "Agency", active: true, status: "active", accounts: [], zones: 1, error: null, hasToken: true, access: null }] },
      cloudflareEdge: {
        connected: true, defaults: DEFAULT_EDGE_DEFAULTS, approved: false, approvedAt: null,
        needsApproval: true, migrationNote: null, checkedAt: null, waitUntil: 0, unread: 0, zones: [], log: [],
      },
    });
    expect(midSetup).toContain("Not approved");
    expect(midSetup).toContain("writes nothing to Cloudflare until you approve");
    expect(midSetup).toContain('id="fw-edge-form"');
    expect(midSetup).toContain("Review and approve defaults");

    const zone = (zoneName: string, checkedAt: string): EdgeZoneStatus => ({
      zoneKey: `cf-1:${zoneName}`, zoneId: zoneName, zoneName, zoneStatus: "active", connectionId: "cf-1", connectionLabel: "Agency", accountName: "",
      current: {}, changes: [], conflicts: [], error: null, status: "synced", managedRules: [], checkedAt,
    });
    const partlyRead = dashboardView({
      ...base,
      cloudflareEdge: {
        connected: true, defaults: DEFAULT_EDGE_DEFAULTS, approved: true, approvedAt: null,
        needsApproval: false, migrationNote: null, checkedAt: "2026-12-24T10:15:00.000Z", waitUntil: Date.now() + 60_000, unread: 245, log: [],
        zones: [zone("read.example", "2026-12-24T10:15:00.000Z"), zone("left.example", "2026-12-24T10:00:00.000Z")],
      },
    });
    expect(partlyRead).toMatch(/2 zones, checked [^<]*, 1 of them earlier, 245 more to read in the next checks&ensp;</);
    const zonesPage = (zones: EdgeZoneStatus[]) => dashboardView({
      ...base,
      cloudflareEdge: {
        connected: true, defaults: DEFAULT_EDGE_DEFAULTS, approved: true, approvedAt: null,
        needsApproval: false, migrationNote: null, checkedAt: null, waitUntil: 0, unread: 0, log: [], zones,
      },
    });
    const sorted = zonesPage(([
      ["z.example", "synced"], ["y.example", "conflict"], ["b.example", "synced"], ["x.example", "needs_review"],
      ["w.example", "pending"], ["c.example", "conflict"], ["v.example", "error"], ["a.example", "error"],
    ] as const).map(([name, status]) => ({ ...zone(name, ""), status })));
    expect([...sorted.matchAll(/data-zone-key="cf-1:([a-z])/g)].map((match) => match[1]).join("")).toBe("cxyavwbz");
    const row = (page: string, name: string) => page.match(new RegExp(`<tr data-zone-key="cf-1:${name}[^]*?</tr>`))![0];
    expect(row(sorted, "x.example")).toContain('<strong>x.example</strong> <span class="fw-edge-zone-state tone-warn">Needs review</span>');
    expect(row(sorted, "x.example")).not.toContain("fw-edge-more");
    expect(row(sorted, "z.example")).toContain('aria-expanded="false" aria-label="Account and settings of z.example"');
    expect(row(zonesPage([{ ...zone("z.example", ""), error: "Cloudflare: refused" }]), "z.example")).not.toContain("fw-edge-more");
    expect(sorted).toContain('id="fw-edge-review-picked"');
    // A zone the token has no permission for offers the token, once its connection is known.
    const refused = (connections: Parameters<typeof dashboardView>[0]["cloudflare"]["connections"]) => dashboardView({
      ...base, cloudflare: { connections, serverIps: [] },
      cloudflareEdge: {
        connected: true, defaults: DEFAULT_EDGE_DEFAULTS, approved: true, approvedAt: null,
        needsApproval: false, migrationNote: null, checkedAt: null, waitUntil: 0, unread: 0, log: [],
        zones: [{ ...zone("z.example", ""), status: "error", error: "Cloudflare: the token lacks Zone Settings: Edit for this zone (refused)" }],
      },
    });
    const agency = { id: "cf-1", label: "Agency", active: true, status: "active", accounts: [], zones: 1, error: null, hasToken: true, access: { reach: "All zones", note: null, editUrl: "https://dash.cloudflare.com/profile/api-tokens/abc", rows: [] } };
    expect(row(refused([agency]), "z.example")).toContain('href="https://dash.cloudflare.com/profile/api-tokens/abc"');
    expect(row(refused([{ ...agency, access: null }]), "z.example")).not.toContain("Edit token");
    const one = zonesPage([zone("a.example", ""), { ...zone("b.example", ""), status: "needs_review" }]);
    expect(one).toContain("Check now");
    expect(one).not.toContain("fw-edge-zones-picks");

    const at = "2026-12-24T10:15:00.000Z";
    const current = (change: Partial<EdgeZoneStatus>) => zonesPage([{ ...zone("one.example", at), ...change }]).match(/data-label="Current edge">(.*?)<\/td>/)![1];
    expect(current({ current: { acmeRule: true } })).toBe(`<span class="hint">${esc("Rules: Let's Encrypt")}</span>`);
    expect(current({ current: { acmeRule: false } })).toContain("No rules from these defaults");
    expect(current({})).toContain("No rules from these defaults");
    expect(current({ checkedAt: undefined })).toContain("Not read");
    expect(current({ status: "error", error: "Cloudflare: refused" })).toContain("Not read");
    expect(partlyRead).toMatch(/Cloudflare asked this server to wait until \d\d:\d\d UTC\. Checks resume after that/);
    expect(midSetup).not.toContain("asked this server to wait");
    expect(() => new Function(CLIENT_JS)).not.toThrow();
  });

  test("reports partial edge zone reach and flags Zone WAF: Edit as missing once skipFirewallIps is approved", async () => {
    const env = makeEnv();
    const secondAccount = env.cf.account("Client");
    env.cf.zone("example.com", env.agency);
    env.cf.zone("example.org", secondAccount);
    env.cf.token(TOKEN_2, {
      owner: "user",
      accounts: [env.agency, secondAccount],
      policies: [
        policy(["Zone Read", "Config Settings Write", "API Tokens Read"], ALL_ZONES),
        policy(["Zone Settings Write"], { [`com.cloudflare.api.account.${env.agency}`]: ALL_ZONES }),
      ],
    });
    await env.connect(TOKEN_2, "Partial");

    const beforeSkip = cloudflareConnectionViews(
      readEdgeConfig(env.options).defaults,
      { includeDns: false, includeEdge: true, requirePanelGate: false },
      env.cfPaths,
    ).connections;
    const accessBefore = beforeSkip[0]!.access!;
    expect(accessBefore.rows.find((row) => row.label === "Zone Settings: Edit")).toMatchObject({
      held: "some",
      detail: "Not on example.org",
    });
    expect(accessBefore.rows.find((row) => row.label === "Zone WAF: Edit")?.optional).toBe(true);
    // Unapproved defaults do not raise Setup Action needed for token edge permissions yet.
    expect(edgeActionNeeded(env.options)).toEqual([]);

    // Defaults moved from DNS raise one until they are approved.
    mkdirSync(join(env.dir, "firewall"), { recursive: true });
    const configFile = join(env.dir, "firewall", "cloudflare-edge.json");
    writeFileSync(configFile, JSON.stringify({ ...readEdgeConfig(env.options), migrationNote: "Moved from DNS." }), { mode: 0o600 });
    expect(edgeActionNeeded(env.options).map((item) => item.title)).toEqual(["Cloudflare edge defaults need approval"]);

    // Save defaults with skipFirewallIps and approve.
    const review = await saveCloudflareEdge({
      approve: true,
      defaults: { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] },
    }, env.options);
    await confirmCloudflareEdge(review.review!.token, env.options);

    const afterSkip = cloudflareConnectionViews(
      readEdgeConfig(env.options).defaults,
      { includeDns: false, includeEdge: true, requirePanelGate: false },
      env.cfPaths,
    ).connections;
    expect(afterSkip[0]!.access!.rows.find((row) => row.label === "Zone WAF: Edit")).toMatchObject({
      held: "no",
      usedFor: "Cloudflare edge: WAF skip list",
    });
    expect(afterSkip[0]!.access!.rows.find((row) => row.label === "Zone WAF: Edit")?.optional).toBeUndefined();

    const actions = edgeActionNeeded(env.options);
    expect(actions.map((item) => item.title)).not.toContain("Cloudflare edge defaults need approval");
    expect(actions.some((item) => item.title.includes("Cloudflare token needs") && item.reason.includes("Zone Settings: Edit") && item.reason.includes("Zone WAF: Edit"))).toBe(true);
  });
});

describe("Only the zones of this server's sites", () => {
  test("are read, listed and changed, also when a review or a new site runs the check", async () => {
    const env = makeEnv();
    const shop = env.cf.zone("example.com", env.agency);
    const sub = env.cf.zone("apps.example.com", env.agency);
    const other = env.cf.zone("other.example", env.agency);
    let domains = ["www.example.com"];
    const options = { ...env.options, domains: () => ({ sites: domains, others: [] }) };
    await env.connect();
    env.cf.calls.length = 0;

    const { review } = await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS, approve: true }, options);
    expect(review!.zones.map((zone) => zone.zoneName)).toEqual(["example.com"]);
    await confirmCloudflareEdge(review!.token, options);
    await checkCloudflareEdge(options);
    const touched = () => new Set(env.cf.calls.map((call) => /^\/zones\/([a-f0-9]{32})/.exec(call.path)?.[1]).filter(Boolean));
    expect(touched()).toEqual(new Set([shop.id]));
    expect(edgePageView(options).zones.map((zone) => zone.zoneName)).toEqual(["example.com"]);

    // A new site brings in the zone closest to it, and only that one.
    domains = ["www.example.com", "crm.apps.example.com"];
    await reconcileCloudflareEdge(options, true);
    expect(touched()).toEqual(new Set([shop.id, sub.id]));
    expect(edgePageView(options).zones.map((zone) => `${zone.zoneName} ${zone.status}`)).toEqual(["apps.example.com synced", "example.com synced"]);
    expect(touched().has(other.id)).toBe(false);
  });

  test("a zone with only domains DNS did not keep before the update asks first, once", async () => {
    const env = makeEnv();
    const kept = env.cf.zone("example.com", env.agency);
    const child = env.cf.zone("apps.example.com", env.agency);
    let domains = ["example.com", "panel.example.com", "crm.apps.example.com"];
    const options = { ...env.options, domains: () => ({ sites: domains, others: [] }) };
    await env.connect();
    mkdirSync(options.paths!.stateDir!, { recursive: true });
    writeFileSync(join(options.paths!.stateDir!, "cloudflare-edge.json"), JSON.stringify({
      ...defaultEdgeConfig(), approved: true, approvedAt: "2026-11-27T12:00:00Z", approvedDigest: edgeDefaultsDigest(DEFAULT_EDGE_DEFAULTS),
      askFirst: ["panel.example.com", "crm.apps.example.com"],
    }), { mode: 0o600 });
    env.cf.calls.length = 0;
    const written = () => new Set(env.cf.writes().map(({ path }) => path.split("/")[2]));

    expect(await checkCloudflareEdge(options)).toMatchObject({ applied: 1, held: 1 });
    expect(written()).toEqual(new Set([kept.id]));
    expect(edgePageView(options).zones.map((zone) => `${zone.zoneName} ${zone.status}`)).toEqual(["apps.example.com needs_review", "example.com synced"]);
    expect(edgeActionNeeded(options).map(({ reason }) => reason).join()).toContain("apps.example.com has edge changes");
    // A new site in it does not answer for the ones that were there.
    domains = [...domains, "new.apps.example.com"];
    await checkCloudflareEdge(options);
    await checkCloudflareEdge(options);
    expect(written()).toEqual(new Set([kept.id]));

    const { review } = await reviewCloudflareEdgeZones([edgePageView(options).zones[0]!.zoneKey], options);
    await confirmCloudflareEdge(review!.token, options);
    expect(written()).toEqual(new Set([kept.id, child.id]));
    expect(await checkCloudflareEdge(options)).toMatchObject({ applied: 0, held: 0 });

    // Confirmed once is for good, also after its sites were gone for a while.
    const all = domains;
    domains = ["example.com"];
    await checkCloudflareEdge(options);
    domains = all;
    env.cf.settings.set(`${child.id}:ssl`, "full");
    expect(await checkCloudflareEdge(options)).toMatchObject({ applied: 1, held: 0 });

    // A site made since is covered as any new one.
    env.cf.zone("new.example", env.agency);
    domains = [...domains, "new.example"];
    expect(await checkCloudflareEdge(options)).toMatchObject({ applied: 1, held: 0 });
  });

  test("approving the defaults for all zones ends asking first", async () => {
    const env = makeEnv();
    env.cf.zone("example.com", env.agency);
    const options = { ...env.options, domains: () => ({ sites: ["example.com"], others: [] }) };
    await env.connect();
    mkdirSync(options.paths!.stateDir!, { recursive: true });
    writeFileSync(join(options.paths!.stateDir!, "cloudflare-edge.json"), JSON.stringify({
      ...defaultEdgeConfig(), approved: true, approvedAt: "2026-11-27T12:00:00Z", approvedDigest: edgeDefaultsDigest(DEFAULT_EDGE_DEFAULTS), askFirst: ["example.com"],
    }), { mode: 0o600 });
    expect(await checkCloudflareEdge(options)).toMatchObject({ applied: 0, held: 1 });
    const { review } = await saveCloudflareEdge({ defaults: { ...DEFAULT_EDGE_DEFAULTS, webmailFullSsl: true }, approve: true }, options);
    await confirmCloudflareEdge(review!.token, options);
    expect(readEdgeConfig(options)).toMatchObject({ approved: true });
    expect(readEdgeConfig(options)).toMatchObject({ askFirst: [], askZones: [] });
  });

  test.each(["still down", "back"])("a zone that asks first still does after a review that could not show it, its connection %s when confirmed", async (then) => {
    const env = makeEnv();
    const other = env.cf.account("Other");
    env.cf.token(TOKEN_2, { owner: "user", accounts: [other], policies: [policy(["Zone Read", "Zone Settings Write", "Config Settings Write", "Zone WAF Write", "API Tokens Read"], ALL_ZONES)] });
    env.cf.zone("example.com", env.agency);
    const ask = env.cf.zone("ask.example", other);
    const options = { ...env.options, domains: () => ({ sites: ["example.com", "ask.example"], others: [] }) };
    await env.connect();
    await env.connect(TOKEN_2, "Other");
    mkdirSync(options.paths!.stateDir!, { recursive: true });
    writeFileSync(join(options.paths!.stateDir!, "cloudflare-edge.json"), JSON.stringify({
      ...defaultEdgeConfig(), approved: true, approvedAt: "2026-11-27T12:00:00Z", approvedDigest: edgeDefaultsDigest(DEFAULT_EDGE_DEFAULTS), askFirst: ["ask.example"],
    }), { mode: 0o600 });
    expect(await checkCloudflareEdge(options)).toMatchObject({ applied: 1, held: 1 });
    const down: EdgeOptions = { ...options, fetch: (input, init) => new Headers(init?.headers).get("authorization")?.includes(TOKEN_2)
      ? Promise.reject(new Error("connection reset")) : env.cf.fetch(input, init) };
    const { review } = await saveCloudflareEdge({ defaults: { ...DEFAULT_EDGE_DEFAULTS, webmailFullSsl: true }, approve: true }, down);
    expect(review!.zones.map((zone) => zone.zoneName)).toEqual(["example.com"]);
    await confirmCloudflareEdge(review!.token, then === "back" ? options : down);
    env.cf.calls.length = 0;
    expect(await checkCloudflareEdge(options)).toMatchObject({ held: 1 });
    expect(env.cf.writes().filter(({ path }) => path.includes(ask.id))).toEqual([]);
  });

  test("a zone confirmed through one of two connections does not ask again when the other is back", async () => {
    const env = makeEnv();
    env.cf.token(TOKEN_2, { owner: "user", accounts: [env.agency], policies: [policy(["Zone Read", "Zone Settings Write", "Config Settings Write", "Zone WAF Write", "API Tokens Read"], ALL_ZONES)] });
    const zone = env.cf.zone("ask.example", env.agency);
    const options = { ...env.options, domains: () => ({ sites: ["ask.example"], others: [] }) };
    await env.connect();
    await env.connect(TOKEN_2, "Second");
    mkdirSync(options.paths!.stateDir!, { recursive: true });
    writeFileSync(join(options.paths!.stateDir!, "cloudflare-edge.json"), JSON.stringify({
      ...defaultEdgeConfig(), approved: true, approvedAt: "2026-11-27T12:00:00Z", approvedDigest: edgeDefaultsDigest(DEFAULT_EDGE_DEFAULTS), askFirst: ["ask.example"],
    }), { mode: 0o600 });
    expect(await checkCloudflareEdge(options)).toMatchObject({ applied: 0, held: 1 });
    const down: EdgeOptions = { ...options, fetch: (input, init) => new Headers(init?.headers).get("authorization")?.endsWith(TOKEN)
      ? Promise.reject(new Error("connection reset")) : env.cf.fetch(input, init) };
    const { review } = await saveCloudflareEdge({ defaults: { ...DEFAULT_EDGE_DEFAULTS, webmailFullSsl: true }, approve: true }, down);
    await confirmCloudflareEdge(review!.token, down);
    env.cf.settings.set(`${zone.id}:ssl`, "full");
    expect(await checkCloudflareEdge(options)).toMatchObject({ applied: 1, held: 0 });
  });

  test.each(["for a moment", "for good"])("a zone above is not taken for one whose connection cannot be read %s", async (time) => {
    const env = makeEnv();
    const other = env.cf.account("Other");
    env.cf.token(TOKEN_2, { owner: "user", accounts: [other], policies: [policy(["Zone Read", "Zone Settings Write", "Config Settings Write", "Zone WAF Write", "API Tokens Read"], { [`com.cloudflare.api.account.${other}`]: { "com.cloudflare.api.account.zone.*": "*" } })] });
    const parent = env.cf.zone("example.com", env.agency);
    env.cf.zone("apps.example.com", other);
    let domains = ["example.com", "crm.apps.example.com"];
    const options = { ...env.options, domains: () => ({ sites: domains, others: [] }) };
    await env.connect();
    await env.connect(TOKEN_2, "Other");
    const { review } = await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS, approve: true }, options);
    await confirmCloudflareEdge(review!.token, options);

    // The parent's own site goes, someone changes the parent, and the child's connection stops answering.
    domains = ["crm.apps.example.com"];
    env.cf.settings.set(`${parent.id}:ssl`, "full");
    const answer = () => time === "for good"
      ? Promise.resolve(Response.json({ success: false, errors: [{ code: 1000, message: "Invalid API Token" }], result: null }, { status: 401 }))
      : Promise.reject(new Error("connection reset"));
    const fetch: typeof options.fetch = (input, init) => new Headers(init?.headers).get("authorization")?.includes(TOKEN_2) ? answer() : env.cf.fetch(input, init);
    env.cf.calls.length = 0;
    await checkCloudflareEdge({ ...options, fetch });
    await checkCloudflareEdge({ ...options, fetch });
    expect(env.cf.writes()).toEqual([]);
    expect(edgePageView(options).zones.map((zone) => `${zone.zoneName} ${zone.status}`)).toEqual(["apps.example.com error"]);
  });

  test("a zone without a site any more keeps its rules and leaves the list, and is cleaned up once it has one again", async () => {
    const env = makeEnv();
    env.cf.zone("example.com", env.agency);
    const gone = env.cf.zone("gone.example", env.agency);
    let domains = ["example.com", "gone.example"];
    const options = { ...env.options, domains: () => ({ sites: domains, others: [] }) };
    await env.connect();
    const { review } = await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS, approve: true }, options);
    await confirmCloudflareEdge(review!.token, options);
    const file = () => JSON.parse(readFileSync(join(options.paths!.stateDir!, "cloudflare-edge-status.json"), "utf8"));
    expect(Object.keys(file().trackedManagedRules)).toContain(gone.id);

    // No domain at all is a panel being restored: everything stays as it was.
    domains = [];
    expect((await checkCloudflareEdge(options)).notice).not.toContain("applied");
    expect(edgePageView(options).zones.map((zone) => zone.zoneName)).toEqual(["example.com", "gone.example"]);
    expect(Object.keys(file().trackedManagedRules)).toContain(gone.id);

    domains = ["example.com"];
    env.cf.calls.length = 0;
    await checkCloudflareEdge(options);
    expect(env.cf.writes()).toEqual([]);
    expect(edgePageView(options).zones.map((zone) => zone.zoneName)).toEqual(["example.com"]);
    expect(Object.keys(file().trackedManagedRules)).toHaveLength(1);
    expect(file().leftRules).toEqual({ [gone.id]: ["acme"] });

    // Another rule remembered for it is not lost when one more is added.
    writeFileSync(join(options.paths!.stateDir!, "cloudflare-edge-status.json"), JSON.stringify({ ...file(), leftRules: { [gone.id]: ["skip"] }, trackedManagedRules: { ...file().trackedManagedRules, [gone.id]: ["acme"] } }), { mode: 0o600 });
    await checkCloudflareEdge(options);
    expect(file().leftRules[gone.id].sort()).toEqual(["acme", "skip"]);

    // The rule is turned off meanwhile; back with a site, the zone still has it and says so.
    const off = await saveCloudflareEdge({ defaults: { ...DEFAULT_EDGE_DEFAULTS, acmeFullSsl: false }, approve: true }, options);
    await confirmCloudflareEdge(off.review!.token, options);
    await checkCloudflareEdge(options);
    domains = ["example.com", "gone.example"];
    await checkCloudflareEdge(options);
    expect(edgePageView(options).zones.find((zone) => zone.zoneName === "gone.example")).toMatchObject({
      status: "needs_review", changes: [{ action: "delete", destructive: true }],
    });
    expect(file().leftRules).toBeUndefined();
  });

  test("a name held in two accounts leaves the list with its last site, also when a new site runs the check", async () => {
    const env = makeEnv();
    const second = env.cf.account("Second");
    env.cf.token(TOKEN_2, { owner: "user", accounts: [second], policies: [policy(["Zone Read", "Zone Settings Write", "Config Settings Write", "API Tokens Read"], ALL_ZONES)] });
    env.cf.zone("example.com", env.agency);
    env.cf.zone("twice.example", env.agency);
    env.cf.zone("twice.example", second);
    let domains = ["example.com", "twice.example"];
    const options = { ...env.options, domains: () => ({ sites: domains, others: [] }) };
    await env.connect();
    await env.connect(TOKEN_2, "Second");
    const { review } = await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS, approve: true }, options);
    await confirmCloudflareEdge(review!.token, options);
    expect(edgePageView(options).zones.map((zone) => `${zone.zoneName} ${zone.status}`)).toEqual(["example.com synced", "twice.example conflict"]);
    domains = ["example.com"];
    await checkCloudflareEdge(options, "New zone", true);
    expect(edgePageView(options).zones.map((zone) => zone.zoneName)).toEqual(["example.com"]);
  });

  test("a site counts for the longest zone that fits it alone, also while that is pending, as in DNS", async () => {
    const env = makeEnv();
    env.cf.zone("example.com", env.agency);
    env.cf.zone("apps.example.com", env.agency, "pending");
    const options = { ...env.options, domains: () => ({ sites: ["crm.apps.example.com"], others: [] }) };
    await env.connect();
    await checkCloudflareEdge(options);
    expect(edgePageView(options).zones.map((zone) => zone.zoneName)).toEqual(["apps.example.com"]);
  });

  test("a zone DNS kept does not start asking because CloudPanel listed no site for a while, and a row goes with its connection", async () => {
    const env = makeEnv();
    env.cf.zone("example.com", env.agency);
    let sites: string[] = [];
    const options = { ...env.options, domains: () => ({ sites, others: ["cp.example.com"] }) };
    await env.connect();
    mkdirSync(options.paths!.stateDir!, { recursive: true });
    const write = (name: string, value: unknown) => writeFileSync(join(options.paths!.stateDir!, name), JSON.stringify(value), { mode: 0o600 });
    write("cloudflare-edge.json", {
      ...defaultEdgeConfig(), approved: true, approvedAt: "2026-11-27T12:00:00Z", approvedDigest: edgeDefaultsDigest(DEFAULT_EDGE_DEFAULTS), askFirst: ["cp.example.com"],
    });
    await checkCloudflareEdge(options);
    const status = JSON.parse(readFileSync(join(options.paths!.stateDir!, "cloudflare-edge-status.json"), "utf8"));
    write("cloudflare-edge-status.json", { ...status, zones: [...status.zones, { ...status.zones[0], zoneName: "old.example", connectionId: "cf-gone", zoneKey: "cf-gone:x" }] });
    await checkCloudflareEdge(options);
    expect(edgePageView(options).zones.map((zone) => zone.zoneName)).toEqual(["example.com"]);
    sites = ["example.com"];
    expect(await checkCloudflareEdge(options)).toMatchObject({ applied: 1, held: 0 });
  });

  test("a chosen zone is still used through another connection that reaches it", async () => {
    const env = makeEnv();
    const zone = env.cf.zone("example.com", env.agency);
    await env.connect();
    mkdirSync(env.options.paths!.stateDir!, { recursive: true });
    writeFileSync(join(env.options.paths!.stateDir!, "cloudflare-edge.json"), JSON.stringify({
      ...defaultEdgeConfig(), zoneChoices: { "example.com": { connectionId: "cf-gone", zoneId: zone.id } },
    }), { mode: 0o600 });
    await checkCloudflareEdge(env.options);
    expect(edgePageView(env.options).zones.map((row) => `${row.zoneName} ${row.status}`)).toEqual(["example.com pending"]);
  });

  test("while CloudPanel lists no site, one of the other domains does not make the sites' zones count as left", async () => {
    const env = makeEnv();
    env.cf.zone("example.com", env.agency);
    env.cf.zone("panel.example", env.agency);
    let sites = ["www.example.com"];
    const options = { ...env.options, domains: () => ({ sites, others: ["cp.panel.example"] }) };
    await env.connect();
    const { review } = await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS, approve: true }, options);
    await confirmCloudflareEdge(review!.token, options);
    const file = () => JSON.parse(readFileSync(join(options.paths!.stateDir!, "cloudflare-edge-status.json"), "utf8"));
    const before = file().trackedManagedRules;
    expect(Object.keys(before)).toHaveLength(2);
    sites = [];
    writeFileSync(join(options.paths!.stateDir!, "cloudflare-edge-status.json"), JSON.stringify({ ...file(), cleanupKeys: ["webmail"] }), { mode: 0o600 });
    await checkCloudflareEdge(options);
    expect(Object.keys(file().trackedManagedRules)).toEqual(Object.keys(before));
    expect(file().leftRules).toBeUndefined();
    expect(file().cleanupKeys).toEqual(["webmail"]);
    expect(edgePageView(options).zones.map((zone) => zone.zoneName)).toEqual(["example.com", "panel.example"]);
  });

  test("a permission missing only on zones without a site here is not asked for", async () => {
    const env = makeEnv();
    const other = env.cf.account("Other");
    env.cf.zone("example.com", env.agency);
    env.cf.zone("other.example", other);
    env.cf.token(TOKEN_2, {
      owner: "user", accounts: [env.agency, other],
      policies: [
        policy(["Zone Read", "API Tokens Read"], ALL_ZONES),
        policy(["Zone Settings Write", "Config Settings Write"], { [`com.cloudflare.api.account.${env.agency}`]: ALL_ZONES }),
      ],
    });
    let sites = ["example.com"];
    const options = { ...env.options, domains: () => ({ sites, others: [] }) };
    await env.connect(TOKEN_2, "Partial");
    const { review } = await saveCloudflareEdge({ defaults: DEFAULT_EDGE_DEFAULTS, approve: true }, options);
    await confirmCloudflareEdge(review!.token, options);
    expect(edgeActionNeeded(options)).toEqual([]);
    sites = ["example.com", "other.example"];
    await checkCloudflareEdge(options);
    expect(edgeActionNeeded(options).map(({ reason }) => reason).join()).toContain("Partial's token lacks Zone Settings: Edit");
  });

  test("the domains are CloudPanel's sites and own domain and Redirects' sources, and an unreadable panel stops the check", async () => {
    const env = makeEnv();
    const panelDb = join(env.dir, "db.sq3");
    const db = new Database(panelDb);
    db.run("CREATE TABLE site (id INTEGER, domain_name TEXT, type TEXT)");
    db.run("INSERT INTO site VALUES (1, 'WWW.Example.com', 'php'), (2, 'not a host', 'php')");
    db.close();
    const policyFile = join(env.dir, "redirects.json");
    writeFileSync(policyFile, JSON.stringify({ redirects: [{ source: "old.example.org", target: "https://example.com" }] }), { mode: 0o600 });
    const redirects = { policyFile, standInsFile: join(env.dir, "none.json"), rootUid: uid };
    expect(serverDomains(panelDb, redirects, "panel.example.net")).toEqual({ sites: ["www.example.com"], others: ["old.example.org", "panel.example.net"] });

    env.cf.zone("example.com", env.agency);
    await env.connect();
    await expect(checkCloudflareEdge({ ...env.options, domains: () => serverDomains(join(env.dir, "missing.sq3"), redirects) })).rejects.toThrow();
  });
});

describe("Upgrade migration from DNS profile zone options", () => {
  function setupMigrationDir() {
    const dir = mkdtempSync(join(tmpdir(), "clp-edge-mig-"));
    dirs.push(dir);
    mkdirSync(join(dir, "dns"), { recursive: true });
    mkdirSync(join(dir, "cloudflare"), { recursive: true });
    const paths = {
      dnsPolicy: join(dir, "dns", "policy.json"),
      dnsConfig: join(dir, "dns.conf"),
      cloudflareStateDir: join(dir, "cloudflare"),
      firewallConfig: join(dir, "firewall.conf"),
      firewallPolicy: join(dir, "firewall", "policy.json"),
      firewallStateDir: join(dir, "firewall"),
      edgeConfig: join(dir, "firewall", "cloudflare-edge.json"),
      visitorIpState: join(dir, "firewall", "visitor-ip.json"),
      domains: () => ({ sites: ["example.com"], others: [] as string[] }),
      rootUid: uid,
    };
    return { dir, paths };
  }

  test("migrates active DNS zone options unapproved with a note, enables Firewall safely where DNS applied them, and rolls back cleanly", () => {
    const { paths } = setupMigrationDir();
    writeFileSync(paths.dnsConfig, "enabled\n");
    writeFileSync(join(paths.cloudflareStateDir, "connections.json"), JSON.stringify({
      version: 1, connections: [{ id: "cf-1111aaaa", label: "Agency" }],
    }), { mode: 0o600 });
    const legacyPolicy = `${JSON.stringify({
      version: 1,
      automatic: true,
      defaultProfileId: "web",
      assignments: { "example.com": "web-mailcow" },
      panelHost: "panel.example.com",
      profiles: [
        { id: "web", name: "Web", records: [], mailcow: false, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ["2001:db8::1", "203.0.113.7"] } },
        { id: "web-mailcow", name: "Web and Mailcow", records: [], mailcow: true, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: true, skipFirewallIps: ["203.0.113.7", "2001:db8::1"] } },
        { id: "unused", name: "Unused", records: [], mailcow: false, zone: { ssl: "flexible", alwaysHttps: false, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] } },
      ],
    }, null, 2)}\n`;
    writeFileSync(paths.dnsPolicy, legacyPolicy, { mode: 0o600 });

    expect(cloudflareEdgeMigrationPending(paths)).toBe(true);
    let enabled = false;
    const undo = migrateCloudflareEdgeFromDns(() => {
      enabled = true;
      writeFileSync(paths.firewallConfig, "enabled\n", { mode: 0o640 });
    }, paths);
    expect(undo).not.toBeNull();
    expect(enabled).toBe(true);
    expect(cloudflareEdgeMigrationPending(paths)).toBe(false);

    // Unused profile's flexible SSL did not pollute active consensus.
    const migrated = readEdgeConfig({ paths: { stateDir: paths.firewallStateDir, rootUid: uid } });
    // The profiles in use disagreed on webmail, so an administrator approves the result.
    expect(migrated.approved).toBe(false);
    expect(migrated.migrationNote).toContain("changes nothing until you approve them");
    expect(migrated.defaults).toEqual({
      ssl: "strict",
      alwaysHttps: true,
      acmeFullSsl: true,
      webmailFullSsl: true,
      skipFirewallIps: ["2001:db8::1", "203.0.113.7"],
    });

    // Newly auto-enabled Firewall writes visitor-ip.json as disabled so Nginx files stay untouched.
    expect(JSON.parse(readFileSync(paths.visitorIpState, "utf8"))).toEqual({ version: 1, enabled: false });

    // Legacy `zone` keys are stripped from dns/policy.json and second run is a no-op.
    const cleanedDns = JSON.parse(readFileSync(paths.dnsPolicy, "utf8"));
    expect(cleanedDns.profiles.every((p: Record<string, unknown>) => !Object.hasOwn(p, "zone"))).toBe(true);
    expect(migrateCloudflareEdgeFromDns(() => {}, paths)).toBeNull();

    // Rollback restores exact prior files and removes newly created state.
    undo!();
    expect(readFileSync(paths.dnsPolicy, "utf8")).toBe(legacyPolicy);
    expect(existsSync(paths.edgeConfig)).toBe(false);
    expect(existsSync(paths.firewallConfig)).toBe(false);
    expect(existsSync(paths.visitorIpState)).toBe(false);
  });

  test("a migration cut short before DNS's own copy is cleaned runs again and still enables Firewall", () => {
    const { paths } = setupMigrationDir();
    writeFileSync(paths.dnsConfig, "enabled\n");
    writeFileSync(join(paths.cloudflareStateDir, "connections.json"), JSON.stringify({
      version: 1, connections: [{ id: "cf-1111aaaa", label: "Agency" }],
    }), { mode: 0o600 });
    const legacy = JSON.stringify({
      version: 1, automatic: true, defaultProfileId: "web", assignments: {},
      profiles: [{ id: "web", name: "Web", records: [], mailcow: false, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: [] } }],
    });
    writeFileSync(paths.dnsPolicy, legacy, { mode: 0o600 });
    const seen: boolean[] = [];
    const enable = () => {
      seen.push(existsSync(paths.edgeConfig), readFileSync(paths.dnsPolicy, "utf8") === legacy);
      writeFileSync(paths.firewallConfig, "enabled\n", { mode: 0o640 });
    };
    migrateCloudflareEdgeFromDns(enable, paths);
    // Firewall is enabled while the DNS copy is still whole, and before Firewall has one of its own.
    expect(seen).toEqual([false, true]);

    // Killed right after enabling: the next repair finds Firewall enabled and moves the rest.
    writeFileSync(paths.dnsPolicy, legacy, { mode: 0o600 });
    rmSync(paths.edgeConfig);
    migrateCloudflareEdgeFromDns(() => { throw new Error("already enabled"); }, { ...paths, firewallWasEnabled: true });
    expect(readEdgeConfig({ paths: { stateDir: paths.firewallStateDir, rootUid: uid } }).defaults.ssl).toBe("strict");
    expect(cloudflareEdgeMigrationPending(paths)).toBe(false);
  });

  test("leaves disagreeing SSL/Always-HTTPS unset and unapproved with a migration note so live zones are never changed", () => {
    const { paths } = setupMigrationDir();
    writeFileSync(paths.dnsConfig, "enabled\n");
    writeFileSync(paths.firewallConfig, "enabled\n");
    writeFileSync(join(paths.cloudflareStateDir, "connections.json"), JSON.stringify({
      version: 1, connections: [{ id: "cf-1111aaaa", label: "Agency" }],
    }), { mode: 0o600 });
    writeFileSync(paths.dnsPolicy, JSON.stringify({
      version: 1,
      automatic: true,
      assignments: { "a.example": "strict-prof", "b.example": "full-prof" },
      profiles: [
        { id: "strict-prof", name: "Strict", records: [], mailcow: false, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: [] } },
        { id: "full-prof", name: "Full", records: [], mailcow: false, zone: { ssl: "full", alwaysHttps: false, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] } },
      ],
    }), { mode: 0o600 });

    const undo = migrateCloudflareEdgeFromDns(() => {}, { ...paths, firewallWasEnabled: true });
    expect(undo).not.toBeNull();
    const migrated = readEdgeConfig({ paths: { stateDir: paths.firewallStateDir, rootUid: uid } });
    expect(migrated.approved).toBe(false);
    expect(migrated.defaults.ssl).toBeNull();
    expect(migrated.defaults.alwaysHttps).toBeNull();
    expect(migrated.defaults.acmeFullSsl).toBe(true);
    expect(migrated.migrationNote).toContain("disagreed on SSL/TLS mode");
    expect(migrated.migrationNote).toContain("Always Use HTTPS");
  });

  test("treats unmanaged (null or omitted) SSL/Always-HTTPS beside a set profile as a disagreement and leaves unapproved", () => {
    const { paths } = setupMigrationDir();
    writeFileSync(paths.dnsConfig, "enabled\n");
    writeFileSync(paths.firewallConfig, "enabled\n");
    writeFileSync(join(paths.cloudflareStateDir, "connections.json"), JSON.stringify({
      version: 1, connections: [{ id: "cf-1111aaaa", label: "Agency" }],
    }), { mode: 0o600 });
    writeFileSync(paths.dnsPolicy, JSON.stringify({
      version: 1,
      automatic: true,
      assignments: { "a.example": "managed", "b.example": "unmanaged" },
      profiles: [
        { id: "managed", name: "Managed", records: [], mailcow: false, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: [] } },
        { id: "unmanaged", name: "Unmanaged", records: [], mailcow: false, zone: { ssl: null, acmeFullSsl: false, webmailFullSsl: false, skipFirewallIps: [] } },
      ],
    }), { mode: 0o600 });

    const undo = migrateCloudflareEdgeFromDns(() => {}, { ...paths, firewallWasEnabled: true });
    expect(undo).not.toBeNull();
    const migrated = readEdgeConfig({ paths: { stateDir: paths.firewallStateDir, rootUid: uid } });
    expect(migrated.approved).toBe(false);
    expect(migrated.defaults.ssl).toBeNull();
    expect(migrated.defaults.alwaysHttps).toBeNull();
    expect(migrated.migrationNote).toContain("Leave as it is");
    expect(migrated.migrationNote).toContain("SSL/TLS mode");
    expect(migrated.migrationNote).toContain("Always Use HTTPS");
  });

  test("refuses skipFirewallIps overflow above 20 without modifying dns/policy.json, while migrating 20", () => {
    const { paths } = setupMigrationDir();
    writeFileSync(paths.dnsConfig, "enabled\n");
    writeFileSync(join(paths.cloudflareStateDir, "connections.json"), JSON.stringify({
      version: 1, connections: [{ id: "cf-1111aaaa", label: "Agency" }],
    }), { mode: 0o600 });
    const ipsA = Array.from({ length: 11 }, (_, i) => `198.51.100.${i + 1}`);
    const ipsB = Array.from({ length: 11 }, (_, i) => `203.0.113.${i + 1}`);
    const overflowPolicy = JSON.stringify({
      version: 1,
      automatic: true,
      assignments: { "a.example": "p1", "b.example": "p2" },
      profiles: [
        { id: "p1", name: "P1", records: [], mailcow: false, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ipsA } },
        { id: "p2", name: "P2", records: [], mailcow: false, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ipsB } },
      ],
    });
    writeFileSync(paths.dnsPolicy, overflowPolicy, { mode: 0o600 });

    expect(() => migrateCloudflareEdgeFromDns(() => {}, paths)).toThrow("22 distinct WAF skip IPs");
    expect(readFileSync(paths.dnsPolicy, "utf8")).toBe(overflowPolicy);
    expect(existsSync(paths.edgeConfig)).toBe(false);

    // Trimming to 20 distinct IPs migrates, but the combined list of two different ones waits for approval.
    const exact20Policy = JSON.stringify({
      version: 1,
      automatic: true,
      assignments: { "a.example": "p1", "b.example": "p2" },
      profiles: [
        { id: "p1", name: "P1", records: [], mailcow: false, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ipsA.slice(0, 10) } },
        { id: "p2", name: "P2", records: [], mailcow: false, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ipsB.slice(0, 10) } },
      ],
    });
    writeFileSync(paths.dnsPolicy, exact20Policy, { mode: 0o600 });
    const undo = migrateCloudflareEdgeFromDns(() => {}, { ...paths, firewallWasEnabled: true });
    expect(undo).not.toBeNull();
    const migrated = readEdgeConfig({ paths: { stateDir: paths.firewallStateDir, rootUid: uid } });
    expect(migrated.defaults.skipFirewallIps).toHaveLength(20);
    expect(migrated.approved).toBe(false);
    expect(migrated.migrationNote).toContain("different WAF skip lists");
  });

  test("says when a WAF skip list was combined from profiles that listed different IPs, or none beside some", () => {
    const migrate = (lists: string[][]) => {
      const { paths } = setupMigrationDir();
      writeFileSync(paths.dnsConfig, "enabled\n");
      writeFileSync(paths.firewallConfig, "enabled\n");
      writeFileSync(join(paths.cloudflareStateDir, "connections.json"), JSON.stringify({
        version: 1, connections: [{ id: "cf-1111aaaa", label: "Agency" }],
      }), { mode: 0o600 });
      writeFileSync(paths.dnsPolicy, JSON.stringify({
        version: 1,
        automatic: true,
        assignments: Object.fromEntries(lists.map((_, i) => [`s${i}.example`, `p${i}`])),
        profiles: lists.map((skipFirewallIps, i) => ({
          id: `p${i}`, name: `P${i}`, records: [], mailcow: false,
          zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps },
        })),
      }), { mode: 0o600 });
      migrateCloudflareEdgeFromDns(() => {}, { ...paths, firewallWasEnabled: true });
      return readEdgeConfig({ paths: { stateDir: paths.firewallStateDir, rootUid: uid } });
    };
    const different = migrate([["203.0.113.7"], ["198.51.100.9"]]);
    expect(different.defaults.skipFirewallIps).toEqual(["198.51.100.9", "203.0.113.7"]);
    expect(different.migrationNote).toContain("different WAF skip lists");
    expect(migrate([["203.0.113.7"], []]).migrationNote).toContain("different WAF skip lists");
    const same = migrate([["203.0.113.7"], ["203.0.113.7"]]);
    expect(same.migrationNote).toBeNull();
    const spelled = migrate([["2001:db8::1"], ["2001:0DB8:0:0:0:0:0:1"]]);
    expect(spelled.migrationNote).toBeNull();
    expect(spelled.defaults.skipFirewallIps).toEqual(["2001:db8::1"]);
    expect(migrate([[], []]).migrationNote).toBeNull();
  });

  test("arrives approved where DNS was keeping one set of options, and notes the domains it did not write for", () => {
    const zone: EdgeDefaults = { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: [] };
    const plan = { profileId: "web", mode: "enforce", zone: { name: "example.com" }, problems: [] };
    const migrate = ({ policy = {}, plans = {}, domains = () => ({ sites: ["example.com"], others: [] }) }: {
      policy?: Record<string, unknown>; plans?: Record<string, unknown>; domains?: () => ServerDomains;
    } = {}) => {
      const { paths } = setupMigrationDir();
      writeFileSync(paths.dnsConfig, "enabled\n");
      writeFileSync(paths.firewallConfig, "enabled\n");
      writeFileSync(join(paths.cloudflareStateDir, "connections.json"), JSON.stringify({
        version: 1, connections: [{ id: "cf-1111aaaa", label: "Agency" }],
      }), { mode: 0o600 });
      writeFileSync(paths.dnsPolicy, JSON.stringify({
        version: 1, automatic: true, held: [], assignments: { "example.com": "web" },
        redirects: [{ source: "old.example.org", target: "https://example.com", profileId: "web" }],
        zoneChoices: { "example.com": { connectionId: "cf-1111aaaa", zoneId: "a".repeat(32) } },
        profiles: [{ id: "web", name: "Web", records: [], mailcow: false, zone }], ...policy,
      }), { mode: 0o600 });
      writeFileSync(join(paths.dnsPolicy, "..", "status.json"), JSON.stringify({ plans: { "example.com": plan, "old.example.org": plan, ...plans } }), { mode: 0o600 });
      migrateCloudflareEdgeFromDns(() => {}, { ...paths, domains, firewallWasEnabled: true });
      const options = { paths: { stateDir: paths.firewallStateDir, rootUid: uid } };
      const { approved, migrationNote, defaults, askFirst, zoneChoices } = readEdgeConfig(options);
      expect(zoneChoices).toEqual({ "example.com": { connectionId: "cf-1111aaaa", zoneId: "a".repeat(32) } });
      return { approved, active: edgePageView(options).approved, migrationNote, defaults, askFirst };
    };
    const kept = { approved: true, active: true, migrationNote: null, defaults: zone };
    expect(migrate()).toEqual({ ...kept, askFirst: undefined });
    expect(migrate({ domains: () => ({ sites: ["example.com"], others: ["panel.example.com"] }) })).toEqual({ ...kept, askFirst: ["panel.example.com"] });
    // What stopped DNS from writing for a domain at its last check.
    for (const stopped of [null, { ...plan, profileId: null }, { ...plan, held: true }, { ...plan, problems: ["Two profiles disagree"] }, { ...plan, zone: null }, { ...plan, mode: "report" }]) {
      expect(migrate({ plans: { "old.example.org": stopped } })).toEqual({ ...kept, askFirst: ["old.example.org"] });
    }
    const waits = { approved: false, active: false, migrationNote: expect.stringContaining("changes nothing until you approve them"), askFirst: undefined };
    expect(migrate({ domains: () => { throw new Error("the panel database cannot be read"); } })).toMatchObject(waits);
    expect(migrate({ domains: () => ({ sites: [], others: ["old.example.org"] }) })).toMatchObject(waits);
    expect(migrate({ policy: { automatic: false } })).toMatchObject(waits);
    const profiles = [{ id: "web", name: "Web", records: [], mailcow: false, zone }, { id: "mail", name: "Mail", records: [], mailcow: true, zone: { ...zone, webmailFullSsl: true } }];
    expect(migrate({ policy: { profiles, assignments: { "example.com": "mail" } } })).toMatchObject({
      ...waits, migrationNote: expect.stringContaining("Full SSL for webmail hosts was not on in every DNS profile"),
    });
  });

  test("does not approve migrated defaults when DNS was disabled even if policy.json had automatic: true", () => {
    const { paths } = setupMigrationDir();
    // DNS config intentionally absent (DNS disabled), Firewall already enabled.
    writeFileSync(paths.firewallConfig, "enabled\n");
    writeFileSync(join(paths.cloudflareStateDir, "connections.json"), JSON.stringify({
      version: 1, connections: [{ id: "cf-1111aaaa", label: "Agency" }],
    }), { mode: 0o600 });
    writeFileSync(paths.dnsPolicy, JSON.stringify({
      version: 1,
      automatic: true,
      defaultProfileId: "web",
      assignments: { "example.com": "web" },
      profiles: [
        { id: "web", name: "Web", records: [], mailcow: false, zone: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ["203.0.113.7"] } },
      ],
    }), { mode: 0o600 });

    const undo = migrateCloudflareEdgeFromDns(() => {}, { ...paths, firewallWasEnabled: true });
    expect(undo).not.toBeNull();
    const migrated = readEdgeConfig({ paths: { stateDir: paths.firewallStateDir, rootUid: uid } });
    expect(migrated.approved).toBe(false);
    expect(migrated.defaults.ssl).toBe("strict");
    expect(migrated.defaults.skipFirewallIps).toEqual(["203.0.113.7"]);
  });

  test("migrates active v2 assignments, redirects, and split v1->v2 redirect zone options without false disagreement", () => {
    const { paths } = setupMigrationDir();
    writeFileSync(paths.dnsConfig, "enabled\n");
    writeFileSync(paths.firewallConfig, "enabled\n");
    writeFileSync(join(paths.cloudflareStateDir, "connections.json"), JSON.stringify({
      version: 1, connections: [{ id: "cf-1111aaaa", label: "Agency" }],
    }), { mode: 0o600 });

    // v2 policy where an active site combines a legacy-zone HTTP profile with a new zone-less Mail profile,
    // and the redirect's domain has a split Mail profile carrying legacy `ssl: "full"`; the v1 redirect DNS's save
    // kept for Redirects still names its v1 profile. DNS's v2 save writes `zone` only from v1 profiles in use,
    // so the unused `web` profile has none.
    writeFileSync(paths.dnsPolicy, JSON.stringify({
      version: 2,
      automatic: true,
      defaultHttpProfileId: null,
      defaultMailProfileId: null,
      assignments: { "site.example.com": { http: "custom-http", mail: "google" }, "old.example.org": { http: null, mail: "redirect-mail" } },
      redirects: [{ source: "old.example.org", target: "https://site.example.com", status: 301, keepPath: true, keepQuery: true, profileId: "redirect" }],
      profiles: [
        { id: "web", name: "Web", role: "http", records: [], mailcow: false },
        { id: "custom-http", name: "Custom HTTP", role: "http", records: [], mailcow: false, zone: { ssl: "full", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: ["203.0.113.7"] } },
        { id: "redirect-mail", name: "Redirect Mail", role: "mail", records: [], mailcow: false, zone: { ssl: "full", alwaysHttps: true, acmeFullSsl: false, webmailFullSsl: true, skipFirewallIps: ["203.0.113.7"] } },
        { id: "google", name: "Google Workspace", role: "mail", records: [], mailcow: false },
      ],
    }), { mode: 0o600 });

    const undo = migrateCloudflareEdgeFromDns(() => {}, { ...paths, firewallWasEnabled: true });
    expect(undo).not.toBeNull();
    const migrated = readEdgeConfig({ paths: { stateDir: paths.firewallStateDir, rootUid: uid } });
    expect(migrated.approved).toBe(false);
    expect(migrated.migrationNote).not.toContain("disagreed");
    expect(migrated.defaults).toEqual({
      ssl: "full",
      alwaysHttps: true,
      acmeFullSsl: true,
      webmailFullSsl: true,
      skipFirewallIps: ["203.0.113.7"],
    });
  });

  test("refuses untrusted symlinked dns/policy.json without touching Firewall state", () => {
    const { dir, paths } = setupMigrationDir();
    const target = join(dir, "real.json");
    writeFileSync(target, JSON.stringify({ version: 1, profiles: [{ id: "web", zone: { ssl: "strict" } }] }), { mode: 0o600 });
    symlinkSync(target, paths.dnsPolicy);
    expect(() => migrateCloudflareEdgeFromDns(() => {}, paths)).toThrow("were not moved to Firewall");
    expect(existsSync(paths.edgeConfig)).toBe(false);
  });
});

test("coming back from Edit token checks the zones and reads Panel access anew, also when that check fails", async () => {
  const source = readFileSync(join(import.meta.dir, "../addons/firewall/app/views.client.js"), "utf8");
  const calls: string[] = [];
  let refuse = false;
  const card = { hasAttribute: () => true, querySelector: () => null };
  const elements: Record<string, object> = { "panel-gate-card": card, "clp-content": {} };
  const page = new Function("call", "notify", "clearNotice", "repaintView", "CLP_ROOT", "document",
    `function paintFleetSelection() {}\n${source}\nreturn { loadPanelGate, fwTokenCheck };`)(
    async (path: string) => {
      calls.push(path);
      if (refuse && path === "/api/edge/check") throw new Error("busy");
      return { html: "<div></div>", data: { notice: "Checked." } };
    },
    (message: string) => { calls.push(message); }, () => {}, () => { calls.push("painted"); },
    { getElementById: (id: string) => elements[id] ?? null, querySelector: () => null, querySelectorAll: () => [] },
    { readyState: "loading", addEventListener() {} },
  ) as { loadPanelGate: () => Promise<void>; fwTokenCheck: () => { read: () => Promise<{ failure: Error | null }>; paint: (reply: object) => void } };
  await page.loadPanelGate();
  // Read a moment ago, so a repaint alone asks nothing of Cloudflare.
  calls.length = 0;
  await page.loadPanelGate();
  expect(calls).toEqual([]);
  for (refuse of [false, true]) {
    const check = page.fwTokenCheck();
    const reply = await check.read();
    expect(reply.failure?.message).toBe(refuse ? "busy" : undefined);
    expect(calls.splice(0)).toEqual(["/api/edge/check", "/api/sites"]);
    check.paint(reply);
    await Bun.sleep(0);
    expect(calls.splice(0)).toEqual(["painted", "/api/panel-gate"]);
  }
});
