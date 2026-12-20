import { describe, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVerbEmitter, emitVerbOk, REPLIED } from "../lib/action";
import { defineAddon, type AddonRequestContext } from "../lib/addon-definition";
import { createAddonApp, jsonResponse } from "../lib/app-http";
import { createAddonAction, type ActionResult } from "../lib/gateway-client";
import type { SmtpState, SmtpTestResult } from "../addons/smtp/action";
import type { SmtpVerbResults } from "../addons/smtp/verbs";
import { compileTargetForArch, parseBuildArgs } from "../tools/build";
import {
  buildSshOptions, deployDevUsage, formatCopyHost, formatSha256Sums, freshInstallScript, mapMachineArch,
  parseDeployDevArgs, swapScript,
} from "../tools/deploy-dev";
import {
  newAddonUsage, parseNewAddonArgs, planAddonFiles, scaffoldAddon, validateAddonName, wiringChecklist,
} from "../tools/new-addon";
import { appRequest } from "./app-request";

const REPO = join(import.meta.dir, "..");

/** Checks that a TypeScript file contains zero runtime import statements (only `import type` allowed). */
function runtimeImportsOf(source: string): string[] {
  const lines = source.split("\n");
  const hits: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith("import ")) continue;
    if (/^import\s+type\b/.test(line)) continue;
    hits.push(line);
  }
  return hits;
}

describe("defineAddon()", () => {
  test("returns the exact definition object and rejects misspelled excess fields at compile time", () => {
    const def = defineAddon({
      name: "demo-addon",
      title: "Demo Addon",
      description: "Verifies defineAddon identity and excess-property checking.",
      targets: [],
    });
    expect(def.name).toBe("demo-addon");
    const same = defineAddon(def);
    expect(same).toBe(def);

    const rejectMisspelledFields = () => defineAddon({
      name: "demo-addon",
      title: "Demo Addon",
      description: "Misspelled fields must fail type-checking.",
      targets: [],
      // @ts-expect-error misspelled delegatable field must fail excess-property check
      delegateable: true,
    });
    expect(typeof rejectMisspelledFields).toBe("function");
  });
});

