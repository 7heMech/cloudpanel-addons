import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { verifyAttestation } from "../cli/release";
import { checkSums } from "../tools/sign-release";
import { RELEASE_NAMESPACE, releaseMessage, verifyReleaseSignature } from "../lib/release-signature";

const string = (bytes: Buffer | string) => {
  const body = Buffer.from(bytes);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
};

function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const blob = Buffer.concat([string("ssh-ed25519"), string(raw)]);
  return { privateKey, blob, line: `ssh-ed25519 ${blob.toString("base64")} test` };
}

function sshsig(key: ReturnType<typeof newKey>, message: Buffer, namespace = RELEASE_NAMESPACE, hash = "sha512", digestWith = hash): string {
  const digest = new Bun.CryptoHasher(digestWith as "sha512").update(message).digest();
  const signed = Buffer.concat([Buffer.from("SSHSIG"), string(namespace), string(""), string(hash), string(digest)]);
  const signature = sign(null, signed, key.privateKey);
  const version = Buffer.alloc(4);
  version.writeUInt32BE(1);
  const blob = Buffer.concat([Buffer.from("SSHSIG"), version, string(key.blob), string(namespace), string(""), string(hash),
    string(Buffer.concat([string("ssh-ed25519"), string(signature)]))]);
  return `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64").replace(/(.{70})/g, "$1\n")}\n-----END SSH SIGNATURE-----\n`;
}

const key = newKey();
const binary = Buffer.from("binary bytes");
const digest = new Bun.CryptoHasher("sha256").update(binary).digest("hex");
const sums = Buffer.from(`${digest}  clp-addons-linux-x64\n`);
const message = releaseMessage("v2.0.0", sums);

test("a signature by a trusted key over the tag and sums verifies", () => {
  verifyReleaseSignature(sshsig(key, message), message, [key.line]);
  verifyReleaseSignature(sshsig(key, message, RELEASE_NAMESPACE, "sha256"), message, [key.line]);
});

test("the message binds the tag and the exact SHA256SUMS bytes", () => {
  expect(releaseMessage("v2.0.0", sums).toString()).toBe(`clp-addons-release v2.0.0\n${sums}`);
  const signature = sshsig(key, message);
  expect(() => verifyReleaseSignature(signature, releaseMessage("v2.0.1", sums), [key.line])).toThrow("signature does not match");
  expect(() => verifyReleaseSignature(signature, releaseMessage("v2.0.0", Buffer.concat([sums, Buffer.from("\n")])), [key.line])).toThrow("signature does not match");
});

test("another namespace, an unknown key, or no trusted key is refused", () => {
  expect(() => verifyReleaseSignature(sshsig(key, message, "file"), message, [key.line])).toThrow("namespace 'file'");
  expect(() => verifyReleaseSignature(sshsig(key, message), message, [newKey().line])).toThrow("does not trust");
  expect(() => verifyReleaseSignature(sshsig(key, message), message, [])).toThrow("no release signing key");
  expect(() => verifyReleaseSignature(sshsig(key, message, RELEASE_NAMESPACE, "md5"), message, [key.line])).toThrow("unsupported signature hash");
  expect(() => verifyReleaseSignature(sshsig(key, message, RELEASE_NAMESPACE, "toString", "sha256"), message, [key.line])).toThrow("unsupported signature hash");
  expect(() => verifyReleaseSignature("garbage", message, [key.line])).toThrow("not an SSH signature");
});

const sigstoreFixtures = join(import.meta.dir, "fixtures/sigstore");
const trustedRoot = async () => TrustedRoot.fromJSON(JSON.parse(readFileSync(join(sigstoreFixtures, "trusted_root.json"), "utf-8")));
const attested = readFileSync(join(sigstoreFixtures, "install-v1.5.2.sh"));
const bundles = readFileSync(join(sigstoreFixtures, "attestations-v1.5.2.jsonl"), "utf-8");

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function serve(files: Record<string, string | Buffer>): void {
  globalThis.fetch = (async (url: string) => new Response(files[String(url).split("/").pop()!] ?? "", { status: String(url).split("/").pop()! in files ? 200 : 404 })) as typeof fetch;
}

function release(tag: string, ...names: string[]) {
  return { tag, assets: new Map(names.map((name) => [name, `https://example.invalid/${name}`])) };
}

const artifact = { name: "clp-addons-linux-x64", bytes: binary };

test("a release signed offline is accepted without any attestation", async () => {
  serve({ SHA256SUMS: sums, "SHA256SUMS.sig": sshsig(key, message) });
  await verifyAttestation(release("v2.0.0", "SHA256SUMS", "SHA256SUMS.sig"), [artifact], false, trustedRoot, [key.line]);
});

test("an old signed release cannot be replayed under a newer tag", async () => {
  serve({ SHA256SUMS: sums, "SHA256SUMS.sig": sshsig(key, message) });
  await expect(verifyAttestation(release("v2.0.1", "SHA256SUMS", "SHA256SUMS.sig"), [artifact], false, trustedRoot, [key.line]))
    .rejects.toThrow("SHA256SUMS.sig does not verify");
});

