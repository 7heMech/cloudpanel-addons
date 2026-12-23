import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UNMATCHED_GRACE_MS, firewallStatus, normalizePortRange, normalizeSource, parseUfwRules, planFirewall,
  readFirewallState, ruleKey, setProtocolsEnabled, setRuleProtocol, settleState, syncFirewall, ufwPort,
  type FirewallOptions, type FirewallState, type PanelRule, type UfwRule,
} from "../addons/firewall/protocols";

const ANYWHERE: PanelRule[] = [
  { id: 1, portRange: "22", source: "0.0.0.0/0" },
  { id: 2, portRange: "22", source: "::/0" },
  { id: 3, portRange: "443", source: "0.0.0.0/0" },
  { id: 4, portRange: "443", source: "::/0" },
];

/**
 * What CloudPanel's rebuild leaves: TCP for every rule, and UDP 443 for HTTP/3.
 * Written out the way ufw spells it for the plain sources and ranges these
 * tests use, rather than through the module's own conversions.
 */
function panelBuilt(rules: PanelRule[]): UfwRule[] {
  return [
    ...rules.map((rule) => ({ proto: "tcp" as const, port: rule.portRange.replace("-", ":"), src: rule.source.replace(/\/(32|128)$/, "") })),
    { proto: "udp", port: "443", src: "0.0.0.0/0" },
    { proto: "udp", port: "443", src: "::/0" },
  ];
}

test("sources and ports are compared the way ufw writes them", () => {
  expect(normalizeSource("0.0.0.0/0")).toEqual({ text: "0.0.0.0/0", v6: false });
  expect(normalizeSource("203.0.113.9/32")?.text).toBe("203.0.113.9");
  expect(normalizeSource("10.1.2.3/8")?.text).toBe("10.0.0.0/8");
  expect(normalizeSource("2001:DB8:0:0::1/128")).toEqual({ text: "2001:db8::1", v6: true });
  expect(normalizeSource("2001:db8:1:2:3:4:5:6/32")?.text).toBe("2001:db8::/32");
  expect(normalizeSource("::/0")?.text).toBe("::/0");
  for (const bad of ["", "any", "1.2.3", "1.2.3.4/33", "1.2.3.4/8/8", "::1::2", "1.2.3.4; reboot", "--dry-run"]) {
    expect(normalizeSource(bad)).toBeNull();
  }
  expect(ufwPort("22")).toBe("22");
  expect(ufwPort("8000-8100")).toBe("8000:8100");
  for (const bad of ["0", "70000", "9-1", "1:2", "22 ", "a"]) expect(ufwPort(bad)).toBeNull();
  expect(normalizePortRange(" 8000 - 8100 ")).toBe("8000-8100");
  expect(normalizePortRange("053")).toBe("53");
  expect(normalizePortRange("53,54")).toBeNull();
  expect(ruleKey(" 8000 - 8100 ", " 203.0.113.9/32 ")).toBe("8000-8100 203.0.113.9");
  expect(ruleKey("53", "any")).toBeNull();
});

test("only plain inbound allow rules are read from ufw's files", () => {
  const rules = parseUfwRules([
    "### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 in",
    "### tuple ### allow udp 8000:8100 0.0.0.0/0 any 203.0.113.9 in comment=6869",
    "### tuple ### allow any 443 0.0.0.0/0 any 0.0.0.0/0 in",
    "### tuple ### deny udp 53 0.0.0.0/0 any 0.0.0.0/0 in",
    "### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 OpenSSH - in",
    "-A ufw-user-input -p tcp --dport 22 -j ACCEPT",
  ].join("\n"));
  expect(rules).toEqual([
    { proto: "tcp", port: "22", src: "0.0.0.0/0" },
    { proto: "udp", port: "8000:8100", src: "203.0.113.9" },
  ]);
});

