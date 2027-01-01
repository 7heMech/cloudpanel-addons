import { describe, expect, test } from "bun:test";
import type { CfRecord } from "../lib/cloudflare/api";
import { composeProfiles, parseProfile, type Profile } from "../addons/dns/model";
import { mailcowSeededProfile, PRESETS, seededPolicy } from "../addons/dns/presets";
import { diffRecords, normalizeRenderedForProvider, renderProfile, wildcardSource, type SiteVars } from "../addons/dns/records";
import { tokenTemplate } from "../lib/cloudflare/tokens";

const vars = (domain: string, zone = "example.com", extra: Partial<SiteVars> = {}): SiteVars => ({
  domain, zone, ipv4: "203.0.113.10", ipv6: "2001:db8::10", mailcowHost: "mail.example.net",
  mailcowSelector: "dkim", mailcowDkim: "v=DKIM1;k=rsa;t=s;s=email;p=QUJD", ...extra,
});

function profile(records: Partial<Profile["records"][number]>[], extra: Record<string, unknown> = {}): Profile {
  return parseProfile({ id: "p", name: "P", mode: "report", mailcow: true, zone: {}, records, ...extra });
}

let n = 0;
function published(type: string, name: string, content: string, extra: Partial<CfRecord> = {}): CfRecord {
  return { id: (++n).toString(16).padStart(32, "0"), type, name, content, proxied: false, ttl: 1, priority: null, comment: null, ...extra };
}

const webAndMailcow = composeProfiles(
  seededPolicy().profiles.find((candidate) => candidate.id === "web")!,
  mailcowSeededProfile(),
)!;

describe("rendering a profile for a site", () => {
  test("the Web and Mailcow preset gives an apex site every record, wildcard and webmail included", () => {
    const rendered = renderProfile(webAndMailcow, vars("example.com"));
    expect(rendered.problems).toEqual([]);
    expect(rendered.records.map((record) => `${record.type} ${record.name}`)).toEqual([
      "A example.com", "AAAA example.com", "A *.example.com", "AAAA *.example.com",
      "MX example.com", "TXT example.com", "TXT dkim._domainkey.example.com", "CNAME autoconfig.example.com",
      "CNAME autodiscover.example.com", "SRV _autodiscover._tcp.example.com", "CNAME webmail.example.com",
    ]);
    expect(rendered.records.find((record) => record.type === "SRV")).toMatchObject({ content: "0 443 mail.example.net", priority: 0 });
  });

  test("a subdomain site gets its own names and no apex-only rows", () => {
    const rendered = renderProfile(webAndMailcow, vars("join.example.com"));
    const names = rendered.records.map((record) => record.name);
    expect(names).toContain("join.example.com");
    expect(names).toContain("dkim._domainkey.join.example.com");
    expect(names).not.toContain("*.join.example.com");
    expect(names).not.toContain("autoconfig.join.example.com");
    expect(names).not.toContain("autodiscover.join.example.com");
    expect(names).not.toContain("_autodiscover._tcp.join.example.com");
    expect(names).not.toContain("webmail.join.example.com");
    const dmarc = profile(PRESETS.find((preset) => preset.id === "dmarc")!.records);
    expect(renderProfile(dmarc, vars("example.com")).records.map((record) => record.name)).toEqual(["_dmarc.example.com"]);
    expect(renderProfile(dmarc, vars("join.example.com")).records).toEqual([]);
  });

  test("{zone} and {sub} reach the bare domain of a www site, and an empty {sub} leaves no stray dot", () => {
    const rows = profile([
      { type: "A", name: "{zone}", content: "{ipv4}" },
      { type: "TXT", name: "_verify.{sub}.{zone}", content: "token" },
    ]);
    const www = renderProfile(rows, vars("www.example.com"));
    expect(www.records.map((record) => record.name)).toEqual(["example.com", "_verify.www.example.com"]);
    expect(renderProfile(rows, vars("example.com")).records.map((record) => record.name)).toEqual(["example.com", "_verify.example.com"]);
  });

  test("a name outside the site's zone is refused", () => {
    const rendered = renderProfile(profile([{ type: "A", name: "example.org", content: "{ipv4}" }]), vars("example.com"));
    expect(rendered.problems[0]).toContain("is not a name in the example.com zone");
  });

  test("an AAAA row without an IPv6 address writes nothing but still owns the name", () => {
    const rendered = renderProfile(profile([{ type: "AAAA", name: "{domain}", content: "{ipv6}", proxied: true }]), vars("example.com", "example.com", { ipv6: "" }));
    expect(rendered.records).toEqual([]);
    const diff = diffRecords(rendered, [published("AAAA", "example.com", "2001:db8::99")]);
    expect(diff.ops.map((op) => op.action)).toEqual(["delete"]);
  });

  test("an address that could not be detected stops its row rather than removing what is published", () => {
    const web = profile(PRESETS.find((preset) => preset.id === "web")!.records);
    const rendered = renderProfile(web, vars("example.com", "example.com", { ipv4: null }));
    expect(rendered.problems).toEqual([
      "Record 1 (A {domain}): this server's IPv4 address could not be detected; set it under Server addresses",
      "Record 3 (A *.{domain}): this server's IPv4 address could not be detected; set it under Server addresses",
    ]);
    expect(diffRecords(rendered, [published("A", "example.com", "203.0.113.10")]).ops.filter((op) => op.action === "delete")).toEqual([]);
  });

  test("a DKIM row waits for Mailcow's key and leaves the published key alone meanwhile", () => {
    const rendered = renderProfile(webAndMailcow, vars("example.com", "example.com", { mailcowDkim: null }));
    expect(rendered.waitingDkim).toEqual(["dkim._domainkey.example.com"]);
    const diff = diffRecords(rendered, [published("TXT", "dkim._domainkey.example.com", "v=DKIM1;p=OLD")]);
    expect(diff.ops.filter((op) => op.record.name === "dkim._domainkey.example.com")).toEqual([]);
  });

  test("bad content is reported against its row", () => {
    const rendered = renderProfile(profile([{ type: "MX", name: "{domain}", content: "not a host", priority: 10 }]), vars("example.com"));
    expect(rendered.problems[0]).toMatch(/^Record 1 \(MX \{domain\}\): its content must be a hostname/);
  });
});