describe("createAddonApp()", () => {
  const fakeLayout = (
    title: string,
    content: string,
    opts: { notice?: { current: string; latest: string } | null; admin: boolean },
  ) => `<html data-admin="${opts.admin}" data-latest="${opts.notice?.latest ?? ""}"><title>${title}</title>${content}</html>`;

  test("renders GET / with explicit admin flag, custom headers, CSRF cookie, and 500 fallback", async () => {
    let seenCtx: AddonRequestContext | null = null;
    const handle = createAddonApp({
      page: {
        title: "Sample",
        layout: fakeLayout,
        admin: ({ auth }) => Boolean(auth?.roles.includes("ROLE_ADMIN")),
        headers: () => ({ "X-Custom": "yes" }),
        render: (ctx) => {
          seenCtx = ctx;
          if (ctx.url.searchParams.get("boom") === "1") throw new Error("render boom");
          return `<p>hello ${ctx.auth?.user ?? "anon"}</p>`;
        },
      },
    });

    const okRes = await handle(
      appRequest("/"),
      "/",
      { current: "2.1.0", latest: "2.2.0" },
      null,
      { user: "alice", roles: ["ROLE_USER"], accessLevel: "read" },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("X-Custom")).toBe("yes");
    expect(okRes.headers.getSetCookie().some((cookie) => cookie.startsWith("clp_addons_csrf="))).toBe(true);
    expect(await okRes.text()).toBe('<html data-admin="false" data-latest="2.2.0"><title>Sample</title><p>hello alice</p></html>');
    expect(seenCtx!.method).toBe("GET");
    expect(seenCtx!.path).toBe("/");
    expect(seenCtx!.auth?.user).toBe("alice");

    const errRes = await handle(
      appRequest("/?boom=1"),
      "/",
      null,
      null,
      { user: "root", roles: ["ROLE_ADMIN"] },
    );
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get("X-Custom")).toBe("yes");
    expect(errRes.headers.getSetCookie().some((cookie) => cookie.startsWith("clp_addons_csrf="))).toBe(true);
    const errHtml = await errRes.text();
    expect(errHtml).toContain('data-admin="true"');
    expect(errHtml).toContain("render boom");
  });

  test("dispatches static GET routes and ignores prototype keys", async () => {
    const handle = createAddonApp({
      get: {
        "/api/ping": ({ url }) => jsonResponse({ ok: true, q: url.searchParams.get("q") }),
      },
    });
    const ping = await handle(appRequest("/api/ping?q=hi"), "/api/ping");
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ ok: true, q: "hi" });

    for (const bad of ["/api/missing", "toString", "constructor"]) {
      const res = await handle(appRequest(bad.startsWith("/") ? bad : `/${bad}`), bad);
      expect(res.status).toBe(404);
    }
  });

  test("enforces CSRF/origin and bounded JSON body parsing on POST routes", async () => {
    const calls: string[] = [];
    const handle = createAddonApp({
      post: {
        "/api/short": (_ctx, body) => {
          calls.push("short");
          return jsonResponse({ ok: true, received: body });
        },
        "/api/bounded": {
          maxBodyBytes: 32,
          handle: (_ctx, body) => {
            calls.push("bounded");
            return jsonResponse({ ok: true, received: body });
          },
        },
        "/api/empty": {
          body: false,
          handle: () => {
            calls.push("empty");
            return jsonResponse({ ok: true, empty: true });
          },
        },
      },
    });

    // Missing CSRF must be refused before invoking handler.
    expect((await handle(appRequest("/api/short", "POST", { a: 1 }, false), "/api/short")).status).toBe(403);
    expect((await handle(appRequest("/api/empty", "POST", undefined, false), "/api/empty")).status).toBe(403);
    expect(calls).toEqual([]);

    // Valid shorthand POST succeeds.
    const shortRes = await handle(appRequest("/api/short", "POST", { a: 1 }), "/api/short");
    expect(shortRes.status).toBe(200);
    expect(await shortRes.json()).toEqual({ ok: true, received: { a: 1 } });

    // Oversized body fails with 413 before invoking handler.
    const bigRes = await handle(appRequest("/api/bounded", "POST", { text: "x".repeat(64) }), "/api/bounded");
    expect(bigRes.status).toBe(413);
    expect(calls).toEqual(["short"]);

    // Invalid JSON fails with 400.
    const badJsonReq = new Request("https://panel.example.com/addons/test/api/short", {
      method: "POST",
      headers: {
        Host: "panel.example.com",
        Origin: "https://panel.example.com",
        Cookie: "clp_addons_csrf=tok",
        "x-clp-addons-csrf": "tok",
      },
      body: "{not-json",
    });
    expect((await handle(badJsonReq, "/api/short")).status).toBe(400);

    // Empty-body POST (body: false) succeeds with valid CSRF even when no body is sent.
    const emptyReq = new Request("https://panel.example.com/addons/test/api/empty", {
      method: "POST",
      headers: {
        Host: "panel.example.com",
        Origin: "https://panel.example.com",
        Cookie: "clp_addons_csrf=tok",
        "x-clp-addons-csrf": "tok",
      },
    });
    const emptyRes = await handle(emptyReq, "/api/empty");
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ ok: true, empty: true });
    expect(calls).toEqual(["short", "empty"]);
  });

  test("enforces guardMutation before fallback on non-GET/HEAD requests and returns 404 when fallback returns null", async () => {
    const seen: string[] = [];
    const withFallback = createAddonApp({
      fallback: ({ method, path }) => {
        seen.push(`${method} ${path}`);
        if (method === "DELETE" && path.startsWith("/api/items/")) {
          return jsonResponse({ ok: true, deleted: path.slice("/api/items/".length) });
        }
        return null;
      },
    });

    // Mutating request without CSRF/Origin is rejected before reaching fallback.
    const noCsrf = await withFallback(new Request("https://panel.example.com/addons/test/api/items/42", {
      method: "DELETE",
      headers: { Host: "panel.example.com" },
    }), "/api/items/42");
    expect(noCsrf.status).toBe(403);
    expect(seen).toEqual([]);

    // Valid CSRF/Origin passes guardMutation and reaches fallback.
    const del = await withFallback(appRequest("/api/items/42", "DELETE"), "/api/items/42");
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true, deleted: "42" });

    // GET bypasses guardMutation and returns 404 when fallback returns null.
    const miss = await withFallback(appRequest("/api/other", "GET"), "/api/other");
    expect(miss.status).toBe(404);
    expect(await miss.json()).toEqual({ ok: false, error: "not found" });
  });

  test("renders a fail-closed 500 error page when page.admin or page.headers throws", async () => {
    const handle = createAddonApp({
      page: {
        title: "Sample",
        layout: fakeLayout,
        admin: () => { throw new Error("admin lookup failed"); },
        render: () => "<p>unreachable</p>",
      },
    });
    const res = await handle(appRequest("/", "GET"), "/");
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain('data-admin="false"');
    expect(html).toContain("admin lookup failed");
  });
});

