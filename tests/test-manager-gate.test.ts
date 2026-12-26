// The manager's request gate. What is pinned here is an ordering, not a route:
// authentication runs before any route, the liveness probe included.
import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runManagerJob, type ManagerOps } from "../manager/action";
import * as managerServer from "../manager/server";
import { serveOptions } from "../manager/server";
import { cachedChecks, changeSetupPrefs, clearSetupChecksCache, setupView } from "../manager/setup";
import { accessPreviewPage } from "../manager/views";
import { CLI_VERSION } from "../lib/version";

const repo = join(import.meta.dir, "..");

/**
 * Drive `handleRequest` in a subprocess with the session gate replaced, where
 * `auth` is what that gate reports. Everything past it records being reached.
 */
function probe(
  auth: { user: string; roles: string[] } | null,
  requests: Array<{ path: string; method?: string; headers?: Record<string, string>; body?: string }> = [
    { path: "/addons/health" }, { path: "/addons/" }, { path: "/addons/stager/" }, { path: "/addons/api/update" },
  ],
  // Resolve mounts instead of recording the attempt, so a request that is let
  // past the gate reaches the addon's own handler. No addon is installed here,
  // so the real splitMount would answer null for every path.
  dispatchMounts = false,
  // What the root gateway answers, by `addon:verb`; anything else fails.
  gateway: Record<string, unknown> = {},
  version?: string,
  /** The addons that are on, by their config file; what this machine has when left out. */
  enabled?: string[],
): Array<Record<string, unknown>> {
  const script = `
import { mock } from "bun:test";

const reached = [];
const realSso = await import("./lib/sso-auth.ts");
mock.module("./lib/sso-auth.ts", () => ({
  ...realSso,
  authenticateRequest: async () => {
    const auth = ${JSON.stringify(auth)};
    return auth
      ? { auth }
      : { auth: null, response: new Response(null, { status: 302, headers: { Location: "/login" } }) };
  },
}));
const realUpdateCheck = await import("./lib/update-check.ts");
mock.module("./lib/update-check.ts", () => ({
  ...realUpdateCheck,
  savedUpdate: () => { reached.push("update-check"); return null; },
}));
const realGateway = await import("./lib/gateway-client.ts");
mock.module("./lib/gateway-client.ts", () => ({
  ...realGateway,
  callGatewayAction: async (addon, verb, args) => {
    reached.push("gateway");
    reached.push(["gateway", addon, verb, ...(args || [])].join(" "));
    return ${JSON.stringify(gateway)}[addon + ":" + verb] ?? { ok: false, error: "no gateway in this test" };
  },
}));
const enabled = ${JSON.stringify(enabled ?? null)};
if (enabled) {
  const realCatalog = await import("./addons/catalog.ts");
  mock.module("./addons/catalog.ts", () => ({ ...realCatalog, addonEnabled: (spec) => enabled.some((name) => realCatalog.ADDONS[name] === spec) }));
}
// Nothing here reaches the network: a WordPress.org search answers no plugins.
globalThis.fetch = async () => { reached.push("fetch"); return Response.json({ plugins: [] }); };
mock.module("./lib/mount.ts", () => ({
  ADDONS_BASE_PATH: "/addons",
  mountPath: (addon) => "/addons/" + addon,
  splitMount: (path) => {
    reached.push("addon-dispatch");
    if (!${JSON.stringify(dispatchMounts)}) return null;
    const match = /^\\/([^/]+)(\\/.*)?$/.exec(path);
    return match ? { addon: match[1], rest: match[2] || "/" } : null;
  },
}));

const { handleRequest } = await import("./manager/server.ts");

const out = [];
for (const { path, method, headers, body: requestBody } of ${JSON.stringify(requests)}) {
  reached.length = 0;
  const res = await handleRequest(new Request("https://panel.example" + path, { method: method || "GET", headers, body: requestBody }), {});
  let body = null;
  const text = await res.text();
  try { body = JSON.parse(text); } catch (e) { /* the page is HTML */ }
  const addons = /<(?:a|button) [^>]*class="[^"]*clp-addon-nav[ "][^>]*>/.exec(text)?.[0] ?? null;
  const menu = [.../<div [^>]*id="clp-addons-menu"[^]*?<\\/div>/.exec(text)?.[0].matchAll(/<a ([^>]*)>([^<]*)/g) ?? []].filter((entry) => !/ hidden/.test(entry[1])).map((entry) => entry[2]).join(" ");
  const kept = /clpGuide\\.badge\\((\\{.*?\\})\\);clpGuide/.exec(text)?.[1] ?? null;
  out.push({ path, method: method || "GET", status: res.status, location: res.headers.get("location"), setCookie: res.headers.get("set-cookie"), body, addons, menu, kept, html: text.startsWith("<!doctype html>"), reached: [...reached] });
}
console.log(JSON.stringify(out));
`;
  const run = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf-8", env: { ...process.env, ...(version ? { CLP_ADDONS_VERSION: version } : {}) } });
  if (run.status !== 0) throw new Error(run.stderr || "gate probe failed");
  return JSON.parse(run.stdout.trim().split("\n").at(-1)!);
}

test("no route answers before the session gate", () => {
  for (const result of probe(null)) {
    expect(result.status, `${result.path} must redirect an anonymous caller`).toBe(302);
    expect(result.location).toBe("/login");
    expect(result.body).toBeNull();
    expect(result.reached, `${result.path} ran work before authenticating`).toEqual([]);
  }
});

test("an authenticated non-administrator gets no further than the gate", () => {
  for (const result of probe({ user: "someone", roles: ["ROLE_USER"] })) {
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ ok: false, error: "administrator role required" });
    expect(result.reached).toEqual([]);
  }
});

// The one carve-out in the blanket gate. The routes it lets past answer for
// themselves, whatever they then decide; the neighbouring routes of the same
// addons show it is those routes only.
test("a non-administrator reaches only the named self-scoped routes", () => {
  const results = probe({ user: "someone", roles: ["ROLE_USER"] }, [
    { path: "/addons/wp-tools/api/sign-in", method: "POST" },
    { path: "/addons/wp-tools/api/session" },
    { path: "/addons/wp-tools/api/site-kind" },
    { path: "/addons/wp-tools/api/site-kind", method: "POST" },
    { path: "/addons/wp-tools/", method: "GET" },
    { path: "/addons/wp-tools/api/remove", method: "POST" },
    { path: "/addons/wp-tools/api/sign-in", method: "GET" },
      // Uploading a plugin, and who may choose them, stay administrators'.
    { path: "/addons/wp-tools/api/plugin-upload", method: "POST" },
    { path: "/addons/wp-tools/api/plugin-discard", method: "POST" },
    { path: "/addons/wp-tools/api/new-site-settings", method: "POST" },
    { path: "/addons/wp-tools/api/plugin-search" },
    { path: "/addons/wp-tools/api/new-site", method: "POST" },
    { path: "/addons/wp-tools/api/new-site-status" },
    { path: "/addons/panel-tweaks/api/panel" },
    { path: "/addons/dns/api/session" },
    { path: "/addons/dns/api/provision", method: "POST" },
    { path: "/addons/dns/api/site" },
    { path: "/addons/dns/api/site", method: "POST" },
    { path: "/addons/dns/" },
    { path: "/addons/dns/api/check", method: "POST" },
    { path: "/addons/dns/api/provision", method: "GET" },
    { path: "/addons/dns/api/session", method: "POST" },
    { path: "/addons/dns/api/provision-extra", method: "POST" },
    { path: "/addons/panel-tweaks/", method: "GET" },
    { path: "/addons/panel-tweaks/api/tweaks", method: "POST" },
  ], true);
  const gated = { ok: false, error: "administrator role required" };
  const dispatched = results.filter((result) => !Bun.deepEquals(result.body, gated));
  expect(dispatched.map((result) => `${result.method} ${result.path}`)).toEqual([
    "POST /addons/wp-tools/api/sign-in",
    "GET /addons/wp-tools/api/session",
    "GET /addons/wp-tools/api/site-kind",
    "GET /addons/wp-tools/api/plugin-search",
    "POST /addons/wp-tools/api/new-site",
    "GET /addons/wp-tools/api/new-site-status",
    "GET /addons/panel-tweaks/api/panel",
    "GET /addons/dns/api/session",
    "POST /addons/dns/api/provision",
    "GET /addons/dns/api/site",
  ]);
  for (const result of results) {
    // Nothing else the manager does runs for this session, dispatched or not.
    expect(result.reached).not.toContain("update-check");
  }
  for (const result of results.filter((item) => !dispatched.includes(item))) {
    expect(result.status).toBe(403);
  }
});

