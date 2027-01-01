// The root gateway the unprivileged manager uses to validate a CloudPanel
// session file, authorize against CloudPanel's database, and dispatch
// privileged addon actions. The test-only options are never reachable through
// action argv.

import { createHash } from "node:crypto";
import { errorMessage } from "../lib/errors";
import {
  addonConfigFile, addonStateDir, CLI_BIN, PANEL_DB, SERVICE_GROUP, SERVICE_USER, SESSION_DIR,
} from "../lib/paths";
import net from "node:net";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dlopen, FFIType } from "bun:ffi";
import { Database, type Statement } from "bun:sqlite";
import { requireRoot } from "../lib/log";
import { groupGid, passwdUid } from "../lib/unix-ids";
import { passkeyFor } from "../addons/security-keys/sign-ins";
import {
  MAX_SESSION_ID_LENGTH,
  parsePanelSession,
  type PanelAccount,
  type ParsedPanelSession,
  readPanelSessionFile,
} from "../lib/sso-auth";
import {
  parseGatewayRequest,
  isDelegatedAccess,
  isGatewayAddon,
  webVerb,
  MAX_GATEWAY_INPUT_BYTES,
  DEFAULT_GATEWAY_TIMEOUT_MS,
  MIN_GATEWAY_TIMEOUT_MS,
  MAX_GATEWAY_TIMEOUT_MS,
  DUPLEX_WORKER_MARKER,
  SESSION_2FA_ENV,
  SESSION_BINDING_ENV,
  SESSION_SEEN_ENV,
  SESSION_SIGNED_IN_ENV,
  STEP_UP_ENV,
  TICKET_ENV,
} from "../lib/gateway-protocol";
import { getLivePanelInfo } from "../lib/panel-snapshot";
import { PANEL_USER_NAME_RE } from "../lib/panel-users";
import { effectiveAddonAccess, levelSatisfies, primaryDelegatedRole, readAccessPolicy } from "../lib/delegated-access";
import { isDelegatableAddon } from "../lib/delegated-addons";
import {
  addonLocked, isLockable, lockDirection, lockRefusal, namedAddons, stepUpWording, switchesOnOnly, verbLocked, weakens,
} from "../lib/root-locks";
import { rootCommandFor, sessionSignedIn, stepUpRefusalAsync, type StepUpPaths, type StepUpRefusal } from "../manager/step-up";
import { carriesServerMail, type ServerSenderOptions } from "../addons/smtp/action";
import { countAction } from "../lib/usage-share";
import { stdio } from "../lib/stdio";
import { startWatches } from "./gateway-watches";

export const MAX_AUTH_INPUT_BYTES = MAX_SESSION_ID_LENGTH + 1;
const MAX_AUTH_REPLY_BYTES = 32 * 1024;
const AUTH_STDIN_TIMEOUT_MS = 2_000;

const SESSION_ID_RE = /^[a-zA-Z0-9,-]+$/;
const ROLE_RE = /^ROLE_[A-Z0-9_]{1,120}$/;

interface AuthActionOptions {
  /** Test-only fixed-directory override; the CLI always uses SESSION_DIR. */
  sessionDir?: string;
  /** Test-only owner override; production uses readPanelSessionFile's clp UID. */
  ownerUid?: number | null;
  /** Test-only database override; production uses PANEL_DB. */
  panelDb?: string;
  /** Test-only override; production checks whether Security Keys is enabled. */
  securityKeys?: boolean;
  /** Test-only; production reads Security Keys' sign-ins from its state directory, owned by root. */
  securityKeysState?: { dir: string; uid: number };
  /** Test-only socket path override for daemon mode; production uses systemd FD 3. */
  listenPath?: string;
  /** Test-only panel info reader override. */
  getPanelInfo?: (panelDb?: string) => import("../lib/gateway-protocol").PanelSnapshot;
  /** Test-only override; production socket activation always enforces the peer check. */
  enforcePeer?: boolean;
  /** Test-only child-process override; production uses Bun.spawn. */
  spawn?: typeof Bun.spawn;
  /** Test-only; production rechecks a duplex stream's session every 15 seconds. */
  sessionRecheckMs?: number;
  /** Test-only; production looks again a second after a failed recheck. */
  sessionConfirmMs?: number;
  /** Test-only; production reads ROOT_LOCKS_FILE, owned by root. */
  locks?: { file: string; rootUid: number };
  /** Test-only; production reads ACCESS_FILE, owned by root. */
  access?: { file: string; rootUid: number };
  /** Test-only; production keeps step-up state under STATE_DIR, owned by root. */
  stepUpPaths?: StepUpPaths;
  /** Test-only; production reads SMTP Relay's own policy. */
  smtp?: ServerSenderOptions;
  /** Test-only; production runs the ones in `cli/gateway-watches.ts`. */
  watches?: Parameters<typeof startWatches>[0];
}

const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
const PEER_CREDENTIAL_BYTES = 12;

type PeerCredLib = ReturnType<typeof loadPeerCredLib>;

