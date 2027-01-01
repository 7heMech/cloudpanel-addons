import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carriesServerMail, closedRelay, executeSmtpAction, serverSenderState, setServerSender, unassignedSites, type SmtpActionOptions, type SmtpSiteRow, type SmtpState, type SmtpTestResult } from "../addons/smtp/action";
import { STEP_UP_ENV } from "../lib/gateway-protocol";
import { envelopeGrants, siteName, submissionRule, type SmtpRewriteRule } from "../addons/smtp/config";
import { deliverAsSite, MAX_MESSAGE_BYTES, prepareSubmission, readBoundedSubmission, runSmtpSubmit } from "../addons/smtp/submit";
import { CLIENT as SMTP_CLIENT, dashboardContent } from "../addons/smtp/app/views";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "clp-smtp-"));
  dirs.push(dir);
  return dir;
}

const rule = (sender: string, allowed = ["example.com"], site = "example.com"): SmtpRewriteRule =>
  ({ version: 1, site, sender, allowed });
function submit(r: SmtpRewriteRule, headers: string): { sender: string; text: string } {
  const result = prepareSubmission(Buffer.from(`To: user@recipient.test\n${headers}\n\nHi`), r);
  return { sender: result.sender, text: Buffer.from(result.message).toString("utf8") };
}

/** What the page's script asks of a browser window as it starts. */
const PAGE = { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };

test("a fixed From keeps the display name and the original address as Reply-To", () => {
  const fixed = rule("noreply@{site}");
  const wordpress = submit(fixed, "From: WordPress <wordpress@example.com>");
  expect(wordpress.sender).toBe("noreply@example.com");
  // WordPress's own From is no mailbox, so replies are not sent to it.
  expect(wordpress.text).toContain("From: WordPress <noreply@example.com>\nTo:");
  const shop = submit(fixed, "From: My Shop <orders@example.com>");
  expect(shop.text).toContain("Reply-To: My Shop <orders@example.com>");
  const visitor = submit(fixed, "From: Jane Visitor <jane@gmail.com>");
  expect(visitor.text).toContain("From: Jane Visitor <noreply@example.com>\nReply-To: Jane Visitor <jane@gmail.com>\n");
  expect(submit(fixed, "From: noreply@example.com").text).not.toContain("Reply-To");
  expect(submit(fixed, "From: a@cool.com\nReply-To: desk@cool.com").text.match(/Reply-To/g)).toHaveLength(1);
  const crlf = prepareSubmission(Buffer.from("To: u@r.test\r\nFrom: Visitor <visitor@cool.com>\r\nReturn-Path: forged@cool.com\r\n\r\nHello"), fixed);
  const output = Buffer.from(crlf.message).toString("utf8");
  expect(output).toContain("From: Visitor <noreply@example.com>\r\nReply-To: Visitor <visitor@cool.com>\r\n");
  expect(output).not.toContain("forged@cool.com");
  expect(output.endsWith("\r\n\r\nHello")).toBe(true);
});

test("a site's From name is used where the app set none or WordPress's own", () => {
  const from = (name: string, header: string): string => submit({ ...rule("noreply@{site}"), name }, header).text.split("\n")[0]!;
  expect(from('One "&" Co', "From: WordPress <wordpress@example.com>")).toBe('From: "One \\"&\\" Co" <noreply@example.com>');
  expect(from("One", "Subject: x")).toBe('From: "One" <noreply@example.com>');
  expect(from("One", "From: Shop <orders@example.com>")).toBe("From: Shop <noreply@example.com>");
  expect(from("One", 'From: "" <orders@example.com>')).toBe('From: "One" <noreply@example.com>');
  // Where the bare domain is a site of its own, WordPress still leaves out the www.
  const www = submit(rule("noreply@{site}", ["www.example.com"], "www.example.com"), "From: WordPress <wordpress@example.com>");
  expect(www.text).not.toContain("Reply-To");
  const long = "Църква Ренесанс и приятели от целия град 🎉";
  const encoded = from(long, "Subject: x");
  expect(encoded.match(/=\?UTF-8\?B\?[^?]+\?=/g)!.every((word) => word.length <= 75)).toBe(true);
  expect(encoded.replace(/^From: | <.*$/g, "").split(" ").map((word) => Buffer.from(word.slice(10, -2), "base64").toString()).join("")).toBe(long);
});

test("{from.local} and {from.domain} keep only the site's own and granted domains", () => {
  const local = rule("{from.local}@{site}");
  expect(submit(local, "From: WordPress <wordpress@example.com>").text).toContain("From: WordPress <wordpress@example.com>\nTo:");
  expect(submit(local, "From: Jane <jane@cool.com>").sender).toBe("noreply@example.com");
  expect(submit(local, "Subject: none").sender).toBe("noreply@example.com");
  const domain = rule("{from.local}@{from.domain}", ["example.com", "news.example.com"]);
  expect(submit(domain, "From: edition@news.example.com").sender).toBe("edition@news.example.com");
  expect(submit(domain, "From: noreply@othersite.test").text).toContain("Reply-To: noreply@othersite.test");
  expect(() => submit(domain, "From: a@example.com\nFrom: b@example.com")).toThrow("multiple From");
  const folded = submit(domain, "From: Example\n <wordpress@example.com>\nSender: forged@cool.com\n x: bogus");
  expect(folded.sender).toBe("wordpress@example.com");
  expect(folded.text).not.toContain("forged@cool.com");
});

test("a www. site sends as its bare domain, as WordPress does", () => {
  expect(siteName("www.example.com", new Set(["www.example.com"]))).toBe("example.com");
  expect(siteName("www.example.com", new Set(["www.example.com", "example.com"]))).toBe("www.example.com");
  expect(siteName("www.com", new Set())).toBe("www.com");
  const www = submissionRule("www.example.com", "example.com", "{from.local}@{from.domain}", []);
  expect(www.allowed).toEqual(["example.com", "www.example.com"]);
  const wordpress = submit(www, "From: WordPress <wordpress@example.com>");
  expect(wordpress.sender).toBe("wordpress@example.com");
  expect(wordpress.text).not.toContain("Reply-To");
  expect(submit({ ...www, sender: "noreply@{site}" }, "Subject: x").sender).toBe("noreply@example.com");
});

test("an address that cannot be used still keeps its display name; an apostrophe is fine", () => {
  const fixed = rule("noreply@{site}");
  const irish = submit(fixed, "From: Pat <o'brien@gmail.com>");
  expect(irish.text).toContain("From: Pat <noreply@example.com>\nReply-To: Pat <o'brien@gmail.com>\n");
  const odd = submit(fixed, "From: Shop <shop@exa_mple.com>");
  expect(odd.text).toContain("From: Shop <noreply@example.com>\n");
  expect(odd.text).not.toContain("Reply-To");
  expect(submit(fixed, "From: wordpress@example.com (WordPress)").text).not.toContain("(WordPress)");
});

test("headers pass through byte for byte, whatever charset the app wrote them in", () => {
  const latin1 = Buffer.from("To: u@r.test\nSubject: Caf\xe9\nFrom: Jos\xe9 <j@gmail.com>\n\nbody", "latin1");
  const output = Buffer.from(prepareSubmission(latin1, rule("noreply@{site}")).message);
  expect(output.toString("latin1")).toBe("From: Jos\xe9 <noreply@example.com>\nReply-To: Jos\xe9 <j@gmail.com>\nTo: u@r.test\nSubject: Caf\xe9\n\nbody");
  expect(submit(rule("noreply@{site}"), "From: José <j@gmail.com>").text).toContain("From: José <noreply@example.com>\n");
});

test("envelope grants cover the site's domains and whatever its template can produce", () => {
  expect(envelopeGrants(rule("noreply@{site}"))).toEqual(["@example.com", "noreply@example.com"]);
  expect(envelopeGrants(rule("{from.local}@{from.domain}", ["example.com", "news.example.com"])))
    .toEqual(["@example.com", "@news.example.com"]);
  expect(envelopeGrants(rule("alerts@agency.example"))).toEqual(["@example.com", "alerts@agency.example"]);
  expect(envelopeGrants(rule("{from.local}@agency.example"))).toEqual(["@example.com", "@agency.example"]);
});

test("stdin accepts exactly 25 MiB and cancels at the first byte over the limit", async () => {
  const atLimit = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(MAX_MESSAGE_BYTES)); controller.close(); } });
  expect((await readBoundedSubmission(atLimit)).byteLength).toBe(MAX_MESSAGE_BYTES);
  let pulls = 0;
  let cancelled = false;
  const oversized = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(pulls === 1 ? MAX_MESSAGE_BYTES : 1));
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  await expect(readBoundedSubmission(oversized)).rejects.toThrow("25 MiB");
  expect(pulls).toBe(2);
  expect(cancelled).toBe(true);
});

