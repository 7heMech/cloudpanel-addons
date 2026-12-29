import { esc, escJs } from "../../../lib/app-http";
import {
  ATTENTION_RANK, CHEVRON, createAddonChrome, FLEET_NONE_HTML, fleetFilterHtml, filterWord, pickBoxHtml, plural, SITE_TABLE_JS, tableHeadHtml, titleTipHtml, valueFilters,
} from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import { siteTypeLabel } from "../../../lib/site-context";
import type { MaintenanceFleet, MaintenancePageView, MaintenanceSiteView, MaintenanceTemplateView } from "./service";

const BASE = mountPath("maintenance");

import STYLE from "./views.css" with { type: "text" };

import CLIENT_BODY from "./views.client.js" with { type: "text" };

export const CLIENT_JS = `${SITE_TABLE_JS}\n${CLIENT_BODY}`;

export const { layout, fragment } = createAddonChrome({ base: BASE, css: STYLE, script: CLIENT_JS }, "maintenance");

/** Whether visitors to the site get the maintenance page right now. */
function serving(site: MaintenanceSiteView, globalEnabled: boolean): boolean {
  return !site.uncovered && ((site.enabled && !site.error) || globalEnabled);
}

/** A state with its reason behind a question mark. A row can have one for its setting and one for its coverage. */
function withReason(site: MaintenanceSiteView, label: string, reason: string, about = "status"): string {
  return titleTipHtml(`${about}-${esc(site.domain)}`, label, `${esc(reason[0]!.toUpperCase() + reason.slice(1).replace(/\.$/, ""))}.`);
}

/** `why` says in a table what a notice says on the site's own page. */
function statusBadge(site: MaintenanceSiteView, globalEnabled = false, why = (label: string, _reason: string) => label): string {
  const badge = (state: string, label: string) => `<span class="badge state-${state}" data-status-domain="${esc(site.domain)}">${label}</span>`;
  // A setting Nginx does not act on is not what visitors get, so it is not
  // drawn as if it were.
  if (site.uncovered && (site.enabled || globalEnabled)) {
    return badge("uncovered", why("Not covered", site.uncovered));
  }
  // A site whose saved setting could not be read is still behind the global
  // override, which Nginx serves from one file for every site. Unavailable is
  // what is unknown about the site, not what its visitors are getting.
  if (site.error && !globalEnabled) return badge("unavailable", why("Unavailable", site.error));
  if (site.enabled && !site.error) return badge("maintenance", "In maintenance");
  const all = "In maintenance (global)";
  if (globalEnabled) return badge("maintenance", site.error ? why(all, `Its own setting is unknown: ${site.error}`) : all);
  return badge("live", "Live");
}

export interface MaintenanceSiteViewOptions {
  canWrite?: boolean;
  preview?: boolean;
  admin?: boolean;
}

function bypassFields(
  id: string,
  scope: string,
  bypasses: string[],
  currentIp: string,
  save: string,
  options: { canWrite?: boolean; preview?: boolean } = {},
): string {
  const canWrite = options.canWrite !== false;
  const preview = options.preview === true;
  if (!canWrite) {
    return bypasses.length
      ? `<p class="hint">${scope}</p><pre class="mono">${esc(bypasses.join("\n"))}</pre>`
      : `<p class="hint">${scope}</p>`;
  }
  const disabled = preview ? " disabled" : "";
  return `<p class="hint">${scope ? `${scope} ` : ""}One IP per line.</p>
    <textarea id="${id}" class="bypass-list" aria-label="IP bypasses" spellcheck="false" rows="${Math.min(Math.max(bypasses.length + 1, 3), 8)}"${disabled}${preview ? "" : ' oninput="syncBypassSave(this)"'}>${esc(bypasses.join("\n"))}</textarea>
    <div class="form-actions">${currentIp ? `<button class="btn" type="button"${disabled}${preview ? "" : ` onclick="addCurrentIp('${id}', '${escJs(currentIp)}')"`}>Add my IP (${esc(currentIp)})</button>` : ""}<button class="btn btn-primary" type="button" data-bypass-save="${id}" disabled${preview ? "" : ` onclick="${save}"`}>Save bypasses</button></div>`;
}

