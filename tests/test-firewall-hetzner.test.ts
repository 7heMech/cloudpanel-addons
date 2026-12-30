import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { tokenTemplates } from "../lib/cloudflare/tokens";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectHetzner, desiredRules, disconnectHetzner, followGateHetzner, hetznerGateClosed, hetznerSetupState, hetznerView, openRules, OWNER_SELECTOR,
  parseCloudflareRanges, readCloudflareRanges, rulesSignature, hetznerListChanged, setHetznerSites, setHetznerSsh, sshPorts, syncHetzner, type HetznerOptions,
} from "../addons/firewall/hetzner";
import { sshPortsToOpen } from "../addons/firewall/cloud-firewall";
import { followPanelGate } from "../addons/firewall/server-access";
import { withFileLock } from "../lib/file-lock";
import { dashboardView } from "../addons/firewall/app/views";
import { HetznerApi, hetznerServerId } from "../addons/firewall/hetzner-api";
import type { CommandResult } from "../lib/command";
import type { HetznerRule } from "../addons/firewall/hetzner-api";
import { providerReply } from "../addons/firewall/app/views";
import { FakeHetzner } from "./fixtures/hetzner-api";

const uid = process.getuid!();
const TOKEN = "hz0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const SERVER = 166224552;

// CloudPanel's file on the staging box, as `clpctl cloudflare:update:ips` writes it.
const CLOUDPANEL_IPS = `allow 173.245.48.0/20;
allow 103.21.244.0/22;
allow 103.22.200.0/22;
allow 103.31.4.0/22;
allow 141.101.64.0/18;
allow 108.162.192.0/18;
allow 190.93.240.0/20;
allow 188.114.96.0/20;
allow 197.234.240.0/22;
allow 198.41.128.0/17;
allow 162.158.0.0/15;
allow 104.16.0.0/13;
allow 104.24.0.0/14;
allow 172.64.0.0/13;
allow 131.0.72.0/22;
allow 2400:cb00::/32;
allow 2606:4700::/32;
allow 2803:f800::/32;
allow 2405:b500::/32;
allow 2405:8100::/32;
allow 2a06:98c0::/29;
allow 2c0f:f248::/32;
deny all;
`;
const CLOUDFLARE_V4 = "104.16.1.1";
const CLOUDFLARE_V6 = "2606:4700::1";
const RANGES = parseCloudflareRanges(CLOUDPANEL_IPS);

const ssh = (from = ["0.0.0.0/0", "::/0"], port = "22"): HetznerRule => ({ direction: "in", protocol: "tcp", port, source_ips: from });
const anyone = (port: string): HetznerRule => ({ direction: "in", protocol: "tcp", port, source_ips: ["0.0.0.0/0", "::/0"] });

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

interface Box {
  dir: string;
  options: HetznerOptions;
  dns: Map<string, string[]>;
  sshdPort: number;
}

/** One CloudPanel server: its state, its Cloudflare list, its sites and DNS answers, on a fake Hetzner. */
function box(fake: FakeHetzner, serverId: number | null = SERVER, sites: string[] = ["shop.example.com", "blog.example.com"]): Box {
  const dir = mkdtempSync(join(tmpdir(), "hetzner-test-"));
  dirs.push(dir);
  mkdirSync(join(dir, "sites"));
  writeFileSync(join(dir, "ips"), CLOUDPANEL_IPS, { mode: 0o644 });
  const db = new Database(join(dir, "panel.db"));
  db.exec("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT)");
  for (const site of sites) db.query("INSERT INTO site (domain_name) VALUES (?)").run(site);
  // CloudPanel's own rules on a new install.
  db.exec("CREATE TABLE firewall_rule (id INTEGER PRIMARY KEY, port_range TEXT, source TEXT)");
  for (const port of ["22", "80", "443", "8443"]) {
    for (const source of ["0.0.0.0/0", "::/0"]) db.query("INSERT INTO firewall_rule (port_range, source) VALUES (?, ?)").run(port, source);
  }
  db.close();
  const dns = new Map<string, string[]>(sites.map((site) => [site, [CLOUDFLARE_V4, CLOUDFLARE_V6]]));
  const state: Box = {
    dir, dns, sshdPort: 22,
    options: {
      paths: {
        tokenFile: join(dir, "state", "hetzner-token.json"),
        syncFile: join(dir, "state", "hetzner.json"),
        lockFile: join(dir, "locks", "hetzner.lock"),
        ranges: join(dir, "ips"),
        panelDb: join(dir, "panel.db"),
        nginxSitesDir: join(dir, "sites"),
        customDomain: join(dir, "clp_custom_domain"),
        customDomainVhost: join(dir, "custom-domain.conf"),
        protocolsFile: join(dir, "state", "protocols.json"),
        terminalConfig: join(dir, "terminal.conf"),
        vendor: join(dir, "sys_vendor"),
        rootUid: uid,
        panelUid: uid,
      },
      gate: { paths: { stateFile: join(dir, "state", "panel-gate.json"), lockFile: join(dir, "locks", "panel-gate.lock"), operationLockDir: join(dir, "locks"), rootUid: uid } },
      fetch: fake.fetchAs(serverId),
      sleep: async () => {},
      resolve: async (host) => dns.get(host) ?? [],
      run: (command) => command === "ss"
        ? { ok: true, stdout: `LISTEN 0 128 0.0.0.0:${state.sshdPort} 0.0.0.0:* users:(("sshd",pid=1003,fd=3))\nLISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=1,fd=4))\n`, stderr: "" }
        : command === "sshd" ? { ok: true, stdout: `port ${state.sshdPort}\n`, stderr: "" }
        : { ok: false, stdout: "", stderr: "" },
    },
  };
  return state;
}

/** The Panel gate as its state file has it. */
function gate(server: Box, on: boolean): void {
  mkdirSync(join(server.dir, "state"), { recursive: true });
  writeFileSync(join(server.dir, "state", "panel-gate.json"), JSON.stringify({ on, hostname: "cp.example.com" }), { mode: 0o600 });
}

const attachedNames = (fake: FakeHetzner) => fake.attachedTo(SERVER).map((firewall) => firewall.name).sort();

function customDomain(server: Box, name: string, addresses: string[]): void {
  writeFileSync(join(server.dir, "clp_custom_domain"), `${name}\n`);
  writeFileSync(join(server.dir, "custom-domain.conf"), "server {}\n");
  server.dns.set(name, addresses);
}

async function connected(fake: FakeHetzner, serverId = SERVER, sites?: string[]): Promise<Box> {
  const server = box(fake, serverId, sites);
  await connectHetzner({ token: TOKEN }, server.options);
  return server;
}

/** Turns a switch, confirming the review it gets, as the page does. */
async function turn(server: Box, enabled: boolean) {
  const first = await setHetznerSites(enabled, undefined, server.options);
  if (!("review" in first)) return first;
  return setHetznerSites(enabled, first.review.digest, server.options, first.review.typed);
}

/** Hetzner carrying out the POSTs `match` picks, but never saying it finished. */
function stillRunning(fake: FakeHetzner, match: (url: string, body: string) => boolean): HetznerOptions["fetch"] {
  const api = fake.fetchAs(SERVER);
  return async (url, init) => {
    if (url.endsWith("/actions/77")) return new Response(JSON.stringify({ action: { id: 77, status: "running" } }));
    const reply = await api(url, init);
    if (init?.method !== "POST" || !match(url, String(init.body))) return reply;
    return new Response(JSON.stringify({ ...await reply.json() as object, actions: [{ id: 77, status: "running" }] }), { status: reply.status });
  };
}

const OPEN_PANEL = { "managed-by": "clp-addons", "clp-addons-role": "panel", "clp-addons-access": "open" };
const RULES_LABELS = { "managed-by": "clp-addons", "clp-addons-role": "rules", "clp-addons-server": String(SERVER) };

async function refusal(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { return (error as Error).message; }
  throw new Error("expected a refusal");
}

describe("Cloudflare's list", () => {
  test("CloudPanel's own file parses to its 22 ranges, IPv4 first", () => {
    expect(RANGES).toHaveLength(22);
    expect(RANGES[0]).toBe("103.21.244.0/22");
    expect(RANGES.findIndex((range) => range.includes(":"))).toBe(15);
  });

  test("anything but allow lines with network ranges is refused", () => {
    expect(() => parseCloudflareRanges("")).toThrow("lists no ranges");
    expect(() => parseCloudflareRanges("deny all;\n")).toThrow("lists no ranges");
    expect(() => parseCloudflareRanges("allow 173.245.48.0/20;\n")).toThrow("no IPv6 ranges");
    expect(() => parseCloudflareRanges("allow 2400:cb00::/32;\n")).toThrow("no IPv4 ranges");
    expect(() => parseCloudflareRanges(`${CLOUDPANEL_IPS}<html>`)).toThrow("line 24 is not an allow line");
    expect(() => parseCloudflareRanges("allow 173.245.48.0/20\nallow 2400:cb00::/32;")).toThrow("line 1");
    expect(() => parseCloudflareRanges("allow 173.245.48.1/20;\nallow 2400:cb00::/32;")).toThrow("not a network address");
    expect(() => parseCloudflareRanges("allow 0.0.0.0/0;\nallow 2400:cb00::/32;")).toThrow("wider than any Cloudflare range");
    expect(() => parseCloudflareRanges("allow all;\nallow 2400:cb00::/32;")).toThrow("line 1");
  });

  test("a missing, untrusted or malformed file changes nothing and says why", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("ssh", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    const before = structuredClone(fake.firewalls);
    const writes = fake.writes().length;

    writeFileSync(join(server.dir, "ips"), "");
    await expect(syncHetzner("repair", server.options)).rejects.toThrow("are unusable: it lists no ranges; the rules of clp-addons-cloudflare-web were not changed");
    rmSync(join(server.dir, "ips"));
    await expect(syncHetzner("repair", server.options)).rejects.toThrow("are missing");
    writeFileSync(join(server.dir, "ips"), CLOUDPANEL_IPS);
    chmodSync(join(server.dir, "ips"), 0o666);
    expect(() => readCloudflareRanges(server.options)).toThrow("are not in a trusted regular file");
    expect(fake.writes()).toHaveLength(writes);
    expect(fake.firewalls).toEqual(before);
  });
});

