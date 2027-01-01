/** The ACME client against a Let's Encrypt made up here: no request leaves the test. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash, createPublicKey, verify, X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcmeClient, type AcmeError, type Clock } from "../addons/dns/acme";
import { certificateNames, keyPem, newKey, readChain, renewalTime, signingRequest } from "../addons/dns/acme-certificate";
import { type ChallengeDns, type ChallengeTxt, cleanupFile, type CleanupList, issueCertificate, removeLeftovers } from "../addons/dns/acme-issue";

const CA = "https://ca.example.net";
const ACCOUNT_KEY = keyPem(newKey());
const TOKEN = "t0ken-".padEnd(43, "x");

let dir = "";
function openssl(...args: string[]): string {
  const run = Bun.spawnSync(["openssl", ...args], { cwd: dir });
  if (!run.success) throw new Error(run.stderr.toString());
  return run.stdout.toString();
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "clp-acme-"));
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "3650",
    "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/O=Let's Encrypt/CN=Test CA", "-addext", "subjectKeyIdentifier=hash");
  writeFileSync(join(dir, "leaf.ext"), "authorityKeyIdentifier=keyid\n");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Signs a request as the CA would, 64 days long. */
function signed(csr: Buffer, { commonName = true, serial = "0x0a1b2c" } = {}): string {
  writeFileSync(join(dir, "leaf.csr"), `-----BEGIN CERTIFICATE REQUEST-----\n${csr.toString("base64").replace(/.{64}/g, "$&\n")}\n-----END CERTIFICATE REQUEST-----\n`);
  const leaf = openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-days", "64", "-copy_extensions", "copyall",
    "-extfile", "leaf.ext", "-set_serial", serial, ...(commonName ? [] : ["-subj", "/"]));
  return `${leaf}\n${readFileSync(join(dir, "ca.crt"), "utf8")}`;
}

interface Call { path: string; payload: Record<string, unknown> | null; header: Record<string, unknown>; body: string }
type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };

/** A CA that checks each signature, nonce and TXT value, and can be told to answer a path in another way. */
class FakeCa {
  readonly calls: Call[] = [];
  /** Answers used up one by one before the usual one, which undefined stands for; null is no answer at all. */
  readonly instead: Record<string, (Answer | null | undefined)[]> = {};
  meta: unknown = { profiles: { classic: "", shortlived: "" } };
  commonName = true;
  /** Names proven before, for which nothing is asked. */
  proven: string[] = [];
  /** How often an order is read as `processing`; Infinity for one that never ends. */
  processing = 1;
  private nonces = 0;
  private readonly open = new Set<string>();
  private names: string[] = [];
  private answered = new Set<number>();
  private chain = "";
  private jwk: Record<string, string> = {};

  constructor(private readonly txt: (name: string) => string[]) {}

