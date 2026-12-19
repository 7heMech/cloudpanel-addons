import { describe, test, expect, spyOn } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_GATEWAY_TIMEOUT_MS, MIN_GATEWAY_TIMEOUT_MS, parseGatewayRequest, webVerb } from "../lib/gateway-protocol";
import { callGatewayAuth, callGatewayPanelInfo } from "../lib/gateway-client";
import { createAuthActionServer } from "../cli/auth-action";
import { panelSessionLifetime, parseAuthHelperReply } from "../lib/sso-auth";
import { handle as stagerHandle } from "../addons/stager/app/index";
import { stagerService } from "../addons/stager/app/service";
import { appRequest } from "./app-request";

describe("Gateway Protocol & Server", () => {
  test("parseGatewayRequest parses structured JSON requests", () => {
    const authReq = parseGatewayRequest('{"kind":"auth","sessionId":"abc123"}\n');
    expect(authReq).toEqual({ kind: "auth", sessionId: "abc123" });

    const panelReq = parseGatewayRequest('{"kind":"panel-info"}\n');
    expect(panelReq).toEqual({ kind: "panel-info" });

    const actionReq = parseGatewayRequest(
      '{"kind":"action","addon":"stager","verb":"sites","args":["--domain","foo.com"]}\n'
    );
    expect(actionReq).toEqual({
      kind: "action",
      addon: "stager",
      verb: "sites",
      args: ["--domain", "foo.com"],
      input: undefined,
      timeoutMs: undefined,
    });

    expect(parseGatewayRequest(
      '{"kind":"stream-action","addon":"manager","verb":"watch-job","args":["--id=x",3]}'
    )).toEqual({
      kind: "stream-action",
      addon: "manager",
      verb: "watch-job",
      args: ["--id=x"],
    });
  });

  test("parseGatewayRequest clamps action timeoutMs to safe bounds", () => {
    expect(parseGatewayRequest('{"kind":"action","addon":"stager","verb":"sites","timeoutMs":50}')).toMatchObject({
      timeoutMs: MIN_GATEWAY_TIMEOUT_MS,
    });
    expect(parseGatewayRequest('{"kind":"action","addon":"stager","verb":"sites","timeoutMs":-100}')).toMatchObject({
      timeoutMs: MIN_GATEWAY_TIMEOUT_MS,
    });
    expect(parseGatewayRequest('{"kind":"action","addon":"stager","verb":"sites","timeoutMs":999999999}')).toMatchObject({
      timeoutMs: MAX_GATEWAY_TIMEOUT_MS,
    });
    expect(parseGatewayRequest('{"kind":"action","addon":"stager","verb":"sites","timeoutMs":15000.9}')).toMatchObject({
      timeoutMs: 15_000,
    });
  });

  test("parseGatewayRequest refuses a bare session ID line", () => {
    expect(parseGatewayRequest("6utuq9lrth7e3q1e7bftvr07kc\n")).toBeNull();
  });

  test("parseGatewayRequest rejects malformed input", () => {
    expect(parseGatewayRequest("")).toBeNull();
    expect(parseGatewayRequest("   \n")).toBeNull();
    expect(parseGatewayRequest('{"kind":"action","addon":"evil"}\n')).toBeNull();
    expect(parseGatewayRequest("!@#$%^&*()\n")).toBeNull();
  });

  test("stream-action rejects a verb outside the streaming allowlist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-stream-deny-"));
    const sockPath = join(dir, "gateway.sock");
    try {
      const server = createAuthActionServer({ enforcePeer: false });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      let reply = "";
      await new Promise<void>((resolve) => {
        Bun.connect({
          unix: sockPath,
          socket: {
            open(conn) {
              conn.write(JSON.stringify({ kind: "stream-action", addon: "stager", verb: "describe" }) + "\n");
            },
            data(_conn, chunk) { reply += Buffer.from(chunk).toString("utf8"); },
            close() { resolve(); },
          },
        });
      });
      expect(JSON.parse(reply.trim())).toEqual({ ok: false, error: "invalid verb" });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stream-action forwards worker NDJSON in order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-stream-lines-"));
    const sockPath = join(dir, "gateway.sock");
    const script = [1, 2, 3].map((n) => `process.stdout.write(JSON.stringify({ok:true,data:{line:${n}}})+"\\n")`).join(";");
    const spawn = (() => Bun.spawn([process.execPath, "-e", script], {
      stdin: "ignore", stdout: "pipe", stderr: "inherit",
    })) as unknown as typeof Bun.spawn;
    try {
      const server = createAuthActionServer({ enforcePeer: false, spawn });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      let reply = "";
      await new Promise<void>((resolve) => {
        Bun.connect({
          unix: sockPath,
          socket: {
            open(conn) {
              conn.write(JSON.stringify({ kind: "stream-action", addon: "wp-tools", verb: "watch-job" }) + "\n");
            },
            data(_conn, chunk) { reply += Buffer.from(chunk).toString("utf8"); },
            close() { resolve(); },
          },
        });
      });
      expect(reply.trim().split("\n").map((line) => JSON.parse(line).data.line)).toEqual([1, 2, 3]);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stream-action kills the worker when the client closes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-stream-close-"));
    const sockPath = join(dir, "gateway.sock");
    const childRef: { current: { killed: boolean; kill(): void } | null } = { current: null };
    const script = "process.stdout.write(JSON.stringify({ok:true,data:{state:'running'}})+'\\n'); setInterval(()=>{},1000)";
    const spawn = (() => {
      childRef.current = Bun.spawn([process.execPath, "-e", script], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      return childRef.current;
    }) as unknown as typeof Bun.spawn;
    try {
      const server = createAuthActionServer({ enforcePeer: false, spawn });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      await new Promise<void>((resolve) => {
        Bun.connect({
          unix: sockPath,
          socket: {
            open(conn) {
              conn.write(JSON.stringify({ kind: "stream-action", addon: "wp-tools", verb: "watch-job" }) + "\n");
            },
            data(conn) { conn.end(); },
            close() { resolve(); },
          },
        });
      });
      for (const deadline = Date.now() + 2_000; !childRef.current?.killed && Date.now() < deadline;) await Bun.sleep(10);
      expect(childRef.current?.killed).toBe(true);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      childRef.current?.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createAuthActionServer handles invalid requests safely over unix socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-test-"));
    const sockPath = join(dir, "gateway.sock");

    try {
      const server = createAuthActionServer();
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));

      // 1. Send invalid action request
      let reply = "";
      await new Promise<void>((resolve) => {
        Bun.connect({
          unix: sockPath,
          socket: {
            open(conn) {
              conn.write('{"kind":"action","addon":"unknown","verb":"test"}\n');
            },
            data(_conn, chunk) {
              reply += Buffer.from(chunk).toString("utf8");
            },
            close() {
              resolve();
            },
          },
        });
      });

      const parsed = JSON.parse(reply.trim());
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain("unknown addon");

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createAuthActionServer rejects unwhitelisted verbs at the gateway perimeter", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-whitelist-"));
    const sockPath = join(dir, "gateway.sock");

    try {
      const server = createAuthActionServer();
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));

      let reply = "";
      await new Promise<void>((resolve) => {
        Bun.connect({
          unix: sockPath,
          socket: {
            open(conn) {
              conn.write('{"kind":"action","addon":"stager","verb":"evil_verb"}\n');
            },
            data(_conn, chunk) {
              reply += Buffer.from(chunk).toString("utf8");
            },
            close() {
              resolve();
            },
          },
        });
      });

      const parsed = JSON.parse(reply.trim());
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toBe("invalid verb");

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("production gateway mode rejects a peer that is not the installed manager binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-peer-"));
    const sockPath = join(dir, "gateway.sock");

    try {
      // The test runner is Bun, not /usr/local/bin/clp-addons. Enforcing the
      // production policy must therefore fail closed even though this process
      // can create and connect to the test socket.
      const server = createAuthActionServer({ enforcePeer: true });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));

      const result = await callGatewayPanelInfo({ socketPath: sockPath, timeout: 1000 });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("untrusted peer");
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("gateway peer check rejection returns untrusted peer error and auth helper treats as unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-peer-untrusted-"));
    const sockPath = join(dir, "gateway.sock");

    try {
      const server = createAuthActionServer({ enforcePeer: true });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));

      const raw = await callGatewayAuth("somesessionid", sockPath, 1000);
      const parsed = JSON.parse(raw.trim());
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toBe("untrusted peer");

      const reply = parseAuthHelperReply(raw);
      expect(reply.kind).toBe("unavailable");

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("callGatewayAuth dispatches structured auth requests over socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-auth-"));
    const sockPath = join(dir, "gateway.sock");

    try {
      const server = createAuthActionServer();
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));

      // Non-existent session returns invalid
      const raw = await callGatewayAuth("nonexistentsession", sockPath, 2000);
      expect(raw.trim()).toBe('{"valid":false}');

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("callGatewayPanelInfo returns real-time panel info over socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-panel-info-"));
    const sockPath = join(dir, "gateway.sock");
    const fakeDb = join(dir, "panel.sqlite");

    try {
      const server = createAuthActionServer({ panelDb: fakeDb });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));

      const res = await callGatewayPanelInfo({ socketPath: sockPath, timeout: 2000 });
      expect(res.ok).toBe(true);
      expect(res.data).toBeDefined();
      expect(Array.isArray(res.data?.sites)).toBe(true);
      expect(Array.isArray(res.data?.allocatedPorts)).toBe(true);
      expect(res.data?.portRange).toEqual({ min: 39000, max: 39999 });

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("callGatewayPanelInfo masks internal sqlite or path errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-panel-err-"));
    const sockPath = join(dir, "gateway.sock");

    try {
      const server = createAuthActionServer({
        getPanelInfo: () => {
          throw new Error("unable to create panel database snapshot /home/clp/data/db.sq3: disk I/O error");
        },
      });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));

      const res = await callGatewayPanelInfo({ socketPath: sockPath, timeout: 2000 });
      expect(res.ok).toBe(false);
      expect(res.error).toBe("failed to retrieve panel information");

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("instatic run is root-only and gateway rejects instatic run", async () => {
    expect(webVerb("instatic", "run")).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), "clp-gateway-instatic-run-"));
    const sockPath = join(dir, "gateway.sock");

    try {
      const server = createAuthActionServer();
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));

      let reply = "";
      await new Promise<void>((resolve) => {
        Bun.connect({
          unix: sockPath,
          socket: {
            open(conn) {
              conn.write('{"kind":"action","addon":"instatic","verb":"run"}\n');
            },
            data(_conn, chunk) {
              reply += Buffer.from(chunk).toString("utf8");
            },
            close() {
              resolve();
            },
          },
        });
      });

      const parsed = JSON.parse(reply.trim());
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toBe("invalid verb");

      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the Firewall page cannot invoke the timer-only reconcile verb", () => {
    expect(webVerb("firewall", "reconcile")).toBeNull();
  });
});

