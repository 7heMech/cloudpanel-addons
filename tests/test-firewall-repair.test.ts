// Repair holds the operation lock, so what waits on Cloudflare, Hetzner or netcup runs in the pass it queues.
import { beforeEach, expect, mock, test } from "bun:test";

const done: string[] = [];
const checks: (boolean | undefined)[] = [];
let inUse = true;
let listChanged = false;
let failing = "";
const step = (name: string, line: string | null = null) => {
  done.push(name);
  if (failing === name) throw new Error(`${name} timed out`);
  return line;
};
const replace = async (path: string, changes: Record<string, unknown>) => {
  const actual = await import(path);
  mock.module(path, () => ({ ...actual, ...changes }));
};
await replace("../lib/job-store", {
  queueAddonPass: ({ addon, verb }: { addon: string; verb: string }) => { done.push(`queue ${addon} ${verb}`); return true; },
});
await replace("../addons/firewall/edge", {
  reconcileCloudflareEdge: async (_options: unknown, newOnly?: boolean) => { checks.push(newOnly); return step("edge"); },
  cloudflareEdgeActive: () => inUse,
});
await replace("../addons/firewall/visitor-ip", { keepVisitorIp: () => step("visitor IPs") });
await replace("../addons/firewall/protocols", { syncFirewall: () => step("protocols") });
await replace("../addons/firewall/panel-gate", {
  repairPanelGate: () => step("Panel access"), syncPanelGate: async () => step("Panel access at Cloudflare"),
  keepPanelGateNginx: () => null, panelGateUsesCloudflare: () => false,
});
await replace("../addons/firewall/panel-tunnel", { keepPanelTunnel: async () => step("tunnel"), queueTunnelCheck: () => { done.push("queue tunnel check"); } });
const setupState = () => ({ cloud: false, token: false, seen: {}, seenAt: null });
await replace("../addons/firewall/hetzner", { syncHetzner: async () => step("Hetzner", "Hetzner changed"), hetznerSetupState: setupState, hetznerListChanged: () => listChanged });
let switched: object = {};
await replace("../addons/firewall/netcup", { setNetcupSites: async () => { step("netcup switch"); return switched; }, syncNetcup: async () => step("netcup"), netcupSetupState: setupState, netcupListChanged: () => false });
const { syncProviders } = await import("../addons/firewall/server-access");
const { runFirewallAction } = await import("../addons/firewall/action");
await replace("../addons/firewall/action", {
  reconcileNewSites: async () => { step("new sites"); return { discovered: 1, enabled: 1, failed: [] }; },
});
const { FIREWALL_ADDON } = await import("../addons/firewall/addon");

beforeEach(() => { done.length = 0; checks.length = 0; inUse = true; listChanged = false; failing = ""; });

test("a repair keeps this server's own rules, then queues the providers instead of waiting for them", async () => {
  expect(await FIREWALL_ADDON.repair!.run()).toBe("1 new site allow Cloudflare only");
  expect(done).toEqual(["new sites", "visitor IPs", "protocols", "Panel access", "tunnel", "queue firewall provider-sync"]);
});

test("a repair with no provider in use queues nothing", async () => {
  inUse = false;
  await FIREWALL_ADDON.repair!.run();
  expect(done).toEqual(["new sites", "visitor IPs", "protocols", "Panel access", "tunnel"]);
});

test("the list watcher queues the pass only when the list changed", async () => {
  const watch = async () => { for (const hook of FIREWALL_ADDON.anchors!) await hook.run(); };
  await watch();
  expect(done).toEqual(["visitor IPs"]);
  listChanged = true;
  await watch();
  expect(done).toEqual(["visitor IPs", "visitor IPs", "queue firewall provider-sync"]);
});

test("the pass checks the zones once, Panel access before the providers, each whatever the others do", async () => {
  expect(await syncProviders()).toEqual({ changed: "Hetzner changed" });
  expect(done).toEqual(["Panel access at Cloudflare", "edge", "Hetzner", "netcup"]);
  expect(checks).toEqual([undefined]);
  done.length = 0;
  failing = "edge";
  await expect(syncProviders()).rejects.toThrow("Cloudflare edge: edge timed out; Hetzner changed");
  expect(done).toEqual(["Panel access at Cloudflare", "edge", "Hetzner", "netcup"]);
});

test("a new site has a new zone checked right away, and no other", async () => {
  expect(await FIREWALL_ADDON.newSites!.run()).toBe("1 new site allow Cloudflare only");
  expect(checks).toEqual([true]);
});

test("a change at a provider, or one that failed part way, has the tunnel looked at; a review does not", async () => {
  const { getuid } = process;
  process.getuid = () => 0;
  try {
    const change = async (...argv: string[]) => {
      done.length = 0;
      await runFirewallAction(argv, { emitReply: false, input: "{}" });
      return done.filter((name) => name === "queue tunnel check").length;
    };
    switched = { review: {} };
    expect(await change("netcup-switch", "--enabled", "yes")).toBe(0);
    switched = { notice: "Only Cloudflare reaches the sites." };
    expect(await change("netcup-switch", "--enabled", "yes")).toBe(1);
    failing = "netcup switch";
    expect(await change("netcup-switch", "--enabled", "yes")).toBe(1);
    failing = "";
    expect(await change("provider-sync")).toBe(1);
  } finally { process.getuid = getuid; }
  done.length = 0;
  expect(await FIREWALL_ADDON.firewall!.run()).toBe("Hetzner changed");
  expect(done).toEqual(["protocols", "Hetzner", "netcup", "queue tunnel check"]);
});
