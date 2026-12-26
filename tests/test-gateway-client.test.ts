import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthActionServer } from "../cli/auth-action";
import { callGatewayAction, callGatewayAuth, callGatewayPanelInfo, streamGatewayAction } from "../lib/gateway-client";

/** A connection that opens only when the test says, however long the caller waited. */
function lateConnection() {
  const written: string[] = [];
  let ended = 0;
  let handlers: any;
  const connection = { write: (data: string) => written.push(data), end: () => { ended += 1; } };
  const connect = spyOn(Bun, "connect").mockImplementation(((options: any) => {
    handlers = options.socket;
    return Promise.resolve(connection);
  }) as never);
  return { written, ended: () => ended, open: () => handlers.open(connection), restore: () => connect.mockRestore() };
}

let late: ReturnType<typeof lateConnection> | null = null;
afterEach(() => { late?.restore(); late = null; });

describe("a gateway connection that opens after its request timed out", () => {
  test("sends no action", async () => {
    late = lateConnection();
    const reply = await callGatewayPanelInfo({ socketPath: "/run/none.sock", timeout: 5 });
    expect(reply).toEqual({ ok: false, error: "gateway socket request timed out" });
    late.open();
    expect(late.written).toEqual([]);
    expect(late.ended()).toBe(1);
  });

  test("sends no session to check", async () => {
    late = lateConnection();
    expect(await callGatewayAuth("live", "/run/none.sock", 5)).toBe("");
    late.open();
    expect(late.written).toEqual([]);
    expect(late.ended()).toBe(1);
  });
});

/** A connection that takes a few bytes at a time, then has to be drained, as a full socket does. */
function smallConnection(room: number) {
  const received: number[] = [];
  let handlers: any;
  const connection = {
    write(data: string | Uint8Array) {
      const taken = Buffer.from(data as string).subarray(0, room);
      received.push(...taken);
      return taken.byteLength;
    },
    end() { handlers.close(connection); },
  };
  const connect = spyOn(Bun, "connect").mockImplementation(((options: any) => {
    handlers = options.socket;
    return Promise.resolve(connection);
  }) as never);
  return {
    text: () => Buffer.from(received).toString("utf8"),
    open: () => handlers.open(connection),
    drain: () => handlers.drain?.(connection),
    reply: (text: string) => { handlers.data(connection, Buffer.from(text)); handlers.close(connection); },
    restore: () => connect.mockRestore(),
  };
}

describe("a gateway request that does not fit in one write", () => {
  test("arrives whole at the gateway, multibyte text included", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-large-"));
    const socketPath = join(dir, "gateway.sock");
    const spawn = ((_command: string[], options: any) => Bun.spawn([
      process.execPath, "-e",
      "const b=await Bun.stdin.bytes();console.log(JSON.stringify({ok:true,data:{sha:new Bun.CryptoHasher('sha256').update(b).digest('hex')}}))",
    ], { stdin: options.stdin, stdout: "pipe", stderr: "pipe" })) as unknown as typeof Bun.spawn;
    const server = createAuthActionServer({ enforcePeer: false, spawn });
    try {
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      const input = "€ü".repeat(190_000);
      const reply = await callGatewayAction("wp-tools", "plugin-upload", [], input, { socketPath, timeout: 5_000 });
      expect(reply as unknown).toEqual({ ok: true, data: { sha: new Bun.CryptoHasher("sha256").update(input).digest("hex") } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is refused at once when it is over the gateway's limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-over-"));
    const socketPath = join(dir, "gateway.sock");
    const server = createAuthActionServer({ enforcePeer: false });
    try {
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      const reply = await callGatewayAction("wp-tools", "plugin-upload", [], "x".repeat(2 * 1024 * 1024), { socketPath, timeout: 5_000 });
      expect(reply.ok).toBe(false);
      expect(reply.error).not.toBe("gateway socket request timed out");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sends the rest of a session check", async () => {
    const small = smallConnection(10);
    try {
      const checked = callGatewayAuth("a-session", "/run/none.sock", 1_000);
      small.open();
      for (let i = 0; i < 10; i++) small.drain();
      expect(small.text()).toBe('{"kind":"auth","sessionId":"a-session"}\n');
      small.reply("admin");
      expect(await checked).toBe("admin");
    } finally {
      small.restore();
    }
  });

  test("sends a stream's request whole, and before anything typed into it", () => {
    const small = smallConnection(10);
    try {
      const stream = streamGatewayAction({
        addon: "terminal", verb: "session", sessionId: "a-session", socketPath: "/run/none.sock", onClose: () => {},
      });
      stream.write("typed early");
      small.open();
      stream.write("typed late");
      for (let i = 0; i < 20; i++) small.drain();
      const lines = small.text().split("\n");
      expect(JSON.parse(lines[0]!)).toMatchObject({ kind: "stream-action", addon: "terminal", sessionId: "a-session" });
      expect(lines.slice(1)).toEqual(["typed early", "typed late", ""]);
      stream.close();
    } finally {
      small.restore();
    }
  });
});
