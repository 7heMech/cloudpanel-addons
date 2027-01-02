/**
 * An ACME v2 client (RFC 8555) for Let's Encrypt: account, order, DNS-01,
 * finalize and renewal information (RFC 9773). It knows nothing of DNS or
 * files; `acme-issue.ts` puts an order together. What it throws never holds a
 * key, a token or a signed body.
 */
import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign } from "node:crypto";
import { BodyError, readBoundedText } from "../../lib/app-http";
import type { ApiFetch } from "../../lib/provider-http";
import { CLI_VERSION } from "../../lib/version";
import type { RenewalWindow } from "./acme-certificate";

export const LETS_ENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";
/** Issues certificates no browser trusts, with far higher limits. Its accounts are its own. */
export const LETS_ENCRYPT_STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";

const REQUEST_MS = 30_000;
const MAX_REPLY_BYTES = 256 * 1024;
const TRIES = 4;
/** A longer `Retry-After` is for the caller, who can do something else meanwhile. */
const LONGEST_PAUSE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export class AcmeError extends Error {
  /** The last part of the problem's type, such as `rateLimited`, `caa` or `dns`. */
  readonly type: string;
  readonly status: number;
  /** When Let's Encrypt said to try again, at most a day away; 0 when it did not. */
  readonly retryAt: number;
  /** Whether it may work in a moment: no answer, or an error on their side. */
  readonly passing: boolean;

  constructor(message: string, { type = "", status = 0, retryAt = 0, passing = false } = {}) {
    super(`Let's Encrypt: ${message}`);
    this.name = "AcmeError";
    this.type = type;
    this.status = status;
    this.retryAt = retryAt;
    this.passing = passing;
  }
}

type Json = Record<string, unknown>;

/** `limit` aborts after a time that changing the server's clock does not change. */
export interface Clock { now: () => number; sleep: (ms: number) => Promise<void>; limit: (ms: number) => AbortSignal }

export const CLOCK: Clock = { now: Date.now, sleep: Bun.sleep, limit: (ms) => AbortSignal.timeout(ms) };

