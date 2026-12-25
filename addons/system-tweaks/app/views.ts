import { esc } from "../../../lib/app-http";
import { createAddonChrome, TWEAK_ROW_JS, sectionShellHtml, type SectionTab } from "../../../lib/app-ui";
import { mountPath } from "../../../lib/mount";
import { commandHtml, RUN_REPAIR, taskNotice } from "../../../lib/notices";
import type { LockState } from "../../../lib/root-locks";
import { HARDENING, type SystemTweaksState } from "../registry";
import type { CoverageRow, LastRun, UpdateSettings, UpdatesStatus } from "../updates";
import { MAX_BACKUP_LEVEL } from "../backup-compression";
import { DOMAIN_JAIL, JAIL_LIMITS, PANEL_JAIL, type Ban, type SshLogin } from "../login-jails";
import { MOTD_TWEAK } from "../motd";
import { badge, listing, lockableRow, mismatchLine, settingRow, stateRow, statusLine } from "./rows";

import STYLE from "./views.css" with { type: "text" };
import SCRIPT from "./views.client.js" with { type: "text" };

export const { layout } = createAddonChrome({ base: mountPath("system-tweaks"), css: STYLE, script: TWEAK_ROW_JS + SCRIPT });

function backupCompressionCard(state: SystemTweaksState["backupCompression"]): string {
  const available = state.supported && state.installed;
  const problem = esc(state.problem.charAt(0).toUpperCase() + state.problem.slice(1));
  const status = state.enabled
    ? (problem ? `${badge("Paused", "warn")} <span>${problem}</span>` : mismatchLine(true, state.active))
    : state.active || state.leftover ? `${badge("Still on", "warn")} <span>The backup command still makes backup.tar.zst. ${RUN_REPAIR}</span>`
    : state.supported ? problem : `${badge("Unavailable", "warn")} <span>${problem}</span>`;
  const select = (key: "level" | "threads", count: number, label: string) => `
    <label for="backup-${key}">${label}</label>
    <select id="backup-${key}" aria-label="${label}" data-current="${state[key]}" onchange="setBackupCompression(this)"${available ? "" : " disabled"}>
      ${Array.from({ length: count }, (_, index) => index + 1).map((value) => `<option value="${value}"${value === state[key] ? " selected" : ""}>${value}</option>`).join("")}
    </select>`;
  return `<div class="card">
    <div class="card-header"><h2>Remote backups</h2></div>
    <div class="tweak-list">${settingRow({
      key: "backup-compression", title: "Compress remote backups with Zstandard",
      description: [
        "CloudPanel's Remote Backups become backup.tar.zst, which its File Manager cannot extract. Old backups, database dumps, schedules and retention are unchanged.",
        "Higher compression levels can make smaller files but use more CPU time and memory.",
      ],
      checked: state.enabled, disabled: !available && !state.enabled, onchange: "setBackupCompression(this)",
      extra: `${statusLine(status)}
        <div class="st-backup-options">${select("level", MAX_BACKUP_LEVEL, "Compression level")}${select("threads", 8, "Worker threads")}</div>
        <p class="hint st-suggest">To restore a downloaded backup.tar.zst, run ${commandHtml("tar --zstd -xf ../backup.tar.zst")} over SSH, in an empty subdirectory next to it.</p>`,
    })}</div>
  </div>`;
}

const DAY_MS = 86_400_000;
/** How long a required reboot may wait, with automatic reboot off, before the page says so. */
const REBOOT_OVERDUE_DAYS = 7;