test("the wrapper hands mail to sendmail unchanged whenever it has no rule to apply", async () => {
  const dir = scratch();
  const fake = join(dir, "sendmail");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > "${dir}/stdin"\n`);
  chmodSync(fake, 0o755);
  const ruleDir = join(dir, "rules");
  mkdirSync(ruleDir);
  const uid = 4321;
  const message = Buffer.from("To: a@b.test\nFrom: Me <me@gmail.com>\n\nbody");
  const options = { ruleDir, rootUid: process.getuid!(), sendmailPath: fake, uid, input: message };
  const sent = () => ({ args: readFileSync(join(dir, "args"), "utf8").trim().split("\n"), stdin: readFileSync(join(dir, "stdin"), "utf8") });

  expect(await runSmtpSubmit(["-t", "-i", "-fme@gmail.com"], options)).toBe(0);
  expect(sent()).toEqual({ args: ["-t", "-i", "-fme@gmail.com"], stdin: message.toString() });

  const path = join(ruleDir, `${uid}.json`);
  writeFileSync(path, JSON.stringify(rule("noreply@{site}")));
  chmodSync(path, 0o660);
  await runSmtpSubmit(["-t", "-i"], options);
  expect(sent().stdin).toBe(message.toString());

  chmodSync(path, 0o640);
  expect(await runSmtpSubmit(["-t", "-i", "-f", "me@gmail.com"], options)).toBe(0);
  expect(sent().args).toEqual(["-t", "-i", "-f", "noreply@example.com"]);
  expect(sent().stdin).toContain("From: Me <noreply@example.com>\nReply-To: Me <me@gmail.com>\n");

  await runSmtpSubmit(["-bs"], options);
  expect(sent().args).toEqual(["-bs"]);

  // A site in no profile keeps its message, and loses only an envelope sender outside its own domains.
  writeFileSync(path, JSON.stringify({ ...rule("noreply@{site}"), sender: null }));
  await runSmtpSubmit(["-t", "-i", "-fme@gmail.com"], options);
  expect(sent()).toEqual({ args: ["-t", "-i"], stdin: message.toString() });
  await runSmtpSubmit(["-t", "-i", "-f", "Orders@Example.com"], options);
  expect(sent().args).toEqual(["-t", "-i", "-f", "Orders@Example.com"]);
  writeFileSync(path, JSON.stringify(rule("noreply@{site}")));
  const twoFroms = Buffer.from("To: a@b.test\nFrom: a@example.com\nFrom: b@example.com\n\nbody");
  await runSmtpSubmit(["-t", "-i"], { ...options, input: twoFroms });
  expect(sent()).toEqual({ args: ["-t", "-i"], stdin: twoFroms.toString() });
  writeFileSync(path, JSON.stringify({ ...rule("noreply@{site}"), sender: null }));
  await runSmtpSubmit(["-t", "-i", "-f", ""], options);
  expect(sent().args).toEqual(["-t", "-i"]);
  expect(await runSmtpSubmit(["-t", "-i"], { ...options, sendmailPath: join(dir, "missing") })).toBe(1);
});

test("relay restrictions lose only permit_mynetworks", () => {
  expect(closedRelay(null)).toBe("permit_sasl_authenticated, defer_unauth_destination");
  expect(closedRelay("permit_mynetworks permit_sasl_authenticated defer_unauth_destination")).toBe("permit_sasl_authenticated defer_unauth_destination");
  expect(closedRelay("permit_mynetworks, check_policy_service { inet:127.0.0.1:10023, timeout=10s }, reject_unauth_destination"))
    .toBe("check_policy_service { inet:127.0.0.1:10023, timeout=10s }, reject_unauth_destination");
  expect(closedRelay("permit_mynetworks")).toBe("permit_sasl_authenticated, defer_unauth_destination");
});

interface Box { options: SmtpActionOptions; settings: Map<string, string>; commands: string[]; dir: string; postfixDir: string; phpRoot: string; ruleDir: string; fpmBinDir: string; sendmailLink: string }

function box(sites: SmtpSiteRow[]): Box {
  const dir = scratch();
  const postfixDir = join(dir, "postfix");
  const phpRoot = join(dir, "php");
  const ruleDir = join(dir, "rules");
  const fpmBinDir = join(dir, "sbin");
  const sendmailLink = join(dir, "bin", "sendmail");
  mkdirSync(postfixDir);
  mkdirSync(join(dir, "bin"));
  // 7.4's PHP-FPM was removed and its conf.d left behind.
  for (const path of ["8.2/fpm/conf.d", "8.2/cli/conf.d", "8.3/cli/conf.d", "7.4/fpm/conf.d"]) mkdirSync(join(phpRoot, path), { recursive: true });
  mkdirSync(fpmBinDir);
  writeFileSync(join(fpmBinDir, "php-fpm8.2"), "");
  const settings = new Map<string, string>([
    ["mynetworks", "127.0.0.0/8"],
    ["smtp_tls_policy_maps", "hash:/etc/postfix/operator-tls"],
  ]);
  const commands: string[] = [];
  const run: NonNullable<SmtpActionOptions["run"]> = (command, args) => {
    commands.push(`${command} ${args.join(" ")}`);
    if (command === "postconf" && args[0] === "-d") return { ok: true, stdout: "local_login_sender_maps = static:*", stderr: "" };
    if (command === "postconf" && args[0] === "-xh") return { ok: true, stdout: "cp-stg", stderr: "" };
    if (command === "postconf" && args[0] === "-n") {
      return { ok: true, stdout: [...settings].map(([key, value]) => `${key} = ${value}`).join("\n"), stderr: "" };
    }
    if (command === "postconf" && args[0] === "-e") {
      const text = args[1]!;
      const equal = text.indexOf("=");
      settings.set(text.slice(0, equal), text.slice(equal + 1));
    }
    if (command === "postconf" && args[0] === "-X") settings.delete(args[1]!);
    if (command === "postmap") writeFileSync(`${args[0]!.slice(5)}.db`, "indexed");
    return { ok: true, stdout: "", stderr: "" };
  };
  const options: SmtpActionOptions = {
    processUid: 0,
    paths: {
      phpRoot, fpmBinDir, postfixDir, ruleDir, sendmailLink,
      stateFile: join(dir, "state.json"), originalFile: join(dir, "original.json"), lockFile: join(dir, "lock", "smtp.lock"),
      cloudflareDir: join(dir, "cloudflare"), dnsDir: join(dir, "dns"), runuser: "/bin/true", rootUid: process.getuid!(),
    },
    sites,
    run,
    deliveryWaitMs: 0,
  };
  return { options, settings, commands, dir, postfixDir, phpRoot, ruleDir, fpmBinDir, sendmailLink };
}

const gid = process.getgid!();
const SITES: SmtpSiteRow[] = [
  { id: 1, domain: "www.example.com", user: "example", uid: 2001, gid, type: "php", phpVersion: "8.2" },
  { id: 2, domain: "shop.test", user: "shop", uid: 2002, gid, type: "php", phpVersion: "8.3" },
  { id: 3, domain: "app.test", user: "app", uid: 2003, gid, type: "nodejs", phpVersion: null },
];
const POSTMARK = { name: "Postmark", relay: { host: "smtp.postmarkapp.com", port: 587, username: "token", password: "pa$1ss" }, sender: "{from.local}@{site}" };

async function act(b: Box, verb: string, body?: unknown): Promise<unknown> {
  return executeSmtpAction([verb], { ...b.options, input: body === undefined ? undefined : JSON.stringify(body) });
}
const file = (b: Box, name: string) => readFileSync(join(b.postfixDir, `clp-addons-${name}`), "utf8");

test("routing a site binds every login, relays by sender, closes loopback, and installs the PHP hook", async () => {
  const b = box(SITES);
  await expect(act(b, "save-profile", { ...POSTMARK, sender: "{nope}@x" })).rejects.toThrow("From may use only");
  await expect(act(b, "save-profile", { ...POSTMARK, relay: { ...POSTMARK.relay, port: 465 } })).rejects.toThrow("465");
  expect(existsSync(join(b.dir, "lock", "smtp.lock"))).toBe(false);
  const seeded = await act(b, "list") as SmtpState;
  expect(seeded.profiles.map((profile) => profile.name)).toEqual(["Don't send"]);

  await act(b, "save-profile", POSTMARK);
  expect(b.commands.filter((command) => command.startsWith("postconf -e"))).toEqual([]);
  const direct = () => unassignedSites(b.options.paths, b.options.sites).direct;
  expect(direct()).toContain("www.example.com");
  const state = await act(b, "assign", { domains: ["www.example.com", "app.test"], profileId: "postmark" }) as SmtpState;
  // Setup asks to switch over only the sites in no profile.
  expect(direct()).not.toContain("www.example.com");
  expect(direct()).not.toContain("app.test");
  expect(state.sites.find((site) => site.domain === "www.example.com")!.sender).toBe("{from.local}@example.com");

  expect(b.settings.get("smtpd_relay_restrictions")).toBe("permit_sasl_authenticated, defer_unauth_destination");
  expect(b.settings.get("local_login_sender_maps")).toBe(`hash:${join(b.postfixDir, "clp-addons-local-senders")}, regexp:${join(b.postfixDir, "clp-addons-login-fallback")}`);
  expect(b.settings.get("smtp_tls_policy_maps")).toBe(`regexp:${join(b.postfixDir, "clp-addons-tls-policy")}, hash:/etc/postfix/operator-tls`);
  expect(b.settings.has("relayhost")).toBe(false);
  expect(file(b, "transports")).toBe(
    "/@app\\.test$/ smtp:[smtp.postmarkapp.com]:587\n/@example\\.com$/ smtp:[smtp.postmarkapp.com]:587\n/@www\\.example\\.com$/ smtp:[smtp.postmarkapp.com]:587\n");
  expect(file(b, "sasl")).toContain("/@example\\.com$/ token:pa$$1ss\n");
  expect(statSync(join(b.postfixDir, "clp-addons-sasl")).mode & 0o777).toBe(0o600);
  expect(file(b, "tls-policy")).toBe("/^\\[smtp\\.postmarkapp\\.com\\]:587$/ secure match=nexthop\n");
  expect(file(b, "canonical")).toBe("example@cp-stg noreply@example.com\napp@cp-stg noreply@app.test\n");
  expect(file(b, "local-senders")).toBe("root *\npostfix *\nclp *\nexample example @example.com @www.example.com\n" +
    "shop shop @shop.test noreply@shop.test\napp app @app.test\n");
  expect(file(b, "login-fallback")).toBe("/^(.+)$/ $1\n");
  // SMTP says nothing of who is sending, so it may not name a sender that is relayed. The logins are
  // in a hash table, which Postfix also finds `example+anything` in.
  const refusal = "REJECT this server sends for that address only from its own site";
  expect(b.settings.get("smtpd_sender_restrictions"))
    .toBe(`check_sender_access regexp:${join(b.postfixDir, "clp-addons-smtp-senders")}, check_sender_access hash:${join(b.postfixDir, "clp-addons-smtp-logins")}`);
  expect(file(b, "smtp-senders")).toBe(`/@app\\.test$/ ${refusal}\n/@example\\.com$/ ${refusal}\n/@www\\.example\\.com$/ ${refusal}\n`);
  expect(file(b, "smtp-logins")).toBe(`example@cp-stg ${refusal}\napp@cp-stg ${refusal}\n`);
  expect(b.commands).toContain(`postmap hash:${join(b.postfixDir, "clp-addons-smtp-logins")}`);

  for (const sapi of ["8.2/fpm", "8.2/cli", "8.3/cli"]) {
    expect(readFileSync(join(b.phpRoot, sapi, "conf.d", "99-clp-addons-smtp.ini"), "utf8")).toContain("sendmail_path = /usr/local/bin/clp-addons smtp-submit -t -i");
  }
  expect(b.commands).toContain(`${b.fpmBinDir}/php-fpm8.2 -t`);
  expect(b.commands).toContain("systemctl try-reload-or-restart php8.2-fpm");
  expect(b.commands.some((command) => command.includes("php8.3-fpm") || command.includes("php7.4-fpm"))).toBe(false);
  expect(readdirSync(join(b.phpRoot, "7.4/fpm/conf.d"))).toEqual([]);
  expect(readdirSync(b.ruleDir).sort()).toEqual(["2001.json", "2002.json", "2003.json"]);
  expect(statSync(join(b.ruleDir, "2001.json")).mode & 0o777).toBe(0o640);
  expect(JSON.parse(readFileSync(join(b.ruleDir, "2001.json"), "utf8")))
    .toEqual({ version: 1, site: "example.com", sender: "{from.local}@{site}", allowed: ["example.com", "www.example.com"] });
  // shop.test is in no profile, so it keeps its From and only an envelope sender Postfix would refuse is dropped.
  expect(JSON.parse(readFileSync(join(b.ruleDir, "2002.json"), "utf8"))).toEqual({ version: 1, site: "shop.test", sender: null, allowed: ["shop.test"] });
  expect(readlinkSync(b.sendmailLink)).toBe("/usr/sbin/sendmail");

  const html = dashboardContent(await act(b, "list") as SmtpState);
  expect(html).not.toContain("pa$1ss");
  expect(html).toContain("Node.js");
  expect(html).toContain('<option value="-">Don&#x27;t handle</option>');
  expect(html).toContain('<option value="dont-send">Discard (never delivered)</option>');

  // A settled box reads Postfix once and writes nothing; the new-site watcher does not even read it.
  b.commands.length = 0;
  expect(await act(b, "reconcile")).toEqual({ repaired: 0, joined: 0 });
  expect(b.commands).toEqual(["postconf -n", "postconf -xh myorigin"]);
  b.commands.length = 0;
  await act(b, "sync-sites");
  expect(b.commands).toEqual([]);
  rmSync(b.sendmailLink);
  expect(await act(b, "reconcile")).toEqual({ repaired: 1, joined: 0 });
  expect(readlinkSync(b.sendmailLink)).toBe("/usr/sbin/sendmail");

  // Drift in Postfix and in the rule files counts too, and a umask cannot leave the rules unreachable.
  b.settings.delete("smtpd_relay_restrictions");
  rmSync(join(b.postfixDir, "clp-addons-transports"));
  chmodSync(b.ruleDir, 0o750);
  rmSync(join(b.ruleDir, "2002.json"));
  expect(await act(b, "reconcile")).toEqual({ repaired: 4, joined: 0 });
  expect(statSync(b.ruleDir).mode & 0o777).toBe(0o755);
  expect(b.settings.get("smtpd_relay_restrictions")).toBe("permit_sasl_authenticated, defer_unauth_destination");
});

test("an Instatic site's mail through the bridge gets its profile's From, and a site in no profile keeps only its own envelope", async () => {
  const instatic: SmtpSiteRow = { id: 4, domain: "blog.test", user: "blog", uid: 2004, gid, type: "reverse-proxy", phpVersion: null };
  const b = box([...SITES, instatic]);
  await act(b, "save-profile", { ...POSTMARK, sender: "noreply@{site}" });
  await act(b, "assign", { domains: ["shop.test"], profileId: "postmark" });
  const log = join(b.dir, "sent");
  const stub = (name: string, body: string) => { const path = join(b.dir, name); writeFileSync(path, `#!/bin/sh\n${body}`); chmodSync(path, 0o755); return path; };
  const options = {
    ruleDir: b.ruleDir, rootUid: process.getuid!(),
    runuser: stub("runuser", 'shift 3\nexec "$@"\n'), sendmailPath: stub("sendmail", `echo "$*" > ${log}\ncat >> ${log}\n`),
  };
  const send = () => {
    const message = Buffer.from("From: Blog <hello@elsewhere.test>\n\nHi\n");
    expect(deliverAsSite({ user: "blog", uid: 2004, mailFrom: "hello@elsewhere.test", recipients: ["a@r.test"], message }, options).code).toBe(0);
    return readFileSync(log, "utf8");
  };
  expect(send()).toBe("-i -- a@r.test\nFrom: Blog <hello@elsewhere.test>\n\nHi\n");
  await act(b, "assign", { domains: ["blog.test"], profileId: "postmark" });
  expect(send()).toBe("-i -f noreply@blog.test -- a@r.test\nFrom: Blog <noreply@blog.test>\nReply-To: Blog <hello@elsewhere.test>\n\nHi\n");
});

