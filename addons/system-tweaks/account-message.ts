// Writes an account email. Every name, address and browser in it is text
// somebody else chose, so each header takes one clean line and HTML is escaped.
// The look is in docs/decisions/system-tweaks.md#the-email.
import { timeInZone } from "../../lib/timezone";
import type { Fact, Recipient, Way, Words } from "./account-changes";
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
  page: ["#ffffff", "#14171d"], ink: ["#212529", "#f1f3f5"], muted: ["#656d75", "#a3a6ab"], warn: ["#936319", "#e5bc76"], box: ["#f5f7f9", "#1e222a"], rule: ["#e3e7eb", "#2c323b"],
} as const;
type Colour = keyof typeof COLOURS;

const FONT = "font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; font-size: 15px; line-height: 23px; word-break: break-word";
const STYLE = `
body { margin: 0; padding: 0; }
a { color: inherit !important; text-decoration: none !important; }
@media (min-width: 600px) { .page { padding: 52px 24px 60px !important; } }
@media (max-width: 479px) { .long { display: block !important; width: auto !important; padding-top: 2px !important; text-align: left !important; } }
@media (prefers-color-scheme: dark) {
  .light { display: none !important; }
  .dark { display: inline-block !important; }
${Object.entries(COLOURS).map(([name, [, dark]]) => `  .${name} { color: ${dark} !important; } .on-${name} { background-color: ${dark} !important; } .by-${name} { border-color: ${dark} !important; }`).join("\n")}
}
`;

/** Escaped, and with an unseen mark that keeps mail programs from making links of addresses and names. */
const words = (text: string) => esc(text).replace(/(?<=\S)[.@](?=\S)/g, "&zwnj;$&");
const line = (html: string, colour: Colour = "ink", more = "") => `<tr><td class="${colour}" style="${FONT}; color: ${COLOURS[colour][0]};${more}">${html}</td></tr>`;
const small = (html: string) => `<span style="font-size: 13px; line-height: 20px">${html}</span>`;
const gap = (height: number) => `<tr><td height="${height}" style="height: ${height}px; font-size: 1px; line-height: ${height}px">&nbsp;</td></tr>`;
const table = (rows: string, attributes = "") => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"${attributes}>${rows}</table>`;

const image = (name: string, { width, height }: MailImage, alt: string, kind: string, style: string) =>
  `<img class="${kind}" src="cid:${name}@account-mail" width="${width}" height="${height}" alt="${esc(alt)}" style="${style}; width: ${width}px; height: ${height}px; border: 0; vertical-align: middle">`;

/** More does not fit beside the logo on a phone. */
const LONG_NAME = 22;

/** The panel's name stands beside the logo, or in its place. */
function masthead(logos: MailLogos | null, panel: string): string {
  const inset = logos?.inset ?? 0;
  const logo = !logos ? `<b>${words(panel)}</b>` : `${image("logo", logos.light, logos.alt || panel, logos.dark ? "light" : "", "display: inline-block")}${
    // Word, which draws Outlook's emails, would show both.
    logos.dark ? `<!--[if !mso]><!-->${image("logo-dark", logos.dark, logos.alt || panel, "dark", "display: none")}<!--<![endif]-->` : ""}`;
  const name = logos
    ? `<td class="muted${panel.length > LONG_NAME ? " long" : ""}" align="right" style="${FONT}; text-align: right; color: ${COLOURS.muted[0]}"><span style="padding-left: ${inset}px">${words(panel)}</span></td>` : "";
  const cell = `<td class="ink${name && panel.length > LONG_NAME ? " long" : ""}" style="${FONT}; color: ${COLOURS.ink[0]}">${logo}</td>`;
  return `<tr><td style="padding: 0 24px 0 ${24 - inset}px">${table(`<tr>${cell}${name}</tr>`)}</td></tr>`;
}

/** What changed in bold, and what is as before. */
function factsHtml(facts: Fact[]): string {
  const rows = facts.map(([state, text]) => state === "new" || state === "gone" ? line(`<b>${words(text)}</b>`, "ink", " padding: 3px 0") : line(words(text), "muted", " padding: 3px 0"));
  return `<tr><td class="on-box" bgcolor="${COLOURS.box[0]}" style="padding: 13px 20px; background-color: ${COLOURS.box[0]}; border-radius: 6px">${table(rows.join("\n"))}</td></tr>`;
}

