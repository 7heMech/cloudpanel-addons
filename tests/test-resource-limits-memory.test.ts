import { dashboardView } from "../addons/resource-limits/app/views";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult } from "../lib/command";
import {
  DEFAULT_MEMORY, MYSQL_MARKER, applyMemory, memoryChange, memoryPlan, memoryStatus, mysqlOptionFile, syncMemory,
  type MemoryOptions, type MemorySettings,
} from "../addons/resource-limits/memory";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MB = 1024 * 1024;

interface FakeUnit { loaded: boolean; active: boolean; activating?: boolean; oom: number; startedAt: number; pids: number[] }

/**
 * A server with MySQL, Redis, nginx and PHP 8.1 and 8.3: systemctl reports the
 * units, redis-cli keeps its two settings, and mysqld --verbose --help reads
 * back the option file this addon wrote, unless `overrideConnections` stands in
 * for a later file.
 */
function server(ramMb = 3819) {
  const dir = mkdtempSync(join(tmpdir(), "clp-memory-"));
  dirs.push(dir);
  const conf = join(dir, "mysql.conf.d");
  mkdirSync(conf);
  const phpRoot = join(dir, "php");
  for (const version of ["8.1", "8.3"]) mkdirSync(join(phpRoot, version, "fpm"), { recursive: true });
  const meminfo = join(dir, "meminfo");
  const setRam = (mb: number) => writeFileSync(meminfo, `MemTotal:       ${mb * 1024} kB\nMemFree:          1024 kB\n`);
  setRam(ramMb);
  const redisConf = join(dir, "redis.conf");
  writeFileSync(redisConf, "bind 127.0.0.1 -::1\nport 6379\n# maxmemory <bytes>\n");
  writeFileSync(join(dir, "memcached.conf"), "-d\n-m 64\n-p 11211\n");
  const cgroup = join(dir, "cgroup");
  const proc = join(dir, "proc");
  const units: Record<string, FakeUnit> = {
    "mysql.service": { loaded: true, active: true, oom: 0, startedAt: 1_000, pids: [101] },
    "redis-server.service": { loaded: true, active: true, oom: 0, startedAt: 1_000, pids: [102] },
    "nginx.service": { loaded: true, active: true, oom: 0, startedAt: 1_000, pids: [103, 104] },
    "php8.1-fpm.service": { loaded: true, active: true, oom: 0, startedAt: 1_000, pids: [105] },
    "php8.3-fpm.service": { loaded: true, active: true, oom: 0, startedAt: 1_000, pids: [106, 107] },
    "varnish.service": { loaded: true, active: true, oom: 0, startedAt: 1_000, pids: [] },
  };
  for (const [name, unit] of Object.entries(units)) {
    mkdirSync(join(cgroup, "system.slice", name), { recursive: true });
    writeFileSync(join(cgroup, "system.slice", name, "cgroup.procs"), unit.pids.map((pid) => `${pid}\n`).join(""));
    for (const pid of unit.pids) {
      mkdirSync(join(proc, String(pid)), { recursive: true });
      writeFileSync(join(proc, String(pid), "oom_score_adj"), "0");
    }
  }
  const redis = { maxmemory: 0, policy: "noeviction", used: 200 * MB, password: false };
  const s = {
    dir, conf, file: join(conf, "zz-clp-addons-memory.cnf"), systemd: join(dir, "systemd"), proc, units, redis, setRam,
    calls: [] as string[][], overrideConnections: null as number | null, reloads: 0,
    options: {} as MemoryOptions,
  };
  const ok = (stdout = ""): CommandResult => ({ ok: true, stdout, stderr: "" });
  const run = (program: string, given: string[]): CommandResult => {
    s.calls.push([program, ...given]);
    // Unit queries run as `env TZ=UTC systemctl show …`.
    const [command, args] = program === "env" ? [given[1]!, given.slice(2)] : [program, given];
    if (command === "systemctl" && args[0] === "daemon-reload") { s.reloads++; return ok(); }
    if (command === "systemctl" && args[0] === "show" && args.includes("ExecStart")) {
      return ok("ExecStart={ path=/usr/sbin/varnishd ; argv[]=/usr/sbin/varnishd -a :6081 -f /etc/varnish/default.vcl -s malloc,512m ; }\nActiveState=active\n");
    }
    if (command === "systemctl" && args[0] === "show") {
      const names = args.slice(1).filter((arg, index, all) => !arg.startsWith("-") && all[index - 1] !== "-p");
      return ok(names.map((name) => {
        const unit = units[name];
        if (!unit?.loaded) return `Id=${name}\nLoadState=not-found\nActiveState=inactive\n`;
        // With its drop-in, systemd reports the drop-in's score.
        const dropIn = join(s.systemd, `${name}.d`, "zz-clp-addons-oom.conf");
        const score = existsSync(dropIn) ? /OOMScoreAdjust=(-?\d+)/.exec(readFileSync(dropIn, "utf8"))![1] : String(unit.oom);
        return `Id=${name}\nLoadState=loaded\nActiveState=${unit.activating ? "activating" : unit.active ? "active" : "inactive"}\nControlGroup=/system.slice/${name}\nOOMScoreAdjust=${score}\nExecMainStartTimestamp=${utc(unit.startedAt)}\n`;
      }).join("\n"));
    }
    if (command.endsWith("redis-cli")) {
      const rest = args.slice(args.indexOf("6379") + 1);
      if (redis.password) return ok("NOAUTH Authentication required.\n");
      if (rest[0] === "CONFIG" && rest[1] === "GET") return ok(`maxmemory\n${redis.maxmemory}\nmaxmemory-policy\n${redis.policy}\n`);
      if (rest[0] === "CONFIG" && rest[1] === "SET") {
        if (rest[2] === "maxmemory") redis.maxmemory = Number(rest[3]);
        else redis.policy = rest[3]!;
        return ok("OK\n");
      }
      if (rest[0] === "INFO") return ok(`# Memory\r\nused_memory:${redis.used}\r\n`);
    }
    if (command.endsWith("mysqld") && args[0] === "--verbose") {
      const text = existsSync(s.file) ? readFileSync(s.file, "utf8") : "";
      const pool = Number(/innodb_buffer_pool_size = (\d+)M/.exec(text)?.[1] ?? 512) * MB;
      const connections = s.overrideConnections ?? Number(/max_connections = (\d+)/.exec(text)?.[1] ?? 512);
      return ok(`innodb-buffer-pool-size  ${pool}\nmax-connections  ${connections}\n`);
    }
    return ok();
  };
  const mysqld = join(dir, "mysqld");
  writeFileSync(mysqld, "");
  s.options = {
    run,
    now: () => 5_000,
    paths: {
      meminfo, confDirs: [join(dir, "missing.conf.d"), conf], servers: [mysqld], redisConf, redisCli: "/usr/bin/redis-cli",
      memcachedConf: join(dir, "memcached.conf"), phpRoot, systemdDir: s.systemd, cgroupRoot: cgroup, procRoot: proc,
      stateFile: join(dir, "memory.json"), stateLock: join(dir, "memory.lock"), bin: "/usr/local/bin/clp-addons",
    },
  };
  return s;
}