describe("typed verb contracts and zero-runtime-import verbs.ts", () => {
  test("createAddonAction and verb emitters enforce verb names and payload shapes at compile time", () => {
    const typedRun = createAddonAction<"smtp", SmtpVerbResults>("smtp");
    const legacyRun = createAddonAction("smtp");
    const emitter = createVerbEmitter<SmtpVerbResults>();

    // Compile-time inference assertions (never executed against live socket).
    const checkTypes = () => {
      const listPromise: Promise<ActionResult<SmtpState>> = typedRun("list");
      const testPromise: Promise<ActionResult<SmtpTestResult>> = typedRun("test", [], "{}");
      const legacyPromise: Promise<ActionResult<SmtpState>> = legacyRun<SmtpState>("list");
      // @ts-expect-error undeclared verb must fail type-checking
      void typedRun("not-a-real-verb");
      // @ts-expect-error root-only (web: false) verb cannot be called from web service
      void typedRun("reconcile");
      // @ts-expect-error wrong payload type for list verb
      emitter.result("list", { wrong: true });
      // @ts-expect-error wrong payload type for deactivate verb
      emitVerbOk<SmtpVerbResults, "deactivate">("deactivate", { deactivated: false });
      // @ts-expect-error undeclared verb on emitter
      emitter.result("not-a-real-verb", {});
      // @ts-expect-error misspelled key in VerbResults contract must fail type-checking
      void createAddonAction<"smtp", { lisst: SmtpState }>("smtp");
      return [listPromise, testPromise, legacyPromise];
    };
    expect(typeof checkTypes).toBe("function");

    // Runtime behavior of emitter helpers.
    const checked = emitter.result("deactivate", { deactivated: true });
    expect(checked).toEqual({ deactivated: true });

    const writes: string[] = [];
    const writeSpy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      expect(emitter.emit("sync-sites", { joined: 2 })).toBe(REPLIED);
      emitVerbOk<SmtpVerbResults, "reconcile">("reconcile", { repaired: 1, joined: 0 });
    } finally {
      writeSpy.mockRestore();
    }
    expect(writes.map((line) => JSON.parse(line))).toEqual([
      { ok: true, data: { joined: 2 } },
      { ok: true, data: { repaired: 1, joined: 0 } },
    ]);
  });

  test("every addons/*/verbs.ts and manager/verbs.ts has zero runtime imports", () => {
    const files = [
      ...[...new Bun.Glob("addons/*/verbs.ts").scanSync(REPO)],
      "manager/verbs.ts",
    ].sort();
    expect(files.length).toBeGreaterThanOrEqual(15);
    const offending = files.flatMap((file) =>
      runtimeImportsOf(readFileSync(join(REPO, file), "utf8")).map((line) => ({ file, line })),
    );
    expect(offending).toEqual([]);
  });
});