// With no access.json on disk, defaults grant Git Deploy and Instatic (Site Write)
// to Site Managers while keeping Git's fleet view and all other addons behind the gate.
test("a site manager reaches default delegated routes and nothing else", () => {
  const results = probe({ user: "manager", roles: ["ROLE_SITE_MANAGER"] }, [
    { path: "/addons/git/" },
    { path: "/addons/git/?domain=example.com&embed=0" },
    { path: "/addons/git/api/sites" },
    { path: "/addons/instatic/new" },
    { path: "/addons/instatic/api/instances", method: "POST", headers: {
      Origin: "https://panel.example", Host: "panel.example",
      Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test",
    }, body: JSON.stringify({ domain: "bad", tag: "0.0.20" }) },
    { path: "/addons/instatic/api/instances/example.com/restart", method: "POST" },
    { path: "/addons/instatic/api/jobs/invalid" },
    { path: "/addons/stager/" },
    { path: "/addons/access" },
    { path: "/addons/access/preview?user=someone&addon=dns&domain=example.com" },
    { path: "/addons/" },
    { path: "/addons/api/update", method: "POST" },
  ], true);
  const answered = results.filter((result) => result.status !== 403);
  // The addons answer for themselves, even when their data source fails or
  // their input validation refuses the request; Git fleet stays admin-only.
  expect(answered.map((result) => `${result.method} ${result.path}`)).toEqual([
    "GET /addons/git/?domain=example.com&embed=0",
    "GET /addons/git/api/sites",
    "GET /addons/instatic/new",
    "POST /addons/instatic/api/instances",
    "GET /addons/instatic/api/jobs/invalid",
  ]);
  const gitFleet = results.find((result) => result.path === "/addons/git/")!;
  expect(gitFleet.status).toBe(403);
  expect(gitFleet.body).toEqual({ ok: false, error: "administrator role required" });
  const accessPage = results.find((result) => result.path === "/addons/access")!;
  expect(accessPage.status).toBe(403);
  const previewPage = results.find((result) => typeof result.path === "string" && result.path.startsWith("/addons/access/preview"))!;
  expect(previewPage.status).toBe(403);
  const create = results.find((result) => result.path === "/addons/instatic/api/instances")!;
  expect(create.status).toBe(400);
  expect(create.body).toEqual({ ok: false, error: "domain is not a valid hostname" });
  const restart = results.find((result) => result.path === "/addons/instatic/api/instances/example.com/restart")!;
  expect(restart.status).toBe(403);
  expect(restart.body).toEqual({ ok: false, error: "missing Origin header" });
  for (const result of results) {
    expect(result.reached).not.toContain("update-check");
  }
});

// The plugin picker on CloudPanel's new-site form, which site managers use
// too. The gate lets a site manager through to these three routes by name and
// no further; the switch is root's, so it is the gateway's answer here.
test("a site manager reaches the plugin picker's routes, and root's switch decides", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const requests = [
    { path: "/addons/wp-tools/api/new-site", method: "POST", headers: csrf,
      body: JSON.stringify({ domain: "new.example.com", plugins: [{ slug: "woocommerce", activate: true }] }) },
    { path: "/addons/wp-tools/api/new-site", method: "POST", headers: csrf,
      body: JSON.stringify({ domain: "new.example.com", uploads: [{ id: "0".repeat(32), activate: true }] }) },
    { path: "/addons/wp-tools/api/plugin-search?q=woo" },
    { path: "/addons/wp-tools/api/new-site-status?job=20261029T192025Z-4a8d82" },
    { path: "/addons/wp-tools/api/plugin-upload", method: "POST", headers: csrf, body: "PK" },
    { path: "/addons/wp-tools/api/plugin-discard", method: "POST", headers: csrf, body: JSON.stringify({ id: "0".repeat(32) }) },
    { path: "/addons/wp-tools/api/new-site-settings", method: "POST", headers: csrf, body: JSON.stringify({ siteManagers: true }) },
    { path: "/addons/wp-tools/" },
  ];
  const off = "an administrator has not let site managers choose plugins for new sites";
  const statuses = (gateway: Record<string, unknown>) => {
    const results = probe({ user: "manager", roles: ["ROLE_SITE_MANAGER"] }, requests, true, gateway);
    for (const result of results) expect(result.reached).not.toContain("update-check");
    return results;
  };

  const refused = statuses({
    "wp-tools:new-site": { ok: false, error: off },
    "wp-tools:new-site-access": { ok: false, error: off },
    "wp-tools:new-site-status": { ok: false, error: "no such job" },
  });
  expect(refused.map((result) => result.status)).toEqual([400, 403, 403, 404, 403, 403, 403, 403]);
  expect(refused[0]!.body).toEqual({ ok: false, error: off });
  // Root is told whose request it is; a zip is refused before root is asked.
  expect(refused[0]!.reached).toContain("gateway wp-tools new-site --domain=new.example.com --plugins=woocommerce:1 --as-user=manager");
  expect(refused[1]!.reached).not.toContain("gateway");
  expect(refused[2]!.reached).toContain("gateway wp-tools new-site-access --as-user=manager");
  expect(refused[2]!.reached).not.toContain("fetch");
  expect(refused[3]!.reached).toContain("gateway wp-tools new-site-status --job=20261029T192025Z-4a8d82 --as-user=manager");
  // Uploading, discarding, the switch itself and the addon's page stay behind the gate.
  for (const result of refused.slice(4)) {
    expect(result.body).toEqual({ ok: false, error: "administrator role required" });
    expect(result.reached).not.toContain("gateway");
  }

  const allowed = statuses({
    "wp-tools:new-site": { ok: true, data: { job: { id: "20261029T192025Z-4a8d82" } } },
    "wp-tools:new-site-access": { ok: true, data: { uploads: false, automatic: ["mainwp-child"] } },
    "wp-tools:new-site-status": { ok: true, data: { job: { id: "20261029T192025Z-4a8d82", state: "running" } } },
  });
  expect(allowed.map((result) => result.status)).toEqual([200, 403, 200, 200, 403, 403, 403, 403]);
  expect(allowed[2]!.reached).toContain("fetch");
  expect(allowed[2]!.body).toEqual({ ok: true, data: { plugins: [], automatic: ["mainwp-child"] } });
});

test("an ordinary user cannot create or manage Instatic sites", () => {
  for (const result of probe({ user: "someone", roles: ["ROLE_USER"] }, [
    { path: "/addons/instatic/" },
    { path: "/addons/instatic/new" },
    { path: "/addons/instatic/api/instances", method: "POST" },
    { path: "/addons/instatic/api/instances/example.com/delete", method: "POST" },
    { path: "/addons/instatic/api/jobs/20260910T093000Z-a1b2c3/events" },
  ], true)) {
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ ok: false, error: "administrator role required" });
    expect(result.reached).toEqual([]);
  }
});

test("an addon that is not installed answers 404 to an administrator and 403 to anyone else", () => {
  // Panel Tweaks' completion script reads exactly these as "DNS is not installed".
  const session = [{ path: "/addons/dns/api/session" }];
  expect(probe({ user: "admin", roles: ["ROLE_ADMIN"] }, session)[0]!.status).toBe(404);
  expect(probe({ user: "someone", roles: ["ROLE_USER"] }, session)[0]!.status).toBe(403);
  expect(probe({ user: "manager", roles: ["ROLE_SITE_MANAGER"] }, session)[0]!.status).toBe(403);
});

test("a browser asking for an addon that is off lands on its row, an unknown address is a page, administrators only", () => {
  const headers = { accept: "text/html,application/xhtml+xml" };
  const pages = [{ path: "/addons/dns/", headers }, { path: "/addons/no-such-addon/", headers }];
  const answers = probe({ user: "admin", roles: ["ROLE_ADMIN"] }, pages);
  expect(answers.map((answer) => [answer.status, answer.location, answer.html])).toEqual([[303, "/addons/#addon-dns", false], [404, null, true]]);
  for (const answer of probe({ user: "someone", roles: ["ROLE_USER"] }, pages)) {
    expect(answer.status).toBe(403);
    expect(answer.html).toBe(false);
  }
  // An addon that is on answers for its own addresses; a miss there is the same page.
  const under = [{ path: "/addons/git/no-such-page/x", headers }, { path: "/addons/git/no-such-page/x" }];
  expect(probe({ user: "admin", roles: ["ROLE_ADMIN"] }, under, true).map((answer) => [answer.status, answer.html])).toEqual([[404, true], [404, false]]);
  // A script's request, and a changing one, still read JSON.
  expect(probe({ user: "admin", roles: ["ROLE_ADMIN"] }, [{ path: "/addons/dns/" }])[0]!.body).toEqual({ ok: false, error: "not found" });
});

test("an administrator reaches the probe and the routes behind it", () => {
  const results = probe({ user: "admin", roles: ["ROLE_ADMIN"] });
  const health = results.find((result) => result.path === "/addons/health")!;
  expect(health.status).toBe(200);
  expect(health.body).toEqual({ ok: true, service: "clp-addons" });
  // Answered before the update check: it is polled once a second on restart.
  expect(health.reached).toEqual([]);

  const index = results.find((result) => result.path === "/addons/")!;
  expect(index.status).toBe(200);
  expect(index.reached).toContain("update-check");
});

test("only a request that draws a page asks for the logos and the update notice", () => {
  const { drawsPage } = managerServer;
  for (const path of ["/", "/setup", "/access/preview", "/update", "/stager", "/stager/new", "/stager/jobs/abc", "/git", "/terminal/root"]) {
    expect(drawsPage("GET", path), path).toBe(true);
  }
  for (const path of ["/health", "/api/setup/guide", "/api/jobs/1/events", "/git/api/sites", "/terminal/assets/app.js", "/panel-tweaks/branding/a.png", "/dns/fragment"]) {
    expect(drawsPage("GET", path), path).toBe(false);
  }
  expect(drawsPage("POST", "/")).toBe(false);

  const [update, api] = probe({ user: "admin", roles: ["ROLE_ADMIN"] }, [{ path: "/addons/api/update" }, { path: "/addons/git/api/sites" }], true);
  expect(update!.reached).toEqual(["update-check"]);
  expect(api!.reached).not.toContain("update-check");
});

