import { digestOf } from "../lib/baseline";
import { errorMessage } from "../lib/errors";
import { existsSync, readFileSync } from "node:fs";
import { bundleFromJSON } from "@sigstore/bundle";
import type { TrustedRoot } from "@sigstore/protobuf-specs";
import { getTrustedRoot } from "@sigstore/tuf";
import { Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { CLOUDPANEL_RANGE_ASSET } from "../lib/cloudpanel-version";
import { CLI_ARTIFACT, packedName, RELEASE_FALLBACK, REPO, SIGSTORE_DIR } from "../lib/paths";
import { RELEASE_KEYS } from "../lib/release-keys";
import { SIGNATURE_ASSET, releaseMessage, verifyReleaseSignature } from "../lib/release-signature";
import { VERSION_TAG_RE, isPrerelease, newestRelease } from "../lib/semver";
import { fatal, log, type OnProgress } from "../lib/log";

const API = "https://api.github.com";
const BUNDLES_ASSET = "attestations.jsonl";
const SUMS_ASSET = "SHA256SUMS";
/** How long GitHub may take to begin an answer before RELEASE_FALLBACK is used. */
const GITHUB_ANSWER_MS = 15_000;
/** The Worker stores a file it does not have yet before it begins to answer. */
const FALLBACK_ANSWER_MS = 60_000;
const FALLBACK_HOST = new URL(RELEASE_FALLBACK).host;

interface ResolvedRelease {
  tag: string;
  /** From RELEASE_FALLBACK these are the files a release can have; one it lacks answers 404. */
  assets: Map<string, string>;
  /** GitHub did not answer once, so the rest of this release comes from RELEASE_FALLBACK. */
  fallback?: boolean;
  /** Every file asked for, so each is downloaded once however many checks read it. */
  files?: Map<string, Promise<Download>>;
}

const PROGRESS_EVERY_MS = 1000;

const byteUnit = (bytes: number): { scale: number; unit: string; digits: number } =>
  bytes < 1_000 ? { scale: 1, unit: "B", digits: 0 }
  : bytes < 1_000_000 ? { scale: 1_000, unit: "KB", digits: 1 }
  : { scale: 1_000_000, unit: "MB", digits: 1 };

export function formatBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  const { scale, unit, digits } = byteUnit(safe);
  return `${(safe / scale).toFixed(digits)} ${unit}`;
}

function formatByteProgress(received: number, total: number): string {
  if (!total) return formatBytes(received);
  const { scale, unit, digits } = byteUnit(total);
  return `${(received / scale).toFixed(digits)} of ${(total / scale).toFixed(digits)} ${unit}`;
}

const GITHUB_DOWNLOAD = `https://github.com/${REPO}/releases/download/`;

/** Rate limited or failing, as opposed to an answer such as 404. */
const unanswered = (status: number) => status === 403 || status === 429 || status >= 500;

