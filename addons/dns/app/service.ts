import { callGatewayAction, type ActionResult } from "../../../lib/gateway-client";
import type { WebVerb } from "../../../lib/gateway-protocol";
import { fetchPanelInfo } from "../../../lib/snapshot-reader";
import type { SiteContext } from "../../../lib/site-context";
import type { DnsReply, PanelHostHelper, ProvisionReply, SiteDnsDetail, SiteDnsStatus } from "../action";

/** Verbs that read Cloudflare and Mailcow wait for them; everything else is a file write. */
const SLOW = new Set<WebVerb<"dns">>(["check", "confirm", "save-connection", "remove-connection", "save-mailcow", "remove-mailcow", "save-server", "remove-records"]);

export interface DnsSitePage {
  detail: SiteDnsDetail;
  context: SiteContext;
}

export const dnsService = {
  state: (): Promise<ActionResult<DnsReply>> => callGatewayAction("dns", "list"),
  panelHostHelper: (): Promise<ActionResult<PanelHostHelper>> => callGatewayAction("dns", "panel-host-helper"),
  change: (verb: WebVerb<"dns">, body: unknown): Promise<ActionResult<DnsReply>> =>
    callGatewayAction("dns", verb, [], JSON.stringify(body), { timeout: SLOW.has(verb) ? 300_000 : 120_000 }),
  siteStatus: (domain: string, asUser?: string): Promise<ActionResult<SiteDnsStatus>> =>
    callGatewayAction("dns", "site-status", [`--domain=${domain}`, ...(asUser ? [`--as-user=${asUser}`] : [])]),
  provision: (domain: string, options: { asUser?: string; ssl?: boolean }): Promise<ActionResult<ProvisionReply>> =>
    callGatewayAction(
      "dns", "provision",
      [`--domain=${domain}`, ...(options.asUser ? [`--as-user=${options.asUser}`] : []), ...(options.ssl ? ["--ssl"] : [])],
      undefined, { timeout: 280_000 },
    ),
  siteDetail: (domain: string, options: { previewUser?: string } = {}): Promise<ActionResult<SiteDnsDetail>> =>
    callGatewayAction(
      "dns", "site-detail",
      [`--domain=${domain}`, ...(options.previewUser ? [`--preview-user=${options.previewUser}`] : [])],
      undefined, { timeout: 60_000 },
    ),
  async sitePage(domain: string, options: { previewUser?: string } = {}): Promise<DnsSitePage> {
    const [panel, res] = await Promise.all([
      fetchPanelInfo(),
      this.siteDetail(domain, options),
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
    callGatewayAction("dns", "site-sync", [`--domain=${domain}`], undefined, { timeout: 120_000 }),
  siteRetrySsl: (domain: string): Promise<ActionResult<{ detail: SiteDnsDetail; notice: string }>> =>
    callGatewayAction("dns", "site-retry-ssl", [`--domain=${domain}`], undefined, { timeout: 210_000 }),
  siteTxtAdd: (domain: string, body: { name: string; content: string }): Promise<ActionResult<{ detail: SiteDnsDetail; notice: string }>> =>
    callGatewayAction("dns", "site-txt-add", [`--domain=${domain}`], JSON.stringify(body), { timeout: 60_000 }),
  siteTxtDelete: (domain: string, id: string): Promise<ActionResult<{ detail: SiteDnsDetail; notice: string }>> =>
    callGatewayAction("dns", "site-txt-delete", [`--domain=${domain}`], JSON.stringify({ id }), { timeout: 60_000 }),
};
