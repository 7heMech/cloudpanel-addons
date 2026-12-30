import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyStorage, bootStorage, checkStorage, confirmOver, mailStorage, resumeStorage, runCount, setStorage, storageKept, storageNeeds, storageUpkeep, storageView, withdrawStorage,
  type NearSite, type StorageOptions, type StorageSiteView,
} from "../addons/resource-limits/storage";
import { newSiteStorage } from "../addons/resource-limits/action";
import { storageCard, storageCells } from "../addons/resource-limits/app/storage-view";
import { countFiles, namelessFiles, storageDisk, type StorageDisk, type StorageDiskOptions, treeCommand, walkTree } from "../addons/resource-limits/storage-disk";
import { nearSitesNotice } from "../addons/resource-limits/storage-mail";
import {
  asWeLeftIt, DatabaseError, openDatabaseServer, reaches, toGive, toTake, type Connection, type DatabaseServer, type GrantRow, type TakenRights,
} from "../addons/resource-limits/storage-mysql";
import { GB, hardLimit, levelOf, limitsOf, roomIn, shareOf, telling, usedText, withheld, type Told } from "../addons/resource-limits/storage-rules";
import { emptyQuotaFile, homePlace, mountOf, QuotaError, readMounts, type DiskMount, type QuotaKernel, type UserQuota } from "../lib/quota";
import { NO_STORAGE } from "./fixtures/storage";
import { runCommand } from "../lib/command";
import { acquireFileLock } from "../lib/file-lock";
import { countedSites, databaseFiles, mysqlDataDir, mysqlFileName, readSitesOnDisk } from "../lib/site-storage";

const MB = 1024 ** 2;
const HOUR = 3_600_000;
const OK = { ok: true, stdout: "", stderr: "", exitCode: 0 };
const NO = { ...OK, ok: false, exitCode: 1 };

// --- the rules --------------------------------------------------------------

test("a site is held to its category's limit, files and databases together", () => {
  const held = limitsOf(10 * GB, { files: 6 * GB, databases: 2 * GB });
  expect([shareOf(held), roomIn(held)]).toEqual([0.8, 2 * GB]);
  expect([limitsOf(0, { files: GB, databases: GB }), shareOf([]), roomIn([])]).toEqual([[], 0, null]);
  // A second limit, as a total over several sites would be: the fuller one counts.
  const both = [...held, { bytes: 9 * GB, used: 8.5 * GB }];
  expect([levelOf(shareOf(both)), roomIn(both)]).toEqual(["near", 0.5 * GB]);
  // What a user has plus what is left; an over site gets less than it has, and never 0, which is no limit.
  expect([hardLimit(6 * GB, 2 * GB), hardLimit(5000, 100), hardLimit(GB, -2 * GB)]).toEqual([8 * GB, 4096, 1024]);
});

test("yellow at 80%, full at 100%, and a gap between blocking and unblocking", () => {
  expect([0.79, 0.8, 0.999, 1].map(levelOf)).toEqual(["ok", "near", "near", "full"]);
  const adds = ["INSERT", "CREATE", "ALTER", "INDEX"] as const;
  expect([1.09, 1.1, 1.19, 1.2].map((share) => withheld(share, []))).toEqual([[], [...adds], [...adds], [...adds, "UPDATE"]]);
  expect([1.049, 1.05, 1.19, 1.2].map((share) => withheld(share, adds))).toEqual([[], [...adds], [...adds], [...adds, "UPDATE"]]);
  expect([1.049, 1.149, 1.15].map((share) => withheld(share, [...adds, "UPDATE"]))).toEqual([[], [...adds], [...adds, "UPDATE"]]);
});

test("administrators are told once, and again only after a day below 80%", () => {
  let told: Told | undefined;
  const steps: [number, number][] = [[0, 0.81], [1, 0.95], [2, 0.7], [3, 0.82], [4, 0.7], [27, 0.7], [28.5, 0.7], [29, 0.8]];
  expect(steps.map(([hours, share]) => {
    const said = telling(told, share, hours * HOUR);
    told = said.tell ? { at: hours * HOUR } : said.told;
    return said.tell;
  })).toEqual([true, false, false, false, false, false, false, true]);
});

test("sizes read as the page has them", () => {
  expect([usedText(3.1 * GB, 10 * GB), usedText(90 * MB, 5 * GB), usedText(16.84 * GB, 0), usedText(0, 0), usedText(10 * GB, 10 * GB)])
    .toEqual(["3.1 of 10 GB", "90 MB of 5 GB", "16.8 GB", "0 GB", "10 of 10 GB"]);
});

test("the email names the sites, and what happens next", () => {
  const site = (domain: string, used: number): NearSite => ({ domain, used, limit: 10 * GB, text: "", databases: GB });
  expect(nearSitesNotice([site("shop.example.com", 8.26 * GB)])).toMatchObject({
    heading: "shop.example.com is at 82% of its storage", facts: [["new", "8.3 of 10 GB used"], ["same", "1 GB of it in databases"]],
  });
  expect(nearSitesNotice([site("shop.example.com", 11 * GB)]).heading).toBe("shop.example.com is full");
  // Rows deleted here and there free nothing, so it does not ask for that.
  expect(nearSitesNotice([site("shop.example.com", 9 * GB)]).help!.steps.at(-1)).toBe("Delete files, or give more storage under Resource Limits.");
  const many = nearSitesNotice(Array.from({ length: 14 }, (_, index) => site(`s${index}.example.com`, 9 * GB)));
  expect([many.heading, many.facts.length, many.facts.at(-1)]).toEqual(["14 sites are near or over their storage", 13, ["new", "2 more"]]);
});

