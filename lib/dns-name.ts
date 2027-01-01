/**
 * Pure DNS name, TXT quoting and RFC 4592 wildcard helpers shared by
 * `lib/cloudflare/`, `addons/dns/` and `addons/firewall/`.
 */
import { failAction } from "./action";

const LABEL = "(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)";
const HOSTNAME_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);

/** A DNS name as records use it: underscores allowed, a leading `*.` allowed, no trailing dot. */
export function dnsName(value: string): boolean {
  const name = value.startsWith("*.") ? value.slice(2) : value;
  return value.length <= 253 && HOSTNAME_RE.test(name);
}

export function hostname(value: unknown, what: string): string {
  if (typeof value !== "string") failAction(`${what} must be a hostname`);
  const name = value.trim().toLowerCase().replace(/\.$/, "");
  if (!dnsName(name) || name.startsWith("*.")) failAction(`${what} must be a hostname`);
  return name;
}

export function booleanFlag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") failAction(`${what} must be on or off`);
  return value;
}

export function connectionId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) failAction("that is not a connection identifier");
  return value;
}

export function cloudflareId(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{32}$/.test(value)) failAction(`${what} is not a Cloudflare identifier`);
  return value;
}

/** A Cloudflare API token or Mailcow key as pasted: one printable run, no spaces. */
export function secretText(value: unknown, what: string): string {
  if (typeof value !== "string") failAction(`${what} must be text`);
  const secret = value.trim();
  if (!/^[\x21-\x7e]{20,512}$/.test(secret)) failAction(`${what} does not look like one`);
  return secret;
}

/** `"chunk" "chunk"` as one string, which is how a long TXT value travels. */
export function unquoteTxt(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('"')) return trimmed;
  const chunks = [...trimmed.matchAll(/"((?:[^"\\]|\\.)*)"\s*/g)];
  if (chunks.map((chunk) => chunk[0]).join("").trim() !== trimmed) return trimmed;
  return chunks.map((chunk) => chunk[1]!.replace(/\\(["\\])/g, "$1")).join("");
}

/** A TXT value quoted, in strings of at most 255 UTF-8 octets as DNS carries them, never splitting a character. */
export function quoteTxt(value: string): string {
  const chunks: string[] = [];
  let current = "";
  let bytes = 0;
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > 255) {
      chunks.push(`"${current}"`);
      current = "";
      bytes = 0;
    }
    current += char === '"' || char === "\\" ? `\\${char}` : char;
    bytes += charBytes;
  }
  chunks.push(`"${current}"`);
  return chunks.join(" ");
}

function strictAncestors(name: string, zone: string): string[] {
  const result: string[] = [];
  let current = name;
  while (current !== zone) {
    const dot = current.indexOf(".");
    if (dot < 0) break;
    current = current.slice(dot + 1);
    result.push(current);
  }
  return result;
}

/**
 * Name- and subtree-indexed view of records in one DNS zone, turning repeated
 * RFC 4592 wildcard and delegation checks from O(records) scans into O(labels)
 * Map lookups while preserving record order for blocker reporting.
 */
export class ZoneRecordIndex<T extends { type: string; name: string }> {
  readonly byName = new Map<string, T[]>();
  readonly subtree = new Map<string, T[]>();
  readonly nsAt = new Map<string, T[]>();
  readonly delegations = new Set<string>();
  /** This index as the only layer of its zone. */
  readonly layers: RecordLayer<T>[] = [{ kind: "index", index: this }];
  hasWildcards = false;

  constructor(readonly zone: string, records: readonly T[] = []) {
    for (let i = 0; i < records.length; i++) this.add(records[i]!);
  }

  add(record: T): void {
    const name = record.name;
    if (name.startsWith("*.")) this.hasWildcards = true;
    let exact = this.byName.get(name);
    if (!exact) {
      exact = [];
      this.byName.set(name, exact);
    }
    exact.push(record);
    if (record.type === "NS" && name !== this.zone) {
      let ns = this.nsAt.get(name);
      if (!ns) {
        ns = [];
        this.nsAt.set(name, ns);
      }
      ns.push(record);
      this.delegations.add(name);
    }
    let current = name;
    while (current !== this.zone) {
      let sub = this.subtree.get(current);
      if (!sub) {
        sub = [];
        this.subtree.set(current, sub);
      }
      sub.push(record);
      const dot = current.indexOf(".");
      if (dot < 0) break;
      current = current.slice(dot + 1);
    }
  }
}

export type RecordLayer<T extends { type: string; name: string }> =
  | { kind: "index"; index: ZoneRecordIndex<T>; exclude?(record: T): boolean }
  | { kind: "list"; records: readonly T[]; exclude?(record: T): boolean };

function findInLayersSubtree<T extends { type: string; name: string }>(
  target: string,
  layers: readonly RecordLayer<T>[],
  ignore?: (record: T) => boolean,
): T | undefined {
  const suffix = `.${target}`;
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l]!;
    const exclude = layer.exclude;
    if (layer.kind === "index") {
      const list = layer.index.subtree.get(target);
      if (!list) continue;
      for (let i = 0; i < list.length; i++) {
        const record = list[i]!;
        if ((!exclude || !exclude(record)) && (!ignore || !ignore(record))) return record;
      }
    } else {
      const list = layer.records;
      for (let i = 0; i < list.length; i++) {
        const record = list[i]!;
        if (record.name !== target && !record.name.endsWith(suffix)) continue;
        if ((!exclude || !exclude(record)) && (!ignore || !ignore(record))) return record;
      }
    }
  }
  return undefined;
}

