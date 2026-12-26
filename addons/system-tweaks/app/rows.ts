// The pieces a tweak's row on the page is made of; each tweak module renders its own row with them.
import { esc } from "../../../lib/app-http";
import { badgeHtml, settingRowHtml, type SettingRow } from "../../../lib/app-ui";
import { commandsHtml, RUN_REPAIR } from "../../../lib/notices";
import { declaresLock } from "../../../lib/root-locks";
import type { SystemTweaksVerb } from "../tweak";

export type Row = SettingRow;
export const badge = badgeHtml;
export const settingRow = settingRowHtml;

/** A row of a protection root can lock (`clp-addons lock system-tweaks`): while it is, an on switch stays on and an off one can only go on. */
export function lockableRow(verb: SystemTweaksVerb, row: Row, locked: boolean): string {
  return settingRow({ ...row, disabled: row.disabled || (frozen(verb, locked) && !!row.checked) });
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
export interface Explained { text: string; why: string }
export type Status = string | Explained;

/** What only matters to someone who looks into it, closed under its row; `html` is block content. */
export function fold(summary: string, html: string): string {
  return `
          <details class="st-fold"><summary>${summary}</summary>${html}</details>`;
}

/** The status line under a row's description; nothing when there is nothing to add to the switch. */
export function statusLine(status: Status): string {
  if (typeof status !== "string") return `${statusLine(status.text)}${reasonFold(status.why)}`;
  return status ? `<p class="st-status">${status}</p>` : "";
}

export function reasonFold(why: string): string {
  return why ? fold("Reason", `<p class="hint">${commandsHtml(why)}</p>`) : "";
}

export function unknown(why: string, text = "Could not check whether this is in place."): Explained {
  return { text: `${badge("Unknown", "warn")} <span>${text}</span>`, why };
}

/** The status of a protection the switch says all about: empty unless the server disagrees with it. */
export function mismatchLine(enabled: boolean, active: boolean, leftover = false): string {
  if (enabled) return active ? "" : `${badge("Not applied", "warn")} <span>${RUN_REPAIR}</span>`;
  if (!active && !leftover) return "";
  return `${badge(active ? "Still on" : "Not removed", "warn")} <span>To remove it from the server, switch it on and off again.</span>`;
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
