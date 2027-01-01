import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult } from "../lib/command";
import { isFileLockHeldSync } from "../lib/file-lock";
import type { GateReview } from "../addons/firewall/panel-gate";
import {
  checkPanelTunnel, dropSecondConnector, keepPanelTunnel, panelTunnelActionNeeded, panelTunnelSummary, panelTunnelView, queueTunnelCheck, setPanelTunnel, type TunnelOptions,
} from "../addons/firewall/panel-tunnel";
import { panelGateAttention, panelGateCard } from "../addons/firewall/app/views";
import { FakeCloudflare, policy } from "./fixtures/dns-api";

const uid = process.getuid!();
const HOST = "cp.example.com";
const TOKEN = "cf-token-0123456789abcdefghijklmnop";
const ALL_ZONES = { "com.cloudflare.api.account.zone.*": "*", "com.cloudflare.api.account.*": "*" };
const UNIT = "clp-addons-tunnel.service";
const NEXT = "clp-addons-tunnel-next.service";
const KEY = new Uint8Array([0x99, 0x02, 0x0d, 0x04]);

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A server with a custom domain at two addresses, and a systemd whose unit connects the tunnel its token names. */
function box(groups = ["DNS Write", "API Tokens Read", "Zone Settings Read", "Cloudflare Tunnel Write"]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "panel-tunnel-test-")));
  dirs.push(dir);
  for (const sub of ["state", "cloudflare", "locks", "sites", "bin"]) mkdirSync(join(dir, sub), { mode: 0o700 });
  writeFileSync(join(dir, "custom-domain"), `${HOST}\n`, { mode: 0o644 });
  writeFileSync(join(dir, "sites", "custom-domain.conf"), `server {\n  listen 443 ssl;\n  server_name ${HOST};\n}\n`, { mode: 0o644 });
  const cf = new FakeCloudflare();
  const account = cf.account("Agency");
  cf.token(TOKEN, { owner: "user", accounts: [account], policies: [policy(groups, ALL_ZONES)] });
  const zone = cf.zone("example.com", account);
  cf.settings.set(`${zone.id}:always_use_https`, "on");
  cf.record("example.com", { type: "A", name: HOST, content: "203.0.113.10", proxied: true, comment: "by hand" });
  cf.record("example.com", { type: "AAAA", name: HOST, content: "2001:db8::10", proxied: true });
  cf.record("example.com", { type: "A", name: "www.example.com", content: "203.0.113.10" });
  writeFileSync(join(dir, "cloudflare", "secrets.json"), JSON.stringify({ version: 1, tokens: { agency: TOKEN } }), { mode: 0o600 });
  writeFileSync(join(dir, "cloudflare", "connections.json"), JSON.stringify({ version: 1, connections: [{ id: "agency", label: "Agency" }] }), { mode: 0o600 });

  const paths = {
    stateFile: join(dir, "state", "panel-tunnel.json"), tokenFile: join(dir, "tunnel", "token"), unitFile: join(dir, UNIT), nextFile: join(dir, NEXT),
    aptKey: join(dir, "keyrings", "cloudflare-main.gpg"), aptSource: join(dir, "sources", "cloudflared.list"),
    binaries: [join(dir, "bin", "cloudflared")], proc: join(dir, "proc"), rootUid: uid, trustedRoot: dir,
  };
  /** A running `cloudflared`: what it connected over, which it stays with, and "" while it still tries. */
  interface Process { over: "" | "quic" | "tcp"; pid: number; port: number }
  const procs: Record<string, Process | undefined> = {};
  const loaded: Record<string, string> = {};
  let pids = 100;
  const box = {
    version: "2026.11.1", failing: new Set<string>(), connects: true, commands: [] as string[], procs,
    /** What the network lets through; the port the next one started listens on. */
    udp: true, tcp: true, port: 20241,
    /** Asked before each look at the connection. */
    look: () => {},
    /** Whether a unit can run on this server. */
    runs: (_unit: string, _text: string) => true,
    get running() { return procs[UNIT] !== undefined; },
    set running(on: boolean) { if (!on) delete procs[UNIT]; },
    get over() { return procs[UNIT]?.over ?? ""; },
    get pid() { return procs[UNIT]?.pid ?? 0; },
    linked: (unit: string) => { const over = procs[unit]?.over; return over === "quic" ? box.udp : over === "tcp" && box.tcp; },
    /** Starts a unit as systemd last read it. */
    start: (unit: string) => {
      const text = loaded[unit] ?? "";
      const tcp = text.includes("TUNNEL_TRANSPORT_PROTOCOL=http2");
      // Without its own settings cloudflared needs minutes to leave QUIC, and the start limit comes first.
      const falls = tcp || text.includes("max-edge-addr-retries: 1\n");
      const over = !box.runs(unit, text) ? "" : box.udp && !tcp ? "quic" : box.tcp && falls ? "tcp" : "";
      procs[unit] = { over, pid: ++pids, port: box.port++ };
      return over !== "";
    },
  };
  const connect = (on: boolean) => {
    if (!existsSync(paths.tokenFile)) return;
    const { t } = JSON.parse(Buffer.from(readFileSync(paths.tokenFile, "utf8"), "base64").toString());
    const tunnel = cf.tunnels.get(t);
    if (tunnel) tunnel.connected = on && box.connects;
  };
  const run = (command: string, args: string[]): CommandResult => {
    const line = `${command} ${args.join(" ")}`;
    if (command === "ss") return { ok: true, stderr: "", stdout: [
      `LISTEN 0 4096 127.0.0.1:20240 0.0.0.0:* users:(("cloudflared",pid=1${box.pid},fd=3))`,
      ...Object.values(procs).map((each) => `LISTEN 0 4096 127.0.0.1:${each!.port} 0.0.0.0:* users:(("cloudflared",pid=${each!.pid},fd=3))`),
    ].join("\n") };
    if (args[0] === "show") {
      const unit = args[1]!;
      const each = procs[unit];
      const text = existsSync(join(dir, unit)) ? readFileSync(join(dir, unit), "utf8") : "";
      return { ok: true, stderr: "", stdout: `MainPID=${each?.pid ?? 0}\nActiveState=${!each ? "inactive" : each.over ? "active" : "activating"}\nNeedDaemonReload=${text === loaded[unit] ? "no" : "yes"}\n` };
    }
    if (args[0] !== "--version" && args[0] !== "is-active") box.commands.push(line);
    if (box.failing.has(line)) return { ok: false, stdout: "", stderr: `${command} refused` };
    if (args[0] === "--version") return { ok: true, stdout: `cloudflared version ${box.version} (built 2026-11-17)`, stderr: "" };
    if (command === "apt-get" && args[0] === "install") {
      if (!existsSync(paths.aptSource)) return { ok: false, stdout: "", stderr: "Unable to locate package cloudflared" };
      writeFileSync(paths.binaries[0]!, "", { mode: 0o755 });
    }
    if (args[0] === "daemon-reload") for (const unit of [UNIT, NEXT]) if (existsSync(join(dir, unit))) loaded[unit] = readFileSync(join(dir, unit), "utf8");
    if (args[0] === "restart") {
      if (!box.start(args[1]!)) return { ok: false, stdout: "", stderr: `Job for ${args[1]} failed because a timeout was exceeded.` };
      connect(true);
    }
    if (args[0] === "stop" || args[0] === "disable") { delete procs[args.at(-1)!]; connect(false); }
    if (args[0] === "is-active") return { ok: true, stdout: args.slice(1).map((unit) => procs[unit] ? procs[unit].over ? "active\n" : "activating\n" : "inactive\n").join(""), stderr: "" };
    return { ok: true, stdout: "", stderr: "" };
  };
  const options: TunnelOptions = {
    paths, run, sleep: async () => {},
    fetch: async (url, init) => {
      const port = /^http:\/\/127\.0\.0\.1:(\d+)\/ready$/.exec(url)?.[1];
      if (port) {
        box.look();
        const readyConnections = [UNIT, NEXT].some((unit) => procs[unit]?.port === Number(port) && box.linked(unit)) ? 4 : 0;
        return Response.json({ status: readyConnections ? 200 : 503, readyConnections }, { status: readyConnections ? 200 : 503 });
      }
      return url.startsWith("https://pkg.cloudflare.com/") ? new Response(KEY) : cf.fetch(url, init);
    },
    gate: { paths: {
      stateFile: join(dir, "state", "panel-gate.json"), lockFile: join(dir, "locks", "gate.lock"), operationLockDir: join(dir, "locks"),
      cloudflareDir: join(dir, "cloudflare"), cloudflareLockFile: join(dir, "cloudflare.lock"), customDomain: join(dir, "custom-domain"), customDomainVhost: join(dir, "sites", "custom-domain.conf"), rootUid: uid, panelUid: uid,
    } },
  };
  const at = () => cf.recordsOf("example.com").filter((record) => record.name === HOST)
    .map(({ type, content, proxied, comment }) => ({ type, content, proxied, comment })).sort((a, b) => String(a.type).localeCompare(String(b.type)));
  const lock = (on: boolean) => writeFileSync(options.gate!.paths!.stateFile!, JSON.stringify(on ? { on, level: "domain", domain: HOST, route: "tunnel", custom: true } : { on }), { mode: 0o600 });
  return Object.assign(box, { dir, cf, zone, account, options, paths, at, lock });
}
type Box = ReturnType<typeof box>;

