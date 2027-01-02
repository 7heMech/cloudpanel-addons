/**
 * The certificates DNS gets for the zones it writes, and the sites that share
 * them. Everyone can look up each name a certificate was ever issued for, so
 * none names a site below its zone: that is covered by the wildcard above it.
 */
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDomain } from "tldts";
import { failAction } from "../../lib/action";
import { commandOutput, runCommandAsync } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { tryAcquireFileLockSync, withFileLock, withFileLockSync } from "../../lib/file-lock";
import { log } from "../../lib/log";
import { tableColumns, withPanelDb } from "../../lib/panel-db";
import { readState, writeState } from "../../lib/root-state";
import { AcmeClient, AcmeError, type ClientOptions, CLOCK, LETS_ENCRYPT } from "./acme";
import { type Certificate, keyPem, type RenewalWindow, renewalTime } from "./acme-certificate";
import { type ChallengeDns, cleanupFile, issueCertificate, removeLeftovers, type Unfinished } from "./acme-issue";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/**
 * The names of the certificate a site shares: the one place that decides it.
 * Sites with the same names share one certificate, known by the first name.
 * Only the zone itself is ever named, and otherwise a wildcard. A zone that is
 * a subdomain is named for its own site alone, not for those below it.
 */
export function sharedNames(domain: string, zone: string): string[] {
  const parent = domain.slice(domain.indexOf(".") + 1);
  return domain === zone || (parent === zone && isPublicName(zone)) ? [zone, `*.${zone}`] : [`*.${parent}`];
}

export const covers = (names: string[], host: string): boolean => names.includes(host) || names.includes(host.replace(/^[^.]+/, "*"));

/** Whether `host` is a registered domain or its www, about which a certificate of its own gives nothing away. */
export const isPublicName = (host: string): boolean => host.replace(/^www\./, "") === getDomain(host, { allowPrivateDomains: false });

// ---------------------------------------------------------------------------
// What CloudPanel has
// ---------------------------------------------------------------------------

/** CloudPanel's `Certificate::TYPE_*`. */
const SELF_SIGNED = "1";
const LETS_ENCRYPT_TYPE = "2";

interface SiteCertificates {
  /** The names its vhost serves, without the www ones CloudPanel writes for every site. */
  hosts: string[];
  active: { type: string; pem: string } | null;
  all: { type: string; pem: string }[];
}

interface CertificateRow { domain: string; vhost: string | null; type: string | number | null; pem: string | null; active: number }

