// Instatic's versions on this server: how one is downloaded and when it goes,
// and when the Docker earlier releases installed can go too.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerLeftover, keepDocker, removeDocker } from "../addons/instatic/docker-leftover";
import { DEFAULT_INSTATIC_ACTION_PATHS, type InstaticActionPaths } from "../addons/instatic/instance";
import { ensureRelease, listedDigest, pruneReleases } from "../addons/instatic/release";
import type { CommandResult } from "../lib/command";

const roots: string[] = [];
let server: ReturnType<typeof Bun.serve>;
const served = new Map<string, Uint8Array | string>();
const asked: string[] = [];
beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
    const path = new URL(request.url).pathname;
    asked.push(path);
    const body = served.get(path);
    return body === undefined ? new Response("no", { status: 404 }) : new Response(body);
  } });
});
afterAll(() => server.stop(true));
afterEach(() => { served.clear(); asked.length = 0; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup(): InstaticActionPaths {
  const root = mkdtempSync(join(tmpdir(), "instatic-release-"));
  roots.push(root);
  return { ...DEFAULT_INSTATIC_ACTION_PATHS, dataBaseDir: join(root, "state"), jobsDir: join(root, "jobs"), lockDir: join(root, "locks"), homeDir: join(root, "home"), releaseDir: join(root, "opt", "releases"), systemdDir: join(root, "systemd") };
}

const from = () => `http://127.0.0.1:${server.port}`;

function publish(tag: string, digest?: string, files = ["instatic-server", "dist/index.html"]): void {
  const root = mkdtempSync(join(tmpdir(), "instatic-publish-"));
  roots.push(root);
  const name = `instatic-server-${tag}-linux-${process.arch}`;
  mkdirSync(join(root, name, "dist"), { recursive: true });
  for (const file of files) writeFileSync(join(root, name, file), file, { mode: 0o600 });
  const archive = execFileSync("tar", ["-czf", "-", "-C", root, name]);
  served.set(`/v${tag}/${name}.tar.gz`, new Uint8Array(archive));
  served.set(`/v${tag}/instatic-server-${tag}-checksums.txt`, `${"0".repeat(64)}  other.tar.gz\n${digest ?? new Bun.CryptoHasher("sha256").update(archive).digest("hex")}  ${name}.tar.gz\n`);
}

test("a version is downloaded once, readable by every site and changeable by none", async () => {
  const paths = setup();
  publish("1.1.0");
  const umask = process.umask(0o077);
  try { expect(await ensureRelease("1.1.0", paths, () => {}, from())).toBe(join(paths.releaseDir, "1.1.0")); }
  finally { process.umask(umask); }
  const mode = (file: string) => statSync(join(paths.releaseDir, "1.1.0", file)).mode & 0o777;
  expect([mode("."), mode("instatic-server"), mode("dist"), mode("dist/index.html")]).toEqual([0o755, 0o755, 0o755, 0o644]);
  expect(statSync(paths.releaseDir).mode & 0o777).toBe(0o755);
  expect(statSync(join(paths.releaseDir, "..")).mode & 0o777).toBe(0o755);
  expect(asked).toHaveLength(2);
  await ensureRelease("1.1.0", paths, () => {}, from());
  expect(asked).toHaveLength(2);
});

test("a download that is missing, altered, unlisted or has no server in it leaves nothing behind", async () => {
  const paths = setup();
  for (const [prepare, error] of [
    [() => {}, "could not download"],
    [() => publish("1.1.0", "a".repeat(64)), "does not match its checksum"],
    [() => { publish("1.1.0"); served.set("/v1.1.0/instatic-server-1.1.0-checksums.txt", "nothing\n"); }, "lists no checksum"],
    [() => publish("1.1.0", undefined, ["instatic-server"]), "has no server in it"],
  ] as const) {
    served.clear();
    prepare();
    await expect(ensureRelease("1.1.0", paths, () => {}, from())).rejects.toThrow(error);
    expect(readdirSync(paths.releaseDir)).toEqual([]);
  }
});

test("a digest counts only once and for the whole file name", () => {
  const digest = "b".repeat(64);
  expect(listedDigest(`${digest}  a.tar.gz\n`, "a.tar.gz")).toBe(digest);
  expect(listedDigest(`${digest}  xa.tar.gz\n`, "a.tar.gz")).toBeNull();
  expect(listedDigest(`${digest}  a.tar.gz\n${digest}  a.tar.gz\n`, "a.tar.gz")).toBeNull();
});

function record(paths: InstaticActionPaths, domain: string, tag: string, runtime = "systemd"): void {
  mkdirSync(join(paths.dataBaseDir, domain), { recursive: true });
  writeFileSync(join(paths.dataBaseDir, domain, "meta.json"), JSON.stringify({ domain, tag, runtime }));
}

test("a version goes a day after its last use, unless a site or a waiting job has it", async () => {
  const paths = setup();
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const name of ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0", ".download-abc", "notes"]) {
    mkdirSync(join(paths.releaseDir, name), { recursive: true });
    if (name !== "1.4.0") utimesSync(join(paths.releaseDir, name), old, old);
  }
  record(paths, "a.example.com", "1.1.0");
  record(paths, "docker.example.com", "1.0.0", "docker");
  const job = join(paths.jobsDir, "20261229T120000Z-abcdef");
  mkdirSync(job, { recursive: true });
  for (const [field, value] of Object.entries({ state: "queued", tag: "1.3.0", fromTag: "1.1.0" })) writeFileSync(join(job, field), value);
  // An interrupted update's unit starts what no record names.
  mkdirSync(join(paths.releaseDir, "1.5.0"));
  utimesSync(join(paths.releaseDir, "1.5.0"), old, old);
  mkdirSync(paths.systemdDir, { recursive: true });
  writeFileSync(join(paths.systemdDir, "clp-instatic@a.example.com.service"), `[Service]\nExecStart=${paths.releaseDir}/1.5.0/instatic-server\n`);
  expect((await pruneReleases(paths)).sort()).toEqual(["1.0.0", "1.2.0"]);
  expect(readdirSync(paths.releaseDir).sort()).toEqual(["1.1.0", "1.3.0", "1.4.0", "1.5.0", "notes"]);
});

/** A Docker with nothing but Instatic's leftovers, unless `answers` says otherwise. */
function machine(answers: Record<string, string | false> = {}) {
  const calls: string[] = [];
  const base: Record<string, string | false> = {
    "docker ps -aq": "", "docker volume ls -q": "", "docker network ls --format {{.Name}}": "bridge\nclp-instatic\nhost\nnone\n",
    "docker images --format {{.Repository}}": "ghcr.io/corebunch/instatic\n", "docker images -q ghcr.io/corebunch/instatic": "abc\nabc\n",
    "docker info --format {{.Swarm.LocalNodeState}}": "inactive\n", "ctr namespaces ls -q": "moby\n",
    "dpkg-query": "docker-ce installed\ndocker-ce-cli installed\ndocker-model-plugin not-installed\ncontainerd.io installed\n",
    "apt-get -s": "Remv docker-ce [1]\nRemv docker-ce-cli [1]\nRemv containerd.io [1]\n", ...answers,
  };
  const run = (command: string, args: string[]): CommandResult => {
    const line = [command, ...args].join(" ");
    calls.push(line);
    const key = Object.keys(base).filter((entry) => line.startsWith(entry)).sort((a, b) => b.length - a.length)[0];
    const answer = key === undefined ? "" : base[key]!;
    return answer === false ? { ok: false, stdout: "", stderr: "no" } : { ok: true, stdout: answer, stderr: "" };
  };
  return { calls, options: { run, installed: () => true, sources: [] as string[] } };
}

test("Docker is offered for removal only when it was put here for Instatic and nothing is left in it", () => {
  const paths = setup();
  record(paths, "a.example.com", "1.1.0");
  const state = (answers?: Record<string, string | false>) => dockerLeftover(paths, machine(answers).options);
  expect(state()).toBe("unused");
  expect(dockerLeftover(paths, { ...machine().options, installed: () => false })).toBe("gone");
  for (const answers of [
    { "docker ps -aq": "f00\n" }, { "docker volume ls -q": "data\n" }, { "docker network ls --format {{.Name}}": "bridge\nmyapp_default\n" },
    { "docker images --format {{.Repository}}": "postgres\n" }, { "docker info --format {{.Swarm.LocalNodeState}}": "active\n" },
    { "ctr namespaces ls -q": "moby\nk8s.io\n" }, { "pgrep -x rootlesskit": "4242\n" },
    // What cannot be read may be in use, and the distribution's own Docker was not installed for Instatic.
    { "docker ps -aq": false }, { "ctr namespaces ls -q": false }, { "dpkg-query": "containerd.io installed\n" },
  ] as Record<string, string | false>[]) expect(state(answers), JSON.stringify(answers)).toBe("used");
  mkdirSync(join(paths.homeDir, "someone", ".local", "share", "docker"), { recursive: true });
  expect(state()).toBe("used");
  record(paths, "b.example.com", "0.0.18", "docker");
  expect(state()).toBe("needed");
});

test("removing Docker takes its packages and Instatic's leftovers, and nothing apt would take besides", () => {
  const paths = setup();
  record(paths, "a.example.com", "1.1.0");
  const source = join(paths.dataBaseDir, "docker.list");
  writeFileSync(source, "");
  const { calls, options } = machine();
  removeDocker(paths, { ...options, sources: [source] });
  expect(calls).toContain("docker rmi -f abc");
  expect(calls).toContain("docker network rm clp-instatic");
  expect(calls.at(-1)).toBe("apt-get -o DPkg::Lock::Timeout=60 remove -y docker-ce docker-ce-cli containerd.io");
  expect(existsSync(source)).toBe(false);

  for (const [answers, error] of [
    [{ "docker ps -aq": "f00\n" }, "something else on this server uses Docker"],
    [{ "apt-get -s": "Remv docker-ce [1]\nRemv my-app [2]\n" }, "would also remove my-app"],
    [{ "apt-get -s": false }, "apt cannot remove Docker now"],
  ] as [Record<string, string | false>, string][]) {
    const refused = machine(answers);
    expect(() => removeDocker(paths, refused.options)).toThrow(error);
    expect(refused.calls.some((call) => call.includes("remove -y") || call.includes("rmi"))).toBe(false);
  }
});

test("removing Docker turns on no mail listener, and never takes a Docker from the distribution", () => {
  const paths = setup();
  const { calls, options } = machine();
  removeDocker(paths, options);
  expect(calls.some((call) => call.includes("instatic-mail.socket"))).toBe(false);
  mkdirSync(paths.dataBaseDir, { recursive: true });
  keepDocker(paths);
  const other = machine({ "dpkg-query": "containerd.io installed\n" });
  expect(() => removeDocker(paths, other.options)).toThrow("not installed by clp-addons");
  expect(other.calls.some((call) => call.startsWith("apt-get"))).toBe(false);
});

test("Docker that is kept is not offered again, and can still be removed", () => {
  const paths = setup();
  record(paths, "a.example.com", "1.1.0");
  keepDocker(paths);
  const { calls, options } = machine();
  expect(dockerLeftover(paths, options)).toBe("kept");
  expect(calls).toEqual([]);
  removeDocker(paths, options);
  expect(calls.at(-1)).toContain("remove -y docker-ce");
});
