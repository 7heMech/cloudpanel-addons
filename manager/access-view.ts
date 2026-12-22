// Server-rendered HTML for /addons/access (delegated access policy,
// effective-access inspector, and admin-only read-only site-tab preview).
import { esc } from "../lib/app-http";
import { sectionShellHtml, type SectionTab } from "../lib/app-ui";
import {
  ACCESS_LEVELS, accessLevelLabel, isDelegatedRole,
  roleLabel, roleMayDelegateAddon, type AccessLevel, type EffectiveAccess,
} from "../lib/delegated-access";
import {
  DELEGATABLE_ADDONS, DELEGATED_ADDONS, PREVIEWABLE_ADDONS, SITE_TAB_ADDONS, type DelegatableAddon,
} from "../lib/delegated-addons";
import type { AccessAdminView, AccessUserRow } from "./action";

/** `DNS, Git Deploy, and Stager`, from the addons' own titles. */
export function addonTitles(addons: readonly DelegatableAddon[], word: "and" | "or"): string {
  const titles = addons.map((addon) => DELEGATED_ADDONS[addon].title);
  if (titles.length < 3) return titles.join(` ${word} `);
  return `${titles.slice(0, -1).join(", ")}, ${word} ${titles.at(-1)}`;
}

function levelBadge(level: AccessLevel): string {
  const tone = level === "write" ? "tone-ok" : level === "read" ? "tone-info" : "";
  return `<span class="badge ${tone}">${esc(accessLevelLabel(level))}</span>`;
}

function sourceLabel(eff: EffectiveAccess, role: string): string {
  switch (eff.source) {
    case "override": return "user override";
    case "role": return `from ${roleLabel(role)} default`;
    case "restricted": return "Site Manager only";
    case "inactive": return "account inactive";
    case "damaged": return "policy file damaged";
    case "admin": return "administrator";
  }
}

function levelOptions(selected: AccessLevel): string {
  return ACCESS_LEVELS.map((level) =>
    `<option value="${level}"${level === selected ? " selected" : ""}>${esc(accessLevelLabel(level))}</option>`,
  ).join("");
}

const ADMIN_ONLY_AREAS = [
  "API credentials",
  "Shared DNS profiles",
  "Panel hostname",
  "DNS-only domains",
  "Redirects",
  "Firewall (including per-site Cloudflare switches)",
  "Whole-zone Cloudflare and WAF settings",
  "SMTP Relay",
  "Resource Limits",
  "System Tweaks",
  "Terminal",
  "Manager",
  "Panel Tweaks admin pages",
  "Security Keys admin pages",
  "WP Tools admin pages",
] as const;

function actionListHtml(items: readonly string[]): string {
  return `<ul class="access-level-list">${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`;
}

