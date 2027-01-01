import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAuthActionDaemon } from "../cli/auth-action";
import { startWatches } from "../cli/gateway-watches";

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

const settled = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const after = async (ms: number) => { jest.advanceTimersByTime(ms); await settled(); };

test("a watch runs at once and every half a minute, also after it failed, until it is stopped", async () => {
  let runs = 0;
  const stop = startWatches([async () => { runs++; throw new Error("no network"); }]);
  expect(runs).toBe(1);
  await settled();
  await after(29_000);
  expect(runs).toBe(1);
  await after(1_000);
  expect(runs).toBe(2);
  stop();
  await after(60_000);
  expect(runs).toBe(2);
});

test("a slow one is never run twice at once, and does not hold up another", async () => {
  let slow = 0;
  let quick = 0;
  let finish = () => {};
  const stop = startWatches([() => { slow++; return new Promise((resolve) => { finish = resolve; }); }, async () => { quick++; }]);
  await settled();
  for (let i = 0; i < 3; i++) await after(30_000);
  expect([slow, quick]).toEqual([1, 4]);
  finish();
  await settled();
  await after(30_000);
  expect(slow).toBe(2);
  stop();
});

test("the gateway answers beside a watch that fails, and stops with one that has not ended", async () => {
  jest.useRealTimers();
  const dir = mkdtempSync(join(tmpdir(), "gateway-watches-"));
  const listenPath = join(dir, "auth.sock");
  let runs = 0;
  try {
    const gateway = runAuthActionDaemon({ listenPath, watches: [async () => { runs++; throw new Error("no network"); }, () => { runs++; return new Promise(() => {}); }] });
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(listenPath);
      socket.on("data", (data) => resolve(String(data)));
      socket.on("error", reject);
    });
    // Nobody but the manager's own process is answered more than this.
    expect(JSON.parse(reply)).toEqual({ ok: false, error: "untrusted peer" });
    expect(runs).toBe(2);
    process.emit("SIGTERM");
    await gateway;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
