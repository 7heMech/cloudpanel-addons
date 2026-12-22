/**
 * Shared Connect Cloudflare modal, connection row, and token-permission view
 * helpers used by DNS, Redirects, and Firewall pages.
 */
import { esc } from "../app-http";
import { plural } from "../app-ui";
import type { AccessView } from "./access";
import type { CloudflareConnectionView } from "./store";
import type { TokenTemplateKey, TokenTemplates } from "./tokens";

export interface CloudflareDialogOptions {
  /** Prefix for DOM element IDs (e.g. "dns", "redir-cf" or "fw-cf"). */
  prefix: string;
  /** Form onsubmit handler expression. */
  onSubmit: string;
  /** Copy button onclick expression (passed elementId, label). */
  copyFn: string;
  /** Initial state of the DNS scope checkbox. */
  defaultDns: boolean;
  /** Initial state of the Redirects scope checkbox. */
  defaultRedirects?: boolean;
  /** Initial state of the Cloudflare edge defaults scope checkbox. */
  defaultEdge: boolean;
  /** Initial state of the Panel gate scope checkbox. */
  defaultPanelGate: boolean;
  /** Initial state of the panel tunnel scope checkbox. */
  defaultPanelTunnel?: boolean;
  /** Prefilled templates keyed by active scope combinations; omitted when filled client-side. */
  templates?: TokenTemplates;
  /** Clipboard SVG markup. */
  clipboardIcon: string;
}

const heldBadge = (row: AccessView["rows"][number]): string => {
  if (row.held === "yes") return '<span class="tone-ok">Yes</span>';
  if (row.held === "no") return `<span class="${row.optional ? "hint" : "tone-bad"}">${esc(row.detail ?? "Missing")}</span>`;
  if (row.held === "some") return `<span class="${row.optional ? "hint" : "tone-warn"}">${esc(row.detail ?? "Some zones")}</span>`;
  return '<span class="hint">Unknown</span>';
};

export function cloudflareAccessProblems(access: AccessView): string {
  if (access.note) return esc(access.note);
  const missing = access.rows.filter((row) => !row.optional && (row.held === "no" || row.held === "some")).map((row) => row.label);
  if (!missing.length) return "";
  return `Lacks ${esc(missing.join(", "))}`;
}

/** Expandable table of what a shared Cloudflare token holds. */
export function cloudflareAccessDetailsHtml(id: string, access: AccessView, status: string, prefix = "cf"): string {
  const rowHtml = (row: AccessView["rows"][number]) =>
    `<div class="dns-access-row" role="row"><span class="dns-access-perm" role="cell">${esc(row.label)}</span><span class="dns-access-use hint" role="cell">${esc(row.usedFor)}</span><span class="dns-access-held" role="cell">${heldBadge(row)}</span></div>`;
  const optional = access.rows.filter((row) => row.optional);
  const rows = access.rows.filter((row) => !row.optional).map(rowHtml).join("") + (optional.length
    ? `<div class="dns-access-row dns-access-cols dns-access-section" role="row"><span role="columnheader">Optional</span><span role="columnheader">Enables</span><span></span></div>${optional.map(rowHtml).join("")}`
    : "");
  const problems = cloudflareAccessProblems(access);
  return `<details class="dns-access-details" id="${esc(prefix)}-access-${esc(id)}"><summary><span class="hint">${status} · <span class="dns-access-toggle">Permissions</span></span>${problems ? `<span class="dns-access-problems">${problems}</span>` : ""}</summary>
    <div class="dns-access"><div class="dns-access-grid" role="table" aria-label="Token permissions">
      <div class="dns-access-row dns-access-cols" role="row"><span role="columnheader">Permission</span><span role="columnheader">Used for</span><span role="columnheader">This token</span></div>${rows}</div>
      <p class="dns-access-foot hint"><a href="${esc(access.editUrl)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Edit in Cloudflare ↗</a></p></div></details>`;
}

