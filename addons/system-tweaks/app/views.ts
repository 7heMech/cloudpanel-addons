import { esc } from "../../../lib/app-http";
import { createAddonChrome, logosHtml, sinceText, TWEAK_ROW_JS, sectionShellHtml, whenText, type SectionTab } from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import { commandBlock, commandHtml, RUN_REPAIR, taskNotice } from "../../../lib/notices";
import { panelLogos } from "../../../lib/panel-logos";
import type { LockState } from "../../../lib/root-locks";
import { HARDENING, type SystemTweaksState } from "../registry";
import type { CoverageRow, LastRun, UpdateSettings, UpdatesStatus } from "../updates";
import { MAX_BACKUP_LEVEL } from "../backup-compression";
import { DOMAIN_JAIL, JAIL_LIMITS, PANEL_JAIL, type Ban, type SshLogin } from "../login-jails";
import { MOTD_TWEAK } from "../motd";
import { undelivered, type AccountMailState, type SentMail } from "../account-mail";
import type { AccountMailSwitches } from "../account-changes";
import { badge, fold, listing, lockableRow, mismatchLine, settingRow, stateRow, statusLine, unknown, type Status } from "./rows";

import STYLE from "./views.css" with { type: "text" };
import SCRIPT from "./views.client.js" with { type: "text" };