describe("tools/new-addon.ts scaffolder", () => {
  test("parses CLI arguments and validates addon names", () => {
    expect(parseNewAddonArgs(["my-addon"])).toEqual({
      name: "my-addon",
      kind: "server",
      title: "My Addon",
      dryRun: false,
      help: false,
    });
    expect(parseNewAddonArgs(["site-tool", "--kind=site", "--title=Site Tool", "--dry-run"])).toEqual({
      name: "site-tool",
      kind: "site",
      title: "Site Tool",
      dryRun: true,
      help: false,
    });
    expect(parseNewAddonArgs(["--help"]).help).toBe(true);
    expect(newAddonUsage()).toContain("bun run new:addon");

    expect(() => parseNewAddonArgs([])).toThrow("missing <name>");
    expect(() => parseNewAddonArgs(["my-addon", "--kind=bad"])).toThrow("invalid --kind");
    expect(() => parseNewAddonArgs(["my-addon", "--unknown"])).toThrow("unknown option");

    expect(validateAddonName("sample-addon")).toBeNull();
    expect(validateAddonName("BadName")).toContain("invalid addon name");
    expect(validateAddonName("9lives")).toContain("invalid addon name");
    expect(validateAddonName("my_addon")).toContain("invalid addon name");
    expect(validateAddonName("trailing-")).toContain("invalid addon name");
    expect(validateAddonName("double--dash")).toContain("invalid addon name");
    for (const reserved of ["manager", "auth", "setup", "access", "constructor"]) {
      expect(validateAddonName(reserved)).toContain("reserved");
    }
    expect(validateAddonName("smtp")).toContain("already exists");
  });

  test("scaffolds server and site addons with zero-runtime-import verbs.ts and valid TypeScript", () => {
    const work = mkdtempSync(join(tmpdir(), "clp-new-addon-test-"));
    try {
      // Dry run creates nothing.
      const dryFiles = scaffoldAddon({ name: "dry-sample", kind: "server", title: "Dry Sample", dryRun: true }, work);
      expect(dryFiles.length).toBe(7);
      expect(existsSync(join(work, "addons/dry-sample"))).toBe(false);

      // Copy lib/ and link node_modules so `bun check` type-checks the generated addons
      // against the repository's exact strict tsconfig settings.
      cpSync(join(REPO, "lib"), join(work, "lib"), { recursive: true });
      cpSync(join(REPO, "addons"), join(work, "addons"), { recursive: true });
      cpSync(join(REPO, "manager"), join(work, "manager"), { recursive: true });
      symlinkSync(join(REPO, "node_modules"), join(work, "node_modules"));

      const serverFiles = scaffoldAddon({ name: "demo-server", kind: "server", title: "Demo Server", dryRun: false }, work);
      const siteFiles = scaffoldAddon({ name: "demo-site", kind: "site", title: 'Demo "Site" Tool', dryRun: false }, work);
      expect(serverFiles.map((f) => f.path)).toEqual(
        planAddonFiles({ name: "demo-server", kind: "server", title: "Demo Server" }).map((f) => f.path),
      );
      expect(siteFiles.length).toBe(7);

      // Check verbs.ts zero runtime imports and exports.
      for (const name of ["demo-server", "demo-site"]) {
        const verbsSrc = readFileSync(join(work, `addons/${name}/verbs.ts`), "utf8");
        expect(runtimeImportsOf(verbsSrc)).toEqual([]);
        expect(verbsSrc).not.toContain("WEB_VERBS");
        expect(verbsSrc).toContain("VerbResults");
      }
      expect(readFileSync(join(work, "addons/demo-server/addon.ts"), "utf8")).not.toContain("delegatable: true");
      expect(readFileSync(join(work, "addons/demo-site/addon.ts"), "utf8")).toContain("delegatable: true");

      // Wire both addons into the temp workspace's gateway-protocol.ts and delegated-access.ts,
      // mirroring the printed wiring checklist, and verify `bun check` reports 0 errors.
      const gwPath = join(work, "lib/gateway-protocol.ts");
      const gwSrc = readFileSync(gwPath, "utf8")
        .replace(
          'import { SMTP_VERBS } from "../addons/smtp/verbs";',
          'import { SMTP_VERBS } from "../addons/smtp/verbs";\nimport { DEMO_SERVER_VERBS } from "../addons/demo-server/verbs";\nimport { DEMO_SITE_VERBS } from "../addons/demo-site/verbs";',
        )
        .replace(
          "  smtp: SMTP_VERBS,",
          '  smtp: SMTP_VERBS,\n  "demo-server": DEMO_SERVER_VERBS,\n  "demo-site": DEMO_SITE_VERBS,',
        );
      writeFileSync(gwPath, gwSrc, "utf8");

      const daPath = join(work, "lib/delegated-access.ts");
      const daSrc = readFileSync(daPath, "utf8")
        .replace(
          'export const DELEGATABLE_ADDONS = ["dns", "git", "maintenance", "instatic", "stager"] as const;',
          'export const DELEGATABLE_ADDONS = ["dns", "git", "maintenance", "instatic", "stager", "demo-site"] as const;',
        )
        .replace(
          '    tabSlug: "stager",\n    previewable: true,\n  },',
          '    tabSlug: "stager",\n    previewable: true,\n  },\n  "demo-site": { addon: "demo-site", title: "Demo Site", summary: "Demo", readActions: ["Read"], writeActions: ["Write"] },',
        )
        .replaceAll('        stager: "off",', '        stager: "off",\n        "demo-site": "off",')
        .replaceAll(
          'stager: "off" },',
          'stager: "off", "demo-site": "off" },',
        )
        .replace(
          '    stager: effectiveAddonAccess(state, role, user, "stager"),',
          '    stager: effectiveAddonAccess(state, role, user, "stager"),\n    "demo-site": effectiveAddonAccess(state, role, user, "demo-site"),',
        )
        .replace(
          "    stager: grants.stager.level,",
          '    stager: grants.stager.level,\n    "demo-site": grants["demo-site"].level,',
        );
      writeFileSync(daPath, daSrc, "utf8");

      const baseTsconfig = JSON.parse(readFileSync(join(REPO, "tsconfig.json"), "utf8"));
      writeFileSync(
        join(work, "tsconfig.scaffold.json"),
        JSON.stringify({
          ...baseTsconfig,
          include: ["lib/assets.d.ts", "addons/demo-server/**/*.ts", "addons/demo-site/**/*.ts"],
        }, null, 2),
        "utf8",
      );

      const check = Bun.spawnSync([process.execPath, "check", "--project", "tsconfig.scaffold.json"], {
        cwd: work,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(check.exitCode, `${check.stdout.toString()}\n${check.stderr.toString()}`).toBe(0);

      // Verify wiring checklist mentions all required files.
      const serverChecklist = wiringChecklist("demo-server", "server");
      for (const item of [
        "addons/catalog.ts",
        "lib/gateway-protocol.ts",
        "cli/addon-dispatch.ts",
        "tools/preview-ui.ts",
        "docs/decisions/demo-server.md",
        "docs/DECISIONS.md",
        "test-web-verbs.test.ts --update-snapshots",
      ]) {
        expect(serverChecklist).toContain(item);
      }
      expect(wiringChecklist("demo-site", "site")).toContain("lib/delegated-access.ts");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe("tools/build.ts and tools/deploy-dev.ts helpers", () => {
  test("parseBuildArgs handles --dev and --arch cleanly", () => {
    expect(parseBuildArgs([])).toEqual({ dev: false });
    expect(parseBuildArgs(["--dev"])).toEqual({ dev: true });
    expect(parseBuildArgs(["--dev", "--arch=arm64"])).toEqual({ dev: true, arch: "arm64" });
    expect(parseBuildArgs(["--arch", "x64"])).toEqual({ dev: false, arch: "x64" });
    expect(() => parseBuildArgs(["--arch=ppc64"])).toThrow("unsupported --arch");
    expect(() => parseBuildArgs(["--bogus"])).toThrow("unknown build option");
    expect(compileTargetForArch("x64")).toBe("bun-linux-x64");
    expect(compileTargetForArch("arm64")).toBe("bun-linux-arm64");
  });

  test("parseDeployDevArgs supports remote, env vars, --local, and rejects invalid combinations", () => {
    expect(parseDeployDevArgs(["--host=root@10.0.0.5"], {})).toEqual({
      host: "root@10.0.0.5",
      key: undefined,
      knownHosts: undefined,
      local: false,
      aot: false,
      noRepair: false,
      addons: [],
      help: false,
    });
    expect(parseDeployDevArgs(["--no-repair", "--aot", "--addons=smtp,maintenance,smtp"], {
      DEV_HOST: "root@vm.test",
      DEV_KEY: "/tmp/id_test",
      DEV_KNOWN_HOSTS: "/tmp/known_hosts",
    })).toEqual({
      host: "root@vm.test",
      key: "/tmp/id_test",
      knownHosts: "/tmp/known_hosts",
      local: false,
      aot: true,
      noRepair: true,
      addons: ["smtp", "maintenance"],
      help: false,
    });
    expect(parseDeployDevArgs(["--local", "--no-repair"], { DEV_HOST: "root@ignored" })).toEqual({
      local: true,
      aot: false,
      noRepair: true,
      addons: [],
      help: false,
    });
    expect(parseDeployDevArgs(["--help"], {}).help).toBe(true);
    expect(() => parseDeployDevArgs([], {})).toThrow("missing target");
    expect(() => parseDeployDevArgs(["--local", "--host=root@vm"], {})).toThrow("--local cannot be combined");
    expect(() => parseDeployDevArgs(["--host=root@vm", "--addons=Bad_Name"], {})).toThrow("invalid addon name");
    expect(() => parseDeployDevArgs(["--nope"], {})).toThrow("unknown option");
  });

  test("mapMachineArch, formatCopyHost, buildSshOptions, and deploy scripts behave as expected", () => {
    expect(mapMachineArch("x86_64\n")).toBe("x64");
    expect(() => parseDeployDevArgs(["--host="], { DEV_HOST: "root@fallback" })).toThrow("non-empty value");
    expect(() => parseDeployDevArgs(["--key="], { DEV_HOST: "root@vm", DEV_KEY: "/tmp/k" })).toThrow("non-empty value");
    expect(() => parseDeployDevArgs(["--known-hosts="], { DEV_HOST: "root@vm" })).toThrow("non-empty value");
    expect(() => parseDeployDevArgs(["--local", "--host="], {})).toThrow("non-empty value");
    expect(() => parseDeployDevArgs(["--host=-oProxyCommand=id"], {})).toThrow("must not start with '-'");
    expect(() => parseDeployDevArgs([], { DEV_HOST: "-oProxyCommand=id" })).toThrow("must not start with '-'");
    expect(() => parseDeployDevArgs(["--host=root@vm", "--key=/tmp/it's.key"], {})).toThrow("single quotes");
    expect(() => parseDeployDevArgs(["--host=root@vm", "--known-hosts=/tmp/it's"], {})).toThrow("single quotes");
    expect(mapMachineArch("aarch64")).toBe("arm64");
    expect(mapMachineArch("arm64")).toBe("arm64");
    expect(() => mapMachineArch("i686")).toThrow("unsupported target architecture");

    expect(formatCopyHost("root@2001:db8::1")).toBe("root@[2001:db8::1]");
    expect(formatCopyHost("2001:db8::1")).toBe("[2001:db8::1]");
    expect(formatCopyHost("root@vm.example.com")).toBe("root@vm.example.com");
    expect(formatCopyHost("root@192.0.2.10")).toBe("root@192.0.2.10");

    const withoutKey = buildSshOptions({ controlPath: "/tmp/s" });
    expect(withoutKey).not.toContain("-i");
    expect(withoutKey).not.toContain("StrictHostKeyChecking=yes");

    const withKeyAndHosts = buildSshOptions({
      key: "/tmp/key",
      knownHosts: "/tmp/kh",
      controlPath: "/tmp/s",
    });
    expect(withKeyAndHosts).toContain("-i");
    expect(withKeyAndHosts).toContain("/tmp/key");
    expect(withKeyAndHosts).toContain("UserKnownHostsFile=/tmp/kh");
    expect(withKeyAndHosts).toContain("StrictHostKeyChecking=yes");

    expect(formatSha256Sums("clp-addons-linux-x64", "a".repeat(64))).toBe(`${"a".repeat(64)}  clp-addons-linux-x64\n`);

    const withRepair = swapScript({ stagedSource: "/root/clp-addons-new", repair: true });
    expect(withRepair).toContain("mv -f /usr/local/bin/.clp-addons.new /usr/local/bin/clp-addons");
    expect(withRepair).toContain("systemctl is-active --quiet clp-addons.service");
    expect(withRepair).toContain("clp-addons repair");
    expect(withRepair).toContain("/usr/local/bin/.clp-addons.previous");
    expect(withRepair).toContain("flock -w 60 9");

    const withoutRepair = swapScript({ stagedSource: "/root/clp-addons-new", repair: false });
    expect(withoutRepair).not.toContain("clp-addons repair");
    expect(withoutRepair).toContain("systemctl restart");

    const fresh = freshInstallScript({
      stageDir: "/tmp/stage",
      artifact: "clp-addons-linux-arm64",
      addons: ["smtp", "maintenance"],
    });
    expect(fresh).toContain("'/tmp/stage/clp-addons-linux-arm64' 'install' '--local=/tmp/stage' 'smtp' 'maintenance'");

    expect(deployDevUsage()).toContain("--host=root@<vm>");
    const helpRun = Bun.spawnSync([process.execPath, join(REPO, "tools/deploy-dev.ts"), "--help"], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(helpRun.exitCode).toBe(0);
    expect(helpRun.stdout.toString()).toContain("--local");
  });
});
