import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { fetchVerified, formatBytes, preloadVerification, verifyAttestation } from "../cli/release";
import { Fatal, fatal, log } from "../lib/log";
import { stdio } from "../lib/stdio";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  setSystemTime();
});

const release = {
  tag: "v2.0.0",
  assets: new Map([
    ["SHA256SUMS", "https://example.invalid/SHA256SUMS"],
    ["cloudpanel.json", "https://example.invalid/cloudpanel.json"],
    ["clp-addons-linux-x64", "https://example.invalid/bin"],
  ]),
};

// Four 1 MB chunks, the clock moving `gapsMs[i]` before chunk i.
async function download(gapsMs: number[], sized = true) {
  const bytes = new Uint8Array(4_000_000).fill(7);
  const sum = createHash("sha256").update(bytes).digest("hex");
  let now = Date.parse("2026-01-01T00:00:00Z");
  setSystemTime(now);
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith("SHA256SUMS")) return new Response(`${sum}  clp-addons-linux-x64\n`);
    let index = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (index === gapsMs.length) return controller.close();
        setSystemTime(now += gapsMs[index]!);
        controller.enqueue(bytes.slice(index * 1_000_000, ++index * 1_000_000));
      },
    }, { highWaterMark: 0 });
    return new Response(body, sized ? { headers: { "content-length": String(bytes.length) } } : {});
  }) as unknown as typeof fetch;
  const steps: string[] = [];
  const progress: string[] = [];
  const [artifact] = await fetchVerified(release, ["clp-addons-linux-x64"], (step) => steps.push(step),
    (line, done) => progress.push(`${line}${done ? " (done)" : ""}`));
  expect(artifact!.bytes.equals(Buffer.from(bytes))).toBe(true);
  expect(steps).toEqual([]);
  return progress;
}

test("formatBytes picks B, KB, or MB so tiny files never format as 0.0 MB", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(35)).toBe("35 B");
  expect(formatBytes(999)).toBe("999 B");
  expect(formatBytes(1_000)).toBe("1.0 KB");
  expect(formatBytes(12_345)).toBe("12.3 KB");
  expect(formatBytes(999_900)).toBe("999.9 KB");
  expect(formatBytes(1_000_000)).toBe("1.0 MB");
  expect(formatBytes(59_400_000)).toBe("59.4 MB");
});

test("a download reports its start, progress about once a second, and final size once", async () => {
  expect(await download([0, 1500, 400, 500])).toEqual([
    "Downloading v2.0.0",
    "Downloading v2.0.0 (4.0 MB)",
    "Downloading v2.0.0: 50% (2.0 of 4.0 MB)",
    "Downloaded v2.0.0 (4.0 MB) (done)",
  ]);
});

test("a download of unknown size reports what has arrived", async () => {
  expect(await download([1000, 0, 0, 0], false)).toEqual([
    "Downloading v2.0.0",
    "Downloading v2.0.0: 1.0 MB",
    "Downloaded v2.0.0 (4.0 MB) (done)",
  ]);
});

test("a small download formats progress in B or KB instead of 0.0 of 0.0 MB", async () => {
  for (const [size, sized, expected] of [
    [35, "Downloading v2.0.0 (35 B)", "Downloaded v2.0.0 (35 B) (done)"],
    [1_500, "Downloading v2.0.0 (1.5 KB)", "Downloaded v2.0.0 (1.5 KB) (done)"],
  ] as const) {
    const bytes = new Uint8Array(size).fill(3);
    const sum = createHash("sha256").update(bytes).digest("hex");
    globalThis.fetch = (async (url: string) => {
      if (url.endsWith("SHA256SUMS")) return new Response(`${sum}  clp-addons-linux-x64\n`);
      return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
    }) as unknown as typeof fetch;
    const progress: string[] = [];
    await fetchVerified(release, ["clp-addons-linux-x64"], () => {},
      (line, done) => progress.push(`${line}${done ? " (done)" : ""}`));
    expect(progress).toEqual(["Downloading v2.0.0", sized, expected]);
    expect(progress.some((line) => line.includes("0.0 of 0.0 MB"))).toBe(false);
  }
});

