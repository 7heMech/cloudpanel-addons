// The Setup checklist: what each step makes of the state it reads, how the
// manager collects the steps, and the guides an administrator starts, skips in and ends.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADDONS } from "../addons/catalog";
import { readAccess } from "../lib/cloudflare/access";
import type { Policy } from "../addons/dns/model";
import { automaticCheck, connectionCheck, mailcowActions, panelHostCheck, permissionActions } from "../addons/dns/setup";
import { defaultServerCheck, defaultServerProblems } from "../addons/system-tweaks/default-server";
import { mailcowSeededProfile, seededPolicy } from "../addons/dns/presets";
import { autoSslCheck } from "../addons/panel-tweaks/setup";
import { hetznerSetupState } from "../addons/firewall/hetzner";
import { HETZNER_QUIET_MS, hetznerActions, hetznerCheck, panelGateCheck, usesCloudflare } from "../addons/firewall/setup";
import { newSiteCategoryCheck } from "../addons/resource-limits/setup";
import { administratorKeys } from "../addons/security-keys/action";
import { passkeysCheck } from "../addons/security-keys/setup";
import { existingSitesCheck, newSiteMailCheck, relayCheck } from "../addons/smtp/setup";
import { isSwitchVerb } from "../addons/system-tweaks/app/service";
import { loginJailsCheck, panelCertCheck, phpMyAdminCheck, realIpCheck, updatesCheck } from "../addons/system-tweaks/setup";
import { newSitePluginsCheck } from "../addons/wp-tools/setup";
import type { LoginJailsStatus } from "../addons/system-tweaks/login-jails";
import { sectionShellHtml } from "../lib/app-ui";
import type { SetupStep } from "../lib/addon-definition";
import { issuedFor, panelCustomDomainCertificate } from "../lib/panel-custom-domain";
import {
  actionItems, applyRequestOrigin, cachedChecks, CORE_SETUP, changeSetupPrefs, firstRunPending, headerBadge, proxyHostFromRequest,
  readSetupPrefs, remoteBackupsCheck, setupOff, setupStepIds, setupSteps, setupView, switchSetup,
} from "../manager/setup";
import { finishedGuides, guideItems, openGuides, SETUP_GUIDES, setupGuide } from "../manager/setup-guides";
import { compactJson, INLINE_ACTIONS, setupPanelHtml, setupShows } from "../manager/setup-view";
import { firstRunHtml } from "../manager/first-run-view";
import * as stepUp from "../manager/step-up";
import { setupErrorPage, setupPage } from "../manager/views";
import type { SetupItem, SetupView } from "../manager/setup";
import { type El, newPage } from "./page-dom";

const uid = process.getuid!();
let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "clp-setup-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function privateFile(path: string, body: unknown): void {
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body), { mode: 0o600 });
}

describe("each step's verdict", () => {
  test("existing sites' mail and new sites' plugins", () => {
    expect(existingSitesCheck({ total: 0, direct: [] }).state).toBe("na");
    expect(existingSitesCheck({ total: 2, direct: [] }).state).toBe("done");
    expect(existingSitesCheck({ total: 2, direct: ["a.test"] })).toEqual({ state: "todo", reason: "a.test sends straight from this server" });
    expect(existingSitesCheck({ total: 9, direct: ["a.test", "b.test", "c.test", "d.test"] }).reason).toBe("a.test, b.test, c.test and 1 more send straight from this server");
    expect(newSitePluginsCheck([]).state).toBe("todo");
    expect(newSitePluginsCheck(["Yoast SEO", "MainWP Child"])).toEqual({ state: "done", reason: "New WordPress sites get Yoast SEO and MainWP Child" });
  });

  test("panel certificate", () => {
    expect(panelCertCheck({ kind: "shared" }).state).toBe("todo");
    expect(panelCertCheck({ kind: "generated" }).state).toBe("done");
    expect(panelCertCheck({ kind: "own" }).state).toBe("done");
    expect(panelCertCheck({ kind: "unknown" }).state).toBe("na");
    expect(panelCertCheck({ kind: "generated", problem: "unreadable" })).toEqual({ state: "todo", reason: "unreadable" });
  });

  test("login jails count only when the panel jail runs", () => {
    const status = (over: Partial<LoginJailsStatus>): LoginJailsStatus => ({
      missing: [], service: "active", running: ["clp-addons-panel"], panelLog: true, customDomain: null, bans: [], sshd: null, problem: "", ...over,
    });
    expect(loginJailsCheck(status({}))).toEqual({ state: "done", reason: "Failed panel logins are banned" });
    expect(loginJailsCheck(status({ running: ["clp-addons-panel", "sshd"] })).reason).toBe("Failed panel and SSH logins are banned");
    expect(loginJailsCheck(status({ missing: ["fail2ban"], service: "inactive", running: [] }))).toEqual({ state: "todo", reason: "fail2ban is not installed" });
    expect(loginJailsCheck(status({ service: "inactive", running: [] })).state).toBe("todo");
    expect(loginJailsCheck(status({ running: ["sshd"] })).state).toBe("todo");
    expect(loginJailsCheck(status({ panelLog: false })).state).toBe("todo");
    expect(loginJailsCheck(status({ panelLog: null })).state).toBe("na");
  });

  test("forged visitor IPs, phpMyAdmin and automatic updates", () => {
    expect(realIpCheck({ trustsAnyAddress: false, problem: "" }).state).toBe("done");
    expect(realIpCheck({ trustsAnyAddress: true, problem: "" }).state).toBe("todo");
    expect(phpMyAdminCheck({ active: true, problem: "" }).state).toBe("done");
    expect(phpMyAdminCheck({ active: true, problem: "vhost unreadable" })).toEqual({ state: "todo", reason: "vhost unreadable" });
    expect(updatesCheck({ installed: true, enabled: true }).state).toBe("done");
    expect(updatesCheck({ installed: true, enabled: false }).state).toBe("todo");
    expect(updatesCheck({ installed: false, enabled: false }).reason).toBe("unattended-upgrades is not installed");
  });

  test("one administrator with a key is enough, if administrators may use keys", () => {
    expect(passkeysCheck({ admins: ["admin", "ops"], keyed: ["ops"], allowed: true })).toEqual({ state: "done", reason: "ops has a security key" });
    expect(passkeysCheck({ admins: ["admin"], keyed: [], allowed: true }).state).toBe("todo");
    expect(passkeysCheck({ admins: ["admin"], keyed: ["admin"], allowed: false }).state).toBe("todo");
    expect(passkeysCheck({ admins: ["admin"], keyed: [], allowed: true }, null).reason).toContain("panel hostname");
    expect(passkeysCheck({ admins: ["admin"], keyed: [], allowed: true }, { name: "panel.example.com", issued: false }).reason).toContain("certificate");
  });

  test("Panel access is done at either locked level and todo while Open", () => {
    expect(panelGateCheck({ level: "access", hostname: "panel.example.com", domain: null })).toEqual({ state: "done", reason: "Cloudflare Access sits in front of panel.example.com" });
    expect(panelGateCheck({ level: "domain", hostname: null, domain: "panel.example.com" })).toEqual({ state: "done", reason: "CloudPanel answers only through panel.example.com" });
    expect(panelGateCheck({ level: "open", hostname: null, domain: null })).toEqual({ state: "todo", reason: "Anyone can reach CloudPanel's sign-in on port 8443" });
  });

  test("mail relay, and mail for new sites", () => {
    expect(relayCheck({ relays: [], defaultProfile: null }).state).toBe("todo");
    expect(relayCheck({ relays: ["Example Mail"], defaultProfile: null })).toEqual({ state: "done", reason: "Relay: Example Mail" });
    expect(newSiteMailCheck({ relays: [], defaultProfile: null }).state).toBe("na");
    expect(newSiteMailCheck({ relays: ["Example Mail"], defaultProfile: null }).state).toBe("todo");
    expect(newSiteMailCheck({ relays: ["Example Mail"], defaultProfile: { name: "Don't send", relays: false } }).state).toBe("todo");
    expect(newSiteMailCheck({ relays: ["Example Mail"], defaultProfile: { name: "Example Mail", relays: true } }).state).toBe("done");
  });

  test("PHP limits, certificates at site creation and remote backups", () => {
    expect(newSiteCategoryCheck(null).state).toBe("todo");
    expect(newSiteCategoryCheck("Standard")).toEqual({ state: "done", reason: "New sites join Standard" });
    expect(autoSslCheck(true).state).toBe("done");
    expect(autoSslCheck(false).state).toBe("todo");
    expect(remoteBackupsCheck({})).toEqual({ state: "todo", reason: "Sites are backed up on this server only" });
    expect(remoteBackupsCheck({ remote_backup_enabled: "0", remote_backup_storage_provider: "amazon_s3" }).reason).toBe("Set up but switched off");
    expect(remoteBackupsCheck({ remote_backup_enabled: "1", remote_backup_storage_provider: "amazon_s3" })).toEqual({ state: "done", reason: "On, to amazon_s3" });
  });


  test("DNS connection, panel hostname and automatic records", () => {
    const policy = { ...seededPolicy(), connections: [{ id: "cf-1", label: "Agency" }] };
    const state = (over: object = {}) => ({ policy, tokens: new Set(["cf-1"]), reports: [], ...over });
    expect(connectionCheck(state({ policy: seededPolicy(), tokens: new Set() })).state).toBe("todo");
    expect(connectionCheck(state())).toEqual({ state: "done", reason: "Cloudflare: Agency" });
    expect(connectionCheck(state({ reports: [{ id: "cf-1", active: false, error: "Cloudflare: Invalid access token (9109)" }] })))
      .toEqual({ state: "todo", reason: "Cloudflare: Invalid access token (9109)" });
    expect(panelHostCheck(undefined, null).reason).toBe("CloudPanel has no custom domain");
    expect(panelHostCheck(undefined, null, false)).toMatchObject({ state: "todo", href: "/admin/settings" });
    expect(panelHostCheck(undefined, null, false).reason).toContain("Custom Domain");
    expect(panelHostCheck(undefined, "panel.example.com").reason).toContain("Enter panel.example.com");
    expect(panelHostCheck({ name: "panel.example.com", issued: false }, "panel.example.com").state).toBe("todo");
    expect(panelHostCheck({ name: "cp.example.org", issued: true }, null)).toEqual({ state: "done", reason: "CloudPanel answers at cp.example.org" });
    expect(automaticCheck(state({ policy: seededPolicy(), tokens: new Set() })).reason).toBe("Connect DNS first");
    expect(automaticCheck(state()).reason).toBe("DNS asks before it changes records");
    expect(automaticCheck(state({ policy: { ...policy, automatic: true, defaultHttpProfileId: "web" } })).state).toBe("done");
  });
});

