import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync,
  truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_INSTATIC_ACTION_PATHS, extractRecoveryMember, homeStorage, instanceStorage, makeNativeBackup, makeSnapshot, nativeBackupPath,
  parseInstaticAction, stageRecoveryArchive,
} from "../addons/instatic/action";

const repo = join(import.meta.dir, "..");
const domain = "example.com";
const key = "INSTATIC_SECRET_KEY=the-original-encryption-key\n";

function fixture(legacy = false) {
  const root = mkdtempSync(join(tmpdir(), "instatic-backup-"));
  const paths = {
    ...DEFAULT_INSTATIC_ACTION_PATHS,
    homeDir: join(root, "home"), dataBaseDir: join(root, "state"), backupDir: join(root, "deleted"),
    panelDb: join(root, "panel.db"), lockDir: join(root, "locks"), jobsDir: join(root, "jobs"),
    systemdDir: join(root, "systemd"), procDir: join(root, "proc"),
  };
  const state = join(paths.dataBaseDir, domain);
  mkdirSync(state, { recursive: true });
  const panel = new Database(paths.panelDb);
  panel.run("CREATE TABLE site (domain_name TEXT, type TEXT, reverse_proxy_url TEXT, user TEXT)");
  panel.run("INSERT INTO site VALUES (?, 'reverse-proxy', 'http://127.0.0.1:39000', 'site-user')", [domain]);
  panel.close();
  const meta = join(state, "meta.json");
  writeFileSync(meta, JSON.stringify({ domain, port: 39000, tag: "0.0.18", siteUser: "site-user", siteCreatedByAddon: false,
    ...(legacy ? {} : { storage: "site-home" }) }, null, 2));
  const storage = instanceStorage(domain, paths);
  mkdirSync(storage.dataDir, { recursive: true });
  mkdirSync(storage.uploadsDir, { recursive: true });
  writeFileSync(storage.envFile, key, { mode: 0o600 });
  writeFileSync(join(storage.uploadsDir, "photo.txt"), "original media");
  const dbFile = join(storage.dataDir, "instatic.db");
  const db = new Database(dbFile);
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA wal_autocheckpoint=0");
  // Keep the fixture structurally close enough to an Instatic database for
  // restore schema validation, while retaining a tiny content table for the
  // backup assertions below.
  db.run("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY)");
  db.run("INSERT INTO schema_migrations VALUES ('001_baseline')");
  db.run("CREATE TABLE roles (id TEXT PRIMARY KEY)");
  db.run("INSERT INTO roles VALUES ('owner')");
  db.run("CREATE TABLE users (id TEXT PRIMARY KEY)");
  db.run("CREATE TABLE data_tables (id TEXT PRIMARY KEY)");
  db.run("INSERT INTO data_tables VALUES ('posts'), ('pages'), ('components')");
  db.run("CREATE TABLE data_rows (id TEXT PRIMARY KEY)");
  db.run("CREATE TABLE data_row_versions (id TEXT PRIMARY KEY)");
  db.run("CREATE TABLE media_assets (id TEXT PRIMARY KEY)");
  db.run("CREATE TABLE content (body TEXT)");
  db.run("INSERT INTO content VALUES ('committed in WAL')");
  return { root, paths, state, meta, storage, dbFile, db, cleanup() { db.close(); rmSync(root, { recursive: true, force: true }); } };
}

function rows(file: string): string[] {
  const db = new Database(file, { readonly: true });
  try { return (db.query("SELECT body FROM content").all() as Array<{ body: string }>).map((row) => row.body); }
  finally { db.close(); }
}

function extract(archive: string, root: string): string {
  const out = mkdtempSync(join(root, "extracted-"));
  execFileSync("tar", ["-xzf", archive, "-C", out]);
  return out;
}

test("native backup includes committed WAL data, the original key and recovery metadata, with no media duplication", () => {
  const f = fixture();
  try {
    expect(statSync(`${f.dbFile}-wal`).size).toBeGreaterThan(0);
    const archive = makeNativeBackup(domain, f.paths);
    expect(archive).toBe(join(f.paths.homeDir, "site-user", "backups", "databases", `instatic-${domain}.tar.gz`));
    expect(statSync(archive).mode & 0o777).toBe(0o600);
    const out = extract(archive, f.root);
    expect(rows(join(out, "data", "instatic.db"))).toEqual(["committed in WAL"]);
    expect(existsSync(join(out, "data", "instatic.db-wal"))).toBe(false);
    expect(existsSync(join(out, "data", "instatic.db-shm"))).toBe(false);
    expect(existsSync(join(out, "uploads"))).toBe(false);
    expect(readFileSync(join(out, "instatic.env"), "utf8")).toBe(key);
    expect(JSON.parse(readFileSync(join(out, "meta.json"), "utf8")).tag).toBe("0.0.18");
    // The source connection stays open and writable across the online backup.
    f.db.run("INSERT INTO content VALUES ('after backup')");
    expect(rows(join(out, "data", "instatic.db"))).toEqual(["committed in WAL"]);
    expect(rows(f.dbFile)).toHaveLength(2);
  } finally { f.cleanup(); }
});

test("failed SQLite backup preserves the last complete archive and cleans staging files", () => {
  const f = fixture();
  try {
    const archive = makeNativeBackup(domain, f.paths);
    const original = readFileSync(archive);
    f.db.close();
    writeFileSync(f.dbFile, "SQLite format 3\0");
    expect(() => makeNativeBackup(domain, f.paths)).toThrow("previous backup preserved");
    expect(readFileSync(archive)).toEqual(original);
    expect(readdirSync(dirname(archive))).toEqual([`instatic-${domain}.tar.gz`]);
    rmSync(f.storage.envFile);
    expect(() => makeNativeBackup(domain, f.paths)).toThrow("missing encryption key");
    expect(readFileSync(archive)).toEqual(original);
  } finally { f.cleanup(); }
});

test("missing and symlinked databases cannot publish an empty recovery archive", () => {
  const f = fixture();
  try {
    f.db.close();
    rmSync(f.dbFile);
    expect(() => makeNativeBackup(domain, f.paths)).toThrow("no SQLite database");
    symlinkSync(f.paths.panelDb, f.dbFile);
    expect(() => makeNativeBackup(domain, f.paths)).toThrow("no SQLite database");
    expect(existsSync(nativeBackupPath(domain, f.paths))).toBe(false);
  } finally { f.cleanup(); }
});

