// The DNS lookups behind the provider firewalls' review, against nameservers
// this file runs.
import { dlopen, FFIType } from "bun:ffi";
import { afterEach, expect, test } from "bun:test";
import { readdirSync, readlinkSync } from "node:fs";
import { connect } from "node:net";
import { authoritativeTxt, decodeAnswer, nameservers, resolveAddresses } from "../addons/firewall/resolve";

type Reply = (query: Buffer) => { answer: Buffer; pieces?: number } | "silence" | "hang up";
type Closing = { stop(force?: boolean): void } | { close(): void };
const running: Closing[] = [];
afterEach(() => { for (const server of running.splice(0)) "stop" in server ? server.stop(true) : server.close(); });

const LOOPBACK = "127.0.0.1";

function listenTcp(reply: Reply, heard: (query: Buffer) => void) {
  return Bun.listen<{ received: Buffer }>({
    hostname: LOOPBACK,
    port: 0,
    socket: {
      open(socket) { socket.data = { received: Buffer.alloc(0) }; },
      async data(socket, chunk) {
        socket.data.received = Buffer.concat([socket.data.received, chunk]);
        const { received } = socket.data;
        if (received.length < 2 || received.length < received.readUInt16BE(0) + 2) return;
        const query = received.subarray(2);
        heard(query);
        const response = reply(query);
        if (response === "silence") return;
        if (response === "hang up") { socket.end(); return; }
        const framed = Buffer.concat([Buffer.alloc(2), response.answer]);
        framed.writeUInt16BE(response.answer.length);
        const size = Math.ceil(framed.length / (response.pieces ?? 1));
        for (let at = 0; at < framed.length; at += size) {
          socket.write(framed.subarray(at, at + size));
          socket.flush();
          await Bun.sleep(2);
        }
      },
    },
  });
}

/** A nameserver on one port, closed for the transport it has no reply for. `asked` lists its queries, as `udp name type`, in order. */
async function nameserver(replies: { udp?: Reply; tcp?: Reply }, hostname = LOOPBACK): Promise<{ port: number; asked: string[] }> {
  const asked: string[] = [];
  const heard = (transport: string) => (query: Buffer) => { asked.push(`${transport} ${nameOf(query)} ${typeOf(query)}`); };
  for (let tries = 0; ; tries++) {
    const tcp = replies.tcp && listenTcp(replies.tcp, heard("tcp"));
    if (tcp) running.push(tcp);
    if (!replies.udp) return { port: tcp!.port, asked };
    try {
      const udp = await Bun.udpSocket({
        hostname,
        port: tcp?.port ?? 0,
        socket: {
          data(socket, query, port, address) {
            heard("udp")(query);
            const response = replies.udp!(query);
            if (typeof response === "object") socket.send(response.answer, port, address);
          },
        },
      });
      running.push(udp);
      return { port: udp.port, asked };
    } catch (error) {
      // Another process may hold that port for UDP.
      if (!tcp || tries === 5) throw error;
    }
  }
}

function nameOf(query: Buffer): string {
  const labels: string[] = [];
  for (let at = 12; query[at]; at += query[at]! + 1) labels.push(query.toString("latin1", at + 1, at + 1 + query[at]!));
  return labels.join(".");
}

const typeOf = (query: Buffer) => (query.readUInt16BE(query.length - 4) === 1 ? "A" : "AAAA");

const POINTER = Buffer.from("c00c", "hex");
function record(type: number, data: Buffer, name = POINTER, recordClass = 1): Buffer {
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(type, 0);
  fixed.writeUInt16BE(recordClass, 2);
  fixed.writeUInt32BE(300, 4);
  fixed.writeUInt16BE(data.length, 8);
  return Buffer.concat([name, fixed, data]);
}
const A = (...bytes: number[]) => record(1, Buffer.from(bytes));
const AAAA = (hex: string) => record(28, Buffer.from(hex.padEnd(32, "0"), "hex"));

function answer(query: Buffer, records: Buffer[], code = 0): Buffer {
  const head = Buffer.from(query);
  head.writeUInt16BE(0x8180 | code, 2);
  head.writeUInt16BE(records.length, 6);
  return Buffer.concat([head, ...records]);
}