describe("what the steps read", () => {
  function panelDb(): string {
    const path = join(dir, "db.sq3");
    const db = new Database(path);
    db.exec("CREATE TABLE config (id INTEGER PRIMARY KEY, key TEXT, value TEXT)");
    db.exec("CREATE TABLE user (id INTEGER PRIMARY KEY, user_name TEXT, status INTEGER, role TEXT)");
    db.exec("INSERT INTO config (key, value) VALUES ('remote_backup_enabled', '1'), ('remote_backup_storage_provider', 'wasabi'), ('timezone', 'UTC')");
    db.exec("INSERT INTO user (id, user_name, status, role) VALUES (1, 'admin', 1, 'ROLE_ADMIN'), (2, 'ops', 1, 'ROLE_ADMIN'), (3, 'gone', 0, 'ROLE_ADMIN'), (4, 'mea', 1, 'ROLE_SITE_MANAGER')");
    db.close();
    return path;
  }

  test("remote backups come from CloudPanel's config table", async () => {
    const step = CORE_SETUP.find((candidate) => candidate.id === "remote-backups")!;
    expect(await step.check({ panelDb: panelDb() })).toEqual({ state: "done", reason: "On, to wasabi" });
  });

  test("an administrator's keys count only for their own account id, and only active administrators", () => {
    const stateDir = join(dir, "keys");
    mkdirSync(stateDir);
    const key = { id: "k1", name: "YubiKey", publicKey: { alg: -7, jwk: { kty: "EC" } } };
    privateFile(join(stateDir, "credentials.json"), {
      version: 1,
      users: {
        admin: { userId: 99, handle: "h", keys: [key] },
        gone: { userId: 3, handle: "h", keys: [key] },
        mea: { userId: 4, handle: "h", keys: [key] },
      },
    });
    const paths = { stateDir, panelDb: panelDb(), stateUid: uid };
    expect(administratorKeys({ paths })).toEqual({ admins: ["admin", "ops"], keyed: [], allowed: true });
    privateFile(join(stateDir, "credentials.json"), { version: 1, users: { ops: { userId: 2, handle: "h", keys: [key] } } });
    expect(administratorKeys({ paths }).keyed).toEqual(["ops"]);
    privateFile(join(stateDir, "settings.json"), { roles: ["ROLE_USER"], syncedPasskeys: true });
    expect(administratorKeys({ paths }).allowed).toBe(false);
  });


  test("a custom domain counts once a CA issued its certificate", () => {
    const openssl = (...args: string[]) => {
      const run = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" });
      if (run.status !== 0) throw new Error(run.stderr);
    };
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=Test CA");
    openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=panel.example.com");
    writeFileSync(join(dir, "ext"), "subjectAltName=DNS:panel.example.com\n");
    openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.crt", "-days", "2", "-extfile", "ext");
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "self.key", "-out", "self.crt", "-days", "2", "-subj", "/CN=panel.example.com",
      "-addext", "subjectAltName=DNS:panel.example.com");
    for (const file of ["leaf.crt", "self.crt"]) chmodSync(join(dir, file), 0o644);
    const leaf = readFileSync(join(dir, "leaf.crt"), "utf8");
    expect(issuedFor(leaf, "panel.example.com")).toBe(true);
    expect(issuedFor(leaf, "other.example.com")).toBe(false);
    expect(issuedFor(readFileSync(join(dir, "self.crt"), "utf8"), "panel.example.com")).toBe(false);
    expect(issuedFor(leaf, "panel.example.com", Date.now() + 5 * 86_400_000)).toBe(false);

    const paths = { file: join(dir, "custom_domain"), vhost: join(dir, "custom-domain.conf"), cert: join(dir, "leaf.crt") };
    expect(panelCustomDomainCertificate([uid], paths)).toBeUndefined();
    writeFileSync(paths.vhost, "server {}\n");
    writeFileSync(paths.file, "panel.example.com\n");
    expect(panelCustomDomainCertificate([uid], paths)).toEqual({ name: "panel.example.com", issued: true });
    expect(panelCustomDomainCertificate([uid], { ...paths, cert: join(dir, "self.crt") })).toEqual({ name: "panel.example.com", issued: false });
  });
});

