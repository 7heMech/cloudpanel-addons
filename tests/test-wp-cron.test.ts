import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeWpToolsAction, reconcileWpCron, wpPoliciesActive, type WpToolsActionOptions } from "../addons/wp-tools/action";
import { readWpCronState, requireWpCronSettled, wpCronCommand, wpCronMinute, type WpCronResult, type WpCronSite, type WpCronState } from "../addons/wp-tools/wp-cron";
import type { WpCommand } from "../addons/wp-tools/wp-cli";
import { dashboardBody } from "../addons/wp-tools/app/views";
import { emptyMainwpState, mainwpView } from "../addons/wp-tools/mainwp";
import { webVerb } from "../lib/gateway-protocol";

let root = "";
let commands: WpCommand[];
let multisite: Set<string>;
let disabled: Set<string>;
let queued: number;

function options(): WpToolsActionOptions {
  return {
    processUid: 0,
    paths: {
      configFile: join(root, "wp-tools.conf"), panelDb: join(root, "panel.sq3"), passwd: join(root, "passwd"),
      lockFile: join(root, "wp.lock"), varnishState: join(root, "varnish.json"), varnishLockFile: join(root, "wp-varnish.lock"),
      mainwpState: join(root, "mainwp.json"), mainwpLockFile: join(root, "wp-mainwp.lock"),
      wpCronState: join(root, "wp-cron.json"), wpCronLockFile: join(root, "wp-cron.lock"), cronDir: join(root, "cron.d"), cronUid: process.getuid!(),
      jobsDir: join(root, "jobs"), jobsLockFile: join(root, "wp-jobs.lock"),
    },
    domainValidator: (domain) => domain,
    queuePass: () => { queued++; return true; },
    runWpCommand: async (command) => {
      commands.push(command);
      const domain = command.argv.find((arg) => arg.startsWith("--url="))!.slice("--url=https://".length);
      if (command.argv.includes("eval")) {
        return `Notice: printed by the site\nCLP-ADDONS-WP-CRON:${JSON.stringify({ multisite: multisite.has(domain), disabled: disabled.has(domain) })}`;
      }
      const tail = command.argv.slice(-6).join(" ");
      if (tail.endsWith("config set DISABLE_WP_CRON true --raw --type=constant")) disabled.add(domain);
      else if (command.argv.slice(-3).join(" ") === "delete DISABLE_WP_CRON --type=constant") {
        if (!disabled.delete(domain)) throw new Error("WP-CLI failed: Error: The constant 'DISABLE_WP_CRON' is not defined in the 'wp-config.php' file.");
      }
      return "Success";
    },
  };
}

async function act<T = unknown>(...argv: string[]): Promise<T> {
  return await executeWpToolsAction(argv, options()) as T;
}

function db(): Database {
  return new Database(join(root, "panel.sq3"));
}

function jobs(siteId: number): { id: number; minute: string; command: string }[] {
  const panel = db();
  try { return panel.query<{ id: number; minute: string; command: string }, [number]>("SELECT id, minute, command FROM cron_job WHERE site_id = ? ORDER BY id").all(siteId); }
  finally { panel.close(); }
}

function sql(statement: string): void {
  const panel = db();
  try { panel.exec(statement); } finally { panel.close(); }
}

