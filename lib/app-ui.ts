import { esc, escJs } from "./app-http";
import { compareNatural } from "./compare";
import { panelAppHeadHtml } from "./panel-app";
import { panelAppOn, panelLogos, type PanelLogos } from "./panel-logos";
import { shadowStyle, type EmbedFragment } from "./shadow-embed";
import { SITE_CONTEXT_STYLE, siteInfoHtml, siteTabs, type SiteContext } from "./site-context";
import { UPDATE_PATH, UPDATE_STYLE, type UpdateNotice, updateNoticeHtml } from "./update-ui";
import { mountPath } from "./mount";
import { rootShellLink, rootShellScript } from "./root-shell";
import { accessInUse, requestUser } from "./request-user";

/**
 * Gravatar's own default, the image the panel itself shows for an account with
 * no gravatar, carried here as data rather than fetched: the manager serves
 * these pages behind the panel's session without ever being told whose it is,
 * so it has no address to ask about, and asking would tell Gravatar which boxes
 * an operator administers.
 */
const DEFAULT_AVATAR = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD//gA7Q1JFQVRPUjogZ2QtanBlZyB2MS4wICh1c2luZyBJSkcgSlBFRyB2NjIpLCBxdWFsaXR5ID0gOTAK/9sAQwADAgIDAgIDAwMDBAMDBAUIBQUEBAUKBwcGCAwKDAwLCgsLDQ4SEA0OEQ4LCxAWEBETFBUVFQwPFxgWFBgSFBUU/9sAQwEDBAQFBAUJBQUJFA0LDRQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU/8AAEQgARgBGAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/aAAwDAQACEQMRAD8A+uKKKKACiiigAooooAKKKKACiiigAooooAK7Hwx8NrzXYEurmT7FavypZcu49QOw9zVP4feH01/xDGky7raBfOkU9GweB+JI/AGvdQABgcCgDz2b4OaeYsR31ykn95wrD8sD+dcJ4n8G3/heUGcCa2c4S4j+6T6H0Ne/VS1TTYNWsJ7O5TfFKu0j09CPcdaAPnGirOp2D6XqFzaSffgkaMn1wetVqACiiigAooooA9J+DO37Rqufv7Y8fTLZ/pXqVeE+APECeH/EEckrbbaceTKx6KCeD+BA/DNe6BgwBByD0IoAdRRVHVtSg0ewmvLl9kUS7j6k9gPc9KAPFfiHt/4TLUtnTcv57Fz+tc5VnUr6TU9QuLuX/WTSNIfbJziq1ABRRRQAUUV1fgDwgPE2oPJcgixt8GTHG89lz/P/AOvQBh6XoWo6yxWys5bjHBZV+UfU9BXr/gLStc0qyMGqSxmFRiKLO50/4EOMe3P4V09tbRWcCQwRrFEgwqIMACpqACvNfiB4c8Sa1eExbLuwQ7ooYiFK/UE8n3/lXpVFAHzXeWVxYTmG6gkt5R1SRSp/WoK+iNc0Gy8QWbW15EHU/dcfeQ+oPavCPEGizeHtVnsZvmaM/K4HDKehoAzqKKKACvbfhfapbeEbZ1HzTu8jH33bf5KKKKAOuooooAKKKKACvK/jNaIl3plyB88iPGfoCCP/AEI0UUAecUUUUAf/2Q==";
// The header reproduces CloudPanel's own controls. Their icons are the panel's
// own paths, copied rather than approximated, so the same control does not
// have two shapes depending on which page it is on.
/**
 * CloudPanel's own logo, its paths copied as the icons' are, drawn as part of
 * the page rather than linked: an image comes from the cache a frame after the
 * page is drawn, so going from a panel page to an addon page showed the header
 * without its logo first. The two files the panel ships differ only in the
 * colour of the words, which the stylesheet sets for each theme. The files
 * have no viewBox, so the panel's 155x31 box stretches them a little wider
 * than their own proportions, and this one is stretched the same way.
 */
const PANEL_LOGO = `<svg class="clp-addon-logo clp-addon-logo-panel" viewBox="0 0 556 112" width="155" height="31" preserveAspectRatio="none" role="img" aria-label="CloudPanel" style="fill-rule:evenodd;clip-rule:evenodd;stroke-linejoin:round;stroke-miterlimit:2"><g transform="matrix(5.55556,0,0,5.55556,0,0)"><g transform="matrix(0.994976,0,0,0.994976,-86.4326,-4.27105)"><path fill="#0178d4" d="M102.86,13.634C102.253,12.863 101.43,12.289 100.497,11.985L100.497,11.925C100.497,9.102 98.289,6.801 95.567,6.801C92.843,6.801 90.634,9.097 90.634,11.926L90.634,11.996C88.64,12.649 87.184,14.591 87.184,16.882C87.184,19.705 89.394,22.007 92.116,22.007C93.422,22.004 94.673,21.472 95.581,20.532C96.487,21.472 97.737,22.005 99.042,22.007C101.759,22.007 103.975,19.711 103.975,16.882C103.975,15.702 103.575,14.548 102.86,13.634ZM99.042,20.711C97.011,20.711 95.357,18.993 95.357,16.881C95.362,16.533 95.082,16.243 94.734,16.235C94.39,16.24 94.11,16.525 94.11,16.869C94.11,16.873 94.11,16.878 94.11,16.882C94.11,17.839 94.367,18.737 94.806,19.504C94.124,20.273 93.144,20.715 92.116,20.717C90.084,20.717 88.429,18.998 88.429,16.887C88.429,14.777 90.084,13.058 92.116,13.058C92.556,13.058 92.984,13.14 93.394,13.292C93.399,13.292 93.403,13.297 93.408,13.297C93.55,13.347 93.75,13.444 93.812,13.498C93.922,13.599 94.067,13.655 94.216,13.655C94.399,13.655 94.572,13.571 94.686,13.428C94.91,13.157 94.879,12.753 94.618,12.518C94.346,12.279 93.922,12.116 93.818,12.078C93.276,11.872 92.701,11.767 92.121,11.768C92.042,11.768 91.964,11.768 91.885,11.773C91.969,9.733 93.587,8.102 95.572,8.102C97.603,8.102 99.257,9.82 99.257,11.932C99.261,13.158 98.686,14.316 97.707,15.054C97.429,15.266 97.365,15.663 97.56,15.952C97.68,16.126 97.875,16.224 98.069,16.224C98.194,16.224 98.319,16.186 98.43,16.104C99.36,15.407 100.028,14.416 100.325,13.292C101.749,13.841 102.738,15.271 102.738,16.887C102.733,18.993 101.079,20.711 99.042,20.711Z"/></g><g transform="matrix(1.25766,-0.000448747,0.000448747,1.25766,-13.8924,-2.88425)" font-family="ArialMT, Arial, sans-serif" font-size="12" aria-hidden="true"><text class="clp-logo-cloud" x="28.821" y="15.08">Cloud</text><text class="clp-logo-panel" x="60.174" y="15.08">Panel</text></g></g></svg>`;
const PANEL_ADMIN_URL = "/admin/users";
const PANEL_SETTINGS_URL = "/settings";
const PANEL_LOGOUT_URL = "/logout";