describe("collecting the checklist", () => {
  const step = (id: string, check: SetupStep["check"], extra: Partial<SetupStep> = {}): SetupStep =>
    ({ id, title: id, href: `/${id}`, check, ...extra });

  test("CloudPanel's own first, an off addon offered with Enable unless its step is done without it, and a failed check is a suggestion", async () => {
    const items = await setupSteps({ skipped: ["skip-me", "done-anyway"] }, {
      core: [step("core", () => ({ state: "todo", reason: "core" }))],
      addons: [
        { name: "a", title: "Addon A", enabled: true, steps: [
          step("late", () => ({ state: "done", reason: "ok" })),
          step("skip-me", () => ({ state: "todo", reason: "x" })),
          step("done-anyway", () => ({ state: "done", reason: "y" })),
          step("broken", () => { throw new Error("unreadable"); }),
        ] },
        { name: "b", title: "Addon B", enabled: false, steps: [
          step("never-run", () => { throw new Error("must not run"); }),
          step("hand-made", () => ({ state: "done", reason: "by hand" }), { whileOff: true }),
          step("hand-missing", () => ({ state: "todo", reason: "no" }), { whileOff: true }),
          step("no-use", () => ({ state: "na", reason: "not used here" }), { whileOff: "na" }),
          step("left-done", () => ({ state: "done", reason: "before" }), { whileOff: "na" }),
        ] },
      ],
    });
    expect(items.map((item) => [item.id, item.state, item.reason])).toEqual([
      ["core", "todo", "core"],
      ["late", "done", "ok"],
      ["skip-me", "skipped", "x"],
      ["done-anyway", "done", "y"],
      ["broken", "todo", "Could not be checked: unreadable"],
      ["never-run", "todo", "Addon B is off"],
      ["hand-made", "done", "by hand"],
      ["hand-missing", "todo", "Addon B is off"],
      ["no-use", "na", "not used here"],
      ["left-done", "todo", "Addon B is off"],
    ]);
    expect(items.find((item) => item.id === "never-run")!.addon).toEqual({ name: "b", title: "Addon B", enabled: false });
    expect(items.find((item) => item.id === "core")!.addon).toBeNull();
  });

  test("every step id is unique, every requires id exists, and every step links somewhere", () => {
    const ids = setupStepIds();
    const idSet = new Set(ids);
    expect(idSet.size).toBe(ids.length);
    for (const spec of Object.values(ADDONS)) {
      for (const each of spec.setup ?? []) {
        expect(each.href).toMatch(/^\/(addons\/[a-z-]+\/(#[A-Za-z0-9-]+)?|security)$/);
        for (const reqId of each.requires ?? []) expect(idSet.has(reqId)).toBe(true);
      }
    }
  });

  /** Every step Setup checks, as an administrator with every addon off has it. */
  const everyStep = [...CORE_SETUP.map((each) => ({ each, addon: null })), ...Object.values(ADDONS).flatMap((spec) => (spec.setup ?? []).map((each) => ({ each, addon: spec })))]
    .map(({ each, addon }): SetupItem => ({
      id: each.id, title: each.title, href: each.href, addon: addon && { name: addon.name, title: addon.title, enabled: false }, state: "todo", reason: "off",
      ...(each.requires ? { requires: each.requires } : {}),
    }));

  test("Setup offers five guides, securing the server first, each with its steps in order", () => {
    const listed = SETUP_GUIDES.map((guide) => [guide.id, guide.title, guideItems({ off: false, actions: [], steps: everyStep }, guide).map((item) => item.id)]);
    expect(listed).toEqual([
      ["secure", "Secure this server", ["login-jails", "updates", "phpmyadmin", "real-ip", "panel-cert", "remote-backups"]],
      ["domain", "Give CloudPanel a domain", ["dns-connection", "panel-hostname", "panel-gate", "passkeys"]],
      ["new-sites", "Set up new sites automatically", ["dns-connection", "dns-automatic", "auto-ssl", "php-limits", "wordpress-plugins"]],
      ["mail", "Send site email through a mail service", ["smtp-relay", "smtp-new-sites", "smtp-sites"]],
      ["cloudflare", "Put your sites behind Cloudflare", ["dns-connection", "sites-proxied", "cloudflare-edge", "real-ip", "hetzner-firewall", "netcup-firewall", "sites-cloudflare-only"]],
    ]);
    // Elsewhere than at Hetzner or netcup, their firewalls are not in it.
    const elsewhere = everyStep.filter((item) => !/^(hetzner|netcup)-/.test(item.id));
    expect(guideItems({ off: false, actions: [], steps: elsewhere }, setupGuide("cloudflare")!).at(-1)!.id).toBe("sites-cloudflare-only");
  });

  test("every step is in a guide, under the id an earlier release may have saved a skip by", () => {
    const listed = new Set(SETUP_GUIDES.flatMap((guide) => guide.steps));
    expect([...listed].sort()).toEqual(everyStep.map((item) => item.id).sort());
    expect([...listed].sort()).toEqual([
      "auto-ssl", "cloudflare-edge", "dns-automatic", "dns-connection", "hetzner-firewall", "login-jails", "netcup-firewall", "panel-cert", "panel-gate",
      "panel-hostname", "passkeys", "php-limits", "phpmyadmin", "real-ip", "remote-backups", "sites-cloudflare-only", "sites-proxied",
      "smtp-new-sites", "smtp-relay", "smtp-sites", "updates", "wordpress-plugins",
    ]);
  });

  test("a step that opens a card or page of its addon finds it there", () => {
    for (const each of everyStep.filter((item) => /^(sites-|smtp-sites|wordpress-)/.test(item.id))) {
      const [path, anchor] = each.href.split("#");
      expect(path).toBe(`/addons/${each.addon!.name}/`);
      const views = readFileSync(join(import.meta.dir, `../addons/${each.addon!.name}/app/views.ts`), "utf8");
      expect([each.id, views.includes(`id="${anchor}"`) || views.includes(`id: "${anchor}"`)]).toEqual([each.id, true]);
    }
  });

  test("a step named after the card it opens keeps that card's title", () => {
    const cards: Record<string, string> = {
      "panel-cert": "system-tweaks/panel-cert.ts", "real-ip": "system-tweaks/real-ip.ts", phpmyadmin: "system-tweaks/phpmyadmin.ts",
      "auto-ssl": "panel-tweaks/app/views.ts", "panel-hostname": "dns/app/views.ts",
      "cloudflare-edge": "firewall/app/views.ts",
    };
    for (const [id, file] of Object.entries(cards)) {
      const source = readFileSync(join(import.meta.dir, "../addons", file), "utf8");
      const title = everyStep.find((item) => item.id === id)!.title;
      expect([id, source.includes(`<h2>${title}</h2>`) || source.includes(`title: "${title}"`) || source.includes(`>${title}<`)]).toEqual([id, true]);
    }
  });

  test("a guide lists every prerequisite of its steps, so one can be finished by itself", () => {
    // None of the real guides leaves one out, so this one does.
    const short = { id: "short", title: "t", description: "d", steps: ["passkeys"] };
    expect(guideItems({ off: false, actions: [], steps: everyStep }, short).map((item) => item.id)).toEqual(["panel-hostname", "passkeys"]);
    for (const guide of SETUP_GUIDES) {
      const items = guideItems({ off: false, actions: [], steps: everyStep }, guide);
      const inGuide = new Set(items.map((item) => item.id));
      expect(inGuide.size).toBe(items.length);
      for (const item of items) for (const need of item.requires ?? []) expect(inGuide.has(need)).toBe(true);
    }
  });

  test("a step's button names the addon it opens", () => {
    const html = setupPanelHtml({ off: false, actions: [], guides: ["secure"], steps: [
      { id: "login-jails", title: "Block failed logins", href: "/addons/system-tweaks/#st-failed-logins", addon: { name: "system-tweaks", title: "System Tweaks", enabled: true }, state: "todo", reason: "r" },
      { id: "remote-backups", title: "Remote backups", href: "/admin/remote-backup", addon: null, state: "todo", reason: "r" },
    ] });
    expect(html).toContain('aria-label="Open System Tweaks: Block failed logins">Open System Tweaks</a>');
    // CloudPanel's own page has no addon to name.
    expect(html).toContain(">Open Remote backups</a>");
    expect(html).not.toContain("Open Block failed logins");
  });

  test("guides and skips are kept per administrator", async () => {
    const file = join(dir, "setup.json");
    const source = { core: [step("updates", () => ({ state: "todo", reason: "r" })), step("passkeys", () => ({ state: "todo", reason: "r" }))], addons: [] };
    changeSetupPrefs("admin", { start: ["secure"], reopen: [] }, file);
    changeSetupPrefs("ops", { start: ["domain"], reopen: [] }, file);
    changeSetupPrefs("ops", { skip: "updates" }, file);
    const [admin, ops, third] = [await setupView("admin", file, source), await setupView("ops", file, source), await setupView("third", file, source)];
    expect(openGuides(admin).map((guide) => guide.id)).toEqual(["secure"]);
    expect(openGuides(ops).map((guide) => guide.id)).toEqual(["domain"]);
    expect(openGuides(third)).toEqual([]);
    expect([setupShows(admin), setupShows(ops), setupShows(third)]).toEqual([true, true, false]);
    changeSetupPrefs("admin", { stop: "secure" }, file);
    expect(setupShows(await setupView("admin", file, source))).toBe(false);
    expect(setupShows(await setupView("ops", file, source))).toBe(true);
    changeSetupPrefs("ops", { unskip: "updates" }, file);
    expect(readSetupPrefs(file)).toEqual({ ops: { guides: ["domain"] } });
  });

  test("a guide ends once its steps are done or skipped, and one undone later does not start it again", async () => {
    const file = join(dir, "setup.json");
    let tokenHolds = false;
    const source = { core: [], addons: [{ name: "dns", title: "DNS", enabled: true, steps: [
      step("dns-connection", () => tokenHolds
        ? { state: "done", reason: "Cloudflare: Agency" }
        : { state: "todo", reason: "Agency's token lacks API Tokens: Read" }),
      step("passkeys", () => ({ state: "todo", reason: "off" }), { requires: ["panel-hostname"] }),
      step("panel-hostname", () => ({ state: "todo", reason: "off" })),
    ] }] };
    const see = () => setupView("admin", file, source);
    expect(setupShows(await see())).toBe(false);
    changeSetupPrefs("admin", { start: ["domain"], reopen: [] }, file);
    const open = await see();
    expect(setupShows(open)).toBe(true);
    expect(setupPanelHtml(open)).toContain('href="/dns-connection?clp-setup=dns-connection"');
    // A locked step behind a skipped one leaves nothing to do.
    changeSetupPrefs("admin", { skip: "panel-hostname" }, file);
    expect(finishedGuides(await see())).toEqual([]);
    tokenHolds = true;
    const done = await see();
    expect(done.steps.find((each) => each.id === "passkeys")!.state).toBe("blocked");
    expect(setupShows(done)).toBe(false);
    expect(finishedGuides(done)).toEqual(["domain"]);
    // Something the administrator changed since it was seen finished wins.
    changeSetupPrefs("admin", { unskip: "panel-hostname" }, file);
    changeSetupPrefs("admin", { finished: ["domain"], given: done }, file);
    expect(readSetupPrefs(file).admin?.guides).toEqual(["domain"]);
    changeSetupPrefs("admin", { skip: "panel-hostname" }, file);
    changeSetupPrefs("admin", { finished: ["domain"], given: done }, file);
    expect(readSetupPrefs(file).admin).toEqual({ skipped: ["panel-hostname"] });
    tokenHolds = false;
    const undone = await see();
    expect(undone.steps.find((each) => each.id === "dns-connection")!.state).toBe("todo");
    expect(setupShows(undone)).toBe(false);
    // Setup off lists no steps, which finishes nothing.
    expect(finishedGuides({ off: true, guides: ["domain"], actions: [], steps: [] })).toEqual([]);
    expect(finishedGuides({ off: false, guides: ["domain"], actions: [], steps: [] })).toEqual([]);
  });

  test("a release candidate's preferences still read, Hide aside, and damaged ones read as none", async () => {
    const file = join(dir, "setup.json");
    const source = { core: [step("updates", () => ({ state: "todo", reason: "r" }))], addons: [] };
    const firstRun = { release: "2.5.0", seen: ["dns@2.5.0"], closed: true as const };
    writeFileSync(file, JSON.stringify({ admin: { hidden: true, skipped: ["updates", 7], firstRun }, ops: { hidden: true }, odd: null, list: { guides: "secure", skipped: {}, marked: [null] } }));
    expect(readSetupPrefs(file)).toEqual({ admin: { skipped: ["updates"], firstRun }, ops: {}, odd: {}, list: {} });
    const view = await setupView("admin", file, source);
    expect(view).toMatchObject({ skippedIds: ["updates"], firstRun, steps: [{ state: "skipped" }] });
    expect(view.guides).toBeUndefined();
    expect(setupShows(view)).toBe(false);
    changeSetupPrefs("ops", { start: ["secure"], reopen: [] }, file);
    expect(setupShows(await setupView("ops", file, source))).toBe(true);
    expect(readFileSync(file, "utf8")).not.toContain("hidden");
    writeFileSync(file, "{");
    expect(readSetupPrefs(file)).toEqual({});
  });

  test("a damaged pop-up record keeps what is valid in it and does not break Setup", async () => {
    const file = join(dir, "setup.json");
    const source = { core: [step("one", () => ({ state: "todo", reason: "r" }))], addons: [] };
    const records: Record<string, [unknown, SetupView["firstRun"]]> = {
      seen: [{ release: "2.1.0", seen: 5 }, { release: "2.1.0" }],
      mixed: [{ release: "2.1.0", seen: ["dns@2.1.0", 5, null], closed: "yes", laterUntil: "soon", snoozes: {} }, { release: "2.1.0", seen: ["dns@2.1.0"] }],
      // A release candidate's Ask later, which there is no more.
      snoozed: [{ release: "2.5.0", seen: ["dns@2.1.0"], laterUntil: 9e15, snoozes: 2 }, { release: "2.5.0", seen: ["dns@2.1.0"] }],
      release: [{ release: 2, seen: ["dns@2.1.0"] }, undefined],
      list: [["2.1.0"], undefined],
    };
    writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(records).map(([user, [stored]]) => [user, { skipped: ["one"], firstRun: stored }]))));
    for (const [user, [, kept]] of Object.entries(records)) {
      const view = await setupView(user, file, source);
      expect([user, view.firstRun]).toEqual([user, kept]);
      expect(view.skippedIds).toEqual(["one"]);
      const release = { ...view, steps: everyStep, enabledAddons: ["dns"], news: { since: "2.1.3", seen: [] } };
      expect(firstRunPending(release, "2.5.0")).toBe(true);
      expect(setupPanelHtml(release, "2.5.0")).toContain("What do you want to do?");
    }
    changeSetupPrefs("seen", { firstRun: "seen", ids: ["dns@2.5.0"], release: "2.5.0" }, file);
    expect(readSetupPrefs(file).seen!.firstRun).toEqual({ release: "2.5.0", seen: ["dns@2.5.0"], closed: true });
  });

  test("Setup lists the guides to pick, and shows steps only of a started one", () => {
    const item = { id: "login-jails", title: "One <b>", href: "/addons/x/", addon: { name: "x", title: "X", enabled: false }, reason: "X is off" };
    const base: SetupView = { off: false, actions: [], steps: [{ ...item, state: "todo" }, { ...item, id: "updates", state: "done", addon: null }, { ...item, id: "smtp-relay", state: "todo" }], enabledAddons: ["dns"] };
    const quiet = setupPanelHtml(base);
    expect(quiet).toContain("What do you want to do?");
    expect(quiet.match(/data-setup-start=/g)).toHaveLength(2);
    // An offer, not a checklist: no count of steps, and none is the one to press.
    expect(quiet).not.toMatch(/\d steps?\b|btn-primary" type="button" data-setup-start/);
    expect(quiet).not.toContain("data-setup-step=");
    expect(quiet).not.toContain("Enable in Addons");
    expect(quiet).not.toContain("data-setup-refresh");

    const line = '<li data-setup-pick="secure"><button class="setup-row" type="button" data-setup-start="secure" aria-label="Secure this server: start guide"><span class="setup-title">Secure this server</span>';
    expect(quiet).toContain(line);
    expect(quiet).not.toContain("Block repeated failed logins");

    const open = setupPanelHtml({ ...base, guides: ["secure"] });
    expect(open).toContain('data-setup-guide="secure"');
    expect(open).toContain('data-setup-stop="secure"');
    expect(open).toContain("</span>1 of 2 steps finished</p>");
    // Enabling is asked on the Addons page alone, which says what it changes.
    expect(open).toContain('<a class="btn btn-primary" href="/addons/?clp-setup=enable%3Alogin-jails#addon-x" aria-label="Enable in Addons: X">Enable in Addons</a>');
    expect(open).toContain("One &lt;b&gt;");
    expect(open).toContain("Other guides");
    expect(open).not.toContain('data-setup-start="secure"');

    const skipped = setupPanelHtml({ ...base, guides: ["secure"], steps: [{ ...item, state: "skipped" }, base.steps[1]!] });
    expect(skipped).not.toContain("data-setup-guide=");
    expect(skipped).toMatch(/Already set up<[\s\S]*data-setup-pick="secure" data-setup-ended="finished"/);
    expect(skipped).toContain('aria-label="Start again: Secure this server"');
    const done = setupPanelHtml({ ...base, steps: [base.steps[1]!] });
    expect(done).toContain("Already set up");
    expect(done).not.toContain('data-setup-start="secure"');
  });

  test("started guides come first with their steps, in Setup's order, and the rest are under Other guides", () => {
    const layout = (guides: string[]) => {
      const html = setupPanelHtml({ off: false, actions: [], steps: everyStep, guides, enabledAddons: [] });
      const heads = [...html.matchAll(/<h2 id="setup-(?:guide-title-([\w-]+)|picker-title)">(?:<button[^>]*>)?([^<]*)</g)].map((match) => match[1] ?? match[2]);
      const rest = [...html.matchAll(/data-setup-pick="([\w-]+)"/g)].map((match) => match[1]);
      const unfolded = [...html.matchAll(/<section class="setup-sheet setup-guide[ "][\s\S]*?<\/section>/g)].map(([guide]) => guide.match(/setup-step [^"]*is-open/g)?.length);
      return { heads, rest, unfolded };
    };
    const all = SETUP_GUIDES.map((guide) => guide.id);
    expect(layout([])).toEqual({ heads: ["What do you want to do?"], rest: all, unfolded: [] });
    expect(layout(["mail"])).toEqual({ heads: ["mail", "Other guides"], rest: all.filter((id) => id !== "mail"), unfolded: [1] });
    expect(layout(["mail", "domain"])).toEqual({ heads: ["domain", "mail", "Other guides"], rest: ["secure", "new-sites", "cloudflare"], unfolded: [1, 1] });
    expect(layout([...all].reverse())).toEqual({ heads: all, rest: [], unfolded: all.map(() => 1) });
  });

  test("a guide with nothing left to do goes last, and an open one before it", () => {
    const item = (id: string, state: SetupItem["state"]): SetupItem => ({ id, title: id, href: "/", addon: null, state, reason: "r" });
    const html = setupPanelHtml({ off: false, actions: [], steps: [item("login-jails", "done"), item("smtp-relay", "todo"), item("php-limits", "skipped")] });
    expect([...html.matchAll(/data-setup-pick="([\w-]+)"/g)].map((match) => match[1])).toEqual(["mail", "secure", "new-sites"]);
    const said = [...html.matchAll(/data-setup-pick="([\w-]+)" data-setup-ended="\w+">[^]*?<span class="setup-note">([^<]*)</g)].map((match) => [match[1], match[2]]);
    expect(said).toEqual([["secure", "Already set up"], ["new-sites", "Skipped"]]);
  });

  test("an open step has one button, the rest as text, and says no more than its state unless something can go wrong", () => {
    const item = (id: string, more: Partial<SetupItem> = {}): SetupItem => ({ id, title: id, href: "/x", addon: { name: "x", title: "X", enabled: true }, state: "todo", reason: "It is off", ...more });
    const context: NonNullable<SetupView["context"]> = { customDomain: null, dnsConnected: true, dnsAutomatic: false, dnsPanelHost: "panel.example.com", dnsZones: ["example.com"], serverIps: { ipv4: "203.0.113.10", ipv6: null } };
    // Another open step keeps the guide of a done one started.
    const body = (step: SetupItem) => setupPanelHtml({ off: false, actions: [], steps: [step, item("real-ip")], guides: SETUP_GUIDES.map((guide) => guide.id), context })
      .match(new RegExp(`id="setup-body-[\\w-]+-${step.id}"[^>]*>([^]*?)\\n  </li>`))![1]!;
    const inline = body(item("auto-ssl"));
    expect(inline.match(/class="btn[ "]/g)).toHaveLength(1);
    expect(inline).toMatch(/class="text-btn" href="[^"]*">Open X<[^]*class="text-btn" type="button" data-setup-skip="auto-ssl"/);
    expect(inline).not.toContain("setup-why");
    expect(body(item("sites-proxied", { why: "Sites stop answering." }))).toContain('<p class="setup-why">Sites stop answering.</p>');
    expect(body(item("sites-proxied", { why: "Sites stop answering.", state: "done" }))).not.toContain("setup-why");
    const host = body(item("panel-hostname"));
    // Save waits for a change, so what comes next is the one button in sight.
    expect(host.match(/class="btn[ "]/g)).toHaveLength(2);
    expect(host).toContain('<button class="btn" type="submit" hidden>Save</button>');
    // The link copies the name as it opens, so no second way there stands beside the button.
    expect(host).toMatch(/enter the name under <a href="[^"]*" target="_blank" rel="noopener noreferrer" data-setup-copy="panel\.example\.com">Custom Domain<\/a>/);
    expect(host).not.toContain("data-setup-copy-open");
    expect(host).toContain('data-setup-skip="panel-hostname"');
  });

  test("CloudPanel's name goes in front of a connected domain, filled in while none is saved", () => {
    const form = (more: Partial<NonNullable<SetupView["context"]>>) => setupPanelHtml({
      off: false, actions: [], guides: ["domain"],
      steps: [{ id: "panel-hostname", title: "CloudPanel's domain", href: "/x", addon: { name: "dns", title: "DNS", enabled: true }, state: "todo", reason: "r" }],
      context: { customDomain: null, dnsConnected: true, dnsAutomatic: true, dnsPanelHost: null, dnsZones: ["example.com"], serverIps: { ipv4: null, ipv6: null }, ...more },
    }).match(/<form class="setup-host-form"[^]*?<\/form>/)![0];
    const name = (html: string) => html.match(/name="name"[^>]* value="([^"]*)"/)![1]!;
    const fresh = form({});
    expect(name(fresh)).toMatch(/^[a-hjkmnp-z][a-hjkmnp-z2-9]{7}$/);
    expect(fresh).toContain('<option value="example.com" selected>.example.com</option><option value=".">As typed</option></select>');
    expect(fresh).toContain('<button class="btn btn-primary" type="submit">Save</button>');
    const several = form({ dnsZones: ["example.com", "example.org"] });
    expect(several).toContain('<option value="" disabled hidden selected>Choose a domain</option>');
    const saved = form({ dnsPanelHost: "a.b.example.com", dnsZones: ["b.example.com", "example.com"] });
    expect(name(saved)).toBe("a");
    expect(saved).toContain('<option value="b.example.com" selected>');
    // CloudPanel already has a name of its own, which can be taken over instead.
    expect(name(form({ customDomain: { name: "panel.example.com", issued: true } }))).toBe("");
    // DNS can create a zone, so no known domain and a saved name outside them leave one free field.
    for (const more of [{ dnsZones: [] }, { dnsPanelHost: "panel.elsewhere.example" }, { dnsPanelHost: "example.com" }]) {
      const free = form(more);
      expect(name(free)).toBe(more.dnsPanelHost ?? "");
      expect(free).not.toContain('name="zone"');
      expect(free).not.toContain("data-setup-random-host");
    }
  });

  test("the marks 2.5.0 kept, and its staging guide, count for nothing", () => {
    const file = join(dir, "setup.json");
    writeFileSync(file, JSON.stringify({ ops: { guides: ["staging"], marked: ["staging-copy", "sites-proxied"] } }));
    expect(readSetupPrefs(file)).toEqual({ ops: { guides: ["staging"] } });
    expect(openGuides({ off: false, actions: [], steps: everyStep, guides: ["staging"] })).toEqual([]);
  });

  test("unmet prerequisites lock steps inline behind their prerequisite and hostSpecific na steps are omitted", async () => {
    let connected = false;
    const source = {
      core: [],
      addons: [{
        name: "a", title: "Addon A", enabled: true, steps: [
          step("dns-automatic", () => ({ state: "todo", reason: "off" }), { requires: ["dns-connection"] }),
          step("dns-connection", () => connected ? { state: "done", reason: "connected" } : { state: "todo", reason: "not connected" }),
          step("panel-gate", () => ({ state: "todo", reason: "off" }), { requires: ["dns-connection"] }),
          step("hetzner-firewall", () => ({ state: "na", reason: "not on cloud" }), { hostSpecific: true }),
          step("netcup-firewall", () => ({ state: "na", listed: true, reason: "no Cloudflare" }), { hostSpecific: true }),
          step("normal-na", () => ({ state: "na", reason: "n/a" })),
        ],
      }],
    };
    const blocked = await setupSteps({}, source);
    expect(blocked.map((entry) => [entry.id, entry.state])).toEqual([
      ["dns-automatic", "blocked"],
      ["dns-connection", "todo"],
      ["panel-gate", "blocked"],
      ["netcup-firewall", "na"],
      ["normal-na", "na"],
    ]);
    expect(blocked.find((entry) => entry.id === "panel-gate")!.blockedBy).toEqual([{ id: "dns-connection", title: "dns-connection" }]);
    const html = setupPanelHtml({ off: false, guides: ["domain", "new-sites"], actions: [], steps: blocked });
    expect(html).not.toContain("Unavailable");
    expect(html).toContain('data-setup-jump="dns-connection"');
    expect(html).toContain("Needs dns-connection");
    // Each guide lists the step its locked one waits on.
    expect(html.match(/data-setup-step="dns-connection"/g)).toHaveLength(2);

    connected = true;
    const ready = await setupSteps({}, source);
    expect(ready.map((entry) => [entry.id, entry.state])).toEqual([
      ["dns-automatic", "todo"],
      ["dns-connection", "done"],
      ["panel-gate", "todo"],
      ["netcup-firewall", "na"],
      ["normal-na", "na"],
    ]);
    expect(ready.find((entry) => entry.id === "panel-gate")!.blockedBy).toBeUndefined();
  });

  test("an external HTTPS tunnel or reverse proxy satisfies CloudPanel's domain, unblocks Passkeys keeping its own reason, and keeps Panel gate open", () => {
    const req = (headers: Record<string, string>) => new Request("http://unix/setup", { headers });
    expect(proxyHostFromRequest(req({ host: "clp-stg.7he.dev", "x-forwarded-proto": "https" }))).toBe("clp-stg.7he.dev");
    expect(proxyHostFromRequest(req({ host: "clp-stg.7he.dev:443", "x-forwarded-proto": "https" }))).toBe("clp-stg.7he.dev");
    expect(proxyHostFromRequest(req({ "x-forwarded-host": "clp-stg.7he.dev", "cf-ray": "abc123" }))).toBe("clp-stg.7he.dev");
    expect(proxyHostFromRequest(req({ "x-forwarded-host": "clp-stg.7he.dev", "x-forwarded-proto": "http", "cf-ray": "abc123" }))).toBeNull();
    expect(proxyHostFromRequest(req({ host: "panel.example.com:8443", "x-forwarded-proto": "https" }))).toBeNull();
    expect(proxyHostFromRequest(req({ host: "203.0.113.10", "x-forwarded-proto": "https" }))).toBeNull();
    expect(proxyHostFromRequest(req({ host: "localhost", "x-forwarded-proto": "https" }))).toBeNull();
    expect(proxyHostFromRequest(req({ host: "clp-stg.7he.dev", "x-forwarded-proto": "http" }))).toBeNull();

    const freshView = {
      off: false, guides: ["domain"], actions: [], skippedIds: [],
      context: { customDomain: null, dnsConnected: false, dnsAutomatic: false, dnsPanelHost: null, dnsZones: [], serverIps: { ipv4: null, ipv6: null } },
      steps: [
        { id: "dns-connection", title: "Connect DNS", href: "/addons/dns/#dns-connection", addon: { name: "dns", title: "DNS", enabled: true }, state: "todo" as const, reason: "No Cloudflare connection" },
        { id: "panel-hostname", title: "CloudPanel's domain", href: "/admin/settings", addon: { name: "dns", title: "DNS", enabled: true }, state: "todo" as const, reason: "CloudPanel has no custom domain" },
        { id: "panel-gate", title: "Panel gate", href: "/addons/firewall/#panel-gate-card", requires: ["dns-connection", "panel-hostname"], addon: { name: "firewall", title: "Firewall", enabled: true }, state: "blocked" as const, blockedBy: [{ id: "dns-connection", title: "Connect DNS" }, { id: "panel-hostname", title: "CloudPanel's domain" }], reason: "Needs Connect DNS and CloudPanel's domain first" },
        { id: "passkeys", title: "Passkeys for administrators", href: "/security", requires: ["panel-hostname"], addon: { name: "security-keys", title: "Security Keys", enabled: true }, state: "blocked" as const, ownReason: "Set a panel hostname with a trusted certificate first", blockedBy: [{ id: "panel-hostname", title: "CloudPanel's domain" }], reason: "Needs CloudPanel's domain first" },
      ],
    };
    const tunnel = applyRequestOrigin(freshView, "clp-stg.7he.dev");
    expect(tunnel.context?.proxyHost).toBe("clp-stg.7he.dev");
    expect(tunnel.steps.find((step) => step.id === "panel-hostname")).toMatchObject({ state: "done", reason: "CloudPanel answers at clp-stg.7he.dev via a reverse proxy or tunnel" });
    expect(tunnel.steps.find((step) => step.id === "passkeys")).toMatchObject({ state: "todo", reason: "No administrator has a security key yet" });
    expect(tunnel.steps.find((step) => step.id === "panel-gate")).toMatchObject({ state: "todo" });
    expect(tunnel.steps.find((step) => step.id === "panel-gate")!.reason).toContain("8443");
    expect(setupPanelHtml(tunnel)).toContain("https://clp-stg.7he.dev");

    // A non-hostname passkeys blocker (such as administrators disallowed under Settings) survives unblocking.
    const disallowedPasskeys = applyRequestOrigin({
      ...freshView,
      steps: freshView.steps.map((step) => step.id === "passkeys"
        ? { ...step, ownReason: "Administrators may not use security keys under Settings" }
        : step),
    }, "clp-stg.7he.dev");
    expect(disallowedPasskeys.steps.find((step) => step.id === "passkeys")).toMatchObject({
      state: "todo",
      reason: "Administrators may not use security keys under Settings",
    });

    // In the guided Cloudflare domain step, omit the redundant plain-text finding line above step 1, preserve typed input with data-keep, and use delegated data-* actions instead of inline string-escaped onclick.
    const guidedHtml = setupPanelHtml({
      ...freshView,
      context: { ...freshView.context, dnsConnected: true, dnsAutomatic: true, dnsPanelHost: "k7m2p9x4.example.com" },
    });
    const panelStart = guidedHtml.indexOf('data-setup-panel="panel-hostname"');
    const panelCard = guidedHtml.slice(panelStart, guidedHtml.indexOf("data-setup-panel=\"panel-gate\"", panelStart));
    expect(panelCard).toContain("Copy &amp; open Custom Domain");
    expect(panelCard).toContain('data-setup-open-url="/admin/settings?clp-setup=panel-hostname"');
    expect(panelCard).toContain('id="setup-panel-host-whole-domain-k7m2p9x4.example.com" data-keep');
    expect(panelCard).toContain('data-setup-copy-open="k7m2p9x4.example.com"');
    expect(panelCard).not.toContain("onclick=\"setupCopy");
    expect(panelCard).not.toContain('class="setup-finding-line"');

    // Skipping Passkeys or Panel gate on a tunnel box stays skipped.
    const skippedTunnel = applyRequestOrigin({ ...freshView, skippedIds: ["passkeys", "panel-gate"] }, "clp-stg.7he.dev");
    expect(skippedTunnel.steps.find((step) => step.id === "passkeys")!.state).toBe("skipped");
    expect(skippedTunnel.steps.find((step) => step.id === "panel-gate")!.state).toBe("skipped");

    // An existing CloudPanel custom domain (even unissued) takes precedence over proxyHost.
    const withCustom = applyRequestOrigin({
      ...freshView,
      context: { ...freshView.context, customDomain: { name: "cp.example.com", issued: false } },
    }, "clp-stg.7he.dev");
    expect(withCustom.steps.find((step) => step.id === "panel-hostname")!.state).toBe("todo");
    expect(withCustom.steps.find((step) => step.id === "passkeys")!.state).toBe("blocked");
  });
});

