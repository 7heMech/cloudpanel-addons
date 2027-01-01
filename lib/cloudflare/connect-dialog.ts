/**
 * Shared Connect Cloudflare modal, connection row, and token-permission view
 * helpers used by DNS, Redirects, and Firewall pages.
 */
import { esc } from "../app-http";
import { dialogHeaderHtml, plural } from "../app-ui";
import PLAN_REVIEW_JS from "../assets/plan-review.client.js" with { type: "text" };
import type { AccessView } from "./access";
import { TOKEN_LACKS } from "./api";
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

const NOTE_MAX = 200;

/** Cloudflare's own error text can be long. */
const sentence = (text: string): string => endedSentence(text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX - 1).trimEnd()}…` : text);

/** What is missing of what the page's addon requires, by name; nothing when the token holds all of it. */
export function accessProblemsHtml(access: AccessView): string {
  const required = access.rows.filter((row) => !row.optional);
  const missing = required.filter((row) => row.held === "no").map((row) => row.label);
  const partial = required.filter((row) => row.held === "some").map((row) => row.detail ? `${row.label} (${row.detail.replace(/^Not on/, "not on")})` : row.label);
  // Without its own read, what Cloudflare refused it is all that is known.
  const lines = access.reach === null
    ? [missing.length && `Refused by Cloudflare: ${missing.join(", ")}`]
    : [missing.length && `Missing: ${missing.join(", ")}`, partial.length && `Missing on some zones: ${partial.join(", ")}`];
  const note = access.reach === null ? [`<span class="tone-warn">${esc(sentence((access.note ?? "").trim()))}</span>`] : [];
  return [...note, ...lines.filter(Boolean).map((line) => `<span class="tone-bad">${esc(line as string)}</span>`)].join("<br>");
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
  return accessDisclosureHtml(`${prefix}-access-${id}`, access, status, accessProblemsHtml(access), (row) =>
    `<div class="dns-access-row" role="row"><span class="dns-access-perm" role="cell">${esc(row.label)}</span><span class="dns-access-use hint" role="cell">${esc(row.usedFor)}</span><span class="dns-access-held" role="cell">${heldBadge(row)}</span></div>`);
}

/**
 * The checks a page runs once a token was edited, by the name its link carries.
 * A link holds only that name, in an attribute, so no caller's text becomes code.
 */
const TOKEN_CHECKS = {
  dns: "dnsTokenCheck()",
  redirects: "redirTokenCheck()",
  firewall: "fwTokenCheck()",
} as const;
export type TokenCheck = keyof typeof TOKEN_CHECKS;

/** Leads to the token in Cloudflare, and reads it again on coming back, so what was added there counts at once. */
export function tokenEditLinkHtml(url: string, check: TokenCheck, className = "btn"): string {
  return `<a class="${className}" href="${esc(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" data-cf-check="${esc(check)}" onclick="cfAfterTokenEdit(CF_TOKEN_CHECKS[this.dataset.cfCheck])">Edit token ↗</a>`;
}

export function cloudflareConnectionRowHtml(
  connection: Pick<CloudflareConnectionView, "id" | "label" | "active" | "status" | "accounts" | "zones" | "error" | "access">,
  options: {
    prefix: string;
    onEdit: string;
    onRemove: string;
    /** The page's own check, run on coming back from Cloudflare. */
    check: TokenCheck;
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
  const replace = (className: string, label: string) => `<button class="${className}" type="button" onclick="${options.onEdit}('${id}')">${label}</button>`;
  return `<div class="dns-setting-row dns-connection-row" data-connection="${id}">
    <div class="dns-setting-main">
      ${options.titleHtml ?? `<strong>${esc(connection.label)}</strong>`}${accounts ? `<span class="hint">${esc(accounts)}</span>` : ""}
      ${accessHtml}
    </div>
    <div class="actions">
      ${editToken || replace("btn", "Replace token")}
      <span class="cf-row-more">${editToken ? replace("text-btn", "Rename or replace") : ""}
        <button class="text-btn is-danger" type="button" onclick="${options.onRemove}('${id}')">Remove</button></span>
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
  return `<details class="cf-new-token" id="${p}-token-step" open><summary>Create a new token</summary>
      <ol class="dialog-steps">
        <li>Keep the permissions and <strong>All zones</strong> as filled in</li>
        <li id="${p}-token-ips-hint"${options.ipsHidden === false ? "" : " hidden"}>In Client IP Address Filtering, allow
          <span class="cf-ips"><strong id="${p}-token-ips"></strong><button class="dns-clip" type="button" title="Copy" aria-label="Copy the addresses" onclick="${options.copyFn}('${p}-token-ips', 'Addresses')">${options.clipboardIcon}</button></span></li>
        <li>Continue to summary → Create Token</li>
      </ol>
      <div class="dialog-link"><a class="btn btn-primary" id="${p}-token-link" href="${esc(TOKEN_TEMPLATE.url)}" ${external} autofocus>Create token in Cloudflare ↗</a></div>
    </details>
    <div class="dialog-field cf-field">
      <div class="form-field cf-name"><label for="${p}-connection-label">Name (optional)</label>
        <input id="${p}-connection-label" name="label" maxlength="40" autocomplete="off" placeholder="The account names" autofocus></div>
      <div class="form-field"><label for="${p}-connection-token">API token</label>
        <input id="${p}-connection-token" name="token" type="password" autocomplete="new-password" spellcheck="false"></div>
      <button class="btn" type="submit" data-connect>Connect</button>
    </div>
    <details class="cf-perms"><summary>What the permissions are for</summary>
      <dl>${TOKEN_TEMPLATE.purposes.map(({ why, permissions }) => `<dt>${esc(why)}</dt><dd>${esc(permissions.join(", "))}</dd>`).join("")}</dl></details>`;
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

