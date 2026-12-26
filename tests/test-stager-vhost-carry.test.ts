// Carrying a source site's vhost onto its clone. site:add:php is the only
// site:add verb with a --vhostTemplate option, so for a static or
// reverse-proxy clone the source's config can only be carried by writing the
// panel record and rendering the file. Rendering it means knowing what this
// panel put in each {{placeholder}} -- learned by comparing the pair the panel
// wrote for the clone a moment ago, rather than by reimplementing a processor
// list a panel update can change.
//
// A wrong value here is a wrong nginx config, so what most of this pins is the
// refusals: the walk must consume the rendered file exactly to EOF, and a
// placeholder appearing twice must resolve identically both times.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  carryVhost, composeVhostBodyContent, learnVhostMapContent, recoverCarriedVhosts, repairCopies,
  renderVhostBodyResult, vhostBackupPath, vhostTemplateBodyFromContent, vhostTemplateFile,
} from "../addons/stager/action";
import { managedVhostLines, moveSiteRoot, withCloudPanelPlaceholders } from "../lib/site-vhost";

const repo = join(import.meta.dir, "..");

/** The learned map, or a one-entry map naming the refusal. */
function learn(stored: string, rendered: string): Map<string, string> {
  const result = learnVhostMapContent(stored, rendered);
  return result.map ?? new Map([["REJECT", result.reason]]);
}

function render(body: string, stored: string, rendered: string): string {
  const learned = learnVhostMapContent(stored, rendered);
  if (!learned.map) return `LEARN-REJECT: ${learned.reason}`;
  const result = renderVhostBodyResult(body, learned.map);
  return result.value === null ? `RENDER-REJECT: ${result.reason}` : result.value;
}

describe("building the carried-over template", () => {
  const SOURCE = [
    "server {",
    "  listen 443 ssl;",
    "  server_name example.com www1.example.com;",
    "  {{root}}",
    '  add_header Link "<https://example.com/api>; rel=preconnect";',
    '  add_header X-Unrelated "https://notexample.com/keep";',
    "}",
  ].join("\n");

  const build = () => vhostTemplateBodyFromContent(SOURCE, "example.com", "stg.example.com") ?? "";

  // First, because two of the assertions below are phrased as absences and an
  // empty string satisfies both. When this function broke, one still reported ok.
  test("the builder produced a template at all", () => {
    expect(build().trim().length).toBeGreaterThan(0);
  });

  test("the generated server_name becomes the placeholder again", () => {
    expect(build()).toInclude("{{server_name}}");
    expect(build()).not.toInclude("server_name example.com");
  });

  test("a hand edit naming the source is rewritten to the target", () => {
    expect(build()).toInclude("<https://stg.example.com/api>");
  });

  test("a hostname that merely ends in the source is left alone", () => {
    expect(build()).toInclude("https://notexample.com/keep");
  });

  test("the clone's own name is not mangled into a double prefix", () => {
    expect(build()).not.toInclude("stg.stg.example.com");
  });

  test("the lines System Tweaks points at the source's own paths become placeholders again", () => {
    const managed = `server {
  server_name shop.example.com;
  access_log /var/log/clp-addons-nginx/shop/access.log cloudflare;
  error_log /var/log/clp-addons-nginx/shop/error.log;
  location / {
    include /etc/nginx/clp-addons-varnish/shop.example.com.conf;
  }
}`;
    expect(vhostTemplateBodyFromContent(managed, "shop.example.com", "stg.example.com")?.trimEnd()).toBe(`server {
  {{server_name}}
  {{nginx_access_log}}
  {{nginx_error_log}}
  location / {
    {{varnish_proxy_pass}}
  }
}`);
    // Written straight onto a site that exists, they become that site's own, or stay placeholders CloudPanel filled there.
    const stock = managed.replaceAll("shop.example.com", "stg.example.com").replaceAll("nginx/shop/", "nginx/stg/").replace("cloudflare;", "main;");
    expect(composeVhostBodyContent(managed, stock, "shop.example.com", "stg.example.com")).toBe(stock);
    const plain = "server {\n  server_name stg.example.com;\n  {{nginx_access_log}}\n  {{varnish_proxy_pass}}\n}";
    expect(composeVhostBodyContent(managed, plain, "shop.example.com", "stg.example.com")).toContain("    {{varnish_proxy_pass}}\n");
  });

  test("a Cloudflare-only site's include leaves with its log line, and stays with the target's own", () => {
    const body = (domain: string, user: string, cloudflare: boolean) => `server {
  server_name ${domain};
  access_log /var/log/clp-addons-nginx/${user}/access.log ${cloudflare ? "cloudflare;\n  include /etc/nginx/cloudflare/ips;" : "main;"}
  {{root}}
}`;
    const source = body("shop.example.com", "shop", true);
    expect(vhostTemplateBodyFromContent(source, "shop.example.com", "stg.example.com")?.trimEnd()).toBe(`server {
  {{server_name}}
  {{nginx_access_log}}
  {{root}}
}`);
    for (const [from, to] of [[true, true], [true, false], [false, true]] as const) {
      const target = body("stg.example.com", "stg", to);
      expect(composeVhostBodyContent(body("shop.example.com", "shop", from), target, "shop.example.com", "stg.example.com")).toBe(target);
    }
  });

  test("the template tells CloudPanel the source's root directory and that its sites have Varnish", () => {
    const varnish = { controller: "wordpress" };
    expect(vhostTemplateFile("server {\n  {{varnish_proxy_pass}}\n}", "public", () => varnish))
      .toBe('#{"rootDirectory":"public","varnishCacheSettings":{"controller":"wordpress"}}\nserver {\n  {{varnish_proxy_pass}}\n}\n');
    expect(vhostTemplateFile("server {\n}", "", () => varnish)).toBe("server {\n}\n");
  });

  test("CloudPanel's other placeholders survive untouched", () => {
    expect(build()).toInclude("{{root}}");
  });
});

