// A Let's Encrypt made up here, whose certificates are real ones by OpenSSL.
import { afterAll, beforeAll, expect } from "bun:test";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CA = "https://ca.example.net";
export const TOKEN = "t0ken-".padEnd(43, "x");

export let dir = "";
export function openssl(...args: string[]): string {
  const run = Bun.spawnSync(["openssl", ...args], { cwd: dir });
  if (!run.success) throw new Error(run.stderr.toString());
  return run.stdout.toString();
}

/** Makes the CA's key for the tests of a file, and removes it after them. */
export function useCa(): void {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "clp-acme-"));
    openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "3650",
      "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/O=Let's Encrypt/CN=Test CA", "-addext", "subjectKeyIdentifier=hash");
    writeFileSync(join(dir, "ca.cnf"), ["[ca]", "default_ca=c", "[c]", "new_certs_dir=.", "database=index", "serial=serial", "default_md=sha256", "policy=p", "unique_subject=no",
      "copy_extensions=copyall", "x509_extensions=x", "email_in_dn=no", "[p]", "commonName=optional", "[x]", "authorityKeyIdentifier=keyid", ""].join("\n"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
}

const stamp = (time: number): string => new Date(time).toISOString().replace(/[-:T]|\.\d+/g, "");

/** Signs a request as the CA would, 64 days long. */
export function signed(csr: Buffer, { commonName = true, serial = "0A1B2C", from = Date.now() } = {}): string {
  writeFileSync(join(dir, "leaf.csr"), `-----BEGIN CERTIFICATE REQUEST-----\n${csr.toString("base64").replace(/.{64}/g, "$&\n")}\n-----END CERTIFICATE REQUEST-----\n`);
  writeFileSync(join(dir, "index"), "");
  writeFileSync(join(dir, "serial"), `${serial}\n`);
  const leaf = openssl("ca", "-batch", "-config", "ca.cnf", "-in", "leaf.csr", "-cert", "ca.crt", "-keyfile", "ca.key", "-notext",
    "-startdate", stamp(from), "-enddate", stamp(from + 64 * 86_400_000), ...(commonName ? [] : ["-subj", "/"]));
  return `${leaf}\n${readFileSync(join(dir, "ca.crt"), "utf8")}`;
}

export interface Call { path: string; payload: Record<string, unknown> | null; header: Record<string, unknown>; body: string }
export type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };

/** A CA that checks each signature, nonce and TXT value, and can be told to answer a path in another way. */
export class FakeCa {
  readonly calls: Call[] = [];
  /** Answers used up one by one before the usual one, which undefined stands for; null is no answer at all, and "lost" an answer that gets lost after the request took effect. */
  readonly instead: Record<string, (Answer | null | undefined | "lost")[]> = {};
  meta: unknown = { profiles: { classic: "", shortlived: "" } };
  commonName = true;
  /** What its certificates are dated by. */
  now = Date.now;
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
        this.chain = signed(Buffer.from(String(call!.payload!.csr), "base64url"), { commonName: this.commonName, from: this.now() });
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