describe("rules", () => {
  test("the rules are the same on every server, however its file orders or spells the list", () => {
    const shuffled = parseCloudflareRanges(`deny all;\n${CLOUDPANEL_IPS.split("\n").reverse().join("\n")}\nallow 2606:4700:0:0::/32;\n  allow 2A06:98C0::/29 ;\n`);
    expect(desiredRules("web", shuffled)).toEqual(desiredRules("web", RANGES));
    expect(desiredRules("web", RANGES).map((rule) => rule.port)).toEqual(["80", "443"]);
    expect(desiredRules("panel", RANGES).map((rule) => rule.port)).toEqual(["8443"]);
  });

  test("the signature ignores order and spelling, and catches any change in what is allowed", () => {
    const rules = desiredRules("web", RANGES);
    const respelled = [...rules].reverse().map((rule) => ({
      ...rule, source_ips: [...rule.source_ips!].reverse().map((ip) => ip.replace("2606:4700::/32", "2606:4700:0::/32")), destination_ips: [],
    }));
    expect(rulesSignature(respelled)).toBe(rulesSignature(rules));
    const fewer = rules.map((rule) => ({ ...rule, source_ips: rule.source_ips!.slice(1) }));
    expect(rulesSignature(fewer)).not.toBe(rulesSignature(rules));
    expect(rulesSignature([...rules, ssh()])).not.toBe(rulesSignature(rules));
    expect(rulesSignature(rules.map((rule) => ({ ...rule, port: "1-65535" })))).not.toBe(rulesSignature(rules));
  });

  test("two servers in one project share one firewall per role, and neither rewrites what the other wrote", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.servers.set(2, "cp-fra-2");
    fake.firewall("ssh", [ssh()], [SERVER, 2]);
    const one = await connected(fake);
    const two = await connected(fake, 2);
    await turn(one, true);
    await turn(two, true);
    const owned = fake.firewalls.filter((firewall) => firewall.labels["managed-by"] === "clp-addons");
    expect(owned.map((firewall) => firewall.name)).toEqual(["clp-addons-cloudflare-web"]);
    expect(owned[0]!.applied_to.map((entry) => entry.server!.id).sort((a, b) => a - b)).toEqual([2, SERVER]);
    const writes = fake.writes().length;
    expect(await syncHetzner("repair", one.options)).toBeNull();
    expect(await syncHetzner("repair", two.options)).toBeNull();
    expect(fake.writes()).toHaveLength(writes);
  });

  test("repair puts back a rule changed in Hetzner's console, and writes nothing when nothing differs", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("ssh", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    const web = fake.firewalls.find((firewall) => firewall.name === "clp-addons-cloudflare-web")!;
    web.rules = [...web.rules, anyone("443")];
    expect(await syncHetzner("repair", server.options)).toBe("1 Hetzner firewall set to Cloudflare's list");
    expect(rulesSignature(web.rules)).toBe(rulesSignature(desiredRules("web", RANGES)));
    const writes = fake.writes().length;
    expect(await syncHetzner("repair", server.options)).toBeNull();
    expect(fake.writes()).toHaveLength(writes);
  });

  test("the list watcher asks Hetzner nothing until the list changes", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("ssh", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    const calls = fake.calls.length;
    expect(hetznerListChanged(server.options)).toBe(false);
    writeFileSync(join(server.dir, "ips"), CLOUDPANEL_IPS.replace("allow 131.0.72.0/22;\n", ""));
    expect(hetznerListChanged(server.options)).toBe(true);
    expect(fake.calls).toHaveLength(calls);
    expect(await syncHetzner("repair", server.options)).toBe("1 Hetzner firewall set to Cloudflare's list");
    expect(hetznerListChanged(server.options)).toBe(false);
    expect(fake.firewalls.find((firewall) => firewall.name === "clp-addons-cloudflare-web")!.rules[0]!.source_ips).not.toContain("131.0.72.0/22");
  });

  test("a server whose list is older leaves the firewall to the server with the newer one", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.servers.set(2, "cp-fra-2");
    fake.firewall("ssh", [ssh()], [SERVER, 2]);
    const fresh = await connected(fake);
    const stale = await connected(fake, 2);
    writeFileSync(join(fresh.dir, "ips"), CLOUDPANEL_IPS.replace("allow 131.0.72.0/22;\n", ""));
    const old = new Date(Date.now() - 86_400_000);
    utimesSync(join(stale.dir, "ips"), old, old);
    await turn(fresh, true);
    const web = fake.firewalls.find((firewall) => firewall.name === "clp-addons-cloudflare-web")!;
    const written = JSON.stringify(web.rules);
    expect(await syncHetzner("repair", stale.options)).toBe("1 Hetzner firewall follows a newer Cloudflare list from another server");
    expect(JSON.stringify(web.rules)).toBe(written);
    expect(await syncHetzner("repair", fresh.options)).toBeNull();
  });

  test("repair puts back an open firewall's fixed rules", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    await turn(server, false);
    const open = fake.firewalls.find((firewall) => firewall.name === "clp-addons-open-web")!;
    open.rules = [anyone("80")];
    expect(await syncHetzner("repair", server.options)).toBe("1 Hetzner firewall open to anyone put back");
    expect(open.rules).toEqual(openRules("web"));
  });

  test("repair deletes an owned firewall nothing uses, and never one without the label", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("clp-addons-cloudflare-panel", desiredRules("panel", RANGES), [], { "managed-by": "clp-addons", "clp-addons-role": "panel" });
    fake.firewall("someone-elses", [anyone("443")], []);
    const server = await connected(fake);
    expect(await syncHetzner("repair", server.options)).toBe("1 unused Hetzner firewall deleted");
    expect(fake.firewalls.map((firewall) => firewall.name)).toEqual(["someone-elses"]);
  });
});

