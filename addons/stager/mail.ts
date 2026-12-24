/**
 * Whether a staging copy's mail is held. A copy runs the live site's code
 * against the live site's customers, so it starts held: by SMTP Relay's Don't
 * send profile while that addon is on, else by Postfix refusing its login (see
 * lib/mail-hold.ts). Only the copy's own login is ever named, so a promote has
 * nothing to carry over.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { discardedSites, executeSmtpAction } from "../smtp/action";
import { diagnostic } from "../../lib/job-store";
import { errorMessage } from "../../lib/errors";
import { failAction } from "../../lib/action";
import { withFileLock } from "../../lib/file-lock";
import { MAIL_HOLDS_FILE, MAIL_LOCK_FILE, readCopyHolds, writeCopyHolds, type CopyHold, type MailHoldStore } from "../../lib/mail-hold";
import { withPanelDb } from "../../lib/panel-db";
import { addonConfigFile, CLI_BIN, PANEL_DB } from "../../lib/paths";
import { regularText } from "../../lib/trusted-file";

/** SMTP Relay's seeded profile that discards mail (DONT_SEND in addons/smtp/action.ts). */
const SMTP_DONT_SEND = "dont-send";
const NOT_HELD = "Mail a plugin sends over SMTP or through an API is not held";

export interface CopyMailPaths {
  panelDb: string;
  /** Present while SMTP Relay is enabled. */
  smtpConfigFile: string;
  smtpStateFile?: string;
  holdsFile: string;
  lockFile: string;
  phpRoot: string;
  rootUid: number;
  run?: MailHoldStore["run"];
}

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

const pathsFor = (paths: Partial<CopyMailPaths>): CopyMailPaths => ({
  ...DEFAULT_COPY_MAIL_PATHS,
  ...Object.fromEntries(Object.entries(paths).filter(([, value]) => value !== undefined)),
});
const storeOf = (paths: CopyMailPaths): MailHoldStore => ({ file: paths.holdsFile, rootUid: paths.rootUid, run: paths.run });
const relayOn = (paths: CopyMailPaths): boolean => existsSync(paths.smtpConfigFile);

interface PanelSite { id: number; domain: string; user: string; php: string }

function panelSites(paths: CopyMailPaths): Map<string, PanelSite> {
  return withPanelDb(paths.panelDb, (db) => new Map(db.query<PanelSite, []>(
    `SELECT s.id, s.domain_name AS domain, s.user, COALESCE(p.php_version, '') AS php
       FROM site s LEFT JOIN php_settings p ON p.site_id = s.id`,
  ).all().map((site) => [site.domain, site])));
}

const isCopy = (copy: CopyHold, site: PanelSite | undefined): boolean => site?.id === copy.id && site.user === copy.user;

/** The program PHP hands a site's mail() to when that is not Postfix's sendmail, which is all Postfix can refuse. */
function otherMailProgram(phpRoot: string, site: PanelSite): string | null {
  const last = (path: string, pattern: RegExp): string | undefined => [...(regularText(path) ?? "").matchAll(pattern)].at(-1)?.[1];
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

function recordCopy(paths: CopyMailPaths, site: PanelSite, held: boolean, refused: boolean): void {
  if (refused && site.php) {
    const program = otherMailProgram(paths.phpRoot, site);
    if (program) failAction(`PHP ${site.php}'s sendmail_path sends mail with ${program} instead of Postfix`);
  }
  const store = storeOf(paths);
  const copy: CopyHold = { id: site.id, domain: site.domain, user: site.user, held, refused };
  writeCopyHolds(store, [...readCopyHolds(store).filter((other) => other.domain !== site.domain && other.user !== site.user), copy]);
}

const locked = <T>(paths: CopyMailPaths, body: () => T): Promise<T> =>
  withFileLock(paths.lockFile, 30, "mail settings are busy", async () => body());

function requireSite(paths: CopyMailPaths, domain: string): PanelSite {
  return panelSites(paths).get(domain) ?? failAction(`no CloudPanel site for ${domain}`);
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
  try {
    if (relayOn(paths)) {
      // `assign` marks the site as decided, so SMTP's new-site pass leaves it there.
      await assign(JSON.stringify({ domains: [domain], profileId: SMTP_DONT_SEND }));
      try {
        await locked(paths, () => recordCopy(paths, requireSite(paths, domain), true, false));
      } catch (error) {
        warn(`${domain}'s mail will not stay held if SMTP Relay is disabled: ${errorMessage(error)}`);
      }
      notes.push(`SMTP Relay discards ${domain}'s mail (Don't send profile); an administrator can move it to another profile there to let it send. ${NOT_HELD}`);
    } else {
      await locked(paths, () => recordCopy(paths, requireSite(paths, domain), true, true));
      notes.push(`This server refuses ${domain}'s mail from PHP's mail() and sendmail; an administrator can let it send under Mail in Stager. ${NOT_HELD}`);
    }
    diagnostic(`[stager] ${domain}'s mail is held\n`);
  } catch (error) {
    const reason = errorMessage(error);
    warn(`${domain}'s mail could not be held: ${reason}`);
    notes.push(`${domain} may send mail to real customers, because its mail could not be held: ${reason}. An administrator can try again ${relayOn(paths) ? "in SMTP Relay, with Discard" : "under Mail in Stager"}`);
  }
}

/** Every copy that still exists: the recorded ones, and those only a clone's record names. */
export function copyMail(options: Partial<CopyMailPaths>, cloned: string[]): CopyMailView[] {
  const paths = pathsFor(options);
  const sites = panelSites(paths);
  const holds = new Map(readCopyHolds(storeOf(paths)).filter((copy) => isCopy(copy, sites.get(copy.domain))).map((copy) => [copy.domain, copy]));
  const relay = relayOn(paths);
  const discarded = relay ? discardedSites(paths.smtpStateFile, paths.rootUid) : new Set<string>();
  return [...new Set([...holds.keys(), ...cloned.filter((domain) => sites.has(domain))])].sort().map((domain) => {
    const refused = holds.get(domain)?.refused === true;
    return { domain, held: refused || discarded.has(domain), by: relay && !refused ? "smtp" : "stager" };
  });
}

export async function setCopyMail(options: Partial<CopyMailPaths>, cloned: string[], domain: string, held: boolean): Promise<void> {
  const paths = pathsFor(options);
  await locked(paths, () => {
    const copy = copyMail(paths, cloned).find((candidate) => candidate.domain === domain);
    if (!copy) failAction(`${domain} is not a staging copy Stager knows of`);
    if (copy.by === "smtp") failAction(`SMTP Relay decides where ${domain}'s mail goes; change it there`);
    recordCopy(paths, requireSite(paths, domain), held, held);
  });
}

/** Forgets deleted copies, and while SMTP Relay is off has Postfix refuse what should be held, whatever drifted. */
export async function syncCopyMail(options: Partial<CopyMailPaths>): Promise<void> {
  const paths = pathsFor(options);
  if (!existsSync(paths.holdsFile)) return;
  await locked(paths, () => {
    const sites = panelSites(paths);
    const relay = relayOn(paths);
    const store = storeOf(paths);
    writeCopyHolds(store, readCopyHolds(store).filter((copy) => isCopy(copy, sites.get(copy.domain)))
      .map((copy) => relay ? copy : { ...copy, refused: copy.held }));
  });
}
