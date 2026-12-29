import { tokenTemplates } from "../lib/cloudflare/tokens";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  reconcileNewSites, runFirewallAction, transformVhost, type CloudflareActionPaths,
} from "../addons/firewall/action";
import { CLIENT_JS, dashboardView } from "../addons/firewall/app/views";
import type { CommandResult } from "../lib/command";
import { trustedVhost, withNginxTransaction } from "../lib/nginx-transaction";
import { stdio } from "../lib/stdio";
import { connectHetzner } from "../addons/firewall/hetzner";
import { FakeHetzner } from "./fixtures/hetzner-api";

const realUid = process.getuid?.() ?? 0;
const originalGetuid = process.getuid;

beforeEach(() => {
  Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });
});

afterEach(() => {
  Object.defineProperty(process, "getuid", { value: originalGetuid, configurable: true });
});

function vhost(user: string): string {
  return `server {
  listen 443 ssl;
  server_name example.test;
  access_log /home/${user}/logs/nginx/access.log main;
  error_log /home/${user}/logs/nginx/error.log;
  location / { try_files $uri =404; }
}
`;
}

function fixture(): { root: string; paths: CloudflareActionPaths; db: Database } {
  const root = mkdtempSync(join(tmpdir(), "cloudflare-ips-test-"));
  const nginxVhostDir = join(root, "vhosts");
  mkdirSync(nginxVhostDir);
  const panelDb = join(root, "panel.sqlite");
  const db = new Database(panelDb);
  db.exec(`CREATE TABLE site (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain_name TEXT UNIQUE NOT NULL,
    user TEXT NOT NULL,
    type TEXT NOT NULL,
    allow_traffic_from_cloudflare_only INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`);
  return {
    root,
    db,
    paths: {
      panelDb,
      nginxVhostDir,
      policyFile: join(root, "state", "policy.json"),
      lockFile: join(root, "locks", "cloudflare.lock"),
      nginx: "nginx-test",
      systemctl: "systemctl-test",
      vhostUid: realUid,
      stateUid: realUid,
    },
  };
}

function addSite(db: Database, paths: CloudflareActionPaths, domain: string, user: string, enabled = false): number {
  db.query("INSERT INTO site (domain_name, user, type, allow_traffic_from_cloudflare_only) VALUES (?, ?, 'php', ?);")
    .run(domain, user, enabled ? 1 : 0);
  const id = Number(db.query<{ id: number }, []>("SELECT last_insert_rowid() AS id;").get()!.id);
  const file = join(paths.nginxVhostDir, `${domain}.conf`);
  writeFileSync(file, transformVhost(vhost(user), user, enabled), { mode: 0o644 });
  chmodSync(file, 0o644);
  return id;
}

const successCommand = (): CommandResult => ({ ok: true, stdout: "", stderr: "", exitCode: 0 });

async function captureActionFailure(action: () => Promise<number>): Promise<{ code: number; stderr: string }> {
  let stderr = "";
  const originalWrite = stdio.err;
  stdio.err = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof stdio.err;
  try {
    return { code: await action(), stderr };
  } finally {
    stdio.err = originalWrite;
  }
}

const site = (domain: string, enabled: boolean) => ({ domain, enabled });
const visitorIp = { enabled: true, applied: true, problem: "" };
const protocols = { available: true, enabled: true, protocols: {}, udpPorts: [], closed: [] };
const hetzner = { state: "absent" as const };
const netcup = { state: "absent" as const };
const panelGate = { error: "not read" };
const cloudflareEdge = { connected: false, defaults: { ssl: "strict" as const, alwaysHttps: true, acmeFullSsl: true, webmailFullSsl: false, skipFirewallIps: [] }, approved: false, approvedAt: null, needsApproval: false, migrationNote: null, checkedAt: null, waitUntil: 0, unread: 0, zones: [], log: [] };
const cloudflare = {
  connections: [],
  templates: tokenTemplates(),
  tokenScopes: { page: [], connections: {} },
  serverIps: [],
};

test("dashboard puts the sites first, with the switch for new sites in their header", () => {
  const html = dashboardView({
    autoEnableNewSites: true,
    visitorIp,
    forgeable: false,
    sites: [site('"><script>alert(1)</script>.example.test', false), site("a.example.test", true), site("b.example.test", true)],
    protocols,
    hetzner,
    netcup,
    panelGate,
    cloudflareEdge,
    cloudflare,
  });
  expect(html).not.toContain("Enable all sites");
  expect(html).not.toContain("Disable all sites");
  expect(html).not.toContain("type-cell");
  expect(html).toContain('<h2>Cloudflare only <span class="hint">3</span></h2>');
  expect(html.indexOf('id="automatic-policy"')).toBeLessThan(html.indexOf("cloudflare-site-table"));
  expect(html).toContain('id="enable-selected" type="button" disabled data-needs-selection');
  expect(html).toContain('id="disable-selected" type="button" disabled data-needs-selection');
  expect(html).toContain('id="pick-start" type="button" onclick="setPicking(true)">Select</button>');
  expect(html).not.toContain("<script>alert(1)</script>");
  // Under six sites the table fits on a screen and needs no search.
  expect(html).not.toContain('id="fleet-find"');
  expect(dashboardView({ autoEnableNewSites: true, visitorIp, forgeable: false, sites: [], protocols, hetzner, netcup, panelGate, cloudflareEdge, cloudflare })).toContain("No sites found in CloudPanel.");
  expect(() => new Function(CLIENT_JS)).not.toThrow();
});