function roleDefaultsPanel(view: AccessAdminView): string {
  const enabledSet = new Set(view.enabled);
  const rows = DELEGATABLE_ADDONS.map((addon) => {
    const meta = DELEGATED_ADDONS[addon];
    const enabled = enabledSet.has(addon);
    const smLevel = view.policy.roles.ROLE_SITE_MANAGER[addon];
    const userLevel = view.policy.roles.ROLE_USER[addon];
    const notes = [meta.scopeNote, meta.userNote]
      .filter((note): note is string => Boolean(note))
      .map((note) => `<p class="access-level-note">${esc(note)}</p>`).join("");
    const userControl = roleMayDelegateAddon("ROLE_USER", addon)
      ? `<select class="access-select" data-role-grant="ROLE_USER" data-addon="${addon}" aria-label="${esc(meta.title)} default for Users" onchange="syncAccessDirty()">${levelOptions(userLevel)}</select>`
      : `<div class="access-unavailable"><span><span class="visually-hidden">${esc(meta.title)} for Users: </span>Not available</span><span class="hint">Site Manager only</span></div>`;
    return `<tr>
      <td class="wide-cell access-addon-cell">
        <div class="access-addon-head">
          <strong>${esc(meta.title)}</strong>
          ${enabled ? '<span class="badge tone-ok">Enabled</span>' : '<span class="badge">Disabled</span>'}
        </div>
        <p class="access-addon-summary">${esc(meta.summary)}</p>
        <details class="access-actions-detail" id="access-actions-${addon}" ontoggle="syncAccessDetailsToggle()">
          <summary>Read and Site Write actions<span class="visually-hidden"> for ${esc(meta.title)}</span></summary>
          <div class="access-actions-panel">
            <div class="access-actions-grid">
              <div class="access-level-block">
                <span class="badge tone-info">Read</span>
                ${actionListHtml(meta.readActions)}
              </div>
              <div class="access-level-block">
                <span class="badge tone-ok">Site Write</span>
                ${actionListHtml(meta.writeActions)}
              </div>
            </div>
            ${notes}
          </div>
        </details>
      </td>
      <td class="access-role-cell" data-label="Site Manager">
        <select class="access-select" data-role-grant="ROLE_SITE_MANAGER" data-addon="${addon}" aria-label="${esc(meta.title)} default for Site Managers" onchange="syncAccessDirty()">${levelOptions(smLevel)}</select>
      </td>
      <td class="access-role-cell" data-label="User">${userControl}</td>
    </tr>`;
  }).join("");

  const adminOnlyItems = ADMIN_ONLY_AREAS.map((area) => `<li>${esc(area)}</li>`).join("");

  return `<div class="card card-table">
    <div class="card-header access-role-header">
      <div>
        <h2>Default access by role</h2>
        <p class="hint">Site Managers reach every site in CloudPanel. Users reach only sites assigned to them.</p>
      </div>
      <button class="btn access-details-toggle" type="button" data-access-toggle-details aria-expanded="false" onclick="toggleAllAccessDetails()">Show action details</button>
    </div>
    <div class="table-scroll">
      <table class="fleet-table access-role-table">
        <thead><tr>
          <th scope="col">Addon</th>
          <th scope="col" class="access-role-col">Site Manager<span class="access-col-scope">All sites</span></th>
          <th scope="col" class="access-role-col">User<span class="access-col-scope">Assigned sites</span></th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="access-save-bar">
      <span class="hint" data-access-dirty-note>Changes take effect immediately on save.</span>
      <button class="btn btn-primary" type="button" data-access-save disabled onclick="saveAccessPolicy()">Save changes</button>
    </div>
  </div>
  <div class="card access-boundaries">
    <div class="access-boundaries-col">
      <h2>Always administrator-only</h2>
      <p class="hint">Never exposed to non-administrators, even with Site Write.</p>
      <ul class="access-admin-list">${adminOnlyItems}</ul>
    </div>
    <div class="access-boundaries-col access-boundaries-where">
      <h2>Where delegated tools appear</h2>
      <dl class="access-locations">
        <div>
          <dt>Site tabs</dt>
          <dd>${esc(addonTitles(SITE_TAB_ADDONS, "and"))} appear inside CloudPanel's site pages.</dd>
        </div>
        <div>
          <dt>Instatic CMS</dt>
          <dd>Opens its owned-sites list at <span class="mono">/addons/instatic/</span>.</dd>
        </div>
        <div>
          <dt>Top header</dt>
          <dd>Non-administrators never receive an Addons link.</dd>
        </div>
      </dl>
    </div>
  </div>`;
}

function userOverrideSelect(user: AccessUserRow, addon: DelegatableAddon, view: AccessAdminView): string {
  const meta = DELEGATED_ADDONS[addon];
  const role = isDelegatedRole(user.role) ? user.role : null;
  if (!role || !roleMayDelegateAddon(role, addon)) {
    return `<div class="access-override-cell">
      <span class="access-override-label">${esc(meta.title)}</span>
      <span class="hint access-locked">Site Manager only</span>
    </div>`;
  }
  const roleDefault = view.policy.roles[role][addon];
  const current = user.overrides[addon] ?? "";
  return `<div class="access-override-cell">
    <label class="access-override-label" for="ov-${esc(user.userName)}-${addon}">${esc(meta.title)}</label>
    <select class="access-select" id="ov-${esc(user.userName)}-${addon}" data-user-override="${esc(user.userName)}" data-addon="${addon}" onchange="syncAccessDirty()">
      <option value=""${current === "" ? " selected" : ""}>Inherit (${esc(accessLevelLabel(roleDefault))})</option>
      ${ACCESS_LEVELS.map((level) =>
        `<option value="${level}"${current === level ? " selected" : ""}>${esc(accessLevelLabel(level))}</option>`,
      ).join("")}
    </select>
  </div>`;
}

