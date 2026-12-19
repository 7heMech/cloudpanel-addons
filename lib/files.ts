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

/** Reads a top-level scalar field from a JSON file, falling back to line scan for partial files. */
export function readFlatJsonField(file: string, field: string): string {
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return "";
  }
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.hasOwn(parsed, field)) {
      const value = parsed[field];
      return value === null || value === undefined ? "" : String(value);
    }
  } catch { /* fall back to line scan */ }
  const token = `"${field}"`;
  for (const line of content.split("\n")) {
    const at = line.indexOf(token);
    if (at === -1) continue;
    const colon = line.indexOf(":", at + token.length);
    if (colon === -1) continue;
    const rest = line.slice(colon + 1).trimStart();
    const quoted = rest.startsWith("\"");
    const body = quoted ? rest.slice(1) : rest;
    const end = body.search(quoted ? /"/ : /[,}\n]/);
    return end === -1 ? body : body.slice(0, end);
  }
  return "";
}

/** Generates a strong site/admin password satisfying CloudPanel and Instatic complexity rules. */
export function randomSitePassword(): string {
  return `Aa1${randomBytes(24).toString("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}!`;
}
