// Writes an account email. Every name, address and browser in it is text
// somebody else chose, so each header takes one clean line and HTML is escaped.
// The look is in docs/decisions/system-tweaks.md#the-email.
import { timeInZone } from "../../lib/timezone";
import type { Fact, Recipient, Words } from "./account-changes";
import type { MailImage, MailLogos } from "./mail-logo";

export interface Sender {
  from: string;
  /** The panel's own name: its domain, else the server's. */
  panel: string;
  /** Null shows the panel's name instead. */
  logos: MailLogos | null;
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

export function subjectOf({ subject: [before, after] }: Pick<Words, "subject">, panel: string): string {
  return `${before} ${panel}${after ? ` ${after}` : ""}`;
}

// --- HTML ------------------------------------------------------------------

/** Each colour on a light ground, which goes inline, and on a dark one. */
const COLOURS = {
  page: ["#ffffff", "#14171d"], ink: ["#212529", "#f1f3f5"], muted: ["#656d75", "#a3a6ab"], changed: ["#1f6fd0", "#4b9bf0"], kept: ["#c3c9d0", "#4a515d"],
} as const;
type Colour = keyof typeof COLOURS;

const FONT = "font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; font-size: 15px; line-height: 23px; word-break: break-word";
const STYLE = `
body { margin: 0; padding: 0; }
a { color: inherit !important; text-decoration: none !important; }
@media (min-width: 600px) { .page { padding: 52px 24px 60px !important; } }
@media (prefers-color-scheme: dark) {
  .light { display: none !important; }
  .dark { display: inline-block !important; }
${Object.entries(COLOURS).map(([name, [, dark]]) => `  .${name} { color: ${dark} !important; } .on-${name} { background-color: ${dark} !important; } .by-${name} { border-color: ${dark} !important; }`).join("\n")}
}
`;

/** Escaped, and with an unseen mark that keeps mail programs from making links of addresses and names. */
const words = (text: string) => esc(text).replace(/(?<=\S)[.@](?=\S)/g, "&zwnj;$&");
const line = (html: string, colour: Colour = "ink", more = "") => `<tr><td class="${colour}" style="${FONT}; color: ${COLOURS[colour][0]};${more}">${html}</td></tr>`;
const gap = (height: number) => `<tr><td height="${height}" style="height: ${height}px; font-size: 1px; line-height: ${height}px">&nbsp;</td></tr>`;
const table = (rows: string, attributes = "") => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"${attributes}>${rows}</table>`;

const image = (name: string, { width, height }: MailImage, alt: string, kind: string, style: string) =>
  `<img class="${kind}" src="cid:${name}@account-mail" width="${width}" height="${height}" alt="${esc(alt)}" style="${style}; width: ${width}px; height: ${height}px; border: 0; vertical-align: middle">`;

function masthead(logos: MailLogos | null, panel: string, when: string): string {
  const [day, time = ""] = when.split(", ");
  const inset = logos?.inset ?? 0;
  const logo = !logos ? `<b>${words(panel)}</b>` : `${image("logo", logos.light, logos.alt || panel, logos.dark ? "light" : "", "display: inline-block")}${
    // Word, which draws Outlook's emails, would show both.
    logos.dark ? `<!--[if !mso]><!-->${image("logo-dark", logos.dark, logos.alt || panel, "dark", "display: none")}<!--<![endif]-->` : ""}`;
  return `<tr><td style="padding: 0 24px 0 ${24 - inset}px">${table(`<tr><td class="ink" valign="middle" style="${FONT}; color: ${COLOURS.ink[0]}">${logo}</td>
<td class="muted" align="right" valign="middle" style="${FONT}; padding-left: 12px; color: ${COLOURS.muted[0]}">${esc(day!)}${time && `, <span style="white-space: nowrap">${esc(time)}</span>`}</td></tr>`)}</td></tr>`;
}

/** One piece of the bar beside its words: blue for what changed, hollow for what is not there. */
function factHtml([state, text]: Fact, first: boolean): string {
  const changed = state === "new" || state === "gone";
  const colour = changed ? "changed" : "kept";
  const hollow = state === "gone" || state === "none";
  const piece = hollow
    ? `<td class="by-${colour}" width="2" style="width: 2px; border: 2px solid ${COLOURS[colour][0]}; font-size: 1px">&nbsp;</td>`
    : `<td class="on-${colour}" width="6" bgcolor="${COLOURS[colour][0]}" style="width: 6px; background-color: ${COLOURS[colour][0]}; font-size: 1px">&nbsp;</td>`;
  const ink = changed ? "ink" : "muted";
  return `${first ? "" : `<tr><td colspan="2" height="4" style="height: 4px; font-size: 1px; line-height: 4px">&nbsp;</td></tr>\n`}<tr>${piece}<td class="${ink}" style="${FONT}; padding: 4px 0 4px 14px; color: ${COLOURS[ink][0]}">${words(text)}</td></tr>`;
}

function pageHtml(mail: { heading: string; about: string; facts: Fact[]; help: Words["help"]; foot: string[] }, logos: MailLogos | null, panel: string, when: string): string {
  const { heading, about, facts, help, foot } = mail;
  const body = [
    line(`<h1 style="margin: 0; font-size: 22px; line-height: 29px; font-weight: bold; letter-spacing: -0.3px">${words(heading)}</h1>`),
    line(words(about), "muted", " padding-top: 4px"),
    gap(22), `<tr><td>${table(facts.map((fact, index) => factHtml(fact, index === 0)).join("\n"))}</td></tr>`,
    ...help ? [gap(32), line(`<b>${esc(help.ask)}</b>`, "ink", " padding-bottom: 4px"), ...help.steps.map((step) => line(words(step))), ...help.aside ? [line(words(help.aside), "muted")] : []] : [],
    gap(32), ...foot.map((each) => line(words(each), "muted")),
  ].join("\n");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<title>${esc(heading)}</title>
<style>${STYLE}</style></head>
<body class="on-page" style="margin: 0; background-color: #ffffff">
<div style="display: none; max-height: 0; overflow: hidden; mso-hide: all">${words(facts.map(([, text]) => text).join(", "))}</div>
<table role="presentation" class="on-page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background-color: #ffffff"><tr><td class="page" align="center" style="padding: 24px 0 36px">
<!--[if mso]><table role="presentation" width="528"><tr><td><![endif]-->
${table(`${masthead(logos, panel, when)}
${gap(36)}
<tr><td style="padding: 0 24px">${table(body)}</td></tr>`, ` style="max-width: 528px; text-align: left"`)}
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>
`;
}

// --- The message -----------------------------------------------------------

const base64 = (bytes: Buffer) => bytes.toString("base64").match(/.{1,76}/g)!;
const textPart = (type: string, body: string) => [`Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: base64", "", ...base64(Buffer.from(body))];
const imagePart = (name: string, { bytes }: MailImage) => [
  `Content-Type: image/png; name="${name}.png"`, "Content-Transfer-Encoding: base64", `Content-ID: <${name}@account-mail>`, `Content-Disposition: inline; filename="${name}.png"`, "", ...base64(bytes),
];
function multipart(kind: string, parts: string[][]): string[] {
  const boundary = `clp-${crypto.randomUUID()}`;
  return [`Content-Type: multipart/${kind}; ${kind === "related" ? 'type="text/html"; ' : ""}boundary="${boundary}"`, "", ...parts.flatMap((part) => [`--${boundary}`, ...part]), `--${boundary}--`, ""];
}

/** The whole message, ready for sendmail; `to` must have been checked as one address. */
export function accountMessage(notice: Words & { at: number }, to: Recipient, sender: Sender, messageId: string, now = Date.now()): string {
  const panel = plain(sender.panel, 253);
  const [before, after] = notice.about;
  const about = plain(`${before} ${panel}${after}`, 600);
  const heading = plain(notice.heading);
  const facts = notice.facts.map(([state, text]): Fact => [state, plain(text)]);
  const foot = [...notice.note ? [notice.note] : [], "These emails never have links."];
  const when = timeInZone(notice.at, to.timezone);
  const { help } = notice;
  const text = [
    heading, about, when, "", ...facts.map(([state, fact]) => `${state === "new" || state === "gone" ? "*" : "-"} ${fact}`), "",
    ...help ? [help.ask, ...help.steps, ...help.aside ? [help.aside] : [], ""] : [], ...foot, "",
  ].join("\n");
  const html = textPart("text/html", pageHtml({ heading, about, facts, help, foot }, sender.logos, panel, when));
  const { logos } = sender;
  return [
    `From: ${/^[A-Za-z0-9.-]+$/.test(panel) ? `"${panel}" ` : ""}<${sender.from}>`,
    `To: <${to.address}>`,
    `Subject: ${header(subjectOf(notice, panel))}`,
    `Date: ${new Date(now).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${messageId}>`,
    "Auto-Submitted: auto-generated",
    "X-Auto-Response-Suppress: All",
    "MIME-Version: 1.0",
    ...multipart("alternative", [
      textPart("text/plain", text),
      logos ? multipart("related", [html, imagePart("logo", logos.light), ...logos.dark ? [imagePart("logo-dark", logos.dark)] : []]) : html,
    ]),
  ].join("\n").replaceAll("\r\n", "\n");
}