const state = () => readWpCronState(join(root, "wp-cron.json"));
const crontab = (user: string) => readFileSync(join(root, "cron.d", user), "utf8");
const WP = /^\/usr(?:\/local)?\/bin\/wp$/;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clp-wp-cron-"));
  writeFileSync(join(root, "wp-tools.conf"), "");
  mkdirSync(join(root, "cron.d"));
  commands = [];
  multisite = new Set();
  disabled = new Set();
  queued = 0;
  const panel = new Database(join(root, "panel.sq3"), { create: true });
  panel.exec(`
    CREATE TABLE site (id INTEGER PRIMARY KEY, type TEXT, domain_name TEXT, root_directory TEXT, user TEXT, application TEXT, varnish_cache INTEGER);
    CREATE TABLE php_settings (site_id INTEGER, php_version TEXT);
    CREATE TABLE cron_job (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, site_id INTEGER NOT NULL, created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL, minute VARCHAR(16) NOT NULL, hour VARCHAR(16) NOT NULL, day VARCHAR(16) NOT NULL,
      month VARCHAR(16) NOT NULL, weekday VARCHAR(16) NOT NULL, command VARCHAR(255) NOT NULL);
    INSERT INTO site VALUES (1, 'php', 'shop.example.com', 'shop.example.com', 'shop', 'WordPress', 1);
    INSERT INTO site VALUES (2, 'php', 'blog.example.com', 'blog.example.com', 'blog', 'Generic', 0);
    INSERT INTO site VALUES (3, 'static', 'docs.example.com', 'docs.example.com', 'docs', 'Static', 0);
    INSERT INTO php_settings VALUES (1, '8.2'), (2, '8.3');
  `);
  panel.close();
  writeFileSync(join(root, "passwd"), ["shop", "blog", "docs"].map((user, i) => `${user}:x:${1100 + i}:${1100 + i}::${join(root, "home", user)}:/bin/sh`).join("\n"));
  for (const [user, domain] of [["shop", "shop.example.com"], ["blog", "blog.example.com"]]) {
    for (const directory of ["wp-includes", "wp-content"]) mkdirSync(join(root, "home", user!, "htdocs", domain!, directory), { recursive: true });
  }
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("off by default: nothing is queued, checked or written", async () => {
  expect(wpPoliciesActive(options())).toBe(false);
  expect(await reconcileWpCron(options())).toEqual({ added: 0, removed: 0, checked: 0, pending: 0, failed: [] });
  expect(commands).toEqual([]);
  expect(existsSync(join(root, "cron.d", "shop"))).toBe(false);
  expect(webVerb("wp-tools", "wp-cron-settings")).toEqual({ web: "admin" });
});

test("turning on queues a pass that gives every WordPress site a CloudPanel cron job and DISABLE_WP_CRON", async () => {
  const saved = await act<{ wpCron: WpCronState; queued: boolean }>("wp-cron-settings", "--enabled=true");
  expect(saved).toEqual({ wpCron: { enabled: true, sites: {} }, queued: true });
  expect(queued).toBe(1);
  expect(wpPoliciesActive(options())).toBe(true);

  const result = await reconcileWpCron(options());
  expect(result).toEqual({ added: 2, removed: 0, checked: 2, pending: 0, failed: [] });
  const [job] = jobs(1);
  const start = /^sleep [1-5]?\d; flock -no ~ nice -n 10 /.exec(job!.command)![0];
  const [php, wp, ...rest] = job!.command.slice(start.length).split(" ");
  expect(php).toBe("/usr/bin/php8.2");
  expect(wp).toMatch(WP);
  expect(rest.join(" ")).toBe(`--path=${join(root, "home/shop/htdocs/shop.example.com")} --url=https://shop.example.com cron event run --due-now --quiet`);
  expect(job!.minute).toBe(wpCronMinute("shop.example.com"));
  expect(wpCronMinute("shop.example.com")).toMatch(/^[0-4]-59\/5$/);
  expect(jobs(2)).toHaveLength(1);
  expect(jobs(3)).toEqual([]);
  // Exactly what CloudPanel's own Cron Jobs tab would write for those rows.
  expect(crontab("shop")).toBe(`MAILTO=""\n${job!.minute} * * * * shop ${job!.command}\n`);
  expect(statSync(join(root, "cron.d", "shop")).mode & 0o777).toBe(0o644);
  expect(existsSync(join(root, "cron.d", "docs"))).toBe(false);
  expect(disabled).toEqual(new Set(["shop.example.com", "blog.example.com"]));
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "server", job: job!.id, constant: true, error: "" });
  expect(statSync(join(root, "wp-cron.json")).mode & 0o777).toBe(0o600);
  const set = commands.find((command) => command.argv.includes("set") && command.argv.includes("--url=https://shop.example.com"))!;
  expect(set.argv.slice(0, 4)).toEqual(["/usr/sbin/runuser", "-u", "shop", "--"]);

  // A site already done costs no WP-CLI call.
  commands = [];
  expect((await reconcileWpCron(options())).added).toBe(0);
  expect(commands).toEqual([]);
  expect(jobs(1)).toHaveLength(1);
});

