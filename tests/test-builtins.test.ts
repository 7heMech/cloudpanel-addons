// The CLI's small helpers built on Bun's built-ins: command lookup and
// capture, checksums, version tags and the Nginx check's error output.
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { loadLocal } from "../cli/release";
import { reconcile, reconcileNginxProxy, type Injection } from "../cli/inject";
import { CommandError, have, run, tryRun } from "../lib/command";
import { clipLine, paint } from "../lib/log";
import { stdio } from "../lib/stdio";
import { isNewerThan, listAvailableTags, resetTagCache, tagArchRefusal } from "../addons/instatic/app/tags";

test("have finds and rejects commands", () => {
  expect(have("sh")).toBe(true);
  expect(have("clp-addons-command-that-does-not-exist")).toBe(false);
});

test("paint colors only a terminal stream that wants color", () => {
  const { NO_COLOR, TERM } = process.env;
  const terminals = spyOn(stdio, "isTerminal").mockImplementation((fd) => fd === 1);
  const painted = (fd: 1 | 2, env: { NO_COLOR?: string; TERM?: string }) => {
    delete process.env.NO_COLOR;
    delete process.env.TERM;
    Object.assign(process.env, env);
    return paint("31", "x", fd);
  };
  try {
    expect(painted(1, { TERM: "xterm" })).toBe("\x1b[31mx\x1b[0m");
    expect(painted(1, { TERM: "xterm", NO_COLOR: "" })).toBe("\x1b[31mx\x1b[0m");
    expect(painted(1, { TERM: "xterm", NO_COLOR: "1" })).toBe("x");
    expect(painted(1, { TERM: "dumb" })).toBe("x");
    expect(painted(1, {})).toBe("x");
    expect(painted(2, { TERM: "xterm" })).toBe("x");
  } finally {
    terminals.mockRestore();
    delete process.env.NO_COLOR;
    delete process.env.TERM;
    Object.assign(process.env, NO_COLOR === undefined ? {} : { NO_COLOR }, TERM === undefined ? {} : { TERM });
  }
});