describe("Panel session lifetime", () => {
  test("a session with no cookie lifetime lasts as long as PHP keeps the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "clp-ini-"));
    try {
      const ini = join(dir, "php.ini");
      writeFileSync(ini, "session.cookie_lifetime = 0\nsession.gc_maxlifetime = 86400\n");
      expect(panelSessionLifetime(ini)).toBe(86400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unreadable php.ini falls back to PHP's own default", () => {
    expect(panelSessionLifetime(join(tmpdir(), "clp-no-such-php.ini"))).toBe(1440);
  });
});

// Every verb of the action binary validates its arguments before it reads
// stdin, so an oversized credential is refused with the pipe unread. The write
// then fails with EPIPE on a stream tick outside the request promise, where
// Bun.serve cannot turn it into a 500 -- and Node's default for an unhandled
// 'error' event is to throw. Since v0.7.0 one process serves every addon, so a
// 1 MiB password field took all of them down, 20 times out of 20.
describe("one request may not kill the manager", () => {
  const repo = join(import.meta.dir, "..");

  // Driven for real: a child that exits before reading, a megabyte written to
  // it, and the question is whether the process is still there afterwards.
  test("a megabyte on a pipe nothing reads does not kill the process", () => {
    const driver = `
      import { stagerService } from "${repo}/addons/stager/app/service";
      const res = await stagerService.startClone("a.example.com", "stg.a.example.com", false,
        { port: 39000, email: "a@example.com", password: "x".repeat(1024 * 1024) });
      console.log("SURVIVED", res.ok);
    `;
    let out = "";
    try {
      out = execFileSync(process.execPath, ["-e", driver], {
        encoding: "utf-8",
        env: { ...process.env, CLP_ADDONS_ACTION_TEST_BIN: "/bin/true" },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      out = String((err as { stderr?: string }).stderr ?? err);
    }
    expect(out, out.slice(-400)).toInclude("SURVIVED");
  });

  test("the field is bounded before the write is even attempted", async () => {
    const spies = [
      spyOn(stagerService, "listSites").mockResolvedValue([{ domain: "a.example.com", siteType: "reverse-proxy" }] as never),
    ];
    const start = spyOn(stagerService, "startClone").mockResolvedValue({ ok: true, data: { id: "x" } } as never);
    try {
      for (const password of ["x".repeat(257), "pass\nword", "pass\u0000word"]) {
        const res = await stagerHandle(appRequest("/api/clones", "POST", {
          source: "a.example.com", target: "stg.a.example.com", instaticEmail: "a@example.com", instaticPassword: password,
        }), "/api/clones", undefined, undefined, { user: "admin", roles: ["ROLE_ADMIN"] });
        expect(res.status, JSON.stringify(password)).toBe(400);
      }
      expect(start).not.toHaveBeenCalled();
    } finally {
      for (const spy of [...spies, start]) spy.mockRestore();
    }
  });

  // The long-lived process is the one place an unexpected throw should not be
  // fatal: it is the only process, and Restart=always turns a request that can
  // kill it into a request that can hold both addons in a crash loop.
  test("the manager survives an out-of-band throw, and only serving installs the handler", () => {
    // One handler, and only the serving process installs it: one in the CLI
    // would swallow a fault in a command that should exit nonzero.
    const driver = `
      const { installCrashGuards } = await import("${repo}/manager/server.ts");
      await import("${repo}/cli/index.ts").catch(() => {});
      const before = process.listenerCount("uncaughtException") + process.listenerCount("unhandledRejection");
      installCrashGuards();
      console.error = () => {};
      setTimeout(() => { throw new Error("out of band"); }, 0);
      Promise.reject(new Error("unawaited"));
      setTimeout(() => console.log(\`SURVIVED \${before}\`), 50);
    `;
    const run = spawnSync(process.execPath, ["-e", driver], { encoding: "utf-8", env: { ...process.env, CLP_ADDONS_ACTION_TEST_BIN: "/bin/true" } });
    expect(run.stdout.trim(), run.stderr.slice(-400)).toBe("SURVIVED 0");
    expect(run.status).toBe(0);
  });
});
