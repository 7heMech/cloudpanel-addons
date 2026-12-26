import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import {
  applicationOk, dotenvProblem, newRunContext, panelUpdateSite, rewriteDotenvContent,
  chooseDatabase, configuredDatabase, repointClone, rewriteWpConfig, rollbackRun, runTarCopy, runWpSearchReplace, urlReplacements, vhostTemplateExists, type StagerActionPaths,
} from "../addons/stager/action";
import { evaluatedDatabase } from "../addons/stager/clone-database";
import { expandTarget, stagerService } from "../addons/stager/app/service";
import { handle as stagerHandle } from "../addons/stager/app";
import { CLIENT_JS } from "../addons/stager/app/views";

const repo = join(import.meta.dir, "..");

function runAction(paths: Partial<StagerActionPaths>, argv: string[], prelude = ""): string {
  const script = `${prelude}
    Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });
    const { runStagerAction } = await import("./addons/stager/action.ts");
    const code = await runStagerAction(${JSON.stringify(argv)}, { paths: ${JSON.stringify(paths)} });
    process.exit(code);
  `;
  return execFileSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" }).trim();
}

function writeJob(dir: string, fields: Record<string, string>): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const [field, value] of Object.entries(fields)) {
    writeFileSync(join(dir, field), `${value}\n`, { mode: 0o600 });
    chmodSync(join(dir, field), 0o600);
  }
  writeFileSync(join(dir, "log"), "line 1\nline 2\n", { mode: 0o600 });
  chmodSync(join(dir, "log"), 0o600);
}

