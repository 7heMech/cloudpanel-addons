import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand, type CommandResult } from "../lib/command";
import { acquireFileLock, withFileLockSync } from "../lib/file-lock";
import {
  applyPanelGate, applySitesGate, cleanUpPanelGate, keepPanelGateNginx, panelGateActionNeeded, panelGateOffLocally, panelGateSummary, panelGateView,
  repairPanelGate as repairNginx, setPanelGate, syncPanelGate, withdrawPanelGate, type GateOptions, type GateReview, type PanelGateView,
} from "../addons/firewall/panel-gate";
import {
  domainLockMisfit, hasPanelGate, hasSitesGate, hopMarkMisfit, panelGateMisfit, peerGeo, sitesGateMisfit, withDomainLock, withHopMark, withoutHopMark,
  withoutPanelGate, withoutSitesGate, withPanelGate, withSitesGate,
} from "../addons/firewall/panel-gate-nginx";
import { readSeen, seenFromRequest, strength, type PanelLevel, type PanelSeen } from "../addons/firewall/panel-access";
import { panelGateCard } from "../addons/firewall/app/views";
import { panelGateCheck } from "../addons/firewall/setup";
import { FakeCloudflare, policy } from "./fixtures/dns-api";
import { FakeHetzner } from "./fixtures/hetzner-api";
import { connectHetzner, setHetznerSites, type HetznerOptions } from "../addons/firewall/hetzner";
import { cleanUpServerAccess, gateClosedAtProvider, runFirewallCommand, switchPanelGate } from "../addons/firewall/server-access";
import { log } from "../lib/log";
import { FIREWALL_ACTIONS } from "../addons/firewall/setup";
import { actionItems } from "../manager/setup";

/** A repair and the pass it queues, one after the other. */
async function repairPanelGate(options: GateOptions): Promise<string | null> {
  const lines: (string | null)[] = [];
  let failure: unknown;
  for (const half of [repairNginx, syncPanelGate]) {
    try { lines.push(await half(options)); } catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
  return lines.filter(Boolean).join("; ") || null;
}

const uid = process.getuid!();
const gid = process.getgid!();
const HOST = "cp.example.com";
const TOKEN = "cf-token-0123456789abcdefghijklmnop";
const ALL_ZONES = { "com.cloudflare.api.account.zone.*": "*" };
const GATE_GROUPS = ["SSL and Certificates Write", "Access: Apps and Policies Write", "Access: Organizations, Identity Providers, and Groups Write"];

// CloudPanel's custom-domain vhost on the staging box, System Tweaks' login log included.
const CLOUDPANEL_DOMAIN = `# clp-addons:login-log:start
map "$request_method $status $request_uri" $clp_addons_login_form {
    default "";
    "~*^POST 302 (?:/|%2f)login(?:\\?.*)?$" password;
}
log_format clp_addons_login escape=none '$clp_addons_login_failed login failed from $realip_remote_addr';
# clp-addons:login-log:end
server {
  listen 80;
  listen [::]:80;
  listen 443 ssl http2;
  listen [::]:443 ssl http2;
  ssl_certificate_key /etc/nginx/ssl-certificates/custom-domain.key;
  ssl_certificate /etc/nginx/ssl-certificates/custom-domain.crt;
  server_name ${HOST};
  access_log syslog:server=unix:/dev/log,tag=clp_addons_domain,nohostname clp_addons_login if=$clp_addons_login_failed; # clp-addons:login-log
  client_max_body_size 5048M;

  if ($scheme != "https") {
    rewrite ^ https://$host$uri permanent;
  }

  location / {
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_pass https://127.0.0.1:8443/;
 }
}
`;
/** The per-install key this box's custom-domain vhost sends with its hop. */
const KEY = "5f".repeat(32);
/** As Firewall keeps it while enabled, telling the panel who connected to it. */
const CUSTOM_DOMAIN = withHopMark(CLOUDPANEL_DOMAIN, KEY)!;

// The panel's vhost on the staging box, shortened.
const PANEL = `server {
  server_name _;
  listen 8443 ssl http2;
  listen [::]:8443 ssl http2;
  ssl_certificate_key /home/clp/services/nginx/ssl-certificates/private.key;
  ssl_certificate /home/clp/services/nginx/ssl-certificates/cert.crt;
  root /home/clp/htdocs/app/files/public;

  location ~ /.well-known {
    auth_basic off;
    allow all;
  }

  set $basicAuth "off";

  if (-f /home/clp/services/nginx/basic-auth/credentials) {
    set $basicAuth "on";
  }

  try_files $uri $uri/ /index.php?$args;

  if (-f $request_filename) {
    break;
  }

    # clp-addons:proxy:start
    location ^~ /addons/ {
        proxy_pass http://unix:/run/clp-addons/manager.sock:/;
    }
    # clp-addons:proxy:end
}
`;

// CloudPanel's /etc/nginx/cloudflare/ips, shortened.
const CF_IPS = "allow 173.245.48.0/20;\nallow 2400:cb00::/32;\ndeny all;\n";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

interface Box {
  dir: string;
  cf: FakeCloudflare;
  options: GateOptions;
  commands: string[][];
  /** Commands that fail, by their joined text. */
  failing: Set<string>;
  zoneId: string;
  account: string;
}

function box(): Box {
  const dir = mkdtempSync(join(tmpdir(), "panel-gate-test-"));
  dirs.push(dir);
  for (const sub of ["state", "cloudflare", "locks", "sites", "panel"]) mkdirSync(join(dir, sub), { mode: 0o700 });
  writeFileSync(join(dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN, { mode: 0o644 });
  writeFileSync(join(dir, "custom-domain"), `${HOST}\n`, { mode: 0o644 });
  writeFileSync(join(dir, "panel", "cloudpanel.conf"), PANEL, { mode: 0o640 });
  writeFileSync(join(dir, "panel", "nginx.conf"), "", { mode: 0o640 });
  writeFileSync(join(dir, "cf-ips"), CF_IPS, { mode: 0o644 });
  writeFileSync(join(dir, "state", "panel-hop.json"), JSON.stringify({ key: KEY }), { mode: 0o600 });
  const db = new Database(join(dir, "panel.db"));
  db.exec("CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, email TEXT, role TEXT, status INTEGER)");
  const users: [string, string, string, number][] = [
    ["admin", "Admin@Example.com", "ROLE_ADMIN", 1],
    ["site", "site@example.net", "ROLE_USER", 1],
    ["manager", "manager@example.org", "ROLE_SITE_MANAGER", 1],
    ["gone", "gone@example.com", "ROLE_ADMIN", 0],
  ];
  for (const user of users) db.query("INSERT INTO user (user_name, email, role, status) VALUES (?, ?, ?, ?)").run(...user);
  db.close();

  const cf = new FakeCloudflare();
  const account = cf.account("Agency");
  cf.token(TOKEN, { owner: "user", accounts: [account], policies: [policy(["DNS Write", "API Tokens Read", "Zone Settings Read", ...GATE_GROUPS], ALL_ZONES)] });
  const zone = cf.zone("example.com", account);
  cf.record("example.com", { type: "A", name: HOST, content: "203.0.113.10", proxied: true });
  writeFileSync(join(dir, "cloudflare", "secrets.json"), JSON.stringify({ version: 1, tokens: { agency: TOKEN } }), { mode: 0o600 });
  writeFileSync(join(dir, "cloudflare", "connections.json"), JSON.stringify({ version: 1, connections: [{ id: "agency", label: "Agency" }] }), { mode: 0o600 });

  const commands: string[][] = [];
  const failing = new Set<string>();
  const run = (command: string, args: string[]): CommandResult => {
    if (command === "openssl") return runCommand(command, args, 60_000);
    commands.push([command, ...args]);
    return failing.has([command, ...args].join(" ")) ? { ok: false, stdout: "", stderr: `${command} refused` } : { ok: true, stdout: "", stderr: "" };
  };
  return {
    dir, cf, commands, failing, zoneId: zone.id, account,
    options: {
      fetch: cf.fetch,
      run,
      sleep: async () => {},
      paths: {
        stateFile: join(dir, "state", "panel-gate.json"),
        lockFile: join(dir, "locks", "panel-gate.lock"),
        operationLockDir: join(dir, "locks"),
        certDir: join(dir, "certs"),
        cloudflareDir: join(dir, "cloudflare"),
        cloudflareLockFile: join(dir, "cloudflare.lock"),
        panelDb: join(dir, "panel.db"),
        customDomain: join(dir, "custom-domain"),
        customDomainVhost: join(dir, "sites", "custom-domain.conf"),
        panelVhost: join(dir, "panel", "cloudpanel.conf"),
        panelConf: join(dir, "panel", "nginx.conf"),
        cloudflareIps: join(dir, "cf-ips"),
        rootUid: uid, rootGid: gid, panelUid: uid, panelGid: gid,
      },
    },
  };
}

const readGateState = (options: GateOptions): Record<string, any> => {
  const file = options.paths!.stateFile!;
  return existsSync(file) ? { on: false, ...JSON.parse(readFileSync(file, "utf8")) } : { on: false };
};
const sitesVhost = (b: Box) => readFileSync(join(b.dir, "sites", "custom-domain.conf"), "utf8");
const panelVhost = (b: Box) => readFileSync(join(b.dir, "panel", "cloudpanel.conf"), "utf8");
const certFile = (b: Box) => join(b.dir, "certs", "origin-pull.crt");

async function turnOn(b: Box) {
  const first = await setPanelGate("access", undefined, b.options);
  if (!("review" in first)) throw new Error(`expected a review, got ${JSON.stringify(first)}`);
  return { review: first.review, reply: await setPanelGate("access", first.review.digest, b.options) };
}

describe("Nginx edits", () => {
  test("the hop line goes first in each location that passes requests on, with the key, and comes back out byte for byte", () => {
    expect(CUSTOM_DOMAIN).toContain(`  location / {\n    proxy_set_header X-Clp-Addons-Hop "${KEY} $realip_remote_addr"; # clp-addons:panel-hop\n    proxy_set_header Host $http_host;\n`);
    expect(withoutHopMark(CUSTOM_DOMAIN)).toBe(CLOUDPANEL_DOMAIN);
    expect(withHopMark(CUSTOM_DOMAIN, KEY)).toBe(CUSTOM_DOMAIN);
    expect(withHopMark(CLOUDPANEL_DOMAIN, "a; b")).toBeNull();
    expect(withHopMark(CUSTOM_DOMAIN, "6a".repeat(32))).toBe(withHopMark(CLOUDPANEL_DOMAIN, "6a".repeat(32)));
  });

  test("the custom domain asks for the client certificate after its server_name, and comes back byte for byte", () => {
    const gated = withSitesGate(CUSTOM_DOMAIN, HOST, "/etc/clp-addons/panel-gate/origin-pull.crt")!;
    expect(gated).toContain(`  server_name ${HOST};\n  ssl_client_certificate /etc/clp-addons/panel-gate/origin-pull.crt; # clp-addons:panel-gate\n  ssl_verify_client on; # clp-addons:panel-gate\n  access_log`);
    expect(hasSitesGate(gated, HOST, "/etc/clp-addons/panel-gate/origin-pull.crt")).toBe(true);
    expect(withSitesGate(gated, HOST, "/etc/clp-addons/panel-gate/origin-pull.crt")).toBe(gated);
    expect(withoutSitesGate(gated)).toBe(CUSTOM_DOMAIN);
  });

  test("a custom-domain vhost that does not fit is refused, not guessed at", () => {
    expect(sitesGateMisfit(CUSTOM_DOMAIN, "other.example.com")).toContain("does not serve other.example.com alone");
    expect(sitesGateMisfit(CUSTOM_DOMAIN.replace(/listen (?:\[::\]:)?443 ssl http2;\n/g, ""), HOST)).toContain("443 with TLS");
    expect(sitesGateMisfit(`${CUSTOM_DOMAIN}server { listen 443 ssl; server_name ${HOST}; }\n`, HOST)).toContain("2 server blocks");
    expect(sitesGateMisfit(CUSTOM_DOMAIN.replace("server_name", "ssl_verify_client optional;\n  server_name"), HOST)).toContain("already checks client certificates");
    expect(withSitesGate(CUSTOM_DOMAIN, HOST, "/etc/x y.crt")).toBeNull();
  });

  test("the panel's loopback rule goes first in its 8443 server, before a rewrite can break out", () => {
    const gated = withPanelGate(PANEL, HOST)!;
    expect(gated.startsWith('server {\n  # clp-addons:panel-gate:start\n  if ($realip_remote_addr !~ "^(?:(?:::ffff:)?127\\.0\\.0\\.1|::1)$") {\n    return 444;\n  }\n')).toBe(true);
    expect(gated).toContain('  # clp-addons:panel-gate:end\n  server_name _;');
    expect(gated).not.toContain("$remote_addr !~");
    expect(hasPanelGate(gated, HOST)).toBe(true);
    expect(gated).toContain('if ($host !~* "^(?:cp\\.example\\.com|127\\.0\\.0\\.1|localhost|\\[?::1\\]?)$") {\n    return 444;');
    expect(withPanelGate(PANEL, "cp.example.com; return 200")).toBeNull();
    expect(withoutPanelGate(gated)).toBe(PANEL);
    expect(panelGateMisfit(PANEL.replace(/8443/g, "9443"))).toContain("0 server blocks on 8443");
  });

  test("applied, then rolled back when Nginx refuses it", () => {
    const b = box();
    expect(applySitesGate(true, HOST, b.options)).toBe(true);
    expect(sitesVhost(b)).toContain("ssl_verify_client on; # clp-addons:panel-gate");
    expect(b.commands).toEqual([["nginx", "-t"], ["systemctl", "reload", "nginx"]]);
    expect(applySitesGate(true, HOST, b.options)).toBe(false);

    b.commands.length = 0;
    b.failing.add(`nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`);
    expect(() => applyPanelGate(true, HOST, b.options)).toThrow("Nginx validation failed");
    expect(panelVhost(b)).toBe(PANEL);
    expect(b.commands.map((command) => command.join(" "))).not.toContain("systemctl reload clp-nginx");
    expect(statSync(join(b.dir, "panel", "cloudpanel.conf")).mode & 0o777).toBe(0o640);

    b.failing.clear();
    expect(applyPanelGate(true, HOST, b.options)).toBe(true);
    expect(b.commands.at(-1)).toEqual(["systemctl", "reload", "clp-nginx"]);
    expect(applySitesGate(false, null, b.options)).toBe(true);
    expect(applyPanelGate(false, null, b.options)).toBe(true);
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(panelVhost(b)).toBe(PANEL);
  });
});

// --- Only through its domain ----------------------------------------------

/** What the page's request carried: the address that reached 8443, the one that reached the custom-domain vhost, and CF-Ray. */
/** `hop` is the address the custom-domain vhost saw, sent with its key. */
const seenAt = (peer: string | null, hop: string | null, ray: boolean, host: string | null = HOST): PanelSeen => ({ host, peer, hop: hop && `${KEY} ${hop}`, ray });
/** Staging's Cloudflare Tunnel, pointed straight at 8443: cloudflared connects over IPv6 loopback, past the custom-domain vhost. */
const TUNNEL = seenAt("::1", null, true);
/** A Cloudflare Tunnel pointed at 443, through the custom-domain vhost. */
const TUNNEL_443 = seenAt("127.0.0.1", "127.0.0.1", true);
const PROXIED = seenAt("127.0.0.1", "173.245.48.7", true);
const DIRECT = seenAt("127.0.0.1", "198.51.100.4", false);
const BY_IP = seenAt("198.51.100.4", null, false, null);
/** What the gateway passes a session that has not passed step-up. */
const HELD = { CLP_ADDONS_STEP_UP: "0" };
const PASSED = { CLP_ADDONS_STEP_UP: "1" };
/** What the gateway hands on for a request without a panel session. */
const NO_SESSION = { CLP_ADDONS_STEP_UP: JSON.stringify({ error: "Switching this off needs the panel session that asks for it." }) };
const geoFile = (b: Box) => join(b.dir, "sites", "00-clp-addons-panel-access.conf");

/** Reviews and confirms one level, as the page does, from a session that `env` says passed step-up or not. */
async function choose(b: Box, level: PanelLevel, seen: PanelSeen | null = null, env: Record<string, string> = PASSED) {
  const options = { ...b.options, env };
  const first = await setPanelGate(level, undefined, options, seen);
  if (!("review" in first)) throw new Error(`expected a review, got ${JSON.stringify(first)}`);
  return { review: first.review, reply: await setPanelGate(level, first.review.digest, options, seen) };
}

const WAY_BACK = "Shut out? Over SSH, tunnel to 127.0.0.1:8443, or run clp-addons firewall panel-gate off as root.";
/** The review's "What changes" list. */
const changes = (review: GateReview) => review.lists.find((list) => list.label === "What changes")?.items ?? [];

const refusal = (promise: Promise<unknown>) => promise.then(() => null, (error: Error & { data?: unknown }) => ({ message: error.message, data: error.data }));

describe("how the page came in", () => {
  const request = (headers: Record<string, string>) => seenFromRequest(new Request("http://unix/firewall/", { headers }));
  const at = { host: HOST, "x-forwarded-proto": "https" };
  /** How root reads `seen`: level 2's plan, or why it refuses. */
  const read = async (b: Box, seen: PanelSeen | null) => (await panelGateView(b.options, seen)).here;
  const refused = (problem: string) => ({ problem, elsewhere: false });
  const STRAIGHT = "This page came straight to port 8443, which Only through its domain closes to everything outside this server. Open it through CloudPanel's custom domain or a Cloudflare Tunnel to choose this.";
  const UNMARKED = "This page did not show which address reached the panel. Run clp-addons repair as root, then reload this page.";

  test("the page passes on only the addresses Nginx set and whether CF-Ray came; X-Real-IP and X-Forwarded-For count for nothing", () => {
    const seen = request({
      ...at, "x-clp-addons-peer": "::1", "x-clp-addons-hop": `${KEY} 173.245.48.7`, "cf-ray": "8f1e2d3c4b5a6978-FRA",
      "x-real-ip": "127.0.0.1", "x-forwarded-for": "127.0.0.1",
    });
    expect(seen).toEqual({ host: HOST, peer: "::1", hop: `${KEY} 173.245.48.7`, ray: true });
    // An address alone, as an older vhost or a client sends it, is no hop.
    expect(request({ ...at, "x-clp-addons-hop": "173.245.48.7" }).hop).toBeNull();
    // IPv4-mapped addresses read as the IPv4 they are.
    expect(request({ ...at, "x-clp-addons-peer": "::ffff:127.0.0.1", "x-clp-addons-hop": `${KEY} ::ffff:173.245.48.7` }))
      .toEqual({ host: HOST, peer: "127.0.0.1", hop: `${KEY} 173.245.48.7`, ray: false });
    expect(request({ ...at, "x-real-ip": "127.0.0.1", "x-forwarded-for": "127.0.0.1", "x-clp-addons-peer": "127.0.0.1, 10.0.0.1" }))
      .toEqual({ host: HOST, peer: null, hop: null, ray: false });
  });

  test("a request at the IP, on 8443, or over plain HTTP came in at no domain", () => {
    expect(request({ host: "203.0.113.10:8443", "x-forwarded-proto": "https" }).host).toBeNull();
    expect(request({ host: `${HOST}:8443`, "x-forwarded-proto": "https" }).host).toBeNull();
    expect(request({ host: "127.0.0.1:8443", "x-forwarded-proto": "https" }).host).toBeNull();
    expect(request({ host: HOST, "x-forwarded-proto": "http" }).host).toBeNull();
  });

  test("root takes only a well-formed detection", () => {
    expect(readSeen(TUNNEL)).toEqual(TUNNEL);
    expect(readSeen(BY_IP)).toEqual(BY_IP);
    for (const bad of [null, "x", { ...TUNNEL, host: `${HOST}:443` }, { ...TUNNEL, host: "203.0.113.10" }, { ...TUNNEL, host: "a b.example.com" },
      { ...TUNNEL, ray: "yes" }, { host: HOST }, { ...TUNNEL, host: `${"a".repeat(250)}.com` }, { ...TUNNEL, peer: "localhost" }, { ...TUNNEL, hop: 1 },
      { ...TUNNEL, hop: "173.245.48.7" }, { ...TUNNEL, hop: `${KEY} 173.245.48.7 x` }]) {
      expect(readSeen(bad)).toBeNull();
    }
  });

  test("staging's tunnel straight to 8443 reads as a tunnel, at CloudPanel's custom domain or another name", async () => {
    const b = box();
    expect(await read(b, TUNNEL)).toEqual({ plan: { domain: HOST, route: "tunnel", custom: true } });
    expect(await read(b, { ...TUNNEL, host: "tunnel.example.net" })).toEqual({ plan: { domain: "tunnel.example.net", route: "tunnel", custom: false } });
    expect(await read(b, seenAt("127.0.0.1", null, true))).toEqual({ plan: { domain: HOST, route: "tunnel", custom: true } });
  });

  test("through the custom-domain vhost, the address that reached it decides: loopback a tunnel, Cloudflare's ranges the proxy, anything else directly", async () => {
    const b = box();
    expect(await read(b, TUNNEL_443)).toEqual({ plan: { domain: HOST, route: "tunnel", custom: true } });
    expect(await read(b, seenAt("127.0.0.1", "::1", true))).toEqual({ plan: { domain: HOST, route: "tunnel", custom: true } });
    expect(await read(b, PROXIED)).toEqual({ plan: { domain: HOST, route: "proxied", custom: true } });
    expect(await read(b, seenAt("127.0.0.1", "2400:cb00:2049::1", true))).toEqual({ plan: { domain: HOST, route: "proxied", custom: true } });
    expect(await read(b, DIRECT)).toEqual({ plan: { domain: HOST, route: "direct", custom: true } });
  });

  test("a forged Host or CF-Ray straight to 8443 is refused, and a bare CF-Ray never reads as Cloudflare's proxy", async () => {
    const b = box();
    // Straight to the IP on 8443, with a name of the caller's choosing, while Open answers any name there.
    expect(await read(b, seenAt("203.0.113.9", null, false, "attacker.example.com"))).toEqual({ problem: STRAIGHT, elsewhere: true });
    expect(await read(b, seenAt("203.0.113.9", null, true))).toEqual({ problem: STRAIGHT, elsewhere: true });
    // Cloudflare's proxy pointed straight at 8443 comes from outside this server too.
    expect(await read(b, seenAt("173.245.48.7", null, true))).toEqual({ problem: STRAIGHT, elsewhere: true });
    const forged = await refusal(setPanelGate("domain", undefined, b.options, seenAt("203.0.113.9", null, false, "attacker.example.com")));
    expect(forged?.message).toBe(STRAIGHT);
    expect(b.commands).toEqual([]);
    expect(panelVhost(b)).toBe(PANEL);
    // Straight to this server's custom domain with CF-Ray sent by hand: the vhost saw the caller's own address.
    expect(await read(b, seenAt("127.0.0.1", "198.51.100.4", true))).toEqual({ plan: { domain: HOST, route: "direct", custom: true } });
  });

  test("on the shared Nginx layout, Cloudflare's proxy reads as the proxy whatever X-Real-IP the panel's Nginx set", async () => {
    const b = box();
    const shared = { ...b.options, paths: { ...b.options.paths, panelConf: null } };
    const seen = request({ ...at, "x-real-ip": "127.0.0.1", "cf-ray": "8f1e2d3c4b5a6978-FRA", "x-clp-addons-peer": "127.0.0.1", "x-clp-addons-hop": `${KEY} 173.245.48.7` });
    expect((await panelGateView(shared, seen)).here).toEqual({ plan: { domain: HOST, route: "proxied", custom: true } });
    await choose({ ...b, options: shared }, "domain", seen);
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "proxied")!);
  });

  test("without the addresses Nginx sets, or past a vhost that does not mark its hop yet, nothing is read", async () => {
    const b = box();
    expect(await read(b, seenAt(null, null, true))).toEqual(refused(UNMARKED));
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CLOUDPANEL_DOMAIN);
    // CloudPanel's own vhost passes on whatever the client sent as the hop, so no request is read until repair marks it.
    expect(await read(b, PROXIED)).toEqual(refused(UNMARKED));
    expect(await read(b, TUNNEL)).toEqual(refused(UNMARKED));
    expect(await read(b, { ...TUNNEL, host: "tunnel.example.net" })).toEqual(refused(UNMARKED));
    expect(keepPanelGateNginx(b.options)).toBe("Panel access put back: the custom domain's vhost as Open has it");
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(await read(b, PROXIED)).toEqual({ plan: { domain: HOST, route: "proxied", custom: true } });
  });

  test("a hop at another name, or a forwarder on this server that is not Cloudflare's, is refused rather than guessed at", async () => {
    const b = box();
    expect(await read(b, { ...PROXIED, host: "other.example.net" })).toEqual(refused("This page came through CloudPanel's custom-domain vhost at other.example.net, which is not the name it serves."));
    const other = refused("This page came through something on this server other than CloudPanel's custom domain or a Cloudflare Tunnel, which Only through its domain cannot tell apart.");
    expect(await read(b, seenAt("127.0.0.1", null, false))).toEqual(other);
    expect(await read(b, seenAt("127.0.0.1", "127.0.0.1", false))).toEqual(other);
    // Another name forwarded straight to 8443 without CF-Ray locks as any other name does.
    expect(await read(b, seenAt("127.0.0.1", null, false, "panel.example.net"))).toEqual({ plan: { domain: "panel.example.net", route: "direct", custom: false } });
  });

  test("a hop forged through a tunnel straight to 8443 counts for nothing without the vhost's key, so it never loosens the lock", async () => {
    const b = box();
    const other = "0".repeat(64);
    const forged = (hop: string, ray = true): PanelSeen => ({ host: HOST, peer: "::1", hop: `${other} ${hop}`, ray });
    const tunnel = { plan: { domain: HOST, route: "tunnel" as const, custom: true } };
    expect(await read(b, forged("198.51.100.4"))).toEqual(tunnel);
    expect(await read(b, forged("173.245.48.7"))).toEqual(tunnel);
    expect(await read(b, { ...forged("198.51.100.4"), host: "tunnel.example.net" })).toEqual({ plan: { domain: "tunnel.example.net", route: "tunnel", custom: false } });
    // A forwarder on this server cannot pass as the custom domain's vhost either.
    expect(await read(b, forged("198.51.100.4", false))).toEqual(refused("This page came through something on this server other than CloudPanel's custom domain or a Cloudflare Tunnel, which Only through its domain cannot tell apart."));
    // A session without step-up raising from Open gets the tunnel's lock, never a vhost open to anyone.
    await choose(b, "domain", forged("198.51.100.4"), HELD);
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "tunnel")!);
  });

  test("the key is made once in root-only state, and a vhost marked with another key is read only once repair marks it again", async () => {
    const b = box();
    const file = join(b.dir, "state", "panel-hop.json");
    rmSync(file);
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CLOUDPANEL_DOMAIN);
    expect(keepPanelGateNginx(b.options)).toBe("Panel access put back: the custom domain's vhost as Open has it");
    const key = JSON.parse(readFileSync(file, "utf8")).key as string;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(sitesVhost(b)).toBe(withHopMark(CLOUDPANEL_DOMAIN, key)!);
    expect(keepPanelGateNginx(b.options)).toBeNull();
    expect(JSON.parse(readFileSync(file, "utf8")).key).toBe(key);
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN);
    expect(await read(b, PROXIED)).toEqual(refused(UNMARKED));
    keepPanelGateNginx(b.options);
    expect(await read(b, { ...PROXIED, hop: `${key} 173.245.48.7` })).toEqual({ plan: { domain: HOST, route: "proxied", custom: true } });
  });

  test("an IPv4-mapped hop reads as its IPv4 address, and one no range can hold is refused rather than thrown", async () => {
    const b = box();
    expect(await read(b, seenAt("127.0.0.1", "::ffff:173.245.48.7", true))).toEqual({ plan: { domain: HOST, route: "proxied", custom: true } });
    expect(await read(b, seenAt("::ffff:127.0.0.1", null, true))).toEqual({ plan: { domain: HOST, route: "tunnel", custom: true } });
    expect(await read(b, seenAt("127.0.0.1", "::173.245.48.7", true))).toEqual(refused("This page came through ::173.245.48.7, an address Only through its domain cannot read."));
  });

  test("a location that inherits its headers is left unmarked, since a line of its own would take them away", async () => {
    const b = box();
    const inherited = CLOUDPANEL_DOMAIN.replace("  location / {\n    proxy_set_header Host $http_host;\n    proxy_set_header X-Forwarded-For $remote_addr;\n",
      "  proxy_set_header Host $http_host;\n  proxy_set_header X-Forwarded-For $remote_addr;\n  location / {\n");
    expect(inherited).not.toBe(CLOUDPANEL_DOMAIN);
    const why = "CloudPanel's custom-domain vhost has a location that passes requests on without proxy_set_header lines of its own";
    expect(hopMarkMisfit(inherited)).toBe(why);
    expect(withHopMark(inherited, KEY)).toBeNull();
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), inherited);
    keepPanelGateNginx(b.options);
    expect(sitesVhost(b)).toBe(inherited);
    expect(await read(b, PROXIED)).toEqual(refused(`${why}, so Only through its domain cannot tell how this page came in.`));
    // A line an earlier run left in it would keep that location from inheriting them, so repair takes it out.
    const stale = inherited.replace("  location / {\n", `  location / {\n    proxy_set_header X-Clp-Addons-Hop "${KEY} $realip_remote_addr"; # clp-addons:panel-hop\n`);
    expect(withoutHopMark(stale)).toBe(inherited);
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), stale);
    expect(keepPanelGateNginx(b.options)).toBe("Panel access put back: the custom domain's vhost as Open has it");
    expect(sitesVhost(b)).toBe(inherited);
  });

  test("Cloudflare's ranges are read as strictly as the provider firewalls read them", async () => {
    const b = box();
    const list = join(b.dir, "cf-ips");
    for (const [text, why] of [["", "it lists no ranges"], ["allow 173.245.48.0/20;\ndeny all;\n", "it lists no IPv6 ranges"],
      ["allow 0.0.0.0/0;\nallow ::/0;\n", "0.0.0.0/0 on line 1 is wider than any Cloudflare range"],
      ["allow 173.245.48.0/20;\nallow nonsense;\nallow 2400:cb00::/32;\n", "line 2 is not an allow line with an address range"]] as const) {
      writeFileSync(list, text);
      expect(await read(b, PROXIED)).toEqual(refused(`Cloudflare's ranges in ${list} are unusable: ${why}; Panel access's Nginx rules were not changed.`));
    }
    writeFileSync(list, CF_IPS);
    chmodSync(list, 0o666);
    expect(await read(b, PROXIED)).toEqual(refused(`Cloudflare's ranges in ${list} are not in a trusted regular file; Panel access's Nginx rules were not changed.`));
    // A tunnel needs no list.
    expect(await read(b, TUNNEL)).toEqual({ plan: { domain: HOST, route: "tunnel", custom: true } });
  });
});

