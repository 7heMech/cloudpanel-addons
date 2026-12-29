import { esc } from "../lib/app-http";
import { actionKey, enableKey, firstRunHasItems, pressingActions, viewerBadge, type ActionItem, type SetupContext, type SetupItem, type SetupView } from "./setup";
import { guideItems, hasOpenStep, openGuides, SETUP_GUIDES, type SetupGuide } from "./setup-guides";
import { isDelegatableAddon } from "../lib/delegated-addons";
import { commandsHtml } from "../lib/notices";
import { CLI_VERSION } from "../lib/version";

const MARK: Record<SetupItem["state"] | "here", string> = {
  done: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="8" fill="var(--ok)"/><path d="M4.5 8.2l2.3 2.3 4.7-4.9" fill="none" stroke="var(--panel)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  todo: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="none" stroke="var(--muted)" stroke-width="1.6"/></svg>',
  here: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="var(--panel)" stroke="var(--accent)" stroke-width="1.8"/><circle cx="8" cy="8" r="3" fill="var(--accent)"/></svg>',
  skipped: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="none" stroke="var(--muted)" stroke-width="1.6"/><path d="M5 8h6" stroke="var(--muted)" stroke-width="1.6" stroke-linecap="round"/></svg>',
  na: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="none" stroke="var(--muted)" stroke-width="1.6" stroke-dasharray="2.5 2.5"/></svg>',
  blocked: '<svg viewBox="0 0 18 18"><circle class="setup-lock-ring" cx="9" cy="9" r="8.5" pathLength="56"/><g class="setup-lock-glyph"><rect x="5.9" y="8.4" width="6.2" height="4.6" rx="1"/><path d="M7.1 8.4V7.1a1.9 1.9 0 0 1 3.8 0v1.3"/></g></svg>',
};

export const WARN_ICON = '<svg viewBox="0 0 16 16"><path d="M8 1.5l7 12.5H1z" fill="var(--warn)"/><path d="M8 6v3.6" stroke="var(--panel)" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="11.6" r=".9" fill="var(--panel)"/></svg>';
const GO_UP = '<svg class="setup-go is-up" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 10.5V1.8M2.6 5.2L6 1.8l3.4 3.4"/></svg>';