test("six sites bring a search and an Off only toggle", () => {
  const sites = ["a", "b", "c", "d", "e", "f"].map((name, index) => site(`${name}.example.test`, index % 2 === 0));
  const html = dashboardView({ autoEnableNewSites: false, visitorIp, forgeable: false, sites, protocols, hetzner, netcup, panelGate, cloudflareEdge, cloudflare });
  expect(html).toContain('id="fleet-find"');
  expect(html).toContain('<label class="cf-off-only" id="fleet-show"><input class="visually-hidden" type="checkbox" value="off" data-group="Status" onchange="pickFleetFilter()">Off only</label><span class="hint" id="fleet-summary"');
  expect(html).not.toContain("fleet-show-menu");
  expect(html).toContain('data-domain="b.example.test" data-enabled="false" data-show="off"');
  expect(html).toContain('data-domain="a.example.test" data-enabled="true" data-show="on"');
  expect(html).toContain('id="fleet-none" hidden');
  // The section's name and count are beside it, so the card repeats them only to a screen reader.
  expect(html).toContain('<h2 class="visually-hidden">Cloudflare only <span class="hint">6</span></h2>');
});

test("the page says when forged visitor IPs get past Cloudflare only", () => {
  const page = (forgeable: boolean) => dashboardView({ autoEnableNewSites: true, visitorIp, forgeable, sites: [site("a.example.test", true)], protocols, hetzner, netcup, panelGate, cloudflareEdge, cloudflare });
  expect(page(true)).toContain("/addons/system-tweaks/#tweak-blockForgedRealIp");
  expect(page(false)).not.toContain("blockForgedRealIp");
});

test("the switches name their column once: in the title, or over the column where the search took its place", () => {
  const page = (count: number) => dashboardView({ autoEnableNewSites: true, visitorIp, forgeable: false, sites: Array.from({ length: count }, (_, index) => site(`${index}.example.test`, true)), protocols, hetzner, netcup, panelGate, cloudflareEdge, cloudflare });
  expect(page(6)).toContain('<th scope="col" class="action-cell" data-sort="enabled">Cloudflare only</th>');
  expect(page(5)).not.toContain('data-sort="enabled">Cloudflare only</th>');
});

test("the Protocols card switches the protocols and names the UDP ports they open", () => {
  const view = (status: Parameters<typeof dashboardView>[0]["protocols"]) => dashboardView({ autoEnableNewSites: false, visitorIp, forgeable: false, sites: [], protocols: status, hetzner, netcup, panelGate, cloudflareEdge, cloudflare });
  const open = view({ available: true, enabled: true, protocols: { 5: "udp" }, udpPorts: ["53", "3478-3479"], closed: [] });
  expect(open).toContain(`CloudPanel's <a href="/admin/firewall">Firewall</a> page`);
  expect(open).toContain("UDP ports open: 53, 3478-3479.");
  expect(open).toMatch(/id="protocols-switch"[^>]* checked/);
  const off = view({ available: true, enabled: false, protocols: {}, udpPorts: ["53"], closed: [] });
  expect(off).not.toMatch(/id="protocols-switch"[^>]* checked/);
  expect(off).not.toContain("UDP ports open");
  expect(view({ available: false, enabled: true, protocols: {}, udpPorts: [], closed: [] })).toContain("ufw is not installed on this server.");
  expect(view({ error: "no" })).toContain("The protocols could not be read: no");
});

interface FakeElement {
  textContent: string;
  dataset: Record<string, string>;
  hidden: boolean;
  disabled: boolean;
  checked: boolean;
  indeterminate: boolean;
  closest?: (selector: string) => unknown;
}

interface FakeRow {
  dataset: { domain: string; enabled: string };
  hidden: boolean;
  attributes: Record<string, string>;
  setAttribute: (name: string, value: string) => void;
  querySelector: (selector: string) => FakeElement | null;
  getBoundingClientRect: () => { top: number };
  parts: { checkbox: FakeElement; toggle: FakeElement };
}

/**
 * Just enough DOM for the dashboard's own script: the rows it counts, the
 * controls it enables and the labels it repaints. Kept here rather than pulled
 * in as a browser environment because these tests are about the addon's rules,
 * not about rendering.
 */
