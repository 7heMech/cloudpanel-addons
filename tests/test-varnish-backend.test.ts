import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult } from "../lib/command";
import {
  cloudpanelLogrotate, sitesWithOwnLogrotate,
  installVarnishBackends, removeVarnishBackends, syncVarnishBackends, varnishBackend, varnishBackendsActive,
  type VarnishBackendOptions,
} from "../addons/system-tweaks/varnish-backend";
import { transformVhost } from "../addons/firewall/action";
import { isFileLockHeldSync } from "../lib/file-lock";
import { withNginxTransaction, withNginxTransactionAsync, type NginxChange } from "../lib/nginx-transaction";
import { SITE_LOG_DIR } from "../lib/site-vhost";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const TEMPLATE = `server {
  listen 443 ssl;
  server_name shop.example.com;
  {{root}}

  location / {
    {{varnish_proxy_pass}}
    proxy_set_header Host $host;
  }
}

server {
  listen 8080;
  {{root}}
}`;

const rendered = (proxy: string) => TEMPLATE.replaceAll("{{root}}", "root /home/shop/htdocs/shop.example.com;")
  .replace("{{varnish_proxy_pass}}", proxy) + "\n";

const INCLUDE_LINE = (dir: string, domain: string) => `include ${join(dir, "varnish")}/${domain}.conf;`;

interface Fixture { dir: string; db: string; commands: string[]; options: VarnishBackendOptions; settings: (user: string, value: unknown) => void }

function fixture(nginxTest = true): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "clp-varnish-"));
  dirs.push(dir);
  const db = join(dir, "db.sq3");
  const panel = new Database(db, { create: true });
  panel.exec("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, user TEXT, varnish_cache INTEGER, vhost_template TEXT, updated_at TEXT);");
  panel.query("INSERT INTO site (domain_name, user, varnish_cache, vhost_template) VALUES (?, ?, ?, ?)").run("shop.example.com", "shop", 1, TEMPLATE);
  panel.query("INSERT INTO site (domain_name, user, varnish_cache, vhost_template) VALUES (?, ?, ?, ?)").run("static.example.com", "static", 0, "server { {{root}} }");
  panel.close();
  mkdirSync(join(dir, "sites-enabled"));
  writeFileSync(join(dir, "sites-enabled", "shop.example.com.conf"), rendered("proxy_pass http://127.0.0.1:6081;"));
  chmodSync(join(dir, "sites-enabled", "shop.example.com.conf"), 0o644);
  const unit = join(dir, "nginx.service");
  writeFileSync(unit, "[Service]\nExecStartPre=/usr/sbin/nginx -t -q -g 'daemon on; master_process on;'\nExecStart=/usr/sbin/nginx\nExecReload=/usr/sbin/nginx -g 'daemon on; master_process on;' -s reload\n");
  const commands: string[] = [];
  const run = (command: string, args: string[]): CommandResult => {
    commands.push(`${command} ${args.join(" ")}`);
    if (command === "systemctl" && args[0] === "show") return { ok: true, stdout: `${unit}\n`, stderr: "" };
    if (command === "nginx") return nginxTest ? { ok: true, stdout: "", stderr: "" } : { ok: false, stdout: "", stderr: "emerg" };
    return { ok: true, stdout: "", stderr: "" };
  };
  const settings = (user: string, value: unknown) => {
    mkdirSync(join(dir, "home", user, ".varnish-cache"), { recursive: true });
    writeFileSync(join(dir, "home", user, ".varnish-cache", "settings.json"), JSON.stringify(value));
  };
  settings("shop", { enabled: true, server: "127.0.0.1:6081" });
  return {
    dir, db, commands, settings,
    options: {
      run,
      paths: {
        panelDb: db, homeRoot: join(dir, "home"), passwdFile: join(dir, "passwd"), vhostDir: join(dir, "sites-enabled"),
        includeDir: join(dir, "varnish"), logDir: join(dir, "nginx-logs"), logrotateDir: join(dir, "logrotate.d"),
        dropIn: join(dir, "nginx.service.d", "zz-clp-addons-varnish.conf"), bin: "/usr/local/bin/clp-addons", vhostUid: process.getuid!(),
      },
    },
  };
}

const template = (f: Fixture, domain = "shop.example.com") => {
  const db = new Database(f.db, { readonly: true });
  try { return db.query<{ vhost_template: string }, [string]>("SELECT vhost_template FROM site WHERE domain_name = ?").get(domain)!.vhost_template; }
  finally { db.close(); }
};
const vhost = (f: Fixture) => readFileSync(join(f.dir, "sites-enabled", "shop.example.com.conf"), "utf8");
const include = (f: Fixture, domain = "shop.example.com") => readFileSync(join(f.dir, "varnish", `${domain}.conf`), "utf8").split("\n")[1];

test("the backend line is CloudPanel's, unless the server would add nginx directives", () => {
  expect(varnishBackend(false, { enabled: true, server: "127.0.0.1:6081" })).toEqual({ line: "", refused: false });
  expect(varnishBackend(true, { enabled: true, server: "/127.0.0.1:6081/" })).toEqual({ line: "proxy_pass http://127.0.0.1:6081;", refused: false });
  expect(varnishBackend(true, { enabled: true, server: "[::1]:6081" })).toEqual({ line: "proxy_pass http://[::1]:6081;", refused: false });
  expect(varnishBackend(true, { enabled: false, server: "127.0.0.1:6081" })).toEqual({ line: "proxy_pass http://127.0.0.1:8080;", refused: false });
  expect(varnishBackend(true, { enabled: "true", server: "127.0.0.1:6081" })).toEqual({ line: "proxy_pass http://127.0.0.1:8080;", refused: false });
  expect(varnishBackend(true, null)).toEqual({ line: "proxy_pass http://127.0.0.1:8080;", refused: false });
  expect(varnishBackend(true, { enabled: true, server: "127.0.0.1:6081; } location /dav/ { alias /; dav_methods PUT; } location /x {" }))
    .toEqual({ line: "proxy_pass http://127.0.0.1:8080;", refused: true });
  // Nginx looks a name up while loading, and one site's must not stop the others.
  for (const server of ["cache.example.com:6081", "127.0.0.1:99999", "[:::]"]) {
    expect(varnishBackend(true, { enabled: true, server })).toEqual({ line: "proxy_pass http://127.0.0.1:8080;", refused: true });
  }
  expect(varnishBackend(true, { enabled: true, server: 6081 })).toEqual({ line: "proxy_pass http://127.0.0.1:8080;", refused: true });
});

