/**
 * An Instatic site in a temporary home, and stand-ins for the commands its
 * action runs. It is in Docker unless `serve` moved it. The stand-in Docker
 * looks bound paths up when a container starts, as Docker does; the stand-in
 * systemctl records what is enabled and started, and starting a site's own unit
 * does to its data what the server would.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_INSTATIC_ACTION_PATHS, instanceStorage } from "../addons/instatic/action";
import { FIRST_SERVER_TAG } from "../addons/instatic/app/tags";

const repo = join(import.meta.dir, "..");
export const domain = "example.com";
export const key = "INSTATIC_SECRET_KEY=the-original-encryption-key\n";

/** Has account `uid` listen on the site's port. */
export function listens(procDir: string, uid: number): void {
  writeFileSync(join(procDir, "net", "tcp"), `   0: 0100007F:9858 00000000:0000 0A 00000000:00000000 00:00000000 00000000  ${uid}        0 11 1 0\n`);
}

export function fixture(legacy = false) {
  const root = mkdtempSync(join(tmpdir(), "instatic-backup-"));
  const paths = {
    ...DEFAULT_INSTATIC_ACTION_PATHS,
    homeDir: join(root, "home"), dataBaseDir: join(root, "state"), backupDir: join(root, "deleted"),
    panelDb: join(root, "panel.db"), lockDir: join(root, "locks"), jobsDir: join(root, "jobs"),
    systemdDir: join(root, "systemd"), procDir: join(root, "proc"), pinDir: join(root, "pins"),
    releaseDir: join(root, "releases"), cacheDir: join(root, "cache"),
  };
  for (const tag of [FIRST_SERVER_TAG, "1.1.0", "1.2.0"]) {
    mkdirSync(join(paths.releaseDir, tag, "dist"), { recursive: true });
    writeFileSync(join(paths.releaseDir, tag, "instatic-server"), "");
    writeFileSync(join(paths.releaseDir, tag, "dist", "index.html"), "");
  }
  mkdirSync(join(paths.procDir, "net"), { recursive: true });
  listens(paths.procDir, 1500);
  const state = join(paths.dataBaseDir, domain);
  mkdirSync(state, { recursive: true });
  const panel = new Database(paths.panelDb);
  panel.run("CREATE TABLE site (domain_name TEXT, type TEXT, reverse_proxy_url TEXT, user TEXT)");
  panel.run("INSERT INTO site VALUES (?, 'reverse-proxy', 'http://127.0.0.1:39000', 'site-user')", [domain]);
  panel.close();
  const meta = join(state, "meta.json");
  writeFileSync(meta, JSON.stringify({ domain, port: 39000, tag: "0.0.18", siteUser: "site-user", siteCreatedByAddon: false, createdAt: "20260102T030405Z",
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

export function rows(file: string): string[] {
  const db = new Database(file, { readonly: true });
  try { return (db.query("SELECT body FROM content").all() as Array<{ body: string }>).map((row) => row.body); }
  finally { db.close(); }
}

export function installCommands(f: ReturnType<typeof fixture>) {
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  const calls = join(f.root, "calls.jsonl");
  writeFileSync(calls, "");
  const containers = join(f.root, "containers.json");
  writeFileSync(containers, JSON.stringify({ [`instatic-${domain}`]: "running" }));
  const script = `#!${process.execPath}
import { Database } from 'bun:sqlite';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
const command = basename(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(process.env.TEST_CALLS, JSON.stringify([command, ...args]) + '\\n');
// The job is killed as it runs this, before or after the command did its work.
const [killWhen, killAt] = (process.env.KILL_JOB ?? '').split(':');
const killJob = (when) => { if (killWhen === when && [command, ...args].join(' ').startsWith(killAt)) { process.kill(process.ppid, 'SIGKILL'); process.exit(1); } };
killJob('before');
process.on('exit', () => { if (killWhen === 'after') killJob('after'); });
if (command === 'id') { console.log('1500'); process.exit(0); }
if (command === 'chown') process.exit(0);
if (command === 'curl') { console.log((args.at(-1).endsWith('/health') ? undefined : process.env.HTTP_CODE) ?? '200'); process.exit(0); }
if (command === 'ss') { if (process.env.PORT_TAKEN) console.log('LISTEN 0 512 127.0.0.1:39000'); process.exit(0); }
if (command === 'ufw') process.exit(0);
if (command === 'journalctl') { console.log('what the server said'); process.exit(0); }
if (command === 'runuser') { if (process.env.FAIL_MAIL) { console.error('database is locked'); process.exit(1); } console.log('seeded'); process.exit(0); }
if (command === 'df') {
  if (process.env.REMAKE_AT_DF) {
    const file = process.env.TEST_CONTAINERS + '.details', details = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...details, 'instatic-example.com': { ...details['instatic-example.com'], data: process.env.REMAKE_AT_DF } }));
  }
  console.log('size avail source target\\n100000000000 ' + (process.env.DISK_FREE ?? '90000000000') + ' /dev/sda1 /'); process.exit(0); }
// A mount is a link in place of the empty directory it hides, and the inode it is of: a real one follows no path.
const pinFile = process.env.TEST_CALLS + '.pins';
const pins = existsSync(pinFile) ? JSON.parse(readFileSync(pinFile, 'utf8')) : {};
if (command === 'mount') {
  if (process.env.FAIL_MOUNT) { console.error('mount: permission denied'); process.exit(32); }
  const [source, target] = args.slice(-2);
  rmdirSync(target);
  symlinkSync(realpathSync(source), target);
  writeFileSync(pinFile, JSON.stringify({ ...pins, [target]: statSync(target).ino }));
  process.exit(0);
}
if (command === 'umount') {
  if (!lstatSync(args.at(-1)).isSymbolicLink()) { console.error('umount: not mounted'); process.exit(32); }
  rmSync(args.at(-1));
  mkdirSync(args.at(-1));
  process.exit(0);
}
// The site user replacing uploads: by a link to another site's directory, or by another directory.
const homeUploads = () => {
  const panel = new Database(process.env.TEST_PANEL_DB, { readonly: true });
  return join(process.env.TEST_HOME, panel.query('SELECT user FROM site').get().user, 'htdocs', 'example.com', 'uploads');
};
const swapUploads = (how) => {
  const uploads = homeUploads();
  renameSync(uploads, uploads + '.own');
  if (how === 'link') symlinkSync(process.env.VICTIM_DIR, uploads);
  else mkdirSync(uploads);
};
/** What the site's visitors do until it is down, and what was already copied by then. */
const whileStopping = () => {
  if (process.env.SWAP_UPLOADS?.startsWith('stop:')) swapUploads(process.env.SWAP_UPLOADS.slice(5));
  if (!process.env.WRITE_AT_STOP) return;
  const site = join(process.env.TEST_HOME, '..', 'state', 'example.com');
  const copies = readdirSync(site).filter((name) => name.startsWith('.snapshot-')).map((name) => readdirSync(join(site, name, 'payload', 'uploads')));
  writeFileSync(process.env.TEST_CALLS + '.copied', JSON.stringify(copies));
  writeFileSync(join(homeUploads(), 'late.txt'), process.env.WRITE_AT_STOP);
  rmSync(join(homeUploads(), 'photo.txt'));
};
const serveData = (dbFile, uploads, fails) => {
  const db = new Database(dbFile);
  if (!db.query("SELECT name FROM sqlite_master WHERE name='content'").get()) {
    db.run('CREATE TABLE content (body TEXT)'); db.run("INSERT INTO content VALUES ('created')");
  }
  if (fails) {
    db.run("UPDATE content SET body='bad migration'");
    if (process.env.FAIL_RUN_UPLOADS) writeFileSync(join(uploads, 'photo.txt'), 'bad media');
  }
  db.close();
};
if (command === 'systemctl') {
  if (process.env.FAIL_SYSTEMCTL === args[0]) { console.error('systemd says no'); process.exit(1); }
  if (process.env.FAIL_SECOND_STOP && ['stop', 'disable'].includes(args[0]) && existsSync(process.env.TEST_CALLS + '.tried')) {
    if (args[0] === 'disable') rmSync(join(process.env.TEST_SYSTEMD, 'multi-user.target.wants', args.at(-1)), { force: true });
    console.error('still running');
    process.exit(1);
  }
  const dir = process.env.TEST_SYSTEMD;
  const units = args.filter((arg) => arg.startsWith('clp-instatic@'));
  const [unit] = units;
  const own = (name) => existsSync(join(dir, name));
  const wants = join(dir, 'multi-user.target.wants');
  const activeFile = join(dir, 'active.json');
  const active = existsSync(activeFile) ? JSON.parse(readFileSync(activeFile, 'utf8')) : [];
  const setActive = (name, on) => {
    const next = [...active.filter((entry) => entry !== name), ...(on ? [name] : [])];
    active.splice(0, active.length, ...next);
    writeFileSync(activeFile, JSON.stringify(active));
  };
  if (unit && !own(unit) && !existsSync(join(dir, 'clp-instatic@.service'))) { console.error('Unit ' + unit + ' not found.'); process.exit(5); }
  const link = (name) => { mkdirSync(wants, { recursive: true }); rmSync(join(wants, name), { force: true }); symlinkSync(own(name) ? '../' + name : '../clp-instatic@.service', join(wants, name)); };
  const boot = (name) => {
    if (!own(name) || active.includes(name)) return setActive(name, true);
    const body = readFileSync(join(dir, name), 'utf8');
    const env = Object.fromEntries(readFileSync(/^EnvironmentFile=(.*)$/m.exec(body)[1], 'utf8').trim().split('\\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    if (process.env.SWAP_UPLOADS?.startsWith('start:')) swapUploads(process.env.SWAP_UPLOADS.slice(6));
    // Only what is tried first is broken; what it goes back to is not.
    const tried = process.env.TEST_CALLS + '.tried';
    const fails = process.env.FAIL_RUN && !existsSync(tried);
    writeFileSync(tried, '');
    serveData(env.DATABASE_URL.slice('sqlite:'.length), env.UPLOADS_DIR, fails);
    if (fails) { console.error('Job for ' + name + ' failed'); process.exit(1); }
    setActive(name, !process.env.CRASH_AT_START);
  };
  if (args[0] === 'show' && args.includes('NRestarts')) { console.log(process.env.UNIT_RESTARTS ?? '0'); process.exit(0); }
  if (args[0] === 'show') {
    console.log(units.map((name) => 'Id=' + name + '\\nActiveState=' + (process.env.UNIT_STATE ?? (active.includes(name) ? 'active' : 'inactive'))).join('\\n\\n'));
    process.exit(0);
  }
  if (args[0] === 'start' && unit) boot(unit);
  if (args[0] === 'reenable') for (const name of units) link(name);
  if (args[0] === 'enable') for (const name of units) { link(name); if (args.includes('--now')) boot(name); }
  if (args[0] === 'disable') for (const name of units) rmSync(join(wants, name), { force: true });
  if (args[0] === 'stop' || args[0] === 'disable') for (const name of units) {
    if (own(name) && active.includes(name)) whileStopping();
    setActive(name, false);
  }
  if (args[0] === 'is-active') { const up = active.includes(unit); console.log(up ? 'active' : 'inactive'); process.exit(up ? 0 : 3); }
  process.exit(0);
}
if (command === 'clpctl') {
  const user = args.find((arg) => arg.startsWith('--siteUser='))?.slice(11);
  if (args[0] === 'site:add:reverse-proxy') {
    const panel = new Database(process.env.TEST_PANEL_DB);
    panel.run("INSERT INTO site VALUES ('example.com', 'reverse-proxy', 'http://127.0.0.1:39000', ?)", [user]);
    panel.close();
  }
  process.exit(args[0] === 'site:delete' && process.env.FAIL_SITE_DELETE ? 1 : 0);
}
if (command === 'chpasswd') { writeFileSync(process.env.TEST_CALLS + '.chpasswd', await Bun.stdin.text()); process.exit(process.env.FAIL_CHPASSWD ? 1 : 0); }
if (command === 'docker' && args[0] === 'network') { console.log(args.at(-1).includes('bridge.name') ? 'clp-instatic' : '172.30.0.1'); process.exit(0); }
if (command === 'docker') {
  const file = process.env.TEST_CONTAINERS;
  const state = JSON.parse(readFileSync(file, 'utf8'));
  // What Docker keeps of a container beyond its state: its binds' paths, and its process once started.
  const detailFile = file + '.details';
  const detail = JSON.parse(readFileSync(detailFile, 'utf8'));
  const of = (name) => detail[name] ??= { data: process.env.TEST_DATA_DIR, uploads: process.env.TEST_UPLOADS_DIR, pid: 0, policy: 'unless-stopped' };
  if (process.env.DOCKER_DOWN) { console.error('Cannot connect to the Docker daemon'); process.exit(1); }
  // Docker looks the paths up when the container starts, whatever was checked before.
  const boot = (name) => {
    const [when, how] = (process.env.SWAP_UPLOADS ?? '').split(':');
    if (when === 'start') swapUploads(how);
    const pid = String(++detail.pids);
    const app = join(process.env.TEST_PROC, pid, 'root', 'app');
    mkdirSync(app, { recursive: true });
    const got = ['data', 'uploads'].map((dir) => {
      const path = of(name)[dir];
      if (process.env.BLIND_DOCKER) return () => process.env.BLIND_DOCKER;
      if (!lstatSync(path).isSymbolicLink() || !(path in pins)) { const found = realpathSync(path); return () => found; }
      const parent = dirname(readlinkSync(path));
      return () => join(parent, readdirSync(parent).find((entry) => statSync(join(parent, entry)).ino === pins[path]));
    });
    // And puts it back, so only what the container mounted still tells.
    if (when === 'start') { renameSync(homeUploads(), homeUploads() + '.swapped'); renameSync(homeUploads() + '.own', homeUploads()); }
    ['data', 'uploads'].forEach((dir, i) => symlinkSync(got[i](), join(app, dir)));
    of(name).pid = process.env.CRASH_AT_START ? 0 : Number(pid);
    state[name] = 'running';
  };
  const mounts = (name) => JSON.stringify(['data', 'uploads', 'data/instatic.db'].filter((dir) => of(name)[dir]).map((dir) => ({ Type: 'bind', Source: of(name)[dir], Destination: '/app/' + (dir === 'data' ? of(name).dataAt ?? dir : dir) })));
  if (args[0] === 'ps') { console.log(Object.keys(state).join('\\n')); process.exit(0); }
  if (args[0] === 'inspect' && args.some((arg) => arg.includes('{{.Name}}'))) {
    const names = args.slice(args.indexOf('-f') + 2);
    // The image its record names, unless a test gave it another.
    const image = (name) => {
      const meta = join(process.env.TEST_HOME, '..', 'state', name.slice('instatic-'.length), 'meta.json');
      return of(name).image ?? 'ghcr.io/corebunch/instatic:' + (existsSync(meta) ? JSON.parse(readFileSync(meta, 'utf8')).tag : 'latest');
    };
    const last = (name) => args.some((arg) => arg.includes('RestartPolicy')) ? of(name).policy : 'mail ' + image(name) + ' ' + mounts(name);
    for (const name of names) if (name in state) console.log('/' + name + ' ' + state[name] + ' ' + last(name));
    process.exit(names.every((name) => name in state) ? 0 : 1);
  }
  if (args[0] === 'inspect' && args.some((arg) => arg.includes('RestartPolicy'))) { console.log(state[args.at(-1)] + ' ' + of(args.at(-1)).policy); process.exit(0); }
  if (args[0] === 'inspect' && args.includes('{{.State.Pid}}')) { console.log(String(state[args.at(-1)] === 'running' ? of(args.at(-1)).pid || 0 : 0)); process.exit(0); }
  if (args[0] === 'inspect') { console.log(state[args.at(-1)] ?? 'absent'); process.exit(0); }
  if (args[0] === 'stop' || args[0] === 'kill') {
    if (process.env.FAIL_STOP) process.exit(1);
    whileStopping();
    state[args[1]] = 'exited';
  }
  if (args[0] === 'wait') { state[args[1]] = 'exited'; console.log('137'); }
  if (args[0] === 'update') of(args.at(-1)).policy = args[args.indexOf('--restart') + 1];
  if (args[0] === 'rename') {
    detail[args[2]] = of(args[1]); delete detail[args[1]];
    state[args[2]] = state[args[1]]; delete state[args[1]];
  }
  if (args[0] === 'rm') {
    if (process.env.FAIL_RM) { console.error('container is in use'); process.exit(1); }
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
    if (process.env.FAIL_CREATE === '1' || args.at(-1).endsWith(':' + process.env.FAIL_CREATE)) { console.error('port is already allocated'); process.exit(125); }
    // One made again in place of the container it is named after runs what that one did.
    detail[name] = { pid: 0, policy: args[args.indexOf('--restart') + 1], again: name.endsWith('-next') };
    for (const mount of args.filter((arg, i) => args[i - 1] === '--mount')) {
      const { type, source, target } = Object.fromEntries(mount.split(',').map((field) => field.split('=')));
      if (type === 'bind') detail[name][basename(target)] = source;
    }
    state[name] = 'created';
    const [when, how] = (process.env.SWAP_UPLOADS ?? '').split(':');
    if (when === 'create') swapUploads(how);
  }
  if ((args[0] === 'start' || args[0] === 'restart') && state[args[1]] !== 'created') boot(args[1]);
  else if (args[0] === 'start') {
    const name = args[1];
    boot(name);
    const [data, uploads] = ['data', 'uploads'].map((dir) => realpathSync(join(process.env.TEST_PROC, String(of(name).pid || detail.pids), 'root', 'app', dir)));
    serveData(join(data, 'instatic.db'), uploads, false);
    writeFileSync(file, JSON.stringify(state));
    writeFileSync(detailFile, JSON.stringify(detail));
  }
  writeFileSync(file, JSON.stringify(state));
  writeFileSync(detailFile, JSON.stringify(detail));
}
`;
  writeFileSync(`${containers}.details`, JSON.stringify({ pids: 100, [`instatic-${domain}`]: { data: f.storage.dataDir, uploads: f.storage.uploadsDir, pid: 100, policy: "unless-stopped" } }));
  const app = join(f.paths.procDir, "100", "root", "app");
  mkdirSync(app, { recursive: true });
  symlinkSync(f.storage.dataDir, join(app, "data"));
  symlinkSync(f.storage.uploadsDir, join(app, "uploads"));
  for (const command of ["docker", "mount", "umount", "id", "chown", "curl", "ss", "systemctl", "systemd-run", "ufw", "clpctl", "chpasswd", "df", "journalctl", "runuser"]) writeFileSync(join(bin, command), script, { mode: 0o755 });
  return { bin, calls, containers };
}

export function runIn(f: ReturnType<typeof fixture>, body: string, extraEnv: Record<string, string> = {}) {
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
    const instatic = { ...await import('./addons/instatic/action.ts'), ...await import('./addons/instatic/docker.ts') };
    const options = { paths: ${JSON.stringify(f.paths)} };
    ${body}
  `;
  const result = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8", env: {
    ...process.env, PATH: `${commands.bin}:${process.env.PATH}`, TEST_CALLS: commands.calls,
    TEST_CONTAINERS: commands.containers, TEST_PROC: f.paths.procDir, TEST_PANEL_DB: f.paths.panelDb,
    TEST_DATA_DIR: f.storage.dataDir, TEST_UPLOADS_DIR: f.storage.uploadsDir, TEST_HOME: f.paths.homeDir, TEST_SYSTEMD: f.paths.systemdDir, ...extraEnv,
  } });
  return { code: result.status, stdout: result.stdout.trim(), stderr: result.stderr,
    calls: readFileSync(commands.calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
    containers: JSON.parse(readFileSync(commands.containers, "utf8")) };
}

export function action(f: ReturnType<typeof fixture>, argv: string[], extraEnv: Record<string, string> = {}) {
  const result = runIn(f, `process.exit(await instatic.runInstaticAction(${JSON.stringify(argv)}, options));`, extraEnv);
  if (!result.stdout) throw new Error(result.stderr || "action produced no JSON");
  return { ...result, reply: JSON.parse(result.stdout) };
}

export const unit = `clp-instatic@${domain}.service`;

export function supervised(f: ReturnType<typeof fixture>): boolean {
  return existsSync(join(f.paths.systemdDir, "multi-user.target.wants", unit));
}

/** Takes the site out of Docker, as a move would have, at `tag` and running unless `state` says otherwise. */
export function serve(f: ReturnType<typeof fixture>, tag = "1.1.0", state: "running" | "stopped" = "running"): void {
  const commands = installCommands(f);
  writeFileSync(commands.containers, "{}");
  writeFileSync(f.meta, JSON.stringify({ ...JSON.parse(readFileSync(f.meta, "utf8")), tag, runtime: "systemd", mailConnected: true }, null, 2));
  const result = action(f, ["start", "--domain", domain]);
  if (!result.reply.ok) throw new Error(result.reply.error);
  if (state === "stopped" && !action(f, ["stop", "--domain", domain]).reply.ok) throw new Error("could not stop the site");
  writeFileSync(commands.calls, "");
  rmSync(`${commands.calls}.tried`, { force: true });
}

/** The site's own unit, or null while it has none. */
export function ownUnit(f: ReturnType<typeof fixture>): string | null {
  const file = join(f.paths.systemdDir, unit);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** What the calls did to the site's unit and its containers, in order. */
export function transitions(calls: string[][]): string[] {
  return calls.filter((call) => !["network", "exec", "is-active", "show"].includes(call[1]!) && call[0] !== "journalctl" && (call[0] === "docker" ? !["ps", "inspect", "pull", "logs"].includes(call[1]!) : call.includes(unit)))
    .map((call) => call[0] === "systemctl" ? `unit ${call[1]}` : call[1] === "create" ? "create" : call.slice(1).join(" ").replaceAll(`instatic-${domain}`, "site"));
}

export const place = (f: ReturnType<typeof fixture>, name: string) => { const path = join(f.root, name); mkdirSync(path); return path; };
