/**
 * Shared Connect Cloudflare modal, connection row, and token-permission view
 * helpers used by DNS, Redirects, and Firewall pages.
 */
import { esc } from "../app-http";
import { dialogHeaderHtml, plural } from "../app-ui";
import type { AccessView } from "./access";
import type { CloudflareConnectionView } from "./store";
import { TOKEN_TEMPLATE } from "./tokens";

export interface CloudflareDialogOptions {
  /** Prefix for DOM element IDs (e.g. "dns", "redir-cf" or "fw-cf"). */
  prefix: string;
  /** Form onsubmit handler expression. */
  onSubmit: string;
  /** Copy button onclick expression (passed elementId, label). */
  copyFn: string;
  /** Clipboard SVG markup. */
  clipboardIcon: string;
}

const heldBadge = (row: AccessView["rows"][number]): string => {
  if (row.held === "yes") return '<span class="tone-ok">Yes</span>';
  if (row.held === "no") return `<span class="${row.optional ? "hint" : "tone-bad"}">${esc(row.detail ?? "Missing")}</span>`;
  if (row.held === "some") return `<span class="${row.optional ? "hint" : "tone-warn"}">${esc(row.detail ?? "Some zones")}</span>`;
  return '<span class="hint">Unknown</span>';
};

/** Cloudflare's own error text may end in its own punctuation. */
export const endedSentence = (text: string): string => /[.!?…]$/.test(text) ? text : `${text}.`;

export function cloudflareAccessProblems(access: AccessView): string {
  if (access.note) return esc(endedSentence(access.note.trim()));
  const missing = access.rows.filter((row) => !row.optional && (row.held === "no" || row.held === "some")).map((row) => row.label);
  if (!missing.length) return "";
  return `Lacks ${esc(missing.join(", "))}`;
}

/**
 * The connection's status line, which opens the table of what its token holds;
 * optional permissions follow under their own heading. Of a token that cannot
 * read itself only what Cloudflare refused is known, so nothing opens without that.
 * The row's own Edit token button leads to Cloudflare.
 */
export function accessDisclosureHtml(id: string, access: AccessView, status: string, problems: string, rowHtml: (row: AccessView["rows"][number]) => string): string {
  const known = access.reach === null ? access.rows.filter((row) => row.held !== "unknown") : access.rows;
  if (!known.length) return `<span class="hint">${status}</span>${problems ? `<span class="dns-access-problems">${problems}</span>` : ""}`;
  const required = known.filter((row) => !row.optional);
  const optional = known.filter((row) => row.optional);
  const heads = (section: string, name: string, use: string, held: string) =>
    `<div class="dns-access-row dns-access-cols${section}" role="row"><span role="columnheader">${name}</span><span role="columnheader">${use}</span>${held}</div>`;
  const token = '<span role="columnheader">This token</span>';
  const rows = (required.length ? heads("", "Permission", "Used for", token) + required.map(rowHtml).join("") : "")
    + (optional.length ? heads(required.length ? " dns-access-section" : "", "Optional", "Enables", required.length ? "<span></span>" : token) + optional.map(rowHtml).join("") : "");
  return `<details class="dns-access-details" id="${esc(id)}"><summary><span class="hint">${status} · <span class="dns-access-toggle">Permissions</span></span>${problems ? `<span class="dns-access-problems">${problems}</span>` : ""}</summary>
    <div class="dns-access"><div class="dns-access-grid" role="table" aria-label="Token permissions">
      ${rows}</div></div></details>`;
}

export function cloudflareAccessDetailsHtml(id: string, access: AccessView, status: string, prefix = "cf"): string {
  return accessDisclosureHtml(`${prefix}-access-${id}`, access, status, cloudflareAccessProblems(access), (row) =>
    `<div class="dns-access-row" role="row"><span class="dns-access-perm" role="cell">${esc(row.label)}</span><span class="dns-access-use hint" role="cell">${esc(row.usedFor)}</span><span class="dns-access-held" role="cell">${heldBadge(row)}</span></div>`);
}

/** Leads to the token in Cloudflare, and reads it again on coming back, so what was added there counts at once. */
export function tokenEditLinkHtml(url: string, check: string, label = "Edit token", className = "btn"): string {
  return `<a class="${className}" href="${esc(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" onclick="cfAfterTokenEdit(function () { ${esc(check)}; })">${esc(label)} ↗</a>`;
}

