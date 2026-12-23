import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLock } from "../lib/file-lock";
import {
  DEFAULT_WP_TOOLS_PATHS, executeWpToolsAction, removeMainwpGuards, removeWpLogin, WORDPRESS_APPLICATIONS,
  type WpBasicAuthReply, type WpToolsActionOptions, type WpLoginResult, type WpMaintenanceReply, type WpRemoveResult, type WpSiteView,
} from "../addons/wp-tools/action";
import { HOSTING_TOOLS_LOADER_PHP } from "../addons/wp-tools/hosting-tools";
import GUARD_PHP from "../addons/wp-tools/mainwp-guard.php" with { type: "text" };
import { DEFAULT_MAINTENANCE_ACTION_PATHS } from "../addons/maintenance/action";
import { WP_TOOLS_TARGETS, siteInfoSnippet } from "../addons/wp-tools/inject/targets";
import { ROW_ACTION_CLASS } from "../lib/row-actions";

const scriptTarget = WP_TOOLS_TARGETS.find((target) => target.slug === "sites-script")!;
const linkTarget = WP_TOOLS_TARGETS.find((target) => target.slug === "sites-action")!;
const siteInfoTarget = WP_TOOLS_TARGETS.find((target) => target.slug === "site-info-link")!;

// --- what goes into CloudPanel's own page ---------------------------------

test("the link is per-site Twig for every role, and the script is emitted once", () => {
  // The action cell is inside the template's site loop, so the condition can be
  // Twig and the script cannot: it would be repeated for every row.
  // Before Manage, so the panel's own primary action keeps the rightmost place.
  expect(linkTarget.anchorBefore).toContain("Manage");
  expect(scriptTarget.anchorBefore).toBe('<div class="card card-table">');
  expect(linkTarget.template).toBe(scriptTarget.template);

  const link = linkTarget.snippet("/addons/wp-tools");
  // Not administrator-only: CloudPanel lists a ROLE_USER only their own sites,
  // and the sign-in action checks the mapping again as root.
  expect(link).not.toContain("is_granted");
  expect(link).toContain("{{ site.domainName }}");
  // Marked, so Panel Tweaks' menu can put the panel's own actions above it.
  expect(link).toContain(ROW_ACTION_CLASS);
  for (const application of WORDPRESS_APPLICATIONS) expect(link).toContain(`'${application}'`);

  const script = scriptTarget.snippet("/addons/wp-tools");
  expect(script).not.toContain("is_granted");
  expect(script).toContain("/addons/wp-tools/api/sign-in");
  // The page belongs to CloudPanel, so the token has to be fetched rather than
  // assumed: a non-administrator has no addon page to have been given one by.
  expect(script).toContain("/addons/wp-tools/api/session");
  // One listener on the document: the rows belong to the panel, and a filtered
  // or re-sorted table moves them out from under a per-row listener.
  expect(script).toContain('document.addEventListener("click"');
});

// CloudPanel's Frontend/Site/Partial/site-info.html.twig, up to the Site User box.
const SITE_INFO = `<div class="site-info-container">
  <div class="site-info-box">
    <h3>{% trans %}Domain{% endtrans %}</h3>
    <div class="site-info-value">
      <a class="view-site-link" target="_blank" href="https://{{ site.domainName }}">
        {{ site.domainName }}
        <svg width="12" height="12" viewBox="0 0 512 512"><path d="M440,256Z"></path></svg>
      </a>
    </div>
  </div>
  <div class="site-info-box">`;

test("the site pages' link sits after the Domain link, with its own script", () => {
  const anchor = siteInfoTarget.anchorAfter!;
  expect(SITE_INFO.split(anchor).length).toBe(2);
  // Inside the Domain box, after the panel's own link.
  const at = SITE_INFO.indexOf(anchor) + anchor.length;
  expect(SITE_INFO.slice(0, at)).toContain('class="view-site-link"');
  expect(SITE_INFO.slice(at)).toMatch(/^\n    <\/div>/);

  for (const signIn of [true, false]) {
    const block = siteInfoSnippet("/addons/wp-tools", signIn);
    expect(block).not.toContain("is_granted");
    expect(block).toContain('data-clp-domain="{{ site.domainName }}"');
    // CloudPanel's site pages give Twig a site with no application, so every
    // PHP site gets the link hidden, and the addon is asked whether to show it.
    expect(block).toContain("{% if site.type == 'php' %}");
    expect(block).not.toContain("site.application");
    expect(block).toMatch(/<a [^>]*hidden[^>]*data-clp-site-kind/);
    expect(block).toContain("/addons/wp-tools/api/site-kind?domain=");
    // The partial is rendered once per page, so the script rides with the link.
    expect(block).toContain("/addons/wp-tools/api/sign-in");
  }
});

test("the domain signs in by default, keeping the site's address for a modified click", () => {
  const domain = siteInfoSnippet("/addons/wp-tools", true);
  expect(domain).toContain('classList.add("clp-wp-tools-signs-in")');
  expect(domain).toContain('<a href="https://{{ site.domainName }}" hidden class="clp-wp-tools clp-wp-tools-domain view-site-link"');
  expect(domain).not.toContain("WP Login");
  expect(domain).toContain("event.ctrlKey || event.metaKey");

  // Off, the panel's link stays and WP Login goes beside it.
  const beside = siteInfoSnippet("/addons/wp-tools", false);
  expect(beside).toContain('<a href="#" hidden class="clp-wp-tools view-site-link"');
  expect(beside).not.toContain("clp-wp-tools-domain view-site-link");
  expect(beside).toContain("WP Login");
});

// No block may stop an install: the addon's own page signs in to the same
// sites whether or not CloudPanel's markup still matches.
test("no block is required", () => {
  for (const target of WP_TOOLS_TARGETS) expect(target.required).toBe(false);
});

// The blocks are rendered by Twig before a browser sees them, and Twig reads
// `{{`, `{%` and `{#` wherever they appear -- including inside a <script>.
test("nothing in the script is markup Twig would take for its own", () => {
  const body = scriptTarget.snippet("/addons/wp-tools");
  for (const sequence of ["{{", "{%", "{#"]) expect(body).not.toContain(sequence);
});

// --- the privileged action ------------------------------------------------

let root = "";

function options(extra: Partial<WpToolsActionOptions> = {}): WpToolsActionOptions {
  return {
    processUid: 0,
    emitReply: false,
    reloadNginx: async (signal) => signal(),
    domainValidator: (value: string) => value,
    paths: {
      panelDb: join(root, "panel.sq3"),
      passwd: join(root, "passwd"),
      lockFile: join(root, "wp-tools.lock"),
      configFile: join(root, "wp-tools.conf"),
      runuser: join(root, "runuser"),
      nginxVhostDir: join(root, "vhosts"),
      vhostUid: process.getuid!(),
      maintenanceConfig: join(root, "maintenance.conf"),
      maintenance: {
        ...DEFAULT_MAINTENANCE_ACTION_PATHS,
        dataDir: join(root, "maintenance"),
        lockDir: join(root, "locks"),
        panelDb: join(root, "panel.sq3"),
      },
      varnishState: join(root, "varnish.json"),
      varnishLockFile: join(root, "wp-varnish.lock"),
      mainwpLockFile: join(root, "wp-mainwp.lock"),
      domainLinkState: join(root, "domain-link.json"),
    },
    ...extra,
  };
}