describe("safeguards", () => {
  test("on a server with no firewall yet, CloudPanel's rules stay open, and the review names every port that still closes", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    server.sshdPort = 2222;
    const db = new Database(join(server.dir, "panel.db"));
    db.query("INSERT INTO firewall_rule (port_range, source) VALUES ('51820', '0.0.0.0/0')").run();
    db.close();
    writeFileSync(join(server.dir, "state", "protocols.json"), JSON.stringify({ version: 2, protocols: { "51820 0.0.0.0/0": "udp" } }), { mode: 0o600 });
    const first = await setHetznerSites(true, undefined, server.options);
    if (!("review" in first)) throw new Error("expected a review");
    expect(first.review.text).toContain("Port 8443 stays open to anyone through clp-addons-open-panel. What CloudPanel's Firewall page opens stays open through clp-addons-rules-166224552.");
    expect(first.review.text).toContain("HTTP/3 straight to this server (UDP 443) stops; Cloudflare reaches the sites over TCP.");
    expect(first.review.closes).toEqual(["SSH and SFTP on port 2222"]);
    // Nothing was attached before, so more than the listed ports closes.
    expect(first.review.warnings).toEqual(["No firewall was attached yet, so every port the addon's firewalls do not open closes too, including"]);
    expect(first.review.typed).toBe("cp-fra-1");
    expect(first.review.wayBack).toBe("Hetzner Console still gives a root shell.");
    writeFileSync(join(server.dir, "terminal.conf"), "");
    const again = await setHetznerSites(true, undefined, server.options);
    expect("review" in again && again.review.wayBack).toContain("as does Terminal for administrators root has allowed");
    expect(fake.writes()).toEqual([]);

    await turn(server, true);
    expect(fake.attachedTo(SERVER).map((firewall) => firewall.name).sort()).toEqual(["clp-addons-cloudflare-web", "clp-addons-open-panel", "clp-addons-rules-166224552"]);
    expect(fake.firewalls.find((firewall) => firewall.name === "clp-addons-open-panel")!.rules).toEqual(openRules("panel"));
    const mirror = fake.firewalls.find((firewall) => firewall.name === "clp-addons-rules-166224552")!;
    expect(mirror.labels).toEqual({ "managed-by": "clp-addons", "clp-addons-role": "rules", "clp-addons-server": String(SERVER) });
    expect(mirror.rules.map((rule) => `${rule.protocol} ${rule.port} ${rule.source_ips!.join(",")}`)).toEqual(["tcp 22 0.0.0.0/0,::/0", "udp 51820 0.0.0.0/0"]);
    // The first to go on, so SSH never closes.
    expect(fake.writes()[0]!.body).toMatchObject({ name: "clp-addons-rules-166224552" });
    const view = await hetznerView(server.options);
    expect(view.state === "connected" && view.sshClosed).toEqual([2222]);
    expect(view.state === "connected" && view.panel).toEqual({ open: "clp-addons-open-panel", drift: [] });
    expect(view.state === "connected" && view.rules).toEqual({ name: "clp-addons-rules-166224552", current: true });
    expect(view.state === "connected" && view.others).toEqual([]);
  });

  test("the typed name is checked by the root action, not only the page", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    server.sshdPort = 2222;
    const first = await setHetznerSites(true, undefined, server.options);
    if (!("review" in first)) throw new Error("expected a review");
    expect(await refusal(setHetznerSites(true, first.review.digest, server.options))).toBe("Type the server's name, cp-fra-1, to confirm");
    expect(await refusal(setHetznerSites(true, first.review.digest, server.options, "cp-fra-2"))).toContain("Type the server's name");
    expect(fake.writes()).toEqual([]);
  });

  test("an sshd port neither ss nor its configuration names counts as 22", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    const db = new Database(join(server.dir, "panel.db"));
    db.query("DELETE FROM firewall_rule WHERE port_range = '22'").run();
    db.close();
    server.options.run = () => ({ ok: false, stdout: "", stderr: "" });
    const first = await setHetznerSites(true, undefined, server.options);
    expect("review" in first && first.review.closes[0]).toBe("SSH and SFTP on port 22");
  });

  test("CloudPanel's rules that cannot be read refuse turning on, change nothing, and still let a switch go off", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    const mirror = fake.firewalls.find((firewall) => firewall.name === "clp-addons-rules-166224552")!;
    const rules = structuredClone(mirror.rules);
    writeFileSync(join(server.dir, "state", "protocols.json"), "{}", { mode: 0o666 });
    chmodSync(join(server.dir, "state", "protocols.json"), 0o666);
    const writes = fake.writes().length;
    await expect(syncHetzner("rules", server.options)).rejects.toThrow("clp-addons-rules-166224552 was not changed");
    await expect(syncHetzner("repair", server.options)).rejects.toThrow("clp-addons-rules-166224552 was not changed");
    expect(fake.writes()).toHaveLength(writes);
    expect(mirror.rules).toEqual(rules);
    const off = await setHetznerSites(false, undefined, server.options);
    expect("review" in off && off.review.warnings[0]).toBe("CloudPanel's Firewall rules could not be read, so only SSH and FTP were checked.");
    await turn(server, false);
    expect(fake.firewalls).toEqual([]);
    expect(await refusal(setHetznerSites(true, undefined, server.options))).toContain("Refused: CloudPanel's Firewall rules could not be read");
  });

  test("a switch whose Cloudflare firewall cannot be attached changes nothing", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("clp-addons-cloudflare-web", [anyone("80")], []);
    const server = await connected(fake);
    expect(await refusal(turn(server, true))).toContain("without the label managed-by=clp-addons; rename or delete it in Hetzner's console. What the change had already done was put back.");
    expect(fake.attachedTo(SERVER)).toEqual([]);
    expect(fake.firewalls.map((firewall) => firewall.name)).toEqual(["clp-addons-cloudflare-web"]);
  });

  test("a step Hetzner refuses puts back what the earlier ones did", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    const api = server.options.fetch!;
    server.options.fetch = async (url, init) => init?.method === "POST" && url.endsWith("/firewalls") && String(init.body).includes("clp-addons-open-panel")
      ? new Response(JSON.stringify({ error: { code: "invalid_input", message: "invalid input" } }), { status: 422 })
      : api(url, init);
    const message = await refusal(turn(server, true));
    expect(message).toContain("Could not attach clp-addons-open-panel");
    expect(message).toContain("What the change had already done was put back.");
    expect(fake.attachedTo(SERVER)).toEqual([]);
    expect(fake.firewalls).toEqual([]);
  });

  for (const [undo, pending] of [[503, true], [422, false]] as const) {
    test(`a step that fails still puts back the rest when one of those fails too, and an undo that answered ${undo} is ${pending ? "" : "not "}still pending`, async () => {
      const fake = new FakeHetzner(TOKEN);
      const server = await connected(fake);
      const api = server.options.fetch!;
      const named = (url: string) => fake.firewalls.find((firewall) => url.includes(`/firewalls/${firewall.id}/`))?.name;
      server.options.fetch = async (url, init) => {
        if (init?.method === "POST" && url.endsWith("/firewalls") && String(init.body).includes("clp-addons-open-panel")) {
          return new Response(JSON.stringify({ error: { code: "invalid_input", message: "invalid input" } }), { status: 422 });
        }
        if (init?.method === "POST" && url.includes("remove_from_resources") && named(url) === "clp-addons-cloudflare-web") {
          return new Response(JSON.stringify({ error: { code: "service_error", message: "try again later" } }), { status: undo });
        }
        return api(url, init);
      };
      expect(await refusal(turn(server, true))).toBe("Could not attach clp-addons-open-panel: Hetzner: invalid input (invalid_input). Putting back what the change had done failed too "
        + "(Could not attach clp-addons-cloudflare-web: Hetzner: try again later (service_error)); attached to this server now: clp-addons-cloudflare-web.");
      expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web"]);
      expect(typeof JSON.parse(readFileSync(join(server.dir, "state", "hetzner.json"), "utf8")).pendingAt).toBe(pending ? "number" : "undefined");
    });
  }

  test("a switch Hetzner may still carry out keeps what it attached, and what the gate closed", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    gate(server, true);
    const first = await setHetznerSites(true, undefined, server.options);
    if (!("review" in first)) throw new Error("expected a review");
    server.options.fetch = stillRunning(fake, (url, body) => url.endsWith("/firewalls") && body.includes('"clp-addons-cloudflare-web"'));
    expect(await refusal(setHetznerSites(true, first.review.digest, server.options, first.review.typed))).toBe("Could not attach clp-addons-cloudflare-web: Hetzner: "
      + "Hetzner is still applying the change. Hetzner may still carry it out, so what the change attached stays; reload the page in a minute to see what is attached.");
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", `clp-addons-rules-${SERVER}`]);
    expect(hetznerGateClosed(server.options)).toBe(true);
    server.options.fetch = fake.fetchAs(SERVER);
    gate(server, false);
    expect(await followGateHetzner(server.options)).toBe("Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access");
  });

  test("a switch Hetzner carries out late leaves 8443 for repair to open while Panel access is Open", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    const first = await setHetznerSites(true, undefined, server.options);
    if (!("review" in first)) throw new Error("expected a review");
    let now = Date.now();
    server.options.now = () => now;
    server.options.fetch = stillRunning(fake, (url, body) => url.endsWith("/firewalls") && body.includes('"clp-addons-cloudflare-web"'));
    expect(await refusal(setHetznerSites(true, first.review.digest, server.options, first.review.typed)))
      .toEndWith("Port 8443 may be closed until the next repair opens it.");
    expect(attachedNames(fake)).not.toContain("clp-addons-open-panel");
    server.options.fetch = fake.fetchAs(SERVER);
    now += 20 * 60_000;
    setSystemTime(now);
    try {
      expect(await syncHetzner("repair", server.options)).toContain("clp-addons-open-panel attached");
    } finally {
      setSystemTime();
    }
    expect(attachedNames(fake)).toContain("clp-addons-open-panel");
    expect(hetznerGateClosed(server.options)).toBe(false);
  });

  test("a refused switch records nothing about 8443", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    const first = await setHetznerSites(true, undefined, server.options);
    if (!("review" in first)) throw new Error("expected a review");
    const api = fake.fetchAs(SERVER);
    server.options.fetch = async (url, init) => init?.method === "POST" && url.endsWith("/firewalls") && String(init.body).includes('"clp-addons-cloudflare-web"')
      ? new Response(JSON.stringify({ error: { code: "invalid_input", message: "no" } }), { status: 422 }) : api(url, init);
    expect(await refusal(setHetznerSites(true, first.review.digest, server.options, first.review.typed))).toContain("What the change had already done was put back.");
    expect(hetznerGateClosed(server.options)).toBe(false);
  });

  test("SSH another firewall already closed is not the switch's doing, so nothing asks for a name", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh(), anyone("8443")], [SERVER]);
    const server = await connected(fake);
    server.sshdPort = 2222;
    const first = await setHetznerSites(true, undefined, server.options);
    if (!("review" in first)) throw new Error("expected a review");
    expect(first.review.closes).toEqual([]);
    expect(first.review.typed).toBe("");
    // A firewall elsewhere in the project does not count.
    fake.firewall("ssh-2222", [ssh(["203.0.113.7/32"], "2222")], [99]);
    await turn(server, true);
    const view = await hetznerView(server.options);
    expect(view.state === "connected" && view.sshClosed).toEqual([2222]);
  });

  test("sshd's port comes from ss, else from its configuration", () => {
    expect(sshPorts(() => ({ ok: true, stdout: `LISTEN 0 128 0.0.0.0:2222 0.0.0.0:* users:(("sshd",pid=9,fd=3))\nLISTEN 0 128 [::]:2222 [::]:* users:(("sshd",pid=9,fd=4))\n`, stderr: "" }))).toEqual([2222]);
    expect(sshPorts((command) => command === "ss"
      ? { ok: true, stdout: `LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("systemd",pid=1,fd=50))\n`, stderr: "" }
      : { ok: true, stdout: "port 22\nport 2200\naddressfamily any\n", stderr: "" })).toEqual([22]);
    expect(sshPorts((command) => command === "ss" ? { ok: false, stdout: "", stderr: "" } : { ok: true, stdout: "port 22\nport 2200\n", stderr: "" })).toEqual([22, 2200]);
    const forwarded = (command: string) => ({
      ok: true, stderr: "", stdout: command === "ss" ? [22, 8080].map((port) => `LISTEN 0 128 127.0.0.1:${port} 0.0.0.0:* users:(("sshd",pid=9,fd=3))\n`).join("") : "port 22\n",
    });
    expect(sshPorts(forwarded)).toEqual([22]);
    // sshd -T prints port 22 beside a ListenAddress that names another, and a container may hold 22.
    const elsewhere = (command: string) => ({
      ok: true, stderr: "", stdout: command === "ss"
        ? 'LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("docker-proxy",pid=8,fd=4))\nLISTEN 0 128 0.0.0.0:2222 0.0.0.0:* users:(("sshd",pid=9,fd=3))\n'
        : "port 22\nlistenaddress 0.0.0.0:2222\nlistenaddress [::]:2222\n",
    });
    expect(sshPorts(elsewhere)).toEqual([2222]);
    expect(sshPortsToOpen(elsewhere)).toEqual([2222]);
    // GatewayPorts lets a user forward a port to every address.
    const gateway = (command: string) => ({
      ok: true, stderr: "", stdout: command === "ss" ? [22, 8080].map((port) => `LISTEN 0 128 0.0.0.0:${port} 0.0.0.0:* users:(("sshd",pid=9,fd=3))\n`).join("") : "port 22\n",
    });
    expect(sshPorts(gateway)).toEqual([22]);
  });

  test("a second sshd with its own configuration counts, a port a session forwards beside it does not", () => {
    const run = (command: string): CommandResult => ({
      ok: true, stderr: "", stdout: command === "ss"
        ? [[22, 9], [2222, 10], [8080, 11]].map(([port, pid]) => `LISTEN 0 128 0.0.0.0:${port} 0.0.0.0:* users:(("sshd",pid=${pid},fd=3))\n`).join("")
        : command === "ps"
          ? "      9 sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups\n     10 sshd: /usr/sbin/sshd -f /etc/ssh/second [listener] 0 of 10-100 startups\n     11 sshd: site@pts/0\n"
          : command === "sshd" ? "port 22\n" : "",
    });
    expect(sshPorts(run)).toEqual([22, 2222]);
    expect(sshPortsToOpen(run)).toEqual([22]);
  });

  test("an active ssh.socket says SSH's port, which sshd's configuration does not know and sshd -T cannot print before the first login", () => {
    const socket = (state: string, sshd: CommandResult) => (command: string): CommandResult => command === "systemctl"
      ? { ok: true, stderr: "", stdout: `Listen=0.0.0.0:2222 (Stream)\nListen=[::]:2222 (Stream)\nActiveState=${state}\n` }
      : command === "ss" ? { ok: true, stderr: "", stdout: `LISTEN 0 4096 0.0.0.0:2222 0.0.0.0:* users:(("systemd",pid=1,fd=50))\n` } : sshd;
    const failed = { ok: false, stdout: "", stderr: "Missing privilege separation directory: /run/sshd" };
    expect(sshPorts(socket("active", failed))).toEqual([2222]);
    expect(sshPortsToOpen(socket("active", { ok: true, stdout: "port 22\n", stderr: "" }))).toEqual([2222]);
    expect(sshPorts(socket("inactive", { ok: true, stdout: "port 22\n", stderr: "" }))).toEqual([22]);
  });

  test("the sites switch names every hostname that reaches this server outside Cloudflare, aliases and the panel's included", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake, SERVER, ["shop.example.com", "blog.example.com", "old.example.org"]);
    server.dns.set("blog.example.com", ["46.225.93.37", CLOUDFLARE_V6]);
    server.dns.set("old.example.org", []);
    writeFileSync(join(server.dir, "sites", "shop.example.com.conf"), `server {
  listen 443 ssl;
  server_name shop.example.com www.shop.example.com  Store.Example.NET 203.0.113.9 *.wild.example.com _;
  proxy_ssl_server_name on;
}
`, { mode: 0o644 });
    server.dns.set("www.shop.example.com", ["46.225.93.37"]);
    server.dns.set("store.example.net", [CLOUDFLARE_V4]);
    customDomain(server, "cp.example.com", ["46.225.93.37"]);
    const first = await setHetznerSites(true, undefined, server.options);
    if (!("review" in first)) throw new Error("expected a review");
    expect(first.review.listLabel).toBe("Not on Cloudflare, so these stop answering");
    expect(first.review.text).not.toContain("Cloudflare.");
    expect(first.review.details).toEqual([
      "blog.example.com resolves to 46.225.93.37",
      "cp.example.com (CloudPanel) resolves to 46.225.93.37",
      "www.shop.example.com resolves to 46.225.93.37",
    ]);
    expect(fake.writes()).toEqual([]);
  });

  test("a firewall deleted by another server on every attempt fails the switch instead of reporting success", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    fake.firewall("clp-addons-cloudflare-web", desiredRules("web", RANGES), [7], { "managed-by": "clp-addons", "clp-addons-role": "web" });
    fake.applyNotFound = true;
    const server = await connected(fake);
    expect(await refusal(turn(server, true))).toContain("was deleted by another server each time it was attached");
  });

  test("only the review the operator saw makes the change", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake);
    const first = await setHetznerSites(true, undefined, server.options);
    if (!("review" in first)) throw new Error("expected a review");
    expect("review" in await setHetznerSites(true, "not-the-digest", server.options)).toBe(true);
    server.dns.set("shop.example.com", ["46.225.93.37"]);
    const changed = await setHetznerSites(true, first.review.digest, server.options);
    expect("review" in changed && changed.review.details).toEqual(["shop.example.com resolves to 46.225.93.37"]);
    expect(fake.writes()).toEqual([]);
  });

  test("another firewall that still lets anyone reach the port is named instead of success", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh(), anyone("80-443")], [SERVER]);
    const server = await connected(fake);
    const first = await setHetznerSites(true, undefined, server.options);
    expect("review" in first && first.review.warnings).toEqual(["No effect yet: 80 is still open to anyone through firewall office. 443 is still open to anyone through firewall office."]);
    const done = await turn(server, true);
    expect("notice" in done && done.notice).toContain("clp-addons-cloudflare-web is attached, but has no effect yet: 80 is still open to anyone");
    const view = await hetznerView(server.options);
    expect(view.state === "connected" && view.roles.web.stillOpen).toHaveLength(2);
    // Setup reads it as not done, after a switch, a repair or a page alike.
    expect(hetznerSetupState(server.options).seen).toEqual({ web: true, stillOpen: true });
    await syncHetzner("repair", server.options);
    expect(hetznerSetupState(server.options).seen).toEqual({ web: true, stillOpen: true });
    // Without Cloudflare's list there is no telling, so what was seen before stands.
    const ranges = readFileSync(join(server.dir, "ips"), "utf8");
    rmSync(join(server.dir, "ips"));
    await hetznerView({ ...server.options, now: () => Date.now() + 1000 });
    expect(hetznerSetupState(server.options).seen).toEqual({ web: true, stillOpen: true });
    writeFileSync(join(server.dir, "ips"), ranges, { mode: 0o644 });
    // A source inside Cloudflare's ranges does not count.
    fake.firewalls[0]!.rules = [ssh(), { direction: "in", protocol: "tcp", port: "443", source_ips: ["104.16.0.0/16"] }];
    const quiet = await hetznerView(server.options);
    expect(quiet.state === "connected" && quiet.roles.web.stillOpen).toEqual([]);
    await syncHetzner("repair", server.options);
    expect(hetznerSetupState(server.options).seen).toEqual({ web: true });
  });

  test("off puts the open firewall in the Cloudflare one's place where nothing else allows the ports", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh(), anyone("8443")], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    const off = await setHetznerSites(false, undefined, server.options);
    if (!("review" in off)) throw new Error("expected a review");
    expect(off.review.text).toBe("Anyone can reach ports 80 and 443 again: clp-addons-open-web takes the place of clp-addons-cloudflare-web on this server.");
    expect(off.review.danger).toBe(false);
    expect(off.review.closes).toEqual([]);
    expect(await turn(server, false)).toEqual({ notice: "Sites through Cloudflare only is off." });
    expect(fake.firewalls.map((firewall) => firewall.name)).toEqual(["office", "clp-addons-open-web"]);
    // On again, the open one comes off and, unused, goes.
    await turn(server, true);
    expect(fake.firewalls.map((firewall) => firewall.name)).toEqual(["office", "clp-addons-cloudflare-web"]);
  });

  test("a port another firewall closed on purpose is not opened, and one it allows needs no open firewall", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh(), anyone("80"), anyone("443")], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    expect(fake.attachedTo(SERVER).map((firewall) => firewall.name)).toEqual(["office", "clp-addons-cloudflare-web"]);
    await turn(server, false);
    expect(fake.attachedTo(SERVER).map((firewall) => firewall.name)).toEqual(["office"]);
  });

  test("an operator firewall that allows one of the ports keeps the other closed, and the review says so", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh(), anyone("80"), anyone("8443")], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    const off = await setHetznerSites(false, undefined, server.options);
    if (!("review" in off)) throw new Error("expected a review");
    expect(off.review.closes).toEqual(["TCP 443, opened on CloudPanel's Firewall page"]);
    expect(off.review.typed).toBe("cp-fra-1");
    await turn(server, false);
    expect(fake.attachedTo(SERVER).map((firewall) => firewall.name)).toEqual(["office"]);
  });

  test("a port only one address family keeps is reported for the other", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh(), anyone("8443"), { direction: "in", protocol: "tcp", port: "80-443", source_ips: ["0.0.0.0/0"] }], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    const off = await setHetznerSites(false, undefined, server.options);
    expect("review" in off && off.review.closes).toEqual(["TCP 80 over IPv6 and 443 over IPv6, opened on CloudPanel's Firewall page"]);
  });

  test("at Hetzner's limit of five, the switch takes off before it attaches, and refuses a sixth", async () => {
    const fake = new FakeHetzner(TOKEN);
    for (const name of ["one", "two"]) fake.firewall(name, [anyone("25")], [SERVER]);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    expect(fake.attachedTo(SERVER)).toHaveLength(4);
    fake.firewall("three", [anyone("26")], [SERVER]);
    expect(await turn(server, false)).toEqual({ notice: "Sites through Cloudflare only is off." });
    const order = fake.writes().map((call) => call.path).slice(-3);
    expect(order[0]).toContain("remove_from_resources");
    expect(fake.attachedTo(SERVER).map((firewall) => firewall.name)).toEqual(["one", "two", "office", "three", "clp-addons-open-web"]);
    fake.firewall("four", [anyone("27")], [SERVER]);
    expect(await refusal(setHetznerSites(true, undefined, server.options))).toContain("Hetzner allows at most 5 firewalls on a server");
  });

  test("an open firewall left beside its Cloudflare one is taken off", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    fake.firewall("clp-addons-open-web", openRules("web"), [SERVER], { "managed-by": "clp-addons", "clp-addons-role": "web", "clp-addons-access": "open" });
    const view = await hetznerView(server.options);
    expect(view.state === "connected" && view.roles.web.open).toBe("clp-addons-open-web");
    expect(await setHetznerSites(true, undefined, server.options)).toEqual({ notice: "Sites through Cloudflare only is on; clp-addons-open-web was still attached and is now off." });
    fake.firewall("clp-addons-open-web", openRules("web"), [SERVER], { "managed-by": "clp-addons", "clp-addons-role": "web", "clp-addons-access": "open" });
    expect(await syncHetzner("repair", server.options)).toBe("1 Hetzner firewall open to anyone taken off beside a Cloudflare one");
    expect(fake.attachedTo(SERVER).map((firewall) => firewall.name)).toEqual(["office", "clp-addons-cloudflare-web"]);
  });

  test("the last switch off takes every addon firewall off when nothing else is attached", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    const off = await setHetznerSites(false, undefined, server.options);
    expect("review" in off && off.review.text).toBe("clp-addons-cloudflare-web comes off, and no firewall stays on this server, so Hetzner lets anyone reach every port again. clp-addons-open-panel and clp-addons-rules-166224552 come off too.");
    await turn(server, false);
    expect(fake.firewalls).toEqual([]);
  });

  test("an owned firewall another server still uses is detached but kept", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.servers.set(2, "cp-fra-2");
    fake.firewall("office", [ssh(), anyone("80"), anyone("443")], [SERVER, 2]);
    const one = await connected(fake);
    const two = await connected(fake, 2);
    await turn(one, true);
    await turn(two, true);
    await turn(one, false);
    const web = fake.firewalls.find((firewall) => firewall.name === "clp-addons-cloudflare-web")!;
    expect(web.applied_to).toEqual([{ type: "server", server: { id: 2 } }]);
  });

  test("a firewall of the same name without the label is never touched", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const mine = fake.firewall("clp-addons-cloudflare-web", [anyone("80")], []);
    const server = await connected(fake);
    expect(await refusal(turn(server, true))).toContain("already exists in this Hetzner project without the label managed-by=clp-addons");
    expect(mine.rules).toEqual([anyone("80")]);
    expect(mine.applied_to).toEqual([]);
  });

  test("a token is removed even when Hetzner cannot be asked, with a warning", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    const api = server.options.fetch!;
    server.options.fetch = async (url, init) => url.startsWith("https://api.hetzner.cloud/")
      ? new Response(JSON.stringify({ error: { code: "service_error", message: "try again later" } }), { status: 503 })
      : api(url, init);
    const { notice } = await disconnectHetzner(server.options);
    expect(notice).toContain("The Hetzner token is removed");
    expect(notice).toContain("could not be asked what is attached to this server");
    expect((await hetznerView(server.options)).state).toBe("disconnected");
  });

  test("a token Hetzner refuses is removed, with the same warning", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    const api = server.options.fetch!;
    server.options.fetch = async (url, init) => url.startsWith("https://api.hetzner.cloud/")
      ? new Response(JSON.stringify({ error: { code: "unauthorized", message: "unable to authenticate" } }), { status: 401 })
      : api(url, init);
    const { notice } = await disconnectHetzner(server.options);
    expect(notice).toContain("could not be asked what is attached to this server (it refuses this token)");
  });

  test("a refused token is removed even when hetzner.json cannot be read", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    const api = server.options.fetch!;
    server.options.fetch = async (url, init) => url.startsWith("https://api.hetzner.cloud/")
      ? new Response(JSON.stringify({ error: { code: "unauthorized", message: "unable to authenticate" } }), { status: 401 })
      : api(url, init);
    writeFileSync(join(server.dir, "state", "hetzner.json"), "{ not json", { mode: 0o600 });
    const { notice } = await disconnectHetzner(server.options);
    expect(notice).toContain("Whether Panel access keeps port 8443 closed at Hetzner could not be read; check it there.");
    expect(hetznerSetupState(server.options).token).toBe(false);
  });

  test("a token is removed while neither the metadata service nor hetzner.json says which server this is, saying what is unknown", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    await turn(server, false);
    const api = server.options.fetch!;
    server.options.fetch = async (url, init) => {
      if (url.startsWith("http://169.254.169.254/")) throw new Error("timed out");
      return api(url, init);
    };
    writeFileSync(join(server.dir, "state", "hetzner.json"), "{ not json", { mode: 0o600 });
    const { notice } = await disconnectHetzner(server.options);
    expect(notice).toBe("The Hetzner token is removed. It stays valid in Hetzner until you delete it there. Hetzner's metadata service did not answer and hetzner.json could not be read, so which clp-addons firewalls stay attached to this server is unknown; check them in Hetzner Console. Whether Panel access keeps port 8443 closed at Hetzner could not be read; check it there.");
    expect(hetznerSetupState(server.options).token).toBe(false);
    expect(existsSync(join(server.dir, "state", "hetzner.json"))).toBe(false);
  });

  test("a range time far ahead of this server's clock does not hold the rules", async () => {
    const fake = new FakeHetzner(TOKEN);
    const ahead = String(Math.floor(Date.now() / 1000) + 10 * 86_400);
    const web = fake.firewall("clp-addons-cloudflare-web", [anyone("80")], [SERVER],
      { "managed-by": "clp-addons", "clp-addons-role": "web", "clp-addons-ranges-at": ahead });
    const server = await connected(fake);
    expect(await syncHetzner("repair", server.options)).toBe("1 Hetzner firewall set to Cloudflare's list; Hetzner firewall clp-addons-rules-166224552 attached for CloudPanel's Firewall rules");
    expect(rulesSignature(web.rules)).toBe(rulesSignature(desiredRules("web", RANGES)));
  });

  test("the token cannot be removed while one of its firewalls is attached here", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    expect(await refusal(disconnectHetzner(server.options))).toContain("Turn Sites through Cloudflare only off first");
    await turn(server, false);
    const { notice } = await disconnectHetzner(server.options);
    expect(notice).toContain("removed");
    expect(notice).toContain("clp-addons-open-web stays attached, so those ports stay open to anyone");
    expect((await hetznerView(server.options)).state).toBe("disconnected");
  });
});