function updatesLine(status: UpdatesStatus): string {
  if (!status.installed) {
    return `${badge("Not installed", "bad")} <span>This needs unattended-upgrades, the distro's package for it.</span>`;
  }
  if (status.configUnknown) return `${badge("Unknown", "warn")} <span>apt's configuration could not be read: ${esc(status.configUnknown)}</span>`;
  if (status.stale) {
    const what = status.managed ? "Automatic updates are switched on, but their files are missing or changed."
      : "This is on in System Tweaks' settings, but its file is missing or changed.";
    const fix = status.timer.state === "masked"
      ? `Run ${commandHtml("systemctl unmask apt-daily.timer apt-daily-upgrade.timer")}, then ${commandHtml("clp-addons repair")}, as root.`
      : status.managed ? RUN_REPAIR : "Switch it on to put it back.";
    return `${badge("Not applied", "warn")} <span>${what} ${fix}</span>`;
  }
  if (status.leftover) {
    return status.managed
      ? `${badge("Not removed", "warn")} <span>This is off in System Tweaks' settings, but its file is still there. Switch it off to remove it.</span>`
      : mismatchLine(false, false, true);
  }
  if (status.enabled) {
    const next = status.timer.next ? `Next run ${esc(status.timer.next)}.` : "";
    if (status.managed) return next;
    const where = status.outsideSource ? ` in ${esc(status.outsideSource)}` : "";
    return `${badge("On", "ok")} <span>Configured outside System Tweaks${where}. ${next}</span>`;
  }
  if (!status.managed) return "";
  const why = status.overriddenBy
    ? `${esc(status.overriddenBy)} turns it off again after System Tweaks' file.`
    : status.timer.state !== "enabled"
      ? `apt-daily-upgrade.timer is ${esc(status.timer.state)}.`
      : "apt does not run it.";
  return `${badge("Off", "warn")} <span>${why}</span>`;
}

/**
 * Updates that run but leave CloudPanel's PHP to a manual apt upgrade. Under
 * System Tweaks' own file that is a fault; under someone else's it is only
 * what the switch would add.
 */
function phpGap(status: UpdatesStatus): string {
  const php = status.coverage.find((row) => row.name === "CloudPanel PHP");
  if (!status.enabled || !php || php.covered === "all") return "";
  return status.managed
    ? taskNotice({
      title: "CloudPanel's PHP is not updated automatically",
      text: "apt's configuration leaves it out, so its security fixes wait until you run this as root:",
      command: "apt update && apt upgrade",
    })
    : `<p class="hint st-suggest">Switch on Install updates automatically to also get CloudPanel's PHP security updates.</p>`;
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
    description: "With the distro's unattended-upgrades: its security updates and every PHP version CloudPanel ships.",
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
    return `${at}: installed ${count} update${count === 1 ? "" : "s"}${count ? ` (${run.packages.join(", ")})` : ""}.`;
  }
  if (run.outcome === "nothing") return `${at}: nothing to install.`;
  if (run.outcome === "failed") return `${at}: ${/\b404\s+Not Found\b/i.test(run.message)
    ? "A package download failed (HTTP 404)." : "Failed. See the details below."}`;
  return `${at}: no result logged yet.`;
}