test("a site left in no profile stays there after SMTP skips it for a while, and one never seen before joins", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  await act(b, "set-default", { profileId: "postmark" });
  await act(b, "assign", { domains: ["shop.test"], profileId: null });
  // Sharing a UID with another site skips both until it is put right.
  const twin: SmtpSiteRow = { id: 9, domain: "twin.test", user: "twin", uid: 2002, gid, type: "static", phpVersion: null };
  b.options.sites = [...SITES, twin];
  await act(b, "reconcile");
  b.options.sites = [...SITES, { ...twin, uid: 2009 }];
  expect(await act(b, "reconcile")).toEqual({ repaired: 0, joined: 1 });
  const profileOf = async (domain: string) => (await act(b, "list") as SmtpState).sites.find((site) => site.domain === domain)!.profileId;
  expect(await profileOf("shop.test")).toBeNull();
  expect(await profileOf("twin.test")).toBe("postmark");
});

test("every PHP-FPM is tested before any reloads, and a failed one leaves all of them as they were", async () => {
  const b = box(SITES);
  mkdirSync(join(b.phpRoot, "8.3/fpm/conf.d"), { recursive: true });
  writeFileSync(join(b.fpmBinDir, "php-fpm8.3"), "");
  await act(b, "save-profile", POSTMARK);
  const run = b.options.run!;
  let refuse = true;
  b.options.run = (command, args) => {
    const result = run(command, args);
    if (command.endsWith("php-fpm8.3") && refuse) {
      // Its own conf.d turning unwritable must not stop 8.2's being put back.
      rmSync(join(b.phpRoot, "8.3/fpm/conf.d"), { recursive: true });
      writeFileSync(join(b.phpRoot, "8.3/fpm/conf.d"), "");
      return { ok: false, stdout: "", stderr: "8.3 is broken" };
    }
    return result;
  };
  await expect(act(b, "assign", { domains: ["shop.test"], profileId: "postmark" })).rejects.toThrow("8.3 is broken");
  expect(b.commands.some((command) => command.includes("try-reload-or-restart"))).toBe(false);
  expect(existsSync(join(b.phpRoot, "8.2/fpm/conf.d/99-clp-addons-smtp.ini"))).toBe(false);

  refuse = false;
  rmSync(join(b.phpRoot, "8.3/fpm/conf.d"));
  mkdirSync(join(b.phpRoot, "8.3/fpm/conf.d"));
  b.commands.length = 0;
  await act(b, "assign", { domains: ["shop.test"], profileId: "postmark" });
  expect(b.commands.filter((command) => command.includes("fpm")).map((command) => command.replace(`${b.fpmBinDir}/`, ""))).toEqual([
    "php-fpm8.2 -t", "php-fpm8.3 -t", "systemctl try-reload-or-restart php8.2-fpm", "systemctl try-reload-or-restart php8.3-fpm",
  ]);
});

