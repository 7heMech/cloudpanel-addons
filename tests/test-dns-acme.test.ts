/** The ACME client against a Let's Encrypt made up here: no request leaves the test. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey, verify, X509Certificate } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcmeClient, type AcmeError, type Clock } from "../addons/dns/acme";
import { certificateNames, keyPem, newKey, readChain, renewalTime, signingRequest } from "../addons/dns/acme-certificate";
import {
  type ChallengeDns, type ChallengeTxt, cleanupFile, type CleanupList, issueCertificate, type IssueOptions, removeLeftovers, type Unfinished,
} from "../addons/dns/acme-issue";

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
  /** Answers used up one by one before the usual one, which undefined stands for; null is no answer at all, and "lost" an answer that gets lost after the request took effect. */
  readonly instead: Record<string, (Answer | null | undefined | "lost")[]> = {};
  meta: unknown = { profiles: { classic: "", shortlived: "" } };
  commonName = true;
  /** Names proven before, for which nothing is asked. */
  proven: string[] = [];
  /** How often an order is read as `processing`; Infinity for one that never ends. */
  processing = 1;
  private nonces = 0;
  private readonly open = new Set<string>();
  private names: string[] = [];
  /** What the check of a name came to, by its place in the order. */
  private answered = new Map<number, "valid" | "invalid">();
  private chain = "";
  private jwk: Record<string, string> = {};

  constructor(private readonly txt: (name: string) => string[]) {}

  paths(path: string): Call[] { return this.calls.filter((call) => call.path === path); }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    // What makes the real `fetch` hand over a redirect instead of following it.
    expect(init.redirect).toBe("manual");
    const call = init.method === "POST" ? this.check(url, path, String(init.body)) : null;
    if (call) this.calls.push(call);
    const planned = this.instead[path]?.shift();
    if (planned === null) throw new Error(`connection lost ${String(init.body)}`);
    const answer = planned && planned !== "lost" ? planned : this.answer(path, call);
    if (planned === "lost") throw new Error("connection lost");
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
        this.chain = "";
        this.answered.clear();
        this.names = (call!.payload!.identifiers as { value: string }[]).map(({ value }) => value);
        return { ...this.order(), status: 201, headers: { Location: `${CA}/order/1` } };
      case "order": return this.order();
      case "authz": return { body: this.authorization(at) };
      case "challenge":
        this.answered.set(at, this.txt(`_acme-challenge.${this.names[at]!.replace("*.", "")}`).includes(this.value(at)) ? "valid" : "invalid");
        return { body: { status: "pending" } };
      case "finalize":
        if (this.chain) return { status: 403, body: { type: "urn:ietf:params:acme:error:orderNotReady", detail: "not ready" } };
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

  private value(at: number): string {
    const { crv, kty, x, y } = this.jwk;
    const print = createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url");
    return createHash("sha256").update(`${this.token(at)}.${print}`).digest("base64url");
  }

  private token(at: number): string { return `${at}${TOKEN.slice(1)}`; }

  private authorization(at: number): { status: string } & Record<string, unknown> {
    const name = this.names[at]!.replace("*.", "");
    const status = this.proven.includes(this.names[at]!) ? "valid" : this.answered.get(at) ?? "pending";
    return {
      status, identifier: { type: "dns", value: name }, ...(this.names[at]!.startsWith("*.") && { wildcard: true }),
      challenges: [
        { type: "http-01", url: `${CA}/wrong`, token: this.token(at) },
        { type: "dns-01", url: `${CA}/challenge/${at}`, token: this.token(at),
          ...(status === "invalid" && { error: { type: "urn:ietf:params:acme:error:unauthorized", detail: `Incorrect TXT record found, wanted ${this.value(at)}` } }) },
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
  async missing(records: ChallengeTxt[]): Promise<string | null> {
    return ++this.looks > 2 && records.every((wanted) => this.at(wanted.name).includes(wanted.value)) ? null : "192.0.2.53 did not answer";
  }
  readonly at = (name: string) => this.records.filter((record) => record.name === name).map(({ value }) => value);
}

/** Time that passes only when something sleeps, or a test says so. */
class FakeClock implements Clock {
  time = Date.parse("2027-01-01T00:00:00Z");
  readonly slept: number[] = [];
  private readonly limits: { at: number; controller: AbortController }[] = [];
  readonly now = () => this.time;
  readonly sleep = async (ms: number) => { this.slept.push(ms); this.pass(ms); };
  readonly limit = (ms: number) => {
    const controller = new AbortController();
    this.limits.push({ at: this.time + ms, controller });
    return controller.signal;
  };
  pass(ms: number): void {
    this.time += ms;
    for (const { at, controller } of this.limits) if (at <= this.time) controller.abort(controller.signal.reason);
  }
}

const MINUTE = 60_000;
const OLD = Date.parse("2026-12-31T00:00:00Z");

function setup() {
  const dns = new FakeDns();
  const ca = new FakeCa(dns.at);
  const clock = new FakeClock();
  let noted: (ChallengeTxt & { at: number })[] = [];
  const cleanup: CleanupList = { update: async (change) => noted = change(noted) };
  const saved: Unfinished[] = [];
  const steps: string[] = [];
  const base = { directoryUrl: `${CA}/directory`, accountKey: ACCOUNT_KEY, fetch: ca.fetch, clock };
  return {
    dns, ca, clock, cleanup, saved, steps, base,
    client: () => new AcmeClient({ ...base, signal: new AbortController().signal }),
    noted: () => noted,
    leave: (record: ChallengeTxt, at = OLD) => { dns.records.push(record); noted.push({ ...record, at }); },
    onlyTheirs: () => {
      expect(dns.records).toEqual([{ name: "_acme-challenge.example.com", value: "not ours" }]);
      expect(noted).toEqual([]);
    },
    issue: (names: string[], more: Partial<IssueOptions> = {}) => issueCertificate({
      ...base, names, dns, cleanup, save: (unfinished) => { saved.push(unfinished); }, onStep: (step) => steps.push(step), ...more,
    }),
  };
}

async function failure(run: Promise<unknown>): Promise<AcmeError> {
  const error = await run.then(() => null, (reason) => reason);
  expect(error).toBeInstanceOf(Error);
  return error;
}

const problem = (type: string, detail = "no", status = 403, headers = {}): Answer => ({ status, headers, body: { type: `urn:ietf:params:acme:error:${type}`, detail } });
const never = () => new Promise<never>(() => {});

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
    expect(new X509Certificate(issued.chain).subject).toContain("Test CA");
    expect(issued).toMatchObject({ names: ["example.com", "*.example.com"], left: [], notAfter: issued.notBefore + 64 * 1440 * MINUTE });
    expect(ca.paths("/new-order")[0]!.payload).toEqual({ profile: "classic", identifiers: [{ type: "dns", value: "example.com" }, { type: "dns", value: "*.example.com" }] });
    expect(ca.paths("/new-account")[0]!.payload).toEqual({ termsOfServiceAgreed: true });
    onlyTheirs();
  });

  test.each([["*.example.com", "_acme-challenge.example.com"], ["home.example.com", "_acme-challenge.home.example.com"]])("%s alone", async (name, record) => {
    const { dns, issue, onlyTheirs } = setup();
    expect(new X509Certificate((await issue([name])).certificate).subjectAltName).toBe(`DNS:${name}`);
    expect(dns.writes.flat().map((txt) => txt.name)).toEqual([record]);
    onlyTheirs();
  });

  test("a name proven before needs no record", async () => {
    const { ca, dns, issue } = setup();
    ca.proven = ["example.com"];
    await issue(["example.com"]);
    expect(dns.writes).toEqual([]);
  });

  test("a renewal says what it replaces, and goes on without that if it is refused, but not past a limit", async () => {
    const { ca, issue } = setup();
    const asked = () => ca.paths("/new-order").splice(0).map(({ payload }) => payload!.replaces);
    for (const refusal of [problem("alreadyReplaced", "", 409), problem("unauthorized"), problem("malformed", "", 404)]) {
      ca.calls.length = 0;
      ca.instead["/new-order"] = [refusal];
      await issue(["example.com"], { replaces: "abc.def" });
      expect(asked()).toEqual(["abc.def", undefined]);
    }
    ca.calls.length = 0;
    ca.instead["/new-order"] = [problem("rateLimited", "", 429)];
    expect(await failure(issue(["example.com"], { replaces: "abc.def" }))).toMatchObject({ type: "rateLimited" });
    expect(asked()).toEqual(["abc.def"]);
  });
});