function hasNsInLayers<T extends { type: string; name: string }>(
  base: string,
  layers: readonly RecordLayer<T>[],
  ignore?: (record: T) => boolean,
): boolean {
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l]!;
    const exclude = layer.exclude;
    if (layer.kind === "index") {
      const list = layer.index.nsAt.get(base);
      if (!list) continue;
      for (let i = 0; i < list.length; i++) {
        const record = list[i]!;
        if ((!exclude || !exclude(record)) && (!ignore || !ignore(record))) return true;
      }
    } else {
      const list = layer.records;
      for (let i = 0; i < list.length; i++) {
        const record = list[i]!;
        if (record.type !== "NS" || record.name !== base) continue;
        if ((!exclude || !exclude(record)) && (!ignore || !ignore(record))) return true;
      }
    }
  }
  return false;
}

export function recordsAtInLayers<T extends { type: string; name: string }>(
  exactName: string,
  layers: readonly RecordLayer<T>[],
): T[] {
  const found: T[] = [];
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l]!;
    const exclude = layer.exclude;
    const list = layer.kind === "index" ? layer.index.byName.get(exactName) : layer.records;
    if (!list) continue;
    if (layer.kind === "index") {
      for (let i = 0; i < list.length; i++) {
        const record = list[i]!;
        if (!exclude || !exclude(record)) found.push(record);
      }
    } else {
      for (let i = 0; i < list.length; i++) {
        const record = list[i]!;
        if (record.name === exactName && (!exclude || !exclude(record))) found.push(record);
      }
    }
  }
  return found;
}

function hasAnyAtInLayers<T extends { type: string; name: string }>(
  exactName: string,
  layers: readonly RecordLayer<T>[],
): boolean {
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l]!;
    const exclude = layer.exclude;
    const list = layer.kind === "index" ? layer.index.byName.get(exactName) : layer.records;
    if (!list) continue;
    if (layer.kind === "index") {
      for (let i = 0; i < list.length; i++) {
        if (!exclude || !exclude(list[i]!)) return true;
      }
    } else {
      for (let i = 0; i < list.length; i++) {
        const record = list[i]!;
        if (record.name === exactName && (!exclude || !exclude(record))) return true;
      }
    }
  }
  return false;
}