test("the switch says what keeps it off or what is not held, and nothing while all is well", () => {
  const text = (state: Partial<typeof NO_STORAGE>) => storageCard({ ...NO_STORAGE, ...state }).replace(/<h2[\s\S]*?<\/h2>/, "").replace(/<button type="button" aria-label="About[\s\S]*?<\/span><\/span>/, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  expect([text({}), text({ stage: "on" })]).toEqual(["Storage limits", "Storage limits"]);
  expect(storageCard({ ...NO_STORAGE, unsupported: "/home is on <btrfs>." })).toContain("disabled");
  expect(text({ unsupported: "/home is on <btrfs>." })).toBe("Storage limits Not possible here /home is on &lt;btrfs&gt;.");
  expect(text({ failure: "quotas could not be switched on" })).toBe("Storage limits Not switched on Quotas could not be switched on");
  expect(text({ stage: "on", problems: ["MySQL did not answer"] })).toBe("Storage limits Not held MySQL did not answer");
  const over = [{ domain: "shop.example.com", used: 6 * GB, limit: 5 * GB, text: "6 of 5 GB" }];
  expect(text({ stage: "review", over })).toBe("Storage limits 1 site would be full at once Review");
});

test("a site's storage is plain until it is near its limit", () => {
  const cells = (site: Partial<StorageSiteView> | undefined, counting = false) =>
    [...storageCells("a.example.com", site && { files: 0, databases: 0, limit: 10 * GB, level: "ok", blocked: false, ...site }, counting).matchAll(/<td class="[a-z-]+">(.*?)<\/td>/g)].map(([, cell]) => cell!);
  const within = '<span class="storage-in"> in databases</span>';
  expect(cells({ files: 2.7 * GB, databases: 0.4 * GB })).toEqual(["3.1 of 10 GB", `0.4 GB${within}`]);
  expect(cells({ files: 8.5 * GB, level: "near" })).toEqual(['<span class="badge tone-warn">8.5 of 10 GB</span>', ""]);
  expect(cells({ files: 9.5 * GB, databases: 2 * GB, level: "full", blocked: true })).toEqual([
    '<span class="badge tone-bad">11.5 of 10 GB, full</span>', `2 GB${within}, <span class="badge tone-bad">blocked</span>`]);
  expect([cells({ files: null, databases: GB }), cells(undefined), cells(undefined, true)]).toEqual([["Not counted", `1 GB${within}`], ["Not counted", ""], ["Counting", ""]]);
});

test("what is wrong with a site's storage is in its row, and why behind a question mark", () => {
  const site: StorageSiteView = { files: 11 * GB, databases: GB, limit: 10 * GB, level: "full", blocked: true };
  const text = (more: Partial<StorageSiteView>) => storageCells("a.example.com", { ...site, ...more }, false).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  expect(text({ open: "shop has rights to <all> databases" })).toBe("12 of 10 GB, full Databases: Not blocked ? shop has rights to &lt;all&gt; databases.");
  expect(text({ problem: "the size of its databases could not be read" })).toBe("12 of 10 GB, full Databases: Not checked ? The size of its databases could not be read.");
  expect(text({ files: null, limit: 0, level: "ok", blocked: false, problem: "its files are not on the disk that holds /home" })).toBe("Not counted ? Its files are not on the disk that holds /home. 1 GB in databases");
});

// --- a server ----------------------------------------------------------------

const RIGHTS = ["ALTER", "CREATE", "DELETE", "DROP", "INDEX", "INSERT", "SELECT", "UPDATE"];
let root = "";
let now = 0;
let commands: string[] = [];
let quotas: Map<number, UserQuota>;
let quotaState: "off" | "counting" | "on";
let grants: GrantRow[];
let free: number;
let asked: number;
let mysqlDown: string;
/** Refuses what a user would lose or get back, by user. */
let refuse: Record<string, DatabaseError>;
let accounts: string[];
let writers: { user: string; why: string }[];
let kernelTakes: () => void;
let connections: Connection[];
let ended: number[];
let mails: number;
let opened: number;
let walked: Record<string, number>;
const limits = new Map<string, number>();
const at = (...parts: string[]) => join(root, ...parts);
const UID = { shop: 5001, docs: 5002, extra: 5003 };

const kernel: QuotaKernel = {
  state: () => quotaState,
  on() { kernelTakes(); quotaState = "on"; },
  off() { quotaState = "off"; },
  get: (_device, uid) => quotaState === "off" ? null : quotas.get(uid) ?? { used: 0, files: 0, hard: 0, soft: 0 },
  setHard(device, uid, limit) { quotas.set(uid, { ...kernel.get(device, uid)!, ...limit }); },
  setUsed(device, uid, usage) { quotas.set(uid, { ...kernel.get(device, uid)!, ...usage }); },
};
const mount = (extra: Partial<DiskMount> = {}): DiskMount => ({ id: "0:0", source: "/dev/none", root: "/", target: root, type: "ext4", options: ["rw", "relatime"], ...extra });
const disk = (extra: StorageDiskOptions = {}): StorageDiskOptions => ({ kernel, mounts: () => [mount()], home: at("home"), module: () => true, rootUid: process.getuid!(), nameless: () => new Map(), ...extra });

const refused = (user: string) => { if (refuse[user]) throw refuse[user]; };
const server: DatabaseServer = {
  free: async (database) => { asked++; refused(database); return free; },
  grants: async (_database, users) => { users.forEach(refused); return grants.filter(({ user }) => users.includes(user)).map((row) => ({ ...row, rights: [...row.rights] })); },
  exists: async (user) => accounts.includes(user),
  writers: async () => { refused("writers"); return writers; },
  async revoke({ user }, rights) {
    const saved = JSON.parse(readFileSync(at("state", "storage-rights.json"), "utf8")).taken as { user: string; taken: string[] }[];
    expect(saved.find((record) => record.user === user)?.taken).toEqual(expect.arrayContaining(rights));
    if (refuse[`revoke ${user}`]) throw refuse[`revoke ${user}`];
    for (const row of grants) if (row.user === user) row.rights = row.rights.filter((right) => !(rights as string[]).includes(right));
    // MySQL drops a row with nothing left in it.
    grants = grants.filter((row) => row.rights.length);
  },
  async grant({ pattern, user, host }, rights) {
    refused(`grant ${user}`);
    const row = grants.find((each) => each.user === user);
    if (row) row.rights = [...row.rights, ...rights].sort();
    else grants.push({ pattern, user, host, rights: [...rights].sort() });
  },
  connections: async (users) => { refused("connections"); return connections.filter(({ id, user }) => users.includes(user) && !ended.includes(id)); },
  end: async (id) => { ended.push(id); },
};
const lost = (message = "MySQL did not answer") => new DatabaseError(message, "lost");
const refusal = (message = "MySQL refused: ERROR 1205") => new DatabaseError(message, "refused");

const options = (extra: Partial<StorageOptions> = {}): StorageOptions => ({
  paths: {
    panelDb: at("panel.db"), stateFile: at("state", "storage.json"), rightsFile: at("state", "storage-rights.json"), lockFile: at("storage.lock"), jobsDir: at("state", "jobs"),
    enabledConfig: at("enabled.conf"), systemdDir: at("systemd"), passwd: at("passwd"), actionBinary: "/usr/local/bin/clp-addons", rootUid: process.getuid!(),
  },
  run(command, args) {
    commands.push([command, ...args].join(" "));
    return command === "systemd-detect-virt" || (args[0] === "is-active" && args.includes("local-fs.target")) || (args[0] === "is-active" && !existsSync(at("systemd", args.at(-1)!))) ? NO : OK;
  },
  now: () => now,
  disk: disk(),
  walk: async (tree) => new Map(Object.entries(walked).filter(([name]) => tree.name === name || (tree.name === "shop.example.com" && name === "extra")).map(([name, used]) =>
    [name === "extra" ? UID.extra : name === "docs.example.com" ? UID.docs : UID.shop, { used, files: 1 }])),
  server: async () => { opened++; if (mysqlDown) throw lost(mysqlDown); return server; },
  wait: async () => {},
  dataDir: at("mysql"),
  startJob: () => OK,
  queueMail: () => { mails++; },
  ...extra,
});

/** A table file of whole megabytes, as MySQL keeps it. */
function table(megabytes: number, name = "posts"): void {
  writeFileSync(at("mysql", "shopdb", `${name}.ibd`), Buffer.alloc(megabytes * MB, 1));
}
const uses = (uid: number, megabytes: number) => quotas.set(uid, { ...kernel.get("", uid)!, used: megabytes * MB });
/** Whole megabytes, as a file system adds a block or two of its own. */
const whole = (bytes: number | null) => bytes === null ? null : Math.round(bytes / MB);
const hard = (uid: number) => whole(quotas.get(uid)?.hard ?? 0);
const site = (domain = "shop.example.com") => {
  const { files, databases, limit, ...rest } = storageView(options()).sites[domain]!;
  return { ...rest, files: whole(files), databases: whole(databases), limit: whole(limit) };
};
const rightsOf = (user: string) => grants.find((row) => row.user === user)!.rights;
const minute = async (minutes = 1, extra: Partial<StorageOptions> = {}) => { now += minutes * 60_000; await checkStorage(() => limits, options(extra)); };
const lastJob = () => readdirSync(at("state", "jobs")).find((id) => readFileSync(at("state", "jobs", id, "state"), "utf8").trim() === "queued")!;
const count = () => runCount(lastJob(), () => limits, options());

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clp-storage-"));
  for (const dir of ["state", "systemd", "home/shop", "home/docs", "home/extra", "mysql/shopdb"]) mkdirSync(at(dir), { recursive: true, mode: 0o700 });
  now = Date.parse("2026-12-01T12:00:00Z");
  [commands, quotas, quotaState, free, asked, mysqlDown, refuse, connections, ended, mails] = [[], new Map(), "off", 0, 0, "", {}, [], [], 0];
  [accounts, writers, kernelTakes, opened] = [["shopuser", "reader"], [], () => {}, 0];
  walked = { "shop.example.com": 20 * MB, extra: 10 * MB, "docs.example.com": 5 * MB };
  grants = [{ pattern: "shopdb", user: "shopuser", host: "%", rights: [...RIGHTS] }, { pattern: "shopdb", user: "reader", host: "%", rights: ["SELECT"] }];
  limits.clear();
  limits.set("shop.example.com", 100 * MB);
  writeFileSync(at("enabled.conf"), "");
  writeFileSync(at("passwd"), Object.entries(UID).map(([name, uid]) => `${name}:x:${uid}:${UID.shop}::${at("home", name)}:/bin/bash\n`).join(""));
  const db = new Database(at("panel.db"));
  db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, type TEXT, domain_name TEXT, user TEXT)");
  db.run("CREATE TABLE ssh_user (id INTEGER PRIMARY KEY, site_id INTEGER, user_name TEXT)");
  db.run("CREATE TABLE database_server (id INTEGER PRIMARY KEY, host TEXT)");
  db.run(`CREATE TABLE "database" (id INTEGER PRIMARY KEY, site_id INTEGER, database_server_id INTEGER, name TEXT)`);
  db.run("CREATE TABLE database_user (id INTEGER PRIMARY KEY, database_id INTEGER, user_name TEXT, updated_at TEXT)");
  db.run("INSERT INTO site VALUES (1, 'php', 'shop.example.com', 'shop'), (2, 'static', 'docs.example.com', 'docs')");
  db.run("INSERT INTO ssh_user VALUES (1, 1, 'extra')");
  db.run("INSERT INTO database_server VALUES (1, '127.0.0.1'), (2, 'db.example.com')");
  db.run(`INSERT INTO "database" VALUES (1, 1, 1, 'shopdb'), (2, 2, 2, 'faraway')`);
  db.run("INSERT INTO database_user VALUES (1, 1, 'shopuser', 'a'), (2, 1, 'reader', 'a')");
  db.close();
  table(10);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function switchedOn(): Promise<void> {
  await setStorage(true, [], limits, options());
  await count();
  expect(storageView(options()).stage).toBe("on");
}

test("off, nothing about the disk or MySQL is touched, and no timer exists", async () => {
  await checkStorage(() => limits, options());
  await applyStorage(limits, options());
  expect(await storageUpkeep(options())).toBeNull();
  expect(storageView(options())).toMatchObject({ stage: "off", problems: [], sites: {} });
  expect([readdirSync(at("systemd")), readdirSync(at("state")), quotas.size, asked]).toEqual([[], [], 0, 0]);
  expect(commands.filter((command) => !command.startsWith("systemd-detect-virt"))).toEqual([]);
});

test("switched on, the files are counted and each user may add what the site has left", async () => {
  await setStorage(true, [], limits, options());
  expect(storageView(options())).toMatchObject({ stage: "counting", job: { state: "queued" }, sites: {} });
  expect(quotas.size).toBe(0);
  await count();
  expect(commands).toContain(`mount -o remount,usrjquota=aquota.user,jqfmt=vfsv1 ${root}`);
  expect(site()).toMatchObject({ files: 30, databases: 10, limit: 100, level: "ok", blocked: false });
  // 100 less 10 in databases: the site's own user and its extra one share the 60 left.
  expect([hard(UID.shop), hard(UID.extra), hard(UID.docs)]).toEqual([80, 70, 0]);
  expect(readdirSync(at("systemd")).sort()).toEqual(["clp-addons-storage-boot.service", "clp-addons-storage.service", "clp-addons-storage.timer"]);
  expect(whole(countedSites(process.getuid!(), now, at("state", "storage.json"))!.sites["shop.example.com"]!.databases)).toBe(10);

  // The database grew by 15, the extra user by 5: what is left goes down for both.
  table(25);
  uses(UID.extra, 15);
  await minute();
  expect([hard(UID.shop), hard(UID.extra)]).toEqual([60, 55]);
  // A category without a limit leaves the site without one at once.
  limits.clear();
  await applyStorage(limits, options());
  expect([hard(UID.shop), hard(UID.extra)]).toEqual([0, 0]);
});

test("sites that would be over at once are named first, and nobody is held until that is agreed to", async () => {
  walked["shop.example.com"] = 120 * MB;
  await setStorage(true, [], limits, options());
  await count();
  expect(storageView(options())).toMatchObject({ stage: "review", over: [{ domain: "shop.example.com", text: "0.1 GB of 100 MB" }] });
  await minute();
  expect([hard(UID.shop), rightsOf("shopuser")]).toEqual([0, RIGHTS]);
  await expect(setStorage(true, [], limits, options())).rejects.toThrow("over their storage at once: shop.example.com (0.1 GB of 100 MB)");
  await setStorage(true, ["shop.example.com"], limits, options());
  expect(storageView(options()).stage).toBe("on");
  // Until MySQL has said how much of its files is in use, they hold no file back.
  expect(hard(UID.shop)).toBe(90);
  await minute();
  expect(hard(UID.shop)).toBe(80);
});

test("a change of limits names the sites it puts over at once, and only those", async () => {
  await switchedOn();
  const to = (domain: string, megabytes: number, known: string[] = []) => () => confirmOver(limits, new Map([...limits, [domain, megabytes * MB]]), known, options());
  expect(to("shop.example.com", 39)).toThrow("shop.example.com (40 MB of 39 MB)");
  expect(to("docs.example.com", 4)).toThrow("docs.example.com");
  expect(to("shop.example.com", 39, ["shop.example.com"])).not.toThrow();
  expect(to("shop.example.com", 41)).not.toThrow();
  // Already over, and given more: nothing gets worse.
  limits.set("shop.example.com", 20 * MB);
  expect(to("shop.example.com", 30)).not.toThrow();
  await setStorage(false, [], limits, options());
  expect(to("shop.example.com", 1)).not.toThrow();
});

test("at 110% the database users lose what adds data, and it all comes back once the site is under again", async () => {
  await switchedOn();
  uses(UID.shop, 70);
  table(29);
  await minute();
  expect(site()).toMatchObject({ level: "full", blocked: false });
  // 70 and 10 of files leave 20, and there are 29 in databases: a site over its limit adds no file.
  expect(hard(UID.shop)).toBe(61);
  expect(rightsOf("shopuser")).toEqual(RIGHTS);

  table(31);
  await minute();
  expect(site().blocked).toBe(true);
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "SELECT", "UPDATE"]);
  expect(rightsOf("reader")).toEqual(["SELECT"]);
  table(41);
  await minute();
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "SELECT"]);

  // MySQL's files stay as big as they were: what is free inside them counts as free.
  free = 14 * MB;
  table(41, "posts");
  await minute();
  expect([site().databases, site().blocked]).toEqual([27, true]);
  free = 17 * MB;
  await minute(6);
  expect([site().databases, site().blocked]).toEqual([24, false]);
  expect(rightsOf("shopuser")).toEqual(RIGHTS);
  expect(JSON.parse(readFileSync(at("state", "storage-rights.json"), "utf8")).taken).toEqual([]);
});

