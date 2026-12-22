// Scaffolds a minimal starter addon under addons/<name>/ without editing shared
// registry files. Run with:
//
//   bun run new:addon <name> [--kind=server|site] [--title="..."] [--dry-run]
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type AddonKind = "server" | "site";

export interface NewAddonOptions {
  name: string;
  kind: AddonKind;
  title: string;
  dryRun: boolean;
  help: boolean;
}

export interface PlannedFile {
  /** Path relative to the repository root (for example `addons/my-addon/addon.ts`). */
  path: string;
  content: string;
}

export const ADDON_NAME_RE = /^[a-z][a-z0-9-]*$/;

export const RESERVED_ADDON_NAMES: ReadonlySet<string> = new Set([
  "access",
  "api",
  "auth",
  "catalog",
  "constructor",
  "default",
  "health",
  "manager",
  "php-resources",
  "prototype",
  "setup",
  "update",
  "__proto__",
]);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function newAddonUsage(): string {
  return [
    "Usage: bun run new:addon <name> [--kind=server|site] [--title=\"...\"] [--dry-run]",
    "",
    "Options:",
    "  --kind=server|site   Server-wide admin addon (default) or delegatable per-site addon",
    "  --title=\"...\"        Display title shown on the Addons page (defaults to Title Case from <name>)",
    "  --dry-run            Print planned files and wiring steps without writing to disk",
    "  --help, -h           Show this message",
  ].join("\n");
}

function wordsOf(name: string): string[] {
  return name.split("-").filter(Boolean);
}

export function defaultTitle(name: string): string {
  return wordsOf(name)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function pascalCase(name: string): string {
  return wordsOf(name)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
}

export function camelCase(name: string): string {
  const pascal = pascalCase(name);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

export function screamingSnake(name: string): string {
  return name.replaceAll("-", "_").toUpperCase();
}

/**
 * Validates `<name>` against the addon slug pattern, reserved platform names,
 * and existing directories under `addonsDir`.
 */
export function validateAddonName(name: string, addonsDir = join(REPO_ROOT, "addons")): string | null {
  if (!name) return "missing addon name";
  if (!ADDON_NAME_RE.test(name) || name.endsWith("-") || name.includes("--")) {
    return `invalid addon name '${name}': use lowercase letters, digits, and single hyphens (matching /^[a-z][a-z0-9-]*$/)`;
  }
  if (RESERVED_ADDON_NAMES.has(name)) {
    return `'${name}' is a reserved platform name`;
  }
  if (existsSync(join(addonsDir, name))) {
    return `addons/${name} already exists`;
  }
  return null;
}

export function parseNewAddonArgs(argv: string[]): NewAddonOptions {
  let name = "";
  let kind: AddonKind = "server";
  let title = "";
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg.startsWith("--kind=")) {
      const value = arg.slice("--kind=".length);
      if (value !== "server" && value !== "site") {
        throw new Error(`invalid --kind '${value}': expected 'server' or 'site'`);
      }
      kind = value;
      continue;
    }
    if (arg === "--kind") {
      const value = argv[++i];
      if (value !== "server" && value !== "site") {
        throw new Error(`invalid --kind '${value ?? ""}': expected 'server' or 'site'`);
      }
      kind = value;
      continue;
    }
    if (arg.startsWith("--title=")) {
      title = arg.slice("--title=".length).trim();
      continue;
    }
    if (arg === "--title") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--title requires a value");
      title = value.trim();
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`unknown option '${arg}'`);
    }
    if (name) {
      throw new Error(`unexpected positional argument '${arg}'`);
    }
    name = arg;
  }

  if (help) {
    return { name: "", kind, title: "", dryRun, help: true };
  }
  if (!name) {
    throw new Error("missing <name>. Run with --help for usage.");
  }

  return {
    name,
    kind,
    title: title || defaultTitle(name),
    dryRun,
    help: false,
  };
}

