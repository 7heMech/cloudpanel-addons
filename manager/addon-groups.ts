// The Addons page's Enabled and Available groups: an enabled addon opens its
// page, one that is off is picked, and one job enables or disables the picked.
import { esc } from "../lib/app-http";
import { plural } from "../lib/app-ui";
import { compareNatural } from "../lib/compare";
import type { AddonNews } from "../lib/addon-definition";
import type { EnableNotice } from "../lib/addon-changes";
import type { AddonProgress, ManagerJobView } from "./action";

/** Where unread notes open: under their row, or in a card above the list. The manager serves the first; the preview shows the other with `?changes=b`. */
export const CHANGES_PLACES = ["a", "b"] as const;
export type ChangesPlace = typeof CHANGES_PLACES[number];

export type AddonFacts = {
  name: string;
  title: string;
  description: string;
  enabled: boolean;
  recommended: boolean;
  /** Its page, only while it is enabled. */
  href: string | null;
  locked: boolean;
  /** How root unlocks it. */
  unlock: string;
  notice: AddonNews | null;
  /** The article's id and data attributes, which the page's script reads. */
  itemAttrs: string;
  /** Null while it is enabled. */
  enabling: EnableNotice | null;
  disabling: string[];
};

const CHEVRON = '<svg class="addon-go" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M6 3l5 5-5 5"/></svg>';

const STATES: Record<string, Record<string, string>> = {
  enable: { queued: "Waiting", running: "Enabling", done: "Enabled", failed: "Failed" },
  disable: { queued: "Waiting", running: "Disabling", done: "Disabled", failed: "Failed" },
};

/** An enable or disable that has not ended. */
export const liveSwitch = (job: ManagerJobView | null): ManagerJobView | null =>
  job && job.kind !== "update" && (job.state === "queued" || job.state === "running") ? job : null;

/** Whether a failed one still ended up as asked, as an addon whose last step failed does. */
const switchedAnyway = (job: ManagerJobView, item: AddonProgress): boolean => item.enabled === (job.kind === "enable");

/** The checkbox lies unseen over the whole row, whose highlight shows it. */
function pickHtml(addon: AddonFacts, checked: boolean, busy: boolean): string {
  const asks = addon.enabled ? { lines: addon.disabling } : addon.enabling;
  return `<input class="addon-pick" type="checkbox" autocomplete="off" value="${esc(addon.name)}" data-title="${esc(addon.title)}" data-asks="${esc(JSON.stringify(asks))}"
      aria-label="${addon.enabled ? "Disable" : "Enable"} ${esc(addon.title)}" aria-describedby="addon-about-${esc(addon.name)}"${checked ? " checked" : ""}${busy ? " disabled" : ""}${addon.enabled ? " hidden" : ""}>`;
}

const notesOf = (addon: AddonFacts): string[] => (addon.enabled && addon.notice?.notes) || [];

function noticeBadge(addon: AddonFacts, place: ChangesPlace): string {
  const isNew = addon.notice?.kind === "new";
  const count = plural(notesOf(addon).length, "change");
  if (!notesOf(addon).length) return isNew ? '<span class="addon-badge addon-news">New</span>' : "";
  const does = place === "a" ? `aria-expanded="false" aria-controls="addon-notes-${esc(addon.name)}" onclick="toggleNotes(this)"` : 'onclick="openChanges(this)"';
  return `<button class="addon-badge" type="button" data-notes aria-label="${isNew ? "New: " : ""}${count} in ${esc(addon.title)}" ${does}>${isNew ? "New" : count}</button>`;
}

