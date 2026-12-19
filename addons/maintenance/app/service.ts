import { createAddonAction, unwrapAction, type ActionResult } from "../../../lib/gateway-client";
import type { WebVerb } from "../../../lib/gateway-protocol";
import { fetchSiteContext, type SiteContext } from "../../../lib/site-context";
import type { GlobalMaintenanceStatus, MaintenancePageView, MaintenanceSiteStatus, MaintenanceStatus } from "../action";

export type { MaintenancePageView };

export type MaintenanceSiteView = MaintenanceSiteStatus;

export interface MaintenanceFleet {
  global: GlobalMaintenanceStatus;
  sites: MaintenanceSiteView[];
  defaultPage: MaintenancePageView;
}

interface MaintenanceSitePage {
  site: MaintenanceSiteView;
  context: SiteContext;
}

export interface MaintenanceTemplateView extends MaintenancePageView {
  domain: string;
}

interface BulkToggleResult {
  enabled: boolean;
  updated: string[];
  failed: { domain: string; error: string }[];
}

const siteCall = createAddonAction("maintenance", { defaultTimeout: 10_000, maxBuffer: 1024 * 1024 });
// The sites reply carries the default page, whose 256 KiB can grow when escaped.
const globalAction = createAddonAction("maintenance", { defaultTimeout: 30_000, maxBuffer: 4 * 1024 * 1024 });

function action<T>(
  verb: WebVerb<"maintenance">,
  domain: string,
  input?: string,
  extraArgs: string[] = [],
): Promise<ActionResult<T>> {
  return siteCall<T>(verb, [`--domain=${domain}`, ...extraArgs], input);
}

export const maintenanceService = {
  async fleet(): Promise<MaintenanceFleet> {
    return unwrapAction(await globalAction<MaintenanceFleet>("sites"), "the sites could not be read");
  },

  /**
   * One site's maintenance status, with what the shell needs to keep drawing
   * the panel's own site information and tab strip around it.
   */
  async site(domain: string, previewUser?: string): Promise<MaintenanceSitePage> {
    // Root answers first, so a site that is not the caller's is refused the
    // same way whether or not it exists.
    const extra = previewUser ? [`--preview-user=${previewUser}`] : [];
    const status = unwrapAction(await action<MaintenanceStatus>("status", domain, undefined, extra), "maintenance status unavailable");
    const context = await fetchSiteContext(domain);
    return { site: { ...status, type: context.type, user: context.user }, context };
  },

  setEnabled(domain: string, enabled: boolean): Promise<ActionResult<MaintenanceStatus>> {
    return action(enabled ? "enable" : "disable", domain);
  },

  async globalStatus(): Promise<GlobalMaintenanceStatus> {
    return unwrapAction(await globalAction<GlobalMaintenanceStatus>("global-status"), "global maintenance status unavailable");
  },

  setGlobalBypasses(ips: string[]): Promise<ActionResult<GlobalMaintenanceStatus>> {
    return globalAction("global-set-bypass", [], JSON.stringify({ ips }));
  },

  async setGlobalEnabled(enabled: boolean): Promise<ActionResult<{ global: boolean }>> {
    return globalAction<{ global: boolean }>(enabled ? "global-enable" : "global-disable");
  },

  async setManyEnabled(domains: string[], enabled: boolean): Promise<BulkToggleResult> {
    const res = await globalAction<BulkToggleResult>(enabled ? "enable-many" : "disable-many", [], JSON.stringify({ domains }));
    if (res.ok && res.data) return res.data;
    const error = res.error ?? "failed to toggle";
    return { enabled, updated: [], failed: domains.map((domain) => ({ domain, error })) };
  },

  template(domain: string, previewUser?: string): Promise<ActionResult<MaintenanceTemplateView>> {
    return action("get-template", domain, undefined, previewUser ? [`--preview-user=${previewUser}`] : []);
  },

  setTemplate(domain: string, html: string): Promise<ActionResult<MaintenanceTemplateView>> {
    return action("set-template", domain, html);
  },

  resetTemplate(domain: string): Promise<ActionResult<MaintenanceTemplateView>> {
    return action("reset-template", domain);
  },

  setDefaultTemplate(html: string): Promise<ActionResult<MaintenancePageView>> {
    return globalAction("set-default-template", [], html);
  },

  resetDefaultTemplate(): Promise<ActionResult<MaintenancePageView>> {
    return globalAction("reset-default-template");
  },

  setBypasses(domain: string, ips: string[]): Promise<ActionResult<MaintenanceStatus>> {
    return action("set-bypass", domain, JSON.stringify({ ips }));
  },
};