describe("failing leaves no record of ours", () => {
  test.each(["/new-order", "/challenge/1", "/order/1", "/finalize", "/certificate"])("refused at %s", async (path) => {
    const { ca, issue, onlyTheirs } = setup();
    ca.instead[path] = [problem("unauthorized", `refused at ${path}`)];
    expect(await failure(issue(["example.com", "*.example.com"]))).toMatchObject({ type: "unauthorized", status: 403, message: `Let's Encrypt: refused at ${path}` });
    onlyTheirs();
  });

  test("when writing fails halfway", async () => {
    const { dns, issue, onlyTheirs } = setup();
    dns.write = async (records) => { dns.records.push(records[0]!); throw new Error("the provider went away"); };
    expect((await failure(issue(["example.com", "*.example.com"]))).message).toBe("the provider went away");
    onlyTheirs();
  });

  test("when a name does not pass the check, with its reason", async () => {
    const { ca, issue, onlyTheirs } = setup();
    const caa = { type: "urn:ietf:params:acme:error:caa", detail: "CAA record for example.com prevents issuance" };
    ca.instead["/authz/0"] = [undefined, undefined, { body: { status: "invalid", challenges: [{ type: "http-01" }, { type: "dns-01", error: caa }] } }];
    expect(await failure(issue(["example.com"]))).toMatchObject({ type: "caa", message: "Let's Encrypt: CAA record for example.com prevents issuance" });
    onlyTheirs();
  });

  test("when the certificate has no common name", async () => {
    const { ca, issue, onlyTheirs } = setup();
    ca.commonName = false;
    expect((await failure(issue(["example.com"]))).message).toContain("without a common name");
    onlyTheirs();
  });
});

