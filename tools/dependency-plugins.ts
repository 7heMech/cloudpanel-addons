import type { BunPlugin } from "bun";
import { compress, embedFile, replaceOnce } from "./embedded";
import { ROOT } from "./browser-assets";

// What the binary's build changes in its npm dependencies, so the runtime they
// would otherwise pull in can be trimmed. Each plugin names the exact text it
// replaces and fails the build when a dependency update moves it. Tests run the
// packages as published; tests/test-dependency-plugins.test.ts runs these.

const NOOP_DEBUG_SOURCE = [
  "function createDebug() {",
  "  const fn = () => {};",
  "  fn.enabled = false;",
  "  fn.extend = () => fn;",
  "  fn.destroy = () => true;",
  "  return fn;",
  "}",
  "createDebug.enable = () => {};",
  'createDebug.disable = () => "";',
  "createDebug.enabled = () => false;",
  "createDebug.formatters = {};",
  "createDebug.names = [];",
  "createDebug.skips = [];",
  "createDebug.selectColor = () => 0;",
  "module.exports = createDebug;",
].join("\n");

/**
 * Replaces the `debug` package pulled in by `tuf-js` with a no-op CJS stub so
 * it does not trigger false `eval (Function)` and `dynamic-import` trim
 * blockers (oven-sh/bun#51168).
 */
export function noopDebugPlugin(): BunPlugin {
  return {
    name: "noop-debug",
    setup(build) {
      build.onResolve({ filter: /^debug$/ }, () => ({ path: "debug", namespace: "noop-debug" }));
      build.onLoad({ filter: /.*/, namespace: "noop-debug" }, () => ({
        contents: NOOP_DEBUG_SOURCE,
        loader: "js",
      }));
    },
  };
}

interface SuffixTrie {
  nodeFlags: Uint8Array;
  edgeStart: Uint16Array;
  edgeLength: Uint8Array;
  edgeChild: Uint16Array;
  labelText: string;
  rulesRoot: number;
  exceptionsRoot: number;
}

const TRIE_HEADER_BYTES = 20;

/**
 * Five u32s, then the u16 arrays, then the u8 arrays and the text: with an even
 * header first and nothing of odd length before them, both u16 arrays start on
 * an even byte, as `Uint16Array` requires.
 */
export function packTrie(trie: SuffixTrie): Buffer {
  const { nodeFlags, edgeStart, edgeLength, edgeChild, labelText, rulesRoot, exceptionsRoot } = trie;
  const typed = nodeFlags instanceof Uint8Array && edgeLength instanceof Uint8Array && edgeStart instanceof Uint16Array && edgeChild instanceof Uint16Array;
  if (!typed || edgeStart.length !== nodeFlags.length + 1 || edgeChild.length !== edgeLength.length) throw new Error("tldts changed the shape of its suffix trie");
  const text = Buffer.from(labelText, "utf8");
  const header = new Uint32Array([nodeFlags.length, edgeLength.length, text.byteLength, rulesRoot, exceptionsRoot]);
  const bytes = (array: Uint8Array | Uint16Array | Uint32Array) => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
  return Buffer.concat([header, edgeStart, edgeChild, nodeFlags, edgeLength, text].map(bytes));
}

/** Copied out of the decompressor's buffer, so the offsets below count from an aligned start. */
const TRIE_SOURCE = `
import TRIE from "embedded:suffix-trie.zst";
import { readFileSync } from "node:fs";
const { buffer } = new Uint8Array(Bun.zstdDecompressSync(readFileSync(TRIE)));
const [nodes, edges, textBytes, rules, exceptions] = new Uint32Array(buffer, 0, 5);
let at = ${TRIE_HEADER_BYTES};
const take = (bytes) => (at += bytes) - bytes;
export const edgeStart = new Uint16Array(buffer, take(2 * (nodes + 1)), nodes + 1);
export const edgeChild = new Uint16Array(buffer, take(2 * edges), edges);
export const nodeFlags = new Uint8Array(buffer, take(nodes), nodes);
export const edgeLength = new Uint8Array(buffer, take(edges), edges);
export const labelText = Buffer.from(buffer, take(textBytes), textBytes).toString("utf8");
export const rulesRoot = rules;
export const exceptionsRoot = exceptions;
`;