describe("the firewall for CloudPanel's rules", () => {
  const MIRROR = `clp-addons-rules-${SERVER}`;
  const mirrorOf = (fake: FakeHetzner) => fake.firewalls.find((firewall) => firewall.name === MIRROR);
  const ruleLines = (firewall: { rules: HetznerRule[] } | undefined) => firewall?.rules.map((rule) => `${rule.protocol} ${rule.port} ${rule.source_ips!.join(",")}`);

  test("follows CloudPanel's rules and their protocols, asking Hetzner nothing until they change", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    expect(await syncHetzner("rules", server.options)).toBeNull();
    const calls = fake.calls.length;
    expect(await syncHetzner("rules", server.options)).toBeNull();
    expect(fake.calls).toHaveLength(calls);

    const db = new Database(join(server.dir, "panel.db"));
    db.query("INSERT INTO firewall_rule (port_range, source) VALUES ('51820', '2001:db8::/32')").run();
    db.close();
    writeFileSync(join(server.dir, "state", "protocols.json"), JSON.stringify({ version: 2, protocols: { "51820 2001:db8::/32": "both" } }), { mode: 0o600 });
    expect(await syncHetzner("rules", server.options)).toBe(`Hetzner firewall ${MIRROR} set to CloudPanel's Firewall rules`);
    expect(ruleLines(mirrorOf(fake))).toEqual(["tcp 22 0.0.0.0/0,::/0", "tcp 51820 2001:db8::/32", "udp 51820 2001:db8::/32"]);
    expect(await syncHetzner("repair", server.options)).toBeNull();
  });

  test("is not added beside a firewall of the operator's", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    expect(mirrorOf(fake)).toBeUndefined();
    expect(await syncHetzner("repair", server.options)).toBeNull();
    expect(mirrorOf(fake)).toBeUndefined();
  });

  test("the SSH switch opens sshd's port alone beside the operator's firewalls, as CloudPanel's page allows it", async () => {
    const fake = new FakeHetzner(TOKEN);
    const office = fake.firewall("Allow Cloudflare", [anyone("9000")], [SERVER]);
    const server = await connected(fake);
    const db = new Database(join(server.dir, "panel.db"));
    db.query("DELETE FROM firewall_rule WHERE port_range = '22' AND source = '::/0'").run();
    db.query("INSERT INTO firewall_rule (port_range, source) VALUES ('3306', '0.0.0.0/0')").run();
    await turn(server, true);
    const view = async () => { const seen = await hetznerView(server.options); return seen.state === "connected" ? { closed: seen.sshClosed, rules: seen.rules } : seen; };
    expect(await view()).toEqual({ closed: [22], rules: null });

    expect(await setHetznerSsh(true, server.options)).toEqual({ notice: "Hetzner lets SSH in again." });
    expect(attachedNames(fake)).toEqual(["Allow Cloudflare", "clp-addons-cloudflare-web", `clp-addons-rules-${SERVER}`]);
    expect(mirrorOf(fake)!.rules.map((rule) => [rule.port, rule.source_ips])).toEqual([["22", ["0.0.0.0/0"]]]);
    expect(await view()).toEqual({ closed: [], rules: { name: `clp-addons-rules-${SERVER}`, current: true, ssh: { ports: [22], spare: false } } });
    expect(await setHetznerSsh(true, server.options)).toEqual({ notice: "SSH is already open." });
    expect(await syncHetzner("repair", server.options)).toBeNull();

    // It follows CloudPanel's page, and never opens more than SSH there.
    db.query("UPDATE firewall_rule SET source = '198.51.100.7/32' WHERE port_range = '22'").run();
    expect(await syncHetzner("rules", server.options)).toContain("set to CloudPanel's Firewall rules");
    expect(mirrorOf(fake)!.rules.map((rule) => [rule.port, rule.source_ips])).toEqual([["22", ["198.51.100.7/32"]]]);

    expect(await setHetznerSsh(false, server.options)).toEqual({ notice: "Hetzner no longer lets SSH in." });
    expect(attachedNames(fake)).toEqual(["Allow Cloudflare", "clp-addons-cloudflare-web"]);
    expect(await syncHetzner("repair", server.options)).toBeNull();

    // Once no firewall of the operator's is left, it holds all of CloudPanel's rules, and so does the next one attached beside it.
    await setHetznerSsh(true, server.options);
    office.applied_to = [];
    await syncHetzner("repair", server.options);
    expect(mirrorOf(fake)!.rules.map((rule) => rule.port)).toEqual(["22", "3306"]);
    expect(mirrorOf(fake)!.labels).toEqual(RULES_LABELS);
    office.applied_to = [{ type: "server", server: { id: SERVER } }];
    expect(await syncHetzner("repair", server.options)).toBeNull();

    // The sites switch takes it off with the last of the addon's firewalls, and says what that closes.
    db.query("DELETE FROM firewall_rule WHERE port_range = '22'").run();
    db.close();
    await syncHetzner("repair", server.options);
    expect(await refusal(setHetznerSsh(true, server.options))).toContain("CloudPanel's own firewall does not open SSH on port 22 either. Add a rule for it under Admin → Security → Firewall first");
  });

  test("the SSH switch opens only the port that is closed, never one a user forwards, and keeps it while sshd cannot be read", async () => {
    const fake = new FakeHetzner(TOKEN);
    const office = fake.firewall("office", [ssh(["203.0.113.7/32"])], [SERVER]);
    const server = await connected(fake);
    const db = new Database(join(server.dir, "panel.db"));
    for (const port of ["2222", "8000-9000"]) db.query("INSERT INTO firewall_rule (port_range, source) VALUES (?, '0.0.0.0/0')").run(port);
    db.close();
    const listens = (ports: number[]) => (command: string) => ({
      ok: true, stderr: "", stdout: command === "ss" ? ports.map((port) => `LISTEN 0 128 127.0.0.1:${port} 0.0.0.0:* users:(("sshd",pid=9,fd=3))\n`).join("") : "port 22\nport 2222\n",
    });
    server.options.run = listens([22, 2222, 8080]);
    await turn(server, true);
    const view = async () => { const seen = await hetznerView(server.options); return seen.state === "connected" ? { closed: seen.sshClosed, ssh: seen.rules?.ssh } : seen; };
    expect(await view()).toEqual({ closed: [2222], ssh: undefined });
    await setHetznerSsh(true, server.options);
    expect(mirrorOf(fake)!.rules.map((rule) => rule.port)).toEqual(["2222"]);
    expect(mirrorOf(fake)!.labels["clp-addons-ports"]).toBe("2222");
    server.options.run = () => ({ ok: false, stdout: "", stderr: "" });
    expect(await syncHetzner("repair", server.options)).toBeNull();
    expect(await refusal(setHetznerSsh(true, server.options))).toContain("could not be read from its configuration");

    // sshd moved: a refused label write puts the earlier rules back.
    server.options.run = (command) => ({ ok: true, stderr: "", stdout: command === "ss" ? "" : "port 8022\n" });
    const rows = new Database(join(server.dir, "panel.db"));
    rows.exec("UPDATE firewall_rule SET port_range = '8022' WHERE port_range = '8000-9000'");
    rows.close();
    const api = server.options.fetch!;
    server.options.fetch = async (url, init) => init?.method === "PUT"
      ? new Response(JSON.stringify({ error: { code: "conflict", message: "conflict" } }), { status: 409 }) : api(url, init);
    expect(await refusal(setHetznerSsh(true, server.options))).toContain("Nothing was attached or taken off");
    expect(mirrorOf(fake)!.rules.map((rule) => rule.port)).toEqual(["2222"]);

    // Refused rules put the label back; where that fails too it is said, and repair finishes what was asked.
    let labelled = 0;
    const refuse = () => new Response(JSON.stringify({ error: { code: "conflict", message: "conflict" } }), { status: 409 });
    const rulesRefused = (back: boolean): NonNullable<HetznerOptions["fetch"]> => async (url, init) =>
      String(url).endsWith("/actions/set_rules") || (!back && init?.method === "PUT" && labelled++ > 0) ? refuse() : api(url, init);
    server.options.fetch = rulesRefused(true);
    expect(await refusal(setHetznerSsh(true, server.options))).toContain("was put back");
    expect(mirrorOf(fake)!.labels["clp-addons-ports"]).toBe("2222");
    server.options.fetch = rulesRefused(false);
    expect(await refusal(setHetznerSsh(true, server.options))).toContain("Putting back what the change had done failed too");
    server.options.fetch = api;
    await syncHetzner("repair", server.options);
    expect([mirrorOf(fake)!.labels["clp-addons-ports"], mirrorOf(fake)!.rules.map((rule) => rule.port)]).toEqual(["8022", ["8022"]]);
    server.options.run = listens([22, 2222]);
    await setHetznerSsh(true, server.options);
    expect(mirrorOf(fake)!.labels["clp-addons-ports"]).toBe("2222");

    // Rules Hetzner took without saying so in time keep their label, so repair does not close the new port again.
    server.options.run = (command) => ({ ok: true, stderr: "", stdout: command === "ss" ? "" : "port 8022\n" });
    server.options.fetch = async (url, init) => {
      const reply = await api(url, init);
      return String(url).endsWith("/actions/set_rules") ? new Response("", { status: 502 }) : reply;
    };
    expect(await refusal(setHetznerSsh(true, server.options))).toContain("Hetzner may still carry it out");
    server.options.fetch = api;
    await syncHetzner("repair", server.options);
    expect([mirrorOf(fake)!.labels["clp-addons-ports"], mirrorOf(fake)!.rules.map((rule) => rule.port)]).toEqual(["8022", ["8022"]]);
    server.options.run = listens([22, 2222]);
    await setHetznerSsh(true, server.options);

    // The operator's firewall opening it too is said, and turning the switch off then closes nothing.
    server.options.run = listens([22, 2222]);
    office.rules = [...office.rules, anyone("2222")];
    expect(await view()).toEqual({ closed: [], ssh: { ports: [2222], spare: true } });
    expect(await setHetznerSsh(false, server.options)).toEqual({ notice: "The addon's SSH rule is off; a firewall of yours still lets SSH in." });
  });

  test("a change made once the operator's firewall is gone clears the SSH-only mark, though the rules are the same", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    // As the SSH switch left it beside a firewall of the operator's, which is gone now.
    mirrorOf(fake)!.labels["clp-addons-ports"] = "22";
    gate(server, true);
    expect(await followGateHetzner(server.options)).toContain("clp-addons-open-panel taken off");
    expect(mirrorOf(fake)!.labels["clp-addons-ports"]).toBeUndefined();
  });

  test("turning the sites switch off names SSH among what closes with the firewall the SSH switch put on", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("Allow Cloudflare", [anyone("80"), anyone("443")], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    await setHetznerSsh(true, server.options);
    const off = await setHetznerSites(false, undefined, server.options);
    if (!("review" in off)) throw new Error("expected a review");
    expect(off.review.closes).toEqual(["SSH and SFTP on port 22"]);
    await turn(server, false);
    expect(attachedNames(fake)).toEqual(["Allow Cloudflare"]);
    expect(await refusal(setHetznerSsh(true, server.options))).toContain("Turn on Sites through Cloudflare only first");
  });

  test("stays beside the open firewalls once the sites switch is off, and opens HTTP/3 again", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    expect(ruleLines(mirrorOf(fake))).toEqual(["tcp 22 0.0.0.0/0,::/0"]);
    fake.firewall("office", [ssh(["203.0.113.7/32"])], [SERVER]);
    await turn(server, false);
    expect(attachedNames(fake)).toEqual(["clp-addons-open-panel", "clp-addons-open-web", MIRROR, "office"]);
    expect(ruleLines(mirrorOf(fake))).toEqual(["tcp 22 0.0.0.0/0,::/0", "udp 443 0.0.0.0/0,::/0"]);
    expect(await syncHetzner("repair", server.options)).toBeNull();
  });

  test("repair puts it on beside a switch turned on before it existed, and takes it off once no switch is on", async () => {
    const fake = new FakeHetzner(TOKEN);
    const web = fake.firewall("clp-addons-cloudflare-web", desiredRules("web", RANGES), [SERVER], { "managed-by": "clp-addons", "clp-addons-role": "web" });
    const server = await connected(fake);
    expect(await syncHetzner("repair", server.options)).toBe(`Hetzner firewall ${MIRROR} attached for CloudPanel's Firewall rules`);
    expect(ruleLines(mirrorOf(fake))).toEqual(["tcp 22 0.0.0.0/0,::/0"]);
    expect(await syncHetzner("repair", server.options)).toBeNull();
    // Taken off in Hetzner's console: alone, it would close the sites to everyone.
    web.applied_to = [];
    expect(await syncHetzner("repair", server.options)).toBe(`1 unused Hetzner firewall deleted; Hetzner firewall ${MIRROR} taken off with the last of the addon's firewalls`);
    expect(fake.firewalls).toEqual([]);
  });

  test("is this server's alone, found by label: another server's is left to it, and one without the label refuses the switch", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.servers.set(2, "cp-fra-2");
    const theirs = fake.firewall("clp-addons-rules-2", [anyone("22")], [2], { "managed-by": "clp-addons", "clp-addons-role": "rules", "clp-addons-server": "2" });
    const impostor = fake.firewall(MIRROR, [anyone("1-65535")], []);
    const server = await connected(fake);
    expect(await refusal(turn(server, true))).toContain(`A firewall named ${MIRROR} already exists in this Hetzner project without the label managed-by=clp-addons`);
    expect(fake.attachedTo(SERVER)).toEqual([]);
    expect(impostor.rules).toEqual([anyone("1-65535")]);
    fake.firewalls = fake.firewalls.filter((firewall) => firewall !== impostor);
    await turn(server, true);
    expect(theirs.applied_to).toEqual([{ type: "server", server: { id: 2 } }]);
    const view = await hetznerView(server.options);
    expect(view.state === "connected" && view.others).toEqual([]);
    expect(view.state === "connected" && view.rules).toEqual({ name: MIRROR, current: true });
    mirrorOf(fake)!.rules = [anyone("22"), anyone("3306")];
    const drifted = await hetznerView(server.options);
    expect(drifted.state === "connected" && drifted.rules).toEqual({ name: MIRROR, current: false });
  });

  test("the review names FTP that ufw lets in and CloudPanel's rules do not", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    const etc = join(server.dir, "etc");
    mkdirSync(join(etc, "proftpd"), { recursive: true });
    mkdirSync(join(etc, "ufw"));
    writeFileSync(join(etc, "proftpd", "proftpd.conf"), "PassivePorts 49152 49200\n", { mode: 0o644 });
    writeFileSync(join(etc, "ufw", "ufw.conf"), "ENABLED=yes\n");
    writeFileSync(join(etc, "ufw", "user.rules"), "### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 in\n");
    server.options.paths = { ...server.options.paths, proftpdDir: join(etc, "proftpd"), ufwDir: join(etc, "ufw") };
    server.options.run = (command) => command === "ss"
      ? { ok: true, stdout: `LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))\nLISTEN 0 32 *:21 *:* users:(("proftpd",pid=7,fd=0))\n`, stderr: "" }
      : { ok: false, stdout: "", stderr: "" };
    const closed = await setHetznerSites(true, undefined, server.options);
    expect("review" in closed && closed.review.closes).toEqual([]);
    writeFileSync(join(etc, "ufw", "user.rules"), "### tuple ### allow tcp 21 0.0.0.0/0 any 0.0.0.0/0 in\n### tuple ### allow tcp 49152:65535 0.0.0.0/0 any 0.0.0.0/0 in\n");
    const review = await setHetznerSites(true, undefined, server.options);
    if (!("review" in review)) throw new Error("expected a review");
    expect(review.review.closes).toEqual(["FTP on ports 21 and 49152-49200"]);
    expect(review.review.typed).toBe("cp-fra-1");
    const db = new Database(join(server.dir, "panel.db"));
    db.query("INSERT INTO firewall_rule (port_range, source) VALUES ('21', '0.0.0.0/0'), ('21', '::/0'), ('49152-49200', '0.0.0.0/0'), ('49152-49200', '::/0')").run();
    db.close();
    const kept = await setHetznerSites(true, undefined, server.options);
    expect("review" in kept && kept.review.closes).toEqual([]);
  });
});

