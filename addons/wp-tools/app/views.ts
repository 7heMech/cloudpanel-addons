import { esc } from "../../../lib/app-http";
import {
  ATTENTION_RANK, createAddonChrome, FLEET_FOOTER_HTML, FLEET_SELECTION_HTML, FLEET_ROW_SELECTION_JS, JOB_PROGRESS_JS, fleetFilterHtml,
  jobProgressHtml, sectionShellHtml, type SectionTab,
} from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import type { WpJobView, WpSiteView } from "../action";
import type { VarnishPluginStatus } from "../varnish";
import type { MainwpStatus, MainwpView } from "../mainwp";
import type { NewSitePluginOutcome, NewSitePluginStatus, NewSiteResult } from "../new-site-plugins";
import type { WpDashboard } from "./service";
import { PASSWORD_MANAGERS, type PasswordManager } from "../new-site-access";

const BASE = mountPath("wp-tools");

// The cards, the buttons and the narrow-screen table layout are in lib/app-ui.
import STYLE from "./views.css" with { type: "text" };

import SCRIPT from "./views.client.js" with { type: "text" };

export const { layout } = createAddonChrome({
  base: BASE,
  css: STYLE,
  script: `${FLEET_ROW_SELECTION_JS}\n${JOB_PROGRESS_JS}\n${SCRIPT}`,
});

const PLUGIN_STATUS: Record<VarnishPluginStatus, [label: string, tone: string]> = {
  active: ["Active", "state-done"],
  inactive: ["Inactive", "tone-warn"],
  missing: ["Not installed", ""],
  error: ["Check failed", "state-failed"],
};

const MAINWP_STATUS: Record<MainwpStatus, [label: string, tone: string]> = {
  missing: ["Not installed", ""],
  inactive: ["Installed, inactive", ""],
  "waiting-https": ["Waiting for HTTPS", "tone-warn"],
  "not-connected": ["Not connected", "tone-warn"],
  connected: ["Connected", "state-done"],
  unsupported: ["Multisite, skipped", ""],
  error: ["Check failed", "state-failed"],
};

function checkedTitle(checkedAt: string): string {
  const checked = checkedAt.replace("T", " ").slice(0, 16);
  return checked ? ` title="Checked ${esc(checked)} UTC"` : "";
}

function varnishBadge(site: WpSiteView): [label: string, tone: string] {
  const record = site.varnishPlugin;
  return !record ? ["Not checked", ""]
    : record.status === "missing" && record.seen ? ["Removed", ""]
    : record.status === "active" && record.network ? ["Network active", "state-done"] : PLUGIN_STATUS[record.status];
}

/** Until the job's first update says which site it is on, a one-site job is on its site. */
function working(site: WpSiteView, job: WpJobView | null): string {
  const on = job && (job.site ? job.site === site.domain : job.domains.length === 1 && job.domains[0] === site.domain);
  return on ? " is-working" : "";
}

function varnishCell(site: WpSiteView, available: boolean, job: WpJobView | null): string {
  if (!available) return '<span class="toolbar-note">Unavailable</span>';
  if (!site.varnishCache) return '<span class="hint" title="Varnish Cache is off for this site in CloudPanel, so the plugin has nothing to purge">Varnish off</span>';
  const domain = esc(site.domain);
  const record = site.varnishPlugin;
  const [label, tone] = varnishBadge(site);
  // Only a check says what a site needs; the backend installs if missing and activates.
  const status = record?.status;
  const action = !record || status === "active" ? ""
    : `<button class="btn" type="button" data-domain="${domain}"${record.network ? " data-network" : ""}${job ? " disabled" : ""} onclick="installPlugin(this)">${
      status === "inactive" ? "Activate" : status === "error" ? "Retry" : "Install"}</button>`;
  return `<div class="wp-status${working(site, job)}" data-policy="varnish"><span class="badge ${tone}"${record ? checkedTitle(record.checkedAt) : ""}>${label}</span>${action}</div>${
    record?.error ? `<div class="wp-error">${esc(record.error)}</div>` : ""}`;
}

