// A QR code (ISO/IEC 18004) for one piece of text: byte mode, error correction
// level M, the smallest of the 40 versions it fits.

/** Error correction bytes in each block, and the number of blocks, by version from 1. */
const BLOCK_CHECK_BYTES = [
  10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];
const BLOCKS = [
  1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];

const MASKS: ((row: number, column: number) => boolean)[] = [
  (row, column) => (row + column) % 2 === 0,
  (row) => row % 2 === 0,
  (_row, column) => column % 3 === 0,
  (row, column) => (row + column) % 3 === 0,
  (row, column) => (Math.floor(row / 2) + Math.floor(column / 3)) % 2 === 0,
  (row, column) => ((row * column) % 2) + ((row * column) % 3) === 0,
  (row, column) => (((row * column) % 2) + ((row * column) % 3)) % 2 === 0,
  (row, column) => (((row + column) % 2) + ((row * column) % 3)) % 2 === 0,
];

/** A square of modules, and which of them carry patterns instead of data. */
class Grid {
  readonly dark: Uint8Array;
  readonly fixed: Uint8Array;

  constructor(readonly size: number) {
    this.dark = new Uint8Array(size * size);
    this.fixed = new Uint8Array(size * size);
  }

  fix(row: number, column: number, dark: boolean): void {
    if (row < 0 || column < 0 || row >= this.size || column >= this.size) return;
    this.dark[row * this.size + column] = Number(dark);
    this.fixed[row * this.size + column] = 1;
  }

  /** A pattern of nested squares: `isDark` is told how far from the centre a module is. */
  fixSquare(row: number, column: number, reach: number, isDark: (ring: number) => boolean): void {
    for (let y = -reach; y <= reach; y++) {
      for (let x = -reach; x <= reach; x++) this.fix(row + y, column + x, isDark(Math.max(Math.abs(x), Math.abs(y))));
    }
  }

  /** The data modules in the order they are filled: two columns at a time from the right, up then down. */
  *dataModules(): Generator<number> {
    for (let right = this.size - 1, up = true; right > 0; right -= 2, up = !up) {
      if (right === 6) right = 5;
      for (let step = 0; step < this.size; step++) {
        const row = up ? this.size - 1 - step : step;
        for (const column of [right, right - 1]) {
          const at = row * this.size + column;
          if (!this.fixed[at]) yield at;
        }
      }
    }
  }

  rows(): string[] {
    return Array.from({ length: this.size }, (_, row) => this.dark.subarray(row * this.size, (row + 1) * this.size).join(""));
  }
}

/** `value` followed by the remainder that makes the whole divisible by `divisor`, `bits` long. */
function withRemainder(value: number, divisor: number, bits: number): number {
  let rest = value << bits;
  for (let bit = 31 - Math.clz32(rest); bit >= bits; bit--) if ((rest >>> bit) & 1) rest ^= divisor << (bit - bits);
  return (value << bits) | rest;
}

function alignmentCentres(version: number, size: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  return [6, ...Array.from({ length: count - 1 }, (_, index) => size - 7 - step * (count - 2 - index))];
}

/** The two copies of the format: level M, which is 00, and the mask. */
function drawFormat(grid: Grid, mask: number): void {
  const bits = withRemainder(mask, 0x537, 10) ^ 0x5412;
  const { size } = grid;
  for (let bit = 0; bit < 15; bit++) {
    const dark = ((bits >>> bit) & 1) === 1;
    const near = bit < 6 ? bit : bit < 8 ? bit + 1 : 14 - bit;
    if (bit < 8) grid.fix(near, 8, dark);
    else grid.fix(8, bit === 8 ? 7 : near, dark);
    if (bit < 8) grid.fix(8, size - 1 - bit, dark);
    else grid.fix(size - 15 + bit, 8, dark);
  }
  grid.fix(size - 8, 8, true);
}

function emptyGrid(version: number): Grid {
  const grid = new Grid(17 + 4 * version);
  const { size } = grid;
  for (let at = 0; at < size; at++) {
    grid.fix(6, at, at % 2 === 0);
    grid.fix(at, 6, at % 2 === 0);
  }
  for (const [row, column] of [[3, 3], [3, size - 4], [size - 4, 3]] as const) {
    grid.fixSquare(row, column, 4, (ring) => ring !== 2 && ring !== 4);
  }
  const centres = alignmentCentres(version, size);
  for (const row of centres) {
    for (const column of centres) {
      const onFinder = (row === 6 && (column === 6 || column === size - 7)) || (row === size - 7 && column === 6);
      if (!onFinder) grid.fixSquare(row, column, 2, (ring) => ring !== 1);
    }
  }
  if (version >= 7) {
    const bits = withRemainder(version, 0x1f25, 12);
    for (let bit = 0; bit < 18; bit++) {
      const dark = ((bits >>> bit) & 1) === 1;
      const along = Math.floor(bit / 3);
      const across = size - 11 + (bit % 3);
      grid.fix(along, across, dark);
      grid.fix(across, along, dark);
    }
  }
  drawFormat(grid, 0);
  return grid;
}

/** Multiplication in GF(2^8) modulo x^8 + x^4 + x^3 + x^2 + 1. */
function multiply(a: number, b: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((b >>> bit) & 1) * a;
  }
  return product;
}