async function get(url: string, answerMs = FALLBACK_ANSWER_MS): Promise<Response | null> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), answerMs);
  try {
    return await fetch(url, {
      redirect: "follow",
      headers: { "User-Agent": "clp-addons" },
      signal: AbortSignal.any([late.signal, AbortSignal.timeout(300_000)]),
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type Transfer = { bytes: Buffer } | { status: number; statusText: string } | null;
interface Download { url: string; result: Transfer }

/** null when the connection failed, before or during the body. */
async function transfer(url: string, onProgress?: OnProgress, answerMs?: number): Promise<Transfer> {
  const response = await get(url, answerMs);
  if (!response) return null;
  if (!response.ok) return { status: response.status, statusText: response.statusText };
  try {
    if (!onProgress || !response.body) return { bytes: Buffer.from(await response.arrayBuffer()) };
    const parsedLength = Number(response.headers.get("content-length"));
    const total = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : 0;
    const chunks: Uint8Array[] = [];
    let received = 0;
    let shownAt = Date.now();
    for await (const chunk of response.body) {
      chunks.push(chunk);
      received += chunk.length;
      if (Date.now() - shownAt >= PROGRESS_EVERY_MS) {
        shownAt = Date.now();
        onProgress(formatByteProgress(received, total), false);
      }
    }
    return { bytes: Buffer.concat(chunks) };
  } catch {
    return null;
  }
}

function sayFallback(): void {
  log.step(`GitHub did not answer, so this comes from ${FALLBACK_HOST}`);
}

/** Never rejects, so files can be started side by side and read later. */
function start(rel: ResolvedRelease, name: string, onProgress?: OnProgress): Promise<Download> {
  const files = rel.files ??= new Map();
  let file = files.get(name);
  if (!file) files.set(name, file = download(rel, rel.assets.get(name)!, onProgress));
  return file;
}

async function download(rel: ResolvedRelease, asset: string, onProgress?: OnProgress): Promise<Download> {
  if (asset.startsWith(GITHUB_DOWNLOAD) && !rel.fallback) {
    const result = await transfer(asset, onProgress, GITHUB_ANSWER_MS);
    if (result && !("status" in result && unanswered(result.status))) return { url: asset, result };
    if (!rel.fallback) sayFallback();
    rel.fallback = true;
  }
  const url = asset.replace(GITHUB_DOWNLOAD, `${RELEASE_FALLBACK}/`);
  return { url, result: await transfer(url, onProgress) };
}

/** null when the release does not have the file. */
async function read(rel: ResolvedRelease, name: string): Promise<Buffer | null> {
  if (!rel.assets.has(name)) return null;
  const { url, result } = await start(rel, name);
  if (!result) fatal(`could not download ${name}: no answer from ${url}`);
  if ("bytes" in result) return result.bytes;
  if (result.status === 404 && url.startsWith(RELEASE_FALLBACK)) return null;
  fatal(`could not download ${name}: ${result.status} ${result.statusText} for ${url}`);
}

/** null when GitHub cannot answer: unreachable, as from an IPv6-only server, rate limited, or failing. */
async function github(path: string): Promise<unknown | null> {
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "clp-addons",
      },
      signal: AbortSignal.timeout(GITHUB_ANSWER_MS),
    });
  } catch {
    return null;
  }
  if (unanswered(response.status)) return null;
  if (!response.ok) fatal(`GitHub API ${path} returned ${response.status} ${response.statusText}`);
  try {
    return await response.json();
  } catch {
    return null;
  }
}

interface GithubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string; browser_download_url: string }[];
}

async function githubRelease(requested: string | undefined, allowPrerelease: boolean): Promise<GithubRelease | null> {
  if (requested) return (await github(`/repos/${REPO}/releases/tags/${requested}`)) as GithubRelease | null;
  if (!allowPrerelease) return (await github(`/repos/${REPO}/releases/latest`)) as GithubRelease | null;
  const releases = (await github(`/repos/${REPO}/releases?per_page=100`)) as GithubRelease[] | null;
  if (!releases) return null;
  const newest = newestRelease(releases);
  if (!newest) fatal("GitHub lists no published release");
  return newest;
}

/** The release as RELEASE_FALLBACK serves it, with the files this server could ask for. */
async function fallbackRelease(requested: string | undefined, allowPrerelease: boolean): Promise<GithubRelease> {
  let tag = requested;
  if (!tag) {
    const response = await get(`${RELEASE_FALLBACK}/latest${allowPrerelease ? "?channel=prerelease" : ""}`);
    if (!response) fatal(`could not reach github.com or ${FALLBACK_HOST}; check this server's internet connection, then try again`);
    if (!response.ok) fatal(`GitHub did not answer, and ${RELEASE_FALLBACK}/latest returned ${response.status}; try again later`);
    tag = (await response.text()).trim();
    if (!VERSION_TAG_RE.test(tag)) fatal(`${RELEASE_FALLBACK}/latest did not name a release`);
  }
  const names = [SUMS_ASSET, BUNDLES_ASSET, SIGNATURE_ASSET, CLOUDPANEL_RANGE_ASSET, packedName(CLI_ARTIFACT), CLI_ARTIFACT];
  return {
    tag_name: tag,
    draft: false,
    prerelease: isPrerelease(tag),
    assets: names.map((name) => ({ name, browser_download_url: `${RELEASE_FALLBACK}/${tag}/${name}` })),
  };
}

