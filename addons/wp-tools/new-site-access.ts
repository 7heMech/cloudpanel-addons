// What CloudPanel's New WordPress Site form offers beyond the panel's own
// fields, an administrator's settings:
//
// - `siteManagers`: whether site managers may choose plugins there too, from
//   the WordPress.org directory only. Off by default. Site managers already
//   create sites on that form, so letting them pick plugins there gives them
//   nothing of the Addons area. An uploaded zip is code nobody has reviewed, so
//   uploading stays an administrator's whatever this says.
// - `twoFactor`: whether the form offers two-factor sign-in for the new site's
//   administrator, ticked. Off by default, since it changes how that site is
//   signed in to.
// - `passwordManager`: what the page a new site lands on offers to save its
//   sign-in to. Every choice still shows the two-factor code to scan.
//
// They are markup in CloudPanel's templates, read when they are rendered, so
// changing one renders them again.

import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../../lib/atomic-write";

export const PASSWORD_MANAGERS = ["none", "bitwarden"] as const;
export type PasswordManager = (typeof PASSWORD_MANAGERS)[number];

export interface WpNewSiteAccess {
  siteManagers: boolean;
  twoFactor: boolean;
  passwordManager: PasswordManager;
}

export const DEFAULT_NEW_SITE_ACCESS: WpNewSiteAccess = { siteManagers: false, twoFactor: false, passwordManager: "none" };

export function isPasswordManager(value: unknown): value is PasswordManager {
  return PASSWORD_MANAGERS.includes(value as PasswordManager);
}

/** A file from before two-factor sign-in holds `siteManagers` alone. */
export function readNewSiteAccess(path: string): WpNewSiteAccess {
  if (!existsSync(path)) return { ...DEFAULT_NEW_SITE_ACCESS };
  const state = JSON.parse(readFileSync(path, "utf8")) as Partial<WpNewSiteAccess>;
  const twoFactor = state.twoFactor ?? DEFAULT_NEW_SITE_ACCESS.twoFactor;
  const passwordManager = state.passwordManager ?? DEFAULT_NEW_SITE_ACCESS.passwordManager;
  if (typeof state.siteManagers !== "boolean" || typeof twoFactor !== "boolean" || !isPasswordManager(passwordManager)) {
    throw new Error("the new-site settings are invalid");
  }
  return { siteManagers: state.siteManagers, twoFactor, passwordManager };
}

export function saveNewSiteAccess(path: string, state: WpNewSiteAccess): void {
  writeFileAtomic(path, `${JSON.stringify(state)}\n`, { mode: 0o600, createParent: true });
}
