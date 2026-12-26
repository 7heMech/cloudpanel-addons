// Promote: the return leg of a clone.
//
// The parts exercised here are the ones that decide whether a live site keeps
// its data: the credential channel's fixed shape, the preflight refusals, the
// route's refusal to promote anything but a finished clone, and the two
// maintenance passes that put an interrupted switch back and take the retained
// document roots away again.

import { describe, expect, it, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import {
  dropExpiredPromoteRoots, leaveCachedConfig, liveOwnedRoots, noteDatabase, newPromoteContext, parsePromoteCredentials, recoverInterruptedPromotions, rollbackPromote, switchOver,
  writeAsSiteUser, type StagerActionPaths,
} from "../addons/stager/action";
import { handle } from "../addons/stager/app/index";
import { clearFromRelease, copyPreserved, dropPromoteLeftovers, preservedPlaces, runTarCopy, type PreservedPlace, stagingUploads } from "../addons/stager/action";
import { stagerService, type JobResult, type JobView } from "../addons/stager/app/service";
import { jobsView, promoteView, siteStagingView } from "../addons/stager/app/views";
import { tryAcquireFileLockSync } from "../lib/file-lock";
import { jobGet, pruneJobs } from "../lib/job-store";
import { existsNoFollow } from "../lib/no-follow";

const repo = join(import.meta.dir, "..");

function runAction(paths: Record<string, string>, argv: string[]): { code: number; output: string } {
  // The action refuses to touch a domain without the panel's own identity file,
  // which only root can own. Stubbing the read is what lets the refusals below
  // be the real ones rather than that one.
  const script = `
    import { mock } from "bun:test";
    Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });
    const realCommon = await import("./lib/panel-identity.ts");
    mock.module("./lib/panel-identity.ts", () => ({
      ...realCommon,
      readPanelIdentity: () => ({ primary: "panel.example.test", aliases: [] }),
    }));
    const { runStagerAction } = await import("./addons/stager/action.ts");
    const code = await runStagerAction(${JSON.stringify(argv)}, { paths: ${JSON.stringify(paths)} });
    process.exit(code);
  `;
  try {
    const output = execFileSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" });
    return { code: 0, output: output.trim() };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string };
    return { code: failure.status ?? 1, output: (failure.stdout ?? "").trim() };
  }
}

function panelWith(dbPath: string, sites: Array<[string, string, string]>): void {
  const inserts = sites
    .map(([domain, type, user], index) =>
      `db.query("INSERT INTO site (id, domain_name, type, user, root_directory, application) VALUES (?, ?, ?, ?, ?, ?)")` +
      `.run(${index + 1}, ${JSON.stringify(domain)}, ${JSON.stringify(type)}, ${JSON.stringify(user)}, ` +
      `${JSON.stringify(`/home/${user}/htdocs/${domain}`)}, "Generic");`)
    .join("\n");
  const script = `
    import { Database } from "bun:sqlite";
    const db = new Database(${JSON.stringify(dbPath)});
    db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, root_directory TEXT, application TEXT, reverse_proxy_url TEXT, vhost_template TEXT)");
    db.run("CREATE TABLE php_settings (site_id INTEGER, php_version TEXT)");
    db.run("CREATE TABLE database (id INTEGER PRIMARY KEY, site_id INTEGER, name TEXT)");
    ${inserts}
    db.close();
  `;
  execFileSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" });
}

function writeJob(dir: string, fields: Record<string, string>): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [field, value] of Object.entries(fields)) {
    writeFileSync(join(dir, field), `${value}\n`, { mode: 0o600 });
  }
}

