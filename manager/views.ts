// The Addons page: the card list, the update page, and the job card a
// mutation leaves behind.
import { ADDONS, addedInThisMinor, addonHandler, addonNews, releaseChanges, releaseLine } from "../addons/catalog";
import { CLI_VERSION, DEV_VERSION } from "../lib/version";
import { CLOUDFLARE_TOKEN_EDIT_JS } from "../lib/cloudflare/connect-dialog";
import { errorBlock, esc, escJs, htmlResponse } from "../lib/app-http";
import { JOB_WATCH_JS, SETUP_PATH, jobStateLabel, plural, renderLayout } from "../lib/app-ui";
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
import { type AddonFacts, addonGroupsHtml, liveSwitch, switchOutcomeHtml, titleList } from "./addon-groups";
import { commandsHtml } from "../lib/notices";
import { type PanelHold, UPDATES_GUIDE_URL, holdAdvice, holdSummary } from "../lib/panel-holds";

import MANAGER_INDEX_CSS from "./views.css" with { type: "text" };
import UPDATE_PAGE_CSS from "./update-page.css" with { type: "text" };
import ADDON_GROUPS_CSS from "./addon-groups.css" with { type: "text" };
import SETUP_PAGE_CSS from "./setup-page.css" with { type: "text" };
import ACCESS_PAGE_CSS from "./access-page.css" with { type: "text" };

import MANAGER_INDEX_JS from "./views.client.js" with { type: "text" };
import ADDON_GROUPS_JS from "./addon-groups.client.js" with { type: "text" };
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
    // Reading its notice here reads it for every administrator.
    itemAttrs: ` id="addon-${esc(spec.name)}" data-manager-job-card="${esc(spec.name)}"${notice ? ` data-news="${esc(notice.keys.join(" "))}"` : ""} data-find="${esc(`${title} ${spec.name} ${spec.description ?? ""}`)}"`,
    enabling: enabled ? null : enableNotice(spec, { lock, installed }),
    disabling: disableLines(spec),
  };
}

function liveManagerJob(job: ManagerJobView | null): ManagerJobView | null {
  return job && (job.state === "queued" || job.state === "running") ? job : null;
}

/**
 * The log is behind a summary rather than gone: enabling an addon that has to
 * install Postfix can spend minutes on one step, and what it is doing is in the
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
  return job.kind === "update" ? "update" : job.addon || "addons";
}

/** `on`: the addons that are on, where the page knows; `page`: where they are listed, when not here. */
function managerJobOutcome(job: ManagerJobView | null, on: ReadonlySet<string> | null, page = ""): string {
  if (!job || liveManagerJob(job)) return "";
  const failed = job.state !== "done";
  // The job's output leaves the page once the job ends, so its warnings are shown here.
  const warnings = job.warnings ?? [];
  if (!failed && !warnings.length) return "";
  const names = titleList(job.addons?.map((addon) => addon.title) ?? []);
  const heading = failed && job.addons?.length ? switchOutcomeHtml(job, describeJob(job), on, page) : failed
    ? `<p><strong>${job.kind === "update" ? "The update" : esc(describeJob(job))} failed.</strong> ${esc(job.error || "No reason was recorded.")}</p>`
    : `<p><strong>${job.kind === "update" ? esc(job.step) : `${job.kind === "disable" ? "Disabled" : "Enabled"} ${esc(names)}`}, but check this:</strong></p>`;
  if (!heading && !warnings.length) return "";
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
  options: ManagerPageOptions & { available?: string[]; version?: string; since?: string; seen?: string[]; holds?: PanelHold[]; locks?: (addon: string) => LockState; unitInstalled?: (unit: string) => boolean; setupOff?: () => boolean; badge?: ViewerBadge | null } = {},
): Response {
  const available = options.available ?? [];
  const version = options.version ?? CLI_VERSION;
  const since = options.since ?? "0.0.0";
  const seen = options.seen ?? [];
  const locks = options.locks ?? lockSnapshot();
  const unitInstalled = options.unitInstalled ?? serviceInstalled;
  const job = options.job ?? null;
  const facts = (names: string[], on: boolean) => names.map((name) => {
    const found = addonNews(name, version, since, seen);
    // What changed in an addon that is off concerns nobody; that it exists may, until the next minor release.
    const notice = on ? found : found?.kind === "new" && addedInThisMinor(name, version) ? { ...found, notes: [] } : null;
    return addonFacts(name, on, notice, locks, unitInstalled);
  }).filter((addon) => addon !== null);
  const on = facts(enabled, true);
  const off = facts(available, false);
  const empty = `<div class="card empty">${available.length
    ? `No addons are enabled. Enable one below${(options.setupOff ?? setupOff)() ? "" : `, or pick a guide in <a href="${SETUP_PATH}">Setup</a>`}.`
    : "No addons are currently available."}</div>`;
  const groups = addonGroupsHtml([...on, ...off], job, empty);
  const search = enabled.length + available.length > 0
    ? '<div class="addon-find"><input type="search" id="addon-find" data-keep placeholder="Find an addon" aria-label="Find an addon" oninput="findAddons()"></div>'
    : "";
  const content = '<h1 class="visually-hidden">Addons</h1>' +
    managerJobOutcome(job, new Set(enabled)) +
    panelHoldsNotice(options.holds ?? []) +
    (liveSwitch(job) ? "" : managerJobBlock(job, null)) +
    search +
    groups +
    (search ? '<div class="card empty" id="addon-none" hidden>No addon matches.</div>' : "");

  return managerPage("CloudPanel Addons", content, update, {
    ...options, extraCss: ADDON_GROUPS_CSS, extraScript: ADDON_GROUPS_JS, onJobUpdate: "paintAddonJob",
  });
}

