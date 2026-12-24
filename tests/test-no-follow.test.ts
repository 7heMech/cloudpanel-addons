import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  copyFileNoFollow, copyTreeNoFollow, mkdirNoFollow, openFileNoFollow, removeNoFollow, withDirNoFollow, type CopiedFiles,
} from "../lib/no-follow";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "no-follow-"));
  mkdirSync(join(root, "secret"));
  writeFileSync(join(root, "secret", "key"), "root only");
  mkdirSync(join(root, "site"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a link anywhere on the way is refused, not followed", () => {
  symlinkSync(join(root, "secret"), join(root, "site", "data"));
  expect(() => withDirNoFollow(join(root, "site", "data"), () => {})).toThrow("a link or file stands where a directory belongs");
  expect(() => mkdirNoFollow(join(root, "site", "data", "new"), 0o750)).toThrow("a link or file stands where a directory belongs");
  expect(existsSync(join(root, "secret", "new"))).toBe(false);
  expect(() => copyFileNoFollow(join(root, "site", "data", "key"), join(root, "copy"))).toThrow();
  symlinkSync(join(root, "secret", "key"), join(root, "site", "env"));
  expect(() => openFileNoFollow(join(root, "site", "env"))).toThrow("it is a link");
});

test("a missing directory is made with the mode asked for", () => {
  mkdirNoFollow(join(root, "site", "a", "b"), 0o750);
  expect(lstatSync(join(root, "site", "a", "b")).isDirectory()).toBe(true);
  expect(openFileNoFollow(join(root, "site", "a", "b", "missing"))).toBeNull();
});

test("removing through a linked parent removes nothing it points at", () => {
  symlinkSync(join(root, "secret"), join(root, "site", "data"));
  expect(() => removeNoFollow(join(root, "site", "data", "key"))).toThrow();
  removeNoFollow(join(root, "site", "data"));
  expect(existsSync(join(root, "site", "data"))).toBe(false);
  expect(readFileSync(join(root, "secret", "key"), "utf8")).toBe("root only");
});

test("a copied tree keeps its links as links", () => {
  mkdirSync(join(root, "site", "uploads", "inner"), { recursive: true });
  writeFileSync(join(root, "site", "uploads", "inner", "photo.txt"), "media");
  symlinkSync(join(root, "secret"), join(root, "site", "uploads", "leak"));
  mkdirSync(join(root, "stage"));
  withDirNoFollow(join(root, "site", "uploads"), (from) =>
    withDirNoFollow(join(root, "stage"), (into) => copyTreeNoFollow(from, into, "uploads")));
  expect(readFileSync(join(root, "stage", "uploads", "inner", "photo.txt"), "utf8")).toBe("media");
  expect(lstatSync(join(root, "stage", "uploads", "leak")).isSymbolicLink()).toBe(true);
  expect(readlinkSync(join(root, "stage", "uploads", "leak"))).toBe(join(root, "secret"));
});

test("a second copy with the same record reads only what changed, and drops what is gone", async () => {
  const uploads = join(root, "site", "uploads");
  const stage = join(root, "stage");
  mkdirSync(join(uploads, "2026"), { recursive: true });
  mkdirSync(join(uploads, "gone"));
  mkdirSync(stage);
  for (const name of ["same", "edited", "deleted", "becomes-link", "becomes-dir", "gone/inner", "2026/moved"]) writeFileSync(join(uploads, name), "before");
  symlinkSync("same", join(uploads, "becomes-file"));
  // Only a file last changed over a second ago is trusted not to change again unseen.
  await Bun.sleep(1100);
  writeFileSync(join(uploads, "fresh"), "before");
  const copied: CopiedFiles = new Map();
  const copy = () => withDirNoFollow(uploads, (from) => withDirNoFollow(stage, (into) => copyTreeNoFollow(from, into, "uploads", copied)));
  copy();
  expect([...copied.keys()].sort()).toEqual(["/2026/moved", "/becomes-dir", "/becomes-link", "/deleted", "/edited", "/gone/inner", "/same"]);
  const at = (name: string) => join(stage, "uploads", name);
  const kept = statSync(at("same")).ino;

  // The same size and modification time, as a site user can arrange.
  const { atime, mtime } = statSync(join(uploads, "edited"));
  writeFileSync(join(uploads, "edited"), "after!");
  utimesSync(join(uploads, "edited"), atime, mtime);
  rmSync(join(uploads, "deleted"));
  rmSync(join(uploads, "gone"), { recursive: true });
  for (const name of ["becomes-link", "becomes-dir", "becomes-file"]) rmSync(join(uploads, name));
  symlinkSync(join(root, "secret"), join(uploads, "becomes-link"));
  mkdirSync(join(uploads, "becomes-dir"));
  writeFileSync(join(uploads, "becomes-dir", "new"), "after!");
  writeFileSync(join(uploads, "becomes-file"), "after!");
  renameSync(join(uploads, "2026"), join(uploads, "2027"));
  copy();

  expect(readdirSync(join(stage, "uploads"), { recursive: true }).sort()).toEqual(readdirSync(uploads, { recursive: true }).sort());
  expect(statSync(at("same")).ino).toBe(kept);
  for (const name of ["edited", "becomes-dir/new", "becomes-file"]) expect(readFileSync(at(name), "utf8")).toBe("after!");
  expect(readFileSync(at("2027/moved"), "utf8")).toBe("before");
  expect(readlinkSync(at("becomes-link"))).toBe(join(root, "secret"));
  expect(readFileSync(join(root, "secret", "key"), "utf8")).toBe("root only");
});

test("a file written just before a slow copy of it is copied again", () => {
  const uploads = join(root, "site", "uploads");
  mkdirSync(uploads);
  mkdirSync(join(root, "stage"));
  writeFileSync(join(uploads, "video"), "before");
  const copied: CopiedFiles = new Map();
  const start = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => start + (existsSync(join(root, "stage", "uploads", "video")) ? 5000 : 0));
  try {
    withDirNoFollow(uploads, (from) => withDirNoFollow(join(root, "stage"), (into) => copyTreeNoFollow(from, into, "uploads", copied)));
  } finally { clock.mockRestore(); }
  expect([...copied.keys()]).toEqual([]);
});

test("what disappears while a second copy runs leaves that copy too", async () => {
  const uploads = join(root, "site", "uploads");
  mkdirSync(uploads);
  mkdirSync(join(root, "stage"));
  for (const name of ["a", "b"]) writeFileSync(join(uploads, name), name);
  await Bun.sleep(1100);
  const copied: CopiedFiles = new Map();
  const copy = () => withDirNoFollow(uploads, (from) => withDirNoFollow(join(root, "stage"), (into) => copyTreeNoFollow(from, into, "uploads", copied)));
  copy();
  // The first file looked up takes the other one with it.
  copied.get = (place) => {
    rmSync(join(uploads, place === "/a" ? "b" : "a"), { force: true });
    return Map.prototype.get.call(copied, place);
  };
  copy();
  expect(readdirSync(uploads)).toHaveLength(1);
  expect(readdirSync(join(root, "stage", "uploads"))).toEqual(readdirSync(uploads));
});
