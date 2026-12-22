/**
 * Which CloudPanel sites are Redirects' stand-ins: static sites that only serve
 * a redirect when no edge redirect provider manages the domain. They are
 * redirects, not sites, so every addon's site list leaves them out.
 */
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { PANEL_DB, addonStateDir } from "./paths";

export const STAND_INS_FILE = `${addonStateDir("redirects")}/standins.json`;
/** Legacy path from before Redirects was extracted out of DNS; checked as a fallback during upgrade. */
export const LEGACY_DNS_STAND_INS_FILE = `${addonStateDir("dns")}/standins.json`;

/** Longer than creating a stand-in takes; until it is created its record has no site id. */
const CREATING_MS = 15 * 60_000;

/** How Redirects' record of a stand-in names its site: the user it chose, and CloudPanel's id once the site exists. */
export interface StandInMark {
  siteUser?: string;
  siteId?: number;
  createdAt?: number;
}

/**
 * Whether the panel site is the one Redirects made: the id it recorded or,
 * while it is still being created, the site user it chose. A site added later
 * at the same domain, after the stand-in was deleted in CloudPanel, has another
 * id.
 */
export function isStandInSite(mark: StandInMark | undefined, site: { id: number; user?: string }, now = Date.now()): boolean {
  if (mark?.siteUser === undefined || mark.siteUser !== site.user) return false;
  return mark.siteId !== undefined ? mark.siteId === site.id : now - (mark.createdAt ?? 0) < CREATING_MS;
}

export function ownsStandInSite(mark: StandInMark | undefined, site: { id: number; user?: string }): boolean {
  return mark?.siteId !== undefined && isStandInSite(mark, site);
}

function readMarks(file: string, rootUid: number): Map<string, StandInMark> | null {
  try {
    if (!existsSync(file)) return new Map();
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== rootUid || (stat.mode & 0o022) !== 0) return null;
    const raw = JSON.parse(String(readFileSync(file, "utf8"))) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out = new Map<string, StandInMark>();
    for (const [domain, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value && typeof value === "object" && !Array.isArray(value)) out.set(domain, value as StandInMark);
    }
    return out;
  } catch {
    return null;
  }
}

function mapToRecord(map: Map<string, StandInMark>): Record<string, StandInMark> {
  const out: Record<string, StandInMark> = Object.create(null) as Record<string, StandInMark>;
  for (const [domain, mark] of map) out[domain] = mark;
  return out;
}

/** Redirects' record of its stand-ins by domain; null when a file is there but cannot be trusted or read. */
export function readStandInMarks(file?: string, rootUid = 0): Record<string, StandInMark> | null {
  if (file !== undefined) {
    const one = readMarks(file, rootUid);
    return one ? mapToRecord(one) : null;
  }
  const legacy = readMarks(LEGACY_DNS_STAND_INS_FILE, rootUid);
  const current = readMarks(STAND_INS_FILE, rootUid);
  if (!legacy || !current) return null;
  for (const [domain, mark] of current) legacy.set(domain, mark);
  return mapToRecord(legacy);
}

export function standInDomains(file?: string, rootUid = 0, panelDb: string | Database = PANEL_DB): Set<string> {
  const marks = new Map<string, StandInMark>();
  if (file !== undefined) {
    for (const [domain, mark] of readMarks(file, rootUid) ?? []) marks.set(domain, mark);
  } else {
    for (const [domain, mark] of readMarks(LEGACY_DNS_STAND_INS_FILE, rootUid) ?? []) marks.set(domain, mark);
    for (const [domain, mark] of readMarks(STAND_INS_FILE, rootUid) ?? []) marks.set(domain, mark);
  }
  if (marks.size === 0) return new Set();
  try {
    const db = typeof panelDb === "string" ? new Database(panelDb, { readonly: true }) : panelDb;
    try {
      const rows = db.query<{ id: number; domain_name: string; user: string }, []>("SELECT id, domain_name, user FROM site").all();
      return new Set(rows.filter((row) => isStandInSite(marks.get(row.domain_name), { id: Number(row.id), user: row.user })).map((row) => row.domain_name));
    } finally {
      if (typeof panelDb === "string") db.close();
    }
  } catch {
    return new Set(marks.keys());
  }
}
