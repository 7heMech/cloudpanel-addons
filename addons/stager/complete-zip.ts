import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const EOCD = 0x06054b50;
const ZIP64_EOCD = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;

/**
 * Whether a zip was written to its end. The list of its files comes last, so
 * one that was cut off lacks it. Only that list's place is read, not the
 * contents, as an export can be many gigabytes.
 */
export function isCompleteZip(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const read = (offset: number, length: number): Buffer | null => {
      if (offset < 0 || length < 0 || offset + length > size) return null;
      const bytes = Buffer.alloc(length);
      return readSync(fd, bytes, 0, length, offset) === length ? bytes : null;
    };
    const tailStart = Math.max(0, size - 22 - 0xffff);
    const tail = read(tailStart, size - tailStart);
    if (!tail) return false;
    let end = tail.length - 22;
    // A comment may follow the end record, which gives its length.
    while (end >= 0 && !(tail.readUInt32LE(end) === EOCD && end + 22 + tail.readUInt16LE(end + 20) === tail.length)) end--;
    if (end < 0) return false;

    let count = tail.readUInt16LE(end + 10);
    let listSize = tail.readUInt32LE(end + 12);
    let listStart = tail.readUInt32LE(end + 16);
    let listEnd = tailStart + end;
    if (count === 0xffff || listSize === 0xffffffff || listStart === 0xffffffff) {
      const locator = read(listEnd - 20, 20);
      if (locator?.readUInt32LE(0) === ZIP64_LOCATOR) {
        listEnd = Number(locator.readBigUInt64LE(8));
        const record = read(listEnd, 56);
        if (record?.readUInt32LE(0) !== ZIP64_EOCD) return false;
        count = Number(record.readBigUInt64LE(32));
        listSize = Number(record.readBigUInt64LE(40));
        listStart = Number(record.readBigUInt64LE(48));
      }
    }
    return count > 0 && listStart + listSize === listEnd && read(listStart, 4)?.readUInt32LE(0) === CENTRAL;
  } finally {
    closeSync(fd);
  }
}
