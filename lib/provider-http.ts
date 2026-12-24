/**
 * How addons talk to a provider's API, such as Cloudflare, Mailcow or
 * Hetzner: HTTPS, no redirects, a deadline for every request, a bounded reply,
 * and a provider's 429 kept as the time to try again. Credentials go only into
 * request headers.
 */
import { readBoundedText } from "./app-http";

export type ApiFetch = (url: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 15_000;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
/** Cloudflare blocks a client that exceeds its limit for five minutes. */
const DEFAULT_BACKOFF_MS = 5 * 60_000;

export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    message: string,
    readonly status = 0,
    /** When the provider asked to be left alone until, for a 429. */
    readonly retryAt = 0,
    /** Whether no reply came at all: a timeout or a lost connection. */
    readonly unanswered = false,
  ) {
    super(`${provider}: ${message}`);
    this.name = "ProviderError";
  }
}

/** Whether the provider could not be asked, rather than refused: a timeout, a lost connection, a 429 or a 5xx. */
export function isTransient(error: unknown): error is ProviderError {
  return error instanceof ProviderError && (error.status === 0 || error.status === 429 || error.status >= 500);
}

/** What a provider's last reply said is left of its limit. */
export interface Quota {
  left: number;
  of: number;
  resetAt: number;
}

export interface Backoff {
  until: number;
  /** Absent while the provider's replies do not say. */
  quota?: Quota;
  /** Called when a 429 moves `until`, for a client whose run does not save it itself. */
  save?: (until: number) => Promise<void>;
}

/** The same wait for every client, with a limit of its own: each account has one. */
export function withOwnQuota(shared: Backoff): Backoff {
  return {
    get until() { return shared.until; },
    set until(until) { shared.until = until; },
    ...(shared.save ? { save: shared.save } : {}),
  };
}

/** The longest wait believed, so that a nonsense header cannot stop a provider for good. */
const MAX_WAIT_S = 86_400;

function retryTime(header: string | null, now: number): number {
  const last = now + MAX_WAIT_S * 1000;
  if (header && /^\d+$/.test(header) && Number(header) > 0) return Math.min(now + Number(header) * 1000, last);
  const date = header ? Date.parse(header) : NaN;
  return Number.isFinite(date) && date > now ? Math.min(date, last) : now + DEFAULT_BACKOFF_MS;
}

/** When a wait ends, as the UTC minute from which asking again works. */
export function waitClock(until: number): string {
  return new Date(Math.ceil(until / 60_000) * 60_000).toISOString().slice(11, 16);
}

/** A shorter window refills before it is worth pausing for. */
const MIN_QUOTA_WINDOW_S = 60;

/** `"name";r=50;t=30` items of a structured header, by name. */
function limitItems(header: string | null): Map<string, Record<string, number>> {
  return new Map((header ?? "").split(",").flatMap((item) => {
    const [name, ...params] = item.trim().split(";");
    return name ? [[name, Object.fromEntries(params.map((param) => {
      const [key, value] = param.trim().split("=");
      return [key!, value && /^\d+$/.test(value) ? Number(value) : NaN];
    }))] as const] : [];
  }));
}

/** The limit closest to its end, from the `Ratelimit` and `Ratelimit-Policy` headers. */
function quotaOf(headers: Headers, now: number): Quota | undefined {
  const policies = limitItems(headers.get("ratelimit-policy"));
  return [...limitItems(headers.get("ratelimit"))].flatMap(([name, { r, t }]): Quota[] => {
    const { q, w } = policies.get(name) ?? {};
    return Number.isFinite(r) && t! <= MAX_WAIT_S && Number.isFinite(q) && q! > 0 && w! >= MIN_QUOTA_WINDOW_S
      ? [{ left: r!, of: q!, resetAt: now + t! * 1000 }] : [];
  }).sort((a, b) => a.left / a.of - b.left / b.of)[0];
}

/** Whether less than a quarter of a provider's limit is left, which bulk reads leave for other work and other servers. */
export function nearLimit({ quota }: Backoff, now = Date.now()): boolean {
  return quota !== undefined && now < quota.resetAt && quota.left < quota.of / 4;
}

export class ProviderHttp {
  constructor(
    readonly provider: string,
    private readonly base: string,
    private readonly headers: Record<string, string>,
    private readonly fetcher: ApiFetch = fetch,
    /** Shared by every client of one provider in a run, so one 429 stops them all. */
    readonly backoff: Backoff = { until: 0 },
    private readonly timeoutMs = TIMEOUT_MS,
  ) {}

  /** The parsed JSON body and the status, whatever the status was. A `URLSearchParams` body is sent as a form, as OAuth wants. */
  async request(path: string, method = "GET", body?: unknown, timeoutMs = this.timeoutMs): Promise<{ status: number; json: unknown }> {
    const now = Date.now();
    if (now < this.backoff.until) {
      throw new ProviderError(this.provider, `asked to wait until ${new Date(this.backoff.until).toISOString()}`, 429, this.backoff.until);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response | undefined;
    try {
      response = await this.fetcher(`${this.base}${path}`, {
        method,
        headers: {
          ...this.headers,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json" }),
        },
        ...(body === undefined ? {} : { body: body instanceof URLSearchParams ? body.toString() : JSON.stringify(body) }),
        signal: controller.signal,
        redirect: "error",
      });
      this.backoff.quota = quotaOf(response.headers, Date.now()) ?? this.backoff.quota;
      if (response.status === 429) {
        await response.body?.cancel().catch(() => {});
        this.backoff.until = Math.max(this.backoff.until, retryTime(response.headers.get("retry-after"), Date.now()));
        await this.backoff.save?.(this.backoff.until);
        throw new ProviderError(this.provider, `asked to wait until ${new Date(this.backoff.until).toISOString()}`, 429, this.backoff.until);
      }
      let text: string;
      try {
        text = await readBoundedText(response, MAX_REPLY_BYTES);
      } catch {
        throw new ProviderError(this.provider, "the reply was too large or could not be read", response.status);
      }
      try {
        return { status: response.status, json: text ? JSON.parse(text) : null };
      } catch {
        throw new ProviderError(this.provider, `HTTP ${response.status} without a JSON reply`, response.status);
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(this.provider, controller.signal.aborted ? "the request timed out" : "the request failed; check the address and the network", 0, 0, true);
    } finally {
      clearTimeout(timer);
      await response?.body?.cancel().catch(() => {});
    }
  }

  /** Text from a reply, without the credential this client sends, which a provider's error may repeat. */
  clean(text: string): string {
    return redact(text, Object.values(this.headers).map((value) => value.replace(/^Bearer /, "")));
  }
}

export function redact(text: string, secrets: string[]): string {
  let clean = text;
  for (const secret of secrets) if (secret) clean = clean.split(secret).join("[redacted]");
  return clean;
}