test("tampered SHA256SUMS is refused", async () => {
  serve({ SHA256SUMS: Buffer.concat([sums, Buffer.from(`${"0".repeat(64)}  other\n`)]), "SHA256SUMS.sig": sshsig(key, message) });
  await expect(verifyAttestation(release("v2.0.0", "SHA256SUMS", "SHA256SUMS.sig"), [artifact], false, trustedRoot, [key.line]))
    .rejects.toThrow("SHA256SUMS.sig does not verify");
});

test("a file that differs from the signed sums is refused", async () => {
  serve({ SHA256SUMS: sums, "SHA256SUMS.sig": sshsig(key, message) });
  await expect(verifyAttestation(release("v2.0.0", "SHA256SUMS", "SHA256SUMS.sig"), [{ ...artifact, bytes: Buffer.from("other") }], false, trustedRoot, [key.line]))
    .rejects.toThrow("does not match the signed SHA256SUMS");
  await expect(verifyAttestation(release("v2.0.0", "SHA256SUMS", "SHA256SUMS.sig"), [{ name: "unlisted", bytes: binary }], false, trustedRoot, [key.line]))
    .rejects.toThrow("does not list unlisted");
});

test("an unknown key is refused", async () => {
  serve({ SHA256SUMS: sums, "SHA256SUMS.sig": sshsig(newKey(), message) });
  await expect(verifyAttestation(release("v2.0.0", "SHA256SUMS", "SHA256SUMS.sig"), [artifact], false, trustedRoot, [key.line]))
    .rejects.toThrow("does not trust");
});

test("a verifying attestation is preferred and the signature never fetched", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (url: string) => {
    requests.push(String(url));
    return new Response(bundles);
  }) as typeof fetch;
  await verifyAttestation(release("v1.5.2", "attestations.jsonl", "SHA256SUMS", "SHA256SUMS.sig"), [{ name: "install.sh", bytes: attested }], false, trustedRoot, []);
  expect(requests).toEqual(["https://example.invalid/attestations.jsonl"]);
});

test("a forged attestation stays fatal even when a valid signature exists", async () => {
  const forged = bundles.trim().split("\n").map((line) => {
    const bundle = JSON.parse(line);
    const bytes = Buffer.from(bundle.dsseEnvelope.signatures[0].sig, "base64");
    bytes[10]! ^= 1;
    bundle.dsseEnvelope.signatures[0].sig = bytes.toString("base64");
    return JSON.stringify(bundle);
  }).join("\n");
  const installSums = Buffer.from(`${new Bun.CryptoHasher("sha256").update(attested).digest("hex")}  install.sh\n`);
  serve({ "attestations.jsonl": forged, SHA256SUMS: installSums, "SHA256SUMS.sig": sshsig(key, releaseMessage("v1.5.2", installSums)) });
  await expect(verifyAttestation(release("v1.5.2", "attestations.jsonl", "SHA256SUMS", "SHA256SUMS.sig"), [{ name: "install.sh", bytes: attested }], false, trustedRoot, [key.line]))
    .rejects.toThrow("provenance verification failed for install.sh");
});

test("an attestation that does not name these bytes falls back to the signature", async () => {
  serve({ "attestations.jsonl": bundles, SHA256SUMS: sums, "SHA256SUMS.sig": sshsig(key, message) });
  await verifyAttestation(release("v2.0.0", "attestations.jsonl", "SHA256SUMS", "SHA256SUMS.sig"), [artifact], false, trustedRoot, [key.line]);
});

test("ssh-keygen's own signature verifies", async () => {
  if (!Bun.which("ssh-keygen")) return;
  const dir = mkdtempSync(join(tmpdir(), "ssh-sig-"));
  try {
    const keyFile = join(dir, "key");
    expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", keyFile]).exitCode).toBe(0);
    const signed = Bun.spawnSync(["ssh-keygen", "-Y", "sign", "-n", RELEASE_NAMESPACE, "-f", keyFile], { stdin: message, stdout: "pipe" });
    expect(signed.exitCode).toBe(0);
    verifyReleaseSignature(signed.stdout.toString(), message, [readFileSync(`${keyFile}.pub`, "utf-8")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the signing tool refuses files that differ from, are missing from, or repeat in SHA256SUMS", () => {
  const dir = mkdtempSync(join(tmpdir(), "sign-check-"));
  try {
    writeFileSync(join(dir, "a"), "one");
    const good = new Bun.CryptoHasher("sha256").update("one").digest("hex");
    expect(checkSums(dir, `${good}  a\n`)).toEqual([{ name: "a", digest: good }]);
    expect(() => checkSums(dir, `${"0".repeat(64)}  a\n`)).toThrow("does not match");
    expect(() => checkSums(dir, `${good}  a\n${good}  b\n`)).toThrow("missing");
    expect(() => checkSums(dir, `${good}  a\n${good}  a\n`)).toThrow("more than once");
    expect(() => checkSums(dir, "")).toThrow("no files");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