describe("stopping", () => {
  test("records that never show end the order in time, with what was missing, and Let's Encrypt is not asked to look", async () => {
    const { ca, clock, dns, issue, onlyTheirs } = setup();
    dns.missing = async () => "192.0.2.53 did not answer";
    const before = clock.now();
    expect((await failure(issue(["example.com"]))).message)
      .toBe("the wait for _acme-challenge.example.com at every nameserver (192.0.2.53 did not answer) did not finish in time");
    expect(clock.now() - before).toBeLessThan(16 * MINUTE);
    expect(clock.slept.length).toBeLessThan(40);
    expect(ca.paths("/challenge/0")).toEqual([]);
    onlyTheirs();
  });

  test("a wait that cannot help ends at once", async () => {
    const { clock, dns, issue, onlyTheirs } = setup();
    dns.missing = async () => { throw new Error("example.com is not in public DNS"); };
    expect((await failure(issue(["example.com"]))).message).toBe("example.com is not in public DNS");
    expect(clock.slept).toEqual([]);
    onlyTheirs();
  });

  test.each(["write", "missing"] as const)("a %s that hangs does not hold the order", async (call) => {
    const { clock, dns, issue, onlyTheirs } = setup();
    dns[call] = () => { clock.pass(16 * MINUTE); return never(); };
    expect((await failure(issue(["example.com"]))).message).toEndWith("did not finish in time");
    onlyTheirs();
  });

  test("a removal that hangs costs neither the certificate nor its place on the list", async () => {
    const { clock, dns, issue, noted } = setup();
    dns.remove = () => { clock.pass(MINUTE); return never(); };
    const { certificate, left } = await issue(["example.com"]);
    expect(certificate).toContain("BEGIN CERTIFICATE");
    expect(left).toEqual(dns.writes[0]!);
    expect(noted()).toMatchObject(left);
  });

  test("a name whose check hangs is named", async () => {
    const { ca, issue, onlyTheirs } = setup();
    ca.instead["/authz/0"] = [undefined, ...Array.from({ length: 99 }, () => ({ body: { status: "pending" } }))];
    expect((await failure(issue(["example.com"]))).message).toBe("the check of example.com did not finish in time");
    onlyTheirs();
  });

  test("the caller's signal ends it with the caller's reason, and records still go", async () => {
    const { dns, issue, onlyTheirs } = setup();
    const stop = new AbortController();
    dns.missing = async () => { stop.abort(new Error("the server is shutting down")); return "nothing yet"; };
    expect((await failure(issue(["example.com"], { signal: stop.signal }))).message).toBe("the server is shutting down");
    onlyTheirs();
  });
});