function renderAddonTs(name: string, kind: AddonKind, title: string): string {
  const pascal = pascalCase(name);
  const screaming = screamingSnake(name);
  const description = kind === "site"
    ? `Manage per-site ${title} settings from CloudPanel.`
    : `Manage ${title} settings for this server from CloudPanel.`;
  const site = kind === "site";

  return `import { defineAddon } from "../../lib/addon-definition";
import { run${pascal}Action } from "./action";
import { handle } from "./app/index";
${site ? `import { ${screaming}_TARGETS } from "./inject/targets";\n` : ""}
export const ${screaming}_ADDON = defineAddon({
  name: ${JSON.stringify(name)},
  title: ${JSON.stringify(title)},
  description: ${JSON.stringify(description)},
  targets: ${site ? `${screaming}_TARGETS` : "[]"},
  handler: handle,
  action: run${pascal}Action,
});
`;
}

function renderVerbsTs(name: string, kind: AddonKind): string {
  const pascal = pascalCase(name);
  const screaming = screamingSnake(name);

  if (kind === "site") {
    return `// Every verb \`clp-addons action ${name}\` takes, and who may ask root for it from the web.
// Keep this file free of runtime imports so the root gateway stays lightweight.

export interface ${pascal}SiteState {
  domain: string;
  enabled: boolean;
  updatedAt: string | null;
}

export const ${screaming}_VERBS = {
  status: { web: "delegated-read" },
  save: { web: "delegated-write" },
} as const;

export type ${pascal}Verb = keyof typeof ${screaming}_VERBS;

export interface ${pascal}VerbResults extends Record<${pascal}Verb, unknown> {
  status: ${pascal}SiteState;
  save: ${pascal}SiteState;
}
`;
  }

  return `// Every verb \`clp-addons action ${name}\` takes, and who may ask root for it from the web.
// Keep this file free of runtime imports so the root gateway stays lightweight.

export interface ${pascal}State {
  enabled: boolean;
  updatedAt: string | null;
}

export const ${screaming}_VERBS = {
  state: { web: "admin" },
  save: { web: "admin" },
} as const;

export type ${pascal}Verb = keyof typeof ${screaming}_VERBS;

export interface ${pascal}VerbResults extends Record<${pascal}Verb, unknown> {
  state: ${pascal}State;
  save: ${pascal}State;
}
`;
}

