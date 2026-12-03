// Site-scoped DNS view mounted inside CloudPanel's /site/<domain>/ tab strip
// and rendered standalone for ?embed=0 and /addons/access/preview.
import { esc, escJs } from "../../../lib/app-http";
import { badgeHtml, renderFragment, renderLayout, type AddonChrome, type BadgeTone } from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import type { EmbedFragment } from "../../../lib/shadow-embed";
import type { SiteContext } from "../../../lib/site-context";
import type { SiteDnsDetail, SiteDnsRecordRow, VerificationTxtRecord } from "../action";
import SITE_CSS from "./site.css" with { type: "text" };
import SITE_JS from "./site.client.js" with { type: "text" };

const BASE = mountPath("dns");
const SITE_CHROME: AddonChrome = { base: BASE, css: SITE_CSS, script: SITE_JS };

export interface SiteViewOptions {
  /** Whether the viewer can run write actions (Sync DNS, Retry SSL, TXT add/delete). */
  canWrite: boolean;
  /** Preview mode keeps the target user's exact layout while disabling every control. */
  preview?: boolean;
}

export function siteLayout(
  title: string,
  content: string,
  updateNotice?: { current: string; latest: string } | null,
  site?: SiteContext,
  admin = true,
): string {
  return renderLayout(title, content, {
    ...SITE_CHROME,
    updateNotice,
    admin,
    ...(site ? { site: { ...site, activeSlug: "dns" } } : {}),
  });
}

export function siteFragment(title: string, content: string): EmbedFragment {
  return renderFragment(title, content, SITE_CHROME);
}

export function siteViewStyle(): string {
  return SITE_CSS;
}

function recordBadge(status: SiteDnsRecordRow["status"]): string {
  if (status === "ok") return badgeHtml("In sync", "ok");
  if (status === "missing") return badgeHtml("Missing", "warn");
  if (status === "differs") return badgeHtml("Differs", "warn");
  return badgeHtml("Extra", "plain");
}

function statusTone(tone: SiteDnsDetail["status"]["tone"]): BadgeTone {
  return tone === "muted" ? "plain" : tone;
}

function nameserversBlock(zoneName: string, nameServers: string[], preview: boolean): string {
  if (!nameServers.length) return "";
  const items = nameServers.map((ns) => `<span class="dns-site-ns-item"><code>${esc(ns)}</code>${
    preview
      ? ""
      : `<button class="btn" type="button" onclick="dnsSiteCopy('${escJs(ns)}', 'Nameserver')">Copy</button>`
  }</span>`).join("");
  return `<div class="notice" role="status">
    <strong>Set nameservers for ${esc(zoneName)} at your registrar.</strong>
    DNS and Let's Encrypt SSL activate once the zone is active.
    <div class="dns-site-ns-list">${items}</div>
  </div>`;
}

function recordRow(record: SiteDnsRecordRow): string {
  const details: string[] = [];
  if (record.priority !== null) details.push(`priority ${record.priority}`);
  if (record.proxied !== undefined) details.push(record.proxied ? "proxied" : "DNS only");
  if (!record.proxied && record.ttl !== 1) details.push(`TTL ${record.ttl}`);
  const meta = details.length ? `<div class="hint">${esc(details.join(" · "))}</div>` : "";
  const current = record.current ? `<div class="hint">Published: ${esc(record.current)}</div>` : "";
  return `<tr>
    <td data-label="Type"><code>${esc(record.type)}</code></td>
    <td class="site-cell" data-label="Name"><strong>${esc(record.name)}</strong></td>
    <td class="wide-cell" data-label="Value"><div class="dns-site-value">${esc(record.content)}</div>${meta}${current}</td>
    <td data-label="Status">${recordBadge(record.status)}</td>
  </tr>`;
}

