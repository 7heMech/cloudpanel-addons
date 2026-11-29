import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ftpPorts, planFor, serverRules, ufwTcpPorts, type Guard, type PlanContext } from "../addons/firewall/cloud-firewall";
import type { PanelRulePorts } from "../addons/firewall/protocols";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const row = (portRange: string, source: string, protocols: ("tcp" | "udp")[] = ["tcp"]): PanelRulePorts => ({ portRange, source, protocols });
const lines = (rows: PanelRulePorts[], web: boolean) => serverRules(rows, web).map((rule) => `${rule.protocol} ${rule.port} ${rule.sources.join(",")}`);

describe("the rules for CloudPanel's own rules", () => {
  const defaults = ["22", "80", "443", "8443"].flatMap((port) => [row(port, "0.0.0.0/0"), row(port, "::/0")]);

  test("CloudPanel's defaults keep only SSH, and HTTP/3 to anyone unless the sites answer only Cloudflare", () => {
    expect(lines(defaults, false)).toEqual(["tcp 22 0.0.0.0/0,::/0", "udp 443 0.0.0.0/0,::/0"]);
    expect(lines(defaults, true)).toEqual(["tcp 22 0.0.0.0/0,::/0"]);
  });

  test("each rule keeps its protocol and source in canonical form, ranges skip 80, 443 and 8443, and an unreadable source is left out", () => {
    const rows = [
      row("51820", "0.0.0.0/0", ["udp"]),
      row("53", "10.1.0.0/16", ["tcp", "udp"]),
      row("53", "10.0.0.0/8", ["tcp", "udp"]),
      row("3306", "203.0.113.9"),
      row("3306", "2001:DB8:0:0::1"),
      row("21-1024", "198.51.100.7/32"),
      row("8000-9000", "::/0"),
      row("443", "198.51.100.0/24", ["udp"]),
      row("9000", "office"),
    ];
    expect(lines(rows, true)).toEqual([
      "tcp 21-79 198.51.100.7/32",
      "tcp 53 10.0.0.0/8",
      "tcp 81-442 198.51.100.7/32",
      "tcp 444-1024 198.51.100.7/32",
      "tcp 3306 203.0.113.9/32,2001:db8::1/128",
      "tcp 8000-8442 ::/0",
      "tcp 8444-9000 ::/0",
      "udp 53 10.0.0.0/8",
      "udp 443 198.51.100.0/24",
      "udp 51820 0.0.0.0/0",
    ]);
    expect(lines(rows, false)).toContain("udp 443 0.0.0.0/0,::/0");
  });

  test("UDP 443 from anyone is cut with the sites on, from a limited source it stays", () => {
    const rows = [row("443", "0.0.0.0/0", ["udp"]), row("443", "203.0.113.5", ["udp"])];
    expect(lines(rows, true)).toEqual(["udp 443 203.0.113.5/32"]);
    expect(lines(rows, false)).toEqual(["udp 443 0.0.0.0/0,::/0"]);
  });

  test("the rules do not depend on the order CloudPanel lists its rules in", () => {
    const rows = [row("53", "10.0.0.0/8", ["udp"]), row("22", "::/0"), row("22", "0.0.0.0/0"), row("53", "10.0.0.0/8", ["udp"])];
    expect(serverRules(rows, true)).toEqual(serverRules([...rows].reverse(), true));
    expect(lines(rows, true)).toEqual(["tcp 22 0.0.0.0/0,::/0", "udp 53 10.0.0.0/8"]);
  });
});