function seedPanel(): void {
  const db = new Database(join(root, "panel.sq3"), { create: true });
  db.exec(`
    CREATE TABLE site (id INTEGER PRIMARY KEY, type TEXT, domain_name TEXT, root_directory TEXT,
      user TEXT, application TEXT, basic_auth_id INTEGER);
    CREATE TABLE basic_auth (id INTEGER PRIMARY KEY, is_active INTEGER, whitelisted_ips TEXT, updated_at TEXT);
    INSERT INTO site VALUES (1, 'php', 'shop.example.com', 'shop.example.com', 'shop', 'WordPress', NULL);
    INSERT INTO site VALUES (2, 'static', 'docs.example.com', 'docs.example.com', 'docs', 'Static', NULL);
    INSERT INTO site VALUES (3, 'php', 'blog.example.com', 'blog.example.com', 'blog', 'Generic', NULL);
    CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, role TEXT, status INTEGER);
    INSERT INTO user VALUES (1, 'boss', 'ROLE_ADMIN', 1);
    INSERT INTO user VALUES (2, 'shopkeeper', 'ROLE_USER', 1);
    INSERT INTO user VALUES (3, 'nosy', 'ROLE_USER', 1);
    INSERT INTO user VALUES (4, 'gone', 'ROLE_USER', 0);
    INSERT INTO user VALUES (5, 'manager', 'ROLE_SITE_MANAGER', 1);
    CREATE TABLE user_sites (user_id INTEGER, site_id INTEGER);
    INSERT INTO user_sites VALUES (2, 1);
    INSERT INTO user_sites VALUES (4, 1);
  `);
  db.close();
}

function writePasswd(entries: [user: string, uid: number][]): void {
  writeFileSync(
    join(root, "passwd"),
    `${entries.map(([user, uid]) => `${user}:x:${uid}:${uid}::${join(root, "home", user)}:/bin/sh`).join("\n")}\n`,
  );
}

function seedAccounts(): void {
  const users = ["shop", "docs", "blog"];
  // The fake runuser below ignores the account, so these uids are only data.
  writePasswd(users.map((user, index) => [user, 2001 + index]));
  for (const user of users) mkdirSync(join(root, "home", user), { recursive: true });
  // What a WordPress install always has, and what the sign-in refuses without:
  // wp-content is the site's own, never something this creates from nothing.
  for (const site of [["shop", "shop.example.com"], ["blog", "blog.example.com"]]) {
    for (const directory of ["wp-includes", "wp-content"]) {
      mkdirSync(join(root, "home", site[0]!, "htdocs", site[1]!, directory), { recursive: true });
    }
  }
}

/**
 * Stands in for runuser, which a test cannot use: records who each command was
 * meant to run as, then runs it, or with `inert` runs nothing at all.
 */
function fakeRunuser(inert = false): void {
  const runuser = join(root, "runuser");
  writeFileSync(runuser, `#!/bin/sh
[ "$1" = "-u" ] && [ "$3" = "--" ] || exit 2
echo "$2 $(env | grep -v '^PWD=' | grep -v '^SHLVL=' | grep -v '^_=' | cut -d= -f1 | sort | tr '\\n' ' ')" >> "${join(root, "runuser.log")}"
shift 3
${inert ? "exit 0" : 'exec "$@"'}
`);
  chmodSync(runuser, 0o755);
}