/** tldts ships its public suffix trie as array literals, which cost 2.5 times what they compress to. */
export async function packedTriePlugin(): Promise<BunPlugin> {
  const trie = compress(packTrie(await import(`${ROOT}/node_modules/tldts/dist/es6/src/data/trie.js`)));
  return {
    name: "packed-suffix-trie",
    setup(build) {
      embedFile(build, "suffix-trie.zst", trie);
      build.onLoad({ filter: /\/tldts\/dist\/es6\/src\/data\/trie\.js$/ }, () => ({ contents: TRIE_SOURCE, loader: "js" }));
    },
  };
}

type Seeds = Record<string, { "root.json": string; targets: Record<string, string> }>;

const SEED_TARGET = "trusted_root.json";

/**
 * Sigstore's starting root and trusted keys, as text rather than the base64
 * they ship in, without npm's registry keys, which nothing here asks TUF for.
 */
export function packSeeds(seeds: Seeds): string {
  const text = (base64: string) => {
    const decoded = Buffer.from(base64, "base64").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("base64") !== base64) throw new Error("a Sigstore seed is not UTF-8 text");
    return decoded;
  };
  return JSON.stringify(Object.entries(seeds).map(([mirror, seed]) => {
    const target = seed.targets[SEED_TARGET];
    if (target === undefined) throw new Error(`the seed for ${mirror} has no ${SEED_TARGET}`);
    return [mirror, text(seed["root.json"]), text(target)];
  }));
}

/** CommonJS, as the client reads it with `require`. */
const SEEDS_SOURCE = `
const { readFileSync } = require("node:fs");
const base64 = (text) => Buffer.from(text, "utf8").toString("base64");
const seeds = JSON.parse(Bun.zstdDecompressSync(readFileSync(require("embedded:sigstore-seeds.zst"))).toString("utf8"));
module.exports = Object.fromEntries(seeds.map(([mirror, root, target]) =>
  [mirror, { "root.json": base64(root), targets: { ${JSON.stringify(SEED_TARGET)}: base64(target) } }]));
`;

/**
 * tuf-js copies each download through a temporary file with Node's streams,
 * `fs/promises` and `util.promisify`. The same steps in synchronous calls on the
 * same file keep its limits: the length is counted before a chunk is written,
 * and a target is hashed from the file that is then copied into place.
 */
const TUF_EDITS: [file: RegExp, edits: [from: string, to: string][]][] = [
  [/\/tuf-js\/dist\/fetcher\.js$/, [
    [`const util_1 = __importDefault(require("util"));\n`, ""],
    ["const fileStream = fs_1.default.createWriteStream(tmpFile);", `const file = fs_1.default.openSync(tmpFile, "wx", 0o600);`],
    ["await writeBufferToStream(fileStream, Buffer.from(chunk));", "for (let at = 0; at < chunk.length;) at += fs_1.default.writeSync(file, chunk, at);"],
    ["await util_1.default.promisify(fileStream.close).bind(fileStream)();", "fs_1.default.closeSync(file);"],
    [`const stream = fs_1.default.createReadStream(file);
            const chunks = [];
            for await (const chunk of stream) {
                chunks.push(chunk);
            }
            return Buffer.concat(chunks);`, "return fs_1.default.readFileSync(file);"],
  ]],
  [/\/tuf-js\/dist\/utils\/tmpfile\.js$/, [
    [`const promises_1 = __importDefault(require("fs/promises"));`, `const fs_1 = __importDefault(require("fs"));`],
    ["await promises_1.default.realpath(", "fs_1.default.realpathSync("],
    ["await promises_1.default.mkdtemp(", "fs_1.default.mkdtempSync("],
    ["await promises_1.default.rm(", "fs_1.default.rmSync("],
  ]],
  [/\/tuf-js\/dist\/updater\.js$/, [
    ["await targetInfo.verify(fs.createReadStream(fileName));", "await targetInfo.verify([fs.readFileSync(fileName)]);"],
    ["await targetInfo.verify(fs.createReadStream(filePath));", "await targetInfo.verify([fs.readFileSync(filePath)]);"],
  ]],
];