test("storage paths separate private data from uploads and reject panel user path traversal", () => {
  const f = fixture();
  try {
    expect(f.storage.dataDir).toBe(join(f.paths.homeDir, "site-user", "instatic", domain, "data"));
    expect(f.storage.envFile).toBe(join(dirname(f.storage.dataDir), ".instatic.env"));
    expect(f.storage.uploadsDir).toBe(join(f.paths.homeDir, "site-user", "htdocs", domain, "uploads"));
    const panel = new Database(f.paths.panelDb);
    panel.run("INSERT INTO site VALUES ('second.example.com', 'reverse-proxy', 'http://127.0.0.1:39001', 'site-user')");
    expect(nativeBackupPath("second.example.com", f.paths)).not.toBe(nativeBackupPath(domain, f.paths));
    panel.run("UPDATE site SET user='../root' WHERE domain_name=?", [domain]);
    panel.close();
    expect(() => homeStorage(domain, f.paths)).toThrow("no valid CloudPanel site user");
  } finally { f.cleanup(); }
});

function installCommands(f: ReturnType<typeof fixture>) {
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  const calls = join(f.root, "calls.jsonl");
  writeFileSync(calls, "");
  const containers = join(f.root, "containers.json");
  writeFileSync(containers, JSON.stringify({ [`instatic-${domain}`]: "running" }));
  const script = `#!${process.execPath}
import { Database } from 'bun:sqlite';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
const command = basename(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(process.env.TEST_CALLS, JSON.stringify([command, ...args]) + '\\n');
if (command === 'id') { console.log('1500'); process.exit(0); }
if (command === 'chown') process.exit(0);
if (command === 'curl') { console.log('200'); process.exit(0); }
if (command === 'ss' || command === 'systemctl' || command === 'ufw') process.exit(0);
if (command === 'clpctl') {
  const user = args.find((arg) => arg.startsWith('--siteUser='))?.slice(11);
  if (args[0] === 'site:add:reverse-proxy') {
    const panel = new Database(process.env.TEST_PANEL_DB);
    panel.run("INSERT INTO site VALUES ('example.com', 'reverse-proxy', 'http://127.0.0.1:39000', ?)", [user]);
    panel.close();
  }
  process.exit(0);
}
if (command === 'chpasswd') { writeFileSync(process.env.TEST_CALLS + '.chpasswd', await Bun.stdin.text()); process.exit(process.env.FAIL_CHPASSWD ? 1 : 0); }
if (command === 'docker' && args[0] === 'network') { console.log(args.at(-1).includes('bridge.name') ? 'clp-instatic' : '172.30.0.1'); process.exit(0); }
if (command === 'docker') {
  const file = process.env.TEST_CONTAINERS;
  const state = JSON.parse(readFileSync(file, 'utf8'));
  // What Docker keeps of a container beyond its state: its binds' paths, and its process once started.
  const detailFile = file + '.details';
  const detail = JSON.parse(readFileSync(detailFile, 'utf8'));
  const of = (name) => detail[name] ??= { data: process.env.TEST_DATA_DIR, uploads: process.env.TEST_UPLOADS_DIR, pid: 0 };
  const uploadsOf = (name) => of(name).uploads;
  // The site user replacing uploads: by a link to another site's directory, or by another directory.
  const swapUploads = (name, how) => {
    renameSync(uploadsOf(name), uploadsOf(name) + '.own');
    if (how === 'link') symlinkSync(process.env.VICTIM_DIR, uploadsOf(name));
    else mkdirSync(uploadsOf(name));
  };
  // Docker looks the paths up when the container starts, whatever was checked before.
  const boot = (name) => {
    const [when, how] = (process.env.SWAP_UPLOADS ?? '').split(':');
    if (when === 'start') swapUploads(name, how);
    const pid = String(++detail.pids);
    const app = join(process.env.TEST_PROC, pid, 'root', 'app');
    mkdirSync(app, { recursive: true });
    for (const dir of ['data', 'uploads']) {
      symlinkSync(realpathSync(of(name)[dir]), join(app, dir));
    }
    // And puts it back, so only what the container mounted still tells.
    if (when === 'start') { renameSync(uploadsOf(name), uploadsOf(name) + '.swapped'); renameSync(uploadsOf(name) + '.own', uploadsOf(name)); }
    of(name).pid = process.env.CRASH_AT_START ? 0 : Number(pid);
    state[name] = 'running';
  };
  if (args[0] === 'ps') { console.log(Object.keys(state).join('\\n')); process.exit(0); }
  if (args[0] === 'inspect' && args.some((arg) => arg.includes('{{.Name}}'))) {
    const names = args.slice(args.indexOf('-f') + 2);
    for (const name of names) if (name in state) console.log('/' + name + ' ' + state[name] + ' mail');
    process.exit(names.every((name) => name in state) ? 0 : 1);
  }
  if (args[0] === 'inspect' && args.includes('{{.State.Pid}}')) { console.log(state[args.at(-1)] === 'running' ? of(args.at(-1)).pid || 0 : 0); process.exit(0); }
  if (args[0] === 'inspect' && args.includes('{{json .Mounts}}')) {
    console.log(JSON.stringify(['data', 'uploads'].map((dir) => ({ Type: 'bind', Source: of(args.at(-1))[dir], Destination: '/app/' + dir }))));
    process.exit(0);
  }
  if (args[0] === 'inspect') { console.log(state[args.at(-1)] ?? 'absent'); process.exit(0); }
  if (args[0] === 'stop' || args[0] === 'kill') {
    if (process.env.FAIL_STOP) process.exit(1);
    state[args[1]] = 'exited';
  }
  if (args[0] === 'rename') {
    detail[args[2]] = of(args[1]); delete detail[args[1]];
    state[args[2]] = state[args[1]]; delete state[args[1]];
  }
  if (args[0] === 'rm') {
    if (!(args.at(-1) in state)) { console.error('Error response from daemon: No such container'); process.exit(1); }
    delete state[args.at(-1)];
    delete detail[args.at(-1)];
  }
  if (args[0] === 'create') {
    const name = args[args.indexOf('--name') + 1];
    const envFile = args[args.indexOf('--env-file') + 1];
    writeFileSync(process.env.TEST_CALLS + '.env', JSON.stringify({
      content: readFileSync(envFile, 'utf8'), mode: statSync(envFile).mode & 0o777, dirMode: statSync(dirname(envFile)).mode & 0o777,
      parentMode: statSync(dirname(dirname(envFile))).mode & 0o777,
    }));
    if (process.env.FAIL_CREATE) { console.error('port is already allocated'); process.exit(125); }
    detail[name] = { pid: 0 };
    for (const mount of args.filter((arg, i) => args[i - 1] === '--mount')) {
      const { type, source, target } = Object.fromEntries(mount.split(',').map((field) => field.split('=')));
      if (type === 'bind') detail[name][basename(target)] = source;
    }
    state[name] = 'created';
    const [when, how] = (process.env.SWAP_UPLOADS ?? '').split(':');
    if (when === 'create') swapUploads(name, how);
  }
  if ((args[0] === 'start' || args[0] === 'restart') && state[args[1]] !== 'created') boot(args[1]);
  else if (args[0] === 'start') {
    const name = args[1];
    const { data, uploads } = of(name);
    boot(name);
    const db = new Database(join(data, 'instatic.db'));
    if (!db.query("SELECT name FROM sqlite_master WHERE name='content'").get()) {
      db.run('CREATE TABLE content (body TEXT)'); db.run("INSERT INTO content VALUES ('created')");
    }
    if (process.env.FAIL_RUN) {
      db.run("UPDATE content SET body='bad migration'");
      if (process.env.FAIL_RUN_UPLOADS) writeFileSync(join(uploads, 'photo.txt'), 'bad media');
    }
    db.close();
    writeFileSync(file, JSON.stringify(state));
    writeFileSync(detailFile, JSON.stringify(detail));
    if (process.env.FAIL_RUN) process.exit(1);
  }
  writeFileSync(file, JSON.stringify(state));
  writeFileSync(detailFile, JSON.stringify(detail));
}
`;
  writeFileSync(`${containers}.details`, JSON.stringify({ pids: 100, [`instatic-${domain}`]: { data: f.storage.dataDir, uploads: f.storage.uploadsDir, pid: 100 } }));
  const app = join(f.paths.procDir, "100", "root", "app");
  mkdirSync(app, { recursive: true });
  symlinkSync(f.storage.dataDir, join(app, "data"));
  symlinkSync(f.storage.uploadsDir, join(app, "uploads"));
  for (const command of ["docker", "id", "chown", "curl", "ss", "systemctl", "ufw", "clpctl", "chpasswd"]) writeFileSync(join(bin, command), script, { mode: 0o755 });
  return { bin, calls, containers };
}

