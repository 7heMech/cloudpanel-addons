import type { SanitizedSite } from "../../../lib/snapshot-reader";
// Every interpolated value goes through esc() or escJs(): domains, job steps
// and the action's notes all originate outside this process, and the page is
// served to an operator whose session can create CloudPanel sites.

import { esc } from "../../../lib/app-http";
import { compareAscii } from "../../../lib/compare";
import {
  badgeHtml, CHEVRON, createAddonChrome, FLEET_FOOTER_HTML, JOB_WATCH_JS, fleetFilterHtml, filterWord, valueFilters, jobStateClass, jobStateLabel,
  sectionShellHtml, SITE_TABLE_JS, tableHeadHtml, whenText,
} from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import { copyChip, jobLogBlock } from "../../../lib/notices";

const BASE = mountPath("stager");
import { expandTarget, promoteBlocked, type CopyMailView, type JobResult, type JobView, type PromoteResult, type SiteSummary } from "./service";

import STYLE from "./views.css" with { type: "text" };

import VIEWS_JS from "./views.client.js" with { type: "text" };
// The hostname preview's expandTarget, kept answer for answer with the route's.
import EXPAND_TARGET_JS from "./expand-target.client.js" with { type: "text" };
const CLIENT_JS = `${EXPAND_TARGET_JS}\n${VIEWS_JS}`;
export { CLIENT_JS };

export const { layout, fragment } = createAddonChrome(
  { base: BASE, css: STYLE, script: `${SITE_TABLE_JS}\n${JOB_WATCH_JS}${CLIENT_JS}` },
  "stager",
);

function stateBadge(job: JobView, id = ""): string {
  return `<span class="badge ${jobStateClass(job.state)}"${id ? ` id="${id}"` : ""}>${esc(jobStateLabel(job.state))}</span>`;
}

/** `Sep 10`, with its year once that is not this one. The binary has no Intl. */
function dayText(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const [, day, month, year] = at.toUTCString().split(" ");
  return `${month} ${Number(day)}${at.getUTCFullYear() === new Date().getUTCFullYear() ? "" : `, ${year}`}`;
}

/** How a job ended and when, or what it is doing now. */
function stateHtml(job: JobView, missing: boolean): string {
  if (job.state === "queued" || job.state === "running") return `${stateBadge(job)}${job.step ? `: ${esc(job.step)}` : ""}`;
  // A failed job may have no end, so what is known of it is when it started.
  const at = job.finishedAt || job.startedAt || job.createdAt;
  const day = `<span title="${job.finishedAt ? "Finished" : "Started"} ${esc(whenText(at))}">${esc(dayText(at))}</span>`;
  // The date is the job's, not the deletion's.
  if (missing) return `${badgeHtml("Deleted", "bad")}, ${job.kind === "promote" ? "promoted" : "cloned"} ${day}`;
  return `${job.kind === "promote" ? `<span class="badge ${jobStateClass(job.state)}">${job.state === "done" ? "Promoted" : `Promote ${esc(jobStateLabel(job.state).toLowerCase())}`}</span>` : stateBadge(job)} ${day}`;
}

export function isSiteMissing(
  job: JobView,
  snapshotAge: number,
  panelSites: SanitizedSite[],
  snapshotTakenAt?: string
): boolean {
  if (job.state !== "done") return false;
  if (job.panelSite === false) return true;
  if (job.panelSite === true) return false;
  if (snapshotAge > 3600) return false;
  if (snapshotTakenAt) {
    const taken = Date.parse(snapshotTakenAt);
    const finished = Date.parse(job.finishedAt || job.createdAt);
    if (!Number.isNaN(taken) && !Number.isNaN(finished) && finished >= taken) {
      return false;
    }
  }
  return !panelSites.some((s) => s.domain === job.target);
}

function canPromote(job: JobView, missing: boolean): boolean {
  return !missing && !promoteBlocked(job);
}

function promoteHref(job: JobView): string {
  return `${BASE}/promote?job=${encodeURIComponent(job.id)}`;
}