function userInspector(user: AccessUserRow, view: AccessAdminView): string {
  const enabledSet = new Set(view.enabled);
  const ownedSites = user.sites === "all" ? view.sites : user.sites;
  const ownedSet = new Set(ownedSites.map((domain) => domain.toLowerCase()));
  const visibleTabs = SITE_TAB_ADDONS
    .filter((addon) => enabledSet.has(addon) && user.effective[addon].level !== "off")
    .map((addon) => DELEGATED_ADDONS[addon].title);

  const grantRows = DELEGATABLE_ADDONS.map((addon) => {
    const meta = DELEGATED_ADDONS[addon];
    const eff = user.effective[addon];
    const enabled = enabledSet.has(addon);
    const caveat = !enabled && eff.level !== "off" ? " · Addon disabled (takes effect when enabled)" : "";
    return `<tr>
      <td><strong>${esc(meta.title)}</strong></td>
      <td>${levelBadge(eff.level)}</td>
      <td class="hint">${esc(sourceLabel(eff, user.role))}${esc(caveat)}</td>
    </tr>`;
  }).join("");

  const siteList = user.sites === "all"
    ? view.sites.length
      ? `All CloudPanel sites (${view.sites.length}): ${view.sites.slice(0, 8).map((domain) => `<span class="mono">${esc(domain)}</span>`).join(", ")}${view.sites.length > 8 ? ` and ${view.sites.length - 8} more` : ""}`
      : "All CloudPanel sites (no sites in CloudPanel yet)"
    : user.sites.length
      ? `${user.sites.length} assigned ${user.sites.length === 1 ? "site" : "sites"}: ${user.sites.map((domain) => `<span class="mono">${esc(domain)}</span>`).join(", ")}`
      : "No sites assigned in CloudPanel.";

  const previewAddonOptions = PREVIEWABLE_ADDONS.map((addon) => {
    const meta = DELEGATED_ADDONS[addon];
    const eff = user.effective[addon].level;
    const tag = !enabledSet.has(addon) ? "disabled" : eff === "off" ? "Off" : accessLevelLabel(eff);
    return `<option value="${addon}">${esc(meta.title)} (${esc(tag)})</option>`;
  }).join("");

  const previewSiteOptions = view.sites.map((domain) => {
    const owned = user.sites === "all" || ownedSet.has(domain.toLowerCase());
    return `<option value="${esc(domain)}">${esc(domain)}${owned ? "" : " (not assigned)"}</option>`;
  }).join("");

  const previewForm = view.sites.length
    ? `<form class="access-preview-form" action="/addons/access/preview" method="get" onsubmit="return openAccessPreview(event)">
        <input type="hidden" name="user" value="${esc(user.userName)}">
        <label class="access-preview-field">
          <span class="hint">Addon</span>
          <select name="addon" aria-label="Preview addon for ${esc(user.userName)}">${previewAddonOptions}</select>
        </label>
        <label class="access-preview-field">
          <span class="hint">Site</span>
          <select name="domain" aria-label="Preview site for ${esc(user.userName)}">${previewSiteOptions}</select>
        </label>
        <button class="btn" type="submit">Preview site view</button>
      </form>`
    : '<p class="hint">Create a site in CloudPanel to preview how site tabs render for this user.</p>';

  return `<details class="disclosure access-inspector" id="inspector-${esc(user.userName)}">
    <summary><span><span class="summary-title">Effective access and preview</span><span class="hint">${
      !user.active
        ? "Account inactive: all access blocked"
        : visibleTabs.length
          ? `Visible site tabs: ${esc(visibleTabs.join(", "))}`
          : "No delegated site tabs visible"
    }</span></span></summary>
    <div class="access-inspector-body">
      <div class="access-scope-summary"><strong>Sites in scope:</strong> ${siteList}</div>
      <div class="table-scroll">
        <table class="fleet-table access-effective-table">
          <thead><tr><th scope="col">Addon</th><th scope="col">Effective grant</th><th scope="col">Source</th></tr></thead>
          <tbody>${grantRows}</tbody>
        </table>
      </div>
      <div class="access-preview-box">
        <strong>Verify site tab as ${esc(user.userName)}</strong>
        <p class="hint">Opens a read-only preview of what this account sees (or why access is denied) without signing out.</p>
        ${previewForm}
      </div>
    </div>
  </details>`;
}

function userCard(user: AccessUserRow, view: AccessAdminView): string {
  const siteSummary = user.sites === "all"
    ? `All sites (${view.sites.length})`
    : user.sites.length === 0
      ? "No assigned sites"
      : `${user.sites.length} assigned ${user.sites.length === 1 ? "site" : "sites"}`;
  const hasOverride = Object.keys(user.overrides).length > 0;
  return `<article class="card access-user-card" data-access-user="${esc(user.userName)}" data-find="${esc(`${user.userName} ${roleLabel(user.role)} ${user.sites === "all" ? "all" : user.sites.join(" ")}`).toLowerCase()}">
    <div class="access-user-head">
      <div class="access-user-id">
        <strong class="mono">${esc(user.userName)}</strong>
        <span class="badge">${esc(roleLabel(user.role))}</span>
        ${user.active ? "" : '<span class="badge tone-warn">Inactive</span>'}
        ${hasOverride ? '<span class="badge tone-info">Custom</span>' : ""}
      </div>
      <span class="hint">${esc(siteSummary)}</span>
    </div>
    <div class="access-override-grid">
      ${DELEGATABLE_ADDONS.map((addon) => userOverrideSelect(user, addon, view)).join("")}
    </div>
    ${userInspector(user, view)}
  </article>`;
}