describe("Only through its domain", () => {
  test("its vhost lines go after server_name, admit Cloudflare's map or loopback, and come back out byte for byte", () => {
    const proxied = withDomainLock(CUSTOM_DOMAIN, HOST, "proxied")!;
    expect(proxied).toContain(`  server_name ${HOST};\n  # clp-addons:panel-access:start\n  if ($clp_addons_panel_peer = direct) {\n    return 444;\n  }\n  # clp-addons:panel-access:end\n  access_log`);
    const tunnel = withDomainLock(CUSTOM_DOMAIN, HOST, "tunnel")!;
    expect(tunnel).toContain('  if ($realip_remote_addr !~ "^(?:(?:::ffff:)?127\\.0\\.0\\.1|::1)$") {\n    return 444;');
    expect(withoutSitesGate(proxied)).toBe(CUSTOM_DOMAIN);
    expect(withoutSitesGate(tunnel)).toBe(CUSTOM_DOMAIN);
    // Each level's write replaces the other's, so the two never stand together.
    const access = withSitesGate(tunnel, HOST, "/etc/clp-addons/panel-gate/origin-pull.crt")!;
    expect(access).not.toContain("panel-access");
    expect(withDomainLock(access, HOST, "proxied")).toBe(proxied);
    expect(domainLockMisfit(CUSTOM_DOMAIN, "other.example.com")).toContain("does not serve other.example.com alone");
    expect(peerGeo(["173.245.48.0/20", "2400:cb00::/32"])).toBe([
      "# clp-addons:panel-access",
      "geo $realip_remote_addr $clp_addons_panel_peer {",
      "    default direct;", "    127.0.0.1 local;", "    ::1 local;",
      "    173.245.48.0/20 cloudflare;", "    2400:cb00::/32 cloudflare;",
      "}", "",
    ].join("\n"));
  });

  test("through Cloudflare's proxy: 8443 loopback only for the domain, its vhost admits Cloudflare's ranges and loopback", async () => {
    const b = box();
    const { review, reply } = await choose(b, "domain", PROXIED);
    expect(review).toMatchObject({
      title: `Allow the panel only at ${HOST}?`,
      text: "This page came through Cloudflare's proxy.",
      lists: [{ label: "What changes", items: [`The sign-in answers only at https://${HOST}, and only from Cloudflare's addresses.`, "The server's IP on port 8443 stops answering."] }],
      warnings: ["Any Cloudflare account can send traffic from those addresses, so Cloudflare Access is stricter."],
      wayBack: WAY_BACK, confirmLabel: "Turn on", danger: false,
    });
    expect(reply).toEqual({ notice: `Only through its domain is on: through Cloudflare's proxy at ${HOST}.` });
    expect(panelVhost(b)).toBe(withPanelGate(PANEL, HOST)!);
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "proxied")!);
    expect(readFileSync(geoFile(b), "utf8")).toBe(peerGeo(["173.245.48.0/20", "2400:cb00::/32"]));
    expect(b.commands.map((command) => command.join(" "))).toEqual([
      `nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`, "systemctl reload clp-nginx", "nginx -t", "systemctl reload nginx",
    ]);
    expect(readGateState(b.options)).toMatchObject({ on: true, level: "domain", domain: HOST, route: "proxied", custom: true });
    expect(b.cf.writes()).toEqual([]);
    expect(panelGateSummary(b.options)).toMatchObject({ level: "domain", on: true, domain: HOST, route: "proxied", drift: [] });
    expect(panelGateCheck(panelGateSummary(b.options))).toEqual({ state: "done", reason: `CloudPanel answers only through ${HOST}` });
  });

  test("through a Cloudflare Tunnel: its vhost admits only this server, with no map", async () => {
    const b = box();
    const { review, reply } = await choose(b, "domain", TUNNEL);
    expect(review).toMatchObject({
      text: "This page came through a Cloudflare Tunnel.",
      lists: [{ label: "What changes", items: [`The sign-in answers only at https://${HOST}, through that tunnel.`, "The server's IP on port 8443 stops answering."] }],
      warnings: [], wayBack: WAY_BACK,
    });
    expect(reply).toEqual({ notice: `Only through its domain is on: through a Cloudflare Tunnel at ${HOST}.` });
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "tunnel")!);
    expect(existsSync(geoFile(b))).toBe(false);
    expect(panelVhost(b)).toBe(withPanelGate(PANEL, HOST)!);
  });

  test("directly: only 8443 changes, and the review says the domain is only as private as its name", async () => {
    const b = box();
    const { review, reply } = await choose(b, "domain", DIRECT);
    expect(review).toMatchObject({
      text: "This page came straight to this server, not through Cloudflare.",
      lists: [{ label: "What changes", items: [`The sign-in answers only at https://${HOST}.`, "The server's IP on port 8443 stops answering."] }],
      warnings: ["Anyone who knows the name can still reach the sign-in."],
    });
    expect(reply).toEqual({ notice: `Only through its domain is on: directly at ${HOST}, not through Cloudflare.` });
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(panelVhost(b)).toBe(withPanelGate(PANEL, HOST)!);
  });

  test("at a domain other than CloudPanel's custom domain, as a tunnel straight to 8443 has it, the custom domain's vhost is left alone", async () => {
    const b = box();
    const seen = { ...TUNNEL, host: "tunnel.example.net" };
    const { review } = await choose(b, "domain", seen);
    expect(changes(review)).toContain(`CloudPanel's custom domain ${HOST} stops answering too.`);
    expect(review.warnings).toEqual(["Who reaches tunnel.example.net is up to the tunnel or proxy that forwards it here."]);
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(panelVhost(b)).toBe(withPanelGate(PANEL, "tunnel.example.net")!);
    expect(readGateState(b.options)).toMatchObject({ level: "domain", domain: "tunnel.example.net", custom: false });
    expect(panelGateActionNeeded(b.options)).toEqual([]);
  });

  test("refused, and nothing written, unless the request came in at a domain and the vhosts can take it", async () => {
    const b = box();
    const byIp = await refusal(setPanelGate("domain", undefined, b.options, BY_IP));
    expect(byIp?.message).toBe("Open this page at the panel's domain to choose Only through its domain: only a request that came in through the domain shows that it reaches this panel.");
    expect((await refusal(setPanelGate("domain", undefined, b.options, null)))?.message).toStartWith("Open this page at the panel's domain");
    writeFileSync(join(b.dir, "cf-ips"), "deny all;\n");
    expect((await refusal(setPanelGate("domain", undefined, b.options, PROXIED)))?.message).toBe(`Cloudflare's ranges in ${join(b.dir, "cf-ips")} are unusable: it lists no ranges; Panel access's Nginx rules were not changed.`);
    // Through a tunnel, the list is not needed.
    expect("review" in await setPanelGate("domain", undefined, b.options, TUNNEL)).toBe(true);
    writeFileSync(join(b.dir, "cf-ips"), CF_IPS);
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), `${CUSTOM_DOMAIN}server { listen 443 ssl; server_name ${HOST}; }\n`);
    expect((await refusal(setPanelGate("domain", undefined, b.options, TUNNEL)))?.message).toContain("2 server blocks");
    writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL.replace(/8443/g, "9443"));
    expect((await refusal(setPanelGate("domain", undefined, b.options, DIRECT)))?.message).toContain("0 server blocks on 8443");
    expect(b.commands).toEqual([]);
    expect(readGateState(b.options).on).toBe(false);
  });

  test("Nginx refusing the vhost puts 8443 back as it was", async () => {
    const b = box();
    b.failing.add("nginx -t");
    expect((await refusal(choose(b, "domain", PROXIED)))?.message).toStartWith("Only through its domain could not be turned on: Nginx validation failed");
    expect(panelVhost(b)).toBe(PANEL);
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(existsSync(geoFile(b))).toBe(false);
    expect(readGateState(b.options).on).toBe(false);
  });

  test("a way in that admits more, or Open, needs step-up; one that admits less does not", async () => {
    const b = box();
    await choose(b, "domain", PROXIED, NO_SESSION);
    await choose(b, "domain", TUNNEL, HELD);
    expect(readGateState(b.options)).toMatchObject({ route: "tunnel" });
    expect(existsSync(geoFile(b))).toBe(false);
    expect((await refusal(setPanelGate("open", undefined, { ...b.options, env: NO_SESSION })))?.message).toBe("Switching this off needs the panel session that asks for it.");
    for (const [level, seen] of [["domain", PROXIED], ["domain", DIRECT], ["open", null]] as const) {
      const held = await refusal(setPanelGate(level, undefined, { ...b.options, env: HELD }, seen));
      expect(held).toEqual({ message: "Confirm with your 2FA code or a passkey to switch this off.", data: { stepUp: true } });
    }
    expect(readGateState(b.options)).toMatchObject({ route: "tunnel" });
    const { review, reply } = await choose(b, "domain", PROXIED);
    expect(review.danger).toBe(false);
    expect(review.confirmLabel).toBe("Apply");
    expect(changes(review)[0]).toBe(`Until now the sign-in answered only through a Cloudflare Tunnel at ${HOST}.`);
    expect(reply).toEqual({ notice: `Only through its domain is on: through Cloudflare's proxy at ${HOST}.` });
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "proxied")!);
    expect(await setPanelGate("domain", undefined, b.options, PROXIED)).toEqual({ notice: `Only through its domain is already on: through Cloudflare's proxy at ${HOST}.` });
  });

  test("a name other than CloudPanel's custom domain ranks with directly, and moving the locked name needs step-up too", async () => {
    expect([strength("domain", "tunnel", false), strength("domain", "proxied", false), strength("domain", "direct", true)]).toEqual([1, 1, 1]);
    expect([strength("domain", "proxied", true), strength("domain", "tunnel", true)]).toEqual([2, 3]);
    const b = box();
    await choose(b, "domain", PROXIED, HELD);
    // Through a tunnel at another name, the custom domain's vhost would lose its lock: that admits more.
    const elsewhere = { ...TUNNEL, host: "tunnel.example.net" };
    expect((await refusal(setPanelGate("domain", undefined, { ...b.options, env: HELD }, elsewhere)))?.data).toEqual({ stepUp: true });
    await choose(b, "domain", elsewhere);
    expect(readGateState(b.options)).toMatchObject({ domain: "tunnel.example.net", custom: false });
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    // Same strength, another name: whoever used the old one is shut out.
    const another = { ...TUNNEL, host: "panel.example.net" };
    expect((await refusal(setPanelGate("domain", undefined, { ...b.options, env: HELD }, another)))?.data).toEqual({ stepUp: true });
    expect((await refusal(setPanelGate("access", undefined, { ...b.options, env: HELD })))?.data).toEqual({ stepUp: true });
    const { review } = await choose(b, "domain", another);
    expect(review.danger).toBe(false);
    expect(readGateState(b.options)).toMatchObject({ domain: "panel.example.net" });
  });

  test("the review's digest covers the way in itself, not only the sentences it shows", async () => {
    const { domainReview } = await import("../addons/firewall/panel-gate");
    const state = { on: false };
    const followers = { on: [], closed: [] };
    const custom = domainReview(state, { domain: HOST, route: "direct", custom: true }, HOST, followers);
    const other = domainReview(state, { domain: HOST, route: "direct", custom: false }, HOST, followers);
    expect({ ...custom, digest: "" }).toEqual({ ...other, digest: "" });
    expect(custom.digest).not.toBe(other.digest);
  });

  test("a domain chosen before CloudPanel served it gets its vhost locked to this server once CloudPanel does, and choosing again is not 'already on'", async () => {
    const b = box();
    writeFileSync(join(b.dir, "custom-domain"), "old.example.com\n");
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN.replaceAll(HOST, "old.example.com"));
    await choose(b, "domain", TUNNEL);
    expect(readGateState(b.options)).toMatchObject({ domain: HOST, route: "tunnel", custom: false });
    // CloudPanel's custom domain becomes the locked name: its new vhost would hand anyone at this server's IP to 8443 from loopback.
    writeFileSync(join(b.dir, "custom-domain"), `${HOST}\n`);
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CLOUDPANEL_DOMAIN);
    expect(panelGateActionNeeded(b.options)).toEqual([`${HOST}'s vhost admits more than this server; the next repair puts the rule back.`]);
    expect(keepPanelGateNginx(b.options)).toBe(`Panel access put back: ${HOST} admits only this server`);
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "tunnel")!);
    expect(panelGateActionNeeded(b.options)).toEqual([]);
    const again = await setPanelGate("domain", undefined, b.options, TUNNEL);
    expect("review" in again).toBe(true);
    await choose(b, "domain", TUNNEL);
    expect(readGateState(b.options)).toMatchObject({ domain: HOST, route: "tunnel", custom: true });
  });

  test("Open takes every edit out", async () => {
    const b = box();
    await choose(b, "domain", PROXIED);
    const { review, reply } = await choose(b, "open");
    expect(review).toMatchObject({
      text: "Anyone who can reach this server can open the panel's sign-in again.",
      lists: [{ label: "What changes", items: ["The server's IP on port 8443 answers again.", `https://${HOST} takes connections from anywhere again.`] }],
      warnings: [], wayBack: "", danger: false,
    });
    expect(reply).toEqual({ notice: "Panel access is Open." });
    expect(panelVhost(b)).toBe(PANEL);
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(existsSync(geoFile(b))).toBe(false);
    expect(readGateState(b.options)).toEqual({ on: false });
  });

  test("Cloudflare Access from it swaps the vhost's lines in one write; a failure before or after Nginx puts level 2 back and deletes what Cloudflare made", async () => {
    const b = box();
    await choose(b, "domain", PROXIED);
    const locked = withDomainLock(CUSTOM_DOMAIN, HOST, "proxied")!;
    const cloudflareKeeps = () => b.cf.originCerts.size + b.cf.accessApps.size + b.cf.accessPolicies.size;
    const levelTwo = () => {
      expect(readGateState(b.options)).toMatchObject({ on: true, level: "domain", route: "proxied", domain: HOST });
      expect(readGateState(b.options).leftover).toBeUndefined();
      expect(sitesVhost(b)).toBe(locked);
      expect(existsSync(certFile(b))).toBe(false);
      expect(cloudflareKeeps()).toBe(0);
    };
    b.cf.failOn = (method, path) => method === "POST" && path.endsWith("/access/apps");
    b.commands.length = 0;
    expect((await refusal(choose(b, "access", null, HELD)))?.message).toEndWith("Everything it had done is undone.");
    expect(b.commands).toEqual([]);
    levelTwo();
    b.cf.failOn = null;
    // The panel's Nginx refuses once, after the custom domain's vhost took Access's lines.
    writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
    const panelTest = `nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`;
    b.failing.add(panelTest);
    const run = b.options.run!;
    b.options.run = (command, args) => {
      const result = run(command, args);
      if ([command, ...args].join(" ") === panelTest) b.failing.delete(panelTest);
      return result;
    };
    b.commands.length = 0;
    expect((await refusal(choose(b, "access", null, HELD)))?.message).toBe("Cloudflare Access could not be turned on: Nginx validation failed: nginx refused. Everything it had done is undone.");
    // The sites' Nginx took Access's lines, then level 2's again.
    expect(b.commands.filter(([command]) => command === "systemctl")).toEqual([["systemctl", "reload", "nginx"], ["systemctl", "reload", "clp-nginx"], ["systemctl", "reload", "nginx"]]);
    levelTwo();
    expect(panelVhost(b)).toBe(withPanelGate(PANEL, HOST)!);
    b.options.run = run;
    b.commands.length = 0;
    // Raising it needs no step-up.
    const { review, reply } = await choose(b, "access", null, HELD);
    expect(b.commands).toEqual([["nginx", "-t"], ["systemctl", "reload", "nginx"]]);
    expect(changes(review)).toContain(`It replaces Only through its domain at ${HOST}.`);
    expect(reply).toMatchObject({ notice: expect.stringContaining("Cloudflare Access is on") });
    expect(sitesVhost(b)).toBe(withSitesGate(CUSTOM_DOMAIN, HOST, certFile(b))!);
    expect(existsSync(geoFile(b))).toBe(false);
    const state = readGateState(b.options);
    expect(state.level).toBeUndefined();
    expect(state.domain).toBeUndefined();
  });

  test("from Cloudflare Access it needs step-up, then deletes Access's objects from Cloudflare", async () => {
    const b = box();
    await turnOn(b);
    expect((await refusal(setPanelGate("domain", undefined, { ...b.options, env: HELD }, TUNNEL)))?.data).toEqual({ stepUp: true });
    const { review, reply } = await choose(b, "domain", TUNNEL);
    expect(changes(review)[0]).toBe("Cloudflare Access turns off, and its applications and certificate are deleted from Cloudflare.");
    expect(reply).toEqual({ notice: `Only through its domain is on: through a Cloudflare Tunnel at ${HOST}.` });
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "tunnel")!);
    expect(existsSync(certFile(b))).toBe(false);
    expect(b.cf.accessApps.size + b.cf.accessPolicies.size + b.cf.originCerts.size).toBe(0);
    expect(readGateState(b.options)).toMatchObject({ on: true, level: "domain", route: "tunnel" });
    expect(readGateState(b.options).leftover).toBeUndefined();
  });

  test("what Cloudflare kept of Access is deleted by repair, with level 2 kept", async () => {
    const b = box();
    await turnOn(b);
    b.cf.failOn = (method, path) => method === "DELETE" && path.includes("/access/apps/");
    const { reply } = await choose(b, "domain", TUNNEL);
    expect("notice" in reply && reply.notice).toContain("Cloudflare still has some of Cloudflare Access, which the next repair deletes");
    expect(panelGateSummary(b.options).leftover).toBe(true);
    b.cf.failOn = null;
    expect(await repairPanelGate(b.options)).toBe("Panel access: Cloudflare Access's objects are deleted");
    expect(readGateState(b.options)).toMatchObject({ on: true, level: "domain", route: "tunnel" });
    expect(b.cf.accessApps.size + b.cf.accessPolicies.size + b.cf.originCerts.size).toBe(0);
  });

  test("repair and the anchor put level 2 back as it was chosen, map current, never another way in", async () => {
    const b = box();
    await choose(b, "domain", PROXIED);
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CLOUDPANEL_DOMAIN);
    writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
    expect(panelGateActionNeeded(b.options)).toEqual([
      `${HOST}'s vhost admits more than Cloudflare; the next repair puts the rule back.`,
      "Port 8443 answers more than loopback; the next repair puts the rule back.",
    ]);
    expect(await repairPanelGate(b.options)).toBe(`Panel access put back: port 8443 loopback only, ${HOST} admits only Cloudflare`);
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "proxied")!);
    expect(panelVhost(b)).toBe(withPanelGate(PANEL, HOST)!);
    // CloudPanel's daily rewrite of its list is followed.
    writeFileSync(join(b.dir, "cf-ips"), "allow 104.16.0.0/13;\nallow 2606:4700::/32;\ndeny all;\n");
    expect(panelGateActionNeeded(b.options)).toEqual([`${HOST}'s vhost admits more than Cloudflare; the next repair puts the rule back.`]);
    expect(keepPanelGateNginx(b.options)).toBe(`Panel access put back: ${HOST} admits only Cloudflare`);
    expect(readFileSync(geoFile(b), "utf8")).toBe(peerGeo(["104.16.0.0/13", "2606:4700::/32"]));
    expect(readGateState(b.options)).toMatchObject({ on: true, level: "domain", route: "proxied" });
  });

  test("a list CloudPanel left unusable keeps the last map, says why, and a vhost CloudPanel rewrote meanwhile is still locked", async () => {
    const b = box();
    await choose(b, "domain", PROXIED);
    const map = peerGeo(["173.245.48.0/20", "2400:cb00::/32"]);
    for (const [text, why] of [["", "it lists no ranges"], ["allow 104.16.0.0/13;\ndeny all;\n", "it lists no IPv6 ranges"]] as const) {
      writeFileSync(join(b.dir, "cf-ips"), text);
      writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CLOUDPANEL_DOMAIN);
      expect(keepPanelGateNginx(b.options)).toBe(`Panel access put back: ${HOST} admits only Cloudflare`);
      expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "proxied")!);
      expect(readFileSync(geoFile(b), "utf8")).toBe(map);
      expect(panelGateActionNeeded(b.options)).toEqual([`Cloudflare's ranges in ${join(b.dir, "cf-ips")} are unusable: ${why}; Panel access's Nginx rules were not changed.`]);
    }
  });

  test("a custom domain CloudPanel moved is left alone and shown", async () => {
    const b = box();
    await choose(b, "domain", TUNNEL);
    writeFileSync(join(b.dir, "custom-domain"), "new.example.com\n");
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN.replaceAll(HOST, "new.example.com"));
    expect(keepPanelGateNginx(b.options)).toBeNull();
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN.replaceAll(HOST, "new.example.com"));
    expect(panelGateActionNeeded(b.options)[0]).toBe(`CloudPanel's custom domain is now new.example.com, which Panel access refuses: the panel answers only at ${HOST} and through an SSH tunnel to 127.0.0.1:8443. Choose Open, through that tunnel if need be, then Only through its domain again from new.example.com to move it there.`);
  });

  test("the root command opens everything from level 2", async () => {
    const b = box();
    await choose(b, "domain", PROXIED);
    expect(await panelGateOffLocally(b.options)).toBe(`Panel access is Open on this server: port 8443 answers any address again, and ${HOST} admits anyone again.`);
    expect(panelVhost(b)).toBe(PANEL);
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(existsSync(geoFile(b))).toBe(false);
    expect(readGateState(b.options)).toEqual({ on: false });
    expect(withdrawPanelGate(b.options)).toEqual({ left: false, problem: null });
  });

  test("a map clp-addons did not write is refused and never removed", async () => {
    const b = box();
    writeFileSync(geoFile(b), "geo $x $y { default 1; }\n", { mode: 0o644 });
    expect((await refusal(choose(b, "domain", PROXIED)))?.message).toContain("was not written by clp-addons");
    await choose(b, "domain", TUNNEL);
    await choose(b, "open");
    expect(readFileSync(geoFile(b), "utf8")).toBe("geo $x $y { default 1; }\n");
  });

  test("the card: the way in chosen, what this page shows when that changed, and why it cannot be chosen from the IP", async () => {
    const b = box();
    const card = async (seen: PanelSeen) => panelGateCard(await panelGateView(b.options, seen));
    // The first draw has no reading of the page's request yet, so nothing can be chosen until the card is read again.
    expect(panelGateCard(panelGateSummary(b.options))).toMatch(/value="domain" disabled/);
    const open = await card(BY_IP);
    expect(open).toMatch(/value="domain" disabled/);
    expect(open).toContain(`Open this page at the panel&#x27;s domain to choose this; that shows`);
    expect(open).toContain(`href="https://${HOST}/addons/firewall/#panel-gate-card">Open at ${HOST}</a>`);
    const ready = await card(TUNNEL);
    expect(ready).not.toMatch(/value="domain"[^>]*disabled/);
    expect(ready).toContain(`This page came in through a Cloudflare Tunnel at <strong>${HOST}</strong>.`);
    const unmarked = await card(seenAt(null, null, true));
    expect(unmarked).toMatch(/value="domain" disabled/);
    expect(unmarked).toContain("<code>clp-addons repair</code>");
    expect(unmarked).not.toContain("Open at");
    await choose(b, "domain", PROXIED);
    const on = await card(PROXIED);
    expect(on).toMatch(/value="domain" checked data-current/);
    expect(on).toContain(`Through Cloudflare&#x27;s proxy at <strong>${HOST}</strong>.`);
    expect(on).not.toContain("applyPanelDetection");
    const moved = await card(TUNNEL_443);
    expect(moved).toContain(`This page came in through a Cloudflare Tunnel at ${HOST} instead.`);
    expect(moved).toContain('onclick="applyPanelDetection()">Apply</button>');
    await choose(b, "domain", DIRECT, PASSED);
    expect(await card(DIRECT)).toContain("not through Cloudflare. Anyone who knows the name can reach the sign-in there.");
  });
});

