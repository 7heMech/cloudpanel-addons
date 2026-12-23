import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { callGatewayAuth, callGatewayPanelInfo } from "../lib/gateway-client";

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
