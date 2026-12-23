import { expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../lib/command";
import { diskShortage, diskUse } from "../lib/disk-space";

const GB = 1024 ** 3;

/** `/home` and the rest are on one disk of `size` with `free` left, `/db` on another with plenty. */
const disk = (size: number, free: number) => (_command: string, args: string[]) => {
  const row = args.at(-1) === "/db" ? `${100 * GB} ${90 * GB} /db` : `${size} ${free} /`;
  return { ok: true, exitCode: 0, stdout: `1B-blocks Avail Mounted on\n${row}\n`, stderr: "" };
};

test("a copy is refused when it would leave less than 5% of its disk, or 512 MiB, free", () => {
  const home = (bytes: number) => [{ path: "/home", bytes }];
  expect(diskShortage(home(4 * GB), disk(100 * GB, 10 * GB))).toBe("");
  expect(diskShortage(home(6 * GB), disk(100 * GB, 10 * GB)))
    .toBe("not enough disk space: it needs about 6.0 GB, / has 10.0 GB free, and 5.0 GB of that has to stay free");
  expect(diskShortage(home(0.4 * GB), disk(5 * GB, 1 * GB))).toBe("");
  expect(diskShortage(home(0.6 * GB), disk(5 * GB, 1 * GB))).toContain("0.5 GB of that has to stay free");
});

test("what goes to one disk counts together, and what cannot be measured refuses nothing", () => {
  const needs = [{ path: "/home", bytes: 3 * GB }, { path: "/var/lib/clp-addons", bytes: 3 * GB }];
  expect(diskShortage(needs, disk(100 * GB, 10 * GB))).toContain("it needs about 6.0 GB");
  expect(diskShortage([needs[0]!, { path: "/db", bytes: 3 * GB }], disk(100 * GB, 10 * GB))).toBe("");
  expect(diskShortage(needs, () => ({ ok: false, exitCode: 1, stdout: "", stderr: "df: no such file" }))).toBe("");
  expect(diskShortage([{ path: "/home", bytes: 0 }], disk(100 * GB, 0))).toBe("");
  expect(diskUse("/nonexistent/clp-addons")).toBe(0);
});

test("the real df and du answer in the form this reads", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-disk-space-"));
  try {
    for (const path of ["uploads", "other/uploads"]) mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, "uploads", "a"), "a".repeat(1_000_000));
    writeFileSync(join(root, "other", "uploads", "b"), "b".repeat(200_000));
    linkSync(join(root, "other", "uploads", "b"), join(root, "same-file"));
    const [all, some] = [diskUse(root), diskUse(root, [join(root, "uploads"), join(root, "none")])];
    expect(all).toBeGreaterThan(1_200_000);
    expect(some).toBeGreaterThan(200_000);
    expect(some).toBeLessThan(400_000);
    expect(diskShortage([{ path: root, bytes: Number.MAX_SAFE_INTEGER }], runCommand)).toContain("not enough disk space");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