test("sharing a checksum cache fetches SHA256SUMS once and quiet metadata skips download progress", async () => {
  const rangeBytes = Buffer.from('{"min":"2.5.0","max":"2.5.4"}\n');
  const binBytes = Buffer.from("binary-payload");
  const rangeSum = createHash("sha256").update(rangeBytes).digest("hex");
  const binSum = createHash("sha256").update(binBytes).digest("hex");
  const requests: string[] = [];
  globalThis.fetch = (async (url: string) => {
    requests.push(String(url));
    if (String(url).endsWith("SHA256SUMS")) {
      return new Response(`${rangeSum}  cloudpanel.json\n${binSum}  clp-addons-linux-x64\n`);
    }
    if (String(url).endsWith("cloudpanel.json")) {
      return new Response(rangeBytes, { headers: { "content-length": String(rangeBytes.length) } });
    }
    return new Response(binBytes, { headers: { "content-length": String(binBytes.length) } });
  }) as unknown as typeof fetch;

  const steps: string[] = [];
  const progress: string[] = [];
  const sums = new Map<string, string>();
  const [range] = await fetchVerified(
    release, ["cloudpanel.json"], (step) => steps.push(step),
    (line, done) => progress.push(`${line}${done ? " (done)" : ""}`),
    { quiet: true, sums },
  );
  const [binary] = await fetchVerified(
    release, ["clp-addons-linux-x64"], (step) => steps.push(step),
    (line, done) => progress.push(`${line}${done ? " (done)" : ""}`),
    { sums },
  );

  expect(range!.bytes.equals(rangeBytes)).toBe(true);
  expect(binary!.bytes.equals(binBytes)).toBe(true);
  expect(requests).toEqual([
    "https://example.invalid/SHA256SUMS",
    "https://example.invalid/cloudpanel.json",
    "https://example.invalid/bin",
  ]);
  expect(steps).toEqual([]);
  expect(progress).toEqual([
    "Downloading v2.0.0",
    `Downloading v2.0.0 (${binBytes.length} B)`,
    `Downloaded v2.0.0 (${binBytes.length} B) (done)`,
  ]);
});

test("quiet metadata download still rejects a checksum mismatch", async () => {
  globalThis.fetch = (async (url: string) => {
    if (String(url).endsWith("SHA256SUMS")) return new Response(`${"a".repeat(64)}  cloudpanel.json\n`);
    return new Response('{"min":"2.5.0","max":"2.5.4"}');
  }) as unknown as typeof fetch;

  await expect(
    fetchVerified(release, ["cloudpanel.json"], () => {}, () => {}, { quiet: true, sums: new Map() }),
  ).rejects.toThrow("checksum mismatch for cloudpanel.json");
});

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");

function withMockTty(columns: number, fn: (writes: string[]) => void): void {
  const writes: string[] = [];
  const term = process.env.TERM;
  const mocks = [
    spyOn(stdio, "isTerminal").mockReturnValue(true),
    spyOn(stdio, "columns").mockReturnValue(columns),
    spyOn(stdio, "out").mockImplementation((text) => { writes.push(text); }),
  ];
  process.env.TERM = "xterm-256color";
  try {
    fn(writes);
  } finally {
    for (const mock of mocks) mock.mockRestore();
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  }
}

test("log.progress clamps in-place ticks to narrow terminals and writes the full line on done", () => {
  withMockTty(40, (writes) => {
    const longLine = "downloading clp-addons-linux-arm64: 42% (25.1 of 59.4 MB)";
    const finalLine = "downloading clp-addons-linux-arm64: 100% (59.4 of 59.4 MB)";
    log.progress("downloading clp-addons-linux-arm64", false);
    log.progress(longLine, false);
    log.progress(finalLine, true);

    expect(writes).toHaveLength(4);
    const startVisible = stripAnsi(writes[0]!).replace(/^\r/, "");
    expect(startVisible).toBe("› downloading clp-addons-linux-arm64");
    expect(startVisible.length).toBeLessThanOrEqual(39);

    const tickVisible = stripAnsi(writes[1]!).replace(/^\r/, "");
    expect(tickVisible.endsWith("…")).toBe(true);
    expect(tickVisible.length).toBe(39);

    const doneVisible = stripAnsi(writes[2]!).replace(/^\r/, "");
    expect(doneVisible).toBe(`› ${finalLine}`);
    expect(writes[3]).toBe("\n");
  });
});