function fakeDashboard(sites: { domain: string; enabled: boolean; selected?: boolean }[]) {
  const el = (over: Partial<FakeElement> = {}): FakeElement => ({
    textContent: "", dataset: {}, hidden: false, disabled: false, checked: false, indeterminate: false, ...over,
  });
  const byId: Record<string, FakeElement> = {
    "clp-content": el(),
    "select-all-btn": el({ textContent: "Select all" }),
    "enable-selected": el({ disabled: true }), "disable-selected": el({ disabled: true }),
  };
  const rows: FakeRow[] = sites.map((entry) => {
    const attributes: Record<string, string> = { "aria-selected": "false" };
    const parts = { checkbox: el({ checked: Boolean(entry.selected) }), toggle: el({ checked: entry.enabled }) };
    const row: FakeRow = {
      dataset: { domain: entry.domain, enabled: String(entry.enabled) },
      hidden: false,
      attributes,
      setAttribute: (name, value) => { attributes[name] = value; },
      querySelector: (selector) => ({ ".site-checkbox": parts.checkbox, ".site-switch": parts.toggle }[selector] ?? null),
      getBoundingClientRect: () => ({ top: 0 }),
      parts,
    };
    parts.checkbox.closest = parts.toggle.closest = (selector) => (selector === "tr[data-domain]" ? row : null);
    return row;
  });
  const document = {
    readyState: "complete",
    addEventListener() {},
    querySelector: () => null,
    getElementById: (id: string) => byId[id] ?? null,
    querySelectorAll: (selector: string) => {
      if (selector === "tr[data-domain]") return rows;
      if (selector === "[data-needs-selection]") return [byId["enable-selected"], byId["disable-selected"]];
      return [];
    },
  };
  return { document, rows, byId };
}

interface DashboardClient {
  setOne(input: unknown): Promise<void>;
  setSelectedSites(enabled: boolean): Promise<void>;
  paintFleetSelection(): void;
  toggleAllSites(): void;
  toggleSiteSelection(event: unknown, row: unknown): void;
}

function loadDashboard(
  dom: ReturnType<typeof fakeDashboard>,
  handlers: {
    call: (path: string, options?: unknown) => Promise<unknown>;
    confirmAction?: (options: { title?: string; text?: string; danger?: boolean }) => Promise<boolean>;
    notify?: (message: string, kind: string) => void;
    announce?: (message: string) => void;
    rowShown?: (domain: string) => boolean;
    busy?: (on: boolean) => void;
    repaintView?: (holder: unknown, html: string) => void;
  },
): DashboardClient {
  const factory = new Function(
    "CLP_ROOT", "document", "window", "plural", "call", "busy", "notify", "announce", "rowShown", "clearNotice", "confirmAction", "repaintView",
    `const CLP_MOUNT = CLP_ROOT;\n${CLIENT_JS}\nreturn { setOne, setSelectedSites, paintFleetSelection, toggleAllSites, toggleSiteSelection };`,
  ) as (...args: unknown[]) => DashboardClient;
  return factory(
    // BASE_CLIENT_JS supplies these; on this page, which never mounts in a
    // shadow root, its CLP_ROOT is the document.
    dom.document,
    dom.document,
    { scrollBy() {} },
    (count: number, word: string) => count + " " + word + (count === 1 ? "" : "s"),
    handlers.call,
    handlers.busy ?? (() => {}),
    handlers.notify ?? (() => {}),
    handlers.announce ?? (() => {}),
    handlers.rowShown ?? (() => true),
    () => {},
    handlers.confirmAction ?? (async () => true),
    handlers.repaintView ?? (() => {}),
  );
}

test("a failed per-site update reports inline and repaints from the server", async () => {
  const dom = fakeDashboard([{ domain: "retry.example.test", enabled: false }]);
  const messages: { message: string; kind: string }[] = [];
  const painted: string[] = [];
  const client = loadDashboard(dom, {
    // The write fails; the follow-up read still returns the server's page.
    call: async (path, options) => {
      if (options) throw new Error("request failed");
      return { ok: true, html: "server state" };
    },
    notify: (message, kind) => messages.push({ message, kind }),
    repaintView: (holder, html) => {
      expect(holder).toBe(dom.byId["clp-content"]);
      painted.push(html);
    },
  });

  const input = dom.rows[0]!.parts.toggle;
  input.checked = true;
  await client.setOne(input);

  expect(messages).toEqual([{ message: "Could not update the Cloudflare setting: request failed", kind: "error" }]);
  expect(painted).toEqual(["server state"]);
});

test("a change is not called done while the page could not be refreshed", async () => {
  const dom = fakeDashboard([
    { domain: "one.example.test", enabled: false, selected: true },
    { domain: "two.example.test", enabled: false, selected: true },
  ]);
  const messages: { message: string; kind: string }[] = [];
  const order: string[] = [];
  const client = loadDashboard(dom, {
    // The write lands; reading the new state back does not.
    call: async (path, options) => {
      if (options) { order.push("write"); return { ok: true }; }
      order.push("read");
      throw new Error("gateway unavailable");
    },
    busy: (on) => order.push(on ? "held" : "released"),
    notify: (message, kind) => messages.push({ message, kind }),
  });

  await client.setSelectedSites(true);

  // The controls stay held across the read, so a second click cannot start a
  // change whose reply arrives first and paints the older state over it.
  expect(order).toEqual(["held", "write", "read", "released"]);
  expect(messages).toEqual([{
    message: "2 sites now allow Cloudflare traffic only. The page may be out of date: gateway unavailable",
    kind: "warn",
  }]);
});

