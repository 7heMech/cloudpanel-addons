import { dashboardUrl } from "./addons";
import { enabledAddons, ADDONS, addonEnabled, addonHandler, phpGuardOptedOut } from "../addons/catalog";
import type { AddonSpec } from "../lib/addon-definition";
import { secureRegularFile } from "./artifacts";
import { type NginxProxyStatus, type TargetStatus, inspectNginxProxy, inspectTemplates } from "./inject";
import { CLI_BIN, MANAGER_UNIT, SOCKET_PATH } from "../lib/paths";
import { mountPath } from "../lib/mount";
import { inspectPhpGuard } from "../lib/php-guard";
import { managerSocketProblem, unitPid } from "./provision";
import { unitActive } from "../lib/systemd";
import { installedInjections, panelHolds } from "./reconcile";
import { CLOUDPANEL_RANGE, describeRange, panelVersion, rangeFit, readPanelVersion, unplacedPanelVersion, type PanelReading } from "../lib/cloudpanel-version";
import { holdAdvice, holdSummary } from "../lib/panel-holds";
import { CLI_VERSION } from "../lib/version";
import { log, paint, requireRoot } from "../lib/log";
function statusValue(value: string, ok: boolean): string {
  return paint(ok ? "32" : "31", value);
}

function nginxStatus(status: NginxProxyStatus): string {
  if (status.state === "ok") return statusValue("VHost Injected & Verified ✓", true);
  return statusValue(status.detail ?? "Needs repair", false);
}

function panelBlockStatus(spec: AddonSpec): string {
  if (!addonEnabled(spec)) return "Not enabled";
  const { ok, text } = spec.panelBlock!.inspect();
  return statusValue(text, ok);
}

function phpGuardStatus(): string {
  const { guarded, unguarded, optedOut } = inspectPhpGuard({ optedOut: phpGuardOptedOut() });
  if (guarded.length === 0 && unguarded.length === 0) return "No PHP-FPM found";
  if (optedOut) return statusValue("off in System Tweaks", false);
  if (unguarded.length === 0) return statusValue(`upload_progress Off on ${guarded.join(", ")} ✓`, true);
  return statusValue(`missing on ${unguarded.join(", ")}; run repair`, false);
}

function anchorStatus(statuses: TargetStatus[]): string {
  if (statuses.length === 0) return "Not configured";
  const required = statuses.filter((status) => {
    if (status.addon === "manager") return true;
    const spec = ADDONS[status.addon];
    return spec?.targets.find((target) => target.slug === status.slug)?.required;
  });
  if (required.every((status) => status.state === "ok")) return statusValue("Twig Templates Patched ✓", true);
  // Repair cannot put these right; the list below says what can.
  if (statuses.some((status) => status.state === "upstream-changed")) return statusValue("Some paused; see below", false);
  return statusValue("Needs repair", false);
}

function panelStatus(reading: PanelReading): string {
  const installed = reading.version;
  const fit = rangeFit(installed);
  const range = `this release supports ${describeRange(CLOUDPANEL_RANGE)}`;
  if (fit === "within") return statusValue(`${installed} (${range}) ✓`, true);
  if (fit === "unknown") return statusValue(`${unplacedPanelVersion(reading)} (${range})`, false);
  return statusValue(`${installed}, ${fit === "below" ? "older" : "newer"} than this release supports (${describeRange(CLOUDPANEL_RANGE)})`, false);
}

/** Reuses the version read at the start of status for `before`, while still re-querying dpkg on a baseline mismatch. */
function versionReaderFrom(initial: string | null): () => string | null {
  let first = true;
  return () => {
    if (first) {
      first = false;
      return initial;
    }
    return panelVersion();
  };
}

function socketStatus(): string {
  const problem = managerSocketProblem();
  return statusValue(`UNIX Socket (${SOCKET_PATH}) — ${problem ?? "ready"}`, problem === null);
}

/**
 * Root only: the records it checks CloudPanel's files against keep their text
 * where only root can read it, and as another user every patched file would
 * look edited.
 */
export async function cmdStatus(): Promise<void> {
  requireRoot("status", "reads records only root can read");
  const specs = enabledAddons();
  const managerState = unitActive(MANAGER_UNIT);
  const active = managerState === "active";
  const pid = unitPid(MANAGER_UNIT);
  const line = "─".repeat(64);

  log.plain(` CloudPanel Addons  v${CLI_VERSION.replace(/^v/, "")}`);
  log.plain(line);
  log.plain(" Status");
  log.plain(`   • Manager unit ${statusValue(managerState, active)}`);
  log.plain(`   • Manager PID  ${statusValue(pid ?? "not available", active && pid !== null)}`);
  log.plain(`   • Socket       ${socketStatus()}`);
  const panelReading = readPanelVersion();
  log.plain(`   • CloudPanel  ${panelStatus(panelReading)}`);
  // Asked once each: the summary lines and the paused list below read the same answers.
  const templates = inspectTemplates(installedInjections(), { panelVersion: versionReaderFrom(panelReading.version) });
  const proxy = inspectNginxProxy({ panelVersion: versionReaderFrom(panelReading.version) });
  log.plain(`   • Nginx       ${nginxStatus(proxy)}`);
  for (const spec of Object.values(ADDONS).filter((item) => item.panelBlock)) {
    log.plain(`   • ${spec.panelBlock!.label.padEnd(11)} ${panelBlockStatus(spec)}`);
  }
  log.plain(`   • Anchors     ${anchorStatus(templates)}`);
  log.plain(`   • PHP guard   ${phpGuardStatus()}`);
  const holds = panelHolds(templates, proxy);
  if (holds.length) {
    log.plain();
    log.plain(" Paused until checked");
    for (const hold of holds) {
      log.plain(`   • ${hold.addons.join(", ")}: ${holdSummary(hold)}`);
      log.plain(`     ${holdAdvice(hold)}`);
    }
  }
  log.plain();
  log.plain(" Installed Addons");
  log.plain("   NAME       ROUTE              ACTION        STATE");
  if (specs.length === 0) log.plain("   (none)");
  for (const spec of specs) {
    const action = secureRegularFile(CLI_BIN, true) ? "Verified ✓" : "Missing";
    const mounted = addonHandler(spec.name) !== undefined;
    const ready = active && mounted && action !== "Missing";
    const state = !mounted ? "not mounted" : action === "Missing" ? "action missing" : ready ? "ready" : "manager inactive";
    log.plain(`   ${spec.name.padEnd(10)} ${mountPath(spec.name).padEnd(18)} ${action.padEnd(13)} ${statusValue(state, ready)}`);
  }
  log.plain();
  log.plain(` Dashboard URL: ${dashboardUrl()}`);
  log.plain(line);
}