function runuserLog(): string[] {
  return existsSync(join(root, "runuser.log")) ? readFileSync(join(root, "runuser.log"), "utf8").trim().split("\n").map((line) => line.trim()) : [];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clp-wp-tools-"));
  writeFileSync(join(root, "wp-tools.conf"), "");
  seedPanel();
  seedAccounts();
  fakeRunuser();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function act<T>(argv: string[], extra: Partial<WpToolsActionOptions> = {}): Promise<T> {
  return await executeWpToolsAction(argv, options(extra)) as T;
}

function siteDir(user: string, domain: string): string {
  return join(root, "home", user, "htdocs", domain);
}

// The files decide, not the vhost template CloudPanel recorded: blog.example.com
// was created from Generic and is still a WordPress.
test("the site list is what is on disk, not what the panel's application column says", async () => {
  const { sites } = await act<{ sites: WpSiteView[] }>(["sites"]);
  expect(sites.map((site) => site.domain)).toEqual(["blog.example.com", "shop.example.com"]);
  expect(sites.every((site) => site.helper === false)).toBe(true);
});

// What a site page asks before it shows the link: the disk decides, for a site
// the caller could sign in to.
test("a site's kind is told only for a site the caller could sign in to", async () => {
  expect(await act<unknown>(["site-kind", "--domain=shop.example.com"])).toEqual({ wordpress: true });
  expect(await act<unknown>(["site-kind", "--domain=shop.example.com", "--as-user=shopkeeper"])).toEqual({ wordpress: true });
  expect(await act<unknown>(["site-kind", "--domain=nowhere.example.com"])).toEqual({ wordpress: false });
  await expect(act(["site-kind", "--domain=shop.example.com", "--as-user=nosy"])).rejects.toThrow("not yours");
  await expect(act(["site-kind", "--domain=shop.example.com", "--client-ip=203.0.113.9"])).rejects.toThrow("takes no --client-ip");
});

test("the domain link signs in until it is switched off, and only while the addon is enabled", async () => {
  expect((await act<{ domainLink: { signIn: boolean } }>(["sites"])).domainLink).toEqual({ signIn: true });
  expect(await act<unknown>(["domain-link-settings", "--enabled=false"])).toEqual({ domainLink: { signIn: false } });
  expect(await act<{ domainLink: { signIn: boolean }; domainLinkError: string }>(["sites"]))
    .toMatchObject({ domainLink: { signIn: false }, domainLinkError: "" });
  await expect(act(["domain-link-settings"])).rejects.toThrow("invalid --enabled");
  await expect(act(["domain-link-settings", "--enabled=true", "--domain=shop.example.com"])).rejects.toThrow("takes no --domain");

  // Unreadable, the page says so and shows the default rather than failing.
  writeFileSync(join(root, "domain-link.json"), "{}");
  expect(await act<{ domainLink: { signIn: boolean }; domainLinkError: string }>(["sites"]))
    .toMatchObject({ domainLink: { signIn: true }, domainLinkError: expect.stringContaining("is invalid") });

  rmSync(join(root, "wp-tools.conf"));
  await expect(act(["domain-link-settings", "--enabled=true"])).rejects.toThrow("must be enabled");
});

// A non-administrator's request names itself, and the action holds it to the
// sites CloudPanel would list for that account.
test("a named panel user signs in only to the sites that are theirs", async () => {
  const mine = await act<WpLoginResult>(["sign-in", "--domain=shop.example.com", "--as-user=shopkeeper"]);
  expect(mine.url).toBe("https://shop.example.com/wp-login.php");

  await expect(act(["sign-in", "--domain=shop.example.com", "--as-user=nosy"]))
    .rejects.toThrow("that site is not yours");
  // Deactivated, though the mapping still says the site is theirs: the session
  // outlives the status change, so the status is checked too.
  await expect(act(["sign-in", "--domain=shop.example.com", "--as-user=gone"]))
    .rejects.toThrow("that site is not yours");
  await expect(act(["sign-in", "--domain=shop.example.com", "--as-user=ghost"]))
    .rejects.toThrow("that site is not yours");

  // The two roles CloudPanel shows every site to are not narrowed by the map.
  for (const user of ["boss", "manager"]) {
    const all = await act<WpLoginResult>(["sign-in", `--domain=blog.example.com`, `--as-user=${user}`]);
    expect(all.url).toBe("https://blog.example.com/wp-login.php");
  }

  await expect(act(["sign-in", "--domain=shop.example.com", "--as-user=not a name"]))
    .rejects.toThrow("not a valid panel user name");
  await expect(act(["sites", "--as-user=boss"])).rejects.toThrow("takes no --as-user");
});

test("a sign-in installs the loader, leaves a single-use secret, and names the site's own URL", async () => {
  const result = await act<WpLoginResult>(["sign-in", "--domain=shop.example.com"]);
  expect(result.url).toBe("https://shop.example.com/wp-login.php");
  expect(result.token).toMatch(/^[0-9a-f]{64}$/);
  expect(result.field).toBe("hosting_tools_login");

  const muPlugins = join(siteDir("shop", "shop.example.com"), "wp-content/mu-plugins");
  // The one file WordPress lists, named for what it is and not who wrote it.
  expect(readdirSync(muPlugins).sort()).toEqual(["hosting-tools", "hosting-tools.php"]);
  const loader = readFileSync(join(muPlugins, "hosting-tools.php"), "utf8");
  expect(loader).toBe(HOSTING_TOOLS_LOADER_PHP);
  const header = /\/\*[\s\S]*?\*\//.exec(loader)![0];
  expect(header).toContain("Plugin Name: Hosting Tools\n");
  expect(header).toContain("Description: Automated management and security for WordPress.\n");
  expect(header).not.toMatch(/cloud ?panel|add-?on|clp|mainwp|sign[ -]?in|log[ -]?in/i);
  // Modules by name, never the secret beside them, and nothing when requested directly.
  expect(loader).not.toContain("token");
  expect(loader).not.toContain("glob");
  expect(loader).toContain("defined('ABSPATH') || exit;");

  const signIn = readFileSync(join(muPlugins, "hosting-tools/sign-in.php"), "utf8");
  expect(signIn).toStartWith("<?php\ndefined('ABSPATH') || exit;\n");
  expect(signIn).not.toContain("Plugin Name");
  expect(signIn).toContain(`$_POST['${result.field}']`);
  expect(signIn).toContain("__DIR__ . '/token.php'");
  expect(signIn).toContain("wp_set_auth_cookie");
  expect(signIn).toContain("hash_equals");
  // Removed before it is compared, so a failed attempt spends the secret too.
  expect(signIn.indexOf("unlink")).toBeLessThan(signIn.indexOf("hash_equals"));

  const secret = readFileSync(join(muPlugins, "hosting-tools/token.php"), "utf8");
  // The hash of the token, never the token, and only ever for the next minute.
  expect(secret).not.toContain(result.token);
  expect(secret).toContain(new Bun.CryptoHasher("sha256").update(result.token).digest("hex"));
  const expires = Number(/'expires' => (\d+)/.exec(secret)?.[1] ?? "0");
  expect(expires - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(60);
  expect(expires - Math.floor(Date.now() / 1000)).toBeGreaterThan(50);

  const { sites } = await act<{ sites: WpSiteView[] }>(["sites"]);
  expect(sites.find((site) => site.domain === "shop.example.com")?.helper).toBe(true);
});

test("the MainWP guard is a module without a header of its own", () => {
  expect(GUARD_PHP).toStartWith("<?php\ndefined('ABSPATH') || exit;\n");
  expect(GUARD_PHP).not.toContain("Plugin Name");
});

test("a WordPress site missing wp-content is refused rather than rebuilt", async () => {
  rmSync(join(siteDir("shop", "shop.example.com"), "wp-content"), { recursive: true, force: true });
  await expect(act(["sign-in", "--domain=shop.example.com"])).rejects.toThrow("does not look like a WordPress");
});

test("no sign-in is minted once the addon's config is gone", async () => {
  rmSync(join(root, "wp-tools.conf"));
  await expect(act(["sign-in", "--domain=shop.example.com"])).rejects.toThrow("WordPress Tools is not enabled");
});

test("a site that is not WordPress, or not a site at all, gets no sign-in", async () => {
  await expect(act(["sign-in", "--domain=docs.example.com"])).rejects.toThrow("does not look like a WordPress");
  await expect(act(["sign-in", "--domain=absent.example.com"])).rejects.toThrow("no site called");
});

/** What an earlier release left in a site: its own sign-in loader and secret, and the MainWP guard. */
function legacyFiles(muPlugins: string): void {
  mkdirSync(join(muPlugins, "clp-addons"), { recursive: true });
  writeFileSync(join(muPlugins, "clp-addons/token.php"), "<?php\n");
  writeFileSync(join(muPlugins, "clp-addons-login.php"), "<?php\n");
  writeFileSync(join(muPlugins, "clp-addons-mainwp.php"), "<?php\n");
}

test("a sign-in takes an earlier release's sign-in out while leaving a legacy MainWP guard in place", async () => {
  const muPlugins = join(siteDir("shop", "shop.example.com"), "wp-content/mu-plugins");
  legacyFiles(muPlugins);
  writeFileSync(join(muPlugins, "someone-elses.php"), "<?php\n");
  await act(["sign-in", "--domain=shop.example.com"]);
  expect(readdirSync(muPlugins).sort()).toEqual(["clp-addons-mainwp.php", "hosting-tools", "hosting-tools.php", "someone-elses.php"]);
  expect(runuserLog()).toEqual(["shop PATH"]);
});

test("a site with only an earlier release's sign-in counts as having the helper, and Remove cleans it", async () => {
  const muPlugins = join(siteDir("blog", "blog.example.com"), "wp-content/mu-plugins");
  legacyFiles(muPlugins);
  rmSync(join(muPlugins, "clp-addons-mainwp.php"));
  const before = await act<{ sites: WpSiteView[] }>(["sites"]);
  expect(before.sites.find((site) => site.domain === "blog.example.com")?.helper).toBe(true);
  expect(await act<WpRemoveResult>(["remove"])).toEqual({ removed: 1, failed: [] });
  expect(readdirSync(muPlugins)).toEqual([]);
});

// Withdrawing the addon is the removal path: a loader left in somebody else's
// site because the addon went away would make it something an operator cannot
// fully take back.
test("remove takes the sign-in back out of every site that has it", async () => {
  await act(["sign-in", "--domain=shop.example.com"]);
  await act(["sign-in", "--domain=blog.example.com"]);
  const muPlugins = join(siteDir("shop", "shop.example.com"), "wp-content", "mu-plugins");
  expect(existsSync(join(muPlugins, "hosting-tools.php"))).toBe(true);

  const result = await act<WpRemoveResult>(["remove"]);
  expect(result.removed).toBe(2);
  expect(readdirSync(muPlugins)).toEqual([]);
  // The site's own wp-content survives; only what this addon put there goes.
  expect(existsSync(join(siteDir("shop", "shop.example.com"), "wp-content"))).toBe(true);

  expect((await act<WpRemoveResult>(["remove"])).removed).toBe(0);
  const { sites } = await act<{ sites: WpSiteView[] }>(["sites"]);
  expect(sites.every((site) => !site.helper)).toBe(true);
});

test("the loader stays while the other module is there and goes with the last one", async () => {
  const paths = { ...DEFAULT_WP_TOOLS_PATHS, ...options().paths! };
  const muPlugins = join(siteDir("shop", "shop.example.com"), "wp-content", "mu-plugins");
  await act(["sign-in", "--domain=shop.example.com"]);
  writeFileSync(join(muPlugins, "hosting-tools/guard.php"), "<?php\n");

  expect(await act<WpRemoveResult>(["remove"])).toEqual({ removed: 1, failed: [] });
  expect(readdirSync(muPlugins).sort()).toEqual(["hosting-tools", "hosting-tools.php"]);
  expect(readdirSync(join(muPlugins, "hosting-tools"))).toEqual(["guard.php"]);
  const { sites } = await act<{ sites: WpSiteView[] }>(["sites"]);
  expect(sites.find((site) => site.domain === "shop.example.com")?.helper).toBe(false);
  expect((await act<WpRemoveResult>(["remove"])).removed).toBe(0);

  await act(["sign-in", "--domain=shop.example.com"]);
  expect(removeMainwpGuards(paths)).toEqual({ removed: 1, failed: [] });
  expect(readdirSync(join(muPlugins, "hosting-tools")).sort()).toEqual(["sign-in.php", "token.php"]);
  expect(existsSync(join(muPlugins, "hosting-tools.php"))).toBe(true);
  expect(removeWpLogin(paths)).toEqual({ removed: 1, failed: [] });
  expect(readdirSync(muPlugins)).toEqual([]);
});

test("withdrawing the addon takes every module and an earlier release's files out as each site's user", async () => {
  const paths = { ...DEFAULT_WP_TOOLS_PATHS, ...options().paths! };
  const shop = join(siteDir("shop", "shop.example.com"), "wp-content", "mu-plugins");
  const blog = join(siteDir("blog", "blog.example.com"), "wp-content", "mu-plugins");
  await act(["sign-in", "--domain=shop.example.com"]);
  writeFileSync(join(shop, "hosting-tools/guard.php"), "<?php\n");
  // A site an earlier release left files in, and nothing of this one's.
  legacyFiles(blog);
  rmSync(join(root, "runuser.log"), { force: true });

  // In the order withdrawing runs them.
  expect(removeWpLogin(paths)).toEqual({ removed: 2, failed: [] });
  expect(removeMainwpGuards(paths)).toEqual({ removed: 2, failed: [] });
  expect(readdirSync(shop)).toEqual([]);
  expect(readdirSync(blog)).toEqual([]);
  expect(runuserLog()).toEqual(["blog PATH", "shop PATH", "blog PATH", "shop PATH"]);
  expect(removeWpLogin(paths).removed + removeMainwpGuards(paths).removed).toBe(0);

  // An earlier release's guard alone is taken out too.
  writeFileSync(join(shop, "clp-addons-mainwp.php"), "<?php\n");
  expect(removeMainwpGuards(paths)).toEqual({ removed: 1, failed: [] });
  expect(readdirSync(shop)).toEqual([]);
});

test("remove and withdrawal leave a site's own hosting-tools files and unrelated loader untouched", async () => {
  const paths = { ...DEFAULT_WP_TOOLS_PATHS, ...options().paths! };
  const shop = join(siteDir("shop", "shop.example.com"), "wp-content", "mu-plugins");
  const blog = join(siteDir("blog", "blog.example.com"), "wp-content", "mu-plugins");

  // A site holding only its own hosting-tools.php is neither touched nor counted.
  mkdirSync(blog, { recursive: true });
  writeFileSync(join(blog, "hosting-tools.php"), "<?php // site custom\n");
  expect(await act<WpRemoveResult>(["remove"])).toEqual({ removed: 0, failed: [] });
  expect(removeMainwpGuards(paths)).toEqual({ removed: 0, failed: [] });
  expect(runuserLog()).toEqual([]);
  expect(readFileSync(join(blog, "hosting-tools.php"), "utf8")).toBe("<?php // site custom\n");

  // Extra files inside hosting-tools/ survive both Remove and guard withdrawal.
  await act(["sign-in", "--domain=shop.example.com"]);
  writeFileSync(join(shop, "hosting-tools/custom.php"), "<?php // custom\n");
  expect(await act<WpRemoveResult>(["remove"])).toEqual({ removed: 1, failed: [] });
  expect(readdirSync(join(shop, "hosting-tools"))).toEqual(["custom.php"]);
  expect(readFileSync(join(shop, "hosting-tools/custom.php"), "utf8")).toBe("<?php // custom\n");
  expect(existsSync(join(shop, "hosting-tools.php"))).toBe(true);
  expect(await act<WpRemoveResult>(["remove"])).toEqual({ removed: 0, failed: [] });

  writeFileSync(join(shop, "hosting-tools/guard.php"), "<?php\n");
  expect(removeMainwpGuards(paths)).toEqual({ removed: 1, failed: [] });
  expect(readdirSync(join(shop, "hosting-tools"))).toEqual(["custom.php"]);
  expect(existsSync(join(shop, "hosting-tools.php"))).toBe(true);

  // An unrelated hosting-tools.php survives even when hosting-tools/ becomes empty.
  rmSync(join(shop, "hosting-tools/custom.php"));
  writeFileSync(join(shop, "hosting-tools/sign-in.php"), "<?php\n");
  writeFileSync(join(shop, "hosting-tools.php"), "<?php // modified loader\n");
  expect(await act<WpRemoveResult>(["remove"])).toEqual({ removed: 1, failed: [] });
  expect(readdirSync(shop)).toEqual(["hosting-tools.php"]);
  expect(readFileSync(join(shop, "hosting-tools.php"), "utf8")).toBe("<?php // modified loader\n");

  // A symlinked hosting-tools.php is never unlinked even if its target matches our loader.
  const target = join(root, "loader-target.php");
  writeFileSync(target, HOSTING_TOOLS_LOADER_PHP);
  rmSync(join(shop, "hosting-tools.php"));
  symlinkSync(target, join(shop, "hosting-tools.php"));
  mkdirSync(join(shop, "hosting-tools"), { recursive: true });
  writeFileSync(join(shop, "hosting-tools/guard.php"), "<?php\n");
  expect(removeMainwpGuards(paths)).toEqual({ removed: 1, failed: [] });
  expect(existsSync(join(shop, "hosting-tools"))).toBe(false);
  expect(lstatSync(join(shop, "hosting-tools.php")).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe(HOSTING_TOOLS_LOADER_PHP);
});

test("sign-in refuses to overwrite an unrelated or symlinked hosting-tools.php", async () => {
  const shop = join(siteDir("shop", "shop.example.com"), "wp-content", "mu-plugins");
  mkdirSync(shop, { recursive: true });
  writeFileSync(join(shop, "hosting-tools.php"), "<?php // site custom\n");
  await expect(act(["sign-in", "--domain=shop.example.com"])).rejects.toThrow("already exists with different content");
  expect(readdirSync(shop)).toEqual(["hosting-tools.php"]);
  expect(readFileSync(join(shop, "hosting-tools.php"), "utf8")).toBe("<?php // site custom\n");

  const target = join(root, "signin-loader-target.php");
  writeFileSync(target, HOSTING_TOOLS_LOADER_PHP);
  rmSync(join(shop, "hosting-tools.php"));
  symlinkSync(target, join(shop, "hosting-tools.php"));
  await expect(act(["sign-in", "--domain=shop.example.com"])).rejects.toThrow("already exists with different content");
  expect(readdirSync(shop)).toEqual(["hosting-tools.php"]);
  expect(lstatSync(join(shop, "hosting-tools.php")).isSymbolicLink()).toBe(true);
});

test("remove waits for the MainWP lock so it cannot delete a guard's loader", async () => {
  const paths = { ...DEFAULT_WP_TOOLS_PATHS, ...options().paths! };
  const shop = join(siteDir("shop", "shop.example.com"), "wp-content", "mu-plugins");
  await act(["sign-in", "--domain=shop.example.com"]);

  const mainwpLock = await acquireFileLock(paths.mainwpLockFile, 5, "locked");
  try {
    const removing = act<WpRemoveResult>(["remove"]);
    await Bun.sleep(150);
    // Still blocked on mainwpLockFile while a MainWP pass installs guard.php.
    expect(existsSync(join(shop, "hosting-tools/sign-in.php"))).toBe(true);
    writeFileSync(join(shop, "hosting-tools/guard.php"), "<?php\n");
    mainwpLock.release();
    expect(await removing).toEqual({ removed: 1, failed: [] });
  } finally {
    mainwpLock.release();
  }

  expect(readdirSync(shop).sort()).toEqual(["hosting-tools", "hosting-tools.php"]);
  expect(readdirSync(join(shop, "hosting-tools"))).toEqual(["guard.php"]);
});

// The site's user controls every name under its root, so a symlink there would
// aim a root write or rm -rf anywhere. Root therefore writes nothing in a site
// itself; with runuser doing nothing, nothing appears.
test("every write and delete inside a site runs as that site's user", async () => {
  const muPlugins = join(siteDir("shop", "shop.example.com"), "wp-content", "mu-plugins");
  await act(["sign-in", "--domain=shop.example.com"]);
  await act(["remove"]);
  // One call to sign in, one to remove, and nothing of root's environment but PATH.
  expect(runuserLog()).toEqual(["shop PATH", "shop PATH"]);

  fakeRunuser(true);
  await act(["sign-in", "--domain=blog.example.com"]);
  expect(existsSync(join(siteDir("blog", "blog.example.com"), "wp-content", "mu-plugins"))).toBe(false);
  rmSync(muPlugins, { recursive: true });

  // Even when the site points mu-plugins somewhere else, root deletes nothing.
  const elsewhere = join(root, "elsewhere");
  mkdirSync(join(elsewhere, "hosting-tools"), { recursive: true });
  writeFileSync(join(elsewhere, "hosting-tools/sign-in.php"), "");
  writeFileSync(join(elsewhere, "hosting-tools.php"), "");
  symlinkSync(elsewhere, muPlugins);
  await act(["remove"]);
  expect(existsSync(join(elsewhere, "hosting-tools"))).toBe(true);
  expect(existsSync(join(elsewhere, "hosting-tools.php"))).toBe(true);
});

test("a site whose writes fail is named rather than half signed in", async () => {
  writeFileSync(join(root, "runuser"), "#!/bin/sh\necho denied >&2\nexit 1\n");
  await expect(act(["sign-in", "--domain=shop.example.com"])).rejects.toThrow("could not be written into shop.example.com");
});

test("an unknown verb, a stray argument and a non-root caller are all refused", async () => {
  await expect(act(["login"])).rejects.toThrow("unknown WordPress Tools verb");
  await expect(act(["sites", "--domain=shop.example.com"])).rejects.toThrow("takes no --domain");
  await expect(act(["sign-in", "--domain=shop.example.com", "--force"])).rejects.toThrow("unexpected argument");
  await expect(executeWpToolsAction(["sites"], { ...options(), processUid: 1000 }))
    .rejects.toThrow("must run as root");
});

// --- maintenance -------------------------------------------------------------

function maintenanceFile(scope: string, name: string): string {
  const dir = join(root, "maintenance", scope);
  mkdirSync(dir, { recursive: true });
  return join(dir, name);
}

const SHOP = "--domain=shop.example.com";
const FROM = "--client-ip=203.0.113.9";

// Nginx answers before WordPress could read the secret, so none is minted for a
// browser it would turn away; an administrator is offered their own address.
test("a site in maintenance offers the administrator a bypass instead of a dead secret", async () => {
  writeFileSync(join(root, "maintenance.conf"), "");
  writeFileSync(maintenanceFile("shop.example.com", "on"), "");

  const reply = await act<WpMaintenanceReply>(["sign-in", SHOP, FROM]);
  expect(reply.maintenance).toMatchObject({ ip: "203.0.113.9", canBypass: true });
  expect(reply.maintenance.message).toContain("203.0.113.9");
  expect(runuserLog()).toEqual([]);

  const signedIn = await act<WpLoginResult>(["sign-in", SHOP, FROM, "--add-bypass"]);
  expect(signedIn.token).toMatch(/^[0-9a-f]{64}$/);
  expect(existsSync(maintenanceFile("shop.example.com", "bypass_203.0.113.9"))).toBe(true);
  // Bypassed now, so the next sign-in goes straight through.
  expect((await act<WpLoginResult>(["sign-in", SHOP, FROM])).token).toBeDefined();
});

test("maintenance is judged as Nginx judges it: global or site, either bypass, addon installed", async () => {
  writeFileSync(maintenanceFile("_global", "on"), "");
  // Flags left behind by an uninstalled addon hold nothing back.
  expect((await act<WpLoginResult>(["sign-in", SHOP, FROM])).token).toBeDefined();

  writeFileSync(join(root, "maintenance.conf"), "");
  expect((await act<WpMaintenanceReply>(["sign-in", SHOP, FROM])).maintenance.canBypass).toBe(true);

  writeFileSync(maintenanceFile("_global", "bypass_2001:db8::1"), "");
  expect((await act<WpLoginResult>(["sign-in", SHOP, "--client-ip=2001:DB8:0::1"])).token).toBeDefined();
});

// Maintenance is an administrator's decision; nobody else may lift it.
test("only an administrator, from a known address, can add a bypass", async () => {
  writeFileSync(join(root, "maintenance.conf"), "");
  writeFileSync(maintenanceFile("shop.example.com", "on"), "");

  const owner = await act<WpMaintenanceReply>(["sign-in", SHOP, FROM, "--as-user=shopkeeper"]);
  expect(owner.maintenance.canBypass).toBe(false);
  await expect(act(["sign-in", SHOP, FROM, "--as-user=shopkeeper", "--add-bypass"]))
    .rejects.toThrow("only an administrator");

  expect((await act<WpMaintenanceReply>(["sign-in", SHOP])).maintenance).toMatchObject({ ip: "", canBypass: false });
  await expect(act(["sign-in", SHOP, "--add-bypass"])).rejects.toThrow("only an administrator");
  await expect(act(["sign-in", SHOP, "--client-ip=not-an-ip"])).rejects.toThrow("not an IP address");
  // Nor is a bypass made for a site that is not there.
  await expect(act(["sign-in", "--domain=absent.example.com", FROM, "--add-bypass"])).rejects.toThrow("no site called");
  expect(existsSync(join(root, "maintenance", "absent.example.com"))).toBe(false);
});

// A failed sign-in must not have lifted maintenance on its way to failing.
test("a sign-in that fails leaves no bypass behind", async () => {
  writeFileSync(join(root, "maintenance.conf"), "");
  writeFileSync(maintenanceFile("shop.example.com", "on"), "");
  writeFileSync(join(root, "runuser"), "#!/bin/sh\necho denied >&2\nexit 1\n");

  await expect(act(["sign-in", SHOP, FROM, "--add-bypass"])).rejects.toThrow("denied");
  expect(existsSync(maintenanceFile("shop.example.com", "bypass_203.0.113.9"))).toBe(false);
});

// Nginx's `-f` follows a symlink, so a linked flag still shows the maintenance page.
test("a symlinked maintenance flag still blocks, as it does in Nginx", async () => {
  writeFileSync(join(root, "maintenance.conf"), "");
  writeFileSync(join(root, "flag"), "on");
  symlinkSync(join(root, "flag"), maintenanceFile("shop.example.com", "on"));
  expect((await act<WpMaintenanceReply>(["sign-in", SHOP, FROM])).maintenance.canBypass).toBe(true);
});

// The same refusals SMTP and Terminal make before acting as a site's user.
test("a site run by a box account, or one sharing its uid, is never acted as", async () => {
  writePasswd([["shop", 2001], ["docs", 2001], ["blog", 2003]]);
  await expect(act(["sign-in", SHOP])).rejects.toThrow("no site called");

  const db = new Database(join(root, "panel.sq3"));
  db.exec("UPDATE site SET user = 'root' WHERE domain_name = 'blog.example.com';");
  db.close();
  writePasswd([["root", 0], ["shop", 2001], ["docs", 2002]]);
  mkdirSync(join(root, "home", "root", "htdocs", "blog.example.com", "wp-includes"), { recursive: true });
  mkdirSync(join(root, "home", "root", "htdocs", "blog.example.com", "wp-content"), { recursive: true });
  await expect(act(["sign-in", "--domain=blog.example.com"])).rejects.toThrow("no site called");
  expect(runuserLog()).toEqual([]);
});

// --- CloudPanel basic authentication -----------------------------------------

function seedBasicAuth(ips: string | null = null, active = true): string {
  const db = new Database(join(root, "panel.sq3"));
  db.query("INSERT INTO basic_auth VALUES (1, ?, ?, CURRENT_TIMESTAMP)").run(active ? 1 : 0, ips);
  db.exec("UPDATE site SET basic_auth_id = 1 WHERE id = 1");
  db.close();
  mkdirSync(join(root, "vhosts"));
  const access = ips ? `  satisfy any;\n${ips.split(",").map((ip) => `  allow ${ip.trim()};\n`).join("")}  deny all;\n` : "";
  const content = `server {\n  listen 443 ssl;\n  server_name shop.example.com;\n  location ~ /.well-known {\n    auth_basic off;\n    allow all;\n  }\n${access}  auth_basic "Restricted Area";\n  auth_basic_user_file /etc/nginx/basic-auth/shop.example.com;\n  location / { proxy_pass http://127.0.0.1:8080; }\n  location ~/\\.git {\n    deny all;\n  }\n  location = /xmlrpc.php {\n    deny all;\n  }\n}\n`;
  writeFileSync(join(root, "vhosts", "shop.example.com.conf"), content, { mode: 0o640 });
  return content;
}

function basicAuthIps(): string | null {
  const db = new Database(join(root, "panel.sq3"));
  try { return db.query<{ whitelisted_ips: string | null }, []>("SELECT whitelisted_ips FROM basic_auth WHERE id = 1").get()!.whitelisted_ips; }
  finally { db.close(); }
}

const ALLOW_BASIC = "--allow-basic-auth";
const okCommand = () => ({ ok: true, stdout: "", stderr: "" });

test("basic auth offers an explicit whole-site bypass without minting a token", async () => {
  const original = seedBasicAuth();
  const reply = await act<WpBasicAuthReply>(["sign-in", SHOP, FROM]);
  expect(reply.basicAuth).toMatchObject({ ip: "203.0.113.9", canBypass: true });
  expect(reply.basicAuth.message).toContain("whole site");
  expect(reply.basicAuth.message).toContain("everyone sharing that IP");
  expect(reply.basicAuth.message).toContain("until removed");
  expect(reply.basicAuth.message).toContain("visitor IP protection");
  expect(reply.basicAuth.message).toContain("Cloudflare");
  expect(runuserLog()).toEqual([]);
  expect(basicAuthIps()).toBeNull();
  expect(readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8")).toBe(original);
});

test("a confirmed basic-auth bypass preserves the native allowlist, checks Nginx and reloads once", async () => {
  seedBasicAuth("198.51.100.1,2001:db8::/32");
  const calls: string[] = [];
  const result = await act<WpLoginResult>(["sign-in", SHOP, FROM, ALLOW_BASIC], {
    run: (command, args) => { calls.push([command, ...args].join(" ")); return okCommand(); },
  });
  expect(result.token).toMatch(/^[0-9a-f]{64}$/);
  expect(basicAuthIps()).toBe("198.51.100.1,2001:db8::/32,203.0.113.9");
  const conf = readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8");
  expect(conf).toContain("satisfy any;\n  allow 198.51.100.1;\n  allow 2001:db8::/32;\n  allow 203.0.113.9;\n  deny all;");
  expect(conf).toContain("auth_basic off;\n    allow all;");
  // A closed location would inherit satisfy any and let the password through; it stays closed.
  expect(conf).toContain("location ~/\\.git {\n    satisfy all;\n    deny all;\n  }");
  expect(conf).toContain("location = /xmlrpc.php {\n    satisfy all;\n    deny all;\n  }");
  expect(calls).toEqual(["nginx -t", "systemctl reload nginx"]);
  expect(runuserLog()).toEqual(["shop PATH"]);
  // Subsequent sign-ins do not edit or reload, including a repeated confirmation.
  await act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: () => { throw new Error("unexpected command"); } });
  expect(basicAuthIps()).toBe("198.51.100.1,2001:db8::/32,203.0.113.9");
  // A later bypass accepts what the first wrote, without adding it again.
  await act(["sign-in", SHOP, "--client-ip=198.51.100.7", ALLOW_BASIC], { run: okCommand });
  expect(readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8").match(/satisfy all;/g)).toHaveLength(2);
});

test("the site's own Varnish include does not stop a basic-auth bypass, and another site's does", async () => {
  const original = seedBasicAuth();
  const file = join(root, "vhosts", "shop.example.com.conf");
  const withInclude = (domain: string) => original.replace("proxy_pass http://127.0.0.1:8080;", `include /etc/nginx/clp-addons-varnish/${domain}.conf;`);
  writeFileSync(file, withInclude("other.example.com"));
  expect((await act<WpBasicAuthReply>(["sign-in", SHOP, FROM])).basicAuth.canBypass).toBe(false);

  writeFileSync(file, withInclude("shop.example.com"));
  expect((await act<WpBasicAuthReply>(["sign-in", SHOP, FROM])).basicAuth.canBypass).toBe(true);
  expect((await act<WpLoginResult>(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand })).token).toMatch(/^[0-9a-f]{64}$/);
  const conf = readFileSync(file, "utf8");
  expect(conf).toContain("  allow 203.0.113.9;\n");
  expect(conf).toContain("include /etc/nginx/clp-addons-varnish/shop.example.com.conf;");
});

test("existing native IP and CIDR bypasses include canonical IPv6 and mapped IPv4", async () => {
  seedBasicAuth("203.0.113.0/24,2001:db8::1");
  for (const ip of ["203.0.113.9", "2001:0DB8:0:0::1", "::ffff:203.0.113.9"]) {
    expect((await act<WpLoginResult>(["sign-in", SHOP, `--client-ip=${ip}`])).token).toBeDefined();
  }
  expect((await act<WpBasicAuthReply>(["sign-in", SHOP, "--client-ip=198.51.100.2"])).basicAuth.canBypass).toBe(true);
});

test("only an administrator with an IP can allow basic auth, and site ownership is still checked", async () => {
  seedBasicAuth();
  for (const user of ["shopkeeper", "manager", "boss"]) {
    expect((await act<WpBasicAuthReply>(["sign-in", SHOP, FROM, `--as-user=${user}`])).basicAuth.canBypass).toBe(false);
    await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC, `--as-user=${user}`])).rejects.toThrow("only an administrator");
  }
  expect((await act<WpBasicAuthReply>(["sign-in", SHOP])).basicAuth.canBypass).toBe(false);
  await expect(act(["sign-in", SHOP, ALLOW_BASIC])).rejects.toThrow("only an administrator");
  await expect(act(["sign-in", SHOP, FROM, "--as-user=nosy"])).rejects.toThrow("not yours");
  expect(basicAuthIps()).toBeNull();
  expect(runuserLog()).toEqual([]);
});

