/**
 * Cloudflare implementation of `DnsProvider`, wrapping the shared
 * `lib/cloudflare/api.ts` client and exposing Cloudflare Single Redirect
 * rules through `.edge`.
 */
import { CloudflareApi } from "../../lib/cloudflare/api";
import { PERMISSIONS } from "../../lib/cloudflare/tokens";
import { discoverCloudflareApi } from "../../lib/cloudflare/store";
import { errorMessage } from "../../lib/errors";
import type { ApiFetch } from "../../lib/provider-http";
import type {
  CloudflareEdgeClient, DnsProvider, DnsRecord, DnsZone, ProviderCapabilities, ProviderCheckResult, RecordOp,
} from "./provider";
import { describeRecord, WEB_TYPES } from "./records";

/** Cloudflare's codes for a record that is already there, or that one there keeps out. */
const ALREADY_THERE_RE = /\((?:81053|81054|81057|81058)\)/;

export const CLOUDFLARE_CAPABILITIES: ProviderCapabilities = {
  proxy: true,
  createZone: true,
  autoTtl: true,
  comments: true,
  cnameBesideOthers: true,
};

export class CloudflareDnsProvider implements DnsProvider {
  readonly kind = "cloudflare" as const;
  readonly capabilities = CLOUDFLARE_CAPABILITIES;
  readonly defaultTtl = 1;
  readonly api: CloudflareApi;
  readonly edge: CloudflareEdgeClient;
  private readonly token: string;

  constructor(token: string, fetcher?: ApiFetch, backoff?: { until: number }) {
    this.token = token;
    this.api = new CloudflareApi(token, fetcher, backoff);
    this.edge = {
      entrypoint: (zoneId, phase) => this.api.entrypoint(zoneId, phase),
      createEntrypoint: (zoneId, phase, rules) => this.api.createEntrypoint(zoneId, phase, rules),
      addRule: (zoneId, phase, rulesetId, rule) => this.api.addRule(zoneId, phase, rulesetId, rule),
      updateRule: (zoneId, phase, rulesetId, ruleId, rule) => this.api.updateRule(zoneId, phase, rulesetId, ruleId, rule),
      deleteRule: (zoneId, phase, rulesetId, ruleId) => this.api.deleteRule(zoneId, phase, rulesetId, ruleId),
    };
  }

  async discover(readTokens = false): Promise<ProviderCheckResult> {
    const { active, status, accounts, zones, error, token, transient } = await discoverCloudflareApi(this.api, readTokens, [this.token]);
    return { active, status, accounts, zones, error, ...(token ? { token } : {}), ...(transient ? { transient } : {}) };
  }

  listZones(): Promise<DnsZone[]> {
    return this.api.zones();
  }

  createZone(name: string, accountId?: string): Promise<DnsZone> {
    if (!accountId) throw new Error("Cloudflare zone creation requires an account identifier");
    return this.api.createZone(accountId, name);
  }

  listRecords(zone: DnsZone): Promise<DnsRecord[]> {
    return this.api.records(zone.id, PERMISSIONS.dns.label);
  }

  async applyRecords(
    zone: DnsZone,
    ops: RecordOp[],
    currentRecords: DnsRecord[],
    options: { comment?: string; onApplied?: (op: RecordOp, records: DnsRecord[]) => void } = {},
  ): Promise<DnsRecord[]> {
    let records = [...currentRecords];
    const comment = options.comment ?? "";
    /** Deleted to make room for a record that is still to be created. */
    let replaced: DnsRecord[] = [];
    const createdAt = new Set<string>();
    const write = async (op: RecordOp) => {
      if (op.action === "delete") {
        await this.api.deleteRecord(zone.id, op.current!.id);
        records = records.filter((record) => record.id !== op.current!.id);
        replaced.push(op.current!);
      } else if (op.action === "update") {
        const updated = await this.api.updateRecord(zone.id, op.current!.id, op.record);
        records = records.map((current) => current.id === updated.id ? updated : current);
      } else {
        const created = await this.api.createRecord(zone.id, op.record, comment);
        records = [...records, created];
        createdAt.add(op.record.name);
        // An MX or TXT written first does not stand in for the address or CNAME that is still to come.
        const toCome = !WEB_TYPES.has(op.record.type) && ops.slice(ops.indexOf(op) + 1).some((later) =>
          later.action === "create" && later.record.name === op.record.name && WEB_TYPES.has(later.record.type));
        replaced = replaced.filter((record) => record.name !== op.record.name || (toCome && WEB_TYPES.has(record.type)));
      }
      options.onApplied?.(op, records);
    };
    for (const [index, op] of ops.entries()) {
      try {
        await write(op);
      } catch (error) {
        const outcomes = new Set<string>();
        for (const record of replaced) {
          // Only a record that had to go first is put back: one that can stand beside the new one was to go anyway.
          const blocked = ops.slice(index).some((later) => later.action === "create" && later.record.name === record.name
            && [record.type, later.record.type].some((type) => type === "CNAME" || (type === "NS" && type === record.type)));
          if (!blocked) continue;
          const what = `The ${record.type} ${record.name}`;
          try {
            const { id: _, comment: note, ...rest } = record;
            const restored = await this.api.createRecord(zone.id, rest, note ?? "");
            records = [...records, restored];
            options.onApplied?.({ action: "create", record: restored }, records);
            outcomes.add(`${what} it was to replace is back in place`);
          } catch (failure) {
            // Refused for a record this run made, it tells nothing of the one that failed.
            outcomes.add(ALREADY_THERE_RE.test(errorMessage(failure)) && !createdAt.has(record.name) ? `The new record at ${record.name} is there all the same`
              : `${what} (${describeRecord(record)}) it was to replace is gone, and could not be put back: ${errorMessage(failure)}`);
          }
        }
        if (error instanceof Error && outcomes.size) error.message = [error.message, ...outcomes].map((text) => text.replace(/[.\s]+$/, "")).join(". ");
        throw error;
      }
    }
    return records;
  }

  refusedPermissions(): string[] {
    return [...this.api.refused];
  }

  allowedPermissions(): string[] {
    return [...this.api.allowed];
  }
}
