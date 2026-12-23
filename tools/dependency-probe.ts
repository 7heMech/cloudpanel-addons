// What the npm packages that tools/dependency-plugins.ts changes answer, as one
// JSON report. Run from source it reports on the packages as published; compiled
// with the build's plugins, on what the binary has. The two must be equal, which
// tests/test-dependency-plugins.test.ts checks for a plain build and
// `bun run smoke:binary` for a trimmed one. Nothing here needs the network.
import { canonicalize } from "@tufjs/canonical-json";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { getTrustedRoot } from "@sigstore/tuf";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "tldts";
import { Updater } from "tuf-js";
// @ts-expect-error: tldts publishes no types for its trie
import * as trie from "../node_modules/tldts/dist/es6/src/data/trie.js";
import seeds from "../node_modules/@sigstore/tuf/seeds.json";
import { verifyAttestation } from "../cli/release";

export type DependencyReport = Record<string, unknown>;

const HOSTS = [
  "example.com", "www.example.com", "com", "example.co.uk", "a.b.example.co.uk", "co.uk", "user.github.io", "a.user.github.io", "github.io",
  "www.city.yokohama.jp", "city.yokohama.jp", "sub.example.yokohama.jp", "a.b.c.kawasaki.jp", "www.ck", "shop.www.ck", "example.ck",
  "bücher.example", "xn--bcher-kva.example", "例え.テスト", "食狮.公司.cn", "example.公司.cn", "xn--85x722f.xn--55qx5d.cn", "παράδειγμα.ελ",
  "example.香港", "s3.amazonaws.com", "bucket.s3.eu-central-1.amazonaws.com", "app.vercel.app", "x.cloudfront.net", "example.unknown-tld",
  "localhost", "192.0.2.1", "[2001:db8::1]", "EXAMPLE.COM.", "-bad-.com", "a..b", "",
];

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function trieReport(): DependencyReport {
  const array = (values: Uint8Array | Uint16Array) => [values.constructor.name, values.length, sha256(new Uint8Array(values.buffer, values.byteOffset, values.byteLength))];
  return {
    nodeFlags: array(trie.nodeFlags), edgeStart: array(trie.edgeStart), edgeLength: array(trie.edgeLength), edgeChild: array(trie.edgeChild),
    labelText: sha256(trie.labelText), roots: [trie.rulesRoot, trie.exceptionsRoot],
  };
}

function lookups(): DependencyReport {
  return Object.fromEntries([true, false].flatMap((allowPrivateDomains) =>
    HOSTS.map((host) => [`${host} ${allowPrivateDomains ? "private" : "icann"}`, parse(host, { allowPrivateDomains })])));
}

/** What `task` returned, or the messages of what it threw, without what differs between runs. */
async function outcome(task: () => Promise<unknown>, varying: string[]): Promise<unknown> {
  try {
    return { returned: await task() };
  } catch (error) {
    const messages: string[] = [];
    for (let cause = error; cause instanceof Error && messages.length < 5; cause = cause.cause) {
      messages.push(varying.reduce((text, part) => text.replaceAll(part, "…"), cause.message));
    }
    return { threw: messages };
  }
}

interface Signer { id: string; key: Record<string, unknown>; private: KeyObject }

function signer(): Signer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const key = { keytype: "ed25519", scheme: "ed25519", keyval: { public: raw } };
  return { id: sha256(canonicalize(key)), key, private: privateKey };
}

const EXPIRES = "2999-01-01T00:00:00Z";
const DELEGATED = "dir/delegated.json";
/** More than one chunk of a response. */
const LARGE = Buffer.alloc(400_000, "0123456789abcdef-");

