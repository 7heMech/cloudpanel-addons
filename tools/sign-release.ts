import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { RELEASE_KEYS } from "../lib/release-keys";
import { RELEASE_NAMESPACE, SIGNATURE_ASSET, releaseMessage, verifyReleaseSignature } from "../lib/release-signature";
import { VERSION_TAG_RE } from "../lib/semver";

export interface SumEntry {
  name: string;
  digest: string;
}

/** Throws unless every line of SHA256SUMS names a distinct file in `dir` with the digest listed. */
export function checkSums(dir: string, sums: string): SumEntry[] {
  const entries: SumEntry[] = [];
  const seen = new Set<string>();
  for (const line of sums.split("\n")) {
    if (!line.trim()) continue;
    const match = line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/);
    if (!match) throw new Error(`SHA256SUMS has a line this tool cannot read: ${line}`);
    const [, digest, name] = match as unknown as [string, string, string];
    if (seen.has(name)) throw new Error(`SHA256SUMS lists ${name} more than once`);
    seen.add(name);
    const path = join(dir, name);
    if (!existsSync(path)) throw new Error(`${name} is listed in SHA256SUMS but missing from ${dir}`);
    const actual = Bun.CryptoHasher.hash("sha256", readFileSync(path), "hex");
    if (actual !== digest) throw new Error(`${name} does not match SHA256SUMS\n  listed ${digest}\n  actual ${actual}`);
    entries.push({ name, digest });
  }
  if (!entries.length) throw new Error("SHA256SUMS lists no files");
  return entries;
}

async function main() {
  const args = process.argv.slice(2);
  const yes = args.includes("--yes");
  const [dir, tag, ...rest] = args.filter((arg) => arg !== "--yes");
  const keyFlag = rest.find((arg) => arg.startsWith("--key="))?.slice("--key=".length);
  if (!dir || !tag || rest.some((arg) => arg !== `--key=${keyFlag}`)) {
    console.error("usage: bun tools/sign-release.ts DIR TAG [--key=PUBLIC_KEY_FILE] [--yes]");
    process.exit(2);
  }
  if (!VERSION_TAG_RE.test(tag)) throw new Error(`'${tag}' is not a release tag`);
  const sumsPath = join(dir, "SHA256SUMS");
  if (!existsSync(sumsPath)) throw new Error(`${sumsPath} not found`);
  const sums = readFileSync(sumsPath);
  const entries = checkSums(dir, sums.toString("utf-8"));

  console.log(`Signing ${tag}; every file below matches SHA256SUMS:`);
  for (const entry of entries) console.log(`  ${entry.digest}  ${entry.name}`);
  if (!yes) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question("Sign these? [y/N] ");
    prompt.close();
    if (!/^y(es)?$/i.test(answer.trim())) throw new Error("not signed");
  }

  const scratch = mkdtempSync(join(tmpdir(), "sign-release-"));
  try {
    let keyFile = keyFlag;
    if (!keyFile) {
      if (!RELEASE_KEYS[0]) throw new Error("lib/release-keys.ts lists no key; pass --key=PUBLIC_KEY_FILE");
      keyFile = join(scratch, "release.pub");
      writeFileSync(keyFile, `${RELEASE_KEYS[0]}\n`);
    }
    const message = releaseMessage(tag, sums);
    const signed = Bun.spawnSync(["ssh-keygen", "-Y", "sign", "-n", RELEASE_NAMESPACE, "-f", keyFile], {
      stdin: message,
      stdout: "pipe",
      stderr: "inherit",
    });
    if (signed.exitCode !== 0) throw new Error(`ssh-keygen exited with ${signed.exitCode}`);
    const signature = signed.stdout.toString("utf-8");
    const keys = keyFlag ? [readFileSync(keyFlag, "utf-8")] : RELEASE_KEYS;
    verifyReleaseSignature(signature, message, keys);
    writeFileSync(join(dir, SIGNATURE_ASSET), signature);
    console.log(`wrote ${join(dir, SIGNATURE_ASSET)} for ${tag}, verified`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