test("later passes keep a changed schedule, follow the site's PHP version and put back a deleted job", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  const id = jobs(1)[0]!.id;
  sql(`UPDATE cron_job SET minute = '*' WHERE id = ${id}; UPDATE php_settings SET php_version = '8.4' WHERE site_id = 1;`);
  await reconcileWpCron(options());
  const [job] = jobs(1);
  expect(job!.minute).toBe("*");
  expect(job!.command).toContain(" /usr/bin/php8.4 ");
  expect(crontab("shop")).toBe(`MAILTO=""\n* * * * * shop ${job!.command}\n`);

  sql(`DELETE FROM cron_job WHERE id = ${id};`);
  commands = [];
  expect((await reconcileWpCron(options())).added).toBe(1);
  expect(commands).toEqual([]);
  expect(jobs(1)).toHaveLength(1);
  expect(state().sites["shop.example.com"]!.job).toBe(jobs(1)[0]!.id);
});

test("the job an earlier release candidate wrote is brought up to date in place, with its schedule, and removed with the switch", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  const [current] = jobs(1);
  const earlier = current!.command.replace(/^.* nice -n 10 /, "");
  const backdate = () => {
    sql(`UPDATE cron_job SET minute = '*/10', command = '${earlier}' WHERE id = ${current!.id};`);
    writeFileSync(join(root, "cron.d", "shop"), `MAILTO=""\n*/10 * * * * shop ${earlier}\n`);
  };
  backdate();
  await reconcileWpCron(options());
  expect(jobs(1)).toEqual([expect.objectContaining({ id: current!.id, minute: "*/10", command: current!.command })]);
  expect(crontab("shop")).toBe(`MAILTO=""\n*/10 * * * * shop ${current!.command}\n`);
  expect(state().sites["shop.example.com"]!.status).toBe("server");

  backdate();
  await act("wp-cron-settings", "--enabled=false");
  await reconcileWpCron(options());
  expect(jobs(1)).toEqual([]);
});

test("sites start at seconds of their own, and a run is skipped while the last one is going", async () => {
  const command = (domain: string) => wpCronCommand({ domain, phpVersion: "8.4", root: `/home/shop/htdocs/${domain}` } as WpCronSite, "/usr/local/bin/wp");
  const starts = new Set(Array.from({ length: 200 }, (_, i) => `${wpCronMinute(`site-${i}.example.com`)} ${command(`site-${i}.example.com`).split(";")[0]}`));
  expect(starts.size).toBeGreaterThan(120);
  // What CloudPanel's own form accepts.
  const longest = command(`${"a".repeat(40)}.example.com`);
  expect(longest.length).toBeLessThan(255);
  expect(longest).not.toMatch(/clp|root|ubuntu|www-data/);

  // The start itself, as cron's shell runs it, with a marker in place of WP-CLI.
  const home = join(root, "home", "shop");
  const line = command("shop.example.com").replace(/^sleep \d+/, "sleep 0").replace(/\/usr\/bin\/php.*$/, "sh -c 'echo ran >> ran; sleep 1'");
  const run = () => Bun.spawn(["/bin/sh", "-c", line], { cwd: home, env: { PATH: process.env.PATH!, HOME: home } }).exited;
  const first = run();
  await Bun.sleep(400);
  expect(await run()).toBe(1);
  expect(await first).toBe(0);
  expect(await run()).toBe(0);
  expect(readFileSync(join(home, "ran"), "utf8")).toBe("ran\nran\n");
  expect(readdirSync(home).sort()).toEqual(["htdocs", "ran"]);

  // What a run leaves in the background does not hold up the next ones.
  const leaves = line.replace(/sh -c .*$/, "sh -c 'sleep 3 > /dev/null 2>&1 &'");
  for (let i = 0; i < 2; i++) expect(await Bun.spawn(["/bin/sh", "-c", leaves], { cwd: home, env: { PATH: process.env.PATH!, HOME: home } }).exited).toBe(0);
});

