// Local UI review with fictional data. Never starts the manager, reads panel
// state or invokes an action. Supported mutations change fictional data only.
import { accessPage, accessPreviewPage, indexPage, notFoundPage, setupPage, updatePage } from "../manager/views";
import { accessContent, accessPreviewBanner, accessPreviewDenied, type AccessPreviewMeta } from "../manager/access-view";
import type { AccessAdminView, AddonProgress, ManagerJobView } from "../manager/action";
import { isDelegatableAddon, STAGER_SITE_TYPES } from "../lib/delegated-addons";
import { allOffAccessPolicy, defaultAccessPolicy, effectiveRoleGrants, parseAccessPolicy, type AccessPolicy } from "../lib/delegated-access";
import { siteFragment as dnsSiteFragment, siteLayout as dnsSiteLayout, siteView as dnsSiteView } from "../addons/dns/app/site-view";
import DNS_SITE_CSS from "../addons/dns/app/site.css" with { type: "text" };
import GIT_VIEWS_CSS from "../addons/git/app/views.css" with { type: "text" };
import MAINTENANCE_VIEWS_CSS from "../addons/maintenance/app/views.css" with { type: "text" };
import STAGER_VIEWS_CSS from "../addons/stager/app/views.css" with { type: "text" };
import type { SiteDnsDetail } from "../addons/dns/action";
import {
  dashboardView as firewallDashboardView, layout as firewallLayout, panelGateCard as firewallPanelGateCard, providerReply,
} from "../addons/firewall/app/views";
import type { CloudPendingView } from "../addons/firewall/cloud-firewall";
import type { HetznerView } from "../addons/firewall/hetzner";
import type { NetcupView } from "../addons/firewall/netcup";
import { accessReview, domainReview, openReview, type PanelFollowers, type PanelGateView, type PanelHere } from "../addons/firewall/panel-gate";
import type { GateState } from "../addons/firewall/panel-gate-state";
import { removeReview, setUpReview, type PanelTunnelView } from "../addons/firewall/panel-tunnel";
import { PANEL_LEVELS, strength, type PanelLevel, type PanelRoute } from "../addons/firewall/panel-access";
import type { EdgePageView } from "../addons/firewall/edge";
import { DEFAULT_EDGE_DEFAULTS } from "../lib/cloudflare/edge";
import {
  dashboardView, layout as instaticLayout, newInstanceView, jobView as instaticJobView,
} from "../addons/instatic/app/views";
import {
  jobsView, jobView, layout as stagerLayout, fragment as stagerFragment, newCloneView, promoteView, siteStagingView,
} from "../addons/stager/app/views";
import {
  fleetView as gitFleetView, fragment as gitFragment, layout as gitLayout, siteView as gitSiteView,
} from "../addons/git/app/views";
import type { GitSiteStatus } from "../addons/git/app/service";
import {
  fleetView as maintenanceFleetView, fragment as maintenanceFragment, layout as maintenanceLayout,
  siteView as maintenanceSiteView,
} from "../addons/maintenance/app/views";
import type { MaintenanceFleet, MaintenanceSiteView } from "../addons/maintenance/app/service";
import {
  dashboardView as resourceLimitsDashboardView, layout as resourceLimitsLayout,
} from "../addons/resource-limits/app/views";
import { dashboardView as smtpDashboardView, layout as smtpLayout } from "../addons/smtp/app/views";
import type { SmtpState } from "../addons/smtp/action";
import { dashboardView as dnsDashboardView, layout as dnsLayout } from "../addons/dns/app/views";
import type { DnsState, Review as DnsReview } from "../addons/dns/action";
import { accessView as dnsAccessView, readAccess as dnsReadAccess, type AccessView as DnsAccessView, type TokenAccess as DnsTokenAccess } from "../lib/cloudflare/access";
import { dmarcSection } from "../addons/dns/dmarc";
import type { SitePlan as DnsSitePlan } from "../addons/dns/engine";
import type { SiteFit as DnsSiteFit } from "../addons/dns/takeover";
import { mailcowSeededProfile as dnsMailcowProfile, presetsFor as dnsPresetsFor, seededPolicy as dnsSeededPolicy } from "../addons/dns/presets";
import { dashboardView as redirectsDashboardView, layout as redirectsLayout } from "../addons/redirects/app/views";
import type { Found as RedirectsFound, RedirectsState, Review as RedirectsReview } from "../addons/redirects/action";
import { appliedChangeCount, type RedirectPlan } from "../addons/redirects/engine";
import { createSiteRedirectSnippet } from "../addons/redirects/inject/create-site";
import { tokenScopePicks } from "../lib/cloudflare/store";
import { tokenTemplates as cloudflareTokenTemplates } from "../lib/cloudflare/tokens";
import {
  dashboardView as panelTweaksDashboardView, layout as panelTweaksLayout,
} from "../addons/panel-tweaks/app/views";
import { headerTarget, panelUpdateParts, siteLayoutTarget } from "../lib/panel-nav";
import PANEL_LAYOUT_STYLE from "../addons/panel-tweaks/inject/layout.css" with { type: "text" };
import { currentPageStyle, panelMobileSnippet, sitesBlock } from "../addons/panel-tweaks/inject/targets";
import { previewPage as panelTweaksPreviewPage } from "../addons/panel-tweaks/app/preview";
import { STAGER_TARGETS } from "../addons/stager/inject/targets";
import { MENU_ONLY_CLASS } from "../lib/row-actions";

/** The `site.type` values Stager's own Twig condition offers a Clone for. */
import {
  WP_TOOLS_TARGETS, newSiteDoneSnippet as wpToolsNewSiteDone, newSiteFormSnippet as wpToolsNewSiteForm, siteInfoSnippet as wpToolsSiteInfo,
} from "../addons/wp-tools/inject/targets";
import type { NewSitePlugin, NewSiteResult } from "../addons/wp-tools/new-site-plugins";
import type { DefaultPlugin } from "../addons/wp-tools/new-site-defaults";
import { isPasswordManager, type WpNewSiteAccess } from "../addons/wp-tools/new-site-access";
import { TWO_FACTOR_PLUGIN, totpSecret, twoFactorSetup, type TwoFactorPlan } from "../addons/wp-tools/two-factor";
import {
  dashboardBody as wpToolsDashboardBody, dashboardView as wpToolsDashboardView, layout as wpToolsLayout,
} from "../addons/wp-tools/app/views";
import type { MainwpSiteView, MainwpView } from "../addons/wp-tools/mainwp";
import { WORDPRESS_APPLICATIONS, type WpJobView, type WpSiteView } from "../addons/wp-tools/action";
import type { WpCronSiteRecord, WpCronState } from "../addons/wp-tools/wp-cron";
import { siteTabs, type SiteContext } from "../lib/site-context";
import { DEFAULT_MAINTENANCE_TEMPLATE } from "../addons/maintenance/action";
import {
  PRESET_CATEGORIES, STOCK_PROFILE, type ResourceLimitsState, type PoolSiteState,
} from "../addons/resource-limits/action";
import type { MeasureJobView, PanelTweaksState } from "../addons/panel-tweaks/action";
import { DEFAULT_BRANDING } from "../addons/panel-tweaks/branding";
import type { PanelPhpStatus } from "../addons/system-tweaks/panel-php";
import ACE_MODE_HTML_PATH from "../addons/maintenance/app/ace-mode-html.js" with { type: "file" };
import type { InstanceView, InstaticJobView } from "../addons/instatic/app/service";
import type { JobResult, JobView, SiteSummary } from "../addons/stager/app/service";
import type { AvailableTags } from "../addons/instatic/app/tags";
import { setupPanelHtml } from "../manager/setup-view";
import { firstRunHtml, returnBarHtml } from "../manager/first-run-view";
import { SETUP_GUIDE } from "../lib/app-ui";
import SETUP_GUIDE_LOADER from "../lib/assets/setup-guide-loader.client.js" with { type: "text" };
import { finishedGuides, guideItems, hasOpenStep, setupGuide } from "../manager/setup-guides";
import type { SetupCheck } from "../lib/addon-definition";
import { applyRequestOrigin, asksUsageSharing, CORE_SETUP, viewerBadge, type ActionItem, type SetupItem, type SetupView } from "../manager/setup";
import { ID_PLACEHOLDER } from "../lib/usage-share";
import { ADDONS, addonList } from "../addons/catalog";
import { accessInUse, requestUser } from "../lib/request-user";
import { esc, staticAssetResponse, withCsrfCookie, SECURITY_HEADERS } from "../lib/app-http";
import { handle as terminalHandle } from "../addons/terminal/app/index";
import { PAGE_CSP as WP_TOOLS_PAGE_CSP } from "../addons/wp-tools/app/index";
import { dashboardView as terminalDashboardView, layout as terminalLayout } from "../addons/terminal/app/views";
import { TERMINAL_TARGETS } from "../addons/terminal/inject/targets";
import {
  dashboardView as securityKeysDashboardView, layout as securityKeysLayout,
} from "../addons/security-keys/app/views";
import { SECURITY_KEYS_TARGETS } from "../addons/security-keys/inject/targets";
import type { UserKeysView } from "../addons/security-keys/action";
import {
  dashboardView as systemTweaksDashboardView, layout as systemTweaksLayout,
} from "../addons/system-tweaks/app/views";
import type { SystemTweaksState } from "../addons/system-tweaks/registry";
import { SYSTEM_TWEAKS_VERBS } from "../addons/system-tweaks/verbs";
import { STEP_UP_PROMPT, weakens } from "../lib/root-locks";
import { STEP_UP_TTL_MS } from "../manager/step-up";
import { SCHEDULE_ERROR, validUpdateSchedule, type UpdateSchedule } from "../addons/system-tweaks/updates";
import type { LockState } from "../lib/root-locks";
import type { StorageView } from "../addons/resource-limits/storage";
import { GB, levelOf, usedText } from "../addons/resource-limits/storage-rules";
import { MEMORY_PROFILES, memoryPlan, type MemoryProfile, type MemorySettings } from "../addons/resource-limits/memory";

const versions: AvailableTags = { tags: ["0.0.19", "0.0.18"], latest: "0.0.19", source: "releases" };
const instances: InstanceView[] = [
  { domain: "pages.example.com", port: 39000, tag: "0.0.19", state: "running" },
  { domain: "docs.example.com", port: 39001, tag: "0.0.18", state: "running" },
  { domain: "preview.example.com", port: 39002, tag: "0.0.18", state: "exited" },
].map((i) => ({ ...i, siteUser: i.domain.split(".")[0]!, createdAt: "2026-09-10T09:30:00Z", panelSite: true, mail: i.tag !== "0.0.18" }));
const sites: SiteSummary[] = [
  { domain: "www.example.com", siteType: "php", siteUser: "example", phpVersion: "8.2", application: "WordPress", databases: 1 },
  { domain: "static.example.com", siteType: "static", siteUser: "static", phpVersion: "", application: "Static HTML", databases: 0 },
  { domain: "pages.example.com", siteType: "reverse-proxy", siteUser: "pages", phpVersion: "", application: "Instatic", databases: 0 },
];
// Which native site tabs a site-scoped addon page draws depends on the site's
// type and Varnish setting, so the preview carries both. www has Varnish, which
// is the widest strip a site can have.
const siteVarnish: Record<string, boolean> = { "www.example.com": true };
const PREVIEW_PUBLIC_IP = "203.0.113.10";
const PREVIEW_SERVER_IPS = ["203.0.113.10", "2001:db8::10"];
const PREVIEW_EDGE_DEFAULTS = { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] };

const previewAt = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const previewJobId = (ms = Date.now()) =>
  `${new Date(ms).toISOString().replace(/[-:]/g, "").slice(0, 15)}Z-${Math.random().toString(16).slice(2, 8).padEnd(6, "0")}`;
const refererUrl = (req: Request, fallback: URL): URL => {
  const ref = req.headers.get("referer");
  if (!ref) return fallback;
  try { return new URL(ref); } catch { return fallback; }
};
const onDomReady = (html: string, script: string): string =>
  script ? html.replace("</body>", () => `<script>addEventListener("DOMContentLoaded",function(){${script.replaceAll("<", "\\u003c")}})</script></body>`) : html;
const htmlReply = (body: string, csrf = false): Response => {
  const headers: Record<string, string> = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
  return new Response(body, { headers: csrf ? withCsrfCookie(headers, "preview-token") : headers });
};
const themedPage = async (page: Response, url: URL): Promise<Response> =>
  new Response(previewTheme(await page.text(), url), { status: page.status, headers: page.headers });
const previewSiteContext = (
  domain: string, user: string, type: string, url: URL, isAdmin: boolean, addonSlugs: string[],
): SiteContext => ({
  domain, user, type, varnishCache: siteVarnish[domain] === true,
  ...(isAdmin ? {} : { addonSlugs }),
  ...(url.searchParams.has("no-ip") ? {} : { publicIp: PREVIEW_PUBLIC_IP }),
});
const cfPreviewZone = (name: string, status = "active", provider: "cloudflare" | "powerdns" = "cloudflare") => ({
  id: provider === "powerdns" ? `${name}.` : "0".repeat(32),
  name,
  status: provider === "powerdns" ? "active" : status,
  nameServers: provider === "powerdns" ? [] : ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
  account: provider === "powerdns" ? "localhost" : "Example Agency",
  connection: provider === "powerdns" ? "Primary NS" : "Agency",
  connectionId: provider === "powerdns" ? "pdns-1" : "cf-1",
  provider,
});

/** Connections and a mixed fleet. ?setup shows first visit, ?ask before Automatic, ?provider=powerdns|mixed switches DNS providers, ?mailcow=unlinked|removed previews Mailcow states, ?fresh a provider just connected (&sites=60 for a long list). */
/** Sites as DNS finds them on connecting a provider: some match a profile, some come near one, some are served elsewhere. */
function dnsPreviewFound(size: number): { domain: string; type: string; match?: [string, string | null]; dmarc?: string; fit?: DnsSiteFit }[] {
  const create = (type: string, name: string, detail: string) => ({ action: "create" as const, subject: `${type} ${name}`, detail });
  const near = (http: string, mail: string | null, title: string, changes: DnsSiteFit["changes"]): DnsSiteFit => ({ state: "near", read: true, http, mail, title, changes, note: "" });
  const none = (note: string, read = true): DnsSiteFit => ({ state: "none", read, http: null, mail: null, title: "", changes: [], note });
  const wildcard = (domain: string) => near("web", "google", "Web, but no wildcard record", [create("A", `*.${domain}`, "203.0.113.10 · proxied"), create("AAAA", `*.${domain}`, "2001:db8::10 · proxied")]);
  const dmarc = (domain: string) => near("web", "google", "Google Workspace, but no DMARC record", [create("TXT", `_dmarc.${domain}`, "v=DMARC1; p=none")]);
  const base: ReturnType<typeof dnsPreviewFound> = [
    { domain: "alder-bakery.example", type: "wordpress", match: ["web", "google"], dmarc: "p=none" },
    { domain: "shop.alder-bakery.example", type: "php", match: ["web", null], dmarc: "p=none, from alder-bakery.example" },
    { domain: "brightwater-yoga.example", type: "wordpress", fit: dmarc("brightwater-yoga.example") },
    { domain: "cedar-law.example", type: "wordpress", match: ["web", "google"], dmarc: "p=reject, the domain's own" },
    { domain: "dunmore-cycling.example", type: "static", match: ["web", null], dmarc: "None" },
    { domain: "elmtree-school.example", type: "wordpress", fit: near("web", "google", "Google Workspace, but different MX records", [
      { action: "update", subject: "MX elmtree-school.example", detail: "smtp.google.com · priority 1", before: "aspmx.l.google.com · priority 1" },
      ...["alt1", "alt2"].map((host) => ({ action: "delete" as const, subject: "MX elmtree-school.example", detail: `${host}.aspmx.l.google.com · priority 5` })),
    ]) },
    { domain: "fernhill-clinic.example", type: "php", fit: near("web", "google", "Web, but no IPv6 address", ["", "*."].map((at) => create("AAAA", `${at}fernhill-clinic.example`, "2001:db8::10 · proxied"))) },
    { domain: "glasshouse-studio.example", type: "wordpress", fit: wildcard("glasshouse-studio.example") },
    { domain: "harbour-choir.example", type: "wordpress", fit: none("Points to 198.51.100.24") },
    { domain: "kestrel-maps.example", type: "nodejs", fit: none("Not in Cloudflare", false) },
    { domain: "larkfield-farm.example", type: "wordpress", match: ["web", "google"], dmarc: "Hosted at larkfield-farm.dmarc-host.example" },
    { domain: "millpond-cafe.example", type: "static", fit: wildcard("millpond-cafe.example") },
  ];
  const names = "northgate-chess oakdale-vets pinecrest-tennis quarry-climbing rosewood-hotel saltmarsh-tours thornbury-books umber-ceramics valley-plumbing willow-nursery yarrow-herbs zephyr-sails".split(" ");
  for (let n = 0; base.length < size; n++) {
    const domain = `${names[n % names.length]}${n < names.length ? "" : `-${Math.floor(n / names.length) + 1}`}.example`;
    base.push({ domain, type: n % 5 === 3 ? "php" : "wordpress", ...n % 6 === 2 ? { fit: dmarc(domain) } : n % 6 === 4 ? { fit: wildcard(domain) } : { match: ["web", n % 3 ? "google" : null], dmarc: "p=none" } });
  }
  return base;
}

function dnsPreviewFresh(base: DnsState, url: URL): DnsState {
  const mode = base.automatic ? "enforce" as const : "report" as const;
  const sites = dnsPreviewFound(Number(url.searchParams.get("sites") ?? 12)).map(({ domain, type, match, dmarc, fit }): DnsState["sites"][number] => ({
    domain, type, httpRole: match ? "site" : "dns-only", httpProfileId: match?.[0] ?? null, mailProfileId: match?.[1] ?? null, ssl: null, ...fit && { fit },
    plan: match ? {
      domain, httpProfileId: match[0], mailProfileId: match[1], mode, zone: cfPreviewZone(domain.split(".").slice(-2).join(".")), changes: [], problems: [], zoneChoices: [], certificateNames: [domain], dmarc,
    } : null,
  })).sort((a, b) => a.domain.localeCompare(b.domain));
  const profiles = base.profiles.filter((profile) => !profile.mailcow).map((profile) => ({
    ...profile, sites: sites.filter((site) => (profile.role === "http" ? site.httpProfileId : site.mailProfileId) === profile.id).length,
  }));
  return {
    ...base, sites, profiles, connections: base.connections.slice(0, 1), accounts: base.accounts.slice(0, 1), orphans: [], log: [], panelHost: null, customDomain: null, defaultHttpProfileId: null,
    mailcow: { ...base.mailcow, url: "", host: "", dkimSource: "", sharedMailbox: "", hasKey: false, linked: false },
    taken: { at: previewAt(2), sites: sites.filter((site) => site.httpProfileId).length },
  };
}

function dnsPreviewState(url: URL): DnsState {
  const setup = url.searchParams.has("setup");
  const automatic = !setup && !url.searchParams.has("ask");
  const providerMode = url.searchParams.get("provider");
  const mailcowMode = url.searchParams.get("mailcow");
  const mailcowUnlinked = setup || mailcowMode === "unlinked";
  const mailcowRemoved = !setup && mailcowMode === "removed";
  const mailcowLinked = !mailcowUnlinked && !mailcowRemoved;
  const powerdnsOnly = !setup && providerMode === "powerdns";
  const mixedProviders = !setup && providerMode === "mixed";
  const mode = automatic ? "enforce" as const : "report" as const;
  const [web, google, dmarc] = dnsSeededPolicy().profiles;
  google!.records.push({ ...dmarc!.records[0]!, content: "v=DMARC1; p=none; sp=reject; rua=mailto:dmarc@example.com,mailto:agency@example.net" });
  dmarc!.records[0]!.content = "v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com";
  dmarc!.replaceDmarc = true;
  const baseProfiles = mailcowUnlinked ? [web!, google!, dmarc!] : [web!, dnsMailcowProfile(), google!, dmarc!];
  const zone = (name: string, status = "active", provider: "cloudflare" | "powerdns" = powerdnsOnly ? "powerdns" : "cloudflare") =>
    cfPreviewZone(name, status, provider);
  const plan = (domain: string, extra: Partial<DnsSitePlan>): DnsSitePlan => ({
    domain, httpProfileId: "web", mailProfileId: null, mode, zone: zone("example.com"), changes: [], problems: [], zoneChoices: [],
    certificateNames: [domain], ...extra,
  });
  const dnsSite = (
    domain: string, type: string, httpProfileId: string | null, mailProfileId: string | null,
    sitePlan: DnsSitePlan | null, extra: Partial<DnsState["sites"][number]> = {},
  ): DnsState["sites"][number] => ({
    domain, type, httpRole: httpProfileId ? "site" : "dns-only", httpProfileId, mailProfileId, plan: sitePlan, ssl: null, ...extra,
  });
  const redirectedBy = (source: string, target: string) => ({ redirectedBy: { source, target } });
  const mailRole = mailcowUnlinked ? "google" : "mailcow";
  const mailMissing = mailcowRemoved ? { mailcowMissing: true as const } : {};
  const mailMissingProblems = mailcowRemoved ? ["Mailcow is not connected; connect Mailcow or change this domain's Mail role"] : [];
  const mailOrgChanges = (isPowerDns: boolean, includeMailcowDomain: boolean): DnsSitePlan["changes"] => {
    if (mailcowRemoved) return [];
    const ttlSuffix = isPowerDns ? " · TTL 300" : "";
    if (mailRole === "google") {
      return [
        { action: "create", subject: "MX mail.example.org", detail: `smtp.google.com · priority 1${ttlSuffix}` },
        { action: "update", subject: "TXT mail.example.org", detail: `v=spf1 include:_spf.mlsend.com include:_spf.google.com ~all${ttlSuffix}`, before: `v=spf1 include:_spf.mlsend.com ~all${ttlSuffix}` },
      ];
    }
    return [
      ...(includeMailcowDomain ? [{ action: "create" as const, subject: "Mailcow domain", detail: "mail.example.org" }] : []),
      { action: "create", subject: "MX mail.example.org", detail: `mail.example.net · priority 10${ttlSuffix}` },
      { action: "update", subject: "TXT mail.example.org", detail: `v=spf1 include:_spf.mlsend.com mx ~all${ttlSuffix}`, before: `v=spf1 include:_spf.mlsend.com ~all${ttlSuffix}` },
    ];
  };
  const altProvider = mixedProviders ? "powerdns" : "cloudflare";
  const sortSites = (list: DnsState["sites"]): DnsState["sites"] => list.sort((a, b) => a.domain.localeCompare(b.domain));
  const mailDomain = (provider: "cloudflare" | "powerdns", includeMailcowDomain: boolean) => dnsSite(
    "mail.example.org", "php", null, mailRole,
    plan("mail.example.org", { httpProfileId: null, mailProfileId: mailRole, zone: zone("example.org", "active", provider), problems: mailMissingProblems, changes: mailOrgChanges(provider === "powerdns", includeMailcowDomain) }),
    mailMissing,
  );
  const brandDomain = (provider: "cloudflare" | "powerdns") => dnsSite(
    "example-brand.net", "domain", null, mailRole,
    plan("example-brand.net", { httpProfileId: null, mailProfileId: mailRole, zone: zone("example-brand.net", "active", provider), problems: mailMissingProblems, certificateNames: [] }),
    { ...mailMissing, ...redirectedBy("example-brand.net", "https://example.com") },
  );
  const sites: DnsState["sites"] = setup ? [
    dnsSite("example.com", "wordpress", null, null, null),
    dnsSite("shop.example.com", "php", null, null, null),
    dnsSite("old-name.example.org", "static", null, null, null, redirectedBy("old-name.example.org", "https://example.com")),
  ] : powerdnsOnly ? sortSites([
    dnsSite("example.com", "wordpress", "web", null, plan("example.com", { certificateNames: ["example.com", "www.example.com"] })),
    dnsSite("shop.example.com", "php", "web", "google", plan("shop.example.com", { mailProfileId: "google", changes: [
      { action: "update", subject: "A shop.example.com", detail: "203.0.113.10 · TTL 300", before: "198.51.100.4 · TTL 300" },
      { action: "create", subject: "AAAA shop.example.com", detail: "2001:db8::10 · TTL 300" },
    ] })),
    mailDomain("powerdns", false),
    dnsSite("docs.example.com", "static", null, null, null),
    brandDomain("powerdns"),
  ]) : sortSites([
    dnsSite("example.com", "wordpress", "web", "google", plan("example.com", { mailProfileId: "google", certificateNames: ["example.com", "www.example.com"] })),
    dnsSite("shop.example.com", "php", "web", "dmarc", plan("shop.example.com", { mailProfileId: "dmarc", changes: [
      { action: "update", subject: "A shop.example.com", detail: "203.0.113.10 · proxied", before: "198.51.100.4 · DNS only" },
      { action: "create", subject: "AAAA shop.example.com", detail: "2001:db8::10 · proxied" },
      { action: "delete", subject: "CNAME shop.example.com", detail: "shops.myshopify.com · DNS only" },
      { action: "update", subject: "TXT _dmarc.shop.example.com", detail: "v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com", before: "v=DMARC1; p=reject",
        warning: "Weaker DMARC: reject to quarantine" },
    ] })),
    dnsSite("new-client.example.org", "wordpress", "web", null, plan("new-client.example.org", { zone: zone("example.org", "pending", altProvider) }), {
      ssl: mixedProviders ? null : "Waiting for DNS: Zone example.org is pending; set its nameservers at the registrar",
    }),
    dnsSite("a-rather-long-customer-hostname.staging.example.net", "nodejs", "web", mailRole, plan("a-rather-long-customer-hostname.staging.example.net", {
      mailProfileId: mailRole, zone: null,
      problems: ["example.net is reachable through more than one connection; choose which one manages it"],
      zoneChoices: [
        { zone: "example.net", connectionId: "cf-1", zoneId: "1".repeat(32), label: "Agency · Example Agency (active)" },
        { zone: "example.net", connectionId: mixedProviders ? "pdns-1" : "cf-2", zoneId: mixedProviders ? "example.net." : "1".repeat(32), label: mixedProviders ? "Primary NS · PowerDNS (localhost)" : "Church · Church account (active)" },
      ],
    }), mailMissing),
    mailDomain(altProvider, true),
    dnsSite("brand-new.example.co.uk", "wordpress", "web", null, plan("brand-new.example.co.uk", { zone: null, changes: [
      { action: "create", subject: "Cloudflare zone", detail: "example.co.uk in Example Agency; then set its nameservers at the registrar" },
      { action: "create", subject: "A brand-new.example.co.uk", detail: "203.0.113.10 · proxied" },
    ] })),
    dnsSite("docs.example.com", "static", null, null, null),
    brandDomain(altProvider),
    dnsSite("status.example.org", "domain", null, "dmarc", plan("status.example.org", { httpProfileId: null, mailProfileId: "dmarc", zone: zone("example.org", "active", altProvider), certificateNames: [] })),
    dnsSite("book.example.com", "static", "web", null, plan("book.example.com", { certificateNames: ["book.example.com"] }),
      redirectedBy("book.example.com", "https://shop.example.org/products/the-example-handbook-second-edition")),
  ]);
  const log: DnsState["log"] = setup ? [] : powerdnsOnly ? [
    { at: previewAt(3), cause: "New site", sites: ["example.com"], zone: "example.com", action: "create", subject: "PowerDNS zone",
      detail: "In Primary NS; nameservers ns1.example.net, ns2.example.net" },
    { at: previewAt(3), cause: "New site", sites: ["example.com"], zone: "example.com", action: "create", subject: "A example.com", detail: "203.0.113.10 · TTL 300" },
  ] : [
    { at: previewAt(3), cause: "New site", sites: ["new-client.example.org"], zone: "example.org", action: "create", subject: "Cloudflare zone",
      detail: "In Example Agency; nameservers ada.ns.cloudflare.com, bob.ns.cloudflare.com" },
    { at: previewAt(3), cause: "New site", sites: ["new-client.example.org"], zone: "example.org", action: "create", subject: "A new-client.example.org", detail: "203.0.113.10 · proxied" },
    { at: previewAt(64), cause: "Scheduled check", sites: ["example.com"], zone: "example.com", action: "update", subject: "A www.example.com",
      detail: "203.0.113.10 · proxied", before: "198.51.100.4 · DNS only" },
    ...Array.from({ length: 12 }, (_, n) => ({ at: previewAt(1440 + n), cause: "Confirmed review", sites: [`site-${n}.example.com`], zone: "example.com",
      action: "create" as const, subject: `A site-${n}.example.com`, detail: "203.0.113.10 · proxied" })),
  ];
  const profiles = baseProfiles.map((profile) => ({
    ...profile,
    dmarc: profile.role === "mail" ? dmarcSection(profile.records) : null,
    sites: sites.filter((site) => (profile.role === "http" ? site.httpProfileId : site.mailProfileId) === profile.id).length,
  }));
  const affectedSites = mailcowRemoved ? sites.filter((site) => site.mailProfileId === "mailcow").map((site) => site.domain) : [];
  const panelHost = dnsPreviewPanelHost(url, setup, plan, powerdnsOnly);
  const customDomain = setup ? null
    : url.searchParams.get("panelhost") === "adopt" ? { name: "panel.example.com", issued: true }
    : panelHost?.customDomain ?? null;
  const single = url.searchParams.has("single");
  const pdnsConnection: DnsState["connections"][number] = {
    id: "pdns-1", provider: "powerdns", label: "Primary NS", active: true, status: "active",
    accounts: [{ id: "localhost", name: "Primary NS" }], zones: 14, error: null, hasToken: true, access: null,
    url: "http://127.0.0.1:8081", serverId: "localhost", defaultTtl: 300, createZones: true, nameservers: ["ns1.example.net", "ns2.example.net"],
  };
  const cfConnections: DnsState["connections"] = [
    { id: "cf-1", provider: "cloudflare", label: "Agency", active: true, status: "active", accounts: [{ id: "a".repeat(32), name: "Example Agency" }, { id: "b".repeat(32), name: "Clients" }], zones: 42, error: null, hasToken: true,
      access: dnsPreviewAccess({ token: DNS_PREVIEW_TOKENS.agency }, PREVIEW_EDGE_DEFAULTS, false) },
    { id: "cf-2", provider: "cloudflare", label: "Church", active: true, status: "active", accounts: [{ id: "c".repeat(32), name: "Church account" }], zones: 7, error: null, hasToken: true,
      access: dnsPreviewAccess({ token: DNS_PREVIEW_TOKENS.church }, PREVIEW_EDGE_DEFAULTS, true) },
    { id: "cf-3", provider: "cloudflare", label: "Older token", active: true, status: "active", accounts: [{ id: "d".repeat(32), name: "Partner" }], zones: 3, error: null, hasToken: true,
      access: dnsPreviewAccess({ token: DNS_PREVIEW_TOKENS.older, refused: url.searchParams.has("refused") ? ["Single Redirect: Edit"] : [] }, PREVIEW_EDGE_DEFAULTS, false) },
  ];
  const allConnections: DnsState["connections"] = setup ? []
    : powerdnsOnly ? [pdnsConnection]
    : mixedProviders ? [cfConnections[0]!, pdnsConnection]
    : cfConnections;
  const connections = single ? allConnections.slice(0, 1) : allConnections;
  const accounts = connections.flatMap((conn) =>
    conn.id === "cf-3" ? [] : conn.accounts.map((acc) => ({ connectionId: conn.id, accountId: acc.id, label: `${acc.name} (${conn.label})` })),
  );
  const state: DnsState = {
    automatic, createIn: null, profiles, defaultHttpProfileId: setup ? null : "web", defaultMailProfileId: null,
    sites, connections, accounts,
    zones: setup ? [] : powerdnsOnly ? ["example-brand.net", "example.com", "example.org"] : ["church.example", "example-brand.net", "example.com", "example.net", "example.org"],
    mailcow: mailcowLinked
      ? { url: "https://mail.example.net", host: "mail.example.net", dkimSource: "example.net", dkimSelector: "dkim", dkimBits: 2048, sharedMailbox: "relay@example.net", hasKey: true, linked: true, affectedSites: [] }
      : { url: "", host: "", dkimSource: "", dkimSelector: "dkim", dkimBits: 2048, sharedMailbox: "", hasKey: false, linked: false, affectedSites },
    smtpRelays: [{ profile: "Mailcow", host: "mail.example.net", username: "relay@example.net" }],
    server: { ipv4: "", ipv6: "", detected: { ipv4: "203.0.113.10", ipv6: "2001:db8::10" } },
    orphans: setup ? [] : [{ domain: "retired.example.com", zone: "example.com", records: 4 }],
    checkedAt: setup ? null : previewAt(4), waitUntil: 0,
    tokens: cloudflareTokenTemplates(), tokenScopes: tokenScopePicks("dns", { enabled: () => true }),
    firewallEnabled: true, presets: dnsPresetsFor(mailcowLinked), log, panelHost, customDomain,
    taken: null,
  };
  return url.searchParams.has("fresh") ? dnsPreviewFresh(state, url) : state;
}

