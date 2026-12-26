/**
 * CloudPanel writes several site settings into nginx vhosts unchecked, and
 * nginx runs as root. `vhost-guard.php` refuses such input before CloudPanel
 * sees it, prepended to CloudPanel's `[clp]` pool (see `pool-guard.ts`).
 */
import { DEFAULT_PANEL_PHP_PATHS, panelPageParams } from "./panel-php";
import {
  FPM_DIR, OUTDATED_GUARD, POOL_GUARD_PATH_DEFAULTS, poolGuard, type PoolGuardContext, type PoolGuardOptions, type PoolGuardPaths, type PoolGuardStatus,
} from "./pool-guard";
import GUARD_SCRIPT from "./vhost-guard.php" with { type: "text" };
import {
  installVarnishBackends, removeVarnishBackends, varnishBackendsPresent, varnishBackendSummary, type VarnishBackendOptions,
} from "./varnish-backend";
import { storedVhostValues, type StoredVhostValue, type VhostValuesOptions } from "./vhost-values";
import { POOL_GUARD_GATEWAY_TIMEOUT_MS } from "./limits";
import { tweak } from "./tweak";
import { badge, mismatchLine, statusLine, switchRow } from "./app/rows";
import { esc } from "../../lib/app-http";
import { commandHtml, taskNotice } from "../../lib/notices";
import { errorMessage } from "../../lib/errors";

const DEFAULT_VHOST_GUARD_PATHS: PoolGuardPaths = {
  ...POOL_GUARD_PATH_DEFAULTS,
  script: `${FPM_DIR}/clp-addons-vhost-guard.php`,
  pool: `${FPM_DIR}/pool.d/zz-clp-addons-vhost-guard.conf`,
  socket: DEFAULT_PANEL_PHP_PATHS.panelSocket,
};

export type VhostGuardOptions = PoolGuardOptions;

function vhostGuardPool(script: string): string {
  return [
    "; Managed by clp-addons System Tweaks: checks panel input before CloudPanel writes it into a vhost.",
    "[clp]",
    `php_admin_value[auto_prepend_file] = ${script}`,
    "",
  ].join("\n");
}

const guard = poolGuard({
  name: "the vhost guard",
  defaults: DEFAULT_VHOST_GUARD_PATHS,
  script: GUARD_SCRIPT,
  pool: (paths) => vhostGuardPool(paths.script),
  async answering(ctx) {
    const login = await ctx.request(ctx.paths.socket, panelPageParams(ctx.paths.panelRoot, "/index.php", "/login"));
    return login.status === 200 ? null : `the login page answered ${login.status}`;
  },
  // A Vhost editor parameter without a session is refused by the guard, and is
  // only the login page to CloudPanel.
  async refusing(ctx: PoolGuardContext) {
    const params = panelPageParams(ctx.paths.panelRoot, "/index.php", "/login?vhost-template=");
    return (await ctx.request(ctx.paths.socket, { ...params, QUERY_STRING: "vhost-template=" })).status === 403;
  },
});

export const VHOST_GUARD_SCRIPT = guard.script;
export const vhostGuardStatus = guard.status;
export const installVhostGuard = guard.install;
export const queueVhostGuard = guard.queue;
export const removeVhostGuard = guard.remove;

interface VhostGuardState extends PoolGuardStatus {
  enabled: boolean;
  stored: StoredVhostValue[] | { error: string };
  homeLogs: string[];
  ownLogrotate: string[];
}

interface Options {
  vhostGuard?: VhostGuardOptions;
  varnishBackend?: VarnishBackendOptions;
  vhostValues?: VhostValuesOptions;
}

function storedOrError(options?: VhostValuesOptions): StoredVhostValue[] | { error: string } {
  try { return storedVhostValues(options); }
  catch (error) { return { error: errorMessage(error) }; }
}

function vhostGuardLine(state: VhostGuardState): string {
  if (state.enabled && state.outdated) return OUTDATED_GUARD;
  // Repair alone does not change these; the line below says what to do.
  if (state.enabled && !state.active && (state.homeLogs.length || "error" in state.stored)) return `${badge("Not applied", "warn")} <span>This is not fully in place; see below.</span>`;
  // Switching it on again to remove it needs the same database.
  if (!state.enabled && state.leftover && "error" in state.stored) return `${badge("Not removed", "warn")} <span>Part of this is still on the server; see below.</span>`;
  return mismatchLine(state.enabled, state.active, state.leftover);
}

const SHOWN = 10;

/** The first few, then how many more. */
function shownItems(items: string[]): string[] {
  return [...items.slice(0, SHOWN).map(esc), ...(items.length > SHOWN ? [`and ${items.length - SHOWN} more`] : [])];
}

const sitesKeep = (count: number) => count === 1 ? "1 site still keeps" : `${count} sites still keep`;

/** Site settings saved before the guard, or by a site's own user, that it would refuse now. */
function storedValuesWarning(stored: VhostGuardState["stored"]): string {
  if ("error" in stored) return statusLine({ text: "Could not check the site settings already saved.", why: stored.error });
  if (!stored.length) return "";
  return taskNotice({
    title: "Some saved site settings would be refused now",
    items: shownItems(stored.map((value) => `${value.domain}: ${value.field}`)),
    text: "They may hold nginx directives. Check each one and the site's vhost.",
  });
}