function usersPanel(view: AccessAdminView): string {
  if (view.users.length === 0) {
    return `<div class="card empty access-empty">
      <h2>No non-administrator users in CloudPanel</h2>
      <p class="hint">Create a Site Manager or User account in CloudPanel to assign per-user overrides or inspect effective access. Role defaults saved on the Role defaults tab will apply automatically.</p>
      <a class="btn" href="/admin/users">Open CloudPanel Users</a>
    </div>`;
  }
  const search = view.users.length >= 6
    ? `<div class="access-user-search"><input type="search" id="access-user-find" data-keep placeholder="Filter users or sites" aria-label="Filter users" oninput="filterAccessUsers()"></div>`
    : "";
  return `${search}
    <div class="access-users-list">${view.users.map((user) => userCard(user, view)).join("")}</div>
    ${search ? '<div class="card empty" id="access-user-none" hidden>No matching users.</div>' : ""}
    <div class="card access-save-bar access-users-save">
      <span class="hint" data-access-dirty-note>Per-user overrides can raise or lower a user's role default, including setting Off.</span>
      <button class="btn btn-primary" type="button" data-access-save disabled onclick="saveAccessPolicy()">Save changes</button>
    </div>`;
}

export function accessContent(view: AccessAdminView): string {
  const rawError = view.error ?? "Delegated access has failed closed to Off for every non-administrator.";
  const errorSentence = rawError.endsWith(".") ? rawError : `${rawError}.`;
  const damagedAlert = view.damaged
    ? `<div class="alert" role="alert"><strong>Access policy file failed validation.</strong> ${esc(errorSentence)} Save new settings below to replace the file.</div>`
    : "";

  const tabs: SectionTab[] = [
    { id: "roles", label: "Role defaults", content: roleDefaultsPanel(view) },
    { id: "users", label: "Users", count: view.users.length, content: usersPanel(view) },
  ];

  return `<div class="page-heading">
      <div>
        <h1>Delegated access</h1>
        <p>Choose which site tools CloudPanel Site Managers and Users can open on their own sites.</p>
      </div>
      <a class="btn" href="/addons/">Back to Addons</a>
    </div>
    ${damagedAlert}
    ${sectionShellHtml("access", "Access sections", tabs, "roles")}`;
}

export interface AccessPreviewMeta {
  userName: string;
  role: string;
  active: boolean;
  addon: DelegatableAddon;
  domain: string;
  effective: EffectiveAccess;
  addonEnabled: boolean;
}

export function accessPreviewBanner(meta: AccessPreviewMeta, allowed: boolean): string {
  const statusBadge = allowed
    ? levelBadge(meta.effective.level)
    : '<span class="badge tone-bad">Access denied</span>';
  return `<div class="card access-preview-banner" role="region" aria-label="Read-only preview">
    <div class="access-preview-banner-main">
      <div>
        <div class="access-preview-title">
          <strong>Previewing ${esc(DELEGATED_ADDONS[meta.addon].title)} on <span class="mono">${esc(meta.domain)}</span></strong>
          ${statusBadge}
        </div>
        <p class="hint">As <span class="mono">${esc(meta.userName)}</span> (${esc(roleLabel(meta.role))}${meta.active ? "" : ", inactive"} · ${esc(sourceLabel(meta.effective, meta.role))}). Read-only preview: no changes can be made here.</p>
      </div>
      <a class="btn" href="/addons/access#users">Back to Access</a>
    </div>
  </div>`;
}

export function accessPreviewDenied(meta: AccessPreviewMeta, reasons: string[]): string {
  const items = reasons.map((reason) => `<li>${esc(reason)}</li>`).join("");
  return `${accessPreviewBanner(meta, false)}
  <div class="card access-preview-denied">
    <h2>This account cannot open ${esc(DELEGATED_ADDONS[meta.addon].title)} on ${esc(meta.domain)}</h2>
    <p class="hint">CloudPanel hides the tab and the root gateway refuses requests for this combination:</p>
    <ul class="access-denied-reasons">${items}</ul>
  </div>`;
}
