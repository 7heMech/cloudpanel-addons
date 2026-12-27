import CLIENT_BODY from "./views.client.js" with { type: "text" };
import STYLE from "./views.css" with { type: "text" };
import { esc } from "../../../lib/app-http";
import {
  createAddonChrome, FLEET_FOOTER_HTML, FLEET_SELECTION_HTML, FLEET_ROW_SELECTION_JS, fleetFilterHtml, filterWord, sectionShellHtml, valueFilters,
  type SectionTab,
} from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import type { SmtpProfileView, SmtpSiteView, SmtpState } from "../action";

const BASE = mountPath("smtp");
export const CLIENT = `${FLEET_ROW_SELECTION_JS}\n${CLIENT_BODY}`;
const NO_PROFILE = "Don't handle";
const DONT_SEND = "dont-send";
const DONT_SEND_LABEL = "Discard (never delivered)";
/** Not a valid profile id, so no profile can be mistaken for it. */
const BULK_NONE = "-";

export const { layout } = createAddonChrome({ base: BASE, css: STYLE, script: CLIENT });

const TEMPLATE_HELP = `<dl class="smtp-tokens hint">
          <dt><code>{site}</code></dt><dd>The site's domain, without its www. unless the bare domain is another CloudPanel site.</dd>
          <dt><code>{from.local}</code></dt><dd>The name the app asked for, such as wordpress or orders.</dd>
          <dt><code>{from.domain}</code></dt><dd>The domain the app asked for.</dd>
        </dl>
        <p class="hint">If the app gives no valid From, or one outside the site's own and extra sending domains, the last two become noreply and <code>{site}</code>.</p>`;

const TYPE_LABELS: Record<string, string> = { static: "Static", nodejs: "Node.js", python: "Python", "reverse-proxy": "Reverse proxy" };
function typeLabel(site: SmtpSiteView): string {
  return site.phpVersion !== null ? `PHP ${site.phpVersion}` : TYPE_LABELS[site.type] ?? site.type;
}

const relays = (profiles: SmtpProfileView[]) => profiles.filter((profile) => profile.relay);

/** Don't handle, relay through each profile, or discard: the three things a site's mail can do. */
function profileOptions(profiles: SmtpProfileView[], selected: string | null, none = ""): string {
  return [`<option value="${none}"${selected === null ? " selected" : ""}>${esc(NO_PROFILE)}</option>`]
    .concat(relays(profiles).map((profile) => `<option value="${esc(profile.id)}"${profile.id === selected ? " selected" : ""}>Relay through ${esc(profile.name)}</option>`))
    .concat([`<option value="${DONT_SEND}"${selected === DONT_SEND ? " selected" : ""}>${esc(DONT_SEND_LABEL)}</option>`])
    .join("");
}

/** Starts on nothing, so the first entry of the list is not the one that takes sites out of their profile. */
function bulkOptions(profiles: SmtpProfileView[]): string {
  return `<option value="" selected disabled>Choose where mail goes</option>${profileOptions(profiles, "", BULK_NONE)}`;
}

/** Lets an address wrap after its @ rather than inside its name or domain. */
const wrappable = (address: string): string => esc(address).replace("@", "@<wbr>");

function profileRow(profile: SmtpProfileView): string {
  return `<tr data-profile="${esc(profile.id)}">
    <td class="site-cell"><strong>${esc(profile.name)}</strong></td>
    <td data-label="Sends through" class="wide-cell">${esc(profile.relay!.host)}:${profile.relay!.port}<span class="hint">${esc(profile.relay!.username)}</span></td>
    <td data-label="From" class="wide-cell"><span class="mono">${wrappable(profile.sender)}</span></td>
    <td data-label="Sites" class="numeric">${profile.sites}<span class="smtp-phone"> site${profile.sites === 1 ? "" : "s"}</span></td>
    <td data-label="Actions" class="action-cell"><div class="actions">
      <button class="btn" type="button" onclick="smtpEditProfile('${esc(profile.id)}')">Edit</button>
      <button class="btn btn-danger" type="button" onclick="smtpDeleteProfile('${esc(profile.id)}')">Delete</button>
    </div></td>
  </tr>`;
}

