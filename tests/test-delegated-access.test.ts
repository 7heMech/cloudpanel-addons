import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InvalidAccessPolicyError, allOffAccessPolicy, defaultAccessPolicy, effectiveAddonAccess, effectiveRoleGrants,
  parseAccessPolicy,  policyWidensAccess, readAccessPolicy, visibleAddonTabSlugs, writeAccessPolicy, type AccessPolicy,
} from "../lib/delegated-access";
import { levels } from "./fixtures/access-policy";
import { STEP_UP_ENV } from "../lib/gateway-protocol";
import { ACCESS_STEP_UP_WORDING } from "../lib/root-locks";
import { createAuthActionServer } from "../cli/auth-action";
import { runManagerAction, type AccessAdminView, type ManagerOps } from "../manager/action";
import { renderAccessPreview } from "../manager/access-preview";
import { accessContent } from "../manager/access-view";
import { accessPreviewPage } from "../manager/views";
import { stdio } from "../lib/stdio";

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
    CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT);
    CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER);
  `);
  db.run("INSERT INTO user VALUES (1, 'admin', 'ROLE_ADMIN', 1)");
  db.run("INSERT INTO user VALUES (2, 'claire', 'ROLE_SITE_MANAGER', 1)");
  db.run("INSERT INTO user VALUES (3, 'bob', 'ROLE_USER', 1)");
  db.run("INSERT INTO user VALUES (4, 'dave', 'ROLE_USER', 0)");
  db.run("INSERT INTO site VALUES (10, 'alpha.example.com', 'php', 'alpha')");
  db.run("INSERT INTO site VALUES (11, 'beta.example.com', 'php', 'beta')");
  db.run("INSERT INTO user_sites VALUES (3, 10)");
  db.run("INSERT INTO user_sites VALUES (4, 11)");
  db.close();
  return dbPath;
}

describe("lib/delegated-access policy store", () => {
  test("missing policy file yields backwards-compatible defaults", () => {
    const dir = tempDir("access-defaults-");
    const state = readAccessPolicy(join(dir, "missing/access.json"), uid());
    expect(state.damaged).toBe(false);
    expect(state.policy.roles.ROLE_SITE_MANAGER).toEqual(levels({ git: "write", instatic: "write" }));
    expect(state.policy.roles.ROLE_USER).toEqual(levels());
  });

  test("parseAccessPolicy rejects non-delegatable addons, ROLE_USER stager grants, and admin overrides", () => {
    const base = defaultAccessPolicy();
    for (const forbidden of [
      "firewall", "redirects", "smtp", "resource-limits", "system-tweaks",
      "terminal", "manager", "panel-tweaks", "security-keys", "wp-tools",
    ]) {
      expect(() => parseAccessPolicy({
        ...base,
        roles: { ...base.roles, ROLE_SITE_MANAGER: { ...base.roles.ROLE_SITE_MANAGER, [forbidden]: "read" } },
      })).toThrow(InvalidAccessPolicyError);
    }

    expect(() => parseAccessPolicy({
      ...base,
      roles: { ...base.roles, ROLE_USER: { ...base.roles.ROLE_USER, stager: "read" } },
    })).toThrow(/Stager cannot be granted to CloudPanel Users/);

    const userRoles = new Map([["admin", "ROLE_ADMIN"], ["bob", "ROLE_USER"], ["claire", "ROLE_SITE_MANAGER"]]);
    expect(() => parseAccessPolicy({
      ...base,
      users: { bob: { stager: "write" } },
    }, { userRoles })).toThrow(/Stager cannot be granted to CloudPanel User/);

    expect(() => parseAccessPolicy({
      ...base,
      users: { admin: { dns: "read" } },
    }, { userRoles })).toThrow(/administrator/);
  });

  test("per-user overrides can raise or lower role defaults, including to off", () => {
    const policy = parseAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ git: "write", maintenance: "read", instatic: "write", stager: "write" }),
        ROLE_USER: levels(),
      },
      users: {
        claire: { git: "off", maintenance: "write", dns: "read" },
        bob: { dns: "write", git: "read", stager: "write" },
      },
    });
    const state = { policy, damaged: false };

    expect(effectiveAddonAccess(state, "ROLE_SITE_MANAGER", "claire", "git")).toEqual({ level: "off", source: "override" });
    expect(effectiveAddonAccess(state, "ROLE_SITE_MANAGER", "claire", "maintenance")).toEqual({ level: "write", source: "override" });
    expect(effectiveAddonAccess(state, "ROLE_SITE_MANAGER", "claire", "dns")).toEqual({ level: "read", source: "override" });
    expect(effectiveAddonAccess(state, "ROLE_SITE_MANAGER", "claire", "stager")).toEqual({ level: "write", source: "role" });

    expect(effectiveAddonAccess(state, "ROLE_USER", "bob", "dns")).toEqual({ level: "write", source: "override" });
    expect(effectiveAddonAccess(state, "ROLE_USER", "bob", "git")).toEqual({ level: "read", source: "override" });
    // Even if a stored file somehow held a stager override for a ROLE_USER, evaluation still enforces Site Manager only.
    expect(effectiveAddonAccess(state, "ROLE_USER", "bob", "stager")).toEqual({ level: "off", source: "restricted" });
    expect(effectiveAddonAccess(state, null, "dave", "dns")).toEqual({ level: "off", source: "inactive" });
    expect(effectiveAddonAccess(state, "ROLE_ADMIN", "admin", "stager")).toEqual({ level: "write", source: "admin" });

    expect(visibleAddonTabSlugs(["ROLE_USER"], "bob", state)).toEqual(["dns", "git"]);
    expect(visibleAddonTabSlugs(["ROLE_SITE_MANAGER"], "claire", state)).toEqual(["dns", "maintenance", "stager"]);
    expect(visibleAddonTabSlugs(["ROLE_ADMIN"], "admin", state)).toBeUndefined();
  });

  test("user names like Object.prototype properties neither pollute nor read the prototype", () => {
    const raw = JSON.parse(`{
      "version": 1,
      "roles": {
        "ROLE_SITE_MANAGER": { "dns": "read", "git": "read", "maintenance": "read", "instatic": "read", "stager": "read" },
        "ROLE_USER": { "dns": "read", "git": "off", "maintenance": "off", "instatic": "off", "stager": "off" }
      },
      "users": { "__proto__": { "dns": "write" }, "constructor": { "git": "write" } }
    }`);
    const policy = parseAccessPolicy(raw);
    expect(Object.getPrototypeOf(policy.users)).toBeNull();
    expect(Object.keys(policy.users).sort()).toEqual(["__proto__", "constructor"]);
    expect(({} as Record<string, unknown>).dns).toBeUndefined();
    const state = { policy, damaged: false };
    expect(effectiveAddonAccess(state, "ROLE_USER", "__proto__", "dns")).toEqual({ level: "write", source: "override" });
    expect(effectiveAddonAccess(state, "ROLE_USER", "constructor", "git")).toEqual({ level: "write", source: "override" });
    // A user with no override never reads an inherited Object property.
    expect(effectiveAddonAccess(state, "ROLE_USER", "toString", "dns")).toEqual({ level: "read", source: "role" });
    expect(effectiveAddonAccess(state, "ROLE_USER", "hasOwnProperty", "git")).toEqual({ level: "off", source: "role" });
    const plain = { policy: defaultAccessPolicy(), damaged: false };
    expect(effectiveAddonAccess(plain, "ROLE_SITE_MANAGER", "constructor", "dns").source).toBe("role");
  });

  test("readAccessPolicy fails closed on symlink, wrong owner, invalid JSON, or writable directory", () => {
    const dir = tempDir("access-fail-closed-");
    const trustedDir = join(dir, "mgr");
    mkdirSync(trustedDir, { mode: 0o750 });

    const target = join(dir, "elsewhere.json");
    writeFileSync(target, JSON.stringify(defaultAccessPolicy()), { mode: 0o640 });
    const linkFile = join(trustedDir, "link.json");
    symlinkSync(target, linkFile);
    const linked = readAccessPolicy(linkFile, uid());
    expect(linked.damaged).toBe(true);
    expect(effectiveAddonAccess(linked, "ROLE_SITE_MANAGER", "claire", "git")).toEqual({ level: "off", source: "damaged" });

    const badJson = join(trustedDir, "bad.json");
    writeFileSync(badJson, "{not-json", { mode: 0o640 });
    expect(readAccessPolicy(badJson, uid()).damaged).toBe(true);

    const wrongOwner = join(trustedDir, "owner.json");
    writeFileSync(wrongOwner, JSON.stringify(defaultAccessPolicy()), { mode: 0o640 });
    expect(readAccessPolicy(wrongOwner, uid() + 1).damaged).toBe(true);

    const worldWritable = join(dir, "open");
    mkdirSync(worldWritable, { mode: 0o777 });
    chmodSync(worldWritable, 0o777);
    const openFile = join(worldWritable, "access.json");
    writeFileSync(openFile, JSON.stringify(defaultAccessPolicy()), { mode: 0o640 });
    expect(readAccessPolicy(openFile, uid()).damaged).toBe(true);
  });

  test("writeAccessPolicy writes atomically with expected permissions and round-trips", () => {
    const dir = tempDir("access-write-");
    const file = join(dir, "manager/access.json");
    const lockFile = join(dir, "access.lock");
    const policy: AccessPolicy = {
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ dns: "read", git: "write", maintenance: "read", instatic: "write", stager: "write" }),
        ROLE_USER: levels({ dns: "read" }),
      },
      users: { bob: { git: "write" } },
    };
    writeAccessPolicy(policy, { file, lockFile, rootUid: uid(), serviceGid: null });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const readBack = readAccessPolicy(file, uid());
    expect(readBack.damaged).toBe(false);
    expect(readBack.policy).toEqual(policy);
  });

  test("policyWidensAccess catches raised defaults, overrides, removed Off overrides, role-shift bypasses, unknown accounts, and damaged files", () => {
    const base = defaultAccessPolicy();
    const state = { policy: base, damaged: false };

    // Unchanged or lowering grants never require step-up.
    expect(policyWidensAccess(state, base)).toBe(false);
    expect(policyWidensAccess(state, {
      ...base,
      roles: { ...base.roles, ROLE_SITE_MANAGER: { ...base.roles.ROLE_SITE_MANAGER, git: "read", instatic: "off" } },
    })).toBe(false);
    expect(policyWidensAccess(state, { ...base, users: { claire: { git: "off" } } })).toBe(false);

    // Raising any role default widens access.
    expect(policyWidensAccess(state, {
      ...base,
      roles: { ...base.roles, ROLE_USER: { ...base.roles.ROLE_USER, dns: "read" } },
    })).toBe(true);
    expect(policyWidensAccess(state, {
      ...base,
      roles: { ...base.roles, ROLE_SITE_MANAGER: { ...base.roles.ROLE_SITE_MANAGER, stager: "read" } },
    })).toBe(true);

    // Raising an active or inactive user override widens access.
    expect(policyWidensAccess(state, { ...base, users: { bob: { dns: "read" } } })).toBe(true);
    expect(policyWidensAccess(state, { ...base, users: { dave: { git: "write" } } })).toBe(true);

    // Removing a lowering Off override exposes the higher role default and widens access.
    const loweredClaire = { policy: { ...base, users: { claire: { git: "off" as const } } }, damaged: false };
    expect(policyWidensAccess(loweredClaire, base)).toBe(true);
    // Lowering the role default to off while dropping the off override does not widen access.
    expect(policyWidensAccess(loweredClaire, {
      ...base,
      roles: { ...base.roles, ROLE_SITE_MANAGER: { ...base.roles.ROLE_SITE_MANAGER, git: "off" } },
      users: {},
    })).toBe(false);

    // Removing an Off override widens whenever either delegated role has a higher default, so concurrent role edits cannot skip step-up.
    const asymmetric: AccessPolicy = {
      ...base,
      roles: { ...base.roles, ROLE_USER: { ...base.roles.ROLE_USER, dns: "write" } },
      users: { bob: { dns: "off" } },
    };
    expect(policyWidensAccess({ policy: asymmetric, damaged: false }, { ...asymmetric, users: {} })).toBe(true);

    // Pre-staging an override for a username not yet in CloudPanel widens access.
    expect(policyWidensAccess(state, { ...base, users: { futureuser: { dns: "write" } } })).toBe(true);

    // A damaged policy fails closed to off: replacing it with all-off stays free, any non-off grant widens.
    const damaged = { policy: allOffAccessPolicy(), damaged: true, error: "bad JSON" };
    expect(policyWidensAccess(damaged, allOffAccessPolicy())).toBe(false);
    expect(policyWidensAccess(damaged, base)).toBe(true);
  });
});

describe("manager access verbs (my-access, access-get, access-save)", () => {
  const noopOps: ManagerOps = {
    enable: () => {},
    disable: () => {},
    update: async () => {},
    reconcile: () => {},
    holds: () => [],
  };

  async function runManager(
    argv: string[],
    access: NonNullable<Parameters<typeof runManagerAction>[2]>["access"],
    input?: string,
    stepUpEnv?: Record<string, string | undefined>,
  ) {
    let out = "";
    const origWrite = stdio.out;
    const origGetuid = process.getuid;
    Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });
    stdio.out = ((chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof stdio.out;
    try {
      const code = await runManagerAction(argv, noopOps, {
        access,
        input,
        ...(stepUpEnv ? { stepUp: { env: stepUpEnv } } : {}),
      });
      return { code, body: JSON.parse(out.trim()) as { ok: boolean; data?: any; error?: string } };
    } finally {
      stdio.out = origWrite;
      Object.defineProperty(process, "getuid", { value: origGetuid, configurable: true });
    }
  }

  test("access-save validates and writes policy; access-get and my-access reflect effective grants", async () => {
    const dir = tempDir("mgr-access-");
    const dbPath = makePanelDb(dir);
    const file = join(dir, "manager/access.json");
    const lockFile = join(dir, "access.lock");
    const access = {
      file,
      lockFile,
      rootUid: uid(),
      serviceGid: null,
      panelDb: dbPath,
      enabledAddons: ["dns", "git", "maintenance", "instatic", "stager"],
    };

    const nextPolicy = {
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ dns: "read", git: "write", maintenance: "write", instatic: "write", stager: "write" }),
        ROLE_USER: levels({ dns: "read" }),
      },
      users: { bob: { git: "read", dns: "write" } },
    };
    const saved = await runManager(["access-save"], access, JSON.stringify(nextPolicy));
    expect(saved.code).toBe(0);
    expect(saved.body.ok).toBe(true);
    expect(saved.body.data.users.map((u: any) => u.userName)).toEqual(["bob", "claire", "dave"]);

    const refused = await runManager(["access-save"], access, JSON.stringify({
      ...nextPolicy,
      users: { bob: { stager: "read" } },
    }));
    expect(refused.code).toBe(1);
    expect(refused.body.ok).toBe(false);
    expect(refused.body.error).toContain("Stager");

    const bobOwned = await runManager(["my-access", "--panel-user=bob", "--domain=alpha.example.com"], access);
    expect(bobOwned.body.ok).toBe(true);
    expect(bobOwned.body.data.domainOwned).toBe(true);
    expect(bobOwned.body.data.grants).toEqual(levels({ dns: "write", git: "read" }));
    expect(bobOwned.body.data.tabs).toEqual(["dns", "git"]);

    const bobUnowned = await runManager(["my-access", "--panel-user=bob", "--domain=beta.example.com"], access);
    expect(bobUnowned.body.data.domainOwned).toBe(false);
    expect(bobUnowned.body.data.tabs).toEqual([]);

    const claire = await runManager(["my-access", "--panel-user=claire", "--domain=beta.example.com"], access);
    expect(claire.body.data.domainOwned).toBe(true);
    expect(claire.body.data.tabs).toEqual(["dns", "git", "maintenance", "stager"]);

    const dave = await runManager(["my-access", "--panel-user=dave", "--domain=beta.example.com"], access);
    expect(dave.body.data.role).toBeNull();
    expect(dave.body.data.tabs).toEqual([]);
  });

  test("access-save enforces step-up when widening access, preserves data.stepUp, and keeps lowering free", async () => {
    const dir = tempDir("mgr-access-stepup-");
    const dbPath = makePanelDb(dir);
    const file = join(dir, "manager/access.json");
    const lockFile = join(dir, "access.lock");
    const access = {
      file,
      lockFile,
      rootUid: uid(),
      serviceGid: null,
      panelDb: dbPath,
      enabledAddons: ["dns", "git", "maintenance", "instatic", "stager"],
    };
    const promptEnv = {
      [STEP_UP_ENV]: JSON.stringify({ error: ACCESS_STEP_UP_WORDING.prompt, data: { stepUp: true } }),
    };

    // Widening without step-up is refused with data.stepUp and leaves disk untouched.
    const widened = {
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ dns: "read", git: "write", instatic: "write" }),
        ROLE_USER: levels(),
      },
      users: {},
    };
    const refused = await runManager(["access-save"], access, JSON.stringify(widened), promptEnv);
    expect(refused.code).toBe(1);
    expect(refused.body).toEqual({ ok: false, error: ACCESS_STEP_UP_WORDING.prompt, data: { stepUp: true } });
    expect(() => statSync(file)).toThrow();

    // Lowering access succeeds without step-up.
    const lowered = {
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ git: "read", instatic: "write" }),
        ROLE_USER: levels(),
      },
      users: { claire: { instatic: "off" } },
    };
    const lowerOk = await runManager(["access-save"], access, JSON.stringify(lowered), promptEnv);
    expect(lowerOk.code).toBe(0);
    expect(lowerOk.body.ok).toBe(true);
    expect(readAccessPolicy(file, uid()).policy.roles.ROLE_SITE_MANAGER.git).toBe("read");

    // Removing claire's Off override widens her access and requires step-up.
    const dropOverride = await runManager(["access-save"], access, JSON.stringify({ ...lowered, users: {} }), promptEnv);
    expect(dropOverride.code).toBe(1);
    expect(dropOverride.body.data).toEqual({ stepUp: true });
    expect(readAccessPolicy(file, uid()).policy.users.claire?.instatic).toBe("off");

    // With step-up confirmed (CLP_ADDONS_STEP_UP=1), widening succeeds.
    const confirmed = await runManager(["access-save"], access, JSON.stringify(widened), { [STEP_UP_ENV]: "1" });
    expect(confirmed.code).toBe(0);
    expect(confirmed.body.ok).toBe(true);
    expect(readAccessPolicy(file, uid()).policy.roles.ROLE_SITE_MANAGER.dns).toBe("read");

    // Replacing a damaged policy file with non-off grants requires step-up; replacing with all-off stays free.
    writeFileSync(file, "{broken-json", { mode: 0o600 });
    const healWithGrants = await runManager(["access-save"], access, JSON.stringify(widened), promptEnv);
    expect(healWithGrants.code).toBe(1);
    expect(healWithGrants.body.data).toEqual({ stepUp: true });
    expect(readAccessPolicy(file, uid()).damaged).toBe(true);

    const healAllOff = await runManager(["access-save"], access, JSON.stringify(allOffAccessPolicy()), promptEnv);
    expect(healAllOff.code).toBe(0);
    expect(healAllOff.body.ok).toBe(true);
    expect(readAccessPolicy(file, uid()).damaged).toBe(false);
  });

  test("access-get and access-save fail when the panel database cannot be read", async () => {
    const dir = tempDir("mgr-access-nodb-");
    const file = join(dir, "manager/access.json");
    const access = {
      file,
      lockFile: join(dir, "access.lock"),
      rootUid: uid(),
      serviceGid: null,
      panelDb: join(dir, "missing.sqlite"),
      enabledAddons: ["dns", "git", "maintenance", "instatic", "stager"],
    };
    const got = await runManager(["access-get"], access);
    expect(got.code).toBe(1);
    expect(got.body.ok).toBe(false);

    const saved = await runManager(["access-save"], access, JSON.stringify({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ dns: "read", git: "read", maintenance: "read", instatic: "read", stager: "read" }),
        ROLE_USER: levels(),
      },
      users: { bob: { stager: "read" } },
    }));
    expect(saved.code).toBe(1);
    expect(saved.body.ok).toBe(false);
    // Nothing was written without the role check the panel database backs.
    expect(() => statSync(file)).toThrow();
  });

  test("the per-user preview form opens itself, since the page's CSP forbids form submission", async () => {
    const dir = tempDir("mgr-access-form-");
    const access = {
      file: join(dir, "manager/access.json"),
      lockFile: join(dir, "access.lock"),
      rootUid: uid(),
      serviceGid: null,
      panelDb: makePanelDb(dir),
      enabledAddons: ["dns", "git", "maintenance", "instatic", "stager"],
    };
    const got = await runManager(["access-get"], access);
    expect(got.body.ok).toBe(true);
    const html = accessContent(got.body.data as AccessAdminView);
    expect(html).toContain('class="access-preview-form"');
    expect(html).toContain('onsubmit="return openAccessPreview(event)"');
    const client = readFileSync(join(import.meta.dir, "../manager/access-page.client.js"), "utf8");
    expect(client).toMatch(/function openAccessPreview\(event\)[\s\S]*event\.preventDefault\(\)[\s\S]*window\.location\.assign\('\/addons\/access\/preview\?user='/);
  });

  test("the site list is sent once, and fills a user's preview when it is opened", async () => {
    const dir = tempDir("mgr-access-sites-");
    const access = {
      file: join(dir, "manager/access.json"),
      lockFile: join(dir, "access.lock"),
      rootUid: uid(),
      serviceGid: null,
      panelDb: makePanelDb(dir),
      enabledAddons: ["dns", "git", "maintenance", "instatic", "stager"],
    };
    const view = (await runManager(["access-get"], access)).body.data as AccessAdminView;
    const sites = Array.from({ length: 300 }, (_, i) => `site-${i}.example.com`);
    const user = view.users.find((row) => row.sites !== "all")!;
    const html = accessContent({
      ...view, sites,
      users: Array.from({ length: 300 }, (_, i) => ({ ...user, userName: `user${i}`, sites: [sites[i]!] })),
    });
    expect(html.split("site-299.example.com").length - 1).toBeLessThan(10);

    const client = readFileSync(join(import.meta.dir, "../manager/access-page.client.js"), "utf8");
    const fill = new Function("CLP_ROOT", "Option", `${/function fillAccessSites[\s\S]*?\n}\n/.exec(client)![0]} return fillAccessSites;`)(
      { getElementById: () => ({ textContent: /id="access-sites">(.*?)<\/script>/.exec(html)![1] }) },
      class { constructor(readonly text: string, readonly value: string) {} },
    );
    const opened = (assigned: string | null) => {
      const options: { text: string; value: string }[] = [];
      const select = { options, add: (option: (typeof options)[number]) => options.push(option), hasAttribute: () => assigned !== null, getAttribute: () => assigned };
      const inspector = { open: false, querySelector: () => select };
      fill(inspector);
      expect(options).toEqual([]);
      inspector.open = true;
      fill(inspector);
      fill(inspector);
      return options;
    };
    const own = opened(/data-assigned="([^"]*)"/.exec(html)![1]!);
    expect(own.map((option) => option.value)).toEqual(sites);
    expect(own.slice(0, 2).map((option) => option.text)).toEqual(["site-0.example.com", "site-1.example.com (not assigned)"]);
    expect(opened(null).map((option) => option.text)).toEqual(sites);
  });

  test("role defaults markup keeps every role control, action disclosure, and admin-only boundary", async () => {
    const dir = tempDir("mgr-access-roles-view-");
    const access = {
      file: join(dir, "manager/access.json"),
      lockFile: join(dir, "access.lock"),
      rootUid: uid(),
      serviceGid: null,
      panelDb: makePanelDb(dir),
      enabledAddons: ["dns", "git", "maintenance", "instatic"],
    };
    const got = await runManager(["access-get"], access);
    expect(got.body.ok).toBe(true);
    const html = accessContent(got.body.data as AccessAdminView);

    for (const addon of ["dns", "git", "maintenance", "instatic", "stager"]) {
      expect(html).toContain(`data-role-grant="ROLE_SITE_MANAGER" data-addon="${addon}"`);
      expect(html).toContain(`id="access-actions-${addon}"`);
    }
    for (const addon of ["dns", "git", "maintenance", "instatic"]) {
      expect(html).toContain(`data-role-grant="ROLE_USER" data-addon="${addon}"`);
    }
    expect(html).not.toContain('data-role-grant="ROLE_USER" data-addon="stager"');
    expect(html).toContain('<span class="badge tone-ok">Enabled</span>');
    expect(html).toContain('<span class="badge">Disabled</span>');
    expect(html).toContain('onclick="toggleAllAccessDetails()"');
    expect(html).toContain('data-access-save disabled onclick="saveAccessPolicy()"');
    expect(html).toContain("Always administrator-only");
    expect(html).toContain("Firewall (including per-site Cloudflare switches)");
    for (const area of ["API credentials", "Shared DNS profiles", "CloudPanel&#x27;s domain", "Whole-zone Cloudflare and WAF settings", "Security Keys admin pages"]) {
      expect(html).toContain(`<li>${area}</li>`);
    }
    expect(html).toContain("/addons/instatic/");
    expect(html).toContain('Read and Site Write actions<span class="visually-hidden"> for Git Deploy</span>');
    expect(html).toContain("Set a post-deploy shell command, run as the site user");
    expect(html).toContain("Instatic sites also need Instatic CMS Site Write");
    expect(html).toContain("Site Manager only. Stager creates new CloudPanel sites");
    expect(html).not.toMatch(/<div class="access-unavailable"[^>]*aria-label/);

    const client = readFileSync(join(import.meta.dir, "../manager/access-page.client.js"), "utf8");
    expect(client).toContain("function toggleAllAccessDetails()");
    expect(client).toContain("function syncAccessDetailsToggle()");
  });
});

describe("auth-action gateway delegated enforcement", () => {
  function authenticatedFixture(): Buffer {
    return Buffer.from(
      readFileSync(join(import.meta.dir, "fixtures/session/authenticated.txt"), "utf8")
        .split(/\r?\n/)
        .filter((line) => line.length > 0 && !line.startsWith("#"))
        .join(""),
    );
  }

  async function sendRequest(sockPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    let reply = "";
    await new Promise<void>((resolve) => {
      Bun.connect({
        unix: sockPath,
        socket: {
          open: (conn) => { conn.write(`${JSON.stringify(payload)}\n`); },
          data: (_conn, chunk) => { reply += Buffer.from(chunk).toString("utf8"); },
          close: () => resolve(),
        },
      });
    });
    return JSON.parse(reply.trim().split("\n").at(-1)!);
  }

  test("gateway checks access.json, strips spoofed flags, appends --as-user/--access-level, and guards --preview-user", async () => {
    const dir = tempDir("gw-delegated-");
    writeFileSync(join(dir, "sess_live"), authenticatedFixture());
    const dbPath = join(dir, "panel.sqlite");
    const db = new Database(dbPath);
    db.run("CREATE TABLE user (user_name TEXT, role TEXT, status INTEGER, id INTEGER DEFAULT 1, password TEXT DEFAULT 'REDACTED_PASSWORD')");
    db.run("INSERT INTO user (user_name, role, status) VALUES ('redacted_user', 'ROLE_USER', 1)");
    db.close();

    const accessFile = join(dir, "manager/access.json");
    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ dns: "read", git: "write", instatic: "write" }),
        ROLE_USER: levels({ dns: "read" }),
      },
      users: {},
    }, { file: accessFile, lockFile: join(dir, "access.lock"), rootUid: uid(), serviceGid: null });

    const seenCmds: string[][] = [];
    const fakeSpawn = ((cmd: string[]) => {
      seenCmds.push(cmd);
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(JSON.stringify({ ok: true, data: { echoed: cmd } }) + "\n"));
            c.close();
          },
        }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        stdin: { write() {}, end() {} },
        exited: Promise.resolve(0),
        kill() {},
      };
    }) as unknown as typeof Bun.spawn;

    const sockPath = join(dir, "gw.sock");
    const server = createAuthActionServer({
      sessionDir: dir,
      ownerUid: uid(),
      panelDb: dbPath,
      access: { file: accessFile, rootUid: uid() },
      spawn: fakeSpawn,
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      // Delegated read succeeds and receives gateway-injected --as-user and --access-level=read.
      const readOk = await sendRequest(sockPath, {
        kind: "action", addon: "dns", verb: "site-detail", args: ["--domain=alpha.example.com"], sessionId: "live",
      });
      expect(readOk.ok).toBe(true);
      expect(seenCmds.at(-1)).toContain("--as-user=redacted_user");
      expect(seenCmds.at(-1)).toContain("--access-level=read");

      // Delegated write refused while policy is Read only.
      const writeDenied = await sendRequest(sockPath, {
        kind: "action", addon: "dns", verb: "site-sync", args: ["--domain=alpha.example.com"], sessionId: "live",
      });
      expect(writeDenied.ok).toBe(false);
      expect(String(writeDenied.error)).toBe("access denied");

      // Spoofed --as-user or --access-level or non-admin --preview-user rejected before spawn.
      const beforeSpoof = seenCmds.length;
      for (const badArg of ["--as-user=admin", "--access-level=write", "--preview-user=bob"]) {
        const spoof = await sendRequest(sockPath, {
          kind: "action", addon: "dns", verb: "site-detail", args: ["--domain=alpha.example.com", badArg], sessionId: "live",
        });
        expect(spoof.ok).toBe(false);
      }
      expect(seenCmds.length).toBe(beforeSpoof);

      // ROLE_USER is rejected on stager even if someone asks.
      const stagerDenied = await sendRequest(sockPath, {
        kind: "action", addon: "stager", verb: "jobs", args: [], sessionId: "live",
      });
      expect(stagerDenied.ok).toBe(false);

      // Promote redacted_user to ROLE_ADMIN: --preview-user works on delegated-read, rejected on delegated-write.
      const dbAdmin = new Database(dbPath);
      dbAdmin.run("UPDATE user SET role = 'ROLE_ADMIN' WHERE user_name = 'redacted_user'");
      dbAdmin.close();

      const previewRead = await sendRequest(sockPath, {
        kind: "action", addon: "dns", verb: "site-detail", args: ["--domain=alpha.example.com", "--preview-user=bob"], sessionId: "live",
      });
      expect(previewRead.ok).toBe(true);
      expect(seenCmds.at(-1)).toContain("--preview-user=bob");
      expect(seenCmds.at(-1)).not.toContain("--as-user=redacted_user");

      const previewWrite = await sendRequest(sockPath, {
        kind: "action", addon: "dns", verb: "site-sync", args: ["--domain=alpha.example.com", "--preview-user=bob"], sessionId: "live",
      });
      expect(previewWrite.ok).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("gateway closes a live delegated stream when access.json revokes the user's grant", async () => {
    const dir = tempDir("gw-stream-revoke-");
    writeFileSync(join(dir, "sess_live"), authenticatedFixture());
    const dbPath = join(dir, "panel.sqlite");
    const db = new Database(dbPath);
    db.run("CREATE TABLE user (user_name TEXT, role TEXT, status INTEGER, id INTEGER DEFAULT 1, password TEXT DEFAULT 'REDACTED_PASSWORD')");
    db.run("INSERT INTO user (user_name, role, status) VALUES ('redacted_user', 'ROLE_SITE_MANAGER', 1)");
    db.close();

    const accessFile = join(dir, "manager/access.json");
    const lockFile = join(dir, "access.lock");
    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ git: "write", instatic: "write", stager: "read" }),
        ROLE_USER: levels(),
      },
      users: {},
    }, { file: accessFile, lockFile, rootUid: uid(), serviceGid: null });

    let killed = false;
    let closeStream: (() => void) | null = null;
    const fakeSpawn = (() => {
      let exitResolve!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { exitResolve = resolve; });
      const proc = {
        exitCode: null as number | null,
        signalCode: null as string | null,
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(JSON.stringify({ ok: true, line: "started" }) + "\n"));
            closeStream = () => { try { c.close(); } catch {} };
          },
        }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        stdin: { write() {}, end() {} },
        exited,
        kill() {
          killed = true;
          proc.signalCode = "SIGTERM";
          closeStream?.();
          exitResolve(143);
        },
      };
      return proc;
    }) as unknown as typeof Bun.spawn;

    const sockPath = join(dir, "gw.sock");
    const server = createAuthActionServer({
      sessionDir: dir,
      ownerUid: uid(),
      panelDb: dbPath,
      access: { file: accessFile, rootUid: uid() },
      sessionRecheckMs: 25,
      sessionConfirmMs: 10,
      spawn: fakeSpawn,
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      let received = "";
      let revoked = false;
      await new Promise<void>((resolve) => {
        Bun.connect({
          unix: sockPath,
          socket: {
            open: (conn) => {
              conn.write(`${JSON.stringify({
                kind: "stream-action", addon: "stager", verb: "watch-job", args: ["job-1"], sessionId: "live",
              })}\n`);
            },
            data: (_conn, chunk) => {
              received += Buffer.from(chunk).toString("utf8");
              if (!revoked && received.includes("started")) {
                revoked = true;
                writeAccessPolicy({
                  version: 1,
                  roles: {
                    ROLE_SITE_MANAGER: levels({ git: "write", instatic: "write" }),
                    ROLE_USER: levels(),
                  },
                  users: {},
                }, { file: accessFile, lockFile, rootUid: uid(), serviceGid: null });
              }
            },
            close: () => resolve(),
          },
        });
      });
      expect(revoked).toBe(true);
      expect(killed).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("gateway closes a Site Write stream once access.json lowers the grant to Read", async () => {
    const dir = tempDir("gw-stream-downgrade-");
    writeFileSync(join(dir, "sess_live"), authenticatedFixture());
    const dbPath = join(dir, "panel.sqlite");
    const db = new Database(dbPath);
    db.run("CREATE TABLE user (user_name TEXT, role TEXT, status INTEGER, id INTEGER DEFAULT 1, password TEXT DEFAULT 'REDACTED_PASSWORD')");
    db.run("INSERT INTO user (user_name, role, status) VALUES ('redacted_user', 'ROLE_SITE_MANAGER', 1)");
    db.close();

    const accessFile = join(dir, "manager/access.json");
    const lockFile = join(dir, "access.lock");
    writeAccessPolicy({
      version: 1,
      roles: {
        ROLE_SITE_MANAGER: levels({ git: "write", instatic: "write", stager: "write" }),
        ROLE_USER: levels(),
      },
      users: {},
    }, { file: accessFile, lockFile, rootUid: uid(), serviceGid: null });

    let killed = false;
    let closeStream: (() => void) | null = null;
    const fakeSpawn = (() => {
      let exitResolve!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { exitResolve = resolve; });
      const proc = {
        exitCode: null as number | null,
        signalCode: null as string | null,
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(JSON.stringify({ ok: true, line: "started" }) + "\n"));
            closeStream = () => { try { c.close(); } catch {} };
          },
        }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        stdin: { write() {}, end() {} },
        exited,
        kill() {
          killed = true;
          proc.signalCode = "SIGTERM";
          closeStream?.();
          exitResolve(143);
        },
      };
      return proc;
    }) as unknown as typeof Bun.spawn;

    const sockPath = join(dir, "gw.sock");
    const server = createAuthActionServer({
      sessionDir: dir,
      ownerUid: uid(),
      panelDb: dbPath,
      access: { file: accessFile, rootUid: uid() },
      sessionRecheckMs: 25,
      sessionConfirmMs: 10,
      spawn: fakeSpawn,
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      let received = "";
      let revoked = false;
      await new Promise<void>((resolve) => {
        Bun.connect({
          unix: sockPath,
          socket: {
            open: (conn) => {
              conn.write(`${JSON.stringify({
                kind: "stream-action", addon: "stager", verb: "watch-job", args: ["job-1"], sessionId: "live",
              })}\n`);
            },
            data: (_conn, chunk) => {
              received += Buffer.from(chunk).toString("utf8");
              if (!revoked && received.includes("started")) {
                revoked = true;
                writeAccessPolicy({
                  version: 1,
                  roles: {
                    ROLE_SITE_MANAGER: levels({ git: "write", instatic: "write", stager: "read" }),
                    ROLE_USER: levels(),
                  },
                  users: {},
                }, { file: accessFile, lockFile, rootUid: uid(), serviceGid: null });
              }
            },
            close: () => resolve(),
          },
        });
      });
      expect(revoked).toBe(true);
      expect(killed).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("admin read-only site preview (/addons/access/preview)", () => {
  const sampleView: AccessAdminView = {
    policy: defaultAccessPolicy(),
    damaged: false,
    enabled: ["dns", "git", "maintenance", "instatic", "stager"],
    sites: ["alpha.example.com", "beta.example.com"],
    users: [
      {
        userName: "bob",
        role: "ROLE_USER",
        active: true,
        sites: ["alpha.example.com"],
        overrides: { dns: "read" },
        effective: effectiveRoleGrants(
          { policy: { ...defaultAccessPolicy(), users: { bob: { dns: "read" } } }, damaged: false }, "ROLE_USER", "bob",
        ),
      },
      {
        userName: "dave",
        role: "ROLE_USER",
        active: false,
        sites: ["beta.example.com"],
        overrides: {},
        effective: effectiveRoleGrants({ policy: defaultAccessPolicy(), damaged: false }, null, "dave"),
      },
    ],
  };

  test("explains exact denial reasons for unowned site, ROLE_USER stager, inactive account, and off grant", async () => {
    const unowned = await renderAccessPreview(sampleView, { user: "bob", addon: "dns", domain: "beta.example.com" });
    expect(unowned.status).toBe(200);
    expect(unowned.html).toContain("not assigned to bob");

    const stagerUser = await renderAccessPreview(sampleView, { user: "bob", addon: "stager", domain: "alpha.example.com" });
    expect(stagerUser.html).toContain("restricted to Site Managers");

    const inactive = await renderAccessPreview(sampleView, { user: "dave", addon: "dns", domain: "beta.example.com" });
    expect(inactive.html).toContain("inactive");
  });

  test("renders allowed DNS preview via --preview-user with zero mutation scripts", async () => {
    let seenPreviewUser = "";
    const result = await renderAccessPreview(sampleView, { user: "bob", addon: "dns", domain: "alpha.example.com" }, {
      dns: async (domain, opts) => {
        seenPreviewUser = opts?.previewUser ?? "";
        return {
          ok: true,
          data: {
            domain, siteType: "php", httpRole: "Web", mailRole: null, managed: true, automatic: true, connected: true,
            zone: { name: "example.com", status: "active", nameServers: ["ns1.example.net"], provider: "Cloudflare" },
            status: { label: "In sync", tone: "ok", hint: "In sync" },
            ready: true, readyReason: "DNS is in place", wildcard: null, wildcardBlocked: null,
            records: [], verificationTxt: [],
            ssl: { installed: true, state: "Let's Encrypt active", canRetry: false, certificateNames: [domain] },
            problems: [], checkedAt: "2026-09-10T09:00:00Z", liveRead: true,
          },
        };
      },
    });
    expect(seenPreviewUser).toBe("bob");
    expect(result.html).toContain("Read-only preview");
    expect(result.html).toContain("alpha.example.com");
    const pageHtml = await accessPreviewPage(result.title, result.html, result.addonCss).text();
    expect(pageHtml).not.toContain("dnsSiteSync(");
    expect(pageHtml).not.toContain("deployGitSite(");
  });
});
