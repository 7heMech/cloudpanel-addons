/**
 * A CloudPanel site's vhost, replaced the way the panel keeps it: the body,
 * with CloudPanel's `{{placeholders}}`, in the panel database, and that body
 * rendered into `/etc/nginx/sites-enabled/<domain>.conf`. Only the stored body
 * survives the panel writing the file again, as it does for a certificate.
 *
 * The placeholders' values are learned from the site's own stored and
 * rendered vhosts, so a replacement can only use placeholders the panel
 * already fills for that site.
 */
import { PANEL_DB, DISTRO_NGINX_SITES_DIR } from "./paths";
import { withPanelDb } from "./panel-db";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-write";
import { runCommand } from "./command";

export interface VhostMapResult {
  map: Map<string, string> | null;
  reason: string;
}

const PLACEHOLDER_KEY_RE = /^[a-zA-Z0-9_]+$/;
const CF_INCLUDE = "include /etc/nginx/cloudflare/ips;";

export function learnVhostMapContent(template: string, renderedInput: string): VhostMapResult {
  const rendered = renderedInput.endsWith("\n") ? renderedInput.slice(0, -1) : renderedInput;
  const reject = (reason: string): VhostMapResult => ({ map: null, reason });
  const literals: string[] = [];
  const keys: string[] = [];
  let cursor = 0;
  for (;;) {
    const start = template.indexOf("{{", cursor);
    if (start === -1) break;
    literals.push(template.slice(cursor, start));
    const end = template.indexOf("}}", start + 2);
    if (end === -1) return reject("the template has an invalid placeholder");
    const key = template.slice(start + 2, end);
    if (!PLACEHOLDER_KEY_RE.test(key)) return reject(`the template has an invalid placeholder {{${key}}}`);
    keys.push(key);
    cursor = end + 2;
  }
  literals.push(template.slice(cursor));
  const count = keys.length;
  if (count === 0) return { map: new Map(), reason: "" };
  for (let index = 1; index < count; index++) {
    if (!literals[index]) return reject(`{{${keys[index - 1]}}} and {{${keys[index]}}} are next to each other`);
  }

  const forward = new Map<string, string>();
  let pos = 0;
  const renderedLen = rendered.length;
  for (let index = 0; index < count; index++) {
    const key = keys[index]!;
    const literal = literals[index]!;
    if (!rendered.startsWith(literal, pos)) return reject(`the rendered vhost does not start with the text before {{${key}}}`);
    pos += literal.length;
    let value: string;
    if (index + 1 < count) {
      const next = literals[index + 1]!;
      let position = rendered.indexOf(next, pos);
      if (position === -1) return reject(`the rendered vhost does not contain the text after {{${key}}}`);
      if (key === "nginx_access_log") {
        const afterNext = position + next.length;
        if (rendered.startsWith(CF_INCLUDE, afterNext) && rendered.startsWith(next, afterNext + CF_INCLUDE.length)) {
          position = afterNext + CF_INCLUDE.length;
        }
      }
      value = rendered.slice(pos, position);
      pos = position;
    } else {
      const tail = literals[count]!;
      const valueEnd = renderedLen - tail.length;
      if (tail && (valueEnd < pos || !rendered.endsWith(tail))) return reject(`the rendered vhost does not end with the text after {{${key}}}`);
      value = rendered.slice(pos, valueEnd);
      pos = valueEnd;
    }
    const old = forward.get(key);
    if (old !== undefined && old !== value) return reject(`{{${key}}} resolves more than one way`);
    forward.set(key, value);
  }
  const finalLiteral = literals[count]!;
  if (renderedLen - pos !== finalLiteral.length || !rendered.startsWith(finalLiteral, pos)) {
    return reject("the rendered vhost was not consumed completely");
  }

  const backward = new Map<string, string>();
  let endPos = renderedLen;
  if (finalLiteral) {
    if (!rendered.endsWith(finalLiteral)) return reject(`the rendered vhost does not end with the text after {{${keys[count - 1]}}}`);
    endPos -= finalLiteral.length;
  }
  for (let index = count - 1; index >= 0; index--) {
    const key = keys[index]!;
    const literal = literals[index]!;
    let value: string;
    if (!literal) {
      value = rendered.slice(0, endPos);
      endPos = 0;
    } else {
      const searchFrom = endPos - literal.length;
      if (searchFrom < 0) return reject(`the rendered vhost does not contain the text before {{${key}}}`);
      const position = rendered.lastIndexOf(literal, searchFrom);
      if (position === -1) return reject(`the rendered vhost does not contain the text before {{${key}}}`);
      value = rendered.slice(position + literal.length, endPos);
      endPos = position;
    }
    const old = backward.get(key);
    if (old !== undefined && old !== value) return reject(`{{${key}}} resolves more than one way`);
    backward.set(key, value);
  }
  if (endPos !== 0) return reject("the rendered vhost was not consumed completely");

  const result = new Map<string, string>();
  for (const [key, value] of forward) {
    if (backward.get(key) !== value) return reject(`{{${key}}} resolves more than one way`);
    result.set(key, value);
  }
  return { map: result, reason: "" };
}

export function renderVhostBodyResult(body: string, mapping: Map<string, string>): { value: string | null; reason: string } {
  let output = "";
  let cursor = 0;
  for (;;) {
    const start = body.indexOf("{{", cursor);
    if (start === -1) break;
    output += body.slice(cursor, start);
    const end = body.indexOf("}}", start + 2);
    if (end === -1) return { value: null, reason: "the template has an invalid placeholder" };
    const key = body.slice(start + 2, end);
    if (!PLACEHOLDER_KEY_RE.test(key)) return { value: null, reason: `the placeholder {{${key}}} is invalid` };
    const value = mapping.get(key);
    if (value === undefined) return { value: null, reason: `the panel never fills the placeholder {{${key}}}` };
    output += value;
    cursor = end + 2;
  }
  return { value: cursor === 0 ? body : output + body.slice(cursor), reason: "" };
}

