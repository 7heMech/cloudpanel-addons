// What the binary's build changes in its npm packages answers as the packages
// do. `bun run smoke:binary` runs the same reports in a trimmed binary.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { embeddedTexts, minifyScript, ROOT, textAssetPaths, textReportSource } from "../tools/browser-assets";
import { buildPlugins, hostCompileTarget } from "../tools/build";
import { editProtobufSource, editSigstoreSource, packSeeds, packTrie, TUF_FS } from "../tools/dependency-plugins";
import { dependencyReport, type DependencyReport } from "../tools/dependency-probe";
import { compress, replaceOnce } from "../tools/embedded";

const work = mkdtempSync(join(tmpdir(), "clp-plugins-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

async function compiled(name: string, entrypoint: string, args: string[]): Promise<Record<string, unknown>> {
  const outfile = join(work, name);
  await Bun.build({ entrypoints: [entrypoint], compile: { target: hostCompileTarget(), outfile, autoloadDotenv: false }, plugins: await buildPlugins(), throw: true });
  const run = Bun.spawnSync([outfile, ...args], { stdout: "pipe", stderr: "inherit" });
  expect(run.exitCode).toBe(0);
  return JSON.parse(run.stdout.toString()) as Record<string, unknown>;
}

let published: DependencyReport;
beforeAll(async () => { published = JSON.parse(JSON.stringify(await dependencyReport(ROOT))) as DependencyReport; });

test("the report itself covers what TUF and Sigstore must accept and refuse", () => {
  const tuf = published.tuf as Record<string, { returned?: any; threw?: string[] }>;
  for (const name of ["a target", "a delegated target"]) {
    expect({ name, ...tuf[name]!.returned }).toMatchObject({ name, before: "not cached", after: true, changed: "not cached" });
  }
  expect(tuf["the root is rotated"]!.returned).toBe(2);
  expect(tuf["a target nobody lists"]!.returned).toBe("not listed");
  const refused: Record<string, string> = {
    "a target with other bytes": "Expected hash", "a target longer than listed": "Max length reached", "a target cut short": "Expected length",
    "metadata longer than allowed": "Max length reached", "metadata altered after signing": "timestamp was signed by 0/1 keys",
    "a rotated root altered after signing": "root was signed by 0/1 keys", "a snapshot the timestamp does not name": "snapshot",
    "trusted root, repository gone": "Failed to download", "a target delegated to a role that is not there": "Failed to download",
  };
  for (const [name, message] of Object.entries(refused)) expect({ name, threw: tuf[name]!.threw?.join(" ") }).toEqual({ name, threw: expect.stringContaining(message) });
  expect(tuf["trusted root, second run"]).toEqual(tuf["trusted root, first run"]!);
  expect(tuf["seeded files"]).toHaveLength(2);
  expect(published.leftovers).toEqual([]);
  const attestations = published.attestations as typeof tuf;
  expect(attestations["the released script"]!.threw).toBeUndefined();
  for (const name of ["another tag", "a forged signature", "other bytes"]) expect(attestations[name]!.threw?.[0]).toContain("provenance verification failed for install.sh");
});

test("public suffix lookups, the TUF client, its seeds and Sigstore's verifier answer the same in a binary", async () => {
  const binary = await compiled("dependencies", join(ROOT, "tools/dependency-probe.ts"), [ROOT]);
  for (const part of Object.keys(published)) expect({ part, report: binary[part] }).toEqual({ part, report: published[part] });
  const lookups = published.lookups as Record<string, { publicSuffix: string; domain: string; isPrivate: boolean }>;
  expect(lookups["a.b.example.co.uk private"]).toMatchObject({ publicSuffix: "co.uk", domain: "example.co.uk" });
  expect(lookups["a.user.github.io private"]).toMatchObject({ publicSuffix: "github.io", domain: "user.github.io", isPrivate: true });
  expect(lookups["a.user.github.io icann"]).toMatchObject({ publicSuffix: "io", domain: "github.io" });
  expect(lookups["www.city.yokohama.jp icann"]).toMatchObject({ publicSuffix: "yokohama.jp", domain: "city.yokohama.jp" });
  expect(lookups["example.公司.cn icann"]).toMatchObject({ publicSuffix: "公司.cn", domain: "example.公司.cn" });
});

test("every embedded text is its source: minified scripts and stylesheets, the rest byte for byte", async () => {
  const entry = join(work, "texts.ts");
  writeFileSync(entry, await textReportSource());
  const binary = await compiled("texts", entry, []);
  const texts = await embeddedTexts();
  expect(texts.size).toBeGreaterThan(80);
  expect([...texts.keys()].sort()).toEqual((await textAssetPaths()).sort());
  expect(binary).toEqual(Object.fromEntries([...texts].map(([path, text]) => [path, createHash("sha256").update(text).digest("hex")])));
  for (const [path, text] of texts) {
    const source = await Bun.file(path).text();
    if (path.endsWith(".client.js")) expect({ path, same: text === minifyScript(source) }).toEqual({ path, same: true });
    else if (!path.endsWith(".css")) expect({ path, same: text === source }).toEqual({ path, same: true });
  }
});

test("the stand-in for util.isDeepStrictEqual gives its answers", () => {
  class Key { constructor(readonly id: string) {} }
  const cyclic = (): Record<string, unknown> => { const value: Record<string, unknown> = { a: 1 }; value.self = value; return value; };
  const values: (() => unknown)[] = [
    () => 0, () => -0, () => NaN, () => 1, () => "1", () => 1n, () => null, () => undefined, () => true, () => "", () => [], () => ({}),
    () => [1, 2], () => [2, 1], () => [1, , 2], () => [1, undefined, 2], () => ({ a: 1 }), () => ({ a: 1, b: undefined }), () => ({ b: undefined, a: 1 }), () => ({ a: "1" }),
    () => ({ a: { b: [1, { c: "x" }] } }), () => ({ a: { b: [1, { c: "y" }] } }), () => new Date(0), () => new Date(1), () => Buffer.from("ab"), () => Buffer.from("ac"),
    () => new Map([["a", 1]]), () => new Map([["a", 2]]), () => new Map([["a", { b: 1 }]]), () => new Set([1, 2]), () => new Set([2, 1]), () => new Set([1, 3]),
    () => new Key("a"), () => new Key("b"), () => ({ id: "a" }), () => /a/g, () => /a/i, () => Symbol.for("a"), cyclic,
    () => new Error("a"), () => new Error("b"), () => Object("a"), () => [[]], () => [{}], () => ({ keys: ["x"], threshold: 1 }), () => ({ threshold: 1, keys: ["x"] }),
  ];
  values.forEach((left, a) => values.forEach((right, b) => {
    const [first, second] = [left(), right()];
    expect({ a, b, equal: Bun.deepEquals(first, second, true) }).toEqual({ a, b, equal: isDeepStrictEqual(first, second) });
  }));
  // It overlooks a missing prototype, and Buffer against Uint8Array. The verifier asks only
  // whether a bundle repeats an entry, where calling more things equal refuses more.
  for (const [left, right] of [[Object.assign(Object.create(null), { a: 1 }), { a: 1 }], [Buffer.from("ab"), new Uint8Array([97, 98])]]) {
    expect([Bun.deepEquals(left, right, true), isDeepStrictEqual(left, right)]).toEqual([true, false]);
  }
});

test("no edited file still asks for a module the plugins replace, or for an fs function they leave out", async () => {
  const files = ["tuf-js", "@tufjs/models", "@sigstore/tuf", "@sigstore/verify"]
    .flatMap((name) => [...new Bun.Glob("**/*.js").scanSync({ cwd: join(ROOT, "node_modules", name, "dist"), absolute: true })]);
  expect(files.length).toBeGreaterThan(40);
  const used = new Set<string>();
  for (const path of files) {
    const edited = editSigstoreSource(path, await Bun.file(path).text());
    expect({ path, left: edited.match(/require\("(?:node:)?(?:fs|fs\/promises|util|stream|minimatch|child_process|readline)"\)/g) }).toEqual({ path, left: null });
    for (const [, name] of edited.matchAll(/\b(?:fs_1\.default|(?<![\w.])fs)\.(\w+)/g)) used.add(name!);
  }
  expect([...used].sort()).toEqual([...TUF_FS].sort());
});

test("Sigstore's messages lose only what writes them, which nothing here calls", async () => {
  const dist = join(ROOT, "node_modules/@sigstore/protobuf-specs/dist");
  const names = (text: string, kind: RegExp) => [...text.matchAll(kind)].map(([, name]) => name!);
  for (const path of new Bun.Glob("__generated__/**/*.js").scanSync({ cwd: dist, absolute: true })) {
    const source = await Bun.file(path).text();
    const edited = editProtobufSource(path, source);
    const readers = (text: string) => [names(text, /^exports\.(\w+) = \{$/gm), names(text, /^    fromJSON\((\w+)\) \{$/gm), names(text, /^function (\w+FromJSON)\(/gm), names(text, /(require\(.*\))/g)];
    expect({ path, readers: readers(edited) }).toEqual({ path, readers: readers(source) });
    expect(edited.split("\n").every((line) => source.includes(line))).toBe(true);
  }
  // The bundle package offers two writers of its own; the verifier's packages and our code leave them alone.
  const callers = ["node_modules/@sigstore/{bundle,core,verify,tuf}/dist/**/*.js", "{cli,lib,manager,addons}/**/*.ts"]
    .flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: ROOT })]);
  const writes = /protobuf_specs_\d\.\w+\.toJSON|v2_\d\.\w+\.toJSON|(?:bundle|envelope)ToJSON|sigstore_verification|ArtifactVerificationOptions/;
  const found: string[] = [];
  for (const path of callers) if (writes.test(await Bun.file(join(ROOT, path)).text())) found.push(path);
  expect(found.sort()).toEqual(["node_modules/@sigstore/bundle/dist/index.js", "node_modules/@sigstore/bundle/dist/serialized.js"]);
});

test("a dependency that moved what the build replaces stops it", () => {
  expect(replaceOnce("a b c", "b", "$&", "x")).toBe("a $& c");
  expect(() => replaceOnce("a c", "b", "x", "fetcher.js")).toThrow(`fetcher.js: expected one "b", found 0`);
  expect(() => replaceOnce("b b", "b", "x", "fetcher.js")).toThrow("found 2");
  expect(() => editSigstoreSource("/node_modules/tuf-js/dist/fetcher.js", "// rewritten")).toThrow("fetcher.js: expected one");
  expect(() => editProtobufSource("/protobuf-specs/dist/index.js", "// rewritten")).toThrow("index.js: expected one");
  expect(() => editProtobufSource("/protobuf-specs/dist/__generated__/envelope.js", "class Envelope { toJSON() {} }")).toThrow("envelope.js: a JSON writer");
  const trie = {
    nodeFlags: new Uint8Array(3), edgeStart: new Uint16Array(4), edgeLength: new Uint8Array(5), edgeChild: new Uint16Array(5), labelText: "é", rulesRoot: 1, exceptionsRoot: 2,
  };
  expect(packTrie(trie).byteLength).toBe(20 + 8 + 10 + 3 + 5 + 2);
  expect(() => packTrie({ ...trie, edgeStart: new Uint16Array(3) })).toThrow("changed the shape");
  expect(() => packTrie({ ...trie, edgeChild: new Uint8Array(5) as never })).toThrow("changed the shape");
  expect(() => packSeeds({ "https://mirror": { "root.json": "", targets: {} } })).toThrow("has no trusted_root.json");
  expect(() => packSeeds({ "https://mirror": { "root.json": "/w==", targets: { "trusted_root.json": "" } } })).toThrow("not UTF-8 text");
  expect(Bun.zstdDecompressSync(compress("text")).toString()).toBe("text");
});