test("inactive basic auth does not gate sign-in", async () => {
  seedBasicAuth(null, false);
  expect((await act<WpLoginResult>(["sign-in", SHOP, FROM])).token).toBeDefined();
  expect(basicAuthIps()).toBeNull();
});

for (const failure of ["validation", "mint", "reload"] as const) {
  test(`a basic-auth ${failure} failure restores the vhost and database`, async () => {
    const original = seedBasicAuth("198.51.100.1");
    let commands = 0;
    if (failure === "mint") writeFileSync(join(root, "runuser"), "#!/bin/sh\necho denied >&2\nexit 1\n");
    await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], {
      run: () => {
        commands++;
        return commands === (failure === "validation" ? 1 : failure === "reload" ? 2 : -1)
          ? { ok: false, stdout: "", stderr: "test failure" } : okCommand();
      },
    })).rejects.toThrow(failure === "mint" ? "denied" : "test failure");
    expect(basicAuthIps()).toBe("198.51.100.1");
    expect(readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8")).toBe(original);
    expect(commands).toBe(failure === "reload" ? 4 : failure === "mint" ? 0 : 2);
    if (failure === "validation") expect(runuserLog()).toEqual(["shop PATH"]);
  });
}

test("untrusted or customized vhosts are refused without altering protection", async () => {
  seedBasicAuth();
  const path = join(root, "vhosts", "shop.example.com.conf");
  chmodSync(path, 0o666);
  await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand })).rejects.toThrow("group- and world-writable (mode 666)");
  chmodSync(path, 0o640);
  const content = readFileSync(path, "utf8");
  writeFileSync(path, content.replace('"Restricted Area"', '"Custom"'));
  await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand })).rejects.toThrow("customized");
  rmSync(path);
  const target = join(root, "linked-vhost");
  writeFileSync(target, content);
  symlinkSync(target, path);
  await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand })).rejects.toThrow("it is a symlink");
  expect(readFileSync(target, "utf8")).toBe(content);
  expect(basicAuthIps()).toBeNull();
  expect(runuserLog()).toEqual(["shop PATH", "shop PATH", "shop PATH"]);
});