/** What `tokenEditLinkHtml` calls, for a page that has no connect dialog. */
export const CLOUDFLARE_TOKEN_EDIT_JS = `
var CF_TOKEN_CHECKS = { ${Object.entries(TOKEN_CHECKS).map(([name, code]) => `${name}: function () { return ${code}; }`).join(", ")} };

// Cloudflare opens in another tab. Each time this one is back in view every token is read anew, which also
// drops what Cloudflare refused it before; the page's own check follows until one was shown for that read.
// A check has the root it draws, read, which asks the server, and paint, which draws the reply. It never
// draws over what the person is in the middle of: it is then left for the next return. Only the last link
// pressed counts, for half an hour, as a token that cannot read itself has the page checked at each return.
var cfTokenEdit = null, cfTokenRunning = false;
function cfAfterTokenEdit(check) {
  cfTokenEdit = { check: check, until: Date.now() + 1800000, shown: '' };
  document.addEventListener('visibilitychange', cfTokenBack);
}
// An open window, a change on its way, a picked row, or a form's field that is not as it was saved.
function cfInUse() {
  if (CLP_ROOT.querySelector('dialog[open], [data-clp-held]')) return true;
  return Array.from(CLP_ROOT.querySelectorAll('form :is(input, select, textarea):not([data-keep]), .site-checkbox, .pick-list input')).some(function (field) {
    if (field.closest('dialog')) return false;
    if (field.options) return field.selectedIndex !== Math.max(0, Array.from(field.options).findIndex(function (option) { return option.defaultSelected; }));
    return field.type === 'checkbox' || field.type === 'radio' ? field.checked !== field.defaultChecked : field.value !== field.defaultValue;
  });
}
async function cfTokenBack() {
  var edit = cfTokenEdit;
  if (document.visibilityState !== 'visible' || cfTokenRunning) return;
  if (Date.now() > edit.until) return document.removeEventListener('visibilitychange', cfTokenBack);
  if (cfInUse()) return;
  cfTokenRunning = true;
  try {
    var connections = (await sendJson('/addons/api/cloudflare/check')).data.connections;
    var read = JSON.stringify(connections);
    var hidden = connections.some(function (each) { return each.active && (!each.access || each.access.reach === null); });
    if (read === edit.shown && !hidden || cfInUse()) return;
    var check = edit.check(), root = CLP_ROOT.getElementById(check.root), before = root.firstElementChild, reply;
    busy(true);
    try { reply = await check.read(); }
    finally { busy(false); }
    // Drawn anew meanwhile, by a change this reply may not have.
    if (cfInUse() || root.firstElementChild !== before) return;
    check.paint(reply);
    if (reply.failure) throw reply.failure;
    edit.shown = read;
  } catch (error) {
    notify('Could not check Cloudflare: ' + error.message, 'error');
  } finally {
    cfTokenRunning = false;
  }
}
`;