function bypassSummary(id: string, title: string, count: string): string {
  return `<summary><span><span class="summary-title">${title}</span><span class="hint" id="${id}-count">${count}</span></span></summary>`;
}

interface PageEditorCopy {
  id: string;
  endpoint: string;
  title: string;
  /** The summary's word for a saved page, then for the page it falls back to. */
  kinds: [string, string];
  hint: string;
  label: string;
  saved: string;
  resetTitle: string;
  resetText: string;
  resetDone: string;
  discardText: string;
}

/**
 * A maintenance page behind a summary, opening on its preview, with an Edit
 * switch into the HTML. The client reads its endpoint and wording from here.
 */
function pageEditor(
  page: MaintenancePageView,
  copy: PageEditorCopy,
  options: { canWrite?: boolean; preview?: boolean } = {},
): string {
  const canWrite = options.canWrite !== false;
  const preview = options.preview === true;
  const data = {
    endpoint: copy.endpoint, "kind-custom": copy.kinds[0], "kind-default": copy.kinds[1], saved: copy.saved,
    "reset-title": copy.resetTitle, "reset-text": copy.resetText, "reset-done": copy.resetDone, "discard-text": copy.discardText,
  };
  const attrs = Object.entries(data).map(([name, value]) => ` data-template-${name}="${esc(value)}"`).join("");
  const previewFrame = `<iframe id="template-preview" title="${esc(copy.title)} preview" sandbox${preview ? ` srcdoc="${esc(page.html)}"` : ""}></iframe>`;
  if (!canWrite) {
    return `<details class="disclosure" id="${copy.id}"${attrs}>
      <summary><span><span class="summary-title">${esc(copy.title)}</span><span class="hint" id="template-kind">${esc(page.custom ? copy.kinds[0] : copy.kinds[1])}</span></span></summary>
      <textarea id="template-editor" aria-label="${esc(copy.label)}" spellcheck="false" hidden>${esc(page.html)}</textarea>
      ${previewFrame}
    </details>`;
  }
  const disabled = preview ? " disabled" : "";
  return `<details class="disclosure" id="${copy.id}"${attrs}>
      <summary><span><span class="summary-title">${esc(copy.title)}</span><span class="hint" id="template-kind">${esc(page.custom ? copy.kinds[0] : copy.kinds[1])}</span></span></summary>
      <div class="toolbar editor-toolbar">
        <p class="hint">${esc(copy.hint)}</p>
        <div class="editor-tabs" role="tablist" hidden><button class="btn" type="button" data-editor-tab="editor" aria-selected="false"${disabled}${preview ? "" : " onclick=\"showEditorTab('editor')\""}>HTML / CSS</button><button class="btn" type="button" data-editor-tab="preview" aria-selected="true"${disabled}${preview ? "" : " onclick=\"showEditorTab('preview')\""}>Preview</button></div>
        <label class="switch-field" for="edit-template">Edit<span class="switch"><input id="edit-template" type="checkbox"${disabled}${preview ? "" : ' onchange="changeTemplateMode(this.checked)"'}><span></span></span></label>
      </div>
      <textarea id="template-editor" aria-label="${esc(copy.label)}" spellcheck="false" hidden>${esc(page.html)}</textarea>
      <div id="template-ace" hidden></div>
      ${previewFrame}
      <div class="form-actions"><button class="btn btn-danger" id="reset-template" type="button"${disabled}${preview ? "" : ' onclick="resetTemplate()"'}${page.custom ? "" : " hidden"}>Reset to default</button><button class="btn btn-primary" id="save-template" type="button"${disabled}${preview ? "" : ' onclick="saveTemplate()"'}>Save page</button></div>
    </details>`;
}

function defaultPageEditor(page: MaintenancePageView): string {
  return pageEditor(page, {
    id: "default-page",
    endpoint: "/api/default-template",
    title: "Default maintenance page",
    kinds: ["Edited", "Built-in"],
    hint: "Every site without a page of its own serves this one. Active scripts and form controls are removed.",
    label: "Default maintenance page HTML",
    saved: "Default maintenance page saved.",
    resetTitle: "Reset to the built-in maintenance page?",
    resetText: "The edited default is removed, and every site without a page of its own serves the built-in page again.",
    resetDone: "Reset to the built-in maintenance page.",
    discardText: "The default maintenance page goes back to the version that is saved.",
  });
}

