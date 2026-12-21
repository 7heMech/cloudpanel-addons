import type { AccessLevel } from "../../lib/delegated-access";
import { DELEGATABLE_ADDONS, type DelegatableAddon } from "../../lib/delegated-addons";

/** A level for every delegatable addon: Off but for the ones given. */
export function levels(given: Partial<Record<DelegatableAddon, AccessLevel>> = {}): Record<DelegatableAddon, AccessLevel> {
  const off = Object.fromEntries(DELEGATABLE_ADDONS.map((addon) => [addon, "off"]));
  return { ...off, ...given } as Record<DelegatableAddon, AccessLevel>;
}
