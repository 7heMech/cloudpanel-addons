// This process's stdio, by file descriptor. Nothing here or elsewhere uses
// `process.stdin`, `process.stdout` or `process.stderr`: naming one compiles
// Node's tty, readline and fs/promises modules into the binary, about 1 MiB,
// and `process.stdout.write` loses what a slow reader had not taken when the
// process exits. `bun run smoke:binary` fails when those modules come back.
import { dlopen, FFIType } from "bun:ffi";
import { fstatSync, readSync, writeSync } from "node:fs";

type Output = 1 | 2;

const TIOCGWINSZ = 0x5413;
const FULL_PIPE_RETRY_MS = 2;

type TerminalLib = ReturnType<typeof loadTerminalLib>;

function loadTerminalLib() {
  return dlopen("libc.so.6", {
    isatty: { args: [FFIType.i32], returns: FFIType.i32 },
    ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.pointer], returns: FFIType.i32 },
  });
}

let terminalLib: TerminalLib | null | undefined;

function libc(): TerminalLib | null {
  if (terminalLib === undefined) {
    try {
      terminalLib = loadTerminalLib();
    } catch {
      terminalLib = null;
    }
  }
  return terminalLib;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/**
 * Returns once every byte is written: a pipe takes 64 KiB at a time, and one
 * that another process made non-blocking refuses more until it is read. A
 * reader or terminal that has gone is not this process's failure, as with
 * `console.log`.
 */
export function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.byteLength;) {
    try {
      at += writeSync(fd, bytes, at);
    } catch (error) {
      if (errorCode(error) === "EPIPE" || (errorCode(error) === "EIO" && fstatSync(fd).isCharacterDevice())) return;
      if (errorCode(error) !== "EAGAIN") throw error;
      Bun.sleepSync(FULL_PIPE_RETRY_MS);
    }
  }
}

export const stdio = {
  out(text: string): void {
    writeAll(1, text);
  },

  err(text: string): void {
    writeAll(2, text);
  },

  isTerminal(fd: 0 | Output): boolean {
    // Asked first, so a pipe, a file or journald never loads libc for the answer.
    try {
      if (!fstatSync(fd).isCharacterDevice()) return false;
    } catch {
      return false;
    }
    return libc()?.symbols.isatty(fd) === 1;
  },

  /** The terminal's width, or null for anything else. */
  columns(fd: Output): number | null {
    const size = new Uint16Array(4);
    if (!stdio.isTerminal(fd) || libc()?.symbols.ioctl(fd, TIOCGWINSZ, size) !== 0) return null;
    return size[1] || null;
  },
};

/** Whether text written to `fd` may carry colors. `FORCE_COLOR` does not make a pipe or a log a terminal. */
export function showsColors(fd: Output): boolean {
  const { NO_COLOR, TERM } = process.env;
  return !NO_COLOR && Boolean(TERM) && TERM !== "dumb" && stdio.isTerminal(fd);
}

/** What was typed since the last read, waiting for the first key; null once the terminal has gone. */
export function readKeys(): string | null {
  const buffer = Buffer.alloc(64);
  for (;;) {
    try {
      const length = readSync(0, buffer, 0, buffer.byteLength, null);
      return length > 0 ? buffer.toString("utf-8", 0, length) : null;
    } catch (error) {
      if (errorCode(error) !== "EAGAIN") return null;
      Bun.sleepSync(FULL_PIPE_RETRY_MS);
    }
  }
}

function stty(args: string[]): string {
  const result = Bun.spawnSync(["stty", ...args], { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(`stty: ${result.stderr.toString().trim() || `exit ${result.exitCode}`}`);
  return result.stdout.toString().trim();
}

/**
 * Hands every key to `readKeys` as it is typed, Ctrl-C included, unechoed.
 * Output keeps turning "\n" into a new line. Returns what puts the terminal back,
 * which does nothing once the terminal has gone.
 */
export function captureKeys(): () => void {
  const saved = stty(["-g"]);
  stty(["-brkint", "-icrnl", "-inpck", "-istrip", "-ixon", "-echo", "-icanon", "-iexten", "-isig", "min", "1", "time", "0"]);
  return () => {
    try {
      stty([saved]);
    } catch {
      // There is no terminal left to put back.
    }
  };
}
