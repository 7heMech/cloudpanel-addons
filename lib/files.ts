import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, lstatSync, readFileSync, statSync } from "node:fs";

export function readable(path: string): boolean {
  try {
    accessSync(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function isDirectory(path: string, noFollow = false): boolean {
  try {
    const stat = noFollow ? lstatSync(path) : statSync(path);
    return stat.isDirectory() && (!noFollow || !stat.isSymbolicLink());
  } catch {
    return false;
  }
}

export function isRegularFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Reads a top-level primitive field from a JSON file as text, returning "" for missing or non-scalar values. */
export function readFlatJsonField(file: string, field: string): string {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, field)) return "";
    const value = (parsed as Record<string, unknown>)[field];
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "";
  } catch {
    return "";
  }
}

/** Generates a strong site/admin password satisfying CloudPanel and Instatic complexity rules. */
export function randomSitePassword(): string {
  return `Aa1${randomBytes(24).toString("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}!`;
}
