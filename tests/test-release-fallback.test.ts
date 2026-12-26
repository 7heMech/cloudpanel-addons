import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { fetchRelease, fetchVerified, resolveRelease } from "../cli/release";
import { CLI_ARTIFACT } from "../lib/paths";

const API = "https://api.github.com/repos/7heMech/cloudpanel-addons";
const GITHUB = "https://github.com/7heMech/cloudpanel-addons/releases/download";
const WORKER = "https://clp.7he.dev/releases";
const binary = Buffer.from("binary");
const SUMS = `${Bun.CryptoHasher.hash("sha256", binary, "hex")}  ${CLI_ARTIFACT}\n${"0".repeat(64)}  cloudpanel.json\n`;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function serve(answer: (url: string) => Response): string[] {
  const requests: string[] = [];
  globalThis.fetch = (async (url: string) => {
    requests.push(String(url));
    return answer(String(url));
  }) as unknown as typeof fetch;
  return requests;
}

const unreachable = (): Response => { throw new TypeError("fetch failed"); };

const worker = (url: string): Response => {
  if (url === `${WORKER}/latest`) return new Response("v2.2.0\n");
  if (url === `${WORKER}/latest?channel=prerelease`) return new Response("v2.3.0-rc.1\n");
  if (url.endsWith("/SHA256SUMS")) return new Response(SUMS);
  if (url.endsWith("/SHA256SUMS.sig")) return new Response("", { status: 404 });
  return new Response(binary);
};

test("GitHub answers: its release is used and the Worker is never asked", async () => {
  const requests = serve(() => Response.json({
    tag_name: "v2.2.0", draft: false, prerelease: false,
    assets: [{ name: "SHA256SUMS", browser_download_url: `${GITHUB}/v2.2.0/SHA256SUMS` }],
  }));
  const release = await resolveRelease();
  expect(release.tag).toBe("v2.2.0");
  expect(release.assets.get("SHA256SUMS")).toBe(`${GITHUB}/v2.2.0/SHA256SUMS`);
  expect(requests).toEqual([`${API}/releases/latest`]);
});

test("GitHub unreachable or rate limited: the Worker names the release, in one request", async () => {
  for (const github of [unreachable, () => new Response("", { status: 403 }), () => new Response("", { status: 502 })]) {
    const requests = serve((url) => url.startsWith(API) ? github() : worker(url));
    const release = await resolveRelease();
    expect(release.tag).toBe("v2.2.0");
    expect(release.assets.get(CLI_ARTIFACT)).toBe(`${WORKER}/v2.2.0/${CLI_ARTIFACT}`);
    expect(requests).toEqual([`${API}/releases/latest`, `${WORKER}/latest`]);
  }
});

test("a named tag or a pre-release comes from the Worker the same way", async () => {
  let requests = serve((url) => url.startsWith(API) ? unreachable() : worker(url));
  expect((await resolveRelease("v2.1.0")).tag).toBe("v2.1.0");
  expect(requests).toEqual([`${API}/releases/tags/v2.1.0`]);

  requests = serve((url) => url.startsWith(API) ? unreachable() : worker(url));
  expect((await resolveRelease(undefined, true)).tag).toBe("v2.3.0-rc.1");
  expect(requests[1]).toBe(`${WORKER}/latest?channel=prerelease`);
  await expect(resolveRelease("v2.3.0-rc.1")).rejects.toThrow("is a prerelease");
});

test("GitHub's 404 for a tag is an answer, not a reason to ask the Worker", async () => {
  const requests = serve(() => new Response("", { status: 404, statusText: "Not Found" }));
  await expect(resolveRelease("v9.9.9")).rejects.toThrow("returned 404");
  expect(requests).toEqual([`${API}/releases/tags/v9.9.9`]);
});