const by = (records: { A?: Buffer[]; AAAA?: Buffer[] }): Reply => (query) => ({ answer: answer(query, records[typeOf(query)] ?? []) });
const truncated: Reply = (query) => { const reply = answer(query, []); reply[2]! |= 0x02; return { answer: reply }; };
const ask = (host: string, port: number, more: Parameters<typeof resolveAddresses>[1] = {}) =>
  resolveAddresses(host, { servers: [LOOPBACK], port, timeoutMs: 1_000, tries: 1, ...more });
const failure = (addresses: Promise<string[]>) => addresses.then((found) => `resolved to ${found}`, (error: Error) => error.message);

test("A and AAAA are asked for over UDP alone, and every address comes back, IPv4 first", async () => {
  const records = by({
    A: [A(104, 16, 0, 1), A(203, 0, 113, 9)],
    AAAA: [AAAA("26064700000000000000000000000001"), AAAA("20010db8")],
  });
  const { port, asked } = await nameserver({ udp: records, tcp: records });
  expect(await ask("www.example.com", port)).toEqual(["104.16.0.1", "203.0.113.9", "2606:4700::1", "2001:db8::"]);
  expect(asked.sort()).toEqual(["udp www.example.com A", "udp www.example.com AAAA"]);
});

test("a nameserver is asked over IPv6", async () => {
  const loopback = await nameserver({ udp: by({ A: [A(192, 0, 2, 6)] }) }, "::1").catch(() => null);
  // Not every build machine has IPv6.
  if (!loopback) return;
  expect(await ask("example.com", loopback.port, { servers: ["::1"] })).toEqual(["192.0.2.6"]);
  expect(loopback.asked).toHaveLength(2);
});

test("an answer too long for a datagram is asked for again over TCP", async () => {
  const many = Array.from({ length: 60 }, (_, index) => A(10, 0, 0, index));
  const { port, asked } = await nameserver({
    udp: (query) => (typeOf(query) === "A" ? truncated(query) : by({ AAAA: [AAAA("20010db8")] })(query)),
    // Sent in pieces, which are put together.
    tcp: (query) => ({ answer: answer(query, many), pieces: 9 }),
  });
  const addresses = await ask("many.example.com", port);
  expect(addresses).toHaveLength(61);
  expect(addresses.at(-1)).toBe("2001:db8::");
  expect(asked.sort()).toEqual(["tcp many.example.com A", "udp many.example.com A", "udp many.example.com AAAA"]);
});

test("a nameserver that answers only over TCP is asked there, whether UDP is refused or dropped", async () => {
  const records = by({ A: [A(192, 0, 2, 7)] });
  const refused = await nameserver({ tcp: records });
  const started = performance.now();
  expect(await ask("example.com", refused.port)).toEqual(["192.0.2.7"]);
  expect(performance.now() - started).toBeLessThan(900);
  const dropped = await nameserver({ udp: () => "silence", tcp: records });
  expect(await ask("example.com", dropped.port, { timeoutMs: 200 })).toEqual(["192.0.2.7"]);
});

test("TXT is taken from the nameserver itself, its pieces put together, and not from a cache in between", async () => {
  const text = (...pieces: string[]) => record(16, Buffer.concat(pieces.flatMap((piece) => [Buffer.of(piece.length), Buffer.from(piece)])));
  const reply = (own: boolean): Reply => (query) => {
    const message = answer(query, [text("one"), text("in ", "pieces")]);
    if (own) message[2]! |= 0x04;
    return { answer: message };
  };
  const { signal } = new AbortController();
  const from = async (own: boolean) => authoritativeTxt(LOOPBACK, "_acme-challenge.example.com", signal, { port: (await nameserver({ udp: reply(own) })).port, timeoutMs: 1_000 });
  expect(await from(true)).toEqual(["one", "in pieces"]);
  expect(await failure(from(false))).toBe("the answer is not the nameserver's own");
});

