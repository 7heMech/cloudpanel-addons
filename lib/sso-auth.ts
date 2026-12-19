// Shared between manager and root gateway: CloudPanel session parsing and SSO/access gating.
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } from "node:constants";
import { dirname } from "node:path";
import { AUTH_SOCKET_PATH, PANEL_PHP_INI } from "./paths";
import { panelUserGid, panelUserUid } from "./unix-ids";
import { effectiveAddonAccess, primaryDelegatedRole, readAccessPolicy, type DelegatableAddon } from "./delegated-access";
import { jsonResponse } from "./app-http";
import { callGatewayAuth } from "./gateway-client";

export { panelUserGid, panelUserUid };

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();
const LOGIN_REDIRECT_BYTES = UTF8_ENCODER.encode([
  "<!DOCTYPE html>",
  "<html>",
  "    <head>",
  '        <meta charset="UTF-8" />',
  `        <meta http-equiv="refresh" content="0;url='/login'" />`,
  "",
  "        <title>Redirecting to /login</title>",
  "    </head>",
  "    <body>",
  '        Redirecting to <a href="/login">/login</a>.',
  "    </body>",
  "</html>",
].join("\n"));

const SESSION_COOKIE = "cloudpanel";
const SESSION_ID_RE = /^[a-zA-Z0-9,-]+$/;
const USER_RE = /^[a-zA-Z0-9_.@-]{1,128}$/;
const ROLE_RE = /^ROLE_[A-Z0-9_]{1,120}$/;
const TOKEN_CLASS = "Symfony\\Component\\Security\\Http\\Authenticator\\Token\\PostAuthenticationToken";
const USER_CLASS = "App\\Entity\\User";
export const MAX_SESSION_BYTES = 256 * 1024;
export const MAX_SESSION_ID_LENGTH = 128;
const AUTH_HELPER_TIMEOUT_MS = 2_000;
const MAX_SERIALIZATION_DEPTH = 64;
const MAX_SERIALIZATION_NODES = 20_000;
const MAX_ARRAY_ITEMS = 20_000;

/**
 * Symfony records `l: 0` whenever `session.cookie_lifetime` is 0, which is what
 * CloudPanel ships: the cookie lives until the browser closes, and the session
 * file lives until PHP's garbage collector decides it is idle. That collector's
 * `session.gc_maxlifetime`, which CloudPanel sets to 86400, is the real bound;
 * PHP's default of 1440 seconds would log an operator out of the addon pages
 * twenty-four minutes after their last visit to a panel page, which a long job
 * watched over SSE reaches easily.
 */
const PHP_DEFAULT_GC_MAXLIFETIME = 1440;
// Read again whenever the file changes: this is on the path of every
// authenticated request, but an operator who shortens the panel's session
// lifetime should not have to restart the gateway for it to count.
const gcMaxlifetimeByIni = new Map<string, { stamp: string; seconds: number }>();

function iniStamp(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

export function panelSessionLifetime(iniPath = PANEL_PHP_INI): number {
  const stamp = iniStamp(iniPath);
  if (stamp === null) return PHP_DEFAULT_GC_MAXLIFETIME;
  const cached = gcMaxlifetimeByIni.get(iniPath);
  if (cached && cached.stamp === stamp) return cached.seconds;
  let text: string;
  try {
    text = readFileSync(iniPath, "utf8");
  } catch {
    return PHP_DEFAULT_GC_MAXLIFETIME;
  }
  let seconds = PHP_DEFAULT_GC_MAXLIFETIME;
  for (const line of text.split("\n")) {
    const match = /^\s*session\.gc_maxlifetime\s*=\s*"?(\d{1,10})"?\s*$/.exec(line);
    if (match) seconds = Number.parseInt(match[1]!, 10);
  }
  if (seconds <= 0) seconds = PHP_DEFAULT_GC_MAXLIFETIME;
  gcMaxlifetimeByIni.set(iniPath, { stamp, seconds });
  return seconds;
}

interface AuthenticatedRequest {
  user: string;
  roles: string[];
}

function readCookie(req: Request, name: string): string | null {
  return new Bun.CookieMap(req.headers.get("cookie") ?? "").get(name) || null;
}

/**
 * Symfony's redirect, reproduced byte for byte.
 *
 * An anonymous caller should learn nothing from a path under /addons that any
 * other panel path would not tell it. CloudPanel answers one of those with this
 * response, headers included.
 */
export function redirectToLogin(): Response {
  // Streamed because the panel's redirect carries no Content-Length, and Bun
  // computes one for any body whose length it knows. Deleting the header does
  // not work: it is never in the map to delete, and Bun emits it regardless.
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(LOGIN_REDIRECT_BYTES);
      controller.close();
    },
  });
  return new Response(body, {
    status: 302,
    headers: {
      "Content-Type": "text/html; charset=UTF-8",
      "Cache-Control": "no-cache, private",
      Location: "/login",
    },
  });
}