describe("port 8443 follows the Panel gate", () => {
  const MIRROR = `clp-addons-rules-${SERVER}`;

  test("behind the gate it closes, and once the gate is off it opens again, with no review", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", "clp-addons-open-panel", MIRROR]);
    gate(server, true);
    const drifted = await hetznerView(server.options);
    expect(drifted.state === "connected" && drifted.panel.drift).toEqual(["clp-addons-open-panel still lets anyone reach 8443; the next repair takes it off."]);
    expect(await followGateHetzner(server.options)).toBe("Hetzner: clp-addons-open-panel taken off, so port 8443 follows Panel access");
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", MIRROR]);
    expect(fake.firewalls.map((firewall) => firewall.name)).not.toContain("clp-addons-open-panel");
    expect(await followGateHetzner(server.options)).toBeNull();
    expect(await syncHetzner("repair", server.options)).toBeNull();
    const view = await hetznerView(server.options);
    expect(view.state === "connected" && view.panel).toEqual({ open: null, drift: [] });

    gate(server, false);
    expect(await followGateHetzner(server.options)).toBe("Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access");
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", "clp-addons-open-panel", MIRROR]);
    expect(await syncHetzner("repair", server.options)).toBeNull();
  });

  test("the sites switch turned on behind the gate leaves 8443 closed without asking, and it opens once the gate is off", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    gate(server, true);
    const first = await setHetznerSites(true, undefined, server.options);
    if (!("review" in first)) throw new Error("expected a review");
    expect(first.review.text).not.toContain("8443");
    expect(first.review.closes).toEqual([]);
    expect(first.review.typed).toBe("");
    await turn(server, true);
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", MIRROR]);
    gate(server, false);
    expect(await syncHetzner("repair", server.options)).toBe("Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access");
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", "clp-addons-open-panel", MIRROR]);
  });

  test("a firewall of the operator's that keeps 8443 closed is left to do so, gate on or off", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    for (const on of [true, false]) {
      gate(server, on);
      expect(await followGateHetzner(server.options)).toBeNull();
      expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", "office"]);
    }
  });

  test("repair leaves 8443 as it is when Panel access changes while it waits, and holds Hetzner's lock no longer than its own part", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    const before = attachedNames(fake);
    expect(before).toContain("clp-addons-open-panel");
    gate(server, true);
    const writes = fake.writes().length;
    let done = false;
    let synced: Promise<string | null>;
    await withFileLock(server.options.gate!.paths!.lockFile!, 0, "gate lock held", async () => {
      synced = syncHetzner("repair", server.options).finally(() => { done = true; });
      // It has taken Hetzner's lock by now, and gives it up only to wait for the gate's.
      await withFileLock(server.options.paths!.lockFile!, 10, "Hetzner's lock held", async () => {});
      expect(done).toBe(false);
      gate(server, false);
    });
    expect(await synced!).toBeNull();
    expect(fake.writes()).toHaveLength(writes);
    expect(attachedNames(fake)).toEqual(before);
  });

  test("nothing is attached just to close 8443", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    gate(server, true);
    expect(await followGateHetzner(server.options)).toBeNull();
    expect(await syncHetzner("repair", server.options)).toBeNull();
    expect(fake.writes()).toEqual([]);
  });

  test("following the gate never closes anything else; it waits, and says why", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    fake.firewall("clp-addons-open-panel", openRules("panel"), [SERVER], { "managed-by": "clp-addons", "clp-addons-role": "panel", "clp-addons-access": "open" });
    fake.firewall(MIRROR, [ssh(), { direction: "in", protocol: "udp", port: "51820", source_ips: ["0.0.0.0/0", "::/0"] }], [SERVER],
      { "managed-by": "clp-addons", "clp-addons-role": "rules", "clp-addons-server": String(SERVER) });
    const server = await connected(fake);
    const db = new Database(join(server.dir, "panel.db"));
    db.query("INSERT INTO firewall_rule (port_range, source) VALUES ('51820', '0.0.0.0/0'), ('51820', '::/0')").run();
    db.close();
    writeFileSync(join(server.dir, "state", "protocols.json"), JSON.stringify({ version: 2, protocols: { "51820 0.0.0.0/0": "udp", "51820 ::/0": "udp" } }), { mode: 0o600 });
    gate(server, true);
    const held = "Port 8443 does not follow Panel access here yet, as that would also close UDP 51820, opened on CloudPanel's Firewall page.";
    expect(await refusal(followGateHetzner(server.options))).toBe(held);
    const view = await hetznerView(server.options);
    expect(view.state === "connected" && view.panel.drift).toEqual([held]);
    // Repair first sets the firewall to CloudPanel's rules, which keep UDP 443 open for HTTP/3.
    await expect(syncHetzner("repair", server.options)).rejects.toThrow(`${held.slice(0, -1)}; HTTP/3 straight to this server (UDP 443).`);
    expect(attachedNames(fake)).toEqual(["clp-addons-open-panel", MIRROR, "office"]);
  });

  test("following the gate waits rather than close HTTP/3 with the firewall for CloudPanel's rules", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    fake.firewall("clp-addons-open-panel", openRules("panel"), [SERVER], OPEN_PANEL);
    fake.firewall(MIRROR, [ssh(), { direction: "in", protocol: "udp", port: "443", source_ips: ["0.0.0.0/0", "::/0"] }], [SERVER], RULES_LABELS);
    const server = await connected(fake);
    gate(server, true);
    expect(await refusal(followGateHetzner(server.options))).toBe("Port 8443 does not follow Panel access here yet, as that would also close HTTP/3 straight to this server (UDP 443).");
    expect(attachedNames(fake)).toEqual(["clp-addons-open-panel", MIRROR, "office"]);
  });

  test("an IPv4 row for UDP 443 on CloudPanel's Firewall page does not let the gate close HTTP/3 over IPv6", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh(), { direction: "in", protocol: "udp", port: "443", source_ips: ["0.0.0.0/0"] }], [SERVER]);
    fake.firewall("clp-addons-open-panel", openRules("panel"), [SERVER], OPEN_PANEL);
    fake.firewall(MIRROR, [ssh(), { direction: "in", protocol: "udp", port: "443", source_ips: ["0.0.0.0/0", "::/0"] }], [SERVER], RULES_LABELS);
    const server = await connected(fake);
    writeFileSync(join(server.dir, "state", "protocols.json"), JSON.stringify({ version: 2, protocols: { "443 0.0.0.0/0": "both" } }), { mode: 0o600 });
    gate(server, true);
    expect(await refusal(followGateHetzner(server.options))).toBe("Port 8443 does not follow Panel access here yet, as that would also close HTTP/3 straight to this server (UDP 443).");
    expect(attachedNames(fake)).toEqual(["clp-addons-open-panel", MIRROR, "office"]);
  });

  test("removing the token says 8443 stays closed where the gate closed it", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    fake.firewall("office", [ssh()], [SERVER]);
    gate(server, true);
    await followGateHetzner(server.options);
    await turn(server, false);
    expect(attachedNames(fake)).toEqual(["clp-addons-open-web", MIRROR, "office"]);
    expect(hetznerGateClosed(server.options)).toBe(true);
    const { notice } = await disconnectHetzner(server.options);
    expect(notice).toEndWith(" Port 8443 stays closed at Hetzner, where Panel access closed it, and nothing opens it there again once Panel access is Open.");
  });

  test("CloudPanel's rules that cannot be read do not hold a change that leaves nothing attached", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("clp-addons-open-panel", openRules("panel"), [SERVER], OPEN_PANEL);
    fake.firewall(MIRROR, [ssh()], [SERVER], RULES_LABELS);
    const server = await connected(fake);
    mkdirSync(join(server.dir, "state"), { recursive: true });
    writeFileSync(join(server.dir, "state", "protocols.json"), "{}", { mode: 0o666 });
    chmodSync(join(server.dir, "state", "protocols.json"), 0o666);
    gate(server, true);
    expect(await followGateHetzner(server.options)).toBe(`Hetzner: clp-addons-open-panel taken off, ${MIRROR} taken off, so port 8443 follows Panel access`);
    expect(attachedNames(fake)).toEqual([]);
  });

  test("a gate change Hetzner may still carry out keeps what it closed recorded, so 8443 opens once the gate is off", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    server.options.fetch = stillRunning(fake, (url) => url.includes("remove_from_resources"));
    expect(await refusal(followGateHetzner(server.options))).toBe("Could not detach clp-addons-open-panel: Hetzner: Hetzner is still applying the change. "
      + "Hetzner may still carry it out; reload the page in a minute to see what is attached.");
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", MIRROR]);
    expect(hetznerGateClosed(server.options)).toBe(true);
    server.options.fetch = fake.fetchAs(SERVER);
    gate(server, false);
    expect(await followGateHetzner(server.options)).toBe("Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access");
  });

  test("a removal Hetzner still lists as attached keeps what the gate closed recorded through Open, so 8443 opens once it lands", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    const api = fake.fetchAs(SERVER);
    // Hetzner takes the removal but has not carried it out: the firewall still lists this server.
    server.options.fetch = async (url, init) => {
      if (url.endsWith("/actions/77")) return new Response(JSON.stringify({ action: { id: 77, status: "running" } }));
      if (init?.method === "POST" && url.includes("remove_from_resources")) return new Response(JSON.stringify({ actions: [{ id: 77, status: "running" }] }), { status: 201 });
      return api(url, init);
    };
    expect(await refusal(followGateHetzner(server.options))).toContain("Hetzner may still carry it out");
    expect(attachedNames(fake)).toContain("clp-addons-open-panel");
    gate(server, false);
    expect(await followGateHetzner(server.options)).toBeNull();
    expect(hetznerGateClosed(server.options)).toBe(true);
    // The removal lands.
    const open = fake.firewalls.find((firewall) => firewall.name === "clp-addons-open-panel")!;
    open.applied_to = [];
    server.options.fetch = api;
    expect(await followGateHetzner(server.options)).toBe("Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access");
    expect(hetznerGateClosed(server.options)).toBe(false);
    // Kept until the window an earlier change may still land in has passed.
    expect(JSON.parse(readFileSync(join(server.dir, "state", "hetzner.json"), "utf8")).pendingAt).toBeNumber();
  });

  test("a change that succeeds while an earlier removal of 8443's open firewall may still land keeps what the gate closed, so 8443 opens once it does", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    fake.firewall("office", [ssh()], [SERVER]);
    await turn(server, false);
    expect(attachedNames(fake)).toContain("clp-addons-open-panel");
    expect(attachedNames(fake)).not.toContain("clp-addons-cloudflare-web");
    gate(server, true);
    const api = fake.fetchAs(SERVER);
    server.options.fetch = async (url, init) => {
      if (url.endsWith("/actions/77")) return new Response(JSON.stringify({ action: { id: 77, status: "running" } }));
      if (init?.method === "POST" && url.includes("remove_from_resources")) return new Response(JSON.stringify({ actions: [{ id: 77, status: "running" }] }), { status: 201 });
      return api(url, init);
    };
    expect(await refusal(followGateHetzner(server.options))).toContain("Hetzner may still carry it out");
    gate(server, false);
    server.options.fetch = api;
    expect(await followGateHetzner(server.options)).toBeNull();
    await turn(server, true);
    expect(attachedNames(fake)).toEqual(expect.arrayContaining(["clp-addons-cloudflare-web", "clp-addons-open-panel", "office"]));
    expect(hetznerGateClosed(server.options)).toBe(true);
    // The removal lands.
    fake.firewalls.find((firewall) => firewall.name === "clp-addons-open-panel")!.applied_to = [];
    expect(await followGateHetzner(server.options)).toBe("Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access");
  });

  test("a gate change Hetzner refused leaves what the gate closed as it was", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    const api = fake.fetchAs(SERVER);
    server.options.fetch = async (url, init) => init?.method === "POST" && url.includes("remove_from_resources")
      ? new Response(JSON.stringify({ error: { code: "protected", message: "the firewall is protected" } }), { status: 423 })
      : api(url, init);
    expect(await refusal(followGateHetzner(server.options))).toBe("Could not detach clp-addons-open-panel: Hetzner: the firewall is protected (protected). Nothing was attached or taken off.");
    expect(hetznerGateClosed(server.options)).toBe(false);
  });

  test("a gate change stops with time left to put back what it did", async () => {
    const fake = new FakeHetzner(TOKEN);
    const panel = fake.firewall("clp-addons-open-panel", openRules("panel"), [SERVER], OPEN_PANEL);
    fake.firewall(MIRROR, [ssh()], [SERVER], RULES_LABELS);
    const server = await connected(fake);
    gate(server, true);
    const clock = { at: Date.now() };
    const deadline = clock.at + 60_000;
    server.options.now = () => clock.at;
    const api = fake.fetchAs(SERVER);
    server.options.fetch = async (url, init) => {
      const reply = await api(url, init);
      if (init?.method === "POST" && url.includes(`/firewalls/${panel.id}/actions/remove_from_resources`)) clock.at = deadline - 10_000;
      return reply;
    };
    expect(await refusal(followGateHetzner(server.options, deadline))).toBe(`Could not detach ${MIRROR}: Hetzner: the request timed out. What the change had already done was put back.`);
    expect(attachedNames(fake)).toEqual(["clp-addons-open-panel", MIRROR]);
  });

  test("every connected provider follows, and one that fails says so and leaves the rest", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    const api = server.options.fetch!;
    server.options.fetch = async (url, init) => init?.method === "POST" && url.includes("remove_from_resources")
      ? new Response(JSON.stringify({ error: { code: "service_error", message: "try again later" } }), { status: 503 })
      : api(url, init);
    const netcup = { paths: { tokenFile: join(server.dir, "state", "netcup-token.json"), syncFile: join(server.dir, "state", "netcup.json"), rootUid: uid } };
    const protocols = { paths: { userRules: join(server.dir, "no-ufw"), user6Rules: join(server.dir, "no-ufw"), stateFile: join(server.dir, "state", "protocols.json"), lockFile: join(server.dir, "locks", "protocols.lock"), rootUid: uid } };
    const options = { hetzner: server.options, netcup, protocols, gate: server.options.gate };
    const failed = await followPanelGate(options);
    expect(failed.lines).toEqual([]);
    expect(failed.unfollowed).toEqual([{ name: "Hetzner", error: expect.stringMatching(/^Could not detach clp-addons-open-panel/) }]);
    expect(attachedNames(fake)).toContain("clp-addons-open-panel");
    server.options.fetch = api;
    expect(await followPanelGate(options)).toEqual({ lines: ["Hetzner: clp-addons-open-panel taken off, so port 8443 follows Panel access."], unfollowed: [] });
    expect(await followPanelGate(options)).toEqual({ lines: [], unfollowed: [] });
    writeFileSync(join(server.dir, "user.rules"), "### tuple ### allow tcp 8433:8443 0.0.0.0/0 any 0.0.0.0/0 in\n");
    const locked = { ...options, gate: { paths: { stateFile: server.options.gate!.paths!.stateFile, rootUid: uid } } };
    const ufwCalls: string[][] = [];
    let ufwClock = Date.now();
    const ufw = {
      paths: {
        userRules: join(server.dir, "user.rules"), user6Rules: join(server.dir, "user.rules"), panelDb: join(server.dir, "none.sq3"),
        stateFile: join(server.dir, "state", "protocols.json"), lockFile: join(server.dir, "locks", "protocols.lock"), rootUid: uid,
      },
      ufw: (args: string[]) => { ufwCalls.push(args); return { ok: false, stdout: "", stderr: "ERROR: locked" }; },
      now: () => ufwClock,
      sleep: (ms: number) => { ufwClock += ms; },
    };
    expect((await followPanelGate({ ...locked, now: () => ufwClock, protocols: ufw })).unfollowed).toEqual([{ name: "this server's ufw", error: expect.stringContaining("ERROR: locked") }]);
    expect(ufwCalls.length).toBeGreaterThan(0);
    // When the remaining switch budget is too small, ufw defers to repair through unfollowed instead of running past the deadline.
    const timedCalls: string[][] = [];
    const now = () => ufwClock;
    const timedUfw = { ...ufw, now, ufw: (args: string[]) => { timedCalls.push(args); return { ok: true, stdout: "", stderr: "" }; } };
    expect((await followPanelGate({ ...locked, now, protocols: timedUfw }, now() + 5_000)).unfollowed).toEqual([
      { name: "this server's ufw", error: null },
      { name: "Hetzner", error: null },
    ]);
    expect(timedCalls).toEqual([]);
    gate(server, false);
    expect(await followPanelGate(options, Date.now() + 30_000)).toEqual({ lines: [], unfollowed: [{ name: "Hetzner", error: null }] });
  });

  test("a gate change lets Hetzner run only until the action's deadline", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    expect(await refusal(followGateHetzner(server.options, Date.now() - 1))).toContain("the request timed out");
    expect(attachedNames(fake)).toContain("clp-addons-open-panel");
  });

  test("the operator's firewall in place of the addon's keeps 8443 as it has it, once the gate is off", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    await followGateHetzner(server.options);
    expect(hetznerGateClosed(server.options)).toBe(true);
    // Replaced in Hetzner Console by one of the operator's that allows SSH alone.
    for (const firewall of fake.attachedTo(SERVER)) firewall.applied_to = [];
    fake.firewall("office", [ssh()], [SERVER]);
    await turn(server, true);
    expect(hetznerGateClosed(server.options)).toBe(false);
    gate(server, false);
    expect(await followGateHetzner(server.options)).toBeNull();
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", "office"]);
  });

  test("the operator's firewall in place of the addon's while a removal may still land keeps 8443 as it has it too", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    server.options.fetch = stillRunning(fake, (url) => url.includes("remove_from_resources"));
    expect(await refusal(followGateHetzner(server.options))).toContain("Hetzner may still carry it out");
    server.options.fetch = fake.fetchAs(SERVER);
    for (const firewall of fake.attachedTo(SERVER)) firewall.applied_to = [];
    fake.firewall("office", [ssh()], [SERVER]);
    await turn(server, true);
    expect(hetznerGateClosed(server.options)).toBe(false);
    gate(server, false);
    expect(await followGateHetzner(server.options)).toBeNull();
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", "office"]);
  });

  test("a change that takes 8443's open firewall off itself, while its earlier removal may still land, forgets what the gate closed", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    const api = fake.fetchAs(SERVER);
    server.options.fetch = async (url, init) => {
      if (url.endsWith("/actions/77")) return new Response(JSON.stringify({ action: { id: 77, status: "running" } }));
      if (init?.method === "POST" && url.includes("remove_from_resources")) return new Response(JSON.stringify({ actions: [{ id: 77, status: "running" }] }), { status: 201 });
      return api(url, init);
    };
    expect(await refusal(followGateHetzner(server.options))).toContain("Hetzner may still carry it out");
    server.options.fetch = api;
    const office = fake.firewall("office", [ssh(), anyone("8443")], [SERVER]);
    expect(await followGateHetzner(server.options)).toBe("Hetzner: clp-addons-open-panel taken off, so port 8443 follows Panel access");
    expect(hetznerGateClosed(server.options)).toBe(false);
    // Later the operator closes 8443 in their own firewall, and Open leaves it closed.
    office.rules = [ssh()];
    gate(server, false);
    expect(await followGateHetzner(server.options)).toBeNull();
    expect(attachedNames(fake)).not.toContain("clp-addons-open-panel");
  });

  test("once the gate is off and 8443 follows it, what the gate closed is forgotten", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    await followGateHetzner(server.options);
    const office = fake.firewall("office", [ssh(), anyone("8443")], [SERVER]);
    gate(server, false);
    expect(await followGateHetzner(server.options)).toBeNull();
    expect(hetznerGateClosed(server.options)).toBe(false);
    // Later the operator closes 8443 in their own firewall, and repair leaves it closed.
    office.rules = [ssh()];
    await syncHetzner("repair", server.options);
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", MIRROR, "office"]);
  });

  test("at Hetzner's limit the card says why 8443 does not follow, instead of promising a repair", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    await followGateHetzner(server.options);
    for (const name of ["a", "b", "c"]) fake.firewall(name, [ssh()], [SERVER]);
    gate(server, false);
    const limit = "Hetzner allows at most 5 firewalls on a server, and this change would leave 6";
    const view = await hetznerView(server.options);
    expect(view.state === "connected" && view.panel.drift).toEqual([expect.stringContaining(`Port 8443 does not follow Panel access here yet. ${limit}:`)]);
    expect(await refusal(followGateHetzner(server.options))).toStartWith(limit);
  });

  test("repair without Cloudflare's list still follows the gate, and says what it left", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    gate(server, true);
    await followGateHetzner(server.options);
    rmSync(join(server.dir, "ips"));
    gate(server, false);
    const failure = await refusal(syncHetzner("repair", server.options));
    expect(failure).toContain("are missing; the rules of clp-addons-cloudflare-web were not changed");
    expect(failure).toContain("Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access");
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", "clp-addons-open-panel", MIRROR]);
    expect(() => hetznerListChanged(server.options)).toThrow("the Hetzner firewalls were not changed");
  });
});

