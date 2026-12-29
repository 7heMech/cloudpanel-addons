import { NO_STORAGE } from "./fixtures/storage";
import { expect, spyOn, test } from "bun:test";
import CLIENT from "../addons/resource-limits/app/views.client.js" with { type: "text" };
import { Database } from "bun:sqlite";
import {
  chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executeResourceLimitsAction, parseProfile, readProfileFromPool, renderPool,
  PRESET_CATEGORIES, STOCK_PROFILE,
  type ResourceLimitsActionOptions, type ResourceLimitsActionPaths, type ResourceLimitsResult,
  type ResourceLimitsState, type PoolProfile, type PoolSiteState, type ReconcileResult,
} from "../addons/resource-limits/action";
import type { CommandResult } from "../lib/command";
import { RESOURCE_LIMITS_ADDON } from "../addons/resource-limits/addon";
import { CLIENT_JS, dashboardView, layout, siteCardHtml } from "../addons/resource-limits/app/views";

/** CloudPanel's PoolBuilder output, byte for byte, with no trailing newline. */
const STOCK_POOL = `[shop.example.com]
listen = 127.0.0.1:17001
user = shop
group = shop
listen.allowed_clients = 127.0.0.1
pm = ondemand
pm.max_children = 250
pm.process_idle_timeout = 10s
pm.max_requests = 100
listen.backlog = 65535
pm.status_path = /status
request_terminate_timeout = 7200s
rlimit_files = 131072
rlimit_core = unlimited
catch_workers_output = yes`;

test("CloudPanel's own pool file reads back as the stock profile", () => {
  expect(readProfileFromPool(STOCK_POOL)).toEqual(STOCK_PROFILE);
});

test("rendering keeps the pool's identity and rewrites only the limits", () => {
  const rendered = renderPool(STOCK_POOL, { ...STOCK_PROFILE, maxChildren: 40, maxRequests: 500 });
  // What CloudPanel owns is untouched, in its original order.
  for (const line of [
    "[shop.example.com]", "listen = 127.0.0.1:17001", "user = shop", "group = shop",
    "listen.allowed_clients = 127.0.0.1", "listen.backlog = 65535", "pm.status_path = /status",
    "rlimit_core = unlimited", "catch_workers_output = yes",
  ]) {
    expect(rendered.split("\n")).toContain(line);
  }
  expect(rendered).toContain("pm.max_children = 40");
  expect(rendered).toContain("pm.max_requests = 500");
  expect(rendered).not.toContain("pm.max_children = 250");
  // Rewritten in place: the line count cannot move when nothing was added.
  expect(rendered.split("\n").length).toBe(STOCK_POOL.split("\n").length);
  expect(readProfileFromPool(rendered)).toEqual({ ...STOCK_PROFILE, maxChildren: 40, maxRequests: 500 });
});

test("a mode only gets the directives php-fpm reads under it", () => {
  const dynamic = renderPool(STOCK_POOL, {
    ...STOCK_PROFILE, pm: "dynamic", maxChildren: 20, startServers: 4, minSpareServers: 2, maxSpareServers: 8,
  });
  expect(dynamic).toContain("pm = dynamic");
  expect(dynamic).toContain("pm.start_servers = 4");
  expect(dynamic).toContain("pm.min_spare_servers = 2");
  expect(dynamic).toContain("pm.max_spare_servers = 8");
  // ondemand's idle timeout is meaningless under dynamic and is taken out.
  expect(dynamic).not.toContain("pm.process_idle_timeout");

  const staticPool = renderPool(dynamic, { ...STOCK_PROFILE, pm: "static", maxChildren: 12 });
  expect(staticPool).toContain("pm = static");
  expect(staticPool).not.toContain("pm.start_servers");
  expect(staticPool).not.toContain("pm.process_idle_timeout");

  // Back to ondemand: the directive it needs is put back even though the file
  // it is rendered from no longer has the line.
  const back = renderPool(staticPool, STOCK_PROFILE);
  expect(readProfileFromPool(back)).toEqual(STOCK_PROFILE);
});

test("a directive the file has lost is put back among its own kind", () => {
  const stripped = STOCK_POOL.split("\n").filter((line) => !line.startsWith("pm")).join("\n");
  const rendered = renderPool(stripped, STOCK_PROFILE).split("\n");
  // Beside the managed directives that are still there, in the order a stock
  // pool file has them, rather than appended after `catch_workers_output`.
  const line = (text: string) => rendered.indexOf(text);
  expect(line("pm = ondemand")).toBeLessThan(line("pm.max_children = 250"));
  expect(line("pm.max_children = 250")).toBeLessThan(line("pm.process_idle_timeout = 10s"));
  expect(line("pm.process_idle_timeout = 10s")).toBeLessThan(line("pm.max_requests = 100"));
  expect(line("pm.max_requests = 100")).toBeLessThan(line("request_terminate_timeout = 7200s"));
  expect(line("pm = ondemand")).toBeLessThan(line("rlimit_core = unlimited"));
  expect(readProfileFromPool(rendered.join("\n"))).toEqual(STOCK_PROFILE);
});

