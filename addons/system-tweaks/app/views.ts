import { esc } from "../../../lib/app-http";
import { createAddonChrome, detailsDialogHtml, dialogHeaderHtml, dialogSubmitHtml, lineHtml, lineListHtml, logosHtml, moreHtml, plural, sectionShellHtml, settingListHtml, sinceText, SETTING_LINES_JS, whenText, type SectionTab } from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import { commandBlock, commandHtml, copyBlock, RUN_REPAIR, taskNotice } from "../../../lib/notices";
import { panelLogos, type PanelLogos } from "../../../lib/panel-logos";
import type { LockState } from "../../../lib/root-locks";
import { HARDENING, type SystemTweaksState } from "../registry";
import type { CoverageRow, LastRun, UpdateSettings, UpdatesStatus } from "../updates";
import { MAX_BACKUP_LEVEL } from "../backup-compression";
import { DOMAIN_JAIL, JAIL_LIMITS, PANEL_JAIL, type Ban, type SshLogin } from "../login-jails";
import { MOTD_TWEAK } from "../motd";
import { undelivered, type AccountMailState, type SentMail } from "../account-mail";
import { ACCOUNT_MAIL_SWITCHES, type AccountMailSwitches } from "../account-changes";
import { badge, listing, lockableRow, mismatchLine, settingLine, stateRow, statusLine, unknown, type Row, type Status } from "./rows";

import STYLE from "./views.css" with { type: "text" };
import SCRIPT from "./views.client.js" with { type: "text" };

export const { layout } = createAddonChrome({ base: mountPath("system-tweaks"), css: STYLE, script: SETTING_LINES_JS + SCRIPT });

function backupStatus(state: SystemTweaksState["backupCompression"]): Status {
  if (!state.enabled && (state.active || state.leftover)) return `${badge("Still on", "warn")} <span>Remote backups are still compressed. ${RUN_REPAIR}</span>`;
  if (!state.supported) {
    return {
      text: `${badge(state.enabled ? "Paused" : "Unavailable", "warn")} <span>clp-addons does not recognise CloudPanel's backup code on this server, so it leaves it alone.</span>`,
      why: state.problem,
    };
  }
  if (!state.installed) return `${state.enabled ? `${badge("Paused", "warn")} ` : ""}<span>This needs zstd. Run ${commandHtml("apt-get install zstd")} as root.</span>`;
  return mismatchLine(state.enabled, state.active);
}

function backupCompressionCard(state: SystemTweaksState["backupCompression"]): string {
  const available = state.supported && state.installed;
  const select = (key: "level" | "threads", count: number, title: string) => settingLine({
    key: `backup-${key}`, title, sub: true,
    control: `<select id="backup-${key}" aria-label="${title}" data-current="${state[key]}" onchange="setBackupCompression(this)"${available ? "" : " disabled"}>
      ${Array.from({ length: count }, (_, index) => index + 1).map((value) => `<option value="${value}"${value === state[key] ? " selected" : ""}>${value}</option>`).join("")}
    </select>`,
  });
  return `${settingListHtml({
    title: "Remote backups", bare: true,
    rows: `${settingLine({
      key: "backup-compression", title: "Compress remote backups with Zstandard",
      note: `File Manager cannot extract them, so ${moreHtml("restore-backup", "restoring one takes SSH")}.`,
      checked: state.enabled, disabled: !available && !state.enabled, onchange: "setBackupCompression(this)",
      below: statusLine(backupStatus(state)),
    })}${select("level", MAX_BACKUP_LEVEL, "Compression level")}${select("threads", 8, "Worker threads")}`,
  })}${detailsDialogHtml("restore-backup", "How to restore a backup", `
    <p>Save the backup.tar.zst on the server, make an empty folder next to it, and run this over SSH in that folder:</p>
    ${commandBlock("tar --zstd -xf ../backup.tar.zst")}`)}`;
}

const DAY_MS = 86_400_000;
/** How long a required reboot may wait, with automatic reboot off, before the page says so. */
const REBOOT_OVERDUE_DAYS = 7;

