// These guards protect mutating addon routes after the request has passed SSO
// (lib/sso-auth): a same-origin check and a CSRF token stop cross-origin
// browser requests.

import { HOSTNAME_RE } from "./validate";
import { requestCookie } from "./cookies";
import { errorMessage } from "./errors";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { secretEquals } from "./secret-equals";
import { normalizeMappedIpv4 } from "./ip-address";
import { visibleAddonTabSlugs } from "./delegated-access";
import type { AddonHandler, AddonRequestContext } from "./addon-definition";
import type { UpdateNotice } from "./update-ui";

export interface RequestAuth {
  user: string;
  roles: string[];
  accessLevel?: "read" | "write";
}

export interface AuthContext {
  admin: boolean;
  canWrite: boolean;
  canRead: boolean;
  tabs: { addonSlugs?: string[] };
}

/**
 * Derives an addon handler's view and mutation capabilities from the
 * authenticated panel user supplied by `manager/server.ts`.
 *
 * - An administrator (`ROLE_ADMIN`) receives `admin: true`, `canWrite: true`,
 *   `canRead: true`, and an empty `tabs` override (every applicable site tab).
 * - A delegated site user (`ROLE_SITE_MANAGER` or `ROLE_USER`) receives
 *   `admin: false`, `canWrite` and `canRead` from their verified `accessLevel`,
 *   and `tabs.addonSlugs` narrowed to the site tabs their grants allow.
 * - `null` (absent or unauthenticated session) fails closed with all access
 *   flags false and no site tabs.
 *
 * The `auth` parameter is required so callers cannot omit it and silently
 * default to administrator privileges.
 *
 * @example
 * ```ts
 * const { admin, canWrite, tabs } = authContext(ctx.auth);
 * if (!canWrite) return jsonResponse({ ok: false, error: "Site Write access required" }, 403);
 * ```
 */
export function authContext(auth: RequestAuth | null): AuthContext {
  const admin = Boolean(auth?.roles.includes("ROLE_ADMIN"));
  const canWrite = admin || auth?.accessLevel === "write";
  const canRead = canWrite || auth?.accessLevel === "read";
  const slugs = visibleAddonTabSlugs(auth?.roles, auth?.user);
  return { admin, canWrite, canRead, tabs: slugs ? { addonSlugs: slugs } : {} };
}

/**
 * Serializes a gateway `ActionResult` as a JSON `Response` with security headers,
 * returning `okStatus` (default 200) when `result.ok` is true and `errStatus`
 * (default 400) otherwise.
 *
 * @example
 * ```ts
 * return actionReply(await smtpService.test(body));
 * ```
 */
export function actionReply(result: { ok: boolean }, okStatus = 200, errStatus = 400): Response {
  return jsonResponse(result, result.ok ? okStatus : errStatus);
}

export function decodedDomain(raw: string): string | null {
  const decoded = safeDecodePathSegment(raw);
  return decoded === null ? null : validateDomain(decoded);
}

export function decodedExactDomain(raw: string): string | null {
  const decoded = safeDecodePathSegment(raw);
  return decoded === null ? null : validateExactDomain(decoded);
}

export function siteErrorStatus(message: string, extra403?: RegExp, extra404?: RegExp): 403 | 404 | 500 {
  if (/not one of yours|access denied/i.test(message) || extra403?.test(message)) return 403;
  if (/not found/i.test(message) || extra404?.test(message)) return 404;
  return 500;
}

const CSRF_COOKIE = "clp_addons_csrf";
const CSRF_HEADER = "x-clp-addons-csrf";
const UTF8_DECODER = new TextDecoder();

export function newCsrfToken(): string {
  return randomBytes(32).toString("base64url");
}

export function withCsrfCookie(headers: Record<string, string>, token: string): Headers {
  const out = new Headers(headers);
  out.append("Set-Cookie", csrfCookieHeader(token));
  return out;
}