test("rendering is settled: a second pass over its own output changes nothing", () => {
  const once = renderPool(STOCK_POOL, { ...STOCK_PROFILE, pm: "dynamic", maxChildren: 30 });
  expect(renderPool(once, { ...STOCK_PROFILE, pm: "dynamic", maxChildren: 30 })).toBe(once);
});

test("a profile php-fpm would refuse is refused here first", () => {
  const dynamic = { ...STOCK_PROFILE, pm: "dynamic" as const };
  expect(() => parseProfile({ ...dynamic, minSpareServers: 9, maxSpareServers: 3 }))
    .toThrow(/min spare servers cannot be greater/);
  expect(() => parseProfile({ ...dynamic, startServers: 1, minSpareServers: 2, maxSpareServers: 4 }))
    .toThrow(/start servers must be between/);
  expect(() => parseProfile({ ...dynamic, maxChildren: 4, startServers: 5, minSpareServers: 5, maxSpareServers: 5 }))
    .toThrow(/max spare servers cannot be greater/);
  expect(() => parseProfile({ ...STOCK_PROFILE, pm: "sometimes" })).toThrow(/process manager must be one of/);
  expect(() => parseProfile({ ...STOCK_PROFILE, maxChildren: 0 })).toThrow(/max children must be between/);
  expect(() => parseProfile({ ...STOCK_PROFILE, maxChildren: 12.5 })).toThrow(/whole number/);
  // The dynamic-only fields are not checked against each other under a mode
  // that never writes them, so a form can keep what was typed.
  expect(parseProfile({ ...STOCK_PROFILE, minSpareServers: 9, maxSpareServers: 3 }).maxSpareServers).toBe(3);
});

interface Box {
  paths: ResourceLimitsActionPaths;
  root: string;
  commands: string[][];
  /** Command prefixes that should report failure, e.g. "php-fpm8.2 -t". */
  failing: Set<string>;
  addSite: (domain: string, phpVersion: string) => void;
  poolOf: (domain: string, phpVersion: string) => string;
  run: (command: string, args: string[]) => CommandResult;
}

function poolFor(domain: string, port: number): string {
  return STOCK_POOL.replace("[shop.example.com]", `[${domain}]`)
    .replace("listen = 127.0.0.1:17001", `listen = 127.0.0.1:${port}`)
    .replace(/(user|group) = shop/g, (_m, key: string) => `${key} = ${domain.split(".")[0]}`);
}

function makeBox(): Box {
  const root = mkdtempSync(join(tmpdir(), "clp-resource-limits-"));
  writeFileSync(join(root, "enabled.conf"), "enabled");
  const panelDb = join(root, "db.sq3");
  const db = new Database(panelDb, { create: true });
  db.exec(`CREATE TABLE site (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, domain_name TEXT, user TEXT);
           CREATE TABLE php_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, site_id INTEGER, php_version TEXT);`);
  db.close();

  mkdirSync(join(root, "sbin"), { recursive: true });
  const commands: string[][] = [];
  const failing = new Set<string>();

  const paths: ResourceLimitsActionPaths = {
    panelDb,
    phpRoot: join(root, "etc/php"),
    sbinDir: join(root, "sbin"),
    policyFile: join(root, "state/policy.json"),
    systemTweaksConfig: join(root, "system-tweaks.conf"),
    lockFile: join(root, "lock/resource-limits.lock"),
    systemctl: "systemctl",
    rootUid: process.getuid?.() ?? 0,
  };

  let nextPort = 17001;
  const poolOf = (domain: string, phpVersion: string) =>
    join(paths.phpRoot, phpVersion, "fpm/pool.d", `${domain}.conf`);

  return {
    paths,
    root,
    commands,
    failing,
    poolOf,
    addSite(domain, phpVersion) {
      const panel = new Database(panelDb);
      panel.query("INSERT INTO site (type, domain_name, user) VALUES (?, ?, ?);")
        .run("php", domain, domain.split(".")[0]!);
      const id = panel.query<{ id: number }, []>("SELECT last_insert_rowid() AS id;").get()!.id;
      panel.query("INSERT INTO php_settings (site_id, php_version) VALUES (?, ?);").run(id, phpVersion);
      panel.close();

      const dir = join(paths.phpRoot, phpVersion, "fpm/pool.d");
      mkdirSync(dir, { recursive: true });
      const file = poolOf(domain, phpVersion);
      writeFileSync(file, poolFor(domain, nextPort++));
      chmodSync(file, 0o644);
      const binary = join(paths.sbinDir, `php-fpm${phpVersion}`);
      writeFileSync(binary, "");
      chmodSync(binary, 0o755);
    },
    run(command, args) {
      commands.push([command, ...args]);
      const key = `${command.split("/").pop()} ${args.join(" ")}`;
      const ok = !failing.has(key);
      return { ok, stdout: "", stderr: ok ? "" : "configuration is refused", exitCode: ok ? 0 : 1 };
    },
  };
}

