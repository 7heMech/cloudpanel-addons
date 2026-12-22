import { compareAscii } from "../../lib/compare";

interface FleetState<T> {
  sites: Record<string, T>;
}

/** Forgets domains the panel no longer has, so a recreated site starts fresh. */
export function pruneFleet<T>(state: FleetState<T>, domains: Set<string>): Record<string, T> {
  const dropped: Record<string, T> = {};
  // A panel that lists no site at all is far likelier a bad read than every
  // site deleted at once, so nothing is forgotten on it.
  if (domains.size === 0) return dropped;
  for (const [domain, record] of Object.entries(state.sites)) {
    if (domains.has(domain)) continue;
    dropped[domain] = record;
    delete state.sites[domain];
  }
  return dropped;
}

/**
 * A pass is bounded even when one site's PHP or a download stalls, so the next
 * one carries on from the sites it left.
 */
export function leastRecentlyChecked<S extends { domain: string }>(
  sites: S[],
  records: Record<string, { checkedAt: string } | undefined>,
): S[] {
  return [...sites].sort((a, b) => compareAscii(records[a.domain]?.checkedAt ?? "", records[b.domain]?.checkedAt ?? ""));
}