/** A TUF repository signed for this run: its files by path, beside the root a client starts from. */
function repository(trustedRoot: Buffer): { root: string; files: Map<string, Uint8Array> } {
  const [rootKey, onlineKey, delegateKey] = [signer(), signer(), signer()];
  const files = new Map<string, Uint8Array>();
  const signed = (body: Record<string, unknown>, by: Signer) => Buffer.from(JSON.stringify({
    signatures: [{ keyid: by.id, sig: sign(null, Buffer.from(canonicalize(body)), by.private).toString("hex") }],
    signed: { ...body },
  }));
  const target = (path: string, bytes: Uint8Array) => {
    const at = path.lastIndexOf("/") + 1;
    files.set(`targets/${path.slice(0, at)}${sha256(bytes)}.${path.slice(at)}`, bytes);
    return [path, { length: bytes.byteLength, hashes: { sha256: sha256(bytes) } }];
  };
  const meta = (bytes: Uint8Array) => ({ version: 1, length: bytes.byteLength, hashes: { sha256: sha256(bytes) } });
  const base = { spec_version: "1.0.0", version: 1, expires: EXPIRES };
  const role = (by: Signer) => ({ keyids: [by.id], threshold: 1 });
  const root = {
    ...base, _type: "root", consistent_snapshot: true,
    keys: { [rootKey.id]: rootKey.key, [onlineKey.id]: onlineKey.key },
    roles: { root: role(rootKey), timestamp: role(onlineKey), snapshot: role(onlineKey), targets: role(onlineKey) },
  };
  files.set("2.root.json", signed({ ...root, version: 2 }, rootKey));
  const delegate = signed({ ...base, _type: "targets", targets: Object.fromEntries([target(DELEGATED, Buffer.from("delegated"))]) }, delegateKey);
  const targets = signed({
    ...base, _type: "targets",
    targets: Object.fromEntries([target("trusted_root.json", trustedRoot), target("large.bin", LARGE)]),
    delegations: {
      keys: { [delegateKey.id]: delegateKey.key },
      roles: [
        { ...role(delegateKey), name: "elsewhere", terminating: false, paths: ["dir/*.txt", "dir/x?legated.json", "*", "dir/[!d]*"] },
        { ...role(delegateKey), name: "delegate", terminating: true, paths: ["other/*", "dir/[a-f]*d.js?n"] },
      ],
    },
  }, onlineKey);
  files.set("1.targets.json", targets);
  files.set("1.delegate.json", delegate);
  files.set("1.snapshot.json", signed({
    ...base, _type: "snapshot", meta: { "targets.json": meta(targets), "delegate.json": meta(delegate), "elsewhere.json": { version: 1 } },
  }, onlineKey));
  files.set("timestamp.json", signed({
    ...base, _type: "timestamp", meta: { "snapshot.json": meta(files.get("1.snapshot.json")!) },
  }, onlineKey));
  return { root: signed(root, rootKey).toString(), files };
}

async function tufReport(work: string, trustedRoot: Buffer): Promise<DependencyReport> {
  const { root, files } = repository(trustedRoot);
  const rootPath = join(work, "root.json");
  writeFileSync(rootPath, root);
  let served = files;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    development: false,
    fetch: (request) => {
      const body = served.get(new URL(request.url).pathname.slice(1));
      return body ? new Response(new Uint8Array(body)) : new Response("none", { status: 404 });
    },
  });
  const mirror = `http://127.0.0.1:${server.port}`;
  const report: DependencyReport = {};
  // Each scenario starts from an empty cache and serves the repository with some files replaced.
  const scenario = async (
    name: string, changes: Record<string, Uint8Array>, task: (updater: Updater, cache: string) => Promise<unknown>,
  ) => {
    served = new Map([...files, ...Object.entries(changes)]);
    const cache = mkdtempSync(join(work, "cache-"));
    mkdirSync(join(cache, "targets"));
    writeFileSync(join(cache, "root.json"), root);
    const updater = new Updater({
      metadataDir: cache, metadataBaseUrl: mirror, targetDir: join(cache, "targets"), targetBaseUrl: `${mirror}/targets`, config: { fetchRetry: 0 },
    });
    report[name] = await outcome(() => task(updater, cache), [mirror, cache]);
  };
  const fetched = async (updater: Updater, path: string) => {
    const info = await updater.getTargetInfo(path);
    if (!info) return "not listed";
    const before = await updater.findCachedTarget(info) ?? "not cached";
    const file = await updater.downloadTarget(info);
    const content = sha256(readFileSync(file));
    const after = await updater.findCachedTarget(info) === file;
    writeFileSync(file, "changed on disk");
    return { before, content, after, changed: await updater.findCachedTarget(info) ?? "not cached" };
  };
  const large = [...files.keys()].find((path) => path.endsWith(".large.bin"))!;
  const altered = (path: string, edit: (text: string) => string) => ({ [path]: Buffer.from(edit(Buffer.from(files.get(path)!).toString())) });
  try {
    await scenario("a target", {}, (updater) => fetched(updater, "large.bin"));
    await scenario("a delegated target", {}, (updater) => fetched(updater, DELEGATED));
    await scenario("a target nobody lists", {}, (updater) => fetched(updater, "dir/dull.bin"));
    await scenario("a target delegated to a role that is not there", {}, (updater) => fetched(updater, "dir/absent.json"));
    await scenario("the root is rotated", {}, async (updater, cache) => {
      await updater.refresh();
      return (JSON.parse(readFileSync(join(cache, "root.json"), "utf8")) as { signed: { version: number } }).signed.version;
    });
    await scenario("a target with other bytes", { [large]: Buffer.alloc(LARGE.byteLength, "x") }, (updater) => fetched(updater, "large.bin"));
    await scenario("a target longer than listed", { [large]: Buffer.concat([LARGE, Buffer.from("x")]) }, (updater) => fetched(updater, "large.bin"));
    await scenario("a target cut short", { [large]: LARGE.subarray(1) }, (updater) => fetched(updater, "large.bin"));
    await scenario("metadata longer than allowed", { "timestamp.json": Buffer.alloc(20_000, " ") }, (updater) => updater.refresh());
    await scenario("metadata altered after signing", altered("timestamp.json", (text) => text.replace("2999", "2998")), (updater) => updater.refresh());
    await scenario("a rotated root altered after signing", altered("2.root.json", (text) => text.replace("2999", "2998")), (updater) => updater.refresh());
    await scenario("a snapshot the timestamp does not name", altered("1.snapshot.json", (text) => `${text} `), (updater) => updater.refresh());

    // The client itself, as the binary calls it, on its first run and again from its cache.
    served = files;
    const cachePath = join(work, "client");
    for (const run of ["first", "second"]) {
      report[`trusted root, ${run} run`] = await outcome(
        async () => sha256(JSON.stringify(TrustedRoot.toJSON(await getTrustedRoot({ cachePath, rootPath, mirrorURL: mirror, retry: 0 })))), [mirror, work],
      );
    }
    report["trusted root, repository gone"] = await outcome(async () => {
      served = new Map();
      return getTrustedRoot({ cachePath: join(work, "gone"), rootPath, mirrorURL: mirror, retry: 0 });
    }, [mirror, work]);
    // With no root given, the client starts from the seed for its mirror, written out before the first request.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("none", { status: 404 })) as unknown as typeof fetch;
    try {
      const seeded = join(work, "seeded");
      report["seeded cache"] = await outcome(() => getTrustedRoot({ cachePath: seeded, retry: 0 }), [work]);
      report["seeded files"] = readdirSync(seeded, { recursive: true, encoding: "utf8" })
        .filter((path) => /(?:^|\/)(?:root|trusted_root)\.json$/.test(path)).sort().map((path) => [path, sha256(readFileSync(join(seeded, path)))]);
    } finally {
      globalThis.fetch = realFetch;
    }
  } finally {
    await server.stop(true);
  }
  return report;
}

