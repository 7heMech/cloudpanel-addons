import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAccessPolicy } from "../lib/delegated-access";
import { runGitAction } from "../addons/git/action";
import { handle as gitHandle } from "../addons/git/app/index";
import { siteView as gitSiteView } from "../addons/git/app/views";
import { executeMaintenanceAction } from "../addons/maintenance/action";
import { handle as maintenanceHandle } from "../addons/maintenance/app/index";
import { runInstaticAction } from "../addons/instatic/action";
import { handle as instaticHandle } from "../addons/instatic/app/index";
import { runStagerAction } from "../addons/stager/action";
import { handle as stagerHandle } from "../addons/stager/app/index";
import { appRequest } from "./app-request";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(`${tmpdir()}/${prefix}`);
  dirs.push(dir);
  return dir;
}

const uid = () => (typeof process.getuid === "function" ? process.getuid() : 0);

function makePanelDb(dir: string): string {
  const dbPath = join(dir, "panel.sqlite");
  const db = new Database(dbPath);
  db.run(`
    CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER);
    CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, root_directory TEXT, application TEXT);
    CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER);
  `);
  db.run("INSERT INTO user VALUES (1, 'admin', 'ROLE_ADMIN', 1)");
  db.run("INSERT INTO user VALUES (2, 'claire', 'ROLE_SITE_MANAGER', 1)");
  db.run("INSERT INTO user VALUES (3, 'bob', 'ROLE_USER', 1)");
  db.run("INSERT INTO site VALUES (10, 'alpha.example.com', 'php', 'alpha', '/home/alpha/htdocs/alpha.example.com', 'WordPress')");
  db.run("INSERT INTO site VALUES (11, 'beta.example.com', 'php', 'beta', '/home/beta/htdocs/beta.example.com', 'WordPress')");
  db.run("INSERT INTO user_sites VALUES (3, 10)");
  db.close();
  return dbPath;
}

async function captureJson(run: () => Promise<number>): Promise<{ code: number; body: any }> {
  let out = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await run();
    return { code, body: JSON.parse(out.trim()) };
  } finally {
    process.stdout.write = orig;
  }
}

