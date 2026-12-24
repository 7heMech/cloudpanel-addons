// What an administrator meets after an install or update: usage sharing while
// it is unanswered, and after an update what changed. And the bar on a page
// Setup sent them to, with the way back.
import { esc } from "../lib/app-http";
import { SETUP_PATH } from "../lib/app-ui";
import { actionKey, pressingActions, updateEntries, type SetupView, type UpdateEntry } from "./setup";
import { guideItems, SETUP_GUIDES } from "./setup-guides";
import { setupShows, USAGE_ASK_HTML, USAGE_PRIVACY, WARN_ICON, usagePayloadHtml } from "./setup-view";

const MAX_ACTIONS = 3;
const MAX_ENTRIES = 6;
/** Rows kept for addons that are new and off, which a long list of changes would push out. */
const MAX_ADDED = 2;

const CLOSE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>';
const GO_ICON = '<svg class="guide-go" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>';

interface Page {
  id: "consent" | "update";
  title: string;
  note: string;
  /** What the close button and Esc do here. */
  close: { outcome: "later" | "seen"; label: string };
  body: string;
  foot: string;
}

function pageHtml(page: Page): string {
  return `<section class="guide-page" data-guide-page="${page.id}">
    <div class="dialog-header guide-head">
      <div class="guide-head-text">
        <h2 class="guide-title" id="clp-guide-${page.id}">${esc(page.title)}</h2>
        ${page.note ? `<p class="guide-sub">${esc(page.note)}</p>` : ""}
      </div>
      <button class="guide-x" type="button" data-guide-finish="${page.close.outcome}" aria-label="${esc(page.close.label)}">${CLOSE_ICON}</button>
    </div>
    <div class="guide-body">${page.body}</div>
    <div class="actions dialog-actions guide-foot">${page.foot}</div>
  </section>`;
}

function consentPage(sharing: NonNullable<SetupView["usageSharing"]>, note: string): Page {
  return {
    id: "consent",
    title: "Help decide which addons get maintained",
    note,
    close: { outcome: "later", label: "Ask later" },
    body: `<p class="guide-text">${USAGE_ASK_HTML}</p>
      <p class="guide-text">${esc(USAGE_PRIVACY)} You can change your answer at the bottom of Setup.</p>
      <details class="guide-more"><summary>Show exactly what is sent</summary>${usagePayloadHtml(sharing)}</details>`,
    foot: `<button class="guide-textbtn" type="button" data-guide-finish="later">Ask later</button>
      <button class="btn" type="button" data-guide-share="false">Don't share</button>
      <button class="btn" type="button" data-guide-share="true">Share usage</button>`,
  };
}

/** Opens the addon's row on the Addons page, which has every note and keeps them until the addon is opened. */
function entryRow(entry: UpdateEntry): string {
  const title = `<strong>${esc(entry.title)}</strong>`;
  const count = entry.notes.length;
  const mark = entry.kind === "new" ? '<span class="badge tone-info">New</span>' : count > 1 ? `<span class="guide-count">${count} changes</span>` : "";
  return `<li><a class="guide-row" href="/addons/#addon-${esc(entry.name)}">
      <span class="guide-row-text"><span class="guide-row-head">${title}${mark}</span><small>${esc(entry.kind === "new" ? entry.description : entry.notes[0]!)}</small></span>${GO_ICON}
    </a></li>`;
}

function updatePage(view: SetupView, entries: UpdateEntry[], version: string, note: string): Page {
  const pressing = pressingActions(view);
  const actions = pressing.slice(0, MAX_ACTIONS).map((item) => `<li><a class="guide-row is-warn" href="${SETUP_PATH}#${esc(encodeURIComponent(actionKey(item.id)))}">
      <span class="guide-mark" role="img" aria-label="Action needed">${WARN_ICON}</span>
      <span class="guide-row-text"><strong>${esc(item.title)}</strong><small>${esc(item.reason)}</small></span>${GO_ICON}
    </a></li>`).join("");
  const moreActions = pressing.length - MAX_ACTIONS;
  const on = entries.filter((entry) => entry.enabled);
  const enabled = [...on.filter((entry) => entry.kind === "changed"), ...on.filter((entry) => entry.kind === "new")];
  const off = entries.filter((entry) => !entry.enabled);
  const enabledShown = enabled.slice(0, MAX_ENTRIES - Math.min(off.length, MAX_ADDED));
  const shown = [...enabledShown, ...off.slice(0, MAX_ENTRIES - enabledShown.length)];
  const moreEntries = entries.length - shown.length;
  return {
    id: "update",
    title: `What's new in v${version}`,
    note,
    close: { outcome: "seen", label: "Close" },
    body: `${actions ? `<ul class="guide-list guide-actions" aria-label="Action needed">${actions}</ul>${moreActions > 0 ? `<p class="guide-note">And ${moreActions} more in Setup.</p>` : ""}` : ""}
      <ul class="guide-list">${shown.map(entryRow).join("")}</ul>
      ${moreEntries > 0 ? `<p class="guide-note">And ${moreEntries} more on the <a href="/addons/">Addons page</a>.</p>` : ""}
      <p class="guide-note">You can read the latest of these again on the <a href="/addons/update#release-changes">Updates page</a>.</p>`,
    foot: `${setupShows(view) ? `<a class="btn" href="${SETUP_PATH}">Open Setup</a>` : ""}<button class="btn btn-primary" type="button" data-guide-finish="seen">Got it</button>`,
  };
}

/** The pop-up for one administrator, every page rendered here and shown one at a time; empty when there is nothing to show. */
export function firstRunHtml(view: SetupView, release: string, user = ""): string {
  const version = release.replace(/^v/, "");
  const sharing = view.usageSharing && !view.usageSharing.answered ? view.usageSharing : null;
  const entries = updateEntries(view, release);
  const both = sharing !== null && entries.length > 0;
  const pages = [
    ...sharing ? [consentPage(sharing, both ? `Step 1 of 2. What's new in v${version} comes next.` : `CloudPanel Addons v${version} is installed.`)] : [],
    ...entries.length ? [updatePage(view, entries, version, both ? "Step 2 of 2" : "")] : [],
  ];
  if (!pages.length) return "";
  return `<dialog class="guide-pop" id="clp-guide-pop" aria-labelledby="clp-guide-${pages[0]!.id}" data-release="${esc(release)}" data-user="${esc(user)}">
    ${pages.map(pageHtml).join("")}
  </dialog>`;
}

/** The bar on the page a Setup link opened, naming the step it came from. */
export function returnBarHtml(view: SetupView, id: string): string {
  const step = SETUP_GUIDES.flatMap((guide) => guideItems(view, guide)).find((item) => item.id === id);
  const title = id.startsWith("action:") ? view.actions.find((item) => actionKey(item.id) === id)?.title : step?.title;
  return `<div class="guide-bar" role="region" aria-label="Back to Setup">
    <div class="guide-bar-inner">
      <p class="guide-bar-text"><span class="guide-bar-kicker">Setup</span>${title ? ` <strong>${esc(title)}</strong>` : ""}
        <span class="guide-bar-note">${step?.manual ? "Mark it as done when you go back." : "Setup checks it again when you go back."}</span></p>
      <a class="btn btn-primary" href="/addons/setup#${esc(encodeURIComponent(id))}" data-guide-back>Back to Setup</a>
      <button class="guide-x" type="button" data-guide-close aria-label="Close">${CLOSE_ICON}</button>
    </div>
  </div>`;
}