describe("the card's choices", () => {
  const card = (over: Partial<PanelGateView> = {}) => {
    const html = panelGateCard({
      level: "open", on: false, hostname: HOST, domain: null, route: null, customDomain: HOST, domainProblems: [],
      problems: ["The token lacks something."], drift: [], checkedAt: null, leftover: false, editUrl: null, ...over,
    });
    const fold = html.indexOf('<details class="pa-more"');
    const values = (part: string) => [...part.matchAll(/name="panel-access" value="(\w+)"/g)].map((match) => match[1]);
    return { html, shown: values(html.slice(0, fold)), more: values(html.slice(fold)) };
  };
  const here = { plan: { domain: HOST, route: "proxied" as const, custom: true } };

  test("Open shows the strongest one that can be chosen, and folds the rest", () => {
    expect(card({ here })).toMatchObject({ shown: ["open", "domain"], more: ["access"] });
    expect(card({ here, problems: [] })).toMatchObject({ shown: ["open", "access"], more: ["domain"] });
    // With neither ready, the one that says where to open the page.
    expect(card({ here: { problem: "Open this page at the domain.", elsewhere: true } })).toMatchObject({ shown: ["open", "domain"], more: ["access"] });
    expect(card({ here }).html.match(/Recommended/g)).toHaveLength(1);
  });

  test("a locked level shows alone, and none is recommended before the page's request is read", () => {
    expect(card({ level: "domain", on: true, domain: HOST, route: "proxied", here })).toMatchObject({ shown: ["domain"], more: ["open", "access"] });
    expect(card({ level: "access", on: true, here })).toMatchObject({ shown: ["access"], more: ["open", "domain"] });
    const pending = card({ pending: true });
    expect(pending).toMatchObject({ shown: ["open"], more: ["domain", "access"] });
    expect(pending.html).not.toContain("Recommended");
  });
});