describe("cleaning up", () => {
  const left = { name: "_acme-challenge.example.com", value: "left behind" };
  const file = (name: string) => cleanupFile(join(dir, "state", name), process.getuid!(), join(dir, "lock", "cleanup.lock"));

  test("what has to be removed is on disk before it is in DNS, for root alone", async () => {
    const { dns, issue } = setup();
    const cleanup = file("noted.json");
    const write = dns.write.bind(dns);
    let noted: ChallengeTxt[] = [];
    dns.write = async (records) => {
      noted = JSON.parse(readFileSync(join(dir, "state", "noted.json"), "utf8"));
      expect(statSync(join(dir, "state", "noted.json")).mode & 0o777).toBe(0o600);
      await write(records);
    };
    await issue(["example.com"], { cleanup });
    expect(noted).toMatchObject(dns.writes[0]!);
    expect(await cleanup.update((records) => records)).toEqual([]);
  });

  test("a damaged list stops no certificate, one others can read does", async () => {
    const { issue } = setup();
    const path = join(dir, "state", "damaged.json");
    const cleanup = file("damaged.json");
    await cleanup.update(() => []);
    writeFileSync(path, "{ half");
    expect((await issue(["example.com"], { cleanup })).left).toEqual([]);
    chmodSync(path, 0o644);
    expect((await failure(issue(["example.com"], { cleanup }))).message).toContain("untrusted");
  });

  test("an order leaves the records of another alone, and so does the pass for those of dead runs", async () => {
    const { clock, cleanup, dns, issue, leave, noted, onlyTheirs } = setup();
    leave(left);
    leave({ ...left, value: "live" }, clock.now());
    await issue(["example.com"]);
    expect(noted().map(({ value }) => value)).toEqual(["left behind", "live"]);
    expect(await removeLeftovers(dns, cleanup, clock)).toEqual([]);
    expect(noted().map(({ value }) => value)).toEqual(["live"]);
    expect(dns.at(left.name)).toEqual(["not ours", "live"]);
    clock.pass(20 * MINUTE);
    await removeLeftovers(dns, cleanup, clock);
    onlyTheirs();
  });

  test("what cannot be removed stays listed once, is reported, and does not hold up another zone", async () => {
    const { clock, cleanup, dns, issue, leave, noted } = setup();
    const remove = dns.remove.bind(dns);
    dns.remove = async (records) => { if (records[0]!.name.endsWith(".example.com")) throw new Error("no connection has this zone"); await remove(records); };
    await issue(["example.com"]);
    const { left: again } = await issue(["example.com"]);
    expect(noted()).toMatchObject(again);
    expect(noted()).toHaveLength(1);
    clock.pass(20 * MINUTE);
    leave({ name: "_acme-challenge.example.org", value: "old" });
    expect(await removeLeftovers(dns, cleanup, clock)).toEqual(again);
    expect(noted()).toMatchObject(again);
    expect(dns.at("_acme-challenge.example.org")).toEqual([]);
  });
});

