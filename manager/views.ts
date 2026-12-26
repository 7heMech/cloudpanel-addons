// The Addons page: the card list, the update page, and the job card a
// mutation leaves behind.
import { ADDONS, addonHandler, addonNews, releaseChanges } from "../addons/catalog";
import { CLI_VERSION, DEV_VERSION } from "../lib/version";
import { errorBlock, esc, escJs, htmlResponse } from "../lib/app-http";
import { JOB_WATCH_JS, SETUP_PATH, jobStateLabel, renderLayout } from "../lib/app-ui";
import { mountPath } from "../lib/mount";
import { type LockState, isLockable, lockedAddons } from "../lib/root-locks";
import type { AddonNews } from "../lib/addon-definition";
import { UPDATE_PATH, type UpdateNotice, changelogUrl } from "../lib/update-ui";
import { serviceInstalled } from "../lib/systemd";
import { disableLines, enableNotice } from "../lib/addon-changes";
import type { CliUpdateInfo } from "../lib/update-check";
import type { AccessAdminView, ManagerJobView } from "./action";
import { setupOff, type SetupView, type ViewerBadge } from "./setup";
import { setupPanelHtml } from "./setup-view";
import { accessContent } from "./access-view";
import { type AddonFacts, type AddonsVariant, addonsVariantCss, addonsVariantHtml, addonsVariantJs, changedAddons, severalOutcomeHtml } from "./addon-variants";
import { commandsHtml } from "../lib/notices";
import { type PanelHold, UPDATES_GUIDE_URL, holdAdvice, holdSummary } from "../lib/panel-holds";

import MANAGER_INDEX_CSS from "./views.css" with { type: "text" };
import SETUP_PAGE_CSS from "./setup-page.css" with { type: "text" };
import ACCESS_PAGE_CSS from "./access-page.css" with { type: "text" };

import MANAGER_INDEX_JS from "./views.client.js" with { type: "text" };
import SETUP_PAGE_JS from "./setup-page.client.js" with { type: "text" };
import ACCESS_PAGE_JS from "./access-page.client.js" with { type: "text" };

function addonFacts(name: string, enabled: boolean, notice: AddonNews | null, locks: (addon: string) => LockState, installed: (unit: string) => boolean): AddonFacts | null {
  const spec = ADDONS[name];
  if (!spec) return null;
  const title = spec.title ?? spec.name;
  const lock = locks(spec.name);
  // A lock refuses only disabling: enabling a locked addon adds its protection.
  // Focusable rather than disabled, so a keyboard or a tap can show how to unlock it.
  const unlock = lock === "damaged"
    ? "Root's lock file cannot be read or trusted; root runs clp-addons lock on the server."
    : `Root runs clp-addons unlock ${spec.name} on the server to unlock.`;
  return {
    name: spec.name, title, description: spec.description ?? "", enabled, recommended: spec.recommended === true,
    href: enabled && addonHandler(spec.name) !== undefined ? `${mountPath(spec.name)}/` : null,
    locked: lock !== "unlocked",
    unlock,
    notice,
    // Opening the addon from this row reads its notice for every administrator.
    rowAttrs: ` id="addon-${esc(spec.name)}" data-manager-job-card="${esc(spec.name)}"${notice ? ` data-news="${esc(notice.keys.join(" "))}"` : ""} data-find="${esc(`${title} ${spec.name} ${spec.description ?? ""}`)}"`,
    enabling: enabled ? null : enableNotice(spec, { lock, installed }),
    disabling: disableLines(spec),
  };
}

