import { esc, escJs } from "./app-http";
import { CLIPBOARD } from "./clipboard";

/** `what` names the value in a tooltip, which starts "Copy", as in "Copy webhook URL". */
const copyLabel = (what: string) => `Copy ${what[0]!.toLowerCase()}${what.slice(1)}`;

/** A value inside a line of text or a list; a click copies it and says `what` was copied. */
export function copyChip(value: string, what: string): string {
  const shown = esc(value);
  return `<button class="copy-chip" type="button" onclick="copyText(this, '${escJs(what)}')" title="${esc(copyLabel(what))}" aria-label="${esc(copyLabel(what))} ${shown}"><code>${shown}</code>${CLIPBOARD}</button>`;
}

export const commandHtml = (command: string): string => copyChip(command, "Command");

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

export interface CopyBlockOptions {
  /** The `<pre>`'s id, for a script that fills it. */
  id?: string;
  /** More attributes for the `<pre>`, as HTML. */
  attributes?: string;
  /** Text that scrolls instead of wrapping. */
  log?: boolean;
  /** Shown while the block is empty, when there is nothing to copy. */
  empty?: string;
  disabled?: boolean;
  /** Another icon button beside Copy, as HTML. */
  action?: string;
}

/** A value on its own, with Copy inside its top right corner. Copying says `what` was copied. */
export function copyBlock(value: string, what: string, { id, attributes, log, empty, disabled, action = "" }: CopyBlockOptions = {}): string {
  const pre = `<pre${id ? ` id="${esc(id)}"` : ""}${attributes ? ` ${attributes}` : ""}${empty ? ` data-empty="${esc(empty)}"` : ""}>${esc(value)}</pre>`;
  return `<div class="copy-block${log ? " copy-log" : ""}">${pre}<button class="btn copy-button" type="button"${disabled ? " disabled" : ` onclick="copyText(this.previousElementSibling, '${escJs(what)}')"`} title="${esc(copyLabel(what))}" aria-label="${esc(copyLabel(what))}">${CLIPBOARD}</button>${action}</div>`;
}

export const commandBlock = (command: string): string => copyBlock(command, "Command");

/** A job's log, which job-watch.client.js fills while the job runs. */
export const jobLogBlock = (log: string): string => copyBlock(log, "Log", { id: "job-log", log: true, empty: "(no output yet)" });
