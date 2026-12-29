import { MEMORY_GATEWAY_TIMEOUT_MS, MYSQL_RESTART_GATEWAY_TIMEOUT_MS, STORAGE_GATEWAY_TIMEOUT_MS } from "../limits";
import type { MemorySettings } from "../memory";
import { callGatewayAction, type ActionResult, type GatewayStream } from "../../../lib/gateway-client";
import { watchGatewayJob, type JobWatcher } from "../../../lib/job-stream";
import type { CountJobView } from "../storage";
import type { WebVerb } from "../../../lib/gateway-protocol";
import type { ResourceLimitsResult, ResourceLimitsState, PhpSiteState } from "../action";

function call<T>(verb: WebVerb<"resource-limits">, args: string[] = [], input?: string): Promise<ActionResult<T>> {
  // Assigning a fleet writes one file per site and reloads each PHP version
  // once, which is quick unless the box is loaded; the default 60s covers it,
  // and the shorter budget the read paths could use is not worth two timeouts.
  return callGatewayAction("resource-limits", verb, args, input);
}

export const resourceLimitsService = {
  setMemory(change: Partial<MemorySettings>): Promise<ActionResult<{ memory: MemorySettings }>> {
    return callGatewayAction("resource-limits", "set-memory", [], JSON.stringify(change), { timeout: MEMORY_GATEWAY_TIMEOUT_MS });
  },
  restartMysql(): Promise<ActionResult<{ restarted: true }>> {
    return callGatewayAction("resource-limits", "restart-mysql", [], undefined, { timeout: MYSQL_RESTART_GATEWAY_TIMEOUT_MS });
  },
  state(): Promise<ActionResult<ResourceLimitsState>> {
    return call<ResourceLimitsState>("list");
  },

  site(domain: string): Promise<ActionResult<PhpSiteState>> {
    return call<PhpSiteState>("site", [`--domain=${domain}`]);
  },

  saveCategory(body: unknown): Promise<ActionResult<ResourceLimitsResult>> {
    return call<ResourceLimitsResult>("save-category", [], JSON.stringify(body));
  },

  deleteCategory(id: unknown): Promise<ActionResult<ResourceLimitsResult>> {
    return call<ResourceLimitsResult>("delete-category", [], JSON.stringify({ id }));
  },

  assign({ domains, categoryId, over }: Record<string, unknown>): Promise<ActionResult<ResourceLimitsResult>> {
    return call<ResourceLimitsResult>("assign", [], JSON.stringify({ domains, categoryId, over }));
  },

  /** Off waits for a check that is running and then for MySQL, which may have rights to give back. */
  setStorage({ on, over }: Record<string, unknown>): Promise<ActionResult<ResourceLimitsState>> {
    return callGatewayAction("resource-limits", "set-storage", [], JSON.stringify({ on, over }), { timeout: STORAGE_GATEWAY_TIMEOUT_MS });
  },
  getJob(id: string): Promise<ActionResult<{ job: CountJobView; log: string }>> {
    return call("job", [`--job=${id}`]);
  },
  watchJob(id: string, handlers: Parameters<JobWatcher<CountJobView>>[1]): GatewayStream {
    return watchGatewayJob<CountJobView>("resource-limits", id, handlers);
  },

  setDefault(categoryId: unknown): Promise<ActionResult<ResourceLimitsResult>> {
    return call<ResourceLimitsResult>("set-default", [], JSON.stringify({ categoryId }));
  },
};