describe("Action needed", () => {
  const item = { title: "Token needs a permission", reason: "lacks API Tokens: Read", href: "/addons/dns/#dns-connection" };
  const never = () => new Promise<never>(() => {});

  test("only enabled addons raise it, and a check that fails or outlasts its limit raises nothing", async () => {
    const items = await actionItems({ core: [], addons: [
      { name: "dns", title: "DNS", enabled: true, steps: [], actions: [
        { id: "perm", check: () => [item, { ...item, title: "Second" }] },
        { id: "broken", check: () => { throw new Error("unreadable"); } },
        { id: "hung", check: never },
      ] },
      { name: "firewall", title: "Firewall", enabled: false, steps: [], actions: [{ id: "off", check: () => { throw new Error("must not run"); } }] },
      { name: "panel-gate", title: "Gate", enabled: true, steps: [], actions: [
        { id: "drift", title: "Panel gate changed", check: () => ["origin pull is off"] },
        { id: "plain", check: async () => ["something else"] },
      ] },
    ] }, {}, 50);
    expect(items).toEqual([
      { ...item, id: "perm", addon: { name: "dns", title: "DNS" } },
      { ...item, title: "Second", id: "perm-1", addon: { name: "dns", title: "DNS" } },
      { title: "Panel gate changed", reason: "origin pull is off", href: "/addons/panel-gate/", id: "drift", addon: { name: "panel-gate", title: "Gate" } },
      { title: "Action needed", reason: "something else", href: "/addons/panel-gate/", id: "plain", addon: { name: "panel-gate", title: "Gate" } },
    ]);
  });

  test("a step that outlasts its limit reads as not checked, and the others still answer", async () => {
    const step = (id: string, check: SetupStep["check"]): SetupStep => ({ id, title: id, href: "/x/", check });
    const items = await setupSteps({}, { core: [step("hung", never), step("quick", () => ({ state: "done", reason: "ok" }))], addons: [] }, {}, 50);
    expect(items.map((each) => [each.id, each.state, each.reason])).toEqual([
      ["hung", "todo", "Could not be checked: took longer than 0 seconds"],
      ["quick", "done", "ok"],
    ]);
  });

  test("it shows Setup with no guide started, comes before the guides, and has no Skip", () => {
    const action = { ...item, id: "perm", addon: { name: "dns", title: "DNS" } };
    const step = { id: "updates", title: "One", href: "/addons/x/", addon: null, state: "todo" as const, reason: "r" };
    const view = { off: false, actions: [action], steps: [step] };
    expect(setupShows(view)).toBe(true);
    const html = setupPanelHtml(view);
    expect(html.indexOf("Action needed")).toBeLessThan(html.indexOf("What do you want to do?"));
    expect(html).toContain("data-setup-refresh");
    expect(html).not.toContain("data-setup-skip");
    expect(setupPanelHtml({ ...view, guides: ["secure"] })).toContain('data-setup-skip="updates"');
    expect(setupShows({ ...view, actions: [] })).toBe(false);
  });

  test("page loads share the checks' answer for a minute; opening Setup asks fresh", async () => {
    const file = join(dir, "checks.json");
    let runs = 0;
    const compute = async () => ({ actions: [], steps: [{ id: `run-${++runs}`, title: "t", href: "/x/", addon: null, state: "todo" as const, reason: "r" }] });
    expect((await cachedChecks(compute, { file, now: 1_000 })).steps[0]!.id).toBe("run-1");
    expect((await cachedChecks(compute, { file, now: 50_000 })).steps[0]!.id).toBe("run-1");
    expect((await cachedChecks(compute, { file, now: 50_000, fresh: true })).steps[0]!.id).toBe("run-2");
    expect((await cachedChecks(compute, { file, now: 120_000 })).steps[0]!.id).toBe("run-3");
    expect(runs).toBe(3);
  });

  test("root's switch turns Setup off: nothing is checked and nothing shows", async () => {
    const off = join(dir, "setup-off");
    expect(setupOff(off)).toBe(false);
    expect(switchSetup(false, off)).toBe(true);
    expect(switchSetup(false, off)).toBe(false);
    const view = await setupView("admin", join(dir, "setup.json"), { core: [], addons: [{ name: "dns", title: "DNS", enabled: true,
      steps: [{ id: "s", title: "s", href: "/x/", check: () => { throw new Error("must not run"); } }],
      actions: [{ id: "a", check: () => { throw new Error("must not run"); } }] }] }, {}, off);
    expect(view).toEqual({ off: true, actions: [], steps: [] });
    expect(setupShows(view)).toBe(false);
    expect(setupPanelHtml(view)).toContain("clp-addons setup on");
    expect(switchSetup(true, off)).toBe(true);
    expect(setupOff(off)).toBe(false);
  });

  /** The real catalog with only `name` on, and none of its checks run. */
  async function withAddonOn(name: string, body: () => Promise<void>): Promise<void> {
    const originals = { ...ADDONS };
    for (const [key, spec] of Object.entries(originals)) ADDONS[key] = { ...spec, configFile: join(dir, `${key}.conf`) };
    writeFileSync(join(dir, `${name}.conf`), "");
    try { await body(); } finally { Object.assign(ADDONS, originals); }
  }

  test("with Setup off, unread notes of an enabled addon still light the dot, and no check runs", async () => {
    await withAddonOn("dns", async () => {
      const off = join(dir, "setup-off");
      const checks = join(dir, "checks.json");
      switchSetup(false, off);
      const view = await setupView("admin", join(dir, "setup.json"), undefined, {}, off, { file: checks });
      expect(view).toEqual({ off: true, actions: [], steps: [], enabledAddons: ["dns"] });
      expect(existsSync(checks)).toBe(false);
      const news = { since: "2.1.3", seen: [] };
      expect(headerBadge({ ...view, news }, "2.5.0")).toEqual({ actions: 0, steps: 0, news: true });
      expect(headerBadge({ ...view, news: { ...news, since: "2.5.0" } }, "2.5.0").news).toBe(false);
      expect(firstRunPending({ ...view, news }, "2.5.0")).toBe(false);
    });
  });

  test("the list administrators share leaves out a notice about the one who reads it", async () => {
    const checks = join(dir, "checks.json");
    const actions = [{ id: "step-up", title: "New admin eve", reason: "", href: "/admin/users", addon: null, account: "eve" }];
    privateFile(checks, { v: 5, gen: 0, at: Date.now(), actions, steps: [], enabledAddons: [] });
    const seenBy = async (viewer: string) => (await setupView(viewer, join(dir, "setup.json"), undefined, {}, join(dir, "setup-off"), { file: checks })).actions.map(({ title }) => title);
    expect([await seenBy("alice"), await seenBy("eve")]).toEqual([["New admin eve"], []]);
  });

  test("the suggestion to set up 2FA is on the Setup page, and leads nobody there", async () => {
    const notice = spyOn(stepUp, "personalStepUpNotice").mockReturnValue({ title: "Set up 2FA", reason: "Neither", href: "/security", label: "Open" });
    try {
      await withAddonOn("system-tweaks", async () => {
        const checks = join(dir, "checks.json");
        const shared = { id: "step-up", title: "New admin intruder", reason: "r", href: "/admin/users", addon: null };
        const see = async (actions: unknown[]) => {
          privateFile(checks, { v: 5, gen: 0, at: Date.now(), actions, steps: [], enabledAddons: ["system-tweaks"] });
          return setupView("admin", join(dir, "setup.json"), undefined, {}, join(dir, "setup-off"), { file: checks });
        };
        const alone = await see([]);
        expect(alone.actions.map((action) => action.id)).toEqual(["step-up-2fa"]);
        expect(setupPanelHtml(alone)).toContain("Set up 2FA");
        expect(setupShows(alone)).toBe(false);
        expect(headerBadge(alone, "2.5.0").actions).toBe(0);
        const updated = { enabledAddons: ["dns"], news: { since: "2.1.3", seen: [] } };
        const popup = firstRunHtml({ ...alone, ...updated }, "2.5.0");
        expect(popup).toContain("What&#x27;s new");
        expect(popup).not.toContain("Set up 2FA");
        expect(popup).not.toContain("Open Setup");
        // A notice about a new administrator still does.
        const both = await see([shared]);
        expect(both.actions.map((action) => action.id)).toEqual(["step-up-2fa", "step-up"]);
        expect(setupShows(both)).toBe(true);
        expect(headerBadge(both, "2.5.0").actions).toBe(1);
        const warned = firstRunHtml({ ...both, ...updated }, "2.5.0");
        expect(warned).toContain("New admin intruder");
        expect(warned).not.toContain("Set up 2FA");
      });
    } finally {
      notice.mockRestore();
    }
  });

  test("DNS raises it per connection for a required permission the token lacks, never for an optional one", () => {
    const policy = { ...seededPolicy(), connections: [{ id: "cf-1", label: "Agency" }, { id: "cf-2", label: "Shop" }] };
    const unreadable = { owner: "user" as const, accountId: null, readable: false as const, reason: "refused" };
    const state = (refused: string[]) => ({
      policy, tokens: new Set(["cf-1", "cf-2"]),
      reports: [
        { id: "cf-1", active: true, error: null, token: unreadable, refused },
        { id: "cf-2", active: true, error: null },
      ],
    });
    expect(permissionActions(state([]))).toEqual([]);
    const [action, ...rest] = permissionActions(state(["API Tokens: Read"]));
    expect(rest).toEqual([]);
    expect(action).toMatchObject({ title: "Cloudflare token needs a permission", href: "https://dash.cloudflare.com/profile/api-tokens", label: "Edit token ↗", cloudflareToken: true });
    expect(action!.reason).toStartWith("Agency's token lacks API Tokens: Read");
    expect(permissionActions({ ...state(["API Tokens: Read"]), reports: [{ id: "cf-1", active: false, error: "x", token: unreadable, refused: ["API Tokens: Read"] }] })).toEqual([]);
  });

  test("DNS asks for zone creation's permissions only once it has a zone to create there, or is set to", () => {
    const base = { ...seededPolicy(), connections: [{ id: "cf-1", label: "Agency" }, { id: "cf-2", label: "Shop" }] };
    const token = readAccess({ owner: "user", accountId: null }, [
      { allow: true, permissions: ["DNS Write"], resources: [{ account: "*", zone: "*" }] },
    ], { zones: [], accounts: [] });
    const actions = (policy: Policy, plans = {}) => permissionActions({
      policy, tokens: new Set(["cf-1", "cf-2"]), plans,
      reports: [{ id: "cf-1", active: true, error: null, token }, { id: "cf-2", active: true, error: null, token }],
    }).map((action) => action.reason);
    expect(actions(base)).toEqual([]);
    expect(actions(base, { "example.com": {} })).toEqual([]);
    const lacks = ["Agency's token lacks Zone: Edit, Account Settings: Read, which DNS needs"];
    expect(actions(base, { "example.com": { newZoneIn: "cf-1" } })).toEqual(lacks);
    expect(actions({ ...base, createIn: { connectionId: "cf-1", accountId: "a".repeat(32) } })).toEqual(lacks);
  });

  test("DNS Mailcow raises Action needed when unlinked with domains still assigned to Mailcow", () => {
    const base = seededPolicy();
    const withMailcow = { ...base, profiles: [...base.profiles, mailcowSeededProfile()] };
    // Unlinked with zero Mailcow-assigned domains: quiet.
    expect(mailcowActions({ policy: withMailcow, tokens: new Set(), reports: [], mailcowHasKey: false })).toEqual([]);
    // Unlinked with 1 site assigned Mailcow: names the site and points to #mailcow.
    const one = mailcowActions({
      policy: { ...withMailcow, assignments: { "example.com": { http: "web", mail: "mailcow" } } },
      tokens: new Set(),
      reports: [],
      mailcowHasKey: false,
    });
    expect(one).toEqual([{
      title: "Mailcow is not connected",
      reason: expect.stringContaining("example.com assigns Mailcow"),
      href: "/addons/dns/#mailcow",
    }]);
    // Unlinked with both a site and a redirect domain assigned Mailcow: reports count.
    const two = mailcowActions({
      policy: {
        ...withMailcow,
        assignments: { "example.com": { http: "web", mail: "mailcow" }, "old.example.org": { http: null, mail: "mailcow" } },
      },
      tokens: new Set(),
      reports: [],
      mailcowHasKey: false,
    });
    expect(two[0]!.reason).toContain("2 domains assign Mailcow");
    // Linked Mailcow clears Action needed.
    expect(mailcowActions({
      policy: { ...withMailcow, mailcow: { ...withMailcow.mailcow, url: "https://mail.example.net", host: "mail.example.net" }, assignments: { "example.com": { http: "web", mail: "mailcow" } } },
      tokens: new Set(),
      reports: [],
      mailcowHasKey: true,
    })).toEqual([]);
  });
});