/** Sites a batch can connect to a Dashboard on this server: checked or not, anything not already connected. */
function connectable(site: WpSiteView, state: MainwpView): boolean {
  const status = state.sites[site.domain]?.status;
  return !state.remote && Boolean(state.dashboard) && !state.cleanup && site.domain !== state.dashboard
    && status !== "connected" && status !== "unsupported";
}

function mainwpBadge(site: WpSiteView, state: MainwpView): [label: string, tone: string] {
  const record = state.sites[site.domain];
  return !record ? ["Not checked", ""]
    : record.status === "missing" && record.seen ? ["Removed", ""] : MAINWP_STATUS[record.status];
}

function mainwpCell(site: WpSiteView, state: MainwpView, job: WpJobView | null): string {
  if (site.domain === state.dashboard) return '<div class="wp-status" data-policy="mainwp"><span class="badge state-done">Dashboard</span></div>';
  const domain = esc(site.domain);
  const record = state.sites[site.domain];
  const [label, tone] = mainwpBadge(site, state);
  // A Dashboard elsewhere connects the site itself; here the Child is only installed and activated.
  const verb = record?.status === "error" ? "Retry" : !state.remote ? "Connect"
    : record?.status === "inactive" ? "Activate" : record?.status === "not-connected" ? "" : "Install";
  // An unchecked site gets its button from a check, as for Varnish; a batch can still connect it.
  const action = verb && record && record.status !== "unsupported" && !state.cleanup && record.status !== "connected"
    ? `<button class="btn" type="button" data-domain="${domain}"${state.remote ? " data-remote" : ""}${job ? " disabled" : ""} onclick="connectMainwp(this)">${verb}</button>`
    : "";
  // A phone's half-width cell fits the short form beside the badge.
  const owner = record?.status !== "connected" ? ""
    : record.ownedConnection ? '<span class="wp-note" title="Connected by WordPress Tools">by <span class="wp-long">WordPress Tools</span><span class="wp-short">WP Tools</span></span>' : "";
  return `<div class="wp-status${working(site, job)}" data-policy="mainwp"><span class="badge ${tone}"${record ? checkedTitle(record.checkedAt) : ""}>${label}</span>${
    owner}${action}</div>${record?.error ? `<div class="wp-error">${esc(record.error)}</div>` : ""}`;
}

function siteRow(site: WpSiteView, data: WpDashboard, mainwp: boolean, selectable: boolean): string {
  const domain = esc(site.domain);
  const select = selectable
    ? ` tabindex="0" aria-selected="false" onclick="toggleSiteSelection(event, this)" onkeydown="toggleSiteSelection(event, this)"` : "";
  const box = selectable ? `
                <td class="site-select"><input class="site-checkbox" type="checkbox" onchange="paintFleetSelection()" aria-label="Select ${domain}"${
    connectable(site, data.mainwp) && !data.jobs.mainwp ? "" : " disabled"}></td>` : "";
  // The filter and each status column's sort go by the chips the row shows.
  const varnish = site.varnishCache && !data.varnishError ? varnishBadge(site) : null;
  const child = mainwp && site.domain !== data.mainwp.dashboard ? mainwpBadge(site, data.mainwp) : null;
  const rank = (badge: [string, string] | null): number => !badge ? ATTENTION_RANK.muted
    : badge[1] === "state-failed" ? ATTENTION_RANK.bad : badge[1] === "tone-warn" ? ATTENTION_RANK.warn
    : badge[1] === "state-done" ? ATTENTION_RANK.ok : ATTENTION_RANK.muted;
  const childRank = site.domain === data.mainwp.dashboard ? ATTENTION_RANK.ok : rank(child);
  const show = [
    Math.min(rank(varnish), rank(child)) <= ATTENTION_RANK.warn ? "attention" : "",
    varnish && varnish[1] !== "state-done" ? "varnish" : "",
    child && data.mainwp.sites[site.domain]?.status !== "connected" && data.mainwp.sites[site.domain]?.status !== "unsupported" ? "mainwp" : "",
  ].filter(Boolean).join(" ");
  return `
              <tr data-domain="${domain}" data-find="${esc(`${site.domain} ${site.user}`)}" data-show="${show}" data-sort-varnish="${data.varnishError ? "" : rank(varnish)}" data-sort-mainwp="${childRank}"${select}>${box}
                <td class="site-cell">${domain}<div class="hint">${esc(site.user)}</div></td>
                <td data-label="CLP Varnish Cache">${varnishCell(site, !data.varnishError, data.jobs.varnish)}</td>${
  mainwp ? `\n                <td data-label="MainWP Child">${mainwpCell(site, data.mainwp, data.jobs.mainwp)}</td>` : ""}
                <td class="action-cell"><button class="btn" type="button" data-domain="${domain}" onclick="signIn(this)">Sign in</button></td>
              </tr>`;
}