describe("a run that dies", () => {
  test("after finalize gets its certificate from the next, without a new order", async () => {
    const { ca, dns, issue, saved } = setup();
    const stop = new AbortController();
    const first = issue(["example.com"], { signal: stop.signal, onStep: (step) => { if (step === "the certificate") ca.instead["/certificate"] = [null, null, null, null]; } });
    expect(await failure(first)).toMatchObject({ passing: true });
    expect(saved).toHaveLength(1);
    const before = ca.paths("/new-order").length;
    const issued = await issue(["example.com"], { resume: saved[0] });
    expect(new X509Certificate(issued.certificate).checkPrivateKey(createPrivateKey(saved[0]!.key))).toBe(true);
    expect(issued.key).toBe(saved[0]!.key);
    expect(ca.paths("/new-order")).toHaveLength(before);
    expect(dns.writes).toHaveLength(1);
  });

  test("before finalize is finalized with the saved key", async () => {
    const { ca, issue, saved } = setup();
    const save = (unfinished: Unfinished) => { saved.push(unfinished); throw new Error("killed"); };
    expect((await failure(issue(["example.com"], { save }))).message).toBe("killed");
    expect(ca.paths("/finalize")).toEqual([]);
    expect((await issue(["example.com"], { resume: saved[0] })).key).toBe(saved[0]!.key);
  });

  test("an order that came to nothing is made anew, but not one that could not be asked about", async () => {
    const { ca, issue, saved } = setup();
    await issue(["example.com"]);
    const resume = saved[0]!;
    ca.instead["/order/1"] = [null, null, null, null];
    expect(await failure(issue(["example.com"], { resume }))).toMatchObject({ passing: true });
    expect(ca.paths("/new-order")).toHaveLength(1);
    ca.instead["/order/1"] = [{ body: { status: "invalid" } }];
    expect((await issue(["example.com"], { resume })).key).not.toBe(resume.key);
  });
});

