/**
 * An ACME v2 client (RFC 8555) for Let's Encrypt: account, order, DNS-01,
 * finalize, renewal information (RFC 9773) and revocation. It knows nothing of
 * DNS or files; `acme-issue.ts` puts an order together. What it throws never
 * holds a key, a token or a signed body.
 */
import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign, X509Certificate } from "node:crypto";
import { readBoundedText } from "../../lib/app-http";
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
/** How long Let's Encrypt may take to check a name or to issue. */
const SETTLE_MS = 5 * 60_000;
const HOUR = 3_600_000;

export class AcmeError extends Error {
  /** The last part of the problem's type, such as `rateLimited`, `caa` or `dns`. */
  readonly type: string;
  readonly status: number;
  /** When Let's Encrypt said to try again; 0 when it did not. */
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

export interface Clock { now: () => number; sleep: (ms: number) => Promise<void> }

export const CLOCK: Clock = { now: Date.now, sleep: Bun.sleep };

export interface Order { url: string; authorizations: string[]; finalize: string }

/** What proves one name: `value` in a TXT record at `name`, then the challenge at `url` answered. */
export interface Challenge { name: string; value: string; url: string; authorization: string }

const base64url = (data: string | Uint8Array): string => Buffer.from(data as Uint8Array).toString("base64url");

/** Their text for a person. Tokens, keys and digests are 43 characters or longer, so nothing that long is repeated. */
function problemText({ detail, subproblems }: Json): string {
  const details = [detail, ...(Array.isArray(subproblems) ? subproblems.map((problem: Json | null) => problem?.detail) : [])];
  const text = details.filter((entry) => typeof entry === "string").join(" ");
  return text.replace(/[\w+/=-]{40,}/g, "[removed]").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 600);
}

function problem(body: Json, more: { status?: number; retryAt?: number; passing?: boolean } = {}): AcmeError {
  const type = String(body.type ?? "").split(":").pop()!.replace(/\W/g, "").slice(0, 40);
  return new AcmeError(problemText(body) || type || `it answered with HTTP ${more.status ?? 0}`, { ...more, type });
}

function object(text: string): Json {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object") return value as Json;
  } catch { /* said below */ }
  throw new AcmeError("it sent an answer that is not understood");
}

/** `Retry-After` in its two forms, as a time; 0 without one. */
function retryTime(headers: Headers, now: number): number {
  const value = headers.get("retry-after") ?? "";
  return /^\d{1,9}$/.test(value) ? now + Number(value) * 1000 : Date.parse(value) || 0;
}

interface Reply { headers: Headers; status: number; text: string }

export class AcmeClient {
  readonly #key: KeyObject;
  readonly #thumbprint: string;
  readonly #jwk: Json;
  #nonce = "";
  #directory?: Json;
  #account?: string;

