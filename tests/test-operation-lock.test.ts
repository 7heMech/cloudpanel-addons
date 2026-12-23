// One operation at a time, whichever entry point asked for it. A panel job, a
// root shell and the reconcile timer all write the same config files, units,
// Twig templates and Nginx fragments, so the second one has to wait and, when
// it gives up, say what it was waiting for.
import { dlopen, FFIType } from "bun:ffi";
import { expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLockSync, isFileLockHeldSync, withFileLockSync } from "../lib/file-lock";
import { OPERATION_LOCK_ENV, withOperationLock, withOperationLockSync } from "../lib/operation-lock";

const REPO = join(import.meta.dir, "..");

const HOLDER = String.raw`
  import { withOperationLockSync } from "./lib/operation-lock.ts";
  withOperationLockSync(process.env.CLP_TEST_OP, () => {
    process.stdout.write("held\n");
    Bun.sleepSync(Number(process.env.CLP_TEST_HOLD_MS));
  }, { lockDir: process.env.CLP_TEST_LOCK_DIR });
`;

/** A separate process holding the operation lock, already acquired on return. */
async function holder(lockDir: string, operation: string, holdMs: number) {
  const child = Bun.spawn([process.execPath, "-e", HOLDER], {
    cwd: REPO,
    env: {
      ...process.env,
      [OPERATION_LOCK_ENV]: "",
      CLP_TEST_LOCK_DIR: lockDir,
      CLP_TEST_OP: operation,
      CLP_TEST_HOLD_MS: String(holdMs),
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  await child.stdout.getReader().read();
  return child;
}

function tempLockDir(): string {
  return mkdtempSync(join(tmpdir(), "clp-operation-lock-"));
}

test("withFileLockSync waits for another process and then runs", async () => {
  const dir = tempLockDir();
  try {
    const child = await holder(dir, "enable stager", 300);
    const started = Date.now();
    const result = withFileLockSync(join(dir, "operation.lock"), 10, "busy", () => "ran");
    expect(result).toBe("ran");
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    await child.exited;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refusal names the operation in the way and when it started", async () => {
  const dir = tempLockDir();
  try {
    const child = await holder(dir, "enable stager", 2000);
    expect(() => withOperationLockSync("repair", () => "ran", { lockDir: dir, timeoutSeconds: 0.2 }))
      .toThrow(/clp-addons enable stager has been running since \d{4}-\d{2}-\d{2}T/);
    await child.exited;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the lock is released when the operation fails", () => {
  const dir = tempLockDir();
  try {
    expect(() => withOperationLockSync("repair", () => { throw new Error("boom"); }, { lockDir: dir }))
      .toThrow("boom");
    expect(withOperationLockSync("repair", () => "ran", { lockDir: dir, timeoutSeconds: 0.2 })).toBe("ran");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock whose note cannot be cleared is still released", () => {
  const dir = tempLockDir();
  const truncate = spyOn(nodeFs, "ftruncateSync");
  try {
    const path = join(dir, "operation.lock");
    const lock = acquireFileLockSync(path, 1, "busy");
    truncate.mockImplementationOnce(() => { throw new Error("no space left on device"); });
    expect(() => lock.release()).toThrow("no space left on device");
    expect(withFileLockSync(path, 0.2, "busy", () => "ran")).toBe("ran");
  } finally {
    truncate.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an operation nested inside another does not wait for itself", async () => {
  const dir = tempLockDir();
  try {
    const result = await withOperationLock("install stager", async () =>
      withOperationLockSync("enable stager", () => "ran", { lockDir: dir, timeoutSeconds: 0.2 }),
    { lockDir: dir, timeoutSeconds: 1 });
    expect(result).toBe("ran");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a re-exec marked as part of the operation does not wait for its parent", async () => {
  const dir = tempLockDir();
  try {
    const child = await holder(dir, "update", 2000);
    const inherited = Bun.spawn([process.execPath, "-e", HOLDER], {
      cwd: REPO,
      env: {
        ...process.env,
        [OPERATION_LOCK_ENV]: "update",
        CLP_TEST_LOCK_DIR: dir,
        CLP_TEST_OP: "update",
        CLP_TEST_HOLD_MS: "0",
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    expect(await inherited.exited).toBe(0);
    await child.exited;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock directory others could write is moved aside, and a linked lock file is refused", async () => {
  const { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } = await import("node:fs");
  const base = mkdtempSync(join(tmpdir(), "lock-dir-"));
  try {
    const dir = join(base, "clp-addons");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    const victim = join(base, "victim");
    writeFileSync(victim, "keep");
    symlinkSync(victim, join(dir, "operation.lock"));
    withOperationLockSync("test", () => {}, { lockDir: dir });
    expect(readFileSync(victim, "utf8")).toBe("keep");
    expect(readdirSync(base).some((name) => name.startsWith("clp-addons.untrusted-"))).toBe(true);
    expect(existsSync(join(dir, "operation.lock"))).toBe(true);

    symlinkSync(victim, join(dir, "other.lock"));
    expect(() => withFileLockSync(join(dir, "other.lock"), 1, "busy", () => {})).toThrow();
    expect(readFileSync(victim, "utf8")).toBe("keep");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a lock directory planted as a link is moved aside, and what it points at is left alone", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-lock-link-"));
  try {
    const target = join(root, "target");
    mkdirSync(target, { mode: 0o755 });
    chmodSync(target, 0o755);
    symlinkSync(target, join(root, "locks"));
    withOperationLockSync("test", () => {}, { lockDir: join(root, "locks") });
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(readdirSync(target)).toEqual([]);
    expect(lstatSync(join(root, "locks")).isDirectory()).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a lock reads as held only while its holder has it, and asking never makes the file", () => {
  const dir = tempLockDir();
  try {
    const path = join(dir, "nginx-reload.lock");
    expect(isFileLockHeldSync(path)).toBe(false);
    expect(existsSync(path)).toBe(false);
    const lock = acquireFileLockSync(path, 1, "busy");
    expect(isFileLockHeldSync(path)).toBe(true);
    lock.release();
    expect(isFileLockHeldSync(path)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock path that cannot be one reads as free instead of throwing", () => {
  const dir = tempLockDir();
  try {
    const held = join(dir, "held.lock");
    const lock = acquireFileLockSync(held, 1, "busy");
    symlinkSync(held, join(dir, "link.lock"));
    expect(isFileLockHeldSync(join(dir, "link.lock"))).toBe(false);
    symlinkSync("loop.lock", join(dir, "loop.lock"));
    expect(isFileLockHeldSync(join(dir, "loop.lock"))).toBe(false);
    symlinkSync("loop", join(dir, "loop"));
    expect(isFileLockHeldSync(join(dir, "loop", "any.lock"))).toBe(false);
    expect(isFileLockHeldSync(join(held, "any.lock"))).toBe(false);
    expect(isFileLockHeldSync(join(held, "deeper", "any.lock"))).toBe(false);
    expect(isFileLockHeldSync(join(dir, "missing", "any.lock"))).toBe(false);
    mkdirSync(join(dir, "folder.lock"));
    expect(isFileLockHeldSync(join(dir, "folder.lock"))).toBe(false);
    lock.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock others could have planted reads as free even while it is locked", () => {
  const base = tempLockDir();
  try {
    const dir = join(base, "locks");
    const path = join(dir, "nginx-reload.lock");
    const lock = acquireFileLockSync(path, 1, "busy");
    expect(isFileLockHeldSync(path)).toBe(true);
    for (const mode of [0o770, 0o707, 0o1777]) {
      chmodSync(dir, mode);
      expect(isFileLockHeldSync(path)).toBe(false);
    }
    chmodSync(dir, 0o700);
    for (const mode of [0o620, 0o602, 0o666]) {
      chmodSync(path, mode);
      expect(isFileLockHeldSync(path)).toBe(false);
    }
    chmodSync(path, 0o600);
    expect(isFileLockHeldSync(path)).toBe(true);
    symlinkSync(dir, join(base, "linked"));
    expect(isFileLockHeldSync(join(base, "linked", "nginx-reload.lock"))).toBe(false);

    // Another user's directory and file, whichever user runs this.
    const uid = process.geteuid!();
    const euid = spyOn(process, "geteuid").mockReturnValue(uid + 1);
    try { expect(isFileLockHeldSync(path)).toBe(false); }
    finally { euid.mockRestore(); }
    lock.release();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("two processes asking about a free lock at once do not take each other for its holder", () => {
  const dir = tempLockDir();
  const libc = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
  try {
    const path = join(dir, "nginx-reload.lock");
    writeFileSync(path, "", { mode: 0o600 });
    // The other probe, caught between its shared lock and letting go of it.
    const fd = nodeFs.openSync(path, "r");
    try {
      expect(libc.symbols.flock(fd, 1 | 4)).toBe(0);
      expect(isFileLockHeldSync(path)).toBe(false);
      expect(isFileLockHeldSync(path)).toBe(false);
    } finally {
      nodeFs.closeSync(fd);
    }
  } finally {
    libc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