  paths(path: string): Call[] { return this.calls.filter((call) => call.path === path); }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    const call = init.method === "POST" ? this.check(url, path, String(init.body)) : null;
    if (call) this.calls.push(call);
    const planned = this.instead[path]?.shift();
    if (planned === null) throw new Error(`connection lost ${String(init.body)}`);
    const answer = planned ?? this.answer(path, call);
    const nonce = `nonce${++this.nonces}`;
    // As in RFC 8555, reading without a signature brings none.
    if (init.method !== "GET") this.open.add(nonce);
    const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {});
    return new Response(init.method === "HEAD" ? null : text, { status: answer.status ?? 200, headers: { ...(init.method !== "GET" && { "Replay-Nonce": nonce }), ...answer.headers } });
  };

  private check(url: string, path: string, body: string): Call {
    const jws = JSON.parse(body) as { protected: string; payload: string; signature: string };
    const header = JSON.parse(Buffer.from(jws.protected, "base64url").toString()) as Record<string, unknown>;
    if (header.jwk) this.jwk = header.jwk as Record<string, string>;
    const key = createPublicKey({ key: this.jwk, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${jws.protected}.${jws.payload}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(jws.signature, "base64url"))).toBe(true);
    expect(header).toMatchObject({ alg: "ES256", url });
    expect(header.kid).toBe(path === "/new-account" ? undefined : `${CA}/account/1`);
    expect(this.open.delete(String(header.nonce))).toBe(true);
    return { path, header, body, payload: jws.payload ? JSON.parse(Buffer.from(jws.payload, "base64url").toString()) : null };
  }

  private answer(path: string, call: Call | null): Answer {
    const [, what, number] = path.split("/");
    const at = Number(number);
    switch (what) {
      case "directory": return { body: {
        newNonce: `${CA}/new-nonce`, newAccount: `${CA}/new-account`, newOrder: `${CA}/new-order`, revokeCert: `${CA}/revoke`,
        renewalInfo: `${CA}/renewal`, meta: this.meta,
      } };
      case "new-account": return { status: 201, headers: { Location: `${CA}/account/1` } };
      case "new-order":
        this.names = (call!.payload!.identifiers as { value: string }[]).map(({ value }) => value);
        return { ...this.order(), status: 201, headers: { Location: `${CA}/order/1` } };
      case "order": return this.order();
      case "authz": return { body: this.authorization(at) };
      case "challenge": this.answered.add(at); return { body: { status: "pending" } };
      case "finalize":
        this.chain = signed(Buffer.from(String(call!.payload!.csr), "base64url"), { commonName: this.commonName });
        return this.order();
      case "certificate": return { body: this.chain };
      default: return {};
    }
  }

  private order(): Answer {
    const status = this.names.some((_, at) => this.authorization(at).status !== "valid") ? "pending"
      : !this.chain ? "ready" : this.processing-- > 0 ? "processing" : "valid";
    return { body: {
      status, authorizations: this.names.map((_, at) => `${CA}/authz/${at}`), finalize: `${CA}/finalize`,
      ...(status === "valid" && { certificate: `${CA}/certificate` }),
    } };
  }

  private token(at: number): string { return `${at}${TOKEN.slice(1)}`; }

  private authorization(at: number): { status: string } & Record<string, unknown> {
    const name = this.names[at]!.replace("*.", "");
    const print = createHash("sha256").update(JSON.stringify({ crv: this.jwk.crv, kty: this.jwk.kty, x: this.jwk.x, y: this.jwk.y })).digest("base64url");
    const value = createHash("sha256").update(`${this.token(at)}.${print}`).digest("base64url");
    const right = this.txt(`_acme-challenge.${name}`).includes(value);
    const status = this.proven.includes(this.names[at]!) || (this.answered.has(at) && right) ? "valid" : this.answered.has(at) ? "invalid" : "pending";
    return {
      status, identifier: { type: "dns", value: name }, ...(this.names[at]!.startsWith("*.") && { wildcard: true }),
      challenges: [
        { type: "http-01", url: `${CA}/wrong`, token: this.token(at) },
        { type: "dns-01", url: `${CA}/challenge/${at}`, token: this.token(at),
          ...(status === "invalid" && { error: { type: "urn:ietf:params:acme:error:unauthorized", detail: `Incorrect TXT record found, wanted ${value}` } }) },
      ],
    };
  }
}

/** A zone that also holds somebody else's value at the same name. */
class FakeDns implements ChallengeDns {
  records: ChallengeTxt[] = [{ name: "_acme-challenge.example.com", value: "not ours" }];
  looks = 0;
  writes: ChallengeTxt[][] = [];
  async write(records: ChallengeTxt[]) { this.writes.push(records); this.records.push(...records); }
  async remove(records: ChallengeTxt[]) { this.records = this.records.filter((held) => !records.some((gone) => gone.name === held.name && gone.value === held.value)); }
  async visible(records: ChallengeTxt[]) { return ++this.looks > 2 && records.every((wanted) => this.at(wanted.name).includes(wanted.value)); }
  readonly at = (name: string) => this.records.filter((record) => record.name === name).map(({ value }) => value);
}

function setup() {
  const dns = new FakeDns();
  const ca = new FakeCa(dns.at);
  const slept: number[] = [];
  let now = Date.parse("2027-01-01T00:00:00Z");
  const clock: Clock = { now: () => now, sleep: async (ms) => { slept.push(ms); now += ms; } };
  const client = new AcmeClient(`${CA}/directory`, ACCOUNT_KEY, ca.fetch, clock);
  let saved: ChallengeTxt[] = [];
  const list: CleanupList = { load: () => saved, save: (records) => { saved = records; } };
  const onlyTheirs = () => {
    expect(dns.records).toEqual([{ name: "_acme-challenge.example.com", value: "not ours" }]);
    expect(saved).toEqual([]);
  };
  return { dns, ca, client, clock, list, slept, onlyTheirs, issue: (names: string[], replaces?: string) => issueCertificate(client, names, dns, list, replaces) };
}

