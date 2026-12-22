// What an administrator meets after an install or update: usage sharing while
// it is unanswered, then what Setup has open, each row opening Setup at it.
// And the bar on a page Setup sent them to, with the way back.
import { esc } from "../lib/app-http";
import { SETUP_LEVELS, type SetupLevel } from "../lib/addon-definition";
import { actionKey, orderPathSteps, type SetupItem, type SetupView } from "./setup";
import { MARK, USAGE_ASK_HTML, USAGE_PRIVACY, WARN_ICON, usagePayloadHtml } from "./setup-view";

const MAX_ROWS = 6;

const CLOSE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>';
const GO_ICON = '<svg class="guide-go" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>';

interface Row { id: string; title: string; reason: string; warn: boolean }

/** One row a step, except that the steps an addon still off would take on share one, since enabling it comes first for all of them. */
function stepRows(steps: SetupItem[]): Row[] {
  const offOf = (step: SetupItem) => step.addon && !step.addon.enabled ? step.addon : null;
  return steps.flatMap((step): Row[] => {
    const off = offOf(step);
    const shared = off ? steps.filter((other) => offOf(other)?.name === off.name) : [];
    if (!off || shared.length < 2) return [{ id: step.id, title: step.title, reason: step.reason, warn: false }];
    return shared[0] === step ? [{ id: step.id, title: `Enable ${off.title}`, reason: shared.map((other) => other.title).join(", "), warn: false }] : [];
  });
}

/** Action needed first, then open steps in Setup's order, the ones not listed before ahead of the rest. */
function openRows(view: SetupView): Row[] {
  const seen = new Set(view.firstRun?.seen ?? []);
  const levels = Object.keys(SETUP_LEVELS) as SetupLevel[];
  const steps = levels.flatMap((level) => orderPathSteps(view.steps.filter((step) => step.level === level)))
    .filter((step) => step.state === "todo");
  return [
    ...view.actions.map((item) => ({ id: actionKey(item.id), title: item.title, reason: item.reason, warn: true })),
    ...stepRows(steps.filter((step) => !seen.has(step.id))),
    ...stepRows(steps.filter((step) => seen.has(step.id))),
  ];
}

function consentPage(view: SetupView): string {
  const sharing = view.usageSharing;
  if (!sharing || sharing.answered) return "";
  return `<section class="guide-page" data-guide-page="consent">
    <h3 class="guide-title">Help decide which addons get maintained</h3>
    <p class="guide-text">${USAGE_ASK_HTML}</p>
    <p class="guide-text">${esc(USAGE_PRIVACY)} You can change your answer at the bottom of Setup.</p>
    <details class="guide-more"><summary>Show exactly what is sent</summary>${usagePayloadHtml(sharing)}</details>
    <div class="guide-choice">
      <button class="btn" type="button" data-guide-share="true">Share usage</button>
      <button class="btn" type="button" data-guide-share="false">Don't share</button>
    </div>
  </section>`;
}

function openPage(view: SetupView): string {
  const rows = openRows(view);
  if (!rows.length) return "";
  const shown = rows.slice(0, MAX_ROWS).map((row) => `<li><a class="guide-row${row.warn ? " is-warn" : ""}" href="/addons/setup#${esc(encodeURIComponent(row.id))}">
      <span class="guide-mark"${row.warn ? ' role="img" aria-label="Action needed"' : ' aria-hidden="true"'}>${row.warn ? WARN_ICON : MARK.todo}</span>
      <span class="guide-row-text"><strong>${esc(row.title)}</strong><small>${esc(row.reason)}</small></span>${GO_ICON}
    </a></li>`).join("");
  const more = rows.length - MAX_ROWS;
  return `<section class="guide-page" data-guide-page="open">
    <h3 class="guide-title">What Setup has open</h3>
    <p class="guide-text">Suggestions checked against this server. Skip any in Setup that do not fit.</p>
    <ul class="guide-list">${shown}</ul>
    ${more > 0 ? `<p class="guide-note">And ${more} more in Setup.</p>` : ""}
  </section>`;
}

/** The pop-up for one administrator, every page rendered here and shown one at a time; empty when there is nothing to show. */
export function firstRunHtml(view: SetupView, release: string, user = ""): string {
  const pages = [consentPage(view), openPage(view)].filter(Boolean);
  if (!pages.length) return "";
  return `<dialog class="guide-pop" id="clp-guide-pop" aria-labelledby="clp-guide-title" data-release="${esc(release)}" data-user="${esc(user)}">
    <div class="dialog-header guide-head">
      <div class="guide-head-text">
        <h2 id="clp-guide-title">Setup</h2>
        <p class="guide-sub">Addons v${esc(release.replace(/^v/, ""))} is installed.</p>
      </div>
      <button class="guide-x" type="button" data-guide-later aria-label="Ask me later">${CLOSE_ICON}</button>
    </div>
    <div class="guide-body">${pages.join("")}</div>
    <div class="actions dialog-actions guide-foot">
      <div class="guide-links">
        <button class="guide-textbtn" type="button" data-guide-later>Ask me later</button>
        <button class="guide-textbtn" type="button" data-guide-seen>I'll check it out in Setup</button>
      </div>
      <a class="btn" href="/addons/setup" data-guide-open>Open Setup</a>
    </div>
  </dialog>`;
}

/** The bar on the page a Setup link opened, naming the step it came from. */
export function returnBarHtml(view: SetupView, id: string): string {
  const title = id.startsWith("action:")
    ? view.actions.find((item) => actionKey(item.id) === id)?.title
    : view.steps.find((step) => step.id === id)?.title;
  return `<div class="guide-bar" role="region" aria-label="Back to Setup">
    <div class="guide-bar-inner">
      <p class="guide-bar-text"><span class="guide-bar-kicker">Setup</span>${title ? ` <strong>${esc(title)}</strong>` : ""}
        <span class="guide-bar-note">Setup checks it again when you go back.</span></p>
      <a class="btn btn-primary" href="/addons/setup#${esc(encodeURIComponent(id))}" data-guide-back>Back to Setup</a>
      <button class="guide-x" type="button" data-guide-close aria-label="Close">${CLOSE_ICON}</button>
    </div>
  </div>`;
}
