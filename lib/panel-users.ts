// Root-side CloudPanel user and site-ownership queries for non-admin access boundaries.
import type { Database } from "bun:sqlite";

type PanelUserSites = "all" | Set<string> | null;

/** CloudPanel's own user names, as its Add User form limits them. */
export const PANEL_USER_NAME_RE = /^[A-Za-z0-9._@-]{1,64}$/;

/**
 * Which of CloudPanel's own sites a panel user may be shown, as CloudPanel
 * itself answers it, so no addon can be more generous than the page the
 * operator is looking at.
 *
 * `null` means the account may be shown nothing: it does not exist, it is
 * deactivated, or its role is one this does not know. Status is part of the
 * answer because a session outlives the status change that should have ended
 * it.
 */
export function panelUserSites(db: Database, userName: string): PanelUserSites {
  const account = db.query<{ role: string | null; status: number | null }, [string]>(
    "SELECT role, status FROM user WHERE user_name = ?",
  ).get(userName);
  if (!account || Number(account.status) !== 1) return null;
  // The two roles CloudPanel's own SiteManager::getUserSites does not narrow.
  if (account.role === "ROLE_ADMIN" || account.role === "ROLE_SITE_MANAGER") return "all";
  if (account.role !== "ROLE_USER") return null;
  const rows = db.query<{ domain_name: string }, [string]>(
    `SELECT site.domain_name FROM user_sites
       JOIN user ON user.id = user_sites.user_id
       JOIN site ON site.id = user_sites.site_id
      WHERE user.user_name = ?;`,
  ).all(userName);
  return new Set(rows.map((row) => row.domain_name));
}

export function panelUserOwnsSite(db: Database, userName: string, domain: string): boolean {
  const account = db.query<{ role: string | null; status: number | null }, [string]>(
    "SELECT role, status FROM user WHERE user_name = ?",
  ).get(userName);
  if (!account || Number(account.status) !== 1) return false;
  if (account.role === "ROLE_ADMIN" || account.role === "ROLE_SITE_MANAGER") return true;
  if (account.role !== "ROLE_USER") return false;
  return db.query<{ ok: number }, [string, string]>(
    `SELECT 1 AS ok FROM user_sites
       JOIN user ON user.id = user_sites.user_id
       JOIN site ON site.id = user_sites.site_id
      WHERE user.user_name = ? AND site.domain_name = ? LIMIT 1;`,
  ).get(userName, domain) != null;
}

export function panelUserRole(db: Database, userName: string): string | null {
  const account = db.query<{ role: string | null; status: number | null }, [string]>(
    "SELECT role, status FROM user WHERE user_name = ?",
  ).get(userName);
  return account && Number(account.status) === 1 ? account.role : null;
}

export interface PanelUserAccount {
  userName: string;
  role: string;
  active: boolean;
  /** `"all"` for active Site Managers, sorted site domains for active Users, empty for inactive accounts. */
  sites: "all" | string[];
}

/** Non-admin CloudPanel accounts with their active status and CloudPanel site ownership. */
export function listPanelUsers(db: Database): PanelUserAccount[] {
  const accounts = db.query<{ id: number; user_name: string; role: string | null; status: number | null }, []>(
    "SELECT id, user_name, role, status FROM user WHERE role != 'ROLE_ADMIN' ORDER BY user_name ASC;",
  ).all();
  const siteRows = db.query<{ user_id: number; domain_name: string }, []>(
    `SELECT user_sites.user_id, site.domain_name FROM user_sites
       JOIN site ON site.id = user_sites.site_id
      ORDER BY site.domain_name ASC;`,
  ).all();
  const byUser = new Map<number, string[]>();
  for (const row of siteRows) {
    const list = byUser.get(row.user_id) ?? [];
    list.push(row.domain_name);
    byUser.set(row.user_id, list);
  }
  return accounts
    .filter((row) => PANEL_USER_NAME_RE.test(row.user_name))
    .map((row) => {
      const role = row.role ?? "";
      const active = Number(row.status) === 1;
      const sites: "all" | string[] = !active
        ? []
        : role === "ROLE_SITE_MANAGER"
          ? "all"
          : role === "ROLE_USER"
            ? (byUser.get(row.id) ?? [])
            : [];
      return { userName: row.user_name, role, active, sites };
    });
}
