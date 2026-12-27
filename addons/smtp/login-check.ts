import { errorMessage } from "../../lib/errors";
import type { SmtpRelay } from "./config";

const LOGIN_TIMEOUT_MS = 10_000;
const MAX_REPLY_BYTES = 16 * 1024;

export interface LoginCheckOptions {
  timeoutMs?: number;
  /** When to give up on every check, however many wait their turn. */
  deadline?: number;
  /** The certificate authority to trust, for tests. */
  ca?: string;
}

interface Reply { code: number; text: string }
const said = ({ text }: Reply): string => text.replace(/[\x00-\x1f\x7f-\xff]+/g, " ").trim().slice(0, 200);

/** One SMTP conversation: a line out, a whole reply back. */
class Conversation {
  private buffer = "";
  private failure: Error | null = null;
  private wake: (() => void) | null = null;
  socket: Bun.Socket | null = null;

  read(chunk: Buffer): void { this.buffer += chunk.toString("latin1"); this.wake?.(); }
  fail(error: Error): void { this.failure ??= error; this.wake?.(); }

  async reply(): Promise<Reply> {
    for (;;) {
      const match = this.buffer.match(/^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\r?\n/);
      if (match) {
        this.buffer = this.buffer.slice(match[0].length);
        return { code: Number(match[1]), text: match[0] };
      }
      if (this.failure) throw this.failure;
      if (this.buffer.length > MAX_REPLY_BYTES) throw new Error("it does not answer as an SMTP server");
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = null;
    }
  }

  async send(line: string, expected: number, what: string): Promise<Reply> {
    this.socket!.write(`${line}\r\n`);
    const reply = await this.reply();
    if (reply.code !== expected) throw new Error(`${what}: ${said(reply)}`);
    return reply;
  }
}

const listen = (conversation: Conversation) => ({
  data(_: Bun.Socket, chunk: Buffer) { conversation.read(chunk); },
  error(_: Bun.Socket, error: Error) { conversation.fail(error); },
  close() { conversation.fail(new Error("it closed the connection")); },
});

/**
 * Signs in to an SMTP account the way Postfix will, over STARTTLS with a
 * certificate valid for the hostname, and sends nothing. Throws what is wrong.
 * `node:net` cannot look a hostname up in the trimmed binary; `Bun.connect` can.
 */
export async function checkSmtpLogin(relay: SmtpRelay, options: LoginCheckOptions = {}): Promise<void> {
  const timeoutMs = Math.min(options.timeoutMs ?? LOGIN_TIMEOUT_MS, (options.deadline ?? Infinity) - Date.now());
  if (timeoutMs <= 0) throw new Error(`${relay.host}:${relay.port}: there was no time left; import the site again`);
  const open: Bun.Socket[] = [];
  let over = false;
  let signedIn = false;
  const keep = (socket: Bun.Socket): Bun.Socket => {
    if (over) socket.terminate();
    open.push(socket);
    return socket;
  };
  const session = async (): Promise<void> => {
    const plain = new Conversation();
    plain.socket = keep(await Bun.connect({ hostname: relay.host, port: relay.port, socket: listen(plain) }));
    const greeting = await plain.reply();
    if (greeting.code !== 220) throw new Error(`it refused the connection: ${said(greeting)}`);
    await plain.send("EHLO localhost", 250, "it refused EHLO");
    await plain.send("STARTTLS", 220, "it does not offer STARTTLS");
    const tls = new Conversation();
    await new Promise<void>((resolve, reject) => {
      const [, secure] = plain.socket!.upgradeTLS({
        tls: { serverName: relay.host, rejectUnauthorized: true, ...(options.ca ? { ca: options.ca } : {}) },
        socket: {
          ...listen(tls),
          close() { reject(new Error("it closed the connection")); tls.fail(new Error("it closed the connection")); },
          handshake(_, trusted, problem) {
            if (trusted && !problem) resolve();
            else reject(new Error(`its certificate is not valid for this name${problem ? `: ${problem.message}` : ""}`));
          },
        },
      });
      tls.socket = keep(secure);
    });
    const { text } = await tls.send("EHLO localhost", 250, "it refused EHLO");
    const base64 = (value: string) => Buffer.from(value).toString("base64");
    if (/\bAUTH\b.*\bPLAIN\b/i.test(text) || !/\bAUTH\b.*\bLOGIN\b/i.test(text)) {
      await tls.send(`AUTH PLAIN ${base64(`\0${relay.username}\0${relay.password}`)}`, 235, "it refused the login");
    } else {
      await tls.send("AUTH LOGIN", 334, "it refused the login");
      await tls.send(base64(relay.username), 334, "it refused the login");
      await tls.send(base64(relay.password), 235, "it refused the login");
    }
    tls.socket!.write("QUIT\r\n");
  };
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error("it did not answer in time")), timeoutMs);
  try {
    await Promise.race([session(), late]);
    signedIn = true;
  } catch (error) {
    throw new Error(`${relay.host}:${relay.port}: ${errorMessage(error)}`);
  } finally {
    over = true;
    clearTimeout(timer);
    // After a failure the server may never close its side, which `end` would wait for.
    for (const socket of open) if (signedIn) socket.end(); else socket.terminate();
  }
}