export const { layout } = createAddonChrome({ base: mountPath("system-tweaks"), css: STYLE, script: TWEAK_ROW_JS + SCRIPT });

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
  const status: Status = backupStatus(state);
  const select = (key: "level" | "threads", count: number, label: string) => `
    <label for="backup-${key}">${label}</label>
    <select id="backup-${key}" aria-label="${label}" data-current="${state[key]}" onchange="setBackupCompression(this)"${available ? "" : " disabled"}>
      ${Array.from({ length: count }, (_, index) => index + 1).map((value) => `<option value="${value}"${value === state[key] ? " selected" : ""}>${value}</option>`).join("")}
    </select>`;
  return `<div class="card">
    <div class="card-header"><h2>Remote backups</h2></div>
    <div class="tweak-list">${settingRow({
      key: "backup-compression", title: "Compress remote backups with Zstandard",
      description: "Remote backups are saved compressed, as backup.tar.zst. File Manager cannot extract those, so restoring one takes SSH.",
      checked: state.enabled, disabled: !available && !state.enabled, onchange: "setBackupCompression(this)",
      extra: `${statusLine(status)}
        <div class="st-backup-options">${select("level", MAX_BACKUP_LEVEL, "Compression level")}${select("threads", 8, "Worker threads")}</div>
        <p class="hint st-suggest">A higher level can make smaller files but uses more CPU time and memory.</p>${fold("restore-backup", "How to restore a backup", `
            <p class="hint">Save the backup.tar.zst on the server, make an empty folder next to it, and run this over SSH in that folder:</p>
            ${commandBlock("tar --zstd -xf ../backup.tar.zst")}`)}`,
    })}</div>
  </div>`;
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
    return `${badge("On", "ok")} <span>Updates already install by themselves, set up outside System Tweaks. ${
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

function rebootTiming(status: UpdatesStatus, settings: UpdateSettings): string {
  const at = settings.rebootTime !== "now";
  const effective = status.rebootTime || "now";
  const overridden = effective !== settings.rebootTime
    ? `<p class="hint">Another apt file sets it to ${/^\+\d+$/.test(effective) ? `${esc(effective.slice(1))} minutes after the run`
      : effective === "now" ? "right after the run" : esc(effective)}, and wins.</p>`
    : "";
  return `
          <div class="st-reboot-time">
            <select id="reboot-mode" aria-label="When to reboot" data-current="${at ? "time" : "now"}" onchange="setRebootTime(this)">
              <option value="now"${at ? "" : " selected"}>Right after the update run</option>
              <option value="time"${at ? " selected" : ""}>At a set time</option>
            </select>
            <input type="time" id="reboot-time" aria-label="Reboot time" value="${esc(at ? settings.rebootTime : "03:00")}"
              data-current="${esc(at ? settings.rebootTime : "03:00")}"${at ? "" : " hidden"} onchange="setRebootTime(this)" onblur="flushRebootTime()">
            <span class="hint">${esc(status.timezone)}</span>
          </div>${overridden}`;
}

function updateRows(status: UpdatesStatus, settings: UpdateSettings): string {
  const install = status.installed ? "" : `
          <div class="st-install"><button class="btn" type="button" onclick="installUpdates(this)">Install unattended-upgrades</button></div>`;
  const lists = status.enabled && !status.listsUpdated
    ? taskNotice({
      title: "Package lists are not refreshed automatically",
      text: "New updates go unnoticed until something else refreshes them.",
    })
    : "";
  const option = (key: "nginx" | "database" | "panel" | "reboot", title: string, description: string, extra = "") => `
            <div class="st-option">
              <div class="st-option-row">
                <div><label for="update-${key}">${title}</label><p class="hint">${description}</p></div>
                <label class="switch"><input id="update-${key}" type="checkbox" data-setting="${key}" onchange="setUpdates(this)"${settings[key] ? " checked" : ""}><span></span></label>
              </div>${extra}
            </div>`;
  const scheduleRow = `
            <div class="st-option">
              <div class="st-option-row">
                <div><label for="update-schedule">Schedule</label></div>
                <select id="update-schedule" aria-label="Update schedule" data-current="${settings.schedule}" onchange="setUpdateSchedule(this)">
                  <option value="hourly"${settings.schedule === "hourly" ? " selected" : ""}>Every hour</option>
                  <option value="6h"${settings.schedule === "6h" ? " selected" : ""}>Every 6 hours</option>
                  <option value="daily"${settings.schedule === "daily" ? " selected" : ""}>Once a day</option>
                </select>
              </div>
            </div>`;
  const options = status.installed && status.managed ? `
          <div class="st-options">${[
    scheduleRow,
    option("nginx", "Nginx", "CloudPanel's Nginx build. An update reloads it without dropping connections."),
    option("database", "MySQL", "CloudPanel's database server. An update restarts it, so sites lose their database for a moment."),
    option("panel", "CloudPanel", "The panel itself, which clp-update normally updates."),
    option("reboot", "Reboot when required", "Restarts the server when an update such as a kernel needs it.",
      settings.reboot ? rebootTiming(status, settings) : ""),
  ].join("")}
          </div>` : "";
  return settingRow({
    key: "enabled",
    title: "Install updates automatically",
    description: "Installs the system's security updates and every CloudPanel PHP version.",
    checked: status.managed,
    disabled: !status.installed,
    onchange: "setUpdates(this)",
    extra: `${statusLine(updatesLine(status))}${phpGap(status)}${lists}${install}${options}`,
  });
}

function lastRunText(run: LastRun | null): string {
  if (!run) return "No run recorded.";
  const at = run.at || "Unknown time";
  if (run.outcome === "upgraded") {
    const count = run.packages.length;
    return `${at}: installed ${count} update${count === 1 ? "" : "s"}.`;
  }
  if (run.outcome === "nothing") return `${at}: nothing to install.`;
  if (run.outcome === "failed") return `${at}: ${/\b404\s+Not Found\b/i.test(run.message)
    ? "A package download failed (HTTP 404)." : "Failed. See the details below."}`;
  return `${at}: no result logged yet.`;
}

/** When the box restarts by itself: the next update run sees the flag and reboots, then or at its set time. */
function selfReboot(status: UpdatesStatus): string {
  if (!status.enabled || !status.reboot) return "";
  const run = "the next update run";
  const time = status.rebootTime || "now";
  const when = time === "now" ? `${run} restarts the server.`
    : /^\+\d+$/.test(time) ? `the server restarts ${esc(time.slice(1))} minutes after ${run}.`
    : `${run} schedules a restart for ${esc(time)} ${esc(status.timezone)}.`;
  const users = status.rebootWithUsers ? "" : " It is skipped while anyone is logged in.";
  return `<span class="hint st-detail">Automatic reboot is on: ${when}${users}</span>`;
}

function statusList(status: UpdatesStatus, now: number): string {
  if (!status.installed) return "";
  const required = status.rebootRequired;
  const details = status.lastRun?.outcome === "failed"
    ? `<details class="st-run-details"><summary>Failure details</summary><pre>${esc(status.lastRun.message)}</pre></details>`
    : status.lastRun?.packages.length ? `<details class="st-run-details"><summary>What was installed</summary><p class="hint">${esc(status.lastRun.packages.join(", "))}</p></details>` : "";
  const overdue = required && !status.reboot && now - Date.parse(required.since) > REBOOT_OVERDUE_DAYS * DAY_MS
    ? taskNotice({
      title: `The server still runs the old ${required.packages.some((name) => name.startsWith("linux-")) ? "kernel" : "code"}`,
      text: `Automatic reboot is off. Restart the server, or switch on ${status.managed ? "" : "Install updates automatically, then "}Reboot when required.`,
    })
    : "";
  return `
      <dl class="kv st-kv">
        <dt>Last run</dt><dd>${esc(lastRunText(status.lastRun))}${details}</dd>${status.enabled && status.timer.next ? `
        <dt>Next run</dt><dd>${esc(status.timer.next)}</dd>` : ""}${status.enabled && !status.managed && status.outsideSource ? `
        <dt>Set up in</dt><dd>${esc(status.outsideSource)}</dd>` : ""}${required ? `
        <dt>Reboot</dt><dd>${badge("Required", "warn")} since ${esc(required.since.slice(0, 10))}${required.packages.length
          ? ` for ${esc(required.packages.join(", "))}` : ""}.${selfReboot(status)}</dd>` : ""}
      </dl>${overdue}`;
}

function coverageBadge(row: CoverageRow): string {
  if (row.covered === "all") return badge("Covered", "ok");
  if (row.covered === "some") return badge("Partly", "warn");
  return badge("Not covered", "plain");
}

function coverageDetails(status: UpdatesStatus): string {
  if (!status.installed) return "";
  if (!status.coverage.length) return `<p class="hint st-fold">apt lists no repositories.</p>`;
  const covered = status.coverage.filter((row) => row.covered === "all").length;
  const partly = status.coverage.filter((row) => row.covered === "some").length;
  const summary = status.enabled
    ? `Repositories: ${covered} of ${status.coverage.length} covered${partly ? `, ${partly} partly` : ""}`
    : `Repositories: none covered while updates are off`;
  return `
      <details class="st-fold">
        <summary>${summary}</summary>
        <p class="hint">As apt reads its configuration now${status.enabled ? "" : ", once updates are on"}. A repository that is not covered still needs apt upgrade.</p>
        <div class="table-scroll"><table class="st-table"><thead><tr><th>Repository</th><th class="st-state">Updates</th></tr></thead>
          <tbody>${status.coverage.map((row) => stateRow(row.name, row.detail, coverageBadge(row))).join("")}</tbody></table></div>
      </details>`;
}

function motdCard(state: SystemTweaksState, locked: boolean): string {
  return `
    <div class="card">
      <div class="card-header"><h2>SSH login</h2></div>
      <div class="tweak-list">${MOTD_TWEAK.row(state, locked)}
      </div>
    </div>`;
}

/**
 * Root's lock covers this card and Failed logins, which follows it, so its
 * control and its notice are here rather than at the top of a page whose other
 * settings it leaves alone.
 */
function hardeningCard(state: SystemTweaksState, lock: LockState): string {
  const locked = lock !== "unlocked";
  return `
    <div class="card">
      <div class="card-header"><h2>Hardening</h2>${lockControl(lock)}</div>${lock === "locked" ? `
      <p class="hint st-lock-note">${LOCK_NOTE}</p>` : lock === "damaged" ? `
      ${LOCK_DAMAGED}` : ""}
      <div class="tweak-list">${HARDENING.map((tweak) => tweak.row(state, locked)).join("")}
      </div>
    </div>`;
}

type LoginJails = SystemTweaksState["loginJails"];
type LoginJailsReady = Exclude<LoginJails, { error: string }>;

const LIMIT_TEXT = `${JAIL_LIMITS.maxretry} failed logins within an hour`;

const NEVER_BLOCKED = fold("never-blocked", "Who is never blocked", `
            <p class="hint">This server, private networks and Cloudflare. If the panel is behind Cloudflare, every login comes from Cloudflare's addresses, so set up rate limiting in Cloudflare instead.</p>`);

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

