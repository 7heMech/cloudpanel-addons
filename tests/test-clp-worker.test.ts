import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  accessAllowed, addressGroup, type Allowlist, collectStats, type D1, dailyHash, decide, type Deps, type Env, handle,
  latestTag, MAX_BODY_BYTES, MAX_POLICY_VERSIONS, mirror, parseCheck, parsePolicy, parsePolicyForm, readCapped, rollUp, runtimeDeps, statsHtml, trimReleases,
} from "../worker/index";
import { countedActions } from "../lib/usage-actions";
import { ADDON_NAMES } from "../addons/catalog";
import contract from "./fixtures/check-contract.json";

const allowlist: Allowlist = {
  addons: ["dns", "firewall", "git"],
  actions: { dns: ["assign", "list"], firewall: ["set"], git: ["deploy"] },
};

const MIGRATIONS = join(import.meta.dir, "../worker/migrations");

/** D1 over bun:sqlite, with worker/migrations applied unless `migrated` is false. */
function fakeD1(migrated = true): { db: D1; sqlite: Database } {
  const sqlite = new Database(":memory:");
  if (migrated) for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  const statement = (sql: string, values: unknown[] = []): ReturnType<D1["prepare"]> => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => (sqlite.query(sql).get(...(values as never[])) ?? null) as T | null,
    all: async <T>() => ({ results: sqlite.query(sql).all(...(values as never[])) as T[] }),
    run: async () => ({ meta: { changes: sqlite.query(sql).run(...(values as never[])).changes } }),
  });
  return { sqlite, db: { prepare: (sql) => statement(sql), batch: async (list) => Promise.all(list.map((item) => item.run())) } };
}

function fakeCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: async (request: Request) => store.get(request.url)?.clone() as Response | undefined,
    put: async (request: Request, response: Response) => void store.set(request.url, response.clone() as Response),
    delete: async (request: Request) => store.delete(request.url),
  };
}

function fakeR2() {
  const objects = new Map<string, Uint8Array>();
  const sums = new Map<string, ArrayBuffer>();
  const meta = (key: string) => ({ size: objects.get(key)!.byteLength, httpEtag: `"${key}"`, checksums: { sha256: sums.get(key) } });
  return {
    objects,
    sums,
    puts: [] as string[],
    checked: [] as string[],
    deletes: [] as string[],
    async get(key: string) { return objects.has(key) ? { ...meta(key), body: new Response(objects.get(key)).body! } : null; },
    async head(key: string) { return objects.has(key) ? meta(key) : null; },
    async put(key: string, value: ReadableStream, options: { sha256?: string } = {}) {
      this.puts.push(key);
      const bytes = new Uint8Array(await new Response(value).arrayBuffer());
      sums.delete(key);
      if (options.sha256) {
        this.checked.push(key);
        if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== options.sha256) throw new Error("put: The SHA-256 checksum you specified did not match what we received. (10037)");
        sums.set(key, new Bun.CryptoHasher("sha256").update(bytes).digest().buffer as ArrayBuffer);
      }
      objects.set(key, bytes);
      return { size: bytes.byteLength };
    },
    async list() { return { objects: [...objects].map(([key, bytes]) => ({ key, size: bytes.byteLength })), truncated: false }; },
    async delete(keys: string | string[]) { for (const key of [keys].flat()) { this.deletes.push(key); objects.delete(key); sums.delete(key); } },
  };
}

const RELEASES = [
  { tag_name: "v2.3.0", draft: true, prerelease: false },
  { tag_name: "v2.2.0", draft: false, prerelease: false },
  { tag_name: "v2.2.0-rc.3", draft: false, prerelease: true },
  { tag_name: "v2.1.0", draft: false, prerelease: false },
];

function setup(options: { now?: string; upstream?: (url: string, init?: RequestInit) => Response | Promise<Response>; env?: Partial<Env> } = {}) {
  const points: { indexes?: string[]; blobs?: string[]; doubles?: number[] }[] = [];
  const waiting: Promise<unknown>[] = [];
  const calls: { url: string; init?: RequestInit }[] = [];
  const kv = new Map<string, { value: string; ttl?: number }>();
  const { db, sqlite } = fakeD1();
  const cache = fakeCache();
  const r2 = fakeR2();
  let now = new Date(options.now ?? "2026-11-28T10:00:00Z");
  const env: Env = {
    ASSETS: { fetch: async () => new Response("page") },
    USAGE: { writeDataPoint: (point) => void points.push(point) },
    SECRETS: {
      get: async (key) => kv.get(key)?.value ?? null,
      put: async (key, value, opts) => void kv.set(key, { value, ttl: opts?.expirationTtl }),
    },
    DB: db,
    RELEASES: r2,
    ...options.env,
  };
  const deps: Deps = {
    cache,
    allowlist,
    now: () => now,
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return options.upstream ? options.upstream(url, init) : Response.json(RELEASES);
    }) as unknown as typeof fetch,
  };
  const ctx = { waitUntil: (promise: Promise<unknown>) => void waiting.push(promise) };
  const call = async (path: string, init?: RequestInit & { ip?: string; cf?: Record<string, unknown> }) => {
    const request = new Request(`https://clp.7he.dev${path}`, { ...init, headers: { "CF-Connecting-IP": init?.ip ?? "203.0.113.7", ...init?.headers as Record<string, string> } });
    if (init?.cf) Object.defineProperty(request, "cf", { value: init.cf });
    const res = await handle(request, env, ctx, deps);
    await Promise.all(waiting);
    return res;
  };
  return { call, points, calls, cache, r2, env, deps, kv, sqlite, setNow: (date: string) => { now = new Date(date); } };
}

const post = (body: unknown, extra: Record<string, unknown> = {}) => ({ method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), ...extra });
const ID = "0123456789abcdef0123456789abcdef";
const checkRequest = (version: string, arch: string, usage?: unknown) =>
  ({ version, channel: version.includes("-") ? "prerelease" : "stable", arch, ...(usage ? { usage } : {}) });
const usage = { id: ID, cloudpanel: "2.5.4", addons: ["dns", "firewall"], activity: { dns: { list: 3 }, firewall: { set: 1 } } };

test("other paths fall through to the static assets, and the weekly /usage and /releases.json are gone", async () => {
  const { call } = setup();
  expect(await (await call("/")).text()).toBe("page");
  expect(await (await call("/install.sh")).text()).toBe("page");
  expect(await (await call("/usage", post({}))).text()).toBe("page");
  expect(await (await call("/releases.json")).text()).toBe("page");
});

describe("/releases", () => {
  const GITHUB = "https://github.com/7heMech/cloudpanel-addons/releases/download";

  test("/releases/latest names the newest stable tag, or with channel=prerelease the newest of any", async () => {
    const { call } = setup({ upstream: () => Response.json([...RELEASES, { tag_name: "v2.3.0-rc.1", draft: false, prerelease: true }]) });
    const stable = await call("/releases/latest");
    expect(stable.status).toBe(200);
    expect(await stable.text()).toBe("v2.2.0\n");
    expect(await (await call("/releases/latest?channel=prerelease")).text()).toBe("v2.3.0-rc.1\n");
    expect(latestTag([{ tag_name: "v2.3.0", draft: true, prerelease: false }], false)).toBeNull();
    expect(latestTag([{ tag_name: "v2.3.0-rc.1", draft: false, prerelease: false }, { tag_name: "v2.2.0", draft: false, prerelease: false }], false)).toBe("v2.2.0");
    expect((await setup({ upstream: () => new Response("", { status: 500 }) }).call("/releases/latest")).status).toBe(502);
  });

  test("a release file is fetched from GitHub once, then served from the cache", async () => {
    const { call, calls, cache } = setup({
      upstream: (url) => url.startsWith(GITHUB) ? new Response("binary", { headers: { "Content-Length": "6" } }) : Response.json(RELEASES),
    });
    const first = await call("/releases/v2.2.0/clp-addons-linux-x64");
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("binary");
    expect(first.headers.get("Cache-Control")).toContain("immutable");
    expect(await (await call("/releases/v2.2.0/clp-addons-linux-x64")).text()).toBe("binary");
    expect(calls.filter((c) => c.url.startsWith(GITHUB)).map((c) => c.url)).toEqual([`${GITHUB}/v2.2.0/clp-addons-linux-x64`]);
    expect(cache.store.has("https://clp.7he.dev/releases/v2.2.0/clp-addons-linux-x64")).toBe(true);
    const head = await call("/releases/v2.2.0/clp-addons-linux-x64", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect((await call("/releases/v2.2.0/SHA256SUMS", { method: "POST" })).status).toBe(405);
  });

  test("only this repository's tags and asset names are fetched, so it is no open proxy", async () => {
    const { call, calls } = setup({ upstream: (url) => url.startsWith(GITHUB) ? new Response("x") : Response.json(RELEASES) });
    for (const path of [
      "/releases/v2.2.0/other-file",
      "/releases/v2.2.0/..%2F..%2Fetc",
      "/releases/main/SHA256SUMS",
      "/releases/v2.2.0-beta/SHA256SUMS",
      "/releases/v2.2.0/SHA256SUMS/extra",
      "/releases/v2.2.0",
      "/releases/v9.9.9/SHA256SUMS",
      "/releases/v2.3.0/SHA256SUMS",
    ]) expect((await call(path)).status, path).toBe(404);
    expect(calls.some((c) => c.url.startsWith(GITHUB))).toBe(false);
  });

  test("a tag older than a full list of 100 is asked of GitHub by name, and the answer cached", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ tag_name: `v3.0.${i}`, draft: false, prerelease: false }));
    const TAGS = "https://api.github.com/repos/7heMech/cloudpanel-addons/releases/tags/";
    const { call, calls } = setup({
      upstream: (url) => {
        if (url.startsWith(GITHUB)) return new Response("sums");
        if (url === `${TAGS}v2.0.0`) return Response.json({ tag_name: "v2.0.0", draft: false });
        if (url.startsWith(TAGS)) return new Response("{}", { status: 404 });
        return Response.json(full);
      },
    });
    expect((await call("/releases/v2.0.0/SHA256SUMS")).status).toBe(200);
    expect((await call("/check", post(checkRequest("2.0.0", "x64")))).status).toBe(200);
    expect((await call("/releases/v1.0.0/SHA256SUMS")).status).toBe(404);
    expect((await call("/check", post(checkRequest("1.0.0", "x64")))).status).toBe(400);
    expect((await call("/releases/v3.0.50-rc.1/SHA256SUMS")).status).toBe(404);
    expect(calls.filter((c) => c.url.startsWith(TAGS)).map((c) => c.url)).toEqual([`${TAGS}v2.0.0`, `${TAGS}v1.0.0`]);
    expect(calls.filter((c) => c.url.startsWith(GITHUB)).map((c) => c.url)).toEqual([`${GITHUB}/v2.0.0/SHA256SUMS`]);
  });

  test("a cached file stops being served once the release list drops its release, but not while no list can be had", async () => {
    let list = RELEASES;
    let down = false;
    const { call, cache } = setup({
      upstream: (url) => url.startsWith(GITHUB) ? new Response("binary") : down ? new Response("", { status: 503 }) : Response.json(list),
    });
    expect((await call("/releases/v2.2.0/clp-addons-linux-x64")).status).toBe(200);
    cache.store.delete("https://clp.7he.dev/__releases");
    down = true;
    expect(await (await call("/releases/v2.2.0/clp-addons-linux-x64")).text()).toBe("binary");
    down = false;
    list = RELEASES.filter((release) => release.tag_name !== "v2.2.0");
    expect((await call("/releases/v2.2.0/clp-addons-linux-x64")).status).toBe(404);
    expect(cache.store.has("https://clp.7he.dev/releases/v2.2.0/clp-addons-linux-x64")).toBe(true);
  });

  test("GitHub's 404 passes through and errors are never cached", async () => {
    let status = 404;
    const { call, cache } = setup({ upstream: (url) => url.startsWith(GITHUB) ? new Response("no", { status }) : Response.json(RELEASES) });
    expect((await call("/releases/v2.2.0/cloudpanel.json")).status).toBe(404);
    status = 503;
    expect((await call("/releases/v2.2.0/cloudpanel.json")).status).toBe(502);
    expect([...cache.store.keys()].some((key) => key.includes("cloudpanel.json"))).toBe(false);
  });
});

