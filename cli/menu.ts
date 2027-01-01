import { errorMessage } from "../lib/errors";
import { dashboardUrl } from "./addons";
import { ADDONS, ADDON_NAMES, addonEnabled } from "../addons/catalog";
import { unitActive } from "../lib/systemd";
import { MANAGER_UNIT } from "../lib/paths";
import { CLI_VERSION } from "../lib/version";
import { cmdRepair } from "./repair";
import { cmdStatus } from "./status";
import { applyDisable, applyEnable } from "./toggle";
import { cmdUpdate } from "./update";
import { clipLine, log, paint } from "../lib/log";
import { captureKeys, readKeys, stdio } from "../lib/stdio";
import { savedUpdate, shownRelease, type CliUpdateInfo } from "../lib/update-check";

const KEYS = "↑/↓ move · Space toggle · Enter apply · s status · r repair · u update · q quit";
const QUIT_KEYS = ["q", "\x1b", "\x03", "\x04"];

interface MenuState {
  /** The addons this box's architecture can run, and any already enabled. */
  names: string[];
  cursor: number;
  enabled: Set<string>;
  wanted: Set<string>;
  manager: string;
  /** Worked out once: a redraw runs on every keypress. */
  dashboard: string;
  update: CliUpdateInfo | null;
}

function readEnabled(names: string[]): Set<string> {
  return new Set(names.filter((name) => addonEnabled(ADDONS[name]!)));
}

function addonRows(names: string[], cursor: number, wanted: Set<string>, changed: (name: string) => boolean): string[] {
  const nameWidth = Math.max(...names.map((name) => name.length));
  return names.map((name, index) => {
    const on = wanted.has(name);
    const mark = on ? "[x]" : "[ ]";
    const pointer = index === cursor ? paint("36", "›") : " ";
    const label = `${mark} ${name.padEnd(nameWidth)}`;
    const note = changed(name) ? paint("33", on ? "enable" : "disable") : paint("2", ADDONS[name]!.description);
    return ` ${pointer} ${changed(name) ? paint("33", label) : index === cursor ? paint("1", label) : label}  ${note}`;
  });
}

function moved(key: string, cursor: number, count: number): number | null {
  if (key === "\x1b[A" || key === "k") return (cursor + count - 1) % count;
  if (key === "\x1b[B" || key === "j") return (cursor + 1) % count;
  return null;
}

function toggle(wanted: Set<string>, name: string): void {
  if (wanted.has(name)) wanted.delete(name);
  else wanted.add(name);
}

function frame(state: MenuState): string[] {
  const manager = state.manager;
  const header = [
    paint("1", `CloudPanel Addons v${CLI_VERSION.replace(/^v/, "")}`),
    manager === "active" ? paint("32", "● manager active") : paint("31", `● manager ${manager}`),
    state.update?.hasUpdate ? paint("33", `v${state.update.latest} ${state.update.urgent ? "urgent update" : "available"}`) : "",
  ].filter(Boolean).join("  ");
  const changed = (name: string) => state.wanted.has(name) !== state.enabled.has(name);
  const pending = state.names.filter(changed).length;
  return [
    ` ${header}`,
    ` ${paint("2", state.dashboard)}`,
    "",
    ...addonRows(state.names, state.cursor, state.wanted, changed),
    "",
    ` ${paint("2", KEYS)}${pending ? paint("33", `  ·  ${pending} pending`) : ""}`,
  ];
}

function screen() {
  let drawn = 0;
  let restore: (() => void) | null = null;
  return {
    draw(lines: string[]) {
      const width = Math.max(20, (stdio.columns(1) ?? 80) - 1);
      stdio.out(`${drawn ? `\x1b[${drawn}A\r` : ""}\x1b[J${lines.map((line) => clipLine(line, width)).join("\n")}\n`);
      drawn = lines.length;
    },
    capture() {
      restore = captureKeys();
      stdio.out("\x1b[?25l");
    },
    /** Leaves the block where it is, so the next draw starts a new one below. */
    release() {
      try {
        restore?.();
      } finally {
        restore = null;
        drawn = 0;
        stdio.out("\x1b[?25h");
      }
    },
  };
}

export async function cmdMenu(): Promise<void> {
  const names = ADDON_NAMES;
  const enabled = readEnabled(names);
  const state: MenuState = {
    names, cursor: 0, enabled, wanted: new Set(enabled), manager: unitActive(MANAGER_UNIT), dashboard: dashboardUrl(), update: savedUpdate(CLI_VERSION),
  };
  const view = screen();

  // Each runs below the menu with the terminal back in cooked mode, so its
  // output and Ctrl-C behave as they would for the command typed out.
  const run = async (task: () => unknown | Promise<unknown>): Promise<void> => {
    view.release();
    stdio.out("\n");
    try {
      await task();
    } catch (error) {
      log.err(errorMessage(error));
    }
    stdio.out("\n");
    state.enabled = readEnabled(state.names);
    state.wanted = new Set(state.enabled);
    state.manager = unitActive(MANAGER_UNIT);
    state.update = savedUpdate(CLI_VERSION);
    view.capture();
  };

  const apply = async () => {
    for (const name of state.names) {
      if (state.wanted.has(name) && !state.enabled.has(name)) await applyEnable(name);
    }
    for (const name of state.names) {
      if (!state.wanted.has(name) && state.enabled.has(name)) await applyDisable(name);
    }
  };

  view.capture();
  try {
    for (;;) {
      view.draw(frame(state));
      const key = readKeys();
      switch (key) {
        case "\x1b[A": case "k": case "\x1b[B": case "j":
          state.cursor = moved(key, state.cursor, state.names.length)!; break;
        case " ":
          toggle(state.wanted, state.names[state.cursor]!); break;
        case "\r": case "\n":
          if (state.names.some((name) => state.wanted.has(name) !== state.enabled.has(name))) await run(apply);
          break;
        case "s":
          await run(cmdStatus); break;
        case "r":
          await run(() => cmdRepair([])); break;
        case "u":
          // The process that would draw the menu again is the binary update
          // just replaced, so it ends here.
          view.release();
          stdio.out("\n");
          await cmdUpdate(shownRelease(state.update));
          return;
        default:
          if (key === null || QUIT_KEYS.includes(key)) return;
      }
    }
  } finally {
    view.release();
  }
}
