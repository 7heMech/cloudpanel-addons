import CLIENT_JS_BODY from "./views.client.js" with { type: "text" };
import { esc } from "../../../lib/app-http";
import {
  badgeHtml, createAddonChrome, FLEET_FOOTER_HTML, FLEET_SELECTION_HTML, FLEET_ROW_SELECTION_JS, fleetFilterHtml, plural, sectionShellHtml,
  type SectionTab,
} from "../../../lib/app-ui";
import { CLIPBOARD } from "../../../lib/clipboard";
import {
  CLOUDFLARE_SCOPE_JS, cloudflareConnectDialogHtml, cloudflareConnectionRowHtml,
} from "../../../lib/cloudflare/connect-dialog";
import { SSL_LABELS } from "../../../lib/cloudflare/edge";
import { compareAscii } from "../../../lib/compare";
import { mountPath } from "../../../lib/mount";
import { commandHtml, commandsHtml, RUN_REPAIR, taskNotice } from "../../../lib/notices";
import { waitClock } from "../../../lib/provider-http";
import type { LockState } from "../../../lib/root-locks";
import type { FirewallPageState } from "./service";
import type { EdgeLogEntry, EdgePageView, EdgeZoneStatus } from "../edge";
import { SITES_SWITCH, type CloudConnectedView, type CloudPendingView } from "../cloud-firewall";
import { NETCUP_HOST } from "../netcup-api";
import type { PanelGateView } from "../panel-gate";
import type { PanelTunnelView } from "../panel-tunnel";
import { routeText, type PanelLevel, type PanelRoute } from "../panel-access";

const BASE = mountPath("firewall");

import STYLE from "./views.css" with { type: "text" };

// One criterion, so a toggle rather than a menu; it keeps the shared filter's
// contract, a checkbox inside #fleet-show, so search, count and selection treat it alike.
const OFF_ONLY_HTML = `<label class="btn cf-off-only" id="fleet-show"><input class="visually-hidden" type="checkbox" value="off" data-group="Status" onchange="pickFleetFilter()">Off only</label>`;

export const CLIENT_JS = `
${FLEET_ROW_SELECTION_JS}
${CLOUDFLARE_SCOPE_JS}
${CLIENT_JS_BODY}`;

export const { layout } = createAddonChrome({ base: BASE, css: STYLE, script: CLIENT_JS });

/** The Protocol switch, and the UDP ports its choices open. */
function protocolsCard(status: FirewallPageState["protocols"]): string {
  const link = `<a href="/admin/firewall">Firewall</a>`;
  const detail = "error" in status
    ? `<p class="hint">The protocols could not be read: ${esc(status.error)}</p>`
    : !status.available
      ? '<p class="hint">ufw is not installed on this server.</p>'
      : status.enabled && status.udpPorts.length
        ? `<p class="hint">UDP ports open: ${esc(status.udpPorts.join(", "))}.</p>`
        : "";
  const on = !("error" in status) && status.enabled;
  return `
    <div class="card split-card cf-policy">
      <div><h2>Protocols</h2>
        <p class="hint">Adds a Protocol choice to each rule on CloudPanel's ${link} page: TCP, UDP or both.</p>${detail}</div>
      <label class="switch"><input id="protocols-switch" type="checkbox" aria-label="Protocols on CloudPanel's Firewall page" ${on ? "checked" : ""} ${"error" in status ? "disabled" : ""} onchange="setProtocols(this)"><span></span></label>
    </div>`;
}

/** CloudPanel's page for its custom domain, which refusals name as Admin → Settings. */
const PANEL_SETTINGS = { text: "Admin → Settings", href: "/admin/settings" };

function linkPanelSettings(html: string): string {
  return html.replace(PANEL_SETTINGS.text, `<a href="${PANEL_SETTINGS.href}">${PANEL_SETTINGS.text}</a>`);
}

const WAY_BACK = `Shut out? Run ${commandHtml("ssh -L 8443:127.0.0.1:8443 root@<server>")} on your computer, then open https://127.0.0.1:8443, or run ${commandHtml("clp-addons firewall panel-gate off")} as root.`;

/** One choice on the Panel access card; a level that cannot be chosen yet says what it needs in `note`. */
interface AccessLevel { id: PanelLevel; title: string; text: string; on: boolean; can: boolean; note: string; recommended?: boolean }

function accessLevels(levels: AccessLevel[]): string {
  return `
      <div class="pa-list">${levels.map((level) => `
        <div class="pa-row${level.can ? "" : " is-unavailable"}">
          <label class="pa-pick"><input type="radio" id="panel-access-${level.id}" name="panel-access" value="${level.id}"${level.on ? " checked data-current" : ""}${level.can ? "" : " disabled"} onchange="setPanelAccess(this)">
            <span class="pa-text"><strong>${level.title}${level.recommended ? ` ${badgeHtml("Recommended", "info")}` : ""}</strong><span class="hint">${level.text}</span></span></label>${level.note}
        </div>`).join("")}
      </div>`;
}

const paList = (lines: string[]) => `<ul class="pg-list">${lines.map((line) => `<li>${linkPanelSettings(commandsHtml(line))}</li>`).join("")}</ul>`;
const paWarn = (body: string) => `<div class="notice pa-warn" role="status">${body}</div>`;
/** What no longer is as the choice in force left it. */
const paDrift = (lines: string[]) => lines.length
  ? taskNotice({ title: "Changed since this was set", items: lines.map((line) => linkPanelSettings(commandsHtml(line))) }) : "";
/** What a choice lacks before it can be made: plain, since nothing is wrong while it is not chosen. */
const paNeeds = (lines: string[], fixes = "") =>
  `<div class="pa-note pa-need">${lines.length === 1 ? `<p>${linkPanelSettings(commandsHtml(lines[0]!))}</p>` : `<p>It needs:</p>${paList(lines)}`}${fixes}</div>`;

/** Where Cloudflare Access stands: on and what differs since, being read, what it needs, or ready. */
function accessNote(view: PanelGateView): string {
  if (view.level === "access") {
    const checked = view.checkedAt ? ` Cloudflare checked ${esc(view.checkedAt.replace("T", " ").slice(0, 16))} UTC.` : "";
    return `<div class="pa-note"><p>On for <strong>${esc(view.hostname ?? "")}</strong>.${checked} <a href="#fw-cf-card">Manage connections</a></p>${paDrift(view.drift)}</div>`;
  }
  if (view.pending) return `<div class="pa-note"><p class="pa-pending" role="status">Checking what it needs in Cloudflare…</p></div>`;
  if (!view.problems.length) return `<div class="pa-note"><p>Ready for <strong>${esc(view.hostname ?? "")}</strong>.</p></div>`;
  return paNeeds(view.problems, [
    view.connect ? `<button class="btn pa-small" type="button" onclick="fwEditCloudflare('', 'panelGate')">Connect Cloudflare</button>` : "",
    view.editUrl ? `<a class="btn pa-small" href="${esc(view.editUrl)}" target="_blank" rel="noopener">Edit the token in Cloudflare ↗</a>` : "",
  ].join(""));
}

const lowerFirst = (text: string) => `${text[0]!.toLowerCase()}${text.slice(1)}`;