const STATE_WORD: Record<SetupItem["state"], string> = {
  done: "Done",
  todo: "Open",
  skipped: "Skipped",
  na: "Does not apply",
  blocked: "Waiting",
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

/**
 * Locked steps that sit directly beneath their prerequisite hang off it as
 * indented dashed tree branches.
 */
function branches(steps: SetupItem[]): Map<string, string> {
  const ids = steps.map((step) => step.id);
  const parent = new Map<string, string>();
  steps.forEach((step, index) => {
    if (step.state !== "blocked" || !step.blockedBy?.length) return;
    const reqId = step.blockedBy.filter((req) => ids.includes(req.id)).at(-1)?.id;
    if (!reqId) return;
    const at = ids.indexOf(reqId);
    if (at < 0 || at >= index) return;
    for (let k = at + 1; k < index; k++) {
      if (parent.get(ids[k]!) !== reqId) return;
    }
    parent.set(step.id, reqId);
  });
  return parent;
}

function panelHostInline(step: SetupItem, ctx: SetupContext | undefined, guideId: string): string {
  if (!ctx) return `<div class="setup-controls"><a class="btn btn-primary" href="${esc(step.href)}">Open DNS</a></div>`;
  const ips = [ctx.serverIps.ipv4, ctx.serverIps.ipv6].filter(Boolean);
  if (!ctx.dnsConnected) {
    const ipCodes = ips.map((ip) => `<button class="btn setup-copy-chip" type="button" data-setup-copy="${esc(ip!)}" title="Copy ${esc(ip!)}"><code>${esc(ip!)}</code></button>`).join(" ");
    const ipHint = ips.length
      ? `<p class="setup-body-note">Point an A or AAAA record for your chosen hostname at ${ipCodes} in your DNS provider, then enter it under CloudPanel's <a href="/admin/settings" target="_blank" rel="noopener noreferrer">Admin → Settings → Custom Domain</a>.</p>`
      : `<p class="setup-body-note">Point a hostname at this server's IP in your DNS provider, then enter it under CloudPanel's <a href="/admin/settings" target="_blank" rel="noopener noreferrer">Admin → Settings → Custom Domain</a>.</p>`;
    return `${ipHint}
      <div class="setup-controls">
        <a class="btn btn-primary" href="/admin/settings" target="_blank" rel="noopener noreferrer">Open Custom Domain</a>
        <button class="btn" type="button" data-setup-jump="dns-connection">Or connect Cloudflare first</button>
      </div>`;
  }
  const zones = ctx.dnsZones.length
    ? `<datalist id="setup-dns-zones-${esc(guideId)}">${ctx.dnsZones.map((zone) => `<option value="${esc(zone)}"></option>`).join("")}</datalist>`
    : "";
  const adopt = !ctx.dnsPanelHost && ctx.customDomain
    ? `<div class="notice setup-adopt-note"><span>CloudPanel already uses <strong>${esc(ctx.customDomain.name)}</strong>.</span>
        <button class="btn" type="button" data-setup-adopt-host="${esc(ctx.customDomain.name)}">Manage in Cloudflare</button></div>`
    : "";
  const customDomainLink = '<a href="/admin/settings" target="_blank" rel="noopener noreferrer">Admin → Settings → Custom Domain</a>';
  const copyOpenBtn = ctx.dnsPanelHost
    ? `<button class="btn${ctx.dnsAutomatic ? " btn-primary" : ""}" type="button" data-setup-copy-open="${esc(ctx.dnsPanelHost)}" data-setup-open-url="/admin/settings">Copy &amp; open Custom Domain</button>`
    : "";
  return `<ol class="setup-substeps">
    <li class="${ctx.dnsPanelHost ? "is-done" : ""}">
      <div>
        <strong>Choose a hostname in Cloudflare</strong>
        <p class="hint">DNS creates a temporary unproxied record so Let's Encrypt can verify it, then proxies it or hands it off to your zone's wildcard.</p>
        ${adopt}
        <form class="setup-host-form" onsubmit="setupSavePanelHost(event)">
          <input class="setup-host-input" id="setup-panel-host-name-${esc(guideId)}" data-keep name="name" aria-label="CloudPanel's domain" autocomplete="off" spellcheck="false" placeholder="k7m2p9x4.example.com"${zones ? ` list="setup-dns-zones-${esc(guideId)}"` : ""} value="${esc(ctx.dnsPanelHost ?? "")}">${zones}
          <button class="btn" type="button" data-setup-random-host>Random</button>
          <button class="btn${ctx.dnsPanelHost ? "" : " btn-primary"}" type="submit">${ctx.dnsPanelHost ? "Change" : "Save"}</button>
          ${ctx.dnsPanelHost ? `<button class="btn" type="button" data-setup-copy="${esc(ctx.dnsPanelHost)}">Copy</button>` : ""}
        </form>
      </div>
    </li>
    <li class="${ctx.customDomain?.issued ? "is-done" : ""}">
      <div>
        <strong>Enter it under CloudPanel Custom Domain</strong>
        ${ctx.dnsPanelHost && !ctx.dnsAutomatic
          ? `<p class="hint">DNS is still in Ask first mode. Turn on Automatic DNS records so the temporary record is written before CloudPanel checks <code>${esc(ctx.dnsPanelHost)}</code> under ${customDomainLink}.</p>
             <div class="setup-controls"><a class="btn btn-primary" href="/addons/dns/#dns-mode">Open Automatic DNS records</a>${copyOpenBtn}</div>`
          : `<p class="hint">${ctx.dnsPanelHost
              ? `Paste <code>${esc(ctx.dnsPanelHost)}</code> into ${customDomainLink} in CloudPanel and save. This page checks again when you return.`
              : `Save a hostname in step 1 first, then enter it under ${customDomainLink}.`}</p>
             ${ctx.dnsPanelHost ? `<div class="setup-controls">${copyOpenBtn}<button class="btn" type="button" data-setup-refresh>Check again</button></div>` : ""}`}
      </div>
    </li>
  </ol>`;
}

function formatDependentList(steps: SetupItem[]): string {
  if (steps.length === 1) return esc(steps[0]!.title);
  if (steps.length === 2) return `${esc(steps[0]!.title)} and ${esc(steps[1]!.title)}`;
  return `${steps.length} dependent steps`;
}

function unlocksNoteHtml(dependents: SetupItem[]): string {
  if (!dependents.length) return "";
  const unlocked = dependents.filter((step) => (step.blockedBy?.length ?? 1) <= 1);
  const partial = dependents.filter((step) => (step.blockedBy?.length ?? 1) > 1);
  const parts: string[] = [];
  if (unlocked.length) parts.push(`unlocks ${formatDependentList(unlocked)}`);
  if (partial.length) parts.push(`completes one requirement for ${formatDependentList(partial)}`);
  return `<p class="setup-hint">Finishing this step <span class="setup-unlocks">${parts.join(" and ")}</span>.</p>`;
}

/** To the addon's row on the Addons page, which says what enabling changes and asks. */
const enableLink = (id: string, addon: { name: string; title: string }): string =>
  `<a class="btn btn-primary" href="${esc(returnHref(`/addons/#addon-${addon.name}`, enableKey(id)))}" aria-label="Enable in Addons: ${esc(addon.title)}">Enable in Addons</a>`;

function stepControlsHtml(step: SetupItem, ctx: SetupContext | undefined, guideId: string, skipBtn: string, unlocksHint: string): string {
  const openLabel = esc(step.linkLabel ?? `Open ${step.addon?.title ?? step.title}`);
  if (step.state === "done") {
    if (step.id === "panel-hostname" && ctx?.proxyHost && !ctx.customDomain) {
      const targetHref = ctx.dnsConnected ? step.href : "/admin/settings";
      const targetLabel = ctx.dnsConnected ? "Open DNS settings" : "Open Custom Domain";
      const external = targetHref.startsWith("/admin/") ? ' target="_blank" rel="noopener noreferrer"' : "";
      return `<p class="setup-body-note hint">Your reverse proxy or tunnel already serves CloudPanel at <code>https://${esc(ctx.proxyHost)}</code>. CloudPanel's built-in Custom Domain is optional while that stays in place.</p>
        <div class="setup-controls"><a class="btn" href="${esc(targetHref)}"${external}>${esc(targetLabel)}</a></div>`;
    }
    const external = step.href.startsWith("/admin/") ? ' target="_blank" rel="noopener noreferrer"' : "";
    return `<div class="setup-controls"><a class="btn" href="${esc(step.href)}"${external}>${openLabel}</a></div>`;
  }
  if (step.state === "skipped") {
    return `<div class="setup-controls"><button class="btn btn-primary" type="button" data-setup-unskip="${esc(step.id)}" aria-label="Undo skipping ${esc(step.title)}">Undo skip</button></div>`;
  }
  if (step.state === "na") {
    return `<div class="setup-controls"><a class="btn" href="${esc(step.href)}">${openLabel}</a></div>`;
  }
  if (step.addon && !step.addon.enabled) {
    const manual = step.id === "panel-hostname"
      ? `<a class="btn" href="/admin/settings" target="_blank" rel="noopener noreferrer">Open Custom Domain</a>`
      : "";
    return `<div class="setup-controls">
      ${enableLink(step.id, step.addon)}
      ${manual}
      ${skipBtn}
    </div>${unlocksHint}`;
  }
  if (step.id === "panel-hostname") {
    const foot = unlocksHint || skipBtn ? `<div class="setup-substep-foot">${unlocksHint}${skipBtn}</div>` : "";
    return `${panelHostInline(step, ctx, guideId)}${foot}`;
  }
  const inline = INLINE_ACTIONS[step.id];
  if (inline) {
    return `<div class="setup-controls">
      <button class="btn btn-primary" type="button" data-setup-inline-url="${esc(inline.url)}" data-setup-inline-body="${esc(JSON.stringify(inline.body))}" data-setup-inline-done="${esc(inline.doneMessage)}">${esc(inline.label)}</button>
      <a class="btn" href="${esc(step.href)}">${openLabel}</a>
      ${skipBtn}
    </div>${unlocksHint}`;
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
  </div>${unlocksHint}`;
}

function stepRowHtml(
  step: SetupItem,
  guideId: string,
  isOpen: boolean,
  branchParent: string | undefined,
  isBranchEnd: boolean,
  hasBranch: boolean,
  allStepsById: Map<string, SetupItem>,
  blockedDependents: SetupItem[],
  ctx: SetupContext | undefined,
): string {
  const cls = [
    "setup-step",
    `is-${step.state}`,
    isOpen && "is-open",
    branchParent && "is-branch",
    branchParent && isBranchEnd && "is-branch-end",
    hasBranch && "has-branch",
  ].filter(Boolean).join(" ");
  const arm = branchParent ? '<span class="setup-arm" aria-hidden="true"></span>' : "";

  if (step.state === "blocked") {
    const reqs = step.blockedBy ?? [];
    const targetId = branchParent ?? reqs[0]?.id ?? "";
    const targetStep = allStepsById.get(targetId);
    const needsText = reqs.length ? `Needs ${reqs.map((req) => req.title).join(" and ")}` : step.reason;
    const targetTitle = targetStep?.title ?? reqs[0]?.title ?? "prerequisite";
    // Browser-origin fallback when Passkeys is blocked server-side but the
    // browser is already on a valid standard-port HTTPS proxy origin.
    const passkeyFallback = step.id === "passkeys"
      ? `<div class="setup-step-head" data-setup-passkey-head hidden>
          <span class="setup-mark" aria-hidden="true">${MARK.here}</span>
          <span class="setup-step-line">
            <span class="setup-step-title"><span class="sr-only">Open: </span>${esc(step.title)}</span>
            <span class="setup-step-note">Available on this origin</span>
          </span>
        </div>
        <div class="setup-passkey-origin" data-setup-passkey-blocked hidden>
          <p class="setup-body-note" data-setup-passkey-note></p>
          <div class="setup-controls">${step.addon && !step.addon.enabled
            ? enableLink(step.id, step.addon)
            : `<a class="btn btn-primary" href="${esc(returnHref(step.href, step.id))}">Add a security key</a>`}</div>
        </div>`
      : "";
    return `<li class="${cls}" data-setup-step="${esc(step.id)}" data-setup-panel="${esc(step.id)}" data-setup-state="blocked"${branchParent ? ` data-setup-branch-of="${esc(branchParent)}"` : ""}>${arm}
      <button class="setup-step-head is-jump" type="button" data-setup-jump="${esc(targetId)}" data-setup-from="${esc(step.id)}" data-setup-blocked-box title="Go to ${esc(targetTitle)}">
        <span class="setup-mark" aria-hidden="true">${MARK.blocked}</span>
        <span class="setup-step-line">
          <span class="setup-step-title"><span class="sr-only">Waiting: </span>${esc(step.title)}</span>
          <span class="setup-step-note">${esc(needsText)}${GO_UP}<span class="sr-only">. Go to ${esc(targetTitle)}.</span></span>
        </span>
      </button>${passkeyFallback}
    </li>`;
  }

  const markKey: keyof typeof MARK = step.state === "todo" && isOpen ? "here" : step.state;
  const note = step.state === "skipped" ? "Skipped" : step.reason;
  const aside = step.state === "skipped"
    ? `<div class="setup-step-aside"${isOpen ? " hidden" : ""}><button class="text-btn" type="button" data-setup-unskip="${esc(step.id)}" aria-label="Undo skipping ${esc(step.title)}">Undo</button></div>`
    : "";
  const skipBtn = step.state === "todo"
    ? `<button class="btn" type="button" data-setup-skip="${esc(step.id)}" aria-label="Skip ${esc(step.title)}">Skip</button>`
    : "";
  const showFinding = !(step.id === "panel-hostname" && step.state === "todo" && ctx && (!step.addon || step.addon.enabled));
  const unlocksHint = step.state === "todo" ? unlocksNoteHtml(blockedDependents) : "";

  return `<li class="${cls}" data-setup-step="${esc(step.id)}" data-setup-panel="${esc(step.id)}" data-setup-state="${esc(step.state)}">${arm}
    <button class="setup-step-head" type="button" data-setup-toggle="${esc(step.id)}" aria-expanded="${isOpen ? "true" : "false"}" aria-controls="setup-body-${esc(guideId)}-${esc(step.id)}">
      <span class="setup-mark" aria-hidden="true">${MARK[markKey]}</span>
      <span class="setup-step-line">
        <span class="setup-step-title"><span class="sr-only">${esc(STATE_WORD[step.state])}: </span>${esc(step.title)}</span>
        <span class="setup-step-note">${esc(note)}</span>
      </span>
    </button>${aside}
    <div class="setup-step-body" id="setup-body-${esc(guideId)}-${esc(step.id)}"${isOpen ? "" : " hidden"}>
      ${step.why ? `<p class="setup-why">${esc(step.why)}</p>` : ""}
      ${showFinding ? `<p class="setup-finding-line">${esc(step.reason)}</p>` : ""}
      ${returnLinks(stepControlsHtml(step, ctx, guideId, skipBtn, unlocksHint), step.id)}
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
    return `<li class="setup-action-row" data-setup-action="${esc(item.id)}">
      <span class="setup-mark" role="img" aria-label="Action needed">${WARN_ICON}</span>
      <div class="setup-action-body">
        <div class="setup-action-head">
          <strong>${esc(item.title)}</strong>
          <span class="setup-action-owner">${esc(owner)}</span>
        </div>
        <p class="setup-action-reason">${commandsHtml(item.reason)}</p>
      </div>
      ${item.href ? `<div class="setup-action-cta">
        <a class="btn btn-primary" href="${esc(returnHref(item.href, actionKey(item.id)))}"${external}${item.cloudflareToken ? ' referrerpolicy="no-referrer" data-setup-token' : ""} aria-label="${esc(label)}: ${esc(item.title)}">${esc(label)}</a>
      </div>` : ""}
    </li>`;
  }).join("");
  return `<section class="setup-sheet setup-actions-band" aria-label="Action needed">
    <div class="setup-actions-label">Action needed</div>
    <ul class="setup-actions-list">${rows}</ul>
  </section>`;
}

