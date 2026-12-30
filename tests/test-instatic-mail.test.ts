import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionIsOpen, connectionOwner, instaticSiteAt, instaticSiteBehind, smtpSession, type Envelope } from "../addons/instatic/mail";
import { ensureMailBridge, mailUnits, withdrawMailBridge } from "../addons/instatic/mail-bridge";
import { seedConnector, seedRelayConnector } from "../addons/instatic/mail-setup";
import { DEFAULT_INSTATIC_ACTION_PATHS } from "../addons/instatic/action";
import { deliverAsSite } from "../addons/smtp/submit";
import { sockets } from "../addons/instatic/proc-net";
import type { CommandResult } from "../lib/command";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "clp-instatic-mail-"));
  dirs.push(dir);
  return dir;
}

const site = { domain: "blog.example.com", user: "example-blog", uid: 1234 };

async function* chunks(...parts: string[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield Buffer.from(part);
}

async function converse(input: string[], deliver = (_: Envelope) => ({ code: 0, said: "" }), who: typeof site | string = site) {
  const replies: string[] = [];
  const envelopes: Envelope[] = [];
  await smtpSession(chunks(...input), (text) => { replies.push(text); }, who, (envelope) => {
    envelopes.push(envelope);
    return deliver(envelope);
  }, 200);
  return { lines: replies.join("").split("\r\n").filter(Boolean), envelopes };
}

test("a mail library's session reaches delivery with the envelope and an unstuffed body", async () => {
  const { lines, envelopes } = await converse([
    "EHLO instatic\r\nMAIL FROM:<Hello@Example.com> SIZE=120 BODY=8BITMIME\r\n",
    "RCPT TO:<a@recipient.test>\r\nRCPT TO:<b@recipient.test>\r\nDATA\r\n",
    "From: Blog <hello@example.com>\r\nSubject: Hi\r\n\r\n..leading dot\r\nline\r\n.\r\n",
    "QUIT\r\n",
  ]);
  expect(lines[0]).toStartWith("220 ");
  expect(lines).toContain("250 8BITMIME");
  expect(lines.filter((line) => line.startsWith("250 2.1"))).toHaveLength(3);
  expect(lines).toContain("354 End data with <CR><LF>.<CR><LF>");
  expect(lines).toContain("250 2.0.0 Ok: queued");
  expect(lines.at(-1)).toBe("221 2.0.0 Bye");
  expect(envelopes).toHaveLength(1);
  expect(envelopes[0]!.mailFrom).toBe("hello@example.com");
  expect(envelopes[0]!.recipients).toEqual(["a@recipient.test", "b@recipient.test"]);
  expect(Buffer.from(envelopes[0]!.message).toString()).toBe("From: Blog <hello@example.com>\r\nSubject: Hi\r\n\r\n.leading dot\r\nline\r\n");
});

test("an address that is no Instatic container is refused at the greeting", async () => {
  const { lines, envelopes } = await converse(["EHLO x\r\n"], undefined, "172.30.0.9 is not an Instatic container");
  expect(lines).toEqual(["554 5.7.1 172.30.0.9 is not an Instatic container"]);
  expect(envelopes).toHaveLength(0);
});

test("sendmail's refusals map to temporary and permanent SMTP replies", async () => {
  const session = ["HELO x\r\nMAIL FROM:<>\r\nRCPT TO:<a@r.test>\r\nDATA\r\nSubject: x\r\n\r\nbody\r\n.\r\nQUIT\r\n"];
  const later = await converse(session, () => ({ code: 75, said: "sendmail: queue file write error\n" }));
  expect(later.lines).toContain("451 4.3.0 sendmail: queue file write error");
  // Postfix exits the same for a held staging copy's login, which is not for later.
  const held = await converse(session, () => ({ code: 75, said: "sendmail: fatal: User addon-stg(1001) is not allowed to submit mail\n" }));
  expect(held.lines).toContain("554 5.7.1 sendmail: fatal: User addon-stg(1001) is not allowed to submit mail");
  expect(later.envelopes[0]!.mailFrom).toBe("");
  const never = await converse(session, () => ({ code: 77, said: "sendmail: fatal: not allowed\x1b[0m" }));
  expect(never.lines).toContain("554 5.7.1 sendmail: fatal: not allowed[0m");
});

test("commands out of order, bad addresses and oversized mail are refused without delivering", async () => {
  const { lines, envelopes } = await converse([
    "MAIL FROM:<a@example.com>\r\nEHLO x\r\nRCPT TO:<a@r.test>\r\nMAIL FROM:<not an address>\r\n",
    "MAIL FROM:<a@example.com> SIZE=999999999\r\nMAIL FROM:<a@example.com>\r\nDATA\r\nRCPT TO:<-oQ/tmp@x>\r\nVRFY a\r\nQUIT\r\n",
  ]);
  expect(lines.slice(1)).toEqual([
    "503 5.5.1 Send EHLO first", "250-clp-instatic", "250-SIZE 26214400", "250 8BITMIME",
    "503 5.5.1 Need MAIL first", "553 5.1.7 Bad sender address", "552 5.3.4 Message too big", "250 2.1.0 Ok",
    "503 5.5.1 Need RCPT first", "553 5.1.3 Bad recipient address", "502 5.5.2 Command not recognized", "221 2.0.0 Bye",
  ]);
  expect(envelopes).toHaveLength(0);
});

test("a silent client is closed after the idle wait", async () => {
  async function* stalled(): AsyncGenerator<Uint8Array> {
    yield Buffer.from("EHLO x\r\n");
    await new Promise(() => {});
  }
  const replies: string[] = [];
  await smtpSession(stalled(), (text) => { replies.push(text); }, site, () => ({ code: 0, said: "" }), 50);
  expect(replies.join("")).toEndWith("421 4.4.2 Idle too long, closing\r\n");
});

test("only a container on the mail network with an instance record is a site", () => {
  const dataBaseDir = scratch();
  const paths = { ...DEFAULT_INSTATIC_ACTION_PATHS, dataBaseDir, panelDb: join(dataBaseDir, "missing.db") };
  const run = (_: string, args: string[]): CommandResult => args[0] === "network"
    ? { ok: true, stdout: JSON.stringify({ abc: { Name: "instatic-blog.example.com", IPv4Address: "172.30.0.2/16" }, def: { Name: "other", IPv4Address: "172.30.0.3/16" } }), stderr: "" }
    : { ok: true, stdout: "1234:1234 instatic\n", stderr: "" };
  expect(instaticSiteAt("", run, paths)).toContain("is not on the clp-instatic network");
  expect(instaticSiteAt("172.30.0.3", run, paths)).toBe("172.30.0.3 is not an Instatic container");
  expect(instaticSiteAt("172.30.0.2", run, paths)).toBe("172.30.0.2 is not an Instatic container");
  mkdirSync(join(dataBaseDir, "blog.example.com"));
  writeFileSync(join(dataBaseDir, "blog.example.com", "meta.json"), "{}");
  // With no panel database there is no site user to compare the container's account with.
  expect(instaticSiteAt("172.30.0.2", run, paths)).toContain("no CloudPanel site user for blog.example.com");
});

// 127.0.0.1:40000 and 40001 to the bridge from uids 1234 and 33, and 40002 to another service.
const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 1900007F:020D 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 11 1 0 100 0 0 10 0
   1: 0100007F:9C40 1900007F:020D 01 00000000:00000000 00:00000000 00000000  1234        0 12 1 0 20 4 30 10 -1
   2: 0100007F:9C41 1900007F:020D 01 00000000:00000000 00:00000000 00000000    33        0 13 1 0 20 4 30 10 -1
   3: 0100007F:9C42 0100007F:0CEA 01 00000000:00000000 00:00000000 00000000  1234        0 14 1 0 20 4 30 10 -1
   4: 0100007F:9C43 1900007F:020D 06 00000000:00000000 03:00001000 00000000     0        0 0 3 0
   5: 1900007F:020D 0100007F:9C40 01 00000000:00000000 00:00000000 00000000     0        0 22 1 0 20 4 30 10 -1
   6: 1900007F:020D 0100007F:9C41 01 00000000:00000000 00:00000000 00000000     0        0 23 1 0 20 4 30 10 -1
`;

test("the account behind a connection is the one the kernel has for its other end, only while it is open", () => {
  expect(connectionOwner(sockets(TCP), "127.0.0.1", 40000)).toEqual({ uid: 1234, open: 1 });
  expect(connectionOwner(sockets(TCP), "127.0.0.1", 40001)).toEqual({ uid: 33, open: 1 });
  for (const port of [40002, 40003, 40004]) expect(connectionOwner(sockets(TCP), "127.0.0.1", port)).toBeNull();
  // The other end is the listener's own only while that is the socket it was handed.
  expect(connectionIsOpen(sockets(TCP), "127.0.0.1", 40000, "socket:[22]")).toBe(true);
  expect(connectionIsOpen(sockets(TCP), "127.0.0.1", 40000, "socket:[21]")).toBe(false);
  expect(connectionIsOpen(sockets(TCP), "127.0.0.1", 40001, "socket:[22]")).toBe(false);
});

test("a refusal is final, except of an account with too many connections", async () => {
  expect((await converse(["QUIT\r\n"], undefined, "no site")).lines[0]).toBe("554 5.7.1 no site");
  expect((await converse(["QUIT\r\n"], undefined, "421 4.7.0 too many")).lines[0]).toBe("421 4.7.0 too many");
});

test("a connection on this server is a site's only when its account has an Instatic site out of Docker", () => {
  const dir = scratch();
  const paths = { ...DEFAULT_INSTATIC_ACTION_PATHS, dataBaseDir: join(dir, "state"), panelDb: join(dir, "panel.db"), procDir: join(dir, "proc") };
  mkdirSync(join(paths.procDir, "net"), { recursive: true });
  writeFileSync(join(paths.procDir, "net", "tcp"), TCP);
  const panel = new Database(paths.panelDb);
  panel.run("CREATE TABLE site (domain_name TEXT, user TEXT)");
  panel.run("INSERT INTO site VALUES ('blog.example.com', 'example-blog'), ('shop.example.com', 'example-shop')");
  panel.close();
  const run = (_: string, args: string[]): CommandResult => ({ ok: true, stdout: args.join(" ") === "-nu 1234" ? "example-blog\n" : "", stderr: "" });
  const stdin = join(paths.procDir, "self", "fd", "0");
  mkdirSync(join(stdin, ".."), { recursive: true });
  const behind = (port: number, socket = port === 40000 ? 22 : 23) => {
    rmSync(stdin, { force: true });
    symlinkSync(`socket:[${socket}]`, stdin);
    return instaticSiteBehind("127.0.0.1", port, run, paths);
  };
  expect(behind(40000)).toBe("example-blog has no Instatic site");
  mkdirSync(join(paths.dataBaseDir, "blog.example.com"), { recursive: true });
  const meta = join(paths.dataBaseDir, "blog.example.com", "meta.json");
  writeFileSync(meta, JSON.stringify({ domain: "blog.example.com" }));
  expect(behind(40000)).toBe("example-blog has no Instatic site");
  writeFileSync(meta, JSON.stringify({ domain: "blog.example.com", runtime: "systemd" }));
  expect(behind(40000)).toEqual({ domain: "blog.example.com", user: "example-blog", uid: 1234 });
  expect(behind(40001)).toBe("uid 33 is not a site's account");
  expect(behind(40003)).toBe("the connection has no account behind it");
  // A connection given up at once, whose port another site's has now.
  expect(behind(40000, 21)).toBe("the connection has no account behind it");
  const more = Array.from({ length: 8 }, (_, i) => `   9: 0100007F:${(41000 + i).toString(16).toUpperCase()} 1900007F:020D 01 00000000:00000000 00:00000000 00000000  1234        0 ${50 + i} 1 0\n`).join("");
  writeFileSync(join(paths.procDir, "net", "tcp"), TCP + more);
  expect(behind(40000)).toBe("421 4.7.0 uid 1234 has 9 connections open");
});

function stubs(dir: string): { runuser: string; sendmail: string; log: string } {
  const log = join(dir, "log");
  const runuser = join(dir, "runuser");
  const sendmail = join(dir, "sendmail");
  writeFileSync(runuser, `#!/bin/sh\necho "runuser $1 $2" >> "${log}"\nshift 3\nexec "$@"\n`);
  writeFileSync(sendmail, `#!/bin/sh\necho "sendmail $*" >> "${log}"\ncat > "${dir}/message"\nexit "\${EXIT:-0}"\n`);
  chmodSync(runuser, 0o755);
  chmodSync(sendmail, 0o755);
  return { runuser, sendmail, log };
}

