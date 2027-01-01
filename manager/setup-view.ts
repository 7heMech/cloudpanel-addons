import { randomInt } from "node:crypto";
import { esc } from "../lib/app-http";
import { ROTATE_ICON } from "../lib/app-ui";
import { actionKey, enableKey, firstRunHasItems, NOT_CHECKED, pressingActions, viewerBadge, type ActionItem, type SetupContext, type SetupItem, type SetupView } from "./setup";
import { guideItems, hasOpenStep, openGuides, SETUP_GUIDES, type SetupGuide } from "./setup-guides";
import { isDelegatableAddon } from "../lib/delegated-addons";
import { commandsHtml } from "../lib/notices";
import { CLI_VERSION } from "../lib/version";

const endIcon = (path: string, cls = "") => `<svg class="setup-end${cls}" viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const CHECK = endIcon("M3 8.6l3.2 3.2L13 4.8", " is-check");
const OPENS = endIcon("M6 3l5 5-5 5");
const GO_UP = endIcon("M8 13V3.4M3.8 7.6L8 3.4l4.2 4.2");

export const WARN_ICON = '<svg viewBox="0 0 16 16"><path d="M8 1.5l7 12.5H1z" fill="var(--warn)"/><path d="M8 6v3.6" stroke="var(--panel)" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="11.6" r=".9" fill="var(--panel)"/></svg>';

const STATE_WORD = {
  done: "Done",
  todo: "Open",
  na: "Does not apply",
};

export interface InlineAction { url: string; body: Record<string, unknown>; label: string; doneMessage: string }

export const INLINE_ACTIONS: Record<string, InlineAction> = {
  "panel-cert": {
    url: "/addons/system-tweaks/api/panel-cert", body: { enabled: true },
    label: "Generate server certificate", doneMessage: "Generated a unique port 8443 certificate for this server.",
  },
  "real-ip": {
    url: "/addons/system-tweaks/api/real-ip", body: { enabled: true },
    label: "Block forged visitor IPs", doneMessage: "Restricted trusted visitor IP headers.",
  },
  phpmyadmin: {
    url: "/addons/system-tweaks/api/phpmyadmin", body: { enabled: true },
    label: "Lock down phpMyAdmin", doneMessage: "Locked down phpMyAdmin rules.",
  },
  "auto-ssl": {
    url: "/addons/panel-tweaks/api/tweaks", body: { autoSsl: true },
    label: "Enable automatic SSL", doneMessage: "New sites will request a Let's Encrypt certificate automatically.",
  },
};

/** Whether anything leads this administrator to Setup: something Action needed, or an open step in a guide they started. */
export function setupShows(view: SetupView): boolean {
  return !view.off && (pressingActions(view).length > 0 || openGuides(view).length > 0);
}

/** No i, l, o, 0 or 1, as in the browser's own. */
function randomLabel(): string {
  const letters = "abcdefghjkmnpqrstuvwxyz";
  const pick = (from: string) => from[randomInt(from.length)]!;
  return pick(letters) + Array.from({ length: 7 }, () => pick(`${letters}23456789`)).join("");
}

/**
 * A name in front of one of the connected domains, filled in while none is
 * saved, or a whole name as typed. Without a known domain, or with a saved name
 * outside them, it is one free field: DNS can also create a zone.
 */
function panelHostForm(ctx: SetupContext, guideId: string, suggest: boolean, skipBtn: string): string {
  const saved = ctx.dnsPanelHost ?? "";
  const zone = ctx.dnsZones.filter((each) => saved.endsWith(`.${each}`)).sort((a, b) => b.length - a.length)[0];
  const split = ctx.dnsZones.length > 0 && (!saved || zone !== undefined);
  const name = !split ? saved : zone ? saved.slice(0, -zone.length - 1) : suggest ? randomLabel() : "";
  // The kind of field and the saved name are in the id, so what was typed is kept only while both stand.
  const id = `setup-panel-host-${split ? "label" : "whole"}-${esc(guideId)}-${esc(saved)}`;
  const input = `<input class="setup-host-input" id="${id}" data-keep name="name" required aria-label="${split ? "Name" : "CloudPanel's domain"}" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="${split ? "k7m2p9x4" : "k7m2p9x4.example.com"}" value="${esc(name)}">`;
  const chosen = zone ?? (ctx.dnsZones.length === 1 ? ctx.dnsZones[0] : undefined);
  const zones = `<select class="setup-host-zone" id="${id}-zone" data-keep name="zone" aria-label="Domain" required><option value="" disabled hidden${chosen ? "" : " selected"}>Choose a domain</option>${ctx.dnsZones.map((each) => `<option value="${esc(each)}"${each === chosen ? " selected" : ""}>.${esc(each)}</option>`).join("")}<option value=".">As typed</option></select>`;
  return `<form class="setup-host-form" data-setup-host="${esc(saved)}" onsubmit="setupSavePanelHost(event)">
          ${split ? `<span class="setup-host-name">${input}<button class="setup-host-random" type="button" data-setup-random-host title="New random name" aria-label="New random name">${ROTATE_ICON}</button></span>${zones}` : input}
          <button class="btn${saved ? "" : " btn-primary"}" type="submit"${saved ? " hidden" : ""}>Save</button>${saved ? "" : skipBtn}
        </form>`;
}

