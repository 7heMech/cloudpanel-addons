/**
 * Lazy dispatch tables for `cli/index.ts`.
 *
 * Loading only the command or addon action being invoked cuts startup latency
 * and RSS on one-shot CLI calls (`--version`, `help`, `lock`, `action <addon>`).
 * Every `import(...)` uses a static string literal so Bun bundles each module
 * without blocking `--trim`. `tests/test-addon-catalog.test.ts` verifies that
 * every loader, flag, and usage string matches `addons/catalog.ts`.
 */
import { existsSync } from "node:fs";
import type { AddonDefinition } from "../lib/addon-definition";
import { fatal, requireRoot } from "../lib/log";
import { addonConfigFile } from "../lib/paths";

/** Addon names in catalog order; verified against `ADDON_NAMES` in `addons/catalog.ts`. */
export const CLI_ADDON_NAMES = [
  "system-tweaks",
  "firewall",
  "redirects",
  "dns",
  "security-keys",
  "panel-tweaks",
  "resource-limits",
  "smtp",
  "wp-tools",
  "stager",
  "maintenance",
  "git",
  "instatic",
  "terminal",
] as const;

export type CliAddonName = (typeof CLI_ADDON_NAMES)[number];
type AddonAction = NonNullable<AddonDefinition["action"]>;
type AddonCommandRun = NonNullable<AddonDefinition["commands"]>[string]["run"];

export const CLI_ACTION_LOADERS: Record<CliAddonName, () => Promise<AddonAction>> = {
  "system-tweaks": () => import("../addons/system-tweaks/action").then((m) => m.runSystemTweaksAction),
  firewall: () => import("../addons/firewall/action").then((m) => m.runFirewallAction),
  redirects: () => import("../addons/redirects/action").then((m) => m.runRedirectsAction),
  dns: () => import("../addons/dns/action").then((m) => m.runDnsAction),
  "security-keys": () => import("../addons/security-keys/action").then((m) => m.runSecurityKeysAction),
  "panel-tweaks": () => import("../addons/panel-tweaks/action").then((m) => m.runPanelTweaksAction),
  "resource-limits": () => import("../addons/resource-limits/action").then((m) => m.runResourceLimitsAction),
  smtp: () => import("../addons/smtp/action").then((m) => m.runSmtpAction),
  "wp-tools": () => import("../addons/wp-tools/action").then((m) => m.runWpToolsAction),
  stager: () => import("../addons/stager/action").then((m) => m.runStagerAction),
  maintenance: () => import("../addons/maintenance/action").then((m) => m.runMaintenanceAction),
  git: () => import("../addons/git/action").then((m) => m.runGitAction),
  instatic: () => import("../addons/instatic/action").then((m) => m.runInstaticAction),
  terminal: () => import("../addons/terminal/action").then((m) => m.runTerminalAction),
};

export interface CliCommandSpec {
  addon: CliAddonName;
  usage?: string;
  root?: boolean;
  enabledOnly?: boolean;
  load: () => Promise<AddonCommandRun>;
}

/** Addon-owned top-level commands in catalog order; verified against `ADDONS`. */
export const CLI_COMMAND_SPECS: Record<string, CliCommandSpec> = {
  "sync-varnish": {
    addon: "system-tweaks",
    root: true,
    load: () => import("../addons/system-tweaks/varnish-backend").then((m) => m.runSyncVarnishCommand),
  },
  "sync-php-pools": {
    addon: "system-tweaks",
    root: true,
    load: () => import("../addons/system-tweaks/action").then((m) => m.runSyncPhpPoolsCommand),
  },
  "account-mail": {
    addon: "system-tweaks",
    root: true,
    enabledOnly: true,
    load: () => import("../addons/system-tweaks/action").then((m) => m.runAccountMailCommand),
  },
  firewall: {
    addon: "firewall",
    usage: "firewall panel-gate off",
    root: true,
    load: () => import("../addons/firewall/server-access").then((m) => m.runFirewallCommand),
  },
  "sync-memory": {
    addon: "resource-limits",
    root: true,
    load: () => import("../addons/resource-limits/memory-settings").then((m) => m.runSyncMemoryCommand),
  },
  "storage-check": {
    addon: "resource-limits",
    root: true,
    enabledOnly: true,
    load: () => import("../addons/resource-limits/action").then((m) => m.runStorageCheckCommand),
  },
  "storage-boot": {
    addon: "resource-limits",
    root: true,
    enabledOnly: true,
    load: () => import("../addons/resource-limits/action").then((m) => m.runStorageBootCommand),
  },
  "smtp-submit": {
    addon: "smtp",
    load: () => import("../addons/smtp/submit").then((m) => m.runSmtpSubmit),
  },
  maintenance: {
    addon: "maintenance",
    usage: "maintenance <domain> [on|off|status]",
    root: true,
    enabledOnly: true,
    load: () => import("../addons/maintenance/cli").then((m) => m.cmdMaintenance),
  },
  "instatic-mail": {
    addon: "instatic",
    root: true,
    enabledOnly: true,
    load: () => import("../addons/instatic/mail").then((m) => m.runInstaticMail),
  },
  "instatic-supervise": {
    addon: "instatic",
    root: true,
    load: () => import("../addons/instatic/docker").then((m) => m.runInstaticSupervisor),
  },
  "instatic-mail-setup": {
    addon: "instatic",
    load: () => import("../addons/instatic/mail-setup").then((m) => m.runInstaticMailSetup),
  },
  terminal: {
    addon: "terminal",
    usage: "terminal root [allow|deny <user>]",
    load: () => import("../addons/terminal/root-access").then((m) => m.runTerminalRootCommand),
  },
  "terminal-pty": {
    addon: "terminal",
    load: () => import("../addons/terminal/pty").then((m) => m.runTerminalPty),
  },
};

export const CLI_ADDON_USAGE: readonly string[] = Object.values(CLI_COMMAND_SPECS)
  .flatMap((spec) => spec.usage ? [spec.usage] : []);

export function enabledAddonNamesFast(): string[] {
  return CLI_ADDON_NAMES.filter((name) => existsSync(addonConfigFile(name)));
}

function requireAddonEnabled(name: string): void {
  if (!existsSync(addonConfigFile(name))) fatal(`the ${name} addon is not installed`);
}

export async function dispatchAddonAction(addon: string | undefined, rest: string[]): Promise<number> {
  if (!addon || !Object.hasOwn(CLI_ACTION_LOADERS, addon)) {
    fatal(`unknown action addon '${addon ?? ""}'`);
  }
  requireAddonEnabled(addon);
  const run = await CLI_ACTION_LOADERS[addon as CliAddonName]();
  return run(rest);
}

/** Dispatches an addon-owned top-level command, or returns null when `verb` is unknown. */
export async function dispatchAddonCommand(verb: string, argv: string[]): Promise<number | null> {
  if (!Object.hasOwn(CLI_COMMAND_SPECS, verb)) return null;
  const spec = CLI_COMMAND_SPECS[verb]!;
  if (spec.root) requireRoot(verb);
  if (spec.enabledOnly) requireAddonEnabled(spec.addon);
  const run = await spec.load();
  return (await run(argv)) ?? 0;
}