describe("turning it on", () => {
  test("in order: certificate, origin pulls, Access, then both Nginx edits; the review says how to get back in", async () => {
    const b = box();
    b.cf.deployPolls = 2;
    const { review, reply } = await turnOn(b);
    expect(review).toMatchObject({
      title: "Turn on Cloudflare Access?",
      text: "Cloudflare Access emails a one-time code to a panel user before the sign-in shows.",
      lists: [
        {
          label: "What changes",
          items: [
            `The sign-in answers only at https://${HOST}, through Cloudflare.`,
            "The server's IP on port 8443 stops answering.",
            "A custom domain CloudPanel gets later is refused until you choose Open and then Cloudflare Access again.",
          ],
        },
        { label: "Who can get a code", items: ["admin@example.com", "manager@example.org", "site@example.net"] },
      ],
      wayBack: WAY_BACK,
    });
    expect(reply).toEqual({ notice: `Cloudflare Access is on. CloudPanel answers only at https://${HOST}, after a Cloudflare Access sign-in.` });

    const state = readGateState(b.options);
    expect(state).toMatchObject({ on: true, hostname: HOST, zoneId: b.zoneId, accountId: b.account, connectionId: "agency" });
    expect(statSync(certFile(b)).mode & 0o777).toBe(0o600);
    expect(statSync(join(b.dir, "certs", "origin-pull.key")).mode & 0o777).toBe(0o600);
    expect(statSync(join(b.dir, "certs")).mode & 0o777).toBe(0o700);

    expect([...b.cf.originHosts.values()]).toMatchObject([{ hostname: HOST, cert_id: state.certId, enabled: true, status: "active" }]);
    const app = b.cf.accessApps.get(state.appId!)!;
    expect(app).toMatchObject({ domain: HOST, type: "self_hosted", auto_redirect_to_identity: true, policies: [{ id: state.policyId, precedence: 1 }] });
    const otp = [...b.cf.identityProviders.values()].find((idp) => idp.type === "onetimepin")!;
    expect(app.allowed_idps).toEqual([otp.id]);
    expect(b.cf.accessPolicies.get(state.policyId!)).toMatchObject({
      decision: "allow",
      include: [{ email: { email: "admin@example.com" } }, { email: { email: "manager@example.org" } }, { email: { email: "site@example.net" } }],
    });

    expect(hasSitesGate(sitesVhost(b), HOST, certFile(b))).toBe(true);
    expect(hasPanelGate(panelVhost(b), HOST)).toBe(true);
    // Nginx asks for the certificate only once Cloudflare reports it deployed.
    const writes = b.cf.calls.map((call) => `${call.method} ${call.path}`);
    expect(writes.filter((call) => call.startsWith("GET") && call.endsWith(`/hostnames/${HOST}`))).toHaveLength(5);
    expect(writes.indexOf(`PUT /zones/${b.zoneId}/origin_tls_client_auth/hostnames`)).toBeLessThan(writes.findIndex((call) => call.startsWith("POST /accounts/")));
    expect(b.commands.map((command) => command.join(" "))).toEqual([
      "nginx -t", "systemctl reload nginx", `nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`, "systemctl reload clp-nginx",
    ]);
  });

  test("the card says what is missing, and the switch refuses until it is there", async () => {
    const b = box();
    b.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "API Tokens Read", "Access: Apps and Policies Write"], ALL_ZONES)];
    b.cf.recordsOf("example.com")[0]!.proxied = false;
    const view = await panelGateView(b.options);
    expect(view.on).toBe(false);
    expect(view.problems.join(" ")).toContain("lacks SSL and Certificates: Edit, Access: Organizations, Identity Providers, and Groups: Edit");
    expect(view.problems.join(" ")).toContain(`${HOST} is not proxied through Cloudflare`);
    expect(view.editUrl).toBe(`https://dash.cloudflare.com/profile/api-tokens/${b.cf.tokens.get(TOKEN)!.id}`);
    await expect(setPanelGate("access", undefined, b.options)).rejects.toThrow("cannot be turned on yet");
    expect(b.cf.writes()).toEqual([]);
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
  });

  test("a token that cannot read itself, a missing custom domain and Flexible SSL are each refused", async () => {
    const b = box();
    delete b.cf.tokens.get(TOKEN)!.policies;
    b.cf.settings.set(`${b.zoneId}:ssl`, "flexible");
    const problems = (await panelGateView(b.options)).problems.join(" ");
    expect(problems).toContain("lacks API Tokens: Read");
    expect(problems).toContain("SSL mode Flexible");
    rmSync(join(b.dir, "custom-domain"));
    expect((await panelGateView(b.options)).problems).toEqual(["CloudPanel needs a custom domain in a Cloudflare zone. Add it in Admin → Settings."]);
  });

  test("a domain behind a Cloudflare Tunnel is taken only once the page came through it straight to 8443", async () => {
    const b = box();
    b.cf.records.set(b.zoneId, []);
    b.cf.record("example.com", { type: "CNAME", name: HOST, content: "5e6f7a8b-0000-4000-8000-000000000001.cfargotunnel.com", proxied: true });
    const through = (hop: string | null): PanelSeen => ({ host: HOST, peer: "127.0.0.1", hop, ray: true });
    const problems = async (seen: PanelSeen | null) => (await panelGateView(b.options, seen)).problems;
    expect(await problems(through(`${KEY} 127.0.0.1`))).toEqual([
      `${HOST}'s Cloudflare Tunnel ends at port 443, which Cloudflare Access would close to it. Point the tunnel at https://localhost:8443 with No TLS Verify on.`,
    ]);
    await expect(setPanelGate("access", undefined, b.options, through(`${KEY} 127.0.0.1`))).rejects.toThrow("ends at port 443");
    const unseen = [`${HOST} points at a Cloudflare Tunnel. Open this page at ${HOST} to show where the tunnel ends.`];
    expect(await problems(null)).toEqual(unseen);
    expect(await problems({ host: "203.0.113.10", peer: "198.51.100.7", hop: null, ray: false })).toEqual(unseen);
    // An SSH tunnel or an unmarked vhost shows nothing either, and says what does.
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CLOUDPANEL_DOMAIN, { mode: 0o644 });
    expect(await problems(through(null))).toEqual(["This page did not show which address reached the panel. Run clp-addons repair as root, then reload this page."]);
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN, { mode: 0o644 });
    expect(await problems(through(null))).toEqual([]);
    // Its record only leads to the tunnel through another name, but the request shows it.
    b.cf.records.set(b.zoneId, []);
    b.cf.record("example.com", { type: "CNAME", name: HOST, content: "gw.example.com", proxied: true });
    expect((await problems(through(`${KEY} 127.0.0.1`)))[0]).toContain("ends at port 443");
    expect(await problems(null)).toEqual([]);
    expect("review" in await setPanelGate("access", undefined, b.options, through(null))).toBe(true);
  });

  test("a review that changed since it was shown is shown again", async () => {
    const b = box();
    const first = await setPanelGate("access", undefined, b.options);
    const db = new Database(join(b.dir, "panel.db"));
    db.query("INSERT INTO user (user_name, email, role, status) VALUES ('new', 'new@example.com', 'ROLE_USER', 1)").run();
    db.close();
    const second = await setPanelGate("access", (first as { review: { digest: string } }).review.digest, b.options);
    expect("review" in second && second.review.lists[1]!.items).toContain("new@example.com");
    expect(readGateState(b.options).on).toBe(false);
  });

  test("a panel Nginx that refuses the rule undoes every earlier step, Cloudflare's included", async () => {
    const b = box();
    b.failing.add(`nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`);
    await expect(turnOn(b)).rejects.toThrow("Nginx validation failed");
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(panelVhost(b)).toBe(PANEL);
    expect(b.cf.originHosts.size).toBe(0);
    expect(b.cf.originCerts.size).toBe(0);
    expect(b.cf.accessApps.size).toBe(0);
    expect(b.cf.accessPolicies.size).toBe(0);
    expect(existsSync(certFile(b))).toBe(false);
    expect(readGateState(b.options)).toMatchObject({ on: false });
    expect(readGateState(b.options).leftover).toBeUndefined();
  });

  test("a rollback that cannot take Access's lines back out keeps the certificate they ask for, here and at Cloudflare, for repair", async () => {
    const b = box();
    await choose(b, "domain", TUNNEL);
    const run = b.options.run!;
    let sitesTests = 0;
    // The custom domain's vhost takes Access's lines, the panel's Nginx refuses its rule, then the sites' Nginx refuses any undo.
    b.options.run = (command, args) => args.join(" ") === "-t" && ++sitesTests > 1 ? { ok: false, stdout: "", stderr: "nginx refused" } : run(command, args);
    writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
    b.failing.add(`nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`);
    const failed = await refusal(choose(b, "access", null, HELD));
    expect(failed?.message).toContain(`kept, as that vhost may still ask for the certificate: Let's Encrypt bypass application, Let's Encrypt bypass policy, Access application, Access policy, origin pulls for the hostname, Cloudflare origin-pull certificate, origin-pull certificate files.`);
    expect(sitesVhost(b)).toBe(withSitesGate(CUSTOM_DOMAIN, HOST, certFile(b))!);
    expect(existsSync(certFile(b))).toBe(true);
    expect(b.cf.originCerts.size).toBe(1);
    expect(b.cf.accessApps.size).toBe(2);
    expect(readGateState(b.options)).toMatchObject({ on: true, level: "domain", route: "tunnel", leftover: true });
    // Once Nginx takes changes again, repair puts level 2 back, then deletes what it no longer asks for.
    b.options.run = run;
    b.failing.clear();
    expect(await repairPanelGate(b.options)).toBe(`Panel access put back: port 8443 loopback only, ${HOST} admits only this server; Panel access: Cloudflare Access's objects are deleted`);
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "tunnel")!);
    expect(existsSync(certFile(b))).toBe(false);
    expect(b.cf.originCerts.size + b.cf.accessApps.size + b.cf.accessPolicies.size).toBe(0);
    expect(readGateState(b.options).leftover).toBeUndefined();
  });

  test("a rollback that cannot put back the proxy's map keeps Access's check and all it asks for, never leaving the domain open", async () => {
    const b = box();
    await choose(b, "domain", PROXIED);
    writeFileSync(join(b.dir, "cf-ips"), "");
    writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
    b.failing.add(`nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`);
    const failed = await refusal(choose(b, "access", null, HELD));
    expect(failed?.message).toContain(`${HOST}'s vhost: Cloudflare's ranges in ${join(b.dir, "cf-ips")} are unusable: it lists no ranges; Panel access's Nginx rules were not changed; kept, as that vhost may still ask for the certificate: `);
    const gated = withSitesGate(CUSTOM_DOMAIN, HOST, certFile(b))!;
    expect(sitesVhost(b)).toBe(gated);
    expect(existsSync(certFile(b))).toBe(true);
    expect(b.cf.originCerts.size).toBe(1);
    expect(b.cf.accessApps.size).toBe(2);
    expect(readGateState(b.options)).toMatchObject({ on: true, level: "domain", route: "proxied", leftover: true });
    // While the list stays unusable, repair keeps all of it.
    b.failing.clear();
    await expect(repairPanelGate(b.options)).rejects.toThrow("Panel access's Nginx edits could not be put back");
    expect(sitesVhost(b)).toBe(gated);
    expect(existsSync(certFile(b))).toBe(true);
    expect(b.cf.accessApps.size).toBe(2);
    writeFileSync(join(b.dir, "cf-ips"), CF_IPS);
    expect(await repairPanelGate(b.options)).toBe(`Panel access put back: ${HOST} admits only Cloudflare; Panel access: Cloudflare Access's objects are deleted`);
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "proxied")!);
    expect(panelVhost(b)).toBe(withPanelGate(PANEL, HOST)!);
    expect(existsSync(certFile(b))).toBe(false);
    expect(b.cf.originCerts.size + b.cf.accessApps.size + b.cf.accessPolicies.size).toBe(0);
  });

  test("a certificate Cloudflare never deploys stops before Nginx is touched", async () => {
    const b = box();
    b.cf.deployPolls = 1000;
    await expect(turnOn(b)).rejects.toThrow("has not finished deploying");
    expect(b.commands).toEqual([]);
    expect(b.cf.originCerts.size).toBe(0);
    expect(b.cf.accessApps.size).toBe(0);
  });

  test("a failed rollback at Cloudflare is recorded, and repair finishes it", async () => {
    const b = box();
    b.failing.add("nginx -t");
    let deletes = 0;
    b.cf.failOn = (method, path) => method === "DELETE" && path.includes("/access/apps/") && deletes++ === 0;
    await expect(turnOn(b)).rejects.toThrow("Undoing it did not finish, so this is left: Let's Encrypt bypass application");
    expect(readGateState(b.options)).toMatchObject({ on: false, leftover: true });
    expect(b.cf.accessApps.size).toBe(1);
    expect(readGateState(b.options).appId).toBeUndefined();
    expect(await repairPanelGate(b.options)).toBe("Panel access: Cloudflare Access's objects are deleted");
    expect(b.cf.accessApps.size).toBe(0);
    expect(b.cf.accessPolicies.size).toBe(0);
    expect(b.cf.originCerts.size).toBe(0);
    expect(readGateState(b.options).leftover).toBeUndefined();
  });

  test("a policy whose application cannot be looked up is kept until it can", async () => {
    const b = box();
    await turnOn(b);
    const { appId: _, ...lost } = readGateState(b.options);
    writeFileSync(b.options.paths!.stateFile!, JSON.stringify({ ...lost, on: false, leftover: true }), { mode: 0o600 });
    writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
    b.cf.failOn = (method, path) => method === "GET" && path.includes("/access/apps");
    await repairPanelGate(b.options).catch(() => null);
    expect(readGateState(b.options)).toMatchObject({ policyId: lost.policyId, leftover: true });
    expect(b.cf.accessPolicies.has(lost.policyId)).toBe(true);
    b.cf.failOn = () => false;
    await repairPanelGate(b.options);
    expect(b.cf.accessApps.size + b.cf.accessPolicies.size).toBe(0);
    expect(readGateState(b.options).leftover).toBeUndefined();
  });
});

