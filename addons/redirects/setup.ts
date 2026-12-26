import type { ActionNeeded, ActionNeededCheck } from "../../lib/addon-definition";
import { connectionPermissions, type StoredAccess } from "../../lib/cloudflare/access";
import { readCloudflareStore } from "../../lib/cloudflare/store";
import { DEFAULT_EDGE_DEFAULTS } from "../../lib/cloudflare/edge";
import { PERMISSIONS } from "../../lib/cloudflare/tokens";
import { addonStateDir, CLOUDFLARE_STATE_DIR } from "../../lib/paths";
import { readState } from "../../lib/root-state";
import { emptyPolicy, parsePolicy, type Policy } from "./model";

const PAGE = "/addons/redirects/";

interface RedirectsSetupState {
  policy: Policy;
  connections: { id: string; label: string }[];
  tokens: Set<string>;
  reports: ({ id: string; active: boolean; zoneNames?: string[]; error: string | null } & StoredAccess)[];
}

function redirectsState(stateDir = addonStateDir("redirects"), rootUid = 0, cloudflareDir = CLOUDFLARE_STATE_DIR): RedirectsSetupState {
  const raw = readState<unknown>(`${stateDir}/policy.json`, rootUid, () => null);
  const policy = raw === null ? emptyPolicy() : parsePolicy(raw);
  const cf = readCloudflareStore({ stateDir: cloudflareDir, rootUid });
  const tokens = new Set(Object.entries(cf.tokens).filter(([, token]) => token).map(([id]) => id));
  return { policy, connections: cf.connections, tokens, reports: cf.reports };
}

/**
 * Whether Redirects works in Cloudflare through this connection: a redirect that
 * goes through Cloudflare has its domain in one of the connection's zones, or
 * Cloudflare already refused the connection redirect rules, which only
 * Redirects asks for. With no such redirect it needs nothing of any connection.
 */
export function redirectsUse(policy: Pick<Policy, "redirects">, report: { zoneNames?: string[]; refused?: string[] } | undefined): boolean {
  const viaCloudflare = policy.redirects.filter((redirect) => redirect.mode !== "local");
  if (!viaCloudflare.length || !report) return false;
  return viaCloudflare.some(({ source }) => (report.zoneNames ?? []).some((zone) => source === zone || source.endsWith(`.${zone}`)))
    || (report.refused ?? []).includes(PERMISSIONS.redirects.label);
}

/** One item per Cloudflare connection Redirects uses whose token lacks a permission it requires (`DNS: Edit` or `Single Redirect: Edit`). */
export function permissionActions(state: RedirectsSetupState): ActionNeeded[] {
  return state.connections.flatMap((connection) => {
    const report = state.reports.find((entry) => entry.id === connection.id);
    if (!(report?.active || report?.token?.readable) || !state.tokens.has(connection.id)) return [];
    if (!redirectsUse(state.policy, report)) return [];
    const { missing } = connectionPermissions(report, DEFAULT_EDGE_DEFAULTS, { includeDns: false, requireRedirects: true });
    if (!missing.length) return [];
    return [{
      title: missing.length > 1 ? "Cloudflare token needs permissions" : "Cloudflare token needs a permission",
      reason: `${connection.label}'s token lacks ${missing.join(", ")}, which Redirects needs; add ${missing.length > 1 ? "them" : "it"} to the token in Cloudflare`,
      href: `${PAGE}#redir-connection`,
    }];
  });
}

export const REDIRECTS_ACTIONS: ActionNeededCheck[] = [
  { id: "redirects-permissions", check: () => permissionActions(redirectsState()) },
];