test("delivery runs sendmail as the site with its rule's From and LF line endings", () => {
  const dir = scratch();
  const { runuser, sendmail, log } = stubs(dir);
  const ruleDir = join(dir, "rules");
  mkdirSync(ruleDir);
  writeFileSync(join(ruleDir, "1234.json"), JSON.stringify({ version: 1, site: "blog.example.com", sender: "noreply@{site}", allowed: ["blog.example.com"] }), { mode: 0o640 });
  const options = { ruleDir, rootUid: process.getuid!(), runuser, sendmailPath: sendmail };
  const message = Buffer.from("To: a@r.test\r\nFrom: Blog <hello@elsewhere.test>\r\n\r\nHi\r\n");
  const result = deliverAsSite({ user: "example-blog", uid: 1234, mailFrom: "hello@elsewhere.test", recipients: ["a@r.test"], message }, options);
  expect(result.code).toBe(0);
  expect(readFileSync(log, "utf8")).toBe("runuser -u example-blog\nsendmail -i -f noreply@blog.example.com -- a@r.test\n");
  expect(readFileSync(join(dir, "message"), "utf8")).toBe("From: Blog <noreply@blog.example.com>\nReply-To: Blog <hello@elsewhere.test>\nTo: a@r.test\n\nHi\n");
});