async function failure(run: Promise<unknown>): Promise<AcmeError> {
  const error = await run.then(() => null, (reason) => reason);
  expect(error).toBeInstanceOf(Error);
  return error;
}

describe("issuing", () => {
  test("a zone and its wildcard: both values at one name at once, and gone afterwards", async () => {
    const { ca, dns, issue, onlyTheirs } = setup();
    const issued = await issue(["example.com", "*.example.com", "www.example.com"]);
    expect(dns.writes).toHaveLength(1);
    expect(dns.writes[0]!.map(({ name }) => name)).toEqual(["_acme-challenge.example.com", "_acme-challenge.example.com"]);
    expect(new Set(dns.writes[0]!.map(({ value }) => value)).size).toBe(2);
    const leaf = new X509Certificate(issued.certificate);
    expect(leaf.subjectAltName).toBe("DNS:example.com, DNS:*.example.com");
    expect(leaf.subject).toBe("CN=example.com");
    expect(issued.names).toEqual(["example.com", "*.example.com"]);
    expect(new X509Certificate(issued.chain).subject).toContain("Test CA");
    expect(issued.notAfter - issued.notBefore).toBe(64 * 86_400_000);
    expect(ca.paths("/new-order")[0]!.payload).toEqual({ profile: "classic", identifiers: [{ type: "dns", value: "example.com" }, { type: "dns", value: "*.example.com" }] });
    expect(ca.paths("/new-account")[0]!.payload).toEqual({ termsOfServiceAgreed: true });
    onlyTheirs();
  });

  test.each([["*.example.com", "_acme-challenge.example.com"], ["home.example.com", "_acme-challenge.home.example.com"]])("%s alone", async (name, record) => {
    const { dns, issue, onlyTheirs } = setup();
    const issued = await issue([name]);
    expect(new X509Certificate(issued.certificate).subjectAltName).toBe(`DNS:${name}`);
    expect(dns.writes.flat().map((txt) => txt.name)).toEqual([record]);
    onlyTheirs();
  });

  test("a name proven before needs no record", async () => {
    const { ca, dns, issue } = setup();
    ca.proven = ["example.com"];
    await issue(["example.com"]);
    expect(dns.writes).toEqual([]);
    expect(ca.paths("/challenge/0")).toEqual([]);
  });

  test("a renewal says what it replaces, unless that was replaced already", async () => {
    const { ca, issue } = setup();
    ca.instead["/new-order"] = [{ status: 409, body: { type: "urn:ietf:params:acme:error:alreadyReplaced" } }];
    await issue(["example.com"], "abc.def");
    expect(ca.paths("/new-order").map(({ payload }) => payload!.replaces)).toEqual(["abc.def", undefined]);
  });

  test("a server without profiles is not asked for one", async () => {
    const { ca, issue } = setup();
    ca.meta = undefined;
    await issue(["example.com"]);
    expect(ca.paths("/new-order")[0]!.payload).not.toHaveProperty("profile");
  });
});

