import CLIENT_BODY from "./views.client.js" with { type: "text" };
import STYLE from "./views.css" with { type: "text" };
import { esc } from "../../../lib/app-http";
import {
  ATTENTION_RANK, changeLogCardHtml, checkedAgo, createAddonChrome, FLEET_ROW_SELECTION_JS, fleetFilterHtml, formFieldHtml, plural, sectionShellHtml,
  type SectionTab,
} from "../../../lib/app-ui";
import { CLIPBOARD } from "../../../lib/clipboard";
import {
  CLOUDFLARE_PLAN_JS, CLOUDFLARE_SCOPE_JS, cloudflareConnectDialogHtml, cloudflareConnectionAttention, cloudflareConnectionRowHtml,
} from "../../../lib/cloudflare/connect-dialog";
import { mountPath } from "../../../lib/mount";
import { waitClock } from "../../../lib/provider-http";
import type { RedirectsState, RedirectView } from "../action";

const BASE = mountPath("redirects");
const CLIENT = `${CLOUDFLARE_SCOPE_JS}\n${CLOUDFLARE_PLAN_JS}\nconst REDIR_CLIPBOARD = ${JSON.stringify(CLIPBOARD)};\n${FLEET_ROW_SELECTION_JS}\n${CLIENT_BODY}`;

const REDIRECT_STATUS_LABELS: Record<number, string> = {
  301: "301 Moved permanently",
  302: "302 Found (temporary)",
  307: "307 Temporary, same method",
  308: "308 Permanent, same method",
};

export const { layout } = createAddonChrome({ base: BASE, css: STYLE, script: CLIENT });

/** What one redirect's status amounts to, in a badge label, tone, and a hint only when there is something to do; Details names the zone. */
export function redirectStatus(redirect: RedirectView, automatic: boolean): { label: string; tone: string; hint: string } {
  const plan = redirect.plan;
  if (!plan) return { label: "Not checked yet", tone: "muted", hint: "" };
  if (plan.problems.length) return { label: "Needs attention", tone: "bad", hint: plan.problems[0]! };
  if (plan.replacedBy) {
    const site = plan.replacedBy === redirect.source ? "Removed" : `${plan.replacedBy}; removed`;
    return { label: "Replaced by a site", tone: "warn", hint: `${site} ${automatic && !plan.held ? "at the next check" : "once you review it"}` };
  }
  const waiting = plan.changes.filter((change) => change.waits).length;
  if (waiting) return { label: "Waits for review", tone: "warn", hint: "Provider changed; review before applying" };
  // Held with nothing else to say, such as a zone no connection lists any more.
  if (plan.held && plan.changes.length) return { label: "Waits for review", tone: "warn", hint: "Details says what changed" };
  if (!plan.zone) {
    const pending = plan.changes.some((change) => change.action !== "note");
    if (redirect.standIn && !pending) return { label: "On this server", tone: "ok", hint: "" };
    return {
      label: redirect.standIn ? "Stand-in to update" : "Stand-in to create",
      tone: "warn",
      hint: "",
    };
  }
  const pending = plan.changes.filter((change) => change.action !== "note").length;
  if (plan.zone.status !== "active") return { label: `Zone ${plan.zone.status}`, tone: "warn", hint: "Set its nameservers at the registrar" };
  if (pending) return { label: automatic ? `${plural(pending, "change")} to make` : plural(pending, "difference"), tone: "warn", hint: "" };
  return { label: "In sync", tone: "ok", hint: "" };
}

function hintLine(text: string): string {
  return text ? `<span class="hint redir-clamp" title="${esc(text)}">${esc(text)}</span>` : "";
}

function servedByHtml(redirect: RedirectView, hasCloudflare: boolean): string {
  if (redirect.mode === "local") return "Local stand-in";
  if (redirect.plan?.zone) return redirect.standIn ? 'Cloudflare<span class="hint">Stand-in retiring</span>' : "Cloudflare";
  if (redirect.standIn) return "Local stand-in";
  return hasCloudflare ? 'Auto<span class="hint">Cloudflare or stand-in</span>' : "Local stand-in";
}

/** How a redirect differs from the default, a 301 that keeps the path and query string; Details has all of it. */
function targetNote(redirect: RedirectView): string {
  const dropped = [!redirect.keepPath && "path", !redirect.keepQuery && "query"].filter(Boolean).join(" and ");
  return [redirect.status !== 301 && String(redirect.status), dropped && `drops ${dropped}`].filter(Boolean).join(", ");
}