type AuthHelperReply = { kind: "valid"; session: PanelSession } | { kind: "invalid" } | { kind: "unavailable" };

export function parseAuthHelperReply(stdout: string): AuthHelperReply {
  try {
    const value: unknown = JSON.parse(stdout.trim());
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { kind: "unavailable" };
    const reply = value as Record<string, unknown>;
    if (reply.valid === false && Object.keys(reply).length === 1) return { kind: "invalid" };
    if (reply.valid !== true || Object.keys(reply).length !== 4) return { kind: "unavailable" };
    if (typeof reply.user !== "string" || !USER_RE.test(reply.user)) return { kind: "unavailable" };
    if (!Array.isArray(reply.roles) || reply.roles.length > 128) return { kind: "unavailable" };
    const roles: string[] = [];
    const seen = new Set<string>();
    for (const role of reply.roles) {
      if (typeof role !== "string" || !ROLE_RE.test(role) || seen.has(role)) return { kind: "unavailable" };
      seen.add(role);
      roles.push(role);
    }
    if (typeof reply.expiresAt !== "number" || !Number.isSafeInteger(reply.expiresAt)) return { kind: "unavailable" };
    if (Math.floor(Date.now() / 1000) >= reply.expiresAt) return { kind: "invalid" };
    return { kind: "valid", session: { user: reply.user, roles, expiresAt: reply.expiresAt } };
  } catch {
    return { kind: "unavailable" };
  }
}

/**
 * Every transport failure is "unavailable", which the caller turns into 503 --
 * never into an authenticated request.
 */
async function callAuthHelper(sessionId: string, socketPath = AUTH_SOCKET_PATH): Promise<AuthHelperReply> {
  try {
    const raw = await callGatewayAuth(sessionId, socketPath, AUTH_HELPER_TIMEOUT_MS);
    return raw ? parseAuthHelperReply(raw) : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    return null;
  }
}

interface SessionFileOptions {
  ownerUid?: number | null;
  maxBytes?: number;
  warn?: (message: string) => void;
}