function loadPeerCredLib() {
  return dlopen("libc.so.6", {
    getsockopt: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.pointer, FFIType.pointer],
      returns: FFIType.i32,
    },
  });
}

let peerCredLoaded = false;
let peerCredCache: PeerCredLib | null = null;

function peerCredLib(): PeerCredLib | null {
  if (!peerCredLoaded) {
    peerCredLoaded = true;
    if (process.platform === "linux") {
      try {
        peerCredCache = loadPeerCredLib();
      } catch {
        peerCredCache = null;
      }
    }
  }
  return peerCredCache;
}

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const UTF8_ENCODER = new TextEncoder();
const peerCredentialsBuf = new Int32Array(3);
const peerLengthBuf = new Uint32Array(1);

/**
 * Check the process at the other end of a gateway connection. Socket mode and
 * group membership keep ordinary users out, but every process running as
 * clp-addons would otherwise be able to submit an allowed root action. Linux
 * exposes the peer PID/UID/GID through SO_PEERCRED; bind that credential to the
 * root-owned executable that systemd starts for the manager. A copied or
 * unrelated process under the same account therefore fails closed.
 */
function trustedManagerPeer(socket: net.Socket): boolean {
  const libc = peerCredLib();
  if (!libc) return false;
  const fd = Number((socket as unknown as { _handle?: { fd?: unknown } })._handle?.fd);
  if (!Number.isInteger(fd) || fd < 0) return false;
  peerLengthBuf[0] = PEER_CREDENTIAL_BYTES;
  try {
    if (libc.symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, peerCredentialsBuf, peerLengthBuf) !== 0
      || peerLengthBuf[0]! < PEER_CREDENTIAL_BYTES) return false;
    const pid = peerCredentialsBuf[0];
    const uid = peerCredentialsBuf[1];
    const gid = peerCredentialsBuf[2];
    const expectedUid = passwdUid(SERVICE_USER);
    const expectedGid = groupGid(SERVICE_GROUP);
    if (pid === undefined || uid === undefined || gid === undefined
      || expectedUid === null || expectedGid === null
      || uid !== expectedUid || gid !== expectedGid || pid <= 0) return false;

    const binary = lstatSync(CLI_BIN);
    if (!binary.isFile() || binary.uid !== 0 || (binary.mode & 0o022) !== 0 || (binary.mode & 0o111) === 0) return false;
    const procExe = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
    if (procExe !== realpathSync(CLI_BIN)) return false;
    const procStat = statSync(`/proc/${pid}/exe`);
    if (!procStat.isFile() || procStat.uid !== 0 || (procStat.mode & 0o022) !== 0 || (procStat.mode & 0o111) === 0) return false;
    return true;
  } catch {
    return false;
  }
}

function invalidReply(): string {
  return '{"valid":false}\n';
}

function decodeInput(input: Uint8Array): string | null {
  try {
    return UTF8_FATAL.decode(input);
  } catch {
    return null;
  }
}

interface UserRow { id: number; password: string | null; role: string | null; status: number | boolean | null }

interface RoleDbHandle {
  path: string;
  dev: number;
  ino: number;
  db: Database;
  stmt: Statement<UserRow, [string]>;
}

let cachedRoleDb: RoleDbHandle | null = null;

function closeRoleDb(): void {
  if (!cachedRoleDb) return;
  const existing = cachedRoleDb;
  cachedRoleDb = null;
  try { existing.db.close(); } catch {}
}

function openRoleDb(dbPath: string): RoleDbHandle | null {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(dbPath);
  } catch {
    if (cachedRoleDb?.path === dbPath) closeRoleDb();
    return null;
  }
  if (cachedRoleDb && cachedRoleDb.path === dbPath && cachedRoleDb.dev === info.dev && cachedRoleDb.ino === info.ino) {
    return cachedRoleDb;
  }
  closeRoleDb();
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    const stmt = db.query<UserRow, [string]>("SELECT id, password, role, status FROM user WHERE user_name = ?");
    cachedRoleDb = { path: dbPath, dev: info.dev, ino: info.ino, db, stmt };
    return cachedRoleDb;
  } catch {
    if (db) try { db.close(); } catch {}
    return null;
  }
}

/**
 * The role `username` has now, or null when it is inactive (status is not 1)
 * or no longer the account that signed in: deleted and created again, or its
 * password changed. CloudPanel ends such sessions itself, but only when they
 * next open one of its pages.
 */
function lookupUserRole(dbPath: string, username: string, account: PanelAccount): string | null {
  const handle = openRoleDb(dbPath);
  if (!handle) return null;
  try {
    const row = handle.stmt.get(username);
    if (!row || Number(row.id) !== account.id || row.password !== account.passwordHash) return null;
    const status = typeof row.status === "boolean" ? (row.status ? 1 : 0) : Number(row.status);
    if (status !== 1) return null;
    const role = typeof row.role === "string" ? row.role : null;
    if (!role || !ROLE_RE.test(role)) return null;
    return role;
  } catch {
    closeRoleDb();
    return null;
  }
}