test("a saved password goes only to the server and account it was saved for", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["shop.test"], profileId: "postmark" });
  const edit = (relay: Partial<typeof POSTMARK.relay>) => act(b, "save-profile", { ...POSTMARK, id: "postmark", relay: { ...POSTMARK.relay, password: "", ...relay } });
  await edit({ port: 2525 });
  expect(file(b, "sasl")).toContain(" token:pa$$1ss\n");
  await expect(edit({ host: "smtp.other.test" })).rejects.toThrow("enter the password again");
  await expect(edit({ username: "someone" })).rejects.toThrow("enter the password again");
  await edit({ host: "smtp.other.test", password: "fresh" });
  expect(file(b, "sasl")).toContain(" token:fresh\n");
});

test("a site or domain too long for an email address is left out instead of breaking every site", async () => {
  // Three 62-letter labels, then one that brings the name to `length`.
  const hostname = (length: number) => `${"a".repeat(62)}.`.repeat(3) + "b".repeat(length - 194) + ".test";
  const unmailable: SmtpSiteRow = { id: 8, domain: hostname(248), user: "long", uid: 2008, gid, type: "php", phpVersion: "8.2" };
  const tight: SmtpSiteRow = { id: 9, domain: hostname(240), user: "tight", uid: 2009, gid, type: "php", phpVersion: "8.2" };
  const b = box([...SITES, unmailable, tight]);
  await act(b, "save-profile", POSTMARK);
  const state = await act(b, "assign", { domains: ["shop.test", tight.domain], profileId: "postmark" }) as SmtpState;
  expect(state.skipped).toEqual([{ domain: unmailable.domain, reason: "its domain is not one mail can use" }]);
  await expect(act(b, "save-grants", { domain: "shop.test", domains: [unmailable.domain] })).rejects.toThrow("too long for an email address");

  // A From the profile cannot form for a site is refused on assigning, and a new site it cannot form one for stays out.
  await act(b, "save-profile", { name: "Agency", relay: { host: "smtp.gmail.com", port: 587, username: "a", password: "x" }, sender: "{site}@agency.example" });
  await expect(act(b, "assign", { domains: [tight.domain], profileId: "agency" })).rejects.toThrow("its From would be too long");
  await act(b, "set-default", { profileId: "agency" });
  const late: SmtpSiteRow = { ...tight, id: 10, domain: hostname(241), user: "late", uid: 2010 };
  b.options.sites = [...SITES, unmailable, tight, late];
  expect(await act(b, "reconcile")).toEqual({ repaired: 0, joined: 0 });
  expect((await act(b, "list") as SmtpState).sites.find((site) => site.domain === late.domain)!.profileId).toBeNull();
});

test("a site can never use a sending domain that routes through another profile", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  await act(b, "save-profile", { name: "Agency", relay: { host: "smtp.gmail.com", port: 587, username: "alerts@agency.example", password: "x" }, sender: "alerts@agency.example" });
  await act(b, "assign", { domains: ["www.example.com"], profileId: "postmark" });
  await act(b, "assign", { domains: ["shop.test"], profileId: "agency" });
  await expect(act(b, "save-grants", { domain: "shop.test", domains: ["example.com"] }))
    .rejects.toThrow("shop.test can send as example.com, which www.example.com sends through the Postmark profile");
  await expect(act(b, "save-grants", { domain: "app.test", domains: ["shop.test"] })).rejects.toThrow("Agency profile");
  expect((await act(b, "list") as SmtpState).sites.every((site) => site.grants.length === 0)).toBe(true);
  expect(file(b, "transports")).toContain("/^alerts@agency\\.example$/ smtp:[smtp.gmail.com]:587\n");
});

test("a From name is kept for the site, reaches its rule, and goes with the site", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["www.example.com"], profileId: "postmark" });
  const uid = SITES.find((site) => site.domain === "www.example.com")!.uid;
  const rule = () => JSON.parse(readFileSync(join(b.ruleDir, `${uid}.json`), "utf8"));
  const name = async () => (await act(b, "list") as SmtpState).sites.find((site) => site.domain === "www.example.com")!.fromName;
  expect(rule()).not.toHaveProperty("name");
  await act(b, "save-grants", { domain: "www.example.com", domains: [], fromName: " One <b>\n Co " });
  expect([await name(), rule().name]).toEqual(["One <b> Co", "One <b> Co"]);
  expect(dashboardContent(await act(b, "list") as SmtpState)).toContain('<td>One &lt;b&gt; Co, <span class="smtp-sender">');
  await act(b, "save-grants", { domain: "www.example.com", domains: ["news.test"] });
  expect(await name()).toBe("One <b> Co");
  const { sites } = await act(b, "save-grants", { domain: "www.example.com", fromName: "Two" }) as SmtpState;
  expect(sites.find((site) => site.domain === "www.example.com")).toMatchObject({ fromName: "Two", grants: ["news.test"] });
  await expect(act(b, "save-grants", { domain: "www.example.com", domains: [], fromName: "x".repeat(101) })).rejects.toThrow("at most 100");
  b.options.sites = SITES.filter((site) => site.domain !== "www.example.com");
  await act(b, "reconcile");
  b.options.sites = SITES;
  expect(await name()).toBe("");
});

test("a server can hold a profile for each of many sites", async () => {
  const b = box(SITES);
  for (let n = 1; n <= 30; n++) await act(b, "save-profile", { ...POSTMARK, name: `Account ${n}` });
  expect((await act(b, "list") as SmtpState).profiles).toHaveLength(31);
});