/** The way in, as the status line says it; directly, plainly what that leaves open. */
function routeLine(route: PanelRoute, domain: string): string {
  const line = esc(routeText(route, domain)).replace(esc(domain), `<strong>${esc(domain)}</strong>`);
  return route === "direct" ? `${line}. Anyone who knows the name can reach the sign-in there.` : `${line}.`;
}

/**
 * Only through its domain: in force and the way it came in, what this page's
 * own request shows when that differs, or, while another level is chosen,
 * what it would lock to, or why this page cannot turn it on. Root reads this
 * page's request (`view.here`), which the first draw does not have yet.
 */
function domainNote(view: PanelGateView): string {
  const plan = view.here && "plan" in view.here ? view.here.plan : null;
  if (view.level === "domain" && view.domain && view.route) {
    const moved = plan && plan.domain === view.domain && (plan.route !== view.route || plan.custom !== view.custom)
      ? paWarn(`<p>This page came in ${lowerFirst(esc(routeText(plan.route, view.domain)))} instead.</p><button class="btn pa-small" type="button" onclick="applyPanelDetection()">Apply</button>`)
      : "";
    return `<div class="pa-note"><p>${routeLine(view.route, view.domain)}</p>${paDrift(view.drift)}${moved}</div>`;
  }
  if (view.domainProblems.length) return paNeeds(view.domainProblems);
  if (!view.here) return "";
  if ("problem" in view.here) {
    const open = view.here.elsewhere && view.customDomain
      ? `<a class="btn pa-small" href="https://${esc(view.customDomain)}${BASE}/#panel-gate-card">Open at ${esc(view.customDomain)}</a>` : "";
    return paNeeds([view.here.problem], open);
  }
  return `<div class="pa-note"><p>This page came in ${lowerFirst(routeLine(view.here.plan.route, view.here.plan.domain))}</p></div>`;
}

/** The tunnel Firewall runs for the panel's domain, or the offer to set one up: a way in, whichever level is chosen above it. */
function tunnelRow(view: PanelTunnelView | undefined): string {
  if (!view) return "";
  const host = `<strong>${esc(view.hostname)}</strong>`;
  const button = (label: string, action: string, off = false) => `<button class="btn" type="button"${off ? " disabled" : ""} onclick="${action}">${label}</button>`;
  const row = (text: string, control: string, warn = "") => `
      <div class="pa-tunnel">
        <div class="pa-tunnel-row"><div class="pa-text"><strong>Cloudflare Tunnel</strong><span class="hint">${text}</span></div>${control}</div>${warn}
      </div>`;
  if (view.state === "off") {
    const text = view.proxied
      ? `Optional: ${host} already comes through Cloudflare's proxy. A tunnel is for a server that cannot take incoming connections.`
      : `Optional: brings ${host} to this server without an open port. A proxied DNS record works too.`;
    if (view.connect) return row(text, button("Connect Cloudflare", "fwEditCloudflare('', 'panelTunnel')"));
    const edit = view.editUrl ? `<a class="btn pa-small" href="${esc(view.editUrl)}" target="_blank" rel="noopener">Edit the token in Cloudflare ↗</a>` : "";
    return row(text, button("Set up", "setPanelTunnel(true)", view.problems.length > 0),
      view.problems.length ? paNeeds(view.problems, edit) : "");
  }
  const remove = button("Remove", "setPanelTunnel(false)", view.locked === true);
  const openFirst = view.locked ? " To remove it, set Panel access to Open first." : "";
  if (view.state === "unfinished") return row(`Its set-up or removal stopped part way.${openFirst}`, remove, paWarn("<p>Remove it, then set it up again.</p>"));
  const problems = [...view.state === "down" ? [`It is not running, so ${view.hostname} does not reach this server. The next repair starts it again.`] : [], ...view.problems];
  return row(`${view.state === "on" ? "Running" : "Set up"} for ${host}.${openFirst}`, remove,
    problems.length ? paWarn(problems.map((line) => `<p>${linkPanelSettings(commandsHtml(line))}</p>`).join("")) : "");
}

/**
 * Panel access: who can reach the panel's sign-in, as one choice of three; the
 * third is Cloudflare Access, the gate. Shown is the one in force and, at Open,
 * the one recommended: Access when it can be chosen, else the domain, with what
 * it still needs. The rest, and the offer of a tunnel, wait under Other choices.
 */
export function panelGateCard(view: FirewallPageState["panelGate"]): string {
  const pending = !("error" in view) && view.pending;
  const card = (body: string, wayBack: boolean) => `
    <div class="card" id="panel-gate-card"${pending ? " data-pending" : ""}>
      <div class="pa-head"><h2>Panel access</h2><p class="hint">Who can reach CloudPanel's sign-in.</p></div>${body}${wayBack ? `
      <p class="hint pg-way-back">${WAY_BACK}</p>` : ""}
    </div>`;
  if ("error" in view) return card(`<div class="alert pa-alert" role="alert">${esc(view.error)}</div>`, true);
  const leftover = view.leftover ? '<div class="notice pa-leftover" role="status">Cloudflare still has the Access application or origin-pull certificate of Cloudflare Access; the next repair deletes them.</div>' : "";
  const domainCan = view.level === "domain" || (Boolean(view.here && "plan" in view.here) && !view.domainProblems.length);
  const accessCan = view.level === "access" || (!view.pending && !view.problems.length);
  const levels: AccessLevel[] = [
    { id: "open", title: "Open", text: "CloudPanel's default. Anyone can reach the sign-in at this server's IP on port 8443.", on: view.level === "open", can: true, note: "" },
    {
      id: "domain", title: "Only through its domain",
      text: "The sign-in answers only at the panel's domain. Port 8443 takes nothing from outside this server.",
      on: view.level === "domain", can: domainCan, note: domainNote(view),
    },
    {
      id: "access", title: "Cloudflare Access",
      text: "The sign-in answers only at the panel's domain, through Cloudflare, which first emails a code to a panel user. Port 8443 takes nothing from outside this server.",
      on: view.level === "access", can: accessCan, note: accessNote(view),
    },
  ];
  const next = view.level !== "open" || view.pending ? null : accessCan ? "access" : "domain";
  const shown = levels.filter((level) => level.on || level.id === next).map((level) => ({ ...level, recommended: level.id === next }));
  const rest = levels.filter((level) => !level.on && level.id !== next);
  const reading = view.level === "open" && view.pending ? '<p class="hint pa-pending" role="status">Checking how this page reached the panel…</p>' : "";
  const offer = view.tunnel?.state === "off";
  return card(`${leftover}
      <div role="radiogroup" aria-label="Panel access">${accessLevels(shown)}${reading}${offer ? "" : tunnelRow(view.tunnel)}
      <details class="pa-more" id="panel-access-more"><summary>Other choices</summary>${accessLevels(rest)}${offer ? tunnelRow(view.tunnel) : ""}
      </details></div>`, view.on);
}

/** Hetzner has no prefilled token form, and a project's token page needs the project's id, which neither the API nor the metadata service gives. */
const HETZNER_CONSOLE = "https://console.hetzner.com/projects";

type ConnectedView = CloudConnectedView;
type Provider = "hetzner" | "netcup";
type ProviderView = FirewallPageState[Provider];

