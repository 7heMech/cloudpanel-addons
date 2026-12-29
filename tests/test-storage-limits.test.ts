import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyStorage, bootStorage, checkStorage, confirmOver, mailStorage, resumeStorage, runCount, setStorage, storageKept, storageNeeds, storageUpkeep, storageView, withdrawStorage,
  type NearSite, type StorageOptions,
} from "../addons/resource-limits/storage";
import { storageCard, storageCell } from "../addons/resource-limits/app/storage-view";
import { countFiles, storageDisk, type StorageDisk, type StorageDiskOptions, walkTree } from "../addons/resource-limits/storage-disk";
import { nearSitesNotice } from "../addons/resource-limits/storage-mail";
import { openDatabaseServer, type Connection, type DatabaseServer, type GrantRow } from "../addons/resource-limits/storage-mysql";
import { GB, hardLimit, levelOf, limitsOf, roomIn, shareOf, telling, usedText, withheld, type Told } from "../addons/resource-limits/storage-rules";
import type { DiskMount, QuotaKernel, UserQuota } from "../lib/quota";
import { emptyQuotaFile } from "../lib/quota";
import { NO_STORAGE } from "./fixtures/storage";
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
  expect([1.09, 1.1, 1.19, 1.2].map((share) => withheld(share, false))).toEqual([[], [...adds], [...adds], [...adds, "UPDATE"]]);
  expect([1.049, 1.05, 1.09].map((share) => withheld(share, true))).toEqual([[], [...adds], [...adds]]);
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
  const cell = (files: number | null, databases: number, level: "ok" | "near" | "full" = "ok", blocked = false) => storageCell({ files: files && files * GB, databases: databases * GB, limit: 10 * GB, level, blocked }, false);
  expect(cell(2.7, 0.4)).toBe('3.1 of 10 GB<div class="hint">0.4 GB in databases</div>');
  expect(cell(8.5, 0, "near")).toBe('<span class="badge tone-warn">8.5 of 10 GB</span>');
  expect(cell(9.5, 2, "full", true)).toBe('<span class="badge tone-bad">11.5 of 10 GB, full</span><div class="hint">2 GB in databases, no new rows</div>');
  expect([cell(null, 1), storageCell(undefined, true)]).toEqual(['Unknown<div class="hint">1 GB in databases</div>', 'Counting<div class="hint"></div>']);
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
let failRevoke: boolean;
let connections: Connection[];
let ended: number[];
let mails: number;
let walked: Record<string, number>;
const limits = new Map<string, number>();
const at = (...parts: string[]) => join(root, ...parts);
const UID = { shop: 5001, docs: 5002, extra: 5003 };

const kernel: QuotaKernel = {
  state: () => quotaState,
  on() { quotaState = "on"; },
  off() { quotaState = "off"; },
  get: (_device, uid) => quotaState === "off" ? null : quotas.get(uid) ?? { used: 0, files: 0, hard: 0, soft: 0 },
  setHard(device, uid, limit) { quotas.set(uid, { ...kernel.get(device, uid)!, ...limit }); },
  setUsed(device, uid, usage) { quotas.set(uid, { ...kernel.get(device, uid)!, ...usage }); },
};
const mount = (extra: Partial<DiskMount> = {}): DiskMount => ({ id: "0:0", source: "/dev/none", root: "/", target: root, type: "ext4", options: ["rw", "relatime"], ...extra });
const disk = (extra: StorageDiskOptions = {}): StorageDiskOptions => ({ kernel, mounts: () => [mount()], home: at("home"), module: () => true, ...extra });

