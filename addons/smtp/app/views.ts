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
    <td data-label="Sites" class="numeric">${profile.sites}</td>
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
  return `${local === "{from.local}" ? "Any name" : esc(local)} at ${domain === "{from.domain}" ? "its own domains" : esc(domain)}`;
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
  const show = [site.profileId === null ? "unrelayed" : "", discards ? "discarded" : "", problem ? "blocked" : "", filterWord("type", typeLabel(site))].filter(Boolean).join(" ");
  // What the Mail select shows, since a select's text is every option it has.
  const mail = site.profileId === null ? NO_PROFILE : discards ? DONT_SEND_LABEL : `Relay through ${profiles.find((profile) => profile.id === site.profileId)?.name ?? ""}`;
  const grants = site.grants.length ? `<span class="hint smtp-grants">Also sends as ${site.grants.map(esc).join(", ")}</span>` : "";
  return `<tr data-domain="${esc(site.domain)}" data-find="${esc([site.domain, ...site.grants].join(" "))}" data-show="${show}" data-sort-mail="${problem ? 0 : 1} ${esc(mail)}" data-profile-id="${esc(site.profileId ?? "")}" tabindex="0" aria-selected="false" onclick="toggleSiteSelection(event, this)" onkeydown="toggleSiteSelection(event, this)">
    <td class="site-select"><input class="site-checkbox" type="checkbox" onchange="paintFleetSelection()" aria-label="Select ${esc(site.domain)}"></td>
    <td class="site-cell"><strong>${esc(site.domain)}</strong><span class="hint">${esc(site.user)} · ${esc(typeLabel(site))}</span>${grants}</td>
    <td data-label="Mail"><select aria-label="Where mail from ${esc(site.domain)} goes" onchange="smtpAssignRow(this)">${profileOptions(profiles, site.profileId)}</select>${problem ? `<span class="hint smtp-problem">${problem}</span>` : ""}</td>
    <td data-label="From" class="wide-cell">${from}</td>
    <td data-label="Actions" class="action-cell"><div class="actions">
      <button class="btn" type="button" onclick="smtpOpenTest('${esc(site.domain)}')"${relayed(site, profiles) ? "" : " disabled"}>Test</button>
      <button class="btn" type="button" onclick="smtpEditGrants('${esc(site.domain)}')">Sender</button>
    </div></td>
  </tr>`;
}

const hasPhp = (state: SmtpState): boolean => state.sites.some((site) => site.phpVersion !== null);
const importButton = (state: SmtpState): string =>
  hasPhp(state) ? '<button class="btn" type="button" onclick="smtpFindPlugins()">Import from WordPress</button>' : "";

/** Until a profile has an SMTP server: the three steps that relay a site. Alone on the page, it holds the new-site default, so Discard needs no relay. */
function setupCard(state: SmtpState, alone: boolean): string {
  if (relays(state.profiles).length) return "";
  const step = (title: string, hint: string, control: string): string =>
    `<li><div><strong>${title}</strong><span class="hint">${hint}</span></div><div class="smtp-step-control">${control}</div></li>`;
  return `<div class="card smtp-setup"><h2>Set up SMTP Relay</h2><ol class="smtp-checklist">
    ${step("Create a profile", `One SMTP account: its server, login and the From its sites send with.${hasPhp(state) ? " Import makes one from each account your WordPress SMTP plugins use." : ""}`,
      `<button class="btn btn-primary" type="button" onclick="smtpEditProfile('')">New profile</button>${importButton(state)}`)}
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
    <div class="card card-table">
    ${total ? `<div class="card-header toolbar">
        <h2>Sites</h2>
        ${FLEET_SELECTION_HTML}
        <div class="toolbar-end actions bulk-assign">
          <select id="bulk-profile" data-keep aria-label="Where mail from the selected sites goes">${bulkOptions(state.profiles)}</select>
          <button class="btn" id="assign-selected" type="button" disabled data-needs-selection onclick="smtpAssignSelected()">Assign selected</button>
        </div>
      </div>
      ${fleetFilterHtml({ count: total, filters: [
        { value: "unrelayed", label: "Not handled" }, { value: "discarded", label: "Discarded" }, { value: "blocked", label: "Blocked" },
        ...valueFilters("Type", "type", state.sites.map(typeLabel)),
      ], summary: `${total} site${total === 1 ? "" : "s"}` })}
      <div class="table-scroll"><table class="fleet-table smtp-site-table"><thead><tr>
        <th class="site-select"><input id="select-all" type="checkbox" onchange="selectAllSites(this.checked)" aria-label="Select all sites"></th>
        <th data-sort="domain">Site</th><th data-sort="mail">Mail</th><th data-sort="from">From</th><th class="action-cell">Actions</th>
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
        ${importButton(state)}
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
      <p>Send each site's mail through an SMTP account you choose. A site sends only as its own domains, and only through its own profile.</p></div></div>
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
    <dialog id="smtp-grants-dialog" aria-labelledby="smtp-grants-heading"><form id="smtp-grants-form" onsubmit="smtpSaveGrants(event)">
      <div class="dialog-header"><h2 id="smtp-grants-heading">Sender</h2></div><input type="hidden" name="domain">
      <div class="form-grid">
        ${field("smtp-grants-name", "From name", '<input id="smtp-grants-name" name="fromName" maxlength="100" autocomplete="off" placeholder="WordPress">',
          "For mail whose app sets no name, which WordPress otherwise sends as WordPress.", true)}
        ${field("smtp-grants-domains", "Also sends as", '<textarea id="smtp-grants-domains" name="domains" rows="4" placeholder="example.com"></textarea>',
          "One domain per line. A site always sends as its own domain; add any other its apps send as, such as example.com for app.example.com. No site in another profile can send as it.", true)}
      </div>
      ${dialogActions("Save")}
    </form></dialog>
    <dialog id="smtp-import-dialog" aria-labelledby="smtp-import-heading"><form id="smtp-import-form" onsubmit="smtpImport(event)">
      <div class="dialog-header"><h2 id="smtp-import-heading">Import from WordPress</h2></div>
      <p class="hint">Each site's SMTP account becomes a profile, and its plugin is turned off. The plugin keeps its settings, so turning it back on in WordPress undoes this.</p>
      <div id="smtp-import-body" role="status"></div>
      <div class="actions dialog-actions"><button class="btn" type="button" onclick="this.closest('dialog').close()">Close</button><button class="btn btn-primary" id="smtp-import-submit" type="submit" hidden>Import</button></div>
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