function updatesLine(status: UpdatesStatus): Status {
  if (!status.installed) return `${badge("Not installed", "bad")} <span>This needs the system's unattended-upgrades package.</span>`;
  if (status.configUnknown) return unknown(status.configUnknown, "Could not check whether updates install automatically.");
  const unmask = `Run ${commandHtml("systemctl unmask apt-daily.timer apt-daily-upgrade.timer")}, then ${commandHtml("clp-addons repair")}, as root.`;
  if (status.stale) {
    const fix = status.timer.state === "masked" ? unmask : status.managed ? RUN_REPAIR : "Its file is missing or changed. Switch this on again to put it back.";
    return `${badge("Not applied", "warn")} <span>${fix}</span>`;
  }
  if (status.leftover) {
    return status.managed
      ? `${badge("Not removed", "warn")} <span>This was switched off, but its file is still there. Switch it off to remove it.</span>`
      : mismatchLine(false, false, true);
  }
  if (status.enabled) {
    if (status.managed) return "";
    return `${badge("On", "ok")} <span>Updates already install by themselves, set up ${status.outsideSource ? `in ${esc(status.outsideSource)}, ` : ""}outside System Tweaks. ${
      missesPhp(status) ? "Switch this on to include CloudPanel's PHP." : "Nothing needs doing."}</span>`;
  }
  if (!status.managed) return "";
  const why = status.overriddenBy ? `Another apt file, ${esc(status.overriddenBy)}, turns updates off again. Remove that setting.`
    : status.timer.state === "masked" ? unmask
    : status.timer.state !== "enabled" ? `The system's update timer is ${esc(status.timer.state)}, so updates do not run.`
    : "apt does not run updates, though this is on.";
  return `${badge("Off", "warn")} <span>${why}</span>`;
}

/** Updates run, but not for every CloudPanel PHP. */
function missesPhp(status: UpdatesStatus): boolean {
  const php = status.coverage.find((row) => row.name === "CloudPanel PHP");
  return status.enabled && !!php && php.covered !== "all";
}

/** Under someone else's setup this is only what the switch would add, and its status says so. */
function phpGap(status: UpdatesStatus): string {
  return status.managed && missesPhp(status)
    ? taskNotice({
      title: "CloudPanel's PHP is not updated automatically",
      text: "apt's configuration leaves it out, so its security fixes wait until you run this as root:",
      command: "apt update && apt upgrade",
    })
    : "";
}

const nextRun = (status: UpdatesStatus) => status.enabled && status.timer.next
  ? `Next run ${esc(status.timer.next.replace(/^[A-Z][a-z]{2} /, "").replace(/(\d\d:\d\d):\d\d/, "$1"))}` : "";

/** When the box restarts by itself: the next update run sees the flag and reboots, then or at its set time. `zoned`: the timezone stands beside the setting already. */
function selfReboot(status: UpdatesStatus, zoned: boolean): string {
  if (!status.enabled || !status.reboot) return "";
  const time = status.rebootTime || "now";
  const when = time === "now" ? "The next update run restarts the server."
    : /^\+\d+$/.test(time) ? `The server restarts ${esc(time.slice(1))} minutes after the next update run.`
    : `The next update run plans it for ${esc(time)}${zoned ? "" : ` ${esc(status.timezone)}`}.`;
  return ` ${when}${status.rebootWithUsers ? "" : " It is skipped while anyone is logged in."}`;
}

/** Why a reboot waits, for its line, and what to do once it has waited too long. */
function rebootNeeded(status: UpdatesStatus, now: number, zoned: boolean): Pick<Row, "note" | "below"> {
  const required = status.rebootRequired;
  if (!required) return {};
  const overdue = !status.reboot && now - Date.parse(required.since) > REBOOT_OVERDUE_DAYS * DAY_MS;
  return {
    note: `${badge(`Needed since ${required.since.slice(0, 10)}`, "warn")}${required.packages.length ? ` for ${esc(required.packages.join(", "))}` : ""}.${selfReboot(status, zoned)}`,
    below: overdue ? taskNotice({
      title: `The server still runs the old ${required.packages.some((name) => name.startsWith("linux-")) ? "kernel" : "code"}`,
      text: `Automatic reboot is off. Restart the server, or switch on ${status.managed ? "" : "Install updates automatically, then "}Reboot when required.`,
    }) : "",
  };
}

