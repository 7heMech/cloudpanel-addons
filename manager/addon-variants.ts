// Preview-only layouts of the Addons page, for choosing one. `?variant=1..3` in
// tools/preview-ui.ts picks them; the manager never does.
import { esc } from "../lib/app-http";
import type { AddonNews } from "../lib/addon-definition";

import VARIANTS_CSS from "./addon-variants.css" with { type: "text" };
import VARIANTS_JS from "./addon-variants.client.js" with { type: "text" };

export type AddonsVariant = 1 | 2 | 3;

export type AddonFacts = {
  name: string;
  title: string;
  description: string;
  enabled: boolean;
  recommended: boolean;
  /** Its page, only while it is enabled. */
  href: string | null;
  locked: boolean;
  notice: AddonNews | null;
  /** The article's id and data attributes, which the page's script reads. */
  rowAttrs: string;
  enableAttrs: string;
  disableAttrs: string;
  lockedAttrs: string;
  jobHtml: string;
};

export const addonsVariantCss = VARIANTS_CSS;
export const addonsVariantJs = VARIANTS_JS;

const CHEVRON = '<svg class="addon-go" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M6 3l5 5-5 5"/></svg>';

const NEW_BADGE = ' <span class="badge addon-news">New</span>';
const RECOMMENDED_BADGE = '<span class="badge tone-info">Recommended</span>';

const nameHtml = (addon: AddonFacts): string => addon.href
  ? `<a href="${esc(addon.href)}">${esc(addon.title)}</a>`
  : esc(addon.title);

const notesList = (notes: string[]): string => `<ul>${notes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul>`;

/** One note is as short as the line that would hide it. */
function changesHtml(addon: AddonFacts): string {
  const notes = addon.notice?.notes ?? [];
  if (!notes.length) return "";
  if (notes.length === 1) return `<p class="addon-changed">Changed: ${esc(notes[0]!)}</p>`;
  return `<details class="addon-changed" id="addon-changes-${esc(addon.name)}"><summary>${notes.length} changes</summary>${notesList(notes)}</details>`;
}

const enableButton = (addon: AddonFacts): string =>
  `<button class="btn" type="button"${addon.enableAttrs} aria-label="Enable ${esc(addon.title)}">Enable</button>`;

const disableControl = (addon: AddonFacts): string => addon.locked
  ? `<button class="btn addon-locked" type="button" aria-disabled="true"${addon.lockedAttrs} aria-label="${esc(addon.title)} is locked by root">Locked</button>`
  : `<button class="btn" type="button"${addon.disableAttrs} aria-label="Disable ${esc(addon.title)}">Disable</button>`;

const row = (addon: AddonFacts, body: string): string =>
  `<article class="addon-row ${addon.enabled ? "is-on" : "is-off"}"${addon.rowAttrs}>${body}${addon.jobHtml}</article>`;

const heading = (title: string, addons: AddonFacts[], action = ""): string =>
  `<header class="addon-list-head"><h2>${title} <span class="hint">${addons.length}</span></h2>${action}</header>`;

function directory(on: AddonFacts[], off: AddonFacts[]): string {
  const line = (addon: AddonFacts) => row(addon, `
    <h3 class="addon-name">${nameHtml(addon)}${addon.notice?.kind === "new" ? NEW_BADGE : ""}</h3>
    <div class="addon-text"><p>${esc(addon.description)}</p>${changesHtml(addon)}</div>
    <div class="addon-actions">${addon.enabled
      ? `${addon.href ? CHEVRON : ""}<span class="addon-off">${disableControl(addon)}</span>`
      : `${addon.recommended ? RECOMMENDED_BADGE : ""}${enableButton(addon)}`}</div>`);
  const mode = '<button class="btn" type="button" data-disable-mode onclick="disableMode()">Disable an addon</button>';
  return (on.length ? `<section class="card addon-list" id="addons-on">${heading("Enabled", on, mode)}${on.map(line).join("")}</section>` : "")
    + (off.length ? `<section class="card addon-list">${heading("Available", off)}${off.map(line).join("")}</section>` : "");
}