describe("Git Deploy delegated access", () => {
  test("Read strips webhook token, filters domains for ROLE_USER, and blocks writes and unowned sites", async () => {
    const dir = tempDir("git-delegated-");
    const dbPath = makePanelDb(dir);
    const accessFile = join(dir, "manager/access.json");
    const dataDir = join(dir, "git");
    const sitesDir = join(dataDir, "sites");
    const jobsDir = join(dataDir, "jobs");
    const homeDir = join(dir, "home");
    mkdirSync(sitesDir, { recursive: true });
    mkdirSync(jobsDir, { recursive: true });
    mkdirSync(join(homeDir, "alpha/htdocs/alpha.example.com"), { recursive: true });
    mkdirSync(join(homeDir, "beta/htdocs/beta.example.com"), { recursive: true });

    const secretToken = "A".repeat(43);
    writeFileSync(join(sitesDir, "alpha.example.com.json"), JSON.stringify({
      domain: "alpha.example.com", remote: "https://github.com/org/alpha.git", branch: "main",
      directory: "", postDeploy: "", updatedAt: "2026-09-10T00:00:00Z",
      webhook: { token: secretToken, lastDeliveryAt: "2026-09-10T01:00:00Z", lastDelivery: "started a deployment", lastDeliveryJob: "" },
    }));
    writeFileSync(join(sitesDir, "beta.example.com.json"), JSON.stringify({
      domain: "beta.example.com", remote: "https://github.com/org/beta.git", branch: "main",
      directory: "", postDeploy: "", updatedAt: "2026-09-10T00:00:00Z", webhook: null,
    }));

    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: { dns: "off", git: "write", maintenance: "off", instatic: "write", stager: "off" },
        ROLE_USER: { dns: "off", git: "read", maintenance: "off", instatic: "off", stager: "off" },
      },
      users: {},
    }, { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });

    const opts = {
      rootUid: 0,
      accessRootUid: uid(),
      domainValidator: (v: string) => v.toLowerCase(),
      paths: {
        dataDir, sitesDir, jobsDir, lockDir: join(dir, "lock"), panelDb: dbPath,
        panelIdentityFile: join(dir, "id"), homeDir, runuser: "/bin/true", accessFile,
      },
    };

    // bob (ROLE_USER, Read) sees only alpha in domains, gets redacted webhook token in status, and cannot view beta or deploy.
    const bobDomains = await captureJson(() => runGitAction(["domains", "--as-user=bob"], opts));
    expect(bobDomains.body).toEqual({ ok: true, data: { domains: ["alpha.example.com"] } });

    const bobStatus = await captureJson(() => runGitAction(["status", "--domain=alpha.example.com", "--as-user=bob"], opts));
    expect(bobStatus.body.ok).toBe(true);
    expect(bobStatus.body.data.site.config.webhook.token).toBe("");
    expect(bobStatus.body.data.site.config.webhook.lastDelivery).toBe("started a deployment");

    // Read-only UI renders no webhook URL or Deploy button.
    const readHtml = gitSiteView(bobStatus.body.data.site, "", { canWrite: false });
    expect(readHtml).not.toContain(secretToken);
    expect(readHtml).not.toContain("Deploy now");
    expect(readHtml).not.toContain("Rotate URL");

    const bobBeta = await captureJson(() => runGitAction(["status", "--domain=beta.example.com", "--as-user=bob"], opts));
    expect(bobBeta.code).toBe(1);
    expect(bobBeta.body.error).toContain("not one of yours");

    const bobDeploy = await captureJson(() => runGitAction(["deploy", "--domain=alpha.example.com", "--as-user=bob"], opts));
    expect(bobDeploy.code).toBe(1);
    expect(bobDeploy.body.error).toContain("access denied");

    // claire (ROLE_SITE_MANAGER, Write) sees webhook token and both sites.
    const claireStatus = await captureJson(() => runGitAction(["status", "--domain=alpha.example.com", "--as-user=claire"], opts));
    expect(claireStatus.body.data.site.config.webhook.token).toBe(secretToken);

    // HTTP handler gates fleet and mutations for non-admins / Read users.
    const fleetDenied = await gitHandle(new Request("https://panel.example/addons/git/"), "/", null, null, {
      user: "claire", roles: ["ROLE_SITE_MANAGER"], accessLevel: "write",
    });
    expect(fleetDenied.status).toBe(403);

    const readDeployDenied = await gitHandle(appRequest("/api/deployments", "POST", { domain: "alpha.example.com" }), "/api/deployments", null, null, {
      user: "bob", roles: ["ROLE_USER"], accessLevel: "read",
    });
    expect(readDeployDenied.status).toBe(403);
  });
});

