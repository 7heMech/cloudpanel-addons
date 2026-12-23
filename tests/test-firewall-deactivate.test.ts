// Disabling Firewall: 8443 at Hetzner or netcup opens again even when the gate's Nginx lines cannot be taken off.
import { expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFileLockHeldSync, withFileLockSync } from "../lib/file-lock";

const ran: string[][] = [];
const order: string[] = [];
let gateOn = false;
let passRuns = true;
let onRun = () => {};
const command = await import("../lib/command");
const paths = await import("../lib/paths");
mock.module("../lib/command", () => ({
  ...command,
  tryRun: (bin: string, args: string[]) => {
    if (args[0] === "is-active") return { ok: passRuns, out: "" };
    order.push([bin, ...args].join(" ")); onRun();
    return { ok: true, out: "" };
  },
  runCommand: (bin: string, args: string[], ...rest: unknown[]) => {
    if (bin !== paths.CLI_BIN) return (command.runCommand as (...all: unknown[]) => unknown)(bin, args, ...rest);
    ran.push(args);
    order.push(args.join(" "));
    return { ok: true, stdout: '{"ok":true}', stderr: "" };
  },
}));
const gate = await import("../addons/firewall/panel-gate");
mock.module("../addons/firewall/panel-gate", () => ({
  ...gate,
  withdrawPanelGate: () => { order.push("Panel access opened"); throw new Error("refused: the vhost is a symlink"); },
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
  // A pass repair queued is stopped first, so it cannot close at a provider what is opened here.
  expect(order).toEqual(["systemctl stop clp-addon-firewall-provider-sync", "Panel access opened", "action firewall panel-gate-cleanup"]);
});

test("a gate still on leaves 8443 at the provider as the gate has it", () => {
  ran.length = 0;
  gateOn = true;
  FIREWALL_ADDON.deactivate!();
  expect(ran).toEqual([]);
});

test("the pass is stopped only while it changes nothing at Hetzner or netcup", () => {
  const dir = mkdtempSync(join(tmpdir(), "firewall-stop-"));
  const at = (name: string) => ({ tokenFile: join(dir, `${name}.json`), lockFile: join(dir, `${name}.lock`) });
  const [hetzner, netcup] = [at("hetzner"), at("netcup")];
  const held: boolean[][] = [];
  onRun = () => held.push([hetzner, netcup].map(({ lockFile }) => isFileLockHeldSync(lockFile)));
  try {
    access.stopProviderSync({ hetzner: { paths: hetzner }, netcup: { paths: netcup } });
    for (const { tokenFile } of [hetzner, netcup]) writeFileSync(tokenFile, "{}");
    access.stopProviderSync({ hetzner: { paths: hetzner }, netcup: { paths: netcup } });
    expect(held).toEqual([[false, false], [true, true]]);

    // With none running there is nothing to wait for, whoever has the locks.
    passRuns = false;
    withFileLockSync(hetzner.lockFile, 0, "held", () => access.stopProviderSync({ hetzner: { paths: hetzner }, netcup: { paths: netcup } }));
    expect(held).toHaveLength(2);
  } finally {
    onRun = () => {};
    passRuns = true;
    rmSync(dir, { recursive: true, force: true });
  }
});
