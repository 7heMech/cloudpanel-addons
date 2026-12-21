/**
 * What Panel access and the panel's Cloudflare Tunnel read of Cloudflare: the
 * saved connections, the one whose token reaches a hostname's zone, and the
 * permissions that token lacks there.
 */
import { errorMessage } from "../../lib/errors";
import { ProviderError, type ApiFetch } from "../../lib/provider-http";
import { grants, selfReadPermission, targetFor, type TokenOwner } from "../../lib/cloudflare/access";
import { CloudflareApi, type CfZone } from "../../lib/cloudflare/api";
import { listCloudflareSecrets } from "../../lib/cloudflare/store";
import { PERMISSIONS, type PermissionName } from "../../lib/cloudflare/tokens";

export interface Connection { id: string; label: string; token: string }

export function connections(paths: { cloudflareDir: string; rootUid: number }): Connection[] {
  return listCloudflareSecrets({ stateDir: paths.cloudflareDir, rootUid: paths.rootUid });
}

export function apiFor(connection: Connection, options: { fetch?: ApiFetch }): CloudflareApi {
  return new CloudflareApi(connection.token, options.fetch);
}

export interface Found { connection: Connection; api: CloudflareApi; zone: CfZone }

/** Every connection reaching the longest active zone for the hostname, in the order they were saved. */
export async function findZone(hostname: string, list: Connection[], options: { fetch?: ApiFetch }): Promise<{ candidates: Found[]; errors: string[] }> {
  const errors: string[] = [];
  const read = await Promise.all(list.map(async (connection) => {
    const api = apiFor(connection, options);
    try { return { connection, api, zones: await api.zones() }; }
    catch (error) { errors.push(`${connection.label}: ${errorMessage(error)}`); return { connection, api, zones: [] }; }
  }));
  const matches = read.flatMap(({ connection, api, zones }) => zones
    .filter((zone) => zone.status === "active" && (hostname === zone.name || hostname.endsWith(`.${zone.name}`)))
    .map((zone) => ({ connection, api, zone })));
  const longest = Math.max(0, ...matches.map(({ zone }) => zone.name.length));
  return { candidates: matches.filter(({ zone }) => zone.name.length === longest), errors };
}

/** Which of `names` the token lacks for this zone, or why that cannot be told. */
export async function missingPermissions(api: CloudflareApi, zone: CfZone, names: readonly PermissionName[]): Promise<{ missing: string[]; owner: TokenOwner | null }> {
  const verified = await api.verify();
  const owner = { owner: verified.owner, accountId: verified.accountId };
  if (!verified.active || !verified.id) return { missing: ["an active token"], owner };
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