describe("what has to change", () => {
  const web = profile(PRESETS.find((preset) => preset.id === "web")!.records);

  test("matching records are left alone and missing ones created", () => {
    const rendered = renderProfile(web, vars("example.com"));
    const diff = diffRecords(rendered, [published("A", "example.com", "203.0.113.10", { proxied: true })]);
    expect(diff.matched.map((record) => record.type)).toEqual(["A"]);
    expect(diff.ops.map((op) => `${op.action} ${op.record.type} ${op.record.name}`)).toEqual([
      "create AAAA example.com", "create A *.example.com", "create AAAA *.example.com",
    ]);
  });

  test("a wrong address is updated in place, a conflicting CNAME deleted, and other names untouched", () => {
    const rendered = renderProfile(web, vars("example.com"));
    const diff = diffRecords(rendered, [
      published("A", "example.com", "198.51.100.4"),
      published("CNAME", "*.example.com", "example.com"),
      published("A", "shop.example.com", "198.51.100.4"),
      published("TXT", "example.com", "google-site-verification=abc"),
    ]);
    expect(diff.ops.map((op) => `${op.action} ${op.record.type} ${op.record.name}`)).toEqual([
      "update A example.com", "delete CNAME *.example.com",
      "create AAAA example.com", "create A *.example.com", "create AAAA *.example.com",
    ]);
  });

  test("a record that already has the wanted address is updated, never another rewritten to the same address", () => {
    const rendered = renderProfile(profile([{ type: "A", name: "{domain}", content: "{ipv4}", proxied: true }]), vars("example.com"));
    const old = published("A", "example.com", "198.51.100.4");
    const current = published("A", "example.com", "203.0.113.10");
    expect(diffRecords(rendered, [old, current]).ops.map((op) => `${op.action} ${op.current!.content}`)).toEqual([
      "update 203.0.113.10", "delete 198.51.100.4",
    ]);
    const mx = profile([{ type: "MX", name: "{domain}", content: "mx1.example.net", priority: 10 }, { type: "MX", name: "{domain}", content: "mx2.example.net", priority: 20 }]);
    const swapped = diffRecords(renderProfile(mx, vars("example.com")), [
      published("MX", "example.com", "mx2.example.net", { priority: 10 }), published("MX", "example.com", "mx1.example.net", { priority: 20 }),
    ]);
    expect(swapped.ops.map((op) => `${op.action} ${op.current!.content} ${op.current!.priority} to ${op.record.priority}`)).toEqual([
      "update mx1.example.net 20 to 10", "update mx2.example.net 10 to 20",
    ]);
  });

  test("SPF is merged into the published record, and only SPF TXT is owned", () => {
    const rendered = renderProfile(profile([{ type: "TXT", name: "{domain}", content: "v=spf1 mx ~all" }]), vars("example.com"));
    const spf = published("TXT", "example.com", "v=spf1 include:_spf.mlsend.com -all");
    const diff = diffRecords(rendered, [spf, published("TXT", "example.com", "verification=1")]);
    expect(diff.ops).toEqual([{ action: "update", current: spf, record: expect.objectContaining({ content: "v=spf1 include:_spf.mlsend.com mx -all" }) }]);
  });

  test("duplicate SPF records are merged into one before the other goes", () => {
    const rendered = renderProfile(profile([{ type: "TXT", name: "{domain}", content: "v=spf1 mx ~all" }]), vars("example.com"));
    const diff = diffRecords(rendered, [published("TXT", "example.com", "v=spf1 include:a.example ~all"), published("TXT", "example.com", "v=spf1 include:b.example ~all")]);
    expect(diff.ops.map((op) => op.action)).toEqual(["update", "delete"]);
    expect(diff.ops[0]!.record.content).toBe("v=spf1 include:a.example include:b.example mx ~all");
  });

  test("a TXT value of no known kind is created once and then found", () => {
    const rendered = renderProfile(profile([{ type: "TXT", name: "{domain}", content: "verification=1" }]), vars("example.com"));
    expect(diffRecords(rendered, [published("TXT", "example.com", "other=2")]).ops.map((op) => op.action)).toEqual(["create"]);
    expect(diffRecords(rendered, [published("TXT", "example.com", "verification=1")]).ops).toEqual([]);
  });

  test("a name delegated by NS records stops the site rather than being written", () => {
    const rendered = renderProfile(web, vars("shop.example.com"));
    const diff = diffRecords(rendered, [published("NS", "shop.example.com", "ns1.elsewhere.example")]);
    expect(diff.problems).toEqual(["shop.example.com is delegated to other nameservers by NS records"]);
    expect(diffRecords(rendered, [published("NS", "example.com", "ada.ns.cloudflare.com")]).problems).toEqual([]);
  });
});