function rebootLine(status: UpdatesStatus, settings: UpdateSettings, now: number): string {
  const { note, below = "" } = rebootNeeded(status, now, status.managed && settings.reboot);
  if (!status.managed) return note ? settingLine({ key: "reboot-needed", title: "Reboot", note, below, control: "" }) : "";
  const at = settings.rebootTime !== "now";
  const effective = status.rebootTime || "now";
  const overridden = settings.reboot && effective !== settings.rebootTime
    ? `<p class="st-status">Another apt file sets the reboot to ${/^\+\d+$/.test(effective) ? `${esc(effective.slice(1))} minutes after the run`
      : effective === "now" ? "right after the run" : esc(effective)}, and wins.</p>`
    : "";
  return updateOption("reboot", "Reboot when required", settings, {
    note,
    state: settings.reboot ? `<div class="st-reboot-time">
            <select id="reboot-mode" aria-label="When to reboot" data-current="${at ? "time" : "now"}" onchange="setRebootTime(this)">
              <option value="now"${at ? "" : " selected"}>Right after the update run</option>
              <option value="time"${at ? " selected" : ""}>At a set time</option>
            </select>
            <input type="time" id="reboot-time" aria-label="Reboot time" value="${esc(at ? settings.rebootTime : "03:00")}"
              data-current="${esc(at ? settings.rebootTime : "03:00")}"${at ? "" : " hidden"} onchange="setRebootTime(this)" onblur="flushRebootTime()">
            <span>${esc(status.timezone)}</span>
          </div>` : "",
    below: `${overridden}${below}`,
  });
}

function updateOption(key: "nginx" | "database" | "panel" | "reboot", title: string, settings: UpdateSettings, line: Partial<Row> = {}): string {
  return settingLine({ ...line, key, id: `update-${key}`, title, checked: settings[key], onchange: "setUpdates(this)", sub: true });
}

function updateRows(status: UpdatesStatus, settings: UpdateSettings, now: number): string {
  const lists = status.enabled && !status.listsUpdated
    ? taskNotice({
      title: "Package lists are not refreshed automatically",
      text: "New updates go unnoticed until something else refreshes them.",
    })
    : "";
  const every = (value: UpdateSettings["schedule"], label: string) => `<option value="${value}"${settings.schedule === value ? " selected" : ""}>${label}</option>`;
  const chosen = status.installed && status.managed;
  const schedule = chosen ? `<select id="update-schedule" aria-label="Update schedule" data-current="${settings.schedule}" onchange="setUpdateSchedule(this)">
              ${every("hourly", "Every hour")}${every("6h", "Every 6 hours")}${every("daily", "Once a day")}
            </select>` : "";
  const next = nextRun(status);
  const options = chosen ? [
    updateOption("nginx", "Nginx", settings),
    updateOption("database", "MySQL", settings, { tip: "An update restarts it, so sites lose their database for a moment." }),
    updateOption("panel", "CloudPanel", settings),
  ].join("") : "";
  return `${settingLine({
    key: "enabled",
    title: "Install updates automatically",
    tip: "The system's security updates and every CloudPanel PHP version.",
    state: schedule ? `<div class="st-schedule">${next ? `<span>${next}</span>` : ""}${schedule}</div>` : next,
    checked: status.managed,
    onchange: "setUpdates(this)",
    ...(status.installed ? {} : { control: `<button class="btn btn-primary" type="button" onclick="installUpdates(this)">Install it</button>` }),
    below: `${statusLine(updatesLine(status))}${phpGap(status)}${lists}`,
  })}${options}${status.installed ? `${rebootLine(status, settings, now)}${lastRunLine(status.lastRun)}${coverageLine(status)}` : ""}`;
}

