import CLIENT_BODY from "./views.client.js" with { type: "text" };
import STYLE from "./views.css" with { type: "text" };
import { esc } from "../../../lib/app-http";
import {
  ATTENTION_RANK, changeLogCardHtml, checkedAgo, createAddonChrome, FLEET_FOOTER_HTML, FLEET_ROW_SELECTION_JS,
  fleetFilterHtml, filterWord, formFieldHtml, pickBoxHtml, pickHeadHtml, plural, ROW_PICKING_JS, sectionShellHtml, titleTipHtml, valueFilters, type SectionTab,
} from "../../../lib/app-ui";
import { compareNatural } from "../../../lib/compare";
import { mountPath } from "../../../lib/mount";
import { waitClock } from "../../../lib/provider-http";
import type { DnsState, SiteView } from "../action";
import type { Profile } from "../model";
import { CLIPBOARD } from "../../../lib/clipboard";
import {
  CLOUDFLARE_PLAN_JS, CLOUDFLARE_SCOPE_JS, cloudflareConnectStepsHtml, cloudflareConnectionAttention, cloudflareConnectionRowHtml,
} from "../../../lib/cloudflare/connect-dialog";
import { PROVIDER_LABELS } from "../provider";
import { isDmarcRow } from "../dmarc";
import { decisionKey, withoutDomain } from "../takeover";

const BASE = mountPath("dns");
const CLIENT = `${FLEET_ROW_SELECTION_JS}\n${ROW_PICKING_JS}\n${CLOUDFLARE_SCOPE_JS}\n${CLOUDFLARE_PLAN_JS}\nconst DNS_CLIPBOARD = ${JSON.stringify(CLIPBOARD)};\nconst DNS_REDIRECTS = ${JSON.stringify(`${mountPath("redirects")}/`)};\n${CLIENT_BODY}`;
const HTTP_NONE = "DNS-only";
const MAIL_NONE = "None";

export const { layout } = createAddonChrome({ base: BASE, css: STYLE, script: CLIENT });

const TYPE_LABELS: Record<string, string> = {
  wordpress: "WordPress", php: "PHP", static: "Static", nodejs: "Node.js", python: "Python", "reverse-proxy": "Reverse proxy", domain: "DNS-only domain",
};


function profileOptions(profiles: Profile[], selected: string | null, none: string): string {
  return [`<option value="">${esc(none)}</option>`]
    .concat(profiles.map((profile) => `<option value="${esc(profile.id)}"${profile.id === selected ? " selected" : ""}>${esc(profile.name)}</option>`))
    .join("");
}

function cachedProfileOptions(profiles: Profile[], none: string): (selected: string | null) => string {
  const noneHtml = `<option value="">${esc(none)}</option>`;
  const items = profiles.map((profile) => {
    const id = esc(profile.id);
    const name = esc(profile.name);
    return { id: profile.id, plain: `<option value="${id}">${name}</option>`, selected: `<option value="${id}" selected>${name}</option>` };
  });
  const cache = new Map<string, string>();
  return (selected: string | null) => {
    const key = selected ?? "";
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    let html = noneHtml;
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      html += item.id === key ? item.selected : item.plain;
    }
    cache.set(key, html);
    return html;
  };
}

function recordSummary(profile: Profile): string {
  const types = [...new Set(profile.records.map((record) => record.type))].join(", ");
  return profile.records.length ? `${plural(profile.records.length, "record")}<span class="hint">${esc(types)}</span>` : '<span class="hint">No records</span>';
}

/** A Mail profile that sets its domains up in Mailcow says so with its records. */
function mailcowLine(profile: Profile, mailcowLinked: boolean): string {
  if (!profile.mailcow) return "";
  return mailcowLinked
    ? '<span class="hint">Also sets up each domain in Mailcow</span>'
    : '<span class="badge tone-warn dns-mailcow-warn">Mailcow unlinked</span>';
}

/** What a profile's DMARC does, by its level where one row says it. */
function dmarcLine(profile: DnsState["profiles"][number]): string {
  if (!profile.records.some(isDmarcRow)) return "";
  const level = profile.dmarc ? `DMARC p=${profile.dmarc.policy}` : "DMARC";
  return `<span class="hint">${level}, ${profile.replaceDmarc ? "replaces what a domain has" : "added where a domain has none"}</span>`;
}

function httpProfileRow(profile: DnsState["profiles"][number]): string {
  return `<tr data-profile="${esc(profile.id)}" data-role="http">
    <td class="site-cell"><strong>${esc(profile.name)}</strong><span class="dns-card-sites"> · ${plural(profile.sites, "domain")}</span></td>
    <td data-label="Records">${recordSummary(profile)}${dmarcLine(profile)}</td>
    <td data-label="Domains" class="numeric dns-sites-cell">${profile.sites}</td>
    <td data-label="Actions" class="action-cell"><div class="actions">
      <button class="btn" type="button" onclick="dnsEditProfile('${esc(profile.id)}', 'http')">Edit</button>
      <button class="btn btn-danger" type="button" onclick="dnsDeleteProfile('${esc(profile.id)}')">Delete</button>
    </div></td>
  </tr>`;
}

function mailProfileRow(profile: DnsState["profiles"][number], mailcowLinked: boolean): string {
  return `<tr data-profile="${esc(profile.id)}" data-role="mail">
    <td class="site-cell"><strong>${esc(profile.name)}</strong><span class="dns-card-sites"> · ${plural(profile.sites, "domain")}</span></td>
    <td data-label="Records">${recordSummary(profile)}${dmarcLine(profile)}${mailcowLine(profile, mailcowLinked)}</td>
    <td data-label="Domains" class="numeric dns-sites-cell">${profile.sites}</td>
    <td data-label="Actions" class="action-cell"><div class="actions">
      <button class="btn" type="button" onclick="dnsEditProfile('${esc(profile.id)}', 'mail')">Edit</button>
      <button class="btn btn-danger" type="button" onclick="dnsDeleteProfile('${esc(profile.id)}')">Delete</button>
    </div></td>
  </tr>`;
}

/** Whether a site's records come near a profile, and what to do about it has not been said. */
function undecided(site: SiteView): boolean {
  return Boolean(site.fit && site.fit.state !== "none");
}

/** What one site's DNS amounts to, in a word and a line. */
export function siteStatus(site: SiteView, automatic: boolean): { label: string; tone: string; hint: string } {
  const plan = site.plan;
  if (!site.httpProfileId && !site.mailProfileId) {
    return undecided(site) ? { label: "To decide", tone: "muted", hint: "" } : { label: "Not managed", tone: "muted", hint: site.fit?.note ?? "" };
  }
  if (site.mailcowMissing && (!plan || !plan.problems.length)) {
    return { label: "Mailcow unlinked", tone: "warn", hint: "Reconnect Mailcow or change its Mail role" };
  }
  if (!plan) return { label: "Not checked yet", tone: "muted", hint: "" };
  if (plan.problems.length) return { label: "Needs attention", tone: "bad", hint: plan.problems[0]! };
  const waits = plan.changes.filter((change) => change.waits);
  const waiting = waits.length;
  if (waiting) return { label: "Waits for review", tone: "warn", hint: (!plan.held && waits.find((change) => change.warning)?.warning) || `Its address is in place; ${plural(waiting, "change")} reach${waiting === 1 ? "es" : ""} further` };
  const pending = plan.changes.filter((change) => change.action !== "note").length;
  if (plan.zone && plan.zone.status !== "active") return { label: `Zone ${plan.zone.status}`, tone: "warn", hint: "Set its nameservers at the registrar" };
  if (!plan.zone && pending) return { label: "Zone to create", tone: "warn", hint: "" };
  if (pending) return { label: automatic ? `${plural(pending, "change")} to make` : plural(pending, "difference"), tone: "warn", hint: "" };
  return { label: "In sync", tone: "ok", hint: "" };
}

/** A line under a status, cut to two lines in the table; Details and the tooltip have it whole. */
function hintLine(text: string): string {
  return text ? `<span class="hint dns-clamp" title="${esc(text)}">${esc(text)}</span>` : "";
}

function typeLabel(site: SiteView): string {
  return TYPE_LABELS[site.type] ?? site.type;
}

