// `bun run sizes`, after `bun run build`: what a server downloads and what a
// page weighs, each against its limit. To go over one on purpose, raise it in
// the same pull request.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEMPLATES } from "../lib/panel-anchors";
import { CLI_ARTIFACT, packedName } from "../lib/paths";
import { buildPlugins, isBuildArch } from "./build";

const LIMITS = {
  x64: { binary: 50_651_000, download: 21_909_000 },
  arm64: { binary: 52_355_000, download: 21_187_000 },
  shared: { "embedded texts": 143_500, "CloudPanel page": 19_900, "addon page": 32_220 },
};

/** What the build plugins make of our pages: every snippet by CloudPanel template, and one addon page. */
const PROBE = `
import { ADDONS, ADDON_NAMES } from "./addons/catalog";
import { layout } from "./addons/stager/app/views";
import { ADDONS_BASE_PATH, mountPath } from "./lib/mount";
import { refreshPanelLogos } from "./lib/panel-logos";
import { adminHeaderTarget, headerTarget, siteLayoutTarget, twoFactorTarget } from "./lib/panel-nav";
const templates = {};
const add = (target, url) => { templates[target.template] = (templates[target.template] ?? "") + target.snippet(url); };
for (const target of [headerTarget(), adminHeaderTarget(), siteLayoutTarget(), twoFactorTarget()]) add(target, ADDONS_BASE_PATH + "/");
for (const name of ADDON_NAMES) for (const target of ADDONS[name].targets) add(target, mountPath(name));
await refreshPanelLogos(true, async () => ({ ok: true, data: { logos: null, app: true, icons: [] } }));
console.log(JSON.stringify({ templates, page: layout("Size", "", { admin: true }) }));`;

async function measurePages(): Promise<{ texts: number; templates: Record<string, string>; page: string }> {
  const outdir = mkdtempSync(join(tmpdir(), "clp-sizes-"));
  try {
    const { outputs } = await Bun.build({
      entrypoints: ["./size-probe.ts"], files: { "./size-probe.ts": PROBE }, outdir, target: "bun", plugins: await buildPlugins(), throw: true,
    });
    const probe = Bun.spawnSync([process.execPath, outputs.find((output) => output.kind === "entry-point")!.path], { cwd: outdir });
    if (!probe.success) throw new Error(probe.stderr.toString());
    return { ...JSON.parse(probe.stdout.toString()), texts: outputs.find((output) => /texts.*\.zst$/.test(output.path))!.size };
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

const gzipped = (text: string) => Bun.gzipSync(text, { level: 6 }).byteLength;

if (!isBuildArch(process.arch)) throw new Error(`no limits for ${process.arch}`);
const { texts, templates, page } = await measurePages();
// Every page carries the header. Twig's conditions are all counted, so no real page is this heavy.
const panelPages = Object.entries(templates).filter(([name]) => name !== TEMPLATES.header)
  .map(([name, text]) => ({ name, size: gzipped(templates[TEMPLATES.header]! + text) })).sort((a, b) => b.size - a.size);
const binary = `dist/${CLI_ARTIFACT}`;
const rows: [name: string, size: number, limit: number][] = [
  [`binary ${process.arch}`, Bun.file(binary).size, LIMITS[process.arch].binary],
  [`download ${process.arch}`, Bun.file(packedName(binary)).size, LIMITS[process.arch].download],
  ["embedded texts", texts, LIMITS.shared["embedded texts"]],
  ["CloudPanel page", panelPages[0]!.size, LIMITS.shared["CloudPanel page"]],
  ["addon page", gzipped(page), LIMITS.shared["addon page"]],
];
const count = (bytes: number) => bytes.toLocaleString("en-US").padStart(11);
for (const [name, size, limit] of rows) {
  console.log(`${size > limit ? "OVER" : "ok  "} ${name.padEnd(16)}${count(size)} of ${count(limit)}  ${(size / limit * 100).toFixed(1)}%`);
}
console.log(`heaviest CloudPanel pages: ${panelPages.slice(0, 4).map(({ name, size }) => `${name} ${size}`).join(", ")}`);
if (!rows[0]![1] || !rows[1]![1]) throw new Error(`no ${binary} with its gzipped copy; run 'bun run build' first`);
if (rows.some(([, size, limit]) => size > limit)) {
  console.error("Over a limit. Take out what the change repeats or leaves unused first; for what is left, raise that limit in tools/sizes.ts and say why in the pull request.");
  process.exit(1);
}
