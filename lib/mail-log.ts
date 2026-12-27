import type { CommandResult } from "./command";

export interface MailVerdict {
  /** What Postfix's newest attempt did, or `queued` when it has not tried yet. */
  state: "sent" | "deferred" | "bounced" | "queued";
  /** The other server's words. */
  detail: string;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Postfix's verdict on the message with this Message-ID, from the mail log since `since` (Unix milliseconds). */
export function mailVerdict(
  run: (command: string, args: string[]) => CommandResult, messageId: string, since: number, pick: "first" | "newest" = "newest",
): MailVerdict {
  const log = run("journalctl", ["--since", `@${Math.floor(since / 1000) - 1}`, "--no-pager", "-q", "-o", "short", "SYSLOG_FACILITY=2"]);
  const lines = log.ok ? log.stdout.split("\n") : [];
  const tagged = new RegExp(`: ([0-9A-Za-z]+): message-id=<${escaped(messageId)}>`);
  const queueId = lines.map((line) => line.match(tagged)?.[1]).find(Boolean);
  if (!queueId) return { state: "queued", detail: "" };
  const status = new RegExp(`: ${queueId}: to=<[^>]*>.*, status=(sent|deferred|bounced|expired) \\((.*)\\)\\s*$`);
  const found = lines.map((line) => line.match(status)).filter((match) => match !== null).at(pick === "first" ? 0 : -1);
  if (!found) return { state: "queued", detail: "" };
  return { state: found[1] === "expired" ? "bounced" : found[1] as MailVerdict["state"], detail: found[2]! };
}

/** Its first attempt's verdict, waiting for it at most `waitMs`. */
export function awaitMailVerdict(
  run: (command: string, args: string[]) => CommandResult, messageId: string, since: number, waitMs: number,
): MailVerdict {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const verdict = mailVerdict(run, messageId, since, "first");
    if (verdict.state !== "queued" || Date.now() >= deadline) return verdict;
    Bun.sleepSync(500);
  }
}