/** GitHub first, so its download counts stay whole; RELEASE_FALLBACK only when GitHub cannot answer. */
export async function resolveRelease(requested?: string, allowPrerelease = false): Promise<ResolvedRelease> {
  if (requested === "latest") requested = undefined;
  if (requested && !VERSION_TAG_RE.test(requested)) fatal(`'${requested}' is not a release tag; expected something like v1.0.0`);
  let release = await githubRelease(requested, allowPrerelease);
  if (!release) {
    sayFallback();
    release = await fallbackRelease(requested, allowPrerelease);
  }
  if (release.draft) fatal(`release ${release.tag_name} is a draft`);
  if (!VERSION_TAG_RE.test(release.tag_name)) fatal(`release tag ${release.tag_name} is invalid`);
  if (requested && requested !== "latest" && release.tag_name !== requested) {
    fatal(`asked for ${requested} but the release data is for ${release.tag_name}`);
  }
  if ((isPrerelease(release.tag_name) || release.prerelease) && !allowPrerelease) {
    fatal(`release ${release.tag_name} is a prerelease; pass --allow-prerelease to install it`);
  }
  const assets = new Map(release.assets.map((asset) => [asset.name, asset.browser_download_url]));
  if (!assets.has(SUMS_ASSET)) fatal(`release ${release.tag_name} has no ${SUMS_ASSET} asset`);
  return { tag: release.tag_name, assets };
}

function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/);
    if (match) sums.set(match[2]!, match[1]!);
  }
  return sums;
}

export interface FetchedArtifact {
  name: string;
  bytes: Buffer;
}

async function readSums(rel: ResolvedRelease): Promise<Map<string, string>> {
  const bytes = await read(rel, SUMS_ASSET);
  if (!bytes) fatal(`release ${rel.tag} was not found on ${FALLBACK_HOST}`);
  return parseSums(bytes.toString("utf-8"));
}

/** `names` of the release, each matching its SHA256SUMS line. */
export async function fetchVerified(rel: ResolvedRelease, names: string[]): Promise<FetchedArtifact[]> {
  for (const name of [SUMS_ASSET, ...names]) if (!rel.assets.has(name)) fatal(`release ${rel.tag} has no asset named ${name}`);
  for (const name of [SUMS_ASSET, ...names]) void start(rel, name);
  const sums = await readSums(rel);
  const artifacts: FetchedArtifact[] = [];
  for (const name of names) {
    const expected = sums.get(name);
    if (!expected) fatal(`${SUMS_ASSET} for ${rel.tag} does not list ${name}`);
    const bytes = await read(rel, name);
    if (!bytes) fatal(`release ${rel.tag} has no asset named ${name}`);
    if (digestOf(bytes) !== expected) {
      fatal(`checksum mismatch for ${name}: the download is damaged or was changed\n  expected ${expected}\n  actual   ${digestOf(bytes)}`);
    }
    artifacts.push({ name, bytes });
  }
  return artifacts;
}

/**
 * `names` ready to install, and the release's CloudPanel range if it states
 * one. The files and Sigstore's keys arrive side by side, but nothing is
 * returned before every checksum and the provenance of every file hold.
 */
export async function fetchRelease(
  rel: ResolvedRelease,
  names: string[],
  options: { skipAttestation?: boolean; onProgress?: OnProgress; trustedRoot?: () => Promise<TrustedRoot> } = {},
): Promise<{ artifacts: FetchedArtifact[]; range: string | null }> {
  const { skipAttestation = false, onProgress = log.progress, trustedRoot = sigstoreTrustedRoot } = options;
  onProgress(`Downloading ${rel.tag}`, false);
  const smallest = (name: string) => rel.assets.has(packedName(name)) ? packedName(name) : name;
  const startBinaries = () => {
    for (const name of names) if (rel.assets.has(smallest(name))) void start(rel, smallest(name), (progress) => onProgress(`Downloading ${progress}`, false));
  };
  startBinaries();
  for (const name of [SUMS_ASSET, CLOUDPANEL_RANGE_ASSET, ...skipAttestation ? [] : [BUNDLES_ASSET]]) if (rel.assets.has(name)) void start(rel, name);
  const keys = skipAttestation ? null : trustedRoot();
  keys?.catch(() => {});

  const sums = await readSums(rel);
  // The Worker's list is a guess: a release older than the packed binary or the range has neither.
  for (const name of [CLOUDPANEL_RANGE_ASSET, ...names.map(packedName)]) {
    if (!sums.has(name) && rel.assets.get(name)?.startsWith(RELEASE_FALLBACK)) rel.assets.delete(name);
  }
  startBinaries();
  const range = rel.assets.has(CLOUDPANEL_RANGE_ASSET) ? [CLOUDPANEL_RANGE_ASSET] : [];
  const fetched = await fetchVerified(rel, [...range, ...names.map(smallest)]);
  onProgress(`Downloaded ${rel.tag} (${formatBytes(fetched.reduce((total, { bytes }) => total + bytes.length, 0))})`, true);
  await verifyAttestation(rel, fetched, skipAttestation, () => keys!);
  // Tens of MB nothing reads again.
  rel.files = undefined;
  return {
    artifacts: unpackArtifacts(rel, fetched, names, sums),
    range: range.length ? fetched[0]!.bytes.toString("utf-8") : null,
  };
}