function panelHostInline(step: SetupItem, ctx: SetupContext | undefined, guideId: string, skipBtn: string): string {
  if (!ctx) return `<div class="setup-controls"><a class="btn btn-primary" href="${esc(step.href)}">Open DNS</a>${skipBtn}</div>`;
  const ips = [ctx.serverIps.ipv4, ctx.serverIps.ipv6].filter(Boolean);
  if (!ctx.dnsConnected) {
    const ipCodes = ips.map((ip) => `<button class="btn setup-copy-chip" type="button" data-setup-copy="${esc(ip!)}" title="Copy ${esc(ip!)}"><code>${esc(ip!)}</code></button>`).join(" ");
    const ipHint = ips.length
      ? `<p class="setup-body-note">Point an A or AAAA record at ${ipCodes}, then enter its name under Custom Domain.</p>`
      : `<p class="setup-body-note">Point a hostname at this server, then enter it under Custom Domain.</p>`;
    return `${ipHint}
      <div class="setup-controls">
        <a class="btn btn-primary" href="/admin/settings" target="_blank" rel="noopener noreferrer">Open Custom Domain</a>
        <button class="text-btn" type="button" data-setup-jump="dns-connection">Or connect Cloudflare first</button>
        ${skipBtn}
      </div>`;
  }
  const adopt = !ctx.dnsPanelHost && ctx.customDomain
    ? `<div class="notice setup-adopt-note"><span>CloudPanel already uses <strong>${esc(ctx.customDomain.name)}</strong>.</span>
      <button class="btn" type="button" data-setup-adopt-host="${esc(ctx.customDomain.name)}">Manage in Cloudflare</button></div>`
    : "";
  const form = panelHostForm(ctx, guideId, !adopt, skipBtn);
  if (!ctx.dnsPanelHost) return adopt + form;
  return ctx.dnsAutomatic
    ? `${form}
      <div class="setup-controls"><button class="btn btn-primary" type="button" data-setup-copy-open="${esc(ctx.dnsPanelHost)}" data-setup-open-url="/admin/settings">Copy &amp; open Custom Domain</button><button class="text-btn" type="button" data-setup-refresh>Check again</button>${skipBtn}</div>`
    : `${form}
      <p class="setup-body-note">Turn on Automatic DNS records, then enter the name under <a href="/admin/settings" target="_blank" rel="noopener noreferrer" data-setup-copy="${esc(ctx.dnsPanelHost)}">Custom Domain</a>.</p>
      <div class="setup-controls"><a class="btn btn-primary" href="/addons/dns/#dns-mode">Open Automatic DNS records</a>${skipBtn}</div>`;
}

/** To the addon's row on the Addons page, which says what enabling changes and asks. */
const enableLink = (id: string, addon: { name: string; title: string }): string =>
  `<a class="btn btn-primary" href="${esc(returnHref(`/addons/#addon-${addon.name}`, enableKey(id)))}" aria-label="Enable in Addons: ${esc(addon.title)}">Enable in Addons</a>`;