test("MySQL is asked only about a site near its limit whose files changed", async () => {
  await switchedOn();
  table(40);
  await minute();
  expect(asked).toBe(0);
  table(55);
  await minute();
  expect(asked).toBe(1);
  await minute();
  await minute(30);
  expect(asked).toBe(1);
  // Files full of free space block nobody.
  free = 60 * MB;
  table(90);
  await minute();
  expect([asked, site().databases, site().blocked]).toEqual([2, 30, false]);
});

test("a crash halfway is put right, and someone else's change is left alone", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  refuse["revoke shopuser"] = lost("the connection was lost");
  await minute();
  expect(storageView(options()).problems[0]).toContain("Databases are only counted now, not blocked or unblocked. the connection was lost");
  expect(rightsOf("shopuser")).toEqual(RIGHTS);
  refuse = {};
  await minute(6);
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "SELECT", "UPDATE"]);

  // CloudPanel writes a user anew when somebody edits it, here with every right and later with one.
  const edited = (rights: string[], stamp: string) => {
    grants[0]!.rights = rights;
    const db = new Database(at("panel.db"));
    db.run("UPDATE database_user SET updated_at = ? WHERE id = 1", [stamp]);
    db.close();
  };
  edited([...RIGHTS], "b");
  await minute();
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "SELECT", "UPDATE"]);
  edited(["SELECT"], "c");
  await minute();
  uses(UID.shop, 20);
  await minute();
  expect([site().blocked, rightsOf("shopuser")]).toEqual([false, ["SELECT"]]);
});

/** A second site with a database here. */
function docsDatabase(megabytes: number): void {
  const db = new Database(at("panel.db"));
  db.run(`INSERT INTO "database" VALUES (3, 2, 1, 'docsdb')`);
  db.run("INSERT INTO database_user VALUES (3, 3, 'docsuser', 'a')");
  db.close();
  accounts.push("docsuser");
  grants.push({ pattern: "docsdb", user: "docsuser", host: "%", rights: [...RIGHTS] });
  limits.set("docs.example.com", 100 * MB);
  mkdirSync(at("mysql/docsdb"));
  writeFileSync(at("mysql/docsdb/pages.ibd"), Buffer.alloc(megabytes * MB, 1));
}
const TAKEN = ["DELETE", "DROP", "SELECT", "UPDATE"];
const problems = () => storageView(options()).problems;

test("what MySQL refuses about one site stops no other, is said with its name, and tried again after five minutes", async () => {
  docsDatabase(10);
  await switchedOn();
  uses(UID.shop, 92);
  uses(UID.docs, 102);
  await minute();
  expect([rightsOf("shopuser"), rightsOf("docsuser")]).toEqual([TAKEN, TAKEN]);
  // The first by name cannot get its rights back, and the second does.
  refuse["grant docsuser"] = refusal();
  uses(UID.shop, 20);
  uses(UID.docs, 20);
  await minute();
  expect([rightsOf("shopuser"), rightsOf("docsuser")]).toEqual([RIGHTS, TAKEN]);
  expect(problems()).toEqual(["The databases of docs.example.com stay as they are. MySQL refused: ERROR 1205"]);
  expect(site("docs.example.com")).toMatchObject({ blocked: true, problem: "MySQL gave no answer about its databases" });
  opened = 0;
  await minute();
  expect(opened).toBe(0);
  refuse = {};
  await minute(5);
  expect([rightsOf("docsuser"), problems()]).toEqual([RIGHTS, []]);
  // Asked about its size, one that is refused is neither blocked nor in the way.
  refuse.docsdb = refusal();
  uses(UID.shop, 92);
  uses(UID.docs, 102);
  await minute();
  expect([rightsOf("shopuser"), rightsOf("docsuser")]).toEqual([TAKEN, RIGHTS]);
});

test("a file is not refused for what may be free space in a database, while MySQL does not say", async () => {
  await switchedOn();
  mysqlDown = "MySQL did not answer";
  table(95);
  await minute();
  // 100 less the 30 there are, not less the 95 MB of a table that can be empty inside.
  expect([hard(UID.shop), site().databases, site().blocked, mails]).toEqual([90, 95, false, 0]);
  mysqlDown = "";
  free = 45 * MB;
  await minute(5);
  expect([hard(UID.shop), site().databases]).toEqual([40, 50]);
  // It grew since, and MySQL is gone again: held to what it last said.
  mysqlDown = "MySQL did not answer";
  table(120);
  await minute();
  expect([hard(UID.shop), site().databases]).toEqual([40, 75]);
});

test("a database that cannot be read is neither blocked nor given back, and its limits stay", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  const before = hard(UID.shop);
  rmSync(at("mysql", "shopdb"), { recursive: true });
  writeFileSync(at("mysql", "shopdb"), "not a folder");
  uses(UID.shop, 5);
  limits.set("shop.example.com", 200 * MB);
  await minute();
  expect([site().blocked, rightsOf("shopuser"), hard(UID.shop)]).toEqual([true, TAKEN, before]);
  expect(site().problem).toBe("the size of its databases could not be read");
  // Without a limit there is nothing to know.
  limits.clear();
  await minute();
  expect([site().blocked, rightsOf("shopuser"), hard(UID.shop)]).toEqual([false, RIGHTS, 0]);
});

test("the moment a table written anew takes the old one's place frees nobody", async () => {
  await switchedOn();
  uses(UID.shop, 82);
  table(20);
  await minute();
  const before = hard(UID.shop);
  expect(site().blocked).toBe(true);
  renameSync(at("mysql/shopdb/posts.ibd"), at("mysql/shopdb/#sql2-5a-9.ibd"));
  await minute();
  expect([site().databases, site().blocked, rightsOf("shopuser"), hard(UID.shop)]).toEqual([20, true, TAKEN, before]);
  rmSync(at("mysql/shopdb/#sql2-5a-9.ibd"));
  table(1);
  await minute();
  expect([site().databases, site().blocked, rightsOf("shopuser")]).toEqual([1, false, RIGHTS]);
});

test("a use the kernel does not tell is unknown and not nothing", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  const before = hard(UID.shop);
  await minute(1, { disk: disk({ kernel: { ...kernel, get: (device, uid) => uid === UID.shop ? null : kernel.get(device, uid) } }) });
  expect(site()).toMatchObject({ files: null, blocked: true, problem: "the kernel did not say how much its files take" });
  expect([rightsOf("shopuser"), hard(UID.shop)]).toEqual([TAKEN, before]);
});

test("a site whose limit is taken away gets its rights back, also while quotas are off", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  quotaState = "off";
  kernelTakes = () => { throw new QuotaError("no", 3); };
  await minute();
  expect(rightsOf("shopuser")).toEqual(TAKEN);
  limits.clear();
  await minute();
  expect([rightsOf("shopuser"), site().blocked]).toEqual([RIGHTS, false]);
});

test("a blocked site whose files stop being countable is let go, as it has no limit then", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  expect(rightsOf("shopuser")).toEqual(TAKEN);
  const db = new Database(at("panel.db"));
  db.run("UPDATE site SET user = 'docs' WHERE id = 1");
  db.close();
  await minute();
  expect([rightsOf("shopuser"), hard(UID.shop)]).toEqual([RIGHTS, 0]);
  expect(site()).toMatchObject({ blocked: false, limit: 0, problem: "its Unix user docs is missing or not its own" });
});

test("a check that is killed halfway leaves word of the connections it was about to change", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  let kept: unknown;
  await minute(1, { server: async () => { kept = savedState().older.changed; return server; } });
  expect(kept).toEqual(["shopuser", "reader"]);
  expect(savedState().older).toBeUndefined();
});

test("a user we took everything from gets it back, and one that was removed does not", async () => {
  grants[1]!.rights = ["INSERT"];
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  expect(grants.map(({ user }) => user)).toEqual(["shopuser"]);
  uses(UID.shop, 20);
  await minute();
  expect(rightsOf("reader")).toEqual(["INSERT"]);
  uses(UID.shop, 92);
  await minute();
  accounts = ["shopuser"];
  uses(UID.shop, 20);
  await minute();
  expect([grants.map(({ user }) => user), JSON.parse(readFileSync(at("state", "storage-rights.json"), "utf8")).taken]).toEqual([["shopuser"], []]);
});

test("the rights of a database the panel no longer has go back too", async () => {
  await switchedOn();
  uses(UID.shop, 100);
  await minute();
  const db = new Database(at("panel.db"));
  db.run(`DELETE FROM "database" WHERE id = 1`);
  db.close();
  await minute();
  expect([rightsOf("shopuser"), JSON.parse(readFileSync(at("state", "storage-rights.json"), "utf8")).taken]).toEqual([RIGHTS, []]);
});

test("UPDATE comes back first, below 115%, and somebody's own choice is not widened", async () => {
  await switchedOn();
  uses(UID.shop, 98);
  await minute();
  expect(rightsOf("shopuser")).toEqual(TAKEN);
  uses(UID.shop, 101);
  await minute();
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "SELECT"]);
  uses(UID.shop, 96);
  await minute();
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "SELECT"]);
  uses(UID.shop, 94);
  await minute();
  expect([rightsOf("shopuser"), site().blocked]).toEqual([TAKEN, true]);
  // Without DELETE by hand: that and nothing more is what it has afterwards.
  grants[0]!.rights = ["DROP", "SELECT", "UPDATE"];
  uses(UID.shop, 20);
  await minute();
  expect(rightsOf("shopuser")).toEqual(["DROP", "SELECT", "UPDATE"]);
});

const rightsFile = () => at("state", "storage-rights.json");
/** Runs `body` with a server that is killed at `step`: what is saved from then on never was. */
async function killedAt(step: "writers" | "connections", body: (server: DatabaseServer) => Promise<unknown>): Promise<void> {
  const files = [at("state", "storage.json"), rightsFile()];
  let saved: (string | null)[] | undefined;
  await body({ ...server, async [step](...given: never[]) {
    saved ??= files.map((file) => existsSync(file) ? readFileSync(file, "utf8") : null);
    return (server[step] as (...given: never[]) => Promise<never>)(...given);
  } });
  for (const [index, file] of files.entries()) saved![index] === null ? rmSync(file, { force: true }) : writeFileSync(file, saved![index]!, { mode: 0o600 });
}

test("UPDATE taken by a check that then failed or was killed comes back below 115% all the same", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  uses(UID.shop, 103);
  refuse.writers = refusal();
  await minute();
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "SELECT"]);
  refuse = {};
  uses(UID.shop, 91);
  await minute();
  expect(problems()).toEqual([expect.stringContaining("The databases of shop.example.com stay as they are")]);
  await minute(5);
  expect([rightsOf("shopuser"), problems()]).toEqual([TAKEN, []]);

  uses(UID.shop, 103);
  await killedAt("writers", (server) => minute(1, { server: async () => server }));
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "SELECT"]);
  uses(UID.shop, 91);
  await minute();
  expect(rightsOf("shopuser")).toEqual(TAKEN);
});

