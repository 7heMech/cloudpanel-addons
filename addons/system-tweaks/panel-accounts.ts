// What account emails read from CloudPanel's database, and all they know of its
// tables: a CloudPanel release that changes them changes only this file.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { panelTime, tableColumns, withPanelDb } from "../../lib/panel-db";

export interface PanelAccount {
  id: number;
  user: string;
  email: string;
  role: string;
  active: boolean;
  /** Digests, so nothing kept can be used to sign in. */
  password: string;
  twoFactor: string | null;
  /** Unix milliseconds of CloudPanel's last write to the account. */
  updatedAt: number;
  timezone: string;
}

export interface PanelEvent {
  id: number;
  name: string;
  /** Who did it. */
  by: string;
  /** The account an ADMIN_USER event is about. */
  about: string;
  at: number;
  address: string;
  agent: string;
}

export interface PanelAccounts {
  accounts: PanelAccount[];
  /** Newer than the event asked for, oldest first. */
  events: PanelEvent[];
  lastEvent: number;
}

const EVENTS = ["LOGIN", "ADMIN_USER_ADD", "ADMIN_USER_UPDATE", "ADMIN_USER_DELETE"];
const MAX_EVENTS = 5_000;

const digest = (kind: string, secret: unknown) => createHash("sha256").update(`clp-addons account mail ${kind}\0${secret}`).digest("hex");

export function readPanelAccounts(panelDb: string, afterEvent: number): PanelAccounts {
  // One transaction, so a change is never seen without the event that names who made it.
  return withPanelDb(panelDb, (db) => db.transaction(() => {
    const rows = db.query<Record<string, unknown>, []>(
      `SELECT u.id, u.user_name, u.email, u.role, u.status, u.password, u.mfa, u.mfa_secret, u.updated_at, t.name AS timezone
         FROM user u LEFT JOIN timezone t ON t.id = u.timezone_id`,
    ).all();
    // An empty table is a panel being restored, never every account deleted.
    if (!rows.length) throw new Error("CloudPanel lists no accounts");
    return {
      accounts: rows.map((row) => ({
        id: Number(row.id),
        user: String(row.user_name),
        email: String(row.email ?? "").trim(),
        role: String(row.role ?? ""),
        active: Number(row.status) === 1,
        password: digest("password", row.password),
        twoFactor: Number(row.mfa) === 1 && row.mfa_secret ? digest("2fa", row.mfa_secret) : null,
        updatedAt: panelTime(row.updated_at),
        timezone: String(row.timezone ?? "UTC"),
      })),
      ...readEvents(db, afterEvent),
    };
  })());
}

/** Without a readable log only the name behind a change and sign-ins go missing. */
function readEvents(db: Database, after: number): { events: PanelEvent[]; lastEvent: number } {
  if (!tableColumns(db, "event").has("event_name")) return { events: [], lastEvent: 0 };
  const lastEvent = db.query<{ id: number | null }, []>("SELECT MAX(id) AS id FROM event").get()?.id ?? 0;
  const rows = db.query<Record<string, unknown>, (string | number)[]>(
    `SELECT id, event_name, user_name, created_at, event_data, source_ip_address, user_agent FROM event
      WHERE id > ? AND event_name IN (${EVENTS.map(() => "?").join(", ")}) ORDER BY id DESC LIMIT ${MAX_EVENTS}`,
  ).all(after, ...EVENTS).reverse();
  return {
    lastEvent,
    events: rows.map((row) => ({
      id: Number(row.id), name: String(row.event_name), by: String(row.user_name), about: aboutOf(row.event_data),
      at: panelTime(row.created_at), address: String(row.source_ip_address ?? ""), agent: String(row.user_agent ?? ""),
    })),
  };
}

function aboutOf(data: unknown): string {
  try {
    const name = (JSON.parse(String(data)) as { userName?: unknown } | null)?.userName;
    return typeof name === "string" ? name : "";
  } catch {
    return "";
  }
}