/** How a provider's card speaks, where the two differ. */
const CARD: Record<Provider, { name: string; title: string; intro: string; noun: string; on: string; sshFix: string }> = {
  hetzner: {
    name: "Hetzner", title: "Hetzner Cloud Firewall",
    intro: "Hetzner drops what these firewalls do not allow before it reaches this server.",
    noun: "firewall", on: "is attached too", sshFix: "",
  },
  netcup: {
    name: "netcup", title: "netcup firewall",
    intro: "netcup drops what these policies do not allow before it reaches this server.",
    noun: "policy", on: "is on this server too", sshFix: ", and check that no policy of yours blocks it",
  },
};

/**
 * Hetzner has no sign-in for other apps, so a token is pasted. The link leaves
 * the focus on the field, for a paste on coming back, which connects by itself.
 */
function connectDialog(serverName: string | null, replacing: boolean): string {
  const holder = serverName ? `<strong>${esc(serverName)}</strong>` : "this server";
  return `
  <dialog id="hz-connect-dialog" aria-labelledby="hz-connect-heading" onclose="resetHetznerConnect(this)" onpaste="pasteHetznerToken(event)"><form id="hetzner-token-form" onsubmit="connectHetzner(event)">
    <div class="dialog-header"><h2 id="hz-connect-heading">${replacing ? "Replace the Hetzner token" : "Connect Hetzner"}</h2></div>
    <ol class="hz-steps">
      <li><strong>Create a token in this server's project</strong>
        <p class="hint">Open the project that holds ${holder}, then Security → API tokens → Generate API token.<br>Give it any description and choose Read &amp; Write.</p>
        <a class="btn" href="${HETZNER_CONSOLE}" onclick="CLP_ROOT.getElementById('hetzner-token').focus()" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open Hetzner Console ↗</a></li>
      <li><label for="hetzner-token"><strong>Paste the token here</strong></label>
        <p class="hint" id="hz-connect-status" role="status">This dialog closes once Hetzner accepts it.</p>
        <div class="form-field hz-token-field">
          <input id="hetzner-token" name="token" type="password" autocomplete="new-password" spellcheck="false" required></div></li>
    </ol>
    <div class="alert hz-connect-error" id="hz-connect-error" role="alert" hidden></div>
    <div class="actions dialog-actions"><button class="btn" type="button" onclick="this.closest('dialog').close()">Cancel</button><button class="btn btn-primary" type="submit">Connect</button></div>
  </form></dialog>`;
}

/**
 * netcup's device sign-in: the page fills in the link, then waits for netcup.
 * The link carries the code, but netcup may ask for it all the same.
 */
const NETCUP_DIALOG = `
  <dialog id="nc-connect-dialog" aria-labelledby="nc-connect-heading" onclose="stopNetcupConnect()"><form method="dialog">
    <div class="dialog-header"><h2 id="nc-connect-heading">Connect netcup</h2></div>
    <ol class="hz-steps">
      <li><strong>Sign in to netcup</strong>
        <p class="hint">Use the customer number of the account that holds this server.</p>
        <a class="btn" id="nc-connect-link" href="${NETCUP_HOST}/" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open netcup ↗</a>
        <p class="hint">If netcup asks for a code, enter <strong class="nc-code" id="nc-connect-code"></strong>.</p></li>
      <li><strong>Grant access</strong>
        <p class="hint">netcup then asks you to grant access. This dialog closes once you have.</p></li>
    </ol>
    <p class="hint nc-connect-status" id="nc-connect-status" role="status">Waiting for netcup…</p>
    <div class="alert hz-connect-error" id="nc-connect-error" role="alert" hidden></div>
    <div class="actions dialog-actions"><button class="btn" type="button" onclick="this.closest('dialog').close()">Cancel</button></div>
  </form></dialog>`;

/** The review a cloud firewall switch or a Panel access choice opens. */
const REVIEW_DIALOG = `
  <dialog id="hz-review" aria-labelledby="hz-review-title"><form method="dialog">
    <div class="dialog-header"><h2 id="hz-review-title"></h2></div>
    <p id="hz-review-text"></p>
    <div id="hz-review-lists"></div>
    <div class="notice hz-review-warn" id="hz-review-warn" hidden></div>
    <p class="hint" id="hz-review-way-back" hidden></p>
    <div class="form-field" id="hz-review-typed-field" hidden>
      <label for="hz-review-typed">Type <strong id="hz-review-typed-word"></strong> to confirm</label>
      <input id="hz-review-typed" autocomplete="off" autocapitalize="off" spellcheck="false">
    </div>
    <div class="actions dialog-actions">
      <button class="btn" type="button" onclick="this.closest('dialog').close('cancel')">Cancel</button>
      <button class="btn btn-primary" id="hz-review-accept" value="accept" type="submit">Turn on</button>
    </div>
  </form></dialog>`;

/** Confirmation dialog for Cloudflare edge defaults approval, updates, and guarded per-zone changes. */
const EDGE_REVIEW_DIALOG = `
  <dialog id="fw-edge-review-dialog" class="fw-edge-review-dialog" aria-labelledby="fw-edge-review-title">
    <div class="dialog-header"><h2 id="fw-edge-review-title">Review Cloudflare edge changes</h2></div>
    <p id="fw-edge-review-text"></p>
    <div class="notice fw-edge-review-warnings" id="fw-edge-review-warnings" hidden></div>
    <div class="fw-edge-review-zones" id="fw-edge-review-zones"></div>
    <div class="actions dialog-actions">
      <button class="btn" type="button" onclick="this.closest('dialog').close()">Cancel</button>
      <button class="btn btn-primary" id="fw-edge-review-confirm" type="button" onclick="fwConfirmEdge()">Confirm</button>
    </div>
  </dialog>`;

const warnLines = (lines: string[]) => lines.map((line) => `<p class="hint tone-warn">${esc(line)}</p>`).join("");

const terminalStill = (view: ConnectedView) => view.terminal
  ? ` <a href="${mountPath("terminal")}/">Terminal</a> works without it.` : "";

const sshSwitch = (view: ConnectedView) => view.rules ? Boolean(view.rules.ssh) : view.sshClosed.length > 0;

/** The ports the addon's rule holds, with its switch on, then those that are closed, with one to open them. */
function sshRow(provider: Provider, view: ConnectedView): string {
  if (!sshSwitch(view)) return "";
  const { noun, sshFix } = CARD[provider];
  const row = (list: number[], on: boolean, hint: string, spare = false) => {
    const ports = esc(list.join(", "));
    return `
      <div class="pv-row">
        <div><h3>SSH on port ${ports}</h3>${hint}</div>
        <label class="switch"><input type="checkbox" aria-label="SSH on port ${ports}" data-ports="${ports}"${spare ? ` data-spare="${noun}"` : ""} ${on ? "checked" : ""} ${view.blocked ? "disabled" : ""} onchange="setCloudSsh(this, '${provider}')"><span></span></label>
      </div>`;
  };
  const held = view.rules?.ssh;
  const page = `CloudPanel's <a href="/admin/firewall">Firewall</a> page`;
  const shut = held?.ports.filter((port) => view.sshClosed.includes(port)) ?? [];
  const closed = view.sshClosed.filter((port) => !shut.includes(port));
  return (held ? row(held.ports, true, shut.length
    ? `<p class="hint tone-warn">Port ${esc(shut.join(", "))} is closed. ${view.rules!.current ? `Allow it on ${page}${sshFix}.` : "The next repair opens it."}${terminalStill(view)}</p>`
    : `<p class="hint">Open to the addresses ${page} allows.${held.spare ? ` A ${noun} of yours opens it too.` : ""}</p>`, held.spare) : "")
    + (closed.length ? row(closed, false, `<p class="hint tone-note">Closed. Site users need it for SFTP.${terminalStill(view)}</p>`) : "");
}

