/**
 * Whether a staging copy's mail is held. A copy runs the live site's code
 * against the live site's customers, so it starts held: by SMTP Relay's Don't
 * send profile while that addon is on, else by Postfix refusing its login (see
 * lib/mail-hold.ts). Only the copy's own login is ever named, so a promote has
 * nothing to carry over.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { discardedSites, executeSmtpAction, type SmtpPaths } from "../smtp/action";
import { diagnostic } from "../../lib/job-store";
import { errorMessage } from "../../lib/errors";
import { failAction } from "../../lib/action";
import { withFileLock } from "../../lib/file-lock";
import { MAIL_HOLDS_FILE, MAIL_LOCK_FILE, readCopyHolds, writeCopyHolds, type CopyHold, type MailHoldStore } from "../../lib/mail-hold";
import { withPanelDb } from "../../lib/panel-db";
import { addonConfigFile, CLI_BIN, PANEL_DB } from "../../lib/paths";
import { SITE_USER_RE, TRUSTED_LOGINS } from "../../lib/site-accounts";

/** SMTP Relay's seeded profile that discards mail (DONT_SEND in addons/smtp/action.ts). */
const SMTP_DONT_SEND = "dont-send";
const NOT_HELD = "Mail a plugin sends over SMTP or through an API is not held";

export interface CopyMailPaths {
  panelDb: string;
  /** Present while SMTP Relay is enabled. */
  smtpConfigFile: string;
  /** Where SMTP Relay keeps things, for tests. */
  smtp?: Partial<SmtpPaths>;
  holdsFile: string;
  lockFile: string;
  phpRoot: string;
  rootUid: number;
  run?: MailHoldStore["run"];
}

/** A finished clone's record: the site it made, by domain and login. */
export interface FinishedClone { domain: string; user: string }

export interface CopyMailView {
  domain: string;
  held: boolean;
  /** Which addon's page changes it. */
  by: "stager" | "smtp";
}

const DEFAULT_COPY_MAIL_PATHS: CopyMailPaths = {
  panelDb: PANEL_DB,
  smtpConfigFile: addonConfigFile("smtp"),
  holdsFile: MAIL_HOLDS_FILE,
  lockFile: MAIL_LOCK_FILE,
  phpRoot: "/etc/php",
  rootUid: 0,
};

const pathsFor = (paths: Partial<CopyMailPaths>): CopyMailPaths => ({ ...DEFAULT_COPY_MAIL_PATHS, ...paths });
const storeOf = (paths: CopyMailPaths): MailHoldStore => ({ file: paths.holdsFile, rootUid: paths.rootUid, run: paths.run });
const relayOn = (paths: CopyMailPaths): boolean => existsSync(paths.smtpConfigFile);

interface PanelSite { id: number; domain: string; user: string; php: string }
type Sites = Map<string, PanelSite>;

function panelSites(paths: CopyMailPaths): Sites {
  return withPanelDb(paths.panelDb, (db) => new Map(db.query<PanelSite, []>(
    `SELECT s.id, s.domain_name AS domain, s.user, COALESCE(p.php_version, '') AS php
       FROM site s LEFT JOIN php_settings p ON p.site_id = s.id`,
  ).all().map((site) => [site.domain, site])));
}

const isCopy = (copy: CopyHold, site: PanelSite | undefined): boolean => site?.id === copy.id && site.user === copy.user;

/** A site made at the domain since has a login of its own. */
const isClone = (clone: FinishedClone, sites: Sites): boolean => sites.get(clone.domain)?.user === clone.user;