test("a run that stopped after the custom domain's edit is taken back out before its certificate is deleted", async () => {
  const b = box();
  await turnOn(b);
  const state = readGateState(b.options);
  writeFileSync(join(b.dir, "state", "panel-gate.json"), JSON.stringify({ ...state, on: false, leftover: true }), { mode: 0o600 });
  writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
  await repairPanelGate(b.options);
  expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
  expect(b.cf.originCerts.size).toBe(0);
});

describe("keeping it and turning it off", () => {
  test("repair puts back what CloudPanel rewrote and keeps the Access policy on the active panel users", async () => {
    const b = box();
    await turnOn(b);
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN);
    writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
    const db = new Database(join(b.dir, "panel.db"));
    db.exec("UPDATE user SET status = 0 WHERE user_name = 'site'");
    db.close();
    const line = await repairPanelGate(b.options);
    expect(line).toContain("Panel access put back: port 8443 loopback only, cp.example.com asks for Cloudflare's certificate");
    expect(line).toContain("Access policy follows the panel users");
    expect(hasSitesGate(sitesVhost(b), HOST, certFile(b))).toBe(true);
    expect(hasPanelGate(panelVhost(b), HOST)).toBe(true);
    const state = readGateState(b.options);
    expect((b.cf.accessPolicies.get(state.policyId!)!.include as unknown[]).length).toBe(2);
    expect(state.drift).toEqual([]);
  });

  test("drift: the Access app deleted, origin pulls off and the token's permissions gone", async () => {
    const b = box();
    await turnOn(b);
    const state = readGateState(b.options);
    b.cf.accessApps.delete(state.appId!);
    b.cf.originHosts.clear();
    await repairPanelGate(b.options);
    b.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)];
    await repairPanelGate(b.options);
    const view = await panelGateView(b.options);
    expect(view.on).toBe(true);
    expect(view.drift.join(" ")).toContain("Agency's token lacks SSL and Certificates: Edit");
    expect(panelGateCard(view)).toContain(`href="${view.editUrl}"`);
    expect(view.editUrl).toStartWith("https://dash.cloudflare.com/profile/api-tokens/");
    expect(view.checkedAt).not.toBeNull();
    writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
    expect((await panelGateView(b.options)).drift).toContain("Port 8443 answers more than loopback; the next repair puts the rule back.");
  });

  test("a permission added at Cloudflare counts as soon as the page is read again, there and in Setup", async () => {
    const b = box();
    await turnOn(b);
    const { policies } = b.cf.tokens.get(TOKEN)!;
    b.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)];
    await repairPanelGate(b.options);
    expect(panelGateActionNeeded(b.options)).toEqual([expect.stringContaining("Agency's token lacks")]);
    // Cloudflare not answering says nothing new.
    expect((await panelGateView({ ...b.options, fetch: async () => { throw new TypeError("fetch failed"); } })).editUrl).not.toBeNull();
    b.cf.tokens.get(TOKEN)!.policies = policies;
    expect(await panelGateView(b.options)).toMatchObject({ on: true, drift: [], editUrl: null });
    expect(panelGateActionNeeded(b.options)).toEqual([]);
    const calls = b.cf.calls.length;
    await panelGateView(b.options);
    expect(b.cf.calls.length).toBe(calls);
  });

  test("what else changed is found as soon as the missing permission is there, not at the next repair", async () => {
    const b = box();
    await turnOn(b);
    const { policies } = b.cf.tokens.get(TOKEN)!;
    b.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)];
    b.cf.accessApps.delete(readGateState(b.options).appId!);
    b.cf.originHosts.clear();
    await repairPanelGate(b.options);
    b.cf.tokens.get(TOKEN)!.policies = policies;
    const found = [
      expect.stringContaining("no longer presents the origin-pull certificate"),
      expect.stringContaining("so Cloudflare asks no one to sign in"),
    ];
    expect(await panelGateView(b.options)).toMatchObject({ drift: found, editUrl: null });
    expect(panelGateActionNeeded(b.options)).toEqual(found);
  });

  test("a token that cannot read its own permissions has the refused ones named too, each once and only while missing", async () => {
    const b = box();
    await turnOn(b);
    const own = "Agency's token lacks API Tokens: Read.";
    const pulls = expect.stringContaining("the token lacks SSL and Certificates: Edit");
    const access = expect.stringContaining("the token lacks Access: Apps and Policies: Edit");
    const options: GateOptions = { ...b.options, fetch: async (url, init) => /\/user\/tokens\/[a-f0-9]{32}$/.test(String(url))
      ? Response.json({ success: false, errors: [{ code: 9109, message: "Unauthorized to access requested resource" }] }, { status: 403 }) : b.cf.fetch(url, init) };
    b.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write"], ALL_ZONES)];
    await repairPanelGate(options);
    expect(panelGateActionNeeded(options)).toEqual([own, pulls, access]);
    b.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "SSL and Certificates Write"], ALL_ZONES)];
    expect((await panelGateView(options)).drift).toEqual([own, access]);
  });

  test("a page opened while Cloudflare stops answering part way keeps what was saved, for Setup too, until it answers", async () => {
    const b = box();
    await turnOn(b);
    const { policies } = b.cf.tokens.get(TOKEN)!;
    b.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)];
    await repairPanelGate(b.options);
    const saved = readGateState(b.options);
    b.cf.tokens.get(TOKEN)!.policies = policies;
    // Every request from the nth on fails, so each read in turn is the first without an answer.
    let failed = true;
    let most = 0;
    for (; failed; most++) {
      failed = false;
      let left = most;
      const fetch: typeof b.cf.fetch = async (...args) => {
        if (left-- > 0) return b.cf.fetch(...args);
        failed = true;
        throw new TypeError("fetch failed");
      };
      const view = await panelGateView({ ...b.options, fetch });
      if (failed) {
        expect(readGateState(b.options)).toEqual(saved);
        expect(view.editUrl).toBe(saved.lacking.editUrl);
      }
    }
    expect(most).toBeGreaterThan(6);
    expect(panelGateActionNeeded(b.options)).toEqual([]);
  });

  test("a page still asking about the token writes nothing over an Access turned off meanwhile", async () => {
    const b = box();
    await turnOn(b);
    const { policies } = b.cf.tokens.get(TOKEN)!;
    b.cf.tokens.get(TOKEN)!.policies = [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)];
    await repairPanelGate(b.options);
    b.cf.tokens.get(TOKEN)!.policies = policies;
    let off: Record<string, unknown> | null = null;
    const fetch: typeof b.cf.fetch = async (...args) => {
      if (!off) {
        off = {};
        await panelGateOffLocally(b.options);
        off = readGateState(b.options);
      }
      return b.cf.fetch(...args);
    };
    expect(await panelGateView({ ...b.options, fetch })).toMatchObject({ on: false });
    expect(readGateState(b.options)).toEqual(off!);
  });

  test("a second policy on the Access app is reported", async () => {
    const b = box();
    await turnOn(b);
    const app = b.cf.accessApps.get(readGateState(b.options).appId!)!;
    app.policies = [...app.policies as { id: string }[], { id: crypto.randomUUID() }];
    await repairPanelGate(b.options);
    expect(readGateState(b.options).drift).toEqual([expect.stringContaining("has another policy beside the one that lists the panel users")]);
  });

  test("an origin-pull certificate the hostname already has is never replaced", async () => {
    const b = box();
    const own = { hostname: HOST, cert_id: crypto.randomUUID(), enabled: true, status: "active", cert_status: "active", polls: 0 };
    b.cf.originHosts.set(`${b.zoneId}:${HOST}`, own);
    b.cf.originCerts.set(own.cert_id, { id: own.cert_id, zone: b.zoneId, certificate: "someone else's" } as never);
    await expect(turnOn(b)).rejects.toThrow("already has an origin-pull certificate of its own in Cloudflare");
    expect(b.cf.writes()).toEqual([]);
    expect([...b.cf.originHosts.values()]).toEqual([own]);

    // Nor does one Cloudflare is done with stand in the way.
    for (const over of [{ status: "pending_deletion" }, { cert_id: crypto.randomUUID() }]) {
      const gone = box();
      const cert = crypto.randomUUID();
      gone.cf.originCerts.set(cert, { id: cert, zone: gone.zoneId, certificate: "someone else's" } as never);
      const answer = { hostname: HOST, cert_id: cert, enabled: false, status: "active", cert_status: "active", ...over };
      const real = gone.options.fetch!;
      let reads = 0;
      gone.options.fetch = (async (input: never, init?: RequestInit) => {
        const url = String((input as Request).url ?? input);
        if ((init?.method ?? "GET") === "GET" && url.endsWith(`/hostnames/${HOST}`) && reads++ < 2) return Response.json({ success: true, errors: [], result: answer });
        return real(input, init!);
      }) as typeof real;
      expect((await turnOn(gone)).reply).toMatchObject({ notice: expect.stringContaining("is on") });
    }

    // One of ours, from a gate whose state was lost, is.
    const lost = box();
    await turnOn(lost);
    rmSync(lost.options.paths!.stateFile!);
    lost.cf.calls.length = 0;
    writeFileSync(join(lost.dir, "panel", "cloudpanel.conf"), PANEL);
    writeFileSync(join(lost.dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN);
    expect((await turnOn(lost)).reply).toMatchObject({ notice: expect.stringContaining("is on") });
  });

  test("the drift names a missing Access app and origin pulls that are off", async () => {
    const b = box();
    await turnOn(b);
    const state = readGateState(b.options);
    b.cf.accessApps.delete(state.appId!);
    b.cf.originHosts.clear();
    await repairPanelGate(b.options);
    const drift = readGateState(b.options).drift!.join(" ");
    expect(drift).toContain(`The Access application for ${HOST} is missing`);
    expect(drift).toContain("no longer presents the origin-pull certificate");
  });

  test("a moved custom domain is reported and its new vhost left alone", async () => {
    const b = box();
    await turnOn(b);
    writeFileSync(join(b.dir, "custom-domain"), "new.example.com\n");
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN.replaceAll(HOST, "new.example.com"));
    expect(keepPanelGateNginx(b.options)).toBeNull();
    expect(sitesVhost(b)).not.toContain("panel-gate");
    expect((await panelGateView(b.options)).drift[0]).toContain("now new.example.com");
  });

  test("off takes Nginx out first, then deletes what it made at Cloudflare", async () => {
    const b = box();
    await turnOn(b);
    b.commands.length = 0;
    const first = await setPanelGate("open", undefined, b.options);
    if (!("review" in first)) throw new Error("expected a review");
    expect(await setPanelGate("open", first.review.digest, b.options)).toEqual({ notice: "Panel access is Open." });
    expect(b.commands.map((command) => command[0] === "nginx" ? command.slice(0, 2).join(" ") : command.join(" "))).toEqual([
      "nginx -t", "systemctl reload clp-nginx", "nginx -t", "systemctl reload nginx",
    ]);
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(panelVhost(b)).toBe(PANEL);
    expect(b.cf.accessApps.size + b.cf.accessPolicies.size + b.cf.originCerts.size + b.cf.originHosts.size).toBe(0);
    // The one-time PIN login may serve other Access apps, so it stays.
    expect(b.cf.identityProviders.size).toBe(1);
    expect(existsSync(certFile(b))).toBe(false);
    expect(readGateState(b.options)).toMatchObject({ on: false });
  });

  test("the root command takes the gate off without Cloudflare, and repair cleans up after", async () => {
    const b = box();
    await turnOn(b);
    b.cf.tokens.get(TOKEN)!.status = "disabled";
    const before = b.cf.calls.length;
    const message = await panelGateOffLocally(b.options);
    expect(message).toContain(`Panel access is Open on this server: port 8443 answers any address again, and ${HOST} admits anyone again`);
    expect(message).toContain(`Cloudflare still has Cloudflare Access's Access applications, Access policies, origin-pull certificate for ${HOST}`);
    expect(message).toContain("clp-addons repair firewall");
    expect(message).toContain(`“CloudPanel ${HOST} (clp-addons panel gate)”`);
    expect(await panelGateOffLocally(b.options)).toStartWith("Panel access was already Open. Cloudflare still has");
    expect(b.cf.calls.length).toBe(before);
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(panelVhost(b)).toBe(PANEL);
    expect(readGateState(b.options)).toMatchObject({ on: false, leftover: true });
    b.cf.tokens.get(TOKEN)!.status = "active";
    await repairPanelGate(b.options);
    expect(b.cf.accessApps.size).toBe(0);
    expect(await panelGateOffLocally(b.options)).toBe("Panel access was already Open.");
  });

  test("disabling Firewall turns the gate off; enabling leaves it off; the clean-up verb empties Cloudflare", async () => {
    const b = box();
    await turnOn(b);
    expect(withdrawPanelGate(b.options)).toEqual({ left: true, problem: null });
    // The mark goes with Firewall, and comes back with it; the level stays Open.
    expect(sitesVhost(b)).toBe(CLOUDPANEL_DOMAIN);
    expect(panelVhost(b)).toBe(PANEL);
    expect(readGateState(b.options)).toMatchObject({ on: false, leftover: true });
    expect(keepPanelGateNginx(b.options)).toBe("Panel access put back: the custom domain's vhost as Open has it");
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(panelVhost(b)).toBe(PANEL);
    expect(await cleanUpPanelGate(b.options)).toEqual({ notice: "Cloudflare Access left nothing in Cloudflare." });
    expect(b.cf.accessApps.size + b.cf.accessPolicies.size + b.cf.originCerts.size + b.cf.originHosts.size).toBe(0);
    expect(readGateState(b.options).leftover).toBeUndefined();
  });
});

