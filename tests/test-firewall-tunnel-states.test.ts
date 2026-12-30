import { afterAll, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as atomicWrite from "../lib/atomic-write";

/**
 * Runs repair through every state a tunnel can get into: from an earlier
 * release's unit or this one's, with the network changing before or during it,
 * a reboot, an upgrade, and a repair cut off before any of its steps.
 */
const real = { ...atomicWrite };
let beforeStep = () => {};
mock.module("../lib/atomic-write", () => ({
  ...real,
  // Not synced to the disk, which would take most of the time.
  writeFileAtomic: (path: string, text: string) => { beforeStep(); writeFileSync(path, text, { mode: 0o600 }); },
}));
const { keepPanelTunnel } = await import("../addons/firewall/panel-tunnel");

const dir = realpathSync(mkdtempSync(join(tmpdir(), "tunnel-states-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
for (const sub of ["state", "bin", "proc", "proc/7"]) mkdirSync(join(dir, sub), { mode: 0o700 });
const paths = {
  stateFile: join(dir, "state", "tunnel.json"), tokenFile: join(dir, "token"), unitFile: join(dir, "unit"),
  binaries: [join(dir, "bin", "cloudflared")], proc: join(dir, "proc"), rootUid: process.getuid!(), trustedRoot: dir,
};
writeFileSync(paths.tokenFile, "token", { mode: 0o600 });
writeFileSync(paths.binaries[0]!, "", { mode: 0o755 });

interface Server {
  /** The unit's text in its file, as systemd read it, and as the process was started with. */
  disk: string; loaded: string; runs: string;
  /** What it connected over, "" while it still tries; and whether `cloudflared` was upgraded under it. */
  over: "" | "quic" | "tcp"; upgraded: boolean;
  state: Record<string, unknown>;
  udp: boolean; tcp: boolean; startup: boolean;
  /** This release's unit cannot run here. */
  broken: boolean;
}
// Every cloudflared here needs its startup data: one that does not only connects more often.
type Net = Pick<Server, "udp" | "tcp" | "startup">;
const OLD = "[Service]\nExecStart=cloudflared --config /dev/null\n";
const isNew = (unit: string) => unit.includes("SystemCallFilter=");
const overTcp = (unit: string) => unit.includes("TUNNEL_TRANSPORT_PROTOCOL=http2");

function connects(s: Server, unit: string): Server["over"] {
  if ((isNew(unit) && s.broken) || !s.startup) return "";
  if (s.udp && !overTcp(unit)) return "quic";
  return s.tcp && isNew(unit) ? "tcp" : "";
}
const linked = (s: Server) => s.over !== "" && (s.over === "quic" ? s.udp : s.tcp);
const start = (s: Server) => { s.runs = s.loaded; s.upgraded = false; s.over = connects(s, s.loaded); };
const copy = (s: Server): Server => ({ ...s });

/** One repair, cut off before step `cutAt`, with `atRestart` told of each restart. Returns its steps and restarts. */
async function repair(s: Server, cutAt = 0, atRestart = (_: number) => {}): Promise<{ steps: number; restarts: number }> {
  writeFileSync(paths.unitFile, s.disk);
  writeFileSync(paths.stateFile, JSON.stringify(s.state), { mode: 0o600 });
  const exe = join(paths.proc, "7", "exe");
  rmSync(exe, { force: true });
  symlinkSync(s.upgraded ? "/cloudflared (deleted)" : "/cloudflared", exe);
  let steps = 0;
  let restarts = 0;
  let cut = false;
  beforeStep = () => { if (cut || ++steps === cutAt) { cut = true; throw new Error("cut off"); } };
  const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
  await keepPanelTunnel({
    paths, sleep: async () => {}, reachesEdge: async () => s.tcp,
    fetch: async (url) => {
      if (url.endsWith("/ready")) return Response.json({ readyConnections: linked(s) ? 4 : 0 });
      if (!s.startup) throw new Error("Unable to connect");
      return new Response("", { status: 405 });
    },
    run: (command, args) => {
      if (command === "ss") return ok('LISTEN 0 1 127.0.0.1:1 0.0.0.0:* users:(("cloudflared",pid=7,fd=3))');
      if (args[0] === "show") return ok(`MainPID=7\nActiveState=${s.over ? "active" : "activating"}\nNeedDaemonReload=${s.loaded === s.disk ? "no" : "yes"}\n`);
      if (args[0] === "--version") return ok("cloudflared version 2026.12.2");
      beforeStep();
      if (args[0] === "daemon-reload") s.loaded = readFileSync(paths.unitFile, "utf8");
      if (args[0] === "restart") { atRestart(++restarts); start(s); return { ...ok(), ok: s.over !== "" }; }
      return ok();
    },
  }).catch(() => {});
  beforeStep = () => {};
  s.disk = readFileSync(paths.unitFile, "utf8");
  s.state = JSON.parse(readFileSync(paths.stateFile, "utf8"));
  return { steps, restarts };
}

const name = (unit: unknown) => typeof unit !== "string" ? "-" : !isNew(unit) ? "old" : overTcp(unit) ? "tcp" : "new";
const show = ({ state, ...s }: Server) => JSON.stringify({ ...s, disk: name(s.disk), loaded: name(s.loaded), runs: name(s.runs), state },
  (key, value) => ["before", "refused", "previous"].includes(key) ? name(value) : key === "records" ? undefined : value);

const NETS: Net[] = [
  { udp: true, tcp: true, startup: true }, { udp: false, tcp: false, startup: false }, { udp: false, tcp: true, startup: true },
  { udp: true, tcp: false, startup: true }, { udp: true, tcp: true, startup: false },
];

test.each([false, true])("no state is a dead end (this release's unit cannot run: %p)", async (broken) => {
  const base = { hostname: "h", zoneId: "z", accountId: "a", connectionId: "c", name: "n", records: [], ready: true };
  const first = (unit: string): Server => ({
    disk: unit, loaded: unit, runs: unit, over: "quic", upgraded: false, state: base, udp: true, tcp: true, startup: true, broken,
  });
  const found = first("");
  found.over = "";
  await repair(found);
  const current = found.disk;
  const seen = new Set<string>();
  const queue: Server[] = [];
  const add = (s: Server) => { const key = show(s); if (!seen.has(key)) { seen.add(key); queue.push(s); } };
  const wrong = new Map<string, string>();
  const problem = (what: string, s: Server) => { if (!wrong.has(what)) wrong.set(what, show(s)); };
  const repaired = new Map<string, { after: Server; steps: number; restarts: number }>();
  const repairOf = async (s: Server) => {
    const key = show(s);
    let done = repaired.get(key);
    if (!done) {
      const after = copy(s);
      repaired.set(key, done = { ...await repair(after), after });
    }
    return done;
  };
  add(first(OLD));
  if (!broken) add(first(current));

  for (let s = queue.shift(); s; s = queue.shift()) {
    for (const net of NETS) add({ ...s, ...net });
    if (!s.over) { const x = copy(s); start(x); add(x); }
    const rebooted = { ...s, loaded: s.disk };
    start(rebooted);
    add(rebooted);
    if (s.over) add({ ...s, upgraded: true });
    const { after, steps } = await repairOf(s);
    add(after);
    if (linked(s) && !linked(after)) problem("a repair took down a connected tunnel", s);
    if (steps) {
      for (let at = 1; at <= steps; at++) { const x = copy(s); await repair(x, at); add(x); }
      for (const at of [1, 2]) for (const net of NETS.slice(0, 3)) { const x = copy(s); await repair(x, 0, (n) => { if (n === at) Object.assign(x, net); }); add(x); }
    }
    // The network now stays as it is.
    let later = copy(s);
    let restarts = 0;
    for (let pass = 0; pass < 4; pass++) {
      if (!later.over) start(later = copy(later));
      ({ after: later, restarts } = await repairOf(later));
    }
    const possible = connects(later, OLD) || connects(later, current);
    // One that ran over TCP waits for TCP: while that is closed the internet connection is taken to be down.
    const waitsForTcp = later.over === "tcp" && !later.tcp;
    if (possible && !linked(later) && !waitsForTcp) problem("it stays down though a unit can connect", s);
    if (restarts && (possible || !later.tcp)) problem("it is restarted at every repair", s);
    if (later.state.waitsFor && (!later.over || (later.tcp && later.startup))) problem("it says it waits for what is there", s);
  }
  expect(seen.size).toBeGreaterThan(100);
  expect(Object.fromEntries(wrong)).toEqual({});
});
