// The QR code a new WordPress site's administrator scans. The reference codes in
// fixtures/qr-codes.json came from the qrcode-generator package: one for a
// usual sign-in, and one filling each of the 40 versions, as a hash of its rows.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { checkBytes, qrRows } from "../addons/wp-tools/qr";
import { totpSecret, totpUri, twoFactorSetup } from "../addons/wp-tools/two-factor";
import REFERENCE from "./fixtures/qr-codes.json";

/** ISO/IEC 18004's format strings for level M, by mask. */
const FORMATS = [
  "101010000010010", "101000100100101", "101111001111100", "101101101001011",
  "100010111111001", "100000011001110", "100111110010111", "100101010100000",
];
const VERSION_STRINGS: Record<number, string> = {
  7: "000111110010010100", 8: "001000010110111100", 21: "010101011010000011", 40: "101000110001101001",
};
const sizeOf = (version: number) => 17 + 4 * version;
/** The filler the reference codes hold: printable, and different at every length. */
const filler = (length: number) => Array.from({ length }, (_, index) => String.fromCharCode(33 + ((index * 7 + length) % 90))).join("");

function formats(rows: string[]): string[] {
  const size = rows.length;
  const at = (row: number, column: number) => rows[row]![column]!;
  const beside = [...[0, 1, 2, 3, 4, 5, 7, 8].map((column) => at(8, column)), ...[7, 5, 4, 3, 2, 1, 0].map((row) => at(row, 8))].join("");
  const split = [...Array.from({ length: 7 }, (_, index) => at(size - 1 - index, 8)), ...Array.from({ length: 8 }, (_, index) => at(8, size - 8 + index))].join("");
  return [beside, split];
}

test("a usual sign-in is the reference code, module for module", () => {
  expect(qrRows(REFERENCE.uri, REFERENCE.mask)).toEqual(REFERENCE.rows);
});

test("every version, filled to its last byte, is the reference code", () => {
  expect(REFERENCE.versions).toHaveLength(40);
  expect(new Set(REFERENCE.versions.map(([, mask]) => mask)).size).toBeGreaterThan(4);
  REFERENCE.versions.forEach(([length, mask, hash], index) => {
    const rows = qrRows(filler(length as number), mask as number);
    expect({ version: index + 1, size: rows.length }).toEqual({ version: index + 1, size: sizeOf(index + 1) });
    expect({ version: index + 1, hash: createHash("sha256").update(rows.join("\n")).digest("hex").slice(0, 16) }).toEqual({ version: index + 1, hash: hash as string });
    // One byte more needs the next version.
    if (index < 39) expect(qrRows(filler((length as number) + 1), 0)).toHaveLength(sizeOf(index + 2));
  });
  expect(() => qrRows(filler(2332))).toThrow("too long");
});

test("finders, timing, the dark module and the version are where a scanner looks", () => {
  const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"];
  for (const [length] of [REFERENCE.versions[0]!, REFERENCE.versions[6]!, REFERENCE.versions[7]!, REFERENCE.versions[20]!, REFERENCE.versions[39]!]) {
    const rows = qrRows(filler(length as number));
    const size = rows.length;
    const version = (size - 17) / 4;
    const square = (row: number, column: number) => rows.slice(row, row + 7).map((line) => line.slice(column, column + 7));
    for (const [row, column] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) expect(square(row, column)).toEqual(finder);
    for (const at of [0, size - 8]) expect([rows[7]!.slice(at, at + 8), rows.map((row) => row[7]).join("").slice(at, at + 8)]).toEqual(["00000000", "00000000"]);
    const timing = Array.from({ length: size - 16 }, (_, index) => (index % 2 ? "0" : "1")).join("");
    expect(rows[6]!.slice(8, size - 8)).toBe(timing);
    expect(rows.map((row) => row[6]).join("").slice(8, size - 8)).toBe(timing);
    expect(rows[size - 8]![8]).toBe("1");
    if (version < 7) continue;
    const bits = Array.from({ length: 18 }, (_, index) => rows[5 - Math.floor(index / 3)]![size - 9 - (index % 3)]).join("");
    expect({ version, bits }).toEqual({ version, bits: VERSION_STRINGS[version]! });
    expect(Array.from({ length: 18 }, (_, index) => rows[size - 9 - (index % 3)]![5 - Math.floor(index / 3)]).join("")).toBe(bits);
  }
});

test("both copies of the format name level M and the mask, and the mask with the lowest penalty is used", () => {
  const masked = FORMATS.map((format, mask) => {
    const rows = qrRows(REFERENCE.uri, mask);
    expect({ mask, formats: formats(rows) }).toEqual({ mask, formats: [format, format] });
    return rows;
  });
  const chosen = qrRows(REFERENCE.uri);
  expect(masked).toContainEqual(chosen);
  // A solid block of one color or a finder's stripe is what a mask is there to break up.
  const longest = (rows: string[]) => Math.max(...rows.slice(9, -8).map((row) => Math.max(...row.slice(9, -8).match(/0+|1+/g)!.map((run) => run.length))));
  expect(longest(chosen)).toBeLessThan(12);
});

test("Reed-Solomon check bytes", () => {
  // The worked example of "HELLO WORLD" at 1-M.
  expect([...checkBytes(Uint8Array.from([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17]), 10)])
    .toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  expect([...checkBytes(new Uint8Array(20), 18)]).toEqual(Array(18).fill(0));
});

test("text outside ASCII is held as UTF-8", () => {
  expect(qrRows("é".repeat(7), 0)).toHaveLength(sizeOf(1));
  expect(qrRows("é".repeat(8), 0)).toHaveLength(sizeOf(2));
  expect(qrRows("", 0)).toHaveLength(sizeOf(1));
});

test("the longest domain and administrator CloudPanel takes still fit a code", () => {
  const domain = `${"a".repeat(61)}.${"b".repeat(61)}.${"c".repeat(61)}.${"d".repeat(61)}.com`;
  const uri = totpUri(domain, "@".repeat(60), totpSecret());
  expect(uri.length).toBeGreaterThan(700);
  expect(qrRows(uri).length).toBeLessThan(sizeOf(25));
  const setup = twoFactorSetup("example.com", { user: "admin", secret: "A".repeat(32) });
  expect(setup.qr).toEqual(qrRows(setup.uri));
});
