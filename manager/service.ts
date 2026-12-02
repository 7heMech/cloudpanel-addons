// The manager's own privileged verbs. They go over the same gateway the
// addons use, so there is no second path to root.
import { callGatewayAction, type ActionResult } from "../lib/gateway-client";
import type { WebVerb } from "../lib/gateway-protocol";
import type { AccessAdminView, ManagerJobView } from "./action";
import type { PanelHold } from "../lib/panel-holds";
import type { SetupView } from "./setup";

export async function managerAction<T>(
  verb: WebVerb<"manager">,
  args: string[] = [],
  input?: string,
  timeout = 30_000,
): Promise<ActionResult<T>> {
  // The create verbs hand the work to systemd and return; nothing here waits
  // for an enable or an update to finish.
  return callGatewayAction("manager", verb, args, input, { timeout });
}

export async function latestManagerJobView(): Promise<ManagerJobView | null> {
  const result = await managerAction<{ job: ManagerJobView; log: string } | null>("job");
  return result.ok && result.data ? result.data.job : null;
}

const HOLDS_TTL_MS = 30_000;
let heldAt = 0;
let held: PanelHold[] = [];

/**
 * Nothing to show when the gateway cannot say: the page stays usable, and
 * `clp-addons status` has the same list. Kept for half a minute, since it
 * changes only with a package upgrade or `repair --rebaseline`, and each
 * answer has root query dpkg.
 */
export async function panelHolds(now = Date.now()): Promise<PanelHold[]> {
  if (now - heldAt < HOLDS_TTL_MS) return held;
  const result = await managerAction<PanelHold[]>("holds");
  if (!result.ok || !Array.isArray(result.data)) return [];
  heldAt = now;
  held = result.data;
  return held;
}

export async function seenNews(): Promise<{ since: string; seen: string[] }> {
  const result = await managerAction<{ since: string; seen: string[] }>("news-seen");
  const data = result.ok ? result.data : null;
  return typeof data?.since === "string" && Array.isArray(data.seen) ? data : { since: "0.0.0", seen: [] };
}

export async function setupAction(user: string, change: string[] = [], fresh = false): Promise<ActionResult<SetupView>> {
  return managerAction<SetupView>(change.length ? "setup-pref" : "setup", [`--user=${user}`, ...change, ...fresh ? ["--fresh=1"] : []]);
}

export async function accessGet(): Promise<ActionResult<AccessAdminView>> {
  return managerAction<AccessAdminView>("access-get");
}

export async function accessSave(body: unknown): Promise<ActionResult<AccessAdminView>> {
  return managerAction<AccessAdminView>("access-save", [], JSON.stringify(body));
}