test("switching off that is killed once the rights are back leaves a site that is still full to be blocked again", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  await killedAt("connections", (server) => setStorage(false, [], limits, options({ server: async () => server })));
  expect(rightsOf("shopuser")).toEqual(RIGHTS);
  quotaState = "on";
  uses(UID.shop, 92);
  await minute();
  expect([rightsOf("shopuser"), site().blocked]).toEqual([TAKEN, true]);
});

test("rights that came back in a check that was killed are not taken for missing", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  uses(UID.shop, 20);
  await killedAt("connections", (server) => minute(1, { server: async () => server }));
  expect([rightsOf("shopuser"), JSON.parse(readFileSync(rightsFile(), "utf8")).taken.length]).toEqual([RIGHTS, 0]);
  // Between 105% and 110%, where only a site that is blocked stays so.
  uses(UID.shop, 87);
  await minute();
  expect([rightsOf("shopuser"), site().blocked]).toEqual([RIGHTS, false]);
  // The empty record says so while the limits are on, and goes with them.
  expect(JSON.parse(readFileSync(rightsFile(), "utf8")).taken).toEqual([]);
  await setStorage(false, [], limits, options());
  expect(existsSync(rightsFile())).toBe(false);
});

test("only the states our own statements leave count as ours", () => {
  const row = (rights: string[]): GrantRow => ({ pattern: "shopdb", user: "shopuser", host: "%", rights: [...rights].sort() });
  const adds = ["INSERT", "CREATE", "ALTER", "INDEX"] as const;
  const record: TakenRights = { pattern: "shopdb", user: "shopuser", host: "%", domain: "shop.example.com", database: "shopdb", had: RIGHTS, taken: [...adds, "UPDATE"] };
  const states = [RIGHTS, TAKEN, ["DELETE", "DROP", "SELECT"], ["CREATE", ...TAKEN], ["CREATE", "DELETE", "DROP", "SELECT"], ["DELETE", "DROP"], [], [...RIGHTS, "TRIGGER"]];
  expect(states.map((rights) => asWeLeftIt(row(rights), record))).toEqual([true, true, true, false, false, false, false, false]);
  expect(toGive(row(TAKEN), record)).toEqual([...adds]);
  // With a gift the rest comes too. Of a user with nothing left there is no telling a gift from another choice.
  expect([toGive(row(["CREATE", ...TAKEN]), record), toGive(row(["DELETE", "SELECT", "TRIGGER"]), record)]).toEqual([["INSERT", "ALTER", "INDEX"], []]);
  expect(toGive(row(["SELECT"]), { ...record, had: ["INSERT"], taken: ["INSERT"] })).toEqual([]);
  // Down from 120%: UPDATE is granted while the record still names it.
  const site = { domain: "shop.example.com", database: "shopdb" };
  expect(toTake(row(["DELETE", "DROP", "SELECT"]), [...adds], record, site)).toEqual({ grant: ["UPDATE"], record: { ...record, taken: [...adds] }, revoke: [] });
  expect(toTake(row(["CREATE", "SELECT"]), [...adds], record, site)).toMatchObject({ grant: [], record: { had: ["CREATE", "SELECT"], taken: ["CREATE"] }, revoke: ["CREATE"] });
});

test("a site that can still be filled past 110% is said to be, on the page and in Setup, and looked at again", async () => {
  await switchedOn();
  writers = [{ user: "shopuser", why: "has rights to all databases" }, { user: "old", why: "is not one of its users in CloudPanel" }];
  uses(UID.shop, 92);
  await minute();
  const said = "shopuser has rights to all databases; old is not one of its users in CloudPanel";
  expect(rightsOf("shopuser")).toEqual(TAKEN);
  expect([site().open, problems()]).toEqual([said, [`shop.example.com is far over the limit, but new data can still be added: ${said}.`]]);
  expect(storageNeeds(options())).toEqual([]);
  await minute(5);
  expect(storageNeeds(options())).toMatchObject([{ title: "Storage limits are not held", reason: expect.stringContaining("shopuser has rights to all databases") }]);
  writers = [];
  await minute(5);
  expect([site().open, problems(), storageNeeds(options())]).toEqual([undefined, [], []]);
  opened = 0;
  await minute();
  expect(opened).toBe(0);
});

test("a right that reaches another database too is not taken, given back where it was, and named", async () => {
  // It could reach one the panel does not have, which anybody with the grant can make: that alone stops nothing.
  grants[0]!.pattern = "%db";
  mkdirSync(at("mysql", "ourdb"));
  await switchedOn();
  grants[0]!.host = "it's";
  uses(UID.shop, 92);
  await minute();
  expect([rightsOf("shopuser"), site().open]).toEqual([RIGHTS, "shopuser has a host name that cannot be used here"]);
  grants[0]!.host = "%";
  await minute(5);
  expect([rightsOf("shopuser"), site().open]).toEqual([TAKEN, undefined]);
  // A database of another site, made since, matches the same pattern.
  docsDatabase(10);
  await minute();
  expect([rightsOf("shopuser"), site().open, site().blocked]).toEqual([RIGHTS, "shopuser has rights that also reach another site's database", false]);
});

test("while MySQL does not answer nothing is blocked or lifted, and that is said", async () => {
  await switchedOn();
  uses(UID.shop, 100);
  await minute();
  expect(site().blocked).toBe(true);
  mysqlDown = "MySQL did not answer";
  uses(UID.shop, 20);
  await minute();
  expect([site().blocked, rightsOf("shopuser").includes("INSERT")]).toEqual([true, false]);
  expect(storageView(options()).problems).toEqual(["Databases are only counted now, not blocked or unblocked. MySQL did not answer"]);
  // A restart of MySQL is no reason to call anybody.
  expect(storageNeeds(options())).toEqual([]);
  opened = 0;
  await minute();
  expect(opened).toBe(0);
  await minute(5);
  expect(storageNeeds(options())).toMatchObject([{ title: "Storage limits are not held" }]);
  mysqlDown = "";
  await minute(5);
  expect([site().blocked, rightsOf("shopuser"), storageView(options()).problems]).toEqual([false, RIGHTS, []]);
  now += 11 * 60_000;
  expect(storageNeeds(options())).toMatchObject([{ title: "Storage limits have stopped" }]);
});

test("a size that cannot be read keeps the last one, and says so", async () => {
  await switchedOn();
  rmSync(at("mysql", "shopdb"), { recursive: true });
  writeFileSync(at("mysql", "shopdb"), "not a folder");
  await minute();
  expect(site()).toMatchObject({ databases: 10, problem: "the size of its databases could not be read" });
  expect(storageView(options()).problems[0]).toContain("shop.example.com");
  expect(hard(UID.shop)).toBe(80);
});

test("a connection from before is closed when it is idle, and one at work gets its time", async () => {
  await switchedOn();
  uses(UID.shop, 100);
  connections = [
    { id: 1, user: "shopuser", idle: true, seconds: 40 }, { id: 2, user: "shopuser", idle: false, seconds: 2 },
    { id: 3, user: "shopuser", idle: true, seconds: 1 }, { id: 4, user: "someone", idle: true, seconds: 900 },
  ];
  await minute();
  expect(ended).toEqual([1]);
  connections[1]!.idle = true;
  // One opened since has the rights of now.
  connections.push({ id: 5, user: "shopuser", idle: true, seconds: 50 });
  await minute();
  expect(ended).toEqual([1, 2, 3]);
});

test("connections from before are not forgotten when MySQL goes away, nor when they are never idle", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  connections = [{ id: 1, user: "shopuser", idle: true, seconds: 40 }, { id: 2, user: "shopuser", idle: false, seconds: 0 }];
  refuse.connections = lost();
  await minute();
  expect([rightsOf("shopuser"), ended]).toEqual([TAKEN, []]);
  refuse = {};
  await minute(5);
  expect(ended).toEqual([1]);
  // One of the two users changed, and the other could not be.
  await minute(9);
  for (let each = 0; each < 8; each++) await minute();
  expect(ended).toEqual([1]);
  await minute();
  expect(ended).toEqual([1, 2]);
});

test("looking again at a site that cannot be blocked closes no connection, and keeps no other from being closed", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  writers = [{ user: "reader", why: "has rights to all databases" }];
  connections = [{ id: 1, user: "shopuser", idle: false, seconds: 0 }];
  await minute();
  // Opened since, so with the rights of now.
  connections.push({ id: 2, user: "shopuser", idle: true, seconds: 900 });
  for (let each = 0; each < 9; each++) await minute();
  expect(ended).toEqual([]);
  // Another site's change does not make the first connection wait anew.
  docsDatabase(10);
  uses(UID.docs, 102);
  connections.push({ id: 3, user: "docsuser", idle: false, seconds: 0 });
  await minute();
  expect(ended).toEqual([1]);
  for (let each = 0; each < 10; each++) await minute();
  expect(ended).toEqual([1, 3]);
});

test("a site past 80% is mailed about once, by a unit of its own, and stays due until the mail is on its way", async () => {
  await switchedOn();
  uses(UID.shop, 62);
  await minute();
  expect([site().level, mails]).toEqual(["near", 1]);
  await mailStorage(() => false, options());
  await minute();
  expect(mails).toBe(1);
  await minute(10);
  expect(mails).toBe(2);
  const sent: string[][] = [];
  await mailStorage((sites) => { sent.push(sites.map(({ domain, text }) => `${domain} ${text}`)); return true; }, options());
  await minute(20);
  await mailStorage((sites) => { sent.push(sites.map(({ domain }) => domain)); return true; }, options());
  expect([mails, sent]).toEqual([2, [["shop.example.com 82 MB of 100 MB"]]]);
});

test("switched off, everything is as it was, rights first", async () => {
  quotas.set(UID.docs, { used: 0, files: 0, hard: 7 * MB, soft: 6 * MB });
  await switchedOn();
  uses(UID.shop, 100);
  await minute();
  mysqlDown = "MySQL did not answer";
  await expect(setStorage(false, [], limits, options())).rejects.toThrow("A database user has rights to get back first, so storage limits stay on. MySQL did not answer");
  expect([storageView(options()).stage, quotaState, existsSync(at("aquota.user"))]).toEqual(["on", "on", true]);
  mysqlDown = "";
  await setStorage(false, [], limits, options());
  expect(rightsOf("shopuser")).toEqual(RIGHTS);
  expect([quotaState, existsSync(at("aquota.user")), readdirSync(at("systemd"))]).toEqual(["off", false, []]);
  expect(commands).toContain(`mount -o remount,usrjquota= ${root}`);
  expect(storageView(options())).toMatchObject({ stage: "off", sites: {} });
  expect(storageKept(options())).toBeNull();
});