/** A line of facts, which opens a window only when there is more to read. */
function factLine(id: string, name: string, what: string, window?: { title: string; html: string }): string {
  return window
    ? lineHtml({ name, what, note: "", count: "", onclick: `openDialog('${id}')`, popup: detailsDialogHtml(id, window.title, window.html) })
    : `<li class="line"><span class="st-line-name">${name}</span><span class="line-what">${what}</span></li>`;
}

function lastRunLine(run: LastRun | null): string {
  if (!run) return factLine("last-run", "Last run", "None recorded");
  const at = esc(run.at || "at an unknown time");
  if (run.outcome === "failed") {
    const what = /\b404\s+Not Found\b/i.test(run.message) ? "A package download failed (HTTP 404)" : "Failed";
    return factLine("last-run", "Last run", `${badge(what, "bad")}, ${at}`, { title: "Failure details", html: copyBlock(run.message, "Failure details") });
  }
  if (run.outcome === "nothing") return factLine("last-run", "Last run", `Nothing to install, ${at}`);
  if (run.outcome !== "upgraded") return factLine("last-run", "Last run", `No result logged yet, ${at}`);
  return factLine("last-run", "Last run", `${plural(run.packages.length, "update")} installed, ${at}`,
    run.packages.length ? { title: "What was installed", html: `<p>${esc(run.packages.join(", "))}</p>` } : undefined);
}

function coverageBadge(row: CoverageRow): string {
  if (row.covered === "all") return badge("Covered", "ok");
  if (row.covered === "some") return badge("Partly", "warn");
  return badge("Not covered", "plain");
}

function coverageLine(status: UpdatesStatus): string {
  const count = (covered: CoverageRow["covered"]) => status.coverage.filter((row) => row.covered === covered).length;
  if (!status.coverage.length) return factLine("repositories", "Repositories", "apt lists none");
  const what = status.enabled ? `${count("all")} of ${status.coverage.length} covered${count("some") ? `, ${count("some")} partly` : ""}` : "None covered while updates are off";
  return factLine("repositories", "Repositories", what, {
    title: "Repositories",
    html: `
        <p>As apt reads its configuration now${status.enabled ? "" : ", once updates are on"}. A repository that is not covered still needs apt upgrade.</p>
        <div class="table-scroll"><table class="st-table"><thead><tr><th>Repository</th><th class="st-state">Updates</th></tr></thead>
          <tbody>${status.coverage.map((row) => stateRow(row.name, row.detail, coverageBadge(row))).join("")}</tbody></table></div>`,
  });
}

/**
 * Root's lock covers this card and Failed logins, which follows it, so its
 * control and its notice are here rather than at the top of a page whose other
 * settings it leaves alone.
 */
function hardeningCard(state: SystemTweaksState, lock: LockState): string {
  const locked = lock !== "unlocked";
  return settingListHtml({
    title: "Hardening", actions: lockControl(lock),
    note: lock === "locked" ? `<p class="lines-note">${LOCK_NOTE}</p>` : lock === "damaged" ? LOCK_DAMAGED : "",
    rows: HARDENING.map((tweak) => tweak.row(state, locked)).join(""),
  });
}

type LoginJails = SystemTweaksState["loginJails"];
type LoginJailsReady = Exclude<LoginJails, { error: string }>;

const LIMIT_TEXT = `${JAIL_LIMITS.maxretry} within an hour block an address for an hour`;

const NEVER_BLOCKED = "Never blocks this server, private networks or Cloudflare. A panel behind Cloudflare needs Cloudflare's rate limiting instead.";