function layersHaveWildcards<T extends { type: string; name: string }>(
  layers: readonly RecordLayer<T>[],
): boolean {
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l]!;
    if (layer.kind === "index") {
      if (layer.index.hasWildcards) return true;
    } else {
      const list = layer.records;
      if (list.length > 16) return true;
      for (let i = 0; i < list.length; i++) {
        if (list[i]!.name.startsWith("*.")) return true;
      }
    }
  }
  return false;
}

/** Indexed equivalent of `wildcardSource` over one or more ordered record layers. */
export function wildcardSourceLayered<T extends { type: string; name: string }>(
  name: string,
  zone: string,
  layers: readonly RecordLayer<T>[],
  ignore?: (record: T) => boolean,
): { wildcard: string; records: T[] } | null {
  if (name === zone || !name.endsWith(`.${zone}`) || name.startsWith("*.")) return null;
  if (!layersHaveWildcards(layers)) return null;
  if (findInLayersSubtree(name, layers, ignore)) return null;
  const ancestors = strictAncestors(name, zone);
  for (let i = 0; i < ancestors.length; i++) {
    const base = ancestors[i]!;
    if (base !== zone && hasNsInLayers(base, layers, ignore)) return null;
  }
  for (let i = 0; i < ancestors.length; i++) {
    const base = ancestors[i]!;
    const exists = base === zone || findInLayersSubtree(base, layers, ignore) !== undefined;
    if (!exists) continue;
    const wildcard = `*.${base}`;
    const found = recordsAtInLayers(wildcard, layers);
    return found.length ? { wildcard, records: found } : null;
  }
  return null;
}

/** Indexed equivalent of `wildcardBlocker` over one or more ordered record layers. */
export function wildcardBlockerLayered<T extends { type: string; name: string }>(
  name: string,
  zone: string,
  layers: readonly RecordLayer<T>[],
  ignore?: (record: T) => boolean,
): { wildcard: string; records: T[]; by: T } | null {
  if (name === zone || !name.endsWith(`.${zone}`) || name.startsWith("*.")) return null;
  if (!layersHaveWildcards(layers)) return null;
  const ancestors = strictAncestors(name, zone);
  for (let i = 0; i < ancestors.length; i++) {
    const base = ancestors[i]!;
    if (base !== zone && hasNsInLayers(base, layers, ignore)) return null;
  }
  let blocker = findInLayersSubtree(name, layers, ignore);
  for (let i = 0; i < ancestors.length; i++) {
    const base = ancestors[i]!;
    if (!blocker && base !== zone) {
      const ancestor = findInLayersSubtree(base, layers, ignore);
      if (ancestor) {
        const wildcard = `*.${base}`;
        if (!hasAnyAtInLayers(wildcard, layers)) blocker = ancestor;
        else return null;
      }
    }
    if (!blocker) continue;
    const wildcard = `*.${base}`;
    const found = recordsAtInLayers(wildcard, layers);
    if (found.length) return { wildcard, records: found, by: blocker };
  }
  return null;
}

/**
 * The RFC 4592 wildcard that synthesises answers for `name` inside `zone`,
 * given every record in the zone. Any record at or below `name`, or at or below
 * an intermediate ancestor that has no wildcard of its own, stops a broader
 * wildcard from matching.
 */
export function wildcardSource<T extends { type: string; name: string }>(
  name: string,
  zone: string,
  records: readonly T[],
  ignore?: (record: T) => boolean,
): { wildcard: string; records: T[] } | null {
  return wildcardSourceLayered(name, zone, [{ kind: "list", records }], ignore);
}

/**
 * When `wildcardSource` returns null because another record blocks an ancestor
 * wildcard, returns that wildcard and the blocking record so the plan can say why.
 */
export function wildcardBlocker<T extends { type: string; name: string }>(
  name: string,
  zone: string,
  records: readonly T[],
  ignore?: (record: T) => boolean,
): { wildcard: string; records: T[]; by: T } | null {
  return wildcardBlockerLayered(name, zone, [{ kind: "list", records }], ignore);
}
