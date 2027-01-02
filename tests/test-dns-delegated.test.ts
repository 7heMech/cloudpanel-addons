import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_VERIFICATION_TXT_RECORDS, isSafeVerificationTxtRecord, parseVerificationTxtInput,
} from "../addons/dns/verification-txt";
import { siteView } from "../addons/dns/app/site-view";
import { executeDnsAction, type DnsReply, type SiteDnsDetail } from "../addons/dns/action";
import { sslLockPath } from "../addons/dns/shared-certificates";
import { withFileLock } from "../lib/file-lock";
import { writeAccessPolicy } from "../lib/delegated-access";
import { levels } from "./fixtures/access-policy";
import { readState, writeState } from "../lib/root-state";
import { seededPolicy } from "../addons/dns/presets";
import type { ApiFetch } from "../lib/provider-http";
import { FakeCloudflare, FakeMailcow, MAILCOW_KEY, policy, routed } from "./fixtures/dns-api";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(`${tmpdir()}/${prefix}`);
  dirs.push(dir);
  return dir;
}

const uid = () => (typeof process.getuid === "function" ? process.getuid() : 0);

describe("verification TXT validation and blocklists", () => {
  test("accepts apex and safe subdomain verification TXT records", () => {
    expect(parseVerificationTxtInput("example.com", "", "google-site-verification=abc123")).toEqual({
      name: "example.com",
      content: "google-site-verification=abc123",
    });
    expect(parseVerificationTxtInput("example.com", "@", "apple-domain-verification=xyz")).toEqual({
      name: "example.com",
      content: "apple-domain-verification=xyz",
    });
    expect(parseVerificationTxtInput("example.com", "_verify", "token=999")).toEqual({
      name: "_verify.example.com",
      content: "token=999",
    });
    expect(parseVerificationTxtInput("example.com", "_github-pages.example.com.", "sha256-test")).toEqual({
      name: "_github-pages.example.com",
      content: "sha256-test",
    });
  });

  test("rejects reserved labels, mail-auth values, wildcards, and out-of-domain hosts", () => {
    for (const badName of ["_acme-challenge", "_dmarc", "default._domainkey", "_mta-sts", "_smtp._tls", "_bimi", "*.example.com", "other.org", "a.b.c.d.e"]) {
      expect(() => parseVerificationTxtInput("example.com", badName, "verify=1")).toThrow();
    }
    for (const badContent of ["", "v=spf1 include:_spf.google.com ~all", "v=DMARC1; p=reject", "v=DKIM1; k=rsa; p=abc", "v=STSv1; id=123", "v=TLSRPTv1; rua=mailto:a@b", "v=BIMI1; l=https://a", "line1\nline2", "a".repeat(513)]) {
      expect(() => parseVerificationTxtInput("example.com", "", badContent)).toThrow();
    }
    expect(isSafeVerificationTxtRecord({ type: "TXT", name: "_dmarc.example.com", content: "verify=1" }, "example.com")).toBe(false);
    expect(isSafeVerificationTxtRecord({ type: "TXT", name: "example.com", content: "v=spf1 ~all" }, "example.com")).toBe(false);
    expect(isSafeVerificationTxtRecord({ type: "A", name: "example.com", content: "203.0.113.10" }, "example.com")).toBe(false);
    expect(isSafeVerificationTxtRecord({ type: "TXT", name: "example.com", content: "google-site-verification=ok" }, "example.com")).toBe(true);
  });
});

interface FakeRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied?: boolean;
  priority?: number;
}

function dnsFixture(tweak?: (policy: ReturnType<typeof seededPolicy>, db: Database) => void) {
  const dir = tempDir("dns-delegated-");
  const stateDir = join(dir, "dns");
  const cfDir = join(dir, "cloudflare");
  const accessFile = join(dir, "manager/access.json");
  const dbPath = join(dir, "panel.sqlite");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(cfDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  chmodSync(cfDir, 0o700);

  const db = new Database(dbPath);
  db.run(`
    CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER);
    CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, created_at TEXT, certificate_id INTEGER);
    CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER);
    CREATE TABLE certificate (id INTEGER PRIMARY KEY, type INTEGER, default_certificate INTEGER);
  `);
  db.run("INSERT INTO user VALUES (1, 'admin', 'ROLE_ADMIN', 1)");
  db.run("INSERT INTO user VALUES (2, 'claire', 'ROLE_SITE_MANAGER', 1)");
  db.run("INSERT INTO user VALUES (3, 'bob', 'ROLE_USER', 1)");
  db.run("INSERT INTO site VALUES (10, 'alpha.example.com', 'php', 'alpha', '2026-01-01 00:00:00', 1)");
  db.run("INSERT INTO site VALUES (11, 'beta.example.com', 'php', 'beta', '2026-01-01 00:00:00', 2)");
  db.run("INSERT INTO user_sites VALUES (3, 10)");
  // alpha has self-signed cert (type = 1), beta has Let's Encrypt cert (type = 2).
  db.run("INSERT INTO certificate VALUES (1, 1, 1)");
  db.run("INSERT INTO certificate VALUES (2, 2, 1)");

  const policy = seededPolicy();
  policy.automatic = true;
  policy.assignments["alpha.example.com"] = { http: "web", mail: "google" };
  policy.assignments["beta.example.com"] = { http: "web", mail: null };
  policy.domains = ["dnsonly.example.com"];
  policy.assignments["dnsonly.example.com"] = { http: null, mail: "google" };
  policy.panelHost = "panel.example.com";
  tweak?.(policy, db);
  db.close();
  writeState(join(stateDir, "policy.json"), policy, uid());
  writeState(join(cfDir, "connections.json"), {
    version: 1,
    connections: [{ id: "cf-1", label: "Agency Secret Label" }],
  }, uid());
  writeState(join(cfDir, "secrets.json"), {
    version: 1,
    tokens: { "cf-1": "cf-secret-token-value" },
  }, uid());

  writeAccessPolicy({
    version: 1,
    roles: {
      ROLE_SITE_MANAGER: levels({ dns: "write", git: "write", instatic: "write" }),
      ROLE_USER: levels({ dns: "read" }),
    },
    users: {},
  }, { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });

  const hexId = (n: number) => n.toString(16).padStart(32, "0");
  const zoneId = "1".repeat(32);
  let nextId = 100;
  const records: FakeRecord[] = [
    { id: hexId(1), type: "A", name: "alpha.example.com", content: "203.0.113.10", ttl: 1, proxied: true },
    { id: hexId(2), type: "TXT", name: "alpha.example.com", content: "v=spf1 include:_spf.google.com ~all", ttl: 300 },
    { id: hexId(3), type: "TXT", name: "alpha.example.com", content: "google-site-verification=existing", ttl: 300 },
    { id: hexId(4), type: "A", name: "beta.example.com", content: "203.0.113.10", ttl: 1, proxied: true },
  ];

  const fetch: ApiFetch = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const u = new URL(url);
    if (u.pathname.endsWith("/user/tokens/verify") && method === "GET") {
      return new Response(JSON.stringify({ success: true, result: { id: "9".repeat(32), status: "active" } }));
    }
    if (u.pathname.endsWith("/accounts") && method === "GET") {
      return new Response(JSON.stringify({
        success: true,
        result: [{ id: "a".repeat(32), name: "Secret Account Name" }],
        result_info: { page: 1, total_pages: 1, total_count: 1 },
      }));
    }
    if (u.pathname.endsWith("/zones") && method === "GET") {
      return new Response(JSON.stringify({
        success: true,
        result: [{
          id: zoneId,
          name: "example.com",
          status: "active",
          name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
          account: { id: "a".repeat(32), name: "Secret Account Name" },
        }],
        result_info: { page: 1, total_pages: 1, total_count: 1 },
      }));
    }
    if (u.pathname.endsWith(`/zones/${zoneId}/dns_records`) && method === "GET") {
      return new Response(JSON.stringify({
        success: true,
        result: records.map((r) => ({ ...r, content: r.type === "TXT" ? `"${r.content}"` : r.content })),
        result_info: { page: 1, total_pages: 1, total_count: records.length },
      }));
    }
    if (u.pathname.endsWith(`/zones/${zoneId}/dns_records`) && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const content = String(body.content ?? "").replace(/^"|"$/g, "");
      const rec: FakeRecord = {
        id: hexId(++nextId),
        type: String(body.type),
        name: String(body.name),
        content,
        ttl: Number(body.ttl ?? 300),
        ...(typeof body.proxied === "boolean" ? { proxied: body.proxied } : {}),
        ...(typeof body.priority === "number" ? { priority: body.priority } : {}),
      };
      records.push(rec);
      return new Response(JSON.stringify({
        success: true,
        result: { ...rec, content: rec.type === "TXT" ? `"${rec.content}"` : rec.content },
      }));
    }
    const del = u.pathname.match(new RegExp(`/zones/${zoneId}/dns_records/([^/]+)$`));
    if (del && method === "DELETE") {
      const idx = records.findIndex((r) => r.id === del[1]);
      if (idx !== -1) records.splice(idx, 1);
      return new Response(JSON.stringify({ success: true, result: { id: del[1] } }));
    }
    if (del && (method === "PUT" || method === "PATCH")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const idx = records.findIndex((r) => r.id === del[1]);
      if (idx !== -1) {
        const prev = records[idx]!;
        records[idx] = {
          ...prev,
          content: body.content !== undefined ? String(body.content).replace(/^"|"$/g, "") : prev.content,
          ttl: body.ttl !== undefined ? Number(body.ttl) : prev.ttl,
          ...(typeof body.proxied === "boolean" ? { proxied: body.proxied } : {}),
          ...(typeof body.priority === "number" ? { priority: body.priority } : {}),
        };
        const updated = records[idx]!;
        return new Response(JSON.stringify({
          success: true,
          result: { ...updated, content: updated.type === "TXT" ? `"${updated.content}"` : updated.content },
        }));
      }
      return new Response(JSON.stringify({ success: false, errors: [{ message: "not found" }] }), { status: 404 });
    }
    return new Response(JSON.stringify({ success: false, errors: [{ message: `unhandled ${method} ${u.pathname}` }] }), { status: 404 });
  };

  const issued: string[] = [];
  const options = {
    emitReply: false,
    processUid: 0,
    fetch,
    addresses: () => ({ ipv4: "203.0.113.10", ipv6: "" }),
    issue: async (domain: string) => {
      issued.push(domain);
      const dbUp = new Database(dbPath);
      dbUp.run("UPDATE certificate SET type = 2 WHERE id = (SELECT certificate_id FROM site WHERE domain_name = ?)", [domain]);
      dbUp.close();
      return true;
    },
    paths: {
      configFile: join(dir, "dns.conf"),
      panelDb: dbPath,
      stateDir,
      cloudflareDir: cfDir,
      cloudflareLockFile: join(dir, "cf.lock"),
      smtpConfig: join(dir, "smtp.json"),
      lockFile: join(dir, "dns.lock"),
      nginxVhostDir: join(dir, "vhosts"),
      tempDir: dir,
      accessFile,
      rootUid: uid(),
    },
  };
  writeFileSync(options.paths.configFile, "enabled=1\n");

  return { dir, accessFile, records, issued, options, stateDir, dbPath };
}