const BEFORE = [
  { type: "A", content: "203.0.113.10", proxied: true, comment: "by hand" },
  { type: "AAAA", content: "2001:db8::10", proxied: true, comment: null },
];

async function change(b: Box, enabled: boolean): Promise<{ review: GateReview; notice: string }> {
  const first = await setPanelTunnel(enabled, undefined, b.options);
  if (!("review" in first)) throw new Error(`expected a review, got ${JSON.stringify(first)}`);
  const reply = await setPanelTunnel(enabled, first.review.digest, b.options);
  return { review: first.review, notice: "notice" in reply ? reply.notice : "" };
}
const refusal = (run: Promise<unknown>) => run.then(() => "", (error: Error) => error.message);
const untouched = (b: Box) => {
  expect(b.at()).toEqual(BEFORE);
  expect(b.cf.tunnels.size).toBe(0);
  for (const path of [b.paths.stateFile, b.paths.tokenFile, b.paths.unitFile, b.paths.nextFile]) expect(existsSync(path)).toBe(false);
  expect(Object.values(b.procs).some(Boolean)).toBe(false);
};

describe("setting it up", () => {
  test("the review changes nothing; confirmed, the tunnel runs here and the domain moves to it last", async () => {
    const b = box();
    const first = await setPanelTunnel(true, undefined, b.options);
    if (!("review" in first)) throw new Error("expected a review");
    untouched(b);
    expect(first.review).toMatchObject({ title: "Set up a Cloudflare Tunnel?", confirmLabel: "Set up", danger: false, warnings: [] });
    expect(first.review.lists[0]!.items).toEqual([
      "cloudflared is installed from Cloudflare's package repository.",
      "A tunnel is made in the Cloudflare account Agency and kept running here.",
      `${HOST} points at the tunnel instead of A 203.0.113.10 and AAAA 2001:db8::10.`,
    ]);
    const reply = await setPanelTunnel(true, first.review.digest, b.options);
    expect(reply).toEqual({ notice: `The Cloudflare Tunnel is set up. Open the panel at https://${HOST} to lock Panel access to it.` });

    const [tunnel] = [...b.cf.tunnels.values()];
    expect(tunnel!.config).toEqual({ ingress: [
      { hostname: HOST, service: "https://localhost:8443", originRequest: { noTLSVerify: true } }, { service: "http_status:404" },
    ] });
    expect(b.at()).toEqual([{ type: "CNAME", content: `${tunnel!.id}.cfargotunnel.com`, proxied: true, comment: "Managed by clp-addons (Firewall)" }]);
    expect(b.cf.recordsOf("example.com").some((record) => record.name === "www.example.com")).toBe(true);
    const writes = b.cf.writes().map(({ path }) => path);
    expect(writes.at(-1)).toBe(`/zones/${b.zone.id}/dns_records/batch`);

    expect(statSync(b.paths.tokenFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(b.dir, "tunnel")).mode & 0o777).toBe(0o700);
    const unit = readFileSync(b.paths.unitFile, "utf8");
    expect(unit).toContain(`LoadCredential=token:${b.paths.tokenFile}\n`);
    expect(unit).toContain(`ExecStart=${b.paths.binaries[0]} --no-autoupdate tunnel --config \${CREDENTIALS_DIRECTORY}/config.yml run --token-file \${CREDENTIALS_DIRECTORY}/token\n`);
    expect(unit).toContain("SetCredential=config.yml:max-edge-addr-retries: 1\n");
    expect(unit).toContain("DynamicUser=yes\n");
    // Its own grace period, 30 s, would outlast the guard on systemctl when it is stopped.
    expect(unit).toContain("TUNNEL_GRACE_PERIOD=5s ");
    expect(unit).toContain("TimeoutStopSec=15\n");
    expect(unit).not.toContain(readFileSync(b.paths.tokenFile, "utf8"));
    expect(b.commands.slice(-3)).toEqual(["systemctl daemon-reload", `systemctl enable ${UNIT}`, `systemctl restart ${UNIT}`]);
    expect(readFileSync(b.paths.aptSource, "utf8")).toBe(`deb [signed-by=${b.paths.aptKey}] https://pkg.cloudflare.com/cloudflared any main\n`);
    expect(new Uint8Array(readFileSync(b.paths.aptKey))).toEqual(KEY);
    expect(panelTunnelSummary(b.options)).toEqual({ state: "on", hostname: HOST, locked: false, problems: [] });
    expect(await setPanelTunnel(true, undefined, b.options)).toEqual({ notice: `The Cloudflare Tunnel for ${HOST} is already set up.` });
  });

  test("an installed cloudflared is used as it is, and one too old is refused, or said of a tunnel that already runs", async () => {
    const b = box();
    writeFileSync(b.paths.binaries[0]!, "", { mode: 0o755 });
    b.version = "2024.12.2";
    expect(await refusal(setPanelTunnel(true, undefined, b.options))).toContain("cloudflared 2024.12.2 is too old; update it to 2026.10.2 or later.");
    b.version = "2026.10.2";
    const { review } = await change(b, true);
    expect(review.lists[0]!.items).toHaveLength(2);
    expect(b.commands.some((line) => line.startsWith("apt-get"))).toBe(false);
    expect(existsSync(b.paths.aptSource)).toBe(false);
    b.version = "2026.10.1";
    b.commands.length = 0;
    const old = "cloudflared 2026.10.1 is too old; update it to 2026.10.2 or later.";
    expect(panelTunnelSummary(b.options)).toMatchObject({ state: "on", problems: [old] });
    expect(panelTunnelActionNeeded(b.options)).toEqual([old]);
    expect(await keepPanelTunnel(b.options)).toBeNull();
    expect(b.commands).toEqual([]);
  });

  test("where UDP is dropped it connects over TCP by itself; where nothing gets out it says so and undoes everything", async () => {
    const b = box();
    b.udp = false;
    await change(b, true);
    expect(b.over).toBe("tcp");
    expect(readFileSync(b.paths.unitFile, "utf8")).not.toContain("TUNNEL_TRANSPORT_PROTOCOL");
    b.commands.length = 0;
    expect(await keepPanelTunnel(b.options)).toBeNull();
    expect(b.commands).toEqual([]);
    const shut = box();
    shut.udp = shut.tcp = false;
    expect(await refusal(change(shut, true))).toStartWith("The tunnel could not be set up: cloudflared did not connect to Cloudflare; something may block outgoing port 7844: ");
    untouched(shut);
  });

  test("a failure at any step puts everything back", async () => {
    const steps: [string, (b: Box) => void][] = [
      ["the package", (b) => { b.failing.add("apt-get install -y -o DPkg::Lock::Timeout=30 cloudflared"); }],
      ["creating the tunnel", (b) => { b.cf.failOn = (method, path) => method === "POST" && path.endsWith("/cfd_tunnel"); }],
      ["its route", (b) => { b.cf.failOn = (_, path) => path.endsWith("/configurations"); }],
      ["its token", (b) => { b.cf.failOn = (_, path) => path.endsWith("/token") && path.includes("cfd_tunnel"); }],
      ["the unit", (b) => { b.failing.add(`systemctl restart ${UNIT}`); }],
      ["its connection", (b) => { b.connects = false; }],
      ["the DNS record", (b) => { b.cf.failOn = (_, path) => path.endsWith("/batch"); }],
    ];
    for (const [step, fail] of steps) {
      const b = box();
      const first = await setPanelTunnel(true, undefined, b.options);
      if (!("review" in first)) throw new Error("expected a review");
      fail(b);
      const said = await refusal(setPanelTunnel(true, first.review.digest, b.options));
      expect({ step, said }).toEqual({ step, said: expect.stringMatching(step === "the package"
        ? /^The tunnel could not be set up: .+ Everything it had done is undone\.$/
        : /^The tunnel could not be set up: .+ cloudflared stays installed; everything else it had done is undone\.$/) });
      untouched(b);
      if (step === "the package") expect([existsSync(b.paths.aptSource), existsSync(b.paths.aptKey)]).toEqual([false, false]);
    }
  });

  test("a change Cloudflare made without its reply arriving is undone too", async () => {
    for (const lose of [(method: string, path: string) => method === "POST" && path.endsWith("/cfd_tunnel"), (_: string, path: string) => path.endsWith("/batch")]) {
      const b = box();
      const first = await setPanelTunnel(true, undefined, b.options);
      if (!("review" in first)) throw new Error("expected a review");
      b.cf.loseReplyOn = lose;
      expect(await refusal(setPanelTunnel(true, first.review.digest, b.options))).toEndWith("everything else it had done is undone.");
      untouched(b);
    }
  });

  test("a status Cloudflare does not answer once is asked for again", async () => {
    const b = box();
    b.cf.failOn = (method, path) => method === "GET" && /\/cfd_tunnel\/[^/]+$/.test(path);
    await change(b, true);
    expect(b.cf.failOn).toBeNull();
    expect(panelTunnelSummary(b.options)?.state).toBe("on");
  });

  test("a change that waited too long for the locks is refused before it changes anything", async () => {
    const b = box();
    const first = await setPanelTunnel(true, undefined, b.options);
    if (!("review" in first)) throw new Error("expected a review");
    // The first reading is before the locks, every later one 100 s after them.
    let readings = 0;
    const late = { ...b.options, now: () => readings++ ? 100_000 : 0 };
    expect(await refusal(setPanelTunnel(true, first.review.digest, late))).toBe("Another change on this server took too long. Try again; nothing was changed.");
    untouched(b);
  });

  test("a DNS record that cannot be put back keeps the tunnel running, and removing it finishes later", async () => {
    const b = box();
    const first = await setPanelTunnel(true, undefined, b.options);
    if (!("review" in first)) throw new Error("expected a review");
    // The first swap is made though its reply is lost; the second, which would undo it, fails.
    let swaps = 0;
    b.cf.loseReplyOn = (_, path) => path.endsWith("/batch");
    b.cf.failOn = (_, path) => path.endsWith("/batch") && ++swaps === 2;
    const said = await refusal(setPanelTunnel(true, first.review.digest, b.options));
    expect(said).toContain(`${HOST}'s DNS record: `);
    expect(said).toContain(`kept, as ${HOST} may still point at the tunnel: ${UNIT}, the tunnel in Cloudflare`);
    expect(b.running).toBe(true);
    expect(panelTunnelSummary(b.options)?.state).toBe("unfinished");
    expect(panelTunnelActionNeeded(b.options)).toHaveLength(1);
    expect(await refusal(setPanelTunnel(true, undefined, b.options))).toBe("An earlier Cloudflare Tunnel was not removed completely. Remove it first.");
    // The domain may point at it, so repair keeps it running.
    b.running = false;
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    b.lock(true);
    expect(await refusal(setPanelTunnel(false, undefined, b.options))).toContain("Set Panel access to Open first.");
    b.lock(false);
    await change(b, false);
    untouched(b);
  });

  test("it says what is missing, and warns of what the tunnel would change for the domain", async () => {
    const lacking = box(["DNS Write", "API Tokens Read"]);
    expect(await refusal(setPanelTunnel(true, undefined, lacking.options))).toBe("The tunnel cannot be set up yet. Agency's token lacks Cloudflare Tunnel: Edit.");
    const b = box();
    b.cf.settings.set(`${b.zone.id}:always_use_https`, "off");
    const first = await setPanelTunnel(true, undefined, b.options);
    expect("review" in first && first.review.warnings).toEqual(["Always Use HTTPS is off for example.com, so the sign-in would answer over plain HTTP too. Turn it on in Cloudflare first."]);
    writeFileSync(join(b.dir, "custom-domain"), "a.b.example.com\n");
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), "server {\n  listen 443 ssl;\n  server_name a.b.example.com;\n}\n");
    const deep = await setPanelTunnel(true, undefined, b.options);
    expect("review" in deep && deep.review.warnings[0]).toStartWith("Cloudflare's free certificate covers only names directly under example.com");
    expect("review" in deep && deep.review.lists[0]!.items.at(-1)).toBe("a.b.example.com gets a DNS record that points at the tunnel.");
  });
});