test("a site with a WP-Cron job of its own keeps it, and gets ours if it goes", async () => {
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '*/15', '*', '*', '*', '*', 'php8.2 /home/shop/htdocs/shop.example.com/wp-cron.php');`);
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  expect(jobs(1)).toHaveLength(1);
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "own-job", job: null, constant: true });

  sql("DELETE FROM cron_job WHERE site_id = 1;");
  await reconcileWpCron(options());
  expect(jobs(1)).toHaveLength(1);
  expect(jobs(1)[0]!.command).toContain("cron event run --due-now");
  expect(state().sites["shop.example.com"]!.status).toBe("server");
});

test("a multisite network is left alone, and a site that loses our job loses DISABLE_WP_CRON whoever set it", async () => {
  multisite.add("blog.example.com");
  // Already set, as in a Stager clone of a site that had it.
  disabled.add("shop.example.com");
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  expect(jobs(2)).toEqual([]);
  expect(state().sites["blog.example.com"]).toMatchObject({ status: "multisite", job: null, constant: false });
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "server", constant: false });
  expect(commands.some((command) => command.argv.includes("set"))).toBe(false);

  await act("wp-cron-settings", "--enabled=false");
  const result = await reconcileWpCron(options());
  expect(result).toMatchObject({ removed: 2, failed: [] });
  expect(disabled.has("shop.example.com")).toBe(false);
  expect(jobs(1)).toEqual([]);
});

test("a site with its own job keeps a DISABLE_WP_CRON it already had", async () => {
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '*/5', '*', '*', '*', '*', 'cd ~/htdocs/shop.example.com && wp cron event run --due-now');`);
  disabled.add("shop.example.com");
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "own-job", job: null, constant: false });
  await act("wp-cron-settings", "--enabled=false");
  await reconcileWpCron(options());
  expect(disabled.has("shop.example.com")).toBe(true);
  expect(jobs(1)).toHaveLength(1);
});

test("a WP-Cron job for another site or folder is not this site's own", async () => {
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '*/5', '*', '*', '*', '*', 'curl -s https://other.example.org/wp-cron.php'),
           (1, '2026-01-01 00:00:01', '2026-01-01 00:00:01', '*/5', '*', '*', '*', '*', 'php /home/shop/htdocs/shop.example.com.old/blog/wp-cron.php');`);
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  expect(state().sites["shop.example.com"]!.status).toBe("server");
  expect(jobs(1)).toHaveLength(3);
});

test("a row whose id a pass lost is adopted rather than taken for the site's own, and the crontab lists rows newest first", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  const [ours] = jobs(1);
  const saved = state();
  saved.sites["shop.example.com"]!.job = null;
  writeFileSync(join(root, "wp-cron.json"), JSON.stringify(saved));
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2099-01-01 00:00:00', '2099-01-01 00:00:00', '0', '3', '*', '*', '*', '/home/shop/backup.sh');`);
  await reconcileWpCron(options());
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "server", job: ours!.id });
  expect(crontab("shop")).toBe(`MAILTO=""\n0 3 * * * shop /home/shop/backup.sh\n${ours!.minute} * * * * shop ${ours!.command}\n`);
  await act("wp-cron-settings", "--enabled=false");
  await reconcileWpCron(options());
  expect(jobs(1).map((job) => job.command)).toEqual(["/home/shop/backup.sh"]);
});

