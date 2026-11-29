/**
 * Stand-in sites: when no edge redirect provider manages a domain, a redirect
 * domain is served from this server by a CloudPanel static site whose vhost
 * returns the redirect and still answers Let's Encrypt from the site's root.
 *
 * Each is recorded before CloudPanel creates it, so the new-site work of every
 * addon already knows it is not an ordinary site. Ownership checks verify both
 * the generated site user and CloudPanel's site id before updating or deleting.
 * The site user only owns the files, so nobody signs in as it.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { runCommand } from "../../lib/command";
import { errorMessage } from "../../lib/errors";
import { readState, writeState } from "../../lib/root-state";
import { panelSiteUserFor } from "../../lib/site-user";
import { replaceSiteVhost, type SiteVhostPaths } from "../../lib/site-vhost";
import { ownsStandInSite } from "../../lib/stand-ins";
import type { Redirect } from "./model";
import { standInHosts } from "./rules";

/** What a stand-in site on this server redirects to now. */
export type StandIn = Pick<Redirect, "target" | "status" | "keepPath" | "keepQuery"> & {
  /** The site exists but its vhost was never written, so it does not redirect yet. */
  incomplete?: boolean;
  /** The hosts the stand-in vhost serves; defaults to standInHosts(source) when absent. */
  hosts?: string[];
};

/** The CloudPanel sites that serve redirects when no edge redirect provider manages them. */
export interface StandIns {
  current: Record<string, StandIn>;
  create(redirect: Redirect, hosts?: string[]): Promise<void>;
  update(redirect: Redirect, hosts?: string[]): Promise<void>;
  remove(source: string): Promise<void>;
}

export interface StandInRecord extends StandIn {
  siteUser: string;
  /** CloudPanel's id for the site, once it exists. */
  siteId?: number;
  createdAt: number;
  certificate: { attempts: number; nextAt: number; done: boolean };
}

export interface StandInAccounts {
  passwd: string;
  shadow: string;
  usermod: string;
}

export const STAND_IN_ACCOUNTS: StandInAccounts = { passwd: "/etc/passwd", shadow: "/etc/shadow", usermod: "/usr/sbin/usermod" };

export interface StandInPaths {
  file: string;
  clpctl: string;
  vhost: SiteVhostPaths;
  accounts: StandInAccounts;
  rootUid: number;
}

const NO_LOGIN = "/usr/sbin/nologin";

export type CertificateIssue = (domain: string, alternativeNames: string[]) => Promise<boolean>;

/** Waits after each failed certificate attempt; the last repeats, since the domain may be pointed here any time. */
const CERTIFICATE_DELAYS = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];

function standInTarget(redirect: StandIn): string {
  const query = redirect.target.includes("?") ? "&$args" : "$is_args$args";
  const path = redirect.keepPath ? (redirect.keepQuery ? "$request_uri" : "$1") : (redirect.keepQuery ? query : "");
  return `${redirect.target}${path}`;
}

/** The path without the query is captured from the raw `$request_uri`: `$uri` is decoded, so an encoded CR/LF would split the response. */
function standInReturn(redirect: StandIn): string {
  const line = `return ${redirect.status} "${standInTarget(redirect)}";`;
  return redirect.keepPath && !redirect.keepQuery ? `if ($request_uri ~ "^([^?]*)") {\n      ${line}\n    }` : line;
}

export function standInBody(source: string, redirect: StandIn, hosts = redirect.hosts ?? standInHosts(source)): string {
  return `server {
  listen 80;
  listen [::]:80;
  listen 443 quic;
  listen 443 ssl;
  listen [::]:443 quic;
  listen [::]:443 ssl;
  http2 on;
  http3 off;
  {{ssl_certificate_key}}
  {{ssl_certificate}}
  server_name ${hosts.join(" ")};
  {{root}}

  {{nginx_access_log}}
  {{nginx_error_log}}

  location ^~ /.well-known/acme-challenge/ {
    auth_basic off;
    allow all;
    try_files $uri =404;
  }

  location / {
    ${standInReturn(redirect)}
  }
}`;
}

export function readStandIns(paths: StandInPaths): Record<string, StandInRecord> {
  return readState<Record<string, StandInRecord>>(paths.file, paths.rootUid, () => ({}));
}

function saveStandIns(paths: StandInPaths, records: Record<string, StandInRecord>): void {
  writeState(paths.file, records, paths.rootUid);
}

/** A site user no one picks in the panel, so the site that has it is this stand-in's even before its id is recorded. */
function standInUser(domain: string): string {
  return `${panelSiteUserFor(domain).slice(0, 23).replace(/-+$/, "")}-${randomBytes(4).toString("hex")}`;
}