test("enabling the selection warns that sites not behind Cloudflare stop answering", async () => {
  const dom = fakeDashboard([
    { domain: "on.example.test", enabled: true, selected: true },
    { domain: "off.example.test", enabled: false, selected: true },
    { domain: "untouched.example.test", enabled: false },
  ]);
  let offered: { title?: string; text?: string; danger?: boolean; details?: unknown } = {};
  const requests: unknown[] = [];
  const client = loadDashboard(dom, {
    call: async (path, options) => {
      if (options) requests.push(JSON.parse((options as { body: string }).body));
      return { ok: true, html: "" };
    },
    confirmAction: async (options) => { offered = options; return true; },
  });

  await client.setSelectedSites(true);

  expect(offered.title).toBe("Allow only Cloudflare to reach 1 site?");
  expect(offered.text).toBe("A site not proxied through Cloudflare, or reached through a Cloudflare Tunnel, stops answering its visitors.");
  expect(offered.danger).toBe(true);
  expect(offered.details).toBeUndefined();
  expect(requests).toEqual([{ domains: ["on.example.test", "off.example.test"], enabled: true }]);
});

test("cancelling a selection change sends nothing", async () => {
  const dom = fakeDashboard([{ domain: "one.example.test", enabled: false, selected: true }]);
  let called = false;
  const client = loadDashboard(dom, {
    call: async () => { called = true; return { ok: true }; },
    confirmAction: async () => false,
  });

  await client.setSelectedSites(true);

  expect(called).toBe(false);
});

test("a selection with nothing to change asks for no confirmation and sends no request", async () => {
  const dom = fakeDashboard([{ domain: "one.example.test", enabled: true, selected: true }]);
  let confirmed = false;
  let called = false;
  const messages: string[] = [];
  const client = loadDashboard(dom, {
    call: async () => { called = true; return { ok: true }; },
    confirmAction: async () => { confirmed = true; return true; },
    notify: (message) => messages.push(message),
  });

  await client.setSelectedSites(true);

  expect(confirmed).toBe(false);
  expect(called).toBe(false);
  expect(messages).toEqual(["The selected sites are already on; nothing to change."]);
});

test("selection actions stay unavailable until sites are selected", () => {
  const dom = fakeDashboard([
    { domain: "a.example.test", enabled: true },
    { domain: "b.example.test", enabled: false, selected: true },
  ]);
  const client = loadDashboard(dom, { call: async () => ({ ok: true }) });

  client.paintFleetSelection();
  expect(dom.byId["enable-selected"]!.disabled).toBe(false);
  expect(dom.byId["select-all-btn"]!.textContent).toBe("Select all");

  dom.rows[1]!.parts.checkbox.checked = false;
  client.paintFleetSelection();
  expect(dom.byId["enable-selected"]!.disabled).toBe(true);
  expect(dom.byId["disable-selected"]!.disabled).toBe(true);
});

test("a row that is ticked by a click, as in the Cloudflare edge's zones, takes the mouse and the keyboard", () => {
  const dom = fakeDashboard([
    { domain: "one.example.test", enabled: true },
    { domain: "two.example.test", enabled: false },
  ]);
  const client = loadDashboard(dom, { call: async () => ({ ok: true }) });

  client.toggleSiteSelection({ type: "click", target: { closest: () => null } }, dom.rows[0]);
  expect(dom.rows[0]!.parts.checkbox.checked).toBe(true);
  expect(dom.rows[0]!.attributes["aria-selected"]).toBe("true");

  client.toggleSiteSelection({ type: "click", target: { closest: () => ({}) } }, dom.rows[0]);
  expect(dom.rows[0]!.parts.checkbox.checked).toBe(true);

  client.toggleAllSites();
  expect(dom.rows.every((row) => row.parts.checkbox.checked)).toBe(true);
  expect(dom.byId["select-all-btn"]!.textContent).toBe("Deselect all");

  let prevented = false;
  client.toggleSiteSelection({
    type: "keydown", key: " ", target: { closest: () => null }, preventDefault: () => { prevented = true; },
  }, dom.rows[1]);
  expect(prevented).toBe(true);
  expect(dom.rows[1]!.parts.checkbox.checked).toBe(false);
});

test("vhost transformation mirrors CloudPanel and is reversible", () => {
  const original = vhost("site-user");
  const enabled = transformVhost(original, "site-user", true);
  expect(enabled).toContain("access.log cloudflare;");
  expect(enabled).toContain("include /etc/nginx/cloudflare/ips;");
  expect(transformVhost(enabled, "site-user", false)).toBe(original);
});