test("an entry is kept while a rule matches it, or while it waits for its first one", () => {
  const now = 1_000_000;
  const state: FirewallState = {
    protocols: { "22 0.0.0.0/0": "udp", "53 ::/0": "both", "51820 0.0.0.0/0": "udp", "60000 0.0.0.0/0": "udp" },
    unmatched: { "51820 0.0.0.0/0": now - 1000, "60000 0.0.0.0/0": now - UNMATCHED_GRACE_MS },
    managed: [],
  };
  // 22 matches; 53 matched once and its rule is gone; 51820 was just chosen; 60000 waited too long.
  expect(settleState(state, ANYWHERE, now)).toEqual({
    protocols: { "22 0.0.0.0/0": "udp", "51820 0.0.0.0/0": "udp" },
    unmatched: { "51820 0.0.0.0/0": now - 1000 },
    managed: [],
  });
  // Once its rule is saved it no longer waits, and goes with the rule.
  const saved = settleState(state, [...ANYWHERE, { id: 5, portRange: "51820", source: "0.0.0.0/0" }], now);
  expect(saved.unmatched).toEqual({});
  expect(settleState(saved, ANYWHERE, now).protocols).toEqual({ "22 0.0.0.0/0": "udp" });
});

test("TCP alone asks nothing of ufw", () => {
  expect(planFirewall(ANYWHERE, {}, [], panelBuilt(ANYWHERE))).toEqual({ commands: [], managed: [] });
});

test("UDP opens UDP and closes the TCP rule CloudPanel just added; additions go first", () => {
  const rules = [...ANYWHERE, { id: 5, portRange: "51820", source: "0.0.0.0/0" }, { id: 6, portRange: "3478-3479", source: "203.0.113.0/24" }];
  const plan = planFirewall(rules, { "51820 0.0.0.0/0": "udp", "3478-3479 203.0.113.0/24": "udp" }, [], panelBuilt(rules));
  expect(plan.commands).toEqual([
    ["allow", "proto", "udp", "from", "0.0.0.0/0", "to", "any", "port", "51820"],
    ["allow", "proto", "udp", "from", "203.0.113.0/24", "to", "any", "port", "3478:3479"],
    ["delete", "allow", "proto", "tcp", "from", "0.0.0.0/0", "to", "any", "port", "51820"],
    ["delete", "allow", "proto", "tcp", "from", "203.0.113.0/24", "to", "any", "port", "3478:3479"],
  ]);
  expect(plan.managed).toContainEqual({ proto: "tcp", port: "51820", src: "0.0.0.0/0" });
});

test("TCP and UDP opens UDP beside CloudPanel's TCP", () => {
  const rules = [...ANYWHERE, { id: 5, portRange: "53", source: "::/0" }];
  const plan = planFirewall(rules, { "53 ::/0": "both" }, [], panelBuilt(rules));
  expect(plan.commands).toEqual([["allow", "proto", "udp", "from", "::/0", "to", "any", "port", "53"]]);
  expect(plan.managed).toEqual([{ proto: "udp", port: "53", src: "::/0" }]);
});

test("a protocol applies only to rules with exactly its port range and source", () => {
  const rules = [...ANYWHERE, { id: 5, portRange: "53", source: "203.0.113.9/32" }, { id: 6, portRange: "53", source: "203.0.113.10" }];
  const plan = planFirewall(rules, { "53 203.0.113.9": "udp", "51820 0.0.0.0/0": "udp", "22 203.0.113.9": "udp" }, [], panelBuilt(rules));
  expect(plan.commands).toEqual([
    ["allow", "proto", "udp", "from", "203.0.113.9", "to", "any", "port", "53"],
    ["delete", "allow", "proto", "tcp", "from", "203.0.113.9", "to", "any", "port", "53"],
  ]);
});

test("a rule reusing an id another rule had keeps CloudPanel's TCP", () => {
  const before = [...ANYWHERE, { id: 5, portRange: "51820", source: "0.0.0.0/0" }];
  const protocols = { "51820 0.0.0.0/0": "udp" } as const;
  const applied = planFirewall(before, protocols, [], panelBuilt(before));
  // CloudPanel's table rebuilt: id 5 is now SSH from one address.
  const after = [...ANYWHERE, { id: 5, portRange: "22", source: "198.51.100.7" }];
  const present = [...panelBuilt(after), { proto: "udp" as const, port: "51820", src: "0.0.0.0/0" }];
  const plan = planFirewall(after, protocols, applied.managed, present);
  expect(plan.commands).toEqual([["delete", "allow", "proto", "udp", "from", "0.0.0.0/0", "to", "any", "port", "51820"]]);
});