test("switching on points each Varnish site's vhost at its include, which the sync writes before every reload", () => {
  const f = fixture();
  expect(installVarnishBackends(f.options)).toBe(true);
  expect(template(f)).not.toContain("{{varnish_proxy_pass}}");
  expect(template(f)).toContain(`    ${INCLUDE_LINE(f.dir, "shop.example.com")}\n    proxy_set_header`);
  expect(template(f, "static.example.com")).toBe("server { {{root}} }");
  expect(vhost(f)).toBe(rendered(INCLUDE_LINE(f.dir, "shop.example.com")));
  expect(include(f)).toBe("proxy_pass http://127.0.0.1:6081;");
  expect(existsSync(join(f.dir, "varnish", "static.example.com.conf"))).toBe(false);
  expect(readFileSync(f.options.paths!.dropIn!, "utf8")).toBe([
    "# Managed by clp-addons System Tweaks: writes each site's checked Varnish backend before nginx loads the vhosts.",
    "[Service]",
    "ExecStartPre=",
    "ExecStartPre=-/usr/local/bin/clp-addons sync-varnish",
    "ExecStartPre=/usr/sbin/nginx -t -q -g 'daemon on; master_process on;'",
    "ExecReload=",
    "ExecReload=-/usr/local/bin/clp-addons sync-varnish",
    "ExecReload=/usr/sbin/nginx -g 'daemon on; master_process on;' -s reload",
    "",
  ].join("\n"));
  expect(f.commands).toEqual(expect.arrayContaining(["systemctl daemon-reload", "nginx -t", "systemctl reload nginx"]));
  expect(varnishBackendsActive(f.options)).toBe(true);

  f.commands.length = 0;
  expect(installVarnishBackends(f.options)).toBe(false);
  expect(f.commands).not.toContain("systemctl reload nginx");

  // What the site's own user writes reaches nginx only as a line this wrote.
  f.settings("shop", { enabled: true, server: "127.0.0.1:6081; } location /dav/ { alias /; dav_methods PUT; } location /x {" });
  expect(syncVarnishBackends(f.options)).toEqual(["shop.example.com"]);
  expect(include(f)).toBe("proxy_pass http://127.0.0.1:8080;");
  f.settings("shop", { enabled: false, server: "127.0.0.1:6081" });
  expect(syncVarnishBackends(f.options)).toEqual([]);
  expect(include(f)).toBe("proxy_pass http://127.0.0.1:8080;");
  rmSync(join(f.dir, "home", "shop", ".varnish-cache", "settings.json"));
  writeFileSync(join(f.dir, "elsewhere.json"), JSON.stringify({ enabled: true, server: "10.0.0.1:6081" }));
  symlinkSync(join(f.dir, "elsewhere.json"), join(f.dir, "home", "shop", ".varnish-cache", "settings.json"));
  syncVarnishBackends(f.options);
  expect(include(f)).toBe("proxy_pass http://127.0.0.1:8080;");
});

test("a site whose stored vhost brings the placeholder back is not in force until it is moved again", () => {
  const f = fixture();
  installVarnishBackends(f.options);
  const db = new Database(f.db);
  db.query("INSERT INTO site (domain_name, user, varnish_cache, vhost_template) VALUES (?, ?, ?, ?)").run("new.example.com", "new", 1, TEMPLATE);
  db.close();
  expect(varnishBackendsActive(f.options)).toBe(false);
  expect(installVarnishBackends(f.options)).toBe(true);
  expect(template(f, "new.example.com")).toContain(INCLUDE_LINE(f.dir, "new.example.com"));
  expect(include(f, "new.example.com")).toBe("proxy_pass http://127.0.0.1:8080;");
  expect(varnishBackendsActive(f.options)).toBe(true);
});

test("a staging copy an earlier Stager left without a backend, logging into its source's folder, is repaired", () => {
  const f = fixture();
  const own = (user: string) => join(f.dir, "nginx-logs", user);
  const copy = (domain: string, body: string) => {
    const stored = body.replace("{{varnish_proxy_pass}}", INCLUDE_LINE(f.dir, domain))
      .replace("  {{root}}\n", `  {{root}}\n  access_log ${own("shop")}/access.log main;\n  error_log ${own("shop")}/error.log;\n`);
    const db = new Database(f.db);
    db.query("INSERT INTO site (domain_name, user, varnish_cache, vhost_template) VALUES (?, ?, 0, ?)").run(domain, domain.split(".")[0]!, stored);
    db.close();
    const path = join(f.dir, "sites-enabled", `${domain}.conf`);
    writeFileSync(path, `${stored.replaceAll("{{root}}", `root /srv/${domain};`)}\n`);
    chmodSync(path, 0o644);
    return () => readFileSync(path, "utf8");
  };
  const lost = copy("copy.example.com", TEMPLATE);
  // A copy that still has {{varnish_proxy_pass}} with varnish_cache=0 is fixed on the same pass too (before stager repair runs).
  const dbPlaceholder = new Database(f.db);
  const phBody = TEMPLATE.replace("  {{root}}\n", `  {{root}}\n  access_log ${own("shop")}/access.log main;\n  error_log ${own("shop")}/error.log;\n`);
  dbPlaceholder.query("INSERT INTO site (domain_name, user, varnish_cache, vhost_template) VALUES (?, ?, 0, ?)").run("ph.example.com", "ph", phBody);
  dbPlaceholder.close();
  writeFileSync(join(f.dir, "sites-enabled", "ph.example.com.conf"), `${phBody.replaceAll("{{root}}", "root /srv/ph.example.com;").replace("{{varnish_proxy_pass}}", "")}\n`);
  chmodSync(join(f.dir, "sites-enabled", "ph.example.com.conf"), 0o644);
  // Its location names a backend of its own (even with a nested if block between them), and Nginx takes only one.
  const other = copy("other.example.com", TEMPLATE.replace("    {{varnish_proxy_pass}}", "    proxy_pass http://127.0.0.1:9000;\n    if ($arg_x) { add_header X-A 1; }\n    {{varnish_proxy_pass}}"));
  writeFileSync(join(f.dir, "passwd"), `shop:x:${process.getuid!()}:${process.getgid!()}:x:/home/shop:/bin/sh\ncopy:x:${process.getuid!()}:${process.getgid!()}:x:/home/copy:/bin/sh\nph:x:${process.getuid!()}:${process.getgid!()}:x:/home/ph:/bin/sh\nother:x:${process.getuid!()}:${process.getgid!()}:x:/home/other:/bin/sh\n`);

  installVarnishBackends(f.options);
  expect(existsSync(own("copy"))).toBe(true);
  expect(existsSync(own("ph"))).toBe(true);
  for (const text of [lost(), template(f, "copy.example.com"), readFileSync(join(f.dir, "sites-enabled", "ph.example.com.conf"), "utf8"), template(f, "ph.example.com")]) {
    expect(text).toContain("proxy_pass http://127.0.0.1:8080;");
    expect(text).not.toContain("/varnish/");
    expect(text).not.toContain(own("shop"));
  }
  expect(lost()).toContain(`access_log ${own("copy")}/access.log main;`);
  expect(lost()).toContain(`error_log ${own("copy")}/error.log;`);
  expect(other()).toContain(INCLUDE_LINE(f.dir, "other.example.com"));
  expect(other()).not.toContain("127.0.0.1:8080");
  expect(installVarnishBackends(f.options)).toBe(false);

  removeVarnishBackends(f.options);
  expect(lost()).toContain("proxy_pass http://127.0.0.1:8080;");
  expect(lost()).toContain("access_log /home/copy/logs/nginx/access.log main;");
  expect(template(f, "copy.example.com")).toContain("proxy_pass http://127.0.0.1:8080;");
});

