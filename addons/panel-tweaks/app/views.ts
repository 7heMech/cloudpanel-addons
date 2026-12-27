import { esc } from "../../../lib/app-http";
import {
  createAddonChrome, JOB_PROGRESS_JS, TWEAK_ROW_JS, jobProgressHtml, sectionShellHtml, sinceText, type SectionTab,
} from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import type { PanelTweaks, PanelTweaksState } from "../action";
import { DEFAULT_BRANDING, type Branding } from "../branding";
import { brandingCard } from "./branding";

const BASE = mountPath("panel-tweaks");

import STYLE from "./views.css" with { type: "text" };

import SCRIPT from "./views.client.js" with { type: "text" };
import BRANDING_SCRIPT from "./branding.client.js" with { type: "text" };

export const { layout } = createAddonChrome({
  base: BASE,
  css: STYLE,
  script: TWEAK_ROW_JS + JOB_PROGRESS_JS + SCRIPT + BRANDING_SCRIPT,
});

interface TweakCopy {
  key: keyof PanelTweaks;
  category: "Sites" | "Panel" | "Branding";
  title: string;
  description: string;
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
    description: "Adds a ticked Let's Encrypt option to the new-site forms. The page must stay open until the certificate is issued.",
  },
  {
    key: "sitesTable",
    category: "Sites",
    title: "Search, sort and extra columns",
    description: "Adds a search, an application filter and sortable extra columns. Each browser remembers its own columns.",
  },
  {
    key: "diskUsage",
    category: "Sites",
    title: "Measured site sizes",
    description: "Adds a Disk column with the size of each site's files and databases, measured about every 6 hours.",
    parent: "sitesTable",
  },
  {
    key: "sitesMobile",
    category: "Sites",
    title: "Sites list as cards on a phone",
    description: "Shows each site as a card in windows up to 1100px wide, instead of a table that scrolls sideways.",
  },
  {
    key: "actionMenu",
    category: "Sites",
    title: "Row actions in a menu",
    description: "Moves each site's Manage and addon links into one menu.",
  },
  {
    key: "panelMobile",
    category: "Panel",
    title: "CloudPanel mobile layout",
    description: "Fits CloudPanel's header, Dashboard, site pages and Admin Area to phone screens.",
  },
  {
    key: "currentPage",
    category: "Panel",
    title: "Current page in the header",
    description: "Highlights Dashboard or Sites in CloudPanel's header while you are on it.",
  },
  {
    key: "panelApp",
    category: "Panel",
    title: "Install as an app",
    description: "Lets a browser install CloudPanel as an app, with its own icon and window, and opens pages a little sooner. Needs a panel domain with a valid certificate.",
  },
  {
    key: "deviceTheme",
    category: "Panel",
    title: "Device theme on first visit",
    description: "Uses the device's theme on the first visit. After that, CloudPanel's theme switch decides.",
  },
  {
    key: "branding",
    category: "Branding",
    title: "Theme & Branding",
    description: "Puts your own logos, favicon, CSS and footer on every CloudPanel page, login included. Off keeps what you set.",
  },
];

function switchRow(copy: TweakCopy, tweaks: PanelTweaks, extra = ""): string {
  const note = `tweak-note-${copy.key}`;
  const on = tweaks[copy.key];
  const locked = copy.parent !== undefined && !tweaks[copy.parent];
  return `
      <div class="tweak-row${copy.parent ? " is-nested" : ""}${on ? " is-enabled" : ""}">
        <div class="tweak-body">
          <div class="tweak-heading">
            <h3>${esc(copy.title)}<button class="tweak-more" type="button" aria-expanded="false"
              aria-controls="${note}" aria-label="What ${esc(copy.title.toLowerCase())} does"
              onclick="toggleNote(this)"></button></h3>
            <label class="switch" title="${esc(copy.title)}">
              <input type="checkbox" data-tweak="${esc(copy.key)}" onchange="setTweak(this)"${on ? " checked" : ""}
                ${copy.parent ? `data-tweak-parent="${esc(copy.parent)}" ` : ""}${locked ? "disabled " : ""}aria-label="${esc(copy.title)}">
              <span></span>
            </label>
          </div>
          <div class="tweak-note" id="${note}"><p>${esc(copy.description)}</p></div>
          ${extra}
        </div>
      </div>`;
}

/** Nothing measuring yet: the bar the page fills in when it starts one. */
const NO_MEASUREMENT = { id: "", state: "queued", step: "", completed: 0, total: 0, site: "" };

function scanControls(state: PanelTweaksState): string {
  const measured = state.sites.filter((site) => site.disk).length;
  const summary = measured === 0
    ? "Nothing measured yet."
    : `${measured} of ${state.sites.length} site${state.sites.length === 1 ? "" : "s"} measured, ${esc(sinceText(state.diskMeasuredAt))}.`;
  const job = state.measuring;
  return `<div class="tweak-scan"><span class="tweak-scan-summary"${job ? " hidden" : ""}>${summary}</span>
    ${jobProgressHtml(job ?? NO_MEASUREMENT, "Measuring", !job)}
    <button class="btn" type="button" onclick="measureNow(this)"${job ? " disabled" : ""}>${job ? "Measuring…" : "Measure now"}</button></div>`;
}

function tweakList(state: PanelTweaksState, category: TweakCopy["category"]): string {
  return COPY
    .filter((copy) => copy.category === category)
    .map((copy) => switchRow(copy, state.tweaks, copy.key === "diskUsage" ? scanControls(state) : ""))
    .join("");
}

function previewCard(): string {
  return `
    <div class="card preview-card">
      <div class="card-header">
        <h2>Sites page preview</h2>
        <div class="preview-widths" role="group" aria-label="Preview width">
          <button class="btn is-active" type="button" data-width="0" onclick="setPreviewWidth(this)">This screen</button>
          <button class="btn" type="button" data-width="390" onclick="setPreviewWidth(this)">Phone</button>
        </div>
      </div>
      <div class="preview-frame">
        <iframe id="preview-frame" src="${esc(BASE)}/preview" title="Preview of the Sites page"
          onload="fitPreview()"></iframe>
      </div>
    </div>`;
}

export function dashboardView(state: PanelTweaksState, branding: Branding = DEFAULT_BRANDING): string {
  const sitesPanel = `
    <div class="card" id="pt-sites">
      <div class="card-header"><h2>Sites</h2></div>
      <div class="tweak-list">${tweakList(state, "Sites")}
      </div>
    </div>${previewCard()}`;
  const panelPanel = `
    <div class="card">
      <div class="card-header"><h2>Whole panel</h2></div>
      <div class="tweak-list">${tweakList(state, "Panel")}
      </div>
    </div>`;
  const brandingPanel = `
    <div class="card" id="pt-branding">
      <div class="tweak-list">${tweakList(state, "Branding")}
      </div>
    </div>${brandingCard(branding, state.tweaks.branding)}`;
  const tabs: SectionTab[] = [
    { id: "sites", label: "Sites", content: sitesPanel },
    { id: "panel", label: "Whole panel", content: panelPanel },
    { id: "branding", label: "Theme & Branding", content: brandingPanel },
  ];
  return `
    <div class="page-heading">
      <div>
        <h1>Panel Tweaks</h1>
        <p>Optional improvements to CloudPanel's sites, dashboard and login.</p>
      </div>
    </div>
    ${sectionShellHtml("panel-tweaks", "Panel Tweaks sections", tabs, "sites")}`;
}