describe("what a release candidate of 2.2.0 left", () => {
  const PANEL_LABELS = { "managed-by": "clp-addons", "clp-addons-role": "panel" };

  test("repair takes the panel's Cloudflare firewall off, deletes it once no server uses it, and forgets its switch", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.servers.set(2, "cp-fra-2");
    fake.firewall("office", [ssh()], [SERVER, 2]);
    const one = await connected(fake);
    const two = await connected(fake, 2);
    await turn(one, true);
    const panel = fake.firewall("clp-addons-cloudflare-panel", desiredRules("panel", RANGES), [SERVER, 2], PANEL_LABELS);
    gate(one, true);
    const view = await hetznerView(one.options);
    expect(view.state === "connected" && view.panel.drift).toEqual(["clp-addons-cloudflare-panel still lets Cloudflare reach 8443; the next repair takes it off."]);
    expect(await refusal(disconnectHetzner(one.options))).toContain("Turn Sites through Cloudflare only off first: clp-addons-cloudflare-web and clp-addons-cloudflare-panel");
    writeFileSync(join(one.dir, "state", "hetzner.json"), JSON.stringify({ seen: { web: true, panel: true }, seenAt: 1 }), { mode: 0o600 });

    expect(await syncHetzner("repair", one.options)).toBe("Hetzner: clp-addons-cloudflare-panel taken off, so port 8443 follows Panel access");
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-web", "office"]);
    expect(panel.applied_to).toEqual([{ type: "server", server: { id: 2 } }]);
    expect(JSON.parse(readFileSync(join(one.dir, "state", "hetzner.json"), "utf8")).seen).toEqual({ web: true });
    expect(hetznerSetupState(one.options).seen).toEqual({ web: true });

    // Gate off: the open firewall takes its place, as with the switch off.
    expect(await syncHetzner("repair", two.options)).toBe("Hetzner: clp-addons-open-panel attached, clp-addons-cloudflare-panel taken off, so port 8443 follows Panel access");
    expect(fake.attachedTo(2).map((firewall) => firewall.name).sort()).toEqual(["clp-addons-open-panel", "office"]);
    expect(fake.firewalls.map((firewall) => firewall.name)).not.toContain("clp-addons-cloudflare-panel");
  });

  test("a firewall of that name without the addon's label is never touched", async () => {
    const fake = new FakeHetzner(TOKEN);
    const theirs = fake.firewall("clp-addons-cloudflare-panel", [ssh(), anyone("8443")], [SERVER]);
    const server = await connected(fake);
    for (const on of [true, false]) {
      gate(server, on);
      expect(await syncHetzner("repair", server.options)).toBeNull();
    }
    expect(attachedNames(fake)).toEqual(["clp-addons-cloudflare-panel"]);
    expect(theirs.rules).toEqual([ssh(), anyone("8443")]);
    expect(fake.writes()).toEqual([]);
  });
});

