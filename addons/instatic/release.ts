/**
 * Instatic's own server builds, one copy per version for every site that runs
 * it. See "Versions on this server" in docs/decisions/instatic.md.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { failAction } from "../../lib/action";
import { commandOutput, runCommand } from "../../lib/command";
import { diskShortage } from "../../lib/disk-space";
import { withFileLock } from "../../lib/file-lock";
import { isRegularFile } from "../../lib/files";
import { isActiveJobState, jobDir, jobGet, listJobIds } from "../../lib/job-store";
import { instanceDir, instanceDomains, readMeta, type InstaticActionPaths } from "./instance";

const DOWNLOADS = "https://github.com/CoreBunch/Instatic/releases/download";
/** The archive and what it unpacks to, with room for a version twice the size. */
const RELEASE_BYTES = 400 * 1024 * 1024;
/** One just downloaded for a site is in no record until that site serves. */
const UNUSED_MS = 24 * 60 * 60 * 1000;

export const SERVER = "instatic-server";

export function releasePath(tag: string, paths: InstaticActionPaths): string {
  return join(paths.releaseDir, tag);
}

function complete(dir: string): boolean {
  return isRegularFile(join(dir, SERVER)) && isRegularFile(join(dir, "dist", "index.html"));
}

function storeLock<T>(paths: InstaticActionPaths, body: () => Promise<T>): Promise<T> {
  return withFileLock(join(paths.lockDir, "instatic-releases.lock"), 300, "another Instatic version is still being downloaded", body);
}

async function download(url: string, file: string): Promise<void> {
  const curl = Bun.spawn(["curl", "-fsSL", "--retry", "2", "--connect-timeout", "15", "--max-time", "240", "-o", file, url], {
    stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  const said = (await new Response(curl.stderr).text()).trim();
  if (await curl.exited !== 0) failAction(`could not download ${url}: ${said.split("\n").at(-1) || "curl failed"}`);
}

/** The digest `list`, in sha256sum's format, has for `name`. */
export function listedDigest(list: string, name: string): string | null {
  const found = list.split("\n").flatMap((line) => {
    const [, digest, file] = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim()) ?? [];
    return digest && file === name ? [digest] : [];
  });
  return found.length === 1 ? found[0]! : null;
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk);
  return hash.digest("hex");
}

/** Downloads, checks and unpacks version `tag` unless it is here. Returns its directory. */
export async function ensureRelease(tag: string, paths: InstaticActionPaths, step: (text: string) => void = () => {}, from = DOWNLOADS): Promise<string> {
  const target = releasePath(tag, paths);
  return storeLock(paths, async () => {
    if (complete(target)) {
      utimesSync(target, new Date(), new Date());
      return target;
    }
    step(`downloading ${tag}`);
    for (const dir of [dirname(paths.releaseDir), paths.releaseDir]) {
      if (existsSync(dir)) continue;
      mkdirSync(dir, { recursive: true });
      // Whatever root's umask is: every site's account passes through here.
      chmodSync(dir, 0o755);
    }
    const shortage = diskShortage([{ path: paths.releaseDir, bytes: RELEASE_BYTES }]);
    if (shortage) failAction(shortage);
    const stage = mkdtempSync(join(paths.releaseDir, ".download-"));
    try {
      const name = `instatic-server-${tag}-linux-${process.arch}`;
      const archive = join(stage, `${name}.tar.gz`);
      const sums = join(stage, "checksums.txt");
      await download(`${from}/v${tag}/instatic-server-${tag}-checksums.txt`, sums);
      const expected = listedDigest(readFileSync(sums, "utf8"), `${name}.tar.gz`);
      if (!expected) failAction(`Instatic ${tag} lists no checksum for ${name}.tar.gz`);
      await download(`${from}/v${tag}/${name}.tar.gz`, archive);
      if (await sha256(archive) !== expected) failAction(`the download of Instatic ${tag} does not match its checksum; nothing was changed`);
      const unpacked = join(stage, "release");
      mkdirSync(unpacked, { mode: 0o755 });
      const tar = runCommand("tar", ["-xzf", archive, "-C", unpacked, "--strip-components=1", "--no-same-owner"]);
      if (!tar.ok) failAction(`could not unpack Instatic ${tag}: ${commandOutput(tar, 1)}`);
      if (!complete(unpacked)) failAction(`Instatic ${tag}'s download has no server in it`);
      // Whatever root's umask is, every site's account has to read it and only root may change it.
      const mode = runCommand("chmod", ["-R", "u=rwX,go=rX", unpacked]);
      if (!mode.ok) failAction(`could not set the permissions of Instatic ${tag}: ${commandOutput(mode, 1)}`);
      chmodSync(join(unpacked, SERVER), 0o755);
      rmSync(target, { recursive: true, force: true });
      renameSync(unpacked, target);
      utimesSync(target, new Date(), new Date());
      return target;
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });
}

/** What the sites' units start, which is not what a site's record says while a change of it is not over. */
function unitVersions(paths: InstaticActionPaths): string[] {
  if (!existsSync(paths.systemdDir)) return [];
  return readdirSync(paths.systemdDir).filter((name) => /^clp-instatic@.+\.service$/.test(name)).flatMap((name) => {
    const [, version] = new RegExp(`^ExecStart=.*/([^/]+)/${SERVER}$`, "m").exec(readFileSync(join(paths.systemdDir, name), "utf8")) ?? [];
    return version ? [version] : [];
  });
}

/** Removes the versions no site runs and no job is about to, and what a killed download left. Returns the versions. */
export async function pruneReleases(paths: InstaticActionPaths, now = Date.now()): Promise<string[]> {
  if (!existsSync(paths.releaseDir)) return [];
  return storeLock(paths, async () => {
    const used = new Set([...instanceDomains(paths, "systemd").map((domain) => readMeta("tag", join(instanceDir(domain, paths), "meta.json"))), ...unitVersions(paths)]);
    for (const id of listJobIds(paths.jobsDir)) {
      const dir = jobDir(paths.jobsDir, id);
      if (isActiveJobState(jobGet(dir, "state"))) for (const field of ["tag", "fromTag"]) used.add(jobGet(dir, field));
    }
    const removed: string[] = [];
    for (const name of readdirSync(paths.releaseDir)) {
      const path = join(paths.releaseDir, name);
      if (!lstatSync(path).isDirectory() || used.has(name) || now - statSync(path).mtimeMs < UNUSED_MS) continue;
      if (!/^\d+\.\d+\.\d+$/.test(name) && !name.startsWith(".download-")) continue;
      rmSync(path, { recursive: true, force: true });
      if (!name.startsWith(".")) removed.push(name);
    }
    return removed;
  });
}
