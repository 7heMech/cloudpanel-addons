// Every interpolated value goes through esc() or escJs(): instance domains and
// container states originate outside this process, and the page is served to
// an operator whose session can create and delete sites.

import { esc, escJs } from "../../../lib/app-http";
import { compareAscii } from "../../../lib/compare";
import {
  ATTENTION_RANK, CHEVRON, createAddonChrome, dialogHeaderHtml, FLEET_FOOTER_HTML, JOB_WATCH_JS, pickBoxHtml, SITE_TABLE_JS, tableHeadHtml, fleetFilterHtml, filterWord, valueFilters, jobStateClass, jobStateLabel,
  plural, whenText,
} from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import { commandBlock, copyBlock, copyChip, jobLogBlock } from "../../../lib/notices";

const BASE = mountPath("instatic");
import type { InstanceView, InstaticJobView } from "./service";
import { MAIL_HOST, MAIL_PORT } from "../mail-bridge";
import { DATA_ELSEWHERE, saveAndRemove } from "./container";
import { FIRST_SERVER_TAG, isNewerThan, serverRefusal, type AvailableTags } from "./tags";

import STYLE from "./views.css" with { type: "text" };

// Exported only so tests can parse it.
import CLIENT_JS from "./views.client.js" with { type: "text" };
export { CLIENT_JS };

export const { layout } = createAddonChrome({ base: BASE, css: STYLE, script: `${JOB_WATCH_JS}\n${SITE_TABLE_JS}\n${CLIENT_JS}` });

/** A running site is healthy, unlike a running job, which is busy. */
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

const RUNNING_LABELS = { create: "Creating", update: "Updating", snapshot: "Taking snapshot", delete: "Deleting", move: "Moving off Docker" };
const RUNNING_STEPS: [RegExp, string][] = [
  [/^creating CloudPanel reverse-proxy site/, "creating the CloudPanel site"],
];

/** A job's step or error for its site's own row, without the site's name. */
function rowText(text: string, domain: string): string {
  return RUNNING_STEPS.reduce((line, [from, to]) => line.replace(from, to), text.replace(` for ${domain}`, ""));
}

const logLink = (job: InstaticJobView, text: string): string => `<a class="state-log" href="${BASE}/jobs/${esc(job.id)}" title="Open the log">${esc(text)}</a>`;

const STATE_LABELS: Record<string, string> = { running: "Running", exited: "Stopped", created: "Created", paused: "Paused" };

/** How a site's Instatic sends mail through this server's Postfix, and so through SMTP Relay. */
const MAIL_HINT = `<p class="hint mail-hint">Instatic sends mail through this server, so SMTP Relay's choice for the site applies. A site without mail settings gets an
  SMTP connector once, when it is created, updated or recreated. To add one yourself: host <span class="mono">${MAIL_HOST}</span>, port
  <span class="mono">${MAIL_PORT}</span>, no login.</p>`;

const DOCKER_NOTICE = `<div class="notice is-quiet docker-notice"><span>Nothing on this server uses Docker any more.</span>
  <button class="text-btn is-danger" type="button" onclick="removeDocker()">Remove Docker</button>
  <button class="text-btn" type="button" onclick="keepDocker()">Keep it</button></div>`;

export interface InstaticDashboardOptions {
  canWrite?: boolean;
  canCreate?: boolean;
  admin?: boolean;
  /** Nothing uses the Docker earlier releases installed, and the administrator has not chosen to keep it. */
  dockerUnused?: boolean;
  /** Deleting also removes the CloudPanel site, so it follows create. */
  canDelete?: boolean;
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
  // Badging instances against the one-version offline fallback would invent
  // updates that do not exist.
  const latest = available.source === "fallback" ? null : available.latest;
  // An instance whose site is gone is only ever deleted, and a container with its data elsewhere is never replaced.
  const behindOf = (i: InstanceView) => i.panelSite !== false && i.containerChange !== "data" && latest !== null && isNewerThan(latest, i.tag);
  const outdated = instances.filter(behindOf).length;
  const creations = pendingCreations(jobs, instances);
  const newest = newestJobs(jobs);
  const newestVersions = newestJobs(jobs.filter((job) => job.kind !== "snapshot" && job.kind !== "delete"));
  const working = jobs.some(active);

  const jobRows = creations.map((job) => {
    const text = rowText(job.state === "failed" ? job.error ?? "" : job.step, job.domain);
    return `<tr>
  <td class="site-cell"><a class="line-open" href="${BASE}/jobs/${esc(job.id)}">${esc(job.domain)}</a></td>
  <td>${esc(job.tag)}</td>
  <td>${job.state === "failed" ? '<span class="badge state-failed">Creation failed</span>' : `<span class="badge state-running">${RUNNING_LABELS.create}</span>`}${text && `: ${esc(text)}`}</td>
  <td class="action-cell"><div class="line-end">${CHEVRON}</div></td>
</tr>`;
  }).join("\n");