describe("removing it", () => {
  test("the domain's own records come back as they were, and nothing of the tunnel is left", async () => {
    const b = box();
    await change(b, true);
    const { review, notice } = await change(b, false);
    expect(review.danger).toBe(true);
    expect(review.lists[0]!.items[0]).toBe(`${HOST} points at A 203.0.113.10 and AAAA 2001:db8::10 again.`);
    expect(notice).toBe("The Cloudflare Tunnel is removed.");
    untouched(b);
    expect(await setPanelTunnel(false, undefined, b.options)).toEqual({ notice: "Firewall runs no Cloudflare Tunnel." });
  });

  test("it is refused while Panel access is locked, asked again on the confirmed change", async () => {
    const b = box();
    await change(b, true);
    const first = await setPanelTunnel(false, undefined, b.options);
    if (!("review" in first)) throw new Error("expected a review");
    b.lock(true);
    expect(await refusal(setPanelTunnel(false, first.review.digest, b.options))).toContain("Set Panel access to Open first.");
    expect(b.running).toBe(true);
    expect(b.cf.tunnels.size).toBe(1);
    expect(panelTunnelSummary(b.options)).toMatchObject({ state: "on", locked: true });
  });

  test("records someone has since pointed elsewhere are left alone", async () => {
    const b = box();
    await change(b, true);
    const records = b.cf.recordsOf("example.com");
    const ours = records.find((record) => record.type === "CNAME")!;
    ours.content = "elsewhere.example.net";
    await change(b, false);
    expect(b.at()).toEqual([expect.objectContaining({ type: "CNAME", content: "elsewhere.example.net" })]);
    expect(b.cf.tunnels.size).toBe(0);
  });

  test("removing clears lingering Cloudflare connections before deleting the tunnel, and still deletes if clearing fails transiently", async () => {
    const b = box();
    await change(b, true);
    // Simulate a stale QUIC session that Cloudflare still reports after cloudflared stops.
    const originalRun = b.options.run!;
    b.options.run = (command, args) => {
      const result = originalRun(command, args);
      if (command === "systemctl" && args[0] === "disable") {
        for (const tunnel of b.cf.tunnels.values()) tunnel.connected = true;
      }
      return result;
    };
    // First /connections call fails with 500; retry still calls DELETE /connections and deletes cleanly.
    b.cf.failOn = (method, path) => method === "DELETE" && path.endsWith("/connections");
    const { notice } = await change(b, false);
    expect(notice).toBe("The Cloudflare Tunnel is removed.");
    expect(b.cf.writes().some(({ method, path }) => method === "DELETE" && path.endsWith("/connections"))).toBe(true);
    untouched(b);
  });

  test("a DNS failure leaves the tunnel running", async () => {
    const b = box();
    await change(b, true);
    const first = await setPanelTunnel(false, undefined, b.options);
    if (!("review" in first)) throw new Error("expected a review");
    b.cf.failOn = (_, path) => path.endsWith("/batch");
    expect(await refusal(setPanelTunnel(false, first.review.digest, b.options))).toContain("Internal error");
    expect(b.running).toBe(true);
    expect(panelTunnelSummary(b.options)?.state).toBe("on");
  });
});