describe("Maintenance Mode delegated access", () => {
  test("status includes globalEnabled without global bypasses, enforces site ownership and access.json, and blocks global routes", async () => {
    const dir = tempDir("maint-delegated-");
    const dbPath = makePanelDb(dir);
    const accessFile = join(dir, "manager/access.json");
    const dataDir = join(dir, "maint");
    mkdirSync(join(dataDir, "_global"), { recursive: true });
    writeFileSync(join(dataDir, "_global/on"), "");
    writeFileSync(join(dataDir, "_global/bypass_203.0.113.99"), "");

    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: { dns: "off", git: "write", maintenance: "write", instatic: "write", stager: "off" },
        ROLE_USER: { dns: "off", git: "off", maintenance: "read", instatic: "off", stager: "off" },
      },
      users: {},
    }, { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });

    const opts = {
      rootUid: 0,
      accessRootUid: uid(),
      emitReply: false,
      domainValidator: (v: string) => v.toLowerCase(),
      paths: {
        dataDir, lockDir: join(dir, "lock"), panelDb: dbPath, panelIdentityFile: join(dir, "id"),
        nginxVhostDir: join(dir, "vhosts"), nginxSettings: join(dir, "global_settings"),
        includePath: join(dir, "inc.conf"), accessFile,
      },
    };

    const bobStatus = await executeMaintenanceAction(["status", "--domain=alpha.example.com", "--as-user=bob"], opts) as Record<string, unknown>;
    expect(bobStatus.globalEnabled).toBe(true);
    expect(JSON.stringify(bobStatus)).not.toContain("203.0.113.99");

    await expect(executeMaintenanceAction(["status", "--domain=beta.example.com", "--as-user=bob"], opts))
      .rejects.toThrow(/not one of yours/);
    await expect(executeMaintenanceAction(["enable", "--domain=alpha.example.com", "--as-user=bob"], opts))
      .rejects.toThrow(/access denied/);
    await expect(executeMaintenanceAction(["global-status", "--as-user=claire"], opts))
      .rejects.toThrow(/takes no arguments/);

    // HTTP handler keeps fleet and global routes admin-only even for Site Managers with Site Write.
    const smAuth = { user: "claire", roles: ["ROLE_SITE_MANAGER"], accessLevel: "write" as const };
    expect((await maintenanceHandle(new Request("https://panel.example/addons/maintenance/"), "/", null, null, smAuth)).status).toBe(403);
    expect((await maintenanceHandle(appRequest("/api/global-toggle", "POST", { enabled: true }), "/api/global-toggle", null, null, smAuth)).status).toBe(403);
    expect((await maintenanceHandle(appRequest("/api/global-bypasses", "PUT", { ips: ["1.2.3.4"] }), "/api/global-bypasses", null, null, smAuth)).status).toBe(403);
    expect((await maintenanceHandle(appRequest("/api/default-template", "PUT", { html: "<h1>x</h1>" }), "/api/default-template", null, null, smAuth)).status).toBe(403);

    const readAuth = { user: "bob", roles: ["ROLE_USER"], accessLevel: "read" as const };
    expect((await maintenanceHandle(appRequest("/api/sites/alpha.example.com/toggle", "POST", { enabled: true }), "/api/sites/alpha.example.com/toggle", null, null, readAuth)).status).toBe(403);
  });
});