function stepControlsHtml(step: SetupItem, ctx: SetupContext | undefined, guideId: string, skipBtn: string): string {
  const openLabel = esc(step.linkLabel ?? `Open ${step.addon?.title ?? step.title}`);
  if (step.state === "done") {
    if (step.id === "panel-hostname" && ctx?.proxyHost && !ctx.customDomain) {
      const targetHref = ctx.dnsConnected ? step.href : "/admin/settings";
      const targetLabel = ctx.dnsConnected ? "Open DNS settings" : "Open Custom Domain";
      const external = targetHref.startsWith("/admin/") ? ' target="_blank" rel="noopener noreferrer"' : "";
      return `<p class="setup-body-note hint">Your proxy or tunnel serves CloudPanel at <code>https://${esc(ctx.proxyHost)}</code>, so it needs no Custom Domain.</p>
        <div class="setup-controls"><a class="btn" href="${esc(targetHref)}"${external}>${esc(targetLabel)}</a></div>`;
    }
    const external = step.href.startsWith("/admin/") ? ' target="_blank" rel="noopener noreferrer"' : "";
    return `<div class="setup-controls"><a class="btn" href="${esc(step.href)}"${external}>${openLabel}</a></div>`;
  }
  if (step.state === "na") {
    return `<div class="setup-controls"><a class="btn" href="${esc(step.href)}">${openLabel}</a></div>`;
  }
  if (step.addon && !step.addon.enabled) {
    const manual = step.id === "panel-hostname"
      ? `<a class="text-btn" href="/admin/settings" target="_blank" rel="noopener noreferrer">Open Custom Domain</a>`
      : "";
    return `<div class="setup-controls">
      ${enableLink(step.id, step.addon)}
      ${manual}
      ${skipBtn}
    </div>`;
  }
  if (step.id === "panel-hostname") return panelHostInline(step, ctx, guideId, skipBtn);
  const inline = INLINE_ACTIONS[step.id];
  if (inline) {
    return `<div class="setup-controls">
      <button class="btn btn-primary" type="button" data-setup-inline-url="${esc(inline.url)}" data-setup-inline-body="${esc(JSON.stringify(inline.body))}" data-setup-inline-done="${esc(inline.doneMessage)}">${esc(inline.label)}</button>
      <a class="text-btn" href="${esc(step.href)}">${openLabel}</a>
      ${skipBtn}
    </div>`;
  }
  if (step.id === "passkeys") {
    const domain = ctx?.customDomain?.issued ? ctx.customDomain.name : (ctx?.proxyHost ?? "");
    return `<div class="setup-passkey-live" data-setup-passkey-live data-custom-domain="${esc(domain)}">
      <div class="notice setup-origin-notice" data-setup-origin-warn hidden></div>
      <div class="setup-controls">
        <a class="btn btn-primary" data-setup-passkey-link href="${esc(step.href)}">Open Account → Security</a>
        ${skipBtn}
      </div>
    </div>`;
  }
  const external = step.href.startsWith("/admin/") ? ' target="_blank" rel="noopener noreferrer"' : "";
  return `<div class="setup-controls">
    <a class="btn btn-primary" href="${esc(step.href)}"${external} aria-label="${openLabel}: ${esc(step.title)}">${openLabel}</a>
    ${skipBtn}
  </div>`;
}