function action(f: ReturnType<typeof fixture>, argv: string[], extraEnv: Record<string, string> = {}) {
  const commands = existsSync(join(f.root, "bin"))
    ? { bin: join(f.root, "bin"), calls: join(f.root, "calls.jsonl"), containers: join(f.root, "containers.json") }
    : installCommands(f);
  const script = `
    import { mock } from 'bun:test';
    Object.defineProperty(process, 'getuid', { value: () => 0 });
    const common = await import('./lib/panel-identity.ts');
    // The real domain/identity guard has its own tests. The fixture's identity
    // file cannot be owned by root in an unprivileged CI process.
    mock.module('./lib/panel-identity.ts', () => ({ ...common, validateDomain: value => value }));
    const { runInstaticAction } = await import('./addons/instatic/action.ts');
    process.exit(await runInstaticAction(${JSON.stringify(argv)}, { paths: ${JSON.stringify(f.paths)} }));
  `;
  const result = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8", env: {
    ...process.env, PATH: `${commands.bin}:${process.env.PATH}`, TEST_CALLS: commands.calls,
    TEST_CONTAINERS: commands.containers, TEST_PROC: f.paths.procDir, TEST_PANEL_DB: f.paths.panelDb,
    TEST_DATA_DIR: f.storage.dataDir, TEST_UPLOADS_DIR: f.storage.uploadsDir, ...extraEnv,
  } });
  if (!result.stdout.trim()) throw new Error(result.stderr || "action produced no JSON");
  return { code: result.status, reply: JSON.parse(result.stdout.trim()), stderr: result.stderr,
    calls: readFileSync(commands.calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
    containers: JSON.parse(readFileSync(commands.containers, "utf8")) };
}