const JOB_TITLES: Record<WpJobView["task"], string> = {
  "varnish-check": "Checking CLP Varnish Cache",
  "varnish-install": "Installing CLP Varnish Cache",
  "mainwp-check": "Checking MainWP Child",
  "mainwp-connect": "Connecting sites to MainWP",
  "mainwp-cleanup": "Cleaning up MainWP",
  "new-site-plugins": "Installing plugins",
};

/** A running job's progress, in the section that starts it, below what was pressed. */
function jobLine(job: WpJobView | null): string {
  return job ? `
          <div class="wp-job"><div>${jobProgressHtml(job, JOB_TITLES[job.task], false, "You can leave this page.")}</div></div>` : "";
}

/** What a switch does in one line; what only somebody about to use it needs is under Details. */
function about(id: string, line: string, details: string[] = [], status = ""): string {
  return `<p class="hint">${line}</p>${status}${details.length ? `
            <details class="wp-details" id="${id}-details"><summary>Details</summary>${
  details.map((detail) => `<p class="hint">${detail}</p>`).join("")}</details>` : ""}`;
}

function batchToolbar(data: WpDashboard, count: number): string {
  const busy = data.jobs.mainwp ? " disabled" : "";
  return `
        ${FLEET_SELECTION_HTML}
        <div class="toolbar-end wp-batch">
          <button class="btn" type="button" data-needs-selection disabled onclick="connectMainwpSelected()"><span class="wp-long">Connect selected to MainWP</span><span class="wp-short">Connect selected</span></button>
          <button class="btn" type="button" data-count="${count}"${busy} onclick="connectMainwpAll(this)"><span class="wp-long">Connect all unconnected (${count})</span><span class="wp-short">Connect all (${count})</span></button>
        </div>`;
}

function sitesCard(data: WpDashboard): string {
  const sites = data.sites;
  if (sites.length === 0) {
    return `
    <div class="card card-table">
      <div class="card-header"><h2>WordPress sites</h2></div>
      <div class="empty">No site on this server has a WordPress in it.</div>
    </div>`;
  }
  const mainwp = !data.mainwpError && (Boolean(data.mainwp.dashboard) || data.mainwp.remote);
  // Batch connection is for a Dashboard on this server; one elsewhere connects each site itself.
  const unconnected = mainwp ? sites.filter((site) => connectable(site, data.mainwp)).length : 0;
  const selectable = unconnected > 0;
  // A one-site job shows on its row; a batch, under the buttons that started it.
  const batch = data.jobs.mainwp?.task === "mainwp-connect" && data.jobs.mainwp.domains.length > 1 ? data.jobs.mainwp : null;
  return `
    <div class="card card-table">
      <div class="card-header${selectable ? " toolbar" : ""}"><h2>WordPress sites</h2>${selectable ? batchToolbar(data, unconnected) : ""}</div>${jobLine(batch)}
      ${fleetFilterHtml({
        count: sites.length,
        placeholder: "Find a site or user",
        filters: [
          { value: "attention", label: "Needs attention" },
          ...(data.varnishError ? [] : [{ value: "varnish", label: "CLP Varnish Cache not active" }]),
          ...(mainwp ? [{ value: "mainwp", label: "MainWP not connected" }] : []),
        ],
        summary: `${sites.length} sites`,
      })}
      <div class="table-scroll">
        <table class="fleet-table wp-site-table${selectable ? " wp-selectable" : ""}">
          <thead>
            <tr>${selectable ? `
              <th scope="col" class="site-select"><input id="select-all" type="checkbox" onchange="selectAllSites(this.checked)" aria-label="Select all sites"${data.jobs.mainwp ? " disabled" : ""}></th>` : ""}
              <th scope="col" data-sort="domain">Site</th>
              <th scope="col" data-sort="varnish" title="The WordPress plugin that clears CloudPanel's Varnish cache when content changes">CLP Varnish Cache</th>${
  mainwp ? '\n              <th scope="col" data-sort="mainwp">MainWP Child</th>' : ""}
              <th scope="col" class="action-cell"></th>
            </tr>
          </thead>
          <tbody>${sites.map((site) => siteRow(site, data, mainwp, selectable)).join("")}
          </tbody>
        </table>
      </div>
      ${FLEET_FOOTER_HTML}
    </div>`;
}