describe("Instatic CMS delegated access", () => {
  test("ROLE_USER sees only owned instances/jobs and cannot create even with Site Write", async () => {
    const dir = tempDir("instatic-delegated-");
    const dbPath = makePanelDb(dir);
    const accessFile = join(dir, "manager/access.json");
    const dataBaseDir = join(dir, "instatic");
    const jobsDir = join(dataBaseDir, "jobs");
    mkdirSync(join(dataBaseDir, "alpha.example.com"), { recursive: true });
    mkdirSync(join(dataBaseDir, "beta.example.com"), { recursive: true });
    mkdirSync(join(jobsDir, "20260910T090000Z-aaaaaa"), { recursive: true });
    mkdirSync(join(jobsDir, "20260910T090001Z-bbbbbb"), { recursive: true });
    writeFileSync(join(dataBaseDir, "alpha.example.com/meta.json"), JSON.stringify({ domain: "alpha.example.com", port: 39000, tag: "0.0.19", siteUser: "alpha", createdAt: "2026-09-10T00:00:00Z" }));
    writeFileSync(join(dataBaseDir, "beta.example.com/meta.json"), JSON.stringify({ domain: "beta.example.com", port: 39001, tag: "0.0.19", siteUser: "beta", createdAt: "2026-09-10T00:00:00Z" }));
    writeFileSync(join(jobsDir, "20260910T090000Z-aaaaaa/domain"), "alpha.example.com\n");
    writeFileSync(join(jobsDir, "20260910T090000Z-aaaaaa/state"), "done\n");
    writeFileSync(join(jobsDir, "20260910T090001Z-bbbbbb/domain"), "beta.example.com\n");
    writeFileSync(join(jobsDir, "20260910T090001Z-bbbbbb/state"), "done\n");

    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: { dns: "off", git: "write", maintenance: "off", instatic: "write", stager: "off" },
        ROLE_USER: { dns: "off", git: "off", maintenance: "off", instatic: "write", stager: "off" },
      },
      users: {},
    }, { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });

    const idFile = join(dir, "identity");
    writeFileSync(idFile, "panel.example.com\n");
    const opts = {
      rootUid: 0,
      accessRootUid: uid(),
      domainValidator: (v: string) => v.toLowerCase(),
      paths: {
        lockDir: join(dir, "lock"), dataBaseDir, backupDir: join(dir, "bak"), jobsDir,
        actionBinary: "/bin/true", panelDb: dbPath, clpctl: "/bin/true", panelIdentityFile: idFile,
        homeDir: join(dir, "home"), systemdDir: join(dir, "systemd"), accessFile,
      },
    };

    const bobList = await captureJson(() => runInstaticAction(["list", "--as-user=bob"], opts));
    expect(bobList.body.ok).toBe(true);
    expect(bobList.body.data.instances.map((i: any) => i.domain)).toEqual(["alpha.example.com"]);

    const bobJobs = await captureJson(() => runInstaticAction(["jobs", "--as-user=bob"], opts));
    expect(bobJobs.body.data.jobs.map((j: any) => j.domain)).toEqual(["alpha.example.com"]);

    const bobOtherJob = await captureJson(() => runInstaticAction(["job", "--job=20260910T090001Z-bbbbbb", "--as-user=bob"], opts));
    expect(bobOtherJob.code).toBe(1);
    expect(bobOtherJob.body.error).toContain("not one of yours");

    // ROLE_USER cannot create new Instatic sites even with Site Write!
    const bobCreate = await captureJson(() => runInstaticAction(
      ["create", "--domain=new.example.com", "--port=39005", "--tag=0.0.19", "--tls=no", "--as-user=bob"],
      opts,
    ));
    expect(bobCreate.code).toBe(1);
    expect(bobCreate.body.error).toContain("Site Manager");

    const userWriteAuth = { user: "bob", roles: ["ROLE_USER"], accessLevel: "write" as const };
    expect((await instaticHandle(new Request("https://panel.example/addons/instatic/new"), "/new", null, null, userWriteAuth)).status).toBe(403);
    expect((await instaticHandle(appRequest("/api/instances", "POST", { domain: "new.example.com", tag: "0.0.19" }), "/api/instances", null, null, userWriteAuth)).status).toBe(403);

    const readAuth = { user: "bob", roles: ["ROLE_USER"], accessLevel: "read" as const };
    expect((await instaticHandle(appRequest("/api/instances/alpha.example.com/restart", "POST", {}), "/api/instances/alpha.example.com/restart", null, null, readAuth)).status).toBe(403);
  });
});