test("a GitHub download that fails comes from the Worker, checked against the same SHA256SUMS", async () => {
  const requests = serve((url) => url.startsWith(GITHUB) ? (url.endsWith("SHA256SUMS") ? new Response(SUMS) : new Response("", { status: 503 })) : worker(url));
  const release = { tag: "v2.2.0", assets: new Map([["SHA256SUMS", `${GITHUB}/v2.2.0/SHA256SUMS`], [CLI_ARTIFACT, `${GITHUB}/v2.2.0/${CLI_ARTIFACT}`]]) };
  const [artifact] = await fetchVerified(release, [CLI_ARTIFACT]);
  expect(artifact!.bytes.equals(binary)).toBe(true);
  expect(requests).toEqual([`${GITHUB}/v2.2.0/SHA256SUMS`, `${GITHUB}/v2.2.0/${CLI_ARTIFACT}`, `${WORKER}/v2.2.0/${CLI_ARTIFACT}`]);

  serve((url) => url.startsWith(GITHUB) ? (url.endsWith("SHA256SUMS") ? new Response(SUMS) : new Response("", { status: 503 })) : new Response("tampered"));
  await expect(fetchVerified({ tag: release.tag, assets: release.assets }, [CLI_ARTIFACT])).rejects.toThrow("checksum mismatch");
});

const broken = (): Response => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode("par")); },
  pull() { throw new TypeError("terminated"); },
}));

test("a body that fails after HTTP 200 falls back, dropping the partial data", async () => {
  const release = { tag: "v2.2.0", assets: new Map([["SHA256SUMS", `${GITHUB}/v2.2.0/SHA256SUMS`], [CLI_ARTIFACT, `${GITHUB}/v2.2.0/${CLI_ARTIFACT}`]]) };
  const requests = serve((url) => url.startsWith(GITHUB) ? (url.endsWith("SHA256SUMS") ? new Response(SUMS) : broken()) : worker(url));
  const { artifacts: [artifact] } = await fetchRelease(release, [CLI_ARTIFACT], { skipAttestation: true, onProgress: () => {} });
  expect(artifact!.bytes.equals(binary)).toBe(true);
  expect(requests.at(-1)).toBe(`${WORKER}/v2.2.0/${CLI_ARTIFACT}`);
});

test("a release list GitHub cannot finish sending falls back to the Worker", async () => {
  const requests = serve((url) => url.startsWith(API) ? new Response("{", { status: 200 }) : worker(url));
  expect((await resolveRelease()).tag).toBe("v2.2.0");
  expect(requests).toEqual([`${API}/releases/latest`, `${WORKER}/latest`]);
});

const githubRelease = () => ({ tag: "v2.2.0", assets: new Map(["SHA256SUMS", "cloudpanel.json", CLI_ARTIFACT].map((name) => [name, `${GITHUB}/v2.2.0/${name}`])) });
const RANGE = '{"min":"2.5.4","max":"2.5.4"}';
const RANGE_SUMS = `${Bun.CryptoHasher.hash("sha256", binary, "hex")}  ${CLI_ARTIFACT}\n${Bun.CryptoHasher.hash("sha256", RANGE, "hex")}  cloudpanel.json\n`;
const file = (url: string) => new Response(url.endsWith("SHA256SUMS") ? RANGE_SUMS : url.endsWith("cloudpanel.json") ? RANGE : binary);

test("the files of a release download side by side, each once", async () => {
  let waiting = 0;
  const { promise: allAsked, resolve: go } = Promise.withResolvers<void>();
  const requests: string[] = [];
  globalThis.fetch = (async (url: string) => {
    requests.push(url.split("/").pop()!);
    if (++waiting === 3) go();
    await allAsked;
    return file(url);
  }) as unknown as typeof fetch;
  const { artifacts, range } = await fetchRelease(githubRelease(), [CLI_ARTIFACT], { skipAttestation: true, onProgress: () => {} });
  expect(artifacts[0]!.bytes.equals(binary)).toBe(true);
  expect(range).toBe(RANGE);
  expect(requests.sort()).toEqual(["SHA256SUMS", "cloudpanel.json", CLI_ARTIFACT]);
});

