import { showsColors, stdio } from "./stdio";

export function paint(code: string, text: string, fd: 1 | 2 = 1): string {
  return showsColors(fd) ? `\x1b[${code}m${text}\x1b[0m` : text;
}

/** The first `width` characters of a line, with every color code kept so each one still ends. */
export function clipLine(line: string, width: number): string {
  let left = width;
  return line.replace(/(\x1b\[[0-9;]*m)|./gsu, (part, color?: string) => color !== undefined || left-- > 0 ? part : "");
}

let redrawing = false;
const endRedraw = () => {
  if (redrawing) stdio.out("\n");
  redrawing = false;
};

/** Keep an in-place progress tick on one terminal row so `\r\x1b[K` clears all of it. */
function fitProgress(message: string, columns = stdio.columns(1) ?? 80): string {
  const max = Math.max(1, columns - 3);
  if (message.length <= max) return message;
  return max === 1 ? "…" : `${message.slice(0, max - 1)}…`;
}

export type OnProgress = (progress: string, done: boolean) => void;

let collected: string[] | null = null;

/** Adds a warning to what `collectWarnings` keeps; `log.warn` and `log.err` do it themselves. */
export function noteWarning(message: string): void {
  collected?.push(message);
}

/** Runs `work` and hands every warning and error it logged to `keep`, also when it throws. They are still printed. */
export async function collectWarnings<T>(work: () => T | Promise<T>, keep: (warnings: string[]) => void): Promise<T> {
  const mine: string[] = collected = [];
  try {
    return await work();
  } finally {
    collected = null;
    keep(mine);
  }
}

export const log = {
  step: (m: string) => { endRedraw(); console.log(`${paint("2", "›")} ${m}`); },
  ok: (m: string) => { endRedraw(); console.log(`${paint("32", "✓")} ${m}`); },
  warn: (m: string) => { endRedraw(); noteWarning(m); console.warn(`${paint("33", "!", 2)} ${m}`); },
  err: (m: string) => { endRedraw(); noteWarning(m); console.error(`${paint("31", "✗", 2)} ${m}`); },
  plain: (m = "") => { endRedraw(); console.log(m); },
  progress: (m: string, done: boolean) => {
    if (!stdio.isTerminal(1) || process.env.TERM === "dumb") {
      if (done) log.step(m);
      return;
    }
    const text = done ? m : fitProgress(m);
    stdio.out(`\r\x1b[K${paint("2", "›")} ${text}`);
    redrawing = !done;
    if (done) stdio.out("\n");
  },
};

export class Fatal extends Error {}

export function fatal(message: string): never {
  endRedraw();
  throw new Fatal(message);
}

export function requireRoot(verb: string, why = "modifies system state"): void {
  if (process.getuid?.() !== 0) {
    fatal(`'${verb}' ${why} and must run as root`);
  }
}