/** A site's From for people: its profile's template, with the part the app decides put in words. */
function senderHtml(sender: string): string {
  const at = sender.lastIndexOf("@");
  const local = sender.slice(0, at);
  const domain = sender.slice(at + 1);
  if (local !== "{from.local}" && local.includes("{")) return `<span class="mono">${wrappable(sender)}</span>`;
  if (local !== "{from.local}" && domain !== "{from.domain}") return wrappable(sender);
  if (domain === "{from.domain}") return `${local === "{from.local}" ? "Any address" : esc(local)} at its own domains`;
  return `<span class="visually-hidden">Any address </span>@${esc(domain)}`;
}

/** Whether a test from this site would reach a relay. */
function relayed(site: SmtpSiteView, profiles: SmtpProfileView[]): boolean {
  return !site.blocked && !site.bypass && Boolean(profiles.find((profile) => profile.id === site.profileId)?.relay);
}

function siteRow(site: SmtpSiteView, profiles: SmtpProfileView[]): string {
  const discards = site.profileId === DONT_SEND;
  const problem = site.blocked ? `Blocked: ${esc(site.blocked)}` : site.bypass ? "Bypassed: its PHP-FPM pool sets its own sendmail_path" : "";
  // Left empty, the cell takes no room on a phone and sorts last.
  const from = problem || discards || site.sender === null ? "" : senderHtml(site.sender);
  // Only PHP's mail() and Instatic's mail go through what sets the name; any other app's From is sent as written.
  const named = site.phpVersion !== null || site.type === "reverse-proxy";
  const name = from && !named ? `<span class="hint smtp-from-only">${from}</span>` : from && `<input class="smtp-name" id="smtp-name-${esc(site.domain)}" data-domain="${esc(site.domain)}" data-saved="${esc(site.fromName)}" value="${esc(site.fromName)}" maxlength="100" autocomplete="off" placeholder="From name" aria-label="From name for ${esc(site.domain)}" oninput="this.dataset.keep = ''" onkeydown="smtpNameKey(event)" onblur="smtpSaveName(this)">
      <div class="smtp-from-line"><span class="hint"><span class="smtp-phone">If the app sets none · </span>${from}</span><span class="hint smtp-saved" aria-hidden="true">Saved</span></div>`;
  const show = [site.profileId === null ? "unrelayed" : "", discards ? "discarded" : "", problem ? "blocked" : "", filterWord("type", typeLabel(site))].filter(Boolean).join(" ");
  // What the Mail select shows, since a select's text is every option it has.
  const mail = site.profileId === null ? NO_PROFILE : discards ? DONT_SEND_LABEL : `Relay through ${profiles.find((profile) => profile.id === site.profileId)?.name ?? ""}`;
  const count = site.grants.length ? `+${site.grants.length} domain${site.grants.length === 1 ? "" : "s"}` : "";
  const grants = count && ` · <span title="Also sends as ${esc(site.grants.join(", "))}">${count}</span>`;
  // What a closed row says on a phone, where Edit opens the rest.
  const brief = site.blocked ? "<b>Blocked</b>" : site.bypass ? "<b>Bypassed</b>" : site.profileId === null ? "Not handled" : discards ? "Discard" : esc(mail.replace(/^Relay through /, ""));
  const summary = `<span class="hint smtp-phone smtp-sum">${brief}<span class="smtp-sum-name">${from && site.fromName && ` · ${esc(site.fromName)}`}</span>${count && ` · ${count}`}</span>`;
  return `<tr data-domain="${esc(site.domain)}" data-find="${esc([site.domain, ...site.grants].join(" "))}" data-show="${show}" data-sort-mail="${problem ? 0 : 1} ${esc(mail)}" data-sort-from="${from && `${esc(site.fromName)} ${esc(site.sender!)}`.trim()}" data-profile-id="${esc(site.profileId ?? "")}" tabindex="0" aria-selected="false" onclick="toggleSiteSelection(event, this)" onkeydown="toggleSiteSelection(event, this)">
    <td class="site-select"><input class="site-checkbox" type="checkbox" onchange="paintFleetSelection()" aria-label="Select ${esc(site.domain)}"></td>
    <td class="site-cell"><strong>${esc(site.domain).replaceAll(".", ".<wbr>")}</strong><span class="hint smtp-details">${esc(site.user)} · ${esc(typeLabel(site))}${grants}</span>${summary}</td>
    <td class="smtp-edit"><button class="btn" type="button" aria-expanded="false" aria-label="Edit ${esc(site.domain)}" onclick="smtpToggleRow(this.closest('tr'))">Edit</button></td>
    <td data-label="Mail"><select aria-label="Where mail from ${esc(site.domain)} goes" onchange="smtpAssignRow(this)">${profileOptions(profiles, site.profileId)}</select>${problem ? `<span class="hint smtp-problem">${problem}</span>` : ""}</td>
    <td data-label="From" class="wide-cell">${name}</td>
    <td data-label="Actions" class="action-cell"><div class="actions">
      <button class="btn" type="button" onclick="smtpOpenTest('${esc(site.domain)}')"${relayed(site, profiles) ? "" : " disabled"}>Test</button>
      <button class="btn" type="button" onclick="smtpEditGrants('${esc(site.domain)}')" aria-label="Domains ${esc(site.domain)} sends as">Domains</button>
    </div></td>
  </tr>`;
}