test("UDP 443 stays CloudPanel's own when a 443 rule goes back to TCP", () => {
  const managed: UfwRule[] = [{ proto: "udp", port: "443", src: "0.0.0.0/0" }, { proto: "tcp", port: "443", src: "0.0.0.0/0" }];
  const present = panelBuilt(ANYWHERE).filter((rule) => !(rule.proto === "tcp" && rule.port === "443" && rule.src === "0.0.0.0/0"));
  const plan = planFirewall(ANYWHERE, {}, managed, present);
  expect(plan.commands).toEqual([["allow", "proto", "tcp", "from", "0.0.0.0/0", "to", "any", "port", "443"]]);
});

test("switching off puts back CloudPanel's own rules and leaves the operator's alone", () => {
  const rules = [...ANYWHERE, { id: 5, portRange: "51820", source: "0.0.0.0/0" }, { id: 6, portRange: "53", source: "0.0.0.0/0" }];
  const applied = planFirewall(rules, { "51820 0.0.0.0/0": "udp", "53 0.0.0.0/0": "both" }, [], panelBuilt(rules));
  const operator: UfwRule = { proto: "udp", port: "60000:61000", src: "0.0.0.0/0" };
  const present = [
    ...panelBuilt(rules).filter((rule) => !(rule.proto === "tcp" && rule.port === "51820")),
    { proto: "udp" as const, port: "51820", src: "0.0.0.0/0" },
    { proto: "udp" as const, port: "53", src: "0.0.0.0/0" },
    operator,
  ];
  const off = planFirewall(rules, {}, applied.managed, present);
  expect(off.commands).toEqual([
    ["allow", "proto", "tcp", "from", "0.0.0.0/0", "to", "any", "port", "51820"],
    ["delete", "allow", "proto", "udp", "from", "0.0.0.0/0", "to", "any", "port", "51820"],
    ["delete", "allow", "proto", "udp", "from", "0.0.0.0/0", "to", "any", "port", "53"],
  ]);
  expect(off.managed).toEqual([]);
  // A rule deleted in the panel takes nothing back with it.
  expect(planFirewall(ANYWHERE, {}, applied.managed, panelBuilt(ANYWHERE)).commands).toEqual([]);
});

// --- On disk, with a ufw that keeps its rules in the fixture's files ---------