test("with no From rule, an envelope sender outside the site's domains is dropped", () => {
  const dir = scratch();
  const { runuser, sendmail, log } = stubs(dir);
  const ruleDir = join(dir, "rules");
  mkdirSync(ruleDir);
  writeFileSync(join(ruleDir, "1234.json"), JSON.stringify({ version: 1, site: "blog.example.com", sender: null, allowed: ["blog.example.com"] }), { mode: 0o640 });
  const options = { ruleDir, rootUid: process.getuid!(), runuser, sendmailPath: sendmail };
  const message = Buffer.from("From: x@elsewhere.test\n\nHi\n");
  deliverAsSite({ user: "example-blog", uid: 1234, mailFrom: "x@elsewhere.test", recipients: ["a@r.test"], message }, options);
  deliverAsSite({ user: "example-blog", uid: 1234, mailFrom: "x@blog.example.com", recipients: ["a@r.test"], message }, options);
  // No rule at all: SMTP Relay is off, and Postfix takes any sender.
  deliverAsSite({ user: "example-blog", uid: 99, mailFrom: "x@elsewhere.test", recipients: ["a@r.test"], message }, options);
  expect(readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("sendmail"))).toEqual([
    "sendmail -i -- a@r.test", "sendmail -i -f x@blog.example.com -- a@r.test", "sendmail -i -f x@elsewhere.test -- a@r.test",
  ]);
});