describe("unknown hostnames", () => {
  const main = (extra = "") => `# configuration file /etc/nginx/nginx.conf:
user root;
events {
  worker_connections 2000;
}
http {
  log_format main '$remote_addr "$request" {$status};';
  include /etc/nginx/sites-enabled/*;
}
${extra}`;
  const stock = `# configuration file /etc/nginx/sites-enabled/default.conf:
server {
  listen 80 default_server;
  listen [::]:80 default_server;
  listen 443 quic reuseport default_server;
  listen 443 default_server ssl;
  listen [::]:443 quic reuseport default_server;
  listen [::]:443 default_server ssl;
  ssl_reject_handshake on;
  server_name _;
  return 444;
}
`;
  const site = (extra = "") => `# configuration file /etc/nginx/sites-enabled/www.example.com.conf:
server {
  listen 80${extra};
  listen [::]:80${extra};
  listen 443 quic;
  listen 443 ssl${extra};
  listen [::]:443 ssl${extra};
  server_name www.example.com; # a site
  location / { return 301 https://$host$request_uri; }
  root /home/example/htdocs/www.example.com;
}
server {
  listen 127.0.0.1:8080 default_server;
  server_name www.example.com;
}
`;
  const answered = ["On port 80, www.example.com answers them", "On port 443, www.example.com answers them"];

  test("CloudPanel's own default server refuses them", () => {
    expect(defaultServerProblems(main() + stock + site())).toEqual([]);
  });

  test("without it, or with a site taking default_server, the site answers them", () => {
    expect(defaultServerProblems(main() + site())).toEqual(answered);
    expect(defaultServerProblems(main() + stock.replaceAll(" default_server", "") + site(" default_server"))).toEqual(answered);
  });

  test("a default server that answers 443's handshake does not refuse them", () => {
    expect(defaultServerProblems(main() + stock.replace("  ssl_reject_handshake on;\n", "") + site()))
      .toEqual(["On port 443, /etc/nginx/sites-enabled/default.conf answers them"]);
  });

  test("a stream server is not a site, and a file of unknown context raises nothing", () => {
    const stream = `# configuration file /etc/nginx/streams/tls.conf:
server {
  listen 443;
  proxy_pass backend;
}
`;
    expect(defaultServerProblems(main("stream {\n  include /etc/nginx/streams/*.conf;\n}\n") + stock + site() + stream)).toEqual([]);
    expect(defaultServerProblems(main() + site() + stream.replace("streams/tls.conf", "elsewhere/tls.conf"))).toEqual([]);
  });

  test("the check raises one item, and nothing when nginx -T cannot run", async () => {
    expect(await defaultServerCheck({ dump: () => main() + stock + site() })).toEqual([]);
    expect(await defaultServerCheck({ dump: () => null })).toEqual([]);
    const [found] = await defaultServerCheck({ dump: () => main() + site() });
    expect(found!.title).toBe("Unknown hostnames reach a site");
    expect(found!.href).toContain("system-tweaks.md#unknown-hostnames");
  });
});