test("maintenance and basic auth need separate consent and neither changes during preflight", async () => {
  seedBasicAuth();
  writeFileSync(join(root, "maintenance.conf"), "");
  writeFileSync(maintenanceFile("shop.example.com", "on"), "");
  expect((await act<WpMaintenanceReply>(["sign-in", SHOP, FROM, ALLOW_BASIC])).maintenance).toBeDefined();
  expect((await act<WpBasicAuthReply>(["sign-in", SHOP, FROM, "--add-bypass"])).basicAuth).toBeDefined();
  expect(existsSync(maintenanceFile("shop.example.com", "bypass_203.0.113.9"))).toBe(false);
  expect(basicAuthIps()).toBeNull();
  expect(runuserLog()).toEqual([]);
  await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC, "--add-bypass"], {
    run: () => ({ ok: false, stderr: "Nginx failed", stdout: "" }),
  })).rejects.toThrow("Nginx failed");
  expect(existsSync(maintenanceFile("shop.example.com", "bypass_203.0.113.9"))).toBe(false);
  const result = await act<WpLoginResult>(["sign-in", SHOP, FROM, ALLOW_BASIC, "--add-bypass"], { run: okCommand });
  expect(result.token).toBeDefined();
  expect(basicAuthIps()).toBe("203.0.113.9");
  expect(existsSync(maintenanceFile("shop.example.com", "bypass_203.0.113.9"))).toBe(true);
});

