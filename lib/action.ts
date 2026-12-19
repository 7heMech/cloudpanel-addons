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

/**
 * Aborts a root action with a structured `ActionFailure`.
 * `replyToAction()` catches this error, logs it to stderr, and writes
 * `{ ok: false, error, data? }` to stdout with exit code 1.
 *
 * @example
 * ```ts
 * if (!domain) failAction("missing --domain");
 * ```
 */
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

/**
 * Writes a single sanitized `{ ok: true, data }` JSON reply line to stdout.
 * Most actions return their payload from `replyToAction()` instead of calling
 * this directly. Use `createVerbEmitter()` to type-check replies against `verbs.ts`.
 *
 * @example
 * ```ts
 * emitActionOk({ enabled: true });
 * ```
 */
export function emitActionOk(data: unknown): void {
  process.stdout.write(`${JSON.stringify(jsonSafe({ ok: true, data }))}\n`);
}

/**
 * Writes `{ ok: true, data }` to stdout after checking `data` against
 * `Results[verb]` from the addon's `verbs.ts` contract interface.
 *
 * @example
 * ```ts
 * emitVerbOk<SmtpVerbResults, "list">("list", state);
 * ```
 */
export function emitVerbOk<Results extends object, K extends keyof Results & string>(
  _verb: K,
  data: Results[K],
): void {
  emitActionOk(data);
}

export interface VerbEmitter<Results extends object> {
  /** Writes `{ ok: true, data }` to stdout after checking `data` against `Results[verb]`, then returns `REPLIED`. */
  emit<K extends keyof Results & string>(verb: K, data: Results[K]): typeof REPLIED;
  /** Returns `data` unchanged after checking it against `Results[verb]`, for use inside `replyToAction()`. */
  result<K extends keyof Results & string>(verb: K, data: Results[K]): Results[K];
}

/**
 * Creates a zero-overhead reply helper bound to an addon's `verbs.ts` result
 * contract interface so root `action.ts` handlers type-check every verb payload.
 *
 * @example
 * ```ts
 * const reply = createVerbEmitter<SmtpVerbResults>();
 * return reply.result("list", state);
 * ```
 */
export function createVerbEmitter<Results extends object>(): VerbEmitter<Results> {
  return {
    emit: (_verb, data) => {
      emitActionOk(data);
      return REPLIED;
    },
    result: (_verb, data) => data,
  };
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

/**
 * Fails the action unless the current process runs as UID 0 (root).
 * Call this at the top of every root `execute*Action()` function.
 *
 * @example
 * ```ts
 * requireRoot("maintenance", options.rootUid);
 * ```
 */
export function requireRoot(addon: string, uid?: number): void {
  if ((uid ?? process.getuid?.()) !== 0) failAction(`${addon} actions must run as root`);
}

export interface ParsedFlags<V extends string = string, B extends string = string> {
  values: Partial<Record<V, string>>;
  booleans: Partial<Record<B, boolean>>;
}

/**
 * Gateway-injected identity and authorization flags must arrive in `--flag=value`
 * form so a preceding value flag can never swallow them as its space-separated
 * argument and accidentally drop delegated scoping.
 */
const EQUALS_ONLY_FLAGS: ReadonlySet<string> = new Set(["--as-user", "--access-level", "--preview-user", "--panel-user"]);

/**
 * Parses declared value and boolean `--` flags for a root action.
 * Refuses unknown arguments, space-separated values starting with `--`, and
 * space-form gateway identity flags (`--as-user`, `--access-level`,
 * `--preview-user`, `--panel-user`).
 *
 * @example
 * ```ts
 * const { values, booleans } = parseActionFlags(argv.slice(1), {
 *   values: ["--domain", ...DELEGATED_FLAG_NAMES],
 *   booleans: ["--force"],
 * });
 * ```
 */
export function parseActionFlags<const V extends string = never, const B extends string = never>(
  args: string[],
  spec: { values?: readonly V[]; booleans?: readonly B[] },
): ParsedFlags<V, B> {
  const valueSet = new Set<string>(spec.values ?? []);
  const boolSet = new Set<string>(spec.booleans ?? []);
  const values: Partial<Record<V, string>> = {};
  const booleans: Partial<Record<B, boolean>> = {};
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const eq = raw.indexOf("=");
    if (eq > 0 && valueSet.has(raw.slice(0, eq))) {
      values[raw.slice(0, eq) as V] = raw.slice(eq + 1);
      continue;
    }
    if (boolSet.has(raw)) {
      booleans[raw as B] = true;
      continue;
    }
    if (valueSet.has(raw)) {
      if (EQUALS_ONLY_FLAGS.has(raw)) failAction(`${raw} must use ${raw}=<value> form`);
      if (i + 1 >= args.length || args[i + 1]!.startsWith("--")) failAction(`${raw} needs a value`);
      values[raw as V] = args[++i]!;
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
export type DelegatedFlagName = (typeof DELEGATED_FLAG_NAMES)[number];

/**
 * Validates gateway-injected delegation flags (`--as-user`, `--access-level`,
 * `--preview-user`) parsed by `parseActionFlags()`. Pass the result to
 * `authorizeDelegatedAction()` in every delegatable root action.
 *
 * @example
 * ```ts
 * const { values } = parseActionFlags(argv.slice(1), {
 *   values: ["--domain", ...DELEGATED_FLAG_NAMES],
 * });
 * const delegated = parseDelegatedFlags(values, { allowPreview: verb === "status", verb });
 * ```
 */
export function parseDelegatedFlags(
  values: Partial<Record<DelegatedFlagName, string>>,
  options: { allowAsUser?: boolean; allowPreview?: boolean; verb?: string } = {},
): DelegatedFlags {
  const asUser = values["--as-user"] ?? "";
  const previewUser = values["--preview-user"] ?? "";
  const rawLevel = values["--access-level"] ?? "";
  if (rawLevel && rawLevel !== "read" && rawLevel !== "write") failAction("invalid access level");
  if (asUser && !PANEL_USER_NAME_RE.test(asUser)) failAction("that is not a valid panel user name");
  if (previewUser && !PANEL_USER_NAME_RE.test(previewUser)) failAction("that is not a valid panel user name");
  if (asUser && previewUser) failAction("--as-user and --preview-user cannot be combined");
  if (rawLevel && !asUser) failAction("--access-level needs --as-user");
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