/** Security Keys' `mfaMark`, over the connection the role lookup keeps open. */
function sessionMfaMark(dbPath: string, username: string): string | null {
  const handle = openRoleDb(dbPath);
  if (!handle) return null;
  try {
    const row = handle.db.query<{ mfa: unknown; mfa_secret: unknown }, [string]>("SELECT mfa, mfa_secret FROM user WHERE user_name = ?").get(username);
    if (!row || Number(row.mfa) !== 1 || typeof row.mfa_secret !== "string" || !row.mfa_secret) return null;
    return createHash("sha256").update(`clp-addons passkey sign-in\0${row.mfa_secret}`).digest("hex");
  } catch {
    closeRoleDb();
    return null;
  }
}

async function authReplyForSessionId(
  sessionId: string,
  options: AuthActionOptions,
): Promise<string> {
  if (!sessionId || sessionId.length > MAX_SESSION_ID_LENGTH || !SESSION_ID_RE.test(sessionId)) return invalidReply();
  const session = await checkSession(sessionId, options);
  if (!session) return invalidReply();

  const reply = JSON.stringify({
    valid: true,
    user: session.user,
    roles: session.roles,
    expiresAt: session.expiresAt,
  }) + "\n";
  return Buffer.byteLength(reply, "utf8") <= MAX_AUTH_REPLY_BYTES ? reply : invalidReply();
}

export async function runAuthAction(
  input: Uint8Array | string,
  options: AuthActionOptions = {},
): Promise<string> {
  try {
    const bytes = typeof input === "string" ? UTF8_ENCODER.encode(input) : input;
    if (bytes.byteLength > MAX_AUTH_INPUT_BYTES) return invalidReply();
    const text = decodeInput(bytes);
    let sessionId: string | null = null;
    const match = text?.match(/^([a-zA-Z0-9,-]{1,128})\n$/);
    if (match) {
      sessionId = match[1]!;
    } else if (text?.trim().startsWith("{")) {
      try {
        const obj = JSON.parse(text.trim());
        if (obj.kind === "auth" && typeof obj.sessionId === "string") {
          sessionId = obj.sessionId;
        }
      } catch {}
    }
    if (!sessionId) return invalidReply();
    return await authReplyForSessionId(sessionId, options);
  } catch {
    return invalidReply();
  }
}

const MAX_SEEN_SESSIONS = 10_000;
/**
 * When this gateway first saw each signed-in session, by its binding and
 * CloudPanel's sign-in stamp, until the session expires. A restart forgets,
 * and the next sighting stands in: later, so never too early.
 */
const seenSessions = new Map<string, { at: number; expires: number }>();

function sessionSeen(binding: string, session: ParsedPanelSession, now = Date.now()): number | null {
  // Without CloudPanel's stamp one sign-in cannot be told from the next on the
  // same id, so there is no sighting to vouch for; root auth then dates the
  // sign-in by the prompt's opening.
  if (session.createdAt === null) return null;
  const key = `${binding}:${session.createdAt}`;
  const known = seenSessions.get(key);
  if (known) {
    known.expires = session.expiresAt;
    return known.at;
  }
  if (seenSessions.size >= MAX_SEEN_SESSIONS) {
    for (const stale of seenSessions.keys()) {
      const entry = seenSessions.get(stale);
      if (entry && entry.expires * 1000 <= now) seenSessions.delete(stale);
    }
    // Still full: the oldest go first, and their next sighting counts as their first.
    for (const stale of seenSessions.keys()) {
      if (seenSessions.size < MAX_SEEN_SESSIONS) break;
      seenSessions.delete(stale);
    }
  }
  seenSessions.set(key, { at: now, expires: session.expiresAt });
  return now;
}

const sessionBinding = (sessionId: string) => createHash("sha256").update(sessionId).digest("hex");

async function checkSession(sessionId: string, options: AuthActionOptions): Promise<(ParsedPanelSession & { binding: string; seen: number | null }) | null> {
  const sessionDir = options.sessionDir ?? SESSION_DIR;
  const sessionPath = `${sessionDir}/sess_${sessionId}`;
  const sessionBytes = await readPanelSessionFile(sessionPath, {
    ownerUid: options.ownerUid,
    warn: () => {},
  });
  const unmarkedMfa = options.securityKeys ?? existsSync(addonConfigFile("security-keys"));
  const session = sessionBytes ? parsePanelSession(sessionBytes, { unmarkedMfa }) : null;
  if (!session) return null;

  const dbPath = options.panelDb ?? PANEL_DB;
  if (existsSync(dbPath)) {
    const dbRole = lookupUserRole(dbPath, session.user, session.account);
    if (!dbRole) return null;
    session.roles = [dbRole];
  }
  // Every page the panel serves asks the gateway, so this is soon after sign-in.
  const binding = sessionBinding(sessionId);
  return { ...session, binding, seen: sessionSeen(binding, session) };
}