export function cloudflareConnectionRowHtml(
  connection: Pick<CloudflareConnectionView, "id" | "label" | "active" | "status" | "accounts" | "zones" | "error" | "access">,
  options: {
    prefix: string;
    onEdit: string;
    onRemove: string;
    titleHtml?: string;
    renderAccess?: (id: string, access: AccessView, line: string) => string;
  },
): string {
  const accounts = connection.accounts.map((account) => account.name || account.id).join(", ");
  const status = connection.active
    ? '<span class="tone-ok">Active</span>'
    : `<span class="tone-bad">${esc(connection.status === "unchecked" ? "Not checked" : "Not working")}</span>`;
  const reach = connection.access?.reach
    ? `${connection.access.reach} · ${plural(connection.zones, "zone")} now`
    : plural(connection.zones, "zone");
  const line = `${esc(reach)} · ${status}${connection.error ? ` · ${esc(connection.error)}` : ""}`;
  const accessHtml = connection.access
    ? (options.renderAccess ? options.renderAccess(connection.id, connection.access, line) : cloudflareAccessDetailsHtml(connection.id, connection.access, line, options.prefix))
    : `<span class="hint">${line}</span>`;
  const id = esc(connection.id);
  return `<div class="dns-setting-row dns-connection-row" data-connection="${id}">
    <div class="dns-setting-main">
      ${options.titleHtml ?? `<strong>${esc(connection.label)}</strong>`}${accounts ? `<span class="hint">${esc(accounts)}</span>` : ""}
      ${accessHtml}
    </div>
    <div class="actions">
      <button class="btn" type="button" onclick="${options.onEdit}('${id}')">Edit</button>
      <button class="btn btn-danger" type="button" onclick="${options.onRemove}('${id}')">Remove</button>
    </div>
  </div>`;
}

export function cloudflareConnectionAttention(
  connections: readonly { active: boolean; access?: AccessView | null }[],
): "bad" | "warn" | undefined {
  let warn = false;
  for (const connection of connections) {
    if (!connection.active) return "bad";
    if (connection.access?.rows.some((row) => !row.optional && (row.held === "no" || row.held === "some"))) return "bad";
    if (connection.access && connection.access.reach === null) warn = true;
  }
  return warn ? "warn" : undefined;
}

export function scopeKeyFor(scopes: { dns: boolean; redirects?: boolean; edge: boolean; panelGate: boolean; panelTunnel?: boolean }): TokenTemplateKey {
  const parts: string[] = [];
  if (scopes.dns) parts.push("dns");
  if (scopes.redirects) parts.push("redirects");
  if (scopes.edge) parts.push("edge");
  if (scopes.panelGate) parts.push("panelGate");
  if (scopes.panelTunnel) parts.push("panelTunnel");
  return (parts.join("+") || "dns") as TokenTemplateKey;
}

/** The two-step Cloudflare token creation & paste `<ol>` shared by standalone and multi-provider dialogs. */
export function cloudflareConnectStepsHtml(options: Omit<CloudflareDialogOptions, "onSubmit"> & { ipsHidden?: boolean }): string {
  const p = esc(options.prefix);
  const initialKey = scopeKeyFor({
    dns: options.defaultDns,
    redirects: options.defaultRedirects === true,
    edge: options.defaultEdge,
    panelGate: options.defaultPanelGate,
    panelTunnel: options.defaultPanelTunnel === true,
  });
  const initial = options.templates ? (options.templates[initialKey] ?? options.templates.dns) : null;
  return `<ol class="dns-steps">
      <li id="${p}-token-step"><strong>Create a token in Cloudflare</strong>
        <div class="cf-scope-picks" role="group" aria-label="Token scopes">
          <label class="cf-scope-pick"><input type="checkbox" id="${p}-scope-dns" data-cf-scope="dns" ${options.defaultDns ? "checked" : ""} onchange="cfSyncScope('${p}', this)"><span>DNS records and zones</span></label>
          <label class="cf-scope-pick"><input type="checkbox" id="${p}-scope-redirects" data-cf-scope="redirects" ${options.defaultRedirects ? "checked" : ""} onchange="cfSyncScope('${p}', this)"><span>Redirect domains (Single Redirect rules)</span></label>
          <label class="cf-scope-pick"><input type="checkbox" id="${p}-scope-edge" data-cf-scope="edge" ${options.defaultEdge ? "checked" : ""} onchange="cfSyncScope('${p}', this)"><span>Cloudflare edge defaults (SSL/TLS, HTTPS, rules)</span></label>
          <label class="cf-scope-pick"><input type="checkbox" id="${p}-scope-gate" data-cf-scope="panelGate" ${options.defaultPanelGate ? "checked" : ""} onchange="cfSyncScope('${p}', this)"><span>Panel access (Cloudflare Access and origin pulls)</span></label>
          <label class="cf-scope-pick"><input type="checkbox" id="${p}-scope-tunnel" data-cf-scope="panelTunnel" ${options.defaultPanelTunnel ? "checked" : ""} onchange="cfSyncScope('${p}', this)"><span>Cloudflare Tunnel to the panel</span></label>
        </div>
        <p class="hint">Check these permissions: <span id="${p}-token-permissions">${initial ? esc(initial.permissions.join(", ")) : ""}</span>. Choose the accounts and zones there; All zones also covers zones you add later.</p>
        <div id="${p}-token-ips-hint"${options.ipsHidden === false ? "" : " hidden"}><p class="hint">Under Client IP Address Filtering, allow only this server:</p>
          <div class="dns-copy"><code id="${p}-token-ips"></code><button class="dns-clip" type="button" title="Copy" aria-label="Copy the addresses" onclick="${options.copyFn}('${p}-token-ips', 'Addresses')">${options.clipboardIcon}</button></div></div>
        <a class="btn" id="${p}-token-link"${initial ? ` href="${esc(initial.url)}"` : ""} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Create token in Cloudflare ↗</a></li>
      <li><strong>Paste it here</strong>
        <div class="form-grid dns-token-grid">
          <div class="form-field"><label for="${p}-connection-token">API token</label>
            <input id="${p}-connection-token" name="token" type="password" autocomplete="new-password" spellcheck="false"></div>
          <div class="form-field"><label for="${p}-connection-label">Name</label>
            <input id="${p}-connection-label" name="label" maxlength="40" autocomplete="off" placeholder="The account names">
            <div class="hint">Optional.</div></div>
        </div></li>
    </ol>`;
}

