/**
 * What Panel access and the panel's Cloudflare Tunnel read of Cloudflare: the
 * saved connections, the one whose token reaches a hostname's zone, and the
 * permissions that token lacks there.
 */
import { errorMessage } from "../../lib/errors";
import { ProviderError, type ApiFetch, type Backoff } from "../../lib/provider-http";
import { grants, selfReadPermission, targetFor, type TokenOwner } from "../../lib/cloudflare/access";
import { CloudflareApi, tokenOwner, type CfZone } from "../../lib/cloudflare/api";
import { listCloudflareSecrets, sharedBackoff } from "../../lib/cloudflare/store";
import { PERMISSIONS, type PermissionName } from "../../lib/cloudflare/tokens";

export interface Connection { id: string; label: string; token: string; backoff: Backoff }

export function connections(paths: { cloudflareDir: string; cloudflareLockFile: string; rootUid: number }): Connection[] {
  const store = { stateDir: paths.cloudflareDir, lockFile: paths.cloudflareLockFile, rootUid: paths.rootUid };
  const backoff = sharedBackoff(store);
  return listCloudflareSecrets(store).map((connection) => ({ ...connection, backoff }));
}

export function apiFor(connection: Connection, options: { fetch?: ApiFetch }): CloudflareApi {
  return new CloudflareApi(connection.token, options.fetch, connection.backoff);
}

export interface Found { connection: Connection; api: CloudflareApi; zone: CfZone }

export const TUNNEL_DOMAIN = ".cfargotunnel.com";
export const pointsAtTunnel = (record: { type: string; content: string }) => record.type === "CNAME" && record.content.toLowerCase().endsWith(TUNNEL_DOMAIN);

/** Every connection reaching the longest active zone for the hostname, in the order they were saved. */
export async function findZone(hostname: string, list: Connection[], options: { fetch?: ApiFetch }): Promise<{ candidates: Found[]; errors: string[]; unanswered: string | null }> {
  const errors: string[] = [];
  let unanswered: string | null = null;
  const read = await Promise.all(list.map(async (connection) => {
    const api = apiFor(connection, options);
    try { return { connection, api, zones: await api.zones() }; }
    catch (error) {
      errors.push(`${connection.label}: ${errorMessage(error)}`);
      if (error instanceof ProviderError && error.status === 0) unanswered ??= errorMessage(error);
      return { connection, api, zones: [] };
    }
  }));
  const matches = read.flatMap(({ connection, api, zones }) => zones
    .filter((zone) => zone.status === "active" && (hostname === zone.name || hostname.endsWith(`.${zone.name}`)))
    .map((zone) => ({ connection, api, zone })));
  const longest = Math.max(0, ...matches.map(({ zone }) => zone.name.length));
  return { candidates: matches.filter(({ zone }) => zone.name.length === longest), errors, unanswered };
}

/**
 * The connection something at Cloudflare was made with or, once that is gone,
 * another whose token reaches the same zone and account, one holding `names`
 * first. `lacks` says what the only ones left miss, or null when none reaches
 * it; `unanswered` that Cloudflare did not say whether one does.
 */
export async function connectionFor(
  made: { connectionId?: string; hostname?: string; zoneId?: string; accountId?: string }, names: readonly PermissionName[], list: Connection[], options: { fetch?: ApiFetch },
): Promise<{ connection: Connection; api: CloudflareApi } | { lacks: string[] | null; unanswered?: string | null }> {
  const connection = list.find((entry) => entry.id === made.connectionId);
  if (connection) return { connection, api: apiFor(connection, options) };
  if (!made.hostname) return { lacks: null };
  const { candidates, unanswered } = await findZone(made.hostname, list, options);
  const matching = candidates.filter(({ zone }) => zone.id === made.zoneId && zone.account.id === made.accountId);
  if (!matching.length) return { lacks: null, unanswered };
  const held = await Promise.allSettled(matching.map(({ api, zone }) => missingPermissions(api, zone, names)));
  const ready = held.findIndex((entry) => entry.status === "fulfilled" && !entry.value.missing.length);
  const chosen = ready !== -1 ? ready : held.findIndex((entry) => entry.status === "rejected");
  if (chosen !== -1) return matching[chosen]!;
  return { lacks: matching.length === 1 ? (held[0] as PromiseFulfilledResult<{ missing: string[] }>).value.missing : names.map((name) => PERMISSIONS[name].label), unanswered };
}

/** What a page says beside Edit token, or under a heading that says what it stops. */
export const lacksText = (label: string, missing: string[]) => `${label}'s token lacks ${missing.join(", ")}.`;

/** What `missingPermissions` says of a token Cloudflare no longer takes. */
export const NO_ACTIVE_TOKEN = "an active token";

/** Which of `names` the token lacks for this zone, or why that cannot be told. */
export async function missingPermissions(api: CloudflareApi, zone: CfZone, names: readonly PermissionName[]): Promise<{ missing: string[]; owner: TokenOwner }> {
  const verified = await api.verify();
  const owner = tokenOwner(verified);
  if (!verified.active || !verified.id) return { missing: [NO_ACTIVE_TOKEN], owner };
  let list;
  try {
    list = await api.policies(owner, verified.id);
  } catch (error) {
    if (error instanceof ProviderError && (error.status === 401 || error.status === 403)) return { missing: [selfReadPermission(owner.owner)], owner };
    throw error;
  }
  const target = { id: zone.id, accountId: zone.account.id };
  const missing = names.map((name) => PERMISSIONS[name])
    .filter((permission) => !grants(list, permission, targetFor(permission, target, owner)))
    .map((permission) => permission.label);
  return { missing, owner };
}