/** The status cell both tables share: a chip, then a line only when there is something to do about it; Details names the zone. */
function statusCell(site: SiteView, automatic: boolean, status = siteStatus(site, automatic)): string {
  return `<span class="badge tone-${status.tone}">${esc(status.label)}</span>${hintLine(status.hint)}${
    site.ssl ? hintLine(site.ssl.startsWith("Waiting for DNS") ? "Certificate waits for DNS" : `Certificate: ${site.ssl}`) : ""}`;
}

function siteRow(
  site: SiteView,
  state: DnsState,
  status: ReturnType<typeof siteStatus>,
  httpNames: ReadonlyMap<string, string>,
  mailNames: ReadonlyMap<string, string>,
  httpOptions: (selected: string | null) => string,
  mailOptions: (selected: string | null) => string,
): string {
  const httpName = site.httpProfileId ? (httpNames.get(site.httpProfileId) ?? "") : "";
  const mailName = site.mailProfileId ? (mailNames.get(site.mailProfileId) ?? "") : "";
  const managed = Boolean(site.httpProfileId || site.mailProfileId);
  const runType = typeLabel(site);
  const show = [
    status.tone === "bad" || site.mailcowMissing ? "attention" : status.tone === "warn" ? "pending" : "",
    filterWord("type", runType),
    managed ? "" : undecided(site) ? "decide" : "unmanaged",
    site.redirectedBy ? "redirected" : "",
  ].filter(Boolean).join(" ");
  const domainEsc = esc(site.domain);
  const runTypeEsc = esc(runType);
  const sorts = ` data-sort-attention="${undecided(site) ? ATTENTION_RANK.info : ATTENTION_RANK[status.tone as keyof typeof ATTENTION_RANK] ?? ATTENTION_RANK.muted}" data-sort-http="${esc(httpName)}" data-sort-mail="${esc(mailName)}" data-sort-type="${runTypeEsc}"`;
  const mailWarn = site.mailcowMissing ? '<span class="badge tone-warn dns-mailcow-warn">Mailcow unlinked</span>' : "";
  const redirected = site.redirectedBy
    ? `<a class="badge tone-warn dns-redirected" href="${mountPath("redirects")}/" title="${esc(`${site.redirectedBy.source} redirects to ${site.redirectedBy.target}`)}">Redirected</a>`
    : "";
  // A DNS-only domain is removed from its Details, so it always has them.
  const details = managed || site.type === "domain";
  return `<tr data-domain="${domainEsc}" data-http-profile-id="${esc(site.httpProfileId ?? "")}" data-mail-profile-id="${esc(site.mailProfileId ?? "")}" data-show="${show}"${sorts}${site.plan?.held || site.plan?.changes.some((change) => change.waits) ? " data-waits" : ""} aria-selected="false" onclick="toggleSiteSelection(event, this)">
    <td class="site-cell">${pickBoxHtml(site.domain)}<strong>${domainEsc}</strong>${redirected}</td>
    <td class="type-cell">${runTypeEsc}</td>
    <td data-label="HTTP" class="dns-role-cell dns-http-cell"><select class="dns-role-select${site.httpProfileId ? "" : " dns-role-default"}" aria-label="HTTP role for ${domainEsc}" onchange="dnsAssignHttp(this)">${httpOptions(site.httpProfileId)}</select></td>
    <td data-label="Mail" class="dns-role-cell dns-mail-cell"><select class="dns-role-select${site.mailProfileId ? "" : " dns-role-default"}" aria-label="Mail role for ${domainEsc}" onchange="dnsAssignMail(this)">${mailOptions(site.mailProfileId)}</select>${mailWarn}</td>
    <td data-label="DNS" class="dns-status"${details ? "" : ' colspan="2"'}>${statusCell(site, state.automatic, status)}</td>${
      details ? `
    <td class="action-cell"><button class="btn" type="button" onclick="dnsShowSite('${domainEsc}')">Details</button></td>` : ""}
  </tr>`;
}

type Access = NonNullable<DnsState["connections"][number]["access"]>;

const NOTE_MAX = 200;

/** What is missing of what DNS requires, by name; nothing when the token holds all of it. */
function accessProblems(access: Access): string {
  const required = access.rows.filter((row) => !row.optional);
  const missing = required.filter((row) => row.held === "no").map((row) => row.label);
  const partial = required.filter((row) => row.held === "some").map((row) => `${row.label} (${row.detail})`);
  // Without its own read, what Cloudflare refused it is all that is known.
  const lines = access.reach === null
    ? [missing.length && `Refused by Cloudflare: ${missing.join(", ")}`]
    : [missing.length && `Missing: ${missing.join(", ")}`, partial.length && `Not on every zone: ${partial.join(", ")}`];
  const note = access.reach === null ? [`<span class="tone-warn">${esc(sentence(access.note ?? ""))}</span>`] : [];
  return [...note, ...lines.filter(Boolean).map((line) => `<span class="tone-bad">${esc(line as string)}</span>`)].join("<br>");
}

/** Cloudflare's own error text can be long and end in its own punctuation. */
function sentence(text: string): string {
  const short = text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX - 1).trimEnd()}…` : text;
  return /[.!?…]$/.test(short) ? short : `${short}.`;
}

function heldCell(row: Access["rows"][number]): string {
  if (row.held === "yes") return '<span class="tone-ok" role="img" aria-label="Held">✓</span>';
  if (row.held === "unknown") return '<span class="hint inline" role="img" aria-label="Not known">—</span>';
  if (row.optional && row.held !== "some") return '<span class="hint inline">Not added</span>';
  if (row.held === "no") return `<span class="badge tone-bad">${esc(row.detail ?? "Missing")}</span>`;
  return `<span class="badge tone-warn">${esc(row.detail ?? "Some zones")}</span>`;
}

function accessRow(row: Access["rows"][number]): string {
  return `<div class="dns-access-row" role="row" data-held="${row.held}">
      <span class="dns-access-perm" role="cell">${esc(row.label)}</span>
      <span class="dns-access-use" role="cell">${esc(row.usedFor)}</span>
      <span class="dns-access-held" role="cell">${heldCell(row)}</span></div>`;
}

/** The connection's status line opens the table of what its token holds; optional permissions follow under their own heading. */
function accessDetails(id: string, access: Access, status: string): string {
  const optional = access.rows.filter((row) => row.optional);
  const rows = access.rows.filter((row) => !row.optional).map(accessRow).join("") + (optional.length
    ? `<div class="dns-access-row dns-access-cols dns-access-section" role="row"><span role="columnheader">Optional</span><span role="columnheader">Enables</span><span></span></div>${optional.map(accessRow).join("")}`
    : "");
  const problems = accessProblems(access);
  return `<details class="dns-access-details" id="dns-access-${esc(id)}"><summary><span class="hint">${status} · <span class="dns-access-toggle">Permissions</span></span>${problems ? `<span class="dns-access-problems">${problems}</span>` : ""}</summary>
    <div class="dns-access"><div class="dns-access-grid" role="table" aria-label="Token permissions">
      <div class="dns-access-row dns-access-cols" role="row"><span role="columnheader">Permission</span><span role="columnheader">Used for</span><span role="columnheader">This token</span></div>${rows}</div>
      <p class="dns-access-foot hint"><a href="${esc(access.editUrl)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Edit in Cloudflare ↗</a></p></div></details>`;
}

function connectionRow(connection: DnsState["connections"][number]): string {
  const provider = connection.provider ?? "cloudflare";
  const badge = `<span class="badge dns-provider-badge">${esc(PROVIDER_LABELS[provider])}</span>`;
  const status = connection.active ? '<span class="tone-ok">Active</span>' : `<span class="tone-bad">${esc(connection.status === "unchecked" ? "Not checked" : "Not working")}</span>`;
  if (provider === "powerdns") {
    const meta = [
      connection.url,
      connection.serverId && connection.serverId !== "localhost" ? `server ${connection.serverId}` : "",
      connection.defaultTtl ? `default TTL ${connection.defaultTtl}s` : "",
      connection.createZones ? "creates zones" : "",
    ].filter(Boolean).join(" · ");
    const line = `${esc(plural(connection.zones, "zone"))} · ${status}${connection.error ? ` · ${esc(connection.error)}` : ""}`;
    return `<div class="dns-setting-row dns-connection-row" data-connection="${esc(connection.id)}">
      <div class="dns-setting-main">
        <div class="dns-connection-title"><strong>${esc(connection.label)}</strong>${badge}</div>
        ${meta ? `<span class="hint">${esc(meta)}</span>` : ""}
        <span class="hint">${line}</span>
      </div>
      <div class="actions">
        <button class="btn" type="button" onclick="dnsEditConnection('${esc(connection.id)}')">Edit</button>
        <button class="btn btn-danger" type="button" onclick="dnsRemoveConnection('${esc(connection.id)}')">Remove</button>
      </div>
    </div>`;
  }
  const titleHtml = `<div class="dns-connection-title"><strong>${esc(connection.label)}</strong>${badge}</div>`;
  return cloudflareConnectionRowHtml(connection, {
    prefix: "dns",
    onEdit: "dnsEditConnection",
    onRemove: "dnsRemoveConnection",
    titleHtml,
    renderAccess: accessDetails,
  });
}