  constructor(
    private readonly directoryUrl: string, accountKeyPem: string,
    private readonly fetcher: ApiFetch = fetch, readonly clock: Clock = CLOCK,
  ) {
    this.#key = createPrivateKey(accountKeyPem);
    const { crv, kty, x, y } = createPublicKey(this.#key).export({ format: "jwk" });
    this.#jwk = { crv, kty, x, y };
    this.#thumbprint = base64url(createHash("sha256").update(JSON.stringify(this.#jwk)).digest());
  }

  /** One request, whatever the status of its answer. */
  private async send(url: unknown, method: "GET" | "HEAD" | "POST", body?: string): Promise<Reply> {
    if (!String(url).startsWith("https://")) throw new AcmeError("it sent an answer that is not understood");
    let reply: Reply;
    try {
      const response = await this.fetcher(String(url), {
        method, redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
        // RFC 8555 asks for the client's name and version.
        headers: { "User-Agent": `clp-addons/${CLI_VERSION}`, ...(body && { "Content-Type": "application/jose+json" }) },
        ...(body && { body }),
      });
      reply = { headers: response.headers, status: response.status, text: await readBoundedText(response, MAX_REPLY_BYTES) };
    } catch {
      throw new AcmeError("it did not answer", { passing: true });
    }
    this.#nonce = reply.headers.get("replay-nonce") ?? this.#nonce;
    return reply;
  }

  /** The error a refused request stands for. A load balancer's answer may have no problem document. */
  private refusal({ headers, status, text }: Reply): AcmeError {
    let body: Json = {};
    try { body = object(text); } catch { /* the status has to do */ }
    return problem(body, { status, retryAt: retryTime(headers, this.clock.now()), passing: status >= 500 });
  }

  private async get(url: unknown): Promise<Reply> {
    const reply = await this.send(url, "GET");
    if (reply.status >= 400) throw this.refusal(reply);
    return reply;
  }

  private async directory(): Promise<Json> {
    return this.#directory ??= object((await this.get(this.directoryUrl)).text);
  }

  /** A nonce counts once. Each answer brings the next. */
  private async nonce(): Promise<string> {
    if (!this.#nonce) await this.send((await this.directory()).newNonce, "HEAD");
    const nonce = this.#nonce;
    this.#nonce = "";
    return nonce;
  }

  private async signed(url: unknown, payload: Json | null, signer: Json): Promise<string> {
    const head = base64url(JSON.stringify({ alg: "ES256", ...signer, nonce: await this.nonce(), url }));
    // No payload at all is how ACME reads with a POST.
    const body = payload ? base64url(JSON.stringify(payload)) : "";
    const signature = base64url(sign("sha256", Buffer.from(`${head}.${body}`), { key: this.#key, dsaEncoding: "ieee-p1363" }));
    return JSON.stringify({ protected: head, payload: body, signature });
  }

  /** A signed request, sent again when its nonce was refused, or after a pause short enough to wait for. */
  private async post(url: unknown, payload: Json | null, signer?: Json): Promise<Reply> {
    const by = signer ?? { kid: await this.account() };
    for (let attempt = 1; ; attempt++) {
      const reply = await this.send(url, "POST", await this.signed(url, payload, by));
      if (reply.status < 400) return reply;
      const error = this.refusal(reply);
      const pause = error.type === "badNonce" ? 0 : error.retryAt ? Math.max(0, error.retryAt - this.clock.now()) : Infinity;
      if (attempt === TRIES || pause > LONGEST_PAUSE) throw error;
      await this.clock.sleep(pause);
    }
  }

  /** Reading changes nothing, so it is also tried again when no answer came. */
  private async read(url: unknown): Promise<Reply> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.post(url, null);
      } catch (error) {
        if (attempt === TRIES || !(error instanceof AcmeError && error.passing)) throw error;
        await this.clock.sleep(attempt * 2_000);
      }
    }
  }

  /** The account of this key, made on first use. Nothing but the key is given, no mail address either. */
  private async account(): Promise<string> {
    if (!this.#account) {
      const { headers } = await this.post((await this.directory()).newAccount, { termsOfServiceAgreed: true }, { jwk: this.#jwk });
      this.#account = headers.get("location") ?? "";
    }
    return this.#account;
  }

  /** `replaces` is the certificate this one renews, which keeps it clear of every rate limit. */
  async order(names: string[], replaces?: string): Promise<Order> {
    const { meta, newOrder, renewalInfo } = await this.directory();
    const { profiles } = (meta ?? {}) as { profiles?: Json };
    const wanted = {
      identifiers: names.map((value) => ({ type: "dns", value })),
      // The only profile whose certificates have a common name.
      ...(profiles?.classic !== undefined && { profile: "classic" }),
    };
    const reply = await this.post(newOrder, { ...wanted, ...(replaces && Boolean(renewalInfo) && { replaces }) }).catch((error) => {
      // A run that was cut short can have replaced it already.
      if (error instanceof AcmeError && error.type === "alreadyReplaced") return this.post(newOrder, wanted);
      throw error;
    });
    const { authorizations, finalize } = object(reply.text);
    if (!Array.isArray(authorizations)) throw new AcmeError("it sent an order that is not understood");
    return { url: reply.headers.get("location") ?? "", authorizations, finalize: String(finalize) };
  }

  /** What has to be in DNS for an order. A name proven a short while ago needs nothing. */
  async challenges(order: Order, names: string[]): Promise<Challenge[]> {
    const found: Challenge[] = [];
    for (const authorization of order.authorizations) {
      const { identifier, wildcard, status, challenges } = object((await this.read(authorization)).text);
      if (status === "valid") continue;
      const name = String((identifier as Json | undefined)?.value);
      if (!names.includes(wildcard ? `*.${name}` : name)) throw new AcmeError("it asks for a name that was not ordered");
      const { token, url } = (Array.isArray(challenges) ? challenges : []).find((entry: Json | null) => entry?.type === "dns-01") ?? {};
      if (typeof token !== "string" || status !== "pending") throw new AcmeError(`it offers no check by DNS for ${name}`);
      const value = base64url(createHash("sha256").update(`${token}.${this.#thumbprint}`).digest());
      found.push({ name: `_acme-challenge.${name}`, value, url: String(url), authorization });
    }
    return found;
  }

  /** Has Let's Encrypt look at the records, and returns once it accepted all of them. */
  async prove(challenges: Challenge[]): Promise<void> {
    for (const { url } of challenges) await this.unlessLost(this.post(url, {}));
    for (const { authorization } of challenges) await this.settled(authorization, ["pending"], "the check of a name");
  }

  /** The certificate and its chain in PEM. */
  async finalize(order: Order, request: Uint8Array): Promise<string> {
    await this.settled(order.url, ["pending"], "the order");
    await this.unlessLost(this.post(order.finalize, { csr: base64url(request) }));
    const { certificate } = await this.settled(order.url, ["ready", "processing"], "the certificate");
    return (await this.read(certificate)).text;
  }

  /** A request whose answer got lost may still have been received, which what it changed then shows. */
  private async unlessLost(request: Promise<Reply>): Promise<void> {
    await request.catch((error) => {
      if (!(error instanceof AcmeError && error.passing)) throw error;
    });
  }

  /** Reads an order or authorization until its status is none of `waiting`, and throws when it then failed. */
  private async settled(url: string, waiting: string[], what: string): Promise<Json> {
    const end = this.clock.now() + SETTLE_MS;
    for (let pause = 1_000; ; pause = Math.min(pause * 2, 15_000)) {
      const { headers, text } = await this.read(url);
      const body = object(text);
      const status = String(body.status);
      if (!waiting.includes(status)) {
        if (status === "valid" || status === "ready") return body;
        throw this.failure(body, what);
      }
      const now = this.clock.now();
      const next = Math.max(pause, retryTime(headers, now) - now);
      if (now + next > end) throw new AcmeError(`${what} is still ${status}`, { passing: true });
      await this.clock.sleep(next);
    }
  }

  private failure({ error, challenges, status }: Json, what: string): AcmeError {
    const failed = error ?? (Array.isArray(challenges) ? challenges : []).find((entry: Json | null) => entry?.error)?.error;
    return failed ? problem(failed as Json) : new AcmeError(`${what} is ${status}`);
  }

  /** When to renew a certificate that has not ended, and when to ask again; null where the server does not say. */
  async renewal(id: string): Promise<(RenewalWindow & { askAgainAt: number }) | null> {
    const { renewalInfo } = await this.directory();
    if (!renewalInfo) return null;
    const { headers, text } = await this.get(`${renewalInfo}/${id}`);
    const { suggestedWindow } = object(text) as { suggestedWindow?: { start?: string; end?: string } };
    const start = Date.parse(suggestedWindow?.start ?? "");
    const end = Date.parse(suggestedWindow?.end ?? "");
    if (!(start < end)) return null;
    const now = this.clock.now();
    const wait = (retryTime(headers, now) || now + 6 * HOUR) - now;
    return { start, end, askAgainAt: now + Math.min(Math.max(wait, 60_000), 24 * HOUR) };
  }

  /** Revokes a certificate of this account; one that already is, is fine. */
  async revoke(certificatePem: string): Promise<void> {
    const certificate = base64url(new X509Certificate(certificatePem).raw);
    await this.post((await this.directory()).revokeCert, { certificate }).catch((error) => {
      if (!(error instanceof AcmeError && error.type === "alreadyRevoked")) throw error;
    });
  }
}