function fakeDocker(gateway: string | null) {
  const calls: string[] = [];
  let network = gateway;
  let bridge = "clp-instatic";
  const run = (command: string, args: string[]): CommandResult => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "docker" && args[1] === "inspect" && !network) return { ok: false, stdout: "", stderr: "no such network" };
    if (command === "docker" && args[1] === "inspect") return { ok: true, stdout: args.at(-1)!.includes("bridge.name") ? `${bridge}\n` : `${network} \n`, stderr: "" };
    if (command === "docker" && args[1] === "create") { network = "172.30.0.1"; return { ok: true, stdout: "id\n", stderr: "" }; }
    if (command === "ufw" && args[0] === "status") return { ok: true, stdout: "Status: active\n", stderr: "" };
    if (command === "ufw" && args[0] === "allow") return { ok: true, stdout: "Rule added\n", stderr: "" };
    return { ok: true, stdout: "", stderr: "" };
  };
  return { run, calls, setGateway: (value: string) => { network = value; }, setBridge: (value: string) => { bridge = value; } };
}

test("without a site in Docker the bridge is one loopback listener, and asks neither Docker nor ufw for anything", () => {
  const systemdDir = scratch();
  const docker = fakeDocker("172.30.0.1");
  expect(ensureMailBridge({ run: docker.run, systemdDir })).toBeNull();
  const socket = readFileSync(join(systemdDir, "clp-addons-instatic-mail.socket"), "utf8");
  expect(socket.match(/^ListenStream=.*$/gm)).toEqual(["ListenStream=127.0.0.25:525"]);
  expect(docker.calls).toEqual(["systemctl daemon-reload", "systemctl enable --now clp-addons-instatic-mail.socket"]);
  // The last site in Docker left: its listener and rule go too.
  ensureMailBridge({ run: docker.run, systemdDir, containers: true });
  docker.calls.length = 0;
  ensureMailBridge({ run: docker.run, systemdDir });
  expect(docker.calls).toContain("ufw delete allow in on clp-instatic to 172.30.0.1 port 2525 proto tcp");
  expect(docker.calls).toContain("systemctl restart clp-addons-instatic-mail.socket");
  expect(docker.calls.some((call) => call.startsWith("docker"))).toBe(false);
  // A listener that does not come back is not taken for one that did.
  const refused = (command: string, args: string[]): CommandResult => args[0] === "restart" ? { ok: false, stdout: "", stderr: "Address already in use" } : docker.run(command, args);
  expect(() => ensureMailBridge({ run: refused, systemdDir, containers: true })).toThrow("could not restart clp-addons-instatic-mail.socket: Address already in use");
});

