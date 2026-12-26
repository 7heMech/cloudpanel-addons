// The plugins CloudPanel's New WordPress Site form starts with: the server's,
// which an administrator sets on the WordPress Tools page, or an account's own,
// saved from the form. A zip among them is kept by root under the id it was
// uploaded with. Only an administrator adds one, to the server's; an account's
// own default may keep it for as long as the server's has it.
//
// Accounts are a list rather than an object keyed by name, since a panel user
// name may be `__proto__`.

import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../lib/atomic-write";
import { MAX_NEW_SITE_PLUGINS, UPLOAD_ID_RE, stagedUploads, uploadedZip } from "./new-site-plugins";
import { DIRECTORY_SLUG_RE, UPLOADED_SLUG_RE, cleanLabel, directoryIcon } from "./plugin-zip";

export interface DefaultPlugin {
  slug: string;
  name: string;
  activate: boolean;
  /** Kept from the search it was added from, to show beside it. */
  icon?: string;
  /** The kept zip it is installed from, for one that is not WordPress.org's. */
  zip?: string;
}

export interface PluginDefaults {
  server: DefaultPlugin[];
  /** Accounts with a default of their own, which may be empty; any other follows the server's. */
  accounts: { user: string; plugins: DefaultPlugin[] }[];
}

const MAX_NAME = 120;

/** A default list as a browser or the state file gives it; throws saying what is wrong. */
export function defaultPluginList(value: unknown): DefaultPlugin[] {
  if (!Array.isArray(value)) throw new Error("the default plugins must be a list");
  if (value.length > MAX_NEW_SITE_PLUGINS) throw new Error(`a default holds at most ${MAX_NEW_SITE_PLUGINS} plugins`);
  const plugins = value.map((item: unknown) => {
    const entry = item as Record<string, unknown> | null;
    const zip = entry?.zip;
    if (zip !== undefined && (typeof zip !== "string" || !UPLOAD_ID_RE.test(zip))) throw new Error("that is not an uploaded plugin");
    if (!entry || typeof entry !== "object" || typeof entry.slug !== "string" || !(zip ? UPLOADED_SLUG_RE : DIRECTORY_SLUG_RE).test(entry.slug)) {
      throw new Error(zip ? "that is not a plugin's folder name" : "that is not a WordPress.org plugin slug");
    }
    if (typeof entry.activate !== "boolean") throw new Error("activate must be true or false");
    const name = typeof entry.name === "string" ? cleanLabel(entry.name).slice(0, MAX_NAME) : "";
    const icon = zip ? "" : directoryIcon(entry.slug, entry.icon);
    return { slug: entry.slug, name: name || entry.slug, activate: entry.activate, ...(icon ? { icon } : {}), ...(zip ? { zip } : {}) };
  });
  if (new Set(plugins.map((plugin) => plugin.slug.toLowerCase())).size !== plugins.length) throw new Error("the same plugin is in the default twice");
  return plugins;
}

/** Empty when nothing was saved yet; throws when the file cannot be read as one. */
export function readPluginDefaults(path: string): PluginDefaults {
  if (!existsSync(path)) return { server: [], accounts: [] };
  const state = JSON.parse(readFileSync(path, "utf8")) as Partial<PluginDefaults>;
  if (!Array.isArray(state.accounts)) throw new Error("the default plugins are invalid");
  const accounts = state.accounts.map((entry) => {
    if (!entry || typeof entry.user !== "string") throw new Error("the default plugins are invalid");
    return { user: entry.user, plugins: defaultPluginList(entry.plugins) };
  });
  return { server: defaultPluginList(state.server), accounts };
}

export function savePluginDefaults(path: string, state: PluginDefaults): void {
  writeFileAtomic(path, `${JSON.stringify(state)}\n`, { mode: 0o600, createParent: true });
}

/** The account's own default, or null when it follows the server's. */
export function accountDefault(state: PluginDefaults, user: string): DefaultPlugin[] | null {
  return state.accounts.find((entry) => entry.user === user)?.plugins ?? null;
}

/** With the account's own default replaced, or removed when `plugins` is null. */
export function withAccountDefault(state: PluginDefaults, user: string, plugins: DefaultPlugin[] | null): PluginDefaults {
  const others = state.accounts.filter((entry) => entry.user !== user);
  return { server: state.server, accounts: plugins ? [...others, { user, plugins }] : others };
}

// --- zips --------------------------------------------------------------------

export const defaultZip = (zipsDir: string, id: string): string => {
  if (!UPLOAD_ID_RE.test(id)) throw new Error("that is not an uploaded plugin");
  return join(zipsDir, `${id}.zip`);
};

/** The list with each zip's folder and name as root recorded them, never as the browser sent them; throws for one not in `kept`. */
export function withKeptZips(plugins: DefaultPlugin[], kept: DefaultPlugin[]): DefaultPlugin[] {
  return plugins.map((plugin) => {
    if (!plugin.zip) return plugin;
    const known = kept.find((entry) => entry.zip === plugin.zip);
    if (!known) throw new Error(`${plugin.name} is no longer among the server's default plugins`);
    return { ...known, activate: plugin.activate };
  });
}

/** Links the finished uploads a new list names and `kept` does not have, and returns those plugins. The uploads stay until the list is saved. */
export function adoptUploads(plugins: DefaultPlugin[], kept: DefaultPlugin[], uploadsDir: string, zipsDir: string): DefaultPlugin[] {
  const ids = plugins.flatMap((plugin) => plugin.zip && !kept.some((entry) => entry.zip === plugin.zip) ? [plugin.zip] : []);
  const adopted = stagedUploads(uploadsDir, ids, []);
  if (adopted.length) mkdirSync(zipsDir, { recursive: true, mode: 0o700 });
  try {
    for (const { id } of adopted) {
      rmSync(defaultZip(zipsDir, id), { force: true });
      linkSync(uploadedZip(uploadsDir, id), defaultZip(zipsDir, id));
    }
  } catch (error) {
    for (const { id } of adopted) rmSync(defaultZip(zipsDir, id), { force: true });
    throw error;
  }
  return adopted.map(({ id, slug, name, version }) => ({ slug, name: cleanLabel(`${name} ${version}`).slice(0, MAX_NAME), activate: true, zip: id }));
}

/** An account's own default follows a zip the server's replaced with another of the same plugin, and drops one it removed. */
export function followServerZips(plugins: DefaultPlugin[], server: DefaultPlugin[]): DefaultPlugin[] {
  return plugins.flatMap((plugin) => {
    if (!plugin.zip) return [plugin];
    const now = server.find((entry) => entry.zip && entry.slug.toLowerCase() === plugin.slug.toLowerCase());
    return now ? [{ ...now, activate: plugin.activate }] : [];
  });
}

/** Deletes the zips no default names any more. */
export function pruneDefaultZips(zipsDir: string, server: DefaultPlugin[]): void {
  if (!existsSync(zipsDir)) return;
  for (const file of readdirSync(zipsDir)) {
    const id = file.replace(/\.zip$/, "");
    if (file.endsWith(".zip") && UPLOAD_ID_RE.test(id) && !server.some((plugin) => plugin.zip === id)) rmSync(join(zipsDir, file), { force: true });
  }
}
