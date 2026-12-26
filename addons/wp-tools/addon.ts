import { errorMessage } from "../../lib/errors";
import { handle } from "./app/index";
import {
  pruneWpJobs, reconcileWpNewSites, runWpToolsAction, wpPoliciesActive,
  type WpNewSiteEvent, type WpNewSitesResult, type WpToolsActionOptions,
} from "./action";
import { queueAddonPass } from "../../lib/job-store";
import { WP_TOOLS_TARGETS } from "./inject/targets";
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
    { in: "2.5.0", note: "MainWP automation checks a connected site in full every 6 hours instead of every 15 minutes, unless its Dashboard record changed or its MainWP Child was updated or deleted. A Child deactivated with WP-CLI can take that long to be put back; Check now does it at once." },
    { in: "2.5.0", note: "Plugins in the WordPress.org search and on the New WordPress Site form show their icon, which the browser loads from WordPress.org." },
    { in: "2.5.0", note: "The New WordPress Site form starts with default plugins: the server's, from WordPress.org or an uploaded zip, set on the New sites tab of WordPress Tools, or an account's own, saved from the form by an administrator or, while allowed, a site manager." },
    { in: "2.5.0", note: "Sites get one must-use plugin, Hosting Tools (hosting-tools.php), in place of clp-addons-login.php and clp-addons-mainwp.php. MainWP passes replace the old guard; an existing site's old sign-in stays until its next sign-in." },
    { in: "2.5.0", note: "The page's Remove for the sign-in helper is gone. Disabling WordPress Tools takes the helper out of every site." },
    { in: "2.5.0", note: "WordPress Tools now splits into Sites, New sites and Settings tabs." },
    { in: "2.0.0", note: "Renamed from WordPress Sign-In; installs CLP Varnish Cache and MainWP Child." },
  ],
  targets: WP_TOOLS_TARGETS,
  handler: handle,
  action: runWpToolsAction,
  withdraw: withdrawWpTools,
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