/** The program PHP hands a site's mail() to when that is not Postfix's sendmail, which is all Postfix can refuse. */
function otherMailProgram(phpRoot: string, site: PanelSite): string | null {
  const last = (path: string, pattern: RegExp): string | undefined => {
    let text = "";
    // Through links, which is what phpenmod puts in conf.d. Only root writes in these folders.
    try { text = readFileSync(path, "utf8"); } catch { /* not there */ }
    return [...text.matchAll(pattern)].at(-1)?.[1];
  };
  for (const sapi of ["fpm", "cli"]) {
    const dir = join(phpRoot, site.php, sapi);
    let ini: string[] = [];
    try { ini = readdirSync(join(dir, "conf.d")).filter((name) => name.endsWith(".ini")).sort(); } catch { /* not installed */ }
    let value = "";
    for (const path of [join(dir, "php.ini"), ...ini.map((name) => join(dir, "conf.d", name))]) {
      value = last(path, /^[ \t]*sendmail_path[ \t]*=[ \t]*(.*)$/gm) ?? value;
    }
    if (sapi === "fpm") value = last(join(dir, "pool.d", `${site.domain}.conf`), /^[ \t]*php_(?:admin_)?value\[sendmail_path\][ \t]*=[ \t]*(.*)$/gm) ?? value;
    const program = /^["']?([^\s"';]*)/.exec(value)![1]!;
    if (program && program !== CLI_BIN && !/(?:^|\/)sendmail$/.test(program)) return program;
  }
  return null;
}

/** Whether refusing this site's login refuses this site and nothing else. */
const ownLogin = (sites: Sites, { domain, user }: PanelSite): boolean => SITE_USER_RE.test(user) && !TRUSTED_LOGINS.includes(user) &&
  ![...sites.values()].some((other) => other.user === user && other.domain !== domain);

const locked = <T>(paths: CopyMailPaths, body: () => T): Promise<T> =>
  withFileLock(paths.lockFile, 30, "mail settings are busy", async () => body());

/** Puts the copy on record and has Postfix refuse its login. */
function refuseCopy(paths: CopyMailPaths, domain: string): void {
  const sites = panelSites(paths);
  const site = sites.get(domain) ?? failAction(`no CloudPanel site for ${domain}`);
  if (!ownLogin(sites, site)) failAction(`its site user '${site.user}' is not one that belongs to this copy alone`);
  const program = site.php ? otherMailProgram(paths.phpRoot, site) : null;
  if (program) failAction(`PHP ${site.php}'s sendmail_path sends mail with ${program} instead of Postfix`);
  const store = storeOf(paths);
  writeCopyHolds(store, [
    ...readCopyHolds(store).filter((other) => other.domain !== domain && other.user !== site.user),
    { id: site.id, domain, user: site.user, refused: true },
  ]);
}

/** Holds a new copy's mail. A failure never fails the clone; it becomes a note. */
export async function holdCloneMail(
  options: Partial<CopyMailPaths>,
  domain: string,
  notes: string[],
  assign: (input: string) => Promise<unknown> = (input) => executeSmtpAction(["assign"], { input }),
): Promise<void> {
  const paths = pathsFor(options);
  const warn = (line: string) => diagnostic(`[stager] WARN: ${line}\n`);
  const refuse = () => locked(paths, () => refuseCopy(paths, domain));
  try {
    // First, whatever SMTP Relay is doing: its config file is there before it takes
    // copies over and until after it hands them back, so it does not say which of the
    // two is done. Only a copy on record as refused is found by both.
    let failure: string | null = null;
    try {
      await refuse();
    } catch (error) {
      if (!relayOn(paths)) throw error;
      failure = errorMessage(error);
    }
    if (relayOn(paths)) {
      try {
        // Lifts the refusal, and marks the site as decided, so SMTP's new-site pass leaves it there.
        await assign(JSON.stringify({ domains: [domain], profileId: SMTP_DONT_SEND }));
      } catch (error) {
        if (failure) throw error;
        warn(`SMTP Relay did not take ${domain} over, so Postfix goes on refusing its mail: ${errorMessage(error)}`);
      }
      // Handed back before that, it was given to an addon that is off by now.
      if (!relayOn(paths)) await refuse();
      else if (failure) warn(`${domain} is not on record yet, so its mail is held only while SMTP Relay is on: ${failure}`);
    }
    const refused = readCopyHolds(storeOf(paths)).some((copy) => copy.domain === domain && copy.refused);
    notes.push(refused
      ? `This server refuses ${domain}'s mail from PHP's mail() and sendmail; an administrator can let it send under Mail in Stager. ${NOT_HELD}`
      : `SMTP Relay discards ${domain}'s mail (Don't send profile); an administrator can move it to another profile there to let it send. ${NOT_HELD}`);
    diagnostic(`[stager] ${domain}'s mail is held\n`);
  } catch (error) {
    const reason = errorMessage(error);
    warn(`${domain}'s mail could not be held: ${reason}`);
    notes.push(`${domain} may send mail to real customers, because its mail could not be held: ${reason}. An administrator can try again ${relayOn(paths) ? "in SMTP Relay, with Discard" : "under Mail in Stager"}`);
  }
}

/** Every copy that still exists: the recorded ones, and those only a clone's record names. */
export function copyMail(options: Partial<CopyMailPaths>, clones: FinishedClone[]): CopyMailView[] {
  const paths = pathsFor(options);
  const sites = panelSites(paths);
  const holds = new Map(readCopyHolds(storeOf(paths)).filter((copy) => isCopy(copy, sites.get(copy.domain))).map((copy) => [copy.domain, copy]));
  const relay = relayOn(paths);
  const discarded = relay ? discardedSites({ panelDb: paths.panelDb, ...paths.smtp }) : new Set<string>();
  return [...new Set([...holds.keys(), ...clones.filter((clone) => isClone(clone, sites)).map((clone) => clone.domain)])].sort().map((domain) => {
    const refused = holds.get(domain)?.refused === true;
    return { domain, held: refused || discarded.has(domain), by: relay && !refused ? "smtp" : "stager" };
  });
}

export async function setCopyMail(options: Partial<CopyMailPaths>, clones: FinishedClone[], domain: string, held: boolean): Promise<void> {
  const paths = pathsFor(options);
  await locked(paths, () => {
    const copy = copyMail(paths, clones).find((candidate) => candidate.domain === domain);
    if (!copy) failAction(`${domain} is not a staging copy Stager knows of`);
    if (copy.by === "smtp") failAction(`SMTP Relay decides where ${domain}'s mail goes; change it there`);
    const store = storeOf(paths);
    if (held) refuseCopy(paths, domain);
    else writeCopyHolds(store, readCopyHolds(store).map((other) => other.domain === domain ? { ...other, refused: false } : other));
  });
}

/**
 * Forgets deleted copies and puts back a refusal somebody took out. While SMTP
 * Relay is on, the clones that are not on record are added, so that disabling
 * it knows which of the sites it discards are copies.
 */
export async function syncCopyMail(options: Partial<CopyMailPaths>, clones: FinishedClone[] = []): Promise<void> {
  const paths = pathsFor(options);
  if (!existsSync(paths.holdsFile) && !(clones.length && relayOn(paths))) return;
  await locked(paths, () => {
    const sites = panelSites(paths);
    // A half-restored panel must not read as every copy having been deleted.
    if (!sites.size) return;
    const store = storeOf(paths);
    const copies = readCopyHolds(store).filter((copy) => isCopy(copy, sites.get(copy.domain)));
    for (const clone of relayOn(paths) ? clones : []) {
      const site = sites.get(clone.domain);
      if (!site || !isClone(clone, sites) || !ownLogin(sites, site) || copies.some((copy) => copy.domain === site.domain)) continue;
      copies.push({ id: site.id, domain: site.domain, user: site.user, refused: false });
    }
    writeCopyHolds(store, copies);
  });
}
