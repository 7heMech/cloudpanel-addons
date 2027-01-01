/**
 * Follows a router's IPv4 between DNS's checks. The root gateway runs this all
 * the time, so it only looks, saves what the page shows of that, and starts
 * DNS's check, which writes the records; and it imports little.
 */
import { existsSync } from "node:fs";
import { isBehindRouter, lookFile, readLook, type Look } from "../../lib/addresses";
import { hasSharedCloudflareStore, readCloudflareConnections } from "../../lib/cloudflare/store";
import { queueAddonPassAsync } from "../../lib/job-store";
import { addonConfigFile, addonStateDir, CLOUDFLARE_STATE_DIR } from "../../lib/paths";
import { readState } from "../../lib/root-state";
import { parsePolicy } from "./model";
import { lookOutside, saveLook, type DnsFiles, type LookOptions } from "./public-address";

/** DNS's scheduled check. */
export const DNS_PASS = { addon: "dns", verb: "reconcile", description: "Check and enforce DNS for CloudPanel sites", runtime: 1800 };

interface WatchOptions {
  files?: DnsFiles & { cloudflareDir: string };
  look?: LookOptions;
  now?: () => number;
  startCheck?: () => Promise<boolean>;
}

const FILES = { configFile: addonConfigFile("dns"), stateDir: addonStateDir("dns"), cloudflareDir: CLOUDFLARE_STATE_DIR, rootUid: 0 };

/** Whether DNS keeps records, by itself, to an IPv4 that only others can tell. Read at each look, so a change counts from the next one. */
function isFollowed({ configFile, stateDir, cloudflareDir, rootUid }: typeof FILES, { interfaces, kernel }: LookOptions): boolean {
  if (!existsSync(configFile) || !isBehindRouter(interfaces, kernel)) return false;
  const raw = readState<unknown>(`${stateDir}/policy.json`, rootUid, () => null);
  if (raw === null) return false;
  const { automatic, server, connections, powerdns = [] } = parsePolicy(raw);
  const shared = { stateDir: cloudflareDir, rootUid };
  const cloudflare = hasSharedCloudflareStore(shared) ? readCloudflareConnections(shared) : connections;
  return automatic && !server.ipv4 && cloudflare.length + powerdns.length > 0;
}

/** The IPv4 DNS's last check went by. */
function checkedIpv4({ stateDir, rootUid }: DnsFiles): string | undefined {
  return readState<{ addresses?: { ipv4?: { now: string } } }>(`${stateDir}/status.json`, rootUid, () => ({})).addresses?.ipv4?.now;
}

/** All the page shows of a look; the time of the last good one is for DNS's check to keep up. */
const shown = ({ confirmedAt: _, ...rest }: Look) => JSON.stringify(rest);

export function addressWatch({ files = FILES, look = {}, now = Date.now, startCheck = () => queueAddonPassAsync(DNS_PASS) }: WatchOptions = {}): () => Promise<void> {
  /** The IPv4 a check went by, or was started for. What that one could not write is for the next scheduled one. */
  let handled: string | null = null;
  return async () => {
    if (!isFollowed(files, look)) return;
    const found = await lookOutside(files, now, look);
    if (shown(found) !== shown(readLook(lookFile(files.stateDir), files.rootUid))) saveLook(files, found);
    const { ipv4 } = found;
    if (!ipv4 || ipv4 === handled || !isFollowed(files, look)) return;
    // While a check runs no other starts, so the next look tries again.
    if (ipv4 === checkedIpv4(files) || await startCheck()) handled = ipv4;
  };
}