export function csrfCookieHeader(token: string): string {
  // Not HttpOnly on purpose: the page's own script has to read it to echo it
  // back in the header. That is what makes the double-submit check work, and
  // it is safe because a cross-origin page cannot read another origin's cookie.
  //
  // Path is the whole panel, not /addons: an addon page mounted into one of
  // CloudPanel's own site pages runs at that page's path, and a cookie scoped
  // to /addons is invisible to it, so every mutation from there would be
  // refused. Path scoping is not what protects this cookie -- the panel is one
  // origin, so any panel page could read it at any path -- SameSite and the
  // same-origin check are.
  return `${CSRF_COOKIE}=${token}; Path=/; SameSite=Strict; Secure`;
}

export interface ResponsePolicy {
  status?: number;
  headers?: Headers | Record<string, string> | [string, string][];
  csrf?: string;
}

export function policyHeaders(contentType: string | null, extra: Record<string, string> = {}): Headers {
  return buildHeaders(contentType, { headers: extra });
}

function buildHeaders(contentType: string | null, policy: ResponsePolicy): Headers {
  const headers = new Headers();
  if (contentType !== null) headers.set("Content-Type", contentType);
  headers.set("Cache-Control", "no-store");
  for (let i = 0; i < SECURITY_HEADER_ENTRIES.length; i++) {
    const entry = SECURITY_HEADER_ENTRIES[i]!;
    headers.set(entry[0], entry[1]);
  }
  if (policy.headers !== undefined) {
    // Through `new Headers(...)`, because spreading yields `{}` for a Headers
    // instance and index keys for an array of pairs. Set-Cookie is the one header
    // a caller may legitimately send more than once, and iterating a Headers
    // instance joins its cookies into a single value that `set` would then store
    // as one.
    const extra = new Headers(policy.headers);
    for (const [name, value] of extra) {
      if (name.toLowerCase() !== "set-cookie") headers.set(name, value);
    }
    for (const cookie of extra.getSetCookie()) headers.append("Set-Cookie", cookie);
  }
  if (policy.csrf !== undefined) {
    headers.append("Set-Cookie", csrfCookieHeader(policy.csrf));
  }
  return headers;
}

export function policyResponse(body: string | Uint8Array | null, contentType: string, policy: ResponsePolicy | number = {}): Response {
  const options = typeof policy === "number" ? { status: policy } : policy;
  return new Response(body, { status: options.status ?? 200, headers: buildHeaders(contentType, options) });
}

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const staticAssetBytes = new Map<string, Uint8Array<ArrayBuffer>>();

export function acceptsGzip(req: Request): boolean {
  const header = req.headers.get("accept-encoding");
  if (!header) return false;
  for (const entry of header.split(",")) {
    const parts = entry.split(";");
    const coding = parts[0]?.trim().toLowerCase();
    if (coding !== "gzip" && coding !== "x-gzip") continue;
    let q = 1;
    for (let i = 1; i < parts.length; i++) {
      const param = parts[i]!.trim();
      const eq = param.indexOf("=");
      if (eq === -1) continue;
      if (param.slice(0, eq).trim().toLowerCase() !== "q") continue;
      const raw = param.slice(eq + 1).trim();
      const parsed = Number(raw);
      if (raw !== "" && Number.isFinite(parsed)) q = parsed;
      break;
    }
    if (q > 0) return true;
  }
  return false;
}

async function readStaticAssetBytes(assetPath: string): Promise<Uint8Array<ArrayBuffer>> {
  const cached = staticAssetBytes.get(assetPath);
  if (cached !== undefined) return cached;
  const bytes = await Bun.file(assetPath).bytes();
  staticAssetBytes.set(assetPath, bytes);
  return bytes;
}

function varyOnEncoding(headers: Headers): void {
  const vary = headers.get("Vary");
  if (!vary) headers.set("Vary", "Accept-Encoding");
  else if (!vary.split(",").some((token) => token.trim().toLowerCase() === "accept-encoding")) headers.set("Vary", `${vary}, Accept-Encoding`);
}

/**
 * Serves a `with { type: "file" }` asset, caching only its raw embedded bytes.
 * Release builds pre-gzip large vendor scripts into `$bunfs`, so gzip-capable
 * clients get the compressed bytes directly while others trigger on-the-fly
 * decompression; dev and test runs serve uncompressed files as-is.
 */