describe("a custom domain that moved or came later", () => {
  const NEW = "new.example.com";
  /** CloudPanel's custom domain, moved to `name`, as CloudPanel writes its vhost. */
  const moveTo = (b: Box, name: string, vhost = CLOUDPANEL_DOMAIN.replace(`server_name ${HOST};`, `server_name ${name};`)) => {
    writeFileSync(join(b.dir, "custom-domain"), `${name}\n`);
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), vhost);
    return vhost;
  };

  test("a name CloudPanel came to serve after it was chosen keeps its tunnel lock until step-up lowers it", async () => {
    const b = box();
    moveTo(b, "other.example.com");
    keepPanelGateNginx(b.options);
    await choose(b, "domain", TUNNEL);
    expect(readGateState(b.options)).toMatchObject({ domain: HOST, route: "tunnel", custom: false });
    moveTo(b, HOST, CLOUDPANEL_DOMAIN);
    keepPanelGateNginx(b.options);
    const locked = sitesVhost(b);
    expect(locked).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "tunnel")!);
    for (const seen of [PROXIED, DIRECT]) {
      expect((await refusal(setPanelGate("domain", undefined, { ...b.options, env: HELD }, seen)))?.data).toEqual({ stepUp: true });
    }
    expect(sitesVhost(b)).toBe(locked);
    await choose(b, "domain", PROXIED);
    expect(sitesVhost(b)).toBe(withDomainLock(CUSTOM_DOMAIN, HOST, "proxied")!);
  });

  test("a failed Cloudflare Access on a moved custom domain takes its lines back out of that vhost, so nothing stays asking for the certificate", async () => {
    const b = box();
    await choose(b, "domain", TUNNEL);
    b.cf.record("example.com", { type: "A", name: NEW, content: "203.0.113.10", proxied: true });
    const moved = moveTo(b, NEW);
    keepPanelGateNginx(b.options);
    const marked = sitesVhost(b);
    expect(marked).toBe(withHopMark(moved, KEY)!);
    b.failing.add(`nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`);
    expect((await refusal(choose(b, "access")))?.message).toEndWith("Everything it had done is undone.");
    expect(sitesVhost(b)).toBe(marked);
    expect(existsSync(certFile(b))).toBe(false);
    expect(b.cf.originCerts.size + b.cf.accessApps.size + b.cf.accessPolicies.size).toBe(0);
    expect(readGateState(b.options)).toMatchObject({ on: true, level: "domain", domain: HOST });
    expect(readGateState(b.options).leftover).toBeUndefined();
  });

  test("repair takes an earlier run's certificate check out of a vhost CloudPanel moved, then the certificate goes", async () => {
    const b = box();
    await choose(b, "domain", TUNNEL);
    const moved = moveTo(b, NEW);
    keepPanelGateNginx(b.options);
    mkdirSync(join(b.dir, "certs"), { recursive: true });
    writeFileSync(certFile(b), "certificate", { mode: 0o600 });
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), withSitesGate(withHopMark(moved, KEY)!, NEW, certFile(b))!);
    expect(await repairPanelGate(b.options)).toBe(`Panel access put back: ${NEW}'s vhost has none of Panel access's lines`);
    expect(sitesVhost(b)).toBe(withHopMark(moved, KEY)!);
    expect(existsSync(certFile(b))).toBe(false);
  });

  test("Cloudflare Access again after the custom domain moved clears what level 2 left from the new vhost, not the old name's rule", async () => {
    const b = box();
    await turnOn(b);
    b.cf.failOn = (method, path) => method === "DELETE" && path.includes("/access/apps/");
    await choose(b, "domain", TUNNEL);
    b.cf.failOn = null;
    expect(readGateState(b.options).leftover).toBe(true);
    b.cf.record("example.com", { type: "A", name: NEW, content: "203.0.113.10", proxied: true });
    const moved = moveTo(b, NEW);
    keepPanelGateNginx(b.options);
    const { reply } = await choose(b, "access");
    expect(reply).toMatchObject({ notice: `Cloudflare Access is on. CloudPanel answers only at https://${NEW}, after a Cloudflare Access sign-in.` });
    expect(sitesVhost(b)).toBe(withSitesGate(withHopMark(moved, KEY)!, NEW, certFile(b))!);
  });
});

describe("partial failures", () => {
  test("Open that cannot change the custom domain's vhost locks port 8443 again, as the state still has it", async () => {
    const b = box();
    await choose(b, "domain", PROXIED);
    b.failing.add("nginx -t");
    const failed = (await refusal(choose(b, "open")))?.message;
    expect(failed).toStartWith("Panel access could not be set to Open: Nginx validation failed");
    expect(failed).toEndWith("Port 8443 is locked again.");
    expect(panelVhost(b)).toBe(withPanelGate(PANEL, HOST)!);
    expect(readGateState(b.options)).toMatchObject({ on: true, level: "domain", route: "proxied" });
  });

  test("disabling Firewall records Open once 8443 answers, keeps the certificate the vhost asks for, and keeps Cloudflare presenting it", async () => {
    const b = box();
    await turnOn(b);
    b.failing.add("nginx -t");
    const withdrawn = withdrawPanelGate(b.options);
    expect(withdrawn.left).toBe(true);
    expect(withdrawn.problem).toStartWith("the custom domain's vhost: Nginx validation failed");
    expect(panelVhost(b)).toBe(PANEL);
    expect(readGateState(b.options)).toMatchObject({ on: false, leftover: true });
    expect(existsSync(certFile(b))).toBe(true);
    // The clean-up disabling runs deletes Access, but not the certificate the vhost still asks Cloudflare for.
    await expect(cleanUpPanelGate(b.options)).rejects.toThrow("origin pulls: kept, as the custom domain's vhost still asks for the certificate");
    expect(b.cf.accessApps.size + b.cf.accessPolicies.size).toBe(0);
    expect(b.cf.originCerts.size).toBe(1);
    expect(readGateState(b.options)).toMatchObject({ on: false, leftover: true });
  });

  test("8443 that cannot be opened leaves the level as it is, the custom domain's vhost and its certificate included", async () => {
    const b = box();
    await turnOn(b);
    const gated = withSitesGate(CUSTOM_DOMAIN, HOST, certFile(b))!;
    b.failing.add(`nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`);
    expect((await refusal(panelGateOffLocally(b.options)))?.message).toStartWith("Port 8443 could not be opened, so Panel access stays as it was: the panel's vhost: Nginx validation failed");
    expect(sitesVhost(b)).toBe(gated);
    expect(() => withdrawPanelGate(b.options)).toThrow("the panel's vhost: Nginx validation failed");
    // Disabling Firewall leaves no repair behind, so what guards 443 must stay.
    expect(sitesVhost(b)).toBe(gated);
    expect(readGateState(b.options)).toMatchObject({ on: true, hostname: HOST });
    expect(existsSync(certFile(b))).toBe(true);
    b.failing.clear();
    expect(panelGateActionNeeded(b.options)).toEqual([]);
  });

  test("a state that cannot be written keeps the certificate, so the level still recorded can be put back", async () => {
    const b = box();
    await turnOn(b);
    chmodSync(join(b.dir, "state"), 0o500);
    try {
      expect(await refusal(choose(b, "domain", TUNNEL))).not.toBeNull();
      expect(existsSync(certFile(b))).toBe(true);
      expect(await refusal(choose(b, "open"))).not.toBeNull();
      expect(existsSync(certFile(b))).toBe(true);
    } finally { chmodSync(join(b.dir, "state"), 0o700); }
    expect(readGateState(b.options)).toMatchObject({ on: true });
    expect(keepPanelGateNginx(b.options)).toContain(`${HOST} asks for Cloudflare's certificate`);
    expect(sitesVhost(b)).toBe(withSitesGate(CUSTOM_DOMAIN, HOST, certFile(b))!);
  });
});

describe("review fixes", () => {
  test("once its Cloudflare connection was replaced, another reaching the zone keeps Access in step and deletes it", async () => {
    const b = box();
    await turnOn(b);
    // It cannot make a sign-in method, which only turning Access on needs.
    const other = "cf-token-replacementaaaaaaaaaaaaaaaaaaaa";
    b.cf.token(other, { owner: "user", accounts: [b.account], policies: [policy(["DNS Write", "API Tokens Read", ...GATE_GROUPS.filter((group) => !group.includes("Identity"))], ALL_ZONES)] });
    writeFileSync(join(b.dir, "cloudflare", "secrets.json"), JSON.stringify({ version: 1, tokens: { renamed: other } }), { mode: 0o600 });
    writeFileSync(join(b.dir, "cloudflare", "connections.json"), JSON.stringify({ version: 1, connections: [{ id: "renamed", label: "Agency" }] }), { mode: 0o600 });
    await repairPanelGate(b.options);
    expect(readGateState(b.options)).toMatchObject({ drift: [], lacking: { text: expect.stringContaining("lacks Access: Organizations, Identity Providers, and Groups") } });
    const review = await setPanelGate("open", undefined, b.options);
    expect(await setPanelGate("open", "review" in review && review.review.digest, b.options)).toEqual({ notice: "Panel access is Open." });
    expect([b.cf.accessApps.size, b.cf.accessPolicies.size, b.cf.originCerts.size]).toEqual([0, 0, 0]);
  });

  test("an application whose id was never saved is found by its name, so its policy can go too", async () => {
    const b = box();
    await turnOn(b);
    await panelGateOffLocally(b.options);
    const { appId, ...state } = readGateState(b.options);
    writeFileSync(b.options.paths!.stateFile!, JSON.stringify(state), { mode: 0o600 });
    expect(b.cf.accessApps.has(appId)).toBe(true);
    await repairPanelGate(b.options);
    expect([b.cf.accessApps.size, b.cf.accessPolicies.size]).toEqual([0, 0]);
  });

  test("8443 a cut-off change left locked before any level was saved is opened again by repair", async () => {
    const b = box();
    applyPanelGate(true, HOST, b.options);
    expect(existsSync(b.options.paths!.stateFile!)).toBe(false);
    expect(await repairPanelGate(b.options)).toContain("port 8443 open");
    expect(panelVhost(b)).toBe(PANEL);
  });

  test("turning on again first deletes what an earlier gate left, or refuses while it cannot", async () => {
    const b = box();
    await turnOn(b);
    const old = readGateState(b.options);
    await panelGateOffLocally(b.options);
    // The review alone deletes nothing, so cancelling it leaves everything as it was.
    const writes = b.cf.writes().length;
    const review = await setPanelGate("access", undefined, b.options);
    expect("review" in review && changes(review.review)[0]).toBe(`Firewall first deletes what an earlier Cloudflare Access left in Cloudflare for ${HOST}.`);
    expect(b.cf.writes().length).toBe(writes);
    expect(b.cf.accessApps.has(old.appId)).toBe(true);

    b.cf.failOn = (method, path) => method === "DELETE" && path.includes("/access/apps/");
    await expect(turnOn(b)).rejects.toThrow("Cloudflare still has the Access application or origin-pull certificate of an earlier Cloudflare Access");
    expect(readGateState(b.options)).toMatchObject({ on: false, leftover: true, acmeAppId: old.acmeAppId });
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);

    // The connection that made them was replaced by another reaching the same zone.
    writeFileSync(join(b.dir, "cloudflare", "secrets.json"), JSON.stringify({ version: 1, tokens: { renamed: TOKEN } }), { mode: 0o600 });
    writeFileSync(join(b.dir, "cloudflare", "connections.json"), JSON.stringify({ version: 1, connections: [{ id: "renamed", label: "Agency" }] }), { mode: 0o600 });
    const { reply } = await turnOn(b);
    expect(reply).toMatchObject({ notice: expect.stringContaining("Cloudflare Access is on") });
    expect(b.cf.accessApps.has(old.appId)).toBe(false);
    expect(b.cf.originCerts.has(old.certId)).toBe(false);
    expect([...b.cf.originCerts.keys()]).toEqual([readGateState(b.options).certId]);
  });

  test("a repair whose Nginx step fails still syncs the Access policy and records the failure", async () => {
    const b = box();
    await turnOn(b);
    writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
    b.failing.add(`nginx -t -c ${join(b.dir, "panel", "nginx.conf")}`);
    const db = new Database(join(b.dir, "panel.db"));
    db.query("INSERT INTO user (user_name, email, role, status) VALUES ('new', 'new@example.com', 'ROLE_ADMIN', 1)").run();
    db.close();
    await expect(repairPanelGate(b.options)).rejects.toThrow("Nginx edits could not be put back");
    const state = readGateState(b.options);
    expect(state.drift[0]).toContain("Panel access's Nginx edits could not be put back");
    expect(JSON.stringify(b.cf.accessPolicies.get(state.policyId)!.include)).toContain("new@example.com");
  });

  test("Cloudflare is asked without a lock repair needs, and an answer about a gate changed meanwhile is dropped", async () => {
    const b = box();
    await turnOn(b);
    const calls = b.cf.calls.length;
    repairNginx(b.options);
    expect(b.cf.calls.length).toBe(calls);

    let asked = 0;
    b.cf.failOn = () => {
      asked++;
      withFileLockSync(join(b.options.paths!.operationLockDir!, "operation.lock"), 0, "operation lock held", () => {});
      withFileLockSync(b.options.paths!.lockFile!, 0, "gate lock held", () => {});
      return false;
    };
    await syncPanelGate(b.options);
    expect(asked).toBeGreaterThan(0);
    expect(readGateState(b.options).drift).toEqual([]);

    b.cf.accessApps.clear();
    b.cf.failOn = () => { if (readGateState(b.options).on) withdrawPanelGate(b.options); return false; };
    expect(await syncPanelGate(b.options)).toBeNull();
    const state = readGateState(b.options);
    expect(state).toMatchObject({ on: false, leftover: true });
    expect(state.drift).toBeUndefined();
  });

  test("Cloudflare not answering ends the cleanup of a gate turned off before it takes a lock, and part way at its first unanswered call", async () => {
    const b = box();
    await turnOn(b);
    withdrawPanelGate(b.options);
    const api = b.options.fetch!;
    let unanswered = 0;
    let from = 0;
    const slow = (at: number) => {
      unanswered = 0;
      from = at;
      let calls = 0;
      b.options.fetch = async (url, init) => {
        if (calls++ < from) return api(url, init);
        unanswered++;
        if (!from) withFileLockSync(b.options.paths!.lockFile!, 0, "gate lock held", () => {});
        throw new Error("connection timed out");
      };
    };
    for (const at of [0, 1]) {
      slow(at);
      await expect(syncPanelGate(b.options)).rejects.toThrow("Panel access: Cloudflare still has some of Cloudflare Access");
      expect(unanswered).toBe(1);
      expect(readGateState(b.options)).toMatchObject({ on: false, leftover: true });
    }
    // Nor when the connection it was made with is gone, so another has to be found first.
    writeFileSync(b.options.paths!.stateFile!, JSON.stringify({ ...readGateState(b.options), connectionId: "gone" }), { mode: 0o600 });
    slow(0);
    await expect(syncPanelGate(b.options)).rejects.toThrow("the request failed; check the address and the network");
    expect(unanswered).toBe(1);
    b.options.fetch = api;
    expect(await syncPanelGate(b.options)).toBe("Panel access: Cloudflare Access's objects are deleted");
  });

  test("a certificate upload and an app create whose replies were lost are still undone", async () => {
    const b = box();
    b.cf.loseReplyOn = (method, path) => method === "POST" && path.endsWith("/hostnames/certificates");
    await expect(turnOn(b)).rejects.toThrow();
    expect(b.cf.originCerts.size).toBe(0);
    expect(readGateState(b.options).leftover).toBeUndefined();

    b.cf.loseReplyOn = (method, path) => method === "POST" && path.endsWith("/access/apps");
    await expect(turnOn(b)).rejects.toThrow();
    expect(b.cf.accessApps.size).toBe(0);
    expect(b.cf.accessPolicies.size).toBe(0);
    expect(b.cf.originCerts.size).toBe(0);
    expect(b.cf.originHosts.size).toBe(0);
  });

  test("waiting for the deployment asks again after a 5xx, and ends on the clock", async () => {
    const b = box();
    let polls = 0;
    b.cf.failOn = (method, path) => method === "GET" && path.endsWith(`/hostnames/${HOST}`) && polls++ === 2;
    expect((await turnOn(b)).reply).toMatchObject({ notice: expect.stringContaining("is on") });

    const slow = box();
    slow.cf.deployPolls = 1000;
    let clock = 0;
    slow.options.now = () => clock;
    slow.options.sleep = async () => { clock += 60_000; };
    await expect(turnOn(slow)).rejects.toThrow("has not finished deploying");
    expect(slow.cf.calls.filter((call) => call.path.endsWith(`/hostnames/${HOST}`) && call.method === "GET").length).toBeLessThanOrEqual(7);
  });

  test("the turn-off review names no hostname it does not know, and does not promise the deletions", async () => {
    const b = box();
    await turnOn(b);
    const state = readGateState(b.options);
    delete state.hostname;
    writeFileSync(join(b.dir, "state", "panel-gate.json"), JSON.stringify(state), { mode: 0o600 });
    const reply = await setPanelGate("open", undefined, b.options);
    if (!("review" in reply)) throw new Error("expected a review");
    expect(JSON.stringify(reply.review)).not.toContain("undefined");
    expect(changes(reply.review)).toEqual([
      "The server's IP on port 8443 answers again.",
      "Firewall deletes Cloudflare Access's applications and certificate from Cloudflare, and repair retries what fails.",
    ]);
  });

  test("the page's first draw of a gate that is off asks Cloudflare nothing", () => {
    const b = box();
    expect(panelGateSummary(b.options)).toMatchObject({ on: false, hostname: HOST, pending: true });
    expect(b.cf.calls).toEqual([]);
  });
});

