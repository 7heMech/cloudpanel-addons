import type { PluginBuilder } from "bun";

// Files a build plugin makes rather than reads: embedded in `$bunfs` and
// imported by the module the same plugin puts in place of a dependency's.

const SCHEME = "embedded:";

/** zstd's strongest level, for what `Bun.zstdDecompressSync` reads back when first needed. */
export function compress(bytes: Uint8Array | string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Bun.zstdCompressSync(bytes, { level: 22 }));
}

/** Makes `import path from "embedded:<name>"` give the path of a file holding `contents`. */
export function embedFile(build: PluginBuilder, name: string, contents: Uint8Array<ArrayBuffer>): void {
  const literal = RegExp.escape(name);
  build.onResolve({ filter: new RegExp(`^${SCHEME}${literal}$`) }, () => ({ path: `/${name}`, namespace: SCHEME.slice(0, -1) }));
  build.onLoad({ filter: new RegExp(`^/${literal}$`), namespace: SCHEME.slice(0, -1) }, () => ({ contents, loader: "file" }));
}

/** Replaces the one place `source` says `from`; throws when a dependency update moved it. */
export function replaceOnce(source: string, from: string, to: string, what: string): string {
  const parts = source.split(from);
  if (parts.length !== 2) throw new Error(`${what}: expected one ${JSON.stringify(from)}, found ${parts.length - 1}`);
  return parts.join(to);
}