/** v1.5.2's install.sh and the attestations published with it. */
async function attestationReport(fixtures: string, trustedRoot: Buffer): Promise<DependencyReport> {
  const script = readFileSync(join(fixtures, "install-v1.5.2.sh"));
  const bundles = readFileSync(join(fixtures, "attestations-v1.5.2.jsonl"), "utf8");
  const forged = bundles.trim().split("\n").map((line) => {
    const bundle = JSON.parse(line) as { dsseEnvelope: { signatures: { sig: string }[] } };
    const signature = Buffer.from(bundle.dsseEnvelope.signatures[0]!.sig, "base64");
    signature[10]! ^= 1;
    bundle.dsseEnvelope.signatures[0]!.sig = signature.toString("base64");
    return JSON.stringify(bundle);
  }).join("\n");
  const report: DependencyReport = {};
  const realFetch = globalThis.fetch;
  const log = console.log;
  const verify = async (name: string, attestations: string, bytes: Buffer, tag = "v1.5.2") => {
    globalThis.fetch = (async () => new Response(attestations)) as unknown as typeof fetch;
    // Each verified artifact is logged, which has no place in the report.
    console.log = () => {};
    report[name] = await outcome(() => verifyAttestation(
      { tag, assets: new Map([["attestations.jsonl", "https://example.invalid/attestations.jsonl"]]) }, [{ name: "install.sh", bytes }], false,
      async () => TrustedRoot.fromJSON(JSON.parse(trustedRoot.toString())),
    ), []);
  };
  try {
    await verify("the released script", bundles, script);
    await verify("another tag", bundles, script, "v9.9.9");
    await verify("a forged signature", forged, script);
    await verify("other bytes", bundles, Buffer.concat([script, Buffer.from("\n")]));
  } finally {
    globalThis.fetch = realFetch;
    console.log = log;
  }
  return report;
}

export async function dependencyReport(root: string): Promise<DependencyReport> {
  const fixtures = join(root, "tests/fixtures/sigstore");
  const trustedRoot = readFileSync(join(fixtures, "trusted_root.json"));
  const work = mkdtempSync(join(tmpdir(), "clp-dependencies-"));
  // The TUF client puts each download in a directory of its own here and must not leave one behind.
  const downloads = join(work, "tmp");
  mkdirSync(downloads);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = downloads;
  try {
    const tuf = await tufReport(work, trustedRoot);
    return {
      trie: trieReport(),
      lookups: lookups(),
      seeds: Object.entries(seeds as Record<string, { "root.json": string; targets: Record<string, string> }>)
        .map(([mirror, seed]) => [mirror, sha256(seed["root.json"]), sha256(seed.targets["trusted_root.json"]!)]),
      tuf,
      leftovers: existsSync(downloads) ? readdirSync(downloads) : "gone",
      attestations: await attestationReport(fixtures, trustedRoot),
    };
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  console.log(JSON.stringify(await dependencyReport(process.argv[2]!)));
  process.exit(0);
}