const SESSION_RECHECK_MS = 15_000;
/** How long after a failed recheck the session is looked at once more. */
const SESSION_CONFIRM_MS = 1_000;
const STREAM_KILL_GRACE_MS = 5_000;
/** All a duplex worker inherits; it starts nothing that needs more. */
const DUPLEX_WORKER_ENV = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  [DUPLEX_WORKER_MARKER]: "1",
};
/** How long a duplex worker may leave its stdin full before the stream is ended. */
const STALLED_INPUT_MS = 30_000;
/** How long output may keep arriving after a duplex worker has exited. */
const OUTPUT_AFTER_EXIT_MS = 1_000;

/** What a session proves of its sign-in beyond the password: see SESSION_2FA_ENV. */
function sessionProof(session: ParsedPanelSession, options: AuthActionOptions): string {
  if (session.twoFactor) return "1";
  const securityKeys = options.securityKeys ?? existsSync(addonConfigFile("security-keys"));
  if (!securityKeys || session.createdAt === null) return "0";
  const state = options.securityKeysState ?? { dir: addonStateDir("security-keys"), uid: 0 };
  const key = passkeyFor(session.user, session.createdAt, sessionMfaMark(options.panelDb ?? PANEL_DB, session.user), state.dir, state.uid);
  return key ? `passkey:${key}` : "0";
}

interface SessionAccount {
  user: string;
  /** What a session verb's worker is told about this sign-in's two-factor step. */
  env: Record<string, string>;
}

async function sessionUser(sessionId: string, options: AuthActionOptions, role?: string): Promise<SessionAccount | null> {
  try {
    if (sessionId.length > 128 || !SESSION_ID_RE.test(sessionId)) return null;
    const session = await checkSession(sessionId, options);
    if (!session || (role !== undefined && !session.roles.includes(role))) return null;
    return { user: session.user, env: {
      [SESSION_BINDING_ENV]: session.binding,
      [SESSION_2FA_ENV]: sessionProof(session, options),
      [SESSION_SEEN_ENV]: session.seen === null ? "" : String(session.seen),
      [SESSION_SIGNED_IN_ENV]: session.createdAt === null ? "" : String(session.createdAt),
    } };
  } catch {
    return null;
  }
}

function adminSessionUser(sessionId: string, options: AuthActionOptions): Promise<SessionAccount | null> {
  return sessionUser(sessionId, options, "ROLE_ADMIN");
}

interface DuplexInput {
  /** The session the stream was opened with, checked again while it runs. */
  sessionId: string;
  /** What the worker is told about that session. */
  env: Record<string, string>;
  /** Bytes that arrived before the worker did. */
  pending: Buffer[];
  /** Route every later socket byte to the worker's stdin. */
  attach: (write: (bytes: Buffer) => void) => void;
}

/**
 * A duplex stream also gets the socket's bytes on the worker's stdin, opaque
 * and in order, with the socket paused while the pipe is full. Its session is
 * checked again on a timer, and the worker is stopped when that check fails:
 * the manager is not trusted to end a shell whose operator has signed out.
 */