describe("delegated DNS root actions", () => {
  test("site-detail returns HTTP/Mail roles, sanitized records, and refuses unowned, DNS-only, and panel hostnames", async () => {
    const f = dnsFixture();
    const detail = await executeDnsAction(["site-detail", "--domain=alpha.example.com", "--as-user=bob"], f.options) as SiteDnsDetail;
    expect(detail.domain).toBe("alpha.example.com");
    expect(detail.httpRole).toBe("Web");
    expect(detail.mailRole).toBe("Google Workspace");
    expect(detail.ssl.installed).toBe(false);
    expect(detail.ssl.canRetry).toBe(false); // pending DNS changes must be synced first
    expect(detail.verificationTxt.map((t) => t.content)).toEqual(["google-site-verification=existing"]);
    // Never leaks Cloudflare connection label, account name, token, or sibling site records.
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("Agency Secret Label");
    expect(serialized).not.toContain("Secret Account Name");
    expect(serialized).not.toContain("cf-secret-token-value");
    expect(serialized).not.toContain("beta.example.com");

    // bob does not own beta.example.com.
    await expect(executeDnsAction(["site-detail", "--domain=beta.example.com", "--as-user=bob"], f.options))
      .rejects.toThrow(/not one of yours/);
    // Read-only bob cannot invoke write verbs.
    await expect(executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=bob"], f.options))
      .rejects.toThrow(/access denied/);
    // DNS-only domain and panel hostname are refused even for Site Manager claire.
    await expect(executeDnsAction(["site-detail", "--domain=dnsonly.example.com", "--as-user=claire"], f.options))
      .rejects.toThrow(/CloudPanel has no site|not a CloudPanel site|not one of yours/);
    await expect(executeDnsAction(["site-detail", "--domain=panel.example.com", "--as-user=claire"], f.options))
      .rejects.toThrow(/panel hostname/);
  });

  test("site-txt-add / site-txt-delete enforce validation, profile protection, cap, and change-log attribution", async () => {
    const f = dnsFixture();
    // Grant bob Site Write on DNS.
    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ dns: "write", git: "write", instatic: "write" }),
        ROLE_USER: levels({ dns: "write" }),
      },
      users: {},
    }, { file: f.accessFile, lockFile: join(f.dir, "access.lock"), rootUid: uid(), serviceGid: null });

    const added = await executeDnsAction(
      ["site-txt-add", "--domain=alpha.example.com", "--as-user=bob"],
      { ...f.options, input: JSON.stringify({ name: "_verify", content: "stripe-verification=abc" }) },
    ) as { detail: SiteDnsDetail; notice: string };
    expect(added.detail.verificationTxt.some((t) => t.name === "_verify.alpha.example.com" && t.content === "stripe-verification=abc")).toBe(true);

    // Deleting a mail-auth/profile TXT (id=2) is refused.
    await expect(executeDnsAction(
      ["site-txt-delete", "--domain=alpha.example.com", "--as-user=bob"],
      { ...f.options, input: JSON.stringify({ id: "2".padStart(32, "0") }) },
    )).rejects.toThrow(/cannot be deleted as a verification TXT record/);

    // Deleting the newly added verification TXT succeeds.
    const addedId = added.detail.verificationTxt.find((t) => t.name === "_verify.alpha.example.com")!.id;
    const removed = await executeDnsAction(
      ["site-txt-delete", "--domain=alpha.example.com", "--as-user=bob"],
      { ...f.options, input: JSON.stringify({ id: addedId }) },
    ) as { detail: SiteDnsDetail };
    expect(removed.detail.verificationTxt.some((t) => t.id === addedId)).toBe(false);

    // Per-site cap of 20 verification TXT records is enforced.
    for (let i = 0; i < MAX_VERIFICATION_TXT_RECORDS; i++) {
      f.records.push({ id: (200 + i).toString(16).padStart(32, "0"), type: "TXT", name: `_v${i}.alpha.example.com`, content: `verify=${i}`, ttl: 300 });
    }
    await expect(executeDnsAction(
      ["site-txt-add", "--domain=alpha.example.com", "--as-user=bob"],
      { ...f.options, input: JSON.stringify({ name: "_extra", content: "verify=overflow" }) },
    )).rejects.toThrow(/At most 20/);

    // Change log records delegated:bob attribution.
    const state = await executeDnsAction(["list"], f.options) as { log: Array<{ cause: string }> };
    expect(state.log.some((entry) => entry.cause === "delegated:bob")).toBe(true);
  });

  test("site-sync brings a site into sync and site-retry-ssl issues Let's Encrypt only on self-signed sites", async () => {
    const f = dnsFixture();
    // Sync alpha first as Site Manager claire so DNS is ready for Let's Encrypt.
    const synced = await executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=claire"], f.options) as { detail: SiteDnsDetail };
    expect(synced.detail.ready).toBe(true);
    expect(synced.detail.ssl.canRetry).toBe(true);
    await leftToCloudPanel(f);

    // alpha has self-signed cert -> Site Manager claire can retry SSL.
    const retried = await executeDnsAction(["site-retry-ssl", "--domain=alpha.example.com", "--as-user=claire"], f.options) as { notice: string; detail: SiteDnsDetail };
    expect(retried.notice).toContain("Let's Encrypt");
    expect(retried.detail.ssl.installed).toBe(true);
    expect(f.issued).toEqual(["alpha.example.com"]);

    // beta already has a non-self-signed certificate -> refused!
    await expect(executeDnsAction(["site-retry-ssl", "--domain=beta.example.com", "--as-user=claire"], f.options))
      .rejects.toThrow(/already has a certificate installed/);
  });
});

/**
 * The zone as one whose token may not write, whose sites have CloudPanel's own
 * method. Read by a check, which finds alpha's records already there.
 */
async function leftToCloudPanel(f: ReturnType<typeof dnsFixture>): Promise<void> {
  const write = f.options.fetch;
  f.options.fetch = async (url, init) => new URL(url).pathname.endsWith(`/user/tokens/${"9".repeat(32)}`)
    ? Response.json({ success: true, result: { id: "9".repeat(32), status: "active", policies: [policy(["Zone Read", "DNS Read"], { "com.cloudflare.api.account.zone.*": "*" })] } })
    : write(url, init);
  await executeDnsAction(["reconcile"], f.options);
}

