import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeDnsAction, type DnsReply } from "../addons/dns/action";
import { DNS_ADDON } from "../addons/dns/addon";
import { dashboardContent, siteStatus } from "../addons/dns/app/views";
import { readiness, type PanelSite } from "../addons/dns/engine";
import { look, outgoingRoute, resolveHost, settle, type LookOptions } from "../addons/dns/public-address";
import { movedSpf } from "../addons/dns/spf";
import { detectAddresses as detect, isPublicIpv4, LOOKS_FILE, NO_LOOK, readLooks, serverAddresses, tokenAddresses, type Interfaces, type Kernel, type Look, type SavedLooks } from "../lib/addresses";
import * as command from "../lib/command";
import { FakeCloudflare, FakeMailcow, routed } from "./fixtures/dns-api";

const TOKEN = "cf-home-token-0123456789abcdef";
const START = Date.parse("2026-10-18T10:00:00Z");
const MINUTE = 60_000;
const OLD = "203.0.113.10";
const NEW = "198.51.100.7";
const HOST = "home.example.net";
/** One of Cloudflare's own ranges. */
const CLOUDFLARE = ["104.16.0.0/13"];
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const nic = (...addresses: string[]) => ({ eth0: addresses.map((address) => ({ address, family: address.includes(":") ? "IPv6" : "IPv4", internal: false })) });
const ROUTER = nic("192.168.1.20");
const at = (ms: number) => new Date(ms).toISOString();
const trace = (ip: string, more = "warp=off\ngateway=off") => new Response(`fl=1f1\nh=1.1.1.1\nip=${ip}\n${more}\n`);
/** The kernel's lists on a server whose IPv4 leads to a router. */
const KERNEL: Kernel = { ipv6: () => "", routes: () => "eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0" };
const detectAddresses = (interfaces: Interfaces, panel: string, looks: SavedLooks, kernel = KERNEL) => detect(interfaces, panel, looks, kernel);
const ethernet = () => ({ device: "eth0", tunnel: false });

describe("believing an address", () => {
  const known: Look = { ipv4: OLD, confirmedAt: at(START) };

  test("another address is used only once a later look finds it too", () => {
    const once = settle(known, { ipv4: NEW }, START + 15 * MINUTE);
    expect(once).toEqual({ ...known, next: { ipv4: NEW, at: at(START + 15 * MINUTE) } });
    // Check now, pressed twice, is one look.
    expect(settle(once, { ipv4: NEW }, START + 16 * MINUTE)).toEqual(once);
    expect(settle(once, { ipv4: NEW }, START + 30 * MINUTE)).toEqual({ ipv4: NEW, confirmedAt: at(START + 30 * MINUTE) });
  });

  test("one wrong answer changes nothing, and is forgotten", () => {
    const once = settle(known, { ipv4: NEW }, START + 15 * MINUTE);
    const back = settle(once, { ipv4: OLD }, START + 30 * MINUTE);
    expect(back).toEqual({ ipv4: OLD, confirmedAt: at(START + 30 * MINUTE) });
    expect(settle(back, { ipv4: NEW }, START + 45 * MINUTE).ipv4).toBe(OLD);
    // Two different ones do not add up either.
    expect(settle(once, { ipv4: "192.0.2.5" }, START + 30 * MINUTE)).toMatchObject({ ipv4: OLD, next: { ipv4: "192.0.2.5" } });
  });

  test("a look that finds nothing keeps the address, and what was seen once", () => {
    expect(settle(known, { failed: "down" }, START + 15 * MINUTE)).toEqual({ ...known, failed: "down" });
    const once = settle(settle(known, { ipv4: NEW }, START), { failed: "down" }, START + 15 * MINUTE);
    expect(once).toMatchObject({ ipv4: OLD, next: { ipv4: NEW }, failed: "down" });
    expect(settle(once, { ipv4: NEW }, START + 30 * MINUTE)).toEqual({ ipv4: NEW, confirmedAt: at(START + 30 * MINUTE) });
  });

  test("what a VPN misled stays so until a look succeeds, and CloudPanel's address, which it misled too, unused", () => {
    const vpn = settle(NO_LOOK, { failed: "vpn", misled: true }, START);
    const down = settle(vpn, { failed: "down" }, START + 15 * MINUTE);
    expect(detect(ROUTER, OLD, { outside: down }, KERNEL).ipv4).toBeNull();
    expect(settle(down, { ipv4: OLD }, START + 30 * MINUTE).misled).toBeUndefined();
  });

  test("the first address waits as well, but a hostname the operator gave does not", () => {
    expect(settle(NO_LOOK, { ipv4: OLD }, START)).toMatchObject({ ipv4: null, next: { ipv4: OLD } });
    expect(settle(NO_LOOK, { ipv4: OLD }, START, "believe").ipv4).toBe(OLD);
    expect(settle(known, { ipv4: NEW }, START, "believe").ipv4).toBe(OLD);
  });

  test("a clock set back starts the wait over", () => {
    const once = settle(known, { ipv4: NEW }, START + 60 * MINUTE);
    expect(settle(once, { ipv4: NEW }, START).next).toEqual({ ipv4: NEW, at: at(START) });
  });
});

describe("looking", () => {
  const seen = async (options: LookOptions, saved: SavedLooks = {}, server: { ipv4: string; ddns?: string } = { ipv4: "" }) =>
    look(server, saved, START, { interfaces: ROUTER, route: ethernet, cloudflare: CLOUDFLARE, ...options });

  test("asks Cloudflare by address, and says nothing about this server", async () => {
    const asked: [string, RequestInit][] = [];
    const found = await seen({ fetch: async (url, init) => { asked.push([url, init]); return trace(OLD); } });
    expect(found.outside).toEqual({ ipv4: null, confirmedAt: null, next: { ipv4: OLD, at: at(START) } });
    expect(asked.map(([url]) => url)).toEqual(["https://1.1.1.1/cdn-cgi/trace"]);
    const { signal: _signal, ...init } = asked[0]![1];
    expect(init).toEqual({ headers: { "User-Agent": "" }, redirect: "error" });
  });

  test("tries the second address, then says it could not ask", async () => {
    const asked: string[] = [];
    const second = await seen({ fetch: async (url) => { asked.push(url); if (url.includes("1.1.1.1")) throw new TypeError("fetch failed"); return trace(OLD); } });
    expect(second.outside!.next!.ipv4).toBe(OLD);
    expect(asked).toHaveLength(2);
    for (const reply of [() => { throw new TypeError("fetch failed"); }, () => new Response("<html>sign in to this Wi-Fi</html>"), () => new Response(`ip=${OLD}`, { status: 403 })]) {
      expect((await seen({ fetch: async () => reply() })).outside).toEqual({ ipv4: null, confirmedAt: null, failed: "Cloudflare could not be asked" });
    }
  });

  test("believes no address that is not this server's own", async () => {
    let asked = 0;
    const count = async () => { asked++; return trace(OLD); };
    expect((await seen({ route: () => ({ device: "wg0", tunnel: true }), fetch: count })).outside).toMatchObject({ failed: "its traffic leaves through wg0, as with a VPN", misled: true });
    expect((await seen({ route: () => null, fetch: count })).outside).toEqual({ ipv4: null, confirmedAt: null, failed: "it has no IPv4 connection" });
    expect(asked).toBe(0);
    for (const reply of [trace(OLD, "warp=on\ngateway=off"), trace(OLD, "warp=off\ngateway=on"), trace("104.17.2.3"), trace("100.72.1.1"), trace("10.0.0.5"), trace("2001:db8::1")]) {
      const { outside } = await seen({ fetch: async () => reply });
      expect(outside).toMatchObject({ ipv4: null, misled: true });
      expect(outside!.next).toBeUndefined();
    }
  });

  test("without Cloudflare's ranges no address is believed", async () => {
    expect((await seen({ cloudflare: null, fetch: async () => trace("104.17.2.3") })).outside).toEqual({ ipv4: null, confirmedAt: null, failed: "Cloudflare's address ranges could not be read" });
    expect(await resolveHost(HOST, { cloudflare: null, resolve: async () => ["104.17.2.3"] })).toEqual({ failed: "Cloudflare's address ranges could not be read" });
  });

  test("checks the way to each address it asks", async () => {
    const asked: string[] = [];
    const { outside } = await seen({
      route: (to) => to === "1.1.1.1" ? ethernet() : { device: "tun0", tunnel: true },
      fetch: async (url) => { asked.push(url); if (url.includes("1.1.1.1")) throw new TypeError("fetch failed"); return trace(NEW); },
    });
    expect(asked).toHaveLength(1);
    expect(outside).toEqual({ ipv4: null, confirmedAt: null, failed: "its traffic leaves through tun0, as with a VPN", misled: true });
  });

  test("tells a VPN's interface from Ethernet, also a TAP one, which has Ethernet's type", () => {
    const net = mkdtempSync(join(tmpdir(), "dns-net-"));
    dirs.push(net);
    for (const [device, type, tun] of [["eth0", "1"], ["wg0", "65534"], ["tap0", "1", "0x1002"]] as const) {
      fs.mkdirSync(join(net, device));
      writeFileSync(join(net, device, "type"), `${type}\n`);
      if (tun) writeFileSync(join(net, device, "tun_flags"), `${tun}\n`);
    }
    const asked: string[] = [];
    const route = (dev: string) => outgoingRoute("1.0.0.1", (to) => { asked.push(to); return JSON.stringify([{ dst: to, dev }]); }, net);
    expect(route("eth0")).toEqual({ device: "eth0", tunnel: false });
    expect(route("wg0")).toEqual({ device: "wg0", tunnel: true });
    expect(route("tap0")).toEqual({ device: "tap0", tunnel: true });
    expect(route("gone0")).toBeNull();
    expect(asked[0]).toBe("1.0.0.1");
  });

  test("asks nobody with an address on an interface or typed in, and forgets what it found before", async () => {
    const saved: SavedLooks = { outside: { ipv4: OLD, confirmedAt: at(START - 60 * MINUTE) } };
    const fetch = async () => { throw new Error("asked"); };
    expect(await seen({ interfaces: nic(NEW), fetch }, saved)).toEqual({});
    expect(await seen({ interfaces: nic(NEW, OLD), fetch }, saved)).toEqual({});
    expect(await seen({ fetch }, saved, { ipv4: NEW })).toEqual({});
  });

  test("a DDNS hostname has to lead to one public address that is not Cloudflare's", async () => {
    const lookup = (found: string[] | Error) => resolveHost(HOST, { cloudflare: CLOUDFLARE, resolve: async () => { if (found instanceof Error) throw found; return found; } });
    expect(await lookup([OLD, "2001:db8::1"])).toEqual({ ipv4: OLD });
    expect(await lookup(new Error("timed out"))).toEqual({ failed: `${HOST} could not be looked up` });
    expect(await lookup([])).toEqual({ failed: `${HOST} has no IPv4 address` });
    expect(await lookup([OLD, NEW])).toEqual({ failed: `${HOST} has 2 IPv4 addresses` });
    expect(await lookup(["104.17.2.3"])).toEqual({ failed: `${HOST} is proxied by Cloudflare, which hides its address; turn the proxy off for it` });
    expect(await lookup(["192.168.1.20"])).toEqual({ failed: `${HOST} resolves to 192.168.1.20, which is not a public address` });
  });
});