// Recorded from a CloudPanel 2.5.4-3+clp-bookworm staging box:
//   curl -sk https://<panel>:8443/notloggedin
// A refusal under /addons has to be this response and no other, or the route is
// distinguishable from any other path the panel does not serve to a stranger.
const CLOUDPANEL_REDIRECT_SHA = "af7924f0101b882e16aab40bb87254cce1c58be1218b1153bae68d6f6121de49";

test("a refusal is byte-identical to the panel's own unauthenticated redirect", async () => {
  const { redirectToLogin } = await import("../lib/sso-auth");
  const res = redirectToLogin();
  const body = await res.text();

  expect(res.status).toBe(302);
  expect(Bun.CryptoHasher.hash("sha256", body, "hex")).toBe(CLOUDPANEL_REDIRECT_SHA);
  expect(res.headers.get("location")).toBe("/login");
  expect(res.headers.get("content-type")).toBe("text/html; charset=UTF-8");
  expect(res.headers.get("cache-control")).toBe("no-cache, private");
  // The header policy is what used to give this away; the panel sends none of it.
  for (const header of ["content-security-policy", "x-frame-options", "referrer-policy", "x-content-type-options"]) {
    expect(res.headers.get(header), `${header} is not on the panel's redirect`).toBeNull();
  }
});

/**
 * The push-to-deploy route is the one thing decided ahead of the gate. What it
 * must not become is a way to ask which sites have a webhook, so every refusal
 * it can produce has to be the response the gate would have sent anyway.
 */
function hookProbe(): Array<Record<string, unknown>> {
  const script = `
import { mock } from "bun:test";

const GOOD = "G".repeat(43);
const realSso = await import("./lib/sso-auth.ts");
mock.module("./lib/sso-auth.ts", () => ({
  ...realSso,
  authenticateRequest: async () => ({ auth: null, response: realSso.redirectToLogin() }),
}));
const realUpdateCheck = await import("./lib/update-check.ts");
mock.module("./lib/update-check.ts", () => ({ ...realUpdateCheck, savedUpdate: () => null }));

let calls = 0;
const realGateway = await import("./lib/gateway-client.ts");
mock.module("./lib/gateway-client.ts", () => ({
  ...realGateway,
  callGatewayAction: async (addon, verb, args, input) => {
    calls++;
    const token = JSON.parse(input ?? "{}").token;
    return token === GOOD
      ? { ok: true, data: { deployed: true, job: "20260919T120000Z-abcdef", outcome: "started a deployment" } }
      : { ok: false, error: "no delivery for this site" };
  },
  streamGatewayAction: () => ({ close() {} }),
}));

// The addon has to look installed; its config file is what the manager reads.
const realCatalog = await import("./addons/catalog.ts");
mock.module("./addons/catalog.ts", () => ({
  ...realCatalog,
  ADDONS: { ...realCatalog.ADDONS, git: { ...realCatalog.ADDONS.git, configFile: "./package.json" } },
}));

const { handleRequest } = await import("./manager/server.ts");

async function describe(label, req) {
  const before = calls;
  const res = await handleRequest(req, {});
  return {
    label,
    status: res.status,
    headers: [...res.headers].map(([name, value]) => name + ": " + value).sort(),
    body: await res.text(),
    gatewayCalls: calls - before,
  };
}

const base = "https://panel.example/addons/git/hook/www.example.com/";
const post = (token) => new Request(base + token, { method: "POST", body: "{}" });
const out = [
  await describe("valid", post(GOOD)),
  await describe("wrong", post("W".repeat(43))),
  await describe("malformed", post("nope")),
  await describe("get", new Request(base + GOOD)),
  await describe("stranger", new Request("https://panel.example/addons/git/", { method: "POST" })),
];
console.log(JSON.stringify(out));
`;
  const run = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf-8" });
  if (run.status !== 0) throw new Error(run.stderr || "hook probe failed");
  return JSON.parse(run.stdout.trim().split("\n").at(-1)!);
}

test("a wrong webhook token is answered exactly as a stranger is", async () => {
  const { redirectToLogin } = await import("../lib/sso-auth");
  const gate = redirectToLogin();
  const expected = {
    status: gate.status,
    headers: [...gate.headers].map(([name, value]) => `${name}: ${value}`).sort(),
    body: await gate.text(),
  };
  const results = Object.fromEntries(hookProbe().map((result) => [result.label, result]));

  for (const label of ["wrong", "malformed", "get", "stranger"]) {
    const { status, headers, body } = results[label]!;
    expect({ status, headers, body }, `${label} is distinguishable from the gate's own refusal`).toEqual(expected);
  }
  // A token that cannot be one is refused without asking root about it, and a
  // request that is not a delivery never reaches the route at all.
  expect(results.malformed!.gatewayCalls).toBe(0);
  expect(results.stranger!.gatewayCalls).toBe(0);
  expect(results.wrong!.gatewayCalls).toBe(1);

  expect(results.valid!.status).toBe(200);
  expect(JSON.parse(String(results.valid!.body))).toEqual({
    ok: true, deployed: true, job: "20260919T120000Z-abcdef", outcome: "started a deployment",
  });
});

/**
 * Passkey sign-in is the other thing answered before the gate. It reaches root
 * only from the panel's own origin, carries the challenge in a cookie another
 * site cannot send, and is nothing at all while the addon is not installed.
 */
function signInProbe(installed: boolean): Array<Record<string, unknown>> {
  const script = `
import { mock } from "bun:test";
const realSso = await import("./lib/sso-auth.ts");
mock.module("./lib/sso-auth.ts", () => ({
  ...realSso,
  authenticateRequest: async () => ({ auth: null, response: realSso.redirectToLogin() }),
}));
const realUpdateCheck = await import("./lib/update-check.ts");
mock.module("./lib/update-check.ts", () => ({ ...realUpdateCheck, savedUpdate: () => null }));
const asked = [];
const realGateway = await import("./lib/gateway-client.ts");
mock.module("./lib/gateway-client.ts", () => ({
  ...realGateway,
  callGatewayAction: async (addon, verb, args, input) => {
    asked.push(verb + " " + (input ?? ""));
    if (verb === "login-options") return { ok: true, data: { challengeId: "c".repeat(32), challenge: "xyz" } };
    return JSON.parse(input).challengeId === "c".repeat(32)
      ? { ok: true, data: { token: "f".repeat(64), user: "alice" } }
      : { ok: false, error: "the sign-in request has expired; try again" };
  },
  streamGatewayAction: () => ({ close() {} }),
}));
const realCatalog = await import("./addons/catalog.ts");
mock.module("./addons/catalog.ts", () => ({
  ...realCatalog,
  ADDONS: { ...realCatalog.ADDONS, "security-keys": { ...realCatalog.ADDONS["security-keys"], configFile: ${installed ? '"./package.json"' : '"./absent.conf"'} } },
}));
const { handleRequest } = await import("./manager/server.ts");
const url = "https://panel.example:8443/addons/security-keys/login/";
const post = (route, headers) => new Request(url + route, {
  method: "POST", body: JSON.stringify({ id: "k", response: {} }), headers: { host: "panel.example:8443", ...headers },
});
const out = [];
for (const [label, req] of [
  ["options", post("options", { origin: "https://panel.example:8443" })],
  ["cross-site", post("options", { origin: "https://evil.example" })],
  ["no-cookie", post("verify", { origin: "https://panel.example:8443" })],
  ["verify", post("verify", { origin: "https://panel.example:8443", cookie: "clp_addons_passkey=" + "c".repeat(32) })],
  ["get", new Request(url + "options")],
]) {
  const before = asked.length;
  const res = await handleRequest(req, {});
  out.push({ label, status: res.status, cookie: res.headers.get("set-cookie"), body: await res.text(), asked: asked.slice(before) });
}
console.log(JSON.stringify(out));
`;
  const run = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf-8" });
  if (run.status !== 0) throw new Error(run.stderr || "sign-in probe failed");
  return JSON.parse(run.stdout.trim().split("\n").at(-1)!);
}

test("passkey sign-in is answered before the gate, from the panel's own origin only", () => {
  const results = Object.fromEntries(signInProbe(true).map((result) => [result.label, result]));
  expect(results.options).toMatchObject({ status: 200, asked: ["login-options "] });
  expect(JSON.parse(String(results.options!.body))).toEqual({ ok: true, challenge: "xyz" });
  expect(results.options!.cookie).toBe(
    `clp_addons_passkey=${"c".repeat(32)}; Path=/addons/security-keys/login; Max-Age=300; HttpOnly; Secure; SameSite=Strict`,
  );
  expect(results["cross-site"]).toMatchObject({ status: 403, asked: [] });
  expect(results["no-cookie"]).toMatchObject({ status: 400 });
  expect(JSON.parse(String(results.verify!.body))).toEqual({ ok: true, redirect: `/autologin?token=${"f".repeat(64)}` });
  expect(String(results.verify!.cookie)).toStartWith("clp_addons_passkey=; Path=/addons/security-keys/login; Max-Age=0");
  expect(results.get).toMatchObject({ status: 302, asked: [] });
});

test("passkey sign-in does not exist while the addon is not installed", () => {
  for (const result of signInProbe(false)) {
    expect(result, String(result.label)).toMatchObject({ status: 302, asked: [] });
  }
});

