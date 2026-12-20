// Delegated, site-scoped addon access for CloudPanel Site Managers and Users.
//
// Root owns `/var/lib/clp-addons/manager/access.json` (0640 root:clp-addons),
// validated through one descriptor opened without following links, matching
// lib/root-locks.ts. Only a missing file means the backwards-compatible
// defaults; any symlink, untrusted owner/mode, or invalid schema fails closed
// to Off for every non-administrator.
import { chmodSync, chownSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { failAction } from "./action";
import { addonStateDir, LOCK_DIR, ROOT_UID, SERVICE_GROUP } from "./paths";
import { writeFileAtomic } from "./atomic-write";
import { withFileLockSync } from "./file-lock";
import { withPanelDb } from "./panel-db";
import { PANEL_USER_NAME_RE, panelUserRole, panelUserSites } from "./panel-users";
import { isTrustedDirectory, readTrustedJsonFile } from "./trusted-file";

/**
 * The only addons that may ever be delegated to non-administrators.
 * Server-wide addons (System Tweaks, Firewall, Resource Limits, SMTP Relay,
 * Terminal, Manager), Redirects, Panel Tweaks, Security Keys and WP Tools
 * are never accepted here.
 */
export const DELEGATABLE_ADDONS = ["dns", "git", "maintenance", "instatic", "stager"] as const;
export type DelegatableAddon = (typeof DELEGATABLE_ADDONS)[number];

export const ACCESS_LEVELS = ["off", "read", "write"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

export const DELEGATED_ROLES = ["ROLE_SITE_MANAGER", "ROLE_USER"] as const;
export type DelegatedRole = (typeof DELEGATED_ROLES)[number];

/** Addons that only Site Managers (never CloudPanel Users) may be granted. */
export const SITE_MANAGER_ONLY_ADDONS: readonly DelegatableAddon[] = ["stager"];

export const ACCESS_FILE = `${addonStateDir("manager")}/access.json`;
export const ACCESS_LOCK = `${LOCK_DIR}/access.lock`;

export interface AccessPolicy {
  version: 1;
  roles: Record<DelegatedRole, Record<DelegatableAddon, AccessLevel>>;
  users: Record<string, Partial<Record<DelegatableAddon, AccessLevel>>>;
}

export interface AccessPolicyState {
  policy: AccessPolicy;
  damaged: boolean;
  error?: string;
}

export type AccessSource = "admin" | "override" | "role" | "restricted" | "damaged" | "inactive";

export interface EffectiveAccess {
  level: AccessLevel;
  source: AccessSource;
}

export interface DelegatedAddonMeta {
  addon: DelegatableAddon;
  title: string;
  summary?: string;
  readSummary: string;
  writeSummary: string;
  readActions?: readonly string[];
  writeActions?: readonly string[];
  scopeNote?: string;
  siteManagerOnly?: true;
  userNote?: string;
  /** Site tab slug in lib/site-context.ts when this addon mounts inside /site/<domain>/. */
  tabSlug?: string;
  /** Whether /addons/access/preview can render a read-only site view for this addon. */
  previewable?: true;
}

export const DELEGATED_ADDON_META: Record<DelegatableAddon, DelegatedAddonMeta> = {
  dns: {
    addon: "dns",
    title: "DNS",
    summary: "Zone status, DNS sync, SSL retries, and verification TXT records.",
    readSummary: "View a site's HTTP and Mail role names, zone status, nameservers, site records, SSL status, and site diagnostics.",
    writeSummary: "Sync a site's assigned DNS roles, retry Let's Encrypt on a self-signed site, and add or remove safe verification TXT records.",
    readActions: [
      "HTTP and Mail role names",
      "Zone status, nameservers, and site records",
      "SSL status and site diagnostics",
    ],
    writeActions: [
      "Sync assigned DNS roles",
      "Retry Let's Encrypt on a self-signed site",
      "Add or remove safe verification TXT records",
    ],
    tabSlug: "dns",
    previewable: true,
  },
  git: {
    addon: "git",
    title: "Git Deploy",
    summary: "Repository setup, deployments, deploy keys, and push webhooks.",
    readSummary: "View a site's repository, branch, public deploy key, and deployment output.",
    writeSummary: "Configure the repository, deploy, rotate deploy keys or push webhooks, and disconnect Git Deploy.",
    readActions: [
      "Repository, branch, and public deploy key",
      "Deployment output",
    ],
    writeActions: [
      "Configure the repository and deploy",
      "Rotate deploy keys or push webhooks",
      "Disconnect Git Deploy",
    ],
    tabSlug: "git",
    previewable: true,
  },
  maintenance: {
    addon: "maintenance",
    title: "Maintenance Mode",
    summary: "Per-site switch, bypass IPs, and custom page. Global stays admin-only.",
    readSummary: "View a site's maintenance state, per-site bypass IPs, and maintenance page preview.",
    writeSummary: "Toggle maintenance mode, edit per-site bypass IPs, and edit or reset a site's custom page. Global maintenance stays admin-only.",
    readActions: [
      "Site maintenance state and per-site bypass IPs",
      "Maintenance page preview",
    ],
    writeActions: [
      "Toggle site maintenance mode",
      "Edit per-site bypass IPs",
      "Edit or reset the site's custom page",
    ],
    scopeNote: "Global maintenance stays administrator-only.",
    tabSlug: "maintenance",
    previewable: true,
  },
  instatic: {
    addon: "instatic",
    title: "Instatic CMS",
    summary: "Owned instances, updates, and snapshots. Creating or deleting needs Site Manager.",
    readSummary: "View owned Instatic instances, container status, logs, and jobs.",
    writeSummary: "Start, stop, restart, update, recreate, and snapshot owned instances; creating and deleting Instatic sites (deleting also removes the CloudPanel site) requires Site Manager or Administrator.",
    readActions: [
      "Owned Instatic instances and container status",
      "Logs and jobs",
    ],
    writeActions: [
      "Start, stop, restart, update, recreate, and snapshot owned instances",
      "Create and delete Instatic sites (Site Manager or Administrator; deleting also removes the CloudPanel site)",
    ],
    userNote: "Users manage assigned Instatic sites only. Creating and deleting Instatic sites requires Site Manager.",
  },
  stager: {
    addon: "stager",
    title: "Stager",
    summary: "Staging clones and live promotions. Site Manager only.",
    readSummary: "View staging copies and promotion history on sites.",
    writeSummary: "Clone sites to staging and promote staging copies back to live.",
    readActions: [
      "Staging copies and promotion history on sites",
    ],
    writeActions: [
      "Clone sites to staging",
      "Promote staging copies back to live",
    ],
    siteManagerOnly: true,
    userNote: "Site Manager only. Stager creates new CloudPanel sites, which Users cannot open.",
    tabSlug: "stager",
    previewable: true,
  },
};

export function isDelegatableAddon(addon: string): addon is DelegatableAddon {
  return (DELEGATABLE_ADDONS as readonly string[]).includes(addon);
}

export function isAccessLevel(value: unknown): value is AccessLevel {
  return typeof value === "string" && (ACCESS_LEVELS as readonly string[]).includes(value);
}

export function isDelegatedRole(role: string): role is DelegatedRole {
  return (DELEGATED_ROLES as readonly string[]).includes(role);
}

/** Resolves the highest non-admin CloudPanel role present on a session. */
export function primaryDelegatedRole(roles: readonly string[] | null | undefined): DelegatedRole | null {
  if (!roles) return null;
  if (roles.includes("ROLE_SITE_MANAGER")) return "ROLE_SITE_MANAGER";
  if (roles.includes("ROLE_USER")) return "ROLE_USER";
  return null;
}

export function roleMayDelegateAddon(role: DelegatedRole, addon: DelegatableAddon): boolean {
  return !(role === "ROLE_USER" && SITE_MANAGER_ONLY_ADDONS.includes(addon));
}

export function levelSatisfies(actual: AccessLevel, required: "read" | "write"): boolean {
  return required === "read" ? actual === "read" || actual === "write" : actual === "write";
}

export function accessLevelLabel(level: AccessLevel): string {
  if (level === "write") return "Site Write";
  if (level === "read") return "Read";
  return "Off";
}

export function roleLabel(role: string): string {
  if (role === "ROLE_ADMIN") return "Admin";
  if (role === "ROLE_SITE_MANAGER") return "Site Manager";
  if (role === "ROLE_USER") return "User";
  return role;
}

/**
 * Backwards-compatible defaults when access.json does not exist yet:
 * Git Deploy and Instatic keep Site Write for Site Managers so upgrades break
 * nothing; newly delegated addons and CloudPanel Users start at Off.
 */
export function defaultAccessPolicy(): AccessPolicy {
  return {
    version: 1,
    roles: {
      ROLE_SITE_MANAGER: {
        dns: "off",
        git: "write",
        maintenance: "off",
        instatic: "write",
        stager: "off",
      },
      ROLE_USER: {
        dns: "off",
        git: "off",
        maintenance: "off",
        instatic: "off",
        stager: "off",
      },
    },
    users: Object.create(null),
  };
}

/** Fail-closed policy used whenever access.json exists but cannot be trusted or parsed. */
export function allOffAccessPolicy(): AccessPolicy {
  return {
    version: 1,
    roles: {
      ROLE_SITE_MANAGER: { dns: "off", git: "off", maintenance: "off", instatic: "off", stager: "off" },
      ROLE_USER: { dns: "off", git: "off", maintenance: "off", instatic: "off", stager: "off" },
    },
    users: Object.create(null),
  };
}

export class InvalidAccessPolicyError extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validates and normalizes an access policy from disk or an admin save request.
 * Throws InvalidAccessPolicyError on any unknown addon, invalid level, bad
 * username, or attempt to grant a Site-Manager-only addon to a CloudPanel User.
 */
export function parseAccessPolicy(
  raw: unknown,
  options: { userRoles?: ReadonlyMap<string, string>; requireAllAddons?: boolean } = {},
): AccessPolicy {
  if (!isPlainObject(raw)) throw new InvalidAccessPolicyError("access policy must be a JSON object");
  if (raw.version !== 1) throw new InvalidAccessPolicyError("access policy version must be 1");
  for (const key of Object.keys(raw)) {
    if (key !== "version" && key !== "roles" && key !== "users") {
      throw new InvalidAccessPolicyError(`unexpected field '${key}' in access policy`);
    }
  }
  if (!isPlainObject(raw.roles)) throw new InvalidAccessPolicyError("access policy must include roles");

  const defaults = defaultAccessPolicy();
  const roles = {
    ROLE_SITE_MANAGER: { ...defaults.roles.ROLE_SITE_MANAGER },
    ROLE_USER: { ...defaults.roles.ROLE_USER },
  };

  for (const roleKey of Object.keys(raw.roles)) {
    if (!isDelegatedRole(roleKey)) throw new InvalidAccessPolicyError(`unsupported role '${roleKey}'`);
  }

  for (const role of DELEGATED_ROLES) {
    const rawRole = raw.roles[role];
    if (rawRole === undefined) {
      if (options.requireAllAddons) throw new InvalidAccessPolicyError(`missing role '${role}'`);
      continue;
    }
    if (!isPlainObject(rawRole)) throw new InvalidAccessPolicyError(`roles.${role} must be an object`);
    for (const [addon, level] of Object.entries(rawRole)) {
      if (!isDelegatableAddon(addon)) {
        throw new InvalidAccessPolicyError(`addon '${addon}' cannot be delegated`);
      }
      if (!isAccessLevel(level)) {
        throw new InvalidAccessPolicyError(`invalid access level for ${role}.${addon}`);
      }
      if (!roleMayDelegateAddon(role, addon) && level !== "off") {
        throw new InvalidAccessPolicyError(`${DELEGATED_ADDON_META[addon].title} cannot be granted to CloudPanel Users`);
      }
      roles[role][addon] = level;
    }
    if (options.requireAllAddons) {
      for (const addon of DELEGATABLE_ADDONS) {
        if (!Object.hasOwn(rawRole, addon)) {
          throw new InvalidAccessPolicyError(`missing ${role}.${addon}`);
        }
      }
    }
  }

  // No prototype, so a user named like an Object property never reads one.
  const users: AccessPolicy["users"] = Object.create(null);
  if (raw.users !== undefined) {
    if (!isPlainObject(raw.users)) throw new InvalidAccessPolicyError("users must be an object");
    for (const userName of Object.keys(raw.users).sort()) {
      if (!PANEL_USER_NAME_RE.test(userName)) {
        throw new InvalidAccessPolicyError(`invalid panel user name '${userName}'`);
      }
      const rawOverrides = raw.users[userName];
      if (!isPlainObject(rawOverrides)) {
        throw new InvalidAccessPolicyError(`users.${userName} must be an object`);
      }
      const userRole = options.userRoles?.get(userName);
      if (userRole === "ROLE_ADMIN") {
        throw new InvalidAccessPolicyError(`administrator '${userName}' cannot carry delegated overrides`);
      }
      const overrides: Partial<Record<DelegatableAddon, AccessLevel>> = {};
      for (const [addon, level] of Object.entries(rawOverrides)) {
        if (!isDelegatableAddon(addon)) {
          throw new InvalidAccessPolicyError(`addon '${addon}' cannot be delegated`);
        }
        if (level === null || level === undefined || level === "inherit" || level === "") continue;
        if (!isAccessLevel(level)) {
          throw new InvalidAccessPolicyError(`invalid access level for ${userName}.${addon}`);
        }
        if (userRole && isDelegatedRole(userRole) && !roleMayDelegateAddon(userRole, addon) && level !== "off") {
          throw new InvalidAccessPolicyError(`${DELEGATED_ADDON_META[addon].title} cannot be granted to CloudPanel User '${userName}'`);
        }
        overrides[addon] = level;
      }
      if (Object.keys(overrides).length > 0) users[userName] = overrides;
    }
  }

  return { version: 1, roles, users };
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

/**
 * Reads and verifies root-owned `manager/access.json`.
 * Only a missing file or directory means defaults. Any symlink, untrusted
 * owner/mode, read error, or invalid schema fails closed to all Off.
 */
export function readAccessPolicy(file = ACCESS_FILE, rootUid = ROOT_UID): AccessPolicyState {
  const result = readTrustedJsonFile(file, rootUid);
  if (result.kind === "missing") return { policy: defaultAccessPolicy(), damaged: false };
  if (result.kind === "untrusted") return { policy: allOffAccessPolicy(), damaged: true, error: result.message };
  if (result.kind === "error") {
    const error = result.stage === "dir" ? `${dirname(file)} could not be checked` : `${file} could not be read`;
    return { policy: allOffAccessPolicy(), damaged: true, error };
  }
  try {
    return { policy: parseAccessPolicy(result.value), damaged: false };
  } catch (error) {
    return {
      policy: allOffAccessPolicy(),
      damaged: true,
      error: error instanceof Error ? error.message : `${file} is invalid`,
    };
  }
}

export function effectiveAddonAccess(
  state: AccessPolicyState,
  role: string | null,
  user: string,
  addon: DelegatableAddon,
): EffectiveAccess {
  if (role === "ROLE_ADMIN") return { level: "write", source: "admin" };
  if (!role || !isDelegatedRole(role)) return { level: "off", source: "inactive" };
  if (state.damaged) return { level: "off", source: "damaged" };
  if (!roleMayDelegateAddon(role, addon)) return { level: "off", source: "restricted" };
  const override = Object.hasOwn(state.policy.users, user) ? state.policy.users[user]![addon] : undefined;
  if (override !== undefined) return { level: override, source: "override" };
  return { level: state.policy.roles[role][addon], source: "role" };
}

export function effectiveRoleGrants(
  state: AccessPolicyState,
  role: string | null,
  user: string,
): Record<DelegatableAddon, EffectiveAccess> {
  return {
    dns: effectiveAddonAccess(state, role, user, "dns"),
    git: effectiveAddonAccess(state, role, user, "git"),
    maintenance: effectiveAddonAccess(state, role, user, "maintenance"),
    instatic: effectiveAddonAccess(state, role, user, "instatic"),
    stager: effectiveAddonAccess(state, role, user, "stager"),
  };
}

export function effectiveLevelMap(
  state: AccessPolicyState,
  role: string | null,
  user: string,
): Record<DelegatableAddon, AccessLevel> {
  const grants = effectiveRoleGrants(state, role, user);
  return {
    dns: grants.dns.level,
    git: grants.git.level,
    maintenance: grants.maintenance.level,
    instatic: grants.instatic.level,
    stager: grants.stager.level,
  };
}

/**
 * Site tab slugs visible to a caller when drawing a standalone (`?embed=0`)
 * site page. Returns undefined for admins so every applicable tab is drawn.
 */
export function visibleAddonTabSlugs(
  roles: readonly string[] | null | undefined,
  user: string | undefined,
  state: AccessPolicyState = readAccessPolicy(),
): string[] | undefined {
  if (!roles || roles.includes("ROLE_ADMIN")) return undefined;
  if (!user) return [];
  const role = primaryDelegatedRole(roles);
  const grants = effectiveLevelMap(state, role, user);
  return DELEGATABLE_ADDONS
    .filter((addon) => DELEGATED_ADDON_META[addon].tabSlug && grants[addon] !== "off")
    .map((addon) => DELEGATED_ADDON_META[addon].tabSlug!);
}

function groupGid(name: string): number | null {
  try {
    const line = readFileSync("/etc/group", "utf8")
      .split("\n")
      .find((entry) => entry.startsWith(`${name}:`));
    const value = Number.parseInt(line?.split(":")[2] ?? "", 10);
    return Number.isInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

const ACCESS_LEVEL_RANK: Record<AccessLevel, number> = { off: 0, read: 1, write: 2 };

/**
 * Whether saving `next` over `before` raises any role default or any account's
 * effective grant under any delegated role (including removing a lowering
 * override, adding an override that exceeds either role default, or replacing
 * a damaged fail-closed policy with any non-Off grant). Checking every user
 * override against both delegated roles avoids relying on a point-in-time role
 * snapshot when CloudPanel role edits run concurrently. Lowering or revoking
 * grants returns false so emergency revocation never blocks on step-up.
 */
export function policyWidensAccess(
  before: AccessPolicyState,
  next: AccessPolicy,
): boolean {
  const after: AccessPolicyState = { policy: next, damaged: false };

  for (const role of DELEGATED_ROLES) {
    for (const addon of DELEGATABLE_ADDONS) {
      if (!roleMayDelegateAddon(role, addon)) continue;
      const prevLevel: AccessLevel = before.damaged ? "off" : before.policy.roles[role][addon];
      const nextLevel = next.roles[role][addon];
      if (ACCESS_LEVEL_RANK[nextLevel] > ACCESS_LEVEL_RANK[prevLevel]) return true;
    }
  }

  const allUsers = new Set<string>([
    ...Object.keys(before.policy.users),
    ...Object.keys(next.users),
  ]);

  for (const userName of allUsers) {
    for (const role of DELEGATED_ROLES) {
      for (const addon of DELEGATABLE_ADDONS) {
        const prevLevel = effectiveAddonAccess(before, role, userName, addon).level;
        const nextLevel = effectiveAddonAccess(after, role, userName, addon).level;
        if (ACCESS_LEVEL_RANK[nextLevel] > ACCESS_LEVEL_RANK[prevLevel]) return true;
      }
    }
  }

  return false;
}

/**
 * Writes `manager/access.json` atomically as root under a file lock.
 * Mode 0640 root:clp-addons keeps panel usernames unreadable to site users
 * while allowing the manager service to check grants without spawning root
 * on every HTTP request; the root gateway still re-verifies independently.
 */
export function writeAccessPolicy(
  policy: AccessPolicy,
  options: {
    file?: string;
    lockFile?: string;
    rootUid?: number;
    serviceGid?: number | null;
    /** Runs under the access file lock with the current on-disk state before writing. */
    beforeWrite?: (before: AccessPolicyState) => void;
  } = {},
): void {
  const file = options.file ?? ACCESS_FILE;
  const lockFile = options.lockFile ?? ACCESS_LOCK;
  const rootUid = options.rootUid ?? ROOT_UID;
  const gid = options.serviceGid !== undefined
    ? options.serviceGid
    : (rootUid === 0 ? groupGid(SERVICE_GROUP) : process.getgid?.() ?? 0);
  const dir = dirname(file);

  withFileLockSync(lockFile, 10, "another access policy change is in progress", () => {
    if (options.beforeWrite) {
      options.beforeWrite(readAccessPolicy(file, rootUid));
    }
    const created = mkdirSync(dir, { recursive: true, mode: 0o750 });
    if (created) {
      chmodSync(dir, 0o750);
    }
    const info = lstatSync(dir);
    if (!isTrustedDirectory(info, rootUid)) {
      throw new InvalidAccessPolicyError(`${dir} is not a directory only root can write`);
    }
    if (rootUid === 0 && gid !== null) {
      try {
        chownSync(dir, rootUid, gid);
        chmodSync(dir, 0o750);
      } catch {}
    }
    const mode = gid !== null ? 0o640 : 0o600;
    const owner = rootUid === 0 ? { uid: rootUid, gid: gid ?? 0 } : undefined;
    writeFileAtomic(file, `${JSON.stringify(policy, null, 2)}\n`, { mode, owner });
  });
}

export type DelegatedAuthResult =
  | {
      delegated: false;
      preview: false;
      targetUser: "";
      role: null;
      level: "write";
      readOnly: false;
      owned: "all";
      policyState: null;
    }
  | {
      delegated: true;
      preview: boolean;
      targetUser: string;
      role: string;
      level: AccessLevel;
      readOnly: boolean;
      owned: "all" | Set<string>;
      policyState: AccessPolicyState;
    };

export interface AuthorizeDelegatedOptions {
  /** Delegatable addon whose `access.json` grant is checked. */
  addon: DelegatableAddon;
  /** Authenticated non-admin panel user injected by the root gateway (`--as-user`). */
  asUser: string;
  /** Admin-requested preview target (`--preview-user`), always evaluated read-only. */
  previewUser?: string;
  /** Effective access level passed by the gateway (`--access-level`); narrows to read-only if `"read"`. */
  accessLevel?: "" | "read" | "write";
  /** True for mutating verbs that require Site Write rather than Read. */
  writeRequired: boolean;
  /** Path to CloudPanel's SQLite database for active-status, role, and site-ownership checks. */
  panelDb: string;
  /** Override path to root-owned `access.json` (defaults to `ACCESS_FILE`). */
  accessFile?: string;
  /** Test-only owner UID override for `access.json` verification (defaults to `ROOT_UID`). */
  accessRootUid?: number;
  /** Site domain to check against the user's owned sites, when the verb targets one site. */
  domain?: string;
  /** Lazy lookup returning the site domain owned by a referenced job (runs only for delegated callers). */
  jobDomain?: () => string;
  /** Preview-specific error message when `jobDomain()` is outside the previewed user's owned sites. */
  previewJobDenied?: string;
  /** Extra minimum role gate beyond `access.json` (e.g. Site Manager for addons that create CloudPanel sites). */
  requireRole?: { role: "ROLE_SITE_MANAGER"; message: string };
}

/**
 * Root-side fail-closed authorization for delegated addon actions.
 * Re-reads CloudPanel's SQLite database for active status, role, and site
 * ownership, and verifies root-owned `manager/access.json` for the addon grant.
 * Calls `failAction()` on any denied or untrusted check.
 *
 * @example
 * ```ts
 * authorizeDelegatedAction({
 *   addon: "maintenance",
 *   asUser: delegated.asUser,
 *   previewUser: delegated.previewUser,
 *   accessLevel: delegated.accessLevel,
 *   writeRequired: verb !== "status",
 *   panelDb: paths.panelDb,
 *   domain,
 * });
 * ```
 */
export function authorizeDelegatedAction(options: AuthorizeDelegatedOptions): DelegatedAuthResult {
  const targetUser = options.asUser || options.previewUser || "";
  if (!targetUser) {
    return {
      delegated: false, preview: false, targetUser: "", role: null,
      level: "write", readOnly: false, owned: "all", policyState: null,
    };
  }
  const preview = !options.asUser && Boolean(options.previewUser);
  let account: { role: string | null; owned: "all" | Set<string> | null };
  try {
    account = withPanelDb(options.panelDb, (db) => ({
      role: panelUserRole(db, targetUser),
      owned: panelUserSites(db, targetUser),
    }));
  } catch {
    failAction("CloudPanel's site database could not be read");
  }
  if (!account.role || account.owned === null) {
    failAction(preview ? `${targetUser} is not an active panel user` : "access denied");
  }
  if (options.requireRole && account.role !== "ROLE_ADMIN" && account.role !== options.requireRole.role) {
    failAction(options.requireRole.message);
  }
  const state = readAccessPolicy(options.accessFile ?? ACCESS_FILE, options.accessRootUid ?? ROOT_UID);
  const eff = effectiveAddonAccess(state, account.role, targetUser, options.addon);
  const required = preview ? "read" : (options.writeRequired ? "write" : "read");
  if (!levelSatisfies(eff.level, required)) {
    failAction(preview ? `${targetUser} does not have ${DELEGATED_ADDON_META[options.addon].title} access` : "access denied");
  }
  const owns = (domain: string): boolean =>
    account.owned === "all" || account.owned!.has(domain) || account.owned!.has(domain.toLowerCase());
  if (options.domain && !owns(options.domain)) {
    failAction(preview ? `${targetUser} does not have access to ${options.domain}` : "That site is not one of yours");
  }
  if (options.jobDomain) {
    const jobDomain = options.jobDomain();
    if (!jobDomain || !owns(jobDomain)) {
      failAction(preview && options.previewJobDenied ? options.previewJobDenied : "That site is not one of yours");
    }
  }
  const readOnly = preview || eff.level === "read" || options.accessLevel === "read";
  return {
    delegated: true, preview, targetUser, role: account.role,
    level: eff.level, readOnly, owned: account.owned, policyState: state,
  };
}