function itemHtml(addon: AddonFacts, job: ManagerJobView | null, place: ChangesPlace): string {
  const live = liveSwitch(job) !== null;
  const progress = job?.state === "done" ? undefined : job?.addons?.find((item) => item.name === addon.name);
  // The record is of then: one that has since been switched another way is no failure now.
  const shown = progress && (live || (progress.state === "failed" && addon.enabled !== (job!.kind === "enable") && !switchedAnyway(job!, progress))) ? progress.state : null;
  const pick = addon.enabled && addon.locked ? "" : pickHtml(addon, shown === "failed" && !addon.enabled, live);
  const lock = addon.enabled && addon.locked
    ? `<button class="addon-lock" type="button" aria-disabled="true" hidden data-unlock="${esc(addon.unlock)}" title="${esc(addon.unlock)}" onclick="notify(this.dataset.unlock, 'warn')" aria-label="${esc(addon.title)} is locked by root">Locked</button>` : "";
  return `<article class="addon-item ${addon.enabled ? "is-on" : "is-off"}"${addon.itemAttrs}>
    ${pick}
    <h3 class="addon-name">${addon.href ? `<a href="${esc(addon.href)}">${esc(addon.title)}</a>` : esc(addon.title)}${
      noticeBadge(addon, place)}${!addon.enabled && addon.recommended ? '<span class="addon-badge tone-info">Recommended</span>' : ""}</h3>
    <div class="addon-slot">${shown ? `<span class="badge addon-state state-${shown}">${STATES[job!.kind]![shown]}</span>` : ""}${addon.href ? CHEVRON : ""}${lock}</div>
    <p class="addon-text" id="addon-about-${esc(addon.name)}">${esc(addon.description)}</p>${place === "a" && notesOf(addon).length ? `
    <ul class="release-notes addon-notes" id="addon-notes-${esc(addon.name)}" hidden>${notesOf(addon).map((note) => `<li>${esc(note)}</li>`).join("")}</ul>` : ""}
  </article>`;
}

/** Beside a group's name: what is picked, or how far its job is. */
function groupHtml(kind: "enable" | "disable", addons: AddonFacts[], job: ManagerJobView | null, place: ChangesPlace): string {
  if (!addons.length) return "";
  const running = liveSwitch(job);
  const live = running?.kind === kind ? running.addons ?? [] : null;
  const ended = live?.filter((item) => item.state === "done" || item.state === "failed").length ?? 0;
  const text = !live ? "" : live.length > 1 ? `${STATES[kind]!.running} ${Math.min(live.length, ended + 1)} of ${live.length}` : STATES[kind]!.running!;
  const disabling = kind === "disable";
  const hint = disabling ? "Select to disable" : "Select the ones you want";
  return `<form class="card addon-group" data-group="${kind}" onsubmit="changePicked(event, this)">
    <header class="addon-head" data-manager-job-card="">
      <h2>${disabling ? "Enabled" : "Available"} <span class="hint">${addons.length}</span></h2>
      <div class="addon-basket">
        <span class="addon-picked" id="addon-picked-${kind}" role="status" data-picked data-hint="${hint}">${disabling || running ? "" : hint}</span>
        ${disabling ? `<button class="btn addon-quiet" type="button" data-disable-mode${running ? " disabled" : ""} onclick="disableMode(true)">Disable addons</button>` : ""}
        <button class="btn addon-quiet" type="button" data-clear hidden onclick="${disabling ? "disableMode(false)" : "clearPicked(this.form)"}">${disabling ? "Cancel" : "Clear"}</button>
        <button class="btn ${disabling ? "btn-danger" : "btn-primary"}" type="submit" data-apply aria-describedby="addon-picked-${kind}" hidden>${disabling ? "Disable" : "Enable"}</button>
      </div>
      <div class="addon-progress"${live ? " data-manager-job-status" : " hidden"}>
        <span role="status" data-progress>${esc(text)}</span>
        <details data-user-closed="true"><summary>Output</summary><pre${live ? ' id="job-log"' : ""}>(no output yet)</pre></details>
      </div>
    </header>
    <div class="addon-items">${addons.map((addon) => itemHtml(addon, job, place)).join("")}</div>
  </form>`;
}

/** The addons with unread notes, for the Updates page's own list of changes. */
export const changedAddons = (addons: AddonFacts[]) => addons
  .filter((addon) => notesOf(addon).length)
  .sort(byTitle)
  .map((addon) => ({ name: addon.name, isNew: addon.notice!.kind === "new", notes: addon.notice!.notes }));