test("recreate migrates stopped legacy data and keeps metadata at its original path", () => {
  const f = fixture(true);
  try {
    f.db.close();
    const result = action(f, ["recreate", `--domain=${domain}`]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    const storage = homeStorage(domain, f.paths);
    expect(rows(join(storage.dataDir, "instatic.db"))).toEqual(["committed in WAL"]);
    expect(readFileSync(storage.envFile, "utf8")).toContain(key.trim());
    expect(readFileSync(join(storage.uploadsDir, "photo.txt"), "utf8")).toBe("original media");
    expect(JSON.parse(readFileSync(f.meta, "utf8")).storage).toBe("site-home");
    expect(existsSync(f.storage.dataDir)).toBe(false);
    expect(existsSync(f.storage.envFile)).toBe(false);
    const created = result.calls.find((call) => call[0] === "docker" && call[1] === "create")!;
    expect(created).toContain(`type=bind,source=${storage.dataDir},target=/app/data`);
    expect(created).toContain(`type=bind,source=${storage.uploadsDir},target=/app/uploads`);
    // By its open descriptor, so no link put in its place is followed.
    expect(result.calls).toContainEqual(["chown", "root:1500", expect.stringMatching(/^\/proc\/\d+\/fd\/\d+$/)]);
    expect(statSync(storage.envFile).mode & 0o777).toBe(0o600);
    expect(statSync(storage.dataDir).mode & 0o777).toBe(0o750);
    expect(existsSync(nativeBackupPath(domain, f.paths))).toBe(true);
  } finally { f.cleanup(); }
});

test("failed legacy migration preserves the original data, key and container", () => {
  const f = fixture(true);
  try {
    f.db.close();
    const result = action(f, ["recreate", "--domain", domain], { FAIL_RUN: "1" });
    expect(result.reply.ok).toBe(false);
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect(readFileSync(f.storage.envFile, "utf8")).toBe(key);
    expect(readFileSync(join(f.storage.uploadsDir, "photo.txt"), "utf8")).toBe("original media");
    expect(existsSync(homeStorage(domain, f.paths).dataDir)).toBe(false);
    expect(JSON.parse(readFileSync(f.meta, "utf8")).storage).toBeUndefined();
    expect(result.containers).toEqual({ [`instatic-${domain}`]: "running" });
  } finally { f.cleanup(); }
});

test("failed update rolls back the database, uploads and metadata in the site home", () => {
  const f = fixture();
  try {
    f.db.close();
    const result = action(f, ["update", "--domain", domain, "--tag", "1.0.0"], { FAIL_RUN: "1", FAIL_RUN_UPLOADS: "1" });
    expect(result.reply.ok).toBe(false);
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect(readFileSync(join(f.storage.uploadsDir, "photo.txt"), "utf8")).toBe("original media");
    expect(JSON.parse(readFileSync(f.meta, "utf8")).tag).toBe("0.0.18");
    expect(result.containers).toEqual({ [`instatic-${domain}`]: "running" });
    // Files copied back by root must be writable by the container's site UID.
    const lastChown = result.calls.findLastIndex((call) => call[0] === "chown" && call[1] === "-hR");
    const start = result.calls.findLastIndex((call) => call[0] === "docker" && call[1] === "start");
    expect(lastChown).toBeGreaterThan(0);
    expect(lastChown).toBeLessThan(start);
  } finally { f.cleanup(); }
});

test("an update leaves a stopped instance stopped, and starts any other", () => {
  for (const [before, after] of [["exited", "exited"], ["running", "running"], ["restarting", "running"]] as const) {
    const f = fixture();
    try {
      f.db.close();
      const { containers } = installCommands(f);
      writeFileSync(containers, JSON.stringify({ [`instatic-${domain}`]: before }));
      const result = action(f, ["update", "--domain", domain, "--tag", "1.0.0"]);
      expect(result.reply, result.stderr).toMatchObject({ ok: true, data: { newTag: "1.0.0", status: after } });
      expect(result.containers).toEqual({ [`instatic-${domain}`]: after });
      expect(result.stderr.includes("was stopped before the update, so it is stopped again at 1.0.0")).toBe(after === "exited");
      expect(JSON.parse(readFileSync(f.meta, "utf8")).tag).toBe("1.0.0");
    } finally { f.cleanup(); }
  }
});

test("the list asks Docker once for every instance", () => {
  const f = fixture();
  try {
    for (const other of ["b.example.com", "gone.example.com"]) {
      mkdirSync(join(f.paths.dataBaseDir, other));
      writeFileSync(join(f.paths.dataBaseDir, other, "meta.json"), JSON.stringify({ domain: other, port: 39001, tag: "1.0.0", createdAt: "2026-01-01" }));
    }
    const { containers } = installCommands(f);
    writeFileSync(containers, JSON.stringify({ [`instatic-${domain}`]: "running", "instatic-b.example.com": "exited" }));
    const result = action(f, ["list"]);
    const instances = result.reply.data.instances as Record<string, unknown>[];
    expect(Object.fromEntries(instances.map((entry) => [entry.domain, [entry.state, entry.mail, entry.port, entry.tag]]))).toEqual({
      [domain]: ["running", true, 39000, "0.0.18"],
      "b.example.com": ["exited", true, 39001, "1.0.0"],
      "gone.example.com": ["absent", false, 39001, "1.0.0"],
    });
    expect(result.calls.filter((call) => call[1] === "inspect")).toHaveLength(1);
  } finally { f.cleanup(); }
});

test("an update whose new container was never made brings the previous one back", () => {
  const f = fixture();
  try {
    f.db.close();
    const result = action(f, ["update", "--domain", domain, "--tag", "1.0.0"], { FAIL_CREATE: "1" });
    expect(result.reply.ok).toBe(false);
    expect(result.reply.error).toContain("previous instance preserved");
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect(result.containers).toEqual({ [`instatic-${domain}`]: "running" });
  } finally { f.cleanup(); }
});

test("restore rebuilds missing metadata and key from the clean backup instead of raw WAL files", () => {
  const f = fixture();
  try {
    makeNativeBackup(domain, f.paths);
    f.db.close();
    rmSync(f.meta);
    rmSync(f.storage.envFile);
    writeFileSync(f.dbFile, "inconsistent live copy");
    writeFileSync(`${f.dbFile}-wal`, "stale WAL");
    writeFileSync(`${f.dbFile}-shm`, "stale SHM");
    const result = action(f, ["recreate", "--domain", domain, "--from-backup"]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect(readFileSync(f.storage.envFile, "utf8")).toContain(key.trim());
    expect(existsSync(`${f.dbFile}-wal`)).toBe(false);
    expect(existsSync(`${f.dbFile}-shm`)).toBe(false);
    expect(JSON.parse(readFileSync(f.meta, "utf8"))).toMatchObject({ domain, tag: "0.0.18", port: 39000, storage: "site-home", siteCreatedByAddon: false });
    expect(readFileSync(join(f.storage.uploadsDir, "photo.txt"), "utf8")).toBe("original media");
    expect(existsSync(result.reply.data.previousData)).toBe(true);
    expect(existsSync(join(result.reply.data.previousData, "uploads"))).toBe(false);
  } finally { f.cleanup(); }
});

test("ordinary recreate does not restore last night's data or generate a replacement key", () => {
  const f = fixture();
  try {
    makeNativeBackup(domain, f.paths);
    f.db.run("INSERT INTO content VALUES ('newer live data')");
    f.db.close();
    let result = action(f, ["recreate", "--domain", domain]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(rows(f.dbFile)).toEqual(["committed in WAL", "newer live data"]);
    rmSync(f.storage.envFile);
    result = action(f, ["recreate", "--domain", domain]);
    expect(result.reply.ok).toBe(false);
    expect(result.reply.error).toContain("missing encryption key");
    expect(existsSync(f.storage.envFile)).toBe(false);
    expect(result.containers).toEqual({ [`instatic-${domain}`]: "running" });
  } finally { f.cleanup(); }
});

test("failed restore returns to the newer live database and its existing metadata", () => {
  const f = fixture();
  try {
    makeNativeBackup(domain, f.paths);
    f.db.run("INSERT INTO content VALUES ('newer live data')");
    f.db.close();
    const meta = readFileSync(f.meta, "utf8");
    const uploadInode = statSync(join(f.storage.uploadsDir, "photo.txt")).ino;
    const result = action(f, ["recreate", "--domain", domain, "--from-backup"], { FAIL_RUN: "1" });
    expect(result.reply.ok).toBe(false);
    expect(rows(f.dbFile)).toEqual(["committed in WAL", "newer live data"]);
    expect(readFileSync(f.meta, "utf8")).toBe(meta);
    expect(readFileSync(f.storage.envFile, "utf8")).toBe(key);
    expect(readFileSync(join(f.storage.uploadsDir, "photo.txt"), "utf8")).toBe("original media");
    expect(statSync(join(f.storage.uploadsDir, "photo.txt")).ino).toBe(uploadInode);
    expect(result.containers).toEqual({ [`instatic-${domain}`]: "running" });
  } finally { f.cleanup(); }
});

test("failed stop aborts migration without creating replacement storage", () => {
  const f = fixture(true);
  try {
    f.db.close();
    const result = action(f, ["recreate", "--domain", domain], { FAIL_STOP: "1" });
    expect(result.reply.ok).toBe(false);
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect(existsSync(homeStorage(domain, f.paths).dataDir)).toBe(false);
    expect(result.calls.some((call) => call[0] === "docker" && call[1] === "create")).toBe(false);
  } finally { f.cleanup(); }
});

test("backup parser restricts recovery to explicit recreate and supports batch backups", () => {
  expect(parseInstaticAction(["backup"]).domain).toBe("");
  expect(() => parseInstaticAction(["backup", "--from-backup"])).toThrow("only valid with recreate");
  expect(() => parseInstaticAction(["backup", "--tag", "0.0.18"])).toThrow("takes only --domain");
});

for (const verb of ["create", "run"]) test(`${verb} provisions the site-home layout and an initial recovery archive`, () => {
  const f = fixture();
  try {
    f.db.close();
    rmSync(f.state, { recursive: true });
    rmSync(f.storage.dataDir, { recursive: true });
    rmSync(f.storage.uploadsDir, { recursive: true });
    rmSync(f.storage.envFile);
    const commands = installCommands(f);
    writeFileSync(commands.containers, "{}");
    const job = "20260912T000000Z-abcdef";
    if (verb === "run") {
      const dir = join(f.paths.jobsDir, job);
      mkdirSync(dir, { recursive: true });
      for (const [field, value] of Object.entries({ domain, port: "39000", tag: "0.0.18", tls: "no" })) writeFileSync(join(dir, field), value);
    }
    const result = action(f, verb === "run" ? [verb, "--job", job] : [verb, "--domain", domain, "--port", "39000", "--tag", "1.0.0"]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(rows(f.dbFile)).toEqual(["created"]);
    expect(JSON.parse(readFileSync(f.meta, "utf8")).storage).toBe("site-home");
    expect(existsSync(join(f.state, "data"))).toBe(false);
    expect(existsSync(nativeBackupPath(domain, f.paths))).toBe(true);
    expect(statSync(f.storage.envFile).mode & 0o777).toBe(0o600);
    if (verb === "run") {
      // The outcome of the certificate is on the record, and the log stays with the job.
      expect(action(f, ["job", "--job", job]).reply.data.job.certificate).toBe("none");
      expect(existsSync(join(f.state, "create.log"))).toBe(false);
    }
  } finally { f.cleanup(); }
});

test("a creation record written by 1.5.x reads without a certificate outcome", () => {
  const f = fixture();
  try {
    f.db.close();
    const job = "20260901T000000Z-abcdef";
    const dir = join(f.paths.jobsDir, job);
    mkdirSync(dir, { recursive: true });
    for (const [field, value] of Object.entries({
      domain, port: "39000", tag: "0.0.18", tls: "yes", createdAt: "2026-09-01T00:00:00Z", startedAt: "2026-09-01T00:00:01Z",
      finishedAt: "2026-09-01T00:01:00Z", step: "instance created successfully", state: "done",
    })) writeFileSync(join(dir, field), `${value}\n`);
    writeFileSync(join(dir, "log"), "");
    const reply = action(f, ["job", "--job", job]).reply;
    expect(reply.data.job).toMatchObject({ domain, tls: true, state: "done" });
    expect("certificate" in reply.data.job).toBe(false);
  } finally { f.cleanup(); }
});

test("delete archives the actual application data and leaves unrelated adopted-site files", () => {
  const f = fixture();
  try {
    f.db.close();
    makeNativeBackup(domain, f.paths);
    const unrelated = join(dirname(f.storage.uploadsDir), "index.html");
    writeFileSync(unrelated, "other site file");
    const result = action(f, ["delete", "--domain", domain, "--confirm", domain]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(existsSync(f.storage.dataDir)).toBe(false);
    expect(existsSync(f.storage.uploadsDir)).toBe(false);
    expect(existsSync(f.storage.envFile)).toBe(false);
    expect(existsSync(nativeBackupPath(domain, f.paths))).toBe(false);
    expect(readFileSync(unrelated, "utf8")).toBe("other site file");
    const archive = join(f.paths.backupDir, readdirSync(f.paths.backupDir)[0]!);
    const out = extract(archive, f.root);
    expect(rows(join(out, "data", "instatic.db"))).toEqual(["committed in WAL"]);
    expect(readFileSync(join(out, "uploads", "photo.txt"), "utf8")).toBe("original media");
    expect(readFileSync(join(out, "instatic.env"), "utf8")).toBe(key);
  } finally { f.cleanup(); }
});

test("migration refuses conflicting destinations and symlinked site directories before stopping Docker", () => {
  const f = fixture(true);
  try {
    f.db.close();
    const destination = homeStorage(domain, f.paths);
    mkdirSync(destination.uploadsDir, { recursive: true });
    writeFileSync(join(destination.uploadsDir, "keep.txt"), "existing file");
    let result = action(f, ["recreate", "--domain", domain]);
    expect(result.reply.error).toContain("storage already exists");
    expect(readFileSync(join(destination.uploadsDir, "keep.txt"), "utf8")).toBe("existing file");
    rmSync(destination.uploadsDir, { recursive: true });
    symlinkSync(f.storage.uploadsDir, destination.uploadsDir);
    result = action(f, ["recreate", "--domain", domain]);
    expect(result.reply.error).toContain("symlinked storage");
    expect(result.calls.some((call) => call[0] === "docker" && call[1] === "stop")).toBe(false);
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
  } finally { f.cleanup(); }
});

test("batch backups report unmigrated sites while still backing up healthy sites", () => {
  const f = fixture();
  try {
    f.db.close();
    const other = join(f.paths.dataBaseDir, "legacy.example.com");
    mkdirSync(other);
    writeFileSync(join(other, "meta.json"), JSON.stringify({ domain: "legacy.example.com", tag: "0.0.18", port: 39001 }));
    const result = action(f, ["backup"]);
    expect(result.reply.ok).toBe(false);
    expect(result.reply.data.backups).toEqual([{ domain, snapshot: nativeBackupPath(domain, f.paths) }]);
    expect(result.reply.data.failures[0].domain).toBe("legacy.example.com");
    expect(existsSync(nativeBackupPath(domain, f.paths))).toBe(true);
  } finally { f.cleanup(); }
});

test("restore rejects a backup for a different domain before altering the container", () => {
  const f = fixture();
  try {
    f.db.close();
    const recorded = readFileSync(f.meta, "utf8");
    const archive = makeNativeBackup(domain, f.paths);
    writeFileSync(f.meta, recorded.replace(domain, "different.example.com"));
    expect(() => makeNativeBackup(domain, f.paths)).toThrow("metadata does not match");
    // Simulate an externally restored archive, bypassing publication guards.
    expect(makeSnapshot(f.state, archive, { ...f.storage, includeUploads: false })).toBe(true);
    writeFileSync(f.meta, recorded);
    const result = action(f, ["recreate", "--domain", domain, "--from-backup"]);
    expect(result.reply.error).toContain("does not match this site");
    expect(result.calls.some((call) => call[0] === "docker" && call[1] === "stop")).toBe(false);
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
  } finally { f.cleanup(); }
});

test("a restored site-home archive recovers on a fresh instance with a different site user", () => {
  const f = fixture();
  try {
    makeNativeBackup(domain, f.paths);
    f.db.close();
    const homeArchive = join(f.root, "cloudpanel-home.tar");
    execFileSync("tar", ["-cf", homeArchive, "-C", f.paths.homeDir, "site-user"]);
    rmSync(f.paths.homeDir, { recursive: true });
    rmSync(f.state, { recursive: true });
    mkdirSync(f.paths.homeDir);
    execFileSync("tar", ["-xf", homeArchive, "-C", f.paths.homeDir]);
    renameSync(join(f.paths.homeDir, "site-user"), join(f.paths.homeDir, "restored-user"));
    const panel = new Database(f.paths.panelDb);
    panel.run("UPDATE site SET user='restored-user' WHERE domain_name=?", [domain]);
    panel.close();
    const storage = homeStorage(domain, f.paths);
    writeFileSync(join(storage.dataDir, "instatic.db"), "unreliable live copy");
    const commands = installCommands(f);
    writeFileSync(commands.containers, "{}");
    const result = action(f, ["recreate", "--domain", domain, "--from-backup"]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(rows(join(storage.dataDir, "instatic.db"))).toEqual(["committed in WAL"]);
    expect(readFileSync(storage.envFile, "utf8")).toContain(key.trim());
    expect(readFileSync(join(storage.uploadsDir, "photo.txt"), "utf8")).toBe("original media");
    expect(JSON.parse(readFileSync(f.meta, "utf8"))).toMatchObject({ siteUser: "restored-user", storage: "site-home" });
    expect(result.containers).toEqual({ [`instatic-${domain}`]: "running" });
  } finally { f.cleanup(); }
});

test("a valid SQLite database with the wrong schema is rejected before stopping the live container", () => {
  const f = fixture();
  try {
    const archive = makeNativeBackup(domain, f.paths);
    f.db.close();
    const out = extract(archive, f.root);
    const replacement = join(out, "data", "instatic.db");
    rmSync(replacement);
    const empty = new Database(replacement);
    empty.close(true);
    execFileSync("tar", ["-czf", archive, "-C", out, "."]);
    const result = action(f, ["recreate", "--domain", domain, "--from-backup"]);
    expect(result.reply.error).toContain("recovery database is invalid");
    expect(result.calls.some((call) => call[0] === "docker" && call[1] === "stop")).toBe(false);
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
  } finally { f.cleanup(); }
});

/** What the fake Docker read from --env-file, and that nothing of it is left. */
function envFileGiven(f: ReturnType<typeof fixture>, calls: string[][]) {
  const created = calls.find((call) => call[0] === "docker" && call[1] === "create")!;
  return { path: created[created.indexOf("--env-file") + 1]!, ...JSON.parse(readFileSync(join(f.root, "calls.jsonl.env"), "utf8")) };
}

test("Docker reads the key from root's own directory, never from the site home, and the copy is gone afterwards", () => {
  for (const env of [{}, { FAIL_CREATE: "1" }] as Record<string, string>[]) {
    const f = fixture();
    try {
      f.db.close();
      const result = action(f, ["recreate", "--domain", domain], env);
      expect(result.reply.ok, result.stderr).toBe(!env.FAIL_CREATE);
      const given = envFileGiven(f, result.calls);
      expect(given.path).toStartWith(`${f.state}/.run-env-`);
      expect(given).toMatchObject({ mode: 0o600, dirMode: 0o700, content: readFileSync(f.storage.envFile, "utf8") });
      expect(given.parentMode & 0o022).toBe(0);
      expect(given.content).toContain(key.trim());
      expect(existsSync(given.path)).toBe(false);
      expect(readdirSync(f.state).filter((name) => name.startsWith("."))).toEqual([]);
      expect(result.calls.flat().some((argument) => argument.includes(".instatic.env"))).toBe(false);
    } finally { f.cleanup(); }
  }
});

test("the mail bridge is ready before the storage is checked, so nothing slow runs between the check and the container", () => {
  const f = fixture();
  try {
    f.db.close();
    const result = action(f, ["recreate", "--domain", domain]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    const bridge = result.calls.findLastIndex((call) => ["systemctl", "ufw"].includes(call[0]!) || call[1] === "network");
    const checked = result.calls.findIndex((call) => call[0] === "chown");
    expect(bridge).toBeGreaterThan(-1);
    expect(bridge).toBeLessThan(checked);
    expect(result.calls.slice(checked).filter((call) => call[0] !== "curl").map((call) => call.slice(0, 2).join(" "))).toEqual([
      "chown -hR", "chown root:1500", "docker create", "docker inspect", "docker start", "docker inspect",
      "docker exec", "docker rm",
    ]);
    expect(result.calls.some((call) => call.includes("-v") || call[1] === "run")).toBe(false);
  } finally { f.cleanup(); }
});

for (const how of ["link", "directory"]) test(`a ${how} put in place of uploads before the start leaves the container unstarted and removed`, () => {
  const f = fixture();
  try {
    f.db.close();
    const victim = join(f.root, "victim");
    mkdirSync(victim);
    const commands = installCommands(f);
    writeFileSync(commands.containers, "{}");
    rmSync(f.state, { recursive: true });
    for (const path of [f.storage.dataDir, f.storage.uploadsDir, f.storage.envFile]) rmSync(path, { recursive: true });
    const result = action(f, ["create", "--domain", domain, "--port", "39000", "--tag", "1.0.0"], { SWAP_UPLOADS: `create:${how}`, VICTIM_DIR: victim });
    expect(result.reply.ok).toBe(false);
    expect(result.reply.error).toContain(how === "link" ? "refusing symlinked storage path" : "was replaced while");
    expect(result.calls.some((call) => call[0] === "docker" && call[1] === "start")).toBe(false);
    expect(result.calls).toContainEqual(["docker", "rm", "-f", `instatic-${domain}`]);
    expect(result.containers).toEqual({});
  } finally { f.cleanup(); }
});

test("a rollback does not start the previous container on a directory swapped for a link", () => {
  const f = fixture();
  try {
    f.db.close();
    const victim = join(f.root, "victim");
    mkdirSync(victim);
    const result = action(f, ["recreate", "--domain", domain], { SWAP_UPLOADS: "create:link", VICTIM_DIR: victim });
    expect(result.reply.ok).toBe(false);
    expect(result.reply.error).toContain("recovery failed");
    expect(result.calls.some((call) => call[0] === "docker" && call[1] === "start")).toBe(false);
    expect(result.containers).toEqual({ [`instatic-${domain}`]: "exited" });
  } finally { f.cleanup(); }
});

// Docker resolves the bind when the container starts, so a swap that is undone
// at once passes every check of the path.
for (const verb of ["start", "restart", "create"]) test(`${verb} stops a container that mounted another directory while the path looked right`, () => {
  const f = fixture();
  try {
    f.db.close();
    const victim = join(f.root, "victim");
    mkdirSync(victim);
    const commands = installCommands(f);
    let argv = [verb, "--domain", domain];
    if (verb === "create") {
      writeFileSync(commands.containers, "{}");
      rmSync(f.state, { recursive: true });
      for (const path of [f.storage.dataDir, f.storage.uploadsDir, f.storage.envFile]) rmSync(path, { recursive: true });
      argv = [...argv, "--port", "39000", "--tag", "1.0.0"];
    }
    const result = action(f, argv, { SWAP_UPLOADS: "start:link", VICTIM_DIR: victim });
    expect(result.reply.ok).toBe(false);
    expect(result.reply.error).toContain("started with a directory that is not its site's, so it was stopped");
    expect(result.calls).toContainEqual(["docker", "kill", `instatic-${domain}`]);
    expect(result.containers).toEqual(verb === "create" ? {} : { [`instatic-${domain}`]: "exited" });
  } finally { f.cleanup(); }
});

test("start and restart accept a container on its own directories, and refuse one whose directories cannot be read", () => {
  const f = fixture();
  try {
    f.db.close();
    for (const verb of ["start", "restart"]) {
      expect(action(f, [verb, "--domain", domain]).reply).toEqual({ ok: true, data: { domain, action: verb } });
    }
    const crashed = action(f, ["start", "--domain", domain], { CRASH_AT_START: "1" });
    expect(crashed.reply.error).toContain("did not stay up long enough");
    expect(crashed.containers).toEqual({ [`instatic-${domain}`]: "exited" });
  } finally { f.cleanup(); }
});

test("a site made for an instance gets a password that was never an argument, and is removed when it cannot", () => {
  for (const env of [{}, { FAIL_CHPASSWD: "1" }] as Record<string, string>[]) {
    const f = fixture();
    try {
      f.db.close();
      const commands = installCommands(f);
      writeFileSync(commands.containers, "{}");
      const panel = new Database(f.paths.panelDb);
      panel.run("DELETE FROM site");
      panel.close();
      rmSync(f.state, { recursive: true });
      f.paths.clpctl = join(commands.bin, "clpctl");
      const result = action(f, ["create", "--domain", domain, "--port", "39000", "--tag", "1.0.0"], env);
      expect(result.reply.ok, result.stderr).toBe(!env.FAIL_CHPASSWD);
      const added = result.calls.findIndex((call) => call[1] === "site:add:reverse-proxy");
      expect(result.calls[added + 1]).toEqual(["chpasswd"]);
      const [, password] = /^example:(\S+)\n$/.exec(readFileSync(`${commands.calls}.chpasswd`, "utf8"))!;
      expect(result.calls.flat().some((argument) => argument.includes(password!))).toBe(false);
      expect(result.calls.some((call) => call[1] === "site:delete")).toBe(env.FAIL_CHPASSWD === "1");
    } finally { f.cleanup(); }
  }
});

/** Puts a `tar` before the real one that records its arguments, then runs `after` once it has read a member. */
function wrapTar(f: ReturnType<typeof fixture>, after = "") {
  const { bin, calls } = installCommands(f);
  const log = `${calls}.tar`;
  writeFileSync(join(bin, "tar"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n/usr/bin/tar "$@"\nstatus=$?\n${after}\nexit $status\n`, { mode: 0o755 });
  return () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
}

test("a restore reads one copy of the archive, so swapping it for another site's after the first member gains nothing", () => {
  const f = fixture();
  try {
    const archive = makeNativeBackup(domain, f.paths);
    f.db.close();
    // Another site's archive: same shape, another key and other content.
    const out = extract(archive, f.root);
    writeFileSync(join(out, "instatic.env"), "INSTATIC_SECRET_KEY=the-victims-key\n");
    const stolen = new Database(join(out, "data", "instatic.db"));
    stolen.run("UPDATE content SET body = 'the victim''s rows'");
    stolen.close(true);
    const victim = join(f.root, "victim.tar.gz");
    execFileSync("tar", ["-czf", victim, "-C", out, "."]);
    const read = wrapTar(f, `ln -sfn '${victim}' '${archive}'`);
    const result = action(f, ["recreate", "--domain", domain, "--from-backup"]);
    expect(result.reply, result.stderr).toMatchObject({ ok: true });
    expect(readFileSync(f.storage.envFile, "utf8")).toContain(key.trim());
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    const extracted = read().filter((line) => line.startsWith("-xOzf"));
    expect(extracted.map((line) => line.split(" -- ")[1])).toEqual(["./meta.json", "./instatic.env", "./data/instatic.db"]);
    for (const line of extracted) expect(line).toStartWith(`-xOzf ${f.state}/.restore-`);
    expect(read().join("\n")).not.toContain(`-xOzf ${archive}`);
    expect(readdirSync(f.state).filter((name) => name.startsWith("."))).toEqual([]);
  } finally { f.cleanup(); }
});

test("a restore refuses an archive that is a link, a FIFO, a directory or too large, before touching the site", () => {
  for (const [what, place, error] of [
    ["link", (archive: string) => { renameSync(archive, `${archive}.real`); symlinkSync(`${archive}.real`, archive); }, "refusing symlinked storage path"],
    ["fifo", (archive: string) => { rmSync(archive); execFileSync("mkfifo", [archive]); }, "no recovery archive"],
    ["directory", (archive: string) => { rmSync(archive); mkdirSync(archive); }, "no recovery archive"],
    ["sparse file", (archive: string) => truncateSync(archive, 512 * 1024 * 1024 + 1), "larger than 536870912 bytes"],
  ] as const) {
    const f = fixture();
    try {
      const archive = makeNativeBackup(domain, f.paths);
      f.db.close();
      place(archive);
      const read = wrapTar(f);
      const result = action(f, ["recreate", "--domain", domain, "--from-backup"]);
      expect(result.reply.error, what).toContain(error);
      expect(read(), what).toEqual([]);
      expect(result.containers, what).toEqual({ [`instatic-${domain}`]: "running" });
      expect(readdirSync(f.state).filter((name) => name.startsWith(".")), what).toEqual([]);
    } finally { f.cleanup(); }
  }
});

test("staging an archive opens it once without following a link or waiting on a FIFO, and stops at its limit", () => {
  const root = mkdtempSync(join(tmpdir(), "instatic-stage-"));
  try {
    const archive = join(root, "archive");
    const to = (name: string) => join(root, name);
    expect(stageRecoveryArchive(archive, to("missing"))).toBe(false);
    writeFileSync(archive, "x".repeat(100));
    expect(stageRecoveryArchive(archive, to("copy"), 100)).toBe(true);
    expect(readFileSync(to("copy"), "utf8")).toBe("x".repeat(100));
    expect(statSync(to("copy")).mode & 0o777).toBe(0o600);
    expect(() => stageRecoveryArchive(archive, to("large"), 99)).toThrow("larger than 99 bytes");
    // Its size alone refuses it, before anything is written.
    expect(existsSync(to("large"))).toBe(false);
    symlinkSync(archive, to("link"));
    expect(() => stageRecoveryArchive(to("link"), to("from-link"))).toThrow("it is a link");
    execFileSync("mkfifo", [to("fifo")]);
    expect(() => stageRecoveryArchive(to("fifo"), to("from-fifo"))).toThrow("not a regular file");
    // A file that reports no size and never ends, as one growing while it is copied.
    expect(() => stageRecoveryArchive(`/proc/${process.pid}/maps`, to("growing"), 10)).toThrow("larger than 10 bytes");
    expect(statSync(to("growing")).size).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a member that expands past its limit, or takes too long, is stopped and refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "instatic-member-"));
  try {
    writeFileSync(join(root, "bomb"), "");
    truncateSync(join(root, "bomb"), 64 * 1024 * 1024);
    writeFileSync(join(root, "small"), "content");
    const archive = join(root, "archive.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", root, "./bomb", "./small"]);
    expect(statSync(archive).size).toBeLessThan(1024 * 1024);
    await extractRecoveryMember(archive, "./small", join(root, "out"), 7);
    expect(readFileSync(join(root, "out"), "utf8")).toBe("content");
    await expect(extractRecoveryMember(archive, "./small", join(root, "over"), 6)).rejects.toThrow("./small in the recovery archive is larger than 6 bytes");
    await expect(extractRecoveryMember(archive, "./bomb", join(root, "bombed"), 1024 * 1024)).rejects.toThrow("larger than 1048576 bytes");
    expect(statSync(join(root, "bombed")).size).toBeLessThanOrEqual(1024 * 1024);
    await expect(extractRecoveryMember(archive, "./absent", join(root, "none"), 1024)).rejects.toThrow("recovery archive is missing ./absent");
    await expect(extractRecoveryMember(archive, "./bomb", join(root, "slow"), 1024 ** 3, 1)).rejects.toThrow("took too long");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a restore refuses an oversized record in the archive and keeps the live site", () => {
  const f = fixture();
  try {
    const archive = makeNativeBackup(domain, f.paths);
    f.db.close();
    const out = extract(archive, f.root);
    const meta = JSON.parse(readFileSync(join(out, "meta.json"), "utf8"));
    writeFileSync(join(out, "meta.json"), JSON.stringify({ ...meta, padding: "x".repeat(64 * 1024) }));
    execFileSync("tar", ["-czf", archive, "-C", out, "."]);
    const result = action(f, ["recreate", "--domain", domain, "--from-backup"]);
    expect(result.reply.error).toContain("./meta.json in the recovery archive is larger than 65536 bytes");
    expect(rows(f.dbFile)).toEqual(["committed in WAL"]);
    expect(result.containers).toEqual({ [`instatic-${domain}`]: "running" });
  } finally { f.cleanup(); }
});
