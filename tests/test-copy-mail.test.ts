// A staging copy holds the live site's customers, so its mail starts held:
// refused by Postfix while SMTP Relay is off, discarded by SMTP Relay while it
// is on, and handed from one to the other without a moment in between.
import { afterEach, describe, expect, test } from "bun:test";
import { withFileLock } from "../lib/file-lock";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeSmtpAction, type SmtpPaths, type SmtpState } from "../addons/smtp/action";
import { copyMail, holdCloneMail, setCopyMail, syncCopyMail, type CopyMailPaths } from "../addons/stager/mail";
import { handle } from "../addons/stager/app/index";
import { jobsView, mailCard, newCloneView } from "../addons/stager/app/views";
import { tendDisabledStager } from "../cli/addon-hooks";
import { ADDONS } from "../addons/catalog";
import { appRequest } from "./app-request";
import { readCopyHolds, type CopyHold } from "../lib/mail-hold";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const COPY = "stg.example.com";
const LIVE = "example.com";
const CLONE = { domain: COPY, user: "addon-stg" };
const HELD = "!addon-stg, static:anyone";
const SETTING = "authorized_submit_users";

function box() {
  const dir = mkdtempSync(join(tmpdir(), "clp-copy-mail-"));
  dirs.push(dir);
  for (const path of ["postfix", "bin", "sbin", "php/8.4/fpm/conf.d", "php/8.4/fpm/pool.d", "php/8.4/cli/conf.d"]) mkdirSync(join(dir, path), { recursive: true });
  const panelDb = join(dir, "panel.db");
  const settings = new Map<string, string>();
  const box = { broken: false, commands: [] as string[], onSet: () => {}, failOnce: "" };
  const run = (command: string, args: string[]) => {
    box.commands.push(`${command} ${args.join(" ")}`);
    const said = (stdout: string) => ({ ok: true, stdout, stderr: "" });
    if (box.failOnce && `${command} ${args.join(" ")}` === box.failOnce) {
      box.failOnce = "";
      return { ok: false, stdout: "", stderr: "postfix: fatal" };
    }
    if (command !== "postconf") {
      if (command === "postmap") writeFileSync(`${args[0]!.slice(5)}.db`, "indexed");
      return said("");
    }
    if (box.broken) return { ok: false, stdout: "", stderr: "postconf: fatal: open /etc/postfix/main.cf" };
    if (args[0] === "-h") return said(`${settings.get(args[1]!) ?? "static:anyone"}\n`);
    if (args[0] === "-d") return said("local_login_sender_maps = static:*");
    if (args[0] === "-xh") return said("cp-stg");
    if (args[0] === "-n") return said([...settings].map(([key, value]) => `${key} = ${value}`).join("\n"));
    if (args[0] === "-X") settings.delete(args[1]!);
    if (args[0] === "-e") box.onSet();
    if (args[0] === "-e") settings.set(args[1]!.slice(0, args[1]!.indexOf("=")), args[1]!.slice(args[1]!.indexOf("=") + 1));
    return said("");
  };
  const passwd = join(dir, "passwd");
  const gid = process.getgid!();
  writeFileSync(passwd, ["live:x:2001", "addon-stg:x:2002", "other:x:2003", "root:x:0"].map((line) => `${line}:${gid}::/home:/bin/sh\n`).join(""));
  const panel = (sql: string) => { const db = new Database(panelDb); db.run(sql); db.close(); };
  panel("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, user TEXT, type TEXT DEFAULT 'php')");
  panel("CREATE TABLE php_settings (site_id INTEGER, php_version TEXT)");
  panel(`INSERT INTO site (id, domain_name, user) VALUES (1, '${LIVE}', 'live'), (2, '${COPY}', 'addon-stg')`);
  panel("INSERT INTO php_settings VALUES (1, '8.4'), (2, '8.4')");
  const rootUid = process.getuid!();
  const holdsFile = join(dir, "holds.json");
  const lockFile = join(dir, "lock", "smtp.lock");
  const phpRoot = join(dir, "php");
  const stateFile = join(dir, "smtp.json");
  const smtpPaths: Partial<SmtpPaths> = {
    panelDb, passwd, phpRoot, fpmBinDir: join(dir, "sbin"), postfixDir: join(dir, "postfix"), ruleDir: join(dir, "rules"),
    sendmailLink: join(dir, "bin", "sendmail"), stateFile, originalFile: join(dir, "original.json"), lockFile, holdsFile, runuser: "/bin/true", rootUid,
  };
  const paths: CopyMailPaths = { panelDb, rootUid, run, phpRoot, smtpConfigFile: join(dir, "smtp.conf"), smtp: smtpPaths, holdsFile, lockFile };
  const smtp = (verb: string, body?: unknown) => executeSmtpAction([verb], {
    processUid: 0, run, input: body === undefined ? undefined : JSON.stringify(body), paths: smtpPaths,
  });
  return Object.assign(box, {
    dir, paths, settings, smtp, panel, stateFile,
    holds: (): CopyHold[] => readCopyHolds({ file: holdsFile, rootUid }),
    /** Hand-edits SMTP Relay's saved policy. */
    policy: (change: (policy: { knownSiteIds: number[]; assignments: Record<string, string>; grants: Record<string, string[]>; defaultProfileId: string | null }) => void) => {
      const policy = JSON.parse(readFileSync(stateFile, "utf8"));
      change(policy);
      writeFileSync(stateFile, JSON.stringify(policy), { mode: 0o600 });
    },
    enableSmtp: async () => { writeFileSync(paths.smtpConfigFile, ""); await smtp("reconcile"); },
    disableSmtp: async () => { await smtp("deactivate"); rmSync(paths.smtpConfigFile); },
    profileOf: async (domain: string) => (await smtp("list") as SmtpState).sites.find((row) => row.domain === domain)!.profileId,
    clone: async (): Promise<string> => {
      const notes: string[] = [];
      await holdCloneMail(paths, COPY, notes, (input) => smtp("assign", JSON.parse(input)));
      return notes.join("\n");
    },
    deleteCopy: () => panel("DELETE FROM site WHERE id = 2"),
  });
}
const POSTMARK = { name: "Postmark", relay: { host: "smtp.postmarkapp.com", port: 587, username: "token", password: "x" }, sender: "{from.local}@{site}" };

