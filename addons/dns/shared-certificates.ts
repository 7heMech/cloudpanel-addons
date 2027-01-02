/**
 * The certificates DNS gets for the zones it writes, and the sites that share
 * them. Everyone can look up each name a certificate was ever issued for, so
 * none names a subdomain: a site is covered by the wildcard above it.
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
 * Only the zone itself is ever named, and otherwise a wildcard.
 */
export function sharedNames(domain: string, zone: string): string[] {
  if (domain === zone) return [zone, `*.${zone}`];
  const parent = domain.slice(domain.indexOf(".") + 1);
  return parent === zone ? [zone, `*.${zone}`] : [`*.${parent}`];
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
  /** The names its vhost serves. */
  hosts: string[];
  active: { type: string; pem: string } | null;
  all: { type: string; pem: string }[];
}

interface CertificateRow { domain: string; vhost: string | null; type: string | number | null; pem: string | null; active: number }

function hostsOf(vhost: string | null): string[] {
  return [...new Set([...(vhost ?? "").matchAll(/^\s*server_name\s+([^;]+);/gm)].flatMap((match) => match[1]!.toLowerCase().split(/\s+/)))]
    .filter((host) => host !== "" && host !== "_" && !host.includes("{{"));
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
    const site = sites.get(domain) ?? { hosts: hostsOf(vhost), active: null, all: [] };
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

interface Failure {
  count: number;
  next: number;
  /** When Let's Encrypt said to come back, which holds for everyone. */
  retryAt: number;
  reason: string;
}

interface Entry {
  current?: SharedCertificate;
  unfinished?: Unfinished;
  failed?: Failure;
}

/** A site whose certificate should be a newer one by now. */
export interface Behind { until: number; reason: string }

interface Store {
  accountKey?: string;
  /** By a certificate's first name. */
  certificates: Record<string, Entry>;
  /** Fingerprints of every certificate made here that may still be on a site. CloudPanel calls them imported, like an uploaded one. */
  ours: Record<string, number>;
  behind: Record<string, Behind>;
}

const CERTIFICATES_FILE = "certificates.json";

/** A damaged file is an error: read as empty, every certificate made here would pass for an uploaded one. */
function readStore(stateDir: string, rootUid: number): Store {
  return { certificates: {}, ours: {}, behind: {}, ...readState<Partial<Store>>(`${stateDir}/${CERTIFICATES_FILE}`, rootUid, () => ({})) };
}

/**
 * Nothing else gives these sites a certificate once theirs ends, so this is
 * twice CloudPanel's own seven days. Renewal starts 15 days before the end at
 * the shortest lifetime to come, so a first failure is no alarm.
 */
const TELL_MS = 14 * DAY;

/** The sites whose certificate ends soon and could not be renewed, soonest first. */
export function endingCertificates(stateDir: string, rootUid: number, now = Date.now()): (Behind & { domain: string })[] {
  return Object.entries(readStore(stateDir, rootUid).behind)
    .filter(([, { until }]) => until - now <= TELL_MS)
    .map(([domain, behind]) => ({ domain, ...behind }))
    .sort((a, b) => a.until - b.until);
}

// ---------------------------------------------------------------------------
// Getting, installing and renewing
// ---------------------------------------------------------------------------

/** After the first, second, and later failures. Let's Encrypt allows five failed checks of a name an hour. */
const RETRY_MS = [10 * MINUTE, 30 * MINUTE, 2 * 60 * MINUTE, 6 * 60 * MINUTE];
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
  acme?: Partial<Pick<ClientOptions, "directoryUrl" | "fetch" | "clock">>;
}

/** `manual` is an administrator's request, which does not wait for the next scheduled try. */
export interface OrderOptions { signal: AbortSignal; manual?: boolean; mayOrder?: () => boolean }

/** The names a site shares, or why DNS does not write its zone; undefined for a site that is not DNS's to look at. */
export type NamesFor = (domain: string) => string[] | { reason: string } | undefined;

/** The site's own lock, which everything that gives a site a certificate holds. */
export function sslLockPath(lockFile: string, domain: string): string {
  return `${lockFile}.ssl-${createHash("sha256").update(domain).digest("hex").slice(0, 16)}`;
}

export class SharedCertificates {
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