test("maintenance runs after the native bypass commits, so its failure preserves that accepted bypass", async () => {
  const original = seedBasicAuth();
  writeFileSync(join(root, "maintenance.conf"), "");
  writeFileSync(maintenanceFile("shop.example.com", "on"), "");
  // A directory where the site's lock file belongs makes taking the lock fail.
  mkdirSync(join(root, "locks"), { mode: 0o700 });
  mkdirSync(join(root, "locks", `maintenance-${Bun.CryptoHasher.hash("sha256", "shop.example.com", "hex")}.lock`));
  await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC, "--add-bypass"], { run: okCommand })).rejects.toThrow();
  expect(basicAuthIps()).toBe("203.0.113.9");
  expect(readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8")).not.toBe(original);
  expect(existsSync(maintenanceFile("shop.example.com", "bypass_203.0.113.9"))).toBe(false);
});


test("minting does not hold CloudPanel's database write lock", async () => {
  seedBasicAuth();
  let minted = false;
  await act(["sign-in", SHOP, FROM, ALLOW_BASIC], {
    now: () => {
      const panelWriter = new Database(join(root, "panel.sq3"));
      try {
        panelWriter.exec("PRAGMA busy_timeout = 1; BEGIN IMMEDIATE; UPDATE user SET status = status; COMMIT;");
        minted = true;
      } finally { panelWriter.close(); }
      return new Date();
    },
    run: okCommand,
  });
  expect(minted).toBe(true);
  expect(basicAuthIps()).toBe("203.0.113.9");
});