  const rows = instances
    .map((i) => {
      const missing = i.panelSite === false;
      const behind = behindOf(i);
      const domain = esc(i.domain);
      const d = escJs(i.domain);
      const job = newest.get(i.domain);
      const running = job?.kind && job.kind !== "create" && active(job) ? job : null;
      const failedArchive = (job?.kind === "snapshot" || job?.kind === "delete") && job.state === "failed" ? job : null;
      // A failed update leaves the instance on its old version.
      const version = newestVersions.get(i.domain);
      const failedMove = i.docker && version?.kind === "move" && version.state === "failed" ? version : null;
      const failedUpdate = version?.kind === "update" && version.state === "failed" && version.tag !== i.tag ? version : null;
      const failed = [
        ...failedArchive ? [{ job: failedArchive, what: failedArchive.kind === "delete" ? "Delete failed" : "Snapshot failed" }] : [],
        ...failedUpdate ? [{ job: failedUpdate, what: `Update to ${failedUpdate.tag} failed` }] : [],
        ...failedMove ? [{ job: failedMove, what: "Move off Docker failed" }] : [],
      ];
      const noMail = i.mail === false && i.state !== "absent" && !missing;
      const change = missing ? null : i.containerChange;
      const mailNote = `can't send mail until ${behind ? "updated" : "recreated"}`;
      const badge = running ? `<span class="badge state-running">${RUNNING_LABELS[running.kind!]}</span>`
        : missing ? '<span class="badge state-absent" title="Its CloudPanel site was deleted">Deleted</span>'
        : `<span class="badge ${stateClass(i.state)}">${esc(STATE_LABELS[i.state] ?? i.state)}</span>`;
      const step = running ? rowText(running.step, i.domain) : "";
      const state = running ? `${badge}${step && `: ${esc(step)}`}`
        : `${badge}${failed.map(({ what }) => `, <span class="badge tone-bad">${esc(what[0]!.toLowerCase() + what.slice(1))}</span>`).join("")}${noMail ? `, ${mailNote}` : ""}${change ? `, stays in Docker: its container ${change === "data" ? "keeps its data elsewhere" : "runs another version"}` : ""}`;

      // What the row opens. While a job holds the site, root refuses anything that changes it.
      const link = (path: string, label: string) => `<li><a href="https://${domain}${path}" target="_blank" rel="noreferrer noopener">${label}</a></li>`;
      const button = (call: string, label: string, hint = "", cls = "") => `<li><button type="button"${cls && ` class="${cls}"`} onclick="${call}">${label}${hint && `<span class="hint">${hint}</span>`}</button></li>`;
      const update = canWrite && behind && !running;
      const actions = [
        ...missing ? [] : [link("/admin", "Open admin"), link("", "Visit site")],
        ...!canWrite || running || missing ? [] : [
          ...update ? [button(`askUpdate('${d}','${escJs(i.tag)}')`, `Update to ${esc(latest)}`, "Takes a snapshot first")] : [],
          i.state === "running" ? button(`askStop('${d}')`, "Stop", "Offline until you start it again") : button(`act('${d}','start')`, "Start"),
          button(`act('${d}','restart')`, "Restart", "Offline for a few seconds"),
          // For a container with its data elsewhere these would miss that data.
          ...change === "data" ? [] : [button(`takeSnapshot('${d}')`, "Snapshot", "Saves its database and files on this server"), button(`act('${d}','recreate')`, "Recreate", serverRefusal(i.tag) ? `Updates to ${FIRST_SERVER_TAG} and keeps its data` : `Rebuilds ${esc(i.tag)} and keeps its data`)],
        ],
        button(`showLogs('${d}', '${escJs(String(i.port ?? ""))}')`, "Logs"),
        ...canWrite && canDelete && !running && change !== "data" ? [button(`askDelete('${d}')`, "Delete", "Archives it first", "is-danger")] : [],
      ].join("");
      const window = `<p class="instatic-state">${badge}, version ${esc(i.tag)}</p>${
        running ? `<p class="instatic-state">${logLink(running, step ? step[0]!.toUpperCase() + step.slice(1) : "Log")}</p>` : ""}${
        failed.map(({ job, what }) => `<div class="alert">${logLink(job, job.error ? `${what}: ${rowText(job.error, i.domain)}` : what)}</div>`).join("")}${
        noMail ? `<div class="notice">Can't${mailNote.slice(5)}.</div>` : ""}${
        change === "data" ? `<div class="notice"><p>${esc(DATA_ELSEWHERE)}</p>${commandBlock(saveAndRemove(i.domain))}</div>`
        : change ? `<p class="instatic-state">Its container runs another version than recorded, so it stays in Docker. Recreate takes a snapshot, then runs the recorded version.</p>`
        : i.docker && !running && !missing && !failedMove ? `<p class="instatic-state">Runs in Docker until ${behind ? "updated" : "recreated"}.</p>` : ""}<ul class="action-list">${actions}</ul>`;

      const tone = missing || failed.length ? "bad" : running ? "info" : stateClass(i.state).slice("tone-".length) as keyof typeof ATTENTION_RANK;
      const show = [behind ? "behind" : "", missing || i.state !== "running" ? "stopped" : "", noMail ? "no-mail" : "", filterWord("version", i.tag)].filter(Boolean).join(" ");
      return `<tr data-domain="${domain}" data-find="${domain}" data-tag="${esc(i.tag)}"${behind ? " data-behind" : ""} data-show="${show}" data-sort-attention="${ATTENTION_RANK[tone]}" data-sort-version="${esc(i.tag)}">
  <td class="site-cell">${canWrite ? pickBoxHtml(i.domain, missing || Boolean(running)) : ""}<button class="line-open" type="button" aria-haspopup="dialog" onclick="openInstatic(this)">${domain}</button></td>
  <td>${esc(i.tag)}${behind ? ` <span aria-hidden="true">→</span> <span class="visually-hidden">update available: </span><span class="badge tone-warn">${esc(latest)}</span>` : ""}</td>
  <td>${state}</td>
  <td class="action-cell"><div class="line-end">${update ? `<button class="text-btn" type="button" aria-label="Update ${domain}" onclick="askUpdate('${d}','${escJs(i.tag)}')">Update</button>` : ""}${CHEVRON}</div><template>${window}</template></td>
</tr>`;
    })
    .join("\n");

  // Auto-update is off by default because Instatic is 0.0.x, which only works as
  // a policy if something tells the operator a release happened.
  const versionNotice =
    available.source === "fallback"
      ? `<div class="notice">Can't reach GitHub, so updates cannot be checked or installed.</div>`
      : available.source === "cache"
        ? `<div class="notice">GitHub is unreachable right now; version information is from the
           last successful check and may be out of date.</div>`
        : "";
  const updatesCount = outdated > 0 ? `<span class="new-for">${plural(outdated, "update")} available</span>` : "";

  return `<div class="page-heading"><div><h1>Instatic CMS</h1></div>${canCreate ? `<div class="actions"><a class="btn btn-primary" href="${BASE}/new">New site</a></div>` : ""}</div>${versionNotice}${options.dockerUnused ? DOCKER_NOTICE : ""}

<div class="card lines" id="instatic-sites"${working ? " data-working" : ""}>
  ${
    instances.length === 0 && creations.length === 0
      ? `<div class="empty">No Instatic sites yet.${canCreate ? ` <a href="${BASE}/new">Create one</a>.` : ""}</div>`
      : `${tableHeadHtml({
    title: "Sites", count: instances.length + creations.length, idle: updatesCount,
    filter: fleetFilterHtml({
      count: instances.length,
      filters: [
        { value: "behind", label: "Update available" }, { value: "stopped", label: "Not running" },
        ...instances.some((i) => i.mail === false && i.state !== "absent" && i.panelSite !== false) ? [{ value: "no-mail", label: "Can't send mail" }] : [],
        ...valueFilters("Version", "version", instances.map((i) => i.tag)),
      ],
      summary: `${instances.length} sites`,
    }),
    actions: canWrite ? `<button class="btn" type="button" data-needs-selection disabled onclick="bulkInstatic('restart')">Restart</button>
      ${latest === null ? "" : `<button class="btn btn-primary" type="button" data-needs-selection disabled onclick="bulkInstatic('update', '${escJs(latest)}')">Update to ${esc(latest)}</button>`}` : undefined,
  })}
  <table class="line-table instatic-table">
    <thead><tr><th scope="col" data-sort="domain">Site</th><th scope="col" data-sort="version">Version</th><th scope="col" data-sort="attention">State</th><th scope="col" aria-label="Actions"></th></tr></thead>
    <tbody>${jobRows}${rows}</tbody>
  </table>
  ${FLEET_FOOTER_HTML}`
  }
</div>
${instances.length === 0 ? "" : MAIL_HINT}

<dialog id="instatic-site-dialog" aria-labelledby="instatic-site-title">
  ${dialogHeaderHtml("instatic-site-title", "", "Close")}
  <div id="instatic-site-body"></div>
</dialog>

<dialog id="logs-dialog" class="dialog-wide" aria-labelledby="logs-title">
  ${dialogHeaderHtml("logs-title", "", "Close")}
  <p class="hint logs-port" id="logs-port-info"></p>
  ${copyBlock("", "Log", { id: "logs-body", log: true, empty: "Loading\u2026" })}
</dialog>

${canWrite ? `<dialog id="snapshot-dialog" aria-labelledby="snapshot-title">
  ${dialogHeaderHtml("snapshot-title", "Snapshot created", "Close")}
  <p class="hint">The site's database and files were saved here. Only the five most recent snapshots are kept.</p>
  ${copyBlock("", "Path", { id: "snapshot-path" })}
</dialog>

<dialog id="update-dialog" aria-labelledby="update-title">
  ${dialogHeaderHtml("update-title", 'Update <span id="update-domain" class="mono"></span>')}
  <p class="hint">Currently running <span id="update-current" class="mono"></span>.
    A snapshot is taken first. If the new version fails its health check, the site goes back to
    this version.</p>
  <div class="form-field"><label for="update-tag">Target version</label>
  <select id="update-tag" autofocus>${
    (latest === null ? [] : available.tags)
      .map((t, idx) => `<option value="${esc(t)}">${esc(t)}${idx === 0 ? " (latest)" : ""}</option>`)
      .join("")
  }</select></div>
  <div class="actions dialog-actions">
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
  const heading = { create: "New Instatic site", update: "Update", snapshot: "Snapshot", delete: "Delete", move: "Move off Docker" }[kind];
  const certificateWarning = done && job.certificate === "failed"
    ? `<div class="notice job-alert">No certificate yet. Point DNS at this server, then issue one under <a href="/site/${encodeURIComponent(job.domain)}/certificates">SSL/TLS</a>.</div>`
    : "";
  const links = archives ? "" : done && kind !== "create"
    ? `<div class="actions job-links"><a class="btn" href="https://${esc(job.domain)}" target="_blank" rel="noreferrer noopener">Visit site</a></div>`
    : done
    ? `<div class="actions job-links">
          <a class="btn btn-primary" href="https://${esc(job.domain)}/admin" target="_blank" rel="noreferrer noopener">Open admin</a>
          <a class="btn" href="https://${esc(job.domain)}" target="_blank" rel="noreferrer noopener">Visit site</a>
        </div>`
    : "";

  return `
    <div class="page-heading">
      <div>
        <h1>${heading}</h1>
      </div>
      <a class="btn" href="${BASE}/" data-list-back="${esc(job.domain)}">Back to sites</a>
    </div>
    <div class="card">
      <div class="card-header"><h2>${esc(job.domain)}</h2><span class="badge ${jobStateClass(job.state)}" id="job-state">${esc(jobStateLabel(job.state))}</span></div>
      <div class="step job-step" id="job-step">${esc(finished ? "" : job.step)}</div>
      ${job.error ? `<div class="alert job-alert">${esc(job.error)}</div>` : ""}
      ${certificateWarning}
      <dl class="kv job-timing">
        <dt>Version</dt><dd>${update && job.fromTag ? `${esc(job.fromTag)} → ` : ""}${esc(job.tag)}</dd>
        ${archives ? "" : `<dt>Port</dt><dd class="mono">127.0.0.1:${esc(String(job.port))}</dd>`}
        ${job.archive ? `<dt>Archive</dt><dd>${copyChip(job.archive, "Path")}</dd>` : ""}
        ${done && kind === "create" ? `<dt>Certificate</dt><dd>${esc(certificateText(job))}</dd>` : ""}
        <dt>Started</dt><dd>${esc(whenText(job.startedAt || job.createdAt))}</dd>
        ${job.finishedAt ? `<dt>Finished</dt><dd>${esc(whenText(job.finishedAt))}</dd>` : ""}
      </dl>
      ${links}
    </div>
    <div class="card">
      <div class="card-header"><h2>Log</h2></div>
      ${jobLogBlock(logText)}
    </div>
    ${finished ? "" : `<div id="job-watch" data-job="${esc(job.id)}" hidden></div>`}`;
}

export function newInstanceView(available: AvailableTags, fromNewSite = false): string {
  const backHref = fromNewSite ? "/site/new" : `${BASE}/`;
  const options = available.tags.map((t, idx) =>
    `<option value="${esc(t)}"${idx === 0 ? " selected" : ""}>${esc(t)}${idx === 0 && available.source !== "fallback" ? " (latest)" : ""}</option>`
  ).join("");

  const notice =
    available.source === "releases"
      ? ""
      : `<div class="notice">Could not reach GitHub${
          available.source === "cache" ? " right now, so this list is from the last successful check" : ""
        }. ${
          available.source === "fallback"
            ? "Newer releases may be missing from this list."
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
        <div class="hint" id="tag-hint">The site stays on this version until you update it.</div>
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
