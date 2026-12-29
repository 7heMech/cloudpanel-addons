// What a hostname resolves to in public DNS: A and AAAA records from the
// nameservers in /etc/resolv.conf, asked over UDP and then TCP (RFC 1035).
// /etc/hosts is deliberately not read, since a panel or site name pointed at
// loopback there says nothing about where visitors arrive. Bun's own resolver
// is c-ares, which `TRIM_OPTIONS` leaves out of the binary.
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, isIP } from "node:net";

const TYPE_A = 1;
const TYPE_AAAA = 28;
const CLASS_IN = 1;
const HEADER_BYTES = 12;
const IS_ANSWER = 0x8000;
const TRUNCATED = 0x0200;
const NO_ERROR = 0;
const NO_SUCH_NAME = 3;
/** As the C library: further nameservers in the file are ignored. */
const MAX_SERVERS = 3;

type RecordType = typeof TYPE_A | typeof TYPE_AAAA;

export interface ResolveOptions {
  servers?: string[];
  port?: number;
  timeoutMs?: number;
  tries?: number;
  /** Leaves IPv6 out, whose failing would otherwise fail the IPv4 too. */
  ipv4Only?: boolean;
}

type LookupSettings = Required<Omit<ResolveOptions, "ipv4Only">>;

/** The nameservers of a resolv.conf; like the C library, this server itself when it names none. */
export function nameservers(resolvConf: string): string[] {
  const servers = [...resolvConf.matchAll(/^nameserver[ \t]+([^\s#;]+)/gm)]
    .map((match) => match[1]!)
    .filter((address) => isIP(address.replace(/%[\w.-]+$/, "")) !== 0);
  return servers.length ? servers.slice(0, MAX_SERVERS) : ["127.0.0.1"];
}

function systemNameservers(): string[] {
  try {
    return nameservers(readFileSync("/etc/resolv.conf", "utf8"));
  } catch {
    return nameservers("");
  }
}

/** The name as length-prefixed labels, or null for one DNS cannot carry. */
function encodeName(host: string): Buffer | null {
  const name = host.replace(/\.$/, "");
  if (name.length > 253 || !/^[\x21-\x7e]+$/.test(name)) return null;
  const labels = name.split(".");
  if (labels.some((label) => label.length < 1 || label.length > 63)) return null;
  return Buffer.concat([...labels.flatMap((label) => [Buffer.of(label.length), Buffer.from(label, "latin1")]), Buffer.of(0)]);
}

/** A recursive query for one name and type, without TCP's length prefix. */
function encodeQuery(id: number, question: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  return Buffer.concat([header, question]);
}

/** Where the name at `at` ends. Its target does not matter, so a compression pointer is not followed. */
function skipName(message: Buffer, at: number): number {
  for (;;) {
    const length = message.readUInt8(at);
    if (length === 0) return at + 1;
    if (length >= 0xc0) return at + 2;
    if (length > 63) throw new Error("the answer has a malformed name");
    at += length + 1;
  }
}

function addressText(data: Buffer): string {
  if (data.byteLength === 4) return data.join(".");
  const groups = Array.from({ length: 8 }, (_, index) => data.readUInt16BE(index * 2).toString(16));
  return new URL(`http://[${groups.join(":")}]/`).hostname.slice(1, -1);
}

/** Whether a message answers this very query. Nameservers may write the name in another case. */
function answers(query: Buffer, message: Buffer): boolean {
  if (message.byteLength < HEADER_BYTES) return false;
  if (message.readUInt16BE(0) !== query.readUInt16BE(0) || !(message.readUInt16BE(2) & IS_ANSWER)) return false;
  const question = query.subarray(HEADER_BYTES);
  const asked = message.subarray(HEADER_BYTES, HEADER_BYTES + question.byteLength);
  return message.readUInt16BE(4) === 1 && asked.toString("latin1").toLowerCase() === question.toString("latin1").toLowerCase();
}

/**
 * The addresses in an answer to `query`; none when the name does not exist or
 * has none of this type. Throws for anything that does not settle the question:
 * a message that is malformed, truncated or not its answer, or a server failure.
 */
export function decodeAnswer(query: Buffer, answer: Buffer, type: RecordType): string[] {
  if (!answers(query, answer)) throw new Error("not the answer to this query");
  const flags = answer.readUInt16BE(2);
  if (flags & TRUNCATED) throw new Error("the answer is truncated");
  const code = flags & 0x0f;
  if (code === NO_SUCH_NAME) return [];
  if (code !== NO_ERROR) throw new Error(`the nameserver answered with error ${code}`);
  const size = type === TYPE_A ? 4 : 16;
  const addresses: string[] = [];
  let at = query.byteLength;
  for (let left = answer.readUInt16BE(6); left > 0; left--) {
    at = skipName(answer, at);
    const length = answer.readUInt16BE(at + 8);
    const data = answer.subarray(at + 10, at + 10 + length);
    if (data.byteLength !== length) throw new Error("the answer is cut short");
    // The CNAMEs that lead to an address come in the same answer.
    if (answer.readUInt16BE(at) === type && answer.readUInt16BE(at + 2) === CLASS_IN) {
      if (length !== size) throw new Error("the answer has a malformed address");
      addresses.push(addressText(data));
    }
    at += 10 + length;
  }
  return addresses;
}

/** Fails a wait after `timeoutMs`, or once `signal` aborts. Returns what ends the watch. */
function limit(fail: (error: unknown) => void, timeoutMs: number, signal: AbortSignal): () => void {
  const timer = setTimeout(() => fail(new Error("the nameserver did not answer in time")), timeoutMs);
  const abort = () => fail(signal.reason);
  signal.addEventListener("abort", abort);
  return () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  };
}

/** Sends one datagram and returns the first that answers it. A connected socket takes none from anyone else. */
async function overUdp(hostname: string, port: number, query: Buffer, timeoutMs: number, signal: AbortSignal): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const socket = await Bun.udpSocket({
    hostname: hostname.includes(":") ? "::" : "0.0.0.0",
    connect: { hostname, port },
    socket: {
      data(from: Bun.udp.ConnectedSocket<"buffer">, message, port, address) {
        const peer = from.remoteAddress;
        // A link-local sender comes with its interface, which `peer` leaves out.
        if (port === peer.port && address.replace(/%.*/, "") === peer.address && answers(query, message)) resolve(message);
      },
      error() { reject(new Error("the nameserver cannot be reached over UDP")); },
    },
  });
  const release = limit(reject, timeoutMs, signal);
  try {
    signal.throwIfAborted();
    socket.send(query);
    return await promise;
  } finally {
    release();
    socket.close();
  }
}

/** Sends one length-prefixed message and returns the one that comes back. */
async function overTcp(host: string, port: number, query: Buffer, timeoutMs: number, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  let received: Buffer = Buffer.alloc(0);
  const prefix = Buffer.alloc(2);
  prefix.writeUInt16BE(query.byteLength);
  // `Bun.connect` has no way to give up on a connection that is still opening.
  const socket = connect({ host, port }, () => { socket.write(Buffer.concat([prefix, query])); });
  socket.on("data", (chunk: Buffer) => {
    received = Buffer.concat([received, chunk]);
    const length = received.byteLength < 2 ? Infinity : received.readUInt16BE(0);
    if (received.byteLength >= length + 2) resolve(received.subarray(2, length + 2));
  });
  socket.on("error", reject);
  socket.on("close", () => reject(new Error("the nameserver closed the connection")));
  const release = limit(reject, timeoutMs, signal);
  try {
    return await promise;
  } finally {
    release();
    socket.destroy();
  }
}

/** Asks one nameserver: over TCP too when UDP brings no answer, or one too long for a datagram. */
async function ask(
  server: string, query: Buffer, type: RecordType, { port, timeoutMs }: LookupSettings, signal: AbortSignal,
): Promise<string[]> {
  const reply = await overUdp(server, port, query, timeoutMs, signal).catch(() => null);
  if (reply && !(reply.readUInt16BE(2) & TRUNCATED)) return decodeAnswer(query, reply, type);
  return decodeAnswer(query, await overTcp(server, port, query, timeoutMs, signal), type);
}

async function lookup(name: Buffer, type: RecordType, options: LookupSettings, signal: AbortSignal): Promise<string[]> {
  const suffix = Buffer.alloc(4);
  suffix.writeUInt16BE(type, 0);
  suffix.writeUInt16BE(CLASS_IN, 2);
  const question = Buffer.concat([name, suffix]);
  let failure: unknown;
  for (let round = 0; round < options.tries; round++) {
    for (const server of options.servers) {
      try {
        return await ask(server, encodeQuery(randomInt(0x10000), question), type, options, signal);
      } catch (error) {
        signal.throwIfAborted();
        failure = error;
      }
    }
  }
  throw failure ?? new Error("there is no nameserver to ask");
}

/**
 * Every address of a hostname, IPv4 first; none when it does not resolve.
 * Throws when no nameserver settles each type asked for, since the addresses of one
 * alone would pass for all of them.
 */
export async function resolveAddresses(host: string, options: ResolveOptions = {}): Promise<string[]> {
  const name = encodeName(host);
  if (!name) return [];
  const settings = { servers: options.servers ?? systemNameservers(), port: 53, timeoutMs: 2_000, tries: 2, ...options };
  const stop = new AbortController();
  const types: RecordType[] = options.ipv4Only ? [TYPE_A] : [TYPE_A, TYPE_AAAA];
  const lookups = types.map((type) => lookup(name, type, settings, stop.signal).catch((error) => {
    stop.abort(error);
    throw error;
  }));
  // One failure ends both, and this returns only once neither has a socket open.
  await Promise.allSettled(lookups);
  return (await Promise.all(lookups)).flat();
}