export function cloudflareConnectionRowHtml(
  connection: Pick<CloudflareConnectionView, "id" | "label" | "active" | "status" | "accounts" | "zones" | "error" | "access">,
  options: {
    prefix: string;
    onEdit: string;
    onRemove: string;
    /** Expression that checks the connections again, run on coming back from Cloudflare. */
    check: string;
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
  // Without a link to it, such as for a token that no longer works, replacing it is what is left to do.
  const editToken = connection.access ? tokenEditLinkHtml(connection.access.editUrl, options.check) : "";
  return `<div class="dns-setting-row dns-connection-row" data-connection="${id}">
    <div class="dns-setting-main">
      ${options.titleHtml ?? `<strong>${esc(connection.label)}</strong>`}${accounts ? `<span class="hint">${esc(accounts)}</span>` : ""}
      ${accessHtml}
    </div>
    <div class="actions">
      ${editToken}
      <button class="${editToken ? "text-btn" : "btn"}" type="button" onclick="${options.onEdit}('${id}')">Rename or replace</button>
      <button class="text-btn is-danger" type="button" onclick="${options.onRemove}('${id}')">Remove</button>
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

/** Creating a Cloudflare token and pasting it, shared by standalone and multi-provider dialogs. `cfFillConnectionDialog` fills it. */
export function cloudflareConnectStepsHtml(options: Omit<CloudflareDialogOptions, "onSubmit"> & { ipsHidden?: boolean }): string {
  const p = esc(options.prefix);
  const external = 'target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"';
  return `<div class="dialog-link" id="${p}-token-step">
      <a class="btn cf-token-edit" id="${p}-token-edit" ${external} hidden autofocus>Edit this token in Cloudflare ↗</a>
      <p class="cf-line hint">One token is enough for every addon. Keep All zones, so it covers the ones you add later.</p>
      <details class="cf-perms"><summary>Permissions to check</summary><p>${esc(TOKEN_TEMPLATE.permissions.join(", "))}</p></details>
      <div id="${p}-token-ips-hint"${options.ipsHidden === false ? "" : " hidden"}><p class="cf-line hint">In Client IP Address Filtering, allow only this server:</p>
        <div class="dns-copy cf-ips"><code id="${p}-token-ips"></code><button class="dns-clip" type="button" title="Copy" aria-label="Copy the addresses" onclick="${options.copyFn}('${p}-token-ips', 'Addresses')">${options.clipboardIcon}</button></div></div>
      <a class="btn" id="${p}-token-link" href="${esc(TOKEN_TEMPLATE.url)}" ${external} autofocus>Create token in Cloudflare ↗</a>
    </div>
    <div class="dialog-field cf-field">
      <div class="form-field cf-name"><label for="${p}-connection-label">Name (optional)</label>
        <input id="${p}-connection-label" name="label" maxlength="40" autocomplete="off" placeholder="The account names"></div>
      <div class="form-field"><label for="${p}-connection-token">API token</label>
        <input id="${p}-connection-token" name="token" type="password" autocomplete="new-password" spellcheck="false"></div>
      <button class="btn btn-primary" type="submit" data-connect>Connect</button>
    </div>`;
}

/** Shared Connect Cloudflare `<dialog>`: one token with every permission the addons can use. */
export function cloudflareConnectDialogHtml(options: CloudflareDialogOptions): string {
  const p = esc(options.prefix);
  return `<dialog id="${p}-connection-dialog" aria-labelledby="${p}-connection-heading"><form id="${p}-connection-form" onsubmit="${options.onSubmit}">
    ${dialogHeaderHtml(`${p}-connection-heading`, "Connect Cloudflare")}
    <input type="hidden" name="id">
    ${cloudflareConnectStepsHtml(options)}
  </form></dialog>`;
}

/** Shared client helpers embedded by pages that render `cloudflareConnectDialogHtml`. */
export const CLOUDFLARE_CONNECT_JS = `
// Cloudflare opens in another tab: check again once this one is back in view. Only the last link pressed counts.
var cfTokenEdited = null;
function cfAfterTokenEdit(check) {
  if (!cfTokenEdited) document.addEventListener('visibilitychange', function back() {
    if (document.visibilityState !== 'visible') return;
    document.removeEventListener('visibilitychange', back);
    var run = cfTokenEdited;
    cfTokenEdited = null;
    run();
  });
  cfTokenEdited = check;
}
// connection, when editing one, is the page's own entry; check reads the connections again.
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
  var edit = CLP_ROOT.getElementById(prefix + '-token-edit');
  if (edit) {
    var url = connection && connection.access ? connection.access.editUrl : '';
    edit.hidden = !url;
    if (url) edit.href = url;
    edit.onclick = function () { dialog.close(); cfAfterTokenEdit(opts.check); };
  }
  var ips = opts.serverIps || [];
  var ipNode = CLP_ROOT.getElementById(prefix + '-token-ips');
  var ipWrap = CLP_ROOT.getElementById(prefix + '-token-ips-hint');
  if (ipNode) ipNode.textContent = ips.join(' ');
  if (ipWrap) ipWrap.hidden = !ips.length;
  CLP_ROOT.getElementById(prefix + '-connection-heading').textContent = connection ? 'Edit ' + connection.label : 'Connect Cloudflare';
  form.querySelectorAll('[data-connect]').forEach(function (button) { button.textContent = connection ? 'Save' : 'Connect'; });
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
      (change.warning ? '<span class="hint tone-warn">' + escHtml(change.warning) + '</span>' : '') +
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