describe("/check", () => {
  test("answers the contract lib/update-check.ts is tested against (tests/fixtures/check-contract.json)", async () => {
    const releases = contract.releases.map((tag_name) => ({ tag_name, draft: false, prerelease: false }));
    const fixture = setup({ upstream: () => Response.json(releases) });
    expect(await (await fixture.call("/check", post(contract.request))).json()).toEqual(contract.answer);
    expect(await (await fixture.call("/check", post(contract.requestWithUsage))).json()).toEqual(contract.answerWithUsage);

    const { call, points } = setup();
    const res = await call("/check", post(checkRequest("2.1.0", "x64")));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ latest: "2.2.0", update: true, urgent: false, usage: "none" });
    expect(points).toHaveLength(1);
    expect(points[0]!.blobs).toEqual(["2.1.0", "stable", "x64", "basic"]);
    expect(points[0]!.indexes![0]).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(points)).not.toContain("203.0.113.7");
  });

  test("a pre-release follows pre-releases; drafts are never offered; an up-to-date box is told so", async () => {
    const { call } = setup();
    expect(await (await call("/check", post(checkRequest("2.2.0-rc.3", "arm64")))).json()).toEqual({ latest: "2.2.0", update: true, urgent: false, usage: "none" });
    expect(await (await call("/check", post(checkRequest("2.2.0", "x64")))).json()).toEqual({ latest: "2.2.0", update: false, urgent: false, usage: "none" });
  });

  test("refuses implausible reports: unknown version, wrong arch or channel, big bodies", async () => {
    const { call, points } = setup();
    for (const body of [
      { version: "9.9.9", channel: "stable", arch: "x64" },
      { version: "2.3.0", channel: "stable", arch: "x64" },
      { version: "2.1.0", channel: "stable", arch: "riscv64" },
      { version: "2.1.0", channel: "nightly", arch: "x64" },
      { version: "v2.1.0", channel: "stable", arch: "x64" },
      [],
      "{not json",
    ]) expect((await call("/check", post(body))).status).toBe(400);
    expect((await call("/check", post({ version: "2.1.0", channel: "stable", arch: "x64", pad: "é".repeat(MAX_BODY_BYTES / 2) }))).status).toBe(413);
    expect((await call("/check")).status).toBe(405);
    expect(points).toHaveLength(0);
  });

  test("502s when no release list can be had", async () => {
    const { call } = setup({ upstream: () => new Response("rate limited", { status: 403 }) });
    expect((await call("/check", post(checkRequest("2.1.0", "x64")))).status).toBe(502);
  });

  test("the release list is cached and the GitHub token is sent only to GitHub", async () => {
    const { call, calls } = setup({ env: { GITHUB_TOKEN: "ghp_secret" } });
    await call("/check", post(checkRequest("2.1.0", "x64")));
    await call("/check", post(checkRequest("2.1.0", "x64")));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.github.com/repos/7heMech/cloudpanel-addons/releases?per_page=100");
    expect((calls[0]!.init?.headers as Record<string, string>).Authorization).toBe("Bearer ghp_secret");
  });

  test("opt-in usage is stored per ID and day with country and network, never the address or hash", async () => {
    const { call, points, sqlite } = setup();
    const cf = { country: "DE", asn: 24940, asOrganization: "Hetzner Online GmbH" };
    const res = await call("/check", post(checkRequest("2.1.0", "x64", usage), { cf }));
    expect(((await res.json()) as { usage: string }).usage).toBe("saved");
    expect(points[0]!.blobs![3]).toBe("opt-in");
    const row = sqlite.query("SELECT * FROM reports").get() as Record<string, unknown>;
    expect(row).toEqual({
      id: ID, day: "2026-11-28", version: "2.1.0", channel: "stable", arch: "x64", cloudpanel: "2.5.4",
      addons: '["dns","firewall"]', activity: '{"dns":{"list":3},"firewall":{"set":1}}', country: "DE", asn: 24940, network: "Hetzner Online GmbH",
    });
    expect(JSON.stringify(row)).not.toContain(points[0]!.indexes![0]!);

    // A second send the same day adds its counts to the same row.
    await call("/check", post(checkRequest("2.1.0", "x64", { ...usage, activity: { dns: { list: 2 } } }), { cf }));
    expect((sqlite.query("SELECT activity FROM reports").get() as { activity: string }).activity).toBe('{"dns":{"list":5},"firewall":{"set":1}}');
    expect(sqlite.query("SELECT count(*) AS n FROM reports").get()).toEqual({ n: 1 });
  });

  test("one install ID per address a day: made-up IDs from the same /64 are refused", async () => {
    const { call, sqlite } = setup();
    expect((await (await call("/check", { ...post(checkRequest("2.1.0", "x64", usage)), ip: "2001:db8:1:2::10" })).json() as { usage: string }).usage).toBe("saved");
    const other = { ...usage, id: "f".repeat(32) };
    const res = await call("/check", { ...post(checkRequest("2.1.0", "x64", other)), ip: "2001:db8:1:2:ffff::1" });
    expect(await res.json()).toMatchObject({ update: true, usage: "refused" });
    expect(sqlite.query("SELECT id FROM reports").all()).toEqual([{ id: ID }]);
  });

  test("names off the allowlist are dropped, counts clamped, malformed usage refused but the check answered", async () => {
    const { call, sqlite } = setup();
    const noisy = { ...usage, addons: ["dns", "example.com", "dns"], activity: { dns: { list: 99_999, "rm -rf": 1 }, "site.example": { list: 1 }, git: { deploy: 1.5 } } };
    expect((await (await call("/check", post(checkRequest("2.1.0", "x64", noisy)))).json() as { usage: string }).usage).toBe("saved");
    expect(sqlite.query("SELECT addons, activity FROM reports").get()).toEqual({ addons: '["dns"]', activity: '{"dns":{"list":10000}}' });

    const { call: call2, points } = setup();
    const res = await call2("/check", post({ ...checkRequest("2.1.0", "x64"), usage: { id: "not-hex", addons: [], activity: {}, cloudpanel: null } }));
    expect(await res.json()).toMatchObject({ update: true, usage: "refused" });
    expect(points[0]!.blobs![3]).toBe("basic");
  });
});

test("before the first migration, /check still answers and /stats reports D1", async () => {
  const { call, env, deps, points } = setup({ env: { DB: fakeD1(false).db } });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const res = await call("/check", post(checkRequest("2.1.0", "x64", usage)));
  const reported = logged.mock.calls.length;
  logged.mockRestore();
  expect(reported).toBeGreaterThan(0);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ latest: "2.2.0", update: true, usage: "refused" });
  expect(points[0]!.blobs![3]).toBe("basic");
  const stats = await collectStats(env, { ...deps, fetch: (async () => Response.json({ data: [] })) as unknown as typeof fetch });
  expect(stats.errors.some((error) => error.startsWith("D1:"))).toBe(true);
});

test("no route tells whether an install ID exists", async () => {
  const { call } = setup();
  const answer = async (id: string, ip: string) => {
    const res = await call("/check", { ...post(checkRequest("2.1.0", "x64", { ...usage, id })), ip });
    return { status: res.status, body: await res.text() };
  };
  await answer(ID, "203.0.113.7");
  expect(await answer(ID, "203.0.113.8")).toEqual(await answer("e".repeat(32), "203.0.113.9"));
  const forget = await call("/forget", post({ id: ID }));
  expect(await forget.text()).toBe("page");
});