test("switched off, connections with fewer rights are closed, and trouble with that keeps nothing on", async () => {
  await switchedOn();
  uses(UID.shop, 100);
  await minute();
  connections = [{ id: 1, user: "shopuser", idle: true, seconds: 5 }, { id: 2, user: "shopuser", idle: false, seconds: 0 }, { id: 3, user: "someone", idle: true, seconds: 900 }];
  await setStorage(false, [], limits, options());
  expect([ended, storageView(options()).stage]).toEqual([[1, 2], "off"]);

  await switchedOn();
  uses(UID.shop, 100);
  await minute();
  refuse.connections = refusal();
  await setStorage(false, [], limits, options());
  expect([rightsOf("shopuser"), storageView(options()).stage]).toEqual([RIGHTS, "off"]);

  // Its rights came back at the last check, and a connection still waits for its turn.
  refuse = {};
  ended = [];
  await switchedOn();
  uses(UID.shop, 100);
  connections = [];
  await minute();
  connections = [{ id: 4, user: "shopuser", idle: false, seconds: 0 }];
  uses(UID.shop, 20);
  await minute();
  expect([rightsOf("shopuser"), ended]).toEqual([RIGHTS, []]);
  // Opened since, so with every right.
  connections.push({ id: 5, user: "shopuser", idle: true, seconds: 5 });
  await setStorage(false, [], limits, options());
  expect([ended, storageView(options()).stage]).toEqual([[4], "off"]);
});

test("switched off, one user that cannot get its rights back keeps no other from them, and the limits go on", async () => {
  docsDatabase(10);
  await switchedOn();
  uses(UID.shop, 92);
  uses(UID.docs, 102);
  await minute();
  refuse["grant docsuser"] = refusal();
  await expect(setStorage(false, [], limits, options())).rejects.toThrow("A database user has rights to get back first, so storage limits stay on. MySQL refused: ERROR 1205");
  expect([rightsOf("shopuser"), rightsOf("docsuser")]).toEqual([RIGHTS, TAKEN]);
  // Still on and still over, so the first is blocked again.
  refuse = {};
  await minute();
  expect([rightsOf("shopuser"), rightsOf("docsuser")]).toEqual([TAKEN, TAKEN]);
});

test("repair leaves the limits to a check that is running", async () => {
  await switchedOn();
  const lock = await acquireFileLock(at("storage.lock"), 1, "");
  try { expect(await storageUpkeep(options())).toBeNull(); } finally { lock.release(); }
});

test("a disk that had quotas already keeps them, and the limits somebody else set", async () => {
  quotaState = "on";
  quotas.set(UID.shop, { used: 30 * MB, files: 1, hard: 500 * MB, soft: 400 * MB });
  await switchedOn();
  expect(existsSync(at("aquota.user"))).toBe(false);
  expect(readdirSync(at("systemd")).sort()).toEqual(["clp-addons-storage.service", "clp-addons-storage.timer"]);
  expect(hard(UID.shop)).toBe(90);
  await setStorage(false, [], limits, options());
  expect([quotaState, quotas.get(UID.shop)]).toEqual(["on", { used: 30 * MB, files: 1, hard: 500 * MB, soft: 400 * MB }]);
  expect(commands.filter((command) => command.startsWith("mount"))).toEqual([]);
});

test("disabled and enabled again, the limits come back after a new count", async () => {
  await switchedOn();
  expect(storageKept(options())).toBe("used");
  await withdrawStorage(options());
  expect([storageKept(options()), quotaState, readdirSync(at("systemd"))]).toEqual(["resume", "off", []]);
  await resumeStorage(options());
  expect(storageView(options()).stage).toBe("counting");
  await count();
  expect([storageView(options()).stage, hard(UID.shop)]).toEqual(["on", 80]);
});

test("a boot puts quotas on again with the count they had; one that came late counts anew, holding nobody", async () => {
  await switchedOn();
  uses(UID.shop, 40);
  quotaState = "off";
  await bootStorage(options());
  expect(quotaState as string).toBe("on");
  await minute();
  expect([site().files, storageView(options()).recounting]).toEqual([50, false]);

  quotaState = "off";
  await minute();
  expect(storageView(options())).toMatchObject({ stage: "on", recounting: true, job: { state: "queued" } });
  expect(site().files).toBeNull();
  // Its limit belongs to the old count, so it is gone at once and not when the new one starts.
  expect(hard(UID.shop)).toBe(0);
  const before = lastJob();
  await minute();
  expect(lastJob()).toBe(before);
  await count();
  expect([storageView(options()).recounting, hard(UID.shop)]).toEqual([false, 80]);
});

const mounts = () => commands.filter((command) => command.startsWith("mount")).length;
const quotaFile = () => readFileSync(at("aquota.user"), "utf8");
const savedState = () => JSON.parse(readFileSync(at("state", "storage.json"), "utf8"));

test("a kernel that cannot use quotas costs no count: the file stays, the disk is left alone, and the next boot counts anew", async () => {
  await switchedOn();
  writeFileSync(at("aquota.user"), "good");
  quotaState = "off";
  const old = options({ disk: disk({ module: () => false }) });
  const before = mounts();
  await expect(bootStorage(old)).rejects.toThrow("This server's kernel has no quotas");
  for (let each = 0; each < 12; each++) await minute(1, { disk: old.disk });
  expect([mounts() - before, quotaFile(), savedState().counted]).toEqual([0, "good", false]);
  expect(storageView(options()).problems).toEqual([expect.stringContaining("Quotas are off, so no files are held: This server's kernel has no quotas")]);
  expect(readdirSync(at("state", "jobs"))).toHaveLength(1);
  // What was written under the other kernel is not in the file.
  await bootStorage(options());
  expect([quotaState as string, quotaFile(), savedState().counted]).toEqual(["on", "good", false]);
  await minute();
  expect(storageView(options()).recounting).toBe(true);
});

test("quotas that cannot be switched on are tried every five minutes, with the file left alone unless it is the damaged one", async () => {
  await switchedOn();
  writeFileSync(at("aquota.user"), "good");
  quotaState = "off";
  let tried = 0;
  kernelTakes = () => { tried++; throw new QuotaError("no", 3); };
  const before = mounts();
  for (let each = 0; each < 10; each++) await minute();
  expect([tried, mounts() - before, quotaFile()]).toEqual([2, 2, "good"]);
  // Repaired, it is tried at once.
  await storageUpkeep(options());
  await minute();
  expect(tried).toBe(3);

  const seen: [string, boolean][] = [];
  kernelTakes = () => { seen.push([quotaFile().slice(0, 4), savedState().counted]); if (seen.length === 1) throw new QuotaError("damaged", 22); };
  await minute(5);
  expect([quotaState as string, storageView(options()).recounting]).toEqual(["on", true]);
  // Saved as not counted before the empty file is there.
  expect(seen).toEqual([["good", false], [Buffer.from(emptyQuotaFile()).toString("utf8").slice(0, 4), false]]);
});

test("a count that cannot start or fails is not forgotten, and tried again after half an hour", async () => {
  await switchedOn();
  quotaState = "off";
  await minute(1, { startJob: () => NO });
  expect(site().databases).toBe(10);
  expect(storageView(options()).problems[0]).toContain("The files could not be counted, so no files are held");
  await minute();
  expect(storageView(options()).job).toBeNull();
  await minute(30);
  await runCount(lastJob(), () => limits, options({ walk: async () => { throw new Error("the disk had an error"); } }));
  expect(storageView(options()).problems[0]).toContain("the disk had an error");
  await minute(31);
  await count();
  expect([storageView(options()).problems, hard(UID.shop)]).toEqual([[], 80]);
});

test("a count that fails takes everything back and says why", async () => {
  await setStorage(true, [], limits, options());
  await runCount(lastJob(), () => limits, options({ walk: async () => { throw new Error("the disk had an error"); } }));
  expect(storageView(options())).toMatchObject({ stage: "off", failure: "the disk had an error" });
  expect([quotaState, existsSync(at("aquota.user")), readdirSync(at("systemd"))]).toEqual(["off", false, []]);
});

test("a panel database that lists no sites changes nothing", async () => {
  await switchedOn();
  const db = new Database(at("panel.db"));
  db.run("DELETE FROM site");
  db.close();
  await expect(minute()).rejects.toThrow("CloudPanel lists no sites");
  expect(hard(UID.shop)).toBe(80);
});

// --- the disk ------------------------------------------------------------------

test("a disk that cannot have quotas is refused with the reason", () => {
  const why = (extra: Partial<DiskMount>, more: StorageDiskOptions = {}, container = false) => {
    const found = storageDisk(() => container ? OK : NO, disk({ mounts: () => [mount(extra)], ...more }));
    return "why" in found ? found.why : "";
  };
  expect(why({})).toBe("");
  expect(why({}, {}, true)).toContain("container");
  for (const type of ["btrfs", "zfs", "overlay"]) expect(why({ type })).toContain(`/home is on ${type}`);
  expect(why({ type: "xfs" })).toContain("uquota in /etc/fstab");
  expect(why({ options: ["ro"] })).toContain("read-only");
  expect(why({ options: ["rw", "usrquota"] })).toContain("something else set up");
  // What is left in the mount options after they were switched off once.
  expect(why({ options: ["rw", "jqfmt=vfsv1"] })).toBe("");
  expect(why({}, { module: () => false })).toContain("linux-modules-extra");
  // A folder of a disk that is mounted nowhere as a whole.
  expect(why({ root: "/@home" })).toContain("could not be found");
  writeFileSync(at("aquota.user"), "");
  expect(why({})).toContain("is not ours");
  quotaState = "on";
  expect(why({ type: "xfs" })).toBe("");
});

test("a site that writes while it is counted is counted again", async () => {
  quotaState = "on";
  const found = storageDisk(() => NO, disk()) as StorageDisk;
  const sites = [{ domain: "shop.example.com", users: [{ uid: UID.shop, home: at("home", "shop") }] }, { domain: "docs.example.com", users: [{ uid: UID.docs, home: at("home", "docs") }] }];
  const names: string[] = [];
  await countFiles(found, sites, ({ site }) => names.push(site), kernel, async (tree) => {
    if (tree.name === "shop.example.com" && names.length < 3) quotas.get(UID.shop)!.used += 200 * MB;
    return tree.name === "shop.example.com" ? new Map([[UID.shop, { used: names.length < 3 ? 50 * MB : 250 * MB, files: 3 }]])
      : tree.name === "docs.example.com" ? new Map([[UID.docs, { used: 5 * MB, files: 1 }]]) : new Map([[UID.shop, { used: MB, files: 1 }]]);
  });
  expect(names).toEqual(["shop.example.com", "docs.example.com", "the rest of the disk", "shop.example.com", "docs.example.com", "the rest of the disk"]);
  expect([quotas.get(UID.shop), quotas.get(UID.docs)]).toMatchObject([{ used: 251 * MB, files: 4 }, { used: 5 * MB, files: 1 }]);
});

test("a tree is added up by owner, with a file of two names counted once", async () => {
  writeFileSync(at("home", "shop", "a file\nwith a line"), Buffer.alloc(MB, 1));
  linkSync(at("home", "shop", "a file\nwith a line"), at("home", "shop", "again"));
  mkdirSync(at("home", "shop", "left*out"));
  writeFileSync(at("home", "shop", "left*out", "big"), Buffer.alloc(3 * MB, 1));
  const uid = process.getuid!();
  const total = await walkTree({ name: "", disk: root, roots: [at("home", "shop"), at("none")], skip: [at("home", "shop", "left*out")] }, new Set());
  expect(total.get(uid)!.files).toBe(2);
  expect(total.get(uid)!.used).toBeGreaterThanOrEqual(MB);
  expect(total.get(uid)!.used).toBeLessThan(2 * MB);
});