/** A started guide: its steps, the first open one unfolded. */
function guideCardHtml(view: SetupView, guide: SetupGuide): string {
  const items = guideItems(view, guide);
  const byId = new Map(items.map((step) => [step.id, step]));
  const openId = items.find((step) => step.state === "todo")?.id;
  const tree = branches(items);
  const rows = items.map((step, index) => {
    const next = items[index + 1];
    const parent = tree.get(step.id);
    return stepRowHtml(
      step, guide.id, step.id === openId,
      parent, Boolean(parent && (!next || tree.get(next.id) !== parent)), Boolean(next && tree.get(next.id) === step.id),
      byId, items.filter((other) => other.state === "blocked" && other.blockedBy?.some((need) => need.id === step.id)), view.context,
    );
  }).join("");
  return `<section class="setup-sheet setup-guide" id="setup-guide-${esc(guide.id)}" data-setup-guide="${esc(guide.id)}" aria-labelledby="setup-guide-title-${esc(guide.id)}">
  <div class="setup-guide-head">
    <div class="setup-guide-about">
      <h2 id="setup-guide-title-${esc(guide.id)}">${esc(guide.title)}</h2>
    </div>
    <button class="btn" type="button" data-setup-stop="${esc(guide.id)}" aria-label="Stop guide: ${esc(guide.title)}" title="Close this guide and its reminder. What you set up stays as it is.">Stop guide</button>
  </div>
  <ol class="setup-steps">${rows}</ol>
</section>`;
}