function hostsOf(vhost: string | null, domain: string): string[] {
  const text = (vhost ?? "").replace(/(^|\s)#.*$/gm, "$1");
  return [...new Set([...text.matchAll(/(?:^|[\s;{}])server_name\s+([^;]+);/g)].flatMap((match) => match[1]!.toLowerCase().split(/\s+/)))]
    .filter((host) => !["", "_", `www.${domain}`, `www1.${domain}`].includes(host) && !host.includes("{{"));
}

/** Every certificate CloudPanel holds for its sites, or for one of them. */
function readCertificates(panelDb: string, only?: string): Map<string, SiteCertificates> {
  const rows = withPanelDb(panelDb, (db) => {
    const vhost = tableColumns(db, "site").has("vhost_template") ? "s.vhost_template" : "NULL";
    return db.query<CertificateRow, string[]>(
      `SELECT lower(s.domain_name) AS domain, ${vhost} AS vhost, c.type, c.certificate AS pem, c.id = s.certificate_id AS active
         FROM site s LEFT JOIN certificate c ON c.site_id = s.id OR c.id = s.certificate_id
        ${only ? "WHERE lower(s.domain_name) = ?" : ""}`,
    ).all(...only ? [only] : []);
  });
  const sites = new Map<string, SiteCertificates>();
  for (const { domain, vhost, type, pem, active } of rows) {
    const site = sites.get(domain) ?? { hosts: hostsOf(vhost, domain), active: null, all: [] };
    sites.set(domain, site);
    if (type === null) continue;
    const held = { type: String(type), pem: pem ?? "" };
    site.all.push(held);
    if (active) site.active = held;
  }
  return sites;
}

function parsed(pem: string): X509Certificate | null {
  try { return new X509Certificate(pem); } catch { return null; }
}

const endOf = (site: SiteCertificates | undefined): number => Date.parse(parsed(site?.active?.pem ?? "")?.validTo ?? "") || 0;

const fingerprint = (pem: string): string => parsed(pem)?.fingerprint256 ?? "";

const namesIn = (certificate: X509Certificate): string[] =>
  (certificate.subjectAltName ?? "").toLowerCase().split(", ").filter((name) => name.startsWith("dns:")).map((name) => name.slice(4));

/** Installing a certificate removes every other of the site but the self-signed ones, used or not. */
const hasUploaded = (site: SiteCertificates, ours: Record<string, number>): boolean =>
  site.all.some(({ type, pem }) => type !== SELF_SIGNED && type !== LETS_ENCRYPT_TYPE && !(fingerprint(pem) in ours));

// ---------------------------------------------------------------------------
// What is kept
// ---------------------------------------------------------------------------

export interface SharedCertificate extends Pick<Certificate, "certificate" | "chain" | "id" | "notBefore" | "notAfter"> {
  key: string;
  /** Where in Let's Encrypt's window to renew it, from 0 to 1. */
  pick: number;
  window: RenewalWindow | null;
  askAgainAt: number;
}

/** Something that failed, and is tried again after a while that grows. */
interface Failure { count: number; since: number; at: number }

interface OrderFailure extends Failure {
  /** When Let's Encrypt said to come back, which holds for everyone. */
  retryAt: number;
  reason: string;
}

interface Entry {
  current?: SharedCertificate;
  unfinished?: Unfinished;
  failed?: OrderFailure;
}

/** A site whose certificate should be a newer one by now. */
export interface Behind {
  until: number;
  reason: string;
  /** The check before found it behind too, so it is more than one failure. */
  again?: true;
}

interface Store {
  accountKey?: string;
  /** By a certificate's first name. */
  certificates: Record<string, Entry>;
  /** Fingerprints of every certificate made here that may still be on a site. CloudPanel calls them imported, like an uploaded one. */
  ours: Record<string, number>;
  behind: Record<string, Behind>;
  /** CloudPanel's own method, where it stood in for a site and failed. */
  fallbacks: Record<string, Failure>;
  /** Why a site on its placeholder got no certificate at the last try, whatever it was that failed. */
  refused: Record<string, string>;
}

const CERTIFICATES_FILE = "certificates.json";

/** A damaged file is an error: read as empty, every certificate made here would pass for an uploaded one. */
function readStore(stateDir: string, rootUid: number): Store {
  return { certificates: {}, ours: {}, behind: {}, fallbacks: {}, refused: {}, ...readState<Partial<Store>>(`${stateDir}/${CERTIFICATES_FILE}`, rootUid, () => ({})) };
}

/**
 * Nothing else gives these sites a certificate once theirs ends, so this is
 * twice CloudPanel's own seven days. Renewal starts 15 days before the end at
 * the shortest lifetime to come.
 */
const TELL_MS = 14 * DAY;

/** The sites whose certificate ends soon and could not be renewed, soonest first. */
export function endingCertificates(stateDir: string, rootUid: number, now = Date.now()): (Behind & { domain: string })[] {
  return Object.entries(readStore(stateDir, rootUid).behind)
    .filter(([, { until, again }]) => again && until - now <= TELL_MS)
    .map(([domain, behind]) => ({ domain, ...behind }))
    .sort((a, b) => a.until - b.until);
}

// ---------------------------------------------------------------------------
// Getting, installing and renewing
// ---------------------------------------------------------------------------

const HOUR = 60 * MINUTE;
/** After the first, second, and later failures. Let's Encrypt allows five failed checks of a name an hour. */
const ORDER_WAITS = [10 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR];
const FALLBACK_WAITS = [HOUR, 6 * HOUR, DAY];

const failedAgain = (before: Failure | undefined, now: number): Failure => ({ count: (before?.count ?? 0) + 1, since: before?.since ?? now, at: now });

/** What still fails after a week is tried once a day. A failure in the future is a clock that was wrong, and holds nothing up. */
function isWaiting({ count, since, at }: Failure, waits: number[], now: number): boolean {
  const wait = at - since > 7 * DAY ? DAY : waits[Math.min(count, waits.length) - 1]!;
  return now >= at && now < at + wait;
}

/** Cut between words, as a link cut in two leads nowhere. */
export const shorten = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, "")}…`;

/** Sites moved off CloudPanel's own certificate in one check, so a full server does not change all at once. */
const MOVES = 10;
const NO_TIME = "there was no time left for it in this check";
const NO_RECORD = "DNS has no record of having made it, so it does not renew it";
const INSTALL_MS = 120_000;
const INSTALL_DIR = "install-";

export interface CertificateHost {
  stateDir: string;
  rootUid: number;
  lockFile: string;
  panelDb: string;
  clpctl: string;
  now: () => number;
  /** How the records of a site's zone are written and looked up. */
  dns: (domain: string) => ChallengeDns;
  /** Fails where the records for `names` have no place, before anything is ordered. */
  checkPlace: (names: string[]) => Promise<void>;
  acme?: Partial<Pick<ClientOptions, "directoryUrl" | "fetch" | "clock">>;
}

/** `manual` is an administrator's request, which does not wait for the next scheduled try. */
export interface OrderOptions { signal: AbortSignal; manual?: boolean; mayOrder?: () => boolean }

/**
 * The names a site shares; `own`, why DNS does not manage it, which leaves it to
 * CloudPanel's own method; or `wait`, what has to be settled first, during which
 * nobody asks for a certificate but for what `isPublicName`. Undefined for a site that is not DNS's to look at.
 */
export type Sharing = { names: string[] } | { own: string } | { wait: string };
export type SharingOf = (domain: string) => Sharing | undefined;

/** `problem` is why there is no newer certificate than this. */
interface Found { certificate: SharedCertificate | null; problem?: string }

interface Group { names: string[]; ours: string[]; moving: string[]; until: number }

/** The site's own lock, which everything that gives a site a certificate holds. */
export function sslLockPath(lockFile: string, domain: string): string {
  return `${lockFile}.ssl-${createHash("sha256").update(domain).digest("hex").slice(0, 16)}`;
}

export class SharedCertificates {
  /** Let's Encrypt gave no answer, so it is not asked again about renewals in this run. */
  private unreachable = false;
  private moved = 0;

  constructor(private readonly host: CertificateHost) {}

  private get now(): number { return this.host.now(); }

  private read(): Store { return readStore(this.host.stateDir, this.host.rootUid); }

  /** Changes the file alone, without another process changing it meanwhile. */
  private change(edit: (store: Store) => void): Store {
    return withFileLockSync(`${this.host.lockFile}.certificates`, 10, "the certificates DNS keeps are busy", () => {
      const store = this.read();
      const before = JSON.stringify(store);
      edit(store);
      if (JSON.stringify(store) !== before) writeState(`${this.host.stateDir}/${CERTIFICATES_FILE}`, store, this.host.rootUid);
      return store;
    });
  }

  private entry(name: string, edit: (entry: Entry) => void): void {
    this.change((store) => edit(store.certificates[name] ??= {}));
  }

  private get cleanup() {
    return cleanupFile(`${this.host.stateDir}/challenges.json`, this.host.rootUid, `${this.host.lockFile}.challenges`);
  }

  private get directoryUrl(): string { return this.host.acme?.directoryUrl ?? LETS_ENCRYPT; }

  private accountKey(): string {
    // Let's Encrypt knows the account by this key, of a kind of its own: see `newKey` for the sites' keys.
    return this.change((store) => { store.accountKey ??= keyPem(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey); }).accountKey!;
  }

  /** Whether the certificate a site uses was made here, why it has no newer one if it should, and why the last try to give it one failed. */
  statusOf(domain: string, pem: string): { ours: boolean; problem?: string; failure?: string } {
    try {
      const { ours, behind, refused } = this.read();
      return { ours: fingerprint(pem) in ours, problem: behind[domain]?.reason, failure: refused[domain] };
    } catch {
      // Action needed says that the record cannot be read.
      return { ours: false };
    }
  }

  /**
   * The certificate for `names`, ordered when there is none or it is time to
   * renew it. While a renewal fails that is the one there is.
   */
  async current(domain: string, names: string[], options: OrderOptions): Promise<Found> {
    const name = names[0]!;
    // Another site's order for the same certificate is waited for, and then shared.
    return withFileLock(sslLockPath(this.host.lockFile, `order ${name}`), 60, "its certificate is already being requested", async () => {
      const { current: held, failed } = this.read().certificates[name] ?? {};
      if (held && !await this.isDue(name, held, options.signal)) return { certificate: held };
      const certificate = held && held.notAfter > this.now ? held : null;
      const problem = this.notNow(failed, options);
      if (problem) return { certificate, problem };
      try {
        return { certificate: await this.order(domain, names, certificate, options.signal) };
      } catch (error) {
        const reason = shorten(errorMessage(error), 500);
        const retryAt = error instanceof AcmeError ? error.retryAt : 0;
        this.entry(name, (entry) => { entry.failed = { ...failedAgain(entry.failed, this.now), retryAt, reason }; });
        return { certificate, problem: reason };
      }
    });
  }

  /** Why no order is made now. The reason the last one failed says more than that it is too early for the next. */
  private notNow(failed: OrderFailure | undefined, { mayOrder = () => true, manual }: OrderOptions): string | null {
    if (!mayOrder()) return failed?.reason ?? NO_TIME;
    if (!failed) return null;
    const told = failed.retryAt > this.now && failed.retryAt <= this.now + DAY;
    return told || (!manual && isWaiting(failed, ORDER_WAITS, this.now)) ? failed.reason : null;
  }

  private async isDue(name: string, held: SharedCertificate, signal: AbortSignal): Promise<boolean> {
    // It never says to ask again later than in a day, so a later time is from a clock that was wrong.
    const mayAsk = this.now >= held.askAgainAt || held.askAgainAt > this.now + 2 * DAY;
    if (!mayAsk || this.unreachable || this.now >= held.notAfter) return this.isTime(held);
    const client = new AcmeClient({ directoryUrl: this.directoryUrl, accountKey: this.accountKey(), ...this.host.acme, signal: AbortSignal.any([signal, AbortSignal.timeout(MINUTE)]) });
    try {
      const told = await client.renewal(held.id);
      this.entry(name, (entry) => { if (entry.current) Object.assign(entry.current, told); });
      return this.isTime({ ...held, ...told });
    } catch (error) {
      // The last window holds.
      this.unreachable = !(error instanceof AcmeError) || error.passing;
      if (!this.unreachable) this.entry(name, (entry) => { if (entry.current) entry.current.askAgainAt = this.now + 6 * HOUR; });
      return this.isTime(held);
    }
  }

  private isTime(held: SharedCertificate): boolean {
    return this.now >= renewalTime(held, held.window, held.pick);
  }

  private async order(domain: string, names: string[], replaced: SharedCertificate | null, signal: AbortSignal): Promise<SharedCertificate> {
    const name = names[0]!;
    await this.host.checkPlace(names);
    const { certificate, chain, key, id, notBefore, notAfter } = await issueCertificate({
      directoryUrl: this.directoryUrl, accountKey: this.accountKey(), ...this.host.acme,
      names, dns: this.host.dns(domain), cleanup: this.cleanup, signal,
      resume: this.read().certificates[name]?.unfinished,
      replaces: replaced?.id,
      save: (unfinished) => this.entry(name, (entry) => { entry.unfinished = unfinished; }),
    });
    const current = { certificate, chain, key, id, notBefore, notAfter, pick: Math.random(), window: null, askAgainAt: this.now };
    this.change((store) => {
      store.certificates[name] = { current };
      store.ours[fingerprint(certificate)] = notAfter;
    });
    return current;
  }

  // -------------------------------------------------------------------------

  /** Why a site's certificate is not to be replaced by the one for `names`; null when it may be. */
  private refusal(site: SiteCertificates | undefined, names: string[], ours: Store["ours"]): string | null {
    if (!site) return "CloudPanel has no such site";
    if (hasUploaded(site, ours)) return "it has a certificate somebody uploaded";
    const active = site.active?.type === LETS_ENCRYPT_TYPE ? parsed(site.active.pem) : null;
    if (!active) return null;
    const lost = [...new Set([...namesIn(active), ...site.hosts])].filter((host) => !covers(names, host));
    return lost.length ? `its certificate or its vhost also has ${lost.join(", ")}` : null;
  }

  /**
   * Whether CloudPanel's own method is to stand in now: where it takes nothing
   * away, on a placeholder or on ours in the week CloudPanel would renew its own,
   * and only since an order failed at or after `since`. `names` is null where DNS
   * does not manage the site, or not for now, and makes no order. Counts as one try.
   */
  takeFallback(domain: string, names: string[] | null, since: number): boolean {
    const site = readCertificates(this.host.panelDb, domain).get(domain);
    const { ours, certificates, fallbacks } = this.read();
    if (!site?.active || hasUploaded(site, ours)) return false;
    if (site.active.type !== SELF_SIGNED && !(fingerprint(site.active.pem) in ours && endOf(site) - this.now <= 7 * DAY)) return false;
    if (names && (certificates[names[0]!]?.failed?.at ?? 0) < since) return false;
    const before = fallbacks[domain];
    if (before && isWaiting(before, FALLBACK_WAITS, this.now)) return false;
    this.change((store) => { store.fallbacks[domain] = failedAgain(before, this.now); });
    return true;
  }

  /** Gives a site the certificate for `names`. Its caller holds the site's own lock. */
  async give(domain: string, names: string[], options: OrderOptions): Promise<void> {
    try { await this.tryToGive(domain, names, options); }
    catch (error) {
      this.change((store) => { store.refused[domain] = shorten(errorMessage(error), 500); });
      throw error;
    }
  }

  private async tryToGive(domain: string, names: string[], options: OrderOptions): Promise<void> {
    this.replaceable(domain, names);
    const { certificate, problem } = await this.current(domain, names, options);
    if (!certificate) failAction(problem!);
    const { active } = this.replaceable(domain, names);
    // One that is about to end is better than a placeholder, and than nothing else.
    if (problem && (active?.type === LETS_ENCRYPT_TYPE || fingerprint(active?.pem ?? "") === fingerprint(certificate.certificate))) failAction(problem);
    await this.install(domain, names, certificate, options.signal);
  }

  private replaceable(domain: string, names: string[]): SiteCertificates {
    const site = readCertificates(this.host.panelDb, domain).get(domain);
    const reason = this.refusal(site, names, this.read().ours);
    if (reason) failAction(`${domain} keeps its certificate: ${reason}`);
    return site!;
  }

  private async install(domain: string, names: string[], current: SharedCertificate, signal: AbortSignal): Promise<void> {
    // Asked again each time: an order takes minutes, in which one can be uploaded.
    const before = this.replaceable(domain, names);
    const wanted = fingerprint(current.certificate);
    if (fingerprint(before.active?.pem ?? "") === wanted) return;
    if (signal.aborted) failAction(NO_TIME);
    const said = await this.runInstall(domain, current);
    if (fingerprint(readCertificates(this.host.panelDb, domain).get(domain)?.active?.pem ?? "") !== wanted) {
      failAction(`CloudPanel did not install the certificate for ${domain}${said ? `: ${said}` : ""}`);
    }
    this.change((store) => { delete store.behind[domain]; });
  }

  /** CloudPanel's CLI takes files alone. Root's own, and gone again whatever happens. */
  private async runInstall(domain: string, { key, certificate, chain }: SharedCertificate): Promise<string> {
    mkdirSync(this.host.stateDir, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(this.host.stateDir, INSTALL_DIR));
    try {
      chmodSync(dir, 0o700);
      const file = (name: string, content: string) => {
        writeFileSync(join(dir, name), content, { mode: 0o600 });
        return join(dir, name);
      };
      const result = await runCommandAsync(this.host.clpctl, [
        "site:install:certificate", `--domainName=${domain}`, `--privateKey=${file("key.pem", key)}`,
        `--certificate=${file("certificate.pem", certificate)}`, `--certificateChain=${file("chain.pem", chain)}`,
      ], INSTALL_MS);
      return commandOutput(result, 1).replaceAll(dir, "").slice(0, 200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------

  /** What runs that died left: TXT records, and files with a key. */
  async tidy(dns: ChallengeDns): Promise<void> {
    if (existsSync(this.host.stateDir)) {
      for (const name of readdirSync(this.host.stateDir).filter((entry) => entry.startsWith(INSTALL_DIR))) {
        const dir = join(this.host.stateDir, name);
        // A newer one can be in use.
        if (Date.now() - statSync(dir).mtimeMs > 2 * INSTALL_MS) rmSync(dir, { recursive: true, force: true });
      }
    }
    const left = await removeLeftovers(dns, this.cleanup, this.host.acme?.clock ?? CLOCK);
    if (left.length) log.warn(`DNS could not remove the TXT records at ${[...new Set(left.map(({ name }) => name))].join(", ")}`);
  }

  /**
   * Renews what sites use, moves sites from CloudPanel's own certificate once
   * that is due, and brings every site to the newest. Returns the sites left behind.
   */
  async keep(sharingOf: SharingOf, options: OrderOptions): Promise<string[]> {
    const sites = readCertificates(this.host.panelDb);
    const earlier = this.read().behind;
    const behind: Record<string, Behind> = {};
    const late = (domain: string, why: string) => {
      const before = earlier[domain];
      behind[domain] = { until: endOf(sites.get(domain)), reason: why === NO_TIME && before ? before.reason : why, ...(before && { again: true as const }) };
    };
    const groups = this.groups(sites, sharingOf, late);
    for (const group of groups) await this.bring(group, sites, options, late);
    this.change((store) => {
      store.behind = behind;
      this.forget(store, groups, sites);
    });
    return Object.keys(behind);
  }

  /** The sites that share each certificate, soonest end first. */
  private groups(sites: Map<string, SiteCertificates>, sharingOf: SharingOf, late: (domain: string, why: string) => void): Group[] {
    const { ours } = this.read();
    const groups = new Map<string, Group>();
    for (const [domain, site] of sites) {
      const sharing = sharingOf(domain);
      const isOurs = fingerprint(site.active?.pem ?? "") in ours;
      if (!sharing) continue;
      if (!("names" in sharing)) {
        if (isOurs) late(domain, "own" in sharing ? sharing.own : sharing.wait);
        continue;
      }
      const { names } = sharing;
      if (!isOurs && this.isUnrecorded(site, names)) late(domain, NO_RECORD);
      if (!isOurs && !this.isToMove(site, names, ours)) continue;
      const group = groups.get(names[0]!) ?? { names, ours: [], moving: [], until: Infinity };
      groups.set(names[0]!, group);
      group[isOurs ? "ours" : "moving"].push(domain);
      group.until = Math.min(group.until, endOf(site));
    }
    return [...groups.values()].sort((a, b) => a.until - b.until);
  }

  private isToMove(site: SiteCertificates, names: string[], ours: Store["ours"]): boolean {
    const active = site.active?.type === LETS_ENCRYPT_TYPE ? parsed(site.active.pem) : null;
    if (!active || this.refusal(site, names, ours)) return false;
    return this.now >= renewalTime({ notBefore: Date.parse(active.validFrom), notAfter: Date.parse(active.validTo) }, null, 0);
  }

  /** An imported certificate near its end with exactly the shared names: most likely one of ours, whose record is lost. */
  private isUnrecorded({ active }: SiteCertificates, names: string[]): boolean {
    const certificate = active && active.type !== SELF_SIGNED && active.type !== LETS_ENCRYPT_TYPE ? parsed(active.pem) : null;
    return certificate !== null && namesIn(certificate).sort().join() === [...names].sort().join()
      && Date.parse(certificate.validTo) - this.now <= TELL_MS;
  }

  /**
   * Brings the sites of one certificate to its newest, one after the other, and
   * goes on past one that fails. While a renewal fails no site moves to it, nor
   * does one whose own lasts longer.
   */
  private async bring({ names, ours, moving }: Group, sites: Map<string, SiteCertificates>, options: OrderOptions, late: (domain: string, why: string) => void): Promise<void> {
    if (!ours.length && this.moved >= MOVES) return;
    const { certificate, problem } = await this.current([...ours, ...moving][0]!, names, options)
      .catch((error): Found => ({ certificate: null, problem: errorMessage(error) }));
    if (problem) {
      log.warn(`DNS could not renew the certificate for ${names.join(", ")}: ${problem}`);
      for (const domain of ours) late(domain, problem);
    }
    if (!certificate) return;
    const ready = problem ? [] : moving.filter((domain) => endOf(sites.get(domain)) < certificate.notAfter);
    for (const domain of [...ours, ...ready]) {
      const isMove = !ours.includes(domain);
      if (isMove && this.moved >= MOVES) break;
      const lock = tryAcquireFileLockSync(sslLockPath(this.host.lockFile, domain));
      if (!lock) continue;
      try {
        await this.install(domain, names, certificate, options.signal);
        if (isMove) this.moved++;
      } catch (error) {
        log.warn(`DNS certificate for ${domain}: ${errorMessage(error)}`);
        // CloudPanel renews its own.
        if (!isMove) late(domain, errorMessage(error));
      } finally {
        lock.release();
      }
    }
  }

  /** What no site uses is not renewed, so once it ends there is nothing left to keep. */
  private forget(store: Store, groups: Group[], sites: Map<string, SiteCertificates>): void {
    const used = new Set(groups.map(({ names }) => names[0]!));
    for (const [name, { current, failed }] of Object.entries(store.certificates)) {
      const until = current?.notAfter ?? (failed?.at ?? this.now) + 7 * DAY;
      if (!used.has(name) && until < this.now) delete store.certificates[name];
    }
    const installed = new Set([...sites.values()].flatMap(({ all }) => all.map(({ pem }) => fingerprint(pem))));
    for (const [print, notAfter] of Object.entries(store.ours)) if (notAfter < this.now - DAY && !installed.has(print)) delete store.ours[print];
    for (const domain of Object.keys(store.refused)) if (sites.get(domain)?.active?.type !== SELF_SIGNED) delete store.refused[domain];
    for (const [domain, { at }] of Object.entries(store.fallbacks)) if (at < this.now - 7 * DAY) delete store.fallbacks[domain];
  }
}