const NEW_SITE_STATUS: Record<NewSitePluginStatus, [label: string, tone: string]> = {
  activated: ["Active", "state-done"],
  installed: ["Installed", ""],
  present: ["Already there", ""],
  failed: ["Failed", "state-failed"],
};

function when(stamp: string): string {
  return stamp ? `${esc(stamp.replace("T", " ").slice(0, 16))} UTC` : "";
}

function newSitePlugin(plugin: NewSitePluginOutcome): string {
  const [label, tone] = NEW_SITE_STATUS[plugin.status] ?? ["Failed", "state-failed"];
  const source = plugin.source === "upload" ? "uploaded" : "WordPress.org";
  return `<li><span class="wp-plugin-name">${esc(plugin.name)}</span> <span class="badge ${tone}">${label}</span> <span class="wp-note">${source}</span>${
    plugin.error ? `<div class="wp-error">${esc(plugin.error)}</div>` : ""}</li>`;
}

function newSiteRow(job: WpJobView): string {
  const result = job.result as NewSiteResult | null;
  const plugins = result?.plugins.length
    ? `<ul class="wp-plugin-list">${result.plugins.map(newSitePlugin).join("")}</ul>`
    : `<ul class="wp-plugin-list">${job.plugins.map((plugin) => `<li><span class="wp-plugin-name">${esc(plugin.name)}</span></li>`).join("")}</ul>`;
  const twoFactor = result?.twoFactor?.status === "failed"
    ? `<div class="wp-error">Two-factor setup failed: ${esc(result.twoFactor.error)}</div>` : "";
  const state = job.state === "failed"
    ? `<span class="badge state-failed">Failed</span><div class="wp-error">${esc(job.error)}</div>`
    : `<span class="hint">${when(job.finishedAt)}</span>`;
  return `
              <tr>
                <td class="site-cell">${esc(job.domains[0] ?? "")}${job.chosenBy ? `<div class="hint">chosen by ${esc(job.chosenBy)}</div>` : ""}</td>
                <td data-label="Plugins">${plugins}${twoFactor}</td>
                <td data-label="Finished">${state}</td>
              </tr>`;
}

/**
 * The plugins the new-site form starts with. Each change saves the whole list;
 * one that automation now installs is shown as such and left out of the next save.
 */
const AUTOMATIC_TITLE = "Installed on every new site by WordPress Tools' automation";