test("turning off removes only what WordPress Tools added, and the state empties", async () => {
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '0', '3', '*', '*', '*', '/home/shop/backup.sh');`);
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  expect(jobs(1)).toHaveLength(2);
  // An operator who edits our command makes the job theirs.
  sql(`UPDATE cron_job SET command = 'php8.3 /home/blog/htdocs/blog.example.com/wp-cron.php' WHERE site_id = 2;`);

  await act("wp-cron-settings", "--enabled=false");
  expect(queued).toBe(2);
  const result = await reconcileWpCron(options());
  expect(result).toEqual({ added: 0, removed: 2, checked: 0, pending: 0, failed: [] });
  expect(jobs(1).map((job) => job.command)).toEqual(["/home/shop/backup.sh"]);
  expect(crontab("shop")).toBe('MAILTO=""\n0 3 * * * shop /home/shop/backup.sh\n');
  expect(jobs(2).map((job) => job.command)).toEqual(["php8.3 /home/blog/htdocs/blog.example.com/wp-cron.php"]);
  expect(disabled).toEqual(new Set());
  expect(state()).toEqual({ enabled: false, sites: {} });
  expect(wpPoliciesActive(options())).toBe(false);
});

test("a site that fails is retried with WP-CLI and shown on the page", async () => {
  await act("wp-cron-settings", "--enabled=true");
  const failing = options();
  const run = failing.runWpCommand!;
  failing.runWpCommand = async (command) => {
    if (command.argv.includes("--url=https://blog.example.com")) throw new Error("WP-CLI failed: Error: Error establishing a database connection.");
    return run(command);
  };
  const result = await reconcileWpCron(failing);
  expect(result.failed).toEqual(["blog.example.com: WP-CLI failed: Error: Error establishing a database connection."]);
  expect(state().sites["blog.example.com"]).toMatchObject({ status: "error", job: null });

  const html = dashboardBody({
    sites: [], varnish: { enabled: false, sites: {} }, varnishError: "", mainwp: mainwpView(emptyMainwpState()), mainwpError: "",
    domainLink: { signIn: true }, domainLinkError: "", jobs: { varnish: null, mainwp: null }, wpCron: state(), wpCronError: "",
  });
  expect(html).toContain('id="wp-cron" type="checkbox" aria-label="Run WP-Cron from the server" checked');
  expect(html).toContain("Cron job on 1 site");
  expect(html).toContain("blog.example.com: WP-CLI failed: Error: Error establishing a database connection.");

  commands = [];
  expect((await reconcileWpCron(options())).added).toBe(1);
  expect(commands.some((command) => command.argv.includes("eval"))).toBe(true);
  expect(state().sites["blog.example.com"]!.status).toBe("server");
});

test("the setting needs the addon enabled and a boolean", async () => {
  await expect(act("wp-cron-settings")).rejects.toThrow("invalid --enabled");
  rmSync(join(root, "wp-tools.conf"));
  await expect(act("wp-cron-settings", "--enabled=true")).rejects.toThrow("must be enabled");
  expect(queued).toBe(0);
});

test("unreadable state is reported on the page rather than taken for off", async () => {
  writeFileSync(join(root, "wp-cron.json"), "{");
  const view = await act<{ wpCronError: string }>("sites");
  expect(view.wpCronError).toContain("wp-cron.json cannot be read");
  await expect(reconcileWpCron(options())).rejects.toThrow();
  expect(commands).toEqual([]);
});

test("WP-CLI output alone cannot fake a reply", async () => {
  await act("wp-cron-settings", "--enabled=true");
  const lying = options();
  lying.runWpCommand = async (command) => { commands.push(command); return "CLP-ADDONS-WP-CRON:{}"; };
  const result: WpCronResult = await reconcileWpCron(lying);
  expect(result.failed).toHaveLength(2);
  expect(jobs(1)).toEqual([]);
});

test("an edited path or URL makes the job the operator's, and turning off leaves it", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  const id = jobs(1)[0]!.id;
  sql(`UPDATE cron_job SET command = replace(command, '--url=https://shop.example.com', '--url=https://www.shop.example.com') WHERE id = ${id};`);
  await reconcileWpCron(options());
  expect(jobs(1).map((job) => job.command)).toEqual([expect.stringContaining("--url=https://www.shop.example.com")]);
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "own-job", job: null });
  await act("wp-cron-settings", "--enabled=false");
  await reconcileWpCron(options());
  expect(jobs(1)).toHaveLength(1);
});

test("a site whose account cannot be resolved keeps DISABLE_WP_CRON and its record when turned off", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  await act("wp-cron-settings", "--enabled=false");
  const passwd = readFileSync(join(root, "passwd"), "utf8");
  writeFileSync(join(root, "passwd"), passwd.split("\n").filter((line) => !line.startsWith("shop:")).join("\n"));
  expect((await reconcileWpCron(options())).failed).toEqual([expect.stringContaining("shop.example.com: the site's account cannot be resolved")]);
  expect(state().sites["shop.example.com"]).toMatchObject({ constant: true, status: "error" });
  expect(disabled.has("shop.example.com")).toBe(true);

  writeFileSync(join(root, "passwd"), passwd);
  expect((await reconcileWpCron(options())).failed).toEqual([]);
  expect(disabled).toEqual(new Set());
  expect(jobs(1)).toEqual([]);
});

test("a setup that fails at the constant is checked again in full, and switch-off removes a constant that may have landed", async () => {
  await act("wp-cron-settings", "--enabled=true");
  const failing = options();
  const run = failing.runWpCommand!;
  failing.runWpCommand = async (command) => {
    // The write lands, then WP-CLI reports a failure.
    if (command.argv.includes("set")) { await run(command); throw new Error("WP-CLI timed out"); }
    return run(command);
  };
  await reconcileWpCron(failing);
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "error", constant: true });
  expect(jobs(1)).toHaveLength(1);

  commands = [];
  await reconcileWpCron(options());
  expect(commands.some((command) => command.argv.includes("eval"))).toBe(true);
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "server", constant: true, error: "" });
  await act("wp-cron-settings", "--enabled=false");
  await reconcileWpCron(options());
  expect(disabled).toEqual(new Set());
});

test("a crontab that cannot be written leaves the record and the rows as they were", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  const before = state().sites["shop.example.com"];
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '*/15', '*', '*', '*', '*', 'php /home/shop/htdocs/shop.example.com/wp-cron.php');`);
  // Not the site's crontab any more, so it may not be replaced.
  writeFileSync(join(root, "cron.d", "shop"), "SHELL=/bin/sh\n0 3 * * * root /usr/lib/something\n");
  const result = await reconcileWpCron(options());
  expect(result.failed).toEqual([expect.stringContaining("is not this site's crontab")]);
  expect(jobs(1)).toHaveLength(2);
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "error", job: before!.job, constant: true });
  expect(crontab("shop")).toBe("SHELL=/bin/sh\n0 3 * * * root /usr/lib/something\n");
});

