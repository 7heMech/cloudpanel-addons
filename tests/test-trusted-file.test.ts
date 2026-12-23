import { afterAll, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTrustedJsonFileKept } from "../lib/trusted-file";

const dir = mkdtempSync(join(tmpdir(), "clp-trusted-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const uid = process.getuid!();

test("a file asked for on every request is parsed once, but checked every time", async () => {
  const file = join(dir, "locks.json");
  writeFileSync(file, '{"addons":["dns"]}', { mode: 0o644 });
  const read = () => readTrustedJsonFileKept(file, uid);
  // A file younger than its times can tell apart is read again.
  expect(read()).toEqual({ kind: "ok", value: { addons: ["dns"] } });
  writeFileSync(file, '{"addons":["git"]}');
  expect(read()).toEqual({ kind: "ok", value: { addons: ["git"] } });

  await Bun.sleep(1_100);
  const reads = spyOn(nodeFs, "readFileSync");
  try {
    read();
    const settled = reads.mock.calls.length;
    expect(read()).toEqual({ kind: "ok", value: { addons: ["git"] } });
    expect(reads.mock.calls.length).toBe(settled);
  } finally {
    reads.mockRestore();
  }

  chmodSync(file, 0o666);
  expect(read().kind).toBe("untrusted");
  chmodSync(file, 0o644);
  expect(readTrustedJsonFileKept(file, uid + 1).kind).toBe("untrusted");

  // Same length and times, another file.
  const next = join(dir, "next.json");
  writeFileSync(next, '{"addons":["smtp"]}'.replace("smtp", "ssh"), { mode: 0o644 });
  const { atime, mtime } = nodeFs.statSync(file);
  utimesSync(next, atime, mtime);
  renameSync(next, file);
  expect(read()).toEqual({ kind: "ok", value: { addons: ["ssh"] } });

  writeFileSync(file, "{ truncated");
  expect(read().kind).toBe("untrusted");
  rmSync(file);
  expect(read()).toEqual({ kind: "missing" });
  symlinkSync("/etc/hostname", file);
  expect(read().kind).toBe("untrusted");
});
