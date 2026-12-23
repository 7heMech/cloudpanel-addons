// The DNS lookups behind the provider firewalls' review, against nameservers
// this file runs.
import { afterEach, expect, test } from "bun:test";
import { decodeAnswer, nameservers, resolveAddresses } from "../addons/firewall/resolve";

type Reply = (query: Buffer) => { answer: Buffer; pieces?: number } | "silence" | "hang up";
const running: { stop(force?: boolean): void }[] = [];
afterEach(() => { for (const server of running.splice(0)) server.stop(true); });

const LOOPBACK = "127.0.0.1";

/** A nameserver over TCP; its queries, as `name type`, are listed in the order they came. */
function nameserver(reply: Reply): { port: number; asked: string[] } {
  const asked: string[] = [];
  const server = Bun.listen<{ received: Buffer }>({
    hostname: LOOPBACK,
    port: 0,
    socket: {
      open(socket) { socket.data = { received: Buffer.alloc(0) }; },
      async data(socket, chunk) {
        socket.data.received = Buffer.concat([socket.data.received, chunk]);
        const { received } = socket.data;
        if (received.length < 2 || received.length < received.readUInt16BE(0) + 2) return;
        const query = received.subarray(2);
        asked.push(`${nameOf(query)} ${typeOf(query)}`);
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
  running.push(server);
  return { port: server.port, asked };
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
const ask = (host: string, port: number, more: Parameters<typeof resolveAddresses>[1] = {}) =>
  resolveAddresses(host, { servers: [LOOPBACK], port, timeoutMs: 1_000, tries: 1, ...more });

test("A and AAAA are asked for, and every address comes back, IPv4 first", async () => {
  const { port, asked } = nameserver(by({
    A: [A(104, 16, 0, 1), A(203, 0, 113, 9)],
    AAAA: [AAAA("26064700000000000000000000000001"), AAAA("20010db8")],
  }));
  expect(await ask("www.example.com", port)).toEqual(["104.16.0.1", "203.0.113.9", "2606:4700::1", "2001:db8::"]);
  expect(asked.sort()).toEqual(["www.example.com A", "www.example.com AAAA"]);
});

test("the CNAMEs an address stands behind are passed over", async () => {
  const cname = record(5, Buffer.concat([Buffer.from("\x03cdn"), POINTER]));
  const behind = record(1, Buffer.from([198, 51, 100, 7]), Buffer.concat([Buffer.from("\x03cdn"), POINTER]));
  const { port } = nameserver(by({ A: [cname, record(1, Buffer.from([9, 9, 9, 9]), POINTER, 3), behind], AAAA: [cname] }));
  expect(await ask("shop.example.com", port)).toEqual(["198.51.100.7"]);
});

test("an answer that comes in pieces is put together", async () => {
  const many = Array.from({ length: 60 }, (_, index) => A(10, 0, 0, index));
  const { port } = nameserver((query) => ({ answer: answer(query, typeOf(query) === "A" ? many : []), pieces: 9 }));
  expect(await ask("many.example.com", port)).toHaveLength(60);
});

test("a name that does not exist, or has no addresses, resolves to nothing at the first answer", async () => {
  const absent = nameserver((query) => ({ answer: answer(query, [], 3) }));
  expect(await ask("absent.example.com", absent.port, { tries: 3 })).toEqual([]);
  expect(absent.asked).toHaveLength(2);
  const empty = nameserver(by({}));
  expect(await ask("empty.example.com", empty.port, { tries: 3 })).toEqual([]);
  expect(empty.asked).toHaveLength(2);
});

test("one type failing leaves the other's addresses", async () => {
  const { port } = nameserver((query) => (typeOf(query) === "A" ? { answer: answer(query, [A(192, 0, 2, 1)]) } : { answer: answer(query, [], 2) }));
  expect(await ask("example.com", port)).toEqual(["192.0.2.1"]);
});

test("the next nameserver is asked when one refuses, hangs up, stays silent or cannot be reached", async () => {
  for (const failing of ["hang up", "silence", "refuse"] as const) {
    let calls = 0;
    const { port, asked } = nameserver((query) => {
      if (typeOf(query) === "AAAA") return { answer: answer(query, []) };
      if (calls++ === 0) return failing === "refuse" ? { answer: answer(query, [], 5) } : failing;
      return { answer: answer(query, [A(192, 0, 2, 2)]) };
    });
    expect(await ask("example.com", port, { servers: [LOOPBACK, LOOPBACK], timeoutMs: 200 })).toEqual(["192.0.2.2"]);
    expect(asked.filter((name) => name.endsWith(" A"))).toHaveLength(2);
  }
  // Nothing listens on ::1 at that port.
  const only = nameserver(by({ A: [A(192, 0, 2, 3)] }));
  expect(await ask("example.com", only.port, { servers: ["::1", LOOPBACK] })).toEqual(["192.0.2.3"]);
});

test("silence is given up on after every try, and no answer is no address", async () => {
  const { port, asked } = nameserver(() => "silence");
  const started = performance.now();
  expect(await ask("example.com", port, { timeoutMs: 100, tries: 2 })).toEqual([]);
  expect(performance.now() - started).toBeWithin(190, 1_500);
  expect(asked).toHaveLength(4);
});

test("an answer to another query is not believed", async () => {
  const wrong: Record<string, (query: Buffer) => Buffer> = {
    id: (query) => { const reply = answer(query, [A(6, 6, 6, 6)]); reply[0]! ^= 1; return reply; },
    "a query, not an answer": (query) => { const reply = answer(query, [A(6, 6, 6, 6)]); reply[2]! &= 0x7f; return reply; },
    name: (query) => { const reply = answer(query, [A(6, 6, 6, 6)]); reply[13]! = 0x7a; return reply; },
    type: (query) => { const reply = answer(query, [A(6, 6, 6, 6)]); reply[query.length - 3]! = 15; return reply; },
  };
  for (const [what, reply] of Object.entries(wrong)) {
    const { port } = nameserver((query) => ({ answer: reply(query) }));
    expect({ what, addresses: await ask("example.com", port) }).toEqual({ what, addresses: [] });
  }
  // Nameservers may answer in another case.
  const { port } = nameserver((query) => {
    const reply = answer(query, typeOf(query) === "A" ? [A(192, 0, 2, 4)] : []);
    reply.write("EXAMPLE", 13, "latin1");
    return { answer: reply };
  });
  expect(await ask("example.com", port)).toEqual(["192.0.2.4"]);
});

test("a malformed answer throws instead of being half read", () => {
  const query = Buffer.concat([Buffer.from("123401000001000000000000", "hex"), Buffer.from("\x07example\x03com\x00\x00\x01\x00\x01", "latin1")]);
  const whole = answer(query, [A(192, 0, 2, 1), A(192, 0, 2, 2)]);
  expect(decodeAnswer(query, whole, 1)).toEqual(["192.0.2.1", "192.0.2.2"]);
  for (let length = 0; length < whole.length; length++) expect(() => decodeAnswer(query, whole.subarray(0, length), 1)).toThrow();
  expect(() => decodeAnswer(query, answer(query, [record(1, Buffer.from([1, 2, 3]))]), 1)).toThrow("malformed address");
  expect(() => decodeAnswer(query, answer(query, [record(1, Buffer.alloc(4), Buffer.from([0x80, 0]))]), 1)).toThrow("malformed name");
});

test("only a name DNS can carry is asked for", async () => {
  const { port, asked } = nameserver(by({ A: [A(192, 0, 2, 5)] }));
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
