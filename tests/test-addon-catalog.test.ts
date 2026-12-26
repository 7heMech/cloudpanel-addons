import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ADDONS, ADDON_NAMES, addonHandler, releaseLine, templateWatchPaths } from "../addons/catalog";
import { enableNotice } from "../lib/addon-changes";
import type { AddonSpec } from "../lib/addon-definition";
import { dashboardUrlFor } from "../cli/addons";
import { CLI_ACTION_LOADERS, CLI_ADDON_NAMES, CLI_ADDON_USAGE, CLI_COMMAND_SPECS, type CliAddonName } from "../cli/addon-dispatch";
import { runNewSiteWork } from "../cli/addon-hooks";
import { CLI_ARTIFACT, cliArtifactForArch } from "../lib/paths";
import { compareSemver } from "../lib/semver";

const REPO = join(import.meta.dir, "..");

test("every addon is named once and its paths come from its name", () => {
  expect(new Set(ADDON_NAMES).size).toBe(ADDON_NAMES.length);
  for (const name of ADDON_NAMES) {
    const spec = ADDONS[name]!;
    expect(spec.name).toBe(name);
    // Derived, not declared: a definition cannot name a config file that is
    // not the one provisioning, repair and uninstall will look for.
    expect(spec.configFile).toBe(`/etc/clp-addons/${name}.conf`);
    expect(spec.stateDir).toBe(`/var/lib/clp-addons/${name}`);
    expect(spec.title).toBeTruthy();
    expect(spec.description).toBeTruthy();
  }
});

test("the handler lookup answers for a name that is not an addon", () => {
  expect(addonHandler("not-an-addon")).toBeUndefined();
});

test("every declared injection target is represented in the watch paths", () => {
  const watched = templateWatchPaths();
  for (const name of ADDON_NAMES) {
    for (const target of ADDONS[name]!.targets) {
      expect(watched).toContain(`/home/clp/htdocs/app/files/templates/${target.template}`);
    }
  }
  expect(new Set(watched).size).toBe(watched.length);
  expect([...watched].sort()).toEqual(watched);
});

test("every addon in the catalog declares its privileged action", () => {
  for (const name of ADDON_NAMES) {
    expect(typeof ADDONS[name]!.action).toBe("function");
  }
});

// Enabling these runs a hook, or starts repair or a required unit, and still
// changes nothing by itself. A new addon with one says what it changes in
// `enabling`, or is listed here with why it need not.
const ENABLES_QUIETLY: Record<string, string> = {
  redirects: "asks first until switched to automatic, and has nothing to do without a redirect",
  dns: "asks first until switched to automatic, and has nothing to do without a connection",
  smtp: "only reapplies profiles saved earlier; a missing Postfix is said by lib/addon-changes.ts",
  "wp-tools": "every automation starts switched off",
  stager: "repair only expires job records and fixes copies it made",
  git: "repair only expires job records and tends repositories set up earlier",
  instatic: "only reconnects sites made earlier; a missing Docker is said by lib/addon-changes.ts",
};

test("an addon that can change the server when enabled says what it changes, or is listed with why it need not", () => {
  const changes = ADDON_NAMES.filter((name) => {
    const { activate, panelBlock, requiresUnits, repair } = ADDONS[name]!;
    return activate || panelBlock || requiresUnits?.length || repair;
  });
  expect(changes.filter((name) => !ADDONS[name]!.enabling?.length && !ENABLES_QUIETLY[name])).toEqual([]);
  expect(Object.keys(ENABLES_QUIETLY).filter((name) => !changes.includes(name) || ADDONS[name]!.enabling)).toEqual([]);
  for (const name of ADDON_NAMES) {
    const lines = ADDONS[name]!.enabling ?? [];
    expect(lines.length).toBeLessThanOrEqual(3);
    for (const line of lines) expect(line).toMatch(/^[A-Z].*\.$/);
  }
});

test("every addon says what disabling leaves, stops or sets back", () => {
  // Its additions to CloudPanel's pages are all it has, and every addon's line says those go.
  const quiet = ["panel-tweaks"];
  expect(ADDON_NAMES.filter((name) => !ADDONS[name]!.disabling?.length)).toEqual(quiet);
  for (const name of ADDON_NAMES) {
    for (const line of ADDONS[name]!.disabling ?? []) expect(line).toMatch(/^[A-Z].*\.$/);
  }
});

// What toggling does by an addon's name in the CLI, outside its own hooks, and
// the words its texts say it with.
const BY_NAME: Record<string, RegExp> = { instatic: /nightly recovery backups stop/ };

