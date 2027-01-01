/**
 * What an ACME order needs besides the protocol: the names it may ask for, a
 * key with its signing request, whether what came back can be installed, and
 * when to renew it.
 */
import { createPublicKey, generateKeyPairSync, type KeyObject, sign, X509Certificate } from "node:crypto";
import { failAction } from "../../lib/action";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const NAME = new RegExp(`^(?:\\*\\.)?(?:${LABEL}\\.)+${LABEL}$`);
/** Let's Encrypt's limit for one certificate. */
const MAX_NAMES = 100;
/** A longer name is left out of the subject, and CloudPanel cannot read a certificate without one there. */
const MAX_COMMON_NAME = 64;
const DAY = 86_400_000;

/** The names to order, without those a wildcard among them covers, which Let's Encrypt refuses as redundant. */
export function certificateNames(names: string[]): string[] {
  const unique = [...new Set(names.map((name) => name.trim().toLowerCase()))];
  const wrong = unique.find((name) => name.length > 253 || !NAME.test(name));
  if (wrong !== undefined) failAction(`${JSON.stringify(wrong.slice(0, 253))} is not a name a certificate can have`);
  const wanted = unique.filter((name) => name.startsWith("*.") || !unique.includes(name.replace(/^[^.]+/, "*")));
  if (!wanted.length || wanted.length > MAX_NAMES) failAction(`a certificate has 1 to ${MAX_NAMES} names`);
  commonName(wanted);
  return wanted;
}

function commonName(names: string[]): string {
  return names.find((name) => name.length <= MAX_COMMON_NAME)
    ?? failAction(`CloudPanel needs a certificate with a name of at most ${MAX_COMMON_NAME} characters, and ${names[0]} is longer`);
}

function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const size = Buffer.from(body.length.toString(16).padStart(body.length > 0xff ? 4 : 2, "0"), "hex");
  return Buffer.concat([Buffer.of(tag), body.length < 0x80 ? size : Buffer.concat([Buffer.of(0x80 | size.length), size]), body]);
}

const SEQUENCE = 0x30;
const SET = 0x31;
const COMMON_NAME = Buffer.from("0603550403", "hex");
const EXTENSION_REQUEST = Buffer.from("06092a864886f70d01090e", "hex");
const ALTERNATIVE_NAMES = Buffer.from("0603551d11", "hex");
const ECDSA_SHA256 = Buffer.from("06082a8648ce3d040302", "hex");

export function newKey(): KeyObject {
  return generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
}

export function keyPem(key: KeyObject): string {
  return key.export({ type: "pkcs8", format: "pem" }).toString();
}

/** A PKCS #10 request in DER, as RFC 2986 has it. */
export function signingRequest(key: KeyObject, names: string[]): Buffer {
  const publicKey = createPublicKey(key).export({ type: "spki", format: "der" });
  const subject = der(SEQUENCE, der(SET, der(SEQUENCE, COMMON_NAME, der(0x0c, Buffer.from(commonName(names))))));
  const alternatives = der(SEQUENCE, ...names.map((name) => der(0x82, Buffer.from(name))));
  const extensions = der(SEQUENCE, der(SEQUENCE, ALTERNATIVE_NAMES, der(0x04, alternatives)));
  const request = der(SEQUENCE, der(0x02, Buffer.of(0)), subject, publicKey, der(0xa0, der(SEQUENCE, EXTENSION_REQUEST, der(SET, extensions))));
  return der(SEQUENCE, request, der(SEQUENCE, ECDSA_SHA256), der(0x03, Buffer.of(0), sign("sha256", request, key)));
}

export interface Certificate {
  /** The site's own certificate, and the rest of the chain, each in PEM as `clpctl` takes them. */
  certificate: string;
  chain: string;
  /** Names it to Let's Encrypt when asking when to renew it, and as what a new order replaces (RFC 9773). */
  id: string;
  notBefore: number;
  notAfter: number;
}

/** What `pem` holds, once it is sure that CloudPanel can read it and that it is for this key and all of `names`. */
export function readChain(pem: string, key: KeyObject, names: string[]): Certificate {
  const [certificate, ...chain] = pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? [];
  if (!certificate || !chain.length) failAction("Let's Encrypt sent no certificate with its chain");
  const links = [certificate, ...chain].map((link) => new X509Certificate(link));
  const parsed = links[0]!;
  if (links.some((link, at) => at > 0 && !links[at - 1]!.checkIssued(link))) failAction("Let's Encrypt sent a chain that does not belong to the certificate");
  if (!parsed.checkPrivateKey(key)) failAction("Let's Encrypt sent a certificate for another key");
  const covered = (parsed.subjectAltName ?? "").split(", ");
  const missing = names.find((name) => !covered.includes(`DNS:${name}`));
  if (missing) failAction(`Let's Encrypt sent a certificate without ${missing}`);
  if (!/^CN=./m.test(parsed.subject ?? "")) failAction("Let's Encrypt sent a certificate without a common name, which CloudPanel cannot read");
  return {
    certificate: `${certificate}\n`, chain: `${chain.join("\n")}\n`, id: certificateId(parsed),
    notBefore: Date.parse(parsed.validFrom), notAfter: Date.parse(parsed.validTo),
  };
}

/** The authority key identifier, read from its extension as Node does not give it, and the serial number. */
function certificateId({ raw, serialNumber }: X509Certificate): string {
  // The extension's OID, then an octet string with a sequence, whose first field is the identifier. Each is shorter than 128 bytes.
  const at = raw.indexOf(Buffer.from("0603551d23", "hex")) + 5;
  const keyId = raw.subarray(at + 6, at + 6 + raw[at + 5]!);
  if (at < 5 || raw[at] !== 0x04 || raw[at + 2] !== SEQUENCE || raw[at + 4] !== 0x80) failAction("Let's Encrypt sent a certificate that does not name its issuer's key");
  const digits = serialNumber.padStart(serialNumber.length + serialNumber.length % 2, "0");
  // DER's leading zero byte, which keeps the number positive, is part of it.
  const serial = Buffer.from(/^[89a-f]/i.test(digits) ? `00${digits}` : digits, "hex");
  return `${keyId.toString("base64url")}.${serial.toString("base64url")}`;
}

/** When Let's Encrypt would like a certificate renewed. */
export interface RenewalWindow { start: number; end: number }

/**
 * When to renew. Let's Encrypt's own window counts, which it also moves ahead
 * for a certificate it has to revoke. Without one it is when a third of the
 * lifetime is left, or half of one under ten days, as lifetimes keep getting
 * shorter. `pick`, from 0 to 1, spreads renewals over the window: draw it once
 * per certificate and keep it.
 */
export function renewalTime({ notBefore, notAfter }: Pick<Certificate, "notBefore" | "notAfter">, window: RenewalWindow | null, pick: number): number {
  if (window && window.end <= notAfter) return window.start + (window.end - window.start) * pick;
  const lifetime = notAfter - notBefore;
  return notAfter - lifetime / (lifetime < 10 * DAY ? 2 : 3);
}