function failure(result: { stdout: string; stderr: string }, fallback: string): string {
  return (result.stderr || result.stdout).trim().split("\n").pop() || fallback;
}

function clpctl(paths: StandInPaths, args: string[], what: string): void {
  const result = runCommand(paths.clpctl, args, 300_000);
  if (!result.ok) throw new Error(`${what}: ${failure(result, "clpctl failed")}`);
}

function accountField(file: string, user: string, index: number): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    const fields = line.split(":");
    if (fields[0] === user) return fields[index] ?? "";
  }
  return undefined;
}

/**
 * A locked password stops FTP, which CloudPanel's ProFTPD allows whatever the
 * shell, and nologin ends SSH and SFTP sessions, which sshd starts through the
 * shell, whatever the password or key.
 */
function userLocked(accounts: StandInAccounts, user: string): boolean {
  return accountField(accounts.passwd, user, 6) === NO_LOGIN && (accountField(accounts.shadow, user, 1) ?? "").startsWith("!");
}

function lockUser(paths: StandInPaths, user: string): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(user)) throw new Error(`${user} is not a stand-in site user`);
  const result = runCommand(paths.accounts.usermod, ["--lock", "--shell", NO_LOGIN, "--", user], 60_000);
  if (!result.ok) throw new Error(`could not lock the site user ${user}: ${failure(result, "usermod failed")}`);
}

/** Locks again a stand-in's site user found unlocked, as after a password reset in CloudPanel. Returns what failed. */
export function lockStandInUsers(paths: StandInPaths, panelSite: (domain: string) => { id: number; user?: string } | undefined): string[] {
  const failed: string[] = [];
  for (const [domain, record] of Object.entries(readStandIns(paths))) {
    const site = panelSite(domain);
    if (!site || !ownsStandInSite(record, site)) continue;
    if (accountField(paths.accounts.passwd, record.siteUser, 0) === undefined || userLocked(paths.accounts, record.siteUser)) continue;
    try {
      lockUser(paths, record.siteUser);
    } catch (error) {
      failed.push(`${domain}: ${errorMessage(error)}`);
    }
  }
  return failed;
}

/** CloudPanel's own CLI, as root, with a deadline. */
export function clpctlIssue(clpctlBin: string): CertificateIssue {
  return async (domain, alternativeNames) => {
    const process = Bun.spawn(
      [clpctlBin, "lets-encrypt:install:certificate", `--domainName=${domain}`, `--subjectAlternativeName=${alternativeNames.join(",")}`],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 180_000, env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" } },
    );
    return await process.exited === 0;
  };
}