const SITE_MANAGER_WRITE_USER_WRITE = {
  version: 1 as const,
  roles: {
    ROLE_SITE_MANAGER: levels({ dns: "write", git: "write", instatic: "write" }),
    ROLE_USER: levels({ dns: "write" }),
  },
  users: {},
} as const;

function grantWrite(f: ReturnType<typeof dnsFixture>): void {
  writeAccessPolicy(SITE_MANAGER_WRITE_USER_WRITE as never, {
    file: f.accessFile, lockFile: join(f.dir, "access.lock"), rootUid: uid(), serviceGid: null,
  });
}

function counting(f: ReturnType<typeof dnsFixture>): { options: typeof f.options; calls: () => number } {
  let calls = 0;
  const fetch: ApiFetch = (url, init) => {
    calls++;
    return f.options.fetch(url, init);
  };
  return { options: { ...f.options, fetch }, calls: () => calls };
}

/** Fails every write the provider is asked for, with detail a delegated caller must never see. */
function failingWrites(f: ReturnType<typeof dnsFixture>): typeof f.options {
  const fetch: ApiFetch = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      return new Response(JSON.stringify({ success: false, errors: [{ code: 9999, message: "secret upstream detail zone 1111" }] }), { status: 500 });
    }
    return f.options.fetch(url, init);
  };
  return { ...f.options, fetch };
}