export function jobsView(
  jobs: JobView[],
  snapshotAge = Infinity,
  panelSites: SanitizedSite[] = [],
  snapshotTakenAt = "",
  mail: CopyMailView[] | null = [],
): string {
  const rows = jobs
    .map((j) => {
      const missing = isSiteMissing(j, snapshotAge, panelSites, snapshotTakenAt);
      const target = esc(j.target);
      return `
        <tr>
          <td class="site-cell"><a class="line-open" href="${BASE}/jobs/${esc(j.id)}">${target}</a></td>
          <td><span class="visually-hidden">from </span>${esc(j.source)}</td>
          <td class="line-extra">${j.result ? esc(typeLabel(j.result.siteType)) : ""}</td>
          <td>${stateHtml(j, missing)}</td>
          <td class="action-cell"><div class="line-end">${canPromote(j, missing) ? `<a class="text-btn" href="${promoteHref(j)}" aria-label="Promote ${target}">Promote</a>` : ""}${CHEVRON}</div></td>
        </tr>`;
    })
    .join("");

  const heading = `
    <div class="page-heading"><div><h1>Stager</h1></div><div class="actions"><a class="btn btn-primary" href="${BASE}/new">New staging site</a></div></div>`;
  const list = jobs.length === 0
    ? '<div class="card"><div class="empty">No staging sites yet.</div></div>'
    : `
    <div class="card lines stager-list">${tableHeadHtml({ title: "Staging sites", count: jobs.length })}
      <table class="line-table stager-jobs">
        <thead><tr><th scope="col">Site</th><th scope="col">From</th><th scope="col">Type</th><th scope="col">State</th><th scope="col" aria-label="Actions"></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  if (!mail) return `${heading}<div class="alert" role="alert">Which staging copies can send mail could not be read.</div>${list}`;
  if (!mail.length) return heading + list;
  return heading + sectionShellHtml("stager", "Stager sections", [
    { id: "sites", label: "Clones", count: jobs.length, content: list },
    { id: "mail", label: "Mail", count: mail.length, content: `<div id="stager-mail">${mailCard(mail)}</div>` },
  ]);
}

/** Which copies can write to the live site's customers, for administrators only. */
export function mailCard(copies: CopyMailView[]): string {
  const rows = copies.map(({ domain, held, by }) => `
        <tr>
          <td class="site-cell"><span class="line-name">${esc(domain)}</span></td>
          <td>${held ? badgeHtml("Held", "ok") : badgeHtml("Can send", "warn")}</td>
          <td class="action-cell"><div class="line-end">${by === "smtp"
            ? `<a class="text-btn" href="${mountPath("smtp")}/">Change in SMTP Relay</a>`
            : `<button class="text-btn" type="button" id="stager-mail-${esc(domain)}" data-domain="${esc(domain)}" data-hold="${held ? "no" : "yes"}" onclick="setCopyMail(this)">${held ? "Let it send" : "Hold mail"}</button>`}</div></td>
        </tr>`).join("");
  return `
    <div class="card lines stager-mail">${tableHeadHtml({ title: "Mail from staging copies", count: copies.length })}
      <table class="line-table">
        <thead><tr><th scope="col">Staging site</th><th scope="col">Mail</th><th scope="col" aria-label="Actions"></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="lines-foot">A held copy's PHP <code>mail()</code> and sendmail deliver nothing. Mail a plugin sends over SMTP or through an API still goes out.</div>
    </div>`;
}

export interface StagerSiteViewOptions {
  canWrite?: boolean;
  preview?: boolean;
}

/** A site can be either end of a clone, and occasionally both. */
export function siteStagingView(
  domain: string,
  jobs: JobView[],
  clonable: boolean,
  snapshotAge = Infinity,
  panelSites: SanitizedSite[] = [],
  snapshotTakenAt = "",
  options: StagerSiteViewOptions = {},
): string {
  const canWrite = options.canWrite !== false;
  const preview = options.preview === true;
  const newest = (a: JobView, b: JobView) => compareAscii(b.createdAt, a.createdAt);
  const clonesFrom = jobs.filter((j) => j.kind !== "promote" && j.source === domain);
  // A site cloned twice is the second clone.
  const cloneOf = jobs
    .filter((j) => j.kind !== "promote" && j.target === domain && j.state === "done" && j.result)
    .sort(newest)[0];
  const lastPromote = jobs.filter((j) => j.kind === "promote" && j.source === domain).sort(newest)[0];

  const row = (j: JobView): string => {
    const missing = isSiteMissing(j, snapshotAge, panelSites, snapshotTakenAt);
    const target = esc(j.target);
    const promoteCell = !canWrite || !canPromote(j, missing)
      ? ""
      : preview
        ? `<button class="text-btn" type="button" disabled>Promote</button>`
        : `<a class="text-btn" href="${promoteHref(j)}" aria-label="Promote ${target}">Promote</a>`;
    return `
        <tr>
          <td class="site-cell">${preview ? `<span class="line-name">${target}</span>` : `<a class="line-open" href="${BASE}/jobs/${esc(j.id)}">${target}</a>`}</td>
          <td>${stateHtml(j, missing)}</td>
          <td class="action-cell"><div class="line-end">${promoteCell}${preview ? "" : CHEVRON}</div></td>
        </tr>`;
  };

  const cloneAction = clonable && canWrite
    ? preview
      ? `<button class="btn${cloneOf ? "" : " btn-primary"}" type="button" disabled>New staging site</button>`
      : `<a class="btn${cloneOf ? "" : " btn-primary"}" href="${BASE}/new?source=${encodeURIComponent(domain)}">New staging site</a>`
    : "";
  const heading = `
    <div class="page-heading">
      <div>
        <h1>Staging</h1>
      </div>
      ${cloneAction}
    </div>`;

  let promote = "";
  if (cloneOf) {
    const blocked = promoteBlocked(cloneOf);
    const lastLink = (label: string, id: string) => preview ? esc(label) : `<a href="${BASE}/jobs/${esc(id)}">${esc(label)}</a>`;
    const last = !lastPromote
      ? ""
      : lastPromote.state === "done"
        ? ` ${lastLink("Last promoted", lastPromote.id)} ${esc(whenText(lastPromote.createdAt))}.`
        : ` ${lastLink("Last promote", lastPromote.id)}: ${esc(jobStateLabel(lastPromote.state).toLowerCase())}, ${esc(whenText(lastPromote.createdAt))}.`;
    const promoteButton = !canWrite || blocked
      ? ""
      : preview
        ? `<button class="btn btn-primary" type="button" disabled>Promote</button>`
        : `<a class="btn btn-primary" href="${promoteHref(cloneOf)}">Promote</a>`;
    promote = `
    <div class="card split-card">
      <div>
        <h2>Promote to ${esc(cloneOf.source)}</h2>
        <p class="hint">${blocked ? esc(blocked) : `Replaces the live site's ${cloneOf.result?.siteType === "reverse-proxy" ? "content" : databaseOf(cloneOf.result) === "unlisted" ? "files, and any SQLite database in them" : "files"}.${last}`}</p>
      </div>
      ${promoteButton}
    </div>`;
  }

  const clones = clonesFrom.length > 0
    ? `<div class="card lines stager-clones">${tableHeadHtml({ title: "Staging sites", count: clonesFrom.length })}
      <table class="line-table stager-jobs">
        <thead><tr><th scope="col">Site</th><th scope="col">State</th><th scope="col" aria-label="Actions"></th></tr></thead>
        <tbody>${clonesFrom.map(row).join("")}</tbody>
      </table>
    </div>`
    : cloneOf
      ? ""
      : `<div class="card"><div class="empty">${
          clonable
            ? `No staging sites for ${esc(domain)} yet.`
            : `${esc(domain)} cannot be cloned, so it has no staging sites.`
        }</div></div>`;

  return heading + promote + clones;
}

/** `unlisted`: a PHP site cloned without a CloudPanel database may keep one in its files, or outside CloudPanel. */
function databaseOf(result: JobView["result"]): "panel" | "unlisted" | "none" {
  if (result && "database" in result && result.database) return "panel";
  return result?.siteType === "php" ? "unlisted" : "none";
}

function typeLabel(t: string): string {
  if (t === "php") return "PHP";
  if (t === "static") return "Static";
  if (t === "reverse-proxy") return "Instatic";
  return t;
}

/** `WordPress, PHP 8.2, 1 database`. */
function sourceSummary(site: SiteSummary): string {
  if (site.siteType === "reverse-proxy") return "Instatic site. Its pages and media go to a new instance of its own.";
  const parts = [site.application || "Generic", site.phpVersion ? `PHP ${site.phpVersion}` : typeLabel(site.siteType)];
  if (site.siteType !== "static") parts.push(site.databases ? `${site.databases} database${site.databases === 1 ? "" : "s"}` : "no database");
  return parts.join(", ");
}

/** Where Back goes: the fleet list for an administrator, the site's own Staging tab otherwise. */
function backHref(admin: boolean, domain?: string): string {
  if (admin) return `${BASE}/`;
  return domain ? `${BASE}/?domain=${encodeURIComponent(domain)}` : "/sites";
}

export function newCloneView(source: SiteSummary | null, sites: SiteSummary[], error?: string, admin = true): string {
  if (!source) {
    const options = sites
      .map((s) => `<tr data-domain="${esc(s.domain)}" data-find="${esc(`${s.domain} ${s.application}`)}" data-show="${filterWord("type", typeLabel(s.siteType))} ${filterWord("app", s.application || "Generic")}">
        <td class="site-cell"><a class="line-open" href="${BASE}/new?source=${encodeURIComponent(s.domain)}">${esc(s.domain)}</a></td>
        <td>${esc(typeLabel(s.siteType))}${s.phpVersion ? ` ${esc(s.phpVersion)}` : ""}</td>
        <td>${esc(s.application || "Generic")}</td>
        <td class="action-cell"><div class="line-end">${CHEVRON}</div></td></tr>`)
      .join("");
    return `
      <div class="page-heading"><div><h1>New staging site</h1></div>
        <a class="btn" href="${esc(backHref(admin))}">Back</a></div>
      ${error ? `<div class="alert" role="alert">${esc(error)}</div>` : ""}
      ${sites.length === 0
        ? '<div class="card"><div class="empty">No clonable sites found in CloudPanel.</div></div>'
        : `<div class="card lines stager-sources">${tableHeadHtml({
          title: "Choose the site to clone", count: sites.length,
          filter: fleetFilterHtml({
            count: sites.length,
            placeholder: "Find the site to clone",
            filters: [
              ...valueFilters("Type", "type", sites.map((s) => typeLabel(s.siteType))),
              ...valueFilters("Application", "app", sites.map((s) => s.application || "Generic")),
            ],
            summary: `${sites.length} sites`,
          }),
        })}
        <table class="line-table"><thead><tr><th scope="col" data-sort="domain">Site</th><th scope="col" data-sort="type">Runs</th><th scope="col" data-sort="application">Application</th><th scope="col" aria-label="Clone"></th></tr></thead><tbody>${options}</tbody></table>
        ${FLEET_FOOTER_HTML}</div>`}`;
  }

  // The source instance's admin password is posted once, reaches the action
  // on stdin, and is deleted the moment its export has finished.
  const instaticFields = source.siteType === "reverse-proxy"
    ? `
      <div class="credential-fields">
        <h2>Source Instatic account</h2>
        <div class="form-grid">
          <div class="form-field">
            <label for="instatic-email" class="required">Admin email</label>
            <input id="instatic-email" type="email" required autocomplete="off" placeholder="you@example.com">
          </div>
          <div class="form-field">
            <label for="instatic-password" class="required">Password</label>
            <input id="instatic-password" type="password" required autocomplete="new-password">
          </div>
          <div class="form-field">
            <label for="instatic-mfa">Authentication code</label>
            <input id="instatic-mfa" autocomplete="off" inputmode="numeric" placeholder="123456" aria-describedby="mfa-hint">
            <div class="hint" id="mfa-hint">Required only if MFA is enabled.</div>
          </div>
        </div>
        <div class="hint">Used by the local clone job to export the source's content, then removed after authentication.
          The clone gets its own owner, secret key, and container.</div>
      </div>`
    : "";

  return `
    <div class="form-page">
    <div class="page-heading"><h1>New staging site</h1></div>
    ${error ? `<div class="alert" role="alert">${esc(error)}</div>` : ""}
    <div class="card">
      <div class="card-header"><div><h2>Clone ${esc(source.domain)}</h2><p class="hint">${esc(sourceSummary(source))}</p></div></div>
      <form onsubmit="event.preventDefault(); startClone();">
      <input type="hidden" id="source-domain" value="${esc(source.domain)}">
      <label for="target" class="required">Staging hostname</label>
      <input id="target" required autocomplete="off" value="stg" oninput="previewTarget()" aria-describedby="target-preview">
      <div class="hint" id="target-preview" aria-live="polite">Will create ${esc(expandTarget("stg", source.domain))}</div>
      ${instaticFields}
      <p class="hint clone-mail">Mail the copy sends with PHP's <code>mail()</code> or sendmail is held, but mail a plugin sends over SMTP or through an API still goes out.</p>

      <div class="check-field">
      <label for="tls" class="check-label">
        <input type="checkbox" id="tls" aria-describedby="tls-hint">
        <span>Request a Let's Encrypt certificate when the clone finishes</span>
      </label>
      <div class="hint" id="tls-hint">Select this only after the hostname resolves to this server.
        You can issue the certificate later from Site → SSL/TLS.</div>
      </div>

      <div class="form-actions">
        <a class="btn btn-lg" href="${esc(admin ? `${BASE}/new` : backHref(false, source.domain))}"${admin ? ` data-list-back="${esc(source.domain)}"` : ""}>Back</a>
        <button class="btn btn-primary btn-lg" type="submit">Create staging site</button>
      </div>
      </form>
    </div></div>`;
}

export function promoteView(job: JobView, error?: string, admin = true): string {
  const result = job.result as JobResult | null;
  const isInstatic = result?.siteType === "reverse-proxy";
  const staging = job.target;
  const live = job.source;

  if (error) {
    return `
    <div class="form-page">
    <div class="page-heading"><h1>Promote to live</h1><a class="btn" href="${esc(backHref(admin, job.source))}">Back</a></div>
    <div class="alert" role="alert">${esc(error)}</div>
    </div>`;
  }

  const credentialFields = isInstatic
    ? `
      <div class="credential-fields">
        <h2>Staging Instatic account</h2>
        <div class="form-grid">
          <div class="form-field">
            <label for="promote-src-email" class="required">Admin email</label>
            <input id="promote-src-email" type="email" required autocomplete="off" placeholder="you@example.com">
          </div>
          <div class="form-field">
            <label for="promote-src-password" class="required">Password</label>
            <input id="promote-src-password" type="password" required autocomplete="new-password">
          </div>
          <div class="form-field">
            <label for="promote-src-mfa">Authentication code</label>
            <input id="promote-src-mfa" autocomplete="off" inputmode="numeric" placeholder="123456">
          </div>
        </div>
      </div>
      <div class="credential-fields">
        <h2>Live Instatic account</h2>
        <div class="form-grid">
          <div class="form-field">
            <label for="promote-dst-email" class="required">Admin email</label>
            <input id="promote-dst-email" type="email" required autocomplete="off" placeholder="you@example.com">
          </div>
          <div class="form-field">
            <label for="promote-dst-password" class="required">Password</label>
            <input id="promote-dst-password" type="password" required autocomplete="new-password">
          </div>
          <div class="form-field">
            <label for="promote-dst-mfa">Authentication code</label>
            <input id="promote-dst-mfa" autocomplete="off" inputmode="numeric" placeholder="123456">
          </div>
        </div>
        <div class="hint">The passwords and authentication codes are used once, to sign in, then deleted.</div>
      </div>`
    : "";

  const database = databaseOf(result);
  const kept = `<span class="mono">wp-content/uploads</span>, <span class="mono">wp-config.php</span>`;
  const effects: [string, string][] = isInstatic
    ? [
        ["Replaced", `<strong>All content on ${esc(live)}, including anything added since this clone.</strong>`],
        ["Not changed", "Its users, plugins, secret key and integration secrets."],
        ["Not copied", "Plugins and integration secrets added on staging. Add them to the live site too."],
        ["Kept 14 days", "An export of the live site's current content."],
        ["Afterwards", "Publish the live site once in its Instatic admin."],
      ]
    : [
        ["Replaced", `${esc(live)}'s files${database === "unlisted" ? ", <strong>and any SQLite database in them</strong>" : ""}.`],
        ["Not changed", `Its ${database === "panel" ? "database, " : ""}${kept}${database === "unlisted" ? `, <span class="mono">.env</span> and any database outside its files` : ` and <span class="mono">.env</span>`}.`],
        ["Not copied", `Staging's ${database === "panel" ? "database, with any content edited there, and its uploads" : `uploads${database === "unlisted" ? " and any database outside its files" : ""}`}.`],
        ["Kept 14 days", `The replaced files${database === "none" ? "" : ", and a dump of the live database if CloudPanel lists one"}.`],
      ];
  const warning = isInstatic
    ? `All content on ${live} is replaced, including anything added since this clone.`
    : `The live site's files are replaced${database === "unlisted" ? ", with any SQLite database in them" : ""}.${database === "panel" ? " Its database is not changed." : ""}`;

  return `
    <div class="form-page">
    <div class="page-heading"><h1>Promote to live</h1></div>
    <div class="card">
      <div class="card-header"><h2>${esc(staging)} → ${esc(live)}</h2></div>
      <dl class="kv promote-effects">${effects.map(([label, text]) => `<dt>${label}</dt><dd>${text}</dd>`).join("")}</dl>
      <form onsubmit="event.preventDefault(); startPromote(this);" data-job="${esc(job.id)}" data-staging="${esc(staging)}" data-live="${esc(live)}" data-warning="${esc(warning)}">
      ${credentialFields}
      <div class="form-actions">
        <a class="btn btn-lg" href="${esc(backHref(admin, live))}">Back</a>
        <button class="btn btn-primary btn-lg" type="submit">Promote to live</button>
      </div>
      </form>
    </div></div>`;
}