function defaultsCard(data: WpDashboard): string {
  const defaults = data.pluginDefaults ?? { server: [], automatic: [] };
  const rows = defaults.server.map((plugin) => {
    const automatic = defaults.automatic.includes(plugin.slug);
    const name = esc(plugin.name);
    const icon = plugin.icon ? `<img src="${esc(plugin.icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : "";
    const control = automatic ? `<span class="wp-note" title="${AUTOMATIC_TITLE}">Automatic</span>`
      : `<label class="wp-chosen-activate">Activate<span class="switch"><input type="checkbox"${plugin.activate ? " checked" : ""} onchange="setDefaultActivate(this)" aria-label="Activate ${name}"><span></span></span></label>`;
    return `
          <li data-slug="${esc(plugin.slug)}" data-name="${name}"${plugin.icon ? ` data-icon="${esc(plugin.icon)}"` : ""}${plugin.zip ? ` data-zip="${esc(plugin.zip)}"` : ""}${plugin.activate ? " data-activate" : ""}${automatic ? " data-automatic" : ""}>
            <span class="wp-plugin-icon">${icon}</span><span class="wp-chosen-text"><span class="wp-plugin-title">${name}</span><span class="wp-plugin-meta">${plugin.zip ? "Uploaded zip" : "WordPress.org"}</span></span>
            ${control}<button class="wp-icon-button wp-default-remove" type="button" aria-label="Remove ${name}" title="Remove" onclick="removeDefault(this)"></button>
          </li>`;
  }).join("");
  return `
    <div class="card" id="wp-default-plugins">
      <div class="card-header"><h2>Default plugins</h2></div>
      <p class="hint wp-defaults-note">The <a href="/site/new/wordpress">New WordPress Site</a> form starts with these, unless an account has saved its own default. Each site can still change them.</p>${
  data.pluginDefaultsError ? `
      <div class="alert wp-defaults-alert" role="alert">${esc(data.pluginDefaultsError)}. Adding a plugin below replaces the file, and with it each account's own default.</div>` : ""}
      <div class="wp-defaults-bar">
        <div class="wp-plugin-picker">
          <input type="search" id="wp-default-search" data-keep placeholder="Add a WordPress.org plugin" autocomplete="off" aria-label="Search WordPress.org plugins to add"
            aria-controls="wp-default-results" oninput="findDefaultSoon()" onkeydown="defaultSearchKey(event)">
          <ul class="wp-plugin-results" id="wp-default-results" aria-label="WordPress.org plugins" hidden></ul>
        </div>
        <label class="btn wp-defaults-upload" title="Up to 32 MB. Upload a newer zip of the same plugin to replace it.">Upload .zip<input type="file" id="wp-default-file" accept=".zip,application/zip" onchange="uploadDefault(this)"></label>
      </div>
      <ul class="wp-default-list" id="wp-default-list" aria-label="Default plugins" data-automatic="${esc(defaults.automatic.join(" "))}"${rows ? "" : " hidden"}>${rows}
      </ul>
    </div>`;
}

function newSitesCard(data: WpDashboard): string {
  const jobs = data.newSites ?? [];
  if (!jobs.length) return "";
  const running = jobs.filter((job) => job.state === "queued" || job.state === "running");
  const finished = jobs.filter((job) => !running.includes(job));
  return `
    <div class="card card-table">
      <div class="card-header"><h2>Plugins on new sites</h2></div>${
  running.length ? `
      <div class="wp-jobs">${running.map((job) => `
        ${jobProgressHtml(job, `Plugins for ${job.domains[0] ?? ""}`)}`).join("")}
      </div>` : ""}${
  finished.length ? `
      <div class="table-scroll">
        <table class="fleet-table wp-new-site-table">
          <thead><tr><th scope="col">Site</th><th scope="col">Plugins</th><th scope="col">Finished</th></tr></thead>
          <tbody>${finished.map(newSiteRow).join("")}
          </tbody>
        </table>
      </div>` : ""}
    </div>`;
}

function varnishSection(automatic: boolean, error: string, job: WpJobView | null): string {
  const title = "Install CLP Varnish Cache automatically";
  if (error) return `<div class="wp-section"><h3>${title}</h3><div class="alert" role="alert">${esc(error)}</div></div>`;
  const busy = job ? " disabled" : "";
  return `
      <div class="wp-section">
        <div class="split-card">
          <div>
            <h3>${title}</h3>
            ${about("varnish-automatic", "Installs the plugin that clears a WordPress site's Varnish cache when its content changes.", [
    "Covers sites with Varnish Cache on in CloudPanel, checked every 15 minutes. On a multisite the plugin is activated network-wide.",
    "A plugin someone deactivated or removed is left alone.",
    "While this is off, Check now only reports.",
  ])}
          </div>
          <div class="wp-controls">
            <label class="switch"><input id="varnish-automatic" type="checkbox" aria-label="${title}" ${automatic ? "checked" : ""}${busy} onchange="setAutomatic(this)"><span></span></label>
            <button class="btn" id="varnish-check" type="button"${busy} onclick="checkSites()">${job?.task === "varnish-check" ? "Checking…" : "Check now"}</button>
          </div>
        </div>${jobLine(job)}
      </div>`;
}

function dashboardPicker(sites: WpSiteView[], state: MainwpView, busy = false): string {
  const locked = state.connections > 0 || state.cleanup || busy;
  const options = sites.map((site) =>
    `<option value="${esc(site.domain)}"${site.domain === state.dashboard ? " selected" : ""}>${esc(site.domain)}</option>`).join("");
  return `<div class="mainwp-picker">
          <label for="mainwp-dashboard">MainWP Dashboard</label>
          <select id="mainwp-dashboard" onchange="setMainwpDashboard(this)" ${locked ? "disabled" : ""}>${
  state.dashboard || state.remote ? "" : '<option value="">Choose a site</option>'}<option value="@remote"${
  state.remote ? " selected" : ""}>On another server</option>${options}</select>${
  state.connections > 0 && !state.cleanup ? '\n          <p class="hint">To choose another Dashboard, turn off and clean up first.</p>' : ""}
        </div>`;
}

function mainwpSection(sites: WpSiteView[], state: MainwpView, error: string, job: WpJobView | null): string {
  const title = state.remote ? "Install MainWP Child automatically" : "Keep every site connected to MainWP";
  if (error) return `<div class="wp-section"><h3>${title}</h3><div class="alert" role="alert">${esc(error)}</div></div>`;
  const cleanable = state.owned > 0 || state.cleanup;
  const busy = job ? " disabled" : "";
  const cleanup = cleanable
    ? `<button class="btn" type="button"${busy} onclick="cleanupMainwp()">${state.cleanup ? "Retry cleanup…" : "Turn off and clean up…"}</button>`
    : "";
  const note = state.cleanup
    ? '<p class="mainwp-note" role="status">Cleanup pending. Automation stays off until what WordPress Tools added is removed.</p>'
    : "";
  if (!state.dashboard && !state.remote) {
    // A deleted Dashboard can leave Child plugins the addon installed, which cleanup still removes.
    return `
      <div class="wp-section">
        <h3>MainWP</h3>
        <p class="hint">Choose where your MainWP Dashboard runs to set up MainWP Child on the other WordPress sites.</p>
        <div class="mainwp-controls">
          ${dashboardPicker(sites, state)}
          ${cleanup}
        </div>${jobLine(job)}
        ${note}
      </div>`;
  }
  const summary = state.remote
    ? about("mainwp-automatic", "Installs MainWP Child, inactive, on each WordPress site that never had it.", [
      "Activate a site just before adding it in your Dashboard. MainWP Child turns itself off when no Dashboard connects soon after.",
      "Sites are checked every 15 minutes. A Child removed in WordPress is left alone.",
    ])
    : about("mainwp-automatic", "Installs MainWP Child on each WordPress site and connects it to this Dashboard.", [
      "Sites are checked every 15 minutes, and connected once they answer over HTTPS. Multisite networks are left alone.",
      "A site connected to another Dashboard is moved to this one. A site removed in the Dashboard is connected again, usually within 15 minutes; other changes are noticed within 6 hours.",
      "Site administrators cannot see, deactivate or disconnect MainWP Child. Turning this off keeps the connections.",
    ]);
  return `
      <div class="wp-section">
        <div class="split-card">
          <div>
            <h3>${title}</h3>
            ${summary}
          </div>
          <label class="switch"><input id="mainwp-automatic" type="checkbox" aria-label="${title}" ${state.enabled ? "checked" : ""} ${state.cleanup || job ? "disabled" : ""} onchange="setMainwpAutomatic(this)"><span></span></label>
        </div>
        <div class="mainwp-controls">
          ${dashboardPicker(sites, state, Boolean(job))}
          <button class="btn" id="mainwp-check" type="button"${busy} onclick="checkMainwp()">${job?.task === "mainwp-check" ? "Checking…" : "Check now"}</button>
          ${cleanup}
        </div>${jobLine(job)}
        ${note}
      </div>`;
}

function switchSection(title: string, id: string, on: boolean, handler: string, line: string, details: string[], error: string): string {
  return error
    ? `<div class="wp-section"><h3>${title}</h3><div class="alert" role="alert">${esc(error)}</div></div>`
    : `
      <div class="wp-section">
        <div class="split-card">
          <div>
            <h3>${title}</h3>
            ${about(id, line, details)}
          </div>
          <label class="switch"><input id="${id}" type="checkbox" aria-label="${title}" ${on ? "checked" : ""} onchange="${handler}(this)"><span></span></label>
        </div>
      </div>`;
}

/** The switches that change what CloudPanel's own pages draw, which saving renders again. */
function panelPagesCard(data: WpDashboard): string {
  return `
    <div class="card">
      <div class="card-header"><h2>CloudPanel's pages</h2></div>
      ${switchSection("Sign in from the domain", "domain-link", data.domainLink.signIn, "setDomainLink",
    "Clicking the domain on a WordPress site's pages signs you in. Ctrl-click still opens the site.", [],
    data.domainLinkError)}
      ${switchSection("Site managers choose plugins for new sites", "new-site-managers", data.newSiteAccess?.siteManagers ?? false, "setNewSiteManagers",
    "Adds the Plugins row to the New WordPress Site form for site managers too.",
    ["They can choose WordPress.org plugins and the server's default plugins, and save their own default. Only administrators can upload zips."],
    data.newSiteAccessError ?? "")}
      ${switchSection("Two-factor sign-in for new sites", "new-site-two-factor", data.newSiteAccess?.twoFactor ?? false, "setNewSiteTwoFactor",
    "Offers two-factor sign-in for the admin user on the New WordPress Site form.",
    ["It installs the Two Factor plugin. Only the page after creation shows the code to scan. WP Login needs no code."],
    data.newSiteAccessError ?? "")}
      ${passwordManagerSection(data)}
    </div>`;
}

const PASSWORD_MANAGER_LABELS: Record<PasswordManager, string> = { none: "Other or none", bitwarden: "Bitwarden" };

function passwordManagerSection(data: WpDashboard): string {
  if (data.newSiteAccessError) return "";
  const current = data.newSiteAccess?.passwordManager ?? "none";
  const options = PASSWORD_MANAGERS.map((value) =>
    `<option value="${value}"${value === current ? " selected" : ""}>${PASSWORD_MANAGER_LABELS[value]}</option>`).join("");
  return `
      <div class="wp-section">
        <div class="split-card">
          <div>
            <h3><label for="password-manager">Password manager</label></h3>
            <p class="hint">With Bitwarden, a new WordPress site's sign-in comes as a file to import, two-factor code included.</p>
          </div>
          <select id="password-manager" class="wp-password-manager" onchange="setPasswordManager(this)">${options}</select>
        </div>
      </div>`;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function wpCronSection(data: WpDashboard): string {
  const title = "Run WP-Cron from the server";
  if (data.wpCronError) return `<div class="wp-section"><h3>${title}</h3><div class="alert" role="alert">${esc(data.wpCronError)}</div></div>`;
  const state = data.wpCron ?? { enabled: false, sites: {} };
  const records = Object.entries(state.sites);
  const count = (status: string) => records.filter(([, record]) => record.status === status).length;
  const summary = state.enabled
    ? [
      count("server") ? `Runs on ${plural(count("server"), "site")}.` : "",
      count("own-job") ? `${plural(count("own-job"), "site has its own job", "sites have their own job")}.` : "",
      count("multisite") ? `${plural(count("multisite"), "multisite network")} skipped.` : "",
    ].filter(Boolean).join(" ")
    : records.length ? `Removing from ${plural(records.length, "site")}.` : "";
  const failed = records.filter(([, record]) => record.status === "error");
  const status = `${
  summary ? `\n            <p class="hint wp-cron-summary">${summary}</p>` : ""}${
  failed.map(([domain, record]) => `\n            <div class="wp-error">${esc(domain)}: ${esc(record.error)}</div>`).join("")}`;
  return `
      <div class="wp-section">
        <div class="split-card">
          <div>
            <h3>${title}</h3>
            ${about("wp-cron", "Runs each WordPress site's scheduled tasks every 5 minutes instead of on visits.", [
    "Tasks can wait for hours on cached and password-protected sites, which seldom get visits.",
    "Each site gets a job in its Cron Jobs tab, unless it has its own. New sites are found every 15 minutes, and multisite networks are left alone.",
    "Turning this off removes what it added.",
  ], status)}
          </div>
          <label class="switch"><input id="wp-cron" type="checkbox" aria-label="${title}" ${state.enabled ? "checked" : ""} onchange="setWpCron(this)"><span></span></label>
        </div>
      </div>`;
}

function automationCard(data: WpDashboard): string {
  return `
    <div class="card">
      <div class="card-header"><h2>Automation</h2></div>
      ${varnishSection(data.varnish.enabled, data.varnishError, data.jobs.varnish)}
      ${mainwpSection(data.sites, data.mainwp, data.mainwpError, data.jobs.mainwp)}
      ${wpCronSection(data)}
    </div>`;
}

function sitesAttention(data: WpDashboard): "bad" | "warn" | undefined {
  const mainwp = !data.mainwpError && (Boolean(data.mainwp.dashboard) || data.mainwp.remote);
  let warn = false;
  for (const site of data.sites) {
    if (!data.varnishError && site.varnishCache) {
      const tone = varnishBadge(site)[1];
      if (tone === "state-failed") return "bad";
      if (tone === "tone-warn") warn = true;
    }
    if (mainwp && site.domain !== data.mainwp.dashboard) {
      const tone = mainwpBadge(site, data.mainwp)[1];
      if (tone === "state-failed") return "bad";
      if (tone === "tone-warn") warn = true;
    }
  }
  return warn ? "warn" : undefined;
}

function newSitesAttention(data: WpDashboard): "bad" | undefined {
  if (data.pluginDefaultsError) return "bad";
  for (const job of data.newSites ?? []) {
    if (job.state === "failed") return "bad";
    const result = job.result as NewSiteResult | null;
    if (result?.twoFactor?.status === "failed" || result?.plugins.some((plugin) => plugin.status === "failed")) return "bad";
  }
  return undefined;
}

function settingsAttention(data: WpDashboard): "bad" | "warn" | undefined {
  if (data.varnishError || data.mainwpError || data.domainLinkError || data.newSiteAccessError || data.wpCronError) return "bad";
  if (data.mainwp.cleanup || Object.values(data.wpCron?.sites ?? {}).some((record) => record.status === "error")) return "warn";
  return undefined;
}

/** Everything below the heading; the page repaints it from `/api/dashboard` after a change. */
export function dashboardBody(data: WpDashboard): string {
  const newSites = data.newSites ?? [];
  const tabs: SectionTab[] = [
    { id: "sites", label: "Sites", count: data.sites.length, attention: sitesAttention(data), content: sitesCard(data) },
    { id: "new-sites", label: "New sites", count: newSites.length || undefined, attention: newSitesAttention(data), content: `${defaultsCard(data)}${newSitesCard(data)}` },
    { id: "settings", label: "Settings", attention: settingsAttention(data), content: `${automationCard(data)}${panelPagesCard(data)}` },
  ];
  return sectionShellHtml("wp-tools", "WordPress Tools sections", tabs, "sites");
}

export function dashboardView(data: WpDashboard): string {
  return `
    <div class="page-heading">
      <div>
        <h1>WordPress Tools</h1>
        <p>Sign in to any WordPress site on this server as its first administrator, and automate plugins and WP-Cron.</p>
      </div>
    </div>
    <div id="wp-dashboard">${dashboardBody(data)}</div>`;
}