describe("delegated DNS review regressions", () => {
  test("an unmanaged apex site shows only its own name and www, never sibling, panel, or internal records", async () => {
    const f = dnsFixture((_policy, db) => {
      db.run("INSERT INTO site VALUES (12, 'example.com', 'php', 'apex', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO site VALUES (13, 'tenant.example.com', 'php', 'tenant', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO user_sites VALUES (3, 12)");
    });
    f.records.push(
      { id: "e".repeat(31) + "1", type: "A", name: "example.com", content: "203.0.113.10", ttl: 1, proxied: true },
      { id: "e".repeat(31) + "2", type: "CNAME", name: "www.example.com", content: "example.com", ttl: 1, proxied: true },
      { id: "e".repeat(31) + "3", type: "A", name: "tenant.example.com", content: "198.51.100.7", ttl: 1, proxied: false },
      { id: "e".repeat(31) + "4", type: "A", name: "panel.example.com", content: "198.51.100.8", ttl: 1, proxied: false },
      { id: "e".repeat(31) + "5", type: "A", name: "vpn.example.com", content: "10.0.0.5", ttl: 300, proxied: false },
      { id: "e".repeat(31) + "6", type: "A", name: "db.example.com", content: "10.0.0.6", ttl: 300, proxied: false },
      { id: "e".repeat(31) + "7", type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=reject", ttl: 300 },
    );
    const detail = await executeDnsAction(["site-detail", "--domain=example.com", "--as-user=bob"], f.options) as SiteDnsDetail;
    expect(detail.managed).toBe(false);
    expect(detail.records.map((r) => r.name).sort()).toEqual(["example.com", "www.example.com"]);
    const serialized = JSON.stringify(detail);
    for (const leak of ["tenant.example.com", "panel.example.com", "vpn.example.com", "db.example.com", "_dmarc", "alpha.example.com", "10.0.0.5"]) {
      expect(serialized).not.toContain(leak);
    }
    // Active zones still report their nameservers.
    expect(detail.zone?.nameServers).toEqual(["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]);
  });

  test("site-detail --cached reads no provider, and a delegated wildcard note never names another record", async () => {
    const f = dnsFixture();
    const plan = {
      domain: "alpha.example.com", httpProfileId: "web", mailProfileId: "google", mode: "enforce",
      zone: { id: "1".repeat(32), name: "example.com", status: "active", nameServers: ["ada.ns.cloudflare.com"], provider: "cloudflare" },
      changes: [], problems: [], zoneChoices: [], certificateNames: ["alpha.example.com"],
      wildcardBlocked: "*.example.com does not match alpha.example.com while secret.tenant.example.com exists, so explicit records are needed",
    };
    writeState(join(f.stateDir, "status.json"), {
      checkedAt: null, connections: [], plans: { "alpha.example.com": plan }, backoff: { cloudflare: 0, mailcow: 0, powerdns: 0 },
    }, uid());
    const counted = counting(f);
    const cached = await executeDnsAction(["site-detail", "--domain=alpha.example.com", "--as-user=bob", "--cached"], counted.options) as SiteDnsDetail;
    expect(counted.calls()).toBe(0);
    expect(cached.liveRead).toBe(false);
    expect(cached.wildcardBlocked).toBe("Another DNS record prevents wildcard coverage; explicit records are used for this site.");
    const admin = await executeDnsAction(["site-detail", "--domain=alpha.example.com", "--cached"], counted.options) as SiteDnsDetail;
    expect(admin.wildcardBlocked).toContain("secret.tenant.example.com");
    expect(counted.calls()).toBe(0);
    await expect(executeDnsAction(["site-sync", "--domain=alpha.example.com", "--cached"], f.options)).rejects.toThrow(/only for site-detail/);
  });

  test("delegated writes hide provider errors but keep validation refusals", async () => {
    const f = dnsFixture();
    grantWrite(f);
    const failing = failingWrites(f);
    const add = await executeDnsAction(
      ["site-txt-add", "--domain=alpha.example.com", "--as-user=claire"],
      { ...failing, input: JSON.stringify({ name: "_verify", content: "stripe-verification=abc" }) },
    ).catch((error: Error) => error);
    expect(add).toBeInstanceOf(Error);
    expect((add as Error).message).toBe("Could not update DNS right now. Contact an administrator if this continues.");

    const del = await executeDnsAction(
      ["site-txt-delete", "--domain=alpha.example.com", "--as-user=claire"],
      { ...failing, input: JSON.stringify({ id: "3".padStart(32, "0") }) },
    ).catch((error: Error) => error);
    expect((del as Error).message).toBe("Could not update DNS right now. Contact an administrator if this continues.");

    const sync = await executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=claire"], failing)
      .catch((error: Error) => error);
    expect(JSON.stringify(sync) + String((sync as Error).message ?? "")).not.toContain("secret upstream detail");

    // Validation refusals still read as themselves.
    await expect(executeDnsAction(
      ["site-txt-add", "--domain=alpha.example.com", "--as-user=claire"],
      { ...f.options, input: JSON.stringify({ name: "", content: "google-site-verification=existing" }) },
    )).rejects.toThrow(/already exists/);
  });

  test("verification TXT changes honour Ask first and refuse a site whose role could not be planned", async () => {
    const askFirst = dnsFixture((policy) => { policy.automatic = false; });
    grantWrite(askFirst);
    await expect(executeDnsAction(
      ["site-txt-add", "--domain=alpha.example.com", "--as-user=bob"],
      { ...askFirst.options, input: JSON.stringify({ name: "_verify", content: "verify=1" }) },
    )).rejects.toThrow(/Ask first/);
    await expect(executeDnsAction(
      ["site-txt-delete", "--domain=alpha.example.com", "--as-user=bob"],
      { ...askFirst.options, input: JSON.stringify({ id: "3".padStart(32, "0") }) },
    )).rejects.toThrow(/Ask first/);

    const unplanned = dnsFixture((policy) => {
      const google = policy.profiles.find((profile) => profile.id === "google")!;
      google.records.push({ ...google.records[1]!, name: "{domain}", content: "{mailcow.host}" });
    });
    grantWrite(unplanned);
    await expect(executeDnsAction(
      ["site-txt-delete", "--domain=alpha.example.com", "--as-user=bob"],
      { ...unplanned.options, input: JSON.stringify({ id: "3".padStart(32, "0") }) },
    )).rejects.toThrow(/could not be checked/);
    await expect(executeDnsAction(
      ["site-txt-add", "--domain=alpha.example.com", "--as-user=bob"],
      { ...unplanned.options, input: JSON.stringify({ name: "_verify", content: "verify=1" }) },
    )).rejects.toThrow(/could not be checked/);
  });

  test("a TXT record another domain's role writes in the zone is never a verification record", async () => {
    const f = dnsFixture((policy, db) => {
      db.run("INSERT INTO site VALUES (12, 'example.com', 'php', 'apex', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO user_sites VALUES (3, 12)");
      policy.profiles.push({
        ...policy.profiles.find((profile) => profile.id === "dmarc")!,
        id: "zone-verify", name: "Zone verification",
        records: [{ proxied: false, ttl: 1, priority: null, apexOnly: false, type: "TXT", name: "{zone}", content: "zone-verification=shared" }],
      } as never);
      policy.assignments["dnsonly.example.com"] = { http: null, mail: "zone-verify" };
    });
    grantWrite(f);
    const sharedId = "f".repeat(32);
    f.records.push({ id: sharedId, type: "TXT", name: "example.com", content: "zone-verification=shared", ttl: 300 });
    await expect(executeDnsAction(
      ["site-txt-delete", "--domain=example.com", "--as-user=bob"],
      { ...f.options, input: JSON.stringify({ id: sharedId }) },
    )).rejects.toThrow(/cannot be deleted as a verification TXT record/);
    expect(f.records.some((record) => record.id === sharedId)).toBe(true);
  });

  test("a site's own sync leaves the wildcard that proxies CloudPanel's domain to an administrator", async () => {
    const f = dnsFixture((policy) => {
      policy.panelHost = "panel.alpha.example.com";
      const web = policy.profiles.find((profile) => profile.id === "web")!;
      web.records.push({ ...web.records[0]!, name: "*.{domain}", proxied: false });
    });
    f.records.push({ id: "c".repeat(32), type: "A", name: "*.alpha.example.com", content: "203.0.113.10", ttl: 1, proxied: true });
    const records = structuredClone(f.records);
    await expect(executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=claire"], f.options))
      .rejects.toThrow("ask an administrator to do it");
    expect(f.records).toEqual(records);
    await executeDnsAction(["site-sync", "--domain=alpha.example.com"], f.options);
    expect(f.records.find((record) => record.name === "panel.alpha.example.com")).toMatchObject({ content: "203.0.113.10", proxied: true });
    expect(f.records.find((record) => record.name === "*.alpha.example.com")).toMatchObject({ proxied: false });
  });

  test("a site's own sync does not point it at a name that only an administrator's would put on the tunnel", async () => {
    const tunnel = "0b0e7a5e-0000.cfargotunnel.com";
    const f = dnsFixture((policy) => {
      const web = policy.profiles.find((profile) => profile.id === "web")!;
      web.records = [["tunnel.{zone}", tunnel], ["{domain}", "tunnel.{zone}"]].map(([name, content]) => ({ ...web.records[0]!, type: "CNAME", name: name!, content: content!, proxied: true }));
      policy.assignments["alpha.example.com"] = { http: "web", mail: null };
    });
    const before = [
      { id: "c".repeat(32), type: "CNAME", name: "*.example.com", content: tunnel, ttl: 1, proxied: true },
      { id: "d".repeat(32), type: "A", name: "tunnel.example.com", content: "192.0.2.5", ttl: 1, proxied: true },
    ];
    f.records.splice(0, f.records.length, ...structuredClone(before));
    await expect(executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=claire"], f.options))
      .rejects.toThrow("affect records outside this site; ask an administrator to sync DNS");
    expect(f.records).toEqual(before);
    await executeDnsAction(["site-sync", "--domain=alpha.example.com"], f.options);
    expect(f.records.map(({ name, content }) => `${name} ${content}`).sort()).toEqual([`*.example.com ${tunnel}`, "alpha.example.com tunnel.example.com", `tunnel.example.com ${tunnel}`]);
  });

  test("a site's own changes that would show CloudPanel's domain are left to an administrator, without naming it", async () => {
    const site = "a.panel.alpha.example.com";
    const f = dnsFixture((policy, db) => {
      policy.panelHost = "panel.alpha.example.com";
      const web = policy.profiles.find((profile) => profile.id === "web")!;
      web.records.push({ ...web.records[0]!, name: "*.{domain}", proxied: false });
      db.run("INSERT INTO site VALUES (12, ?, 'php', 'a', '2026-01-01 00:00:00', 1)", [site]);
    });
    const refusal = "That would change where another name here leads; ask an administrator to do it";
    const records = structuredClone(f.records);
    await expect(executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=claire"], f.options)).rejects.toThrow(refusal);
    expect(f.records).toEqual(records);

    const id = "d".repeat(32);
    f.records.push(
      { id: "c".repeat(32), type: "A", name: "*.alpha.example.com", content: "203.0.113.10", ttl: 1, proxied: false },
      { id, type: "TXT", name: `_x.${site}`, content: "token=1", ttl: 300 },
    );
    await expect(executeDnsAction(["site-txt-delete", `--domain=${site}`, "--as-user=claire"], { ...f.options, input: JSON.stringify({ id }) })).rejects.toThrow(refusal);
    expect(f.records.some((record) => record.id === id)).toBe(true);
  });

  test("a record under a wildcard-covered site gives that site an address of its own, and is refused where DNS manages none", async () => {
    const f = dnsFixture((policy, db) => {
      db.run("INSERT INTO site VALUES (12, 'gamma.example.com', 'php', 'gamma', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO site VALUES (13, 'mail.beta.example.com', 'php', 'mailbeta', '2026-01-01 00:00:00', 2)");
      policy.assignments["mail.beta.example.com"] = { http: "web", mail: "google" };
    });
    const beta = f.records.findIndex((record) => record.name === "beta.example.com");
    f.records.splice(beta, 1, { id: "c".repeat(32), type: "A", name: "*.example.com", content: "203.0.113.10", ttl: 1, proxied: true });
    const addresses = (name: string) => f.records.filter((record) => record.name === name && record.type === "A").map((record) => record.content);
    const add = (domain: string, args: string[] = []) => executeDnsAction(["site-txt-add", `--domain=${domain}`, ...args],
      { ...f.options, input: JSON.stringify({ name: "_check", content: "token=1" }) });

    await add("beta.example.com");
    expect(addresses("beta.example.com")).toEqual(["203.0.113.10"]);

    // gamma has no DNS role: only the wildcard serves it.
    await expect(add("gamma.example.com")).rejects.toThrow("would end the wildcard DNS record that serves gamma.example.com");
    expect(f.records.some((record) => record.name === "_check.gamma.example.com")).toBe(false);

    // Syncing a site below beta ends beta's wildcard answer too.
    f.records.splice(0, f.records.length, ...f.records.filter((record) => !record.name.endsWith("beta.example.com")));
    await executeDnsAction(["site-sync", "--domain=mail.beta.example.com"], f.options);
    expect(f.records.some((record) => record.type === "MX" && record.name === "mail.beta.example.com")).toBe(true);
    expect(addresses("beta.example.com")).toEqual(["203.0.113.10"]);
    expect(addresses("mail.beta.example.com")).toEqual(["203.0.113.10"]);
  });

  test("a site's sync or TXT record never writes for another site, the panel hostname or a DNS-only domain on a delegated caller's behalf", async () => {
    const f = dnsFixture((policy, db) => {
      db.run("INSERT INTO site VALUES (12, 'a.dev.example.com', 'php', 'adev', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO site VALUES (13, 'b.dev.example.com', 'php', 'bdev', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO site VALUES (14, 'mail.b.dev.example.com', 'php', 'mailb', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO user_sites VALUES (3, 12)");
      db.run("INSERT INTO user_sites VALUES (3, 14)");
      policy.assignments["a.dev.example.com"] = { http: "web", mail: null };
      policy.assignments["b.dev.example.com"] = { http: "web", mail: null };
      policy.assignments["mail.b.dev.example.com"] = { http: null, mail: "google" };
      policy.panelHost = "panel.dev.example.com";
    });
    grantWrite(f);
    const a = (id: string, name: string, content = "203.0.113.10") => ({ id: id.repeat(32), type: "A", name, content, ttl: 1, proxied: true });
    f.records.push(a("c", "*.dev.example.com"), a("d", "b.dev.example.com"), a("e", "panel.dev.example.com"));
    const before = JSON.stringify(f.records);
    const as = (verb: string, domain: string, input?: unknown) => executeDnsAction([verb, `--domain=${domain}`, "--as-user=bob", "--access-level=write"],
      { ...f.options, ...input ? { input: JSON.stringify(input) } : {} });

    expect(await as("site-sync", "a.dev.example.com")).toMatchObject({ notice: "DNS for a.dev.example.com is already in sync." });
    expect(JSON.stringify(f.records)).toBe(before);

    // Without records of their own, only the wildcard answers for b and the panel.
    f.records.splice(-2);
    const covered = JSON.stringify(f.records);
    const refusal = "That would end the wildcard DNS record another site here relies on; ask an administrator to do it";
    await expect(as("site-sync", "mail.b.dev.example.com")).rejects.toThrow(refusal);
    await expect(as("site-txt-add", "mail.b.dev.example.com", { name: "_check", content: "token=1" })).rejects.toThrow(refusal);
    expect(JSON.stringify(f.records)).toBe(covered);
  });

  describe("records that end a wildcard", () => {
    const REFUSED = "That would end the wildcard DNS record another site here relies on; ask an administrator to do it";
    const row = (type: string, name: string, content: string) => ({ type, name, content, proxied: false, ttl: 1, priority: null, apexOnly: false }) as never;

    /** bob holds only `mine`; the zone has one wildcard besides alpha's and beta's records. */
    function zone(mine: string, sites: Record<string, { http: string | null; mail: string | null }>, wildcard = { type: "A", content: "203.0.113.10" }, tweak?: (policy: ReturnType<typeof seededPolicy>) => void) {
      const f = dnsFixture((policy, db) => {
        Object.entries(sites).forEach(([domain, roles], index) => {
          db.run("INSERT INTO site VALUES (?, ?, 'php', ?, '2026-01-01 00:00:00', 2)", [20 + index, domain, `u${index}`]);
          if (domain === mine) db.run("INSERT INTO user_sites VALUES (3, ?)", [20 + index]);
          if (roles.http || roles.mail) policy.assignments[domain] = roles;
        });
        tweak?.(policy);
      });
      grantWrite(f);
      f.records.push({ id: "c".repeat(32), name: "*.dev.example.com", ttl: 1, proxied: wildcard.type === "A", ...wildcard });
      const run = (verb: string, delegated: boolean, options = {}) => executeDnsAction([verb, `--domain=${mine}`, ...delegated ? ["--as-user=bob", "--access-level=write"] : []],
        { ...f.options, ...options, ...verb === "site-txt-add" ? { input: JSON.stringify({ name: "_check", content: "token=1" }) } : {} });
      return { ...f, run, names: (type: string) => f.records.filter((record) => record.type === type).map((record) => record.name) };
    }

    test("an administrator is refused where no role gives the site an address", async () => {
      const f = zone("mail.b.dev.example.com", { "b.dev.example.com": { http: null, mail: null }, "mail.b.dev.example.com": { http: null, mail: "google" } });
      await expect(f.run("site-sync", false)).rejects.toThrow("serves b.dev.example.com; give it an address in DNS first");
      expect(f.names("MX")).toEqual([]);
    });

    test("a name another role writes outside its own domain counts, for an administrator and a delegated caller", async () => {
      const roles = { "mail.dev.example.com": { http: "web", mail: null }, "shop.example.com": { http: null, mail: "sub-mail" } };
      const profile = (policy: ReturnType<typeof seededPolicy>) => {
        policy.profiles.push({ id: "sub-mail", name: "Sub mail", role: "mail", mailcow: false, zone: {}, records: [row("TXT", "{sub}.mail.dev.{zone}", "v=verify1")] } as never);
      };
      const f = zone("shop.example.com", roles, undefined, profile);
      await f.run("site-sync", false);
      expect(f.names("TXT")).toContain("shop.mail.dev.example.com");
      expect(f.names("A")).toContain("mail.dev.example.com");
    });

    test("a delegated caller never writes a name that belongs to another domain's role, even under their own site", async () => {
      const f = zone("app.dev.example.com", { "app.dev.example.com": { http: null, mail: null } }, undefined, (policy) => {
        policy.profiles.push({ id: "ops", name: "Ops", role: "http", mailcow: false, zone: {}, records: [row("A", "app.dev.{zone}", "{ipv4}")] } as never);
        policy.domains.push("ops.dev.example.com");
        policy.assignments["ops.dev.example.com"] = { http: "ops", mail: null };
      });
      const before = JSON.stringify(f.records);
      await expect(f.run("site-txt-add", true)).rejects.toThrow(REFUSED);
      expect(JSON.stringify(f.records)).toBe(before);
    });

    test("a DNS-only domain and CloudPanel's own custom domain count too", async () => {
      const roles = { "mail.b.dev.example.com": { http: null, mail: "google" } };
      const dnsOnly = zone("mail.b.dev.example.com", roles, undefined, (policy) => {
        policy.domains.push("b.dev.example.com");
        policy.assignments["b.dev.example.com"] = { http: null, mail: "google" };
      });
      await expect(dnsOnly.run("site-sync", true)).rejects.toThrow(REFUSED);
      const custom = zone("mail.b.dev.example.com", roles, undefined, (policy) => { policy.panelHost = null; });
      await expect(custom.run("site-sync", true, { customDomain: () => ({ name: "panel.b.dev.example.com", issued: true }) })).rejects.toThrow(REFUSED);
    });

    test("only a wildcard with an address counts", async () => {
      const sites = { "b.dev.example.com": { http: null, mail: null }, "mail.b.dev.example.com": { http: null, mail: "google" } };
      const text = zone("mail.b.dev.example.com", sites, { type: "TXT", content: "v=spf1 -all" });
      await text.run("site-sync", true);
      expect(text.names("MX")).toEqual(["mail.b.dev.example.com"]);

      // A TXT wildcard hides the address one above it.
      const hidden = zone("b.dev.example.com", { "b.dev.example.com": { http: null, mail: "wild" }, "sub.b.dev.example.com": { http: "web", mail: null } }, undefined, (policy) => {
        policy.profiles.push({ id: "wild", name: "Wild", role: "mail", mailcow: false, zone: {}, records: [row("TXT", "*.{domain}", "v=spf1 -all")] } as never);
      });
      await expect(hidden.run("site-sync", true)).rejects.toThrow(REFUSED);

      // A CNAME wildcard (such as a Cloudflare Tunnel wildcard) also counts.
      const cnameWild = zone("mail.b.dev.example.com", { "b.dev.example.com": { http: null, mail: null }, "mail.b.dev.example.com": { http: null, mail: "google" } },
        { type: "CNAME", content: "ingress.cfargotunnel.com" });
      await expect(cnameWild.run("site-sync", true)).rejects.toThrow(REFUSED);
    });

    test("deleting a wildcard record on sync refuses a delegated caller and gives affected sites explicit addresses first for an admin", async () => {
      const f = zone("dev.example.com", { "dev.example.com": { http: "v6-wild", mail: null }, "b.dev.example.com": { http: "web", mail: null } },
        { type: "AAAA", content: "2001:db8::99" }, (policy) => {
          policy.profiles.push({
            id: "v6-wild", name: "V6 Wild", role: "http", mailcow: false, zone: {},
            records: [row("A", "{domain}", "{ipv4}"), row("AAAA", "*.{domain}", "{ipv6}")],
          } as never);
        });
      f.records.push({ id: "d".repeat(32), type: "A", name: "dev.example.com", content: "203.0.113.10", ttl: 1, proxied: true });
      const opts = { addresses: () => ({ ipv4: "203.0.113.10", ipv6: "" }) };

      await expect(f.run("site-sync", true, opts)).rejects.toThrow(REFUSED);
      expect(f.names("AAAA")).toContain("*.dev.example.com");

      await f.run("site-sync", false, opts);
      expect(f.names("AAAA")).not.toContain("*.dev.example.com");
      expect(f.names("A")).toContain("b.dev.example.com");
    });

    test("Mail-only site-sync never exempts a name another site's HTTP role relies on", async () => {
      const f = zone("www.example.com", { "example.com": { http: "web-www", mail: null }, "www.example.com": { http: null, mail: "google" } }, undefined, (policy) => {
        const proxiedA = (name: string) => ({ type: "A", name, content: "{ipv4}", proxied: true, ttl: 1, priority: null, apexOnly: false }) as never;
        policy.profiles.push({
          id: "web-www", name: "Web WWW", role: "http", mailcow: false, zone: {},
          records: [proxiedA("{domain}"), proxiedA("www.{domain}")],
        } as never);
      });
      f.records.push(
        { id: "d".repeat(32), type: "A", name: "example.com", content: "203.0.113.10", ttl: 1, proxied: true },
        { id: "e".repeat(32), type: "A", name: "*.example.com", content: "203.0.113.10", ttl: 1, proxied: true },
      );

      await expect(f.run("site-sync", true)).rejects.toThrow(REFUSED);
      expect(f.names("MX")).toEqual([]);

      await f.run("site-sync", false);
      expect(f.names("A")).toContain("www.example.com");
      expect(f.names("MX")).toContain("www.example.com");
    });

    test("a Redirects stand-in hidden by edgeStandIns without a published placeholder is still protected", async () => {
      const dir = tempDir("dns-standin-");
      const standInsFile = join(dir, "standins.json");
      const redirectsPolicyFile = join(dir, "redirects-policy.json");
      const redirectsStatusFile = join(dir, "redirects-status.json");
      const now = Date.parse("2026-10-18T10:00:00Z");
      const f = zone("mail.old.dev.example.com", { "old.dev.example.com": { http: null, mail: null }, "mail.old.dev.example.com": { http: null, mail: "google" } });
      writeState(standInsFile, { "old.dev.example.com": { siteId: 20, siteUser: "u0", createdAt: now - 3600_000 } }, uid());
      writeState(redirectsPolicyFile, {
        version: 1, automatic: false,
        redirects: [{ source: "old.dev.example.com", target: "https://target.example", status: 301, keepPath: true, keepQuery: true }],
        held: ["old.dev.example.com"], zoneChoices: {},
      }, uid());
      writeState(redirectsStatusFile, { plans: { "old.dev.example.com": { zone: { id: "z1", name: "example.com" } } } }, uid());

      await expect(f.run("site-sync", true, {
        now: () => now,
        paths: { ...f.options.paths, standInsFile, redirectsPolicyFile, redirectsStatusFile },
      })).rejects.toThrow(REFUSED);
      expect(f.names("MX")).toEqual([]);
    });

    test("replacement addresses are written before the blocking record, errors abort the write, and other connected zones are never written", async () => {
      const dir = tempDir("dns-wild-cf-");
      const stateDir = join(dir, "dns");
      const cfDir = join(dir, "cloudflare");
      const accessFile = join(dir, "manager/access.json");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      mkdirSync(cfDir, { recursive: true, mode: 0o700 });
      chmodSync(stateDir, 0o700);
      chmodSync(cfDir, 0o700);
      const dbPath = join(dir, "panel.sqlite");
      const db = new Database(dbPath);
      db.run(`
        CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER);
        CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, created_at TEXT, certificate_id INTEGER);
        CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER);
        CREATE TABLE certificate (id INTEGER PRIMARY KEY, type INTEGER, default_certificate INTEGER);
      `);
      db.run("INSERT INTO user VALUES (1, 'admin', 'ROLE_ADMIN', 1), (3, 'bob', 'ROLE_USER', 1)");
      db.run("INSERT INTO certificate VALUES (2, 2, 1)");
      db.run("INSERT INTO site VALUES (10, 'b.example.com', 'php', 'u10', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO site VALUES (11, 'app.sub.b.example.com', 'php', 'u11', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO site VALUES (12, 'b.dev.example.com', 'php', 'u12', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO site VALUES (13, 'mail.b.dev.example.com', 'php', 'u13', '2026-01-01 00:00:00', 2)");
      db.close();

      writeFileSync(join(dir, "dns.conf"), "enabled");
      const policy = seededPolicy();
      policy.automatic = true;
      policy.assignments["b.example.com"] = { http: null, mail: "google" };
      policy.assignments["app.sub.b.example.com"] = { http: "web", mail: null };
      policy.assignments["b.dev.example.com"] = { http: "web", mail: null };
      policy.assignments["mail.b.dev.example.com"] = { http: "web", mail: "google" };
      writeState(join(stateDir, "policy.json"), policy, uid());
      writeState(join(cfDir, "connections.json"), { version: 1, connections: [{ id: "cf-1", label: "Primary" }] }, uid());
      const token = "cf-test-token-0123456789abcdef";
      writeState(join(cfDir, "secrets.json"), { version: 1, tokens: { "cf-1": token } }, uid());
      writeAccessPolicy({ version: 1, roles: { ROLE_USER: levels({ dns: "write" }) }, users: {} } as never,
        { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });

      const cf = new FakeCloudflare();
      const mc = new FakeMailcow();
      const account = cf.account("Agency");
      cf.token(token, { owner: "user", accounts: [account], zoneEdit: true });
      cf.zone("example.com", account);
      cf.zone("sub.b.example.com", account, "pending");
      cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
      cf.record("example.com", { type: "A", name: "*.dev.example.com", content: "203.0.113.10", proxied: true });

      const posts: string[] = [];
      let failBDev = true;
      const baseFetch = routed(cf, mc);
      const wrapFetch: ApiFetch = async (url, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (init?.method === "POST" && body.includes('"name":')) {
          const parsed = JSON.parse(body) as { type: string; name: string };
          if (failBDev && parsed.name === "b.dev.example.com") {
            return new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message: "Internal Server Error" }] }), { status: 500 });
          }
          posts.push(`${parsed.type} ${parsed.name}`);
        }
        return baseFetch(url, init);
      };
      const opts = {
        paths: {
          configFile: join(dir, "dns.conf"), stateDir, cloudflareDir: cfDir, cloudflareLockFile: join(dir, "cf.lock"),
          accessFile, panelDb: dbPath, lockFile: join(dir, "dns.lock"), smtpConfig: join(dir, "smtp.json"), rootUid: uid(), clpctl: "/bin/false",
        },
        processUid: 0, emitReply: false, fetch: wrapFetch,
        addresses: () => ({ ipv4: "203.0.113.10", ipv6: "" }),
      };

      // Cross-zone sub-zone: refuses instead of writing into sub.b.example.com.
      await expect(executeDnsAction(["site-sync", "--domain=b.example.com"], opts)).rejects.toThrow("serves app.sub.b.example.com");
      expect(cf.recordsOf("sub.b.example.com")).toEqual([]);
      expect(cf.recordsOf("example.com").some((record) => record.type === "MX" && record.name === "b.example.com")).toBe(false);

      // Provider error during giveAddresses aborts the blocking write completely.
      await expect(executeDnsAction(["site-sync", "--domain=mail.b.dev.example.com"], opts)).rejects.toThrow(/Internal Server Error/);
      expect(cf.recordsOf("example.com").some((record) => record.name === "mail.b.dev.example.com")).toBe(false);
      expect(cf.recordsOf("example.com").some((record) => record.name === "b.dev.example.com")).toBe(false);

      // Once healthy, replacement address for b.dev.example.com is posted BEFORE any record for mail.b.dev.example.com.
      failBDev = false;
      posts.length = 0;
      await executeDnsAction(["site-sync", "--domain=mail.b.dev.example.com"], opts);
      expect(posts[0]).toBe("A b.dev.example.com");
      expect(posts.some((entry) => entry.endsWith(" mail.b.dev.example.com"))).toBe(true);
    });

    test("wildcard checks avoid Mailcow fan-out and never let a delegated caller trigger Mailcow backoff for other sites", async () => {
      const dir = tempDir("dns-wild-mc-");
      const stateDir = join(dir, "dns");
      const cfDir = join(dir, "cloudflare");
      const accessFile = join(dir, "manager/access.json");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      mkdirSync(cfDir, { recursive: true, mode: 0o700 });
      chmodSync(stateDir, 0o700);
      chmodSync(cfDir, 0o700);
      const dbPath = join(dir, "panel.sqlite");
      const db = new Database(dbPath);
      db.run(`
        CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER);
        CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, created_at TEXT, certificate_id INTEGER);
        CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER);
        CREATE TABLE certificate (id INTEGER PRIMARY KEY, type INTEGER, default_certificate INTEGER);
      `);
      db.run("INSERT INTO user VALUES (1, 'admin', 'ROLE_ADMIN', 1), (3, 'bob', 'ROLE_USER', 1)");
      db.run("INSERT INTO certificate VALUES (2, 2, 1)");
      const sites = ["mail.example.com", "b.dev.example.com", "mail.b.dev.example.com"];
      for (let i = 0; i < 15; i++) sites.push(`s${i}.example.com`);
      sites.forEach((domain, index) => {
        db.run("INSERT INTO site VALUES (?, ?, 'php', ?, '2026-01-01 00:00:00', 2)", [index + 1, domain, `u${index}`]);
        if (domain === "mail.example.com" || domain === "mail.b.dev.example.com") db.run("INSERT INTO user_sites VALUES (3, ?)", [index + 1]);
      });
      db.close();

      writeFileSync(join(dir, "dns.conf"), "enabled");
      const policy = seededPolicy();
      policy.automatic = true;
      policy.mailcow = { url: "https://mail.example.net", host: "mail.example.net", dkimSource: "", dkimSelector: "dkim", dkimBits: 2048, sharedMailbox: "" };
      policy.profiles.push({
        id: "mc", name: "Mailcow", role: "mail", mailcow: true, zone: {},
        records: [
          { type: "MX", name: "{domain}", content: "{mailcow.host}", proxied: false, ttl: 1, priority: 10, apexOnly: false },
          row("TXT", "{mailcow.selector}._domainkey.{domain}", "{mailcow.dkim}"),
        ],
      } as never);
      policy.assignments["mail.example.com"] = { http: null, mail: "mc" };
      policy.assignments["b.dev.example.com"] = { http: "web", mail: "mc" };
      policy.assignments["mail.b.dev.example.com"] = { http: null, mail: "google" };
      for (let i = 0; i < 15; i++) policy.assignments[`s${i}.example.com`] = { http: "web", mail: "mc" };
      writeState(join(stateDir, "policy.json"), policy, uid());
      writeState(join(stateDir, "secrets.json"), { version: 2, cloudflare: {}, mailcowKey: MAILCOW_KEY }, uid());
      writeState(join(cfDir, "connections.json"), { version: 1, connections: [{ id: "cf-1", label: "Primary" }] }, uid());
      const token = "cf-test-token-0123456789abcdef";
      writeState(join(cfDir, "secrets.json"), { version: 1, tokens: { "cf-1": token } }, uid());
      writeAccessPolicy({ version: 1, roles: { ROLE_USER: levels({ dns: "write" }) }, users: {} } as never,
        { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });

      const cf = new FakeCloudflare();
      const mc = new FakeMailcow();
      const account = cf.account("Agency");
      cf.token(token, { owner: "user", accounts: [account], zoneEdit: true });
      cf.zone("example.com", account);
      cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
      cf.record("example.com", { type: "A", name: "*.dev.example.com", content: "203.0.113.10", proxied: true });
      for (const domain of sites) { mc.domains.add(domain); mc.key(domain, "dkim"); }

      let mailcowCalls = 0;
      let rateLimitMailcow = false;
      const baseFetch = routed(cf, mc);
      const wrapFetch: ApiFetch = async (url, init) => {
        if (String(url).includes("mail.example.net")) {
          mailcowCalls++;
          if (rateLimitMailcow) return new Response("rate limited", { status: 429, headers: { "retry-after": "300" } });
        }
        return baseFetch(url, init);
      };
      const opts = {
        paths: {
          configFile: join(dir, "dns.conf"), stateDir, cloudflareDir: cfDir, cloudflareLockFile: join(dir, "cf.lock"),
          accessFile, panelDb: dbPath, lockFile: join(dir, "dns.lock"), smtpConfig: join(dir, "smtp.json"), rootUid: uid(), clpctl: "/bin/false",
        },
        processUid: 0, emitReply: false, fetch: wrapFetch,
        addresses: () => ({ ipv4: "203.0.113.10", ipv6: "" }),
      };

      // Exempt Mail-only siteSync only loads its own Mailcow state (2 calls, not all 18 sites).
      mailcowCalls = 0;
      await executeDnsAction(["site-sync", "--domain=mail.example.com"], opts);
      expect(mailcowCalls).toBe(2);

      // Delegated refused siteSync on a non-Mailcow site makes 0 Mailcow calls and writes no backoff even if Mailcow would 429.
      mailcowCalls = 0;
      rateLimitMailcow = true;
      await expect(executeDnsAction(["site-sync", "--domain=mail.b.dev.example.com", "--as-user=bob"], opts)).rejects.toThrow(REFUSED);
      expect(mailcowCalls).toBe(0);
      const status = readState<{ backoff?: { mailcow?: number } }>(join(stateDir, "status.json"), uid(), () => ({}));
      expect(status.backoff?.mailcow ?? 0).toBe(0);

      // Delegated refused siteTxtAdd on a non-Mailcow site also makes 0 Mailcow calls and writes no backoff.
      mailcowCalls = 0;
      rateLimitMailcow = true;
      await expect(executeDnsAction(
        ["site-txt-add", "--domain=mail.b.dev.example.com", "--as-user=bob"],
        { ...opts, input: JSON.stringify({ name: "_check", content: "token=1" }) },
      )).rejects.toThrow(REFUSED);
      expect(mailcowCalls).toBe(0);
      const statusAfterTxt = readState<{ backoff?: { mailcow?: number } }>(join(stateDir, "status.json"), uid(), () => ({}));
      expect(statusAfterTxt.backoff?.mailcow ?? 0).toBe(0);

      // Admin siteSync affecting b.dev.example.com loads only b.dev.example.com (2 calls, not the other 15 Mailcow sites).
      rateLimitMailcow = false;
      mailcowCalls = 0;
      await executeDnsAction(["site-sync", "--domain=mail.b.dev.example.com"], opts);
      expect(mailcowCalls).toBe(2);

      // siteTxtAdd loads only the requested site's Mailcow state (2 calls, not sibling Mailcow sites).
      mailcowCalls = 0;
      await executeDnsAction(["site-txt-add", "--domain=s0.example.com"], { ...opts, input: JSON.stringify({ name: "_check", content: "token=1" }) });
      expect(mailcowCalls).toBe(2);
    });
  });

  test("a Mail role alone says when its records end the wildcard that gives the site an address", async () => {
    const f = dnsFixture((policy, db) => {
      db.run("INSERT INTO site VALUES (12, 'gamma.example.com', 'php', 'gamma', '2026-01-01 00:00:00', 2)");
      policy.assignments["gamma.example.com"] = { http: null, mail: "google" };
    });
    const notes = async () => (await executeDnsAction(["check"], f.options) as DnsReply).sites
      .find((entry) => entry.domain === "gamma.example.com")!.plan!.changes.filter((change) => change.action === "note").map((change) => change.subject);
    const saved = JSON.parse(readFileSync(join(f.stateDir, "policy.json"), "utf8"));
    writeFileSync(join(f.stateDir, "policy.json"), JSON.stringify({ ...saved, automatic: false }), { mode: 0o600 });
    f.records.push({ id: "c".repeat(32), type: "A", name: "*.example.com", content: "203.0.113.10", ttl: 1, proxied: true });
    expect(await notes()).toEqual(["*.example.com"]);
    f.records.push({ id: "d".repeat(32), type: "A", name: "gamma.example.com", content: "203.0.113.10", ttl: 1, proxied: true });
    expect(await notes()).toEqual([]);
  });

  test("delegated site-sync never creates, updates, or deletes records outside the requested site", async () => {
    const f = dnsFixture((policy, db) => {
      db.run("INSERT INTO site VALUES (12, 'example.com', 'php', 'apex', '2026-01-01 00:00:00', 2)");
      const google = policy.profiles.find((profile) => profile.id === "google")!;
      google.records.push({ proxied: false, ttl: 1, priority: null, apexOnly: false, type: "TXT", name: "{zone}", content: "zone-shared=v2" });
    });
    grantWrite(f);
    const apexTxtId = "a".repeat(32);
    f.records.push({ id: apexTxtId, type: "TXT", name: "example.com", content: "zone-shared=v1", ttl: 300 });

    // Delegated sync updates alpha.example.com's own records, leaves example.com untouched, and reports the skipped apex change.
    const synced = await executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=bob"], f.options) as { notice: string };
    expect(synced.notice).toContain("Pending changes outside this site require an administrator");
    expect(f.records.some((record) => record.name === "alpha.example.com" && record.type === "A")).toBe(true);
    expect(f.records.find((record) => record.id === apexTxtId)?.content).toBe("zone-shared=v1");
    expect(f.records.some((record) => record.name === "example.com" && record.content === "zone-shared=v2")).toBe(false);

    // Once only the outside-site record remains pending, delegated sync refuses rather than reporting in sync.
    await expect(executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=bob"], f.options))
      .rejects.toThrow(/records outside this site/);
    expect(f.records.some((record) => record.name === "example.com" && record.content === "zone-shared=v2")).toBe(false);

    // An administrator can still sync the site including the zone-level record.
    await executeDnsAction(["site-sync", "--domain=alpha.example.com"], f.options);
    expect(f.records.some((record) => record.name === "example.com" && record.content === "zone-shared=v2")).toBe(true);
  });

  test("a panel user's own calls never create the zone their site is missing, and an administrator's sync does", async () => {
    const f = dnsFixture((policy, db) => {
      policy.knownSiteIds = [10, 11];
      db.run("UPDATE site SET created_at = ? WHERE id = 10", [new Date().toISOString().slice(0, 19).replace("T", " ")]);
    });
    grantWrite(f);
    const cf = new FakeCloudflare();
    cf.token("cf-secret-token-value", { owner: "user", accounts: [cf.account("Secret Account Name")], zoneEdit: true });
    const options = { ...f.options, fetch: routed(cf, new FakeMailcow()) };
    for (const user of ["bob", "claire"]) {
      await expect(executeDnsAction(["site-sync", "--domain=alpha.example.com", `--as-user=${user}`], options))
        .rejects.toThrow("The DNS zone example.com does not exist yet; ask an administrator to add it");
      expect(await executeDnsAction(["provision", "--domain=alpha.example.com", `--as-user=${user}`], options))
        .toMatchObject({ managed: true, ready: false, reason: "The DNS zone example.com does not exist yet; ask an administrator to add it" });
    }
    expect(cf.writes()).toEqual([]);
    expect(cf.zones).toEqual([]);

    await executeDnsAction(["site-sync", "--domain=alpha.example.com"], options);
    expect(cf.zones.map((zone) => zone.name)).toEqual(["example.com"]);
  });

  test("verification TXT mutations fail closed when a sibling role in the same zone cannot be planned, ignoring unrelated zones", async () => {
    const sameZone = dnsFixture((policy, db) => {
      db.run("INSERT INTO site VALUES (12, 'example.com', 'php', 'apex', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO user_sites VALUES (3, 12)");
      const google = policy.profiles.find((profile) => profile.id === "google")!;
      google.records.push({ ...google.records[1]!, name: "{zone}", content: "{mailcow.host}" });
    });
    grantWrite(sameZone);
    const apexVerifyId = "b".repeat(32);
    sameZone.records.push({ id: apexVerifyId, type: "TXT", name: "example.com", content: "google-site-verification=apex", ttl: 300 });
    await expect(executeDnsAction(
      ["site-txt-delete", "--domain=example.com", "--as-user=bob"],
      { ...sameZone.options, input: JSON.stringify({ id: apexVerifyId }) },
    )).rejects.toThrow(/DNS roles in this zone could not be checked/);
    expect(sameZone.records.some((record) => record.id === apexVerifyId)).toBe(true);

    // An unplannable site in an unrelated zone does not block example.com.
    const otherZone = dnsFixture((policy, db) => {
      db.run("INSERT INTO site VALUES (12, 'example.com', 'php', 'apex', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO site VALUES (15, 'broken.other.org', 'php', 'other', '2026-01-01 00:00:00', 2)");
      db.run("INSERT INTO user_sites VALUES (3, 12)");
      policy.profiles.push({
        ...policy.profiles.find((profile) => profile.id === "dmarc")!,
        id: "broken-mail", name: "Broken Mail",
        records: [{ proxied: false, ttl: 1, priority: null, apexOnly: false, type: "TXT", name: "{domain}", content: "{mailcow.host}" }],
      } as never);
      policy.assignments["broken.other.org"] = { http: null, mail: "broken-mail" };
    });
    grantWrite(otherZone);
    const added = await executeDnsAction(
      ["site-txt-add", "--domain=example.com", "--as-user=bob"],
      { ...otherZone.options, input: JSON.stringify({ name: "_verify", content: "verify=ok" }) },
    ) as { detail: SiteDnsDetail };
    expect(added.detail.verificationTxt.some((entry) => entry.name === "_verify.example.com")).toBe(true);
  });

  test("automatic SSL retries skip a site while its per-site SSL lock is held by a manual retry", async () => {
    const f = dnsFixture();
    await executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=claire"], f.options);
    await leftToCloudPanel(f);
    // Seed a due, unfinished automatic SSL request for alpha.example.com (siteId=10).
    writeState(join(f.stateDir, "ssl.json"), {
      "alpha.example.com": {
        siteId: 10, requestedAt: Date.now() - 60_000, attempts: 0, nextAttemptAt: 0,
        state: "Waiting for DNS", done: false,
      },
    }, uid());

    const lockPath = sslLockPath(f.options.paths.lockFile, "alpha.example.com");
    await withFileLock(lockPath, 1, "held", async () => {
      await executeDnsAction(["reconcile"], f.options);
    });
    expect(f.issued).toEqual([]);
    const afterLocked = readState<Record<string, { attempts: number; done: boolean }>>(join(f.stateDir, "ssl.json"), uid(), () => ({}));
    expect(afterLocked["alpha.example.com"]).toMatchObject({ attempts: 0, done: false });

    // Once released, reconcile issues normally.
    await executeDnsAction(["reconcile"], f.options);
    expect(f.issued).toEqual(["alpha.example.com"]);
  });

  test("a manual Let's Encrypt retry waits five minutes and never arms the automatic retries", async () => {
    const f = dnsFixture();
    const issued: string[] = [];
    const started = Date.now();
    let now = started;
    // CloudPanel's CLI takes three minutes to give up.
    const options = { ...f.options, now: () => now, issue: async (domain: string) => { issued.push(domain); now += 3 * 60_000; return false; } };
    await executeDnsAction(["site-sync", "--domain=alpha.example.com", "--as-user=claire"], options);
    await leftToCloudPanel(f);
    options.fetch = f.options.fetch;
    await expect(executeDnsAction(["site-retry-ssl", "--domain=alpha.example.com", "--as-user=claire"], options))
      .rejects.toThrow(/did not issue a certificate/);
    const ssl = readState<Record<string, { done: boolean; attempts: number; manualAttemptAt?: number }>>(join(f.stateDir, "ssl.json"), uid(), () => ({}));
    expect(ssl["alpha.example.com"]).toMatchObject({ done: true, attempts: 0 });
    expect(ssl["alpha.example.com"]!.manualAttemptAt).toBe(started);
    await expect(executeDnsAction(["site-retry-ssl", "--domain=alpha.example.com", "--as-user=claire"], options))
      .rejects.toThrow(/just retried/);
    await executeDnsAction(["reconcile"], options);
    expect(issued).toEqual(["alpha.example.com"]);

    // Five minutes from the start of the attempt, not from its end.
    now = started + 5 * 60_000;
    await expect(executeDnsAction(["site-retry-ssl", "--domain=alpha.example.com", "--as-user=claire"], options))
      .rejects.toThrow(/did not issue a certificate/);
  });

  test("root refuses conflicting flags and the panel hostname even when a site carries its name", async () => {
    const f = dnsFixture((_policy, db) => {
      db.run("INSERT INTO site VALUES (14, 'panel.example.com', 'php', 'panel', '2026-01-01 00:00:00', 2)");
    });
    await expect(executeDnsAction(["site-detail", "--domain=alpha.example.com", "--as-user=bob", "--preview-user=claire"], f.options))
      .rejects.toThrow(/cannot be combined/);
    await expect(executeDnsAction(["site-sync", "--domain=alpha.example.com", "--preview-user=bob"], f.options))
      .rejects.toThrow(/only for site-detail/);
    await expect(executeDnsAction(["site-detail", "--domain=alpha.example.com", "--access-level=write"], f.options))
      .rejects.toThrow(/needs --as-user/);
    for (const verb of ["site-detail", "site-sync", "site-retry-ssl", "site-txt-add", "site-txt-delete"]) {
      await expect(executeDnsAction([verb, "--domain=panel.example.com"], { ...f.options, input: "{}" }))
        .rejects.toThrow(/panel hostname/);
    }
  });

  test("the DNS site tab sends JSON, repaints its content, confirms deletes, and reports failures", () => {
    const client = readFileSync(join(import.meta.dir, "../addons/dns/app/site.client.js"), "utf8");
    expect(client).toContain('headers: { "Content-Type": "application/json" }');
    expect(client).toContain("body: JSON.stringify(payload)");
    expect(client).toContain('CLP_ROOT.getElementById("clp-content")');
    expect(client).toContain("repaintView(holder, res.html)");
    expect(client).toContain("await confirmAction(");
    for (const handler of ["dnsSiteSync", "dnsSiteRetrySsl", "dnsSiteAddTxt", "dnsSiteDeleteTxt"]) {
      const body = client.slice(client.indexOf(`async function ${handler}(`), client.indexOf("\n}\n", client.indexOf(`async function ${handler}(`)));
      expect({ handler, request: body.includes("dnsSiteRequest(") }).toEqual({ handler, request: true });
      expect({ handler, caught: /catch \(err\) \{\s*notify\(\(err && err\.message\)/.test(body) }).toEqual({ handler, caught: true });
    }
  });
});

test("the site tab names a problem once and offers TXT changes only to who can make them", () => {
  const problem = "shop.example.com is delegated to other nameservers";
  const detail: SiteDnsDetail = {
    domain: "shop.example.com", siteType: "php", httpRole: "Web", mailRole: null, managed: true, automatic: true, connected: true,
    zone: { name: "example.com", status: "active", nameServers: [], provider: "Cloudflare" },
    status: { label: "Needs attention", tone: "bad", hint: problem }, ready: false, readyReason: problem,
    wildcard: null, wildcardBlocked: null, records: [],
    verificationTxt: [{ id: "t1", name: "shop.example.com", content: "token", ttl: 300 }],
    ssl: { installed: true, state: "", canRetry: false, certificateNames: [] }, problems: [problem], checkedAt: null, liveRead: true,
  };
  const writer = siteView(detail, { canWrite: true });
  expect(writer.split(problem)).toHaveLength(2);
  expect(writer).toContain("dnsSiteDeleteTxt(");
  expect(writer).toContain("dnsSiteAddTxt(");
  const askNote = "TXT records cannot be changed here until an administrator turns on Automatic";
  for (const [html, note] of [
    [siteView({ ...detail, automatic: false }, { canWrite: true }), true],
    [siteView(detail, { canWrite: false }), false],
  ] as const) {
    expect(html).not.toContain(">Actions</th>");
    expect(html).not.toContain("dnsSiteAddTxt(");
    expect(html.includes(askNote)).toBe(note);
  }
});