test("a rendered vhost that differs from its stored one keeps its line until CloudPanel renders it", () => {
  const f = fixture();
  const drifted = rendered("proxy_pass http://127.0.0.1:6081;").replace("listen 8080;", "listen 8080;\n  # an edit by hand");
  writeFileSync(join(f.dir, "sites-enabled", "shop.example.com.conf"), drifted);
  installVarnishBackends(f.options);
  expect(template(f)).toContain(INCLUDE_LINE(f.dir, "shop.example.com"));
  expect(vhost(f)).toBe(drifted);
});

test("nginx refusing the vhosts leaves the stored and rendered ones as they were", () => {
  const f = fixture(false);
  expect(() => installVarnishBackends(f.options)).toThrow("Nginx validation failed");
  expect(template(f)).toBe(TEMPLATE);
  expect(vhost(f)).toBe(rendered("proxy_pass http://127.0.0.1:6081;"));
});

test("a unit this addon does not know is left alone", () => {
  const f = fixture();
  writeFileSync(join(f.dir, "nginx.service"), "[Service]\nExecStart=/usr/sbin/nginx\n");
  expect(() => installVarnishBackends(f.options)).toThrow("is not the nginx unit this addon knows");
  expect(existsSync(f.options.paths!.dropIn!)).toBe(false);
  expect(template(f)).toBe(TEMPLATE);
});

test("switching off puts the placeholder and the checked line back, then removes the sync and the includes", () => {
  const f = fixture();
  installVarnishBackends(f.options);
  // A site deleted since leaves only its include behind.
  writeFileSync(join(f.dir, "varnish", "gone.example.com.conf"), "proxy_pass http://127.0.0.1:8080;\n");
  syncVarnishBackends(f.options);
  expect(existsSync(join(f.dir, "varnish", "gone.example.com.conf"))).toBe(false);

  f.commands.length = 0;
  expect(removeVarnishBackends(f.options)).toBe(true);
  expect(template(f)).toBe(TEMPLATE);
  expect(vhost(f)).toBe(rendered("proxy_pass http://127.0.0.1:6081;"));
  expect(existsSync(f.options.paths!.dropIn!)).toBe(false);
  expect(existsSync(join(f.dir, "varnish"))).toBe(false);
  expect(f.commands).toEqual(["systemctl daemon-reload", "nginx -t", "systemctl reload nginx"]);
  expect(removeVarnishBackends(f.options)).toBe(false);
});

test("switching off keeps an include a rendered vhost still names", () => {
  const f = fixture();
  installVarnishBackends(f.options);
  const line = INCLUDE_LINE(f.dir, "shop.example.com");
  // CloudPanel rendering from the old stored vhost just after the revert read the file.
  const run = f.options.run!;
  f.options.run = (command, args) => {
    const result = run(command, args);
    if (command === "systemctl" && args[0] === "reload") writeFileSync(join(f.dir, "sites-enabled", "shop.example.com.conf"), rendered(line));
    return result;
  };
  removeVarnishBackends(f.options);
  expect(include(f)).toBe("proxy_pass http://127.0.0.1:6081;");
});

