// The pieces a tweak's row on the page is made of; each tweak module renders its own row with them.
import { esc } from "../../../lib/app-http";
import { badgeHtml, settingRowHtml, type SettingRow } from "../../../lib/app-ui";
import { RUN_REPAIR } from "../../../lib/notices";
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

/** The status line under a row's description; nothing when there is nothing to add to the switch. */
export function statusLine(html: string): string {
  return html ? `<p class="st-status">${html}</p>` : "";
}

/** The status of a protection the switch says all about: empty unless the server disagrees with it. */
export function mismatchLine(enabled: boolean, active: boolean, leftover = false): string {
  if (enabled) return active ? "" : `${badge("Not applied", "warn")} <span>${RUN_REPAIR}</span>`;
  if (active) return `${badge("Still on", "warn")} <span>The server still has this in place.</span>`;
  return leftover ? `${badge("Not removed", "warn")} <span>Part of this is still on the server.</span>` : "";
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
