// Admin-only read-only preview of a delegated site tab (/addons/access/preview).
//
// Evaluates the target account against AccessAdminView first so denials explain
// the exact rule that blocked access, and when allowed asks the addon's root
// action with --preview-user=<target> so root also enforces policy and redacts
// secrets. Rendered with preview: true and zero addon mutation scripts.
import { errorMessage } from "../lib/errors";
import { errorBlock, validateDomain } from "../lib/app-http";
import { PANEL_USER_NAME_RE } from "../lib/panel-users";
import {
  DELEGATED_ADDONS, PREVIEWABLE_ADDONS, type PreviewableAddon,
} from "../lib/delegated-addons";
import { dnsService } from "../addons/dns/app/service";
import { siteView as dnsSiteView } from "../addons/dns/app/site-view";
import DNS_SITE_CSS from "../addons/dns/app/site.css" with { type: "text" };
import { gitService } from "../addons/git/app/service";
import { siteView as gitSiteView } from "../addons/git/app/views";
import GIT_VIEWS_CSS from "../addons/git/app/views.css" with { type: "text" };
import { maintenanceService } from "../addons/maintenance/app/service";
import { siteView as maintenanceSiteView } from "../addons/maintenance/app/views";
import MAINTENANCE_VIEWS_CSS from "../addons/maintenance/app/views.css" with { type: "text" };
import { stagerService } from "../addons/stager/app/service";
import { siteStagingView } from "../addons/stager/app/views";
import STAGER_VIEWS_CSS from "../addons/stager/app/views.css" with { type: "text" };
import type { AccessAdminView } from "./action";
import {
  accessPreviewBanner, accessPreviewDenied, addonTitles, type AccessPreviewMeta,
} from "./access-view";

export interface AccessPreviewResult {
  status: number;
  title: string;
  html: string;
  addonCss: string;
}

export interface AccessPreviewFetchers {
  dns?: typeof dnsService.siteDetail;
  gitSite?: typeof gitService.site;
  gitJob?: typeof gitService.getJob;
  maintenanceSite?: typeof maintenanceService.site;
  maintenanceTemplate?: typeof maintenanceService.template;
  stagerSite?: typeof stagerService.sitePage;
  stagerSnapshot?: typeof stagerService.snapshot;
}

interface PreviewRequest {
  domain: string;
  user: string;
  canWrite: boolean;
  fetchers: AccessPreviewFetchers;
}

/** One read-only site view per `previewable` addon in lib/delegated-addons.ts. */
const PREVIEWS: Record<PreviewableAddon, (request: PreviewRequest) => Promise<{ html: string; css: string }>> = {
  async dns({ domain, user, canWrite, fetchers }) {
    const res = await (fetchers.dns ?? dnsService.siteDetail)(domain, { previewUser: user });
    if (!res.ok || !res.data) throw new Error(res.error ?? "DNS status unavailable");
    return { html: dnsSiteView(res.data, { canWrite, preview: true }), css: DNS_SITE_CSS };
  },
  async git({ domain, user, canWrite, fetchers }) {
    const page = await (fetchers.gitSite ?? gitService.site.bind(gitService))(domain, user);
    let log = "";
    if (page.site.lastJob) {
      const job = await (fetchers.gitJob ?? gitService.getJob.bind(gitService))(page.site.lastJob.id, user);
      if (job.ok && job.data) log = job.data.log;
    }
    return { html: gitSiteView(page.site, log, { canWrite, preview: true }), css: GIT_VIEWS_CSS };
  },
  async maintenance({ domain, user, canWrite, fetchers }) {
    const [page, template] = await Promise.all([
      (fetchers.maintenanceSite ?? maintenanceService.site.bind(maintenanceService))(domain, user),
      (fetchers.maintenanceTemplate ?? maintenanceService.template.bind(maintenanceService))(domain, user),
    ]);
    if (!template.ok || !template.data) throw new Error(template.error ?? "maintenance template unavailable");
    return {
      html: maintenanceSiteView(page.site, template.data, "", page.site.globalEnabled === true, {
        canWrite,
        preview: true,
        admin: false,
      }),
      css: MAINTENANCE_VIEWS_CSS,
    };
  },
  async stager({ domain, user, canWrite, fetchers }) {
    const [page, snapshot] = await Promise.all([
      (fetchers.stagerSite ?? stagerService.sitePage.bind(stagerService))(domain, user),
      (fetchers.stagerSnapshot ?? stagerService.snapshot.bind(stagerService))().catch(() => null),
    ]);
    return {
      html: siteStagingView(
        page.context.domain,
        page.jobs,
        page.clonable,
        snapshot?.ageSeconds ?? Infinity,
        snapshot?.snap.sites ?? [],
        snapshot?.snap.updatedAt ?? "",
        { canWrite, preview: true },
      ),
      css: STAGER_VIEWS_CSS,
    };
  },
};