/**
 * Shared Connect Cloudflare `<dialog>` with scope checkboxes so an operator
 * can mint one token covering DNS, Redirects, Firewall's Cloudflare edge
 * defaults, Panel gate, or any combination.
 */
export function cloudflareConnectDialogHtml(options: CloudflareDialogOptions): string {
  const p = esc(options.prefix);
  const templatesAttr = options.templates ? ` data-cf-templates="${esc(JSON.stringify(options.templates))}"` : "";
  return `<dialog id="${p}-connection-dialog" aria-labelledby="${p}-connection-heading"${templatesAttr}><form id="${p}-connection-form" onsubmit="${options.onSubmit}">
    <div class="dialog-header"><h2 id="${p}-connection-heading">Connect Cloudflare</h2></div>
    <input type="hidden" name="id">
    ${cloudflareConnectStepsHtml(options)}
    <div class="alert" role="alert" data-error hidden></div>
    <div class="actions dialog-actions"><button class="btn" type="button" onclick="this.closest('dialog').close()">Cancel</button><button class="btn btn-primary" type="submit">Connect</button></div>
  </form></dialog>`;
}

/** Shared client helpers embedded by pages that render `cloudflareConnectDialogHtml`. */
export const CLOUDFLARE_SCOPE_JS = `
function cfSyncScope(prefix, changed) {
  var dialog = CLP_ROOT.getElementById(prefix + '-connection-dialog');
  if (!dialog) return;
  var boxes = [['dns', 'dns'], ['redirects', 'redirects'], ['edge', 'edge'], ['gate', 'panelGate'], ['tunnel', 'panelTunnel']];
  var parts = [];
  boxes.forEach(function (pair) {
    var box = CLP_ROOT.getElementById(prefix + '-scope-' + pair[0]);
    if (box && box.checked) parts.push(pair[1]);
  });
  if (!parts.length && changed) {
    changed.checked = true;
    if (changed.dataset && changed.dataset.cfScope) parts.push(changed.dataset.cfScope);
  }
  var templates;
  try { templates = JSON.parse(dialog.dataset.cfTemplates || '{}'); } catch (e) { return; }
  var chosen = templates[parts.join('+')] || templates.dns || templates.edge || templates.panelGate;
  if (!chosen) return;
  var perms = CLP_ROOT.getElementById(prefix + '-token-permissions');
  var link = CLP_ROOT.getElementById(prefix + '-token-link');
  if (perms) perms.textContent = (chosen.permissions || []).join(', ');
  if (link) link.href = chosen.url || '';
}
function cfFillConnectionDialog(prefix, opts) {
  var dialog = CLP_ROOT.getElementById(prefix + '-connection-dialog');
  var form = CLP_ROOT.getElementById(prefix + '-connection-form');
  if (!dialog || !form) return null;
  var connection = opts.connection || null;
  form.reset();
  form.elements.namedItem('id').value = opts.id || '';
  form.elements.namedItem('label').value = connection && opts.fillLabel !== false ? connection.label : '';
  var token = form.elements.namedItem('token');
  token.required = !connection;
  token.placeholder = connection ? 'Leave empty to keep the saved token' : 'Paste the token';
  if (opts.templates) dialog.dataset.cfTemplates = JSON.stringify(opts.templates);
  if (opts.scopes) {
    [['dns', opts.scopes.dns], ['redirects', opts.scopes.redirects], ['edge', opts.scopes.edge], ['gate', opts.scopes.panelGate], ['tunnel', opts.scopes.panelTunnel]].forEach(function (pair) {
      var box = CLP_ROOT.getElementById(prefix + '-scope-' + pair[0]);
      if (box && pair[1] !== undefined) box.checked = Boolean(pair[1]);
    });
  }
  cfSyncScope(prefix);
  var ips = opts.serverIps || [];
  var ipNode = CLP_ROOT.getElementById(prefix + '-token-ips');
  var ipWrap = CLP_ROOT.getElementById(prefix + '-token-ips-hint');
  if (ipNode) ipNode.textContent = ips.join(' ');
  if (ipWrap) ipWrap.hidden = !ips.length;
  CLP_ROOT.getElementById(prefix + '-connection-heading').textContent = connection ? 'Edit ' + connection.label : 'Connect Cloudflare';
  form.querySelector('[type="submit"]').textContent = connection ? 'Save' : 'Connect';
  var err = dialog.querySelector('[data-error]');
  if (err) { err.hidden = true; err.textContent = ''; }
  return { dialog: dialog, form: form, token: token };
}
`;

