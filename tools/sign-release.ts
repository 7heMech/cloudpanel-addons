import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE_KEYS } from "../lib/release-keys";
import { RELEASE_NAMESPACE, SIGNATURE_ASSET, releaseMessage, verifyReleaseSignature } from "../lib/release-signature";
import { VERSION_TAG_RE } from "../lib/semver";

const [dir, tag, ...rest] = process.argv.slice(2);
const keyFlag = rest.find((arg) => arg.startsWith("--key="))?.slice("--key=".length);
if (!dir || !tag || rest.some((arg) => arg !== `--key=${keyFlag}`)) {
  console.error("usage: bun tools/sign-release.ts DIR TAG [--key=PUBLIC_KEY_FILE]");
  process.exit(2);
}
if (!VERSION_TAG_RE.test(tag)) throw new Error(`'${tag}' is not a release tag`);
const sumsPath = join(dir, "SHA256SUMS");
if (!existsSync(sumsPath)) throw new Error(`${sumsPath} not found`);

const scratch = mkdtempSync(join(tmpdir(), "sign-release-"));
try {
  let keyFile = keyFlag;
  if (!keyFile) {
    if (!RELEASE_KEYS[0]) throw new Error("lib/release-keys.ts lists no key; pass --key=PUBLIC_KEY_FILE");
    keyFile = join(scratch, "release.pub");
    writeFileSync(keyFile, `${RELEASE_KEYS[0]}\n`);
  }
  const sums = readFileSync(sumsPath);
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