test("the Stager sites action keeps its one-object field contract", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-action-test-"));
  const panelDb = join(root, "panel.db");
  try {
    const script = `
      import { Database } from "bun:sqlite";
      const db = new Database(${JSON.stringify(panelDb)});
      db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, root_directory TEXT, application TEXT, reverse_proxy_url TEXT, vhost_template TEXT)");
      db.run("CREATE TABLE php_settings (site_id INTEGER, php_version TEXT)");
      db.run("CREATE TABLE database (id INTEGER PRIMARY KEY, site_id INTEGER, name TEXT)");
      db.query("INSERT INTO site (id, domain_name, type, user, root_directory, application) VALUES (?, ?, ?, ?, ?, ?)").run(1, "alpha.example.test", "php", "alpha", "/home/alpha/htdocs/alpha.example.test", "WordPress");
      db.query("INSERT INTO php_settings (site_id, php_version) VALUES (?, ?)").run(1, "8.3");
      db.close();
    `;
    execFileSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" });
    const output = runAction({ panelDb, lockDir: join(root, "locks"), jobsDir: join(root, "jobs") }, ["sites"]);
    expect(output).toBe('{"ok":true,"data":{"sites":[{"domain":"alpha.example.test","siteType":"php","siteUser":"alpha","phpVersion":"8.3","application":"WordPress","databases":0}]}}');
    expect(output.split("\n")).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stager jobs are newest first and malformed results stay in one JSON reply", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-action-test-"));
  const jobsDir = join(root, "jobs");
  try {
    writeJob(join(jobsDir, "20260910T120000Z-abcdef"), {
      source: "alpha.example.test",
      target: "staging.example.test",
      state: "done",
      step: "recording the result",
      createdAt: "2026-09-10T12:00:00Z",
    });
    writeFileSync(join(jobsDir, "20260910T120000Z-abcdef", "result.json"), "{\n", { mode: 0o600 });
    chmodSync(join(jobsDir, "20260910T120000Z-abcdef", "result.json"), 0o600);
    writeJob(join(jobsDir, "20260910T130000Z-abcdef"), {
      source: "beta.example.test",
      target: "staging-beta.example.test",
      state: "queued",
      step: "queued",
      createdAt: "2026-09-10T13:00:00Z",
    });

    const output = runAction({ panelDb: join(root, "missing.db"), lockDir: join(root, "locks"), jobsDir }, ["jobs"]);
    const reply = JSON.parse(output) as { ok: boolean; data: { jobs: Array<{ id: string; result: unknown; panelSite: unknown }> } };
    expect(reply.ok).toBe(true);
    expect(reply.data.jobs.map((job) => job.id)).toEqual([
      "20260910T130000Z-abcdef",
      "20260910T120000Z-abcdef",
    ]);
    expect(reply.data.jobs[1]!.result).toBeNull();
    expect(reply.data.jobs[0]!.panelSite).toBeNull();
    expect(output.split("\n")).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The panel identity is trusted only from a root-owned file, which a test
// cannot write unprivileged, so the lookup of it is the one seam stubbed here.
const IDENTITY_STUB = `
  import { mock } from "bun:test";
  mock.module("./lib/panel-identity.ts", async () => {
    const real = await import("./lib/panel-identity.ts?stubbed-identity");
    const identity = { primary: "panel.example.test", aliases: [] };
    return {
      ...real,
      readPanelIdentity: () => identity,
      validateDomain: (value) => {
        real.panelIdentityGuardForIdentity(value, identity);
        return value.toLowerCase();
      },
    };
  });
`;

function testPaths(root: string, overrides: Partial<StagerActionPaths> = {}): StagerActionPaths {
  return {
    lockDir: join(root, "locks"),
    dataBaseDir: join(root, "data"),
    jobsDir: join(root, "jobs"),
    panelDb: join(root, "panel.db"),
    clpctl: join(root, "missing-clpctl"),
    panelIdentityFile: join(root, "identity"),
    nginxVhostDir: join(root, "vhosts"),
    instaticDataDir: join(root, "instatic"), mysqlDir: "/nonexistent",
    actionBinary: join(root, "missing-clp-addons"),
    tempDir: root,
    sqlite3: "sqlite3",
    ...overrides,
  };
}

test("manual stager prune keeps its exact JSON stdout reply", () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-action-test-"));
  const jobsDir = join(root, "jobs");
  const vhostsDir = join(root, "vhosts");
  const tempDir = join(root, "tmp");
  mkdirSync(vhostsDir);
  mkdirSync(tempDir);
  try {
    const output = runAction({
      jobsDir,
      lockDir: join(root, "locks"),
      nginxVhostDir: vhostsDir,
      tempDir,
    }, ["prune"], IDENTITY_STUB);
    expect(output).toBe('{"ok":true,"data":{"removed":0,"stuck":0,"vhostsRecovered":0,"promotionsRecovered":0,"rootsRemoved":0}}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The rules are in test-copy-mail; this is that the action reaches them.
describe("a staging copy's mail through the action", () => {
  const COPY = { id: 2, domain: "stg.example.test", user: "addon-stg", refused: true };

  function box(copies: object[]) {
    const root = mkdtempSync(join(tmpdir(), "clp-stager-mail-"));
    const setting = join(root, "setting");
    writeFileSync(join(root, "postconf"), `#!/bin/sh
case "$1" in
  -h) if [ -e '${setting}' ]; then cat '${setting}'; else echo static:anyone; fi ;;
  -e) printf '%s\\n' "\${2#*=}" > '${setting}' ;;
  -X) rm -f '${setting}' ;;
esac
`, { mode: 0o755 });
    writeFileSync(join(root, "holds.json"), JSON.stringify({ copies }), { mode: 0o600 });
    mkdirSync(join(root, "vhosts"));
    const db = new Database(join(root, "panel.db"));
    db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT)");
    db.run("CREATE TABLE php_settings (site_id INTEGER, php_version TEXT)");
    db.run("INSERT INTO site VALUES (1, 'example.test', 'php', 'live'), (2, 'stg.example.test', 'php', 'addon-stg')");
    db.close();
    writeJob(join(root, "jobs", "20260910T093000Z-a1b2c3"), {
      source: "example.test", target: "stg.example.test", state: "done", "result.json": JSON.stringify({ siteUser: "addon-stg" }),
    });
    const paths = testPaths(root, {
      mail: { smtpConfigFile: join(root, "smtp.conf"), holdsFile: join(root, "holds.json"), lockFile: join(root, "mail.lock"), phpRoot: join(root, "php"), rootUid: process.getuid!() },
    });
    const run = (...argv: string[]) => {
      try {
        return runAction(paths, argv, `${IDENTITY_STUB}\nprocess.env.PATH = ${JSON.stringify(root)} + ":" + process.env.PATH;`);
      } catch (error) {
        return String((error as { stdout?: string }).stdout).trim();
      }
    };
    return {
      root, run, setting: () => existsSync(setting) ? readFileSync(setting, "utf8").trim() : null,
      holds: () => JSON.parse(readFileSync(join(root, "holds.json"), "utf8")).copies,
    };
  }

  test("--hold yes holds it, --hold no lets it send, and a delegated caller may do neither", () => {
    const b = box([]);
    try {
      expect(JSON.parse(b.run("set-mail", "--domain=stg.example.test", "--hold=yes"))).toEqual({ ok: true, data: { copies: [{ domain: "stg.example.test", held: true, by: "stager" }] } });
      expect(b.setting()).toBe("!addon-stg, static:anyone");
      for (const argv of [["set-mail", "--domain=stg.example.test", "--hold=no"], ["mail"]]) {
        expect(JSON.parse(b.run(...argv, "--as-user=someone"))).toEqual({ ok: false, error: `${argv[0]} does not accept --as-user` });
      }
      expect(b.setting()).toBe("!addon-stg, static:anyone");
      expect(JSON.parse(b.run("set-mail", "--domain=stg.example.test", "--hold=no"))).toEqual({ ok: true, data: { copies: [{ domain: "stg.example.test", held: false, by: "stager" }] } });
      expect(b.setting()).toBeNull();
    } finally {
      rmSync(b.root, { recursive: true, force: true });
    }
  });

  test("prune puts a refusal back, forgets a deleted copy, and records a clone while SMTP Relay is on", () => {
    const b = box([COPY, { id: 9, domain: "gone.example.test", user: "addon-gone", refused: true }]);
    const on = box([]);
    writeFileSync(join(on.root, "smtp.conf"), "");
    try {
      b.run("prune");
      expect(b.setting()).toBe("!addon-stg, static:anyone");
      expect(b.holds()).toEqual([COPY]);
      on.run("prune");
      expect(on.setting()).toBeNull();
      expect(on.holds()).toEqual([{ ...COPY, refused: false }]);
    } finally {
      for (const { root } of [b, on]) rmSync(root, { recursive: true, force: true });
    }
  });
});

// The bare-label shorthand the original wrapper script accepted. It is
// expanded in the app rather than in the action binary, which must reject its
// input rather than rewrite it, so this is the only place the rule is
// implemented.
describe("the target shorthand", () => {
  for (const [input, expected, why] of [
    ["stg", "stg.example.com", "a bare label becomes a subdomain of the source"],
    ["staging.other.test", "staging.other.test", "a full hostname is left alone"],
    ["  STG ", "stg.example.com", "case and surrounding space are normalised"],
    ["stg.example.com.", "stg.example.com", "a trailing dot is dropped rather than making an empty label"],
    ["   ", "", "an empty label expands to nothing rather than to the source"],
  ] as const) {
    test(why, () => {
      expect(expandTarget(input, "example.com")).toBe(expected);
    });
  }

  test("a bare label goes under the bare domain of a www site", () => {
    expect(expandTarget("stg", "www.example.com")).toBe("stg.example.com");
    expect(expandTarget("stg", "shop.example.com")).toBe("stg.shop.example.com");
  });

  // The page sends what was typed, so the route's rule decides the site.
  test("the route expands a bare label the page sent as typed", async () => {
    const listSites = stagerService.listSites;
    const startClone = stagerService.startClone;
    const started: string[][] = [];
    stagerService.listSites = async () => [{ domain: "www.example.com", siteType: "php", siteUser: "example", phpVersion: "8.3", application: "WordPress", databases: 1 }];
    stagerService.startClone = async (source, target) => { started.push([source, target]); return { ok: true, data: { job: "job" } }; };
    try {
      const response = await stagerHandle(new Request("https://panel.example/addons/stager/api/clones", {
        method: "POST",
        headers: { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=csrf_token", "x-clp-addons-csrf": "csrf_token", "Content-Type": "application/json" },
        body: JSON.stringify({ source: "www.example.com", target: "  STG ", tls: false }),
      }), "/api/clones", undefined, undefined, { user: "admin", roles: ["ROLE_ADMIN"] });
      expect(response.status).toBe(200);
      expect(started).toEqual([["www.example.com", "stg.example.com"]]);
    } finally {
      stagerService.listSites = listSites;
      stagerService.startClone = startClone;
    }
  });

  // The preview label runs its own copy: the executable keeps no function source.
  test("the page's script expands it the same way", () => {
    const page = { readyState: "loading", addEventListener() {} };
    const expand = new Function("document", `${CLIENT_JS}\nreturn expandTarget;`)(page) as typeof expandTarget;
    expect(CLIENT_JS).not.toContain("[native code]");
    for (const input of ["stg", "staging.other.test", "  STG ", "stg.example.com.", "   ", "", "a.b"]) {
      for (const source of ["example.com", "www.example.com", "shop.example.com"]) {
        expect(expand(input, source)).toBe(expandTarget(input, source));
      }
    }
  });
});

// `site.application` is the one value in the panel write that does not come
// from this addon. It is the *source* site's application name, and CloudPanel
// validates nothing on the way to it: VhostTemplateAddCommand stores
// `trim($input->getOption("name"))` as given, SiteAddPhpCommand copies that
// name into site.application verbatim, and /etc/sudoers.d/cloudpanel lets
// every local account run clpctlWrapper. Interpolating it was a SQL injection
// that escalated to an arbitrary root write, because the read-back runs
// `sqlite3 -readonly` as root and writefile() is compiled in even there.
describe("an application name may never reach SQL as text", () => {
  // Every stock template name on this box, plus the two site.application
  // values that force a character beyond [A-Za-z0-9]: PrestaShop 1.7 the dot,
  // and the stager's own throwaway template names the hyphen and the digits.
  const REAL = [
    "Generic", "WordPress", "Static", "ReverseProxy", "Nodejs", "Python", "WHMCS",
    "WooCommerce", "Laminas", "CakePHP 5", "CodeIgniter 4", "Contao 4", "Drupal 11",
    "Joomla 6", "Laravel 13", "Magento 2", "Matomo 5", "Mautic 7", "Moodle 5",
    "Neos 9", "Nextcloud 34", "OwnCloud 12", "PrestaShop 1.7", "Shopware 6",
    "Slim 4", "Symfony 8", "TYPO3 14", "Yii 2",
    "clp-stager-src2", "clp-stager-20260907T090213Z-56f3aa", "My_App",
  ];

  // The reproduced payloads. The first rewrote site.user to root; the second
  // reached an unrelated row; the third created a root-owned file through
  // writefile() under -readonly.
  const PAYLOADS = [
    "Generic', user = 'root",
    "Generic' WHERE 1=1; UPDATE site SET user = 'root",
    "Generic' AND 1=1; SELECT writefile('/tmp/x','ALL ALL=(ALL) NOPASSWD: ALL'); SELECT '1",
    "Generic'",
    'Generic"',
    "Generic;",
    "Generic--",
    "Generic\nWordPress",
    "Generic`id`",
    "Generic$(id)",
    "",
    " Generic",
    "Generic ",
    "-Generic",
    "../../etc/passwd",
    "x".repeat(65),
  ];

  for (const name of REAL) {
    test(`accepted: ${name}`, () => {
      expect(applicationOk(name)).toBe(true);
    });
  }

  for (const name of PAYLOADS) {
    test(`refused: ${JSON.stringify(name)}`, () => {
      expect(applicationOk(name)).toBe(false);
    });
  }

  // The panel write and the template lookup are where the name meets SQL.
  const panel = () => {
    const root = mkdtempSync(join(tmpdir(), "clp-stager-panel-"));
    const db = new Database(join(root, "panel.db"));
    db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT, application TEXT, vhost_template TEXT, updated_at TEXT)");
    db.run("CREATE TABLE vhost_template (id INTEGER PRIMARY KEY, name TEXT)");
    db.query("INSERT INTO site (domain_name, type, user, application) VALUES (?, ?, ?, ?)").run("stg.example.test", "php", "stg", "Generic");
    db.query("INSERT INTO site (domain_name, type, user, application) VALUES (?, ?, ?, ?)").run("live.example.test", "php", "live", "WordPress");
    db.query("INSERT INTO vhost_template (name) VALUES (?)").run("WordPress");
    db.close();
    const rows = () => {
      const read = new Database(join(root, "panel.db"), { readonly: true });
      try {
        return read.query("SELECT domain_name, user, application FROM site ORDER BY id").all();
      } finally {
        read.close();
      }
    };
    return { root, paths: testPaths(root), rows };
  };

  // The write runs the sqlite3 shell as clp. Stand-ins for runuser and chown
  // let it run as the test's own user, and one for the shell gives the
  // statement the shell's readfile().
  const python = Bun.which("python3");
  const panelWrite = (application: string) => {
    const { root, paths, rows } = panel();
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "runuser"), "#!/bin/sh\nshift 3\nexec \"$@\"\n", { mode: 0o755 });
    writeFileSync(join(bin, "chown"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(bin, "sqlite3"), [
      `#!${python}`,
      "import sqlite3, sys",
      "db = sqlite3.connect(sys.argv[1])",
      "db.create_function('readfile', 1, lambda path: open(path, 'rb').read())",
      "db.executescript(sys.argv[2])",
      "db.commit()",
      "",
    ].join("\n"), { mode: 0o755 });
    const ctx = newRunContext("20260910T120000Z-abcdef", root, { ...paths, sqlite3: join(bin, "sqlite3") });
    ctx.target = "stg.example.test";
    ctx.siteCreated = true;
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    try {
      return { written: panelUpdateSite(ctx, "php", application), rows: rows() };
    } finally {
      process.env.PATH = oldPath;
      rmSync(root, { recursive: true, force: true });
    }
  };
  const BEFORE = [
    { domain_name: "stg.example.test", user: "stg", application: "Generic" },
    { domain_name: "live.example.test", user: "live", application: "WordPress" },
  ];

  test.skipIf(!python)("the panel write stores a real name literally, on the target row only", () => {
    const { written, rows } = panelWrite("PrestaShop 1.7");
    expect(written).toBe(true);
    expect(rows).toEqual([{ ...BEFORE[0]!, application: "PrestaShop 1.7" }, BEFORE[1]!]);
  });

  for (const name of PAYLOADS.slice(0, 3)) {
    test.skipIf(!python)(`the panel write changes no row for ${JSON.stringify(name)}`, () => {
      const { written, rows } = panelWrite(name);
      expect(written).toBe(false);
      expect(rows).toEqual(BEFORE);
    });
  }

  // vhost_template_exists put the same value in a query and doubled the quotes
  // in it, which is sanitizing rather than rejecting. It must now refuse.
  describe("the template-exists lookup", () => {
    test("a name that fails the predicate is reported missing, not escaped", () => {
      const { root, paths } = panel();
      try {
        expect(vhostTemplateExists(paths, "WordPress' OR '1'='1")).toBe(false);
        expect(vhostTemplateExists(paths, "Generic")).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("a legitimate name is still queried", () => {
      const { root, paths } = panel();
      try {
        expect(vhostTemplateExists(paths, "WordPress")).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

// The Instatic action adopts a matching pre-existing reverse-proxy site rather
// than failing, and keeps its own site_created=0 precisely so its cleanup
// never deletes a site that was already serving something. The Stager
// delegates the whole reverse-proxy create to it and used to set
// SITE_CREATED=1 on a zero exit, which threw that answer away twice:
// SITE_CREATED is the only guard on the panel write, and the rollback deleted
// through the same flag.
//
// The answer now crosses in the reply, so the field name is a contract between
// two files that cannot import each other -- which is the thing a test has to
// hold.
describe("a site the job adopted is not a site the job created", () => {
  const stager = () => readFileSync(join(repo, "addons/stager/action.ts"), "utf-8");
  const instatic = () => readFileSync(join(repo, "addons/instatic/action.ts"), "utf-8");

  test("the instatic create reply carries the created-or-adopted answer", () => {
    const src = instatic();
    const createReply = src.slice(src.indexOf("async function cmdCreate"));
    expect(createReply.slice(0, createReply.indexOf("\nasync function cmdUpdate")))
      .toInclude("siteCreatedByAddon: siteCreated");
  });

  test("the stager reads that field rather than trusting the exit status", () => {
    const src = stager();
    expect(src).toInclude("created.data?.siteCreatedByAddon === true");
    const from = src.indexOf("const created = callInstatic");
    const region = src.slice(from, src.indexOf("if (ctx.templateName)", from));
    const field = region.indexOf("created.data?.siteCreatedByAddon === true");
    expect(field).toBeGreaterThanOrEqual(0);
    expect(region.indexOf("ctx.siteCreated = true")).toBeGreaterThan(field);
  });

  // The two unwind questions are separate, because an Instatic clone can have
  // created the instance while adopting the site: that action refuses outright
  // if the container or meta.json already exist, so the container and the data
  // directory are always the job's, and its own delete leaves an adopted site
  // alone while removing them.
  describe("the unwind", () => {
    const unwind = (flags: { siteViaInstatic: boolean; siteCreated: boolean }): string[] => {
      const root = mkdtempSync(join(tmpdir(), "clp-stager-unwind-"));
      try {
        const calls = join(root, "calls");
        writeFileSync(calls, "");
        const shim = (name: string, reply: string) => {
          writeFileSync(join(root, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${reply}`, { mode: 0o755 });
          return join(root, name);
        };
        const ctx = newRunContext("20260910T120000Z-abcdef", root, testPaths(root, {
          clpctl: shim("clpctl", ""),
          actionBinary: shim("clp-addons", "echo '{\"ok\":true}'\n"),
        }));
        ctx.target = "stg.example.test";
        Object.assign(ctx, flags);
        rollbackRun(ctx);
        return readFileSync(calls, "utf8").split("\n").filter(Boolean);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const instaticDelete = "clp-addons action instatic delete --domain stg.example.test --confirm stg.example.test";

    test("removes the instance through Instatic, whose own delete keeps an adopted site", () => {
      expect(unwind({ siteViaInstatic: true, siteCreated: false })).toEqual([instaticDelete]);
      expect(unwind({ siteViaInstatic: true, siteCreated: true })).toEqual([instaticDelete]);
    });

    test("deletes a site only when the job created it", () => {
      expect(unwind({ siteViaInstatic: false, siteCreated: true }))
        .toEqual(["clpctl site:delete --domainName=stg.example.test --force"]);
      expect(unwind({ siteViaInstatic: false, siteCreated: false })).toEqual([]);
    });
  });

  // And the window cmdClone leaves open when it drops the lock before handing
  // the work to systemd is closed where the work actually starts.
  test("the run verb re-checks that the target does not already exist", () => {
    const root = mkdtempSync(join(tmpdir(), "clp-stager-action-test-"));
    try {
      const paths = testPaths(root);
      const db = new Database(paths.panelDb);
      db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT)");
      db.query("INSERT INTO site (domain_name, type, user) VALUES (?, ?, ?)").run("stg.example.test", "php", "stg");
      db.close();
      const id = "20260910T120000Z-abcdef";
      const dir = join(paths.jobsDir, id);
      writeJob(dir, { source: "live.example.test", target: "stg.example.test", state: "queued", step: "queued" });
      expect(() => runAction(paths, ["run", "--job", id], IDENTITY_STUB)).toThrow();
      expect(readFileSync(join(dir, "state"), "utf8").trim()).toBe("failed");
      expect(readFileSync(join(dir, "error"), "utf8"))
        .toContain("a CloudPanel site for stg.example.test appeared after this clone was queued; nothing was changed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

for (const kind of ["clone", "promote"]) test(`a ${kind} whose record no longer validates ends as failed, not queued`, () => {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-action-test-"));
  try {
    const paths = testPaths(root);
    const id = "20260910T120000Z-abcdef";
    const dir = join(paths.jobsDir, id);
    writeJob(dir, { kind, source: "not a domain", target: "stg.example.test", state: "queued", step: "queued" });
    expect(() => runAction(paths, ["run", "--job", id], IDENTITY_STUB)).toThrow();
    expect(readFileSync(join(dir, "state"), "utf8").trim()).toBe("failed");
    expect(readFileSync(join(dir, "error"), "utf8")).toContain("invalid domain");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs `body` with a `runuser` that stays the test's own user, and stand-ins for `commands`. */
function withStubs(body: (root: string) => void, commands: Record<string, string> = {}): void {
  const root = mkdtempSync(join(tmpdir(), "clp-stager-stubs-"));
  const oldPath = process.env.PATH;
  try {
    mkdirSync(join(root, "bin"));
    for (const [name, script] of Object.entries({ runuser: 'shift 3\nexec "$@"', ...commands })) {
      writeFileSync(join(root, "bin", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    }
    process.env.PATH = `${join(root, "bin")}:${oldPath ?? ""}`;
    body(root);
  } finally {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
}

test("the database an application's configuration names is read from one literal value", () => {
  const wp = (code: string) => configuredDatabase("wp-config.php", `<?php\n${code}`);
  expect(wp("define( 'DB_NAME', 'shop' );")).toBe("shop");
  expect(wp("// define('DB_NAME', 'old');\n/* define('DB_NAME', 'older'); */\ndefine(\"DB_NAME\",\"shop\");")).toBe("shop");
  expect(wp("define('DB_NAME', getenv('DB'));")).toBeNull();
  expect(wp("define('DB_NAME', 'a');\ndefine('DB_NAME', 'b');")).toBeNull();
  const env = (text: string) => configuredDatabase(".env", text);
  expect(env("DB_CONNECTION=mysql\nexport DB_DATABASE=\"shop\" # live\n")).toBe("shop");
  expect(env("DB_NAME='shop'\n#DB_DATABASE=old\n")).toBe("shop");
  expect(env("DB_DATABASE=shop # the live one")).toBe("shop");
  for (const text of ["DB_CONNECTION=sqlite\nDB_DATABASE=app", "DB_DATABASE=/srv/app.sqlite", "DB_DATABASE=${NAME}", "DB_DATABASE=", "DB_URL=mysql://x/y\nDB_DATABASE=shop", "APP=1"]) {
    expect(env(text), text).toBeNull();
  }
});

test("a site's database is the one its application uses, and a doubtful one is refused", () => {
  withStubs((root) => {
    const base = join(root, "site");
    const folders = [join(base, "public"), base];
    mkdirSync(folders[0]!, { recursive: true });
    let core: string | null = base;
    const choose = (databases: string[]) => chooseDatabase("shop.example.test", databases, "shop", { "wp-config.php": folders, ".env": folders, core });
    // One database needs no configuration to name it; several do.
    expect(choose([])).toBe("");
    expect(choose(["shop"])).toBe("shop");
    expect(() => choose(["old", "shop"])).toThrow("shop.example.test has 2 databases in CloudPanel (old, shop), and no wp-config.php or .env names the one it uses");
    writeFileSync(join(base, ".env"), "DB_DATABASE=shop\n");
    expect(choose(["old", "shop"])).toBe("shop");
    // The root directory's wp-config.php comes first, and one this cannot read leaves it to the .env.
    writeFileSync(join(folders[0]!, "wp-config.php"), "<?php define('DB_NAME', env('DB_NAME'));");
    expect(choose(["old", "shop"])).toBe("shop");
    writeFileSync(join(folders[0]!, "wp-config.php"), "<?php define('DB_NAME', 'old');");
    expect(choose(["old", "shop"])).toBe("old");
    expect(() => choose(["shop"])).toThrow("shop.example.test's wp-config.php uses the database old, which is not one of the site's databases in CloudPanel (shop)");
    // With no WordPress to read it, it is a leftover.
    core = null;
    expect(choose(["old", "shop"])).toBe("shop");
  });
});

test("a clone's URLs are rewritten from either scheme and with or without www, and none found is told", () => {
  const nowhere = () => false;
  expect(urlReplacements("shop.test", "stg.shop.test", false, nowhere)).toEqual([
    ["https://shop.test", "https://stg.shop.test"], ["http://shop.test", "https://stg.shop.test"],
    ["https://www.shop.test", "https://stg.shop.test"], ["http://www.shop.test", "https://stg.shop.test"],
  ]);
  expect(urlReplacements("www.shop.test", "stg.shop.test", false, nowhere).map(([from]) => from)).toContain("http://shop.test");
  expect(urlReplacements("shop.test", "stg.shop.test", false, (domain) => domain === "www.shop.test")).toHaveLength(2);
  expect(urlReplacements("shop.test", "www.shop.test", false, nowhere)).toHaveLength(2);
  expect(urlReplacements("shop.test", "stg.shop.test", true, nowhere)).toEqual([["shop.test", "stg.shop.test"]]);

  const applySeq = (input: string, pairs: [string, string][]) =>
    pairs.reduce((text, [from, to]) => text.replaceAll(from, to), input);
  for (const [from, to] of [
    ["www.example.com", "example.com.staging.test"],
    ["example.com", "www.example.com.staging.test"],
  ] as const) {
    const pairs = urlReplacements(from, to, false, nowhere);
    expect(applySeq(`https://${from}/about`, pairs)).toBe(`https://${to}/about`);
    expect(applySeq(`http://${from}/about`, pairs)).toBe(`https://${to}/about`);
  }

  withStubs((root) => {
    const urls = urlReplacements("shop.test", "stg.shop.test", false, nowhere);
    expect(runWpSearchReplace("stg", "/srv/site", urls, false)).toEqual({ ok: true, replaced: 7 });
    const calls = readFileSync(join(root, "bin", "calls"), "utf8").trim().split("\n");
    expect(calls).toHaveLength(4);
    expect(calls[1]).toEndWith("search-replace http://shop.test https://stg.shop.test");
    expect(runWpSearchReplace("stg", "/srv/site", [["none", "x"]], true)).toEqual({ ok: true, replaced: 0 });
    expect(runWpSearchReplace("stg", "/srv/site", [["broken", "x"]], false).ok).toBe(false);
  }, {
    wp: `echo "$*" >> "$(dirname "$0")/calls"
case "$*" in *broken*) exit 1;; *"search-replace http://shop.test"*) echo "Success: Made 7 replacements.";; *) echo "Success: Made 0 replacements.";; esac`,
  });
});

test("a .env the clone cannot repoint fails it", () => {
  expect(dotenvProblem("DB_DATABASE=a\nDB_USERNAME=b\nDB_PASSWORD=c\n")).toBeNull();
  expect(dotenvProblem("DB_DATABASE=a\nDB_USERNAME=b\nDB_PASSWORD=c\nDATABASE_URL=mysql://live\n")).toContain("database URL");
  expect(dotenvProblem("DB_DATABASE=a\n")).toContain("DB_USERNAME, DB_PASSWORD");
  const exported = "export DB_DATABASE=live\nexport DB_USERNAME=live\n  DB_PASSWORD = secret\nAPP_KEY=x\n";
  expect(dotenvProblem(exported)).toBeNull();
  expect(rewriteDotenvContent(exported, { name: "stg", user: "stg_u", pass: "p$&1" }))
    .toBe("export DB_DATABASE=stg\nexport DB_USERNAME=stg_u\n  DB_PASSWORD=p$&1\nAPP_KEY=x\n");
});

describe("the clone's wp-config.php", () => {
  const db = { name: "stg_db", user: "stg_user", pass: "s3cret" };

  test("is pointed at the clone's database whatever quotes and spacing it uses", () => {
    const rewritten = rewriteWpConfig([
      `define( 'DB_NAME', 'live_db' );`,
      `define("DB_USER","live_user");`,
      `define(\t'DB_PASSWORD' ,\t"p'a\\"ss" ) ;`,
    ].join("\n"), "stg.example.test", db);
    expect(rewritten).not.toContain("live_");
    expect(rewritten).toContain(`define( 'DB_NAME', 'stg_db' );`);
    expect(rewritten).toContain(`define( 'DB_USER', 'stg_user' );`);
    expect(rewritten).toContain(`define( 'DB_PASSWORD', 's3cret' );`);
    expect(rewritten).toContain(`define( 'WP_HOME', 'https://stg.example.test' );`);
  });

  test("fails rather than keep a credential it cannot rewrite", () => {
    expect(() => rewriteWpConfig([
      `define( 'DB_NAME', getenv('DB_NAME') );`,
      `define( 'DB_USER', 'live_user' );`,
      `define( 'DB_PASSWORD', 'x' );`,
    ].join("\n"), "stg.example.test", db)).toThrow("DB_NAME");
    expect(() => rewriteWpConfig(`define( 'DB_NAME', 'a' );`, "stg.example.test", db)).toThrow("DB_USER");
  });

  test("writes a password with replacement patterns in it literally", () => {
    const rewritten = rewriteWpConfig(
      `define('DB_NAME','a');define('DB_USER','b');define('DB_PASSWORD','c');`,
      "stg.example.test", { ...db, pass: "x$&y$1" },
    );
    expect(rewritten).toContain(`'x$&y$1'`);
  });
});

describe("a clone is pointed at its own database before anything writes to one", () => {
  const LIVE = "<?php\ndefine( 'DB_NAME', 'live' );\ndefine( 'DB_USER', 'live' );\ndefine( 'DB_PASSWORD', 'x' );\n";
  const SETTINGS = "require_once __DIR__ . '/wp-settings.php';\n";
  // As WordPress finds its configuration, with a wp-settings.php that must never run.
  const LOAD = `<?php
define('ABSPATH', __DIR__ . '/');
if (file_exists(ABSPATH . 'wp-config.php')) require_once ABSPATH . 'wp-config.php';
elseif (@file_exists(dirname(ABSPATH) . '/wp-config.php') && !@file_exists(dirname(ABSPATH) . '/wp-settings.php')) require_once dirname(ABSPATH) . '/wp-config.php';
`;
  const CORE = { "wp-load.php": LOAD, "wp-settings.php": "<?php file_put_contents(__DIR__ . '/loaded', ''); exit;" };
  // Stand-ins answer as the real ones do: the mark they were given, then JSON.
  const php = (name: string, user = "stg_u", ownPassword = true) => `for last; do :; done; echo "$last[\\"${name}\\",\\"${user}\\",${ownPassword}]"`;
  const wp = (name: string) => `echo "$*" >> "$(dirname "$0")/calls"
case "$*" in *" eval "*) printf '%s["${name}"]\\n' "$(echo "$*" | grep -o '[0-9a-f]\\{24\\}')";; *) echo "Success: Made 1 replacement.";; esac`;

  /** What a clone of `files` came to: its error, its notes, its files and what WP-CLI was asked to do. */
  const repoint = (given: Record<string, string>, commands: Record<string, string>, srcRoot = "shop.test") => {
    const files = "wp-config.php" in given && !("wp/wp-load.php" in given) ? { ...CORE, ...given } : given;
    let outcome = { error: "", notes: [] as string[], left: {} as Record<string, string | null>, replaced: false };
    withStubs((root) => {
      const site = join(root, "site");
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(join(site, name, ".."), { recursive: true });
        writeFileSync(join(site, name), content);
      }
      const dir = join(root, "job");
      writeJob(dir, { state: "running" });
      const ctx = Object.assign(newRunContext("20260910T120000Z-abcdef", dir, testPaths(root)), {
        source: "shop.test", target: "stg.shop.test", srcRoot, srcDb: "live", stgUser: "stg", phpVersion: "8.3",
        stgDbName: "stg_db", stgDbUser: "stg_u", stgDbPass: "secret",
      });
      let error = "";
      try { repointClone(ctx, site); } catch (failure) { error = (failure as Error).message; }
      const calls = join(root, "bin", "calls");
      outcome = {
        error, notes: ctx.notes,
        left: Object.fromEntries(Object.keys(files).map((name) => [name, existsSync(join(site, name)) ? readFileSync(join(site, name), "utf8") : null])),
        replaced: existsSync(calls) && readFileSync(calls, "utf8").includes("search-replace"),
      };
    }, commands);
    return outcome;
  };

  test("URLs are rewritten once PHP and WP-CLI both name the clone's database", () => {
    const done = repoint({ "wp-config.php": LIVE + SETTINGS }, { "php8.3": php("stg_db"), wp: wp("stg_db") });
    expect(done).toMatchObject({ error: "", notes: [], replaced: true });
    expect(done.left["wp-config.php"]).toContain("'stg_db'");
  });

  test("a configuration that still leads to the live database fails the clone, whatever its text says", () => {
    const done = repoint({ "wp-config.php": LIVE + SETTINGS }, { "php8.3": php("live", "live"), wp: wp("stg_db") });
    expect(done.error).toContain("still uses the database live and the database user live after it was rewritten");
    expect(done.replaced).toBe(false);
    expect(repoint({ "wp-config.php": LIVE + SETTINGS }, { "php8.3": php("stg_db", "live"), wp: wp("stg_db") }).error).toContain("still uses the database user live");
    expect(repoint({ "wp-config.php": LIVE + SETTINGS }, { "php8.3": php("stg_db", "stg_u", false), wp: wp("stg_db") }).error).toContain("still uses another database password");
  });

  test("a configuration PHP cannot run fails the clone", () => {
    const done = repoint({ "wp-config.php": LIVE + SETTINGS }, { "php8.3": "echo 'Parse error' >&2; exit 255", wp: wp("stg_db") });
    expect(done.error).toContain("could not tell which database the clone's wp-config.php uses (it stopped with exit code 255)");
    expect(done.replaced).toBe(false);
  });

  test("a WordPress that connects elsewhere fails the clone, and one that does not load keeps its URLs", () => {
    const elsewhere = repoint({ "wp-config.php": LIVE + SETTINGS }, { "php8.3": php("stg_db"), wp: wp("live") });
    expect(elsewhere.error).toContain("connects to the database live instead of its own");
    expect(elsewhere.replaced).toBe(false);
    const broken = repoint({ "wp-config.php": LIVE + SETTINGS }, { "php8.3": php("stg_db"), wp: "echo 'Error: critical' >&2; exit 1" });
    expect(broken.error).toBe("");
    expect(broken.notes.join()).toContain("wp-cli could not load the clone (it stopped with exit code 1)");
  });

  test("every configuration file that names the live database is rewritten, and others are left alone", () => {
    const env = "DB_DATABASE=live\nDB_USERNAME=live\nDB_PASSWORD=x\n";
    const both = repoint({ "wp-config.php": LIVE + SETTINGS, ".env": env }, { "php8.3": php("stg_db"), wp: wp("stg_db") });
    expect(both.left[".env"]).toBe("DB_DATABASE=stg_db\nDB_USERNAME=stg_u\nDB_PASSWORD=secret\n");
    const other = repoint({ "wp-config.php": LIVE + SETTINGS, ".env": "API_KEY=1\n" }, { "php8.3": php("stg_db"), wp: wp("stg_db") });
    expect(other).toMatchObject({ error: "", replaced: true, left: { ".env": "API_KEY=1\n" } });
  });

  test("a second configuration file that cannot be rewritten is told and does not fail the clone", () => {
    const beside = (env: string) => repoint({ "wp-config.php": LIVE + SETTINGS, ".env": env }, { "php8.3": php("stg_db"), wp: wp("stg_db") });
    for (const env of ["DB_NAME=live\n", "DB_DATABASE=live\n", "DATABASE_URL=mysql://live:x@localhost/live?charset=utf8\n"]) {
      const done = beside(env);
      expect(done).toMatchObject({ error: "", replaced: true, left: { ".env": env } });
      expect(done.notes.join()).toContain(".env on the clone also names shop.test's database");
    }
    expect(beside("APP_NAME=live\nMAIL_FROM=info@live\n").notes).toEqual([]);
  });

  test("a wp-config.php the first one includes is rewritten and not judged on its own", () => {
    withStubs((root) => {
      const site = join(root, "site");
      mkdirSync(join(site, "public"), { recursive: true });
      writeFileSync(join(site, "wp-config.php"), LIVE);
      writeFileSync(join(site, "public", "wp-config.php"), LIVE + SETTINGS);
      for (const [name, content] of Object.entries(CORE)) writeFileSync(join(site, "public", name), content);
      const dir = join(root, "job");
      writeJob(dir, { state: "running" });
      const ctx = Object.assign(newRunContext("20260910T120000Z-abcdef", dir, testPaths(root)), {
        source: "shop.test", target: "stg.shop.test", srcRoot: "shop.test/public", srcDb: "live", stgUser: "stg", phpVersion: "8.3",
        stgDbName: "stg_db", stgDbUser: "stg_u", stgDbPass: "secret",
      });
      repointClone(ctx, site);
      const parent = readFileSync(join(site, "wp-config.php"), "utf8");
      expect(parent).toContain("'stg_db'");
      expect(parent).not.toContain("WP_HOME");
      expect(readFileSync(join(site, "public", "wp-config.php"), "utf8")).toContain("WP_HOME");
      expect(readFileSync(join(root, "bin", "asked"), "utf8").trim().split("\n")).toEqual([join(site, "public")]);
    }, { "php8.3": `echo "$6" >> "$(dirname "$0")/asked"; ${php("stg_db")}`, wp: wp("stg_db") });
  });

  test("a check that fails is not believed, and the job does not repeat what it says", () => {
    const files = { "wp-config.php": LIVE + SETTINGS };
    const late = repoint(files, { "php8.3": `${php("stg_db")}; exit 255`, wp: wp("stg_db") });
    expect(late.error).toContain("could not tell which database");
    const said = repoint(files, { "php8.3": `echo "PHP Parse error: unexpected identifier \\"hunter2\\" in /home/stg/wp-config.php on line 4" >&2; echo "#0 connect('hunter2')" >&2; exit 255`, wp: wp("stg_db") });
    expect(said.error).toContain("(PHP stopped with a parse error in wp-config.php on line 4)");
    expect(said.error).not.toContain("hunter2");
  });

  test("Laravel's cached configuration, which would override the .env, is removed", () => {
    const done = repoint({ ".env": "DB_DATABASE=live\nDB_USERNAME=live\nDB_PASSWORD=x\n", "bootstrap/cache/config.php": "<?php return ['database' => 'live'];" }, {});
    expect(done.error).toBe("");
    expect(done.left["bootstrap/cache/config.php"]).toBeNull();
    expect(done.notes.join()).toContain("cached Laravel configuration");
  });

  test.skipIf(!Bun.which("php"))("a clone whose wp-config.php includes the one above it is judged by what PHP makes of both", () => {
    const clone = (parent: string) => {
      let outcome = { error: "", notes: [] as string[], parent: "" };
      withStubs((root) => {
        const site = join(root, "site");
        mkdirSync(join(site, "public"), { recursive: true });
        writeFileSync(join(site, "wp-config.php"), parent);
        // Its own credentials only count when the file above sets none.
        writeFileSync(join(site, "public", "wp-config.php"), `<?php\nrequire_once dirname(__DIR__) . '/wp-config.php';\nif (!defined('DB_NAME')) {\n${LIVE.replace("<?php\n", "")}}\n${SETTINGS}`);
        for (const [name, content] of Object.entries(CORE)) writeFileSync(join(site, "public", name), content);
        const dir = join(root, "job");
        writeJob(dir, { state: "running" });
        const ctx = Object.assign(newRunContext("20260910T120000Z-abcdef", dir, testPaths(root)), {
          source: "shop.test", target: "stg.shop.test", srcRoot: "shop.test/public", srcDb: "live", stgUser: "stg", phpVersion: "8.3",
          stgDbName: "stg_db", stgDbUser: "stg_u", stgDbPass: "secret",
        });
        let error = "";
        try { repointClone(ctx, site); } catch (failure) { error = (failure as Error).message; }
        outcome = { error, notes: ctx.notes, parent: readFileSync(join(site, "wp-config.php"), "utf8") };
      }, { "php8.3": `exec php "$@"`, wp: wp("stg_db") });
      return outcome;
    };
    const literal = clone(LIVE);
    expect(literal).toMatchObject({ error: "", notes: [] });
    expect(literal.parent).toContain("'stg_db'");
    // One the rewrite cannot read still leads to the live database, so the clone fails.
    expect(clone(LIVE.replace("'live'", "'li' . 've' /* 'live' */")).error).toContain("still uses the database live");
  });

  test.skipIf(!Bun.which("php"))("PHP itself says which database a wp-config.php uses", () => {
    withStubs((root) => {
      const web = join(root, "public");
      mkdirSync(web);
      for (const [name, content] of Object.entries(CORE)) writeFileSync(join(web, name), content);
      writeFileSync(join(web, "local.php"), "<?php define('DB_NAME', 'live'); define('DB_USER', 'live');");
      writeFileSync(join(web, "common.php"), "<?php require_once ABSPATH . 'wp-settings.php';");
      const file = join(web, "wp-config.php");
      const ask = (config: string, path = file, password = "secret") => {
        for (const other of [file, join(root, "wp-config.php")]) rmSync(other, { force: true });
        writeFileSync(path, config);
        const check = evaluatedDatabase("stg", "php", web, web, "stg.shop.test", password);
        // WordPress's own file is back, and never ran.
        expect(readFileSync(join(web, "wp-settings.php"), "utf8")).toBe(CORE["wp-settings.php"]);
        expect(existsSync(join(web, "loaded"))).toBe(false);
        return check;
      };
      const uses = (config: string, path = file) => {
        const check = ask(config, path);
        return check.ok ? `${check.name}/${check.user}` : `? ${check.reason}`;
      };
      const own = "define('DB_NAME', 'stg_db'); define('DB_USER', 'stg_u');\n";
      const settings = "if (!defined('ABSPATH')) define('ABSPATH', __DIR__ . '/');\nrequire_once ABSPATH . 'wp-settings.php';\n";
      expect(uses(`<?php\n${own}${settings}`)).toBe("stg_db/stg_u");
      expect(uses(`<?php\ndeclare(strict_types=1);\n${own}${settings}`)).toBe("stg_db/stg_u");
      expect(uses(`<?php\n// ${own}DEFINE ('DB_NAME', 'live');\nconst DB_USER = 'live';\n${settings}`)).toBe("live/live");
      expect(uses(`<?php\nrequire_once __DIR__ . '/local.php';\nif (!defined('DB_NAME')) { ${own} }\n${settings}`)).toBe("live/live");
      expect(uses(`<?php\nif ($_SERVER['HTTP_HOST'] === 'stg.shop.test') { ${own} } else { require 'local.php'; }\n${settings}`)).toBe("stg_db/stg_u");
      expect(uses(`<?php\n${own}`)).toBe("? it does not load wp-settings.php");
      // Its globals are WordPress's own, and so is ABSPATH when it lies above the root directory.
      expect(uses(`<?php\n$env = 'live';\nfunction pick() { global $env; return $env ?: 'stg_db'; }\ndefine('DB_NAME', pick());\ndefine('DB_USER', $GLOBALS['env']);\n${settings}`)).toBe("live/live");
      expect(uses(`<?php\nif (is_file(ABSPATH . 'local.php') && is_file($_SERVER['DOCUMENT_ROOT'] . '/local.php')) require ABSPATH . 'local.php';\nelse { ${own} }\n${settings}`, join(root, "wp-config.php"))).toBe("live/live");
      // However it loads WordPress, itself or through another file.
      for (const load of [
        "@require_once ABSPATH . 'wp-settings.php';", "defined('DB_NAME') && require_once(ABSPATH . 'wp-settings.php');",
        "$ok = is_file(ABSPATH . 'wp-settings.php') ? require_once ABSPATH . 'wp-settings.php' : false;", "$all = [require_once ABSPATH . 'wp-settings.php'];",
        "$path = ABSPATH . 'wp-settings.php'; require_once $path;", "require_once __DIR__ . '/common.php';",
      ]) expect(uses(`<?php\n${own}${load}\n`)).toBe("stg_db/stg_u");
      expect(uses(`<?php\n(@include __DIR__ . '/local.php') && require_once(ABSPATH . 'wp-settings.php');\n`)).toBe("live/live");
      expect(uses(`<?php\nob_start(function ($out) { return strtoupper(strrev($out)); });\n${own}${settings}`)).toBe("stg_db/stg_u");
      const full = `<?php\n${own}define('DB_PASSWORD', 'secret');\n${settings}`;
      expect(ask(full)).toMatchObject({ ok: true, ownPassword: true });
      expect(ask(full, file, "other")).toMatchObject({ ok: true, ownPassword: false });
      const said = ask(`<?php\nthrow new Exception("Can't connect to mysql://shop:hunter2@db/shop");\n`);
      expect(said.ok ? "" : said.reason).toBe("PHP stopped with a fatal error in wp-config.php on line 2");
      expect(JSON.stringify(said)).not.toContain("hunter2");
      // A linked wp-load.php runs the WordPress it leads to, so that one gets the stand-in.
      const shared = join(root, "shared");
      mkdirSync(shared);
      for (const [name, content] of Object.entries({ ...CORE, "wp-config.php": full.replace("'stg_db'", "'live'") })) writeFileSync(join(shared, name), content);
      rmSync(join(web, "wp-load.php"));
      symlinkSync("../shared/wp-load.php", join(web, "wp-load.php"));
      expect(ask(full)).toMatchObject({ ok: true, name: "live" });
      expect(existsSync(join(shared, "loaded"))).toBe(false);
      expect(readFileSync(join(shared, "wp-settings.php"), "utf8")).toBe(CORE["wp-settings.php"]);
      rmSync(join(web, "wp-load.php"));
      writeFileSync(join(web, "wp-load.php"), LOAD);
      // A read-only directory, as on hardened sites, stays one.
      chmodSync(web, 0o555);
      writeFileSync(file, full);
      expect(evaluatedDatabase("stg", "php", web, web, "stg.shop.test", "secret")).toMatchObject({ ok: true, name: "stg_db" });
      expect(statSync(web).mode & 0o777).toBe(0o555);
      chmodSync(web, 0o755);
    });
  });

  test("a WordPress below the root directory is the one that is pointed at the clone's database", () => {
    const index = "<?php\ndefine('WP_USE_THEMES', true);\nrequire __DIR__ . '/wp/wp-blog-header.php';\n";
    const below = { "index.php": index, "wp/wp-load.php": LOAD, "wp/wp-settings.php": "<?php" };
    const commands = { "php8.3": `echo "$6 $7" >> "$(dirname "$0")/calls"; ${php("stg_db")}`, wp: wp("stg_db") };
    const beside = repoint({ ...below, "wp/wp-config.php": LIVE + SETTINGS }, commands);
    expect(beside).toMatchObject({ error: "", notes: [], replaced: true });
    expect(beside.left["wp/wp-config.php"]).toContain("'stg_db'");
    expect(beside.left["wp/wp-config.php"]).toContain("define( 'WP_SITEURL', 'https://stg.shop.test/wp' );");
    // An unused one above it is rewritten too, but it is not the site's.
    const both = repoint({ ...below, "wp/wp-config.php": LIVE + SETTINGS, "wp-config.php": LIVE }, commands);
    expect(both.left["wp/wp-config.php"]).toContain("WP_HOME");
    expect(both.left["wp-config.php"]).toContain("'stg_db'");
    expect(both.left["wp-config.php"]).not.toContain("WP_HOME");
    // Nor is a whole WordPress left above it, or one only a comment names.
    const moved = repoint({ ...CORE, ...below, "index.php": index.replace("require", "$x = '//'; // It's no longer require '/old/wp-blog-header.php';\nrequire"), "old/wp-load.php": LOAD, "wp/wp-config.php": LIVE + SETTINGS, "wp-config.php": LIVE + SETTINGS }, commands);
    expect(moved.left["wp/wp-config.php"]).toContain("WP_HOME");
    expect(moved.left["wp-config.php"]).not.toContain("WP_HOME");
    // The addresses another one sets already are the clone's too.
    const addresses = repoint({ ...below, "wp/wp-config.php": LIVE + SETTINGS, "wp-config.php": `${LIVE}define('WP_SITEURL', 'https://shop.test/wp');\n` }, commands);
    expect(addresses.left["wp-config.php"]).toEndWith("define( 'WP_SITEURL', 'https://stg.shop.test/wp' );\n");
    expect(addresses.left["wp-config.php"]).not.toContain("WP_HOME");
  });

  test("a configuration between the root directory and the site's is found, and Laravel's goes before one in public", () => {
    const env = "DB_DATABASE=live\nDB_USERNAME=live\nDB_PASSWORD=x\n";
    const cache = "current/bootstrap/cache/config.php";
    const deep = repoint({ "current/.env": env, [cache]: "<?php return [];" }, {}, "shop.test/current/public/");
    expect(deep.error).toBe("");
    expect(deep.left["current/.env"]).toContain("DB_DATABASE=stg_db");
    expect(deep.left[cache]).toBeNull();
    const url = repoint({ "public/.env": env, ".env": "DATABASE_URL=mysql://live:x@127.0.0.1/live\n" }, {}, "shop.test/public");
    expect(url.error).toContain("database URL");
  });

  test("a wp-config.php without a WordPress fails the clone, unless a .env is what the site uses", () => {
    const alone = { "wp-load.php": "", "wp-config.php": LIVE + SETTINGS };
    withStubs((root) => {
      expect(evaluatedDatabase("stg", "php", root, root, "stg.shop.test", "secret")).toEqual({ ok: false, reason: "there is no WordPress in its root directory" });
    });
    withStubs((root) => {
      writeFileSync(join(root, "wp-load.php"), LOAD);
      expect(evaluatedDatabase("stg", "php", root, root, "stg.shop.test", "secret")).toEqual({ ok: false, reason: "its wp-settings.php could not be moved aside" });
    });
    expect(repoint({ ...alone, "public/index.php": "", ".env": "DB_DATABASE=live\nDB_USERNAME=live\nDB_PASSWORD=x\n" }, {}, "shop.test/public")).toMatchObject({ error: "", replaced: false });
  });
});

test("runTarCopy sets LC_ALL=C after runuser so unread counts do not vanish under localized tar", async () => {
  const realTar = Bun.which("tar");
  expect(realTar).toBeTruthy();
  const root = mkdtempSync(join(tmpdir(), "clp-stager-tar-locale-"));
  const bin = join(root, "bin");
  const src = join(root, "src");
  const dst = join(root, "dst");
  mkdirSync(bin);
  mkdirSync(src);
  mkdirSync(dst);
  writeFileSync(join(src, "index.html"), "ok\n");
  // Simulate PAM setting a German locale during runuser's privilege switch.
  writeFileSync(join(bin, "runuser"), [
    "#!/bin/sh",
    "shift 3",
    "export LC_ALL=de_DE.UTF-8 LANG=de_DE.UTF-8",
    "exec \"$@\"",
    "",
  ].join("\n"), { mode: 0o755 });
  // Stand in for a localized GNU tar whose warning text varies with LC_ALL.
  writeFileSync(join(bin, "tar"), [
    "#!/bin/sh",
    "case \" $* \" in",
    "  *\" -cf \"*)",
    "    if [ \"${LC_ALL:-}\" = \"C\" ]; then",
    "      printf 'tar: ./secret: Warning: Cannot open: Permission denied\\n' >&2",
    "    else",
    "      printf 'tar: ./secret: Warnung: Kann nicht oeffnen: Keine Berechtigung\\n' >&2",
    "    fi",
    "    ;;",
    "esac",
    `exec ${JSON.stringify(realTar)} "$@"`,
    "",
  ].join("\n"), { mode: 0o755 });

  const oldPath = process.env.PATH;
  const oldLcAll = process.env.LC_ALL;
  const oldLang = process.env.LANG;
  process.env.PATH = `${bin}:${oldPath ?? ""}`;
  process.env.LC_ALL = "de_DE.UTF-8";
  process.env.LANG = "de_DE.UTF-8";
  try {
    const result = await runTarCopy(src, "srcuser", dst, "dstuser");
    expect(result).toEqual({ code: 0, unread: 1 });
    expect(readFileSync(join(dst, "index.html"), "utf8")).toBe("ok\n");
  } finally {
    process.env.PATH = oldPath;
    if (oldLcAll === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = oldLcAll;
    if (oldLang === undefined) delete process.env.LANG;
    else process.env.LANG = oldLang;
    rmSync(root, { recursive: true, force: true });
  }
});