// The tests above drive real requests through the gate. These are about the
// arguments to Bun.serve, which no request can reach: with `development` on,
// Bun answers a handler fault with its own error page, which would put a stack
// trace in front of whoever tripped it.
test("a handler fault cannot answer with Bun's error page", async () => {
  const options = managerServer.serveOptions("/run/test.sock") as ReturnType<typeof managerServer.serveOptions> & { idleTimeout?: number };
  expect(options.development).toBe(false);
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = options.error(new Error("at secretFunction (/usr/local/src/manager.ts:1:1)"));
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('{"ok":false,"error":"internal error"}');
  } finally {
    logged.mockRestore();
  }
});

test("a slow gateway call is not cut off by Bun's idle timeout", () => {
  const options = managerServer.serveOptions("/run/test.sock") as ReturnType<typeof managerServer.serveOptions> & { idleTimeout?: number };
  expect(options.idleTimeout).toBe(0);
});

// Run by hand, serve would replace the live daemon's socket before anything
// could notice it was the wrong account, so it refuses before touching it.
test("serve refuses to start outside its systemd unit", () => {
  // Claiming a systemd invocation in the environment is not enough.
  const env = { ...process.env, INVOCATION_ID: "0123456789abcdef0123456789abcdef" };
  const result = spawnSync(process.execPath, ["cli/index.ts", "serve"], { cwd: repo, env, encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toInclude("systemctl restart clp-addons.service");
});

// A shell as a site's user is an administrator's tool: no role list, no
// self-scoped route, whatever the other addons let through.
test("no non-administrator reaches the terminal", () => {
  const paths = [
    { path: "/addons/terminal/" },
    { path: "/addons/terminal/sites/www.example.com" },
    { path: "/addons/terminal/api/sessions", method: "POST" },
    { path: "/addons/terminal/api/sessions/AAAAAAAAAAAAAAAAAAAAAA/events" },
  ];
  for (const roles of [["ROLE_USER"], ["ROLE_SITE_MANAGER"]]) {
    for (const result of probe({ user: "someone", roles }, paths, true)) {
      expect(result.status, `${roles[0]} ${result.path}`).toBe(403);
    }
  }
});

test("old PHP Resources URLs redirect behind the administrator gate, including loaded site cards", () => {
  const requests = [
    { path: "/addons/php-resources/" },
    { path: "/php-resources/site-card?domain=shop.example.com" },
    { path: "/addons/php-resources/api/assign", method: "POST", body: "{}" },
  ];
  for (const result of probe(null, requests)) expect(result.status).toBe(302);
  for (const result of probe({ user: "someone", roles: ["ROLE_USER"] }, requests)) expect(result.status).toBe(403);
  const redirects = probe({ user: "admin", roles: ["ROLE_ADMIN"] }, requests);
  expect(redirects.map((result) => result.status)).toEqual([308, 308, 308]);
  expect(redirects.map((result) => result.location)).toEqual([
    "/addons/resource-limits", "/addons/resource-limits/site-card?domain=shop.example.com", "/addons/resource-limits/api/assign",
  ]);
  expect(redirects.every((result) => (result.reached as string[]).length === 0)).toBe(true);
});

test("the Setup checklist asks root for the signed-in administrator's own list", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const view = { ok: true, data: { off: false, actions: [], steps: [] } };
  const [read, unguarded, skip, junk] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    { path: "/addons/api/setup" },
    { path: "/addons/api/setup", method: "POST", body: JSON.stringify({ skip: "updates" }) },
    { path: "/addons/api/setup", method: "POST", headers: csrf, body: JSON.stringify({ skip: "updates" }) },
    { path: "/addons/api/setup", method: "POST", headers: csrf, body: JSON.stringify({ skip: 1 }) },
  ], false, { "manager:setup": view, "manager:setup-pref": view });
  expect(read!.status).toBe(200);
  expect(read!.reached).toContain("gateway manager setup --user=ops");
  expect(read!.body).toMatchObject({ ok: true, data: { badge: { actions: 0, steps: 0, news: false, user: "ops" } } });
  expect(unguarded!.status).toBe(403);
  expect(unguarded!.reached).not.toContain("gateway");
  expect(skip!.reached).toContain("gateway manager setup-pref --user=ops --skip=updates");
  expect(junk!.status).toBe(400);
  expect(junk!.reached).not.toContain("gateway");
  const [managerRead] = probe({ user: "mea", roles: ["ROLE_SITE_MANAGER"] }, [{ path: "/addons/api/setup" }]);
  expect(managerRead!.status).toBe(403);
  expect(managerRead!.reached).toEqual([]);
});

test("the Setup guide answers administrators only, and asks root only when it may have something to show", () => {
  const quiet = { ok: true, data: { off: false, actions: [], steps: [], usageSharing: { answered: true, enabled: false, lastSentAt: null, payload: {} } } };
  const [first, second, bar] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    { path: "/addons/api/setup/guide" },
    { path: "/addons/api/setup/guide" },
    { path: "/addons/api/setup/guide?bar=%3Cb%3E" },
  ], false, { "manager:setup": quiet, "manager:setup-pref": quiet });
  const none = { ok: true, badge: { actions: 0, steps: 0, news: false, user: "ops" } };
  expect(first!.body).toEqual(none);
  expect(first!.reached).toContain("gateway manager setup --user=ops");
  expect(first!.reached).toContain("gateway manager setup-pref --user=ops --first-run=close");
  expect(first!.setCookie).toBeNull();
  expect(second!.body).toEqual(none);
  expect(second!.reached).not.toContain("gateway");
  expect(bar!.body).toEqual(none);
  expect(bar!.reached).not.toContain("gateway");

  const due = { ok: true, data: { ...quiet.data, usageSharing: { ...quiet.data.usageSharing, answered: false } } };
  const [popup, back, elsewhere, wrong] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    { path: "/addons/api/setup/guide?addons=1" },
    { path: "/addons/api/setup/guide?addons=1&bar=panel-gate" },
    { path: "/addons/api/setup/guide" },
    { path: "/addons/api/setup/guide?bar=panel-gate" },
  ], false, { "manager:setup": due });
  // On CloudPanel's own pages the unanswered question shows nothing but the badge and the bar.
  expect(elsewhere!.body).toEqual(none);
  expect(wrong!.body).toMatchObject({ popup: "" });
  expect(popup!.body).toMatchObject({ ...none, bar: "" });
  for (const page of ["consent", "guides"]) expect((popup!.body as { popup: string }).popup).toInclude(`data-guide-page="${page}"`);
  expect((popup!.body as { script: string }).script).toInclude("__clpGuide");
  expect(popup!.setCookie).toInclude("clp_addons_csrf=");
  expect((back!.body as { bar: string }).bar).toInclude('href="/addons/setup#panel-gate"');

  const off = { ok: true, data: { ...quiet.data, off: true } };
  const [noBar] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [{ path: "/addons/api/setup/guide?bar=panel-gate" }], false, { "manager:setup": off });
  expect(noBar!.body).toEqual(none);

  const [denied] = probe({ user: "someone", roles: ["ROLE_USER"] }, [{ path: "/addons/api/setup/guide" }]);
  expect(denied!.status).toBe(403);
  expect(denied!.reached).toEqual([]);
});

test("a quiet answer keeps the header badge, and what changes it is asked again", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const step = { id: "updates", title: "Updates", href: "/addons/system-tweaks/", addon: null, state: "todo", reason: "Off" };
  const open = { off: false, guides: ["secure"], actions: [{ id: "x", title: "X", reason: "x", href: "/addons/dns/", addon: null }], steps: [step] };
  const guide = { path: "/addons/api/setup/guide" };
  const [first, kept, skip, after, read, asked] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    guide, guide,
    { path: "/addons/api/setup", method: "POST", headers: csrf, body: JSON.stringify({ skip: "updates" }) }, guide,
    { path: "/addons/api/addons/news-seen", method: "POST", headers: csrf, body: '{"addons":["dns"]}' }, guide,
  ], false, {
    "manager:setup": { ok: true, data: open },
    "manager:setup-pref": { ok: true, data: { ...open, actions: [], steps: [{ ...step, state: "skipped" }] } },
    "manager:mark-news-seen": { ok: true, data: [] },
  });
  expect(first!.body).toEqual({ ok: true, badge: { actions: 1, steps: 1, news: false, user: "ops" } });
  expect(kept!.body).toEqual(first!.body);
  expect(kept!.reached).not.toContain("gateway");
  expect((skip!.body as { data: { badge: unknown } }).data.badge).toEqual({ actions: 0, steps: 0, news: false, user: "ops" });
  expect(after!.body).toEqual({ ok: true, badge: { actions: 0, steps: 0, news: false, user: "ops" } });
  expect(after!.reached).not.toContain("gateway");
  expect(read!.status).toBe(200);
  expect(asked!.reached).toContain("gateway manager setup --user=ops");
});

test("the suggestion to set up 2FA leaves the badge of a started guide as it is", () => {
  const step = { id: "updates", title: "Updates", href: "/addons/system-tweaks/", addon: null, state: "todo", reason: "Off" };
  const suggestion = { id: "step-up-2fa", title: "Set up 2FA", reason: "x", href: "/security", addon: null, quiet: true };
  const [header] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [{ path: "/addons/api/setup/guide" }], false, {
    "manager:setup": { ok: true, data: { off: false, guides: ["secure"], actions: [suggestion], steps: [step] } },
    "manager:setup-pref": { ok: true, data: {} },
  });
  expect(header!.body).toMatchObject({ badge: { actions: 0, steps: 1 } });
});

