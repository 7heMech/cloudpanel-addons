/**
 * What the root gateway, which always runs, looks after between two scheduled
 * checks. As with `verbs.ts`, an addon gives it a small file of its own: the
 * addon definitions would bring every addon into its memory.
 */
import { addressWatch } from "../addons/dns/address-watch";

type Watch = () => Promise<void>;

/** Runs each watch now, and again `everyMs` after it ended, so never twice at once. Returns what stops them. */
export function startWatches(watches: Watch[] = [addressWatch()], everyMs = 30_000): () => void {
  let stopped = false;
  const turn = async (watch: Watch): Promise<void> => {
    if (stopped) return;
    // Silent, as it would say the same at every turn; the scheduled check reports what is wrong.
    await watch().catch(() => {});
    setTimeout(turn, everyMs, watch).unref();
  };
  for (const watch of watches) void turn(watch);
  return () => { stopped = true; };
}
