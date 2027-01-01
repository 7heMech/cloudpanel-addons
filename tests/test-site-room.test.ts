import { expect, test } from "bun:test";
import { diskShortage } from "../lib/disk-space";
import { failureOf, roomShortage, STORAGE_FULL } from "../lib/site-room";

const MB = 1024 ** 2;

test("something that cannot fit into a site's storage is refused before it begins", () => {
  const room = (left: number | null) => () => left;
  expect(roomShortage("shop", 50 * MB, room(null))).toBe("");
  expect(roomShortage("shop", 50 * MB, room(50 * MB))).toBe("");
  expect(roomShortage("shop", 2048 * MB, room(300 * MB))).toContain("it needs about 2.0 GB, and has 0.3 GB");
  expect(roomShortage("shop", 50 * MB, room(40 * MB))).toContain("it needs about 50 MB, and has 40 MB");
  expect(roomShortage("shop", 50 * MB, room(4096))).toBe(STORAGE_FULL);
  // A deployment that frees space goes through in a full site.
  expect(roomShortage("shop", -MB, room(0))).toBe("");
  // An account that is not there has no limit to tell.
  expect(roomShortage("no-such-user", 50 * MB)).toBe("");
});

test("a failed write names the full storage, and only then", () => {
  expect(failureOf("copying failed", "shop", () => 0)).toBe(`copying failed: ${STORAGE_FULL}`);
  for (const left of [null, 30 * MB]) expect(failureOf("copying failed", "shop", () => left)).toBe("copying failed");
});

test("a copy has to fit the disk and its site's storage", () => {
  const df = () => ({ ok: true, exitCode: 0, stdout: `x\n${1000 * 1024 * MB} ${900 * 1024 * MB} /dev/sda1 /\n`, stderr: "" });
  const needs = [{ path: "/home", bytes: 30 * MB, user: "shop" }, { path: "/var", bytes: 90 * MB }];
  expect(diskShortage(needs, df, () => 40 * MB)).toBe("");
  expect(diskShortage(needs, df, () => 20 * MB)).toContain("not enough storage left for the site");
  expect(diskShortage(needs, df, () => null)).toBe("");
});