describe("profiles", () => {
  test("a proxied row is Auto TTL whatever was sent, and only address and CNAME rows proxy", () => {
    const parsed = profile([{ type: "A", name: "{domain}", content: "{ipv4}", proxied: true, ttl: 300 }, { type: "TXT", name: "{domain}", content: "x", proxied: true }]);
    expect(parsed.records[0]).toMatchObject({ proxied: true, ttl: 1 });
    expect(parsed.records[1]!.proxied).toBe(false);
  });

  test("unknown placeholders and missing priorities are refused when saved", () => {
    expect(() => profile([{ type: "A", name: "{domain}", content: "{server.ip}" }])).toThrow("not a placeholder");
    expect(() => profile([{ type: "MX", name: "{domain}", content: "mx.example.net" }])).toThrow("priority");
  });
});

describe("the Cloudflare token template", () => {
  test("is a user token for any account and every zone, with DNS permissions when DNS scope is chosen", () => {
    const template = tokenTemplate({ dns: true });
    const url = new URL(template.url);
    expect(url.origin + url.pathname).toBe("https://dash.cloudflare.com/profile/api-tokens");
    expect(url.searchParams.get("accountId")).toBe("*");
    expect(url.searchParams.get("zoneId")).toBe("all");
    expect(JSON.parse(url.searchParams.get("permissionGroupKeys")!)).toEqual([
      { key: "dns", type: "edit" }, { key: "zone", type: "edit" }, { key: "account_settings", type: "read" },
      { key: "api_tokens", type: "read" },
    ]);
    expect(template.permissions).not.toContain("Single Redirect: Edit");
    expect(template.permissions).not.toContain("Zone Settings: Edit");
    expect(template.permissions).not.toContain("Config Rules: Edit");

    const redirectsTemplate = tokenTemplate({ redirects: true });
    const redirectsUrl = new URL(redirectsTemplate.url);
    expect(JSON.parse(redirectsUrl.searchParams.get("permissionGroupKeys")!)).toEqual([
      { key: "zone", type: "read" }, { key: "dns", type: "edit" },
      { key: "dynamic_redirect", type: "edit" }, { key: "api_tokens", type: "read" },
    ]);
    expect(redirectsTemplate.permissions).toContain("Single Redirect: Edit");
    expect(redirectsTemplate.permissions).toContain("DNS: Edit");
  });

  test("asks for Zone Settings, Config Rules, and WAF only with the Cloudflare edge scope", () => {
    const template = tokenTemplate({ dns: true, edge: true });
    const keys = JSON.parse(new URL(template.url).searchParams.get("permissionGroupKeys")!);
    expect(keys).toContainEqual({ key: "zone", type: "edit" });
    expect(keys).toContainEqual({ key: "zone_settings", type: "edit" });
    expect(keys).toContainEqual({ key: "config_settings", type: "edit" });
    expect(keys).toContainEqual({ key: "zone_waf", type: "edit" });
    expect(template.permissions).toContain("Zone WAF: Edit");
    expect(keys).not.toContainEqual({ key: "firewall_services", type: "edit" });
  });
});