/** The setting never changes sshd. */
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
  return taskNotice({
    title: problem,
    text: "Check that you can log in with an SSH key, then run this as root:",
    // Appended, so a file from following this before keeps its other lines.
    command: `printf '%s\\n' ${lines.map((line) => `'${line}'`).join(" ")} >> /etc/ssh/sshd_config.d/10-keys-only.conf\nsystemctl reload ssh`,
  });
}

function bansTable(bans: Ban[]): string {
  const command = `<p class="hint">Or run <code>fail2ban-client unban &lt;address&gt;</code>.</p>`;
  if (!bans.length) return `<details class="st-fold" id="st-bans"><summary>Blocked addresses: none</summary>${command}</details>`;
  const rows = bans.map((ban) => `
          <tr><td><span class="st-name">${esc(ban.ip)}</span><span class="hint st-detail">${ban.jail === PANEL_JAIL ? "Panel" : ban.jail === DOMAIN_JAIL ? "Custom domain, HTTPS" : "SSH"}, until ${esc(ban.until)}</span></td>
            <td class="st-state"><button class="btn btn-sm" type="button" data-jail="${esc(ban.jail)}" data-ip="${esc(ban.ip)}" onclick="unban(this)">Unblock</button></td></tr>`).join("");
  return `
      <details class="st-fold" id="st-bans">
        <summary>${badge(String(bans.length), "warn")} Blocked address${bans.length === 1 ? "" : "es"}</summary>
        <div class="table-scroll"><table class="st-table"><thead><tr><th>Address</th><th class="st-state"></th></tr></thead>
          <tbody>${rows}</tbody></table></div>${command}
      </details>`;
}

