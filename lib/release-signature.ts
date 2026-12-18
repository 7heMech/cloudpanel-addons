// Offline Ed25519 SSHSIG verification for SHA256SUMS.sig against pinned
// release keys, used during root-side updates.
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { RELEASE_KEYS } from "./release-keys";

export const RELEASE_NAMESPACE = "clp-addons-release";
export const SIGNATURE_ASSET = "SHA256SUMS.sig";

const MAGIC = Buffer.from("SSHSIG");
const KEY_TYPE = "ssh-ed25519";
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const HASHES = { sha512: "sha512", sha256: "sha256" } as const;

/** The bytes that are signed: the tag, then SHA256SUMS exactly as published. */
export function releaseMessage(tag: string, sums: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${RELEASE_NAMESPACE} ${tag}\n`), sums]);
}

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Buffer) {}
  take(length: number): Buffer {
    if (length > this.bytes.length - this.offset) throw new Error("truncated signature");
    const part = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return part;
  }
  uint32(): number {
    return this.take(4).readUInt32BE(0);
  }
  string(): Buffer {
    return this.take(this.uint32());
  }
  end(): void {
    if (this.offset !== this.bytes.length) throw new Error("trailing data in signature");
  }
}

function sshString(bytes: Buffer | string): Buffer {
  const body = Buffer.from(bytes);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

function unarmor(armored: string): Buffer {
  const match = armored.trim().match(/^-----BEGIN SSH SIGNATURE-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END SSH SIGNATURE-----$/);
  if (!match) throw new Error("not an SSH signature");
  return Buffer.from(match[1]!.replace(/\s+/g, ""), "base64");
}

function keyBlob(line: string): Buffer | null {
  const [type, data] = line.trim().split(/\s+/);
  return type === KEY_TYPE && data ? Buffer.from(data, "base64") : null;
}

/** Throws unless `armored` is an SSHSIG over `message` by one of `keys` for the release namespace. */
export function verifyReleaseSignature(
  armored: string,
  message: Buffer,
  keys: readonly string[] = RELEASE_KEYS,
): void {
  const trusted = keys.map(keyBlob).filter((blob): blob is Buffer => blob !== null);
  if (!trusted.length) throw new Error("no release signing key is trusted by this build");
  const reader = new Reader(unarmor(armored));
  if (!reader.take(MAGIC.length).equals(MAGIC)) throw new Error("not an SSH signature");
  if (reader.uint32() !== 1) throw new Error("unsupported signature version");
  const publicKey = reader.string();
  const namespace = reader.string().toString("utf-8");
  reader.string();
  const hashName = reader.string().toString("utf-8");
  const signatureBlob = reader.string();
  reader.end();
  if (namespace !== RELEASE_NAMESPACE) throw new Error(`signature is for namespace '${namespace}'`);
  if (!Object.hasOwn(HASHES, hashName)) throw new Error(`unsupported signature hash '${hashName}'`);
  if (!trusted.some((blob) => blob.equals(publicKey))) throw new Error("signed by a key this build does not trust");

  const key = new Reader(publicKey);
  if (key.string().toString("utf-8") !== KEY_TYPE) throw new Error("unsupported key type");
  const raw = key.string();
  key.end();
  if (raw.length !== 32) throw new Error("malformed public key");
  const signature = new Reader(signatureBlob);
  if (signature.string().toString("utf-8") !== KEY_TYPE) throw new Error("unsupported signature type");
  const rawSignature = signature.string();
  signature.end();

  const digest = new Bun.CryptoHasher(HASHES[hashName as keyof typeof HASHES]).update(message).digest();
  const signed = Buffer.concat([MAGIC, sshString(namespace), sshString(""), sshString(hashName), sshString(digest)]);
  const publicKeyObject = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
  if (!cryptoVerify(null, signed, publicKeyObject, rawSignature)) throw new Error("signature does not match");
}
