// A promote replaces the live Instatic instance's content, so the export taken
// first has to be a whole one. The two instances are a local server and curl is
// the real one: what a cut-off transfer looks like is curl's to say.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCompleteZip } from "../addons/stager/complete-zip";
import { jobGet } from "../lib/job-store";

const repo = join(import.meta.dir, "..");
const SOURCE = "stg.example.test";
const TARGET = "app.example.test";
const JOB = "20260910T093000Z-a1b2c3";

let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "clp-stager-instatic-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** A stored zip of one file, as Instatic's export writes them; `zip64` as it does past 4 GB or 65,535 files. */
function zip(content: string, zip64 = false): Buffer {
  const name = Buffer.from(".instatic/site-bundle.json");
  const data = Buffer.from(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const listStart = local.length + name.length + data.length;
  const listSize = central.length + name.length;
  const parts = [local, name, data, central, name];
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeBigUInt64LE(1n, 24);
    record.writeBigUInt64LE(1n, 32);
    record.writeBigUInt64LE(BigInt(listSize), 40);
    record.writeBigUInt64LE(BigInt(listStart), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(listStart + listSize), 8);
    locator.writeUInt32LE(1, 16);
    parts.push(record, locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64 ? 0xffff : 1, 8);
  end.writeUInt16LE(zip64 ? 0xffff : 1, 10);
  end.writeUInt32LE(zip64 ? 0xffffffff : listSize, 12);
  end.writeUInt32LE(zip64 ? 0xffffffff : listStart, 16);
  return Buffer.concat([...parts, end]);
}

describe("a complete zip", () => {
  const check = (bytes: Buffer): boolean => {
    const path = join(root, "a.zip");
    writeFileSync(path, bytes);
    return isCompleteZip(path);
  };

  for (const zip64 of [false, true]) test(`is one that reaches its end record${zip64 ? ", in the ZIP64 form" : ""}`, () => {
    const whole = zip("pages ".repeat(20_000), zip64);
    expect(check(whole)).toBe(true);
    for (const length of [0, 4, 100, whole.length - 60, whole.length - 22, whole.length - 1]) {
      expect(check(whole.subarray(0, length))).toBe(false);
    }
    // Its end arrived, but not all of what came before.
    expect(check(Buffer.concat([whole.subarray(0, 50_000), whole.subarray(60_000)]))).toBe(false);
  });

  test("may end in a comment, and holds at least one file", () => {
    const commented = Buffer.concat([zip("page"), Buffer.from("made by hand")]);
    commented.writeUInt16LE(12, commented.length - 14);
    expect(check(commented)).toBe(true);
    const empty = Buffer.alloc(22);
    empty.writeUInt32LE(0x06054b50, 0);
    expect(check(empty)).toBe(false);
  });
});

type Reply = (response: ServerResponse) => void;

/** One instance: signs anyone in, answers an export as told, and records what an import sent. */
async function instance(onExport: Reply, onImport: Reply = (response) => response.end('{"tablesAffected":2}')) {
  const imports: { headers: IncomingMessage["headers"]; body: Buffer }[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = request.url!.split("?")[0]!;
      if (path.endsWith("/cms/export")) return onExport(response);
      if (path.endsWith("/import/archive")) {
        imports.push({ headers: request.headers, body: Buffer.concat(chunks) });
        return onImport(response);
      }
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return { port: String((server.address() as AddressInfo).port), imports, close: () => { server.closeAllConnections(); server.close(); } };
}

/** `room`: what the live site, with its instance in its home, may still write; both instances then take 3 MB. */
async function promote(staging: { port: string }, live: { port: string }, room?: number, roomThen = room) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "clp-addons"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(bin, "postconf"), `#!/bin/sh\necho "$*" >> '${root}/postconf.log'\n`, { mode: 0o755 });
  const holds = JSON.stringify({ copies: [{ id: 1, domain: SOURCE, user: "stg", refused: true }] });
  writeFileSync(join(root, "holds.json"), holds, { mode: 0o600 });
  const panelDb = join(root, "panel.db");
  const db = new Database(panelDb);
  db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, root_directory TEXT, application TEXT, reverse_proxy_url TEXT, vhost_template TEXT)");
  db.run("CREATE TABLE php_settings (site_id INTEGER, php_version TEXT)");
  db.run("CREATE TABLE database (id INTEGER PRIMARY KEY, site_id INTEGER, name TEXT)");
  for (const [domain, port] of [[SOURCE, staging.port], [TARGET, live.port]] as const) {
    db.query("INSERT INTO site (domain_name, type, user, root_directory, application, reverse_proxy_url) VALUES (?, 'reverse-proxy', ?, '', '', ?)")
      .run(domain, domain.split(".")[0]!, `http://127.0.0.1:${port}`);
    mkdirSync(join(root, "instatic", domain), { recursive: true });
    writeFileSync(join(root, "instatic", domain, "meta.json"), JSON.stringify({ domain, port, tag: "0.0.18", ...room !== undefined && domain === TARGET ? { storage: "site-home" } : {} }));
  }
  db.close();
  const dir = join(root, "jobs", JOB);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fields = {
    kind: "promote", source: SOURCE, target: TARGET, state: "queued",
    email: "admin@example.test", targetEmail: "admin@example.test", srcPassword: "hunter2", dstPassword: "hunter3",
  };
  for (const [name, value] of Object.entries(fields)) writeFileSync(join(dir, name), `${value}\n`, { mode: 0o600 });
  const paths = {
    panelDb, lockDir: join(root, "locks"), jobsDir: join(root, "jobs"), tempDir: root,
    instaticDataDir: join(root, "instatic"), actionBinary: join(bin, "clp-addons"), clpctl: join(bin, "clp-addons"),
    mail: { smtpConfigFile: join(root, "smtp"), holdsFile: join(root, "holds.json"), lockFile: join(root, "locks", "mail.lock"), rootUid: process.getuid!() },
  };
  // The action refuses a domain without the panel's root-owned identity file.
  const script = `
    import { mock } from "bun:test";
    Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });
    const identity = await import("./lib/panel-identity.ts");
    mock.module("./lib/panel-identity.ts", () => ({
      ...identity, readPanelIdentity: () => ({ primary: "panel.example.test", aliases: [] }),
    }));
    const room = ${JSON.stringify(room ?? null)};
    if (room !== null) {
      const rooms = { ...await import("./lib/site-room.ts") }, disks = { ...await import("./lib/disk-space.ts") };
      // Asked for the first time before the copy, and again when the import failed.
      let asked = 0;
      const siteRoom = (user) => user !== "app" ? null : asked++ ? ${JSON.stringify(roomThen ?? null)} : room;
      mock.module("./lib/site-room.ts", () => ({ ...rooms, siteRoom, failureOf: (message, user) => rooms.failureOf(message, user, siteRoom) }));
      mock.module("./lib/disk-space.ts", () => ({ ...disks, diskUse: (path) => path.includes("/instatic/") && !path.startsWith("/home") ? 3e6 : 0, diskShortage: (needs) => disks.diskShortage(needs, undefined, siteRoom) }));
    }
    const { runStagerAction } = await import("./addons/stager/action.ts");
    process.exit(await runStagerAction(["run", "--job", "${JOB}"], { paths: ${JSON.stringify(paths)} }));
  `;
  await Bun.spawn([process.execPath, "-e", script], { cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
  const mailTouched = existsSync(join(root, "postconf.log")) || readFileSync(join(root, "holds.json"), "utf8") !== holds;
  return { mailTouched, state: jobGet(dir, "state"), error: jobGet(dir, "error"), backup: join(dir, "live-bundle.zip"), bundle: join(dir, "site-bundle.zip") };
}

describe("promoting an Instatic site", () => {
  const stagingZip = zip("staging page ".repeat(100_000));
  const liveZip = zip("live page ".repeat(100_000));
  const whole = (bytes: Buffer): Reply => (response) => { response.end(bytes); };
  const cutOff = (bytes: Buffer): Reply => (response) => {
    response.writeHead(200, { "content-length": bytes.length });
    response.write(bytes.subarray(0, 1000), () => response.destroy());
  };
  const short = (bytes: Buffer): Reply => (response) => { response.end(bytes.subarray(0, -100)); };

  async function run(onStaging: Reply, onLive: Reply, onImport?: Reply, room?: number, roomThen?: number) {
    const staging = await instance(onStaging);
    const live = await instance(onLive, onImport);
    try {
      return { ...await promote(staging, live, room, roomThen), imports: live.imports };
    } finally {
      staging.close();
      live.close();
    }
  }

  test("imports the staging bundle as it was exported and keeps the live one", async () => {
    const { state, error, backup, bundle, imports, mailTouched } = await run(whole(stagingZip), whole(liveZip));
    expect({ state, error }).toEqual({ state: "done", error: "" });
    // The staging copy's mail stays held, and the live site's never is.
    expect(mailTouched).toBe(false);
    expect(imports).toHaveLength(1);
    expect(imports[0]!.body.equals(stagingZip)).toBe(true);
    expect(imports[0]!.headers).toMatchObject({
      "content-type": "application/zip", "content-length": String(stagingZip.length), origin: `https://${TARGET}`,
    });
    expect(imports[0]!.headers.expect).toBeUndefined();
    expect(readFileSync(backup).equals(liveZip)).toBe(true);
    expect(existsSync(bundle)).toBe(false);
  });

  for (const [name, reply, problem] of [
    ["is cut off after its 200", cutOff, "'s export was cut off: curl: ("],
    ["ends early without an error", short, "'s export is not a complete zip"],
  ] as const) {
    test(`replaces nothing when the live export ${name}`, async () => {
      const { state, error, backup, imports } = await run(whole(stagingZip), reply(liveZip));
      expect(imports).toHaveLength(0);
      expect(state).toBe("failed");
      expect(error).toStartWith(`${TARGET}${problem}`);
      expect(error).toEndWith("; nothing was changed");
      expect(existsSync(backup)).toBe(false);
    });

    test(`replaces nothing when the staging export ${name}`, async () => {
      const { state, error, imports } = await run(reply(stagingZip), whole(liveZip));
      expect(imports).toHaveLength(0);
      expect(state).toBe("failed");
      expect(error).toStartWith(`${SOURCE}${problem}`);
    });
  }

  test("names the live instance's backup when the import fails", async () => {
    const { state, error, backup } = await run(whole(stagingZip), whole(liveZip), (response) => { response.writeHead(500).end("disk full"); });
    expect(state).toBe("failed");
    expect(error).toBe(`${TARGET} refused the import (HTTP 500): disk full; ${backup} is its content from just before`);
    expect(readFileSync(backup).equals(liveZip)).toBe(true);
  });

  test("replaces nothing in a live site whose storage has no room for it, and says when that is why an import failed", async () => {
    const refused = await run(whole(stagingZip), whole(liveZip), undefined, 5_000_000);
    expect(refused).toMatchObject({ state: "failed", error: "not enough storage left for the site: it needs about 6 MB, and has 5 MB, so delete files it does not need or raise its limit in Resource Limits; nothing was changed", imports: [] });
    rmSync(join(root, "bin"), { recursive: true });
    rmSync(join(root, "panel.db"));
    const full = await run(whole(stagingZip), whole(liveZip), (response) => { response.writeHead(500).end("could not write"); }, 5_000_000_000, 0);
    expect(full.imports).toHaveLength(1);
    expect(full.error).toStartWith(`${TARGET} refused the import (HTTP 500): could not write: the site's storage is full`);
    expect(full.error).toEndWith(`; ${full.backup} is its content from just before`);
  });
});