test("a mapped request address creates IPv4 bypasses for both Nginx gates", async () => {
  seedBasicAuth();
  writeFileSync(join(root, "maintenance.conf"), "");
  writeFileSync(maintenanceFile("shop.example.com", "on"), "");
  const ip = "::ffff:203.0.113.9";
  const result = await act<WpLoginResult>(["sign-in", SHOP, `--client-ip=${ip}`, ALLOW_BASIC, "--add-bypass"], { run: okCommand });
  expect(result.token).toBeDefined();
  expect(basicAuthIps()).toBe("203.0.113.9");
  const conf = readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8");
  expect(conf).toContain("allow 203.0.113.9;");
  expect(conf).not.toContain("::ffff:");
  expect(existsSync(maintenanceFile("shop.example.com", "bypass_203.0.113.9"))).toBe(true);
  expect(existsSync(maintenanceFile("shop.example.com", "bypass_::ffff:cb00:7109"))).toBe(false);
});

test("a mapped IPv6 network does not admit an IPv4 request until its host is allowed", async () => {
  seedBasicAuth("::ffff:203.0.113.0/120");
  expect((await act<WpBasicAuthReply>(["sign-in", SHOP, FROM])).basicAuth.canBypass).toBe(true);
  await act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand });
  expect(basicAuthIps()).toBe("::ffff:203.0.113.0/120,203.0.113.9");
});

test("only complete generated basic-auth lines can be rewritten", async () => {
  const original = seedBasicAuth();
  const path = join(root, "vhosts", "shop.example.com.conf");
  for (const customized of [
    original.replace('  auth_basic "Restricted Area";', '# auth_basic "Restricted Area";'),
    original.replace('  auth_basic "Restricted Area";', '  #auth_basic "Restricted Area";'),
    original.replace('  auth_basic "Restricted Area";', '  set $custom 1; auth_basic "Restricted Area";'),
    original.replace('shop.example.com;\n  location /', 'shop.example.com; # custom\n  location /'),
    original.replace('shop.example.com;\n  location /', 'shop.example.com; auth_basic off;\n  location /'),
    original.replace('  location /', '  auth_basic "Another restriction";\n  location /'),
  ]) {
    writeFileSync(path, customized);
    await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand })).rejects.toThrow("customized or ambiguous");
    expect(readFileSync(path, "utf8")).toBe(customized);
    expect(basicAuthIps()).toBeNull();
  }
});

test("a vhost the bypass would refuse is not offered", async () => {
  const original = seedBasicAuth();
  writeFileSync(join(root, "vhosts", "shop.example.com.conf"), original.replace("  location / {", "  location /custom { allow all; }\n  location / {"));
  const reply = await act<WpBasicAuthReply>(["sign-in", SHOP, FROM]);
  expect(reply.basicAuth).toMatchObject({ canBypass: false });
  expect(reply.basicAuth.message).toContain("customized");
});

