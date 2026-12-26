// What an administrator meets after an install or update. While nobody has
// answered the usage-sharing question it has two steps: that question, then the
// guides, or what an update changed. Later updates show only what changed. And
// the bar on a page Setup sent them to, with the way back.
import { esc } from "../lib/app-http";
import { SETUP_PATH } from "../lib/app-ui";
import { actionKey, asksUsageSharing, enableKey, pressingActions, updateEntries, type SetupView, type UpdateEntry } from "./setup";
import { guideItems, hasOpenStep, SETUP_GUIDES } from "./setup-guides";
import { setupShows, USAGE_ASK_HTML, USAGE_PRIVACY, WARN_ICON, usagePayloadHtml } from "./setup-view";

const MAX_ACTIONS = 3;
const MAX_ENTRIES = 6;
/** Rows kept for addons that are new and off, which a long list of changes would push out. */
const MAX_ADDED = 2;

const CLOSE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>';
const GO_ICON = '<svg class="guide-go" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>';

interface Page {
  id: "consent" | "guides" | "update";
  title: string;
  note: string;
  /** Has a close button, and Esc closes it. Without, only its own buttons answer it. */
  closable?: true;
  body: string;
  foot: string;
}

function pageHtml(page: Page, index: number, pages: Page[]): string {
  const step = pages.length > 1 ? `Step ${index + 1} of ${pages.length}` : "";
  return `<section class="guide-page" data-guide-page="${page.id}">
    <div class="dialog-header guide-head">
      <div class="guide-head-text">
        ${step ? `<p class="guide-step" id="clp-guide-step-${page.id}">${step}</p>` : ""}
        <h2 class="guide-title" id="clp-guide-${page.id}"${step ? ` aria-describedby="clp-guide-step-${page.id}"` : ""}>${esc(page.title)}</h2>
        ${page.note ? `<p class="guide-sub">${esc(page.note)}</p>` : ""}
      </div>
      ${page.closable ? `<button class="guide-x" type="button" data-guide-finish aria-label="Close">${CLOSE_ICON}</button>` : ""}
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
    body: `<p class="guide-text">${USAGE_ASK_HTML}</p>
      <p class="guide-text">${esc(USAGE_PRIVACY)} You can change your answer at the bottom of Setup.</p>
      <details class="guide-more"><summary>Show exactly what is sent</summary>${usagePayloadHtml(sharing)}</details>`,
    foot: `<button class="btn" type="button" data-guide-share="false">Don't share</button>
      <button class="btn" type="button" data-guide-share="true">Share usage</button>`,
  };
}

/** The guides to pick from, none picked. One already started or with nothing left to do says so. */
function guidesPage(view: SetupView): Page {
  const picks = SETUP_GUIDES.map((guide) => {
    const known = view.guides?.includes(guide.id) ? "You already started this one." : hasOpenStep(guideItems(view, guide)) ? "" : "Nothing is left to do here.";
    const id = `clp-guide-pick-${guide.id}`;
    return `<label class="guide-pick"><input type="checkbox" data-guide-pick="${esc(guide.id)}" aria-labelledby="${id}" aria-describedby="${id}-about">
      <strong id="${id}">${esc(guide.title)}</strong><small id="${id}-about">${esc(guide.description)}${known ? ` <em>${known}</em>` : ""}</small></label>`;
  }).join("");
  return {
    id: "guides",
    title: "What do you want to do?",
    note: "Pick as many guides as you like. A guide only shows its steps: nothing on this server changes until you act on one.",
    body: `<div class="guide-picks" role="group" aria-labelledby="clp-guide-guides">${picks}</div>`,
    foot: `<button class="btn" type="button" data-guide-finish>No guide, just let me look around</button>
      <button class="btn btn-primary" type="button" data-guide-start="${SETUP_PATH}" disabled>Start</button>`,
  };
}

/** Leads to the addon on the Addons page, with its notes open there when it is on and has any. */
function entryRow(entry: UpdateEntry): string {
  const title = `<strong>${esc(entry.title)}</strong>`;
  const count = entry.notes.length;
  const mark = entry.kind === "new" ? '<span class="badge tone-info">New</span>' : count > 1 ? `<span class="guide-count">${count} changes</span>` : "";
  return `<li><a class="guide-row" href="/addons/#addon-${entry.enabled && count ? "notes-" : ""}${esc(entry.name)}">
      <span class="guide-row-text"><span class="guide-row-head">${title}${mark}</span><small>${esc(entry.kind === "new" ? entry.description : entry.notes[0]!)}</small></span>${GO_ICON}
    </a></li>`;
}

/** `first`: the first pop-up of a server that was never asked, whose administrator has not heard of the guides either. */
function updatePage(view: SetupView, entries: UpdateEntry[], version: string, first: boolean): Page {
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
    note: "",
    closable: true,
    body: `${actions ? `<ul class="guide-list guide-actions" aria-label="Action needed">${actions}</ul>${moreActions > 0 ? `<p class="guide-note">And ${moreActions} more in Setup.</p>` : ""}` : ""}
      <ul class="guide-list">${shown.map(entryRow).join("")}</ul>
      ${moreEntries > 0 ? `<p class="guide-note">And ${moreEntries} more on the <a href="/addons/">Addons page</a>.</p>` : ""}
      <p class="guide-note">You can read the latest of these again on the <a href="/addons/update#release-changes">Updates page</a>.</p>
      ${first ? `<p class="guide-note"><a href="${SETUP_PATH}">Setup</a> has step-by-step guides, such as securing this server. None starts by itself.</p>` : ""}`,
    foot: `${setupShows(view) ? `<a class="btn" href="${SETUP_PATH}">Open Setup</a>` : ""}<button class="btn btn-primary" type="button" data-guide-finish>Got it</button>`,
  };
}

/** The pop-up for one administrator, every page rendered here and shown one at a time; empty when there is nothing to show. */
export function firstRunHtml(view: SetupView, release: string, user = ""): string {
  const version = release.replace(/^v/, "");
  const first = asksUsageSharing(view);
  const entries = updateEntries(view, release);
  const pages = [
    ...first ? [consentPage(view.usageSharing!, entries.length ? `What's new in v${version} comes next.` : `CloudPanel Addons v${version} is installed.`)] : [],
    ...entries.length ? [updatePage(view, entries, version, first)] : first ? [guidesPage(view)] : [],
  ];
  if (!pages.length) return "";
  return `<dialog class="guide-pop" id="clp-guide-pop" aria-labelledby="clp-guide-${pages[0]!.id}" data-release="${esc(release)}" data-user="${esc(user)}">
    ${pages.map(pageHtml).join("")}
  </dialog>`;
}