test("a quiet administrator's header check needs no root call until something changes it", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const view = { off: false, actions: [{ id: "x", title: "X", reason: "x", href: "/addons/dns/", addon: null }], steps: [] };
  const job = "20261222T090000Z-abcdef";
  const header = { path: "/addons/api/setup/guide" };
  const post = (path: string, body = "{}") => ({ path, method: "POST", headers: csrf, body });
  const results = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    header, header, { path: "/addons/api/setup?fresh=1" }, { path: "/addons/api/setup" }, header,
    post("/addons/api/addons/dns/enable"), header, { path: `/addons/api/jobs/${job}` }, header,
    post("/addons/api/addons/dns/disable"), header, post("/addons/api/usage-sharing", JSON.stringify({ enabled: true })), header,
  ], false, {
    "manager:setup": { ok: true, data: view }, "manager:setup-pref": { ok: true, data: view }, "manager:usage-sharing": { ok: true, data: {} },
    "manager:enable": { ok: true, data: { jobId: job } }, "manager:disable": { ok: true, data: { jobId: job } },
    "manager:job": { ok: true, data: { job: { id: job, state: "done" }, log: "" } },
  });
  const asked = results.filter((result) => String(result.path).startsWith("/addons/api/setup"))
    .map((result) => (result.reached as string[]).some((call) => call.startsWith("gateway manager setup --user=ops")));
  expect(asked).toEqual([true, false, true, true, false, true, true, true, true]);
  const badge = { actions: 1, steps: 0, news: false, user: "ops" };
  expect(results[0]!.body).toEqual({ ok: true, badge });
  expect(results[1]!.body).toEqual({ ok: true, badge });
  expect((results[3]!.body as { data: { html: string } }).data.html).toInclude("clp-setup-state");
});

test("a Setup change is read only up to its size limit", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const [large, junk] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    { path: "/addons/api/setup", method: "POST", headers: csrf, body: JSON.stringify({ skip: "x".repeat(4096) }) },
    { path: "/addons/api/setup", method: "POST", headers: csrf, body: "not json" },
  ]);
  expect(large!.status).toBe(413);
  expect(junk!.status).toBe(400);
  for (const refused of [large, junk]) expect(refused!.reached).not.toContain("gateway");
});

test("several addons are switched only as a list of known names, each once, and each reaches root by name", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const post = (body: unknown, headers: Record<string, string> = csrf, verb = "enable") => ({
    path: `/addons/api/addons/${verb}`, method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const refused = [{ addons: [] }, { addons: "dns" }, { addons: ["dns", "dns"] }, { addons: ["dns", "nope"] }, { addons: ["dns", "constructor"] },
    { addons: ["dns", "--addon=git"] }, { addons: ["dns", ["git"]] }, { addons: ["dns; reboot"] }, {}, null, "not json"];
  const admin = { user: "ops", roles: ["ROLE_ADMIN"] };
  const started = { "manager:enable": { ok: true, data: { jobId: "x" } }, "manager:disable": { ok: true, data: { jobId: "y" } } };
  const results = probe(admin, [...refused.map((body) => post(body)), post({ addons: ["dns"] }, {}), post({ addons: ["dns", "git"] }), post({ addons: ["git", "dns"] }, csrf, "disable")], false, started);
  for (const result of results.slice(0, refused.length)) expect([result.status, result.reached]).toEqual([400, []]);
  expect(results[refused.length]!.status).toBe(403);
  expect(results[refused.length]!.reached).toEqual([]);
  const [enable, disable] = results.slice(-2);
  expect(enable).toMatchObject({ status: 200, body: { ok: true, data: { jobId: "x" } } });
  expect(enable!.reached).toContain("gateway manager enable --addon=dns --addon=git");
  expect(disable!.reached).toContain("gateway manager disable --addon=git --addon=dns");

  for (const role of ["ROLE_SITE_MANAGER", "ROLE_USER"]) {
    const [turned] = probe({ user: "bob", roles: [role] }, [post({ addons: ["dns"] })], false, started);
    expect(turned!.status).not.toBe(200);
    expect(turned!.reached).not.toContain("gateway");
  }
});

test("notes are marked read only by a guarded POST for named addons, never by opening the page", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const seen = { path: "/addons/api/addons/news-seen", method: "POST", headers: csrf };
  const marking = "gateway manager mark-news-seen";
  const [page, read, forged, all, unknown, named] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    { path: "/addons/" }, { path: seen.path }, { ...seen, headers: {}, body: '{"addons":["dns"]}' },
    { ...seen, body: "{}" }, { ...seen, body: '{"addons":["nope"]}' }, { ...seen, body: '{"addons":["dns","git"]}' },
  ], false, { "manager:mark-news-seen": { ok: true, data: [] } });
  for (const { reached } of [page!, read!, forged!, all!, unknown!]) expect((reached as string[]).filter((call) => call.startsWith(marking))).toEqual([]);
  expect([read!.status, forged!.status, all!.status, unknown!.status, named!.status]).toEqual([404, 403, 400, 400, 200]);
  expect(named!.reached).toContain(`${marking} --addon=dns --addon=git`);
  const [user] = probe({ user: "bob", roles: ["ROLE_USER"] }, [{ ...seen, body: '{"addons":["dns"]}' }]);
  expect(user!.reached).toEqual([]);
});

test("opening Setup leaves an update summary due, which it does not show", () => {
  const view = { off: false, actions: [], steps: [], enabledAddons: ["dns"], news: { since: "2.1.3", seen: [] },
    usageSharing: { answered: true, enabled: false, lastSentAt: null, payload: {} } };
  const requests = [{ path: "/addons/setup" }, { path: "/addons/api/setup/guide" }];
  const [page, guide] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, requests, false, { "manager:setup": { ok: true, data: view } }, "2.5.0");
  expect((page!.reached as string[]).filter((call) => call.includes("setup-pref"))).toEqual([]);
  expect(guide!.body).toMatchObject({ ok: true, badge: { actions: 0, steps: 0, news: true, user: "ops" } });
  expect((guide!.body as { popup: string }).popup).toInclude("What&#x27;s new in v2.5.0");
  const [, fresh] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, requests, false, { "manager:setup": { ok: true, data: { ...view, news: { since: "2.5.0", seen: [] } } } }, "2.5.0");
  expect(fresh!.body).toEqual({ ok: true, badge: { actions: 0, steps: 0, news: false, user: "ops" } });
});

test("the pop-up's answer reaches root with the tunnel or proxy the administrator came through", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const view = { ok: true, data: { off: false, actions: [], steps: [] } };
  const release = CLI_VERSION;
  const user = "ops";
  const post = (body: unknown, headers = {}) => ({ path: "/addons/api/setup", method: "POST", headers: { ...csrf, ...headers }, body: JSON.stringify(body) });
  const seen = { firstRun: "seen", release, user };
  const requests = [
    post(seen), post({ ...seen, share: true, start: ["secure", "new-sites"] }), post({ ...seen, share: false, start: [] }),
    post({ ...seen, share: true, start: ["mail"] }, { "X-Forwarded-Host": "clp.example.com", "X-Forwarded-Proto": "https" }),
    post({ ...seen, release: "0.0.1-old" }), post({ ...seen, user: "previous" }),
    ...[{ firstRun: "later" }, { firstRun: "never" }, { share: "yes" }, { start: "secure" }, { start: ["--share=true"] }, { start: ["secure,mail"] }, { start: [1] }].map((over) => post({ ...seen, ...over })),
    { path: "/addons/api/setup", method: "POST", body: JSON.stringify(seen) },
  ];
  const answers = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, requests, false, { "manager:setup-pref": { ok: true, data: { ...view.data, usageSharing: { answered: true, enabled: false, lastSentAt: null, payload: {} } } } });
  const [plain, both, none, tunnel, stale, switched, ...refused] = answers;
  const pref = "gateway manager setup-pref --user=ops --first-run=seen";
  // Root saves both steps in one call, so neither is there without the other.
  expect(plain!.reached).toContain(pref);
  expect(both!.reached).toContain(`${pref} --share=true --start=secure,new-sites`);
  expect(none!.reached).toContain(`${pref} --share=false`);
  expect(tunnel!.reached).toContain(`${pref} --proxy-host=clp.example.com --share=true --start=mail`);
  // Which answer root kept, for the pop-up to say when it was another administrator's.
  expect((both!.body as { data: { sharing: unknown } }).data.sharing).toBe(false);
  expect((plain!.body as { data: object }).data).not.toHaveProperty("sharing");
  expect([stale!.status, switched!.status]).toEqual([409, 409]);
  expect(refused.map((each) => each.status)).toEqual([400, 400, 400, 400, 400, 400, 400, 403]);
  for (const each of [stale!, switched!, ...refused]) expect(each.reached).not.toContain("gateway");
  const [manager] = probe({ user: "ops", roles: ["ROLE_SITE_MANAGER"] }, [requests[1]!]);
  expect(manager!.status).toBe(403);
  expect(manager!.reached).toEqual([]);

  const [reset] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    { path: "/addons/api/setup", method: "POST", headers: csrf, body: JSON.stringify({ firstRun: "reset" }) },
  ], false, { "manager:setup-pref": view });
  expect(reset!.reached).toContain("gateway manager setup-pref --user=ops --first-run=reset");
});