export async function readPanelSessionFile(
  path: string,
  options: SessionFileOptions = {},
): Promise<Uint8Array | null> {
  const maxBytes = options.maxBytes === undefined
    ? MAX_SESSION_BYTES
    : Math.min(MAX_SESSION_BYTES, Math.max(0, options.maxBytes));
  let parentStat: ReturnType<typeof lstatSync>;
  try {
    parentStat = lstatSync(dirname(path));
  } catch {
    return null;
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return null;
  if ((parentStat.mode & 0o022) !== 0) {
    (options.warn ?? ((message: string) => console.warn(message)))(
      `CloudPanel session directory is writable by group/other; file ownership remains the trust boundary: ${dirname(path)}`,
    );
  }
  const ownerUid = options.ownerUid === undefined ? panelUserUid() : options.ownerUid;
  if (ownerUid === null) return null;
  let fd: number | undefined;
  try {
    // O_NOFOLLOW and fstat on the opened descriptor keep the privileged read
    // bound to the object whose owner/type/size were checked. Read one extra
    // byte so growth after the stat is rejected without an unbounded read.
    fd = openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile() || fileStat.uid !== ownerUid
      || !Number.isSafeInteger(fileStat.size) || fileStat.size < 0 || fileStat.size > maxBytes) return null;
    // Size the initial buffer to the statted file plus one sentinel byte so
    // ordinary ~1.5 KiB sessions do not allocate 256 KiB per request, while
    // still reading up to maxBytes + 1 if the file grows after fstat.
    const limit = maxBytes + 1;
    let bytes = new Uint8Array(Math.min(limit, fileStat.size + 1));
    let total = 0;
    for (;;) {
      while (total < bytes.byteLength) {
        const count = readSync(fd, bytes, total, bytes.byteLength - total, total);
        if (count === 0) return total <= maxBytes ? bytes.subarray(0, total) : null;
        total += count;
      }
      if (total > maxBytes) return null;
      if (bytes.byteLength >= limit) return null;
      const grown = new Uint8Array(limit);
      grown.set(bytes);
      bytes = grown;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

type PhpKey =
  | { type: "integer"; value: number }
  | { type: "string"; value: Uint8Array };

type PhpNode =
  | { type: "null" }
  | { type: "boolean"; value: boolean }
  | { type: "integer"; value: number }
  | { type: "string"; value: Uint8Array }
  | { type: "array"; entries: Array<{ key: PhpKey; value: PhpNode }> }
  | { type: "object"; className: string; properties: Array<{ key: PhpKey; value: PhpNode }> };

class SerializationError extends Error {}

function keyIdentity(key: PhpKey): string {
  if (key.type === "integer") return `i:${key.value}`;
  const value = key.value;
  return `s:${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("latin1")}`;
}

class PhpScanner {
  private offset = 0;
  private nodes = 0;

  constructor(private readonly bytes: Uint8Array) {
    if (bytes.byteLength > MAX_SESSION_BYTES) throw new SerializationError("session is too large");
  }

  get position(): number {
    return this.offset;
  }

  get length(): number {
    return this.bytes.byteLength;
  }

  parseValue(depth = 0): PhpNode {
    if (depth > MAX_SERIALIZATION_DEPTH) throw new SerializationError("serialization is too deep");
    if (++this.nodes > MAX_SERIALIZATION_NODES) throw new SerializationError("serialization has too many nodes");
    const tag = this.readByte();
    switch (tag) {
      case 78: // N
        this.expectByte(59);
        return { type: "null" };
      case 98: // b
        this.expectByte(58);
        const boolean = this.readByte();
        if (boolean !== 48 && boolean !== 49) throw new SerializationError("invalid boolean");
        this.expectByte(59);
        return { type: "boolean", value: boolean === 49 };
      case 105: // i
        this.expectByte(58);
        const integer = this.readInteger();
        this.expectByte(59);
        return { type: "integer", value: integer };
      case 115: // s
        return { type: "string", value: this.readStringPayload() };
      case 97: // a
        return { type: "array", entries: this.readEntries(depth) };
      case 79: // O
        return this.readObject(depth);
      default:
        throw new SerializationError("unknown serialization tag");
    }
  }

  readSessionKey(): string {
    const start = this.offset;
    while (this.offset < this.bytes.byteLength && this.bytes[this.offset] !== 124) this.offset++;
    if (this.offset === start || this.offset >= this.bytes.byteLength) throw new SerializationError("invalid session key");
    const value = decodeUtf8(this.bytes.subarray(start, this.offset));
    if (value === null) throw new SerializationError("session key is not UTF-8");
    this.offset++;
    return value;
  }

  private readEntries(depth: number): Array<{ key: PhpKey; value: PhpNode }> {
    this.expectByte(58);
    const count = this.readInteger();
    if (count < 0 || count > MAX_ARRAY_ITEMS) throw new SerializationError("invalid array size");
    this.expectByte(58);
    this.expectByte(123);
    const entries: Array<{ key: PhpKey; value: PhpNode }> = new Array(count);
    const seen = new Set<string>();
    for (let index = 0; index < count; index++) {
      const key = this.parseKey(depth + 1);
      const identity = keyIdentity(key);
      if (seen.has(identity)) throw new SerializationError("duplicate array key");
      seen.add(identity);
      entries[index] = { key, value: this.parseValue(depth + 1) };
    }
    this.expectByte(125);
    return entries;
  }

  private readObject(depth: number): PhpNode {
    this.expectByte(58);
    const classLength = this.readInteger();
    if (classLength < 1 || classLength > this.bytes.byteLength) throw new SerializationError("invalid object class length");
    this.expectByte(58);
    this.expectByte(34);
    const classEnd = this.offset + classLength;
    if (classEnd > this.bytes.byteLength) throw new SerializationError("truncated object class");
    const className = decodeUtf8(this.bytes.subarray(this.offset, classEnd));
    this.offset = classEnd;
    this.expectByte(34);
    if (className === null || !className) throw new SerializationError("invalid object class");
    this.expectByte(58);
    const count = this.readInteger();
    if (count < 0 || count > MAX_ARRAY_ITEMS) throw new SerializationError("invalid object property count");
    this.expectByte(58);
    this.expectByte(123);
    const properties: Array<{ key: PhpKey; value: PhpNode }> = new Array(count);
    const seen = new Set<string>();
    for (let index = 0; index < count; index++) {
      const key = this.parseKey(depth + 1);
      const identity = keyIdentity(key);
      if (seen.has(identity)) throw new SerializationError("duplicate object property");
      seen.add(identity);
      properties[index] = { key, value: this.parseValue(depth + 1) };
    }
    this.expectByte(125);
    return { type: "object", className, properties };
  }

  private parseKey(depth: number): PhpKey {
    const value = this.parseValue(depth);
    if (value.type === "integer") return value;
    if (value.type === "string") return value;
    throw new SerializationError("array key is not scalar");
  }

  private readStringPayload(): Uint8Array {
    this.expectByte(58);
    const length = this.readInteger();
    if (length < 0 || length > this.bytes.byteLength) throw new SerializationError("invalid string length");
    this.expectByte(58);
    this.expectByte(34);
    const end = this.offset + length;
    if (end > this.bytes.byteLength) throw new SerializationError("truncated string");
    const value = this.bytes.subarray(this.offset, end);
    this.offset = end;
    this.expectByte(34);
    this.expectByte(59);
    return value;
  }

  private readInteger(): number {
    let negative = false;
    if (this.offset < this.bytes.byteLength && this.bytes[this.offset] === 45) {
      negative = true;
      this.offset++;
    }
    const digits = this.offset;
    let value = 0;
    while (this.offset < this.bytes.byteLength) {
      const ch = this.bytes[this.offset]!;
      if (ch < 48 || ch > 57) break;
      value = value * 10 + (ch - 48);
      if (value > Number.MAX_SAFE_INTEGER) throw new SerializationError("integer is out of range");
      this.offset++;
    }
    if (this.offset === digits) throw new SerializationError("invalid integer");
    return negative ? (value === 0 ? 0 : -value) : value;
  }

  private readByte(): number {
    if (this.offset >= this.bytes.byteLength) throw new SerializationError("truncated serialization");
    return this.bytes[this.offset++]!;
  }

  private expectByte(expected: number): void {
    if (this.readByte() !== expected) throw new SerializationError("malformed serialization");
  }
}

function keyText(key: PhpKey): string | null {
  return key.type === "string" ? decodeUtf8(key.value) : null;
}

function uniqueStringEntry(
  entries: Array<{ key: PhpKey; value: PhpNode }>,
  expected: string,
): PhpNode | null {
  const matches = entries.filter((entry) => keyText(entry.key) === expected);
  return matches.length === 1 ? matches[0]!.value : null;
}

function uniqueIntegerEntry(
  entries: Array<{ key: PhpKey; value: PhpNode }>,
  expected: number,
): PhpNode | null {
  const matches = entries.filter((entry) => entry.key.type === "integer" && entry.key.value === expected);
  return matches.length === 1 ? matches[0]!.value : null;
}

const NATIVE_USERNAME_KEY = `\u0000${USER_CLASS}\u0000userName`;
const NATIVE_MFA_KEY = `\u0000${USER_CLASS}\u0000mfa`;
const NATIVE_STATUS_KEY = `\u0000${USER_CLASS}\u0000status`;

function extractUserProperties(user: PhpNode): { usernameNode: PhpNode | null; mfaNode: PhpNode | null; statusNode: PhpNode | null } | null {
  if (user.type !== "object" || user.className !== USER_CLASS) return null;
  let userCount = 0;
  let mfaCount = 0;
  let statusCount = 0;
  let usernameNode: PhpNode | null = null;
  let mfaNode: PhpNode | null = null;
  let statusNode: PhpNode | null = null;
  for (let i = 0; i < user.properties.length; i++) {
    const entry = user.properties[i]!;
    const key = keyText(entry.key);
    if (!key) continue;
    // Any public or differently scoped property with this name is ambiguous,
    // even when the native private property is also present. Only the exact
    // private key CloudPanel serializes is trusted. The structured private-key
    // check is used only to detect collisions; it never authorizes a value.
    let bare = key;
    if (key.charCodeAt(0) === 0) {
      const separator = key.indexOf("\u0000", 1);
      if (separator <= 1) continue;
      bare = key.slice(separator + 1);
    }
    if (bare === "userName") {
      userCount++;
      if (key === NATIVE_USERNAME_KEY) usernameNode = entry.value;
    } else if (bare === "mfa") {
      mfaCount++;
      if (key === NATIVE_MFA_KEY) mfaNode = entry.value;
    } else if (bare === "status") {
      statusCount++;
      if (key === NATIVE_STATUS_KEY) statusNode = entry.value;
    }
  }
  return {
    usernameNode: userCount === 1 ? usernameNode : null,
    mfaNode: mfaCount === 1 ? mfaNode : null,
    statusNode: statusCount === 1 ? statusNode : null,
  };
}

function roleNamesFromTokenState(value: PhpNode): string[] | null {
  if (value.type !== "array" || value.entries.length > 128) return null;
  const roles: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.entries.length; index++) {
    const entry = value.entries[index]!;
    if (entry.key.type !== "integer" || entry.key.value !== index || entry.value.type !== "string") return null;
    const role = decodeUtf8(entry.value.value);
    if (role === null || !ROLE_RE.test(role) || seen.has(role)) return null;
    seen.add(role);
    roles.push(role);
  }
  return roles;
}

interface TokenIdentity {
  user: string;
  roles: string[];
  mfa: boolean;
}

function identityFromToken(token: PhpNode): TokenIdentity | null {
  if (token.type !== "object" || token.className !== TOKEN_CLASS) return null;
  if (token.properties.length !== 2) return null;
  const firewall = uniqueIntegerEntry(token.properties, 0);
  const tokenAttributes = uniqueIntegerEntry(token.properties, 1);
  if (firewall?.type !== "string" || decodeUtf8(firewall.value) !== "main") return null;
  if (tokenAttributes?.type !== "array") return null;
  if (tokenAttributes.entries.length !== 5) return null;
  const user = uniqueIntegerEntry(tokenAttributes.entries, 0);
  const authenticated = uniqueIntegerEntry(tokenAttributes.entries, 1);
  const provider = uniqueIntegerEntry(tokenAttributes.entries, 2);
  const tokenAttributesMap = uniqueIntegerEntry(tokenAttributes.entries, 3);
  const roleNames = uniqueIntegerEntry(tokenAttributes.entries, 4);
  if (authenticated?.type !== "boolean" || authenticated.value !== true) return null;
  if (provider?.type !== "null") return null;
  if (tokenAttributesMap?.type !== "array") return null;
  const roles = roleNamesFromTokenState(roleNames ?? { type: "null" });
  if (roles === null) return null;
  if (user?.type !== "object" || user.className !== USER_CLASS) return null;

  const props = extractUserProperties(user);
  if (!props) return null;
  const { usernameNode, mfaNode, statusNode } = props;
  if (usernameNode?.type !== "string" || mfaNode?.type !== "boolean" || statusNode?.type !== "boolean" || !statusNode.value) return null;
  const username = decodeUtf8(usernameNode.value);
  return username !== null && USER_RE.test(username)
    ? { user: username, roles, mfa: mfaNode.value }
    : null;
}

function parseSerializedValue(bytes: Uint8Array): PhpNode | null {
  try {
    const scanner = new PhpScanner(bytes);
    const value = scanner.parseValue();
    if (scanner.position !== scanner.length) throw new SerializationError("trailing serialization data");
    return value;
  } catch {
    return null;
  }
}

interface PanelSession {
  user: string;
  roles: string[];
  expiresAt: number;
}

export interface ParsedPanelSession extends PanelSession {
  /** It passed CloudPanel's two-factor step, rather than having none to pass. */
  twoFactor: boolean;
  /** Unix seconds when CloudPanel created it, which it stamps again at every sign-in; null when unrecorded. */
  createdAt: number | null;
}

function serviceUnavailableResponse(): Response {
  return Response.json(
    { ok: false, error: "authentication service unavailable" },
    { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "1" } },
  );
}

export function parsePanelSession(data: Uint8Array | string, options: { unmarkedMfa?: boolean } = {}): ParsedPanelSession | null {
  const bytes = typeof data === "string" ? UTF8_ENCODER.encode(data) : data;
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SESSION_BYTES) return null;
  try {
    const scanner = new PhpScanner(bytes);
    const top = new Map<string, PhpNode>();
    while (scanner.position < scanner.length) {
      const key = scanner.readSessionKey();
      if (top.has(key)) throw new SerializationError("duplicate session key");
      top.set(key, scanner.parseValue());
    }

    const meta = top.get("_sf2_meta");
    const attributes = top.get("_sf2_attributes");
    if (meta?.type !== "array" || attributes?.type !== "array") return null;
    const updated = uniqueStringEntry(meta.entries, "u");
    const lifetime = uniqueStringEntry(meta.entries, "l");
    const created = uniqueStringEntry(meta.entries, "c");
    if (updated?.type !== "integer" || lifetime?.type !== "integer") return null;
    const seconds = lifetime.value === 0 ? panelSessionLifetime() : lifetime.value;
    if (seconds < 0 || updated.value < 0 || updated.value > Number.MAX_SAFE_INTEGER - seconds) return null;
    const expiresAt = updated.value + seconds;
    if (Math.floor(Date.now() / 1000) >= expiresAt) return null;

    const security = uniqueStringEntry(attributes.entries, "_security_main");
    if (security?.type !== "string") return null;
    const token = parseSerializedValue(security.value);
    const identity = identityFromToken(token ?? { type: "null" });
    if (!identity) return null;

    // LoginListener writes `true` only after successful MFA, writes `false`
    // while an MFA challenge is pending, and removes the marker for users who
    // do not have MFA enabled. A present marker must be the exact boolean
    // true. An absent one for an MFA user is a session the listener never saw:
    // CloudPanel's own /autologin, which Security Keys uses after a verified
    // passkey and only root can mint a token for, or a login from before MFA
    // was turned on. CloudPanel serves both; this does only while Security
    // Keys is enabled (`unmarkedMfa`).
    const mfaEntries = attributes.entries.filter((entry) => keyText(entry.key) === "mfaAuthenticated");
    if (mfaEntries.length > 1) return null;
    if (mfaEntries.length === 1) {
      const marker = mfaEntries[0]!.value;
      if (marker.type !== "boolean" || marker.value !== true) return null;
    } else if (identity.mfa && !options.unmarkedMfa) {
      return null;
    }

    return { user: identity.user, roles: identity.roles, expiresAt, twoFactor: mfaEntries.length === 1, createdAt: created?.type === "integer" ? created.value : null };
  } catch {
    return null;
  }
}