const server: DatabaseServer = {
  free: async () => { asked++; return free; },
  grants: async (_database, users) => grants.filter(({ user }) => users.includes(user)).map((row) => ({ ...row, rights: [...row.rights] })),
  async revoke({ user }, rights) {
    const saved = JSON.parse(readFileSync(at("state", "storage-rights.json"), "utf8")).taken as { user: string; taken: string[] }[];
    expect(saved.find((record) => record.user === user)?.taken).toEqual(expect.arrayContaining(rights));
    if (failRevoke) throw new Error("the connection was lost");
    for (const row of grants) if (row.user === user) row.rights = row.rights.filter((right) => !(rights as string[]).includes(right));
  },
  async grant({ user }, rights) { for (const row of grants) if (row.user === user) row.rights = [...row.rights, ...rights].sort(); },
  connections: async (users) => connections.filter(({ id, user }) => users.includes(user) && !ended.includes(id)),
  end: async (id) => { ended.push(id); },
};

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
  server: async () => { if (mysqlDown) throw new Error(mysqlDown); return server; },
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
  [commands, quotas, quotaState, free, asked, mysqlDown, failRevoke, connections, ended, mails] = [[], new Map(), "off", 0, 0, "", false, [], [], 0];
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
  expect(existsSync(at("state", "storage-rights.json"))).toBe(false);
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
  failRevoke = true;
  await minute();
  expect(storageView(options()).problems[0]).toContain("Databases are only counted now, not blocked or unblocked. the connection was lost");
  expect(rightsOf("shopuser")).toEqual(RIGHTS);
  failRevoke = false;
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
  let opened = 0;
  await minute(1, { server: async () => { opened++; throw new Error(mysqlDown); } });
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
  const before = lastJob();
  await minute();
  expect(lastJob()).toBe(before);
  await count();
  expect([storageView(options()).recounting, hard(UID.shop)]).toEqual([false, 80]);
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
  expect(names).toEqual(["shop.example.com", "docs.example.com", "the rest of the disk", "shop.example.com"]);
  expect([quotas.get(UID.shop), quotas.get(UID.docs)]).toMatchObject([{ used: 251 * MB, files: 4 }, { used: 5 * MB, files: 1 }]);
});

test("a tree is added up by owner, with a file of two names counted once", async () => {
  writeFileSync(at("home", "shop", "a file\nwith a line"), Buffer.alloc(MB, 1));
  linkSync(at("home", "shop", "a file\nwith a line"), at("home", "shop", "again"));
  mkdirSync(at("home", "shop", "left*out"));
  writeFileSync(at("home", "shop", "left*out", "big"), Buffer.alloc(3 * MB, 1));
  const uid = process.getuid!();
  const total = await walkTree({ name: "", roots: [at("home", "shop"), at("none")], skip: [at("home", "shop", "left*out")] }, new Set([uid]));
  expect(total.get(uid)!.files).toBe(2);
  expect(total.get(uid)!.used).toBeGreaterThanOrEqual(MB);
  expect(total.get(uid)!.used).toBeLessThan(2 * MB);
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
  // Two sites on one uid cannot be told apart.
  expect(read([["shop", 5001], ["docs", 5001]]).map(({ users }) => users)).toEqual([[], []]);
});

test("a database's files are found by MySQL's own spelling, wherever the server keeps them", () => {
  expect(mysqlFileName("my-shop.db")).toBe("my@002dshop@002edb");
  mkdirSync(at("mysql", "my@002dshop"));
  for (const [name, size] of [["wp@002dposts.ibd", 3 * MB], ["log#p#p0.ibd", 2 * MB], ["log#p#p1.ibd", 2 * MB], ["small.ibd", MB]] as const) writeFileSync(at("mysql", "my@002dshop", name), Buffer.alloc(size, 1));
  const found = databaseFiles(at("mysql"), "my-shop");
  expect(found.bytes).toBeGreaterThanOrEqual(8 * MB);
  expect(Object.keys(found.big).sort()).toEqual(["log", "wp-posts"]);
  expect(databaseFiles(at("mysql"), "none").bytes).toBe(0);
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
    expect(readFileSync(at("login"), "utf8")).toBe(`[client]\nhost="127.0.0.1"\nport=3306\nuser="root"\npassword="p"a\\\\s#s w'ord"\n`);
    expect(readFileSync(at("mode"), "utf8").trim()).toBe("600");
    expect(readFileSync(at("seen"), "utf8")).not.toContain("s#s");
    expect(readFileSync(at("sql"), "utf8")).toContain("d.User IN ('shopuser')");
    fake(`echo "ERROR 1045 (28000): denied ${secret.replaceAll('"', '\\"').replaceAll("\\s", "\\\\s")}" >&2; exit 1`);
    const error = await (await open()).connections(["shopuser"]).catch((thrown: Error) => thrown.message);
    expect(error).toContain("MySQL did not answer: ERROR 1045 (28000): denied");
    expect(error).not.toContain("s#s");
  } finally {
    process.env.PATH = path;
  }
  await expect(openDatabaseServer(() => ({ ...NO, stdout: secret }))).rejects.toThrow("CloudPanel did not give its MySQL login");
});