describe("counting servers", () => {
  test("the daily hash is keyed by a random secret per day that KV expires after two days", async () => {
    const { env, kv } = setup();
    const a = await dailyHash(env, "203.0.113.7", "2026-11-28");
    expect(await dailyHash(env, "203.0.113.7", "2026-11-28")).toBe(a);
    expect(await dailyHash(env, "203.0.113.8", "2026-11-28")).not.toBe(a);
    const b = await dailyHash(env, "203.0.113.7", "2026-11-29");
    expect(b).not.toBe(a);
    expect([...kv.keys()].sort()).toEqual(["hmac:2026-11-28", "hmac:2026-11-29"]);
    expect(kv.get("hmac:2026-11-28")!.ttl).toBe(172_800);
    expect(kv.get("hmac:2026-11-28")!.value).toMatch(/^[0-9a-f]{64}$/);
  });

  test("IPv6 addresses are grouped to their /64", () => {
    expect(addressGroup("203.0.113.7")).toBe("203.0.113.7");
    expect(addressGroup("2001:db8:1:2::10")).toBe("2001:db8:1:2::/64");
    expect(addressGroup("2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(addressGroup("2001:db8::1")).toBe("2001:db8:0:0::/64");
  });
});

describe("release policy", () => {
  const check = { version: "2.1.0", channel: "stable" as const, arch: "x64" };
  test("hold, stage and urgent", () => {
    expect(decide(RELEASES, check, { hold: ["2.2.0"] }, 0)).toEqual({ latest: "2.1.0", update: false, urgent: false });
    expect(decide(RELEASES, check, { stage: { "2.2.0": 25 } }, 24)).toMatchObject({ latest: "2.2.0", update: true });
    expect(decide(RELEASES, check, { stage: { "2.2.0": 25 } }, 25)).toMatchObject({ latest: "2.1.0", update: false });
    expect(decide(RELEASES, check, { urgent: ["2.2.0"] }, 0)).toEqual({ latest: "2.2.0", update: true, urgent: true });
    expect(decide(RELEASES, { ...check, version: "2.2.0" }, { urgent: ["2.2.0"] }, 0).urgent).toBe(false);
    const lines = [{ tag_name: "v2.3.0", draft: false, prerelease: false }, { tag_name: "v2.2.2", draft: false, prerelease: false }, { tag_name: "v2.2.1", draft: false, prerelease: false }, ...RELEASES.slice(1)];
    const onLine = { ...check, version: "2.2.0" };
    expect(decide(lines, onLine, { urgent: ["2.2.1"] }, 0)).toEqual({ latest: "2.3.0", update: true, urgent: true });
    expect(decide(lines, onLine, { urgent: ["2.3.0"] }, 0)).toEqual({ latest: "2.3.0", update: true, urgent: true });
    const marked = lines.map((release) => release.tag_name === "v2.2.1" ? { ...release, urgent: true } : release);
    expect(decide(marked, onLine, {}, 0)).toEqual({ latest: "2.3.0", update: true, urgent: true });
    expect(decide(marked, onLine, { hold: ["2.2.2"] }, 0)).toEqual({ latest: "2.3.0", update: true, urgent: true });
    expect(decide(lines, onLine, { urgent: ["2.2.1"], hold: ["2.2.1", "2.2.2"] }, 0)).toEqual({ latest: "2.3.0", update: true, urgent: true });
  });

  const save = (sqlite: Database, policy: string) =>
    sqlite.query("INSERT INTO release_policy (id, policy, updated_by, updated_at) VALUES (1, ?, 'a@example.com', '2026-11-28T09:00:00Z')").run(policy);

  test("/check applies the policy saved in D1, and none when the row is malformed or D1 fails", async () => {
    const t = setup();
    const changed = () => t.cache.store.delete("https://clp.7he.dev/__policy");
    save(t.sqlite, JSON.stringify({ hold: ["2.2.0"] }));
    expect(await (await t.call("/check", post(checkRequest("2.1.0", "x64")))).json()).toMatchObject({ latest: "2.1.0", update: false });
    t.sqlite.query("UPDATE release_policy SET policy = ?").run(JSON.stringify({ urgent: ["2.2.0"] }));
    // Read from D1 at most once a minute.
    expect(t.cache.store.get("https://clp.7he.dev/__policy")!.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(await (await t.call("/check", post(checkRequest("2.1.0", "x64")))).json()).toMatchObject({ latest: "2.1.0", update: false });
    changed();
    expect(await (await t.call("/check", post(checkRequest("2.1.0", "x64")))).json()).toMatchObject({ latest: "2.2.0", update: true, urgent: true });

    const logged = spyOn(console, "error").mockImplementation(() => {});
    t.sqlite.query("UPDATE release_policy SET policy = ?").run(JSON.stringify({ hold: ["2.2.0"], extra: 1 }));
    changed();
    expect(await (await t.call("/check", post(checkRequest("2.1.0", "x64")))).json()).toMatchObject({ latest: "2.2.0", update: true, urgent: false });
    // A failed read is not kept.
    expect(t.cache.store.has("https://clp.7he.dev/__policy")).toBe(false);
    t.sqlite.query("DROP TABLE release_policy").run();
    expect(await (await t.call("/check", post(checkRequest("2.1.0", "x64")))).json()).toMatchObject({ latest: "2.2.0", update: true, urgent: false });
    logged.mockRestore();
  });

  test("parsePolicy accepts only what the form saves", () => {
    expect(parsePolicy({ hold: ["2.3.0"], stage: { "2.3.0": 25 }, urgent: ["2.2.1"] })).toEqual({ hold: ["2.3.0"], stage: { "2.3.0": 25 }, urgent: ["2.2.1"] });
    expect(parsePolicy({})).toEqual({ hold: [], stage: {}, urgent: [] });
    for (const bad of [null, [], { hold: "2.3.0" }, { hold: ["v2.3.0"] }, { stage: { "2.3.0": 101 } }, { stage: { "2.3.0": 2.5 } }, { urgent: ["2.3.0-rc.1"] }, { other: [] }]) {
      expect(parsePolicy(bad)).toBeNull();
    }
  });

  test("parsePolicyForm reads rows, skips removed and blank ones, and refuses anything else", () => {
    const form = (fields: Record<string, string>) => new URLSearchParams(fields);
    expect(parsePolicyForm(form({
      "version.0": "2.3.0", "hold.0": "on", "stage.0": "",
      "version.1": "2.2.1", "stage.1": "25", "urgent.1": "on",
      "version.2": "2.2.0", "urgent.2": "on", "remove.2": "on",
      "version.3": "", "stage.3": "",
    }))).toEqual({ hold: ["2.3.0"], stage: { "2.2.1": 25 }, urgent: ["2.2.1"] });
    expect(parsePolicyForm(form({ "version.0": " 2.4.0 ", "stage.0": "0" }))).toEqual({ hold: [], stage: { "2.4.0": 0 }, urgent: [] });
    for (const [fields, reason] of [
      [{ "version.0": "2.3.0", "hold.0": "on", note: "x" }, "unknown field note"],
      [{ "version.0": "v2.3.0", "hold.0": "on" }, "v2.3.0 is not a version such as 2.3.0"],
      [{ "version.0": "2.3.0-rc.1", "hold.0": "on" }, "2.3.0-rc.1 is not a version such as 2.3.0"],
      [{ "version.0": "2.3.0", "stage.0": "101" }, "a staged share is a whole percentage from 0 to 100"],
      [{ "version.0": "2.3.0", "stage.0": "2.5" }, "a staged share is a whole percentage from 0 to 100"],
      [{ "version.0": "2.3.0", "hold.0": "yes" }, "hold must be on or absent"],
      [{ "version.0": "2.3.0", "hold.0": "on", "version.1": "2.3.0", "urgent.1": "on" }, "2.3.0 is listed twice"],
      [{ "version.0": "2.3.0" }, "2.3.0 sets nothing; tick Remove to drop it"],
      [{ "version.0": "", "hold.0": "on" }, "a row with a setting needs a version"],
      [{ [`version.${MAX_POLICY_VERSIONS + 1}`]: "2.3.0", [`hold.${MAX_POLICY_VERSIONS + 1}`]: "on" }, `at most ${MAX_POLICY_VERSIONS} versions`],
    ] as [Record<string, string>, string][]) expect(parsePolicyForm(form(fields))).toBe(reason);
    expect(parsePolicyForm(new URLSearchParams("version.0=2.3.0&hold.0=on&hold.0=on"))).toBe("hold.0 is sent twice");
  });
});

test("parseCheck and trimReleases keep only what they read", () => {
  expect(parseCheck({ version: "2.1.0", channel: "stable", arch: "x64", extra: "x" }, allowlist)).toEqual({ check: { version: "2.1.0", channel: "stable", arch: "x64" }, usageMalformed: false });
  expect(trimReleases([{ tag_name: "v1.0.0", draft: false, prerelease: false, body: "notes" }, { nope: 1 }])).toEqual([{ tag_name: "v1.0.0", draft: false, prerelease: false }]);
  expect(trimReleases([{ tag_name: "v1.0.1", name: "v1.0.1 Urgent", draft: false, prerelease: false }, { tag_name: "v1.0.0", name: "v1.0.0", body: "urgent updates", draft: false, prerelease: false }]))
    .toEqual([{ tag_name: "v1.0.1", draft: false, prerelease: false, urgent: true }, { tag_name: "v1.0.0", draft: false, prerelease: false }]);
});

test("readCapped stops reading a body without Content-Length once it passes the cap", async () => {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(1024));
      if (pulled > 50) controller.close();
    },
  });
  const request = new Request("https://clp.7he.dev/check", { method: "POST", body: stream, duplex: "half" } as RequestInit);
  expect(await readCapped(request, 2048)).toBeNull();
  expect(pulled).toBeLessThan(10);
  expect(await readCapped(new Request("https://x", { method: "POST", body: "abc" }), 2048)).toEqual(new TextEncoder().encode("abc"));
});

