// Preview-only layouts of the Addons page, for choosing one: `?variant=tiles`
// and `?variant=list` in tools/preview-ui.ts pick them; the manager never does.
import { esc } from "../lib/app-http";
import type { AddonNews } from "../lib/addon-definition";
import type { EnableNotice } from "../lib/addon-changes";
import type { ManagerJobView } from "./action";

import VARIANTS_CSS from "./addon-variants.css" with { type: "text" };
import VARIANTS_JS from "./addon-variants.client.js" with { type: "text" };

export const ADDONS_VARIANTS = ["tiles", "list"] as const;
export type AddonsVariant = typeof ADDONS_VARIANTS[number];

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
  rowAttrs: string;
  /** Null while it is enabled. */
  enabling: EnableNotice | null;
  disabling: string[];
};

/** A job for several addons, which the manager's own job runner does not have yet. */
export type AddonProgress = { name: string; title: string; state: "queued" | "running" | "done" | "failed"; error: string };
export type SeveralJob = ManagerJobView & { addons?: AddonProgress[] };

export const addonsVariantCss = VARIANTS_CSS;
export const addonsVariantJs = VARIANTS_JS;

const CHEVRON = '<svg class="addon-go" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M6 3l5 5-5 5"/></svg>';

const STATES: Record<string, Record<string, string>> = {
  enable: { queued: "Waiting", running: "Enabling", done: "Enabled", failed: "Failed" },
  disable: { queued: "Waiting", running: "Disabling", done: "Disabled", failed: "Failed" },
};

const jobAddons = (job: SeveralJob | null): AddonProgress[] =>
  !job || job.kind === "update" ? [] : job.addons
    ?? [{ name: job.addon, title: job.addon, state: job.state as AddonProgress["state"], error: job.error }];

const notesList = (notes: string[]): string => `<ul>${notes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul>`;

/** One note is as short as the line that would hide it. */
function changesHtml(addon: AddonFacts): string {
  const notes = addon.notice?.notes ?? [];
  if (!notes.length) return "";
  if (notes.length === 1) return `<p class="addon-changed">Changed: ${esc(notes[0]!)}</p>`;
  return `<details class="addon-changed" id="addon-changes-${esc(addon.name)}"><summary>${notes.length} changes</summary>${notesList(notes)}</details>`;
}

/** The checkbox lies unseen over the whole item, as on Setup's guides, and the box beside the name shows it. */
function pickHtml(addon: AddonFacts, checked: boolean, busy: boolean): string {
  const asks = addon.enabled ? { lines: addon.disabling } : addon.enabling;
  return `<input class="addon-pick" type="checkbox" autocomplete="off" value="${esc(addon.name)}" data-title="${esc(addon.title)}" data-asks="${esc(JSON.stringify(asks))}"
      aria-label="${addon.enabled ? "Disable" : "Enable"} ${esc(addon.title)}" aria-describedby="addon-about-${esc(addon.name)}"${checked ? " checked" : ""}${busy ? " disabled" : ""}${addon.enabled ? " hidden" : ""}>`;
}

function itemHtml(addon: AddonFacts, variant: AddonsVariant, job: SeveralJob | null): string {
  const progress = jobAddons(job).find((item) => item.name === addon.name);
  const shown = progress && (job!.state !== "done") && (progress.state === "failed" || job!.state !== "failed") ? progress : null;
  const failed = shown?.state === "failed" && !addon.enabled;
  const lockButton = `<button class="addon-lock" type="button" aria-disabled="true" hidden data-unlock="${esc(addon.unlock)}" title="${esc(addon.unlock)}" onclick="notify(this.dataset.unlock, 'warn')" aria-label="${esc(addon.title)} is locked by root">Locked</button>`;
  return `<article class="addon-row addon-item ${addon.enabled ? "is-on" : "is-off"}"${addon.rowAttrs}>
    ${addon.enabled && addon.locked ? "" : pickHtml(addon, failed, job?.state === "running" || job?.state === "queued")}
    <h3 class="addon-name">${addon.href ? `<a href="${esc(addon.href)}">${esc(addon.title)}</a>` : esc(addon.title)}${
      addon.notice?.kind === "new" ? ' <span class="badge addon-news">New</span>' : ""}${
      !addon.enabled && addon.recommended ? ' <span class="badge tone-info">Recommended</span>' : ""}</h3>
    <div class="addon-slot">${shown ? `<span class="badge addon-state state-${shown.state}">${STATES[job!.kind]![shown.state]}</span>` : ""}${
      addon.enabled ? (addon.href ? CHEVRON : "") + (addon.locked ? lockButton : "") : ""}<span class="addon-box" aria-hidden="true"></span></div>
    <div class="addon-text"><p id="addon-about-${esc(addon.name)}">${esc(addon.description)}</p>${variant === "list" ? changesHtml(addon) : ""}</div>
  </article>`;
}