/**
 * What `gh attestation verify --repo --signer-workflow` checks: a SLSA
 * provenance statement for these bytes, signed in Sigstore's public log by a
 * certificate GitHub Actions issued to this repository's release workflow for
 * this release's own tag, so an attestation of another tag does not vouch for
 * it. The source repository is checked apart from the workflow because a
 * reusable workflow signs for whichever repository calls it.
 */
export const provenancePolicy = (tag: string) => ({
  subjectAlternativeName: new RegExp(`^https://github\\.com/${RegExp.escape(REPO)}/\\.github/workflows/release\\.yml@refs/tags/${RegExp.escape(tag)}$`),
  extensions: { issuer: "https://token.actions.githubusercontent.com" },
  oids: [{ oid: { id: [1, 3, 6, 1, 4, 1, 57264, 1, 12] }, value: derUtf8(`https://github.com/${REPO}`) }],
});

function derUtf8(text: string): Buffer {
  const bytes = Buffer.from(text, "utf-8");
  return Buffer.concat([Buffer.from([0x0c, bytes.length]), bytes]);
}

interface Statement {
  predicateType?: string;
  subject?: { name?: string; digest?: { sha256?: string } }[];
}

function statementOf(bundle: { dsseEnvelope?: { payload?: string } }): Statement | null {
  try {
    return JSON.parse(Buffer.from(bundle.dsseEnvelope?.payload ?? "", "base64").toString("utf-8")) as Statement;
  } catch {
    return null;
  }
}

/** Sigstore's current keys, refreshed through its TUF repository into a root-only cache. */
function sigstoreTrustedRoot(): Promise<TrustedRoot> {
  return getTrustedRoot({ cachePath: SIGSTORE_DIR });
}

/**
 * Either trust root vouches for a release: GitHub's attestation first, and the
 * offline release key's signature over SHA256SUMS when GitHub offers none for
 * these bytes. An attestation that names these bytes but does not verify stays
 * fatal and does not fall through to the signature.
 */
export async function verifyAttestation(
  rel: ResolvedRelease,
  artifacts: FetchedArtifact[],
  skip: boolean,
  trustedRoot: () => Promise<TrustedRoot> = sigstoreTrustedRoot,
  releaseKeys: readonly string[] = RELEASE_KEYS,
): Promise<void> {
  if (skip) {
    log.warn("Skipped checking who built this release, as asked; checksums alone cannot detect a swapped file");
    return;
  }
  const unavailable = await verifyProvenance(rel, artifacts, trustedRoot);
  if (unavailable === null) return;
  const signature = await read(rel, SIGNATURE_ASSET);
  if (!signature) fatal(unavailable);
  log.step(`${unavailable}; checking the release signature instead`);
  const sums = await read(rel, SUMS_ASSET);
  if (!sums) fatal(`release ${rel.tag} has no ${SUMS_ASSET} asset`);
  try {
    verifyReleaseSignature(signature.toString("utf-8"), releaseMessage(rel.tag, sums), releaseKeys);
  } catch (error) {
    fatal(`${unavailable}\n  ${SIGNATURE_ASSET} does not verify: ${errorMessage(error)}`);
  }
  const listed = parseSums(sums.toString("utf-8"));
  for (const artifact of artifacts) {
    const expected = listed.get(artifact.name);
    if (!expected) fatal(`signed SHA256SUMS for ${rel.tag} does not list ${artifact.name}`);
    if (digestOf(artifact.bytes) !== expected) fatal(`${artifact.name} does not match the signed SHA256SUMS for ${rel.tag}`);
  }
  log.ok("Checked: it carries the project's own release signature");
}

