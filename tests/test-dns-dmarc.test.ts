import { describe, expect, test } from "bun:test";
import { dmarcLoss, dmarcSection, editDmarc, readDmarc, sameDmarc } from "../addons/dns/dmarc";
import { composeProfiles, parseProfile, profileEffect, withDmarcFields, type Profile } from "../addons/dns/model";
import { diffRecords, renderProfile } from "../addons/dns/records";
import type { DnsRecord } from "../addons/dns/provider";

const at = "_dmarc.example.com";
const txt = (content: string) => ({ type: "TXT", content });
const row = (content: string, extra: Record<string, unknown> = {}) => ({ type: "TXT", name: "_dmarc.{domain}", content, ...extra });

describe("the fields of a DMARC value", () => {
  test("are its level and first report address, with the rest listed", () => {
    expect(readDmarc("v=DMARC1; p=none")).toEqual({ policy: "none", reports: "", kept: [] });
    expect(readDmarc("V=dmarc1;P=Reject ; sp=none; rua=mailto:A@example.com!10m , mailto:b@example.net;pct=50;")).toEqual({
      policy: "reject", reports: "a@example.com", kept: ["sp=none", "reports to b@example.net", "pct=50"],
    });
    expect(readDmarc("v=DMARC1; p=none; rua=https://reports.example")!).toMatchObject({ reports: "", kept: ["reports to https://reports.example"] });
    for (const unreadable of ["v=DMARC1", "v=DMARC1; p=block", "v=spf1 -all"]) expect(readDmarc(unreadable)).toBeNull();
  });

  test("saved as they were leave the value as written", () => {
    for (const content of ["v=DMARC1;p=quarantine;  sp=none ;rua=mailto:A@example.com!10m,mailto:b@example.net; adkim=s;", "v=DMARC1; P=NONE", "v=DMARC1; p=reject; rua=https://reports.example"]) {
      const fields = readDmarc(content)!;
      expect(editDmarc(content, fields.policy, fields.reports)).toBe(content);
    }
  });

  test.each([
    ["v=DMARC1; p=none; sp=reject; pct=20", "reject", "", "v=DMARC1; p=reject; sp=reject; pct=20"],
    ["v=DMARC1; p=none; sp=reject", "none", "dmarc@{domain}", "v=DMARC1; p=none; rua=mailto:dmarc@{domain}; sp=reject"],
    ["v=DMARC1; p=none; rua=mailto:a@example.com,mailto:b@example.net", "none", "c@example.com", "v=DMARC1; p=none; rua=mailto:c@example.com,mailto:b@example.net"],
    ["v=DMARC1; p=none; rua=mailto:a@example.com,mailto:b@example.net", "none", "", "v=DMARC1; p=none; rua=mailto:b@example.net"],
    ["v=DMARC1; p=none; rua=mailto:a@example.com; adkim=s", "none", "", "v=DMARC1; p=none; adkim=s"],
    ["v=DMARC1; p=none; rua=https://reports.example", "none", "a@example.com", "v=DMARC1; p=none; rua=mailto:a@example.com,https://reports.example"],
  ] as const)("%s to %s %s", (content, policy, reports, wanted) => {
    expect(editDmarc(content, policy, reports)).toBe(wanted);
    expect(readDmarc(wanted)).toMatchObject({ policy });
  });

  test("are shown for one TXT row only", () => {
    expect(dmarcSection([row("v=spf1 -all"), row("v=DMARC1; p=none")])).toMatchObject({ index: 1, policy: "none" });
    expect(dmarcSection([{ type: "CNAME", name: "_dmarc.{domain}", content: "dmarc-host.example" }])).toBeNull();
    expect(dmarcSection([row("v=DMARC1; p=none"), row("v=DMARC1; p=reject")])).toBeNull();
  });
});

test("the fields go back into the row they came from", () => {
  const mx = { type: "MX", name: "{domain}", content: "mail.example.net", priority: 10 };
  const own = row("v=DMARC1; p=none; sp=reject", { ttl: 3600 });
  expect(withDmarcFields([mx], { policy: "quarantine", reports: "DMARC@example.com ", row: own, index: 0 })).toMatchObject([
    { type: "TXT", name: "_dmarc.{domain}", content: "v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com; sp=reject", ttl: 3600, apexOnly: false }, { type: "MX" },
  ]);
  expect(withDmarcFields([mx], { policy: "none", reports: "", row: null, index: null })[1])
    .toMatchObject({ name: "_dmarc.{domain}", content: "v=DMARC1; p=none", apexOnly: true });
  expect(() => withDmarcFields([own], { policy: "none", reports: "" })).toThrow("not both");
  expect(() => withDmarcFields([], { policy: "block", reports: "" })).toThrow("choose what happens");
  for (const reports of ["nobody", "a@example.com; p=none", "a@example.com,b@example.com"]) {
    expect(() => withDmarcFields([], { policy: "none", reports })).toThrow("the address for DMARC reports");
  }
});

test("replacing is off unless a Mail profile with a DMARC row asks for it", () => {
  const base = { id: "mail", name: "Mail", role: "mail", records: [row("v=DMARC1; p=none")] };
  const off = parseProfile(base);
  expect("replaceDmarc" in off).toBe(false);
  expect(parseProfile({ ...base, replaceDmarc: true }).replaceDmarc).toBe(true);
  expect("replaceDmarc" in parseProfile({ ...base, records: [], replaceDmarc: true })).toBe(false);
  expect(() => parseProfile({ ...base, role: "http", replaceDmarc: true })).toThrow("only a Mail profile");
  expect(profileEffect(parseProfile({ ...base, replaceDmarc: true }))).not.toBe(profileEffect(off));
});