/** Logins through CloudPanel's custom domain reach the panel from loopback, so the sites' nginx counts them. */
function customDomainLine(jails: LoginJailsReady): string {
  const domain = jails.customDomain;
  if (!domain || !jails.panel || jails.jailsUnknown || jails.missing.length || jails.service === "masked") return "";
  if (!domain.supported) {
    return taskNotice({
      title: `Logins through ${esc(domain.name)} are not counted`,
      text: "Its vhost has more than one server block or server_name, so System Tweaks leaves it alone.",
    });
  }
  if (!domain.logged || !jails.running.includes(DOMAIN_JAIL)) {
    return taskNotice({ title: `Logins through ${esc(domain.name)} are not counted yet`, text: "Run this as root:", command: "clp-addons repair" });
  }
  return `<p class="hint st-suggest">An address blocked for failed logins through ${esc(domain.name)} loses every site on this server for that hour.</p>`;
}

function loginJailsCard(jails: LoginJails, locked: boolean): string {
  if ("error" in jails) {
    return `
    <div class="card" id="st-failed-logins">
      <div class="card-header"><h2>Failed logins</h2></div>
      <div class="alert st-alert" role="alert">${esc(jails.error)}</div>
    </div>`;
  }
  const install = jails.missing.length && (jails.panel || jails.ssh) ? `
      <p class="st-status">${badge("Not installed", "bad")} <span>These switches need ${listing(jails.missing)}.</span></p>
      <div class="st-install"><button class="btn" type="button" onclick="installFail2ban(this)">Install fail2ban</button></div>` : "";
  return `
    <div class="card" id="st-failed-logins">
      <div class="card-header"><h2>Failed logins</h2></div>
      <div class="tweak-list">${lockableRow("set-login-jails", {
        key: "panel",
        title: "Block panel login guessing",
        description: `Blocks an address from the panel for an hour after ${LIMIT_TEXT}.`,
        checked: jails.panel,
        onchange: "setLoginJails(this)",
        extra: `${statusLine(jailLine(jails, PANEL_JAIL, jails.panel))}${customDomainLine(jails)}${NEVER_BLOCKED}`,
      }, locked)}${lockableRow("set-login-jails", {
        key: "ssh",
        title: "Block SSH login guessing",
        description: `Blocks an address from SSH for an hour after ${LIMIT_TEXT}. It can block you too: an SSH client that offers several wrong keys counts, and so do failures from the hour before you switch this on.`,
        checked: jails.ssh,
        onchange: "setLoginJails(this)",
        extra: `${statusLine(jailLine(jails, "sshd", jails.ssh))}${sshdWarning(jails.sshd)}`,
      }, locked)}
      </div>${install}${jails.running.length ? bansTable(jails.bans) : ""}
    </div>`;
}