  /** Why the last order of a certificate failed, until one works. */
  reason(names: string[]): string | null {
    return this.read().certificates[names[0]!]?.failed?.reason ?? null;
  }

  /** Whether the certificate a site uses was made here, and why it has no newer one if it should. */
  statusOf(domain: string, pem: string): { ours: boolean; problem?: string } {
    const { ours, behind } = this.read();
    return { ours: fingerprint(pem) in ours, problem: behind[domain]?.reason };
  }

  /**
   * The certificate for `names`, ordered when there is none or it is time to
   * renew it. While a renewal fails that is the one there is.
   */
  async current(domain: string, names: string[], options: OrderOptions): Promise<SharedCertificate> {
    const name = names[0]!;
    // Another site's order for the same certificate is waited for, and then shared.
    return withFileLock(sslLockPath(this.host.lockFile, `order ${name}`), 60, "its certificate is already being requested", async () => {
      const held = this.read().certificates[name]?.current;
      if (held && !await this.isDue(name, held, options.signal)) return held;
      const usable = held && held.notAfter > this.now ? held : null;
      if (!(options.mayOrder?.() ?? true)) return usable ?? failAction("there was no time left for it in this check");
      const failed = this.read().certificates[name]?.failed;
      if (failed && this.now < Math.max(failed.retryAt, options.manual ? 0 : failed.next)) return usable ?? failAction(failed.reason);
      try {
        return await this.order(domain, names, usable, options.signal);
      } catch (error) {
        this.entry(name, (entry) => { entry.failed = this.failure(error, entry.failed?.count ?? 0); });
        if (!usable) throw error;
        log.warn(`DNS could not renew the certificate for ${names.join(", ")}: ${errorMessage(error)}`);
        return usable;
      }
    });
  }

  private failure(error: unknown, before: number): Failure {
    const retryAt = error instanceof AcmeError ? error.retryAt : 0;
    return {
      count: before + 1, retryAt, next: Math.max(retryAt, this.now + RETRY_MS[Math.min(before, RETRY_MS.length - 1)]!),
      reason: errorMessage(error).slice(0, 500),
    };
  }

  private async isDue(name: string, held: SharedCertificate, signal: AbortSignal): Promise<boolean> {
    let { window } = held;
    if (this.now >= held.askAgainAt && this.now < held.notAfter) {
      const client = new AcmeClient({ directoryUrl: this.directoryUrl, accountKey: this.accountKey(), ...this.host.acme, signal: AbortSignal.any([signal, AbortSignal.timeout(MINUTE)]) });
      // Without an answer the last window holds.
      const told = await client.renewal(held.id).catch(() => ({ window: held.window, askAgainAt: this.now + 6 * 60 * MINUTE }));
      window = told.window;
      this.entry(name, (entry) => { if (entry.current) Object.assign(entry.current, told); });
    }
    return this.now >= renewalTime(held, window, held.pick);
  }

  private async order(domain: string, names: string[], replaced: SharedCertificate | null, signal: AbortSignal): Promise<SharedCertificate> {
    const name = names[0]!;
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
    const named = namesIn(active);
    // CloudPanel's vhosts list www names whether or not they lead anywhere, so only one the certificate has counts.
    const hosts = site.hosts.filter((host) => !/^www1?\./.test(host) || covers(named, host));
    const lost = [...new Set([...named, ...hosts])].filter((host) => !covers(names, host));
    return lost.length ? `its certificate or its vhost also has ${lost.join(", ")}` : null;
  }

  /** Whether CloudPanel's own method would take nothing away: on a placeholder, or on ours in the week CloudPanel would renew its own. */
  mayFallBack(domain: string): boolean {
    const site = readCertificates(this.host.panelDb, domain).get(domain);
    const { ours } = this.read();
    if (!site?.active || hasUploaded(site, ours)) return false;
    return site.active.type === SELF_SIGNED || (fingerprint(site.active.pem) in ours && this.endOf(site) - this.now <= 7 * DAY);
  }

  private endOf(site: SiteCertificates): number {
    return Date.parse(parsed(site.active?.pem ?? "")?.validTo ?? "") || 0;
  }