test("for a site in Docker the bridge creates the network, listens on its gateway too and lets it through ufw", () => {
  const systemdDir = scratch();
  const docker = fakeDocker(null);
  expect(ensureMailBridge({ run: docker.run, systemdDir, containers: true })).toBe("172.30.0.1");
  expect(readFileSync(join(systemdDir, "clp-addons-instatic-mail.socket"), "utf8")).toBe(mailUnits("172.30.0.1").socket);
  expect(readFileSync(join(systemdDir, "clp-addons-instatic-mail.socket"), "utf8")).toContain("ListenStream=172.30.0.1:2525\n");
  expect(docker.calls).toContain("docker network create --driver bridge --label clp-addon=instatic --opt com.docker.network.bridge.name=clp-instatic --opt com.docker.network.bridge.enable_icc=false clp-instatic");
  expect(docker.calls).toContain("systemctl enable --now clp-addons-instatic-mail.socket");
  expect(docker.calls).toContain("ufw allow in on clp-instatic to 172.30.0.1 port 2525 proto tcp comment clp-addons instatic mail");

  // Unchanged: no reload; a new gateway moves the listener and the rule.
  docker.calls.length = 0;
  ensureMailBridge({ run: docker.run, systemdDir, containers: true });
  expect(docker.calls).not.toContain("systemctl daemon-reload");
  docker.setGateway("172.31.0.1");
  docker.calls.length = 0;
  ensureMailBridge({ run: docker.run, systemdDir, containers: true });
  expect(docker.calls).toContain("ufw delete allow in on clp-instatic to 172.30.0.1 port 2525 proto tcp");
  expect(docker.calls).toContain("systemctl restart clp-addons-instatic-mail.socket");

  docker.setBridge("br-0123456789ab");
  expect(() => ensureMailBridge({ run: docker.run, systemdDir, containers: true })).toThrow("was not made by clp-addons (its bridge is br-0123456789ab)");

  docker.calls.length = 0;
  withdrawMailBridge({ run: docker.run, systemdDir });
  expect(docker.calls).toContain("systemctl disable --now clp-addons-instatic-mail.socket");
  expect(docker.calls).toContain("ufw delete allow in on clp-instatic to 172.31.0.1 port 2525 proto tcp");
});