/** The bar on the page a Setup link opened, naming the step it came from. */
export function returnBarHtml(view: SetupView, id: string): string {
  const step = SETUP_GUIDES.flatMap((guide) => guideItems(view, guide)).find((item) => item.id === id || enableKey(item.id) === id);
  const title = id.startsWith("action:") ? view.actions.find((item) => actionKey(item.id) === id)?.title : step?.title;
  const note = step?.addon && id !== step.id ? step.addon.enabled ? `${step.addon.title} is on. Go back to finish this step.` : `Once ${step.addon.title} is on, go back to this step.`
    : step?.manual ? "Mark it as done when you go back." : "Setup checks it again when you go back.";
  return `<div class="guide-bar" role="region" aria-label="Back to Setup">
    <div class="guide-bar-inner">
      <p class="guide-bar-text"><span class="guide-bar-kicker">Setup</span>${title ? ` <strong>${esc(title)}</strong>` : ""}
        <span class="guide-bar-note">${esc(note)}</span></p>
      <a class="btn btn-primary" href="/addons/setup#${esc(encodeURIComponent(step?.id ?? id))}" data-guide-back>Back to Setup</a>
      <button class="guide-x" type="button" data-guide-close aria-label="Close">${CLOSE_ICON}</button>
    </div>
  </div>`;
}