test("custom access rules cannot become public access when satisfy any is added", async () => {
  const original = seedBasicAuth();
  const path = join(root, "vhosts", "shop.example.com.conf");
  for (const extra of [
    "allow all;", "deny all;", "satisfy all;",
    "include /etc/nginx/cloudflare/ips;", "include /etc/nginx/custom-access.conf;",
    "location /custom { allow all; }", "location /custom { include /etc/nginx/custom-access.conf; }",
    "location /custom { deny all; allow 10.0.0.1; }", "location /custom { satisfy any; deny all; }",
    'location /custom { auth_basic "Custom"; }',
  ]) {
    const customized = original.replace('  auth_basic "Restricted Area";', `${extra}\n  auth_basic "Restricted Area";`);
    writeFileSync(path, customized);
    await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand })).rejects.toThrow("customized or ambiguous");
    expect(basicAuthIps()).toBeNull();
    expect(readFileSync(path, "utf8")).toBe(customized);
  }
});

test("quoted and commented access words and the native maintenance include are preserved", async () => {
  const original = seedBasicAuth();
  const path = join(root, "vhosts", "shop.example.com.conf");
  const prefix = '# allow all; {\n  add_header X-Note "allow all; {";\n  include /etc/nginx/clp-addons-maintenance.conf;\n';
  writeFileSync(path, original.replace('  auth_basic "Restricted Area";', `${prefix}  auth_basic "Restricted Area";`));
  await act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand });
  expect(basicAuthIps()).toBe("203.0.113.9");
  expect(readFileSync(path, "utf8")).toContain(prefix);
});

test("disabled basic-auth directives accept whitespace without looking like another active block", async () => {
  const original = seedBasicAuth();
  const path = join(root, "vhosts", "shop.example.com.conf");
  writeFileSync(path, original.replace('auth_basic off;', 'auth_basic  \t\n      off \t;').replaceAll('\n', '\r\n'));
  const result = await act<WpLoginResult>(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand });
  expect(result.token).toBeDefined();
  expect(basicAuthIps()).toBe("203.0.113.9");
  expect(readFileSync(path, "utf8")).toContain('auth_basic  \t\r\n      off \t;');
});

test("a busy panel writer can finish before the basic-auth update takes its write lock", async () => {
  seedBasicAuth();
  const child = Bun.spawn([process.execPath, "-e", `
    const { Database } = require("bun:sqlite");
    const db = new Database(process.argv[1]);
    db.exec("BEGIN IMMEDIATE;");
    console.log("locked");
    setTimeout(() => { db.exec("COMMIT;"); db.close(); }, 500);
  `, join(root, "panel.sq3")], { stdout: "pipe", stderr: "pipe" });
  try {
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked");
    reader.releaseLock();
    const result = await act<WpLoginResult>(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand });
    expect(result.token).toBeDefined();
    expect(basicAuthIps()).toBe("203.0.113.9");
  } finally {
    child.kill();
    await child.exited;
  }
});

test("a commit blocked by a panel reader restores both the vhost and database after reload", async () => {
  const original = seedBasicAuth();
  const reader = new Database(join(root, "panel.sq3"));
  const calls: string[] = [];
  reader.exec("BEGIN; SELECT * FROM basic_auth;");
  try {
    await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], {
      run: (command, args) => { calls.push([command, ...args].join(" ")); return okCommand(); },
    })).rejects.toThrow("locked");
    expect(basicAuthIps()).toBeNull();
    expect(readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8")).toBe(original);
    expect(calls).toEqual(["nginx -t", "systemctl reload nginx", "nginx -t", "systemctl reload nginx"]);
  } finally {
    reader.exec("ROLLBACK;");
    reader.close();
  }
});

for (const hangs of ["validation", "reload"] as const) {
  test(`a hung Nginx ${hangs} is killed and recovery finishes before the gateway deadline`, async () => {
    const original = seedBasicAuth();
    const nginx = join(root, "nginx-command");
    const systemctl = join(root, "systemctl-command");
    writeFileSync(nginx, hangs === "validation" ? '#!/bin/sh\nexec sleep 20\n' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    writeFileSync(systemctl, '#!/bin/sh\nexec sleep 20\n', { mode: 0o700 });
    const started = Date.now();
    await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], {
      paths: { ...options().paths, nginx, systemctl },
    })).rejects.toThrow(hangs === "validation" ? "Nginx validation failed" : "Nginx reload failed");
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(basicAuthIps()).toBeNull();
    expect(readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8")).toBe(original);
  }, 10_000);
}

test("worker handover failure waits for the restored generation before returning", async () => {
  const original = seedBasicAuth();
  let reloads = 0;
  let recoveryFinished = false;
  await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], {
    run: okCommand,
    reloadNginx: async (signal) => {
      signal();
      if (++reloads === 1) throw new Error("handover failed");
      expect(basicAuthIps()).toBeNull();
      expect(readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8")).toBe(original);
      await Bun.sleep(10);
      recoveryFinished = true;
    },
  })).rejects.toThrow("handover failed");
  expect(recoveryFinished).toBe(true);
  expect(reloads).toBe(2);
});

test("native allowlist rewrites normalize mapped hosts while preserving CIDR entries", async () => {
  seedBasicAuth("::ffff:198.51.100.1,::FFFF:C633:6402,::ffff:198.51.100.0/120,2001:db8::/32");
  await act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand });
  expect(basicAuthIps()).toBe("198.51.100.1,198.51.100.2,::ffff:198.51.100.0/120,2001:db8::/32,203.0.113.9");
  const conf = readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8");
  expect(conf).toContain("allow 198.51.100.1;");
  expect(conf).toContain("allow 198.51.100.2;");
  expect(conf).toContain("allow ::ffff:198.51.100.0/120;");
  expect(conf).toContain("allow 2001:db8::/32;");
  expect(conf).not.toContain("allow ::ffff:198.51.100.1;");
});

for (const stored of ["::ffff:203.0.113.9", "::FFFF:CB00:7109"]) {
  test(`a stored mapped host ${stored} requires consent to repair its IPv4 bypass`, async () => {
    const original = seedBasicAuth(stored);
    expect((await act<WpBasicAuthReply>(["sign-in", SHOP, FROM])).basicAuth.canBypass).toBe(true);
    expect((await act<WpBasicAuthReply>(["sign-in", SHOP, FROM, "--as-user=shopkeeper"])).basicAuth.canBypass).toBe(false);
    expect(runuserLog()).toEqual([]);
    expect(basicAuthIps()).toBe(stored);
    expect(readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8")).toBe(original);
    await act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand });
    expect(basicAuthIps()).toBe("203.0.113.9");
    const conf = readFileSync(join(root, "vhosts", "shop.example.com.conf"), "utf8");
    expect(conf.match(/allow 203\.0\.113\.9;/g)).toHaveLength(1);
    expect(conf).not.toContain("::ffff:");
    expect((await act<WpLoginResult>(["sign-in", SHOP, FROM, "--as-user=shopkeeper"])).token).toBeDefined();
  });
}

test("invalid mapped hosts in the native allowlist are refused", async () => {
  seedBasicAuth("::ffff:256.51.100.1");
  await expect(act(["sign-in", SHOP, FROM, ALLOW_BASIC], { run: okCommand })).rejects.toThrow("invalid address");
  expect(runuserLog()).toEqual([]);
  expect(basicAuthIps()).toBe("::ffff:256.51.100.1");
});