function renderActionTs(name: string, kind: AddonKind): string {
  const pascal = pascalCase(name);
  const screaming = screamingSnake(name);

  if (kind === "site") {
    return `import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createVerbEmitter, DELEGATED_FLAG_NAMES, failAction, parseActionFlags, parseDelegatedFlags,
  readJsonRequest, replyToAction, requireRoot,
} from "../../lib/action";
import { writeFileAtomic } from "../../lib/atomic-write";
import { authorizeDelegatedAction } from "../../lib/delegated-access";
import { addonStateDir, PANEL_DB, ROOT_UID } from "../../lib/paths";
import { validateDomain } from "../../lib/panel-identity";
import { isTrustedFile } from "../../lib/trusted-file";
import { ${screaming}_VERBS, type ${pascal}SiteState, type ${pascal}Verb, type ${pascal}VerbResults } from "./verbs";

const VERBS = Object.keys(${screaming}_VERBS) as ${pascal}Verb[];
const reply = createVerbEmitter<${pascal}VerbResults>();
const MAX_INPUT_BYTES = 16 * 1024;

export interface ${pascal}ActionPaths {
  stateDir: string;
  panelDb: string;
  accessFile?: string;
  rootUid: number;
}

export interface ${pascal}ActionOptions {
  paths?: Partial<${pascal}ActionPaths>;
  input?: string;
  emitReply?: boolean;
  rootUid?: number;
  accessRootUid?: number;
}

export const DEFAULT_${screaming}_PATHS: ${pascal}ActionPaths = {
  stateDir: addonStateDir(${JSON.stringify(name)}),
  panelDb: PANEL_DB,
  rootUid: ROOT_UID,
};

function readSiteState(paths: ${pascal}ActionPaths, domain: string): ${pascal}SiteState {
  const file = join(paths.stateDir, \`\${domain}.json\`);
  if (!existsSync(file)) return { domain, enabled: false, updatedAt: null };
  if (!isTrustedFile(lstatSync(file), paths.rootUid)) failAction(\`untrusted state file: \${file}\`);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<${pascal}SiteState>;
  return {
    domain,
    enabled: Boolean(parsed.enabled),
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
  };
}

function writeSiteState(paths: ${pascal}ActionPaths, state: ${pascal}SiteState): ${pascal}SiteState {
  const file = join(paths.stateDir, \`\${state.domain}.json\`);
  writeFileAtomic(file, \`\${JSON.stringify(state, null, 2)}\\n\`, { mode: 0o600, createParent: true });
  return state;
}

export async function execute${pascal}Action(
  argv: string[],
  options: ${pascal}ActionOptions = {},
): Promise<${pascal}SiteState> {
  requireRoot(${JSON.stringify(name)}, options.rootUid);
  const verb = argv[0] as ${pascal}Verb | undefined;
  if (!verb || !VERBS.includes(verb)) {
    failAction(\`usage: clp-addons action ${name} {\${VERBS.join("|")}} --domain <domain>\`);
  }

  const { values } = parseActionFlags(argv.slice(1), {
    values: ["--domain", ...DELEGATED_FLAG_NAMES],
  });
  const delegated = parseDelegatedFlags(values, {
    allowPreview: verb === "status",
    verb,
  });
  const domain = validateDomain(values["--domain"] ?? "");
  if (!domain) failAction("a valid --domain is required");

  const paths: ${pascal}ActionPaths = { ...DEFAULT_${screaming}_PATHS, ...options.paths };

  authorizeDelegatedAction({
    addon: ${JSON.stringify(name)},
    asUser: delegated.asUser,
    previewUser: delegated.previewUser,
    accessLevel: delegated.accessLevel,
    writeRequired: verb === "save",
    panelDb: paths.panelDb,
    accessFile: paths.accessFile,
    accessRootUid: options.accessRootUid,
    domain,
  });

  switch (verb) {
    case "status":
      return reply.result("status", readSiteState(paths, domain));
    case "save": {
      const body = await readJsonRequest(options.input, MAX_INPUT_BYTES);
      if (typeof body.enabled !== "boolean") failAction("enabled must be true or false");
      const next: ${pascal}SiteState = {
        domain,
        enabled: body.enabled,
        updatedAt: new Date().toISOString(),
      };
      return reply.result("save", writeSiteState(paths, next));
    }
  }
}

export async function run${pascal}Action(
  argv: string[],
  options: ${pascal}ActionOptions = {},
): Promise<number> {
  return replyToAction(${JSON.stringify(name)}, options.emitReply !== false, () => execute${pascal}Action(argv, options));
}
`;
  }

  return `import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createVerbEmitter, failAction, parseActionFlags, readJsonRequest, replyToAction, requireRoot,
} from "../../lib/action";
import { writeFileAtomic } from "../../lib/atomic-write";
import { addonStateDir, ROOT_UID } from "../../lib/paths";
import { isTrustedFile } from "../../lib/trusted-file";
import { ${screaming}_VERBS, type ${pascal}State, type ${pascal}Verb, type ${pascal}VerbResults } from "./verbs";

const VERBS = Object.keys(${screaming}_VERBS) as ${pascal}Verb[];
const reply = createVerbEmitter<${pascal}VerbResults>();
const MAX_INPUT_BYTES = 16 * 1024;

export interface ${pascal}ActionPaths {
  stateFile: string;
  rootUid: number;
}

export interface ${pascal}ActionOptions {
  paths?: Partial<${pascal}ActionPaths>;
  input?: string;
  emitReply?: boolean;
  rootUid?: number;
}

export const DEFAULT_${screaming}_PATHS: ${pascal}ActionPaths = {
  stateFile: join(addonStateDir(${JSON.stringify(name)}), "config.json"),
  rootUid: ROOT_UID,
};

function readState(paths: ${pascal}ActionPaths): ${pascal}State {
  if (!existsSync(paths.stateFile)) return { enabled: false, updatedAt: null };
  if (!isTrustedFile(lstatSync(paths.stateFile), paths.rootUid)) {
    failAction(\`untrusted state file: \${paths.stateFile}\`);
  }
  const parsed = JSON.parse(readFileSync(paths.stateFile, "utf8")) as Partial<${pascal}State>;
  return {
    enabled: Boolean(parsed.enabled),
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
  };
}

function writeState(paths: ${pascal}ActionPaths, state: ${pascal}State): ${pascal}State {
  writeFileAtomic(paths.stateFile, \`\${JSON.stringify(state, null, 2)}\\n\`, { mode: 0o600, createParent: true });
  return state;
}

export async function execute${pascal}Action(
  argv: string[],
  options: ${pascal}ActionOptions = {},
): Promise<${pascal}State> {
  requireRoot(${JSON.stringify(name)}, options.rootUid);
  const verb = argv[0] as ${pascal}Verb | undefined;
  if (!verb || !VERBS.includes(verb)) {
    failAction(\`usage: clp-addons action ${name} {\${VERBS.join("|")}}\`);
  }
  parseActionFlags(argv.slice(1), {});

  const paths: ${pascal}ActionPaths = { ...DEFAULT_${screaming}_PATHS, ...options.paths };
  switch (verb) {
    case "state":
      return reply.result("state", readState(paths));
    case "save": {
      const body = await readJsonRequest(options.input, MAX_INPUT_BYTES);
      if (typeof body.enabled !== "boolean") failAction("enabled must be true or false");
      const next: ${pascal}State = {
        enabled: body.enabled,
        updatedAt: new Date().toISOString(),
      };
      return reply.result("save", writeState(paths, next));
    }
  }
}

export async function run${pascal}Action(
  argv: string[],
  options: ${pascal}ActionOptions = {},
): Promise<number> {
  return replyToAction(${JSON.stringify(name)}, options.emitReply !== false, () => execute${pascal}Action(argv, options));
}
`;
}