function problems(provider: Provider, view: ConnectedView): string {
  // Beside firewalls of the operator's the SSH switch opens it; otherwise only CloudPanel's own rules can.
  const ports = sshSwitch(view) ? [] : view.sshClosed;
  const blocked = view.blocked ? `<div class="notice" role="status">${esc(view.blocked)}</div>` : "";
  const ssh = ports.length
    ? taskNotice({
      title: `SSH is closed on port ${esc(ports.join(", "))}`,
      text: `Site users need it for SFTP. Allow the port on CloudPanel's <a href="/admin/firewall">Firewall</a> page${CARD[provider].sshFix}.${terminalStill(view)}`,
    })
    : "";
  const all = blocked + ssh + (view.rangesProblem ? `<div class="notice" role="status">${esc(view.rangesProblem)}</div>` : "");
  return all ? `<div class="pv-notices">${all}</div>` : "";
}

const SITES_SWITCH_HINT = "Ports 80 and 443 answer only Cloudflare, so a site must be proxied through it.";

/** The sites switch, then one line on this server: what else is on it, CloudPanel's own rules, and port 8443, which follows Panel access. */
function connectedBody(provider: Provider, view: ConnectedView, where: string): string {
  const words = CARD[provider];
  const info = view.roles.web;
  const notes = warnLines([
    ...info.stillOpen.map((line) => `${line} Until that changes, this ${words.noun} has no effect.`),
    ...(info.current ? [] : ["Its rules differ from Cloudflare's list; the next repair puts them back."]),
    ...(info.on && info.open ? [`${info.open} ${words.on} and lets anyone in; the next repair takes it off.`] : []),
  ]);
  const fwName = (name: string) => `<span class="hz-fw-name">${esc(name)}</span>`;
  const attached = [...(info.on && info.firewall ? [info.firewall] : []), ...view.others].map(fwName);
  const others = attached.length ? ` On it: ${attached.join(", ")}.` : "";
  const open = info.open && !info.on ? ` ${fwName(info.open)} keeps ports 80 and 443 open to anyone.` : "";
  const keeps = view.rules && (view.rules.ssh ? view.rules.ssh.ports.some((port) => !view.sshClosed.includes(port)) && "SSH" : "CloudPanel's Firewall rules");
  const rules = keeps ? ` ${fwName(view.rules!.name)} keeps ${keeps} open.` : "";
  const panel = view.panel.open
    ? ` Port 8443 follows <a href="#panel-gate-card">Panel access</a>: ${fwName(view.panel.open)} lets anyone reach it.`
    : ` Port 8443 follows <a href="#panel-gate-card">Panel access</a>.`;
  const drift = warnLines([
    ...(view.rules && !view.rules.current ? [`${view.rules.name} differs from CloudPanel's Firewall rules; the next repair puts them back.`] : []),
    ...view.panel.drift,
  ]);
  return `${problems(provider, view)}
      <div class="pv-row">
        <div><h3>${SITES_SWITCH}</h3><p class="hint">${SITES_SWITCH_HINT}</p>${notes}</div>
        <label class="switch"><input id="${provider}-web" type="checkbox" aria-label="${SITES_SWITCH}" ${info.on ? "checked" : ""} ${view.blocked ? "disabled" : ""} onchange="setCloud(this, '${provider}')"><span></span></label>
      </div>${sshRow(provider, view)}
      <div class="pv-status"><p class="hint">${where}${others}${open}${rules}${panel}</p>${drift}</div>`;
}

/** A connected provider's card until it answers: the switch as last seen, which cannot be changed yet. */
function pendingBody(provider: Provider, view: CloudPendingView): string {
  return `
      <div class="pv-row">
        <div><h3>${SITES_SWITCH}</h3><p class="hint">${SITES_SWITCH_HINT}</p></div>
        <label class="switch"><input type="checkbox" aria-label="${SITES_SWITCH}" ${view.web ? "checked" : ""} disabled><span></span></label>
      </div>
      <div class="pv-status"><p class="hint" role="status" data-pending>Reading ${CARD[provider].name}…</p></div>`;
}

/** A provider's card: title, what it does and its sign-in on one row, then the switch and one line on this server. */
function providerCard(provider: Provider, lead: string, actions: string, body: string, dialogs: string): string {
  return `
    <div class="card hz-card" id="${provider}-card">
      <div class="pv-head"><div class="pv-title"><h2>${CARD[provider].title}</h2><p class="hint">${CARD[provider].intro}</p>${lead}</div>${actions ? `<div class="actions pv-actions">${actions}</div>` : ""}</div>${body}
    </div>${dialogs}`;
}

/** The Hetzner Cloud Firewall card: connect a token in a dialog, then the sites switch. */
function hetznerCard(view: FirewallPageState["hetzner"]): string {
  const openConnect = "CLP_ROOT.getElementById('hz-connect-dialog').showModal()";
  const tokenButtons = `<button class="btn" type="button" onclick="${openConnect}">Replace token</button><button class="btn btn-danger" type="button" onclick="removeHetznerToken()">Remove token</button>`;
  if (view.state === "absent") return "";
  if (view.state === "disconnected") {
    const holder = view.serverName ? `<strong>${esc(view.serverName)}</strong>` : "this server";
    return providerCard("hetzner", `<p class="hint">Connect an API token from the Hetzner project that holds ${holder}, then turn on ${SITES_SWITCH}.</p>`,
      `<button class="btn btn-primary" type="button" onclick="${openConnect}">Connect Hetzner</button>`, "", connectDialog(view.serverName, false));
  }
  if (view.state === "error") {
    return providerCard("hetzner", "", view.connected ? tokenButtons : "", `<div class="alert pv-alert" role="alert">${esc(view.error)}</div>`, view.connected ? connectDialog(null, true) : "");
  }
  if (view.state === "pending") return providerCard("hetzner", "", tokenButtons, pendingBody("hetzner", view), connectDialog(null, true));
  return providerCard("hetzner", "", tokenButtons, connectedBody("hetzner", view, `This server is ${esc(view.serverName)} in its Hetzner project.`), connectDialog(view.serverName, true));
}