describe("the protocol", () => {
  const badNonce = problem("badNonce", "old nonce", 400);

  test("a refused nonce is replaced by the one that came with the refusal", async () => {
    const { ca, issue } = setup();
    ca.instead["/new-order"] = [badNonce, badNonce];
    await issue(["example.com"]);
    expect(ca.paths("/new-order")).toHaveLength(3);
    ca.instead["/new-order"] = Array.from({ length: 9 }, () => badNonce);
    expect(await failure(issue(["example.com"]))).toMatchObject({ type: "badNonce" });
    expect(ca.paths("/new-order")).toHaveLength(7);
  });

  test("without a nonce nothing is signed, and the refusal says when to come back", async () => {
    const { ca, clock, issue } = setup();
    ca.instead["/new-nonce"] = [{ status: 503, headers: { "Retry-After": "7200" } }];
    expect(await failure(issue(["example.com"]))).toMatchObject({ status: 503, retryAt: clock.now() + 120 * MINUTE });
    expect(ca.calls).toEqual([]);
  });

  test("a limit is reported with its links and when it ends, at most a day away; only a short one is waited for", async () => {
    const { ca, clock, issue } = setup();
    const detail = "too many certificates (5) already issued: see https://letsencrypt.org/docs/rate-limits/#new-certificates-per-exact-set-of-identifiers";
    const limited = (headers: Record<string, string>) => problem("rateLimited", detail, 429, headers);
    ca.instead["/new-order"] = [limited({ "Retry-After": "36" })];
    await issue(["example.com"]);
    expect(clock.slept).toContain(36_000);
    // The server's clock is an hour ahead of ours.
    const ahead = (minutes: number) => new Date(clock.now() + (60 + minutes) * MINUTE).toUTCString();
    for (const [headers, wait] of [[{ "Retry-After": "999999999" }, 1440], [{ "Retry-After": ahead(120), Date: ahead(0) }, 120]] as const) {
      ca.instead["/new-order"] = [limited(headers)];
      expect(await failure(issue(["example.com"]))).toMatchObject({ type: "rateLimited", message: `Let's Encrypt: ${detail}`, retryAt: clock.now() + wait * MINUTE });
    }
  });

  test.each(["/challenge/0", "/finalize"])("a request to %s without an answer is sent again only if it did not arrive", async (path) => {
    for (const [lost, times] of [[null, 2], ["lost", 1]] as const) {
      const { ca, clock, issue, onlyTheirs } = setup();
      ca.instead[path] = [lost];
      const before = clock.now();
      await issue(["example.com"]);
      expect(ca.paths(path)).toHaveLength(times);
      expect(clock.now() - before).toBeLessThan(MINUTE);
      onlyTheirs();
    }
  });

  test("orderNotReady for a repeated finalize means the first arrived", async () => {
    const { ca, issue } = setup();
    ca.instead["/finalize"] = ["lost"];
    // A server that lags still calls the order ready.
    ca.instead["/order/1"] = [undefined, { body: { status: "ready", finalize: `${CA}/finalize` } }];
    await issue(["example.com"]);
    expect(ca.paths("/finalize")).toHaveLength(2);
  });

  test("reading survives answers that get lost, asks no sooner than told, and sends nothing twice meanwhile", async () => {
    const { ca, clock, issue } = setup();
    ca.instead["/authz/0"] = [undefined, undefined, { body: { status: "pending" } }, { body: { status: "pending" } }];
    ca.instead["/order/1"] = [null, { status: 503, body: "<html>busy</html>" }, { headers: { "Retry-After": "42" }, body: { status: "pending" } }];
    await issue(["example.com"]);
    expect(clock.slept).toContain(42_000);
    expect(ca.paths("/challenge/0")).toHaveLength(1);
  });

  test("a long wait asked for while reading is left to the caller", async () => {
    const { ca, clock, issue, onlyTheirs } = setup();
    ca.instead["/authz/0"] = [undefined, { headers: { "Retry-After": "3600" }, body: { status: "pending" } }];
    expect(await failure(issue(["example.com"]))).toMatchObject({ retryAt: clock.now() + 60 * MINUTE, passing: true });
    onlyTheirs();
  });

  test("a request that hangs, too large an answer and a redirect", async () => {
    const { ca, clock, base, issue } = setup();
    const hanging = async (url: string, init: RequestInit) => {
      if (new URL(url).pathname !== "/new-order") return ca.fetch(url, init);
      const { promise, reject } = Promise.withResolvers<Response>();
      init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
      clock.pass(MINUTE / 2);
      return promise;
    };
    expect(await failure(issue(["example.com"], { ...base, fetch: hanging }))).toMatchObject({ message: "Let's Encrypt: it did not answer", passing: true });
    ca.instead["/new-order"] = [{ body: " ".repeat(300_000) }, { status: 302, headers: { Location: "https://192.0.2.10/" } }];
    expect((await failure(issue(["example.com"]))).message).toContain("not understood");
    expect((await failure(issue(["example.com"]))).message).toContain("HTTP 302");
    expect(ca.paths("/new-order")).toHaveLength(2);
  });

  test("an order that asks for more than was ordered, or to sign for another server, is not followed", async () => {
    const { ca, dns, issue } = setup();
    const order = (...authorizations: string[]): Answer => ({ body: { authorizations }, headers: { Location: `${CA}/order/1` } });
    for (const answer of [order("https://192.0.2.10/authz/0"), order("http://ca.example.net/authz/0"), order(`${CA}/authz/0`, `${CA}/authz/0`)]) {
      ca.calls.length = 0;
      ca.instead["/new-order"] = [answer];
      expect((await failure(issue(["example.com"]))).message).toContain("not understood");
      expect(ca.calls.at(-1)!.path).toBe("/new-order");
    }
    ca.instead["/authz/0"] = [{ body: { status: "pending", identifier: { type: "dns", value: "example.org" }, challenges: [] } }];
    expect((await failure(issue(["example.com"]))).message).toContain("not ordered");
    expect(dns.writes).toEqual([]);
  });

  test("an authorization that ended is called that, and an account without an address is refused", async () => {
    const { ca, issue } = setup();
    ca.instead["/authz/0"] = [{ body: { status: "expired", identifier: { type: "dns", value: "example.com" } } }];
    expect((await failure(issue(["example.com"]))).message).toBe("Let's Encrypt: the authorization for example.com is expired");
    ca.instead["/new-account"] = [{ status: 201 }];
    expect((await failure(issue(["example.com"]))).message).toContain("not understood");
  });
});