function address(value: string, detected: string | null, placeholder: string): string {
  const name = `<span class="mono">${esc(placeholder)}</span>`;
  if (value) return `${name} ${esc(value)}`;
  if (detected) return `${name} ${esc(detected)} <span class="hint inline">detected</span>`;
  return `${name} <span class="tone-warn">${detected === null ? "not detected" : "none"}</span>`;
}

/** Where a site's missing zone is created; shown only when connections span multiple accounts or a saved choice went missing. */
function newZonesRow(state: DnsState): string {
  const chosen = state.createIn && state.accounts.find((account) => account.connectionId === state.createIn!.connectionId && account.accountId === state.createIn!.accountId);
  if (state.accounts.length <= 1 && !(state.createIn && !chosen)) return "";
  const value = `<select id="dns-zone-account" aria-label="Account for new zones" onchange="dnsSetZoneAccount(this)">
        <option value=""${chosen ? "" : " selected"}>${chosen ? "Not chosen" : "Choose an account"}</option>${state.accounts.map((account) => {
          const key = `${account.connectionId}/${account.accountId}`;
          return `<option value="${esc(key)}"${chosen === account ? " selected" : ""}>${esc(account.label)}</option>`;
        }).join("")}</select>`;
  return `<div class="dns-setting-row"><div class="dns-setting-main"><strong>New zones</strong>
        <span class="hint">Account or server where missing zones are created.</span></div>
        <div class="dns-setting-control">${value}</div></div>`;
}

function connectionsCard(state: DnsState): string {
  const rows = state.connections.map(connectionRow).join("");
  return `<div class="card" id="dns-connection"><div class="card-header"><div><h2>DNS connections</h2>
      <p class="hint">Cloudflare connections are shared with Firewall. A site uses the longest matching zone across connected providers.</p></div>
      <div class="actions dns-connection-actions">
        <button class="btn" type="button" onclick="dnsEditConnection('', 'cloudflare')">Add Cloudflare</button>
        <button class="btn" type="button" onclick="dnsEditConnection('', 'powerdns')">Add PowerDNS</button>
      </div></div>
    <div class="dns-setting-list">${rows}${newZonesRow(state)}</div></div>`;
}

function providerName(state: DnsState): string {
  const cloudflare = state.connections.some((connection) => connection.provider === "cloudflare");
  const powerDns = state.connections.some((connection) => connection.provider === "powerdns");
  return cloudflare && !powerDns ? "Cloudflare" : powerDns && !cloudflare ? "PowerDNS" : "your DNS provider";
}