function addonRow(addon: AddonFacts, live: ManagerJobView | null): string {
  const { name, title, href, notice, unlock, enabling } = addon;
  const asks = enabling?.lines.length ? ` data-enable="${esc(JSON.stringify({ title, ...enabling }))}"` : "";
  const toggle = !addon.enabled
    ? `<button class="btn" type="button"${asks} onclick="enableAddon('${escJs(name)}', this)" aria-label="Enable ${esc(title)}">Enable</button>`
    : addon.locked
      ? `<button class="btn addon-quiet addon-locked" type="button" aria-disabled="true" title="${esc(unlock)}" data-unlock="${esc(unlock)}" onclick="notify(this.dataset.unlock, 'warn')" aria-label="${esc(title)} is locked by root">Locked</button>`
      : `<button class="btn addon-quiet" type="button" data-disable="${esc(JSON.stringify(addon.disabling))}" onclick="disableAddon('${escJs(name)}', '${escJs(title)}', this)" aria-label="Disable ${esc(title)}">Disable</button>`;
  const actions = href
    ? `<a class="btn" href="${esc(href)}" aria-label="Open ${esc(title)}">Open</a>
      ${toggle}`
    : toggle;
  return `<article class="addon-row"${addon.rowAttrs}>
  <div class="addon-about">
    <h3>${href ? `<a href="${esc(href)}">${esc(title)}</a>` : esc(title)}${!addon.enabled && addon.recommended ? ' <span class="badge tone-info">Recommended</span>' : ""}${notice?.kind === "new" ? ' <span class="badge state-queued addon-news">New</span>'
      : notice?.kind === "changed" ? ' <span class="badge addon-news">Changed</span>' : ""}</h3>
    ${addon.description ? `<p>${esc(addon.description)}</p>` : ""}${notice?.notes.length
      ? `<ul class="addon-changed">${notice.notes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul>` : ""}
  </div>
  <div class="addon-actions">${actions}</div>
  ${live?.addon === name ? managerJobStatus(live) : ""}
</article>`;
}

function liveManagerJob(job: ManagerJobView | null): ManagerJobView | null {
  return job && (job.state === "queued" || job.state === "running") ? job : null;
}

/**
 * The log is behind a summary rather than gone: enabling an addon that has to
 * install Docker spends minutes on one step, and what it is doing is in the
 * log. Closed by default, because the state and the step are what a card has
 * room for.
 */
function managerJobStatus(job: ManagerJobView): string {
  return `<div class="manager-job-status" data-manager-job-status aria-live="polite">
  <div class="job-summary">
    <strong id="job-title">${esc(describeJob(job))}</strong>
    <span class="badge state-${esc(job.state)}" id="job-state">${esc(jobStateLabel(job.state))}</span>
  </div>
  <p class="step" id="job-step">${esc(job.step)}</p>
  ${JOB_LOG_DETAILS}
</div>`;
}

const JOB_LOG_DETAILS = `<details class="job-log-details">
    <summary>Output</summary>
    <pre id="job-log">(no output yet)</pre>
  </details>`;

/**
 * A job with no card of its own -- an update watched from the index, an enable
 * watched from the update page -- still has to be visible, so it takes a block
 * of its own above the cards.
 */
function managerJobBlock(job: ManagerJobView | null, homeCard: string | null): string {
  const live = liveManagerJob(job);
  if (!live || managerJobKey(live) === homeCard) return "";
  return `<article class="card" data-manager-job-card="${esc(managerJobKey(live))}">${managerJobStatus(live)}</article>`;
}

function managerJobKey(job: ManagerJobView): string {
  return job.kind === "update" ? "update" : job.addon;
}

function managerJobOutcome(job: ManagerJobView | null): string {
  const failed = job?.state === "failed";
  // The job's output leaves the page once the job ends, so its warnings are shown here.
  const warnings = job?.warnings ?? [];
  if (!job || !(failed || (job.state === "done" && warnings.length))) return "";
  const heading = failed
    ? `<strong>${esc(describeJob(job))} failed.</strong> ${esc(job.error || "No reason was recorded.")}`
    : `<strong>${job.kind === "disable" ? "Disabled" : "Enabled"} ${esc(ADDONS[job.addon]?.title ?? job.addon)}, but check this:</strong>`;
  return `<div class="${failed ? "alert" : "notice"}" id="job-failure" data-job="${esc(job.id)}">
  ${heading}
  ${warnings.length ? `<ul>${warnings.map((warning) => `<li>${esc(warning)}</li>`).join("")}</ul>` : ""}
  <button class="btn" type="button" onclick="dismissFailure('${escJs(job.id)}')">Dismiss</button>
</div>`;
}

type ManagerPageOptions = { job?: ManagerJobView | null; csrf?: string; user?: string };

/**
 * What the addons are leaving alone in CloudPanel's files, and why. A notice
 * rather than an alert: the panel itself is fine, and nothing is broken that
 * the addons wrote.
 */
function panelHoldsNotice(holds: PanelHold[]): string {
  if (!holds.length) return "";
  const items = holds.map((hold) => `<li><strong>${esc(hold.addons.join(", "))}</strong>
    <span>${esc(holdSummary(hold))} ${commandsHtml(holdAdvice(hold))}</span></li>`).join("");
  return `<section class="notice panel-holds" aria-label="Paused until checked">
  <h2>Paused until checked</h2>
  <p>These files changed in a way the addons cannot prove their additions still fit, so they are left as they are. Everything else keeps working.</p>
  <ul>${items}</ul>
  <a href="${esc(UPDATES_GUIDE_URL)}" target="_blank" rel="noopener noreferrer">What happens when CloudPanel updates</a>
</section>`;
}

function lockSnapshot(): (addon: string) => LockState {
  let locked: Set<string> | null = null;
  let damaged = false;
  try {
    locked = new Set(lockedAddons());
  } catch {
    damaged = true;
  }
  return (addon: string) => {
    if (!isLockable(addon)) return "unlocked";
    if (damaged) return "damaged";
    return locked!.has(addon) ? "locked" : "unlocked";
  };
}

export function indexPage(
  enabled: string[],
  update?: UpdateNotice | null,
  options: ManagerPageOptions & { available?: string[]; version?: string; since?: string; seen?: string[]; holds?: PanelHold[]; locks?: (addon: string) => LockState; unitInstalled?: (unit: string) => boolean; setupOff?: () => boolean; badge?: ViewerBadge | null; variant?: AddonsVariant } = {},
): Response {
  const available = options.available ?? [];
  const version = options.version ?? CLI_VERSION;
  const since = options.since ?? "0.0.0";
  const seen = options.seen ?? [];
  const locks = options.locks ?? lockSnapshot();
  const unitInstalled = options.unitInstalled ?? serviceInstalled;
  const live = liveManagerJob(options.job ?? null);
  let unread = false;
  const facts = (names: string[], on: boolean) => names.map((name) => {
    const found = addonNews(name, version, since, seen);
    // What changed in an addon that is off concerns nobody; that it exists may.
    const notice = on ? found : found?.kind === "new" ? { ...found, notes: [] } : null;
    if (notice) unread = true;
    return addonFacts(name, on, notice, locks, unitInstalled);
  }).filter((addon) => addon !== null);
  const on = facts(enabled, true);
  const off = facts(available, false);
  const list = (title: string, addons: AddonFacts[]) =>
    `<section class="card addon-list"><h2>${title} <span class="hint">${addons.length}</span></h2>${addons.map((addon) => addonRow(addon, live)).join("")}</section>`;

  const liveKey = live ? managerJobKey(live) : null;
  const claimed = options.variant && live?.kind !== "update" ? liveKey : liveKey && (enabled.includes(liveKey) || available.includes(liveKey)) ? liveKey : null;
  const enabledHtml = enabled.length
    ? options.variant ? "" : list("Enabled", on)
    : `<div class="card empty">${available.length
      ? `No addons are enabled. Enable one below${(options.setupOff ?? setupOff)() ? "" : `, or pick a guide in <a href="${SETUP_PATH}">Setup</a>`}.`
      : "No addons are currently available."}</div>`;
  const changed = options.variant ? changedAddons(on) : [];
  const readAll = unread ? `<button class="btn" type="button" data-news-all onclick="readAllNews(this)">Mark all read</button>` : "";
  const availableHtml = options.variant ? addonsVariantHtml(options.variant, [...on, ...off], { job: options.job ?? null, changes: releaseChangesList(changed, true), readAll })
    : available.length ? list("Available", off) : "";
  const search = enabled.length + available.length > 0
    ? `<div class="addon-find"><input type="search" id="addon-find" data-keep placeholder="Find an addon" aria-label="Find an addon" oninput="findAddons()">${options.variant && changed.length ? "" : readAll}</div>`
    : "";
  const content = '<h1 class="visually-hidden">Addons</h1>' +
    ((options.variant && severalOutcomeHtml(options.job ?? null)) ?? managerJobOutcome(options.job ?? null)) +
    panelHoldsNotice(options.holds ?? []) +
    managerJobBlock(options.job ?? null, claimed) +
    search +
    enabledHtml +
    availableHtml +
    (search ? '<div class="card empty" id="addon-none" hidden>No addon matches.</div>' : "");

  return managerPage("CloudPanel Addons", content, update, options.variant
    ? { ...options, extraCss: addonsVariantCss, extraScript: addonsVariantJs } : options);
}

/** Each addon with its notes behind its name, or shown at once. */
function releaseChangesList(addons: { name: string; isNew: boolean; notes: string[] }[], open = false): string {
  return `<ul class="release-changes-list">${addons.map(({ name, isNew, notes }) => {
    const { title, description } = ADDONS[name]!;
    const count = notes.length > 1 ? `<span class="hint">${notes.length} changes</span>` : "";
    return `<li><details id="release-changes-${esc(name)}"${open ? " open" : ""}>
      <summary><strong>${esc(title)}</strong>${isNew ? '<span class="badge tone-info">New</span>' : ""}${count}</summary>
      ${notes.length ? `<ul>${notes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul>` : `<p>${esc(description ?? "")}</p>`}
    </details></li>`;
  }).join("")}</ul>`;
}

/** What the installed release changed, read or not, so a note opened once can be found again. */
function releaseChangesCard(version: string): string {
  const changes = releaseChanges(version);
  if (!changes) return "";
  return `<section class="card release-changes" id="release-changes">
    <div class="card-header"><h2>What changed in v${esc(changes.release)}</h2></div>
    ${releaseChangesList(changes.addons)}
  </section>`;
}

/** A GET only shows the release; installation still requires a guarded POST. */
export function updatePage(
  info: CliUpdateInfo | null,
  currentVersion = CLI_VERSION,
  options: ManagerPageOptions = {},
): Response {
  const update = info?.hasUpdate ? info : null;
  const urgent = update?.urgent === true;
  const live = liveManagerJob(options.job ?? null);
  const status = update ? (urgent ? "Urgent update" : "Update available") : info ? "Up to date" : currentVersion === DEV_VERSION ? "Development build" : "Unable to check";
  const content = `<div class="update-page">
  <h1 class="visually-hidden">Update CloudPanel Addons</h1>
  ${managerJobOutcome(options.job ?? null)}
  ${managerJobBlock(options.job ?? null, "update")}
  <article class="card" data-manager-job-card="update">
    <div class="card-header"><h2>CloudPanel Addons</h2><span class="badge ${update ? (urgent ? "tone-warn" : "state-queued") : info ? "state-done" : "state-unknown"}">${status}</span></div>
    <dl class="update-versions">
      <div><dt>Installed version</dt><dd>v${esc((info?.current ?? currentVersion).replace(/^v/, ""))}</dd></div>
      <div><dt>Latest release</dt><dd>${info ? `v${esc(info.latest)}` : "Unavailable"}</dd></div>
    </dl>
    ${urgent ? '<p class="notice">This release is marked urgent. Review the changelog and update soon.</p>' : ""}
    ${update ? "<p>The Addons manager restarts briefly during the update.</p>" : ""}
    <div class="actions update-actions">
      <a class="btn" href="${esc(changelogUrl(update ? update.latest : info?.current ?? currentVersion))}" target="_blank" rel="noopener noreferrer">Changelog</a>
      ${update ? `<button class="btn btn-primary" type="button" onclick="updateNow(this)"${live ? " disabled" : ""}>Install update</button>` : ""}
    </div>
    ${live && live.kind === "update" ? managerJobStatus(live) : ""}
    ${live && live.kind !== "update" ? '<p class="hint">Waiting for another addon operation to finish.</p>' : ""}
  </article>
  ${releaseChangesCard(info?.current ?? currentVersion)}
</div>`;
  // No update notice in the header: its Update button leads here.
  return managerPage("Update CloudPanel Addons", content, null, { ...options, tab: "updates" });
}

export function notFoundPage(update?: UpdateNotice | null, options: ManagerPageOptions = {}): Response {
  const content = `<div class="page-heading"><h1>Page not found</h1></div>
  <div class="card empty">Nothing is at this address. The page may have moved or been removed.</div>`;
  return managerPage("Page not found · CloudPanel Addons", content, update, { ...options, status: 404 });
}

export function setupPage(
  view: SetupView,
  update?: UpdateNotice | null,
  options: ManagerPageOptions & { version?: string; user?: string } = {},
): Response {
  // Above what Setup redraws, so it stays until the job ends.
  const content = `${managerJobBlock(options.job ?? null, null)}<div id="setup-page-root">${setupPanelHtml(view, options.version, options.user)}</div>`;
  return managerPage("Setup · CloudPanel Addons", content, update, {
    ...options,
    tab: "setup",
    extraCss: SETUP_PAGE_CSS,
    extraScript: SETUP_PAGE_JS,
  });
}

export function setupErrorPage(
  error: unknown,
  update?: UpdateNotice | null,
  options: ManagerPageOptions & { status?: number } = {},
): Response {
  const content = `<h1 class="visually-hidden">Setup</h1>${errorBlock(error)}`;
  return managerPage("Setup · CloudPanel Addons", content, update, {
    ...options,
    tab: "setup",
    status: options.status ?? 502,
  });
}

export function accessPage(
  view: AccessAdminView,
  update?: UpdateNotice | null,
  options: ManagerPageOptions = {},
): Response {
  const content = `<div id="access-page-root"${view.damaged ? ' data-access-damaged="1"' : ""}>${accessContent(view)}</div>`;
  return managerPage("Delegated access · CloudPanel Addons", content, update, {
    ...options,
    tab: "access",
    extraCss: ACCESS_PAGE_CSS,
    extraScript: ACCESS_PAGE_JS,
  });
}

export function accessErrorPage(
  error: unknown,
  update?: UpdateNotice | null,
  options: ManagerPageOptions & { status?: number } = {},
): Response {
  const content = `<h1 class="visually-hidden">Delegated access</h1>${errorBlock(error)}`;
  return managerPage("Delegated access · CloudPanel Addons", content, update, {
    ...options,
    tab: "access",
    extraCss: ACCESS_PAGE_CSS,
    status: options.status ?? 502,
  });
}

/**
 * Renders an admin-only read-only site-tab preview with zero addon mutation
 * scripts so preview buttons or forms can never trigger actions.
 */
export function accessPreviewPage(
  title: string,
  content: string,
  addonCss: string,
  update?: UpdateNotice | null,
  options: ManagerPageOptions & { status?: number } = {},
): Response {
  return htmlResponse(renderLayout(title, content, {
    base: "/addons",
    tab: "access",
    css: MANAGER_INDEX_CSS + ACCESS_PAGE_CSS + addonCss,
    script: "",
    user: options.user,
    updateNotice: update,
  }), { csrf: options.csrf, ...(options.status ? { status: options.status } : {}) });
}

function managerPage(
  title: string,
  content: string,
  update: UpdateNotice | null | undefined,
  options: ManagerPageOptions & { tab?: "access" | "setup" | "updates"; badge?: ViewerBadge | null; extraCss?: string; extraScript?: string; status?: number },
): Response {
  const job = options.job;
  const live = liveManagerJob(job ?? null);
  return htmlResponse(renderLayout(title, content, {
    base: "/addons",
    tab: options.tab,
    badge: options.badge,
    user: options.user,
    css: MANAGER_INDEX_CSS + (options.extraCss ?? ""),
    script: MANAGER_INDEX_JS + JOB_WATCH_JS + (options.extraScript ?? "") + (live ? `
const managerJobTarget = CLP_ROOT.querySelector('[data-manager-job-status]');
watchJob('${escJs(live.id)}', managerJobTarget ? managerJobTarget.closest('[data-manager-job-card]') : null, managerJobFinished);
` : ""),
    updateNotice: update,
  }), { csrf: options.csrf, ...(options.status ? { status: options.status } : {}) });
}

function describeJob(job: ManagerJobView): string {
  if (job.kind === "update") return "Updating clp-addons";
  const verb = job.kind === "disable" ? "Disabling" : "Enabling";
  return `${verb} ${job.addon || "an addon"}`;
}