export interface SiteVhostPaths {
  panelDb: string;
  sqlite3: string;
  nginxVhostDir: string;
  /** Where the body is staged for the panel's own user to read. */
  tempDir: string;
}

export const DEFAULT_SITE_VHOST_PATHS: SiteVhostPaths = {
  panelDb: PANEL_DB,
  sqlite3: "/usr/bin/sqlite3",
  nginxVhostDir: DISTRO_NGINX_SITES_DIR,
  tempDir: "/tmp",
};

function storedVhost(panelDb: string, domain: string): string {
  return withPanelDb(panelDb, (db) => {
    const row = db.query<{ vhost_template: string | null }, [string]>("SELECT vhost_template FROM site WHERE domain_name = ?").get(domain);
    if (!row?.vhost_template) throw new Error(`CloudPanel has no vhost stored for ${domain}`);
    return row.vhost_template;
  });
}

function storedRoot(panelDb: string, domain: string): string | undefined {
  return withPanelDb(panelDb, (db) => db.query<{ root_directory: string | null }, [string]>("SELECT root_directory FROM site WHERE domain_name = ?").get(domain)?.root_directory ?? undefined);
}

const sqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** `rootDirectory`, relative to the site's `htdocs`, moves the site's root with it. */
export function replaceSiteVhost(paths: SiteVhostPaths, domain: string, body: string, rootDirectory?: string): void {
  const conf = join(paths.nginxVhostDir, `${domain}.conf`);
  const stored = storedVhost(paths.panelDb, domain);
  const storedRootDirectory = rootDirectory === undefined ? undefined : storedRoot(paths.panelDb, domain);
  const previous = readFileSync(conf, "utf8");
  const learned = learnVhostMapContent(stored, previous);
  if (!learned.map) throw new Error(`the vhost of ${domain} could not be read: ${learned.reason}`);
  const managedAccess = /^[ \t]*(access_log[ \t]+\/var\/log\/clp-addons-nginx\/[^\s;]+\/access\.log[ \t]+(?:main|cloudflare)[ \t]*;)/m.exec(stored)?.[1];
  const managedError = /^[ \t]*(error_log[ \t]+\/var\/log\/clp-addons-nginx\/[^\s;]+\/error\.log[ \t]*;)/m.exec(stored)?.[1];
  if (managedAccess) body = body.replaceAll("{{nginx_access_log}}", managedAccess);
  if (managedError) body = body.replaceAll("{{nginx_error_log}}", managedError);
  const root = learned.map.get("root");
  if (rootDirectory !== undefined && root) learned.map.set("root", root.replace(/\/htdocs\/[^;\s]*;/, `/htdocs/${rootDirectory};`));
  const rendered = renderVhostBodyResult(body, learned.map);
  if (rendered.value === null) throw new Error(`the vhost for ${domain} could not be written: ${rendered.reason}`);

  const restore = () => writeFileAtomic(conf, previous, { mode: 0o644 });
  writeFileAtomic(conf, `${rendered.value}\n`, { mode: 0o644 });
  const checked = runCommand("nginx", ["-t"]);
  if (!checked.ok) {
    restore();
    throw new Error(`nginx refused the vhost for ${domain}: ${checked.stderr.trim().split("\n").pop() ?? ""}`);
  }
  try {
    writePanelVhost(paths, domain, body, stored, rootDirectory);
  } catch (error) {
    restore();
    throw error;
  }
  if (!runCommand("systemctl", ["reload", "nginx"]).ok) {
    restore();
    try {
      writePanelVhost(paths, domain, stored, body, storedRootDirectory);
    } catch {
      // The reload failure below is the error the caller needs.
    }
    runCommand("systemctl", ["reload", "nginx"]);
    throw new Error(`nginx did not reload with the vhost for ${domain}`);
  }
}

/** Through the panel's own user, so a journal left by a crash stays the panel's to recover; read back before it counts. */
function writePanelVhost(paths: SiteVhostPaths, domain: string, body: string, expected: string, rootDirectory?: string): void {
  const stage = mkdtempSync(join(paths.tempDir, "clp-addons-vhost."));
  try {
    if (!runCommand("chown", ["root:clp", stage]).ok) throw new Error("the vhost could not be staged for the panel");
    chmodSync(stage, 0o710);
    const file = join(stage, "body");
    writeFileSync(file, body, { mode: 0o640 });
    if (!runCommand("chown", ["root:clp", file]).ok) throw new Error("the vhost could not be staged for the panel");
    const root = rootDirectory === undefined ? "" : `, root_directory = ${sqlLiteral(rootDirectory)}`;
    const statement = `PRAGMA busy_timeout=5000; UPDATE site SET vhost_template = CAST(readfile(${sqlLiteral(file)}) AS TEXT)${root}, updated_at = datetime('now')`
      + ` WHERE domain_name = ${sqlLiteral(domain)} AND vhost_template = CAST(X'${Buffer.from(expected).toString("hex")}' AS TEXT);`;
    const updated = runCommand("runuser", ["-u", "clp", "--", paths.sqlite3, paths.panelDb, statement]);
    if (!updated.ok || storedVhost(paths.panelDb, domain) !== body) throw new Error(`CloudPanel did not keep the vhost for ${domain}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
