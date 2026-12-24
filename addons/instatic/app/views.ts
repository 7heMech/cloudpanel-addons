// Every interpolated value goes through esc() or escJs(): instance domains and
// container states originate outside this process, and the page is served to
// an operator whose session can create and delete sites.

import { esc, escJs } from "../../../lib/app-http";
import { compareAscii } from "../../../lib/compare";
import {
  ATTENTION_RANK, createAddonChrome, FLEET_FOOTER_HTML, FLEET_SELECTION_HTML, FLEET_ROW_SELECTION_JS, JOB_WATCH_JS, fleetFilterHtml, filterWord, valueFilters, jobStateClass, jobStateLabel,
  whenText,
} from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";

const BASE = mountPath("instatic");
import type { InstanceView, InstaticJobView } from "./service";
import { MAIL_HOST, MAIL_PORT } from "../mail-bridge";
import { isNewerThan, type AvailableTags } from "./tags";

import STYLE from "./views.css" with { type: "text" };

// Exported only so tests can parse it.
import CLIENT_JS from "./views.client.js" with { type: "text" };
export { CLIENT_JS };

export const { layout } = createAddonChrome({ base: BASE, css: STYLE, script: JOB_WATCH_JS + FLEET_ROW_SELECTION_JS + CLIENT_JS });

/** A running container is healthy, unlike a running job, which is busy. */
function stateClass(state: string): string {
  return ({ running: "tone-ok", exited: "tone-warn", created: "tone-warn", paused: "tone-warn" } as Record<string, string>)[state] ?? "tone-bad";
}

const active = (job: InstaticJobView | undefined) => job?.state === "queued" || job?.state === "running";

/** One still active is always its site's last, also when both were made within a second. */
function newestJobs(jobs: InstaticJobView[]): Map<string, InstaticJobView> {
  const newest = new Map<string, InstaticJobView>();
  for (const job of jobs) {
    const seen = newest.get(job.domain);
    if (!seen || active(job) || (!active(seen) && job.createdAt > seen.createdAt)) newest.set(job.domain, job);
  }
  return newest;
}

/** Every other job shows on its instance's row instead. */
export function pendingCreations(jobs: InstaticJobView[], instances: InstanceView[]): InstaticJobView[] {
  return [...newestJobs(jobs).values()]
    .filter((job) => job.kind === undefined || job.kind === "create")
    .filter((job) => active(job) || (job.state === "failed" && !instances.some((i) => i.domain === job.domain)))
    .sort((a, b) => compareAscii(b.createdAt, a.createdAt));
}

const RUNNING_LABELS = { create: "Creating", update: "Updating", snapshot: "Taking snapshot", delete: "Deleting" };
const STATE_LABELS: Record<string, string> = { running: "Running", exited: "Stopped", created: "Created", paused: "Paused" };

/** How a site's Instatic sends mail through this server's Postfix, and so through SMTP Relay. */
function mailHint(instances: InstanceView[]): string {
  const behind = instances.filter((i) => i.mail === false).map((i) => i.domain);
  return `<p class="hint mail-hint">Instatic sends mail through this server, so SMTP Relay's choice for the site applies. A site without mail settings gets an SMTP
  connector once, when it is created, updated or recreated. To add one yourself: host <span class="mono">${MAIL_HOST}</span>, port
  <span class="mono">${MAIL_PORT}</span>, no login.${behind.length ? ` ${behind.length === 1 ? "This site needs" : "These sites need"} an update or recreate before mail can work: ${behind.map(esc).join(", ")}.` : ""}</p>`;
}

export interface InstaticDashboardOptions {
  canWrite?: boolean;
  canCreate?: boolean;
  /** Deleting also removes the CloudPanel site, so it follows create. */
  canDelete?: boolean;
  admin?: boolean;
}