describe("failing leaves no record of ours", () => {
  const refused: Answer = { status: 403, body: { type: "urn:ietf:params:acme:error:unauthorized", detail: "no" } };

  test.each(["/directory", "/new-nonce", "/new-account", "/new-order", "/authz/0", "/challenge/1", "/order/1", "/finalize", "/certificate"])("at %s", async (path) => {
    const { ca, issue, onlyTheirs } = setup();
    // The nonce's own status does not matter, so there its absence is what fails.
    ca.instead[path] = path === "/new-nonce" ? [null] : [refused];
    expect((await failure(issue(["example.com", "*.example.com"]))).message).toStartWith("Let's Encrypt: ");
    onlyTheirs();
  });

  test("when writing fails halfway", async () => {
    const { dns, issue, onlyTheirs } = setup();
    dns.write = async (records) => { dns.records.push(records[0]!); throw new Error("the provider went away"); };
    expect((await failure(issue(["example.com", "*.example.com"]))).message).toBe("the provider went away");
    onlyTheirs();
  });

  test("when the records never show, without asking Let's Encrypt to look", async () => {
    const { ca, dns, issue, onlyTheirs } = setup();
    dns.visible = async () => { throw new Error("192.0.2.53 did not answer"); };
    const error = await failure(issue(["example.com"]));
    expect(error.message).toBe("the TXT records at _acme-challenge.example.com did not show at every nameserver within 10 minutes (192.0.2.53 did not answer)");
    expect(ca.paths("/challenge/0")).toEqual([]);
    onlyTheirs();
  });

  test("when a name does not pass the check, with its reason", async () => {
    const { ca, issue, onlyTheirs } = setup();
    ca.instead["/authz/0"] = [undefined, { body: { status: "invalid", challenges: [{ type: "http-01" }, { type: "dns-01", error: { type: "urn:ietf:params:acme:error:caa", detail: "CAA record for example.com prevents issuance" } }] } }];
    const error = await failure(issue(["example.com"]));
    expect(error).toMatchObject({ type: "caa", message: "Let's Encrypt: CAA record for example.com prevents issuance" });
    onlyTheirs();
  });

  test("when the order never leaves processing", async () => {
    const { ca, issue, onlyTheirs } = setup();
    ca.processing = Infinity;
    expect(await failure(issue(["example.com"]))).toMatchObject({ message: "Let's Encrypt: the certificate is still processing", passing: true });
    onlyTheirs();
  });

  test("when the certificate has no common name", async () => {
    const { ca, issue, onlyTheirs } = setup();
    ca.commonName = false;
    expect((await failure(issue(["example.com"]))).message).toContain("without a common name");
    onlyTheirs();
  });
});

describe("cleaning up", () => {
  const left = { name: "_acme-challenge.example.com", value: "left behind" };

  test("what has to be removed is on disk before it is in DNS, for root alone", async () => {
    const { client, dns } = setup();
    const file = join(dir, "state", "acme-cleanup.json");
    const list = cleanupFile(file, process.getuid!());
    const write = dns.write.bind(dns);
    let noted: ChallengeTxt[] = [];
    dns.write = async (records) => {
      noted = JSON.parse(readFileSync(file, "utf8"));
      expect(statSync(file).mode & 0o777).toBe(0o600);
      await write(records);
    };
    await issueCertificate(client, ["example.com"], dns, list);
    expect(noted).toEqual(dns.writes[0]!);
    expect(existsSync(file)).toBe(true);
    expect(list.load()).toEqual([]);
  });

  test("the next order first removes what a run that died left", async () => {
    const { dns, list, issue, onlyTheirs } = setup();
    dns.records.push(left);
    list.save([left]);
    await issue(["home.example.com"]);
    onlyTheirs();
  });

  test("a certificate is not lost when its records cannot be removed, and one zone does not hold up another", async () => {
    const { dns, list, issue } = setup();
    const remove = dns.remove.bind(dns);
    dns.remove = async (records) => { if (records[0]!.name.endsWith(".example.com")) throw new Error("no"); await remove(records); };
    const other = { name: "_acme-challenge.example.org", value: "old" };
    dns.records.push(other);
    list.save([other]);
    expect((await issue(["example.com"])).certificate).toContain("BEGIN CERTIFICATE");
    expect(list.load()).toEqual(dns.writes[0]!);
    expect(dns.records).not.toContainEqual(other);
    dns.remove = remove;
    await removeLeftovers(dns, list);
    expect(list.load()).toEqual([]);
  });
});

