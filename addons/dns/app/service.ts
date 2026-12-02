import { callGatewayAction, type ActionResult } from "../../../lib/gateway-client";
import type { WebVerb } from "../../../lib/gateway-protocol";
import { fetchPanelInfo } from "../../../lib/snapshot-reader";
import type { SiteContext } from "../../../lib/site-context";
import type { DnsReply, PanelHostHelper, ProvisionReply, SiteDnsDetail, SiteDnsStatus } from "../action";

/** Verbs that read Cloudflare and Mailcow wait for them; everything else is a file write. */
const SLOW = new Set<WebVerb<"dns">>(["check", "confirm", "save-connection", "remove-connection", "save-mailcow", "remove-mailcow", "save-server", "remove-records"]);

/** How long a live site read is reused, so reopening a site's tabs does not read the provider each time. */
const DETAIL_TTL = 60_000;
const DETAIL_MAX = 200;
const detailCache = new Map<string, { at: number; result: ActionResult<SiteDnsDetail> }>();
let detailGeneration = 0;

export interface SiteDetailOptions {
  previewUser?: string;
  /** Answer from the last stored check, with no provider call. */
  cached?: boolean;
  /** Who is asking, so one viewer's answer is never another's. */
  viewer?: string;
}

function detailKey(domain: string, options: SiteDetailOptions): string {
  return JSON.stringify([domain, options.viewer ?? "", options.previewUser ?? "", options.cached === true]);
}

/** Forgets cached site reads for `domain`, or for every site after a fleet change. */
export function forgetSiteDetail(domain?: string): void {
  detailGeneration++;
  if (!domain) {
    detailCache.clear();
    return;
  }
  for (const key of [...detailCache.keys()]) {
    if ((JSON.parse(key) as unknown[])[0] === domain) detailCache.delete(key);
  }
}

async function siteDetail(domain: string, options: SiteDetailOptions = {}): Promise<ActionResult<SiteDnsDetail>> {
  // Only admins reuse reads: a non-admin's answer depends on site ownership,
  // which CloudPanel can change without telling us. Cached-flag reads already
  // skip provider calls at root, and previews must reflect policy edits at once.
  const useCache = options.viewer === "admin" && !options.cached && !options.previewUser;
  const key = detailKey(domain, options);
  const now = Date.now();
  const generation = detailGeneration;
  if (useCache) {
    const hit = detailCache.get(key);
    if (hit && now - hit.at < DETAIL_TTL) return hit.result;
  }
  const result = await callGatewayAction(
    "dns", "site-detail",
    [
      `--domain=${domain}`,
      ...(options.previewUser ? [`--preview-user=${options.previewUser}`] : []),
      ...(options.cached ? ["--cached"] : []),
    ],
    undefined, { timeout: 60_000 },
  );
  if (!result.ok || !useCache || generation !== detailGeneration) return result;
  for (const [cachedKey, entry] of detailCache) {
    if (now - entry.at >= DETAIL_TTL) detailCache.delete(cachedKey);
  }
  if (detailCache.size >= DETAIL_MAX) detailCache.delete(detailCache.keys().next().value!);
  detailCache.set(key, { at: now, result });
  return result;
}

/** Runs a site write and drops that site's cached reads, whatever the answer. */
async function siteWrite<T>(domain: string, write: Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  try {
    return await write;
  } finally {
    forgetSiteDetail(domain);
  }
}

export interface DnsSitePage {
  detail: SiteDnsDetail;
  context: SiteContext;
}

export const dnsService = {
  state: (): Promise<ActionResult<DnsReply>> => callGatewayAction("dns", "list"),
  panelHostHelper: (): Promise<ActionResult<PanelHostHelper>> => callGatewayAction("dns", "panel-host-helper"),
  async change(verb: WebVerb<"dns">, body: unknown): Promise<ActionResult<DnsReply>> {
    try {
      return await callGatewayAction("dns", verb, [], JSON.stringify(body), { timeout: SLOW.has(verb) ? 300_000 : 120_000 });
    } finally {
      forgetSiteDetail();
    }
  },
  siteStatus: (domain: string, asUser?: string): Promise<ActionResult<SiteDnsStatus>> =>
    callGatewayAction("dns", "site-status", [`--domain=${domain}`, ...(asUser ? [`--as-user=${asUser}`] : [])]),
  provision: (domain: string, options: { asUser?: string; ssl?: boolean }): Promise<ActionResult<ProvisionReply>> =>
    callGatewayAction(
      "dns", "provision",
      [`--domain=${domain}`, ...(options.asUser ? [`--as-user=${options.asUser}`] : []), ...(options.ssl ? ["--ssl"] : [])],
      undefined, { timeout: 280_000 },
    ),
  siteDetail,
  async sitePage(domain: string, options: SiteDetailOptions = {}): Promise<DnsSitePage> {
    const [panel, res] = await Promise.all([
      fetchPanelInfo(),
      siteDetail(domain, options),
    ]);
    if (!res.ok || !res.data) throw new Error(res.error ?? `DNS status for ${domain} could not be read`);
    const panelSite = panel.sites.find((candidate) => candidate.domain.toLowerCase() === domain.toLowerCase());
    if (!panelSite) throw new Error(`CloudPanel site not found: ${domain}`);
    return {
      detail: res.data,
      context: {
        domain: panelSite.domain,
        user: panelSite.user,
        type: panelSite.type,
        varnishCache: panelSite.varnishCache,
        ...(panel.publicIp ? { publicIp: panel.publicIp } : {}),
      },
    };
  },
  siteSync: (domain: string): Promise<ActionResult<{ detail: SiteDnsDetail; notice: string }>> =>
    siteWrite(domain, callGatewayAction("dns", "site-sync", [`--domain=${domain}`], undefined, { timeout: 120_000 })),
  siteRetrySsl: (domain: string): Promise<ActionResult<{ detail: SiteDnsDetail; notice: string }>> =>
    siteWrite(domain, callGatewayAction("dns", "site-retry-ssl", [`--domain=${domain}`], undefined, { timeout: 210_000 })),
  siteTxtAdd: (domain: string, body: { name: string; content: string }): Promise<ActionResult<{ detail: SiteDnsDetail; notice: string }>> =>
    siteWrite(domain, callGatewayAction("dns", "site-txt-add", [`--domain=${domain}`], JSON.stringify(body), { timeout: 60_000 })),
  siteTxtDelete: (domain: string, id: string): Promise<ActionResult<{ detail: SiteDnsDetail; notice: string }>> =>
    siteWrite(domain, callGatewayAction("dns", "site-txt-delete", [`--domain=${domain}`], JSON.stringify({ id }), { timeout: 60_000 })),
};
