import { createHash } from "node:crypto";
import { sha256 } from "../lib/baseline";
import { errorMessage } from "../lib/errors";
import { existsSync, readFileSync } from "node:fs";
import { bundleFromJSON } from "@sigstore/bundle";
import type { TrustedRoot } from "@sigstore/protobuf-specs";
import { getTrustedRoot } from "@sigstore/tuf";
import { Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { packedName, RELEASE_FALLBACK, REPO, SIGSTORE_DIR } from "../lib/paths";
import { RELEASE_KEYS } from "../lib/release-keys";
import { SIGNATURE_ASSET, releaseMessage, verifyReleaseSignature } from "../lib/release-signature";
import { VERSION_TAG_RE, isPrerelease, newestRelease } from "../lib/semver";
import { fatal, log, type OnProgress } from "../lib/log";

const API = "https://api.github.com";
const BUNDLES_ASSET = "attestations.jsonl";
const API_TIMEOUT_MS = 8_000;
const HEADER_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 300_000;

export interface ResolvedRelease {
  tag: string;
  assets: Map<string, string>;
}

interface ReleaseSession {
  useFallback: boolean;
  warnedFallback: boolean;
  sumsBytes?: Buffer;
  /** Sums already fetched during fallbackRelease for this fresh ResolvedRelease. */
  fallbackSums?: Map<string, string>;
  bundlesPromise?: Promise<{ bytes: Buffer } | { error: unknown }>;
  rootLoader?: () => Promise<TrustedRoot>;
  rootPromise?: Promise<{ root: TrustedRoot } | { error: string }>;
}

const sessions = new WeakMap<ResolvedRelease, ReleaseSession>();
const sharedSums = new WeakMap<Map<string, string>, Promise<Map<string, string>>>();

function sessionOf(rel: ResolvedRelease): ReleaseSession {
  let session = sessions.get(rel);
  if (!session) {
    session = { useFallback: false, warnedFallback: false };
    sessions.set(rel, session);
  }
  return session;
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

async function get(url: string, method = "GET", signal?: AbortSignal): Promise<Response | null> {
  try {
    return await fetch(url, {
      method,
      redirect: "follow",
      headers: { "User-Agent": "clp-addons" },
      signal: signal ?? AbortSignal.timeout(HEADER_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
}

type Transfer = { bytes: Buffer; digest: string } | { status: number; statusText: string } | null;

type TransferProgress = {
  onStart?: (total: number) => void;
  onTick?: (received: number, total: number) => void;
  onDone?: (received: number) => void;
};

/** null when the connection failed, before or during the body. Hashes chunks as they arrive. */
async function transfer(url: string, progress?: TransferProgress): Promise<Transfer> {
  const ac = new AbortController();
  const headerTimer = setTimeout(() => ac.abort(), HEADER_TIMEOUT_MS);
  const totalTimer = setTimeout(() => ac.abort(), TRANSFER_TIMEOUT_MS);
  try {
    const response = await get(url, "GET", ac.signal);
    clearTimeout(headerTimer);
    if (!response) return null;
    if (!response.ok) return { status: response.status, statusText: response.statusText };
    if (!progress || !response.body) {
      const bytes = Buffer.from(await response.arrayBuffer());
      progress?.onDone?.(bytes.length);
      return { bytes, digest: sha256(bytes) };
    }
    const parsedLength = Number(response.headers.get("content-length"));
    const total = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : 0;
    if (total > 0) progress.onStart?.(total);
    const hash = createHash("sha256");
    const chunks: Uint8Array[] = [];
    let received = 0;
    let shownAt = Date.now();
    for await (const chunk of response.body) {
      hash.update(chunk);
      chunks.push(chunk);
      received += chunk.length;
      if (Date.now() - shownAt >= PROGRESS_EVERY_MS) {
        shownAt = Date.now();
        progress.onTick?.(received, total);
      }
    }
    progress.onDone?.(received);
    return { bytes: Buffer.concat(chunks), digest: hash.digest("hex") };
  } catch {
    return null;
  } finally {
    clearTimeout(headerTimer);
    clearTimeout(totalTimer);
  }
}

function fallbackUrl(url: string): string {
  return `${RELEASE_FALLBACK}/${url.slice(GITHUB_DOWNLOAD.length)}`;
}

/** A GitHub release file comes from RELEASE_FALLBACK when GitHub cannot answer, remembered for the rest of this release. */
async function download(
  url: string,
  progress?: TransferProgress,
  session?: ReleaseSession,
  verbose = false,
): Promise<{ bytes: Buffer; digest: string }> {
  let target = url;
  if (session?.useFallback && target.startsWith(GITHUB_DOWNLOAD)) {
    target = fallbackUrl(target);
  }
  if (verbose) log.step(`fetching ${target}`);
  let result = await transfer(target, progress);
  if ((!result || ("status" in result && unanswered(result.status))) && target.startsWith(GITHUB_DOWNLOAD)) {
    const fallback = fallbackUrl(target);
    if (session) {
      session.useFallback = true;
      if (!session.warnedFallback) {
        session.warnedFallback = true;
        log.warn("GitHub did not answer; using clp.7he.dev instead");
      }
    } else {
      log.warn(`GitHub did not answer; downloading ${fallback}`);
    }
    if (verbose) log.step(`fetching ${fallback}`);
    result = await transfer(fallback, progress);
    target = fallback;
  }
  if (!result) fatal(`download failed: could not reach ${target}`);
  if ("status" in result) fatal(`download failed: ${result.status} ${result.statusText} for ${target}`);
  return result;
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
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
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

/** The release as RELEASE_FALLBACK serves it: fetches SHA256SUMS and proof availability in parallel and caches SHA256SUMS. */
async function fallbackRelease(
  requested: string | undefined,
  allowPrerelease: boolean,
  verbose = false,
): Promise<{ release: GithubRelease; sumsBytes: Buffer; sums: Map<string, string> }> {
  let tag = requested;
  if (!tag) {
    const response = await get(`${RELEASE_FALLBACK}/latest${allowPrerelease ? "?channel=prerelease" : ""}`);
    if (!response) fatal(`neither GitHub nor ${RELEASE_FALLBACK} could be reached`);
    if (!response.ok) fatal(`GitHub could not be reached, and ${RELEASE_FALLBACK}/latest returned ${response.status}`);
    tag = (await response.text()).trim();
    if (!VERSION_TAG_RE.test(tag)) fatal(`${RELEASE_FALLBACK}/latest did not name a release`);
  }
  const [sumsFile, ...proofs] = await Promise.all([
    download(`${RELEASE_FALLBACK}/${tag}/SHA256SUMS`, undefined, undefined, verbose),
    ...[BUNDLES_ASSET, SIGNATURE_ASSET].map(async (name) => (await get(`${RELEASE_FALLBACK}/${tag}/${name}`, "HEAD"))?.ok ? [name] : []),
  ]);
  const sums = parseSums(sumsFile.bytes.toString("utf-8"));
  const names = [...sums.keys()];
  return {
    sumsBytes: sumsFile.bytes,
    sums,
    release: {
      tag_name: tag,
      draft: false,
      prerelease: isPrerelease(tag),
      assets: ["SHA256SUMS", ...proofs.flat(), ...names].map((name) => ({ name, browser_download_url: `${RELEASE_FALLBACK}/${tag}/${name}` })),
    },
  };
}

/** GitHub first, so its download counts stay whole; RELEASE_FALLBACK only when GitHub cannot answer. */
export async function resolveRelease(requested?: string, allowPrerelease = false, verbose = false): Promise<ResolvedRelease> {
  if (requested === "latest") requested = undefined;
  if (requested && !VERSION_TAG_RE.test(requested)) fatal(`'${requested}' is not a release tag; expected something like v1.0.0`);
  let release = await githubRelease(requested, allowPrerelease);
  let fallback: { release: GithubRelease; sumsBytes: Buffer; sums: Map<string, string> } | null = null;
  if (!release) {
    log.warn("GitHub did not answer; using clp.7he.dev instead");
    fallback = await fallbackRelease(requested, allowPrerelease, verbose);
    release = fallback.release;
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
  const resolved: ResolvedRelease = { tag: release.tag_name, assets };
  if (fallback) {
    const session = sessionOf(resolved);
    session.useFallback = true;
    session.warnedFallback = true;
    session.sumsBytes = fallback.sumsBytes;
    session.fallbackSums = fallback.sums;
  }
  return resolved;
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
  /** Already-computed SHA-256 hex digest of `bytes`. */
  digest?: string;
}

export interface FetchVerifiedOptions {
  /** Skip download progress and verbose checksum output for small metadata files. */
  quiet?: boolean;
  /** Parsed SHA256SUMS cache reused across calls for the same release. */
  sums?: Map<string, string>;
  /** Print per-file URLs and checksum details. */
  verbose?: boolean;
}

function fillSums(target: Map<string, string> | undefined, source: Map<string, string>): Map<string, string> {
  if (!target) return source;
  for (const [name, digest] of source) target.set(name, digest);
  return target;
}

async function ensureSums(
  rel: ResolvedRelease,
  externalSums?: Map<string, string>,
  verbose = false,
): Promise<Map<string, string>> {
  const session = sessionOf(rel);
  if (session.fallbackSums) return fillSums(externalSums, session.fallbackSums);
  if (externalSums && externalSums.size > 0) return externalSums;
  if (externalSums) {
    const existing = sharedSums.get(externalSums);
    if (existing) return existing;
  }
  const url = rel.assets.get("SHA256SUMS");
  if (!url) fatal(`release ${rel.tag} has no SHA256SUMS asset`);
  const promise = download(url, undefined, session, verbose).then(({ bytes }) => {
    session.sumsBytes = bytes;
    return fillSums(externalSums, parseSums(bytes.toString("utf-8")));
  });
  if (externalSums) sharedSums.set(externalSums, promise);
  return promise;
}

/** Downloads `names` in parallel with SHA256SUMS, hashes while streaming, and checks every byte against SHA256SUMS. */
export async function fetchVerified(
  rel: ResolvedRelease,
  names: string[],
  _onStep = log.step,
  onProgress: OnProgress = log.progress,
  options: FetchVerifiedOptions = {},
): Promise<FetchedArtifact[]> {
  const session = sessionOf(rel);
  const targets = names.map((name) => {
    const url = rel.assets.get(name);
    if (!url) fatal(`release ${rel.tag} has no asset named ${name}`);
    return { name, url };
  });

  const sumsPromise = ensureSums(rel, options.sums, options.verbose);
  const downloads = targets.map(async ({ name, url }) => {
    if (options.quiet) {
      const result = await download(url, undefined, session, options.verbose);
      return { name, ...result };
    }
    const label = `Downloading ${rel.tag}`;
    onProgress(label, false);
    const result = await download(url, {
      onStart: (total) => onProgress(`${label} (${formatBytes(total)})`, false),
      onTick: (received, total) => onProgress(`${label}: ${formatByteProgress(received, total)}`, false),
      onDone: (received) => onProgress(`Downloaded ${rel.tag} (${formatBytes(received)})`, true),
    }, session, options.verbose);
    return { name, ...result };
  });

  const [sums, files] = await Promise.all([sumsPromise, Promise.all(downloads)]);
  const artifacts: FetchedArtifact[] = [];
  for (const file of files) {
    const expected = sums.get(file.name);
    if (!expected) fatal(`SHA256SUMS for ${rel.tag} does not list ${file.name}`);
    if (file.digest !== expected) {
      fatal(`checksum mismatch for ${file.name}\n  expected ${expected}\n  actual   ${file.digest}`);
    }
    if (options.verbose && !options.quiet) log.ok(`${file.name} checksum verified`);
    artifacts.push(file);
  }
  return artifacts;
}

/**
 * Starts fetching attestations.jsonl and Sigstore's TUF trusted root in the
 * background so both overlap with the binary download. Errors are captured
 * and only surfaced when `verifyAttestation` runs.
 */
export function preloadVerification(
  rel: ResolvedRelease,
  skip: boolean,
  trustedRoot: () => Promise<TrustedRoot> = sigstoreTrustedRoot,
  verbose = false,
): void {
  if (skip) return;
  const bundlesUrl = rel.assets.get(BUNDLES_ASSET);
  if (!bundlesUrl) return;
  const session = sessionOf(rel);
  if (!session.bundlesPromise) {
    session.bundlesPromise = download(bundlesUrl, undefined, session, verbose)
      .then(({ bytes }) => ({ bytes }), (error) => ({ error }));
  }
  if (!session.rootPromise) {
    session.rootLoader = trustedRoot;
    session.rootPromise = trustedRoot()
      .then((root) => ({ root }), (error) => ({ error: errorMessage(error) }));
  }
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

export interface VerifyAttestationOptions {
  verbose?: boolean;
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
  options: VerifyAttestationOptions = {},
): Promise<void> {
  if (skip) {
    log.warn("Skipping signature check (--skip-attestation); checksums alone cannot detect substitution");
    return;
  }
  const session = sessionOf(rel);
  const unavailable = await verifyProvenance(rel, artifacts, trustedRoot, session, options.verbose === true);
  if (unavailable === null) return;
  const signatureUrl = rel.assets.get(SIGNATURE_ASSET);
  if (!signatureUrl) fatal(unavailable);
  log.warn(`Could not check GitHub provenance (${unavailable}); checking the release signature instead`);
  const [sumsBytes, sigFile] = await Promise.all([
    session.sumsBytes
      ? Promise.resolve(session.sumsBytes)
      : download(rel.assets.get("SHA256SUMS")!, undefined, session, options.verbose).then(({ bytes }) => {
        session.sumsBytes = bytes;
        return bytes;
      }),
    download(signatureUrl, undefined, session, options.verbose),
  ]);
  const signature = sigFile.bytes.toString("utf-8");
  try {
    verifyReleaseSignature(signature, releaseMessage(rel.tag, sumsBytes), releaseKeys);
  } catch (error) {
    fatal(`${unavailable}\n  ${SIGNATURE_ASSET} does not verify: ${errorMessage(error)}`);
  }
  const listed = parseSums(sumsBytes.toString("utf-8"));
  for (const artifact of artifacts) {
    const expected = listed.get(artifact.name);
    if (!expected) fatal(`signed SHA256SUMS for ${rel.tag} does not list ${artifact.name}`);
    const actual = artifact.digest ?? sha256(artifact.bytes);
    if (actual !== expected) fatal(`${artifact.name} does not match the signed SHA256SUMS for ${rel.tag}`);
    if (options.verbose) log.ok(`${artifact.name} matches the release signature`);
  }
  log.ok("Checked: signed by the release key");
}

/** Resolves to null once every artifact is attested, or to why the attestation cannot decide. */
async function verifyProvenance(
  rel: ResolvedRelease,
  artifacts: FetchedArtifact[],
  trustedRoot: () => Promise<TrustedRoot>,
  session: ReleaseSession,
  verbose: boolean,
): Promise<string | null> {
  const bundlesUrl = rel.assets.get(BUNDLES_ASSET);
  if (!bundlesUrl) return `release ${rel.tag} has no ${BUNDLES_ASSET} asset`;

  const bundlesTask = session.bundlesPromise
    ?? download(bundlesUrl, undefined, session, verbose).then(({ bytes }) => ({ bytes }), (error) => ({ error }));
  const rootTask = session.rootPromise && (trustedRoot === session.rootLoader || trustedRoot === sigstoreTrustedRoot)
    ? session.rootPromise
    : trustedRoot().then((root) => ({ root }), (error) => ({ error: errorMessage(error) }));

  const [bundlesResult, rootResult] = await Promise.all([bundlesTask, rootTask]);
  if ("error" in bundlesResult) throw bundlesResult.error;
  const lines = bundlesResult.bytes.toString("utf-8").split("\n").filter((line) => line.trim());
  let bundles: { dsseEnvelope?: { payload?: string } }[];
  try {
    bundles = lines.map((line) => JSON.parse(line));
  } catch {
    fatal(`${BUNDLES_ASSET} in release ${rel.tag} is not valid JSON lines`);
  }
  if ("error" in rootResult) {
    return `could not load Sigstore's trusted keys: ${rootResult.error}`;
  }
  const verifier = new Verifier(toTrustMaterial(rootResult.root));
  const policy = provenancePolicy(rel.tag);
  const parsedStatements = bundles.map((bundle) => ({ bundle, statement: statementOf(bundle) }));
  const verifiedBundles = new Set<object>();

  const verifiedNames: string[] = [];
  for (const artifact of artifacts) {
    const digest = artifact.digest ?? sha256(artifact.bytes);
    const candidates = parsedStatements.filter(({ statement }) =>
      statement?.predicateType === "https://slsa.dev/provenance/v1" &&
      statement.subject?.some((subject) => subject.name === artifact.name && subject.digest?.sha256 === digest));
    if (!candidates.length) return `provenance verification failed for ${artifact.name}: no attestation names these bytes under this name`;
    let failure = "";
    const verified = candidates.some(({ bundle }) => {
      if (verifiedBundles.has(bundle)) return true;
      try {
        verifier.verify(toSignedEntity(bundleFromJSON(bundle)), policy);
        verifiedBundles.add(bundle);
        return true;
      } catch (error) {
        failure = errorMessage(error);
        return false;
      }
    });
    if (!verified) fatal(`provenance verification failed for ${artifact.name}: ${failure}`);
    verifiedNames.push(artifact.name);
  }
  if (verbose) for (const name of verifiedNames) log.ok(`${name} provenance verified`);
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
      const unpacked = Bun.gunzipSync(packed.bytes as Uint8Array<ArrayBuffer>);
      bytes = Buffer.from(unpacked.buffer, unpacked.byteOffset, unpacked.byteLength);
    } catch (error) {
      fatal(`could not unpack ${packed.name}: ${errorMessage(error)}`);
    }
    const digest = sha256(bytes);
    if (digest !== sums.get(name)) fatal(`checksum mismatch for ${name} unpacked from ${packed.name}`);
    return { name, bytes, digest };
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
    artifacts.push({ name, bytes, digest: actual });
  }
  log.warn("installing from a local build; provenance was verified by the caller");
  return artifacts;
}