/** Resolves to null once every artifact is attested, or to why the attestation cannot decide. */
async function verifyProvenance(
  rel: ResolvedRelease,
  artifacts: FetchedArtifact[],
  trustedRoot: () => Promise<TrustedRoot>,
): Promise<string | null> {
  const attestations = await read(rel, BUNDLES_ASSET);
  if (!attestations) return `release ${rel.tag} has no ${BUNDLES_ASSET} asset`;
  const lines = attestations.toString("utf-8").split("\n").filter((line) => line.trim());
  let bundles: { dsseEnvelope?: { payload?: string } }[];
  try {
    bundles = lines.map((line) => JSON.parse(line));
  } catch {
    fatal(`${BUNDLES_ASSET} in release ${rel.tag} is not valid JSON lines`);
  }
  let verifier: Verifier;
  try {
    verifier = new Verifier(toTrustMaterial(await trustedRoot()));
  } catch (error) {
    return `could not load Sigstore's trusted keys: ${errorMessage(error)}`;
  }

  // One attestation names every file of a release.
  const verifiedBundles = new Set<object>();
  for (const artifact of artifacts) {
    const digest = digestOf(artifact.bytes);
    const candidates = bundles.filter((candidate) => {
      const statement = statementOf(candidate);
      return statement?.predicateType === "https://slsa.dev/provenance/v1" &&
        statement.subject?.some((subject) => subject.name === artifact.name && subject.digest?.sha256 === digest);
    });
    if (!candidates.length) return `provenance verification failed for ${artifact.name}: no attestation names these bytes under this name`;
    let failure = "";
    const verified = candidates.some((bundle) => {
      if (verifiedBundles.has(bundle)) return true;
      try {
        verifier.verify(toSignedEntity(bundleFromJSON(bundle)), provenancePolicy(rel.tag));
        verifiedBundles.add(bundle);
        return true;
      } catch (error) {
        failure = errorMessage(error);
        return false;
      }
    });
    if (!verified) fatal(`provenance verification failed for ${artifact.name}: ${failure}`);
  }
  log.ok("Checked: it is the release GitHub built");
  return null;
}

/** `names` out of verified `artifacts`; one that came gzipped is checked against the plain file's own SHA256SUMS line. */
export function unpackArtifacts(rel: ResolvedRelease, artifacts: FetchedArtifact[], names: string[], sums: Map<string, string>): FetchedArtifact[] {
  return names.map((name) => {
    const plain = artifacts.find((artifact) => artifact.name === name);
    if (plain) return plain;
    const packed = artifacts.find((artifact) => artifact.name === packedName(name));
    if (!packed) fatal(`release ${rel.tag} did not contain ${name}`);
    let bytes: Buffer;
    try {
      const plain = Bun.gunzipSync(packed.bytes as Uint8Array<ArrayBuffer>);
      bytes = Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength);
    } catch (error) {
      fatal(`could not unpack ${packed.name}: ${errorMessage(error)}`);
    }
    if (digestOf(bytes) !== sums.get(name)) fatal(`checksum mismatch for ${name} unpacked from ${packed.name}`);
    return { name, bytes };
  });
}

export function loadLocal(dir: string, names: string[]): FetchedArtifact[] {
  const sumsPath = `${dir}/SHA256SUMS`;
  if (!existsSync(sumsPath)) fatal(`${sumsPath} not found`);
  const sums = parseSums(readFileSync(sumsPath, "utf-8"));
  const artifacts: FetchedArtifact[] = [];
  for (const name of names) {
    const path = `${dir}/${name}`;
    if (!existsSync(path)) fatal(`${path} not found`);
    const bytes = readFileSync(path);
    const expected = sums.get(name);
    if (!expected) fatal(`${sumsPath} does not list ${name}`);
    if (digestOf(bytes) !== expected) fatal(`checksum mismatch for ${name}`);
    artifacts.push({ name, bytes });
  }
  log.warn("installing from a local build; provenance was verified by the caller");
  return artifacts;
}