function stepRowHtml(
  step: SetupItem,
  guideId: string,
  isOpen: boolean,
  allStepsById: Map<string, SetupItem>,
  ctx: SetupContext | undefined,
): string {
  const cls = `setup-step is-${step.state}${isOpen ? " is-open" : ""}`;

  if (step.state === "blocked") {
    const reqs = step.blockedBy ?? [];
    const targetId = reqs[0]?.id ?? "";
    const targetStep = allStepsById.get(targetId);
    const needsText = reqs.length ? `Needs ${reqs.map((req) => req.title).join(" and ")}` : step.reason;
    const targetTitle = targetStep?.title ?? reqs[0]?.title ?? "prerequisite";
    // Browser-origin fallback when Passkeys is blocked server-side but the
    // browser is already on a valid standard-port HTTPS proxy origin.
    const passkeyFallback = step.id === "passkeys"
      ? `<div class="setup-row" data-setup-passkey-head hidden>
          <span class="setup-title"><span class="sr-only">Open: </span>${esc(step.title)}</span>
          <span class="setup-note">Available on this origin</span>
        </div>
        <div class="setup-passkey-origin" data-setup-passkey-blocked hidden>
          <p class="setup-body-note" data-setup-passkey-note></p>
          <div class="setup-controls">${step.addon && !step.addon.enabled
            ? enableLink(step.id, step.addon)
            : `<a class="btn btn-primary" href="${esc(returnHref(step.href, step.id))}">Add a security key</a>`}</div>
        </div>`
      : "";
    return `<li class="${cls}" data-setup-step="${esc(step.id)}" data-setup-panel="${esc(step.id)}" data-setup-state="blocked">
      <button class="setup-row" type="button" data-setup-jump="${esc(targetId)}" data-setup-blocked-box title="Go to ${esc(targetTitle)}">
        <span class="setup-title"><span class="sr-only">Waiting: </span>${esc(step.title)}</span>
        <span class="setup-note">${esc(needsText)}<span class="sr-only">. Go to ${esc(targetTitle)}.</span></span>
        ${GO_UP}
      </button>${passkeyFallback}
    </li>`;
  }

  if (step.state === "skipped") {
    return `<li class="${cls}" data-setup-step="${esc(step.id)}" data-setup-panel="${esc(step.id)}" data-setup-state="skipped">
      <div class="setup-row"><span class="setup-title">${esc(step.title)}</span><span class="setup-note">Skipped</span><button class="text-btn setup-end" type="button" data-setup-unskip="${esc(step.id)}" aria-label="Undo skipping ${esc(step.title)}">Undo</button></div>
    </li>`;
  }

  const skipBtn = step.state === "todo"
    ? `<button class="text-btn" type="button" data-setup-skip="${esc(step.id)}" aria-label="Skip ${esc(step.title)}">Skip</button>`
    : "";
  // The form of CloudPanel's domain says what is left to do, but not what is wrong.
  const formSaysIt = step.id === "panel-hostname" && step.state === "todo" && ctx && (!step.addon || step.addon.enabled)
    && !ctx.customDomain && !step.reason.startsWith(NOT_CHECKED);

  return `<li class="${cls}" data-setup-step="${esc(step.id)}" data-setup-panel="${esc(step.id)}" data-setup-state="${esc(step.state)}">
    <button class="setup-row" type="button" data-setup-toggle="${esc(step.id)}" aria-expanded="${isOpen ? "true" : "false"}" aria-controls="setup-body-${esc(guideId)}-${esc(step.id)}">
      <span class="setup-title"><span class="sr-only">${esc(STATE_WORD[step.state])}: </span>${esc(step.title)}</span>
      <span class="setup-note">${esc(step.reason)}</span>
      ${step.state === "done" ? CHECK : OPENS}
    </button>
    <div class="setup-step-body" id="setup-body-${esc(guideId)}-${esc(step.id)}"${isOpen ? "" : " hidden"}>
      ${formSaysIt ? "" : `<p class="setup-finding-line">${esc(step.reason)}</p>`}
      ${step.why && step.state === "todo" ? `<p class="setup-why">${esc(step.why)}</p>` : ""}
      ${returnLinks(stepControlsHtml(step, ctx, guideId, skipBtn), step.id)}
    </div>
  </li>`;
}

/** Names the step on a link out of Setup, so the page it opens offers the way back to it. */
export const SETUP_RETURN_PARAM = "clp-setup";

export function returnHref(href: string, id: string): string {
  if (href.includes(`${SETUP_RETURN_PARAM}=`)) return href;
  if (!href.startsWith("/") || href.startsWith("//") || /^\/addons\/setup(?:[/?#]|$)/.test(href)) return href;
  const at = href.indexOf("#");
  const path = at === -1 ? href : href.slice(0, at);
  const fragment = at === -1 ? "" : href.slice(at);
  return `${path}${path.includes("?") ? "&" : "?"}${SETUP_RETURN_PARAM}=${encodeURIComponent(id)}${fragment}`;
}

function returnLinks(html: string, id: string): string {
  return html.replace(/ (href|data-setup-open-url)="([^"]*)"/g, (link, name: string, href: string) => {
    const raw = href.replaceAll("&amp;", "&");
    const tagged = returnHref(raw, id);
    return tagged === raw ? link : ` ${name}="${esc(tagged)}"`;
  });
}

function actionBandHtml(actions: ActionItem[]): string {
  if (!actions.length) return "";
  const rows = actions.map((item) => {
    const external = item.href && /^https?:/.test(item.href) ? ' target="_blank" rel="noopener noreferrer"' : "";
    const owner = item.addon?.title ?? "Addons";
    const label = item.label ?? "Fix";
    return `<li class="setup-row" data-setup-action="${esc(item.id)}">
      <div class="setup-title">${esc(item.title)} <span class="setup-owner">${esc(owner)}</span><p>${commandsHtml(item.reason)}</p></div>
      ${item.href ? `<a class="btn btn-primary setup-end" href="${esc(returnHref(item.href, actionKey(item.id)))}"${external}${item.cloudflareToken ? ' referrerpolicy="no-referrer" data-setup-token' : ""} aria-label="${esc(label)}: ${esc(item.title)}">${esc(label)}</a>` : ""}
    </li>`;
  }).join("");
  return `<section class="setup-sheet setup-actions" aria-labelledby="setup-actions-title">
  <div class="setup-head"><h2 id="setup-actions-title">Action needed</h2></div>
  <ul>${rows}</ul>
</section>`;
}