test("files are counted once where extra users share or sit in the site's home, and where a file has a second name elsewhere", async () => {
  quotaState = "on";
  const me = process.getuid!();
  mkdirSync(at("home", "shop", "htdocs"));
  mkdirSync(at("backup"));
  writeFileSync(at("home", "shop", "htdocs", "big"), Buffer.alloc(3 * MB, 1));
  writeFileSync(at("home", "shop", "linked"), Buffer.alloc(2 * MB, 1));
  linkSync(at("home", "shop", "linked"), at("backup", "linked"));
  rmSync(at("mysql"), { recursive: true });
  const found = storageDisk(() => NO, disk()) as StorageDisk;
  const users = [{ uid: me, home: `${at("home", "shop")}/` }, { uid: UID.extra, home: at("home", "shop") }, { uid: 5004, home: at("home", "shop", "htdocs") }];
  const counted = async (extra: number) => {
    await countFiles(found, [{ domain: "docs.example.com", users: [{ uid: UID.docs, home: at("home", "docs") }] }, { domain: "shop.example.com", users: users.slice(0, extra + 1) }], () => {}, kernel);
    return quotas.get(me)!;
  };
  const alone = await counted(0);
  expect(whole(alone.used)).toBe(5);
  expect(await counted(2)).toEqual(alone);
});

test("root walks the disk without what is mounted on it", () => {
  const tree = { name: "", disk: "/", roots: ["/home/shop"], skip: ["/home/a*"] };
  const walk = ["find", "./home/shop", "-xdev", "-path", "./home/a\\*", "-prune", "-o", "-printf", "%U %b %n %i %y\\n"];
  expect(treeCommand(tree, true).join(" ")).toEndWith(`unshare --mount sh -c mount --bind "$1" /mnt && cd /mnt && shift && exec "$@" sh / ${walk.join(" ")}`);
  expect(treeCommand(tree, false).join(" ")).not.toContain("unshare");
  expect(treeCommand({ ...tree, disk: "/home", roots: ["/home"] }, false).join(" ")).toContain("find . -xdev -path ./a\\* ");
});

test("a tree that could only be read in part is no count", async () => {
  const bin = at("bin");
  mkdirSync(bin);
  const path = process.env.PATH;
  const find = (body: string) => { writeFileSync(join(bin, "find"), `#!/bin/sh\necho "5001 8 1 7 f"\n${body}`); chmodSync(join(bin, "find"), 0o755); };
  const walked = () => walkTree({ name: "", disk: root, roots: [at("home", "shop")], skip: [] }, new Set());
  process.env.PATH = `${bin}:${path}`;
  try {
    find(`echo "find: '/home/shop/gone': No such file or directory" >&2; exit 1`);
    expect((await walked()).get(5001)).toEqual({ used: 4096, files: 1 });
    // The same words from what comes before the walk are no harmless ones.
    find(`echo "unshare: unshare failed: Permission denied" >&2; exit 1`);
    await expect(walked()).rejects.toThrow("unshare failed: Permission denied");
    find(`echo "find: '/home/shop/a': Input/output error" >&2; exit 1`);
    await expect(walked()).rejects.toThrow("could not be counted: '/home/shop/a': Input/output error");
  } finally { process.env.PATH = path; }
});

test("the quota file starts with what the kernel looks for", () => {
  const view = new DataView(emptyQuotaFile().buffer);
  expect([view.byteLength, view.getUint32(0, true), view.getUint32(4, true)]).toEqual([2048, 0xd9c01f11, 1]);
});

// --- the panel's sites and MySQL's files ----------------------------------------

test("a site's users and databases come from the panel, and an account that is not its own is left out", () => {
  const read = (accounts: [string, number][]) => {
    const db = new Database(at("panel.db"), { readonly: true });
    try { return readSitesOnDisk(db, new Map(accounts.map(([name, uid]) => [name, { uid, gid: uid, home: `/home/${name}`, shell: "" }]))); } finally { db.close(); }
  };
  expect(read([["shop", 5001], ["extra", 5003], ["docs", 5002]])).toMatchObject([
    // Its database is on another server, so it is not on this disk.
    { domain: "docs.example.com", type: "static", users: [{ name: "docs" }], databases: [], problem: "" },
    { domain: "shop.example.com", users: [{ name: "shop", uid: 5001 }, { name: "extra", uid: 5003 }], databases: [{ name: "shopdb", users: [{ name: "shopuser" }, { name: "reader" }] }] },
  ]);
  expect(read([["shop", 0], ["docs", 33]]).map(({ problem }) => problem !== "")).toEqual([true, true]);
  // Two sites on one uid cannot be told apart, whether they have two names for it or one.
  expect(read([["shop", 5001], ["docs", 5001]]).map(({ users }) => users)).toEqual([[], []]);
  const db = new Database(at("panel.db"));
  db.run("INSERT INTO site VALUES (3, 'php', 'blog.example.com', 'shop')");
  db.close();
  expect(read([["shop", 5001], ["extra", 5003], ["docs", 5002]]).map(({ domain, users, problem }) => [domain, users.length, problem !== ""]))
    .toEqual([["blog.example.com", 0, true], ["docs.example.com", 1, false], ["shop.example.com", 0, true]]);
});

test("a database's files are found by MySQL's own spelling, wherever the server keeps them", () => {
  expect(mysqlFileName("my-shop.db")).toBe("my@002dshop@002edb");
  mkdirSync(at("mysql", "my@002dshop"));
  for (const [name, size] of [["wp@002dposts.ibd", 3 * MB], ["log#p#p0.ibd", 2 * MB], ["log#p#p1.ibd", 2 * MB], ["small.ibd", MB]] as const) writeFileSync(at("mysql", "my@002dshop", name), Buffer.alloc(size, 1));
  const found = databaseFiles(at("mysql"), "my-shop");
  expect(found.bytes).toBeGreaterThanOrEqual(8 * MB);
  expect([...found.big.keys()].sort()).toEqual(["log", "wp-posts"]);
  expect(databaseFiles(at("mysql"), "none").bytes).toBe(0);
  // ALTER and OPTIMIZE write the table again beside it. A table's name can be anything else.
  for (const name of ["#sql-ib1068-3291.ibd", "#sql-alter-5a-9.ibd", "log#p#p0#tmp#.ibd", "log#P#p1#REL#.ibd"]) writeFileSync(at("mysql", "my@002dshop", name), Buffer.alloc(5 * MB, 1));
  expect(databaseFiles(at("mysql"), "my-shop")).toEqual({ ...found, rebuilding: true });
  writeFileSync(at("mysql", "my@002dshop", "constructor.ibd"), Buffer.alloc(2 * MB, 1));
  expect(databaseFiles(at("mysql"), "my-shop").big.get("constructor")).toBeGreaterThanOrEqual(2 * MB);
  const says = (stdout: string) => mysqlDataDir(() => ({ ...OK, stdout }), at("no.pid"));
  expect([says("--port=3306\n--datadir=/home/mysql/\n"), says("")]).toEqual(["/home/mysql", "/var/lib/mysql"]);
});

test("the MySQL login reaches the client through a file without a name, and no argument, variable or error has it", async () => {
  const bin = at("bin");
  mkdirSync(bin);
  const secret = `p"a\\s#s w'ord`;
  const fake = (body: string) => { writeFileSync(join(bin, "mysql"), `#!/bin/sh\n${body}`); chmodSync(join(bin, "mysql"), 0o755); };
  const open = () => openDatabaseServer(() => ({ ...OK, stdout: `+---+\n| Host | 127.0.0.1 |\n| User Name | root |\n| Password | ${secret} |\n| Port | 3306 |\n+---+\n` }));
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    fake(`cat /dev/fd/3 > ${at("login")}; stat -Lc %a /dev/fd/3 > ${at("mode")}; { echo "$@"; env; } > ${at("seen")}; cat > ${at("sql")}
printf 'Db\\tUser\\tHost\\tSelect_priv\\tInsert_priv\\tCreate_tmp_table_priv\\nshop\\\\\\\\_db\\tshopuser\\t%%\\tY\\tN\\tY\\n'`);
    expect(await (await open()).grants("shop_db", ["shopuser", "not a name'"])).toEqual([{ pattern: "shop\\_db", user: "shopuser", host: "%", rights: ["CREATE TMP TABLE", "SELECT"] }]);
    expect(readFileSync(at("login"), "utf8")).toBe(`[client]\nhost="127.0.0.1"\nport=3306\nuser="root"\npassword="p\\"a\\\\s#s w'ord"\n`);
    expect(readFileSync(at("mode"), "utf8").trim()).toBe("600");
    expect(readFileSync(at("seen"), "utf8")).not.toContain("s#s");
    expect(readFileSync(at("sql"), "utf8")).toContain("d.User IN ('shopuser')");
    fake(`echo "ERROR 1045 (28000): denied ${secret.replaceAll('"', '\\"').replaceAll("\\s", "\\\\s")}" >&2; exit 1`);
    const error = await (await open()).connections(["shopuser"]).catch((thrown: DatabaseError) => thrown) as DatabaseError;
    expect([error.kind, error.message]).toEqual(["lost", expect.stringContaining("MySQL did not answer: ERROR 1045 (28000): denied")]);
    expect(error.message).not.toContain("s#s");
    const kinds: string[] = [];
    for (const code of ["2002 (HY000)", "1040 (HY000)", "1205 (HY000) at line 2", "1064 (42000) at line 1"]) {
      fake(`echo "ERROR ${code}: words" >&2; exit 1`);
      kinds.push(await (await open()).connections(["shopuser"]).then(() => "", (thrown: DatabaseError) => thrown.kind));
    }
    expect(kinds).toEqual(["lost", "lost", "refused", "refused"]);
    fake(`cat > ${at("sql")}; echo "ERROR 1094 (HY000) at line 1: Unknown thread id: 7" >&2; exit 1`);
    await (await open()).end(7);
    fake(`echo "ERROR 1095 (HY000) at line 1: You are not owner of thread 7" >&2; exit 1`);
    await expect((await open()).end(7)).rejects.toThrow("not owner");
    fake(`cat > ${at("sql")}`);
    await (await open()).revoke({ pattern: "shop_db", user: "shopuser", host: "%", rights: [] }, ["INSERT"]);
    expect(readFileSync(at("sql"), "utf8")).toBe("SET SESSION lock_wait_timeout = 10;\nREVOKE INSERT ON `shop_db`.* FROM 'shopuser'@'%';\nFLUSH LOCAL ENGINE LOGS;");
  } finally {
    process.env.PATH = path;
  }
  await expect(openDatabaseServer(() => ({ ...NO, stdout: secret }))).rejects.toThrow("CloudPanel did not give its MySQL login");
});

// --- what a site's user can do about it -------------------------------------

