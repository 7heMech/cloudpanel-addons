import { sha256 } from "../lib/baseline";
import { errorMessage } from "../lib/errors";
import { existsSync, readFileSync } from "node:fs";
import { bundleFromJSON } from "@sigstore/bundle";
import type { TrustedRoot } from "@sigstore/protobuf-specs";
import { getTrustedRoot } from "@sigstore/tuf";
import { Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { RELEASE_FALLBACK, REPO, SIGSTORE_DIR } from "../lib/paths";
import { RELEASE_KEYS } from "../lib/release-keys";
import { SIGNATURE_ASSET, releaseMessage, verifyReleaseSignature } from "../lib/release-signature";
import { VERSION_TAG_RE, isPrerelease, newestRelease } from "../lib/semver";
import { fatal, log, type OnProgress } from "../lib/log";

const API = "https://api.github.com";
const BUNDLES_ASSET = "attestations.jsonl";

interface ResolvedRelease {
  tag: string;
  assets: Map<string, string>;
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
  return `${Math.floor((received / total) * 100)}% (${(received / scale).toFixed(digits)} of ${(total / scale).toFixed(digits)} ${unit})`;
}

const GITHUB_DOWNLOAD = `https://github.com/${REPO}/releases/download/`;

/** Rate limited or failing, as opposed to an answer such as 404. */
const unanswered = (status: number) => status === 403 || status === 429 || status >= 500;

async function get(url: string, method = "GET"): Promise<Response | null> {
  try {
    return await fetch(url, {
      method,
      redirect: "follow",
      headers: { "User-Agent": "clp-addons" },
      signal: AbortSignal.timeout(300_000),
    });
  } catch {
    return null;
  }
}

type Transfer = { bytes: Buffer } | { status: number; statusText: string } | null;

/** null when the connection failed, before or during the body. */
async function transfer(url: string, onProgress?: OnProgress): Promise<Transfer> {
  const response = await get(url);
  if (!response) return null;
  if (!response.ok) return { status: response.status, statusText: response.statusText };
  try {
    if (!onProgress) return { bytes: Buffer.from(await response.arrayBuffer()) };
    if (!response.body) {
      const bytes = Buffer.from(await response.arrayBuffer());
      onProgress(formatByteProgress(bytes.length, bytes.length), true);
      return { bytes };
    }
    const parsedLength = Number(response.headers.get("content-length"));
    const total = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : 0;
    const progress = (received: number) => formatByteProgress(received, total);
    const chunks: Uint8Array[] = [];
    let received = 0;
    let shownAt = Date.now();
    for await (const chunk of response.body) {
      chunks.push(chunk);
      received += chunk.length;
      if (Date.now() - shownAt >= PROGRESS_EVERY_MS) {
        shownAt = Date.now();
        onProgress(progress(received), false);
      }
    }
    onProgress(progress(received), true);
    return { bytes: Buffer.concat(chunks) };
  } catch {
    return null;
  }
}

/** A GitHub release file comes from RELEASE_FALLBACK when GitHub cannot answer. */
async function download(url: string, onProgress?: OnProgress): Promise<Buffer> {
  let result = await transfer(url, onProgress);
  if ((!result || ("status" in result && unanswered(result.status))) && url.startsWith(GITHUB_DOWNLOAD)) {
    const fallback = `${RELEASE_FALLBACK}/${url.slice(GITHUB_DOWNLOAD.length)}`;
    log.warn(`GitHub did not answer; downloading ${fallback}`);
    result = await transfer(fallback, onProgress);
    url = fallback;
  }
  if (!result) fatal(`download failed: could not reach ${url}`);
  if ("status" in result) fatal(`download failed: ${result.status} ${result.statusText} for ${url}`);
  return result.bytes;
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
      signal: AbortSignal.timeout(20_000),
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

/** The release as RELEASE_FALLBACK serves it: its files are the ones SHA256SUMS lists, and the attestations or signature it has. */
async function fallbackRelease(requested: string | undefined, allowPrerelease: boolean): Promise<GithubRelease> {
  let tag = requested;
  if (!tag) {
    const response = await get(`${RELEASE_FALLBACK}/latest${allowPrerelease ? "?channel=prerelease" : ""}`);
    if (!response) fatal(`neither GitHub nor ${RELEASE_FALLBACK} could be reached`);
    if (!response.ok) fatal(`GitHub could not be reached, and ${RELEASE_FALLBACK}/latest returned ${response.status}`);
    tag = (await response.text()).trim();
    if (!VERSION_TAG_RE.test(tag)) fatal(`${RELEASE_FALLBACK}/latest did not name a release`);
  }
  const names = [...parseSums((await download(`${RELEASE_FALLBACK}/${tag}/SHA256SUMS`)).toString("utf-8")).keys()];
  const proofs = await Promise.all([BUNDLES_ASSET, SIGNATURE_ASSET].map(async (name) => (await get(`${RELEASE_FALLBACK}/${tag}/${name}`, "HEAD"))?.ok ? [name] : []));
  return {
    tag_name: tag,
    draft: false,
    prerelease: isPrerelease(tag),
    assets: ["SHA256SUMS", ...proofs.flat(), ...names].map((name) => ({ name, browser_download_url: `${RELEASE_FALLBACK}/${tag}/${name}` })),
  };
}

/** GitHub first, so its download counts stay whole; RELEASE_FALLBACK only when GitHub cannot answer. */
export async function resolveRelease(requested?: string, allowPrerelease = false): Promise<ResolvedRelease> {
  if (requested === "latest") requested = undefined;
  if (requested && !VERSION_TAG_RE.test(requested)) fatal(`'${requested}' is not a release tag; expected something like v1.0.0`);
  let release = await githubRelease(requested, allowPrerelease);
  if (!release) {
    log.warn(`GitHub did not answer; asking ${RELEASE_FALLBACK}`);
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
  if (!assets.has("SHA256SUMS")) fatal(`release ${release.tag_name} has no SHA256SUMS asset`);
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

export interface FetchVerifiedOptions {
  /** Skip download progress and checksum-verified output for small metadata files. */
  quiet?: boolean;
  /** Parsed SHA256SUMS cache reused across calls for the same release. */
  sums?: Map<string, string>;
}

/** `onProgress` reports each download as it starts, about once a second, and once more as it ends. */
export async function fetchVerified(
  rel: ResolvedRelease,
  names: string[],
  onStep = log.step,
  onProgress: OnProgress = log.progress,
  options: FetchVerifiedOptions = {},
): Promise<FetchedArtifact[]> {
  let sums = options.sums;
  if (!sums || sums.size === 0) {
    onStep(`fetching checksums for ${rel.tag}`);
    const fetched = parseSums((await download(rel.assets.get("SHA256SUMS")!)).toString("utf-8"));
    if (sums) {
      for (const [name, digest] of fetched) sums.set(name, digest);
    } else {
      sums = fetched;
    }
  }
  const artifacts: FetchedArtifact[] = [];
  for (const name of names) {
    const url = rel.assets.get(name);
    if (!url) fatal(`release ${rel.tag} has no asset named ${name}`);
    const expected = sums.get(name);
    if (!expected) fatal(`SHA256SUMS for ${rel.tag} does not list ${name}`);
    let bytes: Buffer;
    if (options.quiet) {
      bytes = await download(url);
    } else {
      onProgress(`downloading ${name}`, false);
      bytes = await download(url, (progress, done) => onProgress(`downloading ${name}: ${progress}`, done));
    }
    const actual = sha256(bytes);
    if (actual !== expected) {
      fatal(`checksum mismatch for ${name}\n  expected ${expected}\n  actual   ${actual}`);
    }
    if (!options.quiet) log.ok(`${name} checksum verified`);
    artifacts.push({ name, bytes });
  }
  return artifacts;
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
    log.warn("provenance verification skipped; checksums alone cannot detect substitution");
    return;
  }
  const unavailable = await verifyProvenance(rel, artifacts, trustedRoot);
  if (unavailable === null) return;
  const signatureUrl = rel.assets.get(SIGNATURE_ASSET);
  if (!signatureUrl) fatal(unavailable);
  log.warn(`${unavailable}; trying ${SIGNATURE_ASSET}`);
  const sums = await download(rel.assets.get("SHA256SUMS")!);
  const signature = (await download(signatureUrl)).toString("utf-8");
  try {
    verifyReleaseSignature(signature, releaseMessage(rel.tag, sums), releaseKeys);
  } catch (error) {
    fatal(`${unavailable}\n  ${SIGNATURE_ASSET} does not verify: ${errorMessage(error)}`);
  }
  const listed = parseSums(sums.toString("utf-8"));
  for (const artifact of artifacts) {
    const expected = listed.get(artifact.name);
    if (!expected) fatal(`signed SHA256SUMS for ${rel.tag} does not list ${artifact.name}`);
    if (sha256(artifact.bytes) !== expected) fatal(`${artifact.name} does not match the signed SHA256SUMS for ${rel.tag}`);
    log.ok(`${artifact.name} matches the release signature`);
  }
}

/** Resolves to null once every artifact is attested, or to why the attestation cannot decide. */
async function verifyProvenance(
  rel: ResolvedRelease,
  artifacts: FetchedArtifact[],
  trustedRoot: () => Promise<TrustedRoot>,
): Promise<string | null> {
  const bundlesUrl = rel.assets.get(BUNDLES_ASSET);
  if (!bundlesUrl) return `release ${rel.tag} has no ${BUNDLES_ASSET} asset`;
  const lines = (await download(bundlesUrl)).toString("utf-8").split("\n").filter((line) => line.trim());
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

  const verifiedNames: string[] = [];
  for (const artifact of artifacts) {
    const digest = sha256(artifact.bytes);
    const candidates = bundles.filter((candidate) => {
      const statement = statementOf(candidate);
      return statement?.predicateType === "https://slsa.dev/provenance/v1" &&
        statement.subject?.some((subject) => subject.name === artifact.name && subject.digest?.sha256 === digest);
    });
    if (!candidates.length) return `provenance verification failed for ${artifact.name}: no attestation names these bytes under this name`;
    let failure = "";
    const verified = candidates.some((bundle) => {
      try {
        verifier.verify(toSignedEntity(bundleFromJSON(bundle)), provenancePolicy(rel.tag));
        return true;
      } catch (error) {
        failure = errorMessage(error);
        return false;
      }
    });
    if (!verified) fatal(`provenance verification failed for ${artifact.name}: ${failure}`);
    verifiedNames.push(artifact.name);
  }
  for (const name of verifiedNames) log.ok(`${name} provenance verified`);
  return null;
}

/** The gzipped copy a release may publish beside a file. */
export const packedName = (name: string) => `${name}.gz`;

/** `names` out of verified `artifacts`; one that came gzipped is checked against the plain file's own SHA256SUMS line. */
export function unpackArtifacts(rel: ResolvedRelease, artifacts: FetchedArtifact[], names: string[], sums: Map<string, string>): FetchedArtifact[] {
  return names.map((name) => {
    const plain = artifacts.find((artifact) => artifact.name === name);
    if (plain) return plain;
    const packed = artifacts.find((artifact) => artifact.name === packedName(name));
    if (!packed) fatal(`release ${rel.tag} did not contain ${name}`);
    let bytes: Buffer;
    try {
      bytes = Buffer.from(Bun.gunzipSync(new Uint8Array(packed.bytes)));
    } catch (error) {
      fatal(`could not unpack ${packed.name}: ${errorMessage(error)}`);
    }
    if (sha256(bytes) !== sums.get(name)) fatal(`checksum mismatch for ${name} unpacked from ${packed.name}`);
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
    const actual = sha256(bytes);
    if (actual !== expected) fatal(`checksum mismatch for ${name}`);
    artifacts.push({ name, bytes });
  }
  log.warn("installing from a local build; provenance was verified by the caller");
  return artifacts;
}