function renderServiceTs(name: string, kind: AddonKind, title: string): string {
  const pascal = pascalCase(name);
  const camel = camelCase(name);

  if (kind === "site") {
    return `import { createAddonAction, unwrapAction } from "../../../lib/gateway-client";
import { fetchSiteContext, type SiteContext } from "../../../lib/site-context";
import type { ${pascal}SiteState, ${pascal}VerbResults } from "../verbs";

// Register "${name}" in ADDON_VERBS in lib/gateway-protocol.ts before building.
const run = createAddonAction<${JSON.stringify(name)}, ${pascal}VerbResults>(${JSON.stringify(name)}, {
  defaultTimeout: 15_000,
});

export const ${camel}Service = {
  async site(domain: string, previewUser?: string): Promise<{ state: ${pascal}SiteState; context: SiteContext }> {
    // Root answers first, so a site that is not the caller's reads as refused.
    const args = [\`--domain=\${domain}\`, ...(previewUser ? [\`--preview-user=\${previewUser}\`] : [])];
    const state = unwrapAction(await run("status", args), ${JSON.stringify(`${title} state is unavailable`)});
    return { state, context: await fetchSiteContext(domain) };
  },

  save(domain: string, enabled: boolean) {
    return run("save", [\`--domain=\${domain}\`], JSON.stringify({ enabled }));
  },
};
`;
  }

  return `import { createAddonAction } from "../../../lib/gateway-client";
import type { ${pascal}VerbResults } from "../verbs";

// Register "${name}" in ADDON_VERBS in lib/gateway-protocol.ts before building.
const run = createAddonAction<${JSON.stringify(name)}, ${pascal}VerbResults>(${JSON.stringify(name)}, {
  defaultTimeout: 15_000,
});

export const ${camel}Service = {
  state: () => run("state"),
  save: (enabled: boolean) => run("save", [], JSON.stringify({ enabled })),
};
`;
}

