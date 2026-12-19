// The reply protocol of `clp-addons action <addon> <verb>`: one JSON line on
// stdout, the message on stderr for the gateway's journal.
import { errorMessage } from "./errors";
import { PANEL_USER_NAME_RE } from "./panel-users";

export class ActionFailure extends Error {
  readonly data?: unknown;

  constructor(message: string, data?: unknown) {
    super(message);
    this.name = "ActionFailure";
    this.data = data;
  }
}

export class ActionCommandFailure extends Error {
  constructor(readonly command: string, readonly output = "") {
    super(`command failed: ${command}`);
    this.name = "ActionCommandFailure";
  }
}

export function failAction(message: string, data?: unknown): never {
  throw new ActionFailure(message, data);
}

function stripJsonControls(value: string): string {
  // Newline, tab and CR stay: JSON.stringify escapes them.
  return value
    .replaceAll("\u001b", "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

function jsonSafe(value: unknown): unknown {
  if (typeof value === "string") return stripJsonControls(value);
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) result[key] = jsonSafe(item);
    return result;
  }
  return value;
}

export function emitActionOk(data: unknown): void {
  process.stdout.write(`${JSON.stringify(jsonSafe({ ok: true, data }))}\n`);
}

export function actionErrorJson(message: string, data?: unknown): string {
  const reply: Record<string, unknown> = { ok: false, error: stripJsonControls(message) };
  if (data !== undefined) reply.data = jsonSafe(data);
  return JSON.stringify(reply);
}

export function emitActionError(addon: string, message: string, data?: unknown): void {
  process.stderr.write(`[${addon}] ERROR: ${message}\n`);
  process.stdout.write(`${actionErrorJson(message, data)}\n`);
}

export function reportActionFailure(addon: string, error: unknown, emit = true, message = errorMessage(error)): 1 {
  if (emit) emitActionError(addon, message, error instanceof ActionFailure ? error.data : undefined);
  else process.stderr.write(`[${addon}] ERROR: ${message}\n`);
  return 1;
}

export function parseJsonRequest(raw: string, maxBytes: number): Record<string, unknown> {
  if (Buffer.byteLength(raw, "utf8") > maxBytes) failAction("the request is too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    failAction("the request must be JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) failAction("the request must be a JSON object");
  return parsed as Record<string, unknown>;
}

export async function readJsonRequest(input: string | undefined, maxBytes: number): Promise<Record<string, unknown>> {
  return parseJsonRequest(input ?? await Bun.stdin.text(), maxBytes);
}

/** Returned by a verb that wrote its own replies, such as a stream of job snapshots. */
export const REPLIED = Symbol("replied");

export function requireRoot(addon: string, uid?: number): void {
  if ((uid ?? process.getuid?.()) !== 0) failAction(`${addon} actions must run as root`);
}

export interface ParsedFlags {
  values: Record<string, string>;
  booleans: Record<string, boolean>;
}

/**
 * Splits `--flag=value` for declared value flags, checks missing values and
 * unknown arguments, and returns collected string/boolean flag maps.
 */
export function parseActionFlags(
  args: string[],
  spec: { values?: readonly string[]; booleans?: readonly string[] },
): ParsedFlags {
  const valueSet = new Set(spec.values ?? []);
  const boolSet = new Set(spec.booleans ?? []);
  const values: Record<string, string> = {};
  const booleans: Record<string, boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const eq = raw.indexOf("=");
    if (eq > 0 && valueSet.has(raw.slice(0, eq))) {
      values[raw.slice(0, eq)] = raw.slice(eq + 1);
      continue;
    }
    if (boolSet.has(raw)) {
      booleans[raw] = true;
      continue;
    }
    if (valueSet.has(raw)) {
      if (i + 1 >= args.length) failAction(`${raw} needs a value`);
      values[raw] = args[++i]!;
      continue;
    }
    failAction(`unknown argument: '${raw}'`);
  }
  return { values, booleans };
}

export interface DelegatedFlags {
  asUser: string;
  accessLevel: "" | "read" | "write";
  previewUser: string;
}

export const DELEGATED_FLAG_NAMES = ["--as-user", "--access-level", "--preview-user"] as const;

export function parseDelegatedFlags(
  values: Record<string, string>,
  options: { allowAsUser?: boolean; allowPreview?: boolean; verb?: string } = {},
): DelegatedFlags {
  const asUser = values["--as-user"] ?? "";
  const previewUser = values["--preview-user"] ?? "";
  const rawLevel = values["--access-level"] ?? "";
  if (rawLevel && rawLevel !== "read" && rawLevel !== "write") failAction("invalid access level");
  if (asUser && !PANEL_USER_NAME_RE.test(asUser)) failAction("that is not a valid panel user name");
  if (previewUser && !PANEL_USER_NAME_RE.test(previewUser)) failAction("that is not a valid panel user name");
  if (asUser && previewUser) failAction("--as-user and --preview-user cannot be combined");
  if (rawLevel && !asUser) failAction("--access-level requires --as-user");
  if (asUser && options.allowAsUser === false) failAction(`${options.verb ?? "this action"} does not accept --as-user`);
  if (previewUser && options.allowPreview === false) failAction(`${options.verb ?? "this action"} does not accept --preview-user`);
  return { asUser, accessLevel: rawLevel as "" | "read" | "write", previewUser };
}

export async function replyToAction(addon: string, emit: boolean, run: () => unknown): Promise<number> {
  try {
    const data = await run();
    if (emit && data !== REPLIED) emitActionOk(data);
    return 0;
  } catch (error) {
    return reportActionFailure(addon, error, emit);
  }
}
