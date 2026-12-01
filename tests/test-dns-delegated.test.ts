import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_VERIFICATION_TXT_RECORDS, isSafeVerificationTxtRecord, parseVerificationTxtInput,
} from "../addons/dns/verification-txt";
import { executeDnsAction, type SiteDnsDetail } from "../addons/dns/action";
import { writeAccessPolicy } from "../lib/delegated-access";
import { writeState } from "../lib/root-state";
import { seededPolicy } from "../addons/dns/presets";
import type { ApiFetch } from "../lib/provider-http";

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

function dnsFixture() {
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
  db.close();

  const policy = seededPolicy();
  policy.automatic = true;
  policy.assignments["alpha.example.com"] = { http: "web", mail: "google" };
  policy.assignments["beta.example.com"] = { http: "web", mail: null };
  policy.domains = ["dnsonly.example.com"];
  policy.assignments["dnsonly.example.com"] = { http: null, mail: "google" };
  policy.panelHost = "panel.example.com";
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
      ROLE_SITE_MANAGER: { dns: "write", git: "write", maintenance: "off", instatic: "write", stager: "off" },
      ROLE_USER: { dns: "read", git: "off", maintenance: "off", instatic: "off", stager: "off" },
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

  return { dir, accessFile, records, issued, options };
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
      .rejects.toThrow(/CloudPanel has no site|not a CloudPanel site|not one of yours/);
  });

  test("site-txt-add / site-txt-delete enforce validation, profile protection, cap, and change-log attribution", async () => {
    const f = dnsFixture();
    // Grant bob Site Write on DNS.
    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: { dns: "write", git: "write", maintenance: "off", instatic: "write", stager: "off" },
        ROLE_USER: { dns: "write", git: "off", maintenance: "off", instatic: "off", stager: "off" },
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
