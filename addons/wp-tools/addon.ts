import { errorMessage } from "../../lib/errors";
import { handle } from "./app/index";
import {
  pruneWpJobs, reconcileWpNewSites, runWpToolsAction, wpPoliciesActive,
  type WpNewSiteEvent, type WpNewSitesResult, type WpToolsActionOptions,
} from "./action";
import { queueAddonPass } from "../../lib/job-store";
import { WP_TOOLS_TARGETS } from "./inject/targets";
import { WP_TOOLS_SETUP } from "./setup";
import { withdrawWpTools } from "./withdraw";
import { defineAddon } from "../../lib/addon-definition";
import { log } from "../../lib/log";

const CHECKS: Record<string, string> = { "varnish-check": "CLP Varnish Cache", "mainwp-check": "MainWP Child" };

function newSitesLine(result: WpNewSitesResult): string | null {
  for (const failure of result.failed) log.warn(`WordPress Tools: ${failure}`);
  const queued = Object.entries(result.queued).map(([task, domains]) => `${CHECKS[task]} check queued for ${(domains ?? []).join(", ")}`);
  if (queued.length) return queued.join("; ");
  const waiting = result.added.filter((domain) => result.waiting.includes(domain));
  return waiting.length ? `${waiting.join(", ")} waits for WordPress` : null;
}

const newSiteEvent = (event: WpNewSiteEvent) => async (options?: Record<string, unknown>) =>
  newSitesLine(await reconcileWpNewSites((options ?? {}) as WpToolsActionOptions, event));

export const WP_TOOLS_ADDON = defineAddon({
  name: "wp-tools",
  title: "WordPress Tools",
  description: "One-click WordPress sign-in, plugins on new sites, automatic CLP Varnish Cache and MainWP Child installs, and WP-Cron run from the server.",
  docs: "docs/wordpress-tools.md",
  disabling: [
    "WP-Cron jobs and DISABLE_WP_CRON stay, so scheduled tasks keep running. To remove them, turn Run WP-Cron from the server off first.",
    "MainWP connections stay. To remove them, use Turn off and clean up… first.",
    "Plugins it installed stay on their sites.",
  ],
  changed: [
    { in: "2.5.0", note: "Default plugins for new sites." },
    { in: "2.0.0", note: "The new name of WordPress Sign-In. It can also install CLP Varnish Cache and MainWP Child." },
  ],
  targets: WP_TOOLS_TARGETS,
  handler: handle,
  action: runWpToolsAction,
  withdraw: withdrawWpTools,
  setup: WP_TOOLS_SETUP,
  // The sign-in and site-kind from CloudPanel's site pages, held to the
  // caller's own sites, and plugins chosen on its New WordPress Site form by
  // an administrator or a site manager, with their own default. The session
  // route hands out the CSRF pair those callers cannot get from an addon page,
  // and reads nothing.
  selfScopedRoutes: [
    "GET /api/session", "POST /api/sign-in", "GET /api/site-kind",
    "GET /api/plugin-search", "POST /api/new-site", "GET /api/new-site-status",
    "GET /api/my-new-site-defaults", "POST /api/my-new-site-defaults",
  ],
  // A new site is checked when its row is committed, on each panel write while
  // CloudPanel installs its WordPress, and when its certificate is written.
  newSites: {
    label: "WordPress Tools",
    run: newSiteEvent("sites"),
    resumePending: async (options) => {
      const result = await reconcileWpNewSites((options ?? {}) as WpToolsActionOptions, "wake");
      return { waiting: result.waiting.length > 0, line: newSitesLine(result) };
    },
  },
  certificates: { label: "WordPress Tools", run: newSiteEvent("certificates") },
  repair: {
    label: "WordPress plugins",
    run: async (options) => {
      const actionOptions = (options ?? {}) as WpToolsActionOptions;
      pruneWpJobs(actionOptions);
      // Which sites exist now, so that the watcher's first wake does not take them all for new ones.
      try {
        await reconcileWpNewSites(actionOptions, "seed");
      } catch (error) {
        log.warn(`WordPress Tools new sites: ${errorMessage(error)}`);
      }
      if (!wpPoliciesActive(actionOptions)) return null;
      return queueAddonPass({ addon: "wp-tools", verb: "sync", description: "WordPress plugin policies", runtime: 180 })
        ? "plugin policy pass queued" : null;
    },
  },
});