/** A time as systemd prints it with TZ=UTC: `Thu 2026-11-05 06:53:12 UTC`. */
function utc(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(ms).getUTCDay()]} ${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

const on = (change: Partial<MemorySettings> = {}): MemorySettings => ({ ...DEFAULT_MEMORY, mysql: true, redis: true, ...change });
const score = (s: ReturnType<typeof server>, pid: number) => readFileSync(join(s.proc, String(pid), "oom_score_adj"), "utf8");

test("each profile's shares, rounded to InnoDB's chunks and kept within bounds", () => {
  expect(memoryPlan(3819, "balanced")).toEqual({
    ramMb: 3819, bufferPoolMb: 896, poolInstances: 1, maxConnections: 100, tempTableRamMb: 190, redisMb: 381,
  });
  // 25% of 16 GB is 4 GB: four instances, so 512 MB steps.
  expect(memoryPlan(16384, "balanced")).toMatchObject({ bufferPoolMb: 4096, poolInstances: 4, maxConnections: 307, redisMb: 1638 });
  expect(memoryPlan(16384, "database")).toMatchObject({ bufferPoolMb: 6144, poolInstances: 6, maxConnections: 409, redisMb: 819 });
  expect(memoryPlan(16384, "cache")).toMatchObject({ bufferPoolMb: 2304, poolInstances: 2, maxConnections: 204, redisMb: 3276 });
  // A small server still gets a working pool and enough connections; a large one stops at 8 instances and 512 connections.
  expect(memoryPlan(512, "cache")).toMatchObject({ bufferPoolMb: 128, poolInstances: 1, maxConnections: 100, redisMb: 102, tempTableRamMb: 64 });
  expect(memoryPlan(131072, "database")).toMatchObject({ poolInstances: 8, maxConnections: 512, tempTableRamMb: 1024 });
  for (const ram of [1024, 2048, 6000, 24576, 65536]) {
    for (const profile of ["balanced", "database", "cache"] as const) {
      const plan = memoryPlan(ram, profile);
      expect(plan.bufferPoolMb % (128 * plan.poolInstances)).toBe(0);
    }
  }
});

test("only well-formed changes are accepted, and a body must name one", () => {
  expect(memoryChange({ profile: "cache" })).toEqual({ profile: "cache" });
  expect(memoryChange({ mysql: true, oom: false })).toEqual({ mysql: true, oom: false });
  expect(memoryChange({})).toBeNull();
  expect(memoryChange({ profile: "huge" })).toBeNull();
  expect(memoryChange({ redis: "yes" })).toBeNull();
});

test("switching MySQL on writes the option file and the start hook, without a restart; off removes both", () => {
  const s = server();
  expect(applyMemory(on({ redis: false }), s.options)).toContain("MySQL memory file written");
  const file = readFileSync(s.file, "utf8");
  expect(file).toContain("innodb_buffer_pool_size = 896M\n");
  expect(file).toContain("max_connections = 100\n");
  expect(readFileSync(join(s.systemd, "mysql.service.d", "zz-clp-addons-memory.conf"), "utf8"))
    .toContain("ExecStartPre=-+/usr/local/bin/clp-addons sync-memory mysql\n");
  expect(s.calls.some((call) => call[0] === "systemctl" && ["restart", "stop", "start"].includes(call[1]!))).toBe(false);
  expect(s.calls).toContainEqual([join(s.dir, "mysqld"), "--verbose", "--help"]);

  // Nothing to do the second time.
  expect(applyMemory(on({ redis: false }), s.options)).toEqual([]);

  expect(applyMemory({ ...DEFAULT_MEMORY }, s.options)).toContain("MySQL memory file removed");
  expect(existsSync(s.file)).toBe(false);
  expect(existsSync(join(s.systemd, "mysql.service.d", "zz-clp-addons-memory.conf"))).toBe(false);
});

test("an option file that overrides these is caught, and the previous file is put back", () => {
  const s = server();
  s.overrideConnections = 1000;
  expect(() => applyMemory(on({ redis: false }), s.options)).toThrow("max_connections would be 1000");
  expect(existsSync(s.file)).toBe(false);
});

test("someone else's file of that name is refused when switching on and left alone otherwise", () => {
  const s = server();
  writeFileSync(s.file, "[mysqld]\nmax_connections = 50\n");
  expect(() => applyMemory(on({ redis: false }), s.options)).toThrow("is not this addon's");
  expect(applyMemory({ ...DEFAULT_MEMORY }, s.options)).toEqual(expect.not.arrayContaining(["MySQL memory file removed"]));
  expect(readFileSync(s.file, "utf8")).toBe("[mysqld]\nmax_connections = 50\n");
});

test("a resized server gets new numbers when MySQL next starts, before it reads its options", () => {
  const s = server(3819);
  applyMemory(on({ redis: false }), s.options);
  s.setRam(16384);
  // MySQL's ExecStartPre at the first boot on the bigger server.
  expect(syncMemory("mysql", on({ redis: false }), s.options)).toBe(true);
  expect(readFileSync(s.file, "utf8")).toContain("innodb_buffer_pool_size = 4096M\n");
  // Shrinking matters most: a pool sized for the old RAM must not outlive it.
  s.setRam(2048);
  syncMemory("mysql", on({ redis: false }), s.options);
  expect(readFileSync(s.file, "utf8")).toContain("innodb_buffer_pool_size = 512M\n");
  // Switched off meanwhile: the hook takes the file away instead.
  syncMemory("mysql", { ...DEFAULT_MEMORY }, s.options);
  expect(existsSync(s.file)).toBe(false);
});

test("the page says a file newer than the running server applies at its next restart", () => {
  const s = server();
  applyMemory(on({ redis: false }), s.options);
  // The server started at 1 s; the file is from now.
  expect(memoryStatus(on({ redis: false }), s.options).mysql).toEqual({ installed: true, inPlace: true, pending: true });
  // After a restart it is in force, even though the start hook wrote it in the second MySQL started.
  s.units["mysql.service"]!.startedAt = Math.floor(Date.now() / 1000) * 1000;
  syncMemory("mysql", on({ redis: false }), s.options);
  expect(memoryStatus(on({ redis: false }), s.options).mysql.pending).toBe(false);
  s.units["mysql.service"]!.startedAt = Date.now() + 60_000;
  // Switched off after that start: CloudPanel's values come back at the next one.
  const later = { ...s.options, now: () => Date.now() + 120_000 };
  applyMemory({ ...DEFAULT_MEMORY }, later);
  expect(memoryStatus({ ...DEFAULT_MEMORY }, later).mysql).toEqual({ installed: true, inPlace: false, pending: true });
  // A file edited since by hand is not ours to call in place.
  applyMemory(on({ redis: false }), s.options);
  writeFileSync(s.file, `${MYSQL_MARKER}\n[mysqld]\nmax_connections = 9\n`);
  utimesSync(s.file, new Date(0), new Date(0));
  expect(memoryStatus(on({ redis: false }), s.options).mysql.inPlace).toBe(false);
});

test("Redis is capped at once and on every start, and switching off gives it its own file's values", () => {
  const s = server();
  expect(applyMemory(on({ mysql: false }), s.options)).toContain("Redis capped");
  expect(s.redis).toMatchObject({ maxmemory: 381 * MB, policy: "allkeys-lru" });
  expect(readFileSync(join(s.systemd, "redis-server.service.d", "zz-clp-addons-memory.conf"), "utf8"))
    .toContain("ExecStartPost=-+/usr/local/bin/clp-addons sync-memory redis\n");
  // Never CONFIG REWRITE: redis.conf is a package conffile.
  expect(s.calls.some((call) => call.includes("REWRITE"))).toBe(false);
  expect(memoryStatus(on({ mysql: false }), s.options).redis).toMatchObject({ capped: true, maxmemoryMb: 381, usedMb: 200 });

  // A restart forgets CONFIG SET; the start hook puts it back, while the unit is still activating.
  s.redis.maxmemory = 0;
  s.redis.policy = "noeviction";
  s.units["redis-server.service"]!.active = false;
  s.units["redis-server.service"]!.activating = true;
  expect(syncMemory("redis", on({ mysql: false }), s.options)).toBe(true);
  expect(s.redis).toMatchObject({ maxmemory: 381 * MB, policy: "allkeys-lru" });
  s.units["redis-server.service"]!.activating = false;
  s.units["redis-server.service"]!.active = true;

  writeFileSync(join(s.dir, "redis.conf"), "port 6379\nmaxmemory 256mb\nmaxmemory-policy volatile-lru\n");
  expect(applyMemory({ ...DEFAULT_MEMORY }, s.options)).toContain("Redis back on its own limit");
  expect(s.redis).toMatchObject({ maxmemory: 256 * MB, policy: "volatile-lru" });
  expect(existsSync(join(s.systemd, "redis-server.service.d", "zz-clp-addons-memory.conf"))).toBe(false);
});

test("with Cap Redis off and never on, Redis's live values are the operator's and are left alone", () => {
  const s = server();
  // Set at runtime by the operator; redis.conf says nothing.
  s.redis.maxmemory = 128 * MB;
  s.redis.policy = "volatile-ttl";
  expect(applyMemory({ ...DEFAULT_MEMORY }, s.options)).not.toContain("Redis back on its own limit");
  expect(s.redis).toMatchObject({ maxmemory: 128 * MB, policy: "volatile-ttl" });
  expect(s.calls.some((call) => call[0]!.endsWith("redis-cli"))).toBe(false);

  // A cap of ours that a Redis restart already dropped is not taken off later either.
  applyMemory(on({ mysql: false }), s.options);
  s.units["redis-server.service"]!.active = false;
  applyMemory({ ...DEFAULT_MEMORY }, s.options);
  s.units["redis-server.service"]!.active = true;
  s.redis.maxmemory = 128 * MB;
  s.redis.policy = "volatile-ttl";
  expect(applyMemory({ ...DEFAULT_MEMORY }, s.options)).toEqual([]);
  expect(s.redis).toMatchObject({ maxmemory: 128 * MB, policy: "volatile-ttl" });
});

test("a systemctl that fails is reported, not taken for services that are not installed", () => {
  const s = server();
  applyMemory(on(), s.options);
  const run = s.options.run!;
  s.options.run = (command, args, timeoutMs) => command === "env" && args[2] === "show"
    ? { ok: false, stdout: "", stderr: "Failed to connect to bus: Connection refused" } : run(command, args, timeoutMs);
  expect(() => applyMemory({ ...DEFAULT_MEMORY }, s.options)).toThrow("systemctl show failed: Failed to connect to bus");
  // Its start hooks stay, so nothing is left half-removed.
  expect(existsSync(join(s.systemd, "mysql.service.d", "zz-clp-addons-memory.conf"))).toBe(true);
  expect(() => memoryStatus(on(), s.options)).toThrow("systemctl show failed");
});

test("a Redis with a password is left alone and says why", () => {
  const s = server();
  writeFileSync(join(s.dir, "redis.conf"), "port 6379\nrequirepass secret\n");
  expect(() => applyMemory(on({ mysql: false }), s.options)).toThrow("has a password");
  expect(s.calls.some((call) => call.includes("SET"))).toBe(false);
  expect(memoryStatus(on({ mysql: false }), s.options).redis.problem).toContain("has a password");
});

test("kill priorities go on MySQL, nginx and every site PHP-FPM, running processes included, and come off again", () => {
  const s = server();
  expect(applyMemory({ ...DEFAULT_MEMORY }, s.options)).toContain("out-of-memory priorities set");
  const dropIn = (unit: string) => readFileSync(join(s.systemd, `${unit}.d`, "zz-clp-addons-oom.conf"), "utf8");
  expect(dropIn("mysql.service")).toContain("OOMScoreAdjust=-600\n");
  expect(dropIn("nginx.service")).toContain("OOMScoreAdjust=-500\n");
  expect(dropIn("php8.1-fpm.service")).toContain("OOMScoreAdjust=300\n");
  expect(dropIn("php8.3-fpm.service")).toContain("OOMScoreAdjust=300\n");
  expect(existsSync(join(s.systemd, "redis-server.service.d", "zz-clp-addons-oom.conf"))).toBe(false);
  expect([101, 103, 104, 105, 106, 107].map((pid) => score(s, pid))).toEqual(["-600", "-500", "-500", "300", "300", "300"]);
  expect(score(s, 102)).toBe("0");
  expect(memoryStatus({ ...DEFAULT_MEMORY }, s.options).oom.inPlace).toBe(true);

  // A PHP version installed later gets one at the next repair.
  mkdirSync(join(s.dir, "php", "8.4", "fpm"), { recursive: true });
  s.units["php8.4-fpm.service"] = { loaded: true, active: false, oom: 0, startedAt: 1_000, pids: [] };
  expect(memoryStatus({ ...DEFAULT_MEMORY }, s.options).oom.inPlace).toBe(false);
  expect(applyMemory({ ...DEFAULT_MEMORY }, s.options)).toEqual(["out-of-memory priorities set"]);

  expect(applyMemory({ ...DEFAULT_MEMORY, oom: false }, s.options)).toEqual(["out-of-memory priorities removed"]);
  expect(existsSync(join(s.systemd, "mysql.service.d", "zz-clp-addons-oom.conf"))).toBe(false);
  expect([101, 103, 105, 107].map((pid) => score(s, pid))).toEqual(["0", "0", "0", "0"]);
});

test("a switch asked for a service that is not installed is refused", () => {
  const s = server();
  s.units["redis-server.service"]!.loaded = false;
  expect(() => applyMemory(on(), s.options)).toThrow("redis-server.service is not installed");
  expect(memoryStatus({ ...DEFAULT_MEMORY }, s.options).redis.installed).toBe(false);
});

test("under a deadline each command gets what is left of it, and none runs once it has passed", () => {
  const s = server();
  const timeouts: number[] = [];
  const run = s.options.run!;
  let clock = 0;
  const bounded: MemoryOptions = {
    ...s.options, now: () => clock, deadline: 45_000,
    run: (command, args, timeoutMs) => { timeouts.push(timeoutMs); return run(command, args, timeoutMs); },
  };
  applyMemory(on({ redis: false }), bounded);
  // Capped at a single command's 30 s guard, which is less than the 45 s left.
  expect(new Set(timeouts)).toEqual(new Set([30_000]));
  clock = 30_000;
  timeouts.length = 0;
  applyMemory(on({ redis: false }), bounded);
  expect(Math.max(...timeouts)).toBe(15_000);
  clock = 45_000;
  const calls = s.calls.length;
  expect(() => applyMemory({ ...DEFAULT_MEMORY }, bounded)).toThrow("ran out of time");
  expect(s.calls.length).toBe(calls);
  expect(existsSync(s.file)).toBe(true);
});

test("memory sizing can be off while its profile is saved and Redis has its own matching limit", async () => {
  const base = { categories: [], defaultCategoryId: null, sites: [] };
  const plan = memoryPlan(3819, "balanced");
  const memory = {
    settings: { ...DEFAULT_MEMORY }, plan,
    mysql: { installed: true, inPlace: false, pending: true },
    redis: { installed: true, maxmemoryMb: plan.redisMb, policy: "allkeys-lru", usedMb: 1, capped: true, problem: "" },
    oom: { inPlace: true }, varnishMb: 512, memcachedMb: 64,
  };
  const html = dashboardView({ ...base, memory });
  expect(html).toContain("MySQL and Redis are shown at the profile&#x27;s sizes, but both switches below are off.");
  expect(html).toContain(">Pending</span>");
  expect(html).toContain("CloudPanel's values come back at MySQL's next restart.");
  expect(html).toContain(`with Redis's own limit of ${plan.redisMb} MB`);
  expect(html).toMatch(/data-setting="memory-oom"[^>]* checked/);
  expect(html).not.toMatch(/data-setting="memory-(?:mysql|redis)"[^>]* checked/);

  const enabled = dashboardView({ ...base, memory: { ...memory, settings: { ...memory.settings, redis: true } } });
  expect(enabled).toContain("MySQL is shown at the profile&#x27;s size, but its switch below is off.");
  expect(enabled).toContain(`Using 1 MB of ${plan.redisMb} MB`);
  expect(enabled).not.toContain("with Redis's own limit");
});

test("no Memory row describes itself as on while its switch is off", async () => {
  const { memoryCard } = await import("../addons/resource-limits/app/memory-view");
  const card = memoryCard({
    settings: { ...DEFAULT_MEMORY, mysql: false, redis: false, oom: false }, plan: memoryPlan(3819, "balanced"),
    mysql: { installed: true, inPlace: false, pending: false },
    redis: { installed: true, maxmemoryMb: 0, policy: "noeviction", usedMb: 212, capped: false, problem: "" },
    oom: { inPlace: false }, varnishMb: 512, memcachedMb: 64,
  }, []);
  expect(card).toContain("More connections at once than its limit get");
  expect(card).toContain("At the cap, it deletes the keys used least recently.");
  expect(card).toContain("The kernel then kills a site's PHP worker");
  expect(card).toContain("Using 212 MB, with no limit</div>");
  expect(card).toContain('<p class="st-status">With this off, the kernel usually kills MySQL first, the largest process.</p>');
});

test("what is wrong with a memory setting is in view, not behind its question mark or in a window", async () => {
  const { memoryCard } = await import("../addons/resource-limits/app/memory-view");
  type State = Exclude<Parameters<typeof memoryCard>[0], { error: string }>;
  const good: State = {
    settings: { ...DEFAULT_MEMORY, mysql: true, redis: true, oom: true }, plan: memoryPlan(3819, "balanced"),
    mysql: { installed: true, inPlace: true, pending: false },
    redis: { installed: true, maxmemoryMb: 381, policy: "allkeys-lru", usedMb: 212, capped: true, problem: "" },
    oom: { inPlace: true }, varnishMb: 512, memcachedMb: 64,
  };
  const row = (change: Partial<State>, key: string) => memoryCard({ ...good, ...change }, [])
    .split(`<li class="setting" id="tweak-memory-${key}">`)[1]!.split('<li class="')[0]!.replace(/<span role="tooltip"[\s\S]*?<\/span>/g, "");
  for (const key of ["mysql", "redis", "oom"]) expect(row({}, key)).not.toContain("setting-below");
  expect(row({}, "redis")).toContain("Using 212 MB of 381 MB");
  expect(row({ mysql: { ...good.mysql, inPlace: false } }, "mysql")).toContain("Not applied</span>");
  expect(row({ mysql: { ...good.mysql, pending: true } }, "mysql")).toMatch(/Pending<\/span>[\s\S]*restartMysql\(this\)/);
  expect(row({ redis: { ...good.redis, problem: "no answer" } }, "redis")).toContain("no answer");
  expect(row({ redis: { ...good.redis, capped: false, maxmemoryMb: null } }, "redis")).toContain("Redis is not running; the cap applies when it starts.");
  expect(row({ redis: { ...good.redis, usedMb: null } }, "redis")).not.toContain("Using");
  expect(row({ oom: { inPlace: false } }, "oom")).toContain("Not applied</span>");
  const missing = { settings: { ...DEFAULT_MEMORY, mysql: false, redis: false }, mysql: { ...good.mysql, installed: false }, redis: { ...good.redis, installed: false } };
  for (const key of ["mysql", "redis"]) {
    expect(row(missing, key)).toContain("Not installed here");
    expect(row(missing, key)).toContain(" disabled");
  }
  expect(memoryCard({ error: "<not> trusted" }, [])).toContain('role="alert">&lt;not&gt; trusted</div>');
});

test("Restart MySQL is offered only while MySQL's settings wait for a restart", () => {
  const base = { categories: [], defaultCategoryId: null, sites: [] };
  const plan = memoryPlan(3819, "balanced");
  const view = (mysql: boolean, state: { installed: boolean; inPlace: boolean; pending: boolean }) => dashboardView({ ...base, memory: {
    settings: { ...DEFAULT_MEMORY, mysql }, plan, mysql: state,
    redis: { installed: true, maxmemoryMb: 0, policy: "noeviction", usedMb: 1, capped: false, problem: "" },
    oom: { inPlace: true }, varnishMb: null, memcachedMb: null,
  } });
  const button = "restartMysql(this)";
  expect(view(true, { installed: true, inPlace: true, pending: true })).toContain(button);
  expect(view(false, { installed: true, inPlace: false, pending: true })).toContain(button);
  // On and running it, not applied, off with nothing waiting, and not installed.
  expect(view(true, { installed: true, inPlace: true, pending: false })).not.toContain(button);
  expect(view(true, { installed: true, inPlace: false, pending: false })).not.toContain(button);
  expect(view(false, { installed: true, inPlace: false, pending: false })).not.toContain(button);
  expect(view(false, { installed: false, inPlace: false, pending: false })).not.toContain(button);
});

function resourceOptions(s: ReturnType<typeof server>) {
  writeFileSync(join(s.dir, "enabled.conf"), "enabled");
  return {
    memory: s.options,
    memorySettings: {
      settingsFile: join(s.dir, "settings.json"), lockFile: join(s.dir, "settings.lock"),
      enabledConfig: join(s.dir, "enabled.conf"), rootUid: process.getuid?.() ?? 0,
    },
  };
}

test("memory policy saves partial changes, preserves Off, and rolls back a refused change", async () => {
  const { executeResourceLimitsAction } = await import("../addons/resource-limits/action");
  const { readMemorySettings, resourceMemoryState } = await import("../addons/resource-limits/memory-settings");
  const s = server();
  const options = resourceOptions(s);
  const change = (body: unknown) => executeResourceLimitsAction(["set-memory"], { ...options, processUid: 0, input: JSON.stringify(body) });
  expect(await change({ mysql: true, profile: "database" })).toEqual({ memory: { ...DEFAULT_MEMORY, mysql: true, profile: "database" } });
  expect(resourceMemoryState(options)).toMatchObject({ settings: { mysql: true, profile: "database" }, mysql: { inPlace: true } });
  writeFileSync(s.options.paths!.redisConf!, "port 6379\nrequirepass secret\n");
  await expect(change({ redis: true })).rejects.toThrow("has a password");
  expect(readMemorySettings(options).redis).toBe(false);
  await expect(change({ profile: "huge" })).rejects.toThrow("profile must be");
  await change({ mysql: false, redis: false, oom: false });
  await change({ profile: "cache" });
  expect(readMemorySettings(options)).toEqual({ profile: "cache", mysql: false, redis: false, oom: false });
  expect(existsSync(s.file)).toBe(false);
});

test("Restart MySQL restarts a running server onto its file, says when it does not come back, and leaves a stopped one", async () => {
  const { executeResourceLimitsAction } = await import("../addons/resource-limits/action");
  const { resourceMemoryState } = await import("../addons/resource-limits/memory-settings");
  const s = server();
  const options = resourceOptions(s);
  const act = (verb: string) => executeResourceLimitsAction([verb], { ...options, processUid: 0, input: JSON.stringify({ mysql: true }) });
  await act("set-memory");
  expect(resourceMemoryState(options)).toMatchObject({ mysql: { pending: true } });
  const mysql = s.units["mysql.service"]!;
  const inner = s.options.run!;
  let comesBack = true;
  s.options.run = (program, args, timeout) => {
    if (program === "systemctl" && args[0] === "restart") Object.assign(mysql, { active: comesBack, startedAt: statSync(s.file).mtimeMs + 2_000 });
    return inner(program, args, timeout);
  };
  const restarts = () => s.calls.filter((call) => call[0] === "systemctl" && call[1] === "restart").length;
  expect(await act("restart-mysql")).toEqual({ restarted: true });
  expect(s.calls).toContainEqual(["systemctl", "restart", "mysql.service"]);
  expect(resourceMemoryState(options)).toMatchObject({ mysql: { pending: false } });
  // A second tab's button: nothing is waiting, so MySQL is not restarted again.
  await expect(act("restart-mysql")).rejects.toThrow("MySQL already runs its current settings");
  expect(restarts()).toBe(1);
  // Pending again, and this time MySQL does not come back.
  const later = new Date(statSync(s.file).mtimeMs + 10_000);
  utimesSync(s.file, later, later);
  comesBack = false;
  await expect(act("restart-mysql")).rejects.toThrow("MySQL did not come back after the restart; see journalctl -u mysql.service");
  // Stopped now: nothing starts it from here.
  await expect(act("restart-mysql")).rejects.toThrow("MySQL is not running");
  expect(restarts()).toBe(2);
  // Starting, before or after a restart, is said as such.
  Object.assign(mysql, { active: false, activating: true });
  await expect(act("restart-mysql")).rejects.toThrow("MySQL is still starting; try again once it runs");
  expect(restarts()).toBe(2);
  Object.assign(mysql, { active: true, activating: false });
  const again = new Date(statSync(s.file).mtimeMs + 10_000);
  utimesSync(s.file, again, again);
  s.options.run = (program, args, timeout) => {
    const result = inner(program, args, timeout);
    if (program !== "systemctl" || args[0] !== "restart") return result;
    Object.assign(mysql, { active: false, activating: true });
    return { ok: false, stdout: "", stderr: "Job for mysql.service failed because the control process exited with error code." };
  };
  await expect(act("restart-mysql")).rejects.toThrow("MySQL is still starting after the restart: Job for mysql.service failed");
  expect(restarts()).toBe(3);
  // Nor while the addon is disabled.
  Object.assign(mysql, { active: true, activating: false });
  rmSync(options.memorySettings.enabledConfig);
  await expect(act("restart-mysql")).rejects.toThrow("Resource Limits is disabled");
  expect(restarts()).toBe(3);
});

test("activation, upkeep and new PHP versions retain OOM protection; disabled start hooks do nothing", async () => {
  const { restoreResourceMemory, withdrawResourceMemory, resourceLimitsMemory } = await import("../addons/resource-limits/memory-settings");
  const s = server();
  const options = resourceOptions(s);
  writeFileSync(options.memorySettings.enabledConfig, "enabled");
  restoreResourceMemory(options);
  expect(score(s, 101)).toBe("-600");
  const phpDir = join(s.options.paths!.phpRoot!, "8.4", "fpm");
  mkdirSync(phpDir, { recursive: true });
  s.units["php8.4-fpm.service"] = { loaded: true, active: false, oom: 0, startedAt: 1000, pids: [] };
  restoreResourceMemory(options);
  expect(readFileSync(join(s.systemd, "php8.4-fpm.service.d/zz-clp-addons-oom.conf"), "utf8")).toContain("OOMScoreAdjust=300");
  rmSync(options.memorySettings.enabledConfig);
  withdrawResourceMemory(options);
  expect(score(s, 101)).toBe("0");
  const before = s.calls.length;
  expect(resourceLimitsMemory("mysql", options)).toBe(false);
  expect(resourceLimitsMemory("redis", options)).toBe(false);
  expect(restoreResourceMemory(options)).toEqual([]);
  expect(s.calls.length).toBe(before);
  writeFileSync(options.memorySettings.enabledConfig, "enabled");
  restoreResourceMemory(options);
  withdrawResourceMemory(options); // A late hook must not undo re-enabling.
  expect(score(s, 101)).toBe("-600");
});

test("old MySQL ownership marker is rewritten without restarting the server", () => {
  const s = server();
  writeFileSync(s.file, mysqlOptionFile(memoryPlan(3819, "balanced"), "balanced").replace("Resource Limits", "System Tweaks"));
  utimesSync(s.file, 0, 0);
  applyMemory(on(), s.options);
  expect(memoryStatus(on(), s.options).mysql.pending).toBe(false);
  expect(readFileSync(s.file, "utf8")).toStartWith(MYSQL_MARKER);
  expect(s.calls.some((call) => call.includes("restart"))).toBe(false);
});

test("the budget sets PHP's worst case against RAM and names what to fix", async () => {
  const { memoryCard } = await import("../addons/resource-limits/app/memory-view");
  const { STOCK_PROFILE, phpMemoryLimitMb } = await import("../addons/resource-limits/action");
  const s = server(8192);
  const memory = { ...memoryStatus(on(), s.options), settings: on() };
  const site = {
    domain: "shop.example.com", siteUser: "shop", phpVersion: "8.3", poolFile: "pool.conf", memoryLimitMb: 256,
    current: { ...STOCK_PROFILE, maxChildren: 3 }, categoryId: null, categoryName: null, drifted: false,
  };
  const categorised = { ...site, categoryId: "lite", categoryName: "Lite" };
  expect(memoryCard(memory, [categorised])).not.toContain("switch below is off");
  expect(memoryCard(memory, [categorised])).toContain("PHP worst case <b>768 MB</b>");
  expect(memoryCard(memory, [categorised])).toContain("Every PHP worker at its memory_limit fits in RAM.");
  expect(memoryCard(memory, [{ ...categorised, memoryLimitMb: -1 }])).toContain("1 site has an unlimited or unreadable memory_limit");
  expect(memoryCard(memory, [{ ...categorised, memoryLimitMb: null }])).toContain(">Unknown</span>");
  expect(memoryCard(memory, [{ ...categorised, memoryLimitMb: 4096 }])).toContain("Lower Lite&#x27;s worker limit");
  const stock = { ...site, current: { ...STOCK_PROFILE } };
  const drifted = { ...stock, domain: "blog.example.com", categoryId: "lite", categoryName: "Lite", drifted: true };
  expect(memoryCard(memory, [stock])).toContain("63 GB of it is 1 site on CloudPanel&#x27;s 250 workers: give it a category in <a href=\"#sites\">PHP sites</a>.");
  expect(memoryCard(memory, [drifted])).toContain("put it back in its category in <a href=\"#sites\">PHP sites</a>.");
  expect(memoryCard(memory, [stock, drifted])).toContain("2 sites on CloudPanel&#x27;s 250 workers: give them a category, or put them back in theirs, in <a href=\"#sites\">PHP sites</a>.");
  // A pool edited by hand is not on CloudPanel's workers, so it must not hide the category to lower.
  const edited = { ...drifted, current: { ...STOCK_PROFILE, maxChildren: 6 } };
  const standard = { ...site, categoryId: "standard", categoryName: "Standard", memoryLimitMb: 4096 };
  expect(memoryCard(memory, [edited, standard])).toContain("Lower Standard&#x27;s worker limit");
  expect(memoryCard(memory, [edited, standard])).not.toContain("250 workers");
  const loose = { ...site, current: { ...STOCK_PROFILE, maxChildren: 100 } };
  expect(memoryCard(memory, [loose])).toContain("Give the sites without a category one in <a href=\"#sites\">PHP sites</a>.");
  // Services that alone take more than RAM are over by their whole deficit, PHP or not.
  const crowded = { ...memory, varnishMb: memory.plan.ramMb };
  expect(memoryCard(crowded, [])).toContain(">4.5 GB over</span>");
  expect(memoryCard(crowded, [])).toContain("The services alone take more than RAM");
  expect(memoryCard(crowded, [categorised])).toContain(">5.2 GB over</span>");
  expect(phpMemoryLimitMb("256M")).toBe(256);
  expect(phpMemoryLimitMb("2G")).toBe(2048);
  expect(phpMemoryLimitMb("262144K")).toBe(256);
  expect(phpMemoryLimitMb("268435456")).toBe(256);
  expect(phpMemoryLimitMb("-1")).toBe(-1);
  expect(phpMemoryLimitMb("broken")).toBeNull();
});

test("a MySQL or Redis start does not wait for a memory change that holds the lock", async () => {
  const { resourceLimitsMemory } = await import("../addons/resource-limits/memory-settings");
  const { withFileLockSync } = await import("../lib/file-lock");
  const s = server();
  const options = resourceOptions(s);
  writeFileSync(options.memorySettings.enabledConfig, "enabled");
  withFileLockSync(options.memorySettings.lockFile, 1, "held", () => {
    const started = Date.now();
    resourceLimitsMemory("mysql", options);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

test("repair and new sites leave memory to a change that holds the lock, instead of failing", async () => {
  const { restoreResourceMemory } = await import("../addons/resource-limits/memory-settings");
  const { withFileLockSync } = await import("../lib/file-lock");
  const s = server();
  const options = resourceOptions(s);
  writeFileSync(options.memorySettings.enabledConfig, "enabled");
  withFileLockSync(options.memorySettings.lockFile, 1, "held", () => {
    const started = Date.now();
    expect(restoreResourceMemory(options, true)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

test("a start hook that applied settings a change replaced meanwhile applies the new ones", async () => {
  const { resourceLimitsMemory } = await import("../addons/resource-limits/memory-settings");
  const s = server();
  const options = resourceOptions(s);
  const save = (memory: MemorySettings) => writeFileSync(options.memorySettings.settingsFile, JSON.stringify({ version: 1, memory }), { mode: 0o600 });
  save(on({ mysql: false }));
  const run = s.options.run!;
  let switched = false;
  // Cap Redis is switched off, and its change finishes, while the hook is setting the old cap.
  s.options.run = (program, args, ...rest) => {
    const result = run(program, args, ...rest);
    if (!switched && args.includes("maxmemory") && args.includes("SET")) {
      switched = true;
      save(on({ mysql: false, redis: false }));
    }
    return result;
  };
  resourceLimitsMemory("redis", options);
  expect(switched).toBe(true);
  expect(s.redis).toMatchObject({ maxmemory: 0, policy: "noeviction" });
});

test("withdrawing waits as long as a memory change or a MySQL restart can hold the lock", async () => {
  const { WITHDRAW_LOCK_WAIT_S } = await import("../addons/resource-limits/memory-settings");
  const { COMMAND_MS, MEMORY_DEADLINE_MS, MYSQL_RESTART_MS } = await import("../addons/resource-limits/limits");
  expect(WITHDRAW_LOCK_WAIT_S * 1000).toBeGreaterThan(MEMORY_DEADLINE_MS);
  expect(WITHDRAW_LOCK_WAIT_S * 1000).toBeGreaterThan(MYSQL_RESTART_MS + 2 * COMMAND_MS);
});

test("a Redis that refuses CONFIG neither holds back OOM protection nor is left recorded as capped", () => {
  const s = server();
  const run = s.options.run!;
  s.options.run = (program, args, ...rest) => (program.endsWith("redis-cli") && args.includes("CONFIG")
    ? { ok: false, stdout: "", stderr: "ERR unknown command 'CONFIG'" }
    : run(program, args, ...rest));
  expect(() => applyMemory(on({ mysql: false }), s.options)).toThrow();
  expect(score(s, 101)).toBe("-600");
  const state = existsSync(join(s.dir, "memory.json")) ? readFileSync(join(s.dir, "memory.json"), "utf8") : "{}";
  expect(JSON.parse(state).redisCapped).not.toBe(true);
  // Off again, repair no longer asks Redis anything, so OOM protection keeps being kept.
  expect(() => applyMemory(on({ mysql: false, redis: false }), s.options)).not.toThrow();
});