/** The Reed-Solomon generator polynomial of a degree, without its leading 1. */
function generator(degree: number): Uint8Array {
  const polynomial = new Uint8Array(degree);
  polynomial[degree - 1] = 1;
  let root = 1;
  for (let round = 0; round < degree; round++) {
    for (let at = 0; at < degree; at++) polynomial[at] = multiply(polynomial[at]!, root) ^ (polynomial[at + 1] ?? 0);
    root = multiply(root, 2);
  }
  return polynomial;
}

/** A block's Reed-Solomon error correction. */
export function checkBytes(data: Uint8Array, count: number): Uint8Array {
  const divisor = generator(count);
  const rest = new Uint8Array(divisor.length);
  for (const byte of data) {
    const factor = byte ^ rest[0]!;
    rest.copyWithin(0, 1);
    rest[rest.length - 1] = 0;
    for (let at = 0; at < rest.length; at++) rest[at]! ^= multiply(divisor[at]!, factor);
  }
  return rest;
}

/** Splits the data into blocks, the later ones a byte longer, and interleaves them with their check bytes. */
function interleave(data: Uint8Array, version: number): Uint8Array {
  const count = BLOCKS[version - 1]!;
  const short = Math.floor(data.length / count);
  const firstLong = count - (data.length % count);
  const blocks = Array.from({ length: count }, (_, index) => {
    const start = index * short + Math.max(0, index - firstLong);
    return data.subarray(start, start + short + (index >= firstLong ? 1 : 0));
  });
  const checks = blocks.map((block) => checkBytes(block, BLOCK_CHECK_BYTES[version - 1]!));
  const out: number[] = [];
  for (const parts of [blocks, checks]) {
    const longest = Math.max(...parts.map((part) => part.length));
    for (let at = 0; at < longest; at++) for (const part of parts) if (at < part.length) out.push(part[at]!);
  }
  return Uint8Array.from(out);
}

/** Byte mode, the length, the text and the padding, or null when it does not fit in `capacity` bytes. */
function encodeText(text: Uint8Array, version: number, capacity: number): Uint8Array | null {
  const lengthBits = version < 10 ? 8 : 16;
  if (4 + lengthBits + text.length * 8 > capacity * 8) return null;
  const bits = `0100${text.length.toString(2).padStart(lengthBits, "0")}${Array.from(text, (byte) => byte.toString(2).padStart(8, "0")).join("")}`;
  const ended = bits + "0".repeat(Math.min(4, capacity * 8 - bits.length));
  const whole = ended.padEnd(Math.ceil(ended.length / 8) * 8, "0");
  return Uint8Array.from({ length: capacity }, (_, at) =>
    at * 8 < whole.length ? parseInt(whole.slice(at * 8, at * 8 + 8), 2) : (at - whole.length / 8) % 2 === 0 ? 0xec : 0x11);
}

/** How hard a finished code is to scan; the mask with the lowest score is used. */
function penalty(grid: Grid): number {
  const { size, dark } = grid;
  const rows = grid.rows();
  const columns = rows.map((_, column) => rows.map((row) => row[column]).join(""));
  let score = 0;
  for (const line of [...rows, ...columns]) {
    for (const [run] of line.matchAll(/0{5,}|1{5,}/g)) score += run.length - 2;
    // What looks like a finder pattern, with the light border around the code counted in.
    for (const _ of `0000${line}0000`.matchAll(/(?=10111010000|00001011101)/g)) score += 40;
  }
  for (let row = 1; row < size; row++) {
    for (let column = 1; column < size; column++) {
      const at = row * size + column;
      if (dark[at] === dark[at - 1] && dark[at] === dark[at - size] && dark[at] === dark[at - size - 1]) score += 3;
    }
  }
  const share = dark.reduce((sum, module) => sum + module, 0) / dark.length;
  return score + Math.floor(Math.abs(share - 0.5) * 20) * 10;
}

/** The code's rows, `1` for a dark module, without the light border it is shown in. `mask` is for tests. */
export function qrRows(text: string, mask?: number): string[] {
  const bytes = new TextEncoder().encode(text);
  for (let version = 1; version <= BLOCKS.length; version++) {
    const grid = emptyGrid(version);
    const modules = [...grid.dataModules()];
    const capacity = Math.floor(modules.length / 8) - BLOCKS[version - 1]! * BLOCK_CHECK_BYTES[version - 1]!;
    const data = encodeText(bytes, version, capacity);
    if (!data) continue;
    const words = interleave(data, version);
    const masked = (number: number): Grid => {
      drawFormat(grid, number);
      modules.forEach((at, bit) => {
        const dark = ((words[bit >>> 3] ?? 0) >>> (7 - (bit & 7))) & 1;
        grid.dark[at] = dark ^ Number(MASKS[number]!(Math.floor(at / grid.size), at % grid.size));
      });
      return grid;
    };
    if (mask !== undefined) return masked(mask).rows();
    const scores = MASKS.map((_, number) => penalty(masked(number)));
    return masked(scores.indexOf(Math.min(...scores))).rows();
  }
  throw new Error("the text is too long for a QR code");
}
