import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
  closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, openSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSnapshot, parseInstaticAction, pruneSnapshots, sqliteBackup, validateInstaticDomain } from "../addons/instatic/action";
import { dashboardView, jobView, newInstanceView, pendingCreations } from "../addons/instatic/app/views";
import type { InstanceView, InstaticJobView } from "../addons/instatic/app/service";
import { isNewerThan } from "../addons/instatic/app/tags";
import { ActionFailure } from "../lib/action";
import { normalizeIdentityHostname } from "../lib/panel-identity";
import { validateFlag, validatePort, validateTag } from "../lib/validate";

function failureMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ActionFailure) return error.message;
    throw error;
  }
  throw new Error("expected an ActionFailure");
}

test("the Instatic action parser preserves the wrapper's ignored TLS option", () => {
  expect(parseInstaticAction(["list", "--tls", "maybe"]).verb).toBe("list");
  expect(failureMessage(() => parseInstaticAction(["list", "--domain", "x.example.com"]))).toBe("list takes no arguments");
  expect(failureMessage(() => parseInstaticAction(["list", "--tls"]))).toBe("--tls needs a value");
  expect(failureMessage(() => parseInstaticAction(["unknown"]))).toBe("unknown verb: 'unknown'");
});

test("the shared action validators retain the reserved-input contract", () => {
  expect(normalizeIdentityHostname("Panel.Example.Test.")).toBe("panel.example.test");
  expect(normalizeIdentityHostname("*.panel.example.test")).toBe("*.panel.example.test");
  expect(normalizeIdentityHostname("bad..example.test")).toBeNull();
  expect(validatePort("39000")).toBe(39000);
  expect(failureMessage(() => validatePort("40000"))).toContain("outside reserved range");
  expect(failureMessage(() => validatePort("39000\n"))).toContain("must be an integer");
  expect(validateTag("0.0.18")).toBe("0.0.18");
  expect(failureMessage(() => validateTag("latest"))).toContain("exact version");
  expect(failureMessage(() => validateTag("0.0.18\n"))).toContain("exact version");
  expect(validateFlag("yes", "tls")).toBe("yes");
  expect(failureMessage(() => validateFlag("true", "tls"))).toContain("takes yes or no");
});

test("domain validation is routed through the shared identity guard", () => {
  expect(failureMessage(() => validateInstaticDomain("not a hostname", "/no/such/identity"))).toBe("invalid domain: 'not a hostname'");
  expect(failureMessage(() => validateInstaticDomain("valid.example.com\n", "/no/such/identity"))).toBe("invalid domain: 'valid.example.com\n'");
  expect(failureMessage(() => validateInstaticDomain("valid.example.com", "/no/such/identity"))).toBe("the CloudPanel panel identity is missing or malformed");
});

test("action stdout is one JSON object and strips control characters from strings", () => {
  const script = [
    'import { emitActionOk } from "./lib/action.ts";',
    'emitActionOk({ text: "before\\u001bafter\\u0007\\nnext" });',
  ].join(" ");
  const stdout = execFileSync(process.execPath, ["-e", script], {
    cwd: join(import.meta.dir, ".."),
    encoding: "utf8",
  });
  expect(stdout.endsWith("\n")).toBe(true);
  expect(stdout.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(stdout)).toEqual({ ok: true, data: { text: "beforeafter\nnext" } });
});

