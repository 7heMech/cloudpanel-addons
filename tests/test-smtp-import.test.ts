import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCopyHolds } from "../lib/mail-hold";
import { executeSmtpAction, type SmtpActionOptions, type SmtpImportResult, type SmtpPluginSite, type SmtpSiteRow, type SmtpState } from "../addons/smtp/action";
import type { SmtpRelay, SmtpRewriteRule } from "../addons/smtp/config";
import { checkSmtpLogin } from "../addons/smtp/login-check";
import { importedSender, sesPassword } from "../addons/smtp/plugins";
import { prepareSubmission } from "../addons/smtp/submit";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "clp-smtp-import-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const MAILCOW = { folder: "wp-mail-smtp", mailer: "smtp", host: "mail.agency.example", port: "587", auth: true, user: "relay@agency.example", pass: "s3cret!", region: "", stream: "",
  from: "info@one.example", name: "One & Co", muted: false, connections: 1 };
type Plugin = typeof MAILCOW;

/** Sites that each run WordPress with these plugins, and a Postfix and WP-CLI that only answer. */
function fleet(plugins: Record<string, Plugin[] | "multisite" | "broken">, extra: Partial<SmtpActionOptions> = {}) {
  const dir = scratch();
  const phpRoot = join(dir, "php");
  mkdirSync(join(dir, "postfix"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(phpRoot, "8.3/fpm/conf.d"), { recursive: true });
  mkdirSync(join(phpRoot, "8.3/fpm/pool.d"), { recursive: true });
  writeFileSync(join(dir, "smtp.conf"), "");
  const settings = new Map<string, string>();
  const active = structuredClone(plugins);
  const log: string[] = [];
  const logins: SmtpRelay[] = [];
  const hooks: { onOff?: () => Promise<unknown> } = {};
  const domains = Object.keys(plugins);
  const sites: SmtpSiteRow[] = domains.map((domain, index) => ({
    id: index + 1, domain, user: `site${index}`, uid: 3000 + index, gid: process.getgid!(), type: "php", phpVersion: "8.3",
  }));
  const options: SmtpActionOptions = {
    processUid: 0, deliveryWaitMs: 0, sites,
    wordpress: sites.map(({ domain, user }) => ({ domain, user, root: `/home/${user}/htdocs/${domain}`, home: `/home/${user}`, phpVersion: "8.3" })),
    paths: {
      phpRoot, fpmBinDir: join(dir, "sbin"), postfixDir: join(dir, "postfix"), ruleDir: join(dir, "rules"), sendmailLink: join(dir, "bin/sendmail"),
      configFile: join(dir, "smtp.conf"), stateFile: join(dir, "state.json"), originalFile: join(dir, "original.json"), lockFile: join(dir, "lock/smtp.lock"), holdsFile: join(dir, "holds.json"),
      runuser: "/bin/true", rootUid: process.getuid!(),
    },
    run: (command, args) => {
      let stdout = "";
      if (command === "postconf" && args[0] === "-d") stdout = "local_login_sender_maps = static:*";
      if (command === "postconf" && args[0] === "-xh") stdout = "cp-stg";
      if (command === "postconf" && args[0] === "-n") stdout = [...settings].map(([key, value]) => `${key} = ${value}`).join("\n");
      if (command === "postconf" && args[0] === "-e") settings.set(args[1]!.split("=")[0]!, args[1]!.slice(args[1]!.indexOf("=") + 1));
      if (command === "postmap") Bun.spawnSync(["touch", `${args[0]!.slice(5)}.db`]);
      if (command === "systemctl") log.push(args.join(" "));
      return { ok: true, stdout, stderr: "" };
    },
    runWpCommand: async ({ argv }) => {
      const domain = argv.find((arg) => arg.startsWith("--url="))!.slice("--url=https://".length);
      const own = active[domain]!;
      if (own === "broken") throw new Error("WP-CLI timed out");
      if (argv.includes("deactivate")) {
        log.push(`off ${domain} ${argv.at(-1)}`);
        if (hooks.onOff) { await hooks.onOff(); log.push("off done"); }
        if (own !== "multisite") active[domain] = own.filter((plugin) => plugin.folder !== argv.at(-1) || plugin.name === "stubborn");
        return "";
      }
      return `noise\nCLP-ADDONS-SMTP-PLUGINS:${JSON.stringify({ multisite: own === "multisite", plugins: own === "multisite" ? [] : own })}`;
    },
    checkLogin: async (relay) => {
      logins.push(relay);
      if (relay.password === "wrong") throw new Error(`${relay.host}:${relay.port}: it refused the login: 535 no`);
    },
    ...extra,
  };
  const act = async (verb: string, body?: unknown) => executeSmtpAction([verb], { ...options, input: body === undefined ? undefined : JSON.stringify(body) });
  return Object.assign(hooks, {
    log, logins, act, dir, sites, wordpress: options.wordpress!,
    find: async () => Object.fromEntries(((await act("find-plugins")) as { sites: SmtpPluginSite[] }).sites.map((site) => [site.domain, site])),
    bring: async (...names: string[]) => {
      const result = await act("import-plugins", { domains: names }) as SmtpImportResult;
      return { state: result.state, errors: Object.fromEntries(result.sites.map(({ domain, error }) => [domain, error])) };
    },
    profileOf: (state: SmtpState, domain: string) => state.profiles.find((profile) => profile.id === state.sites.find((site) => site.domain === domain)!.profileId),
  });
}

test("sites on one account share a profile, and each plugin is turned off after the relay is in place", async () => {
  const f = fleet({
    "one.example": [MAILCOW],
    "www.two.example": [{ ...MAILCOW, folder: "fluent-smtp", from: "info@two.example", name: "WordPress" }],
    "three.example": [{ ...MAILCOW, folder: "post-smtp", from: "office@agency.example", port: "465" }],
  });
  const found = await f.find();
  expect(found["one.example"]).toEqual({
    domain: "one.example", plugin: "WP Mail SMTP", account: { host: "mail.agency.example", username: "relay@agency.example" },
    from: "info@one.example", profile: null, note: "", problem: null,
  });
  expect(JSON.stringify(found)).not.toContain("s3cret");
  expect(found["three.example"]!.note).toBe("Port 465 becomes 587.");
  expect(f.logins).toEqual([]);

  const { state, errors } = await f.bring("one.example", "www.two.example", "three.example");
  expect(errors).toEqual({ "one.example": null, "www.two.example": null, "three.example": null });
  expect(JSON.stringify(state)).not.toContain("s3cret");
  // One sign-in for the account all three use.
  expect(f.logins).toEqual([{ host: "mail.agency.example", port: 587, username: "relay@agency.example", password: "s3cret!" }]);
  expect(f.profileOf(state, "one.example")).toMatchObject({ name: "relay@agency.example", sender: "info@{site}", sites: 2 });
  expect(f.profileOf(state, "www.two.example")!.name).toBe("relay@agency.example");
  expect(f.profileOf(state, "three.example")).toMatchObject({ name: "relay@agency.example 2", sender: "office@agency.example" });
  expect(state.sites.map((site) => site.fromName)).toEqual(["One & Co", "", "One & Co"]);
  expect(f.log).toEqual(["reload postfix", "off one.example wp-mail-smtp", "off www.two.example fluent-smtp", "off three.example post-smtp"]);
  expect(JSON.parse(readFileSync(join(f.dir, "rules/3000.json"), "utf8")).name).toBe("One & Co");
  expect(await f.find()).toEqual({});
  await f.act("save-grants", { domain: "one.example", domains: [], fromName: "" });
  expect(((await f.act("list")) as SmtpState).sites[0]!.fromName).toBe("");
});

test("a site replaced while its account is checked is left alone", async () => {
  const f = fleet({ "one.example": [MAILCOW] }, { checkLogin: async () => { f.sites[0]!.id = 99; } });
  const { errors } = await f.bring("one.example");
  expect(errors["one.example"]).toContain("replaced this site meanwhile");
  expect(f.log).toEqual([]);
});

test("a site whose profile or PHP changes while its account is checked keeps its plugin", async () => {
  const f = fleet({ "one.example": [MAILCOW], "two.example": [{ ...MAILCOW, from: "a@two.example" }], "three.example": [{ ...MAILCOW, from: "a@three.example" }] }, {
    checkLogin: async () => {
      await f.act("assign", { domains: ["one.example"], profileId: "other" });
      writeFileSync(join(f.dir, "php/8.3/fpm/pool.d/two.example.conf"), "php_admin_value[sendmail_path] = /usr/sbin/sendmail -t -i\n");
    },
  });
  await f.act("save-profile", { name: "Other", relay: { host: "other.example", port: 587, username: "u", password: "p" }, sender: "{from.local}@{site}" });
  const { state, errors } = await f.bring("one.example", "two.example", "three.example");
  expect(errors).toEqual({ "one.example": "Its profile changed meanwhile. Import it again.", "two.example": "Its PHP-FPM pool sets its own sendmail_path.", "three.example": null });
  expect(f.log.filter((line) => line.startsWith("off"))).toEqual(["off three.example wp-mail-smtp"]);
  expect(f.profileOf(state, "one.example")!.name).toBe("Other");
});

test("a site whose root directory changes while its account is checked keeps its plugin", async () => {
  const f = fleet({ "one.example": [MAILCOW] }, { checkLogin: async () => { f.wordpress[0] = { ...f.wordpress[0]!, root: "/home/site0/htdocs/new" }; } });
  const { state, errors } = await f.bring("one.example");
  expect(errors["one.example"]).toBe("Its WordPress moved meanwhile. Import it again.");
  expect(f.profileOf(state, "one.example")).toBeUndefined();
  expect(f.log).toEqual([]);
});

test("an import still signing in when the addon is disabled does not set the relay up again", async () => {
  for (const configLeft of [true, false]) {
    let disable = async () => {};
    const f = fleet({ "one.example": [MAILCOW], "two.example": [{ ...MAILCOW, from: "a@two.example" }] }, { checkLogin: () => disable() });
    await f.bring("one.example");
    disable = async () => {
      await f.act("deactivate");
      if (!configLeft) rmSync(join(f.dir, "smtp.conf"));
    };
    await expect(f.bring("two.example")).rejects.toThrow("SMTP Relay was turned off meanwhile, so nothing was imported");
    expect(existsSync(join(f.dir, "original.json"))).toBe(false);
    expect(readdirSync(join(f.dir, "postfix"))).toEqual([]);
    expect(f.log.filter((line) => line.startsWith("off two"))).toEqual([]);
  }
});

test("nobody can change a site's profile between the relay being in place and the plugin being off", async () => {
  const f = fleet({ "one.example": [MAILCOW] });
  let change: Promise<unknown> | undefined;
  f.onOff = () => {
    change ??= f.act("assign", { domains: ["one.example"], profileId: null }).then(() => f.log.push("unassigned"));
    return Bun.sleep(300);
  };
  await f.bring("one.example");
  await change;
  expect(f.log.filter((line) => !line.startsWith("reload"))).toEqual(["off one.example wp-mail-smtp", "off done", "unassigned"]);
});

test("a staging copy whose mail Postfix refuses is not released by an import, one held while it signs in included", async () => {
  const live = { ...MAILCOW, from: "info@agency.example" };
  const copy = { id: 2, domain: "copy.example", user: "site1", refused: true };
  const held = "It is a staging copy whose mail is held. Change that under Mail first.";
  let hold = () => {};
  const f = fleet({ "live.example": [live], "copy.example": [live] }, { checkLogin: async () => hold() });
  await f.bring("live.example");
  const holdsFile = join(f.dir, "holds.json");
  hold = () => {
    // Allowed to send as the live site, it cannot be put in Discard, so it is in no profile.
    const policyFile = join(f.dir, "state.json");
    const policy = JSON.parse(readFileSync(policyFile, "utf8"));
    policy.grants = { "copy.example": ["live.example"] };
    writeFileSync(policyFile, JSON.stringify(policy), { mode: 0o600 });
    writeFileSync(holdsFile, JSON.stringify({ copies: [copy] }), { mode: 0o600 });
  };
  for (let round = 0; round < 2; round++) {
    const { state, errors } = await f.bring("copy.example");
    expect(errors["copy.example"]).toBe(held);
    expect(f.profileOf(state, "copy.example")).toBeUndefined();
    expect(readCopyHolds({ file: holdsFile, rootUid: process.getuid!() })).toEqual([copy]);
  }
  expect((await f.find())["copy.example"]).toMatchObject({ profile: null, problem: held });
  expect(f.log.filter((line) => line.startsWith("off copy"))).toEqual([]);
});

test("one site's odd address or username does not stop the others", async () => {
  const f = fleet({
    "good.example": [{ ...MAILCOW, from: "a@good.example" }],
    "a.co": [{ ...MAILCOW, from: `${"x".repeat(249)}@a.co` }],
    "script.example": [{ ...MAILCOW, from: "a@script.example", user: "почта@пример.рф" }],
  });
  expect((await f.find())["a.co"]!.problem).toBe("Its account cannot be used: its From address is too long.");
  const { state, errors } = await f.bring("good.example", "a.co", "script.example");
  expect(errors["good.example"]).toBeNull();
  expect(errors["script.example"]).toBeNull();
  expect(f.profileOf(state, "script.example")!.name).toBe("mail.agency.example");
});

test("one site's problem leaves it as it was and the others go on", async () => {
  const f = fleet({
    "good.example": [{ ...MAILCOW, from: "a@good.example" }],
    "login.example": [{ ...MAILCOW, pass: "wrong" }],
    "network.example": "multisite",
    "broken.example": "broken",
    "both.example": [MAILCOW, { ...MAILCOW, folder: "post-smtp" }],
    "muted.example": [{ ...MAILCOW, muted: true }],
    "local.example": [{ ...MAILCOW, host: "localhost" }],
    "open.example": [{ ...MAILCOW, auth: false }],
    "api.example": [{ ...MAILCOW, mailer: "mailgun" }],
    "copy.example": [MAILCOW],
    "none.example": [],
  });
  await f.act("assign", { domains: ["copy.example"], profileId: "dont-send" });
  const found = await f.find();
  expect(Object.fromEntries(Object.values(found).map((site) => [site.domain, site.problem]))).toEqual({
    "good.example": null, "login.example": null,
    "network.example": "It is a WordPress network. Set it up by hand.",
    "broken.example": "WordPress could not be asked: WP-CLI timed out.",
    "both.example": "WP Mail SMTP and Post SMTP are both active. Turn one off in WordPress first.",
    "muted.example": "WP Mail SMTP is set not to send mail.",
    "local.example": "Its account cannot be used: its server localhost is not a full hostname.",
    "open.example": "Its account cannot be used: it signs in without a login, and the relay needs one.",
    "api.example": "WP Mail SMTP sends through mailgun, not SMTP. Choose a profile under Mail; importing then only turns the plugin off.",
    "copy.example": "Its mail is discarded. Change that under Mail first.",
  });
  const { state, errors } = await f.bring(...Object.keys(found), "none.example");
  expect(errors["good.example"]).toBeNull();
  expect(errors["login.example"]).toBe("The relay could not sign in to mail.agency.example:587: it refused the login: 535 no.");
  expect(errors["none.example"]).toBe("It has no active SMTP plugin.");
  expect(Object.values(errors).filter((error) => error === null)).toHaveLength(1);
  expect(f.log.filter((line) => line.startsWith("off"))).toEqual(["off good.example wp-mail-smtp"]);
  expect(f.profileOf(state, "login.example")).toBeUndefined();
  expect(f.profileOf(state, "copy.example")!.id).toBe("dont-send");

  // With a profile chosen by hand, importing only turns the plugin off.
  await f.act("assign", { domains: ["api.example"], profileId: f.profileOf(state, "good.example")!.id });
  expect((await f.find())["api.example"]).toMatchObject({ profile: "relay@agency.example", account: null, problem: null });
  const later = await f.bring("api.example");
  expect(later.errors).toEqual({ "api.example": null });
  expect(later.state.profiles).toHaveLength(state.profiles.length);
});

test("an API key that is also an SMTP login becomes one, and is not shown", async () => {
  const api = (mailer: string, more: Partial<Plugin> = {}): Plugin[] => [{ ...MAILCOW, mailer, host: "", port: "", auth: false, user: "", pass: "key-123", ...more }];
  const f = fleet({
    "grid.example": api("sendgrid", { from: "a@grid.example" }),
    "eu.example": api("sendgrid_api", { from: "a@eu.example", folder: "post-smtp", region: "EU" }),
    "resend.example": api("resend", { from: "a@resend.example" }),
    "mark.example": api("postmark", { from: "a@mark.example", folder: "fluent-smtp", stream: "outbound" }),
    "ses.example": api("ses", { from: "a@ses.example", folder: "fluent-smtp", user: "AKIAEXAMPLE", region: "eu-central-1" }),
    "news.example": api("postmark", { stream: "newsletter" }),
    "china.example": api("ses", { user: "AKIAEXAMPLE", region: "cn-northwest-1" }),
    "temporary.example": api("amazonses", { user: "ASIAEXAMPLE", region: "us-east-1" }),
    "lost.example": api("resend", { pass: "" }),
  });
  const found = await f.find();
  expect(JSON.stringify(found)).not.toContain("key-123");
  expect(found["mark.example"]).toMatchObject({ account: { host: "smtp.postmarkapp.com", username: "" }, note: "Its API key becomes the SMTP login.", problem: null });
  expect(found["ses.example"]!.note).toContain("Send a test after");
  expect(found["news.example"]!.problem).toContain("message stream of its own");
  expect(found["china.example"]!.problem).toContain("region is not one the relay knows");
  expect(found["temporary.example"]!.problem).toContain("Amazon keys are temporary");
  expect(found["lost.example"]!.problem).toContain("API key cannot be read");
  const { errors } = await f.bring("grid.example", "eu.example", "resend.example", "mark.example", "ses.example");
  expect(Object.values(errors)).toEqual([null, null, null, null, null]);
  expect(f.logins.map(({ host, port, username, password }) => [host, port, username, password])).toEqual([
    ["smtp.sendgrid.net", 587, "apikey", "key-123"],
    ["smtp.eu.sendgrid.net", 587, "apikey", "key-123"],
    ["smtp.resend.com", 587, "resend", "key-123"],
    ["smtp.postmarkapp.com", 587, "key-123", "key-123"],
    ["email-smtp.eu-central-1.amazonaws.com", 587, "AKIAEXAMPLE", sesPassword("key-123", "eu-central-1")],
  ]);
  expect(sesPassword("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "us-east-1")).toBe("BLBM/9hSUELfq8Gw+rU1YcBjkOxGbhT2XG763xVLGWL9");
});

test("a site joins an existing profile only with its password, and cannot take another site's sender", async () => {
  const f = fleet({
    "one.example": [{ ...MAILCOW, name: "stubborn" }],
    "two.example": [{ ...MAILCOW, from: "info@two.example", pass: "guess" }],
    "thief.example": [{ ...MAILCOW, user: "thief@elsewhere.example", from: "ceo@one.example" }],
  });
  await f.act("save-profile", { name: "Mailcow", relay: { host: "mail.agency.example", port: 587, username: "relay@agency.example", password: "s3cret!" }, sender: "info@{site}" });
  // The same account on another port is not what was signed in to.
  await f.act("save-profile", { name: "Other port", relay: { host: "mail.agency.example", port: 2525, username: "relay@agency.example", password: "guess" }, sender: "info@{site}" });
  const { state, errors } = await f.bring("one.example", "two.example", "thief.example");
  expect(f.profileOf(state, "one.example")!.name).toBe("Mailcow");
  expect(f.profileOf(state, "two.example")!.name).toBe("relay@agency.example");
  expect(errors["two.example"]).toBeNull();
  expect(errors["thief.example"]).toContain("one.example sends through the Mailcow profile");
  expect(f.profileOf(state, "thief.example")).toBeUndefined();
  // The relay is set even where WordPress kept the plugin, and importing again finishes it.
  expect(errors["one.example"]).toBe("WordPress did not confirm that WP Mail SMTP is off: WordPress kept it active. Check there; while it is on, it sends by itself instead of through the profile.");
});

test("the From stays what the plugin sent as", () => {
  expect(importedSender("info@one.example", "one.example")).toBe("info@{site}");
  expect(importedSender("info@shop.one.example", "one.example")).toBe("info@shop.one.example");
  expect(importedSender(null, "one.example")).toBe("{from.local}@{site}");
  const from = (name: string, header: string): string => {
    const rule: SmtpRewriteRule = { version: 1, site: "one.example", sender: "info@{site}", allowed: ["one.example"], name };
    return Buffer.from(prepareSubmission(Buffer.from(`${header}To: a@b.example\n\nHi`), rule).message).toString("utf8").split("\n")[0]!;
  };
  expect(from('One "&" Co', "From: WordPress <wordpress@one.example>\n")).toBe('From: "One \\"&\\" Co" <info@one.example>');
  expect(from("One", "")).toBe('From: "One" <info@one.example>');
  expect(from("One", "From: Shop <orders@one.example>\n")).toBe("From: Shop <info@one.example>");
  const encoded = from("Църква Ренесанс и приятели от целия град 🎉", "");
  expect(encoded.match(/=\?UTF-8\?B\?[^?]+\?=/g)!.every((word) => word.length <= 75)).toBe(true);
  expect(encoded.replace(/^From: | <.*$/g, "").split(" ").map((word) => Buffer.from(word.slice(10, -2), "base64").toString()).join(""))
    .toBe("Църква Ренесанс и приятели от целия град 🎉");
});

/** An SMTP server that offers STARTTLS with a certificate for `localhost`, or for `name`. */
async function smtpServer(mode: { auth?: string; starttls?: boolean; silent?: boolean; name?: string } = {}) {
  const dir = scratch();
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
    "-subj", `/CN=${mode.name ?? "localhost"}`, "-addext", `subjectAltName=DNS:${mode.name ?? "localhost"}`, "-keyout", join(dir, "key"), "-out", join(dir, "cert")]);
  if (!made.success) throw new Error(made.stderr.toString());
  const cert = readFileSync(join(dir, "cert"), "utf8");
  const heard: string[] = [];
  let closed = 0;
  const converse = (socket: Socket, secure: boolean): void => {
    let step = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
        heard.push(`${secure ? "tls" : "plain"} ${line}`);
        if (line.startsWith("EHLO")) {
          // In two writes, as a slow server's reply arrives.
          socket.write("250-localhost\r\n250-SI");
          setTimeout(() => socket.write(`ZE 100\r\n${secure ? `250 AUTH ${mode.auth ?? "PLAIN LOGIN"}` : mode.starttls === false ? "250 HELP" : "250 STARTTLS"}\r\n`), 5);
        } else if (line === "STARTTLS") {
          if (mode.starttls === false) { socket.write("502 no\r\n"); continue; }
          socket.removeAllListeners("data");
          socket.write("220 go\r\n");
          converse(new TLSSocket(socket, { isServer: true, key: readFileSync(join(dir, "key")), cert }), true);
        } else if (line === "AUTH LOGIN") { step = "user"; socket.write("334 VXNlcm5hbWU6\r\n"); }
        else if (step === "user") { step = line; socket.write("334 UGFzc3dvcmQ6\r\n"); }
        else if (step || line.startsWith("AUTH PLAIN ")) {
          const [user, pass] = step ? [atob(step), atob(line)] : atob(line.slice(11)).split("\0").slice(1);
          step = "";
          socket.write(user === "me" && pass === "right" ? "235 ok\r\n" : "535 5.7.8 bad credentials\r\n");
        }
      }
    });
  };
  const server: Server = createServer({ allowHalfOpen: true }, (socket) => { socket.on("close", () => { closed++; }); if (!mode.silent) socket.write("220 hello\r\n"); converse(socket, false); });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  cleanups.push(() => server.close());
  const port = (server.address() as { port: number }).port;
  return { heard, cert, closed: () => closed, relay: (password: string, host = "localhost"): SmtpRelay => ({ host, port, username: "me", password }) };
}