test("opening Setup closes a release with nothing due, and leaves unanswered usage sharing to be asked", () => {
  const shown = (answered: boolean) => ({ "manager:setup": { ok: true, data: { off: false, actions: [], steps: [], usageSharing: { answered, enabled: false, lastSentAt: null, payload: {} } } } });
  const requests = [{ path: "/addons/setup" }, { path: "/addons/api/setup/guide?addons=1" }];
  const [page, after] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, requests, false, shown(true));
  expect(page!.reached).toContain("gateway manager setup-pref --user=ops --first-run=close");
  expect(after!.body).not.toHaveProperty("popup");
  const [open, still] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, requests, false, shown(false));
  expect((open!.reached as string[]).filter((call) => call.includes("setup-pref"))).toEqual([]);
  expect((still!.body as { popup: string }).popup).toInclude('data-guide-page="consent"');
});

test("starting, stopping and marking reach root, and a finished guide is forgotten there", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const tunnel = { "X-Forwarded-Host": "clp.example.com", "X-Forwarded-Proto": "https" };
  const post = (body: unknown, headers = {}) => ({ path: "/addons/api/setup", method: "POST", headers: { ...csrf, ...headers }, body: JSON.stringify(body) });
  const step = { id: "panel-hostname", title: "CloudPanel's domain", href: "/admin/settings", addon: null, state: "todo", reason: "r" };
  const view = { ok: true, data: { off: false, guides: ["domain"], actions: [], steps: [step] } };
  const pref = "gateway manager setup-pref --user=ops";
  const [start, stop, mark, unmark, hide, direct, proxied, page, proxiedPage] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    post({ start: "domain" }, tunnel), post({ stop: "domain" }), post({ mark: "staging-copy" }), post({ unmark: "staging-copy" }), post({ hidden: true }),
    { path: "/addons/api/setup" }, { path: "/addons/api/setup", headers: tunnel },
    { path: "/addons/setup" }, { path: "/addons/setup", headers: tunnel },
  ], false, { "manager:setup": view, "manager:setup-pref": view });
  expect(start!.reached).toContain(`${pref} --start=domain --proxy-host=clp.example.com`);
  expect(stop!.reached).toContain(`${pref} --stop=domain`);
  expect(mark!.reached).toContain(`${pref} --mark=staging-copy`);
  expect(unmark!.reached).toContain(`${pref} --unmark=staging-copy`);
  expect(hide!.status).toBe(400);
  expect(direct!.reached).not.toContain(`${pref} --finished=1`);
  expect(direct!.body).toMatchObject({ data: { badge: { steps: 1 } } });
  // Only through the tunnel is the panel hostname, the last step here, done.
  expect(proxied!.reached).toContain(`${pref} --finished=1 --proxy-host=clp.example.com`);
  expect(proxied!.body).toMatchObject({ data: { badge: { steps: 0 } } });
  // Opening Setup itself is where most guides are seen finished.
  expect(page!.html).toBe(true);
  expect(page!.reached).not.toContain(`${pref} --finished=1`);
  expect(proxiedPage!.reached).toContain(`${pref} --finished=1 --proxy-host=clp.example.com`);
});

test("a prompt's usage-sharing answer asks root to keep one already given", () => {
  const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=gate-test", "X-CLP-Addons-CSRF": "gate-test" };
  const status = { ok: true, data: { answered: true, enabled: false } };
  const [first, change] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    { path: "/addons/api/usage-sharing", method: "POST", headers: csrf, body: JSON.stringify({ enabled: true, first: true }) },
    { path: "/addons/api/usage-sharing", method: "POST", headers: csrf, body: JSON.stringify({ enabled: true }) },
  ], false, { "manager:usage-sharing": status });
  expect(first!.reached).toContain("gateway manager usage-sharing --enabled=true --first=true");
  expect(change!.reached).toContain("gateway manager usage-sharing --enabled=true");
  expect(change!.reached).not.toContain("gateway manager usage-sharing --enabled=true --first=true");
});

test("enable and disable jobs clear root's setup-checks cache on completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clp-checks-clear-"));
  const noop: ManagerOps = { enable() {}, disable() {}, update: async () => {}, reconcile() {}, holds: () => [] };
  try {
    const cacheFile = join(dir, "setup-checks.json");
    for (const kind of ["enable", "disable"] as const) {
      const id = `20261223T090000Z-${kind === "enable" ? "aaaaaa" : "bbbbbb"}`;
      const job = join(dir, id);
      mkdirSync(job, { recursive: true });
      writeFileSync(join(job, "kind"), `${kind}\n`);
      writeFileSync(join(job, "addon"), "dns\n");
      writeFileSync(cacheFile, '{"v":3,"at":1,"actions":[],"steps":[]}\n');
      expect(await runManagerJob(id, noop, dir, undefined, cacheFile)).toBe(0);
      expect(existsSync(cacheFile)).toBe(false);
    }
    const failId = "20261223T090000Z-cccccc";
    const failJob = join(dir, failId);
    mkdirSync(failJob, { recursive: true });
    writeFileSync(join(failJob, "kind"), "enable\n");
    writeFileSync(join(failJob, "addon"), "dns\n");
    writeFileSync(cacheFile, '{"v":3,"at":1,"actions":[],"steps":[]}\n');
    expect(await runManagerJob(failId, { ...noop, enable() { throw new Error("boom"); } }, dir, undefined, cacheFile)).toBe(1);
    expect(existsSync(cacheFile)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every administrator page names its account on the Addons link, and no one else's page has the link", async () => {
  const access = { ok: true, data: { policy: {}, damaged: false, enabled: [], sites: [], users: [] } };
  const [addon] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [{ path: "/addons/dns/" }], true);
  const [preview] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [
    { path: "/addons/access/preview?user=someone&addon=dns&domain=example.com" },
  ], false, { "manager:access-get": access });
  expect(addon!.addons).toInclude('data-user="ops"');
  expect(preview!.status).toBe(404);
  expect(preview!.addons).toInclude('data-user="ops"');
  expect(await accessPreviewPage("Preview", "", "", null, { user: "ops" }).text()).toMatch(/clp-addon-nav is-active"[^>]* data-user="ops"/);
  const [scoped] = probe({ user: "manager", roles: ["ROLE_SITE_MANAGER"] }, [{ path: "/addons/instatic/new" }], true);
  expect(scoped!.status).not.toBe(403);
  expect(scoped!.html).toBe(true);
  expect(scoped!.addons).toBeNull();
  expect(scoped!.menu).toBe("");
});

test("every administrator page has Access in its menu while an addon others can be let into is on, and nothing asks root for it", () => {
  for (const [enabled, menu] of [[["firewall", "git"], "Addons Access Setup Updates"], [["firewall"], "Addons Setup Updates"]] as const) {
    // An addon's page goes through the mounts, one of our own does not.
    for (const [path, mounted] of [["/addons/instatic/new", true], ["/addons/update", false]] as const) {
      const [page] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [{ path }], mounted, {}, undefined, [...enabled]);
      expect(page!.menu, path).toBe(menu);
      expect(page!.reached, path).not.toContain("gateway manager access-get");
    }
  }
});

test("the Addons page opens with the badge a page before it asked root for, and asks nothing itself", () => {
  const step = (id: string) => ({ id, title: id, href: "/x/", addon: null, state: "todo", reason: "r" });
  const gateway = { "manager:setup": { ok: true, data: { off: false, guides: ["secure"], actions: [], steps: [step("login-jails"), step("updates")] } }, "manager:news-seen": { ok: true, data: { since: "2.1.3", seen: [] } } };
  const [unknown, , known] = probe({ user: "ops", roles: ["ROLE_ADMIN"] }, [{ path: "/addons/" }, { path: "/addons/api/setup/guide" }, { path: "/addons/" }], false, gateway);
  expect(unknown!.kept).toBeNull();
  expect(JSON.parse(known!.kept as string)).toEqual({ actions: 0, steps: 2, news: false, user: "ops" });
  for (const page of [unknown!, known!]) expect((page.reached as string[]).filter((call) => call.startsWith("gateway manager setup"))).toEqual([]);
});