const boxes: string[] = [];
afterEach(() => {
  for (const dir of boxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function box() {
  const dir = mkdtempSync(join(tmpdir(), "clp-firewall-"));
  boxes.push(dir);
  mkdirSync(join(dir, "ufw"));
  const panelDb = join(dir, "db.sq3");
  const db = new Database(panelDb, { create: true });
  db.exec("CREATE TABLE firewall_rule (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, port_range VARCHAR(255) NOT NULL, source VARCHAR(255) NOT NULL, description VARCHAR(255) DEFAULT NULL);");
  db.close();
  const tuples: UfwRule[] = [];
  const calls: string[] = [];
  const paths = {
    stateFile: join(dir, "state", "firewall.json"), lockFile: join(dir, "firewall.lock"), panelDb,
    userRules: join(dir, "ufw", "user.rules"), user6Rules: join(dir, "ufw", "user6.rules"), rootUid: process.getuid!(),
  };
  const write = () => {
    for (const [file, v6] of [[paths.userRules, false], [paths.user6Rules, true]] as const) {
      writeFileSync(file, tuples.filter((rule) => rule.src.includes(":") === v6)
        .map((rule) => `### tuple ### allow ${rule.proto} ${rule.port} ${v6 ? "::/0" : "0.0.0.0/0"} any ${rule.src} in\n`).join(""));
    }
  };
  const same = (a: UfwRule, b: UfwRule) => a.proto === b.proto && a.port === b.port && a.src === b.src;
  let clock = 0;
  const gateFile = join(dir, "state", "panel-gate.json");
  const lock = (on: boolean) => {
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(gateFile, JSON.stringify(on ? { on, level: "domain", domain: "panel.example.com", route: "tunnel", custom: true } : { on }), { mode: 0o600 });
  };
  const options: FirewallOptions = {
    paths,
    gate: { paths: { stateFile: gateFile, rootUid: process.getuid!() } },
    now: () => clock,
    sleep: (ms) => { clock += ms; },
    ufw: (args) => {
      calls.push(args.join(" "));
      const del = args[0] === "delete";
      const [, , proto, , src, , , , port] = del ? args.slice(1) : args;
      const rule = { proto: proto as "tcp" | "udp", port: port!, src: src! };
      const at = tuples.findIndex((item) => same(item, rule));
      if (del && at >= 0) tuples.splice(at, 1);
      if (!del && at < 0) tuples.push(rule);
      write();
      return { ok: true, stdout: "", stderr: "" };
    },
  };
  const addRule = (portRange: string, source: string) => {
    const db = new Database(panelDb);
    db.query("INSERT INTO firewall_rule (created_at, updated_at, port_range, source) VALUES ('now', 'now', ?, ?)").run(portRange, source);
    db.close();
  };
  const editRule = (id: number, portRange: string, source: string) => {
    const db = new Database(panelDb);
    db.query("UPDATE firewall_rule SET port_range = ?, source = ? WHERE id = ?").run(portRange, source, id);
    db.close();
  };
  const deleteRule = (id: number) => {
    const db = new Database(panelDb);
    db.query("DELETE FROM firewall_rule WHERE id = ?").run(id);
    db.close();
  };
  /** CloudPanel's own rebuild: `ufw reset`, then every row as TCP, then UDP 443. */
  const rebuild = () => {
    tuples.length = 0;
    const db = new Database(panelDb);
    const rows = db.query("SELECT id, port_range AS portRange, source FROM firewall_rule").all() as PanelRule[];
    db.close();
    tuples.push(...panelBuilt(rows));
    write();
  };
  return { dir, paths, options, tuples, calls, lock, addRule, editRule, deleteRule, rebuild, has: (rule: UfwRule) => tuples.some((item) => same(item, rule)) };
}

test("the forms, CloudPanel's rebuilds and switching off, end to end", () => {
  const b = box();
  b.addRule("22", "0.0.0.0/0");
  b.addRule("22", "::/0");
  b.rebuild();
  expect(syncFirewall("apply", b.options)).toBeNull();

  // The add form names the protocol; a pass that runs before CloudPanel saves the rule keeps it.
  setRuleProtocol({ portRange: "51820", source: "0.0.0.0/0", protocol: "udp" }, b.options);
  expect(syncFirewall("apply", b.options)).toBeNull();
  expect(readFirewallState(b.paths).protocols).toEqual({ "51820 0.0.0.0/0": "udp" });
  b.addRule("51820", "0.0.0.0/0");
  b.rebuild();
  expect(b.has({ proto: "tcp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(syncFirewall("apply", b.options)).toBe("2 ufw rules changed");
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(b.has({ proto: "tcp", port: "51820", src: "0.0.0.0/0" })).toBe(false);
  expect(readFirewallState(b.paths)).toMatchObject({ protocols: { "51820 0.0.0.0/0": "udp" }, unmatched: {} });
  expect(JSON.parse(readFileSync(b.paths.stateFile, "utf8"))).toMatchObject({ version: 2, protocols: { "51820 0.0.0.0/0": "udp" } });
  expect(firewallStatus(b.options)).toEqual({ available: true, enabled: true, protocols: { 3: "udp" }, udpPorts: ["51820"], closed: [] });

  // Another rule's change rebuilds ufw from CloudPanel's table; the UDP rule comes back.
  b.addRule("80", "0.0.0.0/0");
  b.rebuild();
  syncFirewall("apply", b.options);
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(b.has({ proto: "tcp", port: "51820", src: "0.0.0.0/0" })).toBe(false);
  expect(b.has({ proto: "tcp", port: "80", src: "0.0.0.0/0" })).toBe(true);
  b.calls.length = 0;
  expect(syncFirewall("apply", b.options)).toBeNull();
  expect(b.calls).toEqual([]);

  // The edit form makes it TCP and UDP.
  setRuleProtocol({ id: 3, portRange: "51820", source: "0.0.0.0/0", protocol: "both" }, b.options);
  b.rebuild();
  syncFirewall("apply", b.options);
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(b.has({ proto: "tcp", port: "51820", src: "0.0.0.0/0" })).toBe(true);

  // Switching System Tweaks off leaves exactly CloudPanel's own rules, and keeps the choice.
  syncFirewall("withdraw", b.options);
  const own = [...b.tuples];
  b.rebuild();
  expect(new Set(own.map((rule) => JSON.stringify(rule)))).toEqual(new Set(b.tuples.map((rule) => JSON.stringify(rule))));
  expect(readFirewallState(b.paths).protocols).toEqual({ "51820 0.0.0.0/0": "both" });
  // The watcher the withdrawal itself woke applies nothing while System Tweaks is off.
  expect(syncFirewall("apply", b.options)).toBeNull();
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(false);
  // Switching it on again puts the protocol back.
  expect(syncFirewall("restore", b.options)).toBe("1 ufw rule changed");
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(readFirewallState(b.paths).withdrawn).toBeUndefined();

  // The edit form moves the rule to 51821: the protocol goes with it and the old entry is forgotten.
  setRuleProtocol({ id: 3, portRange: "51821", source: "0.0.0.0/0", protocol: "both" }, b.options);
  b.editRule(3, "51821", "0.0.0.0/0");
  b.rebuild();
  syncFirewall("apply", b.options);
  expect(readFirewallState(b.paths).protocols).toEqual({ "51821 0.0.0.0/0": "both" });
  expect(b.has({ proto: "udp", port: "51821", src: "0.0.0.0/0" })).toBe(true);
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(false);

  // Deleting the rule in the panel forgets its protocol.
  b.deleteRule(3);
  b.rebuild();
  syncFirewall("apply", b.options);
  expect(readFirewallState(b.paths).protocols).toEqual({});
  expect(b.has({ proto: "udp", port: "51821", src: "0.0.0.0/0" })).toBe(false);
});

test("a choice from a form CloudPanel refused touches no other rule", () => {
  const b = box();
  b.addRule("22", "0.0.0.0/0");
  b.rebuild();
  // UDP chosen, then CloudPanel's validation stops the form: no rule is saved.
  setRuleProtocol({ portRange: "53", source: "203.0.113.9", protocol: "udp" }, b.options);
  // A rule on the same port from another source stays TCP.
  b.addRule("53", "0.0.0.0/0");
  b.rebuild();
  expect(syncFirewall("apply", b.options)).toBeNull();
  expect(b.has({ proto: "tcp", port: "53", src: "0.0.0.0/0" })).toBe(true);
  expect(b.has({ proto: "udp", port: "53", src: "0.0.0.0/0" })).toBe(false);
});

test("the forms' requests are checked before anything is stored", () => {
  const b = box();
  b.addRule("22", "0.0.0.0/0");
  b.addRule("8443", "0.0.0.0/0");
  const rule = (portRange: string, protocol: string, extra: Record<string, unknown> = {}) => ({ portRange, source: "0.0.0.0/0", protocol, ...extra });
  expect(() => setRuleProtocol(rule("22", "icmp"), b.options)).toThrow("protocol must be tcp, udp or both");
  expect(() => setRuleProtocol(rule("1:2", "udp"), b.options)).toThrow("Port Range must be");
  expect(() => setRuleProtocol(rule("53; ufw disable", "udp"), b.options)).toThrow("Port Range must be");
  expect(() => setRuleProtocol({ portRange: "53", source: "any", protocol: "udp" }, b.options)).toThrow("Source an address");
  // UDP alone on CloudPanel's own port would close the panel.
  for (const range of ["8443", "8443-8443"]) expect(() => setRuleProtocol(rule(range, "udp", { id: 2 }), b.options)).toThrow("CloudPanel itself is on port 8443");
  setRuleProtocol(rule("8443", "both", { id: 2 }), b.options);
  // The add form for a port range and source that already have a rule would change that rule.
  expect(() => setRuleProtocol(rule("22", "udp"), b.options)).toThrow("a rule for 22 from 0.0.0.0/0 already exists");
  expect(() => setRuleProtocol(rule("22", "udp", { id: 2 }), b.options)).toThrow("already exists");
  expect(() => setRuleProtocol(rule("22", "udp", { id: "1" }), b.options)).toThrow("already exists");
  setRuleProtocol(rule("22", "tcp"), b.options);
  setRuleProtocol(rule("22", "udp", { id: 1 }), b.options);
  setRuleProtocol(rule(" 53 ", "both"), b.options);
  expect(readFirewallState(b.paths).protocols).toEqual({ "8443 0.0.0.0/0": "both", "22 0.0.0.0/0": "udp", "53 0.0.0.0/0": "both" });
  expect(readFirewallState(b.paths).unmatched).toEqual({ "53 0.0.0.0/0": 0 });
  // TCP is CloudPanel's own, so choosing it deletes the entry.
  setRuleProtocol(rule("22", "tcp", { id: 1 }), b.options);
  setRuleProtocol(rule("53", "tcp"), b.options);
  expect(readFirewallState(b.paths)).toMatchObject({ protocols: { "8443 0.0.0.0/0": "both" }, unmatched: {} });
});

test("the id-keyed state of earlier builds reads as empty", () => {
  const b = box();
  mkdirSync(join(b.dir, "state"));
  writeFileSync(b.paths.stateFile, JSON.stringify({ version: 1, protocols: { 7: "udp" }, pending: [], managed: [] }), { mode: 0o600 });
  expect(readFirewallState(b.paths)).toEqual({ protocols: {}, unmatched: {}, managed: [] });
});

test("a box without ufw is left alone", () => {
  const b = box();
  const options = { ...b.options, paths: { ...b.paths, userRules: join(b.dir, "none"), user6Rules: join(b.dir, "none6") } };
  expect(syncFirewall("apply", options)).toBeNull();
  expect(firewallStatus(options)).toEqual({ available: false, enabled: true, protocols: {}, udpPorts: [], closed: [] });
});

test("the Protocol switch puts back CloudPanel's TCP, keeps the choices, and stays off through enabling Firewall", () => {
  const b = box();
  b.addRule("51820", "0.0.0.0/0");
  b.rebuild();
  setRuleProtocol({ portRange: "51820", source: "0.0.0.0/0", protocol: "udp", id: 1 }, b.options);
  syncFirewall("apply", b.options);
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(true);

  setProtocolsEnabled(false, b.options);
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(false);
  expect(b.has({ proto: "tcp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(readFirewallState(b.paths)).toMatchObject({ protocols: { "51820 0.0.0.0/0": "udp" }, off: true, withdrawn: true });
  expect(firewallStatus(b.options)).toMatchObject({ enabled: false });
  expect(() => setRuleProtocol({ portRange: "53", source: "0.0.0.0/0", protocol: "udp" }, b.options)).toThrow("switched off");

  // Neither the watcher nor enabling Firewall brings them back while the switch is off.
  b.rebuild();
  expect(syncFirewall("apply", b.options)).toBeNull();
  expect(syncFirewall("restore", b.options)).toBeNull();
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(false);

  setProtocolsEnabled(true, b.options);
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(b.has({ proto: "tcp", port: "51820", src: "0.0.0.0/0" })).toBe(false);
  expect(readFirewallState(b.paths).off).toBeUndefined();
  expect(firewallStatus(b.options)).toMatchObject({ enabled: true, udpPorts: ["51820"], closed: [] });
});

test("a withdrawal that failed part way is finished by the next watcher pass", () => {
  const b = box();
  b.addRule("51820", "0.0.0.0/0");
  b.rebuild();
  setRuleProtocol({ portRange: "51820", source: "0.0.0.0/0", protocol: "udp", id: 1 }, b.options);
  syncFirewall("apply", b.options);
  const working = b.options.ufw!;
  const failing: FirewallOptions = { ...b.options, ufw: (args) => args[0] === "delete" ? { ok: false, stdout: "", stderr: "busy" } : working(args) };
  expect(() => setProtocolsEnabled(false, failing)).toThrow("the switch is saved");
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(readFirewallState(b.paths)).toMatchObject({ off: true, withdrawn: true });
  expect(syncFirewall("apply", b.options)).toBe("1 ufw rule changed");
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(false);
  expect(b.has({ proto: "tcp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(syncFirewall("apply", b.options)).toBeNull();
});

test("a stale switch-off pass that runs after a switch-on leaves the protocols applied", () => {
  const b = box();
  b.addRule("51820", "0.0.0.0/0");
  b.rebuild();
  setRuleProtocol({ portRange: "51820", source: "0.0.0.0/0", protocol: "udp", id: 1 }, b.options);
  syncFirewall("apply", b.options);
  setProtocolsEnabled(false, b.options);
  setProtocolsEnabled(true, b.options);
  // The first request's pass, late: it reads the switch as it is now.
  syncFirewall("restore", b.options);
  expect(b.has({ proto: "udp", port: "51820", src: "0.0.0.0/0" })).toBe(true);
  expect(readFirewallState(b.paths).withdrawn).toBeUndefined();
});

test("the firewall watcher runs Firewall when ufw's rule files change", async () => {
  const { ADDONS } = await import("../addons/catalog");
  const { firewallUnits } = await import("../cli/provision");
  expect(Object.values(ADDONS).filter((spec) => spec.firewall).map((spec) => spec.name).sort()).toEqual(["firewall", "instatic"]);
  const units = firewallUnits();
  expect(units.path).toContain("PathChanged=/etc/ufw/user.rules\nPathChanged=/etc/ufw/user6.rules\nUnit=clp-addons-firewall.service");
  expect(units.service).toMatch(/ExecStart=\/\S+ sync-firewall\n/);
  expect(units.service).toContain("StartLimitIntervalSec=0");
});

const PANEL_RULE = (src: string): UfwRule => ({ proto: "tcp", port: "8443", src });

test("while Panel access is locked ufw has no 8443 whichever way it was opened, and Open puts CloudPanel's rules back", () => {
  const b = box();
  b.addRule("22", "0.0.0.0/0");
  b.addRule("8443", "0.0.0.0/0");
  b.addRule("8443", "203.0.113.9/32");
  b.addRule("8443", "::/0");
  b.rebuild();
  expect(firewallStatus(b.options).closed).toEqual([]);
  b.lock(true);
  expect(syncFirewall("apply", b.options)).toBe("3 ufw rules changed");
  expect(b.tuples.filter((rule) => rule.port === "8443")).toEqual([]);
  expect(b.has({ proto: "tcp", port: "22", src: "0.0.0.0/0" })).toBe(true);
  expect(firewallStatus(b.options).closed).toEqual([2, 3, 4]);
  // CloudPanel's next rebuild opens it again, and the watcher closes it.
  b.rebuild();
  syncFirewall("apply", b.options);
  expect(b.tuples.filter((rule) => rule.port === "8443")).toEqual([]);
  expect(syncFirewall("apply", b.options)).toBeNull();
  b.lock(false);
  expect(syncFirewall("apply", b.options)).toBe("3 ufw rules changed");
  for (const src of ["0.0.0.0/0", "203.0.113.9", "::/0"]) expect(b.has(PANEL_RULE(src))).toBe(true);
  expect(readFirewallState(b.paths).managed).toEqual([]);
  expect(syncFirewall("apply", b.options)).toBeNull();
});

test("the range CloudPanel's installer opens closes too, and comes back as the rule its page shows; a wider range of the operator's stays", () => {
  const b = box();
  b.addRule("8443", "0.0.0.0/0");
  b.addRule("8000-9000", "0.0.0.0/0");
  b.rebuild();
  b.tuples.splice(0, 1, { proto: "tcp", port: "8433:8443", src: "0.0.0.0/0" });
  b.options.ufw!(["allow", "proto", "tcp", "from", "::/0", "to", "any", "port", "8433:8443"]);
  b.lock(true);
  syncFirewall("apply", b.options);
  expect(b.tuples.some((rule) => rule.port === "8433:8443" || rule.port === "8443")).toBe(false);
  expect(b.has({ proto: "tcp", port: "8000:9000", src: "0.0.0.0/0" })).toBe(true);
  expect(firewallStatus(b.options).closed).toEqual([1]);
  b.lock(false);
  syncFirewall("apply", b.options);
  expect(b.tuples.filter((rule) => rule.port.includes("8443"))).toEqual([PANEL_RULE("0.0.0.0/0")]);
});

test("a rule for 8443 the operator added in ufw alone stays, as nothing could bring it back", () => {
  const b = box();
  b.addRule("8443", "0.0.0.0/0");
  b.rebuild();
  const own: UfwRule = { proto: "tcp", port: "8443", src: "198.51.100.7" };
  b.options.ufw!(["allow", "proto", "tcp", "from", own.src, "to", "any", "port", own.port]);
  b.lock(true);
  syncFirewall("apply", b.options);
  expect(b.tuples.filter((rule) => rule.port === "8443")).toEqual([own]);
  b.lock(false);
  syncFirewall("apply", b.options);
  expect(b.has(own)).toBe(true);
  expect(b.has(PANEL_RULE("0.0.0.0/0"))).toBe(true);
});

test("8443 stays closed with the Protocol switch off and through a withdrawal, until Panel access is Open", () => {
  const b = box();
  b.addRule("8443", "0.0.0.0/0");
  b.rebuild();
  setRuleProtocol({ id: 1, portRange: "8443", source: "0.0.0.0/0", protocol: "both" }, b.options);
  syncFirewall("apply", b.options);
  expect(b.has({ proto: "udp", port: "8443", src: "0.0.0.0/0" })).toBe(true);
  b.lock(true);
  syncFirewall("apply", b.options);
  expect(b.tuples.filter((rule) => rule.port === "8443")).toEqual([]);
  setProtocolsEnabled(false, b.options);
  expect(b.tuples.filter((rule) => rule.port === "8443")).toEqual([]);
  // Disabling Firewall while Nginx kept 8443 locked keeps ufw closed as well.
  syncFirewall("withdraw", b.options);
  expect(b.tuples.filter((rule) => rule.port === "8443")).toEqual([]);
  b.lock(false);
  syncFirewall("withdraw", b.options);
  expect(b.tuples.filter((rule) => rule.port === "8443")).toEqual([PANEL_RULE("0.0.0.0/0")]);
});

test("a ufw that will not close 8443 is reported and tried again", () => {
  const b = box();
  b.addRule("8443", "0.0.0.0/0");
  b.rebuild();
  b.lock(true);
  const broken = { ...b.options, ufw: () => ({ ok: false, stdout: "", stderr: "ERROR: could not acquire lock" }) };
  expect(() => syncFirewall("apply", broken)).toThrow("could not acquire lock");
  expect(syncFirewall("apply", b.options)).toBe("1 ufw rule changed");
});

test("a repair does not wait for ufw files that have long been quiet, and waits out ones just written", () => {
  const b = box();
  b.addRule("51820", "0.0.0.0/0");
  setRuleProtocol({ id: 1, portRange: "51820", source: "0.0.0.0/0", protocol: "udp" }, b.options);
  b.rebuild();
  syncFirewall("apply", b.options);

  const slept = (ago: number) => {
    let clock = Date.now() + ago;
    let total = 0;
    expect(syncFirewall("apply", { ...b.options, now: () => clock, sleep: (ms) => { clock += ms; total += ms; } })).toBeNull();
    return total;
  };
  b.rebuild();
  syncFirewall("apply", b.options);
  expect(slept(60_000)).toBe(0);
  expect(slept(0)).toBeGreaterThanOrEqual(1_000);
  // Missing mid-reset, so not quiet however old the other file is.
  rmSync(b.paths.user6Rules);
  expect(slept(60_000)).toBeGreaterThanOrEqual(2_000);
});