/** ?panelhost=new|waiting|proxied|clash|adopt|none picks the panel hostname's state; a first visit has none. */
function dnsPreviewPanelHost(url: URL, setup: boolean, plan: (domain: string, extra: Partial<DnsSitePlan>) => DnsSitePlan, powerdnsOnly = false): DnsState["panelHost"] {
  const stage = url.searchParams.get("panelhost") ?? (setup ? null : "new");
  if (!stage || stage === "none" || stage === "adopt") return null;
  const name = "k7m2p9x4.example.com";
  const record = (_type: string, address: string, proxied: boolean) => powerdnsOnly ? `${address} · TTL 300` : `${address} · ${proxied ? "proxied" : "DNS only"}`;
  const changes: DnsSitePlan["changes"] = stage === "new"
    ? [{ action: "create", subject: `A ${name}`, detail: record("A", "203.0.113.10", false) }, { action: "create", subject: `AAAA ${name}`, detail: record("AAAA", "2001:db8::10", false) }]
    : stage === "proxied" ? [] : [];
  return {
    name,
    problem: stage === "clash" ? `CloudPanel has a site ${name}; remove the panel hostname or delete the site` : null,
    plan: stage === "clash" ? null : { ...plan(name, { httpProfileId: "panel-hostname", mailProfileId: null, certificateNames: [], ...(stage === "proxied" ? { wildcard: "*.example.com" } : {}) }), panel: true, changes },
    customDomain: stage === "waiting" ? { name, issued: false } : stage === "proxied" ? { name, issued: true } : null,
    proxied: !powerdnsOnly && stage === "proxied",
  };
}

/** Agency lacks Zone WAF and has Zone Settings on one account only; Church has all of it; the older token cannot read itself. */
const DNS_PREVIEW_TOKENS: Record<"agency" | "church" | "older", DnsTokenAccess> = (() => {
  const agency = "a".repeat(32);
  const clients = "b".repeat(32);
  const church = "c".repeat(32);
  const zone = (n: number, name: string, accountId: string) => ({ id: String(n).repeat(32).slice(0, 32), name, accountId });
  const agencyZones = [zone(1, "example.com", agency), zone(2, "example.org", clients), zone(3, "example.net", agency), zone(4, "example-brand.net", agency)];
  const everything = ["DNS Write", "Zone Write", "Account Settings Read", "Dynamic URL Redirects Write", "Config Settings Write", "API Tokens Read"];
  const all = [{ account: "*", zone: "*" }];
  return {
    agency: dnsReadAccess({ owner: "user", accountId: null }, [
      { allow: true, permissions: everything, resources: all },
      { allow: true, permissions: ["Zone Settings Write"], resources: [{ account: agency, zone: "*" }] },
    ], { zones: agencyZones, accounts: [{ id: agency, name: "Example Agency" }, { id: clients, name: "Clients" }] }),
    church: dnsReadAccess({ owner: "account", accountId: church }, [
      { allow: true, permissions: [...everything, "Zone Settings Write", "Zone WAF Write"], resources: [{ account: church, zone: "*" }] },
    ], { zones: [zone(5, "church.example", church)], accounts: [{ id: church, name: "Church account" }] }),
    older: { owner: "user", accountId: null, readable: false, reason: "Add API Tokens: Read to this token to see its permissions here" },
  };
})();
/** Until a permission is optional, the preview adds one, held by Church only. */
function dnsPreviewAccess(stored: Parameters<typeof dnsAccessView>[0], profiles: Parameters<typeof dnsAccessView>[1], held: boolean): DnsAccessView | null {
  const view = dnsAccessView(stored, profiles);
  if (!view) return null;
  const optional = { label: "Firewall Services: Edit", usedFor: "Cloudflare bans for login jails", held: view.reach === null ? "unknown" as const : held ? "yes" as const : "no" as const, optional: true as const };
  return { ...view, rows: [...view.rows, optional] };
}

const redirectsFoundRule = (source: string, target: string, keepPath = true) => ({ source, zone: source, target, status: 301 as const, keepPath, keepQuery: true });
const REDIRECTS_PREVIEW_FOUND: RedirectsFound = {
  redirects: [
    redirectsFoundRule("example-old.org", "https://example.com"),
    redirectsFoundRule("example-press.com", "https://shop.example.org/products/the-example-handbook-second-edition"),
    redirectsFoundRule("examplebooks.net", "https://example.com/books"),
  ],
  notes: ["3 zones could not be read: Cloudflare: the token lacks Single Redirect: Edit for this zone; add it to the token in Cloudflare (Authentication error (10000))"],
};

function dnsPreviewReview(state: DnsState): DnsReview {
  const plans = state.sites.filter((site) => site.plan).map((site) => ({ ...site.plan!, problems: [], zoneChoices: [] }));
  const warned = plans.filter((plan) => plan.changes.some((change) => change.warning));
  const sites = [...warned, ...plans.filter((plan) => !warned.includes(plan))];
  return {
    token: "preview", title: "Turn on Automatic",
    text: "9 changes will be made now. From then on DNS keeps every site's records to its profile, and creates a missing zone, on its own. Records at names a profile does not write are left alone. DMARC gets weaker or leaves its host on 1 site, listed first.",
    sites, blocked: false, confirmLabel: "Apply and turn on Automatic", danger: true,
  };
}

/**
 * Redirects preview state. ?setup shows the focused first-run card, ?ask shows
 * Ask-first mode before Automatic, ?local omits Cloudflare connections, ?many
 * makes the list long.
 */
function redirectsPreviewState(url: URL): RedirectsState {
  const setup = url.searchParams.has("setup");
  const localOnly = !setup && url.searchParams.has("local");
  const automatic = !setup && !url.searchParams.has("ask");
  const mode = automatic ? "enforce" as const : "report" as const;
  const plan = (domain: string, extra: Partial<RedirectPlan>): RedirectPlan => ({
    domain, mode, zone: cfPreviewZone("example.com"), changes: [], problems: [], zoneChoices: [], ...extra,
  });
  const entry = (
    source: string, target: string, planExtra: Partial<RedirectPlan>,
    extra: Partial<RedirectsState["redirects"][number]> = {},
  ): RedirectsState["redirects"][number] => ({
    source, target, status: 301, keepPath: true, keepQuery: true, mode: "auto", standIn: false,
    ...extra, plan: plan(source, planExtra),
  });
  const connections: RedirectsState["connections"] = setup || localOnly ? [] : [
    {
      id: "cf-1", label: "Agency", active: true, status: "active",
      accounts: [{ id: "a".repeat(32), name: "Example Agency" }], zones: 42, error: null, hasToken: true,
      access: dnsAccessView({ token: DNS_PREVIEW_TOKENS.agency }, DEFAULT_EDGE_DEFAULTS, { includeDns: false, requireRedirects: true }),
    },
    {
      id: "cf-2", label: "Church", active: true, status: "active",
      accounts: [{ id: "c".repeat(32), name: "Church account" }], zones: 7, error: null, hasToken: true,
      access: dnsAccessView({ token: DNS_PREVIEW_TOKENS.church }, DEFAULT_EDGE_DEFAULTS, { includeDns: false, requireRedirects: true }),
    },
  ];
  const baseRedirects: RedirectsState["redirects"] = setup ? [] : localOnly ? [
    entry("old-name.example.org", "https://example.com", { zone: null }, { standIn: true }),
    entry("promo.example.net", "https://example.com/offer", {
      zone: null,
      changes: automatic ? [] : [{ action: "create", subject: "Stand-in site", detail: "302 to https://example.com/offer · keeps the query string" }],
    }, { status: 302, keepPath: false, mode: "local", standIn: true }),
  ] : [
    entry("example-brand.net", "https://example.com", { zone: cfPreviewZone("example-brand.net") }),
    entry("book.example.com", "https://shop.example.org/products/the-example-handbook-second-edition", {
      zone: cfPreviewZone("example.com"),
      changes: [
        {
          action: "update", subject: "Cloudflare redirect rule",
          detail: "book.example.com: 302 to https://shop.example.org/products/the-example-handbook-second-edition · keeps the query string",
          before: "302 to https://shop.example.org/products/the-example-handbook-second-edition · keeps the path and query string · another tool's rule, taken over in place",
        },
        { action: "update", subject: "AAAA book.example.com", detail: "100:: · proxied", before: "2001:db8::10 · proxied" },
        { action: "delete", subject: "A book.example.com", detail: "203.0.113.10 · proxied" },
      ],
    }, { status: 302, keepPath: false }),
    entry("old-name.example.org", "https://example.com", { zone: null }, { mode: "local", standIn: true }),
    entry("legacy.example.net", "https://example.com/archive", {
      zone: cfPreviewZone("legacy.example.net"), held: true,
      changes: [
        { action: "create", subject: "Cloudflare redirect rule", detail: "legacy.example.net and www.legacy.example.net: 301 to https://example.com/archive · keeps the path and query string", waits: true },
        { action: "create", subject: "AAAA legacy.example.net", detail: "100:: · proxied", waits: true },
        { action: "delete", subject: "Stand-in site", detail: "Cloudflare answers this redirect now", waits: true },
      ],
    }, { standIn: true }),
    entry("promo.example.co.uk", "https://example.com/offer", { zone: cfPreviewZone("example.co.uk", "pending") }),
    entry("newsite.example.org", "https://example.com", {
      zone: cfPreviewZone("example.org"), replacedBy: "newsite.example.org",
      changes: [
        { action: "delete", subject: "Cloudflare redirect rule", detail: '301 to concat("https://example.com", http.request.uri.path)' },
        { action: "delete", subject: "AAAA newsite.example.org", detail: "100:: · proxied" },
      ],
    }),
    entry("conflict.example.net", "https://example.com", {
      zone: null,
      problems: ["example.net is reachable through more than one connection; choose which one manages it"],
      zoneChoices: [
        { zone: "example.net", connectionId: "cf-1", zoneId: "1".repeat(32), label: "Agency · Example Agency (active)" },
        { zone: "example.net", connectionId: "cf-2", zoneId: "2".repeat(32), label: "Church · Church account (active)" },
      ],
    }),
  ];
  const redirects = url.searchParams.has("many")
    ? [...baseRedirects, ...Array.from({ length: 8 }, (_, n) =>
        entry(`campaign-${n + 1}.example.org`, "https://example.com/campaigns", { zone: localOnly ? null : cfPreviewZone("example.org") }, { standIn: localOnly }))]
    : baseRedirects;
  const log: RedirectsState["log"] = setup ? [] : localOnly ? [
    { at: previewAt(18), cause: "Confirmed review", sites: ["old-name.example.org"], zone: "", action: "create", subject: "Stand-in site", detail: "301 to https://example.com · keeps the path and query string" },
  ] : [
    { at: previewAt(6), cause: "Confirmed review", sites: ["example-brand.net"], zone: "example-brand.net", action: "create", subject: "Cloudflare redirect rule", detail: "example-brand.net and www.example-brand.net: 301 to https://example.com · keeps the path and query string" },
    { at: previewAt(6), cause: "Confirmed review", sites: ["example-brand.net"], zone: "example-brand.net", action: "create", subject: "AAAA example-brand.net", detail: "100:: · proxied" },
    { at: previewAt(92), cause: "Confirmed review", sites: ["old-name.example.org"], zone: "", action: "create", subject: "Stand-in site", detail: "301 to https://example.com · keeps the path and query string" },
  ];
  return {
    automatic, redirects, connections,
    zones: setup || localOnly ? [] : ["church.example", "example-brand.net", "example.com", "example.net", "example.org", "legacy.example.net"],
    checkedAt: setup ? null : previewAt(4), waitUntil: 0,
    tokens: cloudflareTokenTemplates(), tokenScopes: tokenScopePicks("redirects", { enabled: () => false }), serverIps: PREVIEW_SERVER_IPS, log,
  };
}

function redirectsPreviewReview(state: RedirectsState): RedirectsReview {
  const sites = state.redirects.filter((entry) => entry.plan).map((entry) => ({ ...entry.plan!, problems: [], zoneChoices: [] }));
  const changes = appliedChangeCount(sites);
  return {
    token: "preview",
    title: "Turn on Automatic",
    text: `${changes} change${changes === 1 ? "" : "s"} will be made now. From then on Redirects keeps every redirect domain in sync on its own. Non-web DNS records such as mail and verification are left alone.`,
    sites,
    blocked: false,
    confirmLabel: "Apply and turn on Automatic",
    danger: true,
  };
}

const PREVIEW_CREATE_SITE_REDIRECTS = [
  {
    source: "old-name.example.org",
    hosts: ["old-name.example.org", "www.old-name.example.org"],
    target: "https://example.com",
    status: 301,
    mode: "local",
    standIn: true,
  },
  {
    source: "example-brand.net",
    hosts: ["example-brand.net", "www.example-brand.net"],
    target: "https://example.com",
    status: 301,
    mode: "auto",
    standIn: false,
  },
];

async function redirectsPreviewApi(req: Request, path: string): Promise<Response | null> {
  if (path === "/addons/redirects/api/session" && req.method === "GET") {
    return Response.json({ ok: true }, { headers: withCsrfCookie({}, "preview-token") });
  }
  if (path === "/addons/redirects/api/create-site-helper" && req.method === "GET") {
    return Response.json({ ok: true, data: { redirects: PREVIEW_CREATE_SITE_REDIRECTS } });
  }
  return null;
}

/**
 * Profiles and a mixed fleet. ?setup shows a fresh box, ?empty a box with no
 * sites, ?discard-default a Don't send default, ?many enough sites for search
 * and filter.
 */
function smtpPreviewState(url: URL): SmtpState {
  const setup = url.searchParams.has("setup");
  const dontSend = { id: "dont-send", name: "Don't send", relay: null, sender: "noreply@{site}", sites: setup ? 0 : 1 };
  const profiles = setup ? [dontSend] : [
    { id: "postmark", name: "Postmark", relay: { host: "smtp.postmarkapp.com", port: 587, username: "server-token" }, sender: "{from.local}@{site}", sites: 2 },
    { id: "agency-gmail", name: "Agency Gmail", relay: { host: "smtp.gmail.com", port: 587, username: "alerts@agency.example" }, sender: "alerts@agency.example", sites: 1 },
    dontSend,
  ];
  const site = (domain: string, user: string, type: string, phpVersion: string | null, profileId: string | null, sender: string | null,
    grants: string[] = [], blocked: string | null = null, bypass = false) =>
    ({ domain, user, type, phpVersion, profileId: setup ? null : profileId, sender: setup ? null : sender, grants: setup ? [] : grants, fromName: !setup && domain === "blog.client.org" ? "Client Blog" : "",
      blocked: setup ? null : blocked, bypass: setup ? false : bypass });
  const more = url.searchParams.has("many") ? [
    site("events.example.com", "events", "php", "8.3", "postmark", "{from.local}@events.example.com", [], null, true),
    site("api.example.com", "api", "python", null, "agency-gmail", "alerts@agency.example"),
  ] : [];
  return {
    profiles,
    defaultProfileId: setup ? null : url.searchParams.has("discard-default") ? "dont-send" : "postmark",
    sites: url.searchParams.has("empty") ? [] : [
      site("www.example.com", "example", "php", "8.3", "postmark", "{from.local}@example.com"),
      site("shop.example.com", "shop", "php", "8.3", "postmark", "{from.local}@shop.example.com",
        url.searchParams.has("many") ? ["example.com", "example.net", "news.shop.example.com", ...["bg", "de", "fr", "it", "ro", "uk"].map((name) => `${name}.shop.example.com`)] : ["news.shop.example.com"]),
      site("blog.client.org", "blog", "php", "8.2", "agency-gmail", "alerts@agency.example"),
      site("staging.example.com", "staging", "php", "8.3", "dont-send", "noreply@staging.example.com"),
      site("news.shop.example.com", "news", "php", "8.3", null, null, [],
        "shop.example.com sends as news.shop.example.com through Postmark"),
      site("app.example.com", "app", "nodejs", null, null, null),
      site("docs.example.com", "docs", "static", null, null, null),
      ...more,
    ],
    skipped: setup || url.searchParams.has("empty") ? [] : [{ domain: "old.example.com", reason: "it has no Unix account" }],
    zones: ["church.example", "client.org", "example.com", "example.net", "example.org"],
    server: null,
  };
}

function gitPreviewLog(site: GitSiteStatus): string {
  if (!site.lastJob || !site.config || site.lastJob.state === "queued") return "";
  return [
    `[git] deploying ${site.config.remote} (${site.config.branch}) into ${site.path} as ${site.siteUser}`,
    `[git] fetching ${site.config.branch}`,
    "[git] updating the working tree",
    `HEAD is now at ${site.commit?.shortHash ?? "9f2c1ab"} ${site.commit?.subject ?? "Add the checkout summary"}`,
    ...(site.config.postDeploy ? [`[git] $ ${site.config.postDeploy}`] : []),
    ...(site.lastJob.state === "done" ? ["[git] deployment finished"]
      : site.lastJob.state === "failed" ? [`[git] ${site.lastJob.error}`] : []),
  ].join("\n");
}

/**
 * Connected sites and first-time setup. ?first-deploy, ?no-delivery,
 * ?other-provider, ?unavailable, ?no-key, ?no-hook and ?state= cover the
 * expandable controls, ?expired drops www's job record as age does, and ?many
 * adds sites until the fleet search shows.
 */
const gitChanges = new Map<string, GitSiteStatus>();