test("a Setup change saved while the checks run is in their answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clp-prefs-race-"));
  try {
    const file = join(dir, "setup.json");
    const off = join(dir, "setup-off");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const source = { addons: [], core: [{ id: "one", title: "One", href: "/one", check: async () => {
      started.resolve();
      await release.promise;
      return { state: "todo" as const, reason: "r" };
    } }] };
    const slow = setupView("ops", file, source, {}, off);
    await started.promise;
    changeSetupPrefs("ops", { skip: "one" }, file);
    changeSetupPrefs("ops", { start: ["secure"], reopen: [] }, file);
    release.resolve();
    expect(await slow).toMatchObject({ guides: ["secure"], skippedIds: ["one"], steps: [{ id: "one", state: "skipped" }] });
    writeFileSync(off, "");
    expect(await setupView("ops", file, source, {}, off)).toEqual({ off: true, actions: [], steps: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checks still running when the cache is cleared do not bring the old answer back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clp-checks-race-"));
  try {
    const file = join(dir, "setup-checks.json");
    const answer = (name: string) => ({ actions: [], steps: [], enabledAddons: [name] });
    const release = Promise.withResolvers<void>();
    const slow = cachedChecks(async () => { await release.promise; return answer("before"); }, { file });
    clearSetupChecksCache(file);
    release.resolve();
    expect((await slow).enabledAddons).toEqual(["before"]);
    expect(existsSync(file)).toBe(false);
    expect(statSync(`${file}.gen`).mode & 0o777).toBe(0o600);
    expect((await cachedChecks(async () => answer("after"), { file })).enabledAddons).toEqual(["after"]);
    expect((await cachedChecks(async () => answer("again"), { file })).enabledAddons).toEqual(["after"]);

    // Nor does a write that lands just after the clear: it names the generation it began in.
    clearSetupChecksCache(file);
    writeFileSync(file, JSON.stringify({ v: 4, gen: 1, at: Date.now(), ...answer("late") }));
    expect((await cachedChecks(async () => answer("fresh"), { file })).enabledAddons).toEqual(["fresh"]);

    clearSetupChecksCache(file);
    await cachedChecks(async () => answer("switching"), { file, jobActive: true });
    expect(existsSync(file)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs `body` against the manager's routes, with `setupImpl` answering for root and `now` as the clock. */
function quietProbe(body: string, version = CLI_VERSION): void {
  const script = `
import { mock } from "bun:test";
let now = 1_000_000;
Date.now = () => now;
let setupCalls = 0;
let setupImpl = async () => ({ ok: true, data: baseView() });
let managerImpl = async () => ({ ok: true, data: [] });
const baseView = (over = {}) => ({
  off: false, guides: ["secure"], actions: [], steps: [],
  usageSharing: { answered: true, enabled: false, lastSentAt: null, payload: {} },
  firstRun: { release: "${version}", closed: true },
  news: { since: "${version}", seen: [] },
  checkedAt: now,
  ...over,
});
mock.module("./manager/service.ts", () => ({
  accessGet: async () => ({ ok: true, data: {} }),
  accessSave: async () => ({ ok: true, data: {} }),
  managerAction: (...args) => managerImpl(...args),
  // Forgetting a finished guide answers no page, so it is not counted.
  setupAction: async (...args) => {
    if (String(args[1]).startsWith("--finished")) return { ok: true };
    setupCalls++;
    return setupImpl(...args);
  },
}));
const { currentQuietEpoch, handleManagerRoute, setupOpened } = await import("./manager/index.ts");
const csrf = { Origin: "https://panel.example", Host: "panel.example", Cookie: "clp_addons_csrf=t", "X-CLP-Addons-CSRF": "t" };
const auth = { user: "ops", roles: ["ROLE_ADMIN"] };
const call = (path, init = {}, user = auth.user) => handleManagerRoute(new Request("https://panel.example/addons" + path, init), path.split("?")[0], null, null, { ...auth, user });
const post = (body) => call("/api/setup", { method: "POST", headers: csrf, body: JSON.stringify(body) });
const header = async (headers = {}) => (await (await call("/api/setup/guide", { headers })).json());
const step = (id, state = "todo") => ({ id, title: id, href: "/" + id, addon: null, state, reason: "r" });
const answer = (over = {}) => ({ ok: true, data: baseView(over) });
const same = (got, want, what) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(what + ": expected " + JSON.stringify(want) + ", got " + JSON.stringify(got));
};
// Starts a request and holds root's answer to it until the returned function gives one.
const hold = async (start) => {
  const began = Promise.withResolvers();
  const reply = Promise.withResolvers();
  setupImpl = () => { began.resolve(); return reply.promise; };
  const request = start();
  await began.promise;
  return async (value) => { reply.resolve(value); return request; };
};
${body}
console.log("QUIET_OK");
`;
  const run = spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8", env: { ...process.env, CLP_ADDONS_VERSION: version } });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  expect(run.stdout.trim()).toBe("QUIET_OK");
}

test("an addon's page that opens while root still marks its notes read gets no badge kept from before", () => {
  quietProbe(`
setupImpl = async () => answer({ enabledAddons: ["dns"], news: { since: "2.1.3", seen: [] } });
same((await header()).badge.news, true, "before");
setupImpl = async () => answer({ enabledAddons: ["dns"] });
const marking = Promise.withResolvers();
managerImpl = () => marking.promise;
const marked = call("/api/addons/news-seen", { method: "POST", headers: csrf, body: '{"addons":["dns"]}' });
await Bun.sleep(1);
same((await header()).badge.news, false, "while root marks them");
marking.resolve({ ok: true, data: [] });
same((await marked).status, 200, "the mark itself");
`, "2.5.0");
});

test("quiet cache caps TTL to root's checkedAt, evicts expired entries, and rejects stale in-flight replies", () => {
  quietProbe(`
// 1. TTL is capped to checkedAt + 60_000 rather than now + 60_000.
const checkedAt = now;
setupImpl = async () => ({ ok: true, data: baseView({ checkedAt, actions: [{ id: "x", title: "X", reason: "x", href: "/addons/dns/", addon: null }] }) });
now = checkedAt + 55_000;
const r1 = await call("/api/setup/guide");
if ((await r1.json()).badge.actions !== 1) throw new Error("expected 1 action");
const callsBefore = setupCalls;
now = checkedAt + 59_000;
await call("/api/setup/guide");
if (setupCalls !== callsBefore) throw new Error("expected cache hit before checkedAt + 60s");
now = checkedAt + 60_000;
setupImpl = async () => ({ ok: true, data: baseView({ checkedAt: now, actions: [] }) });
const r2 = await call("/api/setup/guide");
if (setupCalls !== callsBefore + 1 || (await r2.json()).badge.actions !== 0) {
  throw new Error("expected quiet entry to expire at checkedAt + 60s");
}

// 2. Expired quiet entry is evicted and not resurrected when a pop-up becomes due again.
const closed = await call("/api/setup", { method: "POST", headers: csrf, body: JSON.stringify({ firstRun: "seen", release: "${CLI_VERSION}", user: "ops" }) });
if (closed.status !== 200) throw new Error("closing failed");
now += 61_000;
setupImpl = async () => ({ ok: true, data: baseView({ firstRun: undefined, usageSharing: { answered: false, enabled: false, lastSentAt: null, payload: {} } }) });
const freshSetup = await call("/api/setup?fresh=1");
if (freshSetup.status !== 200) throw new Error("fresh setup failed");
const afterFreshCalls = setupCalls;
const guideAfter = await call("/api/setup/guide?addons=1");
const guideJson = await guideAfter.json();
if (setupCalls !== afterFreshCalls + 1 || !guideJson.popup) {
  throw new Error("expired quiet entry was resurrected instead of serving due pop-up");
}

// 3. In-flight GET /api/setup/guide cannot repopulate quiet after POST /api/addons/news-seen.
now += 61_000;
let releaseHeader;
let headerStarted;
const headerReady = new Promise((resolve) => { headerStarted = resolve; });
setupImpl = async () => {
  headerStarted();
  return new Promise((resolve) => { releaseHeader = resolve; });
};
const inflightHeader = call("/api/setup/guide");
await headerReady;
await call("/api/addons/news-seen", { method: "POST", headers: csrf, body: '{"addons":["dns"]}' });
releaseHeader({ ok: true, data: baseView({ enabledAddons: ["dns"], news: { since: "2.1.3", seen: [] } }) });
await inflightHeader;
const callsAfterHeader = setupCalls;
setupImpl = async () => ({ ok: true, data: baseView({ news: { since: "${CLI_VERSION}", seen: [] } }) });
const afterNews = await call("/api/setup/guide");
const afterNewsJson = await afterNews.json();
if (setupCalls !== callsAfterHeader + 1 || afterNewsJson.badge.news !== false) {
  throw new Error("in-flight header check repopulated quiet after news-seen");
}

// 4. In-flight GET /api/setup/guide cannot repopulate quiet after firstRun: "reset".
now += 61_000;
let releaseGuide;
let guideStarted;
const guideReady = new Promise((resolve) => { guideStarted = resolve; });
setupImpl = async () => {
  guideStarted();
  return new Promise((resolve) => { releaseGuide = resolve; });
};
const inflightGuide = call("/api/setup/guide");
await guideReady;
setupImpl = async () => ({ ok: true, data: baseView({ firstRun: undefined }) });
await call("/api/setup", { method: "POST", headers: csrf, body: JSON.stringify({ firstRun: "reset" }) });
releaseGuide({ ok: true, data: baseView({ firstRun: { release: "${CLI_VERSION}", closed: true } }) });
await inflightGuide;
const callsAfterReset = setupCalls;
setupImpl = async () => ({ ok: true, data: baseView({ firstRun: undefined, usageSharing: { answered: false, enabled: false, lastSentAt: null, payload: {} } }) });
const guideAfterReset = await call("/api/setup/guide?addons=1");
const guideAfterResetJson = await guideAfterReset.json();
if (setupCalls !== callsAfterReset + 1 || !guideAfterResetJson.popup) {
  throw new Error("in-flight guide check repopulated quiet after reset");
}
`);
});

test("a Setup change wins over a slower answer root began before it", () => {
  quietProbe(`
for (const [change, after] of [
  [{ stop: "secure" }, { guides: [], steps: [step("updates")] }],
  [{ skip: "updates" }, { steps: [step("updates", "skipped")] }],
]) {
  now += 61_000;
  setupImpl = async () => answer({ steps: [step("updates")] });
  same((await header()).badge.steps, 1, "before the change");
  const finish = await hold(() => call("/api/setup?fresh=1"));
  setupImpl = async () => answer(after);
  same((await post(change)).status, 200, "the change");
  await finish(answer({ steps: [step("updates")] }));
  same((await header()).badge.steps, 0, "after " + JSON.stringify(change));
}

// Two changes at once: the slower answer may lack the other change, so neither is kept.
now += 61_000;
setupImpl = async () => answer({ steps: [step("login-jails"), step("updates")] });
await header();
const slower = await hold(() => post({ skip: "a" }));
setupImpl = async () => answer({ steps: [step("login-jails", "skipped"), step("updates", "skipped")] });
await post({ skip: "b" });
await slower(answer({ steps: [step("login-jails", "skipped"), step("updates")] }));
const before = setupCalls;
same((await header()).badge.steps, 0, "after both changes");
same(setupCalls, before + 1, "root is asked after overlapping changes");

// Root may have saved a change whose answer never came.
now += 61_000;
setupImpl = async () => answer({ steps: [step("updates")] });
await header();
setupImpl = async () => ({ ok: false, error: "timed out" });
same((await post({ skip: "updates" })).status, 502, "the failed change");
setupImpl = async () => answer({ steps: [step("updates", "skipped")] });
same((await header()).badge.steps, 0, "after the failed change");
`);
});

test("a guide check begun before Setup opened does not hide the update summary it left due", () => {
  quietProbe(`
const due = () => answer({ firstRun: undefined, enabledAddons: ["dns"], news: { since: "2.1.3", seen: [] } });
const finish = await hold(() => call("/api/setup/guide"));
setupImpl = async () => due();
setupOpened("ops", due().data, new Request("https://panel.example/addons/setup"), currentQuietEpoch());
await finish(answer());
const reply = await (await call("/api/setup/guide")).json();
same(Boolean(reply.popup), true, "the summary is due");
`, "2.5.0");
});

test("pages opened together share one root answer, unless a change came in between", () => {
  quietProbe(`
const open = answer({ steps: [step("updates")] });
let before = setupCalls;
const finish = await hold(() => header());
const others = [header(), call("/api/setup/guide"), call("/api/setup/guide?bar=updates"), header({ "X-Forwarded-Host": "clp.example.com", "X-Forwarded-Proto": "https" })];
const fresh = call("/api/setup?fresh=1");
same((await finish(open)).badge.steps, 1, "the first page");
await Promise.all([...others, fresh]);
same(setupCalls, before + 2, "one answer shared, one asked fresh");

now += 61_000;
before = setupCalls;
const older = await hold(() => header());
setupImpl = async () => answer({ steps: [step("updates", "skipped")] });
await post({ skip: "updates" });
now += 61_000;
same((await header()).badge.steps, 0, "after the change");
same(setupCalls, before + 3, "a page after the change asks root itself");
await older(open);

// Setup opened, with its pop-up long closed, while root still answered a page.
now += 61_000;
const outdated = await hold(() => header());
setupOpened("ops", answer().data, new Request("https://panel.example/addons/setup"), currentQuietEpoch());
setupImpl = async () => answer();
before = setupCalls;
const bar = call("/api/setup/guide?bar=updates");
same(setupCalls, before + 1, "a page after Setup opened asks root itself");
await bar;
await outdated(open);
same((await header()).badge.steps, 0, "the outdated answer is not kept");

now += 61_000;
setupImpl = async () => { throw new Error("gateway gone"); };
await header().catch(() => {});
setupImpl = async () => open;
same((await header()).badge.steps, 1, "a failed answer is not shared later");
`);
});

test("a pop-up that is due stays due without asking root on every page, until it is dealt with", () => {
  quietProbe(`
const due = () => answer({ firstRun: undefined, usageSharing: { answered: false, enabled: false, lastSentAt: null, payload: {} } });
const guide = async (user = "ops", query = "?addons=1") => { const reply = await call("/api/setup/guide" + query, {}, user); return { cookie: reply.headers.get("Set-Cookie") ?? "", ...await reply.json() }; };
const asked = async (request) => { const before = setupCalls; const reply = await request(); return [setupCalls - before, reply]; };
setupImpl = async () => due();
const [calls, first] = await asked(() => guide());
same([calls, Boolean(first.popup)], [1, true], "the first page");
const [again, second] = await asked(() => guide());
same([again, second.popup === first.popup, second.badge], [0, true, first.badge], "the next page");
same(second.cookie.includes("clp_addons_csrf="), true, "its buttons can post");
const [none, native] = await asked(() => guide("ops", ""));
same([none, native.popup, native.badge], [0, undefined, first.badge], "a page of CloudPanel's own");
same((await asked(() => call("/api/setup/guide?bar=updates")))[0], 1, "the bar back to Setup asks root");

for (const deal of [
  () => post({ firstRun: "seen", release: "${CLI_VERSION}", user: "ops" }),
  () => call("/api/usage-sharing", { method: "POST", headers: csrf, body: JSON.stringify({ enabled: true }) }),
]) {
  now += 61_000;
  setupImpl = async () => due();
  same(Boolean((await guide()).popup), true, "due");
  setupImpl = async () => answer();
  await deal();
  same((await guide()).popup, undefined, "dealt with");
}

// The first answer about usage sharing ends every administrator's pop-up, not only the one who gave it.
for (const deal of [{ firstRun: "seen", release: "${CLI_VERSION}", user: "ops", share: false }, { firstRun: "seen", release: "${CLI_VERSION}", user: "ops", share: true, start: ["secure"] }]) {
  now += 61_000;
  setupImpl = async () => due();
  same([Boolean((await guide()).popup), Boolean((await guide("second")).popup)], [true, true], "due for both");
  setupImpl = async () => answer();
  await post(deal);
  same([(await guide()).popup, (await guide("second")).popup], [undefined, undefined], "answered for both");
}

// Opening Setup leaves it due, and answering there ends it.
now += 61_000;
setupImpl = async () => due();
setupOpened("ops", due().data, new Request("https://panel.example/addons/setup"), currentQuietEpoch());
same(Boolean((await guide()).popup), true, "after Setup opened");
setupImpl = async () => answer();
await call("/api/usage-sharing", { method: "POST", headers: csrf, body: JSON.stringify({ enabled: false, first: true }) });
same((await guide()).popup, undefined, "answered in Setup");
`);
});

test("each origin keeps its own header state, and a change drops them all", () => {
  quietProbe(`
const proxied = { "X-Forwarded-Host": "clp.example.com", "X-Forwarded-Proto": "https" };
const direct = { Host: "203.0.113.10:8443" };
setupImpl = async () => answer({ guides: ["domain"], steps: [step("panel-hostname")] });
same((await header(proxied)).badge.steps, 0, "through the proxy");
same((await header(direct)).badge.steps, 1, "on the direct port");
let before = setupCalls;
same((await header(proxied)).badge.steps, 0, "through the proxy again");
same((await header(direct)).badge.steps, 1, "on the direct port again");
same(setupCalls, before, "both are kept");

setupImpl = async () => answer({ guides: ["domain"], steps: [step("panel-hostname", "skipped")] });
await post({ skip: "panel-hostname" });
before = setupCalls;
await header(proxied);
same(setupCalls, before + 1, "a change drops the proxy's");
`);
});

test("nothing is kept while an addon is being switched, and what follows is, with nobody watching the job", () => {
  const dir = mkdtempSync(join(tmpdir(), "clp-toggle-quiet-"));
  try {
    quietProbe(`
const { existsSync, readdirSync, rmSync } = await import("node:fs");
const { createJob, runManagerAction, runManagerJob } = await import("./manager/action.ts");
const { changeSetupPrefs } = await import("./manager/setup.ts");
const { stdio } = await import("./lib/stdio.ts");
const dir = ${JSON.stringify(dir)};
now = new Date().getTime();
process.getuid = () => 0;
const checksFile = dir + "/setup-checks.json";
const options = { jobsDir: dir + "/jobs", lockDir: dir + "/lock", setupFile: dir + "/setup.json", newsFile: dir + "/news.json", sinceFile: dir + "/since", checksFile };
changeSetupPrefs("ops", { firstRun: "seen", ids: [], release: "${CLI_VERSION}" }, options.setupFile);
let on = false;
const flags = [];
setupImpl = async (user) => {
  const write = stdio.out;
  let reply = "";
  stdio.out = (text) => { reply = text; };
  try { await runManagerAction(["setup", "--user=" + user], {}, options); }
  finally { stdio.out = write; }
  const { data } = JSON.parse(reply);
  flags.push(data.jobActive === true);
  return { ok: true, data: { ...data, usageSharing: { answered: true }, actions: on ? [] : [{ id: "x", title: "X", reason: "x", href: "/addons/dns/", addon: null }] } };
};
const asked = async () => { const before = setupCalls; const { badge } = await header(); return [setupCalls - before, badge.actions]; };
const enable = () => createJob("enable", "dns", { ...options, emitReply: false, startUnit: () => ({ ok: true, stdout: "", stderr: "" }) });

for (const [state, code] of [["done", 0], ["failed", 1]]) {
  on = false;
  await enable();
  same(await asked(), [1, 1], "queued");
  same(await asked(), [1, 1], "queued again");
  same(existsSync(checksFile), false, "root's cache while queued");
  const id = readdirSync(options.jobsDir).find((job) => !existsSync(options.jobsDir + "/" + job + "/finishedAt"));
  const ops = { enable: async () => {
    same(await asked(), [1, 1], "running");
    same(existsSync(checksFile), false, "root's cache while running");
    on = true;
    if (code) throw new Error("boom");
  } };
  same(await runManagerJob(id, ops, options.jobsDir, undefined, checksFile), code, "the job");
  same(await asked(), [1, 0], state);
  same(await asked(), [0, 0], state + ", kept");
  same(existsSync(checksFile), true, "root's cache once " + state);
  same(flags.splice(0), [true, true, true, false], "root's answers");
  // The route that starts the next job would drop the header state; here it expires.
  now += 61_000;
  rmSync(checksFile);
}

// A job whose runner died stops counting after a few minutes.
await enable();
now = new Date().getTime() + 7 * 60_000;
await asked();
same((await asked())[0], 0, "an orphaned job");
`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