test("what a toggle does by an addon's name is in that addon's text", () => {
  const source = ["provision", "toggle", "reconcile"].map((file) => readFileSync(join(REPO, "cli", `${file}.ts`), "utf8")).join("\n");
  const named = ADDON_NAMES.filter((name) => new RegExp(`\\.name [!=]== "${name}"`).test(source));
  expect(named).toEqual(Object.keys(BY_NAME));
  for (const name of named) expect(ADDONS[name]!.disabling!.join(" ")).toMatch(BY_NAME[name]!);
  // The guard repair keeps without System Tweaks.
  expect(source).toContain("settlePhpGuard(");
  expect(ADDONS["system-tweaks"]!.disabling!.join(" ")).toContain("PHP upload-progress fix stays on");
});

test("Site Managers' access from the start is said where Access starts with it", () => {
  const says = ADDON_NAMES.filter((name) => enableNotice(ADDONS[name]!, { lock: "unlocked", installed: () => true }).lines.some((line) => line.startsWith("Site Managers can use it")));
  expect(says).toEqual(["git", "instatic"]);
});

test("new-site work runs Redirects before DNS, and DNS before SMTP Relay", () => {
  const order = ADDON_NAMES.filter((name) => ADDONS[name]!.newSites);
  expect(order).toContain("redirects");
  expect(order).toContain("dns");
  expect(order).toContain("smtp");
  expect(order.indexOf("redirects")).toBeLessThan(order.indexOf("dns"));
  expect(order.indexOf("dns")).toBeLessThan(order.indexOf("smtp"));
});

test("server and panel addons appear before site tools in catalog order", () => {
  const foundational = ["system-tweaks", "firewall", "redirects", "dns", "security-keys", "panel-tweaks", "resource-limits", "smtp"];
  const siteTools = ["wp-tools", "stager", "maintenance", "git", "instatic", "terminal"];
  expect(ADDON_NAMES.slice(0, foundational.length)).toEqual(foundational);
  expect(ADDON_NAMES.slice(foundational.length)).toEqual(siteTools);
});

test("imports point from what changes most to what changes least", () => {
  const imports = (dir: string) => [...new Bun.Glob(`${dir}/**/*.ts`).scanSync(REPO)].flatMap((file) =>
    [...readFileSync(join(REPO, file), "utf8").matchAll(/from "(\.[^"]+)"/g)]
      .map((match) => ({ file, target: join(dirname(file), match[1]!) })));
  const offending = [
    // lib/ is shared by every side and imports only itself, plus the addons' verb tables, which have no runtime imports.
    ...imports("lib").filter(({ target }) => !target.startsWith("lib/") && !/^addons\/[^/]+\/verbs$|^manager\/verbs$/.test(target)),
    // An addon builds on lib/ and on other addons, never on the commands or the manager.
    ...imports("addons").filter(({ target }) => target.startsWith("cli/") || target.startsWith("manager/")),
    ...imports("manager").filter(({ target }) => target.startsWith("cli/")),
  ];
  expect(offending).toEqual([]);
});

test("the manager and the auth gateway are not addons", () => {
  // They have no config file to enable, no mount path of their own and no
  // state to keep. Giving them definitions would make the catalog describe
  // things that cannot be toggled.
  expect(ADDON_NAMES).not.toContain("manager");
  expect(ADDON_NAMES).not.toContain("auth");
  // Both are still dispatched before the catalog is consulted, so neither is an
  // "unknown action addon".
  const root = process.getuid?.() === 0;
  const action = (addon: string) => {
    const result = Bun.spawnSync([process.execPath, join(REPO, "cli/index.ts"), "action", addon], {
      stdin: new Uint8Array(), stdout: "pipe", stderr: "pipe",
    });
    return `${result.stdout.toString()}${result.stderr.toString()}`;
  };
  const auth = action("auth");
  expect(auth).not.toContain("unknown action addon");
  expect(auth).toContain(root ? '"valid":false' : "'auth' modifies system state");
  const manager = action("manager");
  expect(manager).not.toContain("unknown action addon");
  expect(manager).toContain(root ? "unknown manager verb" : "'manager' modifies system state");
});

test("each release architecture has its own artifact, and the installer downloads the one the updater does", () => {
  expect(cliArtifactForArch("x64")).toBe("clp-addons-linux-x64");
  expect(cliArtifactForArch("arm64")).toBe("clp-addons-linux-arm64");
  expect(() => cliArtifactForArch("ia32")).toThrow("no clp-addons release is built for ia32");
  expect(CLI_ARTIFACT).toBe(cliArtifactForArch(process.arch));
  const installer = readFileSync(join(REPO, "install.sh"), "utf8");
  for (const arch of ["x64", "arm64"]) expect(installer).toContain(`ARTIFACT="${cliArtifactForArch(arch)}"`);
});