/** The extra user of the shop as an FTP user, whose home is a folder the shop can replace. */
function ftpHome(): string {
  // As CloudPanel makes it: not only root may change what is in it.
  chmodSync(at("home", "shop"), 0o770);
  const passwd = readFileSync(at("passwd"), "utf8").replace(at("home", "extra"), at("home", "shop", "ftp"));
  writeFileSync(at("passwd"), passwd);
  mkdirSync(at("home", "shop", "ftp"));
  return at("home", "shop", "ftp");
}

for (const [what, replace] of [
  ["a link to another disk", (home: string) => symlinkSync("/dev/shm", home)],
  ["a link to itself", (home: string) => symlinkSync(home, home)],
  ["a folder root cannot look into", () => chmodSync(at("home", "shop"), 0o020)],
] as const) test(`an FTP user's home that became ${what} lifts no limit and stops no other site`, async () => {
  docsDatabase(10);
  const home = ftpHome();
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  const held = hard(UID.shop);
  expect([rightsOf("shopuser"), held! > 0]).toEqual([TAKEN, true]);
  rmSync(home, { recursive: true });
  replace(home);
  try {
    uses(UID.docs, 102);
    await minute();
    expect([rightsOf("shopuser"), hard(UID.shop), site().limit]).toEqual([TAKEN, held, 100]);
    expect(rightsOf("docsuser")).toEqual(TAKEN);
    // It empties itself, and is let go as ever.
    uses(UID.shop, 20);
    await minute();
    expect(rightsOf("shopuser")).toEqual(RIGHTS);
    // Counting is no way out either.
    await setStorage(false, [], limits, options());
    await switchedOn();
    expect(hard(UID.shop)).toBeGreaterThan(0);
  } finally { chmodSync(at("home", "shop"), 0o770); }
});

test("a mount a site's user made does not move the site to another disk, and one of root's does", async () => {
  await switchedOn();
  const over = (extra: Partial<DiskMount>) => ({ disk: disk({ mounts: () => [mount(), mount({ id: "0:99", target: at("home", "shop"), ...extra })] }) });
  await minute(1, over({ type: "fuse.sshfs", options: ["rw", `user_id=${UID.shop}`, "group_id=5001"] }));
  expect([site().limit, hard(UID.shop)]).toEqual([100, 80]);
  await minute(1, over({ type: "ext4" }));
  expect(site()).toMatchObject({ limit: 0, problem: "its files are not on the disk that holds /home" });
  expect(hard(UID.shop)).toBe(0);
});

test("a limit the kernel refuses for one user stops no other, and is said", async () => {
  docsDatabase(10);
  await switchedOn();
  table(25);
  uses(UID.docs, 30);
  const refusing = { ...kernel, setHard: (device: string, uid: number, limit: { hard: number; soft: number }) => { if (uid === UID.shop) throw new QuotaError("a site's limit could not be set: error 34", 34); kernel.setHard(device, uid, limit); } };
  uses(UID.docs, 102);
  await minute(1, { disk: disk({ kernel: refusing }) });
  expect(rightsOf("docsuser")).toEqual(TAKEN);
  expect(hard(UID.extra)).toBe(55);
  expect(problems()).toEqual(["shop: a site's limit could not be set: error 34"]);
  await minute();
  expect(problems()).toEqual([]);
});

test("a home is where what only root can change puts it", () => {
  const me = process.getuid!();
  const place = (home: string, extra: DiskMount[] = []) => homePlace(home, [mount(), ...extra], me).path;
  const other = mount({ id: "0:99", target: at("home", "shop"), type: "fuse", options: ["rw", "user_id=5001"] });
  mkdirSync(at("home", "shop", "web"));
  // Root's own links count, and a home that is not there is where it would be.
  symlinkSync("../home/shop/", at("mysql", "moved"));
  expect([place(at("mysql", "moved", "web")), place(at("home", "gone")), place(`${at("home")}/./docs/../shop`)]).toEqual([at("home", "shop", "web"), at("home", "gone"), at("home", "shop")]);
  // Others can write from here on.
  chmodSync(at("home", "shop"), 0o770);
  expect([place(at("home", "shop", "web")), place(at("mysql", "moved", "web"))]).toEqual([at("home", "shop"), at("home", "shop")]);
  chmodSync(at("home", "shop"), 0o700);
  // Nor is one looked into that a user has mounted something on.
  expect(homePlace(at("home", "shop", "web"), [mount(), other], me)).toEqual({ path: at("home", "shop"), mount: mount() });
  symlinkSync(at("home", "loop"), at("home", "loop"));
  expect(() => place(at("home", "loop"))).toThrow("too many links");
});

// --- counting ---------------------------------------------------------------

test("a home that two sites share is counted for both, also what the second writes only during the count", async () => {
  quotaState = "on";
  const found = storageDisk(() => NO, disk()) as StorageDisk;
  const home = at("home", "shop");
  let wrote = false;
  await countFiles(found, [{ domain: "a.example.com", users: [{ uid: 6001, home }] }, { domain: "b.example.com", users: [{ uid: 6002, home }] }], () => {}, kernel, async (tree) => {
    const total = new Map(tree.roots.includes(home) ? [[6001, { used: 10 * MB, files: 1 }] as const, ...wrote ? [[6002, { used: 80 * MB, files: 1 }] as const] : []] : []);
    if (!wrote) quotas.get(6002)!.used += 80 * MB;
    wrote = true;
    return total;
  });
  expect([whole(quotas.get(6001)!.used), whole(quotas.get(6002)!.used)]).toEqual([10, 80]);
});

test("a file with two names that changes its folder between two rounds is counted all the same", async () => {
  quotaState = "on";
  const me = process.getuid!();
  rmSync(at("mysql"), { recursive: true });
  writeFileSync(at("home", "shop", "one"), Buffer.alloc(20 * MB, 1));
  linkSync(at("home", "shop", "one"), at("home", "shop", "two"));
  const found = storageDisk(() => NO, disk()) as StorageDisk;
  let rounds = 0;
  await countFiles(found, [{ domain: "shop.example.com", users: [{ uid: me, home: at("home", "shop") }] }, { domain: "docs.example.com", users: [{ uid: UID.docs, home: at("home", "docs") }] }], () => {}, kernel, async (tree, ...rest) => {
    const total = await walkTree(tree, ...rest);
    if (tree.name === "the rest of the disk" && !rounds++) {
      for (const name of ["one", "two"]) renameSync(at("home", "shop", name), at("home", "docs", name));
      quotas.get(me)!.used += 200 * MB;
    }
    return total;
  });
  expect(whole(quotas.get(me)!.used)).toBe(20);
});

test("a count the disk may not have yet does not hold", async () => {
  await setStorage(true, [], limits, options());
  const run = options().run!;
  await runCount(lastJob(), () => limits, options({ run: (command, args) => command === "sync" ? { ...NO, stderr: "sync: Input/output error" } : run(command, args) }));
  expect(savedState()).toMatchObject({ counted: false, stage: "off", failure: expect.stringContaining("Input/output error") });
});

// --- rights and the switch ---------------------------------------------------

test("a right given to a blocked user keeps none of the others away for good", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  grants[0]!.rights = [...TAKEN, "REFERENCES"].sort();
  uses(UID.shop, 101);
  await minute();
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "REFERENCES", "SELECT"]);
  uses(UID.shop, 20);
  await minute();
  expect([rightsOf("shopuser"), site().blocked]).toEqual([[...RIGHTS, "REFERENCES"].sort(), false]);
});

test("limits that a failed disabling left off go on with the next repair, and only while the addon is on", async () => {
  await switchedOn();
  await withdrawStorage(options());
  rmSync(at("enabled.conf"));
  expect(await storageUpkeep(options())).toBeNull();
  writeFileSync(at("enabled.conf"), "");
  expect(await storageUpkeep(options())).toBe("storage limits are being switched on again");
  await count();
  expect([storageView(options()).stage, hard(UID.shop)]).toEqual(["on", 80]);
});

test("the storage a new site gets is that of its category, while limits are on", async () => {
  const policyFile = at("policy.json");
  const category = { id: "lite", name: "Lite", description: "", profile: { pm: "ondemand" }, storage: 2 };
  writeFileSync(policyFile, JSON.stringify({ version: 1, categories: [category], defaultCategoryId: "lite", assignments: {}, knownSiteIds: [] }), { mode: 0o600 });
  const gets = () => newSiteStorage({ paths: { policyFile, rootUid: process.getuid!() }, storage: options() });
  expect(gets()).toBe(0);
  await switchedOn();
  expect(gets()).toBe(2 * GB);
  writeFileSync(policyFile, "damaged");
  expect(gets()).toBe(0);
});

test("a user we took everything from, whose pattern another site's database matches, is given it back", async () => {
  Object.assign(grants[1]!, { rights: ["INSERT"], pattern: "%db" });
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  expect(grants.map(({ user }) => user)).toEqual(["shopuser"]);
  docsDatabase(10);
  await minute();
  expect(rightsOf("reader")).toEqual(["INSERT"]);
  expect(site().open).toContain("reader has rights that also reach another site's database");
});

// --- what no count has --------------------------------------------------------

/** The panel with the names CloudPanel gives, in which `_` matches any letter. */
function underscored(): void {
  const db = new Database(at("panel.db"));
  db.run(`UPDATE "database" SET name = 'shop_db' WHERE id = 1`);
  db.close();
  renameSync(at("mysql/shopdb"), at("mysql/shop_db"));
  grants.forEach((row) => { row.pattern = "shop_db"; });
}

test("a database the panel does not have keeps no site from being blocked, and counts for none", async () => {
  underscored();
  for (const name of ["shopxdb", "other"]) {
    mkdirSync(at("mysql", name));
    writeFileSync(at("mysql", name, "t.ibd"), Buffer.alloc(120 * MB, 1));
  }
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  expect([rightsOf("shopuser"), site().open]).toEqual([TAKEN, undefined]);
  // Whose it is nobody can tell.
  expect(site().databases).toBe(10);
});

test("a grant's pattern reaches what MySQL's LIKE does", () => {
  const names = ["shop_db", "shopxdb", "shop_db2", "Shop_db"];
  expect(["shop_db", "shop\\_db", "shop%"].map((pattern) => names.filter(reaches(pattern)))).toEqual([["shop_db", "shopxdb"], ["shop_db"], ["shop_db", "shopxdb", "shop_db2"]]);
});

/** Removes the shop's extra user, as CloudPanel does; its files stay. */
function removeExtra(): void {
  const db = new Database(at("panel.db"));
  db.run("DELETE FROM ssh_user");
  db.close();
  writeFileSync(at("passwd"), readFileSync(at("passwd"), "utf8").split("\n").filter((line) => !line.startsWith("extra:")).join("\n"));
}