test.each([
  ["v=DMARC1; p=reject", "v=DMARC1; p=none", "Weaker DMARC: reject to none"],
  ["v=DMARC1; p=quarantine; sp=reject", "v=DMARC1; p=quarantine", "Weaker DMARC for subdomains: reject to quarantine"],
  ["v=DMARC1; p=reject", "v=DMARC1; p=reject; pct=25", "Weaker DMARC: for 25% of mail instead of 100%"],
  ["v=DMARC1; p=none; sp=none", "v=DMARC1; p=none; rua=mailto:a@example.com", null],
  ["v=DMARC1; p=quarantine; pct=10", "v=DMARC1; p=reject", null],
  ["v=DMARC1", "v=DMARC1; p=none", null],
])("%s to %s: %s", (was, now, loss) => {
  expect(dmarcLoss(txt(was), txt(now))).toBe(loss);
});

test("a level that is hosted elsewhere cannot be compared, and says so", () => {
  const hosted = { type: "CNAME", content: "example.com.dmarc-host.example" };
  expect(dmarcLoss(hosted, txt("v=DMARC1; p=reject"))).toContain("hosted at example.com.dmarc-host.example");
  expect(dmarcLoss(txt("v=DMARC1; p=reject"), hosted)).toContain("Replaces reject");
  expect(dmarcLoss(txt("v=DMARC1; p=none"), hosted)).toBeNull();
});

test("values that differ in spacing and order say the same", () => {
  expect(sameDmarc("v=DMARC1;p=Reject; rua=mailto:a@example.com;", "v=DMARC1; rua=mailto:a@example.com; p=reject")).toBe(true);
  expect(sameDmarc("v=DMARC1; p=reject", "v=DMARC1; p=reject; pct=50")).toBe(false);
});

describe("a profile that replaces DMARC", () => {
  let id = 0;
  const live = (type: string, content: string, extra: Partial<DnsRecord> = {}): DnsRecord =>
    ({ id: `r${++id}`, type, name: at, content, proxied: false, ttl: 1, priority: null, comment: null, ...extra });
  const profile = (records: unknown[]): Profile => parseProfile({ id: "mail", name: "Mail", role: "mail", records, replaceDmarc: true });
  const plan = (wanted: Profile, records: DnsRecord[]) => diffRecords(renderProfile(wanted, {
    domain: "example.com", zone: "example.com", ipv4: "203.0.113.10", ipv6: "", mailcowHost: "", mailcowSelector: null, mailcowDkim: null,
  }), records);
  const ops = (wanted: Profile, records: DnsRecord[]) => plan(wanted, records).ops.map((op) => `${op.action} ${op.record.type} ${op.record.content}`);
  const none = profile([row("v=DMARC1; p=none")]);

  test.each([
    ["another level", [live("TXT", "v=DMARC1; p=reject")], ["update TXT v=DMARC1; p=none"]],
    ["two records", [live("TXT", "v=DMARC1; p=reject"), live("TXT", "v=DMARC1; p=quarantine")], ["update TXT v=DMARC1; p=none", "delete TXT v=DMARC1; p=quarantine"]],
    ["a hosted CNAME", [live("CNAME", "dmarc-host.example")], ["delete CNAME dmarc-host.example", "create TXT v=DMARC1; p=none"]],
    ["NS to a host", [live("NS", "ns1.dmarc-host.example"), live("NS", "ns2.dmarc-host.example")],
      ["delete NS ns1.dmarc-host.example", "delete NS ns2.dmarc-host.example", "create TXT v=DMARC1; p=none"]],
    ["nothing", [], ["create TXT v=DMARC1; p=none"]],
  ])("writes over %s, and leaves other TXT there alone", (_, records, wanted) => {
    const other = live("TXT", "some-verification=1");
    expect(plan(none, [...records, other]).problems).toEqual([]);
    expect(ops(none, [...records, other])).toEqual(wanted);
  });

  test("leaves a record that says the same as it is written", () => {
    const same = live("TXT", "v=DMARC1;p=none;");
    expect(plan(none, [same])).toMatchObject({ ops: [], matched: [same], kept: [] });
  });

  test("can hand the name to a hosted service", () => {
    const hosted = profile([{ type: "CNAME", name: "_dmarc.{domain}", content: "dmarc-host.example" }]);
    expect(ops(hosted, [live("TXT", "v=DMARC1; p=reject")])).toEqual(["delete TXT v=DMARC1; p=reject", "create CNAME dmarc-host.example"]);
    expect(ops(hosted, [live("CNAME", "other-host.example")])).toEqual(["update CNAME dmarc-host.example"]);
  });

  test("still stops at a delegated domain", () => {
    expect(plan(none, [live("NS", "ns1.example.net", { name: "example.net" })]).problems).toEqual([]);
    const wanted = profile([{ ...row("v=DMARC1; p=none"), name: "_dmarc.shop.{domain}" }]);
    expect(plan(wanted, [live("NS", "ns1.example.net", { name: "shop.example.com" })]).problems[0]).toContain("delegated");
  });

  test("goes before an HTTP profile's DMARC row at the same name", () => {
    const http = parseProfile({ id: "web", name: "Web", role: "http", records: [row("v=DMARC1; p=reject"), row("site-check=1")] });
    expect(composeProfiles(http, none)).toMatchObject({ replaceDmarc: true, records: [{ content: "site-check=1" }, { content: "v=DMARC1; p=none" }] });
  });
});