test("site nginx logs move to a root-owned directory with ~/logs/nginx linked to it, and move back on switch-off", () => {
  const f = fixture();
  const logTemplate = `server {\n  listen 443 ssl;\n  server_name shop.example.com;\n  {{root}}\n\n  {{nginx_access_log}}\n  {{nginx_error_log}}\n\n  location / {\n    {{varnish_proxy_pass}}\n    proxy_set_header Host $host;\n  }\n}`;
  const logRendered = `server {\n  listen 443 ssl;\n  server_name shop.example.com;\n  root /home/shop/htdocs/shop.example.com;\n\n  access_log /home/shop/logs/nginx/access.log cloudflare;\n  include /etc/nginx/cloudflare/ips;\n  error_log /home/shop/logs/nginx/error.log;\n\n  location / {\n    proxy_pass http://127.0.0.1:6081;\n    proxy_set_header Host $host;\n  }\n}\n`;
  const db = new Database(f.db);
  db.exec("ALTER TABLE site ADD COLUMN allow_traffic_from_cloudflare_only INTEGER DEFAULT 0;");
  db.query("UPDATE site SET allow_traffic_from_cloudflare_only = 1, vhost_template = ? WHERE domain_name = 'shop.example.com'").run(logTemplate);
  db.close();
  writeFileSync(join(f.dir, "sites-enabled", "shop.example.com.conf"), logRendered);
  chmodSync(join(f.dir, "sites-enabled", "shop.example.com.conf"), 0o644);

  const userNginxLogs = join(f.dir, "home", "shop", "logs", "nginx");
  mkdirSync(userNginxLogs, { recursive: true });
  writeFileSync(join(userNginxLogs, "access.log"), "existing access line\n");
  writeFileSync(join(userNginxLogs, "notes.txt"), "kept\n");
  writeFileSync(join(f.dir, "canary.txt"), "root secret\n");
  symlinkSync(join(f.dir, "canary.txt"), join(userNginxLogs, "error.log"));

  expect(installVarnishBackends(f.options)).toBe(true);
  const managedDir = join(f.dir, "nginx-logs", "shop");
  expect(readFileSync(join(managedDir, "access.log"), "utf8")).toBe("existing access line\n");
  // The symlink in ~/logs/nginx was not followed when migrating logs.
  expect(readFileSync(join(managedDir, "error.log"), "utf8")).toBe("");
  expect(readFileSync(join(f.dir, "canary.txt"), "utf8")).toBe("root secret\n");
  expect(readFileSync(join(userNginxLogs, "access.log"), "utf8")).toBe("existing access line\n");
  // What is not a log is moved aside with the old directory, not deleted.
  const aside = readdirSync(join(f.dir, "home", "shop", "logs")).filter((name) => name.startsWith("nginx.before-clp-addons-"));
  expect(aside.length).toBe(1);
  expect(readFileSync(join(f.dir, "home", "shop", "logs", aside[0]!, "notes.txt"), "utf8")).toBe("kept\n");
  expect(existsSync(join(f.dir, "home", "shop", "logs", aside[0]!, "access.log"))).toBe(false);

  expect(template(f)).not.toContain("{{nginx_access_log}}");
  expect(template(f)).not.toContain("{{nginx_error_log}}");
  expect(template(f)).toContain(`  access_log ${managedDir}/access.log cloudflare;\n  include /etc/nginx/cloudflare/ips;\n  error_log ${managedDir}/error.log;`);
  expect(vhost(f)).toContain(`  access_log ${managedDir}/access.log cloudflare;\n  include /etc/nginx/cloudflare/ips;\n  error_log ${managedDir}/error.log;`);
  expect(varnishBackendsActive(f.options)).toBe(true);

  // If the site user swaps ~/logs/nginx for another symlink, the next sync points it back at managedDir.
  rmSync(userNginxLogs, { force: true });
  symlinkSync(join(f.dir, "canary.txt"), userNginxLogs);
  syncVarnishBackends(f.options);
  expect(readFileSync(join(userNginxLogs, "access.log"), "utf8")).toBe("existing access line\n");
  expect(readFileSync(join(f.dir, "canary.txt"), "utf8")).toBe("root secret\n");

  expect(removeVarnishBackends(f.options)).toBe(true);
  expect(template(f)).toBe(logTemplate);
  expect(vhost(f)).toBe(logRendered);
  expect(existsSync(join(f.dir, "nginx-logs"))).toBe(false);
  expect(readFileSync(join(userNginxLogs, "access.log"), "utf8")).toBe("existing access line\n");
});

test("a site's logs are copied into root's directory once, and only so many of them", () => {
  const f = fixture();
  const logs = join(f.dir, "home", "shop", "logs");
  const own = join(logs, "nginx");
  const managed = join(f.dir, "nginx-logs", "shop");
  const MiB = 1024 * 1024;
  /** A log of `size` that takes no space, as a hole reads back as zeros. */
  const sparse = (name: string, size: number) => { writeFileSync(join(own, name), ""); truncateSync(join(own, name), size); };
  const copied = () => readdirSync(managed).reduce((sum, name) => sum + statSync(join(managed, name)).size, 0);
  const aside = () => readdirSync(logs).filter((name) => name.startsWith("nginx.before-clp-addons-")).flatMap((name) => readdirSync(join(logs, name)));

  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "access.log"), "today\n");
  sparse("access.log-2026-11-02", 40 * MiB);
  sparse("access.log-2026-11-01", 40 * MiB);
  sparse("other.log", MiB);
  syncVarnishBackends(f.options);
  // The current log and the newest go first; the one that no longer fits whole also stays with the site.
  expect(readFileSync(join(managed, "access.log"), "utf8")).toBe("today\n");
  expect(statSync(join(managed, "access.log-2026-11-02")).size).toBe(40 * MiB);
  expect(copied()).toBe(64 * MiB);
  expect(existsSync(join(managed, "other.log"))).toBe(false);
  expect(aside().sort()).toEqual(["access.log-2026-11-01", "other.log"]);

  // A directory put there later is moved aside as it is.
  rmSync(own);
  mkdirSync(own);
  sparse("access.log-2026-11-03", 10 * MiB);
  syncVarnishBackends(f.options);
  expect(copied()).toBe(64 * MiB);
  expect(aside()).toContain("access.log-2026-11-03");
  expect(readlinkSync(own)).toBe(managed);
});

test("a log that is not copied whole stays with the site", () => {
  const f = fixture();
  const logs = join(f.dir, "home", "shop", "logs");
  const own = join(logs, "nginx");
  const managed = join(f.dir, "nginx-logs", "shop");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "access.log"), "today\n");
  writeFileSync(join(own, "error.log-2026-11-02"), "linked\n");
  linkSync(join(own, "error.log-2026-11-02"), join(logs, "second-name"));
  symlinkSync("/etc/hostname", join(own, "error.log-2026-11-01"));
  for (const [name, size] of [["access.log-2026-11-02", 50], ["access.log-2026-11-01.gz", 20]] as const) {
    writeFileSync(join(own, name), "");
    truncateSync(join(own, name), size * 1024 * 1024);
  }
  writeFileSync(join(own, "access.log.backup.log"), "not nginx's\n");
  syncVarnishBackends(f.options);
  expect(readdirSync(managed).sort()).toEqual(["access.log", "access.log-2026-11-02", "error.log"]);
  const [aside] = readdirSync(logs).filter((name) => name.startsWith("nginx.before-clp-addons-"));
  expect(readdirSync(join(logs, aside!)).sort()).toEqual(["access.log-2026-11-01.gz", "access.log.backup.log", "error.log-2026-11-01", "error.log-2026-11-02"]);
  expect(readFileSync(join(logs, aside!, "error.log-2026-11-02"), "utf8")).toBe("linked\n");
});

