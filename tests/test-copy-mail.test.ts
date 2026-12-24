// A staging copy holds the live site's customers, so its mail starts held:
// refused by Postfix while SMTP Relay is off, discarded by SMTP Relay while it
// is on, and handed from one to the other without a moment in between.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeSmtpAction, type SmtpSiteRow, type SmtpState } from "../addons/smtp/action";
import { copyMail, holdCloneMail, setCopyMail, syncCopyMail, type CopyMailPaths } from "../addons/stager/mail";
import { handle } from "../addons/stager/app/index";
import { jobsView, newCloneView } from "../addons/stager/app/views";
import { runStagerAction } from "../addons/stager/action";
import { readCopyHolds } from "../lib/mail-hold";
import { stdio } from "../lib/stdio";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const COPY = "stg.example.com";
const LIVE = "example.com";
const HELD = "!addon-stg, static:anyone";
const SETTING = "authorized_submit_users";

function box() {
  const dir = mkdtempSync(join(tmpdir(), "clp-copy-mail-"));
  dirs.push(dir);
  for (const path of ["postfix", "bin", "sbin", "php/8.4/fpm/conf.d", "php/8.4/fpm/pool.d", "php/8.4/cli/conf.d"]) mkdirSync(join(dir, path), { recursive: true });
  const panelDb = join(dir, "panel.db");
  const settings = new Map<string, string>();
  const box = { broken: false, commands: [] as string[] };
  const run = (command: string, args: string[]) => {
    box.commands.push(`${command} ${args.join(" ")}`);
    const said = (stdout: string) => ({ ok: true, stdout, stderr: "" });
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
    if (args[0] === "-e") settings.set(args[1]!.slice(0, args[1]!.indexOf("=")), args[1]!.slice(args[1]!.indexOf("=") + 1));
    return said("");
  };
  const db = new Database(panelDb);
  db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, user TEXT)");
  db.run("CREATE TABLE php_settings (site_id INTEGER, php_version TEXT)");
  db.run(`INSERT INTO site VALUES (1, '${LIVE}', 'live'), (2, '${COPY}', 'addon-stg')`);
  db.run("INSERT INTO php_settings VALUES (1, '8.4'), (2, '8.4')");
  db.close();
  const rootUid = process.getuid!();
  const paths: CopyMailPaths = {
    panelDb, rootUid, run, phpRoot: join(dir, "php"), smtpConfigFile: join(dir, "smtp.conf"), smtpStateFile: join(dir, "smtp.json"),
    holdsFile: join(dir, "holds.json"), lockFile: join(dir, "lock", "smtp.lock"),
  };
  const gid = process.getgid!();
  const site = (id: number, domain: string, user: string): SmtpSiteRow => ({ id, domain, user, uid: 2000 + id, gid, type: "php", phpVersion: "8.4" });
  const smtp = (verb: string, body?: unknown) => executeSmtpAction([verb], {
    processUid: 0, run, input: body === undefined ? undefined : JSON.stringify(body),
    sites: [site(1, LIVE, "live"), site(2, COPY, "addon-stg")],
    paths: {
      phpRoot: paths.phpRoot, fpmBinDir: join(dir, "sbin"), postfixDir: join(dir, "postfix"), ruleDir: join(dir, "rules"),
      sendmailLink: join(dir, "bin", "sendmail"), stateFile: paths.smtpStateFile!, originalFile: join(dir, "original.json"),
      lockFile: paths.lockFile, holdsFile: paths.holdsFile, runuser: "/bin/true", rootUid,
    },
  });
  return Object.assign(box, {
    dir, paths, settings, smtp,
    enableSmtp: async () => { writeFileSync(paths.smtpConfigFile, ""); await smtp("reconcile"); },
    disableSmtp: async () => { await smtp("deactivate"); rmSync(paths.smtpConfigFile); },
    profileOf: async (domain: string) => (await smtp("list") as SmtpState).sites.find((row) => row.domain === domain)!.profileId,
    clone: async (): Promise<string> => {
      const notes: string[] = [];
      await holdCloneMail(paths, COPY, notes, (input) => smtp("assign", JSON.parse(input)));
      return notes.join("\n");
    },
    deleteCopy: (again = "") => {
      const panel = new Database(panelDb);
      panel.run("DELETE FROM site WHERE id = 2");
      if (again) panel.run(again);
      panel.close();
    },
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

  test("the operator's own value is kept behind ours, and is what remains", async () => {
    const b = box();
    const own = "!www, inline:{{alice = x, y}, bob=z}, static:all";
    b.settings.set(SETTING, own);
    await b.clone();
    expect(b.settings.get(SETTING)).toBe(`!addon-stg, ${own}`);
    await setCopyMail(b.paths, [], COPY, false);
    expect(b.settings.get(SETTING)).toBe(own);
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
    await syncCopyMail(b.paths);
    expect(copyMail(b.paths, [COPY, "gone.example.com"])).toEqual([{ domain: COPY, held: false, by: "stager" }]);
    expect(b.commands).toEqual([]);
    expect(existsSync(b.paths.holdsFile)).toBe(false);
    await setCopyMail(b.paths, [COPY], COPY, true);
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("a live site can never be held", async () => {
    const b = box();
    await b.clone();
    await expect(setCopyMail(b.paths, [COPY], LIVE, true)).rejects.toThrow("is not a staging copy");
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("deleting the copy removes it, also when the domain is a site again", async () => {
    for (const again of ["", `INSERT INTO site VALUES (3, '${COPY}', 'addon-stg')`]) {
      const b = box();
      await b.clone();
      b.deleteCopy(again);
      expect(copyMail(b.paths, [])).toEqual([]);
      await syncCopyMail(b.paths);
      expect(b.settings.has(SETTING)).toBe(false);
      expect(readCopyHolds({ file: b.paths.holdsFile, rootUid: b.paths.rootUid })).toEqual([]);
    }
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
    expect(copyMail(b.paths, [COPY])).toEqual([{ domain: COPY, held: false, by: "stager" }]);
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
    const b = box();
    writeFileSync(join(b.paths.phpRoot, "8.4/fpm/php.ini"), ";sendmail_path = /usr/bin/msmtp\nsendmail_path = /usr/sbin/sendmail -t -i\n");
    await b.clone();
    expect(b.settings.get(SETTING)).toBe(HELD);
  });

  test("in SMTP Relay is a note too", async () => {
    const b = box();
    writeFileSync(b.paths.smtpConfigFile, "");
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
    writeFileSync(b.paths.smtpStateFile!, readFileSync(b.paths.smtpStateFile!, "utf8").replace(/"knownSiteIds": \[[^\]]*\]/, '"knownSiteIds": [1]'), { mode: 0o600 });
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
      if (unreadable) writeFileSync(b.paths.smtpStateFile!, "{not json");
      b.commands.length = 0;
      await b.disableSmtp();
      expect(b.settings.get(SETTING)).toBe(HELD);
      const at = (text: string) => b.commands.findIndex((command) => command.includes(text));
      expect(at(SETTING)).toBeLessThan(at("postconf -X local_login_sender_maps"));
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
});

describe("the page", () => {
  const auth = (role: string) => ({ user: "someone", roles: [role], accessLevel: "write" }) as never;
  const post = (role: string, body: unknown) => handle(new Request("https://panel.example/addons/stager/api/mail", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), "/api/mail", null, null, auth(role));

  test("only an administrator can change a copy's mail, in the page and in the action", async () => {
    expect((await post("ROLE_SITE_MANAGER", { domain: COPY, held: false })).status).toBe(403);
    const said = spyOn(stdio, "out").mockImplementation(() => {});
    try {
      expect(await runStagerAction(["mail", "--as-user=someone"], { rootUid: 0 })).toBe(1);
      expect(said.mock.calls.join("")).toContain("mail does not accept --as-user");
    } finally {
      said.mockRestore();
    }
  });

  test("lists the copies' mail, with the way to change each, and escapes", () => {
    const html = jobsView([], 0, [], "", [
      { domain: "a.test", held: true, by: "stager" }, { domain: "<b>", held: false, by: "stager" }, { domain: "c.test", held: true, by: "smtp" },
    ]);
    expect(html).toContain('data-domain="a.test" data-hold="no"');
    expect(html).toContain('data-domain="&lt;b&gt;" data-hold="yes"');
    expect(html).toContain('href="/addons/smtp/">Change in SMTP Relay');
    expect(jobsView([], 0, [], "", [])).not.toContain("section-shell");
    expect(jobsView([], 0, [], "", null)).not.toContain("section-shell");
  });

  test("the clone form says what is held and what is not", () => {
    const html = newCloneView({ domain: LIVE, siteType: "php", siteUser: "live", phpVersion: "8.4", application: "WordPress", databases: 1 }, []);
    expect(html).toContain("sendmail is held, but mail a plugin sends over SMTP or through an API still goes out.");
  });
});