/** Beside a group's name: what is picked, or how far its job is. */
function groupHtml(kind: "enable" | "disable", addons: AddonFacts[], variant: AddonsVariant, job: SeveralJob | null): string {
  if (!addons.length) return "";
  const live = job && (job.state === "queued" || job.state === "running") && job.kind === kind ? jobAddons(job) : null;
  const at = live ? Math.min(live.length, live.filter((item) => item.state === "done" || item.state === "failed").length + 1) : 0;
  const text = !live ? "" : live.length > 1 ? `${STATES[kind]!.running} ${at} of ${live.length}` : STATES[kind]!.running!;
  return `<form class="card addon-list addon-group" data-group="${kind}" onsubmit="changePicked(event, this)">
    <header class="addon-list-head" data-manager-job-card="">
      <h2>${kind === "enable" ? "Available" : "Enabled"} <span class="hint">${addons.length}</span></h2>
      <div class="addon-basket">
        ${kind === "disable" ? `<button class="btn addon-quiet" type="button" data-disable-mode${job?.state === "running" || job?.state === "queued" ? " disabled" : ""} onclick="disableMode(true)">Disable addons</button>` : ""}
        <button class="btn addon-quiet" type="button" data-clear hidden onclick="${kind === "disable" ? "disableMode(false)" : "clearPicked(this.form)"}">${kind === "disable" ? "Cancel" : "Clear"}</button>
        <button class="btn ${kind === "disable" ? "btn-danger" : "btn-primary"}" type="submit" data-apply hidden></button>
        <span class="visually-hidden" role="status" data-picked></span>
      </div>
      <div class="addon-progress"${live ? " data-manager-job-status" : ""}${live ? "" : " hidden"}>
        <span role="status" data-progress>${esc(text)}</span>
        <details data-output><summary>Output</summary><pre${live ? ' id="job-log"' : ""}>(no output yet)</pre></details>
      </div>
    </header>
    <div class="addon-items">${addons.map((addon) => itemHtml(addon, variant, job)).join("")}</div>
  </form>`;
}

function digestHtml(on: AddonFacts[], readAll: string): string {
  const changed = on.filter((addon) => addon.notice?.notes.length);
  if (!changed.length) return "";
  return `<section class="card addon-digest" id="addon-digest"><details id="addon-digest-notes"><summary><strong>What changed</strong> <span class="addon-digest-names">${changed
    .map((addon) => `<span data-digest="${esc(addon.name)}">${esc(addon.title)}</span>`).join("")}</span></summary>${changed
    .map((addon) => `<div data-digest="${esc(addon.name)}"><h3>${esc(addon.title)}</h3>${notesList(addon.notice!.notes)}</div>`).join("")}</details>${readAll}</section>`;
}

/** The tiles have Mark all read beside the changes, when there are any to show. */
export const readAllBesideChanges = (variant: AddonsVariant | undefined, addons: AddonFacts[]): boolean =>
  variant === "tiles" && addons.some((addon) => addon.enabled && addon.notice?.notes.length);

export function addonsVariantHtml(variant: AddonsVariant, addons: AddonFacts[], readAll: string, job: SeveralJob | null): string {
  // Nothing changes its place before the whole job has ended.
  const live = job && (job.state === "queued" || job.state === "running") ? jobAddons(job).map((item) => item.name) : [];
  const group = (addon: AddonFacts) => live.includes(addon.name) ? job!.kind === "disable" : addon.enabled;
  const facts = addons.map((addon) => live.includes(addon.name) && group(addon) !== addon.enabled ? { ...addon, enabled: group(addon), href: null } : addon)
    .sort((a, b) => Number(!b.enabled && b.recommended) - Number(!a.enabled && a.recommended) || a.title.localeCompare(b.title));
  const on = facts.filter((addon) => addon.enabled);
  const off = facts.filter((addon) => !addon.enabled);
  return `<div class="addons-${variant}">${variant === "tiles" ? digestHtml(on, readAll) : ""}${groupHtml("disable", on, variant, job)}${groupHtml("enable", off, variant, job)}</div>`;
}

/** What a job for several came to, on top of the page until it is dismissed. */
export function severalOutcomeHtml(job: SeveralJob | null): string | null {
  if (!job?.addons || job.state !== "failed") return null;
  const names = (state: string) => job.addons!.filter((item) => item.state === state);
  const done = names("done").map((item) => item.title);
  return `<div class="alert" id="job-failure" data-job="${esc(job.id)}">
  ${names("failed").map((item) => `<p><strong><a href="#addon-${esc(item.name)}">${esc(item.title)}</a> was not ${job.kind}d.</strong> ${esc(item.error)}</p>`).join("")}
  ${done.length ? `<p>${esc(done.join(" and "))} ${done.length > 1 ? "are" : "is"} ${job.kind === "enable" ? "on" : "off"}.</p>` : ""}
  <button class="btn" type="button" onclick="dismissFailure('${esc(job.id)}')">Dismiss</button>
</div>`;
}