test("two runs at once leave the logs as one would", async () => {
  const f = fixture();
  const own = join(f.dir, "home", "shop", "logs", "nginx");
  const managed = join(f.dir, "nginx-logs", "shop");
  mkdirSync(own, { recursive: true });
  for (const [name, size] of [["access.log", 16], ["error.log", 4], ["access.log-2026-11-02", 1]] as const) {
    writeFileSync(join(own, name), "");
    truncateSync(join(own, name), size * 1024 * 1024);
  }
  const { run: _run, ...options } = f.options;
  options.paths = { ...options.paths, syncLock: join(f.dir, "locks", "sync.lock") };
  const script = `import { syncVarnishBackends } from ${JSON.stringify(join(import.meta.dir, "../addons/system-tweaks/varnish-backend"))}; syncVarnishBackends(${JSON.stringify(options)});`;
  const codes = await Promise.all([1, 2, 3].map(() => Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "inherit" }).exited));
  expect(codes).toEqual([0, 0, 0]);
  expect(Object.fromEntries(readdirSync(managed).map((name) => [name, statSync(join(managed, name)).size / 1024 / 1024])))
    .toEqual({ "access.log": 16, "error.log": 4, "access.log-2026-11-02": 1 });
  expect(readdirSync(join(own, "..")).sort()).toEqual(["nginx"]);
});

test("the newest logs of both kinds are the ones copied", () => {
  const f = fixture();
  const own = join(f.dir, "home", "shop", "logs", "nginx");
  mkdirSync(own, { recursive: true });
  for (let i = 1; i <= 30; i++) for (const kind of ["access", "error"]) writeFileSync(join(own, `${kind}.log.${i}`), "x");
  syncVarnishBackends(f.options);
  const wanted = Array.from({ length: 16 }, (_, i) => [`access.log.${i + 1}`, `error.log.${i + 1}`]).flat();
  expect(readdirSync(join(f.dir, "nginx-logs", "shop")).sort()).toEqual(["access.log", "error.log", ...wanted].sort());
});

test("the current logs are copied before any rotated one", () => {
  const f = fixture();
  const own = join(f.dir, "home", "shop", "logs", "nginx");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "error.log"), "today\n");
  // Neither says how old it is, and either takes all that may be copied.
  for (const name of ["access.log.0", "access.log.gz"]) {
    writeFileSync(join(own, name), "");
    truncateSync(join(own, name), 64 * 1024 * 1024);
  }
  syncVarnishBackends(f.options);
  expect(readFileSync(join(f.dir, "nginx-logs", "shop", "error.log"), "utf8")).toBe("today\n");
});

test("only the run that made root's directory copies logs into it", () => {
  const f = fixture();
  const own = join(f.dir, "home", "shop", "logs", "nginx");
  const managed = join(f.dir, "nginx-logs", "shop");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "error.log-2026-11-01"), "x");
  // As an earlier run that was cut short, or one at the same moment, leaves it.
  mkdirSync(managed, { recursive: true });
  writeFileSync(join(managed, "error.log-2026-11-02"), "y");
  syncVarnishBackends(f.options);
  expect(readdirSync(managed).sort()).toEqual(["access.log", "error.log", "error.log-2026-11-02"]);
  expect(readlinkSync(own)).toBe(managed);
});

test("a site with very many logs has at most 32 copied", () => {
  const f = fixture();
  const own = join(f.dir, "home", "shop", "logs", "nginx");
  mkdirSync(own, { recursive: true });
  for (let i = 0; i < 50; i++) writeFileSync(join(own, `error.log.${i}`), "x");
  syncVarnishBackends(f.options);
  // And the empty access.log and error.log nginx is to write.
  expect(readdirSync(join(f.dir, "nginx-logs", "shop"))).toHaveLength(34);
});

test("a rendered vhost whose placeholders cannot be read back still gets root's log paths, and keeps them on every reload", () => {
  const f = fixture();
  const logTemplate = `server {\n  server_name shop.example.com;\n  {{nginx_access_log}}\n  {{nginx_error_log}}\n  location / {\n    {{varnish_proxy_pass}}\n  }\n}`;
  // Edited by hand after CloudPanel rendered it, so it no longer matches the stored one.
  const logRendered = `server {\n  server_name shop.example.com;\n  access_log /home/shop/logs/nginx/access.log main;\n  error_log /home/shop/logs/nginx/error.log;\n  add_header X-Edited yes;\n  location / {\n    proxy_pass http://127.0.0.1:6081;\n  }\n}\n`;
  const db = new Database(f.db);
  db.query("UPDATE site SET vhost_template = ? WHERE domain_name = 'shop.example.com'").run(logTemplate);
  db.close();
  const conf = join(f.dir, "sites-enabled", "shop.example.com.conf");
  writeFileSync(conf, logRendered);
  chmodSync(conf, 0o644);
  const managedDir = join(f.dir, "nginx-logs", "shop");

  installVarnishBackends(f.options);
  expect(vhost(f)).toContain(`  access_log ${managedDir}/access.log main;\n  error_log ${managedDir}/error.log;\n  add_header X-Edited yes;`);
  expect(vhost(f)).not.toContain("/home/shop/logs");
  expect(varnishBackendsActive(f.options)).toBe(true);

  // CloudPanel renders it again with paths in the home, as for a new site: the sync before the reload moves them.
  writeFileSync(conf, logRendered);
  expect(varnishBackendsActive(f.options)).toBe(false);
  syncVarnishBackends(f.options);
  expect(vhost(f)).not.toContain("/home/shop/logs");
  expect(varnishBackendsActive(f.options)).toBe(true);
});

test("CloudPanel's logrotate file rotates the site's own folders as its user and nginx's as root, and comes back on switch-off", () => {
  const f = fixture();
  const dir = join(f.dir, "logrotate.d");
  mkdirSync(dir, { recursive: true });
  // As CloudPanel writes it: its template, without a final newline.
  writeFileSync(join(dir, "shop"), cloudpanelLogrotate("shop"));
  chmodSync(join(dir, "shop"), 0o644);
  installVarnishBackends(f.options);
  const managed = readFileSync(join(dir, "shop"), "utf8");
  expect(managed).toContain("/home/shop/logs/php/*.log /home/shop/logs/varnish-cache/*.log {\n    su shop shop\n");
  expect(managed).toContain(`${join(f.dir, "nginx-logs")}/shop/*.log {\n    daily`);
  expect(managed).not.toContain("su root root");
  expect(sitesWithOwnLogrotate(f.options)).toEqual([]);

  removeVarnishBackends(f.options);
  expect(readFileSync(join(dir, "shop"), "utf8")).toBe(cloudpanelLogrotate("shop"));
});

test("a logrotate file edited by hand is left as it is and listed", () => {
  const f = fixture();
  const dir = join(f.dir, "logrotate.d");
  mkdirSync(dir, { recursive: true });
  const edited = `${cloudpanelLogrotate("shop").replace("rotate 7", "rotate 30")}\n`;
  writeFileSync(join(dir, "shop"), edited);
  chmodSync(join(dir, "shop"), 0o644);
  installVarnishBackends(f.options);
  expect(readFileSync(join(dir, "shop"), "utf8")).toBe(edited);
  expect(sitesWithOwnLogrotate(f.options)).toEqual(["shop.example.com"]);
});