/** What `work` comes to, or the reason of `signal` once it aborts, also when `work` does not listen to it. */
export async function unlessStopped<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop);
  try {
    return await Promise.race([work(), stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export interface Order { url: string; authorizations: string[] }

/** What proves one name: `value` in a TXT record at `_acme-challenge` below `domain`, then the challenge at `url` answered. */
export interface Challenge { domain: string; value: string; url: string; authorization: string }

interface Reply { headers: Headers; status: number; text: string }

const base64url = (data: string | Uint8Array): string => Buffer.from(data as Uint8Array).toString("base64url");
const digest = (text: string): string => createHash("sha256").update(text).digest("base64url");
const list = (value: unknown): (Json | null)[] => Array.isArray(value) ? value : [];
const notUnderstood = () => new AcmeError("it sent an answer that is not understood");

function object(text: string): Json {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object") return value as Json;
  } catch { /* said below */ }
  throw notUnderstood();
}

/** How long `Retry-After` asks to wait, at most a day; 0 without one. A date is taken by the server's own clock. */
function retryAfter(headers: Headers, now: number): number {
  const value = headers.get("retry-after") ?? "";
  const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - (Date.parse(headers.get("date") ?? "") || now);
  return Math.min(Math.max(wait || 0, 0), DAY);
}

export interface ClientOptions {
  directoryUrl: string;
  /** The account's private key in PEM. Its account is made on first use. */
  accountKey: string;
  /** Ends every request and every wait. */
  signal: AbortSignal;
  fetch?: ApiFetch;
  clock?: Clock;
}

export class AcmeClient {
  readonly #key: KeyObject;
  readonly #thumbprint: string;
  readonly #jwk: Json;
  /** What was sent and must not come back in an error. The private key itself is never sent. */
  readonly #secrets = new Set<string>();
  #nonce = "";
  #directory?: Json;
  #account?: string;
  private readonly directoryUrl: string;
  private readonly signal: AbortSignal;
  private readonly fetcher: ApiFetch;
  private readonly clock: Clock;

  constructor({ directoryUrl, accountKey, signal, fetch: fetcher = fetch, clock = CLOCK }: ClientOptions) {
    this.directoryUrl = directoryUrl;
    this.signal = signal;
    this.fetcher = fetcher;
    this.clock = clock;
    this.#key = createPrivateKey(accountKey);
    const { crv, kty, x, y } = createPublicKey(this.#key).export({ format: "jwk" });
    this.#jwk = { crv, kty, x, y };
    this.#thumbprint = digest(JSON.stringify(this.#jwk));
    this.#secrets.add(this.#thumbprint);
  }

  /** One request; an answer that is not a success is thrown. */
  private async send(url: unknown, method: "GET" | "HEAD" | "POST", body?: string): Promise<Reply> {
    if (!String(url).startsWith("https://")) throw notUnderstood();
    let reply: Reply;
    try {
      const response = await this.fetcher(String(url), {
        method, redirect: "manual", signal: AbortSignal.any([this.signal, this.clock.limit(REQUEST_MS)]),
        // RFC 8555 asks for the client's name and version.
        headers: { "User-Agent": `clp-addons/${CLI_VERSION}`, ...(body && { "Content-Type": "application/jose+json" }) },
        ...(body && { body }),
      });
      reply = { headers: response.headers, status: response.status, text: await readBoundedText(response, MAX_REPLY_BYTES) };
    } catch (error) {
      this.signal.throwIfAborted();
      if (error instanceof BodyError) throw notUnderstood();
      throw new AcmeError("it did not answer", { passing: true });
    }
    this.#nonce = reply.headers.get("replay-nonce") ?? "";
    if (reply.status >= 300) throw this.refusal(reply);
    return reply;
  }

  /** A load balancer's refusal may have no problem document. */
  private refusal({ headers, status, text }: Reply): AcmeError {
    let body: Json = {};
    try { body = object(text); } catch { /* the status has to do */ }
    const now = this.clock.now();
    const wait = retryAfter(headers, now);
    return this.problem(body, { status, retryAt: wait && now + wait, passing: status >= 500 });
  }

  /** Their text for a person, which can have a link to what helps. */
  private problem(body: Json, more: { status?: number; retryAt?: number; passing?: boolean } = {}): AcmeError {
    const type = String(body.type ?? "").split(":").pop()!.replace(/\W/g, "").slice(0, 40);
    let text = [body, ...list(body.subproblems)].map((entry) => entry?.detail).filter((detail) => typeof detail === "string").join(" ");
    for (const secret of this.#secrets) text = text.replaceAll(secret, "[removed]");
    text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 2_000);
    return new AcmeError(text || type || `it answered with HTTP ${more.status}`, { ...more, type });
  }

  private sleep(ms: number): Promise<void> {
    return unlessStopped(this.signal, () => this.clock.sleep(ms));
  }

  /** The only place that repeats a request: with a fresh nonce, after a short pause asked for, or, if `passing`, when it may work in a moment. */
  private async retried(request: () => Promise<Reply>, passing = true): Promise<Reply> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await request();
      } catch (error) {
        if (attempt === TRIES || !(error instanceof AcmeError)) throw error;
        const pause = this.pauseAfter(error, attempt, passing);
        if (pause > LONGEST_PAUSE) throw error;
        await this.sleep(pause);
      }
    }
  }

  private pauseAfter(error: AcmeError, attempt: number, passing: boolean): number {
    if (error.type === "badNonce") return 0;
    if (error.passing && !passing) return Infinity;
    if (error.retryAt) return error.retryAt - this.clock.now();
    return error.passing ? attempt * 2_000 : Infinity;
  }

  private async directory(): Promise<Json> {
    return this.#directory ??= object((await this.retried(() => this.send(this.directoryUrl, "GET"))).text);
  }

  /** A nonce counts once. Most answers bring the next. */
  private async nonce(from: unknown): Promise<string> {
    if (!this.#nonce) await this.send(from, "HEAD");
    const nonce = this.#nonce;
    if (!nonce) throw new AcmeError("it gave no nonce", { passing: true });
    this.#nonce = "";
    return nonce;
  }

  private async post(url: unknown, payload: Json | null, { signer, passing }: { signer?: Json; passing?: boolean } = {}): Promise<Reply> {
    const { newNonce } = await this.directory();
    const by = signer ?? { kid: await this.account() };
    if (URL.parse(String(url))?.origin !== new URL(this.directoryUrl).origin) throw notUnderstood();
    return this.retried(async () => this.send(url, "POST", this.signed(url, payload, { ...by, nonce: await this.nonce(newNonce) })), passing);
  }

  private signed(url: unknown, payload: Json | null, header: Json): string {
    const head = base64url(JSON.stringify({ alg: "ES256", ...header, url }));
    // No payload at all is how ACME reads with a POST.
    const body = payload ? base64url(JSON.stringify(payload)) : "";
    const signature = base64url(sign("sha256", Buffer.from(`${head}.${body}`), { key: this.#key, dsaEncoding: "ieee-p1363" }));
    for (const part of [head, body, signature]) if (part.length > 20) this.#secrets.add(part);
    return JSON.stringify({ protected: head, payload: body, signature });
  }

  /** Nothing but the key is given for an account, no mail address either. */
  private async account(): Promise<string> {
    if (!this.#account) {
      const { headers } = await this.post((await this.directory()).newAccount, { termsOfServiceAgreed: true }, { signer: { jwk: this.#jwk } });
      this.#account = headers.get("location") ?? undefined;
    }
    if (!this.#account) throw notUnderstood();
    return this.#account;
  }

  /** `replaces` is the certificate this one renews. Within its renewal window that is exempt from rate limits. */
  async order(names: string[], replaces?: string): Promise<Order> {
    const { meta, newOrder, renewalInfo } = await this.directory();
    const { profiles } = (meta ?? {}) as { profiles?: Json };
    const wanted = {
      identifiers: names.map((value) => ({ type: "dns", value })),
      // The only profile whose certificates have a common name.
      ...(profiles?.classic !== undefined && { profile: "classic" }),
    };
    const ask = (extra: Json = {}) => this.post(newOrder, { ...wanted, ...extra });
    const reply = replaces && renewalInfo ? await ask({ replaces }).catch((error) => {
      // It can be replaced already, or be of another account. That is no reason to go without a certificate.
      if (error instanceof AcmeError && error.status >= 400 && error.status < 500 && error.status !== 429) return ask();
      throw error;
    }) : await ask();
    const { authorizations } = object(reply.text);
    const url = reply.headers.get("location");
    if (!url || !Array.isArray(authorizations) || authorizations.length > names.length) throw notUnderstood();
    return { url, authorizations };
  }

  /** What has to be in DNS for an order. A name proven a short while ago needs nothing. */
  async challenges(order: Order, names: string[]): Promise<Challenge[]> {
    const found: Challenge[] = [];
    for (const authorization of order.authorizations) {
      const body = object((await this.post(authorization, null)).text);
      if (body.status === "valid") continue;
      const domain = String((body.identifier as Json | undefined)?.value);
      if (!names.includes(body.wildcard ? `*.${domain}` : domain)) throw new AcmeError("it asks for a name that was not ordered");
      if (body.status !== "pending") throw this.failure(body, `the authorization for ${domain}`);
      const { token, url } = list(body.challenges).find((entry) => entry?.type === "dns-01") ?? {};
      if (typeof token !== "string") throw new AcmeError(`it offers no check by DNS for ${domain}`);
      this.#secrets.add(token);
      found.push({ domain, value: digest(`${token}.${this.#thumbprint}`), url: String(url), authorization });
    }
    return found;
  }

  /** Has Let's Encrypt look at the record, and returns once it accepted it. */
  async prove({ authorization, domain, url }: Challenge): Promise<void> {
    await this.advance(authorization, `the check of ${domain}`, "pending", () => this.post(url, {}, { passing: false }));
  }

  /** The certificate of a proven order and its chain in PEM, also of an order an earlier run finalized. */
  async certificate(orderUrl: string, request: Uint8Array): Promise<string> {
    const { certificate } = await this.advance(orderUrl, "the order", "ready", ({ finalize }) => this.post(finalize, { csr: base64url(request) }, { passing: false }));
    return (await this.post(certificate, null)).text;
  }

  /**
   * Sends a request that changes the order or authorization at `url` once that
   * is `from`, and reads it until it is valid. What a request without an answer
   * did, only reading tells; while nothing changed, it is sent again.
   */
  private async advance(url: string, what: string, from: string, request: (state: Json) => Promise<Reply>): Promise<Json> {
    let received = false;
    for (let pause = 1_000; ; pause = Math.min(pause * 2, 15_000)) {
      const { headers, text } = await this.post(url, null);
      const state = object(text);
      if (state.status === "valid") return state;
      if (!["pending", "ready", "processing"].includes(String(state.status))) throw this.failure(state, what);
      if (state.status === from && !received) received = await this.received(request(state));
      const wait = retryAfter(headers, this.clock.now());
      if (wait > LONGEST_PAUSE) throw new AcmeError(`${what} takes longer`, { passing: true, retryAt: this.clock.now() + wait });
      await this.sleep(Math.max(pause, wait));
    }
  }

  private async received(request: Promise<Reply>): Promise<boolean> {
    try {
      await request;
      return true;
    } catch (error) {
      if (!(error instanceof AcmeError)) throw error;
      // An earlier one without an answer did arrive.
      if (error.type === "orderNotReady") return true;
      if (!error.passing || error.retryAt - this.clock.now() > LONGEST_PAUSE) throw error;
      return false;
    }
  }

  private failure({ error, challenges, status }: Json, what: string): AcmeError {
    const failed = error ?? list(challenges).find((entry) => entry?.error)?.error;
    return failed ? this.problem(failed as Json) : new AcmeError(`${what} is ${status}`);
  }

  /** When Let's Encrypt would like a certificate renewed that has not ended, null if it does not say, and when to ask again. */
  async renewal(id: string): Promise<{ window: RenewalWindow | null; askAgainAt: number }> {
    const { renewalInfo } = await this.directory();
    const reply = renewalInfo ? await this.retried(() => this.send(`${renewalInfo}/${id}`, "GET")).catch((error) => {
      if (error instanceof AcmeError && error.status === 404) return null;
      throw error;
    }) : null;
    const now = this.clock.now();
    const wait = reply && retryAfter(reply.headers, now);
    return { window: reply && renewalWindow(object(reply.text)), askAgainAt: now + Math.max(wait || 6 * HOUR, 60_000) };
  }
}

function renewalWindow({ suggestedWindow }: Json): RenewalWindow | null {
  const { start, end } = (suggestedWindow ?? {}) as Json;
  const window = { start: Date.parse(String(start)), end: Date.parse(String(end)) };
  return window.start < window.end ? window : null;
}