/** Plan, nameserver, and zone-choice DOM helpers shared only by DNS and Redirects pages. */
export const CLOUDFLARE_PLAN_JS = `
const CLP_PLAN_LABELS = { create: 'Create', update: 'Update', delete: 'Delete', note: 'Note' };

function planChangesHtml(changes, prefix) {
  if (!changes.length) return '<p class="hint">Nothing to change.</p>';
  const p = escHtml(prefix);
  return '<ul class="' + p + '-changes">' + changes.map(function (change) {
    const action = escHtml(change.action);
    return '<li><span class="badge ' + p + '-' + action + '">' + (CLP_PLAN_LABELS[change.action] || action) + '</span><div>' +
      '<strong>' + escHtml(change.subject) + '</strong><span class="' + p + '-change-detail">' + escHtml(change.detail) + '</span>' +
      (change.before ? '<span class="hint">Now: ' + escHtml(change.before) + '</span>' : '') +
      (change.waits ? '<span class="hint tone-warn">Waits for your review</span>' : '') + '</div></li>';
  }).join('') + '</ul>';
}

function planProblemsHtml(problems) {
  return problems.length ? '<div class="alert">' + problems.map(escHtml).join('<br>') + '</div>' : '';
}

// One copy button per nameserver: a registrar usually has a field per nameserver.
function nameserverNoticeHtml(zone, clipboardSvg) {
  if (!zone || zone.status === 'active' || !zone.nameServers || !zone.nameServers.length) return '';
  return '<div class="notice dns-nameservers"><span>Set ' + escHtml(zone.name) + '\\'s nameservers at its registrar:</span>' +
    zone.nameServers.map(function (server) {
      return '<span class="dns-copy"><code>' + escHtml(server) + '</code><button class="dns-clip" type="button" title="Copy" aria-label="Copy ' + escHtml(server) +
        '" onclick="copyLiteral(this.previousElementSibling.textContent)">' + clipboardSvg + '</button></span>';
    }).join('') + '</div>';
}

function zoneChoiceHtml(choices, selectId, onChoose, prefix) {
  if (!choices || !choices.length) return '';
  const p = escHtml(prefix);
  return '<div class="' + p + '-choice"><label for="' + escHtml(selectId) + '">Manage ' + escHtml(choices[0].zone) + ' through</label><div class="' + p + '-inline">' +
    '<select id="' + escHtml(selectId) + '">' + choices.map(function (choice) {
      return '<option value="' + escHtml(choice.connectionId + '/' + choice.zoneId) + '">' + escHtml(choice.label) + '</option>';
    }).join('') + '</select><button class="btn" type="button" onclick="' + onChoose + '">Use this</button></div></div>';
}
`;