test("once GitHub did not answer, no later file asks it again, and that is said once and not as a warning", async () => {
  const said = spyOn(console, "log").mockImplementation(() => {});
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const requests = serve((url) => url.startsWith(GITHUB) ? unreachable() : file(url));
    const release = githubRelease();
    await fetchVerified(release, [CLI_ARTIFACT]);
    requests.length = 0;
    await fetchVerified(release, ["cloudpanel.json"]);
    expect(requests).toEqual([`${WORKER}/v2.2.0/cloudpanel.json`]);
    expect(said.mock.calls.flat().filter((line) => String(line).includes("GitHub did not answer, so this comes from clp.7he.dev"))).toHaveLength(1);
    expect(warned).not.toHaveBeenCalled();
  } finally {
    said.mockRestore();
    warned.mockRestore();
  }
});

test("a file GitHub lists that SHA256SUMS does not is refused, not skipped", async () => {
  serve((url) => url.endsWith("SHA256SUMS") ? new Response(SUMS.split("\n")[0]!) : file(url));
  await expect(fetchRelease(githubRelease(), [CLI_ARTIFACT], { skipAttestation: true, onProgress: () => {} }))
    .rejects.toThrow("SHA256SUMS for v2.2.0 does not list cloudpanel.json");
});

test("without attestations on the Worker, the release signature decides", async () => {
  serve((url) => url.startsWith(API) ? unreachable()
    : url.endsWith("/attestations.jsonl") ? new Response("", { status: 404 })
    : url.endsWith("/SHA256SUMS.sig") ? new Response("not a signature")
    : url.endsWith("/latest") ? new Response("v2.2.0") : url.endsWith(".gz") ? new Response("", { status: 404 }) : file(url));
  const load = async (skipAttestation: boolean) => fetchRelease(await resolveRelease(), [CLI_ARTIFACT], {
    skipAttestation, onProgress: () => {}, trustedRoot: () => Promise.reject(new Error("unused")),
  });
  await expect(load(false)).rejects.toThrow("SHA256SUMS.sig does not verify");
  expect((await load(true)).artifacts[0]!.bytes.equals(binary)).toBe(true);
});

test("a GitHub that never begins to answer is given up on after fifteen seconds", async () => {
  jest.useFakeTimers();
  try {
    let fallback = 0;
    globalThis.fetch = ((url: string, init: RequestInit) => url.startsWith(GITHUB)
      ? new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))
      : (fallback++, Promise.resolve(file(url)))) as unknown as typeof fetch;
    const fetched = fetchVerified(githubRelease(), [CLI_ARTIFACT]);
    jest.advanceTimersByTime(14_000);
    await Promise.resolve();
    expect(fallback).toBe(0);
    jest.advanceTimersByTime(1_000);
    expect((await fetched)[0]!.bytes.equals(binary)).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

test("from the Worker, a release without the packed binary or a range still installs, and an unknown tag is named", async () => {
  const only = SUMS.split("\n")[0]!;
  const requests = serve((url) => url.startsWith(API) ? unreachable() : url.endsWith("SHA256SUMS") ? new Response(only) : url.endsWith(CLI_ARTIFACT) ? new Response(binary) : new Response("", { status: 404 }));
  const { artifacts, range } = await fetchRelease(await resolveRelease("v2.0.0"), [CLI_ARTIFACT], { skipAttestation: true, onProgress: () => {} });
  expect(artifacts[0]!.bytes.equals(binary)).toBe(true);
  expect(range).toBeNull();
  expect(requests).toContain(`${WORKER}/v2.0.0/${CLI_ARTIFACT}`);

  serve((url) => url.startsWith(API) ? unreachable() : new Response("", { status: 404 }));
  await expect(fetchRelease(await resolveRelease("v9.9.9"), [CLI_ARTIFACT], { skipAttestation: true, onProgress: () => {} }))
    .rejects.toThrow("release v9.9.9 was not found on clp.7he.dev");
});