test("bulk updates change every selected row and reload Nginx once", async () => {
  const f = fixture();
  const commands: string[] = [];
  try {
    addSite(f.db, f.paths, "one.example.test", "one");
    addSite(f.db, f.paths, "two.example.test", "two");
    f.db.close();
    const code = await runFirewallAction(["set", "--enabled", "yes"], {
      paths: f.paths,
      input: JSON.stringify({ domains: ["one.example.test", "two.example.test"] }),
      emitReply: false,
      run(command, args) {
        commands.push([command, ...args].join(" "));
        return successCommand();
      },
    });
    expect(code).toBe(0);
    const verify = new Database(f.paths.panelDb, { readonly: true });
    expect(verify.query<{ total: number }, []>("SELECT SUM(allow_traffic_from_cloudflare_only) AS total FROM site;").get()!.total).toBe(2);
    verify.close();
    expect(readFileSync(join(f.paths.nginxVhostDir, "one.example.test.conf"), "utf8")).toContain(CLOUDFLARE_MARKER);
    expect(readFileSync(join(f.paths.nginxVhostDir, "two.example.test.conf"), "utf8")).toContain(CLOUDFLARE_MARKER);
    expect(commands).toEqual(["nginx-test -t", "systemctl-test reload nginx"]);
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

const CLOUDFLARE_MARKER = "include /etc/nginx/cloudflare/ips;";

test("a change to the sites answers with the switch for new sites too, as their card is drawn from it alone", async () => {
  const f = fixture();
  const out = spyOn(stdio, "out").mockImplementation((() => true) as typeof stdio.out);
  try {
    addSite(f.db, f.paths, "one.example.test", "one");
    f.db.close();
    const act = async (argv: string[], input?: string) => {
      expect(await runFirewallAction(argv, { paths: f.paths, input, run: successCommand })).toBe(0);
      return JSON.parse(String(out.mock.calls.at(-1)![0])).data;
    };
    const change = () => act(["set", "--enabled", "yes"], JSON.stringify({ domains: ["one.example.test"] }));
    expect(await change()).toMatchObject({ changed: 1, autoEnableNewSites: false });
    await act(["policy", "--enabled", "yes"]);
    expect(await change()).toMatchObject({ autoEnableNewSites: true });
  } finally {
    out.mockRestore();
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("failed Nginx validation rolls the database and vhost back", async () => {
  const f = fixture();
  let checks = 0;
  try {
    addSite(f.db, f.paths, "rollback.example.test", "rollback");
    f.db.close();
    const original = readFileSync(join(f.paths.nginxVhostDir, "rollback.example.test.conf"), "utf8");
    const code = await runFirewallAction(["set", "--enabled", "yes"], {
      paths: f.paths,
      input: JSON.stringify({ domains: ["rollback.example.test"] }),
      emitReply: false,
      run(command) {
        if (command === "nginx-test" && checks++ === 0) return { ok: false, stdout: "", stderr: "bad config", exitCode: 1 };
        return successCommand();
      },
    });
    expect(code).toBe(1);
    const verify = new Database(f.paths.panelDb, { readonly: true });
    expect(verify.query<{ enabled: number }, []>("SELECT allow_traffic_from_cloudflare_only AS enabled FROM site;").get()!.enabled).toBe(0);
    verify.close();
    expect(readFileSync(join(f.paths.nginxVhostDir, "rollback.example.test.conf"), "utf8")).toBe(original);
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("vhost recovery completes before releasing the database lock to another addon", () => {
  const f = fixture();
  let second: Database | undefined;
  try {
    addSite(f.db, f.paths, "concurrent.example.test", "concurrent");
    const path = join(f.paths.nginxVhostDir, "concurrent.example.test.conf");
    second = new Database(f.paths.panelDb);
    const execute = f.db.exec.bind(f.db);
    f.db.exec = (sql, ...bindings) => {
      const result = execute(sql, ...bindings);
      if (sql === "ROLLBACK;") {
        // Its own reload lock, as root's default one is still held here: this is about the database's.
        withNginxTransaction(second!, { ...f.paths, reloadLock: join(f.root, "second-reload.lock") }, successCommand, (changes) => {
          const backup = trustedVhost(path, realUid);
          changes.push({ backup, content: transformVhost(backup.content, "concurrent", true) });
          second!.exec("UPDATE site SET allow_traffic_from_cloudflare_only = 1;");
        });
      }
      return result;
    };
    let checks = 0;
    expect(() => withNginxTransaction(f.db, f.paths, () => checks++ === 0
      ? { ok: false, stdout: "", stderr: "initial validation failed" } : successCommand(), (changes) => {
      const backup = trustedVhost(path, realUid);
      changes.push({ backup, content: `${backup.content}\n# failed WordPress change\n` });
    })).toThrow("initial validation failed");
    expect(second.query<{ enabled: number }, []>(
      "SELECT allow_traffic_from_cloudflare_only AS enabled FROM site;",
    ).get()!.enabled).toBe(1);
    const content = readFileSync(path, "utf8");
    expect(content).toContain("include /etc/nginx/cloudflare/ips;");
    expect(content).not.toContain("failed WordPress change");
  } finally {
    second?.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.serial("database rollback failures are reported with the original update error", async () => {
  const f = fixture();
  try {
    addSite(f.db, f.paths, "database-rollback.example.test", "database-rollback");
    f.db.exec(`CREATE TRIGGER force_transaction_rollback
      BEFORE UPDATE OF allow_traffic_from_cloudflare_only ON site
      BEGIN SELECT RAISE(ROLLBACK, 'forced update rollback'); END;`);
    f.db.close();

    const result = await captureActionFailure(() => runFirewallAction(["set", "--enabled", "yes"], {
      paths: f.paths,
      input: JSON.stringify({ domains: ["database-rollback.example.test"] }),
      emitReply: false,
      run: successCommand,
    }));

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("forced update rollback");
    expect(result.stderr).toContain("rollback failed: database transaction:");
    const verify = new Database(f.paths.panelDb, { readonly: true });
    expect(verify.query<{ enabled: number }, []>(
      "SELECT allow_traffic_from_cloudflare_only AS enabled FROM site;",
    ).get()!.enabled).toBe(0);
    verify.close();
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.serial("vhost and validation recovery failures are collected while every vhost is attempted", async () => {
  const f = fixture();
  let checks = 0;
  try {
    addSite(f.db, f.paths, "broken.example.test", "broken");
    addSite(f.db, f.paths, "restored.example.test", "restored");
    f.db.close();
    const broken = join(f.paths.nginxVhostDir, "broken.example.test.conf");
    const restored = join(f.paths.nginxVhostDir, "restored.example.test.conf");
    const restoredOriginal = readFileSync(restored, "utf8");

    const result = await captureActionFailure(() => runFirewallAction(["set", "--enabled", "yes"], {
      paths: f.paths,
      input: JSON.stringify({ domains: ["broken.example.test", "restored.example.test"] }),
      emitReply: false,
      run(command) {
        if (command !== "nginx-test") return successCommand();
        if (checks++ === 0) {
          rmSync(broken);
          mkdirSync(broken);
          return { ok: false, stdout: "", stderr: "initial config invalid", exitCode: 1 };
        }
        return { ok: false, stdout: "", stderr: "restored config invalid", exitCode: 1 };
      },
    }));

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Nginx validation failed: initial config invalid");
    expect(result.stderr).toContain("rollback failed: vhost");
    expect(result.stderr).toContain("broken.example.test.conf");
    expect(result.stderr).toContain("Nginx rollback validation failed: restored config invalid");
    expect(readFileSync(restored, "utf8")).toBe(restoredOriginal);
    const verify = new Database(f.paths.panelDb, { readonly: true });
    expect(verify.query<{ total: number }, []>(
      "SELECT SUM(allow_traffic_from_cloudflare_only) AS total FROM site;",
    ).get()!.total).toBe(0);
    verify.close();
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.serial("a failed rollback reload is reported after the original reload error", async () => {
  const f = fixture();
  let reloads = 0;
  try {
    addSite(f.db, f.paths, "reload-rollback.example.test", "reload-rollback");
    f.db.close();
    const original = readFileSync(join(f.paths.nginxVhostDir, "reload-rollback.example.test.conf"), "utf8");

    const result = await captureActionFailure(() => runFirewallAction(["set", "--enabled", "yes"], {
      paths: f.paths,
      input: JSON.stringify({ domains: ["reload-rollback.example.test"] }),
      emitReply: false,
      run(command) {
        if (command === "nginx-test") return successCommand();
        return reloads++ === 0
          ? { ok: false, stdout: "", stderr: "initial reload failed", exitCode: 1 }
          : { ok: false, stdout: "", stderr: "rollback reload failed", exitCode: 1 };
      },
    }));

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Nginx reload failed: initial reload failed");
    expect(result.stderr).toContain("rollback failed: Nginx rollback reload failed: rollback reload failed");
    expect(readFileSync(join(f.paths.nginxVhostDir, "reload-rollback.example.test.conf"), "utf8")).toBe(original);
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.serial("a refused site change leaves the policy as it was, and a policy that cannot be saved is reported", async () => {
  const f = fixture();
  try {
    addSite(f.db, f.paths, "policy.example.test", "policy", true);
    f.db.close();
    expect(await runFirewallAction(["policy", "--enabled", "yes"], { paths: f.paths, emitReply: false })).toBe(0);
    const before = readFileSync(f.paths.policyFile, "utf8");
    const off = (run: (command: string) => CommandResult) => captureActionFailure(() => runFirewallAction(["set", "--enabled", "no"], {
      paths: f.paths, input: JSON.stringify({ domains: ["policy.example.test"] }), emitReply: false, run,
    }));

    let checks = 0;
    const refused = await off((command) => command === "nginx-test" && checks++ === 0
      ? { ok: false, stdout: "", stderr: "site update invalid", exitCode: 1 } : successCommand());
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Nginx validation failed: site update invalid");
    expect(readFileSync(f.paths.policyFile, "utf8")).toBe(before);

    const unsaved = await off((command) => {
      if (command === "systemctl-test") {
        rmSync(f.paths.policyFile);
        mkdirSync(f.paths.policyFile);
      }
      return successCommand();
    });
    expect(unsaved.code).toBe(1);
    expect(unsaved.stderr).toContain("the sites were changed, but the new-site policy could not record it: ");
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a stored vhost with System Tweaks' log line changes with the rendered one, and CloudPanel's placeholder stays", async () => {
  const f = fixture();
  try {
    f.db.exec("ALTER TABLE site ADD COLUMN vhost_template TEXT;");
    addSite(f.db, f.paths, "managed.example.test", "managed");
    addSite(f.db, f.paths, "stock.example.test", "stock");
    const managed = vhost("managed").replaceAll("/home/managed/logs/nginx", "/var/log/clp-addons-nginx/managed");
    const stock = "server {\n  {{nginx_access_log}}\n}";
    f.db.query("UPDATE site SET vhost_template = ? WHERE domain_name = ?").run(managed, "managed.example.test");
    f.db.query("UPDATE site SET vhost_template = ? WHERE domain_name = ?").run(stock, "stock.example.test");
    f.db.close();
    writeFileSync(join(f.paths.nginxVhostDir, "managed.example.test.conf"), managed);
    const stored = () => {
      const db = new Database(f.paths.panelDb, { readonly: true });
      try { return db.query<{ body: string }, []>("SELECT vhost_template AS body FROM site ORDER BY domain_name").all().map((row) => row.body); }
      finally { db.close(); }
    };
    const set = (enabled: string) => runFirewallAction(["set", "--enabled", enabled], {
      paths: f.paths, input: JSON.stringify({ domains: ["managed.example.test", "stock.example.test"] }), emitReply: false, run: successCommand,
    });
    expect(await set("yes")).toBe(0);
    expect(stored()).toEqual([transformVhost(managed, "managed", true), stock]);
    expect(stored()[0]).toContain(`access.log cloudflare;\n  ${CLOUDFLARE_MARKER}`);
    expect(await set("yes")).toBe(0);
    expect(stored()[0]!.split(CLOUDFLARE_MARKER)).toHaveLength(2);
    expect(await set("no")).toBe(0);
    expect(stored()).toEqual([managed, stock]);
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("new sites are protected in one reload, and one at a time when Nginx refuses them together", async () => {
  const f = fixture();
  try {
    f.db.close();
    expect(await runFirewallAction(["policy", "--enabled", "yes"], { paths: f.paths, emitReply: false })).toBe(0);
    const add = (...names: string[]) => {
      const db = new Database(f.paths.panelDb);
      for (const name of names) addSite(db, f.paths, `${name}.example.test`, name);
      db.close();
    };
    const commands: string[] = [];
    add("one", "two", "three");
    expect(await reconcileNewSites(f.paths, (command, args) => { commands.push([command, ...args].join(" ")); return successCommand(); }))
      .toEqual({ discovered: 3, enabled: 3, failed: [] });
    expect(commands).toEqual(["nginx-test -t", "systemctl-test reload nginx"]);

    add("bad", "good");
    const result = await reconcileNewSites(f.paths, (command) =>
      command === "nginx-test" && readFileSync(join(f.paths.nginxVhostDir, "bad.example.test.conf"), "utf8").includes(CLOUDFLARE_MARKER)
        ? { ok: false, stdout: "", stderr: "bad vhost", exitCode: 1 } : successCommand());
    expect(result.enabled).toBe(1);
    expect(result.failed.map((failure) => failure.domain)).toEqual(["bad.example.test"]);
    expect(readFileSync(join(f.paths.nginxVhostDir, "good.example.test.conf"), "utf8")).toContain(CLOUDFLARE_MARKER);
    expect(readFileSync(join(f.paths.nginxVhostDir, "bad.example.test.conf"), "utf8")).not.toContain(CLOUDFLARE_MARKER);
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("switching a site repaints only the sites card from the change's own reply", async () => {
  const dom = fakeDashboard([{ domain: "one.example.test", enabled: false }]);
  const card = {} as (typeof dom.byId)[string];
  dom.byId["cf-sites-card"] = card;
  const paths: string[] = [];
  const painted: unknown[] = [];
  const toasts: string[] = [];
  const said: string[] = [];
  let visible = true;
  const client = loadDashboard(dom, {
    notify: (message) => toasts.push(message),
    announce: (message) => said.push(message),
    rowShown: () => visible,
    call: async (path, options) => {
      paths.push(`${options ? "POST" : "GET"} ${path}`);
      return { ok: true, data: { changed: 1 }, html: "card" };
    },
    repaintView: (holder, html) => painted.push([holder === card, html]),
  });
  const input = dom.rows[0]!.parts.toggle;
  input.checked = true;
  await client.setOne(input);
  expect(paths).toEqual(["POST /api/sites"]);
  expect(painted).toEqual([[true, "card"]]);
  // The switch shows it, so it is only read out.
  expect(toasts).toEqual([]);
  const done = `${dom.rows[0]!.dataset.domain} now allows Cloudflare traffic only.`;
  expect(said).toEqual([done]);
  // A filter hid the row, so nothing else says which site changed.
  visible = false;
  await client.setOne(input);
  expect([toasts, said]).toEqual([[done], [done]]);
});

test("automatic policy enables new site IDs and keeps hostname exceptions off", async () => {
  const f = fixture();
  try {
    addSite(f.db, f.paths, "exception.example.test", "exception");
    f.db.close();
    expect(await runFirewallAction(["policy", "--enabled", "yes"], {
      paths: f.paths, emitReply: false,
    })).toBe(0);
    expect(await runFirewallAction(["set", "--enabled", "no"], {
      paths: f.paths,
      input: JSON.stringify({ domains: ["exception.example.test"] }),
      emitReply: false,
      run: successCommand,
    })).toBe(0);

    const changed = new Database(f.paths.panelDb);
    changed.query("DELETE FROM site WHERE domain_name = ?;").run("exception.example.test");
    addSite(changed, f.paths, "exception.example.test", "exception-new");
    addSite(changed, f.paths, "new.example.test", "new-site");
    changed.close();

    const result = await reconcileNewSites(f.paths, successCommand);
    expect(result).toEqual({ discovered: 2, enabled: 1, failed: [] });
    const verify = new Database(f.paths.panelDb, { readonly: true });
    const rows = verify.query<{ domain: string; enabled: number }, []>(
      "SELECT domain_name AS domain, allow_traffic_from_cloudflare_only AS enabled FROM site ORDER BY domain_name;",
    ).all();
    verify.close();
    expect(rows).toEqual([
      { domain: "exception.example.test", enabled: 0 },
      { domain: "new.example.test", enabled: 1 },
    ]);
    expect(readFileSync(join(f.paths.nginxVhostDir, "exception.example.test.conf"), "utf8")).not.toContain(CLOUDFLARE_MARKER);
    expect(readFileSync(join(f.paths.nginxVhostDir, "new.example.test.conf"), "utf8")).toContain(CLOUDFLARE_MARKER);
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a hand-edited vhost is skipped by name while the other new sites are protected and recorded", async () => {
  const f = fixture();
  try {
    f.db.close();
    expect(await runFirewallAction(["policy", "--enabled", "yes"], { paths: f.paths, emitReply: false })).toBe(0);

    const changed = new Database(f.paths.panelDb);
    const editedId = addSite(changed, f.paths, "edited.example.test", "edited");
    const freshId = addSite(changed, f.paths, "fresh.example.test", "fresh");
    changed.close();
    const edited = join(f.paths.nginxVhostDir, "edited.example.test.conf");
    writeFileSync(edited, readFileSync(edited, "utf8").replace(/^\s*access_log.*$/m, "  access_log off;"));

    const first = await reconcileNewSites(f.paths, successCommand);
    expect(first.enabled).toBe(1);
    expect(first.failed).toHaveLength(1);
    expect(first.failed[0]!.domain).toBe("edited.example.test");
    expect(first.failed[0]!.error).toStartWith("edited.example.test: ");
    expect(readFileSync(join(f.paths.nginxVhostDir, "fresh.example.test.conf"), "utf8")).toContain(CLOUDFLARE_MARKER);
    const known = (JSON.parse(readFileSync(f.paths.policyFile, "utf8")) as { knownSiteIds: number[] }).knownSiteIds;
    expect(known).toContain(freshId);
    expect(known).not.toContain(editedId);

    // Once the vhost is fixed, the next pass protects the site it skipped.
    writeFileSync(edited, transformVhost(vhost("edited"), "edited", false));
    const second = await reconcileNewSites(f.paths, successCommand);
    expect(second).toEqual({ discovered: 1, enabled: 1, failed: [] });
    expect(readFileSync(edited, "utf8")).toContain(CLOUDFLARE_MARKER);
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a pass with no new site leaves the policy file alone", async () => {
  const f = fixture();
  try {
    addSite(f.db, f.paths, "one.example.test", "one");
    f.db.close();
    expect(await runFirewallAction(["policy", "--enabled", "yes"], { paths: f.paths, emitReply: false })).toBe(0);
    const before = statSync(f.paths.policyFile).mtimeMs;
    await Bun.sleep(20);
    expect(await reconcileNewSites(f.paths, successCommand)).toEqual({ discovered: 0, enabled: 0, failed: [] });
    expect(statSync(f.paths.policyFile).mtimeMs).toBe(before);
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.serial("the page's state asks a connected provider nothing, and its own action reads the card", async () => {
  const f = fixture();
  try {
    addSite(f.db, f.paths, "shop.example.test", "shop", true);
    const fake = new FakeHetzner("hz0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ");
    const state = (name: string) => join(f.root, name);
    const provider = { rootUid: realUid, vendor: state("no-vendor"), panelDb: f.paths.panelDb, ranges: state("no-ranges") };
    const hetzner = {
      paths: { ...provider, tokenFile: state("hetzner-token.json"), syncFile: state("hetzner.json"), lockFile: state("hetzner.lock") },
      fetch: fake.fetchAs(166224552),
    };
    await connectHetzner({ token: "hz0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ" }, hetzner);
    const netcup = { paths: { ...provider, tokenFile: state("netcup-token.json"), syncFile: state("netcup.json"), lockFile: state("netcup.lock") } };
    const read = async (verb: string) => {
      const out = spyOn(stdio, "out").mockImplementation((() => true) as typeof stdio.out);
      try {
        await runFirewallAction([verb], { paths: f.paths, hetzner, netcup });
        return JSON.parse(String(out.mock.calls[0]![0])).data;
      } finally { out.mockRestore(); }
    };
    const asked = fake.calls.length;
    const page = await read("list");
    expect(page.sites).toEqual([{ domain: "shop.example.test", enabled: true }]);
    expect(page.hetzner).toEqual({ state: "pending", web: false });
    expect(page.netcup).toEqual({ state: "absent" });
    expect(fake.calls).toHaveLength(asked);
    expect(await read("hetzner")).toMatchObject({ state: "connected", serverId: 166224552 });
    expect(fake.calls.length).toBeGreaterThan(asked);
    expect(await read("netcup")).toEqual({ state: "absent" });

    // Damaged files take nothing from the cards that replace or remove the credentials.
    writeFileSync(netcup.paths.tokenFile, JSON.stringify({ refreshToken: "r".repeat(40) }), { mode: 0o600 });
    for (const file of [hetzner.paths.syncFile, netcup.paths.syncFile]) writeFileSync(file, "{", { mode: 0o600 });
    const damaged = await read("list");
    expect([damaged.hetzner, damaged.netcup]).toEqual([{ state: "pending", web: false }, { state: "pending", web: false }]);
  } finally {
    try { f.db.close(); } catch {}
    rmSync(f.root, { recursive: true, force: true });
  }
});