describe("the Setup checklist's reader", () => {
  test("reads the switches as the page, a switch or repair last saw them, without asking Hetzner", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = box(fake);
    let now = 1_000_000;
    server.options.now = () => now;
    expect(hetznerSetupState(server.options)).toEqual({ cloud: false, token: false, seen: {}, seenAt: null });
    writeFileSync(join(server.dir, "sys_vendor"), "Hetzner\n");
    expect(hetznerSetupState(server.options).cloud).toBe(true);
    await connectHetzner({ token: TOKEN }, server.options);
    expect(hetznerSetupState(server.options)).toEqual({ cloud: true, token: true, seen: {}, seenAt: null });
    await hetznerView(server.options);
    expect(hetznerSetupState(server.options)).toEqual({ cloud: true, token: true, seen: { web: false }, seenAt: now });
    now += 1000;
    await turn(server, true);
    expect(hetznerSetupState(server.options)).toMatchObject({ seen: { web: true }, seenAt: now });
    // Turned off in Hetzner's console: repair sees it.
    const web = fake.firewalls.find((firewall) => firewall.name === "clp-addons-cloudflare-web")!;
    web.applied_to = [];
    now += 1000;
    await syncHetzner("repair", server.options);
    expect(hetznerSetupState(server.options)).toMatchObject({ seen: { web: false }, seenAt: now });
    const calls = fake.calls.length;
    hetznerSetupState(server.options);
    expect(fake.calls).toHaveLength(calls);
    // A page read that began before that repair does not put back what it saw.
    fake.firewall("clp-addons-cloudflare-web", desiredRules("web", RANGES), [SERVER], { "managed-by": "clp-addons", "clp-addons-role": "web" });
    const stale = { ...server.options, now: () => now - 500 };
    await hetznerView(stale);
    expect(hetznerSetupState(server.options)).toMatchObject({ seen: { web: false }, seenAt: now });
  });
});

describe("the token", () => {
  test("is checked against this server, kept root-only, and never in a message", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = box(fake);
    expect(await refusal(connectHetzner({ token: "not a token; rm -rf /" }, server.options))).toContain("letters and digits only");
    const wrong = `${TOKEN.slice(0, -1)}X`;
    fake.echoToken = true;
    const refused = await refusal(connectHetzner({ token: wrong }, server.options));
    expect(refused).toBe("Hetzner did not accept this token");
    expect(refused).not.toContain(wrong);

    const other = new FakeHetzner(TOKEN);
    other.servers.clear();
    expect(await refusal(connectHetzner({ token: TOKEN }, { ...server.options, fetch: other.fetchAs(SERVER) })))
      .toContain(`This token's project does not have this server (id ${SERVER})`);

    expect(await connectHetzner({ token: TOKEN }, server.options)).toEqual({ notice: "Connected to the Hetzner project of cp-fra-1." });
    const file = join(server.dir, "state", "hetzner-token.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ token: TOKEN });
    const view = await hetznerView(server.options);
    expect(JSON.stringify(view)).not.toContain(TOKEN);
  });

  test("with Read alone is refused before it is saved, and checking that creates nothing", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = box(fake);
    fake.readOnly = true;
    expect(await refusal(connectHetzner({ token: TOKEN }, server.options))).toBe("This token is read-only; generate another with Read & Write");
    expect(existsSync(join(server.dir, "state", "hetzner-token.json"))).toBe(false);
    fake.readOnly = false;
    await connectHetzner({ token: TOKEN }, server.options);
    expect(fake.firewalls).toEqual([]);
  });

  test("connects as soon as a whole one is pasted, once, and the dialog keeps a refusal", async () => {
    const source = readFileSync(join(import.meta.dir, "../addons/firewall/app/views.client.js"), "utf8");
    const posts: { body: string; answer: (reply: unknown) => void; refuse: (error: Error) => void }[] = [];
    const dialog = { open: true, close() { this.open = false; } };
    const input = { value: "", focus() {} };
    const status = { textContent: "Waiting" };
    const problem = { hidden: true, textContent: "" };
    const elements: Record<string, unknown> = { "hetzner-token": input, "hz-connect-dialog": dialog, "hz-connect-status": status, "hz-connect-error": problem };
    const notices: string[] = [];
    const { paste } = new Function("call", "busy", "notify", "clearNotice", "repaint", "CLP_ROOT", "document",
      `function paintFleetSelection() {}\n${source}\nrepaint = async function () { return { ok: true }; };\nreturn { paste: pasteHetznerToken };`)(
      (_path: string, options: { body: string }) => new Promise((answer, refuse) => { posts.push({ body: options.body, answer, refuse }); }),
      () => {}, (message: string) => notices.push(message), () => {}, null,
      { getElementById: (id: string) => elements[id] ?? null }, { readyState: "complete", addEventListener() {} },
    ) as { paste: (event: unknown) => Promise<void> | undefined };
    const event = (text: string) => ({ prevented: false, clipboardData: { getData: () => text }, preventDefault() { this.prevented = true; } });

    const partial = event("not a token");
    paste(partial);
    expect(partial.prevented).toBe(false);
    expect(posts).toHaveLength(0);

    const refused = paste(event(` ${TOKEN}\n`));
    paste(event(TOKEN));
    expect(posts.map((post) => JSON.parse(post.body))).toEqual([{ token: TOKEN }]);
    expect(status.textContent).toContain("Checking the token");
    posts[0]!.refuse(new Error("This token is read-only"));
    await refused;
    expect(dialog.open).toBe(true);
    expect(status.textContent).toBe("Waiting");
    expect(problem).toEqual({ hidden: false, textContent: "This token is read-only" });

    const accepted = paste(event(TOKEN));
    posts[1]!.answer({ data: { notice: "Connected." } });
    await accepted;
    expect(dialog.open).toBe(false);
    expect(notices).toEqual(["Connected."]);
  });

  test("before a token, the card names the server so the operator finds its project", async () => {
    const server = box(new FakeHetzner(TOKEN));
    expect(await hetznerView(server.options)).toEqual({ state: "disconnected", serverId: SERVER, serverName: "cp-fra-1" });
  });

  test("a provider message that repeats the token is redacted", async () => {
    const fake = new FakeHetzner("another-token-entirely-0123456789");
    fake.echoToken = true;
    const api = new HetznerApi(TOKEN, fake.fetchAs(SERVER));
    const message = await refusal(api.server(SERVER));
    expect(message).toContain("[redacted]");
    expect(message).not.toContain(TOKEN);
    const server = box(fake);
    mkdirSync(join(server.dir, "state"));
    writeFileSync(join(server.dir, "state", "hetzner-token.json"), JSON.stringify({ token: TOKEN }), { mode: 0o600 });
    const view = await hetznerView(server.options);
    expect(view.state).toBe("error");
    expect(JSON.stringify(view)).not.toContain(TOKEN);
    expect(JSON.stringify(view)).toContain("[redacted]");
  });
});