/** How a guide with no open step ended; null while it has one. */
function guideEnd(items: SetupItem[]): "finished" | "skipped" | null {
  if (hasOpenStep(items)) return null;
  return items.some((step) => step.state === "done") || !items.some((step) => step.state === "skipped") ? "finished" : "skipped";
}

/** A guide to pick, all of it one button, with a dash for each step that applies here, green once done. */
function guideTileHtml(guide: SetupGuide, items: SetupItem[]): string {
  const id = esc(guide.id);
  const steps = items.filter((step) => step.state !== "na");
  return `<li class="setup-pick" data-setup-pick="${id}">
      <h3><button type="button" data-setup-start="${id}" aria-label="${esc(guide.title)}: start guide" aria-describedby="setup-pick-steps-${id}">${esc(guide.title)}</button></h3>
      <div class="setup-pick-dashes" aria-hidden="true">${steps.map((step) => `<i${step.state === "done" ? ' class="is-done"' : ""}></i>`).join("")}</div>
      <p class="sr-only" id="setup-pick-steps-${id}">${esc(steps.map((step) => step.state === "done" ? `${step.title} (done)` : step.title).join(", "))}</p>
    </li>`;
}

/** A guide with nothing left to do. A skip can be taken back, so one with a skipped step can start again. */
function guideEndedHtml(guide: SetupGuide, items: SetupItem[], ended: "finished" | "skipped"): string {
  const again = items.some((step) => step.state === "skipped")
    ? `<button class="btn" type="button" data-setup-start="${esc(guide.id)}" aria-label="Start again: ${esc(guide.title)}">Start again</button>` : "";
  return `<li class="setup-had" data-setup-pick="${esc(guide.id)}" data-setup-ended="${ended}">
      <span class="setup-mark" aria-hidden="true">${ended === "skipped" ? MARK.skipped : MARK.done}</span><span>${esc(guide.title)}</span>${again}
    </li>`;
}