function renderViewsTs(name: string, kind: AddonKind, title: string): string {
  const pascal = pascalCase(name);

  if (kind === "site") {
    return `import STYLE from "./views.css" with { type: "text" };
import { esc } from "../../../lib/app-http";
import { badgeHtml, createAddonChrome } from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import type { ${pascal}SiteState } from "../verbs";

const BASE = mountPath(${JSON.stringify(name)});

export const { layout, fragment } = createAddonChrome({ base: BASE, css: STYLE, script: "" }, ${JSON.stringify(name)});

export function overviewView(): string {
  return \`<div class="page-heading"><div><h1>\${esc(${JSON.stringify(title)})}</h1>
    <p>Open a site in CloudPanel to view or change its \${esc(${JSON.stringify(title)})} settings.</p></div></div>
    <div class="card"><div class="empty">No sites use it yet.</div></div>\`;
}

export function siteView(state: ${pascal}SiteState, access: { canWrite: boolean }): string {
  const badge = state.enabled ? badgeHtml("Enabled", "ok") : badgeHtml("Disabled");
  const updated = state.updatedAt ? \`Last updated \${esc(state.updatedAt)}.\` : "Not configured yet.";
  const roleNote = access.canWrite ? "You can change this setting." : "Read-only access.";
  return \`<div class="page-heading"><div><h1>\${esc(${JSON.stringify(title)})}</h1>
    <p>\${esc(state.domain)}</p></div>\${badge}</div>
    <div class="card ${name}-card">
      <p class="hint">\${updated} \${roleNote}</p>
    </div>\`;
}
`;
  }

  return `import STYLE from "./views.css" with { type: "text" };
import { esc } from "../../../lib/app-http";
import { badgeHtml, createAddonChrome } from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import type { ${pascal}State } from "../verbs";

const BASE = mountPath(${JSON.stringify(name)});

export const { layout } = createAddonChrome({ base: BASE, css: STYLE, script: "" });

export function dashboardView(state: ${pascal}State): string {
  const badge = state.enabled ? badgeHtml("Enabled", "ok") : badgeHtml("Disabled");
  const updated = state.updatedAt ? \`Last updated \${esc(state.updatedAt)}.\` : "Not configured yet.";
  return \`<div class="page-heading"><div><h1>\${esc(${JSON.stringify(title)})}</h1>
    <p>Server-wide settings for \${esc(${JSON.stringify(title)})}.</p></div>\${badge}</div>
    <div class="card ${name}-card">
      <p class="hint">\${updated}</p>
    </div>\`;
}
`;
}

function renderViewsCss(name: string): string {
  return `.${name}-card {
  display: grid;
  gap: 12px;
}
`;
}

function renderIndexTs(name: string, kind: AddonKind, title: string): string {
  const camel = camelCase(name);

  if (kind === "site") {
    return `import { actionReply, authContext, jsonResponse, validateDomain } from "../../../lib/app-http";
import { createSiteAddonApp } from "../../../lib/site-pages";
import { ${camel}Service } from "./service";
import { fragment, layout, overviewView, siteView } from "./views";

export const handle = createSiteAddonApp({
  pages: {
    addon: ${JSON.stringify(name)},
    title: ${JSON.stringify(title)},
    layout,
    fragment,
    overview: () => overviewView(),
    site: async (domain, { canWrite }) => {
      const { state, context } = await ${camel}Service.site(domain);
      return { title: \`\${${JSON.stringify(title)}}: \${domain}\`, content: siteView(state, { canWrite }), context };
    },
  },
  post: {
    "/api/save": {
      maxBodyBytes: 8 * 1024,
      handle: async ({ auth }, body) => {
        if (!authContext(auth).canWrite) {
          return jsonResponse({ ok: false, error: "Site Write access required" }, 403);
        }
        const domain = validateDomain(body.domain);
        if (!domain) return jsonResponse({ ok: false, error: "invalid domain" }, 400);
        if (typeof body.enabled !== "boolean") {
          return jsonResponse({ ok: false, error: "enabled must be true or false" }, 400);
        }
        return actionReply(await ${camel}Service.save(domain, body.enabled));
      },
    },
  },
});
`;
  }

  return `import { actionReply, createAddonApp, jsonResponse } from "../../../lib/app-http";
import { unwrapAction } from "../../../lib/gateway-client";
import { ${camel}Service } from "./service";
import { dashboardView, layout } from "./views";

export const handle = createAddonApp({
  page: {
    title: ${JSON.stringify(title)},
    layout,
    admin: true,
    render: async () => dashboardView(unwrapAction(await ${camel}Service.state(), ${JSON.stringify(`${title} state is unavailable`)})),
  },
  post: {
    "/api/save": {
      maxBodyBytes: 8 * 1024,
      handle: async (_ctx, body) => {
        if (typeof body.enabled !== "boolean") {
          return jsonResponse({ ok: false, error: "enabled must be true or false" }, 400);
        }
        return actionReply(await ${camel}Service.save(body.enabled));
      },
    },
  },
});
`;
}

function renderTargetsTs(name: string): string {
  return `import type { AddonTarget } from "../../../lib/addon-target";
import { siteTabTarget } from "../../../lib/site-tab-target";

// Needs ${JSON.stringify(name)} in DELEGATED_ADDONS in lib/delegated-addons.ts, with a siteTab.
export const ${screamingSnake(name)}_TARGETS: AddonTarget[] = [siteTabTarget(${JSON.stringify(name)})];
`;
}

