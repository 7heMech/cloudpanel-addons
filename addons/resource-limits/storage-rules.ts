// When a site is near its storage, full, or has its databases blocked. Pure, so
// every case is a test; see docs/decisions/resource-limits.md#storage-limits.

export const GB = 1024 ** 3;
/** Yellow, and an email. */
const NEAR = 0.8;
export const FULL = 1;
/** From here its databases take no new data. */
export const BLOCK = 1.1;
/** Below this they do again: the gap keeps a site at the edge from flapping. */
const UNBLOCK = 1.05;
/** UPDATE goes only here, as signing in and emptying a trash need it. */
const HOLD = 1.2;
/** Below this it comes back, before the rest does. */
const RELEASE = 1.15;
/** How long a site has to be below NEAR before another email can say it is not. */
const CALM_MS = 24 * 3600_000;

/** One thing a site is held to, with everything that counts towards it. */
export interface StorageLimit { bytes: number; used: number }

/**
 * What a site is held to: the limit of its category. The only place that
 * decides it, so a total over several sites would be one more entry, with all
 * their storage in `used`.
 */
export function limitsOf(category: number, site: { files: number; databases: number }): StorageLimit[] {
  return category > 0 ? [{ bytes: category, used: site.files + site.databases }] : [];
}

/** How full the fullest is; 0 without a limit. */
export const shareOf = (limits: StorageLimit[]) => Math.max(0, ...limits.map(({ bytes, used }) => used / bytes));

/** What the site may still add, below 0 when it is over; null without a limit. */
export const roomIn = (limits: StorageLimit[]): number | null => limits.length ? Math.min(...limits.map(({ bytes, used }) => bytes - used)) : null;

/** The kernel's limit for one of a site's users: what it has, and what the site may still add. Never 0, which is no limit. */
export const hardLimit = (used: number, room: number, block = 1024) => Math.max(block, Math.floor((used + room) / block) * block);

export type StorageLevel = "ok" | "near" | "full";
export const levelOf = (share: number): StorageLevel => share >= FULL ? "full" : share >= NEAR ? "near" : "ok";
/** Whether MySQL is worth asking how much of the files is in use. */
export const worthAsking = (share: number) => share >= NEAR;

/** What adds data. Triggers, events and routines run with these rights too, so losing them is enough; temporary tables are not in the site's storage. */
const ADDS = ["INSERT", "CREATE", "ALTER", "INDEX"] as const;
export type Right = (typeof ADDS)[number] | "UPDATE";

/** The rights a site's database users go without, given those they go without `now`. */
export function withheld(share: number, now: readonly string[]): Right[] {
  if (share < (now.length ? UNBLOCK : BLOCK)) return [];
  return share >= (now.includes("UPDATE") ? RELEASE : HOLD) ? [...ADDS, "UPDATE"] : [...ADDS];
}

export interface Told { at: number; /** Since when it is below again. */ below?: number }

/** Whether the administrators are to be told of a site, and what to remember of it. */
export function telling(told: Told | undefined, share: number, now: number): { tell: boolean; told?: Told } {
  if (share >= NEAR) return told ? { tell: false, told: { at: told.at } } : { tell: true };
  if (!told) return { tell: false };
  const below = told.below ?? now;
  return now - below >= CALM_MS ? { tell: false } : { tell: false, told: { at: told.at, below } };
}

/** "3.1 of 10 GB", "16.8 GB", "120 MB of 5 GB". */
export function gigabytes(bytes: number): string {
  const text = (bytes / GB).toFixed(1).replace(/\.0$/, "");
  return bytes > 0 && bytes < GB / 10 ? `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB` : `${text} GB`;
}
export function usedText(used: number, limit: number): string {
  const text = gigabytes(used);
  return limit ? `${limit >= GB / 10 && text.endsWith(" GB") ? text.slice(0, -3) : text} of ${gigabytes(limit)}` : text;
}
