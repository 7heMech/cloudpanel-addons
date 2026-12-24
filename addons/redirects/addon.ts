import { defineAddon } from "../../lib/addon-definition";
import { tryRun } from "../../lib/command";
import { queueAddonPass } from "../../lib/job-store";
import { executeRedirectsAction, runRedirectsAction, type RedirectsActionOptions, type SyncSitesResult } from "./action";
import { handle } from "./app/index";
import { CREATE_SITE_TARGETS } from "./inject/create-site";
import { REDIRECTS_ACTIONS } from "./setup";

export const REDIRECTS_ADDON = defineAddon({
  name: "redirects",
  title: "Redirects",
  description: "Forward domains at Cloudflare's edge with Single Redirect rules, or with local stand-in sites.",
  docs: "docs/redirects.md",
  disabling: ["Redirects keep working: their Cloudflare rules, DNS records and stand-in sites stay. To remove them, delete the redirects in Redirects first."],
  added: "2.2.0",
  changed: [
    {
      in: "2.2.0",
      note: "Redirect domains and local stand-in sites moved out of DNS into this standalone Redirects addon. A CloudPanel site created at a redirect's domain now replaces the redirect: Redirects removes its Cloudflare rule and stand-in site, at once when Automatic and after review in Ask first; a redirect that already shared its domain with a site before the upgrade waits for your review. Deleting a redirect always removes its Cloudflare rule, after a review; deleting or replacing waits while that rule cannot be read.",
    },
  ],
  targets: CREATE_SITE_TARGETS,
  actionNeeded: REDIRECTS_ACTIONS,
  handler: handle,
  action: runRedirectsAction,
  newSites: {
    label: "Redirects",
    run: async (options) => {
      const { replaced, waiting, blocked } = await executeRedirectsAction(["sync-sites"], (options ?? {}) as RedirectsActionOptions) as SyncSitesResult;
      return [
        replaced.length ? `removed ${replaced.join(", ")}, replaced by new sites` : "",
        waiting.length ? `${waiting.join(", ")} replaced by new sites once Redirects is Automatic` : "",
        blocked.length ? `${blocked.join(", ")} kept for now; see the problem in Redirects` : "",
      ].filter(Boolean).join("; ") || null;
    },
  },
  withdrawn: () => {
    tryRun("systemctl", ["stop", "clp-addon-redirects-reconcile"]);
  },
  repair: {
    label: "Redirects",
    run: () => {
      queueAddonPass({ addon: "redirects", verb: "reconcile", description: "Check and enforce redirect domains and stand-in sites", runtime: 1800 });
      return null;
    },
  },
});