async function runStreamAction(
  socket: net.Socket,
  argv: string[],
  options: AuthActionOptions,
  duplex: DuplexInput | null,
  stepUpEnv: Record<string, string> = {},
  recheckAuth: (() => Promise<boolean>) | null = null,
): Promise<void> {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let stopping = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let recheck: ReturnType<typeof setInterval> | null = null;
  let endInput = () => {};
  const stop = () => {
    stopping = true;
    if (recheck) clearInterval(recheck);
    recheck = null;
    endInput();
    if (!proc || proc.exitCode !== null || proc.signalCode !== null || killTimer) return;
    const running = proc;
    try { running.kill("SIGTERM"); } catch {}
    killTimer = setTimeout(() => {
      try { if (running.exitCode === null && running.signalCode === null) running.kill("SIGKILL"); } catch {}
    }, STREAM_KILL_GRACE_MS);
    void running.exited.finally(() => { if (killTimer) clearTimeout(killTimer); });
  };
  socket.on("close", stop);
  socket.on("error", stop);

  try {
    proc = (options.spawn ?? Bun.spawn)(argv, duplex
      ? { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...DUPLEX_WORKER_ENV, ...duplex.env } }
      : { stdin: "ignore", stdout: "pipe", stderr: "inherit", env: { ...process.env, [SESSION_BINDING_ENV]: "", [SESSION_2FA_ENV]: "0", [SESSION_SEEN_ENV]: "", [SESSION_SIGNED_IN_ENV]: "", [STEP_UP_ENV]: "0", ...stepUpEnv } });
    if (stopping || socket.destroyed) stop();

    if (duplex) {
      const sink = proc.stdin as import("bun").FileSink;
      let inputOpen = true;
      // The helper's EOF is what hangs its shell up, whoever ends the stream.
      endInput = () => {
        if (!inputOpen) return;
        inputOpen = false;
        try { void Promise.resolve(sink.end()).catch(() => {}); } catch {}
      };
      const write = (bytes: Buffer) => {
        if (!inputOpen) return;
        try {
          sink.write(bytes);
          const flushed = sink.flush();
          if (flushed instanceof Promise) {
            // A paused socket does not see its peer go, so a worker that never
            // reads cannot hold the stream open past this.
            socket.pause();
            const stalled = setTimeout(() => { stop(); socket.destroy(); }, STALLED_INPUT_MS);
            flushed.then(
              () => { clearTimeout(stalled); socket.resume(); },
              () => { clearTimeout(stalled); endInput(); socket.resume(); },
            );
          }
        } catch {
          endInput();
        }
      };
      for (const bytes of duplex.pending) write(bytes);
      duplex.pending.length = 0;
      duplex.attach(write);
      socket.on("end", endInput);
    }

    const periodicCheck = duplex
      ? async () => Boolean(await adminSessionUser(duplex.sessionId, options))
      : recheckAuth;
    if (periodicCheck) {
      let checking = false;
      recheck = setInterval(async () => {
        if (stopping || checking) return;
        checking = true;
        try {
          // PHP can truncate a session file before rewriting it, so one failed
          // read is not yet a sign-out; a second look a moment later is.
          if (await periodicCheck()) return;
          await Bun.sleep(options.sessionConfirmMs ?? SESSION_CONFIRM_MS);
          if (stopping || await periodicCheck()) return;
        } finally {
          checking = false;
        }
        stop();
        if (!socket.destroyed) socket.end();
      }, options.sessionRecheckMs ?? SESSION_RECHECK_MS);
    }

    if (typeof proc.stdout !== "object" || proc.stdout === null) {
      throw new Error("streaming action did not provide stdout");
    }
    const reader = proc.stdout.getReader();
    if (duplex) {
      // Something the site started can hold the pipe open after the worker
      // has gone; the stream ends with the worker, not with that.
      void proc.exited.then(() => setTimeout(() => { void reader.cancel().catch(() => {}); }, OUTPUT_AFTER_EXIT_MS));
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done || socket.destroyed) break;
      if (!socket.write(Buffer.from(value))) {
        await new Promise<void>((resolve, reject) => {
          const cleanupBackpressure = () => {
            socket.off("drain", onDrain);
            socket.off("close", onClose);
            socket.off("error", onError);
          };
          const onDrain = () => {
            cleanupBackpressure();
            resolve();
          };
          const onClose = () => {
            cleanupBackpressure();
            resolve();
          };
          const onError = (error: Error) => {
            cleanupBackpressure();
            reject(error);
          };
          socket.once("drain", onDrain);
          socket.once("close", onClose);
          socket.once("error", onError);
          if (socket.destroyed) onClose();
        });
        if (socket.destroyed) break;
      }
    }
    if (recheck) clearInterval(recheck);
    recheck = null;
    if (!socket.destroyed) socket.end();
    else stop();
  } catch (error) {
    stop();
    if (!socket.destroyed) {
      socket.end(JSON.stringify({
        ok: false,
        error: errorMessage(error),
      }) + "\n");
    }
  }
}

/**
 * Creates a socket server for authentication, live panel information, and
 * privileged action requests. Each connection sends one line containing either
 * a session ID or a JSON request, receives one or more JSON replies, and closes.
 */