function txtRow(domain: string, record: VerificationTxtRecord, canWrite: boolean, preview: boolean, editable: boolean): string {
  const disabled = preview ? " disabled" : "";
  return `<tr>
    <td class="site-cell" data-label="Name"><strong>${esc(record.name)}</strong></td>
    <td class="wide-cell" data-label="Value"><div class="dns-site-value">${esc(record.content)}</div></td>
    <td class="action-cell" data-label="Actions">${canWrite
      ? `<button class="btn btn-danger" type="button"${disabled} onclick="dnsSiteDeleteTxt('${escJs(domain)}', '${escJs(record.id)}', '${escJs(record.name)}', this)">Delete</button>`
      : `<span class="hint">${editable ? "Read-only" : "Ask first"}</span>`}</td>
  </tr>`;
}

export function siteView(detail: SiteDnsDetail, options: SiteViewOptions): string {
  const canWrite = options.canWrite;
  const preview = options.preview === true;
  const disabled = preview ? " disabled" : "";
  const domainEsc = esc(detail.domain);
  const domainJs = escJs(detail.domain);

  const headingActions: string[] = [];
  if (canWrite && detail.connected && detail.managed && detail.automatic) {
    headingActions.push(
      `<button class="btn btn-primary" type="button"${disabled} onclick="dnsSiteSync('${domainJs}', this)">Sync DNS</button>`,
    );
  }
  if (canWrite && detail.connected && !detail.ssl.installed && detail.httpRole) {
    const retryDisabled = preview || !detail.ssl.canRetry ? " disabled" : "";
    const retryTitle = !detail.ssl.canRetry ? ` title="${esc(detail.readyReason)}"` : "";
    headingActions.push(
      `<button class="btn" type="button"${retryDisabled}${retryTitle} onclick="dnsSiteRetrySsl('${domainJs}', this)">Retry Let's Encrypt</button>`,
    );
  }

  const readBadge = !canWrite ? ` ${badgeHtml("Read-only", "plain")}` : "";
  const heading = `<div class="page-heading" data-dns-domain="${domainEsc}">
    <div>
      <h1>DNS${readBadge}</h1>
      <p>DNS status, assigned roles, SSL readiness, and verification TXT records for ${domainEsc}.</p>
    </div>
    ${headingActions.length ? `<div class="page-actions">${headingActions.join("")}</div>` : ""}
  </div>`;

  // Focused unconfigured state: no empty multi-card wall when no DNS provider is linked.
  if (!detail.connected) {
    return `${heading}
    <div class="card">
      <h2>DNS is not configured on this server</h2>
      <p class="hint">An administrator has not connected a DNS provider yet. Once connected, this tab shows ${domainEsc}'s DNS status, nameservers, and verification TXT records.</p>
    </div>`;
  }

  const problems = detail.problems.length
    ? `<div class="alert" role="alert"><strong>DNS needs attention</strong><ul class="dns-site-problems">${
      detail.problems.map((problem) => `<li>${esc(problem)}</li>`).join("")
    }</ul></div>`
    : "";

  const wildcardNotice = detail.wildcardBlocked
    ? `<div class="notice" role="status">${esc(detail.wildcardBlocked)}</div>`
    : "";

  const nameservers = detail.zone?.nameServers.length && detail.zone.status !== "active"
    ? nameserversBlock(detail.zone.name, detail.zone.nameServers, preview)
    : "";

  const activeNameservers = detail.zone?.status === "active" && detail.zone.nameServers.length
    ? `<div class="hint mono">${esc(detail.zone.nameServers.join(", "))}</div>`
    : "";

  const overviewCard = `<div class="card">
    <div class="card-header">
      <div>
        <h2>Overview</h2>
        <p class="hint">${esc(detail.status.hint || detail.readyReason)}</p>
      </div>
      ${badgeHtml(detail.status.label, statusTone(detail.status.tone))}
    </div>
    <dl class="dns-site-meta">
      <div>
        <dt>HTTP role</dt>
        <dd>${detail.httpRole ? esc(detail.httpRole) : '<span class="tone-muted">DNS-only</span>'}</dd>
      </div>
      <div>
        <dt>Mail role</dt>
        <dd>${detail.mailRole ? esc(detail.mailRole) : '<span class="tone-muted">None</span>'}</dd>
      </div>
      <div>
        <dt>DNS zone</dt>
        <dd>${detail.zone
          ? `${esc(detail.zone.name)}<div class="hint">${esc(detail.zone.provider)} · ${esc(detail.zone.status)}</div>${activeNameservers}`
          : '<span class="tone-muted">No zone connected</span>'}</dd>
      </div>
      <div>
        <dt>SSL certificate</dt>
        <dd>${badgeHtml(detail.ssl.installed ? "Installed" : "Self-signed", detail.ssl.installed ? "ok" : "warn")}<div class="hint">${esc(detail.ssl.state)}</div></dd>
      </div>
    </dl>
  </div>`;

  // If the site has no assigned DNS role and no zone yet, stop at one focused card.
  if (!detail.managed && !detail.zone) {
    return `${heading}${problems}${overviewCard}`;
  }

  const recordsCard = detail.managed || detail.records.length > 0
    ? `<div class="card card-table">
      <div class="card-header">
        <div>
          <h2>Site DNS records</h2>
          <p class="hint">${detail.wildcard
            ? `Address records are covered by ${esc(detail.wildcard)}.`
            : detail.liveRead
              ? "Live comparison against this site's assigned DNS roles."
              : "Showing cached status because the DNS provider did not answer just now."}</p>
        </div>
      </div>
      ${detail.records.length
        ? `<div class="table-scroll"><table class="fleet-table">
          <thead><tr><th scope="col">Type</th><th scope="col">Name</th><th scope="col">Value</th><th scope="col">Status</th></tr></thead>
          <tbody>${detail.records.map(recordRow).join("")}</tbody>
        </table></div>`
        : '<div class="empty">No explicit DNS records are required for this site right now.</div>'}
    </div>`
    : "";

  // Verification TXT changes are DNS writes, so Ask first holds them for an administrator too.
  const txtWrite = canWrite && detail.automatic;
  const txtForm = txtWrite
    ? `<form class="dns-site-txt-form" onsubmit="dnsSiteAddTxt(event, '${domainJs}')">
      <div class="form-field">
        <label for="dns-txt-name">Record name</label>
        <input id="dns-txt-name" name="name" type="text" autocomplete="off" spellcheck="false" placeholder="@ or _verification"${disabled}>
      </div>
      <div class="form-field">
        <label for="dns-txt-content">TXT value</label>
        <input id="dns-txt-content" name="content" type="text" required maxlength="512" autocomplete="off" spellcheck="false" placeholder="google-site-verification=..."${disabled}>
      </div>
      <button class="btn btn-primary" type="submit"${disabled}>Add TXT record</button>
    </form>`
    : canWrite
      ? '<p class="hint">DNS is set to Ask first, so an administrator adds and removes TXT records for now.</p>'
      : "";

  const txtCard = detail.zone
    ? `<div class="card card-table">
      <div class="card-header">
        <div>
          <h2>Verification TXT records</h2>
          <p class="hint">Allowed on ${domainEsc} or a single underscore label directly under it (for example <code>_verification.${domainEsc}</code>). SPF, DKIM, DMARC, and ACME challenge labels stay managed by DNS roles.</p>
        </div>
      </div>
      ${detail.verificationTxt.length
        ? `<div class="table-scroll"><table class="fleet-table">
          <thead><tr><th scope="col">Name</th><th scope="col">Value</th><th scope="col" class="action-cell">Actions</th></tr></thead>
          <tbody>${detail.verificationTxt.map((record) => txtRow(detail.domain, record, txtWrite, preview, canWrite)).join("")}</tbody>
        </table></div>`
        : '<div class="empty">No verification TXT records found for this site.</div>'}
      ${txtForm}
    </div>`
    : "";

  return `${heading}${problems}${nameservers}${wildcardNotice}${overviewCard}${recordsCard}${txtCard}`;
}
