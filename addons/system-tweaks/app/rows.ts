// The pieces a tweak's row on the page is made of; each tweak module renders its own row with them.
import { esc } from "../../../lib/app-http";
import { badgeHtml, settingRowHtml, switchHtml, type SettingRow } from "../../../lib/app-ui";
import { commandHtml, commandsHtml, RUN_REPAIR } from "../../../lib/notices";
import { declaresLock } from "../../../lib/root-locks";
import type { SystemTweaksVerb } from "../tweak";

export type Row = SettingRow;
export const badge = badgeHtml;
export const settingRow = settingRowHtml;

const REMOVE = "To remove it from the server, switch it on and off again.";
const REMOVE_LOCKED = `To remove it from the server, run ${commandHtml("clp-addons unlock system-tweaks")} as root, then switch it on and off again.`;

/** A row of a protection root can lock (`clp-addons lock system-tweaks`): while it is, an on switch stays on and an off one can only go on. */
export function lockableRow(verb: SystemTweaksVerb, row: Row, locked: boolean): string {
  if (!frozen(verb, locked)) return settingRow(row);
  // On and off again would end on: the lock lets it go only one way.
  return settingRow({ ...row, disabled: row.disabled || !!row.checked, extra: row.extra?.replace(REMOVE, REMOVE_LOCKED) });
}

/** The same on one line of a list, for a switch whose title says all of it. */
export function lockableLine(verb: SystemTweaksVerb, row: Omit<Row, "description">, locked: boolean): string {
  return `
      <li class="st-line"><span>${esc(row.title)}</span>${switchHtml({ ...row, disabled: row.disabled || (frozen(verb, locked) && !!row.checked) })}</li>`;
}

/** A switch row: its verb's route is the verb without `set-`. */
export function switchRow(verb: SystemTweaksVerb, row: Omit<Row, "onchange">, locked: boolean): string {
  return lockableRow(verb, { ...row, onchange: `setSwitch(this, '${verb.replace(/^set-/, "")}')` }, locked);
}

/** Whether root's lock covers this verb, as `verbs.ts` declares and the gateway enforces. */
export function frozen(verb: SystemTweaksVerb, locked: boolean): boolean {
  return locked && declaresLock("system-tweaks", verb);
}

/** A row's status when what it says needs a reason: a plain sentence, and the server's own words behind an expander. */
/** `row` tells apart two rows that can have the same reason. */
export interface Explained { text: string; why: string; row?: string }
export type Status = string | Explained;

/** What only matters to someone who looks into it, closed under its row; `html` is block content. A repaint keeps it open by its id. */
export function fold(id: string, summary: string, html: string): string {
  return `
          <details class="st-fold" id="st-${id}"><summary>${summary}</summary>${html}</details>`;
}

/** The status line under a row's description; nothing when there is nothing to add to the switch. */
export function statusLine(status: Status): string {
  if (typeof status !== "string") return `${statusLine(status.text)}${reasonFold(status.why, status.row)}`;
  return status ? `<p class="st-status">${status}</p>` : "";
}

export function reasonFold(why: string, row = ""): string {
  return why ? fold(`why-${`${row} ${why}`.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 120)}`, "Reason", `<p class="hint">${commandsHtml(why)}</p>`) : "";
}

export function unknown(why: string, text = "Could not check whether this is in place."): Explained {
  return { text: `${badge("Unknown", "warn")} <span>${text}</span>`, why };
}

/** The status of a protection the switch says all about: empty unless the server disagrees with it. */
export function mismatchLine(enabled: boolean, active: boolean, leftover = false): string {
  if (enabled) return active ? "" : `${badge("Not applied", "warn")} <span>${RUN_REPAIR}</span>`;
  if (!active && !leftover) return "";
  return `${badge(active ? "Still on" : "Not removed", "warn")} <span>${REMOVE}</span>`;
}

export function listing(items: string[]): string {
  return esc(items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0] ?? "");
}

/** A row of a table that pairs a name with its state. */
export function stateRow(name: string, detail: string, state: string): string {
  const shown = detail && detail.toLowerCase() !== name.toLowerCase();
  return `
          <tr><td><span class="st-name">${esc(name)}</span>${shown ? `<span class="hint st-detail">${esc(detail)}</span>` : ""}</td>
            <td class="st-state">${state}</td></tr>`;
}