function jailLine(jails: LoginJailsReady, jail: string, on: boolean): Status {
  if (jails.jailsUnknown) return { ...unknown(jails.jailsUnknown), row: jail };
  if (jail === PANEL_JAIL && jails.problem) return unknown(jails.problem);
  if (!on && jail === PANEL_JAIL) return mismatchLine(false, jails.running.some((name) => name === PANEL_JAIL || name === DOMAIN_JAIL), jails.leftover?.panel);
  if (!on) {
    const running = jails.running.includes(jail);
    if (jails.leftover?.ssh) return mismatchLine(false, running, true);
    // Its operator may run this jail without System Tweaks.
    return running ? "fail2ban already does this with an sshd jail of its own, so nothing needs doing." : "";
  }
  if (jails.missing.length) return `${badge("Not running", "warn")} <span>Install fail2ban below.</span>`;
  if (jails.service === "masked") return `${badge("Not running", "warn")} <span>fail2ban is masked. Run ${commandHtml("systemctl unmask fail2ban")}, then ${commandHtml("clp-addons repair")}, as root.</span>`;
  if (jail === PANEL_JAIL && jails.panelLog === null) {
    return `${badge("Not running", "warn")} <span>This CloudPanel has no Nginx of its own for the panel, so failed logins cannot be counted.</span>`;
  }
  if (!jails.running.includes(jail) || (jail === PANEL_JAIL && !jails.panelLog)) {
    return `${badge("Not running", "warn")} <span>${RUN_REPAIR}</span>`;
  }
  return mismatchLine(true, !jails.stale);
}

/** Its line opens the way to change it; the setting never changes sshd. */
function sshdWarning(sshd: SshLogin | null): string {
  if (!sshd) return "";
  const passwords = sshd.password || sshd.keyboard;
  const root = sshd.rootLogin === "yes";
  const lines = [
    ...(sshd.password ? ["PasswordAuthentication no"] : []),
    ...(sshd.keyboard ? ["KbdInteractiveAuthentication no"] : []),
    ...(root ? ["PermitRootLogin prohibit-password"] : []),
  ];
  if (!lines.length) return "";
  const problem = passwords ? (root ? "SSH accepts passwords, root's too" : "SSH accepts passwords") : "Root can log in over SSH";
  // Appended, so a file from following this before keeps its other lines.
  const command = `printf '%s\\n' ${lines.map((line) => `'${line}'`).join(" ")} >> /etc/ssh/sshd_config.d/10-keys-only.conf\nsystemctl reload ssh`;
  return lineHtml({
    attrs: ' data-tone="warn"', name: problem, what: "", note: "", count: "", onclick: "openDialog('ssh-passwords')",
    popup: detailsDialogHtml("ssh-passwords", problem, `<p>Check that you can log in with an SSH key, then run this as root:</p>${commandBlock(command)}`),
  });
}

function bansCard(bans: Ban[]): string {
  return lineListHtml({
    id: "st-bans", actions: "", empty: "No address is blocked.",
    title: "Blocked",
    rows: bans.map((ban, index) => settingLine({
      key: "", id: `ban-${index}`, title: ban.ip, plain: true,
      state: `${ban.jail === PANEL_JAIL ? "Panel" : ban.jail === DOMAIN_JAIL ? "Custom domain, HTTPS" : "SSH"}, until ${esc(ban.until)}`,
      control: `<button class="text-btn" type="button" data-jail="${esc(ban.jail)}" data-ip="${esc(ban.ip)}" aria-label="Unblock ${esc(ban.ip)}" onclick="unban(this)">Unblock</button>`,
    })).join(""),
  });
}

/** Logins through CloudPanel's custom domain reach the panel from loopback, so the sites' nginx counts them. */
function customDomainLine(jails: LoginJailsReady): Pick<Row, "tip" | "below"> {
  const domain = jails.customDomain;
  if (!domain || !jails.panel || jails.jailsUnknown || jails.missing.length || jails.service === "masked") return {};
  if (!domain.supported) {
    return { below: taskNotice({
      title: `Logins through ${esc(domain.name)} are not counted`,
      text: "Its vhost has more than one server block or server_name, so System Tweaks leaves it alone.",
    }) };
  }
  if (!domain.logged || !jails.running.includes(DOMAIN_JAIL)) {
    return { below: taskNotice({ title: `Logins through ${esc(domain.name)} are not counted yet`, text: "Run this as root:", command: "clp-addons repair" }) };
  }
  return { tip: ` An address blocked through ${esc(domain.name)} loses every site on this server too.` };
}