/** Shared client helpers embedded by pages that render `cloudflareConnectDialogHtml`. */
export const CLOUDFLARE_CONNECT_JS = `${CLOUDFLARE_TOKEN_EDIT_JS}
// connection, when editing one, is the page's own entry.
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
  token.placeholder = connection ? 'Leave empty to keep it' : 'Paste the token';
  // The row has Edit token, so its guide stays folded, unless the saved token stopped working.
  var step = CLP_ROOT.getElementById(prefix + '-token-step');
  step.classList.toggle('is-only', !connection);
  step.open = !connection || !connection.access;
  var ips = opts.serverIps || [];
  var ipNode = CLP_ROOT.getElementById(prefix + '-token-ips');
  var ipWrap = CLP_ROOT.getElementById(prefix + '-token-ips-hint');
  if (ipNode) ipNode.textContent = ips.join(' ');
  if (ipWrap) ipWrap.hidden = !ips.length;
  CLP_ROOT.getElementById(prefix + '-connection-heading').textContent = connection ? 'Edit ' + connection.label : 'Connect Cloudflare';
  form.querySelectorAll('[data-connect]').forEach(function (button) { button.textContent = connection ? 'Save' : 'Connect'; });
  // While the guide is open its link is the main button.
  form.querySelector('.cf-field [data-connect]').classList.toggle('btn-primary', !step.open);
  return { dialog: dialog, form: form, token: token };
}
`;

/** Plan, nameserver, and zone-choice DOM helpers shared only by DNS and Redirects pages. */
export const CLOUDFLARE_PLAN_JS = `${PLAN_REVIEW_JS}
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

// tokenLink, when the page has one, stands after each problem that a permission added to the token solves.
function planProblemsHtml(problems, tokenLink) {
  return problems.length ? '<div class="alert">' + problems.map(function (problem) {
    return escHtml(problem) + (tokenLink && problem.indexOf(${JSON.stringify(TOKEN_LACKS)}) !== -1 ? '. ' + tokenLink : '');
  }).join('<br>') + '</div>' : '';
}

// Edit token for the connection a plan's zone is reached through; check names one of CF_TOKEN_CHECKS.
// It closes its window; with inForm, a redirect's, only when nothing typed there would be lost.
function planTokenLink(zone, connections, check, inForm) {
  if (!Object.hasOwn(CF_TOKEN_CHECKS, check)) throw new Error('Unknown token check');
  const connection = zone && (connections || []).find(function (candidate) { return candidate.id === zone.connectionId; });
  if (!connection || !connection.access) return '';
  return '<a class="cf-edit-token" href="' + escHtml(connection.access.editUrl) + '" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" ' +
    'data-cf-check="' + check + '" onclick="' + (inForm ? 'if (redirUnsaved()) return false; ' : '') +
    'this.closest(\\'dialog\\').close(); cfAfterTokenEdit(CF_TOKEN_CHECKS[this.dataset.cfCheck])">Edit token ↗</a>';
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