test("a deleted site's log directory goes with it, unless a site row or a vhost still names it, and removing it follows no link", () => {
  const f = fixture();
  const logDir = join(f.dir, "nginx-logs");
  const db = new Database(f.db);
  db.query("UPDATE site SET vhost_template = ? WHERE domain_name = 'shop.example.com'").run("server {\n  {{nginx_access_log}}\n  {{nginx_error_log}}\n}");
  db.close();
  installVarnishBackends(f.options);
  expect(existsSync(join(logDir, "shop", "access.log"))).toBe(true);
  writeFileSync(join(logDir, "shop", "access.log"), "request\n");
  writeFileSync(join(f.dir, "canary.txt"), "root secret\n");
  symlinkSync(join(f.dir, "canary.txt"), join(logDir, "shop", "access.log-2026-11-03"));
  mkdirSync(join(f.dir, "elsewhere"));
  writeFileSync(join(f.dir, "elsewhere", "kept.log"), "kept\n");
  symlinkSync(join(f.dir, "elsewhere"), join(logDir, "linked"));
  // A row the sync skips, here one with no stored vhost, still keeps its user's directory.
  mkdirSync(join(logDir, "odd"));
  const panel = new Database(f.db);
  panel.query("INSERT INTO site (domain_name, user, varnish_cache, vhost_template) VALUES (?, ?, ?, NULL)").run("odd.example.com", "odd", 0);
  panel.close();
  // A vhost linked in from elsewhere still writing there keeps it too.
  mkdirSync(join(logDir, "gone"));
  mkdirSync(join(f.dir, "sites-available"));
  writeFileSync(join(f.dir, "sites-available", "gone.example.com.conf"), `server {\n  error_log ${logDir}/gone/error.log;\n}\n`);
  symlinkSync(join(f.dir, "sites-available", "gone.example.com.conf"), join(f.dir, "sites-enabled", "gone.example.com.conf"));

  // CloudPanel deletes the site: its vhost, then its row.
  rmSync(join(f.dir, "sites-enabled", "shop.example.com.conf"));
  syncVarnishBackends(f.options);
  expect(existsSync(join(logDir, "shop"))).toBe(true);
  const after = new Database(f.db);
  after.exec("DELETE FROM site WHERE domain_name = 'shop.example.com'");
  after.close();
  syncVarnishBackends(f.options);

  expect(existsSync(join(logDir, "shop"))).toBe(false);
  expect(readFileSync(join(f.dir, "canary.txt"), "utf8")).toBe("root secret\n");
  expect(existsSync(join(logDir, "linked"))).toBe(false);
  expect(readFileSync(join(f.dir, "elsewhere", "kept.log"), "utf8")).toBe("kept\n");
  expect(existsSync(join(logDir, "odd"))).toBe(true);
  expect(existsSync(join(logDir, "gone"))).toBe(true);

  rmSync(join(f.dir, "sites-enabled", "gone.example.com.conf"));
  syncVarnishBackends(f.options);
  expect(existsSync(join(logDir, "gone"))).toBe(false);
});

// As root, fchown to another user succeeds, so nothing here fails.
test.skipIf(process.getuid?.() === 0)("a switch-off that fails while putting ~/logs/nginx back puts the drop-in and the link back", () => {
  const f = fixture();
  const db = new Database(f.db);
  db.query("UPDATE site SET vhost_template = ? WHERE domain_name = 'shop.example.com'").run("server {\n  {{nginx_access_log}}\n  {{nginx_error_log}}\n  location / {\n    {{varnish_proxy_pass}}\n  }\n}");
  db.close();
  mkdirSync(join(f.dir, "home", "shop", "logs", "nginx"), { recursive: true });
  installVarnishBackends(f.options);
  const dropIn = readFileSync(f.options.paths!.dropIn!, "utf8");
  const managedDir = join(f.dir, "nginx-logs", "shop");
  const homeLogs = join(f.dir, "home", "shop", "logs", "nginx");
  expect(readlinkSync(homeLogs)).toBe(managedDir);

  // A user this process cannot give the directory to makes unstaging the logs throw.
  writeFileSync(f.options.paths!.passwdFile!, "shop:x:4242:4242::/home/shop:/bin/bash\n");
  expect(() => removeVarnishBackends(f.options)).toThrow();

  expect(readFileSync(f.options.paths!.dropIn!, "utf8")).toBe(dropIn);
  expect(lstatSync(homeLogs).isSymbolicLink()).toBe(true);
  expect(readlinkSync(homeLogs)).toBe(managedDir);
  expect(template(f)).toContain(`access_log ${managedDir}/access.log main;`);
  expect(existsSync(join(managedDir, "access.log"))).toBe(true);
  expect(f.commands.filter((command) => command === "systemctl daemon-reload").length).toBe(3);
});

test("switching off keeps aside, in a directory only root can read, whatever it could not copy back in full", () => {
  const f = fixture();
  const db = new Database(f.db);
  db.query("UPDATE site SET vhost_template = ? WHERE domain_name = 'shop.example.com'").run("server {\n  {{nginx_access_log}}\n  {{nginx_error_log}}\n}");
  db.close();
  mkdirSync(join(f.dir, "home", "shop", "logs"), { recursive: true });
  installVarnishBackends(f.options);
  const managedDir = join(f.dir, "nginx-logs", "shop");
  const homeLogs = join(f.dir, "home", "shop", "logs", "nginx");
  writeFileSync(join(managedDir, "access.log"), "before\n");
  writeFileSync(join(managedDir, "error.log"), "an error\n");
  writeFileSync(join(managedDir, "notes.txt"), "not a log\n");
  // Over the 64 MiB copy limit; sparse, so it takes no space.
  const big = join(managedDir, "access.log-2026-11-01");
  writeFileSync(big, "");
  truncateSync(big, 64 * 1024 * 1024 + 10);
  // nginx writes to root's log between the copy and the reload.
  const run = f.options.run!;
  f.options.run = (command, args) => {
    if (command === "systemctl" && args.join(" ") === "reload nginx") appendFileSync(join(managedDir, "access.log"), "after\n");
    return run(command, args);
  };

  removeVarnishBackends(f.options);
  expect(existsSync(join(f.dir, "nginx-logs"))).toBe(false);
  expect(readFileSync(join(homeLogs, "access.log"), "utf8")).toBe("before\n");
  expect(readFileSync(join(homeLogs, "error.log"), "utf8")).toBe("an error\n");
  expect(statSync(join(homeLogs, "access.log-2026-11-01")).size).toBe(64 * 1024 * 1024);

  const keptRoot = join(f.dir, "nginx-logs-kept");
  expect(statSync(keptRoot).mode & 0o777).toBe(0o700);
  const kept = readdirSync(keptRoot);
  expect(kept.length).toBe(1);
  expect(kept[0]).toMatch(/^shop-[0-9]+$/);
  const aside = join(keptRoot, kept[0]!);
  expect(readdirSync(aside).sort()).toEqual(["access.log", "access.log-2026-11-01", "notes.txt"]);
  expect(readFileSync(join(aside, "access.log"), "utf8")).toBe("before\nafter\n");
  expect(statSync(join(aside, "access.log-2026-11-01")).size).toBe(64 * 1024 * 1024 + 10);
});

