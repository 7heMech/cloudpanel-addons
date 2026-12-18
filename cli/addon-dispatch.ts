/**
 * Static lazy dispatch tables for `cli/index.ts`.
 *
 * Every `import(...)` uses a literal path so Bun's `--trim` never sees a
 * dynamic import, and one-shot commands (`--version`, `help`, `lock`,
 * `action <addon>`, hooks) avoid evaluating `addons/catalog.ts`, `tldts`,
 * `@sigstore/*`, `manager/server.ts`, or unrelated addons on startup.
 *
 * `tests/test-addon-catalog.test.ts` checks these tables against `ADDONS`.
 */
import { existsSync } from "node:fs";
import { fatal, log, requireRoot } from "../lib/log";
import { addonConfigFile } from "../lib/paths";

/** Addon names in catalog order; tested against `ADDON_NAMES` in `addons/catalog.ts`. */
export const CLI_ADDON_NAMES: readonly string[] = [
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
];

/** Operator command usage lines in catalog order; tested against `ADDONS`. */
export const CLI_ADDON_USAGE: readonly string[] = [
  "firewall panel-gate off",
  "maintenance <domain> [on|off|status]",
  "terminal root [allow|deny <user>]",
];

/** Addons that handle `clp-addons action <addon>`; tested against `ADDONS`. */
export const CLI_ACTION_ADDONS = CLI_ADDON_NAMES;

/** Top-level commands owned by addons; tested against `ADDONS`. */
export const CLI_ADDON_COMMANDS: readonly string[] = [
  "firewall",
  "instatic-mail",
  "maintenance",
  "smtp-submit",
  "sync-memory",
  "sync-php-pools",
  "sync-varnish",
  "terminal",
  "terminal-pty",
];

export function enabledAddonNamesFast(): string[] {
  return CLI_ADDON_NAMES.filter((name) => existsSync(addonConfigFile(name)));
}

function requireAddonEnabled(name: string): void {
  if (!existsSync(addonConfigFile(name))) fatal(`the ${name} addon is not installed`);
}

export async function dispatchAddonAction(addon: string | undefined, rest: string[]): Promise<number> {
  switch (addon) {
    case "dns":
      requireAddonEnabled(addon);
      return (await import("../addons/dns/action")).runDnsAction(rest);
    case "firewall":
      requireAddonEnabled(addon);
      return (await import("../addons/firewall/action")).runFirewallAction(rest);
    case "git":
      requireAddonEnabled(addon);
      return (await import("../addons/git/action")).runGitAction(rest);
    case "instatic":
      requireAddonEnabled(addon);
      return (await import("../addons/instatic/action")).runInstaticAction(rest);
    case "maintenance":
      requireAddonEnabled(addon);
      return (await import("../addons/maintenance/action")).runMaintenanceAction(rest);
    case "panel-tweaks":
      requireAddonEnabled(addon);
      return (await import("../addons/panel-tweaks/action")).runPanelTweaksAction(rest);
    case "redirects":
      requireAddonEnabled(addon);
      return (await import("../addons/redirects/action")).runRedirectsAction(rest);
    case "resource-limits":
      requireAddonEnabled(addon);
      return (await import("../addons/resource-limits/action")).runResourceLimitsAction(rest);
    case "security-keys":
      requireAddonEnabled(addon);
      return (await import("../addons/security-keys/action")).runSecurityKeysAction(rest);
    case "smtp":
      requireAddonEnabled(addon);
      return (await import("../addons/smtp/action")).runSmtpAction(rest);
    case "stager":
      requireAddonEnabled(addon);
      return (await import("../addons/stager/action")).runStagerAction(rest);
    case "system-tweaks":
      requireAddonEnabled(addon);
      return (await import("../addons/system-tweaks/action")).runSystemTweaksAction(rest);
    case "terminal":
      requireAddonEnabled(addon);
      return (await import("../addons/terminal/action")).runTerminalAction(rest);
    case "wp-tools":
      requireAddonEnabled(addon);
      return (await import("../addons/wp-tools/action")).runWpToolsAction(rest);
    default:
      fatal(`unknown action addon '${addon ?? ""}'`);
  }
}

/** Dispatches an addon-owned top-level command, or returns null when `verb` is unknown. */
export async function dispatchAddonCommand(verb: string, argv: string[]): Promise<number | null> {
  switch (verb) {
    case "firewall": {
      requireRoot("firewall");
      if (argv.join(" ") !== "panel-gate off") fatal("usage: clp-addons firewall panel-gate off");
      const { panelGateOffLocally } = await import("../addons/firewall/panel-gate");
      log.plain(await panelGateOffLocally());
      return 0;
    }
    case "instatic-mail": {
      requireRoot("instatic-mail");
      requireAddonEnabled("instatic");
      const { runInstaticMail } = await import("../addons/instatic/mail");
      await runInstaticMail();
      return 0;
    }
    case "maintenance": {
      requireRoot("maintenance");
      requireAddonEnabled("maintenance");
      const { cmdMaintenance } = await import("../addons/maintenance/cli");
      return (await cmdMaintenance(argv)) ?? 0;
    }
    case "smtp-submit": {
      const { runSmtpSubmit } = await import("../addons/smtp/submit");
      return (await runSmtpSubmit(argv)) ?? 0;
    }
    case "sync-memory": {
      requireRoot("sync-memory");
      if (argv.length !== 1 || (argv[0] !== "mysql" && argv[0] !== "redis")) fatal("sync-memory takes mysql or redis");
      const { resourceLimitsMemory } = await import("../addons/resource-limits/memory-settings");
      resourceLimitsMemory(argv[0]);
      return 0;
    }
    case "sync-php-pools": {
      requireRoot("sync-php-pools");
      if (argv.length > 1 || (argv.length === 1 && argv[0] !== "--before-reload")) fatal("sync-php-pools takes only --before-reload");
      const { systemTweaksPhpPools } = await import("../addons/system-tweaks/action");
      systemTweaksPhpPools({}, argv[0] === "--before-reload");
      return 0;
    }
    case "sync-varnish": {
      requireRoot("sync-varnish");
      if (argv.length) fatal("sync-varnish takes no arguments");
      const { syncVarnishBackends } = await import("../addons/system-tweaks/varnish-backend");
      const refused = syncVarnishBackends();
      if (refused.length) log.warn(`Varnish server refused, so these sites skip Varnish: ${refused.join(", ")}`);
      return 0;
    }
    case "terminal": {
      const { runTerminalRootCommand } = await import("../addons/terminal/root-access");
      return (await runTerminalRootCommand(argv)) ?? 0;
    }
    case "terminal-pty": {
      const { runTerminalPty } = await import("../addons/terminal/pty");
      return (await runTerminalPty(argv)) ?? 0;
    }
    default:
      return null;
  }
}