test("what a removed user left goes on counting for its site, and never for the next with its uid", async () => {
  limits.set("docs.example.com", 100 * MB);
  await switchedOn();
  uses(UID.shop, 10);
  uses(UID.extra, 150);
  await minute();
  expect(rightsOf("shopuser")).toEqual(["DELETE", "DROP", "SELECT"]);
  removeExtra();
  await minute();
  expect([site().files, site().blocked]).toEqual([160, true]);

  // Linux gives the uid to a new user of another site.
  const db = new Database(at("panel.db"));
  db.run("INSERT INTO ssh_user VALUES (2, 2, 'newcomer')");
  db.close();
  writeFileSync(at("passwd"), `${readFileSync(at("passwd"), "utf8").trimEnd()}\nnewcomer:x:${UID.extra}:${UID.docs}::${at("home", "docs")}:/bin/bash\n`);
  uses(UID.extra, 160);
  await minute();
  expect([site().files, site("docs.example.com").files, site("docs.example.com").level]).toEqual([160, 15, "ok"]);
  // It has 160, and its site 85 left.
  expect(hard(UID.extra)).toBe(245);

  // Deleted, they count for nobody, and the uid is the newcomer's alone.
  uses(UID.extra, 0);
  await minute();
  uses(UID.extra, 30);
  await minute();
  expect([site().files, site().blocked, site("docs.example.com").files, problems()]).toEqual([10, false, 35, []]);
});

test("what a removed user left is counted anew too, and forgotten once it is gone", async () => {
  await switchedOn();
  removeExtra();
  await minute();
  expect(site().files).toBe(30);
  const state = savedState();
  writeFileSync(at("state", "storage.json"), JSON.stringify({ ...state, counted: false }), { mode: 0o600 });
  quotas.delete(UID.extra);
  await minute();
  await count();
  expect(site().files).toBe(30);
  uses(UID.extra, 0);
  await minute();
  expect([site().files, Object.keys(savedState().owners).map(Number)]).toEqual([20, [UID.shop, UID.docs]]);
});

const one = (home: string) => [{ domain: "shop.example.com", users: [{ uid: UID.shop, home }] }];

test("a deleted file that is still open counts for who has it, also when it was deleted during the walk", async () => {
  quotaState = "on";
  const big = { uid: UID.shop, bytes: 100 * MB };
  let walks = 0;
  const found = storageDisk(() => NO, disk({ nameless: () => new Map(walks ? [["7", big]] : []) })) as StorageDisk;
  await countFiles(found, one(at("home", "shop")), () => {}, kernel, async (tree) => new Map(tree.roots.includes(root) ? [] : [[UID.shop, { used: walks++ ? 5 * MB : 105 * MB, files: 1 }]]));
  expect([walks, whole(quotas.get(UID.shop)!.used)]).toEqual([2, 105]);
});

test("deleted files are found by who has them open, on the one disk", () => {
  const path = at("home", "shop", "log");
  writeFileSync(path, Buffer.alloc(3 * MB, 1));
  const id = mountOf(root, readMounts())!.id;
  const file = openSync(path, "r");
  const has = (disk: string) => [...namelessFiles(disk, runCommand).values()].filter(({ uid, bytes }) => uid === process.getuid!() && whole(bytes) === 3).length;
  try {
    expect(has(id)).toBe(0);
    rmSync(path);
    expect([has(id), has("0:1")]).toEqual([1, 0]);
  } finally { closeSync(file); }
});

test("a new site that got the uid of a deleted one is counted and held as any other", async () => {
  await switchedOn();
  uses(UID.shop, 300);
  await minute();
  // Deleted and followed by another before the next check, with files of its own by then.
  const db = new Database(at("panel.db"));
  db.run("DELETE FROM ssh_user");
  db.run("DELETE FROM site WHERE id = 1");
  db.run("INSERT INTO site VALUES (7, 'php', 'new.example.com', 'fresh')");
  db.close();
  mkdirSync(at("home", "fresh"));
  writeFileSync(at("passwd"), readFileSync(at("passwd"), "utf8").replace(/^shop:.*$/m, `fresh:x:${UID.shop}:${UID.shop}::${at("home", "fresh")}:/bin/bash`).replace(/^extra:.*\n/m, ""));
  uses(UID.shop, 250);
  limits.set("new.example.com", 100 * MB);
  await minute();
  expect([site("new.example.com").files, site("new.example.com").level, hard(UID.shop)]).toEqual([250, "full", 100]);
  expect(problems().join()).not.toContain("Delete");
});

test("rights that cannot be given back as CloudPanel uses a server elsewhere say how to get out, switching off and disabling", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  const elsewhere = options({ server: () => openDatabaseServer(() => ({ ...OK, stdout: "| Host | db.example.com |\n| User Name | root |\n| Password | pw |\n| Port | 3306 |\n" })) });
  const way = "Make the one on this server active in CloudPanel, then try again";
  await expect(setStorage(false, [], limits, elsewhere)).rejects.toThrow(way);
  await expect(withdrawStorage(elsewhere)).rejects.toThrow(way);
  await withdrawStorage(options());
  expect(rightsOf("shopuser")).toEqual(RIGHTS);
});

test("a disk that is read-only keeps the limits on, as quotas could not be taken off it", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  const readOnly = options({ disk: disk({ mounts: () => [mount({ options: ["ro"] })] }) });
  await expect(setStorage(false, [], limits, readOnly)).rejects.toThrow("is read-only");
  expect([quotaState, storageView(options()).stage, rightsOf("shopuser"), existsSync(at("aquota.user"))]).toEqual(["on", "on", TAKEN, true]);
  await setStorage(false, [], limits, options());
  expect([quotaState, rightsOf("shopuser"), existsSync(at("aquota.user"))]).toEqual(["off", RIGHTS, false]);
});

test("the last site can be deleted, and the check goes on", async () => {
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  const db = new Database(at("panel.db"));
  for (const table of ["site", "ssh_user", "database_user", '"database"']) db.run(`DELETE FROM ${table}`);
  db.close();
  writeFileSync(at("passwd"), "root:x:0:0::/root:/bin/bash\n");
  await minute(11);
  expect([storageNeeds(options()), storageView(options()).sites, JSON.parse(readFileSync(rightsFile(), "utf8")).taken]).toEqual([[], {}, []]);
});

test("a check killed at any step still gives every right back", async () => {
  await switchedOn();
  const files = [at("state", "storage.json"), rightsFile()];
  /** Runs `body` as if it were killed at the `at`th moment around a statement: what came later never was. Returns whether there was one. */
  const killed = async (moment: number, body: (server: DatabaseServer) => Promise<unknown>): Promise<boolean> => {
    let passed = 0;
    let kept: { files: (string | null)[]; grants: string } | undefined;
    const step = () => { if (passed++ === moment) kept = { files: files.map((file) => existsSync(file) ? readFileSync(file, "utf8") : null), grants: JSON.stringify(grants) }; };
    await body({ ...server, async grant(...given) { step(); await server.grant(...given); step(); }, async revoke(...given) { step(); await server.revoke(...given); step(); }, async writers(...given) { step(); return await server.writers(...given); }, async connections(...given) { step(); return await server.connections(...given); } });
    if (!kept) return false;
    for (const [index, file] of files.entries()) kept.files[index] === null ? rmSync(file, { force: true }) : writeFileSync(file, kept.files[index]!, { mode: 0o600 });
    grants = JSON.parse(kept.grants);
    return true;
  };
  let moments = 0;
  // Taken, UPDATE taken too, UPDATE given back, everything given back, and switched off.
  for (const [from, to] of [[20, 92], [92, 102], [102, 92], [92, 20], [92, null]] as const) {
    for (let moment = 0, more = true; more; moment++) {
      quotaState = "on";
      uses(UID.shop, from);
      await minute(6);
      if (from > 100) await minute(6);
      const run = async (server: DatabaseServer) => {
        if (to === null) return setStorage(false, [], limits, options({ server: async () => server }));
        uses(UID.shop, to);
        await minute(6, { server: async () => server });
      };
      more = await killed(moment, run);
      if (more) moments++;
      quotaState = "on";
      if (storageView(options()).stage === "off") { quotaState = "off"; await switchedOn(); }
      uses(UID.shop, 20);
      await minute(6);
      expect([from, to, moment, rightsOf("shopuser")]).toEqual([from, to, moment, RIGHTS]);
    }
  }
  expect(moments).toBeGreaterThan(12);
}, 60_000);

test("a uid that was handed on keeps its new site free of what the old one left, also once that one is deleted", async () => {
  limits.set("docs.example.com", 100 * MB);
  await switchedOn();
  uses(UID.extra, 90);
  await minute();
  removeExtra();
  await minute();
  const db = new Database(at("panel.db"));
  db.run("INSERT INTO ssh_user VALUES (2, 2, 'newcomer')");
  writeFileSync(at("passwd"), `${readFileSync(at("passwd"), "utf8").trimEnd()}\nnewcomer:x:${UID.extra}:${UID.docs}::${at("home", "docs")}:/bin/bash\n`);
  await minute();
  expect(site("docs.example.com").files).toBe(5);
  db.run("DELETE FROM site WHERE id = 1");
  db.close();
  await minute();
  uses(UID.extra, 97);
  await minute();
  expect([site("docs.example.com").files, site("docs.example.com").level]).toEqual([12, "ok"]);
});

for (const [what, damage] of [
  ["empty", () => writeFileSync(rightsFile(), "")],
  ["cut short", () => writeFileSync(rightsFile(), readFileSync(rightsFile(), "utf8").slice(0, 40))],
  ["null", () => writeFileSync(rightsFile(), "null")],
  ["gone", () => rmSync(rightsFile())],
] as const) test(`a record of taken rights that is ${what} is said with a way out that gives every right back, and other files stay held`, async () => {
  docsDatabase(10);
  await switchedOn();
  uses(UID.shop, 92);
  await minute();
  expect(rightsOf("shopuser")).toEqual(TAKEN);
  damage();
  uses(UID.docs, 30);
  mkdirSync(at("mysql/docsdb"), { recursive: true });
  writeFileSync(at("mysql/docsdb/more.ibd"), Buffer.alloc(20 * MB, 1));
  await minute();
  // 100 less 30 in its databases.
  expect([hard(UID.docs), site().blocked]).toEqual([70, true]);
  await minute(5);
  const { reason } = storageNeeds(options()).find((need) => need.reason.includes("storage-rights.json"))!;
  expect(problems()).toEqual([reason]);
  expect(reason).toContain("save the database users of shop.example.com again in CloudPanel");
  for (const refused of [() => storageUpkeep(options()), () => setStorage(false, [], limits, options()), () => withdrawStorage(options())]) await expect(refused()).rejects.toThrow(reason);
  expect(rightsOf("shopuser")).toEqual(TAKEN);

  // What it says, to the letter: the command, and CloudPanel's own writing of the user.
  const command = /run: (.+?\.json)\. Then/.exec(reason)![1]!;
  expect(Bun.spawnSync(["sh", "-c", command]).exitCode).toBe(0);
  grants[0]!.rights = [...RIGHTS];
  const db = new Database(at("panel.db"));
  db.run("UPDATE database_user SET updated_at = 'saved again' WHERE id = 1");
  db.close();
  await minute();
  // Still full, so taken again, now with a record.
  expect([rightsOf("shopuser"), problems()]).toEqual([TAKEN, []]);
  uses(UID.shop, 20);
  await minute();
  expect([rightsOf("shopuser"), site().blocked]).toEqual([RIGHTS, false]);
  await setStorage(false, [], limits, options());
  expect(rightsOf("shopuser")).toEqual(RIGHTS);
});