describe("the protocol", () => {
  const badNonce: Answer = { status: 400, body: { type: "urn:ietf:params:acme:error:badNonce", detail: "old nonce" } };

  test("a refused nonce is replaced by the one that came with the refusal", async () => {
    const { ca, issue } = setup();
    ca.instead["/new-order"] = [badNonce, badNonce];
    await issue(["example.com"]);
    expect(ca.paths("/new-order")).toHaveLength(3);
    ca.instead["/new-order"] = Array.from({ length: 9 }, () => badNonce);
    expect(await failure(issue(["example.com"]))).toMatchObject({ type: "badNonce" });
    expect(ca.paths("/new-order")).toHaveLength(7);
  });

  test("a limit is reported with when it ends, and only a short one is waited for", async () => {
    const { ca, clock, issue, slept } = setup();
    const limited = (wait: string) => ({ status: 429, headers: { "Retry-After": wait }, body: { type: "urn:ietf:params:acme:error:rateLimited", detail: "too many certificates" } });
    ca.instead["/new-order"] = [limited("36")];
    await issue(["example.com"]);
    expect(slept).toContain(36_000);
    ca.instead["/new-order"] = [limited("122400")];
    const before = clock.now();
    expect(await failure(issue(["example.com"]))).toMatchObject({ type: "rateLimited", status: 429, retryAt: before + 122_400_000, message: "Let's Encrypt: too many certificates" });
    ca.instead["/new-order"] = [limited(new Date(before + 7_200_000).toUTCString())];
    expect((await failure(issue(["example.com"]))) as AcmeError).toMatchObject({ retryAt: before + 7_200_000 });
  });

  test("an answer that got lost does not end an order that went on", async () => {
    const { ca, issue, onlyTheirs } = setup();
    ca.instead["/order/1"] = [null, { status: 503, body: "<html>busy</html>" }];
    ca.instead["/certificate"] = [null];
    await issue(["example.com"]);
    onlyTheirs();
  });

  test("a server that says when to look again is not asked sooner", async () => {
    const { ca, issue, slept } = setup();
    ca.instead["/order/1"] = [{ headers: { "Retry-After": "42" }, body: { status: "pending" } }];
    await issue(["example.com"]);
    expect(slept).toContain(42_000);
  });

  test("it is only ever asked over HTTPS, and only about names that were ordered", async () => {
    const { ca, dns, issue } = setup();
    ca.instead["/new-order"] = [{ body: { authorizations: ["http://ca.example.net/authz/0"], finalize: "" }, headers: { Location: `${CA}/order/1` } }];
    expect((await failure(issue(["example.com"]))).message).toContain("not understood");
    ca.instead["/authz/0"] = [{ body: { status: "pending", identifier: { type: "dns", value: "example.org" }, challenges: [] } }];
    expect((await failure(issue(["example.com"]))).message).toContain("not ordered");
    expect(dns.writes).toEqual([]);
  });

  test("revoking names the certificate, and twice is fine", async () => {
    const { ca, client, issue } = setup();
    const { certificate } = await issue(["example.com"]);
    ca.instead["/revoke"] = [{}, { status: 400, body: { type: "urn:ietf:params:acme:error:alreadyRevoked" } }, { status: 403, body: { type: "urn:ietf:params:acme:error:unauthorized" } }];
    await client.revoke(certificate);
    await client.revoke(certificate);
    expect(ca.paths("/revoke")[0]!.payload).toEqual({ certificate: new X509Certificate(certificate).raw.toString("base64url") });
    expect(await failure(client.revoke(certificate))).toMatchObject({ type: "unauthorized" });
  });
});

describe("secrets", () => {
  test("no key, token or signed body is in an error or in the log", async () => {
    const { ca, client, issue } = setup();
    const written: string[] = [];
    const spies = [
      ...(["log", "warn", "error", "info", "debug"] as const).map((name) => spyOn(console, name).mockImplementation((...args) => { written.push(Bun.inspect(args)); })),
      ...[process.stdout, process.stderr].map((stream) => spyOn(stream, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; })),
    ];
    const errors: unknown[] = [];
    try {
      // A server that repeats all it was sent, and a connection whose error does.
      for (const path of ["/new-order", "/challenge/0", "/finalize"]) {
        const original = ca.fetch;
        const echo = async (url: string, init: RequestInit) => {
          const reply = await original(url, init);
          if (new URL(url).pathname !== path) return reply;
          const jws = JSON.parse(String(init.body));
          return Response.json({ type: "urn:ietf:params:acme:error:malformed", detail: `bad ${init.body} ${jws.payload} ${TOKEN} ${ACCOUNT_KEY}` }, { status: 400 });
        };
        const { dns, list, clock } = setup();
        errors.push(await failure(issueCertificate(new AcmeClient(`${CA}/directory`, ACCOUNT_KEY, echo, clock), ["example.com"], dns, list)));
      }
      ca.instead["/new-order"] = [null];
      errors.push(await failure(issue(["example.com"])));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const shown = [...written, ...errors.map((error) => `${Bun.inspect(error)} ${(error as Error).stack} ${JSON.stringify(error)}`), Bun.inspect(client, { depth: 9 })].join("\n");
    expect(errors).toHaveLength(4);
    const secrets = [TOKEN.slice(1), ...ACCOUNT_KEY.split("\n").slice(1, -2), ...ca.calls.flatMap(({ body }) => Object.values(JSON.parse(body) as Record<string, string>).filter((part) => part.length > 20))];
    expect(secrets.length).toBeGreaterThan(10);
    for (const secret of secrets) expect(shown).not.toContain(secret);
  });
});