describe("a CNAME row at a name that holds other records", () => {
  const cname = [{ type: "CNAME" as const, name: "www.{domain}", content: "site.example.net" }];
  const live = () => [
    published("A", "www.example.com", "198.51.100.7"), published("MX", "www.example.com", "mx.example.net", { priority: 10 }),
    published("TXT", "www.example.com", "v=spf1 include:mail.example.net ~all"), published("TXT", "www.example.com", "verify=1"),
  ];
  const ops = (diff: ReturnType<typeof diffRecords>) => diff.ops.map((op) => `${op.action} ${op.record.type} ${op.record.name}`);
  const http = profile(cname, { role: "http", mailcow: false });

  test("the HTTP profile's replaces addresses only, alone or beside a Mail profile", () => {
    const mail = profile([{ type: "MX", name: "{domain}", content: "mx.example.org", priority: 5 }], { role: "mail", mailcow: false });
    const http = profile([{ ...cname[0]!, proxied: true }], { role: "http", mailcow: false });
    expect(ops(diffRecords(renderProfile(http, vars("example.com")), live()))).toEqual(["delete A www.example.com", "create CNAME www.example.com"]);
    expect(ops(diffRecords(renderProfile(composeProfiles(http, mail)!, vars("example.com")), live())))
      .toEqual(["delete A www.example.com", "create CNAME www.example.com", "create MX example.com"]);
  });

  test("where a CNAME hides what is beside it, the HTTP profile's stops with a problem", () => {
    const diff = diffRecords(renderProfile(http, vars("example.com")), live());
    expect(diff.problems).toEqual(["www.example.com: the HTTP profile's CNAME cannot share its name with MX and TXT records; proxy it, use A and AAAA rows instead, or remove those records"]);
    expect(ops(diff).filter((op) => /MX|TXT/.test(op))).toEqual([]);
    // One that is proxied now would hide them once it is not.
    expect(diffRecords(renderProfile(http, vars("example.com")), [published("CNAME", "www.example.com", "site.example.net", { proxied: true }), ...live().slice(1)]).problems).toHaveLength(1);
    // Both already there leaves nothing to write, so nothing to stop for.
    expect(diffRecords(renderProfile(http, vars("example.com")), [published("CNAME", "www.example.com", "site.example.net"), ...live().slice(1)])).toMatchObject({ ops: [], problems: [] });
  });

  describe("a Mail profile beside the CNAME that serves the site", () => {
    const mail = profile([
      { type: "MX", name: "{domain}", content: "mx.example.org", priority: 5 }, { type: "TXT", name: "{domain}", content: "v=spf1 mx ~all" },
    ], { role: "mail", mailcow: false });
    const tunnel = (name: string, proxied: boolean) => published("CNAME", name, "abc.cfargotunnel.com", { proxied });
    const at = (domain: string, record: CfRecord, rows = mail) => diffRecords(renderProfile(rows, vars(domain)), [record]);

    test("one no row writes stays, at the main domain and where it is proxied", () => {
      for (const [domain, proxied] of [["example.com", false], ["example.com", true], ["shop.example.com", true]] as const) {
        const diff = at(domain, tunnel(domain, proxied));
        expect(diff.problems).toEqual([]);
        expect(ops(diff)).toEqual([`create MX ${domain}`, `create TXT ${domain}`]);
      }
    });

    test("one that would hide the mail records stops the site, and stays", () => {
      const diff = at("shop.example.com", tunnel("shop.example.com", false));
      expect(diff.problems).toEqual(["shop.example.com: the CNAME to abc.cfargotunnel.com cannot share its name with MX and TXT records; proxy it, replace it with A and AAAA records, or remove it if nothing uses it"]);
      expect(ops(diff).some((op) => op.startsWith("delete"))).toBe(false);
    });

    test("PowerDNS stops with a problem, whether the CNAME is published or the HTTP profile's", () => {
      const alone = { capabilities: { proxy: false, createZone: false, autoTtl: true, comments: false, cnameBesideOthers: false }, defaultTtl: 300 };
      const web = profile([{ type: "CNAME", name: "{domain}", content: "site.example.net" }], { role: "http", mailcow: false });
      for (const [rows, live] of [[mail, [tunnel("example.com", false)]], [composeProfiles(web, mail)!, []]] as const) {
        const diff = diffRecords(normalizeRenderedForProvider(renderProfile(rows, vars("example.com")), alone), [...live]);
        expect(diff.problems).toHaveLength(1);
        expect(diff.problems[0]).toMatch(/cannot share its name with MX and TXT records; (?:use|replace it with) A and AAAA/);
        expect(ops(diff).some((op) => op.startsWith("delete"))).toBe(false);
      }
    });

    test("the two roles share a name where Cloudflare keeps both, and nowhere else", () => {
      const web = (proxied: boolean) => profile([{ type: "CNAME", name: "{domain}", content: "abc.cfargotunnel.com", proxied }], { role: "http", mailcow: false });
      expect(at("shop.example.com", tunnel("shop.example.com", true), composeProfiles(web(true), mail)!)).toMatchObject({ problems: [], ops: [{ action: "create" }, { action: "create" }] });
      expect(renderProfile(composeProfiles(web(false), mail)!, vars("example.com")).problems).toEqual([]);
      expect(renderProfile(composeProfiles(web(false), mail)!, vars("shop.example.com")).problems).toEqual(["shop.example.com: a CNAME cannot share its name with other records"]);
    });

    test("a pair the rows themselves cannot hold is one problem", () => {
      const web = profile([{ type: "CNAME", name: "{domain}", content: "abc.cfargotunnel.com" }], { role: "http", mailcow: false });
      expect(at("shop.example.com", tunnel("shop.example.com", false), composeProfiles(web, mail)!).problems).toHaveLength(1);
    });

    test("at a service's name, which serves no website, any row and a CNAME replace each other", () => {
      const name = "s1._domainkey.example.com";
      for (const content of ["v=DKIM1; k=rsa; p=TUlJQklq", "k=rsa; p=TUlJQklq"]) {
        const dkim = profile([{ type: "TXT", name: "s1._domainkey.{domain}", content }], { role: "mail", mailcow: false });
        const diff = at("example.com", published("CNAME", name, "s1.dkim.example.net"), dkim);
        expect(diff.problems).toEqual([]);
        expect(ops(diff)).toEqual([`delete CNAME ${name}`, `create TXT ${name}`]);
      }
      const hosted = profile([{ type: "CNAME", name: "s1._domainkey.{domain}", content: "s1.dkim.example.net" }], { role: "http", mailcow: false });
      const diff = at("example.com", published("TXT", name, "v=DKIM1; k=rsa; p=TUlJQklq"), hosted);
      expect(diff.problems).toEqual([]);
      expect(ops(diff)).toEqual([`delete TXT ${name}`, `create CNAME ${name}`]);
    });

    test("an address row still takes a CNAME's place", () => {
      const address = profile([{ type: "A", name: "{domain}", content: "{ipv4}" }], { role: "http", mailcow: false });
      expect(ops(at("example.com", tunnel("example.com", true), composeProfiles(address, mail)!))).toContain("delete CNAME example.com");
    });
  });

  test("a Mail profile's still owns the whole name", () => {
    const mail = profile(cname, { role: "mail", mailcow: false });
    expect(ops(diffRecords(renderProfile(mail, vars("example.com")), live())).filter((op) => op.startsWith("delete"))).toHaveLength(4);
  });

  test("where the provider keeps a CNAME alone, the site stops with a problem and deletes nothing it does not own", () => {
    const alone = { capabilities: { proxy: false, createZone: false, autoTtl: true, comments: false, cnameBesideOthers: false }, defaultTtl: 300 };
    const diff = diffRecords(normalizeRenderedForProvider(renderProfile(http, vars("example.com")), alone), live());
    expect(diff.problems).toEqual(["www.example.com: the HTTP profile's CNAME cannot share its name with MX and TXT records; use A and AAAA rows instead, or remove those records"]);
    expect(ops(diff).filter((op) => /MX|TXT/.test(op))).toEqual([]);
    // With only addresses there, it goes ahead.
    expect(diffRecords(normalizeRenderedForProvider(renderProfile(http, vars("example.com")), alone), live().slice(0, 1)).problems).toEqual([]);
  });

  test("NS records there are still a problem, never replaced", () => {
    const diff = diffRecords(renderProfile(http, vars("example.com")), [published("NS", "www.example.com", "ns1.example.net")]);
    expect(diff.problems).toContain("www.example.com has NS records, which this addon does not replace");
    expect(ops(diff).some((op) => op.startsWith("delete"))).toBe(false);
  });
});

