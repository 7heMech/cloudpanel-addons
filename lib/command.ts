import { ActionCommandFailure, failAction } from "./action";
import { errorMessage } from "./errors";

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode?: number | null;
}

const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

function outputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return String(UTF8_DECODER.decode(value));
  return value == null ? "" : String(value);
}

/** `env` is added to this process's environment. `input` goes to stdin, where a secret is not readable in /proc as in `args`. */
export function runCommand(
  command: string, args: string[], timeoutMs?: number, env?: Record<string, string>, input?: string, cwd?: string,
): CommandResult {
  try {
    const result = Bun.spawnSync([command, ...args], {
      stdin: input === undefined ? "ignore" : Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
      env: env ? { ...process.env, ...env } : process.env,
      cwd,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    return {
      ok: result.success,
      stdout: outputText(result.stdout),
      stderr: outputText(result.stderr),
      exitCode: result.exitCode,
    };
  } catch (error) {
    // Bun throws when the command cannot be started at all, such as a missing binary.
    const e = error as { stdout?: unknown; stderr?: unknown };
    return { ok: false, stdout: outputText(e.stdout), stderr: outputText(e.stderr) || errorMessage(error), exitCode: null };
  }
}

/** `runCommand` for a process that has to go on answering meanwhile. */
export async function runCommandAsync(command: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  try {
    const child = Bun.spawn([command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeoutMs, killSignal: "SIGKILL" });
    const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    return { ok: exitCode === 0, stdout, stderr, exitCode };
  } catch (error) {
    return { ok: false, stdout: "", stderr: errorMessage(error), exitCode: null };
  }
}

export function commandOutput(result: CommandResult, lines?: number): string {
  const said = (result.stderr || result.stdout).trim();
  return lines === undefined ? said : said.split("\n").slice(-lines).join(" ");
}

export function requireSuccess(result: CommandResult, what: string): void {
  if (!result.ok) failAction(`${what}: ${commandOutput(result) || `exit ${result.exitCode ?? "unknown"}`}`);
}

export function commandFailure(command: string, result: CommandResult): ActionCommandFailure {
  return new ActionCommandFailure(command, result.stderr || result.stdout);
}

function commandFailureMessage(cmd: string, args: string[]): string {
  return `Command failed: ${cmd}${args.length ? ` ${args.join(" ")}` : ""}`;
}

/** What `run` throws. `status` is null for a command that a signal or its timeout ended. */
export class CommandError extends Error {
  constructor(message: string, readonly status: number | null, readonly stdout: string, readonly stderr: string) {
    super(message);
  }
}

/**
 * A command's stdout; throws unless it exits 0, also when it cannot be
 * started. `inherit` gives it this process's stdio instead, and returns "".
 */
export function run(
  cmd: string,
  args: string[],
  options: { inherit?: boolean; env?: Record<string, string | undefined>; timeoutMs?: number } = {},
): string {
  const result = Bun.spawnSync([cmd, ...args], {
    stdio: options.inherit ? ["inherit", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
    env: options.env ?? process.env,
    timeout: options.timeoutMs,
  });
  const stdout = outputText(result.stdout);
  if (result.success) return stdout;
  const stderr = outputText(result.stderr);
  const what = result.exitedDueToTimeout ? `${commandFailureMessage(cmd, args)} (timed out)` : commandFailureMessage(cmd, args);
  throw new CommandError(stderr ? `${what}\n${stderr}` : what, result.exitCode, stdout, stderr);
}

export function tryRun(cmd: string, args: string[]): { ok: boolean; out: string } {
  try {
    const result = Bun.spawnSync([cmd, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    if (result.success) return { ok: true, out: outputText(result.stdout).trim() };
    const stderr = outputText(result.stderr);
    const stdout = outputText(result.stdout);
    return { ok: false, out: (stderr || stdout || commandFailureMessage(cmd, args)).trim() };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
    const stderr = outputText(e.stderr);
    const stdout = outputText(e.stdout);
    return { ok: false, out: (stderr || stdout || outputText(e.message) || commandFailureMessage(cmd, args)).trim() };
  }
}

export function have(cmd: string): boolean {
  return Bun.which(cmd, { PATH: process.env.PATH }) !== null;
}