describe("Hetzner", () => {
  test("the step, from the switch Firewall last saw", () => {
    const used = () => true;
    expect(hetznerCheck({ cloud: true, token: false, seen: {}, seenAt: null }, used).reason).toBe("No Hetzner token is saved");
    expect(hetznerCheck({ cloud: true, token: true, seen: {}, seenAt: null }, used).reason).toBe("Open Firewall to read Hetzner's switch");
    expect(hetznerCheck({ cloud: true, token: true, seen: { web: false }, seenAt: 1 }, used).reason).toBe("Visitors who go around Cloudflare still reach this server");
    expect(hetznerCheck({ cloud: true, token: true, seen: { web: true }, seenAt: 1 }, used)).toEqual({ state: "done", reason: "Only Cloudflare reaches the sites" });
    expect(hetznerCheck({ cloud: true, token: true, seen: { web: true, stillOpen: true }, seenAt: 1 }, used)).toEqual({ state: "todo", reason: "Another firewall at Hetzner still lets everyone reach the sites" });
  });

  test("without Cloudflare the step stays listed as not applying, and asks for no token", () => {
    const unused = () => false;
    const listed = { state: "na" as const, listed: true as const, reason: "Only for sites behind Cloudflare, which is not connected" };
    expect(hetznerCheck({ cloud: true, token: false, seen: {}, seenAt: null }, unused)).toEqual(listed);
    expect(hetznerCheck({ cloud: true, token: true, seen: { web: false }, seenAt: 1 }, unused)).toEqual(listed);
    // A switch already on is reported as it is.
    expect(hetznerCheck({ cloud: true, token: true, seen: { web: true }, seenAt: 1 }, unused).state).toBe("done");
    // Off the provider the step is omitted, and Cloudflare is never looked up.
    expect(hetznerCheck({ cloud: false, token: false, seen: {}, seenAt: null }, () => { throw new Error("looked up"); })).toEqual({ state: "na", reason: "This server is not on Hetzner Cloud" });
  });

  test("a site held to Cloudflare counts as using it", () => {
    const file = join(dir, "panel.sq3");
    const db = new Database(file, { create: true });
    db.run("CREATE TABLE site (domain_name TEXT, allow_traffic_from_cloudflare_only INTEGER)");
    db.run("INSERT INTO site VALUES ('a.example.com', 0)");
    expect(usesCloudflare(file)).toBe(false);
    db.run("INSERT INTO site VALUES ('b.example.com', 1)");
    expect(usesCloudflare(file)).toBe(true);
    db.run("ALTER TABLE site DROP COLUMN allow_traffic_from_cloudflare_only");
    expect(usesCloudflare(file)).toBe(false);
    db.close();
  });

  test("Action needed once repair has not read Hetzner with the saved token for an hour", () => {
    const now = 10 * HETZNER_QUIET_MS;
    const state = (seenAt: number | null, token = true) => ({ cloud: true, token, seen: { web: true }, seenAt });
    expect(hetznerActions(state(null), now)).toEqual([]);
    expect(hetznerActions(state(now - 20 * 60_000), now)).toEqual([]);
    expect(hetznerActions(state(now - 3 * HETZNER_QUIET_MS, false), now)).toEqual([]);
    const [item] = hetznerActions(state(now - 3 * HETZNER_QUIET_MS), now);
    expect(item).toMatchObject({ title: "Hetzner does not answer the saved token", href: "/addons/firewall/#hetzner-card" });
    expect(item!.reason).toStartWith("Firewall last read Hetzner 3 hours ago");
  });

  test("what the reader records: the vendor, a token, and the switches with when they were seen", () => {
    const paths = { vendor: join(dir, "vendor"), tokenFile: join(dir, "token.json"), syncFile: join(dir, "sync.json"), rootUid: uid };
    expect(hetznerSetupState({ paths })).toEqual({ cloud: false, token: false, seen: {}, seenAt: null });
    writeFileSync(paths.vendor, "Hetzner\n");
    privateFile(paths.tokenFile, { token: "a".repeat(64) });
    privateFile(paths.syncFile, { seen: { web: true, panel: false }, seenAt: 1234 });
    expect(hetznerSetupState({ paths })).toEqual({ cloud: true, token: true, seen: { web: true }, seenAt: 1234 });
  });
});