function redirectRow(redirect: RedirectView, state: RedirectsState): string {
  const status = redirectStatus(redirect, state.automatic);
  const note = targetNote(redirect);
  const domain = esc(redirect.source);
  const target = esc(redirect.target.replace(/^https?:\/\//, ""));
  return `<tr data-domain="${domain}" data-redirect="${domain}" data-find="${domain} ${target}" data-sort-target="${target}" data-sort-status="${ATTENTION_RANK[status.tone as keyof typeof ATTENTION_RANK] ?? ATTENTION_RANK.muted}">
    <td class="site-cell"><strong>${domain}</strong><span class="redir-card-target"><span aria-hidden="true">→</span><span class="visually-hidden">redirects to</span> ${target}</span></td>
    <td data-label="Redirects to" class="redir-target-cell${note ? "" : " redir-target-plain"}"><span class="redir-target" title="${esc(redirect.target)}">${target}</span>${note ? `<span class="hint">${note}</span>` : ""}</td>
    <td data-label="Served by" class="redir-served-cell">${servedByHtml(redirect, state.connections.length > 0)}</td>
    <td data-label="Status" class="redir-status"><span class="badge tone-${status.tone}">${esc(status.label)}</span>${hintLine(status.hint)}</td>
    <td class="action-cell"><div class="actions">
      <button class="btn" type="button" onclick="redirEdit('${domain}')">Edit</button>
      <button class="btn" type="button" onclick="redirShowDetail('${domain}')">Details</button>
    </div></td>
  </tr>`;
}

function setupCard(): string {
  const step = (title: string, hint: string, control: string): string =>
    `<li><div><strong>${title}</strong><span class="hint">${hint}</span></div><div class="redir-step-control">${control}</div></li>`;
  return `<div class="card redir-setup" id="redir-setup"><h2>Set up Redirects</h2><ol class="redir-checklist">
    ${step(
      "Connect Cloudflare (optional)",
      "For domains in Cloudflare, Redirects writes a Single Redirect rule and a proxied placeholder record so this server is never reached. Shared with DNS and Firewall.",
      '<button class="btn btn-primary" type="button" onclick="redirEditConnection(\'\')">Connect Cloudflare</button>',
    )}
    ${step(
      "Or add a redirect on this server",
      "Domains outside Cloudflare are served by a small stand-in site on this server, with its own Let's Encrypt certificate.",
      '<button class="btn" type="button" onclick="redirEdit(\'\')">Add redirect</button>',
    )}
    ${step(
      "Turn on Automatic",
      "Until then Redirects previews changes and writes nothing.",
      '<span class="hint">After adding a redirect</span>',
    )}
  </ol></div>`;
}

function modeBar(state: RedirectsState): string {
  if (state.automatic || !state.redirects.length) return "";
  const plans = state.redirects.flatMap((redirect) => redirect.plan ? [redirect.plan] : []);
  const changes = plans.flatMap((plan) => plan.changes.filter((change) => change.action !== "note"));
  const busy = plans.filter((plan) => plan.changes.some((change) => change.action !== "note")).length;
  const waiting = changes.length
    ? ` ${plural(changes.length, "change")} across ${plural(busy, "redirect")} ${changes.length === 1 ? "is" : "are"} waiting.`
    : "";
  return `<div class="notice redir-mode-bar" id="redir-mode-banner"><span><strong>Ask first.</strong> Redirects previews differences and writes nothing until Automatic is on.${waiting}</span>
    <button class="btn btn-primary" type="button" onclick="redirSetAutomatic(true)">Review and turn on Automatic</button></div>`;
}

function redirectsCard(state: RedirectsState, now: number): string {
  const hasCf = state.connections.length > 0;
  const tools = `<div class="redir-tools">${hasCf ? '<button class="btn" type="button" onclick="redirFind(this)">Find redirects in Cloudflare</button>' : ""}
    <button class="btn btn-primary" type="button" onclick="redirEdit('')">Add redirect</button></div>`;
  const footer = `<div class="card-footer"><span class="hint">${esc(checkedAgo(state.checkedAt, now))}. Drift is checked every 15 minutes.</span></div>`;
  const search = fleetFilterHtml({ count: state.redirects.length, placeholder: "Find a domain or target" });
  return `<div class="card card-table"><div class="card-header"><div><h2>Redirects</h2>
      <p class="hint">Mail for these domains is set in DNS.</p></div>${search}${tools}</div>
    ${state.redirects.length
      ? `<div class="table-scroll"><table class="fleet-table redir-table"><thead><tr>
          <th data-sort="domain">Domain</th><th data-sort="target">Redirects to</th><th data-sort="served">Served by</th><th data-sort="status">Status</th><th class="action-cell"></th>
        </tr></thead><tbody>${state.redirects.map((redirect) => redirectRow(redirect, state)).join("")}</tbody></table></div>
        <div class="empty" id="fleet-none" hidden>No redirect matches.</div>`
      : `<div class="empty">No redirect domains yet.${hasCf ? " Add one or find existing rules in Cloudflare." : " Add one to create a local stand-in site."}</div>`}
    ${footer}
  </div>`;
}

function syncModeCard(state: RedirectsState): string {
  const cloudflare = state.connections.length > 0;
  const text = state.automatic
    ? cloudflare
      ? "On. One way, from this page: each redirect becomes a Cloudflare redirect rule or a stand-in site here. Edits made in Cloudflare are put back."
      : "On. One way, from this page: each redirect is served by a stand-in site on this server."
    : `Ask first. New and changed redirects wait for this; deletions still apply after review.${cloudflare ? " Import Cloudflare's rules with Find redirects in Cloudflare." : ""}`;
  return `<div class="card split-card" id="redir-mode"><div><h2>Sync redirects to ${cloudflare ? "Cloudflare" : "this server"}</h2>
      <p class="hint">${text}</p></div>
      <button class="btn${state.automatic ? "" : " btn-primary"}" type="button" onclick="redirSetAutomatic(${state.automatic ? "false" : "true"})">${state.automatic ? "Switch to Ask first" : "Review and turn on Automatic"}</button></div>`;
}

function connectionsCard(state: RedirectsState): string {
  const rows = state.connections.map((connection) => cloudflareConnectionRowHtml(connection, {
    prefix: "redir-cf",
    onEdit: "redirEditConnection",
    onRemove: "redirRemoveConnection",
  })).join("");
  const headerButton = state.connections.length
    ? '<button class="btn" type="button" onclick="redirEditConnection(\'\')">Add Cloudflare connection</button>'
    : "";
  const body = state.connections.length
    ? `<div class="dns-setting-list">${rows}</div>`
    : `<div class="redir-connect-empty"><p class="hint">Connect a Cloudflare API token to serve redirects at Cloudflare's edge with Single Redirect rules. Shared with DNS and Firewall.</p>
        <button class="btn btn-primary" type="button" onclick="redirEditConnection('')">Connect Cloudflare</button></div>`;
  return `<div class="card" id="redir-connection"><div class="card-header"><div><h2>Cloudflare connections</h2>
      <p class="hint">Shared with DNS and Firewall. Redirects needs DNS: Edit and Single Redirect: Edit on zones it redirects.</p></div>${headerButton}</div>${body}</div>`;
}

export function dashboardContent(state: RedirectsState, now = Date.now()): string {
  const data = JSON.stringify(state).replaceAll("<", "\\u003c");
  const waiting = state.waitUntil > now
    ? `<div class="notice">Cloudflare asked this server to wait until ${waitClock(state.waitUntil)} UTC. Checks resume after that.</div>`
    : "";
  const configured = state.connections.length > 0 || state.redirects.length > 0;
  const pageAction = configured
    ? '<div class="page-actions"><button class="btn" type="button" onclick="redirCheck(this)">Check now</button></div>'
    : "";
  const heading = `<script type="application/json" id="redir-state">${data}</script>
    <div class="page-heading"><div><h1>Redirects</h1>
      <p>Forward domains at Cloudflare's edge or with local stand-in sites.</p></div>${pageAction}</div>`;

  // Before any Cloudflare connection or redirect exists, show the focused first-run card instead of empty tabs.
  if (!configured) {
    return `${heading}${waiting}${setupCard()}`;
  }

  const tones = state.redirects.map((redirect) => redirectStatus(redirect, state.automatic).tone);
  const redirectsAttention: "bad" | "warn" | undefined = tones.includes("bad") ? "bad" : tones.includes("warn") ? "warn" : undefined;

  const redirectsPanel = `${waiting}${modeBar(state)}${redirectsCard(state, now)}`;
  const settingsPanel = `${syncModeCard(state)}${connectionsCard(state)}`;
  const logPanel = changeLogCardHtml(
    "redir",
    "Cloudflare redirect rule, placeholder record, and stand-in site changes, newest first.",
    state.log,
    state.automatic ? "No changes yet." : "No changes yet. Redirects asks first, so it writes nothing until you turn on Automatic.",
  );

  const tabs: SectionTab[] = [
    { id: "redirects", label: "Redirects", count: state.redirects.length, attention: redirectsAttention, content: redirectsPanel },
    { id: "settings", label: "Settings", attention: cloudflareConnectionAttention(state.connections), content: settingsPanel },
    { id: "activity", label: "Activity", content: logPanel },
  ];

  return `${heading}${sectionShellHtml("redirects", "Redirects sections", tabs, "redirects")}`;
}

const field = formFieldHtml;

const switchField = (name: string, label: string, hint: string): string =>
  `<label class="redir-switch-row"><span class="switch"><input type="checkbox" name="${name}"><span></span></span><span><strong>${label}</strong><span class="hint">${hint}</span></span></label>`;

function dialogsHtml(state: RedirectsState): string {
  const cfDialog = cloudflareConnectDialogHtml({
    prefix: "redir-cf",
    onSubmit: "redirSaveConnection(event)",
    copyFn: "copyText",
    templates: state.tokens,
    clipboardIcon: CLIPBOARD,
  });
  return `
  <dialog id="redir-edit-dialog" aria-labelledby="redir-edit-heading"><form id="redir-edit-form" onsubmit="redirSave(event)">
    <div class="dialog-header"><h2 id="redir-edit-heading">Add redirect</h2></div>
    <div class="form-grid">
      ${field("redir-source", "Domain", '<input id="redir-source" name="source" required autocomplete="off" spellcheck="false" placeholder="old-name.com">', "A bare domain like old-name.com also covers its www name. Any other name is redirected alone.")}
      ${field("redir-target", "Redirect to", '<input id="redir-target" name="target" inputmode="url" required autocomplete="off" spellcheck="false" placeholder="example.com">', "A domain or a full address. Without http:// or https://, https is used.")}
      ${field("redir-status", "Status", `<select id="redir-status" name="status">${Object.entries(REDIRECT_STATUS_LABELS).map(([code, label]) => `<option value="${code}">${label}</option>`).join("")}</select>`)}
      <div class="form-field" id="redir-mode-field"><label for="redir-mode-select">Serve through</label>
        <select id="redir-mode-select" name="mode" onchange="redirSyncWhere()">
          <option value="auto">Automatic</option>
          <option value="local">Stand-in site on this server</option>
        </select></div>
    </div>
    ${switchField("keepPath", "Keep path", "/about on the old domain goes to /about on the target.")}
    ${switchField("keepQuery", "Keep query string", "Anything after ? goes along.")}
    <p class="hint redir-dialog-note" id="redir-where"></p>
    <div class="actions dialog-actions">
      <button class="btn btn-danger redir-dialog-start" id="redir-delete-btn" type="button" onclick="redirDelete()">Delete</button>
      <button class="btn" type="button" onclick="this.closest('dialog').close()">Cancel</button>
      <button class="btn btn-primary" type="submit">Save</button>
    </div>
  </form></dialog>
  <dialog id="redir-detail-dialog" aria-labelledby="redir-detail-heading">
    <div class="dialog-header"><h2 id="redir-detail-heading">Redirect</h2></div>
    <div id="redir-detail-body"></div>
    <div class="actions dialog-actions">
      <button class="btn redir-dialog-start" id="redir-detail-edit" type="button" onclick="redirEdit(redirShown)">Edit redirect</button>
      <button class="btn" type="button" onclick="this.closest('dialog').close()">Close</button>
      <button class="btn btn-primary" id="redir-detail-review" type="button" hidden onclick="redirReviewHeld()">Review changes</button>
    </div>
  </dialog>
  <dialog id="redir-review-dialog" class="redir-wide-dialog" aria-labelledby="redir-review-heading">
    <div class="dialog-header"><h2 id="redir-review-heading">Review</h2></div>
    <p id="redir-review-text"></p>
    <div id="redir-review-sites"></div>
    <div class="actions dialog-actions">
      <button class="btn" type="button" onclick="this.closest('dialog').close()">Cancel</button>
      <button class="btn btn-primary" id="redir-review-confirm" type="button" onclick="redirConfirm()">Confirm</button>
    </div>
  </dialog>
  <dialog id="redir-found-dialog" class="redir-wide-dialog" aria-labelledby="redir-found-heading"><form id="redir-found-form" onsubmit="redirTakeOver(event)">
    <div class="dialog-header"><h2 id="redir-found-heading">Redirects in Cloudflare</h2></div>
    <p class="hint">Whole-domain redirect rules in your Cloudflare zones that Redirects does not manage yet. Taking one over updates its rule in place; it never adds a second.</p>
    <div id="redir-found-body"></div>
    <div class="actions dialog-actions">
      <button class="btn" type="button" onclick="this.closest('dialog').close()">Cancel</button>
      <button class="btn btn-primary" id="redir-found-submit" type="submit">Take over selected</button>
    </div>
  </form></dialog>
  ${cfDialog}`;
}

export function dashboardView(state: RedirectsState): string {
  return `<div id="redir-root">${dashboardContent(state)}</div>${dialogsHtml(state)}`;
}