/**
 * The global override: one switch that decides what visitors get for every
 * site at once while each site keeps the setting it has saved.
 */
function globalCard(
  globalEnabled: boolean, disabled: boolean, bypasses: string[], currentIp: string, defaultPage: MaintenancePageView,
): string {
  return `<div class="card">
    <div class="split-card maintenance-global">
      <div>
        <h2>Global maintenance</h2>
        <p class="hint">Each site keeps its own setting and goes back to it when this is off.</p>
      </div>
      <label class="switch-field" for="global-toggle"><span class="switch switch-danger"><input type="checkbox" aria-label="Global maintenance" id="global-toggle" ${globalEnabled ? "checked" : ""} ${disabled ? "disabled" : ""} onchange="toggleGlobalMaintenance(this.checked)"><span></span></span></label>
    </div>
    <details class="disclosure bypass-disclosure" id="global-bypasses">
      ${bypassSummary("global-bypass-ips", "Global IP bypasses", bypasses.length ? plural(bypasses.length, "address", "addresses") : "None")}
      ${bypassFields("global-bypass-ips", "", bypasses, currentIp, "saveGlobalBypasses()")}
    </details>
    ${defaultPageEditor(defaultPage)}
  </div>`;
}

function siteRow(site: MaintenanceSiteView, globalEnabled: boolean): string {
  const notes = [site.customTemplate ? "Custom page" : "", site.bypasses.length ? plural(site.bypasses.length, "bypass", "bypasses") : ""]
    .filter(Boolean).join(", ");
  // Before anything is turned on for it, the status says Live, which Nginx does not change.
  const uncovered = site.uncovered && !site.enabled && !globalEnabled ? `, ${withReason(site, "not covered", site.uncovered, "coverage")}` : "";
  const show = [serving(site, globalEnabled) ? "maintenance" : "live", site.uncovered ? "uncovered" : "", filterWord("type", siteTypeLabel(site.type))].filter(Boolean).join(" ");
  const domain = esc(site.domain);
  const rank = serving(site, globalEnabled) ? ATTENTION_RANK.bad : site.uncovered ? ATTENTION_RANK.warn : ATTENTION_RANK.ok;
  return `<tr data-domain="${domain}" data-show="${show}" data-sort-status="${rank}"${site.uncovered ? ` data-uncovered="${esc(site.uncovered)}"` : ""}>
    <td class="site-cell">${pickBoxHtml(site.domain, Boolean(site.error))}<a class="line-open" href="${BASE}?domain=${encodeURIComponent(site.domain)}">${domain}</a></td>
    <td class="line-extra">${esc(siteTypeLabel(site.type))}</td>
    <td>${statusBadge(site, globalEnabled, (label, reason) => withReason(site, label, reason))}${uncovered}</td>
    <td class="line-extra">${esc(notes)}</td>
    <td class="action-cell"><div class="line-end"><label class="switch switch-danger"><input type="checkbox" data-toggle-domain="${domain}" aria-label="Maintenance mode for ${domain}" ${site.enabled ? "checked" : ""} ${site.error ? "disabled" : ""} onchange="toggleMaintenance('${escJs(site.domain)}', this.checked)"><span></span></label>${CHEVRON}</div></td>
  </tr>`;
}