describe("Stager delegated access (Site Manager only + password redaction)", () => {
  test("rejects ROLE_USER everywhere, redacts generated passwords on Read, and keeps fleet admin-only", async () => {
    const dir = tempDir("stager-delegated-");
    const dbPath = makePanelDb(dir);
    const accessFile = join(dir, "manager/access.json");
    const jobsDir = join(dir, "stager/jobs");
    const jobId = "20260910T090000Z-abc123";
    mkdirSync(join(jobsDir, jobId), { recursive: true });
    writeFileSync(join(jobsDir, jobId, "kind"), "clone\n");
    writeFileSync(join(jobsDir, jobId, "source"), "alpha.example.com\n");
    writeFileSync(join(jobsDir, jobId, "target"), "stg.alpha.example.com\n");
    writeFileSync(join(jobsDir, jobId, "state"), "done\n");
    writeFileSync(join(jobsDir, jobId, "result.json"), JSON.stringify({
      siteType: "php", siteUser: "stg_alpha", phpVersion: "8.2", vhostTemplate: "generic",
      vhostCarried: false, vhostCarriedBy: "stock",
      database: { source: "alpha_db", name: "stg_db", user: "stg_u", password: "SuperSecretDbPassword!" },
      instatic: { port: 39005, tag: "0.0.19", email: "admin@stg.alpha.example.com", password: "SuperSecretInstaticPassword!" },
      notes: [],
    }));

    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: { dns: "off", git: "write", maintenance: "off", instatic: "write", stager: "read" },
        ROLE_USER: { dns: "off", git: "off", maintenance: "off", instatic: "off", stager: "off" },
      },
      users: {},
    }, { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });

    const opts = {
      rootUid: 0,
      accessRootUid: uid(),
      paths: {
        lockDir: join(dir, "lock"), dataBaseDir: join(dir, "stager"), jobsDir, panelDb: dbPath,
        clpctl: "/bin/true", panelIdentityFile: join(dir, "id"), nginxVhostDir: join(dir, "vhosts"),
        instaticDataDir: join(dir, "instatic"), actionBinary: "/bin/true", tempDir: dir, accessFile,
      },
    };

    // ROLE_USER is always refused.
    const bobJobs = await captureJson(() => runStagerAction(["jobs", "--as-user=bob"], opts));
    expect(bobJobs.code).toBe(1);
    expect(bobJobs.body.error).toContain("Site Manager");

    // Site Manager with Read receives job metadata with generated DB and Instatic passwords stripped.
    const claireRead = await captureJson(() => runStagerAction(["job", `--job=${jobId}`, "--as-user=claire"], opts));
    expect(claireRead.body.ok).toBe(true);
    expect(claireRead.body.data.job.result.database.password).toBe("");
    expect(claireRead.body.data.job.result.instatic.password).toBe("");

    // Admin (no --as-user) keeps generated passwords.
    const adminRead = await captureJson(() => runStagerAction(["job", `--job=${jobId}`], opts));
    expect(adminRead.body.data.job.result.database.password).toBe("SuperSecretDbPassword!");
    expect(adminRead.body.data.job.result.instatic.password).toBe("SuperSecretInstaticPassword!");

    // Stager Site Write alone shows the database password but not the Instatic admin one.
    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: { dns: "off", git: "write", maintenance: "off", instatic: "off", stager: "write" },
        ROLE_USER: { dns: "off", git: "off", maintenance: "off", instatic: "off", stager: "off" },
      },
      users: {},
    }, { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });
    const claireWrite = await captureJson(() => runStagerAction(["job", `--job=${jobId}`, "--as-user=claire"], opts));
    expect(claireWrite.body.data.job.result.database.password).toBe("SuperSecretDbPassword!");
    expect(claireWrite.body.data.job.result.instatic.password).toBe("");

    // HTTP handler refuses ROLE_USER, refuses fleet for Site Manager, and blocks clone/promote on Read.
    expect((await stagerHandle(new Request("https://panel.example/addons/stager/?domain=alpha.example.com&embed=0"), "/", null, null, {
      user: "bob", roles: ["ROLE_USER"], accessLevel: "read",
    })).status).toBe(403);
    expect((await stagerHandle(new Request("https://panel.example/addons/stager/"), "/", null, null, {
      user: "claire", roles: ["ROLE_SITE_MANAGER"], accessLevel: "write",
    })).status).toBe(403);
    expect((await stagerHandle(new Request("https://panel.example/addons/stager/new"), "/new", null, null, {
      user: "claire", roles: ["ROLE_SITE_MANAGER"], accessLevel: "read",
    })).status).toBe(403);
  });
});

/** Stands in for the root action binary, so a service's call fails the way root would refuse it. */
async function withRefusingAction<T>(error: string, work: () => Promise<T>): Promise<T> {
  const dir = tempDir("refusing-action-");
  const bin = join(dir, "action");
  writeFileSync(bin, `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(JSON.stringify({ ok: false, error }))}\nexit 1\n`, { mode: 0o700 });
  const previous = process.env.CLP_ADDONS_ACTION_TEST_BIN;
  process.env.CLP_ADDONS_ACTION_TEST_BIN = bin;
  try {
    return await work();
  } finally {
    if (previous === undefined) delete process.env.CLP_ADDONS_ACTION_TEST_BIN;
    else process.env.CLP_ADDONS_ACTION_TEST_BIN = previous;
  }
}