/** Until a profile has an SMTP server: the three steps that relay a site. Alone on the page, it holds the new-site default, so Discard needs no relay. */
function setupCard(state: SmtpState, alone: boolean): string {
  if (relays(state.profiles).length) return "";
  const step = (title: string, hint: string, control: string): string =>
    `<li><div><strong>${title}</strong><span class="hint">${hint}</span></div><div class="smtp-step-control">${control}</div></li>`;
  return `<div class="card smtp-setup"><h2>Set up SMTP Relay</h2><ol class="smtp-checklist">
    ${step("Create a profile", "One SMTP account: its server, login and the From its sites send with.",
      '<button class="btn btn-primary" type="button" onclick="smtpEditProfile(\'\')">New profile</button>')}
    ${alone ? step("Choose where new sites' mail goes", "Each new site starts with this. You can change it per site.", defaultField(state))
      : step("Assign sites, or choose the profile new sites join", state.sites.length ? "Pick it in a site's Mail column, in bulk, or under Profiles." : "Pick it under Profiles.", '<span class="hint">After step 1</span>')}
    ${step("Send a test", "Test on a site's row sends one and shows what the SMTP server answered.", '<span class="hint">After step 2</span>')}
  </ol></div>`;
}

function defaultField(state: SmtpState): string {
  return `<div class="smtp-default-field"><label class="hint" for="smtp-default">New sites</label>
          <select id="smtp-default" onchange="smtpSetDefault(this)">${profileOptions(state.profiles, state.defaultProfileId)}</select></div>`;
}

/** Anything to show beyond the setup card: a relay profile, a default, a site (each can be discarded without a relay), or one SMTP Relay cannot bind. */
function configured(state: SmtpState): boolean {
  return relays(state.profiles).length > 0 || state.defaultProfileId !== null || state.sites.length > 0 || state.skipped.length > 0;
}

export function dashboardView(state: SmtpState): string {
  return `<div id="smtp-root">${dashboardContent(state)}</div>`;
}

