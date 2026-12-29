import MEMORY_JS from "./memory.client.js" with { type: "text" };
import STORAGE_JS from "./storage.client.js" with { type: "text" };
import { memoryCard } from "./memory-view";
import { storageAttention, storageCard, storageCell, storageShown, usedStorage } from "./storage-view";
import CLIENT_JS_BODY from "./views.client.js" with { type: "text" };
import { esc } from "../../../lib/app-http";
import {
  createAddonChrome, dialogHeaderHtml, dialogSubmitHtml, SETTING_LINES_JS, FLEET_FOOTER_HTML, FLEET_SELECTION_HTML, FLEET_ROW_SELECTION_JS, fleetFilterHtml, filterWord, JOB_PROGRESS_JS, labelTipHtml, lineHtml, lineListHtml, newSitesHtml, plural, titleTipHtml,
  valueFilters, sectionShellHtml, type SectionTab,
} from "../../../lib/app-ui";
import { taskNotice } from "../../../lib/notices";
import { mountPath } from "../../../lib/mount";
import {
  DEFAULT_CATEGORY_PROFILE, DEFAULT_CATEGORY_STORAGE, PM_MODES, type ResourceLimitsState, type PhpSiteState, type PoolCategory, type PoolProfile,
  type PoolSiteState,
} from "../action";

const BASE = mountPath("resource-limits");

// Cards, switches, the form grid, the confirmation dialog and the inline notice
// are in lib/app-ui; only what this addon alone draws is here.
import STYLE from "./views.css" with { type: "text" };

interface Field {
  key: keyof PoolProfile;
  label: string;
  /** Behind the "?" beside the label. */
  tip?: string;
  /** The process manager modes php-fpm reads this directive under. */
  modes: readonly string[];
}

const ALL_MODES = PM_MODES;

/**
 * The category dialog's directives. The `modes` list is the same one the action
 * writes by: a field the mode does not use is hidden rather than removed, so
 * switching the mode back finds the number that was typed still there.
 */
const FIELDS: Field[] = [
  {
    key: "maxChildren",
    label: "Max PHP workers",
    modes: ALL_MODES,
  },
  {
    key: "startServers",
    label: "Start servers",
    modes: ["dynamic"],
  },
  {
    key: "minSpareServers",
    label: "Min spare servers",
    modes: ["dynamic"],
  },
  {
    key: "maxSpareServers",
    label: "Max spare servers",
    modes: ["dynamic"],
  },
  {
    key: "processIdleTimeout",
    label: "Idle timeout (seconds)",
    modes: ["ondemand"],
  },
  {
    key: "maxRequests",
    label: "Max requests per worker",
    tip: "0 for no limit.",
    modes: ALL_MODES,
  },
  {
    key: "requestTerminateTimeout",
    label: "Request timeout (seconds)",
    tip: "0 for no limit.",
    modes: ALL_MODES,
  },
  {
    key: "rlimitFiles",
    label: "Open file limit",
    modes: ALL_MODES,
  },
];

const PM_LABELS: Record<string, string> = {
  ondemand: "On demand, stops idle workers",
  dynamic: "Dynamic, keeps some ready",
  static: "Static, keeps all running",
};

function pmLabel(mode: string): string {
  return PM_LABELS[mode] ?? mode;
}

function workerSummary(profile: PoolProfile): string {
  if (profile.pm === "dynamic") {
    return `Dynamic, ${profile.minSpareServers}–${profile.maxSpareServers} spare, up to ${profile.maxChildren}`;
  }
  if (profile.pm === "static") return `Static, ${profile.maxChildren} always running`;
  return `On demand, up to ${profile.maxChildren}`;
}

function seconds(value: number): string {
  return value === 0 ? "Off" : `${value}s`;
}

/** The two limits that are about a single worker rather than about the pool. */
function recycleSummary(profile: PoolProfile): string {
  const recycle = profile.maxRequests === 0 ? "Workers are never recycled" : `Recycled every ${profile.maxRequests} requests`;
  return profile.requestTerminateTimeout === 0
    ? `${recycle}, no request limit`
    : `${recycle}, ${profile.requestTerminateTimeout}s request limit`;
}

const NO_CATEGORY = "None (CloudPanel's limits)";