test("the CNAMEs an address stands behind are passed over", async () => {
  const cname = record(5, Buffer.concat([Buffer.from("\x03cdn"), POINTER]));
  const behind = record(1, Buffer.from([198, 51, 100, 7]), Buffer.concat([Buffer.from("\x03cdn"), POINTER]));
  const { port } = await nameserver({ udp: by({ A: [cname, record(1, Buffer.from([9, 9, 9, 9]), POINTER, 3), behind], AAAA: [cname] }) });
  expect(await ask("shop.example.com", port)).toEqual(["198.51.100.7"]);
});

test("a name that does not exist, or has no addresses, resolves to nothing at the first answer", async () => {
  for (const reply of [(query) => ({ answer: answer(query, [], 3) }), by({})] satisfies Reply[]) {
    const { port, asked } = await nameserver({ udp: reply, tcp: reply });
    expect(await ask("absent.example.com", port, { tries: 3 })).toEqual([]);
    expect(asked).toHaveLength(2);
  }
});

test("addresses of one type do not hide that the other could not be looked up", async () => {
  for (const working of ["A", "AAAA"]) {
    for (const broken of [(query) => ({ answer: answer(query, [], 2) }), () => "silence"] satisfies Reply[]) {
      const reply: Reply = (query) => (typeOf(query) === working ? by({ A: [A(104, 16, 0, 1)], AAAA: [AAAA("26064700")] })(query) : broken(query));
      const { port } = await nameserver({ udp: reply, tcp: reply });
      expect(await failure(ask("example.com", port, { timeoutMs: 100 }))).toMatch(/answered with error 2|did not answer in time/);
    }
  }
});

/** The sockets this process has open, whatever they are connected to. */
function openSockets(): number {
  return readdirSync("/proc/self/fd").filter((fd) => {
    try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith("socket:"); } catch { return false; }
  }).length;
}

test("one type failing stops the other's lookup and closes its socket", async () => {
  const refuse: Reply = (query) => ({ answer: answer(query, [], 2), pieces: 9 });
  const only = (type: string, reply: Reply, others: Reply): Reply => (query) => (typeOf(query) === type ? reply(query) : others(query));
  const stages: [asked: string[], replies: { udp: Reply; tcp: Reply }][] = [
    [["udp example.com A", "udp example.com AAAA"], { udp: only("A", () => "silence", refuse), tcp: () => "silence" }],
    [["udp example.com A", "udp example.com AAAA"], { udp: only("AAAA", () => "silence", refuse), tcp: () => "silence" }],
    [["tcp example.com A", "tcp example.com AAAA", "udp example.com A", "udp example.com AAAA"], { udp: truncated, tcp: only("A", () => "silence", refuse) }],
  ];
  for (const [expected, replies] of stages) {
    const { port, asked } = await nameserver(replies);
    const before = openSockets();
    const started = performance.now();
    // The silent type could wait four seconds here, and then ask the other nameserver.
    expect(await failure(ask("example.com", port, { timeoutMs: 2_000, servers: [LOOPBACK, "::1"], tries: 1 }))).not.toContain("resolved to");
    expect(performance.now() - started).toBeLessThan(1_000);
    await Bun.sleep(50);
    expect(openSockets()).toBe(before);
    expect(asked.sort()).toEqual(expected);
  }
});