describe("keeping it", () => {
  /** A tunnel set up and connected, with what its set-up ran forgotten. */
  const running = async () => {
    const b = box();
    await change(b, true);
    b.commands.length = 0;
    return b;
  };
  const START = ["systemctl daemon-reload", `systemctl enable ${UNIT}`, `systemctl restart ${UNIT}`];
  const START_NEXT = ["systemctl daemon-reload", `systemctl restart ${NEXT}`];
  const STOP_NEXT = ["systemctl daemon-reload", `systemctl stop ${NEXT}`];
  const OLD_UNIT = "[Service]\nExecStart=/usr/bin/cloudflared tunnel --config /dev/null run\n";
  const OVER_TCP = " TUNNEL_TRANSPORT_PROTOCOL=http2\n";
  const isNew = (text: string) => text.includes("SystemCallFilter=");
  const unitOf = (b: Box) => readFileSync(b.paths.unitFile, "utf8");
  /** Has the first connector run `text`, as after an update of clp-addons. */
  const runs = (b: Box, text: string) => {
    writeFileSync(b.paths.unitFile, text);
    b.options.run!("systemctl", ["daemon-reload"]);
    b.start(UNIT);
    b.commands.length = 0;
  };
  const upgrade = (b: Box) => {
    mkdirSync(join(b.paths.proc, String(b.pid)), { recursive: true });
    symlinkSync("/usr/bin/cloudflared (deleted)", join(b.paths.proc, String(b.pid), "exe"));
  };
  /** The commands that took the panel's last connection away. */
  const gaps = (b: Box) => {
    const run = b.options.run!;
    const found: string[] = [];
    b.options.run = (command, args) => {
      const linked = [UNIT, NEXT].filter((unit) => b.linked(unit));
      const result = run(command, args);
      // One that restarts is away until it is connected.
      if (linked.length && !linked.some((unit) => b.linked(unit) && !(args[0] === "restart" && args[1] === unit))) found.push(args.join(" "));
      return result;
    };
    return found;
  };
  const left = async (b: Box) => {
    const before = [unitOf(b), b.pid];
    b.commands.length = 0;
    for (let pass = 0; pass < 3; pass++) expect(await keepPanelTunnel(b.options)).toBeNull();
    expect(b.commands).toEqual([]);
    expect([unitOf(b), b.pid, existsSync(b.paths.nextFile)]).toEqual([...before, false]);
  };

  test("a stopped tunnel is started with both protocols, and a good one is left alone", async () => {
    const none = box();
    expect(await keepPanelTunnel(none.options)).toBeNull();
    const b = await running();
    const current = unitOf(b);
    await left(b);
    writeFileSync(b.paths.unitFile, current.replace("TUNNEL_RETRIES=2\n", `TUNNEL_RETRIES=2${OVER_TCP}`));
    b.running = false;
    expect(panelTunnelSummary(b.options)?.state).toBe("down");
    expect(panelTunnelActionNeeded(b.options)).toEqual([`The Cloudflare Tunnel is not connected, so the panel does not answer at ${HOST}. It keeps trying; check that outgoing TCP port 7844 is open.`]);
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    expect(b.commands).toEqual(START);
    expect(unitOf(b)).toBe(current);
    // One that still tries to connect is systemd's to start again.
    b.udp = b.tcp = false;
    b.start(UNIT);
    await left(b);
    rmSync(b.paths.tokenFile);
    expect(keepPanelTunnel(b.options)).rejects.toThrow("its token is gone");
  });

  test("a changed unit or an upgraded cloudflared is taken up while a second connector carries the panel", async () => {
    for (const change of [(b: Box) => runs(b, OLD_UNIT), upgrade]) {
      const b = await running();
      const current = unitOf(b);
      change(b);
      const { pid } = b;
      const away = gaps(b);
      expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
      expect(b.commands).toEqual([...START_NEXT, ...START, ...STOP_NEXT]);
      expect([unitOf(b), b.pid === pid, b.procs[NEXT], away]).toEqual([current, false, undefined, []]);
      await left(b);
    }
  });

  test("where the second one does not connect the first is not touched, and the next repair tries again", async () => {
    const b = await running();
    runs(b, OLD_UNIT);
    const { pid } = b;
    b.runs = (_, text) => !isNew(text);
    const away = gaps(b);
    for (let pass = 0; pass < 2; pass++) {
      b.commands.length = 0;
      expect(await keepPanelTunnel(b.options)).toStartWith("Cloudflare Tunnel: runs as before, as its update did not connect: ");
      expect(b.commands).toEqual([...START_NEXT, ...STOP_NEXT]);
      expect([unitOf(b), b.pid, b.procs[NEXT], existsSync(b.paths.nextFile)]).toEqual([OLD_UNIT, pid, undefined, false]);
    }
    expect(away).toEqual([]);
    expect(panelTunnelSummary(b.options)).toMatchObject({ state: "on", problems: [] });
  });

  test("where the first does not come back its earlier unit does, and without that the second stays", async () => {
    const b = await running();
    const current = unitOf(b);
    runs(b, OLD_UNIT);
    b.runs = (unit, text) => unit === NEXT || !isNew(text);
    const away = gaps(b);
    expect(await keepPanelTunnel(b.options)).toStartWith("Cloudflare Tunnel: runs as before, as its update did not connect: ");
    expect([unitOf(b), b.over, b.procs[NEXT]]).toEqual([OLD_UNIT, "quic", undefined]);
    b.runs = (unit) => unit === NEXT;
    expect(await refusal(keepPanelTunnel(b.options))).toStartWith("Cloudflare Tunnel: neither its new unit nor the one before connects: ");
    expect([b.linked(UNIT), b.linked(NEXT)]).toEqual([false, true]);
    expect(panelTunnelSummary(b.options)?.state).toBe("on");
    dropSecondConnector(b.options);
    expect(b.linked(NEXT)).toBe(true);
    b.runs = () => true;
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    expect([unitOf(b), b.procs[NEXT], away]).toEqual([current, undefined, []]);
  });

  test("a stopped tunnel whose new unit cannot run here gets its earlier one back", async () => {
    const b = await running();
    runs(b, OLD_UNIT);
    b.runs = (_, text) => !isNew(text);
    b.running = false;
    expect(await keepPanelTunnel(b.options)).toStartWith("Cloudflare Tunnel: runs as before,");
    expect([unitOf(b), b.over]).toEqual([OLD_UNIT, "quic"]);
  });

  test("a lost connection goes over to TCP and stays there; lost again, it gets both", async () => {
    const b = await running();
    const current = unitOf(b);
    b.udp = false;
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again, as it had lost its connection");
    expect(unitOf(b)).toContain(OVER_TCP);
    b.udp = true;
    await left(b);
    // An update keeps it there too.
    runs(b, `${OLD_UNIT}Environment=${OVER_TCP}`);
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    expect(b.over).toBe("tcp");
    b.tcp = b.udp = false;
    const { pid } = b;
    expect(await refusal(keepPanelTunnel(b.options))).toStartWith("Cloudflare Tunnel: it has lost its connection, and a new one could not be made: ");
    expect([b.pid, b.procs[NEXT]]).toEqual([pid, undefined]);
    b.udp = true;
    await keepPanelTunnel(b.options);
    expect([unitOf(b), b.over]).toEqual([current, "quic"]);
  });

  test("a connection that is back at the second look, or that cannot be read, is not lost", async () => {
    const b = await running();
    b.udp = false;
    let looks = 0;
    b.look = () => { b.udp = ++looks > 1; };
    await left(b);
    b.udp = false;
    const { run, fetch } = b.options;
    b.options.run = (command, args) => command === "ss" ? { ok: false, stdout: "", stderr: "ss: not found" } : run!(command, args);
    await left(b);
    b.options.run = (command, args) => args[0] === "show" ? { ok: false, stdout: "", stderr: "Failed to connect to bus" } : run!(command, args);
    await left(b);
    b.options.run = run;
    // Something in between that answers 503 for cloudflared is not cloudflared.
    for (const reply of [() => new Response("Service Unavailable", { status: 503 }), () => { throw new Error("timed out"); }]) {
      b.options.fetch = async (url, init) => url.endsWith("/ready") ? reply() : fetch!(url, init);
      await left(b);
    }
  });

  test("a repair cut off at any step never takes the panel away, and the next one finishes it", async () => {
    const cases: Record<string, (b: Box) => void> = {
      update: (b) => runs(b, OLD_UNIT),
      "update that fails": (b) => { runs(b, OLD_UNIT); b.runs = (unit, text) => unit === NEXT || !isNew(text); },
      "upgraded program": upgrade,
      "lost UDP": (b) => { b.udp = false; },
      stopped: (b) => { runs(b, OLD_UNIT); b.running = false; },
      "never connected": (b) => { b.udp = false; runs(b, OLD_UNIT); },
    };
    for (const [name, prepare] of Object.entries(cases)) for (let at = 1; ; at++) {
      const b = await running();
      prepare(b);
      const files = [b.paths.unitFile, b.paths.nextFile];
      const { run } = b.options;
      const read = () => files.map((path) => existsSync(path) ? readFileSync(path, "utf8") : null);
      let steps = 0;
      let found: (string | null)[] | undefined;
      const cut = () => { if (found || ++steps === at) { found ??= read(); throw new Error("cut off"); } };
      b.options.run = (command, args) => {
        if (command !== "systemctl" || ["show", "is-active"].includes(args[0]!)) return run!(command, args);
        cut();
        const result = run!(command, args);
        cut();
        return result;
      };
      const away = gaps(b);
      await refusal(keepPanelTunnel(b.options));
      if (!found) break;
      // What the code still wrote on its way out was never written.
      files.forEach((path, index) => { if (found![index] === null) rmSync(path, { force: true }); else writeFileSync(path, found![index]!); });
      b.options.run = run;
      const after = gaps(b);
      await refusal(keepPanelTunnel(b.options));
      b.runs = () => true;
      // systemd starts one that did not connect again by itself.
      if (b.running && !b.over) b.start(UNIT);
      await keepPanelTunnel(b.options);
      expect({ name, at, away: [...away, ...after], unit: isNew(unitOf(b)), linked: b.linked(UNIT) }).toEqual({ name, at, away: [], unit: true, linked: true });
      await left(b);
    }
  });

  test("a second connector left behind goes with the tunnel, with Firewall, and once it is lost", async () => {
    const leftover = async (b: Box) => {
      writeFileSync(b.paths.nextFile, unitOf(b));
      b.options.run!("systemctl", ["daemon-reload"]);
      b.start(NEXT);
      return b;
    };
    const removed = await leftover(await running());
    await change(removed, false);
    untouched(removed);
    const disabled = await leftover(await running());
    dropSecondConnector(disabled.options);
    expect([disabled.procs[NEXT], existsSync(disabled.paths.nextFile), disabled.linked(UNIT)]).toEqual([undefined, false, true]);
    const b = await running();
    b.udp = false;
    b.start(UNIT);
    b.udp = true;
    await leftover(b);
    b.udp = false;
    const { pid } = b;
    expect(await keepPanelTunnel(b.options)).toBeNull();
    expect([b.procs[NEXT], b.pid]).toEqual([undefined, pid]);
  });

  test("set-up and removal hold the lock repair waits for, from the first change to the last", async () => {
    const b = box();
    const lock = join(b.dir, "locks", "operation.lock");
    const run = b.options.run!;
    const held: boolean[] = [];
    b.options.run = (command, args, env, timeoutMs) => {
      if (command === "systemctl" && !["is-active", "show"].includes(args[0]!)) held.push(isFileLockHeldSync(lock));
      return run(command, args, env, timeoutMs);
    };
    await change(b, true);
    await change(b, false);
    expect(held.length).toBeGreaterThan(4);
    expect(held).not.toContain(false);
    expect(isFileLockHeldSync(lock)).toBe(false);
    // One cut off before its unit was written, or after it was taken away, has nothing to keep.
    writeFileSync(b.paths.stateFile, JSON.stringify({ hostname: HOST, zoneId: "z", accountId: "a", connectionId: "agency", name: "n", records: [] }), { mode: 0o600 });
    b.commands.length = 0;
    expect(await keepPanelTunnel(b.options)).toBeNull();
    expect(b.commands).toEqual([]);
    expect(existsSync(b.paths.unitFile)).toBe(false);
  });

  test("a change at the provider has the tunnel looked at soon after, holding the lock", async () => {
    const b = box();
    const queued: string[] = [];
    b.options.queue = ({ addon, verb }) => { queued.push(`${addon} ${verb}`); return true; };
    queueTunnelCheck(b.options);
    expect(queued).toEqual([]);
    await change(b, true);
    queueTunnelCheck(b.options);
    expect(queued).toEqual(["firewall tunnel-check"]);
    // netcup lets no UDP reply in.
    const waits: number[] = [];
    b.options.sleep = async (ms) => { waits.push(ms); b.udp = false; };
    const run = b.options.run!;
    let held = false;
    b.options.run = (command, args, env, timeoutMs) => {
      if (args[0] === "restart") held = isFileLockHeldSync(join(b.dir, "locks", "operation.lock"));
      return run(command, args, env, timeoutMs);
    };
    expect((await checkPanelTunnel(b.options)).changed).toContain("lost its connection");
    expect([held, b.over, waits[0]]).toEqual([true, "tcp", 20_000]);
  });

});