function loginJailsCard(jails: LoginJails, locked: boolean): string {
  const id = "st-failed-logins";
  const title = "Failed logins";
  if ("error" in jails) return `<div class="card lines" id="${id}"><div class="lines-head"><h2>${title}</h2></div><div class="alert" role="alert">${esc(jails.error)}</div></div>`;
  const { tip = "", below = "" } = customDomainLine(jails);
  const install = jails.missing.length && (jails.panel || jails.ssh) ? settingLine({
    key: "fail2ban", title: "fail2ban", note: `${badge("Not installed.", "bad")} These switches need ${listing(jails.missing)}.`,
    control: `<button class="btn btn-primary" type="button" onclick="installFail2ban(this)">Install fail2ban</button>`,
  }) : "";
  return `${settingListHtml({
    id, title, actions: `<span class="lines-fact is-long">${LIMIT_TEXT}</span>`,
    rows: `${lockableRow("set-login-jails", {
      key: "panel",
      title: "Block panel login guessing",
      tip: NEVER_BLOCKED + tip,
      checked: jails.panel,
      onchange: "setLoginJails(this)",
      below: `${statusLine(jailLine(jails, PANEL_JAIL, jails.panel))}${below}`,
    }, locked)}${lockableRow("set-login-jails", {
      key: "ssh",
      title: "Block SSH login guessing",
      tip: "It can block you too, if your SSH client offers several wrong keys.",
      checked: jails.ssh,
      onchange: "setLoginJails(this)",
      below: statusLine(jailLine(jails, "sshd", jails.ssh)),
    }, locked)}${install}${sshdWarning(jails.sshd)}`,
  })}${jails.running.length ? bansCard(jails.bans) : ""}`;
}

function accountMailFields(state: AccountMailState, viewer: string, focus = ""): string {
  // Before the first test, a mail service is the better start.
  const chosen = state.from ? state.profileId : state.profiles[0]?.id ?? null;
  const option = (id: string, name: string, selected: boolean) => `<option value="${esc(id)}"${selected ? " selected" : ""}>${esc(name)}</option>`;
  const to = Object.hasOwn(state.testTo, viewer) && state.testTo[viewer] || "your CloudPanel email address";
  return `
        <div class="form-field"><label for="account-mail-through">Send through</label>
          <select id="account-mail-through" name="profileId"${focus}>${option("", "This server", !chosen)}${
  state.profiles.map((profile) => option(profile.id, `${profile.name} (SMTP Relay)`, profile.id === chosen)).join("")}</select></div>
        <div class="form-field"><label for="account-mail-from">From</label>
          <input id="account-mail-from" name="from" type="email" required maxlength="254" autocomplete="off" placeholder="security@example.com" value="${esc(state.from)}"></div>
        <p class="hint">The test goes to ${esc(to)}.${state.profiles.length ? "" : ` Mail sent straight from a server often lands in spam; a profile in <a href="/addons/smtp/">SMTP Relay</a> sends it through a mail service.`}</p>`;
}

/** As mail-logo.ts picks it: an email shows no other picture than a PNG. */
export function exampleLogo(logos: PanelLogos | null): string {
  const header = logos?.header ?? logos?.mark;
  if (!logos || !header) return logosHtml(null);
  return header.every((url) => url.endsWith(".png")) ? logosHtml({ ...logos, header, mark: null }) : "<b>panel.example.com</b>";
}

/** What an email looks like, before there is one; drawn like account-message.ts writes it. */
function accountMailExample(now: number): string {
  const when = new Date(now).toUTCString();
  return `
      <div class="st-example">
        <p class="hint">An example email</p>
        <div class="st-example-mail">
          <div class="st-example-top">${exampleLogo(panelLogos())}<span>panel.example.com</span></div>
          <strong>Your password was changed</strong>
          <span>leo</span>
          <ul><li class="st-example-new">New password</li><li>2FA still on</li><li>1 passkey as before</li></ul>
          <b>Not you?</b>
          <p>Set a new password.<br>Check your 2FA and passkeys.<br>Check the users in the Admin Area.</p>
          <small>${when.slice(5, 16)}, ${when.slice(17, 22)} · These emails never have links.</small>
        </div>
      </div>`;
}

