import { writeFileAtomic } from "../lib/atomic-write";
import { sha256 } from "../lib/baseline";
import {
  ARTIFACT_MANIFEST_PATH, AUTH_SERVICE_UNIT, AUTH_SOCKET_UNIT, CLI_ARTIFACT, CLI_BIN, LIBEXEC_DIR,
  MANAGER_UNIT, RECONCILE_SERVICE,
} from "../lib/paths";
import { type FetchedArtifact } from "./release";
import { fatal, log } from "../lib/log";
import { tryRun } from "../lib/command";
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync,
} from "node:fs";
export function artifactNames(): string[] {
  return [CLI_ARTIFACT];
}

function artifactEntry(artifacts: FetchedArtifact[], name: string): FetchedArtifact {
  const found = artifacts.find((item) => item.name === name);
  if (!found) fatal(`release did not contain ${name}`);
  return found;
}

function artifact(artifacts: FetchedArtifact[], name: string): Buffer {
  return artifactEntry(artifacts, name).bytes;
}

function artifactPaths(): Map<string, string> {
  return new Map([[CLI_ARTIFACT, CLI_BIN]]);
}

export function secureRegularFile(path: string, executable = false): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.uid === 0 && (stat.mode & 0o022) === 0 && (!executable || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

export function installedTag(): string | null {
  try {
    const tag = (JSON.parse(readFileSync(ARTIFACT_MANIFEST_PATH, "utf-8")) as { tag?: unknown }).tag;
    return typeof tag === "string" ? tag : null;
  } catch {
    return null;
  }
}

export function currentArtifactsMatch(tag: string): boolean {
  if (!secureRegularFile(ARTIFACT_MANIFEST_PATH)) return false;

  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(ARTIFACT_MANIFEST_PATH, "utf-8"));
  } catch {
    return false;
  }
  if (typeof manifest !== "object" || manifest === null) return false;
  const record = manifest as { version?: unknown; tag?: unknown; artifacts?: unknown };
  if (record.version !== 1 || record.tag !== tag || typeof record.artifacts !== "object" || record.artifacts === null) {
    return false;
  }

  const checksums = record.artifacts as Record<string, unknown>;
  for (const [name, path] of artifactPaths()) {
    const expected = checksums[name];
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected) || !secureRegularFile(path, true)) return false;
    try {
      if (sha256(readFileSync(path)) !== expected) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function rootOwner(): { uid: number; gid: number } | undefined {
  return process.getuid?.() === 0 ? { uid: 0, gid: 0 } : undefined;
}

function writeArtifactManifest(tag: string, artifacts: FetchedArtifact[]): void {
  const checksums: Record<string, string> = {};
  for (const name of artifactPaths().keys()) {
    const entry = artifactEntry(artifacts, name);
    checksums[name] = entry.digest ?? sha256(entry.bytes);
  }
  writeFileAtomic(ARTIFACT_MANIFEST_PATH, JSON.stringify({ version: 1, tag, artifacts: checksums }) + "\n", {
    mode: 0o600,
    owner: rootOwner(),
    createParent: true,
  });
}

const PREVIOUS_BIN = `${LIBEXEC_DIR}/clp-addons.previous`;
const PREVIOUS_MANIFEST = `${LIBEXEC_DIR}/artifacts.previous.json`;

function hardLinkOrCopy(from: string, to: string): void {
  rmSync(to, { force: true });
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}

/**
 * Hard-linked rather than copied: it costs nothing and cannot be a partial
 * file. Restoring the binary without its manifest would leave the box claiming
 * a version it is not running.
 */
export function keepPreviousArtifacts(): void {
  rmSync(PREVIOUS_BIN, { force: true });
  rmSync(PREVIOUS_MANIFEST, { force: true });
  if (!existsSync(CLI_BIN)) return;
  mkdirSync(LIBEXEC_DIR, { recursive: true });
  hardLinkOrCopy(CLI_BIN, PREVIOUS_BIN);
  if (existsSync(ARTIFACT_MANIFEST_PATH)) hardLinkOrCopy(ARTIFACT_MANIFEST_PATH, PREVIOUS_MANIFEST);
}

/**
 * Whether the kept-aside binary is the release its kept-aside manifest names.
 *
 * `null` when there is nothing to compare against. The manifest is rewritten
 * only by the release install path, so a binary put in place by
 * `tools/deploy-stg.ts` or by hand leaves the previous release's manifest
 * beside it and the two legitimately disagree.
 */
function previousArtifactsAgree(): boolean | null {
  if (!secureRegularFile(PREVIOUS_MANIFEST)) return null;
  try {
    const manifest = JSON.parse(readFileSync(PREVIOUS_MANIFEST, "utf-8")) as { artifacts?: Record<string, unknown> };
    const expected = manifest.artifacts?.[CLI_ARTIFACT];
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) return null;
    return sha256(readFileSync(PREVIOUS_BIN)) === expected;
  } catch {
    return null;
  }
}