export function sinceText(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "never";
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

export function jobStateClass(state: string): string {
  return ["queued", "running", "done", "failed", "partial"].includes(state) ? `state-${state}` : "state-failed";
}

export function jobStateLabel(state: string): string {
  return ({ queued: "Queued", running: "Running", done: "Done", failed: "Failed", partial: "Partly done" } as Record<string, string>)[state] ?? state;
}

export function plural(count: number, word: string, many = `${word}s`): string {
  return `${count} ${count === 1 ? word : many}`;
}

export function checkedAgo(iso: string | null, now: number): string {
  if (!iso) return "Not checked yet";
  const minutes = Math.round((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "Checked just now";
  if (minutes < 60) return `Checked ${plural(minutes, "minute")} ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `Checked ${plural(hours, "hour")} ago` : `Checked ${new Date(iso).toISOString().slice(0, 10)}`;
}

/** At the right of a page's title: when it was last checked, and a quiet way to check again. */
export function pageCheckedHtml(iso: string | null, now: number, onclick: string): string {
  return `<p class="page-checked">${checkedAgo(iso, now).replace(/ minutes?/, " min")} · <button class="text-btn" type="button" id="page-check" onclick="${onclick}">Check now</button></p>`;
}

/** A title, and beside it a question mark that shows, on hover, focus or a tap, what matters only to somebody about to use the control. */
export function titleTipHtml(id: string, title: string, tip = ""): string {
  if (!tip) return title;
  // Kept on the title's last word, so it never starts a line of its own.
  const cut = title.lastIndexOf(" ") + 1;
  return `${title.slice(0, cut)}<span class="tip">${title.slice(cut)}<button type="button" aria-label="About ${title}" aria-describedby="${id}-tip">?</button><span role="tooltip" id="${id}-tip">${tip}</span></span>`;
}

export function formFieldHtml(id: string, label: string, control: string, hint = "", full = false): string {
  return `<div class="form-field${full ? " form-field-full" : ""}"><label for="${id}">${label}</label>${control}${hint ? `<div class="hint">${hint}</div>` : ""}</div>`;
}

/** The top of a popup: its title, and beside it the plain word that closes it. `title` is HTML. */
export function dialogHeaderHtml(id: string, title: string, close = "Cancel"): string {
  return `<div class="dialog-header"><h2 id="${id}">${title}</h2><button class="dialog-cancel" type="button" onclick="this.closest('dialog').close('cancel')">${close}</button></div>`;
}

/** The end of a popup's form: its one button. */
export function dialogSubmitHtml(label: string, first = ""): string {
  return `<div class="actions dialog-actions">${first}<button class="btn btn-primary" type="submit">${label}</button></div>`;
}

const CHANGE_LOG_LABELS: Record<string, string> = { create: "Create", update: "Update", delete: "Delete" };

export interface ChangeLogLine {
  at: string;
  cause: string;
  sites: string[];
  zone: string;
  action: string;
  subject: string;
  detail: string;
  before?: string;
}

export function changeLogCardHtml(
  prefix: string,
  log: ChangeLogLine[],
  emptyText: string,
): string {
  const row = (line: ChangeLogLine): string => {
    const when = line.at.slice(0, 16).replace("T", " ");
    const where = [line.sites.join(", "), line.zone && !line.sites.includes(line.zone) ? line.zone : ""].filter(Boolean).join(" · ");
    return `<tr><td class="${prefix}-log-when"><span class="mono">${esc(when)}</span> <span class="hint">${esc(line.cause)}</span></td>
      <td><span class="badge ${prefix}-${esc(line.action)}">${CHANGE_LOG_LABELS[line.action] ?? esc(line.action)}</span></td>
      <td class="wide-cell"><strong>${esc(line.subject)}</strong>${where ? `<span class="hint">${esc(where)}</span>` : ""}</td>
      <td class="wide-cell ${prefix}-change-detail">${esc(line.detail)}${line.before ? `<span class="hint">Was: ${esc(line.before)}</span>` : ""}</td></tr>`;
  };
  return `<div class="card card-table"><div class="card-header"><h2>Change log</h2></div>
    ${log.length
      ? `<div class="table-scroll"><table class="fleet-table ${prefix}-log-table"><tbody>${log.slice(0, 10).map(row).join("")}</tbody></table></div>
        ${log.length > 10 ? `<details class="${prefix}-log-more"><summary>Show ${plural(log.length - 10, "earlier change")}</summary>
          <div class="table-scroll"><table class="fleet-table ${prefix}-log-table"><tbody>${log.slice(10).map(row).join("")}</tbody></table></div></details>` : ""}`
      : `<div class="empty">${emptyText}</div>`}
  </div>`;
}

export function whenText(iso: string): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
}

/** Below this many sites the whole table fits on a screen, so it needs no search. */
const FLEET_FILTER_MIN = 6;

export const ATTENTION_RANK = { bad: 0, warn: 1, info: 2, ok: 3, muted: 4 } as const;

interface FleetFilter { value: string; label: string; group?: string }

export function filterWord(prefix: string, label: string): string {
  return `${prefix}-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

export function valueFilters(group: string, prefix: string, labels: string[]): FleetFilter[] {
  const distinct = [...new Set(labels.filter(Boolean))].sort(compareNatural);
  return distinct.length < 2 ? [] : distinct.map((label) => ({ value: filterWord(prefix, label), label, group }));
}

/**
 * For a site table whose rows carry `data-domain`, `data-find` and
 * `data-show`; the client half is `filterFleet`. Within a filter group a row
 * needs any of the ticked words, across groups all of them.
 */
export function fleetFilterHtml(options: {
  count: number;
  placeholder?: string;
  filters?: FleetFilter[];
  summary?: string;
}): string {
  if (options.count < FLEET_FILTER_MIN) return "";
  const groups = new Map<string, FleetFilter[]>();
  for (const filter of options.filters ?? []) {
    const group = filter.group ?? "Status";
    groups.set(group, [...(groups.get(group) ?? []), filter]);
  }
  const filters = groups.size
    ? `<details class="fleet-show" id="fleet-show"><summary><span id="fleet-show-label">All sites</span></summary>
        <div class="fleet-show-menu" role="group" aria-label="Show">${[...groups].map(([group, list]) => `
          <fieldset><legend${groups.size > 1 ? "" : ' class="visually-hidden"'}>${esc(group)}</legend>${list.map((filter) =>
            `<label><input type="checkbox" value="${esc(filter.value)}" data-group="${esc(group)}" onchange="pickFleetFilter()"> ${esc(filter.label)}</label>`).join("")}</fieldset>`).join("")}
          <button class="fleet-show-clear" type="button" onclick="clearFleetFilters()">Show all sites</button>
        </div></details>`
    : "";
  const placeholder = options.placeholder ?? "Find a site";
  return `<div class="fleet-filter">
      <input type="search" id="fleet-find" data-keep placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}" oninput="filterFleet()">
      ${filters}${options.summary === undefined ? "" : `<span class="hint" id="fleet-summary" data-all="${esc(options.summary)}">${esc(options.summary)}</span>`}
    </div>`;
}

/** Goes in a site table's `.card-header.toolbar`, after its title and before the bulk actions, which are `.when-picked`. */
export const FLEET_SELECTION_HTML = `<div class="fleet-selection"><span class="visually-hidden" id="picking-hint">Selecting sites shows what can be done with them.</span><span class="toolbar-note" id="site-selection" role="status" data-short="">No sites selected</span>
<button class="text-btn mobile-select-all" id="select-all-btn" type="button" aria-describedby="picking-hint" onclick="toggleAllSites()">Select all</button></div>`;

export const FLEET_NONE_HTML = `<div class="empty" id="fleet-none" hidden>No site matches.</div>`;

/**
 * A page that ends with its list uses `FLEET_NONE_HTML` alone, and the fleet
 * script then shows every site on a phone.
 */
export const FLEET_FOOTER_HTML = `${FLEET_NONE_HTML}
<div class="fleet-more" id="fleet-more" hidden><button class="btn" type="button" onclick="showAllSites()">Show all sites</button></div>`;

export const PHONE_CUT = 10;

/** The one new sites get, in the head of a list of profiles. */
export function newSitesHtml(id: string, onchange: string, options: string, what = ""): string {
  return `<label class="new-for">New sites: <select id="${id}"${what ? ` aria-label="New sites: ${what}"` : ""} onchange="${onchange}">${options}</select></label>`;
}

/** At the end of a row that opens. */
export const CHEVRON = '<svg class="line-go" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M6 3l5 5-5 5"/></svg>';

/** A card with `line-list.css`: its head's actions are text, and each of its rows opens. */
export function lineListHtml(options: { id?: string; title: string; actions: string; rows: string; empty: string }): string {
  return `<div class="card lines"${options.id ? ` id="${options.id}"` : ""}><div class="lines-head"><h2>${options.title}</h2><div class="lines-actions">${options.actions}</div></div>
    ${options.rows ? `<ul class="lines-body">${options.rows}</ul>` : `<div class="empty">${options.empty}</div>`}</div>`;
}

export function lineHtml(line: { attrs?: string; name: string; title?: string; onclick: string; what: string; note: string; count: string; popup?: string }): string {
  return `<li class="line"${line.attrs ?? ""}><button class="line-open" type="button" aria-haspopup="dialog" title="${esc(line.title || line.name)}" onclick="${line.onclick}">${esc(line.name)}</button><span class="line-what">${line.what}</span><span class="line-note">${line.note}</span><span class="line-count">${line.count}</span>${CHEVRON}${line.popup ?? ""}</li>`;
}

/** A popup that is only read. `title` and `html` are HTML. */
export function detailsDialogHtml(id: string, title: string, html: string): string {
  return `<dialog id="${id}" aria-labelledby="${id}-title">${dialogHeaderHtml(`${id}-title`, title, "Close")}${html}</dialog>`;
}

/** Words underlined in a line, which open the popup `id`. */
export function moreHtml(id: string, label: string, tone: BadgeTone = "plain"): string {
  return `<button class="${tone === "plain" ? "" : `badge tone-${tone} `}setting-more" type="button" aria-haspopup="dialog" onclick="openDialog('${escJs(id)}')">${label}</button>`;
}

/** Every field but `title` is HTML. */
export interface SettingLine {
  /** What the switch saves, and with `tweak-` before it the row's id, unless `id` names another. */
  key: string;
  id?: string;
  title: string;
  /** Behind the "?": what turning it on changes. What is wrong never goes here. */
  tip?: string;
  /** One line that is always in view. */
  note?: string;
  /** At the right, before the control. */
  state?: string;
  /** The state as a link that opens this in a popup. */
  details?: { label: string; title: string; html: string; tone?: BadgeTone };
  checked?: boolean;
  disabled?: boolean;
  onchange?: string;
  /** What sits where the switch would; "" for nothing. */
  control?: string;
  /** Belongs to the setting above it. */
  sub?: boolean;
  /** Its title is a value, such as an address, so it is not bold. */
  plain?: boolean;
  /** Under the line: what is wrong and what to do. */
  below?: string;
}

/** One line per setting, with `setting-lines.css`, in a `settingListHtml` or `lineListHtml` card. */
export function settingLineHtml(line: SettingLine): string {
  const id = esc(line.id ?? `tweak-${line.key}`);
  const { details } = line;
  const state = `${line.state ?? ""}${details ? moreHtml(`${id}-details`, details.label, details.tone) : ""}`;
  const control = line.control ?? switchHtml({ ...line, id: `${id}-switch` });
  return `
      <li class="setting${line.sub ? " is-sub" : line.plain ? " is-plain" : ""}" id="${id}">
        <div class="setting-main"><h3>${titleTipHtml(id, esc(line.title), line.tip)}</h3>${line.note ? `<p>${line.note}</p>` : ""}</div>${state || control ? `
        <div class="setting-side">${state ? `<div class="setting-state">${state}</div>` : ""}${control}</div>` : ""}${line.below ? `
        <div class="setting-below">${line.below}</div>` : ""}${details ? detailsDialogHtml(`${id}-details`, details.title, details.html) : ""}
      </li>`;
}

/** A card of setting lines. `bare` hides the title, for a card of one setting. */
export function settingListHtml(card: { id?: string; title: string; bare?: boolean; actions?: string; note?: string; rows: string }): string {
  return `<div class="card lines"${card.id ? ` id="${card.id}"` : ""}>${card.bare ? `<h2 class="visually-hidden">${card.title}</h2>`
    : `<div class="lines-head"><h2>${card.title}</h2>${card.actions ? `<div class="lines-actions">${card.actions}</div>` : ""}</div>`}${card.note ?? ""}
    <ul class="lines-body${card.bare ? " is-bare" : ""}">${card.rows}</ul></div>`;
}

/** For a second long list, whose `tbody[data-phone-cut]` names the same `id`. */
export function phoneMoreHtml(id: string, label: string): string {
  return `<div class="fleet-more" data-phone-more="${esc(id)}" hidden><button class="btn" type="button" onclick="showAllRows('${esc(id)}')">${esc(label)}</button></div>`;
}

import FLEET_ROW_SELECTION_JS from "./assets/fleet-row-selection.client.js" with { type: "text" };
export { FLEET_ROW_SELECTION_JS };
import ROW_PICKING_JS from "./assets/row-picking.client.js" with { type: "text" };
/** Goes on the page before `FLEET_ROW_SELECTION_JS`, for a `.line-table`. */
export { ROW_PICKING_JS };

/**
 * The head of a `.line-table`, with `line-table.css` and `ROW_PICKING_JS`: what
 * acts on picked rows takes the place of `idle` once Select is pressed. A search
 * takes the title's place.
 */
export function pickHeadHtml(options: { title: string; count: number; filter?: string; idle?: string; actions: string }): string {
  return `<div class="lines-head" data-picking><h2${options.filter ? ' class="visually-hidden"' : ""}>${esc(options.title)} <span class="hint">${options.count}</span></h2>
      <span class="visually-hidden" role="status"></span>${options.filter ?? ""}
      <div class="lines-actions pick-idle">${options.count > 1 ? '<button class="text-btn" id="pick-start" type="button" onclick="setPicking(true)">Select</button>' : ""}${options.idle ?? ""}</div>
      <div class="lines-actions pick-basket" hidden><span class="pick-count" aria-hidden="true"></span>
        <button class="text-btn" id="select-all-btn" type="button" onclick="toggleAllSites()">Select all</button>
        <button class="text-btn" type="button" onclick="setPicking(false)">Cancel</button>${options.actions}</div></div>`;
}

/** The checkbox behind a picked row, in its first cell, out of reach until Select is pressed. */
export function pickBoxHtml(domain: string, off = false): string {
  return `<input class="site-checkbox visually-hidden" type="checkbox" autocomplete="off" onchange="paintFleetSelection()" aria-label="Select ${esc(domain)}"${off ? " disabled" : ""}>`;
}

// Measured against CloudPanel 2.5.1's public demo: dashboard, sites, settings,
// certificates, logs and new-site forms. Keep these rules independent of the
// panel's private templates and versioned CSS bundles.
import BASE_STYLE from "./assets/app-ui.css" with { type: "text" };
export { BASE_STYLE };

// CloudPanel uses a session cookie named "theme"; absence means light. Read it
// before CSS is painted, so moving between the panel and an addon never flashes
// or silently switches to the operating system's preferred theme.
import THEME_INIT_JS from "./assets/theme-init.client.js" with { type: "text" };
export { THEME_INIT_JS };

import BASE_CLIENT_SOURCE from "./assets/app-ui.client.js" with { type: "text" };
import { SELECT_WIDTH_JS } from "./select-width";
// Joined rather than spliced in at a marker: the build minifies both, and a
// comment marker would not survive it.
export const BASE_CLIENT_JS = `${SELECT_WIDTH_JS}\n${BASE_CLIENT_SOURCE}`;

import TWEAK_ROW_JS from "./assets/tweak-rows.client.js" with { type: "text" };
export { TWEAK_ROW_JS };

import JOB_WATCH_JS from "./assets/job-watch.client.js" with { type: "text" };
export { JOB_WATCH_JS };

import JOB_PROGRESS_JS from "./assets/job-progress.client.js" with { type: "text" };
export { JOB_PROGRESS_JS };

import ADDONS_BADGE_STYLE from "./assets/addons-badge.css" with { type: "text" };
import SETUP_GUIDE_LOADER from "./assets/setup-guide-loader.client.js" with { type: "text" };
import SETUP_GUIDE_STYLE from "./assets/setup-guide.css" with { type: "text" };
import SETUP_GUIDE_JS from "./assets/setup-guide.client.js" with { type: "text" };

import SECOND_FACTOR_STYLE from "./assets/second-factor.css" with { type: "text" };
import SECOND_FACTOR_SOURCE from "./assets/second-factor.client.js" with { type: "text" };
import WEBAUTHN_JS from "./assets/webauthn.client.js" with { type: "text" };
import STEP_UP_SOURCE from "./assets/step-up.client.js" with { type: "text" };
export { SECOND_FACTOR_STYLE };
/** The prompt's script with the WebAuthn helpers it uses. */
export const SECOND_FACTOR_JS = `${WEBAUTHN_JS}\n${SECOND_FACTOR_SOURCE}`;

/**
 * The prompt for a fresh 2FA code or passkey, which the root terminal and
 * step-up share: one visible code field a password manager can fill, and a
 * passkey button shown where the account has one and the browser can use it.
 */
export function secondFactorFormHtml(prefix: string, title: string, submit: string, className = ""): string {
  return `<form class="factor-form${className ? ` ${className}` : ""}" id="${prefix}-form" aria-labelledby="${prefix}-title" novalidate>
      <div class="dialog-header"><h2 id="${prefix}-title">${esc(title)}</h2><button class="btn" id="${prefix}-cancel" type="button">Cancel</button></div>
      <div class="factor-row">
        <div class="factor-boxes">${"<i></i>".repeat(6)}<input type="text" class="factor-code" id="${prefix}-code" name="totp" inputmode="numeric" autocomplete="one-time-code" required spellcheck="false" aria-label="6-digit code from your authenticator app" aria-describedby="${prefix}-error"></div>
        <button class="btn btn-primary" type="submit">${esc(submit)}</button>
        <button class="btn" id="${prefix}-key" type="button" hidden>Use a passkey</button>
        <p class="factor-error" id="${prefix}-error" role="alert"></p>
      </div>
    </form>`;
}

const STEP_UP_HTML = `<dialog class="factor-dialog" id="clp-step-up" aria-labelledby="clp-step-up-title">
  ${secondFactorFormHtml("clp-step-up", "Confirm this change", "Confirm")}
</dialog>`;

export const SETUP_PATH = "/addons/setup";
const ACCESS_PATH = "/addons/access";

export type BadgeTone = "ok" | "warn" | "bad" | "info" | "plain";

export function badgeHtml(text: string, tone: BadgeTone = "plain"): string {
  const state = tone === "plain" ? "" : ` tone-${tone}`;
  return `<span class="badge${state}">${esc(text)}</span>`;
}

export interface SettingRow {
  key: string;
  title: string;
  /** One paragraph, or a line each. */
  description: string | string[];
  /** The switch's state; a row with `control` instead has none. */
  checked?: boolean;
  disabled?: boolean;
  onchange?: string;
  /** What sits where the switch would, such as a select. */
  control?: string;
  extra?: string;
}

export function switchHtml(row: Pick<SettingRow, "key" | "title" | "checked" | "disabled" | "onchange"> & { id?: string }): string {
  return `
            <label class="switch" title="${esc(row.title)}">
              <input${row.id ? ` id="${row.id}"` : ""} type="checkbox" data-setting="${esc(row.key)}" onchange="${row.onchange}"${row.checked ? " checked" : ""}
                ${row.disabled ? "disabled " : ""}aria-label="${esc(row.title)}">
              <span></span>
            </label>`;
}

export function settingRowHtml(row: SettingRow): string {
  const note = `tweak-note-${row.key}`;
  const control = row.control ?? switchHtml(row);
  return `
      <div class="tweak-row" id="tweak-${esc(row.key)}">
        <div class="tweak-body">
          <div class="tweak-heading">
            <h3>${esc(row.title)}<button class="tweak-more" type="button" aria-expanded="false"
              aria-controls="${note}" aria-label="What ${esc(row.title.toLowerCase())} does"
              onclick="toggleNote(this)"></button></h3>${control}
          </div>
          <div class="tweak-note" id="${note}">${[row.description].flat().map((line) => `<p>${esc(line)}</p>`).join("")}</div>${row.extra ?? ""}
        </div>
      </div>`;
}

export interface SectionTab {
  id: string;
  label: string;
  count?: number;
  attention?: "warn" | "bad";
  badge?: { label: string; tone: BadgeTone };
  content: string;
}

/**
 * Shared view switcher for multi-section addons: a sticky menu left of the
 * content on wide screens (1240px+), and above it on narrower ones. From four
 * tabs up, a phone has them in a menu that opens from the chosen one's name.
 */
export function sectionShellHtml(id: string, label: string, tabs: SectionTab[], activeId?: string): string {
  const initial = activeId && tabs.some((tab) => tab.id === activeId) ? activeId : tabs[0]?.id ?? "";
  const links = tabs.map((tab) => {
    const active = tab.id === initial;
    const tabDomId = `section-tab-${id}-${tab.id}`;
    const panelDomId = `section-panel-${id}-${tab.id}`;
    const badgeTone = tab.badge && tab.badge.tone !== "plain" ? ` tone-${tab.badge.tone}` : "";
    const badge = tab.badge ? `<span class="badge${badgeTone} section-badge">${esc(tab.badge.label)}</span>` : "";
    const dot = !tab.badge && tab.attention ? `<span class="section-dot tone-${tab.attention}" aria-hidden="true"></span>` : "";
    const count = !tab.badge && tab.count !== undefined ? `<span class="section-count">${tab.count}</span>` : "";
    return `<a class="section-link${active ? " is-active" : ""}" id="${esc(tabDomId)}" role="tab" aria-selected="${active ? "true" : "false"}" aria-controls="${esc(panelDomId)}" tabindex="${active ? "0" : "-1"}" href="#${esc(tab.id)}" data-section-tab="${esc(tab.id)}">${esc(tab.label)}${badge}${dot}${count}</a>`;
  }).join("");
  const panels = tabs.map((tab) => `<section class="section-panel" id="${esc(`section-panel-${id}-${tab.id}`)}" role="tabpanel" aria-labelledby="${esc(`section-tab-${id}-${tab.id}`)}" data-section-panel="${esc(tab.id)}"${tab.id === initial ? "" : " hidden"}>${tab.content}</section>`).join("");
  const pick = tabs.length < 4 ? "" : `<button class="section-pick" id="section-pick-${esc(id)}" type="button" aria-expanded="false" aria-controls="section-nav-${esc(id)}"><span>${
    esc(tabs.find((tab) => tab.id === initial)!.label)}</span><span class="visually-hidden">(${esc(label)})</span><span class="section-dot" aria-hidden="true"></span></button>`;
  return `<div class="section-shell" data-section-shell="${esc(id)}" data-default-section="${esc(initial)}">${pick}<nav class="section-nav" id="section-nav-${esc(id)}" role="tablist" aria-label="${esc(label)}">${links}</nav><div class="section-panels">${panels}</div></div>`;
}

interface SiteJobProgress {
  id: string;
  state: string;
  step: string;
  completed: number;
  total: number;
  site: string;
}

// job-progress.client.js writes the same text.
function jobProgressText(job: SiteJobProgress): string {
  const count = job.total ? `${Math.min(job.completed + 1, job.total)} of ${job.total}: ` : "";
  return job.state === "queued" ? "Waiting to start" : job.site ? `${count}${job.site}` : job.step;
}

export function jobProgressHtml(job: SiteJobProgress, title: string, hidden = false, note = ""): string {
  return `<div class="job-progress" data-job="${esc(job.id)}" role="status"${hidden ? " hidden" : ""}>
        <div class="job-progress-head"><strong>${esc(title)}</strong><span class="job-progress-step hint">${esc(jobProgressText(job))}</span>${
  note ? `<span class="job-progress-note hint">${esc(note)}</span>` : ""}</div>
        <progress class="job-progress-bar" max="${Math.max(job.total, 1)}"${job.total ? ` value="${job.completed}"` : ""}></progress>
      </div>`;
}

export interface AddonChrome {
  base: string;
  css?: string;
  script: string;
}

interface Chrome extends AddonChrome {
  updateNotice?: UpdateNotice | null;
  /** False for pages reached by a site manager. */
  admin?: boolean;
  /** Which of our own pages this is, for the header's menu; an addon's belong to Addons. Setup deals with the release's pop-up itself and draws the badge from its own answer. */
  tab?: "access" | "setup" | "updates";
  /** What the manager knows of the badge without asking root, for a browser tab that knows nothing yet. */
  badge?: { actions: number; steps: number; news: boolean; user: string } | null;
  /** Signed-in administrator, so the client draws no other one's badge; the request's own when left out. */
  user?: string;
  site?: SiteContext & { activeSlug: string };
}

/** The panel's own moon and sun. */
export const THEME_SWITCH_ICONS = `<svg class="moon" viewBox="0 0 384 512" fill="currentColor" aria-hidden="true"><path d="M223.5 32C100 32 0 132.3 0 256S100 480 223.5 480c60.6 0 115.5-24.2 155.8-63.4c5-4.9 6.3-12.5 3.1-18.7s-10.1-9.7-17-8.5c-9.8 1.7-19.8 2.6-30.1 2.6c-96.9 0-175.5-78.8-175.5-176c0-65.8 36-123.1 89.3-153.3c6.1-3.5 9.2-10.5 7.7-17.3s-7.3-11.9-14.3-12.5c-6.3-.5-12.6-.8-19-.8z"/></svg>
<svg class="sun" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M10 2a1 1 0 011 1v1a1 1 0 11-2 0V3a1 1 0 011-1zm4 8a4 4 0 11-8 0 4 4 0 018 0zm-.464 4.95l.707.707a1 1 0 001.414-1.414l-.707-.707a1 1 0 00-1.414 1.414zm2.12-10.607a1 1 0 010 1.414l-.706.707a1 1 0 11-1.414-1.414l.707-.707a1 1 0 011.414 0zM17 11a1 1 0 100-2h-1a1 1 0 100 2h1zm-7 4a1 1 0 011 1v1a1 1 0 11-2 0v-1a1 1 0 011-1zM5.05 6.464A1 1 0 106.465 5.05l-.708-.707a1 1 0 00-1.414 1.414l.707.707zm1.414 8.486l-.707.707a1 1 0 01-1.414-1.414l.707-.707a1 1 0 011.414 1.414zM4 11a1 1 0 100-2H3a1 1 0 000 2h1z" clip-rule="evenodd"></path></svg>`;

// The messages are drawn in a popover, and a live region inserted already
// filled, or under a hidden parent, is often not read; these two stay in the
// page and empty, and notify() writes each message into one of them as well.
const FLASH_HTML = '<div id="clp-flash" popover="manual"></div><div class="visually-hidden" id="clp-announce" role="status"></div><div class="visually-hidden" id="clp-announce-alert" role="alert"></div>';

function viewRoot(content: string): string {
  return `<div id="clp-content">${content}</div>`;
}

const CONFIRM_HTML = `<dialog id="clp-confirm" aria-labelledby="clp-confirm-title">
  ${dialogHeaderHtml("clp-confirm-title", "Are you sure?")}
  <p id="clp-confirm-text"></p>
  <ul id="clp-confirm-details" hidden></ul>
  <div class="actions dialog-actions">
    <div class="form-field" id="clp-confirm-typed-field" hidden>
      <label for="clp-confirm-typed">Type <strong id="clp-confirm-typed-word"></strong> to confirm</label>
      <input id="clp-confirm-typed" autocomplete="off" autocapitalize="off" spellcheck="false">
    </div>
    <button class="btn btn-primary" id="clp-confirm-accept" type="button">Continue</button>
  </div>
</dialog>`;

const BASE_SHADOW_STYLE = shadowStyle(BASE_STYLE);
/** The Setup guide's shadow root, fetched by its loader only when it has something to show. */
export const SETUP_GUIDE = { css: `${BASE_SHADOW_STYLE}${shadowStyle(SETUP_GUIDE_STYLE)}`, script: SETUP_GUIDE_JS };
const NON_ADMIN_LAYOUT_CSS = `${BASE_STYLE}${SITE_CONTEXT_STYLE}${UPDATE_STYLE}`;
const ADMIN_LAYOUT_CSS = `${NON_ADMIN_LAYOUT_CSS}${ADDONS_BADGE_STYLE}${SECOND_FACTOR_STYLE}`;
const TERMINAL_MOUNT = mountPath("terminal");
const ADMIN_ROOT_SHELL_NAV = rootShellLink(TERMINAL_MOUNT, 'class="clp-addon-primary-link clp-root-shell-nav" data-clp-root-shell hidden', '<span class="clp-root-shell-word">Root</span>');
const ADMIN_HEADER_EXTRA_TOOLS = `<a class="clp-addon-tool" id="clp-admin-area" href="${PANEL_ADMIN_URL}" title="Admin Area">
        <svg viewBox="0 0 640 512" aria-hidden="true"><path fill="currentColor" d="M315.3 255.5c6.8-19 16.4-36.5 28.4-52.2-7.4 3-15.4 4.7-23.8 4.7-35.3 0-64-28.7-64-64s28.7-64 64-64 64 28.7 64 64c0 8.4-1.7 16.4-4.7 23.8 15.7-12 33.2-21.7 52.2-28.4C429 79.7 380.3 32 320 32c-61.9 0-112 50.1-112 112 0 60.3 47.7 109 107.3 111.5zM96 224c44.2 0 80-35.8 80-80s-35.8-80-80-80-80 35.8-80 80 35.8 80 80 80zm0-112c17.6 0 32 14.4 32 32s-14.4 32-32 32-32-14.4-32-32 14.4-32 32-32zm244.3 320H176v-44.8c0-36.4 29.2-66.2 65.4-67.2 20.6 8.6 41.9 13.6 63.4 15.2-.7-9.3-2-24 2.3-48.6-16.8-1.5-33.1-4.9-48-11.2-5.1-2.1-10.4-3.4-15.9-3.4-63.6 0-115.2 51.6-115.2 115.2V432c0 26.5 21.5 48 48 48h214c-19.4-12.9-36.2-29.2-49.7-48zM154.8 270.3c-13.4-9-29.5-14.3-46.8-14.3H84c-46.3 0-84 37.7-84 84 0 13.2 10.8 24 24 24s24-10.8 24-24c0-19.8 16.2-36 36-36h24c4.4 0 8.5 1.1 12.3 2.5 9.3-14 21.1-26.1 34.5-36.2zm455.7 71c2.6-14.1 2.6-28.5 0-42.6l25.8-14.9c3-1.7 4.3-5.2 3.3-8.5-6.7-21.6-18.2-41.2-33.2-57.4-2.3-2.5-6-3.1-9-1.4l-25.8 14.9c-10.9-9.3-23.4-16.5-36.9-21.3v-29.8c0-3.4-2.4-6.4-5.7-7.1-22.3-5-45-4.8-66.2 0-3.3.7-5.7 3.7-5.7 7.1v29.8c-13.5 4.8-26 12-36.9 21.3l-25.8-14.9c-2.9-1.7-6.7-1.1-9 1.4-15 16.2-26.5 35.8-33.2 57.4-1 3.3.4 6.8 3.3 8.5l25.8 14.9c-2.6 14.1-2.6 28.5 0 42.6l-25.8 14.9c-3 1.7-4.3 5.2-3.3 8.5 6.7 21.6 18.2 41.1 33.2 57.4 2.3 2.5 6 3.1 9 1.4l25.8-14.9c10.9 9.3 23.4 16.5 36.9 21.3v29.8c0 3.4 2.4 6.4 5.7 7.1 22.3 5 45 4.8 66.2 0 3.3-.7 5.7-3.7 5.7-7.1v-29.8c13.5-4.8 26-12 36.9-21.3l25.8 14.9c2.9 1.7 6.7 1.1 9-1.4 15-16.2 26.5-35.8 33.2-57.4 1-3.3-.4-6.8-3.3-8.5l-25.8-14.9zM496 368.5c-26.8 0-48.5-21.8-48.5-48.5s21.8-48.5 48.5-48.5 48.5 21.8 48.5 48.5-21.7 48.5-48.5 48.5z"></path></svg><span class="clp-addon-tool-label"> Admin Area</span>
      </a>
      ${rootShellLink(TERMINAL_MOUNT, 'class="clp-addon-tool" id="clp-root-shell" data-clp-root-shell hidden', '<span class="clp-addon-tool-label">Root terminal</span>')}`;
const ADMIN_BASE_SCRIPT = `${BASE_CLIENT_JS}${rootShellScript(TERMINAL_MOUNT)}${SECOND_FACTOR_JS}${STEP_UP_SOURCE}`;

/**
 * For mounting into CloudPanel's own site page, which already draws the
 * header, footer and site strip.
 */
export function renderFragment(title: string, content: string, chrome: AddonChrome): EmbedFragment {
  return {
    ok: true,
    title,
    css: chrome.css ? `${BASE_SHADOW_STYLE}${shadowStyle(chrome.css)}` : BASE_SHADOW_STYLE,
    html: `${FLASH_HTML}${viewRoot(content)}${CONFIRM_HTML}`,
    script: `const CLP_BASE = "${escJs(chrome.base)}";\n${BASE_CLIENT_JS}${chrome.script}`,
  };
}

export interface AddonLayoutOptions {
  notice?: Chrome["updateNotice"];
  site?: SiteContext;
  admin: boolean;
  /** Left out, the request's own account. */
  user?: string;
}

export type AddonLayout = (title: string, content: string, options: AddonLayoutOptions) => string;

/**
 * Binds an addon's mount path, CSS, and client script to `layout` and `fragment`
 * renderers. Pass `activeSlug` for site-scoped addons that also render inside
 * CloudPanel's `/site/<domain>/` tab strip.
 *
 * @example
 * ```ts
 * export const { layout, fragment } = createAddonChrome(
 *   { base: mountPath("maintenance"), css: STYLE, script: CLIENT },
 *   "maintenance",
 * );
 * ```
 */
export function createAddonChrome(chrome: AddonChrome, activeSlug?: string): {
  layout: AddonLayout;
  fragment: (title: string, content: string) => EmbedFragment;
} {
  return {
    layout: (title, content, { notice, site, admin, user }) =>
      renderLayout(title, content, {
        ...chrome,
        updateNotice: notice,
        admin,
        user,
        ...(site && activeSlug ? { site: { ...site, activeSlug } } : {}),
      }),
    fragment: (title, content) => renderFragment(title, content, chrome),
  };
}

export function logosHtml(logos: PanelLogos | null): string {
  const header = logos?.header ?? logos?.mark;
  if (!logos || !header) {
    return `      ${PANEL_LOGO}`;
  }
  const mark = logos.header ? logos.mark : null;
  return [0, 1].map((theme) => `      <picture class="clp-addon-logo-${theme ? "dark" : "light"}">${mark
    ? `<source media="(max-width: 760px)" srcset="${esc(mark[theme]!)}">` : ""}<img class="clp-addon-logo clp-addon-logo-custom" src="${esc(header[theme]!)}" alt="Home" height="31"></picture>`).join("\n");
}

/** CloudPanel's own icon unless Theme & Branding has one. */
export function faviconHtml(logos: PanelLogos | null): string {
  const icon = logos?.favicon || "/assets/images/favicon.svg";
  const type = icon.endsWith(".svg") ? "image/svg+xml" : icon.endsWith(".ico") ? "image/x-icon" : "image/png";
  return `<link rel="icon" type="${type}" href="${esc(icon)}">\n`;
}

const PAGE_NAMES = { access: "Access", setup: "Setup", updates: "Updates" } as const;

/**
 * The header's Addons link on our own pages: a menu of the four, named after
 * the one that is open. Access is there while it has something to govern,
 * hidden otherwise, so a page can show it once an addon was switched.
 */
function addonsMenuHtml({ base, tab }: Chrome, viewer: string | undefined): string {
  const link = (key: Chrome["tab"], label: string, href: string, attributes = "") =>
    `<a href="${href}"${attributes}${base === "/addons" && tab === key ? ' aria-current="page"' : ""}>${label}</a>`;
  const access = tab === "access" || accessInUse.getStore()?.() === true;
  const name = tab ? PAGE_NAMES[tab] : "Addons";
  const label = tab ? `${name}, Addons menu` : "Addons menu";
  return `<div class="addons-menu">
        <button class="clp-addon-primary-link clp-addon-nav is-active" id="clp-addons-button" type="button" aria-expanded="false" aria-controls="clp-addons-menu" aria-label="${label}" data-name="${label}"${viewer ? ` data-user="${esc(viewer)}"` : ""}>${name}</button>
        <div class="clp-addon-menu" id="clp-addons-menu" hidden>${
    link(undefined, "Addons", "/addons/")}${
    link("access", PAGE_NAMES.access, ACCESS_PATH, ` id="clp-access-tab"${access ? "" : " hidden"}`)}${
    link("setup", PAGE_NAMES.setup, SETUP_PATH, ' id="clp-setup-tab"')}${
    link("updates", PAGE_NAMES.updates, UPDATE_PATH)}</div>
      </div>`;
}

export function renderLayout(title: string, content: string, chrome: Chrome): string {
  const isAdmin = chrome.admin !== false;
  const viewer = chrome.user ?? requestUser.getStore();
  const isAddonsRoute = chrome.base === "/addons" || chrome.base.startsWith("/addons/");
  const hasSite = Boolean(chrome.site);
  // A site-scoped page belongs to the site, so it highlights Sites; it is not
  // somewhere else in the panel just because an addon renders it.
  const addonsActive = isAddonsRoute && !hasSite;
  const primaryNav = `      <a class="clp-addon-primary-link" href="/dashboard">Dashboard</a>
      <a class="clp-addon-primary-link${hasSite ? " is-active" : ""}" href="/"${hasSite ? ' aria-current="page"' : ""}>Sites</a>${isAdmin
        ? `\n      ${addonsActive ? addonsMenuHtml(chrome, viewer)
          : `<a class="clp-addon-primary-link clp-addon-nav" href="/addons/"${viewer ? ` data-user="${esc(viewer)}"` : ""} title="Addons">Addons</a>`}
      <script>${SETUP_GUIDE_LOADER}${chrome.badge ? `clpGuide.badge(${JSON.stringify(chrome.badge).replaceAll("<", "\\u003c")});` : ""}${chrome.tab === "setup" ? "" : "clpGuide.start();"}</script>`
        : ""}`;
  const siteHeader = chrome.site
    ? `      ${siteInfoHtml(chrome.site)}
      <nav class="clp-addon-tabs" aria-label="Site navigation">
${siteTabs(chrome.site, chrome.site.activeSlug)
  .map((tab) => `        <a class="clp-addon-nav-link" href="${esc(tab.href)}"${tab.active ? ' aria-current="page"' : ""}>${esc(tab.label)}</a>`)
  .join("\n")}
      </nav>`
    : "";
  const logos = panelLogos();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no">
<title>${esc(title)}</title>
${faviconHtml(logos)}<script>${THEME_INIT_JS}</script>${panelAppOn() ? `\n${panelAppHeadHtml()}` : ""}
<style>${isAdmin ? ADMIN_LAYOUT_CSS : NON_ADMIN_LAYOUT_CSS}${chrome.css ?? ""}</style>
</head>
<body>
<header class="clp-addon-header">
  <div class="clp-addon-header-inner">
    <a class="clp-addon-brand" href="/" aria-label="CloudPanel home">
${logosHtml(logos)}
    </a>
    <nav class="clp-addon-primary-nav" aria-label="CloudPanel navigation">
${primaryNav}
      ${isAdmin ? ADMIN_ROOT_SHELL_NAV : ""}
    </nav>
    ${chrome.updateNotice ? updateNoticeHtml(chrome.updateNotice.latest, undefined, chrome.updateNotice.urgent === true) : ""}
    <div class="clp-addon-header-tools">
      <button class="clp-addon-tool" id="theme-switch" type="button" onclick="toggleTheme()" aria-label="Switch to dark mode" aria-pressed="false">
        ${THEME_SWITCH_ICONS}
      </button>
      ${isAdmin ? ADMIN_HEADER_EXTRA_TOOLS : ""}
      <div class="clp-addon-account">
        <button class="clp-addon-tool" id="clp-account-button" type="button"
          aria-haspopup="true" aria-expanded="false" aria-label="Account">
          <img class="clp-addon-avatar" src="${DEFAULT_AVATAR}" alt="" width="35" height="35">
        </button>
        <div class="clp-addon-menu" id="clp-account-menu" hidden>
          <a href="${PANEL_SETTINGS_URL}">Settings</a>
          <a href="${PANEL_LOGOUT_URL}">Logout</a>
        </div>
      </div>
    </div>
  </div>
</header>
<main>${siteHeader}${FLASH_HTML}${viewRoot(content)}</main>
${CONFIRM_HTML}${isAdmin ? STEP_UP_HTML : ""}
<footer class="clp-addon-footer">
  <a href="https://github.com/7heMech/cloudpanel-addons/issues" target="_blank" rel="noopener noreferrer">Report an addon issue</a>
  <a href="https://github.com/7heMech/cloudpanel-addons" target="_blank" rel="noopener noreferrer">Star addons on GitHub</a>
</footer>
<script>const CLP_BASE = "${escJs(chrome.base)}";
${isAdmin ? ADMIN_BASE_SCRIPT : BASE_CLIENT_JS}${chrome.script}</script>
</body>
</html>`;
}

export function renderToolWindow(
  title: string,
  content: string,
  chrome: {
    base: string;
    css?: string;
    script: string;
    head?: string;
    /** External script tags run just before `script`, after the page has drawn. */
    scripts?: string;
  },
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no, interactive-widget=resizes-content">
<title>${esc(title)}</title>
${faviconHtml(panelLogos())}<script>${THEME_INIT_JS}</script>
${chrome.head ?? ""}<style>${BASE_STYLE}${chrome.css ?? ""}</style>
</head>
<body class="clp-tool-window">
${content}
${chrome.scripts ?? ""}<script>const CLP_BASE = "${escJs(chrome.base)}";
${BASE_CLIENT_JS}${chrome.script}</script>
</body>
</html>`;
}