function profileField(field: Field, profile: PoolProfile): string {
  const hidden = field.modes.includes(profile.pm) ? "" : " hidden";
  return `<div class="form-field" data-modes="${esc(field.modes.join(" "))}"${hidden}>
      ${labelTipHtml(`category-${field.key}`, esc(field.label), field.tip)}
      <input id="category-${esc(field.key)}" data-field="${esc(field.key)}" type="number" inputmode="numeric" step="1" min="0" value="${esc(profile[field.key])}"${field.tip ? ` aria-describedby="category-${field.key}-tip"` : ""}>
    </div>`;
}

/**
 * The category dialog: name, process manager and most workers, which are what
 * a category is chosen by, and the rest behind More limits.
 */
function categoryForm(profile: PoolProfile): string {
  const modeOptions = ALL_MODES
    .map((mode) => `<option value="${esc(mode)}" ${profile.pm === mode ? "selected" : ""}>${esc(pmLabel(mode))}</option>`)
    .join("");
  const more = FIELDS.filter((field) => field.key !== "maxChildren").map((field) => profileField(field, profile)).join("");
  return `<div id="category-profile">
    <div class="form-grid">
      <div class="form-field form-field-full">
        <label for="category-name">Name</label>
        <input id="category-name" type="text" maxlength="40" autocomplete="off" placeholder="Standard" autofocus>
      </div>
      <div class="form-field">
        <label for="category-pm">Process manager</label>
        <select id="category-pm" data-field="pm" onchange="paintProfileModes()">${modeOptions}</select>
      </div>
      ${profileField(FIELDS.find((field) => field.key === "maxChildren")!, profile)}
      <div class="form-field">
        ${labelTipHtml("category-storage", "Storage (GB)", "Files and databases together. 0 for no limit.")}
        <input id="category-storage" data-field="storage" type="number" inputmode="numeric" step="1" min="0" value="${DEFAULT_CATEGORY_STORAGE}" aria-describedby="category-storage-tip">
      </div>
    </div>
    <details class="disclosure" id="category-more"><summary><div><span class="summary-title">More limits</span></div></summary>
      <div class="form-grid">
        ${more}
        <div class="form-field form-field-full">
          <label for="category-description">Description (optional)</label>
          <input id="category-description" type="text" maxlength="240" autocomplete="off">
        </div>
      </div>
    </details>
  </div>`;
}

export const CLIENT_JS = `
${FLEET_ROW_SELECTION_JS}
${SETTING_LINES_JS}
${JOB_PROGRESS_JS}
${MEMORY_JS}
${STORAGE_JS}
${CLIENT_JS_BODY}`;

export const { layout } = createAddonChrome({ base: BASE, css: STYLE, script: CLIENT_JS });

function categoryOptions(categories: PoolCategory[], selected: string | null, none = NO_CATEGORY): string {
  return [`<option value="">${esc(none)}</option>`]
    .concat(categories.map((category) =>
      `<option value="${esc(category.id)}"${category.id === selected ? " selected" : ""}>${esc(category.name)}</option>`))
    .join("");
}

/**
 * The bulk picker starts on nothing rather than on a real choice: the button
 * beside it acts on however many sites are ticked, and the first entry of a
 * list should not be the one that empties a category.
 */
function bulkOptions(categories: PoolCategory[]): string {
  return [`<option value="" selected disabled>Choose a category</option>`]
    .concat(categories.map((category) => `<option value="${esc(category.id)}">${esc(category.name)}</option>`))
    .concat([`<option value="none">${esc(NO_CATEGORY)}</option>`])
    .join("");
}

function categoryRow(category: PoolCategory, sites: number): string {
  return lineHtml({
    attrs: ` data-category="${esc(JSON.stringify(category))}" data-sites="${sites}"`,
    name: category.name,
    title: category.description && `${category.name}: ${category.description}`,
    onclick: "openCategoryDialog(this)",
    what: esc(workerSummary(category.profile)),
    note: esc(recycleSummary(category.profile)),
    count: plural(sites, "site"),
  });
}

const TYPES: Record<string, string> = { nodejs: "Node.js", python: "Python", static: "Static", "reverse-proxy": "Reverse proxy" };
const runs = (site: PoolSiteState) => site.phpVersion ? `PHP ${site.phpVersion}` : TYPES[site.type] ?? site.type;

