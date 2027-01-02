/**
 * Automatic SSL for a site whose DNS was not ready when it was created.
 *
 * Panel Tweaks' completion page asks for a certificate in the browser. When
 * DNS is not ready yet -- a zone still waiting for its nameservers, say -- the
 * request is kept here and retried as root through CloudPanel's own CLI once
 * DNS is in place, a few times and then no more. Only a site still on the
 * self-signed certificate CloudPanel created it with is ever retried, so a
 * real certificate is never replaced.
 */
import type { PanelSite, SitePlan } from "./engine";
import { readiness } from "./engine";

export interface SslRequest {
  siteId: number;
  requestedAt: number;
  attempts: number;
  nextAttemptAt: number;
  state: string;
  done: boolean;
  /** When someone last asked for a certificate by hand, for the cooldown between manual retries. */
  manualAttemptAt?: number;
}

export const MAX_ATTEMPTS = 5;
/** Waits after attempt 1, 2, 3 and 4; the first waits for the browser's own try. */
const DELAYS = [5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const FIRST_DELAY = 2 * 60_000;
export const NEW_SITE_WINDOW = 15 * 60_000;
/** The least time between two manual Let's Encrypt retries for one site. */
export const MANUAL_RETRY_COOLDOWN = 5 * 60_000;
const KEEP_FINISHED = 7 * 24 * 60 * 60_000;

/** Records a request for a site that still has its placeholder certificate and was created moments ago, unless `root` asks, which also takes up a finished one again. */
export function requestSsl(requests: Record<string, SslRequest>, site: PanelSite, now: number, root = false): boolean {
  if (!site.selfSigned || (!root && (now - site.createdAt > NEW_SITE_WINDOW || site.createdAt > now + 60_000))) return false;
  const before = requests[site.domain];
  if (before?.siteId === site.id && !(root && before.done)) return true;
  requests[site.domain] = {
    ...before?.siteId === site.id && { manualAttemptAt: before.manualAttemptAt },
    siteId: site.id, requestedAt: now, attempts: 0, nextAttemptAt: now + FIRST_DELAY,
    state: "Waiting for the page that created the site", done: false,
  };
  return true;
}

export type Issue = (domain: string, alternativeNames: string[]) => Promise<boolean>;

/**
 * The domains whose certificate should be requested now. Every other request
 * is settled in `requests`: dropped, finished, or left waiting with its reason.
 */
export function dueRequests(requests: Record<string, SslRequest>, plans: SitePlan[], sites: PanelSite[], now: number): string[] {
  const due: string[] = [];
  for (const [domain, request] of Object.entries(requests)) {
    const site = sites.find((candidate) => candidate.domain === domain);
    const plan = plans.find((candidate) => candidate.domain === domain);
    // A site that is gone, or whose HTTP role DNS no longer enforces, is no longer DNS's to finish.
    if (!site || site.id !== request.siteId || plan?.mode !== "enforce" || !plan.httpProfileId || (request.done && now - Math.max(request.requestedAt, request.manualAttemptAt ?? 0) > KEEP_FINISHED)) {
      delete requests[domain];
      continue;
    }
    if (request.done) continue;
    if (!site.selfSigned) {
      Object.assign(request, { done: true, state: "A certificate is installed" });
      continue;
    }
    const ready = readiness(plan);
    if (!ready.ready) {
      request.state = `Waiting for DNS: ${ready.reason}`;
      continue;
    }
    if (now < request.nextAttemptAt) continue;
    if (request.attempts >= MAX_ATTEMPTS) {
      Object.assign(request, { done: true, state: `No certificate after ${MAX_ATTEMPTS} attempts; request one in the site's SSL/TLS tab` });
      continue;
    }
    due.push(domain);
  }
  return due;
}

/** Counts an attempt before the CLI runs, so one cut short still counts. */
export function beginAttempt(request: SslRequest, now: number): void {
  request.attempts++;
  request.nextAttemptAt = now + (DELAYS[request.attempts - 1] ?? 0);
  request.state = `Requesting a certificate, attempt ${request.attempts} of ${MAX_ATTEMPTS}`;
}

/** `keepTrying` is for a certificate DNS gets itself, as nobody else gives the site one. Its waits stay at an hour. */
export function endAttempt(request: SslRequest, installed: boolean, keepTrying = false): void {
  if (installed) Object.assign(request, { done: true, state: "Certificate installed" });
  else if (keepTrying) Object.assign(request, { attempts: Math.min(request.attempts, 2), state: "No certificate yet; trying again later" });
  else if (request.attempts >= MAX_ATTEMPTS) Object.assign(request, { done: true, state: `No certificate after ${MAX_ATTEMPTS} attempts; request one in the site's SSL/TLS tab` });
  else request.state = `Attempt ${request.attempts} of ${MAX_ATTEMPTS} failed; trying again later`;
}