/** The guides that can be started as tiles, and below them those that ended. */
function guidePickerHtml(guides: { guide: SetupGuide; items: SetupItem[] }[], started: boolean): string {
  if (!guides.length) return "";
  const ended = (how: "finished" | "skipped") => guides.filter(({ items }) => guideEnd(items) === how);
  const open = guides.filter(({ items }) => guideEnd(items) === null);
  const [finished, skipped] = [ended("finished"), ended("skipped")];
  // With nothing but finished guides, the card's own heading says so.
  const allDone = !started && finished.length === guides.length;
  const past = (label: string, list: typeof guides, how: "finished" | "skipped") => list.length
    ? `\n  <div class="setup-past">${allDone ? "" : `<h3>${label}</h3>`}<ul>${list.map(({ guide, items }) => guideEndedHtml(guide, items, how)).join("")}</ul></div>` : "";
  return `<section class="setup-sheet setup-picker" aria-labelledby="setup-picker-title">
  <h2 id="setup-picker-title">${started ? "Other guides" : open.length ? "What do you want to do?" : allDone ? "Already set up" : "Guides"}</h2>${open.length
    ? `\n  <ul class="setup-offers">${open.map(({ guide, items }) => guideTileHtml(guide, items)).join("")}</ul>` : ""}${past("Already set up", finished, "finished")}${past("Skipped", skipped, "skipped")}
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
${started.length || view.actions.length ? `<div class="page-lead">${started.length
    ? "<p>A dot on Addons reminds you until every started guide is finished or stopped.</p>" : ""}<button class="btn" type="button" data-setup-refresh>Check again</button></div>` : ""}
${usageShareAskHtml(view.usageSharing)}
${actionBandHtml(view.actions)}
${started.map((guide) => guideCardHtml(view, guide)).join("\n")}
${guidePickerHtml(rest, started.length > 0)}
<p class="sr-only" role="status" aria-live="polite" id="setup-announce"></p>
${usageShareLineHtml(view.usageSharing)}
${firstRunHasItems(view, release) ? '<p class="setup-again-line"><button class="text-btn" type="button" id="setup-guide-again" data-setup-guide-again>Show the update pop-up again</button></p>' : ""}`;
}