export async function staticAssetResponse(
  req: Request,
  assetPath: string,
  contentType: string,
  policy: ResponsePolicy = {},
): Promise<Response> {
  const bytes = await readStaticAssetBytes(assetPath);
  const gzipped = bytes.byteLength >= 2 && bytes[0] === GZIP_MAGIC_0 && bytes[1] === GZIP_MAGIC_1;
  const headers = new Headers(policy.headers);
  varyOnEncoding(headers);
  if (gzipped && acceptsGzip(req)) {
    headers.set("Content-Encoding", "gzip");
    return policyResponse(bytes, contentType, { ...policy, headers });
  }
  headers.delete("Content-Encoding");
  return policyResponse(gzipped ? Bun.gunzipSync(bytes) : bytes, contentType, { ...policy, headers });
}

const COMPRESSIBLE_RE = /^(?:text\/(?:html|css|plain|javascript)|application\/(?:json|javascript))\b/;
const MIN_COMPRESSED_BYTES = 1024;

/**
 * For an answer that shows a lasting secret beside text a stranger can choose:
 * compressed, its size would tell someone watching the connection how alike the
 * two are (BREACH). CloudPanel's Nginx gzips any answer without a
 * `Content-Encoding` and ignores `no-transform`, which is for Cloudflare.
 */
export const UNCOMPRESSED = { "Cache-Control": "no-store, no-transform", "Content-Encoding": "identity" };

/** Gzips a finished 200 page or JSON answer for a browser that takes it. The login redirect must stay byte for byte the panel's. */
export async function compressedResponse(req: Request, response: Response): Promise<Response> {
  const { headers } = response;
  if (response.status !== 200 || req.method === "HEAD" || headers.has("Content-Encoding")
    || headers.get("Cache-Control")?.includes("no-transform") || !COMPRESSIBLE_RE.test(headers.get("Content-Type") ?? "")) return response;
  varyOnEncoding(headers);
  if (!acceptsGzip(req)) return response;
  const body = new Uint8Array(await response.arrayBuffer());
  if (body.byteLength < MIN_COMPRESSED_BYTES) return new Response(body, { headers });
  headers.set("Content-Encoding", "gzip");
  return new Response(Bun.gzipSync(body, { level: 6 }), { headers });
}

export function htmlResponse(body: string, policy: ResponsePolicy | number = {}): Response {
  return policyResponse(body, "text/html; charset=utf-8", policy);
}

export function jsonResponse(body: unknown, policy: ResponsePolicy | number = {}): Response {
  return policyResponse(JSON.stringify(body), "application/json", policy);
}

export function redirectResponse(location: string, policy: ResponsePolicy = {}): Response {
  const headers = buildHeaders(null, policy);
  headers.set("Location", location);
  return new Response(null, { status: policy.status ?? 302, headers });
}

export class BodyError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "BodyError";
  }
}

export const MAX_BODY_BYTES = 64 * 1024;

export async function readBoundedText(req: Request | Response, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return UTF8_DECODER.decode(await readBoundedBytes(req, maxBytes));
}

/**
 * `Content-Length` is absent on a chunked request and is in any case the
 * sender's claim about itself, and `req.text()` would buffer the whole body
 * before anyone could measure it, so the stream is counted as it arrives.
 */
export async function readBoundedBytes(req: Request | Response, maxBytes = MAX_BODY_BYTES): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    // RFC 9110 gives Content-Length as 1*DIGIT. Number() would take "0x40",
    // "1e3" and " 12 " as well, so the digits are checked before it is asked.
    if (!/^[0-9]+$/.test(declared)) throw new BodyError("malformed Content-Length", 400);
    if (Number(declared) > maxBytes) throw new BodyError("request body is too large", 413);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  const body = req.body;
  if (body) {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) throw new BodyError("request body is too large", 413);
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  return Buffer.concat(chunks, total);
}