export function createAuthActionServer(options: AuthActionOptions = {}): net.Server {
  // Direct path listeners are test-only; socket activation is the production
  // path and always requests the executable-bound peer check.
  const enforcePeer = options.enforcePeer ?? Boolean(process.env.LISTEN_FDS);
  return net.createServer((socket) => {
    if (enforcePeer && !trustedManagerPeer(socket)) {
      // Bun's net implementation may keep an accepted socket alive after an
      // early `end()` when no data listener was attached. Explicitly destroy
      // after the bounded failure reply so rejected peers cannot hold gateway
      // connections open until the idle timeout.
      socket.end(JSON.stringify({ ok: false, error: "untrusted peer" }) + "\n", () => socket.destroy());
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let closed = false;
    // Set once a duplex stream has been accepted: every later byte from the
    // manager is the worker's stdin, copied and never read here.
    let forward: ((bytes: Buffer) => void) | null = null;

    let timeout: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      if (!closed) {
        closed = true;
        socket.end(invalidReply());
      }
    }, 10_000);

    const cleanup = () => {
      if (timeout !== undefined) {
        clearTimeout(timeout);
        timeout = undefined;
      }
    };

    socket.on("data", async (chunk: Buffer) => {
      if (forward) {
        forward(chunk);
        return;
      }
      if (closed) return;
      if (total + chunk.byteLength > MAX_GATEWAY_INPUT_BYTES) {
        closed = true;
        cleanup();
        socket.end(invalidReply());
        return;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
      if (chunk.includes(10)) {
        closed = true;
        cleanup();
        const received = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
        const lineEnd = received.indexOf(10) + 1;
        const trailing = received.subarray(lineEnd);
        const request = parseGatewayRequest(received.subarray(0, lineEnd).toString("utf8"));
        if (!request) {
          socket.end(invalidReply());
          return;
        }

        // Root's lock on an addon holds its `lock` verbs to the safer direction on
        // every path the web has: an "on" verb passes only when it switches
        // everything it names on, and a "newer" verb only reaches its action,
        // which knows the version running now and refuses anything else.
        const refuseLocked = (addon: string, verb: string, input?: string): boolean => {
          if (!verbLocked(addon, verb, options.locks?.file, options.locks?.rootUid)) return false;
          const direction = lockDirection(addon, verb);
          if (direction === "newer" || (direction === "on" && switchesOnOnly(input))) return false;
          socket.end(JSON.stringify({ ok: false, error: lockRefusal(addon) }) + "\n");
          return true;
        };

        // Step-up holds what a `stepUp` verb's rule calls switching off to a
        // panel session that passed a fresh second factor in the last five
        // minutes, on every path the web has. A lock is asked first and wins.
        // Null when it refused; otherwise what the worker is told.
        const stepUpGate = async (addon: string, verb: string, args: string[], input: string | undefined, sessionId: string | undefined): Promise<Record<string, string> | null> => {
          // Without SMTP Relay, account emails would leave another way than the one that was tested.
          const weak = addon === "manager" && verb === "disable" && namedAddons(args).includes("smtp") && carriesServerMail(options.smtp)
            ? "yes" : weakens(addon, verb, args, input);
          if (weak === "no") return {};
          // Disabling a locked addon is the lock's to refuse, before any prompt.
          const locked = addon === "manager" && verb === "disable"
            ? namedAddons(args).find((name) => isLockable(name) && addonLocked(name, options.locks?.file, options.locks?.rootUid)) : undefined;
          if (locked) {
            socket.end(JSON.stringify({ ok: false, error: lockRefusal(locked) }) + "\n");
            return null;
          }
          const wording = stepUpWording(addon, verb);
          let verdict: StepUpRefusal | null;
          if (sessionId === undefined) {
            verdict = { error: `${wording.subject} needs the panel session that asks for it.` };
          } else {
            const account = await adminSessionUser(sessionId, options);
            verdict = account
              ? await stepUpRefusalAsync(account.user, { binding: account.env[SESSION_BINDING_ENV]!, signedIn: sessionSignedIn(account.env) },
                rootCommandFor(addon, verb, args, input), options.stepUpPaths, undefined, wording)
              : { error: "the panel session is not an active administrator's" };
          }
          if (weak === "action") return { [STEP_UP_ENV]: verdict ? JSON.stringify(verdict) : "1" };
          if (!verdict) return {};
          socket.end(JSON.stringify({ ok: false, ...verdict }) + "\n");
          return null;
        };

        // Delegated-access gate for `delegated-read` and `delegated-write`
        // verbs on both one-shot and streaming paths. Checks the live panel
        // session and root-owned manager/access.json itself, rejects spoofed
        // caller flags, and binds non-admins with `--as-user` and `--access-level`.
        const delegatedGate = async (
          addon: string,
          required: "read" | "write",
          args: string[],
          sessionId: string,
        ): Promise<{ args: string[]; recheck: (() => Promise<boolean>) | null } | null> => {
          if (args.some((arg) => arg.startsWith("--as-user") || arg.startsWith("--access-level"))) {
            socket.end(JSON.stringify({ ok: false, error: "invalid arguments" }) + "\n");
            return null;
          }
          if (sessionId.length > 128 || !SESSION_ID_RE.test(sessionId)) {
            socket.end(JSON.stringify({ ok: false, error: "the panel session is not valid" }) + "\n");
            return null;
          }
          const session = await checkSession(sessionId, options);
          if (!session) {
            socket.end(JSON.stringify({ ok: false, error: "the panel session is not valid" }) + "\n");
            return null;
          }
          if (session.roles.includes("ROLE_ADMIN")) {
            const previewArgs = args.filter((arg) => arg.startsWith("--preview-user"));
            if (previewArgs.length > 0) {
              if (required !== "read" || previewArgs.length > 1) {
                socket.end(JSON.stringify({ ok: false, error: "invalid arguments" }) + "\n");
                return null;
              }
              const target = previewArgs[0]!.startsWith("--preview-user=") ? previewArgs[0]!.slice("--preview-user=".length) : "";
              if (!PANEL_USER_NAME_RE.test(target)) {
                socket.end(JSON.stringify({ ok: false, error: "invalid arguments" }) + "\n");
                return null;
              }
            }
            return { args, recheck: null };
          }
          if (args.some((arg) => arg.startsWith("--preview-user"))) {
            socket.end(JSON.stringify({ ok: false, error: "invalid arguments" }) + "\n");
            return null;
          }
          if (!isDelegatableAddon(addon)) {
            socket.end(JSON.stringify({ ok: false, error: "access denied" }) + "\n");
            return null;
          }
          const checkGrant = (activeSession: ParsedPanelSession): { allowed: boolean; level: "off" | "read" | "write" } => {
            if (activeSession.roles.includes("ROLE_ADMIN")) return { allowed: true, level: "write" };
            const state = readAccessPolicy(options.access?.file, options.access?.rootUid);
            const eff = effectiveAddonAccess(state, primaryDelegatedRole(activeSession.roles), activeSession.user, addon);
            return { allowed: levelSatisfies(eff.level, required), level: eff.level };
          };
          const grant = checkGrant(session);
          if (!grant.allowed) {
            socket.end(JSON.stringify({ ok: false, error: "access denied" }) + "\n");
            return null;
          }
          // A stream opened with Site Write ends once the grant drops to Read.
          const granted = grant.level === "write" ? "write" : "read";
          return {
            args: [...args, `--as-user=${session.user}`, `--access-level=${grant.level}`],
            recheck: async () => {
              const latest = await checkSession(sessionId, options);
              const current = latest && checkGrant(latest);
              return Boolean(current && current.allowed && levelSatisfies(current.level, granted));
            },
          };
        };

        if (request.kind === "auth") {
          const reply = await authReplyForSessionId(request.sessionId, options).catch(() => invalidReply());
          socket.end(reply);
          return;
        }

        if (request.kind === "panel-info") {
          try {
            const fetchInfo = options.getPanelInfo ?? getLivePanelInfo;
            const info = fetchInfo(options.panelDb);
            socket.end(JSON.stringify({ ok: true, data: info }) + "\n");
          } catch (error) {
            console.error("[gateway] panel-info failed:", error);
            socket.end(
              JSON.stringify({
                ok: false,
                error: "failed to retrieve panel information",
              }) + "\n",
            );
          }
          return;
        }

        const endError = (error: string): void => {
          socket.end(JSON.stringify({ ok: false, error }) + "\n");
        };

        if (request.kind === "action") {
          // "manager" is not an addon; it is this project's own provisioning,
          // reached through the same gateway because enabling an addon and
          // replacing the binary are root work requested from an unprivileged
          // web process.
          if (!isGatewayAddon(request.addon)) return endError("unknown addon");
          // A duplex verb is only ever a stream: this path checks no session
          // and would hand the worker the manager's own arguments and stdin.
          const declared = webVerb(request.addon, request.verb);
          if (!declared || declared.stream === "duplex") return endError("invalid verb");
          if (refuseLocked(request.addon, request.verb, request.input)) return;

          // An own-account or delegated verb is told whose account by the
          // session it was sent with, which this checks itself, never by the
          // manager. A step-up verb's session is checked for its step-up.
          const ownAccount = declared.web === "own-account";
          const delegated = isDelegatedAccess(declared.web);
          const requiresSession = ownAccount || delegated;
          if (requiresSession ? request.sessionId === undefined : request.sessionId !== undefined && declared.stepUp === undefined) {
            return endError(requiresSession ? "a panel session is required" : "invalid verb");
          }
          let args = request.args ?? [];
          const stepUpEnv = await stepUpGate(request.addon, request.verb, args, request.input, request.sessionId);
          if (!stepUpEnv) return;
          if (delegated) {
            const required = declared.web === "delegated-write" ? "write" : "read";
            const checked = await delegatedGate(request.addon, required, args, request.sessionId!);
            if (!checked) return;
            args = checked.args;
          }
          // The gateway's own environment never carries a session's answer.
          let env: Record<string, string | undefined> = { ...process.env, [SESSION_BINDING_ENV]: "", [SESSION_2FA_ENV]: "0", [SESSION_SEEN_ENV]: "", [SESSION_SIGNED_IN_ENV]: "", [STEP_UP_ENV]: "0", ...stepUpEnv };
          if (ownAccount) {
            if (args.some((arg) => arg.startsWith("--panel-user"))) return endError("invalid arguments");
            const account = await sessionUser(request.sessionId!, options);
            if (!account) return endError("the panel session is not valid");
            args = [...args, `--panel-user=${account.user}`];
            env = { ...env, ...account.env };
          }

          const actionTimeout = typeof request.timeoutMs === "number" && Number.isFinite(request.timeoutMs)
            ? Math.min(MAX_GATEWAY_TIMEOUT_MS, Math.max(MIN_GATEWAY_TIMEOUT_MS, Math.trunc(request.timeoutMs)))
            : DEFAULT_GATEWAY_TIMEOUT_MS;
          timeout = setTimeout(() => {
            try { endError("action execution timed out"); } catch { /* already closed */ }
          }, actionTimeout + 2_000);

          try {
            const stdin = request.input !== undefined ? new Blob([request.input]) : "ignore";
            const proc = (options.spawn ?? Bun.spawn)(
              [CLI_BIN, "action", request.addon, request.verb, ...args],
              { stdin, stdout: "pipe", stderr: "pipe", env, timeout: actionTimeout, maxBuffer: 16 * 1024 * 1024 },
            );

            const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
            cleanup();
            // An action's own account of what went wrong, kept even when it answered in JSON.
            const said = stderr.trim();
            if (said) stdio.err(said.slice(-8192).split("\n").map((line) => line.startsWith("[") ? `${line}\n` : `[${request.addon} ${request.verb}] ${line}\n`).join(""));

            const trimmed = stdout.trim();
            if (trimmed.startsWith("{")) {
              socket.end(trimmed + "\n");
              // After the answer, so counting can neither slow nor fail the action.
              if (exitCode === 0) setImmediate(() => void countAction(request.addon, request.verb));
            } else {
              endError(stderr.trim() || (exitCode !== 0 ? `action process exited with code ${exitCode}` : "action returned non-json output"));
            }
          } catch (err) {
            cleanup();
            endError(errorMessage(err));
          }
        }

        if (request.kind === "stream-action") {
          if (!isGatewayAddon(request.addon)) return endError("unknown addon");
          const declared = webVerb(request.addon, request.verb);
          if (!declared?.stream) return endError("invalid verb");
          if (refuseLocked(request.addon, request.verb)) return;
          const duplex = declared.stream === "duplex";
          const delegated = isDelegatedAccess(declared.web);
          const requiresSession = duplex || delegated;
          if (requiresSession ? request.sessionId === undefined : request.sessionId !== undefined && declared.stepUp === undefined) {
            return endError(requiresSession ? "a panel session is required" : "invalid verb");
          }
          cleanup();
          if (!duplex) {
            let args = request.args ?? [];
            const stepUpEnv = await stepUpGate(request.addon, request.verb, args, undefined, request.sessionId);
            if (!stepUpEnv) return;
            let recheck: (() => Promise<boolean>) | null = null;
            if (delegated) {
              const required = declared.web === "delegated-write" ? "write" : "read";
              const checked = await delegatedGate(request.addon, required, args, request.sessionId!);
              if (!checked) return;
              args = checked.args;
              recheck = checked.recheck;
            }
            await runStreamAction(socket, [CLI_BIN, "action", request.addon, request.verb, ...args], options, null, stepUpEnv, recheck);
            return;
          }
          const pending: Buffer[] = trailing.byteLength > 0 ? [trailing] : [];
          let held = trailing.byteLength;
          forward = (bytes) => {
            held += bytes.byteLength;
            if (held > MAX_GATEWAY_INPUT_BYTES) socket.destroy();
            else pending.push(bytes);
          };
          const args = request.args ?? [];
          if (args.some((arg) => arg.startsWith("--panel-user"))) return endError("invalid arguments");
          const account = await adminSessionUser(request.sessionId!, options);
          if (!account) return endError("the panel session is not an active administrator's");
          await runStreamAction(
            socket,
            [CLI_BIN, "action", request.addon, request.verb, ...args, `--panel-user=${account.user}`],
            options,
            {
              sessionId: request.sessionId!,
              env: request.ticket ? { ...account.env, [TICKET_ENV]: request.ticket } : account.env,
              pending,
              attach: (write) => { forward = write; },
            },
          );
          return;
        }
      }
    });

    socket.on("error", () => {
      cleanup();
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
  });
}

/** systemd passes the listening socket as FD 3 (LISTEN_FDS=1). */
export async function runAuthActionDaemon(options: AuthActionOptions = {}): Promise<void> {
  const server = createAuthActionServer({ ...options, enforcePeer: true });

  return new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.on("close", resolve);

    const stop = () => {
      stopWatches();
      server.close();
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);

    if (options.listenPath) {
      server.listen(options.listenPath);
    } else {
      server.listen({ fd: 3 });
    }
    const stopWatches = startWatches(options.watches);
  });
}

