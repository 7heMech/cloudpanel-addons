import { join } from "node:path";
import { CLOUDFLARE_STATE_DIR, addonStateDir } from "./paths";
import { hasSharedCloudflareStore, readCloudflareStatus } from "./cloudflare/store";
import { readState } from "./root-state";

interface StoredConnections { connections?: ({ id?: string; provider?: string; zoneNames?: string[] } | null)[] }

/**
 * The zones the saved Cloudflare and PowerDNS connections reach, as last read,
 * to suggest one on a page. None from what cannot be read.
 */
export function knownZones({ cloudflareDir = CLOUDFLARE_STATE_DIR, dnsDir = addonStateDir("dns"), rootUid = 0 } = {}): string[] {
  const zones = new Set<string>();
  const cloudflare = { stateDir: cloudflareDir, rootUid };
  let shared = false;
  try {
    shared = hasSharedCloudflareStore(cloudflare);
    if (shared) for (const { zoneNames } of readCloudflareStatus(cloudflare).reports) for (const zone of zoneNames ?? []) zones.add(zone);
  } catch { /* DNS's own are still read */ }
  try {
    const { connections } = readState<StoredConnections>(join(dnsDir, "status.json"), rootUid, () => ({}));
    // What DNS saved about Cloudflare is from before the shared store.
    for (const connection of connections ?? []) {
      if (shared && connection?.provider !== "powerdns" && !connection?.id?.startsWith("pdns-")) continue;
      for (const zone of connection?.zoneNames ?? []) zones.add(zone);
    }
  } catch { /* not set up, or unreadable */ }
  return [...zones].sort();
}
