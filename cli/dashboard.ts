import { detectAddresses, type Addresses } from "../lib/addresses";
import { panelCustomDomain } from "../lib/panel-custom-domain";
import { masterVhostHost } from "../lib/panel-vhost";
import { panelUserUid } from "../lib/unix-ids";

export interface DashboardHost {
  /** CloudPanel's custom domain, served on 443 by the sites' Nginx. */
  customDomain?: string;
  /** A hostname in the panel's own port-8443 server block. */
  vhostHost: string | null;
  addresses: Addresses;
}

/**
 * Where the operator opens the Addons page: the custom domain when CloudPanel
 * has one, else the panel's own port 8443 by hostname or public address.
 */
export function dashboardUrlFor(host: DashboardHost): string {
  if (host.customDomain) return `https://${host.customDomain}/addons/`;
  const name = host.vhostHost ?? host.addresses.ipv4 ?? (host.addresses.ipv6 ? `[${host.addresses.ipv6}]` : null);
  return `https://${name ?? "<server-ip>"}:8443/addons/`;
}

export function dashboardUrl(): string {
  const panelUid = panelUserUid();
  return dashboardUrlFor({
    customDomain: panelCustomDomain(panelUid === null ? [0] : [0, panelUid]),
    vhostHost: masterVhostHost(),
    addresses: detectAddresses(),
  });
}