/**
 * Checked at the moment of use rather than trusted for having been written
 * here: this runs as root and hands the box back a binary to execute. A
 * checksum that disagrees is reported rather than refused -- refusing would
 * leave the box on the binary that just failed, which is worse.
 */
function restorePreviousArtifacts(): boolean {
  if (!secureRegularFile(PREVIOUS_BIN, true)) return false;
  if (previousArtifactsAgree() === false) {
    log.warn(`${PREVIOUS_BIN} does not match the checksum its manifest records; restoring it anyway`);
  }
  const staged = `${CLI_BIN}.rollback`;
  hardLinkOrCopy(PREVIOUS_BIN, staged);
  renameSync(staged, CLI_BIN);
  if (secureRegularFile(PREVIOUS_MANIFEST)) {
    const stagedManifest = `${ARTIFACT_MANIFEST_PATH}.rollback`;
    hardLinkOrCopy(PREVIOUS_MANIFEST, stagedManifest);
    renameSync(stagedManifest, ARTIFACT_MANIFEST_PATH);
  } else {
    rmSync(ARTIFACT_MANIFEST_PATH, { force: true });
  }
  return true;
}

export function replaceArtifacts(artifacts: FetchedArtifact[], tag: string): void {
  writeFileAtomic(CLI_BIN, artifact(artifacts, CLI_ARTIFACT), {
    mode: 0o755,
    owner: rootOwner(),
    createParent: true,
  });
  writeArtifactManifest(tag, artifacts);
}

export function installArtifacts(artifacts: FetchedArtifact[], tag: string): void {
  keepPreviousArtifacts();
  replaceArtifacts(artifacts, tag);
}

/**
 * The parent is the old binary and it outlives the child it handed off to, so
 * it is the only process still able to act when the new one will not start,
 * fails part-way through provisioning, or leaves the services down.
 */
export function rollbackUpdate(previousVersion: string, reason: string, targetVersion?: string): never {
  const label = targetVersion ? `Update to v${targetVersion} failed` : "Update failed";
  // Started by the update or its timer, a repair of the new version waits for
  // this process's lock and would move state forward again under the old one.
  const stopped = tryRun("systemctl", ["stop", RECONCILE_SERVICE]);
  if (!stopped.ok) log.warn(`${RECONCILE_SERVICE} could not be stopped: ${stopped.out}`);
  if (!restorePreviousArtifacts()) {
    fatal(
      `${label}: ${reason}. No usable earlier binary was kept, so the updated binary is still installed. ` +
      `Run 'clp-addons repair' and check 'systemctl status ${MANAGER_UNIT}'.`,
    );
  }
  const restart = tryRun("systemctl", ["restart", AUTH_SOCKET_UNIT, AUTH_SERVICE_UNIT, MANAGER_UNIT]);
  if (!restart.ok) log.err(`Could not restart background services: ${restart.out}`);
  fatal(
    `${label}: ${reason}. Restored v${previousVersion} (previous binary and manifest). ` +
    `Run 'clp-addons repair' to reconcile anything the update already wrote, and check 'journalctl -u ${MANAGER_UNIT}' for details.`,
  );
}