export function adminGate(auth: AuthenticatedRequest | null): Response | null {
  if (auth?.roles.includes("ROLE_ADMIN")) return null;
  return jsonResponse({ ok: false, error: "administrator role required" }, { status: 403 });
}

export function panelSessionId(req: Request): string | null {
  const sessionId = readCookie(req, SESSION_COOKIE);
  if (!sessionId || sessionId.length > MAX_SESSION_ID_LENGTH || !SESSION_ID_RE.test(sessionId)) return null;
  return sessionId;
}

export async function authenticateRequest(req: Request): Promise<{
  auth: AuthenticatedRequest | null;
  response?: Response;
}> {
  const sessionId = panelSessionId(req);
  if (!sessionId) return { auth: null, response: redirectToLogin() };
  const result = await callAuthHelper(sessionId);
  if (result.kind === "valid") {
    return { auth: { user: result.session.user, roles: result.session.roles } };
  }
  return {
    auth: null,
    response: result.kind === "unavailable" ? serviceUnavailableResponse() : redirectToLogin(),
  };
}

/**
 * The gateway rechecks status and role against CloudPanel's database, so this
 * also sees a user who was deactivated or demoted rather than only an expired
 * session. When `addon` is named, also rechecks root-owned manager/access.json.
 */
export async function stillAuthorized(
  req: Request,
  options: { addon?: DelegatableAddon; accessFile?: string; rootUid?: number } = {},
): Promise<boolean | "unavailable"> {
  const gate = await authenticateRequest(req);
  if (gate.auth !== null) {
    if (adminGate(gate.auth) === null) return true;
    if (!options.addon) return false;
    const state = readAccessPolicy(options.accessFile, options.rootUid);
    return effectiveAddonAccess(state, primaryDelegatedRole(gate.auth.roles), gate.auth.user, options.addon).level !== "off";
  }
  if (gate.response?.status === 503) {
    return "unavailable";
  }
  return false;
}