test("makeSnapshot archives non-SQLite regular data files", () => {
  const root = mkdtempSync(join(tmpdir(), "instatic-snapshot-test-"));
  try {
    const instance = join(root, "instance");
    const data = join(instance, "data");
    const archive = join(root, "snapshot.tar.gz");
    const restored = join(root, "restored");
    const file = join(data, "notes.txt");
    const mtime = new Date("2020-01-02T03:04:05.000Z");
    mkdirSync(data, { recursive: true });
    writeFileSync(file, "plain data\n");
    utimesSync(file, mtime, mtime);

    expect(makeSnapshot(instance, archive)).toBe(true);

    mkdirSync(restored);
    execFileSync("tar", ["-xzf", archive, "-C", restored]);
    const restoredFile = join(restored, "data", "notes.txt");
    expect(readFileSync(restoredFile, "utf8")).toBe("plain data\n");
    expect(statSync(restoredFile).mtimeMs).toBeCloseTo(mtime.getTime(), -2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a SQLite backup refuses a database it reached through a link", () => {
  const root = mkdtempSync(join(tmpdir(), "instatic-sqlite-link-"));
  try {
    const data = join(root, "data");
    mkdirSync(data);
    mkdirSync(join(root, "elsewhere"));
    for (const file of [join(data, "instatic.db"), join(root, "elsewhere", "panel.db")]) {
      const db = new Database(file);
      db.run("CREATE TABLE t (x)");
      db.close();
    }
    // As if the name had been swapped for a link after it was checked.
    symlinkSync(join(root, "elsewhere", "panel.db"), join(data, "swapped.db"));
    const dir = openSync(data, "r");
    try {
      expect(sqliteBackup(join(data, "swapped.db"), join(root, "out.db"), { dir, name: "instatic.db" })).toBe(false);
      expect(existsSync(join(root, "out.db"))).toBe(false);
      expect(sqliteBackup(join(data, "instatic.db"), join(root, "out.db"), { dir, name: "instatic.db" })).toBe(true);
    } finally {
      closeSync(dir);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("makeSnapshot does not dereference symlinks or archive symlinked host files", () => {
  const root = mkdtempSync(join(tmpdir(), "instatic-snapshot-symlink-test-"));
  try {
    const secretFile = join(root, "host-secret.txt");
    writeFileSync(secretFile, "SUPER_SECRET_CONTENT\n");

    const instance = join(root, "instance");
    const data = join(instance, "data");
    const uploads = join(instance, "uploads");
    const archive = join(root, "snapshot.tar.gz");
    const restored = join(root, "restored");

    mkdirSync(data, { recursive: true });
    mkdirSync(uploads, { recursive: true });

    // 1. Regular file in data
    writeFileSync(join(data, "normal.txt"), "normal content\n");

    // 2. Symlink in data pointing to host secret
    symlinkSync(secretFile, join(data, "leak-secret.txt"));

    // 3. Symlink in uploads pointing to host secret
    symlinkSync(secretFile, join(uploads, "upload-leak.txt"));

    // 4. Symlink env file pointing to host secret
    symlinkSync(secretFile, join(instance, "instatic.env"));

    expect(makeSnapshot(instance, archive)).toBe(true);

    mkdirSync(restored);
    execFileSync("tar", ["-xzf", archive, "-C", restored]);

    // Data should contain normal.txt
    expect(readFileSync(join(restored, "data", "normal.txt"), "utf8")).toBe("normal content\n");

    // Symlinks in data should not be archived
    expect(existsSync(join(restored, "data", "leak-secret.txt"))).toBe(false);

    // Symlink instatic.env should not be archived
    expect(existsSync(join(restored, "instatic.env"))).toBe(false);

    // In uploads, if tar extracted anything for upload-leak.txt, it must NOT be a dereferenced regular file
    const restoredUploadLeak = join(restored, "uploads", "upload-leak.txt");
    if (existsSync(restoredUploadLeak)) {
      const stat = lstatSync(restoredUploadLeak);
      expect(stat.isSymbolicLink()).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Auto-update is off by default because Instatic is pre-1.0, and that is only
// a defensible policy if the dashboard says when a release happened. It did
// not: the registry listing was fetched for the New Site page only, and the
// update dialog was a free-text box, so learning about 0.0.19 meant going to
// look at ghcr.io.
describe("version awareness", () => {
  for (const [newer, older, expected] of [
    ["0.0.19", "0.0.18", true],
    ["0.0.18", "0.0.9", true],
    ["1.0.0", "0.9.9", true],
    ["0.0.18", "0.0.18", false],
    ["0.0.9", "0.0.18", false],
    // A tag that is not a version can never be behind one.
    ["latest", "0.0.18", false],
  ] as const) {
    test(`${newer} is ${expected ? "" : "not "}newer than ${older}`, () => {
      expect(isNewerThan(newer, older)).toBe(expected);
    });
  }

  const instance = (tag: string): InstanceView => ({
    domain: "demo.example.com", port: 39000, tag, container: "instatic-demo.example.com",
    siteUser: "addon-demoexam-abc123", createdAt: "2026-01-01T00:00:00Z", state: "running",
  });
  const live = (latest: string) => ({ tags: [latest], source: "registry" as const, latest });

  test("an out-of-date instance is badged, counted and offered Update", () => {
    const html = dashboardView([instance("0.0.17")], live("0.0.18"));
    expect(html).toInclude('update available: </span><span class="badge tone-warn">0.0.18</span>');
    expect(html).toInclude("1 update available");
    expect(html).toInclude("askUpdate(");
  });

  test("a current instance is not, and has no Update to offer", () => {
    const html = dashboardView([instance("0.0.18")], live("0.0.18"));
    expect(html).not.toInclude("available");
    expect(html).not.toInclude("askUpdate(");
  });

  test("a site off the mail network says on its row what gives it mail", () => {
    const site = { ...instance("0.0.17"), mail: false };
    expect(dashboardView([site], live("0.0.18"))).toInclude("can't send mail until updated");
    expect(dashboardView([site], live("0.0.17"))).toInclude("can't send mail until recreated");
    expect(dashboardView([{ ...site, mail: true }], live("0.0.18"))).not.toInclude("Can't send mail");
    expect(dashboardView([{ ...site, panelSite: false }], live("0.0.18"))).not.toInclude("Can't send mail");
    // Without an answer from Docker nothing is known about its mail.
    expect(dashboardView([{ ...site, state: "absent" }], live("0.0.18"))).not.toInclude("Can't send mail");
  });

  // The offline list is one hardcoded version. Badging against it would invent
  // updates that do not exist, and claim an instance is behind a version that
  // may long since have been superseded.
  test("the offline fallback never claims an update", () => {
    const html = dashboardView([instance("0.0.17")], { tags: ["0.0.18"], source: "fallback", latest: null });
    expect(html).not.toInclude("update available: ");
    expect(html).toInclude("Can't reach ghcr.io");
    expect(html).not.toInclude("askUpdate(");
    expect(html).not.toInclude("(latest)");
    expect(newInstanceView({ tags: ["0.0.18"], source: "fallback", latest: null })).not.toInclude("(latest)");
  });

  test("an instance whose CloudPanel site is gone offers only Logs and Delete, and says it is deleted", () => {
    const html = dashboardView([{ ...instance("0.0.17"), panelSite: false }], live("0.0.18"));
    // In its row, and in the window that opens.
    expect(html.match(/>Deleted</g)?.length).toBe(2);
    expect(html).toInclude("showLogs(");
    expect(html).toInclude("askDelete(");
    for (const verb of ["askStop(", "','restart')", "takeSnapshot(", "','recreate')", "askUpdate("]) expect(html).not.toInclude(verb);
  });

  test("creations still under way, or failed with nothing to show, sit at the top", () => {
    const job = (domain: string, state: InstaticJobView["state"], createdAt = "2026-09-10T09:30:00Z"): InstaticJobView => ({
      id: `20260910T093000Z-${domain.length}${state}`.slice(0, 22), domain, port: 39001, tag: "0.0.18", tls: false, state, step: "pulling", createdAt,
    });
    const pending = pendingCreations([
      job("new.example.com", "running"),
      job("broken.example.com", "failed"),
      job("demo.example.com", "failed"),
      job("done.example.com", "done"),
      job("retry.example.com", "failed", "2026-09-09T09:30:00Z"),
      job("retry.example.com", "running", "2026-09-10T10:30:00Z"),
    ], [instance("0.0.18")]);
    expect(pending.map((j) => `${j.domain} ${j.state}`)).toEqual([
      "retry.example.com running", "new.example.com running", "broken.example.com failed",
    ]);
    const html = dashboardView([instance("0.0.18")], live("0.0.18"), [job("new.example.com", "running")]);
    expect(html.indexOf("new.example.com")).toBeLessThan(html.indexOf("demo.example.com"));
    // Only the site that is up says Running, in its row and in its window.
    expect(html).toInclude(">Creating<");
    expect(html.match(/>Running</g)?.length).toBe(2);
    expect(dashboardView([], live("0.0.18"), [job("broken.example.com", "failed")])).toInclude(">Creation failed<");
  });

  test("puts the step or reason on the state's line in short words, and its log in the window", () => {
    const job = (domain: string, over: Partial<InstaticJobView>): InstaticJobView => ({
      id: `job-${domain}`, domain, port: 39_010, tag: "0.0.19", tls: true, state: "running",
      step: "", createdAt: "2026-07-24T10:00:00Z", ...over,
    });
    const html = dashboardView([instance("0.0.18")], live("0.0.18"), [
      job("new.example.com", { step: "pulling ghcr.io/corebunch/instatic:0.0.19" }),
      job("next.example.com", { step: "starting instatic-next.example.com on 127.0.0.1:39011" }),
      job("broken.example.com", { state: "failed", error: "health check failed for broken.example.com" }),
      job("demo.example.com", { id: "u", kind: "update", state: "failed" }),
      job("demo.example.com", { id: "s", kind: "snapshot", state: "failed", createdAt: "2026-07-24T11:00:00Z" }),
    ]);
    // A creation has only its log, so its row opens that.
    expect(html).toMatch(/<a class="line-open" href="[^"]+job-new\.example\.com">new\.example\.com<\/a>/);
    expect(html).toInclude(">Creating</span>: downloading 0.0.19</td>");
    expect(html).toInclude(">Creating</span>: starting the site</td>");
    expect(html).toInclude(">Creation failed</span>: health check failed</td>");
    expect(html).toInclude('<span class="badge tone-bad">snapshot failed</span>, <span class="badge tone-bad">update to 0.0.19 failed</span>');
    expect(html).toMatch(/<div class="alert"><a [^>]+jobs\/s"[^>]*>Snapshot failed<\/a><\/div><div class="alert"><a [^>]+jobs\/u"[^>]*>Update to 0\.0\.19 failed</);
  });
});

// make_snapshot used to prune its own output directory to the five newest
// archives. Correct for an instance's snapshots/ directory, which exists to
// roll back the update that just happened. Wrong for the pre-delete archive,
// which goes to /var/backups/clp-addons/<addon>: that directory holds one
// archive per deleted instance, each the last copy of data whose CloudPanel
// site is already gone. So deleting six or more instances in one run
// destroyed archives it had written itself earlier in that run.
test("archiving an instance is not a rolling window", () => {
  const dir = mkdtempSync(`${tmpdir()}/clp-addons-archive-`);
  try {
    const inst = `${dir}/instance`;
    mkdirSync(`${inst}/data`, { recursive: true });
    mkdirSync(`${inst}/uploads`, { recursive: true });
    // A real SQLite file, so the native backup branch is exercised.
    const db = new Database(`${inst}/data/instatic.db`);
    db.run("create table t(x); insert into t values(1);");
    db.close();
    writeFileSync(`${inst}/instatic.env`, "INSTATIC_SECRET_KEY=deadbeef\n");

    const backups = `${dir}/backups`;
    mkdirSync(backups, { recursive: true });
    // Six deletions: one archive each, into the one shared directory.
    for (let i = 1; i <= 6; i++) {
      expect(makeSnapshot(inst, `${backups}/site${i}.example.com-deleted-2020010${i}.tar.gz`)).toBe(true);
    }
    const kept = readdirSync(backups).sort();
    expect(kept).toHaveLength(6);
    expect(kept).toContain("site1.example.com-deleted-20200101.tar.gz");

    // A failed publication leaves no temporary archive behind in the output directory.
    const blockedOut = `${backups}/already-a-dir.tar.gz`;
    mkdirSync(blockedOut);
    expect(makeSnapshot(inst, blockedOut)).toBe(false);
    expect(readdirSync(backups).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    rmSync(blockedOut, { recursive: true, force: true });

    // The rolling window itself still has to work, or update would fill the
    // root filesystem with pre-update snapshots instead.
    const rolling = `${dir}/snapshots`;
    mkdirSync(rolling, { recursive: true });
    for (let i = 1; i <= 7; i++) writeFileSync(`${rolling}/pre-update-0.0.${i}-2020010${i}.tar.gz`, "x");
    pruneSnapshots(rolling);
    expect(readdirSync(rolling)).toHaveLength(5);
    // An update keeps its snapshot as a directory, which counts like any other.
    const newest = `${rolling}/pre-update-0.0.8-20200108`;
    mkdirSync(`${newest}/uploads`, { recursive: true });
    for (let i = 1; i <= 3; i++) {
      const old = `${rolling}/pre-migration-0.0.${i}-2019010${i}`;
      mkdirSync(`${old}/uploads`, { recursive: true });
      utimesSync(old, new Date(0), new Date(0));
    }
    pruneSnapshots(rolling);
    expect(readdirSync(rolling)).toHaveLength(5);
    expect(readdirSync(rolling)).toContain("pre-update-0.0.8-20200108");
    expect(readdirSync(rolling).filter((name) => name.startsWith("pre-migration"))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("the TLS certificate option", () => {
  test("the New Site page offers it", () => {
    const html = newInstanceView({ tags: ["0.0.18"], source: "registry", latest: "0.0.18" });
    expect(html).toInclude('<input type="checkbox" id="tls"');
    expect(html).toInclude("Request a Let's Encrypt certificate");
    // An uppercase hostname is lowercased, not refused by a pattern before that.
    expect(html).not.toInclude("pattern=");
    expect(html).toInclude("toLowerCase()");
  });

  const created = (extra: Partial<InstaticJobView>): InstaticJobView => ({
    id: "20260910T093000Z-abcdef", domain: "pages.example.com", port: 39001, tag: "0.0.18", tls: true,
    state: "done", step: "", createdAt: "2026-09-10T09:30:00Z", ...extra,
  });

  test("a failed certificate request is a warning, not a requested certificate", () => {
    const html = jobView(created({ certificate: "failed" }), "");
    expect(html).toInclude('No certificate yet. Point DNS at this server, then issue one under <a href="/site/pages.example.com/certificates">SSL/TLS</a>.');
    expect(html).not.toInclude("certificate requested");
    expect(jobView(created({ certificate: "issued" }), "")).toInclude("Encrypt certificate issued");
  });

  test("a record from before the outcome was kept keeps the old wording", () => {
    const html = jobView(created({}), "");
    expect(html).toInclude('href="/addons/instatic/" data-list-back=');
    expect(html).toInclude("Encrypt certificate requested");
    expect(html).not.toInclude("No certificate yet");
  });

  test("the flag validator takes yes and no and nothing else", () => {
    expect(() => validateFlag("yes", "test")).not.toThrow();
    expect(() => validateFlag("no", "test")).not.toThrow();
    for (const bad of ["maybe", "true", ""]) {
      expect(() => validateFlag(bad, "test"), bad).toThrow();
    }
  });
});