function syncModeCard(state: DnsState): string {
  const provider = providerName(state);
  const mailcow = state.mailcow.linked;
  return `<div class="card split-card" id="dns-mode"><div><h2>Sync records to ${provider}</h2>
      <p class="hint">${state.automatic
        ? mailcow
          ? `On. One way, from your profiles to ${provider} and Mailcow: each assigned site is kept matching, and missing zones are created where enabled.`
          : `On. One way, from your profiles: assigned sites' records go to ${provider} and are kept matching, creating missing zones where enabled.`
        : `Ask first. DNS compares your profiles with ${provider}${mailcow ? " and Mailcow" : ""} and shows what would change, applying none of it until this is on.`}</p></div>
      <button class="btn${state.automatic ? "" : " btn-primary"}" type="button" onclick="dnsSetAutomatic(${state.automatic ? "false" : "true"})">${state.automatic ? "Switch to Ask first" : "Review and turn on Automatic"}</button></div>`;
}

function serverAddressesCard(state: DnsState): string {
  const { server } = state;
  return `<div class="card split-card" id="dns-server"><div class="dns-setting-main"><h2>Server addresses</h2>
      ${address(server.ipv4, server.detected.ipv4, "{ipv4}")}<br>${address(server.ipv6, server.detected.ipv6, "{ipv6}")}</div>
      <button class="btn" type="button" onclick="dnsEditServer()">Edit</button></div>`;
}

/**
 * Dedicated Mailcow tab panel. While Mailcow is unlinked, renders only a
 * focused Connect Mailcow card with zero settings forms below it. If sites or
 * redirects still assign Mailcow after removal, surfaces a clear warning inside
 * the card listing the affected domains.
 */
function mailcowPanel(state: DnsState, mailcowDomains: SiteView[]): string {
  const { mailcow } = state;
  if (!mailcow.linked) {
    const affected = mailcow.affectedSites;
    if (affected.length) {
      const listed = affected.slice(0, 6).map((domain) => `<code>${esc(domain)}</code>`).join(", ");
      const extra = affected.length > 6 ? ` and ${affected.length - 6} more` : "";
      const singular = affected.length === 1;
      return `<div class="card dns-mailcow-connect dns-mailcow-warn-card" id="dns-mailcow">
        <h2>Reconnect Mailcow</h2>
        <p role="alert"><strong>${esc(plural(affected.length, "domain"))} still ${singular ? "assigns" : "assign"} Mailcow as ${singular ? "its" : "their"} Mail role:</strong>
          ${listed}${extra}.</p>
        <p class="hint">Sync for ${singular ? "this domain" : "these domains"} is paused until you reconnect Mailcow or change ${singular ? "its" : "their"} Mail role. Existing DNS records and Mailcow domains were left untouched.</p>
        <div class="actions">
          <button class="btn btn-primary" type="button" onclick="dnsEditMailcow()">Reconnect Mailcow</button>
        </div>
      </div>`;
    }
    return `<div class="card dns-mailcow-connect" id="dns-mailcow">
      <h2>Connect Mailcow</h2>
      <p class="hint">Link a Mailcow server to add domains, manage DKIM keys, and grant a shared mailbox sender permission for any domain assigned Mailcow as its Mail role.</p>
      <div class="actions">
        <button class="btn btn-primary" type="button" onclick="dnsEditMailcow()">Connect Mailcow</button>
      </div>
    </div>`;
  }

  const dkim = mailcow.dkimSource
    ? `Shares the DKIM key of ${mailcow.dkimSource}`
    : `Generates a ${mailcow.dkimBits}-bit key with selector ${mailcow.dkimSelector}`;
  const hasMailcowProfile = state.profiles.some((profile) => profile.role === "mail" && profile.mailcow);
  const rows = mailcowDomains.map((site) => {
    const mailProfile = state.profiles.find((candidate) => candidate.role === "mail" && candidate.id === site.mailProfileId);
    const domain = esc(site.domain);
    return `<tr data-mailcow-domain="${domain}">
      <td class="site-cell"><strong>${domain}</strong></td>
      <td data-label="HTTP" class="dns-mailcow-http">${site.httpProfileId ? esc(state.profiles.find((candidate) => candidate.id === site.httpProfileId)?.name ?? "") : `<span class="tone-muted">${HTTP_NONE}</span>`}</td>
      <td data-label="Mail">${mailProfile ? esc(mailProfile.name) : `<span class="tone-muted">${MAIL_NONE}</span>`}</td>
      <td data-label="DNS" class="dns-status">${statusCell(site, state.automatic)}</td>
      <td class="action-cell"><button class="btn" type="button" onclick="dnsShowSite('${domain}')">Details</button></td>
    </tr>`;
  }).join("");

  return `<div class="card" id="dns-mailcow">
      <div class="card-header">
        <div>
          <div class="dns-mailcow-head"><h2>Mailcow</h2><span class="badge tone-ok">Connected</span></div>
          <p class="hint">Provisions mail domains, DKIM keys, and shared mailbox permissions for any domain with a Mailcow Mail role.</p>
        </div>
        <div class="actions">
          <button class="btn" type="button" onclick="dnsEditMailcow()">Edit</button>
          <button class="btn btn-danger" type="button" onclick="dnsRemoveMailcow()">Remove</button>
        </div>
      </div>
      <div class="dns-setting-list">
        <div class="dns-setting-row">
          <div class="dns-setting-main"><strong>Mail host</strong><span class="hint">Used for <span class="mono">{mailcow.host}</span> and API calls.</span></div>
          <div class="dns-setting-control dns-mailcow-value"><strong>${esc(mailcow.host)}</strong><span class="hint">${esc(mailcow.url)}</span></div>
        </div>
        <div class="dns-setting-row">
          <div class="dns-setting-main"><strong>DKIM policy</strong><span class="hint">A domain that already has a key in Mailcow keeps it.</span></div>
          <div class="dns-setting-control dns-mailcow-value">${esc(dkim)}</div>
        </div>
        <div class="dns-setting-row">
          <div class="dns-setting-main"><strong>Shared mailbox</strong><span class="hint">Optional mailbox allowed to send as every Mailcow domain.</span></div>
          <div class="dns-setting-control dns-mailcow-value">${mailcow.sharedMailbox ? esc(mailcow.sharedMailbox) : '<span class="tone-muted">Not configured</span>'}</div>
        </div>
      </div>
    </div>
    <div class="card card-table">
      <div class="card-header">
        <h2>Domains using Mailcow</h2>
        ${hasMailcowProfile ? "" : '<button class="btn" type="button" onclick="dnsEditProfile(\'\', \'mail\')">New Mail profile</button>'}
      </div>
      ${mailcowDomains.length
        ? `<div class="table-scroll"><table class="fleet-table dns-mailcow-table"><thead><tr>
            <th>Domain</th><th>HTTP</th><th>Mail</th><th>DNS</th><th class="action-cell"></th>
          </tr></thead><tbody>${rows}</tbody></table></div>`
        : '<div class="empty">No domains use Mailcow yet. Choose Mailcow under Mail in Sites, adding a domain there first if it has no site.</div>'}
    </div>`;
}

const PANEL_SETTINGS_URL = "/admin/settings";

/** A name for CloudPanel itself, pointed here and proxied on Cloudflare once CloudPanel has its certificate. */
function panelHostCard(state: DnsState): string {
  const host = state.panelHost;
  const hasCloudflare = state.connections.some((connection) => connection.provider === "cloudflare");
  const hasPowerDns = state.connections.some((connection) => connection.provider === "powerdns");
  const zones = state.zones.length
    ? `<datalist id="dns-zone-list">${state.zones.map((zone) => `<option value="${esc(zone)}"></option>`).join("")}</datalist>`
    : "";
  const adoptLabel = hasCloudflare && !hasPowerDns ? "Manage in Cloudflare" : "Manage in DNS";
  const adopt = !host && state.customDomain
    ? `<div class="notice dns-adopt-bar"><span>CloudPanel already uses <strong>${esc(state.customDomain.name)}</strong>${state.customDomain.issued ? " with a valid certificate" : ""}.</span>
        <button class="btn" type="button" onclick="dnsAdoptPanelHost('${esc(state.customDomain.name)}')">${adoptLabel}</button></div>`
    : "";
  const form = `<form class="dns-panel-host-form" onsubmit="dnsSavePanelHost(event)">
      <input id="dns-panel-host-name" name="name" aria-label="CloudPanel's domain" autocomplete="off" spellcheck="false" placeholder="k7m2p9x4.example.com"${zones ? ' list="dns-zone-list"' : ""} value="${esc(host?.name ?? "")}">${zones}
      <button class="btn" type="button" onclick="dnsRandomPanelHost()">Random</button>
      <button class="btn" type="submit">${host ? "Change" : "Save"}</button>
      ${host ? '<button class="btn btn-danger" type="button" onclick="dnsRemovePanelHost()">Remove</button>' : ""}</form>`;
  let body = "";
  if (host) {
    const planProblems = host.plan?.problems ?? [];
    const hasProblems = Boolean(host.problem || planProblems.length);
    const status = host.problem
      ? { label: "Needs attention", tone: "bad", hint: host.problem }
      : siteStatus({ domain: host.name, type: "panel", httpRole: "site", httpProfileId: "panel-hostname", mailProfileId: null, plan: host.plan, ssl: null }, state.automatic);
    const pending = host.plan?.changes.filter((change) => change.action !== "note") ?? [];
    // This card has no Details, so it names the zone, connection and wildcard itself.
    const zone = host.plan?.zone;
    const managedBy = zone ? `${(!pending.length && host.plan?.wildcard) || zone.name}${state.connections.length > 1 ? ` · ${zone.connection}` : ""}` : "";
    const line = status.hint || managedBy;
    const settings = `<a href="${PANEL_SETTINGS_URL}">Admin → Settings → Custom Domain</a>`;
    const custom = host.customDomain;
    const isPowerDns = host.plan?.zone ? host.plan.zone.provider === "powerdns" : !hasCloudflare;
    const waiting = `Waiting for CloudPanel's certificate${!isPowerDns && state.automatic ? ", then DNS proxies the name" : ""}. With port 80 closed, it never comes.`;
    const next = hasProblems ? ""
      : isPowerDns && custom?.name === host.name && custom.issued && !pending.length && host.plan
        ? `CloudPanel's custom domain, pointed directly at this server${host.plan.wildcard ? ` via ${esc(host.plan.wildcard)}` : ""}.`
      : isPowerDns && custom?.name === host.name && !custom.issued
        ? waiting
      : !isPowerDns && host.proxied && !pending.length && host.plan ? `CloudPanel's custom domain, proxied through Cloudflare${host.plan.wildcard ? ` via ${esc(host.plan.wildcard)}` : ""}. The zone's Full SSL rule keeps Let's Encrypt renewals working.`
      : !isPowerDns && !host.proxied && custom?.name === host.name
        ? host.plan?.proxied === "tunnel" ? "Proxied, but CloudPanel has no valid certificate."
          : host.plan?.proxied ? `Proxied, but CloudPanel has no valid certificate. If port 80 is open, save the name again under ${settings}: the proxy then stays off until the certificate comes.`
          : waiting
      : pending.length || !host.plan ? (state.automatic ? (pending.length ? "The next check writes these, within 15 minutes." : "") : "DNS asks first, so the record is written once you turn on Automatic.")
      : isPowerDns
        ? `Next: enter ${esc(host.name)} under ${settings} in CloudPanel.${custom ? ` CloudPanel's custom domain is ${esc(custom.name)} now.` : ""}`
        : `Next: enter ${esc(host.name)} under ${settings} in CloudPanel. DNS proxies it through Cloudflare once CloudPanel has its certificate.${custom ? ` CloudPanel's custom domain is ${esc(custom.name)} now.` : ""}`;
    // Show extra problems only past the first, which is already in the badge hint.
    const extraProblems = host.problem ? planProblems : planProblems.slice(1);
    body = `<div class="dns-panel-host-status"><span class="badge tone-${status.tone}">${esc(status.label)}</span>${line ? `<span class="hint">${esc(line)}</span>` : ""}</div>
      ${host.plan?.wildcardBlocked && !hasProblems ? `<p class="hint dns-wildcard-note">${esc(host.plan.wildcardBlocked)}.</p>` : ""}
      ${pending.length && !hasProblems ? `<ul class="dns-panel-host-changes">${pending.map((change) =>
        `<li><span class="badge dns-${esc(change.action)}">${esc(LOG_LABELS[change.action] ?? change.action)}</span> <strong>${esc(change.subject)}</strong> <span class="hint">${esc(change.detail)}</span></li>`).join("")}</ul>` : ""}
      ${extraProblems.length ? `<ul class="dns-panel-host-changes">${extraProblems.map((problem) => `<li class="tone-bad">${esc(problem)}</li>`).join("")}</ul>` : ""}
      ${next ? `<p class="dns-panel-host-next">${next}</p>` : ""}`;
  }
  return `<div class="card" id="dns-panel-host"><div class="card-header"><div><h2>CloudPanel's domain</h2>
      <p class="hint">${hasCloudflare
        ? "Points a hard-to-guess name at this server so CloudPanel can get a certificate for it, then proxies it through Cloudflare. A wildcard record in the zone can cover it instead."
        : "Points a hard-to-guess name at this server so CloudPanel can get a certificate for it. A wildcard record in the zone can cover it instead."}</p></div></div>
    <div class="dns-panel-host-body">${adopt}${form}${body}</div></div>`;
}