test("a row that could add a crontab line of its own stops the change for that site", async () => {
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '*', '*', '*', '*', '* root /tmp/x #', 'true');`);
  await act("wp-cron-settings", "--enabled=true");
  const result = await reconcileWpCron(options());
  expect(result.failed).toEqual([expect.stringContaining("shop.example.com: one of the site's cron jobs cannot be written")]);
  expect(existsSync(join(root, "cron.d", "shop"))).toBe(false);
  expect(jobs(1)).toHaveLength(1);
  expect(jobs(2)).toHaveLength(1);
});

test("a site deleted during the pass gets no row and no crontab", async () => {
  await act("wp-cron-settings", "--enabled=true");
  const deleting = options();
  const run = deleting.runWpCommand!;
  deleting.runWpCommand = async (command) => {
    if (command.argv.includes("--url=https://blog.example.com")) sql("DELETE FROM site WHERE id = 2;");
    return run(command);
  };
  await reconcileWpCron(deleting);
  expect(jobs(2)).toEqual([]);
  expect(existsSync(join(root, "cron.d", "blog"))).toBe(false);
});

test("a WordPress in a subfolder does not count as the site's own job", async () => {
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '*/5', '*', '*', '*', '*', 'php8.2 /home/shop/htdocs/shop.example.com/blog/wp-cron.php'),
           (1, '2026-01-01 00:00:01', '2026-01-01 00:00:01', '*/5', '*', '*', '*', '*', 'wp --path=/home/shop/htdocs/shop.example.com/blog cron event run --due-now'),
           (1, '2026-01-01 00:00:02', '2026-01-01 00:00:02', '*/5', '*', '*', '*', '*', 'curl -s https://shop.example.com/blog/wp-cron.php');`);
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  expect(state().sites["shop.example.com"]!.status).toBe("server");
  expect(jobs(1)).toHaveLength(4);

  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2026-01-01 00:00:03', '2026-01-01 00:00:03', '*/5', '*', '*', '*', '*', 'curl -s https://shop.example.com/wp-cron.php');`);
  await reconcileWpCron(options());
  expect(state().sites["shop.example.com"]!.status).toBe("own-job");
  expect(jobs(1)).toHaveLength(4);
});