export function fleetView(fleet: MaintenanceFleet, currentIp = ""): string {
  const { sites } = fleet;
  const globalEnabled = fleet.global.global;
  const uncovered = sites.filter((site) => site.uncovered).length;
  const banner = globalEnabled
    ? `<div class="notice" role="status">Global maintenance is on: every site serves the maintenance page${uncovered ? `, except the ${plural(uncovered, "site")} Nginx does not cover` : ""}.</div>`
    : "";
  const filters = [
    { value: "maintenance", label: "In maintenance" },
    { value: "live", label: "Live" },
    ...(uncovered ? [{ value: "uncovered", label: "Not covered" }] : []),
    ...valueFilters("Type", "type", sites.map((site) => siteTypeLabel(site.type))),
  ];
  const table = sites.length
    ? `${tableHeadHtml({
        title: "Sites", count: sites.length,
        filter: fleetFilterHtml({ count: sites.length, filters, summary: plural(sites.length, "site") }),
        actions: `<button class="btn" type="button" data-needs-selection disabled onclick="toggleSelected(false)">Turn off</button>
          <button class="btn btn-danger" type="button" data-needs-selection disabled onclick="toggleSelected(true)">Turn on</button>`,
      })}
      <table class="line-table maintenance-fleet-table"><thead><tr>
        <th scope="col" data-sort="domain">Site</th><th scope="col" data-sort="type">Type</th><th scope="col" data-sort="status">Status</th><th scope="col" data-sort="notes">Bypasses and page</th><th scope="col" aria-label="Site setting"></th>
      </tr></thead><tbody>${sites.map((site) => siteRow(site, globalEnabled)).join("")}</tbody></table>
      ${FLEET_NONE_HTML}`
    : '<div class="lines-head"><h2>Sites</h2></div><div class="empty">No CloudPanel sites were found.</div>';
  return `<div class="page-heading" id="maintenance-fleet"><div><h1>Maintenance Mode</h1></div></div>
  ${banner}
  ${globalCard(globalEnabled, sites.length === 0, fleet.global.bypasses, currentIp, fleet.defaultPage)}
  <div class="card lines maintenance-sites">${table}</div>`;
}

export function siteView(
  site: MaintenanceSiteView,
  template: MaintenanceTemplateView,
  currentIp: string,
  globalEnabled = false,
  options: MaintenanceSiteViewOptions = {},
): string {
  const canWrite = options.canWrite !== false;
  const preview = options.preview === true;
  const admin = options.admin !== false && !preview;
  const domain = escJs(site.domain);
  const globalNotice = `<div id="global-notice" class="notice"${globalEnabled && !site.enabled && !site.uncovered ? "" : " hidden"}>Global maintenance is on, so this site serves the maintenance page even with its own setting off.</div>`;
  const coverage = site.uncovered
    ? `<div class="notice" id="coverage-notice">Nginx does not run the maintenance check for this site because ${esc(site.uncovered)}, so visitors get the site whatever is set here.</div>`
    : "";
  const toggleSwitch = canWrite
    ? `<label class="switch switch-danger"><input type="checkbox" data-toggle-domain="${esc(site.domain)}" aria-label="Maintenance mode for ${esc(site.domain)}" ${site.enabled ? "checked" : ""}${preview ? " disabled" : ` onchange="toggleMaintenance('${domain}', this.checked)"`}><span></span></label>`
    : "";
  return `<div class="page-heading maintenance-heading" data-global-maintenance="${globalEnabled}" data-uncovered="${site.uncovered ? "true" : "false"}">
    <div><h1>Maintenance Mode</h1></div>
    <div class="heading-controls">${statusBadge(site, globalEnabled)}
      ${toggleSwitch}
      ${admin ? `<a class="btn" href="${BASE}/" data-list-back="${esc(site.domain)}">All sites</a>` : ""}
    </div>
  </div>
  ${coverage}
  ${globalNotice}
  <div class="card">
    <details class="disclosure" id="site-bypasses">
      ${bypassSummary("bypass-ips", "IP bypasses", site.bypasses.length ? plural(site.bypasses.length, "bypass", "bypasses") : "None")}
      ${bypassFields("bypass-ips", "These skip maintenance on this site, as do any global bypasses.", site.bypasses, currentIp, `saveBypasses('${domain}')`, { canWrite, preview })}
    </details>
    ${pageEditor(template, {
      id: "site-page",
      endpoint: `/api/sites/${encodeURIComponent(site.domain)}/template`,
      title: "Maintenance page",
      kinds: ["Custom", "Default"],
      hint: "Active scripts and form controls are removed.",
      label: "Maintenance page HTML",
      saved: "Custom maintenance page saved.",
      resetTitle: "Reset to the default maintenance page?",
      resetText: `The page saved for ${site.domain} is removed and cannot be recovered from here.`,
      resetDone: "Reset to the default maintenance page.",
      discardText: `The maintenance page for ${site.domain} goes back to the version that is saved.`,
    }, { canWrite, preview })}
  </div>`;
}