function options(box: Box, input?: string): ResourceLimitsActionOptions {
  return {
    memorySettings: { settingsFile: join(box.root, "memory-settings.json"), enabledConfig: join(box.root, "enabled.conf"), lockFile: join(box.root, "memory-settings.lock") },
    memory: { paths: { meminfo: join(box.root, "missing-meminfo"), confDirs: [], phpRoot: join(box.root, "no-php"), systemdDir: join(box.root, "systemd"), stateFile: join(box.root, "memory.json"), stateLock: join(box.root, "memory.lock"), redisConf: join(box.root, "no-redis.conf"), memcachedConf: join(box.root, "no-memcached.conf") }, run: () => ({ ok: true, stdout: "", stderr: "" }) },
    paths: box.paths,
    processUid: 0,
    run: box.run,
    domainValidator: (value: string) => value.toLowerCase(),
    ...(input === undefined ? {} : { input }),
  };
}

test("the upkeep clears abandoned temp files from /tmp only while System Tweaks, which does it, is off", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.3");
    const uid = process.getuid?.() || 1000;
    const tmpDir = join(box.root, "tmp");
    mkdirSync(tmpDir);
    mkdirSync(join(box.root, "proc"));
    writeFileSync(join(box.root, "passwd"), `shop:x:${uid}:${uid}::/home/shop:/bin/bash\n`);
    const file = join(tmpDir, "magick-abandoned");
    writeFileSync(file, "x");
    if (process.getuid?.() === 0) chownSync(file, uid, uid);
    const threeHoursAgo = (Date.now() - 3 * 3_600_000) / 1000;
    utimesSync(file, threeHoursAgo, threeHoursAgo);
    const upkeep = () => RESOURCE_LIMITS_ADDON.repair!.run({
      ...options(box), tmpCleanup: { paths: { tmpDir, procDir: join(box.root, "proc"), passwd: join(box.root, "passwd") } },
    } as Record<string, unknown>);

    writeFileSync(box.paths.systemTweaksConfig, "");
    await upkeep();
    expect(existsSync(file)).toBe(true);
    rmSync(box.paths.systemTweaksConfig);
    await upkeep();
    expect(existsSync(file)).toBe(false);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

function reloadsOf(box: Box, version: string): number {
  return box.commands.filter((command) => command.join(" ") === `systemctl reload php${version}-fpm`).length;
}

function siteIn(state: ResourceLimitsState, domain: string): PoolSiteState {
  return state.sites.find((site) => site.domain === domain)!;
}

const tuned: PoolProfile = { ...STOCK_PROFILE, pm: "dynamic", maxChildren: 24, startServers: 3, minSpareServers: 2, maxSpareServers: 6, maxRequests: 400 };
const BUSY = PRESET_CATEGORIES.find((category) => category.id === "standard")!;

function assign(box: Box, domains: string[], categoryId: string | null): Promise<unknown> {
  return executeResourceLimitsAction(["assign"], options(box, JSON.stringify({ domains, categoryId })));
}

test("a server that has saved nothing already has the preset categories", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    const state = await executeResourceLimitsAction(["list"], options(box)) as ResourceLimitsState;
    expect(state.categories.map((category) => category.id)).toEqual(["lite", "standard", "pro"]);
    const page = dashboardView(state);
    expect(page).toContain("Limits apply to every site separately");
    expect(page).toContain("data-default-profile=");
    expect(page).toContain("&quot;maxChildren&quot;:3");
    expect(state.defaultCategoryId).toBeNull();
    expect(siteIn(state, "shop.example.com").categoryId).toBeNull();
    expect(readFileSync(box.poolOf("shop.example.com", "8.2"), "utf8")).toBe(STOCK_POOL);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("assigning a fleet writes every pool and reloads each PHP version once", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    box.addSite("blog.example.com", "8.2");
    box.addSite("news.example.com", "8.3");
    box.addSite("untouched.example.com", "8.3");

    const result = await assign(box, ["shop.example.com", "blog.example.com", "news.example.com"], "standard") as ResourceLimitsResult;
    expect(result.failures).toEqual([]);
    for (const [domain, version] of [["shop.example.com", "8.2"], ["blog.example.com", "8.2"], ["news.example.com", "8.3"]]) {
      expect(siteIn(result, domain!).categoryName).toBe("Standard");
      expect(readProfileFromPool(readFileSync(box.poolOf(domain!, version!), "utf8"))).toEqual(BUSY.profile);
    }
    // One decision, one reload of each service, however many sites it covered.
    expect(reloadsOf(box, "8.2")).toBe(1);
    expect(reloadsOf(box, "8.3")).toBe(1);
    // The site nobody named keeps CloudPanel's own pool.
    expect(siteIn(result, "untouched.example.com").categoryId).toBeNull();
    expect(readProfileFromPool(readFileSync(box.poolOf("untouched.example.com", "8.3"), "utf8"))).toEqual(STOCK_PROFILE);

    // The configuration is tested before anything is reloaded.
    const tested = box.commands.findIndex((command) => command[1] === "-t");
    const reloaded = box.commands.findIndex((command) => command[1] === "reload");
    expect(tested).toBeGreaterThanOrEqual(0);
    expect(tested).toBeLessThan(reloaded);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("editing a category rewrites every pool that follows it", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    box.addSite("blog.example.com", "8.2");
    await assign(box, ["shop.example.com"], "standard");

    const saved = await executeResourceLimitsAction(["save-category"], options(box, JSON.stringify({
      id: "standard", name: "Standard", description: BUSY.description, profile: tuned,
    }))) as ResourceLimitsResult;
    expect(saved.failures).toEqual([]);
    expect(readProfileFromPool(readFileSync(box.poolOf("shop.example.com", "8.2"), "utf8"))).toEqual(tuned);
    // A site in no category is nobody's to rewrite.
    expect(readFileSync(box.poolOf("blog.example.com", "8.2"), "utf8")).toBe(poolFor("blog.example.com", 17002));
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("a category is created by name, and a name is used once", async () => {
  const box = makeBox();
  try {
    const created = await executeResourceLimitsAction(["save-category"], options(box, JSON.stringify({
      name: "Import worker", description: "Long running imports.", profile: tuned,
    }))) as ResourceLimitsResult;
    const added = created.categories.find((category) => category.id === "import-worker")!;
    expect(added.name).toBe("Import worker");
    expect(added.profile).toEqual(tuned);

    await expect(executeResourceLimitsAction(["save-category"], options(box, JSON.stringify({
      name: "import worker", profile: tuned,
    })))).rejects.toThrow(/already exists/);
    await expect(executeResourceLimitsAction(["save-category"], options(box, JSON.stringify({
      name: "   ", profile: tuned,
    })))).rejects.toThrow(/category name is required/);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("taking a site out of a category restores CloudPanel's own pool file", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    await assign(box, ["shop.example.com"], "standard");
    const released = await assign(box, ["shop.example.com"], null) as ResourceLimitsResult;
    expect(siteIn(released, "shop.example.com").categoryId).toBeNull();
    expect(readFileSync(box.poolOf("shop.example.com", "8.2"), "utf8")).toBe(STOCK_POOL);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("deleting a category gives the sites in it CloudPanel's limits back", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    await assign(box, ["shop.example.com"], "standard");
    await executeResourceLimitsAction(["set-default"], options(box, JSON.stringify({ categoryId: "standard" })));

    const after = await executeResourceLimitsAction(
      ["delete-category"],
      options(box, JSON.stringify({ id: "standard" })),
    ) as ResourceLimitsResult;
    expect(after.categories.map((category) => category.id)).toEqual(["lite", "pro"]);
    expect(after.defaultCategoryId).toBeNull();
    expect(siteIn(after, "shop.example.com").categoryId).toBeNull();
    expect(readFileSync(box.poolOf("shop.example.com", "8.2"), "utf8")).toBe(STOCK_POOL);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("a PHP version whose service is not running is written but not reloaded", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    // What `systemctl is-active --quiet` reports for a version no site has
    // been moved onto yet. CloudPanel starts that service itself when it
    // moves one, and the pool file is what it reads when it does.
    box.failing.add("systemctl is-active --quiet php8.2-fpm");

    const result = await assign(box, ["shop.example.com"], "standard") as ResourceLimitsResult;
    expect(siteIn(result, "shop.example.com").categoryId).toBe("standard");
    expect(readProfileFromPool(readFileSync(box.poolOf("shop.example.com", "8.2"), "utf8"))).toEqual(BUSY.profile);
    expect(reloadsOf(box, "8.2")).toBe(0);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("a configuration php-fpm refuses leaves the pool file as it was", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    box.failing.add("php-fpm8.2 -t");
    await expect(assign(box, ["shop.example.com"], "standard")).rejects.toThrow(/configuration test failed/);
    expect(readFileSync(box.poolOf("shop.example.com", "8.2"), "utf8")).toBe(STOCK_POOL);
    // Nothing was assigned either, so the next reconciliation will not write it.
    const state = await executeResourceLimitsAction(["list"], options(box)) as ResourceLimitsState;
    expect(siteIn(state, "shop.example.com").categoryId).toBeNull();
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("one pool file that cannot be put back neither keeps the others nor hides why PHP refused", async () => {
  const box = makeBox();
  try {
    const domains = ["a.example.com", "b.example.com", "c.example.com"];
    for (const domain of domains) box.addSite(domain, "8.2");
    const before = domains.map((domain) => readFileSync(box.poolOf(domain, "8.2"), "utf8"));
    box.failing.add("php-fpm8.2 -t");
    const run = box.run;
    let blocked = false;
    box.run = (command, args) => {
      // A directory in the first file's place, which no rename replaces.
      if (args[0] === "-t" && !blocked) {
        blocked = true;
        rmSync(box.poolOf(domains[0]!, "8.2"));
        mkdirSync(join(box.poolOf(domains[0]!, "8.2"), "x"), { recursive: true });
      }
      return run(command, args);
    };
    const failure = await assign(box, domains, "standard").then(() => "", (error: Error) => error.message);
    expect(failure).toContain("a.example.com: PHP 8.2 configuration test failed: configuration is refused; its previous pool file could not be put back");
    expect(failure).toContain("c.example.com: PHP 8.2 configuration test failed: configuration is refused");
    for (const at of [1, 2]) expect(readFileSync(box.poolOf(domains[at]!, "8.2"), "utf8")).toBe(before[at]!);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("the default category reaches sites created after it, and no others", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    await executeResourceLimitsAction(["set-default"], options(box, JSON.stringify({ categoryId: "standard" })));

    // The site that already existed is left alone.
    let result = await executeResourceLimitsAction(["reconcile"], options(box)) as ReconcileResult;
    expect(result).toEqual({ discovered: 0, applied: 0, repaired: 0 });
    expect(readFileSync(box.poolOf("shop.example.com", "8.2"), "utf8")).toBe(STOCK_POOL);

    box.addSite("new.example.com", "8.2");
    result = await executeResourceLimitsAction(["reconcile"], options(box)) as ReconcileResult;
    expect(result.discovered).toBe(1);
    expect(result.applied).toBe(1);
    expect(readProfileFromPool(readFileSync(box.poolOf("new.example.com", "8.2"), "utf8"))).toEqual(BUSY.profile);

    // And only once: a second pass has nothing left to do.
    result = await executeResourceLimitsAction(["reconcile"], options(box)) as ReconcileResult;
    expect(result).toEqual({ discovered: 0, applied: 0, repaired: 0 });

    // Choosing no default changes nothing that already joined.
    await executeResourceLimitsAction(["set-default"], options(box, JSON.stringify({ categoryId: null })));
    const state = await executeResourceLimitsAction(["list"], options(box)) as ResourceLimitsState;
    expect(state.defaultCategoryId).toBeNull();
    expect(siteIn(state, "new.example.com").categoryId).toBe("standard");
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("a site taken out of a category is not a new site the default can claim", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    await assign(box, ["shop.example.com"], null);
    await executeResourceLimitsAction(["set-default"], options(box, JSON.stringify({ categoryId: "standard" })));
    box.addSite("new.example.com", "8.2");

    await executeResourceLimitsAction(["reconcile"], options(box));
    const state = await executeResourceLimitsAction(["list"], options(box)) as ResourceLimitsState;
    expect(siteIn(state, "shop.example.com").categoryId).toBeNull();
    expect(siteIn(state, "new.example.com").categoryId).toBe("standard");
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("a pool file CloudPanel rewrote for a new PHP version is restored", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    await assign(box, ["shop.example.com"], "standard");

    // What changing the PHP version in the panel leaves behind: the old pool
    // file deleted, a stock one written under the new version.
    rmSync(box.poolOf("shop.example.com", "8.2"), { force: true });
    const panel = new Database(box.paths.panelDb);
    panel.query("UPDATE php_settings SET php_version = '8.3';").run();
    panel.close();
    box.addSite("ignored.example.com", "8.3");
    mkdirSync(join(box.paths.phpRoot, "8.3/fpm/pool.d"), { recursive: true });
    const moved = box.poolOf("shop.example.com", "8.3");
    writeFileSync(moved, poolFor("shop.example.com", 17005));
    chmodSync(moved, 0o644);

    const before = await executeResourceLimitsAction(["site", "--domain=shop.example.com"], options(box)) as PoolSiteState;
    expect(before.drifted).toBe(true);

    const result = await executeResourceLimitsAction(["reconcile"], options(box)) as ReconcileResult;
    expect(result.repaired).toBe(1);
    expect(readProfileFromPool(readFileSync(moved, "utf8"))).toEqual(BUSY.profile);

    const after = await executeResourceLimitsAction(["site", "--domain=shop.example.com"], options(box)) as PoolSiteState;
    expect(after.drifted).toBe(false);
    expect(after.phpVersion).toBe("8.3");
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("a site CloudPanel no longer has stops being carried", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    box.addSite("keep.example.com", "8.2");
    await assign(box, ["shop.example.com"], "standard");
    const panel = new Database(box.paths.panelDb);
    panel.query("DELETE FROM site WHERE domain_name = 'shop.example.com';").run();
    panel.close();

    await executeResourceLimitsAction(["reconcile"], options(box));
    expect(JSON.parse(readFileSync(box.paths.policyFile, "utf8")).assignments).toEqual({});
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("a site without PHP joins a category for its storage, and no pool is written for it", async () => {
  const box = makeBox();
  try {
    const panel = new Database(box.paths.panelDb);
    panel.query("INSERT INTO site (type, domain_name, user) VALUES ('static', 'static.example.com', 'static');").run();
    panel.close();
    const pools = () => [...new Bun.Glob("**/*.conf").scanSync(box.root)].sort();
    const before = pools();
    const state = await assign(box, ["static.example.com"], "standard") as ResourceLimitsState;
    expect(state.sites.find(({ domain }) => domain === "static.example.com")).toMatchObject({ type: "static", categoryId: "standard", current: null, drifted: false });
    expect(pools()).toEqual(before);
    expect(await executeResourceLimitsAction(["reconcile"], options(box))).toMatchObject({ applied: 0, repaired: 0 });
    await expect(assign(box, ["nowhere.example.com"], "standard")).rejects.toThrow(/no CloudPanel site/);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("only root may change a pool, and only the declared verbs exist", async () => {
  const box = makeBox();
  try {
    await expect(executeResourceLimitsAction(["list"], { ...options(box), processUid: 1000 }))
      .rejects.toThrow(/must run as root/);
    await expect(executeResourceLimitsAction(["reload"], options(box))).rejects.toThrow(/usage:/);
    await expect(executeResourceLimitsAction(["list", "--domain=shop.example.com"], options(box)))
      .rejects.toThrow(/takes no arguments/);
    await expect(assign(box, ["shop.example.com"], "no-such-category"))
      .rejects.toThrow(/there is no category/);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("the category dialog shows name, process manager and max children, and the rest under More limits", () => {
  const html = dashboardView({ memory: { error: "Unavailable" }, storage: NO_STORAGE, categories: [], defaultCategoryId: null, sites: [] });
  expect(html).not.toContain("storage-limits");
  // With the last site gone they can still be switched off.
  expect(dashboardView({ memory: { error: "Unavailable" }, storage: { ...NO_STORAGE, stage: "on" }, categories: [], defaultCategoryId: null, sites: [] })).toContain("storage-limits");
  const dialog = html.slice(html.indexOf('<dialog id="category-dialog"'));
  const more = dialog.indexOf('<details class="disclosure" id="category-more">');
  expect(more).toBeGreaterThan(0);
  for (const id of ["category-name", "category-pm", "category-maxChildren"]) {
    expect(dialog.indexOf(`id="${id}"`)).toBeLessThan(more);
  }
  for (const id of ["category-processIdleTimeout", "category-startServers", "category-maxRequests",
    "category-requestTerminateTimeout", "category-rlimitFiles", "category-description"]) {
    expect(dialog.indexOf(`id="${id}"`)).toBeGreaterThan(more);
  }
});

test("resource-limits site cards and select-all keep selection in sync", () => {
  const el = (over: any = {}) => ({ textContent: "", dataset: {}, className: "", disabled: false, checked: false, indeterminate: false, ...over });
  const byId: Record<string, any> = {
    "site-selection": el(), "select-all": el(), "select-all-btn": el(), "assign-selected": el({ disabled: true }),
  };
  const checkboxes = [el(), el()];
  const rows = checkboxes.map((checkbox, index) => {
    const attributes: Record<string, string> = { "aria-selected": "false" };
    return {
      dataset: { domain: index === 0 ? "a.test" : "b.test" },
      hidden: false,
      attributes,
      setAttribute: (name: string, value: string) => { attributes[name] = value; },
      querySelector: (sel: string) => sel === ".site-checkbox" ? checkbox : null,
      getBoundingClientRect: () => ({ top: 0 }),
    };
  });
  const CLP_ROOT = {
    getElementById: (id: string) => byId[id] ?? null,
    querySelectorAll: (sel: string) => {
      if (sel === "tr[data-domain]") return rows;
      if (sel === "[data-needs-selection]") return [byId["assign-selected"]];
      return [];
    },
  };
  const fakeDoc = { readyState: "complete", addEventListener: () => {} };
  const factory = new Function("CLP_ROOT", "document", "window", `${CLIENT_JS}\nreturn { toggleAllSites, paintFleetSelection, toggleSiteSelection };`);
  const client = factory(CLP_ROOT, fakeDoc, { scrollBy() {} });
  client.paintFleetSelection();
  expect(byId["select-all-btn"].textContent).toBe("Select all");
  expect(byId["assign-selected"].disabled).toBe(true);

  const cardTarget = { closest: () => null };
  client.toggleSiteSelection({ type: "click", target: cardTarget }, rows[0]);
  expect(checkboxes[0]!.checked).toBe(true);
  expect(rows[0]!.attributes["aria-selected"]).toBe("true");
  expect(byId["site-selection"].textContent).toBe("1 of 2 selected");
  expect(byId["assign-selected"].disabled).toBe(false);
  client.toggleSiteSelection({ type: "click", target: { closest: () => ({}) } }, rows[0]);
  expect(checkboxes[0]!.checked).toBe(true);

  let prevented = false;
  client.toggleSiteSelection({
    type: "keydown",
    key: " ",
    target: cardTarget,
    preventDefault: () => { prevented = true; },
  }, rows[0]);
  expect(prevented).toBe(true);
  expect(checkboxes[0]!.checked).toBe(false);
  expect(rows[0]!.attributes["aria-selected"]).toBe("false");

  client.toggleAllSites();
  expect(checkboxes.every((c: any) => c.checked)).toBe(true);
  expect(byId["select-all-btn"].textContent).toBe("Deselect all");
  client.toggleAllSites();
  expect(checkboxes.every((c: any) => !c.checked)).toBe(true);
  expect(byId["select-all-btn"].textContent).toBe("Select all");
});

// The shared shell hides the select-all button on desktop and shows it under
// the phone breakpoint; this is the half that says this page actually uses it,
// and that a row is selectable by tapping the card rather than the checkbox
// the phone layout hides.
test("the site table carries the mobile select-all control and selectable rows", () => {
  const html = dashboardView({ memory: { error: "Unavailable" }, storage: NO_STORAGE,
    categories: [],
    defaultCategoryId: null,
    sites: [{
      domain: "example.com", siteUser: "user", type: "php", phpVersion: "8.2",
      memoryLimitMb: 256, poolFile: "/etc/php/8.2/fpm/pool.d/example.com.conf",
      current: { ...STOCK_PROFILE },
      categoryId: null, categoryName: null, drifted: false,
    }],
  });
  expect(html).toContain('<button class="text-btn mobile-select-all" id="select-all-btn" type="button" aria-describedby="picking-hint" onclick="toggleAllSites()">Select all</button>');
  expect(html).toContain('<table class="fleet-table php-sites-table">');
  expect(html).toContain('tabindex="0" aria-selected="false" onclick="toggleSiteSelection(event, this)"');
  expect(html).toContain('<span class="hint">PHP 8.2</span>');
  expect(html).not.toContain('class="type-cell"');
});

test("the page puts the sites first and the default for new sites in the Categories header", () => {
  const sites: PoolSiteState[] = ["a", "b", "c", "d", "e", "f"].map((name, index) => ({
    domain: `${name}.example.com`, siteUser: name, type: "php", phpVersion: "8.3",
    memoryLimitMb: 256, poolFile: `/etc/php/8.3/fpm/pool.d/${name}.example.com.conf`,
    current: { ...STOCK_PROFILE }, categoryId: "lite", categoryName: "Lite", drifted: index === 0,
  }));
  const html = dashboardView({ memory: { error: "Unavailable" }, storage: NO_STORAGE, categories: PRESET_CATEGORIES, defaultCategoryId: "standard", sites });
  expect(html.indexOf("<h2>Sites</h2>")).toBeLessThan(html.indexOf('id="rl-categories"'));
  expect(html.indexOf('id="rl-categories"')).toBeLessThan(html.indexOf('id="default-category"'));
  expect(html).toContain("None (CloudPanel&#x27;s limits)");
  expect(html).toContain('<input type="checkbox" value="drifted" data-group="Status" onchange="pickFleetFilter()"> Drifted</label>');
  expect(html).toMatch(/data-domain="a\.example\.com" data-show="drifted php-[^"]* category-[^"]*"/);
  expect(html.match(/Not Lite's limits/g)).toHaveLength(1);
  expect(html.match(/ data-sort-running="On demand, up to 250"/g)).toHaveLength(sites.length);
  expect(html).toContain('id="assign-selected" type="button" disabled data-needs-selection');
  expect(html).toContain('id="bulk-category" data-keep');
});

test("a category opens from its row, and its window deletes it but offers no Delete for a new one", async () => {
  const html = dashboardView({ memory: { error: "Unavailable" }, storage: NO_STORAGE, categories: PRESET_CATEGORIES, defaultCategoryId: null, sites: [] });
  expect(html.match(/<li class="line" data-category=[^>]*><button class="line-open"[^>]*onclick="openCategoryDialog\(this\)">/g)).toHaveLength(PRESET_CATEGORIES.length);
  expect(html).toContain('id="category-delete" type="button" onclick="deleteCategory()"');
  const row = (category: { id: string }, sites: string) => ({ dataset: { category: JSON.stringify(category), sites } });
  const rows = PRESET_CATEGORIES.map((category, index) => row(category, String(index)));
  const elements = new Map<string, any>();
  const root = {
    getElementById: (id: string) => elements.get(id) ?? elements.set(id, { dataset: { defaultProfile: "{}" }, value: "", showModal() {} }).get(id),
    querySelectorAll: () => rows,
  };
  const sent: unknown[] = [];
  const part = (name: string) => new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`).exec(CLIENT)![0];
  const page = new Function("CLP_ROOT", "writeProfile", "confirmAction", "plural", "send",
    `${part("openCategoryDialog")}\n${part("deleteCategory")}\nreturn { openCategoryDialog, deleteCategory };`)(
    root, () => {}, async () => true, (count: number, word: string) => `${count} ${word}`, async (...args: unknown[]) => { sent.push(args.slice(0, 2)); });
  page.openCategoryDialog({ closest: () => null });
  expect(elements.get("category-delete").hidden).toBe(true);
  page.openCategoryDialog({ closest: () => rows[1] });
  expect(elements.get("category-delete").hidden).toBe(false);
  await page.deleteCategory();
  expect(sent).toEqual([["/api/categories/delete", { id: PRESET_CATEGORIES[1]!.id }]]);
});

test("a category's unused spare-server numbers do not read as drift", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    // On demand, with dynamic numbers kept from an earlier edit: none of them reach the pool file.
    const saved = await executeResourceLimitsAction(["save-category"], options(box, JSON.stringify({
      id: null, name: "Quiet", description: "",
      profile: { ...STOCK_PROFILE, maxChildren: 6, startServers: 4, minSpareServers: 3, maxSpareServers: 5 },
    }))) as ResourceLimitsResult;
    const quiet = saved.categories.find((category) => category.name === "Quiet")!;
    await assign(box, ["shop.example.com"], quiet.id);

    const state = await executeResourceLimitsAction(["list"], options(box)) as ResourceLimitsState;
    expect(siteIn(state, "shop.example.com").drifted).toBe(false);
    const result = await executeResourceLimitsAction(["reconcile"], options(box)) as ReconcileResult;
    expect(result.repaired).toBe(0);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("a new site whose pool could not be written joins the default on a later pass", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    await executeResourceLimitsAction(["set-default"], options(box, JSON.stringify({ categoryId: "standard" })));
    box.addSite("new.example.com", "8.2");
    // The vhost is there before the pool file is.
    const pool = box.poolOf("new.example.com", "8.2");
    const stock = readFileSync(pool, "utf8");
    rmSync(pool);

    await expect(executeResourceLimitsAction(["reconcile"], options(box))).rejects.toThrow(/new\.example\.com/);
    expect(JSON.parse(readFileSync(box.paths.policyFile, "utf8")).assignments["new.example.com"]).toBeUndefined();

    writeFileSync(pool, stock);
    chmodSync(pool, 0o644);
    const result = await executeResourceLimitsAction(["reconcile"], options(box)) as ReconcileResult;
    expect(result.applied).toBe(1);
    expect(readProfileFromPool(readFileSync(pool, "utf8"))).toEqual(BUSY.profile);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

test("the card on a site's Settings tab sums the pool up in a line and keeps the rest behind a toggle", () => {
  const html = siteCardHtml({
    domain: "shop.example.com", siteUser: "shop", type: "php", phpVersion: "8.3",
    memoryLimitMb: 256, poolFile: "/etc/php/8.3/fpm/pool.d/shop.example.com.conf",
    current: { ...BUSY.profile }, categoryId: "standard", categoryName: "Standard", drifted: false,
  });
  const toggle = html.indexOf('<details class="clp-addon-limits"><summary>All limits</summary>');
  expect(toggle).toBeGreaterThan(0);
  expect(html.indexOf("Standard")).toBeLessThan(toggle);
  expect(html.indexOf("On demand, up to 8")).toBeLessThan(toggle);
  expect(html.indexOf("Max Requests per Worker")).toBeGreaterThan(toggle);
});

test("a temp-cleanup failure still reconciles PHP pools", async () => {
  const box = makeBox();
  try {
    box.addSite("shop.example.com", "8.2");
    await assign(box, ["shop.example.com"], "standard");
    writeFileSync(box.poolOf("shop.example.com", "8.2"), STOCK_POOL);
    const warned: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((message: string) => { warned.push(message); });
    try {
      await RESOURCE_LIMITS_ADDON.repair!.run({
        ...options(box), tmpCleanup: { panelDb: join(box.root, "missing/db.sq3") },
      } as Record<string, unknown>);
    } finally { warn.mockRestore(); }
    expect(warned.some((line) => line.includes("resource limits /tmp cleanup failed: panel database is not readable"))).toBe(true);
    expect(readProfileFromPool(readFileSync(box.poolOf("shop.example.com", "8.2"), "utf8"))).toEqual(BUSY.profile);
  } finally { rmSync(box.root, { recursive: true, force: true }); }
});