describe("planning the firewall for CloudPanel's rules", () => {
  const guard = (name: string, ports: string[] = []): Guard => ({ name, rules: ports.map((port) => ({ protocol: "tcp", port, sources: ["0.0.0.0/0", "::/0"], accept: true })) });
  function context(attached: Guard[], rules: Guard | null = null): PlanContext<Guard> {
    const named = (name: string) => attached.find((each) => each.name === name) ?? null;
    return {
      serverName: "cp-1", attached,
      others: attached.filter((each) => !each.name.startsWith("clp-addons-")),
      cloudflare: { web: named("clp-addons-cloudflare-web"), panel: named("clp-addons-cloudflare-panel") },
      open: { web: named("clp-addons-open-web"), panel: named("clp-addons-open-panel") },
      fallsOpenNow: !attached.length, guard: (each) => each, fallsOpenAfter: (after) => !after.length,
      standIn: (role, access) => guard(access === "open" ? `clp-addons-open-${role}` : `clp-addons-cloudflare-${role}`, role === "web" ? ["80", "443"] : ["8443"]),
      rules,
      rulesStandIn: (web) => guard("clp-addons-rules-1", web ? ["22"] : ["22", "443"]),
    };
  }

  test("goes on with the first switch where nothing of the operator's is attached", () => {
    const plan = planFor(context([]), "web", true);
    expect(plan.rules?.name).toBe("clp-addons-rules-1");
    expect(plan.after.map((each) => each.name)).toEqual(["clp-addons-cloudflare-web", "clp-addons-open-panel", "clp-addons-rules-1"]);
  });

  test("is not added beside a firewall of the operator's, which already decides what else is closed", () => {
    expect(planFor(context([guard("office", ["22"])]), "web", true).rules).toBeNull();
  });

  test("stays while a switch is, follows the sites switch, and comes off with the last switch", () => {
    const mirror = guard("clp-addons-rules-1", ["22"]);
    const office = guard("office", ["22", "8443"]);
    const web = guard("clp-addons-cloudflare-web", ["80", "443"]);
    const panel = guard("clp-addons-cloudflare-panel", ["8443"]);
    const both = planFor(context([office, web, panel, mirror], mirror), "web", false);
    expect(both.rules?.rules.map((rule) => rule.port)).toEqual(["22", "443"]);
    const last = planFor(context([web, guard("clp-addons-open-panel", ["8443"]), mirror], mirror), "web", false);
    expect(last.rules).toBeNull();
    expect(last.after).toEqual([]);
  });
});

describe("ProFTPD's ports", () => {
  const listening = (process: string) => () => ({ ok: true, stdout: `LISTEN 0 32 *:21 *:* users:(("${process}",pid=7,fd=0))\n`, stderr: "" });

  test("port 21 and the passive range, only while ProFTPD listens", () => {
    const dir = mkdtempSync(join(tmpdir(), "proftpd-"));
    dirs.push(dir);
    mkdirSync(join(dir, "conf.d"));
    writeFileSync(join(dir, "proftpd.conf"), "ServerName x\n# PassivePorts 1 2\n");
    writeFileSync(join(dir, "conf.d", "passive.conf"), "PassivePorts 49152 49200\n", { mode: 0o644 });
    expect(ftpPorts(listening("proftpd"), dir, process.getuid!())).toEqual([[21, 21], [49152, 49200]]);
    expect(ftpPorts(listening("vsftpd"), dir, process.getuid!())).toEqual([]);
  });

  test("ufw's TCP ports, or every port while ufw is off", () => {
    const dir = mkdtempSync(join(tmpdir(), "ufw-"));
    dirs.push(dir);
    writeFileSync(join(dir, "ufw.conf"), "ENABLED=no\n");
    expect(ufwTcpPorts(dir)).toEqual([[1, 65535]]);
    writeFileSync(join(dir, "ufw.conf"), "ENABLED=yes\n");
    writeFileSync(join(dir, "user.rules"), [
      "### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 in",
      "### tuple ### allow any 21 0.0.0.0/0 any 203.0.113.0/24 in",
      "### tuple ### allow udp 51820 0.0.0.0/0 any 0.0.0.0/0 in",
      "### tuple ### allow tcp 49152:49200 0.0.0.0/0 any 0.0.0.0/0 in",
      "### tuple ### deny tcp 25 0.0.0.0/0 any 0.0.0.0/0 in",
    ].join("\n"));
    expect(ufwTcpPorts(dir)).toEqual([[22, 22], [21, 21], [49152, 49200]]);
  });
});