/** The entry `--kind=site` needs in lib/delegated-addons.ts, to paste and word. */
export function delegatedAddonEntry(name: string, title: string): string {
  return `  ${/^[a-z]+$/.test(name) ? name : JSON.stringify(name)}: {
    title: ${JSON.stringify(title)},
    summary: "One line for the Access page.",
    readActions: ["What Read shows"],
    writeActions: ["What Site Write changes"],
    siteTab: { label: ${JSON.stringify(title)} },
  },`;
}

export function planAddonFiles(options: Pick<NewAddonOptions, "name" | "kind" | "title">): PlannedFile[] {
  const base = `addons/${options.name}`;
  return [
    { path: `${base}/addon.ts`, content: renderAddonTs(options.name, options.kind, options.title) },
    { path: `${base}/verbs.ts`, content: renderVerbsTs(options.name, options.kind) },
    { path: `${base}/action.ts`, content: renderActionTs(options.name, options.kind) },
    { path: `${base}/app/service.ts`, content: renderServiceTs(options.name, options.kind, options.title) },
    { path: `${base}/app/views.ts`, content: renderViewsTs(options.name, options.kind, options.title) },
    { path: `${base}/app/views.css`, content: renderViewsCss(options.name) },
    { path: `${base}/app/index.ts`, content: renderIndexTs(options.name, options.kind, options.title) },
    ...(options.kind === "site" ? [{ path: `${base}/inject/targets.ts`, content: renderTargetsTs(options.name) }] : []),
  ];
}

export function wiringChecklist(name: string, kind: AddonKind, title = defaultTitle(name)): string {
  const pascal = pascalCase(name);
  const screaming = screamingSnake(name);
  const lines = [
    "Next wiring steps:",
    `  1. addons/catalog.ts        Import ${screaming}_ADDON from "./${name}/addon" and add "${name}": specOf(${screaming}_ADDON) to ADDONS in catalog order (server/panel addons first, site tools after; checked by tests/test-addon-catalog.test.ts).`,
    `  2. lib/gateway-protocol.ts  Import ${screaming}_VERBS from "../addons/${name}/verbs" and add "${name}": ${screaming}_VERBS to ADDON_VERBS.`,
    `  3. cli/addon-dispatch.ts    Add "${name}" to CLI_ADDON_NAMES and CLI_ACTION_LOADERS (run${pascal}Action).`,
    `  4. tools/preview-ui.ts      Add a sample route and fixture for /addons/${name}/ so preview:ui and preview:shot cover it.`,
  ];
  if (kind === "site") {
    lines.push(
      `  5. lib/delegated-addons.ts  Add this to the table; it grants access, draws the site tab, and lists it on the Access page:`,
      "",
      delegatedAddonEntry(name, title),
      "",
    );
  }
  lines.push(
    "",
    "Docs and verification:",
    `  - Add docs/decisions/${name}.md and index it in docs/DECISIONS.md.`,
    "  - Update verb snapshots: bun run test ./tests/test-web-verbs.test.ts --update-snapshots",
    "  - Run: bun run typecheck && bun run test",
  );
  return lines.join("\n");
}

export function scaffoldAddon(
  options: Pick<NewAddonOptions, "name" | "kind" | "title" | "dryRun">,
  repoRoot = REPO_ROOT,
): PlannedFile[] {
  const error = validateAddonName(options.name, join(repoRoot, "addons"));
  if (error) throw new Error(error);

  const files = planAddonFiles(options);
  if (!options.dryRun) {
    for (const file of files) {
      const target = join(repoRoot, file.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content, "utf8");
    }
  }
  return files;
}

if (import.meta.main) {
  try {
    const options = parseNewAddonArgs(process.argv.slice(2));
    if (options.help) {
      console.log(newAddonUsage());
      process.exit(0);
    }
    const files = scaffoldAddon(options);
    const heading = options.dryRun
      ? `Dry run: would create ${files.length} files for ${options.name} (${options.kind}):`
      : `Created ${files.length} files for ${options.name} (${options.kind}):`;
    console.log(heading);
    for (const file of files) console.log(`  ${file.path}`);
    console.log("");
    console.log(wiringChecklist(options.name, options.kind, options.title));
  } catch (error) {
    console.error(`[new:addon] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