function siteTableRow(site: PoolSiteState, { categories, storage }: ResourceLimitsState): string {
  const category = categories.find((candidate) => candidate.id === site.categoryId);
  const show = [site.drifted ? "drifted" : "", filterWord("php", runs(site)), filterWord("category", category?.name ?? NO_CATEGORY)].filter(Boolean).join(" ");
  return `<tr data-domain="${esc(site.domain)}" data-show="${show}" data-sort-category="${esc(category?.name ?? "")}" data-sort-running="${site.current ? esc(workerSummary(site.current)) : ""}" data-sort-storage="${usedStorage(storage.sites[site.domain])}" data-category-id="${esc(site.categoryId ?? "")}" data-drifted="${site.drifted}" tabindex="0" aria-selected="false" onclick="toggleSiteSelection(event, this)" onkeydown="toggleSiteSelection(event, this)">
    <td class="site-select"><input class="site-checkbox" type="checkbox" onchange="paintFleetSelection()" aria-label="Select ${esc(site.domain)}"></td>
    <td class="site-cell">${esc(site.domain)}<span class="hint">${esc(runs(site))}</span></td>
    <td data-label="Category"><select id="category-${esc(site.domain)}" aria-label="Category for ${esc(site.domain)}" onchange="assignRow(this)">${categoryOptions(categories, site.categoryId, "None")}</select></td>
    <td class="limit-cell wide-cell" data-label="Now running">${site.current ? esc(workerSummary(site.current)) : "No PHP"}${
      site.drifted ? `<div class="hint"><span class="tone-warn">${category ? `Not ${esc(category.name)}'s limits` : "Not its category's limits"}</span></div>` : ""}</td>${
      storageShown(storage) ? `
    <td class="limit-cell storage-cell wide-cell" data-label="Storage">${storageCell(storage.sites[site.domain], storage.recounting)}</td>` : ""}
  </tr>`;
}

function memoryAttention(memory: ResourceLimitsState["memory"]): "bad" | "warn" | undefined {
  if ("error" in memory) return "bad";
  if (
    memory.mysql.pending
    || (memory.settings.mysql && !memory.mysql.inPlace)
    || Boolean(memory.redis.problem)
    || (memory.settings.redis && !memory.redis.capped)
    || (memory.settings.oom && !memory.oom.inPlace)
  ) return "warn";
  return undefined;
}