test("Setup raises the gate's drift as Action needed, from local state alone, and clears it once repaired", async () => {
  const b = box();
  const gate = FIREWALL_ACTIONS.filter((action) => action.id === "panel-gate");
  const source = { core: [], addons: [{ name: "firewall", title: "Firewall", enabled: true, steps: [], actions: gate }] };
  expect(await actionItems(source, { gate: b.options })).toEqual([]);
  await turnOn(b);
  expect(await actionItems(source, { gate: b.options })).toEqual([]);

  writeFileSync(join(b.dir, "panel", "cloudpanel.conf"), PANEL);
  const calls = b.cf.calls.length;
  const items = await actionItems(source, { gate: b.options });
  expect(b.cf.calls.length).toBe(calls);
  expect(items).toEqual([{
    id: "panel-gate", title: "Panel access needs attention", href: "/addons/firewall/#panel-gate-card",
    reason: "Port 8443 answers more than loopback; the next repair puts the rule back.", addon: { name: "firewall", title: "Firewall" },
  }]);

  await repairPanelGate(b.options);
  expect(await actionItems(source, { gate: b.options })).toEqual([]);
});

describe("final review fixes", () => {
  test("Let's Encrypt's path gets its own Bypass application, which off deletes and repair checks", async () => {
    const b = box();
    await turnOn(b);
    const state = readGateState(b.options);
    expect(b.cf.accessApps.get(state.acmeAppId)).toMatchObject({
      domain: `${HOST}/.well-known/acme-challenge`, type: "self_hosted", policies: [{ id: state.acmePolicyId, precedence: 1 }],
    });
    expect(b.cf.accessPolicies.get(state.acmePolicyId)).toMatchObject({ decision: "bypass", include: [{ everyone: {} }] });

    b.cf.accessApps.delete(state.acmeAppId);
    await repairPanelGate(b.options);
    expect(readGateState(b.options).drift.join(" ")).toContain(`${HOST}'s certificate cannot renew`);

    const first = await setPanelGate("open", undefined, b.options);
    if (!("review" in first)) throw new Error("expected a review");
    await setPanelGate("open", first.review.digest, b.options);
    expect(b.cf.accessPolicies.size + b.cf.accessApps.size).toBe(0);
  });

  test("a moved custom domain is raised in Setup at once and its proxy is refused by the panel's Host check", async () => {
    const b = box();
    await turnOn(b);
    writeFileSync(join(b.dir, "custom-domain"), "new.example.com\n");
    const gate = FIREWALL_ACTIONS.filter((action) => action.id === "panel-gate");
    const items = await actionItems({ core: [], addons: [{ name: "firewall", title: "Firewall", enabled: true, steps: [], actions: gate }] }, { gate: b.options });
    expect(items[0]!.reason).toContain("new.example.com, which Panel access refuses");
    expect(panelVhost(b)).toContain('if ($host !~* "^(?:cp\\.example\\.com|');
    expect(panelVhost(b)).not.toContain("new\\.example\\.com");
  });

  test("a confirmed change waits for the platform's operation lock", async () => {
    const b = box();
    const { acquireFileLock } = await import("../lib/file-lock");
    const held = await acquireFileLock(join(b.dir, "locks", "operation.lock"), 5, () => "busy");
    const first = await setPanelGate("access", undefined, b.options);
    if (!("review" in first)) throw new Error("expected a review");
    let done = false;
    const pending = setPanelGate("access", first.review.digest, b.options).then(() => { done = true; });
    await Bun.sleep(300);
    expect(done).toBe(false);
    held.release();
    await pending;
    expect(readGateState(b.options).on).toBe(true);
  });

  test("accepts an unobstructed proxied wildcard and refuses an unproxied or RFC 4592 blocked wildcard", async () => {
    const b = box();
    b.cf.records.set(b.zoneId, []);
    b.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    expect((await panelGateView(b.options)).problems).toEqual([]);
    expect((await turnOn(b)).reply).toMatchObject({ notice: expect.stringContaining("Cloudflare Access is on") });

    const unproxied = box();
    unproxied.cf.records.set(unproxied.zoneId, []);
    unproxied.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: false });
    expect((await panelGateView(unproxied.options)).problems.join(" "))
      .toContain(`${HOST} is covered by *.example.com, which is not proxied through Cloudflare`);

    const blockedByTxt = box();
    blockedByTxt.cf.records.set(blockedByTxt.zoneId, []);
    blockedByTxt.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    blockedByTxt.cf.record("example.com", { type: "TXT", name: HOST, content: "verify=1" });
    expect((await panelGateView(blockedByTxt.options)).problems).toContain(`${HOST} has no A, AAAA or CNAME record in Cloudflare.`);

    const blockedByEnt = box();
    blockedByEnt.cf.records.set(blockedByEnt.zoneId, []);
    blockedByEnt.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    blockedByEnt.cf.record("example.com", { type: "TXT", name: `dkim._domainkey.${HOST}`, content: "v=DKIM1;p=abc" });
    expect((await panelGateView(blockedByEnt.options)).problems).toContain(`${HOST} has no A, AAAA or CNAME record in Cloudflare.`);

    const mixedProxy = box();
    mixedProxy.cf.records.set(mixedProxy.zoneId, []);
    mixedProxy.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    mixedProxy.cf.record("example.com", { type: "AAAA", name: "*.example.com", content: "2001:db8::10", proxied: false });
    expect((await panelGateView(mixedProxy.options)).problems.join(" "))
      .toContain(`${HOST} is covered by *.example.com, which is not proxied through Cloudflare`);

    // Intermediate-ancestor ENT and NS zone cut both block wildcard matching for a nested custom domain.
    const nestedHost = "a.b.example.com";
    const blockedAncestor = box();
    writeFileSync(join(blockedAncestor.dir, "custom-domain"), `${nestedHost}\n`);
    writeFileSync(join(blockedAncestor.dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN.replaceAll(HOST, nestedHost));
    blockedAncestor.cf.records.set(blockedAncestor.zoneId, []);
    blockedAncestor.cf.record("example.com", { type: "A", name: "*.example.com", content: "203.0.113.10", proxied: true });
    blockedAncestor.cf.record("example.com", { type: "TXT", name: "other.b.example.com", content: "x" });
    expect((await panelGateView(blockedAncestor.options)).problems).toContain(`${nestedHost} has no A, AAAA or CNAME record in Cloudflare.`);

    const nsCut = box();
    writeFileSync(join(nsCut.dir, "custom-domain"), `${nestedHost}\n`);
    writeFileSync(join(nsCut.dir, "sites", "custom-domain.conf"), CUSTOM_DOMAIN.replaceAll(HOST, nestedHost));
    nsCut.cf.records.set(nsCut.zoneId, []);
    nsCut.cf.record("example.com", { type: "NS", name: "b.example.com", content: "ns1.elsewhere.example" });
    nsCut.cf.record("example.com", { type: "A", name: "*.b.example.com", content: "203.0.113.10", proxied: true });
    expect((await panelGateView(nsCut.options)).problems).toContain(`${nestedHost} has no A, AAAA or CNAME record in Cloudflare.`);
  });

  test("prefers a later Cloudflare connection that holds the gate permissions when an earlier one for the same zone does not", async () => {
    const b = box();
    const dnsOnlyToken = "cf-dns-only-token-0123456789abcd";
    b.cf.token(dnsOnlyToken, {
      owner: "user",
      accounts: [b.account],
      policies: [policy(["DNS Write", "API Tokens Read"], { "com.cloudflare.api.account.zone.*": "*" })],
    });
    // Put the DNS-only connection first and the Panel-gate-capable connection second.
    writeFileSync(join(b.dir, "cloudflare", "connections.json"), JSON.stringify({
      version: 1,
      connections: [{ id: "cf-dnsonly", label: "DNS Only" }, { id: "cf-gate", label: "Gate" }],
    }), { mode: 0o600 });
    writeFileSync(join(b.dir, "cloudflare", "secrets.json"), JSON.stringify({
      version: 1,
      tokens: { "cf-dnsonly": dnsOnlyToken, "cf-gate": TOKEN },
    }), { mode: 0o600 });

    const view = await panelGateView(b.options);
    expect(view.problems).toEqual([]);
    const { reply } = await turnOn(b);
    expect(reply).toMatchObject({ notice: expect.stringContaining("Cloudflare Access is on") });
    expect(readGateState(b.options).connectionId).toBe("cf-gate");
  });
});