export function dashboardView(
  instances: InstanceView[],
  available: AvailableTags = { tags: [], source: "fallback", latest: null },
  jobs: InstaticJobView[] = [],
  options: InstaticDashboardOptions = {},
): string {
  const canWrite = options.canWrite !== false;
  const canCreate = options.canCreate ?? canWrite;
  const canDelete = options.canDelete ?? canCreate;
  const admin = options.admin !== false;
  // Badging instances against the one-version offline fallback would invent
  // updates that do not exist.
  const latest = available.source === "fallback" ? null : available.latest;
  // An instance whose site is gone is only ever deleted, so it is never behind.
  const behindOf = (i: InstanceView) => i.panelSite !== false && latest !== null && isNewerThan(latest, i.tag);
  const outdated = instances.filter(behindOf).length;
  const creations = pendingCreations(jobs, instances);
  const newest = newestJobs(jobs);
  const newestVersions = newestJobs(jobs.filter((job) => job.kind !== "snapshot" && job.kind !== "delete"));
  const working = jobs.some(active);

  const jobRows = creations.map((job) => `<tr>
  ${canWrite ? '<td class="site-select"></td>' : ""}
  <td class="site-cell wide-cell"><a href="${BASE}/jobs/${esc(job.id)}">${esc(job.domain)}</a></td>
  <td data-label="Version"><span class="badge">${esc(job.tag)}</span></td>
  <td data-label="State">
    <span class="badge ${jobStateClass(job.state)}">${esc(jobStateLabel(job.state))}</span>
    ${job.state === "failed" ? "" : `<div class="hint">${esc(job.step)}</div>`}
  </td>
  <td class="action-cell"><a href="${BASE}/jobs/${esc(job.id)}">View</a></td>
</tr>`).join("\n");

  const rows = instances
    .map((i) => {
      const missing = i.panelSite === false;
      const behind = behindOf(i);
      const d = escJs(i.domain);
      const deleteButton = canDelete ? `<button class="btn btn-danger" onclick="askDelete('${d}')">Delete</button>` : "";
      const job = newest.get(i.domain);
      const running = job?.kind && job.kind !== "create" && active(job) ? job : null;
      const failedArchive = (job?.kind === "snapshot" || job?.kind === "delete") && job.state === "failed" ? job : null;
      // A failed update leaves the instance on its old version.
      const version = newestVersions.get(i.domain);
      const failedUpdate = version?.kind === "update" && version.state === "failed" && version.tag !== i.tag ? version : null;
      const failures = [
        failedArchive && `${failedArchive.kind === "delete" ? "Delete" : "Snapshot"} failed`,
        failedUpdate && `Update to ${esc(failedUpdate.tag)} failed`,
      ].flatMap((text, n) => text ? [`<div class="hint tone-bad">${text} · <a href="${BASE}/jobs/${esc((n ? failedUpdate : failedArchive)!.id)}">Log</a></div>`] : []).join("");
      const update = !canWrite || running ? ""
        : latest === null ? `<button class="btn" disabled title="Can't reach ghcr.io">Update</button>`
        : behind ? `<button class="btn btn-update" onclick="askUpdate('${d}','${escJs(i.tag)}')">Update</button>` : "";
      // While a job holds the site, root refuses anything that changes it.
      const actions = !canWrite || (running && !missing)
        ? `${missing ? "" : `<a class="btn" href="https://${esc(i.domain)}/admin" target="_blank" rel="noreferrer noopener">Open admin</a>
    <a class="btn" href="https://${esc(i.domain)}" target="_blank" rel="noreferrer noopener">Visit site</a>`}
    <button class="btn" onclick="showLogs('${d}', '${escJs(String(i.port ?? ""))}')">Logs</button>`
        : missing
          ? `<button class="btn" onclick="showLogs('${d}', '${escJs(String(i.port ?? ""))}')">Logs</button>
    ${running ? "" : deleteButton}`
          : `<a class="btn" href="https://${esc(i.domain)}/admin" target="_blank" rel="noreferrer noopener">Open admin</a>
    <a class="btn" href="https://${esc(i.domain)}" target="_blank" rel="noreferrer noopener">Visit site</a>
    ${
      i.state === "running"
        ? `<button class="btn" onclick="askStop('${d}')">Stop</button>`
        : `<button class="btn" onclick="act('${d}','start')">Start</button>`
    }
    <button class="btn" onclick="act('${d}','restart')">Restart</button>
    <button class="btn" onclick="takeSnapshot('${d}')" title="Create a backup snapshot of the SQLite database and instance data">Snapshot</button>
    <button class="btn" onclick="act('${d}','recreate')" title="Rebuild the recorded version, preserving data and enabling native backups for older instances">Recreate</button>
    <button class="btn" onclick="showLogs('${d}', '${escJs(String(i.port ?? ""))}')">Logs</button>
    ${deleteButton}`;
      // A phone has no room for the menu, so the row carries the common buttons.
      const phoneActions = !canWrite || missing || running ? actions
        : `${i.state === "running"
          ? `<button class="btn" onclick="askStop('${d}')">Stop</button>`
          : `<button class="btn" onclick="act('${d}','start')">Start</button>`}
    <button class="btn" onclick="takeSnapshot('${d}')">Snapshot</button>
    ${i.mail === false ? `<button class="btn" onclick="act('${d}','recreate')" title="Rebuild the recorded version on the mail network">Recreate</button>` : ""}
    <button class="btn" onclick="showLogs('${d}', '${escJs(String(i.port ?? ""))}')">Logs</button>
    ${deleteButton}`;
      const state = running
        ? `<span class="badge state-running">${RUNNING_LABELS[running.kind!]}</span><div class="hint">${esc(running.step)} · <a href="${BASE}/jobs/${esc(running.id)}">Log</a></div>`
        : missing
          ? `<span class="badge state-absent" title="The CloudPanel site was deleted; Delete archives and removes the instance">Deleted</span>${failures}`
          : `<span class="badge ${stateClass(i.state)}">${esc(STATE_LABELS[i.state] ?? i.state)}</span>${failures}`;
      const tone = missing || failures ? "bad" : running ? "info" : stateClass(i.state).slice("tone-".length) as keyof typeof ATTENTION_RANK;
      const show = [behind ? "behind" : "", missing || i.state !== "running" ? "stopped" : "", filterWord("version", i.tag)].filter(Boolean).join(" ");
      return `<tr data-domain="${esc(i.domain)}" data-find="${esc(i.domain)}" data-tag="${esc(i.tag)}"${behind ? " data-behind" : ""} data-show="${show}" data-sort-attention="${ATTENTION_RANK[tone]}" data-sort-version="${esc(i.tag)}"${canWrite ? ' tabindex="0" aria-selected="false" onclick="toggleSiteSelection(event, this)" onkeydown="toggleSiteSelection(event, this)"' : ""}>
  ${canWrite ? `<td class="site-select"><input class="site-checkbox" type="checkbox" onchange="paintFleetSelection()" aria-label="Select ${esc(i.domain)}"${missing || running ? " disabled" : ""}></td>` : ""}
  <td class="site-cell">${esc(i.domain)}</td>
  <td data-label="Version">
    <span class="badge">${esc(i.tag)}</span>
    ${behind ? `<span class="badge behind" title="${esc(latest)} is available">${esc(latest)} available</span>` : ""}
  </td>
  <td data-label="State">${state}</td>
  <td class="action-cell wide-cell"><div class="instatic-row-actions">${update}<details id="instance-actions-${esc(i.domain)}" class="row-actions"><summary>${canWrite ? "Manage" : "View"}</summary><div class="actions">
    ${actions}
  </div></details></div><div class="actions instatic-phone-actions">${update}
    ${phoneActions}
  </div></td>
</tr>`;
    })
    .join("\n");

  // Auto-update is off by default because Instatic is 0.0.x, which only works as
  // a policy if something tells the operator a release happened.
  const versionNotice =
    available.source === "fallback"
      ? `<div class="notice">Can't reach ghcr.io, so updates cannot be checked or installed.</div>`
      : available.source === "cache"
        ? `<div class="notice">ghcr.io is unreachable right now; version information is from the
           last successful check and may be out of date.</div>`
        : "";
  const updatesLine = outdated > 0
    ? `<div class="notice" role="status">${outdated} update${outdated === 1 ? "" : "s"} available (latest ${esc(latest)})</div>`
    : "";

  const headingActions = [
    admin ? `<a class="btn" href="/addons/access">Access</a>` : "",
    canCreate ? `<a class="btn btn-primary" href="${BASE}/new">+ New site</a>` : "",
  ].filter(Boolean).join("");

  return `<div class="page-heading"><div><h1>Instatic sites</h1><p>Host and manage static sites on CloudPanel.</p></div>${headingActions ? `<div class="actions">${headingActions}</div>` : ""}</div>${versionNotice}${updatesLine}

<div class="card card-table" id="instatic-sites"${working ? " data-working" : ""}>
  ${
    instances.length === 0 && creations.length === 0
      ? `<div class="empty">No Instatic sites yet.${canCreate ? ` <a href="${BASE}/new">Create one</a>.` : ""}</div>`
      : `<div class="card-header toolbar">
    <h2>Sites</h2>
    ${canWrite ? `${FLEET_SELECTION_HTML}
    <div class="toolbar-end actions bulk-actions">
      ${latest === null ? "" : `<button class="btn" type="button" data-needs-selection disabled onclick="bulkInstatic('update', '${escJs(latest)}')" title="Update the selected sites to ${esc(latest)}">Update to ${esc(latest)}</button>`}
      <button class="btn" type="button" data-needs-selection disabled onclick="bulkInstatic('restart')">Restart</button>
    </div>` : ""}
  </div>
  ${fleetFilterHtml({
    count: instances.length,
    filters: [
      { value: "behind", label: "Update available" }, { value: "stopped", label: "Not running" },
      ...valueFilters("Version", "version", instances.map((i) => i.tag)),
    ],
    summary: `${instances.length} sites`,
  })}
  <div class="table-scroll"><table class="fleet-table instatic-table">
    <thead><tr>${canWrite ? '<th scope="col" class="site-select"><input id="select-all" type="checkbox" onchange="selectAllSites(this.checked)" aria-label="Select all sites"></th>' : ""}<th scope="col" data-sort="domain">Site</th><th scope="col" data-sort="version">Version</th><th scope="col" data-sort="attention">State</th><th scope="col" class="action-cell">Actions</th></tr></thead>
    <tbody>${jobRows}${rows}</tbody>
  </table></div>
  ${FLEET_FOOTER_HTML}`
  }
</div>
${instances.length === 0 ? "" : mailHint(instances)}

<dialog id="logs-dialog" aria-labelledby="logs-title">
  <div class="dialog-header"><h2 id="logs-title"></h2></div>
  <p class="hint logs-port" id="logs-port-info"></p>
  <pre id="logs-body"></pre>
  <div class="actions dialog-actions">
    <button class="btn" onclick="document.getElementById('logs-dialog').close()">Close</button>
  </div>
</dialog>

${canWrite ? `<dialog id="snapshot-dialog" aria-labelledby="snapshot-title">
  <div class="dialog-header"><h2 id="snapshot-title">Snapshot created</h2></div>
  <p class="hint">The database and instance files were saved to:</p>
  <div class="snapshot-box">
    <div class="snapshot-file" id="snapshot-file"></div>
    <div class="mono hint snapshot-path" id="snapshot-path"></div>
  </div>
  <p class="hint">Snapshots include a clean SQLite backup and instance data. Only the five most recent snapshots are kept.</p>
  <div class="actions dialog-actions">
    <button class="btn btn-primary" onclick="document.getElementById('snapshot-dialog').close()">Done</button>
  </div>
</dialog>

<dialog id="update-dialog" aria-labelledby="update-title">
  <div class="dialog-header"><h2 id="update-title">Update <span id="update-domain" class="mono"></span></h2></div>
  <p class="hint">Currently running <span id="update-current" class="mono"></span>.
    A snapshot is taken first. If the new version fails its health check, the site goes back to
    this version.</p>
  <label for="update-tag">Target version</label>
  <select id="update-tag">${
    (latest === null ? [] : available.tags)
      .map((t, idx) => `<option value="${esc(t)}">${esc(t)}${idx === 0 ? " (latest)" : ""}</option>`)
      .join("")
  }</select>
  <div class="actions dialog-actions">
    <button class="btn" onclick="document.getElementById('update-dialog').close()">Cancel</button>
    <button class="btn btn-primary" onclick="confirmUpdate()">Update</button>
  </div>
</dialog>` : ""}`;
}