function tiles(on: AddonFacts[], off: AddonFacts[], readAll: string): string {
  const tile = (addon: AddonFacts) => row(addon, `
    <h3 class="addon-name">${nameHtml(addon)}${addon.notice?.kind === "new" ? NEW_BADGE : ""}${!addon.enabled && addon.recommended ? ` ${RECOMMENDED_BADGE}` : ""}</h3>
    <div class="addon-actions">${addon.enabled ? (addon.href ? CHEVRON : "") : enableButton(addon)}</div>
    <p class="addon-text">${esc(addon.description)}</p>`);
  const changed = on.filter((addon) => addon.notice?.notes.length);
  const news = changed.length
    ? `<section class="card addon-digest" id="addon-digest"><details id="addon-digest-notes"><summary><strong>What changed</strong> <span class="addon-digest-names">${changed
      .map((addon) => `<span data-digest="${esc(addon.name)}">${esc(addon.title)}</span>`).join("")}</span></summary>${changed
      .map((addon) => `<div data-digest="${esc(addon.name)}"><h3>${esc(addon.title)}</h3>${notesList(addon.notice!.notes)}</div>`).join("")}</details>${readAll}</section>`
    : "";
  const grid = (title: string, addons: AddonFacts[]) => addons.length
    ? `<section class="card addon-list">${heading(title, addons)}<div class="addon-tiles">${addons.map(tile).join("")}</div></section>` : "";
  return news + grid("Enabled", on) + grid("Available", off);
}

function switches(on: AddonFacts[], off: AddonFacts[]): string {
  const line = (addon: AddonFacts) => {
    const attrs = !addon.enabled ? addon.enableAttrs : addon.locked ? ` aria-disabled="true"${addon.lockedAttrs}` : addon.disableAttrs;
    return row(addon, `
    <label class="switch"><input type="checkbox" role="switch" data-addon-switch${addon.enabled ? " checked" : ""}${attrs} aria-label="${esc(addon.title)}${addon.enabled && addon.locked ? ", locked by root" : ""}"><span></span></label>
    <div class="addon-text">
      <h2 class="addon-name">${nameHtml(addon)}${addon.notice?.kind === "new" ? NEW_BADGE : ""}${!addon.enabled && addon.recommended ? ` ${RECOMMENDED_BADGE}` : ""}${addon.enabled && addon.locked ? ' <span class="hint">Locked by root</span>' : ""}</h2>
      <p>${esc(addon.description)}</p>${changesHtml(addon)}
    </div>
    ${addon.href ? `<div class="addon-actions">${CHEVRON}</div>` : ""}`);
  };
  const byTitle = (addons: AddonFacts[]) => [...addons]
    .sort((a, b) => Number(!a.enabled && b.recommended) - Number(!a.enabled && a.recommended) || a.title.localeCompare(b.title));
  const all = [...byTitle(on), ...byTitle(off)];
  return all.length ? `<section class="card addon-list">${all.map(line).join("")}</section>` : "";
}

/** Variant 2 has Mark all read beside the changes, when it has any to show. */
export const readAllBesideChanges = (variant: AddonsVariant | undefined, addons: AddonFacts[]): boolean =>
  variant === 2 && addons.some((addon) => addon.enabled && addon.notice?.notes.length);

export function addonsVariantHtml(variant: AddonsVariant, addons: AddonFacts[], readAll: string): string {
  const on = addons.filter((addon) => addon.enabled);
  const off = addons.filter((addon) => !addon.enabled);
  return `<div class="addons-v${variant}">${variant === 1 ? directory(on, off) : variant === 2 ? tiles(on, off, readAll) : switches(on, off)}</div>`;
}

/** Variant 2 keeps Disable at the end of the addon's own page. */
export function addonPageEnd(addon: AddonFacts): string {
  const control = addon.locked
    ? `<button class="btn" type="button" aria-disabled="true"${addon.lockedAttrs}>Locked by root</button>`
    : `<button class="btn" type="button" data-disable-here="${esc(addon.name)}" data-title="${esc(addon.title)}"${addon.disableAttrs.replace(/ onclick="[^"]*"/, "")}>Disable ${esc(addon.title)}</button>`;
  return `<div class="addon-page-end">${control}</div><style>.addon-page-end { margin-top: 30px; } .addon-page-end [aria-disabled] { color: var(--muted); cursor: not-allowed; }</style>`;
}

export const ADDON_PAGE_END_JS = `
document.querySelector('[data-disable-here]')?.addEventListener('click', async (event) => {
  const { disableHere, title, disable } = event.currentTarget.dataset;
  if (!await confirmAction({
    title: 'Disable ' + title + '?', text: 'It stops appearing in CloudPanel and its pages stop answering.',
    details: JSON.parse(disable), confirmLabel: 'Disable', danger: true,
  })) return;
  const response = await fetch('/addons/api/addons/' + disableHere + '/disable', { method: 'POST', headers: { 'X-CLP-Addons-CSRF': csrf() } });
  if (response.ok) location.href = '/addons/?variant=2#addon-' + disableHere;
  else notify('The addon was not disabled.', 'error');
});`;