function gitPreviewSites(url: URL): GitSiteStatus[] {
  const delivered = new Date(Date.now() - 4 * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  const firstDeploy = url.searchParams.has("first-deploy");
  const commit = {
    hash: "9f2c1ab7c0f0ad0e0f6d2f1b2a3c4d5e6f708192", shortHash: "9f2c1ab",
    author: "Ada Lovelace", committedAt: "2026-09-17T11:04:00Z", subject: "Add the checkout summary",
  };
  const job = {
    id: "20260917T110500Z-ab12cd", kind: "deploy", domain: "www.example.com", startedBy: "push",
    state: url.searchParams.get("state") ?? "done", step: "running the post-deploy command", error: "",
    createdAt: delivered, startedAt: delivered,
    finishedAt: ["queued", "running"].includes(url.searchParams.get("state") ?? "") ? "" : new Date(Date.parse(delivered) + 41_000).toISOString(),
    result: { branch: "main", directory: "", commit, postDeploy: "composer install --no-dev", postDeployRan: true },
  };
  if (job.state === "failed") job.error = "the post-deploy command failed; the files are deployed and the command did not finish";
  const result: GitSiteStatus[] = [
    {
      domain: "www.example.com", siteUser: "example", siteType: "php",
      path: "/home/example/htdocs/www.example.com", configured: true,
      config: {
        domain: "www.example.com", remote: url.searchParams.has("other-provider") ? "git@gitlab.com:example/shop.git" : "git@github.com:example/shop.git", branch: "main",
        directory: "", postDeploy: "composer install --no-dev", updatedAt: "2026-09-15T08:00:00Z",
        webhook: url.searchParams.has("no-hook") ? null : {
          token: "PreviewWebhookTokenForTheUiOnlyNotARealOne",
          lastDeliveryAt: url.searchParams.has("no-delivery") || firstDeploy ? "" : delivered, lastDelivery: "started a deployment",
          lastDeliveryJob: "20260917T110500Z-ab12cd",
        },
      },
      publicKey: url.searchParams.has("no-key") ? "" :
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPreviewKeyForTheUiOnlyNotARealKey00 clp-addons deploy key for www.example.com",
      commit: firstDeploy ? null : commit, lastJob: firstDeploy || url.searchParams.has("expired") ? null : job,
    },
    {
      // A site the Git tab has never been used on: what an operator meets first.
      domain: "fresh.example.com", siteUser: "fresh", siteType: "php",
      path: "/home/fresh/htdocs/fresh.example.com", configured: false,
      config: null, publicKey: "", commit: null, lastJob: null,
    },
    {
      domain: "static.example.com", siteUser: "static", siteType: "static",
      path: "/home/static/htdocs/static.example.com/public", configured: true,
      config: {
        domain: "static.example.com", remote: "https://github.com/example/docs.git", branch: "release/2.1",
        directory: "public", postDeploy: "", updatedAt: "2026-09-16T09:10:00Z", webhook: null,
      },
      publicKey: "", commit: null, lastJob: null,
    },
    {
      domain: "app.example.com", siteUser: "app", siteType: url.searchParams.has("unavailable") ? "" : "nodejs",
      path: "/home/app/htdocs/app.example.com", configured: true,
      config: {
        domain: "app.example.com", remote: "git@gitlab.com:example/app.git", branch: "production",
        directory: "", postDeploy: "npm run build", updatedAt: "2026-09-16T09:10:00Z", webhook: null,
      },
      publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPreviewKeyForTheUiOnlyNotARealKey00", commit,
      lastJob: { ...job, id: "20260917T100500Z-ab12cd", domain: "app.example.com", state: "failed", startedBy: "operator", result: null,
        error: "The build command failed. Check the deployment output before trying again." },
    },
  ];
  if (url.searchParams.has("many")) {
    const base = result[2]!;
    for (const name of ["blog", "docs", "shop", "api"]) {
      result.push({ ...base, domain: `${name}.example.com`, config: { ...base.config!, domain: `${name}.example.com`, remote: `https://github.com/example/${name}.git`, directory: "" } });
    }
  }
  return result.map((site) => gitChanges.get(site.domain) ?? site);
}

/**
 * Maintenance across the fleet. ?global turns the override on, ?many adds sites
 * until the search shows, ?uncovered leaves www without the Nginx check, and
 * ?edited starts with an edited default page. Switches and the default page
 * saved on the page are kept until the preview restarts.
 */
const maintenanceChanges = {
  enabled: new Map<string, boolean>(), global: null as boolean | null, defaultPage: undefined as string | null | undefined,
};

const PREVIEW_EDITED_DEFAULT = DEFAULT_MAINTENANCE_TEMPLATE.replace(/<h1>[^<]*<\/h1>/, "<h1>Example Hosting is updating this site</h1>");

const PREVIEW_CUSTOM_PAGE = "<!doctype html>\n<title>Shop closed</title>\n<h1>The shop is closed for stocktaking</h1>\n";

function maintenancePreviewDefault(url: URL): { custom: boolean; html: string } {
  const edited = maintenanceChanges.defaultPage === undefined
    ? (url.searchParams.has("edited") ? PREVIEW_EDITED_DEFAULT : null)
    : maintenanceChanges.defaultPage;
  return edited === null ? { custom: false, html: DEFAULT_MAINTENANCE_TEMPLATE } : { custom: true, html: edited };
}

function maintenancePreviewFleet(url: URL): MaintenanceFleet {
  const extra = url.searchParams.has("many") ? [
    { domain: "shop.example.com", siteType: "php", siteUser: "shop" },
    { domain: "blog.example.com", siteType: "php", siteUser: "blog" },
    { domain: "new.example.com", siteType: "php", siteUser: "new" },
    { domain: "a-rather-long-customer-hostname.staging.example.com", siteType: "nodejs", siteUser: "long" },
  ] : [];
  const fleetSites = [...sites, ...extra].map((site, index): MaintenanceSiteView => ({
    domain: site.domain, type: site.siteType, user: site.siteUser,
    enabled: maintenanceChanges.enabled.get(site.domain) ?? (index === 0 || site.domain === "new.example.com"),
    customTemplate: index === 1, bypasses: index === 0 ? ["203.0.113.8"] : index === 3 ? ["198.51.100.4", "198.51.100.5"] : [],
    uncovered: (site.domain === "new.example.com" && !url.searchParams.has("covered")) || (index === 0 && url.searchParams.has("uncovered")) ? "Nginx has no vhost for it yet" : null,
    ...(index === 2 ? { error: "status unavailable" } : {}),
  }));
  return {
    global: { global: maintenanceChanges.global ?? url.searchParams.has("global"), bypasses: url.searchParams.has("empty") ? [] : ["203.0.113.8"] },
    sites: url.searchParams.has("empty") ? [] : fleetSites,
    defaultPage: maintenancePreviewDefault(url),
  };
}

function maintenancePreviewMutation(path: string, source: URL, body: Record<string, any>): Response | null {
  if (path === "/addons/maintenance/api/default-template") {
    maintenanceChanges.defaultPage = typeof body.html === "string" ? body.html : null;
    return Response.json({ ok: true, data: maintenancePreviewDefault(source) });
  }
  const toggle = path.match(/^\/addons\/maintenance\/api\/sites\/([^/]+)\/toggle$/);
  if (toggle) maintenanceChanges.enabled.set(decodeURIComponent(toggle[1]!), body.enabled === true);
  else if (path === "/addons/maintenance/api/bulk-toggle") {
    for (const domain of body.domains ?? []) maintenanceChanges.enabled.set(domain, body.enabled === true);
  } else if (path === "/addons/maintenance/api/global-toggle") maintenanceChanges.global = body.enabled === true;
  else return null;
  const domain = toggle ? decodeURIComponent(toggle[1]!) : "";
  return Response.json({
    ok: true,
    data: toggle ? { domain, enabled: body.enabled === true } : { enabled: body.enabled, updated: body.domains ?? [], failed: [], global: body.enabled },
    html: maintenanceFleetView(maintenancePreviewFleet(source), "203.0.113.8"),
  });
}

function previewSiteStaging(domain: string, siteType: string, url: URL, options?: { canWrite?: boolean; preview?: boolean }): string {
  const base: JobView = {
    id: "preview-clone", kind: "clone", source: "", target: "", port: 0, state: "done",
    step: "", error: "", panelSite: true, sourcePanelSite: true, createdAt: "2026-09-10T09:30:00Z",
    startedAt: "2026-09-10T09:30:02Z", finishedAt: "2026-09-10T09:32:10Z", result: null,
  };
  if (url.searchParams.has("empty") && !url.searchParams.has("staged-from")) {
    return siteStagingView(domain, [], siteType !== "nodejs" && siteType !== "python", Infinity, [], "", options);
  }
  const jobs: JobView[] = [
    { ...base, id: "preview-clone-1", source: domain, target: `stg.${domain}` },
    { ...base, id: "preview-clone-2", source: domain, target: `qa.${domain}`, state: "running", step: "copying files" },
  ];
  // ?staged-from draws the site as a staging copy of live.example.com, promoted
  // once, which puts the Promote section on screen.
  if (url.searchParams.has("staged-from")) {
    jobs.push({ ...base, id: "preview-clone-3", source: "live.example.com", target: domain, result: job.result });
    jobs.push({ ...base, id: "preview-promote-1", kind: "promote", source: domain, target: "live.example.com", createdAt: "2026-09-12T14:05:00Z" });
    if (url.searchParams.has("empty")) jobs.splice(0, 2);
  }
  return siteStagingView(domain, jobs, siteType !== "nodejs" && siteType !== "python", Infinity, [], "", options);
}
const job: JobView = {
  id: "preview-job", kind: "clone", source: "www.example.com", target: "stg.example.com", port: 0,
  state: "done", step: "", error: "", panelSite: true, sourcePanelSite: true,
  createdAt: "2026-09-10T09:30:00Z", startedAt: "2026-09-10T09:30:02Z", finishedAt: "2026-09-10T09:32:10Z",
  result: {
    siteType: "php", siteUser: "staging", phpVersion: "8.2", vhostTemplate: "WordPress",
    vhostCarried: true, instatic: null,
    database: { source: "example", name: "staging", user: "staging", password: "preview-only-password" },
    notes: ["The source site's files and database were copied successfully."],
  },
};
const stagerInstaticJob: JobView = {
  ...job, source: "pages.example.com", target: "stg.pages.example.com",
  result: {
    siteType: "reverse-proxy", siteUser: "stg-pages", phpVersion: "", vhostTemplate: "Generic",
    vhostCarried: true, database: null,
    instatic: { port: 39001, tag: "0.0.18", email: "admin@stg.pages.example.com", password: "preview-only-password" },
    notes: [
      "Publish stg.pages.example.com once in its own admin before using it. Until then /_instatic/assets/* answers 404.",
      "Compare its pages with pages.example.com's. The import reported 14 table(s), 212 row(s) and 38 media file(s), but an account without the content.manage capability exports only its own rows, with no error.",
      "Enter integration secrets such as API keys and TOTP seeds again. They were not copied.",
      "Install pages.example.com's plugins again. They were not copied.",
      "Absolute links typed into a page still name pages.example.com.",
    ],
  },
};
const stagerPromoteJob: JobView = {
  ...job, kind: "promote", source: "stg.example.com", target: "www.example.com",
  result: {
    siteType: "php", siteUser: "example", preserved: ["wp-config.php", "wp-content/uploads"],
    previousRoot: "/home/example/htdocs/.clp-stager-prev-www.example.com-20260911T164000Z-a1b2c3",
    databaseBackup: "/var/lib/clp-addons/stager/jobs/20260911T164000Z-a1b2c3/live-db.sql.gz", contentBackup: null,
    notes: [
      "The live database was not changed, so content edited in stg.example.com's database is not on www.example.com.",
    ],
  },
};
const logs = "[09:30:02] Preparing staging site\n[09:30:16] Copying files\n[09:31:48] Importing database\n[09:32:10] Clone completed";

const instaticCreationJob: InstaticJobView = {
  id: "preview-instatic-job",
  domain: "blog.example.com",
  port: 39003,
  tag: "0.0.19",
  tls: true,
  state: "done",
  step: "instance created successfully",
  createdAt: "2026-09-10T09:30:00Z",
  startedAt: "2026-09-10T09:30:01Z",
  finishedAt: "2026-09-10T09:31:15Z",
};
/** Snapshots and deletions started in the preview, each done four seconds later. */
const instaticArchiveJobs: InstaticJobView[] = [];
const instaticFailedSnapshot: InstaticJobView = {
  ...instaticCreationJob, kind: "snapshot", id: "preview-snapshot-failed", domain: "preview.example.com", state: "failed", step: "", error: "snapshot failed for preview.example.com",
};
const instaticArchiveLog = "[instatic] copying and compressing the site's data";
const instaticArchivePath = (kind: "snapshot" | "delete", domain: string) =>
  `/var/${kind === "delete" ? `backups/clp-addons/instatic/${domain}-deleted` : `lib/clp-addons/instatic/${domain}/snapshots/snapshot`}-20260910093000.tar.gz`;
const instaticLogs = "[instatic] creating CloudPanel reverse-proxy site for blog.example.com\n[instatic] preparing instance storage\n[instatic] downloading 0.0.19\n[instatic] starting the site\n[instatic] waiting for health check\n[instatic] requesting a Let's Encrypt certificate for blog.example.com\n[instatic] instance created successfully";
const cloudflareSites = [
  { domain: "www.example.com", enabled: true },
  { domain: "static.example.com", enabled: false },
  { domain: "pages.example.com", enabled: true },
  { domain: "a-rather-long-customer-hostname.staging.example.com", enabled: false },
];
const cloudflareMoreSites = ["shop.example.net", "docs.example.org", "status.example.io", "api.example.dev"]
  .map((domain, index) => ({ domain, enabled: index % 2 === 0 }));

/**
 * ?hetzner=absent|disconnected|error|off|open|ssh|ssh-closed|ssh-open|alone|rules|drift: the Hetzner card's states; connected with the
 * sites switch on by default. `alone` has no other firewall, so 8443 stays open through the addon's own while the
 * Panel access is Open, and CloudPanel's rules through the server's own firewall; `rules` has that firewall's rules
 * out of date; `drift` has 8443 not yet following the gate. `pending`, here and for netcup, draws the card
 * first and then reads it, as the real page does.
 */
function hetznerPreviewState(mode: string | null, gateOn: boolean): HetznerView | CloudPendingView {
  if (mode === "pending") return { state: "pending", web: true };
  if (mode === "absent") return { state: "absent" };
  if (mode === "disconnected") return { state: "disconnected", serverId: 166224552, serverName: "cp-fra-1" };
  if (mode === "error") return { state: "error", connected: true, error: "Hetzner could not be read: Hetzner: unable to authenticate (unauthorized)" };
  const on = mode !== "off";
  const alone = mode === "alone" || mode === "ssh" || mode === "rules";
  return {
    state: "connected", serverId: 166224552, serverName: "cp-fra-1",
    others: alone ? [] : ["ssh-from-office"], terminal: true,
    rules: alone ? { name: "clp-addons-rules-166224552", current: mode !== "rules" }
      : mode === "ssh-open" ? { name: "clp-addons-rules-166224552", current: true, ssh: { ports: [22], spare: false } } : null,
    roles: {
      web: {
        on, firewall: "clp-addons-cloudflare-web", open: null, current: true,
        stillOpen: mode === "open" ? ["443 is still open to anyone through firewall ssh-from-office."] : [],
      },
    },
    panel: {
      open: alone && !gateOn ? "clp-addons-open-panel" : null,
      drift: mode === "drift" ? ["clp-addons-cloudflare-panel still lets Cloudflare reach 8443; the next repair takes it off."] : [],
    },
    sshClosed: mode === "ssh" ? [2222] : mode === "ssh-closed" ? [22] : [],
    rangesProblem: null,
  };
}

/**
 * ?netcup=disconnected|error|unmatched|off|on|blocked|ssh: the netcup card's states, which take the Hetzner
 * card's place while Hetzner is absent; no card by default. `on` has the sites switch on.
 */
function netcupPreviewState(mode: string | null, gateOn: boolean): NetcupView | CloudPendingView {
  if (!mode) return { state: "absent" };
  if (mode === "pending") return { state: "pending", web: true };
  if (mode === "disconnected") return { state: "disconnected", address: "203.0.113.24" };
  if (mode === "error") return { state: "error", connected: true, error: "netcup no longer accepts the saved sign-in; connect again." };
  if (mode === "unmatched") {
    return { state: "error", connected: true, error: "No server in this netcup account has this server's address (203.0.113.24); connect the account that holds it." };
  }
  const on = mode === "on" || mode === "ssh";
  return {
    state: "connected", serverId: 512345, serverName: "cp-nue-1",
    others: mode === "ssh" ? ["netcup Mail block"] : ["netcup Mail block", "ssh-from-office"], terminal: true,
    rules: mode === "ssh" ? { name: "clp-addons-rules-512345", current: true } : null,
    roles: {
      web: { on, firewall: "clp-addons-cloudflare-web", open: null, current: true, stillOpen: [] },
    },
    panel: { open: on && mode === "ssh" && !gateOn ? "clp-addons-open-panel" : null, drift: [] },
    sshClosed: mode === "ssh" ? [22] : [],
    rangesProblem: null,
    blocked: mode === "blocked" ? "netcup's firewall is off for this server, so no policy has any effect. Turn it on under Firewall in SCP." : null,
  };
}

/**
 * ?gate=ready|on|drift|leftover|pending|error: the Panel access card's states,
 * with something missing for Cloudflare Access by default; with ?cf=none, it needs a connection.
 * ?gate=domain|domain-drift is Only through its domain, the way in from ?route=tunnel|proxied|direct.
 */
function panelGatePreviewState(mode: string | null, noCf = false, route: PanelRoute = "tunnel"): PanelGateView | { error: string } {
  if (mode === "error") return { error: "Panel access could not be read: Cloudflare: asked to wait until 2026-11-19T05:10:00.000Z" };
  const base = {
    level: "open" as const, on: false, hostname: "panel.example.com", domain: null, route: null, customDomain: "panel.example.com",
    domainProblems: [], problems: [], drift: [], checkedAt: null, leftover: false, editUrl: null,
  };
  const accessNeeds = noCf
    ? { connect: true, problems: ["Needs a Cloudflare connection whose token reaches the zone of panel.example.com."] }
    : {
      editUrl: "https://dash.cloudflare.com/profile/api-tokens",
      problems: ["The token of Cloudflare connection Agency lacks SSL and Certificates: Edit, Access: Organizations, Identity Providers, and Groups: Edit. Add them to the token in Cloudflare."],
    };
  if (mode === "on" || mode === "drift") {
    return {
      ...base, level: "access", on: true, checkedAt: "2026-11-19T04:45:12.000Z",
      drift: mode === "drift" ? [
        "The Access application for panel.example.com was changed in Cloudflare.",
        "Port 8443 answers more than loopback; the next repair puts the rule back.",
      ] : [],
    };
  }
  if (mode === "domain" || mode === "domain-drift") {
    return {
      ...base, custom: true, level: "domain", on: true, domain: "panel.example.com", route, ...accessNeeds,
      drift: mode === "domain-drift" ? ["panel.example.com's vhost admits more than this server; the next repair puts the rule back."] : [],
    };
  }
  if (mode === "pending") return { ...base, pending: true };
  if (noCf) return { ...base, ...accessNeeds };
  if (mode === "ready" || mode === "leftover") return { ...base, leftover: mode === "leftover" };
  return { ...base, ...accessNeeds };
}

/** ?seen=tunnel|proxied|direct: how root reads the page's own request at panel.example.com; by default not through any domain, or as Only through its domain has it. */
function panelHerePreview(url: URL): PanelHere {
  const seen = url.searchParams.get("seen") ?? (url.searchParams.get("gate")?.startsWith("domain") ? previewRoute(url) : null);
  if (seen === "tunnel" || seen === "proxied" || seen === "direct") return { plan: { domain: "panel.example.com", route: seen, custom: true } };
  return { problem: "Open this page at the panel's domain to choose Only through its domain: only a request that came in through the domain shows that it reaches this panel.", elsewhere: true };
}

/** The card's state with root's reading of the page's request, as the page's second read has it. */
function panelGateWithHere(view: PanelGateView | { error: string }, url: URL): PanelGateView | { error: string } {
  return "error" in view || view.pending ? view : { ...view, here: panelHerePreview(url), tunnel: tunnelPreview(url, view.on) };
}

/** ?tunnel=on|down|unfinished|needs: the tunnel Firewall runs, or what setting one up lacks; by default it offers one unless the page came through a tunnel. */
function tunnelPreview(url: URL, locked = false): PanelTunnelView | undefined {
  const mode = url.searchParams.get("tunnel");
  const hostname = "panel.example.com";
  if (mode === "on" || mode === "down" || mode === "unfinished") return { state: mode, hostname, problems: [], locked };
  const here = panelHerePreview(url);
  if ("plan" in here && here.plan.route === "tunnel") return undefined;
  if (url.searchParams.get("cf") === "none") return { state: "off", hostname, problems: ["Needs a Cloudflare connection."], connect: true };
  return {
    state: "off", hostname, editUrl: "https://dash.cloudflare.com/profile/api-tokens", proxied: "plan" in here && here.plan.route === "proxied",
    problems: mode === "needs" ? ["The token of Cloudflare connection Agency lacks Cloudflare Tunnel: Edit. Add it to the token in Cloudflare."] : [],
  };
}

/** The review the tunnel's button opens; confirming changes nothing. */
async function tunnelPreviewApi(req: Request, path: string): Promise<Response | null> {
  if (path !== "/addons/firewall/api/panel-tunnel" || req.method !== "POST") return null;
  const body = await req.clone().json().catch(() => ({})) as Record<string, unknown>;
  if (typeof body.confirm === "string") return null;
  const records = [{ type: "A", content: "203.0.113.10" }, { type: "AAAA", content: "2001:db8::10" }]
    .map((record) => ({ ...record, name: "panel.example.com", proxied: false, ttl: 1, priority: null, comment: null }));
  const warnings = guidePageParams(req).has("plain") ? ["Always Use HTTPS is off for example.com, so the sign-in would answer over plain HTTP too. Turn it on in Cloudflare first."] : [];
  return Response.json({ ok: true, data: { review: body.enabled ? setUpReview("panel.example.com", "Example Agency", records, true, warnings) : removeReview({ hostname: "panel.example.com", records }) } });
}

function previewRoute(url: URL): PanelRoute {
  const route = url.searchParams.get("route");
  return route === "proxied" || route === "direct" ? route : "tunnel";
}

/** What a Panel access choice on the page `page` opened would ask, as root works it out; null when it needs no review or step-up. */
function panelAccessPreviewPlan(page: URLSearchParams, level: PanelLevel) {
  const url = new URL(`http://preview/?${page}`);
  const view = panelGatePreviewState(page.get("gate"), page.get("cf") === "none", previewRoute(url));
  if ("error" in view) return null;
  const state: GateState = {
    on: view.on, level: view.level === "domain" ? "domain" : undefined, domain: view.domain ?? undefined, route: view.route ?? undefined,
    custom: view.domain === view.customDomain, hostname: view.hostname ?? undefined, leftover: view.leftover,
  };
  const here = panelHerePreview(url);
  const plan = "plan" in here ? here.plan : null;
  const after = level === "open" ? 0 : level === "access" ? strength("access", null, true) : plan ? strength("domain", plan.route, plan.custom) : Infinity;
  const locked = view.level === "domain" ? view.domain : view.level === "access" ? view.hostname : null;
  const moved = Boolean(locked) && level !== "open" && (level === "access" ? view.customDomain : plan?.domain) !== locked;
  const weaker = after < strength(view.level, view.route, view.domain === view.customDomain);
  return { view, state, plan, stepUp: weaker || moved };
}

/** The review the Panel access radios open, for the page's ?gate and ?seen; confirming changes nothing. */
async function panelAccessPreviewApi(req: Request, path: string): Promise<Response | null> {
  if (path !== "/addons/firewall/api/panel-gate" || req.method !== "POST") return null;
  const body = await req.clone().json().catch(() => ({})) as Record<string, unknown>;
  const level = body.level as PanelLevel;
  if (typeof body.confirm === "string" || !PANEL_LEVELS.includes(level)) return null;
  const page = guidePageParams(req);
  const found = panelAccessPreviewPlan(page, level);
  if (!found) return null;
  const { view, state, plan } = found;
  const firewalls = firewallPreviewState(new URL(`http://preview/?${page}`));
  const providers = [["Hetzner", firewalls.hetzner], ["netcup", firewalls.netcup]] as const;
  const on = providers.flatMap(([name, provider]) => provider.state === "connected" && provider.roles.web.on ? [name] : []);
  const followers: PanelFollowers = { on, closed: view.on ? on : [] };
  const reply = (data: unknown) => Response.json({ ok: true, data });
  if (level === "open") return reply(view.level === "open" ? { notice: "Panel access is already Open." } : { review: openReview(state, followers) });
  if (level === "access") {
    return reply(view.level === "access" ? { notice: "Cloudflare Access is already on." }
      : { review: accessReview(state, view.customDomain ?? "panel.example.com", ["admin@example.com", "manager@example.org", "site@example.net"], [], followers) });
  }
  if (!plan) return Response.json({ ok: false, error: "Open this page at the panel's domain to choose Only through its domain: only a request that came in through the domain shows that it reaches this panel." }, { status: 400 });
  if (view.level === "domain" && view.domain === plan.domain && view.route === plan.route) return reply({ notice: "Only through its domain is already on." });
  return reply({ review: domainReview(state, plan, view.customDomain ?? undefined, followers) });
}

/** ?edge=unapproved|migration|stale|waiting|reading|error: Firewall's Cloudflare edge defaults states. */
function cloudflareEdgePreviewState(url: URL, connected: boolean): EdgePageView | { error: string } {
  const mode = url.searchParams.get("edge");
  if (mode === "error") return { error: "Cloudflare edge defaults could not be read: file is malformed" };
  if (!connected) {
    return {
      connected: false, defaults: PREVIEW_EDGE_DEFAULTS, approved: false, approvedAt: null,
      needsApproval: false, migrationNote: null, checkedAt: null, waitUntil: 0, zones: [], unread: 0, log: [],
    };
  }
  const unapproved = mode === "unapproved" || mode === "migration";
  const migrationNote = mode === "migration"
    ? "Legacy DNS profiles disagreed on SSL/TLS mode (Full vs Full (strict)), so SSL/TLS was left unchanged. Review and approve your Cloudflare edge defaults here."
    : null;
  const stale = mode === "stale" ? "Agency: Cloudflare: the request timed out" : null;
  const edgeZone = (
    digit: string, zoneName: string, connectionId: string, connectionLabel: string, accountName: string,
    extra: Partial<EdgePageView["zones"][number]> = {},
  ): EdgePageView["zones"][number] => {
    const zoneId = digit.repeat(32);
    return {
      zoneKey: `${connectionId}:${zoneId}`, zoneId, zoneName, zoneStatus: "active",
      connectionId, connectionLabel, accountName,
      current: { ssl: "Full (strict)", alwaysHttps: "On", acmeRule: true, skipIps: ["203.0.113.7"] },
      changes: [], conflicts: [], error: null, status: "synced", managedRules: ["acme", "skip"], ...extra,
    };
  };
  return {
    connected: true,
    defaults: mode === "migration" ? { ...PREVIEW_EDGE_DEFAULTS, ssl: null } : PREVIEW_EDGE_DEFAULTS,
    approved: !unapproved,
    approvedAt: unapproved ? null : previewAt(3 * 1440),
    needsApproval: unapproved,
    migrationNote,
    checkedAt: previewAt(4),
    waitUntil: mode === "waiting" ? Date.now() + 4 * 60_000 : 0,
    unread: mode === "reading" ? 245 : 0,
    zones: unapproved ? [
      edgeZone("1", "example.com", "cf-1", "Agency", "Example Agency", {
        current: { ssl: "Full", alwaysHttps: "Off", acmeRule: false },
        changes: [
          { action: "update", subject: "SSL/TLS mode", detail: "Full (strict)", before: "Full" },
          { action: "update", subject: "Always Use HTTPS", detail: "On", before: "Off" },
          { action: "create", subject: "Full SSL for Let's Encrypt", detail: "Full SSL for /.well-known/acme-challenge/" },
        ],
        status: "pending", managedRules: [],
      }),
      edgeZone("2", "church.example", "cf-2", "Church", "Church account"),
    ] : [
      edgeZone("1", "example.com", "cf-1", "Agency", "Example Agency"),
      edgeZone("2", "shop.example.org", "cf-1", "Agency", "Clients", {
        current: { ssl: "Full (strict)", alwaysHttps: "On", acmeRule: false, skipIps: ["198.51.100.4", "203.0.113.7"] },
        changes: [{
          action: "update", subject: "WAF skip rule", detail: "Skip Super Bot Fight Mode and managed rules for 203.0.113.7",
          before: "Skip for 198.51.100.4, 203.0.113.7", destructive: true, reason: "Removes 198.51.100.4 from the WAF skip rule",
        }],
        status: "needs_review", managedRules: ["skip"], error: stale,
      }),
      ...["blog.example.org", "client-one.example", "client-two.example"].map((name, index) => edgeZone(String(index + 5), name, "cf-1", "Agency", "Clients", {
        changes: [{
          action: "update", subject: "SSL/TLS mode", detail: "Full", before: "Full (strict)", destructive: true, reason: "Lowers SSL/TLS from Full (strict) to Full",
        }],
        status: "needs_review", error: stale,
      })),
      edgeZone("3", "legacy.example.net", "cf-2", "Church", "Church account", {
        current: { ssl: "Full (strict)", alwaysHttps: "On", acmeRule: false },
        conflicts: ["Conflicting Cloudflare rule (“Custom ACME override”) overlaps with Full SSL for Let's Encrypt; resolve it in Cloudflare first."],
        status: "conflict", managedRules: [], error: stale && stale.replace("Agency", "Church"),
      }),
      edgeZone("4", "fresh-client.example", "cf-1", "Agency", "Example Agency", { zoneStatus: "pending", ...(stale ? { status: "error" as const, error: stale } : {}) }),
    ],
    log: unapproved ? [] : [
      { at: previewAt(12), cause: "New zone", zone: "fresh-client.example", action: "update", subject: "SSL/TLS mode", detail: "Full (strict)", before: "Full" },
      { at: previewAt(12), cause: "New zone", zone: "fresh-client.example", action: "create", subject: "Full SSL for Let's Encrypt", detail: "Full SSL for /.well-known/acme-challenge/" },
      { at: previewAt(3 * 1440), cause: "Approved defaults", zone: "example.com", action: "update", subject: "Always Use HTTPS", detail: "On", before: "Off" },
    ],
  };
}

/** ?sites=all|none|mixed, ?auto=off, ?visitorip=off, ?cf=none, ?edge=unapproved|migration|stale|waiting|reading|error, ?many (search and filter), ?protocols=off and ?noudp cover the states the controls describe. */
function firewallPreviewState(url: URL) {
  const all = url.searchParams.get("sites");
  const sites = [...cloudflareSites, ...(url.searchParams.has("many") ? cloudflareMoreSites : [])].map((site) => all === "all"
    ? { ...site, enabled: true }
    : all === "none" ? { ...site, enabled: false } : site);
  const noCf = url.searchParams.get("cf") === "none";
  const previewEdge = { ...DEFAULT_EDGE_DEFAULTS, skipFirewallIps: ["203.0.113.7"] };
  const gateOn = ["on", "drift", "domain", "domain-drift"].includes(url.searchParams.get("gate") ?? "");
  return {
    autoEnableNewSites: url.searchParams.get("auto") !== "off",
    sites: url.searchParams.has("empty") ? [] : sites,
    visitorIp: { enabled: url.searchParams.get("visitorip") !== "off", applied: url.searchParams.get("visitorip") !== "off", problem: "" },
    forgeable: url.searchParams.has("forgeable"),
    protocols: {
      available: true, enabled: url.searchParams.get("protocols") !== "off",
      protocols: { 9: "udp" as const, 10: "udp" as const, 11: "both" as const }, udpPorts: url.searchParams.has("noudp") ? [] : ["53", "51820"], closed: [],
    },
    hetzner: hetznerPreviewState(url.searchParams.has("netcup") && !url.searchParams.has("hetzner") ? "absent" : url.searchParams.get("hetzner"), gateOn),
    netcup: netcupPreviewState(url.searchParams.get("netcup"), gateOn),
    panelGate: panelGateWithHere(panelGatePreviewState(url.searchParams.get("gate"), noCf, previewRoute(url)), url),
    cloudflareEdge: cloudflareEdgePreviewState(url, !noCf),
    cloudflare: {
      connections: noCf ? [] : [
        {
          id: "cf-1", label: "Agency", active: true, status: "active",
          accounts: [{ id: "a".repeat(32), name: "Example Agency" }, { id: "b".repeat(32), name: "Clients" }],
          zones: 4, error: null, hasToken: true,
          access: dnsAccessView({ token: DNS_PREVIEW_TOKENS.agency }, previewEdge, { includeDns: false, includeEdge: true, requirePanelGate: ["on", "drift"].includes(url.searchParams.get("gate") ?? "") }),
        },
        {
          id: "cf-2", label: "Church", active: true, status: "active",
          accounts: [{ id: "c".repeat(32), name: "Church account" }],
          zones: 1, error: null, hasToken: true,
          access: dnsAccessView({ token: DNS_PREVIEW_TOKENS.church }, previewEdge, { includeDns: false, includeEdge: true }),
        },
      ],
      templates: cloudflareTokenTemplates(),
      tokenScopes: tokenScopePicks("edge", { enabled: () => false }),
      serverIps: ["203.0.113.10", "2001:db8::10"],
    },
  };
}

/**
 * PHP sites with a pool file, in the three states the page distinguishes: in a
 * category, in none, and in one but since overwritten -- which is what a PHP
 * version change leaves behind.
 */
const phpPoolSites: PoolSiteState[] = [
  {
    domain: "www.example.com", siteUser: "example", type: "php", phpVersion: "8.3",
    memoryLimitMb: 256, poolFile: "/etc/php/8.3/fpm/pool.d/www.example.com.conf",
    current: { ...PRESET_CATEGORIES[1]!.profile },
    categoryId: "standard", categoryName: "Standard",
    drifted: false,
  },
  {
    domain: "shop.example.com", siteUser: "shop", type: "php", phpVersion: "8.2",
    memoryLimitMb: 256, poolFile: "/etc/php/8.2/fpm/pool.d/shop.example.com.conf",
    current: { ...PRESET_CATEGORIES[2]!.profile },
    categoryId: "pro", categoryName: "Pro",
    drifted: false,
  },
  {
    domain: "blog.example.com", siteUser: "blog", type: "php", phpVersion: "8.3",
    memoryLimitMb: 256, poolFile: "/etc/php/8.3/fpm/pool.d/blog.example.com.conf",
    current: { ...STOCK_PROFILE },
    categoryId: null, categoryName: null,
    drifted: false,
  },
  {
    domain: "a-rather-long-customer-hostname.staging.example.com", siteUser: "longname", type: "php", phpVersion: "8.1",
    memoryLimitMb: 256, poolFile: "/etc/php/8.1/fpm/pool.d/a-rather-long-customer-hostname.staging.example.com.conf",
    current: { ...STOCK_PROFILE },
    categoryId: "lite", categoryName: "Lite",
    drifted: true,
  },
];

const phpMorePoolSites: PoolSiteState[] = ["news", "docs", "store", "events"].map((name, index) => ({
  domain: `${name}.example.org`, siteUser: name, type: "php", phpVersion: index % 2 ? "8.2" : "8.3",
  memoryLimitMb: 256, poolFile: `/etc/php/8.3/fpm/pool.d/${name}.example.org.conf`,
  current: { ...PRESET_CATEGORIES[index % 2]!.profile },
  categoryId: PRESET_CATEGORIES[index % 2]!.id, categoryName: PRESET_CATEGORIES[index % 2]!.name,
  drifted: false,
}));

/** Sites without PHP, which can be in a category for its storage. */
const storageSites: PoolSiteState[] = [["api.example.com", "nodejs"], ["docs.example.com", "static"]].map(([domain, type]) => ({
  domain: domain!, siteUser: domain!.split(".")[0]!, type: type!, phpVersion: "", memoryLimitMb: null, poolFile: "", current: null, categoryId: "lite", categoryName: "Lite", drifted: false,
}));

const PREVIEW_STORAGE = ["counting", "review", "on", "near", "full", "blocked", "open", "problem", "recount", "unsupported", "failed"] as const;

/** ?storage= draws the storage limits: counting, review, on, near, full, blocked, open, problem, recount, unsupported or failed. */
function storagePreview(state: string, sites: PoolSiteState[], categories = PRESET_CATEGORIES): StorageView {
  const view: StorageView = { stage: "off", problems: [], job: null, recounting: false, over: [], sites: {} };
  if (!(PREVIEW_STORAGE as readonly string[]).includes(state)) return view;
  if (state === "unsupported") return { ...view, unsupported: "They need ext4, or XFS mounted with user quotas. /home is on btrfs." };
  if (state === "failed") return { ...view, failure: "quotas could not be switched on: the disk is full" };
  const job = { id: "20261229T010203Z-a1b2c3", state: "running", step: "Counting 2 of 5: shop.example.com", error: "", createdAt: "", startedAt: "", finishedAt: "", completed: 1, total: 5, site: "shop.example.com" };
  if (state === "counting") return { ...view, stage: "counting", job };
  const uses: [files: number, databases: number][] = [[2.7, 0.4], [6.4, 0.9], [1.9, 0.3], [2.1, 0.2], [0.05, 0], [1.4, 0]];
  const open = state === "open";
  const worst = ["on", "near", "full", "blocked", "review"].indexOf(open ? "blocked" : state);
  view.stage = state === "review" ? "review" : "on";
  view.sites = Object.fromEntries(sites.map((site, index) => {
    const limit = categories.find((category) => category.id === site.categoryId)?.storage ?? 0;
    const [files, databases] = !limit || index > 1 || worst < 1 ? uses[index % uses.length]!
      : index === 1 ? [limit * 0.8, limit * 0.045] : [[0.27, 0.04], [0.9, 0.1], [0.95, 0.2], [1.1, 0.08]][Math.min(worst, 4) - 1]!.map((share) => share * limit) as [number, number];
    const share = limit ? (files + databases) / limit : 0;
    return [site.domain, { files: files * GB, databases: databases * GB, limit: limit * GB, level: share >= 0.999 ? "full" : share >= 0.8 ? "near" : "ok", blocked: worst === 3 && share > 1.1, ...open && share > 1.1 ? { open: "shop has rights to all databases" } : {} }];
  }));
  if (open) view.problems = [`${sites[0]?.domain} is far over the limit, but new data can still be added: shop has rights to all databases.`];
  if (state === "problem") {
    view.problems = ["Databases are only counted now, not blocked or unblocked. MySQL did not answer: Connection refused"];
    const last = sites.at(-1);
    if (last) Object.assign(view.sites[last.domain]!, { files: null, problem: "its files are not on the disk that holds /home" });
    if (sites[0]) view.sites[sites[0].domain]!.problem = "the size of its databases could not be read";
  }
  if (state === "recount") {
    Object.assign(view, { recounting: true, job });
    for (const site of Object.values(view.sites)) site.files = null;
  }
  if (state === "review") {
    view.over = Object.entries(view.sites).filter(([, { level }]) => level === "full")
      .map(([domain, { files, databases, limit }]) => ({ domain, used: files! + databases!, limit, text: usedText(files! + databases!, limit) }));
  }
  return view;
}

/** ?default=off leaves new sites uncategorised; ?empty= drops the fleet; ?many shows search and filter; ?storage= the storage limits. */
function resourceLimitsPreviewState(url: URL): ResourceLimitsState {
  const storage = url.searchParams.get("storage");
  const sites = url.searchParams.has("empty") ? [] : [...phpPoolSites, ...url.searchParams.has("many") ? phpMorePoolSites : [], ...storage ? storageSites : []];
  return {
    memory: memoryPreviewState(url),
    categories: url.searchParams.has("no-categories") ? [] : PRESET_CATEGORIES,
    defaultCategoryId: url.searchParams.get("default") === "off" ? null : "standard",
    sites, storage: storagePreview(storage ?? "", sites),
  };
}

let panelPhpChoice: string | null = null;

let systemTweaksPreview: SystemTweaksState | null = null;

/** ?dark draws a page in the panel's dark theme, from the cookie the panel's own switch sets. */
// Step-up: the preview's first switch-off in five minutes asks for the prompt,
// which takes any code. ?step-up opens it on load, =error with a refusal
// shown, =keys with the passkey button the preview's IP address hides.
let previewStepUpUntil = 0;
const PREVIEW_WEAKENING = new Set([
  ...Object.entries(SYSTEM_TWEAKS_VERBS).flatMap(([verb, declared]) => "stepUp" in declared && declared.stepUp !== "older" && declared.stepUp !== "change" ? [`/addons/system-tweaks/api/${verb.slice(4)}`] : []),
  "/addons/firewall/api/visitor-ip", "/addons/firewall/api/panel-gate", "/addons/firewall/api/hetzner/switch", "/addons/firewall/api/netcup/switch",
  "/addons/firewall/api/sites", "/addons/firewall/api/policy",
]);

async function stepUpPreview(req: Request, url: URL): Promise<Response | null> {
  if (req.method !== "POST") return null;
  if (url.pathname === "/addons/api/step-up/options") {
    // `?step-up=code` offers no passkey, `?step-up=keys-only` takes no code.
    const state = refererUrl(req, url).searchParams.get("step-up");
    return Response.json({ ok: true, data: { challenge: "preview", keys: state === "code" ? [] : ["preview"], ...state === "keys-only" ? { code: false } : {} } });
  }
  if (url.pathname === "/addons/api/step-up/verify") {
    previewStepUpUntil = Date.now() + STEP_UP_TTL_MS;
    return Response.json({ ok: true, data: { until: previewStepUpUntil } });
  }
  if (!PREVIEW_WEAKENING.has(url.pathname) || Date.now() < previewStepUpUntil) return null;
  const body = await req.clone().json().catch(() => ({})) as Record<string, unknown>;
  if (url.pathname === "/addons/system-tweaks/api/updates" ? weakens("system-tweaks", "set-updates", [], JSON.stringify(body)) === "no"
    : url.pathname === "/addons/firewall/api/panel-gate" ? !panelAccessPreviewPlan(guidePageParams(req), body.level as PanelLevel)?.stepUp
    : !Object.values(body).includes(false)) return null;
  return Response.json({ ok: false, error: STEP_UP_PROMPT, data: { stepUp: true } }, { status: 400 });
}

function previewTheme(html: string, url: URL): string {
  const stepUp = url.searchParams.get("step-up");
  if (stepUp !== null) {
    const extra = stepUp === "error" ? "document.getElementById('clp-step-up-error').textContent='Invalid code. Try the next code.';" : "";
    html = onDomReady(html, `clpStepUp().catch(function(){});${extra}`);
  }
  const open = url.searchParams.get("open");
  if (open) {
    html = onDomReady(html, `${JSON.stringify(open.split(","))}.forEach(function(id){const d=document.getElementById(id);if(d)d.open=true})`);
  }
  if (url.searchParams.get("select") === "all") {
    html = html.replace("</body>", () => `<script>addEventListener("load",function(){setTimeout(function(){CLP_ROOT.querySelectorAll(".site-checkbox").forEach(function(b){b.checked=true});if(typeof setPicking==="function")setPicking(true);else paintFleetSelection()},0)})</script></body>`);
  }
  return url.searchParams.has("dark") ? html.replace("<head>", "<head><script>document.cookie='theme=dark; Path=/'</script>") : html;
}

/**
 * ?updates=missing|outside|off|on picks how unattended-upgrades stands,
 * ?guard=off shows the upload-progress mitigation opted out, ?realip=off leaves
 * X-Real-IP trusted from any address, ?vhost=off leaves panel input unchecked,
 * and ?injected lists stored settings the guard would refuse. ?reboot switches
 * automatic reboot on, ?at=03:30 sets its time, and ?overdue dates the required
 * reboot weeks back. ?fail2ban=missing shows fail2ban not installed, ?bans=0 no
 * blocked addresses, and ?nodomain no custom domain. ?db=open|unknown|local|pending
 * picks where MySQL listens (firewalled by default), ?dbremote shows a client
 * connected from elsewhere and ?dbroot root's default password. ?locked shows
 * root's lock, and ?locked=damaged a lock file that cannot be trusted. ?drift
 * and ?drift=off show a server that disagrees with its switches.
 */
function databasePreviewState(url: URL): Exclude<SystemTweaksState["database"], { error: string }> {
  const db = url.searchParams.get("db");
  return {
    running: true,
    exposed: db === "local" ? [] : ["*:3306", "*:33060"],
    loopback: db === "local" || db === "pending",
    fileInPlace: db === "local" || db === "pending",
    firewall: db === "open" ? { state: "off", openTo: [] }
      : db === "unknown" ? { state: "unknown", openTo: [], reason: `the loaded rule "INPUT -p tcp -j NFQUEUE" goes to NFQUEUE` }
      : { state: "on", openTo: [] },
    remoteClients: url.searchParams.has("dbremote") ? ["203.0.113.24"] : [],
    defaultPassword: url.searchParams.has("dbroot") ? [{ from: "loopback", password: "root" }] : [],
  };
}

/** `?memory=on`, `pending`, `off` (the default, with protection on), `drift` (nothing in place), `missing` (neither service) or `error`; `?profile=` and `?ram=` in MB. */
function memoryPreviewState(url: URL, settings?: MemorySettings): ResourceLimitsState["memory"] {
  const mode = url.searchParams.get("memory") ?? "off";
  const profile = (MEMORY_PROFILES as readonly string[]).includes(url.searchParams.get("profile") ?? "") ? url.searchParams.get("profile") as MemoryProfile : "balanced";
  if (mode === "error" && !settings) return { error: "the resource limits settings file is not a trusted regular file" };
  const drift = mode === "drift" && !settings;
  const installed = mode !== "missing";
  const sized = mode !== "off" && installed;
  const chosen = settings ?? { profile, mysql: sized, redis: sized, oom: true };
  const plan = memoryPlan(Number(url.searchParams.get("ram")) || 3819, chosen.profile);
  return {
    settings: chosen,
    plan,
    mysql: { installed, inPlace: chosen.mysql && !drift, pending: chosen.mysql && mode === "pending" },
    redis: {
      installed, maxmemoryMb: chosen.redis ? plan.redisMb : 0, policy: chosen.redis ? "allkeys-lru" : "noeviction",
      usedMb: 212, capped: chosen.redis && !drift, problem: drift ? "Redis has a password in redis.conf, so Resource Limits leaves it alone." : "",
    },
    oom: { inPlace: chosen.oom && !drift },
    varnishMb: 512,
    memcachedMb: 64,
  };
}

/** ?mail=none is before the first test, =failed an email that was refused, =relayoff with SMTP Relay off, =unread accounts that cannot be read. */
function accountMailPreviewState(url: URL): SystemTweaksState["accountMail"] {
  const mode = url.searchParams.get("mail");
  const now = Date.now();
  const hours = (count: number) => now - count * 3_600_000;
  const failed = mode === "failed";
  return {
    password: true, twoFactor: true, admins: true, signIns: false, from: mode === "none" ? "" : "security@example.com",
    profileId: mode === "none" || mode === "relayoff" ? null : "postmark", profiles: mode === "relayoff" ? [] : [{ id: "postmark", name: "Postmark" }, { id: "agency", name: "Agency mailbox" }],
    ...mode === "relayoff" && { relayOff: true as const }, testTo: { admin: "anna@example.com" }, running: mode !== "none", leftover: false, problem: mode === "unread" ? "no such table: user" : "",
    mail: mode === "none" ? [] : [
      ...failed ? [{ title: "Password changed: leo", to: "leo@example.net", at: hours(2), state: "failed" as const, detail: "host mx.example.net[203.0.113.25] said: 550 5.1.1 User unknown (in reply to RCPT TO command)" }] : [],
      { title: "New administrator: mike", to: "anna@example.com", at: hours(49), state: "sent", detail: "" },
      { title: "2FA turned off: leo", to: "leo@example.net", at: hours(120), state: "sent", detail: "" },
      { title: "Test", to: "anna@example.com", at: hours(200), state: "sent", detail: "" },
    ],
  };
}

/** ?drift is a server that disagrees with its switches or cannot be read, and =off the same with them off. */
function systemTweaksPreviewDrift(state: SystemTweaksState, enabled: boolean): SystemTweaksState {
  const wrong = { enabled, active: false, leftover: true as const };
  return {
    ...state,
    updates: { ...state.updates, installed: true, enabled: false, managed: true, overriddenBy: "99local" },
    panelPhp: { ...panelPhpPreviewStatus(new URL("http://preview/?off")), wanted: "8.4", failure: { php: "8.4", release: "8.4.25-1", at: new Date(Date.now() - 7_200_000).toISOString(), error: "the login page answered 502; the previous configuration was put back" } },
    uploadProgress: { guard: enabled, fpms: state.uploadProgress.fpms.map((row, index) => index ? { ...row, poolsOn: [], setBy: "clp-addons" } : { ...row, setBy: "default", enabled: true }) },
    realIp: { blockForged: enabled, trustsAnyAddress: true, problem: "refusing /etc/nginx/nginx.conf: it is writable by others" },
    phpMyAdmin: { ...wrong, problem: "" },
    panelCert: { ...panelCertPreviewStatus("shared"), replace: enabled },
    vhostGuard: { ...state.vhostGuard, ...wrong, stored: { error: "the panel database is not readable" } },
    phpPools: { ...wrong, problem: "" },
    fileManagerGuard: { ...wrong, ...(enabled && { outdated: true as const }) },
    clpctlGuard: { enabled, active: false, applicable: true, wrapper: "ours", reason: "the saved copy of CloudPanel's original wrapper is missing or unrecognised" },
    telemetry: { enabled, agent: true, blocked: false, problem: "systemd-run failed" },
    motd: { enabled, script: false, banner: false },
    loginJails: { ...(state.loginJails as Exclude<SystemTweaksState["loginJails"], { error: string }>), panel: enabled, ssh: enabled, jailsUnknown: "fail2ban did not say which jails it runs: Failed to access socket path" },
    backupCompression: { ...state.backupCompression, enabled, supported: false, active: false, problem: "CloudPanel's code for running tar has changed; compression is paused" },
  };
}

function systemTweaksPreviewState(url: URL): SystemTweaksState {
  if (systemTweaksPreview) return systemTweaksPreview;
  const drift = url.searchParams.get("drift");
  if (drift !== null) {
    const plain = new URL(url);
    plain.searchParams.delete("drift");
    return systemTweaksPreviewDrift(systemTweaksPreviewState(plain), drift !== "off");
  }
  const mode = url.searchParams.get("updates") ?? "outside";
  const scheduleParam = url.searchParams.get("schedule");
  const schedule: UpdateSchedule = validUpdateSchedule(scheduleParam) ? scheduleParam : "hourly";
  const guard = url.searchParams.get("guard") !== "off";
  const managed = mode === "on";
  const enabled = mode === "on" || mode === "outside";
  const php = ["7.4", "8.1", "8.2", "8.3", "8.4"];
  return {
    settings: { enabled: managed, schedule, nginx: true, database: false, panel: false, reboot: url.searchParams.has("reboot"), rebootTime: url.searchParams.get("at") ?? "now" },
    updates: {
      installed: mode !== "missing",
      version: mode === "missing" ? "" : "2.9.1+nmu3",
      distro: { id: "Debian", codename: "bookworm" },
      managed,
      enabled,
      outsideSource: mode === "outside" ? "20auto-upgrades" : "",
      overriddenBy: "",
      listsUpdated: enabled,
      reboot: url.searchParams.has("reboot"),
      rebootTime: url.searchParams.get("at") ?? "",
      rebootWithUsers: true,
      timezone: "Europe/Berlin",
      timer: { state: "enabled", next: "Sat 2026-10-24 06:32:16 UTC" },
      coverage: [
        { name: "CloudPanel PHP", detail: php.join(", "), covered: managed ? "all" : "none" },
        { name: "Nginx", detail: "nginx", covered: managed ? "all" : "none" },
        { name: "CloudPanel", detail: "main", covered: "none" },
        { name: "MySQL", detail: "percona-server-server-8.0", covered: "none" },
        { name: "Varnish", detail: "varnish-7", covered: "none" },
        { name: "ProFTPD", detail: "proftpd", covered: "none" },
        { name: "Debian bookworm-security", detail: "main, contrib, non-free", covered: "all" },
        { name: "Debian bookworm", detail: "main, contrib, non-free, non-free-firmware", covered: "all" },
        { name: "Debian bookworm-updates", detail: "main", covered: "none" },
      ],
      lastRun: url.searchParams.has("failed") ? { at: "2026-10-23 16:11:29", outcome: "failed", packages: [], message: "An error occurred: 404 Not Found [IP: 2001:db8::1 443]\nThe URI https://packages.example.test/php8.2-bcmath.deb failed to download, aborting" } : enabled ? { at: "2026-10-23 06:41:09", outcome: "upgraded", packages: ["php8.3-fpm", "php8.3-cli"], message: "" } : null,
      rebootRequired: { since: url.searchParams.has("overdue") ? "2026-10-02T06:41:09Z" : "2026-10-20T06:41:09Z", packages: ["linux-image-6.1.0-53-amd64"] },
    },
    panelPhp: panelPhpPreviewStatus(url),
    realIp: { blockForged: url.searchParams.get("realip") !== "off", trustsAnyAddress: url.searchParams.get("realip") === "off", problem: "" },
    phpMyAdmin: { enabled: url.searchParams.get("pma") !== "off", active: url.searchParams.get("pma") !== "off", problem: "" },
    panelCert: panelCertPreviewStatus(url.searchParams.get("cert")),
    loginJails: {
      panel: true, ssh: false, service: "active", running: ["clp-addons-panel", "clp-addons-domain"], panelLog: true, problem: "",
      customDomain: url.searchParams.has("nodomain") ? null : { name: "panel.example.com", logged: true, supported: true },
      missing: url.searchParams.get("fail2ban") === "missing" ? ["fail2ban", "python3-systemd"] : [],
      bans: url.searchParams.get("bans") === "0" ? [] : [
        { jail: "clp-addons-panel", ip: "203.0.113.45", until: "2026-10-24 07:41:09" },
        { jail: "clp-addons-domain", ip: "2001:db8:4::17", until: "2026-10-24 07:52:30" },
      ],
      sshd: { password: true, keyboard: false, rootLogin: "yes" },
    },
    backupCompression: {
      enabled: url.searchParams.get("compression") === "zstd", active: url.searchParams.get("compression") === "zstd",
      level: 3, threads: 1, supported: true, installed: true, problem: "",
    },
    database: databasePreviewState(url),
    vhostGuard: {
      enabled: url.searchParams.get("vhost") !== "off", active: url.searchParams.get("vhost") !== "off",
      stored: url.searchParams.has("injected") ? [{ domain: "shop.example.com", field: "Root Directory" }, { domain: "blog.example.com", field: "Varnish server" }] : [],
      homeLogs: url.searchParams.has("homelogs") ? ["shop.example.com"] : [],
      ownLogrotate: url.searchParams.has("homelogs") ? ["blog.example.com"] : [],
    },
    phpPools: { enabled: url.searchParams.get("pools") !== "off", active: url.searchParams.get("pools") !== "off", problem: "" },
    fileManagerGuard: { enabled: url.searchParams.get("fm") !== "off", active: url.searchParams.get("fm") !== "off" },
    clpctlGuard: url.searchParams.get("clpctl") === "off"
      ? { enabled: false, active: false, applicable: true, wrapper: "known-original" }
      : url.searchParams.get("clpctl") === "paused"
        ? { enabled: true, active: false, applicable: false, wrapper: "unknown", reason: "/usr/bin/clpctlWrapper is not a CloudPanel wrapper this version was built against, so it is left in place" }
        : { enabled: true, active: true, applicable: true, wrapper: "ours" },
    telemetry: { enabled: url.searchParams.get("telemetry") !== "off", agent: true, blocked: url.searchParams.get("telemetry") !== "off", problem: "" },
    accountMail: accountMailPreviewState(url),
    motd: { enabled: url.searchParams.get("motd") !== "off", script: url.searchParams.get("motd") !== "off", banner: url.searchParams.get("motd") === "off" },
    uploadProgress: {
      guard,
      fpms: [...php.map((version) => ({
        label: `PHP ${version}`, version, enabled: !guard && version !== "7.4",
        setBy: (guard ? "clp-addons" : version === "7.4" ? "config" : "default") as "clp-addons" | "config" | "default",
        source: guard ? `/etc/php/${version}/fpm/conf.d/99-clp-addons-upload-progress.ini` : version === "7.4" ? "/etc/php/7.4/fpm/php.ini" : "",
        offWithoutGuard: version === "7.4", poolsOn: version === "8.2" ? ["legacy.example.com"] : [],
      })), {
        label: "CloudPanel (PHP 8.4)", version: "8.4", enabled: !guard, setBy: guard ? "clp-addons" : "default",
        source: guard ? "/etc/php/8.4/fpm/conf.d/99-clp-addons-upload-progress.ini" : "", offWithoutGuard: false, poolsOn: [],
      }],
    },
  };
}

/** `?cert=shared`, `own` or `domain`; generated otherwise. */
function panelCertPreviewStatus(kind: string | null): SystemTweaksState["panelCert"] {
  if (kind === "shared") return { kind: "shared", replace: false, subject: "CN=cloudpanel.clp", expires: "2020-10-13T13:34:38.000Z" };
  if (kind === "own") return { kind: "own", replace: true, subject: "CN=panel.example.com", expires: "2027-01-20T23:44:08.000Z" };
  return {
    kind: "generated", replace: true, subject: "CN=panel", names: ["panel", "203.0.113.10", "2001:DB8:0:0:0:0:0:10"],
    expires: "2029-01-12T11:13:22.000Z", fingerprint: "B3:8F:1F:49:FF:E3:47:F6:85:15:A5:BF:F8:89:A6:B6:B5:C8:34:4A:1C:89:4D:E6:1F:03:8A:C6:A5:7D:99:5D",
    ...(kind === "domain" ? { customDomain: "panel.example.com" } : {}),
  };
}

/** `?fail=instatic` turns it down, as an addon whose service did not start is. */
let previewAddonFails: string | null = null;

function switchPreviewJob(kind: string, states: [name: string, state: AddonProgress["state"], error?: string][], over: Partial<ManagerJobView> = {}): ManagerJobView {
  const addons = states.map(([name, state, error = ""]) => ({ name, state, title: ADDONS[name]!.title, error }));
  return {
    id: "20261021T120000Z-" + (++previewJobNumber).toString(16).padStart(6, "0"), kind, addon: addons.length === 1 ? addons[0]!.name : "",
    state: "running", step: "", error: addons.map((item) => item.error).filter(Boolean).join(" "), createdAt: "", startedAt: "", finishedAt: "", addons, ...over,
  };
}

/** One addon after another, slowly enough to watch. */
function switchPreviewStream(job: ManagerJobView): Response {
  const addons = job.addons!;
  let timer: ReturnType<typeof setTimeout>;
  const stream = new ReadableStream({
    start(controller) {
      const lines: string[] = [];
      const send = () => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ job, log: lines.join("\n") })}\n\n`));
      const step = () => {
        const now = addons.find((item) => item.state === "running");
        if (now) {
          const fails = now.name === previewAddonFails;
          now.state = fails ? "failed" : "done";
          if (fails) now.error = "Docker did not start: docker.service failed with exit code 1.";
          else previewEnabled = [...(previewEnabled ?? []).filter((name) => name !== now.name), ...(job.kind === "enable" ? [now.name] : [])];
          lines.push(`${now.name} ${fails ? "failed" : `${job.kind}d`}`);
        }
        const next = addons.find((item) => item.state === "queued");
        if (next) next.state = "running";
        else {
          const failed = addons.filter((item) => item.state === "failed");
          job.state = !failed.length ? "done" : failed.length < addons.length ? "partial" : "failed";
          job.error = failed.map((item) => item.error).join(" ");
        }
        send();
        if (next) timer = setTimeout(step, 700);
        else controller.close();
      };
      send();
      if (job.state === "running") timer = setTimeout(step, 700);
      else controller.close();
    },
    cancel() { clearTimeout(timer); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

/** `?state=` on the Addons page: a job that stands still for a picture. */
function addonsPagePreviewJob(state: string | null): ManagerJobView | null {
  const at = { id: STILL_JOB, createdAt: "2026-09-10T09:30:00Z", startedAt: "2026-09-10T09:30:01Z" };
  const reason = "docker is not active; install and start it before enabling stager";
  switch (state) {
    case "queued":
    case "running": return switchPreviewJob("enable", [["stager", state]], { ...at, state, step: "enabling stager" });
    case "failed": return switchPreviewJob("enable", [["stager", state, reason]], { ...at, state, step: "enabling stager",
      warnings: ["PHP upload-progress guard not reconciled, repair will retry: php8.3-fpm did not reload"] });
    case "several": return switchPreviewJob("enable", [["redirects", "done"], ["smtp", "running"], ["wp-tools", "queued"]], at);
    case "partial": return switchPreviewJob("enable", [["redirects", "done"], ["stager", "failed", reason]], { ...at, state });
    case "warned": return switchPreviewJob("disable", [["firewall", "done"]], { ...at, state: "done", finishedAt: "2026-09-10T09:30:09Z",
      warnings: ["The Cloudflare Tunnel for panel.example.com keeps running as clp-addons-panel-tunnel.service; to remove it, enable Firewall and remove it under Panel access."] });
    default: return null;
  }
}

function previewLock(url: URL): LockState {
  return url.searchParams.get("locked") === "damaged" ? "damaged" : url.searchParams.has("locked") ? "locked" : "unlocked";
}

function systemTweaksPreviewMutation(path: string, source: URL, body: Record<string, any>): Response | null {
  if (!path.startsWith("/addons/system-tweaks/api/")) return null;
  const state = structuredClone(systemTweaksPreviewState(source));
  if (path.endsWith("/install-updates")) {
    state.updates.installed = true;
    state.updates.version = "2.9.1+nmu3";
  } else if (path.endsWith("/vhost-guard")) {
    state.vhostGuard = { ...state.vhostGuard, enabled: body.enabled === true, active: body.enabled === true };
  } else if (path.endsWith("/phpmyadmin")) {
    state.phpMyAdmin = { enabled: body.enabled === true, active: body.enabled === true, problem: "" };
  } else if (path.endsWith("/file-manager-guard")) {
    state.fileManagerGuard = { enabled: body.enabled === true, active: body.enabled === true };
  } else if (path.endsWith("/panel-cert")) {
    state.panelCert = { ...(body.enabled === true ? panelCertPreviewStatus(null) : state.panelCert), replace: body.enabled === true };
  } else if (path.endsWith("/database-loopback")) {
    if (!("error" in state.database)) {
      state.database = { ...state.database, loopback: body.enabled === true, fileInPlace: body.enabled === true, exposed: body.enabled === true ? [] : ["*:3306", "*:33060"] };
    }

  } else if (path.endsWith("/backup-compression")) {
    state.backupCompression = { ...state.backupCompression, enabled: body.enabled === true, active: body.enabled === true, level: body.level, threads: body.threads };
  } else if (path.endsWith("/clpctl-guard")) {
    state.clpctlGuard = body.enabled === true
      ? { enabled: true, active: true, applicable: true, wrapper: "ours" }
      : { enabled: false, active: false, applicable: true, wrapper: "known-original" };
  } else if (path.endsWith("/telemetry")) {
    state.telemetry = { enabled: body.enabled === true, agent: true, blocked: body.enabled === true, problem: "" };
  } else if (path.endsWith("/account-mail")) {
    Object.assign(state.accountMail, body);
  } else if (path.endsWith("/account-mail-sender")) {
    if (String(body.from).endsWith(".invalid")) {
      return Response.json({ ok: false, error: "The test was refused, so nothing was saved: Host or domain name not found" }, { status: 400 });
    }
    Object.assign(state.accountMail, { from: body.from, profileId: body.profileId, running: true });
    state.accountMail.mail.unshift({ title: "Test", to: "anna@example.com", at: Date.now(), state: "sent", detail: "" });
  } else if (path.endsWith("/motd")) {
    state.motd = { enabled: body.enabled === true, script: body.enabled === true, banner: body.enabled !== true };
  } else if (path.endsWith("/real-ip")) {
    state.realIp = { blockForged: body.enabled === true, trustsAnyAddress: body.enabled !== true, problem: "" };
  } else if (path.endsWith("/login-jails") && !("error" in state.loginJails)) {
    const jails = state.loginJails as Exclude<SystemTweaksState["loginJails"], { error: string }>;
    Object.assign(jails, body);
    jails.running = [...(jails.panel ? ["clp-addons-panel", "clp-addons-domain"] : []), ...(jails.ssh ? ["sshd"] : [])];
    jails.bans = jails.bans.filter((ban) => jails.running.includes(ban.jail));
  } else if (path.endsWith("/unban") && !("error" in state.loginJails)) {
    const jails = state.loginJails as Exclude<SystemTweaksState["loginJails"], { error: string }>;
    jails.bans = jails.bans.filter((ban) => ban.ip !== body.ip);
  } else if (path.endsWith("/install-fail2ban") && !("error" in state.loginJails)) {
    (state.loginJails as { missing: string[] }).missing = [];
  } else if (path.endsWith("/lock-settings")) {
    // Every Hardening and Failed logins switch on, as the verb does, and the answer is the locked page.
    for (const setting of ["vhost-guard", "phpmyadmin", "file-manager-guard", "panel-cert", "database-loopback", "clpctl-guard", "telemetry", "real-ip", "upload-guard"]) {
      systemTweaksPreviewMutation(`/addons/system-tweaks/api/${setting}`, source, { enabled: true });
      Object.assign(state, systemTweaksPreview);
    }
    systemTweaksPreviewMutation("/addons/system-tweaks/api/login-jails", source, { panel: true, ssh: true });
    Object.assign(state, systemTweaksPreview);
    if (state.accountMail.from) Object.assign(state.accountMail, { password: true, twoFactor: true, admins: true });
    systemTweaksPreview = state;
    return Response.json({ ok: true, html: systemTweaksDashboardView(state, Date.now(), "locked", "admin") });
  } else if (path.endsWith("/upload-guard")) {
    state.uploadProgress.guard = body.enabled === true;
    for (const row of state.uploadProgress.fpms) {
      row.enabled = !state.uploadProgress.guard && !row.offWithoutGuard;
      row.setBy = state.uploadProgress.guard ? "clp-addons" : row.offWithoutGuard ? "config" : "default";
    }
  } else {
    if (body.schedule !== undefined && !validUpdateSchedule(body.schedule)) {
      return Response.json({ ok: false, error: SCHEDULE_ERROR }, { status: 400 });
    }
    Object.assign(state.settings, body);
    state.updates.reboot = state.settings.reboot;
    state.updates.rebootTime = state.settings.rebootTime;
    state.updates.managed = state.settings.enabled;
    state.updates.enabled = state.settings.enabled || state.updates.outsideSource !== "";
    for (const row of state.updates.coverage) {
      const wanted = row.name === "CloudPanel PHP" ? state.settings.enabled
        : row.name === "Nginx" ? state.settings.enabled && state.settings.nginx
        : row.name === "MySQL" ? state.settings.enabled && state.settings.database
        : row.name === "CloudPanel" ? state.settings.enabled && state.settings.panel
        : row.covered !== "none";
      row.covered = wanted ? "all" : "none";
    }
  }
  systemTweaksPreview = state;
  return Response.json({ ok: true, html: systemTweaksDashboardView(state, Date.now(), previewLock(source), "admin") });
}

/** The panel moved to 8.4 with an update waiting; `?off` is CloudPanel's own 8.1. */
function panelPhpPreviewStatus(url: URL): PanelPhpStatus {
  const wanted = panelPhpChoice ?? (url.searchParams.has("off") ? "" : "8.4");
  return {
    wanted,
    stock: "8.1",
    running: wanted || "8.1",
    choices: [
      { version: "8.1", installed: "8.1.34-1" },
      { version: "8.2", installed: "8.2.35-1" },
      { version: "8.3", installed: "8.3.36-1" },
      { version: "8.4", installed: "8.4.25-1", available: "8.4.27-1" },
      { version: "8.5", installed: "8.5.12-1" },
    ],
  };
}

/**
 * Panel Tweaks with every switch on and most sites measured, because that is
 * the widest the page gets: `?off` is the state an operator lands on after
 * enabling the addon, `?unmeasured` is the gap before the first sweep,
 * `?measuring` draws a measurement part-way through, and `?nocards` keeps the
 * table on a narrow screen, `?nomenu` the row's links, and `?notable` leaves the Sites table enhancement off. `?custom-logos` shows uploaded header logos and
 * their Reset buttons beside empty mobile/login slots. Two of the sites are
 * Redirects' stand-ins; `?site-manager` is the reply a non-administrator gets.
 */
function panelTweaksPreviewState(url: URL): PanelTweaksState {
  const state = panelTweaksPreviewBase(url);
  return { ...state, sites: panelTweaksFleet(url, state.sites) };
}

function panelTweaksPreviewBase(url: URL): PanelTweaksState {
  const on = !url.searchParams.has("off");
  const measured = on && !url.searchParams.has("unmeasured");
  const at = "2026-09-17T08:45:00Z";
  if (url.searchParams.has("measuring") && !panelTweaksMeasurement) panelTweaksPreviewMeasure(Date.now() - 12_000);
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
  const ptSite = (
    domain: string, user: string, type: string, application: string, runtime: string, createdAt: string,
    cloudflareOnly: boolean, varnish: boolean,
    certificate: PanelTweaksState["sites"][number]["certificate"],
    disk: [number, number] | null,
    standIn = false,
  ): PanelTweaksState["sites"][number] => ({
    domain, user, type, application, runtime, createdAt, cloudflareOnly, varnish, certificate,
    disk: measured && disk ? { bytes: disk[0], databaseBytes: disk[1], measuredAt: at } : null,
    ...(standIn ? { standIn: true } : {}),
  });
  return {
    measuring: panelTweaksMeasurement ? panelTweaksPreviewTick(panelTweaksMeasurement) : null,
    tweaks: {
      deviceTheme: on, sitesTable: on && !url.searchParams.has("notable"), sitesMobile: on && !url.searchParams.has("nocards"),
      actionMenu: on && !url.searchParams.has("nomenu"), panelMobile: on, currentPage: on, panelApp: on, diskUsage: on, autoSsl: on, branding: on,
    },
    diskMeasuredAt: measured ? at : "",
    sites: url.searchParams.has("empty") ? [] : [
      ptSite("www.example.com", "example", "php", "WordPress", "PHP 8.2", "2024-03-02 09:30:00", true, false, { type: "2", expiresAt: inDays(73) }, [4_812_003_328, 412_003_328]),
      ptSite("shop.example.com", "shop", "php", "WordPress", "PHP 8.3", "2025-11-19 14:05:00", true, true, { type: "2", expiresAt: inDays(6) }, [19_327_352_832, 2_147_483_648]),
      ptSite("static.example.com", "static", "static", "Static", "", "2026-01-08 08:15:00", false, false, null, [24_117_248, 0]),
      ptSite("app.example.com", "app", "nodejs", "Nodejs", "Node.js 20", "2026-06-21 17:40:00", false, false, { type: "1", expiresAt: inDays(250) }, null),
      ptSite("portal.staging.example-group.com", "portal", "reverse-proxy", "ReverseProxy", "", "2026-04-17 09:10:00", true, false, { type: "2", expiresAt: inDays(48) }, [2_097_152, 0]),
      ptSite("staging.newsletter.example-church-of-the-hills.com", "news", "php", "WordPress", "PHP 8.2", "2026-08-03 12:00:00", false, false, { type: "2", expiresAt: inDays(42) }, [41_943_040, 8_388_608]),
      ptSite("edge.example.com", "edge", "reverse-proxy", "ReverseProxy", "", "2026-02-11 10:20:00", true, false, { type: "3", expiresAt: inDays(5150), issuer: "CF Origin" }, [8_388_608, 0]),
      ptSite("mail.example.com", "mail", "php", "WordPress", "PHP 8.3", "2026-05-05 16:45:00", false, false, { type: "3", expiresAt: inDays(186), issuer: "ZeroSSL" }, [268_435_456, 33_554_432]),
      ptSite("cdn.example.com", "cdn", "reverse-proxy", "ReverseProxy", "", "2026-09-01 11:00:00", false, true, { type: "2", expiresAt: inDays(57) }, [1_048_576, 0]),
      ptSite("old-name.example.org", "old-name-example-org-3f9a1c2e", "static", "Static", "", "2026-07-14 09:00:00", false, false, { type: "2", expiresAt: inDays(80) }, [4096, 0], true),
      ptSite("promo.example.net", "promo-example-net-b71d04aa", "static", "Static", "", "2026-08-02 15:30:00", false, false, { type: "1", expiresAt: inDays(3500) }, [4096, 0], true),
    ],
    redirectsUrl: url.searchParams.has("site-manager") ? null : "/addons/redirects/",
  };
}

/** ?fleet=60 fills the list up to that many sites, a few of them with something to look at. */
function panelTweaksFleet(url: URL, sites: PanelTweaksState["sites"]): PanelTweaksState["sites"] {
  const wanted = Math.min(Number(url.searchParams.get("fleet")) || 0, 300);
  const names = ["bakery", "clinic", "studio", "garage", "florist", "academy", "travel", "notary"];
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
  const extra: PanelTweaksState["sites"] = [];
  for (let i = 0; sites.length + extra.length < wanted; i++) {
    const php = i % 5 !== 3;
    extra.push({
      domain: `${names[i % names.length]}-${Math.floor(i / names.length) + 1}.example.net`, user: `${names[i % names.length]}${i}`,
      type: php ? "php" : "nodejs", application: php ? "WordPress" : "Nodejs", runtime: php ? "PHP 8.3" : "Node.js 22",
      createdAt: "2026-05-05 16:45:00", cloudflareOnly: i % 4 === 0, varnish: i % 6 === 0,
      certificate: i % 23 === 7 ? { type: "1", expiresAt: inDays(300) } : { type: "2", expiresAt: inDays(i === 11 ? -3 : 20 + (i * 7) % 68) },
      disk: { bytes: 90_000_000 * (i + 1), databaseBytes: 4_000_000, measuredAt: "2026-09-17T08:45:00Z" },
    });
  }
  return [...sites, ...extra];
}

// A stand-in for a CloudPanel site page, so the block the manager injects into
// the panel can be exercised without a panel. The markup mirrors
// Frontend/Site/settings.html.twig and the rules are the panel's own, from
// assets/css/style.css and assets/css/frontend/site.css.
const PANEL_STUB_STYLE = `
/* Bootstrap, which the panel loads and this stub does not, sets this globally. */
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; font-family: 'Helvetica Neue','Segoe UI',Helvetica,Arial,sans-serif; font-size: 16px;
  background: #f9fafb; color: #212529; }
a { color: #3c3c3c; text-decoration: none; }
html.dark body { background: #0e1217; color: #fff; }
/* The panel's dark theme carries this; without it every hostname in the stub is
   near-black on a near-black table. */
html.dark a { color: #fff; }
.main-container { padding: 0 0 60px; }
.container-fluid { width: 100%; padding: 0 12px; margin: 0 auto; }
.container-limited-width { max-width: 1200px; }
.site-info-container { display: flex; margin: 30px 0; }
.site-info-box { margin: 0 60px 0 0; min-width: 200px; }
.site-info-box h3 { font-size: 14px; color: #aaa; margin: 0 0 5px; font-weight: 500; }
.site-info-value { font-size: 18px; }
a.view-site-link svg { margin: 0 0 0 2px; fill: #aaa; }
a.view-site-link:hover svg { fill: #0078d4; }
.tab-container { border: 1px solid #e2e2e2; background: #fff; margin: 0 0 30px; }
html.dark .tab-container { background: #25282f; border-color: #a8b3cf33; }
.tab-container ul { padding: 0 20px; margin: 0; list-style: none; }
.tab-container ul li { display: inline-block; padding: 20px 0; }
.tab-container ul li a { padding: 20px 15px; color: #666; text-decoration: none; }
html.dark .tab-container ul li a { color: #9b9b9b; }
.tab-container ul li.active a { color: #000; border-bottom: 3px solid #0078d4; }
html.dark .tab-container ul li.active a { color: #fff; }
.preview-banner { background: #936319; color: #fff; padding: 6px 12px; font-size: 13px; text-align: center; }
.preview-banner button { margin-left: 12px; }
`;

function panelSiteStub(site: SiteContext, activeSlug: string, wordpress: boolean): string {
  const tabs = siteTabs(site, activeSlug)
    .map((tab) => `      <li${tab.active ? ' class="active"' : ""}><a href="${tab.href}">${tab.label}</a></li>`)
    .join("\n");
  return `<!doctype html>
<html id="html" lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no">
<title>${site.domain}</title>
<script>document.documentElement.classList.toggle('dark', /(?:^|;\\s*)theme=dark(?:;|$)/.test(document.cookie));</script>
<style>${PANEL_STUB_STYLE}</style>
</head>
<body>
<div class="preview-banner">Stand-in for a CloudPanel site page
  <button type="button" onclick="document.documentElement.classList.toggle('dark')">Toggle panel theme</button>
</div>
<main id="main-container" class="main-container">
  <div class="container-fluid container-limited-width">
    <div class="site-container">
      <div class="site-info-container">
        <div class="site-info-box"><h3>Domain</h3><div class="site-info-value"><a class="view-site-link" target="_blank" href="https://${site.domain}">${site.domain} ${PANEL_EXTERNAL_ICON}</a>${wordpress ? twigForSite(wpToolsSiteInfo("/addons/wp-tools", wpDomainSignIn).replace("{% if site.type == 'php' %}", ""), site.domain) : ""}</div></div>
        <div class="site-info-box"><h3>Site User</h3><div class="site-info-value">${site.user}</div></div>
        <div class="site-info-box"><h3>IP Address</h3><div class="site-info-value">${PREVIEW_PUBLIC_IP}</div></div>
      </div>
      <div class="site-content-container">
${siteLayoutTarget().snippet("/addons/")}<div class="tab-container">
    <ul>
${tabs}
    </ul>${twigForSite(TERMINAL_SITE_BUTTON.snippet("/addons/terminal"), site.domain)}
  </div>
        <div class="site-content">
          <p>This is whatever CloudPanel would render for the ${activeSlug} tab.</p>
        </div>
      </div>
    </div>
  </div>
</main>
</body>
</html>`;
}

/**
 * Security Keys' fictional keys, and stand-ins for the two CloudPanel pages it
 * adds to. The stand-ins load the panel's real stylesheets, which this preview
 * borrows from the public demo, so the injected blocks sit among the panel's
 * own rules. Open them on http://localhost:4100 rather than 127.0.0.1: browsers
 * refuse WebAuthn on an IP address, and the blocks say so. ?here has the keys
 * added on the address the page is open on, ?moved only jane's.
 */
function securityKeysPreviewUsers(url: URL): UserKeysView[] {
  if (url.searchParams.has("empty")) return [];
  const origin = url.searchParams.has("here") ? url.origin : "https://panel.example.com:8443";
  const janes = url.searchParams.has("moved") ? url.origin : origin;
  const second = url.searchParams.has("mixed") ? url.origin : origin;
  return [
    { user: "admin", active: true, role: "ROLE_ADMIN", keys: [
      { id: "a1", name: "YubiKey 5C", origin, synced: false, createdAt: "2026-09-02T08:14:00.000Z", lastUsedAt: "2026-10-22T07:51:00.000Z" },
      { id: "a2", name: "Bitwarden", origin: second, synced: true, createdAt: "2026-09-10T16:40:00.000Z", lastUsedAt: null },
      { id: "a3", name: "The thing is, kids will never know how notorious this man was. H", origin, synced: false, createdAt: "2026-10-24T09:00:00.000Z", lastUsedAt: "2026-10-24T10:00:00.000Z" },
    ] },
    { user: "jane", active: true, role: "ROLE_SITE_MANAGER", keys: [
      { id: "j1", name: "MacBook Touch ID", origin: janes, synced: true, createdAt: "2026-10-01T11:02:00.000Z", lastUsedAt: "2026-10-21T18:30:00.000Z" },
    ] },
    { user: "former-contractor", active: false, role: null, keys: [
      { id: "f1", name: "Security key", origin, synced: false, createdAt: "2026-06-12T09:00:00.000Z", lastUsedAt: "2026-07-01T10:12:00.000Z" },
    ] },
  ];
}

function panelPageStub(title: string, bodyClass: string, stylesheets: string[], body: string, dark: boolean): string {
  return `<!doctype html>
<html lang="en"${dark ? ' class="dark"' : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no">
<title>${title}</title>
${["bootstrap.min.css", "style.css", "style-dark.css", ...stylesheets].map((sheet) => `<link href="/assets/css/${sheet}" rel="stylesheet">`).join("\n")}
</head>
<body class="${bodyClass}">
${body}
</body>
</html>`;
}

function panelLoginStub(dark: boolean): string {
  const block = SECURITY_KEYS_TARGETS.find((target) => target.slug === "login-button")!.snippet("/addons/security-keys");
  return panelPageStub("Log In", "", ["bootstrap-utilities.min.css", "frontend/login.css"], `<div class="login-container">
  <div class="logo"><a title="CloudPanel" href="/login"><img alt="CloudPanel" src="/assets/images/cloudpanel-cloud.svg" height="75"></a></div>
  <div class="login-form-container">
    <div class="form-container">
      <form action="/login" method="post">
        <div class="row"><div class="col"><input type="text" name="userName" required="required" autocomplete="username" class="form-control form-control-lg" placeholder="User Name"></div></div>
        <div class="row"><div class="col"><input type="password" name="password" required="required" autocomplete="current-password" class="form-control form-control-lg" placeholder="Password"></div></div>
        <div class="row"><div class="col"><button type="submit" name="submit" class="btn btn-blue btn-login">Log In</button></div></div>
      </form>${block.replace("{% verbatim %}", "").replace("{% endverbatim %}", "")}
    </div>
  </div>
  <div class="footer-container"><div class="language-selector d-flex"><label for="localeSelector">Language:</label>
    <form name="localeSelector"><select id="localeSelector" name="locale" class="form-select form-select-sm"><option>English</option></select></form></div></div>
</div>`, dark);
}

/** Frontend/Site/New/wordpress.html.twig with its Twig evaluated, less the panel's progress script. */
function panelNewSiteStub(url: URL, dark: boolean): string {
  // ?manager draws the form for a site manager, who sees the Plugins row only
  // while WP Tools' switch for them is on, and never the upload control.
  const manager = url.searchParams.has("manager");
  // ?chosen starts with three plugins chosen, as a form CloudPanel sent back
  // would, in place of the defaults; ?q=woo searches as the page loads. A
  // screenshot wants WAIT=3000.
  const seed = url.searchParams.has("chosen") ? `<script>sessionStorage.setItem("clp-addons-new-site-plugins", ${JSON.stringify(JSON.stringify([
    { source: "wordpress.org", slug: "woocommerce", name: "WooCommerce", activate: true, icon: `${PS}/woocommerce/assets/icon.svg?rev=3640790` },
    { source: "wordpress.org", slug: "wordpress-seo", name: "Yoast SEO", activate: true, icon: `${PS}/wordpress-seo/assets/icon-128x128.gif?rev=3419908` },
    { source: "upload", slug: "acme-payments", name: "Acme Payments 2.4.1", activate: false, id: "0123456789abcdef0123456789abcdef" },
  ]))});</script>` : "";
  const term = url.searchParams.get("q");
  const search = term ? `<script>(function () { var input = document.getElementById("clp-wp-plugin-search"); input.value = ${JSON.stringify(term).replaceAll("<", "\\u003c")};
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); })();</script>` : "";
  const prefillDomain = url.searchParams.get("redirect") ?? "";
  const redirectBlock = manager ? "" : twigForRole(createSiteRedirectSnippet("/addons/redirects"), true);
  const field = (id: string, label: string, value: string, type = "text") => `<label for="site_new_word_press_${id}" class="col-form-label required">${label}</label>
                  <input type="${type}" id="site_new_word_press_${id}" name="site_new_word_press[${id}]" required="required" class="form-control form-control-lg" value="${Bun.escapeHTML(value)}">`;
  return panelPageStub("New WordPress Site", "", ["frontend/new-site.css"], `<main class="main-container"><div class="container-fluid container-limited-width new-site-container-fix">
  <div class="new-site-container">
    <div class="page-header"><div class="page-title"><h1>New WordPress Site</h1></div></div>
    <div class="page-content">
      <form name="site_new_word_press" method="get" action="/site/new/wordpress/installed" id="new-wordpress-site-form">
      <div class="card">
        <div class="card-body card-body-no-padding">
          <div class="card-form">
            <div class="row">
              <div class="col-12">
                ${field("domainName", "Domain Name", prefillDomain)}
              </div>
            </div>
            <div class="pre-install-container">
              <div class="row"><div class="col-12">${field("siteTitle", "Site Title", "")}</div></div>
              <div class="row">
                <div class="col-6">${field("adminUserName", "Admin User Name", "admin")}</div>
                <div class="col-6">${field("adminPassword", "Admin Password", "preview-only-password")}</div>
              </div>
            </div>
${seed}${manager && !wpNewSiteSettings.siteManagers ? "" : twigForRole(wpToolsNewSiteForm("/addons/wp-tools", wpNewSiteSettings), !manager)}${redirectBlock}${search}
            <div class="row">
              <div class="col-6 text-start">
                <a href="/sites" class="btn btn-lg btn-gray">Back</a>
              </div>
              <div class="col-6 text-end">
                <button type="submit" id="site_new_word_press_submit" class="btn-blue btn-lg btn">Create</button>
              </div>
            </div>
          </div>
        </div>
      </div>
      </form>
    </div>
  </div>
</div></main>`, dark);
}

/**
 * A new-site block as the panel renders it for an administrator, or for a site
 * manager (`?manager` on the form): the administrator-only parts go, and so do
 * the remaining conditions, which both roles pass.
 */
function twigForRole(block: string, admin: boolean): string {
  const shown = admin ? block : block.replace(/\{% if is_granted\('ROLE_ADMIN'\) %\}[^{]*?\{% endif %\}/g, "");
  return shown.replace(/\{% (?:if [^%]*|endif |set [^%]*)%\}/g, "");
}

/** Frontend/Site/New/wordpress-installed.html.twig, for the domain the form above sent. */
function panelNewSiteDoneStub(domain: string, dark: boolean): string {
  const block = twigForRole(wpToolsNewSiteDone("/addons/wp-tools", { ...wpNewSiteSettings, siteManagers: true }), true)
    .replace("{{ clpWpPluginsDomain }}", () => Bun.escapeHTML(domain.toLowerCase()))
    .replace(/\{\{ clpWpPluginsWordPress\['Admin User Name'[^}]*\}\}/, "admin")
    .replace(/\{\{ clpWpPluginsWordPress\['Admin Password'[^}]*\}\}/, "preview-only-password");
  return panelPageStub("WordPress Site has been created!", "", ["frontend/new-site.css"], `<main class="main-container"><div class="container-fluid container-limited-width new-site-container-fix">
  <div class="wordpress-site-created-container">
    <div class="page-header"><div class="page-title"><h1>WordPress Site has been created!</h1></div></div>
    <div class="page-content">${block}
      <div class="card">
        <div class="card-body card-body-no-padding">
          <div class="card-form">
            <div class="row"><div class="col">
              <div class="site-credentials-text">Copy the credentials for your created WordPress site.</div>
              <textarea id="site-credentials" class="form-control form-control-lg" rows="8">Site: https://${Bun.escapeHTML(domain)}\nAdmin User Name: admin</textarea>
            </div></div>
            <div class="row"><div class="col"><a href="/sites" class="btn btn-lg btn-gray">Back to Sites</a></div></div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div></main>`, dark);
}

function panelSecurityStub(dark: boolean): string {
  const block = SECURITY_KEYS_TARGETS.find((target) => target.slug === "account-card")!.snippet("/addons/security-keys");
  return panelPageStub("Two-Factor Authentication", "", ["frontend/account.css"], `<main class="main-container"><div class="container-fluid container-limited-width">
<div class="account-container">
  <div class="page-header"><div class="page-title"><h1>Account</h1></div></div>
  <div class="page-content">
    <div class="account-content-container">
      <div class="tab-container"><ul><li><a href="#">Settings</a></li><li class="active"><a href="/security">Security</a></li></ul></div>
      <div class="card">
        <div class="card-header">Two-Factor Authentication</div>
        <div class="card-body">
          <p>Two-Factor authentication adds an extra layer of security to your account. Whenever you sign in, you’ll need to enter both your password and also a security code.</p>
          <a href="#" class="btn btn-blue btn-lg">Enable Two-Factor Authentication</a>
        </div>
       </div>${block.replace("{% verbatim %}", "").replace("{% endverbatim %}", "")}
    </div>
  </div>
</div></div></main>`, dark);
}

/** CloudPanel's own footer, which Bootstrap pins over the bottom of every page. */
const PANEL_FOOTER = `<style>.footer.fixed-bottom { position: fixed; right: 0; bottom: 0; left: 0; z-index: 1030; }</style>
<footer class="footer fixed-bottom"><div class="container"><ul>
  <li class="locale-selector"><form><select class="form-select form-select-sm"><option>English</option></select></form></li>
  <li><a href="#">Blog</a></li> <li><a href="#">Docs</a></li> <li><a href="#">Issues</a></li> <li><a href="#">Contact</a></li> <li>© 2026 <a href="#">CloudPanel</a></li>
</ul></div></footer>`;

/** What CloudPanel's header snippet adds for an administrator: the Setup guide's loader. */
function withPanelGuide(html: string): string {
  return html.replace("</body>", `${PANEL_FOOTER}<script>${SETUP_GUIDE_LOADER}clpGuide.start();</script>\n</body>`);
}

/**
 * CloudPanel's own header with the Addons link and its badge, on a page that
 * loads the panel's stylesheets. ?action=mixed makes the badge amber,
 * ?setup=done&share=on clears it, ?guides=secure leaves the dot for a started guide, ?setup=done&unread leaves the dot for
 * release notices, and ?update adds the update notice.
 */
function withPanelHeader(html: string): string {
  const target = headerTarget();
  return html.replace("</body>", `${PANEL_FOOTER}\n</body>`).replace(/<body[^>]*>/, (body) => `${body}
<header class="header d-flex">
  <div class="logo"><a href="/sites"><img src="/assets/images/logo.svg" alt="CloudPanel" width="155" height="31"></a></div>
  <div class="navbar-right-container d-flex w-100">
    <div class="nav-link-container"><a href="/dashboard">Dashboard</a> <a href="/sites">Sites</a> ${unwrapTwig(target.snippet("/addons/"))}</div>
    <div class="navbar-right"><ul class="list-unstyled"><li class="theme-switcher"><a href="#" onclick="document.documentElement.classList.toggle('dark');return false">Theme</a></li><li class="admin-area"><a href="/admin/settings">Admin Area</a></li></ul></div>
  </div>
</header>`);
}

/** Panel Tweaks' mark on the header link of the page being read; none on an account page. */
function withCurrentPage(html: string, href = ""): string {
  return html.replace("<header", `${currentPageStyle(href)}\n<header`);
}

/** Admin → Settings, down to the Custom Domain card a Setup link points at. */
function panelSettingsStub(dark: boolean): string {
  return panelPageStub("Settings", "", [], `<main class="main-container"><div class="container-fluid container-limited-width">
  <div class="page-header"><div class="page-title"><h1>Settings</h1></div></div>
  <div class="page-content">
    <div class="card card-table">
      <div class="card-header d-flex justify-content-between">CloudPanel Custom Domain</div>
      <div class="card-body card-body-no-padding"><div class="card-form"><div class="row"><div class="col-12">
        <label class="col-form-label" for="custom_domain_domainName">Domain Name</label>
        <div class="input-group"><input type="text" id="custom_domain_domainName" name="custom_domain[domainName]" class="form-control" placeholder="cloudpanel.domain.com"></div>
      </div></div></div></div>
      <div class="card-footer"><button type="submit" class="btn btn-blue">Save</button></div>
    </div>
  </div>
</div></main>`, dark);
}

/**
 * A stand-in for CloudPanel's own Sites page, so the block Panel Tweaks injects
 * there can be reviewed without a panel. The markup is
 * Frontend/Site/index.html.twig with its Twig evaluated, and the rules are the
 * panel's own from assets/css/style.css and assets/css/frontend/sites.css.
 */
const WP_TOOLS_SITES_SCRIPT = WP_TOOLS_TARGETS.find((target) => target.slug === "sites-script")!;
const PANEL_EXTERNAL_ICON = '<svg width="12" height="12" aria-hidden="true" viewBox="0 0 512 512"><path d="M440,256H424a8,8,0,0,0-8,8V464a16,16,0,0,1-16,16H48a16,16,0,0,1-16-16V112A16,16,0,0,1,48,96H248a8,8,0,0,0,8-8V72a8,8,0,0,0-8-8H48A48,48,0,0,0,0,112V464a48,48,0,0,0,48,48H400a48,48,0,0,0,48-48V264A8,8,0,0,0,440,256ZM500,0,364,.34a12,12,0,0,0-12,12v10a12,12,0,0,0,12,12L454,34l.7.71L131.51,357.86a12,12,0,0,0,0,17l5.66,5.66a12,12,0,0,0,17,0L477.29,57.34l.71.7-.34,90a12,12,0,0,0,12,12h10a12,12,0,0,0,12-12L512,12A12,12,0,0,0,500,0Z"></path></svg>';
const TERMINAL_SITES_SCRIPT = TERMINAL_TARGETS.find((target) => target.slug === "sites-script")!;
const TERMINAL_SITES_ACTION = TERMINAL_TARGETS.find((target) => target.slug === "sites-action")!;
const TERMINAL_SITE_BUTTON = TERMINAL_TARGETS.find((target) => target.slug === "site-button")!;

/** An injected block as the panel would render it for one site and an administrator. */
function twigForSite(block: string, domain: string): string {
  return unwrapTwig(block)
    .split("{{ site.domainName|url_encode }}").join(encodeURIComponent(domain))
    .split("{{ site.domainName }}").join(domain);
}
const STAGER_SITES_STYLE = STAGER_TARGETS.find((target) => target.slug === "site-list-style")!;

function unwrapTwig(block: string): string {
  return block.replace(/\{% if is_granted\([^%]*%\}/, "").replace("{% endif %}", "").replace("{{ app.user.userName|e('html_attr') }}", SETUP_PREVIEW_USER);
}

/**
 * Three addons put a block above CloudPanel's sites table; the stub shows all.
 * Panel Tweaks is handed the previewed switches rather than reading the ones
 * stored on a server, so `?off` changes the injected markup here the
 * way a reconciliation would change it on a box.
 */
function injectedSitesBlocks(state: PanelTweaksState): string {
  return [
    sitesBlock("/addons/panel-tweaks", state.tweaks),
    unwrapTwig(WP_TOOLS_SITES_SCRIPT.snippet("/addons/wp-tools")),
    unwrapTwig(TERMINAL_SITES_SCRIPT.snippet("/addons/terminal")),
    unwrapTwig(STAGER_SITES_STYLE.snippet("/addons/stager")),
  ].join("\n");
}

/** WordPress everywhere but the static and reverse-proxy sites. */
function wpToolsPreviewSites(url: URL): WpSiteView[] {
  if (url.searchParams.has("empty")) return [];
  const status = url.searchParams.get("varnish");
  // ?varnish=network shows a network-activated multisite.
  const plugin = status && ["inactive", "missing", "network", "error"].includes(status)
    ? {
      status: (status === "network" ? "active" : status) as "inactive" | "missing" | "active" | "error",
      seen: true, checkedAt: "2026-10-09T08:45:00Z", ...(status === "network" ? { network: true } : {}),
      error: status === "error" ? "WP-CLI timed out while checking the site. Retry to check again." : "",
    }
    : null;
  return [
    { domain: "www.example.com", user: "example", varnishCache: false, varnishPlugin: null },
    { domain: "shop.example.com", user: "shop", varnishCache: true, varnishPlugin: { status: "active", seen: true, error: "", checkedAt: "2026-10-09T08:45:00Z" } },
    { domain: "blog.example.com", user: "blog", varnishCache: true, varnishPlugin: plugin },
    { domain: "staging.newsletter.example-church-of-the-hills.com", user: "news", varnishCache: true, varnishPlugin: { status: "inactive", seen: true, error: "", checkedAt: "2026-10-09T08:45:00Z" } },
  ];
}

/**
 * ?panel draws the page in CloudPanel's own stylesheets, header and footer.
 */
function panelSitesStub(state: PanelTweaksState, dark: boolean, url: URL): string {
  const rows = state.sites.map((site) => `                  <tr>
                    <td><a href="/site/${site.domain}/settings">${site.domain}</a></td>
                    <td>${site.user}</td>
                    <td>${site.type.toUpperCase()}</td>
                    <td class="text-end">${twigForSite(TERMINAL_SITES_ACTION.snippet("/addons/terminal"), site.domain)}<a href="/site/${site.domain}/settings">Manage</a>${WORDPRESS_APPLICATIONS.includes(site.application)
                      ? `<a href="#" class="clp-wp-tools" data-clp-domain="${site.domain}">WP Login</a>`
                      : ""}${(STAGER_SITE_TYPES as readonly string[]).includes(site.type) ? `<a class="${MENU_ONLY_CLASS}" href="/addons/stager/new?source=${site.domain}">Clone</a>` : ""}</td>
                  </tr>`).join("\n");
  if (url.searchParams.has("panel")) return panelSitesPage(rows, injectedSitesBlocks(state), dark);
  return `<!doctype html>
<html lang="en"${dark ? ' class="dark"' : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no">
<title>Sites</title>
<script>if (/(?:^|;\\s*)theme=dark(?:;|$)/.test(document.cookie)) document.documentElement.classList.add('dark');</script>
<style>${PANEL_STUB_STYLE}
.page-header { display: flex; align-items: center; justify-content: space-between; margin: 30px 0 20px; }
.page-title h1 { font-size: 30px; margin: 0; }
.card.card-table { background: #fff; border: 1px solid #00000020; border-radius: 4px; box-shadow: 0 2px 4px rgb(157 161 164 / 19%); }
html.dark .card.card-table { background: #1c1f26; border-color: #a8b3cf33; box-shadow: none; }
table.table-sites { width: 100%; border-collapse: collapse; }
table.table-sites th { text-align: left; font-size: 14px; text-transform: uppercase; color: #9bacb6;
  background: #fbfcfc; padding: 18px 32px; font-weight: 700; }
html.dark table.table-sites th { background: #25282f; }
table.table-sites td { padding: 18px 32px; border-top: 1px solid #eaeaea; }
html.dark { --clp-border-color: #a8b3cf33; }
html.dark table.table-sites td { border-color: var(--clp-border-color); }
.table tbody td > a:hover { color: #0078d4; text-decoration: underline; }
.text-end { text-align: right; }
.form-control, .form-select { padding: 8px 16px; border: 1px solid #ced4da; border-radius: 4px; font: inherit; min-height: 42px; }
html.dark .form-control, html.dark .form-select { background: #20242c; color: #fff; border-color: #a8b3cf33; }
</style>
</head>
<body>
<div class="preview-banner">Stand-in for CloudPanel's own Sites page
  <button type="button" onclick="document.documentElement.classList.toggle('dark')">Toggle panel theme</button>
</div>
<main class="main-container">
  <div class="container-fluid container-limited-width">
    <div class="page-header">
      <div class="page-title"><h1>Sites</h1></div>
      <div class="page-actions"><a href="#">+ Add Site</a></div>
    </div>
${injectedSitesBlocks(state)}
    <div class="card card-table">
      <table class="table table-sites">
        <thead>
          <tr><th>Domain</th><th>Site User</th><th>App</th><th class="text-end">Action</th></tr>
        </thead>
        <tbody>
${rows}
        </tbody>
      </table>
    </div>
  </div>
</main>
</body>
</html>`;
}

/** Frontend/Site/index.html.twig in CloudPanel's layout, with its Twig evaluated. */
function panelSitesPage(rows: string, blocks: string, dark: boolean): string {
  const icon = (box: string, path: string) => `<svg aria-hidden="true" width="20" height="20" viewBox="${box}"><path fill="currentColor" d="${path}"/></svg>`;
  const page = panelPageStub("Sites", "", ["frontend/sites.css"], `<main id="main-container" class="main-container"><div class="container-fluid container-limited-width">
<div class="container-fluid container-limited-width"><div class="sites-container">
  <div class="page-header">
    <div class="page-title"><h1>Sites</h1></div>
    <div class="page-actions"><a class="btn btn-blue btn-lg text-uppercase" href="/site/new/wordpress">+ Add Site</a></div>
  </div>
  <div class="page-content"><div class="sites-page-container">
${blocks}
    <div class="card card-table"><div class="card-body card-body-no-padding">
      <table class="table table-sites">
        <thead><tr><th>Domain</th><th>Site User</th><th>App</th><th class="text-end">Action</th></tr></thead>
        <tbody>
${rows}
        </tbody>
      </table>
    </div></div>
  </div></div>
</div></div>
</div></main>
<footer class="footer fixed-bottom"><div class="container"><ul>
  <li class="locale-selector"><form><select class="form-select form-select-sm" aria-label="Language"><option>English</option></select></form></li>
  <li><a href="#">Blog</a></li> <li><a href="#">Docs</a></li> <li><a href="#">Issues</a></li> <li><a href="#">Contact</a></li>
  <li>© 2026 <a href="#">CloudPanel</a></li>
</ul></div></footer>`, dark);
  return withCurrentPage(withPanelHeader(page), "/sites")
    .replace("</head>", `<style>${PANEL_LAYOUT_STYLE}</style>${panelMobileSnippet(true)}\n</head>`)
    .replace("/assets/images/logo.svg", dark ? "/assets/images/logo-dark.svg" : "/assets/images/logo.svg")
    .replace(/<ul class="list-unstyled">.*?<\/ul>/, `<ul>
      <li class="theme-switcher"><a href="#" aria-label="Theme" onclick="document.documentElement.classList.toggle('dark');return false">${icon("0 0 384 512", "M223.5 32C100 32 0 132.3 0 256S100 480 223.5 480c60.6 0 115.5-24.2 155.8-63.4c5-4.9 6.3-12.5 3.1-18.7s-10.1-9.7-17-8.5c-9.8 1.7-19.8 2.6-30.1 2.6c-96.9 0-175.5-78.8-175.5-176c0-65.8 36-123.1 89.3-153.3c6.1-3.5 9.2-10.5 7.7-17.3s-7.3-11.9-14.3-12.5c-6.3-.5-12.6-.8-19-.8z")}</a></li>
      <li class="admin-area"><a href="/admin/settings" title="Admin Area">${icon("0 0 16 16", "M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-6 6c0-3 2.5-5 6-5s6 2 6 5Z")}Admin Area</a></li>
      <li class="user-avatar"><a class="dropdown-toggle" href="#" role="button" aria-label="Account"><img alt="" width="35" height="35" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 35 35'%3E%3Ccircle cx='17.5' cy='17.5' r='17.5' fill='%239bacb6'/%3E%3C/svg%3E"></a></li>
    </ul>`);
}

const terminalPreviewSites = [
  { domain: "www.example.com", user: "example", type: "php" },
  { domain: "shop.example.com", user: "shop", type: "php" },
  { domain: "static.example.com", user: "static", type: "static" },
  { domain: "pages.example.com", user: "pages", type: "reverse-proxy" },
  { domain: "staging.newsletter.example-church-of-the-hills.com", user: "news", type: "php" },
  { domain: "blog.example.org", user: "blog", type: "php" },
];

const ESC = "\x1b";
const PROMPT = `${ESC}[1;32mexample@box${ESC}[0m:${ESC}[1;34m~/htdocs/www.example.com${ESC}[0m$ `;
const TERMINAL_TRANSCRIPT = [
  `${PROMPT}wp plugin list --status=active`,
  "+--------------------+--------+-----------+---------+",
  "| name               | status | update    | version |",
  "+--------------------+--------+-----------+---------+",
  `| akismet            | active | ${ESC}[33mavailable${ESC}[0m | 5.3.1   |`,
  "| redis-cache        | active | none      | 2.5.4   |",
  "| woocommerce        | active | none      | 9.3.3   |",
  "+--------------------+--------+-----------+---------+",
  `${PROMPT}git status --short`,
  ` ${ESC}[31mM${ESC}[0m wp-content/themes/example/style.css`,
  `${ESC}[31m??${ESC}[0m wp-content/uploads/2026/10/`,
  `${PROMPT}ls`,
  `index.php  license.txt  ${ESC}[1;34mwp-admin${ESC}[0m  wp-config.php  ${ESC}[1;34mwp-content${ESC}[0m  ${ESC}[1;34mwp-includes${ESC}[0m`,
  PROMPT,
].join("\r\n");

/** What the next popup shows: `?state=ended|moved|reconnecting|refused` on the popup page sets it. */
let terminalPreviewState = "";
let terminalPreviewRoot = false;

/**
 * The terminal popup's API, answered with a canned transcript. The popup page
 * itself is the real handler's, so this is the only part that is made up.
 */
function terminalPreview(req: Request, url: URL): Response | null {
  const path = url.pathname;
  if (!path.startsWith("/addons/terminal/")) return null;
  const popup = /^\/addons\/terminal\/(sites\/[^/]+|root)$/.test(path);
  if (popup && req.method === "GET") {
    terminalPreviewState = url.searchParams.get("state") ?? "";
    terminalPreviewRoot = path.endsWith("/root");
    return null;
  }
  if (path.startsWith("/addons/terminal/assets/")) return null;
  // The header's root shell control shows on a page opened with ?root.
  if (path === "/addons/terminal/api/root-access") {
    const granted = new URL(req.headers.get("referer") ?? "http://x/").searchParams.has("root");
    return Response.json({ ok: true, data: { granted, problem: null } });
  }
  // The root popup's verification: `?state=passkey` offers a passkey too, `?state=untrusted` says why it does not.
  if (path === "/addons/terminal/api/root-auth-options") {
    return Response.json({ ok: true, data: { challenge: "cHJldmlldw", keys: terminalPreviewState === "passkey" ? ["cHJldmlldw"] : [],
      ...terminalPreviewState === "untrusted" ? { untrusted: true } : {} } });
  }
  if (path === "/addons/terminal/api/root-auth-verify") {
    return Response.json({ ok: true, data: { ticket: "preview-ticket" } });
  }
  if (path === "/addons/terminal/api/sessions" && req.method === "POST") {
    if (terminalPreviewState === "refused") {
      return Response.json({ ok: false, error: "www.example.com cannot be opened: its Unix user has no login shell" }, { status: 400 });
    }
    return Response.json({ ok: true, data: { id: "preview-session-0000000", user: terminalPreviewRoot ? "root" : "example" } });
  }
  if (/\/api\/sessions\/[^/]+\/events$/.test(path)) {
    const encoder = new TextEncoder();
    const state = terminalPreviewState;
    const body = new ReadableStream({
      start(controller) {
        const send = (chunk: string) => controller.enqueue(encoder.encode(chunk));
        // A long retry keeps a dropped stream in its reconnecting state.
        send("retry: 600000\n\n");
        send(`event: session\ndata: ${JSON.stringify(terminalPreviewRoot ? { domain: null, user: "root" } : { domain: "www.example.com", user: "example" })}\n\n`);
        send(`event: reset\nid: 1\ndata: ${Buffer.from(TERMINAL_TRANSCRIPT).toString("base64")}\n\n`);
        if (state === "ended") send(`event: ended\ndata: ${JSON.stringify({ reason: "exit", code: 0 })}\n\n`);
        if (state === "moved") send("event: moved\ndata: {}\n\n");
        if (state === "ended" || state === "moved" || state === "reconnecting") controller.close();
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
  }
  if (path.startsWith("/addons/terminal/api/sessions/")) return new Response(null, { status: 204 });
  return null;
}

// The WordPress Tools API, acting on the sites the page was last drawn with.
// ?mainwp=states turns automation on, ?mainwp=cleanup shows a pending cleanup,
// ?mainwp=connected has nothing left to connect,
// ?mainwp=none has no Dashboard chosen yet, ?mainwp=remote a Dashboard on another server.
function mainwpPreview(url: URL): MainwpView {
  const checkedAt = "2026-10-16T09:00:00Z";
  const entry = (status: MainwpSiteView["status"], ownedConnection = false, seen = true): MainwpSiteView => ({
    status, seen, checkedAt, ownedConnection,
    error: status === "error" ? "the Dashboard could not connect; check the site's HTTPS, firewall and security plugins" : "",
  });
  if (url.searchParams.get("mainwp") === "none") {
    return { enabled: false, dashboard: "", remote: false, cleanup: false, owned: 0, connections: 0, sites: {} };
  }
  if (url.searchParams.get("mainwp") === "connected") {
    const connected = ["shop.example.com", "blog.example.com", "staging.newsletter.example-church-of-the-hills.com", "new.example.com", "waiting.example.com", "removed.example.com", "retry.example.com"];
    return {
      enabled: true, dashboard: "mainwp.example.com", remote: false, cleanup: false, owned: connected.length, connections: connected.length,
      sites: Object.fromEntries([
        ...connected.map((name) => [name, entry("connected", true)]),
        ["www.example.com", entry("connected")], ["network.example.com", entry("unsupported")],
      ]),
    };
  }
  if (url.searchParams.get("mainwp") === "remote") {
    return {
      enabled: true, dashboard: "", remote: true, cleanup: false, owned: 3, connections: 0,
      sites: {
        "shop.example.com": entry("connected"),
        "www.example.com": entry("not-connected"),
        "blog.example.com": entry("inactive"),
        "staging.newsletter.example-church-of-the-hills.com": entry("inactive"),
        "mainwp.example.com": entry("connected"),
        "new.example.com": entry("missing", false, false),
        "removed.example.com": entry("missing"),
        "network.example.com": entry("unsupported"),
        "retry.example.com": { ...entry("error"), error: "MainWP Child could not be activated; check the site in WordPress" },
      },
    };
  }
  return {
    enabled: url.searchParams.get("mainwp") === "states",
    dashboard: "mainwp.example.com",
    remote: false,
    cleanup: url.searchParams.get("mainwp") === "cleanup",
    owned: 1, connections: 1,
    sites: {
      "shop.example.com": entry("connected", true),
      "www.example.com": entry("connected"),
      "blog.example.com": entry("not-connected"),
      "staging.newsletter.example-church-of-the-hills.com": entry("not-connected"),
      "new.example.com": entry("missing", false, false),
      "waiting.example.com": entry("waiting-https", false, false),
      "removed.example.com": entry("missing"),
      "network.example.com": entry("unsupported"),
      "retry.example.com": entry("error"),
    },
  };
}
/** Outlives a visit to the WP Tools page, so its switch shows on the site pages. */
let wpDomainSignIn = true;
let wpCronPreview: WpCronState = { enabled: false, sites: {} };
/** ?wpcron shows the policy on with every kind of site; ?wpcron=removing, off with jobs still to remove. */
function wpCronPreviewState(url: URL, domains: string[]): WpCronState {
  const mode = url.searchParams.get("wpcron");
  if (mode === null) return { enabled: false, sites: {} };
  const record = (status: WpCronSiteRecord["status"], error = ""): WpCronSiteRecord => ({
    status, job: status === "server" ? 1 : null, constant: status !== "multisite", checkedAt: "2026-10-09T08:45:00Z", error,
  });
  const sites = Object.fromEntries(domains.map((domain) => [domain,
    domain === "network.example.com" ? record("multisite")
    : domain === "shop.example.com" ? record("own-job")
    : domain === "retry.example.com" ? record("error", "WP-CLI failed: Error: Strange wp-config.php file: wp-settings.php is not loaded directly.")
    : record("server")]));
  return { enabled: mode !== "removing", sites };
}
let wpToolsPreview = { sites: [] as WpSiteView[], automatic: false, error: "", mainwp: mainwpPreview(new URL("http://localhost")), mainwpError: "" };
// A job advances one site a second from when it was started; ?wpjob=varnish or
// ?wpjob=mainwp draws the page with one part-way through.
type PreviewJob = WpJobView & { startedMs: number; finish: () => void; twoFactor?: boolean };
let wpToolsJobs: Record<"varnish" | "mainwp", PreviewJob | null> = { varnish: null, mainwp: null };
function wpToolsPreviewJob(task: WpJobView["task"], domains: string[], finish: () => void, startedMs = Date.now()): PreviewJob {
  const job: PreviewJob = {
    id: previewJobId(), task, policy: task.startsWith("varnish") ? "varnish" : "mainwp", domains, state: "running", step: "", error: "",
    createdAt: "", startedAt: "", finishedAt: "", completed: 0, total: domains.length, site: domains[0] ?? "", plugins: [], chosenBy: "", result: null,
    startedMs, finish,
  };
  wpToolsJobs[job.policy as "varnish" | "mainwp"] = job;
  return wpToolsPreviewTick(job);
}

/**
 * What the new-site form's choices did, as the WP Tools page lists them. A job
 * the form starts here waits three seconds for its site and then installs a
 * plugin a second; one named "broken" fails, as a zip WordPress refuses would.
 */
let wpNewSiteJobs: PreviewJob[] = [];
/** WP Tools' new-site settings: site managers' Plugins row, two-factor sign-in and the password manager. */
let wpNewSiteSettings: WpNewSiteAccess = { siteManagers: false, twoFactor: true, passwordManager: "bitwarden" };
/** The server's default plugins, and the previewing account's own (null follows the server's). */
const PS = "https://ps.w.org";
let wpServerDefaults: DefaultPlugin[] = [
  { slug: "wordpress-seo", name: "Yoast SEO", activate: true, icon: `${PS}/wordpress-seo/assets/icon-128x128.gif?rev=3419908` },
  { slug: "wp-mail-smtp", name: "WP Mail SMTP", activate: true, icon: `${PS}/wp-mail-smtp/assets/icon-128x128.png?rev=1755440` },
  { slug: "contact-form-7", name: "Contact Form 7", activate: false },
  { slug: "acme-payments", name: "Acme Payments 2.4.1", activate: true, zip: "ac3e".repeat(8) },
];
let wpAccountDefault: DefaultPlugin[] | null = null;
/**
 * The plugins automation installs. ?auto on the form's page stands in for both
 * policies being on; ?mine gives the account a default of its own.
 */
function wpPreviewAutomatic(referer: string | null): string[] {
  return referer && new URL(referer).searchParams.has("auto") ? ["clp-varnish-cache", "mainwp-child"]
    : [...(wpToolsPreview.automatic ? ["clp-varnish-cache"] : []), ...(wpToolsPreview.mainwp.enabled ? ["mainwp-child"] : [])];
}
function wpNewSitePreviewJob(domain: string, plugins: NewSitePlugin[], startedMs = Date.now(), twoFactor = false): PreviewJob {
  const job: PreviewJob = {
    id: previewJobId(startedMs), task: "new-site-plugins", policy: "plugins", domains: [domain], state: "running", step: `Waiting for WordPress on ${domain}`, error: "",
    createdAt: new Date(startedMs).toISOString().slice(0, 19) + "Z", startedAt: "", finishedAt: "", completed: 0, total: 0, site: "", plugins, chosenBy: "", result: null,
    startedMs, finish: () => {}, twoFactor,
  };
  wpNewSiteJobs.unshift(job);
  return wpNewSiteTick(job);
}
function wpNewSiteTick(job: PreviewJob): PreviewJob {
  if (job.state === "done") return job;
  const elapsed = Math.floor((Date.now() - job.startedMs) / 1000) - 3;
  if (elapsed < 0) return job;
  job.total = job.plugins.length;
  job.completed = Math.min(job.total, elapsed);
  job.site = job.plugins[job.completed]?.name ?? "";
  job.step = job.site ? `Installing ${job.completed + 1} of ${job.total}: ${job.site}` : "";
  if (job.completed < job.total) return job;
  job.state = "done";
  job.step = "Finished";
  job.finishedAt = new Date().toISOString().slice(0, 19) + "Z";
  job.result = {
    outcome: "done",
    plugins: job.plugins.map(({ upload: _upload, ...plugin }) => /broken/i.test(plugin.name)
      ? { ...plugin, status: "failed" as const, error: "WP-CLI failed: Error: The plugin could not be activated: Plugin file does not exist." }
      : { ...plugin, status: plugin.activate ? "activated" as const : "installed" as const, error: "" }),
    ...(job.twoFactor ? { twoFactor: { status: "on" as const, error: "" } } : {}),
  } satisfies NewSiteResult;
  return job;
}
function wpNewSiteFinished(domain: string, finishedAt: string, plugins: NewSiteResult["plugins"], chosenBy = ""): PreviewJob {
  return {
    id: `${finishedAt.replace(/[-:]/g, "").slice(0, 15)}Z-0a0b0c`, task: "new-site-plugins", policy: "plugins", domains: [domain], state: "done",
    step: "Finished", error: "", createdAt: finishedAt, startedAt: finishedAt, finishedAt, completed: plugins.length, total: plugins.length, site: "",
    plugins: plugins.map(({ status: _status, error: _error, ...plugin }) => plugin), chosenBy, result: { outcome: "done", plugins }, startedMs: 0, finish: () => {},
  };
}
function wpNewSiteSamples(): PreviewJob[] {
  return [
    wpNewSiteFinished("shop.example.com", "2026-10-28T14:12:31Z", [
      { source: "wordpress.org", slug: "woocommerce", name: "WooCommerce", activate: true, status: "activated", error: "" },
      { source: "wordpress.org", slug: "wordpress-seo", name: "Yoast SEO", activate: true, status: "activated", error: "" },
      { source: "upload", slug: "acme-payments", name: "Acme Payments 2.4.1", activate: false, status: "installed", error: "" },
      { source: "wordpress.org", slug: "akismet", name: "Akismet Anti-spam: Spam Protection", activate: true, status: "present", error: "" },
    ]),
    // Chosen by a site manager, which only WordPress.org plugins can be.
    wpNewSiteFinished("client.example.net", "2026-10-28T08:40:02Z", [
      { source: "wordpress.org", slug: "wp-mail-smtp", name: "WP Mail SMTP", activate: true, status: "activated", error: "" },
    ], "jordan"),
    wpNewSiteFinished("blog.example.com", "2026-10-27T09:03:12Z", [
      { source: "wordpress.org", slug: "contact-form-7", name: "Contact Form 7", activate: true, status: "activated", error: "" },
      { source: "upload", slug: "elementor-pro", name: "Elementor Pro 3.25.0", activate: true, status: "failed", error: "the plugin was installed but WordPress did not activate it" },
    ]),
  ];
}
// Real WordPress.org icon URLs, so the search shows icons when the browser can
// reach ps.w.org; Jeg Kit has none, for the placeholder.
const PREVIEW_DIRECTORY = [
  { slug: "woocommerce", name: "WooCommerce", version: "9.3.3", author: "Automattic", activeInstalls: 7000000, summary: "Everything you need to launch an online store in days and keep it growing for years.", icon: `${PS}/woocommerce/assets/icon.svg?rev=3640790` },
  { slug: "wordpress-seo", name: "Yoast SEO", version: "23.7", author: "Team Yoast", activeInstalls: 10000000, summary: "Improve your WordPress SEO: Write better content and have a fully optimized WordPress site using the Yoast SEO plugin.", icon: `${PS}/wordpress-seo/assets/icon-128x128.gif?rev=3419908` },
  { slug: "contact-form-7", name: "Contact Form 7", version: "6.0", author: "Takayuki Miyoshi", activeInstalls: 10000000, summary: "Just another contact form plugin. Simple but flexible.", icon: `${PS}/contact-form-7/assets/icon.svg?rev=2339255` },
  { slug: "woocommerce-payments", name: "WooPayments: Integrated WooCommerce Payments", version: "8.4.0", author: "Automattic", activeInstalls: 600000, summary: "Securely accept credit and debit cards on your site. Manage transactions without leaving your WordPress dashboard.", icon: `${PS}/woocommerce-payments/assets/icon-128x128.png?rev=3234740` },
  { slug: "mainwp-child", name: "MainWP Child – Securely Connects to the MainWP Dashboard", version: "5.2", author: "MainWP", activeInstalls: 700000, summary: "Provides a secure connection between your MainWP Dashboard and your WordPress sites.", icon: `${PS}/mainwp-child/assets/icon-128x128.png?rev=2734948` },
  { slug: "clp-varnish-cache", name: "CLP Varnish Cache", version: "1.0.3", author: "cloudpanel.io", activeInstalls: 20000, summary: "Purges CloudPanel's Varnish Cache when content changes.", icon: `${PS}/clp-varnish-cache/assets/icon-128x128.png?rev=2825319` },
  { slug: "wp-mail-smtp", name: "WP Mail SMTP by WPForms – The Most Popular SMTP and Email Log Plugin", version: "4.1.1", author: "WP Mail SMTP", activeInstalls: 4000000, summary: "Make email delivery easy for WordPress. Connect with SMTP, Gmail, Outlook, SendGrid, Mailgun, SES, Zoho, + more.", icon: `${PS}/wp-mail-smtp/assets/icon-128x128.png?rev=1755440` },
  { slug: "elementor", name: "Elementor Agent Ready Website Builder", version: "4.4.3", author: "Elementor", activeInstalls: 10000000, summary: "The Elementor Website Builder has it all: drag and drop page builder, pixel perfect design, mobile responsive editing, and more.", icon: `${PS}/elementor/assets/icon-128x128.gif?rev=3444228` },
  { slug: "royal-elementor-addons", name: "Royal Addons for Elementor – Addons and Templates Kit for Elementor", version: "1.7.1074", author: "WP Royal", activeInstalls: 600000, summary: "Elementor templates, Header footer builder, Elementor Post Grid, Woocommerce Grid builder, Slider, Forms, Gallery, Nav menu addons, Elementor widgets.", icon: `${PS}/royal-elementor-addons/assets/icon-128x128.gif?rev=2604295` },
  { slug: "essential-addons-for-elementor-lite", name: "Essential Addons for Elementor – Popular Elementor Templates & Widgets", version: "6.8.13", author: "WPDeveloper", activeInstalls: 1000000, summary: "Elementor addon: 120+ widgets & templates.", icon: `${PS}/essential-addons-for-elementor-lite/assets/icon-128x128.gif?rev=3182943` },
  { slug: "premium-addons-for-elementor", name: "Premium Addons for Elementor – AI-Ready Elementor Addons, Widgets & Templates", version: "4.11.130", author: "Leap13", activeInstalls: 600000, summary: "90+ Elementor widgets & addons, 600+ templates.", icon: `${PS}/premium-addons-for-elementor/assets/icon.svg?rev=3705658` },
  { slug: "header-footer-elementor", name: "Ultimate Addons for Elementor – Widgets, Templates, WooCommerce & Header Footer Builder", version: "2.9.9", author: "Brainstorm Force", activeInstalls: 2000000, summary: "Elementor addons with 18+ free widgets, Header & Footer Builder.", icon: `${PS}/header-footer-elementor/assets/icon-128x128.gif?rev=3278750` },
  { slug: "elementskit-lite", name: "ElementsKit Elementor Addons – Advanced Widgets & Templates Addons for Elementor", version: "4.5.0", author: "Roxnor", activeInstalls: 1000000, summary: "Templates, & 100+ widgets like header-footer, mega menu, custom widget.", icon: `${PS}/elementskit-lite/assets/icon-128x128.gif?rev=2518175` },
  { slug: "jeg-elementor-kit", name: "Jeg Kit for Elementor – Powerful Addons for Elementor, Widgets & Templates for WordPress", version: "3.3.5", author: "jegtheme", activeInstalls: 300000, summary: "Extend Elementor with 68+ widgets, 114 prebuilt demos, Mega Menu Builder, Theme Builder.", icon: "" },
];
function wpToolsPreviewTick(job: PreviewJob): PreviewJob {
  if (job.state === "done") return job;
  job.completed = Math.min(job.total, Math.floor((Date.now() - job.startedMs) / 1000));
  job.site = job.domains[job.completed] ?? "";
  if (job.completed < job.total) return job;
  job.finish();
  job.state = "done";
  job.result = { checked: job.total, installed: 0, connected: job.task === "mainwp-connect" ? job.total : 0, removed: 0, pending: 0, failed: [] };
  finishedWpJobs.set(job.id, job);
  const policy = job.policy as "varnish" | "mainwp";
  if (wpToolsJobs[policy] === job) wpToolsJobs[policy] = null;
  return job;
}
const wpToolsPreviewData = () => {
  for (const job of Object.values(wpToolsJobs)) if (job) wpToolsPreviewTick(job);
  for (const job of wpNewSiteJobs) wpNewSiteTick(job);
  return {
    newSites: wpNewSiteJobs,
    newSiteAccess: wpNewSiteSettings,
    pluginDefaults: { server: wpServerDefaults, automatic: wpPreviewAutomatic(null) }, pluginDefaultsError: "",
    sites: wpToolsPreview.sites,
    varnish: { enabled: wpToolsPreview.automatic, sites: {} },
    varnishError: wpToolsPreview.error,
    mainwp: wpToolsPreview.mainwp, mainwpError: wpToolsPreview.mainwpError,
    domainLink: { signIn: wpDomainSignIn }, domainLinkError: "",
    wpCron: wpCronPreview, wpCronError: "",
    jobs: { varnish: wpToolsJobs.varnish, mainwp: wpToolsJobs.mainwp },
  };
};
async function wpToolsPreviewApi(req: Request, path: string): Promise<Response | null> {
  if (!path.startsWith("/addons/wp-tools/api/")) return null;
  const body = req.method === "POST" ? await req.json().catch(() => ({})) as Record<string, unknown> : {};
  const ok = (data: unknown) => Response.json({ ok: true, data });
  const active = () => ({ status: "active" as const, seen: true, checkedAt: new Date().toISOString(), error: "" });
  const site = wpToolsPreview.sites.find((entry) => entry.domain === body.domain);
  const jobPath = /^\/addons\/wp-tools\/api\/jobs\/([^/]+)$/.exec(path);
  if (jobPath) {
    const newSite = wpNewSiteJobs.find((entry) => entry.id === jobPath[1]);
    if (newSite) return ok({ job: wpNewSiteTick(newSite), log: "" });
    const job = Object.values(wpToolsJobs).find((entry) => entry?.id === jobPath[1]) ?? finishedWpJobs.get(jobPath[1]!);
    if (!job) return Response.json({ ok: false, error: "job not found" }, { status: 404 });
    wpToolsPreviewTick(job);
    return ok({ job, log: "" });
  }
  if (path === "/addons/wp-tools/api/plugin-search") {
    const term = (new URL(req.url).searchParams.get("q") ?? "").toLowerCase();
    // ?offline on the form's page stands in for WordPress.org not answering.
    const referer = req.headers.get("referer");
    if (referer && new URL(referer).searchParams.has("offline")) {
      return Response.json({ ok: false, error: "WordPress.org did not answer the search: The operation timed out." }, { status: 502 });
    }
    const words = term.split(/\s+/).filter(Boolean);
    const automatic = wpPreviewAutomatic(referer);
    return ok({ automatic, plugins: PREVIEW_DIRECTORY.filter((plugin) => words.every((word) => `${plugin.name} ${plugin.slug}`.toLowerCase().includes(word))) });
  }
  const started = (job: PreviewJob) => ok({ job });
  const mainwpTargets = () => wpToolsPreview.sites.map((entry) => entry.domain).filter((domain) => domain !== wpToolsPreview.mainwp.dashboard);
  if (path === "/addons/wp-tools/api/site-kind") {
    const domain = new URL(req.url).searchParams.get("domain");
    return ok({ wordpress: wpToolsPreview.sites.some((entry) => entry.domain === domain) || domain === "www.example.com" });
  }
  if (path === "/addons/wp-tools/api/my-new-site-defaults") {
    const referer = req.headers.get("referer");
    if (req.method === "POST") wpAccountDefault = body.reset === true ? null : body.plugins as DefaultPlugin[];
    else if (referer && new URL(referer).searchParams.has("mine") && !wpAccountDefault) {
      wpAccountDefault = [
        { slug: "woocommerce", name: "WooCommerce", activate: true }, { slug: "wordpress-seo", name: "Yoast SEO", activate: true },
        { slug: "mainwp-child", name: "MainWP Child", activate: true },
      ];
    }
    return ok({ server: wpServerDefaults, account: wpAccountDefault, automatic: wpPreviewAutomatic(referer) });
  }
  switch (path.slice("/addons/wp-tools/api/".length)) {
    case "new-site-defaults":
      wpServerDefaults = Array.isArray(body.plugins) ? body.plugins as DefaultPlugin[] : [];
      return ok({ pluginDefaults: { server: wpServerDefaults, automatic: wpPreviewAutomatic(null) } });
    case "session":
      return Response.json({ ok: true }, { headers: withCsrfCookie({}, "preview-token") });
    case "plugin-upload": {
      // The preview cannot read the zip; a slow second stands in for the upload.
      await Bun.sleep(1000);
      const size = Number(req.headers.get("content-length") ?? 0);
      const id = Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32);
      return ok({ upload: { id, slug: `uploaded-${id.slice(0, 4)}`, name: size % 2 ? "Broken Example" : "Acme Payments", version: "2.4.1", size } });
    }
    case "plugin-discard":
      return ok({ discarded: true });
    case "new-site": {
      const domain = typeof body.domain === "string" ? body.domain : "";
      const chosen = [
        ...(Array.isArray(body.plugins) ? body.plugins as { slug: string; activate: boolean }[] : []).map((plugin) => ({
          source: "wordpress.org" as const, slug: plugin.slug, activate: plugin.activate,
          name: PREVIEW_DIRECTORY.find((entry) => entry.slug === plugin.slug)?.name ?? plugin.slug,
        })),
        ...(Array.isArray(body.uploads) ? body.uploads as { id: string; activate: boolean }[] : []).map((upload) => ({
          source: "upload" as const, slug: `uploaded-${upload.id.slice(0, 4)}`, activate: upload.activate, name: "Acme Payments 2.4.1", upload: upload.id,
        })),
        ...(Array.isArray(body.defaults) ? body.defaults as { id: string; activate: boolean }[] : []).flatMap(({ id, activate }) =>
          wpServerDefaults.filter((plugin) => plugin.zip === id).map(({ slug, name }) => ({ source: "upload" as const, slug, name, activate, upload: id }))),
      ];
      if (domain === "shop.example.com") return Response.json({ ok: false, error: "CloudPanel already has a site called shop.example.com; plugins are chosen here only for a new one" }, { status: 400 });
      const twoFactorUser = (body.twoFactor as { user?: unknown } | undefined)?.user;
      let twoFactor: TwoFactorPlan | null = null;
      if (typeof twoFactorUser === "string" && wpNewSiteSettings.twoFactor) {
        twoFactor = { user: twoFactorUser, secret: totpSecret() };
        if (!chosen.some((plugin) => plugin.slug === TWO_FACTOR_PLUGIN)) {
          chosen.push({ source: "wordpress.org" as const, slug: TWO_FACTOR_PLUGIN, activate: true, name: "Two Factor" });
        }
      }
      // An empty choice only clears an earlier one, as on a box.
      return ok({
        job: chosen.length ? wpNewSitePreviewJob(domain, chosen, Date.now(), Boolean(twoFactor)) : null,
        ...(twoFactor ? { twoFactor: twoFactorSetup(domain, twoFactor) } : {}),
      });
    }
    case "dashboard":
      return ok({ html: wpToolsDashboardBody(wpToolsPreviewData()) });
    case "mainwp-settings":
      wpToolsPreview.mainwp.enabled = body.enabled === true;
      if (body.remote === true) Object.assign(wpToolsPreview.mainwp, { remote: true, dashboard: "" });
      if (typeof body.dashboard === "string") Object.assign(wpToolsPreview.mainwp, { remote: false, dashboard: body.dashboard });
      return ok({});
    case "mainwp-connect": {
      const remote = wpToolsPreview.mainwp.remote;
      const domains = Array.isArray(body.domains) ? body.domains as string[] : [];
      return started(wpToolsPreviewJob("mainwp-connect", domains, () => {
        for (const domain of domains) wpToolsPreview.mainwp.sites[domain] = { status: remote ? "not-connected" : "connected", seen: true, ownedConnection: !remote, checkedAt: new Date().toISOString(), error: "" };
      }));
    }
    case "mainwp-sync": return started(wpToolsPreviewJob("mainwp-check", mainwpTargets(), () => {}));
    case "mainwp-cleanup": return started(wpToolsPreviewJob("mainwp-cleanup", ["shop.example.com"], () => {
      wpToolsPreview.mainwp.enabled = false;
      wpToolsPreview.mainwp.cleanup = false;
      wpToolsPreview.mainwp.owned = 0;
      for (const record of Object.values(wpToolsPreview.mainwp.sites)) {
        if (!record.ownedConnection) continue;
        record.status = "missing";
        record.ownedConnection = false;
      }
    }));
    case "varnish-settings":
      wpToolsPreview.automatic = body.enabled === true;
      return ok({});
    case "wp-cron-settings":
      // The pass is instant here: every site gets its job, or loses it.
      wpCronPreview = body.enabled === true
        ? wpCronPreviewState(new URL("http://localhost/?wpcron"), wpToolsPreview.sites.map((entry) => entry.domain))
        : { enabled: false, sites: {} };
      return ok({ wpCron: wpCronPreview, queued: true });
    case "new-site-settings":
      if (typeof body.siteManagers === "boolean") wpNewSiteSettings.siteManagers = body.siteManagers;
      if (typeof body.twoFactor === "boolean") wpNewSiteSettings.twoFactor = body.twoFactor;
      if (isPasswordManager(body.passwordManager)) wpNewSiteSettings.passwordManager = body.passwordManager;
      return ok({ newSiteAccess: wpNewSiteSettings });
    case "new-site-status": {
      const found = wpNewSiteJobs.find((entry) => entry.id === new URL(req.url).searchParams.get("job"));
      if (!found) return Response.json({ ok: false, error: "no such job" }, { status: 404 });
      const { id, state, step, error, completed, total, site: working, result } = wpNewSiteTick(found);
      return ok({ job: { id, domain: found.domains[0], state, step, error, completed, total, site: working, result } });
    }
    case "domain-link":
      wpDomainSignIn = body.signIn === true;
      return ok({ domainLink: { signIn: wpDomainSignIn } });
    case "varnish-install":
      return started(wpToolsPreviewJob("varnish-install", site ? [site.domain] : [], () => { if (site) site.varnishPlugin = active(); }));
    case "varnish-sync": {
      const eligible = wpToolsPreview.sites.filter((entry) => entry.varnishCache);
      return started(wpToolsPreviewJob("varnish-check", eligible.map((entry) => entry.domain), () => {
        for (const entry of eligible) {
          if (!entry.varnishPlugin) entry.varnishPlugin = { status: "missing", seen: false, checkedAt: new Date().toISOString(), error: "" };
          if (wpToolsPreview.automatic && entry.varnishPlugin.status === "missing" && !entry.varnishPlugin.seen) entry.varnishPlugin = active();
        }
      }));
    }
  }
  return Response.json({ ok: false, error: "the preview cannot sign in to WordPress" }, { status: 400 });
}

const finishedWpJobs = new Map<string, PreviewJob>();

let panelAce: string | null = null;
const panelCss: Record<string, string> = {};

const finishedPreviewJobs = new Set<string>();
let previewEnabled: string[] | null = null;
let phpChanges: ResourceLimitsState | null = null;
const previewDeployments = new Map<string, GitSiteStatus>();
let previewManagerJob: ManagerJobView | null = null;
let previewJobNumber = 0;
const STILL_JOB = "20260910T093000Z-abc123";

/**
 * ?offline is a box that cannot reach GitHub; the fleet shows a creation in
 * progress, a failed one, and an instance whose CloudPanel site was deleted.
 */
let previewAccessPolicy: AccessPolicy = {
  ...defaultAccessPolicy(),
  roles: {
    ROLE_SITE_MANAGER: { ...allOffAccessPolicy().roles.ROLE_SITE_MANAGER, dns: "read", git: "write", maintenance: "write", instatic: "write", stager: "write" },
    ROLE_USER: { ...allOffAccessPolicy().roles.ROLE_USER, dns: "read" },
  },
  users: {
    bob: { dns: "write", maintenance: "read" },
  },
};

function accessPreviewData(url: URL): AccessAdminView {
  const damaged = url.searchParams.has("damaged");
  const empty = url.searchParams.has("empty");
  const many = url.searchParams.has("many");
  const policy = damaged ? defaultAccessPolicy() : previewAccessPolicy;
  const state = {
    policy,
    damaged,
    ...(damaged ? { error: "/var/lib/clp-addons/manager/access.json is not valid JSON" } : {}),
  };
  const allSites = ["www.example.com", "shop.example.com", "static.example.com", "pages.example.com"];
  const rawAccounts: Array<{ userName: string; role: string; active: boolean; sites: "all" | string[] }> = empty ? [] : [
    { userName: "claire", role: "ROLE_SITE_MANAGER", active: true, sites: "all" },
    { userName: "bob", role: "ROLE_USER", active: true, sites: ["www.example.com", "shop.example.com"] },
    { userName: "dave", role: "ROLE_USER", active: false, sites: ["static.example.com"] },
    ...(many ? [
      { userName: "emma", role: "ROLE_USER", active: true, sites: ["pages.example.com"] },
      { userName: "frank", role: "ROLE_SITE_MANAGER", active: true, sites: "all" as const },
      { userName: "grace", role: "ROLE_USER", active: true, sites: [] },
    ] : []),
  ];
  return {
    policy,
    damaged,
    ...(state.error ? { error: state.error } : {}),
    enabled: ["dns", "git", "maintenance", "instatic", "stager"],
    sites: allSites,
    users: rawAccounts.map((account) => ({
      ...account,
      overrides: damaged ? {} : (policy.users[account.userName] ?? {}),
      effective: effectiveRoleGrants(state, account.active ? account.role : null, account.userName),
    })),
  };
}

/** ?unconfigured, ?pending, ?ssl-retry, ?ask, ?problem; ?access=read for a read-only viewer. */
function dnsSitePreviewDetail(domain: string, url: URL): SiteDnsDetail {
  if (url.searchParams.has("unconfigured")) {
    return {
      domain,
      siteType: "php",
      httpRole: null,
      mailRole: null,
      managed: false,
      automatic: false,
      connected: false,
      zone: null,
      status: { label: "Not managed", tone: "muted", hint: "DNS is not connected to a provider yet." },
      ready: false,
      readyReason: "DNS is not configured for this site",
      wildcard: null,
      wildcardBlocked: null,
      records: [],
      verificationTxt: [],
      ssl: { installed: false, state: "Self-signed", canRetry: false, certificateNames: [] },
      problems: [],
      checkedAt: null,
      liveRead: false,
    };
  }
  const pending = url.searchParams.has("pending");
  const retry = url.searchParams.has("ssl-retry");
  const ask = url.searchParams.has("ask");
  const problems = url.searchParams.has("problem") ? [`${domain} is delegated to other nameservers; manage its records there`] : [];
  return {
    domain,
    siteType: "php",
    httpRole: "Web",
    mailRole: "Google Workspace",
    managed: true,
    automatic: !ask,
    connected: true,
    zone: {
      name: "example.com",
      status: pending ? "pending" : "active",
      nameServers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
      provider: "Cloudflare",
    },
    status: problems.length ? { label: "Needs attention", tone: "bad", hint: problems[0]! }
      : pending ? { label: "Zone pending", tone: "warn", hint: "Set these nameservers at the registrar." }
        : ask ? { label: "1 change pending", tone: "warn", hint: "DNS is set to Ask first." }
          : { label: "In sync", tone: "ok", hint: "example.com" },
    ready: !pending && !problems.length,
    readyReason: pending ? "Zone example.com is pending; set its nameservers at the registrar" : "DNS is in place",
    wildcard: null,
    wildcardBlocked: null,
    records: [
      { type: "A", name: domain, content: "203.0.113.10", ttl: 1, proxied: true, priority: null, status: "ok" },
      { type: "AAAA", name: domain, content: "2001:db8::10", ttl: 1, proxied: true, priority: null, status: "ok" },
      { type: "MX", name: domain, content: "smtp.google.com", ttl: 300, priority: 1, ...ask ? { status: "differs" as const, current: "mail.example.net · priority 10 · TTL 300" } : { status: "ok" as const } },
      ...url.searchParams.has("extra") ? [{ type: "A", name: `old.${domain}`, content: "198.51.100.7", ttl: 300, proxied: false, priority: null, status: "extra" as const }] : [],
    ],
    verificationTxt: [
      { id: "t1", name: domain, content: "google-site-verification=example-preview-token-1234", ttl: 300 },
      { id: "t2", name: `_verify.${domain}`, content: "stripe-verification=example-preview-5678", ttl: 300 },
    ],
    ssl: pending
      ? { installed: false, state: "Waiting for DNS: Zone example.com is pending; set its nameservers at the registrar", canRetry: false, certificateNames: [domain] }
      : retry
        ? { installed: false, state: "Using self-signed placeholder certificate", canRetry: true, certificateNames: [domain] }
        : { installed: true, state: "Let's Encrypt or custom certificate installed", canRetry: false, certificateNames: [domain] },
    problems,
    checkedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
    liveRead: true,
  };
}

function instaticDashboard(url?: URL): string {
  const offline = url?.searchParams.has("offline");
  const readOnly = url?.searchParams.get("access") === "read";
  const available: AvailableTags = offline ? { tags: ["0.0.18"], latest: null, source: "fallback" } : versions;
  const jobs: InstaticJobView[] = [
    { ...instaticCreationJob, id: "preview-instatic-job", domain: "blog.example.com", state: "running", step: "downloading 0.0.19" },
    { ...instaticCreationJob, id: "preview-instatic-failed", domain: "news.example.com", state: "failed", step: "", error: "health check failed for news.example.com" },
    // ?updates: one site updating now and one whose update was rolled back.
    ...url?.searchParams.has("updates") ? [
      { ...instaticCreationJob, kind: "update" as const, id: "preview-update-docs", domain: "docs.example.com", tag: "0.0.19", fromTag: "0.0.18", state: "running" as const, step: "waiting for health check" },
      { ...instaticCreationJob, kind: "update" as const, id: "preview-update-failed", domain: "preview.example.com", tag: "0.0.19", fromTag: "0.0.18", state: "failed" as const, step: "", error: "health check failed for preview.example.com at 0.0.19; previous instance preserved" },
    ] : [],
    // ?archives: a snapshot being taken, one that failed, and a deletion.
    ...url?.searchParams.has("archives") ? [
      { ...instaticCreationJob, kind: "snapshot" as const, id: "preview-snapshot", domain: "docs.example.com", state: "running" as const, step: "copying and compressing the site's data" },
      instaticFailedSnapshot,
      { ...instaticCreationJob, kind: "delete" as const, id: "preview-delete", domain: "old.example.com", state: "running" as const, step: "archiving instance data before deletion" },
    ] : [],
    // ?moving: a site leaving Docker, and one that could not.
    ...url?.searchParams.has("moving") ? [
      { ...instaticCreationJob, kind: "move" as const, id: "preview-move", domain: "docs.example.com", tag: "0.0.18", state: "running" as const, step: "waiting for health check" },
      { ...instaticCreationJob, kind: "move" as const, id: "preview-move-failed", domain: "preview.example.com", tag: "0.0.18", state: "failed" as const, step: "", error: "health check failed for preview.example.com at 0.0.18; previous instance preserved" },
    ] : [],
    ...instaticArchiveJobs,
  ];
  return dashboardView(
    [...instances.map((i) => url?.searchParams.has("moving") && i.tag === "0.0.18" ? { ...i, docker: true } : i), { ...instances[0]!, domain: "old.example.com", tag: "0.0.18", panelSite: false }],
    available,
    jobs,
    // ?docker: what earlier releases installed, with nothing left in it.
    readOnly ? { canWrite: false, canCreate: false } : { dockerUnused: url?.searchParams.has("docker") },
  );
}

async function repaintPreviewMutation(req: Request, url: URL): Promise<Response | null> {
  if (req.method === "GET") return null;
  const path = url.pathname;
  const source = new URL(req.headers.get("referer") || url);
  const body = await req.json().catch(() => ({})) as Record<string, any>;
  if (path === "/addons/api/access" && req.method === "POST") {
    try {
      previewAccessPolicy = parseAccessPolicy(body, { requireAllAddons: true });
      const data = accessPreviewData(source);
      return Response.json({ ok: true, data, html: accessContent(data) });
    } catch (error) {
      return Response.json({ ok: false, error: error instanceof Error ? error.message : "invalid policy" }, { status: 400 });
    }
  }
  if (path === "/addons/system-tweaks/api/panel-php") {
    panelPhpChoice = String(body.php ?? "");
    const state = { ...systemTweaksPreviewState(source), panelPhp: panelPhpPreviewStatus(source) };
    systemTweaksPreview = state;
    return Response.json({ ok: true, html: systemTweaksDashboardView(state) });
  }
  if (path === "/addons/security-keys/api/settings") {
    const settings = { roles: Array.isArray(body.roles) ? body.roles : [], syncedPasskeys: body.syncedPasskeys === true };
    return Response.json({ ok: true, html: securityKeysDashboardView({ users: securityKeysPreviewUsers(source), settings }) });
  }
  return gitPreviewMutation(req, path, source, body)
    ?? maintenancePreviewMutation(path, source, body)
    ?? instaticPreviewMutation(path, body)
    ?? phpPreviewMutation(path, source, body)
    ?? systemTweaksPreviewMutation(path, source, body)
    ?? managerPreviewMutation(path, source, body);
}

function gitPreviewMutation(req: Request, path: string, source: URL, body: Record<string, any>): Response | null {
  const gitRoute = path.match(/^\/addons\/git\/api\/sites\/([^/]+)\/(config|key|webhook)$/);
  if (gitRoute) {
    const domain = decodeURIComponent(gitRoute[1]!);
    const site = structuredClone(gitPreviewSites(source).find((site) => site.domain === domain));
    if (!site) return Response.json({ ok: false, error: "No preview site" }, { status: 404 });
    const verb = gitRoute[2];
    if (verb === "config") {
      site.configured = req.method !== "DELETE";
      site.config = site.configured
        ? {
            domain, remote: body.remote, branch: body.branch, directory: body.directory || "",
            postDeploy: body.postDeploy || "", updatedAt: "", webhook: site.config?.webhook ?? null,
          }
        : null;
    } else if (verb === "key") {
      site.publicKey = "ssh-ed25519 PreviewReplacementKey" + (++previewJobNumber);
    } else if (site.config) {
      site.config.webhook = req.method === "DELETE" ? null
        : { token: "PreviewWebhook" + (++previewJobNumber), lastDeliveryAt: "", lastDelivery: "", lastDeliveryJob: "" };
    }
    gitChanges.set(domain, site);
    return Response.json({ ok: true, data: { site }, html: gitSiteView(site, gitPreviewLog(site)) });
  }
  if (path === "/addons/git/api/deployments") {
    const site = structuredClone(gitPreviewSites(source).find((site) => site.domain === body.domain));
    if (!site?.config) return Response.json({ ok: false, error: "No repository configured" }, { status: 400 });
    const id = "20261021T120000Z-" + (++previewJobNumber).toString(16).padStart(6, "0");
    site.lastJob = {
      id, domain: site.domain, kind: "deploy", state: "running", step: "Fetching repository", startedBy: "operator",
      createdAt: new Date().toISOString(), startedAt: "", finishedAt: "", error: "", result: null,
    };
    gitChanges.set(site.domain, site);
    previewDeployments.set(id, site);
    return Response.json({ ok: true, data: { job: id } });
  }
  return null;
}

function instaticPreviewMutation(path: string, body: Record<string, any>): Response | null {
  const instanceRoute = path.match(/^\/addons\/instatic\/api\/instances\/([^/]+)\/(start|stop|restart|recreate|update|delete|snapshot)$/);
  if (instanceRoute) {
    const domain = decodeURIComponent(instanceRoute[1]!);
    const instance = instances.find((instance) => instance.domain === domain);
    if (!instance) return Response.json({ ok: false, error: "No preview instance" }, { status: 404 });
    const verb = instanceRoute[2];
    if (verb === "delete" || verb === "snapshot") {
      const job: InstaticJobView = { ...instaticCreationJob, kind: verb, id: `preview-archive-${instaticArchiveJobs.length}`, domain, tag: instance.tag,
        state: "running", step: "copying and compressing the site's data", createdAt: new Date().toISOString() };
      instaticArchiveJobs.push(job);
      setTimeout(() => {
        Object.assign(job, { state: "done", step: "", archive: instaticArchivePath(verb, domain) });
        if (verb === "delete") instances.splice(instances.indexOf(instance), 1);
      }, 4000);
      return Response.json({ ok: true, data: { job: job.id, domain }, html: instaticDashboard() });
    }
    if (verb === "update") instance.tag = body.tag;
    else instance.state = verb === "stop" ? "exited" : "running";
    return Response.json({ ok: true, data: { domain }, html: instaticDashboard() });
  }
  return null;
}

function phpPreviewMutation(path: string, source: URL, body: Record<string, any>): Response | null {
  if (path.startsWith("/addons/resource-limits/api/")) {
    const state = phpChanges ?? structuredClone(resourceLimitsPreviewState(source));
    if (path.endsWith("/memory") && !("error" in state.memory)) state.memory = memoryPreviewState(source, { ...state.memory.settings, ...body });
    else if (path.endsWith("/mysql-restart") && !("error" in state.memory)) state.memory.mysql.pending = false;
    else if (path.endsWith("/default")) state.defaultCategoryId = body.categoryId;
    else if (path.endsWith("/storage")) {
      const over = storagePreview("review", state.sites, state.categories);
      state.storage = !body.on ? storagePreview("", []) : body.over ? { ...over, stage: "on", over: [] } : over;
    } else if (path.endsWith("/assign")) {
      const category = state.categories.find((category) => category.id === body.categoryId);
      state.sites.forEach((site) => {
        if (!body.domains.includes(site.domain)) return;
        site.categoryId = category?.id ?? null;
        site.categoryName = category?.name ?? null;
        if (site.current) site.current = category?.profile ?? STOCK_PROFILE;
        site.drifted = false;
      });
    } else if (path.endsWith("/categories/delete")) {
      state.categories = state.categories.filter((category) => category.id !== body.id);
    } else if (path.endsWith("/categories")) {
      const category = { id: body.id || "preview-category", name: body.name, description: body.description, profile: body.profile, storage: body.storage };
      state.categories = state.categories.filter((entry) => entry.id !== category.id).concat(category);
    } else return null;
    for (const { domain, categoryId } of state.sites) {
      const site = state.storage.sites[domain];
      if (!site) continue;
      site.limit = (state.categories.find((category) => category.id === categoryId)?.storage ?? 0) * GB;
      site.level = levelOf(site.limit ? ((site.files ?? 0) + (site.databases ?? 0)) / site.limit : 0);
    }
    phpChanges = state;
    return Response.json({ ok: true, data: { ...state, failures: [] }, html: resourceLimitsDashboardView(state) });
  }
  return null;
}

/** What the checks find on the preview's server, in the addons' own steps; one left out here is not listed, as on another host. */
const SETUP_PREVIEW_FOUND: Record<string, SetupCheck> = {
  "remote-backups": { state: "todo", reason: "Sites are backed up on this server only" },
  "dns-connection": { state: "done", reason: "Cloudflare: Agency" },
  "panel-hostname": { state: "todo", reason: "Enter k7m2p9x4.example.com under Admin → Settings → Custom Domain in CloudPanel" },
  "dns-automatic": { state: "todo", reason: "DNS asks before it changes records" },
  "netcup-firewall": { state: "todo", reason: "Visitors who go around Cloudflare still reach this server" },
  "sites-proxied": { state: "todo", reason: "blog.example.com and shop.example.org do not go through Cloudflare", href: "/addons/dns/#sites", linkLabel: "Open DNS" },
  "sites-cloudflare-only": { state: "todo", reason: "www.example.com and docs.example.org also answer visitors who go around Cloudflare" },
  "smtp-sites": { state: "todo", reason: "blog.example.com, docs.example.org, shop.example.org and 2 more send straight from this server" },
  "wordpress-plugins": { state: "todo", reason: "No plugins are chosen" },
  "cloudflare-edge": { state: "todo", reason: "Review and approve Cloudflare edge defaults once so new zones inherit them automatically" },
  "panel-gate": { state: "todo", reason: "Anyone can reach CloudPanel's sign-in on port 8443" },
  passkeys: { state: "todo", reason: "No administrator has a security key yet" },
  "auto-ssl": { state: "todo", reason: "New sites start on a self-signed certificate" },
  "php-limits": { state: "done", reason: "New sites join Standard" },
  "smtp-relay": { state: "done", reason: "Relay: Example Mail" },
  "smtp-new-sites": { state: "todo", reason: "New sites join no profile" },
  "panel-cert": { state: "done", reason: "The panel serves a certificate made for this server" },
  "login-jails": { state: "todo", reason: "fail2ban is not installed" },
  "real-ip": { state: "done", reason: "Visitor IP headers are trusted only from local and private proxies" },
  phpmyadmin: { state: "done", reason: "phpMyAdmin restrictions are active" },
  updates: { state: "todo", reason: "Updates are installed by hand" },
};
const setupPreviewSteps = [
  ...CORE_SETUP.map((step) => ({ step, addon: null })),
  ...Object.values(ADDONS).flatMap((spec) => (spec.setup ?? []).map((step) => ({ step, addon: { name: spec.name, title: spec.title, enabled: true } }))),
].flatMap(({ step: { id, title, href, why, requires }, addon }): SetupItem[] => SETUP_PREVIEW_FOUND[id]
  ? [{ id, title, href, ...(why ? { why } : {}), ...(requires ? { requires } : {}), addon, ...SETUP_PREVIEW_FOUND[id] }] : []);
const SETUP_PREVIEW_ACTIONS: ActionItem[] = [
  {
    id: "step-up", addon: null, title: "New admin alex",
    reason: "Its 2FA cannot confirm switching a protection off or raising delegated access until 2026-12-28 03:15 UTC. If you know this account, root can check its 2FA with clp-addons step-up and make it count now with clp-addons step-up trust alex; if not, remove it.",
    href: "/admin/users", label: "Open Users",
  },
  {
    id: "default-server", addon: { name: "system-tweaks", title: "System Tweaks" }, title: "Unknown hostnames reach a site",
    reason: "No server refuses them on port 443, so a domain pointed at this server reaches a site's PHP",
    href: "https://github.com/7heMech/cloudpanel-addons/blob/main/docs/system-tweaks.md#unknown-hostnames", label: "How to fix ↗",
  },
  {
    id: "dns-permissions", addon: { name: "dns", title: "DNS" }, title: "Cloudflare token needs a permission",
    reason: "Agency's token lacks API Tokens: Read, which this release uses to check what the token may do", href: "/addons/dns/#dns-connection",
  },
];
const SETUP_PREVIEW_2FA: ActionItem = {
  id: "step-up-2fa", addon: null, title: "Set up 2FA", quiet: true,
  reason: "Your 2FA code or a passkey confirms switching a protection off or raising delegated access, and your account has neither. 2FA you add counts after 24 hours.",
  href: "/security", label: "Open Account → Security",
};
const SETUP_PREVIEW_DONE: Record<string, string> = {
  "dns-connection": "Cloudflare: Agency",
  "panel-hostname": "CloudPanel answers at panel.example.com", "login-jails": "Failed panel logins are banned", updates: "Security updates install automatically",
  "sites-proxied": "Every site with a DNS record goes through Cloudflare; 2 hostnames have none",
  "sites-cloudflare-only": "The netcup firewall does this for every site", "smtp-sites": "Every site is in a mail profile",
  "wordpress-plugins": "New WordPress sites get Yoast SEO and CLP Varnish Cache",
  "netcup-firewall": "Only Cloudflare reaches the sites", "panel-gate": "CloudPanel answers only through panel.example.com", "cloudflare-edge": "Full (strict), Always Use HTTPS",
  passkeys: "admin has a security key", "remote-backups": "On, to amazon_s3",
  "dns-automatic": "New sites get Web's records", "auto-ssl": "New sites get a Let's Encrypt certificate",
  "smtp-new-sites": "New sites send through Example Mail",
};
const DEFAULT_PREVIEW_ENABLED = "system-tweaks,firewall,dns,resource-limits,stager,maintenance,git,instatic";
function initialPreviewEnabled(params: URLSearchParams): string[] {
  if (params.has("empty")) return [];
  return (params.get("enabled") ?? DEFAULT_PREVIEW_ENABLED).split(",").filter(Boolean);
}

const SETUP_PREVIEW_RELEASE = "2.5.0";
const SETUP_PREVIEW_USER = "admin";
const setupPreviewPrefs: {
  /** Null until a button changes them, which `?guides=` sets for the page. */
  guides: Set<string> | null;
  skipped: Set<string>;
  usageSharing: { answered: boolean; enabled: boolean } | null;
  usageSharingParam: string | null;
  /** `?firstrun` shows the release's pop-up until it is answered. */
  firstRunDone: boolean;
  firstRunAgain: boolean;
} = { guides: null, skipped: new Set<string>(["updates"]), usageSharing: null, usageSharingParam: null, firstRunDone: false, firstRunAgain: false };

/**
 * Setup opens with no guide started; ?guides=secure,mail starts those.
 * ?setup=fresh shows an unconfigured server with prerequisites blocking later steps,
 * ?setup=done shows a server with every checked step done, ?setup=fallback one
 * whose DNS token lacks a permission a newer release needs, and ?setup=off root's
 * switch off. ?action=mixed adds Action needed, ?action=only with every
 * checked step done, ?action=2fa only the suggestion to set up 2FA. ?share=ask|on|off picks the
 * usage-sharing state (unanswered by default on fresh/default, answered on done).
 * ?firstrun opens the pop-up of a fresh install on any addon page: usage
 * sharing, then the guides; ?firstrun=update the one after an update, which asks
 * about usage sharing first unless ?share=on|off or it was answered. ?fail
 * refuses its answer. A link out of Setup,
 * or ?clp-setup=<step> by hand, opens the bar back to it.
 */
function setupPreviewView(page: URLSearchParams, trackShareParam = true): SetupView {
  const action = page.get("action");
  const scenario = action === "only" ? "done" : page.get("setup");
  const fresh = scenario === "fresh" || scenario === "tunnel";
  const enabledAddons = previewEnabled ?? (page.has("empty") ? [] : null) ?? ["system-tweaks", "firewall", "dns", "panel-tweaks", "resource-limits", "smtp", "wp-tools"];
  const shareParam = page.get("share");
  if (trackShareParam && shareParam !== setupPreviewPrefs.usageSharingParam) {
    setupPreviewPrefs.usageSharingParam = shareParam;
    setupPreviewPrefs.usageSharing = null;
  }
  const initialShare = shareParam === "ask"
    ? { answered: false, enabled: false }
    : shareParam === "on"
      ? { answered: true, enabled: true }
      : shareParam === "off"
        ? { answered: true, enabled: false }
        : scenario === "done"
          ? { answered: true, enabled: true }
          : { answered: false, enabled: false };
  const shareState = setupPreviewPrefs.usageSharing ?? initialShare;
  const activity: Record<string, Record<string, number>> = shareState.enabled
    ? { dns: { assign: 2, list: 14 }, firewall: { list: 6, set: 1 }, "system-tweaks": { state: 9 } }
    : {};
  const usageSharing = {
    ...shareState,
    lastSentAt: shareState.enabled ? "2026-11-28T00:07:12.000Z" : null,
    payload: {
      version: "2.5.0",
      channel: "stable" as const,
      arch: "x64",
      usage: {
        id: shareState.enabled ? "3f9c1e7a2b6d4058a1c9e0f7b2d4a6c8" : ID_PLACEHOLDER,
        cloudpanel: "2.5.4",
        addons: [...enabledAddons].sort(),
        activity,
      },
    },
  };
  const enabledSet = new Set(enabledAddons);
  const freshReasons: Record<string, string> = {
    "dns-connection": "No DNS connection yet",
    "panel-hostname": "Point a hostname at this server in DNS, then set Custom Domain in CloudPanel",
    "panel-cert": "The panel serves CloudPanel's default certificate",
    "real-ip": "Untrusted visitor IP headers are accepted",
    phpmyadmin: "phpMyAdmin restrictions are off",
    "php-limits": "New sites keep CloudPanel's PHP limits",
    "smtp-relay": "Sites send mail straight from this server",
  };
  const found = setupPreviewSteps.map((step): SetupItem => {
    const addon = step.addon ? { ...step.addon, enabled: enabledSet.has(step.addon.name) } : null;
    let mapped: SetupItem = { ...step, addon };
    if (fresh) {
      mapped = { ...mapped, state: "todo", reason: freshReasons[step.id] ?? step.reason, ...(step.id === "panel-hostname" ? { href: "/admin/settings" } : {}) };
    } else if (scenario === "fallback" && step.id === "dns-connection") {
      mapped = { ...mapped, state: "todo", reason: "Agency's token lacks API Tokens: Read, which DNS now needs to show the token's permissions" };
    } else if (scenario === "done" || scenario === "fallback") {
      mapped = { ...mapped, state: "done", reason: SETUP_PREVIEW_DONE[step.id] ?? step.reason };
    }
    if (fresh && (step.id === "netcup-firewall" || step.id === "cloudflare-edge")) mapped = { ...mapped, state: "na", reason: "Only for sites behind Cloudflare, which is not connected" };
    if (addon && !addon.enabled && mapped.state === "todo") mapped = { ...mapped, reason: `${addon.title} is off` };
    return mapped;
  });
  const steps = found.map((step): SetupItem => {
    const blockedBy = found.filter((other) => step.state !== "done" && step.requires?.includes(other.id) && other.state !== "done").map(({ id, title }) => ({ id, title }));
    if ((step.state === "todo" || blockedBy.length) && setupPreviewPrefs.skipped.has(step.id)) return { ...step, state: "skipped" };
    return blockedBy.length ? { ...step, state: "blocked", blockedBy, reason: `Needs ${blockedBy.map(({ title }) => title).join(" and ")} first` } : step;
  });
  const base: SetupView = {
    off: scenario === "off",
    actions: action === "2fa" ? [SETUP_PREVIEW_2FA] : action ? SETUP_PREVIEW_ACTIONS : [],
    steps: scenario === "off" ? [] : steps,
    enabledAddons,
    guides: [...setupPreviewPrefs.guides ?? (page.get("guides") ?? "").split(",").filter(Boolean)].sort(),
    skippedIds: [...setupPreviewPrefs.skipped].sort(),
    ...(scenario === "off" ? {} : { usageSharing }),
    news: { since: page.get("since") ?? (page.get("firstrun") === "update" || page.has("unread") ? "2.1.3" : SETUP_PREVIEW_RELEASE), seen: [] },
    context: {
      customDomain: scenario === "done" || scenario === "fallback" ? { name: "panel.example.com", issued: true } : null,
      dnsConnected: !fresh,
      dnsAutomatic: scenario === "done" || scenario === "fallback",
      dnsPanelHost: scenario === "done" || scenario === "fallback" ? "panel.example.com" : fresh ? null : "k7m2p9x4.example.com",
      dnsZones: fresh ? [] : ["church.example", "example-brand.net", "example.com", "example.net", "example.org"],
      serverIps: { ipv4: "203.0.113.10", ipv6: "2001:db8::10" },
    },
  };
  return scenario === "tunnel" ? applyRequestOrigin(base, "clp-stg.example.dev") : base;
}

/**
 * The switches of the page last opened. Addon pages send no Referer, so the
 * Setup guide's requests from one read the page's switches from here.
 */
let lastPageParams: URLSearchParams | null = null;
const guidePageParams = (req: Request): URLSearchParams => {
  const ref = req.headers.get("referer");
  return ref ? new URL(ref).searchParams : lastPageParams ?? new URLSearchParams();
};

async function setupPreview(req: Request, url: URL): Promise<Response | null> {
  if (url.pathname === "/addons/api/usage-sharing" && req.method === "POST") {
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    if (typeof body?.enabled !== "boolean") return Response.json({ ok: false, error: "expected enabled" }, { status: 400 });
    const page = guidePageParams(req);
    setupPreviewPrefs.usageSharingParam = page.get("share");
    if (!(body.first === true && setupPreviewPrefs.usageSharing)) setupPreviewPrefs.usageSharing = { answered: true, enabled: body.enabled };
    const view = setupPreviewView(page);
    return Response.json({ ok: true, data: view.usageSharing });
  }
  if (url.pathname === "/addons/api/setup/guide") {
    const page = guidePageParams(req);
    const view = setupPreviewView(page, false);
    const bar = view.off ? "" : url.searchParams.get("bar") ?? "";
    // Usage sharing is asked on addon pages only, as the manager's route does.
    const asks = url.searchParams.get("addons") === "1" || !asksUsageSharing(view);
    const popup = asks && (page.has("firstrun") || setupPreviewPrefs.firstRunAgain) && !setupPreviewPrefs.firstRunDone && !view.off ? firstRunHtml(view, SETUP_PREVIEW_RELEASE) : "";
    const badge = viewerBadge(view, SETUP_PREVIEW_RELEASE, SETUP_PREVIEW_USER);
    if (!popup && !bar) return Response.json({ ok: true, badge });
    return Response.json({ ok: true, badge, ...SETUP_GUIDE, popup, bar: bar ? returnBarHtml(view, bar) : "" });
  }
  if (url.pathname !== "/addons/api/setup") return null;
  if (req.method === "POST") {
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const page = guidePageParams(req);
    if (page.has("fail")) return Response.json({ ok: false, error: "the gateway did not answer" }, { status: 502 });
    if (typeof body.skip === "string") setupPreviewPrefs.skipped.add(body.skip);
    if (typeof body.unskip === "string") setupPreviewPrefs.skipped.delete(body.unskip);
    const before = setupPreviewView(page);
    const started = [body.start].flat().flatMap((id) => typeof id === "string" ? setupGuide(id) ?? [] : []);
    const guides = setupPreviewPrefs.guides = new Set(before.guides);
    for (const guide of started) {
      const items = guideItems(before, guide);
      if (!hasOpenStep(items)) for (const { id } of items) setupPreviewPrefs.skipped.delete(id);
      guides.add(guide.id);
    }
    if (typeof body.stop === "string") guides.delete(body.stop);
    for (const id of finishedGuides(before)) if (!started.some((guide) => guide.id === id)) guides.delete(id);
    if (typeof body.share === "boolean") {
      setupPreviewPrefs.usageSharingParam = page.get("share");
      setupPreviewPrefs.usageSharing ??= { answered: true, enabled: body.share };
    }
    if (typeof body.firstRun === "string") {
      setupPreviewPrefs.firstRunDone = body.firstRun !== "reset";
      setupPreviewPrefs.firstRunAgain = body.firstRun === "reset";
    }
  }
  const view = setupPreviewView(guidePageParams(req));
  return Response.json({
    ok: true,
    data: {
      badge: viewerBadge(view, SETUP_PREVIEW_RELEASE, SETUP_PREVIEW_USER),
      html: setupPanelHtml(view, SETUP_PREVIEW_RELEASE, SETUP_PREVIEW_USER),
      sharing: view.usageSharing?.enabled,
    },
  });
}

function managerPreviewMutation(path: string, source: URL, body: Record<string, any>): Response | null {
  if (path === "/addons/api/addons/news-seen") return Response.json({ ok: true, data: [] });
  const route = path.match(/^\/addons\/api\/addons(?:\/([^/]+))?\/(enable|disable)$/);
  if (route) {
    const names = addonList(route[1] ? [route[1]] : body.addons);
    if (!names) return Response.json({ ok: false, error: "expected addons: known names, each once" }, { status: 400 });
    previewEnabled ??= initialPreviewEnabled(source.searchParams);
    previewManagerJob = switchPreviewJob(route[2]!, names.map((name, index) => [name, index ? "queued" : "running"]));
    return Response.json({ ok: true, data: { jobId: previewManagerJob.id, job: previewManagerJob } });
  }
  if (path === "/addons/api/update") {
    previewManagerJob = {
      id: "20261021T120000Z-" + (++previewJobNumber).toString(16).padStart(6, "0"), addon: "",
      kind: "update", state: "running", step: "Downloading", error: "Preview download failed", createdAt: "", startedAt: "", finishedAt: "",
    };
    return Response.json({ ok: true, data: { jobId: previewManagerJob.id } });
  }
  return null;
}

function finishedPreviewStream(job: { state: string; id: string }, log: string, finish: () => void, state = "done"): Response {
  let timer: ReturnType<typeof setTimeout>;
  const stream = new ReadableStream({
    start(controller) {
      const send = () => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ job, log })}\n\n`));
      send();
      timer = setTimeout(() => {
        job.state = state;
        finish();
        send();
        controller.close();
      }, 500);
    },
    cancel() { clearTimeout(timer); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

/** The job as it is now, and again once its own timer has finished it. */
function instaticArchiveStream(job: InstaticJobView): Response {
  let timer: ReturnType<typeof setInterval>;
  const stream = new ReadableStream({
    start(controller) {
      const send = () => {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ job, log: instaticArchiveLog })}\n\n`));
        if (job.state === "running") return;
        clearInterval(timer);
        controller.close();
      };
      timer = setInterval(send, 500);
      send();
    },
    cancel() { clearInterval(timer); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

// A measurement advances one site a second from when it was started, through
// a box of forty sites.
type PreviewMeasurement = MeasureJobView & { startedMs: number };
let panelTweaksMeasurement: PreviewMeasurement | null = null;
const finishedMeasurements = new Map<string, PreviewMeasurement>();
function panelTweaksPreviewMeasure(startedMs = Date.now()): PreviewMeasurement {
  panelTweaksMeasurement = {
    id: previewJobId(), state: "running", step: "", error: "", createdAt: "", startedAt: "", finishedAt: "",
    completed: 0, total: 40, site: "", result: null, startedMs,
  };
  return panelTweaksPreviewTick(panelTweaksMeasurement);
}
function panelTweaksPreviewTick(job: PreviewMeasurement): PreviewMeasurement {
  if (job.state === "done") return job;
  job.completed = Math.min(job.total, Math.floor((Date.now() - job.startedMs) / 1000));
  job.site = job.completed < job.total ? `site-${String(job.completed + 1).padStart(2, "0")}.example.com` : "";
  if (job.completed < job.total) return job;
  job.state = "done";
  job.result = { measured: job.total - 2, skipped: 2, measuredAt: new Date().toISOString() };
  finishedMeasurements.set(job.id, job);
  if (panelTweaksMeasurement === job) panelTweaksMeasurement = null;
  return job;
}
function panelTweaksPreviewApi(req: Request, path: string): Response | null {
  if (req.method === "POST" && path === "/addons/panel-tweaks/api/measure") {
    const attached = panelTweaksMeasurement !== null;
    return Response.json({ ok: true, data: { job: panelTweaksMeasurement ?? panelTweaksPreviewMeasure(), attached } });
  }
  const jobPath = /^\/addons\/panel-tweaks\/api\/jobs\/([^/]+)$/.exec(path);
  if (!jobPath) return null;
  const job = panelTweaksMeasurement?.id === jobPath[1] ? panelTweaksMeasurement : finishedMeasurements.get(jobPath[1]!);
  if (!job) return Response.json({ ok: false, error: "job not found" }, { status: 404 });
  return Response.json({ ok: true, data: { job: panelTweaksPreviewTick(job), log: "" } });
}

function previewJobEventStream<T extends { state: string; id: string }>(
  req: Request,
  server: { timeout?: (req: Request, seconds: number) => void } | undefined,
  jobSnapshot: T,
  logText: string,
  finishOnReferer?: () => void,
): Response {
  if (finishOnReferer && refererUrl(req, new URL("http://localhost/")).searchParams.has("finish")) {
    return finishedPreviewStream({ ...jobSnapshot, state: "running" }, logText, finishOnReferer);
  }
  if (server && typeof server.timeout === "function") {
    try { server.timeout(req, 0); } catch {}
  }
  return new Response(`data: ${JSON.stringify({ job: jobSnapshot, log: logText })}\n\n`, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", ...SECURITY_HEADERS },
  });
}

function previewFragmentResponse(path: string, url: URL): Response | null {
  const domain = url.searchParams.get("domain") ?? sites[0]!.domain;
  const reply = (frag: unknown) => Response.json(frag, { headers: withCsrfCookie({}, "preview-token") });
  if (path === "/addons/maintenance/fragment") {
    const site = sites.find((candidate) => candidate.domain === domain);
    if (!site) return Response.json({ ok: false, error: "no such site" }, { status: 404 });
    const view = { domain: site.domain, type: site.siteType, user: site.siteUser, enabled: site.domain === sites[0]!.domain, customTemplate: false, bypasses: ["203.0.113.8"], uncovered: null };
    return reply(maintenanceFragment(`Maintenance — ${domain}`, maintenanceSiteView(view, { domain, custom: false, html: maintenancePreviewDefault(url).html }, "203.0.113.8", url.searchParams.has("global"))));
  }
  if (path === "/addons/git/fragment") {
    const list = gitPreviewSites(url);
    const site = list.find((candidate) => candidate.domain === domain) ?? list[0]!;
    return reply(gitFragment(`Git — ${site.domain}`, gitSiteView(site, gitPreviewLog(site))));
  }
  if (path === "/addons/stager/fragment") {
    const site = sites.find((candidate) => candidate.domain === domain);
    if (!site) return Response.json({ ok: false, error: "no such site" }, { status: 404 });
    return reply(stagerFragment(`Staging — ${domain}`, previewSiteStaging(domain, site.siteType, url)));
  }
  if (path === "/addons/dns/fragment") {
    return reply(dnsSiteFragment(`DNS — ${domain}`, dnsSiteView(dnsSitePreviewDetail(domain, url), { canWrite: url.searchParams.get("access") !== "read" })));
  }
  return null;
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT || 4100),
  async fetch(req, server) {
    requestUser.enterWith(SETUP_PREVIEW_USER);
    const url = new URL(req.url);
    accessInUse.enterWith(() => (previewEnabled ?? initialPreviewEnabled(url.searchParams)).some(isDelegatableAddon));
    const path = url.pathname;
    if (req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html")) lastPageParams = url.searchParams;
    const terminalReply = terminalPreview(req, url);
    if (terminalReply) return terminalReply;
    // ?gate=pending draws the card first and then reads it here, as the real page does.
    if (path === "/addons/firewall/api/panel-gate" && req.method === "GET") {
      const page = new URL(req.headers.get("referer") ?? req.url);
      return Response.json({ ok: true, html: firewallPanelGateCard({ ...panelGatePreviewState(null, page.searchParams.get("cf") === "none"), here: panelHerePreview(page), tunnel: tunnelPreview(page) } as PanelGateView) });
    }
    if (path === "/addons/firewall/api/hetzner") return Response.json({ ok: true, ...providerReply("hetzner", hetznerPreviewState("rules", false) as HetznerView) });
    if (path === "/addons/firewall/api/netcup") return Response.json({ ok: true, ...providerReply("netcup", netcupPreviewState("on", false) as NetcupView) });
    if (path === "/addons/firewall/api/edge/review-zones" && req.method === "POST") {
      const { zoneKeys } = await req.json() as { zoneKeys: string[] };
      const view = cloudflareEdgePreviewState(new URL("http://preview/"), true) as EdgePageView;
      const zones = view.zones.filter((zone) => zoneKeys.includes(zone.zoneKey));
      const subject = zones.length === 1 ? zones[0]!.zoneName : `${zones.length} zones`;
      return Response.json({
        ok: true,
        data: {
          review: {
            token: "0".repeat(32), kind: "zone", title: `Confirm changes for ${subject}`,
            text: `Apply ${zones.length} change${zones.length === 1 ? "" : "s"} to ${subject}.`,
            confirmLabel: "Confirm and apply", danger: true, blocked: false,
            warnings: [`${zones.length} destructive change${zones.length === 1 ? "" : "s"} (such as an SSL downgrade, turning Always Use HTTPS off, or removing a rule or skip IP) require your confirmation.`],
            zones,
          },
        },
      });
    }
    const apiReply = await stepUpPreview(req, url)
      ?? await panelAccessPreviewApi(req, path)
      ?? await tunnelPreviewApi(req, path)
      ?? await wpToolsPreviewApi(req, path)
      ?? await redirectsPreviewApi(req, path)
      ?? panelTweaksPreviewApi(req, path)
      ?? await setupPreview(req, url)
      ?? await repaintPreviewMutation(req, url);
    if (apiReply) return apiReply;
    if (req.method !== "GET") return Response.json({ ok: false, error: "UI preview only; no changes were made." }, { status: 409 });
    const logoPreview = /^\/addons\/panel-tweaks\/branding\/preview-header-(light|dark)\.svg$/.exec(path);
    if (logoPreview) {
      const color = logoPreview[1] === "dark" ? "#ffffff" : "#172b4d";
      return new Response(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 32"><text x="110" y="24" text-anchor="middle" font-family="sans-serif" font-size="24" font-weight="700" fill="${color}">Example Hosting</text></svg>`, {
        headers: { "Content-Type": "image/svg+xml" },
      });
    }
    // Proxy CloudPanel demo assets for local UI development preview only.
    if (["/assets/images/logo.svg", "/assets/images/logo-dark.svg", "/assets/images/cloudpanel-cloud.svg", "/assets/images/favicon.svg"].includes(path)) {
      const upstream = await fetch(`https://demo.cloudpanel.io${path}`);
      return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" } });
    }
    if (path.startsWith("/assets/css/") && path.endsWith(".css")) {
      panelCss[path] ??= await (await fetch(`https://demo.cloudpanel.io${path}`)).text();
      return new Response(panelCss[path], { headers: { "Content-Type": "text/css", "Cache-Control": "public, max-age=3600" } });
    }
    if (path === "/assets/js/ace.min.js") {
      if (process.env.PREVIEW_NO_ACE) return new Response("Not found", { status: 404 });
      panelAce ??= await (await fetch(`https://demo.cloudpanel.io${path}`)).text();
      return new Response(panelAce, { headers: { "Content-Type": "text/javascript", "Cache-Control": "public, max-age=3600" } });
    }
    if (["/", "/dashboard"].includes(path)) return Response.redirect("/addons/");
    if (path.startsWith("/addons/terminal/sites/") || path === "/addons/terminal/root" || path.startsWith("/addons/terminal/assets/")) {
      return terminalHandle(req, path.slice("/addons/terminal".length), null, undefined, { user: "admin", roles: ["ROLE_ADMIN"] });
    }
    if (path === "/sites") return htmlReply(withPanelGuide(panelSitesStub(panelTweaksPreviewState(url), url.searchParams.has("dark"), url)));
    if (path === "/addons/api/update") {
      return Response.json({ ok: true, data: refererUrl(req, url).searchParams.has("update") ? { current: "0.9.3", latest: "0.9.4", hasUpdate: true, panel: panelUpdateParts() } : null });
    }
    if (path === "/admin/settings") return htmlReply(withPanelGuide(panelSettingsStub(url.searchParams.has("dark"))));
    if (path === "/site/new/wordpress" || path === "/site/new/wordpress/installed") {
      const dark = url.searchParams.has("dark");
      const page = path.endsWith("/installed")
        ? panelNewSiteDoneStub(url.searchParams.get("site_new_word_press[domainName]") ?? url.searchParams.get("domain") ?? "", dark)
        : panelNewSiteStub(url, dark);
      return htmlReply(withCurrentPage(withPanelHeader(page), "/sites"), true);
    }
    if (path === "/login" || path === "/security") {
      const dark = url.searchParams.has("dark");
      return htmlReply(path === "/login" ? panelLoginStub(dark) : withCurrentPage(withPanelHeader(panelSecurityStub(dark))));
    }
    if (path === "/addons/security-keys/api/keys") {
      const ref = refererUrl(req, url);
      const users = securityKeysPreviewUsers(ref);
      return Response.json({ ok: true, data: { keys: users[0]?.keys ?? [], canAdd: !ref.searchParams.has("role-off"), syncedPasskeys: !ref.searchParams.has("hardware-only"), emailsTo: ref.searchParams.has("no-emails") ? null : "anna@example.com" } });
    }
    if (path === "/addons/panel-tweaks/api/panel") {
      return Response.json({ ok: true, data: panelTweaksPreviewState(refererUrl(req, url)) });
    }
    const panelSite = /^\/site\/([^/]+)\/([^/]+)$/.exec(path);
    if (panelSite) {
      const domain = decodeURIComponent(panelSite[1]!);
      const site = sites.find((candidate) => candidate.domain === domain) ?? sites[0]!;
      return htmlReply(panelSiteStub(
        { domain: site.domain, user: site.siteUser, type: site.siteType, varnishCache: siteVarnish[site.domain] === true },
        panelSite[2]!, WORDPRESS_APPLICATIONS.includes(site.application),
      ));
    }
    if (path === "/addons/maintenance/ace/mode-html.js") {
      return staticAssetResponse(req, ACE_MODE_HTML_PATH, "text/javascript; charset=utf-8");
    }
    const fragment = previewFragmentResponse(path, url);
    if (fragment) return fragment;
    if (path.startsWith("/addons/api/jobs/") && path.includes(STILL_JOB)) {
      return new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } });
    }
    if (path.startsWith("/addons/api/jobs/") && previewManagerJob) {
      return previewManagerJob.kind === "update"
        ? finishedPreviewStream(previewManagerJob, "Addon updated", () => {}, "failed") : switchPreviewStream(previewManagerJob);
    }
    if (path === "/addons/git/api/view") {
      const sourceUrl = refererUrl(req, url);
      const all = gitPreviewSites(sourceUrl);
      const site = all.find((candidate) => candidate.domain === url.searchParams.get("domain"));
      const canWrite = (url.searchParams.get("access") ?? sourceUrl.searchParams.get("access")) !== "read";
      const viewSite = site && !canWrite && site.config?.webhook
        ? { ...site, config: { ...site.config, webhook: { ...site.config.webhook, token: "" } } } : site;
      return Response.json({
        ok: true,
        html: viewSite ? gitSiteView(viewSite, gitPreviewLog(viewSite), { canWrite }) : gitFleetView(all.filter((s) => s.configured)),
      });
    }
    if (path === "/addons/git/api/jobs") {
      for (const { lastJob } of previewDeployments.values()) {
        if (lastJob!.finishedAt) continue;
        lastJob!.state = "done";
        lastJob!.finishedAt = new Date().toISOString();
      }
      return Response.json({ ok: true, jobs: gitPreviewSites(refererUrl(req, url)).flatMap(({ lastJob }) => lastJob ?? []) });
    }
    if (path.startsWith("/addons/git/api/jobs/")) {
      const deployment = Array.from(previewDeployments.entries()).find(([id]) => path.includes(id))?.[1];
      if (deployment?.lastJob) {
        return finishedPreviewStream(deployment.lastJob, gitPreviewLog(deployment), () => {
          deployment.lastJob!.finishedAt = new Date().toISOString();
          deployment.commit ??= gitPreviewSites(new URL("http://preview/"))[0]!.commit;
        });
      }
      const gitSite = gitPreviewSites(refererUrl(req, url)).find((s) => s.lastJob && path.includes(s.lastJob.id));
      if (!gitSite?.lastJob) return Response.json({ ok: false, error: "No preview job" }, { status: 404 });
      const gitJob = gitSite.lastJob;
      const gitLog = gitPreviewLog(gitSite);
      if (path.endsWith("/events") || req.headers.get("accept")?.includes("text/event-stream")) {
        if (server && typeof server.timeout === "function") { try { server.timeout(req, 0); } catch {} }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ job: gitJob, log: gitLog })}\n\n`));
            if (gitJob.state !== "running" && gitJob.state !== "queued") controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", ...SECURITY_HEADERS } });
      }
      return Response.json({ ok: true, data: { job: gitJob, log: gitLog } });
    }
    const empty = url.searchParams.has("empty");
    const urgentUpdate = url.searchParams.get("update") === "urgent" || url.searchParams.has("urgent");
    const notice = url.searchParams.has("update") || path === "/addons/update"
      ? { current: "0.9.3", latest: "0.9.4", ...(urgentUpdate ? { urgent: true } : {}) } : null;
    const age = url.searchParams.has("stale") ? 7200 : 30;
    const state = url.searchParams.get("state");
    const currentJob: JobView = !finishedPreviewJobs.has(job.id) && state && ["running", "failed", "queued"].includes(state)
      ? { ...job, state, result: null, finishedAt: "", step: "Copying files", error: state === "failed" ? "Could not copy the source files. The staging site was removed." : "" }
      : job;
    const accessMode = url.searchParams.get("access");
    const canWrite = accessMode !== "read";
    const isAdmin = accessMode === null;
    let html: string;
    if (path === "/addons/update") {
      const jobState = state && ["running", "queued", "failed"].includes(state) ? state : null;
      // ?changes: a release whose addons have notes, so the page lists what changed.
      const [current, latest] = url.searchParams.has("changes") ? ["2.5.0", "2.5.1"] : ["0.9.3", "0.9.4"];
      return themedPage(updatePage(url.searchParams.has("offline") ? null : {
        current, latest: url.searchParams.has("current") ? current : latest, hasUpdate: !url.searchParams.has("current"),
        ...(urgentUpdate && !url.searchParams.has("current") ? { urgent: true } : {}),
      }, current, {
        csrf: "preview-csrf-token",
        job: previewManagerJob?.kind === "update" ? previewManagerJob : jobState ? {
          id: STILL_JOB, kind: "update", addon: "", state: jobState,
          step: "Downloading release", error: jobState === "failed" ? "Could not download the release. Try again later." : "",
          createdAt: "2026-09-10T09:30:00Z", startedAt: "2026-09-10T09:30:01Z", finishedAt: "",
        } : null,
      }), url);
    }
    if (path === "/addons/setup" || path === "/addons/setup/") return themedPage(setupPage(setupPreviewView(url.searchParams), notice, { csrf: "preview-csrf-token", version: SETUP_PREVIEW_RELEASE, user: SETUP_PREVIEW_USER, job: previewManagerJob }), url);
    // ?disabled on an addon's page goes where it does while it is off; any other unknown address is not found.
    const addonName = path.split("/")[2] ?? "";
    if (url.searchParams.has("disabled") && Object.hasOwn(ADDONS, addonName)) return new Response(null, { status: 303, headers: { Location: `/addons/#addon-${addonName}` } });
    if (path === "/addons/missing") return themedPage(notFoundPage(notice, { csrf: "preview-csrf-token" }), url);
    if (path === "/addons/access" || path === "/addons/access/") return themedPage(accessPage(accessPreviewData(url), notice, { csrf: "preview-csrf-token" }), url);
    if (path === "/addons/access/preview") {
      const data = accessPreviewData(url);
      const userName = url.searchParams.get("user") ?? "bob";
      const rawAddon = url.searchParams.get("addon") ?? "dns";
      const domain = url.searchParams.get("domain") ?? "www.example.com";
      const account = data.users.find((u) => u.userName === userName) ?? data.users[0];
      if (!account) {
        return themedPage(accessPreviewPage("Preview", `<div class="card"><h2>No accounts to preview</h2><p class="hint">CloudPanel has no Site Manager or User accounts yet.</p><a class="btn" href="/addons/access#users">Back to Access</a></div>`, "", notice, { csrf: "preview-csrf-token" }), url);
      }
      const addon = (["git", "maintenance", "stager"].includes(rawAddon) ? rawAddon : "dns") as "dns" | "git" | "maintenance" | "stager";
      const eff = account.effective[addon];
      const meta: AccessPreviewMeta = { userName: account.userName, role: account.role, active: account.active, addon, domain, effective: eff, addonEnabled: true };
      const owns = account.sites === "all" || (Array.isArray(account.sites) && account.sites.some((s) => s === domain));
      const denied = url.searchParams.has("denied") || !account.active || eff.level === "off" || !owns;
      let page: Response;
      if (denied) {
        const reasons = [
          !account.active && "This CloudPanel account is inactive.",
          eff.source === "restricted" ? "Stager is restricted to Site Managers and cannot be granted to CloudPanel Users."
            : eff.level === "off" ? `Effective ${addon.toUpperCase()} access for ${account.userName} is Off.` : "",
          !owns && `${domain} is not assigned to ${account.userName} in CloudPanel.`,
        ].filter(Boolean) as string[];
        page = accessPreviewPage(`Preview: ${addon} on ${domain} as ${account.userName}`, accessPreviewDenied(meta, reasons.length ? reasons : ["Preview denial state."]), "", notice, { csrf: "preview-csrf-token" });
      } else {
        const write = eff.level === "write";
        const gSite = addon === "git" ? gitPreviewSites(url).find((c) => c.domain === domain) : undefined;
        const mSite = addon === "maintenance" ? maintenancePreviewFleet(url).sites.find((c) => c.domain === domain) : undefined;
        const [bodyHtml, addonCss] = addon === "dns"
          ? [dnsSiteView(dnsSitePreviewDetail(domain, url), { canWrite: write, preview: true }), DNS_SITE_CSS]
          : addon === "git"
            ? [gSite ? gitSiteView(gSite, gitPreviewLog(gSite), { canWrite: write, preview: true }) : `<div class="card"><h2>No Git Deploy preview for ${esc(domain)}</h2><p class="hint">The preview data has no Git Deploy site with this name.</p></div>`, GIT_VIEWS_CSS]
            : addon === "maintenance"
              ? [mSite ? maintenanceSiteView(mSite, { domain, custom: false, html: maintenancePreviewDefault(url).html }, "", false, { canWrite: write, preview: true, admin: false }) : `<div class="card"><h2>No Maintenance Mode preview for ${esc(domain)}</h2><p class="hint">The preview data has no site with this name.</p></div>`, MAINTENANCE_VIEWS_CSS]
              : [previewSiteStaging(domain, "php", url, { canWrite: write, preview: true }), STAGER_VIEWS_CSS];
        page = accessPreviewPage(`Preview: ${addon} on ${domain} as ${account.userName}`, `${accessPreviewBanner(meta, true)}<div class="access-preview-frame">${bodyHtml}</div>`, addonCss, notice, { csrf: "preview-csrf-token" });
      }
      return themedPage(page, url);
    }
    if (path === "/addons/") {
      const enabledSet = new Set(previewEnabled ?? initialPreviewEnabled(url.searchParams));
      const catalogNames = Object.keys(ADDONS);
      previewAddonFails = url.searchParams.get("fail");
      const stillJob = addonsPagePreviewJob(state);
      for (const item of stillJob?.addons ?? []) {
        if (item.state !== "done") continue;
        if (stillJob!.kind === "enable") enabledSet.add(item.name);
        else enabledSet.delete(item.name);
      }
      const page = indexPage(catalogNames.filter((name) => enabledSet.has(name)), notice, {
        available: catalogNames.filter((name) => !enabledSet.has(name)), job: stillJob ?? previewManagerJob, csrf: "preview-csrf-token",
        // ?news=2.5.0 has new addons too.
        version: url.searchParams.has("news") ? url.searchParams.get("news") || "2.1.0-rc.4" : "2.0.0",
        since: url.searchParams.get("since") ?? (url.searchParams.get("news") ? "2.1.3" : url.searchParams.has("news") ? "2.0.0" : undefined),
        locks: (addon) => (addon === "system-tweaks" ? previewLock(url) : "unlocked"),
        unitInstalled: () => url.searchParams.has("docker"),
        setupOff: () => url.searchParams.get("setup") === "off",
        holds: url.searchParams.has("holds") ? [
          { file: "Frontend/Site/index.html.twig", addons: ["Stager", "WordPress Tools"], reason: "anchor-missing", package: "CloudPanel", recorded: "2.5.4-3+clp-bookworm", installed: "2.5.5-1+clp-bookworm" },
          { file: "/etc/nginx/global_settings", addons: ["Maintenance Mode"], reason: "edited", package: "nginx-common", recorded: "1.26.3-3", installed: "1.26.3-3" },
        ] : [],
      });
      const openDialogParam = url.searchParams.get("confirm");
      const openDialog = openDialogParam ? catalogNames.find((name) => name === openDialogParam) : undefined;
      const body = previewTheme(await page.text(), url);
      if (!openDialog) return new Response(body, { headers: page.headers });
      return htmlReply(body.replace("</body>",
        `<div id="clp-preview-confirm" data-addon="${esc(openDialog)}" hidden></div>`
          + `<script>addEventListener('DOMContentLoaded',function(){var box=document.querySelector('.addon-pick[value="'+document.getElementById('clp-preview-confirm').dataset.addon+'"]');if(!box)return;if(box.hidden)disableMode(true);box.checked=true;box.form.requestSubmit()})</script></body>`));
    }
    if (path === "/addons/maintenance/" || path === "/addons/maintenance") {
      const fleet = maintenancePreviewFleet(url);
      const site = fleet.sites.find((candidate) => candidate.domain === url.searchParams.get("domain"));
      html = maintenanceLayout(
        site ? `Maintenance — ${site.domain}` : "Maintenance Mode",
        site
          ? maintenanceSiteView(site, { domain: site.domain, custom: site.customTemplate, html: site.customTemplate ? PREVIEW_CUSTOM_PAGE : maintenancePreviewDefault(url).html }, "203.0.113.8", fleet.global.global, { canWrite, admin: isAdmin })
          : maintenanceFleetView(fleet, "203.0.113.8"),
        { notice, site: site ? previewSiteContext(site.domain, site.user, site.type, url, isAdmin, ["dns", "maintenance"]) : undefined, admin: isAdmin },
      );
    } else if (path === "/addons/panel-tweaks/preview") {
      return htmlReply(panelTweaksPreviewPage(panelTweaksPreviewState(refererUrl(req, url))));
    } else if (path === "/addons/panel-tweaks/" || path === "/addons/panel-tweaks") {
      html = panelTweaksLayout("Panel Tweaks", panelTweaksDashboardView(panelTweaksPreviewState(url), {
        ...DEFAULT_BRANDING, customCss: true, css: ".header { border-bottom: 2px solid #267ddd; }",
        customLogo: url.searchParams.has("custom-logos"),
        logos: url.searchParams.has("custom-logos") ? { ...DEFAULT_BRANDING.logos, headerLight: "preview-header-light.svg", headerDark: "preview-header-dark.svg" } : DEFAULT_BRANDING.logos,
        footerHtml: '<li><a href="https://example.com/support">Support</a></li>\n<li>© Example Hosting</li>',
      }), { notice, admin: true });
    } else if (path === "/addons/system-tweaks/" || path === "/addons/system-tweaks") {
      systemTweaksPreview = null;
      html = systemTweaksLayout("System Tweaks", systemTweaksDashboardView(systemTweaksPreviewState(url), Date.now(), previewLock(url), "admin"), { notice, admin: true });
    } else if (path === "/addons/terminal/" || path === "/addons/terminal") {
      const rootGrant = url.searchParams.get("root");
      const root = rootGrant === null ? { granted: false, problem: null }
        : { granted: true, problem: rootGrant === "stale" ? "A root terminal needs 2FA: turn it on in Account → Security." : null };
      html = onDomReady(terminalLayout("Terminal", terminalDashboardView(empty ? [] : url.searchParams.has("many")
        ? [...terminalPreviewSites, ...Array.from({ length: 14 }, (_, i) => ({ domain: `site${i + 1}.example.net`, user: `site${i + 1}`, type: "php" }))]
        : terminalPreviewSites, root, "admin"), { notice, admin: true }),
        url.searchParams.has("allow") ? "document.getElementById('root-allow-dialog').showModal()" : "");
    } else if (path === "/addons/wp-tools/" || path === "/addons/wp-tools") {
      wpToolsPreview = {
        sites: wpToolsPreviewSites(url), mainwp: mainwpPreview(url),
        mainwpError: url.searchParams.get("mainwp") === "unreadable" ? "The MainWP settings cannot be read." : "",
        automatic: url.searchParams.has("automatic"),
        error: url.searchParams.get("varnish") === "unreadable" ? "/var/lib/clp-addons/wp-tools/varnish.json cannot be read: the WordPress Varnish settings are invalid" : "",
      };
      if (!empty) {
        for (const domain of ["mainwp.example.com", "new.example.com", "waiting.example.com", "removed.example.com", "network.example.com", "retry.example.com"]) {
          wpToolsPreview.sites.push({ domain, user: domain.split(".")[0]!, varnishCache: false, varnishPlugin: null });
        }
      }
      wpCronPreview = wpCronPreviewState(url, wpToolsPreview.sites.map((entry) => entry.domain));
      wpToolsJobs = { varnish: null, mainwp: null };
      const sampleIds = new Set(wpNewSiteSamples().map((s) => s.id));
      wpNewSiteJobs = url.searchParams.get("newsites") === "none" ? [] : [...wpNewSiteJobs.filter((j) => !sampleIds.has(j.id)), ...wpNewSiteSamples()];
      if (url.searchParams.get("newsites") === "running") wpNewSitePreviewJob("new-client.example.org", wpNewSiteSamples()[0]!.plugins, Date.now() - 4_400);
      const wpJob = url.searchParams.get("wpjob");
      if (wpJob === "varnish") wpToolsPreviewJob("varnish-check", Array.from({ length: 64 }, (_, i) => `site${i}.example.com`), () => {}, Date.now() - 17_400);
      if (wpJob === "mainwp") wpToolsPreviewJob("mainwp-connect", ["blog.example.com", "new.example.com", "waiting.example.com", "retry.example.com", "staging.newsletter.example-church-of-the-hills.com"], () => {}, Date.now() - 2_400);
      html = wpToolsLayout("WordPress Tools", wpToolsDashboardView(wpToolsPreviewData()), { notice, admin: true });
    } else if (path === "/addons/resource-limits/" || path === "/addons/resource-limits") {
      const dialog = url.searchParams.get("dialog");
      const opener = dialog === null ? "" : `openCategoryDialog(${dialog === "edit" ? "CLP_ROOT.querySelector('[data-category] .line-open')" : "document.body"});`
        + (url.searchParams.has("more") ? "CLP_ROOT.getElementById('category-more').open=true;" : "");
      html = onDomReady(resourceLimitsLayout("Resource Limits", resourceLimitsDashboardView(phpChanges ?? resourceLimitsPreviewState(url)), { notice, admin: true }), opener);
    } else if (path === "/addons/dns/" || path === "/addons/dns") {
      const selected = url.searchParams.get("domain");
      if (selected) {
        const site = sites.find((c) => c.domain === selected) ?? { domain: selected, siteType: "php", siteUser: "site", phpVersion: "8.2", application: "WordPress", databases: 1 };
        html = dnsSiteLayout(`DNS — ${site.domain}`, dnsSiteView(dnsSitePreviewDetail(site.domain, url), { canWrite }), {
          notice, site: previewSiteContext(site.domain, site.siteUser, site.siteType, url, isAdmin, ["dns", "git"]), admin: isAdmin,
        });
      } else {
        const dnsState = dnsPreviewState(url);
        const dialog = url.searchParams.get("dialog");
        const at = url.searchParams.get("at");
        const openers: Record<string, string> = {
          profile: "dnsEditProfile('web', 'http')", "mail-profile": "dnsEditProfile('mailcow', 'mail')",
          advanced: "dnsEditProfile('web', 'http');document.getElementById('dns-advanced').click()",
          new: "dnsEditProfile('', 'http')", "new-mail": "dnsEditProfile('', 'mail')",
          review: `dnsShowReview(${JSON.stringify(dnsPreviewReview(dnsState))})`,
          site: "dnsShowSite('shop.example.com')", "mail-site": "dnsShowSite('mail.example.org')",
          pending: "dnsShowSite('new-client.example.org')", choose: "dnsShowSite('a-rather-long-customer-hostname.staging.example.net')",
          connection: "dnsEditConnection('', 'cloudflare')", powerdns: "dnsEditConnection('', 'powerdns')",
          mailcow: "dnsEditMailcow()", server: "dnsEditServer()",
          picked: "setPicking(true);for(const row of siteRows().slice(0,3))row.querySelector('.site-checkbox').checked=true;paintFleetSelection()",
          decide: "document.querySelector('.dns-group').open=true",
        };
        const opener = dialog ? openers[dialog] ?? "" : at ? `const card=document.querySelector(${JSON.stringify(at)})?.closest("#dns-root > *");for(let el=document.getElementById("dns-root").firstElementChild;el&&el!==card;el=el.nextElementSibling)el.style.display="none"` : "";
        html = onDomReady(dnsLayout("DNS", dnsDashboardView(dnsState), { notice, admin: true }), opener);
      }
    } else if (path === "/addons/redirects/" || path === "/addons/redirects") {
      const redirState = redirectsPreviewState(url);
      const openers: Record<string, string> = {
        edit: "redirEdit('example-brand.net')", new: "redirEdit('')", detail: "redirEdit('book.example.com')",
        held: "redirEdit('legacy.example.net')", review: `redirShowReview(${JSON.stringify(redirectsPreviewReview(redirState))})`,
        found: `redirShowFound(${JSON.stringify(REDIRECTS_PREVIEW_FOUND)})`, connect: "redirEditConnection('')",
      };
      html = onDomReady(redirectsLayout("Redirects", redirectsDashboardView(redirState), { notice, admin: true }), openers[url.searchParams.get("dialog") ?? ""] ?? "");
    } else if (path === "/addons/smtp/" || path === "/addons/smtp") {
      const arg = (name: string) => JSON.stringify(url.searchParams.get(name));
      const opener = url.searchParams.has("profile") ? `smtpEditProfile(${arg("profile")})`
        : url.searchParams.has("site") ? `smtpEditSite(${arg("site")})`
        : url.searchParams.has("test") ? `smtpOpenTest(${arg("test")})` : "";
      html = onDomReady(smtpLayout("SMTP Relay", smtpDashboardView(smtpPreviewState(url)), { notice, admin: true }), opener);
    } else if (path === "/addons/security-keys/" || path === "/addons/security-keys") {
      html = securityKeysLayout("Security Keys", securityKeysDashboardView({
        users: securityKeysPreviewUsers(url),
        settings: {
          roles: url.searchParams.has("no-roles") ? [] : url.searchParams.has("admins-only") ? ["ROLE_ADMIN"] : ["ROLE_ADMIN", "ROLE_SITE_MANAGER", "ROLE_USER"],
          syncedPasskeys: !url.searchParams.has("hardware-only"),
        },
      }), { notice, admin: true });
    } else if (path === "/addons/firewall/" || path === "/addons/firewall") {
      html = onDomReady(firewallLayout("Firewall", firewallDashboardView(firewallPreviewState(url), previewLock(url)), { notice, admin: true }),
        url.searchParams.get("dialog") === "cloudflare" ? 'fwEditCloudflare("")' : "");
    } else if (path === "/addons/instatic/") {
      const openers: Record<string, string> = { site: "openInstatic(CLP_ROOT.querySelector('tr[data-domain=\"docs.example.com\"] .line-open'))", update: "askUpdate('docs.example.com','0.0.18')", delete: "askDelete('old.example.com')", stop: "askStop('pages.example.com')", docker: "removeDocker()" };
      html = onDomReady(instaticLayout("Instatic CMS", empty ? dashboardView([], versions) : instaticDashboard(url), { notice, admin: isAdmin }), openers[url.searchParams.get("dialog") ?? ""] ?? "");
    } else if (path === "/addons/instatic/new") {
      html = instaticLayout("New Instatic site", newInstanceView(url.searchParams.has("offline") ? { tags: ["0.0.18"], latest: null, source: "fallback" } : versions, url.searchParams.get("from") === "new-site"), { notice, admin: isAdmin });
    } else if (path === "/addons/instatic/jobs/preview-instatic-job") {
      const certificate = url.searchParams.get("cert") === "failed" ? "failed" as const : "issued" as const;
      html = instaticLayout("Creating blog.example.com", instaticJobView(url.searchParams.has("finish") && !finishedPreviewJobs.has(instaticCreationJob.id) ? { ...instaticCreationJob, state: "running" } : { ...instaticCreationJob, certificate }, instaticLogs), { notice, admin: isAdmin });
    } else if (path.startsWith("/addons/instatic/api/") && path.endsWith("/logs")) {
      return Response.json({ ok: true, data: { logs: "Instatic listening on 127.0.0.1:39000\nReady to accept requests" } });
    } else if (path === "/addons/instatic/api/jobs/preview-instatic-job/events" || (path === "/addons/instatic/api/jobs/preview-instatic-job" && req.headers.get("accept")?.includes("text/event-stream"))) {
      return previewJobEventStream(req, server, instaticCreationJob, instaticLogs, () => finishedPreviewJobs.add(instaticCreationJob.id));
    } else if (path === "/addons/instatic/api/dashboard") {
      return Response.json({ ok: true, html: instaticDashboard(refererUrl(req, url)) });
    } else if (/^\/addons\/instatic\/(api\/)?jobs\/preview-(archive-\d+|snapshot-failed)(\/events)?$/.test(path)) {
      const archiveJob = [...instaticArchiveJobs, instaticFailedSnapshot].find((job) => path.split("/").includes(job.id));
      if (!archiveJob) return Response.json({ ok: false, error: "No preview job" }, { status: 404 });
      if (path.endsWith("/events")) return instaticArchiveStream(archiveJob);
      if (path.startsWith("/addons/instatic/api/")) return Response.json({ ok: true, data: { job: archiveJob, log: instaticArchiveLog } });
      html = instaticLayout(`${archiveJob.kind === "delete" ? "Deleting" : "Snapshot of"} ${archiveJob.domain}`, instaticJobView(archiveJob, instaticArchiveLog), { notice, admin: isAdmin });
    } else if (/^\/addons\/instatic\/jobs\/preview-(snapshot|delete)$/.test(path)) {
      const kind = path.endsWith("delete") ? "delete" as const : "snapshot" as const;
      const archiveJob: InstaticJobView = { ...instaticCreationJob, kind, domain: "docs.example.com", archive: instaticArchivePath(kind, "docs.example.com") };
      html = instaticLayout(`${kind === "delete" ? "Deleting" : "Snapshot of"} docs.example.com`, instaticJobView(archiveJob, instaticArchiveLog), { notice, admin: isAdmin });
    } else if (path === "/addons/instatic/api/jobs/preview-instatic-job") {
      return Response.json({ ok: true, data: { job: instaticCreationJob, log: instaticLogs } });
    } else if (path === "/addons/git/" || path === "/addons/git") {
      const gitSites = gitPreviewSites(url);
      const site = gitSites.find((candidate) => candidate.domain === url.searchParams.get("domain"));
      const viewSite = site && !canWrite && site.config?.webhook
        ? { ...site, config: { ...site.config, webhook: { ...site.config.webhook, token: "" } } } : site;
      html = viewSite
        ? gitLayout(`Git — ${viewSite.domain}`, gitSiteView(viewSite, gitPreviewLog(viewSite), { canWrite }), {
            notice, site: previewSiteContext(viewSite.domain, viewSite.siteUser, viewSite.siteType, url, isAdmin, ["dns", "git"]), admin: isAdmin,
          })
        : gitLayout("Git Deploy", gitFleetView(empty ? [] : gitSites.filter((s) => s.configured)
            .map((s) => ({ ...s, publicKey: "", keyMissing: s.domain === "www.example.com" && url.searchParams.has("no-key") }))), { notice, admin: true });
    } else if (path === "/addons/stager/" || path === "/addons/stager") {
      const site = sites.find((candidate) => candidate.domain === url.searchParams.get("domain"));
      html = site
        ? stagerLayout(`Staging — ${site.domain}`, previewSiteStaging(site.domain, site.siteType, url, { canWrite }), {
            notice, site: previewSiteContext(site.domain, site.siteUser, site.siteType, url, isAdmin, ["dns", "git", "stager"]), admin: isAdmin,
          })
        : stagerLayout("Stager", jobsView(empty ? [] : [
            currentJob,
            { ...job, id: "preview-job-2", source: "shop.example.com", target: "qa.shop.example.com", createdAt: "2026-09-08T11:00:00Z" },
            { ...job, id: "preview-job-3", source: "blog.example.com", target: "stg.blog.example.com", panelSite: false, createdAt: "2026-09-01T08:15:00Z" },
            { ...job, id: "preview-job-4", kind: "promote", source: "stg.example.com", target: "www.example.com", createdAt: "2026-09-11T16:40:00Z" },
          ], age, [], "", empty ? [] : url.searchParams.has("mail-error") ? null : [
            { domain: "qa.shop.example.com", held: false, by: "stager" },
            { domain: "stg.example.com", held: true, by: url.searchParams.has("smtp") ? "smtp" : "stager" },
          ]), { notice, admin: true });
    } else if (path === "/addons/stager/new") {
      const source = sites.find((s) => s.domain === url.searchParams.get("source")) ?? null;
      const picker = url.searchParams.has("many")
        ? [...sites, ...["shop", "docs", "agency", "careers"].map((name): SiteSummary => ({
            domain: `${name}.example.org`, siteType: "php", siteUser: name, phpVersion: "8.3", application: "WordPress", databases: 1,
          }))] : sites;
      html = stagerLayout("New staging site", newCloneView(source, empty ? [] : picker), { notice, admin: isAdmin });
    } else if (path === "/addons/stager/promote") {
      if (!url.searchParams.has("job")) return Response.redirect(new URL("/addons/stager/", url).href, 302);
      // ?instatic draws an Instatic site's promote, which replaces content instead of files, and ?no-database a PHP site without one.
      html = stagerLayout("Promote to live", promoteView(url.searchParams.has("instatic")
        ? { ...currentJob, source: "pages.example.com", target: "stg.pages.example.com", result: { ...job.result as JobResult, siteType: "reverse-proxy", database: null } }
        : url.searchParams.has("no-database") ? { ...currentJob, result: { ...job.result as JobResult, database: null } } : currentJob), { notice, admin: isAdmin });
    } else if (path === "/addons/stager/jobs/preview-job") {
      // ?instatic and ?promoted draw a finished Instatic clone and a finished promote.
      const shown = url.searchParams.has("instatic") ? stagerInstaticJob : url.searchParams.has("promoted") ? stagerPromoteJob : currentJob;
      html = stagerLayout("Staging site details", jobView(shown, logs), { notice, admin: isAdmin });
    } else if (path === "/addons/stager/api/jobs/preview-job/events" || (path === "/addons/stager/api/jobs/preview-job" && req.headers.get("accept")?.includes("text/event-stream"))) {
      return previewJobEventStream(req, server, { ...currentJob, state: "running", result: null }, logs, () => finishedPreviewJobs.add(job.id));
    } else if (path === "/addons/stager/api/jobs/preview-job") {
      return Response.json({ ok: true, data: { job: { ...currentJob, state: "running", result: null }, log: logs } });
    } else return new Response("Not found", { status: 404 });
    const reply = htmlReply(previewTheme(html, url));
    // The page's own policy, so the plugin search's icons load only as they would on a box.
    if (path.startsWith("/addons/wp-tools")) reply.headers.set("Content-Security-Policy", WP_TOOLS_PAGE_CSP);
    return reply;
  },
});
console.log(`UI preview (fictional data): ${server.url}addons/`);