/** Until a DNS provider is connected: the three steps that make a new site publish itself. */
function setupCard(state: DnsState): string {
  if (state.connections.length) return "";
  const httpProfiles = state.profiles.filter((profile) => profile.role === "http");
  const fallback = httpProfiles.find((profile) => profile.id === state.defaultHttpProfileId);
  const step = (done: boolean, title: string, hint: string, control: string): string =>
    `<li class="${done ? "done" : ""}"><div><strong>${title}</strong><span class="hint">${hint}</span></div><div class="dns-step-control">${control}</div></li>`;
  return `<div class="card dns-setup" id="dns-connection"><h2>Set up DNS</h2><ol class="dns-checklist">
    ${step(false, "Connect a DNS provider", "Connect Cloudflare (shared with Firewall) or a PowerDNS Authoritative API v1 server.",
      '<div class="actions dns-setup-actions"><button class="btn btn-primary" type="button" onclick="dnsEditConnection(\'\', \'cloudflare\')">Connect Cloudflare</button><button class="btn" type="button" onclick="dnsEditConnection(\'\', \'powerdns\')">Connect PowerDNS</button></div>')}
    ${step(Boolean(fallback), "Choose the HTTP profile for new sites", "A new site gets its records seconds after CloudPanel creates it. Of the sites already here, DNS takes over only those whose records match a profile, and changes none.",
      `<select id="dns-setup-default" aria-label="HTTP profile for new sites" onchange="dnsSetDefault('http', this)">${profileOptions(httpProfiles, state.defaultHttpProfileId, HTTP_NONE)}</select>`)}
    ${step(state.automatic, "Turn on Automatic", "Until then DNS previews changes and writes nothing.",
      state.automatic ? '<span class="tone-ok">On</span>' : '<span class="hint">After connecting</span>')}
  </ol></div>`;
}

/** Shown on the Sites tab while DNS asks first. */
function modeBar(state: DnsState): string {
  if (state.automatic || !state.connections.length) return "";
  const plans = state.sites.flatMap((site) => site.plan ? [site.plan] : []);
  const changes = plans.flatMap((plan) => plan.changes.filter((change) => change.action !== "note"));
  const zones = new Set(changes.filter((change) => change.subject.endsWith(" zone")).map((change) => change.detail.split(" ")[0])).size;
  const busy = plans.filter((plan) => plan.changes.some((change) => change.action !== "note")).length;
  const waiting = changes.length
    ? ` ${plural(changes.length - zones, "change")}${zones ? ` and ${plural(zones, "new zone")}` : ""} across ${plural(busy, "site")} are waiting.`
    : "";
  const managed = state.sites.some((site) => site.httpProfileId || site.mailProfileId);
  return `<div class="notice dns-quiet dns-mode-bar" id="dns-mode-banner"><span><strong>Ask first.</strong> DNS previews differences and writes nothing until Automatic is on.${waiting}</span>
    <button class="btn${managed ? " btn-primary" : ""}" type="button" onclick="dnsSetAutomatic(true)">Review and turn on Automatic</button></div>`;
}

/** After DNS took over sites whose records already matched. */
function takenNotice(state: DnsState): string {
  if (!state.taken) return "";
  return `<div class="notice dns-quiet dns-taken"><div><strong>DNS took over ${plural(state.taken.sites, "site")}.</strong> Their records already matched, so nothing in ${providerName(state)} changed.
      <span class="hint">${state.automatic ? "DNS now puts back later edits to these records." : "Once DNS is Automatic, it puts back later edits to these records."}</span></div>
      <div class="actions"><button class="btn" type="button" onclick="dnsPost('/api/takeover/undo', {})">Undo</button><button class="btn" type="button" onclick="dnsPost('/api/takeover/dismiss', {})">Dismiss</button></div></div>`;
}

const DECIDE_VERBS: Record<string, string> = { create: "Adds", update: "Changes", delete: "Removes", note: "Note" };

/** What the profile would write, with `{domain}` for each site's own name. */
function decideChanges(site: SiteView): string {
  const text = (value: string) => esc(withoutDomain(value, site.domain).replaceAll(" · ", ", "));
  return `<dl class="dns-decide-changes">${site.fit!.changes.map((change) => `<div><dt>${DECIDE_VERBS[change.action] ?? change.action}</dt>
    <dd><span>${text(change.subject)}</span> <span class="hint">${text(change.before ? `${change.before} to ${change.detail}` : change.detail)}</span>${
      change.warning ? `<span class="tone-warn">${text(change.warning)}</span>` : ""}</dd></div>`).join("")}</dl>`;
}

/** One decision for every site that differs in the same way; picking some of its sites narrows it to them. */
function decideCard(state: DnsState): string {
  const groups = new Map<string, SiteView[]>();
  for (const site of state.sites) {
    if (!undecided(site)) continue;
    const key = decisionKey(site.fit!, site.domain);
    groups.set(key, [...groups.get(key) ?? [], site]);
  }
  if (!groups.size) return "";
  const names = new Map(state.profiles.map((profile) => [profile.id, profile.name]));
  const ordered = [...groups].sort(([, a], [, b]) =>
    Number(b[0]!.fit!.state === "match") - Number(a[0]!.fit!.state === "match") || b.length - a.length || compareNatural(a[0]!.domain, b[0]!.domain));
  const total = ordered.reduce((count, [, sites]) => count + sites.length, 0);
  const unchanged = `Nothing in ${providerName(state)} changes.`;
  return `<div class="card card-table dns-decide"><div class="pick-head"><h2>To decide <span class="hint">${total}</span></h2></div>
    ${ordered.map(([key, sites]) => {
      const [first] = sites as [SiteView];
      const fit = first.fit!;
      const match = fit.state === "match";
      const count = fit.changes.filter((change) => change.action !== "note").length;
      const only = (action: string) => fit.changes.every((change) => change.action === action);
      const verb = only("create") ? "Adds" : only("delete") ? "Removes" : "Changes";
      const listed = sites.slice(0, 2).map((site) => site.domain).join(", ") + (sites.length > 2 ? ` and ${sites.length - 2} more` : "");
      const profiles = [fit.http, fit.mail].flatMap((id) => id ? [names.get(id) ?? id] : []).join(" and ");
      const scope = `For all ${sites.length} sites. Click a site to decide only for it.`;
      return `<details class="dns-group" name="dns-group" data-key="${key}" data-domains="${esc(JSON.stringify(sites.map((site) => site.domain)))}" data-http="${esc(fit.http ?? "")}" data-mail="${esc(fit.mail ?? "")}">
        <summary><span class="dns-group-title"><strong>${esc(fit.title)}</strong><span class="hint">${esc(listed)}</span></span><span class="dns-group-count">${plural(sites.length, "site")}</span></summary>
        <div class="dns-group-body">${match ? "" : decideChanges(first)}
          <div class="dns-choices">
            <button class="btn" type="button" onclick="dnsDecide(this, 'use')">Use ${esc(profiles)}</button><span class="hint">${match ? unchanged
              : `${verb} ${plural(count, "record")}${sites.length > 1 ? "<span data-each> for each site</span>" : ""}${state.automatic ? ", after a review" : " once DNS is Automatic"}.`}</span>
            ${match || fit.mailcowOnly ? "" : `<button class="btn" type="button" onclick="dnsDecide(this, 'keep')">Keep as they are</button><span class="hint">Saves their records as a new profile. ${unchanged}</span>`}
            <button class="btn" type="button" onclick="dnsDecide(this, 'leave')">Leave unmanaged</button><span class="hint">DNS does not touch them.</span>
          </div>
          ${sites.length > 1 ? `<p class="hint dns-scope" role="status" data-all="${scope}">${scope}</p>
          <ul class="pick-list">${sites.map((site) => `<li><label><input class="visually-hidden" type="checkbox" autocomplete="off" value="${esc(site.domain)}" onchange="dnsPaintGroup(this.closest('details'))">${esc(site.domain)}</label></li>`).join("")}</ul>` : ""}
        </div></details>`;
    }).join("")}</div>`;
}

const LOG_LABELS: Record<string, string> = { create: "Create", update: "Update", delete: "Delete" };

export function dashboardView(state: DnsState): string {
  return `<div id="dns-root">${dashboardContent(state)}</div>${DIALOGS}`;
}

function connectionAttention(state: DnsState): "bad" | "warn" | undefined {
  if (state.panelHost?.problem || state.panelHost?.plan?.problems.length) return "bad";
  return cloudflareConnectionAttention(state.connections);
}