/** The netcup firewall card: sign in to netcup and grant access, then the sites switch. */
function netcupCard(view: FirewallPageState["netcup"]): string {
  const signInButtons = `<button class="btn" type="button" onclick="startNetcupConnect()">Connect again</button><button class="btn btn-danger" type="button" onclick="removeNetcupSignIn()">Disconnect</button>`;
  if (view.state === "absent") return "";
  if (view.state === "disconnected") {
    const address = view.address ? ` (<strong>${esc(view.address)}</strong>)` : "";
    return providerCard("netcup", `<p class="hint">Sign in to the netcup account that holds this server${address}, then turn on ${SITES_SWITCH}.</p>`,
      `<button class="btn btn-primary" type="button" onclick="startNetcupConnect()">Connect netcup</button>`, "", NETCUP_DIALOG);
  }
  if (view.state === "error") return providerCard("netcup", "", view.connected ? signInButtons : "", `<div class="alert pv-alert" role="alert">${esc(view.error)}</div>`, NETCUP_DIALOG);
  if (view.state === "pending") return providerCard("netcup", "", signInButtons, pendingBody("netcup", view), NETCUP_DIALOG);
  return providerCard("netcup", "", signInButtons, connectedBody("netcup", view, `This server is ${esc(view.serverName)} at netcup.`), NETCUP_DIALOG);
}

export function panelGateAttention(view: FirewallPageState["panelGate"]): "bad" | "warn" | undefined {
  if ("error" in view) return "bad";
  const tunnel = view.tunnel;
  const tunnelWarn = Boolean(tunnel && (tunnel.state === "down" || tunnel.state === "unfinished" || (tunnel.state === "on" && tunnel.problems.length > 0)));
  if ((view.on && view.drift.length > 0) || view.leftover || tunnelWarn) return "warn";
  return undefined;
}

function edgeAttention(view: FirewallPageState["cloudflareEdge"]): "bad" | "warn" | undefined {
  if ("error" in view) return "bad";
  if (!view.connected) return undefined;
  if (view.zones.some((zone) => zone.status === "error" || zone.status === "conflict")) return "bad";
  if (view.zones.some((zone) => zone.status === "needs_review") || view.needsApproval || Boolean(view.migrationNote)) return "warn";
  return undefined;
}

function cloudProviderAttention(view: ProviderView): "bad" | "warn" | undefined {
  if (view.state === "error") return "bad";
  if (view.state !== "connected") return undefined;
  if (
    view.blocked
    || view.sshClosed.length > 0
    || view.rangesProblem
    || (view.rules && !view.rules.current)
    || view.roles.web.stillOpen.length > 0 || !view.roles.web.current || (view.roles.web.on && Boolean(view.roles.web.open))
    || view.panel.drift.length > 0
  ) return "warn";
  return undefined;
}

function sitesAttention(state: FirewallPageState): "bad" | "warn" | undefined {
  const visitorIp = state.visitorIp.problem || (state.visitorIp.enabled && !state.visitorIp.applied) ? "warn" : undefined;
  const tones = [visitorIp, cloudProviderAttention(state.netcup), cloudProviderAttention(state.hetzner)];
  if (tones.includes("bad")) return "bad";
  return tones.includes("warn") ? "warn" : undefined;
}

function visitorIpCard(state: FirewallPageState["visitorIp"], lock: LockState): string {
  const line = state.problem
    ? `${badgeHtml("Unknown", "warn")} <span>${commandsHtml(state.problem)}</span>`
    : state.enabled && !state.applied
      ? `${badgeHtml("Not applied", "warn")} <span>${RUN_REPAIR}</span>`
      : "";
  const locked = lock !== "unlocked" && state.enabled;
  const lockHint = lock === "damaged"
    ? `<p class="hint tone-warn">Root's lock file cannot be trusted, so this switch can go on but not off. Run ${commandHtml("clp-addons lock")} as root to see how to fix it.</p>`
    : locked
      ? `<p class="hint">Locked by root: it can go on but not off. To unlock, run ${commandHtml("clp-addons unlock firewall")} as root.</p>`
      : "";
  return `
    <div class="card split-card cf-policy" id="visitor-ip-card">
      <div><h2>Cloudflare visitor IPs</h2>
        <p class="hint">Site access logs and PHP get the visitor's IP from Cloudflare's proxy or a Cloudflare Tunnel on this server, never from other remote clients. When off, they get Cloudflare's or the tunnel's address.</p>
        <p class="hint">Error logs, Cloudflare-only access and CloudPanel's IP rules always see the connecting address, so put a vhost's IP rules in its first server block, not in the one on port 8080.</p>
        ${line ? `<p class="fw-status">${line}</p>` : ""}${lockHint}</div>
      <label class="switch"><input id="visitor-ip-switch" type="checkbox" aria-label="Cloudflare visitor IPs" ${state.enabled ? "checked" : ""} ${locked ? "disabled" : ""} onchange="setVisitorIp(this)"><span></span></label>
    </div>`;
}

function cloudflareConnectionsCard(cf: FirewallPageState["cloudflare"]): string {
  const rows = cf.connections.map((connection) => cloudflareConnectionRowHtml(connection, {
    prefix: "fw-cf",
    onEdit: "fwEditCloudflare",
    onRemove: "fwRemoveCloudflare",
  })).join("");
  const body = cf.connections.length
    ? `<div class="dns-setting-list">${rows}</div>`
    : `<div class="hz-connect"><p class="hint">Connect a Cloudflare API token once. DNS and Firewall share the same connections.</p>
        <button class="btn btn-primary" type="button" onclick="fwEditCloudflare('')">Connect Cloudflare</button></div>`;
  const headerButton = cf.connections.length
    ? '<button class="btn" type="button" onclick="fwEditCloudflare(\'\')">Add Cloudflare connection</button>'
    : "";
  return `
    <div class="card hz-card" id="fw-cf-card">
      <div class="card-header"><div><h2>Cloudflare connections</h2>
        <p class="hint">Shared with DNS. Used by Cloudflare edge defaults and Cloudflare Access for the panel.</p></div>${headerButton}</div>
      ${body}
    </div>`;
}

function formatUtcShort(iso: string | null): string {
  if (!iso) return "";
  return `${iso.replace("T", " ").slice(0, 16)} UTC`;
}

function zoneCurrentSummary(zone: EdgeZoneStatus): string {
  const parts: string[] = [];
  if (zone.current.ssl) parts.push(zone.current.ssl);
  if (zone.current.alwaysHttps) parts.push(`Always HTTPS ${zone.current.alwaysHttps.toLowerCase()}`);
  const rules = [
    zone.current.acmeRule && "Let's Encrypt",
    zone.current.webmailRule && "webmail",
    zone.current.skipIps && zone.current.skipIps.length > 0 && `WAF skip (${zone.current.skipIps.length})`,
  ].filter(Boolean);
  const sub = rules.length ? `<span class="hint">${esc(`Rules: ${rules.join(", ")}`)}</span>` : "";
  if (parts.length || sub) return `${esc(parts.join(" · "))}${sub}`;
  // Settings left as they are in Cloudflare are not read, so a zone in sync can have none to show.
  const read = Object.keys(zone.current).length > 0 || (zone.checkedAt && !zone.error);
  return `<span class="tone-muted">${read ? "No rules from these defaults" : "Not read"}</span>`;
}

const ZONE_LABELS: Record<EdgeZoneStatus["status"], [string, "ok" | "warn" | "bad"]> = {
  error: ["Error", "bad"], conflict: ["Conflict", "bad"], needs_review: ["Needs review", "warn"], pending: ["Pending", "warn"], synced: ["In sync", "ok"],
};