describe("Server access", () => {
  const HETZNER_TOKEN = "hz0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const SERVER = 166224552;
  const IPS = "allow 104.16.0.0/13;\nallow 2606:4700::/32;\ndeny all;\n";

  /** This box on Hetzner Cloud with the sites switch on and nothing of the operator's attached. */
  async function onHetzner(b: Box): Promise<{ fake: FakeHetzner; options: HetznerOptions }> {
    const dir = join(b.dir, "hetzner");
    mkdirSync(join(dir, "sites"), { recursive: true });
    writeFileSync(join(dir, "ips"), IPS, { mode: 0o644 });
    const db = new Database(join(dir, "panel.db"));
    db.exec("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT)");
    db.exec("CREATE TABLE firewall_rule (id INTEGER PRIMARY KEY, port_range TEXT, source TEXT)");
    for (const port of ["22", "80", "443", "8443"]) {
      for (const source of ["0.0.0.0/0", "::/0"]) db.query("INSERT INTO firewall_rule (port_range, source) VALUES (?, ?)").run(port, source);
    }
    db.close();
    const fake = new FakeHetzner(HETZNER_TOKEN);
    const options: HetznerOptions = {
      paths: {
        tokenFile: join(dir, "state", "hetzner-token.json"), syncFile: join(dir, "state", "hetzner.json"), lockFile: join(dir, "locks", "hetzner.lock"),
        ranges: join(dir, "ips"), panelDb: join(dir, "panel.db"), nginxSitesDir: join(dir, "sites"),
        customDomain: join(b.dir, "custom-domain"), customDomainVhost: join(b.dir, "sites", "custom-domain.conf"),
        protocolsFile: join(dir, "state", "protocols.json"), terminalConfig: join(dir, "terminal.conf"), vendor: join(dir, "sys_vendor"),
        rootUid: uid, panelUid: uid,
      },
      gate: b.options,
      fetch: fake.fetchAs(SERVER),
      sleep: async () => {},
      resolve: async () => ["104.16.1.1", "2606:4700::1"],
      run: (command) => command === "ss"
        ? { ok: true, stdout: `LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1003,fd=3))\n`, stderr: "" }
        : { ok: false, stdout: "", stderr: "" },
    };
    await connectHetzner({ token: HETZNER_TOKEN }, options);
    const first = await setHetznerSites(true, undefined, options);
    if (!("review" in first)) throw new Error("expected a review");
    await setHetznerSites(true, first.review.digest, options, first.review.typed);
    return { fake, options };
  }
  const attached = (fake: FakeHetzner) => fake.attachedTo(SERVER).map((firewall) => firewall.name).sort();

  const accessOf = (b: Box, hetzner: HetznerOptions) => ({
    gate: b.options, hetzner, protocols: { paths: { userRules: join(b.dir, "no-ufw"), user6Rules: join(b.dir, "no-ufw") } }, netcup: { paths: { tokenFile: join(b.dir, "hetzner", "state", "netcup-token.json"), syncFile: join(b.dir, "hetzner", "state", "netcup.json"), rootUid: uid } },
  });
  const failing = (fake: FakeHetzner): HetznerOptions["fetch"] => async (url, init) => url.startsWith("http://169.254.169.254/") ? fake.fetchAs(SERVER)(url, init)
    : new Response(JSON.stringify({ error: { code: "service_error", message: "try again later" } }), { status: 503 });

  let lastReview: GateReview | null = null;
  async function confirmed(enabled: boolean, b: Box, hetzner: HetznerOptions) {
    const options = accessOf(b, hetzner);
    const first = await switchPanelGate(enabled ? "access" : "open", undefined, options);
    if (!("review" in first)) throw new Error(`expected a review, got ${JSON.stringify(first)}`);
    lastReview = first.review;
    return switchPanelGate(enabled ? "access" : "open", first.review.digest, options);
  }

  test("the gate changes first and port 8443 at Hetzner follows it, either way", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    expect(attached(fake)).toEqual(["clp-addons-cloudflare-web", "clp-addons-open-panel", `clp-addons-rules-${SERVER}`]);
    const on = await confirmed(true, b, options);
    expect(changes(lastReview!)).toContain("Port 8443 closes at Hetzner too.");
    expect("notice" in on && on.notice).toBe(`Cloudflare Access is on. CloudPanel answers only at https://${HOST}, after a Cloudflare Access sign-in. Hetzner: clp-addons-open-panel taken off, so port 8443 follows Panel access.`);
    expect(attached(fake)).toEqual(["clp-addons-cloudflare-web", `clp-addons-rules-${SERVER}`]);
    const off = await confirmed(false, b, options);
    expect(changes(lastReview!)).toContain("Port 8443 at Hetzner answers anyone again, unless a rule of your own there decides who reaches it.");
    expect("notice" in off && off.notice).toBe("Panel access is Open. Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access.");
    expect(attached(fake)).toEqual(["clp-addons-cloudflare-web", "clp-addons-open-panel", `clp-addons-rules-${SERVER}`]);
  });

  test("Open leaves 8443 at Hetzner to a rule of the operator's own there, as its review says", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    await confirmed(true, b, options);
    fake.firewall("office", [{ direction: "in", protocol: "tcp", port: "8443", source_ips: ["198.51.100.0/24"] }], [SERVER]);
    await confirmed(false, b, options);
    expect(changes(lastReview!)).toContain("Port 8443 at Hetzner answers anyone again, unless a rule of your own there decides who reaches it.");
    expect(attached(fake)).toEqual(["clp-addons-cloudflare-web", `clp-addons-rules-${SERVER}`, "office"]);
  });

  test("port 8443 at Hetzner is closed at both locked levels and open at Open", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    const access = { ...accessOf(b, options), gate: { ...b.options, env: PASSED } };
    const pick = async (level: PanelLevel, seen: PanelSeen | null = null) => {
      const first = await switchPanelGate(level, undefined, access, seen);
      if (!("review" in first)) throw new Error(`expected a review, got ${JSON.stringify(first)}`);
      const reply = await switchPanelGate(level, first.review.digest, access, seen);
      return "notice" in reply ? reply.notice : "";
    };
    expect(attached(fake)).toContain("clp-addons-open-panel");
    expect(await pick("domain", TUNNEL)).toBe(`Only through its domain is on: through a Cloudflare Tunnel at ${HOST}. Hetzner: clp-addons-open-panel taken off, so port 8443 follows Panel access.`);
    expect(attached(fake)).toEqual(["clp-addons-cloudflare-web", `clp-addons-rules-${SERVER}`]);
    expect(await pick("access")).toStartWith("Cloudflare Access is on.");
    expect(attached(fake)).toEqual(["clp-addons-cloudflare-web", `clp-addons-rules-${SERVER}`]);
    expect(await pick("domain", PROXIED)).toBe(`Only through its domain is on: through Cloudflare's proxy at ${HOST}.`);
    expect(attached(fake)).toEqual(["clp-addons-cloudflare-web", `clp-addons-rules-${SERVER}`]);
    expect(await pick("open")).toBe("Panel access is Open. Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access.");
    expect(attached(fake)).toEqual(["clp-addons-cloudflare-web", "clp-addons-open-panel", `clp-addons-rules-${SERVER}`]);
  });

  test("Hetzner failing leaves the gate changed, says so, and leaves 8443 to repair", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    await confirmed(true, b, options);
    options.fetch = failing(fake);
    const off = await confirmed(false, b, options);
    expect("notice" in off && off.notice).toStartWith("Panel access is Open. Port 8443 at Hetzner does not follow it yet: Could not read this server's firewalls");
    expect("notice" in off && off.notice).toEndWith("; repair tries again.");
    expect(readGateState(b.options).on).toBe(false);
    expect(panelVhost(b)).toBe(PANEL);
    expect(attached(fake)).toEqual(["clp-addons-cloudflare-web", `clp-addons-rules-${SERVER}`]);
  });

  test("disabling Firewall opens 8443 at Hetzner first, then empties Cloudflare", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    const access = accessOf(b, options);
    await confirmed(true, b, options);
    expect(gateClosedAtProvider(access)).toBe(true);
    expect(withdrawPanelGate(b.options)).toEqual({ left: true, problem: null });
    expect(await cleanUpServerAccess(access)).toEqual({
      notice: "Cloudflare Access left nothing in Cloudflare. Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access.",
    });
    expect(attached(fake)).toContain("clp-addons-open-panel");
    expect(b.cf.accessApps.size + b.cf.accessPolicies.size + b.cf.originCerts.size).toBe(0);
    expect(gateClosedAtProvider(access)).toBe(false);
  });

  test("disabling Firewall after Hetzner missed the gate turning off still opens 8443, and a failure there says so without promising a repair", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    const access = accessOf(b, options);
    await confirmed(true, b, options);
    const api = options.fetch;
    options.fetch = failing(fake);
    await confirmed(false, b, options);
    expect(withdrawPanelGate(b.options)).toEqual({ left: false, problem: null });
    expect(gateClosedAtProvider(access)).toBe(true);
    const failure = await cleanUpServerAccess(access).then(() => "", (error: Error) => error.message);
    expect(failure).toStartWith("Port 8443 at Hetzner may still be closed: Could not read this server's firewalls");
    expect(failure).toEndWith("; open it there, or enable Firewall again to retry.");
    expect(failure).not.toContain("repair");
    options.fetch = api;
    expect(await cleanUpServerAccess(access)).toEqual({
      notice: "Cloudflare Access left nothing in Cloudflare. Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access.",
    });
    expect(gateClosedAtProvider(access)).toBe(false);
  });

  test("a gate change holds the operation lock and the gate's until 8443 at Hetzner followed it", async () => {
    const b = box();
    const { options } = await onHetzner(b);
    const api = options.fetch!;
    const busy: string[] = [];
    options.fetch = async (url, init) => {
      if (init?.method === "POST" && url.includes("remove_from_resources")) {
        for (const lock of ["operation.lock", "panel-gate.lock"]) {
          const got = await acquireFileLock(join(b.dir, "locks", lock), 0, () => "busy").catch(() => null);
          if (got) got.release(); else busy.push(lock);
        }
      }
      return api(url, init);
    };
    await confirmed(true, b, options);
    expect(busy).toEqual(["operation.lock", "panel-gate.lock"]);
  });

  test("a confirmed sites switch waits for a gate change, so 8443 is planned from the gate as it stays", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    const held = await acquireFileLock(join(b.dir, "locks", "panel-gate.lock"), 5, () => "busy");
    const first = await setHetznerSites(false, undefined, options);
    if (!("review" in first)) throw new Error("expected a review");
    let done = false;
    const pending = setHetznerSites(false, first.review.digest, options, first.review.typed).then(() => { done = true; });
    await Bun.sleep(300);
    expect(done).toBe(false);
    held.release();
    await pending;
    expect(attached(fake)).toEqual([]);
  });

  test("disabling Firewall's clean-up changes nothing at Hetzner while the gate is on", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    const access = accessOf(b, options);
    const api = options.fetch;
    options.fetch = failing(fake);
    await confirmed(true, b, options);
    options.fetch = api;
    expect(attached(fake)).toContain("clp-addons-open-panel");
    const failure = await cleanUpServerAccess(access).then(() => "", (error: Error) => error.message);
    expect(failure).toBe("Panel access is not Open; set it to Open first");
    expect(attached(fake)).toContain("clp-addons-open-panel");
  });

  test("the root command opens 8443 here and at Hetzner even when the custom domain's vhost cannot be changed, and keeps the certificate it asks for", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    await confirmed(true, b, options);
    b.failing.add("nginx -t");
    const said: string[] = [];
    const plain = spyOn(log, "plain").mockImplementation((line = "") => { said.push(line); });
    try { await runFirewallCommand(["panel-gate", "off"], accessOf(b, options)); } finally { plain.mockRestore(); }
    expect(said[0]).toStartWith("Panel access is Open on this server: port 8443 answers any address again. Its lines could not be taken out of the custom domain's vhost: Nginx validation failed");
    expect(said).toContain("Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access.");
    expect(panelVhost(b)).toBe(PANEL);
    expect(sitesVhost(b)).toBe(withSitesGate(CUSTOM_DOMAIN, HOST, certFile(b))!);
    expect(existsSync(certFile(b))).toBe(true);
    expect(readGateState(b.options)).toMatchObject({ on: false, leftover: true });
    expect(attached(fake)).toContain("clp-addons-open-panel");
    // Repair takes the lines out first, and only then the certificate and what Cloudflare has.
    await expect(syncPanelGate(b.options)).rejects.toThrow("are kept until repair takes that out");
    b.failing.clear();
    expect(await repairPanelGate(b.options)).toBe("Panel access put back: the custom domain's vhost as Open has it; Panel access: Cloudflare Access's objects are deleted");
    expect(sitesVhost(b)).toBe(CUSTOM_DOMAIN);
    expect(existsSync(certFile(b))).toBe(false);
  });

  test("the root command takes the gate off and opens 8443 at Hetzner again", async () => {
    const b = box();
    const { fake, options } = await onHetzner(b);
    await confirmed(true, b, options);
    const said: string[] = [];
    const plain = spyOn(log, "plain").mockImplementation((line = "") => { said.push(line); });
    try { await runFirewallCommand(["panel-gate", "off"], accessOf(b, options)); } finally { plain.mockRestore(); }
    expect(said[0]).toStartWith("Panel access is Open on this server");
    expect(said.slice(1)).toEqual(["Hetzner: clp-addons-open-panel attached, so port 8443 follows Panel access."]);
    expect(readGateState(b.options).on).toBe(false);
    expect(attached(fake)).toContain("clp-addons-open-panel");
  });
});

describe("the page's script", () => {
  const source = readFileSync(join(import.meta.dir, "../addons/firewall/app/views.client.js"), "utf8");
  function harness(elements: Record<string, unknown>, post: (path: string) => Promise<unknown>) {
    const said: string[] = [];
    const client = new Function(
      "call", "busy", "notify", "clearNotice", "repaintView", "CLP_ROOT", "document", "setTimeout",
      `function paintFleetSelection() {}\nfunction siteRows() { return []; }\nfunction plural(n, w) { return n + ' ' + w; }\n${source}\nreturn { loadPanelGate, choosePanelAccess, setCloud };`,
    )(
      (path: string, init?: { method?: string }) => init?.method === "POST" ? post(path) : Promise.reject(new Error("Cloudflare could not be reached")),
      () => {},
      (message: string, kind: string) => said.push(`${kind}: ${message}`),
      () => {},
      () => {},
      { getElementById: (id: string) => elements[id] ?? null, querySelector: () => null },
      { readyState: "complete", addEventListener() {}, createElement: () => ({}) },
      (fn: () => void) => { queueMicrotask(fn); },
    ) as { loadPanelGate: () => Promise<void>; choosePanelAccess: (level: string) => Promise<void>; setCloud: (input: { checked: boolean }, provider: string) => Promise<void> };
    return { client, said };
  }

  test("a failed read says so on its own status, opens Other choices when it sits there, and leaves Only through its domain's notice", async () => {
    const domainNotice = { textContent: "This page came in through a Cloudflare Tunnel at panel.example.com instead." };
    const more = { open: false };
    const pending = { textContent: "Checking what it needs in Cloudflare…", closest: () => more };
    const card = {
      hasAttribute: (name: string) => name === "data-pending",
      querySelector: (selector: string) => selector === '[role="status"]' ? domainNotice : null,
      querySelectorAll: (selector: string) => selector === ".pa-pending" ? [pending] : [],
    };
    const { client } = harness({ "panel-gate-card": card }, () => Promise.resolve({}));
    await client.loadPanelGate();
    expect(pending.textContent).toBe("How the panel can be reached could not be read: Cloudflare could not be reached");
    expect(more.open).toBe(true);
    expect(domainNotice.textContent).toBe("This page came in through a Cloudflare Tunnel at panel.example.com instead.");
  });

  test("a provider's card is read once a minute, again after a change to it, and never painted from a read older than the change", async () => {
    const reads: ((value: unknown) => void)[] = [];
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    let pending: { textContent: string } | null = { textContent: "Reading Hetzner…" };
    const painted: string[] = [];
    const card = { id: "hetzner-card", querySelector: () => pending, replaceWith: (node: { text: string }) => { painted.push(node.text); pending = null; } };
    const client = new Function(
      "call", "CLP_ROOT", "document", "notify", "busy", "clearNotice", "repaintView",
      `function paintFleetSelection() {}\n${source}\nreturn { loadProvider, fwPost };`,
    )(
      (path: string, init?: { method?: string }) => init?.method === "POST" ? Promise.resolve({}) : new Promise((resolve) => { if (path === "/api/hetzner") reads.push(resolve); }),
      { getElementById: (id: string) => id === "hetzner-card" ? card : null },
      {
        readyState: "loading", addEventListener() {},
        createElement: () => { const node = { innerHTML: "", content: { get children() { return [{ id: "hetzner-card", text: node.innerHTML }]; } } }; return node; },
      },
      () => {}, () => {}, () => {}, () => {},
    ) as { loadProvider: (provider: string) => Promise<void>; fwPost: (path: string) => Promise<void> };

    const first = client.loadProvider("hetzner");
    await client.fwPost("/api/hetzner/switch");
    reads[0]!({ html: "before the change" });
    await Bun.sleep(0);
    expect(painted).toEqual([]);
    reads[1]!({ html: "after it" });
    await first;
    expect(painted).toEqual(["after it"]);

    pending = { textContent: "Reading Hetzner…" };
    await client.fwPost("/api/policy");
    await client.fwPost("/api/netcup/poll");
    await client.loadProvider("hetzner");
    expect(reads).toHaveLength(2);
    expect(painted).toEqual(["after it", "after it"]);

    pending = { textContent: "Reading Hetzner…" };
    now += 60_001;
    const expired = client.loadProvider("hetzner");
    expect(reads).toHaveLength(3);
    reads[2]!({ html: "a minute later" });
    await expired;
    expect(painted.at(-1)).toBe("a minute later");
    clock.mockRestore();
  });

  test("a provider's card that cannot be asked for says so on the card, above the sites and on the Sites tab", async () => {
    const pending = { textContent: "Reading Hetzner…" };
    const note = { hidden: false };
    const marks: string[] = [];
    const tab = { querySelector: () => null, insertBefore: (mark: { className: string }) => { marks.push(mark.className); } };
    const client = new Function(
      "call", "CLP_ROOT", "document",
      `function paintFleetSelection() {}\n${source}\nreturn { loadProvider };`,
    )(
      () => Promise.reject(new Error("the gateway did not answer")),
      { getElementById: (id: string) => id === "hetzner-card" ? { querySelector: () => pending } : note, querySelector: () => tab },
      { readyState: "loading", addEventListener() {}, createElement: () => ({ className: "", setAttribute() {} }) },
    ) as { loadProvider: (provider: string) => Promise<void> };
    await client.loadProvider("hetzner");
    expect(pending.textContent).toBe("Could not be read: the gateway did not answer");
    expect(note.hidden).toBe(true);
    expect(marks).toEqual(["section-dot tone-bad"]);
  });

  test("a second choice while one is being reviewed is refused, so one confirmation cannot carry both", async () => {
    let answer: (value: unknown) => void = () => {};
    const posts: string[] = [];
    const { client, said } = harness({}, (path) => {
      posts.push(path);
      return new Promise((resolve) => { answer = resolve; });
    });
    const first = client.choosePanelAccess("domain");
    await client.choosePanelAccess("open");
    expect(posts).toEqual(["/api/panel-gate"]);
    expect(said).toEqual(["warn: Another change is still being reviewed."]);
    answer({ data: { notice: "Only through its domain is already on." } });
    await first;
    void client.choosePanelAccess("open");
    await Bun.sleep(0);
    expect(posts).toEqual(["/api/panel-gate", "/api/panel-gate"]);
  });

  test("a provider change being reviewed holds Panel access's choices too, and the other way round, as they share one dialog", async () => {
    let answer: (value: unknown) => void = () => {};
    const posts: string[] = [];
    const { client, said } = harness({}, (path) => {
      posts.push(path);
      return new Promise((resolve) => { answer = resolve; });
    });
    const provider = client.setCloud({ checked: true }, "hetzner");
    await client.choosePanelAccess("domain");
    expect(posts).toEqual(["/api/hetzner/switch"]);
    answer({ data: { notice: "Sites through Cloudflare only is already on." } });
    await provider;
    const panel = client.choosePanelAccess("domain");
    await client.setCloud({ checked: false }, "netcup");
    expect(posts).toEqual(["/api/hetzner/switch", "/api/panel-gate"]);
    expect(said.filter((line) => line.includes("Another change"))).toEqual(["warn: Another change is still being reviewed.", "warn: Another change is still being reviewed."]);
    answer({ data: { notice: "Only through its domain is already on." } });
    await panel;
  });
});