export function dashboardView(state: ResourceLimitsState): string {
  const counts = new Map(state.categories.map((category) => [category.id, 0]));
  for (const site of state.sites) {
    if (site.categoryId) counts.set(site.categoryId, (counts.get(site.categoryId) ?? 0) + 1);
  }
  const drifted = state.sites.filter((site) => site.drifted).length;

  const categoryRows = state.categories.map((category) => categoryRow(category, counts.get(category.id) ?? 0)).join("");
  const siteRows = state.sites.map((site) => siteTableRow(site, state)).join("");
  const total = state.sites.length;

  const sitesPanel = `${drifted
    ? taskNotice({
      title: drifted === 1 ? "1 site no longer matches its category" : `${drifted} sites no longer match their category`,
      text: `Changing a PHP version does this. Repair puts ${drifted === 1 ? "it" : "them"} back within fifteen minutes.`,
      action: `<button class="btn" type="button" onclick="repairDrifted()">Put ${drifted === 1 ? "it" : "them"} back now</button>`,
    })
    : ""}
  ${total || state.storage.stage !== "off" ? storageCard(state.storage) : ""}
  <div class="card card-table">
  ${total
    ? `<div class="card-header toolbar">
        <h2>Sites</h2>
        ${FLEET_SELECTION_HTML}
        <div class="toolbar-end actions bulk-assign when-picked">
          <select id="bulk-category" data-keep aria-label="Category to put the selected sites in">${bulkOptions(state.categories)}</select>
          <button class="btn" id="assign-selected" type="button" disabled data-needs-selection onclick="assignSelected()">Assign selected</button>
        </div>
      </div>
      ${fleetFilterHtml({ count: total, filters: [
        { value: "drifted", label: "Drifted" },
        ...valueFilters("Type", "php", state.sites.map(runs)),
        ...valueFilters("Category", "category", state.sites.map((site) => state.categories.find((category) => category.id === site.categoryId)?.name ?? NO_CATEGORY)),
      ], summary: plural(total, "site") })}
      <div class="table-scroll"><table class="fleet-table php-sites-table"><thead><tr>
        <th scope="col" class="site-select"><input id="select-all" type="checkbox" onchange="selectAllSites(this.checked)" aria-label="Select all sites" aria-describedby="picking-hint"></th>
        <th scope="col" data-sort="domain">Site</th><th scope="col" data-sort="category">Category</th><th scope="col" data-sort="running">Now running</th>${storageShown(state.storage) ? '<th scope="col" data-sort="storage">Storage</th>' : ""}
      </tr></thead><tbody>${siteRows}</tbody></table></div>
      ${FLEET_FOOTER_HTML}`
    : '<div class="empty">No sites yet.</div>'}
  </div>`;

  const categoriesPanel = lineListHtml({
    id: "rl-categories",
    title: titleTipHtml("rl-categories", "Categories", "Limits apply to every site separately: one category on many sites multiplies its workers."),
    actions: `${newSitesHtml("default-category", "setDefaultCategory(this)", categoryOptions(state.categories, state.defaultCategoryId))}
      <button class="text-btn" type="button" aria-label="Add category" onclick="openCategoryDialog(this)">Add<span class="lines-wide"> category</span></button>`,
    rows: categoryRows, empty: "No categories yet.",
  });

  const tabs: SectionTab[] = [
    { id: "memory", label: "Memory", attention: memoryAttention(state.memory), content: memoryCard(state.memory, state.sites) },
    { id: "sites", label: "Sites", count: total, attention: drifted ? "warn" : storageAttention(state.storage), content: sitesPanel },
    { id: "categories", label: "Categories", count: state.categories.length, content: categoriesPanel },
  ];

  return `<div class="page-heading">
    <div><h1>Resource Limits</h1></div>
  </div>
  ${sectionShellHtml("resource-limits", "Resource Limits sections", tabs, "memory")}
  <dialog id="category-dialog" class="dialog-wide" aria-labelledby="category-dialog-title" data-default-profile="${esc(JSON.stringify({ ...DEFAULT_CATEGORY_PROFILE, storage: DEFAULT_CATEGORY_STORAGE }))}">
    ${dialogHeaderHtml("category-dialog-title", "New category")}
    <form novalidate onsubmit="event.preventDefault(); saveCategory()">
      ${categoryForm(DEFAULT_CATEGORY_PROFILE)}
      ${dialogSubmitHtml("Save category", '<button class="btn btn-danger dialog-start" id="category-delete" type="button" onclick="deleteCategory()">Delete</button>')}
    </form>
  </dialog>`;
}

/**
 * The read-only block CloudPanel's own Settings tab shows beside its PHP
 * Settings form, in the panel's own markup. Changing limits is a decision about
 * a category rather than about one site, so it happens on the addon page and
 * this only reports what the site ended up with.
 */
export function siteCardHtml(site: PhpSiteState): string {
  const rows: [string, string][] = [
    ["Process Manager", pmLabel(site.current.pm)],
    ["Max Children", String(site.current.maxChildren)],
  ];
  if (site.current.pm === "dynamic") {
    rows.push(
      ["Start Servers", String(site.current.startServers)],
      ["Min Spare Servers", String(site.current.minSpareServers)],
      ["Max Spare Servers", String(site.current.maxSpareServers)],
    );
  }
  if (site.current.pm === "ondemand") rows.push(["Idle Timeout", seconds(site.current.processIdleTimeout)]);
  rows.push(
    ["Max Requests per Worker", site.current.maxRequests === 0 ? "Never recycled" : String(site.current.maxRequests)],
    ["Request Timeout", seconds(site.current.requestTerminateTimeout)],
    ["Open File Limit", String(site.current.rlimitFiles)],
  );

  const cell = (label: string, value: string, width = "col-6 col-lg-4") =>
    `<div class="${width}"><label class="col-form-label">${esc(label)}</label>
      <div class="clp-addon-readonly">${esc(value)}</div></div>`;

  const drift = site.drifted
    ? `<div class="row"><div class="col"><div class="form-text">These are not the limits saved for this category: the PHP version changed and CloudPanel wrote the pool file again. The addon puts them back within fifteen minutes.</div></div></div>`
    : "";

  return `<div class="row">${cell("Category", site.categoryName ?? NO_CATEGORY, "col-6")}${cell("Workers", workerSummary(site.current), "col-6")}</div>${drift}
    <details class="clp-addon-limits"><summary>All limits</summary>
      <div class="row">${rows.map(([label, value]) => cell(label, value)).join("")}</div></details>`;
}