  /** Gives a site the certificate for `names`. Its caller holds the site's own lock. */
  async give(domain: string, names: string[], options: OrderOptions): Promise<void> {
    const reason = this.refusal(readCertificates(this.host.panelDb, domain).get(domain), names, this.read().ours);
    if (reason) failAction(`${domain} keeps its certificate: ${reason}`);
    await this.install(domain, names, await this.current(domain, names, options));
  }

  private async install(domain: string, names: string[], current: SharedCertificate): Promise<void> {
    const before = readCertificates(this.host.panelDb, domain).get(domain);
    // Asked again each time: an order takes minutes, in which one can be uploaded.
    const reason = this.refusal(before, names, this.read().ours);
    if (reason) failAction(`${domain} keeps its certificate: ${reason}`);
    const wanted = fingerprint(current.certificate);
    if (fingerprint(before?.active?.pem ?? "") === wanted) return;
    const said = await this.runInstall(domain, current);
    if (fingerprint(readCertificates(this.host.panelDb, domain).get(domain)?.active?.pem ?? "") !== wanted) {
      failAction(`CloudPanel did not install the certificate for ${domain}${said ? `: ${said}` : ""}`);
    }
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
  async keep(namesFor: NamesFor, options: OrderOptions): Promise<Record<string, Behind>> {
    const sites = readCertificates(this.host.panelDb);
    const { ours } = this.read();
    const behind: Record<string, Behind> = {};
    const groups = new Map<string, { names: string[]; domains: string[]; until: number }>();
    for (const [domain, site] of sites) {
      const pem = site.active?.pem ?? "";
      const isOurs = fingerprint(pem) in ours;
      const names = namesFor(domain);
      if (!names) continue;
      if (!Array.isArray(names)) {
        if (isOurs) behind[domain] = { until: this.endOf(site), reason: names.reason };
        continue;
      }
      if (!isOurs && !this.isToMove(site, names, ours)) continue;
      const group = groups.get(names[0]!) ?? { names, domains: [], until: Infinity };
      groups.set(names[0]!, { ...group, domains: [...group.domains, domain], until: Math.min(group.until, this.endOf(site)) });
    }
    for (const { names, domains } of [...groups.values()].sort((a, b) => a.until - b.until)) {
      await this.bring(names, domains, options, (domain, reason) => {
        const site = sites.get(domain)!;
        // CloudPanel renews its own.
        if (fingerprint(site.active?.pem ?? "") in ours) behind[domain] = { until: this.endOf(site), reason };
      });
    }
    this.change((store) => {
      store.behind = behind;
      this.forget(store, groups);
    });
    return behind;
  }

  private isToMove(site: SiteCertificates, names: string[], ours: Store["ours"]): boolean {
    const active = site.active?.type === LETS_ENCRYPT_TYPE ? parsed(site.active.pem) : null;
    if (!active || this.refusal(site, names, ours)) return false;
    return this.now >= renewalTime({ notBefore: Date.parse(active.validFrom), notAfter: Date.parse(active.validTo) }, null, 0);
  }

  /** Brings the sites of one certificate to its newest, one after the other, and goes on past one that fails. */
  private async bring(names: string[], domains: string[], options: OrderOptions, failed: (domain: string, reason: string) => void): Promise<void> {
    let current: SharedCertificate;
    try {
      current = await this.current(domains[0]!, names, options);
    } catch (error) {
      for (const domain of domains) failed(domain, errorMessage(error));
      return;
    }
    const reason = this.reason(names);
    for (const domain of domains) {
      const lock = tryAcquireFileLockSync(sslLockPath(this.host.lockFile, domain));
      if (!lock) continue;
      try {
        await this.install(domain, names, current);
        if (reason) failed(domain, reason);
      } catch (error) {
        log.warn(`DNS certificate for ${domain}: ${errorMessage(error)}`);
        failed(domain, errorMessage(error));
      } finally {
        lock.release();
      }
    }
  }

  /** What no site uses is not renewed, so once it ends there is nothing left to keep. */
  private forget(store: Store, used: Map<string, unknown>): void {
    for (const [name, { current, failed }] of Object.entries(store.certificates)) {
      const until = current?.notAfter ?? (failed?.next ?? this.now) + 7 * DAY;
      if (!used.has(name) && until < this.now) delete store.certificates[name];
    }
    for (const [print, notAfter] of Object.entries(store.ours)) if (notAfter < this.now - 365 * DAY) delete store.ours[print];
  }
}