describe("learning what CloudPanel substituted into a vhost", () => {
  // Modelled line for line on a real stored/rendered pair off a CloudPanel
  // 2.5.4 box: a placeholder on its own line, one inline inside a directive,
  // one appearing twice, one expanding to several lines and one to nothing.
  const STORED = [
    "server {",
    "  {{ssl_certificate}}",
    "  server_name stg.example.com;",
    "  {{root}}",
    "",
    "  {{nginx_access_log}}",
    "",
    "  {{settings}}",
    "",
    "  location / {",
    "    {{root}}",
    "  }",
    "",
    "  location ~ .php$ {",
    "    fastcgi_pass 127.0.0.1:{{php_fpm_port}};",
    '    fastcgi_param PHP_VALUE "{{php_settings}}";',
    "  }",
    "}",
  ].join("\n");

  const ROOT = "root /home/addon-stgexamp-ab12cd/htdocs/stg.example.com;";
  const RENDERED = [
    "server {",
    "  ssl_certificate /etc/nginx/ssl-certificates/stg.example.com.crt;",
    "  server_name stg.example.com;",
    `  ${ROOT}`,
    "",
    "  access_log /home/addon-stgexamp-ab12cd/logs/nginx/access.log main;",
    "",
    "  ",
    "",
    "  location / {",
    `    ${ROOT}`,
    "  }",
    "",
    "  location ~ .php$ {",
    "    fastcgi_pass 127.0.0.1:18031;",
    '    fastcgi_param PHP_VALUE "',
    "memory_limit=512M;",
    'display_errors=off;";',
    "  }",
    "}",
    // The panel writes the rendered template plus one newline the template
    // itself does not carry. Every site on the box measured this way.
    "",
  ].join("\n");

  test("the walk recovers every placeholder", () => {
    const map = learn(STORED, RENDERED);
    expect(map.has("REJECT")).toBe(false);
    expect(map.size).toBe(6);
  });

  test("a placeholder on its own line", () => {
    expect(learn(STORED, RENDERED).get("ssl_certificate"))
      .toBe("ssl_certificate /etc/nginx/ssl-certificates/stg.example.com.crt;");
  });

  test("one inline inside a directive", () => {
    expect(learn(STORED, RENDERED).get("php_fpm_port")).toBe("18031");
  });

  test("one that appears twice resolves once", () => {
    expect(learn(STORED, RENDERED).get("root")).toBe(ROOT);
  });

  test("one that expands to several lines", () => {
    expect(learn(STORED, RENDERED).get("php_settings")).toBe("\nmemory_limit=512M;\ndisplay_errors=off;");
  });

  test("one that expands to nothing", () => {
    expect(learn(STORED, RENDERED).get("settings")).toBe("");
  });

  // Rendering the stored body back through its own learned map must reproduce
  // the file it was learned from. If that does not hold, nothing built on the
  // map can be trusted either.
  test("the map round-trips the body it was learned from", () => {
    expect(`${render(STORED, STORED, RENDERED)}\n`).toBe(RENDERED);
  });

  // The walk is only sound because it fails rather than guesses. These would
  // otherwise produce a plausible-looking map and a wrong nginx config.
  describe("refusals", () => {
    // Reading forwards takes the shortest value that reaches the next literal,
    // so a wrong guess usually surfaces as a later literal failing to match --
    // but not when the literal between two DIFFERENT placeholders also occurs
    // inside the first one's value, because then the short reading and the
    // long one both consume the file to EOF. No stock CloudPanel template on
    // this box triggers it; the layout that does is one they already use, a
    // multi-line placeholder directly above another at the same indent.
    test("a boundary that could sit in two places is refused, and says so", () => {
      const ambiguous = learn(
        ["server {", "  {{settings}}", "  {{root}}", "}"].join("\n"),
        ["server {", "  include /etc/nginx/a;", "  include /etc/nginx/b;",
         "  root /home/u/htdocs/d;", "}", ""].join("\n"));
      expect(ambiguous.get("REJECT")).toBeDefined();
      expect(ambiguous.get("REJECT")).toInclude("more than one way");
    });

    // The same shape with the ambiguity removed resolves, so what is being
    // refused is the ambiguity and not the layout.
    test("the same layout without the ambiguity still resolves", () => {
      const unambiguous = learn(
        ["server {", "  {{settings}}", "  root {{root}};", "}"].join("\n"),
        ["server {", "  include /etc/nginx/a;", "  include /etc/nginx/b;",
         "  root /home/u/htdocs/d;", "}", ""].join("\n"));
      expect(unambiguous.get("settings")).toBe("include /etc/nginx/a;\n  include /etc/nginx/b;");
      expect(unambiguous.get("root")).toBe("/home/u/htdocs/d");
    });

    // The live layout this fires on: two log placeholders at one indent, where
    // the first expands to more than a line.
    test("a multi-line placeholder above another at the same indent is refused", () => {
      const logs = learn(
        ["server {", "  {{nginx_access_log}}", "  {{nginx_error_log}}", "}"].join("\n"),
        ["server {", "  access_log /home/u/logs/nginx/access.log main;",
         "  access_log /home/u/logs/nginx/json.log json;",
         "  error_log /home/u/logs/nginx/error.log;", "}", ""].join("\n"));
      expect(logs.get("REJECT")).toBeDefined();
    });

    // `{{ root }}` is not `{{root}}`. Template::getPlaceholders() matches
    // /{{[\sa-zA-Z0-9_]+}}/ so the panel recognises it, but
    // Processor::$placeholder is the exact string `{{root}}` and replace() is
    // a plain str_replace, so no processor ever fills it and
    // removeEmptyPlaceholders() blanks it. Folding the whitespace away gave a
    // rendered file with a root directive and a stored body the panel will
    // regenerate without one -- nginx -t passes, the clone serves, and the
    // document root vanishes the next time anything touches the site.
    test("a placeholder with whitespace in its braces is refused, learning and rendering", () => {
      expect(learn("server {\n  {{ root }}\n}", "server {\n  \n}\n").get("REJECT")).toBeDefined();
      const body = render("server {\n  {{ root }}\n}", STORED, RENDERED);
      expect(body).toStartWith("RENDER-REJECT");
      expect(body).toInclude("invalid");
    });

    test("two placeholders with nothing between them are refused", () => {
      const adjacent = learn("server {\n  {{settings}}{{root}}\n}", "server {\n  ab\n}\n");
      expect(adjacent.get("REJECT")).toInclude("next to each other");
    });

    test("a walk that does not consume the file is refused", () => {
      expect(learn(STORED, `${RENDERED}# something the template does not have\n`).get("REJECT")).toBeDefined();
    });

    test("a placeholder that would resolve two ways is refused, and says which", () => {
      const inconsistent = learn(STORED, RENDERED.replace(`    ${ROOT}`, "    root /somewhere/else;"));
      expect(inconsistent.get("REJECT")).toInclude("{{root}}");
    });

    // CloudPanel's own removeEmptyPlaceholders() blanks leftovers; copying
    // that here would turn an unknown {{root}} into a server block with no
    // document root, which nginx accepts and serves as the wrong thing.
    test("a placeholder the panel did not use is refused, not blanked", () => {
      const unknown = render(STORED.replace("{{root}}", "{{nodejs_proxy_pass}}"), STORED, RENDERED);
      expect(unknown).toStartWith("RENDER-REJECT");
      expect(unknown).toInclude("nodejs_proxy_pass");
    });

    // The column's convention is not the file's, and the difference is load
    // bearing. Every panel-written site.vhost_template on this box ends with
    // `}` -- all 31 rows measured -- while the file it renders to ends with
    // exactly one newline, and the walk compensates for that. A body stored
    // with a trailing newline is therefore a body this addon cannot read back:
    // the clone this implementation first produced, stg.demo.clp-stg.local,
    // stored 10 as its last codepoint and refused to be cloned again.
    test("a stored body carrying a trailing newline is refused", () => {
      const withNewline = learn(`${STORED}\n`, RENDERED);
      expect(withNewline.get("REJECT")).toInclude("does not end with the text after");
    });
  });

  // So the installer has to stage the two halves the way the panel writes
  // them: the row without a trailing newline, the file with one. Driven with
  // chown, nginx, systemctl and CloudPanel's sqlite3 stubbed, against a panel
  // database and vhost directory in a temporary directory.
  describe("staging the two halves", () => {
    const SOURCE_STORED = "server {\n  server_name example.com;\n  {{root}}\n  location /custom { return 204; }\n}";
    const TARGET_STORED = "server {\n  server_name stg.example.com;\n  {{root}}\n}";
    const TARGET_RENDERED = "server {\n  server_name stg.example.com;\n  root /home/stg/htdocs/stg.example.com;\n}\n";
    const COMPOSED = "server {\n  server_name stg.example.com;\n  {{root}}\n  location /custom { return 204; }\n}";

    function stubCommands(dir: string, fail: { nginxTest?: boolean; reload?: boolean } = {}): string {
      const bin = `${dir}/bin`;
      mkdirSync(bin, { recursive: true });
      const stub = (name: string, body: string) => writeFileSync(`${bin}/${name}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      stub("chown", "exit 0");
      stub("nginx", fail.nginxTest ? "exit 1" : "exit 0");
      stub("systemctl", fail.reload ? "exit 1" : "exit 0");
      stub("runuser", 'shift 3\nexec "$@"');
      // CloudPanel's sqlite3 CLI, with its readfile() inlined for bun:sqlite.
      writeFileSync(`${bin}/sqlite3.ts`, `
        import { Database } from "bun:sqlite";
        import { readFileSync } from "node:fs";
        const [path, statement] = process.argv.slice(2);
        const sql = statement.replace(/readfile\\('((?:[^']|'')*)'\\)/g, (_, file) => "'" + readFileSync(file.replaceAll("''", "'"), "utf8").replaceAll("'", "''") + "'");
        new Database(path).exec(sql);
      `);
      stub("sqlite3", `exec "${process.execPath}" "${bin}/sqlite3.ts" "$@"`);
      return bin;
    }

    test("copies an earlier version served from their site directory, or without a backend, are repaired", () => {
      const dir = mkdtempSync(`${tmpdir()}/clp-stager-repair-`);
      const oldPath = process.env.PATH;
      try {
        const bin = stubCommands(dir);
        process.env.PATH = `${bin}:${oldPath ?? ""}`;
        mkdirSync(`${dir}/vhosts`);
        mkdirSync(`${dir}/tmp`);
        const db = new Database(`${dir}/panel.db`);
        db.run("CREATE TABLE site (domain_name TEXT, type TEXT, user TEXT, root_directory TEXT, application TEXT, varnish_cache INTEGER, vhost_template TEXT, updated_at TEXT)");
        db.run("CREATE TABLE vhost_template (name TEXT, root_directory TEXT)");
        db.run("INSERT INTO vhost_template VALUES ('Laravel 13', 'public'), ('WordPress', NULL)");
        const add = (domain: string, user: string, application: string, index: string, varnish = 0) => {
          const body = `server {\n  server_name ${domain};\n  {{root}}\n  location / {\n    {{varnish_proxy_pass}}\n    proxy_redirect off;\n  }\n}`;
          db.query("INSERT INTO site VALUES (?, 'php', ?, ?, ?, ?, ?, '')").run(domain, user, domain, application, varnish, body);
          mkdirSync(`${dir}/home/${user}/htdocs/${domain}/public`, { recursive: true });
          writeFileSync(`${dir}/home/${user}/htdocs/${domain}/index.php`, index);
          writeFileSync(`${dir}/vhosts/${domain}.conf`,
            `${body.replace("{{root}}", `root /home/${user}/htdocs/${domain};`).replace("{{varnish_proxy_pass}}", varnish ? "proxy_pass http://127.0.0.1:6081;" : "")}\n`);
        };
        const placeholder = "<?php echo 'Hello World :-)'; ?>";
        add("copy.example.com", "addon-copy", "Laravel 13", placeholder);
        add("blog.example.com", "addon-blog", "WordPress", "<?php // the site's own");
        // CloudPanel's stored vhost and its file need not match, as after Cloudflare-only.
        add("edited.example.com", "addon-edited", "Laravel 13", placeholder, 1);
        writeFileSync(`${dir}/vhosts/edited.example.com.conf`, "server {\n  root /home/addon-edited/htdocs/edited.example.com;\n  include /etc/nginx/cloudflare/ips;\n}\n");
        // Its own front page is in the site directory, so that is where its source is served from.
        add("moved.example.com", "addon-moved", "Laravel 13", "<?php // the site's own", 1);
        // Symlinked site directory is ignored (never followed as root).
        add("sym.example.com", "addon-sym", "Laravel 13", placeholder, 1);
        rmSync(`${dir}/home/addon-sym/htdocs/sym.example.com`, { recursive: true, force: true });
        mkdirSync(`${dir}/outside/public`, { recursive: true });
        symlinkSync(`${dir}/outside`, `${dir}/home/addon-sym/htdocs/sym.example.com`);
        // Active clone job for a site is skipped by repairCopies.
        add("active.example.com", "addon-active", "Laravel 13", placeholder, 1);
        mkdirSync(`${dir}/jobs/20261222T100000Z-active`, { recursive: true });
        writeFileSync(`${dir}/jobs/20261222T100000Z-active/target`, "active.example.com\n");
        writeFileSync(`${dir}/jobs/20261222T100000Z-active/state`, "running\n");
        add("live.example.com", "live", "Laravel 13", placeholder);
        db.close();
        const paths = {
          lockDir: "", dataBaseDir: "", jobsDir: `${dir}/jobs`, clpctl: "", panelIdentityFile: "", instaticDataDir: "", mysqlDir: "/nonexistent", actionBinary: "",
          panelDb: `${dir}/panel.db`, nginxVhostDir: `${dir}/vhosts`, tempDir: `${dir}/tmp`, sqlite3: `${bin}/sqlite3`,
        };
        expect(repairCopies(paths, `${dir}/home`)).toEqual(["copy.example.com", "blog.example.com", "edited.example.com"]);
        const conf = (domain: string) => readFileSync(`${dir}/vhosts/${domain}.conf`, "utf8");
        expect(conf("copy.example.com")).toContain("root /home/addon-copy/htdocs/copy.example.com/public;");
        expect(conf("copy.example.com")).toContain("    proxy_pass http://127.0.0.1:8080;\n");
        expect(conf("blog.example.com")).toContain("root /home/addon-blog/htdocs/blog.example.com;");
        expect(conf("blog.example.com")).toContain("    proxy_pass http://127.0.0.1:8080;\n");
        expect(conf("edited.example.com")).toContain("root /home/addon-edited/htdocs/edited.example.com/public;\n  include");
        const check = new Database(`${dir}/panel.db`, { readonly: true });
        expect(check.query("SELECT domain_name AS domain, root_directory AS root FROM site ORDER BY rowid").all()).toEqual([
          { domain: "copy.example.com", root: "copy.example.com/public" }, { domain: "blog.example.com", root: "blog.example.com" },
          { domain: "edited.example.com", root: "edited.example.com/public" },
          { domain: "moved.example.com", root: "moved.example.com" },
          { domain: "sym.example.com", root: "sym.example.com" },
          { domain: "active.example.com", root: "active.example.com" },
          { domain: "live.example.com", root: "live.example.com" },
        ]);
        check.close();
        expect(repairCopies(paths, `${dir}/home`)).toEqual([]);
      } finally {
        if (oldPath === undefined) delete process.env.PATH;
        else process.env.PATH = oldPath;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("moveSiteRoot rejects path traversal or unsafe characters and handles trailing slashes in stored root_directory", () => {
      const dir = mkdtempSync(`${tmpdir()}/clp-stager-root-`);
      const oldPath = process.env.PATH;
      try {
        const bin = stubCommands(dir);
        process.env.PATH = `${bin}:${oldPath ?? ""}`;
        mkdirSync(`${dir}/vhosts`);
        mkdirSync(`${dir}/tmp`);
        const db = new Database(`${dir}/panel.db`);
        db.run("CREATE TABLE site (domain_name TEXT, root_directory TEXT, vhost_template TEXT, updated_at TEXT)");
        db.query("INSERT INTO site VALUES ('slash.example.com', 'slash.example.com/', 'server { {{root}} }', '')").run();
        db.close();
        writeFileSync(`${dir}/vhosts/slash.example.com.conf`, "server {\n  root /home/addon-s/htdocs/slash.example.com;\n}\n");
        const paths = { panelDb: `${dir}/panel.db`, sqlite3: `${bin}/sqlite3`, nginxVhostDir: `${dir}/vhosts`, tempDir: `${dir}/tmp` };

        expect(() => moveSiteRoot(paths, "slash.example.com", "slash.example.com/../../etc")).toThrow(/not valid/);
        expect(() => moveSiteRoot(paths, "slash.example.com", "slash.example.com/a$&b")).toThrow(/not valid/);
        moveSiteRoot(paths, "slash.example.com", "slash.example.com/public");
        expect(readFileSync(`${dir}/vhosts/slash.example.com.conf`, "utf8")).toContain("root /home/addon-s/htdocs/slash.example.com/public;");
      } finally {
        if (oldPath === undefined) delete process.env.PATH;
        else process.env.PATH = oldPath;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function carry(fail: { nginxTest?: boolean; reload?: boolean } = {}): { ok: boolean; reason: string; row: string; conf: string; leftovers: string[] } {
      const dir = mkdtempSync(`${tmpdir()}/clp-stager-carry-`);
      const oldPath = process.env.PATH;
      try {
        const bin = stubCommands(dir, fail);
        const panelDb = `${dir}/panel.db`;
        const db = new Database(panelDb);
        db.run("CREATE TABLE site (domain_name TEXT, type TEXT, application TEXT, vhost_template TEXT, updated_at TEXT)");
        db.query("INSERT INTO site VALUES (?, 'static', 'Static', ?, '')").run("example.com", SOURCE_STORED);
        db.query("INSERT INTO site VALUES (?, 'static', 'Static', ?, '')").run("stg.example.com", TARGET_STORED);
        db.close();
        mkdirSync(`${dir}/vhosts`);
        writeFileSync(`${dir}/vhosts/stg.example.com.conf`, TARGET_RENDERED);
        mkdirSync(`${dir}/tmp`);
        const paths = {
          lockDir: `${dir}/lock`, dataBaseDir: `${dir}/data`, jobsDir: `${dir}/jobs`, panelDb,
          clpctl: `${bin}/clpctl`, panelIdentityFile: `${dir}/identity`, nginxVhostDir: `${dir}/vhosts`,
          instaticDataDir: `${dir}/instatic`, mysqlDir: "/nonexistent", actionBinary: `${bin}/clp-addons`, tempDir: `${dir}/tmp`, sqlite3: `${bin}/sqlite3`,
        };
        process.env.PATH = `${bin}:${oldPath ?? ""}`;
        const ctx = { paths, source: "example.com", target: "stg.example.com", siteCreated: true, vhostStage: "" };
        const result = carryVhost(ctx as unknown as Parameters<typeof carryVhost>[0], "static", "Static");
        const check = new Database(panelDb, { readonly: true });
        const row = (check.query("SELECT vhost_template FROM site WHERE domain_name = 'stg.example.com'").get() as { vhost_template: string }).vhost_template;
        check.close();
        return {
          ...result,
          row,
          conf: readFileSync(`${dir}/vhosts/stg.example.com.conf`, "utf-8"),
          leftovers: readdirSync(`${dir}/vhosts`).filter((file) => file !== "stg.example.com.conf"),
        };
      } finally {
        if (oldPath === undefined) delete process.env.PATH;
        else process.env.PATH = oldPath;
        rmSync(dir, { recursive: true, force: true });
      }
    }

    test("the carried body is recorded without a trailing newline, the rendered file with one", () => {
      expect(carry()).toEqual({
        ok: true, reason: "", row: COMPOSED,
        conf: "server {\n  server_name stg.example.com;\n  root /home/stg/htdocs/stg.example.com;\n  location /custom { return 204; }\n}\n",
        leftovers: [],
      });
    });

    test("a config nginx rejects puts the stock file back before the row is touched", () => {
      expect(carry({ nginxTest: true })).toEqual({
        ok: false, reason: "nginx rejected the carried config, so the clone keeps the stock one",
        row: TARGET_STORED, conf: TARGET_RENDERED, leftovers: [],
      });
    });

    // A failure after the panel write has to put the row back as well as the
    // file: the panel regenerates the file from the row, so leaving the row
    // carried would bring the rejected config back.
    test("a reload that fails after the panel write puts back both the row and the file", () => {
      expect(carry({ reload: true })).toEqual({
        ok: false, reason: "nginx would not reload the carried config, so the clone keeps the stock one",
        row: TARGET_STORED, conf: TARGET_RENDERED, leftovers: [],
      });
    });
  });
});

// Four things separate a source's stored body from its clone's, and every one
// of them is something CloudPanel generated rather than something an operator
// chose: the http->https redirect block, which only an apex or www hostname
// earns; the shape of the server_name line; any hand edit that names the
// source hostname; and nothing else at all.
describe("composing a clone's vhost from its source's", () => {
  // A static site's stored body, apex, with the redirect block CloudPanel
  // prepends for one, and two hand edits: one naming the source hostname and
  // one naming a hostname that merely ends in it.
  const STATIC_SOURCE = [
    "server {",
    "  {{ssl_certificate}}",
    "  server_name www.example.com;",
    "  return 301 https://example.com$request_uri;",
    "}",
    "",
    "server {",
    "  {{ssl_certificate}}",
    "  server_name example.com www1.example.com;",
    "  {{root}}",
    '  add_header Content-Security-Policy "default-src https://example.com";',
    '  add_header X-Unrelated "https://notexample.com/keep";',
    "  index index.html;",
    "}",
  ].join("\n");

  const SUB_TARGET = [
    "server {",
    "  {{ssl_certificate}}",
    "  server_name stg.example.com;",
    "  {{root}}",
    "  index index.html;",
    "}",
  ].join("\n");

  const APEX_TARGET = [
    "server {",
    "  {{ssl_certificate}}",
    "  server_name www.staging.test;",
    "  return 301 https://staging.test$request_uri;",
    "}",
    "",
    "server {",
    "  {{ssl_certificate}}",
    "  server_name staging.test www1.staging.test;",
    "  {{root}}",
    "  index index.html;",
    "}",
  ].join("\n");

  const compose = (target: string, targetBody: string) =>
    composeVhostBodyContent(STATIC_SOURCE, targetBody, "example.com", target) ?? "REJECT: composition failed";

  const sub = () => compose("stg.example.com", SUB_TARGET);

  // First, because two of the assertions are phrased as absences and an empty
  // string satisfies both.
  test("composition produced a body at all", () => {
    expect(sub().trim().length).toBeGreaterThan(0);
  });

  test("the source's redirect block is dropped", () => {
    expect(sub()).not.toInclude("return 301");
  });

  test("the clone's own server_name replaces the source's", () => {
    expect(sub()).toInclude("server_name stg.example.com;");
    expect(sub()).not.toInclude("server_name example.com");
  });

  test("a hand edit naming the source is rewritten to the target", () => {
    expect(sub()).toInclude("default-src https://stg.example.com");
  });

  test("a hostname that merely ends in the source is left alone", () => {
    expect(sub()).toInclude("https://notexample.com/keep");
  });

  test("the clone's own name is not mangled into a double prefix", () => {
    expect(sub()).not.toInclude("stg.stg.example.com");
  });

  test("CloudPanel's placeholders survive untouched", () => {
    expect(sub()).toInclude("{{root}}");
    expect(sub()).toInclude("{{ssl_certificate}}");
  });

  // The mirror case: the clone is itself an apex, so it earns a redirect block
  // of its own, taken from what the panel wrote for it rather than from the
  // source's.
  test("an apex clone gets its own redirect block, and only one", () => {
    const apex = compose("staging.test", APEX_TARGET);
    expect(apex).toInclude("return 301 https://staging.test$request_uri;");
    expect(apex).not.toInclude("https://example.com$request_uri");
    expect(apex.match(/return 301/g) ?? []).toHaveLength(1);
    expect(apex).toInclude("server_name staging.test www1.staging.test;");
  });
});

// carryVhost writes the composed config over the clone's own and then runs
// `nginx -t`. A SIGKILL in between -- OOM, `systemctl stop`, a reboot --
// leaves an unvalidated config in service, with the job's own restore never
// run, and it breaks the NEXT reload of any site on the box: a failure nobody
// will connect to a clone that happened hours earlier. So the backup lives
// beside the file under a name nginx does not include, and `prune`, which
// repair runs every fifteen minutes, is what finds it.
describe("a killed clone does not leave the box worse off", () => {
  test("the backup is not something nginx's sites-enabled/*.conf glob loads", () => {
    const paths = { nginxVhostDir: "/etc/nginx/sites-enabled" } as Parameters<typeof vhostBackupPath>[0];
    expect(vhostBackupPath(paths, "example.com").endsWith(".conf")).toBe(false);
  });

  // Driven with nginx and systemctl stubbed, because the point is which file
  // ends up in place rather than whether this box reloads.
  function recover(state: string): { out: string; conf: string; bak: boolean } {
    const dir = mkdtempSync(`${tmpdir()}/clp-stager-recover-`);
    const oldPath = process.env.PATH;
    try {
      const bin = `${dir}/bin`;
      mkdirSync(bin, { recursive: true });
      for (const command of ["nginx", "systemctl", "chown"]) {
        writeFileSync(`${bin}/${command}`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        chmodSync(`${bin}/${command}`, 0o755);
      }
      mkdirSync(`${dir}/vhosts`, { recursive: true });
      mkdirSync(`${dir}/jobs/20260908T120000Z-aaaaaa`, { recursive: true });
      writeFileSync(`${dir}/jobs/20260908T120000Z-aaaaaa/target`, "stg.example.com\n");
      writeFileSync(`${dir}/jobs/20260908T120000Z-aaaaaa/state`, `${state}\n`);
      writeFileSync(`${dir}/vhosts/stg.example.com.conf`, "CARRIED\n");
      writeFileSync(`${dir}/vhosts/stg.example.com.conf.clp-stager-bak`, "STOCK\n");
      const paths = {
        lockDir: `${dir}/lock`, dataBaseDir: `${dir}/data`, jobsDir: `${dir}/jobs`, panelDb: `${dir}/panel.db`,
        clpctl: `${bin}/clpctl`, panelIdentityFile: `${dir}/identity`, nginxVhostDir: `${dir}/vhosts`,
        instaticDataDir: `${dir}/instatic`, mysqlDir: "/nonexistent", actionBinary: `${bin}/clp-addons`, tempDir: `${dir}/tmp`, sqlite3: "sqlite3",
      };
      mkdirSync(paths.tempDir, { recursive: true });
      process.env.PATH = `${bin}:${oldPath ?? ""}`;
      return {
        out: `n=${recoverCarriedVhosts(paths)}`,
        conf: readFileSync(`${dir}/vhosts/stg.example.com.conf`, "utf-8").trim(),
        bak: readdirSync(`${dir}/vhosts`).some((file) => file.endsWith(".clp-stager-bak")),
      };
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a job that did not finish gets its stock vhost put back", () => {
    expect(recover("failed")).toEqual({ out: "n=1", conf: "STOCK", bak: false });
  });

  test("a job that finished keeps its carried vhost, and the leftover is dropped", () => {
    expect(recover("done")).toEqual({ out: "n=0", conf: "CARRIED", bak: false });
  });

  test("a job still running owns that file and is left alone", () => {
    expect(recover("running")).toEqual({ out: "n=0", conf: "CARRIED", bak: true });
  });

  // A record stuck in `running` never expires -- prune skips work in flight --
  // and `clone` refuses a target that already has one, so the hostname is
  // blocked for good. That is what a killed job leaves, because cmdRun writes
  // `running` and only ever writes `done` or `failed` itself.
  describe("what prune sweeps", () => {
    function prune(): { reply: unknown; conf: string; vhosts: string[]; staged: string[] } {
      const dir = mkdtempSync(`${tmpdir()}/clp-stager-prune-`);
      try {
        const bin = `${dir}/bin`;
        mkdirSync(bin, { recursive: true });
        writeFileSync(`${bin}/chown`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        writeFileSync(`${bin}/nginx`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        // No job unit is running, so a job recorded as running was killed.
        writeFileSync(`${bin}/systemctl`, '#!/bin/sh\n[ "$1" = is-active ] && exit 3\nexit 0\n', { mode: 0o755 });
        const job = `${dir}/jobs/20260908T120000Z-aaaaaa`;
        mkdirSync(job, { recursive: true });
        writeFileSync(`${job}/target`, "stg.example.com\n");
        writeFileSync(`${job}/state`, "running\n");
        const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
        utimesSync(job, tenMinutesAgo, tenMinutesAgo);
        mkdirSync(`${dir}/vhosts`);
        writeFileSync(`${dir}/vhosts/stg.example.com.conf`, "CARRIED\n");
        writeFileSync(`${dir}/vhosts/stg.example.com.conf.clp-stager-bak`, "STOCK\n");
        const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        for (const name of ["clp-stager-stage.stale", "clp-stager-stage.fresh", "other.stale"]) {
          mkdirSync(`${dir}/tmp/${name}`, { recursive: true });
          if (name.endsWith(".stale")) utimesSync(`${dir}/tmp/${name}`, twoDaysAgo, twoDaysAgo);
        }
        const paths = { lockDir: `${dir}/lock`, jobsDir: `${dir}/jobs`, nginxVhostDir: `${dir}/vhosts`, tempDir: `${dir}/tmp` };
        const script = `
          import { mock } from "bun:test";
          mock.module("./lib/panel-identity.ts", async () => {
            const real = await import("./lib/panel-identity.ts?prune-sweep");
            return { ...real, readPanelIdentity: () => ({ primary: "panel.example.test", aliases: [] }) };
          });
          Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });
          const { runStagerAction } = await import("./addons/stager/action.ts");
          process.exit(await runStagerAction(["prune"], { paths: ${JSON.stringify(paths)} }));
        `;
        const stdout = execFileSync(process.execPath, ["-e", script], {
          cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }, stdio: ["ignore", "pipe", "ignore"],
        });
        return {
          reply: JSON.parse(stdout.trim()),
          conf: readFileSync(`${dir}/vhosts/stg.example.com.conf`, "utf-8").trim(),
          vhosts: readdirSync(`${dir}/vhosts`).sort(),
          staged: readdirSync(`${dir}/tmp`).sort(),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // The recovery runs after the records are swept: before, the killed job
    // would still read as running and own its carried vhost.
    test("a killed job is failed and its stock vhost put back in the same pass", () => {
      const result = prune();
      expect(result.reply).toEqual({ ok: true, data: { removed: 0, stuck: 1, vhostsRecovered: 1, promotionsRecovered: 0, rootsRemoved: 0 } });
      expect(result.conf).toBe("STOCK");
      expect(result.vhosts).toEqual(["stg.example.com.conf"]);
    });

    test("it also sweeps a staging directory a killed job left in /tmp, and only that", () => {
      expect(prune().staged).toEqual(["clp-stager-stage.fresh", "other.stale"]);
    });

    test("managedVhostLines and withCloudPanelPlaceholders keep System Tweaks' Cloudflare include attached to the access log", () => {
      const stored = [
        "server {",
        "  listen 443 ssl;",
        "  access_log /var/log/clp-addons-nginx/shop/access.log cloudflare;",
        "  include /etc/nginx/cloudflare/ips;",
        "  error_log /var/log/clp-addons-nginx/shop/error.log;",
        "}",
      ].join("\n");
      expect(managedVhostLines(stored, "shop.example.com").get("{{nginx_access_log}}"))
        .toBe("access_log /var/log/clp-addons-nginx/shop/access.log cloudflare;\n  include /etc/nginx/cloudflare/ips;");
      expect(withCloudPanelPlaceholders(stored, "shop.example.com")).toBe([
        "server {",
        "  listen 443 ssl;",
        "  {{nginx_access_log}}",
        "  {{nginx_error_log}}",
        "}",
      ].join("\n"));

      const crlfStored = stored.replaceAll("\n", "\r\n");
      expect(managedVhostLines(crlfStored, "shop.example.com").get("{{nginx_access_log}}"))
        .toBe("access_log /var/log/clp-addons-nginx/shop/access.log cloudflare;\r\n  include /etc/nginx/cloudflare/ips;");
      expect(withCloudPanelPlaceholders(crlfStored, "shop.example.com")).toBe([
        "server {",
        "  listen 443 ssl;",
        "  {{nginx_access_log}}",
        "  {{nginx_error_log}}",
        "}",
      ].join("\r\n"));
    });
  });
});