test("duplicate records and multiple CNAME targets are refused before they reach Cloudflare", () => {
  const duplicate = profile([
    { type: "A", name: "{domain}", content: "{ipv4}" },
    { type: "A", name: "{sub}.{zone}", content: "{ipv4}", ttl: 300 },
  ]);
  expect(renderProfile(duplicate, vars("example.com")).problems).toContain("A example.com: remove the duplicate record row");
  const aliases = profile([
    { type: "CNAME", name: "www.{domain}", content: "one.example.net" },
    { type: "CNAME", name: "www.{domain}", content: "two.example.net" },
  ]);
  expect(renderProfile(aliases, vars("example.com")).problems).toContain("www.example.com: only one CNAME row may write to a name");
});

describe("wildcard coverage (RFC 4592)", () => {
  const web = profile(PRESETS.find((preset) => preset.id === "web")!.records, { mailcow: false });
  const wild = () => [
    published("A", "*.example.com", "203.0.113.10", { proxied: true }),
    published("AAAA", "*.example.com", "2001:db8::10", { proxied: true }),
  ];

  test("an unobstructed matching wildcard satisfies a subdomain and deletes redundant explicit records", () => {
    const rendered = renderProfile(web, vars("shop.example.com"));
    const clean = diffRecords(rendered, wild());
    expect(clean.ops).toEqual([]);
    expect(clean.covered).toEqual({ "shop.example.com": "*.example.com" });
    expect(clean.blockedWildcard).toEqual({});
    expect(clean.names).toContain("*.example.com");

    const withExplicit = diffRecords(rendered, [
      ...wild(),
      published("A", "shop.example.com", "203.0.113.10", { proxied: true }),
      published("AAAA", "shop.example.com", "2001:db8::10", { proxied: true }),
    ]);
    expect(withExplicit.covered).toEqual({ "shop.example.com": "*.example.com" });
    expect(withExplicit.ops.map((op) => `${op.action} ${op.record.type} ${op.record.name}`)).toEqual([
      "delete A shop.example.com", "delete AAAA shop.example.com",
    ]);

    const withCname = diffRecords(rendered, [...wild(), published("CNAME", "shop.example.com", "old.example.net")]);
    expect(withCname.covered).toEqual({ "shop.example.com": "*.example.com" });
    expect(withCname.ops.map((op) => `${op.action} ${op.record.type} ${op.record.name}`)).toEqual(["delete CNAME shop.example.com"]);
  });

  test("a closer wildcard wins over a broader one", () => {
    const rendered = renderProfile(web, vars("a.b.example.com"));
    const diff = diffRecords(rendered, [
      published("A", "*.example.com", "198.51.100.1", { proxied: true }),
      published("A", "*.b.example.com", "203.0.113.10", { proxied: true }),
      published("AAAA", "*.b.example.com", "2001:db8::10", { proxied: true }),
    ]);
    expect(diff.covered).toEqual({ "a.b.example.com": "*.b.example.com" });
    expect(diff.ops).toEqual([]);
  });

  test("records at, below, or on an intermediate ancestor block the wildcard and fall back to explicit records", () => {
    const rendered = renderProfile(web, vars("shop.example.com"));
    const byTxt = diffRecords(rendered, [...wild(), published("TXT", "shop.example.com", "verify=1")]);
    expect(byTxt.covered).toEqual({});
    expect(byTxt.blockedWildcard).toEqual({ "shop.example.com": { wildcard: "*.example.com", by: "TXT shop.example.com" } });
    expect(byTxt.ops.map((op) => `${op.action} ${op.record.type} ${op.record.name}`)).toEqual([
      "create A shop.example.com", "create AAAA shop.example.com",
    ]);

    // Empty non-terminal: a record beneath the subdomain blocks the wildcard.
    const byEnt = diffRecords(rendered, [...wild(), published("TXT", "dkim._domainkey.shop.example.com", "v=DKIM1;p=abc")]);
    expect(byEnt.covered).toEqual({});
    expect(byEnt.blockedWildcard["shop.example.com"]).toEqual({ wildcard: "*.example.com", by: "TXT dkim._domainkey.shop.example.com" });

    // A nested wildcard below the subdomain also creates an ENT at the subdomain itself.
    const bySubWild = diffRecords(rendered, [...wild(), published("A", "*.shop.example.com", "203.0.113.10", { proxied: true })]);
    expect(bySubWild.covered).toEqual({});
    expect(bySubWild.blockedWildcard["shop.example.com"]).toEqual({ wildcard: "*.example.com", by: "A *.shop.example.com" });

    // Intermediate ancestor: other.b.example.com makes b.example.com exist without *.b.example.com.
    const nested = renderProfile(web, vars("a.b.example.com"));
    const byAncestor = diffRecords(nested, [...wild(), published("TXT", "other.b.example.com", "x")]);
    expect(byAncestor.covered).toEqual({});
    expect(byAncestor.blockedWildcard["a.b.example.com"]).toEqual({ wildcard: "*.example.com", by: "TXT other.b.example.com" });

    // A profile that itself writes MX/TXT (such as Web and Mailcow) also reports why the wildcard cannot cover it.
    const mailRendered = renderProfile(webAndMailcow, vars("mainwp.example.com"));
    const byOwnMail = diffRecords(mailRendered, wild());
    expect(byOwnMail.covered).toEqual({});
    expect(byOwnMail.blockedWildcard["mainwp.example.com"]).toEqual({ wildcard: "*.example.com", by: "MX mainwp.example.com" });
    expect(byOwnMail.ops.map((op) => `${op.action} ${op.record.type} ${op.record.name}`)).toContain("create A mainwp.example.com");
  });

  test("mismatched IP, proxy, address family or CNAME wildcard is never used", () => {
    const rendered = renderProfile(web, vars("shop.example.com"));
    const wrongIp = diffRecords(rendered, [
      published("A", "*.example.com", "198.51.100.9", { proxied: true }),
      published("AAAA", "*.example.com", "2001:db8::10", { proxied: true }),
    ]);
    expect(wrongIp.covered).toEqual({});
    expect(wrongIp.blockedWildcard).toEqual({});
    expect(wrongIp.ops.map((op) => op.record.type)).toEqual(["A", "AAAA"]);

    const wrongProxy = diffRecords(rendered, [
      published("A", "*.example.com", "203.0.113.10", { proxied: false }),
      published("AAAA", "*.example.com", "2001:db8::10", { proxied: false }),
    ]);
    expect(wrongProxy.covered).toEqual({});
    expect(wrongProxy.ops.map((op) => op.record.type)).toEqual(["A", "AAAA"]);

    // Missing AAAA on wildcard: must write BOTH A and AAAA, never AAAA alone.
    const missingV6 = diffRecords(rendered, [published("A", "*.example.com", "203.0.113.10", { proxied: true })]);
    expect(missingV6.covered).toEqual({});
    expect(missingV6.ops.map((op) => op.record.type)).toEqual(["A", "AAAA"]);

    // Server has no IPv6, but wildcard still carries a stale AAAA: must write explicit A.
    const ipv4Only = renderProfile(web, vars("shop.example.com", "example.com", { ipv6: "" }));
    const extraV6 = diffRecords(ipv4Only, wild());
    expect(extraV6.covered).toEqual({});
    expect(extraV6.ops.map((op) => `${op.action} ${op.record.type}`)).toEqual(["create A"]);

    // CNAME wildcard does not match wanted A/AAAA.
    const cnameWild = diffRecords(rendered, [published("CNAME", "*.example.com", "target.example.net", { proxied: true })]);
    expect(cnameWild.covered).toEqual({});
    expect(cnameWild.ops.map((op) => op.record.type)).toEqual(["A", "AAAA"]);
  });

  test("planned sibling wildcard overrides stale published wildcard, and NS cuts occlude descendant wildcards", () => {
    const rendered = renderProfile(web, vars("shop.example.com"));
    const stale = [
      published("A", "*.example.com", "198.51.100.1", { proxied: true }),
      published("AAAA", "*.example.com", "2001:db8::99", { proxied: true }),
    ];
    const apex = renderProfile(web, vars("example.com"));
    const diff = diffRecords(rendered, stale, {
      zoneRecords: apex.records.filter((record) => record.name.startsWith("*.")),
      zoneClaims: apex.claims.filter((claim) => claim.name.startsWith("*.")),
    });
    expect(diff.covered).toEqual({ "shop.example.com": "*.example.com" });
    expect(diff.ops).toEqual([]);
    expect(wildcardSource("example.com", "example.com", wild())).toBeNull();

    // An NS delegation cut at an ancestor occludes any wildcard at or below the cut.
    expect(wildcardSource("a.b.example.com", "example.com", [
      published("NS", "b.example.com", "ns1.elsewhere.example"),
      published("A", "*.b.example.com", "203.0.113.10", { proxied: true }),
    ])).toBeNull();

    // A single profile with both *.{domain} and www.{domain} creates the wildcard before deleting redundant www records.
    const both = profile([
      { type: "A", name: "{domain}", content: "{ipv4}", proxied: true },
      { type: "A", name: "www.{domain}", content: "{ipv4}", proxied: true },
      { type: "A", name: "*.{domain}", content: "{ipv4}", proxied: true },
    ], { mailcow: false });
    const handoff = diffRecords(renderProfile(both, vars("example.com")), [
      published("A", "example.com", "203.0.113.10", { proxied: true }),
      published("A", "www.example.com", "203.0.113.10", { proxied: true }),
    ]);
    expect(handoff.ops.map((op) => `${op.action} ${op.record.type} ${op.record.name}`)).toEqual([
      "create A *.example.com", "delete A www.example.com",
    ]);
  });

  test("matching a plain TXT record outside the managed pool still deletes stale managed records", () => {
    const withVerify = profile([
      { type: "TXT", name: "{domain}", content: "google-site-verification=abc", proxied: false },
      { type: "A", name: "{domain}", content: "{ipv4}", proxied: false },
    ], { mailcow: false });
    const diff = diffRecords(renderProfile(withVerify, vars("example.com")), [
      published("TXT", "example.com", "google-site-verification=abc"),
      published("A", "example.com", "203.0.113.10"),
      published("A", "example.com", "198.51.100.66"),
    ]);
    expect(diff.ops.map((op) => `${op.action} ${op.record.type} ${op.record.content}`)).toEqual([
      "delete A 198.51.100.66",
    ]);
  });

  describe("DMARC", () => {
    const at = "_dmarc.example.com";
    const row = (content: string, extra: Partial<Profile["records"][number]> = {}) =>
      profile([{ type: "TXT", name: "_dmarc.{domain}", content, ...extra }], { mailcow: false });
    const plan = (wanted: Profile, live: CfRecord[], domain = "example.com") => diffRecords(renderProfile(wanted, vars(domain)), live);

    test("adds a missing record, beside any other TXT at the name", () => {
      const live = [published("TXT", at, "some-verification=1"), published("TXT", "example.com", "v=spf1 -all")];
      expect(plan(row("v=DMARC1; p=none"), live).ops.map((op) => `${op.action} ${op.record.type} ${op.record.name} ${op.record.content}`))
        .toEqual([`create TXT ${at} v=DMARC1; p=none`]);
    });

    test.each([
      ["a stricter policy with reports", [published("TXT", at, "v=DMARC1; p=reject; sp=quarantine; rua=mailto:reports@example.com")]],
      ["a weaker policy than the row's", [published("TXT", at, "v=DMARC1; p=none; rua=mailto:reports@example.com")]],
      ["spaces around the version's =", [published("TXT", at, "v = DMARC1; p=reject")]],
      ["another TTL and letter case", [published("TXT", at, "V=dmarc1;p=quarantine", { ttl: 3600 })]],
      ["a CNAME to a hosted service", [published("CNAME", at, "example.com.dmarc-host.example")]],
      ["NS records to a hosted service", [published("NS", at, "ns1.dmarc-host.example")]],
      ["two records at one name", [published("TXT", at, "v=DMARC1; p=reject"), published("TXT", at, "v=DMARC1; p=none; pct=50")]],
    ])("keeps %s without counting it as a difference", (_, live) => {
      for (const wanted of [row("v=DMARC1; p=quarantine"), profile([{ type: "CNAME", name: "_dmarc.{domain}", content: "other-host.example" }], { mailcow: false })]) {
        const diff = plan(wanted, live);
        expect(diff.ops).toEqual([]);
        expect(diff.problems).toEqual([]);
        expect(diff.kept).toEqual(live);
        expect(diff.matched).toEqual([]);
        // The name stays the profile's to rely on, so no orphan removal takes it.
        expect(diff.names).toContain(at);
      }
    });

    test("a record exactly as the row has it matches, and one beside it is kept", () => {
      const same = published("TXT", at, "v=DMARC1; p=none");
      const other = published("TXT", at, "v=DMARC1; p=reject");
      expect(plan(row("v=DMARC1; p=none"), [same, other])).toMatchObject({ ops: [], matched: [same], kept: [other] });
    });

    test("a subdomain site leaves its zone's record alone and keeps its own", () => {
      const zone = published("TXT", at, "v=DMARC1; p=reject");
      const apexOnly = profile(PRESETS.find((preset) => preset.id === "dmarc")!.records);
      expect(plan(apexOnly, [zone], "shop.example.com").ops).toEqual([]);
      const own = plan(row("v=DMARC1; p=none"), [zone], "shop.example.com");
      expect(own.ops.map((op) => `${op.action} ${op.record.name}`)).toEqual(["create _dmarc.shop.example.com"]);
      expect(plan(row("v=DMARC1; p=none"), [zone, published("TXT", "_dmarc.shop.example.com", "v=DMARC1; p=reject")], "shop.example.com").ops).toEqual([]);
      const shared = profile([{ type: "TXT", name: "_dmarc.{zone}", content: "v=DMARC1; p=none" }], { mailcow: false });
      expect(plan(shared, [zone], "shop.example.com").ops).toEqual([]);
    });

    test("another row at the name of a hosted CNAME is a problem, never a reason to delete it", () => {
      const hosted = published("CNAME", at, "example.com.dmarc-host.example");
      const verify = { type: "TXT" as const, name: "_dmarc.{domain}", content: "verify=1" };
      for (const records of [[verify], [...row("v=DMARC1; p=none").records, verify], [verify, ...row("v=DMARC1; p=none").records]]) {
        const diff = plan(profile(records, { mailcow: false }), [hosted]);
        expect(diff.problems).toEqual([`${at} has a CNAME to a hosted DMARC service, which cannot share its name with other records`]);
        expect(diff.ops.filter((op) => op.action !== "create")).toEqual([]);
      }
    });

    test("the rest of the profile is still held to its rows", () => {
      const both = composeProfiles(null, { ...mailcowSeededProfile(), records: [...mailcowSeededProfile().records, ...row("v=DMARC1; p=none").records] })!;
      const diff = plan(both, [published("CNAME", at, "example.com.dmarc-host.example"), published("MX", "example.com", "old.example.net", { priority: 10 })]);
      expect(diff.ops.some((op) => op.action === "update" && op.record.type === "MX")).toBe(true);
      expect(diff.ops.some((op) => op.record.name === at)).toBe(false);
    });
  });
});
