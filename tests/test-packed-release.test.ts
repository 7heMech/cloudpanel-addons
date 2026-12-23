import { afterEach, expect, test } from "bun:test";
import { fetchVerified, unpackArtifacts, verifyAttestation } from "../cli/release";
import { packedName } from "../lib/paths";

const NAME = "clp-addons-linux-x64";
const plain = Buffer.concat([Buffer.from("\x7fELF"), Buffer.alloc(3_000_000, "clp addons ")]);
const packed = Buffer.from(Bun.gzipSync(new Uint8Array(plain), { level: 9 }));
const hex = (bytes: Uint8Array) => Bun.CryptoHasher.hash("sha256", bytes, "hex");
const SUMS = `${hex(plain)}  ${NAME}\n${hex(packed)}  ${NAME}.gz\n`;
const release = (...names: string[]) => ({ tag: "v2.2.0", assets: new Map(names.map((name) => [name, `https://example.invalid/${name}`])) });

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function serve(files: Record<string, Uint8Array<ArrayBuffer> | string>): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    const name = String(url).split("/").pop()!;
    asked.push(name);
    return name in files ? new Response(files[name]) : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return asked;
}

test("a gzipped binary downloads, verifies and becomes the file the manifest names", async () => {
  const asked = serve({ SHA256SUMS: SUMS, [`${NAME}.gz`]: new Uint8Array(packed) });
  const sums = new Map<string, string>();
  const rel = release("SHA256SUMS", NAME, `${NAME}.gz`);
  const fetched = await fetchVerified(rel, [packedName(NAME)], () => {}, () => {}, { sums });
  const [binary] = unpackArtifacts(rel, fetched, [NAME], sums);
  expect(binary!.name).toBe(NAME);
  expect(binary!.bytes.equals(plain)).toBe(true);
  expect(asked).toEqual(["SHA256SUMS", `${NAME}.gz`]);
});

test("a gzipped binary that holds other bytes, is cut short or has no plain checksum is refused", () => {
  const unpack = (bytes: Buffer, sums = new Map([[NAME, hex(plain)]])) => () => unpackArtifacts(release(), [{ name: `${NAME}.gz`, bytes }], [NAME], sums);
  expect(unpack(Buffer.from(Bun.gzipSync("other")))).toThrow("checksum mismatch");
  expect(unpack(packed.subarray(0, 900))).toThrow("could not unpack");
  expect(unpack(packed, new Map())).toThrow("checksum mismatch");
});

test("a gzipped binary neither GitHub nor the release key vouches for is refused", async () => {
  serve({ SHA256SUMS: SUMS });
  await expect(verifyAttestation(release("SHA256SUMS"), [{ name: `${NAME}.gz`, bytes: packed }], false)).rejects.toThrow("attestations.jsonl");
});