/** The two versions side by side, and a row for each way to update. */
function releaseHtml({ from, to, ways }: NonNullable<Words["release"]>): string {
  const version = (label: string, text: string, colour: Colour, width: string) =>
    `<td${width} style="padding: 14px 20px">${table(`${line(small(label), "muted")}${line(text, colour, " font-size: 20px; line-height: 28px")}`)}</td>`;
  const versions = `<tr>${version("This server", words(from), "muted", ' width="38%"')}<td class="muted" width="24" style="${FONT}; font-size: 20px; color: ${COLOURS.muted[0]}">&rarr;</td>${version("New", `<b>${words(to)}</b>`, "ink", "")}</tr>`;
  const does = (way: Way) => "command" in way ? `<span style="font-family: Menlo, Consolas, monospace; font-size: 14px">${esc(way.command)}</span>`
    : esc(way.text).replace(esc(way.press), (press) => `<b>${press}</b>`);
  const rows = ways.map((way, index) => {
    const cell = (html: string, colour: Colour, more = "") => `<td class="${colour} by-rule" style="${FONT}; padding: 11px 0; vertical-align: top; color: ${COLOURS[colour][0]};${index ? ` border-top: 1px solid ${COLOURS.rule[0]};` : ""}${more}">${html}</td>`;
    return `<tr>${cell(esc(way.where), "muted", " padding-right: 24px; white-space: nowrap")}${cell(does(way), "ink", " width: 100%")}</tr>`;
  }).join("\n");
  return `<tr><td>${table(versions, ` class="on-box" bgcolor="${COLOURS.box[0]}" style="background-color: ${COLOURS.box[0]}; border-radius: 6px"`)}</td></tr>
${gap(18)}
<tr><td>${table(rows)}</td></tr>`;
}

function pageHtml(mail: { heading: string; about: string; facts: Fact[]; help: Words["help"]; release: Words["release"]; foot: string[] }, logos: MailLogos | null, panel: string): string {
  const { heading, about, facts, help, release, foot } = mail;
  const urgent = release?.urgent ? /^Urgent update/.exec(heading)?.[0] ?? "" : "";
  const body = [
    line(`<h1 style="margin: 0; font-size: 22px; line-height: 29px; font-weight: bold; letter-spacing: -0.3px">${urgent && `<span class="warn" style="color: ${COLOURS.warn[0]}">${urgent}</span>`}${words(heading.slice(urgent.length))}</h1>`),
    ...release ? [gap(18), releaseHtml(release)] : [...about ? [line(words(about), "muted", " padding-top: 4px")] : [], gap(18), factsHtml(facts)],
    ...help ? [gap(32), line(`<b>${esc(help.ask)}</b>`, "ink", " padding-bottom: 4px"), ...help.steps.map((step) => line(words(step))), ...help.aside ? [line(words(help.aside), "muted")] : []] : [],
    gap(32), ...foot.map((each) => line(small(words(each)), "muted")),
  ].join("\n");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<title>${esc(heading)}</title>
<style>${STYLE}</style></head>
<body class="on-page" style="margin: 0; background-color: #ffffff">
<div style="display: none; max-height: 0; overflow: hidden; mso-hide: all">${words(release ? `${release.from} → ${release.to}` : facts.map(([, text]) => text).join(", "))}</div>
<table role="presentation" class="on-page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background-color: #ffffff"><tr><td class="page" align="center" style="padding: 24px 0 36px">
<!--[if mso]><table role="presentation" width="528"><tr><td><![endif]-->
${table(`${masthead(logos, panel)}
${gap(20)}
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
  const about = plain(notice.about, 600);
  const heading = plain(notice.heading);
  const facts = notice.facts.map(([state, text]): Fact => [state, plain(text)]);
  const foot = [...notice.note ? [notice.note] : [], `${timeInZone(notice.at, to.timezone)} · These emails never have links.`];
  const { help, release } = notice;
  const text = [
    heading, ...about ? [about] : [], panel, "", ...release ? [`This server has ${release.from}. New: ${release.to}.`, "", ...release.ways.map((way) => `${way.where}: ${"command" in way ? way.command : way.text}`)] : [], ...facts.map(([state, fact]) => `${state === "new" || state === "gone" ? "*" : "-"} ${fact}`), "",
    ...help ? [help.ask, ...help.steps, ...help.aside ? [help.aside] : [], ""] : [], ...foot, "",
  ].join("\n");
  const html = textPart("text/html", pageHtml({ heading, about, facts, help, release, foot }, sender.logos, panel));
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