/** A started guide: its steps, the first open one unfolded, or minimized how far it is. */
function guideCardHtml(view: SetupView, guide: SetupGuide, minimized: boolean): string {
  const items = guideItems(view, guide);
  const byId = new Map(items.map((step) => [step.id, step]));
  const openId = items.find((step) => step.state === "todo")?.id;
  const rows = items.map((step) => stepRowHtml(step, guide.id, step.id === openId, byId, view.context)).join("");
  const counted = items.filter((step) => step.state !== "na");
  const settled = counted.filter((step) => step.state === "done" || step.state === "skipped").length;
  return `<section class="setup-sheet setup-guide${minimized ? " is-min" : ""}" id="setup-guide-${esc(guide.id)}" data-setup-guide="${esc(guide.id)}" aria-labelledby="setup-guide-title-${esc(guide.id)}">
  <div class="setup-head">
    <h2 id="setup-guide-title-${esc(guide.id)}"><button type="button" data-setup-minimize="${esc(guide.id)}" aria-expanded="${!minimized}" aria-controls="setup-guide-steps-${esc(guide.id)}">${esc(guide.title)}</button></h2>
    <p class="setup-progress"><span class="setup-segs" aria-hidden="true">${counted.map((step) => `<i class="is-${step.state}"></i>`).join("")}</span>${settled} of ${counted.length} steps finished</p>
    <button class="text-btn" type="button" data-setup-stop="${esc(guide.id)}" aria-label="Stop guide: ${esc(guide.title)}" title="Close this guide and its reminder. What you set up stays as it is.">Stop</button>
    ${OPENS}
  </div>
  <ol id="setup-guide-steps-${esc(guide.id)}"${minimized ? " hidden" : ""}>${rows}</ol>
</section>`;
}

/** How a guide with no open step ended; null while it has one. */
function guideEnd(items: SetupItem[]): "finished" | "skipped" | null {
  if (hasOpenStep(items)) return null;
  return items.some((step) => step.state === "done") || !items.some((step) => step.state === "skipped") ? "finished" : "skipped";
}

/** The guides that can be started, one line each, and after them those that ended. A skip can be taken back, so one with a skipped step can start again. */
function guidePickerHtml(guides: { guide: SetupGuide; items: SetupItem[] }[], started: boolean): string {
  if (!guides.length) return "";
  const all = guides.map((each) => ({ ...each, ended: guideEnd(each.items) }));
  const open = all.filter(({ ended }) => !ended);
  // With nothing but finished guides, the card's own heading says so.
  const allDone = !started && all.every(({ ended }) => ended === "finished");
  const past = (["finished", "skipped"] as const).flatMap((how) => all.filter(({ ended }) => ended === how));
  const rows = [
    ...open.map(({ guide }) => `<li data-setup-pick="${esc(guide.id)}"><button class="setup-row" type="button" data-setup-start="${esc(guide.id)}" aria-label="${esc(guide.title)}: start guide"><span class="setup-title">${esc(guide.title)}</span>${OPENS}</button></li>`),
    ...past.map(({ guide, items, ended }) => {
      const again = items.some((step) => step.state === "skipped")
        ? `<button class="text-btn setup-end" type="button" data-setup-start="${esc(guide.id)}" aria-label="Start again: ${esc(guide.title)}">Start again</button>` : CHECK;
      return `<li class="setup-row is-ended" data-setup-pick="${esc(guide.id)}" data-setup-ended="${ended}"><span class="setup-title">${esc(guide.title)}</span>${allDone ? "" : `<span class="setup-note">${ended === "skipped" ? "Skipped" : "Already set up"}</span>`}${again}</li>`;
    }),
  ];
  return `<section class="setup-sheet setup-picker" aria-labelledby="setup-picker-title">
  <div class="setup-head"><h2 id="setup-picker-title">${started ? "Other guides" : open.length ? "What do you want to do?" : allDone ? "Already set up" : "Guides"}</h2></div>
  <ul>${rows.join("")}</ul>
</section>`;
}