export function jobView(
  job: JobView,
  logText: string,
  snapshotAge = Infinity,
  panelSites: SanitizedSite[] = [],
  snapshotTakenAt = "",
  options: { canWrite?: boolean; admin?: boolean } = {},
): string {
  const canWrite = options.canWrite !== false;
  const admin = options.admin !== false;
  const finished = job.state === "done" || job.state === "failed";
  const promote = job.kind === "promote";
  const result = promote ? null : (job.result as JobResult | null);
  const promoted = promote ? (job.result as PromoteResult | null) : null;
  const missing = promote ? false : isSiteMissing(job, snapshotAge, panelSites, snapshotTakenAt);

  // What the operator still has to do sits right under the status.
  const notes = job.result?.notes?.length
    ? `<div class="card">
        <div class="card-header"><h2>${promote ? "Promote notes" : "Clone notes"}</h2></div>
        <ul class="notes">${job.result!.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
      </div>`
    : "";

  const credentials = result?.database
    ? `<div class="card secret">
        <div class="card-header"><h2>Staging database</h2></div>
        <dl class="kv">
          <dt>Name</dt><dd>${esc(result.database.name)}</dd>
          <dt>User</dt><dd>${esc(result.database.user)}</dd>
          <dt>Password</dt><dd>${result.database.password ? copyChip(result.database.password, "Password") : '<span class="hint">Hidden (requires Site Write)</span>'}</dd>
          <dt>Copied from</dt><dd>${esc(result.database.source)}</dd>
        </dl>
        <p class="hint">Already in the copy's configuration file. CloudPanel cannot show this password, and this
          record is deleted after 14 days.</p>
      </div>`
    : "";

  const site = result
    ? `<div class="card">
        <div class="card-header"><h2>Staging site</h2></div>
        <dl class="kv">
          <dt>Staging site</dt><dd>${
            missing
              ? `<span class="mono">${esc(job.target)}</span>`
              : `<a href="https://${esc(job.target)}" target="_blank" rel="noopener">${esc(job.target)}</a>`
          }</dd>
          <dt>Type</dt><dd>${esc(result.phpVersion ? `${result.vhostTemplate}, PHP ${result.phpVersion}` : typeLabel(result.siteType))}</dd>
          <dt>Site user</dt><dd>${esc(result.siteUser)}</dd>
          <dt>Vhost</dt><dd>${result.vhostCarried ? `Copied from ${esc(job.source)}` : `CloudPanel's ${esc(result.vhostTemplate)} template`}</dd>
        </dl>
        ${missing ? "" : `<p class="hint">The site user's password was generated and not kept. Set one under <a href="/site/${encodeURIComponent(job.target)}/users">SSH/FTP</a> if you need SFTP access.</p>`}
      </div>`
    : "";

  // Minted by the job and the only way into the clone's admin; nothing can
  // show it again once this record expires.
  const instatic = result?.instatic
    ? `<div class="card secret">
        <div class="card-header"><h2>Staging Instatic instance</h2></div>
        <dl class="kv">
          <!-- esc() even though the action binary emits this as a JSON number and
               validatePort bounds it: every other value on this page is
               escaped, and the one that is not is the one nobody re-checks
               after the type it was declared with changes. -->
          <dt>Port</dt><dd>127.0.0.1:${esc(String(result.instatic.port))}</dd>
          <dt>Version</dt><dd>${esc(result.instatic.tag)}</dd>
          <dt>Owner</dt><dd>${esc(result.instatic.email)}</dd>
          <dt>Password</dt><dd>${result.instatic.password ? copyChip(result.instatic.password, "Password") : '<span class="hint">Hidden (requires Site Write)</span>'}</dd>
        </dl>
        <p class="hint">Nothing else shows this password, and this record is deleted after 14 days. The
          source's users and secrets were not copied.</p>
      </div>`
    : "";

  const promotedSite = promoted
    ? `<div class="card">
        <div class="card-header"><h2>Live site</h2></div>
        <dl class="kv">
          <dt>Live site</dt><dd><a href="https://${esc(job.target)}" target="_blank" rel="noopener">${esc(job.target)}</a></dd>
          <dt>Promoted from</dt><dd>${esc(job.source)}</dd>
          <dt>Type</dt><dd>${esc(typeLabel(promoted.siteType))}</dd>
          <dt>Site user</dt><dd>${esc(promoted.siteUser)}</dd>
          ${promoted.preserved.length
            ? `<dt>Kept from the live site</dt><dd>${promoted.preserved.map((path) => `<span class="mono">${esc(path)}</span>`).join(", ")}</dd>`
            : ""}
        </dl>
      </div>`
    : "";

  // Only uploads are moved; the configuration files are copied, so the replaced files still have those.
  // The paths are the real ones, so a linked wp-content goes by another name.
  const uploadsMoved = promoted?.preserved.some((path) => path.split("/").at(-1) === "uploads");
  const rollback = promoted && (promoted.previousRoot || promoted.databaseBackup || promoted.contentBackup)
    ? `<div class="card">
        <div class="card-header"><h2>What was kept to go back</h2></div>
        <dl class="kv">
          ${promoted.previousRoot ? `<dt>Replaced files</dt><dd>${copyChip(promoted.previousRoot, "Path")}</dd>` : ""}
          ${promoted.databaseBackup ? `<dt>Database dump</dt><dd>${copyChip(promoted.databaseBackup, "Path")}</dd>` : ""}
          ${promoted.contentBackup ? `<dt>Content export</dt><dd>${copyChip(promoted.contentBackup, "Path")}</dd>` : ""}
        </dl>
        <p class="hint">Deleted with this record after 14 days.${uploadsMoved
          ? " The live site's uploads moved to its new files, so the replaced files do not include them."
          : ""}</p>
      </div>`
    : "";

  const promoteAction = canWrite && !promote && canPromote(job, missing)
    ? `<a class="btn" href="${promoteHref(job)}">Promote to live</a>`
    : "";
  const backLink = admin
    ? `<a class="btn" href="${BASE}/">Back to staging sites</a>`
    : `<a class="btn" href="${BASE}/?domain=${encodeURIComponent(promote ? job.target : job.source)}">Back to site staging</a>`;

  return `
    <div class="page-heading"><h1>${promote ? "Promote details" : "Staging site details"}</h1>
      <div class="page-actions">${promoteAction}${backLink}</div></div>
    <div class="card">
      <div class="card-header"><h2>${promote ? "Promote status" : "Clone status"}</h2></div>
      <div class="job-summary">
        <span class="job-domain">${esc(job.source)}</span>
        <span class="hint job-arrow">→</span>
        <span class="job-domain">${esc(job.target)}</span>
        ${stateBadge(job, "job-state")}
      </div>
      <div class="step job-step" id="job-step">${esc(finished ? "" : job.step)}</div>
      ${missing ? '<div class="alert job-alert">This staging site has been deleted from CloudPanel.</div>' : ""}
      ${job.error ? `<div class="alert job-alert">${esc(job.error)}</div>` : ""}
      <dl class="kv job-timing">
        <dt>Started</dt><dd>${esc(whenText(job.startedAt || job.createdAt))}</dd>
        ${job.finishedAt ? `<dt>Finished</dt><dd>${esc(whenText(job.finishedAt))}</dd>` : ""}
      </dl>
    </div>
    ${notes}
    ${site}
    ${promotedSite}
    ${rollback}
    ${instatic}
    ${credentials}
    <div class="card">
      <div class="card-header"><h2>Log</h2></div>
      ${jobLogBlock(logText)}
    </div>
    ${finished ? "" : `<div id="job-watch" data-job="${esc(job.id)}" hidden></div>`}`;
}