describe("without SMTP Relay", () => {
  test("Postfix refuses the copy's login and nobody else's, and the job says what is not held", async () => {
    const b = box();
    const notes = await b.clone();
    expect(b.settings.get(SETTING)).toBe(HELD);
    expect(notes).toContain(`This server refuses ${COPY}'s mail`);
    expect(notes).toContain("over SMTP or through an API is not held");
    expect(notes).not.toContain("may send mail to real customers");
    // A refusal needs no PHP setting and no reload, so no other site notices.
    expect(b.commands.every((command) => command.startsWith("postconf "))).toBe(true);
    expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: true, by: "stager" }]);
  });

  test("the operator's own value is kept behind ours, and is what remains, an empty one that lets nobody send included", async () => {
    for (const [own, held] of [
      ["!www, inline:{{alice = x, y}, bob=z}, static:all", "!addon-stg, !www, inline:{{alice = x, y}, bob=z}, static:all"],
      ["", "!addon-stg"],
      ["root,,www", "!addon-stg, root,,www"],
    ] as const) {
      const b = box();
      b.settings.set(SETTING, own);
      await b.clone();
      expect(b.settings.get(SETTING)).toBe(held);
      await syncCopyMail(b.paths);
      expect(b.settings.get(SETTING)).toBe(held);
      await setCopyMail(b.paths, [], COPY, false);
      expect(b.settings.get(SETTING)).toBe(own);
    }
  });

  test("a refusal is on record before Postfix has it, so one cut short is still found", async () => {
    const b = box();
    let recorded: CopyHold[] = [];
    b.onSet = () => { recorded = b.holds(); };
    await b.clone();
    expect(recorded).toEqual([{ id: 2, domain: COPY, user: "addon-stg", refused: true }]);
  });

  test("a login that is not the copy's alone is never refused, and leaves the record readable", async () => {
    for (const user of ["Bad.User", "root", "postfix", "live"]) {
      const b = box();
      b.panel(`UPDATE site SET user = '${user}' WHERE id = 2`);
      expect(await b.clone()).toContain(`may send mail to real customers, because its mail could not be held: its site user '${user}' is not one that belongs to this copy alone`);
      expect(b.settings.has(SETTING)).toBe(false);
      writeFileSync(b.paths.smtpConfigFile, "");
      await syncCopyMail(b.paths, [{ domain: COPY, user }]);
      expect(b.holds()).toEqual([]);
    }
  });

  test("an administrator can let it send, and hold it again after its clone record is gone", async () => {
    const b = box();
    await b.clone();
    await setCopyMail(b.paths, [], COPY, false);
    expect(b.settings.has(SETTING)).toBe(false);
    await syncCopyMail(b.paths);
    expect(b.settings.has(SETTING)).toBe(false);
    expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: false, by: "stager" }]);
    await setCopyMail(b.paths, [], COPY, true);
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("a copy made before this is listed as sending and stays that way until it is held", async () => {
    const b = box();
    await syncCopyMail(b.paths, [CLONE]);
    expect(copyMail(b.paths, [CLONE, { ...CLONE, domain: "gone.example.com" }])).toEqual([{ domain: COPY, held: false, by: "stager" }]);
    expect(b.commands).toEqual([]);
    expect(existsSync(b.paths.holdsFile)).toBe(false);
    await setCopyMail(b.paths, [CLONE], COPY, true);
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("a copy let go is refused again when that cannot be put on record", async () => {
    const b = box();
    b.settings.set(SETTING, "root, live");
    await b.clone();
    b.onSet = () => chmodSync(b.dir, 0o500);
    try {
      await expect(setCopyMail(b.paths, [], COPY, false)).rejects.toThrow();
    } finally {
      chmodSync(b.dir, 0o700);
    }
    expect(b.settings.get(SETTING)).toBe("!addon-stg, root, live");
    expect(b.holds()).toMatchObject([{ domain: COPY, refused: true }]);
  });

  test("a new refusal stays when the record it is already on cannot be saved again", async () => {
    const b = box();
    b.onSet = () => chmodSync(b.dir, 0o500);
    try {
      await b.clone();
    } finally {
      chmodSync(b.dir, 0o700);
    }
    expect(b.holds()).toMatchObject([{ domain: COPY, refused: true }]);
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("a live site can never be held", async () => {
    const b = box();
    await b.clone();
    await expect(setCopyMail(b.paths, [CLONE], LIVE, true)).rejects.toThrow("is not a staging copy");
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("deleting the copy removes it, also when its domain or its login is a site again", async () => {
    for (const again of [
      "", `INSERT INTO site (id, domain_name, user) VALUES (3, '${COPY}', 'addon-stg')`,
      `INSERT INTO site (id, domain_name, user) VALUES (2, '${COPY}', 'other')`,
      "INSERT INTO site (id, domain_name, user) VALUES (3, 'new.example.com', 'addon-stg')",
    ]) {
      const b = box();
      await b.clone();
      b.deleteCopy();
      if (again) b.panel(again);
      expect(copyMail(b.paths, [])).toEqual([]);
      await syncCopyMail(b.paths);
      expect(b.settings.has(SETTING)).toBe(false);
      expect(b.holds()).toEqual([]);
    }
  });

  test("a new site at an old clone's domain is not a staging copy", async () => {
    const b = box();
    b.panel("UPDATE site SET user = 'other' WHERE id = 2");
    expect(copyMail(b.paths, [CLONE])).toEqual([]);
    await b.enableSmtp();
    await syncCopyMail(b.paths, [CLONE]);
    expect(existsSync(b.paths.holdsFile)).toBe(false);
  });

  test("a panel that lists no site at all is not taken for every copy having been deleted", async () => {
    const b = box();
    await b.clone();
    b.panel("DELETE FROM site");
    await syncCopyMail(b.paths);
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("a deleted copy is forgotten when CloudPanel's sites change, and with Stager disabled", async () => {
    expect(ADDONS.stager!.newSites).toBeDefined();
    let synced = 0;
    await tendDisabledStager([ADDONS.stager!], async () => { synced++; });
    expect(synced).toBe(0);
    await tendDisabledStager([ADDONS.smtp!], async () => { synced++; });
    await tendDisabledStager([], async () => { synced++; });
    expect(synced).toBe(2);
  });

  test("a setting somebody took out is put back", async () => {
    const b = box();
    await b.clone();
    b.settings.delete(SETTING);
    await syncCopyMail(b.paths);
    expect(b.settings.get(SETTING)).toBe(HELD);
  });
});

describe("a hold that fails", () => {
  test("leaves the clone standing, says the copy may send, and records nothing", async () => {
    const b = box();
    b.broken = true;
    const notes = await b.clone();
    expect(notes).toContain(`${COPY} may send mail to real customers`);
    expect(notes).toContain("open /etc/postfix/main.cf");
    expect(copyMail(b.paths, [CLONE])).toEqual([{ domain: COPY, held: false, by: "stager" }]);
  });

  test("is what a sendmail_path that goes around Postfix counts as", async () => {
    for (const [file, line] of [
      ["fpm/php.ini", 'sendmail_path = "/usr/bin/msmtp -t"'],
      ["cli/conf.d/50-mail.ini", "sendmail_path=/usr/bin/msmtp -t"],
      [`fpm/pool.d/${COPY}.conf`, "php_admin_value[sendmail_path] = /usr/bin/msmtp -t"],
    ] as const) {
      const b = box();
      writeFileSync(join(b.paths.phpRoot, "8.4", file), `${line}\n`);
      expect(await b.clone()).toContain("may send mail to real customers, because its mail could not be held: PHP 8.4's sendmail_path sends mail with /usr/bin/msmtp");
      expect(b.settings.has(SETTING)).toBe(false);
    }
    // What phpenmod makes of a file in mods-available.
    const linked = box();
    mkdirSync(join(linked.paths.phpRoot, "8.4/mods-available"));
    writeFileSync(join(linked.paths.phpRoot, "8.4/mods-available/mail.ini"), "sendmail_path = /usr/bin/msmtp -t\n");
    symlinkSync(join(linked.paths.phpRoot, "8.4/mods-available/mail.ini"), join(linked.paths.phpRoot, "8.4/fpm/conf.d/20-mail.ini"));
    expect(await linked.clone()).toContain("sends mail with /usr/bin/msmtp");
    expect(linked.settings.has(SETTING)).toBe(false);
    const b = box();
    writeFileSync(join(b.paths.phpRoot, "8.4/fpm/php.ini"), ";sendmail_path = /usr/bin/msmtp\nsendmail_path = /usr/sbin/sendmail -t -i\n");
    await b.clone();
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("in SMTP Relay leaves Postfix refusing the copy, and is a note where that failed too", async () => {
    const b = box();
    writeFileSync(b.paths.smtpConfigFile, "");
    const kept: string[] = [];
    await holdCloneMail(b.paths, COPY, kept, async () => { throw new Error("no such profile: dont-send"); });
    expect(kept).toEqual([expect.stringContaining(`This server refuses ${COPY}'s mail`)]);
    expect(b.settings.get(SETTING)).toBe(HELD);
    expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: true, by: "stager" }]);

    b.deleteCopy();
    b.panel(`INSERT INTO site (id, domain_name, user) VALUES (3, '${COPY}', 'live')`);
    const notes: string[] = [];
    await holdCloneMail(b.paths, COPY, notes, async () => { throw new Error("no such profile: dont-send"); });
    expect(notes.join("\n")).toContain("may send mail to real customers, because its mail could not be held: no such profile: dont-send");
  });
});

describe("with SMTP Relay", () => {
  test("a new copy goes to Don't send, and its page decides from there", async () => {
    const b = box();
    await b.enableSmtp();
    expect(await b.clone()).toContain(`SMTP Relay discards ${COPY}'s mail`);
    expect(await b.profileOf(COPY)).toBe("dont-send");
    expect(b.settings.has(SETTING)).toBe(false);
    expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: true, by: "smtp" }]);
    await expect(setCopyMail(b.paths, [], COPY, false)).rejects.toThrow("SMTP Relay decides");
    await b.smtp("assign", { domains: [COPY], profileId: null });
    expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: false, by: "smtp" }]);
  });

  test("enabled later, it takes a held copy into Don't send rather than the default for new sites", async () => {
    const b = box();
    await b.enableSmtp();
    await b.smtp("save-profile", POSTMARK);
    await b.smtp("set-default", { profileId: "postmark" });
    await b.disableSmtp();
    // Known since the default was set, so only a site made afterwards is new.
    b.policy((policy) => { policy.knownSiteIds = [1]; });
    await b.clone();
    expect(b.settings.get(SETTING)).toBe(HELD);
    await b.enableSmtp();
    expect(await b.profileOf(COPY)).toBe("dont-send");
    expect(b.settings.has(SETTING)).toBe(false);

    // What an administrator then chooses stands, through a repair and with SMTP Relay off again.
    await b.smtp("assign", { domains: [COPY], profileId: "postmark" });
    await b.smtp("reconcile");
    await syncCopyMail(b.paths);
    expect(await b.profileOf(COPY)).toBe("postmark");
    await b.disableSmtp();
    expect(b.settings.has(SETTING)).toBe(false);
    expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: false, by: "stager" }]);
  });

  test("the first change made there counts when the takeover itself had failed", async () => {
    const b = box();
    await b.clone();
    writeFileSync(b.paths.smtpConfigFile, "");
    expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: true, by: "stager" }]);
    await b.smtp("save-profile", POSTMARK);
    expect(await b.profileOf(COPY)).toBe("dont-send");
    await b.smtp("assign", { domains: [COPY], profileId: "postmark" });
    expect(b.settings.has(SETTING)).toBe(false);
    await b.smtp("reconcile");
    expect(await b.profileOf(COPY)).toBe("postmark");
  });

  test("disabled again, Postfix refuses the copies it was discarding before it lets go of them", async () => {
    for (const unreadable of [false, true]) {
      const b = box();
      await b.enableSmtp();
      await b.clone();
      if (unreadable) writeFileSync(b.stateFile, "{not json");
      b.commands.length = 0;
      await b.disableSmtp();
      expect(b.settings.get(SETTING)).toBe(HELD);
      const at = (text: string) => b.commands.findIndex((command) => command.includes(text));
      expect(at(SETTING)).toBeLessThan(at("postconf -X local_login_sender_maps"));
    }
  });

  test("being in Discard decides when it is disabled, whatever was chosen for the copy before", async () => {
    const b = box();
    await b.clone();
    await setCopyMail(b.paths, [], COPY, false);
    await b.enableSmtp();
    await b.smtp("assign", { domains: [COPY], profileId: "dont-send" });
    await b.disableSmtp();
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("a clone in Discard that was never on record is held when it is disabled; the live site beside it is not", async () => {
    const b = box();
    await b.enableSmtp();
    await b.smtp("assign", { domains: [LIVE, COPY], profileId: "dont-send" });
    await syncCopyMail(b.paths, [CLONE]);
    expect(b.settings.has(SETTING)).toBe(false);
    await b.disableSmtp();
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("a copy let go while it is off stays so when it is enabled again, and one still held does too", async () => {
    for (const held of [false, true]) {
      const b = box();
      await b.enableSmtp();
      await b.smtp("save-profile", POSTMARK);
      await b.smtp("set-default", { profileId: "postmark" });
      await b.clone();
      await b.disableSmtp();
      if (!held) await setCopyMail(b.paths, [], COPY, false);
      await b.enableSmtp();
      expect(await b.profileOf(COPY)).toBe(held ? "dont-send" : null);
      expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held, by: "smtp" }]);
    }
  });

  test("a copy deleted meanwhile is not refused when it is disabled", async () => {
    const b = box();
    await b.enableSmtp();
    await b.clone();
    b.deleteCopy();
    await b.disableSmtp();
    expect(b.settings.has(SETTING)).toBe(false);
  });

  test("a site made again at a held copy's domain is not taken for the copy", async () => {
    const b = box();
    await b.clone();
    b.deleteCopy();
    b.panel(`INSERT INTO site (id, domain_name, user) VALUES (3, '${COPY}', 'addon-stg')`);
    await b.enableSmtp();
    expect(await b.profileOf(COPY)).toBeNull();
  });

  test("a copy it cannot route is not called held on its account, and keeps Postfix's refusal if it has one", async () => {
    for (const refused of [true, false]) {
      const b = box();
      await b.enableSmtp();
      await b.smtp("save-profile", POSTMARK);
      await b.smtp("assign", { domains: [LIVE], profileId: "postmark" });
      await b.disableSmtp();
      if (refused) await b.clone();
      b.policy((policy) => {
        policy.grants[LIVE] = [COPY];
        if (!refused) policy.assignments[COPY] = "dont-send";
      });
      await b.enableSmtp();
      expect((await b.smtp("list") as SmtpState).sites.find((site) => site.domain === COPY)!.blocked).toContain(LIVE);
      expect(b.settings.get(SETTING)).toBe(refused ? HELD : undefined);
      expect(copyMail(b.paths, [CLONE])).toEqual([{ domain: COPY, held: refused, by: refused ? "stager" : "smtp" }]);
    }
  });

  test("a copy whose place in Discard would take a live site's relay from it stays out, refused by Postfix", async () => {
    for (const before of [null, "postmark"]) {
      const b = box();
      // Ahead of the live site by name, so its claim on the shared sender would come first.
      b.panel("UPDATE site SET domain_name = 'zzz.example.com' WHERE id = 1");
      await b.enableSmtp();
      await b.smtp("save-profile", POSTMARK);
      await b.smtp("assign", { domains: ["zzz.example.com"], profileId: "postmark" });
      // From before the copy was made; with it there, the grant is refused.
      b.policy((policy) => { policy.grants["zzz.example.com"] = [COPY]; });
      if (before) await b.smtp("assign", { domains: [COPY], profileId: before });
      await b.disableSmtp();
      await b.clone();
      await b.enableSmtp();
      const live = async () => { const site = (await b.smtp("list") as SmtpState).sites.find((row) => row.domain === "zzz.example.com")!; return [site.profileId, site.blocked]; };
      expect(await live()).toEqual(["postmark", null]);
      expect(b.settings.get(SETTING)).toBe(HELD);
      expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: true, by: "stager" }]);

      // Through repairs and other changes too, until an administrator lets it send, in either addon.
      await b.smtp("reconcile");
      await b.smtp("set-default", { profileId: "postmark" });
      expect(b.settings.get(SETTING)).toBe(HELD);
      if (before) await setCopyMail(b.paths, [], COPY, false);
      else await b.smtp("assign", { domains: [COPY], profileId: null });
      expect(b.settings.has(SETTING)).toBe(false);
      expect(await live()).toEqual(["postmark", null]);
    }
  });

  test("a new clone it cannot take is held by Postfix, and its note says so", async () => {
    const b = box();
    b.panel("UPDATE site SET domain_name = 'zzz.example.com' WHERE id = 1");
    await b.enableSmtp();
    await b.smtp("save-profile", POSTMARK);
    await b.smtp("assign", { domains: ["zzz.example.com"], profileId: "postmark" });
    b.policy((policy) => { policy.grants["zzz.example.com"] = [COPY]; });
    expect(await b.clone()).toContain(`This server refuses ${COPY}'s mail`);
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("a copy let go before SMTP Relay first saw it is no new site for the default profile", async () => {
    const b = box();
    await b.enableSmtp();
    await b.smtp("set-default", { profileId: "dont-send" });
    await b.disableSmtp();
    b.policy((policy) => { policy.knownSiteIds = [1]; });
    await b.clone();
    await setCopyMail(b.paths, [], COPY, false);
    await b.enableSmtp();
    expect(await b.profileOf(COPY)).toBeNull();
    expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: false, by: "smtp" }]);
  });

  test("disabled while a clone waits for it, Postfix refuses the copy instead", async () => {
    const b = box();
    await b.enableSmtp();
    await holdCloneMail(b.paths, COPY, [], async () => { await b.disableSmtp(); });
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("enabled while a clone waits for the mail lock, it takes the copy into Don't send", async () => {
    const b = box();
    let clone: Promise<string>;
    // Enabling saves the config file first and takes the copies over later.
    await withFileLock(b.paths.lockFile, 5, "busy", async () => {
      clone = b.clone();
      await Bun.sleep(20);
      writeFileSync(b.paths.smtpConfigFile, "");
    });
    await clone!;
    await b.smtp("reconcile");
    expect(await b.profileOf(COPY)).toBe("dont-send");
    expect(copyMail(b.paths, [])).toEqual([{ domain: COPY, held: true, by: "smtp" }]);
  });

  test("enabled just before a clone's copy is refused, it takes over a copy its own pass was too early for", async () => {
    const b = box();
    b.onSet = () => { b.onSet = () => {}; writeFileSync(b.paths.smtpConfigFile, ""); };
    await b.clone();
    expect(await b.profileOf(COPY)).toBe("dont-send");
  });

  test("disabled around a clone's assignment, Postfix refuses the copy, whichever came first", async () => {
    for (const first of ["assign", "deactivate"]) {
      const b = box();
      await b.enableSmtp();
      const notes: string[] = [];
      // Disabling hands the copies back first and removes the config file last.
      await holdCloneMail(b.paths, COPY, notes, async (input) => {
        if (first === "deactivate") await b.smtp("deactivate");
        await b.smtp("assign", JSON.parse(input));
        if (first === "assign") await b.smtp("deactivate");
        else rmSync(b.paths.smtpConfigFile);
      });
      rmSync(b.paths.smtpConfigFile, { force: true });
      expect(b.settings.get(SETTING), first).toBe(HELD);
      expect(copyMail(b.paths, []), first).toEqual([{ domain: COPY, held: true, by: "stager" }]);
      expect(notes, first).toEqual([expect.stringContaining(`This server refuses ${COPY}'s mail`)]);
    }
  });

  test("a failed takeover leaves Postfix refusing the copy", async () => {
    const b = box();
    await b.clone();
    b.settings.set("transport_maps", "hash:/etc/postfix/transport");
    await expect(b.enableSmtp()).rejects.toThrow("transport_maps");
    await syncCopyMail(b.paths);
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("a takeover that fails halfway goes back to the policy that was saved", async () => {
    const b = box();
    await b.clone();
    b.failOnce = "postfix check";
    await expect(b.enableSmtp()).rejects.toThrow("postfix: fatal");
    expect([...b.settings]).toEqual([[SETTING, HELD]]);
  });
});

describe("the page", () => {
  test("only an administrator can change a copy's mail", async () => {
    const response = await handle(appRequest("/api/mail", "POST", { domain: COPY, held: false }), "/api/mail", null, null,
      { user: "someone", roles: ["ROLE_SITE_MANAGER"], accessLevel: "write" } as never);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: "administrator role required" });
  });

  test("asks the action to hold for Hold mail, and not to for Let it send", () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-copy-mail-page-"));
    dirs.push(dir);
    writeFileSync(join(dir, "action"), `#!/bin/sh\necho "$*" >> '${dir}/calls'\necho '{"ok":true,"data":{"copies":[]}}'\n`, { mode: 0o755 });
    const script = `
      const { stagerService } = await import("./addons/stager/app/service.ts");
      for (const held of [true, false]) await stagerService.setCopyMail("${COPY}", held);
    `;
    Bun.spawnSync([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { ...process.env, CLP_ADDONS_ACTION_TEST_BIN: join(dir, "action") } });
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    expect(calls.map((call) => /set-mail --domain (\S+) --hold (\S+)/.exec(call)?.slice(1))).toEqual([[COPY, "yes"], [COPY, "no"]]);
  });

  test("letting a copy send says so only when nothing else holds it, and keeps the button to come back to", async () => {
    const script = readFileSync(join(import.meta.dir, "../addons/stager/app/views.client.js"), "utf8");
    const source = /async function setCopyMail[\s\S]*?\n}\n/.exec(script)![0];
    const said = async (buttons: { dataset: { domain: string } }[]) => {
      const notices: string[] = [];
      await new Function("confirmAction", "busy", "sendJson", "repaintView", "notify", "CLP_ROOT", `${source} return setCopyMail;`)(
        async () => true, () => {}, async () => ({ html: "" }), () => {}, (text: string) => notices.push(text), { getElementById: () => ({ querySelectorAll: () => buttons }) },
      )({ dataset: { domain: COPY, hold: "no" } });
      return notices;
    };
    expect(await said([{ dataset: { domain: COPY } }])).toEqual([`${COPY} can send mail`]);
    expect(await said([{ dataset: { domain: LIVE } }])).toEqual([`Stager no longer holds ${COPY}'s mail; SMTP Relay decides where it goes`]);
    for (const held of [true, false]) expect(mailCard([{ domain: COPY, held, by: "stager" }])).toContain(`id="stager-mail-${COPY}"`);
  });

  test("lists the copies' mail, with the way to change each, and escapes", () => {
    const html = jobsView([], 0, [], "", [
      { domain: "a.test", held: true, by: "stager" }, { domain: "<b>", held: false, by: "stager" }, { domain: "c.test", held: true, by: "smtp" },
    ]);
    expect(html).toContain('data-domain="a.test" data-hold="no"');
    expect(html).toContain('data-domain="&lt;b&gt;" data-hold="yes"');
    expect(html).toContain('href="/addons/smtp/">Change in SMTP Relay');
    expect(jobsView([], 0, [], "", [])).not.toContain("section-shell");
    expect(jobsView([], 0, [], "", [])).not.toContain("could not be read");
    expect(jobsView([], 0, [], "", null)).toContain("Which staging copies can send mail could not be read.");
  });

  test("the clone form says what is held and what is not", () => {
    const html = newCloneView({ domain: LIVE, siteType: "php", siteUser: "live", phpVersion: "8.4", application: "WordPress", databases: 1 }, []);
    expect(html).toContain('href="/addons/stager/new" data-list-back="' + LIVE + '">Back');
    expect(newCloneView({ domain: LIVE, siteType: "php", siteUser: "live", phpVersion: "8.4", application: "WordPress", databases: 1 }, [], undefined, false)).not.toContain("data-list-back");
    expect(html).toContain("sendmail is held, but mail a plugin sends over SMTP or through an API still goes out.");
  });
});