const changelogLink = (version: string, text: string): string =>
  `<a class="update-link" href="${esc(changelogUrl(version))}" target="_blank" rel="noopener noreferrer">${text}</a>`;

/** What the installed release changed, read or not, so a note read once can be found again. */
function releaseChangesCard(version: string, head: boolean): string {
  const changes = releaseChanges(version);
  if (!changes) return "";
  const rows = changes.addons.map(({ name, isNew, notes }) => {
    const { title, description } = ADDONS[name]!;
    return `<li id="release-changes-${esc(name)}"><h3>${esc(title)}${isNew ? '<span class="update-new">New</span>' : ""}</h3>
      <div>${(notes.length ? notes : [description ?? ""]).map((note) => `<p>${esc(note)}</p>`).join("")}</div></li>`;
  }).join("");
  const title = `What changed in v${esc(changes.release)}`;
  return `<section class="card" id="release-changes">
    ${head ? `<div class="update-list-head"><h2>${title}</h2>${changelogLink(releaseLine(version) === changes.release ? version : changes.release, "Full changelog")}</div>` : `<h2 class="visually-hidden">${title}</h2>`}
    <ul class="update-list">${rows}</ul>
  </section>`;
}

const UPDATE_ARROW = '<svg class="update-arrow" viewBox="0 0 20 16" width="20" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M2 8h15M12 3l5 5-5 5"/></svg>';

/** A GET only shows the release; installation still requires a guarded POST. */
export function updatePage(
  info: CliUpdateInfo | null,
  currentVersion = CLI_VERSION,
  options: ManagerPageOptions & { enabled?: string[] } = {},
): Response {
  const update = info?.hasUpdate ? info : null;
  const live = liveManagerJob(options.job ?? null);
  const updating = live?.kind === "update" ? live : null;
  const installed = (info?.current ?? currentVersion).replace(/^v/, "");
  // Up to date, the version above is the one the list is about, so the list needs no heading of its own.
  const one = !update && releaseChanges(installed)?.release === releaseLine(installed);
  const state = update ? null
    : info ? ["Up to date", "is-ok"] : [currentVersion === DEV_VERSION ? "Development build" : "Unable to check for updates", ""];
  const content = `<div class="update-page">
  <h1 class="visually-hidden">Update CloudPanel Addons</h1>
  ${managerJobOutcome(options.job ?? null, options.enabled ? new Set(options.enabled) : null, "/addons/")}
  ${managerJobBlock(options.job ?? null, "update")}
  <article class="card update-now" data-manager-job-card="update">
    <div class="update-head">
      <h2><span class="update-name">CloudPanel Addons</span>
        <span class="visually-hidden">installed</span> <span${update ? ' class="update-from"' : ""}>v${esc(installed)}</span>${update
          ? ` <span class="update-to">${UPDATE_ARROW} <span class="visually-hidden">latest release, changelog of</span> ${changelogLink(update.latest, `v${esc(update.latest)}`)}${update.urgent ? ' <span class="update-state is-urgent">Urgent release</span>' : ""}</span>` : ""}
        ${state ? `<span class="update-state ${state[1]}">${state[0]}</span>` : ""}</h2>
      <div class="update-do">
        ${update ? `<button class="btn btn-primary" type="button" onclick="updateNow(this)"${live ? " disabled" : ""}>Install update</button>`
          : changelogLink(installed, one ? "Full changelog" : "Changelog")}
      </div>
    </div>${update || updating ? `
    <div class="update-progress" data-manager-job-status aria-live="polite"${updating ? "" : " hidden"}>
      <p class="step" id="job-step">${esc(updating?.step ?? "")}</p>
      <details data-user-closed="true"><summary>Output</summary><pre id="job-log">(no output yet)</pre></details>
    </div>` : ""}
    ${live && !updating ? '<p class="update-hint">Waiting for another addon operation to finish.</p>' : ""}
  </article>
  ${releaseChangesCard(installed, !one)}
</div>`;
  // No update notice in the header: its Update button leads here.
  return managerPage("Update CloudPanel Addons", content, null, { ...options, tab: "updates", extraCss: UPDATE_PAGE_CSS });
}

export function notFoundPage(update?: UpdateNotice | null, options: ManagerPageOptions = {}): Response {
  const content = `<div class="page-heading"><h1>Page not found</h1></div>
  <div class="card empty">The page may have moved or been removed.</div>`;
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
    extraScript: `${CLOUDFLARE_TOKEN_EDIT_JS}\n${SETUP_PAGE_JS}`,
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
  options: ManagerPageOptions & { tab?: "access" | "setup" | "updates"; badge?: ViewerBadge | null; extraCss?: string; extraScript?: string; onJobUpdate?: string; status?: number },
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
watchJob('${escJs(live.id)}', managerJobTarget ? managerJobTarget.closest('[data-manager-job-card]') : null, managerJobFinished${options.onJobUpdate ? `, ${options.onJobUpdate}` : ""});
` : ""),
    updateNotice: update,
  }), { csrf: options.csrf, ...(options.status ? { status: options.status } : {}) });
}

function describeJob(job: ManagerJobView): string {
  if (job.kind === "update") return "Updating clp-addons";
  const verb = job.kind === "disable" ? "Disabling" : "Enabling";
  return `${verb} ${job.addon || plural(job.addons?.length ?? 0, "addon")}`;
}