describe("the card", () => {
  const card = async (b: Box, here?: Parameters<typeof panelTunnelView>[0]) => {
    const tunnel = await panelTunnelView(here, b.options);
    return { tunnel, html: panelGateCard({ level: "open", on: false, hostname: HOST, domain: null, route: null, customDomain: HOST, domainProblems: [], problems: [], drift: [], checkedAt: null, leftover: false, editUrl: null, tunnel }) };
  };

  test("it offers a tunnel only where there is none", async () => {
    const b = box();
    const plan = (route: "tunnel" | "proxied") => ({ plan: { domain: HOST, route, custom: true } });
    expect((await card(b, plan("proxied"))).html).toContain('onclick="setPanelTunnel(true)">Set up</button>');
    expect((await card(b, plan("tunnel"))).html).not.toContain("Cloudflare Tunnel</strong>");
    // An offer waits under Other choices, and says so when the domain is already proxied, by this page's way in or by its record.
    const folded = (html: string) => html.slice(html.indexOf('<details class="pa-more"'));
    expect(folded((await card(b, plan("proxied"))).html)).toContain("already comes through Cloudflare's proxy");
    const orange = box();
    for (const record of orange.cf.recordsOf("example.com")) if (record.name === HOST) record.proxied = true;
    expect((await card(orange)).tunnel).toMatchObject({ state: "off", proxied: true });
    await change(b, true);
    const running = (await card(b, plan("tunnel"))).html;
    expect(running).toContain('onclick="setPanelTunnel(false)">Remove</button>');
    expect(folded(running)).not.toContain("setPanelTunnel");
    // One of the operator's own, seen in DNS though this page came another way.
    const own = box();
    own.cf.recordsOf("example.com").splice(0, 2, { id: "a".repeat(32), type: "CNAME", name: HOST, content: "0000.cfargotunnel.com", proxied: true, ttl: 1 });
    expect((await card(own)).tunnel).toBeUndefined();
  });

  test("without a Cloudflare connection it offers to connect one, and without the permission it says so", async () => {
    const none = box();
    writeFileSync(join(none.dir, "cloudflare", "connections.json"), JSON.stringify({ version: 1, connections: [] }), { mode: 0o600 });
    writeFileSync(join(none.dir, "cloudflare", "secrets.json"), JSON.stringify({ version: 1, tokens: {} }), { mode: 0o600 });
    expect((await card(none)).html).toContain("fwEditCloudflare('')\">Connect Cloudflare</button>");
    const lacking = await card(box(["DNS Write", "API Tokens Read"]));
    expect(lacking.html).toContain("lacks Cloudflare Tunnel: Edit");
    expect(lacking.html).toContain('disabled onclick="setPanelTunnel(true)"');
  });

  test("a locked level keeps Remove off, and a changed custom domain is named", async () => {
    const b = box();
    await change(b, true);
    b.lock(true);
    expect((await card(b)).html).toContain('disabled onclick="setPanelTunnel(false)"');
    writeFileSync(join(b.dir, "custom-domain"), "new.example.com\n");
    writeFileSync(join(b.dir, "sites", "custom-domain.conf"), "server {\n  listen 443 ssl;\n  server_name new.example.com;\n}\n");
    expect((await card(b)).html).toContain("custom domain is now new.example.com, and the tunnel still serves cp.example.com");
  });

  test("setting up is refused while Panel access is locked to another domain, and allowed for the same domain", async () => {
    const b = box();
    writeFileSync(b.options.gate!.paths!.stateFile!, JSON.stringify({ on: true, level: "domain", domain: "other.example.net", route: "direct", custom: false }), { mode: 0o600 });
    expect(await refusal(setPanelTunnel(true, undefined, b.options))).toContain("Panel access is locked to other.example.net");
    const lockedCard = await card(b);
    expect(lockedCard.tunnel!.problems[0]).toContain("Panel access is locked to other.example.net");
    expect(lockedCard.html).toContain('disabled onclick="setPanelTunnel(true)"');
    // Locking to the same custom domain still allows tunnel setup.
    b.lock(true);
    await change(b, true);
    expect(panelTunnelSummary(b.options)?.state).toBe("on");
  });

  test("untrusted or dangling cloudflared symlinks and writable target directories are ignored, while a safe symlink runs its resolved target", async () => {
    const b = box();
    const alt = join(b.dir, "bin", "cloudflared-real");
    const writable = join(b.dir, "bin", "cloudflared-777");
    const writableDir = join(b.dir, "writable-parent");
    const nestedDir = join(writableDir, "sub");
    const insideWritable = join(nestedDir, "cloudflared-in-writable");
    const dangling = join(b.dir, "bin", "cloudflared-dangling");
    const badLink = join(b.dir, "bin", "cloudflared-bad");
    const dirLink = join(b.dir, "bin", "cloudflared-dir-bad");
    const goodLink = join(b.dir, "bin", "cloudflared-good");
    mkdirSync(nestedDir, { recursive: true, mode: 0o755 });
    chmodSync(writableDir, 0o777);
    writeFileSync(insideWritable, "", { mode: 0o755 });
    writeFileSync(alt, "", { mode: 0o755 });
    writeFileSync(writable, "", { mode: 0o777 });
    chmodSync(writable, 0o777);
    symlinkSync(join(b.dir, "bin", "missing"), dangling);
    symlinkSync(writable, badLink);
    symlinkSync(insideWritable, dirLink);
    symlinkSync(alt, goodLink);
    const seen: string[] = [];
    const probeOptions: TunnelOptions = {
      ...b.options,
      paths: { ...b.paths, binaries: [dangling, badLink, dirLink, goodLink] },
      run: (command, args) => { if (args[0] === "--version") seen.push(command); return b.options.run!(command, args); },
    };
    const view = await panelTunnelView(undefined, probeOptions);
    expect(view?.problems).toEqual([]);
    expect(seen).toEqual([alt]);
  });

  test("a trusted symlink whose target path has spaces is quoted in the systemd unit", async () => {
    const b = box();
    const spacedDir = join(b.dir, "Cloudflare Tunnel");
    mkdirSync(spacedDir, { mode: 0o755 });
    const target = join(spacedDir, "cloudflared");
    writeFileSync(target, "", { mode: 0o755 });
    symlinkSync(target, b.paths.binaries[0]!);
    await change(b, true);
    const unit = readFileSync(b.paths.unitFile, "utf8");
    expect(unit).toContain(`ExecStart="${target}" --no-autoupdate tunnel --config \${CREDENTIALS_DIRECTORY}/config.yml run --token-file \${CREDENTIALS_DIRECTORY}/token\n`);
  });

  test("startConnector computes the restart timeout after daemon-reload and enable run", async () => {
    const b = box();
    writeFileSync(b.paths.binaries[0]!, "", { mode: 0o755 });
    let clock = 1_000_000;
    const timeouts: Record<string, number | undefined> = {};
    const options: TunnelOptions = {
      ...b.options,
      now: () => clock,
      run: (command, args, env, timeoutMs) => {
        if (command === "systemctl") {
          timeouts[args[0]!] = timeoutMs;
          if (args[0] === "daemon-reload" || args[0] === "enable") clock += 30_000;
        }
        return b.options.run!(command, args, env, timeoutMs);
      },
    };
    const first = await setPanelTunnel(true, undefined, options);
    if (!("review" in first)) throw new Error("expected a review");
    // Advance clock before restart as a slow apt install would, leaving 75 s to deadline - UNDO_MS.
    const startClock = clock;
    clock = startClock + 95_000;
    const optionsSlowInstall: TunnelOptions = {
      ...options,
      now: () => clock,
    };
    // Confirming starts fresh from `clock` (deadline = clock + 215_000, deadline - UNDO_MS = clock + 170_000).
    // If daemon-reload and enable take 100 s total, restart sees 70 s rather than the 80 s cap.
    const slowOptions: TunnelOptions = {
      ...optionsSlowInstall,
      run: (command, args, env, timeoutMs) => {
        if (command === "systemctl") {
          timeouts[args[0]!] = timeoutMs;
          if (args[0] === "daemon-reload" || args[0] === "enable") clock += 50_000;
        }
        return b.options.run!(command, args, env, timeoutMs);
      },
    };
    await setPanelTunnel(true, first.review.digest, slowOptions);
    expect(timeouts.restart).toBeLessThanOrEqual(70_000);
    expect(timeouts.restart).toBeGreaterThan(0);
  });

  test("removing matches an uppercase tunnel CNAME and picks a fallback connection that holds Tunnel: Edit", async () => {
    const b = box();
    await change(b, true);
    // Uppercase the published CNAME target as Cloudflare may return.
    const cname = b.cf.recordsOf("example.com").find((record) => record.type === "CNAME")!;
    cname.content = String(cname.content).toUpperCase();
    // Replace the original connection with a DNS-only connection ahead of a full-permission connection.
    const dnsOnly = "cf-dns-only-token-0123456789abcdef";
    const full = "cf-full-token-0123456789abcdefghij";
    b.cf.token(dnsOnly, { owner: "user", accounts: [b.account], policies: [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)] });
    b.cf.token(full, { owner: "user", accounts: [b.account], policies: [policy(["DNS Write", "API Tokens Read", "Cloudflare Tunnel Write"], ALL_ZONES)] });
    writeFileSync(join(b.dir, "cloudflare", "secrets.json"), JSON.stringify({ version: 1, tokens: { b: dnsOnly, c: full } }), { mode: 0o600 });
    writeFileSync(join(b.dir, "cloudflare", "connections.json"), JSON.stringify({ version: 1, connections: [{ id: "b", label: "DNS only" }, { id: "c", label: "Full" }] }), { mode: 0o600 });
    await change(b, false);
    untouched(b);
  });

  test("removing refuses before changing DNS when no fallback connection holds Tunnel: Edit", async () => {
    const b = box();
    await change(b, true);
    const dnsOnly = "cf-dns-only-token-0123456789abcdef";
    b.cf.token(dnsOnly, { owner: "user", accounts: [b.account], policies: [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)] });
    writeFileSync(join(b.dir, "cloudflare", "secrets.json"), JSON.stringify({ version: 1, tokens: { b: dnsOnly } }), { mode: 0o600 });
    writeFileSync(join(b.dir, "cloudflare", "connections.json"), JSON.stringify({ version: 1, connections: [{ id: "b", label: "DNS only" }] }), { mode: 0o600 });
    expect(await refusal(change(b, false))).toContain("Cloudflare Tunnel: Edit");
    expect(b.running).toBe(true);
    expect(b.cf.tunnels.size).toBe(1);
    expect(b.at()[0]!.type).toBe("CNAME");
  });

  test("removing prefers a fallback whose permission check errored over one proven to lack Tunnel: Edit", async () => {
    const b = box();
    await change(b, true);
    const dnsOnly = "cf-dns-only-token-0123456789abcdef";
    const full = "cf-full-token-0123456789abcdefghij";
    b.cf.token(dnsOnly, { owner: "user", accounts: [b.account], policies: [policy(["DNS Write", "API Tokens Read"], ALL_ZONES)] });
    b.cf.token(full, { owner: "user", accounts: [b.account], policies: [policy(["DNS Write", "API Tokens Read", "Cloudflare Tunnel Write"], ALL_ZONES)] });
    writeFileSync(join(b.dir, "cloudflare", "secrets.json"), JSON.stringify({ version: 1, tokens: { b: dnsOnly, c: full } }), { mode: 0o600 });
    writeFileSync(join(b.dir, "cloudflare", "connections.json"), JSON.stringify({ version: 1, connections: [{ id: "b", label: "DNS only" }, { id: "c", label: "Full" }] }), { mode: 0o600 });
    const baseFetch = b.options.fetch!;
    const flaky: TunnelOptions = {
      ...b.options,
      fetch: async (url, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (auth === `Bearer ${full}` && url.includes("/tokens/") && !url.endsWith("/verify")) return new Response("err", { status: 503 });
        return baseFetch(url, init);
      },
    };
    const first = await setPanelTunnel(false, undefined, flaky);
    if (!("review" in first)) throw new Error("expected a review");
    await setPanelTunnel(false, first.review.digest, flaky);
    untouched(b);
  });

  test("Panel access tab raises attention for down, unfinished, or mispointed tunnels, not off", () => {
    const base = { level: "open" as const, on: false, hostname: HOST, domain: null, route: null, customDomain: HOST, domainProblems: [], problems: [], drift: [], checkedAt: null, leftover: false, editUrl: null };
    expect(panelGateAttention({ ...base, tunnel: { state: "off", hostname: HOST, problems: ["lacks permission"] } })).toBeUndefined();
    expect(panelGateAttention({ ...base, tunnel: { state: "on", hostname: HOST, problems: [] } })).toBeUndefined();
    expect(panelGateAttention({ ...base, tunnel: { state: "down", hostname: HOST, problems: [] } })).toBe("warn");
    expect(panelGateAttention({ ...base, tunnel: { state: "unfinished", hostname: HOST, problems: [] } })).toBe("warn");
    expect(panelGateAttention({ ...base, tunnel: { state: "on", hostname: HOST, problems: ["moved"] } })).toBe("warn");
  });
});