async function readBoundedStdin(): Promise<Uint8Array | null> {
  try {
    const reader = Bun.stdin.stream().getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<IteratorResult<Uint8Array>>((resolve) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        void reader.cancel();
        resolve({ done: true, value: undefined as never });
      }, AUTH_STDIN_TIMEOUT_MS);
    });
    try {
      while (true) {
        const next = await Promise.race([reader.read(), timeout]);
        if (timedOut) return null;
        if (next.done) break;
        const chunk = next.value;
        if (!(chunk instanceof Uint8Array) || total + chunk.byteLength > MAX_AUTH_INPUT_BYTES) {
          await reader.cancel();
          return null;
        }
        chunks.push(chunk);
        total += chunk.byteLength;
        if (chunk.includes(10)) break;
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      reader.releaseLock();
    }
  } catch {
    return null;
  }
}

export async function runAuthActionStdin(argv: string[] = [], options: AuthActionOptions = {}): Promise<number> {
  requireRoot("auth");
  if (argv.length !== 0) {
    stdio.out(invalidReply());
    return 1;
  }
  if (process.env.LISTEN_FDS || options.listenPath) {
    await runAuthActionDaemon(options);
    return 0;
  }
  const input = await readBoundedStdin();
  stdio.out(await runAuthAction(input ?? new Uint8Array(), options));
  return 0;
}