function certificateText(job: InstaticJobView): string {
  if (job.certificate === "issued") return "Let's Encrypt certificate issued";
  if (job.certificate === "failed") return "Let's Encrypt request failed";
  if (job.certificate === "none") return "Not requested";
  // Records written before the outcome was kept.
  return job.tls ? "Let's Encrypt certificate requested" : "Self-signed or custom SSL";
}

export function jobView(job: InstaticJobView, logText: string): string {
  const finished = job.state === "done" || job.state === "failed";
  const done = job.state === "done";
  const kind = job.kind ?? "create";
  const update = kind === "update";
  const archives = kind === "snapshot" || kind === "delete";
  const heading = {
    create: ["New Instatic site", `Creating an Instatic site at ${esc(job.domain)}.`],
    update: ["Update", `${esc(job.domain)} from ${esc(job.fromTag ?? "its version")} to ${esc(job.tag)}. A failed update puts the previous version back.`],
    snapshot: ["Snapshot", `The database and files of ${esc(job.domain)}. Only the five most recent snapshots are kept.`],
    delete: ["Delete", `${esc(job.domain)} is archived first; if that fails, nothing is deleted.`],
  }[kind];
  const certificateWarning = done && job.certificate === "failed"
    ? `<div class="notice job-alert">No certificate yet. Point DNS at this server, then issue one under <a href="/site/${encodeURIComponent(job.domain)}/certificates">SSL/TLS</a>.</div>`
    : "";
  const links = archives ? "" : done && update
    ? `<div class="actions job-links"><a class="btn btn-primary" href="${BASE}/">Back to sites</a>
          <a class="btn" href="https://${esc(job.domain)}" target="_blank" rel="noreferrer noopener">Visit site</a></div>`
    : done
    ? `<div class="actions job-links">
          <a class="btn btn-primary" href="https://${esc(job.domain)}/admin" target="_blank" rel="noreferrer noopener">Open admin</a>
          <a class="btn" href="https://${esc(job.domain)}" target="_blank" rel="noreferrer noopener">Visit site</a>
        </div>`
    : "";

  return `
    <div class="page-heading">
      <div>
        <h1>${heading[0]}</h1>
        <p>${heading[1]}</p>
      </div>
      <a class="btn" href="${BASE}/">Back to sites</a>
    </div>
    <div class="card">
      <div class="card-header"><h2>${esc(job.domain)}</h2><span class="badge ${jobStateClass(job.state)}" id="job-state">${esc(jobStateLabel(job.state))}</span></div>
      <div class="step job-step" id="job-step">${esc(finished ? "" : job.step)}</div>
      ${job.error ? `<div class="alert job-alert">${esc(job.error)}</div>` : ""}
      ${certificateWarning}
      <dl class="kv job-timing">
        <dt>Domain</dt><dd>${done && kind !== "delete" ? `<a href="https://${esc(job.domain)}" target="_blank" rel="noreferrer noopener">${esc(job.domain)}</a>` : esc(job.domain)}</dd>
        <dt>Version</dt><dd>${esc(job.tag)}</dd>
        ${archives ? "" : `<dt>Port</dt><dd class="mono">127.0.0.1:${esc(String(job.port))}</dd>`}
        ${job.archive ? `<dt>Archive</dt><dd class="mono">${esc(job.archive)}</dd>` : ""}
        ${done && kind === "create" ? `<dt>Certificate</dt><dd>${esc(certificateText(job))}</dd>` : ""}
        <dt>Started</dt><dd>${esc(whenText(job.startedAt || job.createdAt))}</dd>
        ${job.finishedAt ? `<dt>Finished</dt><dd>${esc(whenText(job.finishedAt))}</dd>` : ""}
      </dl>
      ${links}
    </div>
    <div class="card">
      <div class="card-header"><h2>Log</h2></div>
      <pre id="job-log">${esc(logText || "(no output yet)")}</pre>
    </div>
    ${finished ? "" : `<div id="job-watch" data-job="${esc(job.id)}" hidden></div>`}`;
}

