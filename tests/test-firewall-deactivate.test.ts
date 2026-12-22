// Disabling Firewall: 8443 at Hetzner or netcup opens again even when the gate's Nginx lines cannot be taken off.
import { expect, mock, test } from "bun:test";

const ran: string[][] = [];
let gateOn = false;
const command = await import("../lib/command");
const paths = await import("../lib/paths");
mock.module("../lib/command", () => ({
  ...command,
  runCommand: (bin: string, args: string[], ...rest: unknown[]) => {
    if (bin !== paths.CLI_BIN) return (command.runCommand as (...all: unknown[]) => unknown)(bin, args, ...rest);
    ran.push(args);
    return { ok: true, stdout: '{"ok":true}', stderr: "" };
  },
}));
const gate = await import("../addons/firewall/panel-gate");
mock.module("../addons/firewall/panel-gate", () => ({
  ...gate,
  withdrawPanelGate: () => { throw new Error("refused: the vhost is a symlink"); },
}));
const gateState = await import("../addons/firewall/panel-gate-state");
mock.module("../addons/firewall/panel-gate-state", () => ({ ...gateState, panelGateOn: () => gateOn }));
const access = await import("../addons/firewall/server-access");
mock.module("../addons/firewall/server-access", () => ({ ...access, gateClosedAtProvider: () => true }));
const visitorIp = await import("../addons/firewall/visitor-ip");
mock.module("../addons/firewall/visitor-ip", () => ({ ...visitorIp, withdrawVisitorIp: () => {} }));
const protocols = await import("../addons/firewall/protocols");
mock.module("../addons/firewall/protocols", () => ({ ...protocols, syncFirewall: () => {} }));
const { FIREWALL_ADDON } = await import("../addons/firewall/addon");

test("disabling opens 8443 at the provider again even when the gate's Nginx lines cannot be taken off", () => {
  FIREWALL_ADDON.deactivate!();
  expect(ran).toEqual([["action", "firewall", "panel-gate-cleanup"]]);
});

test("a gate still on leaves 8443 at the provider as the gate has it", () => {
  ran.length = 0;
  gateOn = true;
  FIREWALL_ADDON.deactivate!();
  expect(ran).toEqual([]);
});