test("a site created onto another profile's domain is blocked, and nothing else stops working", async () => {
  const b = box(SITES.slice(0, 2));
  await act(b, "save-profile", POSTMARK);
  await act(b, "save-profile", { name: "Agency", relay: { host: "smtp.gmail.com", port: 587, username: "alerts@agency.example", password: "x" }, sender: "alerts@agency.example" });
  await act(b, "assign", { domains: ["www.example.com"], profileId: "postmark" });
  await act(b, "save-grants", { domain: "www.example.com", domains: ["news.test"] });
  await act(b, "set-default", { profileId: "agency" });
  const news: SmtpSiteRow = { id: 4, domain: "news.test", user: "news", uid: 2004, gid, type: "php", phpVersion: "8.2" };
  b.options.sites = [...SITES.slice(0, 2), news];

  // It cannot join the default, and in no profile it could still send as news.test through Postmark.
  expect(await act(b, "reconcile")).toEqual({ repaired: 0, joined: 0 });
  const why = "news.test can send as news.test, which www.example.com sends through the Postmark profile";
  expect((await act(b, "list") as SmtpState).sites.find((site) => site.domain === "news.test"))
    .toMatchObject({ profileId: null, sender: null, blocked: "www.example.com sends as news.test through Postmark" });
  const html = dashboardContent(await act(b, "list") as SmtpState);
  expect(html).toContain('<span class="badge tone-warn" title="www.example.com sends as news.test through Postmark">Blocked by www.example.com</span>');
  // A click on the Mail heading puts it first.
  expect(html).toContain('data-sort-mail="0 Don&#x27;t handle"');
  expect(file(b, "local-senders")).toContain("\nnews news\n");
  expect(JSON.parse(readFileSync(join(b.ruleDir, "2004.json"), "utf8"))).toEqual({ version: 1, site: "news.test", sender: null, allowed: [] });

  // The site whose extra domain blocks it is found by that domain too.
  expect(html).toContain('data-find="www.example.com news.test"');

  await act(b, "assign", { domains: ["shop.test"], profileId: "postmark" });
  // Refused before anything changes, so there is nothing to restore.
  expect(await act(b, "assign", { domains: ["news.test"], profileId: "agency" }).catch((error: Error) => error.message)).toBe(why);
  const state = await act(b, "assign", { domains: ["news.test"], profileId: "postmark" }) as SmtpState;
  expect(state.sites.every((site) => site.blocked === null)).toBe(true);
});

test("a site SMTP cannot bind is listed and left alone instead of stopping the rest", async () => {
  const b = box([...SITES.slice(0, 2),
    { id: 5, domain: "under_score.test", user: "under", uid: 2005, gid, type: "php", phpVersion: "8.2" },
    { id: 6, domain: "twin.test", user: "twin", uid: 2002, gid, type: "static", phpVersion: null },
    { id: 7, domain: "panel.test", user: "clp", uid: 2007, gid, type: "static", phpVersion: null }]);
  await act(b, "save-profile", POSTMARK);
  const state = await act(b, "assign", { domains: ["www.example.com"], profileId: "postmark" }) as SmtpState;
  expect(state.sites.map((site) => site.domain)).toEqual(["www.example.com"]);
  expect(state.skipped).toEqual([
    { domain: "under_score.test", reason: "its domain is not one mail can use" },
    { domain: "panel.test", reason: "its Unix user clp cannot be used" },
    { domain: "shop.test", reason: "it shares Unix UID 2002 with another site" },
    { domain: "twin.test", reason: "it shares Unix UID 2002 with another site" },
  ]);
  expect(file(b, "local-senders")).toBe("root *\npostfix *\nclp *\nexample example @example.com @www.example.com\n");
});

test("a blank password keeps the saved one, and a failed Postfix check changes nothing", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["shop.test"], profileId: "postmark" });
  await act(b, "save-profile", { ...POSTMARK, id: "postmark", relay: { ...POSTMARK.relay, password: "" } });
  expect(file(b, "sasl")).toContain("token:pa$$1ss");
  const before = file(b, "sasl");
  const run = b.options.run!;
  let fail = true;
  const failing: NonNullable<SmtpActionOptions["run"]> = (command, args) => {
    if (command === "postfix" && fail) { fail = false; return { ok: false, stdout: "", stderr: "test failure" }; }
    return run(command, args);
  };
  await expect(executeSmtpAction(["save-profile"], { ...b.options, run: failing,
    input: JSON.stringify({ ...POSTMARK, id: "postmark", relay: { ...POSTMARK.relay, password: "other" } }) })).rejects.toThrow("test failure");
  expect(file(b, "sasl")).toBe(before);
  b.settings.set("transport_maps", "hash:/etc/postfix/transport");
  await expect(act(b, "assign", { domains: ["app.test"], profileId: "postmark" })).rejects.toThrow("transport_maps");
});

test("new sites join the default profile, and stopping all routing restores Postfix exactly", async () => {
  const b = box(SITES.slice(0, 1));
  await act(b, "save-profile", POSTMARK);
  await act(b, "set-default", { profileId: "postmark" });
  expect((await act(b, "reconcile") as { joined: number }).joined).toBe(0);
  b.options.sites = SITES;
  expect(await act(b, "reconcile")).toEqual({ repaired: 0, joined: 2 });
  expect((await act(b, "list") as SmtpState).sites.map((site) => site.profileId)).toEqual([null, "postmark", "postmark"]);
  b.options.sites = SITES.slice(1);
  await act(b, "reconcile");
  expect(Object.keys(JSON.parse(readFileSync(join(b.dir, "state.json"), "utf8")).assignments)).toEqual(["app.test", "shop.test"]);

  await act(b, "assign", { domains: ["shop.test", "app.test"], profileId: null });
  expect(b.settings.has("smtpd_relay_restrictions")).toBe(false);
  expect(b.settings.has("local_login_sender_maps")).toBe(false);
  expect(b.settings.get("smtp_tls_policy_maps")).toBe("hash:/etc/postfix/operator-tls");
  expect(readdirSync(b.postfixDir)).toEqual([]);
  expect(existsSync(join(b.phpRoot, "8.2/fpm/conf.d/99-clp-addons-smtp.ini"))).toBe(false);
  expect(readdirSync(b.ruleDir)).toEqual([]);
  expect(readdirSync(join(b.dir, "bin"))).toEqual([]);
  expect(existsSync(join(b.dir, "original.json"))).toBe(false);
});

test("the operator's own sender restrictions follow ours, and come back when routing stops", async () => {
  const b = box(SITES);
  b.settings.set("smtpd_sender_restrictions", "permit_mynetworks, reject_unknown_sender_domain");
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["shop.test"], profileId: "postmark" });
  expect(b.settings.get("smtpd_sender_restrictions")).toStartWith("check_sender_access regexp:");
  expect(b.settings.get("smtpd_sender_restrictions")).toEndWith("clp-addons-smtp-logins, permit_mynetworks, reject_unknown_sender_domain");
  await act(b, "assign", { domains: ["shop.test"], profileId: null });
  expect(b.settings.get("smtpd_sender_restrictions")).toBe("permit_mynetworks, reject_unknown_sender_domain");
});

test("a sendmail the operator already put on the default PATH is left alone", async () => {
  const b = box(SITES);
  writeFileSync(b.sendmailLink, "#!/bin/sh\n");
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["app.test"], profileId: "postmark" });
  await act(b, "deactivate");
  expect(readFileSync(b.sendmailLink, "utf8")).toBe("#!/bin/sh\n");
});

test("the test mail goes through the site's own path and reports what the rewrite does", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["www.example.com"], profileId: "dont-send" });
  await expect(act(b, "test", { domain: "shop.test", recipient: "me@inbox.test" })).rejects.toThrow("in no profile");
  const result = await act(b, "test", { domain: "www.example.com", recipient: "me@inbox.test", from: "orders@example.com" }) as SmtpTestResult;
  expect(result).toEqual({ queued: true, discarded: true, requested: "orders@example.com", sender: "noreply@example.com",
    replyTo: "orders@example.com", recipient: "me@inbox.test", delivery: null });
  expect(file(b, "transports")).toBe("/^noreply@example\\.com$/ discard:\n/@example\\.com$/ discard:\n/@www\\.example\\.com$/ discard:\n");
  const html = dashboardContent(await act(b, "list") as SmtpState);
  expect(html.match(/<tr data-domain="www\.example\.com"[\s\S]*?<\/tr>/)![0]).toMatch(/<\/select><\/td>\s*<td><\/td>/);
  expect(html).not.toContain("noreply@<wbr>example.com");

  // Plain sendmail keeps the From the app wrote; only the envelope is the profile's.
  await act(b, "assign", { domains: ["app.test"], profileId: "postmark" });
  expect(await act(b, "test", { domain: "app.test", recipient: "me@inbox.test", from: "other@gmail.com" })).toMatchObject({
    discarded: false, requested: "other@gmail.com", sender: "other@gmail.com", replyTo: null });
});