const zoneLabel = (zone: EdgeZoneStatus, approved: boolean): [string, "ok" | "warn" | "bad"] =>
  zone.status === "pending" && !approved ? ["Waiting approval", "warn"] : ZONE_LABELS[zone.status];

function zoneStatusCell(zone: EdgeZoneStatus, approved: boolean): string {
  const badge = badgeHtml(...zoneLabel(zone, approved));
  if (zone.status === "error") {
    return `${badge}<span class="hint fw-edge-clamp" title="${esc(zone.error ?? "")}">${esc(zone.error ?? "Read failed")}</span>`;
  }
  const stale = zone.error ? `<span class="hint fw-edge-clamp" title="${esc(zone.error)}">${esc(`Last check failed: ${zone.error}`)}</span>` : "";
  if (zone.status === "conflict") {
    const first = zone.conflicts[0] ?? "Conflicting Cloudflare rules";
    return `${badge}<span class="hint fw-edge-clamp" title="${esc(first)}">${esc(first)}</span>${stale}`;
  }
  if (zone.status === "needs_review") {
    const guarded = zone.changes.find((change) => change.destructive || change.conflict);
    const reason = guarded?.reason ?? `${plural(zone.changes.length, "change")} require confirmation`;
    return `${badge}<span class="hint fw-edge-clamp" title="${esc(reason)}">${esc(reason)}</span>${stale}`;
  }
  if (zone.status === "pending") {
    const count = plural(zone.changes.length, "change");
    const hint = !zone.changes.length ? "Not checked against the current defaults yet"
      : approved ? `${count} pending` : `${count} wait for approval`;
    return `${badge}<span class="hint">${esc(hint)}</span>`;
  }
  const extra = zone.zoneStatus !== "active" ? `<span class="hint">Zone ${esc(zone.zoneStatus)}</span>` : "";
  return `${badge}${extra}`;
}

const reviewable = (zone: EdgeZoneStatus, approved: boolean) => approved && !zone.zoneChoices?.length && (zone.status === "needs_review" || zone.status === "pending");

function zoneActionCell(zone: EdgeZoneStatus, approved: boolean): string {
  if (zone.zoneChoices && zone.zoneChoices.length > 0) {
    const opts = ['<option value="">Choose connection…</option>']
      .concat(zone.zoneChoices.map((choice) =>
        `<option value="${esc(`${choice.connectionId}/${choice.zoneId}`)}">${esc(choice.label)}</option>`))
      .join("");
    return `<select class="fw-edge-choice" aria-label="Choose Cloudflare connection for ${esc(zone.zoneName)}" onchange="fwChooseEdgeZone('${esc(zone.zoneName)}', this)">${opts}</select>`;
  }
  if (reviewable(zone, approved)) {
    return `<button class="btn" type="button" onclick="fwReviewEdgeZones(['${esc(zone.zoneKey)}'])">Review</button>`;
  }
  return "";
}

/** On a phone the status is a word after the name, and a zone in sync is one line until it is opened. */
function zoneNameCell(zone: EdgeZoneStatus, approved: boolean, singleConn: boolean): string {
  const [label, tone] = zoneLabel(zone, approved);
  const account = [singleConn ? "" : zone.connectionLabel, zone.accountName].filter(Boolean).map((part) => esc(part!)).join(" · ");
  const more = zone.status === "synced" && !zone.error && !zone.zoneChoices?.length
    ? `<button class="fw-edge-more" type="button" aria-expanded="false" aria-label="Account and settings of ${esc(zone.zoneName)}" onclick="fwToggleEdgeZone(this)"></button>` : "";
  return `<div class="fw-edge-zone-name"><strong>${esc(zone.zoneName)}</strong> <span class="fw-edge-zone-state tone-${tone}">${label}</span></div>${account ? `<span class="hint">${account}</span>` : ""}${more}`;
}

/** Zones that wait for the operator come first, so a long list does not hide them; each group is by name. */
const ZONE_ORDER: Record<EdgeZoneStatus["status"], number> = { conflict: 0, needs_review: 0, error: 1, pending: 2, synced: 3 };

function edgeLogRow(entry: EdgeLogEntry): string {
  const before = entry.before ? `<span class="hint">Was: ${esc(entry.before)}</span>` : "";
  return `<tr>
    <td data-label="Time" class="fw-edge-log-time"><span class="hint">${esc(formatUtcShort(entry.at))}</span></td>
    <td data-label="Zone"><strong>${esc(entry.zone)}</strong><span class="hint">${esc(entry.cause)}</span></td>
    <td data-label="Change">${esc(entry.subject)}: ${esc(entry.detail)}${before}</td>
  </tr>`;
}