const MAIL_STATES = { waiting: badge("Waiting", "info"), failed: badge("Not delivered", "bad") };

/** Without which server said it and to what, which only the hover text tells. */
const refusal = (detail: string) => detail.replace(/^host \S+ said: /, "").replace(/ \(in reply to [A-Z ]+ command\)$/, "");

function mailLine(mail: SentMail): string {
  const at = new Date(mail.at).toISOString();
  return `
      <li class="line st-sent"><span>${esc(mail.title)}</span><span class="line-what">${esc(mail.to)}</span><span class="line-note"${mail.state === "sent" ? ">" : ` title="${esc(mail.detail)}">${esc(refusal(mail.detail))}`}</span><span class="line-count" title="${esc(whenText(at))}">${
  mail.state === "sent" ? esc(sinceText(at)) : MAIL_STATES[mail.state]}</span></li>`;
}

function accountMailAttention(state: AccountMailState, now: number): "warn" | undefined {
  if (!state.from) return undefined;
  const on = ACCOUNT_MAIL_SWITCHES.some((key) => state[key]);
  return state.leftover || (on && (!state.running || state.problem || undelivered(state.mail, now).length)) ? "warn" : undefined;
}

export function accountMailCards(state: AccountMailState, locked: boolean, now: number, viewer = ""): string {
  if (!state.from) {
    return `
    <div class="card st-mail-first" id="account-emails">
      <div class="lines-head"><h2>Account emails</h2></div>
      <div class="st-mail-setup">
        <form onsubmit="setAccountMailSender(event)">${accountMailFields(state, viewer)}
          <button class="btn btn-primary" type="submit">Send me a test and turn on</button>
        </form>${accountMailExample(now)}
      </div>
    </div>`;
  }
  const line = (key: keyof AccountMailSwitches, title: string) => lockableRow("set-account-mail", { key, title, checked: state[key], onchange: "setAccountMail(this)" }, locked);
  const on = ACCOUNT_MAIL_SWITCHES.some((key) => state[key]);
  const status: Status = on && state.problem ? { text: `${badge("Not working", "warn")} <span>CloudPanel's accounts cannot be read, so no change is noticed.</span>`, why: state.problem }
    : on && !state.running ? mismatchLine(true, false) : state.leftover ? `${badge("Not removed", "warn")} <span>${RUN_REPAIR}</span>` : "";
  const profile = state.profiles.find(({ id }) => id === state.profileId);
  return `
    ${lineListHtml({
      id: "account-emails", title: "Account emails", actions: "", empty: "",
      rows: `${status ? `<li class="st-line-note">${statusLine(status)}</li>` : ""}${
        line("password", "Password or email address changed")}${
        line("twoFactor", "2FA or passkeys changed")}${
        line("admins", "Administrators added, removed or changed")}${
        line("signIns", "Sign-in from a new browser")}${
        line("updates", "New version of the addons")}
      ${lineHtml({
        name: "Sending", onclick: "openDialog('account-mail-dialog')", count: "",
        what: `From ${esc(state.from)} through ${esc(profile?.name ?? "this server")}`,
        note: state.relayOff ? badge("SMTP Relay is off", "warn") : "",
      })}`,
    })}${state.mail.length ? lineListHtml({ title: "Sent", actions: "", empty: "", rows: state.mail.map(mailLine).join("") }) : ""}
    <dialog id="account-mail-dialog" aria-labelledby="account-mail-heading" onclose="this.querySelector('form').reset()"><form onsubmit="setAccountMailSender(event)">
      ${dialogHeaderHtml("account-mail-heading", "Sending")}${accountMailFields(state, viewer, " autofocus")}
      ${dialogSubmitHtml("Save and send me a test")}
    </form></dialog>`;
}