/** When the box restarts by itself: the next update run sees the flag and reboots, then or at its set time. */
function selfReboot(status: UpdatesStatus): string {
  if (!status.enabled || !status.reboot) return "";
  const run = `the next update run${status.timer.next ? ` (${esc(status.timer.next)})` : ""}`;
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
  const failure = status.lastRun?.outcome === "failed"
    ? `<details class="st-run-details"><summary>Failure details</summary><pre>${esc(status.lastRun.message)}</pre></details>` : "";
  const overdue = required && !status.reboot && now - Date.parse(required.since) > REBOOT_OVERDUE_DAYS * DAY_MS
    ? taskNotice({
      title: `The server still runs the old ${required.packages.some((name) => name.startsWith("linux-")) ? "kernel" : "code"}`,
      text: `Automatic reboot is off. Restart the server, or switch on ${status.managed ? "" : "Install updates automatically, then "}Reboot when required.`,
    })
    : "";
  return `
      <dl class="kv st-kv">
        <dt>Last run</dt><dd>${esc(lastRunText(status.lastRun))}${failure}</dd>${required ? `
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

function jailLine(jails: LoginJailsReady, jail: string, on: boolean): string {
  if (jails.jailsUnknown) return `${badge("Unknown", "warn")} <span>${esc(jails.jailsUnknown)}</span>`;
  if (jail === PANEL_JAIL && jails.problem) return `${badge("Unknown", "warn")} <span>${esc(jails.problem)}</span>`;
  if (!on && jail === PANEL_JAIL) return mismatchLine(false, jails.running.some((name) => name === PANEL_JAIL || name === DOMAIN_JAIL), jails.leftover?.panel);
  if (!on) {
    const running = jails.running.includes(jail);
    if (jails.leftover?.ssh) return mismatchLine(false, running, true);
    // Its operator may run this jail without System Tweaks.
    return running ? "fail2ban runs an sshd jail, so it blocks SSH login guessing even with this off." : "";
  }
  if (jails.missing.length) return `${badge("Not running", "warn")} <span>Install fail2ban below.</span>`;
  if (jails.service === "masked") return `${badge("Not running", "warn")} <span>fail2ban.service is masked. Run ${commandHtml("systemctl unmask fail2ban")}, then ${commandHtml("clp-addons repair")}, as root.</span>`;
  if (jail === PANEL_JAIL && jails.panelLog === null) {
    return `${badge("Not running", "warn")} <span>This CloudPanel has no separate panel nginx to log failed logins from.</span>`;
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
  if (!domain || !jails.panel || jails.missing.length || jails.service === "masked") return "";
  if (!domain.supported) {
    return taskNotice({
      title: `Logins through ${esc(domain.name)} are not counted`,
      text: "Its vhost has more than one server block or server_name, so System Tweaks leaves it alone.",
    });
  }
  if (!domain.logged || !jails.running.includes(DOMAIN_JAIL)) {
    return taskNotice({ title: `Logins through ${esc(domain.name)} are not counted yet`, text: "Run this as root:", command: "clp-addons repair" });
  }
  return `<p class="hint st-suggest">Logins through ${esc(domain.name)} count too, and a block for those covers HTTPS on port 443 for every site on this server.</p>`;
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
        description: [
          `After ${LIMIT_TEXT}, fail2ban blocks the address from port 8443 for an hour, except this server and private networks.`,
          "Logins through Cloudflare are never blocked, because the server sees only Cloudflare's addresses; use Cloudflare's rate limiting there.",
        ],
        checked: jails.panel,
        onchange: "setLoginJails(this)",
        extra: `${statusLine(jailLine(jails, PANEL_JAIL, jails.panel))}${customDomainLine(jails)}`,
      }, locked)}${lockableRow("set-login-jails", {
        key: "ssh",
        title: "Block SSH login guessing",
        description: [
          `After ${LIMIT_TEXT}, fail2ban blocks the address from SSH for an hour.`,
          "An SSH client that offers several wrong keys counts as failed logins and could block you. Failed logins from the last hour already count when you switch this on.",
        ],
        checked: jails.ssh,
        onchange: "setLoginJails(this)",
        extra: `${statusLine(jailLine(jails, "sshd", jails.ssh))}${sshdWarning(jails.sshd)}`,
      }, locked)}
      </div>${install}${jails.running.length ? bansTable(jails.bans) : ""}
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

export function dashboardView(state: SystemTweaksState, now = Date.now(), lock: LockState = "unlocked"): string {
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
    { id: "backups", label: "Remote backups", attention: backupAttention, content: backupCompressionCard(state.backupCompression) },
    { id: "ssh-login", label: "SSH login", content: motdCard(state, locked) },
  ];
  return `
    <div class="page-heading">
      <div>
        <h1>System Tweaks</h1>
        <p>Every 15 minutes System Tweaks clears PHP and ImageMagick temp files that timed-out requests left in /tmp. PHP worker limits and memory sizing are in <a href="/addons/resource-limits/">Resource Limits</a>.</p>
      </div>
    </div>
    ${sectionShellHtml("system-tweaks", "System Tweaks sections", tabs, "updates")}`;
}