test("a clipped line keeps its colors and ends them, shown as Bun.sliceAnsi would", () => {
  const line = " \x1b[36m›\x1b[0m \x1b[1m[x] dns\x1b[0m  \x1b[2m↑/↓ move · one site's records\x1b[0m\x1b[33m  ·  2 pending\x1b[0m";
  for (let width = 0; width <= Bun.stringWidth(line) + 2; width++) {
    const clipped = clipLine(line, width);
    expect(Bun.stripANSI(clipped)).toBe(Bun.stripANSI(line).slice(0, width));
    // Bun ends bold and colors with their own codes, 22 and 39.
    const sliced = (text: string) => Bun.sliceAnsi(text, 0, width).replace(/\x1b\[(?:22|39)m/g, "\x1b[0m");
    expect(sliced(clipped)).toBe(sliced(line));
    expect(clipped.endsWith("\x1b[0m")).toBe(true);
  }
  expect(clipLine("plain", 80)).toBe("plain");
  expect(clipLine("\u{1f511}ab", 2)).toBe("\u{1f511}a");
});

test("run returns stdout, and throws with the exit status and what the command said", () => {
  expect(run("printf", ["a\\nb"])).toBe("a\nb");
  const failure = (cmd: string, args: string[], timeoutMs?: number): CommandError => {
    try { run(cmd, args, { timeoutMs }); } catch (error) { return error as CommandError; }
    throw new Error("the command succeeded");
  };
  const exited = failure("sh", ["-c", "echo out; echo why >&2; exit 3"]);
  expect(exited).toBeInstanceOf(CommandError);
  expect(exited).toMatchObject({ status: 3, stdout: "out\n", stderr: "why\n", message: "Command failed: sh -c echo out; echo why >&2; exit 3\nwhy\n" });
  expect(failure("sleep", ["5"], 50)).toMatchObject({ status: null, message: "Command failed: sleep 5 (timed out)" });
  expect(failure("sh", ["-c", "kill -9 $$"])).toMatchObject({ status: null });
  const missing = failure("clp-addons-command-that-does-not-exist", []);
  expect((missing as { status?: unknown }).status).toBeUndefined();
  expect(missing.message).toContain("clp-addons-command-that-does-not-exist");
  expect(run("sh", ["-c", "echo $CLP_X"], { env: { ...process.env, CLP_X: "seen" } })).toBe("seen\n");
  expect(run("true", [], { inherit: true })).toBe("");
});

test("tryRun decodes successful stdout", () => {
  const success = tryRun(process.execPath, ["-e", 'process.stdout.write("stdout");']);
  expect(success).toMatchObject({ ok: true, out: "stdout" });
});

test("tryRun prefers stderr for nonzero commands", () => {
  const result = tryRun(process.execPath, [
    "-e",
    'process.stdout.write("stdout"); process.stderr.write("stderr"); process.exit(7);',
  ]);
  expect(result).toMatchObject({ ok: false, out: "stderr" });
});

test("tryRun falls back to stdout", () => {
  const result = tryRun(process.execPath, ["-e", 'process.stdout.write("stdout"); process.exit(7);']);
  expect(result).toMatchObject({ ok: false, out: "stdout" });
});

test("tryRun preserves spawn-failure messages", () => {
  const result = tryRun("/no/such/clp-addons-command", []);
  expect(result.ok).toBe(false);
  expect(result.out).toMatch(/not found|ENOENT/i);
});

test("loadLocal accepts a valid Bun SHA-256 checksum and rejects a mismatch", () => {
  const dir = mkdtempSync(`${tmpdir()}/release-builtins-test-`);
  try {
    const bytes = Buffer.from("checksum fixture\n", "utf-8");
    const expected = Bun.CryptoHasher.hash("sha256", bytes, "hex");
    writeFileSync(`${dir}/artifact`, bytes);
    writeFileSync(`${dir}/SHA256SUMS`, `${expected} *artifact\nnot-a-checksum artifact\n`);
    const loaded = loadLocal(dir, ["artifact"]);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.bytes.equals(bytes)).toBe(true);

    writeFileSync(`${dir}/artifact`, Buffer.from("tampered\n", "utf-8"));
    expect(() => loadLocal(dir, ["artifact"])).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inject records a Bun SHA-256 snapshot hash", () => {
  const dir = mkdtempSync(`${tmpdir()}/inject-builtins-test-`);
  try {
    const template = `${dir}/header.twig`;
    const state = `${dir}/state`;
    const original = "<main>\n</main>\n";
    const target = {
      slug: "builtin-test",
      template: "header.twig",
      anchorAfter: "<main>",
      required: true,
      snippet: (url: string) => `\n<a href="${url}">built-in</a>`,
    };
    writeFileSync(template, original);
    reconcile([{ addon: "test", target, url: "https://example.test/addons" } satisfies Injection], {
      templatesDir: dir,
      stateDir: state,
    });
    const hashFile = readdirSync(state).find((entry) => entry.endsWith(".sha256"));
    expect(hashFile).toBeDefined();
    expect(readFileSync(`${state}/${hashFile}`, "utf-8").trim())
      .toBe(Bun.CryptoHasher.hash("sha256", original, "hex"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tag comparison remains numeric", () => {
  expect(isNewerThan("0.0.18", "0.0.9")).toBe(true);
  expect(isNewerThan("0.0.9", "0.0.18")).toBe(false);
});

test("Instatic tags before 1.0.0 are refused on arm64, which they have no image for", () => {
  expect(tagArchRefusal("0.0.24", "arm64")).toBe("Instatic 0.0.24 has no arm64 image; arm64 servers need 1.0.0 or later");
  expect(tagArchRefusal("1.0.0", "arm64")).toBeNull();
  expect(tagArchRefusal("0.0.24", "x64")).toBeNull();
});

test("registry tags are filtered and sorted descending", async () => {
  const originalFetch = globalThis.fetch;
  resetTagCache();
  try {
    globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
      if (String(input).includes("/token?")) return new Response(JSON.stringify({ token: "test-token" }));
      return new Response(JSON.stringify({ tags: ["1.0.9", "1.0.18", "not-a-version", "1.0.18-rc1", "v1.0.20", "1.0.10"] }));
    }, { preconnect: originalFetch.preconnect }) satisfies typeof fetch;
    const listed = await listAvailableTags();
    expect(listed.tags).toEqual(["1.0.18", "1.0.10", "1.0.9"]);
  } finally {
    globalThis.fetch = originalFetch;
    resetTagCache();
  }
});

test("Nginx status helper preserves stderr precedence", () => {
  const dir = mkdtempSync(`${tmpdir()}/nginx-builtins-test-`);
  const oldPath = process.env.PATH;
  try {
    const vhost = `${dir}/cloudpanel.conf`;
    const bin = `${dir}/bin`;
    mkdirSync(bin);
    writeFileSync(vhost, "server {\n    listen 8443 ssl;\n}\n");
    writeFileSync(`${bin}/nginx`, "#!/bin/sh\nprintf stdout-marker\nprintf stderr-marker >&2\nexit 1\n", { mode: 0o755 });
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    const result = reconcileNginxProxy({ vhostPath: vhost, stateDir: `${dir}/state` });
    expect(result.state).toBe("validation-failed");
    expect(result.detail).toInclude("stderr-marker");
    expect(result.detail).not.toInclude("stdout-marker");
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

