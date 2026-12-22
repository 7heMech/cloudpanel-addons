// One operation at a time, whichever entry point asked for it. A panel job, a
// root shell and the reconcile timer all write the same config files, units,
// Twig templates and Nginx fragments, so the second one has to wait and, when
// it gives up, say what it was waiting for.
import { expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLockSync, withFileLockSync } from "../lib/file-lock";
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