describe("the metadata service", () => {
  /** This box's fetch, with the metadata service silent. */
  const silent = (server: Box) => {
    const api = server.options.fetch!;
    let probes = 0;
    server.options.fetch = async (url, init) => {
      if (url.startsWith("http://169.254.169.254/")) {
        if (url.endsWith("/instance-id")) probes++;
        throw new Error("timed out");
      }
      return api(url, init);
    };
    return () => probes;
  };

  test("a moment's silence on a connected server falls back to the id kept at connect", async () => {
    const fake = new FakeHetzner(TOKEN);
    fake.firewall("office", [ssh()], [SERVER]);
    const server = await connected(fake);
    await turn(server, true);
    silent(server);
    expect((await hetznerView(server.options)).state).toBe("connected");
    expect(await refusal(disconnectHetzner(server.options))).toContain("Turn Sites through Cloudflare only off first");
  });

  test("off Hetzner Cloud the page asks the metadata service once per ten minutes", async () => {
    const server = box(new FakeHetzner(TOKEN, null), null);
    const probes = silent(server);
    let now = 1_000_000;
    server.options.now = () => now;
    expect(await hetznerView(server.options)).toEqual({ state: "absent" });
    expect(await hetznerView(server.options)).toEqual({ state: "absent" });
    expect(probes()).toBe(1);
    now += 10 * 60_000 + 1;
    await hetznerView(server.options);
    expect(probes()).toBe(2);
  });
});

describe("off Hetzner Cloud", () => {
  test("the card is omitted, and nothing can be connected or switched", async () => {
    const fake = new FakeHetzner(TOKEN, null);
    const server = box(fake, null);
    expect(await hetznerView(server.options)).toEqual({ state: "absent" });
    const html = dashboardView({
      sites: [], autoEnableNewSites: false,
      visitorIp: { enabled: true, applied: true, problem: "" },
      forgeable: false,
      protocols: { enabled: true, available: true, protocols: {}, udpPorts: [], closed: [] },
      panelGate: { level: "open", on: false, hostname: null, domain: null, route: null, customDomain: null, domainProblems: [], pending: false, problems: [], drift: [], editUrl: null, checkedAt: null, leftover: false },
      hetzner: { state: "absent" },
      netcup: { state: "absent" },
      cloudflareEdge: { connected: false, defaults: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: [] }, approved: false, approvedAt: null, needsApproval: false, migrationNote: null, checkedAt: null, waitUntil: 0, unread: 0, zones: [], log: [] },
      cloudflare: { connections: [], templates: tokenTemplates(), tokenScopes: { page: [], connections: {} }, serverIps: [] },
    });
    expect(html).not.toContain('id="hetzner-card"');
    expect(html).not.toContain("Hetzner Cloud Firewall");
    expect(await refusal(connectHetzner({ token: TOKEN }, server.options))).toContain("not a Hetzner Cloud server");
    expect(await refusal(setHetznerSites(true, undefined, server.options))).toContain("not a Hetzner Cloud server");
    expect(await syncHetzner("repair", server.options)).toBeNull();
    expect(fake.calls).toEqual([]);
  });

  test("the metadata service's answer must be a server id", async () => {
    expect(await hetznerServerId(async () => new Response("166224552\n"))).toBe(166224552);
    expect(await hetznerServerId(async () => new Response("<html>not found</html>", { status: 404 }))).toBeNull();
    expect(await hetznerServerId(async () => new Response("i-0abc123"))).toBeNull();
    expect(await hetznerServerId(async () => { throw new Error("EHOSTUNREACH"); })).toBeNull();
  });
});

describe("the dashboard tabs", () => {
  const page = (hetzner: Parameters<typeof dashboardView>[0]["hetzner"]) => dashboardView({
    sites: [], autoEnableNewSites: false,
    visitorIp: { enabled: true, applied: true, problem: "" },
    forgeable: false,
    protocols: { enabled: true, available: true, protocols: {}, udpPorts: [], closed: [] },
    panelGate: { level: "open", on: false, hostname: null, domain: null, route: null, customDomain: null, domainProblems: [], pending: false, problems: [], drift: [], editUrl: null, checkedAt: null, leftover: false },
    hetzner,
    netcup: { state: "absent" },
    cloudflareEdge: { connected: false, defaults: { ssl: "strict", alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: [] }, approved: false, approvedAt: null, needsApproval: false, migrationNote: null, checkedAt: null, waitUntil: 0, unread: 0, zones: [], log: [] },
    cloudflare: { connections: [], templates: tokenTemplates(), tokenScopes: { page: [], connections: {} }, serverIps: [] },
  });
  const tabs = (html: string) => [...html.matchAll(/data-section-tab="([^"]+)">([^<]+)/g)].map((match) => `${match[1]}:${match[2]}`);
  const panel = (html: string, id: string) => html.match(new RegExp(`data-section-panel="${id}"[^>]*>([\\s\\S]*?)</section>`))![1]!;

  test("the provider card sits with the sites, and Panel access and Protocols have tabs of their own", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    const html = page(await hetznerView(server.options));
    expect(tabs(html)).toEqual(["sites:Sites", "edge:Cloudflare edge", "panel-access:Panel access", "protocols:Protocols"]);
    const sites = panel(html, "sites");
    expect(sites).toContain('id="hetzner-card"');
    expect(sites).toContain('Port 8443 follows <a href="#panel-gate-card">Panel access</a>: <span class="hz-fw-name">clp-addons-open-panel</span> lets anyone reach it.');
    expect(sites).not.toContain('id="hetzner-panel"');
    expect(sites).toContain(`<a href="#hetzner-card">Hetzner's firewall</a> already admits only Cloudflare on ports 80 and 443 for every site.`);
    expect(sites).not.toContain('id="panel-gate-card"');
    expect(panel(html, "protocols")).not.toContain('id="hetzner-card"');
    expect(panel(html, "panel-access")).toContain('id="panel-gate-card"');
    expect(panel(html, "panel-access")).toContain('id="panel-access-open" name="panel-access" value="open"');
  });

  test("the Sites tab says nothing of a provider whose other firewall still lets anyone in", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    const view = await hetznerView(server.options);
    if (view.state !== "connected") throw new Error("expected a connected view");
    const html = page({ ...view, roles: { web: { ...view.roles.web, stillOpen: ["443 is still open to anyone through firewall ssh-from-office."] } } });
    expect(panel(html, "sites")).not.toContain("already admits only Cloudflare");
  });

  test("the Sites tab says nothing of a provider whose own firewall is out of date, open, or read against no list", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    const view = await hetznerView(server.options);
    if (view.state !== "connected") throw new Error("expected a connected view");
    expect(panel(page(view), "sites")).toContain("already admits only Cloudflare");
    for (const unsure of [
      { ...view, roles: { web: { ...view.roles.web, current: false } } },
      { ...view, roles: { web: { ...view.roles.web, open: "clp-addons-open-web" } } },
      { ...view, rangesProblem: "Cloudflare's ranges in /etc/nginx/cloudflare/ips are missing" },
      { ...view, blocked: "Hetzner's firewall is off" },
    ]) expect(panel(page(unsure), "sites")).not.toContain("already admits only Cloudflare");
  });

  test("the SSH rows keep the addon's rule switchable beside a port that is closed, and claim only what is open", async () => {
    const view = await hetznerView((await connected(new FakeHetzner(TOKEN))).options);
    if (view.state !== "connected") throw new Error("expected a connection");
    const card = (sshClosed: number[], ports: number[], current = true) => {
      const html = page({ ...view, sshClosed, rules: { name: "clp-addons-rules-512345", current, ssh: { ports, spare: false } } });
      return { html, rows: [...html.matchAll(/data-ports="([^"]+)"\s+(checked)?/g)].map((match) => [match[1], Boolean(match[2])]) };
    };
    expect(card([], [22]).rows).toEqual([["22", true]]);
    expect(card([], [22]).html).toContain("keeps SSH open");
    expect(card([8022], [22]).rows).toEqual([["22", true], ["8022", false]]);
    const gone = card([22], [22]);
    expect(gone.rows).toEqual([["22", true]]);
    expect(gone.html).toContain("Port 22 is closed. Allow it on CloudPanel's");
    expect(card([22], [22], false).html).toContain("Port 22 is closed. The next repair opens it.");
    expect(gone.html).not.toContain("keeps SSH open");
  });

  test("a provider not read yet shows its switch as last seen, and its answer brings the card, the note and the tab's mark", async () => {
    const fake = new FakeHetzner(TOKEN);
    const server = await connected(fake);
    await turn(server, true);
    const html = page({ state: "pending", web: true });
    const card = html.slice(html.indexOf('id="hetzner-card"'), html.indexOf('id="hz-connect-dialog"'));
    expect(card).toContain("checked disabled");
    expect(card).toContain("data-pending>Reading Hetzner…");
    expect(card).toContain("removeHetznerToken()");
    expect(panel(html, "sites")).not.toContain("already admits only Cloudflare");
    expect(page({ state: "pending", web: false })).toContain('id="hetzner-note" hidden');

    const view = await hetznerView(server.options);
    if (view.state !== "connected") throw new Error("expected a connected view");
    const reply = providerReply("hetzner", view);
    for (const part of ['id="hetzner-note"', "already admits only Cloudflare", 'id="hetzner-card"', 'id="hetzner-web"', 'id="hz-connect-dialog"']) expect(reply.html).toContain(part);
    expect(reply.html).not.toContain("data-pending");
    expect(reply.attention).toBeUndefined();
    expect(providerReply("hetzner", { ...view, sshClosed: [22] }).attention).toBe("warn");
    expect(providerReply("hetzner", { state: "error", connected: true, error: "timed out" })).toMatchObject({ attention: "bad", html: expect.stringContaining('id="hetzner-note" hidden') });
    // Disconnected in another tab meanwhile: the page's "Reading" note goes too.
    expect(providerReply("hetzner", { state: "disconnected", serverId: SERVER, serverName: "cp" }).html).toContain('id="hetzner-note" hidden></p>');
    expect(providerReply("hetzner", { state: "absent" })).toEqual({ html: "", attention: undefined });
  });

  test("off a provider there is no provider card, and the Sites tab says nothing of a provider", () => {
    const html = page({ state: "absent" });
    expect(tabs(html)).toContain("panel-access:Panel access");
    expect(panel(html, "panel-access")).toContain('id="panel-gate-card"');
    expect(html).not.toContain('id="hetzner-card"');
    expect(panel(html, "sites")).not.toContain("already admits only Cloudflare");
  });
});

test("owned firewalls are found by label, not by name", () => {
  expect(OWNER_SELECTOR).toBe("managed-by=clp-addons");
});
