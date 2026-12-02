import { callGatewayAction, type ActionResult } from "../../../lib/gateway-client";
import type { WebVerb } from "../../../lib/gateway-protocol";
import { fetchPanelInfo } from "../../../lib/snapshot-reader";
import type { SiteContext } from "../../../lib/site-context";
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

function action<T>(
  verb: WebVerb<"maintenance">,
  domain: string,
  input?: string,
  extraArgs: string[] = [],
): Promise<ActionResult<T>> {
  return callGatewayAction("maintenance", verb, [`--domain=${domain}`, ...extraArgs], input, {
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
}

function globalAction<T>(verb: WebVerb<"maintenance">, input?: string): Promise<ActionResult<T>> {
  return callGatewayAction("maintenance", verb, [], input, {
    timeout: 30_000,
    // The sites reply carries the default page, whose 256 KiB can grow when escaped.
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function requireResult<T>(result: ActionResult<T>, fallback: string): Promise<T> {
  if (!result.ok || result.data === undefined) throw new Error(result.error ?? fallback);
  return result.data;
}

export const maintenanceService = {
  async fleet(): Promise<MaintenanceFleet> {
    return requireResult(await globalAction<MaintenanceFleet>("sites"), "the sites could not be read");
  },

  /**
   * One site's maintenance status, with what the shell needs to keep drawing
   * the panel's own site information and tab strip around it.
   */
  async site(domain: string, previewUser?: string): Promise<MaintenanceSitePage> {
    // Root answers first, so a site that is not the caller's is refused the
    // same way whether or not it exists.
    const extra = previewUser ? [`--preview-user=${previewUser}`] : [];
    const status = await requireResult(await action<MaintenanceStatus>("status", domain, undefined, extra), "maintenance status unavailable");
    const panel = await fetchPanelInfo();
    const site = panel.sites.find((candidate) => candidate.domain.toLowerCase() === domain);
    if (!site) throw new Error(`CloudPanel site not found: ${domain}`);
    return {
      site: { ...status, type: site.type, user: site.user },
      context: {
        domain: site.domain,
        user: site.user,
        type: site.type,
        varnishCache: site.varnishCache,
        ...(panel.publicIp ? { publicIp: panel.publicIp } : {}),
      },
    };
  },

  setEnabled(domain: string, enabled: boolean): Promise<ActionResult<MaintenanceStatus>> {
    return action(enabled ? "enable" : "disable", domain);
  },

  async globalStatus(): Promise<GlobalMaintenanceStatus> {
    const res = await globalAction<GlobalMaintenanceStatus>("global-status");
    const data = await requireResult(res, "global maintenance status unavailable");
    return data;
  },

  setGlobalBypasses(ips: string[]): Promise<ActionResult<GlobalMaintenanceStatus>> {
    return globalAction("global-set-bypass", JSON.stringify({ ips }));
  },

  async setGlobalEnabled(enabled: boolean): Promise<ActionResult<{ global: boolean }>> {
    return globalAction<{ global: boolean }>(enabled ? "global-enable" : "global-disable");
  },

  async setManyEnabled(domains: string[], enabled: boolean): Promise<BulkToggleResult> {
    const res = await globalAction<BulkToggleResult>(enabled ? "enable-many" : "disable-many", JSON.stringify({ domains }));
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
    return globalAction("set-default-template", html);
  },

  resetDefaultTemplate(): Promise<ActionResult<MaintenancePageView>> {
    return globalAction("reset-default-template");
  },

  setBypasses(domain: string, ips: string[]): Promise<ActionResult<MaintenanceStatus>> {
    return action("set-bypass", domain, JSON.stringify({ ips }));
  },
};