describe("which address is used", () => {
  const outside: Look = { ipv4: OLD, confirmedAt: at(START) };

  test("an interface's own wins, then what was found, then CloudPanel's", () => {
    // Out through a VPN: CloudPanel shows the VPN's address, and visitors still arrive at the server's own.
    expect(detectAddresses(nic(NEW), OLD, { outside })).toEqual({ ipv4: NEW, ipv6: "" });
    expect(detectAddresses(nic(NEW, "192.0.2.5"), NEW, { outside }).ipv4).toBe(NEW);
    expect(detectAddresses(nic(NEW, "192.0.2.5"), OLD, { outside }).ipv4).toBeNull();
    expect(detectAddresses(ROUTER, NEW, { outside }).ipv4).toBe(OLD);
    expect(detectAddresses(ROUTER, "", { outside })).toEqual({ ipv4: OLD, ipv6: "", behindRouter: true });
    expect(detectAddresses(ROUTER, "10.0.0.5", {}).ipv4).toBeNull();
  });

  test("CloudPanel's stands in only until a look contradicts it", () => {
    const next = (ipv4: string): SavedLooks => ({ outside: { ...NO_LOOK, next: { ipv4, at: at(START) } } });
    expect(detectAddresses(ROUTER, OLD, next(OLD)).ipv4).toBe(OLD);
    expect(detectAddresses(ROUTER, OLD, next(NEW)).ipv4).toBeNull();
    expect(detectAddresses(ROUTER, "", next(NEW)).ipv4).toBeNull();
    expect(detectAddresses(ROUTER, OLD, { outside: { ...NO_LOOK, failed: "down" } }).ipv4).toBe(OLD);
    expect(detectAddresses(ROUTER, OLD, { outside: { ...NO_LOOK, failed: "vpn", misled: true } }).ipv4).toBeNull();
  });

  test("CloudPanel's is unconfirmed while the last look failed", () => {
    expect(detectAddresses(ROUTER, OLD, { outside: { ...NO_LOOK, failed: "down" } }).unconfirmed).toEqual({ seen: null });
    expect(detectAddresses(ROUTER, OLD, { outside: { ...NO_LOOK, next: { ipv4: OLD, at: at(START) } } }).unconfirmed).toBeUndefined();
  });

  test("Hamachi's 25.x address on an interface is not the server's", () => {
    expect(detectAddresses(nic("192.168.1.20", "25.1.2.3"), "", { outside }).ipv4).toBe(OLD);
  });

  test("the operator's own always wins", () => {
    const looks: SavedLooks = { outside: { ...outside, next: { ipv4: NEW, at: at(START) } }, hosts: { [HOST]: { ipv4: "192.0.2.5", confirmedAt: at(START) } } };
    const detected = detectAddresses(ROUTER, "", looks);
    expect(detected.unconfirmed).toEqual({ seen: NEW });
    expect(serverAddresses({ ipv4: "192.0.2.9", ipv6: "" }, detected, looks)).toEqual({ ipv4: "192.0.2.9", ipv6: "", behindRouter: true });
    expect(serverAddresses({ ipv4: "", ipv6: "", ddns: HOST }, detected, looks)).toEqual({ ipv4: "192.0.2.5", ipv6: "", behindRouter: true });
    expect(serverAddresses({ ipv4: "", ipv6: "", ddns: "other.example.net" }, detected, looks).ipv4).toBeNull();
    expect(serverAddresses({ ipv4: "", ipv6: "" }, detected, looks)).toEqual(detected);
  });

  test("a token is not limited to an address that can change", () => {
    expect(tokenAddresses(detectAddresses(nic(OLD, "2001:4860::1"), "", {}))).toEqual([OLD, "2001:4860::1"]);
    expect(tokenAddresses(detectAddresses(nic("192.168.1.20", "2001:4860::1"), OLD, { outside }))).toEqual([]);
    expect(tokenAddresses({ ipv4: OLD, ipv6: "" }, { hosts: { [HOST]: NO_LOOK } })).toEqual([]);
  });

  test("private, shared, reserved and multicast addresses are not public", () => {
    for (const address of ["0.1.2.3", "10.0.0.1", "25.1.2.3", "100.64.0.1", "100.127.255.1", "127.0.0.1", "169.254.1.1", "172.16.0.1", "172.31.9.9", "192.0.0.2", "192.168.0.1", "198.18.0.1", "198.19.0.1", "224.0.0.1", "240.0.0.1", "255.255.255.255", "2001:db8::1", "", "1.2.3"]) {
      expect([address, isPublicIpv4(address)]).toEqual([address, false]);
    }
    for (const address of [OLD, NEW, "100.63.0.1", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.0.1.1", "192.167.0.1", "198.17.0.1", "198.20.0.1", "223.1.1.1", "1.1.1.1"]) {
      expect([address, isPublicIpv4(address)]).toEqual([address, true]);
    }
  });
});

const STABLE = "2001:4860:0:1::aaaa";
const LEASED = "2001:4860:0:1::5";
const TEMPORARY = "2001:4860:0:1:7cf0:43b:aeb9:82c8";
const RENUMBERED = "2001:4860:0:2::aaaa";
const flags = { lasting: "02", temporary: "01", deprecated: "22", tentative: "40", permanent: "82" };
type Ipv6 = [address: string, state: keyof typeof flags, device?: string];

/** A PC with these IPv6 beside its private IPv4, as Node and as the kernel's /proc/net files list them. */
function pc(addresses: Ipv6[], { ipv4 = "192.168.1.20", route = "eth0" }: { ipv4?: string; route?: string } = {}): { interfaces: Interfaces; kernel: Kernel } {
  const interfaces: Interfaces = { ...nic(ipv4), docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false }] };
  const hex = (address: string) => {
    const [head = "", tail = ""] = address.split("::");
    const [left, right] = [head, tail].map((part) => part ? part.split(":") : []) as [string[], string[]];
    return [...left, ...Array.from({ length: 8 - left.length - right.length }, () => "0"), ...right].map((group) => group.padStart(4, "0")).join("");
  };
  const lines = addresses.map(([address, state, device = "eth0"]) => {
    (interfaces[device] ??= []).push({ address, family: "IPv6", internal: false });
    return `${hex(address)} 02 40 00 ${flags[state]} ${device.padStart(8)}`;
  });
  return { interfaces, kernel: {
    ipv6: () => `${[...lines, "fe800000000000000000000000000001 02 40 20 80     eth0"].join("\n")}\n`,
    routes: () => ["Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT", route && `${route}\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0`,
      "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0"].filter(Boolean).join("\n"),
  } };
}

describe("several public IPv6 behind a router", () => {
  const found = (addresses: Ipv6[], more?: Parameters<typeof pc>[1]) => {
    const { interfaces, kernel } = pc(addresses, more);
    const { ipv6, ipv6Any } = detectAddresses(interfaces, "", {}, kernel);
    return { ipv6, ipv6Any };
  };

  test("the lasting one is used, never one that privacy extensions, an old prefix or a check in progress will take away", () => {
    expect(found([[TEMPORARY, "temporary"], [STABLE, "lasting"]])).toEqual({ ipv6: STABLE, ipv6Any: [STABLE] });
    expect(found([[STABLE, "deprecated"], [RENUMBERED, "lasting"], [LEASED, "tentative"]])).toEqual({ ipv6: RENUMBERED, ipv6Any: [RENUMBERED] });
  });

  test("of SLAAC's and DHCPv6's it is the same one in whatever order they are listed, and one set by hand goes first", () => {
    const both = { ipv6: LEASED, ipv6Any: [LEASED, STABLE] };
    expect(found([[STABLE, "lasting"], [LEASED, "lasting"]])).toEqual(both);
    expect(found([[LEASED, "lasting"], [STABLE, "lasting"]])).toEqual(both);
    expect(found([[LEASED, "lasting"], [STABLE, "permanent"]])).toEqual({ ipv6: STABLE, ipv6Any: [STABLE, LEASED] });
  });

  test("a container bridge's or a tunnel's is not chosen, only kept where it is in use", () => {
    const tunnel = "2001:4860:0:7::1";
    expect(found([["2001:4860:0:1:1::1", "permanent", "docker0"], [tunnel, "permanent", "wg0"], [STABLE, "lasting"]]))
      .toEqual({ ipv6: STABLE, ipv6Any: [STABLE, "2001:4860:0:1:1::1", tunnel] });
    expect(found([[tunnel, "permanent", "wg0"], [TEMPORARY, "temporary"]])).toEqual({ ipv6: null, ipv6Any: [tunnel, TEMPORARY].sort((a) => a === tunnel ? 1 : -1) });
  });

  test("without the kernel's lists none is chosen", () => {
    const { interfaces } = pc([[STABLE, "lasting"], [TEMPORARY, "temporary"]]);
    const broken = { ipv6: () => { throw new Error("ENOENT"); }, routes: () => { throw new Error("ENOENT"); } };
    expect(detectAddresses(interfaces, OLD, {}, broken)).toEqual({ ipv4: OLD, behindRouter: true, ipv6: null, ipv6Any: [STABLE, TEMPORARY] });
  });

  test("a server with a public IPv4, or with no IPv4 way out, is still asked for one", () => {
    const pair: Ipv6[] = [[STABLE, "lasting"], [LEASED, "permanent"]];
    expect(found(pair, { ipv4: NEW })).toEqual({ ipv6: null, ipv6Any: undefined });
    // IPv6 only, whose one IPv4 is Docker's bridge.
    expect(found(pair, { route: "" })).toEqual({ ipv6: null, ipv6Any: undefined });
    const { interfaces, kernel } = pc([[STABLE, "lasting"]], { route: "" });
    interfaces.eth0!.shift();
    expect(tokenAddresses(detectAddresses(interfaces, "", {}, kernel))).toEqual([STABLE]);
  });

  test("a single one is used as before, whatever the kernel says of it, and one typed in wins", () => {
    expect(found([[STABLE, "deprecated"]])).toEqual({ ipv6: STABLE, ipv6Any: undefined });
    const { interfaces, kernel } = pc([[STABLE, "lasting"], [LEASED, "lasting"]]);
    expect(serverAddresses({ ipv4: "", ipv6: "2001:4860:0:9::9" }, detectAddresses(interfaces, OLD, {}, kernel), {}))
      .toEqual({ ipv4: OLD, behindRouter: true, ipv6: "2001:4860:0:9::9" });
  });
});

