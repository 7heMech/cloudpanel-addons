// Writes an account email. Every name, address and browser in it is text
// somebody else chose, so each header takes one clean line and HTML is escaped.
import type { Notice, Recipient } from "./account-changes";

export interface Sender {
  from: string;
  /** The panel's own name: its domain, else the server's. */
  panel: string;
}

const MAX_TEXT = 300;
const esc = (text: string) => Bun.escapeHTML(text);

/** One line without control characters, invisible ones or ones that turn the text around. */
export function plain(text: string, max = MAX_TEXT): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]+/gu, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** RFC 2047, in words of at most 75 characters. */
function header(text: string): string {
  const line = plain(text, 200);
  if (/^[\x20-\x7e]*$/.test(line) && !line.includes("=?")) return line;
  const words: string[] = [""];
  for (const char of line) {
    if (Buffer.byteLength(words.at(-1)! + char) > 42) words.push("");
    words[words.length - 1] += char;
  }
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join("\r\n ");
}

export function when(at: number, timezone: string): string {
  const format = (timeZone: string) => new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeStyle: "short", timeZone }).format(at).replace(" at ", ", ");
  try { return `${format(timezone)} (${timezone.replaceAll("_", " ")})`; }
  catch { return `${format("UTC")} (UTC)`; }
}

export function subjectOf({ subject: [before, after] }: Pick<Notice, "subject">, panel: string): string {
  return `${before} ${panel}${after ? ` ${after}` : ""}`;
}

/** The whole message, ready for sendmail; `to` must have been checked as one address. */
export function accountMessage(notice: Omit<Notice, "to" | "title">, to: Recipient, sender: Sender, messageId: string, now = Date.now()): string {
  const panel = plain(sender.panel, 253);
  const heading = plain(notice.heading);
  const rows = [...notice.rows, ["When", when(notice.at, to.timezone)]].map(([label, value]) => [label!, plain(value!)] as const);
  const why = `${notice.why} ${panel}.`;
  const text = [heading, "", ...rows.map(([label, value]) => `${label}: ${value}`), "", ...notice.advice ? [notice.advice, ""] : [], why, ""].join("\n");
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<style>
body { margin: 0; background: #f9fafb; color: #212529; }
.box { background: #ffffff; border: 1px solid #e2e2e2; }
.line { border-top: 1px solid #e2e2e2; }
.muted { color: #6c757d; }
@media (prefers-color-scheme: dark) {
  body, .page { background: #0e1217 !important; color: #ffffff !important; }
  .box { background: #1c1f26 !important; border-color: #3a404b !important; }
  .line { border-color: #3a404b !important; }
  .muted { color: #9b9b9b !important; }
}
</style></head>
<body><table role="presentation" class="page" width="100%" cellpadding="0" cellspacing="0" style="font: 15px/1.5 'Helvetica Neue', 'Segoe UI', Helvetica, Arial, sans-serif"><tr><td align="center" style="padding: 28px 12px">
<table role="presentation" class="box" width="100%" cellpadding="0" cellspacing="0" style="max-width: 520px; border-radius: 6px; text-align: left"><tr><td style="padding: 24px">
<h1 style="margin: 0 0 18px; font-size: 21px; line-height: 1.3">${esc(heading)}</h1>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${rows.map(([label, value]) => `<tr><td class="line muted" width="110" valign="top" style="padding: 9px 12px 9px 0">${esc(label)}</td><td class="line" valign="top" style="padding: 9px 0; word-break: break-word">${esc(value)}</td></tr>`).join("\n")}
</table>${notice.advice ? `
<p class="line" style="margin: 0; padding-top: 16px">${esc(notice.advice)}</p>` : ""}
</td></tr></table>
<p class="muted" style="max-width: 520px; margin: 14px auto 0; font-size: 13px">${esc(why)}</p>
</td></tr></table></body></html>
`;
  const boundary = `clp-${crypto.randomUUID()}`;
  const part = (type: string, body: string) => [
    `--${boundary}`, `Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: base64", "",
    ...Buffer.from(body).toString("base64").match(/.{1,76}/g)!,
  ];
  return [
    `From: ${/^[A-Za-z0-9.-]+$/.test(panel) ? `"${panel}" ` : ""}<${sender.from}>`,
    `To: <${to.address}>`,
    `Subject: ${header(subjectOf(notice, panel))}`,
    `Date: ${new Date(now).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${messageId}>`,
    "Auto-Submitted: auto-generated",
    "X-Auto-Response-Suppress: All",
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    ...part("text/plain", text),
    ...part("text/html", html),
    `--${boundary}--`, "",
  ].join("\r\n").replaceAll("\r\n", "\n");
}