describe("delegated review regressions", () => {
  test("Maintenance answers 403, not 404, when a User probes a site that does not exist", async () => {
    const readAuth = { user: "bob", roles: ["ROLE_USER"], accessLevel: "read" as const };
    await withRefusingAction("That site is not one of yours", async () => {
      const fragment = await maintenanceHandle(
        new Request("https://panel.example/addons/maintenance/fragment?domain=nosuch.example.com"), "/fragment", null, null, readAuth,
      );
      expect(fragment.status).toBe(403);
      const page = await maintenanceHandle(
        new Request("https://panel.example/addons/maintenance/?domain=nosuch.example.com&embed=0"), "/", null, null, readAuth,
      );
      expect(page.status).toBe(403);
    });
  });

  test("Instatic delete is refused for a User even with Site Write, at root and over HTTP", async () => {
    const dir = tempDir("instatic-delete-");
    const dbPath = makePanelDb(dir);
    const accessFile = join(dir, "manager/access.json");
    const dataBaseDir = join(dir, "instatic");
    mkdirSync(join(dataBaseDir, "alpha.example.com"), { recursive: true });
    writeFileSync(join(dataBaseDir, "alpha.example.com/meta.json"), JSON.stringify({ domain: "alpha.example.com", port: 39000, tag: "0.0.19", siteUser: "alpha" }));
    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: { dns: "off", git: "off", maintenance: "off", instatic: "write", stager: "off" },
        ROLE_USER: { dns: "off", git: "off", maintenance: "off", instatic: "write", stager: "off" },
      },
      users: {},
    }, { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });
    const opts = {
      rootUid: 0,
      accessRootUid: uid(),
      domainValidator: (v: string) => v.toLowerCase(),
      paths: {
        lockDir: join(dir, "lock"), dataBaseDir, backupDir: join(dir, "bak"), jobsDir: join(dataBaseDir, "jobs"),
        actionBinary: "/bin/true", panelDb: dbPath, clpctl: "/bin/true", panelIdentityFile: join(dir, "identity"),
        homeDir: join(dir, "home"), systemdDir: join(dir, "systemd"), accessFile,
      },
    };
    const bobDelete = await captureJson(() => runInstaticAction(
      ["delete", "--domain=alpha.example.com", "--confirm=alpha.example.com", "--as-user=bob"], opts,
    ));
    expect(bobDelete.code).toBe(1);
    expect(bobDelete.body.error).toContain("Site Manager");

    const userWriteAuth = { user: "bob", roles: ["ROLE_USER"], accessLevel: "write" as const };
    const http = await instaticHandle(
      appRequest("/api/instances/alpha.example.com/delete", "POST", {}), "/api/instances/alpha.example.com/delete", null, null, userWriteAuth,
    );
    expect(http.status).toBe(403);
    const { dashboardView } = await import("../addons/instatic/app/views");
    const instance = { domain: "alpha.example.com", port: 39000, tag: "0.0.19", state: "running", panelSite: true } as Parameters<typeof dashboardView>[0][number];
    expect(dashboardView([instance], undefined, [], { canWrite: true, canCreate: false })).not.toContain("askDelete(");
    expect(dashboardView([instance], undefined, [], { canWrite: true, canCreate: true })).toContain("askDelete(");
  });

  test("Stager refuses an Instatic clone without Instatic Site Write, fails closed on refusals, and keeps Back links on the site", async () => {
    const dir = tempDir("stager-instatic-");
    const dbPath = makePanelDb(dir);
    const db = new Database(dbPath);
    db.run("INSERT INTO site VALUES (12, 'cms.example.com', 'reverse-proxy', 'cms', '/home/cms/htdocs/cms.example.com', '')");
    db.close();
    const accessFile = join(dir, "manager/access.json");
    const lockFile = join(dir, "access.lock");
    const grant = (instatic: "read" | "write") => writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: { dns: "off", git: "off", maintenance: "off", instatic, stager: "write" },
        ROLE_USER: { dns: "off", git: "off", maintenance: "off", instatic: "off", stager: "off" },
      },
      users: {},
    }, { file: accessFile, lockFile, rootUid: uid(), serviceGid: null });
    const options = {
      rootUid: 0,
      accessRootUid: uid(),
      paths: {
        lockDir: join(dir, "lock"), dataBaseDir: join(dir, "stager"), jobsDir: join(dir, "stager/jobs"), panelDb: dbPath,
        clpctl: "/bin/true", panelIdentityFile: join(dir, "id"), nginxVhostDir: join(dir, "vhosts"),
        instaticDataDir: join(dir, "instatic"), actionBinary: "/bin/true", tempDir: dir, accessFile,
      },
    };
    // The panel identity is trusted only from a root-owned file, so this one seam is stubbed in a child process.
    const clone = (argv: string[]) => {
      const script = `
        import { mock } from "bun:test";
        mock.module("./lib/panel-identity.ts", async () => {
          const real = await import("./lib/panel-identity.ts?stubbed-identity");
          const identity = { primary: "panel.example.test", aliases: [] };
          return { ...real, readPanelIdentity: () => identity, validateDomain: (value) => value.toLowerCase() };
        });
        const { runStagerAction } = await import("./addons/stager/action.ts");
        process.exit(await runStagerAction(${JSON.stringify(argv)}, ${JSON.stringify(options)}));
      `;
      const child = Bun.spawnSync([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), stdin: "ignore" });
      return JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!) as { ok: boolean; error?: string };
    };
    const args = ["clone", "--source", "cms.example.com", "--target", "stg.cms.example.com", "--tls", "no",
      "--port", "39010", "--email", "admin@cms.example.com", "--as-user", "claire", "--access-level", "write"];
    grant("read");
    const refused = clone(args);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("Instatic CMS Site Write");
    grant("write");
    const allowed = clone(args);
    expect(allowed.error ?? "").not.toContain("Instatic CMS Site Write");

    // The site page fails closed when root refuses the job list.
    const { stagerService } = await import("../addons/stager/app/service");
    const listJobsOrThrow = stagerService.listJobsOrThrow;
    stagerService.listJobsOrThrow = async () => { throw new Error("access denied"); };
    try {
      const smWrite = { user: "claire", roles: ["ROLE_SITE_MANAGER"], accessLevel: "write" as const };
      const fragment = await stagerHandle(new Request("https://panel.example/addons/stager/fragment?domain=alpha.example.com"), "/fragment", null, null, smWrite);
      expect(fragment.status).toBe(403);

      // A promote opened without a job explains itself rather than redirecting to the admin-only fleet.
      const promote = await stagerHandle(new Request("https://panel.example/addons/stager/promote"), "/promote", null, null, smWrite);
      expect(promote.status).toBe(400);
      expect(promote.headers.get("location")).toBeNull();
    } finally {
      stagerService.listJobsOrThrow = listJobsOrThrow;
    }

    const { newCloneView, promoteView } = await import("../addons/stager/app/views");
    const summary = { domain: "alpha.example.com", siteType: "php", siteUser: "alpha", phpVersion: "8.3", application: "WordPress", databases: 1 };
    for (const html of [
      newCloneView(null, [summary], undefined, false),
      newCloneView(summary, [], undefined, false),
      promoteView({ id: "20260910T090000Z-abc123", source: "alpha.example.com", target: "stg.alpha.example.com" } as Parameters<typeof promoteView>[0], "blocked", false),
    ]) {
      expect(html).not.toContain('href="/addons/stager/"');
    }
    expect(newCloneView(null, [summary], undefined, false)).toContain('href="/sites"');
    expect(newCloneView(summary, [], undefined, false)).toContain('href="/addons/stager/?domain=alpha.example.com"');
    expect(newCloneView(null, [summary])).toContain('href="/addons/stager/"');
  });
});
