// The CLI's small helpers built on Bun's built-ins: command lookup and
// capture, checksums, version tags and the Nginx check's error output.
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { loadLocal } from "../cli/release";
import { reconcile, reconcileNginxProxy, type Injection } from "../cli/inject";
import { have, tryRun } from "../lib/command";
import { paint } from "../lib/log";
import { isNewerThan, listAvailableTags, resetTagCache, tagArchRefusal } from "../addons/instatic/app/tags";

test("have finds and rejects commands", () => {
  expect(have("sh")).toBe(true);
  expect(have("clp-addons-command-that-does-not-exist")).toBe(false);
});

test("paint colors only a terminal stream that wants color", () => {
  const stream = (isTTY: boolean, colors: boolean) => ({ isTTY, hasColors: () => colors }) as unknown as NodeJS.WriteStream;
  expect(paint("31", "x", stream(true, true))).toBe("\x1b[31mx\x1b[0m");
  expect(paint("31", "x", stream(true, false))).toBe("x");
  expect(paint("31", "x", stream(false, true))).toBe("x");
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

