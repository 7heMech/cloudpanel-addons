// Reading every Cloudflare zone costs three or four API calls each, so a repair reads them once.
import { beforeEach, expect, mock, test } from "bun:test";

const checks: (string | undefined)[] = [];
let limited = 0;
const replace = async (path: string, changes: Record<string, unknown>) => {
  const actual = await import(path);
  mock.module(path, () => ({ ...actual, ...changes }));
};
await replace("../addons/firewall/edge", {
  reconcileCloudflareEdge: async (_options: unknown, cause?: string) => { checks.push(cause); return null; },
});
await replace("../addons/firewall/action", {
  reconcileNewSites: async () => { limited++; return { discovered: 1, enabled: 1, failed: [] }; },
});
await replace("../addons/firewall/visitor-ip", { keepVisitorIp: () => null });
await replace("../addons/firewall/protocols", { syncFirewall: () => null });
await replace("../addons/firewall/panel-gate", { repairPanelGate: async () => null });
await replace("../addons/firewall/panel-tunnel", { keepPanelTunnel: () => null });
await replace("../addons/firewall/hetzner", { syncHetzner: async () => null });
await replace("../addons/firewall/netcup", { syncNetcup: async () => null });
const { FIREWALL_ADDON } = await import("../addons/firewall/addon");

beforeEach(() => { checks.length = 0; limited = 0; });

test("a repair looks for new sites and checks the Cloudflare zones once, as a scheduled check", async () => {
  expect(await FIREWALL_ADDON.repair!.run()).toBe("1 new site allow Cloudflare only");
  expect(limited).toBe(1);
  expect(checks).toEqual([undefined]);
});

test("a new site still has its zone checked right away", async () => {
  expect(await FIREWALL_ADDON.newSites!.run()).toBe("1 new site allow Cloudflare only");
  expect(limited).toBe(1);
  expect(checks).toEqual(["New zone"]);
});