/** Everything a change can alter, repainted in place from the action's reply. */
export function dashboardContent(state: SmtpState): string {
  const data = JSON.stringify(state).replaceAll("<", "\\u003c");
  const profiles = relays(state.profiles).map(profileRow).join("");
  const sites = state.sites.map((site) => siteRow(site, state.profiles)).join("");
  const total = state.sites.length;
  const field = (id: string, label: string, control: string, hint = "", full = false) =>
    `<div class="form-field${full ? " form-field-full" : ""}"><label for="${id}">${label}</label>${control}${hint ? `<div class="hint">${hint}</div>` : ""}</div>`;
  const dialogActions = (save: string, close = "Cancel") => `<div class="actions dialog-actions"><button class="btn" type="button" onclick="this.closest('dialog').close()">${close}</button><button class="btn btn-primary" type="submit">${save}</button></div>`;
  const discardDefault = state.defaultProfileId === DONT_SEND
    ? `<div class="notice">New sites start on <strong>Discard</strong>: their mail is never delivered until you choose where it goes.</div>` : "";
  const sitesPanel = `
    <div class="card card-table smtp-sites">
    ${total ? `<div class="card-header toolbar">
        <div><h2>Sites</h2>${sites.includes('class="smtp-name"') ? '<p class="hint">The From name is used when a site\'s app sets none.</p>' : ""}</div>
        ${FLEET_SELECTION_HTML}
        <div class="toolbar-end actions bulk-assign">
          <select id="bulk-profile" data-keep aria-label="Where mail from the selected sites goes">${bulkOptions(state.profiles)}</select>
          <button class="btn" id="assign-selected" type="button" disabled data-needs-selection onclick="smtpAssignSelected()"><span>Assign<span class="smtp-wide"> selected</span></span></button>
        </div>
      </div>
      ${fleetFilterHtml({ count: total, filters: [
        { value: "unrelayed", label: "Not handled" }, { value: "discarded", label: "Discarded" }, { value: "blocked", label: "Blocked" },
        ...valueFilters("Type", "type", state.sites.map(typeLabel)),
      ], summary: `${total} site${total === 1 ? "" : "s"}` })}
      <div class="table-scroll"><table class="fleet-table smtp-site-table"><thead><tr>
        <th class="site-select"><input id="select-all" type="checkbox" onchange="selectAllSites(this.checked)" aria-label="Select all sites"></th>
        <th data-sort="domain">Site</th><th class="smtp-edit"></th><th data-sort="mail">Mail</th><th data-sort="from">From</th><th class="action-cell">Actions</th>
      </tr></thead><tbody>${sites}</tbody></table></div>
      ${FLEET_FOOTER_HTML}`
      : '<div class="empty">CloudPanel has no sites yet.</div>'}
    ${state.skipped.length ? `<p class="hint skipped-note">Can't be relayed: ${state.skipped
      .map((site) => `${esc(site.domain)} (${esc(site.reason)})`).join("; ")}.</p>` : ""}
    </div>`;
  const profilesPanel = `
    <div class="card card-table" id="smtp-profiles"><div class="card-header smtp-profiles-header"><div><h2>Profiles</h2>
      <p class="hint">A profile is one SMTP account. Its provider must accept the From addresses its sites send as.</p></div>
      <div class="smtp-profile-tools">
        ${defaultField(state)}
        <button class="btn btn-primary" type="button" onclick="smtpEditProfile('')">New profile</button></div></div>
      ${profiles ? `<div class="table-scroll"><table class="fleet-table smtp-profile-table"><thead><tr><th>Profile</th><th>Sends through</th><th>From</th><th class="numeric">Sites</th><th class="action-cell">Actions</th></tr></thead><tbody>${profiles}</tbody></table></div>`
        : '<div class="empty">No profiles yet. Create one for each SMTP account.</div>'}
    </div>`;
  const tabs: SectionTab[] = [
    { id: "sites", label: "Sites", count: total, content: sitesPanel },
    { id: "profiles", label: "Profiles", count: relays(state.profiles).length, content: profilesPanel },
  ];
  return `<script type="application/json" id="smtp-state">${data}</script>
    <div class="page-heading"><div><h1>SMTP Relay</h1>
      <p>Send each site's mail through an SMTP account you choose. <span class="smtp-wide">A site sends only as its own domains, and only through its own profile.</span></p></div></div>
    ${setupCard(state, !configured(state))}${discardDefault}
    ${configured(state) ? sectionShellHtml("smtp", "SMTP Relay sections", tabs, "sites") : ""}
    <dialog id="smtp-profile-dialog" aria-labelledby="smtp-profile-heading"><form id="smtp-profile-form" onsubmit="smtpSaveProfile(event)">
      <div class="dialog-header"><h2 id="smtp-profile-heading">New profile</h2></div><input type="hidden" name="id">
      <div class="form-grid">
        ${field("smtp-name", "Name", '<input id="smtp-name" name="name" required maxlength="40" autocomplete="off" placeholder="Postmark">', "", true)}
        ${field("smtp-host", "SMTP hostname", '<input id="smtp-host" name="host" required autocomplete="off" placeholder="smtp.postmarkapp.com" oninput="smtpSyncPassword()">', "Its certificate must be valid for this name.")}
        ${field("smtp-port", "Port", '<input id="smtp-port" name="port" type="number" required min="1" max="65535" value="587">', "587 or 2525, with STARTTLS.")}
        ${field("smtp-username", "Username", '<input id="smtp-username" name="username" required autocomplete="off" oninput="smtpSyncPassword()">')}
        ${field("smtp-password", "Password", '<input id="smtp-password" name="password" type="password" autocomplete="new-password">')}
        ${field("smtp-sender", "From", '<input id="smtp-sender" name="sender" required autocomplete="off" placeholder="noreply@{site}">', "", true)}
      </div>
      <details class="disclosure smtp-from-help"><summary><div><span class="summary-title">How From is chosen</span></div></summary>
        ${TEMPLATE_HELP}</details>
      ${dialogActions("Save profile")}
    </form></dialog>
    <dialog id="smtp-grants-dialog" tabindex="-1" aria-labelledby="smtp-grants-heading" onscroll="smtpPlaceLikely()"><form id="smtp-grants-form" novalidate onsubmit="smtpSaveGrants(event)">
      <div class="dialog-header"><h2 id="smtp-grants-heading">Domains</h2></div><input type="hidden" name="domain">
      <label for="smtp-grants-domains">Also sends as <span class="hint">besides its own domain</span></label>
      <input id="smtp-grants-domains" role="combobox" aria-expanded="false" aria-controls="smtp-likely" aria-autocomplete="list" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Add a domain" onclick="smtpPaintLikely(true)" onblur="smtpPaintLikely(false)" oninput="smtpDomainTyped(event)" onkeydown="smtpDomainKey(event)">
      <ul id="smtp-domains"></ul>
      <ul id="smtp-likely" role="listbox" aria-label="Suggested domains" popover="manual" onmousedown="event.preventDefault()"></ul>
      ${dialogActions("Save")}
    </form></dialog>
    <dialog id="smtp-test-dialog" aria-labelledby="smtp-test-heading"><form id="smtp-test-form" onsubmit="smtpSendTest(event)">
      <div class="dialog-header"><h2 id="smtp-test-heading">Send a test</h2></div><input type="hidden" name="domain">
      <p class="hint">Sent as the site's own Unix user through the same path as its mail: PHP's <code>mail()</code> for a PHP site, sendmail for any other.</p>
      <div class="form-grid">
        ${field("smtp-test-recipient", "Recipient", '<input id="smtp-test-recipient" name="recipient" type="email" required placeholder="you@example.com">')}
        ${field("smtp-test-from", "From the app asks for", '<input id="smtp-test-from" name="from" type="email" autocomplete="off" placeholder="wordpress@example.com">',
          "Optional. The result shows what the profile's From makes of it.")}
      </div>
      <div id="smtp-test-result" class="smtp-test-result" role="status" hidden></div>
      ${dialogActions("Send test", "Close")}
    </form></dialog>`;
}