function accountMailForm(state: AccountMailState, viewer: string): string {
  const first = !state.from;
  // Before the first test, a mail service is the better start.
  const chosen = first ? state.profiles[0]?.id ?? null : state.profileId;
  const option = (id: string, name: string, selected: boolean) => `<option value="${esc(id)}"${selected ? " selected" : ""}>${esc(name)}</option>`;
  const to = Object.hasOwn(state.testTo, viewer) && state.testTo[viewer] || "your CloudPanel email address";
  return `
      <form class="st-sender${first ? "" : " st-sender-line"}" onsubmit="setAccountMailSender(event)">
        <div class="form-field"><label for="account-mail-through">Send through</label>
          <select id="account-mail-through" name="profileId">${option("", "This server", !chosen)}${
  state.profiles.map((profile) => option(profile.id, `${profile.name} (SMTP Relay)`, profile.id === chosen)).join("")}</select></div>
        <div class="form-field"><label for="account-mail-from">From</label>
          <input id="account-mail-from" name="from" type="email" required maxlength="254" autocomplete="off" placeholder="security@example.com" value="${esc(state.from)}"></div>
        <button class="btn btn-primary" type="submit">${first ? "Send me a test and turn on" : "Save and send me a test"}</button>
      </form>
      <p class="hint st-suggest">The test goes to ${esc(to)}.${state.profiles.length ? "" : ` Mail sent straight from a server often lands in spam; a profile in <a href="/addons/smtp/">SMTP Relay</a> sends it through a mail service.`}</p>`;
}

/** What an email looks like, before there is one; drawn like account-message.ts writes it. */
function accountMailExample(now: number): string {
  const when = new Date(now).toUTCString();
  return `
      <div class="st-example">
        <p class="hint">An example email</p>
        <div class="st-example-mail">
          <div class="st-example-top">${logosHtml(panelLogos())}<span>${when.slice(5, 16)}, ${when.slice(17, 22)}</span></div>
          <strong>Your password was changed</strong>
          <span>leo on panel.example.com</span>
          <ul><li class="st-example-new">New password</li><li>2FA still on</li><li>1 passkey still works</li></ul>
          <b>Not you?</b>
          <p>Set a new password.<br>Check your 2FA and passkeys.<br>Check the users in the Admin Area.</p>
        </div>
      </div>`;
}

const MAIL_STATES: Record<SentMail["state"], string> = { sent: "Sent", waiting: badge("Waiting", "info"), failed: badge("Not delivered", "bad") };

function mailList(mail: SentMail[]): string {
  if (!mail.length) return "";
  return fold("account-mail-list", mail.length === 1 ? "Last email" : `Last ${mail.length} emails`, `
          <table class="st-table"><tbody>${mail.map((each) => `
            <tr><td><span class="st-name">${esc(each.title)}</span><span class="hint st-detail">${esc(each.to)} · <span title="${esc(whenText(new Date(each.at).toISOString()))}">${esc(sinceText(new Date(each.at).toISOString()))}</span></span>${
  each.detail && each.state !== "sent" ? `<span class="hint st-detail">${esc(each.detail)}</span>` : ""}</td>
              <td class="st-state">${MAIL_STATES[each.state]}</td></tr>`).join("")}
          </tbody></table>`);
}

function accountMailAttention(state: AccountMailState, now: number): "warn" | undefined {
  if (!state.from) return undefined;
  const on = state.password || state.twoFactor || state.admins || state.signIns;
  return state.leftover || (on && (!state.running || state.problem || undelivered(state.mail, now).length)) ? "warn" : undefined;
}