/**
 * The `node:fs` functions the TUF client calls, with TUF_EDITS applied. Its
 * CommonJS import takes the whole module object, which keeps everything
 * `node:fs` can reach in the binary: streams, `glob`, `fs/promises` and, through
 * those, readline and tty.
 */
export const TUF_FS = [
  "closeSync", "copyFileSync", "existsSync", "mkdirSync", "mkdtempSync", "openSync", "readFile", "readFileSync",
  "realpathSync", "rmSync", "writeFileSync", "writeSync",
];

/** What the packages below get for `require`: a plugin is never asked to resolve a built-in, so the call itself is changed. */
const SHIMS: Record<string, string> = {
  fs: `import { ${TUF_FS.join(", ")} } from "node:fs";
export { ${TUF_FS.join(", ")} };
export default { ${TUF_FS.join(", ")} };`,
  util: "export const isDeepStrictEqual = (a, b) => Bun.deepEquals(a, b, true);\nexport default { isDeepStrictEqual };",
  minimatch: `export { matchesTargetSegment as minimatch } from ${JSON.stringify(`${ROOT}/lib/glob.ts`)};`,
};

const SHIMMED_REQUIRE = new RegExp(`\\brequire\\("(${Object.keys(SHIMS).join("|")})"\\)`, "g");

/** One of the TUF or Sigstore packages' files as the binary has it. */
export function editSigstoreSource(path: string, source: string): string {
  const edits = TUF_EDITS.find(([file]) => file.test(path))?.[1] ?? [];
  return edits.reduce((text, [from, to]) => replaceOnce(text, from, to, path), source)
    .replace(SHIMMED_REQUIRE, (_call, name: string) => `require("sigstore-shim:${name}")`);
}

const VERIFICATION_OPTIONS = `__exportStar(require("./__generated__/sigstore_verification"), exports);\n`;
const WRITERS = [/^    toJSON\(\w+\) \{\n[^]*?^    \},\n/gm, /^function \w+ToJSON\(\w+\) \{\n[^]*?^\}\n/gm, /^exports\.\w+ToJSON = \w+ToJSON;\n/gm];

/**
 * Sigstore's generated messages without the half that writes JSON, and without
 * those for a verifier's options. Nothing here uses either, and CommonJS exports
 * stay in the binary whether or not anything does.
 */
export function editProtobufSource(path: string, source: string): string {
  if (path.endsWith("/dist/index.js")) return replaceOnce(source, VERIFICATION_OPTIONS, "", path);
  const edited = WRITERS.reduce((text, writer) => text.replace(writer, ""), source);
  if (/\btoJSON\b|\b\w+ToJSON\(/.test(edited)) throw new Error(`${path}: a JSON writer is not where the build looks for it`);
  return edited;
}

/** Sigstore's TUF client and verifier without Node's streams, `fs/promises`, `util` or minimatch. */
export async function sigstorePlugin(): Promise<BunPlugin> {
  const seeds = compress(packSeeds(await Bun.file(`${ROOT}/node_modules/@sigstore/tuf/seeds.json`).json() as Seeds));
  return {
    name: "sigstore",
    setup(build) {
      build.onLoad({ filter: /\/node_modules\/(?:tuf-js|@tufjs\/models|@sigstore\/(?:tuf|verify))\/dist\/.*\.js$/ }, async ({ path }) =>
        ({ contents: editSigstoreSource(path, await Bun.file(path).text()), loader: "js" }));
      build.onLoad({ filter: /\/@sigstore\/protobuf-specs\/dist\/(?:index|__generated__\/.*)\.js$/ }, async ({ path }) =>
        ({ contents: editProtobufSource(path, await Bun.file(path).text()), loader: "js" }));
      build.onResolve({ filter: /^sigstore-shim:/ }, ({ path }) => ({ path: path.slice("sigstore-shim:".length), namespace: "sigstore-shim" }));
      build.onLoad({ filter: /.*/, namespace: "sigstore-shim" }, ({ path }) => ({ contents: SHIMS[path]!, loader: "js" }));
      embedFile(build, "sigstore-seeds.zst", seeds);
      build.onLoad({ filter: /\/@sigstore\/tuf\/seeds\.json$/ }, () => ({ contents: SEEDS_SOURCE, loader: "js" }));
    },
  };
}