type UsageSharing = NonNullable<SetupView["usageSharing"]>;

export const USAGE_ASK_HTML = "Once a day this server asks clp.7he.dev for updates. If you opt in, that check also carries <code>usage</code>: the CloudPanel version, the enabled addons and how many times they ran since the last check.";
export const USAGE_PRIVACY = "No domains, site names, user names or addresses are in it, and it is never shared with third parties.";

/** Indented JSON with lists of names and per-addon counts on one line each. */
export function compactJson(value: unknown): string {
  return JSON.stringify(value, null, 2)
    .replace(/\[\s+((?:"[^"\n]*",\s+)*"[^"\n]*")\s+\]/g, (_all, items: string) => `[${items.replace(/,\s+/g, ", ")}]`)
    .replace(/\{\s+((?:"[^"\n]+": \d+,\s+)*"[^"\n]+": \d+)\s+\}/g, (_all, items: string) => `{ ${items.replace(/,\s+/g, ", ")} }`);
}

export function usagePayloadHtml(sharing: UsageSharing, withUsage = true): string {
  const { usage: _usage, ...required } = sharing.payload;
  return `<pre class="setup-share-payload">${esc(compactJson(withUsage ? sharing.payload : required))}</pre>`;
}

/** Asked once, above everything else, until root answers. */
function usageShareAskHtml(sharing: UsageSharing | undefined): string {
  if (!sharing || sharing.answered) return "";
  return `<section class="card setup-share" aria-labelledby="setup-share-heading">
    <div class="setup-share-text">
      <h2 id="setup-share-heading">Help decide which addons get maintained</h2>
      <p>${USAGE_ASK_HTML}</p>
      <p>${esc(USAGE_PRIVACY)} You can change your answer at the bottom of this page.</p>
      <details class="setup-share-details"><summary>Show exactly what is sent</summary>${usagePayloadHtml(sharing)}</details>
    </div>
    <div class="setup-share-actions">
      <button class="btn" type="button" data-setup-share="on">Share usage</button>
      <button class="btn" type="button" data-setup-share="off">Don't share</button>
    </div>
  </section>`;
}

function usageShareLineHtml(sharing: UsageSharing | undefined): string {
  if (!sharing?.answered) return "";
  return `<div class="setup-share-line">
    <label class="switch"><input type="checkbox" aria-label="Share addon usage"${sharing.enabled ? " checked" : ""} onchange="setupToggleUsageSharing(this)"><span></span></label>
    <span>Share addon usage with the daily update check</span>
    <details><summary>What is sent</summary><p>It decides which addons get maintained. ${esc(USAGE_PRIVACY)}</p>${usagePayloadHtml(sharing, sharing.enabled)}</details>
  </div>`;
}

/** Setup on /addons/setup, refreshed in place from /addons/api/setup. */
export function setupPanelHtml(view: SetupView, release = CLI_VERSION, user = ""): string {
  const payload = JSON.stringify({
    context: view.context ?? null,
    badge: viewerBadge(view, release, user),
    ...view.enabledAddons ? { access: view.enabledAddons.some(isDelegatableAddon) } : {},
  }).replaceAll("<", "\\u003c");
  const script = `<script type="application/json" id="clp-setup-state">${payload}</script>`;

  if (view.off) {
    return `${script}<h1 class="visually-hidden">Setup</h1><div class="card empty">Setup is off on this server. Root runs <code>clp-addons setup on</code> to turn it back on.</div>`;
  }

  const started = openGuides(view);
  const rest = SETUP_GUIDES.filter((guide) => !started.includes(guide)).map((guide) => ({ guide, items: guideItems(view, guide) })).filter(({ items }) => items.length);
  return `${script}<h1 class="visually-hidden">Setup</h1>
${usageShareAskHtml(view.usageSharing)}
${actionBandHtml(view.actions)}
${started.map((guide, index) => guideCardHtml(view, guide, index > 0)).join("\n")}
${guidePickerHtml(rest, started.length > 0)}
<p class="sr-only" role="status" aria-live="polite" id="setup-announce"></p>
<div class="setup-foot">${usageShareLineHtml(view.usageSharing)}${started.length || view.actions.length ? '<button class="text-btn" type="button" data-setup-refresh>Check again</button>' : ""}</div>
${firstRunHasItems(view, release) ? '<p class="setup-again-line"><button class="text-btn" type="button" id="setup-guide-again" data-setup-guide-again>Show the update pop-up again</button></p>' : ""}`;
}