/** Folded to one line, since the page is for opening addons; inside is the Updates page's list. */
function changesHtml(on: AddonFacts[], listHtml: string): string {
  const changed = on.filter((addon) => notesOf(addon).length);
  if (!changed.length) return "";
  return `<section class="card release-changes addon-changes" id="addon-changes"><details id="addon-changes-open"><summary onclick="readChanges(this)"><strong>What changed</strong> <span class="addon-changes-names">${changed
    .map((addon) => `<span data-changed="${esc(addon.name)}">${esc(addon.title)}</span>`).join("")}</span></summary>${listHtml}</details></section>`;
}

const byTitle = (a: AddonFacts, b: AddonFacts) => compareNatural(a.title, b.title);

export function addonGroupsHtml(addons: AddonFacts[], job: ManagerJobView | null, place: ChangesPlace, changes: string, empty: string): string {
  // Nothing changes its place before the whole job has ended.
  const running = liveSwitch(job);
  const moving = new Set(running?.addons?.map((item) => item.name));
  const held = running?.kind === "disable";
  const facts = addons.map((addon) => moving.has(addon.name) && addon.enabled !== held ? { ...addon, enabled: held, href: null } : addon)
    .sort((a, b) => Number(!b.enabled && b.recommended) - Number(!a.enabled && a.recommended) || byTitle(a, b));
  const on = facts.filter((addon) => addon.enabled);
  const off = facts.filter((addon) => !addon.enabled);
  // Addons on their way out are listed still, and those on their way in are on.
  const none = !on.length && !addons.some((addon) => addon.enabled);
  return `${none ? empty : ""}${place === "b" ? changesHtml(on, changes) : ""}${groupHtml("disable", on, job, place)}${groupHtml("enable", off, job, place)}`;
}

/** "A, B, and C"; the binary has no Intl. */
export const titleList = (titles: string[]): string =>
  titles.length > 2 ? `${titles.slice(0, -1).join(", ")}, and ${titles.at(-1)}` : titles.join(" and ");

/**
 * Which failed and why, which never ran because the job stopped, and what is on
 * or off all the same. `on` has the addons that are on now, where the page
 * knows: what was switched since the job is left out. Empty when that is all.
 */
export function switchOutcomeHtml(job: ManagerJobView, what: string, on: ReadonlySet<string> | null, page = ""): string {
  const wanted = job.kind === "enable";
  const now = wanted ? "on" : "off";
  const isNow = (item: AddonProgress, state: boolean) => !on || on.has(item.name) === state;
  const all = job.addons ?? [];
  const of = (state: AddonProgress["state"]) => all.filter((item) => item.state === state);
  const failed = of("failed").filter((item) => item.enabled === undefined || isNow(item, item.enabled));
  const running = of("running");
  const queued = of("queued").filter((item) => isNow(item, !wanted));
  const done = of("done").filter((item) => isNow(item, wanted));
  if (!failed.length && !running.length && !queued.length) return "";
  const line = (items: AddonProgress[], text: string) => items.length ? `<p>${esc(titleList(items.map((item) => item.title)))} ${text}.</p>` : "";
  // A runner that was killed left its reason on the job alone.
  const stopped = (running.length || queued.length) && !of("failed").some((item) => item.error && job.error.includes(item.error))
    ? `<p><strong>${esc(what)} stopped early.</strong> ${esc(job.error || "No reason was recorded.")}</p>` : "";
  return stopped + failed.map((item) => {
    const name = `<a href="${page}#addon-${esc(item.name)}">${esc(item.title)}</a>`;
    const reason = esc(item.error || "No reason was recorded.");
    return (on ? on.has(item.name) === wanted : switchedAnyway(job, item))
      ? `<p><strong>${name} is ${now}, but its last step failed.</strong> ${reason}</p>`
      : `<p><strong>${name} was not ${esc(job.kind)}d.</strong> ${reason}</p>`;
  }).join("") + (all.length > 1
    ? line(running, "did not finish") + line(queued, "did not run") + line(done, `${done.length > 1 ? "are" : "is"} ${now}`) : "");
}