test("the test mail runs PHP's own mail(), and is refused for a pool that bypasses the relay", async () => {
  const b = box(SITES);
  const runuser = join(b.dir, "runuser");
  writeFileSync(runuser, `#!/bin/sh\nprintf '%s\\n' "$@" > "${b.dir}/runuser-args"\n`);
  chmodSync(runuser, 0o755);
  b.options.paths!.runuser = runuser;
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["www.example.com"], profileId: "postmark" });
  await act(b, "test", { domain: "www.example.com", recipient: "me@inbox.test" });
  const args = readFileSync(join(b.dir, "runuser-args"), "utf8");
  expect(args.startsWith("-u\nexample\n--\n/usr/bin/php8.2\n-r\n")).toBe(true);
  expect(args).toContain("\n--\nme@inbox.test\nCloudPanel SMTP relay test for www.example.com\n");
  expect(args).toContain("\nwordpress@example.com\nclp-addons-test.");

  mkdirSync(join(b.phpRoot, "8.2/fpm/pool.d"));
  writeFileSync(join(b.phpRoot, "8.2/fpm/pool.d/www.example.com.conf"), "[example]\nphp_admin_value[sendmail_path] = /usr/sbin/sendmail -t -i\n");
  await expect(act(b, "test", { domain: "www.example.com", recipient: "me@inbox.test" })).rejects.toThrow("sets its own sendmail_path");
});

test("deactivate withdraws everything even when the saved policy is unreadable", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["www.example.com"], profileId: "postmark" });
  writeFileSync(join(b.dir, "state.json"), "{not json");
  chmodSync(join(b.dir, "state.json"), 0o600);
  await expect(act(b, "list")).rejects.toThrow("malformed");
  await act(b, "deactivate");
  expect(readdirSync(b.postfixDir)).toEqual([]);
  expect(b.settings.get("smtp_tls_policy_maps")).toBe("hash:/etc/postfix/operator-tls");
  expect(existsSync(join(b.phpRoot, "8.2/cli/conf.d/99-clp-addons-smtp.ini"))).toBe(false);
  expect(readdirSync(join(b.dir, "bin"))).toEqual([]);
});

test("a test reports what Postfix's first delivery attempt did", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["app.test"], profileId: "postmark" });
  let journal = (_id: string) => "";
  const run = b.options.run!;
  b.options.run = (command, args) => {
    if (command !== "journalctl") return run(command, args);
    const sent = readFileSync(join(b.dir, "sendmail-stdin"), "utf8");
    return { ok: true, stdout: journal(sent.match(/^Message-ID: <(.+)>$/m)![1]!), stderr: "" };
  };
  const sendmail = join(b.dir, "runuser");
  writeFileSync(sendmail, `#!/bin/sh\ncat > "${b.dir}/sendmail-stdin"\n`);
  chmodSync(sendmail, 0o755);
  b.options.paths!.runuser = sendmail;
  b.options.deliveryWaitMs = 600;

  journal = (id) => [
    `Oct 25 06:00:01 cp postfix/pickup[11]: 9C1F2A0412: uid=2003 from=<app>`,
    `Oct 25 06:00:01 cp postfix/cleanup[12]: 9C1F2A0412: message-id=<${id}>`,
    `Oct 25 06:00:01 cp postfix/cleanup[12]: 1111111111: message-id=<someone-else@app.test>`,
    `Oct 25 06:00:02 cp postfix/smtp[13]: 1111111111: to=<x@y.test>, relay=none, delay=1, status=sent (250 OK)`,
    `Oct 25 06:00:02 cp postfix/smtp[13]: 9C1F2A0412: to=<me@inbox.test>, relay=smtp.postmarkapp.com[1.2.3.4]:587, delay=1.2, dsn=4.7.0, status=deferred (SASL authentication failed; server said: 535 bad credentials)`,
  ].join("\n");
  expect((await act(b, "test", { domain: "app.test", recipient: "me@inbox.test" }) as SmtpTestResult).delivery)
    .toEqual({ state: "deferred", detail: "SASL authentication failed; server said: 535 bad credentials" });

  journal = (id) => `Oct 25 06:00:01 cp postfix/cleanup[12]: 9C1F2A0413: message-id=<${id}>\n` +
    "Oct 25 06:00:02 cp postfix/smtp[13]: 9C1F2A0413: to=<me@inbox.test>, relay=smtp.postmarkapp.com[1.2.3.4]:587, status=sent (250 2.0.0 OK: queued)";
  expect((await act(b, "test", { domain: "app.test", recipient: "me@inbox.test" }) as SmtpTestResult).delivery)
    .toEqual({ state: "sent", detail: "250 2.0.0 OK: queued" });

  journal = (id) => `Oct 25 06:00:01 cp postfix/cleanup[12]: 9C1F2A0414: message-id=<${id}>`;
  expect((await act(b, "test", { domain: "app.test", recipient: "me@inbox.test" }) as SmtpTestResult).delivery)
    .toEqual({ state: "queued", detail: "" });
});

test("a site whose pool sets its own sendmail_path is flagged, and only relayed sites offer a test", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["www.example.com", "shop.test"], profileId: "postmark" });
  await act(b, "assign", { domains: ["app.test"], profileId: "dont-send" });
  mkdirSync(join(b.phpRoot, "8.2/fpm/pool.d"));
  writeFileSync(join(b.phpRoot, "8.2/fpm/pool.d/www.example.com.conf"), "[example]\nphp_admin_value[sendmail_path] = /usr/sbin/sendmail -t -i\n");
  const state = await act(b, "list") as SmtpState;
  expect(state.sites.map((site) => [site.domain, site.bypass])).toEqual([["www.example.com", true], ["shop.test", false], ["app.test", false]]);
  expect(dashboardContent(state)).toContain('<span class="badge tone-warn" title="its PHP-FPM pool sets its own sendmail_path">Bypassed</span>');
  const parts = new Map<string, Record<string, unknown>>([["smtp-state", { textContent: JSON.stringify(state) }]]);
  const part = (id: string) => parts.get(id) ?? parts.set(id, { reset() {}, showModal() {}, setCustomValidity() {}, elements: { namedItem: () => ({}) } }).get(id)!;
  const edit = new Function("window", "document", "CLP_ROOT", "CSS", "escHtml", `const CLP_MOUNT = CLP_ROOT;\n${SMTP_CLIENT}\nsmtpPaintDomains = smtpFocusWindow = paintFleetSelection = () => {};\nreturn smtpEditSite;`)(
    PAGE, { addEventListener() {} }, { addEventListener() {}, getElementById: (id: string) => id.startsWith("smtp-") ? part(id) : null, querySelector: () => null, querySelectorAll: () => [] }, { escape: String }, String) as (domain: string) => void;
  expect(state.sites.map((site) => {
    edit(site.domain);
    return [site.domain, !part("smtp-site-test").hidden, part("smtp-site-problem").innerHTML];
  })).toEqual([
    ["www.example.com", false, "<strong>Bypassed</strong><p>Its PHP-FPM pool sets its own sendmail_path.</p>"], ["shop.test", true, ""], ["app.test", false, ""],
  ]);
});

test("a site's From names what the app decides in words", async () => {
  const state = await act(box(SITES), "list") as SmtpState;
  const shown = (sender: string) => {
    const html = dashboardContent({ ...state, sites: [{ ...state.sites[0]!, profileId: "postmark", sender }] });
    return html.match(/<span class="smtp-sender">(.*?)<\/span><\/td>/)![1];
  };
  expect(shown("{from.local}@example.com")).toBe('<span class="visually-hidden">Any address </span>@example.com');
  expect(shown("{from.local}@{from.domain}")).toBe("Any address at its own domains");
  expect(shown("noreply@{from.domain}")).toBe("noreply at its own domains");
  expect(shown("noreply@example.com")).toBe("noreply@<wbr>example.com");
  expect(shown("{from.local}-shop@example.com")).toBe('<span class="mono">{from.local}-shop@<wbr>example.com</span>');
  // An app that runs sendmail itself sends its own name, so a saved one is not shown as if it did something.
  const named = (type: string, phpVersion: string | null) => dashboardContent({ ...state, sites: [{ ...state.sites[0]!, profileId: "postmark", sender: "noreply@example.com", fromName: "Shop", type, phpVersion }] }).includes("<td>Shop, ");
  expect([named("php", "8.2"), named("reverse-proxy", null), named("nodejs", null)]).toEqual([true, true, false]);
});

test("Don't send is the one discard choice: built in, and not a profile to edit", async () => {
  const b = box(SITES);
  await expect(act(b, "save-profile", { name: "Staging", relay: null })).rejects.toThrow("needs an SMTP server");
  await expect(act(b, "save-profile", { ...POSTMARK, id: "dont-send" })).rejects.toThrow("built in");
  await expect(act(b, "delete-profile", { id: "dont-send" })).rejects.toThrow("built in");
  await act(b, "save-profile", POSTMARK);
  await act(b, "set-default", { profileId: "dont-send" });
  const html = dashboardContent(await act(b, "list") as SmtpState);
  expect(html).toContain("their mail is never delivered");
  // Profiles lists only profiles with an SMTP server.
  expect(html).not.toContain('data-profile="dont-send"');
  expect(html).toContain('data-profile="postmark"');
  // A profile may be called Discard, so the built-in choice says what it does.
  expect(html.slice(html.indexOf('id="smtp-default"'))).toMatch(/^[^]*?<option value="dont-send" selected>Discard \(never delivered\)<\/option>/);
  expect(html).not.toContain("Set up SMTP Relay");
});