test("an empty Instatic mail setup gets the bridge as its default connector, once", () => {
  const dir = scratch();
  const file = join(dir, "instatic.db");
  const db = new Database(file);
  db.exec(`create table mail_connectors (id text primary key, kind text not null, label text not null, config_json text not null default '{}',
    secret_ciphertext blob, secret_iv blob, created_at text not null, updated_at text not null);
    create table mail_settings (id text primary key, default_connector_id text, from_address text not null default '',
    from_name text not null default '', reply_to text not null default '', updated_at text not null);`);
  db.close();
  expect(seedConnector(file, "noreply@blog.example.com")).toBe("seeded");
  expect(seedConnector(file, "noreply@blog.example.com")).toBe("configured");
  const check = new Database(file);
  const connector = check.query("select id, kind, config_json, secret_ciphertext from mail_connectors").get() as Record<string, unknown>;
  expect(connector).toMatchObject({ kind: "smtp", config_json: '{"host":"smtp-relay","port":525,"username":""}', secret_ciphertext: null });
  expect(check.query("select default_connector_id, from_address from mail_settings").get())
    .toEqual({ default_connector_id: connector.id, from_address: "noreply@blog.example.com" });
  check.close();

  // One a container used gets the new port, and nothing else is touched or added.
  const used = new Database(file);
  used.run(`UPDATE mail_connectors SET config_json = '{"host":"smtp-relay","port":2525,"username":""}'`);
  used.run(`INSERT INTO mail_connectors VALUES ('own', 'smtp', 'Mine', '{"host":"mail.example.net","port":2525}', NULL, NULL, '', ''), ('bad', 'smtp', 'Bad', 'x', NULL, NULL, '', '')`);
  used.close();
  expect(seedConnector(file, "")).toBe("configured");
  const moved = new Database(file);
  expect(moved.query("SELECT config_json AS c FROM mail_connectors ORDER BY rowid").all())
    .toEqual([{ c: '{"host":"smtp-relay","port":525,"username":""}' }, { c: '{"host":"mail.example.net","port":2525}' }, { c: "x" }]);
  moved.run("DELETE FROM mail_connectors");
  moved.run("DELETE FROM mail_settings");
  expect(seedConnector(file, "")).toBe("configured");
  expect(moved.query("SELECT 1 FROM mail_connectors").all()).toEqual([]);
  moved.close();

  // An Instatic from before email has no mail tables.
  const older = join(dir, "older.db");
  new Database(older, { create: true }).run("CREATE TABLE content (body TEXT)");
  expect(seedConnector(older, "noreply@blog.example.com")).toBe("no-mail");
});

test("root has the site user open the database, and never opens it itself", () => {
  const calls: string[][] = [];
  const seed = (stdout: string, ok = true) => seedRelayConnector("example-blog", "/home/example-blog/x.db", "noreply@blog.example.com", "/usr/local/bin/clp-addons", (command, args) => {
    calls.push([command, ...args]);
    return { ok, stdout, stderr: ok ? "" : "unable to open database file" };
  });
  expect(seed("seeded\n")).toBe("seeded");
  expect(calls).toEqual([["runuser", "-u", "example-blog", "--", "/usr/local/bin/clp-addons", "instatic-mail-setup", "/home/example-blog/x.db", "noreply@blog.example.com"]]);
  expect(() => seed("", false)).toThrow("unable to open database file");
  expect(() => seed("something else")).toThrow();
});