describe("Setup client and route contracts", () => {
  const setupClientSource = readFileSync(join(import.meta.dir, "../manager/setup-page.client.js"), "utf8");
  const appUiClientSource = readFileSync(join(import.meta.dir, "../lib/assets/app-ui.client.js"), "utf8");

  test("setupErrorPage returns an error status instead of an empty checklist", async () => {
    const res = setupErrorPage("gateway offline", null, { status: 502 });
    expect(res.status).toBe(502);
    const html = await res.text();
    expect(html).toContain("gateway offline");
    expect(html).not.toContain("No setup steps apply to this server");
  });

  test("every INLINE_ACTIONS endpoint matches a real addon route and payload contract", () => {
    const routeSources = new Map<string, string>();
    for (const [stepId, spec] of Object.entries(INLINE_ACTIONS)) {
      expect(setupStepIds()).toContain(stepId);
      const match = spec.url.match(/^\/addons\/([a-z-]+)(\/api\/[a-z-]+)$/);
      expect(match).not.toBeNull();
      const [, addon, route] = match!;
      if (addon === "system-tweaks") {
        const verb = `set-${route!.replace(/^\/api\//, "")}`;
        expect(isSwitchVerb(verb)).toBe(true);
        expect(typeof spec.body.enabled).toBe("boolean");
        continue;
      }
      if (!routeSources.has(addon!)) {
        routeSources.set(addon!, readFileSync(join(import.meta.dir, `../addons/${addon}/app/index.ts`), "utf8"));
      }
      expect(routeSources.get(addon!)!).toContain(`"${route}"`);
      if (addon === "panel-tweaks" && route === "/api/tweaks") {
        expect(typeof spec.body.autoSsl).toBe("boolean");
      }
    }
  });

  function loadSetupClient(stubs: Record<string, unknown>) {
    const names = [
      "setupSavePanelHostName",
      "setupApplyPasskeyOrigin",
      "setupReviewLines",
      "setupAnswerUsageSharing",
      "setupToggleUsageSharing",
    ];
    const baseGlobals: Record<string, unknown> = {
      CLP_ROOT: {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      window: {
        addEventListener: () => {},
        PublicKeyCredential: function () {},
        isSecureContext: true,
        matchMedia: () => ({ matches: false }),
      },
      navigator: { credentials: {} },
      announce: () => {},
      location: { protocol: "https:", hostname: "clp.example.com", port: "", origin: "https://clp.example.com", hash: "" },
      history: { replaceState: () => {} },
      CSS: { escape: (v: string) => v },
      csrf: () => "tok",
      notify: () => {},
      confirmAction: async () => false,
      fetch: async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }),
      localStorage: { setItem: () => {} },
      ...stubs,
    };
    const keys = Object.keys(baseGlobals);
    const fn = new Function(...keys, `${setupClientSource}\nreturn { ${names.join(", ")} };`);
    return fn(...keys.map((k) => baseGlobals[k])) as {
      setupSavePanelHostName: (name: string, source?: { disabled: boolean }) => Promise<void>;
      setupApplyPasskeyOrigin: () => void;
      setupAnswerUsageSharing: (button: unknown) => Promise<void>;
      setupToggleUsageSharing: (input: { checked: boolean; disabled: boolean }) => Promise<void>;
    };
  }

  test("setupSavePanelHostName requires explicit confirmation for DNS reviews and rejects blocked plans", async () => {
    const fetches: { url: string; body: unknown }[] = [];
    const notices: { msg: string; kind: string }[] = [];
    const confirms: Record<string, unknown>[] = [];
    let acceptConfirm = false;
    let planReply: Record<string, unknown> = {
      ok: true,
      data: {
        review: {
          token: "rev-1",
          title: "Review DNS change",
          text: "Replaces existing A record",
          confirmLabel: "Apply",
          danger: true,
          blocked: false,
          sites: [{ domain: "panel.example.com", problems: [], changes: [{ action: "update", subject: "A panel.example.com", detail: "203.0.113.10", before: "198.51.100.5" }] }],
        },
      },
    };
    const client = loadSetupClient({
      notify: (msg: string, kind: string) => notices.push({ msg, kind }),
      confirmAction: async (opts: Record<string, unknown>) => { confirms.push(opts); return acceptConfirm; },
      fetch: async (url: string, init?: { body?: string }) => {
        fetches.push({ url, body: init?.body ? JSON.parse(init.body) : null });
        if (url === "/addons/dns/api/panel-host") return new Response(JSON.stringify(planReply), { status: 200 });
        if (url === "/addons/dns/api/confirm") return new Response(JSON.stringify({ ok: true, data: { notice: "Applied." } }), { status: 200 });
        return new Response(JSON.stringify({ ok: true, data: { html: "", show: true, attention: false } }), { status: 200 });
      },
    });

    // Declining confirmation never posts to /confirm.
    const btn1 = { disabled: false };
    await client.setupSavePanelHostName("panel.example.com", btn1);
    expect(confirms.length).toBe(1);
    expect(confirms[0]!.danger).toBe(true);
    expect(fetches.map((entry) => entry.url)).toEqual(["/addons/dns/api/panel-host"]);
    expect(btn1.disabled).toBe(false);
    expect(notices).toEqual([]);

    // Accepting confirmation posts the review token.
    acceptConfirm = true;
    const btn2 = { disabled: false };
    await client.setupSavePanelHostName("panel.example.com", btn2);
    expect(fetches.map((entry) => entry.url)).toEqual(["/addons/dns/api/panel-host", "/addons/dns/api/panel-host", "/addons/dns/api/confirm"]);
    expect(notices.at(-1)).toEqual({ msg: "Applied.", kind: "ok" });

    // A blocked review reports an error and never confirms or claims Saved.
    fetches.length = 0;
    notices.length = 0;
    confirms.length = 0;
    planReply = {
      ok: true,
      data: {
        review: {
          token: "",
          title: "Cannot apply",
          text: "Zone not found in Cloudflare.",
          confirmLabel: "Apply",
          danger: false,
          blocked: true,
          sites: [{ domain: "panel.example.com", problems: ["No matching zone"], changes: [] }],
        },
      },
    };
    const btn3 = { disabled: false };
    await client.setupSavePanelHostName("panel.example.com", btn3);
    expect(confirms.length).toBe(0);
    expect(fetches.map((entry) => entry.url)).toEqual(["/addons/dns/api/panel-host"]);
    expect(notices[0]?.kind).toBe("error");
    expect(notices[0]?.msg).toContain("Zone not found");
    expect(notices[0]?.msg).not.toContain("Saved");
    expect(btn3.disabled).toBe(false);
  });

  test("setupApplyPasskeyOrigin keeps the row title visible, requires https, and skips unlocking when a different customDomain exists", () => {
    const run = (customDomain: { name: string; issued: boolean } | null, protocol = "https:") => {
      const box = { hidden: false };
      const head = { hidden: true };
      const note = { textContent: "" };
      const blocked = { hidden: true, querySelector: (sel: string) => (sel === "[data-setup-passkey-note]" ? note : null) };
      const stateNode = { textContent: JSON.stringify({ context: { customDomain } }) };
      const client = loadSetupClient({
        CLP_ROOT: {
          getElementById: (id: string) => (id === "clp-setup-state" ? stateNode : null),
          querySelector: (sel: string) => {
            if (sel === '[data-setup-panel="passkeys"] [data-setup-passkey-blocked]') return blocked;
            if (sel === '[data-setup-panel="passkeys"] [data-setup-blocked-box]') return box;
            if (sel === '[data-setup-panel="passkeys"] [data-setup-passkey-head]') return head;
            return null;
          },
          querySelectorAll: () => [],
        },
        location: { protocol, hostname: "tunnel.example.dev", port: "", origin: `${protocol}//tunnel.example.dev`, hash: "" },
      });
      client.setupApplyPasskeyOrigin();
      return { box, head, blocked, note };
    };

    const proxyOnly = run(null);
    expect(proxyOnly.box.hidden).toBe(true);
    expect(proxyOnly.head.hidden).toBe(false);
    expect(proxyOnly.blocked.hidden).toBe(false);
    expect(proxyOnly.note.textContent).toContain("https://tunnel.example.dev");

    const plainHttp = run(null, "http:");
    expect(plainHttp.box.hidden).toBe(false);
    expect(plainHttp.head.hidden).toBe(true);
    expect(plainHttp.blocked.hidden).toBe(true);

    const mismatched = run({ name: "panel.example.com", issued: false });
    expect(mismatched.box.hidden).toBe(false);
    expect(mismatched.head.hidden).toBe(true);
    expect(mismatched.blocked.hidden).toBe(true);
  });

  test("hostSpecific checks still omit na steps when their addon is disabled, and blocked steps honor saved skips and partial unlocks", async () => {
    const step = (id: string, check: SetupStep["check"], extra: Partial<SetupStep> = {}): SetupStep =>
      ({ id, title: id, href: `/${id}`, check, ...extra });
    const source = {
      core: [],
      addons: [{
        name: "firewall", title: "Firewall", enabled: false, steps: [
          step("hetzner-firewall", () => ({ state: "na", reason: "not on cloud" }), { hostSpecific: true }),
          step("netcup-firewall", () => ({ state: "todo", reason: "no token" }), { hostSpecific: true }),
          step("leftover", () => ({ state: "done", reason: "left by an addon that is off" }), { hostSpecific: true }),
        ],
      }, {
        name: "dns", title: "DNS", enabled: true, steps: [
          step("dns-connection", () => ({ state: "todo", reason: "a" })),
          step("panel-hostname", () => ({ state: "todo", reason: "b" })),
          step("panel-gate", () => ({ state: "todo", reason: "c" }), { requires: ["dns-connection", "panel-hostname"] }),
        ],
      }],
    };
    const items = await setupSteps({}, source);
    expect(items.find((entry) => entry.id === "hetzner-firewall")).toBeUndefined();
    expect(items.find((entry) => entry.id === "leftover")).toMatchObject({ state: "todo", reason: "Firewall is off" });
    expect(items.find((entry) => entry.id === "netcup-firewall")).toMatchObject({ state: "todo", reason: "Firewall is off" });

    // The gate requires both, and names both.
    const htmlPartial = setupPanelHtml({ off: false, guides: ["domain"], actions: [], steps: items });
    expect(htmlPartial).toContain("Needs dns-connection and panel-hostname<");

    // Skipping every open step ends the guide, the locked one with it.
    const file = join(dir, "setup-blocked-skip.json");
    changeSetupPrefs("admin", { skip: "netcup-firewall" }, file);
    changeSetupPrefs("admin", { skip: "dns-connection" }, file);
    changeSetupPrefs("admin", { skip: "panel-hostname" }, file);
    const waitingView = await setupView("admin", file, source);
    expect(finishedGuides({ ...waitingView, guides: ["domain", "cloudflare"] })).toEqual(["domain", "cloudflare"]);

    // A saved skip on a blocked step shows as skipped with Undo.
    changeSetupPrefs("admin", { skip: "panel-gate" }, file);
    const skippedBlocked = await setupView("admin", file, source);
    expect(skippedBlocked.steps.find((entry) => entry.id === "panel-gate")?.state).toBe("skipped");
  });

  test("section-shell resolves direct hashes, inner anchors, and survives repaints", () => {
    const start = appUiClientSource.indexOf("const clpActiveSections = {};");
    const end = appUiClientSource.indexOf("window.addEventListener('hashchange'", start);
    const snippet = appUiClientSource.slice(start, end);
    const attrs = (el: { _attrs: Record<string, string> }) => ({
      setAttribute: (k: string, v: string) => { el._attrs[k] = v; },
      removeAttribute: (k: string) => { delete el._attrs[k]; },
      getAttribute: (k: string) => el._attrs[k] ?? null,
    });
    const makePanel = (id: string) => ({ dataset: { sectionPanel: id }, hidden: false });
    const makeTab = (id: string) => {
      const classes = new Set<string>();
      const obj = { dataset: { sectionTab: id }, _attrs: {} as Record<string, string>, classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)), has: (c: string) => classes.has(c) } };
      return Object.assign(obj, attrs(obj));
    };
    const makeShell = () => {
      const panels = [makePanel("sites"), makePanel("settings")];
      const tabs = [makeTab("sites"), makeTab("settings")];
      const innerAnchor = { id: "dns-panel-host", scrolled: false, scrollIntoView: () => { innerAnchor.scrolled = true; }, closest: () => panels[1] };
      const shell = {
        dataset: { sectionShell: "dns", defaultSection: "sites" } as Record<string, string>,
        querySelector: (sel: string) => {
          const m = sel.match(/\[data-section-panel="([^"]+)"\]/);
          return m ? panels.find((p) => p.dataset.sectionPanel === m[1]) ?? null : null;
        },
        querySelectorAll: (sel: string) => (sel === "[data-section-panel]" ? panels : sel === "[data-section-tab]" ? tabs : []),
        contains: (node: unknown) => node === innerAnchor || panels.includes(node as never) || tabs.includes(node as never),
        addEventListener: () => {},
        dispatchEvent: () => true,
      };
      return { shell, panels, tabs, innerAnchor };
    };

    let currentHash = "#dns-panel-host";
    let active = makeShell();
    const fn = new Function(
      "CLP_ROOT", "document", "location", "history", "CustomEvent", "clpHoldSelectWidths",
      `${snippet}\nreturn { clpResolveSection, clpActivateSection, initSectionShells };`,
    );
    const api = fn(
      { querySelectorAll: () => [active.shell] },
      { getElementById: (id: string) => (id === "dns-panel-host" ? active.innerAnchor : null), addEventListener: () => {} },
      { get hash() { return currentHash; } },
      { replaceState: (_s: unknown, _t: string, url: string) => { currentHash = url; } },
      class CustomEvent { constructor(public type: string, public init?: unknown) {} },
      () => {},
    ) as {
      clpResolveSection: (shell: unknown, hash: string) => string;
      clpActivateSection: (shell: unknown, tabId: string, push: boolean) => void;
      initSectionShells: (root?: unknown) => void;
    };

    // Inner anchor activates owning section and scrolls.
    api.initSectionShells();
    expect(active.panels[0]!.hidden).toBe(true);
    expect(active.panels[1]!.hidden).toBe(false);
    expect(active.innerAnchor.scrolled).toBe(true);

    // Repaint with no hash preserves last active section for that shell key.
    currentHash = "";
    active = makeShell();
    api.initSectionShells();
    expect(active.panels[0]!.hidden).toBe(true);
    expect(active.panels[1]!.hidden).toBe(false);
  });

  test("on a phone, four sections or more are a menu that opens from the chosen one's name", () => {
    const tabs = ["Sites", "Edge & cache", "Access", "Log"].map((label, index) => ({ id: `s${index}`, label, count: index, content: "x" }));
    expect(sectionShellHtml("fw", "Firewall sections", tabs)).toContain('<span>Sites</span><span class="visually-hidden">(Firewall sections)</span>');
    expect(sectionShellHtml("few", "Few", tabs.slice(1))).not.toContain("section-pick");
    const { page, document } = newPage();
    page.body.innerHTML = sectionShellHtml("fw", "Firewall sections", tabs);
    const [shell, pick] = [page.body.querySelector(".section-shell")!, page.body.querySelector(".section-pick")!];
    Object.assign(shell, { dispatchEvent: () => true });
    expect(page.body.querySelector(`[id="${pick.getAttribute("aria-controls")}"]`)!.className).toBe("section-nav");
    const start = appUiClientSource.indexOf("const clpActiveSections = {};");
    const closedOther: boolean[] = [];
    const location = { hash: "#s1" };
    new Function("CLP_ROOT", "document", "location", "history", "CustomEvent", "clpHoldSelectWidths", "clpOpenMenu",
      `${appUiClientSource.slice(start, appUiClientSource.indexOf("window.addEventListener('hashchange'", start))}\ninitSectionShells();`)(
      document, document, location, { replaceState: (_s: unknown, _t: string, url: string) => { location.hash = url; } }, class {}, () => {}, (open: boolean) => closedOther.push(open));
    const at = () => [pick.querySelector("span")!.textContent, pick.getAttribute("aria-expanded"), location.hash];
    const send = (el: El, type: string, event: object = {}) => el.listeners[type]!.forEach((listen) => listen({ preventDefault() {}, ...event }));
    const press = (target: El) => { send(page.body, "pointerdown", { target }); if (shell.contains(target)) send(shell, "click", { target }); };

    expect(at()).toEqual(["Edge & cache", "false", "#s1"]);
    press(pick);
    expect(at()).toEqual(["Edge & cache", "true", "#s1"]);
    // One menu at a time, the header's included.
    expect(closedOther).toEqual([false]);
    const access = page.body.querySelector('[data-section-tab="s2"]')!;
    access.focus();
    press(access);
    expect(at()).toEqual(["Access", "false", "#s2"]);
    expect(page.active).toBe(pick);
    press(pick);
    press(page.body);
    expect(at()[1]).toBe("false");
    press(pick);
    page.active = page.body;
    send(page.body, "keydown", { key: "Escape" });
    expect(at()[1]).toBe("false");
    // Only a focus that was in the menu comes back to its button.
    expect(page.active).toBe(page.body);
  });

  test("usage sharing card renders at top while unanswered and collapses to a bottom toggle once answered", async () => {
    const step = { id: "updates", title: "One", href: "/addons/x/", addon: null, state: "todo" as const, reason: "r" };
    const payload = {
      version: "2.5.0", channel: "stable" as const, arch: "x64",
      usage: { id: "3f9c1e7a2b6d4058a1c9e0f7b2d4a6c8", cloudpanel: "2.5.4", addons: ["dns", "system-tweaks"], activity: { dns: { list: 3 } } },
    };

    const unanswered = setupPanelHtml({
      off: false, actions: [], steps: [step],
      usageSharing: { answered: false, enabled: false, lastSentAt: null, payload },
    });
    expect(unanswered).toContain("Help decide which addons get maintained");
    expect(unanswered).toContain("never shared with third parties");
    expect(unanswered.toLowerCase()).not.toContain("telemetry");
    expect(unanswered).toContain(compactJson(payload).replaceAll('"', "&quot;"));
    expect(compactJson(payload)).toContain('"addons": ["dns", "system-tweaks"]');
    expect(JSON.parse(compactJson(payload))).toEqual(payload);
    expect(unanswered).toContain('<summary>Show exactly what is sent</summary><pre class="setup-share-payload">');
    expect(unanswered).toContain('data-setup-share="on">Share usage</button>');
    expect(unanswered).toContain('data-setup-share="off">Don\'t share</button>');
    expect(unanswered).not.toContain('btn-primary" type="button" data-setup-share');
    expect(unanswered.indexOf("setup-share")).toBeLessThan(unanswered.indexOf("setup-sheet"));
    expect(unanswered).not.toContain("setup-share-line");

    const answeredOn = setupPanelHtml({
      off: false, actions: [], steps: [step],
      usageSharing: { answered: true, enabled: true, lastSentAt: null, payload },
    });
    expect(answeredOn).not.toContain("Help decide which addons get maintained");
    expect(answeredOn).toContain("setup-share-line");
    expect(answeredOn).toContain('aria-label="Share addon usage" checked');
    expect(answeredOn.indexOf("setup-share-line")).toBeGreaterThan(answeredOn.indexOf("setup-sheet"));

    const answeredOff = setupPanelHtml({
      off: false, actions: [], steps: [step],
      usageSharing: { answered: true, enabled: false, lastSentAt: null, payload },
    });
    expect(answeredOff).toContain('aria-label="Share addon usage" onchange');
    expect(answeredOff).not.toContain("&quot;usage&quot;");
    expect(answeredOn).toContain("&quot;usage&quot;");

    const fetches: { url: string; body: unknown; csrf: string | undefined }[] = [];
    const notices: { msg: string; kind: string }[] = [];
    const said: string[] = [];
    let shouldFail = false;
    const client = loadSetupClient({
      notify: (msg: string, kind: string) => notices.push({ msg, kind }),
      announce: (msg: string) => said.push(msg),
      fetch: async (url: string, init?: { body?: string; headers?: Record<string, string> }) => {
        fetches.push({ url, body: init?.body ? JSON.parse(init.body) : null, csrf: init?.headers?.["X-CLP-Addons-CSRF"] });
        if (shouldFail) return new Response(JSON.stringify({ ok: false, error: "denied" }), { status: 400 });
        if (url === "/addons/api/usage-sharing") return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
        return new Response(JSON.stringify({ ok: true, data: { html: "", show: true, attention: false } }), { status: 200 });
      },
    });

    const answerButtons: { disabled: boolean; dataset: { setupShare: string } }[] = [];
    const parentNode = { querySelectorAll: () => answerButtons };
    answerButtons.push({ disabled: false, dataset: { setupShare: "on" } }, { disabled: false, dataset: { setupShare: "off" } });
    await client.setupAnswerUsageSharing({ dataset: answerButtons[0]!.dataset, parentNode });
    expect(fetches[0]).toEqual({ url: "/addons/api/usage-sharing", body: { enabled: true, first: true }, csrf: "tok" });
    expect([said, notices]).toEqual([["The daily update check now shares addon usage."], []]);
    await client.setupAnswerUsageSharing({ dataset: answerButtons[1]!.dataset, parentNode });
    expect(fetches.find((fetched, index) => index > 0 && fetched.url === "/addons/api/usage-sharing")?.body).toEqual({ enabled: false, first: true });

    shouldFail = true;
    const toggle = { checked: false, disabled: false };
    await client.setupToggleUsageSharing(toggle);
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(notices.at(-1)).toEqual({ msg: "denied", kind: "error" });
  });
});