export async function readJsonObject(req: Request, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const text = await readBoundedText(req, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BodyError("body must be valid JSON", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BodyError("body must be a JSON object", 400);
  }
  return parsed as Record<string, unknown>;
}

export function bodyErrorResponse(error: unknown): Response {
  if (error instanceof BodyError) return jsonResponse({ ok: false, error: error.message }, { status: error.status });
  throw error;
}

export async function readBody(req: Request, maxBytes?: number): Promise<Record<string, unknown> | Response> {
  try {
    return await readJsonObject(req, maxBytes);
  } catch (error) {
    return bodyErrorResponse(error);
  }
}

export async function readMutation(req: Request, maxBytes?: number): Promise<Record<string, unknown> | Response> {
  return guardMutation(req) ?? await readBody(req, maxBytes);
}

/**
 * `decodeURIComponent` throws a URIError on a stray `%`, which is a malformed
 * request rather than a server fault.
 */
export function safeDecodePathSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

/**
 * Enforces same-origin (`Origin` vs `Host`) and double-submit CSRF validation
 * (`clp_addons_csrf` cookie vs `x-clp-addons-csrf` header) on a mutating request.
 * Returns `null` when allowed, or a 403 JSON `Response` to return immediately.
 * `createAddonApp()` runs this automatically for every `post` route.
 *
 * @example
 * ```ts
 * const denied = guardMutation(req);
 * if (denied) return denied;
 * ```
 */
export function guardMutation(req: Request): Response | null {
  const denied = guardOrigin(req);
  if (denied) return denied;

  const sent = req.headers.get(CSRF_HEADER);
  const cookie = requestCookie(req, CSRF_COOKIE);
  if (!sent || !cookie || !secretEquals(sent, cookie)) {
    // The cookie is set Secure, so a browser on plain http never stores it.
    return jsonResponse({
      ok: false,
      error: cookie
        ? "CSRF token mismatched; reload the page and try again"
        : "CSRF cookie missing. It is set Secure, so use the CloudPanel HTTPS URL.",
    }, { status: 403 });
  }

  return null;
}

export function guardOrigin(req: Request): Response | null {
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");

  // A same-origin fetch from our own page always sends Origin. Its absence on a
  // state-changing request means something other than that page is calling.
  if (!origin) {
    return jsonResponse({ ok: false, error: "missing Origin header" }, { status: 403 });
  }
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return jsonResponse({ ok: false, error: "malformed Origin header" }, { status: 403 });
  }

  if (originUrl.protocol !== "https:" && originUrl.hostname !== "localhost" && originUrl.hostname !== "127.0.0.1") {
    return jsonResponse({ ok: false, error: "HTTPS Origin required" }, { status: 403 });
  }

  if (!host) {
    return jsonResponse({ ok: false, error: "cross-origin request refused" }, { status: 403 });
  }

  let hostUrl: URL;
  try {
    hostUrl = new URL(`https://${host}`);
  } catch {
    return jsonResponse({ ok: false, error: "cross-origin request refused" }, { status: 403 });
  }

  // Cookies share domain scope across ports (RFC 6265). A tenant website hosted
  // on the same server (port 80/443) must not be allowed to forge mutations
  // against CloudPanel on port 8443. A reverse proxy may strip :8443 from Host.
  const exactMatch = originUrl.host === hostUrl.host;
  const strippedPortProxy = hostUrl.port === "" && originUrl.port === "8443" && originUrl.hostname === hostUrl.hostname;
  if (!exactMatch && !strippedPortProxy) {
    return jsonResponse({ ok: false, error: "cross-origin request refused" }, { status: 403 });
  }

  return null;
}

/**
 * The browser's address as the panel saw it, preferring the visitor address
 * Cloudflare sends. The panel's own Nginx takes forwarded addresses from any
 * peer, so this is what the browser claims rather than something proven: it
 * only decides what an operator is shown or offered. Any maintenance or basic-
 * auth bypass requires an administrator, who could add it by hand.
 */
export function clientIp(req: Request): string {
  const candidate = (req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0] ?? "").trim();
  return isIP(candidate) ? normalizeMappedIpv4(candidate) : "";
}

export function validateDomain(value: unknown): string | null {
  return typeof value === "string" ? validateExactDomain(value.trim().toLowerCase().replace(/\.$/, "")) : null;
}