test("a connection that never opens is closed when its time is up", async () => {
  const libc = dlopen("libc.so.6", {
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    bind: { args: [FFIType.i32, FFIType.pointer, FFIType.u32], returns: FFIType.i32 },
    listen: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    getsockname: { args: [FFIType.i32, FFIType.pointer, FFIType.pointer], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  });
  // A listener that never accepts: once its queue is full, further connections wait for a reply.
  const listener = libc.symbols.socket(2, 1, 0);
  const address = Buffer.from([2, 0, 0, 0, 127, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(libc.symbols.bind(listener, address, 16)).toBe(0);
  expect(libc.symbols.listen(listener, 0)).toBe(0);
  expect(libc.symbols.getsockname(listener, address, new Uint32Array([16]))).toBe(0);
  const port = address.readUInt16BE(2);
  const queue = Array.from({ length: 3 }, () => connect(port, LOOPBACK).on("error", () => {}));
  try {
    await Bun.sleep(50);
    const before = openSockets();
    expect(await failure(ask("example.com", port, { timeoutMs: 100 }))).toBe("the nameserver did not answer in time");
    expect(openSockets()).toBe(before);
  } finally {
    for (const socket of queue) socket.destroy();
    libc.symbols.close(listener);
    libc.close();
  }
});

test("the next nameserver is asked when one refuses, hangs up, stays silent or cannot be reached", async () => {
  for (const failing of ["hang up", "silence", "refuse"] as const) {
    let calls = 0;
    const reply: Reply = (query) => (failing === "refuse" ? { answer: answer(query, [], 5) } : failing);
    // Over both transports, except that a refusal needs no second opinion.
    const failures = failing === "refuse" ? 1 : 2;
    const both: Reply = (query) => {
      if (typeOf(query) === "AAAA") return { answer: answer(query, []) };
      return calls++ < failures ? reply(query) : { answer: answer(query, [A(192, 0, 2, 2)]) };
    };
    const { port, asked } = await nameserver({ udp: both, tcp: both });
    expect(await ask("example.com", port, { servers: [LOOPBACK, LOOPBACK], timeoutMs: 200 })).toEqual(["192.0.2.2"]);
    expect(asked.filter((query) => query.endsWith(" A"))).toHaveLength(failures + 1);
  }
  // Nothing listens on ::1 at that port.
  const only = await nameserver({ udp: by({ A: [A(192, 0, 2, 3)] }) });
  expect(await ask("example.com", only.port, { servers: ["::1", LOOPBACK] })).toEqual(["192.0.2.3"]);
});

test("a lookup fails after every try when no nameserver answers", async () => {
  const { port, asked } = await nameserver({ udp: () => "silence", tcp: () => "silence" });
  const started = performance.now();
  expect(await failure(ask("example.com", port, { timeoutMs: 100, tries: 2 }))).toBe("the nameserver did not answer in time");
  expect(performance.now() - started).toBeWithin(380, 2_000);
  expect(asked).toHaveLength(8);
  const closed = await nameserver({ udp: () => "silence" });
  for (const server of running.splice(0)) "stop" in server ? server.stop(true) : server.close();
  expect(await failure(ask("example.com", closed.port))).not.toContain("resolved to");
});

test("an answer to another query is waited past on UDP and refused on TCP", async () => {
  const forged = (query: Buffer) => answer(query, [A(6, 6, 6, 6)]);
  const wrong: Record<string, (query: Buffer) => Buffer> = {
    id: (query) => { const reply = forged(query); reply[0]! ^= 1; return reply; },
    "a query, not an answer": (query) => { const reply = forged(query); reply[2]! &= 0x7f; return reply; },
    name: (query) => { const reply = forged(query); reply[13]! = 0x7a; return reply; },
    type: (query) => { const reply = forged(query); reply[query.length - 3]! = 15; return reply; },
    "two questions": (query) => { const reply = forged(query); reply[5]! = 2; return reply; },
  };
  for (const [what, reply] of Object.entries(wrong)) {
    const { port } = await nameserver({ tcp: (query) => ({ answer: reply(query) }) });
    expect({ what, outcome: await failure(ask("example.com", port)) }).toEqual({ what, outcome: "not the answer to this query" });
  }
  // The kernel refuses what it sends: the socket that asked is connected to the nameserver.
  let refused = 0;
  const stranger = await Bun.udpSocket({ hostname: LOOPBACK, socket: { error() { refused++; } } });
  const honest = by({ A: [A(192, 0, 2, 8)] });
  const nosy = await Bun.udpSocket({
    hostname: LOOPBACK,
    socket: {
      async data(socket, query, port, address) {
        try { stranger.send(forged(query), port, address); } catch { refused++; }
        for (const reply of Object.values(wrong)) socket.send(reply(query), port, address);
        await Bun.sleep(20);
        const response = honest(query);
        if (typeof response === "object") socket.send(response.answer, port, address);
      },
    },
  });
  running.push(stranger, nosy);
  expect(await ask("example.com", nosy.port)).toEqual(["192.0.2.8"]);
  expect(refused).toBeGreaterThan(0);
  // Nameservers may answer in another case.
  const { port } = await nameserver({
    udp: (query) => {
      const reply = answer(query, typeOf(query) === "A" ? [A(192, 0, 2, 4)] : []);
      reply.write("EXAMPLE", 13, "latin1");
      return { answer: reply };
    },
  });
  expect(await ask("example.com", port)).toEqual(["192.0.2.4"]);
});

const QUERY = Buffer.concat([Buffer.from("123401000001000000000000", "hex"), Buffer.from("\x07example\x03com\x00\x00\x01\x00\x01", "latin1")]);

test("a malformed answer throws instead of being half read", () => {
  const whole = answer(QUERY, [A(192, 0, 2, 1), A(192, 0, 2, 2)]);
  expect(decodeAnswer(QUERY, whole, 1)).toEqual(["192.0.2.1", "192.0.2.2"]);
  for (let length = 0; length < whole.length; length++) expect(() => decodeAnswer(QUERY, whole.subarray(0, length), 1)).toThrow();
  expect(() => decodeAnswer(QUERY, answer(QUERY, [record(1, Buffer.from([1, 2, 3]))]), 1)).toThrow("malformed address");
  expect(() => decodeAnswer(QUERY, answer(QUERY, [record(1, Buffer.alloc(4), Buffer.from([0x80, 0]))]), 1)).toThrow("malformed name");
});

test("a name is absent only by a whole answer to the question that was asked", () => {
  const absent = answer(QUERY, [], 3);
  expect(decodeAnswer(QUERY, absent, 1)).toEqual([]);
  // Four bytes are enough to hold the id, the answer flag and the code.
  for (const length of [0, 4, 11, 12, absent.length - 1]) {
    expect(() => decodeAnswer(QUERY, absent.subarray(0, length), 1)).toThrow("not the answer to this query");
  }
  const other = Buffer.from(absent);
  other.write("another", 13, "latin1");
  expect(() => decodeAnswer(QUERY, other, 1)).toThrow("not the answer to this query");
  const none = Buffer.from(absent);
  none.writeUInt16BE(0, 4);
  expect(() => decodeAnswer(QUERY, none, 1)).toThrow("not the answer to this query");
  for (const code of [1, 2, 4, 5, 9, 15]) expect(() => decodeAnswer(QUERY, answer(QUERY, [], code), 1)).toThrow(`error ${code}`);
});

test("a truncated answer is not taken for the whole of it", async () => {
  for (const [records, code] of [[[], 0], [[A(104, 16, 0, 1)], 0], [[], 3]] as const) {
    const cut = answer(QUERY, [...records], code);
    cut[2]! |= 0x02;
    expect(() => decodeAnswer(QUERY, cut, 1)).toThrow("truncated");
  }
  const { port } = await nameserver({ udp: truncated, tcp: truncated });
  expect(await failure(ask("example.com", port))).toBe("the answer is truncated");
});

test("only a name DNS can carry is asked for", async () => {
  const { port, asked } = await nameserver({ udp: by({ A: [A(192, 0, 2, 5)] }) });
  for (const host of ["", ".", "a..b", ".example.com", `${"a".repeat(64)}.com`, `${"abcdefg.".repeat(32)}com`, "bücher.example", "a b.com", "a\0.com"]) {
    expect({ host, addresses: await ask(host, port) }).toEqual({ host, addresses: [] });
  }
  expect(asked).toEqual([]);
  expect(await ask("example.com.", port)).toEqual(["192.0.2.5"]);
  expect(await ask(`${"a".repeat(63)}._x-1.com`, port)).toEqual(["192.0.2.5"]);
});

test("resolv.conf names the nameservers", () => {
  expect(nameservers("# made by hand\nnameserver 192.0.2.53\n  nameserver 9.9.9.9\nnameserver\t2001:db8::53 # second\nsearch example.com\noptions timeout:1\n")).toEqual(["192.0.2.53", "2001:db8::53"]);
  expect(nameservers("nameserver fe80::1%eth0\r\nnameserver not-an-address\n;nameserver 9.9.9.9\n")).toEqual(["fe80::1%eth0"]);
  expect(nameservers("nameserver 192.0.2.1\nnameserver 192.0.2.2\nnameserver 192.0.2.3\nnameserver 192.0.2.4\n")).toHaveLength(3);
  expect(nameservers("")).toEqual(["127.0.0.1"]);
});