function cloudflareEdgePanel(edge: FirewallPageState["cloudflareEdge"], cf: FirewallPageState["cloudflare"], now = Date.now()): string {
  if ("error" in edge) {
    return `<div class="card hz-card" id="fw-edge-card"><h2>Cloudflare edge</h2><div class="alert" role="alert">${esc(edge.error)}</div></div>${cloudflareConnectionsCard(cf)}`;
  }

  // Unconfigured state: focused first-run card without empty tables or forms.
  if (!edge.connected) {
    return `
      <div class="card split-card" id="fw-edge-card">
        <div><h2>Cloudflare edge defaults</h2>
          <p class="hint">Set SSL/TLS mode, Always Use HTTPS, Full SSL rules for Let's Encrypt and webmail, and WAF skip IPs once for the zones of all your sites.</p>
          <p class="hint">Once you approve them, every zone with a site here is kept at them, new ones included. Your other zones are left alone. Destructive changes and rule conflicts still ask first.</p></div>
        <button class="btn btn-primary" type="button" onclick="fwEditCloudflare('')">Connect Cloudflare</button>
      </div>`;
  }

  const singleConn = cf.connections.length <= 1;
  const migrationBanner = edge.migrationNote
    ? `<div class="notice fw-edge-notice" role="status">${esc(edge.migrationNote)}</div>`
    : "";

  const waiting = edge.waitUntil > now
    ? `<div class="notice" id="fw-edge-wait" role="status">Cloudflare asked this server to wait until ${waitClock(edge.waitUntil)} UTC. Checks resume after that; zones below show what was last read.</div>`
    : "";

  const headerStatus = edge.approved
    ? `<p class="hint fw-edge-status-hint">Applies to every zone with a site here, new ones too. Destructive changes and conflicts ask first.</p>`
    : `<p class="hint fw-edge-status-hint">Firewall writes nothing to Cloudflare until you approve these defaults once. After that it keeps every zone with a site here at them, new ones included, even when a setting is changed in Cloudflare. Your other zones are left alone. SSL downgrades, disabling HTTPS, rule removals and conflicts still ask first.</p>`;

  const headerActions = edge.approved
    ? `<div class="actions fw-edge-header-actions">
        <button class="btn" type="button" onclick="fwPauseEdge()">Pause automatic</button>
      </div>`
    : "";

  const sslOptions = ['<option value="">Leave as it is</option>']
    .concat(Object.entries(SSL_LABELS).map(([value, label]) =>
      `<option value="${value}"${edge.defaults.ssl === value ? " selected" : ""}>${label}</option>`))
    .join("");
  const httpsVal = edge.defaults.alwaysHttps === null ? "" : edge.defaults.alwaysHttps ? "on" : "off";

  const defaultsCard = `
    <div class="card hz-card" id="fw-edge-card">
      <div class="card-header">
        <div><div class="fw-edge-title-row"><h2>Cloudflare edge defaults</h2>${edge.approved ? `<span class="hint fw-edge-approved">Approved${edge.approvedAt ? ` ${esc(formatUtcShort(edge.approvedAt))}` : ""}</span>` : badgeHtml("Not approved", "warn")}</div>${headerStatus}</div>
        ${headerActions}
      </div>
      ${migrationBanner}
      <form id="fw-edge-form" onsubmit="fwSaveEdgeForm(event)">
        <div class="form-grid fw-edge-grid">
          <div class="form-field">
            <label for="fw-edge-ssl">SSL/TLS mode</label>
            <select id="fw-edge-ssl" name="ssl">${sslOptions}</select>
          </div>
          <div class="form-field">
            <label for="fw-edge-https">Always Use HTTPS</label>
            <select id="fw-edge-https" name="alwaysHttps">
              <option value=""${httpsVal === "" ? " selected" : ""}>Leave as it is</option>
              <option value="on"${httpsVal === "on" ? " selected" : ""}>On</option>
              <option value="off"${httpsVal === "off" ? " selected" : ""}>Off</option>
            </select>
          </div>
        </div>
        <div class="fw-edge-switches">
          <label class="fw-edge-switch-row">
            <span class="switch"><input type="checkbox" name="acmeFullSsl" ${edge.defaults.acmeFullSsl ? "checked" : ""}><span></span></span>
            <span><strong>Full SSL for Let's Encrypt checks</strong><span class="hint">Lets a proxied site issue and renew certificates over HTTP-01 while Full (strict) and Cloudflare-only access are on.</span></span>
          </label>
          <label class="fw-edge-switch-row">
            <span class="switch"><input type="checkbox" name="webmailFullSsl" ${edge.defaults.webmailFullSsl ? "checked" : ""}><span></span></span>
            <span><strong>Full SSL for webmail hosts</strong><span class="hint">Uses Full SSL for proxied <code>webmail.*</code> hostnames whose origin is a mail server.</span></span>
          </label>
        </div>
        <div class="form-field fw-edge-skip-field">
          <label for="fw-edge-skip">Skip the firewall for</label>
          <textarea id="fw-edge-skip" name="skipFirewallIps" rows="2" placeholder="203.0.113.7">${esc(edge.defaults.skipFirewallIps.join("\n"))}</textarea>
          <div class="hint">Optional. One IP per line, such as a MainWP Dashboard. Skips Super Bot Fight Mode and managed WAF rules; Cloudflare cannot skip the free Bot Fight Mode.</div>
        </div>
        <div class="actions fw-edge-form-actions">
          ${edge.approved
            ? '<button class="btn btn-primary" type="submit">Review and save changes</button>'
            : '<button class="btn" type="button" onclick="fwSaveEdge(false)">Save draft</button><button class="btn btn-primary" type="submit">Review and approve defaults</button>'}
        </div>
      </form>
    </div>`;

  const earlier = edge.zones.filter((zone) => zone.checkedAt && edge.checkedAt && zone.checkedAt < edge.checkedAt).length;
  const checkedText = edge.checkedAt ? `Checked ${formatUtcShort(edge.checkedAt)}${earlier ? `, ${earlier} of them earlier` : ""}` : "Not checked yet";
  const picks = edge.zones.filter((zone) => reviewable(zone, edge.approved)).length > 1;
  const pickRow = ` tabindex="0" aria-selected="false" onclick="toggleSiteSelection(event, this, fwPaintEdgePicks)" onkeydown="toggleSiteSelection(event, this, fwPaintEdgePicks)"`;
  const pickCell = (zone: EdgeZoneStatus) => `
      <td class="site-select">${reviewable(zone, edge.approved) ? `<input class="site-checkbox" type="checkbox" autocomplete="off" onchange="fwPaintEdgePicks()" aria-label="Select ${esc(zone.zoneName)}">` : ""}</td>`;
  const zoneRows = [...edge.zones].sort((a, b) => ZONE_ORDER[a.status] - ZONE_ORDER[b.status] || compareAscii(a.zoneName, b.zoneName)).map((zone) => `
    <tr data-zone-key="${esc(zone.zoneKey)}"${picks && reviewable(zone, edge.approved) ? pickRow : ""}>${picks ? pickCell(zone) : ""}
      <td class="site-cell">${zoneNameCell(zone, edge.approved, singleConn)}</td>
      <td data-label="Current edge">${zoneCurrentSummary(zone)}</td>
      <td data-label="Status">${zoneStatusCell(zone, edge.approved)}</td>
      <td data-label="Action" class="action-cell">${zoneActionCell(zone, edge.approved)}</td>
    </tr>`).join("");

  const zonesCard = `
    <div class="card card-table" id="fw-edge-zones-card">
      <div class="card-header${picks ? " toolbar" : ""}">
        <div class="fw-edge-zones-title">
          <div><h2>Cloudflare zones</h2><p class="hint">${esc([edge.zones.length ? `${plural(edge.zones.length, "zone")} · ${checkedText}` : checkedText, edge.approved && edge.unread ? `${edge.unread} more to read in the next checks` : ""].filter(Boolean).join(" · "))}</p></div>
          <button class="btn" type="button" onclick="fwCheckEdge()">Check now</button>
        </div>
        ${picks ? `<div class="fw-edge-zones-picks" role="group" aria-label="Selected zones">
          <button class="btn mobile-select-all" id="fw-edge-pick-all-btn" type="button" onclick="fwPickEdgeZones(!this.dataset.every)">Select all</button>
          <span class="toolbar-note" id="fw-edge-picked" data-short="">No zones selected</span>
          <button class="btn" id="fw-edge-review-picked" type="button" disabled onclick="fwReviewPickedZones()">Review selected</button>
        </div>` : ""}
      </div>
      ${edge.zones.length
        ? `<div class="table-scroll"><table class="fleet-table fw-edge-zone-table">
            <thead><tr>${picks ? '<th scope="col" class="site-select"><input id="fw-edge-pick-all" type="checkbox" autocomplete="off" onchange="fwPickEdgeZones(this.checked)" aria-label="Select every zone that waits for review"></th>' : ""}<th scope="col">Zone</th><th scope="col">Current edge</th><th scope="col">Status</th><th scope="col" class="action-cell">Action</th></tr></thead>
            <tbody>${zoneRows}</tbody>
          </table></div>`
        : '<div class="empty">No zones read yet. Choose Check now to read the Cloudflare zones of your sites.</div>'}
    </div>`;

  const logCard = edge.log.length
    ? `<details class="card fw-edge-log-details" id="fw-edge-log">
        <summary><strong>Recent edge changes</strong><span class="hint">${plural(edge.log.length, "change")}</span></summary>
        <div class="table-scroll"><table class="fleet-table fw-edge-log-table"><tbody>${edge.log.slice(0, 20).map(edgeLogRow).join("")}</tbody></table></div>
      </details>`
    : "";

  return `${waiting}${defaultsCard}${zonesCard}${logCard}${cloudflareConnectionsCard(cf)}`;
}