function site(id: number, domain: string): PanelSite {
  return { id, domain, type: "php", createdAt: START - 86_400_000, selfSigned: false, cloudflareOnly: false };
}

/** A server at home: DNS's own actions against a fake Cloudflare, with the world outside in `outside`. */
function home(options: Pick<LookOptions, "interfaces" | "kernel"> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dns-address-"));
  dirs.push(dir);
  writeFileSync(join(dir, "dns.conf"), "enabled");
  const cf = new FakeCloudflare();
  const agency = cf.account("Home");
  cf.token(TOKEN, { owner: "user", accounts: [agency], zoneEdit: true });
  cf.zone("example.com", agency);
  const fetch = routed(cf, new FakeMailcow());
  const file = join(dir, "state", "public-address.json");
  const env = {
    dir, cf, file, now: START, sites: [site(1, "example.com"), site(2, "shop.example.com")],
    /** The address seen from outside; null while Cloudflare's trace cannot be asked. */
    outside: OLD as string | null,
    panel: "",
    asked: 0,
    onLook: () => {},
    hosts: {} as Record<string, string[] | null>,
    async act<T = DnsReply>(verb: string, body?: unknown, args: string[] = []): Promise<T> {
      return await executeDnsAction([verb, ...args], {
        paths: {
          configFile: join(dir, "dns.conf"), stateDir: join(dir, "state"), smtpConfig: join(dir, "smtp.json"),
          lockFile: join(dir, "dns.lock"), panelDb: join(dir, "db.sq3"), rootUid: process.getuid!(), clpctl: "/bin/false",
        },
        processUid: 0, input: body === undefined ? undefined : JSON.stringify(body), fetch, sites: () => env.sites, now: () => env.now,
        look: {
          interfaces: options.interfaces ?? ROUTER, kernel: options.kernel ?? KERNEL, panel: env.panel, route: ethernet, cloudflare: CLOUDFLARE,
          fetch: async () => { env.asked++; env.onLook(); if (!env.outside) throw new TypeError("fetch failed"); return trace(env.outside); },
          resolve: async (host) => { const found = env.hosts[host]; if (!found) throw new Error("no answer"); return found; },
        },
      }) as T;
    },
    /** The next scheduled check, a quarter of an hour later. */
    async pass(): Promise<DnsReply> {
      env.now += 15 * MINUTE;
      await env.act("reconcile");
      return env.act("list");
    },
    async confirm(reply: DnsReply): Promise<DnsReply> {
      expect(reply.review?.blocked).toBe(false);
      return env.act("confirm", { token: reply.review!.token });
    },
    /** Connected, both sites on the Web profile, Automatic, and the address found. */
    async running(): Promise<void> {
      await env.act("save-connection", { token: TOKEN });
      await env.act("assign", { domains: env.sites.map((entry) => entry.domain), profileId: "web" });
      await env.pass();
      await env.pass();
      await env.confirm(await env.act("set-automatic", { automatic: true }));
    },
    a: () => cf.recordsOf("example.com").filter((record) => record.type === "A").map((record) => `${record.name} ${record.content}`).sort(),
    aaaa: () => cf.recordsOf("example.com").filter((record) => record.type === "AAAA").map((record) => `${record.name} ${record.content}`).sort(),
    set(name: string, content: string): void { cf.recordsOf("example.com").find((record) => record.name === name && record.type === "A")!.content = content; },
    writes: () => cf.writes().length,
  };
  return env;
}

const both = (address: string) => [`*.example.com ${address}`, `example.com ${address}`];
const problems = (reply: DnsReply) => reply.sites.flatMap((entry) => entry.plan?.problems ?? []);