export async function renderAccessPreview(
  view: AccessAdminView,
  params: { user: string; addon: string; domain: string },
  fetchers: AccessPreviewFetchers = {},
): Promise<AccessPreviewResult> {
  const userName = params.user.trim();
  const rawAddon = params.addon.trim();
  const domain = validateDomain(params.domain.trim());
  if (!PANEL_USER_NAME_RE.test(userName)) {
    return { status: 400, title: "Preview · Delegated access", html: errorBlock("Invalid panel username."), addonCss: "" };
  }
  const addon = PREVIEWABLE_ADDONS.find((name) => name === rawAddon);
  if (!addon) {
    return { status: 400, title: "Preview · Delegated access", html: errorBlock(`Select ${addonTitles(PREVIEWABLE_ADDONS, "or")} to preview.`), addonCss: "" };
  }
  if (!domain) {
    return { status: 400, title: "Preview · Delegated access", html: errorBlock("Invalid site hostname."), addonCss: "" };
  }
  const account = view.users.find((entry) => entry.userName === userName);
  if (!account) {
    return {
      status: 404,
      title: "Preview · Delegated access",
      html: errorBlock(`No non-administrator CloudPanel account named '${userName}' was found.`),
      addonCss: "",
    };
  }

  const addonTitle = DELEGATED_ADDONS[addon].title;
  const addonEnabled = view.enabled.includes(addon);
  const effective = account.effective[addon];
  const owns = account.sites === "all" || account.sites.some((site) => site.toLowerCase() === domain.toLowerCase());
  const meta: AccessPreviewMeta = {
    userName: account.userName,
    role: account.role,
    active: account.active,
    addon,
    domain,
    effective,
    addonEnabled,
  };

  const reasons: string[] = [];
  if (!account.active) reasons.push("This CloudPanel account is inactive.");
  if (view.damaged) reasons.push("The access policy file is damaged and has failed closed to Off for every non-administrator.");
  if (!addonEnabled) reasons.push(`The ${addonTitle} addon is currently disabled.`);
  if (effective.source === "restricted") {
    reasons.push(`${addonTitle} is restricted to Site Managers and cannot be granted to CloudPanel Users.`);
  } else if (effective.level === "off") {
    reasons.push(`Effective ${addonTitle} access for ${account.userName} is Off.`);
  }
  if (!owns) reasons.push(`${domain} is not assigned to ${account.userName} in CloudPanel.`);

  if (reasons.length > 0) {
    return {
      status: 200,
      title: `Preview: ${addonTitle} on ${domain} as ${account.userName}`,
      html: accessPreviewDenied(meta, reasons),
      addonCss: "",
    };
  }

  const canWrite = effective.level === "write";
  try {
    const { html, css } = await PREVIEWS[addon]({ domain, user: account.userName, canWrite, fetchers });

    return {
      status: 200,
      title: `Preview: ${addonTitle} on ${domain} as ${account.userName}`,
      html: `${accessPreviewBanner(meta, true)}<div class="access-preview-frame">${html}</div>`,
      addonCss: css,
    };
  } catch (error) {
    return {
      status: 200,
      title: `Preview: ${addonTitle} on ${domain} as ${account.userName}`,
      html: accessPreviewDenied(meta, [errorMessage(error)]),
      addonCss: "",
    };
  }
}