export function validateExactDomain(value: unknown): string | null {
  return typeof value === "string" && value.length <= 253 && HOSTNAME_RE.test(value) ? value : null;
}

/** Escape for interpolation into HTML text or a double-quoted attribute. */
export function esc(value: unknown): string {
  return Bun.escapeHTML(String(value));
}

/**
 * Escape for interpolation into a single-quoted JavaScript string literal.
 * These literals are emitted inside `onclick` and friends, so the string sits
 * within a double-quoted HTML attribute, and JSON.stringify renders a quote as
 * the two characters `\"` -- a backslash, which HTML does not read, followed by
 * a quote, which closes the attribute. Escaping it as \u0022 keeps it a quote
 * to JavaScript and nothing at all to the HTML parser.
 */
export function escJs(value: unknown): string {
  return JSON.stringify(String(value))
    .slice(1, -1)
    .replaceAll('\\"', "\\u0022")
    .replaceAll("'", "\\'")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

const CSP_DIRECTIVES = {
  "default-src": "'none'",
  "img-src": "'self' data:",
  "style-src": "'unsafe-inline'",
  "script-src": "'unsafe-inline'",
  "connect-src": "'self'",
  "form-action": "'none'",
  "frame-ancestors": "'none'",
  "base-uri": "'none'",
};

type CspDirective = keyof typeof CSP_DIRECTIVES | "frame-src";

export function contentSecurityPolicy(changes: Partial<Record<CspDirective, string>> = {}): string {
  return Object.entries({ ...CSP_DIRECTIVES, ...changes }).map(([name, sources]) => `${name} ${sources}`).join("; ");
}

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": contentSecurityPolicy(),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

const SECURITY_HEADER_ENTRIES = Object.entries(SECURITY_HEADERS);

export function errorBlock(error: unknown): string {
  return `<div class="alert" role="alert">${esc(errorMessage(error))}</div>`;
}

/**
 * Renders an addon's landing page with security headers, a fresh CSRF cookie,
 * and a 500 error-page fallback when `render` throws.
 * `options.admin` is required so non-admin routes never accidentally render
 * administrator navigation chrome.
 *
 * @example
 * ```ts
 * return addonPageResponse("SMTP Relay", layout, updateNotice, async () => {
 *   return dashboardView(unwrapAction(await smtpService.state(), "SMTP state is unavailable"));
 * }, { admin: true });
 * ```
 */
export async function addonPageResponse(
  title: string,
  layout: (title: string, content: string, options: { notice?: UpdateNotice | null; admin: boolean }) => string,
  updateNotice: UpdateNotice | null | undefined,
  render: () => Promise<string>,
  options: { admin: boolean; headers?: Record<string, string> },
): Promise<Response> {
  const csrf = newCsrfToken();
  const layoutOptions = { notice: updateNotice, admin: options.admin };
  try {
    return htmlResponse(layout(title, await render(), layoutOptions), { csrf, headers: options.headers });
  } catch (error) {
    return htmlResponse(layout(title, errorBlock(error), layoutOptions), { status: 500, csrf, headers: options.headers });
  }
}

export type AddonRouteHandler = (ctx: AddonRequestContext) => Promise<Response> | Response;

export type PostRouteHandler = (
  ctx: AddonRequestContext,
  body: Record<string, unknown>,
) => Promise<Response> | Response;

export type PostRoute =
  | PostRouteHandler
  | {
      body?: true;
      /** Maximum JSON request body size in bytes (defaults to `MAX_BODY_BYTES`). */
      maxBodyBytes?: number;
      handle: PostRouteHandler;
    }
  | {
      /** Skips JSON body parsing for POST routes that accept an empty body. Still enforces CSRF and Origin. */
      body: false;
      handle: AddonRouteHandler;
    };

export interface AddonPageConfig {
  title: string;
  layout: (
    title: string,
    content: string,
    options: { notice?: UpdateNotice | null; admin: boolean },
  ) => string;
  /** Explicitly controls whether administrator chrome is rendered. Never defaults to `true`. */
  admin: boolean | ((ctx: AddonRequestContext) => boolean);
  headers?: Record<string, string> | ((ctx: AddonRequestContext) => Record<string, string>);
  render: (ctx: AddonRequestContext) => Promise<string> | string;
}

export interface AddonAppConfig {
  /** Landing page served at `GET /` via `addonPageResponse()`. */
  page?: AddonPageConfig;
  /** Static `GET` JSON or HTML routes keyed by path relative to `/addons/<name>`. */
  get?: Record<string, AddonRouteHandler>;
  /** Static `POST` routes. Each runs `guardMutation(req)` and bounded `readBody()` before invoking the handler. */
  post?: Record<string, PostRoute>;
  /**
   * Escape hatch for dynamic paths, SSE streams, binary uploads, or other HTTP
   * methods. Return `null` for 404. `createAddonApp()` automatically runs
   * `guardMutation(req)` on every non-`GET`/`HEAD` request before calling
   * `fallback`.
   */
  fallback?: (ctx: AddonRequestContext) => Promise<Response | null> | Response | null;
}

/**
 * Builds an unprivileged `AddonHandler` from declarative page, GET, POST, and
 * fallback routes.
 *
 * Every `post` route and every non-`GET`/`HEAD` request routed to `fallback`
 * runs `guardMutation(req)` (Origin and CSRF check) automatically before
 * calling the handler. `post` routes also run bounded `readBody(req)` unless
 * `{ body: false }` is set. `page.admin` is required so non-admin routes never
 * render administrator chrome by mistake.
 *
 * @example
 * ```ts
 * export const handle = createAddonApp({
 *   page: {
 *     title: "SMTP Relay",
 *     layout,
 *     admin: true,
 *     render: async () => dashboardView(unwrapAction(await smtpService.state(), "SMTP state is unavailable")),
 *   },
 *   post: {
 *     "/api/test": {
 *       maxBodyBytes: 256 * 1024,
 *       handle: async (_ctx, body) => actionReply(await smtpService.test(body)),
 *     },
 *   },
 * });
 * ```
 */
export function createAddonApp(config: AddonAppConfig): AddonHandler {
  return async (req, path, updateNotice = null, server = null, auth = null) => {
    const ctx: AddonRequestContext = {
      req,
      path,
      method: req.method,
      url: new URL(req.url),
      auth: auth ?? null,
      updateNotice: updateNotice ?? null,
      server: server ?? null,
    };

    if (ctx.method === "GET" && path === "/" && config.page) {
      const { title, layout, admin, headers, render } = config.page;
      let isAdmin = false;
      let pageHeaders: Record<string, string> | undefined;
      try {
        isAdmin = typeof admin === "function" ? admin(ctx) : admin;
        pageHeaders = typeof headers === "function" ? headers(ctx) : headers;
      } catch (error) {
        return htmlResponse(
          layout(title, errorBlock(error), { notice: ctx.updateNotice, admin: false }),
          { status: 500, csrf: newCsrfToken() },
        );
      }
      return addonPageResponse(
        title,
        layout,
        ctx.updateNotice,
        async () => render(ctx),
        { admin: isAdmin, headers: pageHeaders },
      );
    }

    if (ctx.method === "GET" && config.get && Object.hasOwn(config.get, path)) {
      return config.get[path]!(ctx);
    }

    if (ctx.method === "POST" && config.post && Object.hasOwn(config.post, path)) {
      const denied = guardMutation(req);
      if (denied) return denied;
      const route = config.post[path]!;
      if (typeof route === "function") {
        const body = await readBody(req);
        if (body instanceof Response) return body;
        return route(ctx, body);
      }
      if (route.body === false) {
        return route.handle(ctx);
      }
      const body = await readBody(req, route.maxBodyBytes);
      if (body instanceof Response) return body;
      return route.handle(ctx, body);
    }

    if (config.fallback) {
      if (ctx.method !== "GET" && ctx.method !== "HEAD") {
        const denied = guardMutation(req);
        if (denied) return denied;
      }
      const response = await config.fallback(ctx);
      if (response) return response;
    }

    return jsonResponse({ ok: false, error: "not found" }, { status: 404 });
  };
}
