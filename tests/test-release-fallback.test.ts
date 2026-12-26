import { afterEach, expect, test } from "bun:test";
import { fetchVerified, resolveRelease } from "../cli/release";

const API = "https://api.github.com/repos/7heMech/cloudpanel-addons";
const GITHUB = "https://github.com/7heMech/cloudpanel-addons/releases/download";
const WORKER = "https://clp.7he.dev/releases";
const binary = Buffer.from("binary");
const SUMS = `${Bun.CryptoHasher.hash("sha256", binary, "hex")}  clp-addons-linux-x64\n${"0".repeat(64)}  cloudpanel.json\n`;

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

test("GitHub unreachable or rate limited: the Worker names the release and SHA256SUMS lists its files", async () => {
  for (const github of [unreachable, () => new Response("", { status: 403 }), () => new Response("", { status: 502 })]) {
    const requests = serve((url) => url.startsWith(API) ? github() : worker(url));
    const release = await resolveRelease();
    expect(release.tag).toBe("v2.2.0");
    expect([...release.assets.keys()].sort()).toEqual(["SHA256SUMS", "attestations.jsonl", "cloudpanel.json", "clp-addons-linux-x64"]);
    expect(release.assets.get("clp-addons-linux-x64")).toBe(`${WORKER}/v2.2.0/clp-addons-linux-x64`);
    expect(requests).toEqual([`${API}/releases/latest`, `${WORKER}/latest`, `${WORKER}/v2.2.0/SHA256SUMS`, `${WORKER}/v2.2.0/attestations.jsonl`, `${WORKER}/v2.2.0/SHA256SUMS.sig`]);
  }
});

test("a release signed with the offline key and never on GitHub lists its signature and no attestations", async () => {
  serve((url) => url.startsWith(API) ? unreachable() : url.endsWith("/attestations.jsonl") ? new Response("", { status: 404 }) : url.endsWith("/SHA256SUMS.sig") ? new Response("sig") : worker(url));
  const release = await resolveRelease();
  expect([...release.assets.keys()].sort()).toEqual(["SHA256SUMS", "SHA256SUMS.sig", "cloudpanel.json", "clp-addons-linux-x64"]);
});

test("a named tag or a pre-release comes from the Worker the same way", async () => {
  let requests = serve((url) => url.startsWith(API) ? unreachable() : worker(url));
  expect((await resolveRelease("v2.1.0")).tag).toBe("v2.1.0");
  expect(requests.slice(0, 2)).toEqual([`${API}/releases/tags/v2.1.0`, `${WORKER}/v2.1.0/SHA256SUMS`]);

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
  const release = { tag: "v2.2.0", assets: new Map([["SHA256SUMS", `${GITHUB}/v2.2.0/SHA256SUMS`], ["clp-addons-linux-x64", `${GITHUB}/v2.2.0/clp-addons-linux-x64`]]) };
  const [artifact] = await fetchVerified(release, ["clp-addons-linux-x64"], () => {}, () => {});
  expect(artifact!.bytes.equals(binary)).toBe(true);
  expect(requests).toEqual([`${GITHUB}/v2.2.0/SHA256SUMS`, `${GITHUB}/v2.2.0/clp-addons-linux-x64`, `${WORKER}/v2.2.0/clp-addons-linux-x64`]);

  serve((url) => url.startsWith(GITHUB) ? (url.endsWith("SHA256SUMS") ? new Response(SUMS) : new Response("", { status: 503 })) : new Response("tampered"));
  await expect(fetchVerified({ ...release }, ["clp-addons-linux-x64"], () => {}, () => {})).rejects.toThrow("checksum mismatch");
});

test("once GitHub fails to answer, the rest of the update skips GitHub and warns once", async () => {
  const cp = Buffer.from('{"min":"2.5.4","max":"2.5.4"}\n');
  const cpSum = Bun.CryptoHasher.hash("sha256", cp, "hex");
  const binSum = Bun.CryptoHasher.hash("sha256", binary, "hex");
  const sumsText = `${binSum}  clp-addons-linux-x64\n${cpSum}  cloudpanel.json\n`;
  const requests = serve((url) => {
    if (url.startsWith(GITHUB)) return new Response("", { status: 503 });
    if (url.endsWith("/SHA256SUMS")) return new Response(sumsText);
    if (url.endsWith("/cloudpanel.json")) return new Response(cp);
    return new Response(binary);
  });
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
  try {
    const rel = {
      tag: "v2.2.0",
      assets: new Map([
        ["SHA256SUMS", `${GITHUB}/v2.2.0/SHA256SUMS`],
        ["cloudpanel.json", `${GITHUB}/v2.2.0/cloudpanel.json`],
        ["clp-addons-linux-x64", `${GITHUB}/v2.2.0/clp-addons-linux-x64`],
      ]),
    };
    const sums = new Map<string, string>();
    // First call triggers fallback on GitHub.
    const [range] = await fetchVerified(rel, ["cloudpanel.json"], () => {}, () => {}, { quiet: true, sums });
    expect(range!.bytes.equals(cp)).toBe(true);
    // Second call on the same release must go straight to the Worker without touching GitHub.
    const [bin] = await fetchVerified(rel, ["clp-addons-linux-x64"], () => {}, () => {}, { sums });
    expect(bin!.bytes.equals(binary)).toBe(true);
    expect(requests.filter((u) => u === `${GITHUB}/v2.2.0/clp-addons-linux-x64`)).toEqual([]);
    expect(requests).toContain(`${WORKER}/v2.2.0/clp-addons-linux-x64`);
    expect(warnings.filter((w) => w.includes("GitHub did not answer"))).toHaveLength(1);
  } finally {
    console.warn = origWarn;
  }
});

test("fallback resolveRelease caches SHA256SUMS so fetchVerified never downloads it twice", async () => {
  const requests = serve((url) => url.startsWith(API) ? unreachable() : worker(url));
  const rel = await resolveRelease();
  const sums = new Map<string, string>();
  const [bin] = await fetchVerified(rel, ["clp-addons-linux-x64"], () => {}, () => {}, { sums });
  expect(bin!.bytes.equals(binary)).toBe(true);
  expect(requests.filter((u) => u.endsWith("/SHA256SUMS"))).toHaveLength(1);
});

const broken = (): Response => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode("par")); },
  pull() { throw new TypeError("terminated"); },
}));

test("a body that fails after HTTP 200 falls back, dropping the partial data", async () => {
  const release = { tag: "v2.2.0", assets: new Map([["SHA256SUMS", `${GITHUB}/v2.2.0/SHA256SUMS`], ["clp-addons-linux-x64", `${GITHUB}/v2.2.0/clp-addons-linux-x64`]]) };
  for (const onProgress of [undefined, () => {}]) {
    const requests = serve((url) => url.startsWith(GITHUB) ? (url.endsWith("SHA256SUMS") ? new Response(SUMS) : broken()) : worker(url));
    const [artifact] = await fetchVerified(release, ["clp-addons-linux-x64"], () => {}, onProgress);
    expect(artifact!.bytes.equals(binary)).toBe(true);
    expect(requests.at(-1)).toBe(`${WORKER}/v2.2.0/clp-addons-linux-x64`);
  }
});

test("a release list GitHub cannot finish sending falls back to the Worker", async () => {
  const requests = serve((url) => url.startsWith(API) ? new Response("{", { status: 200 }) : worker(url));
  expect((await resolveRelease()).tag).toBe("v2.2.0");
  expect(requests.slice(0, 3)).toEqual([`${API}/releases/latest`, `${WORKER}/latest`, `${WORKER}/v2.2.0/SHA256SUMS`]);
});
