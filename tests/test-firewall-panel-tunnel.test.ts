import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult } from "../lib/command";
import { isFileLockHeldSync } from "../lib/file-lock";
import type { GateReview } from "../addons/firewall/panel-gate";
import {
  checkPanelTunnel, keepPanelTunnel, panelTunnelActionNeeded, panelTunnelSummary, panelTunnelView, queueTunnelCheck, reachesEdge, setPanelTunnel, type TunnelOptions,
} from "../addons/firewall/panel-tunnel";
import { panelGateAttention, panelGateCard } from "../addons/firewall/app/views";
import { FakeCloudflare, policy } from "./fixtures/dns-api";

const uid = process.getuid!();
const HOST = "cp.example.com";
const TOKEN = "cf-token-0123456789abcdefghijklmnop";
const ALL_ZONES = { "com.cloudflare.api.account.zone.*": "*", "com.cloudflare.api.account.*": "*" };
const UNIT = "clp-addons-tunnel.service";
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
    stateFile: join(dir, "state", "panel-tunnel.json"), tokenFile: join(dir, "tunnel", "token"), unitFile: join(dir, UNIT),
    aptKey: join(dir, "keyrings", "cloudflare-main.gpg"), aptSource: join(dir, "sources", "cloudflared.list"),
    binaries: [join(dir, "bin", "cloudflared")], proc: join(dir, "proc"), rootUid: uid, trustedRoot: dir,
  };
  const box = {
    version: "2026.11.1", failing: new Set<string>(), connects: true, running: false, commands: [] as string[],
    /** What the network lets through, and what the running process connected over: it stays with that, as cloudflared does. */
    udp: true, tcp: true, over: "" as "" | "quic" | "tcp", pid: 100, port: 20241,
    /** What the host of cloudflared's startup data answers; 0 when it cannot be reached. */
    startup: 405,
    /** Asked before each look at the connection. */
    look: () => {},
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
      ...box.running ? [`LISTEN 0 4096 127.0.0.1:${box.port} 0.0.0.0:* users:(("cloudflared",pid=${box.pid},fd=3))`] : [],
    ].join("\n") };
    if (args[0] === "show") return { ok: true, stderr: "", stdout: `MainPID=${box.running ? box.pid : 0}\nActiveState=${!box.running ? "inactive" : box.over ? "active" : "activating"}\n` };
    if (args[0] !== "--version" && args[0] !== "is-active") box.commands.push(line);
    if (box.failing.has(line)) return { ok: false, stdout: "", stderr: `${command} refused` };
    if (args[0] === "--version") return { ok: true, stdout: `cloudflared version ${box.version} (built 2026-11-17)`, stderr: "" };
    if (command === "apt-get" && args[0] === "install") {
      if (!existsSync(paths.aptSource)) return { ok: false, stdout: "", stderr: "Unable to locate package cloudflared" };
      writeFileSync(paths.binaries[0]!, "", { mode: 0o755 });
    }
    if (command === "systemctl" && args[0] === "restart") {
      const unit = readFileSync(paths.unitFile, "utf8");
      box.running = true;
      box.pid++;
      // Without its own settings cloudflared needs minutes to leave QUIC, and the start limit comes first.
      if (unit.includes("TUNNEL_TRANSPORT_PROTOCOL=http2")) box.over = box.tcp ? "tcp" : "";
      else box.over = box.udp ? "quic" : box.tcp && unit.includes("max-edge-addr-retries: 1\n") ? "tcp" : "";
      if (!box.over) return { ok: false, stdout: "", stderr: `Job for ${UNIT} failed because a timeout was exceeded.` };
      connect(true);
    }
    if (command === "systemctl" && args[0] === "disable") { box.running = false; connect(false); }
    if (command === "systemctl" && args[0] === "is-active") return { ok: box.running, stdout: !box.running ? "inactive\n" : box.over ? "active\n" : "activating\n", stderr: "" };
    return { ok: true, stdout: "", stderr: "" };
  };
  const options: TunnelOptions = {
    paths, run, sleep: async () => {}, reachesEdge: async () => box.tcp,
    fetch: async (url, init) => {
      if (url === `http://127.0.0.1:${box.port}/ready`) {
        box.look();
        const readyConnections = (box.over === "quic" && box.udp) || (box.over === "tcp" && box.tcp) ? 4 : 0;
        return Response.json({ status: readyConnections ? 200 : 503, readyConnections }, { status: readyConnections ? 200 : 503 });
      }
      if (url.startsWith("https://api.cftunnel.com/")) {
        if (!box.startup) throw new Error("Unable to connect");
        return new Response("", { status: box.startup });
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
  for (const path of [b.paths.stateFile, b.paths.tokenFile, b.paths.unitFile]) expect(existsSync(path)).toBe(false);
  expect(b.running).toBe(false);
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
    expect(await refusal(setPanelTunnel(true, undefined, lacking.options))).toBe("The tunnel cannot be set up yet. The token of Cloudflare connection Agency lacks Cloudflare Tunnel: Edit. Add it to the token in Cloudflare.");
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
  const RESTART = ["systemctl daemon-reload", `systemctl enable ${UNIT}`, `systemctl restart ${UNIT}`];
  const unitOf = (b: Box) => readFileSync(b.paths.unitFile, "utf8");
  const left = async (b: Box) => {
    const before = [unitOf(b), b.pid];
    b.commands.length = 0;
    for (let pass = 0; pass < 3; pass++) expect(await keepPanelTunnel(b.options)).toBeNull();
    expect(b.commands).toEqual([]);
    expect([unitOf(b), b.pid]).toEqual(before);
  };

  test("repair starts a stopped tunnel, and leaves a good one alone", async () => {
    const none = box();
    expect(await keepPanelTunnel(none.options)).toBeNull();
    const b = await running();
    await left(b);
    b.running = false;
    expect(panelTunnelSummary(b.options)?.state).toBe("down");
    expect(panelTunnelActionNeeded(b.options)).toEqual([`The Cloudflare Tunnel is not connected, so the panel does not answer at ${HOST}. It keeps trying; check that outgoing TCP port 7844 is open.`]);
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    expect(b.commands).toEqual(RESTART);
    rmSync(b.paths.tokenFile);
    expect(keepPanelTunnel(b.options)).rejects.toThrow("its token is gone");
  });

  test("UDP that stops later: it goes over TCP once, and stays there while that connects", async () => {
    const b = await running();
    b.udp = false;
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again over TCP, as it had lost its connection");
    expect(b.commands).toEqual(RESTART);
    expect(b.over).toBe("tcp");
    expect(unitOf(b)).toContain(" TUNNEL_TRANSPORT_PROTOCOL=http2\n");
    await left(b);
    b.udp = true;
    await left(b);
    // Started while the connection is down, it may need UDP once that is back, so it gets both again.
    b.tcp = b.udp = false;
    b.options.run!("systemctl", ["restart", UNIT]);
    b.commands.length = 0;
    expect(keepPanelTunnel(b.options)).rejects.toThrow("Cloudflare Tunnel: cloudflared did not connect to Cloudflare");
    expect(b.commands).toEqual(RESTART);
    expect(unitOf(b)).not.toContain("TUNNEL_TRANSPORT_PROTOCOL");
    await left(b);
  });

  test("a connection that is back at the second look is left alone", async () => {
    const b = await running();
    b.udp = false;
    let looks = 0;
    b.look = () => { b.udp = ++looks > 1; };
    expect(await keepPanelTunnel(b.options)).toBeNull();
    expect(looks).toBe(2);
    expect(b.commands).toEqual([]);
  });

  test("while the internet connection is down nothing is restarted, whatever else there is to do", async () => {
    const b = await running();
    b.udp = b.tcp = false;
    await left(b);
    writeFileSync(b.paths.unitFile, "[Service]\n");
    mkdirSync(join(b.paths.proc, String(b.pid)), { recursive: true });
    symlinkSync("/usr/bin/cloudflared (deleted)", join(b.paths.proc, String(b.pid), "exe"));
    await left(b);
    b.udp = b.tcp = true;
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    // One that never connected since it started is systemd's to start again.
    b.udp = b.tcp = false;
    b.options.run!("systemctl", ["restart", UNIT]);
    await left(b);
  });

  test("an answer that is missing or strange changes nothing", async () => {
    const answers: ((b: Box, command: string, args: string[]) => CommandResult | null)[] = [
      (_, command) => command === "ss" ? { ok: false, stdout: "", stderr: "ss: not found" } : null,
      (_, __, args) => args[0] === "show" ? { ok: false, stdout: "", stderr: "Failed to connect to bus" } : null,
    ];
    for (const answer of answers) {
      const b = await running();
      b.udp = false;
      writeFileSync(b.paths.unitFile, "[Service]\n");
      const run = b.options.run!;
      b.options.run = (command, args, env, timeoutMs) => answer(b, command, args) ?? run(command, args, env, timeoutMs);
      await left(b);
    }
    // Something in between that answers 503 for cloudflared is not cloudflared.
    for (const reply of [() => new Response("Service Unavailable", { status: 503 }), () => Response.json({ status: 503 }, { status: 503 }), () => { throw new Error("timed out"); }]) {
      const b = await running();
      const fetch = b.options.fetch!;
      b.options.fetch = async (url, init) => url.endsWith("/ready") ? reply() : fetch(url, init);
      await left(b);
    }
  });

  test("a cloudflared upgraded under it is started, once, when a new connection can be made", async () => {
    const b = await running();
    const exe = (pid: number, to: string) => {
      mkdirSync(join(b.paths.proc, String(pid)), { recursive: true });
      symlinkSync(to, join(b.paths.proc, String(pid), "exe"));
    };
    exe(b.pid, `${b.paths.binaries[0]} (deleted)`);
    b.tcp = false;
    await left(b);
    b.tcp = true;
    // A package that does not even say its version is no better than the one running.
    const { version } = b;
    b.version = "broken";
    await left(b);
    b.version = version;
    exe(b.pid + 1, b.paths.binaries[0]!);
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    expect(b.commands).toEqual(RESTART);
    await left(b);
  });

  const OLD_UNIT = "[Service]\nExecStart=/usr/bin/cloudflared tunnel --config /dev/null run\n";
  test("an earlier release's unit is replaced once, and at once where it could not connect", async () => {
    const b = await running();
    const current = unitOf(b);
    writeFileSync(b.paths.unitFile, OLD_UNIT);
    b.tcp = false;
    await left(b);
    b.tcp = true;
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    expect(unitOf(b)).toBe(current);
    await left(b);
    // One that went over to TCP stays with it.
    writeFileSync(b.paths.unitFile, `${OLD_UNIT}Environment=TUNNEL_TRANSPORT_PROTOCOL=http2\n`);
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    expect(b.over).toBe("tcp");
    const stuck = await running();
    writeFileSync(stuck.paths.unitFile, OLD_UNIT);
    stuck.udp = false;
    stuck.options.run!("systemctl", ["restart", UNIT]);
    expect(panelTunnelSummary(stuck.options)?.state).toBe("down");
    expect(await keepPanelTunnel(stuck.options)).toBe("Cloudflare Tunnel: started again");
    expect(stuck.over).toBe("tcp");
  });

  test("a new unit that does not work on this server is taken back, and not tried again", async () => {
    const b = await running();
    writeFileSync(b.paths.unitFile, OLD_UNIT);
    const run = b.options.run!;
    b.options.run = (command, args, env, timeoutMs) => {
      if (args[0] === "restart" && unitOf(b).includes("SystemCallFilter=")) {
        b.commands.push(`${command} ${args.join(" ")}`);
        b.over = "";
        return { ok: false, stdout: "", stderr: "status=228/SECCOMP" };
      }
      return run(command, args, env, timeoutMs);
    };
    expect(await refusal(keepPanelTunnel(b.options))).toMatch(/its new unit did not work, so the one before runs again: .*228\/SECCOMP/);
    expect(b.commands).toEqual([...RESTART, ...RESTART]);
    expect([unitOf(b), b.over]).toEqual([OLD_UNIT, "quic"]);
    await left(b);
    // A lost connection gets it one try over TCP, then the one before is back, and left to itself.
    b.udp = false;
    b.commands.length = 0;
    expect(await refusal(keepPanelTunnel(b.options))).toStartWith("Cloudflare Tunnel: neither its new unit nor the one before connects: ");
    expect(b.commands).toEqual([...RESTART, ...RESTART]);
    expect(unitOf(b)).toBe(OLD_UNIT);
    await left(b);
    b.udp = true;
    b.options.run("systemctl", ["restart", UNIT]);
    await left(b);
  });

  /** Runs `then` before each restart, numbered from 1. */
  const atRestart = (b: Box, then: (restart: number) => void) => {
    const run = b.options.run!;
    let restarts = 0;
    b.options.run = (command, args, env, timeoutMs) => {
      if (args[0] === "restart") then(++restarts);
      return run(command, args, env, timeoutMs);
    };
  };

  test("an outage while the unit is replaced does not refuse the new one", async () => {
    const b = await running();
    writeFileSync(b.paths.unitFile, OLD_UNIT);
    atRestart(b, (restart) => { if (restart === 1) b.udp = b.tcp = false; });
    expect(await refusal(keepPanelTunnel(b.options))).toContain("neither its new unit nor the one before connects");
    expect(unitOf(b)).toBe(OLD_UNIT);
    b.tcp = true;
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    expect(b.over).toBe("tcp");
    await left(b);
  });

  test("a unit refused for an outage that ended between the restarts is used once the old one loses its connection", async () => {
    const b = await running();
    const current = unitOf(b);
    writeFileSync(b.paths.unitFile, OLD_UNIT);
    atRestart(b, (restart) => { b.udp = b.tcp = restart !== 1; });
    expect(await refusal(keepPanelTunnel(b.options))).toContain("so the one before runs again");
    atRestart(b, () => { b.udp = false; b.tcp = true; });
    await left(b);
    b.udp = false;
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again over TCP, as it had lost its connection");
    expect(b.over).toBe("tcp");
    await left(b);
    // It works here after all, so it is no longer refused.
    b.over = "";
    await keepPanelTunnel(b.options);
    expect(unitOf(b)).toBe(current);
  });

  test("a unit that replaced one still connecting, and does not connect either, gives way to it once", async () => {
    for (const oldWorks of [true, false]) {
      const b = await running();
      const current = unitOf(b);
      writeFileSync(b.paths.unitFile, OLD_UNIT);
      b.udp = b.tcp = false;
      b.options.run!("systemctl", ["restart", UNIT]);
      const run = b.options.run!;
      b.options.run = (command, args, env, timeoutMs) => {
        if (args[0] !== "restart" || unitOf(b) === OLD_UNIT) return run(command, args, env, timeoutMs);
        b.over = "";
        return { ok: false, stdout: "", stderr: "status=228/SECCOMP" };
      };
      await refusal(keepPanelTunnel(b.options));
      expect(unitOf(b)).toBe(current);
      // Not while the internet connection is down.
      await left(b);
      b.tcp = true;
      b.udp = oldWorks;
      if (oldWorks) expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again with the unit it had before");
      else expect(await refusal(keepPanelTunnel(b.options))).toContain("neither its new unit nor the one before connects");
      expect(unitOf(b)).toBe(oldWorks ? OLD_UNIT : current);
      await left(b);
    }
  });

  test("a connected tunnel is not restarted while a new start may not get its startup data, and the page says so", async () => {
    const b = await running();
    const current = unitOf(b);
    writeFileSync(b.paths.unitFile, OLD_UNIT);
    b.startup = 0;
    await left(b);
    b.startup = 503;
    await left(b);
    const held = (what: string) => `The tunnel keeps its old version until this server can reach ${what}.`;
    expect(panelTunnelActionNeeded(b.options)).toEqual([held("https://api.cftunnel.com")]);
    b.tcp = false;
    await left(b);
    expect(panelTunnelActionNeeded(b.options)).toEqual([held("Cloudflare on TCP port 7844")]);
    b.tcp = true;
    b.startup = 405;
    expect(await keepPanelTunnel(b.options)).toBe("Cloudflare Tunnel: started again");
    expect(unitOf(b)).toBe(current);
    expect(panelTunnelActionNeeded(b.options)).toEqual([]);
    // One that lost its connection has nothing to lose.
    b.startup = 0;
    b.udp = false;
    expect(await keepPanelTunnel(b.options)).toContain("over TCP");
  });

  test("a restart reported as over TCP runs over TCP, also of a refused unit", async () => {
    const b = await running();
    writeFileSync(b.paths.unitFile, OLD_UNIT);
    atRestart(b, (restart) => { b.udp = b.tcp = restart !== 1; });
    await refusal(keepPanelTunnel(b.options));
    b.udp = b.tcp = true;
    let looks = 0;
    b.look = () => { b.udp = ++looks > 2; };
    expect(await keepPanelTunnel(b.options)).toContain("over TCP");
    expect(b.over).toBe("tcp");
  });

  test("its port is the one its own process listens on, whoever holds the usual ones", async () => {
    const b = await running();
    b.port = 41873;
    b.udp = false;
    expect(await keepPanelTunnel(b.options)).toContain("over TCP");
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
    expect((await checkPanelTunnel(b.options)).changed).toContain("over TCP");
    expect([held, b.over, waits[0]]).toEqual([true, "tcp", 20_000]);
  });

  test("whether Cloudflare can be reached is a TCP connection that opens; no address and a closed port are not", async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    expect(await reachesEdge(async (host) => host.startsWith("region2.") ? ["127.0.0.1"] : [], port)).toBe(true);
    expect(await reachesEdge(async () => { throw new Error("no nameserver"); }, port)).toBe(false);
    await new Promise((resolve) => server.close(resolve));
    expect(await reachesEdge(async () => ["127.0.0.1", "::1"], port)).toBe(false);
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
    expect((await card(none)).html).toContain("fwEditCloudflare('', 'panelTunnel')\">Connect Cloudflare</button>");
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