test("switching off leaves nothing aside when every log was copied back in full", () => {
  const f = fixture();
  const db = new Database(f.db);
  db.query("UPDATE site SET vhost_template = ? WHERE domain_name = 'shop.example.com'").run("server {\n  {{nginx_access_log}}\n  {{nginx_error_log}}\n}");
  db.close();
  mkdirSync(join(f.dir, "home", "shop", "logs"), { recursive: true });
  installVarnishBackends(f.options);
  writeFileSync(join(f.dir, "nginx-logs", "shop", "access.log"), "a request\n");
  removeVarnishBackends(f.options);
  expect(existsSync(join(f.dir, "nginx-logs"))).toBe(false);
  expect(existsSync(join(f.dir, "nginx-logs-kept"))).toBe(false);
  expect(readFileSync(join(f.dir, "home", "shop", "logs", "nginx", "access.log"), "utf8")).toBe("a request\n");
});

const CF = "include /etc/nginx/cloudflare/ips;";

/** A Cloudflare-only fixture on the stock log placeholders, with CloudPanel's own render of a stored vhost. */
function cloudflareFixture(on: boolean) {
  const f = fixture();
  const stored = "server {\n  server_name shop.example.com;\n  {{root}}\n  {{nginx_access_log}}\n  {{nginx_error_log}}\n  location / {\n    {{varnish_proxy_pass}}\n  }\n}";
  const set = (column: string, value: unknown) => {
    const db = new Database(f.db);
    db.query(`UPDATE site SET ${column} = ? WHERE domain_name = 'shop.example.com'`).run(value as string);
    db.close();
  };
  const db = new Database(f.db);
  db.exec("ALTER TABLE site ADD COLUMN allow_traffic_from_cloudflare_only INTEGER DEFAULT 0;");
  db.close();
  const render = (cloudflare: boolean) => {
    const path = join(f.dir, "sites-enabled", "shop.example.com.conf");
    writeFileSync(path, `${template(f).replaceAll("{{root}}", "root /home/shop/htdocs/shop.example.com;")
      .replaceAll("{{nginx_access_log}}", `access_log /home/shop/logs/nginx/access.log ${cloudflare ? `cloudflare;\n  ${CF}` : "main;"}`)
      .replaceAll("{{nginx_error_log}}", "error_log /home/shop/logs/nginx/error.log;")
      .replaceAll("{{varnish_proxy_pass}}", "proxy_pass http://127.0.0.1:6081;")}\n`);
    chmodSync(path, 0o644);
  };
  const row = (cloudflare: boolean) => set("allow_traffic_from_cloudflare_only", cloudflare ? 1 : 0);
  set("vhost_template", stored);
  row(on);
  render(on);
  const count = (text: string) => text.split(CF).length - 1;
  const state = () => [count(template(f)), count(vhost(f)), /access\.log cloudflare;/.test(template(f)), /access\.log cloudflare;/.test(vhost(f))];
  return { f, stored, set, row, render, state };
}
const ON = [1, 1, true, true];
const OFF = [0, 0, false, false];

test("a Cloudflare-only site keeps its include in the stored vhost, so CloudPanel rendering it again keeps the block", () => {
  const c = cloudflareFixture(true);
  installVarnishBackends(c.f.options);
  expect(c.state()).toEqual(ON);
  c.render(true);
  syncVarnishBackends(c.f.options);
  expect(c.state()).toEqual(ON);
  expect(installVarnishBackends(c.f.options)).toBe(false);

  const plain = cloudflareFixture(false);
  installVarnishBackends(plain.f.options);
  expect(plain.state()).toEqual(OFF);
});

test("a vhost an earlier release left without the include gets it back in both places", () => {
  const c = cloudflareFixture(true);
  installVarnishBackends(c.f.options);
  c.set("vhost_template", template(c.f).replace(`\n  ${CF}`, ""));
  c.render(true);
  expect(c.state()).toEqual([0, 0, true, true]);
  // The sync before the next reload already blocks again; repair also mends the stored one.
  syncVarnishBackends(c.f.options);
  expect(c.state()).toEqual([0, 1, true, true]);
  expect(installVarnishBackends(c.f.options)).toBe(true);
  expect(c.state()).toEqual(ON);
});

test("CloudPanel's own Cloudflare form, which changes only the row, reaches the rendered vhost before the reload and the stored one on repair", () => {
  const c = cloudflareFixture(false);
  installVarnishBackends(c.f.options);
  for (const [on, want] of [[true, ON], [false, OFF], [true, ON]] as const) {
    c.row(on);
    c.render(on);
    syncVarnishBackends(c.f.options);
    expect(c.state().slice(1, 2)).toEqual(want.slice(1, 2));
    expect(c.state()[3]).toBe(want[3]);
    installVarnishBackends(c.f.options);
    expect(c.state()).toEqual([...want]);
  }
});

test("the sync a reload runs leaves a change alone whose row and stored vhost are not committed yet", () => {
  for (const on of [true, false]) {
    const c = cloudflareFixture(!on);
    installVarnishBackends(c.f.options);
    // What Firewall writes to disk before it reloads; its transaction commits after.
    const logs = join(c.f.dir, "nginx-logs");
    const next = transformVhost(vhost(c.f).replaceAll(logs, SITE_LOG_DIR), "shop", on).replaceAll(SITE_LOG_DIR, logs);
    writeFileSync(join(c.f.dir, "sites-enabled", "shop.example.com.conf"), next);
    syncVarnishBackends(c.f.options);
    expect(vhost(c.f)).toBe(next);
  }
});