describe("a server at home", () => {
  test("finds its address by itself once CloudPanel's has expired", async () => {
    const env = home();
    await env.act("save-connection", { token: TOKEN });
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    expect(env.asked).toBe(0);
    const once = await env.pass();
    expect(once.server.detected.ipv4).toBeNull();
    expect(once.server.look!.next!.ipv4).toBe(OLD);
    expect(problems(once)[0]).toContain("IPv4 address could not be detected");
    const twice = await env.pass();
    expect(twice.server.detected).toEqual({ ipv4: OLD, ipv6: "", behindRouter: true });
    expect(problems(twice)).toEqual([]);
    expect(twice.tokenIps).toEqual([]);
    // Reading the page asked no one.
    expect(env.asked).toBe(2);
    expect(readLooks(env.file, process.getuid!())).toEqual({ outside: { ipv4: OLD, confirmedAt: at(env.now) } });
  });

  test("asks no one while no provider is connected", async () => {
    const env = home();
    await env.pass();
    expect(env.asked).toBe(0);
    expect(existsSync(env.file)).toBe(false);
  });

  test("a changed address moves its records on the second look, and Activity says from what to what", async () => {
    const env = home();
    await env.running();
    expect(env.a()).toEqual(both(OLD));
    env.outside = NEW;
    const writes = env.writes();
    const once = await env.pass();
    // The records still hold the old one, so nothing is wrong with them yet.
    expect(problems(once)).toEqual([]);
    expect(env.writes()).toBe(writes);
    const twice = await env.pass();
    expect(env.a()).toEqual(both(NEW));
    // The wildcard still covers the shop: nothing was made or deleted on the way.
    expect(env.writes()).toBe(writes + 2);
    expect(twice.log.slice(0, 2).map((line) => [line.action, line.cause])).toEqual(
      Array.from({ length: 2 }, () => ["update", `Scheduled check: address changed from ${OLD} to ${NEW}`]));
    expect(twice.log[0]!.before).toContain(OLD);
    await env.pass();
    expect(env.writes()).toBe(writes + 2);
  });

  test("one wrong answer, and a lookup that is down, write nothing", async () => {
    const env = home();
    await env.running();
    const writes = env.writes();
    for (const outside of [NEW, OLD, null, NEW, OLD, null, null]) {
      env.outside = outside;
      const reply = await env.pass();
      expect(reply.server.detected.ipv4).toBe(OLD);
      expect(problems(reply)).toEqual([]);
    }
    expect(env.writes()).toBe(writes);
    // A new site still gets its records from the last known address.
    env.cf.zone("example.org", [...env.cf.accounts.keys()][0]!);
    env.sites.push(site(3, "example.org"));
    await env.act("assign", { domains: ["example.org"], profileId: "web" }).then(env.confirm);
    expect(env.cf.recordsOf("example.org").map((record) => record.content)).toEqual([OLD, OLD]);
  });

  test("with Automatic off a changed address is shown and not written", async () => {
    const env = home();
    await env.running();
    await env.act("set-automatic", { automatic: false });
    env.outside = NEW;
    const writes = env.writes();
    await env.pass();
    const reply = await env.pass();
    expect(env.a()).toEqual(both(OLD));
    expect(env.writes()).toBe(writes);
    expect(reply.sites.find((entry) => entry.domain === "example.com")!.plan!.changes[0]).toMatchObject({ action: "update", detail: expect.stringContaining(NEW) });
  });

  describe("beside a DDNS client that writes the same records", () => {
    test("the new address it wrote first stays, and there is nothing left to do", async () => {
      const env = home();
      await env.running();
      env.outside = NEW;
      env.set("example.com", NEW);
      env.set("*.example.com", NEW);
      const writes = env.writes();
      const once = await env.pass();
      expect(env.a()).toEqual(both(NEW));
      expect(problems(once)[0]).toBe(`This server's IPv4 address seems to have changed from ${OLD} to ${NEW}; DNS follows once another check finds it too`);
      const twice = await env.pass();
      expect(problems(twice)).toEqual([]);
      expect(env.a()).toEqual(both(NEW));
      expect(env.writes()).toBe(writes);
    });

    test("only the record it leaves behind is moved", async () => {
      const env = home();
      await env.running();
      env.outside = NEW;
      env.set("example.com", NEW);
      await env.pass();
      expect(env.a()).toEqual([`*.example.com ${OLD}`, `example.com ${NEW}`]);
      const writes = env.writes();
      const { log } = await env.pass();
      expect(env.a()).toEqual(both(NEW));
      expect(env.writes()).toBe(writes + 1);
      expect(log[0]).toMatchObject({ subject: "A *.example.com", cause: `Scheduled check: address changed from ${OLD} to ${NEW}` });
    });

    test("its address is not taken back while this server's cannot be checked", async () => {
      const env = home();
      await env.running();
      env.outside = null;
      env.set("example.com", NEW);
      env.set("*.example.com", NEW);
      const writes = env.writes();
      const reply = await env.pass();
      expect(env.writes()).toBe(writes);
      expect(problems(reply)[0]).toBe(`example.com points to ${NEW} instead of ${OLD}, and the last check could not tell which is this server's; DNS leaves it until one can`);
      // The shop, which only the wildcard serves, gets no record of the old address either.
      expect(problems(reply)[1]).toStartWith(`*.example.com points to ${NEW}`);
    });

    test("another address than this server's is put back, as any change made elsewhere", async () => {
      const env = home();
      await env.running();
      env.set("example.com", "192.0.2.5");
      const { log } = await env.pass();
      expect(env.a()).toEqual(both(OLD));
      expect(log[0]).toMatchObject({ cause: "Scheduled check", before: expect.stringContaining("192.0.2.5") });
      // Also the address it had before the last change: that is no move.
      env.outside = NEW;
      await env.pass();
      await env.pass();
      env.set("example.com", OLD);
      expect((await env.pass()).log[0]).toMatchObject({ cause: "Scheduled check", before: expect.stringContaining(OLD) });
    });
  });

  test("while its address is unconfirmed, another one a DDNS client wrote is not deleted either", async () => {
    const env = home();
    await env.running();
    env.outside = null;
    // The wildcard, still with the old address, would make the shop's own record needless.
    env.cf.record("example.com", { type: "A", name: "shop.example.com", content: NEW, proxied: true });
    expect(problems(await env.pass())[0]).toStartWith(`shop.example.com points to ${NEW} instead of ${OLD}`);
    expect(env.a()).toContain(`shop.example.com ${NEW}`);
    env.cf.recordsOf("example.com").find((record) => record.name === "shop.example.com")!.name = "example.com";
    env.outside = NEW;
    expect(problems(await env.pass())[0]).toContain(`seems to have changed from ${OLD} to ${NEW}`);
    expect(env.a()).toContain(`example.com ${NEW}`);
    await env.pass();
    expect(env.a()).toEqual(both(NEW));
  });

  test("an address that only starts like this server's is another one", async () => {
    const env = home();
    env.outside = "203.0.113.1";
    await env.running();
    env.outside = null;
    env.set("example.com", OLD);
    expect(problems(await env.pass())[0]).toStartWith(`example.com points to ${OLD} instead of 203.0.113.1`);
    expect(env.a()).toContain(`example.com ${OLD}`);
  });

  test("CloudPanel's address, an hour old, takes nothing back while no look has settled", async () => {
    const env = home();
    await env.running();
    rmSync(env.file);
    env.panel = OLD;
    env.outside = null;
    env.set("example.com", NEW);
    env.set("*.example.com", NEW);
    expect(problems(await env.pass())[0]).toStartWith(`example.com points to ${NEW} instead of ${OLD}`);
    expect(env.a()).toEqual(both(NEW));
  });

  test("a zone still to be created gets no address the last look contradicts", async () => {
    const env = home();
    await env.running();
    env.outside = NEW;
    await env.pass();
    env.sites.push(site(3, "example.org"));
    const { review } = await env.act("assign", { domains: ["example.org"], profileId: "web" });
    expect(review!.blocked).toBe(true);
    expect(review!.sites[0]!.zone).toBeNull();
    expect(review!.sites[0]!.problems[0]).toContain(`seems to have changed from ${OLD} to ${NEW}`);
  });

  describe("with a Cloudflare Tunnel", () => {
    const TUNNEL = "0b0e7a5e-0000.cfargotunnel.com";
    const cnames = (env: ReturnType<typeof home>) => env.cf.recordsOf("example.com").filter((record) => record.type === "CNAME").map((record) => `${record.name} ${record.content}`);
    const view = (reply: DnsReply, domain: string) => reply.sites.find((entry) => entry.domain === domain)!;

    test("a site behind it keeps its CNAME until an administrator confirms the change", async () => {
      const env = home();
      await env.running();
      env.cf.record("example.com", { type: "CNAME", name: "shop.example.com", content: TUNNEL, proxied: true });
      const writes = env.writes();
      await env.pass();
      const reply = await env.pass();
      expect(cnames(env)).toEqual([`shop.example.com ${TUNNEL}`]);
      expect(env.writes()).toBe(writes);
      expect(siteStatus(view(reply, "shop.example.com"), true)).toMatchObject({ label: "Waits for review", hint: "Takes shop.example.com off the Cloudflare Tunnel" });
      expect(view(reply, "shop.example.com").plan!.tunneled).toEqual(["shop.example.com"]);
      expect(siteStatus(view(reply, "example.com"), true).label).toBe("In sync");
      const review = await env.act("assign", { domains: ["shop.example.com"], profileId: "web" });
      expect(review.review!.text).toContain("It takes shop.example.com off the Cloudflare Tunnel.");
      expect(review.review!.text).not.toContain("DMARC");
      await env.confirm(review);
      expect(cnames(env)).toEqual([]);
      expect(siteStatus(view(await env.pass(), "shop.example.com"), true).label).toBe("In sync");
    });

    test("a wildcard to it stays too, and a site it serves gets no address in its place", async () => {
      const env = home();
      await env.running();
      const wildcard = env.cf.recordsOf("example.com").find((record) => record.name === "*.example.com")!;
      Object.assign(wildcard, { type: "CNAME", content: TUNNEL });
      const writes = env.writes();
      const reply = await env.pass();
      expect(env.writes()).toBe(writes);
      for (const domain of ["example.com", "shop.example.com"]) expect(siteStatus(view(reply, domain), true).label).toBe("Waits for review");
      expect(view(reply, "shop.example.com").plan!.changes[0]!.warning).toBe("Takes shop.example.com off the Cloudflare Tunnel");
    });

    /** `shop` is served by a wildcard to the tunnel and in sync, with no HTTP role of its own. */
    async function onWildcard() {
      const env = home();
      env.sites = [site(2, "shop.example.com")];
      env.cf.record("example.com", { type: "CNAME", name: "*.example.com", content: TUNNEL, proxied: true });
      await env.act("save-connection", { token: TOKEN });
      await env.act("save-profile", { name: "Own mail", role: "mail", records: [
        { type: "MX", name: "{domain}", content: "mail.example.net", proxied: false, ttl: 1, priority: 10, apexOnly: false }] });
      await env.pass();
      await env.pass();
      await env.act("set-automatic", { automatic: true });
      const published = () => env.cf.recordsOf("example.com").map((record) => `${record.type} ${record.name}`).sort();
      const forSite = (verb: string, domain: string, body?: unknown) => env.act(verb, body, [`--domain=${domain}`]);
      return { env, published, forSite };
    }

    test("a new site with mail only does not take itself or a site above it off a wildcard's", async () => {
      const { env, published, forSite } = await onWildcard();
      await env.act("set-default", { mailProfileId: "own-mail" });
      env.sites.push(site(3, "new.example.com"), site(4, "blog.shop.example.com"));
      const reply = await env.pass();
      expect(published()).toEqual(["CNAME *.example.com"]);
      expect(siteStatus(view(reply, "new.example.com"), true).hint).toBe("Takes new.example.com off the Cloudflare Tunnel");
      expect(view(reply, "blog.shop.example.com").plan!.tunneled!.sort()).toEqual(["blog.shop.example.com", "shop.example.com"]);
      await expect(forSite("site-sync", "blog.shop.example.com")).rejects.toThrow("review blog.shop.example.com on the DNS page first");
      await env.pass();
      expect(published()).toEqual(["CNAME *.example.com"]);
      // Its review names the site above it, though that one is not reviewed.
      const review = await env.act("assign", { domains: ["blog.shop.example.com"], mailProfileId: "own-mail" });
      expect(review.review!.text).toMatch(/It takes (?=.*\bblog\.shop\.example\.com)(?=.*(?<!\.)\bshop\.example\.com).* off the Cloudflare Tunnel\./);
      await env.confirm(review);
      expect(published()).toEqual(["CNAME *.example.com", "MX blog.shop.example.com"]);
    });

    test("a verification TXT that would end a wildcard's is refused, and gives the site no address", async () => {
      const { env, published, forSite } = await onWildcard();
      await env.act("set-default", { httpProfileId: "web" });
      env.sites.push(site(3, "new.example.com"));
      expect(siteStatus(view(await env.pass(), "new.example.com"), true).label).toBe("Waits for review");
      const txt = { name: "_check.new.example.com", content: "token=abc" };
      await expect(forSite("site-txt-add", "new.example.com", txt)).rejects.toThrow("That would take new.example.com off the Cloudflare Tunnel");
      expect(published()).toEqual(["CNAME *.example.com"]);
    });

    test("the panel's hostname waits too, with its rules, and Review shows both", async () => {
      const { env, published } = await onWildcard();
      const review = await env.act("set-panel-host", { name: "panel.example.com" });
      expect(review.review!.text).toContain("It takes panel.example.com off the Cloudflare Tunnel.");
      await env.confirm(review);
      const panel = env.cf.recordsOf("example.com").findIndex((record) => record.name === "panel.example.com");
      env.cf.recordsOf("example.com").splice(panel, 1);
      env.cf.rulesets.clear();
      const writes = env.writes();
      const reply = await env.pass();
      expect(env.writes()).toBe(writes);
      expect(reply.panelHost!.plan!.changes.map((change) => `${change.subject}${change.waits ? " waits" : ""}`)).toEqual(["Config rule", "Redirect rule", "A panel.example.com waits"]);
      expect(published()).toEqual(["CNAME *.example.com"]);
      expect(reply.panelHost!.plan!.tunneled).toEqual(["panel.example.com"]);
      expect(dashboardContent(reply)).toMatch(/Takes panel\.example\.com off the Cloudflare Tunnel\.<.*>Review</);
      await env.confirm(await env.act("set-panel-host", { name: "panel.example.com" }));
      expect(published()).toEqual(["A panel.example.com", "CNAME *.example.com"]);
      expect(env.cf.rulesets.size).toBe(2);
    });

    /** The panel's hostname leads to the tunnel over `app`, whose own record would show this server at both. */
    async function overApp() {
      const { env, published } = await onWildcard();
      const addressAt = (name: string) => env.cf.recordsOf("example.com").filter((record) => record.name === name).map((record) => `${record.type} ${record.content}${record.proxied ? " proxied" : ""}`);
      env.cf.deniedPhases.add("http_config_settings");
      env.cf.recordsOf("example.com").splice(0);
      env.cf.record("example.com", { type: "CNAME", name: "app.example.com", content: TUNNEL, proxied: true });
      env.cf.record("example.com", { type: "CNAME", name: "panel.example.com", content: "app.example.com", proxied: false });
      await env.act("save-profile", { name: "Open", role: "http", records: [
        { type: "A", name: "{domain}", content: "{ipv4}", proxied: false, ttl: 1, priority: null, apexOnly: false }] });
      // Both are chosen in Ask first, so neither was reviewed.
      await env.act("set-automatic", { automatic: false });
      env.sites = [site(3, "app.example.com")];
      await env.act("assign", { domains: ["app.example.com"], httpProfileId: "open" });
      await env.act("set-panel-host", { name: "panel.example.com" });
      const file = join(env.dir, "state", "policy.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), automatic: true }));
      return { env, published, addressAt };
    }

    for (const [from, ask] of Object.entries({
      "the site": { verb: "assign", body: { domains: ["app.example.com"], httpProfileId: "open" } },
      "CloudPanel's domain": { verb: "set-panel-host", body: { name: "panel.example.com" } },
    })) {
      test(`a change that waits for the tunnel and for what it shows of the panel's hostname is settled by one review, from ${from}`, async () => {
        const { env, addressAt } = await overApp();
        const before = env.writes();
        const waiting = await env.pass();
        expect(env.writes()).toBe(before);
        const app = view(waiting, "app.example.com");
        expect(app.plan!.tunneled!.sort()).toEqual(["app.example.com", "panel.example.com"]);
        expect(app.plan!.changes.map((change) => change.waits)).toEqual(app.plan!.changes.map(() => "panel"));
        expect(siteStatus(app, true).hint).toMatch(/off the Cloudflare Tunnel\. Would show this server's address at CloudPanel's domain$/);
        const reply = await env.act(ask.verb, ask.body);
        expect(reply.review!.sites.map((plan) => plan.domain).sort()).toEqual(["app.example.com", "panel.example.com"]);
        expect(reply.review!.text).toMatch(/It takes .*panel\.example\.com.* off the Cloudflare Tunnel\./);
        expect(reply.review!.sites.find((plan) => plan.panel)!.changes.at(-1)!.detail).toStartWith("Shows this server's address for now");
        await env.confirm(reply);
        expect(addressAt("app.example.com")).toEqual([`A ${OLD}`]);
        expect(addressAt("panel.example.com")).toEqual([`A ${OLD}`]);
        const after = await env.pass();
        expect([view(after, "app.example.com").plan!, after.panelHost!.plan!].flatMap((plan) => plan.changes.filter((change) => change.waits))).toEqual([]);
      });
    }

    test("a CNAME that leads to the tunnel over another name counts, and a loop of them ends", async () => {
      const { env } = await onWildcard();
      const wildcard = env.cf.recordsOf("example.com")[0]!;
      wildcard.content = "Example.com";
      env.cf.record("example.com", { type: "CNAME", name: "example.com", content: TUNNEL, proxied: true });
      await env.act("set-default", { httpProfileId: "web" });
      env.sites.push(site(3, "new.example.com"));
      expect(view(await env.pass(), "new.example.com").plan!.tunneled).toEqual(["new.example.com"]);
      expect(env.a()).toEqual([]);
      wildcard.content = "loop.example.com";
      env.sites.push(site(4, "other.example.com"));
      expect(view(await env.pass(), "other.example.com").plan!.tunneled).toBeUndefined();
      expect(env.a()).toContain(`other.example.com ${OLD}`);
    });

    test("a name that is off the tunnel between two writes counts, as the second one can fail", async () => {
      const { env, published } = await onWildcard();
      await env.act("save-profile", { name: "Tunnel", role: "http", records: ["{domain}", "*.{domain}"].map((name) => (
        { type: "CNAME", name, content: TUNNEL, proxied: true, ttl: 1, priority: null, apexOnly: false })) });
      await env.act("set-default", { httpProfileId: "tunnel" });
      env.sites = [site(3, "one.dev.example.com"), site(4, "dev.example.com")];
      const file = join(env.dir, "state", "policy.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), knownSiteIds: [3] }));
      expect(view(await env.pass(), "dev.example.com").plan!.tunneled).toEqual(["one.dev.example.com"]);
      expect(published()).toEqual(["CNAME *.example.com"]);
    });

    test("a review names a sibling whose wildcard ends once their empty parent exists", async () => {
      const { env } = await onWildcard();
      env.sites = [site(3, "one.shop.example.com"), site(4, "two.shop.example.com")];
      await env.act("save-server", { ipv4: OLD, ipv6: "" });
      const { review } = await env.act("assign", { domains: ["two.shop.example.com"], httpProfileId: "web" });
      expect(review!.text).toContain("It takes one.shop.example.com, two.shop.example.com off the Cloudflare Tunnel.");
    });

    test("a site that comes to the tunnel between a review and its confirmation is shown first", async () => {
      const { env } = await onWildcard();
      env.cf.record("example.com", { type: "TXT", name: "_dmarc.example.com", content: '"v=DMARC1; p=reject"' });
      await env.act("save-profile", { name: "Loose", role: "mail", replaceDmarc: true, records: [
        { type: "TXT", name: "_dmarc.{domain}", content: "v=DMARC1; p=none", proxied: false, ttl: 1, priority: null, apexOnly: false }] });
      const first = await env.act("assign", { domains: ["shop.example.com"], mailProfileId: "loose" });
      expect(first.review!.text).toContain("It takes shop.example.com off the Cloudflare Tunnel.");
      env.sites.push(site(3, "x.shop.example.com"));
      const second = await env.confirm(first);
      expect(second.review!.text).toContain("x.shop.example.com");
    });

    test("removing a deleted site's records names the sites that reached the tunnel by them", async () => {
      const { env, published } = await onWildcard();
      await env.act("save-profile", { name: "Tunnel", role: "http", records: [
        { type: "CNAME", name: "*.{domain}", content: TUNNEL, proxied: true, ttl: 1, priority: null, apexOnly: false }] });
      env.sites.push(site(1, "example.com"));
      await env.confirm(await env.act("assign", { domains: ["example.com"], httpProfileId: "tunnel" }));
      await env.pass();
      env.sites.pop();
      await env.pass();
      const reply = await env.act("remove-records", { domain: "example.com" });
      expect(reply.review!.text).toContain("It takes shop.example.com off the Cloudflare Tunnel.");
      expect(reply.review!.sites[0]!.changes[0]!.warning).toBe("Takes shop.example.com off the Cloudflare Tunnel");
      await env.confirm(reply);
      expect(published()).toEqual([]);
    });

    test("removing the tunnel's wildcard, once confirmed, gives the panel's hostname a proxied record instead", async () => {
      const { env, published } = await onWildcard();
      await env.act("save-profile", { name: "Tunnel", role: "http", records: [
        { type: "CNAME", name: "*.{domain}", content: TUNNEL, proxied: true, ttl: 1, priority: null, apexOnly: false }] });
      env.sites = [site(1, "example.com")];
      await env.confirm(await env.act("assign", { domains: ["example.com"], httpProfileId: "tunnel" }));
      const file = join(env.dir, "state", "policy.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), panelHost: "panel.example.com" }));
      env.sites = [site(2, "shop.example.com")];
      await env.pass();
      expect(published()).toEqual(["CNAME *.example.com"]);
      const reply = await env.act("remove-records", { domain: "example.com" });
      expect(reply.review!.text).toMatch(/It takes .*panel\.example\.com.* off the Cloudflare Tunnel\./);
      await env.confirm(reply);
      expect(published()).toEqual(["A panel.example.com"]);
      expect(env.cf.recordsOf("example.com")[0]!.proxied).toBe(true);
    });

    test("in random zones no name leaves the tunnel but in a review that named it", async () => {
      let seed = 552;
      const random = (below: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return Math.floor(seed / 2 ** 31 * below); };
      const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;
      const NAMES = ["example.com", "shop.example.com", "blog.shop.example.com", "one.dev.example.com", "two.dev.example.com", "a.two.dev.example.com", "new.example.com"];
      /** RFC 4592 by its text, apart from the code under test. */
      const tunnel = (records: Record<string, unknown>[], name: string, hops = 0): boolean => {
        const at = (owner: string) => records.filter((record) => record.name === owner);
        const exists = (owner: string) => records.some((record) => record.name === owner || String(record.name).endsWith(`.${owner}`));
        let found = at(name);
        if (!exists(name)) {
          let parent = name;
          do parent = parent.slice(parent.indexOf(".") + 1); while (parent.includes(".") && !exists(parent));
          found = at(`*.${parent}`);
        }
        const target = found.find((record) => record.type === "CNAME")?.content as string | undefined;
        return target !== undefined && (target === TUNNEL || (hops < 9 && tunnel(records, target, hops + 1)));
      };
      let named = 0;
      let waited = 0;
      for (let round = 0; round < 40; round++) {
        const env = home({ interfaces: nic(OLD) });
        env.sites = [];
        await env.act("save-connection", { token: TOKEN });
        await env.act("save-profile", { name: "Own mail", role: "mail", records: [
          { type: "MX", name: "{domain}", content: "mail.example.net", proxied: false, ttl: 1, priority: 10, apexOnly: false },
          { type: "TXT", name: "{domain}", content: "v=spf1 mx ~all", proxied: false, ttl: 1, priority: null, apexOnly: false }] });
        await env.act("save-profile", { name: "Tunnel", role: "http", records: [
          { type: "CNAME", name: pick(["{domain}", "*.{domain}"]), content: TUNNEL, proxied: true, ttl: 1, priority: null, apexOnly: false }] });
        for (const name of ["*.example.com", ...NAMES, "*.dev.example.com"]) {
          if (random(name.startsWith("*.") ? 2 : 5) === 0) {
            const target = pick([TUNNEL, TUNNEL, "example.com", "shop.example.com"]);
            if (target !== name) env.cf.record("example.com", { type: "CNAME", name, content: target, proxied: true });
          }
        }
        await env.act("set-automatic", { automatic: true });
        await env.act("set-default", { httpProfileId: pick(["web", "tunnel", null]), mailProfileId: pick(["own-mail", null]) });
        const step = async (what: string, run: () => Promise<DnsReply | null>) => {
          const before = structuredClone(env.cf.recordsOf("example.com"));
          const reply = await run().catch(() => null);
          const text = reply?.review?.blocked === false ? reply.review.text : "";
          if (text) await env.act("confirm", { token: reply!.review!.token });
          const allowed = /It takes (.*) off the Cloudflare Tunnel/.exec(text)?.[1]!.split(", ") ?? [];
          named += allowed.length;
          const left = env.sites.map((entry) => entry.domain).filter((name) => tunnel(before, name) && !tunnel(env.cf.recordsOf("example.com"), name));
          expect({ round, what, unnamed: left.filter((name) => !allowed.includes(name)) }).toEqual({ round, what, unnamed: [] });
        };
        for (let turn = 0; turn < 7; turn++) {
          const domain = pick(NAMES);
          const known = env.sites.some((entry) => entry.domain === domain);
          if (!known) {
            env.sites.push(site(100 + turn, domain));
            await step(`create ${domain}`, () => env.pass());
          } else {
            await step(`sync ${domain}`, () => env.act("site-sync", undefined, [`--domain=${domain}`]));
            await step(`TXT ${domain}`, () => env.act("site-txt-add", { name: `_check.${domain}`, content: "token=abc" }, [`--domain=${domain}`]));
            if (random(3)) await step(`assign ${domain}`, () => env.act("assign", { domains: [domain], httpProfileId: pick(["web", "tunnel", null]), mailProfileId: pick(["own-mail", null]) }));
            else {
              env.sites = env.sites.filter((entry) => entry.domain !== domain);
              await step(`delete ${domain}`, () => env.pass());
              await step(`remove records ${domain}`, () => env.act("remove-records", { domain }));
            }
          }
          await step("check", () => env.pass());
          waited += (await env.act("list")).sites.filter((entry) => entry.plan?.tunneled && entry.plan.changes.some((change) => change.waits)).length;
        }
      }
      expect(named).toBeGreaterThan(10);
      expect(waited).toBeGreaterThan(10);
    });

    test("a site in sync beside a tunnel asks for nothing", async () => {
      const { env } = await onWildcard();
      env.cf.record("example.com", { type: "MX", name: "shop.example.com", content: "mail.example.net", priority: 10 });
      await env.confirm(await env.act("assign", { domains: ["shop.example.com"], mailProfileId: "own-mail" }));
      const writes = env.writes();
      const reply = await env.pass();
      expect(siteStatus(view(reply, "shop.example.com"), true).label).toBe("In sync");
      expect(view(reply, "shop.example.com").plan!.tunneled).toBeUndefined();
      expect(env.writes()).toBe(writes);
    });

    test("a new site at its name waits as well, and asks for no certificate", async () => {
      const env = home();
      await env.running();
      env.cf.record("example.com", { type: "CNAME", name: "new.example.com", content: TUNNEL, proxied: true });
      await env.act("set-default", { httpProfileId: "web" });
      env.sites.push(site(3, "new.example.com"));
      const reply = await env.pass();
      expect(cnames(env)).toEqual([`new.example.com ${TUNNEL}`]);
      expect(siteStatus(view(reply, "new.example.com"), true).hint).toBe("Takes new.example.com off the Cloudflare Tunnel");
      expect(readiness(view(reply, "new.example.com").plan!)).toEqual({ ready: false, reason: "Its DNS changes would end a Cloudflare Tunnel's record, and wait for review" });
    });
  });

  describe("with CloudPanel's domain unproxied", () => {
    const THIRD = "192.0.2.77";
    async function unproxied() {
      const env = home();
      await env.running();
      env.cf.deniedPhases.add("http_config_settings");
      // A wildcard that is not the name's own, so that it keeps a record.
      await env.act("save-profile", { id: "web", name: "Web", role: "http", records: [
        { type: "A", name: "{domain}", content: "{ipv4}", proxied: true, ttl: 1, priority: null, apexOnly: false }] }).then(env.confirm);
      await env.confirm(await env.act("set-panel-host", { name: "panel.example.com" }));
      const panel = () => env.a().filter((record) => record.startsWith("panel."));
      const moveTo = async (address: string) => { env.outside = address; await env.pass(); return env.pass(); };
      return { env, panel, moveTo };
    }

    test("one agreed to goes on following it, once it is confirmed", async () => {
      const { env, panel } = await unproxied();
      env.outside = NEW;
      await env.pass();
      expect(panel()).toEqual([`panel.example.com ${OLD}`]);
      const { log, panelHost } = await env.pass();
      expect(panel()).toEqual([`panel.example.com ${NEW}`]);
      expect(panelHost!.plan!.changes.filter((change) => change.action !== "note")).toEqual([]);
      expect(log.find((line) => line.sites.includes("panel.example.com"))).toMatchObject({ cause: `Scheduled check: address changed from ${OLD} to ${NEW}` });
    });

    test("the address a DDNS client wrote first is not taken back while this server's cannot be checked", async () => {
      const { env, panel } = await unproxied();
      env.outside = null;
      env.set("panel.example.com", NEW);
      const { panelHost } = await env.pass();
      expect(panel()).toEqual([`panel.example.com ${NEW}`]);
      expect(panelHost!.plan!.problems[0]).toStartWith(`panel.example.com points to ${NEW} instead of ${OLD}`);
    });

    test("without that, the new address waits for a review", async () => {
      const { env, panel, moveTo } = await unproxied();
      const file = join(env.dir, "state", "status.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), panelShown: null }));
      const { panelHost, sites } = await moveTo(NEW);
      expect(panel()).toEqual([`panel.example.com ${OLD}`]);
      expect(panelHost!.plan!.changes[0]).toMatchObject({ action: "update", waits: true });
      // The sites do not wait for it.
      expect(env.a()).toContain(`example.com ${NEW}`);
      expect(sites.flatMap((entry) => entry.plan?.changes ?? [])).toEqual([]);
      await env.confirm(await env.act("set-panel-host", { name: "panel.example.com" }));
      expect(panel()).toEqual([`panel.example.com ${NEW}`]);
      await moveTo(THIRD);
      expect(panel()).toEqual([`panel.example.com ${THIRD}`]);
    });
  });

  test("an address typed in wins, and nothing is looked up", async () => {
    const env = home();
    await env.running();
    await env.confirm(await env.act("save-server", { ipv4: "192.0.2.9", ipv6: "" }));
    expect(env.a()).toEqual(both("192.0.2.9"));
    const { asked } = env;
    env.outside = NEW;
    await env.pass();
    await env.pass();
    expect(env.a()).toEqual(both("192.0.2.9"));
    expect(env.asked).toBe(asked);
  });

  test("once it is taken out, DNS looks at once, and the review shows what it found", async () => {
    const env = home();
    await env.running();
    await env.confirm(await env.act("save-server", { ipv4: "192.0.2.9", ipv6: "" }));
    for (let hour = 0; hour < 5; hour++) await env.pass();
    env.outside = null;
    await expect(env.act("save-server", { ipv4: "", ipv6: "" })).rejects.toThrow("IPv4 address was not found: Cloudflare could not be asked");
    expect((await env.act("list")).server.ipv4).toBe("192.0.2.9");
    env.outside = NEW;
    const review = await env.act("save-server", { ipv4: "", ipv6: "" });
    expect(review.review!.sites[0]!.changes[0]).toMatchObject({ action: "update", detail: expect.stringContaining(NEW) });
    // A check while the review is open does not forget it.
    env.now += MINUTE;
    await env.act("reconcile");
    await env.confirm(review);
    expect(env.a()).toEqual(both(NEW));
    const writes = env.writes();
    expect(problems(await env.pass())).toEqual([]);
    expect(env.writes()).toBe(writes);
  });

  test("a DDNS hostname is followed, and one that stops resolving keeps its last address", async () => {
    const env = home();
    await env.running();
    env.hosts[HOST] = [NEW];
    const { asked } = env;
    const review = await env.act("save-server", { ipv4: ` ${HOST.toUpperCase()} `, ipv6: "" });
    expect(review.review!.sites[0]!.changes[0]!.detail).toContain(NEW);
    const saved = await env.confirm(review);
    expect(saved.server).toMatchObject({ ipv4: "", ddns: HOST, look: { ipv4: NEW } });
    expect(env.a()).toEqual(both(NEW));
    const writes = env.writes();
    for (const answer of [null, [], ["192.168.1.20"], ["104.17.2.3"]]) {
      env.hosts[HOST] = answer;
      const reply = await env.pass();
      expect(reply.server.look).toMatchObject({ ipv4: NEW, failed: expect.stringContaining(HOST) });
      expect(problems(reply)).toEqual([]);
    }
    expect(env.writes()).toBe(writes);
    env.hosts[HOST] = ["192.0.2.77"];
    await env.pass();
    expect(env.a()).toEqual(both(NEW));
    await env.pass();
    expect(env.a()).toEqual(both("192.0.2.77"));
    expect(env.asked).toBe(asked);
  });

  test("a hostname that leads nowhere, or that DNS writes itself, is refused as it is saved", async () => {
    const env = home();
    await env.running();
    const save = (ipv4: string) => env.act("save-server", { ipv4, ipv6: "" });
    await expect(save(HOST)).rejects.toThrow(`${HOST} could not be looked up`);
    env.hosts["example.com"] = env.hosts["shop.example.com"] = [OLD];
    await expect(save("example.com")).rejects.toThrow("DNS writes the address example.com leads to");
    await expect(save("shop.example.com")).rejects.toThrow("DNS writes the address shop.example.com leads to");
    for (const mistyped of ["203.0.113", "203.0.113.300", "2001:db8::1", "not a name"]) await expect(save(mistyped)).rejects.toThrow("The IPv4 address");
    expect((await env.act("list")).server).toMatchObject({ ipv4: "", detected: { ipv4: OLD } });
    expect((await env.act("list")).server.ddns).toBeUndefined();
    expect(JSON.parse(readFileSync(join(env.dir, "state", "policy.json"), "utf8")).server).toEqual({ ipv4: "", ipv6: "" });
  });

  test("a hostname that only DNS's own wildcard answers, or that a profile will write, is refused; one with a record of its own is not", async () => {
    const env = home();
    await env.running();
    env.hosts["home.example.com"] = env.hosts["www.example.com"] = [OLD];
    const save = (ipv4: string) => env.act("save-server", { ipv4, ipv6: "" });
    await expect(save("home.example.com")).rejects.toThrow("DNS writes the address home.example.com leads to");
    env.cf.record("example.com", { type: "A", name: "home.example.com", content: OLD, proxied: false });
    await env.confirm(await env.act("save-server", { ipv4: "home.example.com", ipv6: "" }));
    expect((await env.act("list")).server.ddns).toBe("home.example.com");
    // Its record gone, the wildcard answers in its place, with what DNS wrote.
    env.cf.recordsOf("example.com").splice(env.cf.recordsOf("example.com").findIndex((record) => record.name === "home.example.com"), 1);
    expect((await env.pass()).server.look).toMatchObject({ ipv4: OLD, failed: expect.stringContaining("DNS writes the address home.example.com leads to") });
    // A CNAME leads to what DNS writes too, also over another name.
    env.hosts["ddns.example.com"] = [OLD];
    env.cf.record("example.com", { type: "CNAME", name: "ddns.example.com", content: "Alias.example.com", proxied: false });
    const alias = env.cf.record("example.com", { type: "CNAME", name: "alias.example.com", content: "shop.example.com", proxied: false });
    await expect(save("ddns.example.com")).rejects.toThrow("DNS writes the address ddns.example.com leads to");
    alias.content = "client.example.net";
    expect((await save("ddns.example.com")).review!.blocked).toBe(false);
    await env.confirm(await save("ddns.example.com"));
    // Where it leads is in no zone here, so a connection that cannot be read now does not matter.
    env.cf.token(`${TOKEN}-2`, { owner: "user", accounts: [env.cf.account("Other")], zoneEdit: true });
    await env.act("save-connection", { token: `${TOKEN}-2` });
    env.cf.tokens.delete(`${TOKEN}-2`);
    env.hosts["ddns.example.com"] = [OLD];
    const { look: followed } = (await env.pass()).server;
    expect(followed!.failed).toBeUndefined();
    env.cf.token(`${TOKEN}-2`, { owner: "user", accounts: [], zoneEdit: true });
    await env.act("set-automatic", { automatic: false });
    await env.act("save-profile", { name: "With www", role: "http", records: [
      { type: "A", name: "www.{domain}", content: "{ipv4}", proxied: false, ttl: 1, priority: null, apexOnly: false }] });
    await env.act("assign", { domains: ["example.com"], profileId: "with-www" });
    await expect(save("www.example.com")).rejects.toThrow("DNS writes the address www.example.com leads to");
  });

  test("a check still looking when DNS is disabled does not save what it found", async () => {
    const env = home();
    await env.act("save-connection", { token: TOKEN });
    const { asked } = env;
    env.now += 15 * MINUTE;
    env.onLook = () => rmSync(join(env.dir, "dns.conf"));
    await env.act("reconcile").catch(() => {});
    expect(env.asked).toBe(asked + 1);
    expect(existsSync(env.file)).toBe(false);
  });

  test("a look from before an address came to an interface is not shown", async () => {
    const options = { interfaces: ROUTER };
    const env = home(options);
    await env.running();
    env.outside = NEW;
    await env.pass();
    options.interfaces = nic("192.0.2.5");
    const { server } = await env.act("list");
    expect(server.detected.ipv4).toBe("192.0.2.5");
    expect(server.look).toBeUndefined();
  });

  test("a server with IPv6 only has no IPv4 to find", async () => {
    const env = home({ interfaces: nic("2001:4860::1") });
    env.outside = null;
    await env.act("save-connection", { token: TOKEN });
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    await env.pass();
    const reply = await env.pass();
    expect(reply.server.detected).toEqual({ ipv4: null, ipv6: "2001:4860::1" });
    // Its IPv6 does not change with a router's, so a token may be limited to it.
    expect(reply.tokenIps).toEqual(["2001:4860::1"]);
    expect(problems(reply)[0]).toContain("IPv4 address could not be detected");
    expect(env.a()).toEqual([]);
  });

  test("a public address that changes on the interface is followed at once, with its reason", async () => {
    const interfaces = nic(OLD);
    const env = home({ interfaces });
    await env.running();
    interfaces.eth0[0]!.address = NEW;
    const { log } = await env.pass();
    expect(env.a()).toEqual(both(NEW));
    expect(log[0]!.cause).toBe(`Scheduled check: address changed from ${OLD} to ${NEW}`);
    expect(env.asked).toBe(0);
  });

  describe("a published SPF", () => {
    async function mailing(options: Pick<LookOptions, "interfaces" | "kernel"> = {}, panel = "") {
      const env = home(options);
      env.panel = panel;
      env.sites = env.sites.slice(0, 1);
      await env.act("save-connection", { token: TOKEN });
      await env.act("save-profile", { name: "Own mail", role: "mail", records: [
        { type: "TXT", name: "{domain}", content: "v=spf1 ip4:{ipv4} ~all", proxied: false, ttl: 1, priority: null, apexOnly: true }] });
      env.cf.record("example.com", { type: "TXT", name: "example.com", content: "\"v=spf1 include:_spf.example.net ~all\"" });
      await env.act("assign", { domains: ["example.com"], httpProfileId: "web", mailProfileId: "own-mail" });
      await env.pass();
      await env.pass();
      await env.confirm(await env.act("set-automatic", { automatic: true }));
      const spf = () => String(env.cf.recordsOf("example.com").find((record) => record.type === "TXT")!.content);
      expect(spf()).toContain(`v=spf1 include:_spf.example.net ip4:${OLD} ~all`);
      return { env, spf };
    }

    test("gives up the old address with the records", async () => {
      const { env, spf } = await mailing();
      env.outside = NEW;
      await env.pass();
      await env.pass();
      expect(spf()).toContain(`v=spf1 include:_spf.example.net ip4:${NEW} ~all`);
      expect(spf()).not.toContain(OLD);
    });

    test("gives up the first address too when a second change comes before DNS could write", async () => {
      const { env, spf } = await mailing();
      const { id } = env.cf.recordsOf("example.com").find((record) => record.type === "TXT")!;
      env.outside = NEW;
      await env.pass();
      env.cf.failOn = (method, path) => method !== "GET" && path.includes(String(id));
      await env.pass();
      expect(env.cf.failOn).toBeNull();
      expect(env.a()).toEqual(both(NEW));
      expect(spf()).toContain(OLD);
      env.outside = "192.0.2.77";
      await env.pass();
      expect(spf()).toContain(OLD);
      await env.pass();
      expect(spf()).toContain("v=spf1 include:_spf.example.net ip4:192.0.2.77 ~all");
    });

    test("leaves the old address once it has moved, in an edit made later and in another zone, as another server may have it now", async () => {
      const { env, spf } = await mailing();
      env.outside = NEW;
      await env.pass();
      await env.pass();
      env.now += 50 * 24 * 60 * MINUTE;
      env.cf.recordsOf("example.com").find((record) => record.type === "TXT")!.content = `"v=spf1 ip4:${OLD} mx ~all"`;
      await env.pass();
      expect(spf()).toContain(`v=spf1 ip4:${OLD} mx ip4:${NEW} ~all`);
      env.cf.zone("example.org", [...env.cf.accounts.keys()][0]!);
      env.cf.record("example.org", { type: "TXT", name: "example.org", content: `"v=spf1 ip4:${OLD} ~all"` });
      env.sites.push(site(3, "example.org"));
      await env.confirm(await env.act("assign", { domains: ["example.org"], httpProfileId: "web", mailProfileId: "own-mail" }));
      expect(String(env.cf.recordsOf("example.org").find((record) => record.type === "TXT")!.content)).toContain(`v=spf1 ip4:${OLD} ip4:${NEW} ~all`);
    });

    test("keeps the old address where it was put beside the new one by hand, also once the new one is taken out", async () => {
      const { env, spf } = await mailing();
      env.outside = NEW;
      await env.pass();
      await env.pass();
      const record = env.cf.recordsOf("example.com").find((entry) => entry.type === "TXT")!;
      record.content = `"v=spf1 ip4:${NEW} ip4:${OLD} ~all"`;
      await env.pass();
      record.content = `"v=spf1 ip4:${OLD} ~all"`;
      await env.pass();
      expect(spf()).toContain(`v=spf1 ip4:${OLD} ip4:${NEW} ~all`);
    });

    test("keeps the old address when another is typed in, as mail may still leave from it", async () => {
      const { env, spf } = await mailing();
      await env.confirm(await env.act("save-server", { ipv4: "192.0.2.9", ipv6: "" }));
      expect(spf()).toContain(`v=spf1 include:_spf.example.net ip4:${OLD} ip4:192.0.2.9 ~all`);
      await env.pass();
      expect(spf()).toContain(`ip4:${OLD} ip4:192.0.2.9`);
    });

    test("keeps an address the server still has on an interface", async () => {
      const options = { interfaces: nic(OLD, NEW) };
      const { env, spf } = await mailing(options, OLD);
      env.panel = NEW;
      await env.pass();
      expect(env.a()).toEqual(both(NEW));
      expect(spf()).toContain(`v=spf1 include:_spf.example.net ip4:${OLD} ip4:${NEW} ~all`);
    });
  });
});

test("the IPv6 a www. site's own record has is kept", async () => {
  const options = pc([[LEASED, "lasting"], [STABLE, "lasting"]]);
  const env = home(options);
  env.sites = [site(1, "www.example.com")];
  env.cf.record("example.com", { type: "AAAA", name: "www.example.com", content: STABLE, proxied: true });
  await env.running();
  expect(env.aaaa()).toEqual([`www.example.com ${STABLE}`]);
});

test("disabling DNS deletes the address it found", () => {
  const run = spyOn(command, "tryRun").mockImplementation(() => true as never);
  const remove = spyOn(fs, "rmSync").mockImplementation(() => {});
  try {
    DNS_ADDON.withdrawn!();
    expect(remove.mock.calls).toEqual([[LOOKS_FILE, { force: true }]]);
  } finally {
    remove.mockRestore();
    run.mockRestore();
  }
});

describe("a PC at home with several IPv6", () => {
  /** Running with these, which `have` changes as a router or the kernel would. */
  const pcAtHome = () => {
    const options: Pick<LookOptions, "interfaces" | "kernel"> = {};
    const have = (addresses: Ipv6[], more?: Parameters<typeof pc>[1]) => { Object.assign(options, pc(addresses, more)); };
    have([[STABLE, "lasting"], [TEMPORARY, "temporary"]]);
    return { ...home(options), options, have };
  };

  test("its sites no longer stop, and a new temporary address each day moves nothing", async () => {
    const env = pcAtHome();
    await env.running();
    expect(env.a()).toEqual(both(OLD));
    expect(env.aaaa()).toEqual(both(STABLE));
    const writes = env.writes();
    for (const interfaceId of ["1111", "2222"]) {
      env.have([[STABLE, "lasting"], [TEMPORARY, "deprecated"], [`2001:4860:0:1:9::${interfaceId}`, "temporary"]]);
      expect(problems(await env.pass())).toEqual([]);
    }
    expect(env.writes()).toBe(writes);
  });

  test("another that would be chosen first does not take the place of the one in use", async () => {
    const env = pcAtHome();
    await env.running();
    const writes = env.writes();
    env.have([[LEASED, "permanent"], [STABLE, "lasting"], [TEMPORARY, "temporary"]]);
    const reply = await env.pass();
    expect(reply.server.detected.ipv6).toBe(STABLE);
    expect(env.writes()).toBe(writes);
    // Nor does it for a site in a zone with no records yet.
    env.cf.zone("example.org", [...env.cf.accounts.keys()][0]!);
    env.sites.push(site(3, "example.org"));
    await env.confirm(await env.act("assign", { domains: ["example.org"], profileId: "web" }));
    expect(env.cf.recordsOf("example.org").filter((record) => record.type === "AAAA").map((record) => record.content)).toEqual([STABLE, STABLE]);
  });

  test("once the one in use is gone its records move, once, and Activity says why", async () => {
    const env = pcAtHome();
    env.have([[STABLE, "lasting"], [LEASED, "lasting"]]);
    await env.running();
    expect(env.aaaa()).toEqual(both(LEASED));
    env.have([[STABLE, "lasting"], [TEMPORARY, "temporary"]]);
    const { log } = await env.pass();
    expect(env.aaaa()).toEqual(both(STABLE));
    expect(log[0]!.cause).toBe(`Scheduled check: address changed from ${LEASED} to ${STABLE}`);
    const writes = env.writes();
    env.have([[STABLE, "lasting"], [LEASED, "lasting"]]);
    await env.pass();
    expect(env.writes()).toBe(writes);
  });

  test("a new prefix from the provider is followed once the router retires the old one", async () => {
    const env = pcAtHome();
    await env.running();
    env.have([[RENUMBERED, "lasting"], [STABLE, "lasting"]]);
    await env.pass();
    expect(env.aaaa()).toEqual(both(STABLE));
    env.have([[RENUMBERED, "lasting"], [STABLE, "deprecated"]]);
    const { log } = await env.pass();
    expect(env.aaaa()).toEqual(both(RENUMBERED));
    expect(log[0]!.cause).toBe(`Scheduled check: address changed from ${STABLE} to ${RENUMBERED}`);
  });

  test("while the kernel's lists cannot be read, the records in use stay as they are", async () => {
    const env = pcAtHome();
    await env.running();
    const writes = env.writes();
    env.options.kernel = { ipv6: () => { throw new Error("EACCES"); }, routes: () => { throw new Error("EACCES"); } };
    expect(problems(await env.pass())).toEqual([]);
    expect(env.aaaa()).toEqual(both(STABLE));
    // None of what is left is in use, so the sites wait and keep what they have.
    env.options.interfaces = pc([[LEASED, "lasting"], [TEMPORARY, "temporary"]]).interfaces;
    expect(problems(await env.pass())[0]).toContain("IPv6 address could not be detected");
    expect(env.aaaa()).toEqual(both(STABLE));
    expect(env.writes()).toBe(writes);
  });

  test("an IPv6 record made by hand that works is kept, also where it is the only way in", async () => {
    const env = pcAtHome();
    env.have([[LEASED, "lasting"], [STABLE, "lasting"]]);
    // The router lets in this one alone, and the provider's shared IPv4 leads nowhere.
    for (const name of ["example.com", "*.example.com"]) env.cf.record("example.com", { type: "AAAA", name, content: STABLE, proxied: true });
    // A DDNS client's name for the same PC does not count.
    env.cf.record("example.com", { type: "AAAA", name: "home.example.com", content: LEASED, proxied: false });
    await env.running();
    await env.pass();
    const reply = await env.pass();
    expect(problems(reply)).toEqual([]);
    expect(reply.server.detected.ipv6).toBe(STABLE);
    expect(env.aaaa()).toEqual([...both(STABLE), `home.example.com ${LEASED}`].sort());
    expect(reply.log.filter((line) => line.subject.startsWith("AAAA"))).toEqual([]);
  });

  test("with a public IPv4 of its own the operator is still asked which", async () => {
    const env = pcAtHome();
    env.have([[STABLE, "lasting"], [LEASED, "lasting"]], { ipv4: OLD });
    await env.act("save-connection", { token: TOKEN });
    await env.act("assign", { domains: ["example.com"], profileId: "web" });
    expect(problems(await env.pass())[0]).toContain("IPv6 address could not be detected");
    expect(env.writes()).toBe(0);
  });
});

test("only the old address's own term moves in an SPF, and only while the new one is missing", () => {
  const moves = [{ from: OLD, to: NEW }];
  expect(movedSpf(`v=spf1 ip4:${OLD}0 ip4:${OLD} mx ~all`, `v=spf1 ip4:${NEW} ~all`, moves)).toBe(`v=spf1 ip4:${OLD}0 ip4:${NEW} mx ~all`);
  expect(movedSpf(`v=spf1 ip4:${OLD} ip4:${NEW} ~all`, `v=spf1 ip4:${NEW} ~all`, moves)).toBe(`v=spf1 ip4:${OLD} ip4:${NEW} ~all`);
  expect(movedSpf(`v=spf1 ip4:${OLD} ~all`, "v=spf1 mx ~all", moves)).toBe(`v=spf1 ip4:${OLD} ~all`);
  // Another spelling of the same address counts; a wider range is not this server's alone.
  expect(movedSpf(`v=spf1 ip4:${OLD}/32 ~all`, `v=spf1 ip4:${NEW} ~all`, moves)).toBe(`v=spf1 ip4:${NEW} ~all`);
  expect(movedSpf(`v=spf1 ip4:${OLD}/24 ~all`, `v=spf1 ip4:${NEW} ~all`, moves)).toBe(`v=spf1 ip4:${OLD}/24 ~all`);
  expect(movedSpf("v=spf1 ip6:2001:4860:0:1:0:0:0:aaaa ~all", `v=spf1 ip6:${LEASED} ~all`, [{ from: STABLE, to: LEASED }])).toBe(`v=spf1 ip6:${LEASED} ~all`);
});

test("the page says where the address comes from, and what to do without one", async () => {
  const env = home();
  await env.running();
  const state = await env.act("list");
  const line = (server: Partial<DnsReply["server"]>) => /<span class="mono">\{ipv4\}<\/span>(.*?)<br>/.exec(dashboardContent({ ...state, server: { ...state.server, ...server } }))![1]!.replace(/<[^>]+>/g, "").trim();
  const found: Look = { ipv4: OLD, confirmedAt: new Date().toISOString() };
  const detected = { ipv4: null, ipv6: "" };
  expect(line({})).toBe(`${OLD} detected`);
  // CloudPanel's own, which the first look agreed with.
  expect(line({ look: { ...NO_LOOK, next: { ipv4: OLD, at: at(START) } } })).toBe(`${OLD} detected`);
  expect(line({ ddns: HOST, look: found, detected })).toBe(`${OLD} ${HOST}`);
  expect(line({ look: { ...found, failed: "Cloudflare could not be asked" } })).toBe(`${OLD} detected`);
  expect(line({ look: { ipv4: OLD, confirmedAt: "2026-10-15T06:30:00.000Z", failed: "Cloudflare could not be asked" } })).toBe(`${OLD} detected · last found 2026-10-15: Cloudflare could not be asked`);
  expect(line({ look: { ...found, next: { ipv4: NEW, at: at(START) } } })).toBe(`${OLD} detected · ${NEW} found once, used when the next check finds it too`);
  expect(line({ look: { ...NO_LOOK, failed: "its traffic leaves through wg0, as with a VPN", misled: true }, detected }))
    .toBe("not found: its traffic leaves through wg0, as with a VPN. Enter it, or a DDNS hostname, under Edit");
  expect(line({ look: { ...NO_LOOK, next: { ipv4: OLD, at: at(START) }, failed: "its traffic leaves through wg0, as with a VPN", misled: true }, detected }))
    .toStartWith("not found: its traffic leaves through wg0");
  expect(line({ look: { ...found, next: { ipv4: NEW, at: at(START) }, failed: "its traffic leaves through wg0, as with a VPN", misled: true } }))
    .toMatch(/^203\.0\.113\.10 detected · last found \S+: its traffic leaves through wg0/);
  expect(line({ look: undefined, detected })).toBe("not found. Enter it, or a DDNS hostname, under Edit");
});