describe("the certificate", () => {
  test("names: tidied, redundant ones left out, impossible ones refused", () => {
    expect(certificateNames(["*.Example.com ", "www.example.com", "a.b.example.com", "*.example.com"])).toEqual(["*.example.com", "a.b.example.com"]);
    const long = `${"a".repeat(60)}.example.com`;
    expect(certificateNames([long, "example.com"])).toHaveLength(2);
    for (const wrong of [[], ["a_b.example.com"], ["*.*.example.com"], ["localhost"], ["example.com\nx"], [long], Array.from({ length: 101 }, (_, at) => `a${at}.example.com`)]) {
      expect(() => certificateNames(wrong)).toThrow();
    }
  });

  test("the request is one OpenSSL accepts, also with many names and a short one as its subject", () => {
    const names = Array.from({ length: 100 }, (_, at) => `${"a".repeat(55)}${at}.example.com`).concat("example.com");
    writeFileSync(join(dir, "many.csr"), signingRequest(newKey(), names));
    const text = openssl("req", "-inform", "DER", "-in", "many.csr", "-noout", "-verify", "-text");
    expect(text).toContain("Subject: CN = example.com");
    expect(text.match(/DNS:/g)).toHaveLength(101);
  });

  test("one for another key, for other names or without its chain is refused", () => {
    const key = newKey();
    const pem = signed(signingRequest(key, ["example.com"]));
    expect(() => readChain(pem, newKey(), ["example.com"])).toThrow("another key");
    expect(() => readChain(pem, key, ["example.com", "*.example.com"])).toThrow("without *.example.com");
    expect(() => readChain(pem.split("-----END CERTIFICATE-----")[0]!, key, ["example.com"])).toThrow("no certificate");
  });

  test("its id for renewal information keeps the serial number's leading zero", () => {
    const key = newKey();
    const ca = new X509Certificate(readFileSync(join(dir, "ca.crt")));
    const keyId = /X509v3 Subject Key Identifier:\s+([\dA-F:]+)/.exec(openssl("x509", "-in", "ca.crt", "-noout", "-text"))![1]!.replaceAll(":", "");
    expect(ca.ca).toBe(true);
    const id = (serial: string) => readChain(signed(signingRequest(key, ["example.com"]), { serial }), key, ["example.com"]).id;
    const first = Buffer.from(keyId, "hex").toString("base64url");
    // The serial number is RFC 9773's own example.
    expect(id("0x87654321")).toBe(`${first}.AIdlQyE`);
    expect(id("0x1")).toBe(`${first}.AQ`);
  });
});

describe("when to renew", () => {
  const DAY = 86_400_000;
  const days = (lifetime: number) => ({ notBefore: 0, notAfter: lifetime * DAY });

  test.each([[90, 60], [64, 64 * 2 / 3], [45, 30], [6, 3]])("%d days, without a window", (lifetime, at) => {
    expect(renewalTime(days(lifetime), null, 0.5) / DAY).toBeCloseTo(at, 6);
  });

  test("Let's Encrypt's window counts, also one in the past, but not one past the end", () => {
    expect(renewalTime(days(64), { start: 40 * DAY, end: 42 * DAY }, 0.5)).toBe(41 * DAY);
    expect(renewalTime(days(64), { start: -2 * DAY, end: -DAY }, 1)).toBe(-DAY);
    expect(renewalTime(days(45), { start: 50 * DAY, end: 60 * DAY }, 0)).toBe(30 * DAY);
  });

  test("the window is read without an account, and when to ask again is kept within a minute and a day", async () => {
    const { ca, client, clock } = setup();
    const window = (wait?: string, end = "2027-02-13T00:00:00Z"): Answer => ({ body: { suggestedWindow: { start: "2027-02-12T00:00:00Z", end } }, headers: wait ? { "Retry-After": wait } : {} });
    ca.instead["/renewal/abc.def"] = [window("21600"), window("1"), window("999999"), window(), window("60", "2027-02-12T00:00:00Z")];
    const waits: number[] = [];
    for (let at = 0; at < 4; at++) waits.push((await client.renewal("abc.def"))!.askAgainAt - clock.now());
    expect(waits).toEqual([21_600_000, 60_000, DAY, 21_600_000]);
    expect(await client.renewal("abc.def")).toBeNull();
    expect(ca.calls).toEqual([]);
  });
});