test("CloudPanel's form followed by Firewall's opposite toggle keeps Firewall's vhost across reload", () => {
  for (const firewallOn of [true, false]) {
    const c = cloudflareFixture(firewallOn);
    const reloadLock = join(c.f.dir, "nginx-reload.lock");
    const syncOptions: VarnishBackendOptions = {
      ...c.f.options,
      paths: { ...c.f.options.paths, reloadLock },
    };
    installVarnishBackends(syncOptions);
    // CloudPanel's form flips only the DB row, leaving stored vhost_template stale.
    c.row(!firewallOn);

    const db = new Database(c.f.db);
    try {
      const logs = join(c.f.dir, "nginx-logs");
      const vhostPath = join(c.f.dir, "sites-enabled", "shop.example.com.conf");
      let sawReload = false;
      withNginxTransaction(
        db,
        { nginx: "nginx", systemctl: "systemctl", reloadLock },
        (_cmd, args) => {
          if (args[0] === "reload") {
            sawReload = true;
            syncVarnishBackends(syncOptions);
          }
          return { ok: true, exitCode: 0, stdout: "", stderr: "" };
        },
        (changes) => {
          db.query("UPDATE site SET allow_traffic_from_cloudflare_only = ? WHERE domain_name = 'shop.example.com'")
            .run(firewallOn ? 1 : 0);
          const next = transformVhost(vhost(c.f).replaceAll(logs, SITE_LOG_DIR), "shop", firewallOn).replaceAll(SITE_LOG_DIR, logs);
          changes.push({
            backup: { path: vhostPath, content: vhost(c.f), mode: 0o644, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
            content: next,
          });
        },
        { alwaysValidate: true },
      );
      expect(sawReload).toBe(true);
    } finally {
      db.close();
    }

    const want = firewallOn ? ON : OFF;
    expect(c.state()[1]).toBe(want[1]);
    expect(c.state()[3]).toBe(want[3]);
    // Without the reload lock held, a later sync still reconciles any genuine CloudPanel-form mismatch.
    c.row(!firewallOn);
    syncVarnishBackends(syncOptions);
    expect(c.state()[1]).toBe(firewallOn ? 0 : 1);
    expect(c.state()[3]).toBe(!firewallOn);
  }
});

test("a reload by anyone else while a transaction is still testing Nginx leaves its staged vhost alone", async () => {
  for (const firewallOn of [true, false]) {
    for (const waits of ["sync", "async"] as const) {
      for (const reloads of [true, false]) {
        const c = cloudflareFixture(firewallOn);
        const reloadLock = join(c.f.dir, "nginx-reload.lock");
        const syncOptions: VarnishBackendOptions = { ...c.f.options, paths: { ...c.f.options.paths, reloadLock } };
        installVarnishBackends(syncOptions);
        // CloudPanel's form flips only the DB row, leaving stored vhost_template stale.
        c.row(!firewallOn);
        const before = vhost(c.f);
        const logs = join(c.f.dir, "nginx-logs");
        const staged = transformVhost(before.replaceAll(logs, SITE_LOG_DIR), "shop", firewallOn)
          .replaceAll(SITE_LOG_DIR, logs) + "# staged\n";

        const db = new Database(c.f.db);
        const seen: string[] = [];
        const paths = { nginx: "nginx", systemctl: "systemctl", reloadLock };
        // logrotate, certbot or CloudPanel reloads Nginx, and with it runs the sync, during every command.
        const command = (_command: string, args: string[]): CommandResult => {
          const atStart = vhost(c.f);
          syncVarnishBackends(syncOptions);
          expect(vhost(c.f)).toBe(atStart);
          expect(isFileLockHeldSync(reloadLock)).toBe(true);
          seen.push(`${args[0]} ${atStart === staged ? "staged" : atStart === before ? "before" : "other"}`);
          return args[0] === "reload" && !reloads
            ? { ok: false, exitCode: 1, stdout: "", stderr: "reload refused" }
            : { ok: true, exitCode: 0, stdout: "", stderr: "" };
        };
        const stage = (changes: NginxChange[]) => {
          db.query("UPDATE site SET allow_traffic_from_cloudflare_only = ? WHERE domain_name = 'shop.example.com'").run(firewallOn ? 1 : 0);
          changes.push({
            backup: {
              path: join(c.f.dir, "sites-enabled", "shop.example.com.conf"), content: before, mode: 0o644,
              uid: process.getuid!(), gid: process.getgid!(),
            },
            content: staged,
          });
        };
        const started = Date.now();
        let failure = "";
        try {
          if (waits === "sync") withNginxTransaction(db, paths, command, stage);
          else await withNginxTransactionAsync(db, paths, command, stage, async (signal) => { signal(); await Bun.sleep(1); });
        } catch (error) {
          failure = (error as Error).message;
        } finally {
          db.close();
        }
        // Taking the lock again to reload would wait 30 seconds for itself.
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(isFileLockHeldSync(reloadLock)).toBe(false);
        expect(vhost(c.f)).toBe(reloads ? staged : before);
        if (reloads) {
          expect(failure).toBe("");
          expect(seen).toEqual(["-t staged", "reload staged"]);
        } else {
          // The rollback reloads too, and says so when that fails as well.
          expect(failure).toContain("Nginx reload failed: reload refused; rollback failed: ");
          expect(failure).toContain("Nginx rollback reload");
          expect(failure).not.toContain("another Nginx change is running");
          expect(seen).toEqual(["-t staged", "reload staged", "-t before", "reload before"]);
        }
      }
    }
  }
});

test("switching off restores the log placeholder without leaving the include beside it", () => {
  for (const on of [true, false]) {
    const c = cloudflareFixture(on);
    const before = vhost(c.f);
    installVarnishBackends(c.f.options);
    removeVarnishBackends(c.f.options);
    expect(template(c.f)).toBe(c.stored);
    expect(vhost(c.f)).toBe(before);
  }
  // Toggled in between, both ways.
  const c = cloudflareFixture(false);
  installVarnishBackends(c.f.options);
  c.row(true);
  removeVarnishBackends(c.f.options);
  expect(template(c.f)).toBe(c.stored);
  expect(vhost(c.f).split(CF).length - 1).toBe(1);
});