export function newInstanceView(available: AvailableTags, fromNewSite = false): string {
  const backHref = fromNewSite ? "/site/new" : `${BASE}/`;
  const options = available.tags.map((t, idx) =>
    `<option value="${esc(t)}"${idx === 0 ? " selected" : ""}>${esc(t)}${idx === 0 && available.source !== "fallback" ? " (latest)" : ""}</option>`
  ).join("");

  const notice =
    available.source === "registry"
      ? ""
      : `<div class="notice">Could not reach ghcr.io${
          available.source === "cache" ? " right now, so this list is from the last successful check" : ""
        }. ${
          available.source === "fallback"
            ? "The list below is a hardcoded last resort and may be missing newer releases."
            : ""
        }</div>`;

  return `<div class="form-page">
<div class="page-heading"><h1>New Instatic site</h1></div>
${notice}<div class="card">
  <form onsubmit="return submitCreate(event)">
    <div class="form-grid">
      <div class="form-field form-field-full">
        <label for="domain" class="required">Domain name</label>
        <input id="domain" placeholder="pages.example.com" autocomplete="off" autocapitalize="off" spellcheck="false" required
          oninput="this.value = this.value.toLowerCase()">
      </div>
      <div class="form-field form-field-full">
        <label for="tag" class="required">Instatic version</label>
        <select id="tag" required aria-describedby="tag-hint">${options}</select>
        <div class="hint" id="tag-hint">Versions are pinned. Review release changes before updating.</div>
      </div>
    </div>
    <div class="check-field">
      <label for="tls" class="check-label">
        <input type="checkbox" id="tls" aria-describedby="tls-hint">
        <span>Request a Let's Encrypt certificate</span>
      </label>
      <div class="hint" id="tls-hint">Works once the domain resolves to this server; otherwise issue one later in Site → SSL/TLS.</div>
    </div>
    <div class="form-actions">
      <a class="btn btn-lg" href="${backHref}">Back</a>
      <button type="submit" class="btn btn-primary btn-lg">Create site</button>
    </div>
  </form>
</div></div>`;
}