test("the allowlist is the catalog's addons and lib/usage-actions.ts's actions", () => {
  const actions = countedActions();
  expect(Object.keys(actions).every((addon) => ADDON_NAMES.includes(addon))).toBe(true);
  expect(Object.values(actions).flat().every((verb) => /^[a-z][a-z0-9-]*$/.test(verb))).toBe(true);
});

describe("statistics", () => {
  const analyticsRows = (sql: string) => {
    if (sql.includes("blob4 = 'install-script'")) return [{ day: "2026-11-27 00:00:00", visits: 12, unique_visitors: 7 }, { day: "2026-11-28 00:00:00", visits: 3, unique_visitors: 2 }];
    if (sql.includes("blob4 AS key")) return [{ day: "2026-11-27 00:00:00", key: "opt-in", servers: 1 }, { day: "2026-11-27 00:00:00", key: "basic", servers: 3 }];
    if (sql.includes("blob1 AS key")) return [{ day: "2026-11-27 00:00:00", key: "2.2.0", servers: 3 }, { day: "2026-11-27 00:00:00", key: "2.1.0", servers: 1 }];
    if (sql.includes("blob2 AS key")) return [{ day: "2026-11-27 00:00:00", key: "stable", servers: 4 }];
    if (sql.includes("blob3 AS key")) return [{ day: "2026-11-27 00:00:00", key: "x64", servers: 4 }];
    return [{ day: "2026-11-27 00:00:00", servers: 4 }];
  };
  const upstream = async (url: string, init?: RequestInit) => {
    if (url.includes("analytics_engine")) return Response.json({ data: analyticsRows(String(init?.body)) });
    return Response.json(RELEASES);
  };
  const env = { CF_ACCOUNT_ID: "acct", CF_ANALYTICS_TOKEN: "tok" };

  test("the roll-up keeps Analytics Engine and opt-in totals per day, and prunes", async () => {
    const t = setup({ now: "2026-11-27T10:00:00Z", upstream, env });
    await t.call("/check", post(checkRequest("2.1.0", "x64", usage), { cf: { country: "DE", asn: 24940, asOrganization: "Hetzner" } }));
    t.sqlite.query("INSERT INTO reports (id, day, version, channel, arch, addons, activity) VALUES ('old', '2026-01-01', '2.0.0', 'stable', 'x64', '[]', '{}')").run();
    t.setNow("2026-11-28T00:20:00Z");
    await rollUp(t.env, t.deps);
    const daily = t.sqlite.query("SELECT metric, key, value FROM daily WHERE day = '2026-11-27' ORDER BY metric, key").all();
    expect(daily).toContainEqual({ metric: "servers", key: "", value: 4 });
    expect(daily).toContainEqual({ metric: "tier", key: "opt-in", value: 1 });
    expect(daily).toContainEqual({ metric: "install_script", key: "", value: 12 });
    expect(daily).toContainEqual({ metric: "install_script", key: "unique", value: 7 });
    expect(daily).toContainEqual({ metric: "addon", key: "dns", value: 1 });
    expect(daily).toContainEqual({ metric: "country", key: "DE", value: 1 });
    expect(daily).toContainEqual({ metric: "network", key: "AS24940 Hetzner", value: 1 });
    expect(t.sqlite.query("SELECT id FROM reports").all()).toEqual([{ id: ID }]);
    expect(t.sqlite.query("SELECT count(*) AS n FROM reporters").get()).toEqual({ n: 0 });
    const sql = t.calls.filter((c) => c.url.includes("analytics_engine")).map((c) => String(c.init?.body));
    expect(sql[0]).toContain("count(DISTINCT index1)");
    expect(sql[0]).toContain("blob4 IN ('basic', 'opt-in')");
    expect(sql[0]).toContain("toDateTime('2026-11-21 00:00:00')");
    expect(sql.some((q) => q.includes("blob4 = 'install-script'") && q.includes("SUM(_sample_interval)"))).toBe(true);
  });

  test("the roll-up writes many totals in batches of 100, and one failing Analytics Engine query loses only its own", async () => {
    const t = setup({
      now: "2026-11-28T00:20:00Z", env,
      upstream: (url, init) => String(init?.body).includes("blob2 AS key") ? new Response("", { status: 500 }) : upstream(url, init),
    });
    const insert = t.sqlite.query("INSERT INTO reports (id, day, version, channel, arch, addons, activity, country, asn) VALUES (?, '2026-11-27', '2.2.0', 'stable', 'x64', '[]', '{}', 'DE', ?)");
    for (let i = 0; i < 250; i++) insert.run(`id-${i}`, 1000 + i);
    const sizes: number[] = [];
    const db: D1 = { prepare: (sql) => t.env.DB.prepare(sql), batch: (list) => { sizes.push(list.length); return t.env.DB.batch(list); } };
    const logged = spyOn(console, "error").mockImplementation(() => {});
    await rollUp({ ...t.env, DB: db }, t.deps);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
    expect(sizes.slice(0, -1).every((size) => size === 100)).toBe(true);
    expect(sizes.length).toBeGreaterThan(2);
    const count = (metric: string) => (t.sqlite.query("SELECT count(*) AS n FROM daily WHERE metric = ?").get(metric) as { n: number }).n;
    expect([count("network"), count("channel"), count("version"), count("install_script")]).toEqual([250, 0, 2, 4]);
    const stats = await collectStats(t.env, t.deps);
    expect(stats.errors).toEqual(["Analytics Engine: Analytics Engine answered 500"]);
    expect(stats.split.version).toHaveLength(2);
    expect(stats.networks).toHaveLength(25);
  });

  test("selecting reports by day uses the index", () => {
    const { sqlite } = fakeD1();
    const plan = sqlite.query("EXPLAIN QUERY PLAN SELECT id FROM reports WHERE day >= '2026-11-01'").all() as { detail: string }[];
    expect(plan[0]!.detail).toContain("idx_reports_day");
  });

  // One key for the file: the Worker keeps the certs it fetched for an hour.
  const team = "team.cloudflareaccess.com";
  const pair = crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const b64 = (value: string | ArrayBuffer) => Buffer.from(typeof value === "string" ? value : new Uint8Array(value)).toString("base64url");
  const sign = async (claims: Record<string, unknown>) => {
    const head = b64(JSON.stringify({ alg: "RS256", kid: "k1" }));
    const body = b64(JSON.stringify(claims));
    return `${head}.${body}.${b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", (await pair).privateKey, new TextEncoder().encode(`${head}.${body}`)))}`;
  };
  const exp = Date.parse("2026-11-28T11:00:00Z") / 1000;
  const accessSetup = async () => {
    const jwk = { ...(await crypto.subtle.exportKey("jwk", (await pair).publicKey)), kid: "k1" };
    return setup({
      now: "2026-11-28T10:00:00Z",
      env: { ...env, ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: "aud1" },
      upstream: async (url, init) => url.endsWith("/cdn-cgi/access/certs") ? Response.json({ keys: [jwk] }) : upstream(url, init),
    });
  };

  test("/stats needs a valid Access JWT, then shows servers, splits, opt-in rate and medians", async () => {
    const t = await accessSetup();
    const good = await sign({ aud: ["aud1"], exp, iss: `https://${team}` });
    expect((await t.call("/stats")).status).toBe(403);
    expect((await t.call("/stats", { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } })).status).toBe(403);
    expect((await t.call("/stats", { headers: { "Cf-Access-Jwt-Assertion": await sign({ aud: ["other"], exp, iss: `https://${team}` }) } })).status).toBe(403);
    expect((await t.call("/stats", { headers: { "Cf-Access-Jwt-Assertion": await sign({ aud: ["aud1"], exp: exp - 7200, iss: `https://${team}` }) } })).status).toBe(403);
    expect(await accessAllowed(new Request("https://clp.7he.dev/stats", { headers: { "Cf-Access-Jwt-Assertion": good } }), { ...t.env, ACCESS_AUD: undefined }, t.deps)).toBe(false);

    await t.call("/check", post(checkRequest("2.1.0", "x64", usage), { cf: { country: "DE" } }));
    await t.call("/check", { ...post(checkRequest("2.1.0", "x64", { ...usage, id: "e".repeat(32), activity: { dns: { list: 7 } } })), ip: "198.51.100.1" });
    const res = await t.call("/stats", { headers: { "Cf-Access-Jwt-Assertion": good } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    const stats = await collectStats(t.env, t.deps);
    expect(stats.days.find((day) => day.day === "2026-11-27")).toEqual({ day: "2026-11-27", servers: 4, optIn: 1 });
    expect(stats.split.version).toEqual([{ key: "2.2.0", servers: 3 }, { key: "2.1.0", servers: 1 }]);
    expect(stats.optInServers).toBe(2);
    expect(stats.addons).toEqual([{ addon: "dns", share: 1 }, { addon: "firewall", share: 1 }]);
    expect(stats.activity).toContainEqual({ addon: "dns", share: 1, median: 5 });
    expect(stats.activity).toContainEqual({ addon: "firewall", share: 0.5, median: 1 });
    expect(stats.countries).toContainEqual({ key: "DE", servers: 1 });
    const html = await res.text();
    expect(html).toContain("Servers per day");
    expect(html).toContain("install.sh visits per day");
    expect(html).toContain("<b>15</b><span class=\"muted\">install.sh visits, 30 days (3 today)</span>");
    expect(html).toContain("2026-11-27: 12 visits (7 unique)");
    expect(html).toContain("25%");
    expect(statsHtml({ ...stats, errors: ["<x>"] })).toContain("&lt;x&gt;");
    const quiet = statsHtml({ ...stats, today: "2026-11-28", days: [{ day: "2026-11-26", servers: 9, optIn: 0 }, { day: "2026-11-27", servers: 4, optIn: 1 }] });
    expect(quiet).toContain("<b>4</b><span class=\"muted\">servers, 2026-11-27</span>");
    expect(quiet).toContain("<b>0</b><span class=\"muted\">servers so far today</span>");

    // 30-day tile counts exactly 30 calendar dates (Oct 30..Nov 28, excluding Oct 29), and the chart fills gaps within 90 days.
    const bounded = statsHtml({
      ...stats,
      today: "2026-11-28",
      installScript: [
        { day: "2026-08-01", visits: 99, unique: 50 },
        { day: "2026-10-29", visits: 10, unique: 5 },
        { day: "2026-10-30", visits: 4, unique: 3 },
        { day: "2026-11-26", visits: 2, unique: 2 },
        { day: "2026-11-28", visits: 3, unique: 2 },
      ],
    });
    expect(bounded).toContain("<b>9</b><span class=\"muted\">install.sh visits, 30 days (3 today)</span>");
    expect(bounded).not.toContain("2026-08-01");
    expect(bounded).toContain("2026-10-29: 10 visits (5 unique)");
    expect(bounded).toContain("2026-11-27: 0 visits (0 unique)");
    expect(bounded).toContain('aria-label="install.sh visits per day, last 31 days, peak 10"');
  });

  test("saving the release policy clears the one /check kept", async () => {
    const t = await accessSetup();
    const token = await sign({ aud: ["aud1"], exp, iss: `https://${team}`, email: "maintainer@example.com" });
    const urgent = async () => (await (await t.call("/check", post(checkRequest("2.1.0", "x64")))).json() as { urgent: boolean }).urgent;
    expect(await urgent()).toBe(false);
    const res = await t.call("/stats/policy", {
      method: "POST", body: "expected_updated_at=&version.0=2.2.0&urgent.0=on",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://clp.7he.dev", "Cf-Access-Jwt-Assertion": token },
    });
    expect(res.status).toBe(303);
    expect(await urgent()).toBe(true);
  });

  test("the release policy is shown on /stats and saved only by a POST with Access, an email and this site's Origin", async () => {
    const t = await accessSetup();
    const token = await sign({ aud: ["aud1"], exp, iss: `https://${team}`, email: "maintainer@example.com" });
    const form = (body: string, headers: Record<string, string> = {}) => ({
      method: "POST", body,
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://clp.7he.dev", "Cf-Access-Jwt-Assertion": token, ...headers },
    });
    const saved = () => t.sqlite.query("SELECT policy, updated_by, updated_at FROM release_policy").all();
    const body = "expected_updated_at=&version.0=2.3.0&hold.0=on&version.1=2.2.1&stage.1=25&urgent.1=on&version.2=&stage.2=";

    expect((await t.call("/stats/policy", form(body, { "Cf-Access-Jwt-Assertion": "" }))).status).toBe(403);
    expect((await t.call("/stats/policy", form(body, { Origin: "https://evil.example" }))).status).toBe(403);
    expect((await t.call("/stats/policy", { ...form(body), headers: { "Content-Type": "application/x-www-form-urlencoded", "Cf-Access-Jwt-Assertion": token } })).status).toBe(403);
    const noEmail = await sign({ aud: ["aud1"], exp, iss: `https://${team}` });
    expect((await t.call("/stats/policy", form(body, { "Cf-Access-Jwt-Assertion": noEmail }))).status).toBe(403);
    expect((await t.call("/stats/policy", form(JSON.stringify({ hold: ["2.3.0"] }), { "Content-Type": "application/json" }))).status).toBe(415);
    expect((await t.call("/stats/policy", form("version.0=2.3.0&hold.0=on"))).status).toBe(400);
    expect((await t.call("/stats/policy", form("expected_updated_at=&version.0=2.3.0&hold.0=on&evil=1"))).status).toBe(400);
    expect((await t.call("/stats/policy", form(`expected_updated_at=&version.0=2.3.0&hold.0=on&pad=${"x".repeat(MAX_BODY_BYTES)}`))).status).toBe(413);
    expect((await t.call("/stats/policy", { headers: { "Cf-Access-Jwt-Assertion": token } })).status).toBe(405);
    expect((await t.call("/stats", { headers: { "Cf-Access-Jwt-Assertion": token } })).status).toBe(200);
    expect(saved()).toEqual([]);

    const res = await t.call("/stats/policy", form(body));
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/stats#policy");
    expect(saved()).toEqual([{ policy: JSON.stringify({ hold: ["2.3.0"], stage: { "2.2.1": 25 }, urgent: ["2.2.1"] }), updated_by: "maintainer@example.com", updated_at: "2026-11-28T10:00:00.000Z" }]);
    const html = await (await t.call("/stats", { headers: { "Cf-Access-Jwt-Assertion": token } })).text();
    expect(html).toContain('<form method="post" action="/stats/policy"><input type="hidden" name="expected_updated_at" value="2026-11-28T10:00:00.000Z">');
    expect(html).toContain("Saved by maintainer@example.com, 2026-11-28 10:00 UTC.");
    expect(html).toContain('name="version.0" value="2.3.0"');
    expect(html).toContain('name="stage.1" min="0" max="100" step="1" value="25"');
    expect(html).toContain('name="version.2" placeholder="Add a version"');

    // A stale tab that still has empty expected_updated_at is rejected with 409 and shown the current policy.
    const staleCreate = await t.call("/stats/policy", form("expected_updated_at=&version.0=2.2.2&urgent.0=on"));
    expect(staleCreate.status).toBe(409);
    const staleCreateHtml = await staleCreate.text();
    expect(staleCreateHtml).toContain("changed while this page was open");
    expect(staleCreateHtml).toContain('name="version.0" value="2.3.0"');
    expect((saved()[0] as { policy: string }).policy).toBe(JSON.stringify({ hold: ["2.3.0"], stage: { "2.2.1": 25 }, urgent: ["2.2.1"] }));

    // A second save updates the policy; a stale save carrying the previous timestamp is rejected with 409.
    const update1 = await t.call("/stats/policy", form("expected_updated_at=2026-11-28T10:00:00.000Z&version.0=2.3.0&hold.0=on"));
    expect(update1.status).toBe(303);
    const afterUpdate1 = saved()[0] as { policy: string; updated_at: string };
    expect(afterUpdate1.policy).toBe(JSON.stringify({ hold: ["2.3.0"], stage: {}, urgent: [] }));
    expect(afterUpdate1.updated_at).not.toBe("2026-11-28T10:00:00.000Z");

    const staleUpdate = await t.call("/stats/policy", form("expected_updated_at=2026-11-28T10:00:00.000Z&version.0=2.2.1&urgent.0=on"));
    expect(staleUpdate.status).toBe(409);
    const staleUpdateHtml = await staleUpdate.text();
    expect(staleUpdateHtml).toContain("changed while this page was open");
    expect(staleUpdateHtml).toContain(`value="${afterUpdate1.updated_at}"`);
    expect(staleUpdateHtml).toContain('name="version.0" value="2.3.0"');
    expect((saved()[0] as { policy: string }).policy).toBe(JSON.stringify({ hold: ["2.3.0"], stage: {}, urgent: [] }));

    // Removing every version with the current expected_updated_at saves an empty policy.
    expect((await t.call("/stats/policy", form(`expected_updated_at=${encodeURIComponent(afterUpdate1.updated_at)}&version.0=2.3.0&hold.0=on&remove.0=on`))).status).toBe(303);
    expect((saved()[0] as { policy: string }).policy).toBe(JSON.stringify({ hold: [], stage: {}, urgent: [] }));
  });

  test("/stats withholds the policy form when reading the saved policy fails, but allows creation when no row exists", async () => {
    const t = await accessSetup();
    const token = await sign({ aud: ["aud1"], exp, iss: `https://${team}`, email: "maintainer@example.com" });

    // No row yet: form is rendered so an initial policy can be created.
    const emptyHtml = await (await t.call("/stats", { headers: { "Cf-Access-Jwt-Assertion": token } })).text();
    expect(emptyHtml).toContain('<form method="post" action="/stats/policy">');

    // Malformed row: read throws and /stats withholds the form.
    t.sqlite.query("INSERT INTO release_policy (id, policy, updated_by, updated_at) VALUES (1, ?, 'a@b.c', '2026-11-28T10:00:00Z')").run(JSON.stringify({ unknown: 1 }));
    const malformedStats = await collectStats(t.env, t.deps);
    expect(malformedStats.policy).toBeNull();
    expect(malformedStats.policyError).toContain("malformed");
    const malformedHtml = statsHtml(malformedStats);
    expect(malformedHtml).not.toContain('<form method="post" action="/stats/policy">');
    expect(malformedHtml).toContain("Could not load the saved release policy");

    // Transient D1 read failure: /stats withholds the form so unseen settings cannot be overwritten.
    const failingDb = (error: Error): D1 => ({
      batch: (statements) => t.env.DB.batch(statements),
      prepare(sql: string) {
        if (sql.includes("release_policy")) {
          const stmt = {
            bind() { return stmt; },
            run: async () => { throw error; },
            first: async () => { throw error; },
            all: async () => { throw error; },
          };
          return stmt;
        }
        return t.env.DB.prepare(sql);
      },
    });
    const failedStats = await collectStats({ ...t.env, DB: failingDb(new Error("D1 unavailable")) }, t.deps);
    expect(failedStats.policy).toBeNull();
    expect(failedStats.policyError).toBe("D1 unavailable");
    const failedHtml = statsHtml(failedStats);
    expect(failedHtml).not.toContain('<form method="post" action="/stats/policy">');
    expect(failedHtml).toContain("D1 unavailable");

    // Empty error message still counts as a failed read and withholds the form.
    const silentStats = await collectStats({ ...t.env, DB: failingDb(new Error("")) }, t.deps);
    expect(silentStats.policy).toBeNull();
    expect(silentStats.policyError).toBe("");
    const silentHtml = statsHtml(silentStats);
    expect(silentHtml).not.toContain('<form method="post" action="/stats/policy">');
    expect(silentHtml).toContain("Could not load the saved release policy.");
  });

  test("GET /install.sh serves the static asset, counts visits with the daily hash, and pings GitHub in the background", async () => {
    const t = setup({
      now: "2026-11-28T10:00:00Z",
      env: { GITHUB_TOKEN: "gh-secret" },
      upstream: (url) => {
        if (url === "https://github.com/7heMech/cloudpanel-addons/releases/latest/download/install.sh") {
          return new Response(null, { status: 302, headers: { Location: "https://github.com/7heMech/cloudpanel-addons/releases/download/v2.2.0/install.sh" } });
        }
        if (url === "https://github.com/7heMech/cloudpanel-addons/releases/download/v2.2.0/install.sh") {
          return new Response(null, { status: 302, headers: { Location: "https://release-assets.githubusercontent.com/signed-blob" } });
        }
        return Response.json(RELEASES);
      },
    });
    const getRes = await t.call("/install.sh", { ip: "203.0.113.10" });
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe("page");
    expect(t.points).toHaveLength(1);
    expect(t.points[0]!.blobs).toEqual(["", "", "", "install-script"]);
    expect(t.points[0]!.doubles).toEqual([1]);
    expect(t.points[0]!.indexes?.[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(t.points[0]!.indexes?.[0]).not.toContain("203.0.113.10");
    expect(t.calls.map((c) => c.url)).toEqual([
      "https://github.com/7heMech/cloudpanel-addons/releases/latest/download/install.sh",
      "https://github.com/7heMech/cloudpanel-addons/releases/download/v2.2.0/install.sh",
    ]);
    for (const call of t.calls) {
      expect(call.init?.redirect).toBe("manual");
      expect((call.init?.headers as Record<string, string>)?.Authorization).toBeUndefined();
    }

    const headRes = await t.call("/install.sh", { method: "HEAD", ip: "203.0.113.10" });
    expect(headRes.status).toBe(200);
    expect(t.points).toHaveLength(1);
    expect(t.calls).toHaveLength(2);

    // Repeat GET from the same IP on the same day still counts in Analytics Engine but skips a duplicate GitHub ping.
    const repeatRes = await t.call("/install.sh", { ip: "203.0.113.10" });
    expect(repeatRes.status).toBe(200);
    expect(t.points).toHaveLength(2);
    expect(t.calls).toHaveLength(2);

    // A GitHub outage or unexpected redirect never breaks /install.sh or Analytics Engine counting.
    const down = setup({
      now: "2026-11-28T10:00:00Z",
      upstream: () => { throw new Error("GitHub unreachable"); },
    });
    const downRes = await down.call("/install.sh", { ip: "203.0.113.11" });
    expect(downRes.status).toBe(200);
    expect(await downRes.text()).toBe("page");
    expect(down.points).toHaveLength(1);
  });
});

describe("the R2 mirror", () => {
  const GITHUB = "https://github.com/7heMech/cloudpanel-addons/releases/download";
  const FILES = ["SHA256SUMS", "clp-addons-linux-x64"];
  const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
  const listing = new Map<string, string[]>();
  const body = (tag: string, name: string): string => name === "SHA256SUMS" ? (listing.get(tag) ?? []).map((file) => `${sha(body(tag, file))}  ${file}\n`).join("") : `${tag}:${name}`;
  const release = (tag: string, prerelease = false, draft = false, names = FILES, listed = names.filter((name) => name !== "SHA256SUMS")) => {
    listing.set(tag, listed);
    return { tag_name: tag, draft, prerelease, assets: names.map((name) => ({ name, size: body(tag, name).length })) };
  };
  const LIST = () => [release("v2.3.0-rc.1", true), release("v2.2.0"), release("v2.1.0"), release("v2.0.0")];
  const file = (url: string) => {
    const [tag, name] = url.slice(GITHUB.length + 1).split("/") as [string, string];
    return new Response(body(tag, name), { headers: { "Content-Length": String(body(tag, name).length) } });
  };
  const github = (list: unknown = LIST(), status = 200) => (url: string) =>
    url.startsWith(GITHUB) ? file(url) : status === 200 ? Response.json(list) : new Response("{}", { status });
  const complete = (sqlite: Database) => (sqlite.query("SELECT tag FROM mirrored ORDER BY tag").all() as { tag: string }[]).map((row) => row.tag);
  const saved = (sqlite: Database) => (sqlite.query("SELECT list FROM release_list").get() as { list: string } | null)?.list ?? null;
  const keys = (r2: { objects: Map<string, Uint8Array> }) => [...r2.objects.keys()].sort();
  const keysOf = (tags: string[]) => tags.flatMap((tag) => FILES.map((name) => `${tag}/${name}`)).sort();

  test("copies the whole keep set in one run, records it complete, and prunes everything outside it", async () => {
    let lease: unknown;
    const { env, deps, r2, sqlite } = setup({ upstream: (url) => { lease ??= sqlite.query("SELECT expires_at FROM mirror_lease").get(); return github()(url); } });
    for (const key of ["v1.0.0/SHA256SUMS", "v2.2.0-rc.3/SHA256SUMS", "v9.9.9-rc.1/x", "junk/file", "loose"]) r2.objects.set(key, new Uint8Array(1));
    sqlite.run("INSERT INTO mirrored VALUES ('v1.0.0', 'x'), ('v2.2.0-rc.3', 'x')");
    await mirror(env, deps);
    expect(keys(r2)).toEqual(keysOf(["v2.1.0", "v2.2.0", "v2.3.0-rc.1"]));
    expect(new TextDecoder().decode(r2.objects.get("v2.2.0/clp-addons-linux-x64"))).toBe("v2.2.0:clp-addons-linux-x64");
    expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0", "v2.3.0-rc.1"]);
    expect(r2.puts).toHaveLength(6);
    expect(JSON.parse(saved(sqlite)!)).toHaveLength(4);
    expect(lease).toEqual({ expires_at: "2026-11-28T10:12:00.000Z" });
    expect(sqlite.query("SELECT * FROM mirror_lease").all()).toEqual([]);
    await mirror(env, deps);
    expect(r2.puts).toHaveLength(6);
  });

  test("R2 refuses a file whose SHA-256 differs from SHA256SUMS; the release is never complete, and nothing is pruned", async () => {
    let tampered = true;
    const { env, deps, r2, sqlite } = setup({
      upstream: (url) => tampered && url.endsWith("v2.2.0/clp-addons-linux-x64") ? new Response("v2.2.0:clp-addons-linux-XXX", { headers: { "Content-Length": "27" } }) : github()(url),
    });
    r2.objects.set("v1.0.0/SHA256SUMS", new Uint8Array(1));
    await mirror(env, deps);
    expect(r2.puts).toContain("v2.2.0/clp-addons-linux-x64");
    expect(r2.deletes).toEqual([]);
    expect(r2.objects.has("v2.2.0/clp-addons-linux-x64")).toBe(false);
    expect(complete(sqlite)).toEqual(["v2.1.0", "v2.3.0-rc.1"]);
    expect(r2.objects.has("v1.0.0/SHA256SUMS")).toBe(true);
    tampered = false;
    await mirror(env, deps);
    expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0", "v2.3.0-rc.1"]);
    expect(r2.objects.has("v1.0.0/SHA256SUMS")).toBe(false);
  });

  test("a file at the wrong length is not stored, and nothing is pruned before the keep set is complete", async () => {
    let short = true;
    const { env, deps, r2, sqlite } = setup({
      upstream: (url) => short && url.endsWith("v2.2.0/clp-addons-linux-x64") ? new Response("short", { headers: { "Content-Length": "5" } }) : github()(url),
    });
    r2.objects.set("v1.0.0/SHA256SUMS", new Uint8Array(1));
    await mirror(env, deps);
    expect(complete(sqlite)).not.toContain("v2.2.0");
    expect(r2.objects.has("v2.2.0/clp-addons-linux-x64")).toBe(false);
    expect(r2.objects.has("v1.0.0/SHA256SUMS")).toBe(true);
    short = false;
    await mirror(env, deps);
    expect(complete(sqlite)).toContain("v2.2.0");
    expect(r2.objects.has("v1.0.0/SHA256SUMS")).toBe(false);
  });

  test("a release lacking SHA256SUMS, or whose SHA256SUMS names a missing file or omits a file it can list, is never complete; unlisted assets are part of it", async () => {
    for (const list of [
      [release("v2.2.0", false, false, ["clp-addons-linux-x64"]), release("v2.1.0")],
      [release("v2.2.0", false, false, FILES, ["clp-addons-linux-x64", "install.sh"]), release("v2.1.0")],
      [release("v2.2.0", false, false, [...FILES, "install.sh"], ["clp-addons-linux-x64"]), release("v2.1.0")],
    ]) {
      const { env, deps, r2, sqlite } = setup({ upstream: github(list) });
      r2.objects.set("v1.0.0/SHA256SUMS", new Uint8Array(1));
      await mirror(env, deps);
      await mirror(env, deps);
      expect(complete(sqlite)).toEqual(["v2.1.0"]);
      expect(r2.objects.has("v1.0.0/SHA256SUMS")).toBe(true);
    }
    const all = [...FILES, "attestations.jsonl", "SHA256SUMS.sig"];
    const { env, deps, r2, sqlite } = setup({ upstream: github([release("v2.2.0", false, false, all, ["clp-addons-linux-x64"]), release("v2.1.0")]) });
    await mirror(env, deps);
    expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0"]);
    expect(r2.objects.has("v2.2.0/SHA256SUMS.sig")).toBe(true);
    expect(r2.objects.has("v2.2.0/attestations.jsonl")).toBe(true);
    expect(r2.checked.filter((key) => key.startsWith("v2.2.0/"))).toEqual(["v2.2.0/clp-addons-linux-x64"]);
  });

  test("no copy starts near the run's deadline, and the next run finishes", async () => {
    const { env, deps, r2, sqlite, setNow } = setup({
      upstream: (url) => {
        if (url.startsWith(GITHUB)) setNow("2026-11-28T10:09:30Z");
        return github()(url);
      },
    });
    r2.objects.set("v1.0.0/SHA256SUMS", new Uint8Array(1));
    await mirror(env, deps);
    expect(r2.puts).toEqual(["v2.2.0/SHA256SUMS"]);
    expect(complete(sqlite)).toEqual([]);
    expect(r2.objects.has("v1.0.0/SHA256SUMS")).toBe(true);
    deps.now = () => new Date("2026-11-28T10:15:00Z");
    await mirror(env, deps);
    expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0", "v2.3.0-rc.1"]);
    expect(r2.objects.has("v1.0.0/SHA256SUMS")).toBe(false);
  });

  test("serves a complete release from R2 and falls back to the cache path otherwise", async () => {
    const { call, env, deps, calls, r2 } = setup({ upstream: github() });
    await call("/releases/v2.2.0/SHA256SUMS");
    expect(r2.puts).toHaveLength(0);
    await mirror(env, deps);
    calls.length = 0;
    const res = await call("/releases/v2.2.0/clp-addons-linux-x64");
    expect(await res.text()).toBe("v2.2.0:clp-addons-linux-x64");
    expect(res.headers.get("Content-Length")).toBe("27");
    expect((await call("/releases/v2.2.0/clp-addons-linux-x64", { method: "HEAD" })).status).toBe(200);
    expect((await call("/releases/v2.0.0/SHA256SUMS")).status).toBe(200);
    expect(calls.some((c) => c.url.startsWith(`${GITHUB}/v2.2.0`))).toBe(false);
    expect(calls.some((c) => c.url.startsWith(`${GITHUB}/v2.0.0`))).toBe(true);
    expect((await call("/releases/v9.9.9/SHA256SUMS")).status).toBe(404);
  });

  test("/check and /releases/latest answer from the saved list while GitHub is down", async () => {
    let down = false;
    const { call, env, deps, cache } = setup({ upstream: (url) => down ? new Response("", { status: 503 }) : github()(url) });
    await mirror(env, deps);
    cache.store.clear();
    down = true;
    expect(await (await call("/releases/latest")).text()).toBe("v2.2.0\n");
    expect(await (await call("/check", post(checkRequest("2.1.0", "x64")))).json()).toEqual({ latest: "2.2.0", update: true, urgent: false, usage: "none" });
  });

  test("a 200 with no usable release is not cached; requests use the saved list, else 502", async () => {
    let empty = false;
    const { call, env, deps, cache } = setup({ upstream: (url) => empty && !url.startsWith(GITHUB) ? Response.json([release("v2.3.0", false, true)]) : github()(url) });
    await mirror(env, deps);
    cache.store.clear();
    empty = true;
    expect(await (await call("/releases/latest")).text()).toBe("v2.2.0\n");
    expect(await (await call("/check", post(checkRequest("2.1.0", "x64")))).json()).toEqual({ latest: "2.2.0", update: true, urgent: false, usage: "none" });
    expect(cache.store.has("https://clp.7he.dev/__releases")).toBe(false);
    const bare = setup({ upstream: () => Response.json([]) });
    expect((await bare.call("/releases/latest")).status).toBe(502);
    expect((await bare.call("/check", post(checkRequest("2.1.0", "x64")))).status).toBe(502);
  });

  test("GitHub disappearing, or a 200 list missing part of the saved keep set, changes neither R2 nor the saved list", async () => {
    let answer: () => Response = () => new Response('{"message":"Not Found"}', { status: 404 });
    const { env, deps, r2, sqlite } = setup({ upstream: (url) => url.startsWith(GITHUB) ? github()(url) : answer() });
    await mirror(env, deps);
    expect(saved(sqlite)).toBeNull();
    expect(r2.puts).toEqual([]);
    answer = () => Response.json(LIST());
    await mirror(env, deps);
    const objects = keys(r2);
    const before = saved(sqlite);
    for (const gone of [
      () => new Response('{"message":"Not Found"}', { status: 404 }),
      () => new Response("", { status: 500 }),
      () => Response.json([]),
      () => Response.json({ message: "gone" }),
      () => Response.json([release("v2.3.0", false, true), release("v1.0.0")]),
      () => Response.json([release("v2.0.0")]),
      () => Response.json([release("v2.3.0-rc.1", true)]),
      () => Response.json([release("v2.3.0-rc.1", true), release("v2.2.0")]),
      () => Response.json([release("v2.2.0"), release("v2.1.0"), release("v2.0.0")]),
    ]) {
      answer = gone;
      await mirror(env, deps);
      expect(keys(r2)).toEqual(objects);
      expect(saved(sqlite)).toBe(before);
      expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0", "v2.3.0-rc.1"]);
    }
    expect(r2.deletes).toEqual([]);
  });

  test("a shorter 200 list that still holds the whole saved keep set is accepted", async () => {
    let list = LIST();
    const { env, deps, sqlite } = setup({ upstream: (url) => url.startsWith(GITHUB) ? github()(url) : Response.json(list) });
    await mirror(env, deps);
    list = [release("v2.3.0-rc.1", true), release("v2.2.0"), release("v2.1.0")];
    await mirror(env, deps);
    expect(JSON.parse(saved(sqlite)!)).toHaveLength(3);
    expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0", "v2.3.0-rc.1"]);
  });

  test("a yanked newest stable is accepted, dropped from R2 at once, and the keep set moves back", async () => {
    let list = [release("v2.3.0"), release("v2.2.0"), release("v2.1.0")];
    let down = false;
    const { call, env, deps, r2, sqlite } = setup({ upstream: (url) => down && url.startsWith(`${GITHUB}/v2.1.0`) ? new Response("", { status: 502 }) : url.startsWith(GITHUB) ? github()(url) : Response.json(list) });
    await mirror(env, deps);
    expect(complete(sqlite)).toEqual(["v2.2.0", "v2.3.0"]);
    list = [release("v2.3.0"), release("v2.1.0"), release("v2.0.0")];
    await mirror(env, deps);
    expect(JSON.parse(saved(sqlite)!)[1].tag_name).toBe("v2.2.0");
    list = [release("v2.2.0"), release("v2.1.0"), release("v2.0.0")];
    down = true;
    await mirror(env, deps);
    expect(JSON.parse(saved(sqlite)!)[0].tag_name).toBe("v2.2.0");
    expect(complete(sqlite)).toEqual(["v2.2.0"]);
    expect(keys(r2)).toEqual(keysOf(["v2.2.0"]));
    down = false;
    await mirror(env, deps);
    expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0"]);
    expect(keys(r2)).toEqual(keysOf(["v2.1.0", "v2.2.0"]));
    expect((await call("/releases/v2.3.0/SHA256SUMS")).status).toBe(404);

    const rc = setup({ upstream: (url) => url.startsWith(GITHUB) ? github()(url) : Response.json(list) });
    list = LIST();
    await mirror(rc.env, rc.deps);
    list = [release("v2.3.0-rc.1", true), release("v2.1.0"), release("v2.0.0")];
    await mirror(rc.env, rc.deps);
    expect(complete(rc.sqlite)).toEqual(["v2.0.0", "v2.1.0", "v2.3.0-rc.1"]);
    expect(keys(rc.r2)).toEqual(keysOf(["v2.0.0", "v2.1.0", "v2.3.0-rc.1"]));
  });

  test("a withdrawn newest pre-release is accepted once GitHub answers 404 for its tag", async () => {
    let list = LIST();
    let lookup = () => new Response("", { status: 500 });
    const { call, env, deps, r2, sqlite, calls } = setup({
      upstream: (url) => url.startsWith(GITHUB) ? github()(url) : url.endsWith("/releases/tags/v2.3.0-rc.1") ? lookup() : Response.json(list),
    });
    await mirror(env, deps);
    expect((await call("/releases/v2.3.0-rc.1/SHA256SUMS")).status).toBe(200);
    list = [release("v2.2.0"), release("v2.1.0"), release("v2.0.0")];
    for (const answer of [() => new Response("", { status: 500 }), () => Response.json({ draft: false }), () => { throw new Error("timed out"); }]) {
      lookup = answer;
      await mirror(env, deps);
      expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0", "v2.3.0-rc.1"]);
    }
    lookup = () => new Response('{"message":"Not Found"}', { status: 404 });
    // Two releases missing at once is no yank, whatever GitHub says of one.
    list = [release("v2.2.0"), release("v2.0.0")];
    await mirror(env, deps);
    expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0", "v2.3.0-rc.1"]);
    list = [release("v2.2.0"), release("v2.1.0"), release("v2.0.0")];
    await mirror(env, deps);
    expect(JSON.parse(saved(sqlite)!)[0].tag_name).toBe("v2.2.0");
    expect(complete(sqlite)).toEqual(["v2.1.0", "v2.2.0"]);
    expect(keys(r2)).toEqual(keysOf(["v2.1.0", "v2.2.0"]));
    expect((await call("/releases/v2.3.0-rc.1/SHA256SUMS")).status).toBe(404);
    expect(calls.some((c) => c.url === `${GITHUB}/v2.3.0-rc.1/SHA256SUMS` && c.init?.redirect === "follow")).toBe(true);
  });

  test("a yank stops serving with the new list, and its R2 files are removed by a later run when R2 fails", async () => {
    let list = [release("v2.3.0"), release("v2.2.0"), release("v2.1.0")];
    let down = false;
    const { call, env, deps, r2, sqlite } = setup({ upstream: (url) => down && url.startsWith(`${GITHUB}/v2.1.0`) ? new Response("", { status: 502 }) : url.startsWith(GITHUB) ? github()(url) : Response.json(list) });
    await mirror(env, deps);
    list = [release("v2.2.0"), release("v2.1.0"), release("v2.0.0")];
    down = true;
    const listObjects = r2.list;
    r2.list = async () => { throw new Error("R2 down"); };
    await mirror(env, deps);
    expect(JSON.parse(saved(sqlite)!)[0].tag_name).toBe("v2.2.0");
    expect(complete(sqlite)).toEqual(["v2.2.0"]);
    expect(sqlite.query("SELECT tag FROM withdrawn").all()).toEqual([{ tag: "v2.3.0" }]);
    expect(r2.objects.has("v2.3.0/SHA256SUMS")).toBe(true);
    expect((await call("/releases/v2.3.0/SHA256SUMS")).status).toBe(404);
    r2.list = listObjects;
    await mirror(env, deps);
    expect(keys(r2)).toEqual(keysOf(["v2.2.0"]));
    expect(sqlite.query("SELECT tag FROM withdrawn").all()).toEqual([]);
  });

  test("an object at the right length is reused only with the SHA-256 R2 checked at its put", async () => {
    const { env, deps, r2 } = setup({ upstream: github() });
    await mirror(env, deps);
    const key = "v2.2.0/clp-addons-linux-x64";
    r2.objects.set(key, new TextEncoder().encode("v2.2.0:clp-addons-linux-XXX"));
    r2.sums.delete(key);
    r2.puts.length = 0;
    await mirror(env, deps);
    expect(r2.puts).toEqual([key]);
    expect(new TextDecoder().decode(r2.objects.get(key))).toBe("v2.2.0:clp-addons-linux-x64");
  });

  test("a D1 error reading the saved list or taking the lease makes the run do nothing", async () => {
    for (const failing of ["FROM release_list", "INTO mirror_lease"]) {
      const { env, deps, r2, sqlite, calls } = setup({ upstream: github() });
      await mirror(env, deps);
      const objects = keys(r2);
      const before = saved(sqlite);
      const db = env.DB;
      env.DB = { ...db, prepare: (sql) => { if (sql.includes(failing)) throw new Error("D1 down"); return db.prepare(sql); } };
      calls.length = 0;
      await mirror(env, deps);
      expect(calls).toEqual([]);
      expect(keys(r2)).toEqual(objects);
      expect(saved(sqlite)).toBe(before);
      expect(r2.deletes).toEqual([]);
    }
  });

  test("a run skips while another holds the lease, and runs after it expires", async () => {
    const { env, deps, r2, sqlite, calls } = setup({ upstream: github() });
    sqlite.run("INSERT INTO mirror_lease VALUES (1, 'other', '2026-11-28T10:10:00.000Z')");
    await mirror(env, deps);
    expect(calls).toEqual([]);
    expect(sqlite.query("SELECT holder FROM mirror_lease").get()).toEqual({ holder: "other" });
    sqlite.run("UPDATE mirror_lease SET expires_at = '2026-11-28T09:59:59.000Z'");
    await mirror(env, deps);
    expect(r2.puts).toHaveLength(6);
    expect(sqlite.query("SELECT * FROM mirror_lease").all()).toEqual([]);
  });

  test("a stale run neither overwrites a newer saved list nor re-records or prunes once the list changed under it", async () => {
    const newer = JSON.stringify([{ tag_name: "v2.2.0", draft: false, prerelease: false }, { tag_name: "v2.1.0", draft: false, prerelease: false }]);
    const racing = setup({ upstream: github() });
    await mirror(racing.env, racing.deps);
    const puts = racing.r2.puts.length;
    racing.deps.fetch = (async (url: string) => {
      racing.sqlite.run("UPDATE release_list SET list = ?", [newer]);
      return Response.json([...LIST(), release("v2.4.0")]);
    }) as unknown as typeof fetch;
    await mirror(racing.env, racing.deps);
    expect(saved(racing.sqlite)).toBe(newer);
    expect(racing.r2.puts).toHaveLength(puts);

    const stale: { sqlite?: Database } = {};
    const run = setup({
      upstream: (url) => {
        if (url.startsWith(GITHUB)) {
          stale.sqlite!.run("UPDATE release_list SET list = ?", [newer]);
          stale.sqlite!.run("DELETE FROM mirrored");
        }
        return github()(url);
      },
    });
    stale.sqlite = run.sqlite;
    run.r2.objects.set("v1.0.0/SHA256SUMS", new Uint8Array(1));
    await mirror(run.env, run.deps);
    expect(run.r2.puts).toHaveLength(6);
    expect(complete(run.sqlite)).toEqual([]);
    expect(run.r2.objects.has("v1.0.0/SHA256SUMS")).toBe(true);
  });
});

test("runtimeDeps calls globalThis.fetch with globalThis as `this`, not `deps`", async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = (globalThis as Record<string, unknown>).caches;
  const store = fakeCache();
  const cache = {
    async match(this: unknown, request: Request) {
      if (this !== cache) throw new TypeError("Illegal invocation");
      return store.match(request);
    },
    async put(this: unknown, request: Request, response: Response) {
      if (this !== cache) throw new TypeError("Illegal invocation");
      return store.put(request, response);
    },
  };
  const seen: string[] = [];
  function strictFetch(this: unknown, input: string | URL | Request): Promise<Response> {
    if (this !== globalThis) throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
    seen.push(String(input));
    return Promise.resolve(Response.json(RELEASES));
  }
  try {
    globalThis.fetch = strictFetch as unknown as typeof fetch;
    (globalThis as Record<string, unknown>).caches = { default: cache };
    const { env } = setup();
    const waiting: Promise<unknown>[] = [];
    const res = await handle(new Request("https://clp.7he.dev/releases/latest"), env, { waitUntil: (promise) => void waiting.push(promise) }, runtimeDeps(allowlist));
    await Promise.all(waiting);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("v2.2.0\n");
    expect(seen).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete (globalThis as Record<string, unknown>).caches;
    else (globalThis as Record<string, unknown>).caches = originalCaches;
  }
});

describe("the Instatic image passthrough", () => {
  const DIGEST = `sha256:${"a".repeat(64)}`;
  const BLOB_URL = "https://pkg-containers.githubusercontent.com/ghcr1/blobs/signed";

  test("serves /token for the pinned repo, rewrites WWW-Authenticate, proxies manifests/tags, and redirects blobs", async () => {
    const t = setup({
      upstream: (url, init) => {
        if (url === "https://ghcr.io/token?scope=repository:corebunch/instatic:pull&service=ghcr.io") {
          return Response.json({ token: "tok" });
        }
        if (url === "https://ghcr.io/v2/") {
          return new Response('{"errors":[{"code":"UNAUTHORIZED"}]}', {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "Docker-Distribution-Api-Version": "registry/2.0",
              "WWW-Authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:user/image:pull"',
            },
          });
        }
        if (url === "https://ghcr.io/v2/corebunch/instatic/tags/list?n=100") {
          expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok");
          return Response.json({ tags: ["1.0.0"] }, {
            headers: { Link: '<https://ghcr.io/v2/corebunch/instatic/tags/list?last=1.0.0&n=100>; rel="next"' },
          });
        }
        if (url === "https://ghcr.io/v2/corebunch/instatic/manifests/1.0.0") {
          return new Response('{"schemaVersion":2}', {
            headers: {
              "Content-Type": "application/vnd.oci.image.index.v1+json",
              "Docker-Content-Digest": DIGEST,
              "Content-Length": "19",
            },
          });
        }
        if (url === `https://ghcr.io/v2/corebunch/instatic/blobs/${DIGEST}`) {
          return new Response(null, { status: 307, headers: { Location: BLOB_URL } });
        }
        return new Response("unexpected", { status: 500 });
      },
    });

    const probe = await t.call("/v2/");
    expect(probe.status).toBe(401);
    expect(probe.headers.get("WWW-Authenticate")).toContain('realm="https://clp.7he.dev/token"');

    // Query params on /token are ignored so callers cannot mint tokens for another image.
    const tokenRes = await t.call("/token?scope=repository:other/image:pull&service=evil");
    expect(tokenRes.status).toBe(200);
    expect(await tokenRes.json()).toEqual({ token: "tok" });

    const tagsRes = await t.call("/v2/corebunch/instatic/tags/list?n=100", { headers: { Authorization: "Bearer tok" } });
    expect(tagsRes.status).toBe(200);
    expect(tagsRes.headers.get("Link")).toBe('</v2/corebunch/instatic/tags/list?last=1.0.0&n=100>; rel="next"');
    expect(await tagsRes.json()).toEqual({ tags: ["1.0.0"] });

    const manifest = await t.call("/v2/corebunch/instatic/manifests/1.0.0", { headers: { Authorization: "Bearer tok" } });
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("Docker-Content-Digest")).toBe(DIGEST);
    expect(await manifest.text()).toBe('{"schemaVersion":2}');

    const blob = await t.call(`/v2/corebunch/instatic/blobs/${DIGEST}`, { headers: { Authorization: "Bearer tok" } });
    expect(blob.status).toBe(307);
    expect(blob.headers.get("Location")).toBe(BLOB_URL);
    expect(blob.headers.get("Cache-Control")).toBe("no-store");
  });

  test("refuses other images, write methods, unexpected blob redirects, and direct layer bodies", async () => {
    const t = setup({
      upstream: (url) => {
        if (url.endsWith(`/blobs/${DIGEST}`)) return new Response("layer-bytes", { status: 200 });
        return new Response(null, { status: 307, headers: { Location: "https://evil.example/layer" } });
      },
    });
    expect((await t.call("/v2/other/image/tags/list")).status).toBe(404);
    expect((await t.call("/v2/corebunch/instatic/manifests/1.0.0", { method: "PUT" })).status).toBe(405);
    expect((await t.call("/token", { method: "POST" })).status).toBe(405);
    expect((await t.call(`/v2/corebunch/instatic/blobs/${DIGEST}`)).status).toBe(502);
    expect((await t.call(`/v2/corebunch/instatic/blobs/sha256:${"b".repeat(64)}`)).status).toBe(502);
    expect(t.calls.every((call) => call.url.startsWith("https://ghcr.io/v2/corebunch/instatic/"))).toBe(true);
  });
});