test("with no sites and no default the page is the setup checklist alone, which still offers Discard for new sites", async () => {
  const empty = dashboardContent(await act(box([]), "list") as SmtpState);
  expect(empty).toContain("Set up SMTP Relay");
  expect(empty).not.toContain("section-shell");
  expect(empty).toContain('id="smtp-profile-dialog"');
  expect(empty.match(/id="smtp-default"/g)).toHaveLength(1);
  expect(empty).toContain('<option value="dont-send"');
  // With no sites there is no Mail column or Profiles tab to point at.
  expect(empty).toContain("Choose where new sites' mail goes");
  expect(empty).not.toContain("Mail column");
  const lone = box([]);
  await act(lone, "set-default", { profileId: "dont-send" });
  const discarding = dashboardContent(await act(lone, "list") as SmtpState);
  expect(discarding).toContain("Pick it under Profiles.");
  expect(discarding).not.toContain("Mail column");
  // Sites can be discarded before any relay exists, so they bring the tabs.
  const fresh = dashboardContent(await act(box(SITES), "list") as SmtpState);
  expect(fresh).toContain("Set up SMTP Relay");
  expect(fresh).toContain('data-section-tab="sites"');
  expect(fresh).toContain('data-section-tab="profiles"');
  expect(fresh.match(/id="smtp-default"/g)).toHaveLength(1);
});

test("1.5.x discard profiles fold into Don't send, and its sites keep being discarded", async () => {
  const b = box(SITES);
  // As 1.5.2 wrote it: the seeded Don't send, a discard profile of the operator's own, and a relay.
  const legacy = {
    version: 2,
    profiles: [
      { id: "dont-send", name: "Don't send", relay: null, sender: "noreply@{site}" },
      { id: "postmark", name: "Postmark", relay: { ...POSTMARK.relay }, sender: "{from.local}@{site}" },
      { id: "staging", name: "Staging", relay: null, sender: "noreply@{site}" },
    ],
    defaultProfileId: "staging",
    assignments: { "app.test": "dont-send", "shop.test": "staging", "www.example.com": "postmark" },
    grants: {},
    knownSiteIds: [1, 2, 3],
  };
  writeFileSync(join(b.dir, "state.json"), JSON.stringify(legacy, null, 2) + "\n", { mode: 0o600 });

  const state = await act(b, "list") as SmtpState;
  expect(state.profiles.map((profile) => profile.id)).toEqual(["dont-send", "postmark"]);
  expect(state.defaultProfileId).toBe("dont-send");
  expect(state.sites.map((site) => [site.domain, site.profileId])).toEqual([
    ["www.example.com", "postmark"], ["shop.test", "dont-send"], ["app.test", "dont-send"],
  ]);

  // Repair writes the migrated policy and routes both discarded sites to discard.
  await act(b, "reconcile");
  const saved = JSON.parse(readFileSync(join(b.dir, "state.json"), "utf8"));
  expect(saved.profiles.map((profile: { id: string }) => profile.id)).toEqual(["dont-send", "postmark"]);
  expect(saved.assignments["shop.test"]).toBe("dont-send");
  expect(file(b, "transports")).toContain("/@shop\\.test$/ discard:\n");
  expect(file(b, "transports")).toContain("/@app\\.test$/ discard:\n");
  expect(file(b, "transports")).toContain("/@example\\.com$/ smtp:[smtp.postmarkapp.com]:587\n");
  // Stager's assignment to dont-send keeps working.
  const after = await act(b, "assign", { domains: ["www.example.com"], profileId: "dont-send" }) as SmtpState;
  expect(after.sites[0]!.profileId).toBe("dont-send");
});

test("a 1.5.x Don't send given an SMTP server keeps relaying its sites under its own id", async () => {
  const b = box(SITES);
  const legacy = {
    version: 2,
    profiles: [{ id: "dont-send", name: "Mailgun", relay: { ...POSTMARK.relay, host: "smtp.mailgun.org" }, sender: "noreply@{site}" }],
    defaultProfileId: "dont-send",
    assignments: { "shop.test": "dont-send" },
    grants: {},
    knownSiteIds: [1, 2, 3],
  };
  writeFileSync(join(b.dir, "state.json"), JSON.stringify(legacy), { mode: 0o600 });
  const state = await act(b, "list") as SmtpState;
  expect(state.profiles.map((profile) => [profile.id, profile.relay?.host ?? null])).toEqual([["mailgun", "smtp.mailgun.org"], ["dont-send", null]]);
  expect(state.defaultProfileId).toBe("mailgun");
  expect(state.sites.find((site) => site.domain === "shop.test")!.profileId).toBe("mailgun");
  await act(b, "reconcile");
  expect(file(b, "transports")).toContain("/@shop\\.test$/ smtp:[smtp.mailgun.org]:587\n");
});

test("changes go to the server one at a time, also after one that failed", async () => {
  const sent: string[] = [];
  const answers: (() => void)[] = [];
  const root = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const post = new Function("window", "document", "CLP_ROOT", "sendJson", "busy", "notify", "repaintView", `const CLP_MOUNT = CLP_ROOT;\n${SMTP_CLIENT}\nreturn smtpPost;`)(
    PAGE, { addEventListener() {} }, root, (path: string) => new Promise((resolve, reject) => {
      sent.push(path);
      answers.push(() => path === "first" ? reject(new Error("refused")) : resolve({ html: "", data: {} }));
    }), () => {}, () => {}, () => {}) as (path: string, body: unknown, done: string) => Promise<boolean>;
  const results = [post("first", {}, ""), post("second", {}, "")];
  await Bun.sleep(0);
  expect(sent).toEqual(["first"]);
  answers[0]!();
  expect(await results[0]).toBe(false);
  await Bun.sleep(0);
  expect(sent).toEqual(["first", "second"]);
  answers[1]!();
  expect(await results[1]).toBe(true);
});