/** Runs `body` with a `runuser` that stays the test's own user, refuses a move of `$FAIL_MOVE`, and records who was asked for. */
function withRunuser(root: string, body: (users: () => string[]) => void): void {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "runuser"), `#!/bin/sh
echo "$2" >> "${root}/users"
shift 3
if [ "$1" = mv ] && [ -n "$FAIL_MOVE" ]; then case "$4" in *$FAIL_MOVE) echo "mv: refused" >&2; exit 1;; esac; fi
exec "$@"
`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ""}`;
  try {
    body(() => readFileSync(join(root, "users"), "utf8").trim().split("\n"));
  } finally {
    process.env.PATH = oldPath;
    delete process.env.FAIL_MOVE;
  }
}

/** A live root with uploads at its top and in `public`, and a release assembled beside it. */
function assembled(root: string) {
  const htdocs = join(root, "htdocs");
  const file = (path: string, text: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  file(join(htdocs, "live.example.test", "index.php"), "old");
  file(join(htdocs, "live.example.test", "wp-content/uploads/a.jpg"), "a");
  file(join(htdocs, "live.example.test", "public/wp-content/uploads/b.jpg"), "b");
  file(join(htdocs, ".stage", "index.php"), "new");
  const dir = join(root, "job");
  mkdirSync(dir);
  const ctx = newPromoteContext("20260916T090000Z-aabbcc", dir, {} as StagerActionPaths);
  Object.assign(ctx, {
    target: "live.example.test", dstUser: "live", dstRoot: join(htdocs, "live.example.test"),
    stageRoot: join(htdocs, ".stage"),
  });
  return { ctx, htdocs, read: (path: string) => readFileSync(join(htdocs, "live.example.test", path), "utf8") };
}
const UPLOADS = ["wp-content/uploads", "public/wp-content/uploads"];
const same = (paths: string[]): PreservedPlace[] => paths.map((path) => ({ from: path, to: path }));

test("the switch moves the live site's uploads onto the release, in its root directory's subfolder too", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, (users) => {
      const { ctx, read } = assembled(root);
      switchOver(ctx, same(UPLOADS));
      expect(read("index.php")).toBe("new");
      expect(read("wp-content/uploads/a.jpg")).toBe("a");
      expect(read("public/wp-content/uploads/b.jpg")).toBe("b");
      expect(readFileSync(join(ctx.prevRoot, "index.php"), "utf8")).toBe("old");
      expect(new Set(users())).toEqual(new Set(["live"]));
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a promote keeps the live site's files at every level, and beside a WordPress below its root directory", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-roots-"));
  try {
    withRunuser(root, () => {
      const ctx = Object.assign(newPromoteContext("20260910T120000Z-abcdef", join(root, "job"), {} as StagerActionPaths), {
        target: "shop.test", dstUser: "shop", stageRoot: join(root, "release"), dstRoot: join(root, "live"),
      });
      expect(liveOwnedRoots(ctx, "shop.test")).toEqual([""]);
      expect(liveOwnedRoots(ctx, "shop.test/app/public/")).toEqual(["", "app", "app/public"]);
      expect(liveOwnedRoots(ctx, "shop.test/../other")).toEqual([""]);
      for (const base of [ctx.stageRoot, ctx.dstRoot]) {
        mkdirSync(join(base, "public/wp"), { recursive: true });
        writeFileSync(join(base, "public/index.php"), "<?php require( dirname( __FILE__ ) . '/wp/wp-blog-header.php' );");
        writeFileSync(join(base, "public/wp/wp-load.php"), "<?php");
      }
      expect(liveOwnedRoots(ctx, "shop.test/public")).toEqual(["", "public", "public/wp"]);
      // And between the two, where WordPress also reads its configuration.
      for (const base of [ctx.stageRoot, ctx.dstRoot]) {
        mkdirSync(join(base, "cms/wp"), { recursive: true });
        writeFileSync(join(base, "index.php"), "<?php require __DIR__ . '/cms/wp/wp-blog-header.php';");
        writeFileSync(join(base, "cms/wp/wp-load.php"), "<?php");
      }
      expect(liveOwnedRoots(ctx, "shop.test")).toEqual(["", "cms/wp", "cms"]);
      // One the new release does not have has nowhere to go.
      rmSync(join(ctx.stageRoot, "public/wp"), { recursive: true });
      expect(liveOwnedRoots(ctx, "shop.test/public")).toEqual(["", "public"]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a release goes live without Laravel's cached configuration, which would override the live .env", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-cached-"));
  try {
    withRunuser(root, () => {
      const ctx = Object.assign(newPromoteContext("20260910T120000Z-abcdef", join(root, "job"), {} as StagerActionPaths), {
        target: "shop.test", dstUser: "shop", stageRoot: join(root, "release"), dstRoot: join(root, "live"),
      });
      const cached = join(ctx.stageRoot, "bootstrap/cache/config.php");
      mkdirSync(join(ctx.stageRoot, "bootstrap/cache"), { recursive: true });
      writeFileSync(cached, "<?php return ['database' => 'staging'];");
      writeFileSync(join(ctx.stageRoot, "bootstrap/cache/packages.php"), "<?php");
      leaveCachedConfig(ctx, ["", "public"]);
      expect(existsSync(cached)).toBe(false);
      expect(existsSync(join(ctx.stageRoot, "bootstrap/cache/packages.php"))).toBe(true);
      expect(ctx.notes).toHaveLength(1);
      leaveCachedConfig(ctx, ["", "public"]);
      expect(ctx.notes).toHaveLength(1);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uploads that cannot be moved stop the promote, and the live site comes back whole", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, htdocs, read } = assembled(root);
      process.env.FAIL_MOVE = "public/wp-content/uploads";
      expect(() => switchOver(ctx, same(UPLOADS))).toThrow("could not move live.example.test's own public/wp-content/uploads");
      rollbackPromote(ctx);
      expect(read("index.php")).toBe("old");
      expect(read("wp-content/uploads/a.jpg")).toBe("a");
      expect(read("public/wp-content/uploads/b.jpg")).toBe("b");
      expect(readdirSync(htdocs)).toEqual(["live.example.test"]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uploads two names reach through a link are moved once and never deleted", () => {
  for (const [link, target] of [["public/wp-content", "../wp-content"], ["wp-content", "public/wp-content"]] as const) {
    const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
    try {
      withRunuser(root, () => {
        const { ctx, read } = assembled(root);
        for (const base of [ctx.dstRoot, ctx.stageRoot]) {
          rmSync(join(base, link), { recursive: true, force: true });
          mkdirSync(join(base, "public"), { recursive: true });
          symlinkSync(target, join(base, link));
          mkdirSync(join(base, link === "wp-content" ? target : "wp-content"), { recursive: true });
        }
        const [uploads, name] = link === "wp-content" ? ["public/wp-content/uploads", "b"] : ["wp-content/uploads", "a"];
        switchOver(ctx, same(UPLOADS));
        expect(read(`${uploads}/${name}.jpg`)).toBe(name);
        expect(read(`${link}/uploads/${name}.jpg`)).toBe(name);
        rollbackPromote(ctx);
        expect(read("index.php")).toBe("old");
        expect(read(`${uploads}/${name}.jpg`)).toBe(name);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a job folder that cannot be written does not keep the live site from coming back", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, read } = assembled(root);
      switchOver(ctx, same(UPLOADS));
      rmSync(ctx.dir, { recursive: true });
      rollbackPromote(ctx);
      expect(read("index.php")).toBe("old");
      expect(read("wp-content/uploads/a.jpg")).toBe("a");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repair moves the uploads a promote cut off after its switch left behind, and keeps ones added since", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, read } = assembled(root);
      const id = "20260916T090000Z-aabbcc";
      const paths = { jobsDir: join(root, "jobs"), lockDir: join(root, "locks") } as unknown as StagerActionPaths;
      const prevRoot = join(root, "htdocs", `.clp-stager-prev-live.example.test-${id}`);
      renameSync(ctx.dstRoot, prevRoot);
      renameSync(ctx.stageRoot, ctx.dstRoot);
      mkdirSync(join(ctx.dstRoot, "wp-content/uploads"), { recursive: true });
      writeFileSync(join(ctx.dstRoot, "wp-content/uploads/new.jpg"), "new");
      writeFileSync(join(ctx.dstRoot, "wp-content/uploads/a.jpg"), "newer-a");
      const dir = join(paths.jobsDir, id);
      writeJob(dir, {
        kind: "promote", source: "stg.example.test", target: "live.example.test", state: "failed", swap: "moved",
        preserved: JSON.stringify(UPLOADS), liveRoot: ctx.dstRoot, prevRoot, createdAt: "2026-09-16T09:00:00Z",
      });
      const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      utimesSync(dir, old, old);
      process.env.FAIL_MOVE = "uploads";
      expect(recoverInterruptedPromotions(paths)).toBe(0);
      expect(dropExpiredPromoteRoots(paths)).toBe(0);
      // Unfinished swap=moved records stay out of pruneJobs expiry too.
      expect(pruneJobs({
        addon: "stager", jobsDir: paths.jobsDir, retentionDays: 14, stuckMessage: "stuck",
        keep: (job) => jobGet(job, "kind") === "promote" && jobGet(job, "swap") === "moved",
      }).removed).toBe(0);
      expect(existsSync(dir)).toBe(true);
      delete process.env.FAIL_MOVE;
      expect(recoverInterruptedPromotions(paths)).toBe(1);
      expect(read("index.php")).toBe("new");
      expect(read("wp-content/uploads/a.jpg")).toBe("newer-a");
      expect(read("wp-content/uploads/a.jpg.~1~")).toBe("a");
      expect(read("wp-content/uploads/new.jpg")).toBe("new");
      expect(read("public/wp-content/uploads/b.jpg")).toBe("b");
      expect(recoverInterruptedPromotions(paths)).toBe(0);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rollback that cannot move uploads back keeps the release that holds them", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, read } = assembled(root);
      switchOver(ctx, same(["wp-content/uploads"]));
      process.env.FAIL_MOVE = "wp-content/uploads";
      rollbackPromote(ctx);
      expect(read("index.php")).toBe("old");
      expect(readFileSync(join(`${ctx.prevRoot}.discard`, "wp-content/uploads/a.jpg"), "utf8")).toBe("a");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a promote leaves the staging copy's uploads out of the release, and only those", async () => {
  expect(stagingUploads("live.example.test/public", "live.example.test")).toEqual(UPLOADS);
  expect(stagingUploads("live.example.test/../other", "live.example.test")).toEqual(["wp-content/uploads"]);
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "runuser"), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
    const from = join(root, "from");
    const to = join(root, "to");
    mkdirSync(to);
    for (const file of ["index.php", "wp-content/uploads/a.jpg", "wp-content/themes/t.css", "public/wp-content/uploads/b.jpg", "other/wp-content/uploads/c.jpg"]) {
      mkdirSync(join(from, file, ".."), { recursive: true });
      writeFileSync(join(from, file), "x");
    }
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    try { expect(await runTarCopy(from, "staging", to, "live", UPLOADS)).toEqual({ code: 0, unread: 0 }); } finally { process.env.PATH = oldPath; }
    const copied = (readdirSync(to, { recursive: true }) as string[]).filter((path) => statSync(join(to, path)).isFile()).sort();
    expect(copied).toEqual(["index.php", "other/wp-content/uploads/c.jpg", "wp-content/themes/t.css"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repair removes the copies a killed promote left, but none of a running or unfinished one", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const jobsDir = join(root, "jobs");
      const htdocs = join(root, "home", "live", "htdocs");
      const copies = (id: string, fields: Record<string, string>) => {
        const stageRoot = join(htdocs, `.clp-stager-promote-${id}`);
        const discard = join(htdocs, `.clp-stager-prev-live.example.test-${id}.discard`);
        for (const path of [stageRoot, discard]) mkdirSync(join(path, "wp-content"), { recursive: true });
        writeJob(join(jobsDir, id), { kind: "promote", target: "live.example.test", stageRoot, discard, ...fields });
        return () => [existsSync(stageRoot), existsSync(discard)];
      };
      const killed = copies("20260916T090000Z-aabbc1", { state: "failed" });
      const running = copies("20260916T090000Z-aabbc2", { state: "running" });
      const unfinished = copies("20260916T090000Z-aabbc3", { state: "failed", swap: "moved" });
      const stranded = copies("20260916T090000Z-aabbc4", { state: "failed", swap: "rolled-back", discard: "" });
      const foreign = copies("20260916T090000Z-aabbc5", { state: "failed", stageRoot: htdocs, discard: htdocs });
      expect(dropPromoteLeftovers({ jobsDir, lockDir: join(root, "locks") } as StagerActionPaths)).toBe(3);
      expect([killed(), running(), unfinished(), stranded(), foreign()]).toEqual([[false, false], [true, true], [true, true], [false, true], [true, true]]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a promote still being queued is not taken for a finished one", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    const id = "20260916T090000Z-aabbc1";
    const stageRoot = join(root, "home", "live", "htdocs", `.clp-stager-promote-${id}`);
    mkdirSync(stageRoot, { recursive: true });
    const paths = { jobsDir: join(root, "jobs"), lockDir: join(root, "locks") } as StagerActionPaths;
    for (const fields of [{}, { target: "live.example.test" }] as Record<string, string>[]) {
      writeJob(join(paths.jobsDir, id), { kind: "promote", stageRoot, ...fields });
      expect(dropPromoteLeftovers(paths)).toBe(0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a release whose link leads to the live site's own files is refused before anything there is removed", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, htdocs, read } = assembled(root);
      mkdirSync(join(htdocs, "shared", "wp-content", "uploads"), { recursive: true });
      writeFileSync(join(htdocs, "shared", "wp-content", "uploads", "s.jpg"), "s");
      for (const link of ["../live.example.test/wp-content", "../shared/wp-content"]) {
        symlinkSync(link, join(ctx.stageRoot, "wp-content"));
        expect(() => clearFromRelease(ctx, UPLOADS)).toThrow();
        expect(jobGet(ctx.dir, "error")).toContain("wp-content in the staging copy is a link to a place outside it");
        rmSync(join(ctx.stageRoot, "wp-content"));
      }
      expect(read("wp-content/uploads/a.jpg")).toBe("a");
      expect(existsSync(join(htdocs, "shared", "wp-content", "uploads", "s.jpg"))).toBe(true);

      // One that stays inside the release is no danger.
      mkdirSync(join(ctx.stageRoot, "wp-content", "uploads"), { recursive: true });
      symlinkSync(".", join(ctx.stageRoot, "public"));
      clearFromRelease(ctx, UPLOADS);
      expect(existsSync(join(ctx.stageRoot, "wp-content", "uploads"))).toBe(false);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uploads are moved from where they really are, and a promote whose links disagree with the live site's is refused", () => {
  type Layout = { live?: Record<string, string>; stage?: Record<string, string> };
  const at = (root: string) => join(root, "htdocs", "live.example.test");
  const layouts: [(root: string) => Layout, string[] | PreservedPlace[] | string][] = [
    [() => ({}), UPLOADS],
    // One set of uploads under two names, in both.
    [() => ({ live: { "public/wp-content": "../wp-content" }, stage: { "public/wp-content": "../wp-content" } }), ["wp-content/uploads"]],
    // An absolute link into the live site, which points into the release once that takes its place.
    [(root) => ({ live: { "public/wp-content": join(at(root), "wp-content") }, stage: { "public/wp-content": "../wp-content" } }), ["wp-content/uploads"]],
    // The release has as one what the live site has as two.
    [() => ({ stage: { "public/wp-content": "../wp-content" } }), "links lead to public/wp-content/uploads differently"],
    [() => ({ live: { "public/wp-content": "../wp-content" } }), "links lead to public/wp-content/uploads differently"],
    [(root) => ({ live: { "wp-content": join(root, "shared") } }), "links lead to wp-content/uploads differently"],
    // The release has them where the live site has the link, and the other way round.
    [() => ({ live: { "public/wp-content": "../wp-content" }, stage: { "wp-content": "public/wp-content" } }), [{ from: "wp-content/uploads", to: "public/wp-content/uploads" }]],
    [() => ({ live: { "wp-content/uploads": "../media" } }), "wp-content/uploads is a link that would lead elsewhere"],
    // Through a link of the site's own, which stays behind.
    [(root) => ({ live: { "media": join(root, "shared"), "wp-content/uploads": "../media/uploads" } }), "wp-content/uploads is a link that would lead elsewhere"],
    [(root) => ({ live: { "media": join(root, "shared"), "wp-content/uploads": "../media/../uploads" } }), "wp-content/uploads is a link that would lead elsewhere"],
    // One set of uploads links to the other, and both are kept.
    [() => ({ live: { "public/wp-content/uploads": "../../wp-content/uploads" } }), UPLOADS],
    // The same, where the other leads out of the site.
    [(root) => ({ live: { "wp-content/uploads": join(root, "shared", "uploads"), "public/wp-content/uploads": "../../wp-content/uploads" } }), UPLOADS],
    // Out of the site, back in through a link of its own, and out again.
    [(root) => ({ live: { "../ext": "live.example.test/via", "via": join(root, "shared"), "wp-content/uploads": "../../ext/uploads" } }), "wp-content/uploads is a link that would lead elsewhere"],
    // Leads out of the site, so it still leads there after the switch.
    [(root) => ({ live: { "wp-content/uploads": join(root, "shared", "uploads") } }), UPLOADS],
  ];
  for (const [layout, expected] of layouts) {
    const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
    try {
      withRunuser(root, () => {
        const { ctx, read } = assembled(root);
        const { live = {}, stage = {} } = layout(root);
        mkdirSync(join(root, "shared", "uploads"), { recursive: true });
        writeFileSync(join(root, "shared", "uploads", "a.jpg"), "a");
        mkdirSync(join(ctx.dstRoot, "media"));
        for (const folder of ["wp-content", "public/wp-content"]) mkdirSync(join(ctx.stageRoot, folder), { recursive: true });
        for (const [base, links] of [[ctx.dstRoot, live], [ctx.stageRoot, stage]] as const) {
          for (const [name, target] of Object.entries(links)) {
            rmSync(join(base, name), { recursive: true, force: true });
            symlinkSync(target, join(base, name));
          }
        }
        if (typeof expected === "string") {
          expect(() => preservedPlaces(ctx, [], UPLOADS)).toThrow();
          expect(jobGet(ctx.dir, "error")).toContain(expected);
          return;
        }
        const { moved } = preservedPlaces(ctx, [], UPLOADS);
        expect(moved).toEqual(expected.map((place) => typeof place === "string" ? { from: place, to: place } : place));
        switchOver(ctx, moved);
        expect(ctx.movedPreserved).toEqual(moved);
        if (!live["wp-content/uploads"]) expect(read("wp-content/uploads/a.jpg")).toBe("a");
        const second = Object.keys(live).some((path) => path.startsWith("public/wp-content")) ? "a" : "b";
        expect(read(`public/wp-content/uploads/${second}.jpg`)).toBe(second);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("uploads the live site first gets once the promote has looked for them are moved too, but not where links disagree", () => {
  for (const linked of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
    try {
      withRunuser(root, () => {
        const { ctx, read } = assembled(root);
        rmSync(join(ctx.dstRoot, "wp-content"), { recursive: true });
        mkdirSync(join(ctx.stageRoot, "public/wp-content"), { recursive: true });
        if (linked) symlinkSync("public/wp-content", join(ctx.stageRoot, "wp-content"));
        const { moved } = preservedPlaces(ctx, [], UPLOADS);
        expect(moved).toEqual(same(linked ? ["public/wp-content/uploads"] : ["public/wp-content/uploads", "wp-content/uploads"]));
        mkdirSync(join(ctx.dstRoot, "wp-content/uploads"), { recursive: true });
        writeFileSync(join(ctx.dstRoot, "wp-content/uploads/first.jpg"), "first");
        switchOver(ctx, moved);
        expect(read("public/wp-content/uploads/b.jpg")).toBe("b");
        if (!linked) expect(read("wp-content/uploads/first.jpg")).toBe("first");
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("an upload that reaches the new release before the live site's own are moved in is kept", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, read } = assembled(root);
      // Nothing is there before the switch, so this stands for one made right after it.
      mkdirSync(join(ctx.stageRoot, "wp-content/uploads"), { recursive: true });
      writeFileSync(join(ctx.stageRoot, "wp-content/uploads/visitor.jpg"), "visitor");
      switchOver(ctx, same(UPLOADS));
      expect(read("wp-content/uploads/a.jpg")).toBe("a");
      expect(read("wp-content/uploads/visitor.jpg")).toBe("visitor");
    });

    // A folder that is a link on the live site does not fit into the one just made there, and must not undo the promote.
    const other = join(root, "linked");
    mkdirSync(join(other, "elsewhere"), { recursive: true });
    withRunuser(other, () => {
      const { ctx, read } = assembled(other);
      writeFileSync(join(other, "elsewhere/old.jpg"), "old");
      symlinkSync(join(other, "elsewhere"), join(ctx.dstRoot, "wp-content/uploads/2026"));
      mkdirSync(join(ctx.stageRoot, "wp-content/uploads/2026"), { recursive: true });
      writeFileSync(join(ctx.stageRoot, "wp-content/uploads/2026/visitor.jpg"), "visitor");
      switchOver(ctx, same(UPLOADS));
      expect(read("wp-content/uploads/a.jpg")).toBe("a");
      expect(read("wp-content/uploads/2026/old.jpg")).toBe("old");
      expect(read("wp-content/uploads.~1~/2026/visitor.jpg")).toBe("visitor");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a promote is on record as switching before the live root is moved, and repair settles one that never was", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, read } = assembled(root);
      const id = "20260916T090000Z-aabbcc";
      ctx.dir = join(root, "jobs", id);
      writeJob(ctx.dir, { kind: "promote", target: "live.example.test", state: "running" });
      process.env.FAIL_MOVE = "htdocs/live.example.test";
      expect(() => switchOver(ctx, same(UPLOADS))).toThrow("could not move");
      expect(jobGet(ctx.dir, "swap")).toBe("moved");
      expect(recoverInterruptedPromotions({ jobsDir: join(root, "jobs"), lockDir: join(root, "locks") } as unknown as StagerActionPaths)).toBe(0);
      expect(jobGet(ctx.dir, "swap")).toBe("done");
      expect(read("wp-content/uploads/a.jpg")).toBe("a");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a site whose uploads are still in the root an interrupted promote replaced takes no other promote", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    const panelDb = join(root, "panel.db");
    const paths = { panelDb, lockDir: join(root, "locks"), jobsDir: join(root, "jobs"), tempDir: root };
    panelWith(panelDb, [["live.example.test", "php", "live"], ["stg.example.test", "php", "stg"]]);
    const promote = () => runAction(paths, ["promote", "--source", "stg.example.test", "--target", "live.example.test"]).output;
    const prevRoot = join(root, ".clp-stager-prev-live.example.test-20260916T090000Z-aabbcc");
    mkdirSync(join(prevRoot, "releases/5/wp-content/uploads"), { recursive: true });
    const preserved = JSON.stringify([{ from: "releases/5/wp-content/uploads", to: "releases/6/wp-content/uploads" }]);
    const job = join(paths.jobsDir, "20260916T090000Z-aabbcc");
    writeJob(job, { kind: "promote", target: "live.example.test", state: "failed", swap: "moved", prevRoot, preserved });
    expect(promote()).toContain(`its uploads are still in ${prevRoot}`);
    // Moved by now, by repair or by hand.
    rmSync(join(prevRoot, "releases/5/wp-content/uploads"), { recursive: true });
    expect(promote()).toContain("directory not found");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a site served from numbered releases keeps its configuration and uploads when the staging copy is a release further", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, read } = assembled(root);
      const RELEASED = ["wp-content/uploads", "current/wp-content/uploads"];
      const release = (base: string, number: string) => {
        mkdirSync(join(base, "releases", number, "wp-content"), { recursive: true });
        symlinkSync(`releases/${number}`, join(base, "current"));
        return join(base, "releases", number);
      };
      rmSync(join(ctx.dstRoot, "wp-content"), { recursive: true });
      const live = release(ctx.dstRoot, "5");
      mkdirSync(join(live, "wp-content/uploads"));
      writeFileSync(join(live, "wp-content/uploads/c.jpg"), "c");
      writeFileSync(join(live, "wp-config.php"), "live", { mode: 0o440 });
      release(ctx.stageRoot, "6");
      const places = preservedPlaces(ctx, ["wp-config.php", "current/wp-config.php"], RELEASED);
      expect(places.moved).toEqual([{ from: "releases/5/wp-content/uploads", to: "releases/6/wp-content/uploads" }, ...same(["wp-content/uploads"])]);
      copyPreserved(ctx, places.copied);
      switchOver(ctx, places.moved);
      expect(read("current/wp-config.php")).toBe("live");
      expect(read("releases/6/wp-content/uploads/c.jpg")).toBe("c");
      expect(ctx.movedPreserved).toEqual([places.moved[0]!]);
      // One path where both sides agree, which 2.2.0-rc.5 can finish too.
      expect(JSON.parse(jobGet(ctx.dir, "preserved"))).toEqual([places.moved[0], "wp-content/uploads"]);
      rollbackPromote(ctx);
      expect(read("index.php")).toBe("old");
      expect(read("releases/5/wp-content/uploads/c.jpg")).toBe("c");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a configuration file that is a link is kept while it leads out of the site, and refused when a promote would replace its target", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, read } = assembled(root);
      writeFileSync(join(root, "htdocs", "secret.env"), "live");
      mkdirSync(join(ctx.dstRoot, "shared"));
      writeFileSync(join(ctx.dstRoot, "shared", ".env"), "live");
      symlinkSync(".", join(ctx.stageRoot, "app"));
      symlinkSync(".", join(ctx.dstRoot, "app"));
      symlinkSync("shared/.env", join(ctx.dstRoot, ".env"));
      expect(() => preservedPlaces(ctx, [".env"], [])).toThrow();
      expect(jobGet(ctx.dir, "error")).toContain(".env is a link that would lead elsewhere");
      rmSync(join(ctx.dstRoot, ".env"));
      symlinkSync("../secret.env", join(ctx.dstRoot, ".env"));
      writeFileSync(join(ctx.dstRoot, "wp-config.php"), "live", { mode: 0o440 });
      const { copied } = preservedPlaces(ctx, [".env", "wp-config.php", "app/.env", "app/wp-config.php"], []);
      // Each once: a second copy onto a read-only file would fail.
      expect(copied).toEqual(same([".env", "wp-config.php"]));
      copyPreserved(ctx, copied);
      switchOver(ctx, []);
      expect(read(".env")).toBe("live");
      expect(read("wp-config.php")).toBe("live");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a configuration link that would reach the staging site's own file is refused", () => {
  for (const [link, prepare] of [
    ["../alias/wp-config.php", (live: string) => symlinkSync(".", join(live, "alias"))],
    ["../shared/wp-config.php", () => {}],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
    try {
      withRunuser(root, () => {
        const { ctx } = assembled(root);
        writeFileSync(join(ctx.dstRoot, "wp-config.php"), "live");
        prepare(ctx.dstRoot);
        symlinkSync(link, join(ctx.dstRoot, "public/wp-config.php"));
        const staged = join(ctx.stageRoot, "public", link, "..");
        mkdirSync(staged, { recursive: true });
        writeFileSync(join(staged, "wp-config.php"), "staging");
        mkdirSync(join(ctx.stageRoot, "public"), { recursive: true });
        expect(() => preservedPlaces(ctx, ["wp-config.php", "public/wp-config.php"], [])).toThrow();
        expect(jobGet(ctx.dir, "error")).toContain("public/wp-config.php is a link that would lead elsewhere");
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("links hold behind a linked htdocs, but not ones into the place a linked document root leaves", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, htdocs, read } = assembled(root);
      const uploads = join(ctx.dstRoot, "public/wp-content/uploads");
      renameSync(htdocs, join(root, "disk2"));
      symlinkSync(join(root, "disk2"), htdocs);
      mkdirSync(join(root, "shared"));
      writeFileSync(join(root, "shared", "s.jpg"), "s");
      rmSync(uploads, { recursive: true });
      symlinkSync("../../../../shared", uploads);
      const { moved } = preservedPlaces(ctx, [], UPLOADS);
      switchOver(ctx, moved);
      expect(read("public/wp-content/uploads/s.jpg")).toBe("s");
      rollbackPromote(ctx);
      expect(read("public/wp-content/uploads/s.jpg")).toBe("s");

      // The document root is a link to a release outside htdocs, and one uploads folder links there by its path.
      mkdirSync(join(root, "releases"));
      renameSync(ctx.dstRoot, join(root, "releases", "5"));
      symlinkSync(join(root, "releases", "5"), ctx.dstRoot);
      ctx.stageRoot = join(htdocs, ".stage");
      mkdirSync(ctx.stageRoot);
      rmSync(uploads);
      symlinkSync(join(root, "releases", "5", "wp-content/uploads"), uploads);
      expect(() => preservedPlaces(ctx, [], UPLOADS)).toThrow();
      expect(jobGet(ctx.dir, "error")).toContain("public/wp-content/uploads is a link that would lead elsewhere");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uploads that lie inside other uploads are refused", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx } = assembled(root);
      const inner = "wp-content/uploads/site/wp-content/uploads";
      mkdirSync(join(ctx.dstRoot, inner), { recursive: true });
      expect(() => preservedPlaces(ctx, [], ["wp-content/uploads", inner])).toThrow();
      expect(jobGet(ctx.dir, "error")).toContain("lies inside its uploads");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repair puts an uploads link back and keeps beside it what the site made there since", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const { ctx, read } = assembled(root);
      const id = "20260916T090000Z-aabbcc";
      const paths = { jobsDir: join(root, "jobs"), lockDir: join(root, "locks") } as unknown as StagerActionPaths;
      const prevRoot = join(root, "htdocs", `.clp-stager-prev-live.example.test-${id}`);
      rmSync(join(ctx.dstRoot, "public/wp-content/uploads"), { recursive: true });
      symlinkSync("../../wp-content/uploads", join(ctx.dstRoot, "public/wp-content/uploads"));
      renameSync(ctx.dstRoot, prevRoot);
      renameSync(ctx.stageRoot, ctx.dstRoot);
      mkdirSync(join(ctx.dstRoot, "public/wp-content/uploads"), { recursive: true });
      writeFileSync(join(ctx.dstRoot, "public/wp-content/uploads/new.jpg"), "new");
      writeJob(join(paths.jobsDir, id), {
        kind: "promote", target: "live.example.test", state: "failed", swap: "moved",
        preserved: JSON.stringify(same(UPLOADS)), liveRoot: ctx.dstRoot, prevRoot,
      });
      expect(recoverInterruptedPromotions(paths)).toBe(1);
      expect(read("public/wp-content/uploads/a.jpg")).toBe("a");
      expect(read("public/wp-content/uploads.~1~/new.jpg")).toBe("new");
      expect(recoverInterruptedPromotions(paths)).toBe(0);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repair leaves a failed promote alone until its runner has let go of the target", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const htdocs = join(root, "home", "live", "htdocs");
      const paths = { jobsDir: join(root, "jobs"), lockDir: join(root, "locks") } as unknown as StagerActionPaths;
      const [failing, rolling] = ["20260916T090000Z-aabbc1", "20260916T090000Z-aabbc2"];
      const at = (name: string) => join(htdocs, name);
      // Both are recorded as failed before the runner has rolled back: one had not switched yet, one had.
      for (const path of [`.clp-stager-promote-${failing}`, "live.example.test", `.clp-stager-prev-live.example.test-${rolling}/wp-content/uploads`]) mkdirSync(at(path), { recursive: true });
      writeJob(join(paths.jobsDir, failing), { kind: "promote", target: "live.example.test", state: "failed", stageRoot: at(`.clp-stager-promote-${failing}`) });
      writeJob(join(paths.jobsDir, rolling), {
        kind: "promote", target: "live.example.test", state: "failed", swap: "moved", preserved: '["wp-content/uploads"]',
        liveRoot: at("live.example.test"), prevRoot: at(`.clp-stager-prev-live.example.test-${rolling}`),
      });
      const lock = tryAcquireFileLockSync(join(paths.lockDir, "stager-live.example.test.lock"))!;
      expect([recoverInterruptedPromotions(paths), dropPromoteLeftovers(paths)]).toEqual([0, 0]);
      expect(existsSync(at(`.clp-stager-prev-live.example.test-${rolling}/wp-content/uploads`))).toBe(true);
      expect(existsSync(at(`.clp-stager-promote-${failing}`))).toBe(true);
      lock.release();
      expect([recoverInterruptedPromotions(paths), dropPromoteLeftovers(paths)]).toEqual([1, 1]);
      expect(existsSync(at("live.example.test/wp-content/uploads"))).toBe(true);
      expect(existsSync(at(`.clp-stager-promote-${failing}`))).toBe(false);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a promote's record outlives its retention while a copy it names is still there, and a link in its place goes without being followed", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const htdocs = join(root, "home", "live", "htdocs");
      const paths = { jobsDir: join(root, "jobs"), lockDir: join(root, "locks"), nginxVhostDir: join(root, "vhosts"), tempDir: join(root, "tmp") };
      mkdirSync(paths.tempDir);
      const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      const record = (id: string) => {
        const stageRoot = join(htdocs, `.clp-stager-promote-${id}`);
        writeJob(join(paths.jobsDir, id), { kind: "promote", target: "live.example.test", state: "failed", stageRoot });
        utimesSync(join(paths.jobsDir, id), old, old);
        return stageRoot;
      };
      const [copied, linked] = ["20260801T090000Z-aabbc1", "20260801T090000Z-aabbc2"];
      mkdirSync(record(copied), { recursive: true });
      mkdirSync(join(root, "elsewhere"));
      symlinkSync(join(root, "elsewhere"), record(linked));
      const prune = () => JSON.parse(runAction(paths, ["prune"]).output).data;
      expect(prune()).toMatchObject({ removed: 0, rootsRemoved: 2 });
      expect(readdirSync(paths.jobsDir).sort()).toEqual([copied, linked]);
      expect(readdirSync(htdocs)).toEqual([]);
      expect(existsSync(join(root, "elsewhere"))).toBe(true);
      expect(prune()).toMatchObject({ removed: 2, rootsRemoved: 0 });

      // Its replaced root cannot go while another job of the site holds the target.
      const retired = "20260801T090000Z-aabbc3";
      const prevRoot = join(htdocs, `.clp-stager-prev-live.example.test-${retired}`);
      mkdirSync(prevRoot);
      writeJob(join(paths.jobsDir, retired), { kind: "promote", target: "live.example.test", state: "done", swap: "done", prevRoot });
      utimesSync(join(paths.jobsDir, retired), old, old);
      const busy = tryAcquireFileLockSync(join(paths.lockDir, "stager-live.example.test.lock"))!;
      expect(prune()).toMatchObject({ removed: 0, rootsRemoved: 0 });
      busy.release();
      expect(prune()).toMatchObject({ removed: 1, rootsRemoved: 1 });
      expect(existsSync(prevRoot)).toBe(false);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("what a record names counts as there when it is a link or cannot be told, but not behind a link", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    mkdirSync(join(root, "elsewhere", "dir"), { recursive: true });
    symlinkSync(join(root, "elsewhere"), join(root, "link"));
    expect(existsNoFollow(join(root, "elsewhere", "dir"))).toBe(true);
    expect(existsNoFollow(join(root, "link"))).toBe(true);
    expect(existsNoFollow(join(root, "link", "dir"))).toBe(false);
    expect(existsNoFollow(join(root, "gone"))).toBe(false);
    expect(existsNoFollow(join(root, "gone", "dir"))).toBe(false);
    // Any other error, such as this name being too long to look up.
    expect(existsNoFollow(join(root, "n".repeat(300)))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rollback names the release it takes off for repair, unless the live site's uploads are stuck in it", () => {
  for (const [fail, recorded] of [["", true], ["live.example.test/wp-content/uploads", false]] as const) {
    const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
    try {
      withRunuser(root, () => {
        const { ctx } = assembled(root);
        switchOver(ctx, same(UPLOADS));
        if (fail) process.env.FAIL_MOVE = fail;
        rollbackPromote(ctx);
        expect(jobGet(ctx.dir, "discard")).toBe(recorded ? `${ctx.prevRoot}.discard` : "");
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("an expired root is never removed through a link the site user put in its way", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  const name = ".clp-stager-prev-live.example.test-20260801T090000Z-aabbcc";
  try {
    mkdirSync(join(root, "elsewhere", name), { recursive: true });
    symlinkSync(join(root, "elsewhere"), join(root, "htdocs"));
    const dir = join(root, "jobs", "20260801T090000Z-aabbcc");
    writeJob(dir, { kind: "promote", target: "live.example.test", state: "done", swap: "done", prevRoot: join(root, "htdocs", name) });
    const stale = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(dir, stale, stale);
    expect(dropExpiredPromoteRoots({ jobsDir: join(root, "jobs"), lockDir: join(root, "locks") } as unknown as StagerActionPaths)).toBe(0);
    expect(existsSync(join(root, "elsewhere", name))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a read-only configuration file is rewritten and stays read-only", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const file = join(root, "wp-config.php");
      writeFileSync(file, "old");
      chmodSync(file, 0o440);
      expect(writeAsSiteUser("stg", file, "new")).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("new");
      expect(statSync(file).mode & 0o777).toBe(0o440);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("the promote credential channel", () => {
  it("takes exactly four lines", () => {
    const parsed = parsePromoteCredentials("staging-pw\n123456\nlive-pw\n654321\n");
    expect(parsed).toEqual({ password: "staging-pw", mfa: "123456", targetPassword: "live-pw", targetMfa: "654321" });
  });

  it("accepts empty authentication codes but not empty passwords", () => {
    expect(parsePromoteCredentials("staging-pw\n\nlive-pw\n\n").mfa).toBe("");
    expect(() => parsePromoteCredentials("\n\nlive-pw\n\n")).toThrow(/staging instance's admin password/);
    expect(() => parsePromoteCredentials("staging-pw\n\n\n\n")).toThrow(/live instance's admin password/);
  });

  it("refuses a channel whose field count does not match, so a newline in a password cannot pass as one", () => {
    expect(() => parsePromoteCredentials("staging-pw\n123456\nlive-pw\n")).toThrow(/exactly four lines/);
    expect(() => parsePromoteCredentials("staging\npw\n123456\nlive-pw\n\n")).toThrow(/exactly four lines/);
  });
});

test("promote refuses a pair of sites it cannot safely act on", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  const panelDb = join(root, "panel.db");
  const paths = { panelDb, lockDir: join(root, "locks"), jobsDir: join(root, "jobs"), tempDir: root };
  try {
    panelWith(panelDb, [
      ["live.example.test", "php", "live"],
      ["stg.example.test", "php", "stg"],
      ["node.example.test", "nodejs", "node"],
      ["static.example.test", "static", "stat"],
    ]);

    const same = runAction(paths, ["promote", "--source", "live.example.test", "--target", "live.example.test"]);
    expect(same.code).toBe(1);
    expect(same.output).toContain("the same site");

    const missing = runAction(paths, ["promote", "--source", "stg.example.test", "--target", "gone.example.test"]);
    expect(missing.code).toBe(1);
    expect(missing.output).toContain("no CloudPanel site for gone.example.test");

    const wrongType = runAction(paths, ["promote", "--source", "stg.example.test", "--target", "node.example.test"]);
    expect(wrongType.code).toBe(1);
    expect(wrongType.output).toContain("a promote does not change a site's type");

    const mismatch = runAction(paths, ["promote", "--source", "stg.example.test", "--target", "static.example.test"]);
    expect(mismatch.code).toBe(1);
    expect(mismatch.output).toContain("a promote does not change a site's type");

    // A PHP promote takes no Instatic credentials at all.
    const stray = runAction(paths, [
      "promote", "--source", "stg.example.test", "--target", "live.example.test", "--email", "a@example.test",
    ]);
    expect(stray.code).toBe(1);
    expect(stray.output).toContain("apply only to promoting an Instatic site");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("promote refuses the flags that belong to a clone", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  const panelDb = join(root, "panel.db");
  const paths = { panelDb, lockDir: join(root, "locks"), jobsDir: join(root, "jobs"), tempDir: root };
  try {
    panelWith(panelDb, [["live.example.test", "php", "live"], ["stg.example.test", "php", "stg"]]);
    const withPort = runAction(paths, [
      "promote", "--source", "stg.example.test", "--target", "live.example.test", "--port", "39001",
    ]);
    expect(withPort.code).toBe(1);
    expect(withPort.output).toContain("promote takes --source, --target");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an interrupted switch puts the live document root back", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  const jobsDir = join(root, "jobs");
  const liveRoot = join(root, "htdocs", "live.example.test");
  const prevRoot = join(root, "htdocs", ".clp-stager-prev-live.example.test-20260916T090000Z-aabbcc");
  try {
    mkdirSync(prevRoot, { recursive: true });
    writeFileSync(join(prevRoot, "index.php"), "live\n");
    writeJob(join(jobsDir, "20260916T090000Z-aabbcc"), {
      kind: "promote",
      source: "stg.example.test",
      target: "live.example.test",
      state: "failed",
      swap: "moved",
      liveRoot,
      prevRoot,
      createdAt: "2026-09-16T09:00:00Z",
    });

    const paths = { jobsDir, lockDir: join(root, "locks") } as unknown as StagerActionPaths;
    withRunuser(root, (users) => {
      expect(recoverInterruptedPromotions(paths)).toBe(1);
      expect(statSync(liveRoot).isDirectory()).toBe(true);
      expect(Bun.file(join(liveRoot, "index.php")).size).toBeGreaterThan(0);
      // The user is the one whose home holds the root.
      expect(users()).toEqual([basename(root)]);
      // Idempotent: a second pass has nothing left to do.
      expect(recoverInterruptedPromotions(paths)).toBe(0);
      // Nor is there anything once an operator has moved it back by hand, so the record may expire.
      writeFileSync(join(jobsDir, "20260916T090000Z-aabbcc", "swap"), "moved\n");
      expect(recoverInterruptedPromotions(paths)).toBe(0);
      expect(jobGet(join(jobsDir, "20260916T090000Z-aabbcc"), "swap")).toBe("done");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("one repair puts back a site whose promote was killed between its renames, and removes the new release", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  try {
    withRunuser(root, () => {
      const id = "20260916T090000Z-aabbcc";
      const htdocs = join(root, "home", "live", "htdocs");
      const [liveRoot, prevRoot, stageRoot] = ["live.example.test", `.clp-stager-prev-live.example.test-${id}`, `.clp-stager-promote-${id}`].map((name) => join(htdocs, name)) as [string, string, string];
      for (const path of [prevRoot, stageRoot]) mkdirSync(path, { recursive: true });
      const job = join(root, "jobs", id);
      writeJob(job, { kind: "promote", target: "live.example.test", state: "running", swap: "moved", preserved: "[]", liveRoot, prevRoot, stageRoot });
      const hourAgo = new Date(Date.now() - 3_600_000);
      utimesSync(job, hourAgo, hourAgo);
      mkdirSync(join(root, "tmp"));
      const { output } = runAction({ jobsDir: join(root, "jobs"), lockDir: join(root, "locks"), nginxVhostDir: join(root, "vhosts"), tempDir: join(root, "tmp") }, ["prune"]);
      expect(JSON.parse(output).data).toMatchObject({ stuck: 1, promotionsRecovered: 1, rootsRemoved: 1 });
      expect(readdirSync(htdocs)).toEqual(["live.example.test"]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a completed switch is left alone, and so is a job still running", async () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  const jobsDir = join(root, "jobs");
  const liveRoot = join(root, "htdocs", "live.example.test");
  const prevRoot = join(root, "htdocs", ".clp-stager-prev-live.example.test-20260916T090000Z-aabbcc");
  try {
    mkdirSync(liveRoot, { recursive: true });
    writeFileSync(join(liveRoot, "index.php"), "promoted\n");
    mkdirSync(prevRoot, { recursive: true });
    writeJob(join(jobsDir, "20260916T090000Z-aabbcc"), {
      kind: "promote", source: "stg.example.test", target: "live.example.test",
      state: "done", swap: "done", liveRoot, prevRoot, createdAt: "2026-09-16T09:00:00Z",
    });
    writeJob(join(jobsDir, "20260916T100000Z-ddeeff"), {
      kind: "promote", source: "stg.example.test", target: "other.example.test",
      state: "running", swap: "moved", liveRoot: join(root, "htdocs", "other.example.test"),
      prevRoot, createdAt: "2026-09-16T10:00:00Z",
    });

    const paths = { jobsDir, lockDir: join(root, "locks") } as unknown as StagerActionPaths;
    expect(recoverInterruptedPromotions(paths)).toBe(0);
    expect(await Bun.file(join(liveRoot, "index.php")).text()).toBe("promoted\n");
    expect(statSync(prevRoot).isDirectory()).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a replaced document root goes away with the record that named it", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  const jobsDir = join(root, "jobs");
  const expired = join(root, "htdocs", ".clp-stager-prev-live.example.test-20260801T090000Z-aabbcc");
  const recent = join(root, "htdocs", ".clp-stager-prev-live.example.test-20260916T090000Z-ddeeff");
  try {
    mkdirSync(expired, { recursive: true });
    mkdirSync(recent, { recursive: true });
    const oldJob = join(jobsDir, "20260801T090000Z-aabbcc");
    writeJob(oldJob, {
      kind: "promote", source: "stg.example.test", target: "live.example.test",
      state: "done", swap: "done", prevRoot: expired, createdAt: "2026-08-01T09:00:00Z",
    });
    const stale = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(oldJob, stale, stale);
    writeJob(join(jobsDir, "20260916T090000Z-ddeeff"), {
      kind: "promote", source: "stg.example.test", target: "live.example.test",
      state: "done", swap: "done", prevRoot: recent, createdAt: "2026-09-16T09:00:00Z",
    });

    const paths = { jobsDir, lockDir: join(root, "locks") } as unknown as StagerActionPaths;
    expect(dropExpiredPromoteRoots(paths)).toBe(1);
    expect(() => statSync(expired)).toThrow();
    expect(statSync(recent).isDirectory()).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only a path this addon put there is ever removed", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-promote-"));
  const jobsDir = join(root, "jobs");
  const notOurs = join(root, "htdocs", "live.example.test");
  try {
    mkdirSync(notOurs, { recursive: true });
    const dir = join(jobsDir, "20260801T090000Z-aabbcc");
    writeJob(dir, {
      kind: "promote", source: "stg.example.test", target: "live.example.test",
      state: "done", swap: "done", prevRoot: notOurs, createdAt: "2026-08-01T09:00:00Z",
    });
    const stale = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(dir, stale, stale);

    expect(dropExpiredPromoteRoots({ jobsDir, lockDir: join(root, "locks") } as unknown as StagerActionPaths)).toBe(0);
    expect(statSync(notOurs).isDirectory()).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("notes what became of the live database, listed in CloudPanel or not", () => {
  const notes = (siteType: string, dbBackup: string) => {
    const ctx = { siteType, dbBackup, source: "stg.example.test", target: "live.example.test", notes: [] as string[] };
    noteDatabase(ctx as unknown as Parameters<typeof noteDatabase>[0]);
    return ctx.notes.join();
  };
  expect(notes("php", "/dump.sql.gz")).toContain("The live database was not changed");
  expect(notes("php", "")).toContain("none was dumped");
  expect(notes("php", "")).not.toContain("not changed");
  expect(notes("static", "")).toBe("");
});

function mockClone(overrides: Partial<JobView> = {}): JobView {
  return {
    id: "20260916T090000Z-a1b2c3",
    kind: "clone",
    source: "live.example.test",
    target: "stg.example.test",
    port: 0,
    state: "done",
    step: "",
    error: "",
    panelSite: true,
    sourcePanelSite: true,
    createdAt: "2026-09-16T09:00:00Z",
    startedAt: "2026-09-16T09:00:01Z",
    finishedAt: "2026-09-16T09:05:00Z",
    result: {
      siteType: "php", siteUser: "stg", phpVersion: "8.3", vhostTemplate: "WordPress",
      vhostCarried: true, database: null, instatic: null, notes: [],
    },
    ...overrides,
  };
}

function promoteRequest(body: Record<string, unknown>): Request {
  return new Request("https://panel.example.test:8443/addons/stager/api/promotions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://panel.example.test:8443",
      Host: "panel.example.test:8443",
      Cookie: "clp_addons_csrf=token",
      "x-clp-addons-csrf": "token",
    },
    body: JSON.stringify(body),
  });
}

describe("the promote route", () => {
  const admin = { user: "admin", roles: ["ROLE_ADMIN"] };
  const callPromote = (req: Request, path: string) => handle(req, path, undefined, undefined, admin);

  it("promotes only a finished clone, and reads it backwards", async () => {
    const started: Array<[string, string]> = [];
    const original = { getJob: stagerService.getJob, startPromote: stagerService.startPromote };
    stagerService.getJob = async () => ({ ok: true, data: { job: mockClone(), log: "" } });
    stagerService.startPromote = async (source: string, target: string) => {
      started.push([source, target]);
      return { ok: true, data: { job: "20260916T100000Z-ffeedd" } };
    };
    try {
      const res = await callPromote(promoteRequest({ job: "20260916T090000Z-a1b2c3" }), "/api/promotions");
      expect(res.status).toBe(200);
      // The clone ran live -> staging; the promote runs staging -> live.
      expect(started).toEqual([["stg.example.test", "live.example.test"]]);
    } finally {
      Object.assign(stagerService, original);
    }
  });

  it("refuses an unfinished clone, a promote, and a record with no result", async () => {
    const original = { getJob: stagerService.getJob, startPromote: stagerService.startPromote };
    let calls = 0;
    stagerService.startPromote = async () => { calls++; return { ok: true, data: { job: "x" } }; };
    try {
      for (const [job, expected] of [
        [mockClone({ state: "running" }), "Only a finished clone"],
        [mockClone({ kind: "promote" }), "itself a promote"],
        [mockClone({ result: null }), "recorded no result"],
        [mockClone({ panelSite: false }), "stg.example.test has been deleted"],
        [mockClone({ sourcePanelSite: false }), "no live site to promote onto"],
        [mockClone({ panelSite: null }), "could not be read"],
        [mockClone({ sourcePanelSite: undefined }), "could not be read"],
      ] as Array<[JobView, string]>) {
        stagerService.getJob = async () => ({ ok: true, data: { job, log: "" } });
        const res = await callPromote(promoteRequest({ job: job.id }), "/api/promotions");
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toContain(expected);
      }
      expect(calls).toBe(0);
    } finally {
      Object.assign(stagerService, original);
    }
  });

  it("refuses credentials for a site that has no second application to sign in to", async () => {
    const original = { getJob: stagerService.getJob, startPromote: stagerService.startPromote };
    let calls = 0;
    stagerService.getJob = async () => ({ ok: true, data: { job: mockClone(), log: "" } });
    stagerService.startPromote = async () => { calls++; return { ok: true, data: { job: "x" } }; };
    try {
      const res = await callPromote(
        promoteRequest({ job: "20260916T090000Z-a1b2c3", instaticEmail: "a@example.test" }),
        "/api/promotions",
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("not an Instatic site");
      expect(calls).toBe(0);
    } finally {
      Object.assign(stagerService, original);
    }
  });

  it("requires both instances' credentials for an Instatic promote", async () => {
    const original = { getJob: stagerService.getJob, startPromote: stagerService.startPromote };
    const instaticClone = mockClone({
      result: {
        siteType: "reverse-proxy", siteUser: "stg", phpVersion: "", vhostTemplate: "Generic",
        vhostCarried: true, database: null,
        instatic: { port: 39001, tag: "1.2.3", email: "admin@stg.example.test", password: "" }, notes: [],
      },
    });
    stagerService.getJob = async () => ({ ok: true, data: { job: instaticClone, log: "" } });
    let calls = 0;
    stagerService.startPromote = async () => { calls++; return { ok: true, data: { job: "x" } }; };
    try {
      const res = await callPromote(
        promoteRequest({
          job: instaticClone.id, instaticEmail: "a@example.test", instaticPassword: "pw",
        }),
        "/api/promotions",
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("live instance's admin email");
      expect(calls).toBe(0);

      // A newline in a password would arrive at the action binary as a shorter one.
      const newline = await callPromote(
        promoteRequest({
          job: instaticClone.id, instaticEmail: "a@example.test", instaticPassword: "pw\nmore",
          liveEmail: "b@example.test", livePassword: "pw",
        }),
        "/api/promotions",
      );
      expect(newline.status).toBe(400);
      expect(((await newline.json()) as { error: string }).error).toContain("control character");
      expect(calls).toBe(0);
    } finally {
      Object.assign(stagerService, original);
    }
  });

  it("sends /promote without a clone to the list", async () => {
    const res = await callPromote(new Request("https://panel.example.test:8443/addons/stager/promote"), "/promote");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/addons/stager/");
  });

  it("refuses a mutation with no CSRF token", async () => {
    const req = new Request("https://panel.example.test:8443/addons/stager/api/promotions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://panel.example.test:8443", Host: "panel.example.test:8443" },
      body: JSON.stringify({ job: "20260916T090000Z-a1b2c3" }),
    });
    const res = await callPromote(req, "/api/promotions");
    expect(res.status).toBe(403);
  });
});

describe("the promote pages", () => {
  const withDatabase = mockClone({ result: {
    ...mockClone().result as JobResult, database: { source: "live", name: "stg", user: "stg", password: "" },
  } });

  it("says the live database is not changed once, and has the live hostname typed", () => {
    const html = promoteView(withDatabase);
    expect(html).toContain("Its database is not changed.");
    expect(html).not.toContain("SQLite");
    expect(html.split("Its database, ").length).toBe(2);
    expect(html).toContain("Staging's database, with any content edited there, and its uploads.");
    expect(html).toContain("a dump of the live database if CloudPanel lists one");
    expect(html).toContain('data-live="live.example.test"');
    expect(html).toContain("wp-content/uploads");
    // No credential fields for a site with no second application to sign in to.
    expect(html).not.toContain("promote-src-password");
  });

  it("asks for both accounts when the clone was an Instatic one", () => {
    const html = promoteView(mockClone({
      result: {
        siteType: "reverse-proxy", siteUser: "stg", phpVersion: "", vhostTemplate: "Generic",
        vhostCarried: true, database: null,
        instatic: { port: 39001, tag: "1.2.3", email: "admin@stg.example.test", password: "" }, notes: [],
      },
    }));
    expect(html).toContain("promote-src-password");
    expect(html).toContain("promote-dst-password");
    expect(html).toContain("Publish the live site once in its Instatic admin");
    expect(html).toContain("<strong>All content on live.example.test, including anything added since this clone.</strong>");
    expect(html).toContain('data-warning="All content on live.example.test is replaced, including anything added since this clone."');
    expect(html).not.toContain("database");
    expect(html).toContain("Plugins and integration secrets added on staging. Add them to the live site too.");
    expect(html).toContain("passwords and authentication codes are used once");
  });

  it("promises no dump, and no untouched database, for a PHP site without one in CloudPanel", () => {
    const html = promoteView(mockClone());
    expect(html).toContain("any SQLite database in them");
    expect(html).toContain("files are replaced, with any SQLite database in them.");
    expect(html).toContain("a dump of the live database if CloudPanel lists one");
    expect(html).not.toContain("Its database");
    expect(html).not.toContain("Its database is not changed.");
    expect(siteStagingView("stg.example.test", [mockClone()], true)).toContain("any SQLite database in them");
    expect(siteStagingView("stg.example.test", [withDatabase], true)).not.toContain("SQLite");
  });

  it("names no database for a static site", () => {
    const html = promoteView(mockClone({ result: { ...mockClone().result as JobResult, siteType: "static", phpVersion: "" } }));
    expect(html).toContain("live.example.test's files");
    expect(html).not.toContain("database");
  });

  it("offers Promote only on finished clones whose two sites are still there", () => {
    const html = jobsView([
      mockClone(),
      mockClone({ id: "20260916T090000Z-b2c3d4", target: "wip.example.test", state: "running" }),
      mockClone({ id: "20260916T090000Z-c3d4e5", target: "old.example.test", kind: "promote" }),
      mockClone({ id: "20260916T090000Z-d4e5f6", target: "gone.example.test", panelSite: false }),
      mockClone({ id: "20260916T090000Z-e5f6a7", target: "orphan.example.test", sourcePanelSite: false }),
    ]);
    expect(html).toContain("promote?job=20260916T090000Z-a1b2c3");
    for (const id of ["b2c3d4", "c3d4e5", "d4e5f6", "e5f6a7"]) expect(html).not.toContain(`promote?job=20260916T090000Z-${id}`);
    expect(html.match(/>Deleted</g)?.length).toBe(1);
  });

  it("shows a staging site's last promote, which runs from the staging site", () => {
    const html = siteStagingView("stg.example.test", [
      mockClone(),
      mockClone({ id: "20260917T090000Z-a1b2c3", kind: "promote", source: "stg.example.test", target: "live.example.test",
        createdAt: "2026-09-17T09:00:00Z" }),
    ], true);
    expect(html).toContain("Last promoted</a> 2026-09-17 09:00 UTC");
    expect(html).toContain("Promote to live.example.test");
    expect(html).not.toContain("No staging sites");
  });

  it("does not offer Promote on the tab of a staging site whose live site is gone", () => {
    const html = siteStagingView("stg.example.test", [mockClone({ sourcePanelSite: false })], true);
    expect(html).toContain("no live site to promote onto");
    expect(html).not.toContain("promote?job=");
  });
});