test("new-site work starts in catalog order and a slow addon only gets a head start", async () => {
  const events: string[] = [];
  const spec = (label: string, ms: number) => ({
    newSites: { label, run: async () => { events.push(`${label} start`); await Bun.sleep(ms); events.push(`${label} end`); return null; } },
  }) as unknown as AddonSpec;
  await runNewSiteWork([spec("DNS", 150), spec("SMTP", 1)], 20);
  expect(events).toEqual(["DNS start", "SMTP start", "SMTP end", "DNS end"]);

  events.length = 0;
  await runNewSiteWork([spec("DNS", 1), spec("SMTP", 1)], 1000);
  expect(events).toEqual(["DNS start", "DNS end", "SMTP start", "SMTP end"]);
});

test("the dashboard URL is the custom domain, else port 8443 by hostname or public address", () => {
  const addresses = { ipv4: "203.0.113.7", ipv6: "2001:db8::7" };
  expect(dashboardUrlFor({ customDomain: "panel.example.com", vhostHost: "box.example.com", addresses })).toBe("https://panel.example.com/addons/");
  expect(dashboardUrlFor({ vhostHost: "box.example.com", addresses })).toBe("https://box.example.com:8443/addons/");
  expect(dashboardUrlFor({ vhostHost: null, addresses })).toBe("https://203.0.113.7:8443/addons/");
  // IPv6-only, or more than one IPv4 that cannot be told apart.
  expect(dashboardUrlFor({ vhostHost: null, addresses: { ipv4: null, ipv6: "2001:db8::7" } })).toBe("https://[2001:db8::7]:8443/addons/");
  expect(dashboardUrlFor({ vhostHost: null, addresses: { ipv4: null, ipv6: "" } })).toBe("https://<server-ip>:8443/addons/");
});

test("notices name the stable release they ship in, never an rc", () => {
  for (const name of ADDON_NAMES) {
    const spec = ADDONS[name]!;
    for (const release of [spec.added, ...(spec.changed ?? []).map((change) => change.in)]) {
      if (release !== undefined) expect(release, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
  }
});

test("an addon has one short sentence for a whole release, and for 2.5.0 the only one", () => {
  for (const name of ADDON_NAMES) {
    const recent = ADDONS[name]!.changed ?? [];
    // Who comes from 2.0 reads one sentence too, not one for each release between.
    for (const change of recent) expect(compareSemver(change.in, "2.5.0"), name).toBeGreaterThanOrEqual(0);
    expect(new Set(recent.map((change) => change.in)).size, name).toBe(recent.length);
    for (const { note } of recent) expect(note.length, `${name}: ${note}`).toBeLessThanOrEqual(130);
  }
});

test("a release's rcs are on its line", () => {
  expect(releaseLine("2.5.0-rc.3")).toBe("2.5.0");
  expect(releaseLine("v2.5.0")).toBe("2.5.0");
  expect(releaseLine("2.5.0+build.1")).toBe("2.5.0");
});

test("cli lazy dispatch tables match the addon catalog", async () => {
  expect<string[]>([...CLI_ADDON_NAMES]).toEqual(ADDON_NAMES);
  const catalogUsage = Object.values(ADDONS).flatMap((spec) =>
    Object.values(spec.commands ?? {}).flatMap((command) => command.usage ? [command.usage] : []),
  );
  expect([...CLI_ADDON_USAGE]).toEqual(catalogUsage);

  for (const name of ADDON_NAMES) {
    const loader = CLI_ACTION_LOADERS[name as CliAddonName];
    expect(typeof loader).toBe("function");
    expect(await loader()).toBe(ADDONS[name]!.action!);
  }

  const catalogCommands = Object.values(ADDONS).flatMap((spec) =>
    Object.entries(spec.commands ?? {}).map(([cmd, def]) => [cmd, { addon: spec.name, def }] as const),
  );
  expect(Object.keys(CLI_COMMAND_SPECS).sort()).toEqual(catalogCommands.map(([cmd]) => cmd).sort());
  for (const [cmd, { addon, def }] of catalogCommands) {
    const dispatch = CLI_COMMAND_SPECS[cmd]!;
    expect<string>(dispatch.addon).toBe(addon);
    expect(Boolean(dispatch.root)).toBe(Boolean(def.root));
    expect(Boolean(dispatch.enabledOnly)).toBe(Boolean(def.enabledOnly));
    expect(dispatch.usage).toBe(def.usage);
    expect(await dispatch.load()).toBe(def.run);
  }
});