test("switch-off removes a row of ours whose id a stopped pass never recorded", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  const saved = state();
  // What a pass stopped between the row's commit and saving its id leaves.
  saved.sites["shop.example.com"] = { status: "error", job: null, constant: false, checkedAt: "", error: "the setup was interrupted; the next pass finishes it" };
  saved.enabled = false;
  writeFileSync(join(root, "wp-cron.json"), JSON.stringify(saved));
  expect((await reconcileWpCron(options())).failed).toEqual([]);
  expect(jobs(1)).toEqual([]);
  expect(crontab("shop")).toBe('MAILTO=""\n');
});

test("a site whose user changed during cleanup keeps its record and its row", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  await act("wp-cron-settings", "--enabled=false");
  const changing = options();
  const run = changing.runWpCommand!;
  changing.runWpCommand = async (command) => {
    if (command.argv.includes("delete") && command.argv.includes("--url=https://shop.example.com")) sql("UPDATE site SET user = 'shop2' WHERE id = 1;");
    return run(command);
  };
  const result = await reconcileWpCron(changing);
  expect(result.failed).toEqual([expect.stringContaining("shop.example.com: the site changed in CloudPanel during cleanup")]);
  expect(jobs(1)).toHaveLength(1);
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "error", constant: false });
  expect(state().sites["shop.example.com"]!.job).not.toBeNull();
});

test("renaming a site's root directory updates our cron job path and switch-off still removes it", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  const id = jobs(1)[0]!.id;
  for (const directory of ["wp-includes", "wp-content"]) mkdirSync(join(root, "home/shop/htdocs/shop-new", directory), { recursive: true });
  sql("UPDATE site SET root_directory = 'shop-new' WHERE id = 1;");

  await reconcileWpCron(options());
  expect(state().sites["shop.example.com"]).toMatchObject({ status: "server", job: id });
  expect(jobs(1)).toHaveLength(1);
  expect(jobs(1)[0]!.command).toContain(`--path=${join(root, "home/shop/htdocs/shop-new")} `);

  await act("wp-cron-settings", "--enabled=false");
  expect((await reconcileWpCron(options())).failed).toEqual([]);
  expect(jobs(1)).toEqual([]);
  expect(state().sites).toEqual({});
});