test("no key, token or signed body is in an error or in what is printed", async () => {
  const { ca, base, client, issue } = setup();
  const written: string[] = [];
  const spies = [
    ...(["log", "warn", "error", "info", "debug"] as const).map((name) => spyOn(console, name).mockImplementation((...args) => { written.push(Bun.inspect(args)); })),
    ...[process.stdout, process.stderr].map((stream) => spyOn(stream, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; })),
  ];
  const errors: unknown[] = [];
  try {
    // A server that repeats all it was sent and the token it gave.
    for (const path of ["/new-order", "/challenge/0", "/finalize"]) {
      const echo = async (url: string, init: RequestInit) => {
        const reply = await ca.fetch(url, init);
        return new URL(url).pathname === path ? Response.json({ type: "urn:ietf:params:acme:error:malformed", detail: `bad ${init.body} 0${TOKEN.slice(1)}` }, { status: 400 }) : reply;
      };
      errors.push(await failure(issue(["example.com"], { ...base, fetch: echo })));
    }
    ca.instead["/new-order"] = [null, null, null, null];
    errors.push(await failure(issue(["example.com"])));
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  const shown = [...written, ...errors.map((error) => `${Bun.inspect(error)} ${(error as Error).stack} ${JSON.stringify(error)}`), Bun.inspect(client(), { depth: 9 })].join("\n");
  expect(shown).toContain("bad {");
  const parts = ca.calls.flatMap(({ body }) => Object.values(JSON.parse(body) as Record<string, string>).filter((part) => part.length > 20));
  // A token is only known as one from the authorization on, which a new order comes before.
  for (const secret of [...ACCOUNT_KEY.split("\n").slice(1, -2), ...parts]) expect(shown).not.toContain(secret);
  expect(errors.slice(1).join()).not.toContain(TOKEN.slice(1));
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
    // OpenSSL says whether the signature is right on stderr, and succeeds either way.
    const check = Bun.spawnSync(["openssl", "req", "-inform", "DER", "-in", "many.csr", "-noout", "-verify", "-text"], { cwd: dir });
    expect(check.stderr.toString()).toContain("verify OK");
    const text = check.stdout.toString();
    expect(text).toContain("Subject: CN = example.com");
    expect(text.match(/DNS:/g)).toHaveLength(101);
  });

  test("one for another key, for other names, without its chain or with another's is refused", () => {
    const key = newKey();
    const pem = signed(signingRequest(key, ["example.com"]));
    expect(() => readChain(pem, newKey(), ["example.com"])).toThrow("another key");
    expect(() => readChain(pem, key, ["example.com", "*.example.com"])).toThrow("without *.example.com");
    expect(() => readChain(pem.split("-----END CERTIFICATE-----")[0]!, key, ["example.com"])).toThrow("no certificate");
    openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "other.key", "-out", "other.crt", "-subj", "/CN=Other CA");
    const leaf = pem.slice(0, pem.indexOf("-----END CERTIFICATE-----")) + "-----END CERTIFICATE-----\n";
    expect(() => readChain(leaf + readFileSync(join(dir, "other.crt"), "utf8"), key, ["example.com"])).toThrow("does not belong");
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

  test("the window is read without an account; without one it is asked for again in six hours", async () => {
    const { ca, client, clock } = setup();
    const window = (wait?: string, end = "2027-02-13T00:00:00Z"): Answer => ({ body: { suggestedWindow: { start: "2027-02-12T00:00:00Z", end } }, headers: wait ? { "Retry-After": wait } : {} });
    const acme = client();
    const given = { start: Date.parse("2027-02-12T00:00:00Z"), end: Date.parse("2027-02-13T00:00:00Z") };
    for (const [answers, expected, minutes] of [
      [[window("21600")], given, 360], [[window("1")], given, 1], [[window("999999")], given, 1440], [[null, window()], given, 360],
      [[window("7200", "2027-02-12T00:00:00Z")], null, 120], [[problem("malformed", "", 404)], null, 360],
    ] as const) {
      ca.instead["/renewal/abc.def"] = [...answers];
      const { window: found, askAgainAt } = await acme.renewal("abc.def");
      expect([found, askAgainAt - clock.now()]).toEqual([expected, minutes * MINUTE]);
    }
    ca.instead["/renewal/abc.def"] = [problem("unauthorized")];
    expect(await failure(acme.renewal("abc.def"))).toMatchObject({ status: 403 });
    expect(ca.calls).toEqual([]);
  });
});
