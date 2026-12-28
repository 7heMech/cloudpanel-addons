// The pieces a tweak's row on the page is made of; each tweak module renders its own row with them.
import { esc } from "../../../lib/app-http";
import { badgeHtml, settingLineHtml, type SettingLine } from "../../../lib/app-ui";
import { commandHtml, commandsHtml, RUN_REPAIR } from "../../../lib/notices";
import { declaresLock } from "../../../lib/root-locks";
import type { SystemTweaksVerb } from "../tweak";

export type Row = SettingLine;
export const badge = badgeHtml;
export const settingLine = settingLineHtml;

const REMOVE = "To remove it from the server, switch it on and off again.";
const REMOVE_LOCKED = `To remove it from the server, run ${commandHtml("clp-addons unlock system-tweaks")} as root, then switch it on and off again.`;

/** A row of a protection root can lock (`clp-addons lock system-tweaks`): while it is, an on switch stays on and an off one can only go on. */
export function lockableRow(verb: SystemTweaksVerb, row: Row, locked: boolean): string {
  if (!frozen(verb, locked)) return settingLine(row);
  // On and off again would end on: the lock lets it go only one way.
  return settingLine({ ...row, disabled: row.disabled || !!row.checked, below: row.below?.replace(REMOVE, REMOVE_LOCKED) });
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

/** The status under a row's line; nothing when there is nothing to add to the switch. */
export function statusLine(status: Status): string {
  if (typeof status !== "string") return `${statusLine(status.text)}${reasonFold(status.why, status.row)}`;
  return status ? `<p class="st-status">${status}</p>` : "";
}

/** Closed at first; a repaint keeps it open by its id. */
export function reasonFold(why: string, row = ""): string {
  const id = `${row} ${why}`.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 120);
  return why ? `<details class="st-fold" id="st-why-${id}"><summary>Reason</summary><p class="hint">${commandsHtml(why)}</p></details>` : "";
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