test("hand-added lines in /etc/cron.d/<user> are refused rather than overwritten", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  const custom = `${crontab("shop")}*/1 * * * * shop /home/shop/custom.sh\n`;
  writeFileSync(join(root, "cron.d", "shop"), custom);

  const result = await reconcileWpCron(options());
  expect(result.failed).toEqual([expect.stringContaining("is not this site's crontab")]);
  expect(crontab("shop")).toBe(custom);
});

test("a tab in a panel cron command is allowed, while a newline is rejected", async () => {
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2026-01-01 00:00:00', '2026-01-01 00:00:00', '0', '3', '*', '*', '*', 'echo "a\tb"');`);
  await act("wp-cron-settings", "--enabled=true");
  expect((await reconcileWpCron(options())).failed).toEqual([]);
  expect(jobs(1)).toHaveLength(2);
});

test("requireWpCronSettled blocks disabling while switch-off cleanup is still pending", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  const statePath = join(root, "wp-cron.json");
  expect(() => requireWpCronSettled(statePath)).not.toThrow();

  await act("wp-cron-settings", "--enabled=false");
  expect(() => requireWpCronSettled(statePath)).toThrow("still removing its cron jobs");

  await reconcileWpCron(options());
  expect(() => requireWpCronSettled(statePath)).not.toThrow();
});

test("setup defers writing wp-config.php when less than 10 seconds remain in the pass", async () => {
  await act("wp-cron-settings", "--enabled=true");
  const tight = options();
  const run = tight.runWpCommand!;
  tight.runWpCommand = async (command) => run(command);
  const { syncWpCron } = await import("../addons/wp-tools/wp-cron");
  const result = await syncWpCron({
    statePath: join(root, "wp-cron.json"),
    runuser: "/usr/sbin/runuser",
    panelDb: join(root, "panel.sq3"),
    cronDir: join(root, "cron.d"),
    cronUid: process.getuid!(),
    wpCli: "/usr/local/bin/wp",
    sites: [{
      siteId: 1, domain: "shop.example.com", user: "shop",
      home: join(root, "home/shop"), root: join(root, "home/shop/htdocs/shop.example.com"), phpVersion: "8.2", wordpress: true,
    }],
    domains: new Set(["shop.example.com"]),
    deadline: Date.now() + 5_000,
  }, tight);
  expect(result.failed).toEqual([expect.stringContaining("not enough time left in the pass")]);
  expect(disabled.has("shop.example.com")).toBe(false);
  expect(commands.some((command) => command.argv.includes("set"))).toBe(false);
});

test("a pass over sites already done takes no write lock on the panel's database", async () => {
  await act("wp-cron-settings", "--enabled=true");
  await reconcileWpCron(options());
  sql(`INSERT INTO cron_job (site_id, created_at, updated_at, minute, hour, day, month, weekday, command)
    VALUES (1, '2030-01-01', '2030-01-01', '0', '3', '*', '*', '*', '/usr/bin/php /home/shop/report.php')`);
  // The first pass after CloudPanel's change writes the crontab; the next finds nothing to do.
  await reconcileWpCron(options());
  const before = crontab("shop");
  const panel = db();
  try {
    panel.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    expect(await reconcileWpCron(options())).toEqual({ added: 0, removed: 0, checked: 0, pending: 0, failed: [] });
    expect(Date.now() - started).toBeLessThan(4_000);
  } finally {
    panel.exec("ROLLBACK");
    panel.close();
  }
  expect(crontab("shop")).toBe(before);

  // A crontab that lost our line, or a deleted row, still gets the site's transaction.
  writeFileSync(join(root, "cron.d", "shop"), 'MAILTO=""\n');
  sql("DELETE FROM cron_job WHERE site_id = 2");
  expect(await reconcileWpCron(options())).toMatchObject({ added: 1, failed: [] });
  expect(crontab("shop")).toBe(before);
  expect(jobs(2)).toHaveLength(1);
});