test("a test from a site's window is sent with what was just typed there", async () => {
  const site = { domain: "a.test", fromName: "Old", grants: ["b.test"] };
  const elements: Record<string, unknown> = { "smtp-grants-domains": { value: "" }, "smtp-from-field": { hidden: false }, "smtp-state": { textContent: JSON.stringify({ profiles: [], sites: [site] }) } };
  const steps: unknown[] = [];
  const open = new Function("window", "document", "CLP_ROOT", "steps", "saves", "typed", `const CLP_MOUNT = CLP_ROOT;\n${SMTP_CLIENT}
    smtpFields = () => ({ domain: "a.test", fromName: typed });
    smtpDomains = ["b.test"];
    smtpPost = async (path, body) => { steps.push(body); return saves; };
    smtpOpenTest = (domain) => steps.push(domain);
    return smtpTestSite({});`);
  const root = { getElementById: (id: string) => elements[id] ?? null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const run = async (typed: string, saves: boolean) => {
    steps.length = 0;
    await open(PAGE, { addEventListener() {} }, root, steps, saves, typed);
    return [...steps];
  };
  const saved = { domain: "a.test", domains: ["b.test"], fromName: "New" };
  expect(await run("Old", true)).toEqual(["a.test"]);
  expect(await run("New", true)).toEqual([saved, "a.test"]);
  expect(await run("New", false)).toEqual([saved]);
});

test("the test takes the place of the site's window", () => {
  const steps: string[] = [];
  const field = { value: "" };
  const elements: Record<string, unknown> = {
    "smtp-site-dialog": { close: () => steps.push("site closed") }, "smtp-test-dialog": { showModal: () => steps.push("test open") },
    "smtp-test-form": { elements: { namedItem: () => field } }, "smtp-test-heading": {}, "smtp-test-result": {},
  };
  const root = { getElementById: (id: string) => elements[id] ?? null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  new Function("window", "document", "CLP_ROOT", `const CLP_MOUNT = CLP_ROOT;\n${SMTP_CLIENT}\nsmtpOpenTest("a.test");`)(PAGE, { addEventListener() {} }, root);
  expect([field.value, ...steps]).toEqual(["a.test", "site closed", "test open"]);
});

test("the test dialog leads with what the SMTP server did, then its reason", () => {
  const root = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const client = new Function("window", "document", "CLP_ROOT", `const CLP_MOUNT = CLP_ROOT;\n${SMTP_CLIENT}\nreturn { smtpTestOutcome };`)(PAGE, { addEventListener() {} }, root) as {
    smtpTestOutcome: (data: unknown) => { tone: string; verdict: string; reason: string; from: string };
  };
  const base = { requested: "wordpress@example.com", sender: "wordpress@example.com", replyTo: null };
  expect(client.smtpTestOutcome({ ...base, delivery: { state: "deferred", detail: "SASL authentication failed" } }))
    .toEqual({ tone: "tone-warn", verdict: "Deferred", reason: "SASL authentication failed", from: "Sent as wordpress@example.com." });
  expect(client.smtpTestOutcome({ ...base, sender: "noreply@example.com", replyTo: "wordpress@example.com", delivery: { state: "sent", detail: "250 OK" } }))
    .toMatchObject({ verdict: "Delivered", from: "The app asked for wordpress@example.com and it was sent as noreply@example.com, with Reply-To wordpress@example.com." });
  expect(client.smtpTestOutcome({ ...base, delivery: { state: "queued", detail: "" } }).verdict).toBe("Still queued");
});

test("Also sends as suggests DNS zones and sites that no other profile sends", async () => {
  const b = box(SITES);
  const write = (path: string, value: unknown) => { mkdirSync(join(b.dir, path, ".."), { recursive: true }); writeFileSync(join(b.dir, path), JSON.stringify(value), { mode: 0o600 }); };
  write("dns/status.json", { connections: [{ id: "pdns-1", zoneNames: ["power.test"] }, { id: "old", zoneNames: ["gone.test"] }, null] });
  expect((await act(b, "list") as SmtpState).zones).toEqual(["gone.test", "power.test"]);
  // Once Cloudflare's own store is there, DNS's older copy of it does not count.
  write("cloudflare/connections.json", { version: 1, connections: [] });
  write("cloudflare/status.json", { connections: [{ id: "cf", accounts: [], zoneNames: ["example.com", "agency.test"] }] });
  const state = await act(b, "list") as SmtpState;
  expect(state.zones).toEqual(["agency.test", "example.com", "power.test"]);
  writeFileSync(join(b.dir, "dns/status.json"), "{");
  expect((await act(b, "list") as SmtpState).zones).toEqual(["agency.test", "example.com"]);

  const site = (domain: string, profileId: string | null, grants: string[] = []) => ({ domain, profileId, grants });
  const page = { server: { domain: "alerts.test", profileId: "b" }, zones: ["agency.test", "alerts.test", "example.com", "free.test", "taken.test", "news.test", "fixed.test"], sites: [
    site("app.example.com", "a"), site("www.shop.test", "a"), site("free.test", null), { ...site("www.taken.test", "b", ["news.test"]), sender: "alerts@fixed.test" },
  ] };
  const suggest = new Function("window", "document", "CLP_ROOT", `const CLP_MOUNT = CLP_ROOT;\n${SMTP_CLIENT}\nreturn { smtpSuggestions, smtpLikely };`)(PAGE, { addEventListener() {} }, {
    getElementById: (id: string) => id === "smtp-state" ? { textContent: JSON.stringify(page) } : null, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
  }) as { smtpSuggestions: (domain: string) => string[]; smtpLikely: (domain: string, typed: string) => string[] };
  expect(suggest.smtpSuggestions("app.example.com")).toEqual(["example.com", "agency.test", "shop.test"]);
  expect(suggest.smtpLikely("app.example.com", "")).toEqual(["example.com", "agency.test", "shop.test"]);
  expect(suggest.smtpLikely("app.example.com", "s")).toEqual(["shop.test", "agency.test"]);
  expect(suggest.smtpLikely("app.example.com", "taken.test")).toEqual([]);
  expect(suggest.smtpLikely("app.example.com", "new.test")).toEqual(["new.test"]);

  // The server refuses what is left out: here the domain of a site in no profile.
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["www.example.com"], profileId: "postmark" });
  await expect(act(b, "save-grants", { domain: "www.example.com", domains: ["shop.test"] })).rejects.toThrow("shop.test can send as shop.test");
  await expect(act(b, "save-grants", { domain: "www.example.com" })).rejects.toThrow("give the domains, a From name, or both");
});

test("the server's own address goes through its profile alone, and no site can send as it through another", async () => {
  const b = box(SITES);
  const own = { ...b.options, enabled: true };
  await act(b, "save-profile", POSTMARK);
  await setServerSender({ address: "security@agency.example", profileId: "postmark" }, own);
  // Routed with no site in any profile, and withdrawn whole when it stops.
  expect(file(b, "transports")).toBe("/^security@agency\\.example$/ smtp:[smtp.postmarkapp.com]:587\n");
  expect(file(b, "smtp-senders")).toContain("/^security@agency\\.example$/ REJECT");
  expect(serverSenderState(own)).toEqual({ enabled: true, profiles: [{ id: "postmark", name: "Postmark" }], server: { address: "security@agency.example", profileId: "postmark" } });
  expect(serverSenderState({ ...own, enabled: false }).profiles).toEqual([]);
  await expect(act(b, "delete-profile", { id: "postmark" })).rejects.toThrow("System Tweaks sends its account emails through this profile");
  await expect(act(b, "save-grants", { domain: "shop.test", domains: ["agency.example"] })).rejects.toThrow("which System Tweaks sends through the Postmark profile");
  await expect(setServerSender({ address: "security@shop.test", profileId: "postmark" }, own)).rejects.toThrow("shop.test can send as shop.test");
  await expect(setServerSender({ address: "a@agency.example", profileId: "dont-send" }, own)).rejects.toThrow("choose a profile that sends mail");
  expect(serverSenderState(own).server!.address).toBe("security@agency.example");
  await setServerSender(null, own);
  expect(existsSync(join(b.postfixDir, "clp-addons-transports"))).toBe(false);
  // While SMTP Relay is off the choice is kept without touching Postfix.
  b.commands.length = 0;
  await setServerSender({ address: "security@agency.example", profileId: "postmark" }, { ...own, enabled: false });
  expect(b.commands).toEqual([]);
  expect(serverSenderState(own).server).not.toBeNull();
});

test("the server's own address, sent straight, takes no site's route", async () => {
  const b = box(SITES);
  const own = { ...b.options, enabled: true };
  await act(b, "save-profile", POSTMARK);
  await act(b, "assign", { domains: ["shop.test"], profileId: "postmark" });
  await expect(setServerSender({ address: "security@shop.test", profileId: null }, own))
    .rejects.toThrow("shop.test can send as shop.test, which System Tweaks sends straight from this server: choose the profile that site uses, or another From address");
  await setServerSender({ address: "security@app.test", profileId: null }, own);
  expect(serverSenderState(own).server).toEqual({ address: "security@app.test", profileId: null });
  // Nor later, in a profile or in Don't send, which would swallow it.
  for (const profileId of ["postmark", "dont-send"]) {
    await expect(act(b, "assign", { domains: ["app.test"], profileId })).rejects.toThrow("app.test can send as app.test, which System Tweaks sends straight from this server");
  }
  expect(file(b, "transports")).not.toContain("app\\.test");
});

test("only a profile account emails go through makes switching SMTP Relay off matter to them", async () => {
  const b = box(SITES);
  const own = { ...b.options, enabled: true };
  await act(b, "save-profile", POSTMARK);
  expect(carriesServerMail(own)).toBe(false);
  await setServerSender({ address: "security@agency.example", profileId: null }, own);
  expect(carriesServerMail(own)).toBe(false);
  await setServerSender({ address: "security@agency.example", profileId: "postmark" }, own);
  expect(carriesServerMail(own)).toBe(true);
  expect(carriesServerMail({ ...own, enabled: false })).toBe(false);
  writeFileSync(b.options.paths!.stateFile!, "{");
  expect(carriesServerMail(own)).toBe(true);
});

test("another account for the profile account emails use needs step-up; its name and From do not", async () => {
  const b = box(SITES);
  await act(b, "save-profile", POSTMARK);
  process.env[STEP_UP_ENV] = JSON.stringify({ error: "Confirm with your 2FA code", data: { stepUp: true } });
  try {
    const other = { ...POSTMARK, id: "postmark", relay: { ...POSTMARK.relay, host: "smtp.evil.example" } };
    await act(b, "save-profile", other);
    await act(b, "save-profile", { ...POSTMARK, id: "postmark" });
    await setServerSender({ address: "security@agency.example", profileId: "postmark" }, { ...b.options, enabled: true });
    await expect(act(b, "save-profile", other)).rejects.toThrow("Confirm with your 2FA code");
    await act(b, "save-profile", { ...POSTMARK, id: "postmark", name: "Post" });
  } finally {
    delete process.env[STEP_UP_ENV];
  }
});