/** What a provider's firewall already holds for every site, as last read against a list that could be read; the switches below stay as they are. */
function providerNote(provider: Provider, view: ProviderView): string {
  if (view.state === "absent") return "";
  const holds = view.state === "connected" && !view.blocked && !view.rangesProblem
    && view.roles.web.on && view.roles.web.current && !view.roles.web.open && !view.roles.web.stillOpen.length;
  const link = `<a href="#${provider}-card">${CARD[provider].name}'s firewall</a>`;
  const line = holds ? `${link} already admits only Cloudflare on ports 80 and 443 for every site.`
    : view.state === "pending" && view.web ? `Reading ${link}…` : "";
  return `<p class="hint cf-provider-note" id="${provider}-note"${line ? "" : " hidden"}>${line}</p>`;
}

/** What a provider's answer adds to a page drawn before it: its note, card and dialog, and the mark on the Sites tab. */
export function providerReply(provider: Provider, view: Exclude<ProviderView, CloudPendingView>): { html: string; attention?: "bad" | "warn" } {
  const card = provider === "hetzner" ? hetznerCard(view as FirewallPageState["hetzner"]) : netcupCard(view as FirewallPageState["netcup"]);
  return { html: `${providerNote(provider, view)}${card}`, attention: cloudProviderAttention(view) };
}

/** The inside of the sites card, which a change repaints alone: the rest of the page stays as it is. */
export function cloudflareSitesCard(state: Pick<FirewallPageState, "sites" | "forgeable">): string {
  const enabled = state.sites.filter((site) => site.enabled).length;
  const total = state.sites.length;
  const summary = `${enabled} of ${total} are Cloudflare only`;
  // From six sites the count shares the search's row; below that it stays under the title.
  const filter = fleetFilterHtml({ count: total, summary: `${plural(total, "site")} · ${enabled} Cloudflare only` })
    .replace('<span class="hint" id="fleet-summary"', `${OFF_ONLY_HTML}$&`);
  const rows = state.sites.map((site) => `
    <tr data-domain="${esc(site.domain)}" data-enabled="${site.enabled}" data-show="${site.enabled ? "on" : "off"}" data-sort-enabled="${site.enabled ? "on" : "off"}" tabindex="0" aria-selected="false" onclick="toggleSiteSelection(event, this)" onkeydown="toggleSiteSelection(event, this)">
      <td class="site-select"><input class="site-checkbox" type="checkbox" onchange="paintFleetSelection()" aria-label="Select ${esc(site.domain)}"></td>
      <td class="site-cell"><span class="site-name">${esc(site.domain)}</span></td>
      <td class="action-cell" data-label="Cloudflare only">
        <label class="switch"><input class="site-switch" id="cf-switch-${esc(site.domain)}" type="checkbox" aria-label="Cloudflare-only access for ${esc(site.domain)}" ${site.enabled ? "checked" : ""} onchange="setOne(this)"><span></span></label>
      </td>
    </tr>`).join("");

  return `${total === 0
        ? '<div class="empty">No sites found in CloudPanel.</div>'
        : `<div class="card-header toolbar">
            <div><h2>Cloudflare only</h2><p class="hint cf-intro">A site that is on answers only through Cloudflare's proxy, not through a Cloudflare Tunnel.</p>${
              state.forgeable ? `<p class="hint tone-warn">Anyone can get past this by forging their IP. Turn on <a href="/addons/system-tweaks/#tweak-blockForgedRealIp">Block forged visitor IPs</a> in System Tweaks.</p>` : ""}${filter ? "" : `<p class="hint" id="cf-summary">${esc(summary)}</p>`}</div>
            ${FLEET_SELECTION_HTML}
            <div class="actions toolbar-actions">
              <button class="btn" id="enable-selected" type="button" disabled data-needs-selection onclick="setSelectedSites(true)">Enable selected</button>
              <button class="btn" id="disable-selected" type="button" disabled data-needs-selection onclick="setSelectedSites(false)">Disable selected</button>
            </div>
          </div>
          ${filter}
          <div class="table-scroll"><table class="fleet-table cloudflare-site-table">
            <thead><tr>
              <th scope="col" class="site-select"><input id="select-all" type="checkbox" onchange="selectAllSites(this.checked)" aria-label="Select all sites"></th>
              <th scope="col" data-sort="domain">Site</th><th scope="col" class="action-cell" data-sort="enabled">Cloudflare only</th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table></div>
          ${FLEET_FOOTER_HTML}`}`;
}

export function dashboardView(state: FirewallPageState, lock: LockState = "unlocked"): string {
  const total = state.sites.length;
  const sitesPanel = `${providerNote("netcup", state.netcup)}${providerNote("hetzner", state.hetzner)}
    <div class="card card-table" id="cf-sites-card">
      ${cloudflareSitesCard(state)}
    </div>
    <div class="card split-card cf-policy">
      <div><h2>Enable on new sites</h2>
        <p class="hint">A site created from now on allows Cloudflare only, seconds after CloudPanel creates it. A site you turn off here is never turned back on.</p></div>
      <label class="switch"><input id="automatic-policy" type="checkbox" aria-label="Enable Cloudflare-only access on new sites" ${state.autoEnableNewSites ? "checked" : ""} onchange="setAutomatic(this)"><span></span></label>
    </div>
    ${netcupCard(state.netcup)}${hetznerCard(state.hetzner)}
    ${visitorIpCard(state.visitorIp, lock)}`;

  const cfData = esc(JSON.stringify({ connections: state.cloudflare.connections.map(({ id, label }) => ({ id, label })), serverIps: state.cloudflare.serverIps, tokenScopes: state.cloudflare.tokenScopes }));
  const cfDialog = cloudflareConnectDialogHtml({
    prefix: "fw-cf",
    onSubmit: "fwSaveCloudflare(event)",
    copyFn: "copyText",
    templates: state.cloudflare.templates,
    clipboardIcon: CLIPBOARD,
  }).replace('<dialog id="fw-cf-connection-dialog"', `<dialog id="fw-cf-connection-dialog" data-fw-cf="${cfData}"`);

  const edgePanel = cloudflareEdgePanel(state.cloudflareEdge, state.cloudflare);
  const edgeCount = !("error" in state.cloudflareEdge) && state.cloudflareEdge.connected && state.cloudflareEdge.zones.length
    ? state.cloudflareEdge.zones.length : undefined;

  const tabs: SectionTab[] = [
    { id: "sites", label: "Sites", count: total, attention: sitesAttention(state), content: sitesPanel },
    { id: "edge", label: "Cloudflare edge", count: edgeCount, attention: edgeAttention(state.cloudflareEdge), content: edgePanel },
    { id: "panel-access", label: "Panel access", attention: panelGateAttention(state.panelGate), content: panelGateCard(state.panelGate) },
    { id: "protocols", label: "Protocols", attention: "error" in state.protocols ? "bad" : undefined, content: protocolsCard(state.protocols) },
  ];

  return `
    <div class="page-heading">
      <div><h1>Firewall</h1><p>Who can reach this server's sites, panel and ports.</p></div>
    </div>
    ${sectionShellHtml("firewall", "Firewall sections", tabs, "sites")}${cfDialog}${EDGE_REVIEW_DIALOG}${REVIEW_DIALOG}`;
}