/** Stand-ins through CloudPanel's own CLI. `current` holds those whose site is still the one Redirects made. */
export function clpctlStandIns(
  paths: StandInPaths, panelSite: (domain: string) => { id: number; user?: string } | undefined, now: () => number,
): StandIns {
  const records = readStandIns(paths);
  // A creation interrupted before it recorded the site's id.
  for (const [domain, record] of Object.entries(records)) {
    const site = record.siteId === undefined ? panelSite(domain) : undefined;
    if (site && site.user === record.siteUser) {
      record.siteId = site.id;
      saveStandIns(paths, records);
    }
  }
  const ours = (domain: string, record = readStandIns(paths)[domain]) => {
    const site = panelSite(domain);
    return site !== undefined && ownsStandInSite(record, site);
  };
  const current: Record<string, StandIn> = {};
  for (const [domain, record] of Object.entries(records)) {
    if (ours(domain, record)) {
      current[domain] = {
        target: record.target, status: record.status, keepPath: record.keepPath, keepQuery: record.keepQuery,
        ...record.incomplete && { incomplete: true },
        ...record.hosts && { hosts: record.hosts },
      };
    }
  }
  const spec = (redirect: Redirect, hosts?: string[]): StandIn => ({
    target: redirect.target, status: redirect.status, keepPath: redirect.keepPath, keepQuery: redirect.keepQuery,
    hosts: hosts ?? redirect.hosts ?? standInHosts(redirect.source),
  });
  return {
    current,
    async create(redirect, hosts) {
      if (panelSite(redirect.source)) throw new Error(`CloudPanel already has a site ${redirect.source}`);
      const effectiveHosts = hosts ?? redirect.hosts ?? standInHosts(redirect.source);
      const siteUser = standInUser(redirect.source);
      const saved = readStandIns(paths);
      // Incomplete until the vhost redirects: a site whose cleanup fails is kept,
      // and a later pass has to write its vhost rather than take it as done.
      saved[redirect.source] = {
        ...spec(redirect, effectiveHosts),
        incomplete: true,
        siteUser,
        createdAt: now(),
        certificate: { attempts: 0, nextAt: now(), done: false },
      };
      saveStandIns(paths, saved);
      try {
        clpctl(paths, ["site:add:static", `--domainName=${redirect.source}`, `--siteUser=${siteUser}`,
          `--siteUserPassword=${randomBytes(24).toString("base64url")}`], `CloudPanel did not create ${redirect.source}`);
        const site = panelSite(redirect.source);
        if (site?.user !== siteUser) throw new Error(`CloudPanel does not list ${redirect.source} as the site it created`);
        const created = readStandIns(paths);
        created[redirect.source] = { ...created[redirect.source]!, siteId: site.id };
        saveStandIns(paths, created);
        lockUser(paths, siteUser);
        replaceSiteVhost(paths.vhost, redirect.source, standInBody(redirect.source, redirect, effectiveHosts));
        const done = readStandIns(paths);
        delete done[redirect.source]!.incomplete;
        saveStandIns(paths, done);
      } catch (error) {
        // Only a site with this user is deleted: another may have taken the domain meanwhile.
        if (panelSite(redirect.source)?.user === siteUser) {
          try {
            clpctl(paths, ["site:delete", `--domainName=${redirect.source}`, "--force"],
              `CloudPanel did not clean up ${redirect.source}; its stand-in record was kept`);
          } catch (cleanupError) {
            throw new Error(`${errorMessage(error)}; ${errorMessage(cleanupError)}`);
          }
        }
        const after = readStandIns(paths);
        delete after[redirect.source];
        saveStandIns(paths, after);
        throw error;
      }
    },
    async update(redirect, hosts) {
      if (!ours(redirect.source)) throw new Error(`${redirect.source} is no longer Redirects' stand-in site`);
      // Finishing a creation that failed after the site existed still needs its user locked first.
      const pending = readStandIns(paths)[redirect.source];
      if (pending?.incomplete) lockUser(paths, pending.siteUser);
      const effectiveHosts = hosts ?? redirect.hosts ?? standInHosts(redirect.source);
      replaceSiteVhost(paths.vhost, redirect.source, standInBody(redirect.source, redirect, effectiveHosts));
      const saved = readStandIns(paths);
      if (saved[redirect.source]) {
        const previousHosts = saved[redirect.source]!.hosts ?? standInHosts(redirect.source);
        const hostsChanged = previousHosts.length !== effectiveHosts.length || previousHosts.some((host, index) => host !== effectiveHosts[index]);
        saved[redirect.source] = {
          ...saved[redirect.source]!,
          ...spec(redirect, effectiveHosts),
          ...(hostsChanged ? { certificate: { attempts: 0, nextAt: now(), done: false } } : {}),
        };
        delete saved[redirect.source]!.incomplete;
      }
      saveStandIns(paths, saved);
    },
    async remove(source) {
      if (ours(source)) clpctl(paths, ["site:delete", `--domainName=${source}`, "--force"], `CloudPanel did not delete ${source}`);
      const saved = readStandIns(paths);
      delete saved[source];
      saveStandIns(paths, saved);
    },
  };
}

/**
 * Asks Let's Encrypt for each stand-in whose certificate does not yet cover
 * every effective host (whether still self-signed or missing a newly added
 * alias), when it is due. It succeeds once the domain points here, which is the
 * operator's to do, so attempts go on daily rather than stopping.
 */
export async function retryStandInCertificates(
  paths: StandInPaths,
  certificateCovers: (domain: string, hosts: string[]) => boolean | null,
  issue: CertificateIssue,
  now: number,
): Promise<void> {
  const records = readStandIns(paths);
  for (const [domain, record] of Object.entries(records)) {
    const hosts = record.hosts ?? standInHosts(domain);
    const covered = certificateCovers(domain, hosts);
    if (covered === null || record.certificate.done) continue;
    if (covered) {
      record.certificate.done = true;
    } else if (now >= record.certificate.nextAt) {
      record.certificate.attempts++;
      record.certificate.nextAt = now + CERTIFICATE_DELAYS[Math.min(record.certificate.attempts, CERTIFICATE_DELAYS.length) - 1]!;
      saveStandIns(paths, records);
      if (await issue(domain, hosts.filter((host) => host !== domain)) && certificateCovers(domain, hosts) === true) {
        record.certificate.done = true;
      }
    }
    saveStandIns(paths, records);
  }
}
