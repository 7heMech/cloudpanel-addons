import { esc } from "../../../lib/app-http";
import {
  createAddonChrome, JOB_PROGRESS_JS, jobProgressHtml, sectionShellHtml, settingLineHtml, settingListHtml, sinceText, type SectionTab, type SettingLine,
} from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import type { PanelTweaks, PanelTweaksState } from "../action";
import { DEFAULT_BRANDING, type Branding } from "../branding";
import { brandingDialogs, brandingLines } from "./branding";

const BASE = mountPath("panel-tweaks");

import STYLE from "./views.css" with { type: "text" };

import SCRIPT from "./views.client.js" with { type: "text" };
import BRANDING_SCRIPT from "./branding.client.js" with { type: "text" };

export const { layout } = createAddonChrome({
  base: BASE,
  css: STYLE,
  script: JOB_PROGRESS_JS + SCRIPT + BRANDING_SCRIPT,
});

interface TweakCopy {
  key: keyof PanelTweaks;
  category: "Sites" | "Panel" | "Branding";
  title: string;
  /** Only what the title does not say. */
  tip?: string;
  /** The switch this one depends on: off with it, and unusable until it is on. */
  parent?: keyof PanelTweaks;
}

/**
 * What each switch does, said in terms of what the operator will see change.
 * Related controls stay together: the disk scan is nested under the Sites
 * table enhancement because that table is where its result appears.
 */
const COPY: TweakCopy[] = [
  {
    key: "autoSsl",
    category: "Sites",
    title: "SSL for new sites",
    tip: "Adds a ticked Let's Encrypt option to the new-site forms. The page must stay open until the certificate is issued.",
  },
  {
    key: "sitesTable",
    category: "Sites",
    title: "Search, sort and extra columns",
    tip: "Also an application filter and a CSV download. Each browser remembers its own columns.",
  },
  {
    key: "diskUsage",
    category: "Sites",
    title: "Measured site sizes",
    tip: "A Disk column with the size of each site's files and databases, measured about every 6 hours.",
    parent: "sitesTable",
  },
  {
    key: "sitesMobile",
    category: "Sites",
    title: "Sites list as cards on a phone",
    tip: "And in any other window up to 1100px wide.",
  },
  {
    key: "actionMenu",
    category: "Sites",
    title: "Row actions in a menu",
  },
  {
    key: "panelMobile",
    category: "Panel",
    title: "CloudPanel mobile layout",
  },
  {
    key: "currentPage",
    category: "Panel",
    title: "Current page in the header",
  },
  {
    key: "panelApp",
    category: "Panel",
    title: "Install as an app",
    tip: "A browser can then install CloudPanel with its own icon and window, and pages open a little sooner. Needs a panel domain with a valid certificate.",
  },
  {
    key: "deviceTheme",
    category: "Panel",
    title: "Device theme on first visit",
    tip: "CloudPanel's theme switch decides after that.",
  },
  {
    key: "branding",
    category: "Branding",
    title: "Theme & Branding",
    tip: "Your own logos, favicon, CSS and footer on every CloudPanel page, login included. Off keeps what you set.",
  },
];

/** Nothing measuring yet: the bar the page fills in when it starts one. */
const NO_MEASUREMENT = { id: "", state: "queued", step: "", completed: 0, total: 0, site: "" };

/** When the sizes were measured, and while they are, how far it is. */
function measured(state: PanelTweaksState): Pick<SettingLine, "state" | "below"> {
  const count = state.sites.filter((site) => site.disk).length;
  const job = state.measuring;
  return {
    state: `<span class="pt-measured"${job ? " hidden" : ""}>${count ? `${count} of ${state.sites.length} measured, ${esc(sinceText(state.diskMeasuredAt))}` : "Not measured yet"}</span>
          <button class="text-btn" type="button" onclick="measureNow(this)"${job ? " disabled" : ""}>${job ? "Measuring…" : "Measure now"}</button>`,
    below: jobProgressHtml(job ?? NO_MEASUREMENT, "Measuring", !job),
  };
}

function tweakLines(state: PanelTweaksState, category: TweakCopy["category"]): string {
  return COPY.filter((copy) => copy.category === category).map(({ key, title, tip, parent }) => settingLineHtml({
    key, title, tip, checked: state.tweaks[key], onchange: "setTweak(this)",
    ...(parent ? { sub: true, disabled: !state.tweaks[parent], attrs: ` data-parent="${parent}"` } : {}),
    ...(key === "diskUsage" ? measured(state) : {}),
  })).join("");
}

function previewCard(): string {
  return `
    <div class="card lines preview-card">
      <div class="lines-head"><h2>Sites page preview</h2>
        <div class="lines-actions preview-widths" role="group" aria-label="Preview width">
          <button class="text-btn" type="button" data-width="0" aria-pressed="true" onclick="setPreviewWidth(this)">This screen</button>
          <button class="text-btn" type="button" data-width="390" aria-pressed="false" onclick="setPreviewWidth(this)">Phone</button>
        </div>
      </div>
      <div class="preview-frame">
        <iframe id="preview-frame" src="${esc(BASE)}/preview" title="Preview of the Sites page"
          onload="fitPreview()"></iframe>
      </div>
    </div>`;
}

export function dashboardView(state: PanelTweaksState, branding: Branding = DEFAULT_BRANDING): string {
  const sitesPanel = settingListHtml({ id: "pt-sites", title: "Sites", rows: tweakLines(state, "Sites") }) + previewCard();
  const panelPanel = settingListHtml({ title: "Whole panel", rows: tweakLines(state, "Panel") });
  const brandingPanel = settingListHtml({
    id: "pt-branding", title: "Theme &amp; Branding", bare: true, rows: tweakLines(state, "Branding") + brandingLines(branding),
  }) + brandingDialogs(branding);
  const tabs: SectionTab[] = [
    { id: "sites", label: "Sites", content: sitesPanel },
    { id: "panel", label: "Whole panel", content: panelPanel },
    { id: "branding", label: "Theme & Branding", content: brandingPanel },
  ];
  return `
    <div class="page-heading">
      <div>
        <h1>Panel Tweaks</h1>
      </div>
    </div>
    ${sectionShellHtml("panel-tweaks", "Panel Tweaks sections", tabs, "sites")}`;
}