/** Everything a change can alter, repainted in place from the action's reply. */
export function dashboardContent(state: DnsState, now = Date.now()): string {
  const data = JSON.stringify(state).replaceAll("<", "\\u003c");
  const plain = state.sites;
  const httpProfiles = state.profiles.filter((profile) => profile.role === "http");
  const mailProfiles = state.profiles.filter((profile) => profile.role === "mail");
  const mailcowProfileIds = new Set(mailProfiles.filter((profile) => profile.mailcow).map((profile) => profile.id));
  const mailcowDomains = state.sites.filter((site) => site.mailProfileId && mailcowProfileIds.has(site.mailProfileId));
  const hasCloudflare = state.connections.some((connection) => connection.provider === "cloudflare");
  const hasPowerDns = state.connections.some((connection) => connection.provider === "powerdns");
  const waiting = state.waitUntil > now
    ? `<div class="notice">A DNS provider or Mailcow asked this server to wait until ${waitClock(state.waitUntil)} UTC. Checks resume after that.</div>` : "";
  const pageAction = state.connections.length
    ? '<div class="page-actions"><button class="btn" type="button" onclick="dnsCheck(this)">Check now</button></div>'
    : "";
  const heading = `<script type="application/json" id="dns-state">${data}</script>
    <div class="page-heading"><div><h1>DNS</h1>
      <p>Keep each domain's HTTP and Mail DNS roles in sync.</p></div>${pageAction}</div>`;

  // Before any DNS provider is connected, replace the workspace tables and forms with the focused first-run flow.
  if (!state.connections.length) {
    return `${heading}${waiting}${setupCard(state)}`;
  }

  const httpNames = new Map(httpProfiles.map((profile) => [profile.id, profile.name]));
  const mailNames = new Map(mailProfiles.map((profile) => [profile.id, profile.name]));
  const httpOptions = cachedProfileOptions(httpProfiles, HTTP_NONE);
  const mailOptions = cachedProfileOptions(mailProfiles, MAIL_NONE);
  const statuses = new Map<string, ReturnType<typeof siteStatus>>();
  let sitesHasBad = false;
  let sitesHasWarn = false;
  const httpRows = httpProfiles.map((profile) => httpProfileRow(profile)).join("");
  const mailRows = mailProfiles.map((profile) => mailProfileRow(profile, state.mailcow.linked)).join("");
  const sites = plain.map((site) => {
    const status = siteStatus(site, state.automatic);
    statuses.set(site.domain, status);
    if (status.tone === "bad") sitesHasBad = true;
    else if (status.tone === "warn") sitesHasWarn = true;
    return siteRow(site, state, status, httpNames, mailNames, httpOptions, mailOptions);
  }).join("");
  const noMatch = state.checkedAt && plain.length && !plain.some((site) => site.httpProfileId || site.mailProfileId || undecided(site)) ? "No site's records match a profile. " : "";
  const checked = `<div class="card-footer"><span class="hint">${noMatch}${esc(checkedAgo(state.checkedAt, now))}. Drift is checked every 15 minutes.</span></div>`;
  const orphans = state.orphans.length ? `<div class="card card-table"><div class="card-header"><div><h2>Records of deleted sites</h2>
      <p class="hint">These sites are gone from CloudPanel. Their records stay in ${providerName(state)} until you remove them.</p></div></div>
      <div class="table-scroll"><table class="fleet-table dns-orphan-table"><tbody>${state.orphans.map((orphan) => `<tr>
        <td class="site-cell"><strong>${esc(orphan.domain)}</strong><span class="hint">${esc(plural(orphan.records, "record"))} in ${esc(orphan.zone)}</span></td>
        <td data-label="Actions" class="action-cell"><div class="actions">
          <button class="btn" type="button" onclick="dnsForget('${esc(orphan.domain)}')">Keep</button>
          <button class="btn btn-danger" type="button" onclick="dnsRemoveRecords('${esc(orphan.domain)}')">Remove records</button>
        </div></td></tr>`).join("")}</tbody></table></div></div>` : "";

  const sitesPanel = `${waiting}${modeBar(state)}${takenNotice(state)}${orphans}${decideCard(state)}
    <div class="card card-table dns-site-card">
    ${plain.length ? `${pickHeadHtml({
        title: "Sites", count: plain.length, idle: ADD_DOMAIN,
        actions: `<select id="bulk-http" aria-label="HTTP role for selected sites" onchange="dnsReadyToAssign()"><option value="" selected>HTTP: keep</option><option value="-">HTTP: ${HTTP_NONE}</option>${httpProfiles
            .map((profile) => `<option value="${esc(profile.id)}">HTTP: ${esc(profile.name)}</option>`).join("")}</select>
          <select id="bulk-mail" aria-label="Mail role for selected sites" onchange="dnsReadyToAssign()"><option value="" selected>Mail: keep</option><option value="-">Mail: ${MAIL_NONE}</option>${mailProfiles
            .map((profile) => `<option value="${esc(profile.id)}">Mail: ${esc(profile.name)}</option>`).join("")}</select>
          <button class="btn btn-primary" id="assign-selected" type="button" disabled onclick="dnsAssignSelected()">Assign</button>`,
      })}
      ${fleetFilterHtml({
        count: plain.length,
        filters: [
          { value: "attention", label: "Needs attention" }, { value: "pending", label: "Changes waiting" }, { value: "unmanaged", label: "Not managed" },
          ...plain.some(undecided) ? [{ value: "decide", label: "To decide" }] : [],
          ...plain.some((site) => site.redirectedBy) ? [{ value: "redirected", label: "Redirected" }] : [],
          ...valueFilters("Type", "type", plain.map(typeLabel)),
        ],
        summary: plural(plain.length, "domain"),
      })}
      <div class="table-scroll"><table class="fleet-table dns-site-table"><thead><tr>
        <th data-sort="domain">Site</th><th data-sort="type">Runs</th><th data-sort="http">HTTP</th><th data-sort="mail">Mail</th><th data-sort="attention">DNS</th><th class="action-cell"></th>
      </tr></thead><tbody>${sites}</tbody></table></div>
      ${FLEET_FOOTER_HTML}
      ${checked}`
      : `<div class="card-header"><h2>Sites</h2>${ADD_DOMAIN}</div><div class="empty">CloudPanel has no sites yet. Add a domain to manage its DNS without one.</div>${checked}`}
    </div>`;

  const edgeHint = hasCloudflare
    ? state.firewallEnabled
      ? ` Zone-wide Cloudflare SSL/TLS, Always HTTPS, and WAF rules live in <a href="${mountPath("firewall")}/#fw-edge-card">Firewall's Cloudflare edge tab</a>.`
      : " Zone-wide Cloudflare SSL/TLS, Always HTTPS, and WAF rules live in the Firewall addon."
    : "";
  const profilesPanel = `<div class="card card-table"><div class="card-header"><div><h2>HTTP profiles</h2>
      <p class="hint">The web records a domain gets. A domain set to DNS-only gets none.${edgeHint}</p></div>
      <div class="dns-profile-tools">
        <div class="dns-default-field"><label class="hint" for="dns-default-http">New sites HTTP</label>
          <select id="dns-default-http" onchange="dnsSetDefault('http', this)">${profileOptions(httpProfiles, state.defaultHttpProfileId, HTTP_NONE)}</select></div>
        <button class="btn btn-primary" type="button" onclick="dnsEditProfile('', 'http')">New HTTP profile</button></div></div>
      ${httpRows ? `<div class="table-scroll"><table class="fleet-table dns-profile-table"><thead><tr><th>Profile</th><th>Records</th><th class="numeric">Domains</th><th class="action-cell">Actions</th></tr></thead><tbody>${httpRows}</tbody></table></div>`
        : '<div class="empty">No HTTP profiles yet. Create one from the Web preset.</div>'}
    </div>
    <div class="card card-table"><div class="card-header"><div><h2>Mail profiles</h2>
      <p class="hint">Mail and custom record templates you can combine with any HTTP role.</p></div>
      <div class="dns-profile-tools">
        <div class="dns-default-field"><label class="hint" for="dns-default-mail">New sites Mail</label>
          <select id="dns-default-mail" onchange="dnsSetDefault('mail', this)">${profileOptions(mailProfiles, state.defaultMailProfileId, MAIL_NONE)}</select></div>
        <button class="btn" type="button" onclick="dnsEditProfile('', 'mail')">New Mail profile</button></div></div>
      ${mailRows ? `<div class="table-scroll"><table class="fleet-table dns-profile-table"><thead><tr><th>Profile</th><th>Records</th><th class="numeric">Domains</th><th class="action-cell">Actions</th></tr></thead><tbody>${mailRows}</tbody></table></div>`
        : '<div class="empty">No Mail profiles yet. Create one from Google Workspace, DMARC, or your own record templates.</div>'}
    </div>`;

  const accessCard = `<div class="card split-card">
    <div>
      <h2>Delegated site access</h2>
      <p class="hint">Grant Site Managers or Users Read or Site Write access to the per-site DNS tab and SSL card for their own sites.</p>
    </div>
    <a class="btn" href="/addons/access">Manage access</a>
  </div>`;

  const settingsPanel = `${connectionsCard(state)}${syncModeCard(state)}${panelHostCard(state)}${serverAddressesCard(state)}${accessCard}`;

  const logPanel = changeLogCardHtml(
    "dns",
    "Record, zone and Mailcow writes, newest first.",
    state.log,
    state.automatic ? "No changes yet." : "No changes yet. DNS asks first, so it writes nothing until you turn on Automatic.",
  );

  const sitesAttention: "bad" | "warn" | undefined = sitesHasBad ? "bad" : sitesHasWarn || state.orphans.length ? "warn" : undefined;
  let mailcowHasBad = false;
  let mailcowHasWarn = false;
  for (let i = 0; i < mailcowDomains.length; i++) {
    const tone = statuses.get(mailcowDomains[i]!.domain)?.tone;
    if (tone === "bad") { mailcowHasBad = true; break; }
    if (tone === "warn") mailcowHasWarn = true;
  }
  const mailcowAttention: "bad" | "warn" | undefined = mailcowHasBad ? "bad" : mailcowHasWarn ? "warn" : undefined;
  const mailcowTab: SectionTab = {
    id: "mailcow",
    label: "Mailcow",
    ...(!state.mailcow.linked && state.mailcow.affectedSites.length
      ? { badge: { label: `${state.mailcow.affectedSites.length} affected`, tone: "warn" as const } }
      : state.mailcow.linked
        ? { count: mailcowDomains.length || undefined, attention: mailcowAttention }
        : {}),
    content: mailcowPanel(state, mailcowDomains),
  };

  const tabs: SectionTab[] = [
    { id: "sites", label: "Sites", count: plain.length, attention: sitesAttention, content: sitesPanel },
    { id: "profiles", label: "Profiles", count: state.profiles.length, content: profilesPanel },
    mailcowTab,
    { id: "settings", label: "Settings", attention: connectionAttention(state), content: settingsPanel },
    { id: "activity", label: "Activity", content: logPanel },
  ];

  return `${heading}${sectionShellHtml("dns", "DNS sections", tabs, "sites")}`;
}