const LOCK_NOTE = `Nothing here or under Failed logins can be switched off. To unlock, run ${commandHtml("clp-addons unlock system-tweaks")} as root.`;
const LOCK_DAMAGED = taskNotice({
  title: "Root's lock file cannot be trusted",
  text: "Switches here and under Failed logins can go on but not off. To see how to fix it, run this as root:",
  command: "clp-addons lock",
});

const LOCK_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.4" d="M3.5 7.2h9v6.3h-9zM5.4 7V5a2.6 2.6 0 0 1 5.2 0v2"/></svg>';

/** In Hardening's header: the button that switches everything on and locks, or the lock once there is one. */
function lockControl(lock: LockState): string {
  if (lock === "unlocked") return `<button class="text-btn" type="button" onclick="lockSettings(this)">Lock settings</button>`;
  return `<span class="badge st-locked">${LOCK_ICON}Locked by root</span>`;
}

function updatesAttention(status: UpdatesStatus, now: number): "bad" | "warn" | undefined {
  if (!status.installed) return "bad";
  const php = status.coverage.find((row) => row.name === "CloudPanel PHP");
  const overdue = status.rebootRequired && !status.reboot && now - Date.parse(status.rebootRequired.since) > REBOOT_OVERDUE_DAYS * DAY_MS;
  if (
    overdue
    || status.lastRun?.outcome === "failed"
    || (status.enabled && !status.listsUpdated)
    || (status.enabled && status.managed && php && php.covered !== "all")
    || (!status.enabled && status.managed)
  ) return "warn";
  return undefined;
}

function hardeningAttention(state: SystemTweaksState, lock: LockState): "bad" | "warn" | undefined {
  if (lock === "damaged") return "bad";
  if (
    "error" in state.panelPhp
    || "error" in state.clpctlGuard
    || "error" in state.database
    || Boolean(
      state.realIp.problem
      || state.phpMyAdmin.problem
      || state.phpPools.problem
      || state.telemetry.problem,
    )
  ) return "warn";
  return undefined;
}

function jailsAttention(jails: LoginJails): "bad" | "warn" | undefined {
  if ("error" in jails) return "bad";
  if (!jails.panel && !jails.ssh) return undefined;
  if (
    jails.missing.length
    || jails.service === "masked"
    || (jails.panel && (jails.panelLog === null || Boolean(jails.problem) || !jails.running.includes(PANEL_JAIL)))
    || (jails.ssh && !jails.running.includes("sshd"))
  ) return "warn";
  return undefined;
}

export function dashboardView(state: SystemTweaksState, now = Date.now(), lock: LockState = "unlocked", viewer = ""): string {
  const locked = lock !== "unlocked";
  const updatesPanel = settingListHtml({ id: "st-updates", title: "Automatic updates", rows: updateRows(state.updates, state.settings, now) });
  const bans = "error" in state.loginJails ? 0 : state.loginJails.bans.length;
  const backupAttention = state.backupCompression.enabled && !state.backupCompression.active ? "warn" : undefined;
  const tabs: SectionTab[] = [
    { id: "updates", label: "Updates", attention: updatesAttention(state.updates, now), content: updatesPanel },
    { id: "hardening", label: "Hardening", attention: hardeningAttention(state, lock), content: hardeningCard(state, lock) },
    { id: "failed-logins", label: "Failed logins", count: bans || undefined, attention: jailsAttention(state.loginJails), content: loginJailsCard(state.loginJails, locked) },
    { id: "account-emails", label: "Account emails", attention: accountMailAttention(state.accountMail, now), content: accountMailCards(state.accountMail, locked, now, viewer) },
    { id: "backups", label: "Remote backups", attention: backupAttention, content: backupCompressionCard(state.backupCompression) },
    { id: "ssh-login", label: "SSH login", content: settingListHtml({ title: "SSH login", bare: true, rows: MOTD_TWEAK.row(state, locked) }) },
  ];
  return `
    <div class="page-heading">
      <div>
        <h1>System Tweaks</h1>
      </div>
    </div>
    ${sectionShellHtml("system-tweaks", "System Tweaks sections", tabs, "updates")}`;
}
