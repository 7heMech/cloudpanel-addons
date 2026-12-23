import { esc } from "./app-http";
import { CLIPBOARD } from "./clipboard";

/** A command inside a line of text; a click copies it. */
export function commandHtml(command: string): string {
  const shown = esc(command);
  return `<button class="copy-chip" type="button" onclick="copyText(this, 'Command')" title="Copy command" aria-label="Copy command ${shown}"><code>${shown}</code>${CLIPBOARD}</button>`;
}

export const RUN_REPAIR = `Run ${commandHtml("clp-addons repair")} as root.`;

/** Whole commands only: a quoted message can hold anything, and what is offered here gets pasted into a root shell. */
const COMMANDS = new RegExp(`(?<![\\w./-])(?:${[
  "clp-addons (?:step-up(?: reset| trust (?:<user>|[\\w.@-]{0,63}[\\w@-])|(?! (?:reset|trust)))|firewall panel-gate off|repair --rebaseline|repair|update)",
  "dpkg --configure -a",
  "(?:dpkg -l|apt-get install --reinstall) [a-z0-9][a-z0-9.+-]*[a-z0-9+]",
  "apt upgrade",
].join("|")})(?! -)(?=[;,.:)"']*(?:\\s|$))`, "g");

/** Plain text, such as root's own words for a problem, with the commands it names ready to copy. */
export function commandsHtml(text: string): string {
  let html = "";
  let end = 0;
  for (const match of text.matchAll(COMMANDS)) {
    html += esc(text.slice(end, match.index)) + commandHtml(match[0]);
    end = match.index + match[0].length;
  }
  return html + esc(text.slice(end));
}

/** Every field but `command` is HTML. */
export interface TaskNotice {
  /** The problem, in a few words. */
  title: string;
  /** What it is about, one line each. */
  items?: string[];
  /** Why it matters and what to do. */
  text?: string;
  /** Plain text for a root shell, shown whole with a Copy button. */
  command?: string;
  /** The button that does it from here instead. */
  action?: string;
}

/** A problem someone has to act on: what is wrong in bold, then what to do, then the command or button that does it. */
export function taskNotice({ title, items, text, command, action }: TaskNotice): string {
  return `<div class="notice task-notice" role="status">
    <strong>${title}</strong>${items?.length ? `
    <ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>` : ""}${text ? `
    <p>${text}</p>` : ""}${command ? `
    ${commandBlock(command)}` : ""}${action ? `
    <div class="task-notice-action">${action}</div>` : ""}
  </div>`;
}

/** A command on its own, with its Copy button. */
export function commandBlock(command: string): string {
  return `<div class="copy-block"><pre>${esc(command)}</pre><button class="btn copy-button" type="button" onclick="copyText(this.previousElementSibling, 'Command')" title="Copy command" aria-label="Copy command">${CLIPBOARD}</button></div>`;
}
