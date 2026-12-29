// What a site may still write where its storage is limited, for our own addons
// that write as its user: nothing is begun that cannot fit, and an error says
// that the storage is full. See docs/decisions/resource-limits.md#our-own-addons.
import { realpathSync } from "node:fs";
import { deviceOf, mountOf, quotaKernel, readMounts } from "./quota";
import { readUnixAccounts } from "./site-accounts";

export type SiteRoom = (user: string) => number | null;

/** What the kernel still lets a site's user write, in bytes; null without a limit, or when it cannot be told. */
export const siteRoom: SiteRoom = (user) => {
  try {
    const account = readUnixAccounts().get(user);
    const mount = account && mountOf(realpathSync(account.home), readMounts());
    const quota = mount && quotaKernel.get(deviceOf(mount), account.uid);
    return quota?.hard ? Math.max(0, quota.hard - quota.used) : null;
  } catch {
    return null;
  }
};

export const STORAGE_FULL = "the site's storage is full, so delete files it does not need or raise its limit in Resource Limits";
/** A write that fails uses up nearly all there is. */
const NOTHING_LEFT = 1024 * 1024;

/** Why something that wrote as `user` failed, with the full storage named where that is why. */
export function failureOf(message: string, user: string, room: SiteRoom = siteRoom): string {
  return (room(user) ?? Infinity) < NOTHING_LEFT ? `${message}: ${STORAGE_FULL}` : message;
}

const size = (bytes: number) => bytes >= 1024 ** 3 / 10 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`;

/** Why `bytes` more do not fit into the storage of `user`'s site, or "". */
export function roomShortage(user: string, bytes: number, room: SiteRoom = siteRoom): string {
  const left = room(user);
  if (left === null || bytes <= left) return "";
  return left < NOTHING_LEFT ? STORAGE_FULL
    : `not enough storage left for the site: it needs about ${size(bytes)}, and has ${size(left)}, so delete files it does not need or raise its limit in Resource Limits`;
}