/** Sites whose vhost the sync leaves alone, so nginx still opens their logs in the user's home. */
function homeLogsWarning(domains: string[]): string {
  if (!domains.length) return "";
  const files = domains.map((domain) => `/etc/nginx/sites-enabled/${domain}.conf`).join(" ");
  // Pasted into a root shell, so only names that need no quoting go in.
  const plain = domains.every((domain) => /^[a-z0-9][a-z0-9.-]*$/i.test(domain));
  return taskNotice({
    title: `${sitesKeep(domains.length)} nginx logs in the site user's home`,
    items: shownItems(domains),
    text: `clp-addons rewrites a vhost only when root alone can write it. Read ${domains.length === 1 ? "its file" : "their files"} in /etc/nginx/sites-enabled first, then ${
      plain ? "run this as root:" : `make each one owned by root with mode 644 and run ${commandHtml("clp-addons repair")} as root.`}`,
    ...(plain ? { command: `chown root:root ${files}\nchmod 644 ${files}\nclp-addons repair` } : {}),
  });
}

/** Sites whose logrotate file was edited by hand, so the sync left it as it is. */
function ownLogrotateWarning(domains: string[]): string {
  if (!domains.length) return "";
  return taskNotice({
    title: `${sitesKeep(domains.length)} a logrotate file edited by hand`,
    items: shownItems(domains),
    text: "clp-addons left it in /etc/logrotate.d as it is. For logs inside the site home, set <code>su</code> in it to the site's user.",
  });
}

/** Refuse panel input CloudPanel would write into a vhost unchecked, and render Varnish backends from a checked include. */
export const VHOST_GUARD_TWEAK = tweak<{ blockVhostInjection: boolean }, Options, { vhostGuard: VhostGuardState }>()({
  defaults: { blockVhostInjection: true },
  state: async ({ options, settings }) => {
    const guardStatus = await vhostGuardStatus(options.vhostGuard);
    const varnish = varnishBackendSummary(options.varnishBackend, settings.blockVhostInjection);
    const active = guardStatus.active && varnish.active;
    return {
      vhostGuard: {
        enabled: settings.blockVhostInjection,
        active,
        ...(guardStatus.outdated && varnish.active && { outdated: true as const }),
        ...(!active && (guardStatus.active || guardStatus.leftover || varnishBackendsPresent(options.varnishBackend)) && { leftover: true as const }),
        stored: storedOrError(options.vhostValues),
        homeLogs: varnish.homeLogs,
        ownLogrotate: varnish.ownLogrotate,
      },
    };
  },
  switch: {
    verb: "set-vhost-guard",
    key: "blockVhostInjection",
    timeout: POOL_GUARD_GATEWAY_TIMEOUT_MS,
    async set({ options, save }, on) {
      if (on) {
        await installVhostGuard(options.vhostGuard);
        // On once the guard is, so repair finishes the includes if they fail here.
        save({ blockVhostInjection: true });
        installVarnishBackends(options.varnishBackend);
      } else {
        removeVhostGuard(options.vhostGuard);
        try {
          removeVarnishBackends(options.varnishBackend);
        } catch (error) {
          // Still on, so the guard comes back now rather than at the next repair.
          await installVhostGuard(options.vhostGuard).catch(() => queueVhostGuard(options.vhostGuard));
          throw error;
        }
        save({ blockVhostInjection: false });
      }
    },
  },
  repair: {
    guard: {
      label: "vhost guard",
      locked: true,
      // A short wait for Panel PHP's lock, so this does not hold the page's switches behind one.
      run: async ({ options, settings }) =>
        settings.blockVhostInjection && await installVhostGuard({ lockWaitSeconds: 5, ...options.vhostGuard }) && "vhost guard put back",
    },
    // Also the new-site watcher's: every site's Varnish backend comes from its checked include.
    varnish: {
      label: "Varnish backends",
      locked: true,
      run: ({ options, settings }) => settings.blockVhostInjection && installVarnishBackends(options.varnishBackend)
        ? "Varnish backends and site nginx logs moved to root-owned paths" : null,
    },
    stored: {
      label: "stored site settings",
      locked: false,
      run: ({ options }) => {
        const stored = storedVhostValues(options.vhostValues);
        return stored.length ? `stored site settings the vhost guard would refuse: ${stored.map((value) => `${value.domain} ${value.field}`).join(", ")}` : null;
      },
    },
  },
  withdraw: {
    run: ({ options }) => {
      removeVhostGuard(options.vhostGuard);
      removeVarnishBackends(options.varnishBackend);
    },
  },
  restore: { run: ({ options, settings }) => { if (settings.blockVhostInjection) queueVhostGuard(options.vhostGuard); } },
  row: ({ vhostGuard }, locked) => switchRow("set-vhost-guard", {
    key: "blockVhostInjection",
    title: "Block Nginx config injection",
    description: "Refuses site settings that would change Nginx or reach another site. Only administrators can change a site's Vhost and PageSpeed settings.",
    checked: vhostGuard.enabled,
    extra: `${statusLine(vhostGuardLine(vhostGuard))}${storedValuesWarning(vhostGuard.stored)}${homeLogsWarning(vhostGuard.homeLogs)}${ownLogrotateWarning(vhostGuard.ownLogrotate)}`,
  }, locked),
});