test("the login check signs in over TLS with either method and never before it", async () => {
  for (const auth of ["PLAIN LOGIN", "LOGIN"]) {
    const server = await smtpServer({ auth });
    await checkSmtpLogin(server.relay("right"), { ca: server.cert });
    expect(server.heard.filter((line) => line.startsWith("plain"))).toEqual(["plain EHLO localhost", "plain STARTTLS"]);
    await expect(checkSmtpLogin(server.relay("nope"), { ca: server.cert })).rejects.toThrow("it refused the login: 535 5.7.8 bad credentials");
  }
});

test("the login check refuses what Postfix would", async () => {
  const server = await smtpServer();
  // Its certificate is not one this server trusts.
  await expect(checkSmtpLogin(server.relay("right"))).rejects.toThrow(/localhost:\d+: .*certificate/i);
  expect(server.heard.some((line) => line.includes("AUTH"))).toBe(false);
  const other = await smtpServer({ name: "other.example" });
  await expect(checkSmtpLogin(other.relay("right"), { ca: other.cert })).rejects.toThrow("its certificate is not valid for this name");
  expect(other.heard.some((line) => line.includes("AUTH"))).toBe(false);
  const plain = await smtpServer({ starttls: false });
  await expect(checkSmtpLogin(plain.relay("right"), { ca: plain.cert })).rejects.toThrow("it does not offer STARTTLS");
  const silent = await smtpServer({ silent: true });
  await expect(checkSmtpLogin(silent.relay("right"), { timeoutMs: 200 })).rejects.toThrow("it did not answer in time");
  await Bun.sleep(50);
  expect(silent.closed()).toBe(1);
  await expect(checkSmtpLogin(silent.relay("right"), { deadline: Date.now() })).rejects.toThrow("there was no time left");
  await expect(checkSmtpLogin({ host: "localhost", port: 1, username: "me", password: "x" })).rejects.toThrow("localhost:1: ");
});