test("endRedraw cleanly ends an active progress line before log.warn or fatal", () => {
  withMockTty(40, (writes) => {
    const originalWarn = console.warn;
    const originalError = console.error;
    const warnings: string[] = [];
    const errors: string[] = [];
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    try {
      log.progress("downloading clp-addons-linux-arm64: 42% (25.1 of 59.4 MB)", false);
      log.warn("GitHub did not answer");
      expect(writes).toHaveLength(2);
      expect(writes[1]).toBe("\n");
      expect(warnings).toHaveLength(1);

      log.progress("downloading clp-addons-linux-arm64: 50% (29.7 of 59.4 MB)", false);
      expect(() => fatal("download failed")).toThrow(Fatal);
      expect(writes).toHaveLength(4);
      expect(writes[3]).toBe("\n");

      // A subsequent log.err must not emit a duplicate blank line.
      log.err("download failed");
      expect(writes).toHaveLength(4);
      expect(errors).toHaveLength(1);
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
  });
});

test("parallel fetchVerified and preloadVerification start SHA256SUMS, range, binary, bundles, and TUF concurrently", async () => {
  const fixtures = join(import.meta.dir, "fixtures/sigstore");
  const installSh = readFileSync(join(fixtures, "install-v1.5.2.sh"));
  const bundlesText = readFileSync(join(fixtures, "attestations-v1.5.2.jsonl"), "utf-8");
  const rangeBytes = Buffer.from('{"min":"2.5.4","max":"2.5.4"}\n');
  const installSum = createHash("sha256").update(installSh).digest("hex");
  const rangeSum = createHash("sha256").update(rangeBytes).digest("hex");
  const sumsText = `${installSum}  install.sh\n${rangeSum}  cloudpanel.json\n`;

  const rel = {
    tag: "v1.5.2",
    assets: new Map([
      ["SHA256SUMS", "https://example.invalid/SHA256SUMS"],
      ["cloudpanel.json", "https://example.invalid/cloudpanel.json"],
      ["install.sh", "https://example.invalid/install.sh"],
      ["attestations.jsonl", "https://example.invalid/attestations.jsonl"],
    ]),
  };

  // Every one of the 5 operations must start before any of them is allowed to resolve.
  const started = new Set<string>();
  const gate = Promise.withResolvers<void>();
  const mark = (name: string) => {
    started.add(name);
    if (started.size === 5) gate.resolve();
  };

  let sumsRequests = 0;
  let rootCalls = 0;
  globalThis.fetch = (async (url: string) => {
    const name = String(url).split("/").pop()!;
    if (name === "SHA256SUMS") sumsRequests++;
    mark(name);
    await gate.promise;
    if (name === "SHA256SUMS") return new Response(sumsText);
    if (name === "cloudpanel.json") return new Response(rangeBytes);
    if (name === "install.sh") return new Response(installSh, { headers: { "content-length": String(installSh.length) } });
    if (name === "attestations.jsonl") return new Response(bundlesText);
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;

  const loadRoot = async () => {
    rootCalls++;
    mark("tuf");
    await gate.promise;
    return TrustedRoot.fromJSON(JSON.parse(readFileSync(join(fixtures, "trusted_root.json"), "utf-8")));
  };

  const sums = new Map<string, string>();
  preloadVerification(rel, false, loadRoot);
  const [range, bin] = await Promise.all([
    fetchVerified(rel, ["cloudpanel.json"], () => {}, () => {}, { quiet: true, sums }),
    fetchVerified(rel, ["install.sh"], () => {}, () => {}, { sums }),
  ]);
  await verifyAttestation(rel, bin, false, loadRoot);

  expect([...started].sort()).toEqual(["SHA256SUMS", "attestations.jsonl", "cloudpanel.json", "install.sh", "tuf"]);
  expect(sumsRequests).toBe(1);
  expect(rootCalls).toBe(1);
  expect(range[0]!.bytes.equals(rangeBytes)).toBe(true);
  expect(bin[0]!.bytes.equals(installSh)).toBe(true);
  expect(bin[0]!.digest).toBe(installSum);
});