const ADD_DOMAIN = '<button class="btn" type="button" onclick="dnsAddDomain()">Add domain</button>';

const field = formFieldHtml;

const actions = (save: string): string =>
  `<div class="actions dialog-actions"><button class="btn" type="button" onclick="this.closest('dialog').close()">Cancel</button><button class="btn btn-primary" type="submit">${save}</button></div>`;

const switchField = (name: string, label: string, hint: string, wrapId = ""): string =>
  `<label class="dns-switch-row"${wrapId ? ` id="${wrapId}"` : ""}><span class="switch"><input type="checkbox" name="${name}"><span></span></span><span><strong>${label}</strong>${hint ? `<span class="hint">${hint}</span>` : ""}</span></label>`;

const PLACEHOLDERS: [string, string, boolean][] = [
  ["{domain}", "the domain", false], ["{zone}", "its DNS zone", false], ["{sub}", "the part before the zone", false],
  ["{ipv4}", "this server's IPv4", false], ["{ipv6}", "this server's IPv6", false],
  ["{mailcow.host}", "the mail hostname", true], ["{mailcow.selector}", "Mailcow's DKIM selector", true], ["{mailcow.dkim}", "Mailcow's DKIM key", true],
];

/** The dialogs sit outside the repainted content, so a repaint never closes one. */
const DIALOGS = `
  <dialog id="dns-profile-dialog" class="dns-wide-dialog" aria-labelledby="dns-profile-heading"><form id="dns-profile-form" onsubmit="dnsSaveProfile(event)">
    <div class="dialog-header"><h2 id="dns-profile-heading">New profile</h2></div>
    <input type="hidden" name="id">
    <input type="hidden" name="role" value="http">
    <div class="form-grid">${field("dns-profile-name", "Name", '<input id="dns-profile-name" name="name" required maxlength="40" autocomplete="off" placeholder="Web">')}</div>
    <div class="dns-section-head"><h3>Records</h3>
      <div class="actions"><label class="dns-check"><input type="checkbox" id="dns-advanced" onchange="dnsRenderRows()"> TTL and apex only</label>
        <select id="dns-preset" aria-label="Add rows from a preset" onchange="dnsAddPreset(this)"></select>
        <button class="btn" type="button" onclick="dnsAddRow()">Add record</button></div></div>
    <div class="dns-rows-wrap"><table class="dns-rows" id="dns-rows-table"><thead><tr><th>Type</th><th>Name</th><th>Content</th><th class="dns-adv">TTL</th><th class="dns-adv">Apex only</th><th class="dns-proxy-col" id="dns-proxy-head">Proxy</th><th><span class="visually-hidden">Remove</span></th></tr></thead>
      <tbody id="dns-rows"></tbody></table></div>
    <p class="hint dns-empty-rows" id="dns-empty-rows" hidden></p>
    <p class="hint dns-mixed-note tone-warn" id="dns-dmarc-misplaced" role="status" hidden></p>
    <p class="hint dns-mixed-note" id="dns-dmarc-note" hidden>An HTTP profile adds DMARC only where a domain has none, and never changes one already published. A subdomain without its own follows its parent domain; tick Apex only to leave it so.</p>
    <p class="hint dns-mixed-note" id="dns-mixed-note" hidden>Proxy applies to Cloudflare zones only. PowerDNS zones use unproxied records and their connection's default TTL when a row is set to Auto.</p>
    <div class="dns-placeholders"><span class="hint">Placeholders, inserted where the cursor is:</span>
      ${PLACEHOLDERS.map(([token, meaning, mailcowOnly]) => `<button class="dns-chip" type="button"${mailcowOnly ? " data-mailcow-chip" : ""} title="${esc(meaning)}" onmousedown="event.preventDefault()" onclick="dnsInsert('${token}')">${token}</button>`).join("")}</div>
    <div id="dns-dmarc-section" onchange="dnsPaintDmarc()" hidden><h3 class="dns-section">${titleTipHtml("dns-dmarc", "DMARC", "It tells other mail servers what to do with mail that only claims to be from the domain. A subdomain without its own follows its parent domain. An address at another domain gets reports only if that domain allows it in its DNS. Replacing also takes over from a hosted DMARC service.")}</h3>
      <p class="hint dns-dmarc-typed" id="dns-dmarc-typed" hidden>Set by the DMARC record above.</p>
      <div id="dns-dmarc-fields">${switchField("dmarc", "Add DMARC where a domain has none", "", "dns-dmarc-on")}
        <div class="form-grid" id="dns-dmarc-grid">
          ${field("dns-dmarc-policy", "Mail that fails the check", '<select id="dns-dmarc-policy" name="dmarcPolicy"><option value="none">Is delivered, only reported (p=none)</option><option value="quarantine">Goes to spam (p=quarantine)</option><option value="reject">Is refused (p=reject)</option></select>')}
          ${field("dns-dmarc-reports", "Send reports to", '<input id="dns-dmarc-reports" name="dmarcReports" inputmode="email" autocomplete="off" spellcheck="false" placeholder="dmarc@example.com">', "Optional.")}
        </div>
        <p class="hint dns-dmarc-kept" id="dns-dmarc-kept" hidden><span></span> <button class="dns-linkbtn" type="button" onclick="dnsDmarcAsRecord()">Edit as a record</button></p></div>
      ${switchField("replaceDmarc", "Also replace DMARC that domains already have", "DNS then sets the level and report address, and puts back later edits.", "dns-dmarc-replace")}</div>
    <div id="dns-mailcow-section" hidden><h3 class="dns-section">Mailcow</h3>
    ${switchField("mailcow", "Set up each domain in Mailcow", "Adds the domain if it is missing, gives it a DKIM key, and lets the shared mailbox send as it. A Mailcow domain is never deleted.")}</div>
    ${actions("Save profile")}
  </form></dialog>
  <dialog id="dns-domain-dialog" aria-labelledby="dns-domain-heading"><form id="dns-domain-form" onsubmit="dnsSaveDomain(event)">
    <div class="dialog-header"><h2 id="dns-domain-heading">Add domain</h2></div>
    <p class="hint">A domain with no CloudPanel site, such as one that only sends mail. If a site is created at it later, the site takes it over.</p>
    <div class="form-grid">${field("dns-domain-name", "Domain", '<input id="dns-domain-name" name="domain" required autocomplete="off" spellcheck="false" placeholder="example.org">', "", true)}
      ${field("dns-domain-http", "HTTP", '<select id="dns-domain-http" name="httpProfileId"></select>')}
      ${field("dns-domain-mail", "Mail", '<select id="dns-domain-mail" name="mailProfileId"></select>')}</div>
    ${actions("Add domain")}
  </form></dialog>
  <dialog id="dns-review-dialog" class="dns-wide-dialog" aria-labelledby="dns-review-heading">
    <div class="dialog-header"><h2 id="dns-review-heading">Review</h2></div>
    <p id="dns-review-text"></p>
    <div id="dns-review-sites"></div>
    <div class="actions dialog-actions"><button class="btn" type="button" onclick="this.closest('dialog').close()">Cancel</button><button class="btn btn-primary" id="dns-review-confirm" type="button" onclick="dnsConfirm()">Confirm</button></div>
  </dialog>
  <dialog id="dns-site-dialog" aria-labelledby="dns-site-heading">
    <div class="dialog-header"><h2 id="dns-site-heading">Site</h2></div>
    <div id="dns-site-body"></div>
    <div class="actions dialog-actions"><button class="btn btn-danger dns-dialog-start" id="dns-site-remove" type="button" hidden onclick="dnsRemoveDomain(dnsSiteShown)">Remove domain</button><button class="btn" type="button" onclick="this.closest('dialog').close()">Close</button><button class="btn btn-primary" id="dns-site-apply" type="button" onclick="dnsApplySite()">Apply now</button></div>
  </dialog>
  <dialog id="dns-connection-dialog" aria-labelledby="dns-connection-heading"><form id="dns-connection-form" onsubmit="dnsSaveConnection(event)">
    <div class="dialog-header"><h2 id="dns-connection-heading">Connect DNS</h2></div>
    <input type="hidden" name="id">
    <input type="hidden" name="provider" value="cloudflare">
    <div class="dns-provider-tabs" id="dns-provider-tabs" role="tablist" aria-label="DNS provider">
      <button class="dns-provider-tab" type="button" role="tab" data-provider="cloudflare" aria-selected="true" onclick="dnsSelectProvider('cloudflare')">Cloudflare</button>
      <button class="dns-provider-tab" type="button" role="tab" data-provider="powerdns" aria-selected="false" onclick="dnsSelectProvider('powerdns')">PowerDNS</button>
    </div>
    <div id="dns-provider-cloudflare">
      ${cloudflareConnectStepsHtml({ prefix: "dns", copyFn: "copyText", clipboardIcon: CLIPBOARD, ipsHidden: false })}
    </div>
    <div id="dns-provider-powerdns" hidden>
      <div class="form-grid">
        ${field("dns-pdns-url", "API URL", '<input id="dns-pdns-url" name="url" autocomplete="off" spellcheck="false" placeholder="https://ns1.example.com or http://127.0.0.1:8081">', "HTTPS for public hosts; plain HTTP is allowed for localhost, RFC 1918, Tailscale and IPv6 ULA.")}
        ${field("dns-pdns-key", "API key", '<input id="dns-pdns-key" name="apiKey" type="password" autocomplete="new-password" spellcheck="false">', "The api-key configured on your PowerDNS Authoritative server.")}
        ${field("dns-pdns-label", "Name", '<input id="dns-pdns-label" name="pdnsLabel" maxlength="40" autocomplete="off" placeholder="Primary NS">', "Optional.")}
        ${field("dns-pdns-server", "Server ID", '<input id="dns-pdns-server" name="serverId" maxlength="64" autocomplete="off" placeholder="localhost">', "Usually localhost.")}
        ${field("dns-pdns-ttl", "Default TTL (seconds)", '<input id="dns-pdns-ttl" name="defaultTtl" type="number" min="60" max="86400" inputmode="numeric" value="300">', "Used for profile rows whose TTL is set to Auto.")}
      </div>
      <div class="dns-pdns-create-wrap">
        <label class="dns-switch-row"><span class="switch"><input type="checkbox" id="dns-pdns-create" name="createZones" onchange="dnsSyncPowerDns()"><span></span></span><span><strong>Create missing zones</strong><span class="hint">As Native zones, with the nameservers below.</span></span></label>
        <div class="form-grid" id="dns-pdns-ns-field" hidden>
          ${field("dns-pdns-ns", "Nameservers", '<textarea id="dns-pdns-ns" name="nameservers" rows="2" placeholder="ns1.example.net&#10;ns2.example.net"></textarea>', "One nameserver hostname per line.", true)}
        </div>
      </div>
    </div>
    ${actions("Connect")}
  </form></dialog>
  <dialog id="dns-mailcow-dialog" aria-labelledby="dns-mailcow-heading"><form id="dns-mailcow-form" onsubmit="dnsSaveMailcow(event)">
    <div class="dialog-header"><h2 id="dns-mailcow-heading">Connect Mailcow</h2></div>
    <div class="form-grid">
      <div class="form-field" id="dns-mailcow-relay-field" hidden><label for="dns-mailcow-relay">Fill from SMTP Relay</label>
        <select id="dns-mailcow-relay" onchange="dnsFillFromRelay()"></select>
        <div class="hint">Takes the hostname and mailbox of an SMTP Relay profile.</div></div>
      ${field("dns-mailcow-url", "Hostname", '<input id="dns-mailcow-url" name="url" required placeholder="mail.example.com" autocomplete="off" spellcheck="false">', "Mailcow's web address, and what <code>{mailcow.host}</code> is: the MX and autodiscover target.")}
      ${field("dns-mailcow-key", "API key", '<input id="dns-mailcow-key" name="key" type="password" autocomplete="new-password" spellcheck="false">', "In Mailcow, under System → Configuration → Access → Administrators → API, add a key with Read-Write Access, allowed from this server's IP only.")}
      ${field("dns-mailcow-mailbox", "Shared mailbox", '<input id="dns-mailcow-mailbox" name="sharedMailbox" type="email" autocomplete="off" placeholder="relay@example.com">', "Optional. An existing mailbox allowed to send as every domain, such as SMTP Relay's.")}
      ${field("dns-mailcow-dkim", "DKIM key", '<select id="dns-mailcow-dkim" name="dkimMode" onchange="dnsSyncDkim()"><option value="generate">A new key for each domain</option><option value="share">The key of another domain</option></select>')}
      <div class="form-field" id="dns-dkim-generate"><label for="dns-mailcow-selector">Selector and size</label>
        <div class="dns-inline"><input id="dns-mailcow-selector" name="dkimSelector" autocomplete="off" placeholder="dkim">
        <select name="dkimBits" aria-label="Key size"><option>1024</option><option selected>2048</option><option>3072</option><option>4096</option></select></div></div>
      <div class="form-field" id="dns-dkim-share" hidden><label for="dns-mailcow-source">Share the key of</label>
        <input id="dns-mailcow-source" name="dkimSource" autocomplete="off" placeholder="example.com"></div>
    </div>
    <p class="hint dns-dialog-note">A domain that already has a key in Mailcow keeps it. DNS publishes whatever key Mailcow holds.</p>
    ${actions("Connect")}
  </form></dialog>
  <dialog id="dns-server-dialog" aria-labelledby="dns-server-heading"><form id="dns-server-form" onsubmit="dnsSaveServer(event)">
    <div class="dialog-header"><h2 id="dns-server-heading">Server addresses</h2></div>
    <div class="form-grid">
      ${field("dns-server-ipv4", "IPv4", '<input id="dns-server-ipv4" name="ipv4" autocomplete="off">', "Leave empty to use the detected address.")}
      ${field("dns-server-ipv6", "IPv6", '<input id="dns-server-ipv6" name="ipv6" autocomplete="off">', "Leave empty to use the detected address. Without one, AAAA rows are left out and stale AAAA records removed.")}
    </div>
    ${actions("Save")}
  </form></dialog>`;