export function accountMailCards(state: AccountMailState, locked: boolean, now: number, viewer = ""): string {
  if (!state.from) {
    return `
    <div class="card" id="account-emails">
      <div class="card-header"><h2>Account emails</h2></div>
      <div class="st-mail-setup">
        <div>
      <p class="st-lead">Warns people when something changes on their CloudPanel account.</p>${accountMailForm(state, viewer)}
        </div>${accountMailExample(now)}
      </div>
    </div>`;
  }
  const row = (key: keyof AccountMailSwitches, title: string, description: string) => lockableRow("set-account-mail", {
    key, title, description, checked: state[key], onchange: "setAccountMail(this)",
  }, locked);
  const on = state.password || state.twoFactor || state.admins || state.signIns;
  const status: Status = on && state.problem ? { text: `${badge("Not working", "warn")} <span>CloudPanel's accounts cannot be read, so no change is noticed.</span>`, why: state.problem }
    : on && !state.running ? mismatchLine(true, false) : state.leftover ? `${badge("Not removed", "warn")} <span>${RUN_REPAIR}</span>` : "";
  const last = state.mail.find((mail) => mail.state === "sent");
  return `
    <div class="card" id="account-emails">
      <div class="card-header"><h2>Account emails</h2></div>${status ? statusLine(status) : ""}
      <div class="tweak-list">${row("password", "Tell people when their password or email address changes", "A new address is told at the old one too.")}${
  row("twoFactor", "Tell people when their 2FA or passkeys change", "2FA turned on, off or set up again, and a passkey added or removed.")}${
  row("admins", "Tell administrators about administrators", "One added or removed, or a change to another one's account.")}${
  row("signIns", "Tell people about a sign-in from a new browser", "Also warns when only the password was right and the 2FA code is still missing.")}
      </div>
    </div>
    <div class="card" id="account-mail-sending">
      <div class="card-header"><h2>Sending${last ? `<span class="st-title-state"> · Last one sent ${esc(sinceText(new Date(last.at).toISOString()))}</span>` : ""}</h2></div>${
  state.relayOff ? statusLine(`${badge("SMTP Relay is off", "warn")} <span>These emails go straight from this server until it is on again.</span>`) : ""}${accountMailForm(state, viewer)}${mailList(state.mail)}
    </div>`;
}

const LOCK_NOTE = `Switches here and under Failed logins can go on but not off, and Panel PHP only moves to a newer version. To unlock, run ${commandHtml("clp-addons unlock system-tweaks")} as root.`;
const LOCK_DAMAGED = taskNotice({
  title: "Root's lock file cannot be trusted",
  text: "Switches here and under Failed logins can go on but not off. To see how to fix it, run this as root:",
  command: "clp-addons lock",
});

/** In Hardening's header: the button that switches everything on and locks, or the lock once there is one. */
function lockControl(lock: LockState): string {
  if (lock === "unlocked") return `<button class="btn" type="button" onclick="lockSettings(this)">Lock settings</button>`;
  return `<span class="badge st-locked">Locked by root</span>`;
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
  const updatesPanel = `
    <div class="card" id="st-updates">
      <div class="card-header"><h2>Automatic updates</h2></div>
      <div class="tweak-list">${updateRows(state.updates, state.settings)}
      </div>${statusList(state.updates, now)}${coverageDetails(state.updates)}
    </div>`;
  const bans = "error" in state.loginJails ? 0 : state.loginJails.bans.length;
  const backupAttention = state.backupCompression.enabled && !state.backupCompression.active ? "warn" : undefined;
  const tabs: SectionTab[] = [
    { id: "updates", label: "Updates", attention: updatesAttention(state.updates, now), content: updatesPanel },
    { id: "hardening", label: "Hardening", attention: hardeningAttention(state, lock), content: hardeningCard(state, lock) },
    { id: "failed-logins", label: "Failed logins", count: bans || undefined, attention: jailsAttention(state.loginJails), content: loginJailsCard(state.loginJails, locked) },
    { id: "account-emails", label: "Account emails", attention: accountMailAttention(state.accountMail, now), content: accountMailCards(state.accountMail, locked, now, viewer) },
    { id: "backups", label: "Remote backups", attention: backupAttention, content: backupCompressionCard(state.backupCompression) },
    { id: "ssh-login", label: "SSH login", content: motdCard(state, locked) },
  ];
  return `
    <div class="page-heading">
      <div>
        <h1>System Tweaks</h1>
      </div>
    </div>
    ${sectionShellHtml("system-tweaks", "System Tweaks sections", tabs, "updates")}`;
}
